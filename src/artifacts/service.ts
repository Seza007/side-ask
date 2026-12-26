import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { STUDIO } from '../contracts';
import type * as C from '../contracts';
import { newId } from '../core/ids';
import { Bridge, BridgeError } from './bridge';
import type { BridgeEvent, BridgeState } from './bridge';
import { Maker } from './maker';
import type { Made, MakeInput, MakerDeps, MakeStep, Picture } from './maker';
import { replaceMath, toPlainMath } from './math';
import { PAGE } from './page';
import { docPlace, slidePlace } from './place';
import type { DocContextResult, DocTab, Place, SlideContextResult } from './place';
import type { Runtime } from './runtime';

export type { Place } from './place';

/** Decks, documents and pages: who makes them, with which model, what goes on in them, and what is asked about them on their page. */

export type ArtifactKind = 'slides' | 'docs' | 'page';
export const canWrite = (type: string): type is ArtifactKind => type === 'slides' || type === 'docs' || type === 'page';
export interface ArtifactInfo { id: string; url: string; title: string; type: string; updatedAt: string; owner: string }

/** Something that a model does with one artifact. The last one stays, so that the page can tell how it went. */
export interface Job { id: string; model: C.ModelRef; state: 'running' | 'done' | 'failed'; step: MakeStep; text: string; problems: string[]; startedAt: number; retry?: () => void }

/** `doc` is the note that it belongs to. `sources`: with those of the note. `find`: a search for more of them comes first. */
export interface Brief { kind: ArtifactKind; title: string; request: string; material: string; pictures: Picture[]; model: C.ModelRef; doc?: string; sources?: boolean; find?: string }

/** What goes along with a request besides the material. `told` is for the user. */
export interface Gathered { text: string; told: string[] }
export interface GatherOptions { withNote: boolean; find?: string; model: C.ModelRef }


export interface ServiceDeps {
  runtime: Pick<Runtime, 'isInstalled' | 'command' | 'writeLauncher' | 'install'>;
  /** Remembers which model has which artifact. */
  stateFile: string;
  /** The folder in which the program notes that it runs. */
  home: string;
  /** Where sessions work. Never a vault: the program may put folders there. */
  workspace: string;
  ask(model: C.ModelRef, prompt: { system: string; user: string }, onText: (delta: string) => void, signal: AbortSignal): Promise<{ cut: boolean }>;
  /** The model for artifacts that have none yet. */
  model(): C.ModelRef | null;
  models(): { models: { id: string; label: string; group?: string }[]; default?: { model: string } };
  modelOf(id: string): C.ModelRef | null;
  /** Reads the sources of a note, and searches for more of them if it is asked to. `doc` is empty if the note is not known. */
  gather?(doc: string, request: string, options: GatherOptions, signal: AbortSignal, tell: (text: string) => void): Promise<Gathered>;
  /** What to search for, if a request asks for a search. */
  searchFor?(request: string): string | null;
  /** Brings an artifact into sight. `isNew`: an agent has made it just now, and nobody asked for it here. */
  show(artifact: ArtifactInfo, isNew: boolean): void;
  /** A model has written or changed an artifact to its end. */
  written?(id: string): void;
  createBridge?(options: ConstructorParameters<typeof Bridge>[0]): Bridge;
}

interface Owned { session: string; model: C.ModelRef; doc?: string }

const TOOL_MS = 120_000;
const MAX_REQUEST = 24_000;
const LIST = 100;
/** An artifact that is older when the line opens was not made just now. */
const FRESH_MS = 20_000;
const SETTLE_MS = 1_200;
const UNSUPPORTED_KIND = `${STUDIO} can write slides, documents and pages. For this kind, ask an agent that has the Artifact tool, such as Claude Code.`;

export const idOf = (url: string): string => url.split('/').pop() ?? url;
export const urlOf = (id: string): string => `open-artifacts://artifact/${id}`;

export class ArtifactService {
  readonly jobs = new Map<string, Job>();
  private readonly bridge: Bridge;
  private readonly listeners = new Set<() => void>();
  private readonly shells = new Map<string, (event: Record<string, any>) => void>();
  private readonly aborts = new Map<string, AbortController>();
  /** Requests about one artifact are answered one after the other. */
  private readonly queues = new Map<string, Promise<void>>();
  private readonly settling = new Map<string, ReturnType<typeof setTimeout>>();
  private seen: Set<string> | null = null;
  private owned: Map<string, Owned> | null = null;
  private saving: Promise<void> = Promise.resolve();
  private origins: string[] = [];
  /** The sessions that the program knows of since the line opened. */
  private readonly attached = new Set<string>();
  /** Remembers each artifact's type so placeOf need not ask about pages twice. */
  private readonly types = new Map<string, string>();
  private closed = false;

