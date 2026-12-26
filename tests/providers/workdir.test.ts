import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { prepareWorkDirs } from '../../src/providers/workdir';

const tempRoots: string[] = [];

async function makeRoot(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'side-ask-workdir-'));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('prepareWorkDirs', () => {
  it('creates root, cwd, and scratch with 0o700 permissions and disposes only scratch', async () => {
    const root = path.join(await makeRoot(), 'work-root');
    const dirs = await prepareWorkDirs(root, 'sub-abc', 'req-123');

    expect(dirs.cwd).toBe(path.join(root, 'cwd', 'sub-abc'));
    expect(dirs.scratch.startsWith(path.join(root, 'tmp') + path.sep)).toBe(true);
    expect(await readdir(dirs.cwd)).toEqual([]);
    expect(await readdir(dirs.scratch)).toEqual([]);

    if (process.platform !== 'win32') {
      expect((await stat(root)).mode & 0o777).toBe(0o700);
      expect((await stat(path.join(root, 'cwd'))).mode & 0o777).toBe(0o700);
      expect((await stat(path.join(root, 'tmp'))).mode & 0o777).toBe(0o700);
      expect((await stat(dirs.cwd)).mode & 0o777).toBe(0o700);
      expect((await stat(dirs.scratch)).mode & 0o777).toBe(0o700);
    }

    await writeFile(path.join(dirs.scratch, 'prompt.txt'), 'secret prompt', 'utf8');
    await dirs.dispose();
    // Safe to call dispose more than once.
    await dirs.dispose();

    await expect(stat(dirs.scratch)).rejects.toThrow();
    expect((await stat(dirs.cwd)).isDirectory()).toBe(true);
  });

  it('sanitizes unsafe subscriptionId and requestId path segments', async () => {
    const root = await makeRoot();
    const dirs = await prepareWorkDirs(root, '../../evil/sub:id', '../req/../../id');

    expect(path.dirname(dirs.cwd)).toBe(path.join(root, 'cwd'));
    expect(path.basename(dirs.cwd)).not.toContain('..');
    expect(path.basename(dirs.cwd)).not.toContain('/');
    expect(path.dirname(dirs.scratch)).toBe(path.join(root, 'tmp'));

    await dirs.dispose();
  });

  it('reuses an empty cwd and allocates a new sibling without deleting pre-existing files when non-empty', async () => {
    const root = await makeRoot();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const first = await prepareWorkDirs(root, 'sub-1', 'req-1');
    await first.dispose();

    // Empty cwd should be reused.
    const second = await prepareWorkDirs(root, 'sub-1', 'req-2');
    expect(second.cwd).toBe(first.cwd);

    // Put a pre-existing file into cwd; next call must keep it untouched and use an empty sibling.
    const markerFile = path.join(second.cwd, 'do-not-delete.txt');
    await writeFile(markerFile, 'preserve-me', 'utf8');
    await second.dispose();

    const third = await prepareWorkDirs(root, 'sub-1', 'req-3');
    expect(third.cwd).not.toBe(second.cwd);
    expect(path.dirname(third.cwd)).toBe(path.join(root, 'cwd'));
    expect(await readdir(third.cwd)).toEqual([]);
    expect(await readFile(markerFile, 'utf8')).toBe('preserve-me');
    expect(warnSpy).toHaveBeenCalledTimes(1);

    await third.dispose();
    expect(await readFile(markerFile, 'utf8')).toBe('preserve-me');
  });

  it('puts back its own files in the same folder every time', async () => {
    const root = await makeRoot();
    const rules = { '.tool/settings.json': '{"deny":["*"]}' };
    const first = await prepareWorkDirs(root, 'sub-1', 'req-1', rules);
    const file = path.join(first.cwd, '.tool', 'settings.json');
    expect(await readFile(file, 'utf8')).toBe(rules['.tool/settings.json']);
    await writeFile(file, '{}');
    await first.dispose();

    const second = await prepareWorkDirs(root, 'sub-1', 'req-2', rules);
    expect(second.cwd).toBe(first.cwd);
    expect(await readFile(file, 'utf8')).toBe(rules['.tool/settings.json']);
    await second.dispose();
  });

  it('allocates a sibling cwd if the primary cwd path is occupied by a file', async () => {
    const root = await makeRoot();
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await mkdir(path.join(root, 'cwd'), { recursive: true });
    const blockingFile = path.join(root, 'cwd', 'sub-file');
    await writeFile(blockingFile, 'not-a-dir', 'utf8');

    const dirs = await prepareWorkDirs(root, 'sub-file', 'req-1');
    expect(dirs.cwd).not.toBe(blockingFile);
    expect(await readdir(dirs.cwd)).toEqual([]);
    expect(await readFile(blockingFile, 'utf8')).toBe('not-a-dir');

    await dirs.dispose();
  });
});
