export interface Region {
  kind: 'fence' | 'code' | 'math-inline' | 'math-block';
  from: number;
  to: number;
  closed: boolean;
  info?: string;
}

/**
 * Finds code and math. `from` is the first delimiter character and `to` is just past the last one.
 *
 * Fences follow CommonMark's container rules (block quotes, list items, lazy paragraph lines),
 * because the sanitizer leaves fence content alone: calling something a fence that the renderer
 * does not would let raw HTML through.
 */
export function scanRegions(md: string): Region[] {
  return scan(md, true);
}

/**
 * As scanRegions, but a `$$` that is never closed is ordinary text instead of math to the end.
 * One stray `$$` must not hide the rest of an answer from the sanitizer and the citation parser.
 */
export function scanClosedRegions(md: string): Region[] {
  return scan(md, false);
}

/** Matches what may stand before the first content of a line: indentation, quote and list markers. */
export const LINE_PREFIX = /^(?:[ \t>]|[-+*][ \t]|\d{1,9}[.)][ \t])*$/;

interface Container {
  quote: boolean;
  indent: number;                       // list item: columns its content is indented by
  empty: boolean;                       // list item with no content yet
}

interface Cursor { pos: number; col: number }

interface Line {
  /** The line starts a new block, so inline spans cannot run into it. */
  starts: boolean;
  heading: boolean;
  fence?: { at: number; marker: string; info: string };
  containers: Container[];
  para: boolean;                        // a paragraph is open after this line
}

function scan(md: string, openMath: boolean): Region[] {
  const regions: Region[] = [];
  let containers: Container[] = [];
  let para = false;
  let inlineFrom = 0;                   // start of text not yet scanned for spans
  let pos = 0;

  /** Scans pending text up to `end`. True if display math ran past it and moved the scanner on. */
  const flush = (end: number): boolean => {
    const reached = scanInline(md, inlineFrom, end, regions, openMath);
    inlineFrom = reached;
    if (reached <= end) return false;
    pos = lineEnd(md, reached) + 1;
    para = true;
    return true;
  };

  while (pos < md.length) {
    const end = lineEnd(md, pos);
    const line = readLine(md, pos, contentEnd(md, pos, end), containers, para);
    if (line.starts && flush(pos)) continue;
    containers = line.containers;
    para = line.para;

    if (line.fence) {
      const { at, marker, info } = line.fence;
      const close = findFenceEnd(md, end + 1, containers, marker);
      regions.push({ kind: 'fence', from: at, to: close.to, closed: close.closed, info });
      pos = close.next;
      inlineFrom = Math.min(close.next, md.length);
      continue;
    }
    if (line.heading && flush(end)) continue;
    pos = end + 1;
  }
  flush(md.length);
  return regions;
}

function lineEnd(md: string, pos: number): number {
  const at = md.indexOf('\n', pos);
  return at < 0 ? md.length : at;
}

function contentEnd(md: string, start: number, end: number): number {
  return end > start && md[end - 1] === '\r' ? end - 1 : end;
}

// ---------------------------------------------------------------------------------------- blocks

/** Columns of white space at the cursor, and the position of the first character after it. */
function indentAt(md: string, cur: Cursor, end: number): { cols: number; pos: number } {
  let { pos, col } = cur;
  for (; pos < end; pos++) {
    if (md[pos] === ' ') col++;
    else if (md[pos] === '\t') col += 4 - (col % 4);
    else break;
  }
  return { cols: col - cur.col, pos };
}

/** Consumes columns. A partly used tab stays under the cursor; `col` records what is left of it. */
function skipColumns(md: string, cur: Cursor, columns: number): void {
  const target = cur.col + columns;
  while (cur.col < target) {
    const next = md[cur.pos] === '\t' ? cur.col + 4 - (cur.col % 4) : cur.col + 1;
    if (next > target) {
      cur.col = target;
      return;
    }
    cur.col = next;
    cur.pos++;
  }
}

