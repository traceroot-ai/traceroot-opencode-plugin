import { SpanStatusCode } from '@opentelemetry/api';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import { describe, expect, it } from 'vitest';
import type { Settings } from '../src/config.js';
import { estimateSpanBytes } from '../src/size.js';
import { buildSpans, errorMessage, ROOT_NAME } from '../src/spans.js';
import { type Turn, TurnAssembler } from '../src/turns.js';
import { Events } from './helpers.js';

const on: Settings = { enabled: true, captureContent: true, maxChars: 20_000, debug: false };
const off: Settings = { ...on, captureContent: false };

function turnOf(events: ReturnType<Events['readTurn']>): Turn {
  const a = new TurnAssembler();
  let turn: Turn | undefined;
  for (const e of events) turn = a.handle(e) ?? turn;
  return turn!;
}

const byType = (spans: ReturnType<typeof buildSpans>, type: string) =>
  spans.filter((s) => s.attributes['traceroot.span.type'] === type);
const meta = (span: ReturnType<typeof buildSpans>[number]) =>
  JSON.parse(String(span.attributes['traceroot.span.metadata']));

describe('buildSpans', () => {
  const e = new Events('ses_1');
  const turn = turnOf(e.readTurn('read notes.txt'));
  const spans = buildSpans(turn, { settings: on, hostVersion: '2.5.0' });

  it('builds a root, one LLM span per step and one TOOL span per call', () => {
    expect(byType(spans, 'AGENT')).toHaveLength(1);
    expect(byType(spans, 'LLM')).toHaveLength(2);
    expect(byType(spans, 'TOOL')).toHaveLength(1);
    const root = spans[0]!;
    expect(root.name).toBe(ROOT_NAME);
    expect(root.parentSpanContext).toBeUndefined();
    const [firstStep] = byType(spans, 'LLM');
    expect(byType(spans, 'TOOL')[0]!.parentSpanContext!.spanId).toBe(
      firstStep!.spanContext().spanId,
    );
    for (const s of spans) {
      expect(s.attributes['traceroot.trace.session_id']).toBe('ses_1');
      expect(s.spanContext().traceId).toBe(root.spanContext().traceId);
    }
  });

  it('is deterministic', () => {
    const again = buildSpans(turnOf(new Events('ses_1').readTurn('read notes.txt')), {
      settings: on,
      hostVersion: '2.5.0',
    });
    expect(again.map((s) => s.spanContext().spanId)).toEqual(
      spans.map((s) => s.spanContext().spanId),
    );
    expect(again.map((s) => s.startTime)).toEqual(spans.map((s) => s.startTime));
  });

  it('maps usage once per step, net of cache, with reasoning in output and no cost', () => {
    const [step] = byType(spans, 'LLM');
    expect(step!.attributes).toMatchObject({
      'traceroot.llm.model': 'claude-haiku-4-5',
      'gen_ai.system': 'anthropic',
      'gen_ai.usage.input_tokens': 3,
      'gen_ai.usage.output_tokens': 6,
      'gen_ai.usage.cache_read.input_tokens': 5269,
      'gen_ai.usage.cache_creation.input_tokens': 326,
      'traceroot.llm.usage.input_is_net': true,
    });
    expect(meta(step!)).toMatchObject({ provider: 'anthropic' });
    const keys = spans.flatMap((s) => Object.keys(s.attributes));
    expect(keys.filter((k) => k.includes('cost'))).toEqual([]);
    expect(byType(spans, 'AGENT')[0]!.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
  });

  it('adds reasoning to output', () => {
    const r = new Events('ses_r');
    const t = turnOf([
      r.started(),
      r.stepStarted('m'),
      r.stepEnded('m', { input: 10, output: 5, reasoning: 7, cache: { read: 0, write: 0 } }),
      r.succeeded(),
    ]);
    const [step] = byType(buildSpans(t, { settings: on, hostVersion: '2.5.0' }), 'LLM');
    expect(step!.attributes['gen_ai.usage.output_tokens']).toBe(12);
    expect(step!.attributes['gen_ai.usage.reasoning_tokens']).toBe(7);
  });

  it('uses host event times', () => {
    const root = spans[0]!;
    expect(root.startTime).toEqual([
      Math.floor(turn.startedAt / 1000),
      (turn.startedAt % 1000) * 1e6,
    ]);
    for (const s of spans.slice(1)) {
      expect(s.startTime[0] * 1e3 + s.startTime[1] / 1e6).toBeGreaterThanOrEqual(
        root.startTime[0] * 1e3 + root.startTime[1] / 1e6,
      );
      expect(s.endTime[0] * 1e3 + s.endTime[1] / 1e6).toBeLessThanOrEqual(
        root.endTime[0] * 1e3 + root.endTime[1] / 1e6,
      );
    }
  });

  it('captures content when on and drops it when off', () => {
    expect(spans[0]!.attributes['traceroot.span.input']).toBe('read notes.txt');
    expect(spans[0]!.attributes['traceroot.span.output']).toBe('The file says hello.');
    const quiet = buildSpans(turn, { settings: off, hostVersion: '2.5.0' });
    const all = JSON.stringify(quiet.map((s) => s.attributes));
    expect(all).not.toContain('read notes.txt');
    expect(all).not.toContain('file contents');
    expect(all).not.toContain('notes.txt');
    expect(byType(quiet, 'TOOL')[0]!.attributes['gen_ai.tool.name']).toBe('read');
  });

  it('shows a prompt sent during the turn on the model call that received it', () => {
    const r = new Events('ses_steer');
    const t = turnOf([
      r.enqueued('msg_1', 'first'),
      r.started(),
      r.delivered('msg_1'),
      r.stepStarted('a1'),
      r.toolInput('a1', 'call_1', 'bash'),
      r.toolCalled('a1', 'call_1', { command: 'sleep 9' }),
      r.enqueued('msg_2', 'check the tests too'),
      r.toolSuccess('a1', 'call_1', 'done'),
      r.stepEnded('a1'),
      r.delivered('msg_2'),
      r.stepStarted('a2'),
      r.text('a2', 'Looking.'),
      r.stepEnded('a2'),
      r.enqueued('msg_3', 'and the docs'),
      r.delivered('msg_3'),
      r.stepStarted('a3'),
      r.text('a3', 'Done.'),
      r.stepEnded('a3'),
      r.succeeded(),
    ]);
    const s = buildSpans(t, { settings: on, hostVersion: '2.5.0' });
    const [a1, a2, a3] = byType(s, 'LLM');
    expect(a1!.attributes['traceroot.span.input']).toBe('first');
    expect(JSON.parse(String(a2!.attributes['traceroot.span.input']))).toEqual({
      tool_results: [{ tool: 'bash', output: 'done' }],
      prompt: 'check the tests too',
    });
    expect(a3!.attributes['traceroot.span.input']).toBe('and the docs');
    expect(s[0]!.attributes['traceroot.span.input']).toBe(
      'first\n\ncheck the tests too\n\nand the docs',
    );
  });

  it("shows a failed tool's error in the input of the call after it", () => {
    const e = new Events('ses_fe');
    const t = turnOf([
      e.started(),
      e.stepStarted('m1'),
      e.toolInput('m1', 'c1', 'read'),
      e.toolCalled('m1', 'c1', { filePath: 'missing.txt' }),
      e.toolFailed('m1', 'c1', 'File not found: missing.txt'),
      e.toolInput('m1', 'c2', 'bash'),
      e.toolCalled('m1', 'c2', { command: 'ls' }),
      e.toolSuccess('m1', 'c2', 'a.txt'),
      e.stepEnded('m1'),
      e.stepStarted('m2'),
      e.text('m2', 'It is missing.'),
      e.stepEnded('m2'),
      e.succeeded(),
    ]);
    const [, m2] = byType(buildSpans(t, { settings: on, hostVersion: '2.5.0' }), 'LLM');
    expect(JSON.parse(String(m2!.attributes['traceroot.span.input']))).toEqual([
      { tool: 'read', error: 'File not found: missing.txt' },
      { tool: 'bash', output: 'a.txt' },
    ]);
    const [, hidden] = byType(buildSpans(t, { settings: off, hostVersion: '2.5.0' }), 'LLM');
    expect(hidden!.attributes['traceroot.span.input']).toBeUndefined();
  });

  it('says whether the model provider ran a tool', () => {
    expect(meta(byType(spans, 'TOOL')[0]!)).toEqual({ provider_executed: true });
  });

  it('gives calls that reuse a call id in different steps their own spans', () => {
    const r = new Events('ses_dup');
    const t = turnOf([
      r.started(),
      r.stepStarted('m1'),
      r.toolCalled('m1', 'call_0', {}),
      r.toolSuccess('m1', 'call_0', 'a'),
      r.stepEnded('m1'),
      r.stepStarted('m2'),
      r.toolCalled('m2', 'call_0', {}),
      r.toolSuccess('m2', 'call_0', 'b'),
      r.stepEnded('m2'),
      r.succeeded(),
    ]);
    const tools = byType(buildSpans(t, { settings: on, hostVersion: '2.5.0' }), 'TOOL');
    expect(new Set(tools.map((s) => s.spanContext().spanId)).size).toBe(2);
  });

  it('truncates long content and flags it', () => {
    const t = turnOf(new Events('ses_t').readTurn('x'.repeat(50)));
    const [root] = buildSpans(t, { settings: { ...on, maxChars: 10 }, hostVersion: '2.5.0' });
    expect(String(root!.attributes['traceroot.span.input'])).toMatch(
      /^x{10}…\[truncated 40 chars\]$/,
    );
    expect(meta(root!).truncated).toBe(true);
  });

  it("sends OpenCode's error type as an exception event, without the message, on each failed span", () => {
    // TraceRoot reads a span's error type from its exception event.
    const f = new Events('ses_err');
    const failed = turnOf([
      f.enqueued('m', 'p'),
      f.started(),
      f.delivered('m'),
      f.stepStarted('s1'),
      f.toolInput('s1', 't1', 'read'),
      f.toolCalled('s1', 't1', { filePath: 'x' }),
      f.toolFailed('s1', 't1', 'SECRET path'),
      f.stepFailed('s1', 'SECRET body'),
      f.failed('ProviderAuthError', 'SECRET key'),
    ]);
    const spans = buildSpans(failed, { settings: on, hostVersion: '2.5.0' });
    const types = spans.map((s) => [
      s.attributes['traceroot.span.type'],
      s.events.map((ev) => [ev.name, ev.attributes]),
    ]);
    expect(types).toEqual([
      ['AGENT', [['exception', { 'exception.type': 'ProviderAuthError' }]]],
      ['LLM', [['exception', { 'exception.type': 'APIError' }]]],
      ['TOOL', [['exception', { 'exception.type': 'ToolError' }]]],
    ]);
    // The request-size estimate counts it: never below what the span adds to a request.
    const size = (list: typeof spans) => ProtobufTraceSerializer.serializeRequest(list)!.length;
    const long = {
      ...spans[0]!,
      events: [{ ...spans[0]!.events[0]!, attributes: { 'exception.type': 'é'.repeat(5_000) } }],
    };
    for (const s of [...spans, long])
      expect(estimateSpanBytes(s)).toBeGreaterThanOrEqual(size([s, s]) - size([s]));
    expect(
      byType(buildSpans(turn, { settings: on, hostVersion: '2.5.0' }), 'AGENT')[0]!.events,
    ).toEqual([]);
  });

  it('gives a call without an end no error in a turn that succeeded', () => {
    const g = new Events('ses_gap');
    const spans = buildSpans(
      turnOf([g.started(), g.stepStarted('m'), g.toolCalled('m', 'c', {}), g.succeeded()]),
      { settings: on, hostVersion: '2.5.0' },
    );
    expect(spans.map((s) => [s.status.code, s.events.length])).toEqual([
      [SpanStatusCode.OK, 0],
      [SpanStatusCode.UNSET, 0],
      [SpanStatusCode.UNSET, 0],
    ]);
  });

  it('never cuts inside a surrogate pair, and never sends an unpaired one', () => {
    const t = turnOf(new Events('ses_u').readTurn('a😀😀'));
    const [root] = buildSpans(t, { settings: { ...on, maxChars: 2 }, hostVersion: '2.5.0' });
    expect(root!.attributes['traceroot.span.input']).toBe('a…[truncated 4 chars]');
    // protobufjs writes an unpaired surrogate in a short string as bytes that are not UTF-8
    // (ED A0..BF), which TraceRoot cannot decode.
    const u = new Events('ses_u2');
    const lone = turnOf([
      u.started(),
      u.stepStarted('m'),
      u.toolInput('m', 'c', 'mcp_\uD83D'),
      u.toolCalled('m', 'c', {}),
      u.toolSuccess('m', 'c', '\uDC00'),
      u.stepEnded('m'),
      u.succeeded(),
    ]);
    const body = ProtobufTraceSerializer.serializeRequest(
      buildSpans(lone, { settings: on, hostVersion: '2.5.0' }),
    )!;
    const surrogateBytes = body.findIndex((b, i) => b === 0xed && (body[i + 1]! & 0xe0) === 0xa0);
    expect(surrogateBytes).toBe(-1);
  });
});

describe('OpenCode 2 compaction', () => {
  it('traces the summary and its usage between model calls under the turn root', () => {
    const e = new Events().at(1_000);
    const t = turnOf([
      e.started(),
      e.stepStarted('a', 'first'),
      e.toolInput('a', 'c', 'read'),
      e.toolCalled('a', 'c', {}),
      e.toolSuccess('a', 'c', 'notes'),
      e.stepEnded('a'),
      e.enqueued('q', 'continue'),
      e.delivered('q'),
      e.at(1_990).compactionStarted(),
      e.at(2_990).compactionEnded('summary'),
      e.stepStarted('b', 'second'),
      e.stepEnded('b'),
      e.succeeded(),
    ]);
    const spans = buildSpans(t, { settings: on, hostVersion: '2.5.0' });
    const calls = byType(spans, 'LLM');
    expect(calls.map((s) => s.name)).toEqual(['first', 'summary-model', 'second']);
    const summary = calls[1]!;
    expect(summary.parentSpanContext?.spanId).toBe(spans[0]!.spanContext().spanId);
    expect(summary.startTime).toEqual([2, 0]);
    expect(summary.endTime).toEqual([3, 0]);
    expect(summary.status.code).toBe(SpanStatusCode.OK);
    expect(meta(summary)).toEqual({ compaction: true, reason: 'auto', provider: 'openai' });
    expect(summary.attributes).toMatchObject({
      'traceroot.llm.model': 'summary-model',
      'gen_ai.system': 'openai',
      'gen_ai.usage.input_tokens': 101,
      'gen_ai.usage.output_tokens': 10,
      'gen_ai.usage.reasoning_tokens': 3,
      'gen_ai.usage.cache_read.input_tokens': 20,
      'gen_ai.usage.cache_creation.input_tokens': 4,
      'traceroot.llm.usage.input_is_net': true,
      'traceroot.span.output': 'summary',
    });
    expect(Object.keys(summary.attributes).some((key) => key.includes('cost'))).toBe(false);
    expect(summary.attributes['traceroot.span.input']).toBeUndefined();
    expect(JSON.parse(String(calls[2]!.attributes['traceroot.span.input']))).toEqual({
      prompt: 'continue',
      tool_results: [{ tool: 'read', output: 'notes' }],
    });
  });

  it('reports a failed compaction and hides both error and summary text with content off', () => {
    const e = new Events();
    const t = turnOf([
      e.started(),
      e.compactionStarted('manual'),
      e.compactionFailed('SECRET error'),
      e.compactionStarted(),
      e.compactionEnded('SECRET summary'),
      e.succeeded(),
    ]);
    const [root, failed, done] = buildSpans(t, { settings: on, hostVersion: '2.5.0' });
    expect(root!.status.code).toBe(SpanStatusCode.OK);
    expect(failed!.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'APIError (HTTP 400): SECRET error',
    });
    expect(failed!.events).toMatchObject([
      { name: 'exception', attributes: { 'exception.type': 'APIError' } },
    ]);
    expect(meta(failed!)).toEqual({ compaction: true, reason: 'manual' });
    expect(failed!.attributes['gen_ai.usage.input_tokens']).toBe(50);
    expect(failed!.spanContext().spanId).not.toBe(done!.spanContext().spanId);
    expect(done!.attributes['traceroot.span.output']).toBe('SECRET summary');
    const quiet = buildSpans(t, { settings: off, hostVersion: '2.5.0' });
    expect(quiet[1]!.status.message).toBe('APIError (HTTP 400)');
    expect(quiet[2]!.attributes['gen_ai.usage.input_tokens']).toBe(101);
    expect(JSON.stringify(quiet.map((s) => [s.attributes, s.status, s.events]))).not.toContain(
      'SECRET',
    );
  });

  it('keeps usage when the start was missed and cuts the summary only on its own span', () => {
    const e = new Events();
    const t = turnOf([
      e.started(),
      e.stepStarted('a'),
      e.text('a', 'answer'),
      e.stepEnded('a'),
      e.compactionEnded('summary text'),
      e.succeeded(),
    ]);
    const [root, , summary] = buildSpans(t, {
      settings: { ...on, maxChars: 7 },
      hostVersion: '2.5.0',
    });
    expect(summary?.attributes['gen_ai.usage.input_tokens']).toBe(101);
    expect(summary!.startTime).toEqual(summary!.endTime);
    expect(summary!.attributes['traceroot.span.output']).toBe('summary…[truncated 5 chars]');
    expect(meta(root!).truncated).toBe(true);
    expect(root!.attributes['traceroot.span.output']).toBe('answer');
  });

  it('ends an unfinished compaction with its turn even when the model is unknown', () => {
    const e = new Events();
    for (const interrupted of [true, false]) {
      const t = turnOf([
        e.started(),
        e.compactionStarted(),
        interrupted ? e.interrupted('user') : e.succeeded(),
      ]);
      const [root, call] = buildSpans(t, { settings: on, hostVersion: '2.5.0' });
      expect(call!.name).toBe('compaction');
      expect(call!.endTime).toEqual(root!.endTime);
      expect(meta(call!)).toEqual({ compaction: true, reason: 'auto', finished: false });
      expect(call!.status.code).toBe(interrupted ? SpanStatusCode.ERROR : SpanStatusCode.UNSET);
      expect(call!.attributes['gen_ai.usage.input_tokens']).toBeUndefined();
    }
  });
});

