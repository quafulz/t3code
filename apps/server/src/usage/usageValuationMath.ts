import * as DateTime from "effect/DateTime";
import type {
  AgentUsageValuation,
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageCostSource,
  UsageProviderKind,
  UsageSubscriptionPlan,
  UsageSubscriptionPriceSource,
  UsageTokenTotals,
  UsageValuationBasis,
  UsageValuationModelBreakdown,
  UsageValuationSecondaryPool,
  UsageValuationWindow,
  UsageValuationWindowKind,
} from "@t3tools/contracts";

export const SESSION_WINDOW_MINS = 300;
export const WEEKLY_WINDOW_MINS = 10_080;
export const MONTHLY_WINDOW_MINS = 43_200;
const REALTIME_SUMMARY_WINDOW_DAYS = 30;

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
const LOG_TRUNCATION_GRACE_MS = 5 * MS_PER_MINUTE;
const SNAPSHOT_RESET_TOLERANCE_MS = 10 * MS_PER_MINUTE;
const MIN_SNAPSHOT_DELTA_PERCENT = 2;

const DEFAULT_WINDOW_META: Readonly<
  Record<
    UsageValuationWindowKind,
    { readonly windowId: string; readonly label: string; readonly durationMins: number }
  >
> = {
  session: { windowId: "session", label: "5h Window", durationMins: SESSION_WINDOW_MINS },
  weekly: { windowId: "weekly", label: "Weekly", durationMins: WEEKLY_WINDOW_MINS },
  monthly: { windowId: "monthly", label: "Monthly", durationMins: MONTHLY_WINDOW_MINS },
};

export interface DetailedUsageRecord {
  readonly timestampMs: number;
  readonly model: string;
  readonly isByok: boolean;
  readonly totals: UsageTokenTotals;
  readonly apiCostUsd: number;
  readonly costSource: UsageCostSource;
}

export interface UsageLimitSnapshotRecord {
  readonly instanceId: string;
  readonly driver: string;
  readonly windowId: string;
  readonly windowKind: string;
  readonly windowLabel: string;
  readonly usedPercent: number;
  readonly resetsAt: string | null;
  readonly windowDurationMins: number | null;
  readonly checkedAt: string;
}

export interface ResolvedSubscriptionPlan {
  readonly monthlyPriceUsd: number;
  readonly planLabel: string | null;
  readonly source: UsageSubscriptionPriceSource;
}

export interface ComputeAgentUsageValuationInput {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly provider: UsageProviderKind;
  readonly displayName: string;
  readonly planHint: string | null;
  readonly customPlans: Readonly<Record<string, UsageSubscriptionPlan>>;
  readonly records: ReadonlyArray<DetailedUsageRecord>;
  readonly limits: ServerProviderUsageLimits | null;
  readonly snapshotsByWindowId: ReadonlyMap<string, ReadonlyArray<UsageLimitSnapshotRecord>>;
  readonly nowMs: number;
  readonly earliestLogTimestampMs?: number | null;
  readonly limitsUnavailableReasonOverride?: string | null;
}

