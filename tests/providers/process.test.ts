import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyError } from '../../src/core/errors';
import { createLineSplitter } from '../../src/core/lines';
import { killAll, liveCount, runProcess } from '../../src/providers/process';

const MOCK_CLI = fileURLToPath(new URL('../fixtures/mock-cli.mjs', import.meta.url));
const CODEX_FIXTURE = resolve(fileURLToPath(new URL('../fixtures/streams/codex.ndjson', import.meta.url)));

const baseOpts = (args: string[], overrides: Partial<Parameters<typeof runProcess>[0]> = {}) => ({
  bin: MOCK_CLI,
  args,
  cwd: process.cwd(),
  env: process.env,
  stdin: '',
  ...overrides,
});

async function collectStdout(stdout: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdout) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  await killAll(true);
  expect(liveCount()).toBe(0);
});

describe('runProcess with mock-cli.mjs', () => {
  it('streams split-chunks without corrupting multi-byte UTF-8 boundaries', async () => {
    const proc = runProcess(baseOpts(['split-chunks']));
    const splitter = createLineSplitter();
    const lines: string[] = [];

    for await (const chunk of proc.stdout) {
      lines.push(...splitter.push(chunk));
    }
    lines.push(...splitter.flush());

    const exit = await proc.exit;
    expect(exit).toEqual({ code: 0, signal: null, stderr: '' });
    expect(lines).toHaveLength(4);
    expect(JSON.parse(lines[0]!)).toEqual({ type: 'text', delta: 'Hello 🚀 ' });
    expect(JSON.parse(lines[1]!)).toEqual({ type: 'text', delta: '∑(α ∈ ℝ) ≠ ∞ 🧪 ' });
    expect(JSON.parse(lines[2]!)).toEqual({ type: 'text', delta: '∫ f(x) dx ≤ π 👨‍👩‍👧‍👦' });
    expect(JSON.parse(lines[3]!)).toEqual({ type: 'done', reason: 'complete' });
    expect(liveCount()).toBe(0);
  });

  it('kills a hanging process cleanly and idempotently', async () => {
    const proc = runProcess(baseOpts(['hang']));
    const iter = proc.stdout[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.done).toBe(false);
    expect(first.value.toString('utf8')).toContain('started');
    expect(liveCount()).toBe(1);

    await Promise.all([proc.kill(), proc.kill()]);
    const exit = await proc.exit;
    expect(exit.signal).toBe('SIGTERM');
    expect(liveCount()).toBe(0);
  });

  it('escalates to SIGKILL after graceMs when process ignores SIGTERM', async () => {
    const proc = runProcess(baseOpts(['ignore-sigterm'], { graceMs: 100 }));
    const iter = proc.stdout[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.done).toBe(false);
    expect(first.value.toString('utf8')).toBe('ready\n');

    await proc.kill();
    const exit = await proc.exit;
    expect(exit.signal).toBe('SIGKILL');
    expect(liveCount()).toBe(0);
  });

  it('kills the entire process group including grandchildren', async () => {
    const proc = runProcess(baseOpts(['spawn-grandchild']));
    let text = '';
    let grandchildPid: number | undefined;

    for await (const chunk of proc.stdout) {
      text += chunk.toString('utf8');
      const match = /GRANDCHILD_PID=(\d+)/.exec(text);
      if (match) {
        grandchildPid = Number(match[1]);
        break;
      }
    }

    expect(grandchildPid).toBeGreaterThan(0);
    expect(isPidAlive(grandchildPid!)).toBe(true);

    await proc.kill();
    await proc.exit;
    // Allow brief OS teardown/reap time for the signaled grandchild.
    const deadline = Date.now() + 1000;
    while (isPidAlive(grandchildPid!) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(isPidAlive(grandchildPid!)).toBe(false);
    expect(liveCount()).toBe(0);
  });

  it('captures exit code and stderr for exit-3-stderr', async () => {
    const proc = runProcess(baseOpts(['exit-3-stderr']));
    const out = await collectStdout(proc.stdout);
    const exit = await proc.exit;

    expect(out.length).toBe(0);
    expect(exit.code).toBe(3);
    expect(exit.stderr).toContain('authentication failed');
    expect(liveCount()).toBe(0);
  });

  it('passes through raw bytes for garbage mode', async () => {
    const proc = runProcess(baseOpts(['garbage']));
    const out = await collectStdout(proc.stdout);
    const exit = await proc.exit;

    expect(exit.code).toBe(0);
    expect(out.toString('utf8')).toContain('plain non-json text line');
    expect(out.toString('utf8')).toContain('{"type":"text","delta":"valid-line"}');
    expect(liveCount()).toBe(0);
  });

  it('handles no-output cleanly and swallows EPIPE when stdin is large', async () => {
    const proc = runProcess(baseOpts(['no-output'], { stdin: 'x'.repeat(256 * 1024) }));
    const out = await collectStdout(proc.stdout);
    const exit = await proc.exit;

    expect(out.length).toBe(0);
    expect(exit).toEqual({ code: 0, signal: null, stderr: '' });
    expect(liveCount()).toBe(0);
  });

  it('replays a fixture file line-by-line via fixture:<path>', async () => {
    const proc = runProcess(baseOpts([`fixture:${CODEX_FIXTURE}`]));
    const out = (await collectStdout(proc.stdout)).toString('utf8');
    const exit = await proc.exit;

    expect(exit.code).toBe(0);
    expect(out).toContain('"thread.started"');
    expect(out).toContain('"turn.completed"');
    expect(liveCount()).toBe(0);
  });

  it('handles ENOENT spawn errors cleanly and preserves ENOENT in stderr', async () => {
    const proc = runProcess(
      baseOpts([], { bin: '/nonexistent-side-ask-binary-xyz-12345', stdin: 'hello' }),
    );
    const out = await collectStdout(proc.stdout);
    const exit = await proc.exit;

    expect(out.length).toBe(0);
    expect(exit.code).toBeNull();
    expect(exit.signal).toBeNull();
    expect(exit.stderr).toMatch(/ENOENT/i);
    expect(classifyError('claude', exit).code).toBe('binary-missing');
    expect(liveCount()).toBe(0);
  });

  it('caps stderr tail at 16 KB', async () => {
    const proc = runProcess({
      bin: process.execPath,
      args: ['-e', 'process.stderr.write("A".repeat(32 * 1024) + "TAIL_MARKER")'],
      cwd: process.cwd(),
      env: process.env,
      stdin: '',
    });
    const exit = await proc.exit;
    expect(exit.code).toBe(0);
    expect(Buffer.byteLength(exit.stderr, 'utf8')).toBeLessThanOrEqual(16 * 1024);
    expect(exit.stderr.endsWith('TAIL_MARKER')).toBe(true);
    expect(liveCount()).toBe(0);
  });

  it('enforces concurrency cap <= 3 and drains queued jobs', async () => {
    const procs = Array.from({ length: 6 }, () => runProcess(baseOpts(['hang'])));

    // Wait briefly for the first 3 to write their ready line
    await new Promise((r) => setTimeout(r, 80));
    expect(liveCount()).toBe(3);

    // Cancel one queued process while still queued
    const queuedExitPromise = procs[5]!.exit;
    await procs[5]!.kill();
    const queuedExit = await queuedExitPromise;
    expect(queuedExit).toEqual({ code: null, signal: 'SIGTERM', stderr: '' });
    expect(liveCount()).toBe(3);

    // Kill one running process and verify a queued one takes its slot
    await procs[0]!.kill();
    await new Promise((r) => setTimeout(r, 80));
    expect(liveCount()).toBe(3);

    await killAll(true);
    await Promise.all(procs.map((p) => p.exit));
    expect(liveCount()).toBe(0);
  });
});
