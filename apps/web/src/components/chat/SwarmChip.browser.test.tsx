import "~/index.css";
import { SwarmRow } from "../sidebar/SwarmRow";
import { EnvironmentId, RunId, ThreadId } from "@ankielcode/contracts";
import { useRef, useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";

import { ProviderDriverKind, ProviderInstanceId, SWARM_MODEL } from "@ankielcode/contracts";
import { deriveProviderInstanceEntries } from "~/providerInstances";
const instanceId = ProviderInstanceId.make("opencode");
const models = [
  {
    slug: SWARM_MODEL,
    name: "DeepSeek V4.1 Flash",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "variant",
          label: "Reasoning",
          type: "select" as const,
          options: ["low", "high", "max"].map((id) => ({ id, label: id })),
        },
      ],
    },
  },
  { slug: "other", name: "Other model", isCustom: false, capabilities: null },
];
const catalog = {
  environmentId: null,
  instanceEntries: deriveProviderInstanceEntries([
    {
      instanceId,
      driver: ProviderDriverKind.make("opencode"),
      installed: true,
      enabled: true,
      version: "test",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-01T00:00:00.000Z",
      models,
      slashCommands: [],
      skills: [],
    },
  ]),
  modelOptionsByInstance: new Map([[instanceId, models]]),
};
function Editor({ initial = "/swarm research this" }: { initial?: string }) {
  const ref = useRef<ComposerPromptEditorHandle>(null);
  const [value, setValue] = useState(initial);
  const [cursor, setCursor] = useState(1);
  return (
    <>
      <ComposerPromptEditorTiptap
        swarmCatalog={catalog}
        editorRef={ref}
        value={value}
        cursor={cursor}
        contextRecords={new Map()}
        skills={[]}
        placeholder=""
        disabled={false}
        onPaste={() => {}}
        onChange={(text, pos) => {
          setValue(text);
          setCursor(pos);
        }}
      />
      <output>{value}</output>
    </>
  );
}

it("keeps the chip live when text is inserted before it", async () => {
  await using screen = await render(<Editor initial="" />);
  await userEvent.click(screen.getByRole("textbox"));
  await userEvent.keyboard("/swarm research");
  await expect.element(screen.getByRole("button", { name: /Swarm 10/ })).toBeVisible();
  const strip = screen
    .getByRole("button", { name: /Swarm 10/ })
    .element()
    .querySelector(".pixel-status-strip")!;
  expect(getComputedStyle(strip).animationIterationCount).toBe("1");
  expect(strip.getAnimations()[0]?.effect?.getTiming().iterations).toBe(1);
  await userEvent.keyboard("{Home}prefix ");
  await expect.element(screen.getByRole("button", { name: /Swarm 10/ })).toBeVisible();
  expect(screen.getByRole("status").element().textContent).toBe("prefix /swarm research");
});

it("chips a standalone word immediately and restores text when the word continues", async () => {
  await using screen = await render(<Editor initial="" />);
  await userEvent.click(screen.getByRole("textbox"));
  await userEvent.keyboard("please swarm");
  const chip = screen.getByRole("button", { name: /Swarm 10/ });
  await expect.element(chip).toBeVisible();
  await userEvent.keyboard("ing");
  await expect.element(chip).not.toBeInTheDocument();
  expect(screen.getByRole("status").element().textContent).toBe("please swarming");
  await userEvent.keyboard(" swarm it");
  await userEvent.click(chip);
  await userEvent.click(page.getByRole("slider", { name: "Subagents" }));
  await userEvent.keyboard("{End}");
  expect(screen.getByRole("status").element().textContent).toBe("please swarming /swarm:50 it");
  await userEvent.click(page.getByRole("button", { name: "Remove swarm" }));
  expect(screen.getByRole("status").element().textContent).toBe("please swarming it");
});

