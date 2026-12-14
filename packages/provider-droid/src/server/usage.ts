// oxlint-disable-next-line effecttsgo/node-builtin-import -- Needs file identity (dev:ino) and byte-offset incremental reads for log rotation tracking.
import * as NodeFSP from "node:fs/promises";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  parseTimestampMs,
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { DroidSettings } from "../settings.ts";
import { readDroidCurrentOrgId } from "./status.ts";

const DROID_LOG_FILE_PATTERN = /^droid-log-single\.log(?:\..+)?$/;
const STREAMING_RESULT_MARKER = "[Agent] Streaming result | Context: ";
const DROID_CACHE_FILE_NAME = "droid-log-scan-cache-v1.json";
const DROID_CACHE_VERSION = 1 as const;
const PERSIST_DEBOUNCE_MS = 2_000;
const JSONL_TAIL_READ_BYTES = 16_384;
const SESSION_HEADER_CHUNK_BYTES = 4_096;
const SESSION_HEADER_MAX_BYTES = 262_144;
const SESSION_ORG_MAX_DEPTH = 16;

export interface DroidDetailedUsageRecord {
  readonly record: UsageRecord;
  readonly rawModelId: string;
  readonly isByok: boolean;
  readonly factoryTier: string | undefined;
  readonly version: string | undefined;
  readonly source: "log" | "session-settings";
}

export interface ReadDroidDetailedUsageInput {
  readonly factoryHome?: string;
  readonly windowStartMs: number;
  readonly windowEndMs?: number;
  readonly stateDir?: string;
}

export interface DroidDetailedUsageResult {
  readonly factoryHome: string;
  readonly records: ReadonlyArray<DroidDetailedUsageRecord>;
  readonly logRecordsCount: number;
  readonly reconciledSessionsCount: number;
  readonly missing: boolean;
  readonly error: boolean;
}

export function isDroidByokModel(model: string): boolean {
  return model.startsWith("custom:");
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseIsByok(value: unknown): boolean {
  return value === true || value === "true";
}

function normalizeModelForRecord(rawModelId: string, isByok: boolean): string {
  return isByok && !rawModelId.startsWith("custom:") ? `custom:${rawModelId}` : rawModelId;
}

/**
 * Parses one `[Agent] Streaming result | Context: {...}` log line from
 * `~/.factory/logs/droid-log-single.log*`.
 * Skips `Settings loaded`, `Token usage restored`, and non-streaming lines.
 */
export function parseDroidLogLine(
  line: string,
  meta?: { readonly fileId?: string; readonly byteOffset?: number },
): DroidDetailedUsageRecord | null {
  if (!line.includes(STREAMING_RESULT_MARKER)) return null;
  if (line.includes("Settings loaded") || line.includes("Token usage restored")) return null;

  const tsEnd = line.indexOf("]");
  if (!line.startsWith("[") || tsEnd < 2) return null;
  const timestampMs = parseTimestampMs(line.slice(1, tsEnd));
  if (timestampMs === null) return null;

  const markerIndex = line.indexOf(STREAMING_RESULT_MARKER);
  if (markerIndex < 0) return null;
  const jsonText = line.slice(markerIndex + STREAMING_RESULT_MARKER.length).trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return null;
  }

  const ctx = asObject(parsed);
  const tags = asObject(ctx.tags);
  const rawModelId = asString(tags.modelId);
  if (!rawModelId) return null;

  const sessionId = asString(tags.sessionId);
  const isByok = parseIsByok(tags.isByok) || isDroidByokModel(rawModelId);
  const factoryTier = asString(tags.factoryTier) || undefined;
  const version = asString(tags.version) || undefined;

  // Preserve original reasoningTokens even when it exceeds outputTokens; do not add it to outputTokens.
  const totals = {
    uncachedInputTokens: tokenCount(ctx.inputTokens),
    cachedInputTokens: tokenCount(ctx.cacheReadInputTokens),
    cacheCreationTokens: tokenCount(ctx.cachedTokensWritten),
    outputTokens: tokenCount(ctx.outputTokens),
    reasoningTokens: tokenCount(ctx.reasoningTokens),
  };
  if (totalTokens(totals) === 0 && totals.reasoningTokens === 0) return null;

  const model = normalizeModelForRecord(rawModelId, isByok);
  const upstreamResponseId = asString(ctx.upstreamResponseId);
  const dedupeKey =
    meta?.fileId !== undefined && meta?.byteOffset !== undefined
      ? `droid:log:${meta.fileId}:${meta.byteOffset}`
      : upstreamResponseId
        ? `droid:resp:${upstreamResponseId}:${timestampMs}`
        : null;

  const record: UsageRecord = {
    provider: "droid",
    timestampMs,
    model,
    ...(model !== rawModelId ? { rateModel: rawModelId } : {}),
    sessionId,
    totals,
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey,
  };

  return {
    record,
    rawModelId,
    isByok,
    factoryTier,
    version,
    source: "log",
  };
}

interface CachedLogFile {
  readonly fileId: string;
  lastPath: string;
  offsetBytes: number;
  records: DroidDetailedUsageRecord[];
}

interface CachedSettingsFile {
  readonly stamp: string;
  readonly sessionId: string;
  readonly timestampMs: number | null;
  readonly records: ReadonlyArray<DroidDetailedUsageRecord>;
}

interface CachedHomeScan {
  readonly scannedAtMs: number;
  readonly coveredSinceMs: number;
  /** The org the scan was filtered to; a different signed-in account invalidates the whole scan. */
  readonly accountOrgId: string | undefined;
  readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
  readonly missing: boolean;
  readonly error: boolean;
}

