import type * as C from '../contracts';
import { composeWithMap } from './fold';

interface LineIndex {
  starts: number[];
  ends: number[];
}

interface NormalizedMap {
  norm: string;
  starts: number[];
  ends: number[];
}

interface TokenSpan {
  token: string;
  from: number;
  to: number;
}

const STRIP_MARKS = new Set(['*', '_', '`', '~', '\\', '[', ']']);
const MIN_DICE_SCORE = 0.6;
// Keep combining marks attached so they do not split a word into two tokens.
const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu;

function buildLineIndex(doc: string): LineIndex {
  const starts: number[] = [0];
  const ends: number[] = [];
  for (let i = 0; i < doc.length; i++) {
    if (doc[i] === '\n') {
      ends.push(i);
      starts.push(i + 1);
    }
  }
  ends.push(doc.length);
  return { starts, ends };
}

function lineOfOffset(index: LineIndex, offset: number): number {
  const { starts } = index;
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (starts[mid]! <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hi + 1;
}

function clampLine(line: number, lineCount: number): number {
  if (line < 1) return 1;
  if (line > lineCount) return lineCount;
  return line;
}

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\v' || ch === '\f';
}

function isHeadingPrefix(src: string, at: number): boolean {
  let i = at;
  while (i < src.length && src[i] === '#') i++;
  if (i === at) return false;
  if (i >= src.length) return true;
  const next = src[i]!;
  return next === ' ' || next === '\t' || next === '\n' || next === '\r';
}

function mapCodeUnit(ch: string): string {
  switch (ch) {
    case '\u2018': // ‘
    case '\u2019': // ’
      return "'";
    case '\u201C': // “
    case '\u201D': // ”
    case '\u201E': // „
      return '"';
    case '\u2013': // –
    case '\u2014': // —
      return '-';
    default:
      return ch.toLowerCase();
  }
}

function normalizeWithMap(src: string, knownNfc = false): NormalizedMap {
  const nfc = knownNfc ? null : composeWithMap(src);
  const input = nfc ? nfc.text : src;
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];

  let atLineStart = true;
  let pendingSpaceStart = -1;
  let pendingSpaceEnd = -1;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const origStart = nfc ? nfc.starts[i]! : i;
    const origEnd = nfc ? nfc.ends[i]! : i + 1;

    if (ch === '\n') {
      atLineStart = true;
      if (chars.length > 0) {
        if (pendingSpaceStart === -1) pendingSpaceStart = origStart;
        pendingSpaceEnd = origEnd;
      }
      continue;
    }

    if (atLineStart) {
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        if (chars.length > 0) {
          if (pendingSpaceStart === -1) pendingSpaceStart = origStart;
          pendingSpaceEnd = origEnd;
        }
        continue;
      }
      if (ch === '>') {
        continue;
      }
      if (ch === '#' && isHeadingPrefix(input, i)) {
        while (i + 1 < input.length && input[i + 1] === '#') i++;
        continue;
      }
      atLineStart = false;
    }

    if (isWhitespace(ch)) {
      if (chars.length > 0) {
        if (pendingSpaceStart === -1) pendingSpaceStart = origStart;
        pendingSpaceEnd = origEnd;
      }
      continue;
    }

    if (STRIP_MARKS.has(ch)) {
      continue;
    }

    if (pendingSpaceStart !== -1) {
      chars.push(' ');
      starts.push(pendingSpaceStart);
      ends.push(pendingSpaceEnd);
      pendingSpaceStart = -1;
      pendingSpaceEnd = -1;
    }

    const mapped = mapCodeUnit(ch);
    for (let j = 0; j < mapped.length; j++) {
      chars.push(mapped[j]!);
      starts.push(origStart);
      ends.push(origEnd);
    }
  }

  return { norm: chars.join(''), starts, ends };
}

function tokenizeNormalized(norm: string): string[] {
  const matches = norm.match(TOKEN_RE);
  return matches ?? [];
}

function tokenizeWithOffsets(src: string, baseOffset: number, knownNfc = false): TokenSpan[] {
  const mapped = normalizeWithMap(src, knownNfc);
  const spans: TokenSpan[] = [];
  const re = new RegExp(TOKEN_RE.source, TOKEN_RE.flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(mapped.norm)) !== null) {
    const startIdx = m.index;
    const endIdx = startIdx + m[0].length;
    spans.push({
      token: m[0],
      from: baseOffset + mapped.starts[startIdx]!,
      to: baseOffset + mapped.ends[endIdx - 1]!,
    });
  }
  return spans;
}

function countTokens(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const t of tokens) {
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return counts;
}