  constructor(private readonly deps: ServiceDeps) {
    const options: ConstructorParameters<typeof Bridge>[0] = {
      command: () => deps.runtime.command(['harness', '--stdio', '--harness', 'obsidian']),
      caps: { agentName: STUDIO, wake: { resume: true }, open: { embed: 'view', origins: [] }, sessions: { start: true, models: true } },
      requests: {
        'host.open': ({ url, title }) => { deps.show(this.known(idOf(String(url)), title), false); return { opened: true }; },
        'shell.event': ({ view, event }) => { this.shells.get(String(view))?.(event ?? {}); return { ok: true }; },
        'wake.deliver': (wake) => this.deliver(wake),
        'session.start': (start) => this.startSession(start),
        'session.models': () => deps.models(),
      },
      onEvent: (event) => this.event(event),
      onReady: () => this.catchUp(),
      onState: () => this.changed(),
    };
    this.bridge = deps.createBridge?.(options) ?? new Bridge(options);
  }

  get state(): BridgeState | 'missing' {
    return this.deps.runtime.isInstalled ? this.bridge.state : 'missing';
  }

  get problem(): string {
    return this.bridge.problem;
  }

  /** Called after every change of the state, of a job or of the list of artifacts. */
  onChange(run: () => void): () => void {
    this.listeners.add(run);
    return () => { this.listeners.delete(run); };
  }

  async ready(): Promise<void> {
    if (!this.deps.runtime.isInstalled) throw new Error('The artifact editor is not installed yet.');
    if (this.bridge.state !== 'ready') await this.deps.runtime.writeLauncher();
    await this.load();
    await this.bridge.ensure();
  }

  async install(onProgress: (share: number) => void, signal: AbortSignal): Promise<void> {
    await this.deps.runtime.install(onProgress, signal);
    this.changed();
  }

  /** Whether the program runs already, because an agent uses it. Then it costs nothing to listen. */
  get isRunning(): boolean {
    try {
      const { pid } = JSON.parse(readFileSync(path.join(this.deps.home, 'daemon.json'), 'utf8')) as { pid?: number };
      return typeof pid === 'number' && pid > 0 && process.kill(pid, 0);
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const abort of this.aborts.values()) abort.abort();
    for (const timer of this.settling.values()) clearTimeout(timer);
    this.listeners.clear();
    this.shells.clear();
    this.bridge.close();
    await this.saving;
  }

  // ------------------------------------------------------------------------------------- artifacts

  async list(): Promise<ArtifactInfo[]> {
    await this.ready();
    return this.readList();
  }

  private async readList(): Promise<ArtifactInfo[]> {
    const { artifacts } = await this.tool(undefined, 'Artifact', { action: 'list', scope: 'all', limit: LIST }) as { artifacts: Partial<ArtifactInfo>[] };
    const found = artifacts.flatMap(({ url, title, type, updatedAt, owner }) => (url ? [{
      id: idOf(url), url, title: title || 'Untitled', type: String(type ?? '').split('/').pop()!, updatedAt: updatedAt ?? '', owner: owner ?? '',
    }] : []));
    for (const { id } of found) this.seen?.add(id);
    return found;
  }

  /** An address for one page view. It works once, so every new view needs another one. */
  async openPage(id: string): Promise<{ src: string; view: string; title: string }> {
    await this.ready();
    const { embed_url: src, view, title } = await this.bridge.call('view.open', { url: urlOf(id) }) as { embed_url: string; view: string; title: string };
    if (this.origins.length === 0) await this.readOrigins();
    // Otherwise the page says that nobody is there to answer.
    const session = this.owned?.get(id)?.session;
    if (session && !this.attached.has(session)) {
      await this.attach(session, title, this.jobs.get(id)?.state === 'running' ? 'running' : 'idle').catch((e: unknown) => console.warn('Side-Ask: could not take up an artifact again', e));
    }
    return { src, view, title };
  }

