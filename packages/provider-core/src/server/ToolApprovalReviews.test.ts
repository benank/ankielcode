import { assert, describe, it } from "@effect/vitest";
import { ProjectId, RunId, type OrchestrationV2AppThread } from "@ankielcode/contracts";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";

import * as ToolApprovalReviews from "./ToolApprovalReviews.ts";

const request = { userPrompt: "", cwd: "/repo", toolName: "bash", toolInput: {} };

describe("ToolApprovalReviews", () => {
  it.effect("asks until a reviewer registers, and again once its scope closes", () =>
    Effect.gen(function* () {
      const reviews = yield* ToolApprovalReviews.ToolApprovalReviews;
      assert.deepInclude(yield* reviews.review(request), { decision: "ask", tier: "fail_closed" });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* reviews.register(() =>
            Effect.succeed({ decision: "allow", tier: "ast", latencyMs: 0 }),
          );
          assert.deepInclude(yield* reviews.review(request), { decision: "allow" });
        }),
      );
      assert.deepInclude(yield* reviews.review(request), { decision: "ask" });
    }).pipe(Effect.provide(ToolApprovalReviews.layer)),
  );
  it.effect("fails closed on missing, oversized, or broken review inputs", () =>
    Effect.gen(function* () {
      const allow = () =>
        Effect.succeed({ decision: "allow", tier: "local_http", latencyMs: 1 } as const);
      const call = {
        ...request,
        userPrompt: "check the project",
        toolInput: { command: "npm test" },
      };
      for (const input of [
        request,
        { ...call, toolInput: { command: "x".repeat(12_000) } },
        { ...call, userPrompt: "x".repeat(4001) },
      ]) {
        assert.equal((yield* ToolApprovalReviews.reviewCompleteCall(allow, input)).decision, "ask");
      }
      assert.equal(
        (yield* ToolApprovalReviews.reviewCompleteCall(() => Effect.die("unavailable"), call))
          .decision,
        "ask",
      );
      assert.equal((yield* ToolApprovalReviews.reviewCompleteCall(allow, call)).decision, "allow");
    }),
  );

  it.effect(
    "queues identical prompts and shares only explicit task grants within one workspace",
    () =>
      Effect.gen(function* () {
        const grants = ToolApprovalReviews.makeTaskGrants();
        const turn = {
          approvalContext: { runId: RunId.make("parent"), userPrompt: "test" },
          appThread: { projectId: ProjectId.make("project") } as OrchestrationV2AppThread,
          runtimePolicy: { cwd: "/repo", runtimeMode: "auto", interactionMode: "default" } as const,
        };
        const command = { command: "npm test" };
        const first = grants(turn, "shell", command)!;
        const second = grants(turn, "shell", command)!;
        yield* first.waitForPrompt;
        const waiting = yield* second.waitForPrompt.pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        assert.isUndefined(waiting.pollUnsafe());
        first.release();
        yield* Fiber.join(waiting);
        assert.isFalse(second.approved());
        const third = grants(turn, "shell", command)!;
        const next = yield* third.waitForPrompt.pipe(Effect.forkScoped({ startImmediately: true }));
        assert.isUndefined(next.pollUnsafe());
        second.remember();
        yield* Fiber.join(next);
        assert.isTrue(third.approved());
        assert.isFalse(grants(turn, "shell", { command: "npm test --other" })!.approved());
        assert.isFalse(grants(turn, "external_directory", command)!.approved());
        assert.isFalse(
          grants(
            { ...turn, runtimePolicy: { ...turn.runtimePolicy, cwd: "/other" } },
            "shell",
            command,
          )!.approved(),
        );
        assert.isFalse(
          grants(
            { ...turn, approvalContext: { ...turn.approvalContext, runId: RunId.make("next") } },
            "shell",
            command,
          )!.approved(),
        );
        assert.isFalse(ToolApprovalReviews.makeTaskGrants()(turn, "shell", command)!.approved());
        assert.isUndefined(
          grants(
            { ...turn, runtimePolicy: { ...turn.runtimePolicy, runtimeMode: "approval-required" } },
            "shell",
            command,
          ),
        );
        assert.isUndefined(
          grants(
            { ...turn, runtimePolicy: { ...turn.runtimePolicy, approvalPolicy: "always" } },
            "shell",
            command,
          ),
        );
      }),
  );
});