interface CachedSessionHeader {
  readonly stamp: string;
  readonly organizationId: string | undefined;
  readonly callingSessionId: string | undefined;
}

const logFileCacheByHome = new Map<string, Map<string, CachedLogFile>>();
const settingsFileCache = new Map<string, CachedSettingsFile>();
const sessionHeaderCache = new Map<string, CachedSessionHeader>();
const homeScanCache = new Map<string, CachedHomeScan>();
const loadedStateDirs = new Set<string>();
const persistStateByDir = new Map<
  string,
  {
    dirty: boolean;
    lock: Semaphore.Semaphore;
    debounceFiber: Fiber.Fiber<void> | undefined;
    pendingPersists: Set<Fiber.Fiber<void>>;
    write: Effect.Effect<void> | undefined;
  }
>();
const scanLock = Semaphore.makeUnsafe(1);

export function resetDroidUsageCachesForTest(): void {
  logFileCacheByHome.clear();
  settingsFileCache.clear();
  sessionHeaderCache.clear();
  homeScanCache.clear();
  loadedStateDirs.clear();
}

type SerializedLogRecord = readonly [
  timestampMs: number,
  modelIndex: number,
  rawModelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  isByok: 0 | 1,
  tierIndex: number | null,
  versionIndex: number | null,
  dedupeKey: string | null,
];

interface SerializedLogFileEntry {
  readonly p: string;
  readonly o: number;
  readonly r: readonly SerializedLogRecord[];
}

const UnknownJson = Schema.fromJsonString(Schema.Unknown as unknown as Schema.Codec<unknown>);
const decodeCacheJson = Schema.decodeUnknownEffect(UnknownJson);
const decodeUnknownJsonOption = Schema.decodeUnknownOption(UnknownJson);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

function encodeDroidCache(): string {
  const strings: string[] = [];
  const indexes = new Map<string, number>();
  const intern = (value: string): number => {
    let idx = indexes.get(value);
    if (idx === undefined) {
      idx = strings.length;
      strings.push(value);
      indexes.set(value, idx);
    }
    return idx;
  };
  const homes: Record<string, Record<string, SerializedLogFileEntry>> = {};
  for (const [home, files] of logFileCacheByHome) {
    const fileMap: Record<string, SerializedLogFileEntry> = {};
    for (const [fileId, entry] of files) {
      fileMap[fileId] = {
        p: entry.lastPath,
        o: entry.offsetBytes,
        r: entry.records.map((item) => [
          item.record.timestampMs,
          intern(item.record.model),
          intern(item.rawModelId),
          intern(item.record.sessionId),
          item.record.totals.uncachedInputTokens,
          item.record.totals.cachedInputTokens,
          item.record.totals.cacheCreationTokens,
          item.record.totals.outputTokens,
          item.record.totals.reasoningTokens,
          item.isByok ? 1 : 0,
          item.factoryTier === undefined ? null : intern(item.factoryTier),
          item.version === undefined ? null : intern(item.version),
          item.record.dedupeKey,
        ]),
      };
    }
    homes[home] = fileMap;
  }
  return JSON.stringify({ version: DROID_CACHE_VERSION, strings, homes });
}

function decodeDroidCache(document: unknown): void {
  if (typeof document !== "object" || document === null) return;
  const root = document as {
    readonly version?: unknown;
    readonly strings?: unknown;
    readonly homes?: unknown;
  };
  const strings = root.strings;
  if (
    root.version !== DROID_CACHE_VERSION ||
    !Array.isArray(strings) ||
    !strings.every((v): v is string => typeof v === "string") ||
    typeof root.homes !== "object" ||
    root.homes === null
  ) {
    return;
  }
  const strAt = (idx: unknown): string | undefined =>
    typeof idx === "number" ? strings[idx] : undefined;

  for (const [home, rawFiles] of Object.entries(root.homes as Record<string, unknown>)) {
    if (typeof rawFiles !== "object" || rawFiles === null) continue;
    let homeMap = logFileCacheByHome.get(home);
    if (!homeMap) {
      homeMap = new Map();
      logFileCacheByHome.set(home, homeMap);
    }
    for (const [fileId, rawEntry] of Object.entries(rawFiles as Record<string, unknown>)) {
      if (homeMap.has(fileId) || typeof rawEntry !== "object" || rawEntry === null) continue;
      const entry = rawEntry as Partial<SerializedLogFileEntry>;
      if (typeof entry.p !== "string" || !isFiniteNumber(entry.o) || !Array.isArray(entry.r)) {
        continue;
      }
      const records: DroidDetailedUsageRecord[] = [];
      let valid = true;
      for (const row of entry.r) {
        if (!Array.isArray(row) || row.length !== 13) {
          valid = false;
          break;
        }
        const [
          timestampMs,
          modelIdx,
          rawModelIdx,
          sessionIdx,
          uncachedInputTokens,
          cachedInputTokens,
          cacheCreationTokens,
          outputTokens,
          reasoningTokens,
          isByokFlag,
          tierIdx,
          versionIdx,
          dedupeKey,
        ] = row as readonly unknown[];
        const model = strAt(modelIdx);
        const rawModelId = strAt(rawModelIdx);
        const sessionId = strAt(sessionIdx);
        const factoryTier = tierIdx === null ? undefined : strAt(tierIdx);
        const version = versionIdx === null ? undefined : strAt(versionIdx);
        if (
          !isFiniteNumber(timestampMs) ||
          model === undefined ||
          rawModelId === undefined ||
          sessionId === undefined ||
          !isFiniteNumber(uncachedInputTokens) ||
          !isFiniteNumber(cachedInputTokens) ||
          !isFiniteNumber(cacheCreationTokens) ||
          !isFiniteNumber(outputTokens) ||
          !isFiniteNumber(reasoningTokens) ||
          (isByokFlag !== 0 && isByokFlag !== 1) ||
          (tierIdx !== null && factoryTier === undefined) ||
          (versionIdx !== null && version === undefined) ||
          (dedupeKey !== null && typeof dedupeKey !== "string")
        ) {
          valid = false;
          break;
        }
        records.push({
          record: {
            provider: "droid",
            timestampMs,
            model,
            ...(model !== rawModelId ? { rateModel: rawModelId } : {}),
            sessionId,
            totals: {
              uncachedInputTokens,
              cachedInputTokens,
              cacheCreationTokens,
              outputTokens,
              reasoningTokens,
            },
            reportedCostUsd: null,
            speed: "standard",
            dedupeKey,
          },
          rawModelId,
          isByok: isByokFlag === 1,
          factoryTier,
          version,
          source: "log",
        });
      }
      if (!valid) continue;
      homeMap.set(fileId, {
        fileId,
        lastPath: entry.p,
        offsetBytes: entry.o,
        records,
      });
    }
  }
}

