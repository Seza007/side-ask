import { MAX_REQUEST_IMAGES } from '../contracts';
import type * as C from '../contracts';
import { decodeText } from '../core/attachments';
import { extractCitations } from '../core/citations';
import { buildContext, estimateTokens, splitBudget } from '../core/context';
import { redact } from '../core/errors';
import { takeFind } from '../core/find';
import { hashText, newId, newNonce } from '../core/ids';
import { locate } from '../core/locate';
import { pickPassages } from '../core/passages';
import type { Picked } from '../core/passages';
import { buildRequest } from '../core/prompt';
import type { PromptSource } from '../core/prompt';
import { summarizeThread } from '../store/threads';
import type { ThreadStore } from '../store/threads';
import { readerCandidates, readerRequest } from './picture-reader';

const TIMEOUTS = { firstEventMs: 180_000, idleMs: 300_000 };
const MAX_TITLE = 60;
const MAX_OWN_TITLE = 200;
const NEW_THREAD = 'New question';
const MIN_NOTE_TOKENS = 500;            // with less room than this, a skill is not worth sending
const UNKNOWN_SERVER_TOKENS = 24_000;    // of files, for a model on a server that does not tell how much it can read
const NO_CONTEXT: C.BuiltContext = { body: '', includedRanges: [], estimatedTokens: 0, truncated: false };

export interface ControllerDeps {
  settings(): C.PluginSettings;
  store: ThreadStore;
  docs: C.DocumentSource;
  provider(kind: C.ProviderKind): C.SubscriptionProvider;
  resolveSecret(id: string): string | null;
  skill?(ref: C.SkillRef): Promise<string | null>;                   // its instructions; null if it is gone
  /** What a note is explained with besides its own text. Only what is turned on and can be read. */
  sources?(docPath: string): Promise<LoadedSource[]>;
  /** Whether some model of the user can search the web for more of them. */
  canFind?(): boolean;
  workRoot: string;
  recordRecent(ref: C.ModelRef): void;
  now?: () => number;
}

export interface LoadedSource { source: C.SourceRef; text: string }

interface Question {
  message: C.ChatMessage;               // in the thread, or about to be
  history: C.ChatMessage[];
  dropMissing: boolean;                 // answer without the skills or attachments that are gone
}
interface Skill { name: string; body: string }
/** What a request carries of the attachments, of earlier questions too. */
interface Attached {
  files: Picked[];                      // the whole texts; what is sent of them is decided last
  images: { id: string; name: string; mime: string; data: string }[];
  sources: PromptSource[];
  canFind?: boolean;
  pictures?: string;                    // what another model saw in them, if they are not sent
}
interface Result { outcome: NonNullable<C.ChatMessage['outcome']>; error?: C.SideAskError }
/** How a turn ended. `reason` is there only if nothing in the thread tells it. */
interface Ended { failed: boolean; reason?: string }

/** One turn. Everything it needs is copied here when it starts. */
interface Run {
  turn: C.ActiveTurn;
  thread: C.Thread;
  message: C.ChatMessage;               // the new answer
  previous?: C.ChatMessage;             // retry only: the answer to replace
  edited?: C.ChatMessage;               // retry only: replaces the question together with the answer
  settings: C.PluginSettings;
  abort: AbortController;
  snap?: C.DocSnapshot;
  sources?: LoadedSource[];             // that go along with the question
  canFind?: boolean;                    // the model was told that it can propose a search
  usage?: C.Usage;
  warning?: string;
  finished: boolean;
  done: Promise<void>;
}

/** Lives on the plugin, so closing the panel or changing notes does not stop an answer. */
export class ChatController {
  private readonly deps: ControllerDeps;
  private readonly threads = new Map<string, C.Thread>();
  private readonly runs = new Map<string, Run>();                    // by thread id
  private readonly drafts = new Map<string, C.Draft>();              // by thread id
  private readonly bytes = new Map<string, Uint8Array>();            // attachments that are not on disk yet, by id
  private readonly writing = new Set<Promise<void>>();               // of those
  private readonly contexts = new Map<string, C.BuiltContext>();     // the last one sent, by thread id
  private readonly cutFiles = new Map<string, Picked[]>();           // of which only parts were sent last, by thread id
  private readonly unsaved = new Set<string>();
  private readonly ended = new Map<string, Ended>();                 // by thread id, until a panel shows it
  private readonly restored = new Set<string>();                     // notes whose tabs were read from the disk
  private readonly removed = new Set<string>();                      // deleted threads, which may still be on disk
  private readonly moves: ((path: string) => string)[] = [];          // every rename, for what was read before it
  private readonly listeners = new Set<(e: C.ControllerEvent) => void>();
  private disposed = false;

  constructor(deps: ControllerDeps) {
    this.deps = deps;
  }

  // ------------------------------------------------------------------------------------- threads

  /**
   * The thread to show for a note: `wanted` if it can be read, else the tab that was used last, else
   * the latest thread, else an empty one.
   */
  async openLatest(docPath: string, wanted?: string): Promise<C.Thread> {
    await this.restoreTabs(docPath);
    const thread = wanted === undefined ? null : await this.open(docPath, wanted);
    if (thread) return thread;
    const [tab] = this.tabs(docPath).sort((a, b) => b.updatedAt - a.updatedAt);
    if (tab) return tab;
    for (const { id } of (await this.list(docPath)).threads) {
      const latest = await this.open(docPath, id);
      if (latest) return latest;
    }
    const empty = [...this.threads.values()].find((t) => t.docPath === docPath && t.messages.length === 0);
    return empty ?? this.newThread(docPath);
  }

  /** The threads of a note that have a question, the latest first. If that `failed`, only those in memory. */
  async list(docPath: string): Promise<{ threads: C.ThreadSummary[]; failed: boolean }> {
    const { threads, failed } = await this.withMemory(() => this.deps.store.list(docPath));
    return {
      threads: threads.filter((thread) => thread.docPath === docPath && thread.messageCount > 0).sort((a, b) => b.updatedAt - a.updatedAt),
      failed,
    };
  }

