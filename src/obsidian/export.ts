import { normalizePath } from 'obsidian';
import type { App, TFile } from 'obsidian';
import type * as C from '../contracts';
import { hashText } from '../core/ids';
import { locate } from '../core/locate';
import { scanClosedRegions } from '../core/regions';
import { sanitizeMarkdown } from '../core/sanitize';
import { markdownViews } from './document';
import { withDrawable } from './mermaid';

/** Adds the answer to the note as a folded callout. Rejects if the note no longer exists. */
export async function insertCallout(app: App, i: { question: string; answer: C.ChatMessage; docPath: string; after?: C.QuoteRef }): Promise<void> {
  const block = formatCallout(i.question, await exportMarkdown(i.answer));
  // A quote can come from another note than the one the thread belongs to.
  const after = i.after?.docPath === i.docPath ? i.after : undefined;

  // In reading mode the editor is hidden and its changes would be lost.
  const editor = markdownViews(app, i.docPath).find((view) => view.getMode() === 'source')?.editor;
  if (editor) {
    const doc = editor.getValue();
    const { at, text } = insertion(doc, quotedLine(doc, after) ?? editor.getCursor('head').line + 1, block);
    editor.replaceRange(text, editor.offsetToPos(at));
    return;
  }

  const file = app.vault.getFileByPath(i.docPath);
  if (!file) throw new Error(`The note "${i.docPath}" no longer exists.`);
  await app.vault.process(file, (doc) => insertAfterLine(doc, quotedLine(doc, after) ?? Infinity, block));
}

/** The answer as Markdown, with citations in their written form. */
export function copyMarkdown(msg: C.ChatMessage): string {
  // `text` should never hold placeholders. If one slipped in, it must not reach the user's notes.
  const text = msg.text
    .replace(/SIDEASKCITE[a-z0-9]{8}N(\d+)END/g, (_, index: string) => {
      const { range, source } = msg.citations?.find((c) => c.index === Number(index)) ?? {};
      if (source) return `[S${source.n}]`;
      if (!range) return '';
      return range.startLine === range.endLine ? `[L${range.startLine}]` : `[L${range.startLine}-L${range.endLine}]`;
    })
    .replace(/^(?:[ \t]*\r?\n)+|\s+$/g, '');
  return [text, citedSources(msg)].filter(Boolean).join('\n\n');
}

/** "S1" means nothing outside of Side-Ask, so the sources that an answer cites are listed below it. */
function citedSources({ citations = [] }: C.ChatMessage): string {
  const cited = new Map(citations.flatMap(({ source }) => (source?.name ? [[source.n, source] as const] : [])));
  if (cited.size === 0) return '';
  const nameOf = ({ kind, name, ref }: C.SourceRef): string => {
    const plain = name.replace(/[[\]|\\]/g, ' ').replace(/\s+/g, ' ').trim();
    if (kind === 'link') return `[${plain}](<${ref.replace(/[<>\s]/g, encodeURIComponent)}>)`;
    return kind === 'note' ? `[[${ref.replace(/\.md$/i, '')}|${plain}]]` : plain;
  };
  return ['**Sources**', '', ...[...cited.values()].sort((a, b) => a.n - b.n).map((source) => `- S${source.n}: ${nameOf(source)}`)].join('\n');
}

/** The same for a note or another app: the diagrams are repaired, and carry their colours with them. */
export function exportMarkdown(msg: C.ChatMessage): Promise<string> {
  return withDrawable(copyMarkdown(msg));
}

export function formatCallout(question: string, answerText: string): string {
  const body = sanitizeMarkdown(answerText).replace(/^(?:[ \t]*\n)+|\s+$/g, '');
  const lines = body ? body.split('\n').map((line) => (line.trim() ? '> ' + line : '>')) : [];
  return [`> [!quote]- ${calloutTitle(question)}`, ...lines].join('\n');
}

// ------------------------------------------------------------------------------------ whole threads

/** Writes a thread with its highlights and notes to a new note, in the folder the user has set for new notes. */
export async function saveThread(app: App, thread: C.Thread): Promise<TFile> {
  const name = noteTitle(thread.title);
  const answers = new Map<C.ChatMessage, string>();
  for (const message of thread.messages) if (message.role === 'assistant') answers.set(message, await exportMarkdown(message));
  const folder = app.fileManager.getNewFileParent(thread.docPath, `${name}.md`).path;
  for (let n = 0; ; n++) {
    const path = normalizePath(`${folder}/${name}${n > 0 ? ` ${n}` : ''}.md`);
    if (!(await app.vault.adapter.exists(path))) return app.vault.create(path, formatThread(thread, (message) => answers.get(message)!));
  }
}

/** With an extension and a number there is room for these in the 255 bytes that a file name can have. */
const MAX_NAME_BYTES = 200;
/** Windows has devices of these names, and refuses files. */
const DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?=\.|$)/i;

/** A file name that every system and every link accepts. */
export function noteTitle(title: string, unnamed = 'Side-Ask thread'): string {
  const name = title.replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  let kept = '';
  for (const sign of [...name].slice(0, 80)) {
    if (Buffer.byteLength(kept + sign) > MAX_NAME_BYTES) break;
    kept += sign;
  }
  return kept.replace(/^[. ]+|[. …]+$/g, '').replace(DEVICE, '$& note') || unnamed;
}

