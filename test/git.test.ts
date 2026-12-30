import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Destination } from '../src/config.js';
import { Sender } from '../src/export.js';
import { repoOf } from '../src/git.js';
import type { HostEvent } from '../src/host.js';
import { Logger } from '../src/log.js';
import { Capture } from '../src/registry.js';
import { Events } from './helpers.js';

const HTTPS = 'https://github.com/traceroot-ai/traceroot.git';
let root: string;
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'opencode-plugin-git-')));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

const git = (directory: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: directory,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();

function commit(directory: string): string {
  git(directory, 'commit', '-q', '--allow-empty', '--no-gpg-sign', '-m', 'x');
  return git(directory, 'rev-parse', 'HEAD');
}

function repository(name: string, remote?: string) {
  const directory = join(root, name);
  mkdirSync(directory);
  git(directory, 'init', '-q');
  if (remote) git(directory, 'remote', 'add', 'origin', remote);
  return { directory, ref: commit(directory) };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('repoOf', () => {
  it.each([
    HTTPS,
    'https://github.com/traceroot-ai/traceroot',
    'https://github.com/traceroot-ai/traceroot/',
    'https://GitHub.com/traceroot-ai/traceroot.git',
    'https://user:s3cret@github.com/traceroot-ai/traceroot.git',
    'https://ghp_s3cret@github.com:443/traceroot-ai/traceroot.git',
    'git@github.com:traceroot-ai/traceroot.git',
    'github.com:traceroot-ai/traceroot',
    'ssh://git@github.com/traceroot-ai/traceroot.git',
    'ssh://git@github.com:22/traceroot-ai/traceroot.git',
  ])('reads owner and name from %s', (remote) => {
    expect(repoOf(remote)).toBe('traceroot-ai/traceroot');
  });

  it.each([
    'https://gitlab.com/traceroot-ai/traceroot.git',
    'https://notgithub.com/traceroot-ai/traceroot.git',
    'https://github.com.evil.test/traceroot-ai/traceroot.git',
    'https://github.com@evil.test/traceroot-ai/traceroot.git',
    'https://evil.test/github.com/traceroot-ai/traceroot.git',
    'https://user@evil.test#@github.com/traceroot-ai/traceroot.git',
    'https://evil.test?@github.com/traceroot-ai/traceroot.git',
    'https://evil.test\\@github.com/traceroot-ai/traceroot.git',
    'git@evil.test:github.com/traceroot-ai/traceroot.git',
    'https://github.com/traceroot-ai',
    '/srv/github.com/traceroot-ai/traceroot.git',
    '',
  ])('does not recognize %j', (remote) => {
    expect(repoOf(remote)).toBeUndefined();
  });
});

describe('the git context of a turn', () => {
  /** A capture that runs in `directories`, and what it sent. */
  function capture(directories: string[], options: Record<string, unknown> = {}) {
    const sent: ReadableSpan[][] = [];
    const sender = new (class extends Sender {
      override enqueue(_d: Destination, _t: string, spans: ReadableSpan[]) {
        return sent.push(spans) > 0;
      }
    })(new Logger(() => {}));
    const it = new Capture(
      { TRACEROOT_ENABLED: 'true', TRACEROOT_API_KEY: 'k' },
      new Logger(() => {}),
      sender,
    );
    const cleanups = directories.map((directory) =>
      it.register({
        app: { version: '2.5.0' },
        location: { directory },
        options,
        event: { subscribe: async function* () {} },
      }),
    );
    const play = (events: HostEvent[]) => events.forEach((e) => it.handle(e));
    return { sent, play, cleanups };
  }
  const gitOf = (span: ReadableSpan) => ({
    repo: span.attributes['traceroot.git.repo'],
    ref: span.attributes['traceroot.git.ref'],
  });
  const none = { repo: undefined, ref: undefined };

  /** Plays a turn whose events after its start come `ms` later. */
  async function playSlowly(c: ReturnType<typeof capture>, turn: HostEvent[], ms = 300) {
    const start = turn.findIndex((e) => e.type === 'session.execution.started') + 1;
    c.play(turn.slice(0, start));
    await pause(ms);
    c.play(turn.slice(start));
  }

  it.each([
    ['https', HTTPS],
    ['ssh', 'git@github.com:traceroot-ai/traceroot.git'],
    ['credentials', 'https://user:s3cret@github.com/traceroot-ai/traceroot.git'],
  ])('is on the root span only, with a remote over %s', async (name, remote) => {
    const { directory, ref } = repository(name, remote);
    const c = capture([directory], { captureContent: false });
    await playSlowly(c, new Events('ses_1', directory).readTurn('hi'));
    const [span, ...children] = c.sent[0]!;
    expect(gitOf(span!)).toEqual({ repo: 'traceroot-ai/traceroot', ref });
    for (const child of children) expect(gitOf(child)).toEqual(none);
    expect(JSON.stringify(c.sent[0]!.map((s) => s.attributes))).not.toContain('s3cret');
  });

  it("is read in the session's own directory, not that of a run that enqueued its prompt", async () => {
    const own = repository('own', 'https://github.com/traceroot-ai/own.git');
    const other = repository('other', HTTPS);
    const c = capture([own.directory, other.directory]);
    const turn = new Events('ses_1', own.directory).readTurn('hi');
    turn[0] = { ...turn[0]!, location: { directory: other.directory } };
    const delivered = turn.findIndex((e) => e.type === 'session.inbox.delivered') + 1;
    c.play(turn.slice(0, delivered));
    await pause(300);
    c.play(turn.slice(delivered));
    expect(gitOf(c.sent[0]![0]!)).toEqual({ repo: 'traceroot-ai/own', ref: own.ref });
  });

  it('is read again for each turn', async () => {
    const { directory, ref } = repository('two-turns', HTTPS);
    const c = capture([directory]);
    const events = new Events('ses_1', directory);
    await playSlowly(c, events.readTurn('one'));
    const next = commit(directory);
    await playSlowly(c, events.readTurn('two', 'msg_2', 'msg_a2'));
    expect(c.sent.map((spans) => gitOf(spans[0]!).ref)).toEqual([ref, next]);
  });

  it('is that of the directory the turn started in', async () => {
    const a = repository('moved-from', HTTPS);
    const b = repository('moved-to', 'https://github.com/traceroot-ai/other.git');
    const c = capture([a.directory, b.directory]);
    const events = new Events('ses_1', a.directory);
    const turn = events.readTurn('hi');
    const start = turn.findIndex((e) => e.type === 'session.execution.started') + 1;
    c.play([...turn.slice(0, start), events.moved(b.directory)]);
    await pause(300);
    c.play(turn.slice(start));
    expect(gitOf(c.sent[0]![0]!)).toEqual({ repo: 'traceroot-ai/traceroot', ref: a.ref });
  });

  it('is left out without a repository, a remote or a github.com remote', async () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    const directories = [
      plain,
      repository('no-remote').directory,
      repository('gitlab', 'https://gitlab.com/traceroot-ai/traceroot.git').directory,
      join(root, 'missing'),
    ];
    for (const directory of directories) {
      const c = capture([directory]);
      await playSlowly(c, new Events('ses_1', directory).readTurn('hi'));
      expect(gitOf(c.sent[0]![0]!)).toEqual(none);
    }
  });

  it('is left out of a turn that ends before it is read, which is sent at once', async () => {
    const { directory } = repository('short', HTTPS);
    const c = capture([directory]);
    c.play(new Events('ses_1', directory).readTurn('hi'));
    expect(c.sent).toHaveLength(1);
    expect(gitOf(c.sent[0]![0]!)).toEqual(none);
  });

  it('does not hold up a turn or a cleanup when git hangs', async () => {
    const { directory } = repository('hangs', HTTPS);
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nexec sleep 3\n');
    chmodSync(join(bin, 'git'), 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
    const c = capture([directory]);
    const events = new Events('ses_1', directory);
    await playSlowly(c, events.readTurn('one'), 50);
    expect(gitOf(c.sent[0]![0]!)).toEqual(none);
    c.play(events.readTurn('two', 'msg_2', 'msg_a2').slice(0, -1));
    const start = performance.now();
    await Promise.all(c.cleanups.map((cleanup) => cleanup()));
    expect(performance.now() - start).toBeLessThan(500);
    expect(c.sent).toHaveLength(2);
    expect(gitOf(c.sent[1]![0]!)).toEqual(none);
  });
});
