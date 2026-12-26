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

function snippet(text: string, word: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  const found = Math.max(0, line.toLowerCase().indexOf(word));
  const at = Math.max(0, found - BEFORE);
  const space = line.indexOf(' ', at);
  const from = at > 0 && space >= 0 && space < found ? space + 1 : at;                   // starts with a whole word
  const cut = line.slice(from, from + LENGTH);
  return `${from > 0 ? '…' : ''}${cut}${from + LENGTH < line.length ? '…' : ''}`;
}
