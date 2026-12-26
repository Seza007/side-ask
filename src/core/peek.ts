import type * as C from '../contracts';
import { scanClosedRegions } from './regions';

const MAX_LINES = 60;
const TABLE_ROW = /^\s*\|/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/**
 * Cuts some lines out of a note so that they can be drawn on their own: a formula stays whole, a row of a
 * table gets the head of the table, code stays code, and what the lines are nested in is left out.
 */
export function peekMarkdown(note: string, { startLine, endLine }: C.SourceRange): string {
  const lines = note.split('\n');
  let from = Math.min(Math.max(startLine, 1), lines.length) - 1;
  let to = Math.min(Math.max(endLine, startLine, 1), lines.length, from + MAX_LINES) - 1;
  const before: string[] = [];
  const after: string[] = [];

  const starts: number[] = [];
  for (let at = 0, n = 0; n < lines.length; at += lines[n]!.length + 1, n++) starts.push(at);
  const lineAt = (offset: number): number => starts.findLastIndex((start) => start <= offset);
  for (const { kind, from: open, to: end } of scanClosedRegions(note)) {
    if (kind !== 'fence' && kind !== 'math-block') continue;
    const [first, last] = [lineAt(open), lineAt(Math.max(open, end - 1))];
    if (last < from || first > to) continue;
    if (kind === 'math-block') {
      from = Math.min(from, first);
      to = Math.max(to, last);
      continue;
    }
    if (first < from) before.push(lines[first]!);
    if (last > to) after.push(/^[\s>]*(`{3,}|~{3,})/.exec(lines[first]!)?.[1] ?? '```');
  }

  if (before.length === 0 && TABLE_ROW.test(lines[from]!)) {
    let top = from;
    while (top > 0 && TABLE_ROW.test(lines[top - 1]!)) top--;
    if (TABLE_RULE.test(lines[top + 1] ?? '')) {
      if (from > top) before.push(lines[top]!, lines[top + 1]!);
      if (from === top) to = Math.max(to, top + 1);
      else from = Math.max(from, top + 2);
    }
  }

  let shown = [...before, ...lines.slice(from, to + 1), ...after];
  const filled = (): string[] => shown.filter((line) => line.trim());
  while (filled().length > 0 && filled().every((line) => /^\s*>/.test(line)) && !/^\s*>\s*\[!/.test(filled()[0]!)) shown = shown.map((line) => line.replace(/^\s*> ?/, ''));
  const indent = Math.min(...filled().map((line) => /^\s*/.exec(line)![0].length));
  return shown.map((line) => line.slice(Math.min(indent, line.length))).join('\n').trimEnd();
}

/** The headings above a line, the innermost last. */
export function headingsAt(headings: readonly { text: string; level: number; line: number }[], line: number): string[] {
  const path: { text: string; level: number }[] = [];
  for (const heading of headings) {
    if (heading.line > line) break;
    while (path.length > 0 && path.at(-1)!.level >= heading.level) path.pop();
    path.push(heading);
  }
  return path.map(({ text }) => text);
}
