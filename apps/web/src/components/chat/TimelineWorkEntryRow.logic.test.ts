import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import type { TimelineWorkEntry } from "./timelineRowContext";
import { toolApprovalSummary, workEntryTiming } from "./TimelineWorkEntryRow.logic";

describe("toolApprovalSummary", () => {
  it.each([
    [
      { outcome: "allowed", source: "llm", model: "gpt-6.1-terra" },
      { title: "Allowed · GPT-6.1 Terra", details: [] },
    ],
    [
      { outcome: "allowed", source: "llm", model: "gpt-6.2-sol" },
      { title: "Allowed · GPT-6.2 Sol", details: [] },
    ],
    [
      { outcome: "allowed", source: "clef", model: "clef-flash", confidence: 0.92 },
      { title: "Allowed · Clef-Flash · 92%", details: [] },
    ],
    [
      {
        outcome: "denied",
        source: "clef",
        model: "clef-flash",
        confidence: 0.98,
        reason: "Wipes home",
      },
      { title: "Blocked · Clef-Flash · 98%", details: ["Wipes home"] },
    ],
    [
      { outcome: "allowed", source: "llm", model: "claude-sonnet-5-5" },
      { title: "Allowed · Claude Sonnet 5.5", details: [] },
    ],
    [
      { outcome: "allowed", source: "local_model", model: "ankiel-spark/qwen3" },
      { title: "Allowed · qwen3", details: [] },
    ],
    [
      { outcome: "allowed", source: "ast" },
      { title: "Allowed · Fast path", details: ["Read-only command"] },
    ],
    [
      {
        outcome: "denied",
        source: "user",
        escalatedBy: {
          source: "clef",
          model: "clef-flash",
          confidence: 0.6,
          reason: "Runs a script",
        },
      },
      { title: "Declined by you", details: ["Escalated by Clef-Flash (60%)", "Runs a script"] },
    ],
    [
      { outcome: "asked", source: "user", escalatedBy: { source: "llm" } },
      { title: "Sent for approval", details: ["Escalated by Reviewer model"] },
    ],
    [
      { outcome: "cancelled", source: "user", escalatedBy: { source: "llm" } },
      { title: "Approval request cancelled", details: ["Escalated by Reviewer model"] },
    ],
    [
      { outcome: "allowed", source: "auto_accept_edits" },
      { title: "Allowed · Auto-accept edits", details: [] },
    ],
  ] as const)("describes %o", (approval, expected) => {
    expect(toolApprovalSummary(approval)).toEqual(expected);
  });
});

describe("workEntryTiming", () => {
  const entry = (startedAt: string | null, completedAt: string | null) =>
    ({
      id: "entry",
      createdAt: "2026-01-01T00:00:00.000Z",
      label: "Ran command",
      tone: "tool",
      projectedItem: {
        item: {
          startedAt: startedAt ? DateTime.makeUnsafe(startedAt) : null,
          completedAt: completedAt ? DateTime.makeUnsafe(completedAt) : null,
        },
      },
    }) as never as TimelineWorkEntry;

  it("measures finished work", () => {
    expect(workEntryTiming(entry("2026-01-01T00:00:00.000Z", "2026-01-01T00:01:05.300Z"))).toEqual({
      startedAt: "2026-01-01T00:00:00.000Z",
      durationMs: 65_000,
    });
  });

  it("rounds to whole seconds but keeps sub-second milliseconds", () => {
    const at = (completedAt: string) =>
      workEntryTiming(entry("2026-01-01T00:00:00.000Z", completedAt))?.durationMs;
    expect(at("2026-01-01T00:00:02.400Z")).toBe(2_000);
    expect(at("2026-01-01T00:00:02.500Z")).toBe(3_000);
    expect(at("2026-01-01T00:00:00.300Z")).toBe(300);
  });

  it("leaves running work open", () => {
    expect(workEntryTiming(entry("2026-01-01T00:00:00.000Z", null))).toEqual({
      startedAt: "2026-01-01T00:00:00.000Z",
      durationMs: null,
    });
  });

  it("skips untimed and instant items", () => {
    expect(workEntryTiming(entry(null, null))).toBeNull();
    expect(
      workEntryTiming(entry("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z")),
    ).toBeNull();
  });
});
