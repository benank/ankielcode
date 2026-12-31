import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import * as HostProcess from "@ankielcode/shared/HostProcess";
import type { ProviderHost } from "@ankielcode/provider-core/server/ProviderHost";
import type { ProviderAdapterV2TurnInput } from "@ankielcode/provider-core/server/ProviderAdapter";
import * as ToolApprovalReviews from "@ankielcode/provider-core/server/ToolApprovalReviews";
import {
  classifyShellCommand,
  isGitWorkingDirectoryRead,
  shellReadFile,
  sensitivePath,
  isReviewPathWithin,
} from "@ankielcode/provider-core/server/shellCommandSafety";

type Owner = Pick<ProviderAdapterV2TurnInput, "appThread" | "runtimePolicy" | "approvalContext">;
type Tool = { readonly name: string; readonly input: Record<string, unknown> };
type Decision = Pick<ToolApprovalReviews.ToolApprovalReviewResult, "decision">;

const readTarget = ({ name, input }: Tool) => {
  if (
    (name === "shell" || name === "bash") &&
    typeof input.command === "string" &&
    input.cwd === undefined
  ) {
    if (isGitWorkingDirectoryRead(input.command)) return input.workdir;
    if (input.workdir === undefined) return shellReadFile(input.command);
  }
  if (name === "read") {
    if (input.filePath !== undefined && input.path !== undefined && input.path !== input.filePath)
      return undefined;
    return input.filePath ?? input.path;
  }
  if (["glob", "grep", "list", "search"].includes(name)) return input.path;
  return undefined;
};

type ReadGrant = ToolApprovalReviews.TaskGrant & {
  readonly directory?: string | undefined;
  readonly taskScoped?: boolean;
};

export function folderApproval(grant: ReadGrant | undefined) {
  if (!grant?.directory) return undefined;
  return {
    projectApprovalDirectory: grant.directory,
    options: [
      { decision: "cancel", label: "Cancel" },
      { decision: "decline", label: "Decline" },
      ...(grant.taskScoped
        ? [
            {
              decision: "acceptForSession" as const,
              label: "Allow for task and workers",
              warning: `Allow reads in ${grant.directory} and its subfolders. Always approve saves access for this project.`,
            },
          ]
        : []),
      {
        decision: "acceptForProject",
        label: "Always approve",
        warning: `Remember read access to ${grant.directory} and its subfolders for this project.`,
      },
      { decision: "accept", label: "Approve" },
    ],
  } as const;
}

