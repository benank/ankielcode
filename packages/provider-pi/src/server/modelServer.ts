import type {
  ProviderInstanceId,
  ServerProviderModel,
  ServerProviderModelLoadState,
} from "@ankielcode/contracts";
import { isClefDecisionModel } from "@ankielcode/provider-core/server/decisionModelClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const LISTING_TIMEOUT_MS = 5_000;
const RUNNING_TIMEOUT_MS = 3_000;
const FOLLOW_INTERVAL = "3 seconds";
const FOLLOW_LIMIT_MS = 15 * 60_000;
const FOLLOW_MAX_FAILED_READS = 3;
const DEFAULT_CONTEXT_WINDOW = 32_768;
const DEFAULT_MAX_TOKENS = 16_384;
// Pi requires an API key for providers that define models; keyless servers ignore it.
export const PI_MODEL_SERVER_PLACEHOLDER_KEY = "ankiel-no-key";

/** A model as Pi's `registerProvider` takes it. */
export interface PiModelServerModelDefinition {
  readonly id: string;
  readonly name: string;
  readonly reasoning: boolean;
  readonly input: ReadonlyArray<"text" | "image">;
  readonly cost: {
    readonly input: 0;
    readonly output: 0;
    readonly cacheRead: 0;
    readonly cacheWrite: 0;
  };
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly compat?: Readonly<Record<string, unknown>>;
  readonly thinkingLevelMap?: Readonly<Record<string, string | null>>;
}

export interface PiModelServerModel {
  readonly definition: PiModelServerModelDefinition;
  readonly loadState?: ServerProviderModelLoadState;
}

/** llama-swap's `/running` process states, by model id. Stopped models are absent. */
export type PiModelServerRunningStates = ReadonlyMap<string, "starting" | "ready" | "stopping">;

/** The Pi provider name for an instance's model server: stable across renames, and not one of Pi's. */
const piModelServerProviderName = (instanceId: ProviderInstanceId) => `ankiel-${instanceId}`;

const positiveInteger = (value: unknown) =>
  Predicate.isNumber(value) && Number.isInteger(value) && value > 0 ? value : undefined;

const field = (input: unknown, key: string): unknown =>
  Predicate.isObject(input) ? (input as Record<string, unknown>)[key] : undefined;

const plainObject = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  Predicate.isObject(value) && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

function inputModalities(value: unknown): ReadonlyArray<"text" | "image"> | undefined {
  if (!Array.isArray(value) || !value.includes("text")) return undefined;
  return value.includes("image") ? ["text", "image"] : ["text"];
}

function thinkingLevelMap(value: unknown): Readonly<Record<string, string | null>> | undefined {
  const entries = plainObject(value);
  if (entries === undefined) return undefined;
  return Object.values(entries).every((level) => level === null || Predicate.isString(level))
    ? (entries as Record<string, string | null>)
    : undefined;
}

function loadStateFromListing(entry: unknown): ServerProviderModelLoadState | undefined {
  switch (field(field(entry, "status"), "value")) {
    case "loaded":
      return "loaded";
    case "loading":
    case "starting":
      return "loading";
    case "unloaded":
      return "unloaded";
    default:
      return undefined;
  }
}

/**
 * Maps one entry of an OpenAI-compatible `/models` listing to a Pi model. Admins tune Pi through
 * `meta.llamaswap.pi`; only model-shape fields pass, never where or how requests are sent.
 */
