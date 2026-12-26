import { createHash, randomBytes, randomUUID } from 'node:crypto';

const NONCE_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

export function newId(): string {
  return randomUUID();
}

export function newNonce(): string {
  const bytes = randomBytes(8);
  let out = '';
  for (const byte of bytes) {
    out += NONCE_ALPHABET.charAt(byte % NONCE_ALPHABET.length);
  }
  return out;
}

export function newSecretId(): string {
  return 'side-ask-' + randomBytes(8).toString('hex');
}

export function hashText(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}
