import { describe, expect, it } from 'vitest';
import type { DocSnapshot } from '../../src/contracts';
import { splitBlocks } from '../../src/core/blocks';
import { extractCitations } from '../../src/core/citations';
import { sanitizeMarkdown } from '../../src/core/sanitize';
import { citationLabel, splitAtCitations } from '../../src/ui/markdown';

const NONCE = 'k3v9q0zz';
const doc: DocSnapshot = {
  path: 'a.md', title: 'a', kind: 'markdown', hash: 'h', headings: [],
  text: Array.from({ length: 60 }, (_, n) => `line ${n + 1}`).join('\n'),
};

/** What renderFinal hands to Obsidian. */
const pipeline = (text: string) => {
  const { markdown, citations } = extractCitations(text, doc, NONCE, () => null);
  return { sent: sanitizeMarkdown(markdown), citations };
};

describe('final render pipeline', () => {
  it('carries every citation through the sanitizer', () => {
    const { sent, citations } = pipeline('**Bound:**[L42-L48] gives $a < b$ <img src=x> ([L4, L9-L12: "line 9"]).');
    const parts = splitAtCitations(sent, NONCE);
    expect(parts).toEqual(['**Bound:** ', 0, ' gives $a < b$ &lt;img src=x> (', 1, ' ', 2, ').']);
    expect(citations.map((c) => citationLabel(c.range))).toEqual(['L42–48', 'L4', 'L9–12']);
  });

  it('keeps citations inside links, tables and lists', () => {
    for (const text of ['[see [L4]](https://x.y)', '| a |\n|---|\n| [L4] |', '- a\n  - b [L4]', 'Great![L4]']) {
      expect(splitAtCitations(pipeline(text).sent, NONCE), text).toContain(0);
    }
  });

  it('keeps the text of a blocked link and its citation', () => {
    expect(splitAtCitations(pipeline('[see [L4]](file:x)').sent, NONCE)).toEqual(['see ', 0]);
  });
});

describe('splitAtCitations', () => {
  it('returns text without placeholders as it is', () => {
    expect(splitAtCitations('plain', NONCE)).toEqual(['plain']);
    expect(splitAtCitations('', NONCE)).toEqual([]);
  });

  it('ignores placeholders with another nonce', () => {
    expect(splitAtCitations('SIDEASKCITEaaaaaaaaN0END', NONCE)).toEqual(['SIDEASKCITEaaaaaaaaN0END']);
  });

  it('separates neighbours', () => {
    expect(splitAtCitations(`SIDEASKCITE${NONCE}N1ENDSIDEASKCITE${NONCE}N12END`, NONCE)).toEqual([1, 12]);
  });
});

describe('streaming pipeline', () => {
  it('sanitizes each block as well as the whole', () => {
    const md = 'a <b>\n\n```html\n<b>\n\n<i>\n```\n\n![x](https://x.y)\n\n$$ <b> $$\n\n[y](obsidian:x)';
    const { done, tail } = splitBlocks(md);
    expect([...done, tail].map(sanitizeMarkdown).join('\n\n')).toBe(sanitizeMarkdown(md));
  });

  it('shows citations as text', () => {
    expect(sanitizeMarkdown('see [L4] and [L9: "x"]')).toBe('see [L4] and [L9: "x"]');
  });

  it('is safe at every point of the stream', () => {
    const md = 'x ![a](https://x.y/z) `<img src=x>` <img src=x>\n\n```dataviewjs\nevil\n```\n\n$<img src=x>$ [k](javascript:x)';
    for (let n = 0; n <= md.length; n++) {
      const { done, tail } = splitBlocks(md.slice(0, n));
      const outside = [...done, tail].map(sanitizeMarkdown).join('\n\n').replace(/`<img src=x>`/g, '');
      expect(outside, md.slice(0, n)).not.toMatch(/<img|(?<!\\)!\[|dataview\w*js|\]\(javascript/);
    }
  });
});