export function formatThread(thread: C.Thread, textOf: (message: C.ChatMessage) => string = copyMarkdown): string {
  const parts = thread.messages.flatMap((message, n) => {
    if (message.role === 'user') return [formatQuestion(message)];
    const answer = sanitizeMarkdown(textOf(message)).trim() || '*No answer.*';
    const model = message.modelLabel ? `*${message.modelLabel.replace(/[*_`[\]]/g, '\\$&')}*` : '';
    return [answer, formatHighlights(message.annotations ?? []), model, n < thread.messages.length - 1 ? '---' : ''];
  });
  const link = thread.docPath.replace(/\.md$/i, '');
  const properties = ['---', ...(link ? [`source: ${JSON.stringify(`[[${link}]]`)}`] : []), `created: ${isoDate(thread.createdAt)}`, '---'].join('\n');
  return [properties, ...parts].filter(Boolean).join('\n\n') + '\n';
}

function formatQuestion({ text, quotes, excerpts, attachments = [] }: C.ChatMessage): string {
  const passages = [
    ...(quotes ?? []).map((quote) => ({ text: quote.text, from: [noteLabel(quote.docPath), quote.range && lines(quote.range), quote.page && `p. ${quote.page}`].filter(Boolean).join(', ') })),
    ...(excerpts ?? []).map((excerpt) => ({ text: excerpt.text, from: 'an earlier answer' })),
  ];
  return [
    '> [!question] Question',
    quoted(sanitizeMarkdown(text)),
    ...passages.flatMap((passage) => ['>', quoted(quoted(sanitizeMarkdown(passage.text))), `> > From ${passage.from}`]),
    ...(attachments.length > 0 ? ['>', quoted(`Attached: ${sanitizeMarkdown(attachments.map(({ name }) => name).join(', '))}`)] : []),
  ].join('\n');
}

function formatHighlights(annotations: C.Annotation[]): string {
  if (annotations.length === 0) return '';
  const items = [...annotations].sort((a, b) => a.start - b.start).map(({ text, markdown, note }) => {
    const passage = sanitizeMarkdown(markdown ?? text).replace(/\s+/g, ' ');
    return `> - “${passage}”${note ? `\n${quoted(sanitizeMarkdown(note), '>   ')}` : ''}`;
  });
  return ['> [!note] Highlights and notes', ...items].join('\n');
}

function quoted(text: string, mark = '> '): string {
  return text.trim().split('\n').map((line) => (line.trim() ? mark + line : mark.trimEnd())).join('\n');
}

function noteLabel(docPath: string): string {
  return docPath ? `[[${docPath.replace(/\.md$/i, '')}]]` : 'a note';
}

function lines({ startLine, endLine }: C.SourceRange): string {
  return startLine === endLine ? `line ${startLine}` : `lines ${startLine}–${endLine}`;
}

function isoDate(time: number): string {
  const date = new Date(time);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
}

function calloutTitle(question: string): string {
  const line = question.replace(/\s+/g, ' ').trim();
  if (!line) return 'Side-Ask';
  // Cleaned with its prefix, since "```" only starts a fence at the start of a line.
  const title = sanitizeMarkdown(`Side-Ask: ${line}`);
  // The title and the first line of the answer are one paragraph. A backtick or dollar sign left
  // open here would pair with one in the answer and turn its code into live Markdown.
  let out = '';
  let at = 0;
  const escape = (s: string): string => s.replace(/\\.|[`$]/g, (m) => (m.length > 1 ? m : '\\' + m));
  for (const region of scanClosedRegions(title)) {
    out += escape(title.slice(at, region.from)) + title.slice(region.from, region.to);
    at = region.to;
  }
  return out + escape(title.slice(at));
}

/** Inserts a block below a line, set off by blank lines. Lines past the end mean the last line. */
export function insertAfterLine(doc: string, line1Based: number, block: string): string {
  const { at, text } = insertion(doc, line1Based, block);
  return doc.slice(0, at) + text + doc.slice(at);
}

/** Last line of the quoted passage as the note is now. */
function quotedLine(doc: string, after: C.QuoteRef | undefined): number | undefined {
  if (!after) return undefined;
  if (after.range && after.docHash === hashText(doc)) return after.range.endLine;
  return locate(after.text, after.range, doc)?.range.endLine;
}

function insertion(doc: string, line1Based: number, block: string): { at: number; text: string } {
  let end = -1;
  for (let line = 1; line <= Math.max(1, line1Based); line++) {
    const next = doc.indexOf('\n', end + 1);
    end = next < 0 ? doc.length : next;
    if (next < 0) break;
  }
  end = blockEnd(doc, end);
  const start = end === 0 ? 0 : doc.lastIndexOf('\n', end - 1) + 1;
  if (end < doc.length && doc[end - 1] === '\r') end--;

  const eol = doc.includes('\r\n') ? '\r\n' : '\n';
  const onBlankLine = doc.slice(start, end).trim() === '';
  const before = !onBlankLine ? eol + eol : start > 0 ? eol : '';
  const rest = doc.slice(end);
  const below = rest === '' || /^\r?\n[ \t]*(?:\r?\n|$)/.test(rest) ? '' : eol;
  return { at: end, text: before + block.replace(/\n/g, eol) + below };
}

/** If the line end lies in properties, code or display math, the end of the line that closes it. */
function blockEnd(doc: string, end: number): number {
  const properties = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?=\r?\n|$)/.exec(doc)?.[0].length ?? 0;
  const inside = end < properties
    ? properties
    : scanClosedRegions(doc).find((r) => r.kind !== 'code' && r.kind !== 'math-inline' && r.closed && r.from <= end && end < r.to)?.to;
  if (inside === undefined) return end;
  const next = doc.indexOf('\n', inside);
  // A fence region may or may not include its final line break.
  if (doc[inside - 1] === '\n') return inside - 1;
  return next < 0 ? doc.length : next;
}
