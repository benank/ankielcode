import { describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2AppThreadLineage,
} from "@ankielcode/contracts";

import {
  asksForPiProjectTrust,
  planPiProjectTrust,
  type PiProjectTrustStep,
} from "./projectTrust.ts";

const PROJECT = ProjectId.make("project:pi-trust");

describe("planPiProjectTrust", () => {
  const plan = (input: Partial<Parameters<typeof planPiProjectTrust>[0]>) =>
    planPiProjectTrust({
      explicitLaunchArgs: false,
      projectId: PROJECT,
      stored: undefined,
      launched: null,
      nativeTrusted: false,
      mayAsk: true,
      ...input,
    });

  it.each<[string, Partial<Parameters<typeof planPiProjectTrust>[0]>, PiProjectTrustStep]>([
    ["asks a person in an undecided project", {}, { type: "ask" }],
    [
      "tells agent work it ran untrusted instead of asking",
      { mayAsk: false },
      { type: "notice", reason: "undecided" },
    ],
    ["does not ask when Pi already trusts the folder", { nativeTrusted: true }, { type: "run" }],
    [
      "does not ask when the folder has nothing to trust",
      { nativeTrusted: undefined },
      { type: "run" },
    ],
    [
      "lets explicit launch arguments decide",
      { explicitLaunchArgs: true, stored: "trusted" },
      { type: "run" },
    ],
    [
      "keeps today's notice for a folder outside any project",
      { projectId: null, stored: undefined },
      { type: "notice", reason: "no-project" },
    ],
    [
      "runs a launch that carries the stored trust",
      { stored: "trusted", launched: "--approve" },
      { type: "run" },
    ],
    [
      "runs a launch that carries the stored decline",
      { stored: "untrusted", launched: "--no-approve" },
      { type: "run" },
    ],
    [
      "relaunches a process started before the project was trusted",
      { stored: "trusted" },
      { type: "relaunch", flag: "--approve" },
    ],
    [
      "relaunches a trusted process once the project is declined",
      { stored: "untrusted", launched: "--approve" },
      { type: "relaunch", flag: "--no-approve" },
    ],
    [
      "relaunches a folder Pi trusts itself once the project is declined",
      { stored: "untrusted", nativeTrusted: true },
      { type: "relaunch", flag: "--no-approve" },
    ],
    ["keeps an untrusted process for a declined project", { stored: "untrusted" }, { type: "run" }],
    [
      "asks again once a person forgets the answer",
      { launched: "--approve", nativeTrusted: true },
      { type: "ask" },
    ],
    [
      "drops a forgotten answer from agent work",
      { launched: "--no-approve", mayAsk: false },
      { type: "relaunch", flag: null },
    ],
  ])("%s", (_name, input, expected) => {
    expect(plan(input)).toEqual(expected);
  });
});

describe("asksForPiProjectTrust", () => {
  const thread = (lineage: Partial<OrchestrationV2AppThreadLineage> = {}) => ({
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread:pi"),
      ...lineage,
    },
  });
  const subChat = thread({
    parentThreadId: ThreadId.make("thread:parent"),
    relationshipToParent: "subagent",
  });
  const scheduled = ScheduledTaskId.make("s");
  it.each([
    ["a person on web", { createdBy: "user", creationSource: "web" }, thread(), true],
    ["a person on mobile", { createdBy: "user", creationSource: "mobile" }, thread(), true],
    [
      "a scheduled message",
      { createdBy: "user", creationSource: "web", scheduledTaskId: scheduled },
      thread(),
      false,
    ],
    ["a server message", { createdBy: "user", creationSource: "server" }, thread(), false],
    ["an agent's MCP message", { createdBy: "agent", creationSource: "mcp" }, thread(), false],
    ["a delegated task", { createdBy: "agent", creationSource: "mcp" }, subChat, true],
    [
      "a parent's message to its sub chat",
      { createdBy: "agent", creationSource: "mcp" },
      subChat,
      true,
    ],
    [
      "a workflow step",
      { createdBy: "agent", creationSource: "server" },
      thread({ workflowStep: true }),
      false,
    ],
    [
      "a scheduled message in a sub chat",
      { createdBy: "agent", creationSource: "mcp", scheduledTaskId: scheduled },
      subChat,
      false,
    ],
    [
      "a forked thread's agent message",
      { createdBy: "agent", creationSource: "mcp" },
      thread({ parentThreadId: ThreadId.make("thread:parent"), relationshipToParent: "fork" }),
      false,
    ],
  ] as const)("%s: %s", (_name, message, appThread, expected) => {
    expect(asksForPiProjectTrust(message, appThread)).toBe(expected);
  });
});
