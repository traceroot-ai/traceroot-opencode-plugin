import { SpanStatusCode } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";
import type { Settings } from "../src/config.js";
import { buildSpans, errorMessage, ROOT_NAME } from "../src/spans.js";
import { type Turn, TurnAssembler } from "../src/turns.js";
import { Events } from "./helpers.js";

const on: Settings = { enabled: true, captureContent: true, maxChars: 20_000, debug: false };
const off: Settings = { ...on, captureContent: false };

function turnOf(events: ReturnType<Events["readTurn"]>): Turn {
  const a = new TurnAssembler();
  let turn: Turn | undefined;
  for (const e of events) turn = a.handle(e) ?? turn;
  return turn!;
}

const byType = (spans: ReturnType<typeof buildSpans>, type: string) =>
  spans.filter((s) => s.attributes["traceroot.span.type"] === type);
const meta = (span: ReturnType<typeof buildSpans>[number]) => JSON.parse(String(span.attributes["traceroot.span.metadata"]));

describe("buildSpans", () => {
  const e = new Events("ses_1");
  const turn = turnOf(e.readTurn("read notes.txt"));
  const spans = buildSpans(turn, { settings: on, hostVersion: "2.5.0" });

  it("builds a root, one LLM span per step and one TOOL span per call", () => {
    expect(byType(spans, "AGENT")).toHaveLength(1);
    expect(byType(spans, "LLM")).toHaveLength(2);
    expect(byType(spans, "TOOL")).toHaveLength(1);
    const root = spans[0]!;
    expect(root.name).toBe(ROOT_NAME);
    expect(root.parentSpanContext).toBeUndefined();
    const [firstStep] = byType(spans, "LLM");
    expect(byType(spans, "TOOL")[0]!.parentSpanContext!.spanId).toBe(firstStep!.spanContext().spanId);
    for (const s of spans) {
      expect(s.attributes["traceroot.trace.session_id"]).toBe("ses_1");
      expect(s.spanContext().traceId).toBe(root.spanContext().traceId);
    }
  });

  it("is deterministic", () => {
    const again = buildSpans(turnOf(new Events("ses_1").readTurn("read notes.txt")), { settings: on, hostVersion: "2.5.0" });
    expect(again.map((s) => s.spanContext().spanId)).toEqual(spans.map((s) => s.spanContext().spanId));
    expect(again.map((s) => s.startTime)).toEqual(spans.map((s) => s.startTime));
  });

  it("maps usage once per step, net of cache, with reasoning in output and no cost", () => {
    const [step] = byType(spans, "LLM");
    expect(step!.attributes).toMatchObject({
      "traceroot.llm.model": "claude-haiku-4-5",
      "gen_ai.system": "anthropic",
      "gen_ai.usage.input_tokens": 3,
      "gen_ai.usage.output_tokens": 6,
      "gen_ai.usage.cache_read.input_tokens": 5269,
      "gen_ai.usage.cache_creation.input_tokens": 326,
      "traceroot.llm.usage.input_is_net": true,
    });
    const keys = spans.flatMap((s) => Object.keys(s.attributes));
    expect(keys.filter((k) => k.includes("cost"))).toEqual([]);
    expect(byType(spans, "AGENT")[0]!.attributes["gen_ai.usage.input_tokens"]).toBeUndefined();
  });

  it("adds reasoning to output", () => {
    const r = new Events("ses_r");
    const t = turnOf([r.started(), r.stepStarted("m"), r.stepEnded("m", { input: 10, output: 5, reasoning: 7, cache: { read: 0, write: 0 } }), r.succeeded()]);
    const [step] = byType(buildSpans(t, { settings: on, hostVersion: "2.5.0" }), "LLM");
    expect(step!.attributes["gen_ai.usage.output_tokens"]).toBe(12);
    expect(step!.attributes["gen_ai.usage.reasoning_tokens"]).toBe(7);
  });

  it("uses host event times", () => {
    const root = spans[0]!;
    expect(root.startTime).toEqual([Math.floor(turn.startedAt / 1000), (turn.startedAt % 1000) * 1e6]);
    for (const s of spans.slice(1)) {
      expect(s.startTime[0] * 1e3 + s.startTime[1] / 1e6).toBeGreaterThanOrEqual(root.startTime[0] * 1e3 + root.startTime[1] / 1e6);
      expect(s.endTime[0] * 1e3 + s.endTime[1] / 1e6).toBeLessThanOrEqual(root.endTime[0] * 1e3 + root.endTime[1] / 1e6);
    }
  });

  it("captures content when on and drops it when off", () => {
    expect(spans[0]!.attributes["traceroot.span.input"]).toBe("read notes.txt");
    expect(spans[0]!.attributes["traceroot.span.output"]).toBe("The file says hello.");
    const quiet = buildSpans(turn, { settings: off, hostVersion: "2.5.0" });
    const all = JSON.stringify(quiet.map((s) => s.attributes));
    expect(all).not.toContain("read notes.txt");
    expect(all).not.toContain("file contents");
    expect(all).not.toContain("notes.txt");
    expect(byType(quiet, "TOOL")[0]!.attributes["gen_ai.tool.name"]).toBe("read");
  });

  it("truncates long content and flags it", () => {
    const t = turnOf(new Events("ses_t").readTurn("x".repeat(50)));
    const [root] = buildSpans(t, { settings: { ...on, maxChars: 10 }, hostVersion: "2.5.0" });
    expect(String(root!.attributes["traceroot.span.input"])).toMatch(/^x{10}…\[truncated 40 chars\]$/);
    expect(meta(root!).truncated).toBe(true);
  });
});

