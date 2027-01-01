import "~/index.css";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@ankielcode/client-runtime/environment";
import { ORCHESTRATION_V2_WS_METHODS, ThreadId, WS_METHODS } from "@ankielcode/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@ankielcode/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  publishFakeThreadUpdate,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  // 204 publishes the upload after its only chunk.
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(204);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));
vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it("the sidebar reveals recent children and moves streaming work without opening it", async () => {
  await page.viewport(1200, 800);
  const now = DateTime.makeUnsafe("2026-03-17T19:30:00.000Z");
  using _clock = vi.spyOn(Date, "now").mockReturnValue(DateTime.toEpochMillis(now));
  const parent = threadWithHistory("agent-parent", 1);
  const recent = Array.from({ length: 6 }, (_, i) => ({
    ...threadWithHistory(`recent-${i}`, 1),
    providerSubagentOf: parent.id,
    createdAt: DateTime.subtract(now, { minutes: i + 1 }),
  }));
  const history = threadWithHistory("working", 1);
  const active = {
    ...history,
    providerSubagentOf: parent.id,
    createdAt: DateTime.subtract(now, { hours: 2 }),
    runs: [{ ...history.runs[0]!, status: "running" as const, completedAt: null }],
  };
  using _environment = installFakeEnvironment([parent, active, ...recent]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  const titles = () =>
    [...document.querySelectorAll('[data-testid="sidebar-row-child"]')].map((row) =>
      row.getAttribute("data-sidebar-title"),
    );
  const names = recent.map((child) => child.title);
  await vi.waitFor(() => expect(titles()).toEqual([...names.slice(0, 5), active.title]));
  await page.getByRole("button", { name: "Show more", exact: true }).click();
  await vi.waitFor(() => expect(titles()).toEqual([...names, active.title]));
  await page.getByRole("button", { name: "Show less", exact: true }).click();
  publishFakeThreadUpdate({ ...active, updatedAt: now });
  await vi.waitFor(() => expect(titles()).toEqual([active.title, ...names.slice(0, 5)]));
});

it("a failed image-only first send of a new thread keeps the new draft", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-image-only-interrupted");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-image-only-interrupted"),
    });
  // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
  using launch = holdRpc(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  await userEvent.keyboard("next draft");
  await expect.element(editor).toHaveTextContent("next draft");
  launch.release();

  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await expect.element(editor).toHaveTextContent("next draft");
  // With no text there is nothing to copy.
  expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
});

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("pasting text and pressing Enter sends it on an existing thread", async () => {
  const thread = threadWithHistory("plain-send", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for plain-send.")).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", "hello there");
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: thread.id,
        text: "hello there",
      }),
    ),
  );
});

it.each([
  { name: "large file.zip", type: "application/zip", size: 11_000_000 },
  { name: "S5 CAR.MOV", type: "application/octet-stream", size: 42, video: true },
  { name: "clip", type: "video/mp4", size: 42, noPath: true },
  { name: "Finder.mp4", type: "video/mp4", size: 42, video: true, paste: true },
])("handles $name without uploading it", async ({ name, type, size, noPath, paste, video }) => {
  const thread = threadWithHistory("path-attachment", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText("Answer 0 for path-attachment.")).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  if (video) {
    await userEvent.click(editor);
    await insertText("Compare this clip");
  }
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(new File([new ArrayBuffer(size)], name, { type }));
  const path = `/Users/benank/Downloads/${name}`;
  const mint = vi.fn(() => Effect.die("A path reference must never request an upload"));
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, mint);
  if (paste) dataTransfer.setData("text/plain", name);
  // Supply the native file path only while the composer reads it.
  vi.stubGlobal("desktopBridge", {
    getPathForFile: () => (noPath ? "" : path),
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
  });
  try {
    const options = { bubbles: true, cancelable: true };
    editor
      .element()
      .dispatchEvent(
        paste
          ? new ClipboardEvent("paste", { ...options, clipboardData: dataTransfer })
          : new DragEvent("drop", { ...options, dataTransfer }),
      );
  } finally {
    vi.unstubAllGlobals();
  }

  if (noPath) {
    await expect.element(page.getByText(/Videos stay local/)).toBeVisible();
    expect(mint).not.toHaveBeenCalled();
    return;
  }
  if (video) {
    await expect.element(page.getByRole("button", { name: `Play ${name}` })).toBeVisible();
    expect(editor.element().textContent?.trim()).toBe("Compare this clip");
  } else {
    await expect.element(page.getByRole("button", { name: `Preview ${path}` })).toBeVisible();
  }
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: thread.id,
        text: video ? "Compare this clip" : `[${name}](${encodeURI(path)})`,
        attachments: video
          ? [
              expect.objectContaining({
                type: "file",
                name,
                localVideo: { environmentId: ENVIRONMENT_ID, path },
              }),
            ]
          : [],
      }),
    ),
  );
  expect(mint).not.toHaveBeenCalled();
});

