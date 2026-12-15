import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderGoal,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  type PushAlertKind,
  RunId,
  ThreadId,
} from "@ankielcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as AgentAlertPush from "./AgentAlertPush.ts";
import * as PushRegistry from "./PushRegistry.ts";
import type { RelayApnsPushDelivery, RelayPushMessage } from "./relayProtocol.ts";
import * as RelayTunnelService from "./RelayTunnelService.ts";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const instanceId = ProviderInstanceId.make("codex");
const runId = RunId.make("run:1");
const goalPhone = "a".repeat(64);
const runPhone = "b".repeat(64);

function makeThread(id: string): AgentAwarenessThread {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: ProjectId.make("project:1"),
    creationSource: "mobile",
    archivedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    activeRunId: runId,
    latestRunId: runId,
    hasActionableProposedPlan: false,
    title: `Title ${id}`,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    modelSelection: { instanceId, model: "test" },
    settledOverride: null,
    updatedAt: DateTime.makeUnsafe(NOW),
    status: "running",
    activityRunStatus: "running",
    latestRunCompletedAt: null,
    latestRunStopRequested: false,
    latestRunBackgroundWake: false,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
  };
}

let eventSequence = 0;
function goalEvent(
  threadId: string,
  goal: Partial<OrchestrationV2ProviderGoal> | null,
): OrchestrationV2DomainEvent {
  const at = DateTime.makeUnsafe(NOW);
  return {
    id: EventId.make(`event:${++eventSequence}`),
    threadId: ThreadId.make(threadId),
    occurredAt: at,
    type: "provider-thread.updated",
    payload: {
      id: ProviderThreadId.make(`provider:${threadId}`),
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      providerSessionId: null,
      appThreadId: ThreadId.make(threadId),
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [],
      contextUsage: null,
      nativeMetadata: null,
      goal: goal === null ? null : { objective: "Ship it", status: "active", ...goal },
      createdAt: at,
      updatedAt: at,
    },
  };
}

const runCompleted = (threadId: string) =>
  ({
    id: EventId.make(`event:${++eventSequence}`),
    threadId: ThreadId.make(threadId),
    occurredAt: DateTime.makeUnsafe(NOW),
    type: "run.updated",
    payload: { id: runId, status: "completed" },
  }) as unknown as OrchestrationV2DomainEvent;

interface Sent {
  readonly threadId: string;
  readonly kind: PushAlertKind;
  readonly locKey: string;
  readonly tokens: ReadonlyArray<string>;
}

function setup() {
  return Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const threads = new Map<string, AgentAwarenessThread>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const sent = yield* Queue.unbounded<Sent>();
    const registration = (token: string, kinds: ReadonlyArray<PushAlertKind>) => ({
      platform: "ios" as const,
      token,
      appId: "com.example.app",
      apnsEnvironment: "sandbox" as const,
      kinds,
    });
    const layer = AgentAlertPush.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            streamDomainEvents: Stream.fromQueue(events),
            getAgentAwarenessSnapshot: (threadId) => {
              const thread = threadId === undefined ? undefined : threads.get(threadId);
              return Effect.succeed({
                snapshotSequence: 0,
                threads: thread === undefined ? [] : [thread],
              });
            },
          }),
          Layer.mock(PushRegistry.PushRegistry)({
            listActive: Effect.succeed([
              registration(goalPhone, ["completed", "goal_completed", "goal_blocked"]),
              registration(runPhone, ["completed", "failed"]),
            ]),
            forgetTokens: () => Effect.void,
          }),
          Layer.mock(RelayTunnelService.RelayTunnelService)({
            pushState: Effect.succeed({
              availability: { apns: true, fcm: false },
              readyAt: NOW - 1_000,
            }),
            sendPush: (message: RelayPushMessage) => {
              const deliveries = message.deliveries as ReadonlyArray<RelayApnsPushDelivery>;
              const payload = deliveries[0]!.payload as {
                aps: { alert: { "loc-key": string } };
                body: { threadId: string; kind: PushAlertKind };
              };
              return Queue.offer(sent, {
                threadId: payload.body.threadId,
                kind: payload.body.kind,
                locKey: payload.aps.alert["loc-key"],
                tokens: deliveries.map((delivery) => delivery.token),
              }).pipe(
                Effect.as({
                  type: "push_result" as const,
                  pushId: message.pushId,
                  results: deliveries.map((delivery) => ({
                    token: delivery.token,
                    platform: "apns" as const,
                    ok: true,
                  })),
                }),
              );
            },
          }),
          Layer.succeed(
            ServerEnvironment.ServerEnvironment,
            ServerEnvironment.ServerEnvironment.of({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:test")),
              getDescriptor: Effect.die("unused"),
            }),
          ),
        ),
      ),
    );
    yield* Layer.build(layer);
    const emit = (...batch: ReadonlyArray<OrchestrationV2DomainEvent>) =>
      Queue.offerAll(events, batch);
    threads.set("sentinel", makeThread("sentinel"));
    // Events are checked in order, so the sentinel's push proves nothing before it pushed.
    const expectNothingYet = Effect.gen(function* () {
      yield* emit(goalEvent("sentinel", { status: "active" }));
      yield* emit(goalEvent("sentinel", { status: "complete" }));
      assert.equal((yield* Queue.take(sent)).threadId, "sentinel");
    });
    return { threads, emit, sent, expectNothingYet };
  });
}

