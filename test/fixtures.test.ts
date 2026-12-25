import { readFileSync } from 'node:fs';
import { SpanStatusCode } from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import type { Destination } from '../src/config.js';
import { Sender } from '../src/export.js';
import type { HostContext, HostEvent } from '../src/host.js';
import { Logger } from '../src/log.js';
import { Capture } from '../src/registry.js';
import { buildSpans } from '../src/spans.js';
import { type Turn, TurnAssembler } from '../src/turns.js';

// Event streams recorded from real OpenCode 2.5.0 runs (prompts are synthetic test text,
// paths replaced). They pin the host's event shapes the plugin depends on.
const fixture = (name: string): HostEvent[] =>
  readFileSync(new URL(`./fixtures/opencode-2.5.0/${name}.jsonl`, import.meta.url), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as HostEvent);

const settings = { enabled: true, captureContent: true, maxChars: 20_000, debug: false };

function turnsOf(events: HostEvent[]): Turn[] {
  const a = new TurnAssembler();
  return events.map((e) => a.handle(e)).filter((t): t is Turn => t !== undefined);
}

const count = (events: HostEvent[], type: string) => events.filter((e) => e.type === type).length;

describe('recorded OpenCode 2.5.0 sessions', () => {
  it("are captured once per execution with their directory's settings", () => {
    const events = fixture('session-read-edit-read');
    for (const captureContent of [true, false]) {
      const sent: ReadableSpan[][] = [];
      const sender = new (class extends Sender {
        override enqueue(_d: Destination, _t: string, spans: ReadableSpan[]) {
          return sent.push(spans) > 0;
        }
      })(new Logger(() => {}));
      const env = { TRACE_TO_TRACEROOT: 'true', TRACEROOT_API_KEY: 'k' };
      const capture = new Capture(env, new Logger(() => {}), sender);
      const context: HostContext = {
        app: { version: '2.5.0' },
        location: { directory: '/home/user/project' },
        options: { captureContent },
        event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
      };
      capture.register(context);
      for (const e of events) capture.handle(e);
      expect(sent).toHaveLength(count(events, 'session.execution.started'));
      const text = JSON.stringify(
        sent.flat().map((s) => s.attributes['traceroot.span.input'] ?? null),
      );
      expect(text.includes('notes.txt')).toBe(captureContent);
    }
  });

  it('maps a three-turn read and edit session', () => {
    const events = fixture('session-read-edit-read');
    const turns = turnsOf(events);
    expect(turns).toHaveLength(count(events, 'session.execution.started'));
    const spans = turns.flatMap((t) => buildSpans(t, { settings, hostVersion: '2.5.0' }));
    const kind = (k: string) =>
      spans.filter((s) => s.attributes['traceroot.span.type'] === k).length;
    expect(kind('AGENT')).toBe(turns.length);
    expect(kind('LLM')).toBe(count(events, 'session.step.ended'));
    expect(kind('TOOL')).toBe(count(events, 'session.tool.called'));
    expect(
      spans.filter((s) => s.attributes['traceroot.span.type'] === 'TOOL').map((s) => s.name),
    ).toEqual(['read', 'read', 'edit', 'read']);
    for (const t of turns) expect(t.prompts).toHaveLength(1);

    // Usage on LLM spans adds up to the host's per-step totals.
    const stepTotal = events
      .filter((e) => e.type === 'session.step.ended')
      .reduce((n, e) => n + (e.data as { tokens: { output: number } }).tokens.output, 0);
    const spanTotal = spans.reduce(
      (n, s) => n + Number(s.attributes['gen_ai.usage.output_tokens'] ?? 0),
      0,
    );
    expect(spanTotal).toBe(stepTotal);
  });

  it('keeps the root OK when a failed tool was recovered from', () => {
    const [turn] = turnsOf(fixture('tool-error-recovered'));
    const spans = buildSpans(turn!, { settings, hostVersion: '2.5.0' });
    expect(spans[0]!.status.code).toBe(SpanStatusCode.OK);
    const tool = spans.find((s) => s.attributes['traceroot.span.type'] === 'TOOL')!;
    expect(tool.status.code).toBe(SpanStatusCode.ERROR);
    expect(tool.status.message).toMatch(/^tool\.execution: File not found/);
    expect(
      buildSpans(turn!, {
        settings: { ...settings, captureContent: false },
        hostVersion: '2.5.0',
      }).find((s) => s.attributes['traceroot.span.type'] === 'TOOL')!.status.message,
    ).toBe('tool.execution');
  });

  it('marks a failed execution and a user interrupt as errors', () => {
    const [failed] = turnsOf(fixture('execution-failed'));
    expect(buildSpans(failed!, { settings, hostVersion: '2.5.0' })[0]!.status.message).toMatch(
      /^provider\.no-route: Model unavailable/,
    );
    const [interrupted] = turnsOf(fixture('interrupted-by-user'));
    expect(buildSpans(interrupted!, { settings, hostVersion: '2.5.0' })[0]!.status).toEqual({
      code: SpanStatusCode.ERROR,
      message: 'interrupted: user',
    });
  });
});