  /** Memory is newer than the disk, and holds threads that could not be saved. */
  private async withMemory(read: () => Promise<C.ThreadSummary[]>): Promise<{ threads: C.ThreadSummary[]; failed: boolean }> {
    const threads = new Map<string, C.ThreadSummary>();
    let failed = false;
    try {
      for (const summary of await read()) threads.set(summary.id, summary);
    } catch (e) {
      console.error('Side-Ask: could not list the stored threads', e);
      failed = true;
    }
    for (const thread of this.threads.values()) threads.set(thread.id, summarizeThread(thread));
    for (const id of this.removed) threads.delete(id);
    return { threads: [...threads.values()], failed };
  }

  async open(docPath: string, id: string): Promise<C.Thread | null> {
    if (this.removed.has(id)) return null;
    const cached = this.threads.get(id);
    if (cached) return cached;
    const since = this.moves.length;
    let stored: C.Thread | null = null;
    try {
      stored = await this.deps.store.get(docPath, id);
    } catch (e) {
      console.error('Side-Ask: could not read a thread', e);
    }
    return stored ? this.keep(stored, since) : this.threads.get(id) ?? null;
  }

  /** Takes over a thread from the disk, unless it was opened or deleted while the file was read. */
  private keep(stored: C.Thread, since: number): C.Thread | null {
    const raced = this.threads.get(stored.id);
    if (raced || this.removed.has(stored.id)) return raced ?? null;
    for (const move of this.moves.slice(since)) moveThread(stored, move);
    for (const message of stored.messages) {
      // Saved when its turn started, but Obsidian closed before the turn ended.
      if (message.role === 'assistant' && !message.outcome) message.outcome = 'cancelled';
    }
    this.threads.set(stored.id, stored);
    return stored;
  }

  /** The thread stays in memory until its first question. */
  newThread(docPath: string): C.Thread {
    const now = this.now();
    const thread: C.Thread = { id: newId(), docPath, title: NEW_THREAD, createdAt: now, updatedAt: now, messages: [] };
    this.threads.set(thread.id, thread);
    return thread;
  }

  thread(id: string): C.Thread | null {
    return this.threads.get(id) ?? null;
  }

  /** What the panel shows about a thread besides its messages. */
  threadStatus(id: string): { partialRanges: C.SourceRange[] | null; cutFiles: readonly Picked[]; unsaved: boolean } {
    const context = this.contexts.get(id);
    return { cutFiles: this.cutFiles.get(id) ?? [], partialRanges: context?.truncated ? context.includedRanges : null, unsaved: this.unsaved.has(id) };
  }

  /** False if the thread cannot be read. A name is not a change of the thread, so its date stays. */
  async renameThread(docPath: string, id: string, title: string): Promise<boolean> {
    const thread = await this.open(docPath, id);
    if (!thread) return false;
    const name = title.replace(/\s+/g, ' ').trim().slice(0, MAX_OWN_TITLE);
    if (!name || name === thread.title) return true;
    thread.title = name;
    if (thread.messages.length > 0) this.save(thread);
    this.emit({ type: 'thread', threadId: id });
    return true;
  }

  /** Deletes a thread for good. Rejects if it is answering, or if the file cannot be changed. */
  async removeThread(docPath: string, id: string): Promise<void> {
    if (this.runs.has(id)) throw new Error('This thread is still answering');
    if (this.removed.has(id)) return;
    const thread = this.threads.get(id);
    // First, so that nobody opens it from the disk while the file is written.
    this.removed.add(id);
    this.threads.delete(id);
    this.emit({ type: 'deleted', threadId: id, docPath: thread?.docPath ?? docPath });
    try {
      await this.deps.store.remove(thread?.docPath ?? docPath, id);
      this.contexts.delete(id);
      this.cutFiles.delete(id);
      this.unsaved.delete(id);
      for (const ref of this.drafts.get(id)?.attachments ?? []) this.bytes.delete(ref.id);
      this.drafts.delete(id);
      this.ended.delete(id);
    } catch (e) {
      this.removed.delete(id);
      if (thread) this.threads.set(id, thread);
      this.emit({ type: 'tabs' });      // it is back
      throw e;
    }
  }

  /** Replaces the highlights and notes of an answer. */
  setAnnotations(threadId: string, messageId: string, annotations: C.Annotation[]): void {
    const thread = this.threads.get(threadId);
    const message = thread?.messages.find((m) => m.id === messageId);
    if (!thread || message?.role !== 'assistant') return;
    if (annotations.length > 0) message.annotations = structuredClone(annotations);
    else delete message.annotations;
    this.save(thread);
    this.emit({ type: 'thread', threadId });
  }

  /** Puts another text in place of a part of an answer. False if that part is not there any more. */
  replaceInAnswer(threadId: string, messageId: string, from: string, to: string): boolean {
    const thread = this.threads.get(threadId);
    const message = thread?.messages.find((m) => m.id === messageId);
    if (!thread || message?.role !== 'assistant' || !from || !message.text.includes(from)) return false;
    message.text = message.text.replace(from, () => to);
    this.save(thread);
    this.emit({ type: 'thread', threadId });
    return true;
  }

  // ---------------------------------------------------------------------------------------- tabs

  /** The open tabs of a note, in the order in which they were opened. Every window has the same ones. */
  tabs(docPath: string): C.Thread[] {
    return [...this.threads.values()].filter((thread) => thread.docPath === docPath && thread.tab !== undefined)
      .sort((a, b) => a.tab! - b.tab!);
  }

  openTab(id: string): void {
    const thread = this.threads.get(id);
    if (!thread || thread.tab !== undefined) return;
    this.addTab(thread);
    if (thread.messages.length > 0) this.save(thread);
    this.emit({ type: 'tabs' });
  }

  private addTab(thread: C.Thread): void {
    thread.tab = Math.max(this.now(), ...this.tabs(thread.docPath).map(({ tab }) => tab! + 1));
  }

