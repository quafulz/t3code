import {
  defaultInstanceIdForDriver,
  type AgentUsageValuation,
  type IsoDateTime,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerSettings as ServerSettingsValue,
  type UsageProviderKind,
  UsageReadError,
  type UsageValuationInput,
  type UsageValuationReport,
} from "@t3tools/contracts";
import { isDroidByokModel, readDroidDetailedUsage } from "@t3tools/provider-droid/server";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { priceUsage } from "./usagePricing.ts";
import * as UsageService from "./UsageService.ts";
import {
  computeAgentUsageValuation,
  MONTHLY_WINDOW_MINS,
  type DetailedUsageRecord,
  type UsageLimitSnapshotRecord,
} from "./usageValuationMath.ts";

const LOOKBACK_DAYS = 35;
const MS_PER_DAY = 86_400_000;
const PERCENT_EPSILON = 1e-9;
const RESETS_AT_DEDUPE_TOLERANCE_MS = 120_000;

function isSameResetTimestamp(previous: string | null, next: string | null): boolean {
  if (previous === next) return true;
  if (previous === null || next === null) return false;
  const previousMs = Date.parse(previous);
  const nextMs = Date.parse(next);
  return (
    Number.isFinite(previousMs) &&
    Number.isFinite(nextMs) &&
    Math.abs(previousMs - nextMs) <= RESETS_AT_DEDUPE_TOLERANCE_MS
  );
}

interface SnapshotRow {
  readonly instance_id: string;
  readonly driver: string;
  readonly window_id: string;
  readonly window_kind: string;
  readonly window_label: string;
  readonly used_percent: number;
  readonly resets_at: string | null;
  readonly window_duration_mins: number | null;
  readonly checked_at: string;
}

function driverToUsageProvider(driver: ProviderDriverKind): UsageProviderKind | null {
  switch (driver) {
    case "codex":
      return "codex";
    case "droid":
      return "droid";
    case "claudeAgent":
      return "claude";
    case "cursor":
      return "cursor";
    case "opencode":
      return "opencode";
    case "antigravity":
      return "antigravity";
    case "pi":
      return "pi";
    case "muse":
      return "muse";
    default:
      return null;
  }
}

function agentSortRank(driver: ProviderDriverKind): number {
  if (driver === "codex") return 0;
  if (driver === "droid") return 1;
  return 2;
}

function mapSnapshotRow(row: SnapshotRow): UsageLimitSnapshotRecord {
  return {
    instanceId: row.instance_id,
    driver: row.driver,
    windowId: row.window_id,
    windowKind: row.window_kind,
    windowLabel: row.window_label,
    usedPercent: row.used_percent,
    resetsAt: row.resets_at,
    windowDurationMins: row.window_duration_mins,
    checkedAt: row.checked_at,
  };
}

function resolveInstanceConfig(
  settings: ServerSettingsValue,
  provider: ServerProvider,
): ProviderInstanceConfig | undefined {
  return (
    settings.providerInstances[provider.instanceId] ??
    settings.providerInstances[defaultInstanceIdForDriver(provider.driver)]
  );
}

function resolveDroidFactoryHome(
  instanceConfig: ProviderInstanceConfig | undefined,
  hostEnvironment: NodeJS.ProcessEnv,
): string | undefined {
  const rawConfig = instanceConfig?.config;
  if (rawConfig !== null && typeof rawConfig === "object" && !Array.isArray(rawConfig)) {
    const homePath = (rawConfig as { readonly homePath?: unknown }).homePath;
    if (typeof homePath === "string" && homePath.trim().length > 0) {
      return homePath.trim();
    }
  }
  const instanceEnvEntry = instanceConfig?.environment?.find(
    (entry) => entry.name === "FACTORY_HOME",
  );
  const instanceEnvHome =
    typeof instanceEnvEntry?.value === "string" ? instanceEnvEntry.value.trim() : undefined;
  if (instanceEnvHome) return instanceEnvHome;
  const hostHome = hostEnvironment.FACTORY_HOME?.trim();
  return hostHome && hostHome.length > 0 ? hostHome : undefined;
}

