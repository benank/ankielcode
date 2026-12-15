# Mobile notifications

The iOS app can alert you when an agent needs your approval or input, when a goal is blocked or finished, when a run fails or finishes, and whenever you ask an agent to notify you. Tap an alert to open its thread.

Alerts travel through your own [Cloudflare Relay](./remote-access.md#cloudflare-relay): each computer hands the alert to its relay, and the relay delivers it to your phone. Nothing passes through a service run by Ankiel Code.

## Before you start

- The computer must be connected to a Cloudflare Relay. A computer without a relay can't send alerts, even when your phone reaches it on the same network.
- The relay needs an Apple Push Notification (APNs) key. Follow [Push notifications in the relay setup guide](../../relay/SETUP_CLOUDFLARE.md#push-notifications-optional) to add one. An APNs key only reaches apps signed by the same Apple team, so build and sign the iOS app with your own team.

## Turn on alerts

1. In the Ankiel Code app on your iPhone or iPad, open **Settings → Notifications**.
2. Turn on **Push notifications** and allow notifications when iOS asks.
3. Choose which alerts you want under **Alerts**:
   - **Agent messages**: an agent you asked to notify you sent a message. See [Ask an agent to notify you](#ask-an-agent-to-notify-you).
   - **Needs approval**: an agent is waiting for you to approve an action.
   - **Needs input**: an agent asked you a question.
   - **Goal blocked**: a [goal](./composer.md#goals) is stuck or used up its token budget.
   - **Goal finished**: an agent reached its goal.
   - **Failed**: an agent's run stopped with an error.
   - **Finished**: an agent completed a run. This one is off until you turn it on, since agents finish runs often.

The app signs up with every computer you've paired as soon as it connects to it. Each computer's status appears under **Computers**:

| Status                            | What it means                                                           |
| --------------------------------- | ----------------------------------------------------------------------- |
| On                                | Alerts from this computer reach this phone.                             |
| Relay not set up on this computer | Connect the computer to a Cloudflare Relay.                             |
| Relay offline                     | The computer has a relay but can't reach it right now.                  |
| Relay has no push key             | Add an APNs key to the relay.                                           |
| Not connected                     | Open the app while the computer is online so it can sign up for alerts. |

If you turned notifications off for Ankiel Code in iOS Settings, the page shows a shortcut to turn them back on.

## Ask an agent to notify you

Tell an agent what you want to hear about, for example "notify me when the build finishes" or "ping me if the tests fail". When the time comes, the agent sends a short message to your phone, titled with its thread. This also works in a scheduled task whose prompt asks for a notification.

Agents send these only when you ask, never to report routine progress. A thread sends at most one every 30 seconds. If nothing could be sent, for example because the computer has no relay or no phone has **Agent messages** on, the agent tells you so in the thread.

## Answer from the alert

Touch and hold an approval alert to **Approve** or **Deny** it, or a question alert to **Reply** with a short answer. Your iPhone must be unlocked, so nobody can approve from your lock screen. The app opens on the thread and sends your answer there; if another device already answered, nothing more happens. Requests with more choices, such as several questions, a list of options or app access requests, have no buttons: tap the alert to answer in the thread.

## Good to know

- Alerts stay quiet while the app is open, since the app already shows what changed. Agent messages still show unless you're looking at their thread.
- Snoozed threads don't send alerts, except agent messages you asked for.
- When a run ends because its goal finished, you get **Goal finished** instead of a second **Finished** alert.
- A computer running an older version of Ankiel Code doesn't send goal alerts or agent messages. Update it to get them.
- Alerts follow your iPhone's language.
- Turning **Push notifications** off stops alerts from each computer as soon as the app reaches it. Removing a computer from the app while it's connected stops its alerts too. To stop alerts from a computer you can't reach, revoke this device in that computer's **Settings → Sharing & access**.
- Android isn't supported yet.
