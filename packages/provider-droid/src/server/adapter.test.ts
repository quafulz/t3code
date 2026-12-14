import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import { makeAcpContractDriver } from "@t3tools/provider-acp/testing";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { DroidSettings } from "../settings.ts";
import { DROID_ACP_ARGS, droidAutonomyValue } from "./acpSupport.ts";
import { DROID_PROVIDER, makeDroidAdapterV2 } from "./adapter.ts";

const FIXTURE_SETTINGS = Schema.decodeSync(DroidSettings)({
  enabled: true,
});

describe("Droid ACP support", () => {
  it("maps runtime modes to Factory Droid autonomy levels and passes privacy flags", () => {
    expect(DROID_ACP_ARGS).toEqual([
      "exec",
      "--output-format",
      "acp",
      "--no-cloud-sync",
      "--no-telemetry",
    ]);
    expect(droidAutonomyValue({ runtimeMode: "approval-required" })).toBe("normal");
    expect(droidAutonomyValue({ runtimeMode: "auto-accept-edits" })).toBe("auto-low");
    expect(droidAutonomyValue({ runtimeMode: "auto" })).toBe("auto-medium");
    expect(droidAutonomyValue({ runtimeMode: "full-access" })).toBe("auto-high");
    expect(droidAutonomyValue({ runtimeMode: "full-access", interactionMode: "plan" })).toBe(
      "spec",
    );
    expect(droidAutonomyValue({ runtimeMode: "full-access", approvalPolicy: "on-request" })).toBe(
      "normal",
    );
  });
});

AdapterContract.suite(
  "DroidAdapterV2",
  makeAcpContractDriver({
    driver: DROID_PROVIDER,
    defaultModel: "claude-opus-5-5",
    makeAdapter: ({ attach }) =>
      Effect.gen(function* () {
        const selfInvocation = yield* resolveSelfInvocation();
        return yield* makeDroidAdapterV2({
          instanceId: ProviderInstanceId.make("droid-contract"),
          settings: FIXTURE_SETTINGS,
          environment: {},
          selfInvocation,
          makeRuntime: (input) => Effect.succeed(attach(input)),
        });
      }),
  }),
);