function priceDetailedRecord(
  record: UsageRecord,
  isByok: boolean,
  usageProvider: UsageProviderKind,
  pricingContext: UsageService.UsagePricingContext,
): DetailedUsageRecord {
  const rawModel = record.model.trim() || "unknown";
  const aliased = pricingContext.modelAliases.get(rawModel);
  const model = aliased ?? rawModel;
  const rateModel =
    aliased === undefined
      ? (record.rateModel ?? pricingContext.rateModelFor(usageProvider, rawModel))
      : undefined;
  const priced = priceUsage(
    pricingContext.rateTable,
    {
      model,
      totals: record.totals,
      ...(record.cacheCreation1hTokens === undefined
        ? {}
        : { cacheCreation1hTokens: record.cacheCreation1hTokens }),
      speed: record.speed,
      ...(record.modelCalls === undefined ? {} : { modelCalls: record.modelCalls }),
      reportedCostUsd: record.reportedCostUsd,
      ...(rateModel === undefined ? {} : { rateModel }),
    },
    pricingContext.overrides,
  );
  return {
    timestampMs: record.timestampMs,
    model,
    isByok,
    totals: record.totals,
    apiCostUsd: priced.costUsd,
    costSource: priced.costSource,
  };
}

function toUsageReadError(detail: string) {
  return (cause: Cause.Cause<unknown>) =>
    new UsageReadError({
      reason: "scanFailed",
      detail,
      cause: Cause.squash(cause),
    });
}

export class UsageValuationService extends Context.Service<
  UsageValuationService,
  {
    readonly getValuation: (
      input?: UsageValuationInput,
    ) => Effect.Effect<UsageValuationReport, UsageReadError>;
    readonly recordSnapshot: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly driver: ProviderDriverKind;
      readonly limits: ServerProviderUsageLimits;
    }) => Effect.Effect<number, UsageReadError>;
    readonly listWindowSnapshots: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly windowId: string;
      readonly sinceIso: string;
    }) => Effect.Effect<ReadonlyArray<UsageLimitSnapshotRecord>, UsageReadError>;
  }
>()("t3/usage/UsageValuationService") {}

