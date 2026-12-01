import { assert, describe, it } from "@effect/vitest";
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
});
