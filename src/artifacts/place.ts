/** Pure translations from the editor's live selection into a chip label and prompt context. */

export interface Place {
  label: string;
  context: string;
}

export interface SlideSelectionItem {
  id?: string;
  kind?: string;
  label?: string;
}

export interface SlideContextPayload {
  mode?: string;
  slideId?: string;
  slideIndex?: number;
  slideCount?: number;
  selected?: string[];
  selection?: SlideSelectionItem[];
  slideTitle?: string;
}

export interface SlideContextResult {
  context?: SlideContextPayload;
}

export interface DocContextPayload {
  mode?: string;
  tab?: string;
  node?: string;
  rev?: number;
  selected?: string[];
  range?: string;
  from?: string;
  to?: string;
}

export interface DocContextResult {
  context?: DocContextPayload;
}

export interface DocTab {
  id: string;
  name: string;
}

interface DocBlock {
  id: string;
  text: string;
  isHeading: boolean;
}

const MAX_LABEL = 60;
const MAX_SELECTION_CONTEXT = 4000;
const MAX_PARAGRAPH_CONTEXT = 300;
const BLOCK_TAGS = new Set(['paragraph', 'codeBlock', 'code_block', 'pre', 'heading', 'code']);

const NAMED_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: '\'',
};

export function slidePlace(answer: SlideContextResult | null | undefined): Place | null {
  const ctx = answer?.context;
  if (!ctx || typeof ctx.slideIndex !== 'number' || !Number.isFinite(ctx.slideIndex) || ctx.slideIndex < 1) {
    return null;
  }
  const index = ctx.slideIndex;
  const title = typeof ctx.slideTitle === 'string' ? collapse(ctx.slideTitle) : '';
  const slideId = typeof ctx.slideId === 'string' ? ctx.slideId.trim() : '';
  const count = typeof ctx.slideCount === 'number' && ctx.slideCount >= 1 ? ctx.slideCount : undefined;
  const selection = Array.isArray(ctx.selection) ? ctx.selection : [];
  const selectedIds = Array.isArray(ctx.selected)
    ? ctx.selected.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];

  const firstLabel = selection.map((item) => (typeof item.label === 'string' ? collapse(item.label) : '')).find(Boolean);
  const label = firstLabel
    ? clampQuoted(`Slide ${index}: `, firstLabel)
    : clamp(title ? `Slide ${index}: ${title}` : `Slide ${index}`);

  const head = [count ? `Slide ${index} of ${count}` : `Slide ${index}`];
  if (slideId) head.push(`id "${slideId}"`);
  if (title) head.push(`title "${title}"`);
  let context = `${head.join(', ')}.`;

  const selectedNote = describeSlideSelection(selection, selectedIds);
  if (selectedNote) context += ` Selected on it: ${selectedNote}.`;

  return { label, context };
}

function describeSlideSelection(selection: readonly SlideSelectionItem[], selectedIds: readonly string[]): string {
  if (selection.length > 0) {
    return selection.map((item) => {
      const kind = typeof item.kind === 'string' && item.kind ? item.kind : 'element';
      const label = typeof item.label === 'string' && item.label.trim() ? ` "${collapse(item.label)}"` : '';
      const id = typeof item.id === 'string' && item.id ? ` (id ${item.id})` : '';
      return `${kind}${label}${id}`;
    }).join(', ');
  }
  return selectedIds.join(', ');
}

export function docPlace(
  answer: DocContextResult | null | undefined,
  files: readonly DocTab[] = [],
  xml = '',
): Place | null {
  const ctx = answer?.context;
  if (!ctx) return null;

  const tabId = typeof ctx.tab === 'string' ? ctx.tab : '';
  const tab = (tabId ? files.find((file) => file.id === tabId) : undefined)
    ?? (files.length === 1 ? files[0] : undefined);
  const tabName = typeof tab?.name === 'string' ? collapse(tab.name) : '';
  const tabPrefix = tabName ? `Tab "${tabName}". ` : '';

  const selected = Array.isArray(ctx.selected)
    ? ctx.selected.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
  if (selected.length === 0) {
    return files.length > 1 && tabName ? { label: clamp(tabName), context: `Tab "${tabName}".` } : null;
  }

  const blocks = parseDocXml(xml);
  const selectedText = extractSelection(ctx, blocks);
  if (selectedText && collapse(selectedText)) {
    return {
      label: clampQuoted('', collapse(selectedText)),
      context: `${tabPrefix}The person has selected this text there:\n${selectedText.slice(0, MAX_SELECTION_CONTEXT)}`,
    };
  }

  const caretId = selected[0] ?? blockIdFromEndpoint(ctx.range) ?? blockIdFromEndpoint(ctx.from);
  const caretIndex = caretId ? blocks.findIndex((block) => block.id === caretId) : -1;
  if (caretIndex >= 0) {
    const block = blocks[caretIndex]!;
    const heading = nearestHeading(blocks, caretIndex);
    const label = heading
      ? clampQuoted('Under ', collapse(heading.text))
      : tabName
        ? clamp(tabName)
        : clampQuoted('', collapse(block.text) || '…');
    return {
      label,
      context: `${tabPrefix}The person is at this paragraph: ${block.text.slice(0, MAX_PARAGRAPH_CONTEXT)}`,
    };
  }

  return files.length > 1 && tabName ? { label: clamp(tabName), context: `Tab "${tabName}".` } : null;
}

