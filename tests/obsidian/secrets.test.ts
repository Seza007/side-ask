import type { App } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import { newSecretId } from '../../src/core/ids';
import { SecretStore } from '../../src/obsidian/secrets';

const UNAVAILABLE = 'Your system keychain is unavailable, so the key was not saved.';

function setup(options: { deleteSecret?: boolean } = {}) {
  const values = new Map<string, string>();
  const storage = {
    getSecret: vi.fn((id: string): string | null => values.get(id) ?? null),
    setSecret: vi.fn((id: string, secret: string): void => void values.set(id, secret)),
    listSecrets: () => [...values.keys()],
    ...(options.deleteSecret && {
      // Uses `this`, so that a detached call fails the test.
      deleteSecret: vi.fn(function (this: { listSecrets(): string[] }, id: string): void {
        if (this.listSecrets().includes(id)) values.delete(id);
      }),
    }),
  };
  return { values, storage, store: new SecretStore({ secretStorage: storage } as unknown as App) };
}

describe('SecretStore', () => {
  it('round-trips a value under a generated ID', () => {
    const { store } = setup();
    const id = newSecretId();
    expect(store.set(id, 'hunter2')).toEqual({ ok: true });
    expect(store.get(id)).toBe('hunter2');
  });

  it('rejects invalid IDs without touching the storage', () => {
    const { store, storage } = setup();
    for (const id of ['', 'Side-Ask', 'a_b', 'a b', 'a.b', 'é', 'abc\n', 'a'.repeat(65)]) {
      const result = store.set(id, 'hunter2');
      expect(result.ok, JSON.stringify(id)).toBe(false);
      expect(JSON.stringify(result)).not.toContain('hunter2');
    }
    expect(storage.setSecret).not.toHaveBeenCalled();
    expect(store.set('a'.repeat(64), 'x')).toEqual({ ok: true });
  });

  it('reads missing and empty values as null', () => {
    const { store, values } = setup();
    expect(store.get('missing')).toBeNull();
    values.set('blank', '');
    expect(store.get('blank')).toBeNull();
  });

  it('reads null when the storage throws', () => {
    const { store, storage } = setup();
    storage.getSecret.mockImplementation(() => { throw new Error('locked'); });
    expect(store.get('a')).toBeNull();
  });

  it('reports a throwing setSecret instead of saving elsewhere', () => {
    const { store, storage, values } = setup();
    storage.setSecret.mockImplementation(() => { throw new Error('Secure storage is not available.'); });
    expect(store.set('a', 'hunter2')).toEqual({ ok: false, message: UNAVAILABLE });
    expect(values.size).toBe(0);
  });

  it('works without any secret storage', () => {
    const store = new SecretStore({} as App);
    expect(store.get('a')).toBeNull();
    expect(store.set('a', 'x')).toEqual({ ok: false, message: UNAVAILABLE });
    expect(() => store.remove('a')).not.toThrow();
  });

  it('prefers deleteSecret when removing', () => {
    const { store, storage, values } = setup({ deleteSecret: true });
    values.set('a', 'x');
    store.remove('a');
    expect(storage.deleteSecret).toHaveBeenCalledExactlyOnceWith('a');
    expect(storage.setSecret).not.toHaveBeenCalled();
    expect(values.has('a')).toBe(false);
  });

  it('blanks the value when deleteSecret is missing', () => {
    const { store, storage, values } = setup();
    values.set('a', 'x');
    store.remove('a');
    expect(storage.setSecret).toHaveBeenCalledExactlyOnceWith('a', '');
    expect(store.get('a')).toBeNull();
  });

  it('blanks the value when deleteSecret throws', () => {
    const { store, storage, values } = setup({ deleteSecret: true });
    values.set('a', 'x');
    storage.deleteSecret!.mockImplementation(() => { throw new Error('nope'); });
    store.remove('a');
    expect(storage.setSecret).toHaveBeenCalledExactlyOnceWith('a', '');
    expect(store.get('a')).toBeNull();
  });

  it('never throws from remove', () => {
    const { store, storage } = setup();
    storage.setSecret.mockImplementation(() => { throw new Error('Secure storage is not available.'); });
    expect(() => store.remove('a')).not.toThrow();
  });
});
