import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
  resolveUsageLimitsAfterProbe,
} from "@t3tools/provider-core/server/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import type { DroidSettings } from "../settings.ts";
import { resolveDroidHomePath } from "./status.ts";

export const DROID_LIMIT_WINDOW_IDS = {
  standardSession: "standard-session",
  standardWeekly: "standard-weekly",
  standardMonthly: "standard-monthly",
  coreSession: "core-session",
  coreWeekly: "core-weekly",
  coreMonthly: "core-monthly",
} as const;

const DEFAULT_MIN_POLL_INTERVAL_MS = 60_000;
const PTY_PROBE_TIMEOUT_MS = 18_000;

interface CachedLimitsEntry {
  readonly probedAtMs: number;
  readonly limits: ServerProviderUsageLimits;
}

const limitsCache = new Map<string, CachedLimitsEntry>();
const inFlightProbes = new Map<string, Promise<ServerProviderUsageLimits>>();

/**
 * Strips ANSI escape sequences while preserving TUI layout boundaries:
 * cursor positioning becomes newlines and cursor-forward becomes spaces so
 * columns do not collide when parsing Ink/TUI frames.
 */
function stripAnsi(input: string): string {
  return input
    .replace(/\u001b\[[0-9]*;[0-9]*[Hf]/g, "\n")
    .replace(/\u001b\[[0-9]*[ABEF]/g, "\n")
    .replace(/\u001b\[[0-9]*[CDG]/g, " ")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

const TRUST_OR_STARTUP_PATTERNS: ReadonlyArray<RegExp> = [
  /信任此文件夹/i,
  /trust this folder/i,
  /do you trust/i,
  /folder trust/i,
  /sign in to factory/i,
  /log in to factory/i,
  /enter (?:your )?api key/i,
  /authenticate with factory/i,
];

export function hasDroidTrustOrStartupPrompt(cleanText: string): boolean {
  return TRUST_OR_STARTUP_PATTERNS.some((pattern) => pattern.test(cleanText));
}

const DURATION_TOKEN_PATTERN =
  /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s|天|小时|分钟|分|秒)/gi;

const UNIT_MS: Readonly<Record<string, number>> = {
  d: 24 * 60 * 60 * 1000,
  day: 24 * 60 * 60 * 1000,
  days: 24 * 60 * 60 * 1000,
  天: 24 * 60 * 60 * 1000,
  h: 60 * 60 * 1000,
  hr: 60 * 60 * 1000,
  hrs: 60 * 60 * 1000,
  hour: 60 * 60 * 1000,
  hours: 60 * 60 * 1000,
  小时: 60 * 60 * 1000,
  m: 60 * 1000,
  min: 60 * 1000,
  mins: 60 * 1000,
  minute: 60 * 1000,
  minutes: 60 * 1000,
  分: 60 * 1000,
  分钟: 60 * 1000,
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  秒: 1000,
};

/**
 * Parses reset countdown hints from `/limits` such as `↻ 3h 41min`, `↻ 1 day`,
 * `↻ 2 days`, or `Resets in 45m`. Returns null for non-duration strings like
 * `使用 Droid 开始`.
 */
export function parseDroidResetDurationMs(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  // Require either a reset marker or a standalone duration expression.
  const body = trimmed.replace(/^(?:↻|resets?\s+in|重置于|重置)\s*/i, "").trim();
  if (!body) return null;

  let totalMs = 0;
  let matchedAny = false;
  DURATION_TOKEN_PATTERN.lastIndex = 0;
  for (const match of body.matchAll(DURATION_TOKEN_PATTERN)) {
    const amount = Number(match[1]);
    const unit = match[2]!.toLowerCase();
    const factor = UNIT_MS[unit];
    if (!Number.isFinite(amount) || amount < 0 || factor === undefined) continue;
    totalMs += amount * factor;
    matchedAny = true;
  }
  return matchedAny && totalMs > 0 ? Math.round(totalMs) : null;
}

interface ParsedPanelRows {
  readonly session: { readonly usedPercent: number; readonly resetsAt?: string };
  readonly weekly: { readonly usedPercent: number; readonly resetsAt?: string };
  readonly monthly: { readonly usedPercent: number; readonly resetsAt?: string };
}

const SESSION_ROW_PATTERN =
  /(?:^|[│┃|\s])(?:5\s*小时|5\s*hours?|5h|Session)\s+(\d+(?:\.\d+)?)%(.*)$/im;
const WEEKLY_ROW_PATTERN = /(?:^|[│┃|\s])(?:每周|Weekly|7\s*days?)\s+(\d+(?:\.\d+)?)%(.*)$/im;
const MONTHLY_ROW_PATTERN = /(?:^|[│┃|\s])(?:每月|Monthly|30\s*days?)\s+(\d+(?:\.\d+)?)%(.*)$/im;

function parseRow(
  cleanText: string,
  pattern: RegExp,
  checkedAtMs: number,
): { readonly usedPercent: number; readonly resetsAt?: string } | null {
  const match = pattern.exec(cleanText);
  if (!match) return null;
  const percent = Number(match[1]);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  const trailing = match[2] ?? "";
  const durationMs = parseDroidResetDurationMs(trailing);
  return {
    usedPercent: clampPercent(percent),
    ...(durationMs !== null && Number.isFinite(checkedAtMs)
      ? { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(checkedAtMs + durationMs)) }
      : {}),
  };
}

function parseDroidLimitsPanel(
  rawText: string,
  expectedTab: "standard" | "core",
  checkedAtMs: number,
): ParsedPanelRows | null {
  const clean = stripAnsi(rawText);
  if (!clean.trim() || hasDroidTrustOrStartupPrompt(clean)) return null;

  const tabPattern = expectedTab === "standard" ? /[◉●]\s*Standard\b/i : /[◉●]\s*Droid\s+Core\b/i;
  if (!tabPattern.test(clean)) return null;

  // Slice from the last occurrence of the active tab header so earlier frames do not shadow it.
  const tabMatches = [...clean.matchAll(new RegExp(tabPattern.source, "gi"))];
  const lastTabMatch = tabMatches.at(-1);
  const panelSlice = lastTabMatch?.index !== undefined ? clean.slice(lastTabMatch.index) : clean;

  const session = parseRow(panelSlice, SESSION_ROW_PATTERN, checkedAtMs);
  const weekly = parseRow(panelSlice, WEEKLY_ROW_PATTERN, checkedAtMs);
  const monthly = parseRow(panelSlice, MONTHLY_ROW_PATTERN, checkedAtMs);
  if (!session || !weekly || !monthly) return null;

  return { session, weekly, monthly };
}

/**
 * Fail-closed parser for Factory Droid's `/limits` Standard and Droid Core tabs.
 */
export function parseDroidLimitsOutput(
  standardText: string,
  coreText: string,
  checkedAtIso: string,
): ServerProviderUsageLimits {
  const checkedAtMs = Date.parse(checkedAtIso);
  if (!Number.isFinite(checkedAtMs)) {
    return makeUnavailableUsageLimits({
      checkedAt: checkedAtIso,
      reason: "probeFailed",
      message: "Invalid timestamp for Factory Droid /limits probe.",
    });
  }

  const standard = parseDroidLimitsPanel(standardText, "standard", checkedAtMs);
  const core = parseDroidLimitsPanel(coreText, "core", checkedAtMs);
  if (!standard || !core) {
    return makeUnavailableUsageLimits({
      checkedAt: checkedAtIso,
      reason: "probeFailed",
      message: "Could not parse Factory Droid /limits output.",
    });
  }

  const windows: ServerProviderUsageWindow[] = [
    {
      id: DROID_LIMIT_WINDOW_IDS.standardSession,
      kind: "session",
      label: "Standard · 5h",
      windowDurationMins: 5 * 60,
      usedPercent: standard.session.usedPercent,
      ...(standard.session.resetsAt ? { resetsAt: standard.session.resetsAt } : {}),
    },
    {
      id: DROID_LIMIT_WINDOW_IDS.standardWeekly,
      kind: "weekly",
      label: "Standard · Weekly",
      windowDurationMins: 7 * 24 * 60,
      usedPercent: standard.weekly.usedPercent,
      ...(standard.weekly.resetsAt ? { resetsAt: standard.weekly.resetsAt } : {}),
    },
    {
      id: DROID_LIMIT_WINDOW_IDS.standardMonthly,
      kind: "monthly",
      label: "Standard · Monthly",
      windowDurationMins: 30 * 24 * 60,
      usedPercent: standard.monthly.usedPercent,
      ...(standard.monthly.resetsAt ? { resetsAt: standard.monthly.resetsAt } : {}),
    },
    {
      id: DROID_LIMIT_WINDOW_IDS.coreSession,
      kind: "other",
      label: "Droid Core · 5h",
      windowDurationMins: 5 * 60,
      usedPercent: core.session.usedPercent,
      ...(core.session.resetsAt ? { resetsAt: core.session.resetsAt } : {}),
    },
    {
      id: DROID_LIMIT_WINDOW_IDS.coreWeekly,
      kind: "other",
      label: "Droid Core · Weekly",
      windowDurationMins: 7 * 24 * 60,
      usedPercent: core.weekly.usedPercent,
      ...(core.weekly.resetsAt ? { resetsAt: core.weekly.resetsAt } : {}),
    },
    {
      id: DROID_LIMIT_WINDOW_IDS.coreMonthly,
      kind: "other",
      label: "Droid Core · Monthly",
      windowDurationMins: 30 * 24 * 60,
      usedPercent: core.monthly.usedPercent,
      ...(core.monthly.resetsAt ? { resetsAt: core.monthly.resetsAt } : {}),
    },
  ];

  return makeUsageLimits({ checkedAt: checkedAtIso, windows });
}

const FactorySettingsTrustedFolders = Schema.fromJsonString(
  Schema.Struct({
    trustedFolders: Schema.optional(Schema.Unknown),
  }),
);
const decodeTrustedFolders = Schema.decodeUnknownOption(FactorySettingsTrustedFolders);

export function extractTrustedFolderCandidates(value: unknown): ReadonlyArray<string> {
  if (Array.isArray(value)) {
    const candidates: string[] = [];
    for (const entry of value) {
      if (typeof entry === "string") {
        const trimmed = entry.trim();
        if (trimmed) candidates.push(trimmed);
      } else if (
        typeof entry === "object" &&
        entry !== null &&
        "path" in entry &&
        typeof (entry as { path?: unknown }).path === "string"
      ) {
        const trimmed = (entry as { path: string }).path.trim();
        if (trimmed) candidates.push(trimmed);
      }
    }
    return candidates;
  }
  if (typeof value === "object" && value !== null) {
    return Object.keys(value)
      .map((key) => key.trim())
      .filter((key) => key.length > 0);
  }
  return [];
}

/**
 * Selects an existing directory already listed in `~/.factory/settings.json`'s
 * `trustedFolders`. Read-only: never modifies `settings.json`.
 */
const pickTrustedCwd = Effect.fn("DroidUsageLimits.pickTrustedCwd")(function* (
  factoryHome: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settingsPath = path.join(factoryHome, "settings.json");
  const raw = yield* fs.readFileString(settingsPath).pipe(Effect.option);
  if (Option.isNone(raw)) return undefined;
  const decoded = Option.getOrUndefined(decodeTrustedFolders(raw.value));
  const candidates = extractTrustedFolderCandidates(decoded?.trustedFolders);
  for (const candidate of candidates) {
    const stat = yield* fs.stat(candidate).pipe(Effect.option);
    if (Option.isSome(stat) && stat.value.type === "Directory") {
      return candidate;
    }
  }
  return undefined;
});

// Isolated PTY driver: waits for prompt, sends /limits once, aborts on trust/login prompts, and drains PTY output on exit.
const PYTHON_PTY_PROBE_SCRIPT = `
import fcntl, json, os, pty, re, select, signal, struct, subprocess, sys, termios, time

binary = sys.argv[1]
cwd = sys.argv[2]

def strip_ansi(s):
    s = re.sub(r'\\x1b\\[[0-9]*;[0-9]*[Hf]', '\\n', s)
    s = re.sub(r'\\x1b\\[[0-9]*[ABEF]', '\\n', s)
    s = re.sub(r'\\x1b\\[[0-9]*[CDG]', ' ', s)
    s = re.sub(r'\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)', '', s)
    s = re.sub(r'\\x1b\\[[0-9;?]*[ -/]*[@-~]', '', s)
    s = re.sub(r'\\x1b[@-Z\\\\-_]', '', s)
    return s.replace('\\r\\n', '\\n').replace('\\r', '\\n')

TRUST_RE = re.compile(
    r'信任此文件夹|trust this folder|do you trust|folder trust|sign in to factory|log in to factory|enter (?:your )?api key|authenticate with factory',
    re.I,
)
READY_RE = re.compile(r'\\?\\s*查看帮助|\\?\\s*for help|for shortcuts|shift\\+tab', re.I)
STD_TAB_RE = re.compile(r'[◉●]\\s*Standard\\b', re.I)
CORE_TAB_RE = re.compile(r'[◉●]\\s*Droid\\s+Core\\b', re.I)
ROW_5H_RE = re.compile(r'(?:5\\s*小时|5\\s*hours?|5h|Session)\\s+\\d+(?:\\.\\d+)?%', re.I)
ROW_WK_RE = re.compile(r'(?:每周|Weekly|7\\s*days?)\\s+\\d+(?:\\.\\d+)?%', re.I)
ROW_MO_RE = re.compile(r'(?:每月|Monthly|30\\s*days?)\\s+\\d+(?:\\.\\d+)?%', re.I)

def has_all_rows(text, tab_re):
    matches = list(tab_re.finditer(text))
    if not matches:
        return False
    tail = text[matches[-1].start():]
    return bool(ROW_5H_RE.search(tail) and ROW_WK_RE.search(tail) and ROW_MO_RE.search(tail))

master_fd, slave_fd = pty.openpty()
try:
    fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack('HHHH', 40, 140, 0, 0))
except Exception:
    pass

env = dict(os.environ)
env.setdefault('TERM', 'xterm-256color')
env.setdefault('COLORTERM', 'truecolor')

proc = subprocess.Popen(
    [binary, '--no-cloud-sync', '--no-telemetry'],
    cwd=cwd,
    stdin=slave_fd,
    stdout=slave_fd,
    stderr=slave_fd,
    env=env,
    start_new_session=True,
    close_fds=True,
)
os.close(slave_fd)

buf = bytearray()

def drain(timeout):
    r, _, _ = select.select([master_fd], [], [], timeout)
    if r:
        try:
            chunk = os.read(master_fd, 65536)
            if chunk:
                buf.extend(chunk)
                return True
        except OSError:
            return False
    return False

_shut_down = False

def shutdown():
    global _shut_down
    if _shut_down:
        return
    _shut_down = True
    try:
        os.write(master_fd, b'\\x1b')
    except OSError:
        pass
    end_esc = time.monotonic() + 0.15
    while time.monotonic() < end_esc and proc.poll() is None:
        drain(0.05)
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass
    deadline = time.monotonic() + 1.5
    while time.monotonic() < deadline and proc.poll() is None:
        drain(0.05)
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
    try:
        proc.wait(timeout=1.0)
    except Exception:
        pass
    try:
        os.close(master_fd)
    except OSError:
        pass

def _handle_sigterm(signum, _frame):
    raise SystemExit(128 + signum)

signal.signal(signal.SIGTERM, _handle_sigterm)

result = {'ok': False, 'reason': 'timeout'}
try:
    # Phase 1: wait for ready prompt
    deadline = time.monotonic() + 7.0
    ready = False
    while time.monotonic() < deadline:
        drain(0.05)
        clean = strip_ansi(buf.decode('utf-8', errors='replace'))
        if TRUST_RE.search(clean):
            result = {'ok': False, 'reason': 'trust_or_auth_prompt'}
            raise RuntimeError('abort')
        if READY_RE.search(clean):
            ready = True
            break
        if proc.poll() is not None:
            result = {'ok': False, 'reason': 'exited_early'}
            raise RuntimeError('abort')
    if not ready:
        result = {'ok': False, 'reason': 'ready_timeout'}
        raise RuntimeError('abort')

    # Phase 2: send /limits once and capture Standard panel
    buf.clear()
    os.write(master_fd, b'/limits\\r')
    deadline = time.monotonic() + 6.0
    standard_text = None
    while time.monotonic() < deadline:
        drain(0.05)
        clean = strip_ansi(buf.decode('utf-8', errors='replace'))
        if TRUST_RE.search(clean):
            result = {'ok': False, 'reason': 'trust_or_auth_prompt'}
            raise RuntimeError('abort')
        if has_all_rows(clean, STD_TAB_RE):
            # brief settle drain so trailing reset text finishes arriving
            settle = time.monotonic() + 0.12
            while time.monotonic() < settle:
                drain(0.03)
            standard_text = buf.decode('utf-8', errors='replace')
            break
        if proc.poll() is not None:
            result = {'ok': False, 'reason': 'exited_in_limits'}
            raise RuntimeError('abort')
    if standard_text is None:
        result = {'ok': False, 'reason': 'standard_timeout'}
        raise RuntimeError('abort')

    # Phase 3: press Tab once for Droid Core panel
    buf.clear()
    os.write(master_fd, b'\\t')
    deadline = time.monotonic() + 4.0
    core_text = None
    while time.monotonic() < deadline:
        drain(0.05)
        clean = strip_ansi(buf.decode('utf-8', errors='replace'))
        if has_all_rows(clean, CORE_TAB_RE):
            settle = time.monotonic() + 0.12
            while time.monotonic() < settle:
                drain(0.03)
            core_text = buf.decode('utf-8', errors='replace')
            break
        if proc.poll() is not None:
            result = {'ok': False, 'reason': 'exited_in_core'}
            raise RuntimeError('abort')
    if core_text is None:
        result = {'ok': False, 'reason': 'core_timeout'}
        raise RuntimeError('abort')

    result = {'ok': True, 'standard': standard_text, 'core': core_text}
except RuntimeError:
    pass
finally:
    shutdown()

sys.stdout.write(json.dumps(result))
`;

const PtyProbePayload = Schema.fromJsonString(
  Schema.Struct({
    ok: Schema.Boolean,
    standard: Schema.optional(Schema.String),
    core: Schema.optional(Schema.String),
    reason: Schema.optional(Schema.String),
  }),
);
const decodePtyProbePayload = Schema.decodeUnknownOption(PtyProbePayload);

export interface ReadDroidUsageLimitsInput {
  readonly settings: Pick<DroidSettings, "enabled" | "binaryPath" | "homePath">;
  readonly environment: NodeJS.ProcessEnv;
  readonly factoryHome?: string;
  readonly now?: DateTime.Utc;
  readonly force?: boolean;
  readonly minPollIntervalMs?: number;
  readonly previous?: ServerProviderUsageLimits;
}

export const readDroidUsageLimits = Effect.fn("readDroidUsageLimits")(function* (
  input: ReadDroidUsageLimitsInput,
): Effect.fn.Return<
  ServerProviderUsageLimits,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const now = input.now ?? (yield* DateTime.now);
  const checkedAt = DateTime.formatIso(now);
  const nowMs = DateTime.toEpochMillis(now);

  if (!input.settings.enabled) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }

  const factoryHome =
    input.factoryHome ?? (yield* resolveDroidHomePath(input.settings, input.environment));
  const binaryPath = input.settings.binaryPath || "droid";
  const cacheKey = `${factoryHome}\0${binaryPath}`;
  const cached = limitsCache.get(cacheKey);
  const previous = input.previous ?? cached?.limits;
  const minPollIntervalMs = input.minPollIntervalMs ?? DEFAULT_MIN_POLL_INTERVAL_MS;

  if (
    input.force !== true &&
    cached !== undefined &&
    !cached.limits.unavailable &&
    nowMs - cached.probedAtMs < minPollIntervalMs
  ) {
    return cached.limits;
  }

  const failedWithFallback = (message: string) => {
    const failed = makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message,
    });
    return (
      resolveUsageLimitsAfterProbe({
        published: previous,
        probed: failed,
      }) ?? failed
    );
  };

  const existingProbe = inFlightProbes.get(cacheKey);
  if (existingProbe !== undefined) {
    return yield* Effect.promise(() => existingProbe);
  }

  let resolveProbe!: (limits: ServerProviderUsageLimits) => void;
  let settled = false;
  const probePromise = new Promise<ServerProviderUsageLimits>((resolve) => {
    resolveProbe = (limits) => {
      if (!settled) {
        settled = true;
        resolve(limits);
      }
    };
  });
  inFlightProbes.set(cacheKey, probePromise);

  const hasCustomHome = Boolean(input.factoryHome?.trim() || input.settings.homePath?.trim());
  const probeEnv = hasCustomHome
    ? { ...input.environment, FACTORY_HOME: factoryHome }
    : input.environment;

  return yield* Effect.gen(function* () {
    const trustedCwd = yield* pickTrustedCwd(factoryHome);
    if (trustedCwd === undefined) {
      const result = failedWithFallback(
        "No existing trusted folder found in Factory settings for /limits probe.",
      );
      resolveProbe(result);
      return result;
    }

    const probeResult = yield* spawnAndCollect(
      "python3",
      ChildProcess.make("python3", ["-c", PYTHON_PTY_PROBE_SCRIPT, binaryPath, trustedCwd], {
        env: probeEnv,
      }),
    ).pipe(Effect.timeoutOption(PTY_PROBE_TIMEOUT_MS), Effect.result);

    if (
      Result.isFailure(probeResult) ||
      Option.isNone(probeResult.success) ||
      probeResult.success.value.code !== 0
    ) {
      const result = failedWithFallback("Factory Droid /limits PTY probe failed or timed out.");
      resolveProbe(result);
      return result;
    }

    const payload = Option.getOrUndefined(
      decodePtyProbePayload(probeResult.success.value.stdout.trim()),
    );
    if (!payload || !payload.ok || payload.standard === undefined || payload.core === undefined) {
      const result = failedWithFallback(
        payload?.reason
          ? `Factory Droid /limits probe aborted (${payload.reason}).`
          : "Factory Droid /limits probe returned an invalid payload.",
      );
      resolveProbe(result);
      return result;
    }

    const parsed = parseDroidLimitsOutput(payload.standard, payload.core, checkedAt);
    if (parsed.unavailable) {
      const result =
        resolveUsageLimitsAfterProbe({
          published: previous,
          probed: parsed,
        }) ?? parsed;
      resolveProbe(result);
      return result;
    }

    const probedAtMs = yield* Clock.currentTimeMillis;
    limitsCache.set(cacheKey, { probedAtMs, limits: parsed });
    resolveProbe(parsed);
    return parsed;
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        resolveProbe(failedWithFallback("Factory Droid /limits PTY probe interrupted."));
        inFlightProbes.delete(cacheKey);
      }),
    ),
  );
});
