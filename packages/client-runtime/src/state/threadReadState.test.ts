import { ProviderInstanceId, RunId } from "@ankielcode/contracts";
import { describe, expect, it } from "@effect/vitest";

import type { ThreadRuntimeSummary } from "./models.ts";
import { resolveThreadPixelKind, resolveThreadReadToggle } from "./threadReadState.ts";

const runtime = (
  status: ThreadRuntimeSummary["status"],
  lastErrorClass: ThreadRuntimeSummary["lastErrorClass"] = null,
): ThreadRuntimeSummary => ({
  status,
  activeRunId: null,
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerName: null,
  lastError: null,
  lastErrorClass,
  updatedAt: "2026-11-30T10:00:00.000Z",
});

const thread = (overrides: Partial<Parameters<typeof resolveThreadReadToggle>[0]> = {}) => ({
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  runtime: null,
  latestRun: {
    runId: RunId.make("run-1"),
    status: "completed" as const,
    requestedAt: "2026-11-30T09:00:00.000Z",
    startedAt: "2026-11-30T09:00:00.000Z",
    completedAt: "2026-11-30T09:05:00.000Z",
    assistantMessageId: null,
  },
  lastVisitedAt: "2026-11-30T09:10:00.000Z",
  ...overrides,
});

describe("resolveThreadPixelKind", () => {
  it("shows each row status as its own light", () => {
    expect(resolveThreadPixelKind(thread({ runtime: runtime("preparing") }), null)).toBe(
      "preparing",
    );
    expect(resolveThreadPixelKind(thread({ runtime: runtime("running") }), null)).toBe("working");
    expect(resolveThreadPixelKind(thread({ hasPendingApprovals: true }), null)).toBe("attention");
    expect(resolveThreadPixelKind(thread({ hasPendingUserInput: true }), null)).toBe("input");
    expect(
      resolveThreadPixelKind(thread({ runtime: runtime("failed", "usage_limit") }), null),
    ).toBe("limited");
    expect(resolveThreadPixelKind(thread(), "2026-11-30T10:00:00.000Z")).toBe("woke");
    expect(resolveThreadPixelKind(thread(), null)).toBeNull();
  });

  it("lets a visit clear a woke light", () => {
    expect(resolveThreadReadToggle(thread(), "2026-11-30T10:00:00.000Z")).toEqual({
      kind: "mark-read",
      visitedAt: "2026-11-30T10:00:00.000Z",
    });
  });
});
