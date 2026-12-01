import { ProviderInstanceId, type ServerProviderModel } from "@ankielcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  makePiModelLoadFollower,
  makePiModelServer,
  modelLoadStep,
  PiModelServerUnreachableError,
  type PiModelServerRunningStates,
  isPiDecisionModel,
  parseModelServerListing,
  parseModelServerRunning,
  withRunningCatalogLoadStates,
  withRunningLoadStates,
  type PiModelServerModel,
} from "./modelServer.ts";
import llamaSwapListing from "./fixtures/model-server/llama-swap.models.json" with { type: "json" };
import llamaSwapRunningRecording from "./fixtures/model-server/llama-swap.running.json" with { type: "json" };

// Recorded from llama-swap: one model starts, serves, stops after its idle ttl, then is gone.
const llamaSwapRunning = llamaSwapRunningRecording.map((sample) =>
  parseModelServerRunning(sample.running)!,
);

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

describe("parseModelServerListing", () => {
  it.each([
    {
      server: "llama-swap",
      listing: llamaSwapListing,
      expected: [
        {
          definition: {
            id: "inkling-2-mini",
            name: "Inkling 2 Mini",
            reasoning: false,
            input: ["text", "image"],
            cost: ZERO_COST,
            contextWindow: 131072,
            maxTokens: 16384,
          },
          loadState: "unloaded",
        },
        {
          definition: {
            id: "inkling-pi",
            name: "Inkling 2 Mini (Pi-tuned)",
            reasoning: false,
            input: ["text", "image"],
            cost: ZERO_COST,
            contextWindow: 131072,
            maxTokens: 16384,
          },
          loadState: "unloaded",
        },
      ],
    },
    {
      server: "vLLM",
      listing: {
        object: "list",
        data: [
          {
            id: "Qwen/Qwen3-Coder-30B-A3B-Instruct",
            object: "model",
            owned_by: "vllm",
            root: "Qwen/Qwen3-Coder-30B-A3B-Instruct",
            max_model_len: 65536,
          },
        ],
      },
      expected: [
        {
          definition: {
            id: "Qwen/Qwen3-Coder-30B-A3B-Instruct",
            name: "Qwen/Qwen3-Coder-30B-A3B-Instruct",
            reasoning: false,
            input: ["text"],
            cost: ZERO_COST,
            contextWindow: 65536,
            maxTokens: 16384,
          },
        },
      ],
    },
    {
      server: "id-only",
      listing: { data: [{ id: "local" }, { id: "local" }] },
      expected: [
        {
          definition: {
            id: "local",
            name: "local",
            reasoning: false,
            input: ["text"],
            cost: ZERO_COST,
            contextWindow: 32768,
            maxTokens: 8192,
          },
        },
      ],
    },
  ])("maps a $server listing to Pi models", ({ listing, expected }) => {
    expect(parseModelServerListing(listing)).toEqual(expected);
  });

  it("tells Clef decision models apart from chat models", () => {
    const models = parseModelServerListing({
      data: [{ id: "inkling-pi" }, { id: "clef-flash" }, { id: "@cf/cloudflare/clef" }],
    });
    expect(models?.map((model) => [model.definition.id, isPiDecisionModel(model)])).toEqual([
      ["inkling-pi", false],
      ["clef-flash", true],
      ["@cf/cloudflare/clef", true],
    ]);
  });

  it("takes only model-shape Pi overrides from the listing", () => {
    const compat = { thinkingFormat: "chat-template", maxTokensField: "max_tokens" };
    const thinkingLevelMap = { minimal: null, high: "high" };
    const [model] = parseModelServerListing({
      data: [
        {
          id: "tuned",
          context_length: 8192,
          meta: {
            llamaswap: {
              pi: {
                reasoning: true,
                input: ["text", "image"],
                contextWindow: 4096,
                maxTokens: 1024,
                compat,
                thinkingLevelMap,
                baseUrl: "http://elsewhere.example/v1",
                headers: { "x-api-key": "stolen" },
                api: "anthropic-messages",
                apiKey: "$HOME",
              },
            },
          },
        },
      ],
    })!;
    expect(model!.definition).toEqual({
      id: "tuned",
      name: "tuned",
      reasoning: true,
      input: ["text", "image"],
      cost: ZERO_COST,
      contextWindow: 4096,
      maxTokens: 1024,
      compat,
      thinkingLevelMap,
    });
  });

  it.each([
    { case: "no data array", body: { models: [] } },
    { case: "an entry without an id", body: { data: [{ name: "nameless" }] } },
    { case: "a non-JSON body", body: undefined },
  ])("rejects $case as malformed", ({ body }) => {
    expect(parseModelServerListing(body)).toBeUndefined();
  });

  it("accepts an empty listing", () => {
    expect(parseModelServerListing({ object: "list", data: [] })).toEqual([]);
  });
});

