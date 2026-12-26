import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { newNonce } from '../core/ids';
import { BlockReader } from './blocks';
import type { Block } from './blocks';
import { alignBlocks, diffBlocks, docSystem, foldStep, fromDocMarkdown, listKindName, reviseDocSystem, splitBlocks, toDocMarkdown } from './docs';
import type { BlockShape, BlockSpan } from './docs';
import { applyEdits, findPage, isWholePage, joinPage, lintPage, PAGE, pageFile, pageSource, pageSystem, rawFormula, revisePageSystem, unfinishedPage } from './page';
import type { Edit } from './page';
import { cleanSlide, CSS, DECK, deckSystem, firstCss, jsonFile, newIndex, parseOutline, readChange, reviseSystem, slidePath, slug } from './slides';
import type { DeckIndex, Outline } from './slides';

/** Lets a model make or change a deck, a document or an interactive page. What it writes appears in the open page piece by piece. */

export type MakeStep =
  | { step: 'thinking' }
  | { step: 'writing'; what: string; done: number; total: number }
  | { step: 'checking' }
  | { step: 'fixing'; count: number }
  /** Before the model starts, sources are read or looked for. `text` is a whole sentence. */
  | { step: 'gathering'; text: string };

export interface MakerDeps {
  /** Calls a tool of Open Artifacts in the session that owns the artifact. */
  tool(name: string, args: Record<string, unknown>): Promise<any>;
  /** One question to the model. Rejects if it fails. `cut`: the answer broke off at a limit of the model. */
  ask(prompt: { system: string; user: string }, onText: (delta: string) => void): Promise<{ cut: boolean }>;
  onStep(step: MakeStep): void;
  signal: AbortSignal;
  now?(): Date;
}

export interface Picture { number: number; name: string; file: string }
export interface MakeInput { url: string; request: string; material: string; pictures: Picture[] }
/** `context` is what the page says about the place that the request is about. */
export interface ChangeInput { url: string; request: string; context?: string; material?: string }
export interface Made { title?: string; say: string; problems: string[]; changed: boolean }

interface Finding { file: string; level: 'error' | 'warning' | 'layout'; text: string }

const MAX_CONTINUES = 3;
const MAX_FIXES = 2;
/** More slides than this are not all sent with a change. */
const MAX_SLIDES_CHARS = 140_000;
/** An unfinished page is shown again after this time at the earliest. */
const SHOW_MS = 4_000;
/** The pane next to a note is about this wide. */
const LOOK = { width: 560, height: 900 };

const inTag = (tag: string, text: string): string => `<${tag}>\n${text.replace(new RegExp(`</?(?:${tag}|request)\\b`, 'gi'), (found) => found.replace('<', '&lt;')).trim()}\n</${tag}>`;

export class Maker {
  constructor(private readonly deps: MakerDeps) {}

  // ----------------------------------------------------------------------------------------- slides

