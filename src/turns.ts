import type { Settings } from './config.js';
import type { HostEvent } from './host.js';

/** OpenCode's structured error (session.*.failed). */
export type HostError = { type: string; message: string; status?: number };

export type TokenUsage = {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
};

export type ModelRef = { id: string; providerID: string; variant?: string };

export type Step = {
  id: string;
  startedAt: number;
  endedAt?: number;
  model?: ModelRef;
  agent?: string;
  tokens?: TokenUsage;
  finish?: string;
  rawFinish?: string;
  texts: Map<number, string>;
  error?: HostError;
  retries: number;
  /** Prompts delivered since the step before this one started: the new input this model call received. */
  prompts: string[];
  compaction?: boolean;
  reason?: string;
};

export type ToolCall = {
  id: string;
  stepId: string;
  name?: string;
  input?: unknown;
  startedAt: number;
  endedAt?: number;
  output?: string;
  error?: HostError;
  /** OpenCode's `executed`: the model provider ran the tool, not OpenCode. */
  providerExecuted?: boolean;
};

export type Terminal =
  | { kind: 'succeeded'; at: number }
  | { kind: 'failed'; at: number; error: HostError }
  | { kind: 'interrupted'; at: number; reason: string; synthesized: boolean };

/** One OpenCode execution: everything between session.execution.started and its terminal event. */
export type Turn = {
  sessionID: string;
  /** Stable per execution: the session's durable sequence number of execution.started, or of the step it was joined at. */
  key: string;
  startedAt: number;
  prompts: string[];
  steps: Map<string, Step>;
  /** The running compaction in steps. Its events have no assistant message id. */
  runningCompaction?: Step;
  /** By step and call id: a provider can reuse a call id in a later step. */
  tools: Map<string, ToolCall>;
  terminal?: Terminal;
  /** Joined while it ran, because OpenCode resumed it before the plugin was loaded: what came before is missing. */
  resumed?: boolean;
  /**
   * Set by the capture: the settings merged (strictest wins) from each directory the execution ran
   * in where the plugin was running, and the directories it ran in where the plugin was not running yet.
   */
  directories?: { settings?: Settings; settled: Set<string>; pending: Set<string> };
};

export const SUBSCRIBED_TYPES = [
  'session.created',
  'session.moved',
  'session.inbox.enqueued',
  'session.inbox.delivered',
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.compaction.started',
  'session.compaction.ended',
  'session.compaction.failed',
  'session.step.started',
  'session.step.ended',
  'session.step.failed',
  'session.text.ended',
  'session.tool.input.started',
  'session.tool.called',
  'session.tool.success',
  'session.tool.failed',
  'session.retry.scheduled',
] as const;

type SessionState = {
  open?: Turn;
  /**
   * A turn whose start was not seen is not one that OpenCode resumed here: an execution already
   * ended, or the session moved and ran in a directory whose settings are not known.
   */
  notResumed?: boolean;
  inbox: Map<string, string>;
  /** Tool names seen before their call event, by step and call id. */
  toolNames: Map<string, string>;
  /** Events seen for this session, and that count and the end of its open execution's last interim version. */
  events: number;
  interim?: { events: number; at: number };
};

// Bounds on what one session keeps between events. Prompts waiting for delivery
// and tool names are small, but a session that never delivers them must not grow.
const MAX_INBOX = 64;
const MAX_SESSIONS = 512;

type Data = Record<string, unknown>;
const asData = (v: unknown): Data => (v && typeof v === 'object' ? (v as Data) : {});
const keyOf = (event: HostEvent): string => (event.durable ? String(event.durable.seq) : event.id);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

function hostError(v: unknown): HostError {
  const e = asData(v);
  return { type: str(e.type) ?? 'Error', message: str(e.message) ?? '', status: num(e.status) };
}

function modelRef(v: unknown): ModelRef | undefined {
  const model = asData(v);
  const id = str(model.id);
  if (!id) return undefined;
  return { id, providerID: str(model.providerID) ?? '', variant: str(model.variant) };
}

function tokens(v: unknown): TokenUsage | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const t = asData(v);
  const cache = asData(t.cache);
  return {
    input: num(t.input) ?? 0,
    output: num(t.output) ?? 0,
    reasoning: num(t.reasoning) ?? 0,
    cache: { read: num(cache.read) ?? 0, write: num(cache.write) ?? 0 },
  };
}

function textOf(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts = content.map((item) => {
    const c = asData(item);
    if (c.type === 'text') return str(c.text) ?? '';
    return `[file: ${str(c.name) ?? str(c.mime) ?? 'attachment'}]`;
  });
  return parts.join('\n');
}

