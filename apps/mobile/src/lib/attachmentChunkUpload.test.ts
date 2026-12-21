import { File } from "expo-file-system";
import { describe, expect, it, vi } from "vite-plus/test";

import { sendAttachmentFileChunk } from "./attachmentChunkUpload";

const fs = vi.hoisted(() => {
  const files = new Map<string, Uint8Array>();
  const openHandles = new Set<object>();
  const uploads: Array<{ uri: string; url: string; bytes: Uint8Array }> = [];
  let respond: () => Promise<{ status: number; body: string }> = async () => ({
    status: 204,
    body: "",
  });

  class MockFile {
    readonly uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }
    get exists() {
      return files.has(this.uri);
    }
    get size() {
      return files.get(this.uri)?.byteLength ?? 0;
    }
    create() {
      files.set(this.uri, new Uint8Array());
    }
    async write(bytes: Uint8Array) {
      files.set(this.uri, bytes.slice());
    }
    delete() {
      files.delete(this.uri);
    }
    open() {
      const data = files.get(this.uri)!;
      const handle = {
        offset: 0,
        readBytes: async (length: number) => {
          const chunk = data.slice(handle.offset, handle.offset + length);
          handle.offset += chunk.byteLength;
          return chunk;
        },
        close: () => openHandles.delete(handle),
      };
      openHandles.add(handle);
      return handle;
    }
    async upload(url: string) {
      uploads.push({ uri: this.uri, url, bytes: files.get(this.uri)!.slice() });
      return { ...(await respond()), headers: {} };
    }
  }

  return {
    MockFile,
    files,
    openHandles,
    uploads,
    reset(next: typeof respond) {
      files.clear();
      openHandles.clear();
      uploads.length = 0;
      respond = next;
    },
  };
});

vi.mock("expo-file-system", () => ({
  File: fs.MockFile,
  FileMode: { ReadOnly: "r" },
  Paths: { cache: { uri: "file:///cache" } },
  UploadType: { BINARY_CONTENT: 0 },
}));
vi.mock("./uuid", () => ({ uuidv4: () => "chunk" }));

const SOURCE_URI = "file:///documents/video.mov";
const sourceBytes = Uint8Array.from({ length: 20 }, (_, index) => index);

describe("sendAttachmentFileChunk", () => {
  it.each([
    {
      name: "sends a middle range through a temp file and reads the next offset",
      url: "https://host/upload?token=t",
      offset: 8,
      length: 8,
      response: { status: 200, body: '{"offset":16}' },
      expected: { status: 200, offset: 16 },
      uploadedUri: "file:///cache/ankiel-upload-chunk-chunk",
      uploadedUrl: "https://host/upload?token=t&offset=8",
      uploadedBytes: sourceBytes.slice(8, 16),
    },
    {
      name: "uploads a single-chunk file directly",
      url: "https://host/upload",
      offset: 0,
      length: 20,
      response: { status: 204, body: "" },
      expected: { status: 204 },
      uploadedUri: SOURCE_URI,
      uploadedUrl: "https://host/upload?offset=0",
      uploadedBytes: sourceBytes,
    },
    {
      name: "reports the server's offset on a conflict",
      url: "https://host/upload",
      offset: 16,
      length: 4,
      response: { status: 409, body: '{"offset":8}' },
      expected: { status: 409, offset: 8 },
      uploadedUri: "file:///cache/ankiel-upload-chunk-chunk",
      uploadedUrl: "https://host/upload?offset=16",
      uploadedBytes: sourceBytes.slice(16, 20),
    },
    {
      name: "ignores the body of a refused chunk",
      url: "https://host/upload",
      offset: 8,
      length: 8,
      response: { status: 413, body: '{"offset":8}' },
      expected: { status: 413 },
      uploadedUri: "file:///cache/ankiel-upload-chunk-chunk",
      uploadedUrl: "https://host/upload?offset=8",
      uploadedBytes: sourceBytes.slice(8, 16),
    },
  ])("$name", async (row) => {
    fs.reset(async () => row.response);
    fs.files.set(SOURCE_URI, sourceBytes);

    const result = await sendAttachmentFileChunk({
      source: new File(SOURCE_URI),
      url: row.url,
      offset: row.offset,
      length: row.length,
      mimeType: "video/quicktime",
      signal: new AbortController().signal,
    });

    expect(result).toEqual(row.expected);
    expect(fs.uploads).toEqual([
      { uri: row.uploadedUri, url: row.uploadedUrl, bytes: row.uploadedBytes },
    ]);
    expect([...fs.files.keys()]).toEqual([SOURCE_URI]);
    expect(fs.openHandles.size).toBe(0);
  });

  it("removes the temp chunk when the transfer fails", async () => {
    fs.reset(async () => {
      throw new Error("network lost");
    });
    fs.files.set(SOURCE_URI, sourceBytes);

    await expect(
      sendAttachmentFileChunk({
        source: new File(SOURCE_URI),
        url: "https://host/upload",
        offset: 8,
        length: 8,
        mimeType: "video/quicktime",
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("network lost");
    expect([...fs.files.keys()]).toEqual([SOURCE_URI]);
    expect(fs.openHandles.size).toBe(0);
  });
});
