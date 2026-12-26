import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Runtime, VERSION } from '../../src/artifacts/runtime';

const at = vi.hoisted(() => ({ port: 0 }));
vi.mock('node:https', async () => {
  const { get } = await import('node:http');
  return { get: (_: string, options: object, run: (response: any) => void) => get(`http://127.0.0.1:${at.port}/`, options, run) };
});

let answer: (response: ServerResponse) => void;
let asked = 0;
const server = createServer((_, response) => { asked++; answer(response); });
let root: string;
let runtime: Runtime;
beforeEach(async () => {
  asked = 0;
  root = mkdtempSync(path.join(tmpdir(), 'sa-run-'));
  runtime = new Runtime({ root, findNode: () => process.execPath });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  at.port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((done) => { server.close(done); });
});
const never = new AbortController().signal;
const half = (response: ServerResponse): void => { response.writeHead(200, { 'content-length': '100' }); response.write('x'.repeat(50)); };

describe('installing the program', () => {
  it('throws away what is not the expected file, and leaves nothing behind', async () => {
    answer = (response) => response.end('something else');
    await expect(runtime.install(() => {}, never)).rejects.toThrow('not the file that was expected');
    expect(readdirSync(root)).toEqual([]);
    expect(runtime.isInstalled).toBe(false);
  });

  it('tells that a download was refused or broke off', async () => {
    answer = (response) => { response.statusCode = 503; response.end(); };
    await expect(runtime.install(() => {}, never)).rejects.toThrow('503');
    answer = (response) => { half(response); setTimeout(() => response.destroy(), 20); };
    await expect(runtime.install(() => {}, never)).rejects.toThrow('broke off');
    expect(readdirSync(root)).toEqual([]);
  });

  it('shares one download, which ends only when the last one leaves', async () => {
    let isGone = false;
    answer = (response) => { half(response); response.on('close', () => { isGone = true; }); };
    const [first, second] = [new AbortController(), new AbortController()];
    const shares: number[][] = [[], []];
    const one = runtime.install((share) => shares[0]!.push(share), first.signal);
    const two = runtime.install((share) => shares[1]!.push(share), second.signal);
    await vi.waitFor(() => expect(shares.map((all) => all.at(-1))).toEqual([0.5, 0.5]));
    first.abort();
    await expect(one).rejects.toThrow('Cancelled');
    await new Promise((done) => { setTimeout(done, 50); });
    expect(isGone).toBe(false);
    second.abort();
    await expect(two).rejects.toThrow('Cancelled');
    await vi.waitFor(() => { expect(isGone).toBe(true); expect(readdirSync(root)).toEqual([]); });
    expect(asked).toBe(1);
  });

  it('uses what another vault has installed', async () => {
    mkdirSync(path.join(root, VERSION, 'scripts'), { recursive: true });
    writeFileSync(path.join(root, VERSION, 'scripts', 'open-artifacts.mjs'), '');
    await runtime.install(() => {}, never);
    expect(asked).toBe(0);
    expect(existsSync(runtime.launcher)).toBe(true);
    expect(runtime.isInstalled).toBe(true);
  });
});
