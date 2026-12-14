import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { makeCloudCliOAuthConfig, resolveRelayClientTracingConfig } from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("derives direct Clerk OAuth endpoints from statically injected public config", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
      clerkCliOAuthClientIdFallback: "oauth_client_embedded",
    }).pipe(provideEnv({}));

    assert.deepEqual(config, {
      tokenEndpoint: "https://clerk.example.test/oauth/token",
      deviceAuthorizationEndpoint: "https://clerk.example.test/oauth/device_authorization",
      clientId: "oauth_client_embedded",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  }),
);

it("always disables relay client tracing config", () => {
  assert.isNull(
    resolveRelayClientTracingConfig(
      {
        T3CODE_TELEMETRY_ENABLED: "true",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://traces.example.com/v1/traces",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "relay",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "token",
      },
      {
        tracesUrl: "https://fallback.example.com/v1/traces",
        tracesDataset: "relay",
        tracesToken: "fallback-token",
      },
    ),
  );
});