/**
 * Builds turns from OpenCode session events. Pure: it keeps state in memory and
 * returns each turn once its execution ends. Events must arrive once each, in order.
 */
export class TurnAssembler {
  private readonly sessions = new Map<string, SessionState>();

  private session(id: string): SessionState {
    let s = this.sessions.get(id);
    if (!s) {
      if (this.sessions.size >= MAX_SESSIONS) this.evictIdle();
      s = { inbox: new Map(), toolNames: new Map(), events: 0 };
      this.sessions.set(id, s);
    }
    return s;
  }

  private evictIdle(): void {
    for (const [id, s] of this.sessions) {
      if (!s.open) {
        this.sessions.delete(id);
        if (this.sessions.size < MAX_SESSIONS) return;
      }
    }
  }

  /**
   * Feeds one event. Returns the turn it completed, if any. With `joinRunning`, a step of an
   * execution whose start was not seen opens a turn, unless the session already ended one or moved.
   */
  handle(event: HostEvent, joinRunning = false): Turn | undefined {
    const data = asData(event.data);
    const sessionID = str(data.sessionID);
    if (!sessionID) return undefined;
    const s = this.session(sessionID);
    s.events += 1;
    let turn = s.open;
    const at = event.created;

    switch (event.type) {
      case 'session.inbox.enqueued': {
        const inboxID = str(data.inboxID);
        const payload = asData(asData(data.item).payload);
        const text = str(payload.text);
        if (inboxID && text !== undefined) {
          if (s.inbox.size >= MAX_INBOX) s.inbox.delete(s.inbox.keys().next().value as string);
          s.inbox.set(inboxID, text);
        }
        return undefined;
      }
      case 'session.inbox.delivered': {
        const inboxID = str(data.inboxID);
        const text = inboxID ? s.inbox.get(inboxID) : undefined;
        if (inboxID) s.inbox.delete(inboxID);
        // OpenCode delivers prompts only inside an execution. Without an open turn, this one's start
        // was missed (tracing was turned on while it ran), so it is not captured, nor is its prompt.
        if (text !== undefined) turn?.prompts.push(text);
        return undefined;
      }
      case 'session.execution.started': {
        this.open(s, sessionID, keyOf(event), at);
        return undefined;
      }
      case 'session.execution.succeeded':
        return this.close(s, turn, { kind: 'succeeded', at });
      case 'session.execution.failed':
        return this.close(s, turn, { kind: 'failed', at, error: hostError(data.error) });
      case 'session.execution.interrupted':
        return this.close(s, turn, {
          kind: 'interrupted',
          at,
          reason: str(data.reason) ?? 'unknown',
          synthesized: false,
        });
    }

    if (event.type === 'session.moved') s.notResumed = true;
    if (!turn && joinRunning && !s.notResumed && event.type === 'session.step.started') {
      turn = this.open(s, sessionID, keyOf(event), num(data.started) ?? at);
      turn.resumed = true;
    }
    if (!turn) return undefined;
    const stepId = str(data.assistantMessageID);
    const toolKey = stepId && str(data.id) ? `${stepId}:${str(data.id)}` : undefined;

    switch (event.type) {
      case 'session.compaction.started':
      case 'session.compaction.ended':
      case 'session.compaction.failed': {
        const starting = event.type === 'session.compaction.started';
        if (starting || !turn.runningCompaction) {
          const step: Step = {
            id: `compaction:${keyOf(event)}`,
            startedAt: at,
            compaction: true,
            reason: str(data.reason),
            texts: new Map(),
            retries: 0,
            prompts: [],
          };
          turn.steps.set(step.id, step);
          turn.runningCompaction = step;
        }
        if (starting) return undefined;
        const step = turn.runningCompaction;
        turn.runningCompaction = undefined;
        step.endedAt = at;
        step.model = modelRef(data.model);
        step.tokens = tokens(data.tokens);
        if (event.type === 'session.compaction.failed') step.error = hostError(data.error);
        const text = str(data.text);
        if (text !== undefined) step.texts.set(0, text);
        return undefined;
      }
      case 'session.step.started': {
        if (!stepId) return undefined;
        const ref = modelRef(data.model);
        const known = turn.steps.get(stepId);
        if (known) {
          // A retry before any output starts the same step again: it keeps its first start and
          // retry count. After a failed attempt, the outcome comes from the attempt that ends it.
          known.model = ref ?? known.model;
          known.agent = str(data.agent) ?? known.agent;
          if (known.error) {
            Object.assign(known, {
              endedAt: undefined,
              tokens: undefined,
              finish: undefined,
              rawFinish: undefined,
              error: undefined,
            });
          }
          return undefined;
        }
        let given = 0;
        for (const s of turn.steps.values()) given += s.prompts.length;
        turn.steps.set(stepId, {
          id: stepId,
          startedAt: num(data.started) ?? at,
          model: ref,
          agent: str(data.agent),
          texts: new Map(),
          retries: 0,
          prompts: turn.prompts.slice(given),
        });
        return undefined;
      }
      case 'session.step.ended':
      case 'session.step.failed': {
        const step = stepId ? turn.steps.get(stepId) : undefined;
        if (!step) return undefined;
        step.endedAt = at;
        step.tokens = tokens(data.tokens);
        step.finish = str(data.finish);
        step.rawFinish = str(data.rawFinish);
        if (event.type === 'session.step.failed') step.error = hostError(data.error);
        return undefined;
      }
      case 'session.retry.scheduled': {
        const step = stepId ? turn.steps.get(stepId) : undefined;
        if (step) step.retries += 1;
        return undefined;
      }
      case 'session.text.ended': {
        const step = stepId ? turn.steps.get(stepId) : undefined;
        const text = str(data.text);
        if (step && text !== undefined) step.texts.set(num(data.ordinal) ?? step.texts.size, text);
        return undefined;
      }
      case 'session.tool.input.started': {
        const name = str(data.name);
        if (toolKey && name) {
          const known = turn.tools.get(toolKey);
          if (known) known.name = name;
          else s.toolNames.set(toolKey, name);
        }
        return undefined;
      }
      case 'session.tool.called': {
        if (!toolKey || !stepId) return undefined;
        const name = s.toolNames.get(toolKey);
        s.toolNames.delete(toolKey);
        turn.tools.set(toolKey, {
          id: str(data.id)!,
          stepId,
          name,
          input: data.input,
          startedAt: at,
          providerExecuted: typeof data.executed === 'boolean' ? data.executed : undefined,
        });
        return undefined;
      }
      case 'session.tool.success':
      case 'session.tool.failed': {
        const tool = toolKey ? turn.tools.get(toolKey) : undefined;
        if (!tool) return undefined;
        tool.endedAt = at;
        tool.output = textOf(data.content);
        if (typeof data.executed === 'boolean') tool.providerExecuted = data.executed;
        if (event.type === 'session.tool.failed') tool.error = hostError(data.error);
        return undefined;
      }
    }
    return undefined;
  }

