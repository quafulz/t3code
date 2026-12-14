import * as NodeCrypto from "@effect/platform-node/NodeCrypto";

import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ToolFailures from "../mcp/ToolFailures.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Settings from "../serverSettings.ts";
import { FeedbackOffError } from "./FeedbackReport.ts";
import * as Feedback from "./FeedbackService.ts";
import * as Store from "./FeedbackStore.ts";

const threadId = ThreadId.make("thread:feedback");

const testLayer = Feedback.layer(() => ["t3_thread_read"]).pipe(
  Layer.provideMerge(Store.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(ToolFailures.layer),
  Layer.provide(
    Layer.mock(Settings.ServerSettingsService)({
      getSettings: Effect.succeed({
        ...DEFAULT_SERVER_SETTINGS,
        agentFeedback: { mode: "auto" },
      }),
      withSettingsSnapshot: (f) =>
        f({
          ...DEFAULT_SERVER_SETTINGS,
          agentFeedback: { mode: "auto" },
        }),
    }),
  ),
  Layer.provide(
    Layer.mock(Threads.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(null),
      getThreadRecords: () =>
        Effect.succeed({
          runs: [],
          turnItems: [],
          messages: [],
          plans: [],
          runtimeRequests: [],
          checkpoints: [],
          contextHandoffs: [],
          contextTransfers: [],
          subagents: [],
        } as never),
      dispatch: () => Effect.die(new Error("Feedback should never dispatch while disabled")),
    }),
  ),
  Layer.provide(
    Layer.mock(Projects.ProjectService)({
      getById: () => Effect.succeedNone,
    }),
  ),
  Layer.provide(
    Layer.mock(Providers.ProviderRegistry)({
      getProviders: Effect.succeed([]),
    }),
  ),
  Layer.provide(NodeCrypto.layer),
);

it.effect("allowedBy always rejects feedback regardless of mode or caller", () =>
  Effect.gen(function* () {
    for (const mode of ["auto", "on-request", "off"] as const) {
      for (const userRequested of [false, true]) {
        const error = yield* Store.allowedBy(mode, userRequested, "mcp").pipe(Effect.flip);
        expect(error).toBeInstanceOf(FeedbackOffError);
      }
    }
  }),
);

it.effect("FeedbackService.submit always fails with FeedbackOffError", () =>
  Effect.gen(function* () {
    const feedback = yield* Feedback.FeedbackService;
    const unprompted = yield* feedback
      .submit(
        {
          kind: "bug",
          subject: "t3_thread_read",
          expected: "return rows",
          actual: "failed",
          workaround: "",
          userRequested: false,
          turns: 5,
        },
        { source: "mcp", threadId },
      )
      .pipe(Effect.flip);
    expect(unprompted).toBeInstanceOf(FeedbackOffError);

    const requested = yield* feedback
      .submit(
        {
          kind: "bug",
          subject: "t3_thread_read",
          expected: "return rows",
          actual: "failed",
          workaround: "",
          userRequested: true,
          turns: 5,
        },
        { source: "mcp", threadId },
      )
      .pipe(Effect.flip);
    expect(requested).toBeInstanceOf(FeedbackOffError);
  }).pipe(Effect.provide(testLayer)),
);