  /**
   * The thread itself stays, and so does an answer that is running. Only one without a question goes,
   * with what was typed in it. Returns how to undo this.
   */
  closeTab(id: string): () => void {
    const thread = this.threads.get(id);
    if (!thread) return () => {};
    const { tab } = thread;
    const draft = this.drafts.get(id);
    const since = this.moves.length;
    delete thread.tab;
    if (thread.messages.length > 0) {
      if (tab !== undefined) this.save(thread);
      this.emit({ type: 'tabs' });
    } else {
      this.threads.delete(id);
      this.drafts.delete(id);
      this.emit({ type: 'deleted', threadId: id, docPath: thread.docPath });
    }
    return () => {
      if (this.removed.has(id)) return;                              // deleted meanwhile
      if (!this.threads.has(id)) {
        for (const move of this.moves.slice(since)) {
          moveThread(thread, move);
          moveRefs(draft?.quotes, move);
        }
        this.threads.set(id, thread);
        if (draft) this.drafts.set(id, draft);
      }
      if (tab === undefined || thread.tab !== undefined) return;
      thread.tab = tab;                 // where it was before
      if (thread.messages.length > 0) this.save(thread);
      this.emit({ type: 'tabs' });
    };
  }

  /** The tabs that were open when Obsidian closed. */
  private async restoreTabs(docPath: string): Promise<void> {
    if (this.restored.has(docPath)) return;
    const isTab = ({ tab }: { tab?: number }): boolean => tab !== undefined;
    const since = this.moves.length;
    try {
      if ((await this.deps.store.list(docPath)).some(isTab)) {
        for (const thread of (await this.deps.store.all(docPath)).filter(isTab)) this.keep(thread, since);
      }
    } catch (e) {
      console.error('Side-Ask: could not read the open tabs of a note', e);
      return;
    }
    const path = this.moves.slice(since).reduce((at, move) => move(at), docPath);
    // Renamed while the disk was read, so the threads may already have been at the new path.
    if (path !== docPath) return this.restoreTabs(path);
    this.restored.add(docPath);
    this.emit({ type: 'tabs' });
  }

  /**
   * What is open about other notes: their tabs, and threads there that have news. By note, with the one
   * that was used last at the top.
   */
  async elsewhere(docPath: string): Promise<{ docPath: string; threads: C.ThreadSummary[] }[]> {
    const notes = new Map<string, C.ThreadSummary[]>();
    for (const thread of (await this.withMemory(() => this.deps.store.everywhere())).threads) {
      if (thread.docPath === docPath || (thread.tab === undefined && !this.news(thread.id)) || this.isBlank(thread.id)) continue;
      notes.set(thread.docPath, [...notes.get(thread.docPath) ?? [], thread]);
    }
    const order = ({ tab = Number.MAX_SAFE_INTEGER }: C.ThreadSummary): number => tab;
    const used = ({ threads }: { threads: C.ThreadSummary[] }): number => Math.max(...threads.map(({ updatedAt }) => updatedAt));
    return [...notes].map(([path, threads]) => ({ docPath: path, threads: threads.sort((a, b) => order(a) - order(b)) }))
      .sort((a, b) => used(b) - used(a));
  }

  /** What a thread is called in lists. Until its first question, that is what is typed so far. */
  label({ id, title }: { id: string; title: string }): string {
    const thread = this.threads.get(id);
    return thread?.messages.length === 0 ? titleOf(this.draft(id).text) : thread?.title ?? title;
  }

  /** Nothing was asked, typed or quoted in it yet. */
  isBlank(id: string): boolean {
    const { text, quotes, excerpts, attachments } = this.draft(id);
    return this.threads.get(id)?.messages.length === 0 && !text.trim() && quotes.length + excerpts.length + attachments.length === 0;
  }

  news(id: string): C.ThreadNews | null {
    if (this.runs.has(id)) return 'answering';
    const ended = this.ended.get(id);
    return ended ? (ended.failed ? 'failed' : 'answered') : null;
  }

  /** Every thread with news, in all notes. */
  withNews(): { id: string; news: C.ThreadNews }[] {
    return [...this.threads.keys()].flatMap((id) => {
      const news = this.news(id);
      return news ? [{ id, news }] : [];
    });
  }

  /** To be called when a panel shows how the last turn ended. Returns what the thread does not tell about that. */
  seen(id: string): string | null {
    const ended = this.ended.get(id);
    if (!ended) return null;
    this.ended.delete(id);
    this.emit({ type: 'tabs' });
    return ended.reason ?? null;
  }

  // --------------------------------------------------------------------------------------- turns

  /** Resolves when the turn ends. A failed turn is stored on its answer; only misuse rejects. */
  async send(i: {
    threadId: string; question: string; model: C.ModelRef;
    quotes: C.QuoteRef[]; excerpts?: C.ExcerptRef[]; skills?: C.SkillRef[]; attachments?: C.AttachmentRef[];
  }): Promise<void> {
    const thread = this.idleThread(i.threadId);
    const { quotes, excerpts = [], skills = [], attachments = [] } = structuredClone({
      quotes: i.quotes, excerpts: i.excerpts, skills: i.skills, attachments: i.attachments,
    });
    const history = answeredTurns(thread.messages);
    const run = this.begin(thread, i.model);
    if (thread.messages.length === 0 && thread.title === NEW_THREAD) thread.title = titleOf(i.question);
    const message: C.ChatMessage = {
      id: newId(), role: 'user', text: i.question, createdAt: run.turn.startedAt,
      ...(quotes.length > 0 && { quotes }), ...(excerpts.length > 0 && { excerpts }), ...(skills.length > 0 && { skills }),
      ...(attachments.length > 0 && { attachments }),
    };
    thread.messages.push(message, run.message);
    await this.start(run, { message, history, dropMissing: false });
  }

  /** The old answer stays in the thread until the new one has text. So does the old question, if it was `edited`. */
  async retry(threadId: string, model: C.ModelRef, edited?: string): Promise<void> {
    const thread = this.idleThread(threadId);
    const previous = thread.messages.at(-1);
    const asked = thread.messages.at(-2);
    if (previous?.role !== 'assistant' || asked?.role !== 'user') throw new Error('There is no answer to retry');
    const history = answeredTurns(thread.messages.slice(0, -2));
    const run = this.begin(thread, model, previous);
    let message = asked;
    if (edited !== undefined && edited !== asked.text) {
      message = run.edited = { ...structuredClone(asked), id: newId(), text: edited, createdAt: run.turn.startedAt };
      run.turn.edited = edited;
    }
    // The error card of a missing skill or attachment offers to go on without it.
    const dropMissing = previous.error?.code === 'skill-missing' || previous.error?.code === 'file-missing';
    await this.start(run, { message, history, dropMissing });
  }