function modelFromListingEntry(entry: unknown): PiModelServerModel | undefined {
  const id = field(entry, "id");
  if (!Predicate.isString(id) || id.trim() === "") return undefined;
  const meta = field(entry, "meta");
  const name = field(entry, "name");
  const contextWindow =
    positiveInteger(field(entry, "context_length")) ??
    positiveInteger(field(entry, "context_window")) ??
    positiveInteger(field(entry, "max_model_len")) ??
    positiveInteger(field(meta, "n_ctx")) ??
    DEFAULT_CONTEXT_WINDOW;
  const vision =
    field(field(entry, "capabilities"), "vision") === true ||
    inputModalities(field(field(entry, "architecture"), "input_modalities"))?.includes("image") ===
      true;
  const overrides = field(field(meta, "llamaswap"), "pi");
  const overrideReasoning = field(overrides, "reasoning");
  const overrideContextWindow = positiveInteger(field(overrides, "contextWindow"));
  const compat = plainObject(field(overrides, "compat"));
  const levels = thinkingLevelMap(field(overrides, "thinkingLevelMap"));
  const window = overrideContextWindow ?? contextWindow;
  const loadState = loadStateFromListing(entry);
  return {
    definition: {
      id,
      name: Predicate.isString(name) && name.trim() !== "" ? name.trim() : id,
      reasoning: Predicate.isBoolean(overrideReasoning) ? overrideReasoning : false,
      input: inputModalities(field(overrides, "input")) ?? (vision ? ["text", "image"] : ["text"]),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: window,
      maxTokens:
        positiveInteger(field(overrides, "maxTokens")) ??
        Math.min(DEFAULT_MAX_TOKENS, Math.floor(window / 4)),
      ...(compat === undefined ? {} : { compat }),
      ...(levels === undefined ? {} : { thinkingLevelMap: levels }),
    },
    ...(loadState === undefined ? {} : { loadState }),
  };
}

/** Decision models like Clef-Flash answer typed questions, so Pi never chats with them. */
export const isPiDecisionModel = (model: PiModelServerModel) =>
  isClefDecisionModel(model.definition.id);

/** Undefined when the body is not an OpenAI-compatible model listing. */
export function parseModelServerListing(
  body: unknown,
): ReadonlyArray<PiModelServerModel> | undefined {
  const data = field(body, "data");
  if (!Array.isArray(data)) return undefined;
  const models: Array<PiModelServerModel> = [];
  const seen = new Set<string>();
  for (const entry of data) {
    const model = modelFromListingEntry(entry);
    if (model === undefined) return undefined;
    if (seen.has(model.definition.id)) continue;
    seen.add(model.definition.id);
    models.push(model);
  }
  return models;
}

/** Undefined when the body is not llama-swap's `{ running: [...] }`. */
export function parseModelServerRunning(body: unknown): PiModelServerRunningStates | undefined {
  const running = field(body, "running");
  if (!Array.isArray(running)) return undefined;
  const states = new Map<string, "starting" | "ready" | "stopping">();
  for (const entry of running) {
    const model = field(entry, "model");
    const state = field(entry, "state");
    if (
      Predicate.isString(model) &&
      (state === "starting" || state === "ready" || state === "stopping")
    ) {
      states.set(model, state);
    }
  }
  return states;
}

/** A stopping or absent process no longer serves the model. */
function loadStateFromRunning(
  running: PiModelServerRunningStates,
  modelId: string,
): ServerProviderModelLoadState {
  switch (running.get(modelId)) {
    case "starting":
      return "loading";
    case "ready":
      return "loaded";
    default:
      return "unloaded";
  }
}

// `/running` lists every process, so it outranks the listing, which reports "loaded" while starting.
export const withRunningLoadStates = (
  models: ReadonlyArray<PiModelServerModel>,
  running: PiModelServerRunningStates,
): ReadonlyArray<PiModelServerModel> =>
  models.map((model) => ({
    ...model,
    loadState: loadStateFromRunning(running, model.definition.id),
  }));

/** Refreshes the load state of each model a snapshot lists from `providerName`'s server. */
export const withRunningCatalogLoadStates = (
  models: ReadonlyArray<ServerProviderModel>,
  providerName: string,
  running: PiModelServerRunningStates,
): ReadonlyArray<ServerProviderModel> =>
  models.map((model) =>
    model.slug.startsWith(`${providerName}/`)
      ? {
          ...model,
          loadState: loadStateFromRunning(running, model.slug.slice(providerName.length + 1)),
        }
      : model,
  );

/** Startup phase key clients show while the model server loads a turn's model. */
export const PI_MODEL_LOAD_PHASE = "model-load";

/**
 * What one `/running` read means for a turn awaiting its model: the phase to show, and whether
 * the model is ready so watching can stop. Before the server sees the request, or while another
 * model stops to make room, the model is absent or stopping, which shows no phase.
 */
export function modelLoadStep(
  running: PiModelServerRunningStates,
  modelId: string,
): { readonly phase: typeof PI_MODEL_LOAD_PHASE | undefined; readonly ready: boolean } {
  const state = running.get(modelId);
  return {
    phase: state === "starting" ? PI_MODEL_LOAD_PHASE : undefined,
    ready: state === "ready",
  };
}

