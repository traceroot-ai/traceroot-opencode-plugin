import { describe, expect, it } from 'vitest';
import { SUBSCRIBED_TYPES, type Turn, TurnAssembler } from '../src/turns.js';
import { Events } from './helpers.js';

function run(events: ReturnType<Events['readTurn']>, assembler = new TurnAssembler()): Turn[] {
  return events.map((e) => assembler.handle(e)).filter((t): t is Turn => t !== undefined);
}

describe('TurnAssembler', () => {
  it('returns one turn per execution with prompt, steps and tools', () => {
    const e = new Events();
    const [turn] = run(e.readTurn('read notes.txt'));
    expect(turn).toBeDefined();
    expect(turn!.prompts).toEqual(['read notes.txt']);
    expect([...turn!.steps.keys()]).toEqual(['msg_a1', 'msg_a1b']);
    const tool = turn!.tools.get('msg_a1:call_1')!;
    expect(tool).toMatchObject({
      name: 'read',
      stepId: 'msg_a1',
      output: 'file contents',
      input: { filePath: 'notes.txt' },
      providerExecuted: true,
    });
    expect(turn!.steps.get('msg_a1b')!.texts.get(0)).toBe('The file says hello.');
    expect(turn!.terminal?.kind).toBe('succeeded');
  });

  it('keys a turn by the durable sequence of execution.started', () => {
    const e = new Events();
    const a = new TurnAssembler();
    const [first] = run(e.readTurn('one', 'm1', 's1'), a);
    const [second] = run(e.readTurn('two', 'm2', 's2'), a);
    expect(first!.key).not.toBe(second!.key);
    expect(second!.prompts).toEqual(['two']);
  });

  it('leaves a prompt delivered into an execution whose start it missed out of the next turn', () => {
    // Tracing turned on while an execution runs: OpenCode delivers a prompt only inside one.
    const e = new Events();
    const a = new TurnAssembler();
    const missed = [
      e.enqueued('q', 'into the running turn'),
      e.delivered('q'),
      e.stepEnded('s'),
      e.succeeded(),
    ];
    expect(run(missed, a)).toEqual([]);
    const [next] = run(e.readTurn('next prompt', 'm2'), a);
    expect(next!.prompts).toEqual(['next prompt']);
  });

  describe('a turn that was already running when the plugin was loaded', () => {
    const rest = (e: Events) => [
      e.stepStarted('m'),
      e.text('m', 'done'),
      e.stepEnded('m'),
      e.succeeded(),
    ];

    it('is joined at its next step, on request, and marked as resumed', () => {
      const e = new Events();
      const a = new TurnAssembler();
      const events = rest(e);
      const turn = events.map((ev) => a.handle(ev, true)).find((t) => t !== undefined)!;
      expect(turn).toMatchObject({
        resumed: true,
        prompts: [],
        key: String(events[0]!.durable!.seq),
      });
      expect(turn.startedAt).toBe(turn.steps.get('m')!.startedAt);
      expect(turn.terminal?.kind).toBe('succeeded');
    });

    it('is not joined otherwise', () => {
      expect(run(rest(new Events()))).toEqual([]);
    });

    it('is not joined in a session that already started or ended a turn', () => {
      for (const before of [
        (e: Events) => e.readTurn('seen'),
        (e: Events) => [e.interrupted('user')],
      ]) {
        const e = new Events();
        const a = new TurnAssembler();
        for (const ev of before(e)) a.handle(ev, true);
        expect(
          rest(e)
            .map((ev) => a.handle(ev, true))
            .filter((t) => t !== undefined),
        ).toEqual([]);
      }
    });
  });

  it('records failure and interruption', () => {
    const e = new Events();
    const a = new TurnAssembler();
    a.handle(e.started());
    expect(a.handle(e.failed('ProviderError', 'bad model', 404))!.terminal).toMatchObject({
      kind: 'failed',
      error: { type: 'ProviderError', message: 'bad model', status: 404 },
    });
    a.handle(e.started());
    expect(a.handle(e.interrupted('user'))!.terminal).toMatchObject({
      kind: 'interrupted',
      reason: 'user',
      synthesized: false,
    });
  });

  it('records failed tools and steps', () => {
    const e = new Events();
    const a = new TurnAssembler();
    for (const ev of [
      e.started(),
      e.stepStarted('m'),
      e.toolInput('m', 'c', 'read'),
      e.toolCalled('m', 'c', {}),
      e.toolFailed('m', 'c', 'File not found: /x'),
      e.stepFailed('m'),
    ])
      a.handle(ev);
    const turn = a.handle(e.succeeded())!;
    expect(turn.tools.get('m:c')!.error).toEqual({
      type: 'ToolError',
      message: 'File not found: /x',
      status: undefined,
    });
    expect(turn.steps.get('m')!.error!.status).toBe(529);
  });

  it('reports open executions as interrupted by shutdown without closing them', () => {
    const e = new Events();
    const a = new TurnAssembler();
    a.handle(e.started());
    a.handle(e.stepStarted('m'));
    const open = a.openTurnsEndedAt(42);
    expect(open).toHaveLength(1);
    expect(open[0]!.terminal).toEqual({
      kind: 'interrupted',
      at: 42,
      reason: 'shutdown',
      synthesized: true,
    });
    a.handle(e.stepEnded('m'));
    const done = a.handle(e.succeeded())!;
    expect(done.key).toBe(open[0]!.key);
    expect(done.terminal?.kind).toBe('succeeded');
    expect(a.openTurnsEndedAt(43)).toHaveLength(0);
  });

  it("keeps an open execution's interim end while nothing happens to it", () => {
    const e = new Events();
    const a = new TurnAssembler();
    a.handle(e.started());
    a.handle(e.stepStarted('m'));
    expect(a.openTurnsEndedAt(1)[0]!.terminal!.at).toBe(1);
    expect(a.openTurnsEndedAt(2)[0]!.terminal!.at).toBe(1);
    a.handle(e.text('m', 'more'));
    expect(a.openTurnsEndedAt(3)[0]!.terminal!.at).toBe(3);
  });

  it('keeps two calls that reuse one call id in different steps', () => {
    const e = new Events();
    const a = new TurnAssembler();
    for (const ev of [
      e.started(),
      e.stepStarted('m1'),
      e.toolInput('m1', 'call_0', 'bash'),
      e.toolCalled('m1', 'call_0', { command: 'false' }),
      e.toolFailed('m1', 'call_0', 'exit 1'),
      e.stepEnded('m1'),
      e.stepStarted('m2'),
      e.toolInput('m2', 'call_0', 'read'),
      e.toolCalled('m2', 'call_0', { filePath: 'a' }),
      e.toolSuccess('m2', 'call_0', 'ok'),
      e.stepEnded('m2'),
    ])
      a.handle(ev);
    const turn = a.handle(e.succeeded())!;
    expect([...turn.tools.values()].map((t) => [t.stepId, t.name, t.error?.type])).toEqual([
      ['m1', 'bash', 'ToolError'],
      ['m2', 'read', undefined],
    ]);
  });

  it("keeps a retried step's first start and its retry count", () => {
    // A retry before any output starts the same step again under the same id.
    const e = new Events();
    const a = new TurnAssembler();
    a.handle(e.started());
    const first = e.stepStarted('m');
    a.handle(first);
    a.handle(e.retry('m'));
    a.handle(e.stepStarted('m'));
    a.handle(e.stepEnded('m'));
    const step = a.handle(e.succeeded())!.steps.get('m')!;
    expect(step.startedAt).toBe((first.data as { started: number }).started);
    expect(step.retries).toBe(1);
    expect(step.tokens?.input).toBe(3);
  });

  it('gives a step started again after a failure its new outcome', () => {
    const e = new Events();
    const a = new TurnAssembler();
    for (const ev of [
      e.started(),
      e.stepStarted('m'),
      e.stepFailed('m'),
      e.stepStarted('m'),
      e.stepEnded('m'),
    ])
      a.handle(ev);
    const step = a.handle(e.succeeded())!.steps.get('m')!;
    expect(step.error).toBeUndefined();
    expect(step.finish).toBe('stop');
    expect(step.tokens?.output).toBe(6);
  });

  it("keeps a finished step's outcome when its start event is delivered again", () => {
    const e = new Events();
    const a = new TurnAssembler();
    const started = e.stepStarted('m');
    for (const ev of [e.started(), started, e.stepEnded('m'), started]) a.handle(ev);
    const step = a.handle(e.succeeded())!.steps.get('m')!;
    expect(step.endedAt).toBeDefined();
    expect(step.tokens?.output).toBe(6);
  });

  it('ignores events outside an execution and events without a session', () => {
    const e = new Events();
    const a = new TurnAssembler();
    expect(a.handle(e.stepStarted('m'))).toBeUndefined();
    expect(
      a.handle({ id: 'x', created: 1, type: 'session.execution.succeeded', data: {} }),
    ).toBeUndefined();
  });

  it('subscribes to session.reasoning.ended and collects non-empty reasoning parts by ordinal', () => {
    expect(SUBSCRIBED_TYPES).toContain('session.reasoning.ended');
    const e = new Events();
    const [turn] = run([
      e.started(),
      e.stepStarted('m'),
      e.reasoning('m', 'second thought', 2),
      e.reasoning('m', '', 1),
      e.reasoning('m', 'first thought', 0),
      e.text('m', 'answer'),
      e.stepEnded('m'),
      e.succeeded(),
    ]);
    expect(turn!.steps.get('m')!.reasoning).toEqual(
      new Map([
        [2, 'second thought'],
        [0, 'first thought'],
      ]),
    );
  });
});
