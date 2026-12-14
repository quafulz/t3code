import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { DroidSettings } from "../settings.ts";
import { checkDroidProviderStatus, droidPlanLabel, parseDroidExecHelpModels } from "./status.ts";

const encoder = new TextEncoder();
const decodeDroidSettings = Schema.decodeEffect(DroidSettings);

const SAMPLE_EXEC_HELP = `Usage: droid exec [options] [prompt]

Available Models:
  claude-opus-5-5     Opus 5.5 (default)
  gpt-6-luna          GPT-6 Luna
  glm-4.7             GLM-4.7

Custom Models:
  custom:my-local     My Local Model

Model details:
  - Opus 5.5: supports reasoning: Yes; supported: [off, low, medium, high, max]; default: high
  - GPT-6 Luna: supports reasoning: Yes; supported: [none, low, medium, high]; default: medium
  - GLM-4.7: supports reasoning: No; supported: [none]; default: none
`;

function processHandle(stdout: string, code = 0, stderr = "") {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_201),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: stdout.length === 0 ? Stream.empty : Stream.succeed(encoder.encode(stdout)),
    stderr: stderr.length === 0 ? Stream.empty : Stream.succeed(encoder.encode(stderr)),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeFakeDroidSpawner(responses: {
  readonly version?: { readonly stdout: string; readonly code?: number };
  readonly help?: { readonly stdout: string; readonly code?: number };
}) {
  return ChildProcessSpawner.make((command) => {
    const standard = ChildProcess.isStandardCommand(command) ? command : undefined;
    const args = standard?.args.join(" ") ?? "";
    if (args === "--version") {
      const r = responses.version ?? { stdout: "1.33.0\n", code: 0 };
      return Effect.succeed(processHandle(r.stdout, r.code ?? 0));
    }
    if (args === "exec --help") {
      const r = responses.help ?? { stdout: SAMPLE_EXEC_HELP, code: 0 };
      return Effect.succeed(processHandle(r.stdout, r.code ?? 0));
    }
    return Effect.succeed(processHandle("", 2, `unexpected args: ${args}`));
  });
}

describe("parseDroidExecHelpModels", () => {
  it("parses available models, custom models, default marker, and reasoning options", () => {
    const models = parseDroidExecHelpModels(SAMPLE_EXEC_HELP);
    expect(models.map((m) => m.slug)).toEqual([
      "claude-opus-5-5",
      "gpt-6-luna",
      "glm-4.7",
      "custom:my-local",
    ]);

    const opus = models[0]!;
    expect(opus.name).toBe("Opus 5.5");
    expect(opus.isDefault).toBe(true);
    const opusDescriptors = opus.capabilities?.optionDescriptors ?? [];
    expect(opusDescriptors).toHaveLength(1);
    const reasoning = opusDescriptors[0]!;
    expect(reasoning.type).toBe("select");
    if (reasoning.type === "select") {
      expect(reasoning.id).toBe("reasoningEffort");
      expect(reasoning.role).toBe("reasoning");
      expect(reasoning.options.find((o) => o.isDefault)?.id).toBe("high");
    }

    const glm = models[2]!;
    expect(glm.capabilities?.optionDescriptors).toEqual([]);
  });
});