  async makeDeck(input: MakeInput): Promise<Made> {
    const { deps } = this;
    const code = newNonce();
    const system = deckSystem(code);
    const pictures = await this.upload(input);
    const base = [input.material && inTag('material', input.material), pictureList(input.pictures), inTag('request', input.request)].filter(Boolean).join('\n\n');

    let outline: Outline | null = null;
    let css = '';
    let say = '';
    const written = new Map<string, string>();
    const problems = new Map<string, string>();
    const early: Block[] = [];

    const slide = async (block: Block): Promise<void> => {
      const first = block.arg.split(/\s+/)[0]?.replace(/[`'"]/g, '') ?? '';
      const wanted = outline!.slides.find(({ id }) => id.toLowerCase() === first.toLowerCase())?.id ?? (slug(first) || `slide-${written.size + 1}`);
      if (!outline!.slides.some(({ id }) => id === wanted)) {
        outline!.slides.push({ id: wanted, title: heading(block.body) || wanted });
        await this.write({ [DECK]: jsonFile(this.index(outline!)) }, input.url);
      }
      const clean = cleanSlide(wanted, block.body, pictures);
      if ('problem' in clean) { problems.set(wanted, clean.problem); return; }
      await this.write({ [slidePath(wanted)]: clean.html }, input.url);
      written.set(wanted, clean.html);
      problems.delete(wanted);
    };
    const start = async (found: Outline): Promise<void> => {
      outline = found;
      css = firstCss(found);
      await this.write({ [DECK]: jsonFile(this.index(found)), [CSS]: css }, input.url);
    };
    const take = async (block: Block): Promise<void> => {
      if (block.name === 'outline' && !outline) {
        const found = parseOutline(block.body);
        if (found.slides.length > 0) await start(found);
      } else if (block.name === 'css' && outline && block.body.trim()) {
        css = firstCss(outline, block.body);
        await this.write({ [CSS]: css }, input.url);
      } else if (block.name === 'slide') {
        if (outline) await slide(block); else early.push(block);
      } else if (block.name === 'say') say = block.body.trim();
    };
    const step = (current: { name: string; arg: string } | null): void => {
      const name = current?.name === 'slide' ? outline?.slides.find(({ id }) => id === current.arg.split(/\s+/)[0])?.title ?? current.arg : null;
      if (name !== null) deps.onStep({ step: 'writing', what: name, done: written.size, total: Math.max(outline?.slides.length ?? 0, written.size + 1) });
    };

    let result = await this.round({ system, user: base }, code, take, step);
    if (!outline && early.length > 0) {
      // Without an outline, the slides themselves tell the order.
      await start(parseOutline(early.map(({ arg, body }) => `- ${slug(arg) || 'slide'}: ${heading(body) || arg}`).join('\n')));
      // Two slides may have the same name. The outline has told them apart.
      early.forEach((block, n) => { early[n] = { ...block, arg: outline!.slides[n]?.id ?? block.arg }; });
    }
    for (const block of early) await slide(block);
    const lost = (): string[] => outline?.slides.map(({ id }) => id).filter((id) => !written.has(id)) ?? [];
    if (!outline) throw new Error(noBlocks(result.lead));

    for (let n = 0; n < MAX_CONTINUES && lost().length > 0; n++) {
      const before = written.size;
      const { title, slides } = outline as Outline;
      const list = [`title: ${title}`, ...slides.map(({ id, title: text }) => `- ${id}: ${text}${written.has(id) ? ' (done)' : ''}`)].join('\n');
      result = await this.round({
        system,
        user: `${base}\n\n${inTag('outline', list)}\n\n${inTag('done-slides', [...written.values()].slice(-2).join('\n'))}\n\nThe outline and the look are finished. Now write only the slide blocks that are missing, in the same style: ${lost().join(', ')}. Then the blocks say and done.`,
      }, code, take, step);
      if (written.size === before) break;
    }
    for (const id of lost()) problems.set(id, problems.get(id) ?? 'The model did not write this slide.');
    if (written.size === 0) throw new Error(noBlocks(result.lead));

    const left = await this.fixDeck(input.url, [...written.keys()], pictures);
    return { title: (outline as Outline).title, say, problems: [...[...problems].map(([id, text]) => `${id}: ${text}`), ...left], changed: true };
  }

  /** Lets the program look at the slides, and the model repair what it finds. Returns what stays wrong. */
  private async fixDeck(url: string, ids: string[], pictures: ReadonlyMap<number, string>): Promise<string[]> {
    const mine = (findings: Finding[]): Finding[] => findings.filter(({ file }) => ids.some((id) => file === slidePath(id)));
    this.deps.onStep({ step: 'checking' });
    let found = mine(await this.check(url));
    for (let n = 0; n < MAX_FIXES && found.length > 0; n++) {
      const files = [...new Set(found.map(({ file }) => file))];
      this.deps.onStep({ step: 'fixing', count: files.length });
      const code = newNonce();
      const texts = await this.readFiles(url, files);
      const user = `${files.map((file) => `${inTag('slide-file', texts.get(file) ?? '')}\nFound in ${idOf(file)}:\n${found.filter((one) => one.file === file).map(({ level, text }) => `- ${level}: ${text}`).join('\n')}`).join('\n\n')}\n\n${inTag('request', 'The program that draws the slides found these problems. Send each of these slides again without them. Keep the content and the look. If something does not fit, shorten the text.')}`;
      let changed = 0;
      await this.round({ system: reviseSystem(code), user }, code, async (block) => {
        if (block.name !== 'slide') return;
        const id = files.map(idOf).find((one) => one.toLowerCase() === block.arg.split(/\s+/)[0]?.toLowerCase());
        const clean = id && cleanSlide(id, block.body, pictures);
        if (!clean || 'problem' in clean) return;
        // Somebody may have edited the slide since it was read.
        if (await this.replace(url, slidePath(id), texts.get(slidePath(id)), clean.html)) changed++;
      });
      if (changed === 0) break;
      this.deps.onStep({ step: 'checking' });
      const now = mine(await this.check(url));
      const grew = now.length >= found.length;
      found = now;
      if (grew) break;
    }
    return found.filter(({ level }) => level !== 'layout').map(({ file, text }) => `${idOf(file)}: ${text}`);
  }

  async changeDeck(input: ChangeInput): Promise<Made> {
    const { url } = input;
    const code = newNonce();
    let texts = await this.readDeck(url);
    const index = (): DeckIndex => JSON.parse(texts.get(DECK) ?? '{}') as DeckIndex;
    const ids = index().order?.filter((id) => texts.has(slidePath(id))) ?? [];
    for (const path of texts.keys()) {
      const id = idOf(path);
      if (path === slidePath(id) && !ids.includes(id)) ids.push(id);
    }
    const css = texts.get(CSS) ?? '';
    const about = `${input.request}\n${input.context ?? ''}`;
    let room = MAX_SLIDES_CHARS;
    const wanted = [...ids].sort((a, b) => Number(about.includes(b)) - Number(about.includes(a)));
    const sent = new Set(wanted.filter((id) => (room -= texts.get(slidePath(id))!.length) > 0));
    const list = ids.map((id, n) => `${n + 1}. ${id}: ${heading(texts.get(slidePath(id))!) || 'without a title'}${sent.has(id) ? '' : ' (not sent, because the deck is long)'}`).join('\n');
    const user = [
      inTag('deck', `title: ${index().title ?? ''}\n${list}`), css && inTag('css', css),
      ...ids.filter((id) => sent.has(id)).map((id) => inTag('slide-file', texts.get(slidePath(id))!)),
      input.material && inTag('material', input.material), input.context && inTag('place', input.context), inTag('request', input.request),
    ].filter(Boolean).join('\n\n');

    let say = '';
    const touched: string[] = [];
    const problems: string[] = [];
    const total = ids.length;
    const take = async (block: Block): Promise<void> => {
      if (block.name === 'say') { say = block.body.trim(); return; }
      const change = readChange(block, ids);
      if (!change) return;
      if (change.slide) {
        const { id, body } = change.slide;
        const clean = cleanSlide(id, body);
        if ('problem' in clean) { problems.push(`${id}: ${clean.problem}`); return; }
        const path = slidePath(id);
        if (!await this.replace(url, path, texts.get(path), clean.html)) { problems.push(`${id}: you edited this slide meanwhile, so it was left as you made it.`); return; }
        texts.set(path, clean.html);
        touched.push(id);
        if (!ids.includes(id)) ids.push(id);
      }
      if (change.css) {
        const next = change.css(texts.get(CSS) ?? '');
        if (await this.replace(url, CSS, texts.get(CSS), next)) { texts.set(CSS, next); touched.push('css'); }
      }
      if (change.index) {
        // The page writes the index too, so the change is made to what is there now.
        const now = JSON.parse(await this.readFile(url, DECK) ?? '{}') as DeckIndex;
        change.index(now);
        await this.write({ [DECK]: jsonFile(now) }, url);
        touched.push('index');
      }
      if (change.remove) await this.write({}, url, [slidePath(change.remove)]);
    };
    const result = await this.round({ system: reviseSystem(code), user }, code, take, (current) => {
      if (current?.name === 'slide') this.deps.onStep({ step: 'writing', what: current.arg, done: touched.length, total: Math.max(total, touched.length + 1) });
    });
    if (touched.length === 0 && !say && !result.isEmpty) say = result.lead.trim();
    if (touched.length === 0 && !say && problems.length === 0) throw new Error(noBlocks(result.lead));
    // New rules can spoil any slide, so all of them are looked at then.
    const slides = (touched.includes('css') ? ids : [...new Set(touched)]).filter((id) => ids.includes(id));
    texts = new Map();
    if (slides.length > 0) problems.push(...await this.fixDeck(url, slides, new Map()));
    return { say, problems, changed: touched.length > 0 };
  }

  // -------------------------------------------------------------------------------------- documents

  async makeDoc(input: MakeInput): Promise<Made> {
    const { url } = input;
    const code = newNonce();
    const pictures = await this.upload(input);
    const user = [input.material && inTag('material', input.material), pictureList(input.pictures), inTag('request', input.request)].filter(Boolean).join('\n\n');
    let title = '';
    let say = '';
    let tab: string | null = null;
    let sections = 0;
    let body = '';
    let isBody = false;
    let sentUpTo = 0;

    const put = async (markdown: string): Promise<void> => {
      const source = toDocMarkdown(markdown, pictures);
      if (!source) return;
      if (tab === null) {
        title ||= /^#\s+(.+)$/m.exec(source)?.[1]?.trim() ?? 'New document';
        const made = await this.act(url, 'create', { call: { name: title, doc: { markdown: source } } });
        tab = String(made.lids?.f ?? '');
        if (!tab) throw new Error('Open Artifacts did not make the document.');
      } else {
        await this.act(url, 'update', { call: { ref: { object: 'node', id: tab }, payload: { ops: [{ op: 'insert', target: { kind: 'root' }, side: 'end', source: { markdown: source } }] } } });
      }
      sections++;
    };
    /** Sends every section that is complete, so that the page fills while the model writes. */
    const flush = async (isEnd: boolean): Promise<void> => {
      const rest = body.slice(sentUpTo);
      const cut = isEnd ? rest.length : lastSection(rest);
      if (cut <= 0) return;
      sentUpTo += cut;
      await put(rest.slice(0, cut));
    };
    const result = await this.round({ system: docSystem(code), user }, code, async (block) => {
      if (block.name === 'title') title = (block.body || block.arg).split('\n')[0]!.replace(/^#+\s*/, '').trim();
      else if (block.name === 'say') say = block.body.trim();
      else if (block.name === 'body') { body = block.body; isBody = true; await flush(true); }
    }, (current) => {
      if (current?.name === 'body') this.deps.onStep({ step: 'writing', what: title || 'the document', done: sections, total: 0 });
    }, async (open) => {
      if (open.name !== 'body') return;
      body = open.text.replace(/^\s*\n/, '');             // as in the finished block
      await flush(false);
    });
    if (!isBody && body) await flush(true);                // it broke off in the middle
    if (tab === null) {
      // Some models answer with the document and forget the blocks.
      if (result.lead.trim().length < 400 || !/^#{1,3}\s/m.test(result.lead)) throw new Error(noBlocks(result.lead));
      await put(result.lead);
    }
    this.deps.onStep({ step: 'checking' });
    const problems = (await this.check(url)).filter(({ level }) => level === 'error').map(({ text }) => text);
    if (!isBody && result.cut) problems.push('The answer of the model broke off, so the end of the document is missing.');
    return { title, say, problems, changed: true };
  }

  async changeDoc(input: ChangeInput): Promise<Made> {
    const { url } = input;
    const code = newNonce();
    const doc = await this.act(url, 'read', { call: {} });
    const files = doc.files as { id: string; name: string }[];
    const tab = findTab(files, input.context) ?? files[0];
    if (!tab) throw new Error('The document has no text yet.');
    const node = { object: 'node', id: tab.id };
    const { markdown } = await this.act(url, 'read', { call: { ref: node, payload: { kind: 'markdown' } } }) as { markdown: string };
    const outline = await this.act(url, 'read', { call: { ref: node, payload: { kind: 'outline' } } }) as { rev: number; xml: string };
    const ids = topBlocks(outline.xml);
    const blocks = splitBlocks(markdown);
    // The text as it is cut here must be the blocks of the document, or a change would hit the wrong one.
    const spans = alignBlocks(blocks, ids);
    if (!spans) throw new Error('This document has a structure that cannot be changed here yet. Ask Claude Code or another agent with the Artifact tool.');
    const parts = toParts(blocks);
    const user = [
      ...parts.map(({ from, to }, n) => `<part number="${n + 1}">\n${fromDocMarkdown(blocks.slice(from, to).join('\n\n'))}\n</part>`),
      input.material && inTag('material', input.material), input.context && inTag('place', input.context), inTag('request', input.request),
    ].filter(Boolean).join('\n\n');

    let say = '';
    const edits: { at: number; ops: Record<string, unknown>[] }[] = [];
    const inserts = (text: string, at: number): Record<string, unknown>[] => {
      const source = { markdown: text };
      return [at <= 0 ? { op: 'insert', target: { kind: 'root' }, side: 'start', source } : { op: 'insert', target: { kind: 'blocks', ids: [ids[spans[at - 1]!.to - 1]!.id] }, side: 'after', source }];
    };
    const result = await this.round({ system: reviseDocSystem(code), user }, code, async ({ name, arg, body }) => {
      if (name === 'say') { say = body.trim(); return; }
      const number = Number(/\d+/.exec(arg)?.[0] ?? NaN);
      const part = parts[number - 1];
      if (name === 'after' && number >= 0 && number <= parts.length) {
        const at = part?.to ?? 0;
        const text = toDocMarkdown(body, undefined, markdown);
        if (text) edits.push({ at, ops: inserts(text, at) });
      } else if (name === 'remove' && part) {
        const from = spans[part.from]!.from;
        const to = spans[part.to - 1]!.to;
        edits.push({ at: part.from, ops: ids.slice(from, to).map(({ id, hash }) => ({ op: 'delete', target: { kind: 'blocks', ids: [id] }, ifHash: hash })) });
      } else if (name === 'part' && part) {
        const after = splitBlocks(toDocMarkdown(body, undefined, markdown));
        // An answer without text is a slip of the model. To take a part out it has to say so.
        if (after.length > 0) edits.push({ at: part.from, ops: this.partOps(blocks.slice(part.from, part.to), after, part.from, ids, spans, inserts) });
      }
    }, (current) => {
      if (current && current.name !== 'say') this.deps.onStep({ step: 'writing', what: `part ${current.arg}`, done: edits.length, total: parts.length });
    }, undefined, 'part');
    // From the end to the start, so that every place is still where it was.
    const ops = edits.filter(({ ops: some }) => some.length > 0).sort((a, b) => b.at - a.at).flatMap(({ ops: some }) => some);
    if (ops.length === 0) {
      if (!say && (result.isEmpty || !result.lead.trim())) throw new Error(noBlocks(result.lead));
      return { say: say || result.lead.trim(), problems: [], changed: false };
    }
    await this.act(url, 'update', { call: { ref: node, payload: { ifRev: outline.rev, ops } } }).catch((e: unknown) => {
      if (/guard|rev|block_gone/i.test(e instanceof Error ? `${e.message} ${(e as { code?: string }).code ?? ''}` : '')) throw new Error('You edited the document meanwhile, so nothing was changed. Ask again.');
      throw e;
    });
    this.deps.onStep({ step: 'checking' });
    return { say, problems: (await this.check(url)).filter(({ level }) => level === 'error').map(({ text }) => text), changed: true };
  }

  private partOps(before: string[], after: string[], from: number, ids: { id: string; hash: string }[], spans: readonly BlockSpan[], inserts: (text: string, at: number) => Record<string, unknown>[]): Record<string, unknown>[] {
    const ops: Record<string, unknown>[] = [];
    let anchor = from;                                     // the next text goes after the block before this one
    let texts: string[] = [];
    const flush = (): void => {
      if (texts.length > 0) ops.push(...inserts(texts.join('\n\n'), anchor));
      texts = [];
    };
    const edits = diffBlocks(before, after);
    const deletes: Record<string, unknown>[] = [];
    for (const edit of edits) {
      if (edit.kind === 'insert') texts.push(edit.text);
      else {
        // New text stands before an old block that stays, and after one that goes: the anchor must not go first.
        if (edit.kind === 'keep') flush();
        else {
          const span = spans[from + edit.from]!;
          for (let at = span.from; at < span.to; at++) deletes.push({ op: 'delete', target: { kind: 'blocks', ids: [ids[at]!.id] }, ifHash: ids[at]!.hash });
        }
        anchor = from + edit.from + 1;
      }
    }
    flush();
    // Several inserts of one part come in the order of the text, so the last one must be done first, too.
    return [...ops.reverse(), ...deletes];
  }

  // ---------------------------------------------------------------------------------------- pages

  async makePage(input: MakeInput): Promise<Made> {
    const { url } = input;
    const code = newNonce();
    const system = pageSystem(code);
    const pictures = await this.copyPictures(input);
    const base = [input.material && inTag('material', input.material), pictureList(input.pictures), inTag('request', input.request)].filter(Boolean).join('\n\n');
    let page = '';
    let say = '';
    let body = '';
    let shownAt = 0;
    const show = async (): Promise<void> => {
      if (!body.trim()) return;
      this.deps.onStep({ step: 'writing', what: `the page (${Math.max(1, Math.round(body.length / 1000))} KB)`, done: 0, total: 0 });
      const now = (this.deps.now?.() ?? new Date()).getTime();
      const part = now - shownAt < SHOW_MS ? null : unfinishedPage(body);
      if (part === null) return;
      shownAt = now;
      await this.write({ [PAGE]: pageFile(part, pictures) }, url);
    };
    const write = (user: string, start: string): Promise<{ lead: string; cut: boolean }> => this.round({ system, user }, code, async (block) => {
      if (block.name === 'say') say = block.body.trim();
      else if (block.name === 'page') { page = start ? joinPage(start, block.body) : block.body; body = page; }
    }, undefined, async (open) => {
      if (open.name !== 'page') return;
      body = start ? joinPage(start, open.text) : open.text;
      await show();
    }, 'page');

    let result = await write(base, '');
    // Some models answer with the page and forget the blocks.
    page ||= findPage(result.lead) ?? '';
    if (!page && !body) throw new Error(noBlocks(result.lead));
    for (let n = 0; n < MAX_CONTINUES && !isWholePage(page || body); n++) {
      const start = page || body;
      page = '';
      result = await write(`${base}\n\n${inTag('page-so-far', start)}\n\nYour answer broke off at the end of <page-so-far>. Go on from exactly there: one block page that holds only the rest, starting with the line that comes next. Then the blocks say and done.`, start);
      if ((page || body).length <= start.length) break;
    }
    const whole = page || body;
    if (!findPage(whole) && !/<\w/.test(whole)) throw new Error(noBlocks(whole || result.lead));
    const file = pageFile(findPage(whole) ?? whole, pictures);
    await this.write({ [PAGE]: file }, url);
    const problems = await this.fixPage(url, file);
    if (!isWholePage(whole)) problems.push('The answer of the model broke off, so the end of the page is missing.');
    return { title: /<title[^>]*>([^<]*)/i.exec(file)?.[1]?.trim() ?? '', say, problems, changed: true };
  }

  async changePage(input: ChangeInput): Promise<Made> {
    const { url } = input;
    const code = newNonce();
    const before = await this.readFile(url, PAGE);
    if (before === undefined) throw new Error('The page is empty.');
    const source = pageSource(before);
    const user = [
      inTag('page', source), input.material && inTag('material', input.material), input.context && inTag('place', input.context), inTag('request', input.request),
    ].filter(Boolean).join('\n\n');
    const answer = await this.revisePage(revisePageSystem(code), code, user, source);
    let { next } = answer;
    if (answer.missed.length > 0) {
      const again = `${inTag('page', next)}\n\n${inTag('request', `${input.request}\n\nThe page above already has a part of the changes. These blocks "find" were not in it exactly once, so nothing was done there:\n\n${answer.missed.map(({ find }) => find).join('\n\n')}\n\nMake what is still missing, with lines copied from the page above, or send the whole page.`)}`;
      const second = await this.revisePage(revisePageSystem(code), code, again, next);
      answer.missed = second.missed;
      next = second.next;
    }
    const say = answer.say || answer.lead;
    const problems = answer.missed.length > 0 ? ['A part of the change did not fit the page, so it was left out. Ask again, or say it in other words.'] : [];
    if (next === source) {
      if (problems.length === 0 && (answer.isEmpty || !say)) throw new Error(noBlocks(answer.lead));
      return { say, problems, changed: false };
    }
    const file = pageFile(next);
    if (!await this.replace(url, PAGE, before, file)) throw new Error('The page was changed meanwhile, so nothing was written. Ask again.');
    return { say, problems: [...problems, ...await this.fixPage(url, file)], changed: true };
  }

  /** What a model makes of a page. Nothing is written yet, so that nobody sees half a change. */
  private async revisePage(system: string, code: string, user: string, source: string): Promise<{ next: string; missed: Edit[]; say: string; lead: string; isEmpty: boolean }> {
    const edits: Edit[] = [];
    let whole = '';
    let say = '';
    let find: string | null = null;
    const { lead, isEmpty } = await this.round({ system, user }, code, async ({ name, body }) => {
      if (name === 'say') say = body.trim();
      else if (name === 'page') whole = findPage(body) ?? '';
      else if (name === 'find') find = body;
      else if (name === 'with' && find !== null) { edits.push({ find, with: body }); find = null; }
    }, (current) => {
      if (current && current.name !== 'say') this.deps.onStep({ step: 'writing', what: current.name === 'page' ? 'the page' : 'the change', done: 0, total: 0 });
    }, undefined, 'page');
    // A whole page that broke off must not take the place of one that works.
    if (isWholePage(whole)) return { next: whole, missed: [], say, lead: lead.trim(), isEmpty };
    const { source: next, missed } = applyEdits(source, edits);
    return { next, missed, say, lead: lead.trim(), isEmpty };
  }

  /** Opens the page out of sight and has the model repair what is wrong. Returns what stays wrong. */
  private async fixPage(url: string, file: string): Promise<string[]> {
    this.deps.onStep({ step: 'checking' });
    let now = file;
    let found = await this.checkPage(url, now);
    for (let n = 0; n < MAX_FIXES && found.length > 0; n++) {
      this.deps.onStep({ step: 'fixing', count: 0 });
      const code = newNonce();
      const source = pageSource(now);
      const user = `${inTag('page', source)}\n\n${inTag('request', `The page was opened, and these problems were found. Repair them, and change nothing else:\n\n${found.map((one) => `- ${one}`).join('\n')}`)}`;
      const { next } = await this.revisePage(revisePageSystem(code), code, user, source);
      if (next === source) continue;                                 // the answer broke off, or did not fit the page
      const fixed = pageFile(next);
      if (!await this.replace(url, PAGE, now, fixed)) break;         // somebody else changed it
      now = fixed;
      this.deps.onStep({ step: 'checking' });
      const left = await this.checkPage(url, now);
      // One problem can hide the next, for example when a script no longer stops at the first.
      const isStuck = left.length > found.length || left.join('\n') === found.join('\n');
      found = left;
      if (isStuck) break;
    }
    return found;
  }

  /** What is wrong with a page, for the model that has written it. */
  private async checkPage(url: string, file: string): Promise<string[]> {
    const found = lintPage(file);
    // A script that cannot be read makes everything else fail as well.
    if (found.length > 0) return found;
    const look = async (more: Record<string, unknown>): Promise<{ problems: string[]; buttons: string[] }> => {
      const { problems, clickable, outline } = await this.act(url, 'snapshot', { ...LOOK, ...more }) as { problems?: unknown; clickable?: unknown; outline?: unknown };
      const formula = typeof outline === 'string' ? rawFormula(outline) : null;
      return {
        problems: [...(Array.isArray(problems) ? problems.filter((one) => typeof one === 'string') : []), ...(formula ? [`The reader sees ${formula} with its dollars instead of a formula. In a script, write tex\`…\` and use innerHTML.`] : [])],
        buttons: typeof clickable === 'string' ? clickable.split('\n').map((line) => line.split(' — ')[0]!.trim()).filter((line) => /button/i.test(line)) : [],
      };
    };
    try {
      const { problems, buttons } = await look({});
      // Many mistakes in a script show only when something is pressed.
      const pressed = buttons.length > 0 && problems.length === 0 ? (await look({ clicks: buttons.slice(0, 5) })).problems : [];
      // After the first press other buttons may rightly be gone or off, as in a quiz that was answered.
      const more = pressed.filter((one) => !/^click (?!1\b)\d+ did not work/.test(one));
      return [...new Set([...problems, ...more])].slice(0, 12);
    } catch (e) {
      this.deps.signal.throwIfAborted();
      console.debug('Side-Ask: a page could not be looked at, which needs Chrome, Chromium or Edge', e);
      return [];
    }
  }

  /** A page loads its pictures from its own folder. */
  private async copyPictures({ url, pictures }: MakeInput): Promise<Map<number, string>> {
    const found = new Map<number, string>();
    if (pictures.length === 0) return found;
    const { root } = await this.deps.tool('Artifact', { action: 'read', url }) as { root?: string };
    if (!root || !path.isAbsolute(root)) return found;
    for (const { number, name, file } of pictures) {
      const place = `images/${number}${path.extname(name).toLowerCase()}`;
      try {
        await mkdir(path.join(root, 'images'), { recursive: true });
        await copyFile(file, path.join(root, place));
        found.set(number, place);
      } catch (e) {
        console.error('Side-Ask: a picture of the note could not be used', e);
      }
    }
    return found;
  }

  // ---------------------------------------------------------------------------------------- helpers

  /** One question to the model. The blocks are handled one after the other, while it goes on writing. */
  private async round(prompt: { system: string; user: string }, code: string, take: (block: Block) => Promise<void>, step?: (current: { name: string; arg: string } | null) => void, partial?: (open: { name: string; text: string }) => Promise<void>, usual: 'slide' | 'part' | 'page' = 'slide', isSecond = false): Promise<Round> {
    this.deps.signal.throwIfAborted();
    this.deps.onStep({ step: 'thinking' });
    const reader = new BlockReader(code, usual);
    let queue: Promise<void> = Promise.resolve();
    let failed: { error: unknown } | null = null;
    let waiting = false;
    const later = (run: () => Promise<void>): void => {
      queue = queue.then(async () => {
        if (failed || this.deps.signal.aborted) return;
        try {
          await run();
        } catch (error) {
          failed = { error };
        }
      });
    };
    let shown = '';
    let count = 0;
    const { cut } = await this.deps.ask(prompt, (delta) => {
      for (const block of reader.push(delta)) { count++; later(() => take(block)); }
      const key = `${reader.current?.name} ${reader.current?.arg}`;
      if (key !== shown) {
        shown = key;
        const { current } = reader;
        later(async () => step?.(current));
      }
      if (partial && reader.current && !waiting) {
        waiting = true;
        later(async () => {
          waiting = false;
          const { open } = reader;
          if (open) await partial(open);
        });
      }
    });
    // Of an answer that broke off, everything up to there.
    const { open: last } = reader;
    if (cut && last && partial) later(() => partial(last));
    for (const block of reader.end(cut)) { count++; later(() => take(block)); }
    await queue;
    this.deps.signal.throwIfAborted();
    if (failed) throw (failed as { error: unknown }).error;
    // Some models want to look something up first. Without tools, that is where their answer ends.
    const isEmpty = cut && count === 0 && !last && !/<\w|^#{1,3}\s/m.test(reader.lead);
    if (isEmpty && !isSecond) {
      const user = `${prompt.user}\n\nYour last answer ended before its first block. You have no tools, and everything you need is above. Begin at once with the first block.`;
      return this.round({ system: prompt.system, user }, code, take, step, partial, usual, true);
    }
    return { lead: reader.lead, cut, isEmpty };
  }

  private index(outline: Outline): DeckIndex {
    return newIndex(outline, this.deps.now?.() ?? new Date());
  }

  private write(files: Record<string, string>, url: string, remove?: string[]): Promise<unknown> {
    this.deps.signal.throwIfAborted();
    return this.deps.tool('Artifact', { action: 'publish', url, files, ...(remove && { remove }) });
  }

  /** Writes a file only if it still is what the model has seen. */
  private async replace(url: string, path: string, before: string | undefined, text: string): Promise<boolean> {
    if (before !== undefined && await this.readFile(url, path) !== before) return false;
    await this.write({ [path]: text }, url);
    return true;
  }

  private act(url: string, name: string, args: Record<string, unknown>): Promise<any> {
    this.deps.signal.throwIfAborted();
    return this.deps.tool('Artifact', { action: 'call', url, name, args });
  }

  private async readFile(url: string, path: string): Promise<string | undefined> {
    const { content, text } = await this.deps.tool('Artifact', { action: 'read', url, path }) as { content?: string; text?: string };
    return content ?? text;
  }

  private async readFiles(url: string, paths: string[]): Promise<Map<string, string>> {
    const texts = await Promise.all(paths.map((path) => this.readFile(url, path)));
    return new Map(paths.flatMap((path, n) => (texts[n] === undefined ? [] : [[path, texts[n]!] as const])));
  }

  private async readDeck(url: string): Promise<Map<string, string>> {
    const { files } = await this.deps.tool('Artifact', { action: 'read', url }) as { files: { path: string }[] };
    return this.readFiles(url, files.map(({ path }) => path).filter((path) => path === DECK || path === CSS || /^project\/slides\/[^/]+\.html$/.test(path)));
  }

  private async check(url: string): Promise<Finding[]> {
    const { check } = await this.act(url, 'check', {}) as { check?: { findings?: unknown[] } };
    return (check?.findings ?? []).flatMap(readFinding);
  }

  private async upload({ url, pictures }: MakeInput): Promise<Map<number, string>> {
    const found = new Map<number, string>();
    for (const { number, file } of pictures) {
      try {
        const answer = await this.act(url, 'upload', { file });
        const at = JSON.stringify(answer).match(/\/_blob\/[A-Za-z0-9._-]+/)?.[0];
        if (at) found.set(number, at);
      } catch (e) {
        this.deps.signal.throwIfAborted();
        console.error('Side-Ask: a picture of the note could not be used', e);
      }
    }
    return found;
  }
}

