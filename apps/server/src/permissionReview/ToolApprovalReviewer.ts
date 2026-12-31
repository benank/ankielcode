import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  type ModelSelection,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  settingsSecretLiteral,
} from "@ankielcode/contracts";
import {
  buildToolReviewState,
  type DecisionModelError,
  isClefDecisionModel,
  listOpenAiCompatibleModels,
  pickReviewModel,
  type ReviewModelCandidate,
  reviewWithChatCompletion,
  reviewWithClef,
} from "@ankielcode/provider-core/server/decisionModelClient";
import { classifyShellCommand } from "@ankielcode/provider-core/server/shellCommandSafety";
import * as ToolApprovalReviews from "@ankielcode/provider-core/server/ToolApprovalReviews";
import {
  findLocalModelServerProviders,
  type LocalModelServerProvider,
  isInvestigatingReviewer,
  permissionReviewFallbackModelSelections,
} from "@ankielcode/shared/serverSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Equal from "effect/Equal";
import { HttpClient } from "effect/http";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { makeScriptReader } from "./ScriptContext.ts";

type Verdict = Omit<ToolApprovalReviews.ToolApprovalReviewResult, "latencyMs">;

export class ToolApprovalReviewer extends Context.Service<
  ToolApprovalReviewer,
  {
    readonly review: (
      request: ToolApprovalReviews.ToolApprovalReviewRequest,
    ) => Effect.Effect<ToolApprovalReviews.ToolApprovalReviewResult>;
  }
>()("@ankielcode/server/permissionReview/ToolApprovalReviewer") {}

const SHELL_TOOLS = new Set(["bash", "sh", "zsh"]);
const MODEL_LISTING_TTL_MS = 60_000;
const MODEL_RETRY_MS = 60_000;
// Provider CLIs can take minutes; the user sees nothing while a review runs.
const CANDIDATE_TIMEOUT = Duration.seconds(30);
const INVESTIGATION_TIMEOUT = Duration.seconds(90);
const REVIEW_BUDGET = Duration.seconds(135);

const shellCommandOf = (toolName: string, toolInput: unknown) => {
  if (!SHELL_TOOLS.has(toolName) || typeof toolInput !== "object" || toolInput === null) {
    return undefined;
  }
  const command = (toolInput as { readonly command?: unknown }).command;
  return typeof command === "string" ? command : undefined;
};

const failClosed = (reason: string): Verdict => ({ decision: "ask", tier: "fail_closed", reason });

const joinBase = (baseUrl: string) => baseUrl.trim().replace(/\/+$/, "");

/** Pi lists a model server's models as `ankiel-<instance>/<id>`; the server knows only `<id>`. */
const modelIdOnServer = (selection: ModelSelection) => {
  const prefix = `ankiel-${selection.instanceId}/`;
  return selection.model.startsWith(prefix)
    ? selection.model.slice(prefix.length)
    : selection.model;
};

// A Clef server answers at `<base>/systemone`; llama-swap only passes it through `/upstream/<model>`.
const clefEndpoints = (baseUrl: string, model: string) => {
  const base = joinBase(baseUrl);
  const origin = URL.parse(base)?.origin;
  return [`${base}/systemone`, ...(origin ? [`${origin}/upstream/${model}/v1/systemone`] : [])];
};

const reviewOnServer = Effect.fn("ToolApprovalReviewer.reviewOnServer")(function* (
  server: LocalModelServerProvider,
  model: string,
  request: ToolApprovalReviews.ToolApprovalReviewRequest,
) {
  const apiKey = settingsSecretLiteral(server.apiKey ?? undefined) || undefined;
  const state = buildToolReviewState(request);
  if (!isClefDecisionModel(model)) {
    const review = yield* reviewWithChatCompletion({
      baseUrl: joinBase(server.baseUrl),
      model,
      prompt: state,
      disableThinking: true,
      ...(apiKey ? { apiKey } : {}),
    });
    return { ...review, tier: "local_http", model } satisfies Verdict;
  }
  const [first, ...rest] = clefEndpoints(server.baseUrl, model);
  const ask = (endpoint: string) =>
    reviewWithClef({ endpoint, model, state, riskFlags: true, ...(apiKey ? { apiKey } : {}) });
  const verdict = yield* rest.reduce(
    (attempt, endpoint) =>
      attempt.pipe(
        Effect.catchTags({
          DecisionModelError: (error) =>
            error.status === 404 ? ask(endpoint) : Effect.fail(error),
        }),
      ),
    ask(first!),
  );
  return {
    decision: verdict.decision === "uncertain" ? "ask" : verdict.decision,
    tier: "clef_decision",
    reason: verdict.reason,
    model,
    confidence: verdict.confidence,
  } satisfies Verdict;
});

