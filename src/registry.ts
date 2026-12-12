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

/**
 * A reload subscribes again within milliseconds. After a longer silence, the ends of running turns
 * may have been missed, for example because the plugin was removed and added back.
 */
const MAX_SILENCE_MS = 1_000;

const MAX_SEEN_EVENTS = 4_096;
const MAX_SESSIONS = 4_096;
const MAX_LATE_TURNS = 64;

type Instance = { context: HostContext; key: string };
type TurnSettings = NonNullable<Turn["directories"]>;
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
  readonly seen = new BoundedSet(MAX_SEEN_EVENTS);
  readonly turns = new TurnAssembler();
  /** Turns that ended while a capture was sending its last requests; the next capture sends them. */
  readonly late: Turn[] = [];
  /** Open event subscriptions (each one delivers every directory's events), and when the last one closed. */
  listening = 0;
  silentSince?: number;
  /** The OpenCode version, from the last plugin instance set up. */
  hostVersion?: string;
  /** The capture created last: a retired capture hands the turns it completes to it. */
  latest?: Capture;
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
    state.latest = this;
  }

  register(context: HostContext): Cleanup {
    const key = locationKey(context.location);
    const instance: Instance = { context, key };
    const place = this.places.get(key) ?? { key, instances: new Set<Instance>() };
    this.places.set(key, place);
    place.instances.add(instance);
    this.live += 1;
    this.state.hostVersion = context.app.version;
    const ignored = ignoredRoutingOptions(context.options ?? {});
    if (ignored.length > 0) {
      this.log.warn("routing-options", `ignored plugin option(s) ${ignored.join(", ")}: the TraceRoot key and host are read only from the environment`);
    }
    this.refresh(key);
    this.log.debug(`plugin set up for ${context.location.directory} (${place.instances.size} live here, ${this.live} in this process)`);
    this.sendLate();
    let cleaned = false;
    return async () => {
      if (cleaned) return;
      cleaned = true;
      await this.unregister(instance);
    };
  }

  private async unregister(instance: Instance): Promise<void> {
    const started = this.now();
    this.live -= 1;
    const place = this.places.get(instance.key);
    if (place) {
      place.instances.delete(instance);
      // The last instance keeps its subscription until its final sends are done (see flush).
      if (this.live > 0) {
        if (place.subscriber === instance) this.unsubscribe(place);
        if (place.instances.size === 0) this.places.delete(instance.key);
        else this.refresh(instance.key); // another live instance here takes over the subscription
      }
    }
    if (this.live === 0) await this.finish(started);
  }

  /** The settings for a directory, from the options of its live instances. */
  settingsFor(key: string): Settings | undefined {
    const place = this.places.get(key);
    if (!place || place.instances.size === 0) return undefined;
    const options = [...place.instances].map((i) => i.context.options ?? {});
    return resolveSettings(this.env, options, this.destination !== undefined);
  }

  /**
   * Subscribes a directory when it captures, and unsubscribes it when it no longer does. A turn
   * that started there with tracing on is captured to its end, so the directory keeps its
   * subscription until that turn ends even when tracing is turned off for it meanwhile.
   */
  private refresh(key: string): void {
    const place = this.places.get(key);
    if (!place) return;
    const settings = this.settingsFor(key);
    this.log.debugEnabled ||= settings?.debug ?? false;
    this.forgetUnheardTurns();
    const listen = settings?.enabled === true
      || this.state.turns.openTurns().some((turn) => turn.directories?.settings?.enabled && turn.directories.settled.has(key));
    if (listen && !place.subscriber) this.subscribe(place);
    else if (!listen && place.subscriber) this.unsubscribe(place);
  }

  /**
   * Forgets the running turns after a silence. Otherwise a turn whose end was missed would take the
   * events of the session's next one. A version already sent stays as it is, marked interrupted.
   */
  private forgetUnheardTurns(): void {
    const { listening, silentSince, turns } = this.state;
    if (listening > 0 || silentSince === undefined || this.now() - silentSince <= MAX_SILENCE_MS) return;
    turns.forgetOpenTurns();
  }

  private subscribe(place: Place): void {
    const instance = place.instances.values().next().value as Instance | undefined;
    if (!instance) return;
    const stop = new AbortController();
    place.subscriber = instance;
    place.stop = stop;
    this.state.listening += 1;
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
      this.subscriptionClosed(place);
      const timer = setTimeout(() => {
        // Not when the place is gone, and not while the capture is closing (no live instance there).
        if (this.places.get(place.key) === place) this.refresh(place.key);
      }, repeated ? RESUBSCRIBE_DELAY_MS : 0);
      (timer as { unref?: () => void }).unref?.();
    })();
  }

  private unsubscribe(place: Place): void {
    if (!place.stop) return;
    place.stop.abort();
    this.subscriptionClosed(place);
  }

  private subscriptionClosed(place: Place): void {
    place.subscriber = undefined;
    place.stop = undefined;
    this.state.listening -= 1;
    if (this.state.listening === 0) this.state.silentSince = this.now();
  }

  /** Handles one host event. Never throws: tracing must not disturb the host. */
  handle(event: HostEvent): void {
    try {
      const { sessions } = this.state;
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
      if (typeof sessionID === "string" && location?.directory && (ownRun || !sessions.has(sessionID))) {
        // Re-inserted, so the sessions seen most recently are forgotten last.
        sessions.delete(sessionID);
        if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string);
        sessions.set(sessionID, locationKey(location));
      }
      const turn = this.state.turns.handle(event);
      const open = typeof sessionID === "string" ? this.state.turns.openTurn(sessionID) : undefined;
      if (ownRun && location && open) this.noteDirectory(open, locationKey(location));
      if (!turn) return;
      if (!this.flushed) {
        this.complete(turn);
        return;
      }
      // A capture sending its last requests hands the turn to a newer capture, whose sends start
      // after these, so the turn's complete version follows its interim one. Without a newer
      // capture that runs in the turn's directories yet (OpenCode sets the plugin up again only
      // after this cleanup returns), the next capture set up there sends it.
      const latest = this.state.latest;
      if (latest && !latest.flushed && latest.settingsOf(turn)) {
        latest.complete(turn);
      } else {
        if (this.state.late.length >= MAX_LATE_TURNS) this.state.late.shift();
        this.state.late.push(turn);
        this.log.debug(`turn in session ${turn.sessionID} ended during shutdown; it is sent once the plugin is set up again in its directory`);
      }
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
  private noteDirectory(turn: Turn, key: string): void {
    turn.directories ??= { settled: new Set(), pending: new Set() };
    if (!turn.directories.settled.has(key)) this.settle(turn.directories, key);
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
    const entry = turn.directories;
    if (entry) {
      for (const key of [...entry.pending]) this.settle(entry, key);
      if (entry.pending.size > 0) return undefined;
      if (entry.settings) return entry.settings;
    }
    const key = this.state.sessions.get(turn.sessionID);
    return key ? this.settingsFor(key) : undefined;
  }

  /** Sends the turns that ended while the previous capture was closing (see handle). */
  private sendLate(): void {
    for (const turn of this.state.late.splice(0)) {
      // One that ran in a directory where the plugin is not set up again yet waits for it.
      if (this.settingsOf(turn)) this.complete(turn);
      else this.state.late.push(turn);
    }
  }

  /** Sends a turn that ended, and unsubscribes a directory that only listened for it (see refresh). */
  private complete(turn: Turn): void {
    this.export(turn);
    for (const key of turn.directories?.settled ?? []) this.refresh(key);
  }

  private export(turn: Turn): void {
    const settings = this.settingsOf(turn);
    if (!settings) {
      this.log.debug(`turn in session ${turn.sessionID} not captured: the plugin does not run in its directory`);
      return;
    }
    if (!settings.enabled || !this.destination) {
      this.log.debug(`turn in session ${turn.sessionID} not captured: tracing is off for its directory`);
      return;
    }
    const spans = buildSpans(turn, { settings, hostVersion: this.state.hostVersion ?? "unknown" });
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
    this.forgetUnheardTurns();
    for (const turn of this.state.turns.openTurnsEndedAt(this.now())) this.export(turn);
    this.log.debug(`shutdown started: ${this.sender.pending} trace(s) to send within ${SHUTDOWN_BUDGET_MS} ms`);
    await this.sender.shutdown(started + SHUTDOWN_BUDGET_MS);
    // OpenCode keeps publishing while this cleanup runs and sets the plugin up again only after
    // it returns, so the subscription stayed open until now (see handle).
    for (const place of this.places.values()) this.unsubscribe(place);
    this.places.clear();
    this.log.debug(`shutdown finished after ${this.now() - started} ms; ${this.sender.pending} trace(s) not delivered`);
  }
}
