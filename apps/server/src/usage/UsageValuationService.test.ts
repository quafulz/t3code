import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import { DROID_LIMIT_WINDOW_IDS } from "@t3tools/provider-droid/server";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "./UsageService.ts";
import * as UsageValuationService from "./UsageValuationService.ts";

const NOW_MS = Date.parse("2026-12-14T12:00:00.000Z");

function iso(ms: number): IsoDateTime {
  return DateTime.formatIso(DateTime.makeUnsafe(ms)) as IsoDateTime;
}

function makeProvider(input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly displayName: string;
  readonly authLabel?: string;
  readonly usageLimits?: ServerProviderUsageLimits;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    displayName: input.displayName,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: {
      status: "authenticated",
      ...(input.authLabel ? { label: input.authLabel } : {}),
    },
    checkedAt: iso(NOW_MS),
    models: [],
    slashCommands: [],
    skills: [],
    ...(input.usageLimits ? { usageLimits: input.usageLimits } : {}),
  };
}

function makeFakeProviderRegistryLayer(options: {
  readonly providers: ReadonlyArray<ServerProvider>;
  /** What `getProviders` reports once a limits refresh lands, as a real probe would. */
  readonly providersAfterRefresh?: ReadonlyArray<ServerProvider>;
  readonly onRefreshLimits?: (instanceId?: ProviderInstanceId) => void;
  readonly streamChanges?: Stream.Stream<ReadonlyArray<ServerProvider>>;
}) {
  let current = options.providers;
  return Layer.succeed(
    ProviderRegistry.ProviderRegistry,
    ProviderRegistry.ProviderRegistry.of({
      getProviders: Effect.sync(() => current),
      refresh: () => Effect.succeed(options.providers),
      refreshUsageLimits: (instanceId) =>
        Effect.sync(() => {
          options.onRefreshLimits?.(instanceId);
          if (options.providersAfterRefresh !== undefined) current = options.providersAfterRefresh;
        }),
      refreshInstance: () => Effect.succeed(options.providers),
      reloadSecretsAndRefresh: () => Effect.succeed(options.providers),
      rebuildMissingAndRefresh: Effect.succeed(options.providers),
      applySecretAndRefresh: () => Effect.succeed(options.providers),
      prepareUpdate: () => Effect.void,
      refreshAfterUpdate: () => Effect.succeed(options.providers),
      refreshWorkspaceSnapshot: () => Effect.succeed(options.providers),
      runtimeModeLimits: () => Effect.succeed([]),
      invalidateModelCaches: () => Effect.void,
      refreshModelCatalog: Effect.void,
      getProviderMaintenanceCapabilitiesForInstance: () => Effect.die("unused"),
      setProviderMaintenanceActionState: () => Effect.succeed(options.providers),
      streamChanges: options.streamChanges ?? Stream.empty,
    }),
  );
}

function makeFakeUsageServiceLayer(codexRecords: ReadonlyArray<UsageRecord>) {
  return Layer.succeed(
    UsageService.UsageService,
    UsageService.UsageService.of({
      readSummary: () => Effect.die("unused"),
      refreshRates: Effect.die("unused"),
      getPricingContext: Effect.succeed({
        rateTable: new Map(),
        overrides: new Map(),
        modelAliases: new Map(),
        pricing: {
          status: "cached",
          source: "litellm",
          fetchedAt: "2026-12-14T00:00:00.000Z",
          knownModels: 0,
        },
        rateModelFor: () => undefined,
      }),
      readProviderRecords: ({ provider }) =>
        Effect.succeed(provider === "codex" ? codexRecords : []),
    }),
  );
}

