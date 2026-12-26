import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fromDocMarkdown } from './docs';
import { PAGE } from './page';

/** What is needed to save a copy of an artifact as a file. Nothing here knows Obsidian. */

export type CopyFormat = 'html' | 'md' | 'pdf' | 'pptx' | 'docx';
export interface CopyChoice { format: CopyFormat; label: string }

/** The first one is what is saved without being asked for: the one that Obsidian or a browser opens by itself. */
export const COPY_FORMATS: Record<'slides' | 'docs' | 'page', CopyChoice[]> = {
  slides: [{ format: 'pdf', label: 'PDF' }, { format: 'pptx', label: 'PowerPoint' }, { format: 'html', label: 'Web page' }],
  docs: [{ format: 'md', label: 'Obsidian note' }, { format: 'pdf', label: 'PDF' }, { format: 'docx', label: 'Word' }, { format: 'html', label: 'Web page' }],
  page: [{ format: 'html', label: 'Web page' }],
};

const TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif',
  mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm', woff2: 'font/woff2', woff: 'font/woff', json: 'application/json',
};

/** The page as one file that works by itself: its own styles, scripts and pictures are put into it. `root` is the folder of the artifact. */
export async function pageCopy(root: string): Promise<string> {
  const read = (file: string): Promise<Buffer | null> => {
    const at = path.resolve(root, decode(file));
    return at.startsWith(root + path.sep) ? readFile(at).catch(() => null) : Promise.resolve(null);
  };
  const html = await readFile(path.join(root, PAGE), 'utf8');
  // Scripts first, because what looks like a tag in them is none.
  const parts = await Promise.all(html.split(/(<script\b[^>]*>[\s\S]*?<\/script\s*>)/i).map(async (part, n) => {
    if (n % 2 === 1) {
      const src = own(attribute(/^<script\b[^>]*>/i.exec(part)![0], 'src'));
      const code = src && await read(src);
      return code ? part.replace(/\ssrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, '').replace(/>[\s\S]*$/, () => `>\n${code.toString('utf8').replace(/<\/script/gi, '<\\/script')}\n</script>`) : part;
    }
    const styled = await replaceAsync(part, /<link\b[^>]*>/gi, async (tag) => {
      const href = own(attribute(tag, 'href'));
      const css = href && /\brel\s*=\s*["']?stylesheet/i.test(tag) ? await read(href) : null;
      return css ? `<style>\n${css.toString('utf8')}\n</style>` : tag;
    });
    return replaceAsync(styled, /(<(?:img|audio|video|source|link)\b[^>]*?\s(?:src|poster|href)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi, async (all, before, a, b, c) => {
      const file = own(a ?? b ?? c);
      const data = file ? await read(file) : null;
      const type = file && TYPES[path.extname(decode(file)).slice(1).toLowerCase()];
      return data && type ? `${before}"data:${type};base64,${data.toString('base64')}"` : all;
    });
  }));
  return parts.join('');
}

/** A path inside the artifact, without what stands behind it. Null for every other address. */
function own(link: string | undefined): string | null {
  const file = link?.trim().replace(/[?#].*$/, '') ?? '';
  return !file || /^(?:[a-z][a-z\d+.-]*:|\/)/i.test(file) ? null : file;
}

function decode(file: string): string {
  try {
    return decodeURIComponent(file);
  } catch {
    return file;
  }
}

function attribute(tag: string, name: string): string | undefined {
  const [, a, b, c] = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag) ?? [];
  return a ?? b ?? c;
}

async function replaceAsync(text: string, pattern: RegExp, make: (all: string, ...groups: (string | undefined)[]) => Promise<string>): Promise<string> {
  const found = await Promise.all([...text.matchAll(pattern)].map(([all, ...groups]) => make(all, ...groups)));
  let n = 0;
  return text.replace(pattern, () => found[n++]!);
}

/** The text of a document as a note, and the pictures that it shows, by the name that `place` later puts into it. */
export function docCopy(tabs: readonly { name: string; markdown: string }[]): { markdown: string; pictures: string[] } {
  const texts = tabs.map(({ name, markdown }) => {
    const text = fromDocMarkdown(markdown).trim();
    return tabs.length > 1 ? `# ${name}\n\n${text}` : text;
  });
  const markdown = `${texts.filter(Boolean).join('\n\n')}\n`;
  return { markdown, pictures: [...new Set([...markdown.matchAll(PICTURE)].map(([, , id]) => id!))] };
}

const PICTURE = /!\[([^\]\n]*)\]\(\/?_?blob\/([0-9a-f]{32})[^)\n]*\)/g;

/** Puts links to files of the vault where the pictures are. A picture without a file leaves its words. */
export function placePictures(markdown: string, linkOf: (id: string, words: string) => string | null): string {
  return markdown.replace(PICTURE, (_, words: string, id: string) => linkOf(id, words) ?? words);
}
