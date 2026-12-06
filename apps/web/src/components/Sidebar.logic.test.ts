import { scopeThreadRef, scopedThreadKey } from "@ankielcode/client-runtime/environment";
import { ProviderInstanceId, RunId, ThreadId } from "@ankielcode/contracts";
import { expect, it } from "vite-plus/test";
import { makeThreadFixture } from "../test-fixtures";
import { resolveSidebarFolderStatus } from "./Sidebar.logic";

const completedAt = "2026-01-01T00:01:00.000Z";
const now = "2026-01-01T00:03:00.000Z";
const setup = () => {
  const previouslyVisitedAt = "2026-01-01T00:00:00.000Z";
  const runId = RunId.make("completed");
  const unread = makeThreadFixture({
    runtime: null,
    lastVisitedAt: previouslyVisitedAt,
    latestRun: {
      runId,
      status: "completed",
      requestedAt: previouslyVisitedAt,
      startedAt: previouslyVisitedAt,
      completedAt,
      assistantMessageId: null,
    },
  });
  const running = makeThreadFixture({
    id: ThreadId.make("running"),
    runtime: {
      status: "running",
      activeRunId: RunId.make("active"),
      providerInstanceId: ProviderInstanceId.make("test"),
      providerName: null,
      lastError: null,
      updatedAt: now,
    },
  });
  const key = scopedThreadKey(scopeThreadRef(unread.environmentId, unread.id));
  const folder = {
    hiddenThreads: [unread],
    shownThreads: [],
    childRowsByRoot: new Map(),
    localLastVisitedAtById: {},
    now,
  };
  return { unread, running, key, folder, previouslyVisitedAt };
};

it("prioritizes work in hidden chats, the open chat, and nested chats", () => {
  const { unread, running, key, folder } = setup();
  expect(resolveSidebarFolderStatus({ ...folder, hiddenThreads: [unread, running] })).toBe(
    "working",
  );
  expect(resolveSidebarFolderStatus({ ...folder, shownThreads: [running] })).toBe("working");
  expect(
    resolveSidebarFolderStatus({
      ...folder,
      shownThreads: [{ ...running, blockedOnThreadWait: true }],
    }),
  ).toBe("working");
  expect(
    resolveSidebarFolderStatus({
      ...folder,
      shownThreads: [unread],
      hiddenThreads: [],
      childRowsByRoot: new Map([[key, [{ thread: running }]]]),
    }),
  ).toBe("working");
});

it("shows done only for a hidden unread completion", () => {
  const { unread, key, folder, previouslyVisitedAt } = setup();
  expect(resolveSidebarFolderStatus(folder)).toBe("done");
  expect(
    resolveSidebarFolderStatus({
      ...folder,
      hiddenThreads: [{ ...unread, lastVisitedAt: completedAt }],
    }),
  ).toBeNull();
  expect(
    resolveSidebarFolderStatus({
      ...folder,
      hiddenThreads: [{ ...unread, lastVisitedAt: undefined }],
      localLastVisitedAtById: { [key]: previouslyVisitedAt },
    }),
  ).toBe("done");
  expect(
    resolveSidebarFolderStatus({
      ...folder,
      hiddenThreads: [{ ...unread, snoozedUntil: "2026-01-01T00:02:00.000Z" }],
    }),
  ).toBeNull();
  expect(resolveSidebarFolderStatus({ ...folder, hiddenThreads: [] })).toBeNull();
});