export interface PiModelLoadFollower {
  /** Follows a load a status probe saw, unless a turn already watches one. */
  readonly afterProbe: (models: ReadonlyArray<ServerProviderModel>) => Effect.Effect<void>;
  /** Wraps a turn's load watcher; if it ends with a model still loading, follows that load. */
  readonly watching: <A, E, R>(watch: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

/**
 * Keeps a load that no turn watches (another client's, or a turn stopped mid-load) from reading
 * "loading" until the next probe: reads `/running` until nothing is starting, then stops.
 */
export const makePiModelLoadFollower = Effect.fn("makePiModelLoadFollower")(function* (input: {
  readonly server: Pick<PiModelServer, "providerName" | "readRunning">;
  readonly getModels: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly onRunning: (running: PiModelServerRunningStates) => Effect.Effect<void>;
}) {
  const scope = yield* Effect.scope;
  let turnWatchers = 0;
  let following = false;
  let serverReportsRunning = true;

  const followLoad = Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + FOLLOW_LIMIT_MS;
    let failedReads = 0;
    while (failedReads < FOLLOW_MAX_FAILED_READS && (yield* Clock.currentTimeMillis) < deadline) {
      yield* Effect.sleep(FOLLOW_INTERVAL);
      if (turnWatchers > 0) return;
      const running = yield* input.server.readRunning.pipe(Effect.option);
      if (Option.isNone(running)) {
        failedReads += 1;
        continue;
      }
      if (running.value === undefined) {
        serverReportsRunning = false;
        return;
      }
      failedReads = 0;
      yield* input.onRunning(running.value);
      if (!Array.from(running.value.values()).includes("starting")) return;
    }
  });

  const follow = Effect.suspend(() => {
    if (following || turnWatchers > 0 || !serverReportsRunning) return Effect.void;
    following = true;
    return followLoad.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          following = false;
        }),
      ),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  });

  const afterProbe = (models: ReadonlyArray<ServerProviderModel>) =>
    models.some(
      (model) =>
        model.loadState === "loading" && model.slug.startsWith(`${input.server.providerName}/`),
    )
      ? follow
      : Effect.void;

  return {
    afterProbe,
    watching: (watch) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          turnWatchers += 1;
        }),
        () => watch,
        () =>
          Effect.sync(() => {
            turnWatchers -= 1;
          }).pipe(Effect.andThen(input.getModels), Effect.flatMap(afterProbe)),
      ),
  } satisfies PiModelLoadFollower;
});

/** Protocol and host only: paths and query strings can carry credentials. */
function displayHost(url: URL): string {
  return `${url.protocol}//${url.host}`;
}

export class PiModelServerInvalidUrlError extends Schema.TaggedError<PiModelServerInvalidUrlError>()(
  "PiModelServerInvalidUrlError",
  {},
) {
  override get message(): string {
    return "The model server URL is not a valid http:// or https:// URL.";
  }
}

export class PiModelServerUnreachableError extends Schema.TaggedError<PiModelServerUnreachableError>()(
  "PiModelServerUnreachableError",
  { host: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Couldn't reach the model server at ${this.host}. Check that it is running and reachable from the machine running Ankiel Code's server.`;
  }
}

export class PiModelServerTimeoutError extends Schema.TaggedError<PiModelServerTimeoutError>()(
  "PiModelServerTimeoutError",
  { host: Schema.String, timeoutMs: Schema.Number },
) {
  override get message(): string {
    return `The model server at ${this.host} did not list its models within ${this.timeoutMs / 1000} seconds.`;
  }
}

export class PiModelServerRejectedKeyError extends Schema.TaggedError<PiModelServerRejectedKeyError>()(
  "PiModelServerRejectedKeyError",
  { host: Schema.String, status: Schema.Number },
) {
  override get message(): string {
    return `The model server at ${this.host} rejected the API key (HTTP ${this.status}). Check the model server API key in this Pi provider's settings.`;
  }
}

export class PiModelServerHttpError extends Schema.TaggedError<PiModelServerHttpError>()(
  "PiModelServerHttpError",
  { host: Schema.String, status: Schema.Number },
) {
  override get message(): string {
    return `The model server at ${this.host} answered HTTP ${this.status} when listing models. Check that the URL is its OpenAI-compatible base URL, ending in /v1.`;
  }
}

