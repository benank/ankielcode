import { ThreadId, type OrchestrationV2TurnItem } from "@ankielcode/contracts";
import { TurnItemId } from "@ankielcode/contracts";
import { liveWorkPixelKind } from "@ankielcode/client-runtime/work-log/presentation";
import { DateTime } from "effect";
import { type TimelineEntry } from "../../session-logic";
import { describe, expect, it } from "vite-plus/test";
import { MessageId, RunId } from "@ankielcode/contracts";
import {
  deriveMessagesTimelineRows,
  liveThinkingSince,
  liveWorkEntryLabel,
  resolveAssistantMessageCopyState,
} from "./MessagesTimeline.logic";

describe("resolveAssistantMessageCopyState", () => {
  it("copies the rendered representation of Codex directives", () => {
    expect(
      resolveAssistantMessageCopyState({
        showCopyButton: true,
        text: [
          'Created :codex-file-citation{path="outputs/report.xlsx" purpose="output"}.',
          "",
          '::artifact-template{skill_name="artifact-template-hello-world" skill_directory="/Users/test/.codex/skills/artifact-template-hello-world" display_name="Hello World" artifact_kind="document"}',
        ].join("\n"),
        streaming: false,
      }),
    ).toEqual({
      text: "Created [report.xlsx](<outputs/report.xlsx>).\n\nHello World (Document template)",
      visible: true,
    });
  });
});

describe("deriveMessagesTimelineRows", () => {
  it.each([
    ["html-render", "reply-run", true],
    ["mcp-app", "reply-run", true],
    ["html-render", "other-run", false],
    ["html-render", null, false],
    [null, null, false],
  ] as const)("suppresses the empty fallback for %s in %s: %s", (kind, renderRun, expected) => {
    const at = "2026-11-06T00:00:00Z";
    const runId = RunId.make("reply-run");
    const renderBase = {
      id: "render",
      createdAt: at,
      runId: renderRun ? RunId.make(renderRun) : null,
    };
    const embedded: TimelineEntry[] =
      kind === "html-render"
        ? [
            {
              ...renderBase,
              kind,
              htmlRender: { attachmentId: "preview", title: "Preview", height: 420 },
            },
          ]
        : kind === "mcp-app"
          ? [
              {
                ...renderBase,
                kind,
                sourceThreadId: ThreadId.make("thread"),
                itemId: TurnItemId.make("app"),
                revision: "1",
                mcpApp: {
                  attachmentId: "app",
                  server: "weather",
                  tool: "weather",
                  resourceUri: "ui://weather",
                },
              },
            ]
          : [];
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [
        ...embedded,
        {
          kind: "message",
          id: "reply",
          createdAt: at,
          message: {
            id: MessageId.make("reply"),
            role: "assistant",
            runId,
            text: "",
            streaming: false,
            createdAt: at,
            updatedAt: at,
          },
        },
      ],
      latestRun: null,
      isWorking: false,
      activeTurnStartedAt: null,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const reply = rows.find((row) => row.kind === "message" && row.id === "reply");
    expect(reply).toMatchObject({ suppressEmptyResponse: expected });
  });

  it.each(["alone", "before tool", "before commentary and tool"])(
    "keeps an unfinished task update static %s",
    (placement) => {
      const runId = RunId.make("task-update-run");
      const at = "2026-11-06T00:00:00Z";
      const tasks: TimelineEntry = {
        kind: "work",
        id: "tasks",
        createdAt: at,
        entry: {
          id: "tasks",
          runId,
          createdAt: at,
          itemType: "todo_list",
          tone: "info",
          label: "Tasks 0/1 · Inspect the captures",
          toolLifecycleStatus: "inProgress",
        },
      };
      const commentary: TimelineEntry = {
        kind: "message",
        id: "commentary",
        createdAt: at,
        message: {
          id: MessageId.make("commentary"),
          role: "assistant",
          text: "Checking the rendering.",
          runId,
          streaming: false,
          createdAt: at,
          updatedAt: at,
        },
      };
      const tool: TimelineEntry = {
        kind: "work",
        id: "tool",
        createdAt: at,
        entry: {
          id: "tool",
          runId,
          createdAt: at,
          label: "Running sed",
          command: "sed",
          tone: "tool",
          toolLifecycleStatus: "inProgress",
        },
      };
      const rows = deriveMessagesTimelineRows({
        timelineEntries: [
          tasks,
          ...(placement === "before commentary and tool" ? [commentary] : []),
          ...(placement === "alone" ? [] : [tool]),
        ],
        runningRunId: runId,
        isWorking: true,
        activeTurnStartedAt: at,
        turnDiffSummaries: [],
        supportsConversationRollback: false,
      });
      expect(rows.find((row) => row.id === "tasks")).toMatchObject({
        kind: "work",
        groupedEntries: [tasks.entry],
      });
      expect(rows.filter((row) => row.kind === "work-live" && row.active)).toEqual(
        placement === "alone" ? [] : [expect.objectContaining({ entry: tool.entry })],
      );
    },
  );
});