  /** The note that an artifact belongs to. Empty if it is not known. */
  docOf(id: string): string {
    return this.owned?.get(id)?.doc ?? '';
  }

  /** What an artifact is, and the folder with its files on this computer. */
  async about(id: string): Promise<{ title: string; type: string; root: string }> {
    await this.ready();
    const { title, type, root } = await this.toolFor(id, 'Artifact', { action: 'read', url: urlOf(id) }) as { title?: string; type?: string; root?: string };
    const kind = String(type ?? '').split('/').pop()!;
    if (kind) this.types.set(id, kind);
    return { title: title || 'Untitled', type: kind, root: root ?? '' };
  }

  /** The kind of an artifact, which never changes. */
  async typeOf(id: string): Promise<string> {
    return this.types.get(id) ?? (await this.about(id)).type;
  }

  /** Where the person currently is inside a deck or document, or null when unavailable or a page. */
  async placeOf(id: string): Promise<Place | null> {
    try {
      await this.ready();
      const type = await this.typeOf(id);
      if (type !== 'slides' && type !== 'docs') return null;
      const call = (name: string, args: object): Promise<unknown> =>
        this.toolFor(id, 'Artifact', { action: 'call', url: urlOf(id), name, args });
      const answer = await call('context', {});
      if (type === 'slides') return slidePlace(answer as SlideContextResult);
      const docAnswer = answer as DocContextResult;
      const { files = [] } = await call('read', { call: {} }) as { files?: DocTab[] };
      const selected = docAnswer?.context?.selected;
      if (!Array.isArray(selected) || selected.length === 0) return docPlace(docAnswer, files);
      const tabId = docAnswer.context?.tab || (files.length === 1 ? files[0]?.id : undefined);
      if (!tabId) return docPlace(docAnswer, files);
      const { xml = '' } = await call('read', { call: { ref: { object: 'node', id: tabId }, payload: { kind: 'view' } } }) as { xml?: string };
      return docPlace(docAnswer, files, xml);
    } catch {
      return null;
    }
  }

  /** The text of a document, tab by tab. */
  async docText(id: string): Promise<{ name: string; markdown: string }[]> {
    const read = (call: object): Promise<any> => this.toolFor(id, 'Artifact', { action: 'call', url: urlOf(id), name: 'read', args: { call } });
    const { files = [] } = await read({}) as { files?: { id: string; name: string }[] };
    return Promise.all(files.map(async (tab) => {
      const { markdown } = await read({ ref: { object: 'node', id: tab.id }, payload: { kind: 'markdown' } }) as { markdown?: string };
      return { name: tab.name, markdown: markdown ?? '' };
    }));
  }

  /** The addresses that a page may load. */
  allows(url: string): boolean {
    return this.origins.some((origin) => isWithin(origin, url));
  }

  listenTo(view: string, run: (event: Record<string, any>) => void): () => void {
    this.shells.set(view, run);
    return () => { this.shells.delete(view); };
  }

  async tell(view: string, command: Record<string, unknown>): Promise<void> {
    await this.bridge.call('shell.command', { view, command });
  }

  modelOf(id: string): C.ModelRef | null {
    return this.owned?.get(id)?.model ?? this.deps.model();
  }

  /** Whether a model of Side-Ask answers on the page of this artifact. If not, the agent that made it does. */
  isOwn(id: string): boolean {
    return this.owned?.has(id) ?? false;
  }

  /** Gives an artifact to another model. One that an agent has made is taken over from that agent. */
  async setModel(id: string, model: C.ModelRef, title: string): Promise<void> {
    await this.ready();
    const own = this.owned!.get(id);
    const session = own?.session ?? newSession();
    if (!own) {
      await this.attach(session, title, 'idle');
      await this.tool(session, 'Artifact', { action: 'adopt', url: urlOf(id) });
    }
    this.owned!.set(id, { ...own, session, model });
    this.save();
    this.changed();
  }

  // ---------------------------------------------------------------------------------------- making

