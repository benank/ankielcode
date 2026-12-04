import "~/index.css";
import { RuntimeRequestId } from "@ankielcode/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { ComposerPendingApprovalPanel } from "./ComposerPendingApprovalPanel";

it("offers a project approval and cancels from the header", async () => {
  const requestId = RuntimeRequestId.make("command-approval");
  const respond = vi.fn(async () => {});
  await using screen = await render(
    <ComposerPendingApprovalPanel
      approval={{
        requestId,
        requestKind: "command",
        createdAt: "2026-12-01T00:00:00.000Z",
        detail: "git status --short",
        responseCapability: "live",
        options: [
          { decision: "accept", label: "Approve" },
          { decision: "acceptForProject", label: "Always approve in this project" },
          { decision: "cancel", label: "Cancel" },
        ],
      }}
      pendingCount={1}
      isResponding={false}
      onRespondToApproval={respond}
    />,
  );
  const approve = screen.getByRole("button", { name: "Always approve in this project" });
  const cancel = screen.getByRole("button", { name: "Cancel approval request" });
  await expect.element(cancel).toBeVisible();
  const approvalButton = approve.element().getBoundingClientRect();
  const cancelButton = cancel.element().getBoundingClientRect();
  expect(cancelButton.bottom).toBeLessThan(approvalButton.top);
  expect(cancelButton.right).toBeGreaterThanOrEqual(approvalButton.right);

  await userEvent.click(approve);
  await userEvent.click(cancel);
  expect(respond.mock.calls).toEqual([
    [requestId, "acceptForProject"],
    [requestId, "cancel"],
  ]);
});