describe("checkDroidProviderStatus", () => {
  it.effect(
    "detects auth from ~/.factory/auth.v2.file by existence only and never reads auth file contents",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-droid-status-" });
        const factoryHome = path.join(tmp, ".factory");
        yield* realFs.makeDirectory(factoryHome, { recursive: true });
        const authFile = path.join(factoryHome, "auth.v2.file");
        yield* realFs.writeFileString(authFile, "SUPER_SECRET_TOKEN_MUST_NEVER_BE_READ");

        const readPaths: string[] = [];
        const instrumentedFs = FileSystem.makeNoop({
          ...realFs,
          readFile: (p) => {
            readPaths.push(p);
            return realFs.readFile(p);
          },
          readFileString: (p, encoding) => {
            readPaths.push(p);
            return realFs.readFileString(p, encoding);
          },
          open: (p, options) => {
            readPaths.push(p);
            return realFs.open(p, options);
          },
          exists: (p) => realFs.exists(p),
          stat: (p) => realFs.stat(p),
        });

        const settings = yield* decodeDroidSettings({
          enabled: true,
          homePath: factoryHome,
        });
        const draft = yield* checkDroidProviderStatus(settings, { HOME: tmp }).pipe(
          Effect.provideService(FileSystem.FileSystem, instrumentedFs),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, makeFakeDroidSpawner({})),
        );

        expect(draft.installed).toBe(true);
        expect(draft.version).toBe("1.33.0");
        expect(draft.status).toBe("ready");
        expect(draft.auth).toEqual({ status: "authenticated", label: "Factory account" });
        expect(draft.models.some((m) => m.slug === "claude-opus-5-5")).toBe(true);
        // Critical security invariant: auth* file contents must never be read.
        expect(readPaths.some((p) => p.includes("auth"))).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "authenticates via FACTORY_API_KEY env var and reports unauthenticated when absent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-droid-auth-" });
        const emptyHome = path.join(tmp, "empty-factory");
        yield* fs.makeDirectory(emptyHome, { recursive: true });
        const settings = yield* decodeDroidSettings({ enabled: true, homePath: emptyHome });

        const withKey = yield* checkDroidProviderStatus(settings, {
          HOME: tmp,
          FACTORY_API_KEY: "fk-test-key",
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, makeFakeDroidSpawner({})),
        );
        expect(withKey.status).toBe("ready");
        expect(withKey.auth).toEqual({
          status: "authenticated",
          type: "api_key",
          label: "Factory API key",
        });

        const withoutKey = yield* checkDroidProviderStatus(settings, { HOME: tmp }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, makeFakeDroidSpawner({})),
        );
        expect(withoutKey.status).toBe("error");
        expect(withoutKey.auth).toEqual({ status: "unauthenticated" });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("returns disabled snapshot without spawning CLI when enabled is false", () =>
    Effect.gen(function* () {
      let spawned = 0;
      const spawner = ChildProcessSpawner.make(() => {
        spawned += 1;
        return Effect.succeed(processHandle("1.33.0\n", 0));
      });
      const settings = yield* decodeDroidSettings({ enabled: false });
      const draft = yield* checkDroidProviderStatus(settings, {}).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      expect(draft.enabled).toBe(false);
      expect(draft.status).toBe("disabled");
      expect(spawned).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("formats Droid subscription tiers to match Codex subscription labels", () => {
    expect(droidPlanLabel("pro")).toBe("Factory Pro Subscription");
    expect(droidPlanLabel("pro_plus")).toBe("Factory Pro+ Subscription");
    expect(droidPlanLabel("pro+")).toBe("Factory Pro+ Subscription");
    expect(droidPlanLabel("max")).toBe("Factory Max Subscription");
    expect(droidPlanLabel("free")).toBe("Factory Free Subscription");
    expect(droidPlanLabel("custom_tier")).toBe("Factory Custom Tier Subscription");
    expect(droidPlanLabel("")).toBeUndefined();
    expect(droidPlanLabel(undefined)).toBeUndefined();
  });

  it.effect(
    "reads factoryTier from org-managed-settings.cache.json (Plan A) and falls back to latest log tail (Plan B)",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-droid-tier-" });
        const factoryHome = path.join(tmp, ".factory");
        const logsDir = path.join(factoryHome, "logs");
        yield* fs.makeDirectory(logsDir, { recursive: true });
        yield* fs.writeFileString(path.join(factoryHome, "auth.v2.file"), "DO_NOT_READ");
        yield* fs.writeFileString(
          path.join(logsDir, "droid-log-single.log"),
          [
            "2026-12-14T08:00:00Z INFO startup",
            `2026-12-14T08:01:00Z INFO [Agent] Streaming result | Context: ${JSON.stringify({
              tags: { modelId: "claude-opus-5-5", factoryTier: "max" },
            })}`,
          ].join("\n"),
        );

        const settings = yield* decodeDroidSettings({ enabled: true, homePath: factoryHome });

        // Plan B: no managed cache yet -> reads latest log tail
        const fromLog = yield* checkDroidProviderStatus(settings, { HOME: tmp }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, makeFakeDroidSpawner({})),
        );
        expect(fromLog.status).toBe("ready");
        expect(fromLog.auth).toEqual({
          status: "authenticated",
          label: "Factory Max Subscription",
        });

        // Plan A: managed cache present -> takes precedence over log tail
        yield* fs.writeFileString(
          path.join(factoryHome, "org-managed-settings.cache.json"),
          JSON.stringify({ factoryTier: "pro_plus", cachedAt: 1797238113192 }),
        );
        const fromCache = yield* checkDroidProviderStatus(settings, { HOME: tmp }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, makeFakeDroidSpawner({})),
        );
        expect(fromCache.status).toBe("ready");
        expect(fromCache.auth).toEqual({
          status: "authenticated",
          label: "Factory Pro+ Subscription",
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("maps the signed-in org to auth.workspaceId and ignores a blank orgId", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-droid-org-" });
      const factoryHome = path.join(tmp, ".factory");
      yield* fs.makeDirectory(factoryHome, { recursive: true });
      yield* fs.writeFileString(path.join(factoryHome, "auth.v2.file"), "DO_NOT_READ");
      const settings = yield* decodeDroidSettings({ enabled: true, homePath: factoryHome });

      yield* fs.writeFileString(
        path.join(factoryHome, "org-managed-settings.cache.json"),
        JSON.stringify({ orgId: "org-a", factoryTier: "pro_plus" }),
      );
      const withOrg = yield* checkDroidProviderStatus(settings, { HOME: tmp }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, makeFakeDroidSpawner({})),
      );
      expect(withOrg.auth).toEqual({
        status: "authenticated",
        label: "Factory Pro+ Subscription",
        workspaceId: "org-a",
      });

      yield* fs.writeFileString(
        path.join(factoryHome, "org-managed-settings.cache.json"),
        JSON.stringify({ orgId: "   ", factoryTier: "pro_plus" }),
      );
      const blankOrg = yield* checkDroidProviderStatus(settings, { HOME: tmp }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, makeFakeDroidSpawner({})),
      );
      expect(blankOrg.auth).toEqual({
        status: "authenticated",
        label: "Factory Pro+ Subscription",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
