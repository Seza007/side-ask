/**
 * Models write formulas as LaTeX. Slides draw UnicodeMath instead (`(a+b)/2`, `x_1^2`), and a document draws
 * LaTeX only in a block of its own, so a formula inside a line becomes plain signs there. A web page gets MathML,
 * which browsers draw without a library. A command that is not known stays as its name.
 */

type Node =
  | { k: 'row'; items: Node[] }
  | { k: 'sign'; text: string }                                        // one sign or letter
  | { k: 'space'; text: string }
  | { k: 'name'; text: string }                                        // sin, lim: upright, with room around it
  | { k: 'text'; text: string }
  | { k: 'frac'; num: Node; den: Node; bare?: boolean }
  | { k: 'script'; base: Node | null; sub?: Node; sup?: Node; stacked?: boolean }
  | { k: 'root'; body: Node; degree?: Node }
  | { k: 'accent'; mark: string; body: Node }                          // a combining sign after the body
  | { k: 'over'; mark: string; body: Node }                            // a bar or brace before the body
  | { k: 'fence'; open: string; close: string; body: Node }
  | { k: 'table'; rows: Node[][]; left: boolean; braced?: boolean };    // `braced`: behind one brace, so that every column starts at its left

const SIGNS: Record<string, string> = Object.fromEntries((
  'alpha α beta β gamma γ delta δ epsilon ϵ varepsilon ε zeta ζ eta η theta θ vartheta ϑ iota ι kappa κ lambda λ mu μ nu ν xi ξ pi π varpi ϖ rho ρ varrho ϱ sigma σ varsigma ς tau τ upsilon υ phi ϕ varphi φ chi χ psi ψ omega ω '
  + 'Gamma Γ Delta Δ Theta Θ Lambda Λ Xi Ξ Pi Π Sigma Σ Upsilon Υ Phi Φ Psi Ψ Omega Ω '
  + 'pm ± mp ∓ times × div ÷ cdot ⋅ ast ∗ star ⋆ circ ∘ bullet ∙ oplus ⊕ ominus ⊖ otimes ⊗ odot ⊙ wedge ∧ land ∧ vee ∨ lor ∨ cap ∩ cup ∪ setminus ∖ '
  + 'le ≤ leq ≤ leqslant ≤ ge ≥ geq ≥ geqslant ≥ ne ≠ neq ≠ ll ≪ gg ≫ approx ≈ equiv ≡ sim ∼ simeq ≃ cong ≅ propto ∝ triangleq ≜ doteq ≐ perp ⊥ parallel ∥ mid ∣ nmid ∤ '
  + 'in ∈ notin ∉ ni ∋ subset ⊂ subseteq ⊆ supset ⊃ supseteq ⊇ emptyset ∅ varnothing ∅ forall ∀ exists ∃ nexists ∄ neg ¬ lnot ¬ therefore ∴ because ∵ '
  + 'to → rightarrow → longrightarrow ⟶ leftarrow ← gets ← longleftarrow ⟵ leftrightarrow ↔ longleftrightarrow ⟷ Rightarrow ⇒ implies ⟹ Longrightarrow ⟹ Leftarrow ⇐ impliedby ⟸ Leftrightarrow ⇔ iff ⟺ mapsto ↦ longmapsto ⟼ uparrow ↑ downarrow ↓ updownarrow ↕ nearrow ↗ searrow ↘ hookrightarrow ↪ rightleftharpoons ⇌ '
  + 'infty ∞ partial ∂ nabla ∇ hbar ℏ ell ℓ Re ℜ Im ℑ aleph ℵ angle ∠ degree ° prime ′ dagger † ddagger ‡ '
  + 'sum ∑ prod ∏ coprod ∐ int ∫ iint ∬ iiint ∭ oint ∮ bigcup ⋃ bigcap ⋂ bigvee ⋁ bigwedge ⋀ bigoplus ⨁ bigotimes ⨂ '
  + 'dots … ldots … cdots ⋯ vdots ⋮ ddots ⋱ dotsc … dotsb ⋯ '
  + 'langle ⟨ rangle ⟩ lfloor ⌊ rfloor ⌋ lceil ⌈ rceil ⌉ lbrace { rbrace } lbrack [ rbrack ] vert | lvert | rvert | Vert ‖ lVert ‖ rVert ‖ backslash \\ '
  + 'square □ blacksquare ■ checkmark ✓ top ⊤ bot ⊥ models ⊨ vdash ⊢ lt < gt > colon : And &'
).split(' ').reduce<[string, string][]>((pairs, word, n, all) => (n % 2 ? pairs : [...pairs, [word, all[n + 1]!]]), []));

