import {
  type ModelCapabilities,
  ProviderDriverKind,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  AUTH_PROBE_TIMEOUT_MS,
  buildSelectOptionDescriptor,
  buildServerProvider,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
  type ProviderProbeResult,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

import type { DroidSettings } from "../settings.ts";
import { DROID_SUPPORTED_RUNTIME_MODES } from "./acpSupport.ts";

const DROID_DRIVER_KIND = ProviderDriverKind.make("droid");
const DROID_PRESENTATION = {
  displayName: "Factory Droid",
  showInteractionModeToggle: false,
  reportsContextWindow: true,
  supportedRuntimeModes: DROID_SUPPORTED_RUNTIME_MODES,
} as const;

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const DROID_API_KEY_ENV = "FACTORY_API_KEY";
const VERSION_PROBE_TIMEOUT_MS = 10_000;

const DROID_AUTH_MARKER_FILES = [
  "auth.v2.file",
  "auth.v2.key",
  "auth.v2.loginkeychain",
  "auth.encrypted",
  "auth.json",
] as const;

const ORG_MANAGED_SETTINGS_CACHE_FILE = "org-managed-settings.cache.json";
const DROID_LOG_FILE_PATTERN = /^droid-log-single\.log(?:\..+)?$/;
const STREAMING_RESULT_MARKER = "[Agent] Streaming result | Context: ";
const LOG_TAIL_READ_BYTES = 65_536;

const DROID_FALLBACK_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "claude-opus-5-5",
    name: "Opus 5.5",
    isCustom: false,
    isDefault: true,
    capabilities: EMPTY_CAPABILITIES,
  },
];

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  off: "Off",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

interface DroidModelDetail {
  readonly supportsReasoning: boolean;
  readonly supported: ReadonlyArray<string>;
  readonly defaultEffort: string | undefined;
}

const MODEL_LINE_PATTERN = /^  (.+?)\s{2,}(.+?)\s*$/;
const MODEL_DETAIL_PATTERN =
  /^  - (.+?):\s*supports reasoning:\s*(Yes|No);\s*supported:\s*\[([^\]]*)\];\s*default:\s*(\S+)/i;

function buildDroidModelCapabilities(detail: DroidModelDetail | undefined): ModelCapabilities {
  if (detail === undefined || !detail.supportsReasoning) return EMPTY_CAPABILITIES;
  const levels = detail.supported.filter((level) => level.length > 0);
  if (levels.length === 0 || (levels.length === 1 && levels[0] === "none")) {
    return EMPTY_CAPABILITIES;
  }
  return createModelCapabilities({
    optionDescriptors: [
      {
        ...buildSelectOptionDescriptor({
          id: "reasoningEffort",
          label: "Reasoning",
          options: levels.map((level) => ({
            value: level,
            label: EFFORT_LABELS[level] ?? level,
            isDefault: level === detail.defaultEffort,
          })),
        }),
        role: "reasoning",
      },
    ],
  });
}

/**
 * Passively parses `droid exec --help` static output for available models,
 * custom models, and reasoning effort capabilities.
 */
