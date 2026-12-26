import { FileSystemAdapter } from 'obsidian';
import type { App, TFile } from 'obsidian';
import type { Picture } from '../artifacts/maker';
import type * as C from '../contracts';
import { pickPassages } from '../core/passages';

const PICTURE = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif']);
const MAX_PICTURES = 16;
const MAX_PICTURE_BYTES = 20_000_000;
const MAX_TOKENS = 70_000;

/** A note as the material for slides, a document or a page. Its pictures get numbers, by which a model can place them. */
export function noteMaterial(app: App, doc: C.DocSnapshot, request: string): { material: string; pictures: Picture[] } {
  const { adapter } = app.vault;
  const pictures: Picture[] = [];
  const numbers = new Map<TFile, number>();
  const number = (link: string): number | null => {
    const path = decode(link.split(/[|#]/)[0]!.trim());
    const file = app.metadataCache.getFirstLinkpathDest(path, doc.path);
    if (!file || !PICTURE.has(file.extension.toLowerCase()) || file.stat.size > MAX_PICTURE_BYTES || !(adapter instanceof FileSystemAdapter)) return null;
    const known = numbers.get(file);
    if (known !== undefined) return known;
    if (pictures.length >= MAX_PICTURES) return null;
    pictures.push({ number: pictures.length + 1, name: file.name, file: adapter.getFullPath(file.path) });
    numbers.set(file, pictures.length);
    return pictures.length;
  };
  const text = doc.text
    .replace(/!\[\[([^\]\n]+)\]\]/g, (all, link: string) => { const n = number(link); return n === null ? all : `[picture:${n} – ${pictures[n - 1]!.name}]`; })
    .replace(/!\[([^\]\n]*)\]\(<?([^)>\n]+?)>?\)/g, (all, alt: string, link: string) => {
      const n = /^[a-z]+:\/\//i.test(link) ? null : number(link);
      return n === null ? all : `[picture:${n} – ${alt || pictures[n - 1]!.name}]`;
    });
  return { material: textMaterial('Note', doc.title, text, request), pictures };
}

/** A text as material. Of one that is too long, the parts that fit the request, and a sample of the rest. */
export function textMaterial(what: string, name: string, text: string, request: string, room = MAX_TOKENS): string {
  const [picked] = pickPassages([{ id: 'text', name, text }], request, room);
  const { sent, of } = picked!.parts ?? {};
  return `${what}: ${name}${of ? ` (long, so ${sent} of ${of} parts are here, and "[… left out …]" stands for the others)` : ''}\n\n${picked!.text}`;
}

function decode(link: string): string {
  try {
    return decodeURIComponent(link);
  } catch {
    return link;
  }
}
