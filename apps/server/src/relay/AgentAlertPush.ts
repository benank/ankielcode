import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  type EnvironmentId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderGoalStatus,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
  type PushAlertKind,
  type RuntimeRequestId,
  type ThreadId,
} from "@ankielcode/contracts";
import {
  type AgentAwarenessPhase,
  projectThreadAwarenessV2,
  turnItemCanChangeUserWait,
} from "@ankielcode/shared/agentAwareness";
import {
  agentNotificationButtons,
  findRequestCard,
} from "@ankielcode/shared/agentNotificationButtons";
import { makeDrainableWorker } from "@ankielcode/shared/DrainableWorker";
import {
  backgroundWorkHoldsCompletion,
  turnItemUpdateCanEndBackgroundWork,
} from "@ankielcode/shared/orchestrationV2PendingBackgroundWork";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { isSnoozed } from "../orchestration-v2/ThreadSettlementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as PushRegistry from "./PushRegistry.ts";
import type {
  RelayPushAvailability,
  RelayPushDelivery,
  RelayPushResultMessage,
} from "./relayProtocol.ts";
import * as RelayTunnelService from "./RelayTunnelService.ts";

/** The relay takes at most this many deliveries per `push` message. */
const RELAY_PUSH_BATCH_SIZE = 32;
const TITLE_MAX_CODE_POINTS = 80;
const MAX_LINEAGE_DEPTH = 16;
const COLLAPSE_PATTERN = /^[\x21-\x7e]{1,64}$/;
/** APNs refuses a larger payload, and so does the relay. */
const APNS_MAX_PAYLOAD_BYTES = 4096;
/** A run can end moments before a queued follow-up or wake starts, so a completion waits this long. */
const COMPLETION_CONFIRM_DELAY = "5 seconds";
/** An agent's own pushes to one thread are spaced at least this far apart. */
const AGENT_MESSAGE_INTERVAL_MS = 30_000;

/** Why `sendMessage` pushed nothing; the agent relays it to the user. */
export type AgentMessageSkipReason =
  | "relay_not_configured"
  | "relay_disconnected"
  | "push_unavailable"
  | "no_registered_phone"
  | "rate_limited"
  | "thread_archived"
  | "thread_not_found"
  | "delivery_failed";

export type AgentMessagePushResult =
  | { readonly sent: true; readonly delivered: number }
  | {
      readonly sent: false;
      readonly reason: AgentMessageSkipReason;
      readonly retryAfterSeconds?: number;
    };

/** Pushes attention transitions (finished, failed, approval, input, goals) and agents' own messages to registered phones. */
export class AgentAlertPush extends Context.Service<
  AgentAlertPush,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Waits until every thread queued so far has been checked and its pushes answered. */
    readonly drain: Effect.Effect<void>;
    /**
     * Pushes an agent's own message to phones that take `agent_message`, on the listed thread a
     * tap opens. The user asked for it, so a snooze does not hold it back.
     */
    readonly sendMessage: (
      threadId: ThreadId,
      message: string,
    ) => Effect.Effect<AgentMessagePushResult>;
  }
>()("@ankielcode/server/relay/AgentAlertPush") {}

interface Alert {
  /** One transition, so a repeat of the same state never pushes twice. */
  readonly key: string;
  readonly kind: PushAlertKind;
  /** The listed thread a tap opens; a child's wait shows on its top-level thread. */
  readonly target: AgentAwarenessThread;
  /** The waiting request and the thread that holds it, which is the child for a child's wait. */
  readonly request: { readonly id: RuntimeRequestId; readonly threadId: ThreadId } | null;
}

/** Paused is the user's own doing, and a usage limit resumes by itself, so neither alerts. */
const GOAL_ALERT_KIND: Partial<Record<OrchestrationV2ProviderGoalStatus, PushAlertKind>> = {
  complete: "goal_completed",
  blocked: "goal_blocked",
  budget_limited: "goal_blocked",
};

