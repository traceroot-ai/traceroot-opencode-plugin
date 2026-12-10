import { DEFAULT_LIMITS, fetchTransport, Sender } from "./export.js";
import type { Cleanup, HostContext } from "./host.js";
import { Logger } from "./log.js";
import { Capture, CaptureState } from "./registry.js";

// One capture per process, shared by every plugin instance OpenCode sets up,
// even when the module itself is loaded more than once. The keys carry the shape
// version, so a later release loaded into the same process starts its own state.
const KEY = Symbol.for("traceroot.opencode.capture.v1");
const STATE = Symbol.for("traceroot.opencode.state.v1");
const FLUSH = Symbol.for("traceroot.opencode.flush.v1");
type Global = typeof globalThis & { [KEY]?: Capture; [STATE]?: CaptureState; [FLUSH]?: Promise<void> };

function capture(): Capture {
  const g = globalThis as Global;
  let current = g[KEY];
  if (!current) {
    // A new Capture continues from the state the last one saw (OpenCode reloads the plugin
    // when its options change), and sends only after the earlier ones' final sends.
    g[STATE] ??= new CaptureState();
    const log = new Logger();
    const sender = new Sender(log, fetchTransport, DEFAULT_LIMITS, Date.now, g[FLUSH]);
    const created: Capture = new Capture(process.env, log, sender, Date.now, (flushed) => {
      // Retired as its last cleanup starts: a setup from then on gets a new Capture. That one
      // sends after this cleanup's requests and after every earlier one's still in progress:
      // a cleanup with nothing to send returns at once.
      if (g[KEY] === created) g[KEY] = undefined;
      const earlier = g[FLUSH];
      g[FLUSH] = earlier ? Promise.all([earlier, flushed]).then(() => undefined, () => undefined) : flushed;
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
