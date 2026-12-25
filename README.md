# traceroot-opencode-plugin

[![npm version](https://img.shields.io/npm/v/%40traceroot-ai%2Fopencode-plugin)](https://www.npmjs.com/package/@traceroot-ai/opencode-plugin)

Observability plugin for [OpenCode](https://opencode.ai) that sends per-turn traces to [traceroot](https://traceroot.ai).

Each OpenCode turn becomes a trace in traceroot showing the model calls, tool calls, token usage and outcome, all grouped by session:

```
OpenCode Turn          AGENT  prompt, final answer, outcome
├── claude-haiku-4-5   LLM    one span per model call: model, token usage, text
│   └── read           TOOL   one span per tool call: input, output, error
└── claude-haiku-4-5   LLM
```

A model call's input is what it received that the call before it did not: the prompt, the results of the tools the call before it ran, and any message you sent in between.

Token usage is taken from each model call once. OpenCode reports it once the call and its tools are done. For a call cut off before that, because the model was still answering, because you stopped the turn during a command in OpenCode 1, or because OpenCode closed while a command ran, traceroot estimates it from the captured text, usually far too low. Cost is not sent; traceroot prices the usage from its own model catalog. Usage OpenCode spends outside model calls of a turn, such as generating a session title, is not captured, so traceroot's totals can be slightly below OpenCode's own session total.

A failed tool call is marked as an error. The turn itself is marked by how OpenCode ended it: a turn that recovered from a tool error and succeeded is not an error. A model call or tool call still running when the turn ended, for example because OpenCode stopped, is marked as an error that says it did not finish. OpenCode 1 reports a command you stop as completed, with the output "User aborted the command", so that tool call shows as finished without an error.

Not captured yet: subagent sessions as children of their parent turn (each shows as its own session), reasoning text, images, attached files (except text files attached with `opencode run --file` in OpenCode 2, which OpenCode puts into the prompt), shell-mode commands (except in OpenCode 2 when you send a prompt after one: OpenCode puts the command and its output at the start of that prompt), the git repository and commit, and a user id.

---

## Installation

Install [@traceroot-ai/opencode-plugin](https://www.npmjs.com/package/@traceroot-ai/opencode-plugin) from npm with OpenCode's plugin command:

```bash
# OpenCode 2
opencode plugin add @traceroot-ai/opencode-plugin
# OpenCode 1
opencode plugin @traceroot-ai/opencode-plugin --global
```

Or add it to your `opencode.json` yourself. The list is called `plugins` in OpenCode 2 and `plugin` in OpenCode 1:

```json
{
  "plugins": ["@traceroot-ai/opencode-plugin"]
}
```

If your organization manages OpenCode with a `plugin.use` policy, the policy must allow `@traceroot-ai/opencode-plugin`.

Supported versions:

- **OpenCode 2:** tested with 2.5.0, and more briefly with 2.5.1.
- **OpenCode 1.17 or later:** tested with 1.19.6, and more briefly with 1.17.11 and 1.18.34. Older versions can lose turns, because they exit without waiting for plugins.

Both on Linux x64 and macOS arm64, in the terminal UI, `opencode run` and the background service or server, and OpenCode 1 also as `opencode acp`, the mode editors use. The desktop app and Windows are not tested.

To check that the plugin is installed:

- OpenCode 2: `opencode plugin list --builtin` lists it as `traceroot`. Right after a restart the list can be empty; run the command again after a few seconds.
- OpenCode 1: run `TRACEROOT_OPENCODE_DEBUG=true opencode run --print-logs "hello"` and look for a line with `plugin set up for`. OpenCode does not always log why a plugin could not be installed.

To uninstall, remove the plugin with the same name you installed it with:

```bash
opencode plugin remove @traceroot-ai/opencode-plugin
# or, if you installed a tag or version:
opencode plugin remove @traceroot-ai/opencode-plugin@next
```

OpenCode 1 has no command for this: delete the entry from the `plugin` list in your `opencode.json`.

---

## Configuration

Tracing is opt-in. Set the following environment variables (or add them to your shell profile):

| Variable             | Required | Description                                                                                            |
| -------------------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `TRACE_TO_TRACEROOT` | Yes      | Set to `true` to turn tracing on.                                                                      |
| `TRACEROOT_API_KEY`  | Yes      | Your traceroot API key. Find it at [app.traceroot.ai](https://app.traceroot.ai) → Settings → API Keys. |
| `TRACEROOT_HOST_URL` | No       | traceroot base URL. Defaults to the hosted service. Set this only when self-hosting.                   |

Example (add to `~/.zshrc` or `~/.bashrc`):

```bash
export TRACE_TO_TRACEROOT=true
export TRACEROOT_API_KEY="tr-..."
# Optional: only needed for self-hosted deployments
# export TRACEROOT_HOST_URL="https://your-traceroot.example.com"
```

OpenCode reads the environment when it starts. OpenCode 2 runs plugins inside a background service that keeps running between commands, so restart it after changing these variables:

```bash
opencode service restart
```

With OpenCode 1, quit OpenCode and start it again.

If nothing shows up in traceroot, check that `TRACE_TO_TRACEROOT=true` and an API key are set in the environment OpenCode started with, then restart OpenCode (OpenCode 2: `opencode service restart`). If they are, look at the plugin's log lines (see [Sending and retries](#sending-and-retries)): a wrong key, for example, drops every turn.

<details>
<summary>Optional settings</summary>

| Plugin option    | Environment variable                                              | Default                    | Notes                                                                                         |
| ---------------- | ----------------------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------- |
| `enabled`        | `TRACE_TO_TRACEROOT`                                              | off                        | Turn tracing on (an API key must also be set). The option can only turn it off.               |
| (not allowed)    | `TRACEROOT_OPENCODE_API_KEY`, then `TRACEROOT_API_KEY`            | none                       | API key.                                                                                      |
| (not allowed)    | `TRACEROOT_OPENCODE_HOST_URL`, then `TRACEROOT_HOST_URL`          | `https://app.traceroot.ai` | traceroot base URL.                                                                           |
| `captureContent` | `TRACEROOT_OPENCODE_CAPTURE_CONTENT`, `TRACEROOT_CAPTURE_CONTENT` | on                         | Capture prompts, outputs, tool input and output, and error messages. See [Privacy](#privacy). |
| `maxChars`       | `TRACEROOT_OPENCODE_MAX_CHARS`                                    | `20000`                    | Maximum characters per captured field.                                                        |
| `environment`    | `TRACEROOT_ENVIRONMENT`                                           | none                       | Environment label on each trace.                                                              |
| `debug`          | `TRACEROOT_OPENCODE_DEBUG`                                        | off                        | Debug logging.                                                                                |

Plugin options go in the plugin's entry in `opencode.json`:

```json
{
  "plugins": [
    { "package": "@traceroot-ai/opencode-plugin", "options": { "captureContent": false } }
  ]
}
```

In OpenCode 1:

```json
{
  "plugin": [["@traceroot-ai/opencode-plugin", { "captureContent": false }]]
}
```

`TRACEROOT_ENABLED`, `TRACEROOT_OTLP_ENDPOINT` and `TRACEROOT_CAPTURE_TOOL_IO`, which some other traceroot integrations read, are not used here. To leave out tool input and output, turn content off.

</details>

How settings apply:

- **The API key and host come only from the environment.** Plugin options in an `opencode.json` cannot set them, so a repository you open cannot send your key elsewhere. If `apiKey` or `hostUrl` appears in the options, it is ignored with a warning.
- **Each directory has its own settings.** The strictest value wins: a `false` in the environment or in the options turns tracing or content off, and the smallest character limit applies. For these two switches, any value other than `true`, `1`, `yes` or `on` counts as `false`, an empty value too.
- **A project can replace your global options.** If a project's `opencode.json` lists the plugin, your global entry for it does not apply there. To keep tracing or content off everywhere, use the environment: a repository cannot override it.
- **Changed options apply from the next turn** in OpenCode 2, and after a restart in OpenCode 1. A running turn keeps its settings, and messages you send or queue meanwhile are part of it. To apply a change at once, interrupt the turn first. A restart during a turn is different: the part that OpenCode resumes afterwards has the new settings, so it is sent if you turned tracing or content on.
- **A session that moves to another directory** gets the stricter settings of the two for that turn. The complete turn is sent only if the plugin runs in both, in the same version, with tracing on.

To turn tracing off:

- **Everywhere:** set `TRACE_TO_TRACEROOT=false` and restart OpenCode (OpenCode 2: `opencode service restart`). A repository cannot turn it back on.
- **Without a restart (OpenCode 2):** set `"enabled": false` in the plugin's options. It applies from the next turn.
- **For good:** uninstall the plugin (see [Installation](#installation)).

---

## Sending and retries

- A turn is sent in the background when it ends. Tracing never changes the result of a turn.
- Network errors, timeouts, HTTP 408, 429 and 5xx are retried, normally up to 3 attempts. Nothing is written to disk.
- A turn is lost when every attempt fails, traceroot rejects it (for example HTTP 401 for a wrong key), more than 20 turns or 32 MiB are waiting, or OpenCode exits before it is sent. The plugin's log lines say so, at most once a minute per reason, but OpenCode does not show them by default. They contain `[traceroot]` and never contain your key or captured content. With `TRACEROOT_OPENCODE_DEBUG=true`, every delivered turn gets a line too. To see them:
  - OpenCode 2: the background service does not show them. Run `opencode service stop && opencode serve --service --print-logs` and work in another terminal; stop it with Ctrl-C. If the command ends at once, an open OpenCode window has started the service again: close it first. For a single turn, use `opencode run --standalone --print-logs "hello"`.
  - OpenCode 1: for a single turn, use `opencode run --print-logs "hello"`. The terminal UI writes them to OpenCode's log in `~/.local/share/opencode/log/`.
- The plugin does not follow redirects. If a warning says traceroot answered with one, set the host (`TRACEROOT_OPENCODE_HOST_URL` or `TRACEROOT_HOST_URL`) to your traceroot API address, for example its `https://` form.
- When OpenCode exits or reloads its plugins, it waits for unsent turns for up to 2 seconds (OpenCode 1: for each open project). During a reload in OpenCode 2, new prompts and tool calls in that directory wait with it. Afterwards, sending goes on in the background.
- If that happens during a turn, the turn shows as interrupted until it ends. The complete turn is not sent if OpenCode exited, or if the plugin was away for more than a second or came back as another version. Detectors check only the first version of a turn that traceroot receives.
- OpenCode 1 does not let plugins finish when a signal, such as Ctrl-C or `kill`, ends `opencode run`, `opencode serve` or `opencode web`. A turn that is running or still being sent is lost then. Quitting the terminal UI normally is fine: it waits up to 5 seconds, unless you press Ctrl-C again.
- OpenCode 2's background service resumes a turn that its exit interrupted when it starts again. The resumed part is usually a trace of its own in the same session. The earlier prompt is not repeated in it, and its metadata says `resumed_after_restart`, unless OpenCode resumed turns in several projects at once.

## Privacy

Only what appears in your traces is sent to your traceroot host. If your tools handle secrets, their input and output are part of the trace, unless you turn content off with `TRACEROOT_CAPTURE_CONTENT=false` or `"captureContent": false`:

|                                                                               | Content on                      | Content off |
| ----------------------------------------------------------------------------- | ------------------------------- | ----------- |
| Session id, turn and step structure, timestamps                               | yes                             | yes         |
| Model id, provider (in the model call's metadata), token usage per model call | yes                             | yes         |
| Tool names, success or failure                                                | yes                             | yes         |
| Turn outcome: succeeded, failed, interrupted and why                          | yes                             | yes         |
| Error type and HTTP status                                                    | yes                             | yes         |
| Prompts, model text, tool input and output                                    | yes, cut to the character limit | no          |
| Error messages (they can quote files or prompts)                              | yes, cut to the character limit | no          |

## License

Apache License 2.0. See [LICENSE](LICENSE).
