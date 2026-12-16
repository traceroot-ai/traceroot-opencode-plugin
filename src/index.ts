import type { Cleanup, HostContext } from "./host.js";
import { Capture } from "./registry.js";
import { PLUGIN_VERSION } from "./version.js";

// One capture per process and plugin version, shared by every plugin instance OpenCode sets up,
// even when the module itself is loaded more than once. It lives as long as the process, so a
// reload loses neither a running turn nor one that is still being sent.
const KEY = Symbol.for(`traceroot.opencode.${PLUGIN_VERSION}`);
/** The version that this process loaded first. */
const FIRST = Symbol.for("traceroot.opencode");
const shared = globalThis as typeof globalThis & { [KEY]?: Capture; [FIRST]?: string };

function sharedCapture(): Capture {
  if (shared[KEY]) return shared[KEY];
  const capture = new Capture(process.env);
  // After an update, a turn that is already running is one that the version before this one traced.
  if ((shared[FIRST] ??= PLUGIN_VERSION) !== PLUGIN_VERSION) capture.endStartup();
  return (shared[KEY] = capture);
}

const plugin = {
  id: "traceroot",
  setup: (context: HostContext): Cleanup => sharedCapture().register(context),
};

export default plugin;
