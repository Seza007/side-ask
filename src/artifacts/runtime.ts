import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { get } from 'node:https';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

/**
 * Open Artifacts (Apache-2.0), the program that holds decks and documents and serves their editors on this computer.
 * One fixed version, checked against its hash. It is unpacked and never installed with npm, so none of its scripts run.
 */

export const VERSION = '0.36.0';
const PACKAGE = `https://registry.npmjs.org/@openartifactsai/cli/-/cli-${VERSION}.tgz`;
const SHA512 = 'plfEmE+XjlTuvrGVSMB4Rx+BvO6BP3fz43aj1gLttQJqNPiFkp9saNzcdNNqJ7tE1GHIoWlHkQDFo8aQomZIxg==';
export const DOWNLOAD_MB = 42;
const MAX_BYTES = 80_000_000;
const STALL_MS = 30_000;

/** Nothing is sent anywhere, nothing replaces itself, and no browser window opens by itself. */
const QUIET = { OPEN_ARTIFACTS_STATISTICS: 'off', OPEN_ARTIFACTS_RUNTIME_UPDATE: 'off', OPEN_ARTIFACTS_BROWSER: 'none' };

/** Everybody starts the program through this file: the plugin and the agents. So all of them use one version and one set of rules. */
const LAUNCHER = `// Written by the Obsidian plugin Side-Ask. Starts the copy of Open Artifacts that the plugin has checked.
Object.assign(process.env, ${JSON.stringify(QUIET)});
const program = new URL('./${VERSION}/scripts/open-artifacts.mjs', import.meta.url);
process.argv[1] = (await import('node:url')).fileURLToPath(program);
await import(program);
`;

export interface RuntimeOptions {
  /** A folder of its own, outside every vault. */
  root: string;
  findNode(): string | null;
}

interface Installing { share: number; watchers: Set<(share: number) => void>; abort: AbortController; done: Promise<void> }

export class Runtime {
  readonly launcher: string;
  private readonly dir: string;
  private installing: Installing | null = null;

  constructor(private readonly options: RuntimeOptions) {
    this.dir = path.join(options.root, VERSION);
    this.launcher = path.join(options.root, 'launch.mjs');
  }

  get isInstalled(): boolean {
    return this.hasFiles && existsSync(this.launcher);
  }

  /** The folder gets its name only when everything is in it. */
  private get hasFiles(): boolean {
    return existsSync(path.join(this.dir, 'scripts', 'open-artifacts.mjs'));
  }

  command(args: string[]): { file: string; args: string[]; env: NodeJS.ProcessEnv } {
    const node = this.options.findNode();
    if (!node) throw new Error('Node.js 22.18 or newer was not found. Install it, or add its folder to the search path in the settings of Side-Ask.');
    if (!this.isInstalled) throw new Error('The artifact editor is not installed yet.');
    // Set by Electron for itself. The program would take them for its own.
    const { ELECTRON_RUN_AS_NODE: _, NODE_OPTIONS: __, ...env } = process.env;
    return { file: node, args: [this.launcher, ...args], env: { ...env, ...QUIET } };
  }

  /** Two calls share one download, which ends when nobody waits for it any more. `onProgress` gets the share that is there, from 0 to 1. */
  install(onProgress: (share: number) => void, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new Error('Cancelled.'));
    const job = this.installing ?? this.begin();
    const watch = (share: number): void => onProgress(share);
    job.watchers.add(watch);
    watch(job.share);
    return new Promise((resolve, reject) => {
      const cancel = (): void => {
        job.watchers.delete(watch);
        reject(new Error('Cancelled.'));
        if (job.watchers.size > 0) return;
        if (this.installing === job) this.installing = null;
        job.abort.abort();
      };
      signal.addEventListener('abort', cancel, { once: true });
      job.done.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
    });
  }

  private begin(): Installing {
    const abort = new AbortController();
    const watchers = new Set<(share: number) => void>();
    const job: Installing = { share: 0, watchers, abort, done: Promise.resolve() };
    job.done = this.fetchAndUnpack((share) => {
      job.share = share;
      for (const watch of [...watchers]) watch(share);
    }, abort.signal).finally(() => { if (this.installing === job) this.installing = null; });
    this.installing = job;
    return job;
  }

  private async fetchAndUnpack(onProgress: (share: number) => void, signal: AbortSignal): Promise<void> {
    const { root } = this.options;
    if (!this.options.findNode()) this.command([]);        // tells what is missing before the download
    if (this.hasFiles) return this.writeLauncher();
    const work = path.join(root, `.new-${process.pid}-${Date.now()}`);
    await mkdir(work, { recursive: true });
    try {
      const archive = path.join(work, 'package.tgz');
      await download(PACKAGE, archive, onProgress, signal);
      const hash = createHash('sha512').update(await readFile(archive)).digest('base64');
      if (hash !== SHA512) throw new Error('The download is not the file that was expected, so it was thrown away. Try again.');
      const unpacked = path.join(work, 'files');
      await mkdir(unpacked);
      // No full paths: some versions of tar take the letter of a Windows drive for the name of a computer.
      await run('tar', ['-xzf', 'package.tgz', '--strip-components=1', '-C', 'files'], work, signal);
      // Another vault may have finished meanwhile, and its program may run already.
      if (!this.hasFiles) {
        await rm(this.dir, { recursive: true, force: true });
        await rename(unpacked, this.dir).catch((e: unknown) => { if (!this.hasFiles) throw e; });
      }
      await this.writeLauncher();
    } finally {
      await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        .catch((e: unknown) => console.warn('Side-Ask: could not remove what an installation left', e));
    }
  }

  /** Again at every start, so that a new version of the plugin is followed at once. */
  async writeLauncher(): Promise<void> {
    if (await readFile(this.launcher, 'utf8').catch(() => '') === LAUNCHER) return;
    const next = `${this.launcher}.${process.pid}`;
    await writeFile(next, LAUNCHER);
    await rename(next, this.launcher);
  }
}

async function download(url: string, file: string, onProgress: (share: number) => void, signal: AbortSignal): Promise<void> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    let answer: IncomingMessage | undefined;
    const request = get(url, { signal, timeout: STALL_MS }, (found) => { answer = found; resolve(found); });
    request.on('timeout', () => (answer ?? request).destroy(new Error('The download stopped. Check the connection and try again.')));
    request.on('error', reject);
  });
  if (response.statusCode !== 200) {
    response.resume();
    throw new Error(`The download failed (${response.statusCode}). Try again later.`);
  }
  const total = Number(response.headers['content-length']) || DOWNLOAD_MB * 1e6;
  let got = 0;
  try {
    await pipeline(response, async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        got += chunk.length;
        if (got > MAX_BYTES) throw new Error('The download is larger than it should be.');
        onProgress(Math.min(1, got / total));
        yield chunk;
      }
    }, createWriteStream(file, { flags: 'wx' }));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ECONNRESET') throw new Error('The download broke off. Try again.');
    throw e;
  }
}

function run(file: string, args: string[], cwd: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd, signal, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', (text: string) => { errors = (errors + text).slice(-1000); });
    child.once('error', reject);
    child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(`The download could not be unpacked: ${errors.trim() || `exit ${code}`}`))));
  });
}
