import { describe, expect, it } from 'vitest';
import { MAX_FILE_CHARS } from '../../src/contracts';
import { capFile, decodeText, isAttachmentLike, pasteMeansFiles, storedName, thisOrThese } from '../../src/core/attachments';

const id = '01234567-89ab-4cde-8f01-23456789abcd';
const picture = { id, name: 'circuit.png', mime: 'image/png', kind: 'image' };

describe('storedName', () => {
  it('uses the id and the kind of picture, never the name', () => {
    expect(storedName({ id, mime: 'image/jpeg' })).toBe(`${id}.jpg`);
    expect(storedName({ id, mime: 'text/plain' })).toBe(`${id}.txt`);
  });

  it.each([['../../../data', 'image/png'], [`${id}/..`, 'image/png'], ['', 'image/png'], [id, 'image/svg+xml'], [id, 'constructor']])('refuses %s as %s', (bad, mime) => {
    expect(() => storedName({ id: bad, mime })).toThrow();
  });
});

describe('isAttachmentLike', () => {
  it('takes what the plugin writes', () => {
    expect(isAttachmentLike(picture)).toBe(true);
    expect(isAttachmentLike({ id, name: 'a.py', mime: 'text/plain', kind: 'text' })).toBe(true);
  });

  it.each([null, 'x', {}, { ...picture, id: '../x' }, { ...picture, mime: 'text/html' }, { ...picture, kind: 'text' }, { ...picture, name: 3 }])('refuses %j', (bad) => {
    expect(isAttachmentLike(bad)).toBe(false);
  });
});

describe('decodeText', () => {
  const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

  it('reads UTF-8 and makes line breaks the same', () => {
    expect(decodeText(encode('ωₙ = 2π/N\r\nx\ry\tz'))).toBe('ωₙ = 2π/N\nx\ny\tz');
  });

  it('is null for what is not text', () => {
    expect(decodeText(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    expect(decodeText(encode('PK\u0003\u0004\u0000'))).toBeNull();
  });
});

describe('capFile', () => {
  it('leaves a short file alone', () => {
    expect(capFile('a\nb')).toEqual({ text: 'a\nb', cut: false });
  });

  it('cuts at a line break and says so', () => {
    const { text, cut } = capFile('0123456789\n'.repeat(MAX_FILE_CHARS / 10));
    expect(cut).toBe(true);
    expect(text).toMatch(/\n0123456789\n\[The rest of this file was left out\.\]$/);
    expect(text.length).toBeLessThan(MAX_FILE_CHARS + 60);
  });

  it('cuts one endless line too', () => {
    expect(capFile('x'.repeat(MAX_FILE_CHARS + 5)).text.startsWith('x'.repeat(MAX_FILE_CHARS))).toBe(true);
  });
});

describe('pasteMeansFiles', () => {
  it('is about the picture when there is no text', () => {
    expect(pasteMeansFiles(['image.png'], '')).toBe(true);
  });

  it('is about the text when an office program adds a picture of it', () => {
    expect(pasteMeansFiles(['image.png'], 'Mean\t4.2')).toBe(false);
  });

  it('is about the files when the text is only their paths or names', () => {
    expect(pasteMeansFiles(['a.pdf', 'b.py'], 'file:///home/me/a.pdf\r\nfile:///home/me/b.py')).toBe(true);
    expect(pasteMeansFiles(['a.pdf'], '/home/me/a.pdf')).toBe(true);
    expect(pasteMeansFiles(['a.pdf'], 'a.pdf')).toBe(true);
  });

  it('is never about files that are not there', () => {
    expect(pasteMeansFiles([], '/home/me/a.pdf')).toBe(false);
  });
});

it('names attachments', () => {
  expect(thisOrThese([{ kind: 'image' }])).toBe('this picture');
  expect(thisOrThese([{ kind: 'image' }, { kind: 'text' }])).toBe('these files');
});
