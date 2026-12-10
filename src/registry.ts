import { type Destination, type Env, ignoredRoutingOptions, readDestination, resolveSettings, type Settings, strictest } from "./config.js";
import { Sender } from "./export.js";
import type { Cleanup, HostContext, HostEvent, HostLocation } from "./host.js";
import { traceIdFor } from "./ids.js";
import { Logger } from "./log.js";
import { buildSpans } from "./spans.js";
import { SUBSCRIBED_TYPES, type Turn, TurnAssembler } from "./turns.js";

/** Total time cleanup may take, from its start, including the final sends. */
export const SHUTDOWN_BUDGET_MS = 2_000;

/**
 * After OpenCode ends a directory's event stream, the plugin subscribes again at once; if the
 * stream ended less than RESUBSCRIBE_WINDOW_MS before, it waits RESUBSCRIBE_DELAY_MS first.
 */
export const RESUBSCRIBE_DELAY_MS = 250;
const RESUBSCRIBE_WINDOW_MS = 1_000;

const MAX_SEEN_EVENTS = 4_096;
const MAX_SESSIONS = 4_096;

type Instance = { context: HostContext; key: string };
/**
 * A running turn's settings, merged (strictest wins) from each directory it has run in where
 * the plugin was running, and the directories it ran in where the plugin was not running yet.
 */