  stop(threadId: string): void {
    const run = this.runs.get(threadId);
    if (!run || run.abort.signal.aborted) return;
    run.turn.status = 'Stopping…';
    run.abort.abort();
    this.emitTurn(run);
  }

  active(): readonly C.ActiveTurn[] {
    return [...this.runs.values()].map((run) => ({ ...run.turn }));
  }

  private idleThread(id: string): C.Thread {
    const thread = this.threads.get(id);
    if (this.disposed) throw new Error('Side-Ask is closing');
    if (!thread) throw new Error('This thread is not open');
    if (this.runs.has(id)) throw new Error('This thread is still answering');
    return thread;
  }

  private begin(thread: C.Thread, picked: C.ModelRef, previous?: C.ChatMessage): Run {
    const settings = structuredClone(this.deps.settings());
    const { model: info, label } = describeModel(settings, picked);
    const model: C.ModelRef = { subscriptionId: picked.subscriptionId, modelId: picked.modelId };
    if (picked.effort && info?.efforts?.includes(picked.effort)) model.effort = picked.effort;

    const now = this.now();
    const message: C.ChatMessage = { id: newId(), role: 'assistant', text: '', createdAt: now, model, modelLabel: label };
    const run: Run = {
      turn: {
        threadId: thread.id, docPath: thread.docPath, assistantMessageId: message.id,
        phase: 'preparing', startedAt: now, model: { ...model }, text: '', reasoning: '',
      },
      thread, message, ...(previous && { previous }), settings,
      abort: new AbortController(), finished: false, done: Promise.resolve(),
    };
    this.runs.set(thread.id, run);
    this.ended.delete(thread.id);
    if (thread.tab === undefined) this.addTab(thread);
    thread.lastModel = { ...model };
    thread.updatedAt = now;
    return run;
  }

  private start(run: Run, question: Question): Promise<void> {
    this.save(run.thread);
    this.emit({ type: 'thread', threadId: run.thread.id });
    this.emitTurn(run);
    run.done = this.drive(run, question);
    return run.done;
  }

  private async drive(run: Run, question: Question): Promise<void> {
    let result: Result;
    try {
      result = await this.stream(run, question);
    } catch (e) {
      // Of all subscriptions: the one that read a picture may be another than that of the answer.
      const secrets = run.settings.subscriptions
        .flatMap((sub) => [sub.apiKeySecretId, ...sub.env.map((entry) => entry.secretId)])
        .filter((id): id is string => Boolean(id))
        .map((id) => this.deps.resolveSecret(id))
        .filter((val): val is string => Boolean(val));
      const detail = redact(e instanceof Error ? e.message : String(e), secrets);
      result = failure('unknown', 'The answer failed unexpectedly.', { label: 'Try again', action: 'retry' }, detail);
    }
    this.finish(run, run.abort.signal.aborted && result.outcome === 'error' ? { outcome: 'cancelled' } : result);
  }

  private async stream(run: Run, question: Question): Promise<Result> {
    const { turn, settings, abort } = run;
    const { subscription, model } = describeModel(settings, turn.model);
    if (!subscription?.enabled) {
      return failure('model-unavailable', 'This subscription was removed or turned off.', { label: 'Choose a model', action: 'pick-model' });
    }
    try {
      this.deps.recordRecent({ ...turn.model });
    } catch (e) {
      console.error('Side-Ask: could not record a recent model', e);
    }

    run.snap = await this.snapshot(turn);
    if (abort.signal.aborted) return { outcome: 'cancelled' };
    const { skills, missing } = await this.loadSkills(question.message.skills ?? []);
    if (abort.signal.aborted) return { outcome: 'cancelled' };
    if (missing.length > 0) {
      const gone = (skill: C.SkillRef): boolean => missing.some((ref) => ref.id === skill.id);
      // The next question must not run into the same gap.
      this.setDraft(turn.threadId, { skills: this.draft(turn.threadId).skills.filter((skill) => !gone(skill)) });
      if (!question.dropMissing) {
        return failure('skill-missing', `${nameList(missing)} could not be read. ${missing.length > 1 ? 'They were' : 'It was'} moved or deleted.`,
          { label: 'Ask without it', action: 'retry' });
      }
      question.message.skills = question.message.skills?.filter((skill) => !gone(skill));
      if (question.message.skills?.length === 0) delete question.message.skills;
    }

    const provider = this.deps.provider(subscription.kind);
    const own = question.message.attachments ?? [];
    const { attached, lost } = await this.loadAttachments(question);
    if (abort.signal.aborted) return { outcome: 'cancelled' };
    if (lost.length > 0) {
      if (!question.dropMissing) {
        return failure('file-missing', `${lost.map(({ name }) => `“${name}”`).join(', ')} could not be read. ${lost.length > 1 ? 'They were' : 'It was'} moved or deleted.`,
          { label: 'Ask without it', action: 'retry' });
      }
      question.message.attachments = own.filter((ref) => !lost.includes(ref));
      if (question.message.attachments.length === 0) delete question.message.attachments;
    }

    const sources = await this.loadSources(turn.docPath);
    if (abort.signal.aborted) return { outcome: 'cancelled' };
    if (sources.length > 0) {
      run.sources = sources;
      run.message.sources = sources.map(({ source: { id, n, kind, name, ref } }) => ({ id, n, kind, name, ref }));
      attached.sources = sources.map(({ source: { id, n, name, ref }, text }) => ({ id, n, name, text, ...(ref && { from: ref }) }));
    }

    if (this.deps.canFind?.()) run.canFind = attached.canFind = true;

    const sees = attached.images.length === 0 || await this.canSee(turn.model, run);
    if (!sees) {
      const read = await this.readPictures(run, question.message, attached.images);
      if (typeof read === 'string') attached.pictures = read;
      else if (read.outcome === 'cancelled') return read;
      else if (sees === false) {
        // Pictures of earlier questions are only left out. The prompt says so.
        if (question.message.attachments?.some(({ kind }) => kind === 'image')) return read;
        attached.images = [];
      }                                 // else: not known whether it sees, so it may try
    }

    const { request, context, room, cutFiles } = assemble(run.snap, question, skills, attached, turn.model, settings, subscription.kind, model?.contextTokens);
    if (skills.length + attached.files.length + attached.sources.length > 0 && context.truncated && room < MIN_NOTE_TOKENS) {
      const [who, many] = attached.sources.length > 0 ? ['The sources of the note', true] : attached.files.length > 0 ? [`The attached ${attached.files.length > 1 ? 'files' : 'file'}`, attached.files.length > 1] : [nameList(skills), skills.length > 1];
      return failure('context-too-long', `${who} ${many ? 'leave' : 'leaves'} no room for the note in this model.`,
        { label: 'Choose a model', action: 'pick-model' });
    }
    this.contexts.set(turn.threadId, context);
    this.cutFiles.set(turn.threadId, cutFiles);

    const events = provider.send(request, this.providerContext(subscription, run));
    turn.phase = 'streaming';
    this.emitTurn(run);

    for await (const event of events) {
      if (run.finished) break;
      if (event.type === 'done') return { outcome: event.reason };
      if (event.type === 'error') return { outcome: 'error', error: event.error };
      this.apply(run, event);
    }
    return failure('bad-output', 'The answer ended before it was complete.', { label: 'Try again', action: 'retry' });
  }

