import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatController } from '../../src/chat/controller';
import type * as C from '../../src/contracts';
import { hashText } from '../../src/core/ids';
import { newSubscription, parseSettings } from '../../src/core/settings';
import type { ThreadStore } from '../../src/store/threads';

vi.mock('../../src/core/locate', () => ({
  locate: (text: string, _hint: unknown, doc: string) => {
    const from = doc.indexOf(text);
    if (from < 0) return null;
    const startLine = doc.slice(0, from).split('\n').length;
    return { from, to: from + text.length, range: { startLine, endLine: startLine + text.split('\n').length - 1 }, score: 1 };
  },
}));

const snapshot = (path: string, text: string): C.DocSnapshot => ({
  path, title: path.replace(/\.md$/, ''), kind: 'markdown', text, hash: hashText(text), headings: [],
});

class FakeProvider implements C.SubscriptionProvider {
  readonly streams = 'token' as const;
  script: (C.StreamEvent | Error)[] | null = null;
  private queue: (C.StreamEvent | Error)[] = [];
  private wake: () => void = () => {};

  constructor(readonly kind: C.ProviderKind) {}

  push(...events: (C.StreamEvent | Error)[]): void {
    this.queue.push(...events);
    this.wake();
  }

  async *send(_req: C.ChatRequest, ctx: C.ProviderContext): AsyncIterable<C.StreamEvent> {
    this.queue = this.script ? [...this.script] : [];
    ctx.signal.addEventListener('abort', () => this.push({ type: 'done', reason: 'cancelled' }));
    for (;;) {
      const event = this.queue.shift();
      if (!event) {
        await new Promise<void>((resolve) => { this.wake = resolve; });
        continue;
      }
      if (event instanceof Error) throw event;
      yield event;
      if (event.type === 'done' || event.type === 'error') return;
    }
  }

  listModels(): Promise<C.ModelInfo[]> { return Promise.resolve([]); }
  probe(): Promise<C.ProbeResult> { return Promise.resolve({ ok: true }); }
}

const text = (delta: string): C.StreamEvent => ({ type: 'text', delta });
const DONE: C.StreamEvent = { type: 'done', reason: 'complete' };
const LIMIT: C.SideAskError = { code: 'rate-limited', message: 'Limit reached' };
const opus: C.ModelRef = { subscriptionId: 'sub-claude', modelId: 'opus' };
const quote = (docPath: string, body: string): C.QuoteRef => ({ id: 'q1', docPath, text: body });
const stored = (id: string, docPath: string, updatedAt: number, messages = 1, tab?: number): C.Thread => ({
  id,
  docPath,
  title: id,
  createdAt: 1,
  updatedAt,
  ...(tab !== undefined && { tab }),
  messages: Array.from({ length: messages }, (_, n) => ({
    id: `${id}-${n}`,
    role: (n % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    text: `m${n}`,
    createdAt: n + 1,
  })),
});

function setup() {
  const claude: C.Subscription = {
    ...newSubscription('claude', 'Claude'),
    id: 'sub-claude',
    models: [{ id: 'opus', label: 'Opus' }],
  };
  const settings: C.PluginSettings = { ...parseSettings({}), subscriptions: [claude] };
  const disk = new Map<string, C.Thread>();
  const saves: C.Thread[] = [];
  const store = {
    list: vi.fn(async (docPath: string): Promise<C.ThreadSummary[]> =>
      (await store.everywhere()).filter((t) => t.docPath === docPath)),
    everywhere: vi.fn(async (): Promise<C.ThreadSummary[]> =>
      [...disk.values()].map(({ messages, ...rest }) => ({ ...rest, messageCount: messages.length }))),
    all: vi.fn(async (docPath: string) => structuredClone([...disk.values()].filter((t) => t.docPath === docPath))),
    get: vi.fn(async (_docPath: string, id: string) => structuredClone(disk.get(id) ?? null)),
    save: vi.fn(async (thread: C.Thread) => {
      saves.push(thread);
      disk.set(thread.id, structuredClone(thread));
    }),
    remove: vi.fn(async (_docPath: string, id: string) => { disk.delete(id); }),
  };
  const docs = {
    snap: snapshot('a.md', 'alpha\nbeta'),
    current: () => docs.snap,
    refresh: vi.fn(async () => docs.snap),
    onChange: () => () => {},
  };
  const claudeProvider = new FakeProvider('claude');
  let clock = 1000;
  const controller = new ChatController({
    settings: () => settings,
    store: store as unknown as ThreadStore,
    docs,
    provider: () => claudeProvider,
    resolveSecret: () => null,
    workRoot: '/work',
    recordRecent: () => {},
    now: () => clock++,
  });
  const events: C.ControllerEvent[] = [];
  controller.subscribe((e) => events.push(e));
  return { controller, store, disk, saves, claude: claudeProvider, events };
}

let t: ReturnType<typeof setup>;
let errorLog: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  t = setup();
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => errorLog.mockRestore());

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('label', () => {
  it('uses the draft text for an empty thread and falls back to New question', () => {
    const thread = t.controller.newThread('a.md');
    expect(t.controller.label({ id: thread.id, title: 'Ignored' })).toBe('New question');
    t.controller.setDraft(thread.id, { text: '  Why   does\nthis hold?  ' });
    expect(t.controller.label({ id: thread.id, title: 'Ignored' })).toBe('Why does this hold?');
    t.controller.setDraft(thread.id, { text: 'a'.repeat(70) });
    expect(t.controller.label({ id: thread.id, title: 'Ignored' })).toBe(`${'a'.repeat(60)}…`);
  });

  it('uses the thread title once asked, or the supplied title if not in memory', async () => {
    const thread = t.controller.newThread('a.md');
    t.claude.script = [text('Yes.'), DONE];
    await t.controller.send({ threadId: thread.id, question: 'Original question', quotes: [], model: opus });
    expect(t.controller.label({ id: thread.id, title: 'Stale' })).toBe('Original question');
    expect(t.controller.label({ id: 'only-on-disk', title: 'Stored title' })).toBe('Stored title');
  });
});