it.effect("pushes a goal once when it finishes, blocks, or runs out of budget", () =>
  Effect.gen(function* () {
    const { threads, emit, sent, expectNothingYet } = yield* setup();
    threads.set("t1", makeThread("t1"));
    // A goal already complete when first seen predates this server: a baseline, not news.
    yield* emit(goalEvent("t1", { status: "complete" }), goalEvent("t1", { status: "active" }));
    yield* emit(goalEvent("t1", { status: "active", tokensUsed: 10 }));
    yield* emit(goalEvent("t1", { status: "paused" }), goalEvent("t1", { status: "active" }));
    yield* emit(
      goalEvent("t1", { status: "usage_limited" }),
      goalEvent("t1", { status: "active" }),
    );
    yield* expectNothingYet;

    yield* emit(goalEvent("t1", { status: "complete" }));
    assert.deepEqual(yield* Queue.take(sent), {
      threadId: "t1",
      kind: "goal_completed",
      locKey: "ANKIEL_PUSH_GOAL_COMPLETED",
      tokens: [goalPhone],
    });
    yield* emit(goalEvent("t1", { status: "complete", tokensUsed: 20 }));
    yield* expectNothingYet;

    const blocked = {
      threadId: "t1",
      kind: "goal_blocked",
      locKey: "ANKIEL_PUSH_GOAL_BLOCKED",
      tokens: [goalPhone],
    } satisfies Sent;
    yield* emit(goalEvent("t1", { status: "blocked" }));
    assert.deepEqual(yield* Queue.take(sent), blocked);
    // Over budget is the same alert as blocked.
    yield* emit(goalEvent("t1", { status: "budget_limited" }));
    yield* expectNothingYet;
    yield* emit(
      goalEvent("t1", { status: "active" }),
      goalEvent("t1", { status: "budget_limited" }),
    );
    assert.deepEqual(yield* Queue.take(sent), blocked);

    threads.set("t1", { ...makeThread("t1"), archivedAt: DateTime.makeUnsafe(NOW) });
    yield* emit(goalEvent("t1", { status: "active" }), goalEvent("t1", { status: "complete" }));
    yield* expectNothingYet;
  }).pipe(Effect.scoped),
);

it.effect("a run that completes its goal alerts each phone once", () =>
  Effect.gen(function* () {
    const { threads, emit, sent, expectNothingYet } = yield* setup();
    threads.set("t1", makeThread("t1"));
    yield* emit(goalEvent("t1", { status: "active" }));
    threads.set("t1", {
      ...makeThread("t1"),
      activeRunId: null,
      status: "completed",
      activityRunStatus: null,
      latestRunCompletedAt: DateTime.makeUnsafe(NOW),
    });
    yield* emit(goalEvent("t1", { status: "complete" }), runCompleted("t1"));
    assert.deepEqual(yield* Queue.take(sent), {
      threadId: "t1",
      kind: "goal_completed",
      locKey: "ANKIEL_PUSH_GOAL_COMPLETED",
      tokens: [goalPhone],
    });
    // The completion waits out its confirmation delay after the checks above.
    yield* expectNothingYet;
    yield* TestClock.adjust("5 seconds");
    assert.deepEqual(yield* Queue.take(sent), {
      threadId: "t1",
      kind: "completed",
      locKey: "ANKIEL_PUSH_COMPLETED",
      tokens: [runPhone],
    });
  }).pipe(Effect.scoped),
);

it.effect("a run without a goal change still alerts every phone that wants completions", () =>
  Effect.gen(function* () {
    const { threads, emit, sent, expectNothingYet } = yield* setup();
    threads.set("t1", {
      ...makeThread("t1"),
      activeRunId: null,
      status: "completed",
      activityRunStatus: null,
      latestRunCompletedAt: DateTime.makeUnsafe(NOW),
    });
    yield* emit(runCompleted("t1"));
    yield* expectNothingYet;
    yield* TestClock.adjust("5 seconds");
    assert.deepEqual(yield* Queue.take(sent), {
      threadId: "t1",
      kind: "completed",
      locKey: "ANKIEL_PUSH_COMPLETED",
      tokens: [goalPhone, runPhone],
    });
  }).pipe(Effect.scoped),
);
