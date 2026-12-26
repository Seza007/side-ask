#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

const mode = process.argv[2] ?? '';

if (mode === 'split-chunks') {
  const lines = [
    JSON.stringify({ type: 'text', delta: 'Hello 🚀 ' }) + '\n',
    JSON.stringify({ type: 'text', delta: '∑(α ∈ ℝ) ≠ ∞ 🧪 ' }) + '\n',
    JSON.stringify({ type: 'text', delta: '∫ f(x) dx ≤ π 👨‍👩‍👧‍👦' }) + '\n',
    JSON.stringify({ type: 'done', reason: 'complete' }) + '\n',
  ];
  const full = Buffer.from(lines.join(''), 'utf8');
  const sliceSizes = [5, 3, 7, 4, 2, 6];
  let offset = 0;
  let step = 0;

  const writeNext = () => {
    if (offset >= full.length) {
      process.exit(0);
      return;
    }
    const size = sliceSizes[step % sliceSizes.length];
    step++;
    const end = Math.min(offset + size, full.length);
    process.stdout.write(full.subarray(offset, end));
    offset = end;
    setTimeout(writeNext, 5);
  };
  writeNext();
} else if (mode === 'hang') {
  process.stdout.write('started\n');
  setInterval(() => {}, 1000);
} else if (mode === 'ignore-sigterm') {
  process.on('SIGTERM', () => {});
  process.stdout.write('ready\n');
  setInterval(() => {}, 1000);
} else if (mode === 'spawn-grandchild') {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  process.stdout.write(`GRANDCHILD_PID=${child.pid}\n`);
  setInterval(() => {}, 1000);
} else if (mode === 'exit-3-stderr') {
  process.stderr.write('simulated error: authentication failed\n');
  process.exit(3);
} else if (mode === 'garbage') {
  process.stdout.write(Buffer.from([0xff, 0xfe, 0x00, 0x0a]));
  process.stdout.write('plain non-json text line\n');
  process.stdout.write('{broken json\n');
  process.stdout.write(JSON.stringify({ type: 'text', delta: 'valid-line' }) + '\n');
  process.exit(0);
} else if (mode === 'no-output') {
  process.exit(0);
} else if (mode.startsWith('fixture:')) {
  const fixturePath = mode.slice('fixture:'.length);
  const raw = readFileSync(fixturePath, 'utf8');
  const rawLines = raw.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  let idx = 0;
  const emitNext = () => {
    if (idx >= rawLines.length) {
      process.exit(0);
      return;
    }
    process.stdout.write(rawLines[idx] + '\n');
    idx++;
    setTimeout(emitNext, 2);
  };
  emitNext();
} else {
  process.stderr.write(`unknown mock-cli mode: ${mode}\n`);
  process.exit(2);
}