  /** The execution `sessionID` has in progress, if any. */
  openTurn(sessionID: string): Turn | undefined {
    return this.sessions.get(sessionID)?.open;
  }

  /** Every execution in progress. */
  openTurns(): Turn[] {
    const turns: Turn[] = [];
    for (const s of this.sessions.values()) if (s.open) turns.push(s.open);
    return turns;
  }

  /** Forgets every execution in progress, when their ends may have been missed. */
  forgetOpenTurns(): void {
    for (const s of this.sessions.values()) {
      s.open = undefined;
      s.toolNames.clear();
    }
  }

  private open(s: SessionState, sessionID: string, key: string, startedAt: number): Turn {
    s.open = { sessionID, key, startedAt, prompts: [], steps: new Map(), tools: new Map() };
    return s.open;
  }

  private close(s: SessionState, turn: Turn | undefined, terminal: Terminal): Turn | undefined {
    s.notResumed = true;
    if (!turn) return undefined;
    turn.terminal = terminal;
    s.open = undefined;
    s.toolNames.clear();
    return turn;
  }

  /**
   * Every open execution as it stands, ended as interrupted by shutdown at `at`.
   * The executions stay open: if the process keeps running (OpenCode reloads the
   * plugin when its options change), they go on and are sent again when they end,
   * under the same ids, which replaces this interim version. An execution with no
   * event since its last interim version keeps that version's end, so sending it
   * again (the last one may not have been delivered) does not lengthen it.
   */
  openTurnsEndedAt(at: number): Turn[] {
    const turns: Turn[] = [];
    for (const s of this.sessions.values()) {
      if (!s.open) continue;
      if (s.interim?.events !== s.events) s.interim = { events: s.events, at };
      turns.push({
        ...s.open,
        terminal: { kind: 'interrupted', at: s.interim.at, reason: 'shutdown', synthesized: true },
      });
    }
    return turns;
  }
}
