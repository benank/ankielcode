// @effect-diagnostics nodeBuiltinImport:off -- Load the generated Pi extension and its stub packages through Node's module resolver.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import {
  ANKIEL_PI_RUNTIME_MODE_ENV,
  PI_ANKIEL_MCP_EXTENSION_FILENAME,
  PI_ANKIEL_MCP_EXTENSION_SOURCE,
} from "./mcpExtensionSource.ts";

type ToolCallHandler = (
  event: { readonly toolName: string; readonly toolCallId: string; readonly input: unknown },
  ctx: {
    readonly cwd: string;
    readonly ui: { confirm: (title: string, message: string) => Promise<boolean> };
  },
) => Promise<unknown>;

// The extension runs inside Pi, so it is loaded from disk with stub Pi and typebox packages.
async function stubPackage(root: string, name: string, source: string) {
  const dir = NodePath.join(root, "node_modules", name);
  await NodeFSP.mkdir(dir, { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(dir, "package.json"),
    JSON.stringify({ name, type: "module", main: "index.js" }),
  );
  await NodeFSP.writeFile(NodePath.join(dir, "index.js"), source);
}

describe("Pi extension Auto mode file edits", () => {
  let tmp: string;
  let workspace: string;
  let outside: string;
  let toolCall: ToolCallHandler;
  const previousMode = process.env[ANKIEL_PI_RUNTIME_MODE_ENV];

  beforeAll(async () => {
    tmp = await NodeFSP.realpath(await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-ext-")));
    const extensionDir = NodePath.join(tmp, "extension");
    workspace = NodePath.join(tmp, "workspace");
    outside = NodePath.join(tmp, "outside");
    await NodeFSP.mkdir(NodePath.join(workspace, "src"), { recursive: true });
    await NodeFSP.mkdir(outside, { recursive: true });
    await NodeFSP.symlink(outside, NodePath.join(workspace, "link"));
    await NodeFSP.symlink(NodePath.join(outside, "new.txt"), NodePath.join(workspace, "dangling"));
    await stubPackage(
      extensionDir,
      "@earendil-works/pi-coding-agent",
      "export const stripFrontmatter = (s) => s;",
    );
    await stubPackage(extensionDir, "typebox", "export const Type = {};");
    const file = NodePath.join(extensionDir, PI_ANKIEL_MCP_EXTENSION_FILENAME);
    await NodeFSP.writeFile(file, PI_ANKIEL_MCP_EXTENSION_SOURCE);

    const handlers = new Map<string, ToolCallHandler>();
    const pi = {
      on: (event: string, handler: ToolCallHandler) => handlers.set(event, handler),
      registerCommand: () => undefined,
    };
    const extension = (await import(/* @vite-ignore */ NodeURL.pathToFileURL(file).href)) as {
      default: (api: typeof pi) => Promise<void>;
    };
    await extension.default(pi);
    toolCall = handlers.get("tool_call")!;
    process.env[ANKIEL_PI_RUNTIME_MODE_ENV] = "auto";
  });

  afterAll(async () => {
    if (previousMode === undefined) delete process.env[ANKIEL_PI_RUNTIME_MODE_ENV];
    else process.env[ANKIEL_PI_RUNTIME_MODE_ENV] = previousMode;
    await NodeFSP.rm(tmp, { recursive: true, force: true });
  });

  const asksForApproval = async (path: string) => {
    let asked = false;
    await toolCall(
      { toolName: "write", toolCallId: "call", input: { path, content: "x" } },
      {
        cwd: workspace,
        ui: {
          confirm: async (title, message) => {
            expect(title).toBe("Allow write?\nankiel:tool-call-id=call");
            expect(JSON.parse(message)).toEqual({ path, content: "x" });
            asked = true;
            return true;
          },
        },
      },
    );
    return asked;
  };

  it.each(["src/a.ts", "src/new/dir/b.ts"])("allows %s inside the workspace", async (path) => {
    expect(await asksForApproval(path)).toBe(false);
  });

  it.each(["../outside/x.txt", "link/x.txt", "link/new/x.txt", "dangling"])(
    "asks before writing %s, which lands outside the workspace",
    async (path) => {
      expect(await asksForApproval(path)).toBe(true);
    },
  );
});
