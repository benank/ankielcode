import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  RunId,
  type OrchestrationV2AppThread,
} from "@ankielcode/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { folderApproval, makePermissions } from "./permissionReview.ts";

const files = Layer.merge(
  Path.layer,
  FileSystem.layerNoop({
    realPath: (file) => Effect.succeed(file.replace("/repo/director/link", "/outside")),
    exists: (file) => Effect.succeed(file === "/repo/director/.git"),
    stat: () => Effect.succeed({ type: "File", size: 32n } as FileSystem.File.Info),
    readFileString: () => Effect.succeed("[core]"),
  }),
);

const owner = {
  approvalContext: { runId: RunId.make("parent"), userPrompt: "Inspect Director" },
  appThread: { projectId: ProjectId.make("project") } as OrchestrationV2AppThread,
  runtimePolicy: { cwd: "/workspace", runtimeMode: "auto", interactionMode: "default" } as const,
};

it.effect(
  "shares a folder read across concurrent tools and descendants only after task approval",
  () =>
    Effect.gen(function* () {
      const permissions = yield* makePermissions(Effect.succeed(DEFAULT_SERVER_SETTINGS));
      const ask = (dir: string, name: string, input: Record<string, unknown>, turn = owner) =>
        permissions(turn, "Inspect Director", "external_directory", [dir + "/*"], { name, input })
          .grant!;
      const root = "/repo/director";
      const sub = root + "/research";
      const first = ask(root, "glob", { path: root, pattern: "**/*" });
      yield* first.waitForPrompt;
      assert.equal(folderApproval(first)?.projectApprovalDirectory, root);
      const read = ask(root, "read", { path: root + "/README.md" });
      const child = ask(sub, "read", { filePath: sub + "/notes.md" }, { ...owner });
      const pending = yield* Effect.all([read.waitForPrompt, child.waitForPrompt], {
        concurrency: "unbounded",
      }).pipe(Effect.forkScoped({ startImmediately: true }));
      assert.isUndefined(pending.pollUnsafe());
      first.remember();
      yield* Fiber.join(pending);
      assert.isTrue(read.approved());
      assert.isTrue(child.approved());
      const next = ask(sub, "grep", { path: sub, pattern: "camera" });
      yield* next.waitForPrompt;
      assert.isTrue(next.approved());
      for (const command of [
        "git log --stat -n 50",
        "git status --short && git branch -a",
        'git log --format="=== %h %ad %s ===%n%b" --date=short -- Sources/DirectorLumix',
      ]) {
        const git = ask(root, "shell", { command, workdir: root });
        yield* git.waitForPrompt;
        assert.isTrue(git.approved(), command);
      }
      for (const command of [
        "cat /repo/director/file",
        "ls -la /repo/director",
        "head -n 10 /repo/director/file",
      ]) {
        const file = ask(root, "bash", { command });
        yield* file.waitForPrompt;
        assert.isTrue(file.approved(), command);
      }
      for (const other of [
        ...[
          "git log --output=x",
          "git log -- ../outside",
          "git log > file",
          "git -C ../other status",
          "git status && cat link",
          "git branch new",
        ].map((command) => ask(root, "shell", { command, workdir: root })),
        ask("/repo", "read", { path: "/repo" }),
        ask(root + "-other", "read", { path: root + "-other" }),
        ask(root, "read", { path: "/outside" }),
        ask(root, "read", { path: root + "/.env" }),
        ask(root, "read", { path: root + "/link" }),
        ask(root + "/link", "read", { path: root + "/link/file" }),
        ask(root, "glob", { path: root, pattern: "../*" }),
        ask(root, "grep", { path: root, include: "**/.env" }),
        ask(root, "shell", { command: "cat /repo/director/link" }),
        ask(root, "shell", { command: "cat /repo/director/file /outside" }),
        ask(root, "shell", { command: "cat /repo/director/file > x" }),
        ask(root, "edit", { path: root + "/README.md" }),
        ask(
          root,
          "read",
          { path: root },
          { ...owner, approvalContext: { ...owner.approvalContext, runId: RunId.make("new") } },
        ),
      ]) {
        yield* other.waitForPrompt;
        assert.isFalse(other.approved());
        other.release();
      }
    }).pipe(Effect.provide(files)),
);

it.effect(
  "rechecks saved project folder approval after waiting, on restart and after revocation",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project");
      const root = "/repo/director";
      let roots: string[] = [];
      const settings = Effect.sync(() => ({
        ...DEFAULT_SERVER_SETTINGS,
        projectReadApprovals: { [projectId]: roots },
      }));
      const ask = (
        permissions: Effect.Success<ReturnType<typeof makePermissions>>,
        dir: string,
        project = projectId,
      ) =>
        permissions(
          { ...owner, appThread: { ...owner.appThread, projectId: project } },
          "Inspect Director",
          "external_directory",
          [dir + "/*"],
          { name: "read", input: { path: dir + "/README.md" } },
        ).grant!;
      const permissions = yield* makePermissions(settings);
      const oneTime = ask(permissions, root);
      yield* oneTime.waitForPrompt;
      oneTime.release();
      const first = ask(permissions, root + "/Tests");
      yield* first.waitForPrompt;
      assert.isFalse(first.approved());
      assert.equal(folderApproval(first)?.projectApprovalDirectory, root);
      const child = ask(permissions, root + "/Sources/Camera");
      const pending = yield* child.waitForPrompt.pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      assert.isUndefined(pending.pollUnsafe());
      roots = [root];
      first.release();
      yield* Fiber.join(pending);
      assert.isTrue(child.approved());
      child.release();
      const restarted = yield* makePermissions(settings);
      const after = ask(restarted, root + "/Tests");
      yield* after.waitForPrompt;
      assert.isTrue(after.approved());
      after.release();
      const other = ask(restarted, root, ProjectId.make("other"));
      yield* other.waitForPrompt;
      assert.isFalse(other.approved());
      other.release();
      roots = [];
      const revoked = ask(permissions, root + "/Sources/Camera");
      yield* revoked.waitForPrompt;
      assert.isFalse(revoked.approved());
      revoked.release();
    }).pipe(Effect.provide(files)),
);

it.effect("keeps home directories and private files out of folder grants", () =>
  Effect.gen(function* () {
    const permissions = yield* makePermissions(Effect.succeed(DEFAULT_SERVER_SETTINGS));
    for (const directory of [
      "/Users",
      "/Users/example",
      "/Users/example/.config",
      "/home/example",
      "/Volumes",
    ]) {
      const grant = permissions(
        owner,
        "Inspect Director",
        "external_directory",
        [directory + "/*"],
        { name: "read", input: { path: directory } },
      ).grant!;
      yield* grant.waitForPrompt;
      assert.isUndefined(folderApproval(grant));
      grant.release();
    }
  }).pipe(Effect.provide(files)),
);
