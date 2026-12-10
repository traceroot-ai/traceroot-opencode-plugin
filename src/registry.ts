import { type Destination, type Env, ignoredRoutingOptions, readDestination, resolveSettings, type Settings } from "./config.js";
import { Sender } from "./export.js";
import type { Cleanup, HostContext, HostEvent, HostLocation } from "./host.js";
import { traceIdFor } from "./ids.js";
import { Logger } from "./log.js";
import { buildSpans } from "./spans.js";
import { SUBSCRIBED_TYPES, type Turn, TurnAssembler } from "./turns.js";

/** Total time cleanup may take, from its start, including the final sends. */
export const SHUTDOWN_BUDGET_MS = 2_000;

const MAX_SEEN_EVENTS = 4_096;
const MAX_SESSIONS = 4_096;

type Instance = { context: HostContext; key: string };
type Place = { instances: Set<Instance>; subscriber?: Instance; stop?: AbortController };

export const locationKey = (location: HostLocation): string => `${location.directory}\u0000${location.workspaceID ?? ""}`;

/** A Set that forgets its oldest entries past `max`. */
class BoundedSet {
  private readonly items = new Set<string>();
  constructor(private readonly max: number) {}
  /** Adds `item`; false when it was already present. */
  add(item: string): boolean {
    if (this.items.has(item)) return false;
    this.items.add(item);
    if (this.items.size > this.max) this.items.delete(this.items.values().next().value as string);
    return true;
  }
}

/**
 * What the process has learned from host events. It outlives a Capture, so an
 * execution that is running when OpenCode reloads the plugin is still captured
 * whole by the next one.
 */
export class CaptureState {
  /** The directory of each session, by session id. */
  readonly sessions = new Map<string, string>();
  /** Settings taken when an execution started, by session id. */
  readonly snapshots = new Map<string, Settings>();
  readonly seen = new BoundedSet(MAX_SEEN_EVENTS);
  readonly turns = new TurnAssembler();
}

/**
 * One capture per OpenCode process. OpenCode may set the plugin up several
 * times in one process, and one background service serves many directories,
 * each with its own plugin options. Every plugin instance registers here with
 * its directory; each directory gets one event subscription, events are handled
 * once each, and every session is captured with its own directory's settings.
 */
export class Capture {
  private readonly places = new Map<string, Place>();
  private readonly destination: Destination | undefined;
  private live = 0;
  private finished = false;

  constructor(
    private readonly env: Env,
    readonly log: Logger = new Logger(),
    private readonly sender: Sender = new Sender(log),
    private readonly now: () => number = Date.now,
    /** Called once the last instance has been cleaned up and the final flush is done. */
    private readonly onFinished: () => void = () => {},
    private readonly state: CaptureState = new CaptureState(),
  ) {
    this.destination = readDestination(env);
  }

  register(context: HostContext): Cleanup {
    const key = locationKey(context.location);
    const instance: Instance = { context, key };
    const place = this.places.get(key) ?? { instances: new Set<Instance>() };
    this.places.set(key, place);
    place.instances.add(instance);
    this.live += 1;
    const ignored = ignoredRoutingOptions(context.options ?? {});
    if (ignored.length > 0) {
      this.log.warn("routing-options", `ignored plugin option(s) ${ignored.join(", ")}: the TraceRoot key and host are read only from the environment`);
    }
    this.refresh(key);
    this.log.debug(`plugin set up for ${context.location.directory} (${place.instances.size} live here, ${this.live} in this process)`);
    let cleaned = false;
    return async () => {
      if (cleaned) return;
      cleaned = true;
      await this.unregister(instance);
    };
  }

  private async unregister(instance: Instance): Promise<void> {
    const started = this.now();
    const place = this.places.get(instance.key);
    if (place) {
      place.instances.delete(instance);
      if (place.subscriber === instance) this.unsubscribe(place);
      if (place.instances.size === 0) this.places.delete(instance.key);
      else this.refresh(instance.key);
    }
    this.live -= 1;
    if (this.live === 0) await this.finish(started);
  }

  /** The settings for a directory, from the options of its live instances. */
  settingsFor(key: string): Settings | undefined {
    const place = this.places.get(key);
    if (!place || place.instances.size === 0) return undefined;
    const options = [...place.instances].map((i) => i.context.options ?? {});
    return resolveSettings(this.env, options, this.destination !== undefined);
  }

