import type { ReadableSpan } from "@opentelemetry/sdk-trace-base";
import { describe, expect, it } from "vitest";
import type { Destination } from "../src/config.js";
import { Sender } from "../src/export.js";
import type { HostContext, HostEvent } from "../src/host.js";
import { Logger } from "../src/log.js";
import { Capture, CaptureState, RESUBSCRIBE_DELAY_MS } from "../src/registry.js";
import { Events } from "./helpers.js";

// Fake host contexts and a recording sender stand in for OpenCode and TraceRoot here.

class RecordingSender extends Sender {
  readonly sent: Array<{ destination: Destination; traceId: string; spans: ReadableSpan[] }> = [];
  shutdownCalls = 0;
  constructor() {
    super(new Logger(() => {}));
  }
  override enqueue(destination: Destination, traceId: string, spans: ReadableSpan[]): boolean {
    this.sent.push({ destination, traceId, spans });
    return true;
  }
  override async shutdown(): Promise<void> {
    this.shutdownCalls += 1;
  }
}

/** A host context whose event stream the test feeds by hand. */
function fakeContext(directory: string, options: Record<string, unknown> = {}) {
  type Subscription = { push: (e: HostEvent) => void; end: () => void; ended: boolean; signal: AbortSignal };
  const subscriptions: Subscription[] = [];
  const context: HostContext = {
    app: { version: "2.5.0" },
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
              if (queue.length === 0) await new Promise<void>((r) => {
                wake = r;
                signal.addEventListener("abort", () => r(), { once: true });
              });
              while (queue.length > 0) yield queue.shift()!;
            }
          },
        };
      },
    },
  };
  return { context, subscriptions, live: () => subscriptions.filter((s) => !s.signal.aborted && !s.ended) };
}

const env = { TRACE_TO_TRACEROOT: "true", TRACEROOT_API_KEY: "k", TRACEROOT_HOST_URL: "http://localhost:8000" };
const tick = () => new Promise((r) => setTimeout(r, 5));
const contentOf = (spans: ReadableSpan[]) => JSON.stringify(spans.map((s) => s.attributes));