const loadDiskCacheForStateDir = Effect.fn("droidUsageReader.loadDiskCache")(function* (
  stateDir: string,
) {
  if (loadedStateDirs.has(stateDir)) return;
  loadedStateDirs.add(stateDir);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cachePath = path.join(stateDir, DROID_CACHE_FILE_NAME);
  const document = yield* fileSystem.readFileString(cachePath).pipe(
    Effect.flatMap((raw) => decodeCacheJson(raw)),
    Effect.catchCause(() => Effect.succeed(null)),
  );
  decodeDroidCache(document);
});

const schedulePersistForStateDir = Effect.fnUntraced(function* (stateDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let state = persistStateByDir.get(stateDir);
  if (state === undefined) {
    state = {
      dirty: false,
      lock: Semaphore.makeUnsafe(1),
      debounceFiber: undefined,
      pendingPersists: new Set(),
      write: undefined,
    };
    persistStateByDir.set(stateDir, state);
  }
  state.dirty = true;
  if (state.debounceFiber !== undefined) return;
  const cachePath = path.join(stateDir, DROID_CACHE_FILE_NAME);
  const persistState = state;
  const write = Effect.gen(function* () {
    if (!persistState.dirty) return;
    persistState.dirty = false;
    yield* Effect.sync(() => encodeDroidCache()).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: cachePath, contents })),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catchCause(() =>
        Effect.sync(() => {
          persistState.dirty = true;
        }),
      ),
    );
  }).pipe(persistState.lock.withPermit);
  const trackWrite = Effect.forkDetach(write).pipe(
    Effect.map((fiber) => {
      persistState.pendingPersists.add(fiber);
      fiber.addObserver(() => persistState.pendingPersists.delete(fiber));
      return fiber;
    }),
  );
  persistState.write = trackWrite.pipe(Effect.flatMap(Fiber.await), Effect.asVoid);
  persistState.debounceFiber = yield* Effect.forkDetach(
    Effect.sleep(Duration.millis(PERSIST_DEBOUNCE_MS)).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          persistState.debounceFiber = undefined;
        }),
      ),
      Effect.andThen(trackWrite),
      Effect.asVoid,
    ),
  );
});

export const awaitDroidUsageCachePersisted = (stateDir: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    const state = persistStateByDir.get(stateDir);
    if (state === undefined) return Effect.void;
    const waiting = state.debounceFiber;
    state.debounceFiber = undefined;
    return (waiting !== undefined ? Fiber.interrupt(waiting) : Effect.void).pipe(
      Effect.andThen(Fiber.awaitAll([...state.pendingPersists])),
      Effect.andThen(
        Effect.suspend(() =>
          state.dirty && state.write !== undefined ? state.write : Effect.void,
        ),
      ),
      Effect.asVoid,
    );
  });

const isNotFound = (cause: PlatformError.PlatformError) => cause.reason._tag === "NotFound";

const preciseStat = (target: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.stat(target, { bigint: true }),
    catch: () => undefined,
  }).pipe(Effect.option);

const readSliceBytes = (filePath: string, offset: number, length: number) =>
  Effect.tryPromise({
    try: async () => {
      const handle = await NodeFSP.open(filePath, "r");
      try {
        const buffer = Buffer.allocUnsafe(length);
        let readTotal = 0;
        while (readTotal < length) {
          const { bytesRead } = await handle.read(
            buffer,
            readTotal,
            length - readTotal,
            offset + readTotal,
          );
          if (bytesRead === 0) break;
          readTotal += bytesRead;
        }
        return buffer.subarray(0, readTotal);
      } finally {
        await handle.close();
      }
    },
    catch: () => undefined,
  }).pipe(Effect.option);

/**
 * Extracts a real session timestamp from the sibling `<sessionId>.jsonl` tail
 * (or first line) when `providerLockTimestamp` is absent. Never uses file mtime.
 */