  private providerContext(subscription: C.Subscription, { settings, abort }: Run): C.ProviderContext {
    return {
      subscription, signal: abort.signal, resolveSecret: (id) => this.deps.resolveSecret(id),
      workRoot: this.deps.workRoot, extraPathDirs: settings.extraPathDirs, timeouts: { ...TIMEOUTS },
    };
  }

  /** Null if it is not known. */
  private async canSee(ref: C.ModelRef, run: Run): Promise<boolean | null> {
    const { subscription } = describeModel(run.settings, ref);
    if (!subscription) return false;
    const provider = this.deps.provider(subscription.kind);
    if (!provider.takesImages) return false;
    return provider.canSee ? provider.canSee(ref.modelId, this.providerContext(subscription, run)) : true;
  }

  /**
   * Has another model describe the pictures, for one that cannot see them. If a model fails, for example
   * because its limit is reached, one of the next subscription takes over.
   */
  private async readPictures(run: Run, asked: C.ChatMessage, images: Attached['images']): Promise<string | Result> {
    const { refs, isChosen } = readerCandidates(run.settings);
    const tried = new Set<string>();
    let failed: Result | undefined;
    for (const ref of refs) {
      if (tried.has(ref.subscriptionId)) continue;
      const sees = await this.canSee(ref, run);
      if (run.abort.signal.aborted) return { outcome: 'cancelled' };
      if (!(sees ?? isChosen)) continue;
      tried.add(ref.subscriptionId);
      const read = await this.readWith(ref, run, asked, images);
      if (typeof read === 'string' || read.outcome === 'cancelled') return read;
      failed ??= read;
    }
    return failed ?? failure('no-images', `${describeModel(run.settings, run.turn.model).label} cannot see pictures, and none of your other models can read them for it. Files with text work.`,
      { label: 'Choose another model', action: 'pick-model' });
  }

  private async readWith(ref: C.ModelRef, run: Run, asked: C.ChatMessage, images: Attached['images']): Promise<string | Result> {
    const { turn, abort } = run;
    const { subscription, label } = describeModel(run.settings, ref);
    if (!subscription) return { outcome: 'error' };
    const [it, them] = images.length > 1 ? ['the pictures', 'them'] : ['the picture', 'it'];
    turn.status = `${label} is reading ${it}…`;
    this.emitTurn(run);
    let text = '';
    let error: C.SideAskError | undefined;
    for await (const event of this.deps.provider(subscription.kind).send(readerRequest(images, asked.text, ref), this.providerContext(subscription, run))) {
      if (run.finished || (event.type === 'done' && event.reason === 'cancelled')) return { outcome: 'cancelled' };
      if (event.type === 'text') text += event.delta;
      if (event.type === 'error') error = event.error;
      if (event.type === 'error' || event.type === 'done') break;
    }
    if (abort.signal.aborted) return { outcome: 'cancelled' };
    delete turn.status;
    this.emitTurn(run);
    if (error || !hasText(text)) {
      return failure(error?.code ?? 'bad-output', `${label} could not read ${it} for this model. ${error?.message ?? `It wrote nothing about ${them}.`}`,
        error?.fix ?? { label: 'Try again', action: 'retry' }, error?.detail);
    }
    run.message.pictureReader = label;
    return text;
  }

  /** An answer without a source is better than none, so this never rejects. */
  private async loadSources(docPath: string): Promise<LoadedSource[]> {
    try {
      return await this.deps.sources?.(docPath) ?? [];
    } catch (e) {
      console.error('Side-Ask: could not read the sources of a note', e);
      return [];
    }
  }

  private async loadSkills(refs: C.SkillRef[]): Promise<{ skills: Skill[]; missing: C.SkillRef[] }> {
    const bodies = await Promise.all(refs.map(async (ref) => {
      try {
        return await this.deps.skill?.(ref) ?? null;
      } catch (e) {
        console.error('Side-Ask: could not read a skill', e);
        return null;
      }
    }));
    return {
      skills: refs.flatMap(({ name }, n) => (bodies[n] ? [{ name, body: bodies[n] }] : [])),
      missing: refs.filter((_, n) => !bodies[n]),
    };
  }

