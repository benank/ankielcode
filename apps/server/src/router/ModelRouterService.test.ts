// @effect-diagnostics nodeBuiltinImport:off - the test checks the logged prompt hash.
import * as NodeCrypto from "node:crypto";

import { ProviderDriverKind, ProviderInstanceId } from "@ankielcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ModelRouterService from "./ModelRouterService.ts";
import parity from "./testdata/policyParity.json" with { type: "json" };

const options = {
  complexity: ["trivial", "simple", "moderate", "complex", "frontier"],
  task_type:
    "quick_edit bug_fix refactor architecture research code_review debugging devops general".split(
      " ",
    ),
  domain: "ml_ai web_frontend backend_infra mobile_ios gamedev general_code non_code".split(" "),
  is_read_only_or_review: ["true", "false"],
  needs_frontier: ["true", "false"],
  effort_tier: ["low", "medium", "high"],
  subagent_clarity: ["clear_scoped", "exploratory_open", "complex_multi_step"],
  best_model: Object.keys(parity.policy.candidates),
};
const logitCount = Object.values(options).reduce((sum, list) => sum + list.length, 0);

const bundleFiles = {
  "student.json": {
    heads: Object.keys(options),
    options,
    text: { mode: "teacher", max_chars: 2000, max_len: 32 },
    temperature: {},
  },
  "tokenizer.json": {
    added_tokens: [],
    normalizer: null,
    pre_tokenizer: { type: "ByteLevel", add_prefix_space: false, use_regex: true },
    post_processor: {
      type: "TemplateProcessing",
      single: [{ Sequence: { id: "A" } }],
      special_tokens: {},
    },
    model: {
      type: "BPE",
      unk_token: null,
      continuing_subword_prefix: null,
      end_of_word_suffix: null,
      byte_fallback: false,
      vocab: { a: 0, e: 1 },
      merges: [],
    },
  },
  "policy.json": parity.policy,
};

const claude = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated", label: "Claude Max Subscription" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  models: ["claude-opus-5-5", "claude-sonnet-5-5"].map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
  })),
  slashCommands: [],
  skills: [],
} as const;

const prompt = "Fix the flaky reconnect test in apps/server/src/ws.ts.";
const shadowInput = {
  kind: "chat",
  threadId: "thread:shadow",
  runId: "run:shadow",
  isSubagent: false,
  turnOrdinal: 1,
  prompt,
  actualSelection: { instanceId: claude.instanceId, model: "claude-opus-5-5" },
} as const;

/** Builds the router over a fresh state dir, runs `use`, then closes it so queued records drain. */
const withRouter = <A, E>(input: {
  readonly bundle: boolean;
  readonly adaptation?: unknown;
  readonly openEncoder: ModelRouterService.OpenRouterEncoder;
  readonly use: (router: ModelRouterService.ModelRouterService["Service"]) => Effect.Effect<A, E>;
}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "ankiel-router-test-" });
    const config = Context.get(
      yield* Layer.build(ServerConfig.layerTest(process.cwd(), baseDir)),
      ServerConfig.ServerConfig,
    );
    if (input.bundle) {
      const bundleDir = path.join(config.stateDir, "router");
      yield* fileSystem.makeDirectory(bundleDir, { recursive: true });
      for (const [file, content] of Object.entries(bundleFiles)) {
        yield* fileSystem.writeFileString(path.join(bundleDir, file), JSON.stringify(content));
      }
    }
    const adaptationPath = path.join(config.stateDir, "router-adaptation.json");
    if (input.adaptation !== undefined) {
      yield* fileSystem.makeDirectory(config.stateDir, { recursive: true });
      yield* fileSystem.writeFileString(adaptationPath, JSON.stringify(input.adaptation));
    }
    const result = yield* Effect.scoped(
      Layer.build(
        ModelRouterService.layerWithEncoder(input.openEncoder).pipe(
          Layer.provide(ServerConfig.layer(config)),
          Layer.provide(ProviderRegistryMock.layer([claude])),
          // The developer's own ANKIEL_ROUTER_BUNDLE_DIR must not leak into tests.
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        ),
      ).pipe(
        Effect.flatMap((context) =>
          input.use(Context.get(context, ModelRouterService.ModelRouterService)),
        ),
      ),
    );
    const shadowPath = path.join(config.stateDir, "router-shadow.jsonl");
    const lines = (yield* fileSystem.exists(shadowPath))
      ? (yield* fileSystem.readFileString(shadowPath)).trim().split("\n")
      : [];
    const adaptation = (yield* fileSystem.exists(adaptationPath))
      ? JSON.parse(yield* fileSystem.readFileString(adaptationPath))
      : null;
    return { result, lines, adaptation };
  });

const fixedEncoder = (logits: ReadonlyArray<number>): ModelRouterService.OpenRouterEncoder =>
  Effect.fn("test.openEncoder")(() => Effect.succeed({ logits: () => Effect.succeed(logits) }));