  /** Resolves as soon as there is a page to look at. The model writes on after that. */
  async make(brief: Brief): Promise<ArtifactInfo> {
    await this.ready();
    const { kind, title, model } = brief;
    const session = newSession();
    await this.attach(session, title, 'running');
    const { url } = await this.tool(session, 'Artifact', { action: 'publish', type_url: `open-artifacts://type/${kind}`, title }) as { url: string };
    const id = idOf(url);
    this.seen?.add(id);
    this.types.set(id, kind);
    this.owned!.set(id, { session, model, ...(brief.doc && { doc: brief.doc }) });
    this.save();
    let { find } = brief;
    const start = (): void => {
      const writer = this.modelOf(id) ?? model;
      this.run(id, writer, async (maker, more) => {
        const { doc = '' } = this.owned!.get(id) ?? {};
        const sources = doc && (brief.sources || find) ? await more(doc, `${title}\n${brief.request}`, { withNote: false, ...(find && { find }), model: writer }) : '';
        find = undefined;                                  // another try takes what was found
        return makeWith(maker, kind, { url, request: brief.request, material: [brief.material, sources].filter(Boolean).join('\n\n'), pictures: brief.pictures });
      }, start);
    };
    start();
    return { id, url, title, type: kind, updatedAt: new Date().toISOString(), owner: `obsidian:${session}` };
  }

  /** Queues a question or edit request from the question field below an artifact. */
  async ask(id: string, text: string, options: { context?: string; model?: C.ModelRef; title?: string } = {}): Promise<void> {
    if (!text.trim()) return;
    await this.ready();
    const { type, title } = await this.about(id);
    if (!canWrite(type)) throw new Error(UNSUPPORTED_KIND);
    if (!this.isOwn(id)) {
      const model = options.model ?? this.modelOf(id);
      if (!model) throw new Error('Choose a model first.');
      await this.setModel(id, model, options.title ?? title);
    } else if (options.model) {
      await this.setModel(id, options.model, options.title ?? title);
    }
    this.change(id, type, text.slice(0, MAX_REQUEST), options.context);
  }

  stop(id: string): void {
    this.aborts.get(id)?.abort();
  }

  /** Forgets how the last job went. */
  dismiss(id: string): void {
    if (this.jobs.get(id)?.state !== 'running' && this.jobs.delete(id)) this.changed();
  }

  /** `reply` resolves to whether the answer is on the page. */
  private run(id: string, model: C.ModelRef, work: (maker: Maker, more: (doc: string, request: string, options: GatherOptions) => Promise<string>) => Promise<Made>, retry?: () => void, reply?: (text: string) => Promise<boolean>): void {
    const before = this.queues.get(id) ?? Promise.resolve();
    const abort = new AbortController();
    const next = before.then(async () => {
      if (this.closed) return;
      const { session } = this.owned!.get(id)!;
      const job: Job = { id, model, state: 'running', step: { step: 'thinking' }, text: '', problems: [], startedAt: Date.now(), ...(retry && { retry }) };
      this.aborts.set(id, abort);
      this.jobs.set(id, job);
      this.changed();
      const deps: MakerDeps = {
        signal: abort.signal,
        tool: (name, args) => this.tool(session, name, args),
        ask: (prompt, onText) => this.deps.ask(model, prompt, onText, abort.signal),
        onStep: (step) => { job.step = step; this.changed(); },
      };
      let answer: string;
      const told: string[] = [];
      const more = async (doc: string, request: string, options: GatherOptions): Promise<string> => {
        const found = await this.deps.gather?.(doc, request, options, abort.signal, (text) => deps.onStep({ step: 'gathering', text }));
        abort.signal.throwIfAborted();
        told.push(...found?.told ?? []);
        return found?.text ?? '';
      };
      try {
        await this.status(session, 'running');
        const { say: written, problems, changed } = await work(new Maker(deps), more);
        const withTold = (text: string): string => [text, ...told].filter(Boolean).join('\n\n') || (changed ? 'Done.' : 'Nothing was changed.');
        const say = withTold(replaceMath(written, toPlainMath));                                 // nothing draws formulas in a comment, but the pane does
        Object.assign(job, { state: 'done', text: withTold(written), problems });
        if (changed) this.deps.written?.(id);
        answer = [say, ...problems.map((problem) => `- ${problem}`)].join('\n');
      } catch (e) {
        if (!abort.signal.aborted) console.error('Side-Ask: a model could not finish an artifact', e);
        Object.assign(job, { state: 'failed', text: abort.signal.aborted ? 'Stopped. What was written until then stays.' : messageOf(e) });
        answer = abort.signal.aborted ? 'Stopped.' : `That did not work: ${messageOf(e)}`;
      }
      if (this.aborts.get(id) === abort) this.aborts.delete(id);
      this.changed();
      if (this.closed) return;
      const isTold = await reply?.(answer);
      // The page shows the answer, so there is no need to say it twice.
      if (isTold && job.state === 'done' && this.jobs.get(id) === job) this.dismiss(id);
      await this.status(session, 'idle');
    }).catch((e: unknown) => console.error('Side-Ask: an artifact job failed', e));
    this.queues.set(id, next);
    void next.then(() => { if (this.queues.get(id) === next) this.queues.delete(id); });
  }