const readSiblingJsonlTimestampMs = (settingsPath: string) =>
  Effect.tryPromise({
    try: async (): Promise<number | null> => {
      const jsonlPath = `${settingsPath.slice(0, -".settings.json".length)}.jsonl`;
      const stat = await NodeFSP.stat(jsonlPath);
      if (!stat.isFile() || stat.size === 0) return null;
      const handle = await NodeFSP.open(jsonlPath, "r");
      try {
        const tailLen = Math.min(stat.size, JSONL_TAIL_READ_BYTES);
        const tailBuf = Buffer.allocUnsafe(tailLen);
        const { bytesRead } = await handle.read(tailBuf, 0, tailLen, stat.size - tailLen);
        const tailText = tailBuf.subarray(0, bytesRead).toString("utf8");
        const lines = tailText.split("\n").reverse();
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed.startsWith("{")) continue;
          const decodedLine = decodeUnknownJsonOption(trimmed);
          if (Option.isNone(decodedLine)) continue;
          const parsed = asObject(decodedLine.value);
          const ts = parseTimestampMs(parsed.timestamp);
          if (ts !== null) return ts;
          if (
            typeof parsed.sessionTitleUpdatedAt === "number" &&
            Number.isFinite(parsed.sessionTitleUpdatedAt) &&
            parsed.sessionTitleUpdatedAt > 0
          ) {
            return Math.trunc(parsed.sessionTitleUpdatedAt);
          }
        }
        return null;
      } finally {
        await handle.close();
      }
    },
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => null));

function parseSessionSettingsRecords(
  sessionId: string,
  parsed: unknown,
  timestampMs: number | null,
): ReadonlyArray<DroidDetailedUsageRecord> {
  if (timestampMs === null) return [];
  const doc = asObject(parsed);
  // Strictly read `tokenUsage` only—never `inclusiveTokenUsage` (which includes child sessions).
  const tokenUsage = asObject(doc.tokenUsage);
  if (Object.keys(tokenUsage).length === 0) return [];

  const byModel = asObject(tokenUsage.byModel);
  const byModelEntries = Object.entries(byModel);
  const out: DroidDetailedUsageRecord[] = [];

  if (byModelEntries.length > 0) {
    for (const [rawModelId, rawUsage] of byModelEntries) {
      const modelId = rawModelId.trim();
      if (!modelId) continue;
      const usage = asObject(rawUsage);
      const totals = {
        uncachedInputTokens: tokenCount(usage.inputTokens),
        cachedInputTokens: tokenCount(usage.cacheReadTokens),
        cacheCreationTokens: tokenCount(usage.cacheCreationTokens),
        outputTokens: tokenCount(usage.outputTokens),
        reasoningTokens: tokenCount(usage.thinkingTokens),
      };
      if (totalTokens(totals) === 0 && totals.reasoningTokens === 0) continue;
      const isByok = isDroidByokModel(modelId);
      const modelCalls = tokenCount(usage.modelCalls);
      out.push({
        record: {
          provider: "droid",
          timestampMs,
          model: modelId,
          sessionId,
          totals,
          reportedCostUsd: null,
          speed: "standard",
          ...(modelCalls > 1 ? { modelCalls } : {}),
          dedupeKey: `droid:settings:${sessionId}:${modelId}`,
        },
        rawModelId: modelId,
        isByok,
        factoryTier: undefined,
        version: undefined,
        source: "session-settings",
      });
    }
    return out;
  }

  // No per-model breakdown: keep as unattributed volume rather than inventing a model.
  const totals = {
    uncachedInputTokens: tokenCount(tokenUsage.inputTokens),
    cachedInputTokens: tokenCount(tokenUsage.cacheReadTokens),
    cacheCreationTokens: tokenCount(tokenUsage.cacheCreationTokens),
    outputTokens: tokenCount(tokenUsage.outputTokens),
    reasoningTokens: tokenCount(tokenUsage.thinkingTokens),
  };
  if (totalTokens(totals) === 0 && totals.reasoningTokens === 0) return [];
  return [
    {
      record: {
        provider: "droid",
        timestampMs,
        model: "unattributed",
        sessionId,
        totals,
        reportedCostUsd: null,
        speed: "standard",
        dedupeKey: `droid:settings:${sessionId}:unattributed`,
      },
      rawModelId: "unattributed",
      isByok: false,
      factoryTier: undefined,
      version: undefined,
      source: "session-settings",
    },
  ];
}

const isSymbolicLink = Effect.fnUntraced(function* (targetPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.isSuccess(fileSystem.readLink(targetPath));
});

const EMPTY_SESSION_HEADER: CachedSessionHeader = {
  stamp: "",
  organizationId: undefined,
  callingSessionId: undefined,
};

