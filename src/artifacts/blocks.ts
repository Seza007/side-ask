/**
 * How a model hands over files in plain text, so that every model can do it, with tools or without: a line
 * `@@<code> <name> <argument>` starts a block, and the next such line ends it. The code is new for every
 * request, so nothing that stands in a note can look like one.
 */

export interface Block { name: string; arg: string; body: string }

/** What a model is told about the sources of a note, which stand in the material. */
export const SOURCE_RULE = '- Elements <source> in the material are pages and files that the user has added to the note. Take from them what the note lacks. Where you do, name the source by its name, and link it to the address in "from" if that is a web address. Where a source and the note disagree, say so. Name no source that is not there.';

/** Every name that a block can have. */
const NAMES = new Set(['outline', 'css', 'slide', 'say', 'done', 'remove', 'order', 'title', 'body', 'part', 'after', 'page', 'find', 'with']);

export class BlockReader {
  /** What the model wrote before its first block. */
  lead = '';
  private rest = '';
  private block: { name: string; arg: string; lines: string[] } | null = null;
  private readonly marker: RegExp;

  /** `usual` is the block that is meant when a model leaves its name out and starts with the id or number. */
  constructor(code: string, private readonly usual: 'slide' | 'part' | 'page' = 'slide') {
    // Some models put the line in bold, in a list or in a quote.
    this.marker = new RegExp(`^[\\s>*_\`#-]*@@\\s*${code}[\\s:]+([a-z\\d][\\w-]*)[\\s:]*(.*?)[\\s*_\`]*$`, 'i');
  }

  /** The blocks that are complete now. */
  push(delta: string): Block[] {
    this.rest += delta;
    const lines = this.rest.split('\n');
    this.rest = lines.pop()!;
    return lines.flatMap((line) => this.line(line));
  }

  /** The last block. `isCut` if the answer broke off, so that it is not whole. */
  end(isCut = false): Block[] {
    const blocks = this.rest ? this.line(this.rest) : [];
    this.rest = '';
    if (!isCut) blocks.push(...this.close());
    this.block = null;
    return blocks;
  }

  /** The name and argument of the block that is being written. */
  get current(): { name: string; arg: string } | null {
    return this.block && { name: this.block.name, arg: this.block.arg };
  }

  /** The block that is being written, up to the last whole line. */
  get open(): { name: string; text: string } | null {
    return this.block && { name: this.block.name, text: this.block.lines.map((line) => `${line}\n`).join('') };
  }

  private line(line: string): Block[] {
    const found = this.marker.exec(line);
    if (!found) {
      if (this.block) this.block.lines.push(line);
      else this.lead += `${line}\n`;
      return [];
    }
    const blocks = this.close();
    const [, name = '', arg = ''] = found;
    this.block = NAMES.has(name.toLowerCase()) ? { name: name.toLowerCase(), arg: arg.trim(), lines: [] } : { name: this.usual, arg: `${name} ${arg}`.trim(), lines: [] };
    return blocks;
  }

  private close(): Block[] {
    const { block } = this;
    this.block = null;
    if (!block) return [];
    const body = unfence(block.lines.join('\n'));
    // The last line sometimes comes without its mark.
    return [{ name: block.name, arg: block.arg, body: block.name === 'say' ? body.replace(/\n\s*(?:@@\S*\s*)?done\W*$/i, '') : body }];
  }
}

/** Takes off a code fence around the whole. */
export function unfence(text: string): string {
  const trimmed = text.replace(/^\s*\n|\s+$/g, '');
  const fence = /^\s*(`{3,}|~{3,})[^\n`]*\n([\s\S]*?)\n?\s*\1\s*$/.exec(trimmed);
  // Two fences in a row are content, not a wrapper.
  return fence && !fence[2]!.split('\n').some((line) => line.trim().startsWith(fence[1]!)) ? fence[2]! : trimmed;
}