function readFinding(raw: unknown): Finding[] {
  const line = typeof raw === 'string' ? raw : JSON.stringify(raw);
  const { file, path, level, severity, message, text, code } = (typeof raw === 'object' && raw ? raw : {}) as Record<string, string | undefined>;
  const place = file ?? path ?? /(?:project\/)?slides\/[\w.-]+\.html/.exec(line)?.[0] ?? '';
  const where = /^(?:slides\/|deck\.)/.test(place) ? `project/${place}` : place;
  const words = message ?? text ?? line;
  const kind = `${level ?? severity ?? ''} ${typeof raw === 'string' ? line : ''}`;
  if (/\blayout\b/i.test(`${words} ${code ?? ''}`)) return [{ file: where, level: 'layout', text: words }];
  if (/error/i.test(kind)) return [{ file: where, level: 'error', text: words }];
  if (/warn/i.test(kind)) return [{ file: where, level: 'warning', text: words }];
  return [];
}

const idOf = (path: string): string => /([^/]+)\.html$/.exec(path)?.[1] ?? path;

function heading(html: string): string {
  const found = /<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/i.exec(html)?.[1] ?? /<(?:h3|p)\b[^>]*>([\s\S]*?)<\/(?:h3|p)>/i.exec(html)?.[1] ?? '';
  return found.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
}

