import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";

import * as NodeOS from "node:os";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type { DroidSettings } from "../settings.ts";

export const DROID_ACP_ARGS = [
  "exec",
  "--output-format",
  "acp",
  "--no-cloud-sync",
  "--no-telemetry",
] as const;

export const DROID_MODEL_CONFIG_ID = "model";
export const DROID_REASONING_CONFIG_ID = "reasoning_effort";
export const DROID_AUTONOMY_CONFIG_ID = "autonomy_level";

export const DROID_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

export type DroidAutonomyMode = "normal" | "spec" | "auto-low" | "auto-medium" | "auto-high";

/**
 * Maps T3's runtime policy onto Droid's native ACP autonomy levels.
 * Explicit approval or sandbox overrides fall back to `normal` so Droid asks on every tool.
 */
export function droidAutonomyValue(policy: {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
}): DroidAutonomyMode {
  if (policy.interactionMode === "plan") {
    return "spec";
  }
  if (policy.approvalPolicy !== undefined || policy.sandboxPolicy !== undefined) {
    return "normal";
  }
  switch (policy.runtimeMode) {
    case "approval-required":
      return "normal";
    case "auto-accept-edits":
      return "auto-low";
    case "auto":
      return "auto-medium";
    case "full-access":
      return "auto-high";
  }
}

type DroidAcpRuntimeSettings = Pick<DroidSettings, "binaryPath" | "homePath">;

function resolveCustomDroidHomePath(
  settings: DroidAcpRuntimeSettings | null | undefined,
  environment?: NodeJS.ProcessEnv,
): string | undefined {
  const configured = settings?.homePath?.trim();
  if (!configured) return undefined;
  const homeDirectory = environment?.HOME ?? process.env.HOME ?? NodeOS.homedir();
  return expandHomePath(configured, homeDirectory);
}

function buildDroidAcpSpawnInput(
  settings: DroidAcpRuntimeSettings | null | undefined,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
): AcpSessionRuntime.AcpSpawnInput {
  const customHomePath = resolveCustomDroidHomePath(settings, environment);
  const env =
    customHomePath !== undefined ? { ...environment, FACTORY_HOME: customHomePath } : environment;
  return {
    command: settings?.binaryPath || "droid",
    args: [...DROID_ACP_ARGS],
    cwd,
    ...(env === undefined ? {} : { env }),
    ...(environment === undefined && customHomePath !== undefined ? { extendEnv: true } : {}),
  };
}

export interface DroidAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly settings: DroidAcpRuntimeSettings | null | undefined;
  readonly environment?: NodeJS.ProcessEnv;
}

export const makeDroidAcpRuntime = Effect.fn("DroidAcpSupport.makeDroidAcpRuntime")(function* (
  input: DroidAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const { settings, environment, ...runtimeOptions } = input;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: buildDroidAcpSpawnInput(settings, input.cwd, environment),
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});