describe('isBlank', () => {
  it('is true only for an open empty thread with no trimmed text, quotes, or excerpts', () => {
    const thread = t.controller.newThread('a.md');
    expect(t.controller.isBlank(thread.id)).toBe(true);
    t.controller.setDraft(thread.id, { text: '  \n\t ', skills: [{ id: 's/1', name: 'Quiz' }] });
    expect(t.controller.isBlank(thread.id)).toBe(true);

    t.controller.setDraft(thread.id, { text: 'hi' });
    expect(t.controller.isBlank(thread.id)).toBe(false);
    t.controller.setDraft(thread.id, { text: '', quotes: [quote('a.md', 'x')] });
    expect(t.controller.isBlank(thread.id)).toBe(false);
    t.controller.setDraft(thread.id, { quotes: [], excerpts: [{ id: 'e1', messageId: 'm1', text: 'y' }] });
    expect(t.controller.isBlank(thread.id)).toBe(false);
  });

  it('is false for unknown threads and threads that have messages', async () => {
    expect(t.controller.isBlank('missing')).toBe(false);
    const thread = t.controller.newThread('a.md');
    t.claude.script = [text('Yes.'), DONE];
    await t.controller.send({ threadId: thread.id, question: 'Q', quotes: [], model: opus });
    expect(t.controller.isBlank(thread.id)).toBe(false);
  });
});

describe('list', () => {
  it('returns threads of the note with a question, newest first, preferring memory', async () => {
    t.disk.set('old', stored('old', 'a.md', 10));
    t.disk.set('empty-disk', stored('empty-disk', 'a.md', 99, 0));
    t.disk.set('other', stored('other', 'b.md', 99));
    t.disk.set('renamed', stored('renamed', 'a.md', 20));
    t.controller.newThread('a.md');
    await t.controller.renameThread('a.md', 'renamed', 'Updated in memory');
    t.disk.get('renamed')!.title = 'Old on disk';

    const result = await t.controller.list('a.md');
    expect(result.failed).toBe(false);
    expect(result.threads.map((s) => ({ id: s.id, title: s.title }))).toEqual([
      { id: 'renamed', title: 'Updated in memory' },
      { id: 'old', title: 'old' },
    ]);
  });

  it('sets failed when the store rejects and still returns threads in memory', async () => {
    const thread = t.controller.newThread('a.md');
    t.claude.script = [text('Yes.'), DONE];
    await t.controller.send({ threadId: thread.id, question: 'In memory', quotes: [], model: opus });
    t.controller.newThread('a.md');
    t.store.list.mockRejectedValueOnce(new Error('disk error'));

    const result = await t.controller.list('a.md');
    expect(result.failed).toBe(true);
    expect(result.threads.map((s) => s.id)).toEqual([thread.id]);
  });

  it('excludes deleted threads even if still on disk', async () => {
    t.disk.set('gone', stored('gone', 'a.md', 50));
    await t.controller.removeThread('a.md', 'gone');
    t.disk.set('gone', stored('gone', 'a.md', 50));

    const result = await t.controller.list('a.md');
    expect(result).toEqual({ threads: [], failed: false });
  });
});

