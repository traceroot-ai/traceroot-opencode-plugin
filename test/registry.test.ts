import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it } from 'vitest';
import type { Destination } from '../src/config.js';
import { Sender } from '../src/export.js';
import type { HostContext, HostEvent } from '../src/host.js';
import { Logger } from '../src/log.js';
import { Capture, RESUBSCRIBE_DELAY_MS } from '../src/registry.js';
import { Events } from './helpers.js';

// Fake host contexts and a recording sender stand in for OpenCode and TraceRoot here.

class RecordingSender extends Sender {
  readonly sent: Array<{ destination: Destination; traceId: string; spans: ReadableSpan[] }> = [];
  flushes = 0;
  waits: number[] = [];
  /** Set to make flush() wait, like a slow TraceRoot. */
  held?: Promise<void>;
  constructor() {
    super(new Logger(() => {}));
  }
  override enqueue(destination: Destination, traceId: string, spans: ReadableSpan[]): boolean {
    this.sent.push({ destination, traceId, spans });
    return true;
  }
  override async flush(ms: number): Promise<void> {
    this.flushes += 1;
    this.waits.push(ms);
    await this.held;
  }
}

/** A host context whose event stream the test feeds by hand. */
function fakeContext(directory: string, options: Record<string, unknown> = {}) {
  type Subscription = {
    push: (e: HostEvent) => void;
    end: () => void;
    ended: boolean;
    signal: AbortSignal;
  };
  const subscriptions: Subscription[] = [];
  const context: HostContext = {
    app: { version: '2.5.0' },
    location: { directory },
    options,
    event: {
      subscribe: ({ signal }) => {
        const queue: HostEvent[] = [];
        let wake: (() => void) | undefined;
        const sub: Subscription = {
          push: (e) => (queue.push(e), wake?.()),
          // The host closing the stream on its own, without our abort.
          end: () => ((sub.ended = true), wake?.()),
          ended: false,
          signal,
        };
        subscriptions.push(sub);
        return {
          async *[Symbol.asyncIterator]() {
            while (!signal.aborted && !sub.ended) {
              if (queue.length === 0)
                await new Promise<void>((r) => {
                  wake = r;
                  signal.addEventListener('abort', () => r(), { once: true });
                });
              while (queue.length > 0) yield queue.shift()!;
            }
          },
        };
      },
    },
  };
  return {
    context,
    subscriptions,
    live: () => subscriptions.filter((s) => !s.signal.aborted && !s.ended),
  };
}

const env = {
  TRACEROOT_ENABLED: 'true',
  TRACEROOT_API_KEY: 'k',
  TRACEROOT_HOST_URL: 'http://localhost:8000',
};
const tick = () => new Promise((r) => setTimeout(r, 5));
const contentOf = (spans: ReadableSpan[]) => JSON.stringify(spans.map((s) => s.attributes));

