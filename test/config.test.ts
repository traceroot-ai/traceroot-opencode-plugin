import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HOST_URL,
  flag,
  ignoredRoutingOptions,
  readDestination,
  resolveSettings,
  strictest,
} from '../src/config.js';

describe('readDestination', () => {
  it('needs a key, prefers the OpenCode-specific names and trims the host', () => {
    expect(readDestination({})).toBeUndefined();
    expect(readDestination({ TRACEROOT_API_KEY: 'k' })).toEqual({
      apiKey: 'k',
      hostUrl: DEFAULT_HOST_URL,
    });
    expect(
      readDestination({
        TRACEROOT_API_KEY: 'general',
        TRACEROOT_OPENCODE_API_KEY: 'specific',
        TRACEROOT_HOST_URL: 'http://a',
        TRACEROOT_OPENCODE_HOST_URL: 'http://b/',
      }),
    ).toEqual({ apiKey: 'specific', hostUrl: 'http://b' });
  });
});

describe('resolveSettings', () => {
  it('is off unless the environment turns it on and a key exists', () => {
    expect(resolveSettings({}, [{}], true).enabled).toBe(false);
    expect(resolveSettings({ TRACEROOT_ENABLED: 'true' }, [{}], false).enabled).toBe(false);
    expect(resolveSettings({ TRACEROOT_ENABLED: 'true' }, [{}], true).enabled).toBe(true);
    expect(resolveSettings({ TRACEROOT_ENABLED: 'true' }, [{ enabled: true }], true).enabled).toBe(
      true,
    );
    // A repository's opencode.json can set options, so options alone never turn tracing on.
    expect(resolveSettings({}, [{ enabled: true }], true).enabled).toBe(false);
    expect(resolveSettings({}, [{ enabled: true }, { enabled: 'yes' }], true).enabled).toBe(false);
  });

  it('lets any explicit false win', () => {
    expect(resolveSettings({ TRACEROOT_ENABLED: 'false' }, [{ enabled: true }], true).enabled).toBe(
      false,
    );
    expect(resolveSettings({ TRACEROOT_ENABLED: 'true' }, [{ enabled: false }], true).enabled).toBe(
      false,
    );
    expect(
      resolveSettings({ TRACEROOT_ENABLED: '1' }, [{}, { enabled: 'false' }], true).enabled,
    ).toBe(false);
  });

  it('captures content by default and lets any off win', () => {
    expect(resolveSettings({}, [{}], true).captureContent).toBe(true);
    expect(
      resolveSettings(
        { TRACEROOT_OPENCODE_CAPTURE_CONTENT: 'false' },
        [{ captureContent: true }],
        true,
      ).captureContent,
    ).toBe(false);
    expect(
      resolveSettings({}, [{ captureContent: true }, { captureContent: false }], true)
        .captureContent,
    ).toBe(false);
    // The name TraceRoot's docs give for other integrations turns it off here too.
    expect(
      resolveSettings({ TRACEROOT_CAPTURE_CONTENT: 'false' }, [{ captureContent: true }], true)
        .captureContent,
    ).toBe(false);
    expect(
      resolveSettings(
        { TRACEROOT_CAPTURE_CONTENT: 'true', TRACEROOT_OPENCODE_CAPTURE_CONTENT: 'false' },
        [{}],
        true,
      ).captureContent,
    ).toBe(false);
  });

  it('takes a switch value it cannot read for off, an empty one too', () => {
    const on = { TRACEROOT_ENABLED: 'true' };
    for (const value of ['disabled', 'flase', 0, null, {}, '', ' ']) {
      expect(resolveSettings(on, [{ captureContent: value }], true).captureContent).toBe(false);
      expect(resolveSettings(on, [{ enabled: value }], true).enabled).toBe(false);
    }
    expect(
      resolveSettings({ TRACEROOT_CAPTURE_CONTENT: 'disabled' }, [{}], true).captureContent,
    ).toBe(false);
    expect(
      resolveSettings({ TRACEROOT_OPENCODE_CAPTURE_CONTENT: 'never' }, [{}], true).captureContent,
    ).toBe(false);
    expect(
      resolveSettings({ TRACEROOT_ENABLED: 'disabled' }, [{ enabled: true }], true).enabled,
    ).toBe(false);
    expect(
      resolveSettings({ ...on, TRACEROOT_CAPTURE_CONTENT: '' }, [{}], true).captureContent,
    ).toBe(false);
    expect(
      resolveSettings({ ...on, TRACEROOT_OPENCODE_CAPTURE_CONTENT: ' ' }, [{}], true)
        .captureContent,
    ).toBe(false);
    expect(resolveSettings({ TRACEROOT_ENABLED: '' }, [{ enabled: true }], true).enabled).toBe(
      false,
    );
  });

  it('takes the smallest valid character limit', () => {
    expect(resolveSettings({}, [{}], true).maxChars).toBe(20_000);
    expect(
      resolveSettings({ TRACEROOT_OPENCODE_MAX_CHARS: '500' }, [{ maxChars: 900 }], true).maxChars,
    ).toBe(500);
    expect(
      resolveSettings(
        { TRACEROOT_OPENCODE_MAX_CHARS: 'x' },
        [{ maxChars: -3 }, { maxChars: 40 }],
        true,
      ).maxChars,
    ).toBe(40);
  });

  it("prefers the environment's environment label", () => {
    expect(resolveSettings({}, [{ environment: 'dev' }], true).environment).toBe('dev');
    expect(
      resolveSettings({ TRACEROOT_ENVIRONMENT: 'ci' }, [{ environment: 'dev' }], true).environment,
    ).toBe('ci');
  });
});

