import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LIMITS,
  fetchTransport,
  retryAfterMs,
  Sender,
  type SenderLimits,
  type Transport,
} from '../src/export.js';
import { Logger } from '../src/log.js';
import { buildSpans } from '../src/spans.js';
import { type Turn, TurnAssembler } from '../src/turns.js';
import { Events } from './helpers.js';

// The transports here are fakes standing in for TraceRoot; the real backend is
// exercised by the e2e acceptance checks, not by these tests.

const destination = { hostUrl: 'http://traceroot.test', apiKey: 'secret-key' };
const settings = { enabled: true, captureContent: true, maxChars: 20_000, debug: false };
const fast: SenderLimits = { ...DEFAULT_LIMITS, retryDelaysMs: [5, 5], attemptTimeoutMs: 200 };

function spansFor(sessionID: string) {
  const a = new TurnAssembler();
  let turn: Turn | undefined;
  for (const e of new Events(sessionID).readTurn('hello')) turn = a.handle(e) ?? turn;
  return buildSpans(turn!, { settings, hostVersion: '2.5.0' });
}

function logger() {
  const lines: string[] = [];
  return { log: new Logger((l) => lines.push(l)), lines };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settle = () => pause(60);
/** The session id a request body carries. */
const turnOf = (body: Uint8Array) =>
  /session_id[^s]*(s[0-9])/.exec(Buffer.from(body).toString('latin1'))?.[1] ?? '?';

describe('Sender', () => {
  it('posts protobuf with the bearer key and counts a 2xx as delivered', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; bytes: number }> = [];
    const transport: Transport = async (url, init) => {
      calls.push({ url, headers: init.headers, bytes: init.body.byteLength });
      return 202;
    };
    const { log } = logger();
    const sender = new Sender(log, transport, fast);
    expect(sender.enqueue(destination, 't1', spansFor('s1'))).toBe(true);
    await settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://traceroot.test/api/v1/public/traces');
    expect(calls[0]!.headers['Content-Type']).toBe('application/x-protobuf');
    expect(calls[0]!.headers.Authorization).toBe('Bearer secret-key');
    expect(sender.pending).toBe(0);
  });

  it('retries retryable failures a bounded number of times, then drops and logs without the key', async () => {
    let n = 0;
    const { log, lines } = logger();
    const sender = new Sender(log, async () => (++n, 503), fast);
    sender.enqueue(destination, 't1', spansFor('s1'));
    await settle();
    expect(n).toBe(3);
    expect(sender.pending).toBe(0);
    expect(lines.join('\n')).toContain('not delivered after 3 attempts');
    expect(lines.join('\n')).not.toContain('secret-key');
  });

  it('does not retry a rejected request', async () => {
    let n = 0;
    const { log, lines } = logger();
    const sender = new Sender(log, async () => (++n, 401), fast);
    sender.enqueue(destination, 't1', spansFor('s1'));
    await settle();
    expect(n).toBe(1);
    expect(lines.join('\n')).toContain('HTTP 401');
  });

  it('re-sends only requests that were not accepted', async () => {
    const seen: number[] = [];
    let call = 0;
    const transport: Transport = async (_url, init) => {
      seen.push(init.body.byteLength);
      call += 1;
      return call === 2 ? 500 : 200;
    };
    const sender = new Sender(logger().log, transport, { ...fast, maxSpansPerRequest: 2 });
    sender.enqueue(destination, 't1', spansFor('s1')); // 4 spans: 2 requests
    await settle();
    expect(seen).toHaveLength(3);
    expect(seen[2]).toBe(seen[1]);
  });

  it('retries a request that gets no answer in time', async () => {
    let n = 0;
    const sender = new Sender(
      logger().log,
      (_url, init) =>
        ++n === 1
          ? new Promise((_resolve, reject) =>
              init.signal.addEventListener('abort', () => reject(init.signal.reason)),
            )
          : Promise.resolve(200),
      { ...fast, attemptTimeoutMs: 20 },
    );
    sender.enqueue(destination, 't1', spansFor('s1'));
    await settle();
    expect(n).toBe(2);
    expect(sender.pending).toBe(0);
  });

  it('drops the oldest waiting turn beyond the bound', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { log, lines } = logger();
    const sender = new Sender(log, async () => (await gate, 200), { ...fast, maxQueuedTurns: 2 });
    for (const s of ['s1', 's2', 's3', 's4']) sender.enqueue(destination, s, spansFor(s));
    expect(sender.pending).toBe(3); // the one being sent, and two waiting
    expect(lines.join('\n')).toContain('dropped trace s2');
    release();
    await settle();
  });

  it('counts only waiting turns towards the size limit, and always keeps the newest', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { log, lines } = logger();
    const sent: string[] = [];
    const sender = new Sender(
      log,
      async (_url, init) => (await gate, sent.push(turnOf(init.body)), 200),
      { ...fast, maxQueuedBytes: 10 },
    );
    sender.enqueue(destination, 't1', spansFor('s1').slice(0, 1)); // the interrupted version, being sent
    sender.enqueue(destination, 't1', spansFor('s1'));
    expect(lines.join('\n')).not.toContain('dropped');
    sender.enqueue(destination, 't2', spansFor('s2'));
    expect(lines.join('\n')).toContain('dropped trace t1');
    release();
    await settle();
    expect(sent).toEqual(['s1', 's2']);
  });

  it('drops only as many turns as the size limit needs', () => {
    const spans = spansFor('s1');
    const bytes = ProtobufTraceSerializer.serializeRequest(spans)!.length;
    const sender = new Sender(logger().log, () => new Promise(() => {}), {
      ...fast,
      maxQueuedBytes: 3 * bytes,
    });
    for (const t of ['sending', 't1', 't2', 't3', 't4']) sender.enqueue(destination, t, spans);
    expect(sender.pending).toBe(4); // the one being sent, and three waiting
  });

  it('sends a turn queued at any moment around the end of the previous one', async () => {
    const [first, second] = [spansFor('s1'), spansFor('s2')];
    for (let steps = 0; steps < 12; steps++) {
      let answer!: (status: number) => void;
      let n = 0;
      const sender = new Sender(
        logger().log,
        () => (++n === 1 ? new Promise((r) => (answer = r)) : Promise.resolve(200)),
        fast,
      );
      sender.enqueue(destination, 't1', first);
      answer(200);
      for (let i = 0; i < steps; i++) await Promise.resolve();
      if (steps === 11) await pause(5);
      sender.enqueue(destination, 't2', second);
      await pause(5);
      expect([steps, n, sender.pending]).toEqual([steps, 2, 0]);
    }
  });

  it('goes on with the next turn after writing a log line failed', async () => {
    const sent: string[] = [];
    let broken = true;
    const log = new Logger(() => {
      if (broken) throw new Error('stderr is gone');
    });
    const sender = new Sender(
      log,
      async (_url, init) => (sent.push(turnOf(init.body)), broken ? 401 : 200),
      fast,
    );
    sender.enqueue(destination, 't1', spansFor('s1'));
    await settle();
    broken = false;
    sender.enqueue(destination, 't2', spansFor('s2'));
    await settle();
    expect(sent).toContain('s2');
    expect(sender.pending).toBe(0);
  });

  it('sends a new turn while another one waits for its retry', async () => {
    const order: string[] = [];
    const sender = new Sender(
      logger().log,
      async (_url, init) => {
        const turn = turnOf(init.body);
        order.push(turn);
        return turn === 's1' ? 503 : 200;
      },
      { ...fast, retryDelaysMs: [10_000] },
    );
    sender.enqueue(destination, 't1', spansFor('s1'));
    await settle();
    sender.enqueue(destination, 't2', spansFor('s2'));
    await settle();
    expect(order).toEqual(['s1', 's2']);
    expect(sender.pending).toBe(1);
  });

  it('sends only the newest version of a turn when an earlier one is still waiting or fails', async () => {
    const sizes: number[] = [];
    let status = 503;
    const sender = new Sender(
      logger().log,
      async (_url, init) => (sizes.push(init.body.byteLength), status),
      fast,
    );
    const complete = spansFor('s1');
    sender.enqueue(destination, 't1', complete.slice(0, 1)); // being sent when the next ones arrive
    sender.enqueue(destination, 't1', complete.slice(0, 2));
    sender.enqueue(destination, 't1', complete);
    status = 200;
    await settle();
    expect(sender.pending).toBe(0);
    expect(sizes).toHaveLength(2);
    expect(sizes[1]).toBeGreaterThan(sizes[0]! * 2);
  });
});

