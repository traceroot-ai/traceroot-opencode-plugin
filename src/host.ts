// The parts of the OpenCode v2 plugin context this plugin uses. `host-check.ts`
// proves at type-check time that the real `@opencode/plugin` context satisfies them.

import type { SUBSCRIBED_TYPES } from './turns.js';

/** The OpenCode event types the plugin subscribes to; host-check.ts proves each one exists. */
export type SubscribedType = (typeof SUBSCRIBED_TYPES)[number];

export type HostLocation = {
  readonly directory: string;
  readonly workspaceID?: string;
};

export type HostEvent = {
  readonly id: string;
  readonly created: number;
  readonly type: string;
  readonly durable?: { readonly aggregateID: string; readonly seq: number };
  readonly location?: HostLocation;
  readonly data: unknown;
};

export type HostContext = {
  readonly app: { readonly version: string };
  readonly location: HostLocation;
  readonly options: Readonly<Record<string, unknown>>;
  /** OpenCode 1: the instance's turns have ended when it is cleaned up, and another one may already run in its directory. */
  readonly endsTurns?: boolean;
  readonly event: {
    subscribe(options: {
      types: ReadonlyArray<SubscribedType>;
      signal: AbortSignal;
    }): AsyncIterable<unknown>;
  };
};

export type Cleanup = () => Promise<void>;