it.layer(NodeServices.layer)("ModelRouterService", (it) => {
  it.effect("is a no-op that never opens an encoder when no bundle is installed", () =>
    Effect.gen(function* () {
      let opened = 0;
      const { result, lines } = yield* withRouter({
        bundle: false,
        openEncoder: Effect.fn("test.openEncoder")(() =>
          Effect.sync(() => {
            opened++;
            return { logits: () => Effect.succeed([]) };
          }),
        ),
        use: (router) =>
          router
            .recordShadowDecision(shadowInput)
            .pipe(Effect.andThen(router.route({ prompt, isSubagent: false, turnOrdinal: 0 }))),
      });
      assert.isTrue(Option.isNone(result));
      assert.deepEqual(lines, []);
      assert.equal(opened, 0);
    }),
  );

  it.effect("appends one compact line per shadow decision, without the prompt text", () =>
    Effect.gen(function* () {
      const logits = Array.from({ length: logitCount }, (_, i) => (i % 5) / 2);
      const { result, lines } = yield* withRouter({
        bundle: true,
        openEncoder: fixedEncoder(logits),
        use: (router) =>
          router
            .recordShadowDecision(shadowInput)
            .pipe(Effect.andThen(router.route({ prompt, isSubagent: false, turnOrdinal: 1 }))),
      });
      const routed = Option.getOrThrow(result);
      assert.equal(lines.length, 1);
      assert.notInclude(lines[0]!, "flaky reconnect");
      const record = JSON.parse(lines[0]!);
      assert.deepInclude(record, {
        kind: "chat",
        threadId: "thread:shadow",
        runId: "run:shadow",
        isSubagent: false,
        turnOrdinal: 1,
        promptChars: prompt.length,
        promptSha256: NodeCrypto.createHash("sha256").update(prompt).digest("hex"),
        shadowModel: routed.decision.selectedModel,
        shadowSelection: routed.selection,
        actualSelection: { instanceId: "claudeAgent", model: "claude-opus-5-5" },
      });
      // Only the Claude account is connected, so only its models can be picked.
      assert.include(["claude-opus-5-5", "claude-sonnet-5-5"], record.shadowModel);
      assert.deepEqual(Object.keys(record.taskProbs), Object.keys(options));
      assert.deepEqual(record.usageSnapshot.accounts, [
        {
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          plan: "Claude Max Subscription",
          windows: [],
        },
      ]);
    }),
  );

  it.effect("keeps encoder failures away from the caller", () =>
    Effect.gen(function* () {
      const { result, lines } = yield* withRouter({
        bundle: true,
        openEncoder: Effect.fn("test.openEncoder")(() =>
          Effect.succeed({
            logits: () =>
              Effect.fail(new ModelRouterService.ModelRouterInferenceError({ cause: "boom" })),
          }),
        ),
        use: (router) =>
          router
            .recordShadowDecision(shadowInput)
            .pipe(
              Effect.andThen(
                Effect.flip(router.route({ prompt, isSubagent: false, turnOrdinal: 0 })),
              ),
            ),
      });
      assert.equal(result._tag, "ModelRouterInferenceError");
      assert.deepEqual(lines, []);
    }),
  );

  it.effect("turns itself off when the bundle cannot load", () =>
    Effect.gen(function* () {
      const { result, lines } = yield* withRouter({
        bundle: true,
        openEncoder: () =>
          Effect.fail(
            new ModelRouterService.ModelRouterBundleError({
              bundleDir: "router",
              file: "model.int8.onnx",
              cause: "missing runtime",
            }),
          ),
        use: (router) =>
          Effect.all([
            router.recordShadowDecision(shadowInput),
            router.recordShadowDecision(shadowInput),
          ]),
      });
      assert.deepEqual(result, [undefined, undefined]);
      assert.deepEqual(lines, []);
    }),
  );

  const logits = Array.from({ length: logitCount }, (_, i) => (i % 5) / 2);
  const learnedSonnet = {
    prompt,
    isSubagent: false,
    turnOrdinal: 1,
    signals: [{ signal: "switch_to", model: "claude-sonnet-5-5" }],
  } as const;

  it.effect("learns from a recorded choice and saves it for the next start", () =>
    Effect.gen(function* () {
      const { adaptation } = yield* withRouter({
        bundle: true,
        openEncoder: fixedEncoder(logits),
        use: (router) => router.recordAdaptation(learnedSonnet),
      });
      assert.equal(adaptation.updates, 1);
      assert.deepEqual(Object.keys(adaptation.slots), ["claude:sonnet"]);
      assert.deepEqual(adaptation.task_features, parity.policy.task_features);
    }),
  );

  it.effect("reports and resets learned preferences", () =>
    Effect.gen(function* () {
      const seeded = yield* withRouter({
        bundle: true,
        openEncoder: fixedEncoder(logits),
        use: (router) => router.recordAdaptation(learnedSonnet),
      });
      const { result, adaptation } = yield* withRouter({
        bundle: true,
        adaptation: seeded.adaptation,
        openEncoder: fixedEncoder(logits),
        use: (router) => Effect.all([router.getStatus, router.resetAdaptation]),
      });
      const [before, after] = result;
      assert.deepInclude(before, {
        bundleAvailable: true,
        adaptationUpdates: 1,
        adaptedSlots: ["claude:sonnet"],
      });
      assert.isString(before.lastUpdatedAt);
      assert.deepEqual(after, {
        bundleAvailable: true,
        adaptationUpdates: 0,
        adaptedSlots: [],
        lastUpdatedAt: null,
      });
      assert.isNull(adaptation);
    }),
  );

  it.effect("learns nothing and reports no bundle when none is installed", () =>
    Effect.gen(function* () {
      const { result, adaptation } = yield* withRouter({
        bundle: false,
        openEncoder: fixedEncoder(logits),
        use: (router) =>
          router.recordAdaptation(learnedSonnet).pipe(Effect.andThen(router.getStatus)),
      });
      assert.isFalse(result.bundleAvailable);
      assert.isNull(adaptation);
    }),
  );

  it.effect("never picks an instance the project disables", () =>
    Effect.gen(function* () {
      const { result } = yield* withRouter({
        bundle: true,
        openEncoder: fixedEncoder(logits),
        use: (router) =>
          router.route({ prompt, isSubagent: false, turnOrdinal: 1, allowInstance: () => false }),
      });
      const routed = Option.getOrThrow(result);
      assert.isNull(routed.selection);
      assert.isTrue(routed.decision.abstain);
    }),
  );
});