describe("status", () => {
  it("marks a failed tool ERROR but keeps the root OK when the execution succeeded", () => {
    const e = new Events("ses_s");
    const t = turnOf([e.started(), e.stepStarted("m"), e.toolInput("m", "c", "read"), e.toolCalled("m", "c", { filePath: "missing.txt" }),
      e.toolFailed("m", "c", "File not found: missing.txt"), e.stepEnded("m"), e.succeeded()]);
    const spans = buildSpans(t, { settings: on, hostVersion: "2.5.0" });
    expect(spans[0]!.status.code).toBe(SpanStatusCode.OK);
    expect(byType(spans, "TOOL")[0]!.status).toEqual({ code: SpanStatusCode.ERROR, message: "ToolError: File not found: missing.txt" });
  });

  it("marks the root ERROR on a failed or interrupted execution", () => {
    const e = new Events("ses_f");
    const failed = buildSpans(turnOf([e.started(), e.failed("ProviderModelNotFoundError", "no such model", 404)]), { settings: on, hostVersion: "x" });
    expect(failed[0]!.status).toEqual({ code: SpanStatusCode.ERROR, message: "ProviderModelNotFoundError (HTTP 404): no such model" });
    const interrupted = buildSpans(turnOf([e.started(), e.interrupted("user")]), { settings: on, hostVersion: "x" });
    expect(interrupted[0]!.status).toEqual({ code: SpanStatusCode.ERROR, message: "interrupted: user" });
    expect(meta(interrupted[0]!)).toMatchObject({ terminal: "interrupted", interrupted_reason: "user" });
  });

  it("keeps error message text out when content capture is off", () => {
    expect(errorMessage({ type: "ToolError", message: "File not found: /secret/path" }, off)).toBe("ToolError");
    expect(errorMessage({ type: "APIError", message: "prompt echoed", status: 400 }, off)).toBe("APIError (HTTP 400)");
    expect(errorMessage({ type: "APIError", message: "x".repeat(30), status: 400 }, { ...on, maxChars: 12 }))
      .toBe("APIError (HT…[truncated 39 chars]");
  });
});