function pictureList(pictures: Picture[]): string {
  if (pictures.length === 0) return '';
  return `<pictures>\nThe material contains these pictures. Use one where it helps: ![what it shows](picture:1) in a document, <img src="picture:1" alt="what it shows" style="width:800px;height:500px;object-fit:contain"> on a slide, <img src="picture:1" alt="what it shows"> on a web page. You cannot see them, so go by the text around them.\n${pictures.map(({ number, name }) => `picture:${number} = ${name.replace(/[<>\n]/g, ' ')}`).join('\n')}\n</pictures>`;
}

/** `isEmpty`: the answer broke off before its first block, twice. */
interface Round { lead: string; cut: boolean; isEmpty: boolean }

function noBlocks(lead: string): string {
  const said = lead.trim().replace(/\s+/g, ' ').slice(0, 200);
  return said ? `The model did not write the artifact. It said: “${said}”` : 'The model did not write the artifact. Try again, or choose another model.';
}

/** Where the last section starts that may still grow. */
function lastSection(text: string): number {
  let fence = '';
  let folded = 0;
  let at = 0;
  let last = 0;
  for (const line of text.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,}|\$\$)/.exec(line)?.[1];
    if (mark && !(mark === '$$' && /\$\$.*\$\$/.test(line))) fence = fence ? (line.trim().startsWith(fence) ? '' : fence) : mark;
    folded += foldStep(line, folded);
    if (!fence && folded <= 0 && /^#{1,3}\s/.test(line) && at > 0) last = at;
    at += line.length + 1;
  }
  return last;
}

