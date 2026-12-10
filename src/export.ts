import { ProtobufTraceSerializer } from "@opentelemetry/otlp-transformer";
import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import type { Destination } from "./config.js";
import type { Logger } from "./log.js";
import { splitBySize } from "./size.js";
import { PLUGIN_NAME, PLUGIN_VERSION } from "./version.js";

/** Sends one request body; resolves with the HTTP status, rejects on a network error or abort. */
export type Transport = (url: string, init: { body: Uint8Array; headers: Record<string, string>; signal: AbortSignal }) => Promise<number>;

export const fetchTransport: Transport = async (url, init) => {
  // A redirect is not followed: its target's answer is not TraceRoot accepting the turn.
  const response = await fetch(url, {
    method: "POST", body: init.body as Uint8Array<ArrayBuffer>, headers: init.headers, signal: init.signal, redirect: "manual",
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
  /** Most turns waiting to be sent, and their total size. */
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

/** Time kept at the end of the shutdown budget for cancelling requests. */
const ABORT_MARGIN_MS = 100;

type Batch = { body: Uint8Array; accepted: boolean };
type Job = { traceId: string; destination: Destination; batches: Batch[]; bytes: number; attempts: number };
type Outcome = "accepted" | "retry" | "rejected";

const isRetryable = (status: number): boolean => status === 408 || status === 429 || status >= 500;

/**
 * Sends finished turns to TraceRoot, one request at a time. A turn counts as
 * delivered only when every one of its requests got a 2xx. Retryable failures are
 * retried a bounded number of times; nothing is stored on disk, so a turn that is
 * still unsent after its last attempt, or when shutdown's deadline passes, is lost
 * and logged.
 */
export class Sender {
  private readonly queue: Job[] = [];
  private queuedBytes = 0;
  private running?: Promise<void>;
  /** Aborted when shutdown starts: refuses new turns and cancels retry delays. */
  private readonly closing = new AbortController();
  /** Aborted at the shutdown deadline: cancels every outstanding request. */
  private readonly hardStop = new AbortController();

  constructor(
    private readonly log: Logger,
    private readonly transport: Transport = fetchTransport,
    private readonly limits: SenderLimits = DEFAULT_LIMITS,
    private readonly now: () => number = Date.now,
    /**
     * Sending starts once this settles: the previous capture's final sends in this process,
     * so the complete version of a turn never reaches TraceRoot before its interim version.
     */
    private readonly startAfter: Promise<void> = Promise.resolve(),
  ) {}

  /** Queues a turn's spans. Returns false when the sender is shutting down or the turn could not be serialized. */
  enqueue(destination: Destination, traceId: string, spans: ReadableSpan[]): boolean {
    if (spans.length === 0) return false;
    if (this.closing.signal.aborted) {
      this.log.warn("closing", `trace ${traceId} ended after shutdown started; it was not sent`);
      return false;
    }
    const batches: Batch[] = [];
    for (const group of splitBySize(spans, this.limits.maxRequestBytes, this.limits.maxSpansPerRequest)) {
      const body = ProtobufTraceSerializer.serializeRequest(group);
      if (!body) {
        this.log.warn("serialize", `could not serialize trace ${traceId}; it was not sent`);
        return false;
      }
      batches.push({ body, accepted: false });
    }
    const job: Job = { traceId, destination, batches, bytes: batches.reduce((n, b) => n + b.body.byteLength, 0), attempts: 0 };
    this.queue.push(job);
    this.queuedBytes += job.bytes;
    this.enforceBound();
    this.log.debug(`queued trace ${traceId} (${spans.length} spans, ${batches.length} request(s))`);
    this.running ??= this.run().finally(() => {
      this.running = undefined;
    });
    return true;
  }

  private enforceBound(): void {
    // The turn being sent (queue[0]) is never dropped here.
    while (this.queue.length > 1
      && (this.queue.length > this.limits.maxQueuedTurns || this.queuedBytes > this.limits.maxQueuedBytes)) {
      const dropped = this.queue.splice(1, 1)[0]!;
      this.queuedBytes -= dropped.bytes;
      this.log.warn("queue-full", `send queue full: dropped trace ${dropped.traceId}; it was not delivered`);
    }
  }

  private async run(): Promise<void> {
    await this.startAfter.catch(() => undefined);
    while (this.queue.length > 0 && !this.hardStop.signal.aborted) {
      const job = this.queue[0]!;
      const outcome = await this.attempt(job);
      if (this.hardStop.signal.aborted) break;
      if (outcome === "retry" && job.attempts <= this.limits.retryDelaysMs.length) {
        await sleep(this.limits.retryDelaysMs[job.attempts - 1]!, this.closing.signal);
        continue;
      }
      this.queue.shift();
      this.queuedBytes -= job.bytes;
      if (outcome === "accepted") this.log.debug(`delivered trace ${job.traceId}`);
      else if (outcome === "retry") this.log.warn("give-up", `trace ${job.traceId} not delivered after ${job.attempts} attempts; it was dropped`);
    }
  }

  /** Sends every request of `job` not yet accepted. */
  private async attempt(job: Job): Promise<Outcome> {
    job.attempts += 1;
    const url = `${job.destination.hostUrl}/api/v1/public/traces`;
    const headers = {
      "Content-Type": "application/x-protobuf",
      Authorization: `Bearer ${job.destination.apiKey}`,
      "x-traceroot-sdk-name": PLUGIN_NAME,
      "x-traceroot-sdk-version": PLUGIN_VERSION,
    };
    for (const batch of job.batches) {
      if (batch.accepted) continue;
      if (this.hardStop.signal.aborted) return "retry";
      const signal = linked(this.hardStop.signal, this.limits.attemptTimeoutMs);
      let status: number;
      try {
        status = await this.transport(url, { body: batch.body, headers, signal: signal.signal });
      } catch (error) {
        const kind = signal.timedOut() ? "timeout" : this.hardStop.signal.aborted ? "aborted at shutdown" : errorClass(error);
        this.log.warn(`network:${kind}`, `sending trace ${job.traceId} failed (${kind}); attempt ${job.attempts}`);
        return "retry";
      } finally {
        signal.dispose();
      }
      if (status >= 200 && status < 300) {
        batch.accepted = true;
        continue;
      }
      if (isRetryable(status)) {
        this.log.warn(`http:${status}`, `TraceRoot answered HTTP ${status} for trace ${job.traceId}; attempt ${job.attempts}`);
        return "retry";
      }
      if (status >= 300 && status < 400) {
        this.log.warn("redirect", `TraceRoot answered with a redirect (HTTP ${status}), which is not followed: set the host URL to the TraceRoot API address, for example its https:// address. Trace ${job.traceId} was dropped`);
        return "rejected";
      }
      this.log.warn(`http:${status}`, `TraceRoot rejected trace ${job.traceId} with HTTP ${status}; it was dropped`);
      return "rejected";
    }
    return "accepted";
  }

  /**
   * Sends what it can until shortly before `deadline` (an epoch time in ms), then
   * aborts every outstanding request and returns by `deadline`. Retry delays are
   * skipped once shutdown starts.
   */
  async shutdown(deadline: number): Promise<void> {
    this.closing.abort();
    // Stop sending early enough that aborting and settling also fit before the deadline.
    const sendFor = deadline - ABORT_MARGIN_MS - this.now();
    if (this.running && sendFor > 0) await within(this.running, sendFor);
    if (this.queue.length > 0) {
      this.hardStop.abort();
      this.log.warn("shutdown", `shutdown deadline reached: ${this.queue.length} trace(s) not delivered`);
      // The aborted request settles at once; wait for it so nothing is sent after return.
      if (this.running) await within(this.running, Math.max(0, deadline - this.now()));
    }
  }

  /** Turns waiting or being sent (for tests and debug logs). */
  get pending(): number {
    return this.queue.length;
  }
}

/** A short, credential-free name for a network error: its code when it has one (also on its cause), else its class. */
export function errorClass(error: unknown): string {
  const code = (e: unknown): string | undefined =>
    e && typeof e === "object" && typeof (e as { code?: unknown }).code === "string" ? (e as { code: string }).code : undefined;
  if (error instanceof Error) return code(error) ?? code(error.cause) ?? error.name;
  return "unknown";
}

/** An AbortSignal that fires when `parent` does or after `timeoutMs`. */
function linked(parent: AbortSignal, timeoutMs: number): { signal: AbortSignal; timedOut: () => boolean; dispose: () => void } {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(parent.reason);
  if (parent.aborted) controller.abort(parent.reason);
  else parent.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("timeout"));
  }, timeoutMs);
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer);
      parent.removeEventListener("abort", onAbort);
    },
  };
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
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}
