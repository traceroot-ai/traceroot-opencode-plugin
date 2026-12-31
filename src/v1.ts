import type { Cleanup, HostEvent } from './host.js';
import { Logger } from './log.js';
import type { Capture } from './registry.js';

// OpenCode 1 has another plugin API and other events than OpenCode 2. This file turns them into the
// OpenCode 2 events the rest of the plugin works with, so that both versions share everything else.

/** The parts of OpenCode 1's plugin input this plugin uses; host-check.ts proves that the real one satisfies them. */
export type V1Input = {
  readonly directory: string;
  readonly client: {
    readonly app: {
      log(options: {
        body: { service: string; level: 'info' | 'warn'; message: string };
      }): Promise<unknown>;
    };
  };
};
export type V1Event = { readonly id?: string; readonly type: string; readonly properties: unknown };
export type V1Hooks = { event(input: { event: V1Event }): Promise<void>; dispose: Cleanup };

type Data = Record<string, unknown>;
const asData = (v: unknown): Data => (v && typeof v === 'object' ? (v as Data) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

/** One assistant message. It is a model call once OpenCode opens a step in it. */
type Call = {
  id: string;
  info: Data;
  opened: boolean;
  /** Without a step: the command a user ran in shell mode, and not the subagent of a command. */
  shell?: boolean;
  /** The end last passed on, to pass a later change on once. */
  ended?: string;
  texts: Map<string, number>;
  reasoning: Map<string, number>;
  tools: Map<string, 'called' | 'ended'>;
  /** Prompts that came after OpenCode sent this call's request, by part id. The call after it receives them. */
  later?: Map<string, string>;
};

/** From "busy" until the session is idle for good. */
type Run = {
  id?: string;
  startedAt: number;
  /** Passed on as a turn. */
  published: boolean;
  prompts: Set<string>;
  calls: Map<string, Call>;
  last?: Call;
  /** The session's latest error that no completed call explains. */
  error?: unknown;
  /** Reported idle once, with the failed call still to be completed. */
  idle?: boolean;
};

type Session = {
  createdAt: number;
  run?: Run;
  users: Set<string>;
  /** Prompts that no turn has taken up yet, by part id. */
  waiting: Map<string, string>;
};

const MAX_SESSIONS = 512;
const MAX_USERS = 64;
const ABORTED = 'MessageAbortedError';

/** OpenCode 1's error as OpenCode 2 writes it. */
function hostError(v: unknown): Data {
  const e = asData(v);
  const data = asData(e.data);
  const name = str(e.name) ?? 'UnknownError';
  return {
    type: name === ABORTED ? 'aborted' : name,
    message: str(data.message) ?? '',
    status: num(data.statusCode),
  };
}

/** Translates the events of one OpenCode 1 plugin instance, which sees one directory. Pure: it only keeps state in memory. */
export class V1Translator {
  private readonly sessions = new Map<string, Session>();
  private n = 0;
  private closed = false;
  /** The id of the event being translated. */
  private source?: string;

  constructor(
    private readonly directory: string,
    private readonly now: () => number = Date.now,
  ) {}

  handle(event: V1Event): HostEvent[] {
    const p = asData(event.properties);
    const info = asData(p.info);
    const part = asData(p.part);
    const id = str(p.sessionID) ?? str(info.sessionID) ?? str(part.sessionID);
    if (!id || this.closed) return [];
    const out: HostEvent[] = [];
    this.source = event.id;
    const s = this.session(id);
    const emit = this.emitter(id, out);
    switch (event.type) {
      case 'session.status': {
        const status = str(asData(p.status).type);
        const call = s.run?.last;
        if (status === 'busy') this.start(s, event.id, emit);
        else if (status === 'idle') this.idle(s, emit);
        else if (status === 'retry' && call && !call.ended) {
          this.open(s, call, emit);
          emit('session.retry.scheduled', this.now(), { assistantMessageID: call.id });
        }
        break;
      }
      case 'session.error':
        if (s.run) s.run.error = p.error;
        break;
      case 'session.created':
        s.createdAt = num(asData(info.time).created) ?? 0;
        break;
      case 'session.deleted':
        if (s.run) {
          s.run.error ??= { name: ABORTED };
          this.end(s, emit);
        }
        this.sessions.delete(id);
        break;
      case 'message.updated':
        if (info.role === 'user') this.user(s, info);
        else if (info.role === 'assistant' && s.run) this.assistant(s, info, emit);
        break;
      case 'message.part.updated':
        if (s.users.has(str(part.messageID) ?? '')) this.prompt(s, part, emit);
        else this.part(s, part, emit);
        break;
    }
    return out;
  }

  /** Ends the running turns, which OpenCode stops when it closes the directory. It goes on with those that one of `others` sees too. */
  close(others: ReadonlySet<V1Translator>): HostEvent[] {
    const out: HostEvent[] = [];
    this.source = undefined;
    for (const [id, s] of this.sessions) {
      if (s.run && ![...others].some((other) => other.runs(id, s.run!.id)))
        this.end(s, this.emitter(id, out), 'shutdown');
    }
    this.closed = true;
    return out;
  }

  private runs(sessionID: string, id: string | undefined): boolean {
    return id !== undefined && this.sessions.get(sessionID)?.run?.id === id;
  }

  /** The ids come from OpenCode's, so that every instance gives an event the same one and the capture handles it once. */
  private emitter(sessionID: string, out: HostEvent[]): Emit {
    return (type, created, data = {}, id) => {
      this.n += 1;
      id ??= this.source
        ? `${this.source}:${type}:${out.length}`
        : `${sessionID}:${this.n}:${created}`;
      out.push({
        id: `v1:${id}`,
        created,
        type,
        location: { directory: this.directory },
        data: { sessionID, ...data },
      });
    };
  }

  private session(id: string): Session {
    const s = this.sessions.get(id) ?? { createdAt: 0, users: new Set(), waiting: new Map() };
    // Re-inserted, so the sessions seen most recently are forgotten last.
    this.sessions.delete(id);
    if (this.sessions.size >= MAX_SESSIONS) {
      for (const [old, { run }] of this.sessions) {
        if (run) continue;
        this.sessions.delete(old);
        break;
      }
    }
    this.sessions.set(id, s);
    return s;
  }

  private start(s: Session, id: string | undefined, emit: Emit): void {
    if (s.run?.idle) this.end(s, emit); // it was over: a run is not busy again after an idle
    s.run ??= { id, startedAt: this.now(), published: false, prompts: new Set(), calls: new Map() };
  }

  /** Passes a run on as a turn, with the prompts that wait for one. */
  private publish(s: Session, emit: Emit): void {
    const { run } = s;
    if (!run || run.published) return;
    run.published = true;
    emit('session.execution.started', run.startedAt, {}, run.id);
    for (const [id, text] of s.waiting) this.deliver(run, id, text, emit);
    s.waiting.clear();
  }

  private deliver(run: Run, inboxID: string, text: string, emit: Emit): void {
    // After a context overflow, OpenCode compacts the session and repeats the prompt.
    if (run.last?.info.summary && run.prompts.has(text)) return;
    run.prompts.add(text);
    emit('session.inbox.enqueued', this.now(), { inboxID, item: { payload: { text } } });
    emit('session.inbox.delivered', this.now(), { inboxID });
  }

  /**
   * A failed or stopped model call is reported idle before it is completed, and the session once
   * more when the run is over. A run that breaks off elsewhere is reported idle only once.
   */
  private idle(s: Session, emit: Emit): void {
    const { run } = s;
    if (!run) return;
    const call = run.last;
    const completing = call && !call.ended && run.error && (call.opened || !this.isCommand(call));
    if (completing && !run.idle) {
      // A prompt that comes from now on is for the next turn.
      this.release(s, call, emit);
      if (s.waiting.size > 0) this.publish(s, emit);
      run.idle = true;
    } else this.end(s, emit);
  }

  /** A command's subagent or a user's command in shell mode, which no model call asked for. */
  private isCommand(call: Call): boolean {
    return !call.opened && (call.shell === true || call.tools.size > 0);
  }

  private end(s: Session, emit: Emit, reason: 'user' | 'shutdown' = 'user'): void {
    const run = s.run!;
    const { last } = run;
    const at = this.now();
    if (last) this.release(s, last, emit);
    if (s.waiting.size > 0 && !last?.shell && !run.idle) this.publish(s, emit);
    let error = last?.info.error;
    // At closing, an error is the call's own only if OpenCode reported the session idle after it.
    if (reason === 'user' || run.idle || !last) error ??= run.error;
    // The run broke off, and no error says why. A compaction is stopped like this too, while OpenCode prepares it.
    if (!error && reason === 'user' && last && !last.ended && !last.info.summary)
      error = { name: 'UnknownError' };
    const stopped =
      asData(error).name === ABORTED || (!error && (reason === 'shutdown' || !last?.opened));
    if (last && !last.ended && error && !stopped) this.complete(s, last, at, error, emit);
    s.run = undefined;
    if (!run.published) return;
    if (stopped) emit('session.execution.interrupted', at, { reason });
    else if (error) emit('session.execution.failed', at, { error: hostError(error) });
    else emit('session.execution.succeeded', at);
  }

  private user(s: Session, info: Data): void {
    const id = str(info.id);
    // A fork starts with copies of the messages before it, which keep their times.
    if (!id || (num(asData(info.time).created) ?? Infinity) < s.createdAt) return;
    s.users.add(id);
    if (s.users.size > MAX_USERS) s.users.delete(s.users.values().next().value as string);
  }

  /** A part of a user message. Text OpenCode adds itself, such as an attached file's content, is marked synthetic. */
  private prompt(s: Session, part: Data, emit: Emit): void {
    const id = str(part.id);
    const text =
      part.type === 'subtask'
        ? str(part.prompt)
        : part.type === 'text' && !part.synthetic && !part.ignored
          ? str(part.text)
          : undefined;
    if (!id || text === undefined) return;
    // OpenCode sent this call's request before the prompt came, but its step opens only when the
    // model starts answering. The prompt waits for that step, so that it goes to the next call.
    const call = s.run?.last;
    if (call && !call.opened && !call.ended && !s.run!.idle) {
      (call.later ??= new Map()).set(id, text);
      return;
    }
    if (s.run?.published && !s.run.idle) return this.deliver(s.run, id, text, emit);
    s.waiting.set(id, text);
    if (s.waiting.size > MAX_USERS) s.waiting.delete(s.waiting.keys().next().value as string);
  }

  /** Passes on the prompts that waited for a call's step, or keeps them for the next turn. */
  private release(s: Session, call: Call, emit: Emit): void {
    const { run } = s;
    for (const [id, text] of call.later ?? [])
      if (run?.published && !run.idle) this.deliver(run, id, text, emit);
      else s.waiting.set(id, text);
    call.later = undefined;
  }

  private assistant(s: Session, info: Data, emit: Emit): void {
    const id = str(info.id);
    if (!id) return;
    const run = s.run!;
    const completed = num(asData(info.time).completed);
    let call = run.calls.get(id);
    if (!call) {
      if (completed !== undefined) return; // it belongs to the run before this one, which the user stopped
      call = { id, info, opened: false, texts: new Map(), reasoning: new Map(), tools: new Map() };
      run.calls.set(id, call);
      run.last = call;
      run.error = undefined;
    }
    call.info = info;
    if (completed === undefined) return;
    // OpenCode compacts the session and goes on after a context overflow, and leaves the error out of the message.
    const overflow = asData(run.error).name === 'ContextOverflowError' ? run.error : undefined;
    // A call that the user stops while OpenCode waits to retry it has neither an error nor a finish reason.
    if (call.opened && !info.finish && !overflow)
      call.info = { ...info, error: info.error ?? { name: ABORTED, data: { message: 'Aborted' } } };
    this.complete(s, call, completed, call.info.error ?? overflow, emit);
  }

  private complete(s: Session, call: Call, at: number, cause: unknown, emit: Emit): void {
    const { id, info } = call;
    const error = cause ? hostError(cause) : undefined;
    const ended = JSON.stringify([at, error?.type]);
    if (call.ended === ended) return;
    if (!call.ended) s.run!.error = undefined;
    call.ended = ended;
    // Without a step it was no model call, unless the call failed at once.
    if (!call.opened && (!error || this.isCommand(call))) return this.release(s, call, emit);
    this.open(s, call, emit);
    const t = asData(info.tokens);
    const cache = asData(t.cache);
    const reported = [t.input, t.output, t.reasoning, cache.read, cache.write].some(
      (n) => (num(n) ?? 0) > 0,
    );
    emit(error ? 'session.step.failed' : 'session.step.ended', at, {
      assistantMessageID: id,
      finish: str(info.finish),
      tokens: reported ? info.tokens : undefined,
      error,
    });
  }

  private open(s: Session, call: Call, emit: Emit): void {
    if (call.opened) return;
    call.opened = true;
    this.publish(s, emit);
    const { info } = call;
    const started = num(asData(info.time).created) ?? this.now();
    emit('session.step.started', started, {
      assistantMessageID: call.id,
      agent: str(info.agent) ?? str(info.mode),
      started,
      model: {
        id: str(info.modelID),
        providerID: str(info.providerID),
        variant: str(info.variant),
      },
    });
    this.release(s, call, emit);
  }

  private part(s: Session, part: Data, emit: Emit): void {
    const call = s.run?.calls.get(str(part.messageID) ?? '');
    const id = str(part.id);
    if (!call || !id) return;
    if (part.type === 'step-start') this.open(s, call, emit);
    if (part.type === 'text') this.text(call, id, part, emit);
    if (part.type === 'reasoning') this.reasoning(call, id, part, emit);
    if (part.type === 'tool') this.tool(s, call, part, emit);
  }

  private text(call: Call, id: string, part: Data, emit: Emit): void {
    const end = num(asData(part.time).end);
    if (end === undefined) return;
    if (!call.texts.has(id)) call.texts.set(id, call.texts.size);
    emit('session.text.ended', end, {
      assistantMessageID: call.id,
      ordinal: call.texts.get(id),
      text: str(part.text),
    });
  }

  private reasoning(call: Call, id: string, part: Data, emit: Emit): void {
    if (!call.reasoning.has(id)) call.reasoning.set(id, call.reasoning.size);
    const end = num(asData(part.time).end);
    if (end === undefined) return;
    emit('session.reasoning.ended', end, {
      assistantMessageID: call.id,
      ordinal: call.reasoning.get(id),
      text: str(part.text),
    });
  }

  private tool(s: Session, call: Call, part: Data, emit: Emit): void {
    const id = str(part.callID);
    const state = asData(part.state);
    if (!id || state.status === 'pending' || call.tools.get(id) === 'ended') return;
    if (!call.opened && part.tool !== 'task') {
      call.shell = true;
      return;
    }
    this.publish(s, emit);
    const key = { assistantMessageID: call.id, id };
    const time = asData(state.time);
    const executed = asData(part.metadata).providerExecuted === true;
    if (!call.tools.has(id)) {
      call.tools.set(id, 'called');
      const start = num(time.start) ?? this.now();
      emit('session.tool.input.started', start, { ...key, name: str(part.tool) });
      emit('session.tool.called', start, { ...key, input: state.input, executed });
    }
    if (state.status !== 'completed' && state.status !== 'error') return;
    call.tools.set(id, 'ended');
    const end = num(time.end) ?? this.now();
    if (state.status === 'completed') {
      const files = Array.isArray(state.attachments)
        ? state.attachments.map((f) => ({
            type: 'file',
            name: asData(f).filename,
            mime: asData(f).mime,
          }))
        : [];
      emit('session.tool.success', end, {
        ...key,
        content: [{ type: 'text', text: str(state.output) ?? '' }, ...files],
        executed,
      });
    } else {
      const type = asData(state.metadata).interrupted === true ? 'aborted' : 'tool.execution';
      emit('session.tool.failed', end, {
        ...key,
        error: { type, message: str(state.error) ?? '' },
        executed,
      });
    }
  }
}

type Emit = (type: string, created: number, data?: Data, id?: string) => void;

/**
 * The instances of each directory. OpenCode 1 can set one up while another is closing, and in some modes
 * (`opencode acp`, the terminal UI with `--port`) it keeps two, of which only one gets events.
 */
type Place = { instances: Set<V1Translator>; subscription?: AbortSignal };
const places = new Map<string, Place>();

/** What a plugin writes to stderr can end up in the middle of OpenCode 1's terminal UI, so its own log takes the lines. */
export const v1Logger = ({ client }: V1Input): Logger =>
  new Logger(
    (message, level) =>
      void (async () => client.app.log({ body: { service: 'traceroot', level, message } }))().catch(
        () => undefined,
      ),
  );

/** Connects one OpenCode 1 plugin instance, which sees one directory, to the capture. */
export function connectV1(
  input: V1Input,
  options: Record<string, unknown> | undefined,
  capture: Capture,
): V1Hooks {
  const { directory } = input;
  const translator = new V1Translator(directory);
  const place: Place = places.get(directory) ?? { instances: new Set() };
  places.set(directory, place);
  place.instances.add(translator);
  const app = { version: '1' };
  void readVersion(input).then((version) => (app.version = version ?? app.version));
  // OpenCode 1 calls a hook for each event instead of handing out a stream. Every instance passes its
  // events on while the capture is subscribed to the directory, which lasts until the signal aborts.
  const pass = (translate: () => HostEvent[]): void => {
    try {
      for (const event of translate())
        if (place.subscription && !place.subscription.aborted) capture.handle(event);
    } catch (error) {
      capture.log.warn(
        'handle',
        `could not handle an OpenCode event (${error instanceof Error ? error.name : 'unknown'})`,
      );
    }
  };
  const cleanup = capture.register({
    app,
    location: { directory },
    options: options ?? {},
    endsTurns: true,
    event: {
      // OpenCode 1 hands events to the event hook instead, so this stream yields nothing: it only
      // records whether the capture is listening, which the event hook checks.
      // eslint-disable-next-line require-yield
      async *subscribe({ signal }) {
        place.subscription = signal;
        if (!signal.aborted)
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      },
    },
  });
  return {
    async event({ event }) {
      pass(() => translator.handle(event));
    },
    async dispose() {
      place.instances.delete(translator);
      if (place.instances.size === 0) places.delete(directory);
      pass(() => translator.close(place.instances));
      await cleanup();
    },
  };
}

/** OpenCode 1 tells its version only through its server, and the plugin's client has no method for that call. */
async function readVersion({ client }: V1Input): Promise<string | undefined> {
  try {
    const { _client } = client as {
      _client?: { get(options: { url: string }): Promise<{ data?: unknown }> };
    };
    return str(asData((await _client?.get({ url: '/global/health' }))?.data).version);
  } catch {
    return undefined;
  }
}
