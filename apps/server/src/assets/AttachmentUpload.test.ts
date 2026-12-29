import * as AssetSigner from "./AssetSigner.ts";
import * as DocumentText from "../provider/DocumentText.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ATTACHMENT_UPLOAD_URL_TTL_MS, ChatAttachmentId } from "@ankielcode/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { base64UrlEncode } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import {
  claimPendingAttachments,
  releaseClaimedAttachments,
} from "../orchestration-v2/AttachmentClaims.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  deletePendingAttachment,
  issueAttachmentUploadUrl,
  storeAttachmentUpload,
  validateAttachmentUploadToken,
} from "./AttachmentUpload.ts";

const layerTest = AssetSigner.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "ankiel-attachment-upload-" }),
  ),
  Layer.provideMerge(
    DocumentText.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

const uploadInput = {
  name: "screenshot.png",
  mimeType: "image/png",
  sizeBytes: 6,
} as const;

const LegacyAttachmentUploadClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("attachment-upload"),
  attachmentId: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  expiresAt: Schema.Number,
});
const encodeLegacyAttachmentUploadClaims = Schema.encodeEffect(
  Schema.fromJsonString(LegacyAttachmentUploadClaims),
);

const issueClaims = Effect.fn("AttachmentUploadTest.issueClaims")(function* (
  input: Parameters<typeof issueAttachmentUploadUrl>[0],
) {
  const issued = yield* issueAttachmentUploadUrl(input);
  const claims = yield* validateAttachmentUploadToken(
    issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
  );
  if (!claims) throw new Error("Expected valid upload claims.");
  return claims;
});

