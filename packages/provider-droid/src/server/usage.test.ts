import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  awaitDroidUsageCachePersisted,
  isDroidByokModel,
  parseDroidLogLine,
  readDroidDetailedUsage,
  resetDroidUsageCachesForTest,
} from "./usage.ts";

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
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
