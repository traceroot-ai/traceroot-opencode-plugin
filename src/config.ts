export type Env = Readonly<Record<string, string | undefined>>;

/** Where spans go. Read only from the environment, never from plugin options. */
export type Destination = {
  hostUrl: string;
  apiKey: string;
};

/** What a directory captures. Resolved per directory from the environment and that directory's plugin options. */
export type Settings = {
  enabled: boolean;
  captureContent: boolean;
  maxChars: number;
  environment?: string;
  debug: boolean;
};

export const DEFAULT_HOST_URL = 'https://app.traceroot.ai';
export const DEFAULT_MAX_CHARS = 20_000;
/** A span's input, output and error message, each cut to this and all 3-byte characters, still fit in one request. */
export const MAX_MAX_CHARS = 1_000_000;

// Plugin options that would choose where the user's key is sent. A project's
// opencode.json can add plugin options, so these are never read from options.
const ROUTING_OPTIONS = ['apiKey', 'api_key', 'hostUrl', 'host_url'];

function envValue(env: Env, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = env[key];
    if (value !== undefined && value.trim() !== '') return value.trim();
  }
  return undefined;
}

/** true, false, or undefined when the value is not a recognizable flag. JSON options can use the numbers 1 and 0. */
export function flag(value: unknown): boolean | undefined {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return undefined;
}

/**
 * Whether a switch is set to off. Someone who sets a value the plugin cannot read, such as
 * "disabled" or an empty value, wants something other than the default, so that counts as off too.
 */
function isOff(value: unknown): boolean {
  return value !== undefined && flag(value) !== true;
}

function positiveInt(value: unknown): number | undefined {
  const n =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

export function readDestination(env: Env): Destination | undefined {
  const apiKey = envValue(env, 'TRACEROOT_OPENCODE_API_KEY', 'TRACEROOT_API_KEY');
  if (!apiKey) return undefined;
  const hostUrl = (
    envValue(env, 'TRACEROOT_OPENCODE_HOST_URL', 'TRACEROOT_HOST_URL') ?? DEFAULT_HOST_URL
  ).replace(/\/+$/, '');
  return { hostUrl, apiKey };
}

/** The stricter value of each setting, for a turn that runs in two directories. */
export function strictest(a: Settings, b: Settings): Settings {
  return {
    enabled: a.enabled && b.enabled,
    captureContent: a.captureContent && b.captureContent,
    maxChars: Math.min(a.maxChars, b.maxChars),
    environment: a.environment ?? b.environment,
    debug: a.debug || b.debug,
  };
}

/** Plugin option names that were ignored because only the environment may set them. */
export function ignoredRoutingOptions(options: Readonly<Record<string, unknown>>): string[] {
  return ROUTING_OPTIONS.filter((key) => options[key] !== undefined);
}

/** The readable character limits, from the environment and the options. */
function charLimits(
  env: Env,
  optionSets: ReadonlyArray<Readonly<Record<string, unknown>>>,
): number[] {
  return [env.TRACEROOT_OPENCODE_MAX_CHARS, ...optionSets.map((o) => o.maxChars)]
    .map(positiveInt)
    .filter((n): n is number => n !== undefined);
}

/** Whether a character limit is set above the cap. */
export function exceedsMaxChars(env: Env, options: Readonly<Record<string, unknown>>): boolean {
  return charLimits(env, [options]).some((n) => n > MAX_MAX_CHARS);
}

/**
 * Settings for one directory. `optionSets` holds the plugin options of every live
 * plugin instance for that directory. The strictest value wins: anything but a true
 * anywhere turns tracing or content capture off, and the smallest character
 * limit applies, up to MAX_MAX_CHARS. Tracing needs `TRACEROOT_ENABLED` set to true and an API
 * key. Options can only turn it off, because a repository's opencode.json can set them.
 */
export function resolveSettings(
  env: Env,
  optionSets: ReadonlyArray<Readonly<Record<string, unknown>>>,
  hasKey: boolean,
): Settings {
  const contentValues = [
    env.TRACEROOT_OPENCODE_CAPTURE_CONTENT,
    env.TRACEROOT_CAPTURE_CONTENT,
    ...optionSets.map((o) => o.captureContent),
  ];
  const limits = charLimits(env, optionSets);
  const debugValues = [flag(env.TRACEROOT_OPENCODE_DEBUG), ...optionSets.map((o) => flag(o.debug))];
  const optionEnvironment = optionSets
    .map((o) => o.environment)
    .find((v): v is string => typeof v === 'string' && v !== '');

  return {
    enabled:
      hasKey && flag(env.TRACEROOT_ENABLED) === true && !optionSets.some((o) => isOff(o.enabled)),
    captureContent: !contentValues.some(isOff),
    maxChars: limits.length > 0 ? Math.min(...limits, MAX_MAX_CHARS) : DEFAULT_MAX_CHARS,
    environment: envValue(env, 'TRACEROOT_ENVIRONMENT') ?? optionEnvironment,
    debug: debugValues.includes(true),
  };
}
