import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import type { ProviderAdapterV2TurnInput } from "@ankielcode/provider-core/server/ProviderAdapter";
import * as ToolApprovalReviews from "@ankielcode/provider-core/server/ToolApprovalReviews";
import { classifyShellCommand } from "@ankielcode/provider-core/server/shellCommandSafety";

type Owner = Pick<ProviderAdapterV2TurnInput, "appThread" | "runtimePolicy" | "approvalContext">;
export const makePermissions = Effect.fn("OpenCode.makePermissions")(function* () {
  const reviews = yield* ToolApprovalReviews.ToolApprovalReviews;
  const grantFor = ToolApprovalReviews.makeTaskGrants();

  return (
    owner: Owner,
    goal: string,
    action: string,
    resources: readonly string[],
    tool: { readonly name: string; readonly input: Record<string, unknown> } | undefined,
  ) => {
    const policy = owner.runtimePolicy;
    if (!ToolApprovalReviews.canReview(policy) || !policy.cwd) return {};
    if (action === "external_directory" && resources.length > 0) {
      return { grant: grantFor(owner, action, resources) };
    }
    if (!tool) return {};
    const shell = (action === "shell" || action === "bash") && tool.name === action;
    const command = tool.input.command;
    if (shell) {
      if (typeof command !== "string" || !command.trim()) return {};
      if (classifyShellCommand(command).safe) return { safe: true };
    } else if (
      action !== "edit" ||
      policy.interactionMode === "plan" ||
      !["edit", "write", "apply_patch", "multiedit"].includes(tool.name) ||
      !Object.keys(tool.input).length
    ) {
      return {};
    }
    const grant = shell
      ? grantFor(owner, action, { ...tool.input, description: undefined })
      : undefined;
    if (!goal.trim() || policy.interactionMode === "plan") return { grant };
    const review = ToolApprovalReviews.reviewCompleteCall(reviews.review, {
      userPrompt: goal,
      cwd: policy.cwd,
      toolName: shell ? "bash" : tool.name,
      toolInput: tool.input,
    });
    return { grant, review };
  };
});

// An OpenCode connection multiplexes many sessions. Model latency must never hold its event lock.
export function makePendingReviews<T>(scope: Scope.Scope, lock: Semaphore.Semaphore) {
  const pending = new Map<string, { turn: T; sessionId: string; fiber: Fiber.Fiber<void> }>();
  const cancel = (id: string) => {
    const entry = pending.get(id);
    if (entry && pending.delete(id)) entry.fiber.interruptUnsafe();
  };
  return {
    pending,
    cancel,
    finish(turn: T) {
      for (const [id, entry] of pending) if (entry.turn === turn) cancel(id);
    },
    start: Effect.fnUntraced(function* (
      id: string,
      sessionId: string,
      turn: T,
      review: Effect.Effect<ToolApprovalReviews.ToolApprovalReviewResult> | undefined,
      grant: ToolApprovalReviews.TaskGrant | undefined,
      shown: () => boolean,
      respond: (
        decision: ToolApprovalReviews.ToolApprovalReviewResult["decision"],
      ) => Effect.Effect<void>,
    ) {
      const result: Effect.Effect<Pick<ToolApprovalReviews.ToolApprovalReviewResult, "decision">> =
        review ?? Effect.succeed({ decision: "ask" });
      const fiber = yield* result.pipe(
        Effect.tap(({ decision }) =>
          decision === "ask" && grant ? grant.waitForPrompt : Effect.void,
        ),
        Effect.flatMap(({ decision }) =>
          lock.withPermit(
            Effect.suspend(() => {
              if (!pending.delete(id)) return Effect.void;
              return respond(decision);
            }),
          ),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (!shown()) grant?.release();
          }),
        ),
        Effect.forkIn(scope),
      );
      pending.set(id, { turn, sessionId, fiber });
    }),
  };
}
