import { describe, expect, it } from 'vitest';
import { hashText, newId, newNonce, newSecretId } from '../../src/core/ids';

describe('newId', () => {
  it('returns a v4 UUID', () => {
    expect(newId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('returns unique values across many calls', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newId()));
    expect(ids.size).toBe(1000);
  });
});

describe('newNonce', () => {
  it('returns 8 lowercase alphanumeric characters', () => {
    for (let i = 0; i < 200; i++) {
      expect(newNonce()).toMatch(/^[a-z0-9]{8}$/);
    }
  });

  it('produces both letters and digits across many draws', () => {
    const values = Array.from({ length: 1000 }, () => newNonce());
    expect(values.some((v) => /[a-z]/.test(v))).toBe(true);
    expect(values.some((v) => /[0-9]/.test(v))).toBe(true);
  });

  it('returns unique values across many calls', () => {
    const values = new Set(Array.from({ length: 1000 }, () => newNonce()));
    expect(values.size).toBe(1000);
  });
});

describe('newSecretId', () => {
  it('returns side-ask- plus 16 lowercase hex characters', () => {
    const id = newSecretId();
    expect(id).toMatch(/^side-ask-[0-9a-f]{16}$/);
    expect(id).toHaveLength(25);
    expect(id).toMatch(/^[a-z0-9-]+$/);
  });

  it('returns unique values across many calls', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newSecretId()));
    expect(ids.size).toBe(1000);
  });
});

describe('hashText', () => {
  it('returns the SHA-256 hex digest', () => {
    expect(hashText('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(hashText('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(hashText('The quick brown fox jumps over the lazy dog')).toBe(
      'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592',
    );
  });

  it('hashes UTF-8 text', () => {
    expect(hashText('é')).toBe('4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c');
    expect(hashText('π')).toBe('2617fcb92baa83a96341de050f07a3186657090881eae6b833f66a035600f35a');
    expect(hashText('😀')).toBe('f0443a342c5ef54783a111b51ba56c938e474c32324d90c3a60c9c8e3a37e2d9');
  });

  it('returns 64 lowercase hex characters', () => {
    expect(hashText('anything')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic and sensitive to input', () => {
    expect(hashText('same')).toBe(hashText('same'));
    expect(hashText('same')).not.toBe(hashText('Same'));
    expect(hashText('a')).not.toBe(hashText('a '));
  });
});