export const makePermissions = Effect.fn("OpenCode.makePermissions")(function* (
  settings: ProviderHost["Service"]["settings"]["get"],
) {
  const reviews = yield* ToolApprovalReviews.ToolApprovalReviews;
  const grantFor = ToolApprovalReviews.makeTaskGrants();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;

  const canShare = (directory: string) => {
    const parent = path.dirname(directory);
    return (
      parent !== path.dirname(parent) &&
      !/^(?:[a-z]:)?\/(?:users|home|volumes)\/[^/]+$/i.test(directory.replaceAll("\\", "/")) &&
      !sensitivePath(directory.replaceAll("\\", "/")) &&
      !isReviewPathWithin(path, directory, home)
    );
  };

  // Resolve the same prompt key even if two workers start in different parts of a repository.
  const folderScope = Effect.fnUntraced(
    function* (directory: string) {
      const canonical = yield* fs.realPath(directory);
      if (!canShare(canonical) || !canShare(directory)) return;
      const parents: string[] = [];
      let repository: string | undefined;
      for (let entry = canonical; canShare(entry); entry = path.dirname(entry)) {
        if (parents.length >= 128) return;
        parents.push(entry);
        if (!repository && (yield* fs.exists(path.join(entry, ".git")))) repository = entry;
      }
      return { canonical, parents, root: repository ?? canonical };
    },
    (effect) => effect.pipe(Effect.catchCause(() => Effect.undefined)),
  );

  const gitRootRead = Effect.fnUntraced(function* (directory: string) {
    const config = path.join(directory, ".git", "config");
    if ((yield* fs.realPath(config)) !== config) return false;
    const info = yield* fs.stat(config);
    if (info.type !== "File" || info.size > 131072n) return false;
    const source = yield* fs.readFileString(config);
    return !/fsmonitor|\[\s*(?:include|filter|diff|submodule)|\bworktree\s*=/i.test(source);
  });

  // OpenCode asks about a directory wildcard even for a single file. Check both the
  // directory and the actual target so a symlink in the checkout cannot extend trust.
  const checkRead = Effect.fnUntraced(
    function* (
      root: string,
      resources: readonly string[],
      target: string,
      tool: Tool,
      external?: string,
    ) {
      const ask = { decision: "ask" } as const;
      if (!path.isAbsolute(root)) return ask;
      const pattern = tool.name === "glob" ? tool.input.pattern : tool.input.include;
      if (
        pattern !== undefined &&
        (typeof pattern !== "string" ||
          path.isAbsolute(pattern) ||
          pattern.split(/[\\/]/).includes("..") ||
          sensitivePath(pattern.replaceAll("\\", "/")))
      )
        return ask;
      const checkout = yield* fs.realPath(root);
      if (path.dirname(checkout) === checkout) return ask;
      // A saved folder is a path, so a replacement symlink must not redirect a grant.
      if (external && external !== checkout) return ask;
      if ((tool.name === "shell" || tool.name === "bash") && tool.input.workdir !== undefined) {
        if (target !== root || !(yield* gitRootRead(checkout))) return ask;
      }
      const directories = resources.map((resource) => resource.replace(/[\\/]\*$/, ""));
      for (const entry of [...directories, target]) {
        if (!path.isAbsolute(entry) || /[*?]/.test(entry) || !isReviewPathWithin(path, root, entry))
          return ask;
        const resolved = entry === root ? checkout : yield* fs.realPath(entry);
        if (!isReviewPathWithin(path, checkout, resolved)) return ask;
        if (external && [entry, resolved].some((file) => sensitivePath(file.replaceAll("\\", "/"))))
          return ask;
      }
      return { decision: "allow" } as const;
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => ({ decision: "ask" }) as const)),
  );

  return (
    owner: Owner,
    goal: string,
    action: string,
    resources: readonly string[],
    tool: Tool | undefined,
  ) => {
    const policy = owner.runtimePolicy;
    if (!ToolApprovalReviews.canReview(policy) || !policy.cwd) return {};
    if (action === "external_directory" && resources.length > 0) {
      const grant = grantFor(
        owner,
        action,
        tool ? { resources, name: tool.name, input: tool.input } : resources,
      );
      if (!tool) return { grant };
      const input = readTarget(tool);
      if (typeof input !== "string" || !input.trim()) return { grant };
      const target = path.isAbsolute(input) ? input : `${policy.cwd}${path.sep}${input}`;
      const review =
        policy.projectReadRoot && isReviewPathWithin(path, policy.projectReadRoot, target)
          ? checkRead(policy.projectReadRoot, resources, target, tool)
          : undefined;
      const projectId = owner.appThread.projectId;
      const directory =
        resources.length === 1 ? resources[0]?.match(/^(.*)[\\/]\*$/)?.[1] : undefined;
      if (
        !projectId ||
        !directory ||
        !path.isAbsolute(directory) ||
        path.dirname(directory) === directory ||
        directory.length > 4096 ||
        /[*?]/.test(directory) ||
        !isReviewPathWithin(path, directory, target)
      )
        return { grant, review };

      let active: ToolApprovalReviews.TaskGrant | undefined;
      let approvedDirectory: string | undefined;
      let remembered = false;
      const readGrant: ReadGrant = {
        get taskScoped() {
          return active !== undefined;
        },
        get directory() {
          return approvedDirectory;
        },
        approved: () => remembered || active?.approved() === true,
        remember: () => active?.remember(),
        release: () => active?.release(),
        waitForPrompt: Effect.gen(function* () {
          const scope = yield* folderScope(directory);
          if (scope) {
            active = grantFor(
              owner,
              "folder-read",
              scope.root,
              scope.parents.slice(scope.parents.indexOf(scope.root) + 1),
            );
            if (active) yield* active.waitForPrompt;
            // Recheck the request after any earlier prompt. The filesystem and saved
            // permissions may both have changed while the worker was waiting.
            const checked = yield* checkRead(
              directory,
              resources,
              target,
              tool,
              scope.canonical,
            ).pipe(Effect.catchDefect(() => Effect.succeed({ decision: "ask" } as const)));
            if (checked.decision === "allow") {
              approvedDirectory = scope.root;
              remembered = yield* settings.pipe(
                Effect.map(
                  (snapshot) =>
                    snapshot.projectReadApprovals[projectId]?.some((root) =>
                      scope.parents.includes(root),
                    ) === true,
                ),
                Effect.catchCause(() => Effect.succeed(false)),
              );
              return;
            }
            active?.release();
          }
          active = grant;
          if (active) yield* active.waitForPrompt;
        }),
      };
      return { grant: readGrant, review };
    }
    if (!tool) return {};
    const shell = (action === "shell" || action === "bash") && tool.name === action;
    const lookup =
      ["webfetch", "websearch", "codesearch", "code_search"].includes(action) &&
      action.replace("_", "") === tool.name.replace("_", "");
    const command = tool.input.command;
    if (shell) {
      if (typeof command !== "string" || !command.trim()) return {};
      if (classifyShellCommand(command).safe) return { safe: true };
    } else {
      const edit =
        action === "edit" &&
        ["edit", "write", "patch", "apply_patch", "multiedit"].includes(tool.name);

      if ((!edit && !lookup) || !Object.keys(tool.input).length) return {};
    }
    const grant = shell
      ? grantFor(owner, action, { ...tool.input, description: undefined })
      : undefined;
    if (!goal.trim() || (policy.interactionMode === "plan" && !lookup)) return { grant };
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
      review: Effect.Effect<Decision> | undefined,
      grant: ToolApprovalReviews.TaskGrant | undefined,
      shown: () => boolean,
      respond: (
        decision: ToolApprovalReviews.ToolApprovalReviewResult["decision"],
      ) => Effect.Effect<void>,
    ) {
      const result: Effect.Effect<Decision> = review ?? Effect.succeed({ decision: "ask" });
      const fiber = yield* result.pipe(
        Effect.catchDefect(() => Effect.succeed({ decision: "ask" } as const)),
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
