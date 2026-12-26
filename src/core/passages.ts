import { estimateTokens } from './context';
import { composeWithMap } from './fold';

/**
 * A long file does not fit into a request, or costs too much of the limit of the user. So the request gets
 * the parts of it that fit the question, in their order, and says where something was left out.
 */

export interface Source { id: string; name: string; text: string }
/** `parts` is missing if the whole text is there. */
export interface Picked extends Source { parts?: { sent: number; of: number } }

const CHUNK_CHARS = 1600;
/** A text that takes no more than this part of the room is never cut. */
const SMALL = 0.05;
const MARKER_TOKENS = 16;
const PAGE_RE = /^\[Page (\d+)\]$/;
const HEADING_RE = /^#{1,6}\s+(\S.*)$/;

/** Words that are in most questions and tell nothing about what is asked. */
const STOP = new Set(('a about after all also an and any are as at be been but by can could did do does each explain for from give had has have how i if in into is it its '
  + 'just know like make me more most my no not of on one only or our out please say show so some such tell than that the their them then there these they this those to use used using '
  + 'very was we were what when where which while who why will with would you your').split(' '));

interface Chunk { source: number; index: number; text: string; where: string; tokens: number; words: Map<string, number>; count: number }

/** Words without their most common endings, so that "filters" finds "filter". Scripts without spaces give pairs of characters. */
export function wordsOf(text: string): string[] {
  const words: string[] = [];
  // Keep combining marks attached so accented or Indic words stay a single token.
  for (const [run] of text.toLowerCase().normalize('NFKC').matchAll(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu)) {
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(run)) {
      const chars = [...run];
      if (chars.length === 1) words.push(run);
      for (let n = 1; n < chars.length; n++) words.push(chars[n - 1]! + chars[n]!);
    } else if (!STOP.has(run)) {
      words.push(run.length > 4 ? run.replace(/(?:ies|ing|ed|es|s|e|y)$/, '') : run.length > 3 ? run.replace(/s$/, '') : run);
    }
  }
  return words;
}

/** Splits at pages, headings and paragraphs. Nothing is lost: the parts together are the text. */
function chunksOf(text: string, source: number): Chunk[] {
  const chunks: Chunk[] = [];
  let lines: string[] = [];
  let size = 0;
  let page = '';
  let heading = '';
  let where = '';
  const close = (): void => {
    if (lines.length === 0) return;
    const body = lines.join('\n');
    lines = [];
    size = 0;
    if (!body.trim()) return;
    const words = new Map<string, number>();
    let count = 0;
    for (const word of wordsOf(`${where} ${body}`)) {
      words.set(word, (words.get(word) ?? 0) + 1);
      count++;
    }
    chunks.push({ source, index: chunks.length, text: body, where, tokens: estimateTokens(body) + 1, words, count });
  };
  for (const long of text.split('\n')) {
    // A line without an end, as in minified code, is cut anywhere.
    for (let at = 0; at === 0 || at < long.length; at += CHUNK_CHARS) {
      const line = long.length > CHUNK_CHARS ? long.slice(at, at + CHUNK_CHARS) : long;
      const isPage = PAGE_RE.exec(line);
      const isHeading = HEADING_RE.exec(line);
      const isFull = size + line.length > CHUNK_CHARS || (size > CHUNK_CHARS * 0.6 && !line.trim());
      if (isPage || (isHeading && size > CHUNK_CHARS * 0.25) || isFull) close();
      if (isPage) page = `page ${isPage[1]!}`;
      if (isHeading) heading = isHeading[1]!.trim().slice(0, 120);
      if (lines.length === 0) where = isPage || isHeading ? '' : [page, heading && `“${heading}”`].filter(Boolean).join(', ');
      lines.push(line);
      size += line.length + 1;
    }
  }
  close();
  return chunks;
}

/** How well each part fits the question (BM25). Rare words count more than those that are everywhere. */
function scores(chunks: Chunk[], question: string): number[] {
  const asked = new Set(wordsOf(question));
  const average = chunks.reduce((sum, { count }) => sum + count, 0) / chunks.length || 1;
  const weights = new Map([...asked].map((word) => {
    const having = chunks.filter(({ words }) => words.has(word)).length;
    return [word, Math.log(1 + (chunks.length - having + 0.5) / (having + 0.5))] as const;
  }));
  return chunks.map(({ words, count }) => {
    let score = 0;
    for (const [word, weight] of weights) {
      const times = words.get(word) ?? 0;
      if (times > 0) score += weight * (times * 2.2) / (times + 1.2 * (0.25 + 0.75 * count / average));
    }
    return score;
  });
}

/** Of a sorted list, first the middle, then the middle of the halves and so on: a sample of the whole. */
function spread<T>(list: T[]): T[] {
  const out: T[] = [];
  const queue: [number, number][] = [[0, list.length]];
  for (const [from, to] of queue) {
    if (from >= to) continue;
    const middle = (from + to) >> 1;
    out.push(list[middle]!);
    queue.push([from, middle], [middle + 1, to]);
  }
  return out;
}