  // ------------------------------------------------------------------------------ what a page sends

  /** Has to be answered at once. The model works after that. */
  private async deliver(wake: { artifactId?: string; artifact?: string; session?: string; text?: string; source?: any }): Promise<{ status: string }> {
    await this.load();
    const id = wake.artifactId ?? idOf(String(wake.artifact));
    const { source = {} } = wake;
    // Nobody but the person at this computer gives a model work.
    if (source.reason === 'task' || (source.from?.kind && source.from.kind !== 'owner')) return { status: 'held' };
    const model = this.modelOf(id);
    if (!model) return { status: 'held' };
    if (!this.owned!.has(id) || (wake.session && this.owned!.get(id)!.session !== wake.session)) {
      this.owned!.set(id, { ...this.owned!.get(id), session: wake.session ?? newSession(), model });
      this.save();
    }
    const requests = (source.requests ?? []) as { id: string; text?: string; userText?: string }[];
    const threads = (source.threads ?? []) as { id: string; where?: string; text?: string }[];
    const context = String(wake.text ?? '').slice(0, MAX_REQUEST);
    // A comment that is sent comes as a request that only names its thread. The words are in the thread, and so is the place for the answer.
    const { named, carriers } = commentsIn(context);
    const typed = requests.filter((one) => !carriers.has(one.id));
    const ask = async (): Promise<string> => {
      const comments = named.length ? await this.commentsOf(id, named).catch(() => '') : '';
      if (!comments && typed.length < requests.length) return context;     // the words are nowhere else
      const others = threads.filter((one) => !comments || !named.includes(one.id));
      return [comments, ...others.map(({ text, where }) => (text && where ? `${text} (at: ${where})` : text)), ...typed.map(({ userText, text }) => userText || text)].filter(Boolean).join('\n\n') || context;
    };
    const threadTargets = new Set([...named, ...threads.map((one) => one.id)]);
    const targets = new Set([...threadTargets, ...typed.map((one) => one.id)]);
    this.change(id, String(source.type ?? ''), ask, context, async (text) => {
      let isTold = targets.size > 0;
      for (const to of targets) {
        await this.toolFor(id, 'ArtifactComments', { action: 'reply', url: urlOf(id), thread_id: to, text: text.slice(0, 4000) }).catch((e: unknown) => {
          isTold = false;
          console.warn('Side-Ask: could not answer on the page of an artifact', e);
        });
      }
      // Only dismiss when every target was a comment thread that can display the answer on the page.
      return isTold && targets.size === threadTargets.size;
    });
    return { status: 'delivered' };
  }

  /** What the person wrote in some threads after the last answer there. */
  private async commentsOf(id: string, threads: string[]): Promise<string> {
    const found = await this.toolFor(id, 'ArtifactComments', { action: 'read', url: urlOf(id) }) as { threads?: { id: string; messages?: { from: string; text: string }[] }[] };
    return (found.threads ?? []).filter((one) => threads.includes(one.id)).map(({ messages = [] }) => {
      const last = messages.map(({ from }) => from === 'user').lastIndexOf(false);
      return messages.slice(last + 1).map(({ text }) => text).join('\n');
    }).filter(Boolean).join('\n\n');
  }

  /** The person has chosen Side-Ask on the page of an artifact that nobody works on. */
  private async startSession({ text, artifact, model }: { text?: string; artifact: { id?: string; url?: string; title?: string; type?: string }; model?: string }): Promise<object> {
    await this.load();
    const id = artifact.id ?? idOf(String(artifact.url));
    const ref = (model && this.deps.modelOf(model)) || this.modelOf(id);
    if (!ref) return { started: false };
    const session = newSession();
    this.owned!.set(id, { ...this.owned!.get(id), session, model: ref });
    this.save();
    const { workspace } = this.deps;
    const begin = (): void => {
      this.attach(session, artifact.title ?? 'Artifact', 'idle')
        .then(() => { if (text?.trim()) this.change(id, artifact.type ?? '', text.slice(0, MAX_REQUEST), undefined); })
        .catch((e: unknown) => {
          // The person waits for an answer, so the pane has to tell that none comes.
          if (text?.trim()) this.run(id, ref, async () => { throw e; }, begin);
          else console.error('Side-Ask: could not start on an artifact', e);
        });
    };
    // After the answer, because the session exists only from then on.
    setTimeout(begin, 0);
    return { started: true, session, workspace };
  }

