import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

import type {
  ProviderAdapterV2RuntimePolicy,
  ProviderAdapterV2TurnInput,
} from "./ProviderAdapter.ts";
import { isCompleteReviewInput, type ToolReviewRequest } from "./decisionModelClient.ts";

export type ToolApprovalReviewRequest = ToolReviewRequest;

export type ToolApprovalReviewTier = "ast" | "clef_decision" | "local_http" | "llm_fallback";

export interface ToolApprovalReviewResult {
  readonly decision: "allow" | "deny" | "ask";
  readonly tier: ToolApprovalReviewTier | "fail_closed";
  /** The reviewer that answered "ask" when `tier` is "fail_closed"; unset when none answered. */
  readonly askedBy?: ToolApprovalReviewTier;
  readonly reason?: string;
  readonly model?: string;
  readonly confidence?: number;
  readonly latencyMs: number;
}

type Review = (request: ToolApprovalReviewRequest) => Effect.Effect<ToolApprovalReviewResult>;

const noReviewer: ToolApprovalReviewResult = {
  decision: "ask",
  tier: "fail_closed",
  reason: "No permission reviewer is running.",
  latencyMs: 0,
};

/**
 * Where provider adapters reach the server's permission reviewer. The reviewer needs text
 * generation, which needs the provider registry that builds the adapters, so it registers here
 * once it exists instead of being a layer dependency. The default always answers "ask".
 */
export class ToolApprovalReviews extends Context.Reference<{
  readonly register: (review: Review) => Effect.Effect<void, never, Scope.Scope>;
  readonly review: Review;
}>("@ankielcode/provider-core/server/ToolApprovalReviews", {
  defaultValue: () => ({ register: () => Effect.void, review: () => Effect.succeed(noReviewer) }),
}) {}

export const layer = Layer.effect(
  ToolApprovalReviews,
  Effect.gen(function* () {
    const current = yield* Ref.make<Review | undefined>(undefined);
    return {
      register: Effect.fn("ToolApprovalReviews.register")(function* (review: Review) {
        yield* Effect.acquireRelease(Ref.set(current, review), () => Ref.set(current, undefined));
      }),
      review: Effect.fn("ToolApprovalReviews.review")(function* (request) {
        const review = yield* Ref.get(current);
        if (review !== undefined) return yield* review(request);
        yield* Effect.logWarning(
          "Auto mode asked about a tool call: no permission reviewer is running.",
        );
        return noReviewer;
      }),
    };
  }),
);

export interface TaskGrant {
  readonly approved: () => boolean;
  readonly remember: () => void;
  readonly waitForPrompt: Effect.Effect<void>;
  readonly release: () => void;
}

export const taskOption = {
  decision: "acceptForSession",
  label: "Allow for task and workers",
  warning: "Allow this exact request for this task and its workers in the same workspace.",
} as const;

/** Scoped to one adapter instance. Eviction can only cause another prompt. */
export function makeTaskGrants() {
  const grants = new Set<string>();
  const prompts = new Map<string, Deferred.Deferred<void>>();
  return (
    turn: Pick<ProviderAdapterV2TurnInput, "runtimePolicy" | "appThread" | "approvalContext">,
    action: string,
    request: unknown,
    coveredBy: readonly string[] = [],
  ): TaskGrant | undefined => {
    const { approvalContext, runtimePolicy: policy } = turn;
    if (!approvalContext || !canReview(policy) || !policy.cwd || !turn.appThread.projectId)
      return undefined;
    const resource = JSON.stringify(request);
    if (!resource || resource.length > 12_000) return undefined;
    const keyFor = (resource: string) =>
      JSON.stringify([
        approvalContext.runId,
        turn.appThread.projectId,
        policy.cwd,
        policy.interactionMode,
        policy.workspace?.extraRoots,
        action,
        resource,
      ]);
    const key = keyFor(resource);
    const keys = [key, ...coveredBy.map((parent) => keyFor(JSON.stringify(parent)))];
    const approved = () => keys.some((candidate) => grants.has(candidate));
    let owned: Deferred.Deferred<void> | undefined;
    const release = () => {
      if (!owned) return;
      prompts.delete(key);
      Deferred.doneUnsafe(owned, Effect.void);
      owned = undefined;
    };
    return {
      // Only a task-wide answer clears siblings. A one-time answer lets the next worker ask.
      waitForPrompt: Effect.gen(function* () {
        while (!approved()) {
          const peer = keys
            .map((candidate) => prompts.get(candidate))
            .find((entry) => entry !== undefined);
          if (!peer) {
            owned = Deferred.makeUnsafe<void>();
            prompts.set(key, owned);
            return;
          }
          yield* Deferred.await(peer);
        }
      }),
      release,
      approved,
      remember: () => {
        if (grants.size >= 1024) grants.delete(grants.values().next().value!);
        grants.add(key);
        release();
      },
    };
  };
}

export function canReview(policy: ProviderAdapterV2RuntimePolicy) {
  return (
    policy.runtimeMode === "auto" &&
    policy.approvalPolicy === undefined &&
    policy.sandboxPolicy === undefined
  );
}

export function reviewGoal(turn: ProviderAdapterV2TurnInput) {
  return (
    turn.approvalContext?.userPrompt ??
    (turn.message.createdBy === "user" && !turn.message.senderThreadId
      ? turn.message.text.slice(turn.inlineContextLength ?? 0)
      : "")
  );
}

export function reviewCompleteCall(review: Review, request: ToolReviewRequest) {
  return Effect.suspend(() =>
    isCompleteReviewInput(request) ? review(request) : Effect.succeed(noReviewer),
  ).pipe(Effect.catchDefect(() => Effect.succeed(noReviewer)));
}