  /**
   * Every request stands alone, so the attachments of earlier questions go along again. `lost` are those of
   * this question that cannot be read. One of an earlier question is only left out.
   */
  private async loadAttachments(question: Question): Promise<{ attached: Attached; lost: C.AttachmentRef[] }> {
    const own = question.message.attachments ?? [];
    const refs = [...question.history, question.message].flatMap(({ attachments }) => attachments ?? []);
    const attached: Attached = { files: [], images: [], sources: [] };
    const lost: C.AttachmentRef[] = [];
    for (const ref of refs.reverse()) {                              // the newest first, as long as there is room
      const { id, name, mime, kind } = ref;
      if (kind === 'image' && attached.images.length >= MAX_REQUEST_IMAGES) continue;
      const bytes = await this.readAttachment(ref);
      const text = bytes && kind === 'text' ? decodeText(bytes) : null;
      if (!bytes || (kind === 'text' && text === null)) {
        if (own.includes(ref)) lost.unshift(ref);
      } else if (text === null) {
        attached.images.unshift({ id, name, mime, data: Buffer.from(bytes).toString('base64') });
      } else {
        attached.files.unshift({ id, name, text });
      }
    }
    return { attached, lost };
  }

  private async readAttachment(ref: C.AttachmentRef): Promise<Uint8Array | null> {
    try {
      return this.bytes.get(ref.id) ?? await this.deps.store.readFile(ref);
    } catch (e) {
      console.error('Side-Ask: could not read an attachment', e);
      return null;
    }
  }

  private apply(run: Run, event: Exclude<C.StreamEvent, { type: 'done' | 'error' }>): void {
    const { turn } = run;
    switch (event.type) {
      case 'text':
        turn.text += event.delta;
        delete turn.status;
        if (run.previous && hasText(turn.text)) this.replacePrevious(run);
        break;
      case 'reasoning':
        turn.reasoning += event.delta;
        break;
      case 'status':
        turn.status = event.message;
        if (event.kind === 'warning') run.warning = event.message;
        break;
      case 'usage':
        run.usage = { ...run.usage, ...event.usage };
        break;
    }
    if (run.abort.signal.aborted) turn.status = 'Stopping…';
    this.emitTurn(run);
  }

  private replacePrevious(run: Run): void {
    const { thread, edited } = run;
    const { messages } = thread;
    const at = run.previous ? messages.indexOf(run.previous) : -1;
    if (at < 0) return;
    messages[at] = run.message;
    if (edited) {
      // Unless the user gave the thread a name, its title is the first question.
      if (at === 1 && thread.title === titleOf(messages[0]!.text)) thread.title = titleOf(edited.text);
      messages[at - 1] = edited;
    }
    this.emit({ type: 'thread', threadId: run.thread.id });
  }

  private finish(run: Run, result: Result): void {
    if (run.finished) return;
    run.finished = true;
    const { turn, thread, message, previous, edited } = run;
    const answered = hasText(turn.text);
    let { outcome, error } = result;
    if (!answered && (outcome === 'complete' || outcome === 'truncated')) {
      ({ outcome, error } = failure('bad-output', run.warning ?? 'The model returned an empty answer.', { label: 'Try again', action: 'retry' }));
    }

    message.outcome = outcome;
    if (error) message.error = error;
    if (answered) {
      const { text, find } = run.canFind ? takeFind(turn.text) : { text: turn.text };
      message.text = text || `Side-Ask can look for pages about “${find}”.`;
      if (find) message.find = find;
      const citations = run.snap && cite(message.text, run.snap, run.sources);
      if (citations?.length) message.citations = citations;
    }
    if (hasText(turn.reasoning)) message.reasoning = turn.reasoning;
    if (run.usage) message.usage = run.usage;
    // A retry without text keeps the old answer. If that was itself only an error, show the newer one.
    if (previous && !answered && outcome === 'error' && !hasText(previous.text)) this.replacePrevious(run);
    if (outcome !== 'cancelled') {
      const isKept = thread.messages.includes(message);
      this.ended.set(thread.id, { failed: outcome === 'error', ...(!isKept && error && { reason: error.message }) });
    }
    // An edited question that got no answer is not in the thread, so it goes back to the composer.
    if (edited && !thread.messages.includes(edited) && !hasText(this.draft(thread.id).text)) this.setDraft(thread.id, { text: edited.text });

    thread.updatedAt = this.now();
    this.save(thread);
    if (error) {
      turn.status = error.message;      // the only trace of the error when the old answer is kept
      this.emitTurn(run);
    }
    this.runs.delete(thread.id);
    this.emit({ type: 'thread', threadId: thread.id });
    this.emit({ type: 'turn-end', threadId: thread.id, outcome });
  }

  /** The note of the thread as it is now, even if the user moves to another note meanwhile. */
  private async snapshot(turn: C.ActiveTurn): Promise<C.DocSnapshot> {
    const asked = turn.docPath;
    const before = structuredClone(this.deps.docs.current());
    let fresh: C.DocSnapshot | undefined;
    try {
      fresh = structuredClone(await this.deps.docs.refresh());
    } catch (e) {
      console.error('Side-Ask: could not read the note again', e);
    }
    // turn.docPath differs from `asked` if the note was renamed during the refresh.
    const snap = [fresh, before].find((s) => s && (s.path === asked || s.path === turn.docPath));
    if (snap) return { ...snap, path: turn.docPath };
    // The question can come from another window than the one whose note is current.
    if (turn.docPath) {
      try {
        const stored = structuredClone(await this.deps.docs.read?.(turn.docPath));
        if (stored) return { ...stored, path: turn.docPath };
      } catch (e) {
        console.error('Side-Ask: could not read the note of a thread', e);
      }
    }
    const title = turn.docPath.split('/').at(-1)!.replace(/\.md$/i, '');
    return { path: turn.docPath, title, kind: turn.docPath ? 'other' : 'none', text: '', hash: hashText(''), headings: [] };
  }

