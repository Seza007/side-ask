import { citationPlaceholder } from '../contracts';
import type * as C from '../contracts';
import { findQuote } from './passages';
import { scanClosedRegions } from './regions';

const MAX_QUOTE = 400;

/** `text` is missing if it could not be read. */
export interface CitedSource extends C.SourceRef { text?: string }
/** `[S3]` has numbers instead of ranges. */
interface Parsed { ranges: C.SourceRange[]; numbers: number[]; quote?: string; end: number }

/**
 * Replaces `[L42]`-style citations with placeholders that survive Markdown rendering.
 * The caller picks a nonce that does not occur in `md`. `[S3]` counts only if the answer had `sources`.
 */
export function extractCitations(
  md: string, doc: C.DocSnapshot, nonce: string, locate: C.LocateFn, sources?: readonly CitedSource[],
): { markdown: string; citations: C.Citation[] } {
  const regions = scanClosedRegions(md);
  const lines = doc.text.split('\n');
  const citations: C.Citation[] = [];
  let out = '';
  let copied = 0;
  let r = 0;
  let i = 0;

  while (i < md.length) {
    while (r < regions.length && regions[r]!.from < i) r++;
    const region = regions[r];
    if (region?.from === i) {
      i = region.to;
      continue;
    }
    if (md[i] === '\\') {
      i += 2;
      continue;
    }
    const cite = md[i] === '[' ? parseCitation(md, i, sources !== undefined) : null;
    // A code span that starts inside the brackets and ends outside wins over them.
    const cut = cite && regions.slice(r).some((s) => s.kind === 'code' && s.from < cite.end && s.to > cite.end);
    if (!cite || cut) {
      i++;
      continue;
    }

    const quoted = quotedRange(cite, lines);
    const placeholders = cite.ranges.map((range, n) => {
      const index = citations.length;
      citations.push(resolve(index, range, n === quoted ? cite.quote : undefined, doc, lines, locate));
      return citationPlaceholder(nonce, index);
    });
    cite.numbers.forEach((n, k) => {
      const index = citations.length;
      citations.push(resolveSource(index, n, k === cite.numbers.length - 1 ? cite.quote : undefined, sources!, doc));
      placeholders.push(citationPlaceholder(nonce, index));
    });
    out += md.slice(copied, i) + (needsSpace(md, i) ? ' ' : '') + placeholders.join(' ');
    copied = i = cite.end;
  }
  return { markdown: out + md.slice(copied), citations };
}

/** Which range of `[L4, L9-L12: "…"]` the quote belongs to: the one that holds it, else the last. */
function quotedRange(cite: Parsed, lines: string[]): number {
  if (cite.quote === undefined) return -1;
  const found = cite.ranges.findIndex((range) => contains(linesOf(lines, range), cite.quote!));
  return found >= 0 ? found : cite.ranges.length - 1;
}

function resolve(
  index: number, cited: C.SourceRange, quote: string | undefined,
  doc: C.DocSnapshot, lines: string[], locate: C.LocateFn,
): C.Citation {
  const clamp = (n: number): number => Math.min(Math.max(n, 1), lines.length);
  let range = { startLine: clamp(cited.startLine), endLine: clamp(cited.endLine) };
  const inRange = doc.text !== '' && range.startLine === cited.startLine && range.endLine === cited.endLine;
  let status: C.Citation['status'] = inRange ? 'exact' : 'unverified';

  if (quote !== undefined && !(inRange && contains(linesOf(lines, range), quote))) {
    const found = locate(quote, range, doc.text);
    status = found ? 'relocated' : 'unverified';
    if (found) range = { ...found.range };
  }
  return {
    index, range, ...(quote !== undefined && { quote }), anchorText: linesOf(lines, range),
    docPath: doc.path, docHash: doc.hash, status,
  };
}

/** Without a quote there is no passage, and the citation stands for the source as a whole. */
function resolveSource(index: number, n: number, quote: string | undefined, sources: readonly CitedSource[], doc: C.DocSnapshot): C.Citation {
  const found = sources.find((source) => source.n === n);
  const hit = found?.text !== undefined && quote !== undefined ? findQuote(found.text, quote) : null;
  const { id = '', kind = 'link', name = '', ref = '' } = found ?? {};
  return {
    index, range: { startLine: 1, endLine: 1 }, ...(quote !== undefined && { quote }), anchorText: hit?.passage ?? '',
    docPath: doc.path, docHash: doc.hash, status: found && (quote === undefined || hit) ? 'exact' : 'unverified',
    source: { id, n, kind, name, ref, ...(hit?.place && { place: hit.place }) },
  };
}

