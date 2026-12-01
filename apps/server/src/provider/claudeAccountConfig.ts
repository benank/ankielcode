import * as HostProcess from "@ankielcode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const OptionalNullableString = Schema.optional(Schema.NullOr(Schema.String));

const OauthAccountSchema = Schema.Struct({
  organizationUuid: Schema.optional(Schema.String),
  accountUuid: Schema.optional(Schema.Unknown),
  emailAddress: OptionalNullableString,
  organizationType: OptionalNullableString,
  organizationRateLimitTier: OptionalNullableString,
  userRateLimitTier: OptionalNullableString,
});

export type ClaudeOauthAccount = typeof OauthAccountSchema.Type;

const Config = Schema.Struct({
  oauthAccount: Schema.optional(OauthAccountSchema),
});

const readConfig = Effect.fn("claudeAccountConfig.readConfig")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(file).pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound" ? Effect.succeed("{}") : Effect.fail(error),
    }),
    Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Config))),
  );
});

export const readClaudeOauthAccount = (accountConfigPath: string) =>
  readConfig(accountConfigPath).pipe(
    Effect.map((config) => config.oauthAccount),
    Effect.orElseSucceed(() => undefined),
  );

export const readClaudeOrganizationId = (accountConfigPath: string) =>
  readClaudeOauthAccount(accountConfigPath).pipe(
    Effect.map((account) => account?.organizationUuid?.trim() || undefined),
  );

function claudeMaxTierFromRateLimitTier(
  tier: string | null | undefined,
): "max5" | "max20" | undefined {
  const normalized = tier?.toLowerCase().replace(/[\s_-]+/g, "");
  if (!normalized) return undefined;
  if (normalized.includes("max20")) return "max20";
  if (normalized.includes("max5")) return "max5";
  return undefined;
}

/**
 * Derives the claude.ai subscription type from `~/.claude.json`'s synced `oauthAccount`.
 * `organizationType` and the rate-limit tier fields update when Claude CLI syncs `/api/oauth/profile`,
 * whereas Keychain OAuth tokens and `planDisplayName` can remain stale after a plan change.
 */
export function claudeAccountSubscriptionType(
  account:
    | Pick<
        ClaudeOauthAccount,
        "organizationType" | "organizationRateLimitTier" | "userRateLimitTier"
      >
    | undefined,
): string | undefined {
  const normalizedOrgType = account?.organizationType?.toLowerCase().replace(/[\s_-]+/g, "");
  if (!normalizedOrgType) return undefined;

  switch (normalizedOrgType) {
    case "claudefree":
    case "free":
      return "free";
    case "claudepro":
    case "pro":
      return "pro";
    case "claudeteam":
    case "team":
      return "team";
    case "claudeenterprise":
    case "enterprise":
      return "enterprise";
    case "claudemax":
    case "max":
      return (
        claudeMaxTierFromRateLimitTier(account?.userRateLimitTier) ??
        claudeMaxTierFromRateLimitTier(account?.organizationRateLimitTier) ??
        "max"
      );
    default:
      return undefined;
  }
}

export const claudeAccountConfigPath = Effect.fn("claudeAccountConfigPath")(function* (
  configDir: string | undefined,
) {
  const path = yield* Path.Path;
  return configDir
    ? path.join(configDir, ".claude.json")
    : path.join(yield* HostProcess.HomeDirectory, ".claude.json");
});
