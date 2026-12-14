import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import {
  type IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProviderUsageLimits,
  type UsageTokenTotals,
} from "@t3tools/contracts";

import {
  computeAgentUsageValuation,
  MONTHLY_WINDOW_MINS,
  resolveSubscriptionPlan,
  SESSION_WINDOW_MINS,
  sumUsageTokenTotals,
  WEEKLY_WINDOW_MINS,
  type DetailedUsageRecord,
  type UsageLimitSnapshotRecord,
} from "./usageValuationMath.ts";

const NOW_MS = Date.parse("2026-12-14T12:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function iso(ms: number): IsoDateTime {
  return DateTime.formatIso(DateTime.makeUnsafe(ms)) as IsoDateTime;
}

function makeTotals(partial: Partial<UsageTokenTotals> = {}): UsageTokenTotals {
  return {
    uncachedInputTokens: partial.uncachedInputTokens ?? 100_000,
    cachedInputTokens: partial.cachedInputTokens ?? 200_000,
    cacheCreationTokens: partial.cacheCreationTokens ?? 50_000,
    outputTokens: partial.outputTokens ?? 20_000,
    reasoningTokens: partial.reasoningTokens ?? 8_000,
  };
}

function makeRecord(
  overrides: Partial<DetailedUsageRecord> & { readonly timestampMs: number },
): DetailedUsageRecord {
  return {
    timestampMs: overrides.timestampMs,
    model: overrides.model ?? "claude-haiku-4-5-20251001",
    isByok: overrides.isByok ?? false,
    totals: overrides.totals ?? makeTotals(),
    apiCostUsd: overrides.apiCostUsd ?? 1.0,
    costSource: overrides.costSource ?? "modelPriced",
  };
}