describe('withNews', () => {
  it('lists answering, answered, and failed threads across notes and omits quiet ones', async () => {
    const quiet = t.controller.newThread('a.md');
    const answered = t.controller.newThread('a.md');
    const failed = t.controller.newThread('b.md');
    const running = t.controller.newThread('c.md');

    t.claude.script = [text('Done'), DONE];
    await t.controller.send({ threadId: answered.id, question: 'Q1', quotes: [], model: opus });
    t.claude.script = [{ type: 'error', error: LIMIT }];
    await t.controller.send({ threadId: failed.id, question: 'Q2', quotes: [], model: opus });
    t.claude.script = null;
    const turn = t.controller.send({ threadId: running.id, question: 'Q3', quotes: [], model: opus });
    await settle();

    expect(t.controller.withNews()).toEqual([
      { id: answered.id, news: 'answered' },
      { id: failed.id, news: 'failed' },
      { id: running.id, news: 'answering' },
    ]);

    t.controller.seen(answered.id);
    t.controller.stop(running.id);
    await turn;

    expect(t.controller.withNews()).toEqual([{ id: failed.id, news: 'failed' }]);
    expect(t.controller.news(quiet.id)).toBeNull();
  });
});

describe('closeTab undo', () => {
  it('is a no-op for an unknown thread', () => {
    const undo = t.controller.closeTab('missing');
    undo();
    expect(t.events).toEqual([]);
  });

  it('restores an empty thread with its draft and original tab position without saving', () => {
    const first = t.controller.newThread('a.md');
    const second = t.controller.newThread('a.md');
    const third = t.controller.newThread('a.md');
    for (const thread of [first, second, third]) t.controller.openTab(thread.id);
    t.controller.setDraft(second.id, { text: 'kept draft' });
    t.events.length = 0;

    const undo = t.controller.closeTab(second.id);
    expect(t.controller.tabs('a.md').map((x) => x.id)).toEqual([first.id, third.id]);
    expect(t.controller.thread(second.id)).toBeNull();

    undo();
    expect(t.controller.tabs('a.md').map((x) => x.id)).toEqual([first.id, second.id, third.id]);
    expect(t.controller.draft(second.id).text).toBe('kept draft');
    expect(t.events.at(-1)).toEqual({ type: 'tabs' });
    expect(t.store.save).not.toHaveBeenCalled();

    const countAfterFirstUndo = t.events.length;
    undo();
    expect(t.events).toHaveLength(countAfterFirstUndo);
  });

  it('restores a thread with messages at its original tab position and saves it', async () => {
    const first = t.controller.newThread('a.md');
    const second = t.controller.newThread('a.md');
    t.claude.script = [text('Answer'), DONE];
    await t.controller.send({ threadId: first.id, question: 'Q1', quotes: [], model: opus });
    await t.controller.send({ threadId: second.id, question: 'Q2', quotes: [], model: opus });
    const originalTab = first.tab;
    t.saves.length = 0;

    const undo = t.controller.closeTab(first.id);
    expect(t.controller.tabs('a.md').map((x) => x.id)).toEqual([second.id]);
    expect(t.saves).toHaveLength(1);
    expect(t.saves[0]!.tab).toBeUndefined();

    undo();
    expect(t.controller.tabs('a.md').map((x) => x.id)).toEqual([first.id, second.id]);
    expect(first.tab).toBe(originalTab);
    expect(t.saves).toHaveLength(2);
    expect(t.saves[1]!.tab).toBe(originalTab);
  });

  it('does not overwrite a tab reopened before undo', async () => {
    const first = t.controller.newThread('a.md');
    const second = t.controller.newThread('a.md');
    t.claude.script = [text('Answer'), DONE];
    await t.controller.send({ threadId: first.id, question: 'Q1', quotes: [], model: opus });
    await t.controller.send({ threadId: second.id, question: 'Q2', quotes: [], model: opus });

    const undo = t.controller.closeTab(first.id);
    t.controller.openTab(first.id);
    const reopenedTab = first.tab;
    const savesBeforeUndo = t.saves.length;
    const eventsBeforeUndo = t.events.length;

    undo();
    expect(first.tab).toBe(reopenedTab);
    expect(t.controller.tabs('a.md').map((x) => x.id)).toEqual([second.id, first.id]);
    expect(t.saves).toHaveLength(savesBeforeUndo);
    expect(t.events).toHaveLength(eventsBeforeUndo);
  });

  it('restores an empty thread that had no tab without opening one', () => {
    const thread = t.controller.newThread('a.md');
    t.controller.setDraft(thread.id, { text: 'unopened' });
    t.events.length = 0;

    const undo = t.controller.closeTab(thread.id);
    expect(t.controller.thread(thread.id)).toBeNull();
    expect(t.events).toEqual([{ type: 'deleted', threadId: thread.id, docPath: 'a.md' }]);

    undo();
    expect(t.controller.thread(thread.id)).toBe(thread);
    expect(thread.tab).toBeUndefined();
    expect(t.controller.draft(thread.id).text).toBe('unopened');
    expect(t.events).toHaveLength(1);
  });

  it('does not bring back a thread that was deleted meanwhile', async () => {
    t.disk.set('one', stored('one', 'a.md', 5, 2, 1));
    await t.controller.open('a.md', 'one');
    const undo = t.controller.closeTab('one');
    await t.controller.removeThread('a.md', 'one');
    t.saves.length = 0;
    undo();
    expect(t.controller.thread('one')).toBeNull();
    expect(t.saves).toEqual([]);
  });

  it('brings a question that was not sent back to its note under the new name', () => {
    const thread = t.controller.newThread('old/a.md');
    t.controller.setDraft(thread.id, { text: 'half', quotes: [quote('old/a.md', 'x')] });
    const undo = t.controller.closeTab(thread.id);
    t.controller.renameDoc('old', 'new');
    undo();
    expect(t.controller.thread(thread.id)!.docPath).toBe('new/a.md');
    expect(t.controller.draft(thread.id).quotes[0]!.docPath).toBe('new/a.md');
  });
});

