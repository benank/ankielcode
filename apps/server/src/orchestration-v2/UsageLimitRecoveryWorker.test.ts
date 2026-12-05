import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@ankielcode/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ModelRouterService from "../router/ModelRouterService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          ModelRouterService.layerDisabled,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitFailoverCandidates: () => Effect.succeed([]),
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("arms a reset that is exactly 24 hours overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("does not arm a reset that is 24 hours and 1ms overdue", () => {
    const thread = failedThread(30 * HOUR_MS, 24 * HOUR_MS + 1);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
  });
});

describe("automatic quota-stop failover", () => {
  const threadId = ThreadId.make("thread:failover");
  const failedRunId = RunId.make("run:failover:2");
  const codex = ProviderInstanceId.make("codex");
  const claude = ProviderInstanceId.make("claude");

  const routeTo = (selection: { instanceId: string; model: string } | null) =>
    Option.some({
      decision: {
        selectedModel: selection?.model ?? null,
        confidence: 0.5,
        abstain: false,
        fallback: true,
        blocked: ["gpt-6.2-sol"],
        reason: "preferred model quota-blocked",
        ranked: [],
      },
      selection,
      candidates: new Map(),
      taskProbs: {},
      tokenCount: 1,
      latencyMs: 1,
    } satisfies ModelRouterService.RouteResult);

  const run = <A>(input: {
    readonly route: Option.Option<ModelRouterService.RouteResult>;
    readonly script: (observed: {
      readonly dispatched: Queue.Queue<OrchestrationV2Command>;
      readonly armed: Queue.Queue<string>;
    }) => Effect.Effect<A>;
  }) =>
    Effect.gen(function* () {
      // `failedThread` fails an hour before `nowMs`, with its reset an hour after.
      yield* TestClock.setTime(nowMs);
      const dispatched = yield* Queue.unbounded<OrchestrationV2Command>();
      const armed = yield* Queue.unbounded<string>();
      const routed: Array<
        Parameters<ModelRouterService.ModelRouterService["Service"]["route"]>[0]
      > = [];
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.succeed(
              ModelRouterService.ModelRouterService,
              ModelRouterService.ModelRouterService.of({
                route: Effect.fn("test.route")((request) =>
                  Effect.sync(() => {
                    routed.push(request);
                    return input.route;
                  }),
                ),
                recordShadowDecision: Effect.fn("test.recordShadowDecision")(() => Effect.void),
                recordAdaptation: Effect.fn("test.recordAdaptation")(() => Effect.void),
                getStatus: Effect.die("unused getStatus"),
                resetAdaptation: Effect.die("unused resetAdaptation"),
              }),
            ),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getLimitFailoverCandidates: () =>
                Effect.succeed([
                  {
                    thread: {
                      id: threadId,
                      projectId: ProjectId.make("project:failover"),
                      lineage: {
                        parentThreadId: null,
                        relationshipToParent: null,
                        rootThreadId: threadId,
                      },
                    },
                    run: {
                      id: failedRunId,
                      ordinal: 2,
                      providerInstanceId: codex,
                      modelSelection: { instanceId: codex, model: "gpt-6.2-sol" },
                      userMessageId: MessageId.make("message:resume"),
                    },
                  },
                ]),
              getLimitRecoveryCandidates: () =>
                Effect.succeed([
                  {
                    ...failedThread(HOUR_MS, -HOUR_MS),
                    id: threadId,
                    latestRunId: failedRunId,
                    providerInstanceId: codex,
                    modelSelection: { instanceId: codex, model: "gpt-6.2-sol" },
                  },
                ]),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadRecords: () =>
                Effect.succeed({
                  runs: [
                    { ordinal: 1, userMessageId: MessageId.make("message:user") },
                    { ordinal: 2, userMessageId: MessageId.make("message:resume") },
                  ],
                } as never),
              getMessagesById: () =>
                Effect.succeed(
                  new Map([
                    [
                      MessageId.make("message:user"),
                      { createdBy: "user", text: "Port the router to TypeScript." },
                    ],
                    [
                      MessageId.make("message:resume"),
                      { createdBy: "agent", text: "Continue where you left off." },
                    ],
                  ]) as never,
                ),
              dispatch: (command) =>
                Queue.offer(dispatched, command).pipe(
                  Effect.as({ sequence: 1, storedEvents: [] } as never),
                ),
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamDomainEvents: Stream.never,
              autoArmLimitRecovery: (command) =>
                Queue.offer(armed, command.commandId).pipe(Effect.asVoid),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                autoResumeLimitedThreads: true,
                snoozeLimitedThreads: false,
                autoFailoverLimitedThreads: false,
                providerInstances: {},
                projectSettingsOverrides: {},
              } as never),
              streamChanges: Stream.never,
            }),
          ),
        ),
      );
      const observed = yield* input.script({ dispatched, armed }).pipe(Effect.provide(layer));
      return { routed, observed };
    });

  it.effect("continues on the router's next best model, from the user's own prompt", () =>
    Effect.gen(function* () {
      const opus = { instanceId: claude, model: "claude-opus-5-5" };
      const result = yield* run({
        route: routeTo(opus),
        script: ({ dispatched, armed }) =>
          Effect.all({ dispatched: Queue.take(dispatched), armed: Queue.clear(armed) }),
      });
      assert.equal(result.routed.length, 1);
      assert.deepInclude(result.routed[0], {
        prompt: "Port the router to TypeScript.",
        isSubagent: false,
        turnOrdinal: 2,
        excludeProviderInstanceIds: [codex],
        excludeModels: ["gpt-6.2-sol"],
      });
      assert.deepEqual(result.observed.dispatched, {
        type: "message.dispatch",
        commandId: CommandId.make(`limit-failover:${threadId}:${failedRunId}`),
        messageId: MessageId.make(`limit-failover:${threadId}:${failedRunId}`),
        threadId,
        usageLimitContinuationOfRunId: failedRunId,
        routedBy: "failover",
        modelSelection: opus,
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
      });
      // The resume-at-reset flow leaves a thread that failed over alone.
      assert.deepEqual(result.observed.armed, []);
    }),
  );

  it.effect("routes a failed run once, even while it stays a candidate", () =>
    Effect.gen(function* () {
      // The mock keeps returning the failed run, so each later tick arms resume-at-reset instead.
      const result = yield* run({
        route: routeTo({ instanceId: claude, model: "claude-opus-5-5" }),
        script: ({ dispatched, armed }) =>
          Effect.gen(function* () {
            yield* Queue.take(dispatched);
            yield* TestClock.adjust("5 seconds");
            yield* Queue.take(armed);
            yield* TestClock.adjust("5 seconds");
            yield* Queue.take(armed);
            return yield* Queue.clear(dispatched);
          }),
      });
      assert.equal(result.routed.length, 1);
      assert.deepEqual(result.observed, []);
    }),
  );

  it.effect("falls back to resume-at-reset when no model qualifies", () =>
    Effect.gen(function* () {
      for (const route of [Option.none(), routeTo(null)]) {
        const result = yield* run({
          route,
          script: ({ dispatched, armed }) =>
            Effect.all({ armed: Queue.take(armed), dispatched: Queue.clear(dispatched) }),
        });
        assert.equal(result.routed.length, 1);
        assert.deepEqual(result.observed.dispatched, []);
        assert.isTrue(result.observed.armed.startsWith("limit-arm:"));
      }
    }),
  );
});
