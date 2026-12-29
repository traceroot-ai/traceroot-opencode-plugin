const PREFIX = '[traceroot]';
const WARN_INTERVAL_MS = 60_000;

/**
 * Plugin log lines, on stderr unless the host needs them elsewhere. Warnings are limited to one per kind per minute.
 * Callers pass ids, counts, statuses and error classes only: never a key, an
 * auth header or captured content.
 */
export class Logger {
  debugEnabled = false;
  private readonly lastWarn = new Map<string, number>();
  private readonly warnedOnce = new Set<string>();

  constructor(
    private readonly write: (line: string, level: 'info' | 'warn') => void = (line) =>
      console.error(line),
  ) {}

  warn(kind: string, message: string, now = Date.now()): void {
    const last = this.lastWarn.get(kind);
    if (last !== undefined && now - last < WARN_INTERVAL_MS) return;
    this.lastWarn.set(kind, now);
    this.write(`${PREFIX} ${message}`, 'warn');
  }

  /** For a setting that stays wrong until someone changes it: each message is logged one time only. */
  warnOnce(message: string): void {
    if (this.warnedOnce.has(message)) return;
    this.warnedOnce.add(message);
    this.write(`${PREFIX} ${message}`, 'warn');
  }

  debug(message: string): void {
    if (this.debugEnabled) this.write(`${PREFIX} debug: ${message}`, 'info');
  }
}
