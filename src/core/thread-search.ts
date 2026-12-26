import type * as C from '../contracts';

const BEFORE = 24;                      // letters shown before the word that was found
const LENGTH = 120;

/**
 * Where a thread mentions every word of `query`: '' if it is in the title, otherwise a piece of the
 * question, answer or note that has them all. Null if nothing does.
 */
export function findThread(thread: { title: string; messages?: C.ChatMessage[] }, query: string): string | null {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hasAll = (text: string): boolean => {
    const lower = text.toLowerCase();
    return words.every((word) => lower.includes(word));
  };
  if (hasAll(thread.title)) return '';
  for (const message of thread.messages ?? []) {
    const notes = (message.annotations ?? []).map(({ note }) => note ?? '');
    const text = [message.text, ...notes].find(hasAll);
    if (text !== undefined) return snippet(text, words[0]!);
  }
  return null;
}

/** True when `index` points to the low half of a surrogate pair. */
function isLowHalf(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const curr = text.charCodeAt(index);
  return prev >= 0xD800 && prev <= 0xDBFF && curr >= 0xDC00 && curr <= 0xDFFF;
}

/** Maps a match found in `text.toLowerCase()` back to its starting offset in `text`. */
function indexOfLower(text: string, word: string): number {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(word);
  if (idx < 0) return 0;
  if (lower.length === text.length) return idx;
  // Lowercasing can lengthen characters such as 'İ' -> 'i\u0307', so walk code points to map back.
  let lowPos = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xFFFF ? 2 : 1;
    const nextLen = text.slice(i, i + step).toLowerCase().length;
    if (lowPos + nextLen > idx) return i;
    lowPos += nextLen;
    i += step;
  }
  return 0;
}

function snippet(text: string, word: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  const found = indexOfLower(line, word);
  const at = Math.max(0, found - BEFORE);
  const space = line.indexOf(' ', at);
  let from = at > 0 && space >= 0 && space < found ? space + 1 : at;                   // starts with a whole word
  // Never start or end a cut in the middle of a surrogate pair.
  if (isLowHalf(line, from)) from--;
  let end = Math.min(line.length, from + LENGTH);
  if (isLowHalf(line, end)) end++;
  const cut = line.slice(from, end);
  return `${from > 0 ? '…' : ''}${cut}${end < line.length ? '…' : ''}`;
}
