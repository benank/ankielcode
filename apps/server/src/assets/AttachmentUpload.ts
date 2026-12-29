// @effect-diagnostics nodeBuiltinImport:off -- exclusive copy is a filesystem boundary missing from Effect's API.
import * as NodeFSP from "node:fs/promises";
import {
  ATTACHMENT_UPLOAD_URL_TTL_MS,
  type AttachmentCreateUploadUrlInput,
  AttachmentUploadSigningKeyError,
  VideoUploadUnsupportedError,
} from "@ankielcode/contracts";
import { isVideoFile } from "@ankielcode/shared/video";
import { isSvgAttachment } from "@ankielcode/shared/image";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import {
  attachmentFileExtension,
  attachmentPathCandidatesById,
  createPendingAttachmentId,
  PARTIAL_UPLOAD_MAX_AGE_MS,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  sweepStalePendingAttachments,
} from "../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import * as AssetSigner from "./AssetSigner.ts";
import * as ServerConfig from "../config.ts";
import { inferImageExtension } from "../imageMime.ts";
import * as DocumentText from "../provider/DocumentText.ts";

export const ATTACHMENT_UPLOAD_ROUTE_PREFIX = "/api/attachments/upload";

const PENDING_ATTACHMENT_SWEEP_INTERVAL_MS = 15 * 60_000;
const lastPendingSweepByDirectory = new Map<string, number>();

const uploadLocks = new Map<string, { readonly semaphore: Semaphore.Semaphore; holders: number }>();

const withUploadLock =
  (attachmentId: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const lock = uploadLocks.get(attachmentId) ?? {
          semaphore: Semaphore.makeUnsafe(1),
          holders: 0,
        };
        lock.holders += 1;
        uploadLocks.set(attachmentId, lock);
        return lock;
      }),
      (lock) => lock.semaphore.withPermit(effect),
      (lock) =>
        Effect.sync(() => {
          lock.holders -= 1;
          if (lock.holders === 0) uploadLocks.delete(attachmentId);
        }),
    );

const AttachmentUploadClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("attachment-upload"),
  type: Schema.Literals(["image", "file"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("image" as const)),
  ),
  attachmentId: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  expiresAt: Schema.Number,
});
export type AttachmentUploadClaims = typeof AttachmentUploadClaims.Type;

const attachmentUploadClaimsJson = Schema.fromJsonString(AttachmentUploadClaims);
const decodeAttachmentUploadClaims = Schema.decodeUnknownOption(attachmentUploadClaimsJson);
const encodeAttachmentUploadClaims = Schema.encodeSync(attachmentUploadClaimsJson);

function decodeClaims(encodedPayload: string): AttachmentUploadClaims | null {
  try {
    return Option.getOrNull(decodeAttachmentUploadClaims(base64UrlDecodeUtf8(encodedPayload)));
  } catch {
    return null;
  }
}

export const issueAttachmentUploadUrl = Effect.fn("AttachmentUpload.issueUrl")(function* (
  input: AttachmentCreateUploadUrlInput,
) {
  if (isVideoFile(input)) return yield* new VideoUploadUnsupportedError();
  const config = yield* ServerConfig.ServerConfig;
  const nowMs = yield* Clock.currentTimeMillis;
  const previousSweep = lastPendingSweepByDirectory.get(config.attachmentsDir);
  if (
    previousSweep === undefined ||
    nowMs - previousSweep >= PENDING_ATTACHMENT_SWEEP_INTERVAL_MS
  ) {
    lastPendingSweepByDirectory.set(config.attachmentsDir, nowMs);
    const swept = sweepStalePendingAttachments({
      attachmentsDir: config.attachmentsDir,
      nowMs,
      isUploading: (attachmentId) => uploadLocks.has(attachmentId),
    });
    if (swept.deleted > 0) {
      yield* Effect.logInfo("Removed expired attachment uploads.", { deleted: swept.deleted });
    }
  }

  const attachmentType = input.type ?? "image";
  const name =
    attachmentType === "file" && isSvgAttachment(input) && !/\.svg$/i.test(input.name)
      ? `${input.name}.svg`
      : input.name;
  const attachmentId = createPendingAttachmentId(
    attachmentType === "file" ? attachmentFileExtension(name) : undefined,
  );
  const expiresAt = nowMs + ATTACHMENT_UPLOAD_URL_TTL_MS;
  const encodedPayload = base64UrlEncode(
    encodeAttachmentUploadClaims({
      version: 1,
      kind: "attachment-upload",
      type: attachmentType,
      attachmentId,
      name,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      expiresAt,
    }),
  );

  const signer = yield* AssetSigner.AssetSigner;
  const signature = yield* signer
    .sign(encodedPayload)
    .pipe(Effect.mapError((cause) => new AttachmentUploadSigningKeyError({ cause })));
  return {
    attachmentId,
    relativeUrl: `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/${encodedPayload}.${signature}`,
    expiresAt,
  };
});