function enterQuote(md: string, cur: Cursor, indent: { cols: number; pos: number }): void {
  cur.pos = indent.pos + 1;
  cur.col += indent.cols + 1;
  if (md[cur.pos] === ' ' || md[cur.pos] === '\t') skipColumns(md, cur, 1);
}

/** Moves the cursor through the containers this line continues and returns how many those are. */
function matchContainers(md: string, cur: Cursor, end: number, containers: Container[]): number {
  let matched = 0;
  for (const c of containers) {
    const indent = indentAt(md, cur, end);
    const blank = indent.pos >= end;
    if (c.quote) {
      if (blank || indent.cols > 3 || md[indent.pos] !== '>') break;
      enterQuote(md, cur, indent);
    } else if (blank) {
      if (c.empty) break;
    } else if (indent.cols >= c.indent) {
      skipColumns(md, cur, c.indent);
    } else {
      break;
    }
    matched++;
  }
  return matched;
}

const FENCE = /^(?:(`{3,})([^`]*)|(~{3,})(.*))$/;
const HEADING = /^#{1,6}(?:[ \t]|$)/;
const RULE = /^(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$/;
const SETEXT = /^(?:=+|-+)[ \t]*$/;
const LIST_ITEM = /^(?:[-+*]|(\d{1,9})[.)])(?=[ \t]|$)/;

function readLine(md: string, start: number, end: number, open: Container[], para: boolean): Line {
  const cur: Cursor = { pos: start, col: 0 };
  const matched = matchContainers(md, cur, end, open);
  const all = matched === open.length;
  const containers = open.slice(0, matched);
  let opened = false;

  for (;;) {
    const indent = indentAt(md, cur, end);
    if (indent.pos >= end) return { starts: true, heading: false, containers, para: false };

    const continues = para && !opened;  // the line may belong to the paragraph above
    if (indent.cols > 3) {
      if (continues) return { starts: false, heading: false, containers: open, para: true };
      return { starts: true, heading: false, containers: filled(containers), para: false };
    }

    const rest = md.slice(indent.pos, end);
    if (rest[0] === '>') {
      enterQuote(md, cur, indent);
      containers.push({ quote: true, indent: 0, empty: false });
      opened = true;
      continue;
    }

    const fence = FENCE.exec(rest);
    if (fence) {
      const marker = fence[1] ?? fence[3] ?? '';
      const info = (fence[2] ?? fence[4] ?? '').trim().split(/\s/)[0] ?? '';
      return {
        starts: true, heading: false, para: false, containers: filled(containers),
        fence: { at: indent.pos, marker, info },
      };
    }
    if (HEADING.test(rest)) {
      return { starts: true, heading: true, containers: filled(containers), para: false };
    }
    if (RULE.test(rest) || (continues && all && SETEXT.test(rest))) {
      return { starts: true, heading: false, containers: filled(containers), para: false };
    }

    const item = LIST_ITEM.exec(rest);
    if (item) {
      const marker = item[0].length;
      const after: Cursor = { pos: indent.pos + marker, col: cur.col + indent.cols + marker };
      const gap = indentAt(md, after, end);
      const empty = gap.pos >= end;
      const interrupts = !empty && (item[1] === undefined || Number(item[1]) === 1);
      if (!(continues && all) || interrupts) {
        const pad = empty || gap.cols > 4 ? 1 : gap.cols;
        if (!empty) skipColumns(md, after, pad);
        cur.pos = after.pos;
        cur.col = after.col;
        containers.push({ quote: false, indent: indent.cols + marker + pad, empty });
        opened = true;
        continue;
      }
    }

    if (continues && !all) return { starts: false, heading: false, containers: open, para: true };
    return { starts: !continues, heading: false, containers: filled(containers), para: true };
  }
}

function filled(containers: Container[]): Container[] {
  return containers.map((c) => (c.empty ? { ...c, empty: false } : c));
}

