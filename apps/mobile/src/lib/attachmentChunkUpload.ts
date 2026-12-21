import {
  attachmentChunkUrl,
  parseAttachmentChunkOffset,
  type AttachmentChunkResponse,
} from "@ankielcode/client-runtime/state/attachment-chunk-upload";
import type { File as ExpoFile } from "expo-file-system";

import { uuidv4 } from "./uuid";

/**
 * Sends bytes [offset, offset + length) of `source` as one chunk. The range goes through a temp
 * file so native code streams the request; at most one chunk is held in JS. Rejects only when the
 * native transfer fails; every HTTP response resolves.
 */
export async function sendAttachmentFileChunk(input: {
  readonly source: ExpoFile;
  readonly url: string;
  readonly offset: number;
  readonly length: number;
  readonly mimeType: string;
  readonly signal: AbortSignal;
  readonly onChunkProgress?: (bytesSent: number) => void;
}): Promise<AttachmentChunkResponse> {
  const { File, FileMode, Paths, UploadType } = await import("expo-file-system");
  input.signal.throwIfAborted();
  const wholeFile = input.offset === 0 && input.length === input.source.size;
  const body = wholeFile ? input.source : new File(Paths.cache, `ankiel-upload-chunk-${uuidv4()}`);
  try {
    if (!wholeFile) {
      const handle = input.source.open(FileMode.ReadOnly);
      let bytes: Uint8Array;
      try {
        handle.offset = input.offset;
        bytes = await handle.readBytes(input.length);
      } finally {
        handle.close();
      }
      if (bytes.byteLength !== input.length) {
        throw new Error("The attachment changed on disk while it was uploading.");
      }
      body.create();
      await body.write(bytes);
      input.signal.throwIfAborted();
    }
    const { onChunkProgress } = input;
    const result = await body.upload(attachmentChunkUrl(input.url, input.offset), {
      httpMethod: "POST",
      uploadType: UploadType.BINARY_CONTENT,
      headers: { "Content-Type": input.mimeType },
      signal: input.signal,
      ...(onChunkProgress
        ? {
            // Native events carry Int64 counts, which expo-modules-jsi delivers as BigInt despite the `number` type.
            onProgress: ({ bytesSent }) => onChunkProgress(Number(bytesSent)),
          }
        : {}),
    });
    const offset =
      result.status === 200 || result.status === 409
        ? parseAttachmentChunkOffset(result.body)
        : undefined;
    return offset === undefined ? { status: result.status } : { status: result.status, offset };
  } finally {
    if (!wholeFile && body.exists) body.delete();
  }
}