interface PendingGoalAlert {
  readonly key: string;
  readonly kind: PushAlertKind;
  readonly at: number;
}

/** The iOS notification categories the app registers; each names the buttons on the alert. */
export type AlertCategory = "ANKIEL_APPROVAL" | "ANKIEL_INPUT_REPLY";

interface AlertAction {
  readonly category: AlertCategory;
  readonly requestId: RuntimeRequestId;
  readonly requestThreadId: ThreadId;
}

/** One timer per thread; a newer completion replaces it. */
interface PendingConfirmation {
  readonly key: string;
  due: boolean;
  timer: Fiber.Fiber<void> | undefined;
}

/**
 * Whether an event can move a thread into an alerting state: "raise" always can, "release" only
 * ends background work that holds a completion. Everything else is skipped unread.
 */
function alertTrigger(event: OrchestrationV2DomainEvent): "raise" | "release" | null {
  switch (event.type) {
    case "run.updated":
      return event.payload.status === "completed" || event.payload.status === "failed"
        ? "raise"
        : null;
    case "runtime-request.updated":
      return event.payload.status === "pending" ? "raise" : null;
    case "turn-item.updated":
      return turnItemCanChangeUserWait(event.payload)
        ? "raise"
        : turnItemUpdateCanEndBackgroundWork(event.payload)
          ? "release"
          : null;
    case "provider-thread.updated":
      return backgroundWorkHoldsCompletion(event.payload.pendingBackgroundTasks ?? [])
        ? null
        : "release";
    default:
      return null;
  }
}

/** Matches the client's roll-up: approvals, and only cards that just the user can answer. */
function requestAwaitingUser(thread: AgentAwarenessThread) {
  const request = thread.pendingRuntimeRequest;
  return request !== null &&
    request.kind !== "auth_refresh" &&
    (request.kind !== "user_input" || request.userOnly === true) &&
    !isProviderNativeSubagentThread(thread) &&
    thread.activityRunStatus != null
    ? request
    : null;
}

const KIND_BY_PHASE: Partial<Record<AgentAwarenessPhase, PushAlertKind>> = {
  completed: "completed",
  failed: "failed",
  waiting_for_approval: "approval",
  waiting_for_input: "input",
};

/** Maps the shared button rule to the iOS category that registers those buttons. */
function alertCategory(
  request: OrchestrationV2RuntimeRequest,
  item: OrchestrationV2TurnItem | undefined,
): AlertCategory | null {
  const buttons = agentNotificationButtons(request, item);
  return buttons === "approval"
    ? "ANKIEL_APPROVAL"
    : buttons === "reply"
      ? "ANKIEL_INPUT_REPLY"
      : null;
}

const utf8Length = (value: string) => new TextEncoder().encode(value).byteLength;

const toMillis = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.toEpochMillis(value);

/** A completion that landed during a snooze stays silent when it is read after the wake. */
function silencedBySnooze(thread: AgentAwarenessThread, kind: PushAlertKind, nowMs: number) {
  if (isSnoozed(thread, nowMs)) return true;
  if (kind !== "completed" && kind !== "failed") return false;
  const completedAt = toMillis(thread.latestRunCompletedAt);
  if (completedAt === null) return false;
  const snoozedAt = toMillis(thread.snoozedAt);
  if (snoozedAt !== null && completedAt < snoozedAt) return false;
  return isSnoozed(thread, completedAt);
}

function truncateTitle(title: string): string {
  const codePoints = Array.from(title.trim());
  return codePoints.length <= TITLE_MAX_CODE_POINTS
    ? codePoints.join("")
    : `${codePoints.slice(0, TITLE_MAX_CODE_POINTS - 1).join("")}…`;
}

