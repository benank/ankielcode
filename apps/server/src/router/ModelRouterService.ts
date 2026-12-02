// @effect-diagnostics nodeBuiltinImport:off - ONNX inference runs in a worker thread so it never blocks the server's event loop; prompts are logged only as a SHA-256.
import * as NodeCrypto from "node:crypto";
import * as NodeWorkerThreads from "node:worker_threads";
import type { ModelSelection, ServerProvider } from "@ankielcode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { makeBpeTokenizer, StudentTextConfig, studentText, TokenizerJson } from "./bpeTokenizer.ts";
import {
  type CandidateState,
  liveCandidates,
  PolicyJson,
  type RouteExclusions,
  RouterPolicy,
  type RoutingDecision,
  type TaskProbs,
} from "./policy.ts";

export class ModelRouterBundleError extends Schema.TaggedError<ModelRouterBundleError>()(
  "ModelRouterBundleError",
  {
    bundleDir: Schema.String,
    file: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to load ${this.file} from the model router bundle.`;
  }
}

export class ModelRouterInferenceError extends Schema.TaggedError<ModelRouterInferenceError>()(
  "ModelRouterInferenceError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The model router encoder failed.";
  }
}

const StudentJson = Schema.Struct({
  heads: Schema.Array(Schema.String),
  options: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  text: StudentTextConfig,
  temperature: Schema.Record(Schema.String, Schema.Number),
});

/** Layer 1's ONNX encoder: token ids in, the heads' concatenated logits out. */
export interface RouterEncoder {
  readonly logits: (
    ids: ReadonlyArray<number>,
  ) => Effect.Effect<ReadonlyArray<number>, ModelRouterInferenceError>;
}

export type OpenRouterEncoder = (
  modelPath: string,
) => Effect.Effect<RouterEncoder, ModelRouterBundleError, Scope.Scope>;

export interface RouteResult {
  readonly decision: RoutingDecision;
  /** The provider instance and slug that would run `decision.selectedModel`. */
  readonly selection: { readonly instanceId: string; readonly model: string } | null;
  readonly candidates: ReadonlyMap<string, CandidateState>;
  readonly taskProbs: TaskProbs;
  readonly tokenCount: number;
  readonly latencyMs: number;
}

export interface ShadowDecisionInput {
  readonly kind: "chat" | "subagent";
  readonly threadId: string;
  readonly runId: string;
  readonly isSubagent: boolean;
  readonly turnOrdinal: number;
  readonly prompt: string;
  readonly role?: string | undefined;
  readonly actualSelection: ModelSelection;
}

export class ModelRouterService extends Context.Service<
  ModelRouterService,
  {
    /** None when no router bundle is installed. */
    readonly route: (
      input: {
        readonly prompt: string;
        readonly isSubagent: boolean;
        readonly turnOrdinal: number;
      } & RouteExclusions,
    ) => Effect.Effect<
      Option.Option<RouteResult>,
      ModelRouterBundleError | ModelRouterInferenceError
    >;
    /** Queues a shadow evaluation and returns at once; it never fails or delays the caller. */
    readonly recordShadowDecision: (input: ShadowDecisionInput) => Effect.Effect<void>;
  }
>()("@ankielcode/server/router/ModelRouterService") {}

const MODEL_FILE = "model.int8.onnx";
const SHADOW_FILE = "router-shadow.jsonl";
const SHADOW_BACKLOG = 32;

const softmax = (logits: ReadonlyArray<number>, temperature: number) => {
  const scaled = logits.map((value) => value / temperature);
  const max = Math.max(...scaled);
  const exp = scaled.map((value) => Math.exp(value - max));
  const total = exp.reduce((sum, value) => sum + value, 0);
  return exp.map((value) => value / total);
};

const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

const encodeJsonLine = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const makeWith = Effect.fn("ModelRouterService.make")(function* (openEncoder: OpenRouterEncoder) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const bundleDir = Option.getOrElse(
    yield* Config.String("ANKIEL_ROUTER_BUNDLE_DIR").pipe(Config.option),
    () => path.join(config.stateDir, "router"),
  );
  const shadowPath = path.join(config.stateDir, SHADOW_FILE);
  const encoderScope = yield* Scope.make();

  const readBundleFile = <S extends Schema.Top>(file: string, schema: S) =>
    fileSystem.readFileString(path.join(bundleDir, file)).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
      Effect.mapError((cause) => new ModelRouterBundleError({ bundleDir, file, cause })),
    );

  const loadBundle = Effect.fn("ModelRouterService.loadBundle")(function* () {
    const present = yield* fileSystem
      .exists(path.join(bundleDir, "student.json"))
      .pipe(Effect.orElseSucceed(() => false));
    if (!present) return Option.none();
    const student = yield* readBundleFile("student.json", StudentJson);
    const tokenizer = makeBpeTokenizer(
      yield* readBundleFile("tokenizer.json", TokenizerJson),
      student.text.max_len,
    );
    const policyJson = yield* readBundleFile("policy.json", PolicyJson);
    const policy = yield* Effect.try({
      try: () => new RouterPolicy(policyJson),
      catch: (cause) => new ModelRouterBundleError({ bundleDir, file: "policy.json", cause }),
    });
    const encoder = yield* openEncoder(path.join(bundleDir, MODEL_FILE)).pipe(
      Scope.provide(encoderScope),
    );
    return Option.some({ student, tokenizer, policy, encoder });
  });
  const bundle = yield* Effect.cached(loadBundle());

  const headProbs = (
    student: typeof StudentJson.Type,
    logits: ReadonlyArray<number>,
  ): Effect.Effect<TaskProbs, ModelRouterInferenceError> => {
    const sizes = student.heads.map((head) => student.options[head]?.length ?? 0);
    const expected = sizes.reduce((sum, size) => sum + size, 0);
    if (logits.length !== expected) {
      return Effect.fail(
        new ModelRouterInferenceError({
          cause: new Error(`Encoder returned ${logits.length} logits; heads need ${expected}.`),
        }),
      );
    }
    let offset = 0;
    const probs: Record<string, Record<string, number>> = {};
    student.heads.forEach((head, index) => {
      const options = student.options[head] ?? [];
      const values = softmax(
        logits.slice(offset, offset + sizes[index]!),
        student.temperature[head] ?? 1,
      );
      offset += sizes[index]!;
      probs[head] = Object.fromEntries(options.map((option, i) => [option, values[i]!]));
    });
    return Effect.succeed(probs);
  };

  const route: ModelRouterService["Service"]["route"] = Effect.fn("ModelRouterService.route")(
    function* (input) {
      const loaded = yield* bundle;
      if (Option.isNone(loaded)) return Option.none();
      const { student, tokenizer, policy, encoder } = loaded.value;
      const started = yield* Clock.currentTimeNanos;
      const ids = tokenizer.encode(
        studentText({
          prompt: input.prompt,
          isSubagent: input.isSubagent,
          turnOrdinal: input.turnOrdinal,
          config: student.text,
        }),
      );
      const taskProbs = yield* headProbs(student, yield* encoder.logits(ids));
      const live = liveCandidates({
        policy,
        providers: yield* providerRegistry.getProviders,
        now: yield* Clock.currentTimeMillis,
        exclusions: input,
      });
      const decision = policy.decide({
        taskProbs,
        isSubagent: input.isSubagent,
        states: live.states,
      });
      const finished = yield* Clock.currentTimeNanos;
      return Option.some({
        decision,
        selection:
          decision.selectedModel === null
            ? null
            : (live.offers.get(decision.selectedModel) ?? null),
        candidates: live.states,
        taskProbs,
        tokenCount: ids.length,
        latencyMs: Number(finished - started) / 1e6,
      });
    },
  );

  const disabled = yield* Ref.make(false);
  const queue = yield* Queue.dropping<
    { readonly input: ShadowDecisionInput; readonly timestamp: string },
    Cause.Done
  >(SHADOW_BACKLOG);

  const accountsSnapshot = (providers: ReadonlyArray<ServerProvider>) =>
    providers.map((provider) => ({
      instanceId: provider.instanceId,
      driver: provider.driver,
      plan: provider.auth.label ?? null,
      ...(provider.usageLimits?.zeroSpendCap ? { zeroSpendCap: true } : {}),
      windows: (provider.usageLimits?.windows ?? []).map((window) => ({
        id: window.id,
        usedPercent: window.usedPercent,
        ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
        ...(window.modelIds === undefined ? {} : { modelIds: window.modelIds }),
      })),
    }));

  const recordShadow = Effect.fn("ModelRouterService.recordShadow")(function* (job: {
    readonly input: ShadowDecisionInput;
    readonly timestamp: string;
  }) {
    const { input } = job;
    if (yield* Ref.get(disabled)) return;
    const loaded = yield* bundle.pipe(
      Effect.catchTags({
        ModelRouterBundleError: (error) =>
          Effect.logWarning("Model router bundle failed to load; shadow routing is off.", {
            bundleDir,
            file: error.file,
          }).pipe(Effect.as(Option.none())),
      }),
    );
    if (Option.isNone(loaded)) {
      yield* Ref.set(disabled, true);
      return;
    }
    const result = yield* route(input);
    if (Option.isNone(result)) return;
    const { decision, selection, candidates, taskProbs, latencyMs } = result.value;
    const drivers = new Set(
      Object.values(loaded.value.policy.json.candidates).map((candidate) => candidate.provider),
    );
    const line = yield* encodeJsonLine({
      timestamp: job.timestamp,
      kind: input.kind,
      threadId: input.threadId,
      runId: input.runId,
      isSubagent: input.isSubagent,
      turnOrdinal: input.turnOrdinal,
      ...(input.role === undefined ? {} : { role: input.role }),
      promptChars: Array.from(input.prompt).length,
      promptSha256: sha256(input.prompt),
      usageSnapshot: {
        candidates: Object.fromEntries(candidates),
        accounts: accountsSnapshot(
          (yield* providerRegistry.getProviders).filter((provider) => drivers.has(provider.driver)),
        ),
      },
      taskProbs,
      shadowModel: decision.selectedModel,
      shadowConfidence: decision.confidence,
      shadowAbstain: decision.abstain,
      shadowFallback: decision.fallback,
      shadowSelection: selection,
      blocked: decision.blocked,
      ranked: decision.ranked,
      actualSelection: {
        instanceId: input.actualSelection.instanceId,
        model: input.actualSelection.model,
      },
      latencyMs,
    });
    yield* fileSystem.writeFileString(shadowPath, `${line}\n`, { flag: "a" });
  });

  const consumer = yield* Queue.take(queue).pipe(
    Effect.flatMap((job) =>
      recordShadow(job).pipe(
        Effect.catchCause((cause) =>
          Effect.logDebug("Model router shadow decision failed.", { cause }),
        ),
      ),
    ),
    Effect.forever,
    Effect.ignoreCause,
    Effect.forkScoped,
  );
  // Runs before the consumer's interruption: finish queued records, then stop the encoder.
  yield* Effect.addFinalizer(() =>
    Queue.end(queue).pipe(
      Effect.andThen(Fiber.await(consumer).pipe(Effect.timeoutOption("2 seconds"))),
      Effect.andThen(Scope.close(encoderScope, Exit.void)),
    ),
  );

  return ModelRouterService.of({
    route,
    recordShadowDecision: Effect.fn("ModelRouterService.recordShadowDecision")(function* (input) {
      if (yield* Ref.get(disabled)) return;
      yield* Queue.offer(queue, { input, timestamp: DateTime.formatIso(yield* DateTime.now) });
    }),
  });
});

// Inline so the packaged server needs no worker file; the runtime is resolved from disk only once
// a bundle exists, so the server bundle never includes onnxruntime-web.
const ENCODER_WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
let ort;
let session;
const ready = (async () => {
  ort = await import(workerData.runtimeUrl);
  ort.env.wasm.numThreads = 1;
  session = await ort.InferenceSession.create(workerData.modelPath, {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  });
})();
ready.then(
  () => parentPort.postMessage({ type: "ready" }),
  (error) => parentPort.postMessage({ type: "failed", error: String(error && error.message || error) }),
);
parentPort.on("message", async ({ id, ids }) => {
  try {
    await ready;
    const n = ids.length;
    const output = await session.run({
      input_ids: new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, n]),
      attention_mask: new ort.Tensor("int64", new BigInt64Array(n).fill(1n), [1, n]),
    });
    parentPort.postMessage({ type: "logits", id, logits: Array.from(output[session.outputNames[0]].data) });
  } catch (error) {
    parentPort.postMessage({ type: "error", id, error: String(error && error.message || error) });
  }
});
`;

const WorkerMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready") }),
  Schema.Struct({ type: Schema.Literal("failed"), error: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("logits"),
    id: Schema.Number,
    logits: Schema.Array(Schema.Number),
  }),
  Schema.Struct({ type: Schema.Literal("error"), id: Schema.Number, error: Schema.String }),
]);
const decodeWorkerMessage = Schema.decodeUnknownOption(WorkerMessage);