function multisetDice(
  queryCounts: Map<string, number>,
  queryLen: number,
  windowCounts: Map<string, number>,
  windowLen: number,
): number {
  if (queryLen === 0 || windowLen === 0) return 0;
  let intersection = 0;
  for (const [tok, qCount] of queryCounts) {
    const wCount = windowCounts.get(tok);
    if (wCount !== undefined) {
      intersection += qCount < wCount ? qCount : wCount;
    }
  }
  return (2 * intersection) / (queryLen + windowLen);
}

function trimLineRangeOffsets(
  doc: string,
  lineIndex: LineIndex,
  startLine: number,
  endLine: number,
): { from: number; to: number } {
  let from = lineIndex.starts[startLine - 1]!;
  let to = lineIndex.ends[endLine - 1]!;
  while (from < to && isWhitespace(doc[from]!)) from++;
  while (to > from && isWhitespace(doc[to - 1]!)) to--;
  return { from, to };
}

function makeResult(
  lineIndex: LineIndex,
  from: number,
  to: number,
  score: number,
): C.LocateResult {
  const startLine = lineOfOffset(lineIndex, from);
  const endLine = to > from ? lineOfOffset(lineIndex, to - 1) : startLine;
  return {
    from,
    to,
    range: { startLine, endLine },
    score,
  };
}

function step1HintedMatch(
  text: string,
  normQuery: string,
  hint: C.SourceRange,
  doc: string,
  lineIndex: LineIndex,
  docIsNfc: boolean,
): C.LocateResult | null {
  const lineCount = lineIndex.starts.length;
  const rawStart = Math.min(hint.startLine, hint.endLine);
  const rawEnd = Math.max(hint.startLine, hint.endLine);
  const startLine = clampLine(rawStart, lineCount);
  const endLine = clampLine(rawEnd, lineCount);

  const hintFrom = lineIndex.starts[startLine - 1]!;
  const hintTo = lineIndex.ends[endLine - 1]!;
  const hintSlice = doc.slice(hintFrom, hintTo);

  const exactIdx = hintSlice.indexOf(text);
  if (exactIdx !== -1) {
    const from = hintFrom + exactIdx;
    return makeResult(lineIndex, from, from + text.length, 1);
  }

  if (normQuery.length > 0) {
    const normHint = normalizeWithMap(hintSlice, docIsNfc);
    const normIdx = normHint.norm.indexOf(normQuery);
    if (normIdx !== -1) {
      const from = hintFrom + normHint.starts[normIdx]!;
      const to = hintFrom + normHint.ends[normIdx + normQuery.length - 1]!;
      return makeResult(lineIndex, from, to, 1);
    }
  }

  return null;
}

function step2NormalizedSearch(
  text: string,
  normQuery: string,
  hint: C.SourceRange | undefined,
  doc: string,
  lineIndex: LineIndex,
  docIsNfc: boolean,
): C.LocateResult | null {
  if (normQuery.length === 0) return null;

  const normDoc = normalizeWithMap(doc, docIsNfc);
  const lineCount = lineIndex.starts.length;
  const targetLine = hint ? clampLine(hint.startLine, lineCount) : undefined;

  let best: C.LocateResult | null = null;
  let bestDist = Infinity;

  let pos = 0;
  while (true) {
    const idx = normDoc.norm.indexOf(normQuery, pos);
    if (idx === -1) break;

    const from = normDoc.starts[idx]!;
    const to = normDoc.ends[idx + normQuery.length - 1]!;
    const score = doc.slice(from, to) === text ? 1 : 0.99;
    const candidate = makeResult(lineIndex, from, to, score);

    if (targetLine === undefined) {
      return candidate;
    }

    const dist = Math.abs(candidate.range.startLine - targetLine);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
      if (dist === 0) break;
    }

    pos = idx + 1;
  }

  return best;
}

