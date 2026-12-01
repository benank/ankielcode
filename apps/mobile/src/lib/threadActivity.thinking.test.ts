import { MessageId, ThreadId } from "@ankielcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { liveThinkingSince, type ThreadFeedEntry } from "./threadActivity";

const turnStart = "2026-11-30T00:00:00.000Z";

function assistantMessage(updatedAt: string): ThreadFeedEntry {
  return {
    type: "message",
    id: "message",
    createdAt: turnStart,
    message: {
      id: MessageId.make("message"),
      role: "assistant",
      text: "Done.",
      attachments: [],
      runId: null,
      streaming: false,
      visibility: "local",
      sourceThreadId: ThreadId.make("thread"),
      createdAt: turnStart,
      updatedAt,
    },
  };
}

describe("liveThinkingSince", () => {
  it("counts from the latest finished feed entry", () => {
    expect(liveThinkingSince([assistantMessage("2026-11-30T00:02:00.000Z")], turnStart)).toBe(
      "2026-11-30T00:02:00.000Z",
    );
  });

  it("never starts before the turn", () => {
    expect(liveThinkingSince([assistantMessage("2026-11-29T23:00:00.000Z")], turnStart)).toBe(
      turnStart,
    );
    expect(liveThinkingSince([], turnStart)).toBe(turnStart);
  });
});