/** Expiry is enforced by `storeAttachmentUpload`, so an upload that has started can finish. */
export const validateAttachmentUploadToken = Effect.fn("AttachmentUpload.validateToken")(function* (
  token: string,
) {
  const [encodedPayload, signature, unexpectedSegment] = token.split(".");
  if (!encodedPayload || !signature || unexpectedSegment) {
    return null;
  }

  const signer = yield* AssetSigner.AssetSigner;
  const verified = yield* signer.verify(encodedPayload, signature).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to load the attachment upload signing key.", { cause }),
    ),
    Effect.orElseSucceed(() => false),
  );
  const claims = verified ? decodeClaims(encodedPayload) : null;
  return claims && !isVideoFile(claims) ? claims : null;
});

export type StoreAttachmentUploadResult =
  | { readonly _tag: "Complete" }
  | { readonly _tag: "Progress"; readonly offset: number }
  | { readonly _tag: "OffsetMismatch"; readonly offset: number }
  | { readonly _tag: "Rejected"; readonly status: number; readonly detail: string };

const fileSizeOrNull = (fileSystem: FileSystem.FileSystem, filePath: string) =>
  fileSystem.stat(filePath).pipe(
    Effect.map((info) => Number(info.size)),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
  );

// A stalled connection would otherwise hold the attachment's lock until the socket times out.
const UPLOAD_BODY_IDLE_TIMEOUT = "60 seconds";

