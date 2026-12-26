import { MAX_FILE_CHARS } from '../contracts';
import type * as C from '../contracts';

/** What models accept. Any other picture is turned into one of these when it is added. */
const EXTENSIONS: Readonly<Record<string, string>> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'text/plain': 'txt' };
const ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export const isModelImage = (mime: string): boolean => mime.startsWith('image/') && mime in EXTENSIONS;

/** The name on disk. The name the user knows is not used, because it can be anything. */
export function storedName({ id, mime }: Pick<C.AttachmentRef, 'id' | 'mime'>): string {
  const extension = Object.hasOwn(EXTENSIONS, mime) ? EXTENSIONS[mime] : undefined;
  if (!ID_RE.test(id) || !extension) throw new Error('Not an attachment');
  return `${id}.${extension}`;
}

export function isAttachmentLike(a: unknown): a is C.AttachmentRef {
  if (typeof a !== 'object' || a === null) return false;
  const { id, name, mime, kind } = a as Record<string, unknown>;
  return typeof id === 'string' && ID_RE.test(id) && typeof name === 'string' && typeof mime === 'string'
    && (kind === 'image' ? isModelImage(mime) : kind === 'text' && mime === 'text/plain');
}

/** The text of a file, or null if it is not text. */
export function decodeText(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    // eslint-disable-next-line no-control-regex
    return /[\u0000-\u0008\u000e-\u001a]/.test(text) ? null : text.replace(/\r\n?/g, '\n');
  } catch {
    return null;
  }
}

/** Cuts at a line break, and says so where the model reads it. */
export function capFile(text: string): { text: string; cut: boolean } {
  if (text.length <= MAX_FILE_CHARS) return { text, cut: false };
  const cut = text.slice(0, MAX_FILE_CHARS);
  return { text: `${cut.slice(0, cut.lastIndexOf('\n') + 1 || undefined).trimEnd()}\n[The rest of this file was left out.]`, cut: true };
}

/**
 * True if a paste is about its files. Office programs put a picture of the copied text next to the text,
 * and then the text is what the user wants. File managers put the paths of the files there.
 */
export function pasteMeansFiles(names: readonly string[], text: string): boolean {
  if (names.length === 0) return false;
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    .every((line) => /^(?:file:\/\/|\/|[A-Za-z]:\\)/.test(line) || names.includes(line));
}

/** "this picture", "these pictures", "this file", "these files" */
export function thisOrThese(attachments: readonly Pick<C.AttachmentRef, 'kind'>[]): string {
  const noun = attachments.every(({ kind }) => kind === 'image') ? 'picture' : 'file';
  return attachments.length > 1 ? `these ${noun}s` : `this ${noun}`;
}
