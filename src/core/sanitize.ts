import { disarmDiagram, fenced, fenceOf } from './diagram';
import { LINE_PREFIX, scanClosedRegions } from './regions';
import type { Region } from './regions';

/** Zero-width space: invisible, but it splits any Markdown, HTML or Dataview token it lands in. */
const ZWSP = '\u200B';

/** Fence languages that only select highlighting. Anything else could be a plugin's code block. */
const LANGUAGES = new Set((
  'text txt plaintext plain output console shell sh bash zsh fish powershell ps1 bat cmd '
  + 'js javascript jsx mjs cjs ts typescript tsx json jsonc json5 html xml css scss sass less vue svelte graphql '
  + 'python py python3 pycon r julia jl matlab octave mathematica wolfram latex tex bibtex sql '
  + 'c h cpp c++ cc hpp objc objectivec cs csharp c# java kotlin kt scala groovy swift go golang rust rs zig nim d '
  + 'ruby rb php perl lua haskell hs ocaml ml fsharp f# elixir erlang clojure lisp scheme racket prolog dart '
  + 'fortran pascal ada cobol asm nasm armasm x86asm mips verilog vhdl systemverilog cuda glsl hlsl wgsl '
  + 'yaml yml toml ini properties env csv diff patch markdown md makefile make cmake dockerfile docker nginx nix '
  + 'http regex vim proto protobuf solidity coq lean agda mermaid'
).split(' '));