describe('Retry-After', () => {
  /** Answers the first request with `status` and the header, and every later one with 200. */
  const limited = (status: number, retryAfter: string) => {
    const at: number[] = [];
    const transport: Transport = async () => {
      at.push(performance.now());
      return at.length === 1 ? { status, retryAfter } : 200;
    };
    return { at, transport };
  };

  it.each([429, 503])('sets when a turn is tried again after a %i', async (status) => {
    const { at, transport } = limited(status, '1');
    const sender = new Sender(logger().log, transport, fast);
    sender.enqueue(destination, 't1', spansFor('s1'));
    await pause(900);
    expect(at).toHaveLength(1);
    expect(sender.pending).toBe(1);
    await pause(200);
    expect(at).toHaveLength(2);
    expect(sender.pending).toBe(0);
  });

  it.each([
    ['10', 10_000],
    [undefined, DEFAULT_LIMITS.retryDelaysMs[0]],
  ])('waits exactly as asked with Retry-After %s', async (retryAfter, ms) => {
    vi.useFakeTimers();
    try {
      let n = 0;
      const sender = new Sender(
        logger().log,
        async () => (++n === 1 ? (retryAfter ? { status: 429, retryAfter } : 429) : 200),
        DEFAULT_LIMITS,
      );
      sender.enqueue(destination, 't1', spansFor('s1'));
      await vi.advanceTimersByTimeAsync(ms! - 1);
      expect(n).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(n).toBe(2);
      expect(sender.pending).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never makes the pause shorter than the usual one', async () => {
    const { at, transport } = limited(429, '0');
    const sender = new Sender(logger().log, transport, { ...fast, retryDelaysMs: [100] });
    sender.enqueue(destination, 't1', spansFor('s1'));
    await settle();
    expect(at).toHaveLength(1);
    await pause(100);
    expect(at).toHaveLength(2);
  });

  it.each([
    [500, '60'],
    [429, 'soon'],
  ])('changes nothing after a %i with the value %s', async (status, retryAfter) => {
    const { at, transport } = limited(status, retryAfter);
    const sender = new Sender(logger().log, transport, fast);
    sender.enqueue(destination, 't1', spansFor('s1'));
    await settle();
    expect(at).toHaveLength(2);
  });

  it('does not hold up a flush, and applies again after it', async () => {
    let n = 0;
    const sender = new Sender(
      logger().log,
      async () => (++n, { status: 429, retryAfter: '60' }),
      fast,
    );
    sender.enqueue(destination, 't1', spansFor('s1'));
    await settle();
    expect(n).toBe(1);
    const start = performance.now();
    await sender.flush(1_000);
    expect(performance.now() - start).toBeLessThan(500);
    const tries = n;
    expect(tries).toBeGreaterThan(1);
    await settle();
    expect(n).toBe(tries);
    expect(sender.pending).toBe(1);
  });

  it('keeps the queue bounds and the credential-free log while a turn waits', async () => {
    const { log, lines } = logger();
    const sender = new Sender(log, async () => ({ status: 429, retryAfter: '60' }), {
      ...fast,
      maxQueuedTurns: 2,
    });
    for (const s of ['s1', 's2', 's3']) {
      sender.enqueue(destination, s, spansFor(s));
      await settle();
    }
    expect(sender.pending).toBe(2);
    expect(lines.join('\n')).toContain('dropped trace s1');
    expect(lines.join('\n')).not.toContain('secret-key');
  });

  it('is read as seconds or an HTTP date, at most 60 s', () => {
    const now = Date.parse('2026-12-30T12:00:00Z');
    expect(retryAfterMs('10', now)).toBe(10_000);
    expect(retryAfterMs('Wed, 30 Dec 2026 12:00:10 GMT', now)).toBe(10_000);
    expect(retryAfterMs('3600', now)).toBe(60_000);
    expect(retryAfterMs('Thu, 31 Dec 2026 12:00:00 GMT', now)).toBe(60_000);
    expect(retryAfterMs('Wed, 30 Dec 2026 11:00:00 GMT', now)).toBe(0);
    for (const value of [undefined, '', 'soon', '-5', '1.5', 'never GMT'])
      expect([value, retryAfterMs(value, now)]).toEqual([value, undefined]);
  });
});

describe('Sender.flush', () => {
  it('waits for what is being sent', async () => {
    let delivered = false;
    const sender = new Sender(
      logger().log,
      async () => (await pause(30), (delivered = true), 200),
      fast,
    );
    sender.enqueue(destination, 't1', spansFor('s1'));
    await sender.flush(1_000);
    expect(delivered).toBe(true);
    expect(sender.pending).toBe(0);
  });

  it('stops waiting at its limit, and the request goes on', async () => {
    let aborted = false;
    let answer!: () => void;
    const { log, lines } = logger();
    const sender = new Sender(
      log,
      (_url, init) =>
        new Promise((resolve) => {
          init.signal.addEventListener('abort', () => (aborted = true));
          answer = () => resolve(200);
        }),
      { ...fast, attemptTimeoutMs: 60_000 },
    );
    sender.enqueue(destination, 't1', spansFor('s1'));
    const start = Date.now();
    await sender.flush(100);
    expect(Date.now() - start).toBeLessThan(200);
    expect(lines.join('\n')).toContain('1 trace(s) not delivered yet');
    answer();
    await settle();
    expect(aborted).toBe(false);
    expect(sender.pending).toBe(0);
  });

  it("uses up no turn's retries, however often it is called, and returns once nothing more can be sent", async () => {
    let status = 503;
    let n = 0;
    const sender = new Sender(logger().log, async () => (++n, status), {
      ...fast,
      retryDelaysMs: [50, 50],
    });
    sender.enqueue(destination, 't1', spansFor('s1'));
    const start = Date.now();
    for (let i = 0; i < 5; i++) await sender.flush(1_000);
    expect(Date.now() - start).toBeLessThan(500);
    expect(sender.pending).toBe(1);
    expect(n).toBeLessThanOrEqual(15);
    status = 200;
    await pause(120);
    expect(sender.pending).toBe(0);
  });

  it('leaves a turn its retries also when it stops waiting in the middle of a try', async () => {
    let n = 0;
    const { log, lines } = logger();
    const sender = new Sender(
      log,
      async () => {
        const status = ++n <= 3 ? 503 : 200;
        await pause(40);
        return status;
      },
      { ...fast, retryDelaysMs: [20, 20] },
    );
    sender.enqueue(destination, 't1', spansFor('s1'));
    await sender.flush(100); // ends during the third try
    expect(n).toBe(3);
    await pause(150);
    expect(lines.join('\n')).not.toContain('dropped');
    expect(n).toBe(4);
    expect(sender.pending).toBe(0);
  });

  it('ends the pause before a retry', async () => {
    let n = 0;
    const sender = new Sender(logger().log, async () => (++n, 503), {
      ...fast,
      retryDelaysMs: [10_000, 10_000],
    });
    sender.enqueue(destination, 't1', spansFor('s1'));
    await settle();
    expect(n).toBe(1);
    await sender.flush(1_000);
    expect(n).toBeGreaterThan(1);
  });

  it('gives a waiting turn all its tries afterwards, and then gives up', async () => {
    let n = 0;
    const { log, lines } = logger();
    const sender = new Sender(log, async () => (++n, 503), { ...fast, retryDelaysMs: [30, 30] });
    sender.enqueue(destination, 't1', spansFor('s1'));
    await sender.flush(1_000);
    expect(n).toBe(3);
    await pause(200);
    expect(n).toBe(6);
    expect(sender.pending).toBe(0);
    expect(lines.join('\n')).toContain('it was dropped');
  });

  it('tries every waiting turn, also when the first one keeps failing', async () => {
    const delivered: string[] = [];
    const sender = new Sender(
      logger().log,
      async (_url, init) => {
        const turn = turnOf(init.body);
        if (turn === 's1') return 500;
        delivered.push(turn);
        return 200;
      },
      { ...fast, retryDelaysMs: [10_000, 10_000] },
    );
    for (const s of ['s1', 's2', 's3']) sender.enqueue(destination, s, spansFor(s));
    await sender.flush(1_000);
    expect(delivered).toEqual(['s2', 's3']);
    expect(sender.pending).toBe(1);
  });
});

describe('fetchTransport', () => {
  it('passes on the Retry-After header', async () => {
    const { createServer } = await import('node:http');
    const server = createServer((_req, res) =>
      res.writeHead(429, { 'retry-after': '10' }).end('slow down'),
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const answer = await fetchTransport(
      `http://127.0.0.1:${(server.address() as { port: number }).port}/`,
      { body: new Uint8Array([1]), headers: {}, signal: new AbortController().signal },
    );
    await new Promise((r) => server.close(r));
    expect(answer).toEqual({ status: 429, retryAfter: '10' });
  });

  it('does not follow a redirect, so a redirect is never counted as delivered', async () => {
    const { createServer } = await import('node:http');
    const landing = createServer((_req, res) => res.end('ok'));
    const origin = createServer((req, res) => {
      req.resume();
      res.writeHead(302, {
        location: `http://127.0.0.1:${(landing.address() as { port: number }).port}/`,
      });
      res.end();
    });
    await Promise.all(
      [landing, origin].map((s) => new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()))),
    );
    const { fetchTransport } = await import('../src/export.js');
    const status = await fetchTransport(
      `http://127.0.0.1:${(origin.address() as { port: number }).port}/api/v1/public/traces`,
      {
        body: new Uint8Array([1]),
        headers: {},
        signal: new AbortController().signal,
      },
    );
    await Promise.all([landing, origin].map((s) => new Promise((r) => s.close(r))));
    expect(status).toBe(302);
  });

  it('names a redirect in the warning', async () => {
    const { log, lines } = logger();
    const sender = new Sender(log, async () => 301, fast);
    sender.enqueue(destination, 't1', spansFor('s1'));
    await settle();
    expect(lines.join('\n')).toContain('redirect (HTTP 301)');
    expect(lines.join('\n')).toContain('traceroot API address');
    expect(sender.pending).toBe(0);
  });
});

describe('errorClass', () => {
  it('names the error code when there is one', async () => {
    const { errorClass } = await import('../src/export.js');
    expect(
      errorClass(Object.assign(new TypeError('fetch failed'), { code: 'ConnectionRefused' })),
    ).toBe('ConnectionRefused');
    expect(errorClass(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }))).toBe(
      'ECONNREFUSED',
    );
    expect(errorClass(new TypeError('x'))).toBe('TypeError');
  });
});