describe('status', () => {
  it('marks a failed tool ERROR but keeps the root OK when the execution succeeded', () => {
    const e = new Events('ses_s');
    const t = turnOf([
      e.started(),
      e.stepStarted('m'),
      e.toolInput('m', 'c', 'read'),
      e.toolCalled('m', 'c', { filePath: 'missing.txt' }),
      e.toolFailed('m', 'c', 'File not found: missing.txt'),
      e.stepEnded('m'),
      e.succeeded(),
    ]);
    const spans = buildSpans(t, { settings: on, hostVersion: '2.5.0' });
    expect(spans[0]!.status.code).toBe(SpanStatusCode.OK);
    expect(byType(spans, 'TOOL')[0]!.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'ToolError: File not found: missing.txt',
    });
  });

  it('marks the root ERROR on a failed or interrupted execution', () => {
    const e = new Events('ses_f');
    const failed = buildSpans(
      turnOf([e.started(), e.failed('ProviderModelNotFoundError', 'no such model', 404)]),
      { settings: on, hostVersion: 'x' },
    );
    expect(failed[0]!.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'ProviderModelNotFoundError (HTTP 404): no such model',
    });
    const interrupted = buildSpans(turnOf([e.started(), e.interrupted('user')]), {
      settings: on,
      hostVersion: 'x',
    });
    expect(interrupted[0]!.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'interrupted: user',
    });
    expect(meta(interrupted[0]!)).toMatchObject({
      terminal: 'interrupted',
      interrupted_reason: 'user',
    });
  });

  it('marks steps and tools still running when the execution ended ERROR, without content', () => {
    const e = new Events('ses_open');
    const a = new TurnAssembler();
    for (const ev of [
      e.started(),
      e.stepStarted('m'),
      e.text('m', 'partial'),
      e.toolCalled('m', 'c', { secret: 'SENTINEL' }),
    ])
      a.handle(ev);
    const [interim] = a.openTurnsEndedAt(Date.now());
    for (const settings of [on, off]) {
      const spans = buildSpans(interim!, { settings, hostVersion: '2.5.0' });
      const message = 'not finished: the turn was interrupted (shutdown)';
      expect(spans.map((s) => s.events[0]?.attributes?.['exception.type'])).toEqual([
        'interrupted',
        'unfinished',
        'unfinished',
      ]);
      expect(byType(spans, 'LLM')[0]!.status).toEqual({ code: SpanStatusCode.ERROR, message });
      expect(byType(spans, 'TOOL')[0]!.status).toEqual({ code: SpanStatusCode.ERROR, message });
      expect(meta(byType(spans, 'LLM')[0]!)).toMatchObject({ finished: false });
    }
    const failed = turnOf([e.started(), e.stepStarted('n'), e.failed('ProviderError', 'SENTINEL')]);
    expect(
      byType(buildSpans(failed, { settings: on, hostVersion: '2.5.0' }), 'LLM')[0]!.status.message,
    ).toBe('not finished: the turn failed');
  });

  it('keeps error message text out when content capture is off', () => {
    expect(errorMessage({ type: 'ToolError', message: 'File not found: /secret/path' }, off)).toBe(
      'ToolError',
    );
    expect(errorMessage({ type: 'APIError', message: 'prompt echoed', status: 400 }, off)).toBe(
      'APIError (HTTP 400)',
    );
    expect(
      errorMessage(
        { type: 'APIError', message: 'x'.repeat(30), status: 400 },
        { ...on, maxChars: 12 },
      ),
    ).toBe('APIError (HT…[truncated 39 chars]');
  });
});
