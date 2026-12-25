import { createHash } from 'node:crypto';

function hashHex(input: string, bytes: number): string {
  return createHash('sha256')
    .update(input)
    .digest('hex')
    .slice(0, bytes * 2);
}

/** 16-byte trace id, the same every time for one OpenCode execution. */
export function traceIdFor(sessionID: string, executionKey: string): string {
  const id = hashHex(`traceroot:opencode:trace:${sessionID}:${executionKey}`, 16);
  return id === '0'.repeat(32) ? `${'0'.repeat(31)}1` : id;
}

/** 8-byte span id, the same every time for one seed. */
export function spanIdFor(seed: string): string {
  const id = hashHex(`traceroot:opencode:span:${seed}`, 8);
  return id === '0'.repeat(16) ? `${'0'.repeat(15)}1` : id;
}
