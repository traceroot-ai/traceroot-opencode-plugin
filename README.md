# traceroot-opencode-plugin

[![npm version](https://img.shields.io/npm/v/%40traceroot-ai%2Fopencode-plugin)](https://www.npmjs.com/package/@traceroot-ai/opencode-plugin)

[npm package](https://www.npmjs.com/package/@traceroot-ai/opencode-plugin)

traceroot plugin for [OpenCode](https://opencode.ai) that sends per-turn traces to [traceroot](https://traceroot.ai).

Each OpenCode session is traced with turns, LLM calls, tool executions, token usage, and each turn's outcome.

---

## Installation

Install [@traceroot-ai/opencode-plugin](https://www.npmjs.com/package/@traceroot-ai/opencode-plugin) from npm:

```bash
opencode plugin add @traceroot-ai/opencode-plugin
```

Or, add it to the `plugins` list in your `opencode.json`:

```json
{
  "plugins": ["@traceroot-ai/opencode-plugin"]
}
```

### OpenCode 1

OpenCode 1 installs plugins with a different command:

```bash
opencode plugin @traceroot-ai/opencode-plugin --global
```

In its `opencode.json`, the list is called `plugin`:

```json
{
  "plugin": ["@traceroot-ai/opencode-plugin"]
}
```

---

## Configuration

Tracing is opt-in. Set the following environment variables before starting OpenCode:

| Variable                    | Required | Description                                                                                                |
| --------------------------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `TRACEROOT_ENABLED`         | Yes      | Set to `true` to enable tracing.                                                                           |
| `TRACEROOT_API_KEY`         | Yes      | Your traceroot API key. Find it at [app.traceroot.ai](https://app.traceroot.ai) under Settings > API Keys. |
| `TRACEROOT_HOST_URL`        | No       | traceroot base URL. Defaults to the hosted service. Set this only when self-hosting.                       |
| `TRACEROOT_CAPTURE_CONTENT` | No       | Set to `false` to leave out prompts, model text, tool input and output, and error messages. On by default. |

With content capture on, model calls include reasoning text when OpenCode provides it. These calls use JSON output with `reasoning` and, when present, `content` for the answer. The turn output stays plain answer text.

Example (add to `~/.zshrc`, `~/.bashrc`, or your shell profile):

```bash
export TRACEROOT_ENABLED=true
export TRACEROOT_API_KEY="tr-..."
# Optional: only needed for self-hosted deployments
# export TRACEROOT_HOST_URL="https://your-traceroot.example.com"
```

Restart OpenCode, or open a new terminal session, after setting the variables. OpenCode 2 keeps a background service running between commands, so also run `opencode service restart`.

---

## License

Apache-2.0
