import { ChatAttachmentId, EnvironmentId, MessageId } from "@ankielcode/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { prepareRevertedMessageAttachments } from "./ChatView.logic";

describe("prepareRevertedMessageAttachments", () => {
  it("restores files by id without downloading them", async () => {
    const video = {
      type: "file",
      id: ChatAttachmentId.make("thread-1-00000000-0000-4000-8000-000000000001-mov"),
      name: "capture.mov",
      mimeType: "video/quicktime",
      sizeBytes: 8 * 1024 ** 3,
    } as const;
    const createAssetUrl = vi.fn();

    await expect(
      prepareRevertedMessageAttachments({
        message: {
          id: MessageId.make("message-1"),
          role: "user",
          text: "",
          attachments: [video],
          runId: null,
          streaming: false,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
        environmentId: EnvironmentId.make("environment-1"),
        httpBaseUrl: "http://localhost",
        createAssetUrl,
      }),
    ).resolves.toEqual({ images: [], files: [video] });
    expect(createAssetUrl).not.toHaveBeenCalled();
  });
});
