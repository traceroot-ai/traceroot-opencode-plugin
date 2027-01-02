// Type-check only (excluded from the build): every field the plugin reads from an OpenCode event must
// still be in OpenCode's own types, with the type the plugin expects. The plugin reads event data with
// tolerant helpers, so without this an OpenCode update that renames a field would only leave spans
// emptier. When turns.ts, v1.ts or registry.ts starts reading another field, add it here.
import type { Event as SessionEvent } from '@opencode/schema/session-event';
import type * as V1 from '@opencode-ai/sdk/v2';

type IsAny<T> = 0 extends 1 & T ? true : false;
type KeyOfAny<T> = T extends unknown ? keyof T : never;
type FieldOfAny<T, K> = T extends unknown ? (K extends keyof T ? T[K] : never) : never;

/** The paths at which `Real` no longer has what `Read` says the plugin reads; `never` if none. */
type Mismatch<Real, Read, Path extends string> =
  IsAny<Real> extends true
    ? `${Path} is any`
    : [NonNullable<Real>] extends [never]
      ? `${Path} is gone`
      : unknown extends Read
        ? never
        : [Read] extends [object]
          ? {
              [K in keyof Read & string]: K extends KeyOfAny<NonNullable<Real>>
                ? Mismatch<FieldOfAny<NonNullable<Real>, K>, Read[K], `${Path}.${K}`>
                : `${Path}.${K} is gone`;
            }[keyof Read & string]
          : [NonNullable<Real>] extends [Read]
            ? never
            : `${Path} changed type`;

/** Fails to type-check, naming the fields, unless it is given `never`. */
type Expect<T extends never> = T;

// --- OpenCode 2: read by turns.ts and registry.ts ---

type Data<T extends SessionEvent['type']> = Extract<SessionEvent, { type: T }>['data'];
type Check<T extends SessionEvent['type'], Read> = Mismatch<
  Data<T>,
  Read & { sessionID: string },
  T
>;

type ModelError = { type: string; message: string; status: number };
type Tokens = {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
};
type Location = { directory: string; workspaceID: string };
type InStep = { assistantMessageID: string };
type InTool = InStep & { id: string };
type Content = Data<'session.tool.success'>['content'];
type Item<T> = NonNullable<T> extends ReadonlyArray<infer I> ? I : never;

export type V2Events = Expect<
  | Mismatch<SessionEvent, { id: string; created: number; type: string }, 'event'>
  | Mismatch<
      Extract<SessionEvent, { type: 'session.execution.started' | 'session.step.started' }>,
      { durable: { seq: number }; location: Location },
      'event'
    >
  | Check<'session.created', { location: Location }>
  | Check<'session.moved', { location: Location }>
  | Check<'session.inbox.enqueued', { inboxID: string; item: { payload: { text: string } } }>
  | Check<'session.inbox.delivered', { inboxID: string }>
  | Check<'session.execution.started', unknown>
  | Check<'session.execution.succeeded', unknown>
  | Check<'session.execution.failed', { error: ModelError }>
  | Check<'session.execution.interrupted', { reason: string }>
  | Check<
      'session.step.started',
      InStep & {
        started: number;
        agent: string;
        model: { id: string; providerID: string; variant: string };
      }
    >
  | Check<'session.step.ended', InStep & { tokens: Tokens; finish: string; rawFinish: string }>
  | Check<'session.step.failed', InStep & { tokens: Tokens; finish: string; error: ModelError }>
  | Check<'session.retry.scheduled', InStep>
  | Check<'session.text.ended', InStep & { text: string; ordinal: number }>
  | Check<'session.tool.input.started', InTool & { name: string }>
  | Check<'session.tool.called', InTool & { input: unknown; executed: boolean }>
  | Check<'session.tool.success', InTool & { content: unknown; executed: boolean }>
  | Check<
      'session.tool.failed',
      InTool & { content: unknown; executed: boolean; error: ModelError }
    >
  | Mismatch<Extract<Item<Content>, { type: 'text' }>, { text: string }, 'text content'>
  | Mismatch<
      Extract<Item<Content>, { type: 'file' }>,
      { name: string; mime: string },
      'file content'
    >
>;

// --- OpenCode 1: read by v1.ts ---

