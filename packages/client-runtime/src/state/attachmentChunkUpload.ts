// @effect-diagnostics globalTimers:off - Promise-based so web XHR and React Native share it, outside an Effect runtime.
import { ATTACHMENT_UPLOAD_CHUNK_BYTES } from "@ankielcode/contracts";
import * as Schema from "effect/Schema";

export interface AttachmentChunkResponse {
  readonly status: number;
  /** The server's part size, from the JSON body of a 200 or 409. */
  readonly offset?: number;
}

/** The server refused a chunk, or answered with an offset the upload cannot use. */
export class AttachmentChunkRejectedError extends Schema.TaggedError<AttachmentChunkRejectedError>()(
  "AttachmentChunkRejectedError",
  { status: Schema.Number },
) {
  override get message(): string {
    return `Attachment upload rejected (${this.status})`;
  }
}

export const isAttachmentChunkRejectedError = Schema.is(AttachmentChunkRejectedError);

// Rides out about 2.5 minutes of lost network before the upload restarts from zero.
const MAX_CONSECUTIVE_FAILURES = 10;
const RETRYABLE_GATEWAY_STATUSES = new Set([502, 503, 504]);

const defaultRetryDelayMs = (failures: number) => Math.min(30_000, 1000 * 2 ** (failures - 1));

function abortError(signal: AbortSignal): unknown {
  // React Native has no DOMException, and its AbortSignal may lack `reason`.
  return signal.reason ?? Object.assign(new Error("Upload cancelled"), { name: "AbortError" });
}

function sleepWithSignal(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Parses the `{ offset }` body a 200 or 409 chunk response carries. */
export function parseAttachmentChunkOffset(body: string): number | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" &&
      parsed !== null &&
      "offset" in parsed &&
      typeof parsed.offset === "number"
      ? parsed.offset
      : undefined;
  } catch {
    return undefined;
  }
}

/** Appends the chunk's `offset` query parameter to a resolved upload URL. */
export function attachmentChunkUrl(url: string, offset: number): string {
  return `${url}${url.includes("?") ? "&" : "?"}offset=${offset}`;
}

/**
 * Sends a minted upload as sequential chunks, resyncing on 409 and retrying thrown sends at the
 * same offset. Gives up on the tenth consecutive failure without progress, rethrowing its error.
 */
export async function uploadAttachmentInChunks(input: {
  readonly sizeBytes: number;
  readonly chunkBytes?: number;
  /** Sends bytes `[offset, offset + length)`; throws on network errors and timeouts. */
  readonly sendChunk: (
    offset: number,
    length: number,
    onChunkProgress: (sentBytes: number) => void,
  ) => Promise<AttachmentChunkResponse>;
  readonly onProgress?: (progress: number) => void;
  readonly signal?: AbortSignal;
  readonly retryDelayMs?: (consecutiveFailures: number) => number;
  readonly sleep?: (ms: number, signal: AbortSignal | undefined) => Promise<void>;
}): Promise<void> {
  const { sizeBytes, signal } = input;
  const chunkBytes = input.chunkBytes ?? ATTACHMENT_UPLOAD_CHUNK_BYTES;
  const retryDelayMs = input.retryDelayMs ?? defaultRetryDelayMs;
  const sleep = input.sleep ?? sleepWithSignal;
  const reportProgress = (bytes: number) =>
    input.onProgress?.(sizeBytes > 0 ? Math.min(1, bytes / sizeBytes) : 1);

  let offset = 0;
  let failures = 0;
  const failWithoutProgress = async (error: unknown) => {
    failures += 1;
    if (failures >= MAX_CONSECUTIVE_FAILURES) throw error;
    await sleep(retryDelayMs(failures), signal);
  };

  // An empty file still sends one request, so the server publishes it.
  for (;;) {
    if (signal?.aborted) throw abortError(signal);
    const sentOffset = offset;
    const length = Math.min(chunkBytes, sizeBytes - sentOffset);
    let response: AttachmentChunkResponse;
    try {
      response = await input.sendChunk(sentOffset, length, (sentBytes) => {
        if (!signal?.aborted) reportProgress(sentOffset + Math.min(sentBytes, length));
      });
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      await failWithoutProgress(error);
      continue;
    }
    if (signal?.aborted) throw abortError(signal);
    if (response.status === 204) {
      reportProgress(sizeBytes);
      return;
    }
    if (RETRYABLE_GATEWAY_STATUSES.has(response.status)) {
      // The relay answers these when the host drops or stalls; the next 409 reports what landed.
      await failWithoutProgress(new AttachmentChunkRejectedError({ status: response.status }));
      continue;
    }
    if (response.status !== 200 && response.status !== 409) {
      throw new AttachmentChunkRejectedError({ status: response.status });
    }
    const next = response.offset;
    if (next === undefined || !Number.isSafeInteger(next) || next < 0 || next > sizeBytes) {
      throw new AttachmentChunkRejectedError({ status: response.status });
    }
    if (next === sizeBytes) {
      if (response.status === 409) {
        reportProgress(sizeBytes);
        return;
      }
      // A 200 that reports every byte without publishing leaves the upload unfinished.
      throw new AttachmentChunkRejectedError({ status: response.status });
    }
    offset = next;
    reportProgress(offset);
    if (next > sentOffset) {
      failures = 0;
    } else if (next === sentOffset) {
      // An answer that does not move the offset would otherwise resend the same chunk forever.
      await failWithoutProgress(new AttachmentChunkRejectedError({ status: response.status }));
    }
  }
}