const openOnnxWebEncoder: OpenRouterEncoder = Effect.fn("ModelRouterService.openEncoder")(
  function* (modelPath) {
    const loadError = (cause: unknown) =>
      new ModelRouterBundleError({ bundleDir: modelPath, file: MODEL_FILE, cause });
    const runtimeUrl = yield* Effect.try({
      try: () => import.meta.resolve("onnxruntime-web"),
      catch: loadError,
    });
    const pending = new Map<
      number,
      (result: Effect.Effect<ReadonlyArray<number>, ModelRouterInferenceError>) => void
    >();
    let nextId = 0;
    let failure: Error | undefined;
    const worker = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new NodeWorkerThreads.Worker(ENCODER_WORKER_SOURCE, {
            eval: true,
            workerData: { runtimeUrl, modelPath },
          }),
      ),
      (worker) => Effect.promise(() => worker.terminate()),
    );
    worker.unref();
    const failAll = (error: Error) => {
      failure ??= error;
      for (const resume of pending.values()) {
        resume(Effect.fail(new ModelRouterInferenceError({ cause: error })));
      }
      pending.clear();
    };
    yield* Effect.callback<void, ModelRouterBundleError>((resumeOnce) => {
      let started = false;
      const resume = (result: Effect.Effect<void, ModelRouterBundleError>) => {
        if (started) return;
        started = true;
        resumeOnce(result);
      };
      worker.on("message", (raw: unknown) => {
        const message = Option.getOrUndefined(decodeWorkerMessage(raw));
        if (message === undefined) return;
        switch (message.type) {
          case "ready":
            resume(Effect.void);
            return;
          case "failed":
            failAll(new Error(message.error));
            resume(Effect.fail(loadError(new Error(message.error))));
            return;
          case "logits":
          case "error": {
            const settle = pending.get(message.id);
            pending.delete(message.id);
            settle?.(
              message.type === "logits"
                ? Effect.succeed(message.logits)
                : Effect.fail(new ModelRouterInferenceError({ cause: new Error(message.error) })),
            );
          }
        }
      });
      worker.on("error", (error) => {
        failAll(error);
        resume(Effect.fail(loadError(error)));
      });
      worker.on("exit", (code) => {
        const error = new Error(`Encoder worker exited with code ${code}.`);
        failAll(error);
        resume(Effect.fail(loadError(error)));
      });
    });
    return {
      logits: (ids) =>
        Effect.callback<ReadonlyArray<number>, ModelRouterInferenceError>((resume) => {
          if (failure !== undefined) {
            resume(Effect.fail(new ModelRouterInferenceError({ cause: failure })));
            return;
          }
          const id = nextId++;
          pending.set(id, resume);
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a Node worker thread, not a window
          worker.postMessage({ id, ids });
        }),
    } satisfies RouterEncoder;
  },
);

export const layer = Layer.effect(ModelRouterService, makeWith(openOnnxWebEncoder));

export const layerWithEncoder = (openEncoder: OpenRouterEncoder) =>
  Layer.effect(ModelRouterService, makeWith(openEncoder));

/** For runtimes that never route, such as tests of the services that call the router. */
export const layerDisabled = Layer.succeed(
  ModelRouterService,
  ModelRouterService.of({
    route: Effect.fn("ModelRouterService.route")(() => Effect.succeedNone),
    recordShadowDecision: Effect.fn("ModelRouterService.recordShadowDecision")(() => Effect.void),
  }),
);
