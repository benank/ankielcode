import { assert, describe, it } from "@effect/vitest";

import { claudeAccountSubscriptionType } from "./claudeAccountConfig.ts";
import { claudeSubscriptionLabel, resolveClaudeSubscriptionType } from "./ClaudeProvider.ts";

describe("claudeAccountSubscriptionType", () => {
  it("derives the tier from ~/.claude.json organizationType and rate-limit tier", () => {
    assert.strictEqual(
      claudeAccountSubscriptionType({
        organizationType: "claude_pro",
        organizationRateLimitTier: "default_claude_ai",
        userRateLimitTier: null,
      }),
      "pro",
    );
    assert.strictEqual(
      claudeAccountSubscriptionType({
        organizationType: "claude_max",
        organizationRateLimitTier: "default_claude_max_20x",
        userRateLimitTier: null,
      }),
      "max20",
    );
    assert.strictEqual(
      claudeAccountSubscriptionType({
        organizationType: "claude_max",
        organizationRateLimitTier: "default_claude_max_5x",
        userRateLimitTier: null,
      }),
      "max5",
    );
    assert.strictEqual(
      claudeAccountSubscriptionType({
        organizationType: "claude_max",
        organizationRateLimitTier: "default_claude_max_5x",
        userRateLimitTier: "default_claude_max_20x",
      }),
      "max20",
    );
    assert.strictEqual(
      claudeAccountSubscriptionType({
        organizationType: "claude_max",
        organizationRateLimitTier: null,
        userRateLimitTier: null,
      }),
      "max",
    );
    assert.strictEqual(claudeAccountSubscriptionType({ organizationType: "claude_free" }), "free");
    assert.strictEqual(claudeAccountSubscriptionType({ organizationType: "claude_team" }), "team");
    assert.strictEqual(
      claudeAccountSubscriptionType({ organizationType: "claude_enterprise" }),
      "enterprise",
    );
    assert.isUndefined(claudeAccountSubscriptionType({ organizationType: "claude_api" }));
    assert.isUndefined(claudeAccountSubscriptionType(undefined));
  });
});

describe("resolveClaudeSubscriptionType", () => {
  it("prefers synced ~/.claude.json organizationType over stale Keychain SDK fields (Ultra to Pro)", () => {
    assert.strictEqual(
      resolveClaudeSubscriptionType({
        accountSubscriptionType: "Claude Ultra",
        usageSubscriptionType: "max",
        accountConfigSubscriptionType: "pro",
      }),
      "pro",
    );
    assert.strictEqual(
      resolveClaudeSubscriptionType({
        accountSubscriptionType: "Claude Ultra",
        usageSubscriptionType: "max",
        accountConfigSubscriptionType: "max5",
      }),
      "max5",
    );
    assert.strictEqual(
      resolveClaudeSubscriptionType({
        accountSubscriptionType: "Claude Pro",
        usageSubscriptionType: "pro",
        accountConfigSubscriptionType: "max20",
      }),
      "max20",
    );
  });

  it("preserves Claude Ultra and specific Max tiers when usage or config only reports generic max", () => {
    assert.strictEqual(
      resolveClaudeSubscriptionType({
        accountSubscriptionType: "Claude Ultra",
        usageSubscriptionType: "max",
      }),
      "Claude Ultra",
    );
    assert.strictEqual(
      resolveClaudeSubscriptionType({
        accountSubscriptionType: "Claude Ultra",
        usageSubscriptionType: "max",
        accountConfigSubscriptionType: "max",
      }),
      "Claude Ultra",
    );
    assert.strictEqual(
      resolveClaudeSubscriptionType({
        accountSubscriptionType: "max20",
        usageSubscriptionType: "max",
      }),
      "max20",
    );
    assert.strictEqual(
      resolveClaudeSubscriptionType({
        accountSubscriptionType: "claude_max_20x_subscription",
        usageSubscriptionType: "max",
      }),
      "claude_max_20x_subscription",
    );
    assert.strictEqual(
      resolveClaudeSubscriptionType({
        accountSubscriptionType: "max5",
        usageSubscriptionType: "max",
      }),
      "max5",
    );
  });

  it("prefers the live usage subscription when the plan family changes without account config", () => {
    assert.strictEqual(
      resolveClaudeSubscriptionType({
        accountSubscriptionType: "Claude Ultra",
        usageSubscriptionType: "pro",
      }),
      "pro",
    );
    assert.strictEqual(
      resolveClaudeSubscriptionType({
        accountSubscriptionType: "pro",
        usageSubscriptionType: "max",
      }),
      "max",
    );
    assert.strictEqual(
      resolveClaudeSubscriptionType({
        accountSubscriptionType: "max5",
        usageSubscriptionType: "max20",
      }),
      "max20",
    );
  });

  it("falls back cleanly when sources are absent or blank", () => {
    assert.strictEqual(
      resolveClaudeSubscriptionType({
        accountSubscriptionType: "Claude Ultra",
        usageSubscriptionType: null,
      }),
      "Claude Ultra",
    );
    assert.strictEqual(
      resolveClaudeSubscriptionType({
        accountSubscriptionType: "",
        usageSubscriptionType: "pro",
      }),
      "pro",
    );
    assert.isUndefined(
      resolveClaudeSubscriptionType({
        accountSubscriptionType: undefined,
        usageSubscriptionType: null,
      }),
    );
  });
});

describe("claudeSubscriptionLabel", () => {
  it("normalizes all Claude CLI and account config tier names", () => {
    assert.strictEqual(claudeSubscriptionLabel("Claude Ultra"), "Ultra");
    assert.strictEqual(claudeSubscriptionLabel("claude_ultra_subscription"), "Ultra");
    assert.strictEqual(claudeSubscriptionLabel("max20"), "Ultra");
    assert.strictEqual(claudeSubscriptionLabel("max_20x"), "Ultra");
    assert.strictEqual(claudeSubscriptionLabel("Claude Max 20x"), "Ultra");
    assert.strictEqual(claudeSubscriptionLabel("claude_max_20x_subscription"), "Ultra");

    assert.strictEqual(claudeSubscriptionLabel("Claude Max"), "Max");
    assert.strictEqual(claudeSubscriptionLabel("max"), "Max");
    assert.strictEqual(claudeSubscriptionLabel("max5"), "Max");
    assert.strictEqual(claudeSubscriptionLabel("max_5x"), "Max");
    assert.strictEqual(claudeSubscriptionLabel("Claude Max 5x"), "Max");
    assert.strictEqual(claudeSubscriptionLabel("claude_max_5x_subscription"), "Max");

    assert.strictEqual(claudeSubscriptionLabel("Claude Pro"), "Pro");
    assert.strictEqual(claudeSubscriptionLabel("claude_pro"), "Pro");
    assert.strictEqual(claudeSubscriptionLabel("pro"), "Pro");

    assert.strictEqual(claudeSubscriptionLabel("Claude Free"), "Free");
    assert.strictEqual(claudeSubscriptionLabel("Claude Team"), "Team");
    assert.strictEqual(claudeSubscriptionLabel("Claude Enterprise"), "Enterprise");
  });
});
