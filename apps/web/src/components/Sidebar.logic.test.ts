import { ProviderInstanceId } from "@ankielcode/contracts";
import { expect, it } from "vite-plus/test";
import { resolveSidebarFolderStatus } from "./Sidebar.logic";

it("keeps a collapsed project working until its last hidden thread finishes", () => {
  const completed = { hasPendingApprovals: false, hasPendingUserInput: false, runtime: null };
  const running = {
    ...completed,
    runtime: {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("test"),
      providerName: null,
      lastError: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  };

  expect(resolveSidebarFolderStatus([completed, running])).toBe("working");
  expect(resolveSidebarFolderStatus([completed, { ...running, blockedOnThreadWait: true }])).toBe(
    "working",
  );
  expect(resolveSidebarFolderStatus([completed, completed])).toBe("done");
  expect(resolveSidebarFolderStatus([])).toBeNull();
});