/** Reads the `session_start` first line's org fields; a damaged or rotated header is simply absent. */
const readSessionHeader = Effect.fn("droidUsage.readSessionHeader")(function* (jsonlPath: string) {
  return yield* Effect.tryPromise({
    try: async (): Promise<CachedSessionHeader> => {
      const stat = await NodeFSP.stat(jsonlPath, { bigint: true });
      if (!stat.isFile() || stat.size === 0n) {
        sessionHeaderCache.delete(jsonlPath);
        return EMPTY_SESSION_HEADER;
      }
      const stamp = `${stat.size}:${stat.mtimeNs}`;
      const cached = sessionHeaderCache.get(jsonlPath);
      if (cached !== undefined && cached.stamp === stamp) return cached;

      const handle = await NodeFSP.open(jsonlPath, "r");
      let header: CachedSessionHeader;
      try {
        const fileBytes = Math.min(Number(stat.size), SESSION_HEADER_MAX_BYTES);
        const chunks: Buffer[] = [];
        let offset = 0;
        while (offset < fileBytes) {
          const toRead = Math.min(SESSION_HEADER_CHUNK_BYTES, fileBytes - offset);
          const chunk = Buffer.allocUnsafe(toRead);
          const { bytesRead } = await handle.read(chunk, 0, toRead, offset);
          if (bytesRead === 0) break;
          const slice = chunk.subarray(0, bytesRead);
          const nl = slice.indexOf(0x0a);
          if (nl >= 0) {
            chunks.push(slice.subarray(0, nl));
            break;
          }
          chunks.push(slice);
          offset += bytesRead;
        }
        const line = Buffer.concat(chunks).toString("utf8").trim();
        const decoded = line.startsWith("{") ? decodeUnknownJsonOption(line) : Option.none();
        const fields = Option.isSome(decoded) ? asObject(decoded.value) : {};
        const organizationId = asString(fields.organizationId);
        const callingSessionId = asString(fields.callingSessionId);
        header = {
          stamp,
          organizationId: organizationId.length > 0 ? organizationId : undefined,
          callingSessionId: callingSessionId.length > 0 ? callingSessionId : undefined,
        };
      } finally {
        await handle.close();
      }
      sessionHeaderCache.set(jsonlPath, header);
      return header;
    },
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => EMPTY_SESSION_HEADER));
});

/**
 * Resolves the org a session belongs to, following `callingSessionId` so child sessions inherit
 * their caller's org. Bounded because the parent chain is user-controlled file data.
 */
function makeSessionOrgResolver(
  headers: ReadonlyMap<string, CachedSessionHeader>,
): (sessionId: string) => string | undefined {
  return (sessionId: string) => {
    let current = sessionId;
    const visited = new Set<string>();
    for (let depth = 0; depth < SESSION_ORG_MAX_DEPTH; depth += 1) {
      if (current.length === 0 || visited.has(current)) return undefined;
      visited.add(current);
      const header = headers.get(current);
      if (header === undefined) return undefined;
      if (header.organizationId !== undefined) return header.organizationId;
      if (header.callingSessionId === undefined) return undefined;
      current = header.callingSessionId;
    }
    return undefined;
  };
}

