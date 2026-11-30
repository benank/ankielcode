import type { ProjectId, ProviderInstanceId, ProviderProjectTrust } from "@ankielcode/contracts";
import type * as ProviderAdapter from "@ankielcode/provider-core/server/ProviderAdapter";
import type * as ProviderHost from "@ankielcode/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";

const PI_PROJECT_TRUST_ARGUMENTS = new Set(["--approve", "-a", "--no-approve", "-na"]);

/** The flag Ankiel adds to a Pi launch for a project; null leaves Pi to its own trust rules. */
export type PiProjectTrustFlag = "--approve" | "--no-approve" | null;

/** A trust flag in the instance's launch arguments decides every project, so Ankiel never asks. */
export const hasExplicitPiProjectTrust = (launchArgs: ReadonlyArray<string>): boolean =>
  launchArgs.some((arg) => PI_PROJECT_TRUST_ARGUMENTS.has(arg));

export const piProjectTrustFlag = (trust: ProviderProjectTrust | undefined): PiProjectTrustFlag =>
  trust === "trusted" ? "--approve" : trust === "untrusted" ? "--no-approve" : null;

export const withPiProjectTrustFlag = (
  launchArgs: ReadonlyArray<string>,
  flag: PiProjectTrustFlag,
): ReadonlyArray<string> =>
  flag === null || hasExplicitPiProjectTrust(launchArgs) ? launchArgs : [...launchArgs, flag];

export interface PiProjectTrustContext {
  readonly projectId: ProjectId | null;
  readonly stored: ProviderProjectTrust | undefined;
}

/** The project a Pi folder belongs to and the trust answer stored for this instance there. */
export const readPiProjectTrust = Effect.fn("readPiProjectTrust")(function* (
  host: ProviderHost.ProviderHost["Service"],
  instanceId: ProviderInstanceId,
  cwd: string,
) {
  const projectId = host.projects === undefined ? null : yield* host.projects.idForCwd(cwd);
  if (projectId === null) return { projectId, stored: undefined } satisfies PiProjectTrustContext;
  const settings = yield* host.settings.get.pipe(Effect.orElseSucceed(() => undefined));
  return {
    projectId,
    stored:
      settings?.projectSettingsOverrides[projectId]?.providerInstances?.[instanceId]?.projectTrust,
  } satisfies PiProjectTrustContext;
});

/**
 * Only a person typing in a client can grant trust. Delegated, scheduled, MCP, CLI, server and
 * provider-started messages run with the stored answer, or untrusted without one.
 */
export const isPersonDrivenPiMessage = (
  message: Pick<
    ProviderAdapter.ProviderAdapterV2TurnMessage,
    "createdBy" | "creationSource" | "scheduledTaskId"
  >,
): boolean =>
  message.createdBy === "user" &&
  (message.creationSource === "web" || message.creationSource === "mobile") &&
  message.scheduledTaskId === undefined;

/** What a turn does before its prompt reaches Pi. */
export type PiProjectTrustStep =
  | { readonly type: "run" }
  | { readonly type: "relaunch"; readonly flag: PiProjectTrustFlag }
  | { readonly type: "ask" }
  | { readonly type: "notice"; readonly reason: "undecided" | "no-project" };

/**
 * Pi settles trust once per process, so a process launched before a decision changed is
 * relaunched. `nativeTrusted` is what Pi reported for this process; undefined if it never did.
 */
export function planPiProjectTrust(input: {
  readonly explicitLaunchArgs: boolean;
  readonly projectId: ProjectId | null;
  readonly stored: ProviderProjectTrust | undefined;
  readonly launched: PiProjectTrustFlag;
  readonly nativeTrusted: boolean | undefined;
  readonly personDriven: boolean;
}): PiProjectTrustStep {
  if (input.explicitLaunchArgs) return { type: "run" };
  if (input.projectId === null) {
    return input.nativeTrusted === false
      ? { type: "notice", reason: "no-project" }
      : { type: "run" };
  }
  const wanted = piProjectTrustFlag(input.stored);
  if (wanted !== null) {
    if (input.launched === wanted) return { type: "run" };
    // An unflagged process that Pi already settled the same way needs no relaunch.
    if (input.launched === null) {
      if (wanted === "--approve" && input.nativeTrusted !== false) return { type: "run" };
      if (wanted === "--no-approve" && input.nativeTrusted !== true) return { type: "run" };
    }
    return { type: "relaunch", flag: wanted };
  }
  // A launch flag without a stored answer means the answer was forgotten since this launch.
  if (input.launched !== null) {
    return input.personDriven ? { type: "ask" } : { type: "relaunch", flag: null };
  }
  if (input.nativeTrusted !== false) return { type: "run" };
  return input.personDriven ? { type: "ask" } : { type: "notice", reason: "undecided" };
}
