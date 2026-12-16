import type { Cleanup, HostEvent } from "./host.js";
import { Logger } from "./log.js";
import type { Capture } from "./registry.js";

// OpenCode 1 has another plugin API and other events than OpenCode 2. This file turns them into the
// OpenCode 2 events the rest of the plugin works with, so that both versions share everything else.

/** The parts of OpenCode 1's plugin input this plugin uses; host-check.ts proves that the real one satisfies them. */
export type V1Input = {
  readonly directory: string;
  readonly client: {
    readonly app: {
      log(options: { body: { service: string; level: "info" | "warn"; message: string } }): Promise<unknown>;
    };
  };
};
export type V1Event = { readonly type: string; readonly properties: unknown };
export type V1Hooks = { event(input: { event: V1Event }): Promise<void>; dispose: Cleanup };

type Data = Record<string, unknown>;
const asData = (v: unknown): Data => (v && typeof v === "object" ? (v as Data) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** One assistant message. It is a model call once OpenCode opens a step in it; a command's subagent call has none. */
type Call = {
  id: string;
  info: Data;
  opened: boolean;
  /** The end last passed on, to pass a later change on once. */
  ended?: string;
  texts: Map<string, number>;
  tools: Map<string, "called" | "ended">;
};

/** From "busy" until the session is idle for good. */
type Run = {
  startedAt: number;
  published: boolean;
  calls: Map<string, Call>;
  last?: Call;
  /** The session's latest error that no completed call explains. */
  error?: unknown;
  /** Reported idle once, with the failed call still to be completed. */
  idle?: boolean;
};

type Session = {
  run?: Run;
  users: Set<string>;
  /** Prompts that no run has taken up yet, by part id. */
  waiting: Map<string, string>;
};

const MAX_SESSIONS = 512;
const MAX_USERS = 64;
const ABORTED = "MessageAbortedError";

/** OpenCode 1's error as OpenCode 2 writes it. */
function hostError(v: unknown): Data {
  const e = asData(v);
  const data = asData(e.data);
  const name = str(e.name) ?? "UnknownError";
  return { type: name === ABORTED ? "aborted" : name, message: str(data.message) ?? "", status: num(data.statusCode) };
}

/** Translates the events of one OpenCode 1 plugin instance, which sees one directory. Pure: it only keeps state in memory. */
export class V1Translator {
  private readonly sessions = new Map<string, Session>();
  private n = 0;
  private closed = false;

  constructor(private readonly directory: string, private readonly now: () => number = Date.now) {}

  handle(event: V1Event): HostEvent[] {
    const p = asData(event.properties);
    const info = asData(p.info);
    const part = asData(p.part);
    const id = str(p.sessionID) ?? str(info.sessionID) ?? str(part.sessionID);
    if (!id || this.closed) return [];
    const out: HostEvent[] = [];
    const s = this.session(id);
    const emit = this.emitter(id, out);
    switch (event.type) {
      case "session.status": {
        const status = str(asData(p.status).type);
        const call = s.run?.last;
        if (status === "busy") this.start(s, emit);
        else if (status === "idle") this.idle(s, emit);
        else if (status === "retry" && call && !call.ended) {
          this.open(s, call, emit);
          emit("session.retry.scheduled", this.now(), { assistantMessageID: call.id });
        }
        break;
      }
      case "session.error":
        if (s.run) s.run.error = p.error;
        break;
      case "session.deleted":
        if (s.run) {
          s.run.error ??= { name: ABORTED };
          this.end(s, emit);
        }
        this.sessions.delete(id);
        break;
      case "message.updated":
        if (info.role === "user") this.user(s, str(info.id));
        else if (info.role === "assistant" && s.run) this.assistant(s, info, emit);
        break;
      case "message.part.updated":
        if (s.users.has(str(part.messageID) ?? "")) this.prompt(s, part, emit);
        else this.part(s, part, emit);
        break;
    }
    return out;
  }

  /** Ends the running turns: OpenCode stops them when it closes the directory, and passes no more events on. */
  close(): HostEvent[] {
    const out: HostEvent[] = [];
    for (const [id, s] of this.sessions) if (s.run) this.end(s, this.emitter(id, out), "shutdown");
    this.closed = true;
    return out;
  }

  private emitter(sessionID: string, out: HostEvent[]): Emit {
    return (type, created, data = {}) => {
      this.n += 1;
      out.push({ id: `v1:${sessionID}:${this.n}:${created}`, created, type, location: { directory: this.directory }, data: { sessionID, ...data } });
    };
  }

  private session(id: string): Session {
    let s = this.sessions.get(id);
    if (!s) {
      if (this.sessions.size >= MAX_SESSIONS) {
        for (const [old, { run }] of this.sessions) {
          if (run) continue;
          this.sessions.delete(old);
          break;
        }
      }
      s = { users: new Set(), waiting: new Map() };
      this.sessions.set(id, s);
    }
    return s;
  }

  private start(s: Session, emit: Emit): void {
    if (s.run?.idle) this.end(s, emit); // it was over: a run is not busy again after an idle
    if (s.run) return;
    s.run = { startedAt: this.now(), published: false, calls: new Map() };
    if (s.waiting.size > 0) this.publish(s, emit);
    for (const [id, text] of s.waiting) this.deliver(id, text, emit);
    s.waiting.clear();
  }

  /** Passes a run's start on once it has a prompt or a model call. A command the user runs in shell mode has neither. */
  private publish(s: Session, emit: Emit): void {
    if (!s.run || s.run.published) return;
    s.run.published = true;
    emit("session.execution.started", s.run.startedAt);
  }

  private deliver(inboxID: string, text: string, emit: Emit): void {
    emit("session.inbox.enqueued", this.now(), { inboxID, item: { payload: { text } } });
    emit("session.inbox.delivered", this.now(), { inboxID });
  }

  /**
   * A failed or stopped model call is reported idle before it is completed, and the session once
   * more when the run is over. A run that breaks off elsewhere is reported idle only once.
   */
  private idle(s: Session, emit: Emit): void {
    const { run } = s;
    if (!run) return;
    const call = run.last;
    const completing = call && !call.ended && run.error && (call.opened || call.tools.size === 0);
    if (completing && !run.idle) run.idle = true;
    else this.end(s, emit);
  }

  private end(s: Session, emit: Emit, reason: "user" | "shutdown" = "user"): void {
    const run = s.run!;
    const { last } = run;
    const at = this.now();
    let error = last?.info.error ?? run.error;
    // Not completed, and no error says why.
    if (!error && reason === "user" && last?.opened && !last.ended) error = { name: "UnknownError" };
    const stopped = asData(error).name === ABORTED || (!error && (reason === "shutdown" || !last?.opened));
    if (last && !last.ended && error && !stopped) this.complete(s, last, at, error, emit);
    s.run = undefined;
    if (!run.published) return;
    if (stopped) emit("session.execution.interrupted", at, { reason });
    else if (error) emit("session.execution.failed", at, { error: hostError(error) });
    else emit("session.execution.succeeded", at);
  }

  private user(s: Session, messageID: string | undefined): void {
    if (!messageID) return;
    s.users.add(messageID);
    if (s.users.size > MAX_USERS) s.users.delete(s.users.values().next().value as string);
  }

  /** A part of a user message. Text OpenCode adds itself, such as an attached file's content, is marked synthetic. */
  private prompt(s: Session, part: Data, emit: Emit): void {
    const id = str(part.id);
    const text = part.type === "subtask" ? str(part.prompt) : part.type === "text" && !part.synthetic && !part.ignored ? str(part.text) : undefined;
    if (!id || text === undefined) return;
    if (!s.run) {
      s.waiting.set(id, text);
      if (s.waiting.size > MAX_USERS) s.waiting.delete(s.waiting.keys().next().value as string);
      return;
    }
    this.publish(s, emit);
    this.deliver(id, text, emit);
  }

  private assistant(s: Session, info: Data, emit: Emit): void {
    const id = str(info.id);
    if (!id) return;
    const run = s.run!;
    let call = run.calls.get(id);
    if (!call) {
      call = { id, info, opened: false, texts: new Map(), tools: new Map() };
      run.calls.set(id, call);
      run.last = call;
      run.error = undefined;
    }
    call.info = info;
    const completed = num(asData(info.time).completed);
    if (completed === undefined) return;
    // OpenCode compacts the session and goes on after a context overflow, and leaves the error out of the message.
    const overflow = asData(run.error).name === "ContextOverflowError" ? run.error : undefined;
    this.complete(s, call, completed, info.error ?? overflow, emit);
  }

  private complete(s: Session, call: Call, at: number, cause: unknown, emit: Emit): void {
    const { id, info } = call;
    const error = cause ? hostError(cause) : undefined;
    const ended = JSON.stringify([at, error?.type]);
    if (call.ended === ended) return;
    if (!call.ended) s.run!.error = undefined;
    call.ended = ended;
    // Without a step it was no model call, unless the call failed at once.
    if (!call.opened && (!error || call.tools.size > 0)) return;
    this.open(s, call, emit);
    const t = asData(info.tokens);
    const cache = asData(t.cache);
    const reported = [t.input, t.output, t.reasoning, cache.read, cache.write].some((n) => (num(n) ?? 0) > 0);
    emit(error ? "session.step.failed" : "session.step.ended", at, {
      assistantMessageID: id, finish: str(info.finish), tokens: reported ? info.tokens : undefined, error,
    });
  }

  private open(s: Session, call: Call, emit: Emit): void {
    if (call.opened) return;
    call.opened = true;
    this.publish(s, emit);
    const { info } = call;
    const started = num(asData(info.time).created) ?? this.now();
    emit("session.step.started", started, {
      assistantMessageID: call.id, agent: str(info.agent) ?? str(info.mode), started,
      model: { id: str(info.modelID), providerID: str(info.providerID), variant: str(info.variant) },
    });
  }

  private part(s: Session, part: Data, emit: Emit): void {
    const call = s.run?.calls.get(str(part.messageID) ?? "");
    const id = str(part.id);
    if (!call || !id) return;
    if (part.type === "step-start") this.open(s, call, emit);
    if (part.type === "text") this.text(call, id, part, emit);
    if (part.type === "tool") this.tool(call, part, emit);
  }

  private text(call: Call, id: string, part: Data, emit: Emit): void {
    const end = num(asData(part.time).end);
    if (end === undefined) return;
    if (!call.texts.has(id)) call.texts.set(id, call.texts.size);
    emit("session.text.ended", end, { assistantMessageID: call.id, ordinal: call.texts.get(id), text: str(part.text) });
  }

  private tool(call: Call, part: Data, emit: Emit): void {
    const id = str(part.callID);
    const state = asData(part.state);
    if (!id || state.status === "pending" || call.tools.get(id) === "ended") return;
    const key = { assistantMessageID: call.id, id };
    const time = asData(state.time);
    const executed = asData(part.metadata).providerExecuted === true;
    if (!call.tools.has(id)) {
      call.tools.set(id, "called");
      const start = num(time.start) ?? this.now();
      emit("session.tool.input.started", start, { ...key, name: str(part.tool) });
      emit("session.tool.called", start, { ...key, input: state.input, executed });
    }
    if (state.status !== "completed" && state.status !== "error") return;
    call.tools.set(id, "ended");
    const end = num(time.end) ?? this.now();
    if (state.status === "completed") {
      const files = Array.isArray(state.attachments) ? state.attachments.map((f) => ({ type: "file", name: asData(f).filename, mime: asData(f).mime })) : [];
      emit("session.tool.success", end, { ...key, content: [{ type: "text", text: str(state.output) ?? "" }, ...files], executed });
    } else {
      const type = asData(state.metadata).interrupted === true ? "aborted" : "tool.execution";
      emit("session.tool.failed", end, { ...key, error: { type, message: str(state.error) ?? "" }, executed });
    }
  }
}

type Emit = (type: string, created: number, data?: Data) => void;

/** What a plugin writes to stderr can end up in the middle of OpenCode 1's terminal UI, so its own log takes the lines. */
export const v1Logger = ({ client }: V1Input): Logger =>
  new Logger((message, level) => void (async () => client.app.log({ body: { service: "traceroot", level, message } }))().catch(() => undefined));

/** Connects one OpenCode 1 plugin instance, which sees one directory, to the capture. */
export function connectV1(input: V1Input, options: Record<string, unknown> | undefined, capture: Capture): V1Hooks {
  const translator = new V1Translator(input.directory);
  const app = { version: "1" };
  void readVersion(input).then((version) => (app.version = version ?? app.version));
  // OpenCode 1 calls a hook for each event instead of handing out a stream. The capture gets them
  // while it is subscribed, which for this instance lasts until the signal aborts.
  let subscription: AbortSignal | undefined;
  const pass = (translate: () => HostEvent[]): void => {
    try {
      for (const event of translate()) if (subscription && !subscription.aborted) capture.handle(event);
    } catch (error) {
      capture.log.warn("handle", `could not handle an OpenCode event (${error instanceof Error ? error.name : "unknown"})`);
    }
  };
  const cleanup = capture.register({
    app,
    location: { directory: input.directory },
    options: options ?? {},
    event: {
      async *subscribe({ signal }) {
        subscription = signal;
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      },
    },
  });
  return {
    async event({ event }) {
      pass(() => translator.handle(event));
    },
    async dispose() {
      pass(() => translator.close());
      await cleanup();
    },
  };
}

/** OpenCode 1 tells its version only through its server, and the plugin's client has no method for that call. */
async function readVersion({ client }: V1Input): Promise<string | undefined> {
  try {
    const { _client } = client as { _client?: { get(options: { url: string }): Promise<{ data?: unknown }> } };
    return str(asData((await _client?.get({ url: "/global/health" }))?.data).version);
  } catch {
    return undefined;
  }
}
