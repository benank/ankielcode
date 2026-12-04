import type {
  BackgroundScope,
  ChatAttachment,
  ProjectId,
  ProviderApprovalOption,
  ProviderInstanceId,
  ProviderProjectTrust,
  ServerSettings,
  ServerSettingsError,
} from "@ankielcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { ProviderCompatibilityLookup } from "./compatibility.ts";
import type { ProviderCredentialError } from "./errors.ts";

export interface ProviderHostPaths {
  readonly cwd: string;
  readonly baseDir: string;
  readonly stateDir: string;
  readonly providerStatusCacheDir: string;
  /** Where chat attachments are stored; agents that sandbox file reads must be granted it. */
  readonly attachmentsDir: string;
}

export interface ProviderCredentials {
  /** Instances whose bindings are equal share these credentials. */
  readonly binding: { readonly owner: "ankiel"; readonly key: string };
  readonly get: Effect.Effect<Option.Option<Uint8Array>, ProviderCredentialError>;
  readonly set: (credentials: Uint8Array) => Effect.Effect<void, ProviderCredentialError>;
  readonly remove: Effect.Effect<void, ProviderCredentialError>;
}

export class ProviderHost extends Context.Service<
  ProviderHost,
  {
    readonly paths: ProviderHostPaths;
    readonly settings: {
      readonly get: Effect.Effect<ServerSettings, ServerSettingsError>;
      /** Runs `use` on a settings snapshot that no settings write can change until it finishes. */
      readonly withSnapshot: <A, E, R>(
        use: (settings: ServerSettings) => Effect.Effect<A, E, R>,
      ) => Effect.Effect<A, E | ServerSettingsError, R>;
      readonly changes: Stream.Stream<ServerSettings>;
      /** Changes buffered from the moment the scoped subscription is acquired. */
      readonly subscribe: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
    };
    readonly shouldRunBackgroundWork: (scope: BackgroundScope) => Effect.Effect<boolean>;
    /** Completes once server startup finishes; first provider checks wait for it. */
    readonly awaitServerReady?: Effect.Effect<void>;
    /** Absolute attachment path, or null if the ID does not resolve inside attachmentsDir. */
    readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
    readonly resolveExtractedTextPath?: (path: string) => Effect.Effect<string | undefined>;
    /**
     * Counts a running agent for local server discovery, so listeners carrying its
     * ANKIEL_THREAD_ID show under its thread. Call the returned function when it stops.
     */
    readonly trackAgent?: () => () => void;
    readonly credentials: (
      namespace: string,
      bindingId: string,
    ) => Effect.Effect<ProviderCredentials>;
    /** A driver declares its minimum version in the policy and asks here, not in a constant. */
    readonly compatibility: ProviderCompatibilityLookup;
    /** Absent where the host keeps no projects; drivers then treat every folder as project-less. */
    readonly projects?: {
      /** The project whose folder or worktree `cwd` is, or null. */
      readonly idForCwd: (cwd: string) => Effect.Effect<ProjectId | null>;
      /** Stores a person's trust answer in the project's override for `instanceId`. */
      readonly setProviderProjectTrust: (
        projectId: ProjectId,
        instanceId: ProviderInstanceId,
        trust: ProviderProjectTrust,
      ) => Effect.Effect<void, ServerSettingsError>;
    };
  }
>()("@ankielcode/provider-core/server/ProviderHost") {}

const defaultCommandApprovalOptions = [
  { decision: "accept", label: "Approve" },
  { decision: "acceptForSession", label: "Always allow this session" },
  { decision: "decline", label: "Decline" },
  { decision: "cancel", label: "Cancel" },
] satisfies ReadonlyArray<ProviderApprovalOption>;

export const projectCommandApproval = Effect.fnUntraced(function* (
  settings: ProviderHost["Service"]["settings"]["get"] | undefined,
  projectId: ProjectId | null | undefined,
  command: string | null | undefined,
  options: ReadonlyArray<ProviderApprovalOption> = defaultCommandApprovalOptions,
) {
  if (
    !settings ||
    projectId == null ||
    !command?.trim() ||
    !options.some((option) => option.decision === "accept")
  ) {
    return { approved: false } as const;
  }
  const approved = yield* settings.pipe(
    Effect.map(
      (settings) => settings.projectCommandApprovals[projectId]?.includes(command) === true,
    ),
    Effect.orElseSucceed(() => false),
  );
  const afterApprovals =
    options.findLastIndex((option) => option.decision.startsWith("accept")) + 1;
  const fields = {
    projectApprovalCommand: command,
    options: options.toSpliced(afterApprovals, 0, {
      decision: "acceptForProject",
      label: "Always approve in this project",
    }),
  };
  return { approved, fields };
});

export function shellLauncherScript(command: string, args: ReadonlyArray<string>) {
  if (
    /^(?:\/(?:usr\/)?bin\/)?(?:bash|zsh|sh)$/.test(command) &&
    args.length === 2 &&
    (args[0] === "-lc" || args[0] === "-c")
  ) {
    return args[1];
  }
  return undefined;
}
