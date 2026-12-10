import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostContext, HostEvent } from "../src/host.js";
import { Events } from "./helpers.js";

// The plugin entry with a stubbed fetch standing in for TraceRoot; the real backend is
// exercised by the e2e acceptance checks, not here.

function context(directory: string) {
  const subscribers: Array<(e: HostEvent) => void> = [];
  const ctx: HostContext = {
    app: { version: "2.5.0" },
    location: { directory },
    options: {},
    event: {
      subscribe: ({ signal }) => ({
        async *[Symbol.asyncIterator]() {
          const queue: HostEvent[] = [];
          let wake: (() => void) | undefined;
          subscribers.push((e) => (queue.push(e), wake?.()));
          while (!signal.aborted) {
            if (queue.length === 0) await new Promise<void>((r) => {
              wake = r;
              signal.addEventListener("abort", () => r(), { once: true });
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

describe("plugin entry", () => {
  const saved = { ...process.env };
  afterEach(() => {
    vi.unstubAllGlobals();
    process.env = { ...saved };
    for (const name of ["capture", "state", "flush"]) delete (globalThis as Record<symbol, unknown>)[Symbol.for(`traceroot.opencode.${name}.v1`)];
  });

  it("gives a setup that arrives while the last cleanup is still sending its own capture, which sends after it", async () => {
    process.env = { ...saved, TRACE_TO_TRACEROOT: "true", TRACEROOT_API_KEY: "k", TRACEROOT_HOST_URL: "http://traceroot.test" };
    const requests: Array<{ session: string; at: number }> = [];
    let heldAborted = 0;
    vi.stubGlobal("fetch", (_url: string, init: { body: Uint8Array; signal: AbortSignal }) => {
      const session = Buffer.from(init.body).includes(Buffer.from("ses_b")) ? "b" : "a";
      requests.push({ session, at: Date.now() });
      // TraceRoot holds directory A's request open until the shutdown deadline aborts it.
      if (session === "a") return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => {
        heldAborted = Date.now();
        reject(new DOMException("aborted", "AbortError"));
      }));
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    const { default: plugin } = await import("../src/index.js");

    const a = context("/a");
    const cleanA = plugin.setup(a.ctx);
    const ea = new Events("ses_a", "/a");
    a.push([ea.enqueued("m", "hi"), ea.started(), ea.delivered("m"), ea.stepStarted("s")]);
    await tick();
    const flushing = cleanA(); // the last instance: sends the open turn within the 2 s budget

    await tick(50);
    const b = context("/b");
    plugin.setup(b.ctx);
    b.push(new Events("ses_b", "/b").readTurn("hi from b"));
    await flushing;
    await tick(50);

    const sentB = requests.filter((r) => r.session === "b");
    expect(sentB).toHaveLength(1);
    expect(heldAborted).toBeGreaterThan(0);
    expect(sentB[0]!.at).toBeGreaterThanOrEqual(heldAborted);
  }, 10_000);

  it("sends a turn's complete version after every earlier cleanup's interrupted versions", async () => {
    process.env = { ...saved, TRACE_TO_TRACEROOT: "true", TRACEROOT_API_KEY: "k", TRACEROOT_HOST_URL: "http://traceroot.test" };
    const requests: Array<{ at: number; complete: boolean }> = [];
    const aborted: number[] = [];
    vi.stubGlobal("fetch", (_url: string, init: { body: Uint8Array; signal: AbortSignal }) => {
      const complete = !Buffer.from(init.body).includes(Buffer.from("interrupted: shutdown"));
      requests.push({ at: Date.now(), complete });
      // TraceRoot holds every interrupted version open until its cleanup's deadline aborts it.
      if (!complete) return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => {
        aborted.push(Date.now());
        reject(new DOMException("aborted", "AbortError"));
      }));
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    const { default: plugin } = await import("../src/index.js");

    const a = context("/a");
    const cleanA = plugin.setup(a.ctx);
    const t = new Events("ses_t", "/a");
    a.push([t.enqueued("m", "hi"), t.started(), t.delivered("m"), t.stepStarted("s")]);
    await tick();
    const flushA = cleanA(); // sends the interrupted version, held open
    await tick(30);
    const flushB = plugin.setup(context("/a").ctx)(); // the turn is unchanged: the same version again
    await tick(30);
    const c = context("/a");
    const cleanC = plugin.setup(c.ctx);
    c.push([t.text("s", "done"), t.stepEnded("s"), t.succeeded()]);
    await Promise.all([flushA, flushB]);
    await tick(50);
    await cleanC();

    expect(requests.map((r) => r.complete)).toEqual([false, false, true]);
    expect(aborted).toHaveLength(2);
    expect(requests[2]!.at).toBeGreaterThanOrEqual(Math.max(...aborted));
  }, 10_000);
});
