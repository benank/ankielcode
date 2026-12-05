import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@ankielcode/contracts";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { AgentScope } from "@ankielcode/shared/AgentScope";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as ModelRouterService from "../router/ModelRouterService.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    // A client's message goes through intake; only the server folds one into the creation.
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    // Nor a workflow run it is a step of.
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");
});

const layerReceiptsTest = CommandReceiptStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

const layerDispatchChokepointTest =
  (settingsLayer: ReturnType<typeof ServerSettings.layerTest>) => (dispatched: Array<string>) =>
    ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: ThreadId.make("thread:thread-management:chokepoint"),
                projectId: ProjectId.make("project:thread-management:chokepoint"),
                deletedAt: null,
                modelSelection: {
                  instanceId: ProviderInstanceId.make("codex_work"),
                  model: "test",
                },
              },
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(settingsLayer),
      Layer.provideMerge(layerReceiptsTest),
    );

it.effect(
  "the dispatch chokepoint refuses a continuation message.dispatch on a project-disabled instance before reaching the orchestrator",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const commandId = CommandId.make("command:thread-management:chokepoint-disabled");
    const dispatched: Array<string> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId,
          threadId,
          messageId: MessageId.make("message:thread-management:chokepoint-disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );

      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect(dispatched).toEqual([]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect(
  "a replay of an already-accepted command id dispatches despite the instance now being disabled",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const commandId = CommandId.make("command:thread-management:chokepoint-replay");
    const dispatched: Array<string> = [];
    const layerTest = layerDispatchChokepointTest(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      }),
    )(dispatched);

    return Effect.gen(function* () {
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      yield* receipts.insertIfAbsent({
        commandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      const threads = yield* ThreadManagementService.ThreadManagementService;
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId,
        threadId,
        messageId: MessageId.make("message:thread-management:chokepoint-replay"),
        text: "Background task completed.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });

      expect(dispatched).toEqual(["message.dispatch"]);
    }).pipe(Effect.provide(layerTest));
  },
);

it.effect("shadow-routes new user turns, including a new thread's first message", () => {
  const threadId = ThreadId.make("thread:thread-management:shadow");
  const instanceId = ProviderInstanceId.make("codex_work");
  const recorded: Array<ModelRouterService.ShadowDecisionInput> = [];
  const layerTest = ThreadManagementService.layerWithLegacyImporter.pipe(
    Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
    Layer.provide(Layer.mock(ThreadWorktreeRestore)({})),
    Layer.provide(
      Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
        ensureTranscript: Effect.fn("test.ensureTranscript")(() =>
          Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
        ),
      }),
    ),
    Layer.provide(
      Layer.succeed(
        ModelRouterService.ModelRouterService,
        ModelRouterService.ModelRouterService.of({
          route: Effect.fn("test.route")(() => Effect.succeedNone),
          recordShadowDecision: Effect.fn("test.recordShadowDecision")((input) =>
            Effect.sync(() => void recorded.push(input)),
          ),
          recordAdaptation: Effect.fn("test.recordAdaptation")(() => Effect.void),
          getStatus: Effect.die("unused getStatus"),
          resetAdaptation: Effect.die("unused resetAdaptation"),
        }),
      ),
    ),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        getThreadRecords: () =>
          Effect.succeed({
            thread: {
              id: threadId,
              projectId: ProjectId.make("project:thread-management:shadow"),
              deletedAt: null,
              modelSelection: { instanceId, model: "gpt-6.2-sol" },
            },
          } as unknown as OrchestrationV2ThreadProjection),
        dispatch: (command) =>
          Effect.succeed({
            sequence: 1,
            ...(command.commandId === "command:shadow:replayed" ? { replayed: true as const } : {}),
            storedEvents: [
              {
                event: {
                  type: "run.created",
                  threadId,
                  payload: {
                    id: RunId.make(`run:${command.commandId}`),
                    ordinal: 3,
                    modelSelection: { instanceId, model: "gpt-6.2-sol" },
                  },
                },
              },
            ],
          } as never),
      }),
    ),
    Layer.provide(
      ServerSettings.layerTest({
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
      }),
    ),
    Layer.provide(layerReceiptsTest),
  );
  const send = (key: string, extra: Partial<OrchestrationV2Command> = {}) =>
    Effect.flatMap(ThreadManagementService.ThreadManagementService, (threads) =>
      threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:shadow:${key}`),
        threadId,
        messageId: MessageId.make(`message:shadow:${key}`),
        text: `prompt ${key}`,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        ...extra,
      } as OrchestrationV2Command & { readonly type: "message.dispatch" }),
    );

  return Effect.gen(function* () {
    yield* send("user");
    yield* send("agent", { createdBy: "agent", creationSource: "mcp" });
    yield* send("replayed");
    yield* send("restart", { restartContinuationOfRunId: RunId.make("run:cut") });
    yield* Effect.flatMap(ThreadManagementService.ThreadManagementService, (threads) =>
      threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:shadow:create"),
        threadId,
        modelSelection: { instanceId, model: "gpt-6.2-sol" },
        createdBy: "user",
        creationSource: "web",
        initialMessage: {
          messageId: MessageId.make("message:shadow:create"),
          text: "first prompt",
          attachments: [],
        },
      } as never),
    );
    expect(recorded).toEqual([
      {
        kind: "chat",
        threadId,
        runId: "run:command:shadow:user",
        isSubagent: false,
        turnOrdinal: 3,
        prompt: "prompt user",
        actualSelection: { instanceId, model: "gpt-6.2-sol" },
      },
      {
        kind: "chat",
        threadId,
        runId: "run:command:shadow:create",
        isSubagent: false,
        turnOrdinal: 3,
        prompt: "first prompt",
        actualSelection: { instanceId, model: "gpt-6.2-sol" },
      },
    ]);
  }).pipe(Effect.provide(layerTest));
});

it.effect("waitForThread follows a restart continuation instead of the cut run", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:wait-restart");
    const threadId = ThreadId.make("thread:thread-management:wait-restart");
    const runId = RunId.make("run:thread-management:wait-restart");
    const continuationId = RunId.make("run:thread-management:wait-restart:2");
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    let runs: Array<{
      id: RunId;
      status: OrchestrationV2Run["status"];
      restartContinuationOfRunId?: RunId;
    }> = [{ id: runId, status: "cancelled" }];
    let pending = true;
    const stored = (sequence: number, event: object) =>
      ({ sequence, event: { threadId, ...event } }) as unknown as OrchestrationV2StoredEvent;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () => Effect.succeed(0),
          restartContinuationPending: (run) => Effect.succeed(pending && run.id === runId),
          awaitRestartContinuation: () => Effect.never,
          streamStoredEventsFrom: (input) =>
            input?.eventType === "run.updated"
              ? Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
                  Stream.drain,
                  Stream.concat(Stream.fromQueue(events)),
                )
              : Stream.never,
          getThreadRecords: () =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs,
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .waitForThread({ projectId, threadId, runId, timeoutMs: 60 * 60 * 1_000 })
      .pipe(Effect.forkChild);
    yield* Deferred.await(subscribed);
    const continuation = { id: continuationId, restartContinuationOfRunId: runId };
    runs = [...runs, { ...continuation, status: "running" }];
    pending = false;
    yield* Queue.offer(
      events,
      stored(1, { type: "run.updated", payload: { ...continuation, status: "running" } }),
    );
    runs = [runs[0]!, { ...continuation, status: "completed" }];
    yield* Queue.offer(
      events,
      stored(2, { type: "run.updated", payload: { ...continuation, status: "completed" } }),
    );
    const result = yield* Fiber.join(fiber);

    expect(result).toMatchObject({
      timedOut: false,
      run: { id: continuationId, status: "completed" },
    });
  }),
);

it.effect.each([
  { status: "completed" as const, followUp: "none", settles: true },
  { status: "failed" as const, followUp: "none", settles: false },
  { status: "interrupted" as const, followUp: "none", settles: false },
  { status: "completed" as const, followUp: "notification", settles: true },
  { status: "completed" as const, followUp: "replayed-notification", settles: true },
  { status: "completed" as const, followUp: "delegated", settles: true },
  { status: "completed" as const, followUp: "failed-notification", settles: false },
  { status: "completed" as const, followUp: "held-notification", settles: true },
  { status: "completed" as const, followUp: "user", settles: false },
  { status: "completed" as const, followUp: "steered-notification", settles: false },
  // Send now cancels the queued run; its message joins the run that asked to settle.
  { status: "completed" as const, followUp: "promoted-to-steer", settles: true },
  // A delegated-completion wake cancelled unstarted because the turn already took the result.
  { status: "completed" as const, followUp: "cancelled-delegated", settles: true },
  { status: "completed" as const, followUp: "stopped-delegated", settles: false },
])("settleAfterRun handles $status with $followUp follow-up", ({ status, followUp, settles }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("project:thread-management:settle-after-run");
    const threadId = ThreadId.make("thread:thread-management:settle-after-run");
    const runId = RunId.make("run:thread-management:settle-after-run");
    const followUpId = RunId.make(`${runId}:follow-up`);
    const subscribed = yield* Deferred.make<void>();
    const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
    const replayRejected = yield* Deferred.make<void>();
    let sequence = 0;
    let sequenceReads = 0;
    let rejectedCommandId: CommandId | undefined;
    const runs = [{ id: runId, ordinal: 1, status, userMessageId: MessageId.make("original") }];
    const nextRun = {
      id: followUpId,
      ordinal: 2,
      status: "running" as OrchestrationV2Run["status"],
      userMessageId: MessageId.make("follow-up"),
      startedAt: followUp === "stopped-delegated" ? "2026-01-01T00:00:00.000Z" : null,
    };
    const dispatched: Array<string> = [];
    // The notification starts after the completed run was observed, before settlement commits.
    let raced = false;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadEventSequence: () =>
            Effect.sync(() => {
              if (followUp === "replayed-notification" && sequenceReads++ === 2) sequence = 1;
              return sequence;
            }),
          restartContinuationPending: () => Effect.succeed(false),
          streamStoredEventsFrom: () =>
            Stream.fromEffect(Deferred.succeed(subscribed, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(events)),
            ),
          getThreadRecords: (_threadId, _fields, filter) =>
            Effect.sync(
              () =>
                ({
                  thread: { id: threadId, projectId, deletedAt: null },
                  runs: raced ? [...runs, nextRun] : runs,
                  turnItems: [],
                  messages: [
                    { id: MessageId.make("original"), runId, role: "user" as const },
                    {
                      id: nextRun.userMessageId,
                      runId: followUp === "promoted-to-steer" ? runId : followUpId,
                      role: "user" as const,
                      ...(followUp.endsWith("notification") ? { notification: {} } : {}),
                      ...(followUp.endsWith("delegated") ? { delegatedCompletion: {} } : {}),
                    },
                    { id: MessageId.make("reply"), runId: followUpId, role: "assistant" as const },
                    ...(followUp === "steered-notification"
                      ? [
                          {
                            id: MessageId.make("user-steer"),
                            runId: followUpId,
                            role: "user" as const,
                          },
                        ]
                      : []),
                  ].filter(
                    (message) =>
                      (filter?.messageIds === undefined ||
                        filter.messageIds.includes(message.id)) &&
                      (filter?.messageRunIds === undefined ||
                        filter.messageRunIds.includes(message.runId)) &&
                      (filter?.messageRoles === undefined ||
                        filter.messageRoles.includes(message.role)),
                  ),
                }) as unknown as OrchestrationV2ThreadProjection,
            ),
          dispatch: (command) =>
            Effect.gen(function* () {
              if (followUp !== "none" && !raced) {
                raced = true;
                rejectedCommandId = command.commandId;
                return yield* new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "Thread is still running",
                });
              }
              if (followUp === "replayed-notification" && command.commandId === rejectedCommandId) {
                yield* Deferred.succeed(replayRejected, undefined);
                return yield* new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
                  commandId: command.commandId,
                  commandType: command.type,
                  detail: "Thread is still running",
                });
              }
              dispatched.push(command.type);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const service = yield* ThreadManagementService.ThreadManagementService.pipe(
      Effect.provide(layerTest),
    );
    const fiber = yield* service
      .settleAfterRun({ projectId, threadId, runId })
      .pipe(Effect.forkChild);
    if (followUp !== "none") {
      yield* Deferred.await(subscribed);
      expect(dispatched).toEqual([]);
      nextRun.status =
        followUp === "failed-notification"
          ? "failed"
          : followUp === "held-notification"
            ? "queued"
            : followUp === "promoted-to-steer" || followUp.endsWith("ed-delegated")
              ? "cancelled"
              : "completed";
      yield* Queue.offer(events, {
        sequence: 1,
        event: { type: "run.updated", threadId, payload: nextRun },
      } as unknown as OrchestrationV2StoredEvent);
    }
    if (followUp === "replayed-notification") {
      yield* Deferred.await(replayRejected);
      expect(dispatched).toEqual([]);
      sequence = 2;
      yield* Queue.offer(events, {
        sequence,
        event: { type: "run.updated", threadId, payload: nextRun },
      } as unknown as OrchestrationV2StoredEvent);
    }
    yield* Fiber.join(fiber);
    expect(dispatched).toEqual(settles ? ["thread.settle"] : []);
  }),
);

it.effect("Force stop refuses once a newer run has started, before killing anything", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:thread-management:force-stop-superseded");
    let killed = false;
    const layerTest = ThreadManagementService.layer.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: { id: threadId, deletedAt: null },
              runs: [
                { id: RunId.make("run:stopped"), ordinal: 1, status: "running" },
                { id: RunId.make("run:newer"), ordinal: 2, status: "running" },
              ],
              providerThreads: [],
              providerTurns: [],
            } as unknown as OrchestrationV2ThreadProjection),
        }),
      ),
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          kill: () => Effect.sync(() => (killed = true)),
        }),
      ),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(layerReceiptsTest),
    );
    const error = yield* Effect.gen(function* () {
      const service = yield* ThreadManagementService.ThreadManagementService;
      return yield* Effect.flip(
        service.forceStopThread({ threadId, runId: RunId.make("run:stopped") }),
      );
    }).pipe(Effect.provide(layerTest));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }),
);

describe("Auto model routing", () => {
  const threadId = ThreadId.make("thread:thread-management:auto");
  const projectId = ProjectId.make("project:thread-management:auto");
  const codex = ProviderInstanceId.make("codex_work");
  const claude = ProviderInstanceId.make("claude_work");
  const fallback = { instanceId: codex, model: "gpt-6.2-sol" };

  const routeResult = (abstain: boolean) =>
    Option.some({
      decision: {
        selectedModel: "claude-opus-5-5",
        confidence: 0.6,
        abstain,
        fallback: false,
        blocked: [],
        reason: "",
        ranked: [],
      },
      selection: { instanceId: claude, model: "claude-opus-5-5" },
      candidates: new Map(),
      taskProbs: {},
      tokenCount: 1,
      latencyMs: 1,
    } satisfies ModelRouterService.RouteResult);

  const harness = (input: {
    readonly routingMode?: "auto" | "manual";
    readonly route?: Option.Option<ModelRouterService.RouteResult>;
    readonly liveRun?: boolean;
    readonly autoModelRouting?: boolean;
    readonly runs?: ReadonlyArray<Partial<OrchestrationV2Run>>;
  }) => {
    const dispatched: Array<OrchestrationV2Command> = [];
    const learned: Array<ModelRouterService.AdaptationInput> = [];
    const routed: Array<{ readonly prompt: string; readonly allowsClaude: boolean }> = [];
    const layerTest = ThreadManagementService.layerWithLegacyImporter.pipe(
      Layer.provide(Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({})),
      Layer.provide(Layer.mock(ThreadWorktreeRestore)({})),
      Layer.provide(
        Layer.mock(LegacyV1ThreadImporter.LegacyV1ThreadImporter)({
          ensureTranscript: Effect.fn("test.ensureTranscript")(() =>
            Effect.succeed({ importedThreadCount: 0, importedMessageCount: 0 }),
          ),
        }),
      ),
      Layer.provide(
        Layer.succeed(
          ModelRouterService.ModelRouterService,
          ModelRouterService.ModelRouterService.of({
            route: Effect.fn("test.route")((request) =>
              Effect.sync(() => {
                routed.push({
                  prompt: request.prompt,
                  allowsClaude: request.allowInstance?.(claude) ?? true,
                });
                return input.route ?? Option.none();
              }),
            ),
            recordShadowDecision: Effect.fn("test.recordShadowDecision")(() => Effect.void),
            recordAdaptation: Effect.fn("test.recordAdaptation")((request) =>
              Effect.sync(() => void learned.push(request)),
            ),
            getStatus: Effect.die("unused getStatus"),
            resetAdaptation: Effect.die("unused resetAdaptation"),
          }),
        ),
      ),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          getThreadRecords: () =>
            Effect.succeed({
              thread: {
                id: threadId,
                projectId,
                deletedAt: null,
                modelSelection: fallback,
                ...(input.routingMode === undefined ? {} : { routingMode: input.routingMode }),
              },
              runs: input.runs ?? [
                {
                  id: RunId.make("run:auto:1"),
                  ordinal: 4,
                  status: input.liveRun ? "running" : "completed",
                  modelSelection: fallback,
                },
              ],
            } as unknown as OrchestrationV2ThreadProjection),
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: 1, storedEvents: [] } as never;
            }),
        }),
      ),
      Layer.provide(
        ServerSettings.layerTest({
          autoModelRouting: input.autoModelRouting ?? false,
          providerInstances: {
            [codex]: { driver: "codex", enabled: true },
            [claude]: { driver: "claudeAgent", enabled: true },
          },
        }),
      ),
      Layer.provide(layerReceiptsTest),
    );
    return { dispatched, learned, routed, layerTest };
  };

  const userSend = (extra: Partial<OrchestrationV2Command> = {}) =>
    Effect.flatMap(ThreadManagementService.ThreadManagementService, (threads) =>
      threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:auto:${Math.random()}`),
        threadId,
        messageId: MessageId.make("message:auto"),
        text: "Refactor the reconnect loop.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
        ...extra,
      } as OrchestrationV2Command & { readonly type: "message.dispatch" }),
    );

  const createThread = (extra: Partial<OrchestrationV2Command> = {}) =>
    Effect.flatMap(ThreadManagementService.ThreadManagementService, (threads) =>
      threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`command:auto:create:${Math.random()}`),
        threadId,
        projectId,
        title: "Auto",
        modelSelection: fallback,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
        initialMessage: {
          messageId: MessageId.make("message:auto:create"),
          text: "Build the settings page.",
          attachments: [],
        },
        ...extra,
      } as OrchestrationV2Command & { readonly type: "thread.create" }),
    );

  it.effect("dispatches a user turn on an Auto thread with the router's pick", () => {
    const { dispatched, routed, layerTest } = harness({
      routingMode: "auto",
      route: routeResult(false),
    });
    return userSend().pipe(
      Effect.andThen(
        Effect.sync(() => {
          expect(routed).toEqual([{ prompt: "Refactor the reconnect loop.", allowsClaude: true }]);
          expect(dispatched[0]).toMatchObject({
            modelSelection: { instanceId: claude, model: "claude-opus-5-5" },
            routedBy: "auto",
          });
        }),
      ),
      Effect.provide(layerTest),
    );
  });

  it.effect("keeps the thread's model when the router has no bundle or abstains", () =>
    Effect.gen(function* () {
      for (const route of [Option.none(), routeResult(true)]) {
        const { dispatched, routed, layerTest } = harness({ routingMode: "auto", route });
        yield* userSend().pipe(Effect.provide(layerTest));
        expect(routed).toHaveLength(1);
        expect(dispatched[0]).not.toHaveProperty("modelSelection");
        expect(dispatched[0]).not.toHaveProperty("routedBy");
      }
    }),
  );

  it.effect("never reroutes a steer into a live run or a manual thread", () =>
    Effect.gen(function* () {
      const live = harness({ routingMode: "auto", route: routeResult(false), liveRun: true });
      yield* userSend().pipe(Effect.provide(live.layerTest));
      expect(live.routed).toEqual([]);
      const manual = harness({ route: routeResult(false) });
      yield* userSend().pipe(Effect.provide(manual.layerTest));
      expect(manual.routed).toEqual([]);
    }),
  );

  it.effect("routes a new thread's first message when Auto is the default", () => {
    const { dispatched, layerTest } = harness({
      route: routeResult(false),
      autoModelRouting: true,
    });
    return createThread().pipe(
      Effect.andThen(
        Effect.sync(() => {
          expect(dispatched[0]).toMatchObject({
            routingMode: "auto",
            modelSelection: { instanceId: claude, model: "claude-opus-5-5" },
            initialMessage: { routedBy: "auto" },
          });
        }),
      ),
      Effect.provide(layerTest),
    );
  });

  it.effect("learns from manual starts, switches and Auto overrides", () =>
    Effect.gen(function* () {
      const start = harness({ route: routeResult(false) });
      yield* createThread({ routingMode: "manual" }).pipe(Effect.provide(start.layerTest));
      expect(start.routed).toEqual([]);
      expect(start.learned.map((entry) => entry.signals)).toEqual([
        [{ signal: "explicit_start", model: "gpt-6.2-sol" }],
      ]);

      const opus = { instanceId: claude, model: "claude-opus-5-5" };
      const switched = harness({});
      yield* userSend({ modelSelection: opus }).pipe(Effect.provide(switched.layerTest));
      expect(switched.learned.map((entry) => [entry.turnOrdinal, entry.signals])).toEqual([
        [
          5,
          [
            { signal: "switch_away", model: "gpt-6.2-sol" },
            { signal: "switch_to", model: "claude-opus-5-5" },
          ],
        ],
      ]);
      expect(switched.dispatched[0]).toMatchObject({ modelSelection: opus });

      const override = harness({ routingMode: "auto", route: routeResult(false) });
      yield* userSend({ modelSelection: opus, routingMode: "manual" }).pipe(
        Effect.provide(override.layerTest),
      );
      expect(override.routed).toEqual([]);
      expect(override.learned.map((entry) => entry.signals)).toEqual([
        [{ signal: "override_auto", model: "claude-opus-5-5" }],
      ]);

      // A reused draft's first message is a start, whatever model the draft held.
      const draft = harness({ runs: [] });
      yield* userSend({ modelSelection: opus }).pipe(Effect.provide(draft.layerTest));
      expect(draft.learned.map((entry) => [entry.turnOrdinal, entry.signals])).toEqual([
        [1, [{ signal: "explicit_start", model: "claude-opus-5-5" }]],
      ]);

      // Leaving a model the server picked is not a vote against it.
      const afterFailover = harness({
        runs: [{ ordinal: 2, status: "completed", modelSelection: fallback, routedBy: "failover" }],
      });
      yield* userSend({ modelSelection: opus }).pipe(Effect.provide(afterFailover.layerTest));
      expect(afterFailover.learned).toEqual([]);

      const agent = harness({});
      yield* userSend({ modelSelection: opus, createdBy: "agent", creationSource: "mcp" }).pipe(
        Effect.provide(agent.layerTest),
      );
      expect(agent.learned).toEqual([]);
    }),
  );
});
