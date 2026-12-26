import type * as C from '../contracts';

function rawTokens(s: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && cp <= 0x7f) ascii++;
    else nonAscii++;
  }
  return ascii / 4 + nonAscii / 1.5;
}

export function estimateTokens(s: string): number {
  return Math.ceil(rawTokens(s));
}

export function splitBudget(i: {
  setting: number;
  modelContext?: number;
  historyTokens: number;
  fixedTokens: number;
}): { history: number; document: number } {
  const setting = Number.isFinite(i.setting) ? Math.max(0, i.setting) : 0;
  const modelContext =
    typeof i.modelContext === 'number' && Number.isFinite(i.modelContext) && i.modelContext > 0
      ? i.modelContext
      : undefined;
  const total = modelContext ? Math.min(setting, Math.floor(modelContext * 0.6)) : setting;
  const historyCap = Math.min(8000, Math.floor(total * 0.25));
  const history = Math.min(historyCap, Math.max(0, i.historyTokens));
  const document = Math.max(0, total - history - Math.max(0, i.fixedTokens));
  return { history, document };
}

function detectFrontmatterEnd(lines: string[]): number {
  if (lines.length === 0) return 0;
  const first = (lines[0] ?? '').replace(/^\uFEFF/, '');
  if (!/^---\s*$/.test(first)) return 0;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)\s*$/.test(lines[i] ?? '')) return i + 1;
  }
  return 0;
}

function clampRange(r: C.SourceRange | undefined, start: number, end: number): C.SourceRange | null {
  if (!r || typeof r.startLine !== 'number' || typeof r.endLine !== 'number') return null;
  if (!Number.isFinite(r.startLine) || !Number.isFinite(r.endLine)) return null;
  let a = Math.floor(Math.min(r.startLine, r.endLine));
  let b = Math.floor(Math.max(r.startLine, r.endLine));
  if (a < start) a = start;
  if (b > end) b = end;
  if (a > b) return null;
  return { startLine: a, endLine: b };
}

function mergeRanges(ranges: C.SourceRange[]): C.SourceRange[] {
  const sorted = [...ranges].sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const out: C.SourceRange[] = [];
  for (const range of sorted) {
    const last = out[out.length - 1];
    if (last && range.startLine <= last.endLine + 1) {
      last.endLine = Math.max(last.endLine, range.endLine);
    } else {
      out.push({ startLine: range.startLine, endLine: range.endLine });
    }
  }
  return out;
}

