import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, Sender, type SenderLimits, type Transport } from "../src/export.js";
import { Logger } from "../src/log.js";
import { buildSpans } from "../src/spans.js";
import { type Turn, TurnAssembler } from "../src/turns.js";
import { Events } from "./helpers.js";

// The transports here are fakes standing in for TraceRoot; the real backend is
// exercised by the e2e acceptance checks, not by these tests.

const destination = { hostUrl: "http://traceroot.test", apiKey: "secret-key" };
const settings = { enabled: true, captureContent: true, maxChars: 20_000, debug: false };
const fast: SenderLimits = { ...DEFAULT_LIMITS, retryDelaysMs: [5, 5], attemptTimeoutMs: 200 };

function spansFor(sessionID: string) {
  const a = new TurnAssembler();
  let turn: Turn | undefined;
  for (const e of new Events(sessionID).readTurn("hello")) turn = a.handle(e) ?? turn;
  return buildSpans(turn!, { settings, hostVersion: "2.5.0" });
}

function logger() {
  const lines: string[] = [];
  return { log: new Logger((l) => lines.push(l)), lines };
}

const settle = () => new Promise((r) => setTimeout(r, 60));

describe("Sender", () => {
  it("posts protobuf with the bearer key and counts a 2xx as delivered", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; bytes: number }> = [];
    const transport: Transport = async (url, init) => {
      calls.push({ url, headers: init.headers, bytes: init.body.byteLength });
      return 202;
    };
    const { log } = logger();
    const sender = new Sender(log, transport, fast);
    expect(sender.enqueue(destination, "t1", spansFor("s1"))).toBe(true);
    await settle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://traceroot.test/api/v1/public/traces");
    expect(calls[0]!.headers["Content-Type"]).toBe("application/x-protobuf");
    expect(calls[0]!.headers.Authorization).toBe("Bearer secret-key");
    expect(sender.pending).toBe(0);
  });

  it("retries retryable failures a bounded number of times, then drops and logs without the key", async () => {
    let n = 0;
    const { log, lines } = logger();
    const sender = new Sender(log, async () => (++n, 503), fast);
    sender.enqueue(destination, "t1", spansFor("s1"));
    await settle();
    expect(n).toBe(3);
    expect(sender.pending).toBe(0);
    expect(lines.join("\n")).toContain("not delivered after 3 attempts");
    expect(lines.join("\n")).not.toContain("secret-key");
  });

  it("does not retry a rejected request", async () => {
    let n = 0;
    const { log, lines } = logger();
    const sender = new Sender(log, async () => (++n, 401), fast);
    sender.enqueue(destination, "t1", spansFor("s1"));
    await settle();
    expect(n).toBe(1);
    expect(lines.join("\n")).toContain("HTTP 401");
  });

  it("re-sends only requests that were not accepted", async () => {
    const seen: number[] = [];
    let call = 0;
    const transport: Transport = async (_url, init) => {
      seen.push(init.body.byteLength);
      call += 1;
      return call === 2 ? 500 : 200;
    };
    const sender = new Sender(logger().log, transport, { ...fast, maxSpansPerRequest: 2 });
    sender.enqueue(destination, "t1", spansFor("s1")); // 4 spans: 2 requests
    await settle();
    expect(seen).toHaveLength(3);
    expect(seen[2]).toBe(seen[1]);
  });

  it("drops the oldest waiting turn beyond the bound", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { log, lines } = logger();
    const sender = new Sender(log, async () => (await gate, 200), { ...fast, maxQueuedTurns: 2 });
    for (const s of ["s1", "s2", "s3"]) sender.enqueue(destination, s, spansFor(s));
    expect(sender.pending).toBe(2);
    expect(lines.join("\n")).toContain("dropped trace s2");
    release();
    await settle();
  });

  it("aborts the outstanding request at the shutdown deadline", async () => {
    let aborted = false;
    const transport: Transport = (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      });
    });
    const sender = new Sender(logger().log, transport, { ...fast, attemptTimeoutMs: 60_000 });
    sender.enqueue(destination, "t1", spansFor("s1"));
    const start = Date.now();
    await sender.shutdown(start + 300);
    expect(aborted).toBe(true);
    expect(Date.now() - start).toBeLessThanOrEqual(300);
    expect(sender.enqueue(destination, "t2", spansFor("s2"))).toBe(false);
  });

  it("skips retry delays once shutdown starts", async () => {
    let n = 0;
    const sender = new Sender(logger().log, async () => (++n, 503), { ...fast, retryDelaysMs: [10_000, 10_000] });
    sender.enqueue(destination, "t1", spansFor("s1"));
    await new Promise((r) => setTimeout(r, 20));
    const start = Date.now();
    await sender.shutdown(start + 1_000);
    expect(n).toBe(3);
    expect(Date.now() - start).toBeLessThan(500);
  });
});

describe("fetchTransport", () => {
  it("does not follow a redirect, so a redirect is never counted as delivered", async () => {
    const { createServer } = await import("node:http");
    const landing = createServer((_req, res) => res.end("ok"));
    const origin = createServer((req, res) => {
      req.resume();
      res.writeHead(302, { location: `http://127.0.0.1:${(landing.address() as { port: number }).port}/` });
      res.end();
    });
    await Promise.all([landing, origin].map((s) => new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()))));
    const { fetchTransport } = await import("../src/export.js");
    const status = await fetchTransport(`http://127.0.0.1:${(origin.address() as { port: number }).port}/api/v1/public/traces`, {
      body: new Uint8Array([1]), headers: {}, signal: new AbortController().signal,
    });
    await Promise.all([landing, origin].map((s) => new Promise((r) => s.close(r))));
    expect(status).toBe(302);
  });

  it("names a redirect in the warning", async () => {
    const { log, lines } = logger();
    const sender = new Sender(log, async () => 301, fast);
    sender.enqueue(destination, "t1", spansFor("s1"));
    await settle();
    expect(lines.join("\n")).toContain("redirect (HTTP 301)");
    expect(lines.join("\n")).toContain("TraceRoot API address");
    expect(sender.pending).toBe(0);
  });

  it("warns about a turn that ends after shutdown started", async () => {
    const { log, lines } = logger();
    const sender = new Sender(log, async () => 200, fast);
    await sender.shutdown(Date.now());
    expect(sender.enqueue(destination, "late", spansFor("s1"))).toBe(false);
    expect(lines.join("\n")).toContain("trace late ended after shutdown started");
  });
});

describe("errorClass", () => {
  it("names the error code when there is one", async () => {
    const { errorClass } = await import("../src/export.js");
    expect(errorClass(Object.assign(new TypeError("fetch failed"), { code: "ConnectionRefused" }))).toBe("ConnectionRefused");
    expect(errorClass(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }))).toBe("ECONNREFUSED");
    expect(errorClass(new TypeError("x"))).toBe("TypeError");
  });
});
