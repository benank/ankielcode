import { describe, expect, it } from "@effect/vitest";
import type { Notification } from "expo-notifications";

import { foregroundNotificationBehavior } from "./foregroundNotificationBehavior";

const alert = (kind: string) =>
  ({
    request: { content: { data: { environmentId: "env", threadId: "t:1", kind } } },
  }) as unknown as Notification;

describe("foreground notification behavior", () => {
  it("shows an agent's message unless its thread is on screen", () => {
    expect(foregroundNotificationBehavior(alert("agent_message"), null).shouldShowBanner).toBe(
      true,
    );
    expect(
      foregroundNotificationBehavior(alert("agent_message"), "/threads/env/other").shouldShowBanner,
    ).toBe(true);
    expect(
      foregroundNotificationBehavior(alert("agent_message"), "/threads/env/t:1").shouldShowBanner,
    ).toBe(false);
  });

  it("keeps status alerts quiet while the app is open", () => {
    expect(foregroundNotificationBehavior(alert("completed"), null).shouldShowBanner).toBe(false);
  });
});
