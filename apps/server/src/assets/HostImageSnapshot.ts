import type { ThreadId } from "@ankielcode/contracts";
import * as HostProcess from "@ankielcode/shared/HostProcess";
import { isWorkspaceImagePreviewPath } from "@ankielcode/shared/mediaPreview";
import { isNetworkPath } from "@ankielcode/shared/path";
import { expandHomePath } from "@ankielcode/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { hostImageSnapshotId, resolveAttachmentPathById } from "../attachmentStore.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import { SAFE_IMAGE_FILE_EXTENSIONS } from "../imageMime.ts";
import { optionOnNotFound } from "../project/ProjectFaviconResolver.ts";

const HOST_IMAGE_SNAPSHOT_MAX_BYTES = 25 * 1024 * 1024;

const isSnapshotImagePath = (path: Path.Path, filePath: string) =>
  SAFE_IMAGE_FILE_EXTENSIONS.has(path.extname(filePath).toLowerCase()) &&
  isWorkspaceImagePreviewPath(filePath);

/**
 * Copies an image the agent showed from a host path into the thread's attachments, so a later
 * write to that path cannot change what the earlier message shows. Never fails: no snapshot is
 * `undefined` and the image falls back to the live path.
 */
export const snapshotHostImage = Effect.fn("HostImageSnapshot.snapshot")(
  function* (input: { readonly threadId: ThreadId; readonly path: string }) {
    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const hostPath = expandHomePath(input.path, yield* HostProcess.HomeDirectory);
    // Resolving a network path signs in to its host, and agent text chooses this path.
    if (
      !path.isAbsolute(hostPath) ||
      isNetworkPath(hostPath) ||
      !isSnapshotImagePath(path, hostPath)
    ) {
      return undefined;
    }
    // Same checks as serving the path: a `.png` link to a server state file is not an image.
    const canonical = yield* optionOnNotFound(fileSystem.realPath(hostPath));
    if (Option.isNone(canonical) || !isSnapshotImagePath(path, canonical.value)) return undefined;
    const isServerInternalPath = yield* makeIsServerInternalPath;
    if (yield* isServerInternalPath(canonical.value)) return undefined;
    const info = yield* optionOnNotFound(fileSystem.stat(canonical.value));
    if (
      Option.isNone(info) ||
      info.value.type !== "File" ||
      Number(info.value.size) > HOST_IMAGE_SNAPSHOT_MAX_BYTES
    ) {
      return undefined;
    }
    const bytes = yield* fileSystem.readFile(canonical.value);
    if (bytes.byteLength > HOST_IMAGE_SNAPSHOT_MAX_BYTES) return undefined;
    const snapshotId = hostImageSnapshotId(input.threadId, bytes);
    if (snapshotId === null) return undefined;
    if (resolveAttachmentPathById({ attachmentsDir, attachmentId: snapshotId })) return snapshotId;
    const filePath = resolveAttachmentRelativePath({
      attachmentsDir,
      relativePath: `${snapshotId}${path.extname(canonical.value).toLowerCase()}`,
    });
    if (filePath === null) return undefined;
    // `.part` files the pending-upload sweep removes, if a crash leaves one behind.
    const tempPath = `${filePath}.${yield* Random.nextInt}.part`;
    yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
    yield* fileSystem.writeFile(tempPath, bytes).pipe(
      Effect.andThen(fileSystem.rename(tempPath, filePath)),
      Effect.onError(() => fileSystem.remove(tempPath, { force: true }).pipe(Effect.ignore)),
    );
    return snapshotId;
  },
  (effect, input) =>
    effect.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to snapshot a shown image.", {
          threadId: input.threadId,
          cause,
        }).pipe(Effect.as(undefined)),
      ),
    ),
);
