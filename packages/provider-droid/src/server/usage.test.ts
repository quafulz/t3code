import * as NodeServices from "@effect/platform-node/NodeServices";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderUsageScan } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { DroidSettings } from "../settings.ts";
import {
  awaitDroidUsageCachePersisted,
  droidUsageReader,
  isDroidByokModel,
  parseDroidLogLine,
  readDroidDetailedUsage,
  resetDroidUsageCachesForTest,
} from "./usage.ts";

const decodeDroidSettings = Schema.decodeEffect(DroidSettings);
const WINDOW_START_MS = Date.parse("2026-04-15T00:00:00.000Z");

function makeSessionHeaderLine(input: {
  readonly id: string;
  readonly organizationId?: string;
  readonly callingSessionId?: string;
  readonly title?: string;
}): string {
  return JSON.stringify({
    type: "session_start",
    id: input.id,
    ...(input.title === undefined ? {} : { title: input.title }),
    ...(input.organizationId === undefined ? {} : { organizationId: input.organizationId }),
    ...(input.callingSessionId === undefined ? {} : { callingSessionId: input.callingSessionId }),
  });
}

function makeSessionSettings(sessionId: string, inputTokens: number): string {
  return JSON.stringify({
    tokenUsage: { byModel: { "claude-sonnet-5-5": { inputTokens, outputTokens: 10 } } },
    providerLockTimestamp: "2026-04-15T09:30:00.000Z",
    sessionId,
  });
}

function makeStreamingLogLine(input: {
  readonly timestamp: string;
  readonly modelId: string;
  readonly sessionId: string;
  readonly isByok: boolean | "true" | "false";
  readonly inputTokens: number;
  readonly cacheReadInputTokens?: number;
  readonly cachedTokensWritten?: number;
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
  readonly upstreamResponseId?: string;
  readonly factoryTier?: string;
}): string {
  const payload = {
    inputTokens: input.inputTokens,
    cacheReadInputTokens: input.cacheReadInputTokens ?? 0,
    cachedTokensWritten: input.cachedTokensWritten ?? 0,
    outputTokens: input.outputTokens,
    reasoningTokens: input.reasoningTokens ?? 0,
    ...(input.upstreamResponseId ? { upstreamResponseId: input.upstreamResponseId } : {}),
    tags: {
      modelId: input.modelId,
      sessionId: input.sessionId,
      isByok: input.isByok,
      ...(input.factoryTier ? { factoryTier: input.factoryTier } : {}),
      version: "1.33.0",
    },
  };
  return `[${input.timestamp}] INFO: [Agent] Streaming result | Context: ${JSON.stringify(payload)}`;
}

