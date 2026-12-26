import type * as C from '../contracts';
import { composeWithMap } from './fold';
import { scanClosedRegions } from './regions';

/** Stands for one formula in the text of an answer. Its rendered letters are of no use for searching. */
export const FORMULA = '\uFFFC';
const CONTEXT = 32;

interface Flat {
  text: string;                         // every run of white space is one space, none at the start
  at: number[];                         // where each character of `text` is in the source
  endAt?: number[];                     // exclusive end offset when NFC changed character widths
}

function flatten(source: string): Flat {
  const nfc = composeWithMap(source);
  const src = nfc ? nfc.text : source;
  let text = '';
  const at: number[] = [];
  const endAt: number[] | undefined = nfc ? [] : undefined;
  let space = -1;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      if (space < 0 && text !== '') space = i;
      continue;
    }
    if (space >= 0) {
      text += ' ';
      at.push(nfc ? nfc.starts[space]! : space);
      if (endAt) endAt.push(nfc!.ends[space]!);
      space = -1;
    }
    text += ch;
    at.push(nfc ? nfc.starts[i]! : i);
    if (endAt) endAt.push(nfc!.ends[i]!);
  }
  return { text, at, ...(endAt && { endAt }) };
}

/** Describes the characters from `from` up to `to` of `source`. Null if there is only white space. */
export function makeAnchor(source: string, from: number, to: number): C.TextAnchor | null {
  const { text, at } = flatten(source);
  let start = at.findIndex((offset) => offset >= from);
  if (start < 0) return null;
  let end = at.findIndex((offset) => offset >= to);
  if (end < 0) end = text.length;
  while (start < end && text[start] === ' ') start++;
  while (end > start && text[end - 1] === ' ') end--;
  if (start >= end) return null;
  return {
    text: text.slice(start, end), start,
    prefix: text.slice(Math.max(0, start - CONTEXT), start),
    suffix: text.slice(end, end + CONTEXT),
  };
}

/** Finds the passage again. Of several that read the same, the one with the most familiar surroundings. */
export function findAnchor(source: string, anchor: C.TextAnchor): { from: number; to: number } | null {
  if (!anchor.text) return null;
  const wanted = anchor.text.normalize('NFC');
  const prefix = anchor.prefix.normalize('NFC');
  const suffix = anchor.suffix.normalize('NFC');
  const { text, at, endAt } = flatten(source);
  let best = -1;
  let bestScore = -1;
  for (let i = text.indexOf(wanted); i >= 0; i = text.indexOf(wanted, i + 1)) {
    const score = sameEnd(text.slice(Math.max(0, i - CONTEXT), i), prefix)
      + sameStart(text.slice(i + wanted.length, i + wanted.length + CONTEXT), suffix);
    const nearer = Math.abs(i - anchor.start) < Math.abs(best - anchor.start);
    if (score > bestScore || (score === bestScore && nearer)) {
      best = i;
      bestScore = score;
    }
  }
  if (best < 0) return null;
  const last = best + wanted.length - 1;
  return { from: at[best]!, to: endAt ? endAt[last]! : at[last]! + 1 };
}

function sameStart(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

function sameEnd(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}

/**
 * Puts the LaTeX back into a passage. `first` is the number of formulas before the passage, and
 * `total` how many the answer shows. If the source has another number of them, they cannot be told
 * apart, and it is better to say so than to name a wrong one.
 */
export function restoreFormulas(text: string, first: number, total: number, source: string): string {
  if (!text.includes(FORMULA)) return text;
  const formulas = scanClosedRegions(source)
    .filter((region) => region.kind === 'math-inline' || region.kind === 'math-block')
    .map((region) => source.slice(region.from, region.to).replace(/\s*\n\s*/g, ' '));
  let n = first;
  return text.replaceAll(FORMULA, () => (formulas.length === total ? formulas[n++] : undefined) ?? '[formula]');
}
