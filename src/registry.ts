import {
  type Destination,
  type Env,
  ignoredRoutingOptions,
  readDestination,
  resolveSettings,
  type Settings,
  strictest,
} from './config.js';
import { Sender } from './export.js';
import type { Cleanup, HostContext, HostEvent, HostLocation } from './host.js';
import { traceIdFor } from './ids.js';
import { Logger } from './log.js';
import { buildSpans } from './spans.js';
import { SUBSCRIBED_TYPES, type Turn, TurnAssembler } from './turns.js';

/** How long the last cleanup may take. OpenCode waits for it, at exit and at a reload. */
const CLEANUP_MS = 1_900;

/** Pause before subscribing again after OpenCode ends a directory's event stream. */
export const RESUBSCRIBE_DELAY_MS = 250;

/**
 * A reload subscribes again within milliseconds. When nothing has listened for longer, the ends of
 * running turns may have been missed, for example because the plugin was removed and added back.
 * The running turns are not forgotten at once: the first event after the gap tells, by its durable
 * sequence, whether anything was missed while the plugin was away.
 */
const MAX_SILENCE_MS = 1_000;

/**
 * OpenCode resumes the turns its last exit interrupted when it starts, before it loads a directory's
 * plugins. A plugin loaded later than this was added to a running OpenCode instead.
 */
const STARTUP_S = 60;

const MAX_SEEN_EVENTS = 4_096;
const MAX_SESSIONS = 4_096;

type Instance = { context: HostContext; key: string };
type TurnSettings = NonNullable<Turn['directories']>;
type Place = {
  key: string;
  instances: Set<Instance>;
  subscriber?: Instance;
  stop?: AbortController;
};

export const locationKey = (location: HostLocation): string =>
  `${location.directory}\u0000${location.workspaceID ?? ''}`;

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
 * One capture per OpenCode process. OpenCode may set the plugin up several
 * times in one process, and one background service serves many directories,
 * each with its own plugin options. Every plugin instance registers here with
 * its directory; each directory gets one event subscription, events are handled
 * once each, and every session is captured with its own directory's settings.
 */
export class Capture {
  private readonly places = new Map<string, Place>();
  private readonly destination: Destination | undefined;
  /** The directory of each session, by session id. */
  private readonly sessions = new Map<string, string>();
  private readonly seen = new BoundedSet(MAX_SEEN_EVENTS);
  private readonly turns = new TurnAssembler();
  private live = 0;
  private app: HostContext['app'] = { version: 'unknown' };
  /** When the last subscription closed. */
  private silentSince?: number;
  /** The durable sequence of the last event handled per session, to tell a missed event from a kept turn. */
  private readonly lastSeq = new Map<string, number>();
  /**
   * Sessions whose running turn was open when a silence longer than MAX_SILENCE_MS began. Whether
   * the turn is kept or dropped is decided by the first event the session sends after the gap.
   */
  private readonly unheard = new Set<string>();
  /**
   * Directories the plugin has run in since OpenCode started. A running turn there whose start was
   * not seen is one that OpenCode resumed. Unset by endStartup().
   */
  private sinceStartup?: Set<string> = new Set();

  constructor(
    private readonly env: Env,
    readonly log: Logger = new Logger(),
    private readonly sender: Sender = new Sender(log),
    private readonly now: () => number = Date.now,
    /** Seconds since OpenCode started. */
    private readonly uptime: () => number = () => process.uptime(),
  ) {
    this.destination = readDestination(env);
  }

  /**
   * From now on a running turn whose start was not seen is not taken for a resumed one. Called once
   * any instance or subscription is gone: the start can then have been missed because tracing was
   * off or another version ran, and such a turn must stay unsent.
   */
  endStartup(): void {
    this.sinceStartup = undefined;
  }