export function buildContext(
  doc: C.DocSnapshot,
  focus: C.SourceRange[],
  budget: number,
  opts: { frontmatter: boolean },
): C.BuiltContext {
  const empty: C.BuiltContext = { body: '', includedRanges: [], estimatedTokens: 0, truncated: false };
  if (!doc || doc.kind !== 'markdown' || typeof doc.text !== 'string' || doc.text.length === 0) {
    return empty;
  }

  const lines = doc.text.split(/\r\n|\n|\r/);
  if (lines.length === 0) return empty;

  const frontmatterEnd = opts?.frontmatter ? 0 : detectFrontmatterEnd(lines);
  const availStart = frontmatterEnd + 1;
  const availEnd = lines.length;
  if (availStart > availEnd) return empty;

  const lineString = (n: number): string => `${n}| ${lines[n - 1] ?? ''}`;
  const availStrings: string[] = [];
  for (let n = availStart; n <= availEnd; n++) availStrings.push(lineString(n));
  const fullBody = availStrings.join('\n');
  const fullEstimated = estimateTokens(fullBody);
  const maxBudget = Number.isNaN(budget) ? 0 : Math.max(0, budget);

  if (fullEstimated <= maxBudget) {
    return {
      body: fullBody,
      includedRanges: [{ startLine: availStart, endLine: availEnd }],
      estimatedTokens: fullEstimated,
      truncated: false,
    };
  }

  const rawFocus: C.SourceRange[] = [];
  for (const range of focus ?? []) {
    const clamped = clampRange(range, availStart, availEnd);
    if (clamped) rawFocus.push(clamped);
  }
  if (typeof doc.cursorLine === 'number' && Number.isFinite(doc.cursorLine)) {
    const clamped = clampRange(
      { startLine: doc.cursorLine, endLine: doc.cursorLine },
      availStart,
      availEnd,
    );
    if (clamped) rawFocus.push(clamped);
  }
  const focusRanges = mergeRanges(rawFocus);
  const protectedLines = new Set<number>();
  for (const range of focusRanges) {
    for (let n = range.startLine; n <= range.endLine; n++) protectedLines.add(n);
  }

  const headingLines: number[] = [];
  const headingSeen = new Set<number>();
  if (Array.isArray(doc.headings)) {
    for (const heading of doc.headings) {
      if (!heading || typeof heading.line !== 'number' || !Number.isFinite(heading.line)) continue;
      const line = Math.floor(heading.line);
      if (line < availStart || line > availEnd || headingSeen.has(line)) continue;
      headingSeen.add(line);
      headingLines.push(line);
    }
  }
  headingLines.sort((a, b) => a - b);

  const selected = new Set<number>();
  let rawUsed = 0;
  const lineCost = (n: number): number => rawTokens(lineString(n)) + 0.25;
  const addLine = (n: number): boolean => {
    if (n < availStart || n > availEnd || selected.has(n)) return false;
    selected.add(n);
    rawUsed += lineCost(n);
    return true;
  };

  for (const n of [...protectedLines].sort((a, b) => a - b)) addLine(n);

  for (const n of headingLines) {
    if (selected.has(n)) continue;
    if (Math.ceil(rawUsed + lineCost(n)) <= maxBudget) addLine(n);
  }

  if (focusRanges.length === 0) addLine(availStart);

  let growth: C.SourceRange[] =
    focusRanges.length > 0
      ? focusRanges.map((range) => ({ ...range }))
      : [{ startLine: availStart, endLine: availStart }];

  const expansionOrder: number[] = [];
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const range of growth) {
      let left = range.startLine - 1;
      while (left >= availStart && selected.has(left)) left--;
      if (left >= availStart && Math.ceil(rawUsed + lineCost(left)) <= maxBudget) {
        if (addLine(left)) {
          range.startLine = left;
          expansionOrder.push(left);
          progressed = true;
        }
      }

      let right = range.endLine + 1;
      while (right <= availEnd && selected.has(right)) right++;
      if (right <= availEnd && Math.ceil(rawUsed + lineCost(right)) <= maxBudget) {
        if (addLine(right)) {
          range.endLine = right;
          expansionOrder.push(right);
          progressed = true;
        }
      }
    }
    if (progressed) growth = mergeRanges(growth);
  }

  const assemble = (sel: Set<number>): { body: string; ranges: C.SourceRange[] } => {
    const nums = [...sel].filter((n) => n >= availStart && n <= availEnd).sort((a, b) => a - b);
    if (nums.length === 0) return { body: '', ranges: [] };

    const ranges: C.SourceRange[] = [];
    let start = nums[0]!;
    let prev = start;
    for (let i = 1; i < nums.length; i++) {
      const n = nums[i]!;
      if (n === prev + 1) {
        prev = n;
      } else {
        ranges.push({ startLine: start, endLine: prev });
        start = n;
        prev = n;
      }
    }
    ranges.push({ startLine: start, endLine: prev });

    const parts: string[] = [];
    let next = availStart;
    for (const range of ranges) {
      if (range.startLine > next) {
        parts.push(`… lines ${next}-${range.startLine - 1} omitted …`);
      }
      for (let n = range.startLine; n <= range.endLine; n++) parts.push(lineString(n));
      next = range.endLine + 1;
    }
    if (next <= availEnd) {
      parts.push(`… lines ${next}-${availEnd} omitted …`);
    }
    return { body: parts.join('\n'), ranges };
  };

  let assembled = assemble(selected);
  let estimated = estimateTokens(assembled.body);

  if (estimated > maxBudget) {
    for (let i = expansionOrder.length - 1; i >= 0 && estimated > maxBudget; i--) {
      const line = expansionOrder[i]!;
      if (!selected.delete(line)) continue;
      assembled = assemble(selected);
      estimated = estimateTokens(assembled.body);
    }

    if (estimated > maxBudget) {
      const removable = headingLines.filter(
        (n) =>
          !protectedLines.has(n) &&
          selected.has(n) &&
          !(selected.has(n - 1) && selected.has(n + 1)),
      );
      for (let i = removable.length - 1; i >= 0 && estimated > maxBudget; i--) {
        selected.delete(removable[i]!);
        assembled = assemble(selected);
        estimated = estimateTokens(assembled.body);
      }
    }
  }

  return {
    body: assembled.body,
    includedRanges: assembled.ranges,
    estimatedTokens: estimated,
    truncated: true,
  };
}