export function parseDroidExecHelpModels(stdout: string): ReadonlyArray<ServerProviderModel> {
  const rawModels: Array<{
    readonly slug: string;
    readonly name: string;
    readonly isDefault: boolean;
  }> = [];
  const detailsByName = new Map<string, DroidModelDetail>();
  let section: "none" | "available" | "custom" | "details" = "none";

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine === "Available Models:") {
      section = "available";
      continue;
    }
    if (rawLine === "Custom Models:") {
      section = "custom";
      continue;
    }
    if (rawLine === "Model details:") {
      section = "details";
      continue;
    }
    if (rawLine.length > 0 && !rawLine.startsWith(" ")) {
      section = "none";
      continue;
    }
    if (rawLine.trim().length === 0) continue;

    if (section === "available" || section === "custom") {
      const match = MODEL_LINE_PATTERN.exec(rawLine);
      if (!match) continue;
      const slug = match[1]!.trim();
      const rawName = match[2]!.trim();
      const isDefault = /\(default\)\s*$/i.test(rawName);
      const name = rawName.replace(/\s*\(default\)\s*$/i, "").trim() || slug;
      rawModels.push({ slug, name, isDefault });
    } else if (section === "details") {
      const match = MODEL_DETAIL_PATTERN.exec(rawLine);
      if (!match) continue;
      const name = match[1]!.trim();
      const supportsReasoning = match[2]!.toLowerCase() === "yes";
      const supported = match[3]!
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      const defaultEffort = match[4]!.trim();
      detailsByName.set(name, {
        supportsReasoning,
        supported,
        defaultEffort: defaultEffort.length > 0 ? defaultEffort : undefined,
      });
    }
  }

  const seen = new Set<string>();
  const models: ServerProviderModel[] = [];
  for (const entry of rawModels) {
    if (seen.has(entry.slug)) continue;
    seen.add(entry.slug);
    models.push({
      slug: entry.slug,
      name: entry.name,
      isCustom: false,
      ...(entry.isDefault ? { isDefault: true } : {}),
      capabilities: buildDroidModelCapabilities(detailsByName.get(entry.name)),
    });
  }
  return models;
}

export const resolveDroidHomePath = Effect.fn("DroidProvider.resolveDroidHomePath")(function* (
  settings: Pick<DroidSettings, "homePath"> | null | undefined,
  environment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const configured = settings?.homePath?.trim();
  if (configured) {
    return path.resolve(expandHomePath(configured, homeDirectory));
  }
  const fromEnv = environment.FACTORY_HOME?.trim();
  if (fromEnv) {
    return path.resolve(expandHomePath(fromEnv, homeDirectory));
  }
  return path.join(homeDirectory, ".factory");
});

export function droidPlanLabel(tier: string | undefined): string | undefined {
  const trimmed = tier?.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.toLowerCase();
  switch (normalized) {
    case "free":
      return "Factory Free Subscription";
    case "pro":
      return "Factory Pro Subscription";
    case "pro_plus":
    case "pro+":
    case "pro plus":
      return "Factory Pro+ Subscription";
    case "max":
      return "Factory Max Subscription";
    case "team":
      return "Factory Team Subscription";
    case "business":
      return "Factory Business Subscription";
    case "enterprise":
      return "Factory Enterprise Subscription";
    default: {
      const words = trimmed
        .replaceAll(/[_-]+/g, " ")
        .trim()
        .split(/\s+/)
        .filter((part) => part.length > 0)
        .map((part) => part[0]!.toUpperCase() + part.slice(1));
      if (words.length === 0) return undefined;
      const formatted = words.join(" ");
      return /subscription$/i.test(formatted)
        ? `Factory ${formatted}`
        : `Factory ${formatted} Subscription`;
    }
  }
}

