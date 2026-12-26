import { spawn, type ChildProcess } from 'node:child_process';
import type * as C from '../contracts';

export interface RunningProcess {
  readonly pid: number | undefined;
  readonly stdout: AsyncIterable<Buffer>;
  readonly exit: Promise<C.ExitInfo>;
  kill(): Promise<void>;
}

export interface RunProcessOptions {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: string;
  graceMs?: number;
}

const MAX_CONCURRENT = 3;
const DEFAULT_GRACE_MS = 1500;
const MAX_STDERR_BYTES = 16 * 1024;

class ChunkQueue implements AsyncIterable<Buffer> {
  private readonly chunks: Buffer[] = [];
  private readonly waiters: Array<(result: IteratorResult<Buffer>) => void> = [];
  private ended = false;

  push(chunk: Buffer): void {
    if (this.ended || chunk.length === 0) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: chunk, done: false });
    } else {
      this.chunks.push(chunk);
    }
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter({ value: undefined as unknown as Buffer, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<Buffer> {
    return {
      next: (): Promise<IteratorResult<Buffer>> => {
        if (this.chunks.length > 0) {
          return Promise.resolve({ value: this.chunks.shift()!, done: false });
        }
        if (this.ended) {
          return Promise.resolve({ value: undefined as unknown as Buffer, done: true });
        }
        return new Promise((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

class StderrTail {
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private truncated = false;

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (chunk.length >= MAX_STDERR_BYTES) {
      this.chunks = [chunk.subarray(chunk.length - MAX_STDERR_BYTES)];
      this.totalBytes = MAX_STDERR_BYTES;
      this.truncated = true;
      return;
    }

    this.chunks.push(chunk);
    this.totalBytes += chunk.length;

    while (this.totalBytes > MAX_STDERR_BYTES && this.chunks.length > 0) {
      this.truncated = true;
      const head = this.chunks[0]!;
      const excess = this.totalBytes - MAX_STDERR_BYTES;
      if (head.length <= excess) {
        this.chunks.shift();
        this.totalBytes -= head.length;
      } else {
        this.chunks[0] = head.subarray(excess);
        this.totalBytes = MAX_STDERR_BYTES;
      }
    }
  }

  toString(): string {
    if (this.chunks.length === 0) return '';
    let buf = Buffer.concat(this.chunks, this.totalBytes);
    if (this.truncated) {
      // Skip up to 3 leading UTF-8 continuation bytes after a mid-codepoint cut.
      let skip = 0;
      while (skip < 3 && skip < buf.length && (buf[skip]! & 0xc0) === 0x80) {
        skip++;
      }
      if (skip > 0) buf = buf.subarray(skip);
    }
    return buf.toString('utf8');
  }
}

interface InternalHandle {
  readonly options: RunProcessOptions;
  readonly stdoutQueue: ChunkQueue;
  readonly exitPromise: Promise<C.ExitInfo>;
  resolveExit: (info: C.ExitInfo) => void;
  child: ChildProcess | undefined;
  queued: boolean;
  settled: boolean;
  killing: boolean;
  graceTimer: ReturnType<typeof setTimeout> | undefined;
  kill(immediate?: boolean): Promise<void>;
}

const liveChildren = new Set<ChildProcess>();
const activeHandles = new Set<InternalHandle>();
const pendingQueue: InternalHandle[] = [];

function sendProcessSignal(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) return;

  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {
        try {
          child.kill(signal);
        } catch {
          // already exited
        }
      });
    } catch {
      try {
        child.kill(signal);
      } catch {
        // already exited
      }
    }
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already exited
    }
  }
}

function clearGraceTimer(handle: InternalHandle): void {
  if (handle.graceTimer !== undefined) {
    clearTimeout(handle.graceTimer);
    handle.graceTimer = undefined;
  }
}

function pumpQueue(): void {
  while (liveChildren.size < MAX_CONCURRENT && pendingQueue.length > 0) {
    const next = pendingQueue.shift()!;
    if (!next.settled && next.queued) {
      next.queued = false;
      startHandle(next);
    }
  }
}

function finishHandle(handle: InternalHandle, info: C.ExitInfo): void {
  if (handle.settled) return;
  handle.settled = true;
  clearGraceTimer(handle);
  if (handle.child) {
    liveChildren.delete(handle.child);
  }
  activeHandles.delete(handle);
  handle.stdoutQueue.end();
  handle.resolveExit(info);
  pumpQueue();
}

function startHandle(handle: InternalHandle): void {
  const { options, stdoutQueue } = handle;
  const stderrTail = new StderrTail();

  let child: ChildProcess;
  try {
    child = spawn(options.bin, options.args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    finishHandle(handle, { code: null, signal: null, stderr: message });
    return;
  }

  handle.child = child;
  liveChildren.add(child);

  if (child.stdout) {
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutQueue.push(chunk);
    });
    child.stdout.on('end', () => {
      stdoutQueue.end();
    });
  }

  if (child.stderr) {
    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail.push(chunk);
    });
  }

  if (child.stdin) {
    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') {
        return;
      }
    });
    if (options.stdin.length > 0) {
      child.stdin.write(options.stdin, 'utf8');
    }
    child.stdin.end();
  }

  child.on('error', (err: Error) => {
    const stderr = stderrTail.toString();
    finishHandle(handle, {
      code: null,
      signal: null,
      stderr: stderr.length > 0 ? stderr : err.message,
    });
  });

  child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
    finishHandle(handle, {
      code,
      signal,
      stderr: stderrTail.toString(),
    });
  });
}

