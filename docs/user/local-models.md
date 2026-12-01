# Local Models

Ankiel Code can run models from a model server on your own network, such as vLLM, llama.cpp, or
[llama-swap](https://github.com/mostlygeek/llama-swap) in front of them. The server needs an
OpenAI-compatible API that lists its models. [Pi](./providers-pi.md) is the coding agent that
drives the model: it runs on the machine with the Ankiel Code server and sends its requests to
your model server.

## Add a Model Server

1. Install Pi on the machine running the Ankiel Code server. See
   [Set Up Pi](./providers-pi.md#set-up-pi). You don't need to sign in to a model provider in Pi
   for this.
2. In Settings, add a provider and choose **Local model server**.
3. Enter the server's OpenAI-compatible base URL, ending in `/v1`, for example
   `http://192.168.1.20:8080/v1`. If the server requires an API key, enter it too; Ankiel Code
   sends it as a bearer token and stores it separately on the host.

The URL is resolved on the machine running the Ankiel Code server, not on the device in your hand.
`localhost` means that machine, and when you use Ankiel Code remotely from a phone or laptop, the
server machine must be able to reach the model server, even if your device can't.

Each model server is its own provider instance, so you can add several. An instance with a model
server offers only that server's models, never the models from your own Pi sign-ins. Add a separate
Pi instance for those.

## Using the Models

The server's models appear in the model selector under the instance's name, like any other model.
You can switch a thread to one, and agents can use them as sub-agents. In a project with its own Pi
configuration, your first message there, or the first subagent that works there, asks whether to
trust the project; see [Project Trust](./providers-pi.md#project-trust).

Thread titles, commit messages, and other background writing do not use these models. They keep
using your text generation model; see [Text generation](./text-generation.md).

If the server can't be reached, rejects the key, or returns something that isn't a model list, the
provider shows what went wrong in Settings. Fix the server or the URL, then refresh the provider.
A model added to the server later appears after a refresh.

## Models That Load on Demand

Servers like llama-swap start a model on its first request and stop it after an idle time you set
on the server. Loading a large model can take a few minutes. When the server reports it, the
model selector shows each model's state:

- **Loaded**: the server holds the model in memory and answers right away.
- **Loading**: the server is starting the model.
- **Not loaded**: the first message to this model waits while the server loads it. On a server
  that holds one model at a time, that message can also unload the model that was loaded.

While a thread waits for its model, it shows **Loading** and the model's name in place of the usual
starting message, and the reply begins once the model is ready. Servers that don't report load
state show no state in the selector.

## Model Settings

Ankiel Code assumes each model is text-only and doesn't reason, and uses the context window the
server reports. A model the server marks as accepting images also accepts images in Ankiel Code.

With llama-swap, you can describe a model more precisely in a `pi` block in that model's
`metadata`. Ankiel Code reads these keys and ignores any others: `reasoning`, `input`,
`contextWindow`, `maxTokens`, `compat`, and `thinkingLevelMap`. They have the meaning they have in
a Pi model definition.

```yaml
models:
  qwen3-coder:
    # ...the model's other settings...
    metadata:
      pi:
        reasoning: true
        input: ["text"]
        contextWindow: 131072
        maxTokens: 32768
```

Refresh the provider after you change the server's configuration.

## Permission Modes

A local model server's instance uses the same permission modes as any Pi instance; see
[Permission Modes](./providers-pi.md#permission-modes). There is no sandbox: in Full access, the
model's commands run on the server machine with your user's permissions.
