# Pi

Ankiel Code can use your existing Pi coding agent installation while keeping Pi's models, auth,
extensions, skills, context files, and native session history.

## Set Up Pi

1. Install [Pi](https://pi.dev) on the machine running the Ankiel Code server. Pi requires Node.js
   22.19 or newer; its platform installers can install Node if needed. Ankiel Code supports Pi
   0.84.3 or newer.
2. Run `pi` in a terminal, then `/login` to connect your model provider or configure its API key.
3. Open Ankiel Code Settings, enable Pi, and refresh the provider.

For an npm installation, use:

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

If `pi` is not on the server's `PATH`, set Pi's binary path to the executable. Provider environment
variables and launch arguments are also available for installations that need a custom agent
directory, endpoint, or model configuration. `--provider` must be paired with `--model`. Ankiel Code
rejects launch arguments that change Pi's execution mode or select a session because Ankiel owns those
parts of the process lifecycle.

On a remote or headless server, connect to that machine over SSH and run `pi`, then `/login`.
Open the authorization URL on your own computer. If the callback cannot reach the server,
paste the final redirect URL or authorization code back into Pi when prompted. You can also
set your model provider's API-key environment variable in the Pi instance's settings; mark
secret values as sensitive.

To run models from a model server on your own network, such as vLLM or llama-swap, see
[Local models](./local-models.md).

Update installer-managed Pi with `pi update`. If another package manager owns the installation,
update it through that manager instead. For example, a Nix profile installation uses
`nix profile upgrade pi`.

## What Carries Over

Ankiel Code discovers the models reported by Pi and exposes their supported thinking levels. The
thinking picker marks the discovered active model's configured level as its default without
overriding it. Other models keep their Pi defaults when no level is selected. A model that lists
`serviceTiers` (for example `[{ "id": "priority", "name": "Fast" }]`) in its Pi definition gets
a speed picker with Standard plus those tiers. A chosen tier is sent as the request's
`service_tier`; Standard sends none and leaves the endpoint's default. Threads
use Pi's native session files for resume, rollback, and forks within the same Pi instance. Forks
preserve the native conversation through the selected turn in the destination workspace.
Switching providers uses portable conversation context. Extension
dialogs appear in the Ankiel Code composer, and the thread details context window follows Pi's own usage
reporting while a response streams and after it settles.

Pi skills appear in the composer's `$` menu. This includes user skills and project skills that Pi
loads for the current workspace; selecting one uses Pi's native skill expansion.

Pi loads its normal user extensions, and project extensions once the project is trusted.

## Project Trust

Some projects bring their own Pi configuration: `.pi/settings.json`, `.pi/mcp.json`, extensions,
skills, prompts, themes, a `SYSTEM.md`, or `.agents/skills`. Pi loads these only from a project
you trust, because project extensions run code on your machine.

The first time you send a message in such a project, the thread asks whether to trust it before
your message reaches Pi. Choose **Trust folder** to load the project's Pi resources, or
**Don't trust** to run without them. Your message runs either way, and Ankiel Code remembers the
answer for every thread and worktree in that project. Stopping the turn while the question is open
decides nothing. Sending another message instead runs both messages without the project's Pi
resources this time and remembers nothing, so the next message asks again.

A subagent asks too, when another agent hands Pi a task in such a project. The question shows in
the subagent's thread and in the thread that started it, and the task waits until you answer in
either place. When several subagents ask about the same project at once, choosing
**Trust folder** or **Don't trust** in one answers all of them. Agents cannot answer the question
for you.

Other work that no one typed, such as scheduled tasks, workflow steps, and messages from agents or
scripts to a main thread, never asks. It uses the remembered answer, or runs without the project's
Pi resources and shows a notice until someone answers. A folder Pi already trusts, for example one
you trusted with `/trust` in a terminal, is not asked about.

To change your answer, open **Settings → Providers**, choose the project at the top, select the Pi
provider, and use **Forget** under **This project**. The next message asks again. Adding
`--approve` or `--no-approve` to Pi's launch arguments decides for every project and turns the
question off.
Blocking `select`, `confirm`, `input`, and `editor` dialogs work in Ankiel Code. Notifications appear in
the work log. Extensions can publish status text near the composer. Terminal titles and generic
widgets do not have an Ankiel Code equivalent.

## Permission Modes

Ankiel Code applies the composer permission mode through Pi's blocking tool hook:

- **Supervised** asks before commands, file changes, and extension tools. Read-only tools and
  shell commands that only read, such as `cat` or `git diff`, continue.
- **Auto-accept edits** allows Pi's edit and write tools, but asks before commands and extension
  tools.
- **Auto** allows edits to files inside the project. Ankiel Code reviews every other call against
  your message for the turn. It tries the model you chose in Settings or a connected local
  model. If the local reviewer is unsure or unavailable, Auto tries GPT-6.1 Terra through
  Codex. For harder calls, GPT Sol can inspect relevant files in read-only mode if available.
  Allowed calls run, declined calls tell Pi to try something else, and unresolved requests
  come to you.
- **Full access** allows tools without Ankiel Code approval prompts.

In **Auto**, choose **Allow for task and workers** to share an exact command for the current
task. When **Always allow this session** appears, a single command such as `npm test` also
covers later runs of the same subcommand with other arguments.

Changing the mode restarts the Pi provider session and resumes the same native conversation. The
policy covers Pi tool calls; it is not an operating-system sandbox, and code that a trusted Pi
extension runs outside a tool call remains governed by Pi's own extension trust model.

Ankiel Code's `delegate_task` tool creates durable child threads in the shared subagent UI. If the user
installs Pi's example `subagent` extension, Ankiel Code also shows its task progress and results in that
UI. Pi runs those children without a session, so they cannot be opened or resumed as Ankiel Code
threads.

## Troubleshooting

- If Pi is unavailable, confirm that the configured binary runs on the server machine, then refresh
  the provider in Settings.
- If no models appear, open Pi directly and confirm its authentication and model configuration.
- If discovery cannot complete, Ankiel Code keeps Pi available with the `Pi default` model. Start a
  thread to let the interactive Pi session handle any startup prompt.
- If Pi skips a project's settings, extensions, skills, prompts, or MCP servers, the project has not
  been trusted. Send a message in one of its threads and choose **Trust folder**, or forget an
  earlier **Don't trust** answer in Settings first (see [Project Trust](#project-trust)). A folder
  that is not added to Ankiel Code as a project shows a notice instead; add it as a project, or set
  `--approve` in Pi's launch arguments.
- If Pi fails to start right after you trust a project, a project extension or MCP server may be
  asking for something Pi cannot show here. Run Pi in that folder in a terminal to see it, or
  forget the answer in Settings.
- To see context usage on desktop, turn on **Context window** in **Settings → Appearance →
  Thread details**. It appears once Pi reports usage for the thread. Some model providers only
  report usage when a response completes, so it can wait for the first reply.