function apnsPayload(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly kind: PushAlertKind;
  readonly message: string | null;
  readonly action: AlertAction | null;
}) {
  const { environmentId, threadId, title, kind, message, action } = input;
  return {
    aps: {
      alert:
        message === null
          ? { title, "loc-key": `ANKIEL_PUSH_${kind.toUpperCase()}` }
          : { title, body: message },
      sound: "default",
      "thread-id": `${environmentId}/${threadId}`,
      // The app has no time-sensitive entitlement, so every alert is "active".
      "interruption-level": "active",
      ...(action ? { category: action.category } : {}),
    },
    body: {
      environmentId,
      threadId,
      kind,
      ...(action ? { requestId: action.requestId, requestThreadId: action.requestThreadId } : {}),
    },
  };
}

/** Cuts the agent's message until the whole payload fits, since titles and ids also take room. */
function fittedApnsPayload(input: Parameters<typeof apnsPayload>[0]) {
  let payload = apnsPayload(input);
  const codePoints = Array.from(input.message ?? "");
  let keep = codePoints.length;
  while (utf8Length(JSON.stringify(payload)) > APNS_MAX_PAYLOAD_BYTES && keep > 0) {
    keep = Math.floor(keep * 0.9);
    payload = apnsPayload({ ...input, message: `${codePoints.slice(0, keep).join("")}…` });
  }
  return payload;
}

/**
 * Agent messages carry their own body; for other kinds the app defines the `ANKIEL_PUSH_<KIND>`
 * APNs `loc-key` the phone localizes. The tap handler's ids sit under `body` on iOS, the only part
 * of a remote push expo-notifications exposes as `data`.
 */
function buildPushDelivery(input: {
  readonly registration: PushRegistry.PushRegistration;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly kind: PushAlertKind;
  readonly message: string | null;
  readonly action: AlertAction | null;
}): RelayPushDelivery {
  const { registration, environmentId, threadId, kind, message } = input;
  const title = truncateTitle(input.title);
  // An agent's message stays on the lock screen; the thread's later alerts must not replace it.
  const collapse =
    kind !== "agent_message" && COLLAPSE_PATTERN.test(threadId) ? threadId : undefined;
  const urgent = kind === "approval" || kind === "input";
  if (registration.platform === "ios") {
    const actionable = input.action ? apnsPayload({ ...input, title }) : null;
    // Long ids could push the buttons past the size limit; a plain alert still opens the thread.
    const actionablePayload =
      actionable && utf8Length(JSON.stringify(actionable)) <= APNS_MAX_PAYLOAD_BYTES
        ? actionable
        : null;
    return {
      platform: "apns",
      token: registration.token,
      topic: registration.appId,
      environment: registration.apnsEnvironment ?? "production",
      payload: actionablePayload ?? fittedApnsPayload({ ...input, title, action: null }),
      pushType: "alert",
      priority: 10,
      ...(collapse ? { collapseId: collapse } : {}),
    };
  }
  return {
    platform: "fcm",
    token: registration.token,
    data: { kind, title, environmentId, threadId, ...(message === null ? {} : { message }) },
    priority: urgent ? "high" : "normal",
    ...(collapse ? { collapseKey: collapse } : {}),
  };
}