const BARE_TAG = /<(?:(br)[ \t]*\/?|\/?su[bp])>/iy;
const BARE_TAGS_LINE = /^(?:<(?:br[ \t]*\/?|\/?su[bp])>[ \t]*)+$/i;
const AUTOLINK = /<([a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@:]+@[^\s<>@]+)>/iy;
const TAG_OPEN = /<(?=[A-Za-z/!?])/g;
/** Before a code span: a bare URL that may swallow its backticks, or a strikethrough mark. */
const GLUED = /(?:~|(?:\/\/|www\.|@)\S*)$/i;
/** After a backtick: Dataview's inline JavaScript prefix, possibly on the next line of a quote. */
const INLINE_JS = /`(?=(?:\s|\n[ \t>]*>)*\$=)/g;
const WORD = /[\p{L}\p{N}]/u;

/**
 * Makes model output safe to hand to Obsidian's renderer or to write into a note: no HTML, no
 * images or embeds, no plugin code blocks, no links outside http(s), mailto and headings.
 *
 * What counts is how the *output* parses, and Obsidian may not read an edge case the way
 * scanRegions does. So wherever a second reading is possible, the text is made safe under both.
 */
export function sanitizeMarkdown(md: string): string {
  return new Cleaner(md.replace(/\r\n?/g, '\n')).run();
}

/** Returns the link target in canonical form, or null if it may not be a link. */
export function safeHref(raw: string): string | null {
  // An allowlist on the plain spelling needs no repeated decoding: a target that hides its scheme
  // behind percent escapes or double-encoded entities does not start with an allowed one.
  const href = decodeEntities(raw).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().replace(/ /g, '%20');
  return /^(?:https?:\/\/[^/]|mailto:.|#)/i.test(href) ? href : null;
}

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':', sol: '/', num: '#', tab: '\t', newline: '\n',
};

function decodeEntities(s: string): string {
  return s
    .replace(/&#(?:x([0-9a-f]+)|([0-9]+));?/gi, (_, hex?: string, dec?: string) => {
      const code = hex ? parseInt(hex, 16) : Number(dec);
      return code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&([a-z]+);/gi, (all, name: string) => ENTITIES[name.toLowerCase()] ?? all);
}

interface Bracket { at: number; piece: number; image: boolean }

class Cleaner {
  private readonly regions: Region[];
  private r = 0;                        // next region
  private i = 0;
  private result = '';
  private pieces: string[] = [];        // output since the last fence
  private open: Bracket[] = [];
  private autolinkEnd = -1;
  /**
   * Set when a code span in this paragraph crosses a line or a `|` or touches a URL, or a backtick
   * or dollar sign has no partner. Obsidian could then pair the backticks differently from here on.
   */
  private uncertain = false;

  constructor(private readonly md: string) {
    this.regions = scanClosedRegions(md);
  }

  run(): string {
    while (this.i < this.md.length) {
      const region = this.regions[this.r];
      if (region && region.from <= this.i) {
        this.r++;
        this.region(region);
        this.i = region.to;
      } else {
        this.text();
      }
    }
    this.endGap();
    return this.result;
  }

  private region(region: Region): void {
    const raw = this.md.slice(region.from, region.to);
    if (region.kind === 'fence') {
      this.endGap();
      this.result += this.diagram(region) ?? cleanFence(raw);
    } else if (region.kind === 'code') {
      if (/[\n|]/.test(raw) || GLUED.test(this.md.slice(Math.max(0, region.from - 2000), region.from))) this.uncertain = true;
      this.pieces.push(cleanCode(raw, this.uncertain));
    } else {
      this.pieces.push(cleanMath(raw));
    }
  }

  /** Diagrams are code that runs. Null if this is none, or if there is nothing to take out of it. */
  private diagram(region: Region): string | null {
    const { info, body, prefix } = fenceOf(this.md, region);
    if (info !== 'mermaid') return null;
    const safe = disarmDiagram(body);
    return safe === body ? null : fenced(safe, prefix);
  }

  /** Fence markers and Dataview prefixes that the scanner did not see as such, but Obsidian might. */
  private endGap(): void {
    this.result += this.pieces.join('')
      .replace(
        /^((?:[ \t>]|[-+*][ \t]|\d{1,9}[.)][ \t])*(?:`{3,}|~{3,}))[ \t]*([^\s`][^`\n]*)$/gm,
        (_, marker: string, info: string) => marker + cleanInfo(info).replace(/^mermaid$/i, 'text'),       // nobody has looked into this one
      )
      .replace(INLINE_JS, '`' + ZWSP)
      .replace(/^.*\|.*$/gm, (row) => row.replace(/`(?=[ \t]*=)/g, '`' + ZWSP));
    this.pieces = [];
    this.open = [];
    this.uncertain = false;
  }

  private text(): void {
    const { md, i } = this;
    const ch = md[i]!;
    const next = md[i + 1];
    switch (ch) {
      case '\\':
        if (next === '<') this.emit('&lt;', 2);
        else if (next === undefined || next === '\n') this.emit(ch, 1);
        else this.emit(ch + next, 2);
        break;
      case '<':
        this.lessThan();
        break;
      case '>':
        if (i === this.autolinkEnd) this.emit(WORD.test(next ?? '') ? ' ' : '', 1);
        else this.emit(ch, 1);
        break;
      case '!':
        if (next === '[') {
          // Until the closing bracket says otherwise, the exclamation mark is only punctuation.
          this.open.push({ at: i, piece: this.pieces.length, image: true });
          this.emit('\\![', 2);
        } else {
          this.emit(ch, 1);
        }
        break;
      case '[':
        this.open.push({ at: i, piece: this.pieces.length, image: false });
        this.emit(ch, 1);
        break;
      case ']':
        this.closeBracket();
        break;
      case '%':
        this.emit(next === '%' ? ch + ZWSP : ch, 1);     // %% opens an Obsidian comment
        break;
      case '`':
      case '$':
        this.uncertain = true;
        this.emit(ch, 1);
        break;
      case '\n':
        if (/\n[ \t]*\n/y.test(md.slice(i, i + 200))) {
          this.open = [];
          this.uncertain = false;
        }
        this.emit(ch, 1);
        break;
      default: {
        let end = i + 1;
        const stop = this.regions[this.r]?.from ?? md.length;
        while (end < stop && !'\\<>![]%`$\n'.includes(md[end]!)) end++;
        this.emit(md.slice(i, end), end - i);
      }
    }
  }

  private emit(piece: string, consumed: number): void {
    this.pieces.push(piece);
    this.i += consumed;
  }

  private lessThan(): void {
    const { md, i } = this;
    BARE_TAG.lastIndex = i;
    const tag = BARE_TAG.exec(md);
    if (tag) {
      this.emit((tag[1] ? '<br>' : tag[0]) + (this.opensHtmlBlock() ? ZWSP : ''), tag[0].length);
      return;
    }
    AUTOLINK.lastIndex = i;
    const link = AUTOLINK.exec(md);
    if (link && (safeHref(link[1]!) || !link[1]!.includes(':'))) {
      this.autolinkEnd = i + link[0].length - 1;
      this.emit(md[i - 1] === '<' ? ZWSP : '', 1);
      return;
    }
    this.emit(/[A-Za-z/!?]/.test(md[i + 1] ?? '') ? '&lt;' : '<', 1);
  }

  /** A line with nothing but a tag starts an HTML block, in which a fence below it is not a fence. */
  private opensHtmlBlock(): boolean {
    const from = this.md.lastIndexOf('\n', this.i - 1) + 1;
    const to = this.md.indexOf('\n', this.i);
    if (to < 0 || !LINE_PREFIX.test(this.md.slice(from, this.i).replace(/<[^>]*>/g, ''))) return false;
    const first = from + this.md.slice(from, to).indexOf('<');
    return BARE_TAGS_LINE.test(this.md.slice(first, to));
  }

  private closeBracket(): void {
    const { md, i } = this;
    const open = this.open.pop();
    const next = md[i + 1];
    if (next === '(') {
      this.inlineLink(open);
      return;
    }
    if (open?.image && (next === '[' || md[open.at + 2] === '[')) this.imageToLink(open);
    if (next === ':' && open && !open.image && this.definition(open)) return;
    this.emit(']', 1);
  }

  private imageToLink(open: Bracket): void {
    const bang = this.md[open.at - 1] === '!' ? ZWSP : '';         // `!![x]` must not leave `![x]`
    this.pieces[open.piece] = bang + '[' + (this.i === open.at + 2 ? 'image' : '');
  }

  private inlineLink(open: Bracket | undefined): void {
    const { md, i } = this;
    const target = parseTarget(md, i + 2);
    const inside = target ? this.regionsIn(i, target.end) : 'none';
    const href = target && safeHref(target.dest);
    if (!target || inside === 'cut' || !open) {
      this.emit(href && !open && inside === 'none' ? ']' : ']\\', 1);
      return;
    }
    if (href) {
      if (open.image) this.imageToLink(open);
      const title = inside === 'none' && /^[^<>`[\]\\]+$/.test(target.title) ? ' ' + target.title : '';
      this.emit(`](${formatHref(target, href, inside !== 'none')}${title})`, target.end - i);
    } else {
      // Dropping the brackets must not join their neighbours into something new.
      const first = md[open.at + (open.image ? 2 : 1)]!;
      this.pieces[open.piece] = WORD.test(first) && md[open.at - 1] !== '<' ? '' : ZWSP;
      this.emit(WORD.test(md[i - 1]!) ? '' : ZWSP, target.end - i);
    }
    while (this.regions[this.r] && this.regions[this.r]!.from < this.i) this.r++;
  }

  /** `[ref]: target` at the start of a line. True if handled. */
  private definition(open: Bracket): boolean {
    const { md, i } = this;
    if (md[open.at + 1] === '^') return false;                       // footnote
    if (!LINE_PREFIX.test(md.slice(md.lastIndexOf('\n', open.at) + 1, open.at))) return false;
    let from = i + 2;
    while (/[ \t]/.test(md[from] ?? '')) from++;
    if (md[from] === '\n') while (/[ \t\n]/.test(md[from] ?? '')) from++;
    if (from >= md.length) return false;
    const target = readDestination(md, from);
    const href = target && safeHref(target.dest);
    // If text follows the target this is no definition, and whatever was skipped would come alive.
    if (!target || !href || /[<>`[\]\\]/.test(target.dest) || this.regionsIn(i, target.end) !== 'none') {
      this.emit(']\\:', 2);
      return true;
    }
    this.emit(md.slice(i, from) + formatHref(target, href, false), target.end - i);
    return true;
  }

  /** Whether code or math lies in the range, and whether some of it reaches past the end. */
  private regionsIn(from: number, to: number): 'none' | 'whole' | 'cut' {
    let found: 'none' | 'whole' = 'none';
    for (let r = this.r; r < this.regions.length && this.regions[r]!.from < to; r++) {
      if (this.regions[r]!.from < from) continue;
      if (this.regions[r]!.to > to) return 'cut';
      found = 'whole';
    }
    return found;
  }
}

