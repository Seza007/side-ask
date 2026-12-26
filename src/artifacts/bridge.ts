import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';

/**
 * The line to Open Artifacts, the local program that holds decks and documents. Its daemon refuses a browser
 * window, so a small process of its own (`harness --stdio`) stands between: one JSON-RPC message per line.
 */

const CALL_MS = 60_000;
const RETRY_MS = [500, 2_000, 5_000, 15_000];
const KILL_MS = 1_500;
const ERROR_TAIL = 4_000;

export class BridgeError extends Error {
  constructor(message: string, readonly code: string, readonly data?: unknown) {
    super(message);
    this.name = 'BridgeError';
  }
}

export interface BridgeEvent { type: string; id?: string; author?: unknown; paths?: string[]; removed?: boolean; [key: string]: unknown }

export interface BridgeOptions {
  /** How to start the program. Read again at every start, so that an installation counts at once. */
  command(): { file: string; args: string[]; env: NodeJS.ProcessEnv };
  caps: Record<string, unknown>;
  /** What the daemon asks of us. A method that is missing is refused. */
  requests: Record<string, (params: any) => unknown>;
  onEvent(event: BridgeEvent): void;
  /** Called after every hello, also after a reconnect. */
  onReady(): void | Promise<void>;
  onState?(state: BridgeState): void;
}

export type BridgeState = 'off' | 'starting' | 'ready' | 'failed';

interface Waiting { resolve(value: any): void; reject(reason: Error): void; timer: NodeJS.Timeout }

export class Bridge {
  state: BridgeState = 'off';
  problem = '';
  private child: ChildProcess | null = null;
  private readonly waiting = new Map<number, Waiting>();
  private next = 0;
  private attempts = 0;
  private retry: NodeJS.Timeout | null = null;
  private starting: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly options: BridgeOptions) {}

  /** Resolves when the daemon has answered. Rejects if it cannot be started; `ensure` may then be called again. */
  ensure(): Promise<void> {
    if (this.closed) return Promise.reject(new BridgeError('The artifact editor was closed.', 'closed'));
    if (this.state === 'ready') return Promise.resolve();
    if (this.starting) return this.starting;
    const starting = this.start().finally(() => { if (this.starting === starting) this.starting = null; });
    this.starting = starting;
    return starting;
  }

  async call<T = any>(method: string, params: unknown = {}, ms = CALL_MS): Promise<T> {
    await this.ensure();
    return this.send<T>(method, params, ms);
  }

  /** Ends the process between. The daemon goes on, because other programs use it too. */
  close(): void {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    this.drop('closed', 'The artifact editor was closed.');
    this.setState('off');
  }

  private async start(): Promise<void> {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.setState('starting');
    let errors = '';
    try {
      const { file, args, env } = this.options.command();
      const child = spawn(file, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      this.child = child;
      child.stderr.setEncoding('utf8').on('data', (text: string) => { errors = (errors + text).slice(-ERROR_TAIL); });
      child.stdin.on('error', () => { /* the exit tells it */ });
      createInterface({ input: child.stdout }).on('line', (line) => this.receive(child, line));
      const gone = (why: string): void => {
        if (this.child !== child) return;
        this.drop('offline', why);
        if (this.state === 'ready') this.reconnect(why);
      };
      child.once('error', (e) => gone(e.message));
      child.once('exit', () => gone(errors.trim().split('\n').at(-1) || 'Open Artifacts ended.'));
      await this.send('hello', { harness: 'obsidian', caps: this.options.caps }, CALL_MS);
      await this.send('subscribe', { on: true }, CALL_MS);
      this.attempts = 0;
      this.problem = '';
      this.setState('ready');
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.drop('offline', message);
      this.problem = message;
      this.setState(this.closed ? 'off' : 'failed');
      throw e;
    }
    // `onReady` makes calls of its own. If the line breaks meanwhile, they have to start it again and not wait for this start.
    this.starting = null;
    try {
      await this.options.onReady();
    } catch (e) {
      console.error('Side-Ask: the artifact editor could not catch up after it connected', e);
    }
  }

  private reconnect(why: string): void {
    this.problem = why;
    this.setState('failed');
    if (this.closed || this.retry) return;
    const wait = RETRY_MS[this.attempts++];
    if (wait === undefined) return;                       // it is started again when somebody needs it
    this.retry = setTimeout(() => {
      this.retry = null;
      this.ensure().catch((e: unknown) => this.reconnect(e instanceof Error ? e.message : String(e)));
    }, wait);
  }

  private send<T>(method: string, params: unknown, ms: number): Promise<T> {
    const { child } = this;
    if (!child?.stdin?.writable) return Promise.reject(new BridgeError('Open Artifacts is not running.', 'offline'));
    const id = ++this.next;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new BridgeError(`Open Artifacts did not answer (${method}).`, 'timeout'));
      }, ms);
      this.waiting.set(id, { resolve, reject, timer });
      child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  private receive(child: ChildProcess, line: string): void {
    if (this.child !== child) return;
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof message?.method === 'string') {
      if (message.id === undefined) {
        if (message.method === 'event' && typeof message.params?.type === 'string') this.guarded(() => this.options.onEvent(message.params));
        return;
      }
      void this.answer(child, message);
      return;
    }
    const waiting = this.waiting.get(message?.id);
    if (!waiting) return;
    this.waiting.delete(message.id);
    clearTimeout(waiting.timer);
    if (message.error) {
      const { message: text, data } = message.error;
      waiting.reject(new BridgeError(String(text ?? 'Open Artifacts refused.'), String(data?.code ?? message.error.code ?? 'error'), data));
    } else waiting.resolve(message.result);
  }

  private async answer(child: ChildProcess, { id, method, params }: { id: unknown; method: string; params: unknown }): Promise<void> {
    const handler = Object.hasOwn(this.options.requests, method) ? this.options.requests[method] : undefined;
    let reply: object;
    try {
      if (!handler) reply = { error: { code: -32601, message: `Unknown method: ${method}`, data: { code: 'method_not_found' } } };
      else reply = { result: await handler(params) ?? {} };
    } catch (e) {
      console.error(`Side-Ask: could not answer ${method}`, e);
      reply = { error: { code: -32000, message: e instanceof Error ? e.message : String(e), data: { code: 'error' } } };
    }
    if (this.child === child && child.stdin?.writable) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...reply })}\n`);
  }

  private drop(code: string, why: string): void {
    const { child } = this;
    this.child = null;
    for (const { reject, timer } of this.waiting.values()) {
      clearTimeout(timer);
      reject(new BridgeError(why, code));
    }
    this.waiting.clear();
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.stdin?.end();
    child.kill('SIGTERM');
    const hard = setTimeout(() => child.kill('SIGKILL'), KILL_MS);
    hard.unref?.();
    child.once('exit', () => clearTimeout(hard));
  }

  private setState(state: BridgeState): void {
    if (this.state === state) return;
    this.state = state;
    this.guarded(() => this.options.onState?.(state));
  }

  private guarded(run: () => void): void {
    try {
      run();
    } catch (e) {
      console.error('Side-Ask: the artifact editor could not handle a message', e);
    }
  }
}
