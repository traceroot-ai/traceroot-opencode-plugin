import type { Attributes } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';

// Upper bounds on OTLP protobuf framing for one span, for one event and for one attribute.
const SPAN_OVERHEAD_BYTES = 256;
const EVENT_OVERHEAD_BYTES = 32;
const ATTRIBUTE_OVERHEAD_BYTES = 32;

const utf8Bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

function valueBytes(value: unknown): number {
  if (typeof value === 'string') return utf8Bytes(value);
  if (Array.isArray(value))
    return value.reduce<number>((n, v) => n + ATTRIBUTE_OVERHEAD_BYTES + valueBytes(v), 0);
  return 10;
}

function attributesBytes(attributes: Attributes): number {
  let n = 0;
  for (const [key, value] of Object.entries(attributes))
    n += ATTRIBUTE_OVERHEAD_BYTES + utf8Bytes(key) + valueBytes(value);
  return n;
}

/** Estimated size `span` adds to an OTLP protobuf request, never below the real size. */
export function estimateSpanBytes(span: ReadableSpan): number {
  const events = span.events.reduce(
    (n, e) => n + EVENT_OVERHEAD_BYTES + utf8Bytes(e.name) + attributesBytes(e.attributes ?? {}),
    0,
  );
  return (
    SPAN_OVERHEAD_BYTES +
    utf8Bytes(span.name) +
    utf8Bytes(span.status.message ?? '') +
    attributesBytes(span.attributes) +
    events
  );
}

/**
 * Splits `spans`, keeping their order, into groups of at most `maxSpans` spans whose
 * estimated size stays within `maxBytes`. A span larger than `maxBytes` forms its own group.
 */
export function splitBySize(
  spans: ReadableSpan[],
  maxBytes: number,
  maxSpans: number,
): ReadableSpan[][] {
  const groups: ReadableSpan[][] = [];
  let group: ReadableSpan[] = [];
  let size = 0;
  for (const span of spans) {
    const bytes = estimateSpanBytes(span);
    if (group.length > 0 && (group.length >= maxSpans || size + bytes > maxBytes)) {
      groups.push(group);
      group = [];
      size = 0;
    }
    group.push(span);
    size += bytes;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}