describe("live activity after an answered request", () => {
  it.each([
    ["an answered approval", "approval_request", false],
    ["a finished tool", "command_execution", true],
  ] as const)("%s keeps the live row: %s", (_name, itemType, keepsLive) => {
    const runId = RunId.make("answered-run");
    const at = "2026-11-30T00:00:00Z";
    const entry: TimelineEntry = {
      kind: "work",
      id: "answered",
      createdAt: at,
      entry: {
        id: "answered",
        runId,
        createdAt: at,
        itemType,
        label: "Trust this project?",
        detail: "/workspace/project",
        tone: "tool",
        toolLifecycleStatus: "completed",
      },
    };
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [entry],
      runningRunId: runId,
      isWorking: true,
      activeTurnStartedAt: at,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    // The thinking row is the one that shows the provider's starting label, like a model load.
    expect(rows.some((row) => row.kind === "thinking")).toBe(!keepsLive);
    expect(rows.some((row) => row.kind === "work-live" && row.active)).toBe(keepsLive);
  });
});

describe("Codex sleep", () => {
  const runId = RunId.make("sleep-run");
  const at = "2026-11-30T00:00:00.000Z";
  const startedAtMs = Date.parse(at);
  const durationMs = 24 * 60_000;
  const sleepEntry = (
    status: "running" | "completed",
    completedAtMs?: number,
  ): Extract<TimelineEntry, { kind: "work" }> => {
    const item: OrchestrationV2TurnItem = {
      id: TurnItemId.make("sleep"),
      threadId: ThreadId.make("sleep-thread"),
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status,
      title: null,
      startedAt: DateTime.makeUnsafe(startedAtMs),
      completedAt: completedAtMs === undefined ? null : DateTime.makeUnsafe(completedAtMs),
      updatedAt: DateTime.makeUnsafe(completedAtMs ?? startedAtMs),
      type: "dynamic_tool",
      toolName: "clock.sleep",
      input: { durationMs, startedAtMs, ...(completedAtMs === undefined ? {} : { completedAtMs }) },
    };
    return {
      kind: "work",
      id: "sleep",
      createdAt: at,
      entry: {
        id: "sleep",
        runId,
        createdAt: at,
        itemType: "dynamic_tool",
        label: "clock.sleep",
        tone: "tool",
        toolLifecycleStatus: status === "running" ? "inProgress" : "completed",
        structuredPayload: item,
      },
    };
  };

  it("shows a running sleep as live waiting work instead of Thinking", () => {
    const sleep = sleepEntry("running");
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [sleep],
      runningRunId: runId,
      isWorking: true,
      activeTurnStartedAt: at,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    expect(rows.some((row) => row.kind === "thinking")).toBe(false);
    expect(rows.some((row) => row.kind === "work-live" && row.active)).toBe(true);
    const wakeTime = new Date(startedAtMs + durationMs).toLocaleTimeString(undefined, {
      hour: "numeric",
      minute: "2-digit",
    });
    expect(liveWorkEntryLabel(sleep.entry, undefined, true)).toBe(`Waiting until ${wakeTime}`);
    expect(liveWorkPixelKind(sleep.entry)).toBe("waiting");
  });

  it("shows the time actually waited once a steer ends it early", () => {
    const sleep = sleepEntry("completed", startedAtMs + 5 * 60_000);
    // A live row presents finished calls in the present tense; a finished sleep still reads as waited.
    expect(liveWorkEntryLabel(sleep.entry, undefined, true)).toBe("Waited 5m 0s");
    expect(liveWorkEntryLabel(sleep.entry, undefined, false)).toBe("Waited 5m 0s");
    expect(liveWorkPixelKind(sleep.entry)).toBeUndefined();
  });
});