  /** Makes what the page asks for, whether there is something in it already or not. */
  private change(id: string, typeName: string, asked: string | (() => Promise<string>), context?: string, reply?: (text: string) => Promise<boolean>): void {
    const url = urlOf(id);
    const start = (): void => this.run(id, this.modelOf(id)!, async (maker, more) => {
      const type = (typeName.split('/').pop() || (await this.list()).find((one) => one.id === id)?.type) ?? '';
      if (!canWrite(type)) throw new Error(UNSUPPORTED_KIND);
      const request = typeof asked === 'string' ? asked : await asked();
      const find = this.deps.searchFor?.(request);
      const { doc = '' } = this.owned!.get(id) ?? {};
      const material = doc || find ? await more(doc, request, { withNote: true, ...(find && { find }), model: this.modelOf(id)! }) : '';
      if (await this.isEmpty(id, type)) return makeWith(maker, type, { url, request, material, pictures: [] });
      const change = { url, request, material, ...(context && context !== request && { context }) };
      return type === 'slides' ? maker.changeDeck(change) : type === 'docs' ? maker.changeDoc(change) : maker.changePage(change);
    }, start, reply);
    start();
  }

  private async isEmpty(id: string, type: ArtifactKind): Promise<boolean> {
    const url = urlOf(id);
    if (type === 'docs') {
      const { files } = await this.toolFor(id, 'Artifact', { action: 'call', url, name: 'read', args: { call: {} } }) as { files?: unknown[] };
      return !files?.length;
    }
    const { files } = await this.toolFor(id, 'Artifact', { action: 'read', url }) as { files?: { path: string }[] };
    if (type === 'page') return !files?.some((file) => file.path === PAGE);
    return !files?.some((file) => /^project\/slides\/[^/]+\.html$/.test(file.path));
  }

  // --------------------------------------------------------------------------------------- the line

  private event(event: BridgeEvent): void {
    if (event.type === 'embed/origins') void this.readOrigins().catch(() => { /* asked again at the next page */ });
    if (event.type !== 'artifacts/changed') return;
    this.changed();
    const { id } = event;
    if (!id || !this.seen || this.seen.has(id) || event.removed || this.settling.has(id)) return;
    // The first words of a new one come a moment after its folder.
    this.settling.set(id, setTimeout(() => {
      this.settling.delete(id);
      this.announce(id).catch((e: unknown) => console.warn('Side-Ask: could not look at a new artifact', e));
    }, SETTLE_MS));
  }

  private async announce(id: string): Promise<void> {
    if (this.seen?.has(id)) return;                      // it was made here meanwhile
    const found = (await this.list()).find((one) => one.id === id);
    if (found && !found.owner.startsWith('obsidian:')) this.deps.show(found, true);
  }

  private async catchUp(): Promise<void> {
    this.attached.clear();
    const isFirst = this.seen === null;
    this.seen ??= new Set();
    const before = new Set(this.seen);
    await this.readOrigins();
    const now = Date.now();
    for (const artifact of await this.readList()) {
      const isFresh = now - Date.parse(artifact.updatedAt) < FRESH_MS;
      if (!before.has(artifact.id) && (!isFirst || isFresh) && !artifact.owner.startsWith('obsidian:')) this.deps.show(artifact, true);
    }
    this.changed();
  }

  private async readOrigins(): Promise<void> {
    const { origins } = await this.bridge.call('embed.origins') as { origins: string[] };
    this.origins = origins;
  }

  private async tool(session: string | undefined, name: string, args: Record<string, unknown>): Promise<any> {
    const result = await this.bridge.call('tools.call', { name, arguments: args, ...(session && { caller: { session } }) }, TOOL_MS);
    // A tool that refuses still answers.
    const { code, message } = (result?.error ?? {}) as { code?: unknown; message?: unknown };
    if (typeof code === 'string') throw new BridgeError(String(message ?? code), code, result.error);
    return result;
  }

