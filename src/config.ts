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

// Plain http to one of these hosts never leaves the machine, so it stays
// allowed for local development.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * Refusal reason for a host URL that must not be used, or undefined when it
 * may. The key is sent to this host as a Bearer token, so plain http to a
 * non-loopback host would put it (and all trace payloads) on the wire in
 * cleartext. That is refused, matching the sibling traceroot integrations:
 * the pi extension (PR #29) and the CLI (PR #390) refuse the same
 * configuration. https on any host, and http to a loopback host (localhost,
 * 127.0.0.1, ::1), stay allowed.
 */
export function hostUrlRefusal(hostUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(hostUrl);
  } catch {
    return undefined;
  }
  const hostname = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(hostname)) {
    return (
      `host URL ${hostUrl} uses plain http with a non-loopback host; the API key and trace ` +
      'payloads would be sent in cleartext. Use an https URL, or a loopback http host ' +
      '(localhost, 127.0.0.1, ::1)'
    );
  }
  return undefined;
}

/** The refusal reason for the host URL `env` configures, if it is refused. */
export function configuredHostRefusal(env: Env): string | undefined {
  const hostUrl = (
    envValue(env, 'TRACEROOT_OPENCODE_HOST_URL', 'TRACEROOT_HOST_URL') ?? DEFAULT_HOST_URL
  ).replace(/\/+$/, '');
  return hostUrlRefusal(hostUrl);
}

export function readDestination(env: Env): Destination | undefined {
  const apiKey = envValue(env, 'TRACEROOT_OPENCODE_API_KEY', 'TRACEROOT_API_KEY');
  if (!apiKey) return undefined;
  const hostUrl = (
    envValue(env, 'TRACEROOT_OPENCODE_HOST_URL', 'TRACEROOT_HOST_URL') ?? DEFAULT_HOST_URL
  ).replace(/\/+$/, '');
  // A refused host means no destination at all: Capture then has nowhere to
  // send, so tracing stays off instead of sending the key in cleartext.
  if (hostUrlRefusal(hostUrl) !== undefined) return undefined;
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

/**
 * Settings for one directory. `optionSets` holds the plugin options of every live
 * plugin instance for that directory. The strictest value wins: anything but a true
 * anywhere turns tracing or content capture off, and the smallest character
 * limit applies. Tracing needs `TRACEROOT_ENABLED` set to true and an API key. Options can
 * only turn it off, because a repository's opencode.json can set them.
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
  const limits = [
    positiveInt(env.TRACEROOT_OPENCODE_MAX_CHARS),
    ...optionSets.map((o) => positiveInt(o.maxChars)),
  ].filter((n): n is number => n !== undefined);
  const debugValues = [flag(env.TRACEROOT_OPENCODE_DEBUG), ...optionSets.map((o) => flag(o.debug))];
  const optionEnvironment = optionSets
    .map((o) => o.environment)
    .find((v): v is string => typeof v === 'string' && v !== '');

  return {
    enabled:
      hasKey && flag(env.TRACEROOT_ENABLED) === true && !optionSets.some((o) => isOff(o.enabled)),
    captureContent: !contentValues.some(isOff),
    maxChars: limits.length > 0 ? Math.min(...limits) : DEFAULT_MAX_CHARS,
    environment: envValue(env, 'TRACEROOT_ENVIRONMENT') ?? optionEnvironment,
    debug: debugValues.includes(true),
  };
}