function findFenceEnd(
  md: string, start: number, containers: Container[], marker: string,
): { to: number; next: number; closed: boolean } {
  let to = Math.min(contentEnd(md, 0, start - 1), md.length);
  let pos = start;
  while (pos < md.length) {
    const end = lineEnd(md, pos);
    const stop = contentEnd(md, pos, end);
    const cur: Cursor = { pos, col: 0 };
    // The quote or list item around the fence ended, and the fence with it.
    if (matchContainers(md, cur, stop, containers) < containers.length) return { to, next: pos, closed: true };
    to = stop;
    const indent = indentAt(md, cur, stop);
    if (indent.cols <= 3) {
      const run = runLength(md, indent.pos, marker[0]!);
      if (run >= marker.length && indentAt(md, { pos: indent.pos + run, col: 0 }, stop).pos >= stop) {
        return { to, next: end + 1, closed: true };
      }
    }
    pos = end + 1;
  }
  return { to: md.length, next: md.length, closed: false };
}

// ---------------------------------------------------------------------------------------- spans

function runLength(md: string, at: number, ch: string): number {
  let n = 0;
  while (md[at + n] === ch) n++;
  return n;
}

/** Returns `end`, or a later position when display math that starts here ends beyond it. */
function scanInline(md: string, from: number, end: number, out: Region[], openMath: boolean): number {
  const unclosed = new Set<number>();   // backtick run lengths with no partner in the rest of this text
  let reached = end;
  let i = from;
  while (i < end) {
    const ch = md[i];
    if (ch === '\\') {
      i += 2;
    } else if (ch === '`') {
      const run = runLength(md, i, '`');
      const close = unclosed.has(run) ? -1 : findBackticks(md, i + run, end, run);
      if (close < 0) {
        unclosed.add(run);
        i += run;
      } else {
        out.push({ kind: 'code', from: i, to: close + run, closed: true });
        i = close + run;
      }
    } else if (ch === '$' && md[i + 1] === '$') {
      const region = displayMath(md, i, openMath);
      if (region) {
        out.push(region);
        reached = Math.max(end, region.to);
      }
      i = region ? region.to : i + 2;
    } else if (ch === '$') {
      const close = findInlineMathEnd(md, i + 1, end);
      if (close >= 0) out.push({ kind: 'math-inline', from: i, to: close + 1, closed: true });
      i = close >= 0 ? close + 1 : i + 1;
    } else {
      i++;
    }
  }
  return reached;
}

function findBackticks(md: string, from: number, end: number, run: number): number {
  let i = md.indexOf('`', from);
  while (i >= 0 && i < end) {
    const n = runLength(md, i, '`');
    if (n === run) return i;
    i = md.indexOf('`', i + n);
  }
  return -1;
}

/** Pandoc's rule: no space inside either delimiter, no digit after the closing one, no `$` between. */
function findInlineMathEnd(md: string, from: number, end: number): number {
  if (from >= end || /\s/.test(md[from]!)) return -1;
  for (let i = from; i < end; i++) {
    if (md[i] === '\\') i++;
    else if (md[i] === '$') return /\s/.test(md[i - 1]!) || /\d/.test(md[i + 1] ?? '') ? -1 : i;
  }
  return -1;
}

/** `$$` at the start of a line may hold blank lines. Inside a sentence it may not. */
function displayMath(md: string, at: number, openMath: boolean): Region | null {
  const atLineStart = LINE_PREFIX.test(md.slice(md.lastIndexOf('\n', at - 1) + 1, at));
  let limit = md.length;
  if (!atLineStart) {
    const blank = /\n[ \t\r]*\n/g;
    blank.lastIndex = at;
    limit = blank.exec(md)?.index ?? md.length;
  }
  for (let i = at + 2; i < limit; i++) {
    if (md[i] === '\\') i++;
    else if (md[i] === '$' && md[i + 1] === '$') return { kind: 'math-block', from: at, to: i + 2, closed: true };
  }
  if (!openMath || limit < md.length) return null;
  return { kind: 'math-block', from: at, to: md.length, closed: false };
}
