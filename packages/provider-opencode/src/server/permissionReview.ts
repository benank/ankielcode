import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import type * as Semaphore from "effect/Semaphore";
import type { ProviderAdapterV2TurnInput } from "@ankielcode/provider-core/server/ProviderAdapter";
import * as ToolApprovalReviews from "@ankielcode/provider-core/server/ToolApprovalReviews";
import {
  classifyShellCommand,
  sensitivePath,
  isReviewPathWithin,
} from "@ankielcode/provider-core/server/shellCommandSafety";

type Owner = Pick<ProviderAdapterV2TurnInput, "appThread" | "runtimePolicy" | "approvalContext">;
type Tool = { readonly name: string; readonly input: Record<string, unknown> };
type Decision = Pick<ToolApprovalReviews.ToolApprovalReviewResult, "decision">;

const readTarget = ({ name, input }: Tool) => {
  if (name === "read") {
    if (input.filePath !== undefined && input.path !== undefined && input.path !== input.filePath)
      return undefined;
    return input.filePath ?? input.path;
  }
  if (["glob", "grep", "list", "search"].includes(name)) return input.path;
  return undefined;
};

export const makePermissions = Effect.fn("OpenCode.makePermissions")(function* () {
  const reviews = yield* ToolApprovalReviews.ToolApprovalReviews;
  const grantFor = ToolApprovalReviews.makeTaskGrants();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  // OpenCode asks about a directory wildcard even for a single file. Check both the
  // directory and the actual target so a symlink in the checkout cannot extend trust.
  const projectRead = Effect.fnUntraced(
    function* (root: string, resources: readonly string[], target: string, tool: Tool) {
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
      const directories = resources.map((resource) => resource.replace(/[\\/]\*$/, ""));
      for (const entry of [...directories, target]) {
        if (!path.isAbsolute(entry) || /[*?]/.test(entry) || !isReviewPathWithin(path, root, entry))
          return ask;
        if (!isReviewPathWithin(path, checkout, yield* fs.realPath(entry))) return ask;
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
      if (!tool || !policy.projectReadRoot) return { grant };
      const target = readTarget(tool);
      if (typeof target === "string" && target.trim())
        return {
          grant,
          review: projectRead(
            policy.projectReadRoot,
            resources,
            path.isAbsolute(target) ? target : `${policy.cwd}${path.sep}${target}`,
            tool,
          ),
        };
      return { grant };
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
