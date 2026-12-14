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

const DROID_LOG_FILE_PATTERN = /^droid-log-single\.log(?:\..+)?$/;
const STREAMING_RESULT_MARKER = "[Agent] Streaming result | Context: ";
const DROID_CACHE_FILE_NAME = "droid-log-scan-cache-v1.json";
const DROID_CACHE_VERSION = 1 as const;
const PERSIST_DEBOUNCE_MS = 2_000;
const JSONL_TAIL_READ_BYTES = 16_384;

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
  readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
  readonly missing: boolean;
  readonly error: boolean;
}

const logFileCacheByHome = new Map<string, Map<string, CachedLogFile>>();
const settingsFileCache = new Map<string, CachedSettingsFile>();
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

const scanDroidHomeInternal = Effect.fn("droidUsage.scanHome")(function* (input: {
  readonly factoryHome: string;
  readonly windowStartMs: number;
  readonly windowEndMs?: number;
  readonly stateDir?: string;
}): Effect.fn.Return<
  {
    readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
    readonly detailedRecords: readonly DroidDetailedUsageRecord[];
    readonly logRecordsCount: number;
    readonly reconciledSessionsCount: number;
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

  let homeLogCache = logFileCacheByHome.get(input.factoryHome);
  if (!homeLogCache) {
    homeLogCache = new Map();
    logFileCacheByHome.set(input.factoryHome, homeLogCache);
  }

  // 1. Incrementally scan ~/.factory/logs/droid-log-single.log* by (dev:ino, byteOffset)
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
  const seenDedupeKeys = new Set<string>();

  const inWindow = (ts: number) =>
    ts >= input.windowStartMs && (input.windowEndMs === undefined || ts <= input.windowEndMs);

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
      if (item.record.sessionId) {
        loggedSessionIds.add(item.record.sessionId);
      }
      if (!inWindow(item.record.timestampMs)) continue;
      if (item.record.dedupeKey !== null) {
        if (seenDedupeKeys.has(item.record.dedupeKey)) continue;
        seenDedupeKeys.add(item.record.dedupeKey);
      }
      fileWindowRecords.push(item.record);
      detailedRecords.push(item);
    }
    outputFiles.push({ path: filePath, records: fileWindowRecords });
  }

  // Prune deleted rotated log files from cache.
  if (!error) {
    for (const cachedFileId of homeLogCache.keys()) {
      if (!liveFileIds.has(cachedFileId)) {
        homeLogCache.delete(cachedFileId);
        cacheDirty = true;
      }
    }
  }

  const logRecordsCount = detailedRecords.length;

  // 2. Reconcile ~/.factory/sessions/**/*.settings.json for sessions NOT present in logs
  let reconciledSessionsCount = 0;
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
        const sessionId = name.slice(0, -".settings.json".length);
        // Never double-count sessions already represented in logs.
        if (loggedSessionIds.has(sessionId)) continue;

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
        const fileRecords: UsageRecord[] = [];
        for (const item of cachedSettings.records) {
          if (item.record.dedupeKey !== null) {
            if (seenDedupeKeys.has(item.record.dedupeKey)) continue;
            seenDedupeKeys.add(item.record.dedupeKey);
          }
          fileRecords.push(item.record);
          detailedRecords.push(item);
        }
        if (fileRecords.length > 0) {
          reconciledSessionsCount += 1;
          outputFiles.push({ path: entryPath, records: fileRecords });
        }
      } else if (!name.includes(".")) {
        const statOpt = yield* preciseStat(entryPath);
        if (Option.isSome(statOpt) && statOpt.value.isDirectory()) {
          directories.push(entryPath);
        }
      } else {
        // Handle workspace-encoded directories like `-Users-foo-bar.baz`
        const statOpt = yield* preciseStat(entryPath);
        if (Option.isSome(statOpt) && statOpt.value.isDirectory()) {
          directories.push(entryPath);
        }
      }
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
          if (
            maxStaleMs !== undefined &&
            maxStaleMs > 0 &&
            cached !== undefined &&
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
            cached !== undefined &&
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
            ...(stateDir === undefined ? {} : { stateDir }),
          });
          if (!result.error) {
            homeScanCache.set(dir, {
              scannedAtMs: yield* Clock.currentTimeMillis,
              coveredSinceMs: windowStartMs,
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