describe("parseDroidLogLine", () => {
  it("parses standard and BYOK streaming result lines and preserves reasoningTokens", () => {
    const standardLine = makeStreamingLogLine({
      timestamp: "2026-04-15T08:00:00.000Z",
      modelId: "claude-opus-5-5",
      sessionId: "sess-1",
      isByok: "false",
      inputTokens: 120,
      cacheReadInputTokens: 4000,
      cachedTokensWritten: 300,
      outputTokens: 50,
      reasoningTokens: 200,
      upstreamResponseId: "resp-1",
      factoryTier: "max",
    });

    const parsed = parseDroidLogLine(standardLine, { fileId: "1:100", byteOffset: 0 });
    expect(parsed).not.toBeNull();
    expect(parsed!.isByok).toBe(false);
    expect(parsed!.rawModelId).toBe("claude-opus-5-5");
    expect(parsed!.factoryTier).toBe("max");
    expect(parsed!.record.model).toBe("claude-opus-5-5");
    // Must preserve original reasoningTokens without adding into outputTokens.
    expect(parsed!.record.totals).toEqual({
      uncachedInputTokens: 120,
      cachedInputTokens: 4000,
      cacheCreationTokens: 300,
      outputTokens: 50,
      reasoningTokens: 200,
    });

    const byokLine = makeStreamingLogLine({
      timestamp: "2026-04-15T08:05:00.000Z",
      modelId: "gpt-6-luna",
      sessionId: "sess-byok",
      isByok: "true",
      inputTokens: 80,
      outputTokens: 20,
    });
    const byokParsed = parseDroidLogLine(byokLine, { fileId: "1:100", byteOffset: 256 });
    expect(byokParsed).not.toBeNull();
    expect(byokParsed!.isByok).toBe(true);
    expect(byokParsed!.rawModelId).toBe("gpt-6-luna");
    expect(byokParsed!.record.model).toBe("custom:gpt-6-luna");
    expect(byokParsed!.record.rateModel).toBe("gpt-6-luna");
    expect(isDroidByokModel(byokParsed!.record.model)).toBe(true);
  });

  it("skips Settings loaded, Token usage restored, malformed JSON, and zero-token lines", () => {
    expect(
      parseDroidLogLine(
        `[2026-04-15T08:00:00.000Z] INFO: Settings loaded | [Agent] Streaming result | Context: {"inputTokens":10,"outputTokens":5,"tags":{"modelId":"gpt-6-luna"}}`,
      ),
    ).toBeNull();
    expect(
      parseDroidLogLine(
        `[2026-04-15T08:00:00.000Z] INFO: Token usage restored | [Agent] Streaming result | Context: {"inputTokens":10,"outputTokens":5,"tags":{"modelId":"gpt-6-luna"}}`,
      ),
    ).toBeNull();
    expect(
      parseDroidLogLine(
        `[2026-04-15T08:00:00.000Z] INFO: [Agent] Streaming result | Context: {not-valid-json`,
      ),
    ).toBeNull();
    expect(
      parseDroidLogLine(
        makeStreamingLogLine({
          timestamp: "2026-04-15T08:00:00.000Z",
          modelId: "gpt-6-luna",
          sessionId: "sess-zero",
          isByok: false,
          inputTokens: 0,
          outputTokens: 0,
        }),
      ),
    ).toBeNull();
  });
});

