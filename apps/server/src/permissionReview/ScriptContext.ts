import {
  reviewScriptPaths,
  isScriptFile,
  isReviewPathWithin,
} from "@ankielcode/provider-core/server/shellCommandSafety";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import type { Scope } from "effect/Scope";

const MAX_BYTES = 32_768;

type Source = { readonly path: string; readonly content: string };
type Context = readonly Source[] | "inspect" | "blocked";

export const makeScriptReader = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.fn("ScriptContext.read")(
    function* (
      cwd: string,
      command: string,
      workdir: unknown,
    ): Effect.fn.Return<Context, PlatformError, Scope> {
      const paths = reviewScriptPaths(command);
      if (paths === "inspect" || paths.length > 4) return "inspect";
      if (!paths.length) return [];
      if (!path.isAbsolute(cwd) || path.dirname(cwd) === cwd) return "blocked";
      const root = yield* fs.realPath(cwd);
      if (path.dirname(root) === root) return "blocked";
      const base = typeof workdir === "string" ? path.resolve(cwd, workdir) : cwd;
      const sources: Source[] = [];
      let remaining = MAX_BYTES;
      for (const script of paths) {
        if (/[*?]/.test(script) || script.startsWith("~")) return "inspect";
        const file = path.resolve(base, script);
        if (!isReviewPathWithin(path, cwd, file)) return "blocked";
        const actual = yield* fs.realPath(file);
        if (!isReviewPathWithin(path, root, actual) || !isScriptFile(actual)) return "blocked";
        const info = yield* fs.stat(actual);
        if (info.type !== "File") return "blocked";
        if (info.size > BigInt(remaining)) return "inspect";
        const handle = yield* fs.open(actual, { flag: "r", noFollow: true });
        const bytes = Option.getOrUndefined(yield* handle.readAlloc(remaining + 1));
        if (!bytes || bytes.length !== Number(info.size) || bytes.includes(0)) return "inspect";
        remaining -= bytes.length;
        const content = new TextDecoder().decode(bytes);
        if (content.includes("\uFFFD")) return "inspect";
        sources.push({ path: path.relative(cwd, file), content });
      }
      return sources;
    },
    Effect.scoped,
    Effect.orElseSucceed(() => "inspect" as const),
  );
});
