import { gzipSync } from 'node:zlib';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import type { Destination } from './config.js';
import type { Logger } from './log.js';
import { splitBySize } from './size.js';
import { PLUGIN_NAME, PLUGIN_VERSION } from './version.js';

/** Sends one request body; resolves with the HTTP status, rejects on a network error or abort. */
export type Transport = (
  url: string,
  init: { body: Uint8Array; headers: Record<string, string>; signal: AbortSignal },
) => Promise<number>;

export const fetchTransport: Transport = async (url, init) => {
  // A redirect is not followed: its target's answer is not TraceRoot accepting the turn.
  const response = await fetch(url, {
    method: 'POST',
    body: init.body as Uint8Array<ArrayBuffer>,
    headers: init.headers,
    signal: init.signal,
    redirect: 'manual',
  });
  // Read the body so the connection is released.
  await response.arrayBuffer().catch(() => undefined);
  return response.status;
};

export type SenderLimits = {
  /** Most spans in one request. */
  maxSpansPerRequest: number;
  /** Most estimated bytes in one request. */
  maxRequestBytes: number;
  /** Per-attempt timeout; the request is aborted when it passes. */
  attemptTimeoutMs: number;
  /** Delay before each retry; its length + 1 is the number of attempts. */
  retryDelaysMs: number[];
  /** Most turns waiting to be sent, and their total size. The turn being sent does not count. */
  maxQueuedTurns: number;
  maxQueuedBytes: number;
};

export const DEFAULT_LIMITS: SenderLimits = {
  maxSpansPerRequest: 1024,
  maxRequestBytes: 12 * 1024 * 1024,
  attemptTimeoutMs: 5_000,
  // Both below the 5 s after which common servers close an idle connection, so a retry does
  // not reuse a connection the server is closing.
  retryDelaysMs: [2_000, 4_000],
  maxQueuedTurns: 20,
  maxQueuedBytes: 32 * 1024 * 1024,
};

/** Bodies larger than this are gzip-compressed (issue #9); smaller ones are not worth it. */
export const GZIP_MIN_BYTES = 1024;

type Batch = { body: Uint8Array; compressed: boolean; accepted: boolean };
type Job = {
  traceId: string;
  destination: Destination;
  batches: Batch[];
  bytes: number;
  attempts: number;
  /** When to send it next, on the monotonic clock. */
  due: number;
};
type Outcome = 'accepted' | 'retry' | 'rejected';

const isRetryable = (status: number): boolean => status === 408 || status === 429 || status >= 500;

/**
 * Sends turns to TraceRoot, one request at a time. A turn counts as delivered only
 * when every one of its requests got a 2xx. Retryable failures are retried a bounded
 * number of times; nothing is stored on disk, so a turn that is still unsent after
 * its last attempt, or when the process exits, is lost.
 */
export class Sender {
  private readonly queue: Job[] = [];
  private running?: Promise<void>;
  /** The turn whose requests are being sent now. */
  private sending?: Job;
  /** Ends the pause before the next retry. */
  private pause?: AbortController;
  /** Calls of flush() in progress; each is resolved as soon as nothing is left to send right now. */
  private readonly waiting = new Set<() => void>();
  /** A 400 for a compressed body is logged as an encoding problem only once. */
  private encodingLogged = false;

  constructor(
    private readonly log: Logger,
    private readonly transport: Transport = fetchTransport,
    private readonly limits: SenderLimits = DEFAULT_LIMITS,
  ) {}