describe("usageValuationMath", () => {
  it("computes window_full fullWindowValueUsd, proratedSubscriptionUsd, and apiMultiplier independently for 5h/weekly/monthly", () => {
    const sessionResetsAt = NOW_MS + 2 * HOUR; // started NOW - 3h
    const weeklyResetsAt = NOW_MS + 4 * DAY; // started NOW - 3d
    const monthlyResetsAt = NOW_MS + 10 * DAY; // started NOW - 20d

    const records: DetailedUsageRecord[] = [
      // Inside 5h, 7d, 30d: $5.00
      makeRecord({
        timestampMs: NOW_MS - 1 * HOUR,
        model: "claude-opus-5-5",
        apiCostUsd: 5.0,
        totals: makeTotals({
          uncachedInputTokens: 100,
          cachedInputTokens: 200,
          cacheCreationTokens: 50,
          outputTokens: 40,
          reasoningTokens: 15,
        }),
      }),
      // Outside 5h, inside 7d and 30d: $15.00 (total 7d = $20.00)
      makeRecord({
        timestampMs: NOW_MS - 2 * DAY,
        model: "gemini-4-neon",
        apiCostUsd: 15.0,
      }),
      // Outside 7d, inside 30d: $68.00 (total 30d = $88.00)
      makeRecord({
        timestampMs: NOW_MS - 15 * DAY,
        model: "gpt-6-luna",
        apiCostUsd: 68.0,
      }),
      // Earlier log point before monthly window start so log coverage is complete.
      makeRecord({
        timestampMs: monthlyResetsAt - MONTHLY_WINDOW_MINS * MIN - HOUR,
        model: "gpt-6-luna",
        apiCostUsd: 1.0,
      }),
    ];

    const limits: ServerProviderUsageLimits = {
      checkedAt: iso(NOW_MS),
      windows: [
        {
          id: "standard-session",
          kind: "session",
          label: "Standard · 5h",
          windowDurationMins: SESSION_WINDOW_MINS,
          usedPercent: 25,
          resetsAt: iso(sessionResetsAt),
        },
        {
          id: "standard-weekly",
          kind: "weekly",
          label: "Standard · Weekly",
          windowDurationMins: WEEKLY_WINDOW_MINS,
          usedPercent: 40,
          resetsAt: iso(weeklyResetsAt),
        },
        {
          id: "standard-monthly",
          kind: "monthly",
          label: "Standard · Monthly",
          windowDurationMins: MONTHLY_WINDOW_MINS,
          usedPercent: 80,
          resetsAt: iso(monthlyResetsAt),
        },
        {
          id: "core-session",
          kind: "other",
          label: "Droid Core · 5h",
          windowDurationMins: SESSION_WINDOW_MINS,
          usedPercent: 10,
          resetsAt: iso(sessionResetsAt),
        },
        {
          id: "core-weekly",
          kind: "other",
          label: "Droid Core · Weekly",
          windowDurationMins: WEEKLY_WINDOW_MINS,
          usedPercent: 5,
          resetsAt: iso(weeklyResetsAt),
        },
        {
          id: "core-monthly",
          kind: "other",
          label: "Droid Core · Monthly",
          windowDurationMins: MONTHLY_WINDOW_MINS,
          usedPercent: 12,
          resetsAt: iso(monthlyResetsAt),
        },
      ],
    };

    const result = computeAgentUsageValuation({
      instanceId: ProviderInstanceId.make("droid"),
      driver: ProviderDriverKind.make("droid"),
      provider: "droid",
      displayName: "Factory Droid",
      planHint: "pro_plus",
      customPlans: {},
      records,
      limits,
      snapshotsByWindowId: new Map(),
      nowMs: NOW_MS,
    });

    expect(result.subscriptionMonthlyUsd).toBe(100);
    expect(result.subscriptionPriceSource).toBe("inferred");
    expect(result.planLabel).toBe("Pro+");

    const [session, weekly, monthly] = result.windows;
    // Reasoning tokens are NOT double-counted in totalTokens.
    expect(session!.windowTotalTokens).toBe(100 + 200 + 50 + 40);
    expect(session!.windowTokens.reasoningTokens).toBe(15);
    expect(sumUsageTokenTotals(session!.windowTokens)).toBe(390);

    // 5h: spend = $5, used = 25% => full = $20; prorated = 100 * (300/43200) = 100 * 5 / 720
    expect(session!.basis).toBe("window_full");
    expect(session!.windowApiSpendUsd).toBeCloseTo(5.0, 8);
    expect(session!.fullWindowValueUsd).toBeCloseTo(20.0, 8);
    expect(session!.proratedSubscriptionUsd).toBeCloseTo((100 * 5) / 720, 8);
    expect(session!.apiMultiplier).toBeCloseTo(20.0 / ((100 * 5) / 720), 8);
    expect(session!.remainingPercent).toBe(75);

    // Weekly: spend = $20, used = 40% => full = $50; prorated = 100 * 7 / 30
    expect(weekly!.basis).toBe("window_full");
    expect(weekly!.windowApiSpendUsd).toBeCloseTo(20.0, 8);
    expect(weekly!.fullWindowValueUsd).toBeCloseTo(50.0, 8);
    expect(weekly!.proratedSubscriptionUsd).toBeCloseTo((100 * 7) / 30, 8);
    expect(weekly!.apiMultiplier).toBeCloseTo(50.0 / ((100 * 7) / 30), 8);

    // Monthly: spend = $88, used = 80% => full = $110; prorated = 100
    expect(monthly!.basis).toBe("window_full");
    expect(monthly!.windowApiSpendUsd).toBeCloseTo(88.0, 8);
    expect(monthly!.fullWindowValueUsd).toBeCloseTo(110.0, 8);
    expect(monthly!.proratedSubscriptionUsd).toBeCloseTo(100.0, 8);
    expect(monthly!.apiMultiplier).toBeCloseTo(110.0 / 100.0, 8);

    // Secondary pool preserves Droid Core windows.
    expect(result.secondaryPools).toHaveLength(1);
    expect(result.secondaryPools[0]?.poolName).toBe("Droid Core");
    expect(
      result.secondaryPools[0]?.windows.map((w) => [w.id, w.usedPercent, w.remainingPercent]),
    ).toEqual([
      ["core-session", 10, 90],
      ["core-weekly", 5, 95],
      ["core-monthly", 12, 88],
    ]);
  });

  it("uses snapshot_delta when earliest log is after window start and two monotonic same-window snapshots exist", () => {
    const monthlyResetsAt = NOW_MS + 10 * DAY; // windowStart = NOW - 20d
    const snap1At = NOW_MS - 3 * DAY;
    const snap2At = NOW_MS - 1 * DAY;

    // Earliest log is only 5 days ago (15 days after windowStart => truncated).
    const records: DetailedUsageRecord[] = [
      makeRecord({ timestampMs: NOW_MS - 5 * DAY, apiCostUsd: 10.0 }),
      // Between snap1 and snap2: $12.50 subscription spend + $100 BYOK (BYOK must be ignored!).
      makeRecord({ timestampMs: NOW_MS - 2 * DAY, apiCostUsd: 12.5, isByok: false }),
      makeRecord({
        timestampMs: NOW_MS - 2 * DAY + MIN,
        model: "custom:APUS DSv4.1 Flash-0",
        apiCostUsd: 100.0,
        isByok: true,
      }),
    ];

    const history: UsageLimitSnapshotRecord[] = [
      {
        instanceId: "droid",
        driver: "droid",
        windowId: "standard-monthly",
        windowKind: "monthly",
        windowLabel: "Standard · Monthly",
        usedPercent: 40,
        resetsAt: iso(monthlyResetsAt),
        windowDurationMins: MONTHLY_WINDOW_MINS,
        checkedAt: iso(snap1At),
      },
      {
        instanceId: "droid",
        driver: "droid",
        windowId: "standard-monthly",
        windowKind: "monthly",
        windowLabel: "Standard · Monthly",
        usedPercent: 65,
        resetsAt: iso(monthlyResetsAt + 2 * MIN), // within ±10m tolerance
        windowDurationMins: MONTHLY_WINDOW_MINS,
        checkedAt: iso(snap2At),
      },
    ];

    const limits: ServerProviderUsageLimits = {
      checkedAt: iso(snap2At),
      windows: [
        {
          id: "standard-monthly",
          kind: "monthly",
          label: "Standard · Monthly",
          windowDurationMins: MONTHLY_WINDOW_MINS,
          usedPercent: 65,
          resetsAt: iso(monthlyResetsAt),
        },
      ],
    };

    const result = computeAgentUsageValuation({
      instanceId: ProviderInstanceId.make("droid"),
      driver: ProviderDriverKind.make("droid"),
      provider: "droid",
      displayName: "Factory Droid",
      planHint: "pro_plus",
      customPlans: {},
      records,
      limits,
      snapshotsByWindowId: new Map([["standard-monthly", history]]),
      nowMs: NOW_MS,
    });

    const monthly = result.windows.find((w) => w.kind === "monthly")!;
    // deltaU = 65 - 40 = 25%, deltaUsd = $12.50 => fullWindowValueUsd = 12.50 / 0.25 = $50.00
    expect(monthly.basis).toBe("snapshot_delta");
    expect(monthly.snapshotDeltaUsedPercent).toBe(25);
    expect(monthly.snapshotDeltaApiUsd).toBeCloseTo(12.5, 8);
    expect(monthly.fullWindowValueUsd).toBeCloseTo(50.0, 8);
    expect(monthly.apiMultiplier).toBeCloseTo(50.0 / 100.0, 8);

    // BYOK appears in realtimeSummary.models and byokApiCostUsd, but NOT in subscription windows.
    expect(result.realtimeSummary.byokApiCostUsd).toBeCloseTo(100.0, 8);
    expect(result.realtimeSummary.subscriptionApiCostUsd).toBeCloseTo(22.5, 8);
    expect(
      result.realtimeSummary.models.some(
        (m) => m.isByok && m.model === "custom:APUS DSv4.1 Flash-0",
      ),
    ).toBe(true);
    expect(monthly.windowModels.some((m) => m.isByok)).toBe(false);
    expect(monthly.windowApiSpendUsd).toBeCloseTo(22.5, 8);

    // Without snapshots, truncated logs must report insufficient_data rather than dividing partial spend by full usedPercent.
    const withoutSnapshots = computeAgentUsageValuation({
      instanceId: ProviderInstanceId.make("droid"),
      driver: ProviderDriverKind.make("droid"),
      provider: "droid",
      displayName: "Factory Droid",
      planHint: "pro_plus",
      customPlans: {},
      records,
      limits,
      snapshotsByWindowId: new Map(),
      nowMs: NOW_MS,
    });
    const monthlyNoSnap = withoutSnapshots.windows.find((w) => w.kind === "monthly")!;
    expect(monthlyNoSnap.basis).toBe("insufficient_data");
    expect(monthlyNoSnap.fullWindowValueUsd).toBeNull();
    expect(monthlyNoSnap.apiMultiplier).toBeNull();
  });

  it("extrapolates monthly from weekly (2x for Droid, 30/7 for others) when monthly logs are incomplete or contradicted", () => {
    const weeklyResetsAt = NOW_MS + 3 * DAY;
    const monthlyResetsAt = NOW_MS + 2 * DAY;

    const records: DetailedUsageRecord[] = [
      // Weekly spend: $108.80 at 43% used => full weekly = ~$253.02
      makeRecord({ timestampMs: NOW_MS - 2 * DAY, apiCostUsd: 108.8 }),
      // Earlier 30d spend only $25.75 (missing earlier weeks), plus a seed record at window start.
      makeRecord({ timestampMs: NOW_MS - 15 * DAY, apiCostUsd: 25.0 }),
      makeRecord({ timestampMs: monthlyResetsAt - MONTHLY_WINDOW_MINS * MIN, apiCostUsd: 0.75 }),
    ];

    const limits: ServerProviderUsageLimits = {
      checkedAt: iso(NOW_MS),
      windows: [
        {
          id: "standard-weekly",
          kind: "weekly",
          label: "Standard · Weekly",
          windowDurationMins: WEEKLY_WINDOW_MINS,
          usedPercent: 43,
          resetsAt: iso(weeklyResetsAt),
        },
        {
          id: "standard-monthly",
          kind: "monthly",
          label: "Standard · Monthly",
          windowDurationMins: MONTHLY_WINDOW_MINS,
          usedPercent: 91,
          resetsAt: iso(monthlyResetsAt),
        },
      ],
    };

    const droidResult = computeAgentUsageValuation({
      instanceId: ProviderInstanceId.make("droid"),
      driver: ProviderDriverKind.make("droid"),
      provider: "droid",
      displayName: "Factory Droid",
      planHint: "pro_plus",
      customPlans: {},
      records,
      limits,
      snapshotsByWindowId: new Map(),
      nowMs: NOW_MS,
    });

    const weekly = droidResult.windows.find((w) => w.kind === "weekly")!;
    const monthly = droidResult.windows.find((w) => w.kind === "monthly")!;
    const expectedWeeklyFull = 108.8 / 0.43;
    expect(weekly.basis).toBe("window_full");
    expect(weekly.fullWindowValueUsd).toBeCloseTo(expectedWeeklyFull, 6);

    // $134.55 / 0.91 = $147.86 < $253.02 => extrapolated from weekly (2x for Droid = ~$506.05 / 5.06x).
    expect(monthly.basis).toBe("extrapolated_from_weekly");
    expect(monthly.fullWindowValueUsd).toBeCloseTo(expectedWeeklyFull * 2, 6);
    expect(monthly.apiMultiplier).toBeCloseTo((expectedWeeklyFull * 2) / 100, 6);

    // Non-Droid drivers with incomplete monthly logs extrapolate using 30/7.
    const claudeResult = computeAgentUsageValuation({
      instanceId: ProviderInstanceId.make("claude"),
      driver: ProviderDriverKind.make("claudeAgent"),
      provider: "claude",
      displayName: "Claude Code",
      planHint: "max",
      customPlans: { claude: { monthlyPriceUsd: 100 } },
      records,
      limits,
      snapshotsByWindowId: new Map(),
      nowMs: NOW_MS,
    });
    const claudeMonthly = claudeResult.windows.find((w) => w.kind === "monthly")!;
    expect(claudeMonthly.basis).toBe("extrapolated_from_weekly");
    expect(claudeMonthly.fullWindowValueUsd).toBeCloseTo(expectedWeeklyFull * (30 / 7), 6);

    // When weekly itself has < 5% used (unreliable), monthly must NOT extrapolate from noisy weekly.
    const noisyWeeklyResult = computeAgentUsageValuation({
      instanceId: ProviderInstanceId.make("droid"),
      driver: ProviderDriverKind.make("droid"),
      provider: "droid",
      displayName: "Factory Droid",
      planHint: "pro_plus",
      customPlans: {},
      records,
      limits: {
        checkedAt: iso(NOW_MS),
        windows: [{ ...limits.windows[0]!, usedPercent: 2 }, limits.windows[1]!],
      },
      snapshotsByWindowId: new Map(),
      nowMs: NOW_MS,
    });
    const noisyMonthly = noisyWeeklyResult.windows.find((w) => w.kind === "monthly")!;
    expect(noisyMonthly.basis).toBe("window_full");

    // When monthly logs ALSO have a >24h start gap and weekly < 5%, monthly falls back to insufficient_data.
    const truncatedNoisyResult = computeAgentUsageValuation({
      instanceId: ProviderInstanceId.make("droid"),
      driver: ProviderDriverKind.make("droid"),
      provider: "droid",
      displayName: "Factory Droid",
      planHint: "pro_plus",
      customPlans: {},
      records: records.slice(0, 2),
      limits: {
        checkedAt: iso(NOW_MS),
        windows: [{ ...limits.windows[0]!, usedPercent: 2 }, limits.windows[1]!],
      },
      snapshotsByWindowId: new Map(),
      nowMs: NOW_MS,
    });
    const truncatedNoisyMonthly = truncatedNoisyResult.windows.find((w) => w.kind === "monthly")!;
    expect(truncatedNoisyMonthly.basis).toBe("insufficient_data");
    expect(truncatedNoisyMonthly.fullWindowValueUsd).toBeNull();
  });

  it("handles negative cases: 0% used, $0 spend, reset-crossed snapshots, and BYOK-only spend", () => {
    const sessionResetsAt = NOW_MS + 3 * HOUR;
    const weeklyResetsAt = NOW_MS + 5 * DAY;

    const limits: ServerProviderUsageLimits = {
      checkedAt: iso(NOW_MS),
      windows: [
        {
          id: "session",
          kind: "session",
          label: "5h",
          windowDurationMins: SESSION_WINDOW_MINS,
          usedPercent: 0,
          resetsAt: iso(sessionResetsAt),
        },
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          windowDurationMins: WEEKLY_WINDOW_MINS,
          usedPercent: 30,
          resetsAt: iso(weeklyResetsAt),
        },
      ],
    };

    // Only BYOK spend in weekly window => subscription windowApiSpendUsd = 0 => insufficient_data.
    // Snapshots across reset (different resetsAt and dropped usedPercent from 80 -> 10) must be rejected.
    const badSnapshots: UsageLimitSnapshotRecord[] = [
      {
        instanceId: "codex",
        driver: "codex",
        windowId: "weekly",
        windowKind: "weekly",
        windowLabel: "Weekly",
        usedPercent: 80,
        resetsAt: iso(weeklyResetsAt - 7 * DAY),
        windowDurationMins: WEEKLY_WINDOW_MINS,
        checkedAt: iso(NOW_MS - 3 * DAY),
      },
      {
        instanceId: "codex",
        driver: "codex",
        windowId: "weekly",
        windowKind: "weekly",
        windowLabel: "Weekly",
        usedPercent: 50,
        resetsAt: iso(weeklyResetsAt),
        windowDurationMins: WEEKLY_WINDOW_MINS,
        checkedAt: iso(NOW_MS - 1 * DAY),
      },
    ];

    const result = computeAgentUsageValuation({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      provider: "codex",
      displayName: "Codex",
      planHint: "ChatGPT Plus Subscription",
      customPlans: {},
      records: [
        makeRecord({
          timestampMs: NOW_MS - 1 * HOUR,
          model: "custom:byok-only",
          isByok: true,
          apiCostUsd: 25.0,
        }),
      ],
      limits,
      snapshotsByWindowId: new Map([["weekly", badSnapshots]]),
      nowMs: NOW_MS,
    });

    const [session, weekly, monthly] = result.windows;
    expect(session!.basis).toBe("insufficient_data");
    expect(session!.fullWindowValueUsd).toBeNull();
    expect(session!.apiMultiplier).toBeNull();

    expect(weekly!.basis).toBe("insufficient_data");
    expect(weekly!.windowApiSpendUsd).toBe(0);
    expect(weekly!.snapshotDeltaUsedPercent).toBeNull();
    expect(weekly!.fullWindowValueUsd).toBeNull();
    expect(weekly!.apiMultiplier).toBeNull();

    expect(monthly!.basis).toBe("insufficient_data");
    expect(monthly!.fullWindowValueUsd).toBeNull();
    expect(monthly!.apiMultiplier).toBeNull();
  });

  it("extrapolates monthly valuation from weekly when an agent lacks a native monthly window (Codex Plus)", () => {
    const weeklyResetsAt = NOW_MS + 3 * DAY;
    const records: DetailedUsageRecord[] = [
      makeRecord({ timestampMs: NOW_MS - 2 * DAY, model: "gpt-5.4", apiCostUsd: 14.0 }),
      makeRecord({ timestampMs: NOW_MS - 12 * DAY, model: "gpt-5.3-codex", apiCostUsd: 30.0 }),
    ];

    const limits: ServerProviderUsageLimits = {
      checkedAt: iso(NOW_MS),
      windows: [
        {
          id: "primary",
          kind: "session",
          label: "5h",
          windowDurationMins: SESSION_WINDOW_MINS,
          usedPercent: 0,
          resetsAt: iso(NOW_MS + 5 * HOUR),
        },
        {
          id: "secondary",
          kind: "weekly",
          label: "Weekly",
          windowDurationMins: WEEKLY_WINDOW_MINS,
          usedPercent: 20,
          resetsAt: iso(weeklyResetsAt),
        },
      ],
    };

    const result = computeAgentUsageValuation({
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      provider: "codex",
      displayName: "Codex",
      planHint: "ChatGPT Plus Subscription",
      customPlans: {},
      records,
      limits,
      snapshotsByWindowId: new Map(),
      nowMs: NOW_MS,
    });

    const weekly = result.windows.find((w) => w.kind === "weekly")!;
    const monthly = result.windows.find((w) => w.kind === "monthly")!;

    // Weekly: $14 / 0.20 = $70
    expect(weekly.basis).toBe("window_full");
    expect(weekly.fullWindowValueUsd).toBeCloseTo(70.0, 8);

    // Monthly extrapolated: $70 * (30 / 7) = $300; actual 30d spend still counted = $44
    expect(monthly.basis).toBe("extrapolated_from_weekly");
    expect(monthly.windowApiSpendUsd).toBeCloseTo(44.0, 8);
    expect(monthly.fullWindowValueUsd).toBeCloseTo(300.0, 8);
    expect(monthly.proratedSubscriptionUsd).toBeCloseTo(20.0, 8);
    expect(monthly.apiMultiplier).toBeCloseTo(15.0, 8);
    expect(monthly.note).toContain("30/7");
  });

  it("resolves subscription monthly price with precedence: instanceId > driver > plan inference > default", () => {
    expect(
      resolveSubscriptionPlan({
        instanceId: "codex-work",
        driver: "codex",
        planHint: "plus",
        customPlans: {
          "codex-work": { monthlyPriceUsd: 99, label: "Work Seat" },
          codex: { monthlyPriceUsd: 50 },
        },
      }),
    ).toEqual({ monthlyPriceUsd: 99, planLabel: "Work Seat", source: "custom" });

    expect(
      resolveSubscriptionPlan({
        instanceId: "codex-work",
        driver: "codex",
        planHint: "plus",
        customPlans: {
          codex: { monthlyPriceUsd: 50 },
        },
      }),
    ).toEqual({ monthlyPriceUsd: 50, planLabel: "plus", source: "custom" });

    expect(
      resolveSubscriptionPlan({
        instanceId: "codex",
        driver: "codex",
        planHint: "ChatGPT Pro 200 Subscription",
        customPlans: {},
      }),
    ).toMatchObject({ monthlyPriceUsd: 200, source: "inferred" });

    expect(
      resolveSubscriptionPlan({
        instanceId: "codex",
        driver: "codex",
        planHint: "team",
        customPlans: {},
      }),
    ).toMatchObject({ monthlyPriceUsd: 30, source: "inferred" });

    expect(
      resolveSubscriptionPlan({
        instanceId: "droid",
        driver: "droid",
        planHint: "pro_plus",
        customPlans: {},
      }),
    ).toEqual({ monthlyPriceUsd: 100, planLabel: "Pro+", source: "inferred" });

    expect(
      resolveSubscriptionPlan({
        instanceId: "droid",
        driver: "droid",
        planHint: "Factory Pro+ Subscription",
        customPlans: {},
      }),
    ).toEqual({ monthlyPriceUsd: 100, planLabel: "Pro+", source: "inferred" });

    expect(
      resolveSubscriptionPlan({
        instanceId: "droid",
        driver: "droid",
        planHint: "max",
        customPlans: {},
      }),
    ).toEqual({ monthlyPriceUsd: 200, planLabel: "Max", source: "inferred" });

    expect(
      resolveSubscriptionPlan({
        instanceId: "cursor",
        driver: "cursor",
        planHint: null,
        customPlans: {},
      }),
    ).toEqual({ monthlyPriceUsd: 20, planLabel: null, source: "default" });
  });
});