describe('a rename while the disk is read', () => {
  it('puts the tabs under the new name, and does not read them again', async () => {
    t.disk.set('one', stored('one', 'a.md', 5, 2, 1));
    const opening = t.controller.openLatest('a.md');
    t.controller.renameDoc('a.md', 'b.md');
    await opening;
    expect(t.controller.tabs('b.md').map(({ id }) => id)).toEqual(['one']);
    t.store.all.mockClear();
    await t.controller.openLatest('b.md');
    expect(t.store.all).not.toHaveBeenCalled();
  });

  it('saves a thread of another note that quotes the renamed one', async () => {
    const other = stored('other', 'c.md', 5);
    other.messages[0]!.quotes = [quote('a.md', 'x')];
    t.disk.set('other', other);
    await t.controller.open('c.md', 'other');
    t.controller.renameDoc('a.md', 'b.md');
    await settle();
    expect(t.saves.map(({ id, messages }) => [id, messages[0]!.quotes![0]!.docPath])).toEqual([['other', 'b.md']]);
  });
});

describe('removeThread', () => {
  it('announces that a thread is back if its file could not be changed', async () => {
    t.disk.set('one', stored('one', 'a.md', 5, 2, 1));
    await t.controller.open('a.md', 'one');
    t.store.remove.mockRejectedValueOnce(new Error('disk full'));
    t.events.length = 0;
    await expect(t.controller.removeThread('a.md', 'one')).rejects.toThrow('disk full');
    expect(t.events.map(({ type }) => type)).toEqual(['deleted', 'tabs']);
    expect(t.controller.tabs('a.md').map(({ id }) => id)).toEqual(['one']);
  });

  it('forgets a save that fails after the thread was deleted', async () => {
    t.disk.set('one', stored('one', 'a.md', 5, 2));
    await t.controller.open('a.md', 'one');
    let fail = (): void => {};
    t.store.save.mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error('late')); }));
    await t.controller.renameThread('a.md', 'one', 'Other name');
    await t.controller.removeThread('a.md', 'one');
    t.events.length = 0;
    fail();
    await settle();
    expect(t.events).toEqual([]);
    expect(t.controller.threadStatus('one').unsaved).toBe(false);
  });
});