describe("AttachmentUpload", () => {
  it.effect("rejects video upload requests by MIME type or filename before signing", () =>
    Effect.gen(function* () {
      for (const file of [
        { name: "capture", mimeType: "video/quicktime" },
        { name: "capture.MP4", mimeType: "application/octet-stream" },
      ]) {
        const error = yield* Effect.flip(
          issueAttachmentUploadUrl({ type: "file", ...file, sizeBytes: 42 }),
        );
        expect(error._tag).toBe("VideoUploadUnsupportedError");
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "persists and replays immutable uploads (hard links unsupported: %s)",
    (unsupported) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const store = (claims: Parameters<typeof storeAttachmentUpload>[0], bytes: Uint8Array) =>
          storeAttachmentUpload(claims, 0, bytes).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              unsupported
                ? {
                    ...fileSystem,
                    link: () =>
                      Effect.fail(
                        PlatformError.systemError({
                          _tag: "Unknown",
                          module: "FileSystem",
                          method: "link",
                        }),
                      ),
                  }
                : fileSystem,
            ),
          );
        const bytes = new TextEncoder().encode(
          JSON.stringify({
            cells: [{ cell_type: "markdown", source: ["# Cargo\n", "Violet crates: 19"] }],
          }),
        );
        const issued = yield* issueAttachmentUploadUrl({
          type: "file",
          name: "cargo.ipynb",
          mimeType: "application/x-ipynb+json",
          sizeBytes: bytes.length,
        });
        const claims = yield* validateAttachmentUploadToken(
          issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
        );
        if (!claims) throw new Error("Expected upload claims");
        expect(yield* store(claims, bytes)).toEqual({ _tag: "Complete" });
        expect(yield* store(claims, bytes)).toEqual({
          _tag: "OffsetMismatch",
          offset: bytes.length,
        });
        const path = NodePath.join(config.attachmentsDir, `${issued.attachmentId}.ipynb`);
        expect(NodeFS.readFileSync(`${path}.txt`, "utf8")).toContain("Violet crates: 19");
        const replacement = new TextEncoder().encode(
          new TextDecoder().decode(bytes).replace("Violet crates: 19", "Violet crates: 28"),
        );
        expect(yield* store(claims, replacement)).toEqual({
          _tag: "OffsetMismatch",
          offset: bytes.length,
        });
        expect(NodeFS.readFileSync(path)).toEqual(Buffer.from(bytes));
        expect(NodeFS.readFileSync(`${path}.txt`, "utf8")).toContain("Violet crates: 19");
        const claimed = yield* claimPendingAttachments({
          threadId: "document-thread",
          attachments: [
            {
              type: "file",
              id: ChatAttachmentId.make(issued.attachmentId),
              name: claims.name,
              mimeType: claims.mimeType,
              sizeBytes: bytes.length,
            },
          ],
        });
        expect(claimed.claimedPaths).toHaveLength(2);
        expect(NodeFS.readFileSync(claimed.claimedPaths[1]!, "utf8")).toContain(
          "Violet crates: 19",
        );
        yield* deletePendingAttachment(issued.attachmentId);
        expect(NodeFS.existsSync(path)).toBe(false);
        expect(NodeFS.existsSync(`${path}.txt`)).toBe(false);
        expect(NodeFS.existsSync(claimed.claimedPaths[1]!)).toBe(true);
        yield* releaseClaimedAttachments(claimed.claimedPaths);
        expect(NodeFS.existsSync(claimed.claimedPaths[1]!)).toBe(false);
      }).pipe(Effect.provide(layerTest)),
  );
  it.effect("rejects tampered and malformed upload tokens", () =>
    Effect.gen(function* () {
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const [payload, signature] = token.split(".");

      expect(yield* validateAttachmentUploadToken(`${payload}x.${signature}`)).toBeNull();
      expect(yield* validateAttachmentUploadToken(`${token}.extra`)).toBeNull();
      expect(yield* validateAttachmentUploadToken("garbage")).toBeNull();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("accepts unexpired image upload tokens issued before file support", () =>
    Effect.gen(function* () {
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const signer = yield* AssetSigner.AssetSigner;
      const encodedPayload = base64UrlEncode(
        yield* encodeLegacyAttachmentUploadClaims({
          version: 1,
          kind: "attachment-upload",
          attachmentId: issued.attachmentId,
          name: uploadInput.name,
          mimeType: uploadInput.mimeType,
          sizeBytes: uploadInput.sizeBytes,
          expiresAt: issued.expiresAt,
        }),
      );
      const legacyToken = `${encodedPayload}.${yield* signer.sign(encodedPayload)}`;

      expect(yield* validateAttachmentUploadToken(legacyToken)).toMatchObject({
        type: "image",
        attachmentId: issued.attachmentId,
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("appends chunks at the server's offset and publishes the last one", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const claims = yield* issueClaims(uploadInput);
      const finalPath = NodePath.join(config.attachmentsDir, `${claims.attachmentId}.png`);

      expect(yield* storeAttachmentUpload(claims, 0, new Uint8Array([1, 2, 3]))).toEqual({
        _tag: "Progress",
        offset: 3,
      });
      expect(yield* storeAttachmentUpload(claims, 0, new Uint8Array([4, 5, 6]))).toEqual({
        _tag: "OffsetMismatch",
        offset: 3,
      });
      expect(yield* storeAttachmentUpload(claims, 4, new Uint8Array([5, 6]))).toEqual({
        _tag: "OffsetMismatch",
        offset: 3,
      });
      expect(yield* storeAttachmentUpload(claims, 3, new Uint8Array([4]))).toEqual({
        _tag: "Progress",
        offset: 4,
      });
      expect(NodeFS.existsSync(finalPath)).toBe(false);
      expect(yield* storeAttachmentUpload(claims, 4, new Uint8Array([5, 6]))).toEqual({
        _tag: "Complete",
      });
      expect(NodeFS.readFileSync(finalPath)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
      // A retry whose response was lost learns the upload is already complete.
      expect(yield* storeAttachmentUpload(claims, 4, new Uint8Array([5, 6]))).toEqual({
        _tag: "OffsetMismatch",
        offset: 6,
      });
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([`${claims.attachmentId}.png`]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("enforces token expiry only when an upload starts", () =>
    Effect.gen(function* () {
      const fresh = yield* issueClaims(uploadInput);
      const started = yield* issueClaims(uploadInput);
      expect(yield* storeAttachmentUpload(started, 0, new Uint8Array(4))).toEqual({
        _tag: "Progress",
        offset: 4,
      });
      yield* TestClock.adjust(ATTACHMENT_UPLOAD_URL_TTL_MS);

      expect(yield* storeAttachmentUpload(fresh, 0, new Uint8Array(6))).toMatchObject({
        _tag: "Rejected",
        status: 404,
      });
      expect(yield* storeAttachmentUpload(started, 4, new Uint8Array(2))).toEqual({
        _tag: "Complete",
      });
      expect(yield* storeAttachmentUpload(started, 4, new Uint8Array(2))).toEqual({
        _tag: "OffsetMismatch",
        offset: 6,
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("serializes concurrent chunks for one attachment", () =>
    Effect.gen(function* () {
      const claims = yield* issueClaims(uploadInput);
      const firstStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const first = yield* storeAttachmentUpload(
        claims,
        0,
        Stream.fromEffect(
          Deferred.succeed(firstStarted, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(new Uint8Array([1, 2, 3])),
          ),
        ),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(firstStarted);
      const second = yield* storeAttachmentUpload(claims, 0, new Uint8Array([9, 9, 9])).pipe(
        Effect.forkScoped,
      );
      yield* Deferred.succeed(release, undefined);

      expect(yield* Fiber.join(first)).toEqual({ _tag: "Progress", offset: 3 });
      expect(yield* Fiber.join(second)).toEqual({ _tag: "OffsetMismatch", offset: 3 });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("streams generic files to a path with their original extension", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const issued = yield* issueAttachmentUploadUrl({
        type: "file",
        name: "report.PDF",
        mimeType: "application/pdf",
        sizeBytes: 6,
      });
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(
        yield* storeAttachmentUpload(
          claims,
          0,
          Stream.make(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])),
        ),
      ).toEqual({ _tag: "Complete" });
      expect(issued.attachmentId).toMatch(/-pdf$/);
      expect(
        NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${issued.attachmentId}.pdf`)),
      ).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));

      yield* deletePendingAttachment(issued.attachmentId);
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stores MIME-identified SVG files with a previewable signed extension", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const bytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');
      for (const name of ["diagram", "diagram.bin"]) {
        const issued = yield* issueAttachmentUploadUrl({
          type: "file",
          name,
          mimeType: "image/svg+xml",
          sizeBytes: bytes.length,
        });
        const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
        const claims = yield* validateAttachmentUploadToken(token);
        if (!claims) throw new Error("Expected valid SVG upload claims.");
        expect(claims.name).toBe(`${name}.svg`);
        expect(issued.attachmentId).toMatch(/-svg$/);
        expect(yield* storeAttachmentUpload(claims, 0, bytes)).toEqual({ _tag: "Complete" });
        expect(
          NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${issued.attachmentId}.svg`)),
        ).toEqual(Buffer.from(bytes));
        const claimed = yield* claimPendingAttachments({
          threadId: "svg-upload-thread",
          attachments: [
            {
              type: "file",
              id: ChatAttachmentId.make(issued.attachmentId),
              name,
              mimeType: "image/svg+xml",
              sizeBytes: bytes.length,
            },
          ],
        });
        expect(claimed.attachments[0]?.name).toBe(`${name}.svg`);
        expect(NodeFS.readFileSync(claimed.claimedPaths[0]!)).toEqual(Buffer.from(bytes));
        yield* releaseClaimedAttachments(claimed.claimedPaths);
        yield* deletePendingAttachment(issued.attachmentId);
      }
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("discards a chunk that would exceed the signed size", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const claims = yield* issueClaims(uploadInput);
      const partPath = NodePath.join(config.attachmentsDir, `${claims.attachmentId}.png.part`);

      expect(yield* storeAttachmentUpload(claims, 0, Stream.make(new Uint8Array(7)))).toMatchObject(
        { _tag: "Rejected", status: 400 },
      );
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);

      yield* storeAttachmentUpload(claims, 0, new Uint8Array(3));
      expect(
        yield* storeAttachmentUpload(claims, 3, Stream.make(new Uint8Array(2), new Uint8Array(2))),
      ).toMatchObject({ _tag: "Rejected", status: 400 });
      expect(NodeFS.statSync(partPath).size).toBe(3);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps the bytes of an interrupted chunk so the upload resumes", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const claims = yield* issueClaims(uploadInput);

      const nextChunkRequested = yield* Deferred.make<void>();
      const body = Stream.make(new Uint8Array([1, 2, 3])).pipe(
        Stream.concat(
          Stream.fromEffect(
            Deferred.succeed(nextChunkRequested, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        ),
      );
      const upload = yield* storeAttachmentUpload(claims, 0, body).pipe(Effect.forkScoped);
      yield* Deferred.await(nextChunkRequested);
      yield* Fiber.interrupt(upload);

      expect(yield* storeAttachmentUpload(claims, 0, new Uint8Array(6))).toEqual({
        _tag: "OffsetMismatch",
        offset: 3,
      });
      expect(yield* storeAttachmentUpload(claims, 3, new Uint8Array([4, 5, 6]))).toEqual({
        _tag: "Complete",
      });
      expect(
        NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${claims.attachmentId}.png`)),
      ).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("publishes a filled part that was never published", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const claims = yield* issueClaims(uploadInput);
      const finalPath = NodePath.join(config.attachmentsDir, `${claims.attachmentId}.png`);
      NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
      NodeFS.writeFileSync(`${finalPath}.part`, Buffer.from([1, 2, 3, 4, 5, 6]));

      expect(yield* storeAttachmentUpload(claims, 4, new Uint8Array(2))).toEqual({
        _tag: "OffsetMismatch",
        offset: 6,
      });
      expect(NodeFS.readFileSync(finalPath)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([`${claims.attachmentId}.png`]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("ends a stalled chunk after the idle timeout and keeps its bytes", () =>
    Effect.gen(function* () {
      const claims = yield* issueClaims(uploadInput);
      const stalled = yield* Deferred.make<void>();
      const upload = yield* storeAttachmentUpload(
        claims,
        0,
        Stream.make(new Uint8Array([1, 2])).pipe(
          Stream.concat(
            Stream.fromEffect(
              Deferred.succeed(stalled, undefined).pipe(Effect.andThen(Effect.never)),
            ),
          ),
        ),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(stalled);
      yield* TestClock.adjust("60 seconds");

      expect(yield* Fiber.join(upload)).toEqual({ _tag: "Progress", offset: 2 });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("re-reads a part that vanished before its append opened", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const claims = yield* issueClaims(uploadInput);
      yield* storeAttachmentUpload(claims, 0, new Uint8Array([1, 2, 3]));

      expect(
        yield* storeAttachmentUpload(claims, 3, new Uint8Array([4, 5, 6])).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            open: (path, options) =>
              fileSystem.remove(path).pipe(Effect.andThen(fileSystem.open(path, options))),
          }),
        ),
      ).toEqual({ _tag: "OffsetMismatch", offset: 0 });
      expect(yield* storeAttachmentUpload(claims, 0, new Uint8Array([1, 2, 3, 4, 5, 6]))).toEqual({
        _tag: "Complete",
      });
      expect(
        NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${claims.attachmentId}.png`)),
      ).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("the stale sweep spares a part whose chunk is still being written", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const claims = yield* issueClaims(uploadInput);
      const partPath = NodePath.join(config.attachmentsDir, `${claims.attachmentId}.png.part`);
      yield* storeAttachmentUpload(claims, 0, new Uint8Array([1, 2, 3]));
      yield* TestClock.adjust("2 hours");

      const writing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const upload = yield* storeAttachmentUpload(
        claims,
        3,
        Stream.fromEffect(
          Deferred.succeed(writing, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(new Uint8Array([4, 5, 6])),
          ),
        ),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(writing);
      NodeFS.utimesSync(partPath, 0, 0);
      yield* issueAttachmentUploadUrl(uploadInput);
      yield* Deferred.succeed(release, undefined);

      expect(yield* Fiber.join(upload)).toEqual({ _tag: "Complete" });
      expect(
        NodeFS.readFileSync(NodePath.join(config.attachmentsDir, `${claims.attachmentId}.png`)),
      ).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("treats a part idle past the sweep cutoff as gone", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const claims = yield* issueClaims(uploadInput);
      const partPath = NodePath.join(config.attachmentsDir, `${claims.attachmentId}.png.part`);
      yield* storeAttachmentUpload(claims, 0, new Uint8Array([1, 2, 3]));
      NodeFS.utimesSync(partPath, 0, 0);
      yield* TestClock.adjust("2 hours");

      expect(
        yield* storeAttachmentUpload(
          { ...claims, expiresAt: Number.MAX_SAFE_INTEGER },
          3,
          new Uint8Array([4, 5, 6]),
        ),
      ).toEqual({ _tag: "OffsetMismatch", offset: 0 });
      expect(NodeFS.existsSync(partPath)).toBe(false);
      expect(yield* storeAttachmentUpload(claims, 3, new Uint8Array([4, 5, 6]))).toMatchObject({
        _tag: "Rejected",
        status: 404,
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("discarding a pending upload removes its unfinished part", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const claims = yield* issueClaims(uploadInput);
      yield* storeAttachmentUpload(claims, 0, new Uint8Array(3));
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([
        `${claims.attachmentId}.png.part`,
      ]);

      yield* deletePendingAttachment(claims.attachmentId);
      expect(NodeFS.readdirSync(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("deletes pending uploads without deleting thread-owned copies", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const uuid = "00000000-0000-4000-8000-0000000000dd";
      const pendingPath = NodePath.join(config.attachmentsDir, `pending-${uuid}.png`);
      const claimedPath = NodePath.join(config.attachmentsDir, `thread-1-${uuid}.png`);
      NodeFS.writeFileSync(pendingPath, Buffer.from("pixels"));
      NodeFS.writeFileSync(claimedPath, Buffer.from("pixels"));

      yield* deletePendingAttachment(`pending-${uuid}`);
      yield* deletePendingAttachment(`pending-${uuid}`);
      yield* deletePendingAttachment(`thread-1-${uuid}`);

      expect(NodeFS.existsSync(pendingPath)).toBe(false);
      expect(NodeFS.existsSync(claimedPath)).toBe(true);
    }).pipe(Effect.provide(layerTest)),
  );
});