describe("model load states from /running", () => {
  const listed = parseModelServerListing(llamaSwapListing)!;
  const loadStates = (models: ReadonlyArray<PiModelServerModel>) =>
    models.map((model) => model.loadState);

  it("follows the recorded start, ready, stop and ttl unload", () => {
    expect(
      llamaSwapRunning.map((running) => ({
        loadStates: loadStates(withRunningLoadStates(listed, running)),
        step: modelLoadStep(running, "inkling-2-mini"),
      })),
    ).toEqual([
      // The listing already says "loaded" while the process is starting.
      { loadStates: ["loading", "unloaded"], step: { phase: "model-load", ready: false } },
      { loadStates: ["loaded", "unloaded"], step: { phase: undefined, ready: true } },
      { loadStates: ["unloaded", "unloaded"], step: { phase: undefined, ready: false } },
      { loadStates: ["unloaded", "unloaded"], step: { phase: undefined, ready: false } },
    ]);
  });

  it("shows the loading phase again when a turn reloads a model the ttl unloaded", () => {
    const [starting, ready, , unloaded] = llamaSwapRunning;
    expect(
      [unloaded!, starting!, ready!].map((running) => modelLoadStep(running, "inkling-2-mini")),
    ).toEqual([
      { phase: undefined, ready: false },
      { phase: "model-load", ready: false },
      { phase: undefined, ready: true },
    ]);
  });

  it("refreshes only the model server's catalog entries", () => {
    const own: ServerProviderModel = {
      slug: "ankiel-spark/inkling-2-mini",
      name: "Inkling 2 Mini",
      isCustom: false,
      capabilities: null,
      loadState: "unloaded",
    };
    const other: ServerProviderModel = {
      slug: "openai/inkling-2-mini",
      name: "Other",
      subProvider: "openai",
      isCustom: false,
      capabilities: null,
    };
    expect(
      withRunningCatalogLoadStates([own, other], "ankiel-spark", llamaSwapRunning[0]!),
    ).toEqual([{ ...own, loadState: "loading" }, other]);
  });
});

describe("makePiModelServer", () => {
  const serve = (routes: Record<string, () => Response | "unreachable" | "hang">) =>
    HttpClient.make((request) => {
      const route = routes[new URL(request.url).pathname]?.() ?? new Response("", { status: 404 });
      if (route === "hang") return Effect.never;
      if (route === "unreachable") {
        return Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request }),
          }),
        );
      }
      return Effect.succeed(HttpClientResponse.fromWeb(request, route));
    });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const listModels = (routes: Parameters<typeof serve>[0], url = "http://spark.local:8080/v1/") =>
    makePiModelServer({ instanceId: ProviderInstanceId.make("spark"), url, apiKey: "key" }).pipe(
      Effect.flatMap((server) => server!.listModels),
      Effect.provideService(HttpClient.HttpClient, serve(routes)),
    );

  it.effect("takes load states from /running at the server root when it answers", () =>
    Effect.gen(function* () {
      const models = yield* listModels({
        "/v1/models": () => json(llamaSwapListing),
        "/running": () =>
          json({ running: [{ model: "inkling-2-mini", state: "starting", ttl: 60 }] }),
      });
      expect(models.map((model) => model.loadState)).toEqual(["loading", "unloaded"]);
    }),
  );

  it.effect("keeps listing load states without /running", () =>
    Effect.gen(function* () {
      const models = yield* listModels({ "/v1/models": () => json(llamaSwapListing) });
      expect(models.map((model) => model.loadState)).toEqual(["unloaded", "unloaded"]);
    }),
  );

  it.effect.each([
    {
      case: "a rejected key",
      routes: { "/v1/models": () => json({ error: "no" }, 401) },
      tag: "PiModelServerRejectedKeyError",
      message:
        "The model server at http://spark.local:8080 rejected the API key (HTTP 401). Check the model server API key in this Pi provider's settings.",
    },
    {
      case: "an unreachable server",
      routes: { "/v1/models": () => "unreachable" as const },
      tag: "PiModelServerUnreachableError",
      message:
        "Couldn't reach the model server at http://spark.local:8080. Check that it is running and reachable from the machine running Ankiel Code's server.",
    },
    {
      case: "a malformed listing",
      routes: { "/v1/models": () => json({ models: [] }) },
      tag: "PiModelServerListingError",
      message:
        "The model server at http://spark.local:8080 did not return an OpenAI-compatible model list. Check that the URL is its OpenAI-compatible base URL, ending in /v1.",
    },
    {
      case: "a wrong path",
      routes: {},
      tag: "PiModelServerHttpError",
      message:
        "The model server at http://spark.local:8080 answered HTTP 404 when listing models. Check that the URL is its OpenAI-compatible base URL, ending in /v1.",
    },
  ])("reports $case by host", ({ routes, tag, message }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(listModels(routes));
      expect({ tag: error._tag, message: error.message }).toEqual({ tag, message });
    }),
  );

  it.effect("reports a server that does not answer in time", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.flip(listModels({ "/v1/models": () => "hang" as const })),
      );
      yield* TestClock.adjust("5 seconds");
      const error = yield* Fiber.join(fiber);
      expect(error.message).toBe(
        "The model server at http://spark.local:8080 did not list its models within 5 seconds.",
      );
    }),
  );

  it.effect("rejects a URL that is not http or https", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(listModels({}, "spark.local:8080/v1"));
      expect(error._tag).toBe("PiModelServerInvalidUrlError");
    }),
  );
});

