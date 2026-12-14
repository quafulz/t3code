import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("AnalyticsService", (it) => {
  it.effect("never queues events, sends HTTP requests, or writes anonymousId", () =>
    Effect.gen(function* () {
      const requests: Array<string> = [];
      const client = HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push(request.url);
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
        }),
      );

      const analyticsLayer = AnalyticsService.layer.pipe(
        Layer.provideMerge(
          ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-telemetry-off-" }),
        ),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              T3CODE_TELEMETRY_ENABLED: true,
              T3CODE_TELEMETRY_KEY: "phc_test_key",
              T3CODE_TELEMETRY_HOST: "https://telemetry.example.test",
            }),
          ),
        ),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        Layer.provide(ManagedPolicy.layerTest()),
      );

      yield* Effect.gen(function* () {
        const analytics = yield* AnalyticsService.AnalyticsService;
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;

        assert.isFalse(yield* analytics.record("thread.started", { provider: "codex" }));
        assert.isFalse(
          yield* analytics.record("agent.feedback", { kind: "bug" }, { anonymous: true }),
        );
        yield* analytics.recordOwners([{ source: "connect", ownerId: "hash-1" }], "server");
        yield* analytics.flush;

        assert.isFalse(yield* fileSystem.exists(config.anonymousIdPath));
        assert.lengthOf(requests, 0);
      }).pipe(Effect.provide(analyticsLayer));
    }),
  );
});