  /** Subscribes a directory when it captures, and unsubscribes it when it no longer does. */
  private refresh(key: string): void {
    const place = this.places.get(key);
    if (!place) return;
    const settings = this.settingsFor(key);
    this.log.debugEnabled ||= settings?.debug ?? false;
    if (settings?.enabled && !place.subscriber) this.subscribe(place);
    else if (!settings?.enabled && place.subscriber) this.unsubscribe(place);
  }

  private subscribe(place: Place): void {
    const instance = place.instances.values().next().value as Instance | undefined;
    if (!instance) return;
    const stop = new AbortController();
    place.subscriber = instance;
    place.stop = stop;
    void (async () => {
      try {
        for await (const event of instance.context.event.subscribe({ types: SUBSCRIBED_TYPES, signal: stop.signal })) {
          this.handle(event as HostEvent);
        }
      } catch (error) {
        if (!stop.signal.aborted) this.log.warn("subscribe", `event subscription ended (${error instanceof Error ? error.name : "unknown"})`);
      }
    })();
  }

  private unsubscribe(place: Place): void {
    place.stop?.abort();
    place.subscriber = undefined;
    place.stop = undefined;
    // Another live instance of the same directory takes over.
    if (place.instances.size > 0) {
      const settings = this.settingsFor(locationKeyOf(place));
      if (settings?.enabled) this.subscribe(place);
    }
  }

  /** Handles one host event. Never throws: tracing must not disturb the host. */
  handle(event: HostEvent): void {
    try {
      const { sessions, snapshots } = this.state;
      if (!event || typeof event.id !== "string" || !this.state.seen.add(event.id)) return;
      const data = event.data as { sessionID?: unknown; location?: HostLocation } | undefined;
      const sessionID = data?.sessionID;
      // session.created names the session's directory in its data; other events may carry it on the envelope.
      const location = event.location ?? (event.type === "session.created" ? data?.location : undefined);
      if (typeof sessionID === "string" && location?.directory && !sessions.has(sessionID)) {
        if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string);
        sessions.set(sessionID, locationKey(location));
      }
      const turn = this.state.turns.handle(event);
      if (event.type === "session.execution.started" && typeof sessionID === "string") {
        const key = sessions.get(sessionID);
        const settings = key ? this.settingsFor(key) : undefined;
        snapshots.delete(sessionID);
        if (settings) {
          if (snapshots.size >= MAX_SESSIONS) snapshots.delete(snapshots.keys().next().value as string);
          snapshots.set(sessionID, settings);
        }
      }
      if (turn) this.export(turn);
    } catch (error) {
      this.log.warn("handle", `could not handle an OpenCode event (${error instanceof Error ? error.name : "unknown"})`);
    }
  }

  private export(turn: Turn): void {
    const key = this.state.sessions.get(turn.sessionID);
    const settings = this.state.snapshots.get(turn.sessionID) ?? (key ? this.settingsFor(key) : undefined);
    if (turn.terminal?.kind !== "interrupted" || !turn.terminal.synthesized) this.state.snapshots.delete(turn.sessionID);
    if (!settings || !key) {
      this.log.debug(`turn in session ${turn.sessionID} not captured: its directory is unknown`);
      return;
    }
    if (!settings.enabled || !this.destination) {
      this.log.debug(`turn in session ${turn.sessionID} not captured: tracing is off for its directory`);
      return;
    }
    const place = this.places.get(key);
    const hostVersion = place?.subscriber?.context.app.version ?? [...(place?.instances ?? [])][0]?.context.app.version ?? "unknown";
    const spans = buildSpans(turn, { settings, hostVersion });
    this.sender.enqueue(this.destination, traceIdFor(turn.sessionID, turn.key), spans);
  }

  /** Last instance gone: send open executions as they stand and what is queued, within the budget, and stop. */
  private async finish(started: number): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    for (const place of this.places.values()) this.unsubscribe(place);
    for (const turn of this.state.turns.openTurnsEndedAt(this.now())) this.export(turn);
    this.log.debug(`shutdown started: ${this.sender.pending} trace(s) to send within ${SHUTDOWN_BUDGET_MS} ms`);
    await this.sender.shutdown(started + SHUTDOWN_BUDGET_MS);
    this.log.debug(`shutdown finished after ${this.now() - started} ms; ${this.sender.pending} trace(s) not delivered`);
    this.onFinished();
  }
}

function locationKeyOf(place: Place): string {
  const instance = place.instances.values().next().value as Instance | undefined;
  return instance?.key ?? "";
}