  register(context: HostContext): Cleanup {
    const key = locationKey(context.location);
    const instance: Instance = { context, key };
    const place = this.places.get(key) ?? { key, instances: new Set<Instance>() };
    this.places.set(key, place);
    place.instances.add(instance);
    if (this.uptime() < STARTUP_S) this.sinceStartup?.add(key);
    this.live += 1;
    this.app = context.app;
    const ignored = ignoredRoutingOptions(context.options ?? {});
    if (ignored.length > 0) {
      this.log.warn(
        'routing-options',
        `ignored plugin option(s) ${ignored.join(', ')}: the traceroot key and host are read only from the environment`,
      );
    }
    // A running turn that moved here before the plugin ran here reads this directory's settings
    // now, so that a reload before the turn's next event cannot replace them.
    for (const turn of this.turns.openTurns())
      if (turn.directories?.pending.has(key)) this.settle(turn.directories, key);
    this.refresh(key);
    this.updateDebug();
    this.log.debug(
      `plugin set up for ${context.location.directory} (${place.instances.size} live here, ${this.live} in this process)`,
    );
    let cleaned = false;
    return async () => {
      if (cleaned) return;
      cleaned = true;
      await this.unregister(instance);
    };
  }

  /**
   * OpenCode may be about to exit or may be reloading the plugin; a cleanup cannot tell. So the last
   * one sends the running turns as they stand and gives the queue a moment. It listens until then,
   * because OpenCode goes on publishing. After a reload, what is left is still sent.
   */
  private async unregister(instance: Instance): Promise<void> {
    const started = performance.now();
    this.endStartup();
    this.live -= 1;
    const { endsTurns } = instance.context;
    if (endsTurns) this.release(instance);
    if (this.live === 0) {
      this.markUnheardTurns();
      for (const turn of this.turns.openTurnsEndedAt(this.now())) this.export(turn);
    }
    if (this.live === 0 || endsTurns)
      await this.sender.flush(CLEANUP_MS - (performance.now() - started));
    if (!endsTurns) this.release(instance);
    this.updateDebug();
  }

  private release(instance: Instance): void {
    const place = this.places.get(instance.key)!;
    place.instances.delete(instance);
    if (place.subscriber === instance) this.unsubscribe(place);
    if (place.instances.size === 0) this.places.delete(instance.key);
    else this.refresh(instance.key); // another live instance here takes over the subscription
  }

  /** Debug lines are written while any directory asks for them. */
  private updateDebug(): void {
    this.log.debugEnabled = [...this.places.keys()].some((key) => this.settingsFor(key)?.debug);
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
    this.markUnheardTurns();
    const listen =
      settings?.enabled === true ||
      this.turns.openTurns().some(
        (turn) =>
          turn.directories?.settings?.enabled &&
          turn.directories.settled.has(key) &&
          // An unheard turn alone does not keep listening when tracing is off here now: whether
          // it is still running is decided by its session's next event, not by subscribing.
          !this.unheard.has(turn.sessionID),
      );
    if (listen && !place.subscriber) this.subscribe(place);
    else if (!listen && place.subscriber) this.unsubscribe(place);
  }

  /**
   * Marks the running turns as unheard after a silence. They are not forgotten yet: a slow reload
   * (for example OpenCode installing a changed plugin version) misses no event, and such a turn is
   * kept and traced to its end. resolveUnheard() decides from the first event after the gap.
   * A version already sent stays as it is, marked interrupted.
   */
  private markUnheardTurns(): void {
    if (this.silentSince === undefined || this.now() - this.silentSince <= MAX_SILENCE_MS) return;
    this.silentSince = undefined;
    for (const turn of this.turns.openTurns()) this.unheard.add(turn.sessionID);
  }

  /**
   * Decides an unheard turn from the first event its session sends after the gap. When the event's
   * durable sequence continues the last one handled, nothing was missed and the turn is the same
   * one, so it is kept. Otherwise its end may have been missed, and it is dropped with one log
   * line, so that it never takes the events of the session's next turn.
   */
  private resolveUnheard(sessionID: string, event: HostEvent): void {
    if (!this.unheard.delete(sessionID)) return;
    const last = this.lastSeq.get(sessionID);
    const missed =
      event.type === 'session.execution.started' ||
      event.durable === undefined ||
      last === undefined ||
      event.durable.seq !== last + 1;
    if (!missed || !this.turns.openTurn(sessionID)) return;
    this.turns.forgetOpenTurn(sessionID);
    this.log.warn(
      'dropped-turn',
      `dropped the running turn in session ${sessionID}: nothing listened for over a second and its end may have been missed`,
    );
  }