  /** Called at the start and the end of a turn only. The copy stays valid if the store writes later. */
  private save(thread: C.Thread): void {
    const mark = (failed: boolean): void => {
      if (this.removed.has(thread.id)) return;
      if (this.unsaved.has(thread.id) === failed) return;
      if (failed) this.unsaved.add(thread.id);
      else this.unsaved.delete(thread.id);
      this.emit({ type: 'thread', threadId: thread.id });
    };
    const files = thread.messages.flatMap(({ attachments }) => attachments ?? []).filter(({ id }) => this.bytes.has(id));
    const write = async (): Promise<void> => {
      if (files.length > 0) {
        const written = this.writeFiles(files);
        this.writing.add(written);
        await written.finally(() => this.writing.delete(written));
        if (this.removed.has(thread.id)) return this.deps.store.removeFiles([thread]);
      }
      await this.deps.store.save(structuredClone(thread));
    };
    write().then(() => mark(false), (e: unknown) => {
      console.error('Side-Ask: could not save a thread', e);
      mark(true);
    });
  }

  /** Before the thread that names them. What fails stays in memory, for the next time the thread is saved. */
  private async writeFiles(refs: C.AttachmentRef[]): Promise<void> {
    for (const ref of refs) {
      const bytes = this.bytes.get(ref.id);
      if (!bytes) continue;
      await this.deps.store.saveFile(ref, bytes);
      this.bytes.delete(ref.id);
    }
  }

  // ---------------------------------------------------------------------------------- attachments

  /** Adds it to the next question of a thread. It is written to disk when that is sent. */
  attach(threadId: string, file: Omit<C.AttachmentRef, 'id'>, bytes: Uint8Array): void {
    if (!this.threads.has(threadId)) return;                         // closed while the file was read
    const id = newId();
    this.bytes.set(id, bytes);
    this.setDraft(threadId, { attachments: [...this.draft(threadId).attachments, { ...file, id }] });
  }

  detach(threadId: string, id: string): void {
    this.bytes.delete(id);
    this.setDraft(threadId, { attachments: this.draft(threadId).attachments.filter((ref) => ref.id !== id) });
  }

  /** For an <img>. */
  attachmentUrl(ref: C.AttachmentRef): string {
    const bytes = this.bytes.get(ref.id);
    return bytes ? `data:${ref.mime};base64,${Buffer.from(bytes).toString('base64')}` : this.deps.store.fileUrl(ref);
  }

  // -------------------------------------------------------------------------------------- drafts

  /** Every thread has its own. Until the user changes it, it goes on with the skills of the last question. */
  draft(threadId: string): C.Draft {
    const skills = [...usedSkills(this.threads.get(threadId) ?? null)];
    return structuredClone(this.drafts.get(threadId) ?? { text: '', quotes: [], excerpts: [], skills, attachments: [] });
  }

  /** Parts that are left out stay as they are. */
  setDraft(threadId: string, change: Partial<C.Draft>): void {
    this.drafts.set(threadId, structuredClone({ ...this.draft(threadId), ...change }));
    this.emit({ type: 'draft', threadId });
  }

  // ------------------------------------------------------------------------------------- renames

  /** `from` is a note or a folder. */
  renameDoc(from: string, to: string): void {
    if (from === '' || from === to) return;
    const move = (path: string): string => {
      if (path === from) return to;
      return path.startsWith(from + '/') ? to + path.slice(from.length) : path;
    };
    this.moves.push(move);

    for (const run of this.runs.values()) {
      run.turn.docPath = move(run.turn.docPath);
      if (run.snap) run.snap = { ...run.snap, path: move(run.snap.path) };
      moveRefs(run.edited?.quotes, move);                            // not in the thread yet
    }
    const moved: string[] = [];
    for (const thread of this.threads.values()) {
      const { docPath } = thread;
      const isChanged = moveThread(thread, move);
      if (thread.docPath !== docPath) moved.push(thread.id);         // the store moves its file
      else if (isChanged) this.save(thread);
    }
    const quoting = [...this.drafts].filter(([, { quotes }]) => quotes.some(({ docPath }) => move(docPath) !== docPath));
    for (const [, { quotes }] of quoting) moveRefs(quotes, move);
    for (const path of [...this.restored]) {
      if (move(path) !== path && this.restored.delete(path)) this.restored.add(move(path));
    }

    for (const threadId of moved) this.emit({ type: 'thread', threadId });
    for (const [threadId] of quoting) this.emit({ type: 'draft', threadId });
  }

  // -------------------------------------------------------------------------------------- events

  subscribe(cb: (e: C.ControllerEvent) => void): () => void {
    const listener = (e: C.ControllerEvent): void => cb(e);
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** `immediate` does not wait for the providers, but still hands partial answers to the store. */
  async dispose(immediate: boolean): Promise<void> {
    this.disposed = true;
    const runs = [...this.runs.values()];
    for (const run of runs) this.stop(run.thread.id);
    if (immediate) for (const run of runs) this.finish(run, { outcome: 'cancelled' });
    else await Promise.all(runs.map((run) => run.done));
    // The store can only flush a thread that it has got.
    await Promise.allSettled([...this.writing]);
    this.listeners.clear();
  }

  private emitTurn(run: Run): void {
    this.emit({ type: 'turn', turn: { ...run.turn } });
  }

  private emit(event: C.ControllerEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (e) {
        console.error('Side-Ask: a listener failed', e);
      }
    }
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }
}

// ---------------------------------------------------------------------------------------- helpers

/** Names a model as shown next to an answer, also when the model or its subscription is gone. */
export function describeModel(settings: C.PluginSettings, ref: C.ModelRef): {
  subscription?: C.Subscription; model?: C.ModelInfo; name: string; label: string;
} {
  const subscription = settings.subscriptions.find((sub) => sub.id === ref.subscriptionId);
  const model = subscription && [...subscription.models, ...subscription.manualModels].find((m) => m.id === ref.modelId);
  const name = model?.label || ref.modelId;
  return { subscription, model, name, label: subscription ? `${name} · ${subscription.label}` : name };
}

/** The skills of the last question. */
export function usedSkills(thread: C.Thread | null): readonly C.SkillRef[] {
  return thread?.messages.findLast((message) => message.role === 'user')?.skills ?? [];
}

/** A nonce for citation placeholders that cannot be confused with the text itself. */
export function unusedNonce(text: string): string {
  let nonce = newNonce();
  while (text.includes(nonce)) nonce = newNonce();
  return nonce;
}