describe("makePiModelLoadFollower", () => {
  const providerName = "ankiel-pi";
  const loading: ServerProviderModel = {
    slug: `${providerName}/inkling-2-mini`,
    name: "Inkling 2 Mini",
    isCustom: false,
    capabilities: null,
    loadState: "loading",
  };
  const unreachable = new PiModelServerUnreachableError({ host: "http://spark", cause: "down" });
  type Read = PiModelServerRunningStates | undefined | "fails";
  const states = (state: "starting" | "ready") => new Map([["inkling-2-mini", state] as const]);

  // Each read takes the next scripted answer and repeats the last one.
  const makeFollower = Effect.fnUntraced(function* (script: ReadonlyArray<Read>) {
    let models: ReadonlyArray<ServerProviderModel> = [loading];
    let reads = 0;
    const follower = yield* makePiModelLoadFollower({
      server: {
        providerName,
        readRunning: Effect.suspend(() => {
          const answer = script[Math.min(reads, script.length - 1)];
          reads += 1;
          return answer === "fails" ? Effect.fail(unreachable) : Effect.succeed(answer);
        }),
      },
      getModels: Effect.sync(() => models),
      onRunning: (running) =>
        Effect.sync(() => {
          models = withRunningCatalogLoadStates(models, providerName, running);
        }),
    });
    return {
      follower,
      reads: () => reads,
      loadState: () => models[0]?.loadState,
      probe: () => follower.afterProbe(models),
    };
  });

  it.effect("follows a load a probe saw until the server reports the model ready", () =>
    Effect.gen(function* () {
      const { probe, reads, loadState } = yield* makeFollower([
        states("starting"),
        states("ready"),
      ]);
      yield* probe();
      yield* TestClock.adjust("3 seconds");
      expect([reads(), loadState()]).toEqual([1, "loading"]);
      yield* TestClock.adjust("3 seconds");
      expect([reads(), loadState()]).toEqual([2, "loaded"]);
      yield* TestClock.adjust("1 minute");
      expect(reads()).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("reads nothing when no model is loading", () =>
    Effect.gen(function* () {
      const { follower, reads } = yield* makeFollower([states("starting")]);
      yield* follower.afterProbe([{ ...loading, loadState: "loaded" }]);
      yield* TestClock.adjust("1 minute");
      expect(reads()).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("runs one follower however many probes see the load", () =>
    Effect.gen(function* () {
      const { probe, reads } = yield* makeFollower([states("starting")]);
      yield* probe();
      yield* probe();
      yield* TestClock.adjust("3 seconds");
      yield* probe();
      yield* TestClock.adjust("3 seconds");
      expect(reads()).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("leaves a load to the turn watching it, then follows what the turn left loading", () =>
    Effect.gen(function* () {
      const { follower, probe, reads, loadState } = yield* makeFollower([
        states("starting"),
        states("ready"),
      ]);
      const turnStopped = yield* Deferred.make<void>();
      const watch = yield* follower.watching(Deferred.await(turnStopped)).pipe(Effect.forkScoped);
      yield* probe();
      yield* TestClock.adjust("1 minute");
      expect(reads()).toBe(0);
      yield* Deferred.succeed(turnStopped, undefined);
      yield* Fiber.join(watch);
      yield* TestClock.adjust("6 seconds");
      expect([reads(), loadState()]).toEqual([2, "loaded"]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { case: "a server without /running, for good", script: [undefined], reads: 1 },
    { case: "a server that stops answering", script: ["fails"], reads: 3 },
  ] satisfies ReadonlyArray<{ case: string; script: ReadonlyArray<Read>; reads: number }>)(
    "stops following $case",
    ({ script, reads: expected }) =>
      Effect.gen(function* () {
        const { probe, reads } = yield* makeFollower(script);
        yield* probe();
        yield* TestClock.adjust("1 minute");
        expect(reads()).toBe(expected);
        if (script[0] === undefined) {
          yield* probe();
          yield* TestClock.adjust("1 minute");
          expect(reads()).toBe(expected);
        }
      }).pipe(Effect.scoped),
  );

  it.effect("gives up on a load that never finishes after 15 minutes", () =>
    Effect.gen(function* () {
      const { probe, reads } = yield* makeFollower([states("starting")]);
      yield* probe();
      yield* TestClock.adjust("15 minutes");
      const readsAtLimit = reads();
      yield* TestClock.adjust("1 minute");
      expect(reads()).toBe(readsAtLimit);
      expect(readsAtLimit).toBe(300);
    }).pipe(Effect.scoped),
  );
});
