import { htmlToMarkdown } from 'obsidian';
import { decodeText } from '../core/attachments';
import { readPdf } from '../ui/attach';
import { FetchError, fetchPage } from './fetch';
import type { FetchOptions, Page } from './fetch';

/** What a page says, as Markdown without links and pictures. */
export interface PageText {
  url: string; title: string; text: string;
  landed?: string;                      // where the link has led to, if that is another address
  isFileName?: boolean;                 // the title is only the name of a file
}

const MIN_TEXT = 200;
const NOISE = 'script, style, noscript, template, iframe, object, embed, svg, canvas, form, button, input, select, textarea, video, audio, img, picture, link, meta, '
  + 'nav, footer, aside, dialog, [hidden], [aria-hidden="true"]:not(.katex-html):not(.katex *), [role="navigation"], [role="banner"], [role="contentinfo"], [role="complementary"], '
  + '.mw-editsection, .navbox, .reflist, .reference, .sidebar, .toc, #toc, .headerlink, .cookie, .cookie-banner';

export async function readPage(link: string, o: FetchOptions): Promise<PageText> {
  const [page, title] = await Promise.all([fetchPage(withText(link), o), titleOfPaper(link, o)]);
  const { url, mime, bytes } = page;
  const from = { url: link, ...(url !== withText(link) && { landed: url }) };
  const name = decodeURIComponentSafe(new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '') || new URL(url).hostname;
  if (mime === 'application/pdf' || String.fromCharCode(...bytes.subarray(0, 5)) === '%PDF-') {
    const text = await readPdf(name, bytes);
    if (!text) throw new FetchError(`“${name}” has no text, only pictures of pages.`);
    return { ...from, title: title ?? name, text, ...(!title && { isFileName: true }) };
  }
  if (mime === 'text/html' || mime === 'application/xhtml+xml' || (!mime && /^\s*<(?:!doctype|html)/i.test(decode(page).slice(0, 200)))) return { ...from, ...fromHtml(decode(page), name) };
  const text = /^(?:text\/|application\/(?:json|xml|x-tex|x-latex|javascript|yaml))|\+(?:json|xml)$/.test(mime) || !mime ? decodeText(bytes) : null;
  if (text === null) throw new FetchError(`“${name}” is not a page or a file with text.`);
  if (!text.trim()) throw new FetchError(`“${name}” is empty.`);
  return { ...from, title: name, text, isFileName: true };
}

