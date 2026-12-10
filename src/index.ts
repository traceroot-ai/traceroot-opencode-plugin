import { DEFAULT_LIMITS, fetchTransport, Sender } from "./export.js";
import type { Cleanup, HostContext } from "./host.js";
import { Logger } from "./log.js";
import { Capture, CaptureState } from "./registry.js";

// One capture per process, shared by every plugin instance OpenCode sets up,
// even when the module itself is loaded more than once.
const KEY = Symbol.for("traceroot.opencode.capture");
const STATE = Symbol.for("traceroot.opencode.state");
const FLUSH = Symbol.for("traceroot.opencode.flush");
type Global = typeof globalThis & { [KEY]?: Capture; [STATE]?: CaptureState; [FLUSH]?: Promise<void> };

function capture(): Capture {
  const g = globalThis as Global;
  let current = g[KEY];
  if (!current || current.retired) {
    // A new Capture continues from the state the last one saw (OpenCode reloads the plugin
    // when its options change), and sends only after the last one's final sends.
    g[STATE] ??= new CaptureState();
    const log = new Logger();
    const sender = new Sender(log, fetchTransport, DEFAULT_LIMITS, Date.now, g[FLUSH]);
    const created: Capture = new Capture(process.env, log, sender, Date.now, (flushed) => {
      if (g[KEY] === created) g[KEY] = undefined;
      g[FLUSH] = flushed;
    }, g[STATE]);
    g[KEY] = current = created;
  }
  return current;
}

const plugin = {
  id: "traceroot",
  setup: (context: HostContext): Cleanup => capture().register(context),
};

export default plugin;
