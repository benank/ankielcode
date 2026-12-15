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
      "approval",
      "input",
      "goal_blocked",
      "goal_completed",
      "failed",
    ]);
    expect(pushAlertKinds({ pushNotificationKinds: ["completed", "input"] })).toEqual([
      "input",
      "completed",
    ]);
  });

  it("registers goal alerts only with servers that accept them", () => {
    const preferenceKey = pushPreferenceKey({ pushNotificationsEnabled: true });
    const older = EnvironmentId.make("older");
    const newer = EnvironmentId.make("newer");
    const state = new PushSyncState();
    const due = state.take(new Set([older, newer]), (environmentId) =>
      pushTarget({ preferenceKey, device, locale: "en", goalAlerts: environmentId === newer }),
    );
    expect(due.map(({ environmentId, target }) => [environmentId, target.input?.kinds])).toEqual([
      [older, ["approval", "input", "failed"]],
      [newer, ["approval", "input", "goal_blocked", "goal_completed", "failed"]],
    ]);
  });
});
