/** A model that needs more than it has can propose a search in the last line of its answer. The search itself is up to Side-Ask. */

export const FIND_RULES = [
  'Side-Ask can search the web and add the pages it finds to the sources. You cannot do that yourself, but you can propose it: end your answer with one last line of the form [find: words to search for].',
  'Do so only if the user asks for links, sources or a search, or if the question needs facts that are neither in the document nor in the sources. Never write a URL that you were not given. Never put private details of the note into the search.',
].join('\n');

const FIND_RE = /(?:^|\s)[*_`]*\[find:\s*([^\]\n]{2,200})\][*_`.]*\s*$/i;
/** The start of such a line, while the answer is still coming in. */
const BEGUN_RE = /(?:^|\n)[ \t]*[*_`]*\[(?:f|fi|fin|find|find:[^\]\n]*)?$/i;

/** Takes the proposal out of an answer. */
export function takeFind(answer: string): { text: string; find?: string } {
  const match = FIND_RE.exec(answer);
  const find = match?.[1]!.replace(/["“”„*_`<>]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!match || !find) return { text: answer };
  return { text: answer.slice(0, match.index).trimEnd(), find };
}

/** What to show of an answer that is not finished. */
export function withoutFind(answer: string): string {
  return takeFind(answer).text.replace(BEGUN_RE, '');
}

/** True if the user has asked for a search in so many words, so that they need not be asked again. */
export function asksToFind(question: string): boolean {
  return /\b(?:find|search|look\s*up|look\s+for|google|get|add|fetch)\b[^.?!\n]{0,80}\b(?:sources?|links?|references?|web|internet|online|pages?|websites?|papers?|articles?)\b/i.test(question)
    || /\b(?:search|google)\b[^.?!\n]{0,20}\bfor\b/i.test(question);
}

/** What a request is about, without the words that tell what to do. Empty if nothing is left. */
export function searchWords(request: string): string {
  return request
    .replace(/\b(?:please|could|can|you|me|and then|find|search|look(?:ing)? (?:up|for)|google|get|add|fetch|make|build|create|write|use|using|put|insert|include|some|more|good|new|slides?|decks?|documents?|sections?|interactive|pages?|websites?|articles?|sources?|links?|references?|on the web|web|online|internet)\b/gi, ' ')
    .replace(/[^\p{L}\p{N}\s'’+\-–/().]/gu, ' ').replace(/\s+/g, ' ').replace(/^(?:\s*(?:a|an|the|to|for|on|about|from|with|of|in|and|it|this|that|these|to it)\b)+|(?:\b(?:a|an|the|to|for|on|about|from|with|of|in|and|it|this|that|these)\s*)+$/gi, '').trim();
}
