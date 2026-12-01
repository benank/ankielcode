import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

import type { ToolReviewRequest } from "./decisionModelClient.ts";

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
