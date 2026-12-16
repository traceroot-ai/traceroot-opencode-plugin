# traceroot plugin for OpenCode

Sends your OpenCode sessions to [traceroot](https://traceroot.ai) as traces, so you can inspect each turn, its model calls and its tool calls in traceroot's trace and session views.

Each OpenCode turn (one execution) becomes one trace:

```
OpenCode Turn          AGENT  prompt, final answer, outcome
├── claude-haiku-4-5   LLM    one span per model call: model, token usage, text
│   └── read           TOOL   one span per tool call: input, output, error
└── claude-haiku-4-5   LLM
```

Traces from the same OpenCode session are grouped under one traceroot session.

## Supported versions

| | Status |
|---|---|
| OpenCode 2.5.0 (plugin API v2), CLI and background service, on Linux x64 | supported |
| The same on macOS arm64 | tested with a stand-in model, not yet with a live provider |
| Other OpenCode versions, v1 plugins, the desktop app, Windows | not tested |

## Install

> **Not on npm yet.** The command in step 1 works once the first version is published.

1. Install the plugin with OpenCode's plugin command:

   ```sh
   opencode plugin add @traceroot-ai/opencode-plugin
   ```

2. Set your traceroot API key and turn tracing on in the environment OpenCode runs in:

   ```sh
   export TRACEROOT_API_KEY=<your project API key>
   export TRACE_TO_TRACEROOT=true
   # Self-hosted traceroot only:
   export TRACEROOT_HOST_URL=https://traceroot.example.com
   ```

3. OpenCode runs plugins inside a background service that keeps running between commands. It reads the environment when it starts, so restart it after changing these variables:

   ```sh
   opencode service restart
   ```

If your organization manages OpenCode with a `plugin.use` policy, the policy must allow `@traceroot-ai/opencode-plugin`.

## Settings

The API key and host are read **only from the environment**. Plugin options in an `opencode.json` cannot set them, so a repository you open cannot send your key elsewhere. If they appear in options, they are ignored with a warning.

| Setting | Environment variable | Plugin option | Default |
|---|---|---|---|
| Tracing on | `TRACE_TO_TRACEROOT` | `enabled` | off |
| API key | `TRACEROOT_OPENCODE_API_KEY`, then `TRACEROOT_API_KEY` | (not allowed) | none |
| Host | `TRACEROOT_OPENCODE_HOST_URL`, then `TRACEROOT_HOST_URL` | (not allowed) | `https://app.traceroot.ai` |
| Capture prompts, outputs, tool input and output, error messages | `TRACEROOT_OPENCODE_CAPTURE_CONTENT`, `TRACEROOT_CAPTURE_CONTENT` | `captureContent` | on |
| Maximum characters per captured field | `TRACEROOT_OPENCODE_MAX_CHARS` | `maxChars` | 20000 |
| Environment label | `TRACEROOT_ENVIRONMENT` | `environment` | none |
| Debug logging | `TRACEROOT_OPENCODE_DEBUG` | `debug` | off |

`TRACEROOT_ENABLED`, `TRACEROOT_OTLP_ENDPOINT` and `TRACEROOT_CAPTURE_TOOL_IO`, which some other traceroot integrations read, are not used here. To leave out tool input and output, turn content off.

Plugin options go in the plugin's entry in `opencode.json`:

```json
{
  "plugins": [
    { "package": "@traceroot-ai/opencode-plugin", "options": { "captureContent": false } }
  ]
}
```

- **Each directory has its own settings.** The strictest value wins: a `false` in the environment or in the options turns tracing or content off, and the smallest character limit applies. For these two switches, any value other than `true`, `1`, `yes` or `on` counts as `false`.
- **A project can replace your global options.** If a project's `opencode.json` lists the plugin, your global entry for it does not apply there. To keep tracing or content off everywhere, use the environment: a repository cannot override it.
- **Changed options apply from the next turn.** A running turn keeps its settings, and messages you send or queue meanwhile are part of it. To apply a change at once, interrupt the turn first. A restart during a turn is different: the part that OpenCode resumes afterwards has the new settings, so it is sent if you turned tracing or content on.
- **A session that moves to another directory** gets the stricter settings of the two for that turn. The complete turn is sent only if the plugin runs in both, in the same version, with tracing on.

## What is captured

| | Content capture on | Content capture off |
|---|---|---|
| Session id, turn and step structure, timestamps | yes | yes |
| Model id, provider (in the model call's metadata), token usage per model call | yes | yes |
| Tool names, success or failure | yes | yes |
| Turn outcome: succeeded, failed, interrupted and why | yes | yes |
| Error type and HTTP status | yes | yes |
| Prompts, model text, tool input and output | yes, cut to the character limit | no |
| Error messages (they can quote files or prompts) | yes, cut to the character limit | no |

Token usage is taken from each model call once. OpenCode reports it once the call and its tools are done. For a call cut off before that, because the model was still answering or because OpenCode closed while a command ran, traceroot estimates it from the captured text, usually far too low. Cost is not sent; traceroot prices the usage from its own model catalog. Usage OpenCode spends outside model calls of a turn, such as generating a session title, is not captured, so traceroot's totals can be slightly below OpenCode's own session total.

A failed tool call is marked as an error. The turn itself is marked by how OpenCode ended it: a turn that recovered from a tool error and succeeded is not an error. A model call or tool call still running when the turn ended, for example because OpenCode stopped, is marked as an error that says it did not finish.

Not captured yet: subagent sessions as children of their parent turn (each shows as its own session), reasoning text, images and attachments, shell-mode commands, the git repository and commit, and a user id.

## Delivery

- A turn is sent in the background when it ends. Tracing never changes the result of a turn.
- Network errors, timeouts, HTTP 408, 429 and 5xx are retried, normally up to 3 attempts. Nothing is written to disk.
- A turn is lost when every attempt fails, traceroot rejects it (for example HTTP 401 for a wrong key), more than 20 turns or 32 MiB are waiting, or OpenCode exits before it is sent. The plugin's log lines say so, at most once a minute per reason, but OpenCode's background service does not show them (see [Troubleshooting](#troubleshooting)).
- When OpenCode exits or reloads its plugins, it waits for unsent turns for up to 2 seconds. During a reload, new prompts and tool calls in that directory wait with it; afterwards, sending goes on in the background.
- If that happens during a turn, the turn shows as interrupted until it ends. The complete turn is not sent if OpenCode exited, or if the plugin was away for more than a second or came back as another version. Detectors check only the first version of a turn that traceroot receives.
- OpenCode's background service resumes a turn that its exit interrupted when it starts again. The resumed part is usually a trace of its own in the same session. The earlier prompt is not repeated in it, and its metadata says `resumed_after_restart`, unless OpenCode resumed turns in several projects at once.

## Turn tracing off

- **Everywhere:** set `TRACE_TO_TRACEROOT=false` and run `opencode service restart`. A repository cannot turn it back on.
- **Without a restart:** set `"enabled": false` in the plugin's options. It applies from the next turn (see [Settings](#settings)).
- **For good:** uninstall the plugin.

## Uninstall

Remove the plugin with the same name you installed it with:

```sh
opencode plugin remove @traceroot-ai/opencode-plugin
# or, if you installed a tag or version:
opencode plugin remove @traceroot-ai/opencode-plugin@next
```

## Troubleshooting

- **Nothing shows up in traceroot.** Check that `TRACE_TO_TRACEROOT=true` and an API key are set in the environment the OpenCode service started with, then run `opencode service restart`. If they are, look at the plugin's log lines: a wrong key, for example, drops every turn.
- **See the plugin's log lines.** The background service does not show them. Run `opencode service stop && opencode serve --service --print-logs` and work in another terminal; stop it with Ctrl-C. If the command ends at once, an open OpenCode window has started the service again: close it first. For a single turn, use `opencode run --standalone --print-logs "hello"`. With `TRACEROOT_OPENCODE_DEBUG=true`, every delivered turn gets a line too. Lines start with `[traceroot]` and never contain your key or captured content.
- **Is the plugin installed?** `opencode plugin list --builtin` lists it as `traceroot`. Right after a restart the list can be empty; run the command again after a few seconds.
- **A warning says traceroot answered with a redirect.** The plugin does not follow redirects. Set the host (`TRACEROOT_OPENCODE_HOST_URL` or `TRACEROOT_HOST_URL`) to your traceroot API address, for example its `https://` form.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## License

Apache-2.0