function extractSelection(ctx: DocContextPayload, blocks: readonly DocBlock[]): string {
  if (typeof ctx.range === 'string') {
    const match = /^(.+):(\d+)-(\d+)$/.exec(ctx.range);
    if (match) {
      const block = blocks.find((one) => one.id === match[1]);
      if (block) {
        const a = Number(match[2]);
        const b = Number(match[3]);
        return block.text.slice(Math.min(a, b), Math.max(a, b));
      }
    }
  }

  if (typeof ctx.from === 'string' && typeof ctx.to === 'string') {
    const start = parseEndpoint(ctx.from);
    const end = parseEndpoint(ctx.to);
    if (start && end) {
      const fromIdx = blocks.findIndex((one) => one.id === start.id);
      const toIdx = blocks.findIndex((one) => one.id === end.id);
      if (fromIdx >= 0 && toIdx >= 0) {
        return sliceBetween(blocks, fromIdx, start.offset, toIdx, end.offset);
      }
    }
  }

  return '';
}

function sliceBetween(
  blocks: readonly DocBlock[],
  fromIdx: number,
  fromOff: number,
  toIdx: number,
  toOff: number,
): string {
  if (fromIdx === toIdx) {
    return blocks[fromIdx]!.text.slice(Math.min(fromOff, toOff), Math.max(fromOff, toOff));
  }
  const [startIdx, startOff, endIdx, endOff] = fromIdx < toIdx
    ? [fromIdx, fromOff, toIdx, toOff]
    : [toIdx, toOff, fromIdx, fromOff];
  const parts = [blocks[startIdx]!.text.slice(startOff)];
  for (let i = startIdx + 1; i < endIdx; i++) parts.push(blocks[i]!.text);
  parts.push(blocks[endIdx]!.text.slice(0, endOff));
  return parts.join('\n');
}

function parseEndpoint(endpoint: string): { id: string; offset: number } | null {
  const match = /^(.+):(\d+)$/.exec(endpoint);
  return match ? { id: match[1]!, offset: Number(match[2]) } : null;
}

function blockIdFromEndpoint(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const idx = value.lastIndexOf(':');
  return idx > 0 ? value.slice(0, idx) : undefined;
}

function nearestHeading(blocks: readonly DocBlock[], index: number): DocBlock | undefined {
  for (let i = index; i >= 0; i--) {
    const block = blocks[i]!;
    if (block.isHeading && collapse(block.text)) return block;
  }
  return undefined;
}

/** Collects paragraphs and code blocks at any nesting depth in document order. */
function parseDocXml(xml: string): DocBlock[] {
  const blocks: DocBlock[] = [];
  const stack: { tag: string; isBlock: boolean }[] = [];
  let current: DocBlock | null = null;
  let pos = 0;

  while (pos < xml.length) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) {
      if (current) current.text += decodeXml(xml.slice(pos));
      break;
    }
    if (lt > pos && current) {
      current.text += decodeXml(xml.slice(pos, lt));
    }
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      pos = end < 0 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      pos = end < 0 ? xml.length : end + 2;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      if (end < 0) {
        if (current) current.text += xml.slice(lt + 9);
        break;
      }
      if (current) current.text += xml.slice(lt + 9, end);
      pos = end + 3;
      continue;
    }

    const gt = findTagEnd(xml, lt + 1);
    if (gt < 0) break;
    pos = gt + 1;

    const raw = xml.slice(lt + 1, gt).trim();
    if (!raw) continue;

    if (raw.startsWith('/')) {
      const closeTag = raw.slice(1).trim();
      while (stack.length > 0) {
        const frame = stack.pop()!;
        if (frame.isBlock && current) {
          blocks.push(current);
          current = null;
        }
        if (frame.tag === closeTag) break;
      }
      continue;
    }

    const selfClosing = raw.endsWith('/');
    const body = selfClosing ? raw.slice(0, -1).trim() : raw;
    const match = /^([^\s/]+)([\s\S]*)$/.exec(body);
    if (!match) continue;
    const tag = match[1]!;

    if (current) {
      if (tag === 'br') current.text += '\n';
      if (!selfClosing && tag !== 'br') stack.push({ tag, isBlock: false });
      continue;
    }

    if (BLOCK_TAGS.has(tag)) {
      const attrs = parseAttrs(match[2] ?? '');
      const block: DocBlock = {
        id: attrs.id ?? '',
        text: '',
        isHeading: tag === 'heading' || Boolean(attrs.heading),
      };
      if (selfClosing) {
        blocks.push(block);
      } else {
        current = block;
        stack.push({ tag, isBlock: true });
      }
      continue;
    }

    if (!selfClosing) stack.push({ tag, isBlock: false });
  }

  if (current) blocks.push(current);
  return blocks;
}

function findTagEnd(xml: string, start: number): number {
  let quote = '';
  for (let i = start; i < xml.length; i++) {
    const ch = xml[i]!;
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '\'' || ch === '"') {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:'([^']*)'|"([^"]*)")/g;
  for (let m = re.exec(raw); m; m = re.exec(raw)) {
    attrs[m[1]!] = decodeXml((m[2] ?? m[3])!);
  }
  return attrs;
}

function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g, (all, entity: string) => {
    if (entity.startsWith('#x')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }
    return NAMED_ENTITIES[entity] ?? all;
  });
}

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

function clamp(text: string): string {
  return text.length <= MAX_LABEL ? text : `${text.slice(0, MAX_LABEL - 1)}…`;
}

function clampQuoted(prefix: string, quoted: string): string {
  const full = `${prefix}“${quoted}”`;
  if (full.length <= MAX_LABEL) return full;
  // Keep the closing quote inside the chip budget so truncated labels stay balanced.
  const keep = Math.max(1, MAX_LABEL - prefix.length - 3);
  return `${prefix}“${quoted.slice(0, keep)}…”`;
}
