import type { App } from 'obsidian';

const UNAVAILABLE = 'Your system keychain is unavailable, so the key was not saved.';

/** `deleteSecret` exists at runtime but is missing from obsidian.d.ts. */
interface Storage {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
  deleteSecret?(id: string): unknown;
}

/** Keeps secrets in Obsidian's keychain-backed storage. There is no plain-text fallback. */
export class SecretStore {
  private readonly app: App;

  constructor(app: App) {
    this.app = app;
  }

  /** `''` counts as unset, because `remove` may have to write it. */
  get(id: string): string | null {
    try {
      return this.storage()?.getSecret(id) || null;
    } catch {
      return null;
    }
  }

  set(id: string, value: string): { ok: true } | { ok: false; message: string } {
    if (!/^[a-z0-9-]+$/.test(id) || id.length > 64) {
      return { ok: false, message: 'The secret ID is not valid, so the key was not saved.' };
    }
    const storage = this.storage();
    if (!storage) return { ok: false, message: UNAVAILABLE };
    try {
      storage.setSecret(id, value);
      return { ok: true };
    } catch {
      return { ok: false, message: UNAVAILABLE };
    }
  }

  remove(id: string): void {
    const storage = this.storage();
    if (!storage) return;
    try {
      if (storage.deleteSecret) {
        storage.deleteSecret(id);
        return;
      }
    } catch {
      // Fall through and blank the value instead.
    }
    try {
      storage.setSecret(id, '');
    } catch {
      // Without a keychain there is nothing left to clear.
    }
  }

  private storage(): Storage | undefined {
    return this.app.secretStorage as Storage | undefined;
  }
}
