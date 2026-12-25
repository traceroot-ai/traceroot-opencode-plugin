// Type-check only (excluded from the build): the real plugin contexts of OpenCode 2 and 1 must
// satisfy the narrow contexts this plugin is written against.
import type { Plugin } from '@opencode/plugin';
import type { PluginModule } from '@opencode-ai/plugin';
import type { HostContext } from './host.js';
import plugin from './index.js';

export const contextFits = (context: Plugin.Context): HostContext => context;
export const pluginFits: Plugin.Plugin = plugin;
/** OpenCode 1 calls `server` of the same export. */
export const v1PluginFits: PluginModule = plugin;