// Stage, host and status only: the cause can hold the request, and with it the bearer key.
const logDecisionModelFailure = (message: string) => (error: DecisionModelError) =>
  Effect.logDebug(message, { stage: error.stage, host: error.host, status: error.status });

const make = Effect.gen(function* () {
  const readScripts = yield* makeScriptReader;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const httpClient = yield* HttpClient.HttpClient;
  const listings = new Map<
    string,
    { readonly expiresAt: number; readonly models: ReadonlyArray<ReviewModelCandidate> }
  >();

  const listModels = Effect.fnUntraced(function* (server: LocalModelServerProvider) {
    const key = `${server.instanceId}\u0000${server.baseUrl}`;
    const now = yield* Clock.currentTimeMillis;
    const cached = listings.get(key);
    if (cached !== undefined && cached.expiresAt > now) return cached.models;
    const apiKey = settingsSecretLiteral(server.apiKey ?? undefined) || undefined;
    // A down server is cached empty too, so it costs one listing timeout per minute, not per call.
    const models = yield* listOpenAiCompatibleModels({
      baseUrl: joinBase(server.baseUrl),
      ...(apiKey ? { apiKey } : {}),
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.tapError(logDecisionModelFailure("Permission review could not list models.")),
      Effect.orElseSucceed((): ReadonlyArray<ReviewModelCandidate> => []),
    );
    listings.set(key, { expiresAt: now + MODEL_LISTING_TTL_MS, models });
    return models;
  });

  const retryAfter = new Map<string, number>();
  const onServer = Effect.fnUntraced(function* (
    server: LocalModelServerProvider,
    model: string,
    request: ToolApprovalReviews.ToolApprovalReviewRequest,
  ) {
    const key = `${server.instanceId}\u0000${server.baseUrl}\u0000${model}`;
    if ((retryAfter.get(key) ?? 0) > (yield* Clock.currentTimeMillis)) return undefined;
    return yield* reviewOnServer(server, model, request).pipe(
      Effect.tap(() => Effect.sync(() => retryAfter.delete(key))),
      Effect.tapError((error) =>
        error.stage === "timeout"
          ? Clock.currentTimeMillis.pipe(
              Effect.map((now) => retryAfter.set(key, now + MODEL_RETRY_MS)),
            )
          : Effect.void,
      ),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.tapError(logDecisionModelFailure("Permission review on a model server failed.")),
      Effect.orElseSucceed(() => undefined),
    );
  });

  const isUsable =
    (snapshots: ReadonlyArray<ServerProvider>) =>
    (instanceId: ProviderInstanceId, driver: ProviderDriverKind, model: string) => {
      const provider = snapshots.find((candidate) => candidate.instanceId === instanceId);
      if (
        provider === undefined ||
        provider.driver !== driver ||
        !provider.enabled ||
        !provider.installed ||
        provider.auth.status === "unauthenticated" ||
        provider.status === "error" ||
        !isProviderAvailable(provider) ||
        !isProviderTextGenerationCapable(provider)
      ) {
        return false;
      }
      const listed = provider.models.find((candidate) => candidate.slug === model);
      return listed !== undefined && listed.supportsTextGeneration !== false;
    };

  const decide = Effect.fnUntraced(function* (
    request: ToolApprovalReviews.ToolApprovalReviewRequest,
    needsInspection: boolean,
  ) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    if (settings === undefined) return failClosed("Could not read the permission review settings.");
    // Preserve the last uncertain verdict if the next reviewer is unavailable.
    let unsure: Verdict | undefined;
    const servers = findLocalModelServerProviders(settings.providerInstances);
    const pinned = settings.permissionReviewModelSelection;
    const pinnedServer =
      pinned === null
        ? undefined
        : servers.find((server) => server.instanceId === pinned.instanceId);

    const local =
      !needsInspection &&
      (!request.scripts ||
        request.scripts.reduce((total, file) => total + file.content.length, 0) <= 12_000);
    if (local && pinned !== null && pinnedServer !== undefined) {
      const verdict = yield* onServer(pinnedServer, modelIdOnServer(pinned), request);
      if (verdict !== undefined && verdict.decision !== "ask") return verdict;
      unsure = verdict;
    } else if (local && pinned === null) {
      for (const server of servers) {
        const model = pickReviewModel(yield* listModels(server));
        if (model === undefined) continue;
        const verdict = yield* onServer(server, model, request);
        // A small local model's "ask" or Clef's "uncertain" escalates to a stronger reviewer.
        if (verdict !== undefined && verdict.decision !== "ask") return verdict;
        if (verdict !== undefined) unsure ??= verdict;
      }
    }

    const snapshots = yield* registry.listInstances.pipe(
      Effect.flatMap((instances) =>
        Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot),
      ),
    );
    // A pinned model-server model already failed over HTTP; through TextGeneration it would spawn Pi.
    const candidates = permissionReviewFallbackModelSelections(
      settings,
      isUsable(snapshots),
    ).filter(
      (selection) =>
        pinnedServer === undefined ||
        selection.instanceId !== pinned?.instanceId ||
        selection.model !== pinned.model,
    );
    for (const modelSelection of candidates) {
      const investigate = isInvestigatingReviewer(modelSelection.model);
      if (needsInspection && !investigate) continue;
      const review = yield* textGeneration
        .reviewToolApproval({ ...request, modelSelection, investigate })
        .pipe(
          Effect.timeoutOrElse({
            duration: investigate ? INVESTIGATION_TIMEOUT : CANDIDATE_TIMEOUT,
            orElse: () => Effect.fail("timeout" as const),
          }),
          Effect.tapError((error) =>
            Effect.logDebug("Permission review model failed.", {
              instanceId: modelSelection.instanceId,
              model: modelSelection.model,
              failure: typeof error === "string" ? error : error._tag,
            }),
          ),
          Effect.orElseSucceed(() => undefined),
        );
      if (review !== undefined) {
        const verdict = {
          ...review,
          tier: "llm_fallback",
          model: modelSelection.model,
        } satisfies Verdict;
        if (review.decision !== "ask" || investigate) return verdict;
        unsure = verdict;
      }
    }
    return unsure ?? failClosed("No permission reviewer could decide.");
  });

  const review = Effect.fn("ToolApprovalReviewer.review")(function* (
    request: ToolApprovalReviews.ToolApprovalReviewRequest,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    const verdict = yield* Effect.gen(function* () {
      const command = shellCommandOf(request.toolName, request.toolInput);
      if (command === undefined) return yield* decide(request, false);
      if (classifyShellCommand(command).safe)
        return { decision: "allow", tier: "ast" } satisfies Verdict;
      const input = request.toolInput as Record<string, unknown>;
      const workdir = input.workdir ?? input.cwd;
      const scripts = yield* readScripts(request.cwd, command, workdir);
      if (scripts === "blocked") return failClosed("Script is outside the permitted source files.");
      if (scripts === "inspect") return yield* decide(request, true);
      if (!scripts.length) return yield* decide(request, false);
      const result = yield* decide({ ...request, scripts }, false);
      if (result.decision === "allow") {
        const current = yield* readScripts(request.cwd, command, workdir);
        if (!Equal.equals(current, scripts)) return failClosed("Script changed during review.");
      }
      return result;
    }).pipe(
      Effect.timeoutOrElse({
        duration: REVIEW_BUDGET,
        orElse: () => Effect.succeed(failClosed("The permission review ran out of time.")),
      }),
    );
    // An unsure reviewer ends like no reviewer: the person decides. Its model and reason stay.
    const result: ToolApprovalReviews.ToolApprovalReviewResult = {
      ...verdict,
      ...(verdict.decision === "ask"
        ? {
            tier: "fail_closed",
            ...(verdict.tier === "fail_closed" ? {} : { askedBy: verdict.tier }),
          }
        : {}),
      latencyMs: (yield* Clock.currentTimeMillis) - startedAt,
    };
    // Never the tool input or keys: the reason is the reviewer's one sentence, capped.
    yield* Effect.logInfo("Permission review decided.", {
      tier: result.tier,
      decision: result.decision,
      toolName: request.toolName,
      model: result.model,
      confidence: result.confidence,
      latencyMs: result.latencyMs,
      reason: result.reason?.slice(0, 300),
    });
    return result;
  });

  return ToolApprovalReviewer.of({ review });
});

export const layer = Layer.effect(ToolApprovalReviewer, make);

/** Hands the reviewer to provider adapters, which are built before it exists. */
export const layerRegistration = Layer.effectDiscard(
  Effect.gen(function* () {
    const reviewer = yield* ToolApprovalReviewer;
    const reviews = yield* ToolApprovalReviews.ToolApprovalReviews;
    yield* reviews.register(reviewer.review);
  }),
).pipe(Layer.provide(layer));