export const storeAttachmentUpload = Effect.fn("AttachmentUpload.store")(function* (
  claims: AttachmentUploadClaims,
  offset: number,
  body: Uint8Array | HttpServerRequest.HttpServerRequest["stream"],
) {
  const config = yield* ServerConfig.ServerConfig;
  const extension =
    claims.type === "file"
      ? attachmentFileExtension(claims.name)
      : inferImageExtension({ mimeType: claims.mimeType, fileName: claims.name });
  const relativePath = `${claims.attachmentId}${extension}`;
  const finalPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath,
  });
  const partPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${relativePath}.part`,
  });
  if (!finalPath || !partPath) {
    return {
      _tag: "Rejected",
      status: 500,
      detail: "Failed to resolve attachment path.",
    } satisfies StoreAttachmentUploadResult;
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Untraced: it runs inside the store operation's span.
  const publish = Effect.fnUntraced(function* (done: StoreAttachmentUploadResult) {
    // Publishing without replacement keeps an upload and its cached text immutable.
    const published = yield* fileSystem.link(partPath, finalPath).pipe(
      Effect.as(true),
      Effect.catch((error) => {
        if (error.reason._tag === "AlreadyExists") return Effect.succeed(false);
        return Effect.tryPromise({
          try: () => NodeFSP.copyFile(partPath, finalPath, NodeFSP.constants.COPYFILE_EXCL),
          catch: (cause) =>
            PlatformError.systemError({
              _tag:
                cause instanceof Error && "code" in cause && cause.code === "EEXIST"
                  ? "AlreadyExists"
                  : "Unknown",
              module: "FileSystem",
              method: "copyFile",
              pathOrDescriptor: finalPath,
              cause,
            }),
        }).pipe(
          Effect.as(true),
          Effect.catchIf(
            (error) => error.reason._tag === "AlreadyExists",
            () => Effect.succeed(false),
          ),
        );
      }),
    );
    yield* fileSystem.remove(partPath, { force: true });
    if (!published) {
      return {
        _tag: "Rejected",
        status: 409,
        detail: "Attachment already uploaded.",
      } satisfies StoreAttachmentUploadResult;
    }
    const documents = yield* DocumentText.DocumentText;
    yield* documents.ensure(finalPath);
    return done;
  });
  return yield* Effect.gen(function* () {
    const finalSize = yield* fileSizeOrNull(fileSystem, finalPath);
    if (finalSize === claims.sizeBytes) {
      return {
        _tag: "OffsetMismatch",
        offset: claims.sizeBytes,
      } satisfies StoreAttachmentUploadResult;
    }
    if (finalSize !== null) {
      return {
        _tag: "Rejected",
        status: 409,
        detail: "Attachment already uploaded.",
      } satisfies StoreAttachmentUploadResult;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const partInfo = yield* fileSystem.stat(partPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    // A part idle past the sweep's cutoff is gone whether or not the sweep has run yet.
    const partStale =
      partInfo !== null &&
      Option.exists(partInfo.mtime, (mtime) => nowMs - mtime.getTime() > PARTIAL_UPLOAD_MAX_AGE_MS);
    if (partStale) yield* fileSystem.remove(partPath, { force: true });
    const current = partInfo === null || partStale ? null : Number(partInfo.size);
    // A part that filled up but was never published (interrupted, or a crash) publishes now.
    if (current === claims.sizeBytes) {
      return yield* publish({ _tag: "OffsetMismatch", offset: claims.sizeBytes });
    }
    if (current === null && claims.expiresAt <= nowMs) {
      return {
        _tag: "Rejected",
        status: 404,
        detail: "Not Found",
      } satisfies StoreAttachmentUploadResult;
    }
    if (offset !== (current ?? 0)) {
      return { _tag: "OffsetMismatch", offset: current ?? 0 } satisfies StoreAttachmentUploadResult;
    }

    const remaining = claims.sizeBytes - offset;
    let accepted = 0;
    let received = 0;
    let overflowed = false;
    yield* fileSystem.makeDirectory(path.dirname(finalPath), { recursive: true });
    const openedSize = yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fileSystem.open(partPath, { flag: "a" });
        // The part can vanish between the size check and the open, and appending would then
        // publish a file missing its prefix.
        const openedSize = Number((yield* file.stat).size);
        if (openedSize !== offset) return openedSize;
        const bodyStream = body instanceof Uint8Array ? Stream.make(body) : body;
        yield* bodyStream.pipe(
          // A dropped client ends the chunk early; the bytes written so far are kept.
          Stream.catch(() => Stream.empty),
          Stream.timeout(UPLOAD_BODY_IDLE_TIMEOUT),
          Stream.takeWhile((chunk) => {
            accepted += chunk.byteLength;
            overflowed = accepted > remaining;
            return !overflowed;
          }),
          // Uninterruptible so an abandoned write cannot land after the next chunk reads the size.
          Stream.runForEach((chunk) =>
            file.writeAll(chunk).pipe(
              Effect.map(() => {
                received += chunk.byteLength;
              }),
              Effect.uninterruptible,
            ),
          ),
        );
        return offset;
      }),
    );
    if (openedSize !== offset) {
      return { _tag: "OffsetMismatch", offset: openedSize } satisfies StoreAttachmentUploadResult;
    }
    if (overflowed) {
      yield* offset === 0
        ? fileSystem.remove(partPath, { force: true })
        : fileSystem.truncate(partPath, offset);
      return {
        _tag: "Rejected",
        status: 400,
        detail: `Body exceeds the ${claims.sizeBytes}-byte upload.`,
      } satisfies StoreAttachmentUploadResult;
    }
    const size = offset + received;
    if (size < claims.sizeBytes) {
      return { _tag: "Progress", offset: size } satisfies StoreAttachmentUploadResult;
    }

    return yield* publish({ _tag: "Complete" });
  }).pipe(
    Effect.catch((cause) =>
      Effect.logError("Failed to persist attachment upload.", {
        attachmentId: claims.attachmentId,
        cause,
      }).pipe(
        Effect.as({
          _tag: "Rejected",
          status: 500,
          detail: "Failed to persist upload.",
        } satisfies StoreAttachmentUploadResult),
      ),
    ),
    withUploadLock(claims.attachmentId),
  );
});

export const deletePendingAttachment = Effect.fn("AttachmentUpload.deletePending")(function* (
  attachmentId: string,
) {
  if (parseThreadSegmentFromAttachmentId(attachmentId) !== PENDING_ATTACHMENT_THREAD_SEGMENT) {
    return;
  }

  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  // An unfinished upload has only its `.part`, so try every path the id could have.
  const paths = attachmentPathCandidatesById({
    attachmentsDir: config.attachmentsDir,
    attachmentId,
  }).flatMap((attachmentPath) => [
    attachmentPath,
    `${attachmentPath}.txt`,
    `${attachmentPath}.part`,
  ]);
  yield* Effect.forEach(paths, (filePath) =>
    fileSystem.remove(filePath, { force: true }).pipe(Effect.ignore),
  ).pipe(withUploadLock(attachmentId));
});
