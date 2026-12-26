import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { createLineSplitter, createSseDecoder } from '../../src/core/lines';

function collect(splitter: ReturnType<typeof createLineSplitter>, chunks: Buffer[]): string[] {
  const lines: string[] = [];
  for (const chunk of chunks) lines.push(...splitter.push(chunk));
  lines.push(...splitter.flush());
  return lines;
}

describe('createLineSplitter', () => {
  it('splits LF lines across chunks', () => {
    const splitter = createLineSplitter();
    const lines: string[] = [];
    lines.push(...splitter.push(Buffer.from('one\ntw')));
    lines.push(...splitter.push(Buffer.from('o\nthree')));
    lines.push(...splitter.flush());
    expect(lines).toEqual(['one', 'two', 'three']);
  });

  it('handles CRLF, including a CRLF split across chunks', () => {
    const splitter = createLineSplitter();
    const lines: string[] = [];
    lines.push(...splitter.push(Buffer.from('alpha\r')));
    lines.push(...splitter.push(Buffer.from('\nbeta\r\ngamma')));
    lines.push(...splitter.flush());
    expect(lines).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('returns nothing on flush for a completed line', () => {
    const splitter = createLineSplitter();
    expect(splitter.push(Buffer.from('done\n'))).toEqual(['done']);
    expect(splitter.flush()).toEqual([]);
  });

  it('keeps a missing final newline until flush', () => {
    const splitter = createLineSplitter();
    expect(splitter.push(Buffer.from('no newline'))).toEqual([]);
    expect(splitter.push(Buffer.from(' yet'))).toEqual([]);
    expect(splitter.flush()).toEqual(['no newline yet']);
    expect(splitter.flush()).toEqual([]);
  });

  it('can be reused after flush', () => {
    const splitter = createLineSplitter();
    expect(splitter.push(Buffer.from('a\nb'))).toEqual(['a']);
    expect(splitter.flush()).toEqual(['b']);
    expect(splitter.push(Buffer.from('c\nd\n'))).toEqual(['c', 'd']);
    expect(splitter.flush()).toEqual([]);
  });

  it('preserves empty lines', () => {
    expect(collect(createLineSplitter(), [Buffer.from('a\n\nb\n\n')])).toEqual(['a', '', 'b', '']);
  });

  it('handles multibyte UTF-8 characters split at every byte boundary', () => {
    const text = 'héllo 😀 wörld\n第二行 café\nlast';
    const bytes = Buffer.from(text, 'utf8');
    const chunks: Buffer[] = [];
    for (let i = 0; i < bytes.length; i++) chunks.push(bytes.subarray(i, i + 1));
    expect(collect(createLineSplitter(), chunks)).toEqual([
      'héllo 😀 wörld',
      '第二行 café',
      'last',
    ]);
  });

  it('handles a multibyte character split right before a newline', () => {
    const bytes = Buffer.from('é\né', 'utf8');
    const chunks = [bytes.subarray(0, 1), bytes.subarray(1, 2), bytes.subarray(2, 3), bytes.subarray(3)];
    expect(collect(createLineSplitter(), chunks)).toEqual(['é', 'é']);
  });

  it('handles a 1 MB line without losing bytes', () => {
    const big = 'x'.repeat(1024 * 1024);
    const splitter = createLineSplitter();
    const lines: string[] = [];
    const payload = Buffer.from(`${big}\nnext\n`, 'utf8');
    const half = Math.floor(payload.length / 2);
    lines.push(...splitter.push(payload.subarray(0, half)));
    lines.push(...splitter.push(payload.subarray(half)));
    lines.push(...splitter.flush());
    expect(lines).toEqual([big, 'next']);
    expect(lines[0]).toHaveLength(1024 * 1024);
  });

  it('enforces maxLineBytes on a runaway line and recovers on the next line', () => {
    const splitter = createLineSplitter(8);
    const lines: string[] = [];
    lines.push(...splitter.push(Buffer.from('abcdefghijkl')));
    lines.push(...splitter.push(Buffer.from('mnop\nok\n')));
    lines.push(...splitter.flush());
    expect(lines).toEqual(['abcdefgh', 'ok']);
  });

  it('bounds memory for a runaway line split across many chunks', () => {
    const splitter = createLineSplitter(16);
    const out: string[] = [];
    for (let i = 0; i < 100; i++) out.push(...splitter.push(Buffer.from('abcdefghijklmnop')));
    out.push(...splitter.flush());
    expect(out).toEqual(['abcdefghijklmnop']);
  });

  it('ignores empty chunks', () => {
    const splitter = createLineSplitter();
    expect(splitter.push(Buffer.alloc(0))).toEqual([]);
    expect(splitter.flush()).toEqual([]);
  });
});

describe('createSseDecoder', () => {
  it('parses a basic event with a blank-line dispatch', () => {
    const decoder = createSseDecoder();
    expect(decoder.push(Buffer.from('event: token\ndata: hello\n\n'))).toEqual([
      { event: 'token', data: 'hello' },
    ]);
    expect(decoder.flush()).toEqual([]);
  });

  it('joins multiline data with newlines', () => {
    const decoder = createSseDecoder();
    expect(decoder.push(Buffer.from('data: first\ndata: second\ndata: third\n\n'))).toEqual([
      { data: 'first\nsecond\nthird' },
    ]);
  });

  it('ignores comments and unknown fields', () => {
    const decoder = createSseDecoder();
    expect(
      decoder.push(Buffer.from(': ping\nid: 7\nretry: 1000\nevent: update\ndata: ok\n\n')),
    ).toEqual([{ event: 'update', data: 'ok' }]);
  });

  it('handles CRLF line endings', () => {
    const decoder = createSseDecoder();
    expect(decoder.push(Buffer.from('event: done\r\ndata: yes\r\n\r\n'))).toEqual([
      { event: 'done', data: 'yes' },
    ]);
  });

  it('handles fields and data split across arbitrary chunks', () => {
    const payload = Buffer.from(
      'event: message\ndata: hello 世界\ndata: line two\n\ndata: last\n\n',
      'utf8',
    );
    const decoder = createSseDecoder();
    const events = [];
    for (let i = 0; i < payload.length; i++) {
      events.push(...decoder.push(payload.subarray(i, i + 1)));
    }
    events.push(...decoder.flush());
    expect(events).toEqual([
      { event: 'message', data: 'hello 世界\nline two' },
      { data: 'last' },
    ]);
  });

  it('handles one leading space after the colon only', () => {
    const decoder = createSseDecoder();
    expect(decoder.push(Buffer.from('data:  padded\ndata:nopad\n\n'))).toEqual([
      { data: ' padded\nnopad' },
    ]);
  });

  it('dispatches an empty data field', () => {
    const decoder = createSseDecoder();
    expect(decoder.push(Buffer.from('data:\n\n'))).toEqual([{ data: '' }]);
  });

  it('flush emits a trailing event without a blank line', () => {
    const decoder = createSseDecoder();
    expect(decoder.push(Buffer.from('event: end\ndata: tail'))).toEqual([]);
    expect(decoder.flush()).toEqual([{ event: 'end', data: 'tail' }]);
    expect(decoder.flush()).toEqual([]);
  });

  it('flush handles a trailing data line without a newline', () => {
    const decoder = createSseDecoder();
    expect(decoder.push(Buffer.from('data: one\n'))).toEqual([]);
    expect(decoder.flush()).toEqual([{ data: 'one' }]);
  });

  it('a blank line resets the event type', () => {
    const decoder = createSseDecoder();
    expect(decoder.push(Buffer.from('event: stale\n\ndata: fresh\n\n'))).toEqual([
      { data: 'fresh' },
    ]);
  });
});