export class PiModelServerListingError extends Schema.TaggedError<PiModelServerListingError>()(
  "PiModelServerListingError",
  { host: Schema.String },
) {
  override get message(): string {
    return `The model server at ${this.host} did not return an OpenAI-compatible model list. Check that the URL is its OpenAI-compatible base URL, ending in /v1.`;
  }
}

export class PiModelServerModelUnavailableError extends Schema.TaggedError<PiModelServerModelUnavailableError>()(
  "PiModelServerModelUnavailableError",
  { model: Schema.String, host: Schema.String },
) {
  override get message(): string {
    return `The model server at ${this.host} does not list "${this.model}". Choose one of its models, or refresh this Pi provider if the model was just added.`;
  }
}

export type PiModelServerError =
  | PiModelServerInvalidUrlError
  | PiModelServerUnreachableError
  | PiModelServerTimeoutError
  | PiModelServerRejectedKeyError
  | PiModelServerHttpError
  | PiModelServerListingError;

export interface PiModelServer {
  readonly providerName: string;
  /** The OpenAI-compatible base URL Pi sends completions to. */
  readonly baseUrl: string;
  readonly host: string;
  readonly apiKey: string;
  /** Load states come from `/running` when the server has it, else from the listing. */
  readonly listModels: Effect.Effect<ReadonlyArray<PiModelServerModel>, PiModelServerError>;
  /** Undefined when the server has no llama-swap `/running` endpoint. */
  readonly readRunning: Effect.Effect<
    PiModelServerRunningStates | undefined,
    PiModelServerUnreachableError | PiModelServerTimeoutError
  >;
}

/** Undefined when the instance has no model server configured. */
export const makePiModelServer = Effect.fn("makePiModelServer")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly url: string;
  readonly apiKey: string;
}) {
  if (input.url.trim() === "") return undefined;
  const client = yield* HttpClient.HttpClient;
  const parsed = URL.parse(input.url.trim());
  const valid = parsed?.protocol === "http:" || parsed?.protocol === "https:";
  // Pi appends request paths to this, so a query string or embedded credentials cannot ride along.
  const baseUrl = valid ? `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}` : "";
  const host = valid ? displayHost(parsed) : "";
  // llama-swap serves `/running` at the server root, beside `/v1`.
  const rootUrl = baseUrl.replace(/\/v1$/, "");

  const getJson = (url: string, timeoutMs: number) => {
    const request = HttpClientRequest.get(url);
    return client
      .execute(input.apiKey === "" ? request : HttpClientRequest.bearerToken(request, input.apiKey))
      .pipe(
        Effect.flatMap((response) =>
          response.status >= 200 && response.status < 300
            ? response.json.pipe(
                Effect.map((body) => ({ status: response.status, body })),
                Effect.orElseSucceed(() => ({ status: response.status, body: undefined })),
              )
            : Effect.succeed({ status: response.status, body: undefined }),
        ),
        Effect.mapError((cause) => new PiModelServerUnreachableError({ host, cause })),
        Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () => Effect.fail(new PiModelServerTimeoutError({ host, timeoutMs })),
        }),
      );
  };

  const readRunning = getJson(`${rootUrl}/running`, RUNNING_TIMEOUT_MS).pipe(
    Effect.map(({ body }) => parseModelServerRunning(body)),
    Effect.withSpan("PiModelServer.readRunning"),
  );

  const listModels = Effect.gen(function* () {
    if (!valid) return yield* new PiModelServerInvalidUrlError();
    const { status, body } = yield* getJson(`${baseUrl}/models`, LISTING_TIMEOUT_MS);
    if (status === 401 || status === 403) {
      return yield* new PiModelServerRejectedKeyError({ host, status });
    }
    if (status < 200 || status >= 300) return yield* new PiModelServerHttpError({ host, status });
    const models = parseModelServerListing(body);
    if (models === undefined) return yield* new PiModelServerListingError({ host });
    if (models.length === 0 || !models.some((model) => model.loadState !== undefined)) {
      return models;
    }
    const running = yield* readRunning.pipe(Effect.orElseSucceed(() => undefined));
    return running === undefined ? models : withRunningLoadStates(models, running);
  }).pipe(Effect.withSpan("PiModelServer.listModels"));

  return {
    providerName: piModelServerProviderName(input.instanceId),
    baseUrl,
    host,
    apiKey: input.apiKey,
    listModels,
    readRunning,
  } satisfies PiModelServer;
});