describe("readDroidDetailedUsage", () => {
  it.effect("tracks incremental byte offsets across appends, rotation, and disk cache reload", () =>
    Effect.gen(function* () {
      resetDroidUsageCachesForTest();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-droid-usage-" });
      const factoryHome = path.join(tmp, ".factory");
      const logsDir = path.join(factoryHome, "logs");
      const stateDir = path.join(tmp, "state");
      yield* fs.makeDirectory(logsDir, { recursive: true });
      yield* fs.makeDirectory(stateDir, { recursive: true });

      const logPath = path.join(logsDir, "droid-log-single.log");
      const line1 = makeStreamingLogLine({
        timestamp: "2026-04-15T08:00:00.000Z",
        modelId: "gpt-6-luna",
        sessionId: "sess-rot",
        isByok: "false",
        inputTokens: 100,
        outputTokens: 20,
      });
      yield* fs.writeFileString(logPath, `${line1}\n`);

      const windowStartMs = Date.parse("2026-04-15T00:00:00.000Z");
      const first = yield* readDroidDetailedUsage({ factoryHome, windowStartMs, stateDir });
      expect(first.logRecordsCount).toBe(1);
      expect(first.records).toHaveLength(1);
      expect(first.records[0]!.record.totals.uncachedInputTokens).toBe(100);

      // Append a second line to the same inode and verify incremental resume.
      const line2 = makeStreamingLogLine({
        timestamp: "2026-04-15T08:10:00.000Z",
        modelId: "gpt-6-luna",
        sessionId: "sess-rot",
        isByok: "false",
        inputTokens: 50,
        outputTokens: 10,
      });
      yield* fs.writeFileString(logPath, `${line2}\n`, { flag: "a" });

      const second = yield* readDroidDetailedUsage({ factoryHome, windowStartMs, stateDir });
      expect(second.logRecordsCount).toBe(2);
      expect(second.records).toHaveLength(2);

      // Simulate log rotation: rename current log to .1 and create a fresh droid-log-single.log.
      const rotatedPath = path.join(logsDir, "droid-log-single.log.1");
      yield* fs.rename(logPath, rotatedPath);
      const line3 = makeStreamingLogLine({
        timestamp: "2026-04-15T08:20:00.000Z",
        modelId: "claude-opus-5-5",
        sessionId: "sess-rot-2",
        isByok: "false",
        inputTokens: 300,
        outputTokens: 60,
      });
      yield* fs.writeFileString(logPath, `${line3}\n`);

      const third = yield* readDroidDetailedUsage({ factoryHome, windowStartMs, stateDir });
      expect(third.logRecordsCount).toBe(3);
      expect(third.records).toHaveLength(3);
      expect(third.records.reduce((sum, r) => sum + r.record.totals.uncachedInputTokens, 0)).toBe(
        450,
      );

      // Wait for debounced disk cache write, verify cache file exists, then reload from disk.
      yield* awaitDroidUsageCachePersisted(stateDir);
      expect(yield* fs.exists(path.join(stateDir, "droid-log-scan-cache-v1.json"))).toBe(true);
      resetDroidUsageCachesForTest();
      const reloaded = yield* readDroidDetailedUsage({ factoryHome, windowStartMs, stateDir });
      expect(reloaded.records).toHaveLength(3);
      expect(
        reloaded.records.reduce((sum, r) => sum + r.record.totals.uncachedInputTokens, 0),
      ).toBe(450);

      // Even after the rotated .1 file is deleted by Droid, records inside windowStartMs stay retained in cache.
      yield* fs.remove(rotatedPath);
      resetDroidUsageCachesForTest();
      const afterRotationDelete = yield* readDroidDetailedUsage({
        factoryHome,
        windowStartMs,
        stateDir,
      });
      expect(afterRotationDelete.records).toHaveLength(3);
      expect(
        afterRotationDelete.records.reduce(
          (sum, r) => sum + r.record.totals.uncachedInputTokens,
          0,
        ),
      ).toBe(450);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reconciles unlogged sessions from tokenUsage.byModel without double-counting, inclusiveTokenUsage, or mtime bucketing",
    () =>
      Effect.gen(function* () {
        resetDroidUsageCachesForTest();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-droid-reconcile-" });
        const factoryHome = path.join(tmp, ".factory");
        const logsDir = path.join(factoryHome, "logs");
        const projectDir = path.join(factoryHome, "sessions", "-Users-test-project");
        yield* fs.makeDirectory(logsDir, { recursive: true });
        yield* fs.makeDirectory(projectDir, { recursive: true });

        // Session A exists in logs AND in settings.json -> must NOT be double-counted.
        const logLine = makeStreamingLogLine({
          timestamp: "2026-04-15T09:00:00.000Z",
          modelId: "gpt-6-luna",
          sessionId: "sess-logged",
          isByok: "false",
          inputTokens: 200,
          outputTokens: 40,
        });
        yield* fs.writeFileString(path.join(logsDir, "droid-log-single.log"), `${logLine}\n`);
        yield* fs.writeFileString(
          path.join(projectDir, "sess-logged.settings.json"),
          JSON.stringify({
            tokenUsage: {
              byModel: {
                "gpt-6-luna": { inputTokens: 200, outputTokens: 40, modelCalls: 1 },
              },
            },
          }),
        );
        yield* fs.writeFileString(
          path.join(projectDir, "sess-logged.jsonl"),
          `${JSON.stringify({ timestamp: "2026-04-15T09:00:00.000Z" })}\n`,
        );

        // Session B is NOT in logs; has sibling .jsonl timestamp AND inclusiveTokenUsage (must ignore inclusive!).
        yield* fs.writeFileString(
          path.join(projectDir, "sess-archived.settings.json"),
          JSON.stringify({
            tokenUsage: {
              byModel: {
                "claude-sonnet-5-5": {
                  inputTokens: 500,
                  cacheReadTokens: 1000,
                  cacheCreationTokens: 100,
                  outputTokens: 90,
                  thinkingTokens: 30,
                  modelCalls: 2,
                },
              },
            },
            inclusiveTokenUsage: {
              byModel: {
                "claude-sonnet-5-5": {
                  inputTokens: 99999,
                  outputTokens: 99999,
                },
              },
            },
          }),
        );
        yield* fs.writeFileString(
          path.join(projectDir, "sess-archived.jsonl"),
          `${JSON.stringify({ timestamp: "2026-04-15T09:30:00.000Z" })}\n`,
        );

        // Session C has settings.json with fresh mtime today, but NO sibling .jsonl timestamp -> must NOT bucket by mtime!
        yield* fs.writeFileString(
          path.join(projectDir, "sess-no-ts.settings.json"),
          JSON.stringify({
            tokenUsage: {
              byModel: {
                "gpt-6-luna": { inputTokens: 777, outputTokens: 88 },
              },
            },
          }),
        );

        const result = yield* readDroidDetailedUsage({
          factoryHome,
          windowStartMs: Date.parse("2026-04-15T00:00:00.000Z"),
        });

        expect(result.logRecordsCount).toBe(1);
        expect(result.reconciledSessionsCount).toBe(1);
        expect(result.records).toHaveLength(2);

        const logged = result.records.find((r) => r.record.sessionId === "sess-logged");
        expect(logged?.source).toBe("log");
        expect(logged?.record.totals.uncachedInputTokens).toBe(200);

        const reconciled = result.records.find((r) => r.record.sessionId === "sess-archived");
        expect(reconciled?.source).toBe("session-settings");
        expect(reconciled?.record.model).toBe("claude-sonnet-5-5");
        expect(reconciled?.record.totals).toEqual({
          uncachedInputTokens: 500,
          cachedInputTokens: 1000,
          cacheCreationTokens: 100,
          outputTokens: 90,
          reasoningTokens: 30,
        });
        expect(reconciled?.record.timestampMs).toBe(Date.parse("2026-04-15T09:30:00.000Z"));

        // Confirm sess-no-ts was NOT fabricated using file mtime.
        expect(result.records.find((r) => r.record.sessionId === "sess-no-ts")).toBeUndefined();

        // Session D has 1 recent turn in logs (200/40) and earlier rotated turns in settings.json (500/100) -> recovers delta (300/60).
        const partialLogLine = makeStreamingLogLine({
          timestamp: "2026-04-15T10:00:00.000Z",
          modelId: "gpt-6-luna",
          sessionId: "sess-partial",
          isByok: "false",
          inputTokens: 200,
          outputTokens: 40,
        });
        yield* fs.writeFileString(
          path.join(logsDir, "droid-log-single.log"),
          `${logLine}\n${partialLogLine}\n`,
        );
        yield* fs.writeFileString(
          path.join(projectDir, "sess-partial.settings.json"),
          JSON.stringify({
            tokenUsage: {
              byModel: {
                "gpt-6-luna": { inputTokens: 500, outputTokens: 100, modelCalls: 3 },
              },
            },
          }),
        );
        yield* fs.writeFileString(
          path.join(projectDir, "sess-partial.jsonl"),
          `${JSON.stringify({ timestamp: "2026-04-15T09:45:00.000Z" })}\n`,
        );

        resetDroidUsageCachesForTest();
        const withPartial = yield* readDroidDetailedUsage({
          factoryHome,
          windowStartMs: Date.parse("2026-04-15T00:00:00.000Z"),
        });
        const partialRecords = withPartial.records.filter(
          (r) => r.record.sessionId === "sess-partial",
        );
        expect(partialRecords).toHaveLength(2);
        expect(partialRecords.reduce((s, r) => s + r.record.totals.uncachedInputTokens, 0)).toBe(
          500,
        );
        expect(partialRecords.reduce((s, r) => s + r.record.totals.outputTokens, 0)).toBe(100);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

/**
 * Builds a home with two accounts' history plus the edge cases the filter must survive:
 * a child session inheriting its caller's org, a log-only session with no header at all,
 * and a settings-only session that has to be reconciled.
 */
function makeMultiAccountHome(fs: FileSystem.FileSystem, path: Path.Path, root: string) {
  return Effect.gen(function* () {
    const factoryHome = path.join(root, ".factory");
    const logsDir = path.join(factoryHome, "logs");
    const projectDir = path.join(factoryHome, "sessions", "-Users-test-project");
    yield* fs.makeDirectory(logsDir, { recursive: true });
    yield* fs.makeDirectory(projectDir, { recursive: true });

    const writeHeader = (sessionId: string, line: string) =>
      fs.writeFileString(path.join(projectDir, `${sessionId}.jsonl`), `${line}\n`);

    yield* writeHeader("sess-a", makeSessionHeaderLine({ id: "sess-a", organizationId: "org-a" }));
    yield* writeHeader("sess-b", makeSessionHeaderLine({ id: "sess-b", organizationId: "org-b" }));
    // Child session: long (>4KB) first line, inherits org from sess-a via `callingSessionId`.
    yield* writeHeader(
      "sess-a-child",
      makeSessionHeaderLine({
        id: "sess-a-child",
        title: "x".repeat(6_000),
        callingSessionId: "sess-a",
      }),
    );

    const logLines = [
      makeStreamingLogLine({
        timestamp: "2026-04-15T08:00:00.000Z",
        modelId: "gpt-6-luna",
        sessionId: "sess-a",
        isByok: "false",
        inputTokens: 100,
        outputTokens: 10,
      }),
      makeStreamingLogLine({
        timestamp: "2026-04-15T08:10:00.000Z",
        modelId: "gpt-6-luna",
        sessionId: "sess-b",
        isByok: "false",
        inputTokens: 200,
        outputTokens: 20,
      }),
      makeStreamingLogLine({
        timestamp: "2026-04-15T08:20:00.000Z",
        modelId: "gpt-6-luna",
        sessionId: "sess-a-child",
        isByok: "false",
        inputTokens: 400,
        outputTokens: 40,
      }),
      // No session file exists, so its org is unknowable: filtered out while an org is known.
      makeStreamingLogLine({
        timestamp: "2026-04-15T08:30:00.000Z",
        modelId: "gpt-6-luna",
        sessionId: "sess-orphan",
        isByok: "false",
        inputTokens: 800,
        outputTokens: 80,
      }),
    ].join("\n");
    yield* fs.writeFileString(path.join(logsDir, "droid-log-single.log"), `${logLines}\n`);

    // Settings-only sessions (not in logs) for both accounts.
    yield* fs.writeFileString(
      path.join(projectDir, "sess-a-archived.settings.json"),
      makeSessionSettings("sess-a-archived", 500),
    );
    yield* writeHeader(
      "sess-a-archived",
      makeSessionHeaderLine({ id: "sess-a-archived", organizationId: "org-a" }),
    );
    yield* fs.writeFileString(
      path.join(projectDir, "sess-b-archived.settings.json"),
      makeSessionSettings("sess-b-archived", 600),
    );
    yield* writeHeader(
      "sess-b-archived",
      makeSessionHeaderLine({ id: "sess-b-archived", organizationId: "org-b" }),
    );

    return factoryHome;
  });
}

describe("droidUsageReader account filtering", () => {
  it.effect(
    "counts only the signed-in org's sessions, sub-sessions included, in both readers",
    () =>
      Effect.gen(function* () {
        resetDroidUsageCachesForTest();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-droid-org-scan-" });
        const factoryHome = yield* makeMultiAccountHome(fs, path, tmp);
        yield* fs.writeFileString(
          path.join(factoryHome, "org-managed-settings.cache.json"),
          JSON.stringify({ orgId: "org-a" }),
        );

        const detailed = yield* readDroidDetailedUsage({
          factoryHome,
          windowStartMs: WINDOW_START_MS,
        });
        expect(detailed.records.map((item) => item.record.sessionId).toSorted()).toEqual([
          "sess-a",
          "sess-a-archived",
          "sess-a-child",
        ]);
        expect(detailed.logRecordsCount).toBe(2);
        expect(detailed.reconciledSessionsCount).toBe(1);

        if (droidUsageReader.kind !== "scan") throw new Error("Expected a Droid scan reader");
        const scanReader = droidUsageReader;
        const droidSettings = yield* decodeDroidSettings({
          enabled: true,
          homePath: factoryHome,
        });
        const scan = (maxStaleMs?: number) =>
          scanReader
            .scan({
              instances: [
                {
                  instanceId: ProviderInstanceId.make("droid"),
                  config: droidSettings,
                  environment: {},
                  configured: true,
                },
              ],
              settings: DEFAULT_SERVER_SETTINGS,
              windowStartMs: WINDOW_START_MS,
              retentionCutoffMs: WINDOW_START_MS,
              awaitRefresh: true,
              ...(maxStaleMs === undefined ? {} : { maxStaleMs }),
            })
            .pipe(
              Effect.provideService(HostProcess.Environment, {}),
              Effect.provideService(HostProcess.HomeDirectory, tmp),
            );

        const sessionIdsOf = (sources: ReadonlyArray<ProviderUsageScan>) =>
          (sources[0]?.files ?? []).flatMap((file) => file.records.map((r) => r.sessionId));

        expect(sessionIdsOf(yield* scan()).toSorted()).toEqual([
          "sess-a",
          "sess-a-archived",
          "sess-a-child",
        ]);

        // Switching accounts must invalidate a still-fresh cached scan.
        yield* fs.writeFileString(
          path.join(factoryHome, "org-managed-settings.cache.json"),
          JSON.stringify({ orgId: "org-b" }),
        );
        expect(sessionIdsOf(yield* scan(60_000)).toSorted()).toEqual(["sess-b", "sess-b-archived"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps every record when the org is blank, and survives cycles and broken headers",
    () =>
      Effect.gen(function* () {
        resetDroidUsageCachesForTest();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-droid-org-blank-" });
        const factoryHome = yield* makeMultiAccountHome(fs, path, tmp);
        const projectDir = path.join(factoryHome, "sessions", "-Users-test-project");

        // Cycle s1 -> s2 -> s1 and a malformed first line must not throw or hang.
        yield* fs.writeFileString(
          path.join(projectDir, "s1.jsonl"),
          `${makeSessionHeaderLine({ id: "s1", callingSessionId: "s2" })}\n`,
        );
        yield* fs.writeFileString(
          path.join(projectDir, "s2.jsonl"),
          `${makeSessionHeaderLine({ id: "s2", callingSessionId: "s1" })}\n`,
        );
        yield* fs.writeFileString(path.join(projectDir, "s3.jsonl"), "{not-json\n");

        yield* fs.writeFileString(
          path.join(factoryHome, "org-managed-settings.cache.json"),
          JSON.stringify({ orgId: "   " }),
        );
        const blankOrg = yield* readDroidDetailedUsage({
          factoryHome,
          windowStartMs: WINDOW_START_MS,
        });
        // A blank org degrades to unfiltered: both accounts' records are kept.
        expect(blankOrg.records.map((item) => item.record.sessionId).toSorted()).toEqual([
          "sess-a",
          "sess-a-archived",
          "sess-a-child",
          "sess-b",
          "sess-b-archived",
          "sess-orphan",
        ]);

        // With a real org, the cycle resolves to nothing so those sessions drop out.
        yield* fs.writeFileString(
          path.join(factoryHome, "org-managed-settings.cache.json"),
          JSON.stringify({ orgId: "org-a" }),
        );
        const filtered = yield* readDroidDetailedUsage({
          factoryHome,
          windowStartMs: WINDOW_START_MS,
        });
        expect(filtered.records.every((item) => item.record.sessionId.startsWith("sess-a"))).toBe(
          true,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