  /**
   * Queues a turn's spans, in place of an earlier version of the turn that is still waiting.
   * Returns false when they could not be serialized.
   */
  enqueue(destination: Destination, traceId: string, spans: ReadableSpan[]): boolean {
    if (spans.length === 0) return false;
    const batches: Batch[] = [];
    // Compression happens here, once per request at enqueue time, so retries
    // resend the exact same (possibly compressed) body.
    const pushGroup = (group: ReadableSpan[]): boolean => {
      const raw = ProtobufTraceSerializer.serializeRequest(group);
      if (!raw) return false;
      if (raw.byteLength > GZIP_MIN_BYTES) {
        const gzipped = gzipSync(raw);
        if (gzipped.byteLength <= this.limits.maxRequestBytes) {
          batches.push({ body: gzipped, compressed: true, accepted: false });
          return true;
        }
        // The compressed body alone would exceed the request limit: split
        // further so both the compressed and the decompressed size stay
        // within maxRequestBytes (splitBySize already bounds the latter).
        if (group.length > 1) {
          const half = Math.ceil(group.length / 2);
          return pushGroup(group.slice(0, half)) && pushGroup(group.slice(half));
        }
      }
      batches.push({ body: raw, compressed: false, accepted: false });
      return true;
    };
    for (const group of splitBySize(
      spans,
      this.limits.maxRequestBytes,
      this.limits.maxSpansPerRequest,
    )) {
      if (!pushGroup(group)) {
        this.log.warn('serialize', `could not serialize trace ${traceId}; it was not sent`);
        return false;
      }
    }
    const earlier = this.queue.find((job) => job.traceId === traceId && job !== this.sending);
    if (earlier) this.remove(earlier);
    const bytes = batches.reduce((n, b) => n + b.body.byteLength, 0);
    this.queue.push({ traceId, destination, batches, bytes, attempts: 0, due: performance.now() });
    this.enforceBound();
    this.log.debug(`queued trace ${traceId} (${spans.length} spans, ${batches.length} request(s))`);
    this.pause?.abort();
    this.running ??= this.run();
    return true;
  }

  /**
   * Waits until nothing is left to send right now, at most `ms`. Every waiting turn is tried at
   * once, because OpenCode may be about to exit. If it is not, sending goes on afterwards: a turn
   * that failed meanwhile keeps its retries.
   */
  async flush(ms: number): Promise<void> {
    if (!this.running) return;
    for (const job of this.queue) job.due = performance.now();
    let idle!: () => void;
    const done = new Promise<void>((resolve) => (idle = resolve));
    this.waiting.add(idle);
    this.pause?.abort();
    await within(done, ms);
    this.waiting.delete(idle);
    // The tries made for this call do not count, also when it ended in the middle of one.
    for (const job of this.queue) job.attempts = job === this.sending ? 1 : 0;
    if (this.queue.length > 0) {
      this.log.warn(
        'flush',
        `${this.queue.length} trace(s) not delivered yet; they are lost if OpenCode is shutting down`,
      );
    }
  }

  private remove(job: Job): void {
    this.queue.splice(this.queue.indexOf(job), 1);
  }

  private enforceBound(): void {
    const waiting = this.queue.filter((job) => job !== this.sending);
    let bytes = waiting.reduce((n, job) => n + job.bytes, 0);
    while (
      waiting.length > 1 &&
      (waiting.length > this.limits.maxQueuedTurns || bytes > this.limits.maxQueuedBytes)
    ) {
      const oldest = waiting.shift()!;
      bytes -= oldest.bytes;
      this.remove(oldest);
      this.log.warn(
        'queue-full',
        `send queue full: dropped trace ${oldest.traceId}; it was not delivered`,
      );
    }
  }

  private async run(): Promise<void> {
    try {
      while (this.queue.length > 0) {
        const job = this.queue.reduce((first, other) => (other.due < first.due ? other : first));
        const wait = job.due - performance.now();
        if (wait > 0) {
          this.nothingToSend();
          this.pause = new AbortController();
          await sleep(wait, this.pause.signal);
          continue;
        }
        this.sending = job;
        const outcome = await this.attempt(job);
        this.sending = undefined;
        if (outcome === 'retry' && this.schedule(job)) continue;
        this.remove(job);
        if (outcome === 'accepted') this.log.debug(`delivered trace ${job.traceId}`);
      }
    } catch {
      // Only writing a log line can fail here. The next turn starts sending again.
    } finally {
      this.sending = undefined;
      this.running = undefined; // at once, so that a turn queued from here on starts a new run
      this.nothingToSend();
    }
  }

