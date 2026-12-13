import type { Cleanup, HostContext } from "./host.js";
import { Capture } from "./registry.js";
import { PLUGIN_VERSION } from "./version.js";

// One capture per process and plugin version, shared by every plugin instance OpenCode sets up,
// even when the module itself is loaded more than once. It lives as long as the process, so a
// reload loses neither a running turn nor one that is still being sent.
const KEY = Symbol.for(`traceroot.opencode.${PLUGIN_VERSION}`);
const shared = globalThis as typeof globalThis & { [KEY]?: Capture };

const plugin = {
  id: "traceroot",
  setup: (context: HostContext): Cleanup => (shared[KEY] ??= new Capture(process.env)).register(context),
};

export default plugin;
