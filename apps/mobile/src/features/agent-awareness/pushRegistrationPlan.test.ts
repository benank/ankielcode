import { EnvironmentId } from "@ankielcode/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  PushSyncState,
  pushAlertKinds,
  pushPreferenceKey,
  pushTarget,
} from "./pushRegistrationPlan";

const device = {
  token: "ab".repeat(32),
  appId: "com.example.app",
  apnsEnvironment: "sandbox" as const,
};

describe("push registration plan", () => {
  it("leaves per-run completions off until the user picks them", () => {
    expect(pushAlertKinds({})).toEqual([
      "agent_message",
      "approval",
      "input",
      "goal_blocked",
      "goal_completed",
      "failed",
    ]);
    expect(pushAlertKinds({ pushNotificationKinds: ["completed", "input"] })).toEqual([
      "agent_message",
      "input",
      "completed",
    ]);
  });

  it("keeps agent messages on for a saved list until they are turned off", () => {
    expect(pushAlertKinds({ pushNotificationKinds: ["approval"] })).toEqual([
      "agent_message",
      "approval",
    ]);
    expect(
      pushAlertKinds({ pushNotificationKinds: ["approval"], pushAgentMessagesEnabled: false }),
    ).toEqual(["approval"]);
  });

  it("registers newer kinds only with servers that accept them", () => {
    const preferenceKey = pushPreferenceKey({ pushNotificationsEnabled: true });
    const older = EnvironmentId.make("older");
    const goals = EnvironmentId.make("goals");
    const newer = EnvironmentId.make("newer");
    const state = new PushSyncState();
    const due = state.take(new Set([older, goals, newer]), (environmentId) =>
      pushTarget({
        preferenceKey,
        device,
        locale: "en",
        goalAlerts: environmentId !== older,
        agentMessages: environmentId === newer,
      }),
    );
    expect(due.map(({ environmentId, target }) => [environmentId, target.input?.kinds])).toEqual([
      [older, ["approval", "input", "failed"]],
      [goals, ["approval", "input", "goal_blocked", "goal_completed", "failed"]],
      [newer, ["agent_message", "approval", "input", "goal_blocked", "goal_completed", "failed"]],
    ]);
  });
});
