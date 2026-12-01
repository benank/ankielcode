import { ProviderThreadId, type OrchestrationV2TurnItem } from "@ankielcode/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { formatThreadContextUsage } from "./threadContextUsage.ts";

const id = ProviderThreadId.make("provider-thread-1");
const at = (iso: string) => DateTime.makeUnsafe(iso);
const providerThread = { id, contextUsage: null, updatedAt: at("2026-01-01T00:00:00.000Z") };
const turn = (usedTokens: number, updatedAt: string, providerThreadId = id) => ({
  providerThreadId,
  tokenUsage: { usedTokens, maxTokens: 1_000_000, updatedAt },
});
const compaction = (afterTokenCount: number | undefined, completedAt: string) =>
  ({
    type: "compaction",
    status: "completed",
    providerThreadId: id,
    afterTokenCount,
    completedAt: at(completedAt),
    updatedAt: at(completedAt),
  }) as OrchestrationV2TurnItem;

it("reports the newest usage of the active provider thread", () => {
  expect(
    formatThreadContextUsage({
      providerThread,
      providerTurns: [
        turn(131_400, "2026-01-01T00:02:00.000Z"),
        turn(90_000, "2026-01-01T00:01:00.000Z"),
        turn(700_000, "2026-01-01T00:03:00.000Z", ProviderThreadId.make("retired")),
      ],
      turnItems: [],
    }),
  ).toBe("131K/1M");
});

it("prefers a compaction newer than the last usage report", () => {
  const providerTurns = [turn(900_000, "2026-01-01T00:02:00.000Z")];
  expect(
    formatThreadContextUsage({
      providerThread,
      providerTurns,
      turnItems: [compaction(42_000, "2026-01-01T00:03:00.000Z")],
    }),
  ).toBe("42K/1M");
  expect(
    formatThreadContextUsage({
      providerThread,
      providerTurns,
      turnItems: [compaction(42_000, "2026-01-01T00:01:00.000Z")],
    }),
  ).toBe("900K/1M");
  expect(
    formatThreadContextUsage({
      providerThread,
      providerTurns,
      turnItems: [compaction(undefined, "2026-01-01T00:03:00.000Z")],
    }),
  ).toBeUndefined();
});

it("falls back to the provider thread's own usage, without a window when none is known", () => {
  expect(
    formatThreadContextUsage({
      providerThread: { ...providerThread, contextUsage: { usedTokens: 5_200 } },
      providerTurns: [],
      turnItems: [],
    }),
  ).toBe("5.20K");
  expect(
    formatThreadContextUsage({ providerThread, providerTurns: [], turnItems: [] }),
  ).toBeUndefined();
});