/** For comparing a quote with a text. `at` tells where each character comes from. */
function plainOf(text: string): { plain: string; at: number[]; endAt?: number[] } {
  const nfc = composeWithMap(text);
  const src = nfc ? nfc.text : text;
  let plain = '';
  const at: number[] = [];
  const endAt: number[] | undefined = nfc ? [] : undefined;
  for (let n = 0; n < src.length; n++) {
    let ch = src[n]!;
    if (/[*_`~\\]/.test(ch)) continue;
    if (ch === '-' && src[n + 1] === '\n') { n++; continue; }      // a word that is divided at the end of a line
    if (/\s/.test(ch)) {
      if (plain.endsWith(' ')) continue;
      ch = ' ';
    } else if (/[“”„«»]/.test(ch)) ch = '"';
    else if (/[‘’]/.test(ch)) ch = "'";
    else if (/[–—‐‑]/.test(ch)) ch = '-';
    else ch = ch.toLowerCase();
    const from = nfc ? nfc.starts[n]! : n;
    const to = nfc ? nfc.ends[n]! : n + 1;
    // Push per UTF-16 code unit so `at` stays aligned with `plain.indexOf`.
    for (let k = 0; k < ch.length; k++) {
      at.push(from);
      if (endAt) endAt.push(to);
    }
    plain += ch;
  }
  return { plain, at, ...(endAt && { endAt }) };
}

const AROUND = 280;

/** Finds a quote in a text that has no lines to go by, with what stands around it. Null if it is not there. */
export function findQuote(text: string, quote: string): { passage: string; place?: string } | null {
  const { plain, at, endAt } = plainOf(text);
  // Of "first … last", the longest part has to be there.
  const wanted = plainOf(quote).plain.split(/…|\.{3}/).map((part) => part.trim()).sort((a, b) => b.length - a.length)[0] ?? '';
  const start = wanted.length < 3 ? -1 : plain.indexOf(wanted);
  if (start < 0) return null;
  const from = at[start]!;
  const last = start + wanted.length - 1;
  const to = endAt ? endAt[last]! : at[last]! + 1;
  const isPage = (line: string): boolean => PAGE_RE.test(line.trim());
  // Whole paragraphs, as long as they are short.
  const before = text.slice(Math.max(0, from - AROUND), from);
  const after = text.slice(to, to + AROUND);
  const head = /\n\s*\n/.test(before) ? before.slice(before.search(/\n\s*\n(?![^]*\n\s*\n)/)).trimStart() : from > AROUND ? `…${before.replace(/^\S*\s/, '')}` : before;
  const tail = /\n\s*\n/.test(after) ? after.slice(0, after.search(/\n\s*\n/)) : to + AROUND < text.length ? `${after.replace(/\s\S*$/, '')}…` : after;
  const passage = `${head}${text.slice(from, to)}${tail}`.split('\n').filter((line) => !isPage(line)).join('\n').trim();
  const lines = text.slice(0, from).split('\n');
  const page = lines.findLast(isPage);
  const heading = lines.findLast((line) => HEADING_RE.test(line));
  const place = page ? `page ${PAGE_RE.exec(page.trim())![1]!}` : heading && HEADING_RE.exec(heading)![1]!.replace(/[*_`]/g, '').trim();
  return { passage, ...(place && { place }) };
}

/** The texts in at most `room` tokens. `question` is all that tells what the user looks for. */
export function pickPassages(sources: readonly Source[], question: string, room: number): Picked[] {
  const sizes = sources.map(({ text }) => estimateTokens(text));
  if (sizes.reduce((sum, size) => sum + size, 0) <= room) return sources.map((source) => ({ ...source }));

  let left = Math.max(0, room);
  const isWhole = sizes.map((size) => {
    if (size > room * SMALL || size > left) return false;
    left -= size;
    return true;
  });
  const chunks = sources.flatMap(({ text }, n) => (isWhole[n] ? [] : chunksOf(text, n)));
  const at = new Map(chunks.map((chunk) => [`${chunk.source}:${chunk.index}`, chunk]));
  const taken = new Set<Chunk>();
  const take = (chunk: Chunk | undefined): void => {
    if (!chunk || taken.has(chunk) || chunk.tokens + MARKER_TOKENS > left) return;
    taken.add(chunk);
    left -= chunk.tokens + MARKER_TOKENS;
  };
  const score = scores(chunks, question);
  const ranked = chunks.map((chunk, n) => ({ chunk, score: score[n]! })).filter(({ score: s }) => s > 0).sort((a, b) => b.score - a.score);
  // The start tells what the text is. After that comes what fits best, with what stands around it.
  for (const chunk of chunks) if (chunk.index === 0) take(chunk);
  const near = ranked.length > 0 ? ranked[0]!.score * 0.35 : 0;
  for (const { chunk, score: s } of ranked) {
    take(chunk);
    if (s < near || !taken.has(chunk)) continue;
    take(at.get(`${chunk.source}:${chunk.index + 1}`));
    take(at.get(`${chunk.source}:${chunk.index - 1}`));
  }
  // Nothing more fits the question, as in "summarize this file": then a sample of the whole is the best there is.
  for (const chunk of spread(chunks.filter((one) => !taken.has(one)))) take(chunk);

  return sources.map((source, n) => {
    if (isWhole[n]) return { ...source };
    const all = chunks.filter((chunk) => chunk.source === n);
    const sent = all.filter((chunk) => taken.has(chunk));
    if (sent.length === all.length) return { ...source };
    const pieces: string[] = [];
    let next = 0;
    for (const { index, text, where } of sent) {
      if (index > next) pieces.push(where ? `[… left out …] (${where})` : '[… left out …]');
      pieces.push(text);
      next = index + 1;
    }
    if (next < all.length) pieces.push('[… left out …]');
    return { ...source, text: pieces.join('\n'), parts: { sent: sent.length, of: all.length } };
  });
}