type TurnSettings = { settings?: Settings; settled: Set<string>; pending: Set<string> };
type Place = { key: string; instances: Set<Instance>; subscriber?: Instance; stop?: AbortController; endedAt?: number };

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
  /** The settings of each running execution, by session id (see Capture.noteDirectory). */
  readonly snapshots = new Map<string, TurnSettings>();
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
  private flushed?: Promise<void>;

  constructor(
    private readonly env: Env,
    readonly log: Logger = new Logger(),
    private readonly sender: Sender = new Sender(log),
    private readonly now: () => number = Date.now,
    /**
     * Called when the last instance's cleanup starts, with the promise of its final sends.
     * The capture is retired then: a plugin set up from that moment on needs a new one.
     */
    private readonly onRetired: (flushed: Promise<void>) => void = () => {},
    private readonly state: CaptureState = new CaptureState(),
  ) {
    this.destination = readDestination(env);
  }

  register(context: HostContext): Cleanup {
    const key = locationKey(context.location);
    const instance: Instance = { context, key };
    const place = this.places.get(key) ?? { key, instances: new Set<Instance>() };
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

  /** Whether the last instance's cleanup has started; the plugin entry then starts a new capture. */
  get retired(): boolean {
    return this.flushed !== undefined;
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
      let reason = "closed";
      try {
        for await (const event of instance.context.event.subscribe({ types: SUBSCRIBED_TYPES, signal: stop.signal })) {
          this.handle(event as HostEvent);
        }
      } catch (error) {
        reason = error instanceof Error ? error.name : "unknown";
      }
      if (stop.signal.aborted || place.stop !== stop) return;
      // OpenCode ended the stream on its own, for example with a stream error, while this
      // directory still captures. Events are not replayed, so subscribe again at once, but
      // pause when it ended moments ago too, so a stream that keeps failing cannot spin.
      this.log.warn("subscribe", `event subscription ended (${reason}); subscribing again`);
      const now = this.now();
      const repeated = place.endedAt !== undefined && now - place.endedAt < RESUBSCRIBE_WINDOW_MS;
      place.endedAt = now;
      place.subscriber = undefined;
      place.stop = undefined;
      const timer = setTimeout(() => {
        if (!this.retired && this.places.get(place.key) === place) this.refresh(place.key);
      }, repeated ? RESUBSCRIBE_DELAY_MS : 0);
      (timer as { unref?: () => void }).unref?.();
    })();
  }

  private unsubscribe(place: Place): void {
    place.stop?.abort();
    place.subscriber = undefined;
    place.stop = undefined;
    // Another live instance of the same directory takes over.
    if (place.instances.size > 0) {
      const settings = this.settingsFor(place.key);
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
      // A session runs in the directory its latest located event names: session.moved names the
      // new one in its data, session.created names it there too, and other events carry it on
      // the envelope. An inbox item can be enqueued from another session's run, with that run's
      // directory on the envelope, so it only places a session not seen before.
      const location = event.type === "session.moved"
        ? data?.location
        : event.location ?? (event.type === "session.created" ? data?.location : undefined);
      const ownRun = typeof sessionID === "string" && location?.directory !== undefined && event.type !== "session.inbox.enqueued";
      if (typeof sessionID === "string" && location?.directory) {
        const known = sessions.has(sessionID);
        if (!known || ownRun) {
          if (!known && sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string);
          // Re-inserted, so the sessions seen most recently are forgotten last.
          sessions.delete(sessionID);
          sessions.set(sessionID, locationKey(location));
        }
      }
      const turn = this.state.turns.handle(event);
      if (typeof sessionID === "string") {
        if (event.type === "session.execution.started") snapshots.delete(sessionID);
        else if (ownRun && location && this.state.turns.isOpen(sessionID)) this.noteDirectory(sessionID, locationKey(location));
      }
      if (turn) this.export(turn);
    } catch (error) {
      this.log.warn("handle", `could not handle an OpenCode event (${error instanceof Error ? error.name : "unknown"})`);
    }
  }

  /**
   * Records a directory a running turn runs in, as named by an event from the session's own run
   * (execution.started names none, and an enqueued inbox item can name another run's directory).
   * Each directory's settings are read once, as soon as the plugin runs there (OpenCode can set
   * the plugin up in a session's new directory after the move), and the turn gets the strictest
   * of them. A settings change within one directory therefore applies from the next turn.
   */
  private noteDirectory(sessionID: string, key: string): void {
    const { snapshots } = this.state;
    let entry = snapshots.get(sessionID);
    if (entry?.settled.has(key)) return;
    if (!entry) {
      if (snapshots.size >= MAX_SESSIONS) snapshots.delete(snapshots.keys().next().value as string);
      entry = { settled: new Set(), pending: new Set() };
      snapshots.set(sessionID, entry);
    }
    this.settle(entry, key);
  }

  private settle(entry: TurnSettings, key: string): void {
    const settings = this.settingsFor(key);
    if (!settings) {
      entry.pending.add(key);
      return;
    }
    entry.pending.delete(key);
    entry.settled.add(key);
    entry.settings = entry.settings ? strictest(entry.settings, settings) : settings;
  }

  /**
   * The settings a finished turn is captured with, or undefined when it is not captured: a turn
   * that ran in a directory where the plugin still does not run is not captured at all.
   */
  private settingsOf(turn: Turn): Settings | undefined {
    const entry = this.state.snapshots.get(turn.sessionID);
    if (entry) {
      for (const key of [...entry.pending]) this.settle(entry, key);
      if (entry.pending.size > 0) return undefined;
      if (entry.settings) return entry.settings;
    }
    const key = this.state.sessions.get(turn.sessionID);
    return key ? this.settingsFor(key) : undefined;
  }

  private export(turn: Turn): void {
    const key = this.state.sessions.get(turn.sessionID);
    const settings = this.settingsOf(turn);
    if (turn.terminal?.kind !== "interrupted" || !turn.terminal.synthesized) this.state.snapshots.delete(turn.sessionID);
    if (!settings) {
      this.log.debug(`turn in session ${turn.sessionID} not captured: the plugin does not run in its directory`);
      return;
    }
    if (!settings.enabled || !this.destination) {
      this.log.debug(`turn in session ${turn.sessionID} not captured: tracing is off for its directory`);
      return;
    }
    const place = key ? this.places.get(key) : undefined;
    const hostVersion = place?.subscriber?.context.app.version ?? [...(place?.instances ?? [])][0]?.context.app.version ?? "unknown";
    const spans = buildSpans(turn, { settings, hostVersion });
    this.sender.enqueue(this.destination, traceIdFor(turn.sessionID, turn.key), spans);
  }

  /** Last instance gone: retire, then send open executions as they stand and what is queued, within the budget. */
  private finish(started: number): Promise<void> {
    if (!this.flushed) {
      // flush() queues the open executions before its first await, so they are queued
      // before a capture that replaces this one can see any further events.
      this.flushed = this.flush(started);
      this.onRetired(this.flushed);
    }
    return this.flushed;
  }

  private async flush(started: number): Promise<void> {
    for (const place of this.places.values()) this.unsubscribe(place);
    for (const turn of this.state.turns.openTurnsEndedAt(this.now())) this.export(turn);
    this.log.debug(`shutdown started: ${this.sender.pending} trace(s) to send within ${SHUTDOWN_BUDGET_MS} ms`);
    await this.sender.shutdown(started + SHUTDOWN_BUDGET_MS);
    this.log.debug(`shutdown finished after ${this.now() - started} ms; ${this.sender.pending} trace(s) not delivered`);
  }
}
