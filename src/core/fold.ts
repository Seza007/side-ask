const COMBINING_MARK_RE = /\p{M}/u;

/** True when a code point can combine with or reorder behind what precedes it in NFC. */
function joinsPrev(cp: number, ch: string): boolean {
  if (cp < 0x300) return false;
  if (cp >= 0x1161 && cp <= 0x1175) return true; // Hangul Jamo V
  if (cp >= 0x11A8 && cp <= 0x11C2) return true; // Hangul Jamo T
  if (cp === 0x16D67) return true;               // Kirat Rai vowel sign E
  return COMBINING_MARK_RE.test(ch);
}

/**
 * Normalizes `src` to NFC and records the original UTF-16 span of every output code unit.
 * Returns null when `src` is already NFC so callers can stay on their fast path.
 */
export function composeWithMap(src: string): { text: string; starts: number[]; ends: number[] } | null {
  if (src.normalize('NFC') === src) return null;

  const parts: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];

  let i = 0;
  let plainFrom = 0;
  const flushPlain = (to: number): void => {
    if (to <= plainFrom) return;
    parts.push(src.slice(plainFrom, to));
    for (let k = plainFrom; k < to; k++) {
      starts.push(k);
      ends.push(k + 1);
    }
    plainFrom = to;
  };

  while (i < src.length) {
    const start = i;
    const cp = src.codePointAt(i)!;
    const step = cp > 0xFFFF ? 2 : 1;
    let end = i + step;

    // Group following marks and composable jamo with their base so NFC runs per cluster.
    while (end < src.length) {
      if (src.charCodeAt(end) < 0x300) break;
      const nextCp = src.codePointAt(end)!;
      const nextStep = nextCp > 0xFFFF ? 2 : 1;
      const nextCh = nextStep === 2 ? src.slice(end, end + 2) : src[end]!;
      if (joinsPrev(nextCp, nextCh)) {
        end += nextStep;
      } else {
        break;
      }
    }

    if (end - start === step) {
      // No single code point below U+0300 changes under NFC.
      if (cp < 0x300) {
        i = end;
        continue;
      }
      const ch = step === 2 ? src.slice(start, end) : src[start]!;
      const nfc = ch.normalize('NFC');
      if (nfc === ch) {
        i = end;
        continue;
      }
      flushPlain(start);
      parts.push(nfc);
      for (let k = 0; k < nfc.length; k++) {
        starts.push(start);
        ends.push(end);
      }
      i = end;
      plainFrom = end;
      continue;
    }

    flushPlain(start);
    const seg = src.slice(start, end);
    const nfc = seg.normalize('NFC');
    parts.push(nfc);
    if (nfc === seg) {
      for (let k = start; k < end; k++) {
        starts.push(k);
        ends.push(k + 1);
      }
    } else {
      // Every output unit of a changed cluster covers the whole input cluster so slices keep its marks.
      for (let k = 0; k < nfc.length; k++) {
        starts.push(start);
        ends.push(end);
      }
    }
    i = end;
    plainFrom = end;
  }

  flushPlain(src.length);
  return { text: parts.join(''), starts, ends };
}