export function extractFactoryTierFromLogText(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    const markerIndex = line.indexOf(STREAMING_RESULT_MARKER);
    if (markerIndex < 0) continue;
    const jsonText = line.slice(markerIndex + STREAMING_RESULT_MARKER.length).trim();
    if (!jsonText.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(jsonText);
      if (typeof parsed !== "object" || parsed === null) continue;
      const tags = (parsed as { readonly tags?: unknown }).tags;
      if (typeof tags !== "object" || tags === null) continue;
      const tier = (tags as { readonly factoryTier?: unknown }).factoryTier;
      if (typeof tier === "string" && tier.trim().length > 0) {
        return tier.trim();
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

const OrgManagedSettingsCacheSchema = Schema.fromJsonString(
  Schema.Struct({
    factoryTier: Schema.optional(Schema.String),
    orgId: Schema.optional(Schema.String),
  }),
);
const decodeOrgManagedSettingsCache = Schema.decodeUnknownOption(OrgManagedSettingsCacheSchema);

const readManagedCache = Effect.fn("DroidProvider.readManagedCache")(function* (
  factoryHome: string,
): Effect.fn.Return<
  { readonly factoryTier?: string; readonly orgId?: string },
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cachePath = path.join(factoryHome, ORG_MANAGED_SETTINGS_CACHE_FILE);
  const raw = yield* fs.readFileString(cachePath).pipe(Effect.option);
  if (Option.isNone(raw)) return {};
  const decoded = decodeOrgManagedSettingsCache(raw.value);
  if (Option.isNone(decoded)) return {};
  const tier = decoded.value.factoryTier?.trim();
  const orgId = decoded.value.orgId?.trim();
  return {
    ...(tier && tier.length > 0 ? { factoryTier: tier } : {}),
    ...(orgId && orgId.length > 0 ? { orgId } : {}),
  };
});

/** The signed-in Factory org, read only from `org-managed-settings.cache.json` (never `auth*`). */
export const readDroidCurrentOrgId = Effect.fn("DroidProvider.readDroidCurrentOrgId")(function* (
  factoryHome: string,
) {
  return (yield* readManagedCache(factoryHome)).orgId;
});

const readFactoryTierFromLatestLogTail = Effect.fn(
  "DroidProvider.readFactoryTierFromLatestLogTail",
)(function* (factoryHome: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const logsDir = path.join(factoryHome, "logs");
  const entries = yield* fs.readDirectory(logsDir).pipe(Effect.option);
  if (Option.isNone(entries)) return undefined;

  const candidates: Array<{ readonly filePath: string; readonly mtimeMs: number }> = [];
  for (const name of entries.value) {
    if (!DROID_LOG_FILE_PATTERN.test(name)) continue;
    const filePath = path.join(logsDir, name);
    const info = yield* fs.stat(filePath).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") continue;
    const mtimeMs = Option.match(info.value.mtime, {
      onNone: () => 0,
      onSome: (date) => date.getTime(),
    });
    candidates.push({ filePath, mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const candidate of candidates) {
    const tailText = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fs.open(candidate.filePath, { flag: "r" });
        const size = Number((yield* handle.stat).size);
        if (size <= 0) return "";
        const start = Math.max(0, size - LOG_TAIL_READ_BYTES);
        yield* handle.seek(BigInt(start), "start");
        const bytes = yield* handle.readAlloc(size - start);
        return Option.match(bytes, {
          onNone: () => "",
          onSome: (value) => new TextDecoder().decode(value),
        });
      }),
    ).pipe(Effect.orElseSucceed(() => ""));
    const tier = extractFactoryTierFromLogText(tailText);
    if (tier !== undefined) return tier;
  }
  return undefined;
});

/**
 * Checks Factory Droid authentication passively.
 * Never reads the contents of any `~/.factory/auth*` file—existence check only.
 */
const checkDroidAuth = Effect.fn("DroidProvider.checkDroidAuth")(function* (
  settings: Pick<DroidSettings, "homePath"> | null | undefined,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ServerProviderAuth, never, FileSystem.FileSystem | Path.Path> {
  if (environment[DROID_API_KEY_ENV]?.trim()) {
    return {
      status: "authenticated",
      type: "api_key",
      label: "Factory API key",
    };
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const factoryHome = yield* resolveDroidHomePath(settings, environment);
  for (const fileName of DROID_AUTH_MARKER_FILES) {
    const exists = yield* fs
      .exists(path.join(factoryHome, fileName))
      .pipe(Effect.orElseSucceed(() => false));
    if (exists) {
      const managed = yield* readManagedCache(factoryHome);
      const tier = managed.factoryTier ?? (yield* readFactoryTierFromLatestLogTail(factoryHome));
      return {
        status: "authenticated",
        label: droidPlanLabel(tier) ?? "Factory account",
        ...(managed.orgId === undefined ? {} : { workspaceId: managed.orgId }),
      };
    }
  }
  return { status: "unauthenticated" };
});

const droidModels = (settings: DroidSettings, listed?: ReadonlyArray<ServerProviderModel>) =>
  providerModelsFromSettings(
    listed && listed.length > 0 ? listed : DROID_FALLBACK_MODELS,
    settings.customModels,
    EMPTY_CAPABILITIES,
  );

const snapshot = (
  settings: DroidSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  listed?: ReadonlyArray<ServerProviderModel>,
) =>
  buildServerProvider({
    driver: DROID_DRIVER_KIND,
    presentation: DROID_PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: droidModels(settings, listed),
    probe,
  });

export const buildInitialDroidProviderSnapshot = Effect.fn(
  "DroidProvider.buildInitialDroidProviderSnapshot",
)(function* (settings: DroidSettings): Effect.fn.Return<ServerProviderDraft> {
  const now = yield* DateTime.now;
  return snapshot(settings, DateTime.formatIso(now), {
    installed: settings.enabled,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled
      ? "Checking Factory Droid CLI availability..."
      : "Factory Droid is disabled in T3 Code settings.",
  });
});

const runDroidCli = Effect.fn("DroidProvider.runDroidCli")(function* (
  settings: DroidSettings,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
) {
  const command = settings.binaryPath || "droid";
  const spawnCommand = yield* resolveSpawnCommand(command, args, { env: environment });
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      shell: spawnCommand.shell,
    }),
  );
});