const scanDroidHomeInternal = Effect.fn("droidUsage.scanHome")(function* (input: {
  readonly factoryHome: string;
  readonly windowStartMs: number;
  readonly windowEndMs?: number;
  readonly retentionCutoffMs?: number;
  readonly stateDir?: string;
}): Effect.fn.Return<
  {
    readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
    readonly detailedRecords: readonly DroidDetailedUsageRecord[];
    readonly logRecordsCount: number;
    readonly reconciledSessionsCount: number;
    readonly accountOrgId: string | undefined;
    readonly missing: boolean;
    readonly error: boolean;
  },
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (input.stateDir !== undefined) {
    yield* loadDiskCacheForStateDir(input.stateDir);
  }

  const logsDir = path.join(input.factoryHome, "logs");
  const sessionsDir = path.join(input.factoryHome, "sessions");
  let foundAnySource = false;
  let error = false;
  let cacheDirty = false;

  // Logs omit org IDs across account switches, so `~/.factory/sessions/**` headers
  // are the only stable account attribution for historical records.
  const currentOrgId = yield* readDroidCurrentOrgId(input.factoryHome);

  let homeLogCache = logFileCacheByHome.get(input.factoryHome);
  if (!homeLogCache) {
    homeLogCache = new Map();
    logFileCacheByHome.set(input.factoryHome, homeLogCache);
  }

  // 1. Walk ~/.factory/sessions once, collecting session headers and settings files to reconcile.
  const sessionJsonlPaths = new Map<string, string>();
  const settingsEntries: Array<{ readonly entryPath: string; readonly sessionId: string }> = [];
  const directories = [sessionsDir];
  while (directories.length > 0) {
    const dir = directories.pop()!;
    const names = yield* fileSystem.readDirectory(dir).pipe(
      Effect.catchTags({
        PlatformError: (cause) => {
          if (!isNotFound(cause)) error = true;
          return Effect.succeed([]);
        },
      }),
    );
    for (const name of names) {
      const entryPath = path.join(dir, name);
      if (yield* isSymbolicLink(entryPath)) continue;
      if (name.endsWith(".settings.json")) {
        foundAnySource = true;
        settingsEntries.push({
          entryPath,
          sessionId: name.slice(0, -".settings.json".length),
        });
        continue;
      }
      const statOpt = yield* preciseStat(entryPath);
      if (Option.isNone(statOpt)) continue;
      if (statOpt.value.isDirectory()) {
        directories.push(entryPath);
        continue;
      }
      if (currentOrgId !== undefined && name.endsWith(".jsonl")) {
        sessionJsonlPaths.set(name.slice(0, -".jsonl".length), entryPath);
      }
    }
  }

  const sessionHeaders = new Map<string, CachedSessionHeader>();
  if (currentOrgId !== undefined) {
    yield* Effect.forEach(
      sessionJsonlPaths,
      ([sessionId, jsonlPath]) =>
        readSessionHeader(jsonlPath).pipe(
          Effect.tap((header) =>
            Effect.sync(() => {
              if (header.organizationId !== undefined || header.callingSessionId !== undefined) {
                sessionHeaders.set(sessionId, header);
              }
            }),
          ),
        ),
      { concurrency: 8, discard: true },
    );
  }
  const resolveSessionOrgId = makeSessionOrgResolver(sessionHeaders);
  // Without a known account, every record is kept so existing home directories still report.
  const inCurrentAccount = (sessionId: string) =>
    currentOrgId === undefined || resolveSessionOrgId(sessionId) === currentOrgId;

  // 2. Incrementally scan ~/.factory/logs/droid-log-single.log* by (dev:ino, byteOffset).
  // Cached records stay account-agnostic; the filter runs when a scan produces its output.
  const logNames = yield* fileSystem.readDirectory(logsDir).pipe(
    Effect.map((names) =>
      names
        .filter((name) => DROID_LOG_FILE_PATTERN.test(name))
        .toSorted((a, b) =>
          a === "droid-log-single.log" ? 1 : b === "droid-log-single.log" ? -1 : a.localeCompare(b),
        ),
    ),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (!isNotFound(cause)) error = true;
        return Effect.succeed([]);
      },
    }),
  );

  const liveFileIds = new Set<string>();
  const outputFiles: Array<{ path: string; records: UsageRecord[] }> = [];
  const detailedRecords: DroidDetailedUsageRecord[] = [];
  const loggedSessionIds = new Set<string>();
  const loggedTotalsBySession = new Map<
    string,
    Map<
      string,
      {
        uncachedInputTokens: number;
        cachedInputTokens: number;
        cacheCreationTokens: number;
        outputTokens: number;
        reasoningTokens: number;
      }
    >
  >();
  const seenDedupeKeys = new Set<string>();

  const inWindow = (ts: number) =>
    ts >= input.windowStartMs && (input.windowEndMs === undefined || ts <= input.windowEndMs);

  const retentionFloorMs =
    input.retentionCutoffMs === undefined
      ? input.windowStartMs
      : Math.min(input.windowStartMs, input.retentionCutoffMs);

  const recordLoggedItem = (item: DroidDetailedUsageRecord, fileWindowRecords: UsageRecord[]) => {
    if (item.record.sessionId) {
      loggedSessionIds.add(item.record.sessionId);
    }
    if (!inCurrentAccount(item.record.sessionId)) return;
    if (item.record.dedupeKey !== null) {
      if (seenDedupeKeys.has(item.record.dedupeKey)) return;
      seenDedupeKeys.add(item.record.dedupeKey);
    }
    if (item.record.sessionId) {
      let modelMap = loggedTotalsBySession.get(item.record.sessionId);
      if (modelMap === undefined) {
        modelMap = new Map();
        loggedTotalsBySession.set(item.record.sessionId, modelMap);
      }
      let modelTotals = modelMap.get(item.rawModelId);
      if (modelTotals === undefined) {
        modelTotals = {
          uncachedInputTokens: 0,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        };
        modelMap.set(item.rawModelId, modelTotals);
      }
      modelTotals.uncachedInputTokens += item.record.totals.uncachedInputTokens;
      modelTotals.cachedInputTokens += item.record.totals.cachedInputTokens;
      modelTotals.cacheCreationTokens += item.record.totals.cacheCreationTokens;
      modelTotals.outputTokens += item.record.totals.outputTokens;
      modelTotals.reasoningTokens += item.record.totals.reasoningTokens;
    }
    if (!inWindow(item.record.timestampMs)) return;
    fileWindowRecords.push(item.record);
    detailedRecords.push(item);
  };

  for (const name of logNames) {
    const filePath = path.join(logsDir, name);
    if (yield* isSymbolicLink(filePath)) continue;
    const statOpt = yield* preciseStat(filePath);
    if (Option.isNone(statOpt) || !statOpt.value.isFile()) continue;

    foundAnySource = true;
    const stat = statOpt.value;
    const fileId = `${stat.dev}:${stat.ino}`;
    const size = Number(stat.size);
    liveFileIds.add(fileId);

    let entry = homeLogCache.get(fileId);
    if (entry === undefined) {
      entry = { fileId, lastPath: filePath, offsetBytes: 0, records: [] };
      homeLogCache.set(fileId, entry);
      cacheDirty = true;
    } else if (entry.lastPath !== filePath) {
      entry.lastPath = filePath;
      cacheDirty = true;
    }

    // Truncation / replacement at same inode resets offset to 0.
    if (size < entry.offsetBytes) {
      entry.offsetBytes = 0;
      entry.records = [];
      cacheDirty = true;
    }

    if (size > entry.offsetBytes) {
      const startOffset = entry.offsetBytes;
      const chunkOpt = yield* readSliceBytes(filePath, startOffset, size - startOffset);
      if (Option.isNone(chunkOpt)) {
        error = true;
      } else {
        const chunk = chunkOpt.value;
        // Only consume complete newline-terminated lines so a line mid-write is parsed next pass.
        const lastNewline = chunk.lastIndexOf(0x0a);
        if (lastNewline >= 0) {
          let lineStart = 0;
          while (lineStart <= lastNewline) {
            const nextNewline = chunk.indexOf(0x0a, lineStart);
            if (nextNewline < 0 || nextNewline > lastNewline) break;
            const lineText = chunk.subarray(lineStart, nextNewline).toString("utf8");
            const parsed = parseDroidLogLine(lineText, {
              fileId,
              byteOffset: startOffset + lineStart,
            });
            if (parsed !== null) {
              entry.records.push(parsed);
            }
            lineStart = nextNewline + 1;
          }
          entry.offsetBytes = startOffset + lastNewline + 1;
          cacheDirty = true;
        }
      }
    }

    const fileWindowRecords: UsageRecord[] = [];
    for (const item of entry.records) {
      recordLoggedItem(item, fileWindowRecords);
    }
    outputFiles.push({ path: filePath, records: fileWindowRecords });
  }

  // Keep cached records from rotated-out logs while they remain inside the retention window.
  for (const [cachedFileId, entry] of homeLogCache) {
    if (liveFileIds.has(cachedFileId)) continue;
    const retained = entry.records.filter((item) => item.record.timestampMs >= retentionFloorMs);
    if (retained.length === 0) {
      if (!error) {
        homeLogCache.delete(cachedFileId);
        cacheDirty = true;
      }
      continue;
    }
    foundAnySource = true;
    if (!error && retained.length !== entry.records.length) {
      entry.records = retained;
      cacheDirty = true;
    }
    const fileWindowRecords: UsageRecord[] = [];
    for (const item of retained) {
      recordLoggedItem(item, fileWindowRecords);
    }
    if (fileWindowRecords.length > 0) {
      outputFiles.push({ path: entry.lastPath, records: fileWindowRecords });
    }
  }

  const logRecordsCount = detailedRecords.length;

  // 3. Reconcile ~/.factory/sessions/**/*.settings.json for unlogged sessions or rotated log deltas.
  let reconciledSessionsCount = 0;
  for (const { entryPath, sessionId } of settingsEntries) {
    if (!inCurrentAccount(sessionId)) continue;

    const statOpt = yield* preciseStat(entryPath);
    if (Option.isNone(statOpt) || !statOpt.value.isFile()) continue;
    const stamp = `${statOpt.value.size}:${statOpt.value.mtimeNs}`;

    let cachedSettings = settingsFileCache.get(entryPath);
    if (cachedSettings === undefined || cachedSettings.stamp !== stamp) {
      const rawOpt = yield* fileSystem.readFileString(entryPath).pipe(Effect.option);
      if (Option.isNone(rawOpt)) {
        error = true;
        continue;
      }
      const decodedSettings = decodeUnknownJsonOption(rawOpt.value);
      if (Option.isNone(decodedSettings)) {
        continue;
      }
      const parsedJson = decodedSettings.value;
      const doc = asObject(parsedJson);
      let timestampMs = parseTimestampMs(doc.providerLockTimestamp);
      if (timestampMs === null) {
        timestampMs = yield* readSiblingJsonlTimestampMs(entryPath);
      }
      const parsedRecords = parseSessionSettingsRecords(sessionId, parsedJson, timestampMs);
      cachedSettings = {
        stamp,
        sessionId,
        timestampMs,
        records: parsedRecords,
      };
      settingsFileCache.set(entryPath, cachedSettings);
    }

    if (cachedSettings.timestampMs === null || !inWindow(cachedSettings.timestampMs)) {
      continue;
    }
    const isPartiallyLogged = loggedSessionIds.has(sessionId);
    const sessionLogModels = isPartiallyLogged ? loggedTotalsBySession.get(sessionId) : undefined;
    const fileRecords: UsageRecord[] = [];
    for (const item of cachedSettings.records) {
      let emitted = item;
      if (isPartiallyLogged) {
        let loggedUncached = 0;
        let loggedCached = 0;
        let loggedCacheWrite = 0;
        let loggedOutput = 0;
        let loggedReasoning = 0;
        if (sessionLogModels !== undefined) {
          if (item.rawModelId === "unattributed") {
            for (const t of sessionLogModels.values()) {
              loggedUncached += t.uncachedInputTokens;
              loggedCached += t.cachedInputTokens;
              loggedCacheWrite += t.cacheCreationTokens;
              loggedOutput += t.outputTokens;
              loggedReasoning += t.reasoningTokens;
            }
          } else {
            const matched =
              sessionLogModels.get(item.rawModelId) ?? sessionLogModels.get(item.record.model);
            if (matched !== undefined) {
              loggedUncached = matched.uncachedInputTokens;
              loggedCached = matched.cachedInputTokens;
              loggedCacheWrite = matched.cacheCreationTokens;
              loggedOutput = matched.outputTokens;
              loggedReasoning = matched.reasoningTokens;
            }
          }
        }
        const deltaTotals = {
          uncachedInputTokens: Math.max(0, item.record.totals.uncachedInputTokens - loggedUncached),
          cachedInputTokens: Math.max(0, item.record.totals.cachedInputTokens - loggedCached),
          cacheCreationTokens: Math.max(
            0,
            item.record.totals.cacheCreationTokens - loggedCacheWrite,
          ),
          outputTokens: Math.max(0, item.record.totals.outputTokens - loggedOutput),
          reasoningTokens: Math.max(0, item.record.totals.reasoningTokens - loggedReasoning),
        };
        if (totalTokens(deltaTotals) === 0 && deltaTotals.reasoningTokens === 0) continue;
        const { modelCalls: _modelCalls, ...baseRecord } = item.record;
        emitted = {
          ...item,
          record: {
            ...baseRecord,
            totals: deltaTotals,
            dedupeKey: `droid:settings-delta:${sessionId}:${item.rawModelId}`,
          },
        };
      }
      if (emitted.record.dedupeKey !== null) {
        if (seenDedupeKeys.has(emitted.record.dedupeKey)) continue;
        seenDedupeKeys.add(emitted.record.dedupeKey);
      }
      fileRecords.push(emitted.record);
      detailedRecords.push(emitted);
    }
    if (fileRecords.length > 0) {
      reconciledSessionsCount += 1;
      outputFiles.push({ path: entryPath, records: fileRecords });
    }
  }

  if (cacheDirty && input.stateDir !== undefined) {
    yield* schedulePersistForStateDir(input.stateDir);
  }

  return {
    files: outputFiles,
    detailedRecords,
    logRecordsCount,
    reconciledSessionsCount,
    accountOrgId: currentOrgId,
    missing: !foundAnySource && !error,
    error,
  };
}, scanLock.withPermit);

