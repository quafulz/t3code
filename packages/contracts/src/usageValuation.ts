import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { UsageCostSource, UsagePricing, UsageProviderKind, UsageTokenTotals } from "./usage.ts";

export const UsageValuationBasis = Schema.Literals([
  "window_full",
  "snapshot_delta",
  "extrapolated_from_weekly",
  "insufficient_data",
]);
export type UsageValuationBasis = typeof UsageValuationBasis.Type;

export const UsageValuationWindowKind = Schema.Literals(["session", "weekly", "monthly"]);
export type UsageValuationWindowKind = typeof UsageValuationWindowKind.Type;

export const UsageSubscriptionPriceSource = Schema.Literals(["custom", "inferred", "default"]);
export type UsageSubscriptionPriceSource = typeof UsageSubscriptionPriceSource.Type;

export const UsageValuationModelBreakdown = Schema.Struct({
  model: TrimmedNonEmptyString,
  isByok: Schema.Boolean,
  totals: UsageTokenTotals,
  totalTokens: NonNegativeInt,
  apiCostUsd: Schema.Number,
  costSource: UsageCostSource,
  records: NonNegativeInt,
});
export type UsageValuationModelBreakdown = typeof UsageValuationModelBreakdown.Type;

export const UsageValuationWindow = Schema.Struct({
  kind: UsageValuationWindowKind,
  windowId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  windowDurationMins: NonNegativeInt,
  usedPercent: Schema.NullOr(Schema.Number),
  remainingPercent: Schema.NullOr(Schema.Number),
  resetsAt: Schema.NullOr(IsoDateTime),
  windowStartAt: Schema.NullOr(IsoDateTime),
  windowTokens: UsageTokenTotals,
  windowTotalTokens: NonNegativeInt,
  windowApiSpendUsd: Schema.Number,
  windowModels: Schema.Array(UsageValuationModelBreakdown),
  fullWindowValueUsd: Schema.NullOr(Schema.Number),
  proratedSubscriptionUsd: Schema.Number,
  apiMultiplier: Schema.NullOr(Schema.Number),
  basis: UsageValuationBasis,
  note: Schema.NullOr(Schema.String),
  snapshotDeltaUsedPercent: Schema.NullOr(Schema.Number),
  snapshotDeltaApiUsd: Schema.NullOr(Schema.Number),
});
export type UsageValuationWindow = typeof UsageValuationWindow.Type;

export const UsageValuationSecondaryPoolWindow = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  usedPercent: Schema.Number,
  remainingPercent: Schema.Number,
  resetsAt: Schema.NullOr(IsoDateTime),
});
export type UsageValuationSecondaryPoolWindow = typeof UsageValuationSecondaryPoolWindow.Type;

export const UsageValuationSecondaryPool = Schema.Struct({
  poolName: TrimmedNonEmptyString,
  windows: Schema.Array(UsageValuationSecondaryPoolWindow),
});
export type UsageValuationSecondaryPool = typeof UsageValuationSecondaryPool.Type;

export const AgentUsageValuationRealtimeSummary = Schema.Struct({
  windowDays: NonNegativeInt,
  totals: UsageTokenTotals,
  totalTokens: NonNegativeInt,
  subscriptionApiCostUsd: Schema.Number,
  byokApiCostUsd: Schema.Number,
  totalApiCostUsd: Schema.Number,
  unpricedTokens: NonNegativeInt,
  models: Schema.Array(UsageValuationModelBreakdown),
});
export type AgentUsageValuationRealtimeSummary = typeof AgentUsageValuationRealtimeSummary.Type;

export const AgentUsageValuation = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  provider: UsageProviderKind,
  displayName: TrimmedNonEmptyString,
  planLabel: Schema.NullOr(Schema.String),
  subscriptionMonthlyUsd: Schema.Number,
  subscriptionPriceSource: UsageSubscriptionPriceSource,
  limitsCheckedAt: Schema.NullOr(IsoDateTime),
  limitsUnavailableReason: Schema.NullOr(Schema.String),
  realtimeSummary: AgentUsageValuationRealtimeSummary,
  windows: Schema.Array(UsageValuationWindow),
  secondaryPools: Schema.Array(UsageValuationSecondaryPool),
});
export type AgentUsageValuation = typeof AgentUsageValuation.Type;

export const UsageValuationInput = Schema.Struct({
  refreshLimits: Schema.optional(Schema.Boolean),
});
export type UsageValuationInput = typeof UsageValuationInput.Type;

export const UsageValuationReport = Schema.Struct({
  generatedAt: IsoDateTime,
  pricing: UsagePricing,
  agents: Schema.Array(AgentUsageValuation),
});
export type UsageValuationReport = typeof UsageValuationReport.Type;
