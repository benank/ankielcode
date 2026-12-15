import type { Notification, NotificationBehavior } from "expo-notifications";

import {
  extractAgentNotificationDeepLink,
  extractAgentNotificationKind,
  normalizeThreadDeepLink,
} from "./notificationPayload";

const SHOW: NotificationBehavior = {
  shouldShowBanner: true,
  shouldShowList: true,
  shouldPlaySound: true,
  shouldSetBadge: false,
};

const SUPPRESS: NotificationBehavior = {
  shouldShowBanner: false,
  shouldShowList: false,
  shouldPlaySound: false,
  shouldSetBadge: false,
};

/**
 * The open app already shows what an agent alert says, so agent alerts stay quiet in it. An
 * agent's own message is news the app does not show elsewhere, so it stays quiet only on its thread.
 */
export function foregroundNotificationBehavior(
  notification: Notification,
  threadOnScreen: string | null,
): NotificationBehavior {
  const response = { notification };
  const deepLink = extractAgentNotificationDeepLink(response);
  if (deepLink === null) return SHOW;
  if (extractAgentNotificationKind(response) !== "agent_message") return SUPPRESS;
  const onScreen = threadOnScreen === null ? null : normalizeThreadDeepLink(threadOnScreen);
  return deepLink === onScreen ? SUPPRESS : SHOW;
}
