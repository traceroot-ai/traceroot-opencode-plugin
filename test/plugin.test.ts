import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostContext, HostEvent } from '../src/host.js';
import { PLUGIN_VERSION } from '../src/version.js';
import { Events } from './helpers.js';

// The plugin entry with a stubbed fetch standing in for TraceRoot; the real backend is
// exercised by the e2e acceptance checks, not here.

function context(directory: string) {
  const subscribers: Array<(e: HostEvent) => void> = [];
  const ctx: HostContext = {
    app: { version: '2.5.0' },
    location: { directory },
    options: {},
    event: {
      subscribe: ({ signal }) => ({
        async *[Symbol.asyncIterator]() {
          const queue: HostEvent[] = [];
          let wake: (() => void) | undefined;
          subscribers.push((e) => (queue.push(e), wake?.()));
          while (!signal.aborted) {
            if (queue.length === 0)
              await new Promise<void>((r) => {
                wake = r;
                signal.addEventListener('abort', () => r(), { once: true });
              });
            while (queue.length > 0) yield queue.shift()!;
          }
        },
      }),
    },
  };
  return { ctx, push: (events: HostEvent[]) => events.forEach((e) => subscribers.at(-1)?.(e)) };
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe('plugin entry', () => {
  const saved = { ...process.env };
  const opening = (e: Events) => [
    e.enqueued('m', 'hi'),
    e.started(),
    e.delivered('m'),
    e.stepStarted('s'),
  ];
  const isComplete = (body: Uint8Array) =>
    !(body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body) : Buffer.from(body)).includes(
      Buffer.from('interrupted: shutdown'),
    );

  beforeEach(() => {
    process.env = {
      ...saved,
      TRACEROOT_ENABLED: 'true',
      TRACEROOT_API_KEY: 'k',
      TRACEROOT_HOST_URL: 'http://traceroot.test',
    };
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    process.env = { ...saved };
    for (const key of ['', '.9.9.9', `.${PLUGIN_VERSION}`])
      delete (globalThis as Record<symbol, unknown>)[Symbol.for(`traceroot.opencode${key}`)];
  });

  it('shares one capture between two loaded copies of the plugin, but not with another version', async () => {
    let requests = 0;
    vi.stubGlobal('fetch', async () => (requests++, new Response(null, { status: 200 })));
    const { default: first } = await import('../src/index.js');
    vi.resetModules();
    const { default: second } = await import('../src/index.js');
    expect(second).not.toBe(first);
    const [a, b] = [context('/a'), context('/a')];
    const cleanA = first.setup(a.ctx);
    const cleanB = second.setup(b.ctx);
    const events = new Events('ses_two', '/a').readTurn('hi');
    a.push(events);
    b.push(events);
    await tick(30);
    expect(requests).toBe(1);
    await cleanA();
    await cleanB();
    const keys = Object.getOwnPropertySymbols(globalThis)
      .map((k) => k.description ?? '')
      .filter((d) => d.startsWith('traceroot.opencode.'));
    expect(keys).toEqual([`traceroot.opencode.${PLUGIN_VERSION}`]);
  });

  it.each([
    [false, 1],
    [true, 0],
  ])(
    'takes a running turn for a resumed one, unless it replaced another version: %s',
    async (replaced, expected) => {
      vi.spyOn(process, 'uptime').mockReturnValue(5);
      let requests = 0;
      vi.stubGlobal('fetch', async () => (requests++, new Response(null, { status: 200 })));
      if (replaced) {
        vi.resetModules();
        vi.doMock('../src/version.js', () => ({ PLUGIN_NAME: 'p', PLUGIN_VERSION: '9.9.9' }));
        await (await import('../src/index.js')).default.setup(context('/a').ctx)();
        vi.doUnmock('../src/version.js');
      }
      vi.resetModules();
      const { default: plugin } = await import('../src/index.js');
      const a = context('/a');
      plugin.setup(a.ctx);
      const e = new Events('ses_running', '/a');
      a.push([e.stepStarted('s'), e.stepEnded('s'), e.succeeded()]);
      await tick(30);
      expect(requests).toBe(expected);
    },
  );

  it('does nothing when OpenCode 1 calls setup too, with a context that has neither a directory nor events', async () => {
    const { default: plugin } = await import('../src/index.js');
    await plugin.setup({ options: {} } as HostContext)();
    // No capture yet: the one that OpenCode 1's `server` call creates must be the first, so that it logs to OpenCode's log.
    expect(
      (globalThis as Record<symbol, unknown>)[Symbol.for(`traceroot.opencode.${PLUGIN_VERSION}`)],
    ).toBeUndefined();
  });

  it('delivers a finished turn although the plugin is reloaded while TraceRoot is failing', async () => {
    let status = 503;
    const accepted: boolean[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { body: Uint8Array }) => {
      if (status === 200) accepted.push(isComplete(init.body));
      return new Response(null, { status });
    });
    const { default: plugin } = await import('../src/index.js');
    const a = context('/a');
    const clean = plugin.setup(a.ctx);
    a.push(new Events('ses_done', '/a').readTurn('hi'));
    await tick();
    await clean();
    const cleanAgain = plugin.setup(context('/a').ctx);
    status = 200;
    await cleanAgain();
    expect(accepted).toEqual([true]);
  });

  it("never sends a turn's interrupted version after its complete one, with a cleanup that times out", async () => {
    const requests: boolean[] = [];
    let answer = () => {};
    vi.stubGlobal('fetch', (_url: string, init: { body: Uint8Array }) => {
      const complete = isComplete(init.body);
      requests.push(complete);
      // TraceRoot holds the interrupted version until after the cleanup has given up waiting.
      return complete
        ? Promise.resolve(new Response(null, { status: 200 }))
        : new Promise((resolve) => (answer = () => resolve(new Response(null, { status: 503 }))));
    });
    const { default: plugin } = await import('../src/index.js');
    const a = context('/a');
    const clean = plugin.setup(a.ctx);
    const e = new Events('ses_t', '/a');
    a.push(opening(e));
    await tick();
    const start = Date.now();
    await clean();
    expect(Date.now() - start).toBeLessThanOrEqual(2_000);
    const again = context('/a');
    const cleanAgain = plugin.setup(again.ctx);
    again.push([e.text('s', 'done'), e.stepEnded('s'), e.succeeded()]);
    await tick();
    answer();
    await cleanAgain();
    expect(requests).toEqual([false, true]);
  }, 10_000);
});