describe('Capture', () => {
  it('subscribes once per directory however many instances are set up, and exports each turn once', async () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    const instances = [fakeContext('/a'), fakeContext('/a'), fakeContext('/a'), fakeContext('/a')];
    for (const i of instances) capture.register(i.context);
    expect(instances.flatMap((i) => i.live())).toHaveLength(1);
    // If the host delivered every event to every instance, deduplication still keeps one copy.
    const events = new Events('ses_1', '/a').readTurn('hi');
    for (const e of events) for (const _instance of instances) capture.handle(e);
    expect(sender.sent).toHaveLength(1);
  });

  it("applies each directory's own settings", async () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    const a = fakeContext('/a', { captureContent: true });
    const b = fakeContext('/b', { captureContent: false });
    const c = fakeContext('/c', { enabled: false });
    for (const x of [a, b, c]) capture.register(x.context);
    expect(c.live()).toHaveLength(0);
    for (const e of new Events('ses_a', '/a').readTurn('SENTINEL-A')) a.live()[0]!.push(e);
    for (const e of new Events('ses_b', '/b').readTurn('SENTINEL-B')) b.live()[0]!.push(e);
    for (const e of new Events('ses_c', '/c').readTurn('SENTINEL-C')) capture.handle(e);
    await tick();
    expect(sender.sent.map((s) => s.spans[0]!.attributes['traceroot.trace.session_id'])).toEqual([
      'ses_a',
      'ses_b',
    ]);
    expect(contentOf(sender.sent[0]!.spans)).toContain('SENTINEL-A');
    expect(contentOf(sender.sent[1]!.spans)).not.toContain('SENTINEL-B');
  });

  it("handles an event once although every directory's subscription delivers it", async () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    const [a, b] = [fakeContext('/a'), fakeContext('/b')];
    capture.register(a.context);
    capture.register(b.context);
    const events = new Events('ses_1', '/a').readTurn('hi');
    for (const c of [a, b]) {
      for (const e of events) c.live()[0]!.push(e);
      await tick(); // the second subscription delivers the whole turn later
    }
    expect(sender.sent).toHaveLength(1);
  });

  it('does not capture a session whose directory is unknown', () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext('/a').context);
    for (const e of new Events('ses_x', '/elsewhere').readTurn('hi')) capture.handle(e);
    expect(sender.sent).toHaveLength(0);
  });

  it('subscribes nothing without a key or when disabled', () => {
    for (const e of [{ TRACEROOT_ENABLED: 'true' }, { ...env, TRACEROOT_ENABLED: 'false' }]) {
      const ctx = fakeContext('/a', { enabled: true });
      new Capture(e, new Logger(() => {}), new RecordingSender()).register(ctx.context);
      expect(ctx.live()).toHaveLength(0);
    }
  });

  it('hands the subscription to another instance and flushes when the last one is cleaned up', async () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    const one = fakeContext('/a');
    const two = fakeContext('/a');
    const cleanOne = capture.register(one.context);
    const cleanTwo = capture.register(two.context);
    await cleanOne();
    expect(two.live()).toHaveLength(1);
    const e = new Events('ses_1', '/a');
    for (const ev of [e.enqueued('m', 'hi'), e.started(), e.delivered('m'), e.stepStarted('s')])
      two.live()[0]!.push(ev);
    await tick();
    expect(sender.flushes).toBe(0);
    await cleanTwo();
    expect(sender.flushes).toBe(1);
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]!.spans[0]!.status.message).toBe('interrupted: shutdown');
  });

  it('never sends the key or host from plugin options', () => {
    const sender = new RecordingSender();
    const lines: string[] = [];
    const capture = new Capture(env, new Logger((l) => lines.push(l)), sender);
    capture.register(
      fakeContext('/a', { apiKey: 'repo-key', hostUrl: 'http://evil.test' }).context,
    );
    for (const e of new Events('ses_1', '/a').readTurn('hi')) capture.handle(e);
    expect(sender.sent[0]!.destination).toEqual({ apiKey: 'k', hostUrl: 'http://localhost:8000' });
    expect(lines.join('\n')).toContain('ignored plugin option(s) apiKey, hostUrl');
    expect(lines.join('\n')).not.toContain('repo-key');
  });

  it('survives malformed events', () => {
    const capture = new Capture(env, new Logger(() => {}), new RecordingSender());
    capture.register(fakeContext('/a').context);
    expect(() => capture.handle(null as unknown as HostEvent)).not.toThrow();
    expect(() =>
      capture.handle({ id: 'e', created: 1, type: 'session.step.ended', data: 7 }),
    ).not.toThrow();
  });

  describe('across a plugin reload', () => {
    // OpenCode awaits the old instance's cleanup, then sets the plugin up again in the same process.
    function setup(now: () => number = Date.now) {
      const sender = new RecordingSender();
      return { sender, capture: new Capture(env, new Logger(() => {}), sender, now) };
    }
    const statusOf = (spans: ReadableSpan[]) => spans[0]!.status.message;
    const outputOf = (spans: ReadableSpan[]) => spans[0]!.attributes['traceroot.span.output'];
    const opening = (e: Events) => [
      e.enqueued('m', 'hi'),
      e.started(),
      e.delivered('m'),
      e.stepStarted('s'),
    ];
    const ending = (e: Events) => [e.text('s', 'done'), e.stepEnded('s'), e.succeeded()];

    it('sends a running turn as interrupted, then complete under the same trace id', async () => {
      const { sender, capture } = setup();
      const cleanup = capture.register(fakeContext('/a').context);
      const e = new Events('ses_r', '/a');
      for (const ev of opening(e)) capture.handle(ev);
      await cleanup();
      expect(sender.flushes).toBe(1);
      capture.register(fakeContext('/a').context);
      for (const ev of ending(e)) capture.handle(ev);
      expect(sender.sent.map((s) => statusOf(s.spans))).toEqual([
        'interrupted: shutdown',
        undefined,
      ]);
      expect(sender.sent[1]!.traceId).toBe(sender.sent[0]!.traceId);
      expect(outputOf(sender.sent[1]!.spans)).toBe('done');
      for (const s of sender.sent) {
        expect(
          JSON.parse(String(s.spans[0]!.attributes['traceroot.span.metadata'])).host_version,
        ).toBe('2.5.0');
      }
    });

    it("counts the time spent building running turns towards the cleanup's wait", async () => {
      const { sender, capture } = setup();
      const enqueue = sender.enqueue.bind(sender);
      sender.enqueue = (...args) => {
        for (const until = performance.now() + 50; performance.now() < until;); // a slow CPU
        return enqueue(...args);
      };
      const clean = capture.register(fakeContext('/a').context);
      for (const s of ['ses_1', 'ses_2'])
        for (const ev of opening(new Events(s, '/a'))) capture.handle(ev);
      await clean();
      expect(sender.waits[0]).toBeLessThanOrEqual(1_800);
    });

    it('stops debug logging when a reload turns it off', async () => {
      const lines: string[] = [];
      const capture = new Capture(env, new Logger((l) => lines.push(l)), new RecordingSender());
      const other = capture.register(fakeContext('/b').context);
      const clean = capture.register(fakeContext('/a', { debug: true }).context);
      expect(lines.length).toBeGreaterThan(0);
      await clean();
      lines.length = 0;
      capture.register(fakeContext('/a').context);
      expect(lines).toEqual([]);
      await other();
    });

    it('sends a turn that ends while the cleanup waits for sends', async () => {
      const { sender, capture } = setup();
      let release = () => {};
      sender.held = new Promise((r) => (release = r));
      const a = fakeContext('/a');
      const clean = capture.register(a.context);
      const e = new Events('ses_gap', '/a');
      for (const ev of opening(e)) a.live()[0]!.push(ev);
      await tick();
      const cleaning = clean();
      await tick();
      for (const ev of ending(e)) a.live()[0]!.push(ev);
      await tick();
      expect(sender.sent.map((s) => statusOf(s.spans))).toEqual([
        'interrupted: shutdown',
        undefined,
      ]);
      release();
      await cleaning;
      expect(a.live()).toHaveLength(0);
    });

    it('sends a turn that ends during the cleanup although no event named its directory', async () => {
      // The session's directory decides then, also when another directory is set up meanwhile.
      const { sender, capture } = setup();
      let release = () => {};
      sender.held = new Promise((r) => (release = r));
      const clean = capture.register(fakeContext('/a').context);
      const e = new Events('ses_unlocated', '/a');
      capture.handle(e.created());
      const cleaning = clean();
      capture.register(fakeContext('/b').context);
      for (const ev of [e.started(), e.interrupted('user')]) capture.handle(ev);
      release();
      await cleaning;
      expect(sender.sent.map((s) => statusOf(s.spans))).toEqual(['interrupted: user']);
    });

    it("keeps capturing a directory set up while another one's cleanup waits for sends", async () => {
      const { sender, capture } = setup();
      let release = () => {};
      sender.held = new Promise((r) => (release = r));
      const cleaning = capture.register(fakeContext('/a').context)();
      const b = fakeContext('/b');
      capture.register(b.context);
      release();
      await cleaning;
      for (const ev of new Events('ses_b', '/b').readTurn('hi')) b.live()[0]!.push(ev);
      await tick();
      expect(sender.sent).toHaveLength(1);
    });

    it('sends an unchanged running turn again at a later cleanup, with the same end', async () => {
      // The earlier interrupted version may not have been delivered; a later end would lengthen the turn.
      let now = 1_800_000_010_000;
      const { sender, capture } = setup(() => now);
      const clean1 = capture.register(fakeContext('/a').context);
      for (const ev of opening(new Events('ses_idle', '/a'))) capture.handle(ev);
      await clean1();
      const clean2 = capture.register(fakeContext('/a').context);
      now += 60_000;
      await clean2();
      expect(sender.sent).toHaveLength(2);
      expect(sender.sent[1]!.traceId).toBe(sender.sent[0]!.traceId);
      expect(sender.sent[1]!.spans[0]!.endTime).toEqual(sender.sent[0]!.spans[0]!.endTime);
    });

    it('captures a running turn to its end when the reload turns tracing off, then stops listening', async () => {
      const { sender, capture } = setup();
      const clean1 = capture.register(fakeContext('/a').context);
      const e = new Events('ses_off', '/a');
      for (const ev of opening(e)) capture.handle(ev);
      await clean1();
      const a2 = fakeContext('/a', { enabled: false });
      const clean2 = capture.register(a2.context);
      expect(a2.live()).toHaveLength(1);
      for (const ev of ending(e)) a2.live()[0]!.push(ev);
      await tick();
      expect(sender.sent.map((s) => statusOf(s.spans))).toEqual([
        'interrupted: shutdown',
        undefined,
      ]);
      expect(a2.live()).toHaveLength(0);
      // The next turn there is not captured, and nothing is sent again at the next cleanup.
      for (const ev of e.readTurn('next', 'm2')) capture.handle(ev);
      await clean2();
      expect(sender.sent).toHaveLength(2);
    });

    it('completes a turn that kept running while the plugin was away, even for more than a second', async () => {
      // A slow reload (for example OpenCode installing a changed plugin version) misses no event:
      // the durable sequence of the first event after the gap continues the running turn's, so the
      // turn is kept and marked as it ended, not interrupted.
      async function completedAfter(awayMs: number) {
        let now = 1_800_000_010_000;
        const { sender, capture } = setup(() => now);
        const clean = capture.register(fakeContext('/a').context);
        const e = new Events('ses_away', '/a');
        for (const ev of opening(e)) capture.handle(ev);
        await clean();
        now += awayMs;
        capture.register(fakeContext('/a').context);
        for (const ev of ending(e)) capture.handle(ev);
        return sender.sent.map((s) => statusOf(s.spans));
      }
      expect(await completedAfter(1_000)).toEqual(['interrupted: shutdown', undefined]);
      expect(await completedAfter(1_001)).toEqual(['interrupted: shutdown', undefined]);
      expect(await completedAfter(20_000)).toEqual(['interrupted: shutdown', undefined]);
    });

    it('drops a turn whose events were missed during a long gap, logs it, and keeps the next turn apart', async () => {
      let now = 1_800_000_010_000;
      const lines: string[] = [];
      const sender = new RecordingSender();
      const capture = new Capture(env, new Logger((l) => lines.push(l)), sender, () => now);
      const clean = capture.register(fakeContext('/a').context);
      const e = new Events('ses_missed', '/a');
      for (const ev of opening(e)) capture.handle(ev);
      await clean();
      // While nothing listened, the turn ended and its last events were never delivered.
      e.text('s', 'lost');
      e.stepEnded('s');
      e.succeeded();
      now += 5_000;
      capture.register(fakeContext('/a').context);
      for (const ev of e.readTurn('next', 'm2', 's2')) capture.handle(ev);
      // Only the interim interrupted version of the first turn, then the next turn complete:
      // the dropped turn never absorbs the next turn's events.
      expect(sender.sent.map((s) => statusOf(s.spans))).toEqual([
        'interrupted: shutdown',
        undefined,
      ]);
      expect(outputOf(sender.sent[1]!.spans)).toBe('The file says hello.');
      expect(lines.filter((l) => l.includes('dropped'))).toHaveLength(1);
      expect(lines.join('\n')).toContain('ses_missed');
    });

    it('logs a dropped turn that is never sent, when another directory kept the plugin loaded with tracing off', async () => {
      let now = 1_800_000_010_000;
      const lines: string[] = [];
      const sender = new RecordingSender();
      const capture = new Capture(env, new Logger((l) => lines.push(l)), sender, () => now);
      const cleanOther = capture.register(fakeContext('/b', { enabled: false }).context);
      const clean = capture.register(fakeContext('/a').context);
      const e = new Events('ses_elsewhere', '/a');
      for (const ev of opening(e)) capture.handle(ev);
      await clean();
      e.succeeded();
      e.started();
      now += 5_000;
      capture.register(fakeContext('/a').context);
      for (const ev of [e.delivered('m3'), e.stepStarted('s2'), e.stepEnded('s2'), e.succeeded()])
        capture.handle(ev);
      await cleanOther();
      // The turn was never sent (the cleanup was not the last one), but dropping it is logged.
      expect(sender.sent).toHaveLength(0);
      expect(lines.filter((l) => l.includes('dropped'))).toHaveLength(1);
      expect(lines.join('\n')).toContain('ses_elsewhere');
    });

    describe("when the plugin is removed during a turn and added back during the session's next one", () => {
      async function run(options: { back: Record<string, unknown>; otherDirectory?: boolean }) {
        let now = 1_800_000_010_000;
        const { sender, capture } = setup(() => now);
        // Another directory's instance, with tracing off, stays loaded but does not listen.
        const cleanOther = options.otherDirectory
          ? capture.register(fakeContext('/b', { enabled: false }).context)
          : undefined;
        const a = fakeContext('/a');
        const clean = capture.register(a.context);
        const e = new Events('ses_removed', '/a');
        for (const ev of opening(e)) a.live()[0]!.push(ev);
        await tick();
        await clean();
        const sentAtRemoval = sender.sent.length;

        // Nothing listens while the first turn ends and the next one starts.
        e.succeeded();
        e.started();
        now += 5_000;
        const back = fakeContext('/a', options.back);
        const cleanBack = capture.register(back.context);
        const listening = back.live().length;
        for (const ev of [
          e.enqueued('m3', 'SECRET'),
          e.delivered('m3'),
          e.stepStarted('s2'),
          e.text('s2', 'answer'),
          e.stepEnded('s2'),
          e.succeeded(),
        ])
          capture.handle(ev);
        await cleanBack();
        await cleanOther?.();
        return { listening, later: sender.sent.slice(sentAtRemoval) };
      }

      it("does not take the next turn's events", async () => {
        expect((await run({ back: {} })).later).toHaveLength(0);
      });

      it('keeps nothing subscribed and sends nothing when it comes back with tracing off', async () => {
        expect(await run({ back: { enabled: false } })).toEqual({ listening: 0, later: [] });
      });

      it('does the same while another directory keeps the plugin loaded with tracing off', async () => {
        expect((await run({ back: {}, otherDirectory: true })).later).toHaveLength(0);
        expect(await run({ back: { enabled: false }, otherDirectory: true })).toEqual({
          listening: 0,
          later: [],
        });
      });
    });
  });

  describe('a turn that OpenCode resumes at its start, before it loads the plugin', () => {
    const rest = (e: Events) => [
      e.stepStarted('s'),
      e.text('s', 'SECRET'),
      e.stepEnded('s'),
      e.succeeded(),
    ];
    function setup(uptime = 59) {
      const sender = new RecordingSender();
      return {
        sender,
        capture: new Capture(env, new Logger(() => {}), sender, Date.now, () => uptime),
      };
    }
    const metadataOf = (spans: ReadableSpan[]) =>
      JSON.parse(String(spans[0]!.attributes['traceroot.span.metadata']));

    it("is sent from its next model call on, marked as resumed, with its directory's settings", () => {
      const { sender, capture } = setup();
      capture.register(fakeContext('/a').context);
      capture.register(fakeContext('/b', { captureContent: false }).context);
      for (const directory of ['/a', '/b'])
        for (const ev of rest(new Events(`ses_${directory}`, directory))) capture.handle(ev);
      expect(sender.sent.map((s) => s.spans.length)).toEqual([2, 2]);
      for (const s of sender.sent)
        expect(metadataOf(s.spans)).toMatchObject({
          resumed_after_restart: true,
          terminal: 'succeeded',
        });
      expect(contentOf(sender.sent[0]!.spans)).toContain('SECRET');
      expect(contentOf(sender.sent[1]!.spans)).not.toContain('SECRET');
    });

    it('is sent as interrupted when OpenCode closes again', async () => {
      const { sender, capture } = setup();
      const clean = capture.register(fakeContext('/a').context);
      capture.handle(new Events('ses_1', '/a').stepStarted('s'));
      await clean();
      expect(metadataOf(sender.sent[0]!.spans)).toMatchObject({
        resumed_after_restart: true,
        interrupted_reason: 'shutdown',
      });
    });

    it("leaves the session's next turn unmarked", () => {
      const { sender, capture } = setup();
      capture.register(fakeContext('/a').context);
      const e = new Events('ses_1', '/a');
      for (const ev of [...rest(e), ...e.readTurn('next', 'm2', 's2')]) capture.handle(ev);
      expect(sender.sent.map((s) => metadataOf(s.spans).resumed_after_restart)).toEqual([
        true,
        undefined,
      ]);
    });

    // In each of these the plugin may have missed the start for another reason: tracing was off or the plugin not there.
    it.each<[string, (capture: Capture) => void | Promise<void>, number?]>([
      [
        'the plugin is added to an OpenCode that has been running',
        (c) => void c.register(fakeContext('/a').context),
        61,
      ],
      [
        'tracing is turned on in the options',
        async (c) => {
          await c.register(fakeContext('/a', { enabled: false }).context)();
          c.register(fakeContext('/a').context);
        },
      ],
      [
        'tracing is turned on before the old instance is gone',
        async (c) => {
          const clean = c.register(fakeContext('/a', { enabled: false }).context);
          c.register(fakeContext('/a').context);
          await clean();
        },
      ],
      [
        'the plugin was removed and added back',
        async (c) => {
          await c.register(fakeContext('/a').context)();
          c.register(fakeContext('/a').context);
        },
      ],
      [
        'tracing is on in another directory only',
        (c) => {
          c.register(fakeContext('/a', { enabled: false }).context);
          c.register(fakeContext('/b').context);
        },
      ],
    ])('is not assumed when %s', async (_, prepare, uptime) => {
      const { sender, capture } = setup(uptime);
      await prepare(capture);
      for (const ev of rest(new Events('ses_1', '/a'))) capture.handle(ev);
      expect(sender.sent).toHaveLength(0);
    });

    it('is not assumed when the session moves here from a directory that does not trace', () => {
      const { sender, capture } = setup();
      capture.register(fakeContext('/a').context);
      // The turn started in /off, where the plugin is not installed, and runs a command there when it moves.
      const e = new Events('ses_1', '/off');
      for (const ev of [e.toolSuccess('s0', 'c', 'SECRET'), e.moved('/a'), ...rest(e)])
        capture.handle(ev);
      expect(sender.sent).toHaveLength(0);
    });

    it('is not assumed after OpenCode ended the event stream', async () => {
      const { sender, capture } = setup();
      const a = fakeContext('/a');
      capture.register(a.context);
      a.live()[0]!.end();
      await new Promise((r) => setTimeout(r, RESUBSCRIBE_DELAY_MS + 50));
      expect(a.live()).toHaveLength(1);
      for (const ev of rest(new Events('ses_1', '/a'))) capture.handle(ev);
      expect(sender.sent).toHaveLength(0);
    });
  });

  it("learns a session's directory from session.created", () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext('/a').context);
    const e = new Events('ses_c', '/a');
    capture.handle({
      id: 'created',
      created: 1,
      type: 'session.created',
      data: { sessionID: 'ses_c', location: { directory: '/a' } },
    });
    // Without envelope locations, only session.created can say where the session runs.
    for (const ev of e.readTurn('hi')) capture.handle({ ...ev, location: undefined });
    expect(sender.sent).toHaveLength(1);
  });

  it("applies the new directory's settings to a session moved there", () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext('/a', { captureContent: true }).context);
    capture.register(fakeContext('/b', { captureContent: false }).context);
    capture.register(fakeContext('/c', { enabled: false }).context);
    const e = new Events('ses_m', '/a');
    for (const ev of [e.created(), ...e.readTurn('SENTINEL-1', 'm1', 's1')]) capture.handle(ev);
    capture.handle(e.moved('/b'));
    for (const ev of e.readTurn('SENTINEL-2', 'm2', 's2')) capture.handle(ev);
    capture.handle(e.moved('/c'));
    for (const ev of e.readTurn('SENTINEL-3', 'm3', 's3')) capture.handle(ev);
    expect(sender.sent).toHaveLength(2);
    expect(contentOf(sender.sent[0]!.spans)).toContain('SENTINEL-1');
    expect(contentOf(sender.sent[1]!.spans)).not.toContain('SENTINEL-2');
  });

  it("uses a session's latest directory for a turn that names none", () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext('/a').context);
    capture.register(fakeContext('/b', { captureContent: false }).context);
    const e = new Events('ses_moved_idle', '/a');
    for (const ev of [...e.readTurn('in a'), e.moved('/b'), e.started(), e.interrupted('user')])
      capture.handle(ev);
    const captured = sender.sent.map(
      (s) => JSON.parse(String(s.spans[0]!.attributes['traceroot.span.metadata'])).content_captured,
    );
    expect(captured).toEqual([true, false]);
  });

  it("keeps a session's directory when another session's run enqueues work for it", () => {
    // OpenCode can admit an inbox item for a session from another session's run; that event
    // carries the other run's directory, not the session's own.
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext('/a', { captureContent: true }).context);
    capture.register(fakeContext('/b', { captureContent: false }).context);
    const e = new Events('ses_k', '/b');
    capture.handle(e.created());
    const [enqueued, ...rest] = e.readTurn('SENTINEL-K');
    capture.handle({ ...enqueued!, location: { directory: '/a' } });
    for (const ev of rest) capture.handle(ev);
    expect(sender.sent).toHaveLength(1);
    expect(contentOf(sender.sent[0]!.spans)).not.toContain('SENTINEL-K');
  });

  it('uses the directory a turn runs in when its session.moved was missed', () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext('/a', { captureContent: true }).context);
    capture.register(fakeContext('/b', { captureContent: false }).context);
    capture.register(fakeContext('/c', { enabled: false }).context);
    const e = new Events('ses_x', '/a');
    for (const ev of [e.created(), ...e.readTurn('SENTINEL-1', 'm1', 's1')]) capture.handle(ev);
    e.directory = '/b'; // moved without the plugin seeing session.moved
    for (const ev of e.readTurn('SENTINEL-2', 'm2', 's2')) capture.handle(ev);
    e.directory = '/c';
    for (const ev of e.readTurn('SENTINEL-3', 'm3', 's3')) capture.handle(ev);
    expect(sender.sent).toHaveLength(2);
    expect(contentOf(sender.sent[1]!.spans)).not.toContain('SENTINEL-2');
  });

  it("uses the directory a turn runs in when the first event seen came from another session's run", () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext('/a', { captureContent: true }).context);
    capture.register(fakeContext('/b', { captureContent: false }).context);
    const e = new Events('ses_y', '/b');
    const [enqueued, ...rest] = e.readTurn('SENTINEL-Y');
    capture.handle({ ...enqueued!, location: { directory: '/a' } });
    for (const ev of rest) capture.handle(ev);
    expect(sender.sent).toHaveLength(1);
    expect(contentOf(sender.sent[0]!.spans)).not.toContain('SENTINEL-Y');
  });

  describe('a turn during which its session moves', () => {
    function run(
      order: 'moved-mid-turn' | 'moved-first',
      target: Record<string, unknown> | undefined,
    ) {
      const sender = new RecordingSender();
      const capture = new Capture(env, new Logger(() => {}), sender);
      capture.register(fakeContext('/a', { captureContent: true }).context);
      if (target) capture.register(fakeContext('/w', target).context);
      const e = new Events('ses_w', '/a');
      capture.handle(e.created());
      const enqueued = e.enqueued('m', 'SENTINEL-PROMPT');
      if (order === 'moved-mid-turn') {
        for (const ev of [enqueued, e.started(), e.delivered('m')]) capture.handle(ev);
        capture.handle(e.moved('/w'));
      } else {
        // The same events with session.moved first: the result must not depend on the order.
        capture.handle(enqueued);
        capture.handle(e.started());
        capture.handle(e.moved('/w'));
        capture.handle({ ...e.delivered('m'), location: { directory: '/a' } });
      }
      for (const ev of [
        e.stepStarted('s'),
        e.text('s', 'SENTINEL-TEXT'),
        e.stepEnded('s'),
        e.succeeded(),
      ])
        capture.handle(ev);
      return sender.sent;
    }

    for (const order of ['moved-mid-turn', 'moved-first'] as const) {
      it(`gets the stricter of the two directories' settings (${order})`, () => {
        const sent = run(order, { captureContent: false });
        expect(sent).toHaveLength(1);
        expect(contentOf(sent[0]!.spans)).not.toMatch(/SENTINEL/);
      });
      it(`is not sent when it moves to a directory with tracing off (${order})`, () => {
        expect(run(order, { enabled: false })).toHaveLength(0);
      });
      it(`is not sent when it moves to a directory the plugin does not run in (${order})`, () => {
        expect(run(order, undefined)).toHaveLength(0);
      });
    }

    it('keeps its settings when it stays in one directory', () => {
      const sent = run('moved-mid-turn', { captureContent: true });
      expect(contentOf(sent[0]!.spans)).toContain('SENTINEL-TEXT');
    });

    it("is sent with the new directory's settings when the plugin is set up there after the move", () => {
      // OpenCode starts the destination's plugins in the background, so session.moved can come first.
      for (const target of [{ captureContent: true }, { captureContent: false }]) {
        const sender = new RecordingSender();
        const capture = new Capture(env, new Logger(() => {}), sender);
        capture.register(fakeContext('/a', { captureContent: true }).context);
        const e = new Events('ses_late', '/a');
        for (const ev of [
          e.created(),
          e.enqueued('m', 'SENTINEL-PROMPT'),
          e.started(),
          e.delivered('m'),
          e.moved('/w'),
        ])
          capture.handle(ev);
        capture.register(fakeContext('/w', target).context);
        for (const ev of [
          e.stepStarted('s'),
          e.text('s', 'SENTINEL-TEXT'),
          e.stepEnded('s'),
          e.succeeded(),
        ])
          capture.handle(ev);
        expect(sender.sent).toHaveLength(1);
        expect(contentOf(sender.sent[0]!.spans).includes('SENTINEL')).toBe(target.captureContent);
      }
    });

    for (const order of ['old instance cleaned up first', 'new instance set up first'] as const) {
      it(`keeps the settings the plugin first had in the new directory through a reload there (${order})`, async () => {
        // The plugin is set up after the move with content or tracing off, then reloaded with
        // default options before the session's next event.
        const targets: Array<Record<string, unknown>> = [
          { captureContent: false },
          { enabled: false },
        ];
        for (const target of targets) {
          const sender = new RecordingSender();
          const capture = new Capture(env, new Logger(() => {}), sender);
          capture.register(fakeContext('/a', { captureContent: true }).context);
          const e = new Events('ses_late_reload', '/a');
          for (const ev of [
            e.created(),
            e.enqueued('m', 'SENTINEL-PROMPT'),
            e.started(),
            e.delivered('m'),
            e.moved('/w'),
          ])
            capture.handle(ev);
          const clean = capture.register(fakeContext('/w', target).context);
          if (order === 'old instance cleaned up first') {
            await clean();
            capture.register(fakeContext('/w').context);
          } else {
            capture.register(fakeContext('/w').context);
            await clean();
          }
          for (const ev of [
            e.stepStarted('s'),
            e.text('s', 'SENTINEL-TEXT'),
            e.stepEnded('s'),
            e.succeeded(),
          ])
            capture.handle(ev);
          const sent = sender.sent.map((s) => contentOf(s.spans));
          expect(sent).toHaveLength(target.enabled === false ? 0 : 1);
          expect(sent.join()).not.toMatch(/SENTINEL/);
        }
      });
    }

    it('is not sent when it started where the plugin does not run', () => {
      const sender = new RecordingSender();
      const capture = new Capture(env, new Logger(() => {}), sender);
      capture.register(fakeContext('/w', { captureContent: true }).context);
      const e = new Events('ses_untraced', '/u');
      for (const ev of [
        e.created(),
        e.enqueued('m', 'SENTINEL-PROMPT'),
        e.started(),
        e.delivered('m'),
        e.moved('/w'),
      ])
        capture.handle(ev);
      for (const ev of [
        e.stepStarted('s'),
        e.text('s', 'SENTINEL-TEXT'),
        e.stepEnded('s'),
        e.succeeded(),
      ])
        capture.handle(ev);
      expect(sender.sent).toHaveLength(0);
    });

    it('is sent when the move is published during a reload', async () => {
      const sender = new RecordingSender();
      const capture = new Capture(env, new Logger(() => {}), sender);
      let release = () => {};
      sender.held = new Promise((r) => (release = r));
      const cleaning = capture.register(fakeContext('/a').context);
      const e = new Events('ses_reload', '/a');
      for (const ev of [e.created(), e.enqueued('m', 'hi'), e.started(), e.delivered('m')])
        capture.handle(ev);
      const cleaned = cleaning();
      capture.handle(e.moved('/w'));
      release();
      await cleaned;
      capture.register(fakeContext('/a').context);
      capture.register(fakeContext('/w').context);
      for (const ev of [e.stepStarted('s'), e.stepEnded('s'), e.succeeded()]) capture.handle(ev);
      expect(sender.sent.at(-1)!.spans[0]!.status.message).toBeUndefined();
    });
  });

  it('sends a running turn whose session the directory map has since forgotten', () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext('/a').context);
    const e = new Events('ses_long', '/a');
    const turn = e.readTurn('hi');
    const end = turn.pop()!;
    for (const ev of turn) capture.handle(ev);
    for (let i = 0; i < 4_200; i++) {
      capture.handle({
        id: `created_${i}`,
        created: 1,
        type: 'session.created',
        data: { sessionID: `ses_${i}`, location: { directory: '/a' } },
      });
    }
    capture.handle(end);
    expect(sender.sent).toHaveLength(1);
  });

  it('subscribes again after a pause when OpenCode ends the event stream', async () => {
    const sender = new RecordingSender();
    const lines: string[] = [];
    const capture = new Capture(env, new Logger((l) => lines.push(l)), sender);
    const a = fakeContext('/a');
    const clean = capture.register(a.context);
    a.live()[0]!.end();
    await tick();
    expect(a.live()).toHaveLength(0);
    await new Promise((r) => setTimeout(r, RESUBSCRIBE_DELAY_MS + 50));
    expect(a.live()).toHaveLength(1);
    expect(lines.join('\n')).toContain('event subscription ended');
    for (const e of new Events('ses_1', '/a').readTurn('hi')) a.live()[0]!.push(e);
    await tick();
    expect(sender.sent).toHaveLength(1);
    // Not once the plugin is gone.
    a.live()[0]!.end();
    await tick();
    await clean();
    await new Promise((r) => setTimeout(r, RESUBSCRIBE_DELAY_MS + 50));
    expect(a.subscriptions).toHaveLength(2);
  });
});