function killHandle(handle: InternalHandle, immediate = false): Promise<void> {
  if (handle.settled) {
    return handle.exitPromise.then(() => undefined);
  }

  if (handle.queued) {
    handle.queued = false;
    const idx = pendingQueue.indexOf(handle);
    if (idx !== -1) pendingQueue.splice(idx, 1);
    finishHandle(handle, {
      code: null,
      signal: immediate ? 'SIGKILL' : 'SIGTERM',
      stderr: '',
    });
    return handle.exitPromise.then(() => undefined);
  }

  const child = handle.child;
  if (!child) {
    return handle.exitPromise.then(() => undefined);
  }

  if (immediate) {
    clearGraceTimer(handle);
    handle.killing = true;
    sendProcessSignal(child, 'SIGKILL');
    return handle.exitPromise.then(() => undefined);
  }

  if (handle.killing) {
    return handle.exitPromise.then(() => undefined);
  }

  handle.killing = true;
  sendProcessSignal(child, 'SIGTERM');

  if (process.platform !== 'win32') {
    const graceMs = Math.max(0, handle.options.graceMs ?? DEFAULT_GRACE_MS);
    handle.graceTimer = setTimeout(() => {
      handle.graceTimer = undefined;
      if (!handle.settled && handle.child) {
        sendProcessSignal(handle.child, 'SIGKILL');
      }
    }, graceMs);
  }

  return handle.exitPromise.then(() => undefined);
}

export function runProcess(i: RunProcessOptions): RunningProcess {
  let resolveExit!: (info: C.ExitInfo) => void;
  const exitPromise = new Promise<C.ExitInfo>((resolve) => {
    resolveExit = resolve;
  });

  const stdoutQueue = new ChunkQueue();
  const handle: InternalHandle = {
    options: i,
    stdoutQueue,
    exitPromise,
    resolveExit,
    child: undefined,
    queued: false,
    settled: false,
    killing: false,
    graceTimer: undefined,
    kill: (immediate?: boolean) => killHandle(handle, immediate),
  };

  activeHandles.add(handle);

  if (liveChildren.size < MAX_CONCURRENT) {
    startHandle(handle);
  } else {
    handle.queued = true;
    pendingQueue.push(handle);
  }

  return {
    get pid() {
      return handle.child?.pid;
    },
    stdout: stdoutQueue,
    exit: exitPromise,
    kill: () => killHandle(handle, false),
  };
}

export async function killAll(immediate: boolean): Promise<void> {
  const queued = pendingQueue.splice(0, pendingQueue.length);
  for (const handle of queued) {
    handle.queued = false;
    finishHandle(handle, {
      code: null,
      signal: immediate ? 'SIGKILL' : 'SIGTERM',
      stderr: '',
    });
  }

  const handles = Array.from(activeHandles);
  await Promise.all(handles.map((handle) => killHandle(handle, immediate)));
}

export function liveCount(): number {
  return liveChildren.size;
}