function linesOf(lines: string[], range: C.SourceRange): string {
  return lines.slice(range.startLine - 1, range.endLine).join('\n');
}

function contains(text: string, quote: string): boolean {
  if (text.includes(quote)) return true;
  const needle = normalize(quote.replace(/^\s*(?:…|\.{3})|(?:…|\.{3})\s*$/g, ''));
  return needle !== '' && normalize(text).includes(needle);
}

function normalize(s: string): string {
  return s.replace(/[“”„]/g, '"').replace(/[‘’]/g, "'").replace(/[*_`~\\]/g, '')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * A placeholder is a word, and a closing `**` between punctuation and a word does not close.
 * It would also become part of a bare URL in front of it.
 */
function needsSpace(md: string, at: number): boolean {
  const recent = md.slice(Math.max(at - 4000, 0), at);
  const before = recent.slice(Math.max(recent.lastIndexOf('\n\n'), 0));
  if (/:\/\/\S*$/.test(before)) return true;
  const run = /(\*+|_+|~~|==)$/.exec(before)?.[1];
  if (!run) return false;
  const text = before.slice(0, -run.length);
  return /\S$/.test(text) && (text.split(run).length - 1) % 2 === 1;   // odd: `run` is the closing one
}

// ---------------------------------------------------------------------------------------- parser

function parseCitation(md: string, at: number, withSources: boolean): Parsed | null {
  let i = at + 1;
  const spaces = (): void => {
    while (md[i] === ' ' || md[i] === '\t') i++;
  };
  const number = (): number | null => {
    const from = i;
    while (md[i]! >= '0' && md[i]! <= '9') i++;
    return i > from ? Number(md.slice(from, i)) : null;
  };

  const ranges: C.SourceRange[] = [];
  const numbers: number[] = [];
  do {
    if (ranges.length + numbers.length > 0) i++;                     // the comma
    spaces();
    if (withSources && md[i] === 'S') {
      i++;
      const n = number();
      if (n === null) return null;
      numbers.push(n);
      // Some models add the page. The passage tells it better.
      i += /^\s*,?\s*(?:p\.|pp\.|pages?)\s*\d+(?:\s*[-–]\s*\d+)?/.exec(md.slice(i, i + 40))?.[0].length ?? 0;
      spaces();
      continue;
    }
    if (md[i] !== 'L') return null;
    i++;
    const start = number();
    if (start === null) return null;
    let end: number = start;
    spaces();
    if (md[i] === '-' || md[i] === '–' || md[i] === '—') {
      i++;
      spaces();
      if (md[i] === 'L') i++;
      const n = number();
      if (n === null) return null;
      end = n;
      spaces();
    }
    ranges.push({ startLine: Math.min(start, end), endLine: Math.max(start, end) });
  } while (md[i] === ',');

  let quote: string | undefined;
  if (md[i] === ':') {
    i++;
    spaces();
    const parsed = parseQuote(md, i);
    if (!parsed) return null;
    quote = parsed.quote;
    i = parsed.end;
  }
  if (md[i] !== ']') return null;
  const end = i + 1;
  if (md[end] === '(') return null;                                  // [L42](https://…)
  if (md[at - 1] === '[' && md[end] === ']') return null;            // [[L42]]
  return { ranges, numbers, ...(quote !== undefined && { quote }), end };
}

/** `end` is the position of the closing bracket. */
function parseQuote(md: string, at: number): { quote: string; end: number } | null {
  const curly = md[at] === '“';
  if (!curly && md[at] !== '"') return null;
  let quote = '';
  for (let i = at + 1; i < md.length && quote.length <= MAX_QUOTE; i++) {
    const ch = md[i]!;
    if (ch === '\n' || ch === '\r') return null;
    if (ch === '\\' && /["“”\\]/.test(md[i + 1] ?? '')) {
      quote += md[++i];
      continue;
    }
    if (ch === '"' || (curly && ch === '”')) {
      let end = i + 1;
      while (md[end] === ' ' || md[end] === '\t') end++;
      if (md[end] === ']') return quote.trim() === '' ? null : { quote, end };
    }
    quote += ch;
  }
  return null;
}
