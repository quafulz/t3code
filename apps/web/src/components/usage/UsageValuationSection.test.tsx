import {
  EnvironmentId,
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  type AgentUsageValuation,
  type UsageValuationReport,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  basisBadgeProps,
  collectVisibleAgents,
  formatMultiplier,
  parseMonthlyPriceInput,
  selectValuationStates,
  toLimitWindow,
  type EnvironmentValuationState,
} from "./UsageValuationSection";

const primaryEnvId = EnvironmentId.make("primary");
const remoteEnvId = EnvironmentId.make("remote");

function makeAgent(overrides: {
  readonly id: string;
  readonly driver: string;
  readonly provider: AgentUsageValuation["provider"];
  readonly displayName: string;
}): AgentUsageValuation {
  return {
    instanceId: ProviderInstanceId.make(overrides.id),
    driver: ProviderDriverKind.make(overrides.driver),
    provider: overrides.provider,
    displayName: overrides.displayName,
    planLabel: "Pro+",
    subscriptionMonthlyUsd: 100,
    subscriptionPriceSource: "inferred",
    limitsCheckedAt: IsoDateTime.make("2026-04-20T12:00:00.000Z"),
    limitsUnavailableReason: null,
    realtimeSummary: {
      windowDays: 30,
      totals: {
        uncachedInputTokens: 100_000,
        cachedInputTokens: 500_000,
        cacheCreationTokens: 0,
        outputTokens: 50_000,
        reasoningTokens: 0,
      },
      totalTokens: 650_000,
      subscriptionApiCostUsd: 12.5,
      byokApiCostUsd: 0,
      totalApiCostUsd: 12.5,
      unpricedTokens: 0,
      models: [],
    },
    windows: [],
    secondaryPools: [],
  };
}

function makeReport(agents: readonly AgentUsageValuation[]): UsageValuationReport {
  return {
    generatedAt: IsoDateTime.make("2026-04-20T12:00:00.000Z"),
    pricing: {
      status: "fresh",
      source: "litellm",
      fetchedAt: IsoDateTime.make("2026-04-20T11:00:00.000Z"),
      knownModels: 300,
    },
    agents,
  };
}

describe("UsageValuationSection pure logic", () => {
  it("validates and rounds monthly subscription price inputs", () => {
    expect(parseMonthlyPriceInput("40")).toBe(40);
    expect(parseMonthlyPriceInput(" 19.996 ")).toBe(20);
    expect(parseMonthlyPriceInput("0")).toBeNull();
    expect(parseMonthlyPriceInput("-5")).toBeNull();
    expect(parseMonthlyPriceInput("Infinity")).toBeNull();
    expect(parseMonthlyPriceInput("abc")).toBeNull();
    expect(parseMonthlyPriceInput("")).toBeNull();
  });

  it("formats API multipliers with crisp precision", () => {
    expect(formatMultiplier(12.84, "en")).toBe("12.8");
    expect(formatMultiplier(0.95, "en")).toBe("1.0");
    expect(formatMultiplier(106.2, "en")).toBe("106");
  });

  it("clamps window percentage and omits null resetsAt", () => {
    const withoutReset = toLimitWindow({
      id: "w1",
      kind: "session",
      label: "5h",
      usedPercent: 120,
      resetsAt: null,
    });
    expect(withoutReset.usedPercent).toBe(100);
    expect("resetsAt" in withoutReset).toBe(false);

    const withReset = toLimitWindow({
      id: "w2",
      kind: "weekly",
      label: "Weekly",
      usedPercent: -10,
      resetsAt: "2026-04-27T00:00:00.000Z",
      windowDurationMins: 10_080,
    });
    expect(withReset.usedPercent).toBe(0);
    expect(withReset.resetsAt).toBe("2026-04-27T00:00:00.000Z");
    expect(withReset.windowDurationMins).toBe(10_080);
  });

  it("filters environments by selection and agents by hiddenProviders", () => {
    const codex = makeAgent({
      id: "codex",
      driver: "codex",
      provider: "codex",
      displayName: "Codex",
    });
    const droid = makeAgent({
      id: "droid",
      driver: "droid",
      provider: "droid",
      displayName: "Factory Droid",
    });
    const claude = makeAgent({
      id: "claude",
      driver: "claudeAgent",
      provider: "claude",
      displayName: "Claude Code",
    });

    const states: readonly EnvironmentValuationState[] = [
      {
        environmentId: primaryEnvId,
        label: "Local Mac",
        isConnected: true,
        canReadDiagnostics: true,
        isPending: false,
        error: null,
        report: makeReport([codex, droid]),
      },
      {
        environmentId: remoteEnvId,
        label: "Build Box",
        isConnected: true,
        canReadDiagnostics: true,
        isPending: false,
        error: null,
        report: makeReport([claude]),
      },
    ];

    const allSelected = selectValuationStates(states, null);
    expect(allSelected).toHaveLength(2);
    expect(
      collectVisibleAgents(allSelected, new Set(["codex"])).map((item) => item.agent.displayName),
    ).toEqual(["Factory Droid", "Claude Code"]);

    const onlyPrimary = selectValuationStates(states, new Set([primaryEnvId]));
    expect(onlyPrimary).toHaveLength(1);
    expect(
      collectVisibleAgents(onlyPrimary, new Set()).map((item) => item.agent.displayName),
    ).toEqual(["Codex", "Factory Droid"]);
  });

  it("hides the Window full badge while preserving non-standard basis badges", () => {
    expect(basisBadgeProps("window_full")).toBeNull();
    expect(basisBadgeProps("snapshot_delta")).toEqual({
      label: "Snapshot delta",
      variant: "info",
    });
    expect(basisBadgeProps("extrapolated_from_weekly")).toEqual({
      label: "Est. from weekly",
      variant: "secondary",
    });
    expect(basisBadgeProps("insufficient_data")).toEqual({
      label: "Low data",
      variant: "warning",
    });
  });
});