/**
 * Fine-grained Droid usage reader exported for Stage 3 subscription value / multiplier
 * calculations (preserves `isByok`, `factoryTier`, `version`, and `source`).
 */
export const readDroidDetailedUsage = Effect.fn("readDroidDetailedUsage")(function* (
  input: ReadDroidDetailedUsageInput,
): Effect.fn.Return<DroidDetailedUsageResult, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const factoryHome = input.factoryHome
    ? path.resolve(expandHomePath(input.factoryHome, homeDirectory))
    : path.join(homeDirectory, ".factory");

  const result = yield* scanDroidHomeInternal({
    factoryHome,
    windowStartMs: input.windowStartMs,
    ...(input.windowEndMs === undefined ? {} : { windowEndMs: input.windowEndMs }),
    ...(input.stateDir === undefined ? {} : { stateDir: input.stateDir }),
  });

  return {
    factoryHome,
    records: result.detailedRecords,
    logRecordsCount: result.logRecordsCount,
    reconciledSessionsCount: result.reconciledSessionsCount,
    missing: result.missing,
    error: result.error,
  };
});

const resolveDroidUsageHomes = Effect.fn("resolveDroidUsageHomes")(function* (
  instances: ReadonlyArray<{
    readonly config: DroidSettings | undefined;
    readonly environment: NodeJS.ProcessEnv;
  }>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const roots = new Set<string>();
  const candidates: string[] = [];

  for (const instance of instances) {
    const configured = instance.config?.homePath?.trim();
    if (configured) {
      candidates.push(configured);
      continue;
    }
    const envHome = instance.environment.FACTORY_HOME?.trim();
    if (envHome) {
      candidates.push(envHome);
      continue;
    }
    candidates.push(path.join(homeDirectory, ".factory"));
  }
  if (candidates.length === 0) {
    candidates.push(path.join(homeDirectory, ".factory"));
  }

  for (const raw of candidates) {
    const resolved = path.resolve(expandHomePath(raw, homeDirectory));
    roots.add(yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)));
  }
  return [...roots];
});

