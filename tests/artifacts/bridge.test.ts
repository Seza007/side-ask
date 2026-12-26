import { afterEach, describe, expect, it, vi } from 'vitest';
import { Bridge } from '../../src/artifacts/bridge';

/** Answers every call with its method. `die` ends it without an answer, but only in its first life. */
const PROGRAM = `
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (method === 'die' && process.env.LIFE === '1') process.exit(3);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: method }) + '\\n');
});`;

let bridge: Bridge;
afterEach(() => bridge.close());

describe('the line to the program', () => {
  it('comes back when it breaks while the first things are read', async () => {
    let life = 0;
    const read: unknown[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    bridge = new Bridge({
      command: () => ({ file: process.execPath, args: ['-e', PROGRAM], env: { ...process.env, LIFE: String(++life) } }),
      caps: {}, requests: {}, onEvent: () => {},
      onReady: async () => {
        await bridge.call('die').catch(() => {});
        read.push(await bridge.call('list'));
      },
    });
    await bridge.ensure();
    expect(read).toContain('list');
    expect(life).toBe(2);
    expect(await bridge.call('more')).toBe('more');
  });
});
