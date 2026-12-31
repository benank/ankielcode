# Permission modes

Permission modes control when an agent needs your approval to act. Choose a mode in the message
composer. Your choice applies to that thread and becomes the default for new threads in the same
environment. A new thread names its mode under the composer. In a thread
on your default mode, open the model picker, select the model name, then select the current permission mode
in the top-right corner. You can also press
`mod+shift+a`. A thread on another mode shows the mode next to the model.

New threads start in **Auto** until you choose a different mode. You can also change the
environment default in **Settings → Threads → New threads → Permissions**. Existing threads
and drafts keep their own mode.

| Mode                  | Behavior                                                                     |
| --------------------- | ---------------------------------------------------------------------------- |
| **Supervised**        | Requests approval for commands and file changes.                             |
| **Auto-accept edits** | Approves file edits automatically; other actions can still require approval. |
| **Auto**              | Uses automatic review to approve routine actions and ask about others.       |
| **Full access**       | Allows commands and edits without approval prompts.                          |

Approve or reject requests in the conversation to let the agent continue. Permission modes do
not prevent the agent from asking questions about the task. Subagent approval requests appear in
the parent conversation with the subagent's name, so you can respond without switching threads.

## Approve a request for the task

When **Allow for task and workers** appears, choose it to let other workers repeat the same
request during this task. They must use the same provider instance and workspace. In OpenCode, a folder read
approval covers ordinary files and subfolders under the folder named in the approval. In a Git repository, the approval offers the repository root even when the first file is in a subfolder. Other requests
still need an exact match. Choose **Approve** to allow just one call.

For OpenCode folder reads in **Auto**, **Always approve** remembers the folder for future
tasks in this project. To remove access, open the project’s settings, find **Approved folders**,
and choose **Revoke approval**. Revoking the saved approval affects future requests. Separate task approvals last until that task ends. Sensitive files and paths outside the folder still need approval.

## Approve a command for the project

Choose **Always approve** on a shell approval to run it and remember the exact
command. The approval applies to future requests for that command in the same project, including
requests from other providers. Commands with different arguments require their own approval.

Use **Approved commands** in desktop project settings, or select the project under **Settings →
Threads** on mobile, to revoke an approval. The option appears when the provider supplies the full
command and supports approving it once.

## Provider differences

Providers enforce permissions differently. Some read-only actions can proceed in **Supervised**.
**Auto** uses native automatic review on Codex, Claude, Cursor, Grok, Antigravity, and fx.
On Pi, OpenCode and Muse Code, Ankiel Code checks eligible commands against your goal. It can
recognize routine read-only commands directly. For script commands, Auto can include workspace
source files in the review. Your selected reviewer or local model can make the first decision.
If needed, Auto tries GPT-6.1 Terra, then GPT Sol with high reasoning for read-only inspection
through your connected Codex account. A denial stops the call. Incomplete requests and decisions
that remain uncertain come to you. On Grok and Antigravity, actions their review
does not approve come to you for approval. On fx, prompts it still sends also come to you.

Antigravity offers **Auto** only when your Antigravity sign-in provides its Auto mode; some accounts,
including some personal Google accounts, do not. Without it, an Antigravity thread already set to
**Auto** runs in **Supervised**.

Muse Code offers **Supervised**, **Auto**, and **Full access**. Threads set to **Auto-accept edits**
run in **Supervised**.

Ankiel Code offers no **Auto-accept edits** for fx, and **Full access** only with fx 0.0.14 or later. An fx
thread set to a mode its fx lacks runs in **Supervised**.

Grok offers no **Auto-accept edits**. A Grok thread already set to it runs in **Supervised**. Grok
file-change approvals offer **Allow all edits this session**. Its command approvals have no
session-wide choice, because Grok would remember that command for the whole project.

ACP Registry agents run their own tools in their own mode; Ankiel Code answers their approval requests
by the permission mode. See [ACP Registry permissions](./providers-acp.md#permissions-and-terminals).

In **Full access**, commands that Codex's dangerous-command check would ask about run without
asking. Codex still asks before network access its managed network settings don't allow, unless
you already allowed commands for the session.

Claude can still ask in **Full access** when its settings disable bypass permissions or require
approval for an action. Dangerous-removal safety checks in bypass mode reject the command with
the original warning. Claude can use a safe rewrite when the warning supplies one; otherwise it
continues without the removal and tells you what it skipped.
While a Claude approval is pending, type a text reply to decline that request and give feedback
directly to the agent that asked, including a subagent. Other pending requests stay unanswered.

Antigravity can still send native approval requests in **Full access**. It only offers remembered
approvals for actions that support them.

Kiro offers only **Supervised** and **Full access**. In **Supervised** Kiro also asks you to
review a turn's file changes. See [Kiro permissions](./providers-kiro.md#permission-modes).

See the [provider guides](./install.md#providers) for setup and provider-specific limits.
