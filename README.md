# TraceRoot plugin for OpenCode

Sends your OpenCode sessions to [TraceRoot](https://traceroot.ai) as traces, so you can inspect each turn, its model calls and its tool calls in TraceRoot's trace and session views.

Each OpenCode turn (one execution) becomes one trace:

```
OpenCode Turn          AGENT  prompt, final answer, outcome
├── claude-haiku-4-5   LLM    one span per model call: model, token usage, text
│   └── read           TOOL   one span per tool call: input, output, error
└── claude-haiku-4-5   LLM
```

Traces from the same OpenCode session are grouped under one TraceRoot session.

## Supported versions

| | Supported |
|---|---|
| OpenCode | 2.5.0 (plugin API v2), the CLI and its background service |
| OS | Linux x64 |

Other OpenCode versions, OpenCode v1 plugins, the desktop app, macOS and Windows have not been tested and are not supported yet.

## Install

1. Install the plugin with OpenCode's plugin command:

   ```sh
   opencode plugin add @traceroot-ai/opencode-plugin
   ```

   While only a prerelease is published, install the exact version or the `next` tag instead, for example `@traceroot-ai/opencode-plugin@next`.

2. Set your TraceRoot API key and turn tracing on in the environment OpenCode runs in:

   ```sh
   export TRACEROOT_API_KEY=<your project API key>
   export TRACE_TO_TRACEROOT=true
   # Self-hosted TraceRoot only:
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
| Capture prompts, outputs, tool input and output, error messages | `TRACEROOT_OPENCODE_CAPTURE_CONTENT` | `captureContent` | on |
| Maximum characters per captured field | `TRACEROOT_OPENCODE_MAX_CHARS` | `maxChars` | 20000 |
| Environment label | `TRACEROOT_ENVIRONMENT` | `environment` | none |
| Debug logging | `TRACEROOT_OPENCODE_DEBUG` | `debug` | off |

Plugin options go in the plugin's entry in `opencode.json`:

```json
{
  "plugins": [
    { "package": "@traceroot-ai/opencode-plugin", "options": { "captureContent": false } }
  ]
}
```

Settings apply per directory: one OpenCode service can serve several projects, and each project's `opencode.json` can set its own options. The strictest value wins: a `false` for tracing or content capture in the environment or in that project's options turns it off for that project, and the smallest character limit applies. Tracing needs `true` from the environment or the options, and an API key.

A project's `opencode.json` that lists the plugin replaces the plugin's entry in your global `opencode.json`, options included, so your global plugin options do not apply in that project. To keep tracing or content capture off everywhere, set it in the environment (`TRACE_TO_TRACEROOT=false` or `TRACEROOT_OPENCODE_CAPTURE_CONTENT=false`), which a repository cannot override.

When you change the options, the running service applies them from the next turn. A turn already running keeps the settings it started with, and messages you send or queue while it runs are part of it. To apply a change at once, interrupt the turn first.

A session moved to another directory follows that directory's settings. A turn during which it moves gets the stricter of the two directories' settings, and is not captured if the plugin is not running in both directories by the time the turn ends.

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

Token usage is taken from each model call once. Cost is not sent; TraceRoot prices the usage from its own model catalog. Usage OpenCode spends outside model calls of a turn, such as generating a session title, is not captured, so TraceRoot's totals can be slightly below OpenCode's own session total.

A failed tool call is marked as an error. The turn itself is marked by how OpenCode ended it: a turn that recovered from a tool error and succeeded is not an error. A model call or tool call still running when the turn ended, for example because OpenCode stopped, is marked as an error that says it did not finish.

Not captured yet: subagent sessions as children of their parent turn (each shows as its own session), reasoning text, images and attachments, and shell-mode commands.

## Delivery

- A turn is sent when it ends, in one request (split only for very large turns).
- A turn counts as delivered only when TraceRoot accepts it. Network errors, timeouts, HTTP 408, 429 and 5xx are retried up to 3 attempts in total.
- Nothing is written to disk. A turn is not delivered, and a warning is logged, when:
  - all attempts fail, or TraceRoot rejects it (for example HTTP 401 for a wrong key);
  - more than 20 turns (or 32 MiB) are waiting to be sent, in which case the oldest waiting turn is dropped;
  - it is still unsent when OpenCode shuts down: shutdown waits at most 2 seconds for sends, then cancels them;
  - OpenCode crashes or is killed.
- When OpenCode reloads the plugin during a turn (for example because its options changed), the turn so far is sent as interrupted, and the complete turn replaces it when it ends. If the plugin is away for more than a second while the turn runs (for example while another version installs), the complete turn is not sent.
- Tracing does not change what OpenCode does, and turns are sent in the background. Only the plugin's cleanup waits for sends, for at most 2 seconds: at shutdown, OpenCode finishes up to 2 seconds later; while OpenCode reloads the plugin, new prompts and tool calls in that directory can wait up to 2 seconds per reload (saving the options twice reloads twice).

## Turn tracing off

Any of these stops tracing:

- Set `TRACE_TO_TRACEROOT=false` and run `opencode service restart`. A repository cannot turn tracing back on.
- Set `"enabled": false` in the plugin's options in your global `opencode.json`. The running service applies it from the next turn: a turn already running is still sent, as it stands if OpenCode reloads the plugin or shuts down while it runs, and complete when it ends (unless it moves to a directory where tracing is off). It does not apply in a project whose own `opencode.json` lists the plugin (see [Settings](#settings)).
- Uninstall the plugin.

## Uninstall

Remove the plugin with the same name you installed it with:

```sh
opencode plugin remove @traceroot-ai/opencode-plugin
# or, if you installed a tag or version:
opencode plugin remove @traceroot-ai/opencode-plugin@next
```

The plugin keeps no local files.

## Troubleshooting

- **Nothing shows up in TraceRoot.** Check that `TRACE_TO_TRACEROOT=true` and an API key are set in the environment the OpenCode service started with, then run `opencode service restart`.
- **See the plugin's log lines.** Set `TRACEROOT_OPENCODE_DEBUG=true` and run one turn with a private server, which prints plugin output to the terminal: `opencode run --standalone --print-logs "hello"`. Lines start with `[traceroot]` and never contain your key or captured content.
- **Is the plugin installed?** `opencode plugin list --builtin` lists it as `traceroot`.
- **A warning says TraceRoot answered with a redirect.** The plugin does not follow redirects. Set the host (`TRACEROOT_OPENCODE_HOST_URL` or `TRACEROOT_HOST_URL`) to your TraceRoot API address, for example its `https://` form.

## Development

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## License

Apache-2.0
