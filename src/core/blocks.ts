import { scanRegions } from './regions';

const LIST_ITEM = /^[ \t>]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const INDENTED = /^(?: {2,}|\t)/;
/** What has arrived of the last line could still turn into a list item. */
const MAYBE_LIST_ITEM = /^[ \t]*(?:[-+*]|\d{1,9}[.)]?)?$/;

/**
 * Splits streamed Markdown on blank lines. `done` blocks will not change when more text arrives;
 * `tail` may. Code, math and loose lists are never cut. Blank lines between blocks are dropped.
 */
export function splitBlocks(md: string): { done: string[]; tail: string } {
  const regions = scanRegions(md);
  const done: string[] = [];
  let r = 0;
  let blockFrom = -1;                   // -1: between blocks
  let blockTo = 0;                      // end of the block's last line with content
  let gap = false;                      // a blank line has followed that content
  let inList = false;

  for (let pos = 0; pos < md.length;) {
    const newline = md.indexOf('\n', pos);
    const end = newline < 0 ? md.length : newline;
    const line = md.slice(pos, end);
    while (r < regions.length && regions[r]!.to <= pos) r++;
    const region = regions[r];
    const inside = region !== undefined && region.from < pos;

    if (!inside && line.trim() === '') {
      if (blockFrom >= 0 && newline >= 0) gap = true;
    } else {
      if (gap) {
        const continuesList = inList
          && (INDENTED.test(line) || LIST_ITEM.test(line) || (newline < 0 && MAYBE_LIST_ITEM.test(line)));
        if (!continuesList) {
          done.push(md.slice(blockFrom, blockTo));
          blockFrom = -1;
          inList = false;
        }
        gap = false;
      }
      if (blockFrom < 0) blockFrom = pos;
      blockTo = end;
      if (!inside) {
        if (LIST_ITEM.test(line)) inList = true;
        else if (HEADING.test(line)) inList = false;
      }
    }
    pos = end + 1;
  }

  if (blockFrom < 0) return { done, tail: '' };
  if (gap && !inList) {
    done.push(md.slice(blockFrom, blockTo));
    return { done, tail: '' };
  }
  return { done, tail: md.slice(blockFrom) };
}