// ---------------------------------------------------------------------------------------- regions

function cleanInfo(info: string): string {
  const language = info.trim().split(/[\s:{,]/)[0]!;                 // ts:src/a.ts, js{1,3}
  return LANGUAGES.has(language.toLowerCase()) ? language : 'text';
}

function cleanFence(raw: string): string {
  const newline = raw.indexOf('\n');
  const head = newline < 0 ? raw : raw.slice(0, newline);
  const marker = /^(?:`+|~+)/.exec(head)![0];
  const info = head.slice(marker.length).trim();
  return marker + (info && cleanInfo(info)) + (newline < 0 ? '' : raw.slice(newline));
}

function cleanCode(raw: string, uncertain: boolean): string {
  const run = /^`+/.exec(raw)![0];
  let content = raw.slice(run.length, -run.length);
  if (uncertain) {
    content = content.replace(TAG_OPEN, '<' + ZWSP).replace(/!(?=\[)/g, '!' + ZWSP).replace(/\](?=[(:])/g, ']' + ZWSP);
  }
  if (/^(?:\s|\n[ \t>]*>)*\$?=/.test(content)) content = ZWSP + content;            // Dataview's inline prefixes
  return run + content + run;
}

/** TeX ignores the added spaces. Backticks would pair with later ones if this is not math after all. */
function cleanMath(raw: string): string {
  return raw.replace(TAG_OPEN, '< ').replace(/`/g, '‘').replace(/!(?=\[)/g, '! ').replace(/\](?=[(:])/g, '] ')
    .replace(/~(?=~~)/g, '~ ').replace(/%(?=%)/g, '% ');
}

// ---------------------------------------------------------------------------------------- targets

interface Destination { dest: string; end: number; angle: boolean }

function readDestination(md: string, from: number): Destination | null {
  const angle = md[from] === '<';
  let dest = '';
  let depth = 0;
  let i = angle ? from + 1 : from;
  for (; i < md.length; i++) {
    const ch = md[i]!;
    if (angle ? ch === '>' : ch <= ' ') break;
    if (angle && (ch === '\n' || ch === '<')) return null;
    if (ch === '\\' && /[!-/:-@[-`{-~]/.test(md[i + 1] ?? '')) {
      dest += md[++i];
      continue;
    }
    if (!angle && ch === '(' && ++depth > 32) return null;
    if (!angle && ch === ')' && --depth < 0) break;
    dest += ch;
  }
  if (angle ? md[i] !== '>' : depth > 0) return null;
  return { dest, end: angle ? i + 1 : i, angle };
}

/** Reads `target "title")` after `](`. */
function parseTarget(md: string, from: number): (Destination & { title: string }) | null {
  let i = from;
  const spaces = (): boolean => {
    const start = i;
    while (/[ \t\n]/.test(md[i] ?? '')) i++;
    return i > start;
  };
  spaces();
  const target = readDestination(md, i);
  if (!target) return null;
  i = target.end;
  let title = '';
  if (spaces() && /["'(]/.test(md[i] ?? '')) {
    const close = md[i] === '(' ? ')' : md[i]!;
    const start = i++;
    while (i < md.length && i - start < 1000 && md[i] !== close) i += md[i] === '\\' ? 2 : 1;
    if (md[i] !== close) return null;
    title = md.slice(start, ++i);
    spaces();
  }
  if (md[i] !== ')' || /\n[ \t]*\n/.test(md.slice(from, i))) return null;
  return { ...target, title, end: i + 1 };
}

/** Keeps an ordinary URL as written. Otherwise escapes what Markdown could read as syntax. */
function formatHref(target: Destination, href: string, force: boolean): string {
  if (!force && !target.angle && target.dest === href && !/[`<>\\]/.test(href)) return href;
  return href
    .replace(/[`<>\\()"$[\]\s]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))
    .replace(/&(?=#|\w+;)/g, '&amp;');
}