function step3SlidingWindow(
  text: string,
  normQuery: string,
  hint: C.SourceRange | undefined,
  doc: string,
  lineIndex: LineIndex,
  docIsNfc: boolean,
): C.LocateResult | null {
  const queryTokens = tokenizeNormalized(normQuery);
  if (queryTokens.length === 0) return null;

  const queryCounts = countTokens(queryTokens);
  const qLen = queryTokens.length;
  const lineCount = lineIndex.starts.length;
  const targetLine = hint ? clampLine(hint.startLine, lineCount) : undefined;

  const lineTokens: string[][] = new Array(lineCount);
  for (let i = 0; i < lineCount; i++) {
    const lineText = doc.slice(lineIndex.starts[i]!, lineIndex.ends[i]!);
    lineTokens[i] = tokenizeNormalized(normalizeWithMap(lineText, docIsNfc).norm);
  }

  const queryLineCount = Math.max(1, text.trim().split('\n').length);
  const minW = Math.max(1, Math.floor(queryLineCount * 0.5));
  const maxW = Math.min(lineCount, queryLineCount + Math.max(2, Math.ceil(queryLineCount * 0.5)));

  let best: C.LocateResult | null = null;
  let bestScore = -1;
  let bestDist = Infinity;

  const consider = (candidate: C.LocateResult): void => {
    if (candidate.score < MIN_DICE_SCORE) return;
    const dist = targetLine !== undefined ? Math.abs(candidate.range.startLine - targetLine) : 0;
    if (candidate.score > bestScore + 1e-9) {
      bestScore = candidate.score;
      bestDist = dist;
      best = candidate;
    } else if (Math.abs(candidate.score - bestScore) <= 1e-9 && targetLine !== undefined && dist < bestDist) {
      bestScore = candidate.score;
      bestDist = dist;
      best = candidate;
    }
  };

  for (let w = minW; w <= maxW; w++) {
    const windowCounts = new Map<string, number>();
    let windowLen = 0;

    for (let i = 0; i < w; i++) {
      for (const tok of lineTokens[i]!) {
        windowCounts.set(tok, (windowCounts.get(tok) ?? 0) + 1);
        windowLen++;
      }
    }

    for (let startIdx = 0; startIdx <= lineCount - w; startIdx++) {
      const endIdx = startIdx + w - 1;

      if (lineTokens[startIdx]!.length > 0 && lineTokens[endIdx]!.length > 0 && windowLen > 0) {
        const score = multisetDice(queryCounts, qLen, windowCounts, windowLen);
        if (score >= MIN_DICE_SCORE) {
          const { from, to } = trimLineRangeOffsets(doc, lineIndex, startIdx + 1, endIdx + 1);
          if (from < to) {
            consider(makeResult(lineIndex, from, to, score));
          }
        }
      }

      if (startIdx < lineCount - w) {
        for (const tok of lineTokens[startIdx]!) {
          const next = windowCounts.get(tok)! - 1;
          if (next === 0) windowCounts.delete(tok);
          else windowCounts.set(tok, next);
          windowLen--;
        }
        for (const tok of lineTokens[startIdx + w]!) {
          windowCounts.set(tok, (windowCounts.get(tok) ?? 0) + 1);
          windowLen++;
        }
      }
    }
  }

  // Handle a short query inside a much longer single-line paragraph.
  const minLineInter = Math.ceil(0.3 * qLen);
  const minSubTokens = Math.max(1, Math.floor(qLen * 0.6));
  const maxSubTokens = Math.ceil(qLen * 1.4);

  for (let i = 0; i < lineCount; i++) {
    const tokens = lineTokens[i]!;
    if (tokens.length <= qLen * 1.4) continue;

    const lCounts = countTokens(tokens);
    let lineInter = 0;
    for (const [tok, qCount] of queryCounts) {
      const wCount = lCounts.get(tok);
      if (wCount !== undefined) lineInter += qCount < wCount ? qCount : wCount;
    }
    if (lineInter < minLineInter) continue;

    const lineStart = lineIndex.starts[i]!;
    const spans = tokenizeWithOffsets(doc.slice(lineStart, lineIndex.ends[i]!), lineStart, docIsNfc);
    const upperW = Math.min(spans.length, maxSubTokens);

    for (let sw = minSubTokens; sw <= upperW; sw++) {
      const subCounts = new Map<string, number>();
      for (let k = 0; k < sw; k++) {
        const tok = spans[k]!.token;
        subCounts.set(tok, (subCounts.get(tok) ?? 0) + 1);
      }

      for (let s = 0; s <= spans.length - sw; s++) {
        const score = multisetDice(queryCounts, qLen, subCounts, sw);
        if (score >= MIN_DICE_SCORE) {
          const from = spans[s]!.from;
          const to = spans[s + sw - 1]!.to;
          consider(makeResult(lineIndex, from, to, score));
        }
        if (s < spans.length - sw) {
          const outTok = spans[s]!.token;
          const next = subCounts.get(outTok)! - 1;
          if (next === 0) subCounts.delete(outTok);
          else subCounts.set(outTok, next);

          const inTok = spans[s + sw]!.token;
          subCounts.set(inTok, (subCounts.get(inTok) ?? 0) + 1);
        }
      }
    }
  }

  return best;
}

export const locate: C.LocateFn = (text, hint, doc) => {
  if (!text || text.trim().length === 0 || !doc || doc.length === 0) {
    return null;
  }

  const lineIndex = buildLineIndex(doc);
  const normQuery = normalizeWithMap(text).norm;
  // Check NFC once for the whole doc so per-line normalization skips the check when already NFC.
  const docIsNfc = doc.normalize('NFC') === doc;

  if (hint !== undefined) {
    const hinted = step1HintedMatch(text, normQuery, hint, doc, lineIndex, docIsNfc);
    if (hinted !== null) return hinted;
  }

  const exactNorm = step2NormalizedSearch(text, normQuery, hint, doc, lineIndex, docIsNfc);
  if (exactNorm !== null) return exactNorm;

  return step3SlidingWindow(text, normQuery, hint, doc, lineIndex, docIsNfc);
};