  private nothingToSend(): void {
    for (const resolve of this.waiting) resolve();
  }

  /** Sets when a turn that failed is tried again. Returns false when it is not. */
  private schedule(job: Job): boolean {
    if (this.queue.some((other) => other !== job && other.traceId === job.traceId)) return false; // a newer version waits
    const { retryDelaysMs } = this.limits;
    const delay = retryDelaysMs[job.attempts - 1];
    if (this.waiting.size > 0) {
      // Use the time left before a possible exit. After the last try, wait as after a first one.
      job.due = performance.now() + (delay === undefined ? (retryDelaysMs[0] ?? 0) : 0);
      return true;
    }
    if (delay === undefined) {
      this.log.warn(
        'give-up',
        `trace ${job.traceId} not delivered after ${job.attempts} attempts; it was dropped`,
      );
      return false;
    }
    job.due = performance.now() + delay;
    return true;
  }

  /** Sends every request of `job` not yet accepted. */
  private async attempt(job: Job): Promise<Outcome> {
    job.attempts += 1;
    const url = `${job.destination.hostUrl}/api/v1/public/traces`;
    const baseHeaders = {
      'Content-Type': 'application/x-protobuf',
      Authorization: `Bearer ${job.destination.apiKey}`,
      'x-traceroot-sdk-name': PLUGIN_NAME,
      'x-traceroot-sdk-version': PLUGIN_VERSION,
    };
    for (const batch of job.batches) {
      if (batch.accepted) continue;
      const headers = batch.compressed
        ? { ...baseHeaders, 'Content-Encoding': 'gzip' }
        : baseHeaders;
      let status: number;
      try {
        status = await this.transport(url, {
          body: batch.body,
          headers,
          signal: AbortSignal.timeout(this.limits.attemptTimeoutMs),
        });
      } catch (error) {
        const kind = errorClass(error);
        this.log.warn(
          `network:${kind}`,
          `sending trace ${job.traceId} failed (${kind}); attempt ${job.attempts}`,
        );
        return 'retry';
      }
      if (status >= 200 && status < 300) {
        batch.accepted = true;
        continue;
      }
      if (isRetryable(status)) {
        this.log.warn(
          `http:${status}`,
          `traceroot answered HTTP ${status} for trace ${job.traceId}; attempt ${job.attempts}`,
        );
        return 'retry';
      }
      if (status >= 300 && status < 400) {
        this.log.warn(
          'redirect',
          `traceroot answered with a redirect (HTTP ${status}), which is not followed: set the host URL to the traceroot API address, for example its https:// address. Trace ${job.traceId} was dropped`,
        );
        return 'rejected';
      }
      if (status === 400 && batch.compressed) {
        if (!this.encodingLogged) {
          this.encodingLogged = true;
          this.log.warn(
            'encoding',
            `traceroot answered HTTP 400 for the gzip-compressed body of trace ${job.traceId}; it was dropped`,
          );
        }
        return 'rejected';
      }
      this.log.warn(
        `http:${status}`,
        `traceroot rejected trace ${job.traceId} with HTTP ${status}; it was dropped`,
      );
      return 'rejected';
    }
    return 'accepted';
  }

  /** Turns waiting or being sent (for tests and debug logs). */
  get pending(): number {
    return this.queue.length;
  }
}

/** A short, credential-free name for a network error: its code when it has one (also on its cause), else its class. */
export function errorClass(error: unknown): string {
  const code = (e: unknown): string | undefined =>
    e && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'string'
      ? (e as { code: string }).code
      : undefined;
  if (error instanceof Error) return code(error) ?? code(error.cause) ?? error.name;
  return 'unknown';
}

/** Waits for `promise`, at most `ms`; leaves no timer behind when `promise` settles first. */
async function within(promise: Promise<void>, ms: number): Promise<void> {
  const settled = new AbortController();
  await Promise.race([promise.finally(() => settled.abort()), sleep(ms, settled.signal)]);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}
