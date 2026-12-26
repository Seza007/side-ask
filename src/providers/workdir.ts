import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type * as C from '../contracts';
import { newNonce } from '../core/ids';

const DIR_MODE = 0o700;

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+/, '');
  if (!cleaned) {
    return fallback;
  }
  return cleaned.slice(0, 64);
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: DIR_MODE });
  try {
    await chmod(dir, DIR_MODE);
  } catch {
    // Best-effort permission hardening (e.g. platforms or filesystems without POSIX modes).
  }
}

/** `own` are the names of what Side-Ask puts there itself. */
async function isDirEmpty(dir: string, own: readonly string[]): Promise<'empty' | 'non-empty' | 'missing' | 'not-dir'> {
  try {
    const entries = await readdir(dir);
    return entries.every((name) => own.includes(name)) ? 'empty' : 'non-empty';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return 'missing';
    if (code === 'ENOTDIR') return 'not-dir';
    return 'non-empty';
  }
}

async function allocateEmptyCwd(cwdRoot: string, safeSubId: string, own: readonly string[]): Promise<string> {
  const primary = path.join(cwdRoot, safeSubId);
  const state = await isDirEmpty(primary, own);

  if (state === 'missing') {
    try {
      await mkdir(primary, { mode: DIR_MODE });
      await chmod(primary, DIR_MODE).catch(() => {});
      return primary;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'EEXIST') throw err;
      const recheck = await isDirEmpty(primary, own);
      if (recheck === 'empty') {
        await chmod(primary, DIR_MODE).catch(() => {});
        return primary;
      }
    }
  } else if (state === 'empty') {
    await chmod(primary, DIR_MODE).catch(() => {});
    return primary;
  }

  console.warn(`[side-ask] WorkDir cwd "${primary}" is not empty or not a directory; allocating empty sibling.`);
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = path.join(cwdRoot, `${safeSubId}-${newNonce()}`);
    try {
      await mkdir(candidate, { mode: DIR_MODE });
      await chmod(candidate, DIR_MODE).catch(() => {});
      return candidate;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EEXIST') continue;
      throw err;
    }
  }

  const fallback = await mkdtemp(path.join(cwdRoot, `${safeSubId}-`));
  await chmod(fallback, DIR_MODE).catch(() => {});
  return fallback;
}

/**
 * Prepares isolated per-subscription working directory (`cwd`) and per-request
 * temporary directory (`scratch`), both with mode 0o700.
 * Never deletes pre-existing contents in `cwd`; `dispose()` removes only `scratch`.
 * `files` are written into `cwd` every time, by their path in it.
 */
export async function prepareWorkDirs(
  root: string,
  subscriptionId: string,
  requestId: string,
  files: Readonly<Record<string, string>> = {},
): Promise<C.WorkDirs & { dispose(): Promise<void> }> {
  const cwdRoot = path.join(root, 'cwd');
  const tmpRoot = path.join(root, 'tmp');

  await ensurePrivateDir(root);
  await ensurePrivateDir(cwdRoot);
  await ensurePrivateDir(tmpRoot);

  const safeSubId = sanitizeSegment(subscriptionId, 'sub');
  const safeReqPrefix = `${sanitizeSegment(requestId, 'req').slice(0, 24)}-`;

  const cwd = await allocateEmptyCwd(cwdRoot, safeSubId, Object.keys(files).map((name) => name.split('/')[0]!));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(cwd, name);
    await ensurePrivateDir(path.dirname(file));
    // Another question may be reading it now, so it is left alone if it is right.
    if (await readFile(file, 'utf8').catch(() => null) !== content) await writeFile(file, content, { mode: 0o600 });
  }
  const scratch = await mkdtemp(path.join(tmpRoot, safeReqPrefix));
  await chmod(scratch, DIR_MODE).catch(() => {});

  return {
    cwd,
    scratch,
    async dispose(): Promise<void> {
      try {
        await rm(scratch, { recursive: true, force: true });
      } catch {
        // Swallow cleanup errors safely.
      }
    },
  };
}