it.each(["paste", "drop"])(
  "attaches an image on %s without changing the prompt",
  async (eventType) => {
    const thread = threadWithHistory("media-attachment", 1);
    using _environment = installFakeEnvironment([thread], { acceptCommands: true });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
    );
    await router.load();
    await using _app = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    using _uploads = acceptAttachmentUploads();
    await expect.element(page.getByText("Answer 0 for media-attachment.")).toBeVisible();
    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    await insertText("Compare these colors");
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([PNG], "colors.png", { type: "image/png" }));
    const options = { bubbles: true, cancelable: true };
    editor
      .element()
      .dispatchEvent(
        eventType === "paste"
          ? new ClipboardEvent("paste", { ...options, clipboardData: dataTransfer })
          : new DragEvent("drop", { ...options, dataTransfer }),
      );

    await expect.element(page.getByRole("button", { name: "Preview colors.png" })).toBeEnabled();
    expect(editor.element().textContent?.trim()).toBe("Compare these colors");
    await userEvent.click(editor);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({
          type: "message.dispatch",
          threadId: thread.id,
          text: "Compare these colors",
          attachments: [expect.objectContaining({ type: "image", name: "colors.png" })],
        }),
      ),
    );
  },
);

it("picking /clear while editing a queued message does not arm a fresh session", async () => {
  const name = "clear-queued-edit";
  const history = threadWithHistory(name, 2);
  const thread = {
    ...history,
    runs: [
      { ...history.runs[0]!, status: "running" as const, completedAt: null },
      { ...history.runs[1]!, status: "queued" as const, startedAt: null, completedAt: null },
    ],
    items: history.items
      .filter((item) => item.id !== `${name}-assistant-1`)
      .map((item) =>
        item.type === "user_message" && item.id === `${name}-user-1`
          ? {
              ...item,
              attachments: [
                {
                  type: "file" as const,
                  id: "queued-video",
                  name: "queued clip.mp4",
                  mimeType: "video/mp4",
                  sizeBytes: 42,
                  localVideo: { environmentId: ENVIRONMENT_ID, path: "/tmp/queued clip.mp4" },
                },
              ],
            }
          : item,
      ),
  };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const createAssetUrl = vi.fn((_request: unknown) =>
    Effect.succeed({ relativeUrl: "/queued-video", expiresAt: 0 }),
  );
  using _videoAsset = answerRpc(WS_METHODS.assetsCreateUrl, createAssetUrl);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await page.getByRole("button", { name: "Edit queued message" }).click();
  await expect.element(page.getByText("Editing in the composer")).toBeVisible();
  await page.getByRole("button", { name: "Play queued clip.mp4" }).click();
  await expect.element(page.getByRole("dialog", { name: "Expanded video preview" })).toBeVisible();
  await vi.waitFor(() =>
    expect(createAssetUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: { _tag: "media-file", threadId: thread.id, path: "/tmp/queued clip.mp4" },
      }),
    ),
  );
  await page.getByRole("button", { name: "Close video preview" }).click();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  await insertText("/");
  await expect.element(page.getByRole("option", { name: /^\/model/ })).toBeVisible();

  // The queued edit owns the composer, as on mobile, so /clear must not arm the next send.
  expect(page.getByRole("option", { name: /^\/clear/ }).query()).toBeNull();
  await expect.element(page.getByText("Editing in the composer")).toBeVisible();
  await expect
    .element(page.getByText("Your next message starts a fresh session"))
    .not.toBeInTheDocument();
});
