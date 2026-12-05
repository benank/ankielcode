import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValue,
  type ThreadId,
} from "@ankielcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@ankielcode/contracts";
import * as ModelRouterService from "../router/ModelRouterService.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;
/** Only a fresh failure fails over, so turning failover on never restarts old threads. */
const FAILOVER_WINDOW_MS = 60 * 60 * 1000;
const CONTINUE_TEXT = "Continue where you left off.";
// Recent runs searched for the user's own prompt; later ones may be canned continuations.
const PROMPT_SEARCH_RUNS = 8;

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    (resetMs > nowMs && recovery.creditApplied !== true) ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: CONTINUE_TEXT,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

/** Continues a limited run on another model. The command id caps it at one per failed run. */
function limitFailoverCommand(input: {
  readonly threadId: ThreadId;
  readonly run: Pick<OrchestrationV2Run, "id">;
  readonly modelSelection: ModelSelection;
}): OrchestrationV2Command {
  const identity = `${input.threadId}:${input.run.id}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-failover:${identity}`),
    messageId: MessageId.make(`limit-failover:${identity}`),
    threadId: input.threadId,
    usageLimitContinuationOfRunId: input.run.id,
    routedBy: "failover",
    modelSelection: input.modelSelection,
    text: CONTINUE_TEXT,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const modelRouter = yield* ModelRouterService.ModelRouterService;
  // Routing runs the encoder, so a failed run is routed once even when nothing qualifies.
  const attemptedFailovers = yield* Ref.make<ReadonlySet<string>>(new Set());
  const due = DueHint.make();

  // The latest prompt the user wrote; a resumed run's own message is the canned continuation.
  const failoverPrompt = Effect.fn("UsageLimitRecoveryWorker.failoverPrompt")(function* (
    threadId: ThreadId,
    failed: Pick<OrchestrationV2Run, "ordinal" | "userMessageId">,
  ) {
    const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
    const recent = runs
      .filter((run) => run.ordinal <= failed.ordinal)
      .toSorted((left, right) => right.ordinal - left.ordinal)
      .slice(0, PROMPT_SEARCH_RUNS);
    const messages = yield* threads.getMessagesById(
      threadId,
      recent.map((run) => run.userMessageId),
    );
    for (const run of recent) {
      const message = messages.get(run.userMessageId);
      if (message?.createdBy === "user" && message.text.trim().length > 0) return message.text;
    }
    return messages.get(failed.userMessageId)?.text ?? null;
  });

  const failover = Effect.fn("UsageLimitRecoveryWorker.failover")(function* (
    candidate: Effect.Success<
      ReturnType<ProjectionStore.ProjectionStoreV2["Service"]["getLimitFailoverCandidates"]>
    >[number],
    preferences: ServerSettingsValue,
  ) {
    const { thread, run } = candidate;
    const prompt = yield* failoverPrompt(thread.id, run);
    if (prompt === null) return false;
    const isSubagent = thread.lineage.relationshipToParent === "subagent";
    const routed = yield* modelRouter.route({
      prompt,
      isSubagent,
      turnOrdinal: isSubagent ? 0 : run.ordinal,
      excludeProviderInstanceIds: [run.providerInstanceId],
      excludeModels: [run.modelSelection.model],
      allowInstance: (instanceId) =>
        resolveProjectProviderInstanceEnabled(preferences, thread.projectId, instanceId),
    });
    if (Option.isNone(routed) || routed.value.decision.abstain) return false;
    const selection = routed.value.selection;
    if (selection === null) return false;
    yield* threads.dispatch(
      limitFailoverCommand({
        threadId: thread.id,
        run,
        modelSelection: {
          instanceId: ProviderInstanceId.make(selection.instanceId),
          model: selection.model,
        },
      }),
    );
    return true;
  });
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep")(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    let acted = false;
    const failoverCandidates = yield* projections.getLimitFailoverCandidates({
      failedAfter: DateTime.makeUnsafe(nowMs - FAILOVER_WINDOW_MS),
      all: preferences.autoFailoverLimitedThreads,
    });
    const attempted = yield* Ref.get(attemptedFailovers);
    const keyOf = (candidate: (typeof failoverCandidates)[number]) =>
      `${candidate.thread.id}:${candidate.run.id}`;
    yield* Ref.set(
      attemptedFailovers,
      new Set(failoverCandidates.map(keyOf).filter((key) => attempted.has(key))),
    );
    const failedOver = new Set<ThreadId>();
    for (const candidate of failoverCandidates) {
      const key = keyOf(candidate);
      if (attempted.has(key)) continue;
      yield* Ref.update(attemptedFailovers, (current) => new Set([...current, key]));
      const moved = yield* failover(candidate, preferences).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-failover.failed", {
            threadId: candidate.thread.id,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      if (moved) {
        failedOver.add(candidate.thread.id);
        acted = true;
      }
    }
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
    });
    for (const thread of candidates) {
      if (failedOver.has(thread.id)) continue;
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
