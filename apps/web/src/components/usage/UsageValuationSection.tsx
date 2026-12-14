import { useAtomValue } from "@effect/atom-react";
import {
  AuthDiagnosticsReadScope,
  AuthSettingsWriteScope,
  type AgentUsageValuation,
  type EnvironmentId,
  type ServerProviderUsageWindow,
  type UsageProviderKind,
  type UsageValuationBasis,
  type UsageValuationModelBreakdown,
  type UsageValuationReport,
  type UsageValuationSecondaryPool,
  type UsageValuationWindow,
  type UsageValuationWindowKind,
} from "@t3tools/contracts";
import { resolveUsageAccess } from "@t3tools/client-runtime/state/usage-access";
import { formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { formatDuration, formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, part, plural, T, useGT, useLocale, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowRightIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  InfoIcon,
  PencilIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useState } from "react";

import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession, readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import { PROVIDER_PRESENTATION } from "./usageProviders";

const INITIAL_VISIBLE_MODELS = 6;
const EMPTY_VALUATION_INPUT = {} as const;

export interface EnvironmentValuationState {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isConnected: boolean;
  readonly canReadDiagnostics: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly report: UsageValuationReport | null;
}

interface AgentWithEnvironment {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly agent: AgentUsageValuation;
}

const usageValuationsAtom = Atom.make((get): readonly EnvironmentValuationState[] => {
  const presentations = get(environmentPresentations.presentationsAtom);
  const states: EnvironmentValuationState[] = [];

  for (const [environmentId, presentation] of presentations) {
    const isConnected = presentation.connection.phase === "connected";
    const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
    const access = resolveUsageAccess(
      {
        connectionPhase: presentation.connection.phase,
        session: AsyncResult.getOrElse(sessionResult, () => null),
        hasSessionError: sessionResult._tag === "Failure",
      },
      m,
    );
    if (!access.canReadDiagnostics) {
      states.push({
        environmentId,
        label: presentation.entry.target.label,
        isConnected,
        canReadDiagnostics: false,
        isPending: access.isPending,
        error: access.error,
        report: null,
      });
      continue;
    }

    const result = get(
      serverEnvironment.usageValuation({
        environmentId,
        input: EMPTY_VALUATION_INPUT,
      }),
    );
    const report = AsyncResult.getOrElse(result, () => null);
    states.push({
      environmentId,
      label: presentation.entry.target.label,
      isConnected,
      canReadDiagnostics: true,
      isPending: result.waiting,
      error:
        result._tag === "Failure"
          ? m(msg("Could not load agent valuation for this environment."))
          : null,
      report,
    });
  }

  return states;
}).pipe(Atom.withLabel("web-usage:valuations"));

export function selectValuationStates(
  states: readonly EnvironmentValuationState[],
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
): readonly EnvironmentValuationState[] {
  return selectedEnvironmentIds === null
    ? states
    : states.filter((entry) => selectedEnvironmentIds.has(entry.environmentId));
}

export function collectVisibleAgents(
  states: readonly EnvironmentValuationState[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): readonly AgentWithEnvironment[] {
  const items: AgentWithEnvironment[] = [];
  for (const entry of states) {
    if (!entry.report) continue;
    for (const agent of entry.report.agents) {
      if (hiddenProviders.has(agent.provider)) continue;
      items.push({
        environmentId: entry.environmentId,
        environmentLabel: entry.label,
        agent,
      });
    }
  }
  return items;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function formatWholePercent(value: number): number {
  return Math.round(clampPercent(value));
}

export function formatMultiplier(value: number, locale?: string): string {
  const intlLocale = locale === undefined || locale === "en" ? "en-US" : locale;
  const digits = value >= 100 ? 0 : 1;
  return new Intl.NumberFormat(intlLocale, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
}

export function toLimitWindow(input: {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly usedPercent: number | null;
  readonly resetsAt: string | null;
  readonly windowDurationMins?: number;
}): ServerProviderUsageWindow {
  return {
    id: input.id,
    kind: input.kind,
    label: input.label,
    usedPercent: clampPercent(input.usedPercent ?? 0),
    ...(input.resetsAt !== null ? { resetsAt: input.resetsAt } : {}),
    ...(input.windowDurationMins !== undefined
      ? { windowDurationMins: input.windowDurationMins }
      : {}),
  };
}

export function basisBadgeProps(basis: UsageValuationBasis): {
  readonly label: string;
  readonly variant: "info" | "secondary" | "warning";
} | null {
  switch (basis) {
    case "window_full":
      return null;
    case "snapshot_delta":
      return {
        label: msg("Snapshot delta"),
        variant: "info",
      };
    case "extrapolated_from_weekly":
      return {
        label: msg("Est. from weekly"),
        variant: "secondary",
      };
    case "insufficient_data":
      return {
        label: msg("Low data"),
        variant: "warning",
      };
  }
}

function windowHeading(kind: UsageValuationWindowKind, gt: ReturnType<typeof useGT>): string {
  switch (kind) {
    case "session":
      return gt`5h window`;
    case "weekly":
      return gt`Weekly (7d)`;
    case "monthly":
      return gt`Monthly (30d)`;
  }
}

function formatCheckedAge(
  iso: string | null,
  now: number,
  gt: ReturnType<typeof useGT>,
  resolve: ReturnType<typeof useMessages>,
): string | null {
  if (!iso) return null;
  const checkedMs = Date.parse(iso);
  if (Number.isNaN(checkedMs)) return null;
  const elapsed = Math.max(0, now - checkedMs);
  if (elapsed < 60_000) return gt`Checked just now`;
  return gt`Checked ${{ ago: formatDuration(elapsed, resolve) }} ago`;
}

export function parseMonthlyPriceInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.round(parsed * 100) / 100;
}

function SubscriptionPriceEditor({
  environmentId,
  agent,
}: {
  readonly environmentId: EnvironmentId;
  readonly agent: AgentUsageValuation;
}) {
  const gt = useGT();
  const locale = useLocale();
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });

  const [open, setOpen] = useState(false);
  const [priceDraft, setPriceDraft] = useState(String(agent.subscriptionMonthlyUsd));
  const [labelDraft, setLabelDraft] = useState(agent.planLabel ?? "");
  const [saving, setSaving] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      setPriceDraft(String(agent.subscriptionMonthlyUsd));
      setLabelDraft(agent.planLabel ?? "");
      setErrorText(null);
    }
    setOpen(nextOpen);
  };

  const handleSave = async () => {
    if (!readEnvironmentScope(environmentId, AuthSettingsWriteScope)) {
      setErrorText(gt`Read-only access for this environment.`);
      return;
    }
    const parsedPrice = parseMonthlyPriceInput(priceDraft);
    if (parsedPrice === null) {
      setErrorText(gt`Enter a monthly price greater than $0.`);
      return;
    }
    const trimmedLabel = labelDraft.trim();
    setSaving(true);
    setErrorText(null);
    const result = await updateSettings({
      environmentId,
      input: {
        patch: {
          usageSubscriptionPlans: {
            [agent.instanceId]: {
              monthlyPriceUsd: parsedPrice,
              ...(trimmedLabel ? { label: trimmedLabel } : {}),
            },
          },
        },
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      appAtomRegistry.refresh(
        serverEnvironment.usageValuation({ environmentId, input: EMPTY_VALUATION_INPUT }),
      );
      setOpen(false);
      return;
    }
    setErrorText(gt`Could not save subscription price. Try again.`);
  };

  const handleReset = async () => {
    if (!readEnvironmentScope(environmentId, AuthSettingsWriteScope)) {
      setErrorText(gt`Read-only access for this environment.`);
      return;
    }
    setSaving(true);
    setErrorText(null);
    const result = await updateSettings({
      environmentId,
      input: {
        patch: {
          usageSubscriptionPlans: {
            [agent.instanceId]: null,
          },
        },
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      appAtomRegistry.refresh(
        serverEnvironment.usageValuation({ environmentId, input: EMPTY_VALUATION_INPUT }),
      );
      setOpen(false);
      return;
    }
    setErrorText(gt`Could not reset subscription price. Try again.`);
  };

  const sourceText =
    agent.subscriptionPriceSource === "custom"
      ? gt({ context: "subscription price source, set by user" })`Custom`
      : agent.subscriptionPriceSource === "inferred"
        ? gt({ context: "subscription price source, automatically inferred" })`Auto`
        : gt({ context: "subscription price source, fallback default" })`Default`;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant="outline"
            aria-label={gt`Edit monthly subscription for ${{ agent: agent.displayName }}`}
          />
        }
      >
        <span className="tabular-nums">
          {gt`${{ price: formatUsd(agent.subscriptionMonthlyUsd, locale) }}/mo`}
        </span>
        <span className="text-muted-foreground">· {sourceText}</span>
        <PencilIcon className="size-3" aria-hidden />
      </PopoverTrigger>
      <PopoverPopup align="end" side="bottom" width="sm" padding="compact">
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSave();
          }}
        >
          <div className="flex flex-col gap-0.5">
            <span className="text-xs font-medium text-foreground">
              <T>
                Subscription plan (<Var>{agent.displayName}</Var>)
              </T>
            </span>
            <span className="text-xs text-muted-foreground">
              <T>Used to prorate 5h, weekly, and monthly API multipliers.</T>
            </span>
          </div>

          <div className="flex flex-col gap-1">
            <label
              htmlFor={`sub-price-${environmentId}-${agent.instanceId}`}
              className="text-xs text-muted-foreground"
            >
              <T>Monthly price (USD)</T>
            </label>
            <Input
              id={`sub-price-${environmentId}-${agent.instanceId}`}
              size="compact"
              font="mono"
              type="number"
              inputMode="decimal"
              min="0.01"
              step="any"
              value={priceDraft}
              disabled={saving || !canWriteSettings}
              onValueChange={(value) => {
                setPriceDraft(value);
                if (errorText) setErrorText(null);
              }}
            />
          </div>

          <div className="flex flex-col gap-1">
            <label
              htmlFor={`sub-label-${environmentId}-${agent.instanceId}`}
              className="text-xs text-muted-foreground"
            >
              <T>Plan label (optional)</T>
            </label>
            <Input
              id={`sub-label-${environmentId}-${agent.instanceId}`}
              size="compact"
              type="text"
              placeholder={gt`e.g. Pro+, ChatGPT Plus`}
              value={labelDraft}
              disabled={saving || !canWriteSettings}
              onValueChange={setLabelDraft}
            />
          </div>

          {!canWriteSettings ? (
            <p className="text-xs text-muted-foreground">
              <T>Read-only session: settings cannot be changed here.</T>
            </p>
          ) : null}

          {errorText ? <p className="text-xs text-destructive-foreground">{errorText}</p> : null}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            {agent.subscriptionPriceSource === "custom" ? (
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={saving || !canWriteSettings}
                onClick={() => void handleReset()}
              >
                <RotateCcwIcon className="size-3" aria-hidden />
                <T>Reset to auto</T>
              </Button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-1.5">
              <Button size="xs" variant="ghost" disabled={saving} onClick={() => setOpen(false)}>
                <T>Cancel</T>
              </Button>
              <Button size="xs" type="submit" disabled={saving || !canWriteSettings}>
                {saving ? gt`Saving…` : gt`Save`}
              </Button>
            </div>
          </div>
        </form>
      </PopoverPopup>
    </Popover>
  );
}

function WindowValuationCard({
  window,
  color,
  now,
}: {
  readonly window: UsageValuationWindow;
  readonly color: string;
  readonly now: number;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);

  const title = windowHeading(window.kind, gt);
  const basis = basisBadgeProps(window.basis);
  const remaining =
    window.remainingPercent === null ? null : formatWholePercent(window.remainingPercent);
  const used = window.usedPercent === null ? null : formatWholePercent(window.usedPercent);
  const barPercent = remaining === null || used === null ? null : showUsed ? used : remaining;
  const limitWindow = toLimitWindow({
    id: window.windowId,
    kind: window.kind,
    label: window.label,
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt,
    windowDurationMins: window.windowDurationMins,
  });
  const resetsIn = window.resetsAt ? formatResetsIn(limitWindow, now, m) : null;
  const resetsAt = window.resetsAt
    ? formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)
    : null;

  const hasTooltipDetails =
    Boolean(window.note) ||
    window.snapshotDeltaUsedPercent !== null ||
    window.snapshotDeltaApiUsd !== null;

  const basisTooltip = basis ? (
    <div className="flex max-w-64 flex-col gap-1 text-xs">
      <span className="font-medium text-foreground">{m(basis.label)}</span>
      {window.note ? <span className="text-muted-foreground">{window.note}</span> : null}
      {window.snapshotDeltaUsedPercent !== null && window.snapshotDeltaApiUsd !== null ? (
        <span className="text-muted-foreground tabular-nums">
          {gt`Observed delta: +${{ percent: formatWholePercent(window.snapshotDeltaUsedPercent) }}% used for ${{ cost: formatUsd(window.snapshotDeltaApiUsd, locale) }} API spend`}
        </span>
      ) : null}
    </div>
  ) : null;

  const multiplierText =
    window.apiMultiplier !== null
      ? gt`${{ multiplier: formatMultiplier(window.apiMultiplier, locale) }}× API`
      : "-";

  const multiplierTone =
    window.apiMultiplier === null
      ? "text-muted-foreground"
      : window.apiMultiplier >= 1
        ? "text-success-foreground"
        : "text-warning-foreground";

  const proratedText =
    window.kind === "monthly"
      ? gt`vs ${{ price: formatUsd(window.proratedSubscriptionUsd, locale) }}/mo`
      : gt`vs ${{ price: formatUsd(window.proratedSubscriptionUsd, locale) }} prorated`;

  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-border/60 bg-background/70 p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-xs font-medium text-foreground">{title}</span>
          {resetsIn ? (
            resetsAt ? (
              <SharedTooltipTrigger
                render={
                  <span
                    tabIndex={0}
                    className="truncate rounded-sm text-2xs text-muted-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                }
                label={gt`Resets ${{ resetsAt }}`}
              >
                {resetsIn}
              </SharedTooltipTrigger>
            ) : (
              <span className="truncate text-2xs text-muted-foreground tabular-nums">
                {resetsIn}
              </span>
            )
          ) : (
            <span className="text-2xs text-muted-foreground">
              {window.basis === "extrapolated_from_weekly"
                ? gt`Derived from 7d limit`
                : gt`No reset time`}
            </span>
          )}
        </div>
        {basis ? (
          hasTooltipDetails ? (
            <SharedTooltipTrigger
              render={
                <span
                  tabIndex={0}
                  className="inline-flex shrink-0 cursor-default rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
              label={basisTooltip}
            >
              <Badge size="sm" variant={basis.variant}>
                {m(basis.label)}
                <InfoIcon className="size-2.5" aria-hidden />
              </Badge>
            </SharedTooltipTrigger>
          ) : (
            <Badge size="sm" variant={basis.variant}>
              {m(basis.label)}
            </Badge>
          )
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5">
        {remaining !== null && used !== null && barPercent !== null ? (
          <>
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-xl font-semibold tracking-tight text-foreground tabular-nums">
                {showUsed ? gt`${{ used }}% used` : gt`${{ remaining }}% left`}
              </span>
              <span className="text-xs text-muted-foreground tabular-nums">
                {showUsed ? gt`${{ remaining }}% left` : gt`${{ used }}% used`}
              </span>
            </div>
            <div
              role="progressbar"
              aria-label={gt`${{ window: title }} remaining quota`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={remaining}
              className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
            >
              <div
                className="h-full rounded-full"
                style={{ width: `${barPercent}%`, backgroundColor: color }}
              />
            </div>
          </>
        ) : (
          <>
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-xl font-semibold tracking-tight text-muted-foreground tabular-nums">
                -
              </span>
              <span className="text-xs text-muted-foreground">
                <T>No native limit</T>
              </span>
            </div>
            <div className="h-1.5 w-full rounded-full bg-muted/60" aria-hidden />
          </>
        )}
      </div>

      <div className="flex flex-col gap-1 border-t border-border/50 pt-2.5">
        <div className="grid grid-cols-2 items-baseline gap-2">
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="text-2xs text-muted-foreground">
              <T>Full window value</T>
            </span>
            <span className="truncate text-base font-semibold text-foreground tabular-nums">
              {window.fullWindowValueUsd !== null
                ? formatUsd(window.fullWindowValueUsd, locale)
                : "-"}
            </span>
          </div>
          <div className="flex min-w-0 flex-col items-end gap-0.5 text-right">
            <span className="text-2xs text-muted-foreground">
              <T>API multiplier</T>
            </span>
            <span className={cn("truncate text-base font-semibold tabular-nums", multiplierTone)}>
              {multiplierText}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-2xs text-muted-foreground tabular-nums">
          <span>
            {window.windowTotalTokens > 0
              ? gt`Spend: ${{ cost: formatUsd(window.windowApiSpendUsd, locale) }} · ${{ tokens: formatTokens(window.windowTotalTokens, locale) }}`
              : gt`No tracked spend yet`}
          </span>
          <span>{proratedText}</span>
        </div>
      </div>
    </div>
  );
}

function SecondaryPoolsBar({
  pools,
  color,
  now,
}: {
  readonly pools: readonly UsageValuationSecondaryPool[];
  readonly color: string;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  if (pools.length === 0) return null;

  return (
    <div className="flex flex-col gap-2">
      {pools.map((pool) => (
        <div
          key={pool.poolName}
          className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-border/50 bg-muted/30 px-3 py-2 text-xs"
        >
          <span className="font-medium text-foreground">{pool.poolName}</span>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            {pool.windows.map((poolWindow) => {
              const remaining = formatWholePercent(poolWindow.remainingPercent);
              const resetsIn = poolWindow.resetsAt
                ? formatResetsIn(
                    toLimitWindow({
                      id: poolWindow.id,
                      kind: "other",
                      label: poolWindow.label,
                      usedPercent: poolWindow.usedPercent,
                      resetsAt: poolWindow.resetsAt,
                    }),
                    now,
                    m,
                    "in",
                  )
                : null;
              return (
                <div
                  key={poolWindow.id}
                  className="inline-flex items-center gap-2 text-muted-foreground tabular-nums"
                >
                  <span>{poolWindow.label}</span>
                  <div className="h-1.5 w-10 overflow-hidden rounded-full bg-muted" aria-hidden>
                    <div
                      className="h-full rounded-full"
                      style={{ width: `${remaining}%`, backgroundColor: color }}
                    />
                  </div>
                  <span className="font-medium text-foreground">{gt`${{ remaining }}% left`}</span>
                  {resetsIn ? <span className="text-2xs">· {resetsIn}</span> : null}
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function ModelBreakdownTable({
  models,
  windowDays,
  totalTokens,
  subscriptionApiCostUsd,
  byokApiCostUsd,
  unpricedTokens,
  onOpenPriceOverride,
}: {
  readonly models: readonly UsageValuationModelBreakdown[];
  readonly windowDays: number;
  readonly totalTokens: number;
  readonly subscriptionApiCostUsd: number;
  readonly byokApiCostUsd: number;
  readonly unpricedTokens: number;
  readonly onOpenPriceOverride?: ((model: string) => void) | undefined;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [expanded, setExpanded] = useState(false);

  const visibleModels = expanded ? models : models.slice(0, INITIAL_VISIBLE_MODELS);
  const hasMore = models.length > INITIAL_VISIBLE_MODELS;
  const hasByok = byokApiCostUsd > 0 || models.some((model) => model.isByok);

  return (
    <div className="flex flex-col gap-2.5 border-t border-border/50 pt-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h4 className="text-xs font-medium text-foreground">
            {gt`Model breakdown (${{ days: windowDays }}d)`}
          </h4>
          <span className="text-xs text-muted-foreground tabular-nums">
            {gt`${{ tokens: formatTokens(totalTokens, locale) }} tokens · ${{ cost: formatUsd(subscriptionApiCostUsd, locale) }} plan API`}
            {hasByok ? gt` · ${{ byok: formatUsd(byokApiCostUsd, locale) }} BYOK` : ""}
          </span>
          {unpricedTokens > 0 ? (
            <Badge size="sm" variant="warning">
              {gt`${{ tokens: formatTokens(unpricedTokens, locale) }} unpriced`}
            </Badge>
          ) : null}
        </div>
        {hasMore ? (
          <Button
            size="xs"
            variant="ghost-muted"
            onClick={() => setExpanded((previous) => !previous)}
          >
            {expanded ? (
              <>
                <ChevronUpIcon className="size-3.5" aria-hidden />
                <T>Show fewer</T>
              </>
            ) : (
              <>
                <ChevronDownIcon className="size-3.5" aria-hidden />
                {gt`Show all ${{ count: models.length }} models`}
              </>
            )}
          </Button>
        ) : null}
      </div>

      {models.length === 0 ? (
        <p className="py-2 text-xs text-muted-foreground">
          <T>No model usage recorded in this window.</T>
        </p>
      ) : (
        <div
          className="overflow-x-auto rounded-lg border border-border/50 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          role="region"
          aria-label={gt`Model token breakdown`}
          tabIndex={0}
        >
          <table className="w-full min-w-132 text-xs">
            <thead>
              <tr className="border-b border-border/60 bg-muted/25 text-right text-2xs text-muted-foreground">
                <th className="py-2 pr-3 pl-3 text-left font-medium">
                  <T>Model</T>
                </th>
                <th className="px-3 py-2 font-medium">
                  <T>Input</T>
                </th>
                <th className="px-3 py-2 font-medium">
                  <T context="output tokens">Output</T>
                </th>
                <th className="px-3 py-2 font-medium">
                  <T>Total</T>
                </th>
                <th className="py-2 pr-3 pl-3 font-medium">
                  <T>API value</T>
                </th>
              </tr>
            </thead>
            <tbody>
              {visibleModels.map((entry) => {
                const totalInput =
                  entry.totals.uncachedInputTokens +
                  entry.totals.cachedInputTokens +
                  entry.totals.cacheCreationTokens;
                const isUnpriced = entry.costSource === "unpriced";
                const inputTooltip = (
                  <div className="flex flex-col gap-0.5 text-xs tabular-nums">
                    <span>
                      {gt`Uncached input: ${{ count: formatTokens(entry.totals.uncachedInputTokens, locale) }}`}
                    </span>
                    <span>
                      {gt`Cache read: ${{ count: formatTokens(entry.totals.cachedInputTokens, locale) }}`}
                    </span>
                    {entry.totals.cacheCreationTokens > 0 ? (
                      <span>
                        {gt`Cache write: ${{ count: formatTokens(entry.totals.cacheCreationTokens, locale) }}`}
                      </span>
                    ) : null}
                  </div>
                );
                return (
                  <tr
                    key={`${entry.model}:${entry.isByok ? "byok" : "sub"}`}
                    className="border-b border-border/40 text-right whitespace-nowrap text-muted-foreground tabular-nums last:border-b-0 hover:bg-muted/30"
                  >
                    <td className="max-w-64 py-2 pr-3 pl-3 text-left">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <SharedTooltipTrigger
                          render={
                            <span
                              tabIndex={0}
                              className="min-w-0 truncate rounded-sm font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            />
                          }
                          label={entry.model}
                        >
                          {entry.model}
                        </SharedTooltipTrigger>
                        {entry.isByok ? (
                          <Badge size="sm" variant="outline">
                            <T context="bring your own API key model badge">BYOK</T>
                          </Badge>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-3 py-2">
                      <SharedTooltipTrigger
                        render={
                          <span
                            tabIndex={0}
                            className="cursor-default border-b border-dotted border-border/70 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          />
                        }
                        label={inputTooltip}
                      >
                        {formatTokens(totalInput, locale)}
                      </SharedTooltipTrigger>
                    </td>
                    <td className="px-3 py-2">
                      <span>{formatTokens(entry.totals.outputTokens, locale)}</span>
                      {entry.totals.reasoningTokens > 0 ? (
                        <span className="ms-1 text-2xs text-muted-foreground/80">
                          {gt`(${{ count: formatTokens(entry.totals.reasoningTokens, locale) }} think)`}
                        </span>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 text-foreground">
                      {formatTokens(entry.totalTokens, locale)}
                    </td>
                    <td className="py-2 pr-3 pl-3">
                      {isUnpriced ? (
                        <span className="inline-flex items-center justify-end gap-2">
                          <span className="text-muted-foreground">
                            <T>Unpriced</T>
                          </span>
                          {onOpenPriceOverride ? (
                            <InlineButton
                              tone="default"
                              onClick={() => onOpenPriceOverride(entry.model)}
                            >
                              <T>Set price</T>
                            </InlineButton>
                          ) : null}
                        </span>
                      ) : (
                        <span className="font-medium text-foreground">
                          {formatUsd(entry.apiCostUsd, locale)}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function AgentValuationCard({
  item,
  showEnvironmentLabel,
  now,
  onOpenPriceOverride,
}: {
  readonly item: AgentWithEnvironment;
  readonly showEnvironmentLabel: boolean;
  readonly now: number;
  readonly onOpenPriceOverride?: ((model: string) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const [refreshing, setRefreshing] = useState(false);
  const getUsageValuation = useAtomCommand(serverEnvironment.getUsageValuation, {
    reportFailure: false,
  });

  const { agent, environmentId, environmentLabel } = item;
  const presentation = PROVIDER_PRESENTATION[agent.provider];
  const color = presentation.color;
  const checkedAge = formatCheckedAge(agent.limitsCheckedAt, now, gt, m);

  const handleRefreshCard = async () => {
    if (refreshing) return;
    setRefreshing(true);
    await getUsageValuation({
      environmentId,
      input: { refreshLimits: true },
    });
    appAtomRegistry.refresh(
      serverEnvironment.usageValuation({ environmentId, input: EMPTY_VALUATION_INPUT }),
    );
    setRefreshing(false);
  };

  return (
    <article className="flex min-w-0 flex-col gap-4 rounded-xl border border-border/70 bg-card/50 p-4 sm:p-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background">
            <ProviderInstanceIcon
              driverKind={agent.driver}
              displayName={agent.displayName}
              indicatorBackground="var(--background)"
              className="size-5"
              iconClassName="size-4 text-foreground/90"
            />
          </div>
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-full"
                style={{ backgroundColor: color }}
              />
              <h3 className="truncate text-sm font-semibold text-foreground">
                {agent.displayName}
              </h3>
              {agent.planLabel ? (
                <Badge size="sm" variant="secondary">
                  {agent.planLabel}
                </Badge>
              ) : null}
              {showEnvironmentLabel ? (
                <Badge size="sm" variant="outline">
                  {environmentLabel}
                </Badge>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              {checkedAge ? <span>{checkedAge}</span> : <span>{gt`Limits not yet checked`}</span>}
              {agent.limitsUnavailableReason ? (
                <span className="inline-flex items-center gap-1 text-warning-foreground">
                  <AlertTriangleIcon className="size-3 shrink-0" aria-hidden />
                  <span>{agent.limitsUnavailableReason}</span>
                </span>
              ) : null}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <SubscriptionPriceEditor environmentId={environmentId} agent={agent} />
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Refresh ${{ agent: agent.displayName }} valuation`}
            aria-busy={refreshing}
            disabled={refreshing}
            onClick={() => void handleRefreshCard()}
          >
            <RefreshIcon size="xs" refreshing={refreshing} />
          </Button>
        </div>
      </header>

      <div className="flex flex-col gap-2">
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
          {agent.windows.map((window) => (
            <WindowValuationCard
              key={`${window.kind}:${window.windowId}`}
              window={window}
              color={color}
              now={now}
            />
          ))}
        </div>
        <p className="text-2xs text-muted-foreground">
          <T>
            5h, weekly, and monthly are independent quota windows prorated against the monthly plan.
            Their values are not additive, and BYOK custom models are excluded from subscription
            valuation.
          </T>
        </p>
      </div>

      <SecondaryPoolsBar pools={agent.secondaryPools} color={color} now={now} />

      <ModelBreakdownTable
        models={agent.realtimeSummary.models}
        windowDays={agent.realtimeSummary.windowDays}
        totalTokens={agent.realtimeSummary.totalTokens}
        subscriptionApiCostUsd={agent.realtimeSummary.subscriptionApiCostUsd}
        byokApiCostUsd={agent.realtimeSummary.byokApiCostUsd}
        unpricedTokens={agent.realtimeSummary.unpricedTokens}
        onOpenPriceOverride={onOpenPriceOverride}
      />
    </article>
  );
}

function UsageValuationSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      {[0, 1].map((index) => (
        <div
          key={index}
          className="flex flex-col gap-4 rounded-xl border border-border/60 bg-card/40 p-4 sm:p-5"
        >
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <Skeleton shape="card" className="size-9" />
              <div className="flex flex-col gap-1.5">
                <Skeleton className="h-4 w-32" />
                <Skeleton className="h-3 w-24" />
              </div>
            </div>
            <Skeleton shape="card" className="h-6 w-28" />
          </div>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
            {[0, 1, 2].map((cell) => (
              <Skeleton key={cell} shape="card" className="h-36 w-full" />
            ))}
          </div>
          <Skeleton shape="card" className="h-24 w-full" />
        </div>
      ))}
    </div>
  );
}

/**
 * Trigger a fresh valuation + limits probe for all selected connected environments.
 */
export async function refreshUsageValuations(input: {
  readonly environmentIds: readonly EnvironmentId[];
  readonly execute: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly refreshLimits: boolean };
  }) => Promise<unknown>;
}): Promise<void> {
  const targets = input.environmentIds.filter((environmentId) =>
    readEnvironmentScope(environmentId, AuthDiagnosticsReadScope),
  );
  await Promise.all(
    targets.map(async (environmentId) => {
      await input.execute({
        environmentId,
        input: { refreshLimits: true },
      });
      appAtomRegistry.refresh(
        serverEnvironment.usageValuation({ environmentId, input: EMPTY_VALUATION_INPUT }),
      );
    }),
  );
}

export function UsageValuationSection({
  selectedEnvironmentIds,
  hiddenProviders,
  now,
  onOpenPriceOverride,
}: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly now: number;
  readonly onOpenPriceOverride?: ((model: string) => void) | undefined;
}) {
  const gt = useGT();
  const states = useAtomValue(usageValuationsAtom);
  const selected = selectValuationStates(states, selectedEnvironmentIds);
  const visibleAgents = collectVisibleAgents(selected, hiddenProviders);
  const totalReportedAgents = selected.reduce(
    (count, entry) => count + (entry.report?.agents.length ?? 0),
    0,
  );
  const hasAnyReport = selected.some((entry) => entry.report !== null);
  const isInitialLoading = !hasAnyReport && selected.some((entry) => entry.isPending);
  const errors = selected.filter((entry) => entry.error !== null);
  const showEnvironmentLabel = selected.length > 1;
  const pricingUnavailable = selected.some(
    (entry) => entry.report?.pricing.status === "unavailable",
  );

  return (
    <section className="flex flex-col gap-4" aria-label={gt`Agent valuation and limits`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-sm font-medium text-foreground">
            <T>Subscription valuation & real-time usage</T>
          </h2>
          <p className="text-xs text-muted-foreground">
            <T>
              Live quota headroom, per-model token spend, and equivalent API value across 5h,
              weekly, and monthly windows.
            </T>
          </p>
        </div>
        {pricingUnavailable ? (
          <Badge size="sm" variant="warning">
            <T>API pricing catalog unavailable</T>
          </Badge>
        ) : null}
      </div>

      {errors.length > 0 ? (
        <div className="flex flex-col gap-1 text-xs text-warning-foreground">
          {errors.map((entry) => (
            <p key={entry.environmentId}>
              {selected.length > 1
                ? gt`${{ environment: entry.label }}: ${{ error: entry.error }}`
                : entry.error}
            </p>
          ))}
        </div>
      ) : null}

      {isInitialLoading ? (
        <UsageValuationSkeleton />
      ) : visibleAgents.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border/70 px-4 py-6 text-center text-xs text-muted-foreground">
          {totalReportedAgents > 0 ? (
            <T>All agents are hidden by the current provider filter.</T>
          ) : (
            <T>No agent valuation data is available for the selected environments yet.</T>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {visibleAgents.map((item) => (
            <AgentValuationCard
              key={`${item.environmentId}:${item.agent.instanceId}`}
              item={item}
              showEnvironmentLabel={showEnvironmentLabel}
              now={now}
              onOpenPriceOverride={onOpenPriceOverride}
            />
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * Compact glance strip shown in Cost / Tokens overview with a one-click jump to full Limits & Valuation.
 */
export function UsageValuationStrip({
  selectedEnvironmentIds,
  hiddenProviders,
  onOpenLimits,
}: {
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly hiddenProviders: ReadonlySet<UsageProviderKind>;
  readonly onOpenLimits: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const states = useAtomValue(usageValuationsAtom);
  const selected = selectValuationStates(states, selectedEnvironmentIds);
  const visibleAgents = collectVisibleAgents(selected, hiddenProviders);

  if (visibleAgents.length === 0) return null;

  return (
    <section
      aria-label={gt`Subscription valuation summary`}
      className="flex flex-col gap-2.5 rounded-xl border border-border/60 bg-card/40 p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-medium text-foreground">
            <T>Live quota & API multiplier</T>
          </h2>
          <span className="text-2xs text-muted-foreground">
            {gt`${plural(
              { count: visibleAgents.length },
              {
                one: part`${{ count: visibleAgents.length }} agent`,
                other: part`${{ count: visibleAgents.length }} agents`,
              },
            )}`}
          </span>
        </div>
        <Button size="xs" variant="ghost" onClick={onOpenLimits}>
          <T>View full valuation</T>
          <ArrowRightIcon className="size-3" aria-hidden />
        </Button>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {visibleAgents.map(({ environmentId, agent }) => {
          const presentation = PROVIDER_PRESENTATION[agent.provider];
          const sessionWindow = agent.windows.find((w) => w.kind === "session");
          const weeklyWindow = agent.windows.find((w) => w.kind === "weekly");
          const monthlyWindow = agent.windows.find((w) => w.kind === "monthly");
          const headlineWindow =
            (monthlyWindow?.apiMultiplier !== null ? monthlyWindow : undefined) ??
            (weeklyWindow?.apiMultiplier !== null ? weeklyWindow : undefined) ??
            (sessionWindow?.apiMultiplier !== null ? sessionWindow : undefined);
          const headlinePeriod =
            headlineWindow?.kind === "monthly"
              ? gt({ context: "abbreviated month" })`mo`
              : headlineWindow?.kind === "weekly"
                ? gt({ context: "abbreviated week" })`wk`
                : "5h";
          return (
            <div
              key={`${environmentId}:${agent.instanceId}`}
              className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-border/50 bg-background/70 px-3 py-2 text-xs"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: presentation.color }}
                />
                <ProviderInstanceIcon
                  driverKind={agent.driver}
                  displayName={agent.displayName}
                  iconClassName="size-3.5"
                />
                <div className="flex min-w-0 flex-col">
                  <span className="truncate font-medium text-foreground">{agent.displayName}</span>
                  <span className="truncate text-2xs text-muted-foreground tabular-nums">
                    {gt`${{ price: formatUsd(agent.subscriptionMonthlyUsd, locale) }}/mo`}
                    {sessionWindow?.remainingPercent !== null &&
                    sessionWindow?.remainingPercent !== undefined
                      ? gt` · 5h ${{ remaining: formatWholePercent(sessionWindow.remainingPercent) }}%`
                      : ""}
                    {weeklyWindow?.remainingPercent !== null &&
                    weeklyWindow?.remainingPercent !== undefined
                      ? gt` · 7d ${{ remaining: formatWholePercent(weeklyWindow.remainingPercent) }}%`
                      : ""}
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 flex-col items-end text-right tabular-nums">
                <span
                  className={cn(
                    "font-semibold",
                    headlineWindow?.apiMultiplier !== null &&
                      headlineWindow?.apiMultiplier !== undefined &&
                      headlineWindow.apiMultiplier >= 1
                      ? "text-success-foreground"
                      : "text-foreground",
                  )}
                >
                  {headlineWindow?.apiMultiplier !== null &&
                  headlineWindow?.apiMultiplier !== undefined
                    ? gt`${{ multiplier: formatMultiplier(headlineWindow.apiMultiplier, locale) }}× API`
                    : "-"}
                </span>
                <span className="text-2xs text-muted-foreground">
                  {headlineWindow?.fullWindowValueUsd !== null &&
                  headlineWindow?.fullWindowValueUsd !== undefined
                    ? gt`${{ value: formatUsd(headlineWindow.fullWindowValueUsd, locale) }}/${{ period: headlinePeriod }}`
                    : formatTokens(agent.realtimeSummary.totalTokens, locale)}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