type Properties<T extends V1.Event['type']> = Extract<V1.Event, { type: T }>['properties'];
type Part<T extends V1.Part['type']> = Extract<V1.Part, { type: T }>;
type State<T extends V1.ToolState['status']> = Extract<V1.ToolState, { status: T }>;
type Status<T extends V1.SessionStatus['type']> = Extract<V1.SessionStatus, { type: T }>;
type V1Error = NonNullable<V1.AssistantMessage['error']>;
type PartBase = { id: string; sessionID: string; messageID: string };

export type V1Events = Expect<
  | Mismatch<Properties<'session.status'>, { sessionID: string; status: unknown }, 'session.status'>
  | Mismatch<Status<'idle' | 'busy' | 'retry'>, { type: string }, 'status'>
  | Mismatch<Status<'idle'>, unknown, 'status idle'>
  | Mismatch<Status<'busy'>, unknown, 'status busy'>
  | Mismatch<Status<'retry'>, unknown, 'status retry'>
  | Mismatch<Properties<'session.error'>, { sessionID: string; error: unknown }, 'session.error'>
  | Mismatch<
      Properties<'session.created'>,
      { sessionID: string; info: { time: { created: number } } },
      'session.created'
    >
  | Mismatch<Properties<'session.deleted'>, { sessionID: string }, 'session.deleted'>
  | Mismatch<Properties<'message.updated'>, { info: unknown }, 'message.updated'>
  | Mismatch<Properties<'message.part.updated'>, { part: unknown }, 'message.part.updated'>
>;

export type V1Messages = Expect<
  | Mismatch<
      V1.UserMessage,
      { id: string; sessionID: string; role: 'user'; time: { created: number } },
      'user'
    >
  | Mismatch<
      V1.AssistantMessage,
      {
        id: string;
        sessionID: string;
        role: 'assistant';
        time: { created: number; completed: number };
        error: unknown;
        finish: string;
        summary: boolean;
        agent: string;
        mode: string;
        modelID: string;
        providerID: string;
        variant: string;
        tokens: Tokens;
      },
      'assistant'
    >
  | Mismatch<V1Error, { name: string }, 'error'>
  // MessageOutputLengthError declares no message; the plugin then sends an empty one.
  | Mismatch<
      Exclude<V1Error, { name: 'MessageOutputLengthError' }>,
      { data: { message: string } },
      'error'
    >
  | Mismatch<Extract<V1Error, { name: 'APIError' }>, { data: { statusCode: number } }, 'APIError'>
  | Mismatch<Extract<V1Error, { name: 'MessageAbortedError' }>, unknown, 'MessageAbortedError'>
  | Mismatch<Extract<V1Error, { name: 'ContextOverflowError' }>, unknown, 'ContextOverflowError'>
>;

export type V1Parts = Expect<
  | Mismatch<
      Part<'text'>,
      PartBase & { text: string; synthetic: boolean; ignored: boolean; time: { end: number } },
      'text'
    >
  | Mismatch<Part<'subtask'>, PartBase & { prompt: string }, 'subtask'>
  | Mismatch<Part<'step-start'>, PartBase, 'step-start'>
  | Mismatch<
      Part<'tool'>,
      PartBase & { callID: string; tool: string; state: unknown; metadata: unknown },
      'tool'
    >
  | Mismatch<State<'pending'>, unknown, 'pending'>
  | Mismatch<State<'running'>, { input: unknown; time: { start: number } }, 'running'>
  | Mismatch<
      State<'completed'>,
      {
        input: unknown;
        output: string;
        time: { start: number; end: number };
        attachments: unknown;
      },
      'completed'
    >
  | Mismatch<
      State<'error'>,
      { input: unknown; error: string; metadata: unknown; time: { start: number; end: number } },
      'error'
    >
  | Mismatch<
      Item<State<'completed'>['attachments']>,
      { filename: string; mime: string },
      'attachment'
    >
>;

// --- Proof that the check bites: a field renamed in a local copy is reported. ---

type Renamed = { sessionID: string; usage: Tokens };
// @ts-expect-error `tokens` was renamed to `usage`
export type CatchesRename = Expect<Mismatch<Renamed, { tokens: Tokens }, 'fixture'>>;
// @ts-expect-error `sessionID` changed type
export type CatchesTypeChange = Expect<Mismatch<Renamed, { sessionID: number }, 'fixture'>>;