  private toolFor(id: string, name: string, args: Record<string, unknown>): Promise<any> {
    return this.tool(this.owned?.get(id)?.session, name, args);
  }

  private async attach(session: string, title: string, status: 'running' | 'idle'): Promise<void> {
    await mkdir(this.deps.workspace, { recursive: true });
    await this.bridge.call('session.attach', { session, workspace: this.deps.workspace, title, status });
    this.attached.add(session);
  }

  /** Tells the page whether somebody works. The work itself does not depend on it. */
  private async status(session: string, status: 'running' | 'idle'): Promise<void> {
    await this.bridge.call('session.status', { session, workspace: this.deps.workspace, status }).catch((e: unknown) => {
      if (!(e instanceof BridgeError)) throw e;
    });
  }

  private known(id: string, title?: string): ArtifactInfo {
    return { id, url: urlOf(id), title: title || 'Artifact', type: '', updatedAt: '', owner: '' };
  }

  private changed(): void {
    for (const run of [...this.listeners]) run();
  }

  // -------------------------------------------------------------------------------------- the memory

  private async load(): Promise<void> {
    if (this.owned) return;
    let entries: [string, Owned][] = [];
    try {
      const raw = JSON.parse(await readFile(this.deps.stateFile, 'utf8')) as Record<string, Owned>;
      entries = Object.entries(raw).filter(([, one]) => typeof one?.session === 'string' && typeof one.model?.modelId === 'string' && typeof one.model.subscriptionId === 'string');
    } catch (e) {
      if (existsSync(this.deps.stateFile)) console.error('Side-Ask: could not read which model has which artifact', e);
    }
    this.owned ??= new Map(entries);                     // another call may have been faster
  }

  /** A note, or everything in a folder, has another path now. */
  renameDoc(from: string, to: string): void {
    void this.load().then(() => {
      let isMoved = false;
      for (const [id, one] of this.owned!) {
        if (one.doc !== from && !one.doc?.startsWith(`${from}/`)) continue;
        this.owned!.set(id, { ...one, doc: to + one.doc.slice(from.length) });
        isMoved = true;
      }
      if (isMoved) this.save();
    });
  }

  private save(): void {
    const text = JSON.stringify(Object.fromEntries(this.owned!), null, 1);
    this.saving = this.saving.then(async () => {
      const next = `${this.deps.stateFile}.new`;
      await mkdir(path.dirname(this.deps.stateFile), { recursive: true });
      await writeFile(next, text);
      await rename(next, this.deps.stateFile);
    }).catch((e: unknown) => console.error('Side-Ask: could not note which model has which artifact', e));
  }
}

const makeWith = (maker: Maker, kind: ArtifactKind, input: MakeInput): Promise<Made> =>
  (kind === 'slides' ? maker.makeDeck(input) : kind === 'docs' ? maker.makeDoc(input) : maker.makePage(input));

const newSession = (): string => `side-ask-${newId()}`;
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)) || 'It failed without a reason.';

/** The comment threads that a message names, and the requests in it that do nothing but carry one. */
function commentsIn(message: string): { named: string[]; carriers: Set<string> } {
  const named = new Set<string>();
  const carriers = new Set<string>();
  let request = '';
  for (const line of message.split('\n')) {
    if (/^\[Artifact .+\]$/.test(line)) request = '';       // the next piece begins
    request = /^Request: (\S+)$/.exec(line)?.[1] ?? request;
    const thread = /^Comment: (?:#\d+ \(thread (c_\w+)\)|thread (c_\w+))$/.exec(line);
    if (!thread) continue;
    named.add((thread[1] ?? thread[2])!);
    if (request) carriers.add(request);
  }
  return { named: [...named], carriers };
}

/** `http://*.frame.localhost:4800` stands for every name before that. */
export function isWithin(origin: string, url: string): boolean {
  let found: URL;
  try {
    found = new URL(url);
  } catch {
    return false;
  }
  const at = found.protocol === 'ws:' ? `http://${found.host}` : found.protocol === 'wss:' ? `https://${found.host}` : found.origin;
  const [start, end] = origin.split('*');
  if (end === undefined) return at === origin;
  return at.startsWith(start!) && at.endsWith(end) && /^[a-z0-9._-]+$/i.test(at.slice(start!.length, at.length - end.length));
}
