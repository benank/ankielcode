import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ScheduledTaskId } from "@ankielcode/contracts";

import {
  isPersonDrivenPiMessage,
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
      personDriven: true,
      ...input,
    });

  it.each<[string, Partial<Parameters<typeof planPiProjectTrust>[0]>, PiProjectTrustStep]>([
    ["asks a person in an undecided project", {}, { type: "ask" }],
    [
      "tells agent work it ran untrusted instead of asking",
      { personDriven: false },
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
      { launched: "--no-approve", personDriven: false },
      { type: "relaunch", flag: null },
    ],
  ])("%s", (_name, input, expected) => {
    expect(plan(input)).toEqual(expected);
  });
});

describe("isPersonDrivenPiMessage", () => {
  it.each([
    [{ createdBy: "user", creationSource: "web" }, true],
    [{ createdBy: "user", creationSource: "mobile" }, true],
    [
      { createdBy: "user", creationSource: "web", scheduledTaskId: ScheduledTaskId.make("s") },
      false,
    ],
    [{ createdBy: "user", creationSource: "server" }, false],
    [{ createdBy: "agent", creationSource: "mcp" }, false],
    [{ createdBy: "agent", creationSource: "provider" }, false],
  ] as const)("%o is %s", (message, expected) => {
    expect(isPersonDrivenPiMessage(message)).toBe(expected);
  });
});