  /** Records the durable sequence of a handled event, most recently handled last. */
  private noteSeq(sessionID: string, seq: number): void {
    this.lastSeq.delete(sessionID);
    if (this.lastSeq.size >= MAX_SESSIONS)
      this.lastSeq.delete(this.lastSeq.keys().next().value as string);
    this.lastSeq.set(sessionID, seq);
  }

  private subscribe(place: Place): void {
    const instance = place.instances.values().next().value as Instance | undefined;
    if (!instance) return;
    const stop = new AbortController();
    place.subscriber = instance;
    place.stop = stop;
    this.silentSince = undefined;
    void (async () => {
      let reason = 'closed';
      try {
        for await (const event of instance.context.event.subscribe({
          types: SUBSCRIBED_TYPES,
          signal: stop.signal,
        })) {
          this.handle(event as HostEvent);
        }
      } catch (error) {
        reason = error instanceof Error ? error.name : 'unknown';
      }
      if (stop.signal.aborted || place.stop !== stop) return;
      // OpenCode ended the stream on its own, for example with a stream error, while this directory
      // still captures. The pause keeps a stream that fails at once from spinning.
      this.log.warn('subscribe', `event subscription ended (${reason}); subscribing again`);
      this.subscriptionClosed(place);
      const timer = setTimeout(() => {
        if (this.places.get(place.key) === place) this.refresh(place.key);
      }, RESUBSCRIBE_DELAY_MS);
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
    this.endStartup();
    if (![...this.places.values()].some((p) => p.stop)) this.silentSince = this.now();
  }

  /** Handles one host event. Never throws: tracing must not disturb the host. */
  handle(event: HostEvent): void {
    try {
      const { sessions } = this;
      if (!event || typeof event.id !== 'string' || !this.seen.add(event.id)) return;
      const data = event.data as { sessionID?: unknown; location?: HostLocation } | undefined;
      const sessionID = data?.sessionID;
      // A session runs in the directory its latest located event names: session.moved names the
      // new one in its data, session.created names it there too, and other events carry it on
      // the envelope. An inbox item can be enqueued from another session's run, with that run's
      // directory on the envelope, so it only places a session not seen before.
      const location =
        event.type === 'session.moved'
          ? data?.location
          : (event.location ?? (event.type === 'session.created' ? data?.location : undefined));
      const ownRun =
        typeof sessionID === 'string' &&
        location?.directory !== undefined &&
        event.type !== 'session.inbox.enqueued';
      if (
        typeof sessionID === 'string' &&
        location?.directory &&
        (ownRun || !sessions.has(sessionID))
      ) {
        // Re-inserted, so the sessions seen most recently are forgotten last.
        sessions.delete(sessionID);
        if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string);
        sessions.set(sessionID, locationKey(location));
      }
      if (typeof sessionID === 'string') this.resolveUnheard(sessionID, event);
      const turn = this.turns.handle(
        event,
        location !== undefined && this.sinceStartup?.has(locationKey(location)),
      );
      if (typeof sessionID === 'string' && event.durable)
        this.noteSeq(sessionID, event.durable.seq);
      const open = typeof sessionID === 'string' ? this.turns.openTurn(sessionID) : undefined;
      if (ownRun && location && open) this.noteDirectory(open, locationKey(location));
      if (turn) this.complete(turn);
    } catch (error) {
      this.log.warn(
        'handle',
        `could not handle an OpenCode event (${error instanceof Error ? error.name : 'unknown'})`,
      );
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
    const key = this.sessions.get(turn.sessionID);
    return key ? this.settingsFor(key) : undefined;
  }

  /** Sends a turn that ended, and unsubscribes a directory that only listened for it (see refresh). */
  private complete(turn: Turn): void {
    this.export(turn);
    for (const key of turn.directories?.settled ?? []) this.refresh(key);
  }

  private export(turn: Turn): void {
    const settings = this.settingsOf(turn);
    if (!settings) {
      this.log.debug(
        `turn in session ${turn.sessionID} not captured: the plugin does not run in its directory`,
      );
      return;
    }
    if (!settings.enabled || !this.destination) {
      this.log.debug(
        `turn in session ${turn.sessionID} not captured: tracing is off for its directory`,
      );
      return;
    }
    const spans = buildSpans(turn, { settings, hostVersion: this.app.version });
    this.sender.enqueue(this.destination, traceIdFor(turn.sessionID, turn.key), spans);
  }
}
