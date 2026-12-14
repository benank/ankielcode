import { ThreadId } from "@ankielcode/contracts";
import { chatMarkdownHostImagePaths } from "@ankielcode/shared/markdownPipeline";
import { describe, expect, it } from "vite-plus/test";

import { imageSnapshotLookup, resolveMediaSource } from "../mediaSource.ts";
import {
  resolveViewedImageAsset,
  workEntriesViewedImages,
  type WorkLogPresentationEntry,
} from "./presentation.ts";

const threadId = ThreadId.make("thread-1");

const viewed = (id: string, snapshotId?: string): WorkLogPresentationEntry => ({
  id,
  createdAt: "2026-12-13T00:00:00.000Z",
  label: "Viewed image",
  tone: "tool",
  viewedImagePath: "/tmp/shots/screen.png",
  ...(snapshotId === undefined ? {} : { viewedImageSnapshotId: snapshotId }),
});

describe("shown image snapshots", () => {
  it("keeps each snapshot of one path as its own image", () => {
    const images = workEntriesViewedImages([
      viewed("a", "thread-1-a"),
      viewed("b", "thread-1-b"),
      viewed("c", "thread-1-a"),
    ]);
    expect(images).toEqual([
      { path: "/tmp/shots/screen.png", snapshotId: "thread-1-a" },
      { path: "/tmp/shots/screen.png", snapshotId: "thread-1-b" },
    ]);
    expect(
      resolveViewedImageAsset(images[1]!.path, { threadId, snapshotId: images[1]!.snapshotId })
        ?.resource,
    ).toEqual({
      _tag: "media-file",
      threadId,
      path: "/tmp/shots/screen.png",
      snapshotId: "thread-1-b",
    });
  });

  it("finds a reply's snapshot by the path its markdown names, but never for relative paths", () => {
    const markdown = "![a](/tmp/shots/screen.png)\n\n![b](shots/local.png)";
    const [path] = chatMarkdownHostImagePaths(markdown);
    expect(chatMarkdownHostImagePaths(markdown)).toEqual(["/tmp/shots/screen.png"]);
    const snapshotIdForPath = imageSnapshotLookup([{ path: path!, snapshotId: "thread-1-a" }]);
    const resolve = (source: string) => {
      const media = resolveMediaSource(source, {
        threadId,
        workspaceRoot: "/tmp",
        snapshotIdForPath,
      });
      return media?.access === "environment" ? media.resource : null;
    };
    expect(resolve("/tmp/shots/screen.png")?.snapshotId).toBe("thread-1-a");
    expect(resolve("shots/screen.png")?.snapshotId).toBeUndefined();
  });
});
