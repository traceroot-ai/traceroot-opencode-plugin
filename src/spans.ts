import {
  type Attributes,
  type HrTime,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
} from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import type { Settings } from './config.js';
import { spanIdFor, traceIdFor } from './ids.js';
import type { HostError, Step, ToolCall, Turn } from './turns.js';
import { PLUGIN_NAME, PLUGIN_VERSION } from './version.js';

export const ROOT_NAME = 'OpenCode Turn';

/** What the span builder needs besides the turn: the directory's settings and the host version. */
export type SpanContextInfo = {
  settings: Settings;
  hostVersion: string;
};

const resource = resourceFromAttributes({ 'service.name': 'opencode' });
const scope = { name: PLUGIN_NAME, version: PLUGIN_VERSION };

const hrTime = (ms: number): HrTime => [Math.floor(ms / 1000), Math.round((ms % 1000) * 1e6)];

const marker = (dropped: number): string => `…[truncated ${dropped} chars]`;

/** Cuts `text` to `max` characters, never inside a surrogate pair, and reports whether it did. */
function cut(text: string, max: number): [string, boolean] {
  if (text.length <= max) return [text, false];
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return [text.slice(0, end) + marker(text.length - end), true];
}

const asText = (value: unknown): string =>
  typeof value === 'string' ? value : JSON.stringify(value ?? null);

/**
 * The status message for a host error. An error message can quote prompts, file
 * contents or tool output, so it is content: with content capture off only the
 * error type and HTTP status are sent.
 */
export function errorMessage(error: HostError, settings: Settings): string {
  const head = error.status !== undefined ? `${error.type} (HTTP ${error.status})` : error.type;
  if (!settings.captureContent || !error.message) return head;
  return cut(`${head}: ${error.message}`, settings.maxChars)[0];
}

/** Why a span failed. TraceRoot reads a span's error type from its exception event. */
type Failure = { type: string; message: string };

type Draft = {
  name: string;
  spanId: string;
  parentSpanId?: string;
  start: number;
  end: number;
  attributes: Attributes;
  error?: Failure;
  ok: boolean;
};

/**
 * Every string goes through toWellFormed(): the protobuf writer encodes an unpaired surrogate as
 * bytes that are not UTF-8, and TraceRoot then drops the whole request after accepting it.
 */