/** The page of a paper at arXiv has only its summary. */
function withText(link: string): string {
  return link.replace(/^https?:\/\/(?:www\.)?arxiv\.org\/abs\//i, 'https://arxiv.org/pdf/');
}

/** The file of a paper at arXiv is called by its number, which tells the user nothing. */
async function titleOfPaper(link: string, o: FetchOptions): Promise<string | null> {
  const id = /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/([\w./-]+?)(?:\.pdf)?$/i.exec(link)?.[1];
  if (!id) return null;
  try {
    const doc = new DOMParser().parseFromString(decode(await fetchPage(`https://arxiv.org/abs/${id}`, o)), 'text/html');
    return doc.querySelector('meta[name="citation_title"]')?.getAttribute('content')?.replace(/\s+/g, ' ').trim().slice(0, 160) || null;
  } catch {
    return null;                         // the text is what matters
  }
}

function decode({ bytes, charset }: Page): string {
  const start = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
  const label = charset ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(start)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** The document that DOMParser makes is inert: no script runs in it, and nothing is loaded. */
export function fromHtml(html: string, name: string): { title: string; text: string } {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const title = (doc.querySelector('meta[property="og:title"]')?.getAttribute('content') || doc.title || doc.querySelector('h1')?.textContent || name).replace(/\s+/g, ' ').trim().slice(0, 160);

  // Formulas first, because what they look like is no use to a model. Markdown would escape them, so they wait outside.
  const formulas: string[] = [];
  for (const math of Array.from(doc.querySelectorAll('math'))) {
    if (!math.isConnected) continue;
    const tex = texOf(math).replace(/\s+/g, ' ').trim();
    if (!tex) continue;
    const isBlock = math.getAttribute('display') === 'block' || math.closest('.katex-display') !== null;
    const mark = isBlock ? '$$' : '$';
    formulas.push(`${mark}${tex.replace(/^\{\\displaystyle\s*([^]*)\}$/, '$1').trim()}${mark}`);
    (math.closest('.katex-display') ?? math.closest('.katex, .mwe-math-element, mjx-container') ?? math).replaceWith(` SAFORMULA${formulas.length - 1}END `);
  }
  // A picture of a formula often says in TeX what it shows.
  for (const picture of Array.from(doc.querySelectorAll('img[alt]'))) {
    const alt = picture.getAttribute('alt')!.trim().replace(/^\$+|\$+$/g, '');
    const isFormula = /\\[a-z]+|[_^]\{/i.test(alt) || /formula|equation|math|latex/i.test(`${picture.className} ${picture.parentElement?.className ?? ''}`);
    if (!alt || !isFormula) continue;
    formulas.push(`$${alt}$`);
    picture.replaceWith(` SAFORMULA${formulas.length - 1}END `);
  }
  for (const el of Array.from(doc.querySelectorAll('.sfrac'))) {
    const [over, under] = ['.num', '.den'].map((part) => el.querySelector(part)?.textContent?.trim());
    if (over && under) el.replaceWith(`${over}/${under}`);
  }
  for (const el of Array.from(doc.querySelectorAll(NOISE))) el.remove();
  // Markdown has no way to write these, and "x2" is something else than "x²".
  for (const el of Array.from(doc.querySelectorAll('sup, sub'))) {
    const text = el.textContent?.trim() ?? '';
    if (text) el.replaceWith(`${el.localName === 'sup' ? '^' : '_'}${/^[\p{L}\p{N}]$/u.test(text) ? text : `(${text})`}`);
  }
  for (const link of Array.from(doc.querySelectorAll('a'))) link.replaceWith(...Array.from(link.childNodes));

  const all = doc.body?.textContent?.trim().length ?? 0;
  // The part with the content, unless the page uses these names for something small.
  const main = doc.querySelector('#mw-content-text') ?? Array.from(doc.querySelectorAll('main, [role="main"], article, #content, .markdown-body'))
    .sort((a, b) => (b.textContent?.length ?? 0) - (a.textContent?.length ?? 0))[0];
  const root = main && (main.textContent?.trim().length ?? 0) > all * 0.4 ? main : doc.body;
  const text = (root ? htmlToMarkdown(root as HTMLElement) : '')
    .replace(/SAFORMULA(\d+)END/g, (_, n: string) => formulas[Number(n)] ?? '')
    .replace(/[\u200b\u2060\u00ad]/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (text.length < MIN_TEXT) throw new FetchError(`“${title}” shows almost no text without a login or its scripts. Save it as a PDF and add the file instead.`);
  return { title, text };
}

/** The formula as its author wrote it, or else as MathML tells it. */
function texOf(math: Element): string {
  const written = math.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? math.getAttribute('alttext');
  if (written) return written;
  try {
    const { body } = JSON.parse(math.getAttribute('data-mw') ?? '{}') as { body?: { extsrc?: unknown } };      // Wikipedia
    if (typeof body?.extsrc === 'string') return body.extsrc;
  } catch {
    // The elements tell it too.
  }
  return fromMathMl(math);
}

function fromMathMl(el: Element): string {
  const parts = Array.from(el.children).filter(({ localName }) => !localName.startsWith('annotation')).map(fromMathMl);
  const [a = '', b = '', c = ''] = parts;
  switch (el.localName) {
    case 'mfrac': return `\\frac{${a}}{${b}}`;
    case 'msqrt': return `\\sqrt{${parts.join('')}}`;
    case 'mroot': return `\\sqrt[${b}]{${a}}`;
    case 'msup': case 'mover': return `{${a}}^{${b}}`;
    case 'msub': case 'munder': return `{${a}}_{${b}}`;
    case 'msubsup': case 'munderover': return `{${a}}_{${b}}^{${c}}`;
    case 'mtr': return `${parts.join(' & ')} \\\\ `;
    case 'mtable': return `\\begin{matrix}${parts.join('')}\\end{matrix}`;
    default: return parts.length > 0 ? parts.join('') : (el.textContent ?? '').trim();
  }
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