/** Questions with their answers. A turn that failed or was stopped before any text is left out whole. */
function answeredTurns(messages: C.ChatMessage[]): C.ChatMessage[] {
  return messages.flatMap((question, n) => {
    const answer = messages[n + 1];
    const usable = question.role === 'user' && answer?.role === 'assistant' && answer.outcome !== 'error' && hasText(answer.text);
    return usable ? [question, answer] : [];
  });
}

function assemble(
  doc: C.DocSnapshot, question: Question, skills: Skill[], whole: Attached, model: C.ModelRef, settings: C.PluginSettings,
  kind: C.ProviderKind, modelContext: number | undefined,
): { request: C.ChatRequest; context: C.BuiltContext; room: number; cutFiles: Picked[] } {
  const { text, excerpts, attachments } = question.message;
  const quotes = (question.message.quotes ?? []).map((quote) => withCurrentLines(quote, doc));
  let attached: Attached = { ...whole, files: [], sources: [] };
  const build = (context: C.BuiltContext, history: C.ChatMessage[], historyBudget: number, extras = true): C.ChatRequest => buildRequest({
    requestId: newId(), doc, context, history, question: text, quotes, excerpts, attachments, model,
    ...(extras && { skills, ...attached }),
    custom: settings.customInstructions, historyBudget,
  });

  if (whole.files.length + whole.sources.length > 0) {
    let filesRoom = settings.filesTokenBudget;
    if (modelContext) {
      // The note and the conversation come first, but no more than half of what this model can read.
      const free = Math.floor(modelContext * 0.6) - build(NO_CONTEXT, [], 0).estimatedTokens;
      const others = Math.min(settings.contextTokenBudget, estimateTokens(doc.text) + estimateTokens(question.history.map((message) => message.text).join('')));
      filesRoom = Math.min(filesRoom, Math.max(free - others, Math.floor(free / 2)));
    } else if (kind === 'ollama' || kind === 'openai-http') {
      filesRoom = Math.min(filesRoom, UNKNOWN_SERVER_TOKENS);
    }
    // "And why?" tells little, so the question before it counts too.
    const before = question.history.findLast(({ role }) => role === 'user')?.text ?? '';
    const about = [text, ...quotes.map((quote) => quote.text), ...(excerpts ?? []).map((excerpt) => excerpt.text), before].join('\n');
    const picked = pickPassages([...whole.sources, ...whole.files], about, filesRoom);
    attached = {
      ...whole, files: picked.slice(whole.sources.length),
      sources: whole.sources.map((source, n) => ({ ...source, ...picked[n] })),
    };
  }

  const fixedTokens = build(NO_CONTEXT, [], 0).estimatedTokens;
  const historyTokens = build(NO_CONTEXT, question.history, Number.MAX_SAFE_INTEGER).estimatedTokens - fixedTokens;
  // The setting is about the note and the conversation. A long skill or file must not push the note out.
  const extraTokens = fixedTokens - build(NO_CONTEXT, [], 0, false).estimatedTokens;
  const budget = splitBudget({ setting: settings.contextTokenBudget + extraTokens, modelContext, historyTokens, fixedTokens });

  const focus = quotes.flatMap((quote) => (quote.docPath === doc.path && quote.range ? [quote.range] : []));
  if (doc.cursorLine !== undefined) focus.push({ startLine: doc.cursorLine, endLine: doc.cursorLine });
  const context = buildContext(doc, focus, budget.document, { frontmatter: settings.includeFrontmatter });
  return { request: build(context, question.history, budget.history), context, room: budget.document, cutFiles: [...attached.sources, ...attached.files].filter(({ parts }) => parts) };
}

/** The note may have changed since the passage was quoted, so its line numbers may be wrong now. */
function withCurrentLines(quote: C.QuoteRef, doc: C.DocSnapshot): C.QuoteRef {
  if (doc.kind !== 'markdown' || quote.docPath !== doc.path || !quote.range || !quote.docHash || quote.docHash === doc.hash) return quote;
  try {
    return { ...quote, range: locate(quote.text, quote.range, doc.text)?.range };
  } catch (e) {
    console.error('Side-Ask: could not locate a quote', e);
    return quote;
  }
}

function cite(text: string, doc: C.DocSnapshot, sources: LoadedSource[] | undefined): C.Citation[] {
  if (doc.kind !== 'markdown' && !sources) return [];
  try {
    return extractCitations(text, doc, unusedNonce(text), locate, sources?.map((one) => ({ ...one.source, text: one.text }))).citations;
  } catch (e) {
    console.error('Side-Ask: could not read the citations of an answer', e);
    return [];
  }
}

/** True if one of them was about a note that moved. */
function moveRefs(refs: { docPath: string }[] | undefined, move: (path: string) => string): boolean {
  let isChanged = false;
  for (const ref of refs ?? []) {
    const path = move(ref.docPath);
    isChanged ||= path !== ref.docPath;
    ref.docPath = path;
  }
  return isChanged;
}

function moveThread(thread: C.Thread, move: (path: string) => string): boolean {
  for (const { sources = [], citations = [] } of thread.messages) {
    for (const source of [...sources, ...citations.flatMap(({ source: cited }) => cited ?? [])]) if (source.kind === 'note') source.ref = move(source.ref);
  }
  return moveRefs([thread, ...thread.messages.flatMap(({ quotes = [], citations = [] }) => [...quotes, ...citations])], move);
}

function failure(code: C.ErrorCode, message: string, fix: C.SideAskError['fix'], detail?: string): Result {
  return { outcome: 'error', error: { code, message, ...(detail && { detail }), ...(fix && { fix }) } };
}

function titleOf(question: string): string {
  const line = question.replace(/\s+/g, ' ').trim();
  return line.length > MAX_TITLE ? line.slice(0, MAX_TITLE).trimEnd() + '…' : line || NEW_THREAD;
}

function nameList(skills: { name: string }[]): string {
  return `The ${skills.length > 1 ? 'skills' : 'skill'} ${skills.map(({ name }) => `“${name}”`).join(', ')}`;
}

function hasText(s: string): boolean {
  return s.trim() !== '';
}
