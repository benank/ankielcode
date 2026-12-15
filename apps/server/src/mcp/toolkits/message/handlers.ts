import * as Effect from "effect/Effect";

import * as AgentAlertPush from "../../../relay/AgentAlertPush.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MessageToolkit } from "./tools.ts";

const NOT_SENT: Record<AgentAlertPush.AgentMessageSkipReason, string> = {
  relay_not_configured:
    "Not sent: push alerts need a Cloudflare Relay, and this computer has none set up.",
  relay_disconnected: "Not sent: this computer is not connected to its Cloudflare Relay.",
  push_unavailable: "Not sent: the Cloudflare Relay has no push service set up.",
  no_registered_phone:
    "Not sent: no phone has Agent messages turned on in Settings → Notifications for this computer.",
  rate_limited:
    "Not sent: this thread sent a push notification moments ago. Wait retryAfterSeconds before trying again.",
  thread_archived: "Not sent: this thread is archived.",
  thread_not_found: "Not sent: this thread could not be found.",
  delivery_failed: "Not sent: the relay could not deliver it to any phone.",
};

const handlers = {
  send_to_user: McpToolAccess.actsAsCaller((input) =>
    Effect.succeed({
      sentMessage: input.message,
      message: "Shown to the user. Don't repeat it.",
    }),
  ),
  send_push_notification: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { thread } = yield* McpInvocationContext.requireThreadScope(
        scope,
        "send_push_notification",
      );
      const push = yield* AgentAlertPush.AgentAlertPush;
      const result = yield* push.sendMessage(thread.threadId, input.message);
      if (result.sent) {
        return {
          delivered: result.delivered,
          message:
            result.delivered === 1 ? "Sent to 1 phone." : `Sent to ${result.delivered} phones.`,
        };
      }
      return {
        delivered: 0,
        error: result.reason,
        ...(result.retryAfterSeconds === undefined
          ? {}
          : { retryAfterSeconds: result.retryAfterSeconds }),
        message: NOT_SENT[result.reason],
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof MessageToolkit.tools>;

export const layer = McpToolAccess.toLayer(MessageToolkit, handlers);
