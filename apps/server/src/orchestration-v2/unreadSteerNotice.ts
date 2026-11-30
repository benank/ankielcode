import type { OrchestrationV2TurnItem, RunId } from "@ankielcode/contracts";
import type * as DateTime from "effect/DateTime";
import type * as IdAllocator from "@ankielcode/provider-core/server/IdAllocator";

/** Says Stop may have dropped a steer before the agent read it. */
export function makeUnreadSteerNoticeTurnItem(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly runId: RunId;
  readonly item: Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>;
  readonly text: string;
  readonly at: DateTime.Utc;
}): OrchestrationV2TurnItem {
  const { runId, item, at } = input;
  return {
    id: input.idAllocator.derive.runSignalTurnItem({
      runId,
      signal: `unread-steer:${item.messageId}`,
    }),
    threadId: item.threadId,
    runId,
    nodeId: item.nodeId,
    providerThreadId: item.providerThreadId ?? null,
    providerTurnId: item.providerTurnId ?? null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: item.ordinal,
    type: "system_notice",
    status: "completed",
    title: "Steer delivery not confirmed",
    message: `The agent did not confirm reading your steer before Stop. It may not have been delivered. Resend it if needed: "${input.text}"`,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
}
