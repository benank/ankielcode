import { RuntimeRequestId, type ProviderRequestKind } from "@ankielcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { approvalHeading, derivePendingThreadRequests } from "./threadRequests.ts";

type Projection = Parameters<typeof derivePendingThreadRequests>[0];

const pendingApproval = (kind: ProviderRequestKind, title: string | null) => {
  const id = RuntimeRequestId.make(`request:${kind}`);
  const createdAt = DateTime.makeUnsafe("2026-11-30T00:00:00Z");
  const projection = {
    runtimeRequests: [
      {
        id,
        kind,
        status: "pending",
        responseCapability: { type: "live" },
        createdAt,
      },
    ],
    turnItems: [
      { type: "approval_request", requestId: id, requestKind: kind, title, prompt: "/work/app" },
    ],
  } as unknown as Projection;
  return derivePendingThreadRequests(projection).approvals[0]!;
};

describe("approvalHeading", () => {
  it.each([
    [
      "a permission request with a title",
      "permission",
      "Trust this project?",
      "Trust this project?",
    ],
    ["a permission request without one", "permission", null, "App permission approval"],
    ["a command request with a title", "command", "Allow bash?", "Command approval"],
  ] as const)("names %s", (_case, kind, title, heading) => {
    expect(approvalHeading(pendingApproval(kind, title))).toBe(heading);
  });
});
