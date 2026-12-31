import type { HostEvent } from '../src/host.js';

/**
 * Builds OpenCode 2.5.0 session events with the shapes of the host's schema, for
 * unit tests. These are test doubles: the e2e evidence comes from a real host.
 */
export class Events {
  private n = 0;
  private seq = 0;
  constructor(
    readonly sessionID = 'ses_test',
    public directory = '/work/a',
    private clock = 1_800_000_000_000,
  ) {}

  at(ms: number): this {
    this.clock = ms;
    return this;
  }

  private ev(
    type: string,
    data: Record<string, unknown>,
    opts: { durable?: boolean; located?: boolean } = {},
  ): HostEvent {
    this.n += 1;
    this.clock += 10;
    return {
      id: `evt_${this.sessionID}_${this.n}`,
      created: this.clock,
      type,
      ...(opts.durable === false
        ? {}
        : { durable: { aggregateID: this.sessionID, seq: ++this.seq } }),
      ...(opts.located === false ? {} : { location: { directory: this.directory } }),
      data: { sessionID: this.sessionID, ...data },
    };
  }

  enqueued(inboxID: string, text: string) {
    return this.ev('session.inbox.enqueued', {
      inboxID,
      item: { type: 'user', payload: { text, files: [] }, delivery: 'steer' },
    });
  }
  delivered(inboxID: string) {
    return this.ev('session.inbox.delivered', { inboxID });
  }
  started() {
    return this.ev('session.execution.started', {}, { located: false });
  }
  succeeded() {
    return this.ev('session.execution.succeeded', {}, { located: false });
  }
  failed(type = 'ProviderError', message = 'model said no', status?: number) {
    return this.ev(
      'session.execution.failed',
      { error: { type, message, ...(status ? { status } : {}) } },
      { located: false },
    );
  }
  interrupted(reason: string) {
    return this.ev('session.execution.interrupted', { reason }, { located: false });
  }
  stepStarted(msg: string, model = 'claude-haiku-4-5') {
    return this.ev('session.step.started', {
      assistantMessageID: msg,
      agent: 'build',
      model: { id: model, providerID: 'anthropic', variant: 'default' },
      started: this.clock + 1,
    });
  }
  stepEnded(
    msg: string,
    tokens = { input: 3, output: 6, reasoning: 0, cache: { read: 5269, write: 326 } },
  ) {
    return this.ev('session.step.ended', {
      assistantMessageID: msg,
      finish: 'stop',
      rawFinish: 'end_turn',
      cost: 0.001,
      tokens,
    });
  }
  stepFailed(msg: string, message = 'overloaded') {
    return this.ev('session.step.failed', {
      assistantMessageID: msg,
      error: { type: 'APIError', message, status: 529 },
    });
  }
  compactionStarted(reason = 'auto') {
    return this.ev('session.compaction.started', { reason });
  }
  compactionEnded(text: string) {
    return this.ev('session.compaction.ended', {
      reason: 'auto',
      model: { id: 'summary-model', providerID: 'openai' },
      text,
      cost: 0.02,
      tokens: { input: 101, output: 7, reasoning: 3, cache: { read: 20, write: 4 } },
    });
  }
  compactionFailed(message: string) {
    return this.ev('session.compaction.failed', {
      reason: 'manual',
      error: { type: 'APIError', message, status: 400 },
      cost: 0.01,
      tokens: { input: 50, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    });
  }
  retry(msg: string, attempt = 1) {
    return this.ev('session.retry.scheduled', {
      assistantMessageID: msg,
      attempt,
      at: this.clock + 500,
      error: { type: 'APIError', message: 'overloaded', status: 529 },
    });
  }
  created() {
    return this.ev('session.created', { location: { directory: this.directory } });
  }
  /** session.moved to `directory`; later events carry the new directory. */
  moved(directory: string) {
    this.directory = directory;
    return this.ev(
      'session.moved',
      { location: { directory }, projectID: 'prj_test' },
      { located: false },
    );
  }
  text(msg: string, text: string, ordinal = 0) {
    return this.ev('session.text.ended', { assistantMessageID: msg, ordinal, text });
  }
  toolInput(msg: string, id: string, name: string) {
    return this.ev('session.tool.input.started', { assistantMessageID: msg, id, name });
  }
  toolCalled(msg: string, id: string, input: Record<string, unknown>) {
    return this.ev('session.tool.called', { assistantMessageID: msg, id, input, executed: true });
  }
  toolSuccess(msg: string, id: string, text: string) {
    return this.ev('session.tool.success', {
      assistantMessageID: msg,
      id,
      content: [{ type: 'text', text }],
      executed: true,
    });
  }
  toolFailed(msg: string, id: string, message: string) {
    return this.ev('session.tool.failed', {
      assistantMessageID: msg,
      id,
      error: { type: 'ToolError', message },
      executed: true,
    });
  }

  /** A complete one-step turn with one tool call: the shape of a real "read a file" turn. */
  readTurn(prompt: string, inbox = 'msg_1', msg = 'msg_a1'): HostEvent[] {
    return [
      this.enqueued(inbox, prompt),
      this.started(),
      this.delivered(inbox),
      this.stepStarted(msg),
      this.toolInput(msg, 'call_1', 'read'),
      this.toolCalled(msg, 'call_1', { filePath: 'notes.txt' }),
      this.toolSuccess(msg, 'call_1', 'file contents'),
      this.stepEnded(msg),
      this.stepStarted(`${msg}b`),
      this.text(`${msg}b`, 'The file says hello.'),
      this.stepEnded(`${msg}b`),
      this.succeeded(),
    ];
  }
}