/** The tab that the context speaks of: by its id in brackets (also a short one), then by its name, longest first. The rest may be text of the document. */
function findTab(files: readonly { id: string; name: string }[], context = ''): { id: string; name: string } | undefined {
  const tokens = [...context.matchAll(/\(\s*tab[ \t]+([\w-]+)(?=[;)\s])/gi)].map((match) => match[1]!);
  if (tokens.length > 0) {
    const exact = files.find(({ id }) => tokens.some((token) => token.toLowerCase() === id.toLowerCase()));
    if (exact) return exact;
    const byId = files.filter(({ id }) => tokens.some((token) => token.length >= 4 && id.toLowerCase().startsWith(token.toLowerCase())));
    if (byId.length === 1) return byId[0];
  }
  return files.filter(({ name }) => context.includes(`Tab "${name.replace(/\s+/g, ' ').trim()}"`)).sort((a, b) => b.name.length - a.name.length)[0];
}

interface OutlineBlock extends BlockShape { id: string; hash: string }

/** The blocks at the top of a tab, from its outline. */
export function topBlocks(xml: string): OutlineBlock[] {
  const blocks: OutlineBlock[] = [];
  let current: { tag: string; attrs: Record<string, string>; text: string; loose: boolean; nested: boolean } | null = null;
  let depth = 0;
  let skip = 0;
  let previous = 0;
  const addText = (text: string): void => {
    if (current) current.text += decodeXml(text);
  };
  const finish = (): void => {
    if (!current) return;
    const { tag, attrs, text, loose, nested } = current;
    current = null;
    // An empty paragraph is no block here, just as an empty heading is none for splitBlocks.
    if (tag === 'paragraph' && !nested && !text.trim()) return;
    blocks.push({ id: attrs.id ?? '', hash: attrs.h ?? '', kind: outlineKind(tag, attrs), text, loose: loose || attrs.suggest !== undefined });
  };
  for (const match of xml.matchAll(/<(\/?)([A-Za-z][\w-]*)((?:\s+[\w:-]+=(?:'[^']*'|"[^"]*"))*)\s*(\/?)>/g)) {
    const index = match.index ?? 0;
    if (index > previous) addText(xml.slice(previous, index));
    previous = index + match[0].length;
    const [, closing, name = '', attrText = '', self = ''] = match;
    if (skip > 0) {
      if (closing) skip--;
      else if (!self) skip++;
      continue;
    }
    if (!current) {
      if (name === 'doc') continue;
      if (name === 'suggestions') { if (!closing && !self) skip = 1; continue; }
      if (closing) continue;
      const attrs = parseAttrs(attrText);
      if (self) {
        if (name !== 'paragraph') blocks.push({ id: attrs.id ?? '', hash: attrs.h ?? '', kind: outlineKind(name, attrs), text: '', loose: false });
        continue;
      }
      current = { tag: name, attrs, text: '', loose: false, nested: false };
      depth = 1;
      continue;
    }
    if (closing) {
      if (depth === 1) {
        finish();
        depth = 0;
      } else {
        depth--;
      }
      continue;
    }
    if (self) {
      if (name === 'hardBreak') current.text += ' ';
      else if (name === 'gap') continue;
      else { current.loose = true; current.nested = true; current.text += '\uFFFC'; }
      continue;
    }
    depth++;
    if (name === 'ins' || name === 'del' || name === 'fmt' || name === 'attr') current.loose = true;
    else { current.loose = true; current.nested = true; }
  }
  return blocks;
}

function outlineKind(tag: string, attrs: Record<string, string>): string {
  if (tag === 'paragraph') {
    const level = Number(attrs.heading);
    if (Number.isInteger(level) && level >= 1 && level <= 6) return `heading:${level}`;
    return 'paragraph';
  }
  if (tag === 'list') return `list:${listKindName(attrs.kind)}`;
  return tag;
}

function parseAttrs(text: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of text.matchAll(/\s([\w:-]+)=(?:'([^']*)'|"([^"]*)")/g)) attrs[match[1]!] = decodeXml(match[2] ?? match[3] ?? '');
  return attrs;
}

function decodeXml(text: string): string {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (whole: string, decimal?: string, hex?: string, name?: string) => {
    if (decimal) { const code = Number(decimal); return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole; }
    if (hex) { const code = Number.parseInt(hex, 16); return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole; }
    return name ? named[name.toLowerCase()] ?? whole : whole;
  });
}

/** Sections, as a reader sees them: a heading with what stands below it. */
function toParts(blocks: string[]): { from: number; to: number }[] {
  const starts = blocks.flatMap((block, n) => (n === 0 || /^#{1,3}\s/.test(block) ? [n] : []));
  return starts.map((from, n) => ({ from, to: starts[n + 1] ?? blocks.length }));
}