export type DroidUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const droidUsageReader: ProviderUsageReader<DroidSettings, DroidUsageReaderEnv> = {
  kind: "scan",
  provider: "droid",
  awaitPersisted: awaitDroidUsageCachePersisted,
  scan: Effect.fn("droidUsageReader.scan")(function* ({
    instances,
    windowStartMs,
    retentionCutoffMs,
    fromMemory,
    maxStaleMs,
    stateDir,
  }) {
    if (instances.length === 0) return [];
    if (stateDir !== undefined) yield* loadDiskCacheForStateDir(stateDir);
    const homes = yield* resolveDroidUsageHomes(instances);
    const nowMs = yield* Clock.currentTimeMillis;

    const filterFiles = (
      files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[],
    ) =>
      files.map((file) => ({
        path: file.path,
        records: file.records.filter((record) => record.timestampMs >= windowStartMs),
      }));

    return yield* Effect.forEach(
      homes,
      (dir) =>
        Effect.gen(function* () {
          const cached = homeScanCache.get(dir);
          // A different signed-in org must not serve the previous account's cached scan.
          const cachedMatchesAccount =
            cached !== undefined && cached.accountOrgId === (yield* readDroidCurrentOrgId(dir));
          if (
            maxStaleMs !== undefined &&
            maxStaleMs > 0 &&
            cachedMatchesAccount &&
            cached.coveredSinceMs <= windowStartMs &&
            nowMs - cached.scannedAtMs <= maxStaleMs
          ) {
            return {
              dir,
              files: cached.missing && !cached.error ? null : filterFiles(cached.files),
              status: cached.error ? ("partial" as const) : ("ok" as const),
              ...(cached.error ? { message: "Some Factory Droid history could not be read." } : {}),
            };
          }
          if (
            fromMemory === true &&
            cachedMatchesAccount &&
            cached.coveredSinceMs <= windowStartMs
          ) {
            return {
              dir,
              files: cached.missing && !cached.error ? null : filterFiles(cached.files),
              status: cached.error ? ("partial" as const) : ("ok" as const),
              ...(cached.error ? { message: "Some Factory Droid history could not be read." } : {}),
              refreshing: true as const,
            };
          }

          const result = yield* scanDroidHomeInternal({
            factoryHome: dir,
            windowStartMs,
            ...(retentionCutoffMs === undefined ? {} : { retentionCutoffMs }),
            ...(stateDir === undefined ? {} : { stateDir }),
          });
          if (!result.error) {
            homeScanCache.set(dir, {
              scannedAtMs: yield* Clock.currentTimeMillis,
              coveredSinceMs: windowStartMs,
              accountOrgId: result.accountOrgId,
              files: result.files,
              missing: result.missing,
              error: false,
            });
          } else {
            homeScanCache.delete(dir);
          }

          return {
            dir,
            files: result.missing && !result.error ? null : result.files,
            status: result.error ? ("partial" as const) : ("ok" as const),
            ...(result.error ? { message: "Some Factory Droid history could not be read." } : {}),
          };
        }),
      { concurrency: "unbounded" },
    );
  }),
};