const NAMES = new Set('arcsin arccos arctan sinh cosh tanh sin cos tan cot sec csc log ln exp lim max min sup inf det gcd'.split(' '));
const MORE_NAMES = new Set('arg deg dim hom ker Pr limsup liminf coth lg mod'.split(' '));
const ACCENTS: Record<string, string> = {
  hat: '\u0302', widehat: '\u0302', tilde: '\u0303', widetilde: '\u0303', bar: '\u0305', vec: '\u20d7', dot: '\u0307', ddot: '\u0308', check: '\u030c', breve: '\u0306', acute: '\u0301', grave: '\u0300', mathring: '\u030a',
};
const OVERS: Record<string, string> = { overline: '\u00af', underline: '\u2581', overbrace: '\u23de', underbrace: '\u23df' };
const SPACES: Record<string, string> = { ',': '\u2009', ':': '\u2005', '>': '\u2005', ';': '\u2004', ' ': '\u2005', '~': '\u2005', quad: '\u2003', qquad: '\u2003\u2003', enspace: '\u2002', thinspace: '\u2009' };
const TEXTS = new Set(['text', 'textrm', 'textnormal', 'mathrm', 'operatorname', 'textbf', 'textit', 'texttt', 'textsf', 'mathsf', 'mathtt', 'mbox', 'hbox', 'rm']);
const IGNORED = new Set(['limits', 'nolimits', 'displaystyle', 'textstyle', 'scriptstyle', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr', 'biggl', 'biggr', 'Biggl', 'Biggr', 'middle', 'nonumber', 'notag', '!', 'hline', 'centering', 'allowbreak', 'mathstrut', 'strut', 'mathop', 'mathbin', 'mathrel', 'boxed', 'fbox', 'ensuremath', 'left.', 'right.']);
const DROPPED = new Set(['label', 'phantom', 'hphantom', 'vphantom', 'color', 'textcolor', 'hspace', 'vspace', 'mspace']);
const STYLED: Record<string, Partial<Record<'A' | 'a' | '0', number>> & { own?: Record<string, string> }> = {
  mathbf: { A: 0x1d400, a: 0x1d41a, 0: 0x1d7ce }, boldsymbol: { A: 0x1d400, a: 0x1d41a, 0: 0x1d7ce }, bm: { A: 0x1d400, a: 0x1d41a, 0: 0x1d7ce },
  mathbb: { A: 0x1d538, a: 0x1d552, 0: 0x1d7d8, own: { C: 'ℂ', H: 'ℍ', N: 'ℕ', P: 'ℙ', Q: 'ℚ', R: 'ℝ', Z: 'ℤ' } },
  mathcal: { A: 0x1d49c, own: { B: 'ℬ', E: 'ℰ', F: 'ℱ', H: 'ℋ', I: 'ℐ', L: 'ℒ', M: 'ℳ', R: 'ℛ' } },
  mathfrak: { A: 0x1d504, a: 0x1d51e, own: { C: 'ℭ', H: 'ℌ', I: 'ℑ', R: 'ℜ', Z: 'ℨ' } },
};
STYLED.mathscr = STYLED.mathcal!;
const TABLES: Record<string, [string, string]> = {
  matrix: ['', ''], pmatrix: ['(', ')'], bmatrix: ['[', ']'], Bmatrix: ['{', '}'], vmatrix: ['|', '|'], Vmatrix: ['‖', '‖'], smallmatrix: ['', ''], array: ['', ''], cases: ['{', ''], rcases: ['', '}'],
  aligned: ['', ''], align: ['', ''], 'align*': ['', ''], alignedat: ['', ''], split: ['', ''], gathered: ['', ''], gather: ['', ''], 'gather*': ['', ''], equation: ['', ''], 'equation*': ['', ''], eqnarray: ['', ''], 'eqnarray*': ['', ''],
};
const CENTERED = /matrix|array/;
const MAX_DEPTH = 40;

class Parser {
  private at = 0;
  private depth = 0;
  constructor(private readonly tokens: string[]) {}

  /** Reads up to one of `ends`, which is left in place. */
  row(...ends: string[]): Node {
    const items: Node[] = [];
    if (++this.depth > MAX_DEPTH) throw new Error('This formula is nested too deeply.');
    while (this.at < this.tokens.length && !ends.includes(this.tokens[this.at]!)) {
      const node = this.scripted(items);
      if (node) items.push(node);
    }
    this.depth--;
    return items.length === 1 ? items[0]! : { k: 'row', items };
  }

  private scripted(items: Node[]): Node | null {
    const token = this.tokens[this.at]!;
    if (token === '^' || token === '_' || token === "'") {
      const base = items.pop() ?? null;
      const node = base?.k === 'script' && !base.stacked ? base : { k: 'script' as const, base };
      this.at++;
      if (token === "'") {
        let marks = '′';
        while (this.tokens[this.at] === "'") { marks += '′'; this.at++; }
        const prime: Node = { k: 'sign', text: marks };
        node.sup = node.sup ? { k: 'row', items: [node.sup, prime] } : prime;
      } else {
        const part = this.argument();
        const side = token === '^' ? 'sup' : 'sub';
        node[side] = node[side] ? { k: 'row', items: [node[side]!, part] } : part;
      }
      return node;
    }
    return this.single();
  }

  private argument(): Node {
    this.blanks();
    if (this.tokens[this.at] === undefined) return { k: 'row', items: [] };
    return this.single() ?? { k: 'row', items: [] };
  }

  private blanks(): void {
    while (this.tokens[this.at] === ' ') this.at++;
  }

  /** The words between braces as they are. */
  private raw(): string {
    this.blanks();
    if (this.tokens[this.at] !== '{') return this.tokens[this.at++] ?? '';
    let depth = 0, text = '';
    do {
      const token = this.tokens[this.at++]!;
      if (token === '{') { if (depth++) text += token; }
      else if (token === '}') { if (--depth) text += token; }
      else text += token.startsWith('\\') && token.length === 2 && !/[A-Za-z]/.test(token[1]!) ? token[1] : token;
    } while (depth > 0 && this.at < this.tokens.length);
    return text;
  }

  private bracket(): string {
    this.blanks();
    const token = this.tokens[this.at++] ?? '.';
    if (token === '.') return '';
    if (token === '\\|') return '‖';
    if (token.startsWith('\\')) return SIGNS[token.slice(1)] ?? token.slice(1);
    return token;
  }

  private single(): Node | null {
    const token = this.tokens[this.at++]!;
    if (token === '{') {
      const body = this.row('}');
      this.at++;
      return body;
    }
    if (token === '}' || token === ' ' || token === '&' || token === '$') return null;
    if (token === '~') return { k: 'space', text: SPACES['~']! };
    if (!token.startsWith('\\')) return { k: 'sign', text: token };
    const name = token.slice(1);
    if (name === '\\' || name === 'newline') {
      if (this.tokens[this.at] === '[') while (this.at < this.tokens.length && this.tokens[this.at++] !== ']') { /* the extra room */ }
      return { k: 'space', text: '\u2003' };
    }
    if (SPACES[name]) return { k: 'space', text: SPACES[name] };
    if (NAMES.has(name)) return { k: 'name', text: name };
    if (MORE_NAMES.has(name)) return { k: 'text', text: name };
    if (IGNORED.has(name)) return null;
    if (DROPPED.has(name)) {
      this.raw();
      return name === 'textcolor' ? this.argument() : null;
    }
    if (name === 'operatorname' && this.tokens[this.at] === '*') this.at++;
    if (TEXTS.has(name)) {
      const text = name === 'rm' ? '' : this.raw();
      if (NAMES.has(text)) return { k: 'name', text };
      return /[\\^_{]/.test(text) && name !== 'text' ? parse(text) : text ? { k: 'text', text: text.replace(/\$/g, '') } : null;
    }
    if (STYLED[name]) return styled(this.argument(), STYLED[name]);
    if (name === 'mathit' || name === 'mathnormal') return this.argument();
    if (ACCENTS[name]) {
      const body = this.argument();
      return size(body) > 1 && (name === 'bar') ? { k: 'over', mark: OVERS.overline!, body } : { k: 'accent', mark: ACCENTS[name], body };
    }
    if (OVERS[name]) return { k: 'over', mark: OVERS[name], body: this.argument() };
    if (/^[dtc]?frac$/.test(name)) return { k: 'frac', num: this.argument(), den: this.argument() };
    if (/^[dt]?binom$/.test(name)) return { k: 'fence', open: '(', close: ')', body: { k: 'frac', num: this.argument(), den: this.argument(), bare: true } };
    if (name === 'sqrt') {
      this.blanks();
      if (this.tokens[this.at] !== '[') return { k: 'root', body: this.argument() };
      this.at++;
      const degree = this.row(']');
      this.at++;
      return { k: 'root', degree, body: this.argument() };
    }
    if (name === 'overset' || name === 'stackrel') {
      const sup = this.argument();
      return { k: 'script', base: this.argument(), sup, stacked: true };
    }
    if (name === 'underset') {
      const sub = this.argument();
      return { k: 'script', base: this.argument(), sub, stacked: true };
    }
    if (name === 'xrightarrow' || name === 'xleftarrow') return { k: 'script', base: { k: 'sign', text: name === 'xrightarrow' ? '→' : '←' }, sup: this.argument(), stacked: true };
    if (name === 'pmod' || name === 'bmod') return name === 'bmod' ? { k: 'text', text: ' mod ' } : { k: 'fence', open: '(', close: ')', body: { k: 'row', items: [{ k: 'text', text: 'mod ' }, this.argument()] } };
    if (name === 'tag') return { k: 'row', items: [{ k: 'space', text: '\u2003' }, { k: 'text', text: `(${this.raw()})` }] };
    if (name === 'not') {
      const next = this.argument();
      return next.k === 'sign' ? { k: 'sign', text: next.text === '=' ? '≠' : `${next.text}\u0338` } : next;
    }
    if (name === 'left') {
      const open = this.bracket();
      const body = this.row('\\right');
      this.at++;
      return { k: 'fence', open, close: this.at <= this.tokens.length ? this.bracket() : '', body };
    }
    if (name === 'right') { this.bracket(); return null; }
    if (name === 'begin') return this.table(this.raw());
    if (name === 'end') { this.raw(); return null; }
    if (name === '|') return { k: 'sign', text: '‖' };
    if (SIGNS[name]) return { k: 'sign', text: SIGNS[name] };
    return /^[A-Za-z]+$/.test(name) ? { k: 'text', text: name } : { k: 'sign', text: name };
  }

  private table(kind: string): Node {
    if (kind === 'array' || kind === 'alignedat') this.raw();
    const rows: Node[][] = [[]];
    for (;;) {
      const cell = this.row('&', '\\\\', '\\end', '\\cr');
      rows.at(-1)!.push(cell);
      const end = this.tokens[this.at++];
      if (end === '\\\\' || end === '\\cr') {
        if (this.tokens[this.at] === '[') while (this.at < this.tokens.length && this.tokens[this.at++] !== ']') { /* the extra room */ }
        rows.push([]);
      } else if (end !== '&') {
        if (end !== undefined) this.raw();
        break;
      }
    }
    if (rows.length > 1 && rows.at(-1)!.every((cell) => size(cell) === 0)) rows.pop();
    const [open, close] = TABLES[kind] ?? ['', ''];
    const body: Node = rows.length === 1 && rows[0]!.length === 1 ? rows[0]![0]! : { k: 'table', rows, left: !CENTERED.test(kind), ...(kind.endsWith('cases') && { braced: true }) };
    return open || close ? { k: 'fence', open, close, body } : body;
  }
}

function parse(latex: string): Node {
  const tokens = latex.replace(/(?<!\\)%.*$/gm, '').match(/\\[A-Za-z]+|\\.|\s+|./gsu) ?? [];
  return new Parser(tokens.map((token) => (/^\s/.test(token) ? ' ' : token))).row();
}

function size(node: Node): number {
  return node.k === 'row' ? node.items.reduce((sum, item) => sum + size(item), 0) : node.k === 'text' ? node.text.length : node.k === 'space' ? 0 : 1;
}

function styled(node: Node, style: (typeof STYLED)[string]): Node {
  if (node.k === 'row') return { k: 'row', items: node.items.map((item) => styled(item, style)) };
  if (node.k !== 'sign') return node;
  const { text } = node;
  const first = /^[A-Z]$/.test(text) ? 'A' : /^[a-z]$/.test(text) ? 'a' : /^[0-9]$/.test(text) ? '0' : null;
  const start = first && style[first];
  const drawn = style.own?.[text] ?? (start ? String.fromCodePoint(start + text.charCodeAt(0) - first!.charCodeAt(0)) : text);
  return { k: 'sign', text: drawn };
}

// ------------------------------------------------------------------------------------- UnicodeMath

/**
 * Readers of UnicodeMath differ. The one of Open Artifacts 0.36 knows fractions, scripts, roots, large operators,
 * brackets that match and `■` tables, and every later one knows them too, so nothing else is used: accents, single
 * braces and signs with a meaning of their own go into quotes, where they are drawn as they are.
 */
const NEEDS_QUOTES = /["/&@_^\\\u00a6\u252c\u2534\u2592\u25a0\u2588\u221a-\u221c\u00af\u2581\u23de\u23df]/;
/** Marks that are gone from the result: brackets that belong to the notation, and the ends of a script and a fraction. */
const OPEN = '\u0003', CLOSE = '\u0004', SCRIPT_END = '\u0001', PRODUCT_END = '\u0002';
/** What can follow a script without becoming a part of it. */
const ENDS_SCRIPT = /[\s+\-−=<>≤≥≠≈≡±∓×÷·⋅→←↔⇒⇐⇔∈∉⊂⊃⊆⊇∪∩,;:!|)\]}⌋⌉⟩\u0004&@/_^]/;
const BRACKETS: Record<string, string> = { '(': ')', '[': ']', '{': '}', '⌊': '⌋', '⌈': '⌉', '⟨': '⟩' };
const CLOSERS = new Set(Object.values(BRACKETS));

const quote = (text: string): string => `"${text.replace(/"/g, '”').replace(/^ | $/g, '\u00a0')}"`;
const unmark = (text: string): string => text.replace(/[\u0001\u0002]/g, '');
const inside = (text: string): string => OPEN + unmark(text).trim() + CLOSE;

/** `a` and `b` side by side, with a space where a reader would otherwise join them. */
function join(a: string, b: string): string {
  if (!a || !b) return a + b;
  const last = a.at(-1)!;
  const isName = /^[a-z]{2}/.test(b);
  const next = b.replace(/^\u0002/, '')[0]!;
  if (last === SCRIPT_END) return a.slice(0, -1) + (ENDS_SCRIPT.test(next) ? '' : ' ') + b;
  if (last === PRODUCT_END) return `${a.slice(0, -1)} ${b.replace(/^\u0002/, '')}`;
  if (b.startsWith(PRODUCT_END)) return `${a} ${b.slice(1)}`;
  if (isName && /[\p{L}\p{N}]/u.test(last)) return `${a} ${b}`;
  return a + b;
}

/** Puts brackets without a partner into quotes, as in `[0, 1)`. */
function quoteLoose(text: string): string {
  const signs = [...text];
  const open: number[] = [];
  const loose = new Set<number>();
  let isQuoted = false;
  signs.forEach((sign, n) => {
    if (sign === '"') isQuoted = !isQuoted;
    if (isQuoted) return;
    if (sign === OPEN || BRACKETS[sign]) open.push(n);
    else if (sign === CLOSE) while (open.length > 0 && signs[open.at(-1)!] !== OPEN) loose.add(open.pop()!);
    if (sign === CLOSE) open.pop();
    else if (CLOSERS.has(sign)) {
      // Only brackets of the same group can be partners.
      let at = open.length - 1;
      while (at >= 0 && signs[open[at]!] !== OPEN && BRACKETS[signs[open[at]!]!] !== sign) at--;
      if (at >= 0 && signs[open[at]!] === OPEN) at = -1;
      if (at < 0) loose.add(n);
      else for (const place of open.splice(at).slice(1)) loose.add(place);
    }
  });
  for (const at of open) loose.add(at);
  return signs.map((sign, n) => (loose.has(n) ? quote(sign) : sign)).join('');
}

function slides(node: Node): string {
  switch (node.k) {
    case 'row': return node.items.reduce((line, item) => join(line, slides(item)), '');
    case 'sign': return NEEDS_QUOTES.test(node.text) ? quote(node.text) : node.text;
    case 'space': return quote(node.text);
    case 'name': return `${node.text} `;
    case 'text': return node.text.trim() ? quote(node.text) : quote('\u2005');
    case 'frac': {
      if (node.bare) return `■${OPEN}${unmark(slides(node.num))}@${unmark(slides(node.den))}${CLOSE}`;
      return `${PRODUCT_END}${inside(slides(node.num))}/${inside(slides(node.den))}${PRODUCT_END}`;
    }
    case 'script': {
      const { base, sub, sup } = node;
      const isOne = base && ['sign', 'fence', 'text', 'name', 'accent', 'root'].includes(base.k);
      const text = base ? unmark(slides(base)).trim() : '';
      const script = (part: Node): string => {
        const words = unmark(slides(part)).trim();
        return /^[\p{L}\p{N}]$/u.test(words) ? words : inside(words);
      };
      return `${isOne || !base ? text : `(${text})`}${sub ? `_${script(sub)}` : ''}${sup ? `^${script(sup)}` : ''}${SCRIPT_END}`;
    }
    case 'root': return node.degree ? `√${OPEN}${unmark(slides(node.degree)).trim()}&${unmark(slides(node.body)).trim()}${CLOSE}` : `√${inside(slides(node.body))}`;
    case 'accent': return marked(node.body, node.mark);
    case 'over': return node.mark === OVERS.overline ? marked(node.body, '\u0305') : `(${unmark(slides(node.body))})`;
    case 'fence': {
      const body = unmark(slides(node.body));
      if (node.body.k === 'table' && (node.open === '{') !== (node.close === '}')) return braced(node.body.rows, node.open === '{');
      return `${node.open}${body}${node.close}`;
    }
    case 'table': return table(node.rows);
  }
}

const table = (rows: Node[][]): string => `■${OPEN}${rows.map((cells) => cells.map((cell) => unmark(slides(cell)).trim()).join('&')).join('@')}${CLOSE}`;

/** Rows behind one brace, which is drawn piece by piece in a column of its own. */
function braced(rows: Node[][], isLeft: boolean): string {
  const signs = isLeft ? ['⎧', '⎨', '⎩', '⎰', '⎱', '⎪'] : ['⎫', '⎬', '⎭', '⎱', '⎰', '⎪'];
  const last = rows.length - 1;
  if (last <= 0) return `${isLeft ? '"{"' : ''}${table(rows)}${isLeft ? '' : '"}"'}`;
  return table(rows.map((cells, n) => {
    const piece = last === 1 ? signs[3 + n]! : n === 0 ? signs[0]! : n === last ? signs[2]! : n === Math.floor(last / 2) ? signs[1]! : signs[5]!;
    const brace: Node = { k: 'text', text: piece };
    return isLeft ? [brace, ...cells] : [...cells, brace];
  }));
}

/** A letter with its accent, or words with a bar over each of their signs. */
function marked(body: Node, mark: string): string {
  const text = plain(body).trim();
  const drawn = [...text].map((sign) => (sign === ' ' ? sign : sign + mark)).join('').normalize('NFC');
  if (/^\p{L}$/u.test(drawn)) return drawn;
  return [...text].length === 1 || (mark === '\u0305' && text.length <= 24) ? quote(drawn) : `(${unmark(slides(body))})`;
}

/** The formula as a slide takes it. Still to be escaped for HTML. */
export function toUnicodeMath(latex: string): string {
  return quoteLoose(unmark(slides(parse(latex)))).replaceAll(OPEN, '(').replaceAll(CLOSE, ')').replace(/ {2,}/g, ' ').trim();
}

// ------------------------------------------------------------------------------------------ plain text

const UP: Record<string, string> = pairs('0⁰1¹2²3³4⁴5⁵6⁶7⁷8⁸9⁹+⁺-⁻−⁻=⁼(⁽)⁾aᵃbᵇcᶜdᵈeᵉfᶠgᵍhʰiⁱjʲkᵏlˡmᵐnⁿoᵒpᵖrʳsˢtᵗuᵘvᵛwʷxˣyʸzᶻTᵀNᴺ∗*′′ ');
const DOWN: Record<string, string> = pairs('0₀1₁2₂3₃4₄5₅6₆7₇8₈9₉+₊-₋−₋=₌(₍)₎aₐeₑhₕiᵢjⱼkₖlₗmₘnₙoₒpₚrᵣsₛtₜuᵤvᵥxₓ');

function pairs(text: string): Record<string, string> {
  const signs = [...text];
  return Object.fromEntries(signs.flatMap((sign, n) => (n % 2 || signs[n + 1] === undefined ? [] : [[sign, signs[n + 1]!]])));
}

function small(node: Node, set: Record<string, string>, mark: string): string {
  const text = plain(node).trim().replace(/ ([^\p{L}\p{N}]) /gu, '$1').replace(/^([−+±]) /, '$1');
  if ([...text].every((sign) => Object.hasOwn(set, sign))) return [...text].map((sign) => set[sign]).join('');
  return [...text].length === 1 ? mark + text : `${mark}(${text})`;
}
/** Letters of a mathematical alphabet are missing from many fonts. */
const ordinary = (sign: string): string => sign.replace(/[\u{1d400}-\u{1d7ff}]/gu, (letter) => letter.normalize('NFKC'));
const isLarge = (node: Node | null | undefined): boolean => node?.k === 'sign' && /^[\u220f-\u2211\u222b-\u2230\u22c0-\u22c3\u2a01\u2a02]$/.test(node.text);
const stands = (node: Node | undefined): boolean => !node || node.k === 'space' || (node.k === 'sign' && !/^[\p{L}\p{N}]/u.test(node.text));
const side = (node: Node): string => (size(node) > 1 && node.k === 'row' ? `(${plain(node)})` : plain(node));

function plain(node: Node): string {
  switch (node.k) {
    case 'row': return node.items.map((item, n) => (item.k === 'frac' && !(stands(node.items[n - 1]) && stands(node.items[n + 1])) ? `(${plain(item)})` : plain(item))).join('');
    case 'sign': return /^[=<>≤≥≠≈≡→⇒⟹⇔⟺∈+±−]$/.test(node.text) ? ` ${node.text} ` : node.text === ',' ? ', ' : node.text === '-' ? '−' : ordinary(node.text);
    case 'space': return ' ';
    case 'name': return `${node.text} `;
    case 'text': return node.text;
    case 'frac': return node.bare ? `${plain(node.num)} choose ${plain(node.den)}` : `${side(node.num)}/${side(node.den)}`;
    case 'script': return (node.base ? plain(node.base).trimEnd() : '') + (node.sub ? small(node.sub, DOWN, '_') : '') + (node.sup ? small(node.sup, UP, '^') : '') + (isLarge(node.base) || node.base?.k === 'name' ? ' ' : '');
    case 'root': return `${node.degree ? small(node.degree, UP, '') : ''}√${side(node.body)}`;
    case 'accent': return side(node.body) + (node.mark === ACCENTS.vec ? '' : node.mark);
    case 'over': return node.mark === '\u00af' && size(node.body) === 1 ? `${plain(node.body)}\u0305` : side(node.body);
    case 'fence': return `${node.open}${plain(node.body)}${node.close}`;
    case 'table': return node.rows.map((cells) => cells.map(plain).join(' ')).join('; ');
  }
}

/** The formula as signs that any text can hold. */
export function toPlainMath(latex: string): string {
  return plain(parse(latex)).replace(/ {2,}/g, ' ').replace(/([([{⟨|]) /g, '$1').replace(/ ([)\]},⟩])/g, '$1').replace(/^ ([−+±]) /, '$1').replace(/([([/^=,] ?) ?([−+±]) (?=\S)/g, '$1$2').trim();
}

// ----------------------------------------------------------------------------------------- MathML

/** Accents of LaTeX as MathML wants them: a sign of its own over the body. */
const OVER_SIGNS: Record<string, string> = {
  '\u0302': 'ˆ', '\u0303': '˜', '\u0305': '‾', '\u20d7': '→', '\u0307': '˙', '\u0308': '¨', '\u030c': 'ˇ', '\u0306': '˘', '\u0301': '´', '\u0300': '`', '\u030a': '˚',
};
const LIMIT_NAMES = new Set(['lim', 'max', 'min', 'sup', 'inf', 'det', 'gcd']);
/** Signs that stay as high as a letter, although MathML would stretch them. */
const STIFF = /^[()[\]{}|‖/⌊⌋⌈⌉⟨⟩]$/;
/** A letter of this kind stands for something that is put in later. */
const HOLE = /^[\ue000-\uf8ff]$/;

const escapeXml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const mrow = (inner: string, count: number): string => (count === 1 ? inner : `<mrow>${inner}</mrow>`);

function sign(text: string): string {
  if (HOLE.test(text) || /^\p{N}$/u.test(text)) return `<mn>${text}</mn>`;
  // One letter alone would be drawn in italics, which is not wanted for capital Greek ones and the like.
  if (/^[\p{Lu}]$/u.test(text) && /^\p{Script=Greek}$/u.test(text)) return `<mi mathvariant="normal">${text}</mi>`;
  if (/^[∞∅ℏ∂∇…⋯⋮⋱°]$/u.test(text)) return `<mi mathvariant="normal">${text}</mi>`;
  if (/^\p{L}\p{M}*$/u.test(text)) return `<mi>${text}</mi>`;
  const drawn = escapeXml(text === '-' ? '−' : text === '*' ? '∗' : text);
  if (STIFF.test(text)) return `<mo stretchy="false"${/^[|‖/]$/.test(text) ? ' lspace="0" rspace="0"' : ''}>${drawn}</mo>`;
  return text === '.' ? `<mo lspace="0" rspace="0">.</mo>` : `<mo>${drawn}</mo>`;
}

function elements(node: Node): string[] {
  if (node.k !== 'row') return [element(node)];
  const out: string[] = [];
  let number = '';
  const flush = (): void => { if (number) out.push(`<mn>${number}</mn>`); number = ''; };
  node.items.forEach((item, n) => {
    const next = node.items[n + 1];
    // The digits of a number belong together, with the point between them.
    if (item.k === 'sign' && (/^\d$/.test(item.text) || (item.text === '.' && number && next?.k === 'sign' && /^\d$/.test(next.text)))) { number += item.text; return; }
    if (number && item.k === 'script' && item.base?.k === 'sign' && /^\d$/.test(item.base.text)) {
      out.push(scripts(`<mn>${number}${item.base.text}</mn>`, item));
      number = '';
      return;
    }
    flush();
    if (item.k === 'row') out.push(...elements(item)); else out.push(element(item));
  });
  flush();
  return out;
}

function group(node: Node | null): string {
  if (!node) return '<mrow></mrow>';
  const parts = elements(node);
  return mrow(parts.join(''), parts.length);
}

function scripts(base: string, { base: of, sub, sup, stacked }: Extract<Node, { k: 'script' }>): string {
  const inner = of?.k === 'script' && of.stacked ? of.base : of;
  const isOver = stacked || inner?.k === 'over' || (inner?.k === 'sign' && /^[∏∐∑⋀-⋃⨁⨂]$/u.test(inner.text)) || (inner?.k === 'name' && LIMIT_NAMES.has(inner.text));
  const [both, low, high] = isOver ? ['munderover', 'munder', 'mover'] : ['msubsup', 'msub', 'msup'];
  if (sub && sup) return `<${both}>${base}${group(sub)}${group(sup)}</${both}>`;
  const tag = sub ? low : high;
  return `<${tag}>${base}${group(sub ?? sup ?? null)}</${tag}>`;
}

const fence = (mark: string): string => (mark ? `<mo stretchy="true">${escapeXml(mark)}</mo>` : '');

function element(node: Node): string {
  switch (node.k) {
    case 'row': return group(node);
    case 'sign': return sign(node.text);
    case 'space': return `<mspace width="${({ '\u2009': 0.17, '\u2005': 0.22, '\u2004': 0.28, '\u2002': 0.5, '\u2003': 1, '\u2003\u2003': 2 } as Record<string, number>)[node.text] ?? 0.22}em"></mspace>`;
    // The space is what stands between a function and its argument.
    case 'name': return `<mrow><mi>${node.text}</mi><mspace width="0.17em"></mspace></mrow>`;
    case 'text': return `<mtext>${escapeXml(node.text).replace(/^ | $/g, '\u00a0')}</mtext>`;
    case 'frac': return `<mfrac${node.bare ? ' linethickness="0"' : ''}>${group(node.num)}${group(node.den)}</mfrac>`;
    case 'script': return scripts(node.base?.k === 'name' ? `<mi>${node.base.text}</mi>` : group(node.base), node);
    case 'root': return node.degree ? `<mroot>${group(node.body)}${group(node.degree)}</mroot>` : `<msqrt>${elements(node.body).join('')}</msqrt>`;
    case 'accent': return `<mover accent="true">${group(node.body)}<mo stretchy="${size(node.body) > 1}">${OVER_SIGNS[node.mark] ?? node.mark}</mo></mover>`;
    case 'over': {
      const tag = node.mark === OVERS.underline || node.mark === OVERS.underbrace ? 'munder' : 'mover';
      const mark = node.mark === OVERS.overline ? '‾' : node.mark === OVERS.underline ? '_' : node.mark;
      return `<${tag}>${group(node.body)}<mo stretchy="true">${mark}</mo></${tag}>`;
    }
    case 'fence': return `<mrow>${fence(node.open)}${elements(node.body).join('')}${fence(node.close)}</mrow>`;
    case 'table': {
      const place = (column: number): string => (!node.left ? '' : ` style="text-align:${node.rows.some((row) => row.length > 1) && column % 2 === 0 && !node.braced ? 'right' : 'left'}"`);
      return `<mtable>${node.rows.map((cells) => `<mtr>${cells.map((cell, n) => `<mtd${place(n)}>${elements(cell).join('')}</mtd>`).join('')}</mtr>`).join('')}</mtable>`;
    }
  }
}

/** The formula as elements that a browser draws by itself. */
export function toMathML(latex: string, isBlock: boolean): { attributes: string; inner: string } {
  const isLarge = isBlock || /^\s*\\displaystyle\b/.test(latex);
  const parts = elements(parse(latex));
  return { attributes: isBlock ? ' display="block"' : isLarge ? ' displaystyle="true"' : '', inner: mrow(parts.join(''), parts.length) };
}

// ------------------------------------------------------------------------------------------- in a text

/** As in Obsidian: no space inside the dollars, and no digit after the last one, so that prices stay. */
const MATH = /\\\$|\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$(?![\s$])((?:\\.|[^$\\\n])+?)(?<!\s)\$(?!\d)/g;

/** Hands every formula of a text to `draw`, and returns the text with what came back. */
export function replaceMath(text: string, draw: (latex: string, isBlock: boolean) => string): string {
  return text.replace(MATH, (all, dollars?: string, brackets?: string, round?: string, inline?: string) => {
    const block = dollars ?? brackets;
    const latex = block ?? round ?? inline;
    if (latex === undefined) return all === '\\$' ? '$' : all;
    try {
      return draw(latex.trim(), block !== undefined);
    } catch {
      return all;
    }
  });
}
