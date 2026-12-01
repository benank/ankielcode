import { assert, describe, it } from "@effect/vitest";

import { resolveClaudeSubscriptionType } from "./ClaudeProvider.ts";

describe("resolveClaudeSubscriptionType", () => {
  it("prefers the live usage subscription when the plan family changes (e.g. Ultra to Pro)", () => {
    assert.strictEqual(resolveClaudeSubscriptionType("max20", "pro"), "pro");
    assert.strictEqual(resolveClaudeSubscriptionType("claude_max_20x_subscription", "pro"), "pro");
    assert.strictEqual(resolveClaudeSubscriptionType("max5", "pro"), "pro");
    assert.strictEqual(resolveClaudeSubscriptionType("pro", "max"), "max");
    assert.strictEqual(resolveClaudeSubscriptionType("max20", "free"), "free");
    assert.strictEqual(resolveClaudeSubscriptionType("pro", "team"), "team");
  });

  it("preserves specific Max tiers when get_usage reports generic max", () => {
    assert.strictEqual(resolveClaudeSubscriptionType("max20", "max"), "max20");
    assert.strictEqual(
      resolveClaudeSubscriptionType("claude_max_20x_subscription", "max"),
      "claude_max_20x_subscription",
    );
    assert.strictEqual(resolveClaudeSubscriptionType("max5", "max"), "max5");
    assert.strictEqual(
      resolveClaudeSubscriptionType("claude_max_5x_subscription", "max"),
      "claude_max_5x_subscription",
    );
  });

  it("prefers a more specific usage tier over an older account tier", () => {
    assert.strictEqual(resolveClaudeSubscriptionType("max5", "max20"), "max20");
    assert.strictEqual(resolveClaudeSubscriptionType("max20", "max5"), "max5");
  });

  it("falls back when either source is absent or blank", () => {
    assert.strictEqual(resolveClaudeSubscriptionType("max20", null), "max20");
    assert.strictEqual(resolveClaudeSubscriptionType("max20", undefined), "max20");
    assert.strictEqual(resolveClaudeSubscriptionType("max20", "  "), "max20");
    assert.strictEqual(resolveClaudeSubscriptionType(undefined, "pro"), "pro");
    assert.strictEqual(resolveClaudeSubscriptionType("", "pro"), "pro");
    assert.isUndefined(resolveClaudeSubscriptionType(undefined, null));
  });
});