const make = Effect.gen(function* () {
  const usageService = yield* UsageService.UsageService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;

  const droidIoContext = Context.make(FileSystem.FileSystem, fileSystem).pipe(
    Context.add(Path.Path, path),
    Context.add(HostProcess.HomeDirectory, homeDirectory),
  );
  const snapshotLock = Semaphore.makeUnsafe(1);

  const recordSnapshot = Effect.fn("UsageValuationService.recordSnapshot")(function* (input: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly limits: ServerProviderUsageLimits;
  }) {
    if (
      input.limits.unavailable !== undefined ||
      input.limits.needsUsageAccess === true ||
      input.limits.windows.length === 0
    ) {
      return 0;
    }

    return yield* snapshotLock.withPermits(1)(
      Effect.gen(function* () {
        let inserted = 0;
        for (const window of input.limits.windows) {
          const latestRows = yield* sql<{
            readonly used_percent: number;
            readonly resets_at: string | null;
          }>`
            SELECT used_percent, resets_at
            FROM usage_limit_snapshots
            WHERE instance_id = ${input.instanceId}
              AND window_id = ${window.id}
            ORDER BY checked_at DESC, id DESC
            LIMIT 1
          `.pipe(Effect.catchCause(toUsageReadError("Failed to query usage limit snapshots.")));

          const latest = latestRows[0];
          const nextResetsAt = window.resetsAt ?? null;
          if (
            latest !== undefined &&
            Math.abs(latest.used_percent - window.usedPercent) < PERCENT_EPSILON &&
            isSameResetTimestamp(latest.resets_at ?? null, nextResetsAt)
          ) {
            continue;
          }

          yield* sql`
            INSERT INTO usage_limit_snapshots (
              instance_id,
              driver,
              window_id,
              window_kind,
              window_label,
              used_percent,
              resets_at,
              window_duration_mins,
              checked_at
            )
            VALUES (
              ${input.instanceId},
              ${input.driver},
              ${window.id},
              ${window.kind},
              ${window.label},
              ${window.usedPercent},
              ${nextResetsAt},
              ${window.windowDurationMins ?? null},
              ${input.limits.checkedAt}
            )
          `.pipe(Effect.catchCause(toUsageReadError("Failed to persist usage limit snapshot.")));
          inserted += 1;
        }

        return inserted;
      }),
    );
  });

  // Persist limit snapshots whenever background probes refresh provider usage limits so
  // snapshot-delta valuation has multi-point history even before the user opens the Usage page.
  yield* Stream.runForEach(providerRegistry.streamChanges, (providers) =>
    Effect.forEach(
      providers,
      (provider) =>
        provider.enabled &&
        driverToUsageProvider(provider.driver) !== null &&
        provider.usageLimits !== undefined
          ? recordSnapshot({
              instanceId: provider.instanceId,
              driver: provider.driver,
              limits: provider.usageLimits,
            }).pipe(Effect.ignoreCause({ log: true }))
          : Effect.void,
      { concurrency: 1, discard: true },
    ),
  ).pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);

  const listWindowSnapshots = Effect.fn("UsageValuationService.listWindowSnapshots")(
    function* (input: {
      readonly instanceId: ProviderInstanceId;
      readonly windowId: string;
      readonly sinceIso: string;
    }) {
      const rows = yield* sql<SnapshotRow>`
      SELECT
        instance_id,
        driver,
        window_id,
        window_kind,
        window_label,
        used_percent,
        resets_at,
        window_duration_mins,
        checked_at
      FROM usage_limit_snapshots
      WHERE instance_id = ${input.instanceId}
        AND window_id = ${input.windowId}
        AND checked_at >= ${input.sinceIso}
      ORDER BY checked_at ASC, id ASC
    `.pipe(Effect.catchCause(toUsageReadError("Failed to read usage limit snapshots.")));
      return rows.map(mapSnapshotRow);
    },
  );

  const listInstanceSnapshots = Effect.fn("UsageValuationService.listInstanceSnapshots")(function* (
    instanceId: ProviderInstanceId,
    sinceIso: string,
  ) {
    const rows = yield* sql<SnapshotRow>`
      SELECT
        instance_id,
        driver,
        window_id,
        window_kind,
        window_label,
        used_percent,
        resets_at,
        window_duration_mins,
        checked_at
      FROM usage_limit_snapshots
      WHERE instance_id = ${instanceId}
        AND checked_at >= ${sinceIso}
      ORDER BY checked_at ASC, id ASC
    `.pipe(Effect.catchCause(toUsageReadError("Failed to read instance usage limit snapshots.")));
    const grouped = new Map<string, UsageLimitSnapshotRecord[]>();
    for (const row of rows) {
      const record = mapSnapshotRow(row);
      const list = grouped.get(record.windowId);
      if (list === undefined) grouped.set(record.windowId, [record]);
      else list.push(record);
    }
    return grouped;
  });

  const getValuation = Effect.fn("UsageValuationService.getValuation")(function* (
    input: UsageValuationInput = {},
  ) {
    if (input.refreshLimits === true) {
      yield* providerRegistry.refreshUsageLimits(undefined, { fresh: true });
    }

    const [nowMs, settings, pricingContext, initialProviders] = yield* Effect.all([
      Clock.currentTimeMillis,
      settingsService.getSettings.pipe(
        Effect.catchCause(toUsageReadError("Server settings could not be read.")),
      ),
      usageService.getPricingContext,
      providerRegistry.getProviders,
    ]);

    // Granting usage access forks a probe in the registry; a valuation read in that window would
    // otherwise report the stale `needsUsageAccess` placeholder as if access were still missing.
    const staleAccessInstances = initialProviders.filter((provider) => {
      if (!provider.enabled || driverToUsageProvider(provider.driver) === null) return false;
      if (provider.usageLimits?.needsUsageAccess !== true) return false;
      return resolveInstanceConfig(settings, provider)?.usageAccess === "allowed";
    });
    const providers =
      staleAccessInstances.length === 0
        ? initialProviders
        : yield* Effect.forEach(
            staleAccessInstances,
            (provider) => providerRegistry.refreshUsageLimits(provider.instanceId, { fresh: true }),
            { concurrency: "unbounded", discard: true },
          ).pipe(Effect.andThen(providerRegistry.getProviders));

    const windowStartMs = Math.max(0, nowMs - LOOKBACK_DAYS * MS_PER_DAY);
    const snapshotSinceIso = DateTime.formatIso(
      DateTime.makeUnsafe(Math.max(0, nowMs - (MONTHLY_WINDOW_MINS / 60 / 24 + 5) * MS_PER_DAY)),
    );

    const eligibleProviders = providers
      .filter((provider) => {
        if (!provider.enabled) return false;
        if (driverToUsageProvider(provider.driver) === null) return false;
        return (
          provider.installed || provider.status === "ready" || provider.usageLimits !== undefined
        );
      })
      .toSorted((a, b) => agentSortRank(a.driver) - agentSortRank(b.driver));

    const agents: AgentUsageValuation[] = [];

    for (const provider of eligibleProviders) {
      const usageProvider = driverToUsageProvider(provider.driver);
      if (usageProvider === null) continue;

      const instanceConfig = resolveInstanceConfig(settings, provider);
      const usageAllowed = instanceConfig?.usageAccess === "allowed";

      if (provider.usageLimits !== undefined) {
        yield* recordSnapshot({
          instanceId: provider.instanceId,
          driver: provider.driver,
          limits: provider.usageLimits,
        });
      }

      const snapshotsByWindowId = yield* listInstanceSnapshots(
        provider.instanceId,
        snapshotSinceIso,
      );

      let detailedRecords: ReadonlyArray<DetailedUsageRecord> = [];
      let planHint: string | null = provider.auth.label ?? null;

      if (usageAllowed) {
        if (provider.driver === "droid") {
          const factoryHome = resolveDroidFactoryHome(instanceConfig, hostEnvironment);
          const droidUsage = yield* readDroidDetailedUsage({
            ...(factoryHome === undefined ? {} : { factoryHome }),
            windowStartMs,
            windowEndMs: nowMs,
            stateDir: config.stateDir,
          }).pipe(Effect.provideContext(droidIoContext));

          let latestTierMs = -1;
          let latestTier: string | null = null;
          const priced: DetailedUsageRecord[] = [];
          for (const item of droidUsage.records) {
            if (item.factoryTier && item.record.timestampMs >= latestTierMs) {
              latestTierMs = item.record.timestampMs;
              latestTier = item.factoryTier;
            }
            const isByok = item.isByok || isDroidByokModel(item.record.model);
            priced.push(priceDetailedRecord(item.record, isByok, "droid", pricingContext));
          }
          if (latestTier !== null) {
            planHint = latestTier;
          }
          detailedRecords = priced;
        } else {
          const rawRecords = yield* usageService.readProviderRecords({
            provider: usageProvider,
            windowStartMs,
            windowEndMs: nowMs,
          });
          detailedRecords = rawRecords.map((record) =>
            priceDetailedRecord(
              record,
              isDroidByokModel(record.model),
              usageProvider,
              pricingContext,
            ),
          );
        }
      }

      agents.push(
        computeAgentUsageValuation({
          instanceId: provider.instanceId,
          driver: provider.driver,
          provider: usageProvider,
          displayName: provider.displayName ?? provider.driver,
          planHint,
          customPlans: settings.usageSubscriptionPlans,
          records: detailedRecords,
          limits: provider.usageLimits ?? null,
          snapshotsByWindowId,
          nowMs,
          limitsUnavailableReasonOverride: !usageAllowed ? "未授予该 Agent 的用量读取权限" : null,
        }),
      );
    }

    return {
      generatedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)) as IsoDateTime,
      pricing: pricingContext.pricing,
      agents,
    } satisfies UsageValuationReport;
  });

  return UsageValuationService.of({
    getValuation,
    recordSnapshot,
    listWindowSnapshots,
  });
});

export const layer = Layer.effect(UsageValuationService, make);