function summarizeResult(result: RelayPushResultMessage) {
  const reasons = new Set<string>();
  let delivered = 0;
  for (const entry of result.results) {
    if (entry.ok) delivered++;
    else reasons.add(entry.reason ?? String(entry.status ?? "unknown"));
  }
  return {
    pushId: result.pushId,
    delivered,
    failed: result.results.length - delivered,
    reasons: [...reasons],
    ...(result.error ? { error: result.error } : {}),
  };
}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const registry = yield* PushRegistry.PushRegistry;
  const relay = yield* RelayTunnelService.RelayTunnelService;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const scope = yield* Effect.scope;
  const startedAt = yield* Clock.currentTimeMillis;
  const lastAlertKey = new Map<ThreadId, string>();
  // Last goal state seen per root provider thread; the first sighting is a baseline, never an alert.
  const goalStates = new Map<ThreadId, Map<ProviderThreadId, string>>();
  const pendingGoals = new Map<ThreadId, PendingGoalAlert>();
  // The run a finished goal already alerted for, so that run's "completed" skips phones that got it.
  const goalAlertedRun = new Map<ThreadId, string>();
  // Listed threads whose latest run completed while background work still holds it.
  const heldCompletions = new Set<ThreadId>();
  const confirming = new Map<ThreadId, PendingConfirmation>();
  const queued = new Set<ThreadId>();
  const lastAgentMessageAt = new Map<ThreadId, number>();
  let pushSequence = 0;

  const usablePushState = relay.pushState.pipe(
    Effect.map((state) =>
      state !== null && (state.availability.apns || state.availability.fcm) ? state : null,
    ),
  );

  // Per-event reads below share the evaluation's span instead of opening one each.
  const readThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const snapshot = yield* threads.getAgentAwarenessSnapshot(threadId);
    return snapshot.threads[0] ?? null;
  });

  const findListedAncestor = Effect.fnUntraced(function* (child: AgentAwarenessThread) {
    let current = child;
    for (let depth = 0; depth < MAX_LINEAGE_DEPTH; depth++) {
      const parentId = current.lineage.parentThreadId;
      if (parentId === null || parentId === current.id) return null;
      const parent = yield* readThread(parentId);
      if (parent === null) return null;
      if (isListedThreadLineage(parent.lineage)) return parent;
      current = parent;
    }
    return null;
  });

  const resolveAlert = Effect.fnUntraced(function* (thread: AgentAwarenessThread, armedAt: number) {
    if (thread.archivedAt !== null) return null;
    const nowMs = yield* Clock.currentTimeMillis;
    if (!isListedThreadLineage(thread.lineage)) {
      const request = requestAwaitingUser(thread);
      if (request === null) return null;
      if (DateTime.toEpochMillis(request.createdAt) < armedAt) return null;
      const target = yield* findListedAncestor(thread);
      if (target === null || target.archivedAt !== null) return null;
      const kind: PushAlertKind = request.kind === "user_input" ? "input" : "approval";
      // The parent's snooze judges the child's request as if the parent had asked it.
      if (isSnoozed({ ...target, pendingRuntimeRequest: request }, nowMs)) return null;
      return {
        key: `request:${request.id}`,
        kind,
        target,
        request: { id: request.id, threadId: thread.id },
      } satisfies Alert;
    }
    const phase = projectThreadAwarenessV2({
      environmentId,
      project: { title: "" },
      thread,
    })?.phase;
    if (phase === "running" && thread.activityRunStatus == null) heldCompletions.add(thread.id);
    else heldCompletions.delete(thread.id);
    const kind = phase === undefined ? undefined : KIND_BY_PHASE[phase];
    if (kind === undefined) return null;
    const request = kind === "approval" || kind === "input" ? thread.pendingRuntimeRequest : null;
    const at =
      request !== null
        ? DateTime.toEpochMillis(request.createdAt)
        : (toMillis(thread.latestRunCompletedAt) ?? DateTime.toEpochMillis(thread.updatedAt));
    // A transition from before the tunnel last connected was missed, not new.
    if (at < armedAt) return null;
    if (silencedBySnooze(thread, kind, nowMs)) return null;
    const key = request !== null ? `request:${request.id}` : `${kind}:${thread.latestRunId ?? ""}`;
    return {
      key,
      kind,
      target: thread,
      request: request === null ? null : { id: request.id, threadId: thread.id },
    } satisfies Alert;
  });

  const resolveGoalAlert = Effect.fnUntraced(function* (
    thread: AgentAwarenessThread,
    goal: PendingGoalAlert,
    armedAt: number,
  ) {
    if (thread.archivedAt !== null || !isListedThreadLineage(thread.lineage)) return null;
    if (goal.at < armedAt || isSnoozed(thread, yield* Clock.currentTimeMillis)) return null;
    return {
      key: goal.key,
      kind: goal.kind,
      target: thread,
      request: null,
    } satisfies Alert;
  });

  // A failed read costs the buttons, never the alert, which is marked sent before dispatch.
  const readAlertAction = Effect.fnUntraced(
    function* (request: NonNullable<Alert["request"]>) {
      const records = yield* threads.getThreadRecords(
        request.threadId,
        ["runtimeRequests", "turnItems"],
        {
          runtimeRequestStatuses: ["pending"],
          turnItemRequestIds: [request.id],
          turnItemTypes: ["approval_request", "user_input_request"],
        },
      );
      const pending = records.runtimeRequests.find((entry) => entry.id === request.id);
      const item = findRequestCard(records.turnItems, request.id);
      const category = pending === undefined ? null : alertCategory(pending, item);
      return category === null
        ? null
        : ({
            category,
            requestId: request.id,
            requestThreadId: request.threadId,
          } satisfies AlertAction);
    },
    Effect.orElseSucceed(() => null),
  );

  /** Hands deliveries to the relay in batches; null when the tunnel dropped before any answer. */
  const sendDeliveries = Effect.fnUntraced(function* (
    kind: PushAlertKind,
    deliveries: ReadonlyArray<RelayPushDelivery>,
  ) {
    let delivered: number | null = null;
    for (let offset = 0; offset < deliveries.length; offset += RELAY_PUSH_BATCH_SIZE) {
      const pushId = `alert-${startedAt}-${++pushSequence}`;
      const result = yield* relay.sendPush({
        type: "push",
        pushId,
        deliveries: deliveries.slice(offset, offset + RELAY_PUSH_BATCH_SIZE),
      });
      if (result === null) {
        yield* Effect.logInfo("agent alert push dropped; relay tunnel unavailable", { pushId });
        return delivered;
      }
      const unregistered = result.results.flatMap((entry) =>
        entry.unregistered === true ? [entry.token] : [],
      );
      yield* registry.forgetTokens(unregistered);
      const summary = summarizeResult(result);
      delivered = (delivered ?? 0) + summary.delivered;
      yield* Effect.logInfo("agent alert push answered", {
        kind,
        unregistered: unregistered.length,
        ...summary,
      });
      // Later batches would meet the same refusal.
      if (result.error !== undefined) return delivered;
    }
    return delivered;
  });

  const dispatch = Effect.fn("AgentAlertPush.dispatch")(function* (
    alert: Alert,
    availability: RelayPushAvailability,
  ) {
    yield* Effect.annotateCurrentSpan({ kind: alert.kind, threadId: alert.target.id });
    const goalCovered =
      alert.target.latestRunId !== null &&
      goalAlertedRun.get(alert.target.id) === alert.target.latestRunId;
    const seenTokens = new Set<string>();
    const recipients: PushRegistry.PushRegistration[] = [];
    for (const registration of yield* registry.listActive) {
      const available = registration.platform === "ios" ? availability.apns : availability.fcm;
      if (!available || !registration.kinds.includes(alert.kind)) continue;
      if (
        alert.kind === "completed" &&
        registration.kinds.includes("goal_completed") &&
        goalCovered
      ) {
        continue;
      }
      // A phone paired twice holds one token under two sessions.
      if (seenTokens.has(registration.token)) continue;
      seenTokens.add(registration.token);
      recipients.push(registration);
    }
    // Only iOS shows the buttons.
    const action =
      alert.request !== null && recipients.some((registration) => registration.platform === "ios")
        ? yield* readAlertAction(alert.request)
        : null;
    yield* sendDeliveries(
      alert.kind,
      recipients.map((registration) =>
        buildPushDelivery({
          registration,
          environmentId,
          threadId: alert.target.id,
          title: alert.target.title,
          kind: alert.kind,
          message: null,
          action,
        }),
      ),
    );
  });

  // Annotated: the worker below calls back into this, which inference cannot follow.
  const enqueue = (threadId: ThreadId): Effect.Effect<void> =>
    Effect.suspend(() => {
      // Coalesce: one check reads the newest state for every event queued behind it.
      if (queued.has(threadId)) return Effect.void;
      queued.add(threadId);
      return worker.enqueue(threadId);
    });

  const cancelConfirmation = Effect.fnUntraced(function* (threadId: ThreadId) {
    const pending = confirming.get(threadId);
    confirming.delete(threadId);
    if (pending?.timer !== undefined) yield* Fiber.interrupt(pending.timer);
  });

  const confirmLater = Effect.fnUntraced(function* (threadId: ThreadId, key: string) {
    const pending: PendingConfirmation = { key, due: false, timer: undefined };
    confirming.set(threadId, pending);
    pending.timer = yield* Effect.sleep(COMPLETION_CONFIRM_DELAY).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (confirming.get(threadId) !== pending) return Effect.void;
          pending.due = true;
          pending.timer = undefined;
          return enqueue(threadId);
        }),
      ),
      Effect.forkIn(scope),
    );
  });

  // Untraced: runs per candidate event; dispatch opens the span once a push is due.
  const evaluate = Effect.fnUntraced(function* (threadId: ThreadId) {
    const push = yield* usablePushState;
    if (push === null) return;
    const thread = yield* readThread(threadId);
    const goal = pendingGoals.get(threadId);
    pendingGoals.delete(threadId);
    if (thread === null) {
      lastAlertKey.delete(threadId);
      heldCompletions.delete(threadId);
      goalAlertedRun.delete(threadId);
      yield* cancelConfirmation(threadId);
      return;
    }
    const armedAt = Math.max(startedAt, push.readyAt);
    const goalAlert = goal === undefined ? null : yield* resolveGoalAlert(thread, goal, armedAt);
    if (goalAlert !== null) {
      if (goalAlert.kind === "goal_completed" && thread.latestRunId !== null) {
        goalAlertedRun.set(threadId, thread.latestRunId);
      }
      yield* dispatch(goalAlert, push.availability);
    }
    const alert = yield* resolveAlert(thread, armedAt);
    const pending = confirming.get(threadId);
    if (pending !== undefined && pending.key !== alert?.key) yield* cancelConfirmation(threadId);
    if (alert === null || lastAlertKey.get(threadId) === alert.key) return;
    if (alert.kind === "completed" && !(pending?.key === alert.key && pending.due)) {
      if (pending?.key !== alert.key) yield* confirmLater(threadId, alert.key);
      return;
    }
    confirming.delete(threadId);
    lastAlertKey.set(threadId, alert.key);
    yield* dispatch(alert, push.availability);
  });

  const worker = yield* makeDrainableWorker((threadId: ThreadId) =>
    Effect.sync(() => queued.delete(threadId)).pipe(
      Effect.andThen(evaluate(threadId)),
      Effect.catch((error) =>
        Effect.logWarning("agent alert push check failed", { threadId, error: error._tag }),
      ),
    ),
  );

  /** Records the goal state and reports whether it just moved into one that alerts. */
  const noteGoal = (
    event: Extract<OrchestrationV2DomainEvent, { type: "provider-thread.updated" }>,
  ) => {
    const providerThread = event.payload;
    // A subagent's provider thread is not the thread's goal.
    if (providerThread.ownerNodeId !== null) return false;
    const goal = providerThread.goal ?? null;
    const kind = goal === null ? undefined : GOAL_ALERT_KIND[goal.status];
    // Blocked and over budget are one alert, so moving between them is no news.
    const state = goal === null ? "" : `${kind ?? goal.status}\u0000${goal.objective}`;
    let states = goalStates.get(event.threadId);
    if (states === undefined) {
      states = new Map();
      goalStates.set(event.threadId, states);
    }
    const previous = states.get(providerThread.id);
    states.set(providerThread.id, state);
    if (previous === undefined || previous === state || kind === undefined) return false;
    pendingGoals.set(event.threadId, {
      key: `${kind}:${event.id}`,
      kind,
      at: DateTime.toEpochMillis(event.occurredAt),
    });
    return true;
  };

  const handleEvent = (event: OrchestrationV2DomainEvent) => {
    if (event.type === "thread.archived" || event.type === "thread.deleted") {
      lastAlertKey.delete(event.threadId);
      heldCompletions.delete(event.threadId);
      goalAlertedRun.delete(event.threadId);
      pendingGoals.delete(event.threadId);
      lastAgentMessageAt.delete(event.threadId);
      if (event.type === "thread.deleted") goalStates.delete(event.threadId);
      return Effect.void;
    }
    if (event.type === "provider-thread.updated" && noteGoal(event)) {
      return usablePushState.pipe(
        Effect.flatMap((push) => (push === null ? Effect.void : enqueue(event.threadId))),
      );
    }
    const trigger = alertTrigger(event);
    if (trigger === null || (trigger === "release" && !heldCompletions.has(event.threadId))) {
      return Effect.void;
    }
    return usablePushState.pipe(
      Effect.flatMap((push) => (push === null ? Effect.void : enqueue(event.threadId))),
    );
  };

  const start = Effect.fn("AgentAlertPush.start")(function* () {
    yield* forkParked(
      Stream.runForEach(threads.streamDomainEvents, handleEvent).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("agent alert push event stream failed", { cause }),
        ),
      ),
    );
  });

  const sendMessage = Effect.fn("AgentAlertPush.sendMessage")(
    function* (threadId: ThreadId, message: string) {
      const caller = yield* readThread(threadId);
      if (caller === null) return { sent: false, reason: "thread_not_found" } as const;
      const target = isListedThreadLineage(caller.lineage)
        ? caller
        : yield* findListedAncestor(caller);
      if (target === null) return { sent: false, reason: "thread_not_found" } as const;
      if (target.archivedAt !== null) return { sent: false, reason: "thread_archived" } as const;
      const push = yield* usablePushState;
      if (push === null) {
        const status = yield* relay.getStatus;
        const reason = !status.configured
          ? "relay_not_configured"
          : !status.connected
            ? "relay_disconnected"
            : "push_unavailable";
        return { sent: false, reason } as const;
      }
      const seenTokens = new Set<string>();
      const recipients = (yield* registry.listActive).filter((registration) => {
        const available =
          registration.platform === "ios" ? push.availability.apns : push.availability.fcm;
        if (!available || !registration.kinds.includes("agent_message")) return false;
        if (seenTokens.has(registration.token)) return false;
        seenTokens.add(registration.token);
        return true;
      });
      if (recipients.length === 0) return { sent: false, reason: "no_registered_phone" } as const;
      const now = yield* Clock.currentTimeMillis;
      const last = lastAgentMessageAt.get(target.id);
      if (last !== undefined && now - last < AGENT_MESSAGE_INTERVAL_MS) {
        return {
          sent: false,
          reason: "rate_limited",
          retryAfterSeconds: Math.ceil((last + AGENT_MESSAGE_INTERVAL_MS - now) / 1000),
        } as const;
      }
      lastAgentMessageAt.set(target.id, now);
      const delivered = yield* sendDeliveries(
        "agent_message",
        recipients.map((registration) =>
          buildPushDelivery({
            registration,
            environmentId,
            threadId: target.id,
            title: target.title,
            kind: "agent_message",
            message,
            action: null,
          }),
        ),
      );
      if (delivered !== null && delivered > 0) return { sent: true, delivered } as const;
      // Nothing reached a phone, so a retry should not wait out the interval.
      lastAgentMessageAt.delete(target.id);
      return delivered === null
        ? ({ sent: false, reason: "relay_disconnected" } as const)
        : ({ sent: false, reason: "delivery_failed" } as const);
    },
    (effect) =>
      Effect.catch(effect, (error) =>
        Effect.logWarning("agent message push failed", { error: error._tag }).pipe(
          Effect.as({ sent: false, reason: "delivery_failed" } as const),
        ),
      ),
  );

  return AgentAlertPush.of({ start, drain: worker.drain, sendMessage });
});

export const layer = Layer.effect(
  AgentAlertPush,
  make.pipe(Effect.tap((service) => service.start())),
);
