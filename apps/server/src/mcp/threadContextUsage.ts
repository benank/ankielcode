import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
} from "@ankielcode/contracts";
import { formatTokens } from "@ankielcode/shared/usageFormat";
import * as DateTime from "effect/DateTime";

/**
 * The active provider thread's context fill as `used/max`, or just `used` when the window is
 * unknown. Mirrors the client's `deriveLatestContextWindowSnapshot`: a compaction newer than
 * the last usage report wins, since that report describes the context it discarded.
 */
export function formatThreadContextUsage(input: {
  readonly providerThread: Pick<OrchestrationV2ProviderThread, "id" | "contextUsage" | "updatedAt">;
  readonly providerTurns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "providerThreadId" | "tokenUsage">
  >;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): string | undefined {
  const { providerThread } = input;
  const turnUsage = input.providerTurns
    .flatMap((turn) =>
      turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined
        ? [turn.tokenUsage]
        : [],
    )
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  const threadUsage = providerThread.contextUsage ?? undefined;
  const usage =
    turnUsage !== undefined
      ? {
          usedTokens: turnUsage.usedTokens,
          maxTokens: turnUsage.maxTokens ?? undefined,
          updatedAtMs: Date.parse(turnUsage.updatedAt),
        }
      : threadUsage !== undefined
        ? {
            usedTokens: threadUsage.usedTokens,
            maxTokens: threadUsage.maxTokens,
            updatedAtMs: DateTime.toEpochMillis(providerThread.updatedAt),
          }
        : undefined;
  const compaction = input.turnItems.findLast(
    (item) =>
      item.type === "compaction" &&
      item.status === "completed" &&
      (item.providerThreadId === null || item.providerThreadId === providerThread.id),
  );
  if (
    compaction?.type === "compaction" &&
    (usage === undefined ||
      DateTime.toEpochMillis(compaction.completedAt ?? compaction.updatedAt) > usage.updatedAtMs)
  ) {
    // The older usage report describes the context this compaction discarded.
    if (compaction.afterTokenCount === undefined) return undefined;
    return withWindow(compaction.afterTokenCount, usage?.maxTokens ?? threadUsage?.maxTokens);
  }
  if (usage === undefined) return undefined;
  return withWindow(usage.usedTokens, usage.maxTokens ?? threadUsage?.maxTokens);
}

function withWindow(usedTokens: number, maxTokens: number | undefined): string {
  return maxTokens === undefined
    ? formatTokens(usedTokens)
    : `${formatTokens(usedTokens)}/${formatTokens(maxTokens)}`;
}
