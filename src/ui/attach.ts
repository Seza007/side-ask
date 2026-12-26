import { loadPdfJs, Modal } from 'obsidian';
import type { App } from 'obsidian';
import { MAX_FILE_CHARS } from '../contracts';
import type * as C from '../contracts';
import { capFile, decodeText, isModelImage, pasteMeansFiles } from '../core/attachments';

const MAX_BYTES = 200 * 1024 * 1024;
const MAX_SIDE = 2000;                  // models scale larger pictures down themselves
const MAX_IMAGE_BYTES = 3.5 * 1024 * 1024;
const JPEG_QUALITY = 0.9;

/** `cut` says that only the start of its text is kept. */
export interface ReadFile { file: Omit<C.AttachmentRef, 'id'>; bytes: Uint8Array; cut: boolean }

/** Its message is for the user. */
export class AttachError extends Error {}

/** The files of a paste or a drop. Must be called during the event: the data is gone afterwards. */
export function filesOf(data: DataTransfer | null, isPaste: boolean): File[] {
  const files = [...data?.files ?? []];
  if (!isPaste) return files;
  return pasteMeansFiles(files.map(({ name }) => name), data?.getData('text/plain') ?? '') ? files : [];
}

/** Turns a file into what models can read. Rejects with an AttachError if there is no way to. */
export async function readFile(source: File): Promise<ReadFile> {
  const { size, type } = source;
  // The clipboard calls every picture "image.png".
  const name = type.startsWith('image/') && /^(?:image\.\w+)?$/.test(source.name) ? 'Pasted picture' : source.name || 'Pasted file';
  if (size > MAX_BYTES) throw new AttachError(`“${name}” is larger than ${MAX_BYTES / 1024 / 1024} MB`);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await source.arrayBuffer());
  } catch (e) {
    console.error('Side-Ask: could not read a file', e);
    throw new AttachError(`“${name}” could not be read. A folder cannot be attached.`);
  }

  if (type.startsWith('image/') && type !== 'image/svg+xml') return readImage(source, name, bytes);
  const isPdf = type === 'application/pdf' || String.fromCharCode(...bytes.subarray(0, 5)) === '%PDF-';
  const content = isPdf ? await readPdf(name, bytes) : decodeText(bytes);
  if (content === null) throw new AttachError(`“${name}” has no text that Side-Ask can read. Pictures, PDFs and text files work.`);
  if (!content.trim()) throw new AttachError(isPdf ? `“${name}” has no text, only pictures of pages. Paste a screenshot of the page instead.` : `“${name}” is empty`);
  const { text, cut } = capFile(content);
  return { file: { name, mime: 'text/plain', kind: 'text' }, bytes: new TextEncoder().encode(text), cut };
}

async function readImage(source: File, name: string, bytes: Uint8Array): Promise<ReadFile> {
  const { type } = source;
  let picture: ImageBitmap;
  try {
    picture = await createImageBitmap(source);
  } catch {
    throw new AttachError(`“${name}” is not a picture that Side-Ask can read`);
  }
  try {
    const { width, height } = picture;
    const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
    // Photos are always written again: that turns them upright, and drops the place where they were taken.
    if (scale === 1 && bytes.length <= MAX_IMAGE_BYTES && isModelImage(type) && type !== 'image/jpeg') {
      return { file: { name, mime: type, kind: 'image' }, bytes, cut: false };
    }
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
    const context = canvas.getContext('2d');
    if (!context) throw new AttachError(`“${name}” could not be made smaller`);
    const draw = async (mime: string): Promise<Blob> => {
      if (mime === 'image/jpeg') {
        context.fillStyle = '#fff';                                  // JPEG has no transparency
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      context.drawImage(picture, 0, 0, canvas.width, canvas.height);
      return canvas.convertToBlob({ type: mime, quality: JPEG_QUALITY });
    };
    let blob = await draw(type === 'image/jpeg' ? 'image/jpeg' : 'image/png');
    if (blob.size > MAX_IMAGE_BYTES) blob = await draw('image/jpeg');
    return { file: { name, mime: blob.type, kind: 'image' }, bytes: new Uint8Array(await blob.arrayBuffer()), cut: false };
  } finally {
    picture.close();
  }
}

interface PdfText { str?: string; hasEOL?: boolean }

/** The text page by page. Empty if the pages are only pictures. */
export async function readPdf(name: string, bytes: Uint8Array): Promise<string> {
  const { getDocument } = await loadPdfJs();
  // pdf.js takes the memory of what it gets.
  const task = getDocument({ data: bytes.slice() });
  try {
    const pdf = await task.promise;
    const pages: string[] = [];
    let chars = 0;
    for (let n = 1; n <= pdf.numPages && chars <= MAX_FILE_CHARS; n++) {
      const { items } = await (await pdf.getPage(n)).getTextContent() as { items: PdfText[] };
      // eslint-disable-next-line no-control-regex
      const text = items.map(({ str = '', hasEOL }) => str + (hasEOL ? '\n' : '')).join('').replace(/[\u0000-\u0008\u000b-\u001f]/g, ' ').trim();
      chars += text.length;
      pages.push(`[Page ${n}]\n${text}\n`);
    }
    return chars > 0 ? pages.join('\n') : '';
  } catch (e) {
    console.error('Side-Ask: could not read a PDF', e);
    const isLocked = e instanceof Error && e.name === 'PasswordException';
    throw new AttachError(isLocked ? `“${name}” is locked with a password` : `“${name}” is damaged or not a PDF`);
  } finally {
    void task.destroy();
  }
}

/** Shows a picture as large as the window allows. */
export class PictureModal extends Modal {
  constructor(app: App, private readonly url: string, private readonly name: string) {
    super(app);
  }

  override onOpen(): void {
    this.modalEl.addClass('side-ask-picture');
    this.setTitle(this.name);
    this.contentEl.createEl('img', { attr: { src: this.url, alt: this.name } });
  }
}
