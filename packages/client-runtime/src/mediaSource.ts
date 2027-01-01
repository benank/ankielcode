import type {
  AssetResource,
  ChatFileAttachment,
  EnvironmentId,
  ThreadId,
} from "@ankielcode/contracts";
import {
  audioMimeTypeFromExtension,
  mediaMimeType,
  mediaMimeTypeFromExtension,
} from "@ankielcode/shared/mediaPreview";

import {
  classifyMarkdownImageSource,
  markdownImageSourceFragment,
  type MarkdownImageSource,
} from "./markdownImages.ts";
import { videoMimeType } from "@ankielcode/shared/video";
import { fileBasename } from "@ankielcode/shared/path";
import { splitFilePathPosition } from "@ankielcode/shared/fileLinks";
import { splitMarkdownLinkSearchAndHash } from "@ankielcode/shared/markdownLinks";
import {
  mediaFileReference,
  mediaReferenceFileName,
  mediaUrlReference,
  type MediaReference,
} from "./mediaReference.ts";

export type MediaSourceResource = Extract<AssetResource, { readonly _tag: "media-file" }>;

export function videoAttachmentResource(
  attachment: Pick<ChatFileAttachment, "id" | "name" | "mimeType" | "localVideo">,
  environmentId: EnvironmentId,
  threadId: ThreadId | undefined,
): Extract<AssetResource, { _tag: "attachment" | "media-file" }> | null {
  if (attachment.localVideo !== undefined) {
    return threadId !== undefined && attachment.localVideo.environmentId === environmentId
      ? { _tag: "media-file", threadId, path: attachment.localVideo.path }
      : null;
  }
  return {
    _tag: "attachment",
    attachmentId: attachment.id,
    fileName: attachment.name,
    mimeType: videoMimeType(attachment) ?? attachment.mimeType,
  };
}

export type ResolvedMediaSource = {
  readonly kind: "image" | "video";
  readonly mimeType: string;
  readonly name: string;
  readonly reference?: MediaReference;
  readonly srcFragment: string;
} & (
  | {
      readonly access: "direct";
      readonly uri: string;
    }
  | {
      readonly access: "environment";
      readonly resource: MediaSourceResource;
    }
  | {
      readonly access: "unavailable";
    }
);

export interface ResolveMediaSourceInput {
  readonly threadId: ThreadId | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly resolvedFilePath?: string | undefined;
  /** Image syntax can target an endpoint without a recognizable extension. */
  readonly imageEmbed?: boolean | undefined;
  /** The server's copy of an absolute path's bytes as the message showed them. */
  readonly snapshotIdForPath?: ((path: string) => string | undefined) | undefined;
}

/** Looks up a reply's image snapshots by the host path its markdown names. */
export function imageSnapshotLookup(
  snapshots: ReadonlyArray<{ readonly path: string; readonly snapshotId: string }> | undefined,
): ((path: string) => string | undefined) | undefined {
  if (snapshots === undefined || snapshots.length === 0) return undefined;
  const byPath = new Map(snapshots.map((snapshot) => [snapshot.path, snapshot.snapshotId]));
  return (path) => byPath.get(path);
}

function classify(source: string, input: ResolveMediaSourceInput): MarkdownImageSource {
  return input.resolvedFilePath === undefined
    ? classifyMarkdownImageSource(source, input.workspaceRoot)
    : { _tag: "WorkspaceFile", path: input.resolvedFilePath };
}

export function resolveMediaSource(
  source: string,
  input: ResolveMediaSourceInput,
): ResolvedMediaSource | null {
  const classified = classify(source, input);
  if (classified._tag === "Blocked") return null;

  const path =
    classified._tag === "Direct"
      ? splitMarkdownLinkSearchAndHash(classified.uri).path
      : splitFilePathPosition(classified.path).path;
  // Local paths have already been decoded. Do not interpret literal #, ?, or % characters again.
  // A data URI carries no file name; its last path segment is the payload.
  const basename = /^data:/i.test(path) ? "" : fileBasename(path);
  const extensionIndex = basename.lastIndexOf(".");
  const detectedMimeType =
    classified._tag === "Direct"
      ? mediaMimeType(classified.uri)
      : extensionIndex < 0
        ? null
        : (mediaMimeTypeFromExtension(basename.slice(extensionIndex)) ??
          audioMimeTypeFromExtension(basename.slice(extensionIndex)));
  const mimeType = detectedMimeType ?? (input.imageEmbed ? "image/*" : null);
  if (mimeType === null || mimeType.startsWith("audio/")) return null;
  const kind = mimeType.startsWith("video/") ? "video" : "image";

  const reference =
    classified._tag === "Direct"
      ? mediaUrlReference(classified.uri)
      : mediaFileReference(path, input.workspaceRoot);
  const name = (reference && mediaReferenceFileName(reference)) || basename || kind;
  const common = {
    kind,
    mimeType,
    name,
    ...(reference ? { reference } : {}),
    srcFragment: markdownImageSourceFragment(source),
  } as const;

  if (classified._tag === "Direct") {
    return { ...common, access: "direct", uri: classified.uri };
  }
  if (input.threadId === undefined) return { ...common, access: "unavailable" };
  const snapshotId = classified.relative ? undefined : input.snapshotIdForPath?.(path);
  return {
    ...common,
    access: "environment",
    resource: {
      _tag: "media-file",
      threadId: input.threadId,
      path,
      ...(classified.relative ? { hostOnly: true as const } : {}),
      ...(snapshotId === undefined ? {} : { snapshotId }),
    },
  };
}