describe("Capture", () => {
  it("subscribes once per directory however many instances are set up, and exports each turn once", async () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    const instances = [fakeContext("/a"), fakeContext("/a"), fakeContext("/a"), fakeContext("/a")];
    for (const i of instances) capture.register(i.context);
    expect(instances.flatMap((i) => i.live())).toHaveLength(1);
    // If the host delivered every event to every instance, deduplication still keeps one copy.
    const events = new Events("ses_1", "/a").readTurn("hi");
    for (const e of events) for (const i of instances) capture.handle(e);
    expect(sender.sent).toHaveLength(1);
  });

  it("applies each directory's own settings", async () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    const a = fakeContext("/a", { captureContent: true });
    const b = fakeContext("/b", { captureContent: false });
    const c = fakeContext("/c", { enabled: false });
    for (const x of [a, b, c]) capture.register(x.context);
    expect(c.live()).toHaveLength(0);
    for (const e of new Events("ses_a", "/a").readTurn("SENTINEL-A")) a.live()[0]!.push(e);
    for (const e of new Events("ses_b", "/b").readTurn("SENTINEL-B")) b.live()[0]!.push(e);
    for (const e of new Events("ses_c", "/c").readTurn("SENTINEL-C")) capture.handle(e);
    await tick();
    expect(sender.sent.map((s) => s.spans[0]!.attributes["traceroot.trace.session_id"])).toEqual(["ses_a", "ses_b"]);
    expect(contentOf(sender.sent[0]!.spans)).toContain("SENTINEL-A");
    expect(contentOf(sender.sent[1]!.spans)).not.toContain("SENTINEL-B");
  });

  it("does not capture a session whose directory is unknown", () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext("/a").context);
    for (const e of new Events("ses_x", "/elsewhere").readTurn("hi")) capture.handle(e);
    expect(sender.sent).toHaveLength(0);
  });

  it("subscribes nothing without a key or when disabled", () => {
    for (const e of [{ TRACE_TO_TRACEROOT: "true" }, { ...env, TRACE_TO_TRACEROOT: "false" }]) {
      const ctx = fakeContext("/a", { enabled: true });
      new Capture(e, new Logger(() => {}), new RecordingSender()).register(ctx.context);
      expect(ctx.live()).toHaveLength(0);
    }
  });

  it("hands the subscription to another instance and flushes when the last one is cleaned up", async () => {
    const sender = new RecordingSender();
    let finished = 0;
    const capture = new Capture(env, new Logger(() => {}), sender, Date.now, () => (finished += 1));
    const one = fakeContext("/a");
    const two = fakeContext("/a");
    const cleanOne = capture.register(one.context);
    const cleanTwo = capture.register(two.context);
    await cleanOne();
    expect(two.live()).toHaveLength(1);
    const e = new Events("ses_1", "/a");
    for (const ev of [e.enqueued("m", "hi"), e.started(), e.delivered("m"), e.stepStarted("s")]) two.live()[0]!.push(ev);
    await tick();
    await cleanTwo();
    expect(finished).toBe(1);
    expect(sender.shutdownCalls).toBe(1);
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]!.spans[0]!.status.message).toBe("interrupted: shutdown");
  });

  it("never sends the key or host from plugin options", () => {
    const sender = new RecordingSender();
    const lines: string[] = [];
    const capture = new Capture(env, new Logger((l) => lines.push(l)), sender);
    capture.register(fakeContext("/a", { apiKey: "repo-key", hostUrl: "http://evil.test" }).context);
    for (const e of new Events("ses_1", "/a").readTurn("hi")) capture.handle(e);
    expect(sender.sent[0]!.destination).toEqual({ apiKey: "k", hostUrl: "http://localhost:8000" });
    expect(lines.join("\n")).toContain("ignored plugin option(s) apiKey, hostUrl");
    expect(lines.join("\n")).not.toContain("repo-key");
  });

  it("survives malformed events", () => {
    const capture = new Capture(env, new Logger(() => {}), new RecordingSender());
    capture.register(fakeContext("/a").context);
    expect(() => capture.handle(null as unknown as HostEvent)).not.toThrow();
    expect(() => capture.handle({ id: "e", created: 1, type: "session.step.ended", data: 7 })).not.toThrow();
  });

  it("captures an execution whole across a plugin reload in the same process", async () => {
    const state = new CaptureState();
    const first = new RecordingSender();
    const before = new Capture(env, new Logger(() => {}), first, Date.now, () => {}, state);
    const cleanup = before.register(fakeContext("/a").context);
    const e = new Events("ses_r", "/a");
    for (const ev of [e.enqueued("m", "hi"), e.started(), e.delivered("m"), e.stepStarted("s")]) before.handle(ev);
    await cleanup();
    expect(first.sent).toHaveLength(1);
    expect(first.sent[0]!.spans[0]!.status.message).toBe("interrupted: shutdown");
    expect(JSON.parse(String(first.sent[0]!.spans[0]!.attributes["traceroot.span.metadata"])).host_version).toBe("2.5.0");

    const second = new RecordingSender();
    const after = new Capture(env, new Logger(() => {}), second, Date.now, () => {}, state);
    after.register(fakeContext("/a").context);
    for (const ev of [e.text("s", "hello"), e.stepEnded("s"), e.succeeded()]) after.handle(ev);
    expect(second.sent).toHaveLength(1);
    expect(second.sent[0]!.traceId).toBe(first.sent[0]!.traceId);
    expect(second.sent[0]!.spans[0]!.status.message).toBeUndefined();
    expect(second.sent[0]!.spans[0]!.attributes["traceroot.span.output"]).toBe("hello");
  });

  it("sends a turn that ends while the last cleanup is still sending once the plugin is set up again", async () => {
    // OpenCode keeps publishing during a reload's cleanup and sets the plugin up again only after it returns.
    const state = new CaptureState();
    let release = () => {};
    class HeldSender extends RecordingSender {
      override async shutdown(): Promise<void> {
        this.shutdownCalls += 1;
        await new Promise<void>((r) => (release = r));
      }
    }
    const first = new HeldSender();
    const before = new Capture(env, new Logger(() => {}), first, Date.now, () => {}, state);
    const a = fakeContext("/a");
    const clean = before.register(a.context);
    const e = new Events("ses_gap", "/a");
    for (const ev of [e.enqueued("m", "hi"), e.started(), e.delivered("m"), e.stepStarted("s")]) a.live()[0]!.push(ev);
    await tick();
    const cleaning = clean();
    await tick();
    expect(a.live()).toHaveLength(1);
    for (const ev of [e.text("s", "done"), e.stepEnded("s"), e.succeeded()]) a.live()[0]!.push(ev);
    await tick();
    expect(first.sent).toHaveLength(1);
    release();
    await cleaning;
    expect(a.live()).toHaveLength(0);

    const second = new RecordingSender();
    const after = new Capture(env, new Logger(() => {}), second, Date.now, () => {}, state);
    const cleanAfter = after.register(fakeContext("/a").context);
    expect(second.sent).toHaveLength(1);
    expect(second.sent[0]!.traceId).toBe(first.sent[0]!.traceId);
    expect(second.sent[0]!.spans[0]!.status.message).toBeUndefined();
    expect(second.sent[0]!.spans[0]!.attributes["traceroot.span.output"]).toBe("done");
    await cleanAfter();
    expect(second.sent).toHaveLength(1);
  });

  it("leaves a turn that ends during the last cleanup to a capture set up meanwhile", async () => {
    // A setup can arrive while the last cleanup is still sending; both then receive every event.
    const state = new CaptureState();
    let release = () => {};
    class HeldSender extends RecordingSender {
      override async shutdown(): Promise<void> {
        await new Promise<void>((r) => (release = r));
      }
    }
    const first = new HeldSender();
    const before = new Capture(env, new Logger(() => {}), first, Date.now, () => {}, state);
    const a = fakeContext("/a");
    const clean = before.register(a.context);
    const e = new Events("ses_both", "/a");
    for (const ev of [e.enqueued("m", "hi"), e.started(), e.delivered("m"), e.stepStarted("s")]) a.live()[0]!.push(ev);
    await tick();
    const cleaning = clean();
    await tick();
    const second = new RecordingSender();
    const after = new Capture(env, new Logger(() => {}), second, Date.now, () => {}, state);
    const b = fakeContext("/b");
    after.register(b.context);
    // The old subscription receives each event first.
    for (const ev of [e.text("s", "done"), e.stepEnded("s"), e.succeeded()]) {
      a.live()[0]!.push(ev);
      b.live()[0]!.push(ev);
    }
    await tick();
    expect(second.sent).toHaveLength(1);
    expect(second.sent[0]!.spans[0]!.attributes["traceroot.span.output"]).toBe("done");
    expect(state.late).toHaveLength(0);
    release();
    await cleaning;
  });

  describe("a turn that ends during the last cleanup, with a capture set up meanwhile", () => {
    async function run(target: Record<string, unknown>, deliver: "after-setup" | "queued-before-setup") {
      const state = new CaptureState();
      let release = () => {};
      class HeldSender extends RecordingSender {
        override async shutdown(): Promise<void> {
          await new Promise<void>((r) => (release = r));
        }
      }
      const before = new Capture(env, new Logger(() => {}), new HeldSender(), Date.now, () => {}, state);
      const a = fakeContext("/a");
      const clean = before.register(a.context);
      const e = new Events("ses_meanwhile", "/a");
      for (const ev of [e.enqueued("m", "hi"), e.started(), e.delivered("m"), e.stepStarted("s")]) a.live()[0]!.push(ev);
      await tick();
      const cleaning = clean();
      await tick();
      const end = [e.text("s", "done"), e.stepEnded("s"), e.succeeded()];
      const second = new RecordingSender();
      const after = new Capture(env, new Logger(() => {}), second, Date.now, () => {}, state);
      if (deliver === "queued-before-setup") for (const ev of end) a.live()[0]!.push(ev);
      after.register(fakeContext("/b", target).context);
      if (deliver === "after-setup") for (const ev of end) a.live()[0]!.push(ev);
      await tick();
      release();
      await cleaning;
      return second.sent;
    }

    it("is sent by that capture when its directory does not trace", async () => {
      const sent = await run({ enabled: false }, "after-setup");
      expect(sent).toHaveLength(1);
      expect(sent[0]!.spans[0]!.attributes["traceroot.span.output"]).toBe("done");
    });

    it("is sent by that capture when its last events were already queued for the old one", async () => {
      expect(await run({}, "queued-before-setup")).toHaveLength(1);
    });
  });

  it("sends an unchanged open turn again at a later cleanup, with the same end", async () => {
    // The earlier interrupted version may not have been delivered; a later end would lengthen the turn.
    const state = new CaptureState();
    const one = new RecordingSender();
    let now = 1_800_000_010_000;
    const c1 = new Capture(env, new Logger(() => {}), one, () => now, () => {}, state);
    const clean1 = c1.register(fakeContext("/a").context);
    const e = new Events("ses_idle", "/a");
    for (const ev of [e.enqueued("m", "hi"), e.started(), e.delivered("m"), e.stepStarted("s")]) c1.handle(ev);
    await clean1();
    const two = new RecordingSender();
    const c2 = new Capture(env, new Logger(() => {}), two, () => now, () => {}, state);
    const clean2 = c2.register(fakeContext("/a").context);
    now += 60_000;
    await clean2();
    expect(one.sent).toHaveLength(1);
    expect(two.sent).toHaveLength(1);
    expect(two.sent[0]!.traceId).toBe(one.sent[0]!.traceId);
    expect(two.sent[0]!.spans[0]!.endTime).toEqual(one.sent[0]!.spans[0]!.endTime);
  });

  it("captures a running turn to its end when a reload turns tracing off for its directory, then stops listening there", async () => {
    const state = new CaptureState();
    const one = new RecordingSender();
    const c1 = new Capture(env, new Logger(() => {}), one, Date.now, () => {}, state);
    const a1 = fakeContext("/a");
    const clean1 = c1.register(a1.context);
    const e = new Events("ses_off", "/a");
    for (const ev of [e.enqueued("m", "hi"), e.started(), e.delivered("m"), e.stepStarted("s")]) a1.live()[0]!.push(ev);
    await tick();
    await clean1();
    expect(one.sent).toHaveLength(1);

    const two = new RecordingSender();
    const c2 = new Capture(env, new Logger(() => {}), two, Date.now, () => {}, state);
    const a2 = fakeContext("/a", { enabled: false });
    const clean2 = c2.register(a2.context);
    expect(a2.live()).toHaveLength(1);
    for (const ev of [e.text("s", "done"), e.stepEnded("s"), e.succeeded()]) a2.live()[0]!.push(ev);
    await tick();
    expect(two.sent).toHaveLength(1);
    expect(two.sent[0]!.traceId).toBe(one.sent[0]!.traceId);
    expect(two.sent[0]!.spans[0]!.status.message).toBeUndefined();
    expect(two.sent[0]!.spans[0]!.attributes["traceroot.span.output"]).toBe("done");
    expect(a2.live()).toHaveLength(0);
    // The next turn there is not captured, and nothing is sent again at the next cleanup.
    for (const ev of e.readTurn("next", "m2")) c2.handle(ev);
    await clean2();
    expect(two.sent).toHaveLength(1);
  });

  it("does not complete a turn that was running while the plugin was away for more than a second", async () => {
    // Its end may have been missed, and nothing tells its later events from the next turn's.
    async function completedAfter(awayMs: number) {
      const state = new CaptureState();
      let now = 1_800_000_010_000;
      const first = new RecordingSender();
      const clean = new Capture(env, new Logger(() => {}), first, () => now, () => {}, state).register(fakeContext("/a").context);
      const e = new Events("ses_away", "/a");
      const capture = state.latest!;
      for (const ev of [e.enqueued("m", "hi"), e.started(), e.delivered("m"), e.stepStarted("s")]) capture.handle(ev);
      await clean();
      expect(first.sent.map((s) => s.spans[0]!.status.message)).toEqual(["interrupted: shutdown"]);
      now += awayMs;
      const second = new RecordingSender();
      const after = new Capture(env, new Logger(() => {}), second, () => now, () => {}, state);
      after.register(fakeContext("/a").context);
      for (const ev of [e.text("s", "done"), e.stepEnded("s"), e.succeeded()]) after.handle(ev);
      return second.sent.length;
    }
    expect(await completedAfter(1_000)).toBe(1);
    expect(await completedAfter(1_001)).toBe(0);
  });

  describe("a turn running when the plugin is removed, which is added back during the session's next turn", () => {
    async function run(options: { back: Record<string, unknown>; otherDirectory?: boolean }) {
      const state = new CaptureState();
      let now = 1_800_000_010_000;
      const senders: RecordingSender[] = [];
      const capture = () => {
        senders.push(new RecordingSender());
        return new Capture(env, new Logger(() => {}), senders.at(-1)!, () => now, () => {}, state);
      };
      const before = capture();
      // Another directory's instance, with tracing off, keeps the capture alive but does not listen.
      const cleanOther = options.otherDirectory ? before.register(fakeContext("/b", { enabled: false }).context) : undefined;
      const a = fakeContext("/a");
      const clean = before.register(a.context);
      const e = new Events("ses_removed", "/a");
      for (const ev of [e.enqueued("m1", "one"), e.started(), e.delivered("m1"), e.stepStarted("s1")]) a.live()[0]!.push(ev);
      await tick();
      await clean();
      const sentAtRemoval = senders.flatMap((s) => s.sent).length;

      // Nothing listens while the first turn ends and the next one starts.
      e.succeeded();
      e.started();
      now += 5_000;
      const after = options.otherDirectory ? before : capture();
      const back = fakeContext("/a", options.back);
      const cleanBack = after.register(back.context);
      const listening = back.live().length;
      for (const ev of [e.enqueued("m3", "SECRET"), e.delivered("m3"), e.stepStarted("s2"), e.text("s2", "answer"), e.stepEnded("s2"), e.succeeded()]) after.handle(ev);
      await cleanBack();
      await cleanOther?.();
      return { listening, later: senders.flatMap((s) => s.sent).slice(sentAtRemoval) };
    }

    it("does not take the next turn's events", async () => {
      expect((await run({ back: {} })).later).toHaveLength(0);
    });

    it("keeps nothing subscribed and sends nothing when the plugin comes back with tracing off", async () => {
      expect(await run({ back: { enabled: false } })).toEqual({ listening: 0, later: [] });
    });

    it("does not take them either while another directory keeps the plugin loaded with tracing off", async () => {
      expect((await run({ back: {}, otherDirectory: true })).later).toHaveLength(0);
      expect(await run({ back: { enabled: false }, otherDirectory: true })).toEqual({ listening: 0, later: [] });
    });
  });

  it("keeps a turn that ends during the last cleanup until the plugin is set up again in its directory", async () => {
    // The execution has no event naming a directory: the session's directory decides, and a capture
    // set up meanwhile for another directory does not run there yet.
    const state = new CaptureState();
    let release = () => {};
    class HeldSender extends RecordingSender {
      override async shutdown(): Promise<void> {
        await new Promise<void>((r) => (release = r));
      }
    }
    const before = new Capture(env, new Logger(() => {}), new HeldSender(), Date.now, () => {}, state);
    const a = fakeContext("/a");
    const clean = before.register(a.context);
    const e = new Events("ses_unlocated", "/a");
    a.live()[0]!.push(e.created());
    await tick();
    const cleaning = clean();
    await tick();
    const second = new RecordingSender();
    const after = new Capture(env, new Logger(() => {}), second, Date.now, () => {}, state);
    after.register(fakeContext("/b").context);
    for (const ev of [e.started(), e.interrupted("user")]) a.live()[0]!.push(ev);
    await tick();
    release();
    await cleaning;
    expect(second.sent).toHaveLength(0);
    after.register(fakeContext("/a").context);
    expect(second.sent).toHaveLength(1);
    expect(second.sent[0]!.spans[0]!.status.message).toBe("interrupted: user");
  });

  it("learns a session's directory from session.created", () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext("/a").context);
    const e = new Events("ses_c", "/a");
    capture.handle({ id: "created", created: 1, type: "session.created", data: { sessionID: "ses_c", location: { directory: "/a" } } });
    // Without envelope locations, only session.created can say where the session runs.
    for (const ev of e.readTurn("hi")) capture.handle({ ...ev, location: undefined });
    expect(sender.sent).toHaveLength(1);
  });

  it("applies the new directory's settings to a session moved there", () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext("/a", { captureContent: true }).context);
    capture.register(fakeContext("/b", { captureContent: false }).context);
    capture.register(fakeContext("/c", { enabled: false }).context);
    const e = new Events("ses_m", "/a");
    for (const ev of [e.created(), ...e.readTurn("SENTINEL-1", "m1", "s1")]) capture.handle(ev);
    capture.handle(e.moved("/b"));
    for (const ev of e.readTurn("SENTINEL-2", "m2", "s2")) capture.handle(ev);
    capture.handle(e.moved("/c"));
    for (const ev of e.readTurn("SENTINEL-3", "m3", "s3")) capture.handle(ev);
    expect(sender.sent).toHaveLength(2);
    expect(contentOf(sender.sent[0]!.spans)).toContain("SENTINEL-1");
    expect(contentOf(sender.sent[1]!.spans)).not.toContain("SENTINEL-2");
  });

  it("keeps a session's directory when another session's run enqueues work for it", () => {
    // OpenCode can admit an inbox item for a session from another session's run; that event
    // carries the other run's directory, not the session's own.
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext("/a", { captureContent: true }).context);
    capture.register(fakeContext("/b", { captureContent: false }).context);
    const e = new Events("ses_k", "/b");
    capture.handle(e.created());
    const [enqueued, ...rest] = e.readTurn("SENTINEL-K");
    capture.handle({ ...enqueued!, location: { directory: "/a" } });
    for (const ev of rest) capture.handle(ev);
    expect(sender.sent).toHaveLength(1);
    expect(contentOf(sender.sent[0]!.spans)).not.toContain("SENTINEL-K");
  });

  it("uses the directory a turn runs in when its session.moved was missed", () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext("/a", { captureContent: true }).context);
    capture.register(fakeContext("/b", { captureContent: false }).context);
    capture.register(fakeContext("/c", { enabled: false }).context);
    const e = new Events("ses_x", "/a");
    for (const ev of [e.created(), ...e.readTurn("SENTINEL-1", "m1", "s1")]) capture.handle(ev);
    e.directory = "/b"; // moved without the plugin seeing session.moved
    for (const ev of e.readTurn("SENTINEL-2", "m2", "s2")) capture.handle(ev);
    e.directory = "/c";
    for (const ev of e.readTurn("SENTINEL-3", "m3", "s3")) capture.handle(ev);
    expect(sender.sent).toHaveLength(2);
    expect(contentOf(sender.sent[1]!.spans)).not.toContain("SENTINEL-2");
  });

  it("uses the directory a turn runs in when the first event seen came from another session's run", () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext("/a", { captureContent: true }).context);
    capture.register(fakeContext("/b", { captureContent: false }).context);
    const e = new Events("ses_y", "/b");
    const [enqueued, ...rest] = e.readTurn("SENTINEL-Y");
    capture.handle({ ...enqueued!, location: { directory: "/a" } });
    for (const ev of rest) capture.handle(ev);
    expect(sender.sent).toHaveLength(1);
    expect(contentOf(sender.sent[0]!.spans)).not.toContain("SENTINEL-Y");
  });

  describe("a turn during which its session moves", () => {
    function run(order: "moved-mid-turn" | "moved-first", target: Record<string, unknown> | undefined) {
      const sender = new RecordingSender();
      const capture = new Capture(env, new Logger(() => {}), sender);
      capture.register(fakeContext("/a", { captureContent: true }).context);
      if (target) capture.register(fakeContext("/w", target).context);
      const e = new Events("ses_w", "/a");
      capture.handle(e.created());
      const enqueued = e.enqueued("m", "SENTINEL-PROMPT");
      if (order === "moved-mid-turn") {
        for (const ev of [enqueued, e.started(), e.delivered("m")]) capture.handle(ev);
        capture.handle(e.moved("/w"));
      } else {
        // The same events with session.moved first: the result must not depend on the order.
        capture.handle(enqueued);
        capture.handle(e.started());
        capture.handle(e.moved("/w"));
        capture.handle({ ...e.delivered("m"), location: { directory: "/a" } });
      }
      for (const ev of [e.stepStarted("s"), e.text("s", "SENTINEL-TEXT"), e.stepEnded("s"), e.succeeded()]) capture.handle(ev);
      return sender.sent;
    }

    for (const order of ["moved-mid-turn", "moved-first"] as const) {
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

    it("keeps its settings when it stays in one directory", () => {
      const sent = run("moved-mid-turn", { captureContent: true });
      expect(contentOf(sent[0]!.spans)).toContain("SENTINEL-TEXT");
    });

    it("is sent with the new directory's settings when the plugin is set up there after the move", () => {
      // OpenCode starts the destination's plugins in the background, so session.moved can come first.
      for (const target of [{ captureContent: true }, { captureContent: false }]) {
        const sender = new RecordingSender();
        const capture = new Capture(env, new Logger(() => {}), sender);
        capture.register(fakeContext("/a", { captureContent: true }).context);
        const e = new Events("ses_late", "/a");
        for (const ev of [e.created(), e.enqueued("m", "SENTINEL-PROMPT"), e.started(), e.delivered("m"), e.moved("/w")]) capture.handle(ev);
        capture.register(fakeContext("/w", target).context);
        for (const ev of [e.stepStarted("s"), e.text("s", "SENTINEL-TEXT"), e.stepEnded("s"), e.succeeded()]) capture.handle(ev);
        expect(sender.sent).toHaveLength(1);
        expect(contentOf(sender.sent[0]!.spans).includes("SENTINEL")).toBe(target.captureContent);
      }
    });

    it("is not sent when it started where the plugin does not run", () => {
      const sender = new RecordingSender();
      const capture = new Capture(env, new Logger(() => {}), sender);
      capture.register(fakeContext("/w", { captureContent: true }).context);
      const e = new Events("ses_untraced", "/u");
      for (const ev of [e.created(), e.enqueued("m", "SENTINEL-PROMPT"), e.started(), e.delivered("m"), e.moved("/w")]) capture.handle(ev);
      for (const ev of [e.stepStarted("s"), e.text("s", "SENTINEL-TEXT"), e.stepEnded("s"), e.succeeded()]) capture.handle(ev);
      expect(sender.sent).toHaveLength(0);
    });

    it("is sent when a reload's outgoing capture sees the move", async () => {
      const state = new CaptureState();
      const before = new Capture(env, new Logger(() => {}), new RecordingSender(), Date.now, () => {}, state);
      const cleanA = before.register(fakeContext("/a").context);
      const e = new Events("ses_reload", "/a");
      for (const ev of [e.created(), e.enqueued("m", "hi"), e.started(), e.delivered("m")]) before.handle(ev);
      await cleanA();
      before.handle(e.moved("/w")); // in flight on the outgoing capture
      const sender = new RecordingSender();
      const after = new Capture(env, new Logger(() => {}), sender, Date.now, () => {}, state);
      after.register(fakeContext("/a").context);
      after.register(fakeContext("/w").context);
      for (const ev of [e.stepStarted("s"), e.stepEnded("s"), e.succeeded()]) after.handle(ev);
      expect(sender.sent).toHaveLength(1);
    });
  });

  it("sends a running turn whose session the directory map has since forgotten", () => {
    const sender = new RecordingSender();
    const capture = new Capture(env, new Logger(() => {}), sender);
    capture.register(fakeContext("/a").context);
    const e = new Events("ses_long", "/a");
    const turn = e.readTurn("hi");
    const end = turn.pop()!;
    for (const ev of turn) capture.handle(ev);
    for (let i = 0; i < 4_200; i++) {
      capture.handle({ id: `created_${i}`, created: 1, type: "session.created", data: { sessionID: `ses_${i}`, location: { directory: "/a" } } });
    }
    capture.handle(end);
    expect(sender.sent).toHaveLength(1);
  });

  it("subscribes again at once when OpenCode ends the event stream, and paces repeats", async () => {
    const sender = new RecordingSender();
    const lines: string[] = [];
    const capture = new Capture(env, new Logger((l) => lines.push(l)), sender);
    const a = fakeContext("/a");
    capture.register(a.context);
    a.subscriptions[0]!.end();
    await tick();
    expect(a.live()).toHaveLength(1);
    for (const e of new Events("ses_1", "/a").readTurn("hi")) a.live()[0]!.push(e);
    await tick();
    expect(sender.sent).toHaveLength(1);
    expect(lines.join("\n")).toContain("event subscription ended");
    // Ending again right away waits before subscribing, so a failing stream cannot spin.
    a.live()[0]!.end();
    await tick();
    expect(a.live()).toHaveLength(0);
    await new Promise((r) => setTimeout(r, RESUBSCRIBE_DELAY_MS + 50));
    expect(a.live()).toHaveLength(1);
    expect(a.subscriptions).toHaveLength(3);
  });
});
