// Type-check only (excluded from the build): the real OpenCode plugin context must
// satisfy the narrow context this plugin is written against.
import type { Plugin } from "@opencode/plugin";
import type { HostContext } from "./host.js";
import plugin from "./index.js";

export const contextFits = (context: Plugin.Context): HostContext => context;
export const pluginFits: Plugin.Plugin = plugin;