function emptyTokenTotals(): UsageTokenTotals {
  return {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
}

/** Reasoning tokens are already included in outputTokens; never double-count them. */
export function sumUsageTokenTotals(totals: UsageTokenTotals): number {
  return (
    totals.uncachedInputTokens +
    totals.cachedInputTokens +
    totals.cacheCreationTokens +
    totals.outputTokens
  );
}

function addTokenTotals(
  target: {
    uncachedInputTokens: number;
    cachedInputTokens: number;
    cacheCreationTokens: number;
    outputTokens: number;
    reasoningTokens: number;
  },
  source: UsageTokenTotals,
): void {
  target.uncachedInputTokens += source.uncachedInputTokens;
  target.cachedInputTokens += source.cachedInputTokens;
  target.cacheCreationTokens += source.cacheCreationTokens;
  target.outputTokens += source.outputTokens;
  target.reasoningTokens += source.reasoningTokens;
}

function toIsoDateTime(ms: number): IsoDateTime {
  return DateTime.formatIso(DateTime.makeUnsafe(ms)) as IsoDateTime;
}

function parseIsoMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function safePositiveNumber(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function formatDroidTierLabel(normalized: string): string {
  if (normalized === "pro_plus" || normalized === "pro+" || normalized === "pro plus") {
    return "Pro+";
  }
  if (normalized === "max") return "Max";
  if (normalized === "pro") return "Pro";
  return normalized;
}

export function resolveSubscriptionPlan(input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly planHint: string | null;
  readonly customPlans: Readonly<Record<string, UsageSubscriptionPlan>>;
}): ResolvedSubscriptionPlan {
  const byInstance = input.customPlans[input.instanceId];
  if (
    byInstance !== undefined &&
    Number.isFinite(byInstance.monthlyPriceUsd) &&
    byInstance.monthlyPriceUsd > 0
  ) {
    return {
      monthlyPriceUsd: byInstance.monthlyPriceUsd,
      planLabel: byInstance.label ?? input.planHint,
      source: "custom",
    };
  }
  const byDriver = input.customPlans[input.driver];
  if (
    byDriver !== undefined &&
    Number.isFinite(byDriver.monthlyPriceUsd) &&
    byDriver.monthlyPriceUsd > 0
  ) {
    return {
      monthlyPriceUsd: byDriver.monthlyPriceUsd,
      planLabel: byDriver.label ?? input.planHint,
      source: "custom",
    };
  }

  const normalizedHint = input.planHint?.trim().toLowerCase() ?? "";
  if (input.driver === "codex") {
    if (normalizedHint.includes("promax") || normalizedHint.includes("pro 500")) {
      return { monthlyPriceUsd: 500, planLabel: input.planHint ?? "Pro 500", source: "inferred" };
    }
    if (normalizedHint.includes("prolite") || normalizedHint.includes("pro 100")) {
      return { monthlyPriceUsd: 100, planLabel: input.planHint ?? "Pro 100", source: "inferred" };
    }
    if (/\bpro\b/.test(normalizedHint) || normalizedHint === "pro") {
      return { monthlyPriceUsd: 200, planLabel: input.planHint ?? "Pro", source: "inferred" };
    }
    if (
      normalizedHint.includes("team") ||
      normalizedHint.includes("business") ||
      normalizedHint.includes("enterprise")
    ) {
      return { monthlyPriceUsd: 30, planLabel: input.planHint ?? "Team", source: "inferred" };
    }
    if (normalizedHint.includes("plus")) {
      return { monthlyPriceUsd: 20, planLabel: input.planHint ?? "Plus", source: "inferred" };
    }
    return { monthlyPriceUsd: 20, planLabel: input.planHint, source: "default" };
  }

  if (input.driver === "droid") {
    if (
      normalizedHint === "pro_plus" ||
      normalizedHint === "pro+" ||
      normalizedHint.includes("pro_plus") ||
      normalizedHint.includes("pro+") ||
      normalizedHint.includes("pro plus")
    ) {
      return {
        monthlyPriceUsd: 100,
        planLabel: formatDroidTierLabel("pro_plus"),
        source: "inferred",
      };
    }
    if (normalizedHint === "max" || /\bmax\b/.test(normalizedHint)) {
      return {
        monthlyPriceUsd: 200,
        planLabel: formatDroidTierLabel("max"),
        source: "inferred",
      };
    }
    if (normalizedHint === "pro" || /\bpro\b/.test(normalizedHint)) {
      return {
        monthlyPriceUsd: 20,
        planLabel: formatDroidTierLabel("pro"),
        source: "inferred",
      };
    }
    return { monthlyPriceUsd: 20, planLabel: input.planHint, source: "default" };
  }

  return { monthlyPriceUsd: 20, planLabel: input.planHint, source: "default" };
}

function aggregateModels(
  records: ReadonlyArray<DetailedUsageRecord>,
): ReadonlyArray<UsageValuationModelBreakdown> {
  const groups = new Map<
    string,
    {
      readonly model: string;
      readonly isByok: boolean;
      readonly totals: {
        uncachedInputTokens: number;
        cachedInputTokens: number;
        cacheCreationTokens: number;
        outputTokens: number;
        reasoningTokens: number;
      };
      apiCostUsd: number;
      hasModelPriced: boolean;
      hasProviderReported: boolean;
      records: number;
    }
  >();

  for (const record of records) {
    const modelName = record.model.trim() || "unknown";
    const key = `${record.isByok ? "1" : "0"}\0${modelName}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        model: modelName,
        isByok: record.isByok,
        totals: { ...emptyTokenTotals() },
        apiCostUsd: 0,
        hasModelPriced: false,
        hasProviderReported: false,
        records: 0,
      };
      groups.set(key, group);
    }
    addTokenTotals(group.totals, record.totals);
    group.apiCostUsd += safePositiveNumber(record.apiCostUsd);
    if (record.costSource === "modelPriced") group.hasModelPriced = true;
    else if (record.costSource === "providerReported") group.hasProviderReported = true;
    group.records += 1;
  }

  return [...groups.values()]
    .map((group): UsageValuationModelBreakdown => {
      const costSource: UsageCostSource = group.hasModelPriced
        ? "modelPriced"
        : group.hasProviderReported
          ? "providerReported"
          : "unpriced";
      return {
        model: group.model,
        isByok: group.isByok,
        totals: { ...group.totals },
        totalTokens: sumUsageTokenTotals(group.totals),
        apiCostUsd: group.apiCostUsd,
        costSource,
        records: group.records,
      };
    })
    .toSorted(
      (a, b) =>
        b.apiCostUsd - a.apiCostUsd ||
        b.totalTokens - a.totalTokens ||
        a.model.localeCompare(b.model),
    );
}

interface SnapshotPoint {
  readonly checkedAtMs: number;
  readonly usedPercent: number;
  readonly resetsAtMs: number | null;
}

interface SnapshotDeltaResult {
  readonly deltaUsedPercent: number;
  readonly deltaApiUsd: number;
}

function computeSnapshotDelta(input: {
  readonly history: ReadonlyArray<UsageLimitSnapshotRecord>;
  readonly currentCheckedAtMs: number | null;
  readonly currentUsedPercent: number;
  readonly currentResetsAtMs: number | null;
  readonly windowStartMs: number;
  readonly subscriptionRecords: ReadonlyArray<DetailedUsageRecord>;
}): SnapshotDeltaResult | null {
  const points: SnapshotPoint[] = [];

  for (const snap of input.history) {
    const checkedAtMs = parseIsoMs(snap.checkedAt);
    if (checkedAtMs === null) continue;
    const snapResetsAtMs = parseIsoMs(snap.resetsAt);
    if (input.currentResetsAtMs !== null) {
      if (
        snapResetsAtMs === null ||
        Math.abs(snapResetsAtMs - input.currentResetsAtMs) > SNAPSHOT_RESET_TOLERANCE_MS
      ) {
        continue;
      }
    } else if (checkedAtMs < input.windowStartMs) {
      continue;
    }
    points.push({
      checkedAtMs,
      usedPercent: clampPercent(snap.usedPercent),
      resetsAtMs: snapResetsAtMs,
    });
  }

  if (input.currentCheckedAtMs !== null) {
    const last = points.at(-1);
    if (last === undefined || input.currentCheckedAtMs > last.checkedAtMs) {
      points.push({
        checkedAtMs: input.currentCheckedAtMs,
        usedPercent: clampPercent(input.currentUsedPercent),
        resetsAtMs: input.currentResetsAtMs,
      });
    }
  }

  if (points.length < 2) return null;
  points.sort((a, b) => a.checkedAtMs - b.checkedAtMs);

  // Walk backwards from the latest snapshot and stop on any drop, which signals a window reset.
  let monotonicStartIndex = points.length - 1;
  for (let i = points.length - 1; i > 0; i -= 1) {
    if (points[i - 1]!.usedPercent > points[i]!.usedPercent) {
      break;
    }
    monotonicStartIndex = i - 1;
  }

  const first = points[monotonicStartIndex]!;
  const latest = points[points.length - 1]!;
  if (latest.checkedAtMs <= first.checkedAtMs) return null;

  const deltaUsedPercent = latest.usedPercent - first.usedPercent;
  if (!Number.isFinite(deltaUsedPercent) || deltaUsedPercent < MIN_SNAPSHOT_DELTA_PERCENT) {
    return null;
  }

  let deltaApiUsd = 0;
  for (const record of input.subscriptionRecords) {
    if (record.timestampMs > first.checkedAtMs && record.timestampMs <= latest.checkedAtMs) {
      deltaApiUsd += safePositiveNumber(record.apiCostUsd);
    }
  }

  if (!Number.isFinite(deltaApiUsd) || deltaApiUsd <= 0) return null;
  return { deltaUsedPercent, deltaApiUsd };
}

function partitionLimitWindows(
  driver: ProviderDriverKind,
  limits: ServerProviderUsageLimits | null,
): {
  readonly primaryByKind: ReadonlyMap<UsageValuationWindowKind, ServerProviderUsageWindow>;
  readonly secondaryPools: ReadonlyArray<UsageValuationSecondaryPool>;
} {
  const primaryByKind = new Map<UsageValuationWindowKind, ServerProviderUsageWindow>();
  if (limits === null || limits.unavailable !== undefined || limits.needsUsageAccess === true) {
    return { primaryByKind, secondaryPools: [] };
  }

  const droidCoreWindows: ServerProviderUsageWindow[] = [];
  const otherSecondaryWindows: ServerProviderUsageWindow[] = [];

  for (const window of limits.windows) {
    if (driver === "droid" && window.id.startsWith("core-")) {
      droidCoreWindows.push(window);
      continue;
    }
    if (window.kind === "session" || window.kind === "weekly" || window.kind === "monthly") {
      if (!primaryByKind.has(window.kind)) {
        primaryByKind.set(window.kind, window);
      } else {
        otherSecondaryWindows.push(window);
      }
      continue;
    }
    otherSecondaryWindows.push(window);
  }

  const secondaryPools: UsageValuationSecondaryPool[] = [];
  const toSecondaryWindow = (window: ServerProviderUsageWindow) => {
    const used = clampPercent(window.usedPercent);
    return {
      id: window.id,
      label: window.label,
      usedPercent: used,
      remainingPercent: clampPercent(100 - used),
      resetsAt: window.resetsAt ?? null,
    };
  };

  if (droidCoreWindows.length > 0) {
    secondaryPools.push({
      poolName: "Droid Core",
      windows: droidCoreWindows.map(toSecondaryWindow),
    });
  }
  if (otherSecondaryWindows.length > 0) {
    secondaryPools.push({
      poolName: "Additional Limits",
      windows: otherSecondaryWindows.map(toSecondaryWindow),
    });
  }

  return { primaryByKind, secondaryPools };
}

function summarizeWindowRecords(records: ReadonlyArray<DetailedUsageRecord>) {
  const totals = { ...emptyTokenTotals() };
  let spendUsd = 0;
  for (const record of records) {
    addTokenTotals(totals, record.totals);
    spendUsd += safePositiveNumber(record.apiCostUsd);
  }
  return {
    windowTokens: { ...totals } satisfies UsageTokenTotals,
    windowTotalTokens: sumUsageTokenTotals(totals),
    windowApiSpendUsd: spendUsd,
    windowModels: aggregateModels(records),
  };
}

const MIN_RELIABLE_WEEKLY_PERCENT_FOR_MONTHLY_CHECK = 5;
const MONTHLY_LOG_GAP_GRACE_MS = 24 * 60 * MS_PER_MINUTE;
const DROID_MONTHLY_TO_WEEKLY_QUOTA_RATIO = 2;

function monthlyFromWeeklyRatio(driver: ProviderDriverKind): number {
  return driver === "droid" ? DROID_MONTHLY_TO_WEEKLY_QUOTA_RATIO : 30 / 7;
}

function buildNativeWindow(input: {
  readonly driver: ProviderDriverKind;
  readonly kind: UsageValuationWindowKind;
  readonly window: ServerProviderUsageWindow;
  readonly subscriptionRecords: ReadonlyArray<DetailedUsageRecord>;
  readonly snapshots: ReadonlyArray<UsageLimitSnapshotRecord>;
  readonly limitsCheckedAtMs: number | null;
  readonly subscriptionMonthlyUsd: number;
  readonly nowMs: number;
  readonly earliestLogMs: number | null;
  readonly weeklyWindow?: UsageValuationWindow | undefined;
}): UsageValuationWindow {
  const durationMins =
    input.window.windowDurationMins !== undefined && input.window.windowDurationMins > 0
      ? input.window.windowDurationMins
      : DEFAULT_WINDOW_META[input.kind].durationMins;
  const resetsAtMs = parseIsoMs(input.window.resetsAt);
  const windowStartMs =
    resetsAtMs !== null
      ? resetsAtMs - durationMins * MS_PER_MINUTE
      : input.nowMs - durationMins * MS_PER_MINUTE;

  const windowRecords = input.subscriptionRecords.filter(
    (record) => record.timestampMs >= windowStartMs && record.timestampMs <= input.nowMs,
  );
  const { windowTokens, windowTotalTokens, windowApiSpendUsd, windowModels } =
    summarizeWindowRecords(windowRecords);

  const usedPercent = clampPercent(input.window.usedPercent);
  const remainingPercent = clampPercent(100 - usedPercent);
  const proratedSubscriptionUsd =
    input.subscriptionMonthlyUsd * (durationMins / MONTHLY_WINDOW_MINS);

  const logTruncated =
    input.earliestLogMs !== null && input.earliestLogMs > windowStartMs + LOG_TRUNCATION_GRACE_MS;

  const snapshotDelta = computeSnapshotDelta({
    history: input.snapshots,
    currentCheckedAtMs: input.limitsCheckedAtMs,
    currentUsedPercent: usedPercent,
    currentResetsAtMs: resetsAtMs,
    windowStartMs,
    subscriptionRecords: input.subscriptionRecords,
  });

  const naiveFullValueUsd =
    usedPercent > 0 && windowApiSpendUsd > 0 ? windowApiSpendUsd / (usedPercent / 100) : null;
  const deltaFullValueUsd =
    snapshotDelta !== null
      ? snapshotDelta.deltaApiUsd / (snapshotDelta.deltaUsedPercent / 100)
      : null;

  const reliableWeeklyFloor =
    input.kind === "monthly" &&
    input.weeklyWindow !== undefined &&
    (input.weeklyWindow.basis === "window_full" || input.weeklyWindow.basis === "snapshot_delta") &&
    input.weeklyWindow.fullWindowValueUsd !== null &&
    input.weeklyWindow.usedPercent !== null &&
    input.weeklyWindow.usedPercent >= MIN_RELIABLE_WEEKLY_PERCENT_FOR_MONTHLY_CHECK
      ? input.weeklyWindow.fullWindowValueUsd
      : null;

  const monthlyBelowWeeklyFloor =
    reliableWeeklyFloor !== null &&
    naiveFullValueUsd !== null &&
    naiveFullValueUsd < reliableWeeklyFloor;
  const monthlyLogGapExceeded =
    input.kind === "monthly" &&
    input.earliestLogMs !== null &&
    input.earliestLogMs > windowStartMs + MONTHLY_LOG_GAP_GRACE_MS;

  let basis: UsageValuationBasis = "insufficient_data";
  let fullWindowValueUsd: number | null = null;
  let note: string | null = null;

  if (
    logTruncated &&
    deltaFullValueUsd !== null &&
    (reliableWeeklyFloor === null || deltaFullValueUsd >= reliableWeeklyFloor)
  ) {
    basis = "snapshot_delta";
    fullWindowValueUsd = deltaFullValueUsd;
    note = "日志覆盖起点晚于窗口起点，已按同窗口快照增量对齐折算；按订阅月费时间分摊的倍率为估算值";
  } else if (usedPercent > 0 && (monthlyBelowWeeklyFloor || monthlyLogGapExceeded)) {
    if (
      deltaFullValueUsd !== null &&
      (reliableWeeklyFloor === null || deltaFullValueUsd >= reliableWeeklyFloor)
    ) {
      basis = "snapshot_delta";
      fullWindowValueUsd = deltaFullValueUsd;
      note =
        "月窗口早期日志覆盖不完整，已按同窗口快照增量对齐折算；按订阅月费时间分摊的倍率为估算值";
    } else if (reliableWeeklyFloor !== null) {
      const factor = monthlyFromWeeklyRatio(input.driver);
      basis = "extrapolated_from_weekly";
      fullWindowValueUsd = reliableWeeklyFloor * factor;
      note =
        input.driver === "droid"
          ? "月窗口本机日志覆盖不全或低于周窗口估值，暂按 7 天周满额价值 × 2（Droid 月额度约等于 2 倍周额度）估算，等待快照增量对齐"
          : "月窗口本机日志覆盖不全或低于周窗口估值，暂按 7 天周满额价值 × (30/7) 估算，等待快照增量对齐";
    } else {
      basis = "insufficient_data";
      fullWindowValueUsd = null;
      note = monthlyBelowWeeklyFloor
        ? "月窗口本地可归因消耗低于 7 天窗口估值（可能存在跨设备使用或早期日志缺失），暂等待快照增量对齐"
        : "月窗口本地日志覆盖起点晚于窗口起点，暂等待两次限额快照增量对齐后再折算满额价值";
    }
  } else if (naiveFullValueUsd !== null) {
    basis = "window_full";
    fullWindowValueUsd = naiveFullValueUsd;
    note = logTruncated
      ? "日志覆盖起点晚于窗口起点，窗口内统计属于保守下界估值；按订阅月费时间分摊的倍率为估算值"
      : "按窗口内非 BYOK API 金额除以已用比例折算；按订阅月费时间分摊的倍率为估算值";
  } else {
    basis = "insufficient_data";
    fullWindowValueUsd = null;
    note =
      usedPercent <= 0
        ? "当前窗口已用比例为 0%，暂无有效比例变化可供折算"
        : "当前窗口内暂无已定价的非 BYOK Token 消耗，暂无法折算满额价值";
  }

  const safeFullValue =
    fullWindowValueUsd !== null && Number.isFinite(fullWindowValueUsd) && fullWindowValueUsd > 0
      ? fullWindowValueUsd
      : null;
  const apiMultiplier =
    safeFullValue !== null && proratedSubscriptionUsd > 0
      ? safeFullValue / proratedSubscriptionUsd
      : null;

  return {
    kind: input.kind,
    windowId: input.window.id,
    label: input.window.label,
    windowDurationMins: durationMins,
    usedPercent,
    remainingPercent,
    resetsAt: input.window.resetsAt ?? null,
    windowStartAt: toIsoDateTime(windowStartMs),
    windowTokens,
    windowTotalTokens,
    windowApiSpendUsd,
    windowModels,
    fullWindowValueUsd: safeFullValue,
    proratedSubscriptionUsd,
    apiMultiplier: apiMultiplier !== null && Number.isFinite(apiMultiplier) ? apiMultiplier : null,
    basis,
    note,
    snapshotDeltaUsedPercent: snapshotDelta?.deltaUsedPercent ?? null,
    snapshotDeltaApiUsd: snapshotDelta?.deltaApiUsd ?? null,
  };
}

function buildFallbackWindow(input: {
  readonly driver: ProviderDriverKind;
  readonly kind: UsageValuationWindowKind;
  readonly subscriptionRecords: ReadonlyArray<DetailedUsageRecord>;
  readonly subscriptionMonthlyUsd: number;
  readonly nowMs: number;
  readonly weeklyWindow: UsageValuationWindow | undefined;
}): UsageValuationWindow {
  const meta = DEFAULT_WINDOW_META[input.kind];
  const windowStartMs = input.nowMs - meta.durationMins * MS_PER_MINUTE;
  const windowRecords = input.subscriptionRecords.filter(
    (record) => record.timestampMs >= windowStartMs && record.timestampMs <= input.nowMs,
  );
  const { windowTokens, windowTotalTokens, windowApiSpendUsd, windowModels } =
    summarizeWindowRecords(windowRecords);
  const proratedSubscriptionUsd =
    input.subscriptionMonthlyUsd * (meta.durationMins / MONTHLY_WINDOW_MINS);

  if (
    input.kind === "monthly" &&
    input.weeklyWindow?.fullWindowValueUsd !== null &&
    input.weeklyWindow?.fullWindowValueUsd !== undefined
  ) {
    const factor = monthlyFromWeeklyRatio(input.driver);
    const fullWindowValueUsd = input.weeklyWindow.fullWindowValueUsd * factor;
    const apiMultiplier =
      proratedSubscriptionUsd > 0 ? fullWindowValueUsd / proratedSubscriptionUsd : null;
    return {
      kind: "monthly",
      windowId: "monthly-extrapolated",
      label: "Monthly (Est.)",
      windowDurationMins: MONTHLY_WINDOW_MINS,
      usedPercent: null,
      remainingPercent: null,
      resetsAt: null,
      windowStartAt: toIsoDateTime(windowStartMs),
      windowTokens,
      windowTotalTokens,
      windowApiSpendUsd,
      windowModels,
      fullWindowValueUsd: Number.isFinite(fullWindowValueUsd) ? fullWindowValueUsd : null,
      proratedSubscriptionUsd,
      apiMultiplier:
        apiMultiplier !== null && Number.isFinite(apiMultiplier) ? apiMultiplier : null,
      basis: "extrapolated_from_weekly",
      note:
        input.driver === "droid"
          ? "无独立月额度窗口，按 7 天周满额价值 × 2 估算；按订阅月费时间分摊的倍率为估算值"
          : "无独立月额度窗口，按 7 天周满额价值 × (30/7) 估算；按订阅月费时间分摊的倍率为估算值",
      snapshotDeltaUsedPercent: null,
      snapshotDeltaApiUsd: null,
    };
  }

  return {
    kind: input.kind,
    windowId: meta.windowId,
    label: meta.label,
    windowDurationMins: meta.durationMins,
    usedPercent: null,
    remainingPercent: null,
    resetsAt: null,
    windowStartAt: toIsoDateTime(windowStartMs),
    windowTokens,
    windowTotalTokens,
    windowApiSpendUsd,
    windowModels,
    fullWindowValueUsd: null,
    proratedSubscriptionUsd,
    apiMultiplier: null,
    basis: "insufficient_data",
    note:
      input.kind === "monthly"
        ? "无独立月额度窗口且周窗口估值数据不足，暂无法估算月满额价值"
        : "未读取到该窗口的实时剩余比例快照",
    snapshotDeltaUsedPercent: null,
    snapshotDeltaApiUsd: null,
  };
}

export function computeAgentUsageValuation(
  input: ComputeAgentUsageValuationInput,
): AgentUsageValuation {
  const plan = resolveSubscriptionPlan({
    instanceId: input.instanceId,
    driver: input.driver,
    planHint: input.planHint,
    customPlans: input.customPlans,
  });

  const summaryCutoffMs = input.nowMs - REALTIME_SUMMARY_WINDOW_DAYS * MS_PER_DAY;
  const realtimeRecords = input.records.filter(
    (record) => record.timestampMs >= summaryCutoffMs && record.timestampMs <= input.nowMs,
  );

  const realtimeTotals = { ...emptyTokenTotals() };
  let subscriptionApiCostUsd = 0;
  let byokApiCostUsd = 0;
  let unpricedTokens = 0;
  for (const record of realtimeRecords) {
    addTokenTotals(realtimeTotals, record.totals);
    const cost = safePositiveNumber(record.apiCostUsd);
    if (record.isByok) byokApiCostUsd += cost;
    else subscriptionApiCostUsd += cost;
    if (record.costSource === "unpriced") {
      unpricedTokens += sumUsageTokenTotals(record.totals);
    }
  }
  const realtimeModels = aggregateModels(realtimeRecords);

  const subscriptionRecords = input.records.filter((record) => !record.isByok);
  let earliestLogMs: number | null = input.earliestLogTimestampMs ?? null;
  if (earliestLogMs === null) {
    for (const record of subscriptionRecords) {
      if (earliestLogMs === null || record.timestampMs < earliestLogMs) {
        earliestLogMs = record.timestampMs;
      }
    }
  }

  const { primaryByKind, secondaryPools } = partitionLimitWindows(input.driver, input.limits);
  const limitsCheckedAtMs = parseIsoMs(input.limits?.checkedAt);

  const sessionNative = primaryByKind.get("session");
  const weeklyNative = primaryByKind.get("weekly");
  const monthlyNative = primaryByKind.get("monthly");

  const sessionWindow =
    sessionNative !== undefined
      ? buildNativeWindow({
          driver: input.driver,
          kind: "session",
          window: sessionNative,
          subscriptionRecords,
          snapshots: input.snapshotsByWindowId.get(sessionNative.id) ?? [],
          limitsCheckedAtMs,
          subscriptionMonthlyUsd: plan.monthlyPriceUsd,
          nowMs: input.nowMs,
          earliestLogMs,
        })
      : buildFallbackWindow({
          driver: input.driver,
          kind: "session",
          subscriptionRecords,
          subscriptionMonthlyUsd: plan.monthlyPriceUsd,
          nowMs: input.nowMs,
          weeklyWindow: undefined,
        });

  const weeklyWindow =
    weeklyNative !== undefined
      ? buildNativeWindow({
          driver: input.driver,
          kind: "weekly",
          window: weeklyNative,
          subscriptionRecords,
          snapshots: input.snapshotsByWindowId.get(weeklyNative.id) ?? [],
          limitsCheckedAtMs,
          subscriptionMonthlyUsd: plan.monthlyPriceUsd,
          nowMs: input.nowMs,
          earliestLogMs,
        })
      : buildFallbackWindow({
          driver: input.driver,
          kind: "weekly",
          subscriptionRecords,
          subscriptionMonthlyUsd: plan.monthlyPriceUsd,
          nowMs: input.nowMs,
          weeklyWindow: undefined,
        });

  const monthlyWindow =
    monthlyNative !== undefined
      ? buildNativeWindow({
          driver: input.driver,
          kind: "monthly",
          window: monthlyNative,
          subscriptionRecords,
          snapshots: input.snapshotsByWindowId.get(monthlyNative.id) ?? [],
          limitsCheckedAtMs,
          subscriptionMonthlyUsd: plan.monthlyPriceUsd,
          nowMs: input.nowMs,
          earliestLogMs,
          weeklyWindow,
        })
      : buildFallbackWindow({
          driver: input.driver,
          kind: "monthly",
          subscriptionRecords,
          subscriptionMonthlyUsd: plan.monthlyPriceUsd,
          nowMs: input.nowMs,
          weeklyWindow,
        });

  const limitsUnavailableReason =
    input.limitsUnavailableReasonOverride ??
    (input.limits === null
      ? "未获取到限额快照"
      : input.limits.needsUsageAccess === true
        ? "未授予该 Agent 的用量读取权限"
        : input.limits.unavailable !== undefined
          ? (input.limits.unavailable.message ??
            `限额探针不可用 (${input.limits.unavailable.reason})`)
          : null);

  return {
    instanceId: input.instanceId,
    driver: input.driver,
    provider: input.provider,
    displayName: input.displayName,
    planLabel: plan.planLabel,
    subscriptionMonthlyUsd: plan.monthlyPriceUsd,
    subscriptionPriceSource: plan.source,
    limitsCheckedAt: input.limits?.checkedAt ?? null,
    limitsUnavailableReason,
    realtimeSummary: {
      windowDays: REALTIME_SUMMARY_WINDOW_DAYS,
      totals: { ...realtimeTotals },
      totalTokens: sumUsageTokenTotals(realtimeTotals),
      subscriptionApiCostUsd,
      byokApiCostUsd,
      totalApiCostUsd: subscriptionApiCostUsd + byokApiCostUsd,
      unpricedTokens,
      models: realtimeModels,
    },
    windows: [sessionWindow, weeklyWindow, monthlyWindow],
    secondaryPools,
  };
}