describe('userId', () => {
  const userId = (env: Record<string, string>, options: Record<string, unknown> = {}) =>
    resolveSettings(env, [options], true).userId;

  it('comes from the environment, the OpenCode-specific name first', () => {
    expect(userId({ TRACEROOT_USER_ID: ' ada ' })).toBe('ada');
    expect(userId({ TRACEROOT_USER_ID: 'ada', TRACEROOT_OPENCODE_USER_ID: 'grace' })).toBe('grace');
    expect(userId({ TRACEROOT_USER_ID: 'ada', TRACEROOT_OPENCODE_USER_ID: ' ' })).toBe('ada');
  });

  it('has no default, and is not read from plugin options', () => {
    expect(userId({})).toBeUndefined();
    expect(userId({ TRACEROOT_USER_ID: ' ' })).toBeUndefined();
    expect(userId({}, { userId: 'mallory' })).toBeUndefined();
    expect(userId({ TRACEROOT_USER_ID: 'ada' }, { userId: 'mallory' })).toBe('ada');
  });

  it('is kept for a turn that runs in two directories', () => {
    const settings = resolveSettings({ TRACEROOT_USER_ID: 'ada' }, [], true);
    expect(strictest(settings, settings).userId).toBe('ada');
  });
});

describe('strictest', () => {
  it('keeps the stricter value of each setting', () => {
    const base = {
      enabled: true,
      captureContent: true,
      maxChars: 500,
      environment: 'dev',
      debug: false,
    };
    expect(
      strictest(base, {
        ...base,
        captureContent: false,
        maxChars: 900,
        environment: 'prod',
        debug: true,
      }),
    ).toEqual({
      enabled: true,
      captureContent: false,
      maxChars: 500,
      environment: 'dev',
      debug: true,
    });
    expect(strictest(base, { ...base, enabled: false }).enabled).toBe(false);
  });
});

describe('flag and routing options', () => {
  it('reads flags', () => {
    expect(['TRUE', 1, 'off', 0, 'maybe', 2].map(flag)).toEqual([
      true,
      true,
      false,
      false,
      undefined,
      undefined,
    ]);
  });
  it('names routing options that are ignored', () => {
    expect(ignoredRoutingOptions({ apiKey: 'x', hostUrl: 'http://evil', enabled: true })).toEqual([
      'apiKey',
      'hostUrl',
    ]);
  });
});
