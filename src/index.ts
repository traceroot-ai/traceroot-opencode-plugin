import type { Cleanup, HostContext } from "./host.js";
import { Capture, CaptureState } from "./registry.js";

// One capture per process, shared by every plugin instance OpenCode sets up,
// even when the module itself is loaded more than once.
const KEY = Symbol.for("traceroot.opencode.capture");
const STATE = Symbol.for("traceroot.opencode.state");
type Global = typeof globalThis & { [KEY]?: Capture; [STATE]?: CaptureState };

function capture(): Capture {
  const g = globalThis as Global;
  let current = g[KEY];
  if (!current) {
    // A new Capture after a plugin reload continues from the state the last one saw.
    g[STATE] ??= new CaptureState();
    const created: Capture = new Capture(process.env, undefined, undefined, undefined, () => {
      if (g[KEY] === created) g[KEY] = undefined;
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