describe("UsageValuationService", () => {
  it.effect("persists and deduplicates usage limit snapshots in SQLite (migration 138)", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fs = yield* FileSystem.FileSystem;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-valuation-snap-" });

      const baseLimits: ServerProviderUsageLimits = {
        checkedAt: iso(Date.parse("2026-12-14T10:00:00.000Z")),
        windows: [
          {
            id: DROID_LIMIT_WINDOW_IDS.standardSession,
            kind: "session",
            label: "Standard · 5h",
            windowDurationMins: 300,
            usedPercent: 30,
            resetsAt: iso(Date.parse("2026-12-14T15:00:00.000Z")),
          },
        ],
      };

      const envLayer = UsageValuationService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            SqlitePersistence.layerMemory,
            ServerConfig.layerTest(tmpDir, { prefix: "t3-val-cfg-" }),
            ServerSettings.layerTest(DEFAULT_SERVER_SETTINGS),
            makeFakeProviderRegistryLayer({ providers: [] }),
            makeFakeUsageServiceLayer([]),
            Layer.succeed(HostProcess.HomeDirectory, tmpDir),
            Layer.succeed(HostProcess.Environment, {}),
          ),
        ),
        Layer.provide(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const service = yield* UsageValuationService.UsageValuationService;
        const instanceId = ProviderInstanceId.make("droid");
        const driver = ProviderDriverKind.make("droid");

        // First insert records 1 row.
        const firstCount = yield* service.recordSnapshot({
          instanceId,
          driver,
          limits: baseLimits,
        });
        expect(firstCount).toBe(1);

        // Identical usedPercent & resetsAt is deduplicated (0 rows inserted).
        const duplicateCount = yield* service.recordSnapshot({
          instanceId,
          driver,
          limits: {
            ...baseLimits,
            checkedAt: iso(Date.parse("2026-12-14T10:05:00.000Z")),
          },
        });
        expect(duplicateCount).toBe(0);

        // Second-level resetsAt drift within 2 minutes is deduplicated (0 rows inserted).
        const driftedCount = yield* service.recordSnapshot({
          instanceId,
          driver,
          limits: {
            checkedAt: iso(Date.parse("2026-12-14T10:10:00.000Z")),
            windows: [
              {
                ...baseLimits.windows[0]!,
                resetsAt: iso(Date.parse("2026-12-14T15:00:45.000Z")),
              },
            ],
          },
        });
        expect(driftedCount).toBe(0);

        // Changed usedPercent inserts a new row.
        const changedCount = yield* service.recordSnapshot({
          instanceId,
          driver,
          limits: {
            checkedAt: iso(Date.parse("2026-12-14T10:30:00.000Z")),
            windows: [
              {
                ...baseLimits.windows[0]!,
                usedPercent: 42,
              },
            ],
          },
        });
        expect(changedCount).toBe(1);

        const history = yield* service.listWindowSnapshots({
          instanceId,
          windowId: DROID_LIMIT_WINDOW_IDS.standardSession,
          sinceIso: "2026-12-14T00:00:00.000Z",
        });
        expect(history.map((h) => [h.usedPercent, h.checkedAt])).toEqual([
          [30, "2026-12-14T10:00:00.000Z"],
          [42, "2026-12-14T10:30:00.000Z"],
        ]);
      }).pipe(Effect.provide(envLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "computes end-to-end Codex + Droid valuation with BYOK isolation, fallback pricing, and refreshLimits",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-valuation-e2e-" });
        const factoryHome = path.join(tmpDir, "factory");
        const logsDir = path.join(factoryHome, "logs");
        yield* fs.makeDirectory(logsDir, { recursive: true });

        const recentIso = iso(NOW_MS - 30 * 60_000);
        const earlierMs = NOW_MS - 2 * 24 * 3600_000;

        // Write real Droid log lines (non-BYOK claude-haiku-4-5-20251001 + BYOK custom:APUS).
        // Haiku 4.5 fallback: $1 in, $5 out => 1M in + 1M out = $6.00 exactly.
        const droidLogLines = [
          `[${recentIso}] INFO: [Agent] Streaming result | Context: ${JSON.stringify({
            inputTokens: 1_000_000,
            outputTokens: 1_000_000,
            cacheReadInputTokens: 0,
            cachedTokensWritten: 0,
            reasoningTokens: 200_000,
            upstreamResponseId: "resp-haiku-1",
            tags: {
              sessionId: "s-1",
              modelId: "claude-haiku-4-5-20251001",
              isByok: "false",
              factoryTier: "pro_plus",
              version: "1.33.0",
            },
          })}`,
          `[${recentIso}] INFO: [Agent] Streaming result | Context: ${JSON.stringify({
            inputTokens: 2_000_000,
            outputTokens: 500_000,
            cacheReadInputTokens: 0,
            cachedTokensWritten: 0,
            reasoningTokens: 0,
            upstreamResponseId: "resp-byok-1",
            tags: {
              sessionId: "s-1",
              modelId: "custom:APUS DSv4.1 Flash-0",
              isByok: "true",
              factoryTier: "pro_plus",
              version: "1.33.0",
            },
          })}`,
        ].join("\n");
        yield* fs.writeFileString(path.join(logsDir, "droid-log-single.log"), `${droidLogLines}\n`);

        const codexRecords: UsageRecord[] = [
          {
            provider: "codex",
            sessionId: "codex-s1",
            model: "gpt-6-luna",
            timestampMs: NOW_MS - 60 * 60_000,
            dedupeKey: "c1",
            speed: "standard",
            reportedCostUsd: null,
            totals: {
              // GPT-6 Luna fallback: $0.10 in, $0.50 out => 10M in ($1) + 2M out ($1) = $2.00
              uncachedInputTokens: 10_000_000,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 2_000_000,
              reasoningTokens: 500_000,
            },
          },
          {
            provider: "codex",
            sessionId: "codex-s2",
            model: "gpt-6-luna",
            timestampMs: earlierMs,
            dedupeKey: "c2",
            speed: "standard",
            reportedCostUsd: null,
            totals: {
              uncachedInputTokens: 10_000_000,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens: 2_000_000,
              reasoningTokens: 0,
            },
          },
        ];

        const codexProvider = makeProvider({
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          authLabel: "ChatGPT Plus Subscription",
          usageLimits: {
            checkedAt: iso(NOW_MS),
            windows: [
              {
                id: "primary",
                kind: "session",
                label: "5h",
                windowDurationMins: 300,
                usedPercent: 20,
                resetsAt: iso(NOW_MS + 2 * 3600_000),
              },
              {
                id: "secondary",
                kind: "weekly",
                label: "Weekly",
                windowDurationMins: 10_080,
                usedPercent: 10,
                resetsAt: iso(NOW_MS + 4 * 24 * 3600_000),
              },
            ],
          },
        });

        const droidProvider = makeProvider({
          instanceId: "droid",
          driver: "droid",
          displayName: "Factory Droid",
          usageLimits: {
            checkedAt: iso(NOW_MS),
            windows: [
              {
                id: DROID_LIMIT_WINDOW_IDS.standardSession,
                kind: "session",
                label: "Standard · 5h",
                windowDurationMins: 300,
                usedPercent: 50,
                resetsAt: iso(NOW_MS + 2 * 3600_000),
              },
              {
                id: DROID_LIMIT_WINDOW_IDS.standardWeekly,
                kind: "weekly",
                label: "Standard · Weekly",
                windowDurationMins: 10_080,
                usedPercent: 25,
                resetsAt: iso(NOW_MS + 4 * 24 * 3600_000),
              },
              {
                id: DROID_LIMIT_WINDOW_IDS.standardMonthly,
                kind: "monthly",
                label: "Standard · Monthly",
                windowDurationMins: 43_200,
                usedPercent: 60,
                resetsAt: iso(NOW_MS + 10 * 24 * 3600_000),
              },
              {
                id: DROID_LIMIT_WINDOW_IDS.coreSession,
                kind: "other",
                label: "Droid Core · 5h",
                windowDurationMins: 300,
                usedPercent: 0,
              },
            ],
          },
        });

        let refreshCalls = 0;
        const settings: ServerSettingsValue = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              usageAccess: "allowed",
            },
            [ProviderInstanceId.make("droid")]: {
              driver: ProviderDriverKind.make("droid"),
              enabled: true,
              usageAccess: "allowed",
              config: { homePath: factoryHome },
            },
          },
          usageSubscriptionPlans: {
            codex: { monthlyPriceUsd: 25, label: "Custom Codex Plan" },
          },
        };

        const envLayer = UsageValuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              SqlitePersistence.layerMemory,
              ServerConfig.layerTest(tmpDir, { prefix: "t3-val-e2e-" }),
              ServerSettings.layerTest(settings),
              makeFakeProviderRegistryLayer({
                providers: [droidProvider, codexProvider],
                onRefreshLimits: () => {
                  refreshCalls += 1;
                },
              }),
              makeFakeUsageServiceLayer(codexRecords),
              Layer.succeed(HostProcess.HomeDirectory, tmpDir),
              Layer.succeed(HostProcess.Environment, {}),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* UsageValuationService.UsageValuationService;
          const report = yield* service.getValuation({ refreshLimits: true });
          expect(refreshCalls).toBe(1);
          expect(report.agents.map((a) => a.driver)).toEqual(["codex", "droid"]);

          const codex = report.agents[0]!;
          expect(codex.subscriptionMonthlyUsd).toBe(25);
          expect(codex.subscriptionPriceSource).toBe("custom");
          expect(codex.planLabel).toBe("Custom Codex Plan");
          // Codex 5h: $2 / 20% = $10; Weekly: $4 / 10% = $40; Monthly extrapolated: $40 * 30/7
          expect(codex.windows[0]!.fullWindowValueUsd).toBeCloseTo(10.0, 6);
          expect(codex.windows[1]!.fullWindowValueUsd).toBeCloseTo(40.0, 6);
          expect(codex.windows[2]!.basis).toBe("extrapolated_from_weekly");
          expect(codex.windows[2]!.fullWindowValueUsd).toBeCloseTo((40 * 30) / 7, 6);

          const droid = report.agents[1]!;
          expect(droid.subscriptionMonthlyUsd).toBe(100);
          expect(droid.subscriptionPriceSource).toBe("inferred");
          expect(droid.planLabel).toBe("Pro+");
          // Non-BYOK Haiku 4.5 = $6.00; BYOK custom model is unpriced and excluded from windows.
          expect(droid.realtimeSummary.subscriptionApiCostUsd).toBeCloseTo(6.0, 6);
          expect(droid.realtimeSummary.models).toHaveLength(2);
          expect(droid.realtimeSummary.unpricedTokens).toBe(2_500_000);
          // Standard 5h: $6 / 50% = $12; Weekly: $6 / 25% = $24; Monthly: truncated single-point ($6 / 60% = $10 < $24) -> extrapolated from weekly (2x = $48)
          expect(droid.windows[0]!.fullWindowValueUsd).toBeCloseTo(12.0, 6);
          expect(droid.windows[1]!.fullWindowValueUsd).toBeCloseTo(24.0, 6);
          expect(droid.windows[2]!.basis).toBe("extrapolated_from_weekly");
          expect(droid.windows[2]!.fullWindowValueUsd).toBeCloseTo(48.0, 6);
          expect(droid.windows[2]!.apiMultiplier).toBeCloseTo(0.48, 6);
          expect(droid.secondaryPools[0]?.poolName).toBe("Droid Core");
        }).pipe(Effect.provide(envLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "probes limits for an already-allowed agent whose snapshot is still the needsUsageAccess placeholder",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-valuation-gate-" });

        const placeholderProvider = makeProvider({
          instanceId: "droid",
          driver: "droid",
          displayName: "Factory Droid",
          usageLimits: { checkedAt: iso(NOW_MS), windows: [], needsUsageAccess: true },
        });
        const probedProvider = makeProvider({
          instanceId: "droid",
          driver: "droid",
          displayName: "Factory Droid",
          usageLimits: {
            checkedAt: iso(NOW_MS),
            windows: [
              {
                id: DROID_LIMIT_WINDOW_IDS.standardSession,
                kind: "session",
                label: "Standard · 5h",
                windowDurationMins: 300,
                usedPercent: 50,
                resetsAt: iso(NOW_MS + 2 * 3600_000),
              },
              {
                id: DROID_LIMIT_WINDOW_IDS.standardMonthly,
                kind: "monthly",
                label: "Standard · Monthly",
                windowDurationMins: 43_200,
                usedPercent: 25,
                resetsAt: iso(NOW_MS + 10 * 24 * 3600_000),
              },
            ],
          },
        });

        const settings: ServerSettingsValue = {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [ProviderInstanceId.make("droid")]: {
              driver: ProviderDriverKind.make("droid"),
              enabled: true,
              usageAccess: "allowed",
            },
          },
        };

        const refreshCalls: Array<ProviderInstanceId | undefined> = [];
        const envLayer = UsageValuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              SqlitePersistence.layerMemory,
              ServerConfig.layerTest(tmpDir, { prefix: "t3-val-gate-" }),
              ServerSettings.layerTest(settings),
              makeFakeProviderRegistryLayer({
                providers: [placeholderProvider],
                providersAfterRefresh: [probedProvider],
                onRefreshLimits: (instanceId) => {
                  refreshCalls.push(instanceId);
                },
              }),
              makeFakeUsageServiceLayer([]),
              Layer.succeed(HostProcess.HomeDirectory, tmpDir),
              Layer.succeed(HostProcess.Environment, {}),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* UsageValuationService.UsageValuationService;
          // Deliberately no `refreshLimits`: the UI reads the valuation right after granting access.
          const report = yield* service.getValuation();
          expect(refreshCalls).toEqual([ProviderInstanceId.make("droid")]);

          const droid = report.agents.find((agent) => agent.driver === "droid")!;
          expect(droid.limitsUnavailableReason).toBeNull();
          expect(droid.windows.map((window) => window.usedPercent)).toEqual([50, null, 25]);
        }).pipe(Effect.provide(envLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "automatically records snapshots when providerRegistry.streamChanges publishes updated usage limits",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fs = yield* FileSystem.FileSystem;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-valuation-stream-" });
        const streamDone = yield* Deferred.make<void>();

        const firstUpdate = makeProvider({
          instanceId: "droid",
          driver: "droid",
          displayName: "Factory Droid",
          usageLimits: {
            checkedAt: iso(NOW_MS - 3600_000),
            windows: [
              {
                id: DROID_LIMIT_WINDOW_IDS.standardMonthly,
                kind: "monthly",
                label: "Standard · Monthly",
                windowDurationMins: 43_200,
                usedPercent: 72,
                resetsAt: iso(NOW_MS + 10 * 24 * 3600_000),
              },
            ],
          },
        });
        const secondUpdate = makeProvider({
          instanceId: "droid",
          driver: "droid",
          displayName: "Factory Droid",
          usageLimits: {
            checkedAt: iso(NOW_MS),
            windows: [
              {
                id: DROID_LIMIT_WINDOW_IDS.standardMonthly,
                kind: "monthly",
                label: "Standard · Monthly",
                windowDurationMins: 43_200,
                usedPercent: 78,
                resetsAt: iso(NOW_MS + 10 * 24 * 3600_000),
              },
            ],
          },
        });

        const envLayer = UsageValuationService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              SqlitePersistence.layerMemory,
              ServerConfig.layerTest(tmpDir, { prefix: "t3-val-stream-" }),
              ServerSettings.layerTest(DEFAULT_SERVER_SETTINGS),
              makeFakeProviderRegistryLayer({
                providers: [],
                streamChanges: Stream.fromIterable([[firstUpdate], [secondUpdate]]).pipe(
                  Stream.ensuring(Deferred.succeed(streamDone, undefined).pipe(Effect.ignore)),
                ),
              }),
              makeFakeUsageServiceLayer([]),
              Layer.succeed(HostProcess.HomeDirectory, tmpDir),
              Layer.succeed(HostProcess.Environment, {}),
            ),
          ),
          Layer.provide(NodeServices.layer),
        );

        yield* Effect.gen(function* () {
          const service = yield* UsageValuationService.UsageValuationService;
          yield* Deferred.await(streamDone);

          const history = yield* service.listWindowSnapshots({
            instanceId: ProviderInstanceId.make("droid"),
            windowId: DROID_LIMIT_WINDOW_IDS.standardMonthly,
            sinceIso: iso(NOW_MS - 7200_000),
          });
          expect(history.map((row) => row.usedPercent)).toEqual([72, 78]);
        }).pipe(Effect.provide(envLayer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
