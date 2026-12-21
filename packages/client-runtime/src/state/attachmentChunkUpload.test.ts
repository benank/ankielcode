import { describe, expect, it } from "@effect/vitest";

import {
  AttachmentChunkRejectedError,
  attachmentChunkUrl,
  parseAttachmentChunkOffset,
  uploadAttachmentInChunks,
  type AttachmentChunkResponse,
} from "./attachmentChunkUpload.ts";

type Step = AttachmentChunkResponse | Error;

/** Answers each chunk with the next scripted step, recording what was sent and slept. */
function harness(sizeBytes: number, steps: ReadonlyArray<Step>, signal?: AbortSignal) {
  const sent: Array<readonly [offset: number, length: number]> = [];
  const sleeps: number[] = [];
  const progress: number[] = [];
  let index = 0;
  const run = uploadAttachmentInChunks({
    sizeBytes,
    chunkBytes: 4,
    ...(signal ? { signal } : {}),
    sendChunk: async (offset, length, onChunkProgress) => {
      sent.push([offset, length]);
      onChunkProgress(length);
      const step = steps[index++];
      if (step === undefined) throw new Error(`unscripted chunk at ${offset}`);
      if (step instanceof Error) throw step;
      return step;
    },
    onProgress: (value) => progress.push(value),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { run, sent, sleeps, progress };
}

describe("uploadAttachmentInChunks", () => {
  it("sends sequential chunks until the server publishes", async () => {
    const upload = harness(10, [
      { status: 200, offset: 4 },
      { status: 200, offset: 8 },
      { status: 204 },
    ]);
    await upload.run;
    expect(upload.sent).toEqual([
      [0, 4],
      [4, 4],
      [8, 2],
    ]);
    expect(upload.progress.at(-1)).toBe(1);
    expect(upload.progress.every((value, i) => i === 0 || value >= upload.progress[i - 1]!)).toBe(
      true,
    );
  });

  it("continues from the offset the server reports", async () => {
    const upload = harness(10, [{ status: 200, offset: 2 }, { status: 204 }]);
    await upload.run;
    expect(upload.sent).toEqual([
      [0, 4],
      [2, 4],
    ]);
  });

  it("resyncs to a 409 offset and finishes when it covers the whole file", async () => {
    const resync = harness(10, [{ status: 409, offset: 6 }, { status: 204 }]);
    await resync.run;
    expect(resync.sent).toEqual([
      [0, 4],
      [6, 4],
    ]);

    const alreadyDone = harness(10, [{ status: 409, offset: 10 }]);
    await alreadyDone.run;
    expect(alreadyDone.sent).toEqual([[0, 4]]);
    expect(alreadyDone.progress.at(-1)).toBe(1);
  });

  it("retries a failed chunk at the same offset with backoff, resetting on progress", async () => {
    const upload = harness(10, [
      new Error("offline"),
      new Error("offline"),
      { status: 200, offset: 4 },
      new Error("offline"),
      { status: 409, offset: 6 },
      { status: 204 },
    ]);
    await upload.run;
    expect(upload.sent).toEqual([
      [0, 4],
      [0, 4],
      [0, 4],
      [4, 4],
      [4, 4],
      [6, 4],
    ]);
    expect(upload.sleeps).toEqual([1000, 2000, 1000]);
  });

  it("gives up on the tenth consecutive failure without progress", async () => {
    const lastError = new Error("still offline");
    const upload = harness(10, [
      ...Array.from({ length: 9 }, () => new Error("offline")),
      lastError,
    ]);
    await expect(upload.run).rejects.toBe(lastError);
    expect(upload.sent).toHaveLength(10);
    expect(upload.sleeps).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000, 30_000, 30_000]);
  });

  it("counts answers that do not move the offset as failures", async () => {
    const upload = harness(
      10,
      Array.from({ length: 10 }, () => ({ status: 409, offset: 0 })),
    );
    await expect(upload.run).rejects.toBeInstanceOf(AttachmentChunkRejectedError);
    expect(upload.sent).toHaveLength(10);
  });

  it("retries relay gateway errors and resyncs from the next answer", async () => {
    const upload = harness(10, [
      { status: 502 },
      { status: 504 },
      { status: 409, offset: 4 },
      { status: 200, offset: 8 },
      { status: 204 },
    ]);
    await upload.run;
    expect(upload.sent).toEqual([
      [0, 4],
      [0, 4],
      [0, 4],
      [4, 4],
      [8, 2],
    ]);
    expect(upload.sleeps).toEqual([1000, 2000]);
  });

  it("fails on other statuses and unusable offsets", async () => {
    for (const step of [
      { status: 413 },
      { status: 500 },
      { status: 200 },
      { status: 200, offset: 11 },
      { status: 409, offset: -1 },
      { status: 200, offset: 10 },
    ]) {
      const upload = harness(10, [step]);
      await expect(upload.run).rejects.toMatchObject({ status: step.status });
      expect(upload.sent).toHaveLength(1);
    }
  });

  it("stops when aborted instead of retrying", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const sleeps: number[] = [];
    let calls = 0;
    const run = uploadAttachmentInChunks({
      sizeBytes: 10,
      chunkBytes: 4,
      signal: controller.signal,
      sendChunk: async () => {
        calls += 1;
        controller.abort(reason);
        throw new Error("xhr aborted");
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(run).rejects.toBe(reason);
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("stops when aborted during backoff", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    let calls = 0;
    const run = uploadAttachmentInChunks({
      sizeBytes: 10,
      chunkBytes: 4,
      signal: controller.signal,
      sendChunk: async () => {
        calls += 1;
        throw new Error("offline");
      },
      sleep: async () => {
        controller.abort(reason);
        throw reason;
      },
    });
    await expect(run).rejects.toBe(reason);
    expect(calls).toBe(1);
  });

  it("sends one empty request for an empty file", async () => {
    const upload = harness(0, [{ status: 204 }]);
    await upload.run;
    expect(upload.sent).toEqual([[0, 0]]);
  });
});

describe("attachmentChunkUrl", () => {
  it("appends offset to URLs with and without a query", () => {
    expect(attachmentChunkUrl("https://host/api/attachments/upload/t", 8)).toBe(
      "https://host/api/attachments/upload/t?offset=8",
    );
    expect(attachmentChunkUrl("https://host/upload?token=abc", 0)).toBe(
      "https://host/upload?token=abc&offset=0",
    );
  });
});

describe("parseAttachmentChunkOffset", () => {
  it("reads only a numeric offset", () => {
    expect(parseAttachmentChunkOffset('{"offset":42}')).toBe(42);
    expect(parseAttachmentChunkOffset('{"offset":"42"}')).toBeUndefined();
    expect(parseAttachmentChunkOffset("")).toBeUndefined();
    expect(parseAttachmentChunkOffset("<html>")).toBeUndefined();
  });
});