describe("live thinking timer", () => {
  const turnStart = "2026-11-30T00:00:00.000Z";
  const approval = (createdAt: string): TimelineEntry => ({
    kind: "work",
    id: "approval",
    createdAt,
    entry: {
      id: "approval",
      runId: RunId.make("thinking-run"),
      createdAt,
      itemType: "approval_request",
      label: "Trust this project?",
      tone: "tool",
      toolLifecycleStatus: "completed",
    },
  });

  it("counts from the latest finished activity, not the turn start", () => {
    const rows = deriveMessagesTimelineRows({
      timelineEntries: [approval("2026-11-30T00:02:00.000Z")],
      runningRunId: RunId.make("thinking-run"),
      isWorking: true,
      activeTurnStartedAt: turnStart,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const thinking = rows.find((row) => row.kind === "thinking");
    expect(thinking?.kind === "thinking" && thinking.thinkingSince).toBe(
      "2026-11-30T00:02:00.000Z",
    );
  });

  it("never starts before the turn", () => {
    expect(liveThinkingSince([approval("2026-11-29T23:00:00.000Z")], turnStart)).toBe(turnStart);
    expect(liveThinkingSince([], turnStart)).toBe(turnStart);
  });
});

describe("v2 run and attempt history", () => {
  it("folds settled-turn commentary and work behind a Worked-for row", () => {
    const timelineEntries = [
      {
        id: "user-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:00Z",
        message: {
          id: "user-1" as never,
          role: "user" as const,
          text: "Build it",
          runId: null,
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          streaming: false,
        },
      },
      {
        id: "assistant-thought-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:05Z",
        message: {
          id: "assistant-thought" as never,
          role: "assistant" as const,
          text: "Looking around first.",
          runId: "turn-1" as never,
          createdAt: "2026-01-01T00:00:05Z",
          updatedAt: "2026-01-01T00:00:06Z",
          streaming: false,
        },
      },
      {
        id: "work-entry-1",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:08Z",
        entry: {
          id: "work-1",
          createdAt: "2026-01-01T00:00:08Z",
          runId: "turn-1" as never,
          label: "Ran command",
          tone: "tool" as const,
        },
      },
      {
        id: "provider-recovered-entry",
        kind: "work" as const,
        createdAt: "2026-01-01T00:00:09Z",
        entry: {
          id: "provider-recovered",
          createdAt: "2026-01-01T00:00:09Z",
          runId: "turn-1" as never,
          label: "Provider recovered (2/5 retries)",
          tone: "info" as const,
          itemType: "error" as const,
          toolLifecycleStatus: "completed" as const,
        },
      },
      {
        id: "thread-created-entry",
        kind: "event" as const,
        createdAt: "2026-01-01T00:00:10Z",
        projectedItem: {
          item: {
            type: "thread_created",
          },
        } as never,
      },
      {
        id: "assistant-final-entry",
        kind: "message" as const,
        createdAt: "2026-01-01T00:00:20Z",
        message: {
          id: "assistant-final" as never,
          role: "assistant" as const,
          text: "Done",
          runId: "turn-1" as never,
          createdAt: "2026-01-01T00:00:20Z",
          updatedAt: "2026-01-01T00:00:22Z",
          streaming: false,
        },
      },
    ];

    const collapsedRows = deriveMessagesTimelineRows({
      timelineEntries,
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    const foldRow = collapsedRows.find(
      (row): row is Extract<(typeof collapsedRows)[number], { kind: "turn-fold" }> =>
        row.kind === "turn-fold",
    );
    expect(foldRow?.runId).toBe("turn-1");
    expect(foldRow?.expanded).toBe(false);
    expect(foldRow?.label).toBe("Worked for 22s");
    expect(collapsedRows.map((row) => row.id)).toEqual([
      "user-entry",
      "turn-fold:turn-1",
      "thread-created-entry",
      "assistant-final-entry",
    ]);

    const expandedRows = deriveMessagesTimelineRows({
      timelineEntries,
      expandedRunIds: new Set(["turn-1" as never]),
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });

    expect(expandedRows.map((row) => row.id)).toEqual([
      "user-entry",
      "turn-fold:turn-1",
      "assistant-thought-entry",
      "work-toggle:work-entry-1",
      "thread-created-entry",
      "assistant-final-entry",
    ]);
    expect(
      expandedRows.find((row) => row.kind === "turn-fold" && row.expanded === true),
    ).toBeDefined();
    const openedActivity = deriveMessagesTimelineRows({
      timelineEntries,
      expandedRunIds: new Set(["turn-1" as never]),
      expandedWorkGroupIds: new Set(["work-group:work-entry-1"]),
      isWorking: false,
      turnDiffSummaries: [],
      supportsConversationRollback: false,
    });
    const expandedWork = openedActivity.find((row) => row.kind === "work");
    expect(expandedWork?.kind === "work" ? expandedWork.groupedEntries : []).toEqual([
      expect.objectContaining({ id: "work-1" }),
      expect.objectContaining({ id: "provider-recovered" }),
    ]);
  });
});