export const checkDroidProviderStatus = Effect.fn("checkDroidProviderStatus")(function* (
  settings: DroidSettings,
  environment: NodeJS.ProcessEnv,
  options?: { readonly usageLimits?: ServerProviderUsageLimits },
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return snapshot(settings, checkedAt, {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Factory Droid is disabled in T3 Code settings.",
    });
  }

  const probeEnvironment = providerProbeEnvironment(environment);
  const versionResult = yield* runDroidCli(settings, ["--version"], probeEnvironment).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs("droid", VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );
  if (Result.isFailure(versionResult) || Option.isNone(versionResult.success)) {
    const missing = Result.isFailure(versionResult) && isCommandMissingCause(versionResult.failure);
    return snapshot(settings, checkedAt, {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "Factory Droid CLI (`droid`) is not installed or not on PATH."
        : "Failed to run `droid --version`.",
    });
  }

  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return snapshot(settings, checkedAt, {
      installed: true,
      version,
      status: "error",
      auth: { status: "unknown" },
      message: "Factory Droid CLI is installed but failed to run.",
    });
  }

  const [auth, helpResult] = yield* Effect.all(
    [
      checkDroidAuth(settings, environment),
      runDroidCli(settings, ["exec", "--help"], probeEnvironment).pipe(
        Effect.timeoutOption(
          resolveProviderProbeTimeoutMs("droid", AUTH_PROBE_TIMEOUT_MS, environment),
        ),
        Effect.result,
      ),
    ],
    { concurrency: "unbounded" },
  );

  const listed =
    Result.isSuccess(helpResult) &&
    Option.isSome(helpResult.success) &&
    helpResult.success.value.code === 0
      ? parseDroidExecHelpModels(helpResult.success.value.stdout)
      : undefined;

  if (auth.status === "unauthenticated") {
    return snapshot(
      settings,
      checkedAt,
      {
        installed: true,
        version,
        status: "error",
        auth,
        message:
          "Factory Droid CLI is installed but not signed in. Run `droid` to sign in or set `FACTORY_API_KEY`.",
      },
      listed,
    );
  }

  return snapshot(
    settings,
    checkedAt,
    {
      installed: true,
      version,
      status: "ready",
      auth,
      ...(options?.usageLimits === undefined ? {} : { usageLimits: options.usageLimits }),
    },
    listed,
  );
});
