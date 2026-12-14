import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { describe } from "vite-plus/test";

import * as OtlpEndpointCheck from "./OtlpEndpointCheck.ts";

describe("OtlpEndpointCheck", () => {
  it.effect("returns Unreachable without making outbound HTTP requests", () =>
    Effect.gen(function* () {
      const service = yield* OtlpEndpointCheck.OtlpEndpointCheck;
      for (const signal of ["traces", "metrics", "logs"] as const) {
        const result = yield* service.check({
          signal,
          url: `https://collector.example.com/v1/${signal}`,
        });
        assert.deepStrictEqual(result, { _tag: "Unreachable", timedOut: false });
      }
    }).pipe(Effect.provide(OtlpEndpointCheck.layer)),
  );
});