it("edits a swarm atom without replacing the user's prompt", async () => {
  await using screen = await render(<Editor />);
  await userEvent.click(screen.getByRole("button", { name: /Swarm 10/ }));
  const slider = page.getByRole("slider", { name: "Subagents" });
  await userEvent.click(slider);
  await userEvent.keyboard("{End}");
  await expect.element(screen.getByRole("button", { name: /Swarm 50/ })).toBeVisible();
  await expect.element(screen.getByRole("status")).toHaveTextContent("/swarm:50 research this");
  await userEvent.keyboard("{Home}");
  await expect.element(screen.getByRole("button", { name: /Swarm 5/ })).toBeVisible();
  const effort = page.getByRole("slider", { name: "Reasoning" });
  await expect.element(effort).toHaveAttribute("aria-valuetext", "high");
  await userEvent.click(effort);
  await userEvent.keyboard("{End}");
  expect(screen.getByRole("status").element().textContent).toContain(":max research this");
  await userEvent.click(page.getByRole("button", { name: "Swarm model" }));
  await userEvent.click(page.getByText("Other model", { exact: true }).first());
  expect(screen.getByRole("status").element().textContent).toBe(
    "/swarm:5:opencode:other research this",
  );
  await expect.element(effort).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "Remove swarm" }));
  expect(screen.getByRole("status").element().textContent?.trim()).toBe("research this");
});

it("shows all 50 worker chats in one overview with direct navigation", async () => {
  const environmentId = EnvironmentId.make("local");
  const parent = ThreadId.make("parent");
  const members = Array.from({ length: 50 }, (_, index) => ({
    id: ThreadId.make("worker-" + index),
    environmentId,
    title: "Assignment " + (index + 1),
    modelSelection: { instanceId, model: SWARM_MODEL },
    runtime:
      index === 1 || index === 49
        ? null
        : {
            status: "running" as const,
            activeRunId: RunId.make("live"),
            providerInstanceId: instanceId,
            providerName: null,
            lastError: null,
            updatedAt: "2026-10-01T00:00:00Z",
          },
    latestRun:
      index === 1
        ? {
            runId: RunId.make("run"),
            status: "completed" as const,
            completedAt: "2026-10-01T00:00:00Z",
            startedAt: null,
            requestedAt: null,
            assistantMessageId: null,
          }
        : null,
    swarmActivity: [
      "Checking source " + (index + 1),
      "Compared two candidates",
      "Collecting evidence",
    ],
    hasPendingApprovals: index === 3,
    hasPendingUserInput: false,
    lineage: {
      parentThreadId: parent,
      rootThreadId: parent,
      relationshipToParent: "subagent" as const,
      swarm: { size: 50, index, runId: RunId.make("swarm") },
    },
  }));
  let selected = "";
  await using screen = await render(
    <ul>
      <SwarmRow
        members={members}
        rowKey="row"
        parentKey="root"
        activeKey={null}
        onSelect={(ref) => {
          selected = ref.threadId;
        }}
      />
    </ul>,
  );
  const row = screen.getByRole("button", { name: /Swarm 50/ });
  const strip = row.element().querySelector(".pixel-status-strip")!;
  expect(getComputedStyle(strip).animationIterationCount).toBe("infinite");
  await userEvent.click(row);
  await page.viewport(1440, 900);
  const last = page.getByRole("button", { name: /Assignment 50/ });
  await expect.element(last).toBeVisible();
  await expect.element(page.getByText("Checking source 50", { exact: true })).toBeVisible();
  await expect.element(page.getByText(/1 of 50 completed/)).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Waiting.*Assignment 50/ })).toBeVisible();
  expect(last.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
  await expect.element(page.getByRole("button", { name: /Pending Approval/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: /Working.*Assignment 1 Checking source 1$/ }))
    .toBeVisible();
  await userEvent.click(last);
  expect(selected).toBe("worker-49");
  await screen.rerender(
    <ul>
      <SwarmRow
        members={members.map((member) => ({
          ...member,
          runtime: null,
          hasPendingApprovals: false,
          latestRun: members[1]!.latestRun,
        }))}
        rowKey="row"
        parentKey="root"
        activeKey={null}
        onSelect={() => {}}
      />
    </ul>,
  );
  await expect.element(row.getByText("50/50")).toBeVisible();
  expect(row.element().querySelector(".pixel-status-strip")).toBeNull();
});