function readable(traceId: string, d: Draft): ReadableSpan {
  for (const [key, value] of Object.entries(d.attributes)) {
    if (typeof value === 'string') d.attributes[key] = value.toWellFormed();
  }
  const start = hrTime(d.start);
  const endMs = Math.max(d.end, d.start);
  const end = hrTime(endMs);
  const context = { traceId, spanId: d.spanId, traceFlags: TraceFlags.SAMPLED, isRemote: false };
  return {
    name: d.name.toWellFormed(),
    kind: SpanKind.INTERNAL,
    spanContext: () => context,
    parentSpanContext: d.parentSpanId
      ? { traceId, spanId: d.parentSpanId, traceFlags: TraceFlags.SAMPLED, isRemote: false }
      : undefined,
    startTime: start,
    endTime: end,
    status: d.error
      ? { code: SpanStatusCode.ERROR, message: d.error.message.toWellFormed() }
      : { code: d.ok ? SpanStatusCode.OK : SpanStatusCode.UNSET },
    attributes: d.attributes,
    links: [],
    events: d.error
      ? [
          {
            name: 'exception',
            time: end,
            attributes: { 'exception.type': d.error.type.toWellFormed() },
          },
        ]
      : [],
    duration: hrTime(endMs - d.start),
    ended: true,
    resource,
    instrumentationScope: scope,
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}

/** Builds the spans for one finished turn: an AGENT root, one LLM span per step and one TOOL span per call. */
export function buildSpans(turn: Turn, info: SpanContextInfo): ReadableSpan[] {
  const { settings } = info;
  const terminal = turn.terminal;
  if (!terminal) return [];
  const traceId = traceIdFor(turn.sessionID, turn.key);
  const rootId = spanIdFor(`${turn.sessionID}:${turn.key}:root`);
  const content = settings.captureContent;
  let truncated = false;
  const io = (
    attrs: Attributes,
    key: 'traceroot.span.input' | 'traceroot.span.output',
    value: unknown,
  ): void => {
    if (!content || value === undefined) return;
    const [text, wasCut] = cut(asText(value), settings.maxChars);
    truncated ||= wasCut;
    attrs[key] = text;
  };
  const common = (attrs: Attributes): Attributes => {
    attrs['traceroot.trace.session_id'] = turn.sessionID;
    if (settings.environment) attrs['traceroot.environment'] = settings.environment;
    return attrs;
  };

  // A step or tool still running when the execution ended did not succeed. The message names
  // only how the execution ended, never its error text, which can be content.
  const unfinished: Failure | undefined =
    terminal.kind === 'succeeded'
      ? undefined
      : {
          type: 'unfinished',
          message: `not finished: the turn ${terminal.kind === 'failed' ? 'failed' : `was interrupted (${terminal.reason})`}`,
        };
  const failure = (error: HostError): Failure => ({
    type: error.type,
    message: errorMessage(error, settings),
  });

  const steps = [...turn.steps.values()].sort((a, b) => a.startedAt - b.startedAt);
  const toolsByStep = new Map<string, ToolCall[]>();
  for (const tool of turn.tools.values()) {
    const list = toolsByStep.get(tool.stepId) ?? [];
    list.push(tool);
    toolsByStep.set(tool.stepId, list);
  }

  const drafts: Draft[] = [];
  let lastText: string | undefined;
  let previousResults: Array<{ tool: string; output?: string; error?: string }> | undefined;
  let agent: string | undefined;

  for (const step of steps) {
    agent ??= step.agent;
    const reasoning = content && joinedParts(step.reasoning);
    const text =
      reasoning && ![...step.texts.values()].some(Boolean) ? undefined : joinedParts(step.texts);
    if (text) lastText = text;
    const stepSpanId = spanIdFor(`${turn.sessionID}:step:${step.id}`);
    // What this call received that the one before it did not: the tool results of the step
    // before, and the prompts delivered since then.
    const prompt = joinPrompts(step.prompts);
    const input =
      previousResults && prompt !== undefined
        ? { tool_results: previousResults, prompt }
        : (previousResults ?? prompt);
    const [output, wasCut] = reasoning
      ? reasoningOutput(text, reasoning, settings.maxChars)
      : [text, false];
    truncated ||= wasCut;
    drafts.push(llmDraft(step, stepSpanId, rootId, input, output));

    const tools = (toolsByStep.get(step.id) ?? []).sort((a, b) => a.startedAt - b.startedAt);
    for (const tool of tools) drafts.push(toolDraft(tool, stepSpanId, terminal.at));
    previousResults =
      tools.length > 0
        ? tools.map((t) => ({
            tool: t.name ?? 'unknown',
            // A failed tool gives the model its error message instead of an output.
            ...(t.error ? { error: t.error.message || t.error.type } : { output: t.output }),
          }))
        : undefined;
  }
  // OpenCode 1 runs a command's subagent without a model call that asks for it.
  for (const tool of turn.tools.values())
    if (!turn.steps.has(tool.stepId)) drafts.push(toolDraft(tool, rootId, terminal.at));

  function llmDraft(
    step: Step,
    spanId: string,
    parent: string,
    input: unknown,
    output: string | undefined,
  ): Draft {
    const attrs = common({ 'traceroot.span.type': 'LLM' });
    if (step.model) {
      attrs['traceroot.llm.model'] = step.model.id;
      attrs['gen_ai.system'] = step.model.providerID;
    }
    const finished = step.endedAt !== undefined;
    const t = step.tokens;
    if (t) {
      // OpenCode's input count excludes cache reads and writes, and reasoning is
      // its own bucket; TraceRoot counts reasoning as part of output.
      attrs['gen_ai.usage.input_tokens'] = t.input;
      attrs['gen_ai.usage.output_tokens'] = t.output + t.reasoning;
      attrs['gen_ai.usage.reasoning_tokens'] = t.reasoning;
      attrs['gen_ai.usage.cache_read.input_tokens'] = t.cache.read;
      attrs['gen_ai.usage.cache_creation.input_tokens'] = t.cache.write;
      attrs['traceroot.llm.usage.input_is_net'] = true;
    }
    io(attrs, 'traceroot.span.input', input);
    io(attrs, 'traceroot.span.output', output);
    attrs['traceroot.span.metadata'] = JSON.stringify(
      prune({
        // TraceRoot does not store gen_ai.system; the provider tells apart the same model
        // served by different providers.
        provider: step.model?.providerID || undefined,
        finish: step.finish,
        raw_finish: step.rawFinish,
        variant: step.model?.variant,
        agent: step.agent,
        retries: step.retries || undefined,
        finished: finished ? undefined : false,
      }),
    );
    return {
      name: step.model?.id ?? 'model call',
      spanId,
      parentSpanId: parent,
      start: step.startedAt,
      end: step.endedAt ?? terminal!.at,
      attributes: attrs,
      error: step.error ? failure(step.error) : finished ? undefined : unfinished,
      ok: finished && !step.error,
    };
  }

  function toolDraft(tool: ToolCall, parent: string, fallbackEnd: number): Draft {
    const attrs = common({ 'traceroot.span.type': 'TOOL' });
    if (tool.name) attrs['gen_ai.tool.name'] = tool.name;
    io(attrs, 'traceroot.span.input', tool.input);
    io(attrs, 'traceroot.span.output', tool.output);
    const finished = tool.endedAt !== undefined;
    attrs['traceroot.span.metadata'] = JSON.stringify(
      prune({
        provider_executed: tool.providerExecuted,
        finished: finished ? undefined : false,
      }),
    );
    return {
      name: tool.name ?? 'tool',
      spanId: spanIdFor(`${turn.sessionID}:tool:${tool.stepId}:${tool.id}`),
      parentSpanId: parent,
      start: tool.startedAt,
      end: tool.endedAt ?? fallbackEnd,
      attributes: attrs,
      error: tool.error ? failure(tool.error) : finished ? undefined : unfinished,
      ok: finished && !tool.error,
    };
  }

  // The root follows the execution's terminal event only: a tool or step that
  // failed and was recovered from does not change it.
  const rootAttrs = common({ 'traceroot.span.type': 'AGENT' });
  io(rootAttrs, 'traceroot.span.input', joinPrompts(turn.prompts));
  io(rootAttrs, 'traceroot.span.output', lastText);
  rootAttrs['traceroot.span.metadata'] = JSON.stringify(
    prune({
      host: 'opencode',
      host_version: info.hostVersion,
      plugin_version: PLUGIN_VERSION,
      agent,
      terminal: terminal.kind,
      interrupted_reason: terminal.kind === 'interrupted' ? terminal.reason : undefined,
      end_synthesized: terminal.kind === 'interrupted' && terminal.synthesized ? true : undefined,
      resumed_after_restart: turn.resumed,
      content_captured: content,
      truncated: truncated || undefined,
    }),
  );
  const rootError =
    terminal.kind === 'failed'
      ? failure(terminal.error)
      : terminal.kind === 'interrupted'
        ? { type: 'interrupted', message: `interrupted: ${terminal.reason}` }
        : undefined;
  const root: Draft = {
    name: ROOT_NAME,
    spanId: rootId,
    start: turn.startedAt,
    end: Math.max(terminal.at, ...drafts.map((d) => d.end)),
    attributes: rootAttrs,
    error: rootError,
    ok: terminal.kind === 'succeeded',
  };
  return [root, ...drafts].map((d) => readable(traceId, d));
}

const escapedLength = (text: string): number => JSON.stringify(text).length - 2;

/** Fits an oversized string inside its JSON quotes, including the marker. */
function clipJsonString(text: string, room: number): string {
  if (!room) return '';
  const limit = room - marker(text.length).length;
  let used = 0;
  let end = 0;
  let marked = 0;
  for (const ch of text) {
    used += escapedLength(ch);
    if (used >= room) break;
    end += ch.length;
    if (used <= limit) marked = end;
  }
  return marked ? cut(text, marked)[0] : text.slice(0, end) + '…';
}

function reasoningOutput(
  text: string | undefined,
  reasoning: string,
  max: number,
): [string | undefined, boolean] {
  const output = { content: text || undefined, reasoning };
  const room = max - JSON.stringify({ content: text ? '' : undefined, reasoning: '' }).length;
  if (room < 0) return [undefined, true];
  const size = (s: string) => (s.length > room ? room + 1 : escapedLength(s));
  const answer = size(text ?? '');
  const thought = size(reasoning);
  if (answer + thought <= room) return [JSON.stringify(output), false];

  if (!text || (answer <= thought && answer <= room)) {
    output.reasoning = clipJsonString(reasoning, room - answer);
  } else if (thought <= room) {
    output.content = clipJsonString(text, room - thought);
  } else {
    output.reasoning = clipJsonString(reasoning, Math.floor(room / 2));
    output.content = clipJsonString(text, room - escapedLength(output.reasoning));
  }
  return [JSON.stringify(output), true];
}

function joinedParts(parts: Map<number, string>): string | undefined {
  if (parts.size === 0) return undefined;
  return [...parts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, t]) => t)
    .join('\n');
}

function joinPrompts(prompts: string[]): string | undefined {
  return prompts.length > 0 ? prompts.join('\n\n') : undefined;
}

function prune(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}
