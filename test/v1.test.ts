import { readFileSync } from 'node:fs';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Destination } from '../src/config.js';
import { Sender } from '../src/export.js';
import { Logger } from '../src/log.js';
import { Capture } from '../src/registry.js';
import { connectV1, type V1Event, v1Logger } from '../src/v1.js';

// Event streams recorded from real OpenCode 1.19.6 runs (prompts are synthetic test text, paths
// replaced), with the time each event reached the plugin.
type Recorded = V1Event & { at: number };
const fixture = (name: string): Recorded[] =>
  readFileSync(new URL(`./fixtures/opencode-1.19.6/${name}.jsonl`, import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Recorded);

const DIR = '/home/user/project';
const ENV = { TRACEROOT_ENABLED: 'true', TRACEROOT_API_KEY: 'k' };

function host(env: Record<string, string> = ENV) {
  const turns: ReadableSpan[][] = [];
  const log: string[] = [];
  let flushes = 0;
  const sender = new (class extends Sender {
    override enqueue(_d: Destination, _t: string, spans: ReadableSpan[]) {
      return turns.push(spans) > 0;
    }
    override async flush() {
      flushes += 1;
    }
  })(new Logger(() => {}));
  const capture = new Capture(env, new Logger((line) => log.push(line)), sender);
  const client = {
    app: { log: async () => true },
    _client: { get: async () => ({ data: { version: '1.19.6' } }) },
  };
  const open = (directory = DIR, options?: Record<string, unknown>) => {
    const hooks = connectV1({ directory, client }, options, capture);
    const play = async (events: Array<V1Event & { at?: number }>) => {
      for (const { at, ...event } of events) {
        vi.setSystemTime(at ?? Date.now() + 10);
        await hooks.event({ event });
      }
    };
    return { ...hooks, play };
  };
  return { turns, log, open, flushes: () => flushes };
}

const attr = (span: ReadableSpan, key: string) => span.attributes[`traceroot.span.${key}`];
const kinds = (spans: ReadableSpan[]) => spans.map((s) => `${attr(s, 'type')} ${s.name}`);
const meta = (span: ReadableSpan) =>
  JSON.parse(String(attr(span, 'metadata'))) as Record<string, unknown>;
const error = (span: ReadableSpan) => span.status.message;

/** OpenCode 1's events for one session, with the shapes of its schema. */
class V1Events {
  private n = 0;
  constructor(readonly sessionID = 'ses_1') {}
  private ev = (type: string, properties: Record<string, unknown>) => ({
    id: `evt_${this.sessionID}_${++this.n}`,
    type,
    properties: { sessionID: this.sessionID, ...properties },
  });
  part = (messageID: string, part: Record<string, unknown>) =>
    this.ev('message.part.updated', {
      part: { id: `prt_${++this.n}`, sessionID: this.sessionID, messageID, ...part },
    });
  busy = () => this.ev('session.status', { status: { type: 'busy' } });
  idle = () => [
    this.ev('session.status', { status: { type: 'idle' } }),
    this.ev('session.idle', {}),
  ];
  error = (name: string, message = 'SECRET') =>
    this.ev('session.error', { error: { name, data: { message } } });
  created = (at: number) =>
    this.ev('session.created', { info: { id: this.sessionID, time: { created: at } } });
  prompt = (id: string, text: string, at = Date.now()) => [
    this.ev('message.updated', {
      info: { id, sessionID: this.sessionID, role: 'user', time: { created: at } },
    }),
    this.part(id, { type: 'text', text }),
  ];
  call = (id: string, more: Record<string, unknown> = {}) =>
    this.ev('message.updated', {
      info: {
        id,
        sessionID: this.sessionID,
        role: 'assistant',
        agent: 'build',
        modelID: 'm',
        providerID: 'p',
        time: { created: Date.now() },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        ...more,
      },
    });
  step = (id: string) => [this.call(id), this.part(id, { type: 'step-start' })];
  done = (id: string, more: Record<string, unknown> = {}) =>
    this.call(id, {
      time: { created: 1, completed: 2 },
      finish: 'stop',
      tokens: { input: 5, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
      ...more,
    });
}

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => void vi.useRealTimers());

describe('recorded OpenCode 1.19.6 sessions', () => {
  it('become one trace per turn, with every model and tool call', async () => {
    const { turns, open } = host();
    await open().play(fixture('tools-and-compaction'));
    const call = 'LLM stand-in-coder';
    expect(turns.map(kinds)).toEqual([
      ['AGENT OpenCode Turn', call, 'TOOL read', call],
      ['AGENT OpenCode Turn', call, 'TOOL read', call],
      ['AGENT OpenCode Turn', call, 'TOOL bash', call],
      ['AGENT OpenCode Turn', call],
    ]);
    const [first, second, , compaction] = turns as [
      ReadableSpan[],
      ReadableSpan[],
      ReadableSpan[],
      ReadableSpan[],
    ];
    expect(attr(first[0]!, 'input')).toBe('[[read=README.md]] A-READ');
    expect(attr(first[0]!, 'output')).toBe('Done A-READ.');
    expect(meta(first[0]!)).toMatchObject({
      host_version: '1.19.6',
      agent: 'build',
      terminal: 'succeeded',
    });
    expect(error(second[2]!)).toContain('File not found');
    expect(meta(compaction[0]!)).toMatchObject({ terminal: 'failed', agent: 'compaction' });
  });

  it("keep the provider's error and count its retries", async () => {
    const { turns, open } = host();
    await open().play(fixture('execution-failed'));
    expect(turns).toHaveLength(1);
    const [root, call] = turns[0]!;
    for (const span of [root!, call!]) expect(error(span)).toContain('stand-in error  B-400');
    expect(meta(root!).terminal).toBe('failed');
    expect(meta(call!).retries).toBe(5);
  });

  it('end a stopped turn after OpenCode completed what it stopped', async () => {
    const { turns, open } = host();
    await open().play(fixture('interrupted-by-user'));
    expect(turns).toHaveLength(2);
    for (const [root] of turns)
      expect(meta(root!)).toMatchObject({ terminal: 'interrupted', interrupted_reason: 'user' });
    expect(attr(turns[0]![2]!, 'output')).toContain('User aborted the command');
    expect(attr(turns[1]![1]!, 'output')).toContain('word1 word2');
  });

  it('add a prompt typed during a turn to that turn, and leave shell mode out', async () => {
    const { turns, open } = host();
    await open().play(fixture('prompt-while-running-and-shell-mode'));
    expect(turns).toHaveLength(1);
    expect(attr(turns[0]![0]!, 'input')).toBe('[[shell=sleep 3]] D-FIRST\n\nD-TYPED [[say=x]]');
    // Each model call shows the prompt it received: the typed one reached the second call.
    const calls = turns[0]!.filter((s) => attr(s, 'type') === 'LLM');
    expect(attr(calls[0]!, 'input')).toBe('[[shell=sleep 3]] D-FIRST');
    expect(JSON.parse(String(attr(calls[1]!, 'input')))).toMatchObject({
      prompt: 'D-TYPED [[say=x]]',
    });
  });

  it('give a subagent its own trace in its own session', async () => {
    const { turns, open } = host();
    await open().play(fixture('subagent'));
    expect(turns).toHaveLength(2);
    expect(new Set(turns.flat().map((s) => s.attributes['traceroot.trace.session_id'])).size).toBe(
      2,
    );
    expect(kinds(turns[1]!)).toContain('TOOL task');
  });

  it('send a turn that OpenCode stops by closing the directory', async () => {
    const { turns, open } = host();
    const project = open();
    await project.play(fixture('closed-while-running'));
    expect(turns).toHaveLength(0);
    await project.dispose();
    expect(turns).toHaveLength(1);
    expect(meta(turns[0]![0]!)).toMatchObject({
      terminal: 'interrupted',
      interrupted_reason: 'shutdown',
    });
  });

  it('contain no text when content capture is off', async () => {
    const { turns, open } = host();
    const project = open(DIR, { captureContent: false });
    for (const name of [
      'tools-and-compaction',
      'execution-failed',
      'interrupted-by-user',
      'subagent',
    ])
      await project.play(fixture(name));
    expect(turns.length).toBeGreaterThan(8);
    expect(JSON.stringify(turns.flat().map((s) => [s.attributes, s.status, s.events]))).not.toMatch(
      /\[\[\w|A-READ|stand-in error|word1|not found|README|aborted the/i,
    );
  });
});

describe('OpenCode 1', () => {
  it('ends a turn whose run breaks off, before the next one starts', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    // The model of the second prompt does not exist: no model call, one idle.
    await open().play([
      ...e.prompt('u1', 'one'),
      e.busy(),
      e.error('UnknownError', 'Model not found'),
      ...e.idle(),
      ...e.prompt('u2', 'two'),
      e.busy(),
      ...e.step('a2'),
      e.done('a2'),
      ...e.idle(),
    ]);
    expect(turns.map((t) => [attr(t[0]!, 'input'), meta(t[0]!).terminal, error(t[0]!)])).toEqual([
      ['one', 'failed', expect.stringContaining('Model not found')],
      ['two', 'succeeded', undefined],
    ]);
  });

  it('marks a turn failed when its second prompt cannot run', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    await open().play([
      ...e.prompt('u1', 'one'),
      e.busy(),
      ...e.step('a1'),
      ...e.prompt('u2', 'two'),
      e.done('a1'),
      e.busy(),
      e.error('UnknownError'),
      ...e.idle(),
    ]);
    expect(turns.map((t) => meta(t[0]!).terminal)).toEqual(['failed']);
  });

  it("does not take another error during a call for the turn's", async () => {
    const { turns, open } = host();
    const e = new V1Events();
    await open().play([
      ...e.prompt('u1', 'one'),
      e.busy(),
      ...e.step('a1'),
      e.error('UnknownError', 'failed to read file'),
      e.done('a1'),
      ...e.idle(),
    ]);
    expect(turns.map((t) => [meta(t[0]!).terminal, error(t[1]!)])).toEqual([
      ['succeeded', undefined],
    ]);
  });

  it('marks the call that overflowed the context, and not the turn that went on after compaction', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    const none = {
      finish: undefined,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    await open().play([
      ...e.prompt('u1', 'one'),
      e.busy(),
      ...e.step('a1'),
      e.error('ContextOverflowError', 'too long'),
      e.done('a1', none),
      e.busy(),
      ...e.step('a2'),
      e.done('a2', { summary: true }),
      e.busy(),
      ...e.step('a3'),
      e.done('a3'),
      ...e.idle(),
    ]);
    const [root, overflowed, ...rest] = turns[0]!;
    expect(error(overflowed!)).toContain('too long');
    expect([root!, ...rest].map(error)).toEqual([undefined, undefined, undefined]);
  });

  it('shows the subagent call of a command, which no model call asked for', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    const task = (state: Record<string, unknown>) =>
      e.part('a1', {
        type: 'tool',
        tool: 'task',
        callID: 'c',
        state: { input: { prompt: 'review' }, time: { start: 1, end: 2 }, ...state },
      });
    const subtask = () => [
      e.prompt('u1', 'ignored')[0]!,
      e.part('u1', { type: 'subtask', prompt: 'review', agent: 'general' }),
      e.busy(),
      e.call('a1'),
      task({ status: 'running' }),
    ];
    await open().play([
      ...subtask(),
      e.done('a1', { finish: 'tool-calls' }),
      task({ status: 'completed', output: 'fine' }),
      e.busy(),
      ...e.step('a2'),
      e.done('a2'),
      ...e.idle(),
      // Stopped by the user while the subagent runs, then one whose agent does not exist: neither has a message error.
      ...subtask(),
      e.done('a1', { finish: 'tool-calls' }),
      task({ status: 'error', error: 'Cancelled' }),
      ...e.idle(),
      ...subtask(),
      e.error('UnknownError', 'Agent not found'),
      ...e.idle(),
    ]);
    expect(turns.map((t) => [meta(t[0]!).terminal, ...kinds(t)])).toEqual([
      ['succeeded', 'AGENT OpenCode Turn', 'LLM m', 'TOOL task'],
      ['interrupted', 'AGENT OpenCode Turn', 'TOOL task'],
      ['failed', 'AGENT OpenCode Turn', 'TOOL task'],
    ]);
    expect(attr(turns[0]![0]!, 'input')).toBe('review');
    expect(turns[0]![2]!.parentSpanContext?.spanId).toBe(turns[0]![0]!.spanContext().spanId);
  });

  it('reports a failure although OpenCode exits before it has completed the call', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    const project = open();
    await project.play([
      ...e.prompt('u1', 'one'),
      e.busy(),
      ...e.step('a1'),
      e.error('APIError', 'bad key'),
      ...e.idle(),
    ]);
    expect(turns).toHaveLength(0);
    await project.dispose();
    expect(turns[0]!.map(error)).toEqual([
      expect.stringContaining('bad key'),
      expect.stringContaining('bad key'),
    ]);
    await project.play([e.done('a1'), ...e.idle()]);
    expect(turns).toHaveLength(1);
  });

  it('does not take the prompts that a fork copies for new ones', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    const now = Date.now();
    await open().play([
      e.created(now),
      ...e.prompt('u1', 'old', now - 9_000),
      ...e.step('a1'),
      e.done('a1'),
      ...e.prompt('u2', 'old and never answered', now - 5_000),
      ...e.prompt('u3', 'new', now + 1),
      e.busy(),
      ...e.step('a3'),
      e.done('a3'),
      ...e.idle(),
    ]);
    expect(turns.map((t) => attr(t[0]!, 'input'))).toEqual(['new']);
  });

  it('keeps a prompt sent right after a stop out of the stopped turn', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    await open().play([
      ...e.prompt('u1', 'one'),
      e.busy(),
      ...e.step('a1'),
      e.error('MessageAbortedError'),
      ...e.idle(),
      ...e.prompt('u2', 'two'),
      e.busy(),
      e.call('a2'),
      e.done('a1', { error: { name: 'MessageAbortedError', data: { message: 'Aborted' } } }),
      e.part('a2', { type: 'step-start' }),
      e.done('a2'),
      ...e.idle(),
    ]);
    expect(turns.map((t) => [attr(t[0]!, 'input'), meta(t[0]!).terminal, kinds(t).length])).toEqual(
      [
        ['one', 'interrupted', 2],
        ['two', 'succeeded', 2],
      ],
    );
  });

  it('does the same when the stopped turn had not reached the model yet', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    await open().play([
      ...e.prompt('u1', 'one'),
      e.busy(),
      e.call('a1'),
      e.error('MessageAbortedError'),
      ...e.idle(),
      ...e.prompt('u2', 'two'),
      e.busy(),
      ...e.step('a2'),
      e.done('a2'),
      ...e.idle(),
    ]);
    expect(turns.map((t) => [attr(t[0]!, 'input'), meta(t[0]!).terminal])).toEqual([
      ['one', 'interrupted'],
      ['two', 'succeeded'],
    ]);
  });

  it('shows a prompt typed before the model answers on the call that received it', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    await open().play([
      ...e.prompt('u1', 'one'),
      e.busy(),
      e.call('a1'),
      // OpenCode has sent a1's request and waits for the first token.
      ...e.prompt('u2', 'two'),
      e.part('a1', { type: 'step-start' }),
      e.done('a1'),
      ...e.step('a2'),
      e.done('a2'),
      e.call('a3'),
      ...e.prompt('u3', 'three'),
      e.part('a3', { type: 'step-start' }),
      e.done('a3'),
      ...e.step('a4'),
      e.done('a4'),
      ...e.idle(),
    ]);
    expect(turns).toHaveLength(1);
    const calls = turns[0]!.filter((s) => attr(s, 'type') === 'LLM');
    expect(calls.map((s) => attr(s, 'input'))).toEqual(['one', 'two', undefined, 'three']);
    expect(attr(turns[0]![0]!, 'input')).toBe('one\n\ntwo\n\nthree');
  });

  it('takes the prompt that OpenCode repeats after a compaction once', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    await open().play([
      ...e.prompt('u1', 'one'),
      e.busy(),
      ...e.step('a1'),
      e.error('ContextOverflowError'),
      e.done('a1'),
      ...e.step('a2'),
      e.done('a2', { summary: true }),
      ...e.prompt('u2', 'one'),
      ...e.prompt('u3', 'typed meanwhile'),
      ...e.step('a3'),
      e.done('a3'),
      ...e.idle(),
    ]);
    expect(turns.map((t) => attr(t[0]!, 'input'))).toEqual(['one\n\ntyped meanwhile']);
  });

  it('leaves shell mode out although a message waits for the next turn, which then gets it', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    const shell = e.part('a1', {
      type: 'tool',
      tool: 'bash',
      callID: 'c',
      state: {
        status: 'completed',
        input: { command: 'ls' },
        output: 'x',
        time: { start: 1, end: 2 },
      },
    });
    await open().play([
      ...e.prompt('u0', 'context'),
      e.busy(),
      e.call('a1'),
      shell,
      e.done('a1'),
      ...e.idle(),
      ...e.prompt('u1', 'one'),
      e.busy(),
      ...e.step('a2'),
      e.done('a2'),
      ...e.idle(),
    ]);
    expect(turns.map((t) => [attr(t[0]!, 'input'), ...kinds(t)])).toEqual([
      ['context\n\none', 'AGENT OpenCode Turn', 'LLM m'],
    ]);
  });

  it('marks a turn failed when OpenCode breaks off before the model call, and interrupted when the user stops it', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    await open().play([
      ...e.prompt('u1', 'one'),
      e.busy(),
      e.call('a1'),
      ...e.idle(),
      ...e.prompt('u2', 'two'),
      e.busy(),
      ...e.idle(),
    ]);
    expect(turns.map((t) => [attr(t[0]!, 'input'), meta(t[0]!).terminal])).toEqual([
      ['one', 'failed'],
      ['two', 'interrupted'],
    ]);
  });

  it('hands a directory over to the instance that OpenCode sets up before it closes the old one', async () => {
    const { turns, open, flushes } = host();
    const e = new V1Events();
    const old = open();
    const both = async (next: typeof old, events: V1Event[]) => {
      for (const x of events) {
        await old.play([x]);
        await next.play([x]);
      }
    };
    await old.play([...e.prompt('u1', 'cut off'), e.busy(), ...e.step('a1')]);
    const next = open();
    const other = new V1Events('ses_2');
    await both(next, [...other.prompt('u2', 'goes on'), other.busy(), ...other.step('a2')]);
    await old.dispose();
    expect(flushes()).toBe(1);
    expect(turns.map((t) => [attr(t[0]!, 'input'), meta(t[0]!).terminal])).toEqual([
      ['cut off', 'interrupted'],
    ]);
    await both(next, [other.done('a2'), ...other.idle()]);
    expect(
      turns.slice(1).map((t) => [attr(t[0]!, 'input'), meta(t[0]!).terminal, ...kinds(t)]),
    ).toEqual([['goes on', 'succeeded', 'AGENT OpenCode Turn', 'LLM m']]);
  });

  it("captures a directory's turns whichever of its two instances OpenCode gives the events to", async () => {
    // `opencode acp` and the terminal UI with `--port` set up two, of which one never gets any.
    for (const active of [0, 1]) {
      const { turns, open } = host();
      const instances = [open(), open()];
      const e = new V1Events();
      await instances[active]!.play([
        ...e.prompt('u1', 'one'),
        e.busy(),
        ...e.step('a1'),
        e.done('a1'),
        ...e.idle(),
        ...e.prompt('u2', 'cut off'),
        e.busy(),
        ...e.step('a2'),
      ]);
      for (const i of instances) await i.dispose();
      expect(turns.map((t) => [attr(t[0]!, 'input'), meta(t[0]!).terminal])).toEqual([
        ['one', 'succeeded'],
        ['cut off', 'interrupted'],
      ]);
    }
  });

  it('marks a turn interrupted when the user stops it while OpenCode waits to retry', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    const retry = {
      ...e.busy(),
      properties: {
        sessionID: e.sessionID,
        status: { type: 'retry', attempt: 1, message: 'overloaded', next: 1 },
      },
    };
    const none = {
      finish: undefined,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    await open().play([
      ...e.prompt('u1', 'one'),
      e.busy(),
      e.call('a1'),
      retry,
      e.done('a1', none),
      ...e.idle(),
    ]);
    expect(turns[0]!.map((s) => s.status.code)).toEqual([2, 2]);
    expect(meta(turns[0]![0]!)).toMatchObject({
      terminal: 'interrupted',
      interrupted_reason: 'user',
    });
  });

  it('sends nothing for a compaction that the user stops before its model call', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    await open().play([
      e.prompt('u1', '')[0]!,
      e.part('u1', { type: 'compaction' }),
      e.busy(),
      e.call('a1', { summary: true }),
      ...e.idle(),
    ]);
    expect(turns).toEqual([]);
  });

  it('does not blame an unrelated error when the directory closes during a call', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    const project = open();
    await project.play([
      ...e.prompt('u1', 'one'),
      e.busy(),
      ...e.step('a1'),
      e.error('UnknownError', 'failed to read file'),
    ]);
    await project.dispose();
    expect(meta(turns[0]![0]!)).toMatchObject({
      terminal: 'interrupted',
      interrupted_reason: 'shutdown',
    });
  });

  it('gives a turn the same trace id in every copy of the plugin', async () => {
    const ids = await Promise.all(
      [0, 1].map(async (skip) => {
        const { turns, open } = host();
        const e = new V1Events();
        const before = new V1Events('ses_before');
        const events = [
          ...e.prompt('u1', 'one'),
          e.busy(),
          ...e.step('a1'),
          e.done('a1'),
          ...e.idle(),
        ];
        await open().play(skip ? events : [...before.prompt('u', 'x'), before.busy(), ...events]);
        return turns[0]![0]!.spanContext().traceId;
      }),
    );
    expect(ids[0]).toBe(ids[1]);
  });

  it('ends the running turn of a session that is deleted', async () => {
    const { turns, open } = host();
    const e = new V1Events();
    const deleted = {
      type: 'session.deleted',
      properties: { sessionID: e.sessionID, info: { id: e.sessionID } },
    };
    await open().play([
      ...e.prompt('u1', 'one'),
      e.busy(),
      ...e.step('a1'),
      deleted,
      ...e.idle(),
      deleted,
    ]);
    expect(turns.map((t) => meta(t[0]!))).toMatchObject([
      { terminal: 'interrupted', interrupted_reason: 'user' },
    ]);
  });

  it('closes one directory without touching the turns of another', async () => {
    const { turns, open } = host();
    const [a, b] = [open('/a'), open('/b', { captureContent: false })];
    const [ea, eb] = [new V1Events('ses_a'), new V1Events('ses_b')];
    await a.play([...ea.prompt('u', 'from a'), ea.busy(), ...ea.step('m')]);
    await b.play([...eb.prompt('u', 'from b'), eb.busy(), ...eb.step('m')]);
    await a.dispose();
    expect(turns.map((t) => [attr(t[0]!, 'input'), meta(t[0]!).terminal])).toEqual([
      ['from a', 'interrupted'],
    ]);
    await b.play([eb.done('m'), ...eb.idle()]);
    expect(turns.map((t) => [attr(t[0]!, 'input'), meta(t[0]!).terminal])).toEqual([
      ['from a', 'interrupted'],
      [undefined, 'succeeded'],
    ]);
  });

  it('captures nothing while tracing is off, and survives events it does not know', async () => {
    const off = host({ ...ENV, TRACEROOT_ENABLED: 'false' });
    await off.open().play(fixture('tools-and-compaction'));
    expect(off.turns).toHaveLength(0);
    const { turns, log, open } = host();
    const bad = [
      null,
      1,
      'x',
      {},
      { sessionID: 1 },
      { sessionID: 's' },
      { sessionID: 's', info: null, part: 1, status: 'busy' },
    ];
    const types = [
      'session.status',
      'session.error',
      'message.updated',
      'message.part.updated',
      'session.deleted',
      'unknown',
    ];
    await open().play([
      ...types.flatMap((type) => bad.map((properties) => ({ type, properties }))),
      ...fixture('subagent'),
    ]);
    expect(turns).toHaveLength(2);
    expect(log).toEqual([]);
  });

  it("writes its log lines to OpenCode's log, and goes on when that fails", async () => {
    const lines: unknown[] = [];
    v1Logger({
      directory: DIR,
      client: { app: { log: async ({ body }) => lines.push(body) } },
    }).warn('x', 'careful');
    expect(lines).toEqual([
      { service: 'traceroot', level: 'warn', message: '[traceroot] careful' },
    ]);
    v1Logger({
      directory: DIR,
      client: {
        app: {
          log: () => {
            throw new Error('gone');
          },
        },
      },
    }).warn('x', 'careful');
  });

  it('captures reasoning parts in order, skips empty ones, and drops them when content capture is off', async () => {
    const scenario = () => {
      const e = new V1Events();
      return [
        ...e.prompt('u1', 'think carefully'),
        e.busy(),
        ...e.step('a1'),
        e.part('a1', { id: 'prt_r1', type: 'reasoning', text: '', time: { start: 1 } }),
        e.part('a1', { id: 'prt_r2', type: 'reasoning', text: '', time: { start: 2 } }),
        e.part('a1', { id: 'prt_empty', type: 'reasoning', text: '', time: { start: 3, end: 4 } }),
        e.part('a1', {
          id: 'prt_r2',
          type: 'reasoning',
          text: 'second thought',
          time: { start: 2, end: 5 },
        }),
        e.part('a1', {
          id: 'prt_r1',
          type: 'reasoning',
          text: 'first thought',
          time: { start: 1, end: 6 },
        }),
        e.part('a1', {
          id: 'prt_t1',
          type: 'text',
          text: 'final answer',
          time: { start: 7, end: 8 },
        }),
        e.done('a1'),
        ...e.step('a2'),
        e.part('a2', {
          id: 'prt_t2',
          type: 'text',
          text: 'plain answer',
          time: { start: 9, end: 10 },
        }),
        e.done('a2'),
        ...e.idle(),
      ];
    };

    const captured = host();
    await captured.open().play(scenario());
    expect(captured.turns).toHaveLength(1);
    const [root, first, second] = captured.turns[0]!;
    expect(JSON.parse(String(attr(first!, 'output')))).toEqual({
      content: 'final answer',
      reasoning: 'first thought\nsecond thought',
    });
    expect(attr(second!, 'output')).toBe('plain answer');
    expect(attr(root!, 'output')).toBe('plain answer');

    const quiet = host();
    await quiet.open(DIR, { captureContent: false }).play(scenario());
    expect(quiet.turns).toHaveLength(1);
    const all = JSON.stringify([
      quiet.log,
      quiet.turns.flat().map((s) => [s.attributes, s.status, s.events]),
    ]);
    expect(all).not.toContain('first thought');
    expect(all).not.toContain('second thought');
    expect(all).not.toContain('final answer');
  });
});
