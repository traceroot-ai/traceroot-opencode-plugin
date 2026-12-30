import { execFile } from 'node:child_process';

/** The GitHub repository and commit a turn ran against. Both are set, or neither. */
export type GitContext = { repo?: string; ref?: string };

const TIME_LIMIT_MS = 2_000;

const GITHUB_REMOTE =
  /^(?:(?:https?|ssh|git):\/\/(?:[^/?#\\]*@)?github\.com(?::\d+)?\/|(?:[^/@:]+@)?github\.com:\/?)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

/** The `owner/name` of a github.com remote. A remote URL can hold a token, so nothing else of it is used. */
export function repoOf(remote: string): string | undefined {
  return GITHUB_REMOTE.exec(remote.trim())?.[1];
}

/** Runs git without keeping the process alive for it. */
function git(directory: string, signal: AbortSignal, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      { cwd: directory, signal, killSignal: 'SIGKILL', windowsHide: true },
      (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
    );
    child.unref();
    for (const stream of [child.stdout, child.stderr])
      (stream as { unref?: () => void } | null)?.unref?.();
  });
}

async function fill(context: GitContext, directory: string): Promise<void> {
  const signal = AbortSignal.timeout(TIME_LIMIT_MS);
  const [remote, ref] = await Promise.all([
    git(directory, signal, 'remote', 'get-url', 'origin'),
    git(directory, signal, 'rev-parse', 'HEAD'),
  ]);
  const repo = repoOf(remote);
  if (repo) Object.assign(context, { repo, ref });
}

/** Starts reading `directory`'s git context, which is filled in once it is known and stays empty if it never is. */
export function readGitContext(directory: string): GitContext {
  const context: GitContext = {};
  fill(context, directory).catch(() => {});
  return context;
}
