import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import { ProviderDriverKind, type OrchestrationV2ProviderCapabilities } from "@t3tools/contracts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";

import type { DroidSettings } from "../settings.ts";
import {
  DROID_AUTONOMY_CONFIG_ID,
  DROID_MODEL_CONFIG_ID,
  DROID_REASONING_CONFIG_ID,
  droidAutonomyValue,
  makeDroidAcpRuntime,
} from "./acpSupport.ts";

export const DROID_PROVIDER = ProviderDriverKind.make("droid");
const DROID_DEFAULT_MODEL_SENTINEL = "default";

const DroidProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
  },
  threads: {
    ...AcpProviderCapabilitiesV2.threads,
    canForkThread: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface DroidAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapterV2>[0]["instanceId"];
  readonly settings: DroidSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"];
  readonly makeRuntime?: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly testHooks?: Parameters<typeof makeAcpAdapterV2>[0]["testHooks"];
}

function selectValues(
  option: Extract<EffectAcpSchema.SessionConfigOption, { readonly type: "select" }>,
): ReadonlyArray<string> {
  return option.options.flatMap((entry) =>
    "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
  );
}

const findDroidModelOption = (configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>) =>
  configOptions.find(
    (option) => option.id === DROID_MODEL_CONFIG_ID || option.category === "model",
  );

const findDroidReasoningOption = (
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
) =>
  configOptions.find(
    (option) => option.id === DROID_REASONING_CONFIG_ID || option.category === "thought_level",
  );

const applyDroidModelSelection: NonNullable<AcpAdapterV2Flavor["applyModelSelection"]> = Effect.fn(
  "DroidAdapterV2.applyModelSelection",
)(function* ({ runtime, modelSelection }) {
  const configOptions = yield* runtime.getConfigOptions;
  const modelOption = findDroidModelOption(configOptions);
  const currentModel = modelOption?.type === "select" ? modelOption.currentValue : undefined;
  const selected = modelSelection.model.trim();
  const isSentinel = selected.length === 0 || selected === DROID_DEFAULT_MODEL_SENTINEL;

  let appliedModel = currentModel;
  if (!isSentinel && selected !== currentModel) {
    yield* runtime.setConfigOption(modelOption?.id ?? DROID_MODEL_CONFIG_ID, selected, {
      allowUnlistedValue: true,
    });
    appliedModel = selected;
  }

  const requestedEffort =
    getModelSelectionStringOptionValue(modelSelection, "reasoningEffort") ??
    getModelSelectionStringOptionValue(modelSelection, DROID_REASONING_CONFIG_ID);
  if (requestedEffort !== undefined) {
    const updatedConfigOptions = yield* runtime.getConfigOptions;
    const reasoningOption = findDroidReasoningOption(updatedConfigOptions);
    if (
      reasoningOption?.type === "select" &&
      reasoningOption.currentValue !== requestedEffort &&
      selectValues(reasoningOption).includes(requestedEffort)
    ) {
      yield* runtime.setConfigOption(reasoningOption.id, requestedEffort).pipe(
        Effect.catchTags({
          AcpRequestError: (error) =>
            Effect.logWarning("Factory Droid rejected the reasoning effort", {
              value: requestedEffort,
              code: error.code,
            }),
        }),
      );
    }
  }

  return appliedModel;
});

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const USAGE_LIMIT_PATTERN =
  /\b(?:rate.?limit|quota|usage.?limit|too many requests|429|limit reached|exceeded.*limit)\b/i;

function droidPromptFailure(cause: unknown) {
  const message = isAcpRequestError(cause) ? cause.errorMessage : undefined;
  const isUsageLimit = message !== undefined && USAGE_LIMIT_PATTERN.test(message);
  return makeProviderFailure({
    cause,
    ...(isAcpRequestError(cause) ? { message: cause.errorMessage, code: String(cause.code) } : {}),
    class: isUsageLimit ? "usage_limit" : "provider_error",
  });
}

function makeDroidAcpAdapterFlavor(options: DroidAdapterV2Options): AcpAdapterV2Flavor {
  const makeRuntime =
    options.makeRuntime ??
    ((input: AcpAdapterV2RuntimeInput) => {
      const { runtimePolicy: _runtimePolicy, processEnvironment, ...runtimeInput } = input;
      return makeDroidAcpRuntime({
        ...runtimeInput,
        settings: options.settings,
        environment: { ...options.environment, ...processEnvironment },
      });
    });

  return {
    driver: DROID_PROVIDER,
    capabilities: DroidProviderCapabilitiesV2,
    makeRuntime,
    promptFailure: droidPromptFailure,
    applyModelSelection: applyDroidModelSelection,
    ownedModelOptionIds: ["reasoningEffort", DROID_REASONING_CONFIG_ID],
    sessionConfigForPolicy: (policy) => [
      { id: DROID_AUTONOMY_CONFIG_ID, value: droidAutonomyValue(policy) },
    ],
    sessionModeForPolicy: (policy) => droidAutonomyValue(policy),
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
}

export const makeDroidAdapterV2 = Effect.fn("makeDroidAdapterV2")(function* (
  options: DroidAdapterV2Options,
) {
  return yield* makeAcpAdapterV2({
    instanceId: options.instanceId,
    flavor: makeDroidAcpAdapterFlavor(options),
    selfInvocation: options.selfInvocation,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

export type DroidAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | Path.Path
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const makeDroidAdapterV2Driver = (): ProviderAdapterDriver<
  DroidSettings,
  DroidAdapterV2DriverEnv
> => ({
  create: Effect.fn("DroidAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<DroidSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const selfInvocation = yield* resolveSelfInvocation();
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeDroidAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        selfInvocation,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: DROID_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: DROID_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create Factory Droid ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
});
