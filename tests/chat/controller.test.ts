import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatController } from '../../src/chat/controller';
import type * as C from '../../src/contracts';
import { hashText } from '../../src/core/ids';
import { newSubscription, parseSettings } from '../../src/core/settings';
import type { ThreadStore } from '../../src/store/threads';

// core/locate.ts belongs to another track; an exact search is enough here.
vi.mock('../../src/core/locate', () => ({
  locate: (text: string, _hint: unknown, doc: string) => {
    const from = doc.indexOf(text);
    if (from < 0) return null;
    const startLine = doc.slice(0, from).split('\n').length;
    return { from, to: from + text.length, range: { startLine, endLine: startLine + text.split('\n').length - 1 }, score: 1 };
  },
}));

const snapshot = (path: string, text: string, extra: Partial<C.DocSnapshot> = {}): C.DocSnapshot => ({
  path, title: path.replace(/\.md$/, ''), kind: 'markdown', text, hash: hashText(text), headings: [], ...extra,
});

/** A provider the test feeds by hand. It follows the stream contract: abort gives done/cancelled. */
class FakeProvider implements C.SubscriptionProvider {
  readonly streams = 'token' as const;
  readonly calls: { req: C.ChatRequest; ctx: C.ProviderContext }[] = [];
  script: (C.StreamEvent | Error)[] | null = null;                   // null: wait for push()
  private queue: (C.StreamEvent | Error)[] = [];
  private wake: () => void = () => {};

  constructor(readonly kind: C.ProviderKind) {}

  push(...events: (C.StreamEvent | Error)[]): void {
    this.queue.push(...events);
    this.wake();
  }

  async *send(req: C.ChatRequest, ctx: C.ProviderContext): AsyncIterable<C.StreamEvent> {
    this.calls.push({ req, ctx });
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
const quote = (docPath: string, body: string, line: number, docHash?: string): C.QuoteRef => ({
  id: `q${line}`, docPath, text: body, range: { startLine: line, endLine: line }, ...(docHash && { docHash }),
});

function setup(resolveSecret: (id: string) => string | null = () => null) {
  const claude: C.Subscription = {
    ...newSubscription('claude', 'Claude'), id: 'sub-claude',
    models: [{ id: 'opus', label: 'Opus', efforts: ['low', 'high'] }, { id: 'tiny', label: 'Tiny', contextTokens: 2000 }],
  };
  const codex: C.Subscription = { ...newSubscription('codex', 'Codex (2nd)'), id: 'sub-codex', models: [{ id: 'luna', label: 'GPT-6-Luna' }] };
  const settings: C.PluginSettings = { ...parseSettings({}), subscriptions: [claude, codex] };

  const disk = new Map<string, C.Thread>();
  const saves: C.Thread[] = [];
  const store = {
    list: vi.fn(async (docPath: string): Promise<C.ThreadSummary[]> => (await store.everywhere()).filter((t) => t.docPath === docPath)),
    everywhere: vi.fn(async (): Promise<C.ThreadSummary[]> => [...disk.values()]
      .map(({ messages, ...rest }) => ({ ...rest, messageCount: messages.length }))),
    all: vi.fn(async (docPath: string) => structuredClone([...disk.values()].filter((t) => t.docPath === docPath))),
    get: vi.fn(async (_docPath: string, id: string) => structuredClone(disk.get(id) ?? null)),
    save: vi.fn(async (thread: C.Thread) => {
      saves.push(thread);
      disk.set(thread.id, structuredClone(thread));
    }),
    remove: vi.fn(async (_docPath: string, id: string) => { disk.delete(id); }),
  };
  const skills = new Map<string, string>();

  const docs = {
    snap: snapshot('a.md', 'alpha\nbeta\ngamma'),
    current: () => docs.snap,
    refresh: vi.fn(async () => docs.snap),
    onChange: () => () => {},
  };
  const providers = { claude: new FakeProvider('claude'), codex: new FakeProvider('codex') };
  const recents: C.ModelRef[] = [];
  let clock = 1000;
  const controller = new ChatController({
    settings: () => settings, store: store as unknown as ThreadStore, docs,
    provider: (kind) => {
      if (kind === 'claude' || kind === 'codex') return providers[kind];
      throw new Error('no such provider');
    },
    resolveSecret, skill: async (ref) => skills.get(ref.id) ?? null, workRoot: '/work', recordRecent: (ref) => recents.push(ref), now: () => clock++,
  });
  const events: C.ControllerEvent[] = [];
  controller.subscribe((e) => events.push(e));
  return { controller, settings, store, disk, saves, skills, docs, ...providers, recents, events };
}

const opus: C.ModelRef = { subscriptionId: 'sub-claude', modelId: 'opus' };
const luna: C.ModelRef = { subscriptionId: 'sub-codex', modelId: 'luna' };

let t: ReturnType<typeof setup>;
let errorLog: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  t = setup();
  errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => errorLog.mockRestore());

/** Lets the turn reach the provider and handle what was pushed. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const ask = (thread: C.Thread, question: string, model = opus, quotes: C.QuoteRef[] = []) =>
  t.controller.send({ threadId: thread.id, question, quotes, model });
const answered = async (question = 'Why?', answer = 'Because.'): Promise<C.Thread> => {
  const thread = await t.controller.openLatest('a.md');
  t.claude.script = [text(answer), DONE];
  await ask(thread, question);
  t.claude.script = null;
  return thread;
};

describe('threads', () => {
  it('gives an unsaved empty thread for a note without one, and the same one again', async () => {
    const thread = await t.controller.openLatest('a.md');
    expect(thread).toMatchObject({ docPath: 'a.md', messages: [] });
    expect(await t.controller.openLatest('a.md')).toBe(thread);
    expect(t.controller.thread(thread.id)).toBe(thread);
    t.controller.newThread('a.md');
    await settle();
    expect(t.store.save).not.toHaveBeenCalled();
  });

  it('opens the most recent stored thread once', async () => {
    const stored = (id: string, updatedAt: number): C.Thread => ({
      id, docPath: 'a.md', title: id, createdAt: 1, updatedAt,
      messages: [{ id: 'u', role: 'user', text: 'q', createdAt: 1 }, { id: 'x', role: 'assistant', text: 'a', createdAt: 1, outcome: 'complete' }],
    });
    t.disk.set('old', stored('old', 5));
    t.disk.set('new', stored('new', 9));
    const [one, two] = await Promise.all([t.controller.openLatest('a.md'), t.controller.open('a.md', 'new')]);
    expect(one.id).toBe('new');
    expect(two).toBe(one);
    expect((await t.controller.open('a.md', 'old'))?.id).toBe('old');
    expect(await t.controller.open('a.md', 'missing')).toBeNull();
  });

  it('prefers a thread in memory that could not be saved', async () => {
    t.store.save.mockRejectedValue(new Error('read-only'));
    const thread = await answered();
    await settle();
    expect(t.controller.threadStatus(thread.id).unsaved).toBe(true);
    expect(await t.controller.openLatest('a.md')).toBe(thread);
    expect(thread.messages[1]).toMatchObject({ text: 'Because.', outcome: 'complete' });
  });

  it('still opens a note whose threads cannot be read', async () => {
    t.store.list.mockRejectedValue(new Error('broken'));
    expect((await t.controller.openLatest('a.md')).messages).toEqual([]);
  });

  it('marks an answer that was interrupted by a restart', async () => {
    const thread = await t.controller.openLatest('a.md');
    void ask(thread, 'Why?');
    await settle();
    const restarted = setup();
    restarted.disk.set(thread.id, structuredClone(t.saves[0]!));
    expect((await restarted.controller.openLatest('a.md')).messages[1]).toMatchObject({ outcome: 'cancelled', text: '' });
    t.controller.stop(thread.id);
  });
});

describe('send', () => {
  it('captures the note, the model, the quotes and the settings when it starts', async () => {
    const thread = await t.controller.openLatest('a.md');
    const quotes = [quote('a.md', 'beta', 2)];
    const model: C.ModelRef = { ...opus, effort: 'high' };
    let release: (s: C.DocSnapshot) => void = () => {};
    t.docs.refresh.mockReturnValueOnce(new Promise((resolve) => { release = resolve; }));

    const turn = ask(thread, 'Why?', model, quotes);
    quotes[0]!.text = 'changed';
    quotes.push(quote('a.md', 'late', 3));
    model.modelId = 'tiny';
    t.settings.customInstructions = 'LATE RULE';
    t.settings.subscriptions[0]!.label = 'Renamed';
    t.docs.snap = snapshot('b.md', 'other note');
    release(t.docs.snap);               // the user changed notes during the refresh
    await settle();
    t.claude.push(text('ok'), DONE);
    await turn;

    const { req, ctx } = t.claude.calls[0]!;
    expect(req).toMatchObject({ modelId: 'opus', effort: 'high' });
    expect(req.flatPrompt).toContain('2| beta');
    expect(req.flatPrompt).toContain('- L2: beta');
    expect(req.flatPrompt).not.toMatch(/changed|late|other note/);
    expect(req.system).not.toContain('LATE RULE');
    expect(ctx).toMatchObject({ workRoot: '/work', timeouts: { firstEventMs: 180_000, idleMs: 300_000 } });
    expect(ctx.subscription.label).toBe('Claude');
    expect(thread.messages[0]).toMatchObject({ role: 'user', text: 'Why?', quotes: [{ text: 'beta' }] });
    expect(thread.messages[1]).toMatchObject({ modelLabel: 'Opus · Claude', model: { modelId: 'opus', effort: 'high' } });
    expect(thread).toMatchObject({ title: 'Why?', lastModel: { modelId: 'opus' } });
    expect(t.recents).toEqual([{ ...opus, effort: 'high' }]);
  });

  it('uses unsaved editor text, not the snapshot from before the refresh', async () => {
    const thread = await t.controller.openLatest('a.md');
    t.docs.refresh.mockResolvedValueOnce(snapshot('a.md', 'just typed'));
    t.claude.script = [text('ok'), DONE];
    await ask(thread, 'Why?');
    expect(t.claude.calls[0]!.req.flatPrompt).toContain('1| just typed');
  });

  it('never sends another note as the note of the thread', async () => {
    const thread = t.controller.newThread('folder/z.md');
    t.claude.script = [text('ok [L1]'), DONE];
    await ask(thread, 'Why?');
    const { flatPrompt } = t.claude.calls[0]!.req;
    expect(flatPrompt).toContain('path="folder/z.md" title="z"');
    expect(flatPrompt).not.toContain('alpha');
    expect(thread.messages[1]!.citations).toBeUndefined();
  });

  it('reads the note of the thread if another window has the current one', async () => {
    const read = vi.fn(async (path: string) => (path === 'b.md' ? snapshot('b.md', 'delta\nepsilon') : null));
    Object.assign(t.docs, { read });
    const thread = await t.controller.openLatest('b.md');
    t.claude.script = [text('ok [L2]'), DONE];
    await ask(thread, 'Why?');                         // current() and refresh() give a.md
    const { flatPrompt } = t.claude.calls[0]!.req;
    expect(read).toHaveBeenCalledWith('b.md');
    expect(flatPrompt).toContain('path="b.md"');
    expect(flatPrompt).toContain('2| epsilon');
    expect(flatPrompt).not.toContain('alpha');
    expect(thread.messages[1]!.citations).toMatchObject([{ docPath: 'b.md', anchorText: 'epsilon' }]);
  });

  it('still answers if the note of the thread cannot be read', async () => {
    Object.assign(t.docs, { read: vi.fn().mockRejectedValue(new Error('disk')) });
    const thread = await t.controller.openLatest('b.md');
    t.claude.script = [text('ok'), DONE];
    await ask(thread, 'Why?');
    expect(t.claude.calls[0]!.req.flatPrompt).not.toContain('alpha');
    expect(thread.messages[1]).toMatchObject({ outcome: 'complete' });
  });

  it('drops an effort that the model does not list', async () => {
    const thread = await t.controller.openLatest('a.md');
    t.codex.script = [text('ok'), DONE];
    await ask(thread, 'Why?', { ...luna, effort: 'high' });
    expect(t.codex.calls[0]!.req.effort).toBeUndefined();
  });

  it('gives any provider the whole transcript when the model changes', async () => {
    const thread = await answered('First?', 'One.');
    t.codex.script = [text('Two.'), DONE];
    await ask(thread, 'Second?', luna);
    t.claude.script = [text('Three.'), DONE];
    await ask(thread, 'Third?');

    const { turns, flatPrompt } = t.claude.calls[1]!.req;
    expect(turns.map((turn) => turn.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(turns.slice(0, 4).map((turn) => turn.content)).toEqual(['First?', 'One.', 'Second?', 'Two.']);
    expect(flatPrompt).toContain('Assistant (GPT-6-Luna · Codex (2nd)):\nTwo.');
    expect(thread.lastModel).toEqual(opus);
  });

  it('leaves failed turns out of the transcript and marks stopped ones', async () => {
    const thread = await t.controller.openLatest('a.md');
    t.claude.script = [text('half'), { type: 'error', error: LIMIT }];
    await ask(thread, 'Failed?');
    t.claude.script = [text('partly'), { type: 'done', reason: 'cancelled' }];
    await ask(thread, 'Stopped?');
    t.claude.script = [{ type: 'done', reason: 'cancelled' }];
    await ask(thread, 'Nothing?');
    t.claude.script = [text('ok'), DONE];
    await ask(thread, 'Now?');
    const { turns } = t.claude.calls[3]!.req;
    expect(turns.slice(0, -1).map((turn) => turn.content)).toEqual(['Stopped?', 'partly\n\n[partial response]']);
  });

  it('keeps quoted lines in a note that does not fit and reports what was sent', async () => {
    const lines = Array.from({ length: 400 }, (_, n) => `line ${n + 1} ${'word '.repeat(12)}`);
    t.docs.snap = snapshot('a.md', lines.join('\n'));
    const thread = await t.controller.openLatest('a.md');
    t.claude.script = [text('ok'), DONE];
    await ask(thread, 'Why?', { ...opus, modelId: 'tiny' }, [quote('a.md', 'line 300', 300)]);
    const { req } = t.claude.calls[0]!;
    expect(req.flatPrompt).toContain('300| line 300');
    expect(req.flatPrompt).toContain('omitted');
    expect(req.estimatedTokens).toBeLessThan(1300);                  // 60% of the model's 2000
    const { partialRanges } = t.controller.threadStatus(thread.id);
    expect(partialRanges?.some((r) => r.startLine <= 300 && r.endLine >= 300)).toBe(true);
  });

  it('corrects the lines of a quote made before an edit', async () => {
    const before = hashText('beta');
    const thread = await t.controller.openLatest('a.md');
    t.claude.script = [text('ok'), DONE];
    await ask(thread, 'Why?', opus, [quote('a.md', 'gamma', 1, before)]);
    expect(t.claude.calls[0]!.req.flatPrompt).toContain('- L3: gamma');
    expect(thread.messages[0]!.quotes![0]!.range).toEqual({ startLine: 1, endLine: 1 });
  });

  it('stores the original text with citations, reasoning and usage', async () => {
    const thread = await t.controller.openLatest('a.md');
    const answer = 'See [L2] and [L9: "gamma"].';
    t.claude.script = [
      { type: 'reasoning', delta: 'hm' }, { type: 'reasoning', delta: 'm' }, text(answer.slice(0, 6)), text(answer.slice(6)),
      { type: 'usage', usage: { inputTokens: 5 } }, { type: 'usage', usage: { outputTokens: 7 } }, DONE,
    ];
    await ask(thread, 'Why?');
    const message = thread.messages[1]!;
    expect(message).toMatchObject({ text: answer, reasoning: 'hmm', outcome: 'complete', usage: { inputTokens: 5, outputTokens: 7 } });
    expect(message.citations).toMatchObject([
      { index: 0, status: 'exact', anchorText: 'beta', docPath: 'a.md', docHash: t.docs.snap.hash },
      { index: 1, status: 'relocated', range: { startLine: 3, endLine: 3 }, anchorText: 'gamma' },
    ]);
    expect(JSON.stringify(t.saves)).not.toContain('SIDEASKCITE');
  });

  it('saves at the start and the end, not per chunk', async () => {
    const thread = await t.controller.openLatest('a.md');
    const turn = ask(thread, 'Why?');
    await settle();
    expect(t.saves).toHaveLength(1);
    for (let n = 0; n < 50; n++) t.claude.push(text('x'));
    await settle();
    expect(t.saves).toHaveLength(1);
    expect(t.controller.active()[0]).toMatchObject({ phase: 'streaming', text: 'x'.repeat(50) });
    t.claude.push(DONE);
    await turn;
    expect(t.saves).toHaveLength(2);
    expect(t.saves[0]!.messages.map((m) => m.text)).toEqual(['Why?', '']);       // a copy, not the live thread
    expect(t.saves[1]!.messages[1]).toMatchObject({ text: 'x'.repeat(50), outcome: 'complete' });
  });

  it('reports progress in order and allows one turn per thread', async () => {
    const thread = await t.controller.openLatest('a.md');
    const other = t.controller.newThread('a.md');
    const turn = ask(thread, 'Why?');
    expect(t.controller.active()).toMatchObject([{ threadId: thread.id, docPath: 'a.md', phase: 'preparing' }]);
    await expect(ask(thread, 'Again?')).rejects.toThrow('still answering');
    await expect(t.controller.retry(thread.id, opus)).rejects.toThrow('still answering');
    const second = ask(other, 'Elsewhere?', luna);
    await settle();
    expect(t.controller.active()).toHaveLength(2);
    t.codex.push(text('b'), DONE);
    await second;
    t.claude.push({ type: 'status', kind: 'working', message: 'Thinking' });
    await settle();
    expect(t.controller.active()).toMatchObject([{ threadId: thread.id, status: 'Thinking' }]);
    t.claude.push(text('a'), DONE);
    await turn;
    const own = t.events.filter((e) => (e.type === 'turn' ? e.turn.threadId : 'threadId' in e && e.threadId) === thread.id);
    expect(own.map((e) => e.type)).toEqual(['thread', 'turn', 'turn', 'turn', 'turn', 'thread', 'turn-end']);
    expect(own.at(-1)).toMatchObject({ outcome: 'complete' });
    expect(t.controller.active()).toEqual([]);
    expect(thread.messages).toHaveLength(2);
  });

  it('survives a listener and a store that throw', async () => {
    t.controller.subscribe(() => { throw new Error('view'); });
    t.store.save.mockImplementation(() => { throw new Error('disk'); });
    const thread = await answered();
    expect(thread.messages[1]).toMatchObject({ text: 'Because.', outcome: 'complete' });
  });
});

describe('stop and errors', () => {
  it('keeps partial text after stop', async () => {
    const thread = await t.controller.openLatest('a.md');
    const turn = ask(thread, 'Why?');
    await settle();
    t.claude.push(text('Half [L1]'));
    await settle();
    t.controller.stop(thread.id);
    expect(t.controller.active()[0]!.status).toBe('Stopping…');
    await turn;
    expect(thread.messages[1]).toMatchObject({ text: 'Half [L1]', outcome: 'cancelled', citations: [{ status: 'exact' }] });
    expect(t.saves.at(-1)!.messages[1]!.outcome).toBe('cancelled');
    t.controller.stop(thread.id);       // nothing to stop
  });

  it('does not start the provider when stopped while preparing', async () => {
    const thread = await t.controller.openLatest('a.md');
    const turn = ask(thread, 'Why?');
    t.controller.stop(thread.id);
    await turn;
    expect(t.claude.calls).toHaveLength(0);
    expect(thread.messages[1]).toMatchObject({ text: '', outcome: 'cancelled' });
  });

  it('stores a provider error with the partial text and does not reject', async () => {
    const thread = await t.controller.openLatest('a.md');
    t.claude.script = [text('Half'), { type: 'error', error: LIMIT }];
    await expect(ask(thread, 'Why?')).resolves.toBeUndefined();
    expect(thread.messages[1]).toMatchObject({ text: 'Half', outcome: 'error', error: LIMIT });
    expect(t.events.at(-1)).toEqual({ type: 'turn-end', threadId: thread.id, outcome: 'error' });
  });

  it('stores a provider that throws, and hides keys in its message', async () => {
    const thread = await t.controller.openLatest('a.md');
    t.claude.script = [text('Half'), new Error('Bearer abcdefghijklmnop1234 refused')];
    await ask(thread, 'Why?');
    const message = thread.messages[1]!;
    expect(message).toMatchObject({ text: 'Half', outcome: 'error', error: { code: 'unknown' } });
    expect(message.error!.detail).toContain('refused');
    expect(message.error!.detail).not.toContain('abcdefghijklmnop1234');
  });

  it('reports a missing or disabled subscription', async () => {
    const thread = await t.controller.openLatest('a.md');
    await ask(thread, 'Why?', { subscriptionId: 'gone', modelId: 'm' });
    t.settings.subscriptions[1]!.enabled = false;
    await ask(thread, 'Why?', luna);
    for (const n of [1, 3]) expect(thread.messages[n]!.error).toMatchObject({ code: 'model-unavailable', fix: { action: 'pick-model' } });
    expect(t.codex.calls).toHaveLength(0);
  });

  it('turns an empty answer into an error with the last warning', async () => {
    const thread = await t.controller.openLatest('a.md');
    t.claude.script = [{ type: 'status', kind: 'warning', message: 'Tool stopped' }, { type: 'done', reason: 'truncated' }];
    await ask(thread, 'Why?');
    expect(thread.messages[1]).toMatchObject({ outcome: 'error', error: { code: 'bad-output', message: 'Tool stopped' } });
  });

  it('keeps truncated text as truncated', async () => {
    const thread = await t.controller.openLatest('a.md');
    t.claude.script = [text('Long'), { type: 'done', reason: 'truncated' }];
    await ask(thread, 'Why?');
    expect(thread.messages[1]).toMatchObject({ text: 'Long', outcome: 'truncated' });
  });
});

describe('retry', () => {
  it('replaces the last answer once the new one has text', async () => {
    const thread = await t.controller.openLatest('a.md');
    t.claude.script = [text('First.'), DONE];
    await ask(thread, 'Earlier?');
    t.claude.script = [text('Old.'), DONE];
    await ask(thread, 'Why?', opus, [quote('a.md', 'beta', 2)]);
    const [, , question, old] = thread.messages;
    t.docs.snap = snapshot('a.md', 'alpha\nbeta\nedited');

    const turn = t.controller.retry(thread.id, luna);
    await settle();
    t.codex.push({ type: 'reasoning', delta: 'hm' }, text(' \n'));
    await settle();
    expect(thread.messages[3]).toBe(old);
    expect(t.controller.active()[0]!.assistantMessageId).not.toBe(old!.id);
    t.codex.push(text('New'));
    await settle();
    expect(thread.messages).toHaveLength(4);
    expect(thread.messages[3]!.id).toBe(t.controller.active()[0]!.assistantMessageId);
    t.codex.push(text(' one.'), DONE);
    await turn;

    expect(thread.messages[2]).toBe(question);
    expect(thread.messages[3]).toMatchObject({ text: ' \nNew one.', outcome: 'complete', modelLabel: 'GPT-6-Luna · Codex (2nd)' });
    const { req } = t.codex.calls[0]!;
    expect(req.flatPrompt).toContain('3| edited');
    expect(req.flatPrompt).toContain('- L2: beta');
    expect(req.flatPrompt).not.toContain('Old.');
    expect(req.turns.slice(0, -1).map((turn_) => turn_.content)).toEqual(['Earlier?', 'First.']);
    expect(thread.lastModel).toEqual(luna);
  });

  it.each<[string, C.StreamEvent]>([
    ['fails', { type: 'error', error: LIMIT }], ['is stopped', { type: 'done', reason: 'cancelled' }], ['is empty', DONE],
  ])('restores the old answer when the new turn %s without text', async (_name, end) => {
    const thread = await answered();
    const before = structuredClone(thread.messages);
    t.codex.script = [{ type: 'reasoning', delta: 'hm' }, end];
    await t.controller.retry(thread.id, luna);
    expect(thread.messages).toEqual(before);
    expect(t.saves.at(-1)!.messages).toEqual(before);
  });

  it('reports why a retry failed when the old answer is kept', async () => {
    const thread = await answered();
    t.codex.script = [{ type: 'error', error: LIMIT }];
    await t.controller.retry(thread.id, luna);
    const turns = t.events.filter((e) => e.type === 'turn');
    expect(turns.at(-1)!.turn.status).toBe('Limit reached');
    expect(t.events.at(-1)).toMatchObject({ type: 'turn-end', outcome: 'error' });
  });

  it('keeps new partial text when the retry fails after some text', async () => {
    const thread = await answered();
    t.codex.script = [text('Part'), { type: 'error', error: LIMIT }];
    await t.controller.retry(thread.id, luna);
    expect(thread.messages[1]).toMatchObject({ text: 'Part', outcome: 'error' });
  });

  it('shows the newer error when the old answer was only an error, unless stopped', async () => {
    const thread = await t.controller.openLatest('a.md');
    t.claude.script = [{ type: 'error', error: LIMIT }];
    await ask(thread, 'Why?');
    const failed = thread.messages[1];
    t.codex.script = [{ type: 'done', reason: 'cancelled' }];
    await t.controller.retry(thread.id, luna);
    expect(thread.messages[1]).toBe(failed);
    t.codex.script = [{ type: 'error', error: { code: 'not-logged-in', message: 'Sign in' } }];
    await t.controller.retry(thread.id, luna);
    expect(thread.messages[1]).toMatchObject({ modelLabel: 'GPT-6-Luna · Codex (2nd)', error: { code: 'not-logged-in' } });
  });

  it('rejects when there is no answer', async () => {
    const thread = await t.controller.openLatest('a.md');
    await expect(t.controller.retry(thread.id, opus)).rejects.toThrow('no answer');
  });
});

describe('drafts', () => {
  it('keeps text and quotes per thread, without sharing objects', () => {
    const { id } = t.controller.newThread('a.md');
    const other = t.controller.newThread('a.md');
    const mine: C.Draft = { text: 'half a question', quotes: [quote('a.md', 'beta', 2)], excerpts: [], skills: [], attachments: [] };
    t.controller.setDraft(id, mine);
    mine.quotes[0]!.text = 'changed';
    mine.quotes.push(quote('a.md', 'more', 3));
    t.controller.draft(id).quotes.pop();
    t.controller.draft(id).quotes[0]!.range!.startLine = 99;
    expect(t.controller.draft(id)).toEqual({ text: 'half a question', quotes: [quote('a.md', 'beta', 2)], excerpts: [], skills: [], attachments: [] });
    expect(t.controller.draft(other.id)).toEqual({ text: '', quotes: [], excerpts: [], skills: [], attachments: [] });
    expect(t.events).toEqual([{ type: 'draft', threadId: id }]);
    expect(t.store.save).not.toHaveBeenCalled();
  });

  it('changes only the parts it is given', () => {
    const skill = { id: 'built-in/quiz-me', name: 'Quiz me' };
    t.controller.setDraft('t1', { text: 'why', skills: [skill] });
    t.controller.setDraft('t1', { quotes: [quote('a.md', 'beta', 2)] });
    t.controller.setDraft('t1', { text: '' });
    expect(t.controller.draft('t1')).toEqual({ text: '', quotes: [quote('a.md', 'beta', 2)], excerpts: [], skills: [skill], attachments: [] });
  });

  it('starts with the skills of the last question, until the user takes them out', async () => {
    const skill = { id: 'built-in/quiz-me', name: 'Quiz me' };
    const thread = await answered();
    thread.messages[0]!.skills = [skill];
    expect(t.controller.draft(thread.id).skills).toEqual([skill]);
    t.controller.setDraft(thread.id, { skills: [] });
    t.controller.setDraft(thread.id, { text: 'next' });
    expect(t.controller.draft(thread.id).skills).toEqual([]);
  });
});

describe('tabs', () => {
  const ids = (docPath = 'a.md') => t.controller.tabs(docPath).map(({ id }) => id);

  it('opens any number of them, in order, each with its own draft', () => {
    const threads = Array.from({ length: 40 }, () => t.controller.newThread('a.md'));
    const elsewhere = t.controller.newThread('b.md');
    for (const { id } of [...threads, elsewhere, threads[0]!]) t.controller.openTab(id);
    threads.forEach(({ id }, n) => t.controller.setDraft(id, { text: `question ${n}` }));
    expect(ids()).toEqual(threads.map(({ id }) => id));
    expect(ids('b.md')).toEqual([elsewhere.id]);
    expect(threads.map(({ id }) => t.controller.draft(id).text)).toEqual(threads.map((_, n) => `question ${n}`));
    expect(t.store.save).not.toHaveBeenCalled();                     // nothing was asked yet
  });

  it('answers in all of them at once, each in its own thread and on the disk', async () => {
    const threads = [1, 2, 3].map(() => t.controller.newThread('a.md'));
    for (const { id } of threads) t.controller.openTab(id);
    const turns = [ask(threads[0]!, 'one'), ask(threads[1]!, 'two', luna)];
    await settle();
    expect(t.controller.active().map(({ threadId }) => threadId)).toEqual([threads[0]!.id, threads[1]!.id]);
    t.codex.push(text('second'), DONE);
    await turns[1];
    t.claude.push(text('first'), DONE);
    await turns[0];
    expect(threads.map(({ messages }) => messages.map((m) => m.text))).toEqual([['one', 'first'], ['two', 'second'], []]);
    expect(t.disk.get(threads[1]!.id)!.messages[1]!.text).toBe('second');
  });

  it('counts a thread as a tab once something was asked in it, but not because a note was opened', async () => {
    const thread = await t.controller.openLatest('a.md');
    expect(ids()).toEqual([]);
    t.claude.script = [text('Because.'), DONE];
    await ask(thread, 'Why?');
    expect(ids()).toEqual([thread.id]);
    expect(t.disk.get(thread.id)!.tab).toBe(thread.tab);
  });

  it('keeps the thread and a running answer when a tab is closed', async () => {
    const thread = await t.controller.openLatest('a.md');
    const turn = ask(thread, 'Why?');
    await settle();
    t.controller.closeTab(thread.id);
    expect(ids()).toEqual([]);
    expect(t.events.at(-1)).toEqual({ type: 'tabs' });
    t.claude.push(text('Because.'), DONE);
    await turn;
    expect(t.disk.get(thread.id)!.messages[1]!.text).toBe('Because.');
    expect(t.disk.get(thread.id)!.tab).toBeUndefined();
    t.controller.openTab(thread.id);
    expect(ids()).toEqual([thread.id]);
  });

  it('forgets a closed tab that was never asked anything, until that is undone', async () => {
    const [first, second] = [t.controller.newThread('a.md'), t.controller.newThread('a.md')];
    for (const { id } of [first, second]) t.controller.openTab(id);
    t.controller.setDraft(first.id, { text: 'half a question' });
    const undo = t.controller.closeTab(first.id);
    expect(t.events.at(-1)).toEqual({ type: 'deleted', threadId: first.id, docPath: 'a.md' });
    expect(t.controller.thread(first.id)).toBeNull();
    expect(t.controller.draft(first.id).text).toBe('');
    t.controller.closeTab(second.id);
    expect(await t.controller.openLatest('a.md')).not.toBe(first);   // its text would come back with it

    undo();
    expect(ids()).toEqual([first.id]);
    expect(t.controller.draft(first.id).text).toBe('half a question');
    expect(t.store.save).not.toHaveBeenCalled();
  });

  it('brings the open tabs back after a restart, and shows the one that was used last', async () => {
    const stored = (id: string, updatedAt: number, tab?: number): C.Thread => ({
      id, docPath: 'a.md', title: id, createdAt: 1, updatedAt, ...(tab && { tab }), messages: [{ id: `${id}-1`, role: 'user', text: 'Q', createdAt: 1 }],
    });
    for (const thread of [stored('closed', 90), stored('third', 20, 7), stored('first', 30, 3), stored('second', 10, 5)]) t.disk.set(thread.id, thread);
    expect((await t.controller.openLatest('a.md')).id).toBe('first');
    expect(ids()).toEqual(['first', 'second', 'third']);
    expect((await t.controller.openLatest('a.md', 'closed')).id).toBe('closed');
    expect((await t.controller.openLatest('a.md', 'gone')).id).toBe('first');

    const added = t.controller.newThread('a.md');
    t.controller.openTab(added.id);
    expect(ids()).toEqual(['first', 'second', 'third', added.id]);
    expect(t.store.all).toHaveBeenCalledTimes(1);                    // the disk is asked once
  });

  it('asks the disk again if the tabs could not be read', async () => {
    t.store.list.mockRejectedValueOnce(new Error('busy'));
    await t.controller.openLatest('a.md');
    t.disk.set('t', { id: 't', docPath: 'a.md', title: 'T', createdAt: 1, updatedAt: 1, tab: 1, messages: [] });
    await t.controller.openLatest('a.md');
    expect(ids()).toEqual(['t']);
  });

  it('keeps a tab open under the new name of its note', async () => {
    const thread = await answered();
    t.controller.renameDoc('a.md', 'b.md');
    expect(ids()).toEqual([]);
    expect(ids('b.md')).toEqual([thread.id]);
    expect(await t.controller.openLatest('b.md')).toBe(thread);
  });
});

describe('news', () => {
  it('tells that a thread is answering, then that it has an answer, until somebody sees it', async () => {
    const thread = await t.controller.openLatest('a.md');
    expect(t.controller.news(thread.id)).toBeNull();
    const turn = ask(thread, 'Why?');
    await settle();
    expect(t.controller.news(thread.id)).toBe('answering');
    t.claude.push(text('Because.'), DONE);
    await turn;
    expect(t.controller.news(thread.id)).toBe('answered');
    expect(t.controller.seen(thread.id)).toBeNull();
    expect(t.events.at(-1)).toEqual({ type: 'tabs' });
    expect(t.controller.news(thread.id)).toBeNull();
  });

  it('is silent about an answer that the user stopped', async () => {
    const thread = await t.controller.openLatest('a.md');
    const turn = ask(thread, 'Why?');
    await settle();
    t.controller.stop(thread.id);
    await turn;
    expect(t.controller.news(thread.id)).toBeNull();
  });

  it('gives the reason only if the thread does not tell it', async () => {
    const thread = await t.controller.openLatest('a.md');
    t.claude.script = [{ type: 'error', error: LIMIT }];
    await ask(thread, 'Why?');
    expect(t.controller.news(thread.id)).toBe('failed');
    expect(t.controller.seen(thread.id)).toBeNull();                 // the answer has an error card

    t.claude.script = [text('Because.'), DONE];
    await t.controller.retry(thread.id, opus);
    t.claude.script = [{ type: 'error', error: LIMIT }];
    await t.controller.retry(thread.id, opus);
    expect(thread.messages[1]!.text).toBe('Because.');
    expect(t.controller.news(thread.id)).toBe('failed');
    expect(t.controller.seen(thread.id)).toBe('Limit reached');
  });

  it('puts an edited question without an answer back into the composer of its thread', async () => {
    const thread = await answered();
    const other = t.controller.newThread('a.md');
    t.claude.script = [{ type: 'error', error: LIMIT }];
    await t.controller.retry(thread.id, opus, 'Why not?');
    expect(thread.messages[0]!.text).toBe('Why?');
    expect(t.controller.draft(thread.id).text).toBe('Why not?');
    expect(t.controller.draft(other.id).text).toBe('');

    t.controller.setDraft(thread.id, { text: 'typed meanwhile' });
    await t.controller.retry(thread.id, opus, 'How?');
    expect(t.controller.draft(thread.id).text).toBe('typed meanwhile');
    t.claude.script = [text('So.'), DONE];
    t.controller.setDraft(thread.id, { text: '' });
    await t.controller.retry(thread.id, opus, 'How?');
    expect(thread.messages.map((m) => m.text)).toEqual(['How?', 'So.']);
    expect(t.controller.draft(thread.id).text).toBe('');
  });
});

describe('elsewhere', () => {
  const stored = (id: string, docPath: string, updatedAt: number, tab?: number): C.Thread => ({
    id, docPath, title: id, createdAt: 1, updatedAt, ...(tab && { tab }), messages: [{ id: `${id}-1`, role: 'user', text: 'Q', createdAt: 1 }],
  });
  const overview = async (docPath: string) => (await t.controller.elsewhere(docPath)).map((group) => [group.docPath, group.threads.map(({ id }) => id)]);

  it('groups the open tabs of the other notes, the note used last first', async () => {
    for (const thread of [
      stored('b2', 'b.md', 5, 2), stored('b1', 'b.md', 90, 1), stored('b-closed', 'b.md', 99), stored('c1', 'c.md', 95, 1), stored('a1', 'a.md', 98, 1),
    ]) t.disk.set(thread.id, thread);
    expect(await overview('a.md')).toEqual([['c.md', ['c1']], ['b.md', ['b1', 'b2']]]);
  });

  it('knows what is not on the disk yet: closed tabs, news, and questions that are only typed', async () => {
    t.disk.set('b1', stored('b1', 'b.md', 5, 1));
    await t.controller.openLatest('b.md');
    t.controller.closeTab('b1');
    t.disk.get('b1')!.tab = 1;                                       // the write failed
    expect(await overview('a.md')).toEqual([]);

    const typed = t.controller.newThread('b.md');
    t.controller.openTab(typed.id);
    expect(await overview('a.md')).toEqual([]);
    t.controller.setDraft(typed.id, { text: 'half a question' });
    expect(await overview('a.md')).toEqual([['b.md', [typed.id]]]);

    t.claude.script = [text('Because.'), DONE];
    await ask((await t.controller.open('b.md', 'b1'))!, 'Why?');
    t.controller.closeTab('b1');
    expect(await overview('a.md')).toEqual([['b.md', [typed.id, 'b1']]]);
    t.controller.seen('b1');
    expect(await overview('a.md')).toEqual([['b.md', [typed.id]]]);
  });

  it('still knows the threads in memory if the disk cannot be read, and leaves out deleted ones', async () => {
    const thread = await answered();
    t.store.everywhere.mockRejectedValueOnce(new Error('busy'));
    expect(await overview('b.md')).toEqual([['a.md', [thread.id]]]);
    await t.controller.removeThread('a.md', thread.id);
    t.disk.set(thread.id, stored(thread.id, 'a.md', 1, 1));
    expect(await overview('b.md')).toEqual([]);
  });
});

describe('skills', () => {
  const quiz: C.SkillRef = { id: 'built-in/quiz-me', name: 'Quiz me' };
  const deep: C.SkillRef = { id: 'local/deep-teacher', name: 'deep-teacher' };
  const askWith = (thread: C.Thread, skills: C.SkillRef[], extra: { excerpts?: C.ExcerptRef[]; model?: C.ModelRef } = {}) =>
    t.controller.send({ threadId: thread.id, question: 'Go on', quotes: [], skills, model: opus, ...extra });

  it('sends the instructions with the question and stores only the names', async () => {
    t.skills.set(quiz.id, 'Ask one question.');
    t.claude.script = [text('What is a ROC?'), DONE];
    const thread = await t.controller.openLatest('a.md');
    await askWith(thread, [quiz]);
    const { req } = t.claude.calls[0]!;
    expect(req.flatPrompt.startsWith('<skills>\n<skill name="Quiz me">\nAsk one question.\n</skill>\n</skills>')).toBe(true);
    expect(req.turns.at(-1)!.content).toContain('Ask one question.');
    expect(req.system).toContain('<skills>');
    expect(thread.messages[0]!.skills).toEqual([quiz]);
    expect(JSON.stringify(t.saves.at(-1))).not.toContain('Ask one question.');
  });

  it('uses them again for a retry, but not for the next question', async () => {
    t.skills.set(quiz.id, 'Ask one question.');
    t.claude.script = [text('Q1'), DONE];
    const thread = await t.controller.openLatest('a.md');
    await askWith(thread, [quiz], { excerpts: [{ id: 'e', messageId: 'm', text: 'a passage' }] });
    await t.controller.retry(thread.id, opus);
    expect(t.claude.calls[1]!.req.flatPrompt).toContain('Ask one question.');
    expect(t.claude.calls[1]!.req.flatPrompt).toContain('<excerpts>\n- a passage\n</excerpts>');
    await ask(thread, 'Next');
    const last = t.claude.calls[2]!.req;
    expect(last.flatPrompt).not.toContain('Ask one question.');
    expect(last.flatPrompt).toContain('Skills used: Quiz me');
    expect(last.system).not.toContain('<skills>');
  });

  it('asks nobody when a skill is gone, and goes on without it when told to', async () => {
    t.skills.set(deep.id, 'Teach.');
    const thread = await t.controller.openLatest('a.md');
    t.controller.setDraft(thread.id, { text: 'typing', skills: [quiz, deep] });
    await askWith(thread, [quiz, deep]);
    expect(t.claude.calls).toHaveLength(0);
    expect(thread.messages[1]).toMatchObject({ outcome: 'error', error: { code: 'skill-missing', fix: { action: 'retry' } } });
    expect(thread.messages[1]!.error!.message).toContain('“Quiz me”');
    expect(t.controller.draft(thread.id)).toMatchObject({ text: 'typing', skills: [deep] });

    t.claude.script = [text('Fine'), DONE];
    await t.controller.retry(thread.id, opus);
    expect(t.claude.calls[0]!.req.flatPrompt).toContain('Teach.');
    expect(thread.messages.map((m) => m.text)).toEqual(['Go on', 'Fine']);
    expect(thread.messages[0]!.skills).toEqual([deep]);
  });

  it('treats a skill that cannot be read as gone', async () => {
    const thread = await t.controller.openLatest('a.md');
    t.skills.get = () => { throw new Error('EACCES'); };
    await askWith(thread, [quiz]);
    expect(thread.messages[1]!.error!.code).toBe('skill-missing');
  });

  it('does not push the note out of the context', async () => {
    const lines = Array.from({ length: 400 }, (_, n) => `line ${n} of the note`).join('\n');
    t.docs.snap = snapshot('a.md', lines);
    t.settings.contextTokenBudget = 4000;
    t.claude.script = [text('ok'), DONE];
    const thread = await t.controller.openLatest('a.md');
    await ask(thread, 'Go on');
    t.skills.set(deep.id, 'Teach well. '.repeat(1200));               // more tokens than the setting allows
    t.controller.newThread('a.md');
    const other = t.controller.newThread('a.md');
    await askWith(other, [deep]);
    const sent = (n: number): number => (t.claude.calls[n]!.req.flatPrompt.match(/of the note/g) ?? []).length;
    expect(sent(1)).toBeGreaterThanOrEqual(sent(0) - 1);
    expect(sent(0)).toBeGreaterThan(100);
  });

  it('says so when a model is too small for a skill', async () => {
    t.skills.set(deep.id, 'Teach well. '.repeat(1200));
    const thread = await t.controller.openLatest('a.md');
    await askWith(thread, [deep], { model: { subscriptionId: 'sub-claude', modelId: 'tiny' } });
    expect(t.claude.calls).toHaveLength(0);
    expect(thread.messages[1]!.error).toMatchObject({ code: 'context-too-long', fix: { action: 'pick-model' } });
  });
});

describe('an edited question', () => {
  it('replaces the question together with the answer, and the title with it', async () => {
    const thread = await answered('Why?', 'Because.');
    t.controller.setAnnotations(thread.id, thread.messages[1]!.id, []);
    const old = [...thread.messages];
    const turn = t.controller.retry(thread.id, opus, 'Why exactly?');
    await settle();
    expect(thread.messages).toEqual(old);                            // nothing is lost before there is an answer
    expect(t.controller.active()[0]!.edited).toBe('Why exactly?');
    t.claude.push(text('Because of this.'), DONE);
    await turn;
    expect(thread.messages.map((m) => m.text)).toEqual(['Why exactly?', 'Because of this.']);
    expect(thread.title).toBe('Why exactly?');
    expect(t.claude.calls[1]!.req.flatPrompt).toContain('Why exactly?');
    expect(t.claude.calls[1]!.req.flatPrompt).not.toContain('Because.');
  });

  it('keeps the old question and answer when there is no new answer', async () => {
    const thread = await answered('Why?', 'Because.');
    const old = [...thread.messages];
    t.claude.script = [{ type: 'error', error: LIMIT }];
    await t.controller.retry(thread.id, opus, 'Why exactly?');
    expect(thread.messages).toEqual(old);
    expect(thread.title).toBe('Why?');
  });

  it('keeps the name the user gave the thread', async () => {
    const thread = await answered('Why?', 'Because.');
    await t.controller.renameThread('a.md', thread.id, '  My   thread ');
    expect(thread.title).toBe('My thread');
    t.claude.script = [text('New'), DONE];
    await t.controller.retry(thread.id, opus, 'Why exactly?');
    expect(thread.title).toBe('My thread');
  });
});

describe('notes on answers', () => {
  const mark: C.Annotation = { id: 'n1', createdAt: 5, text: 'Because', prefix: '', suffix: '.', start: 0, note: 'ask the professor' };

  it('saves them without moving the thread up, and never sends them', async () => {
    const thread = await answered();
    const { updatedAt } = thread;
    const answer = thread.messages[1]!;
    t.controller.setAnnotations(thread.id, answer.id, [mark]);
    expect(t.saves.at(-1)!.messages[1]!.annotations).toEqual([mark]);
    expect(thread.updatedAt).toBe(updatedAt);
    expect(t.events.at(-1)).toEqual({ type: 'thread', threadId: thread.id });
    t.claude.script = [text('Next'), DONE];
    await ask(thread, 'And?');
    expect(JSON.stringify(t.claude.calls.at(-1)!.req)).not.toContain('ask the professor');
    t.controller.setAnnotations(thread.id, answer.id, []);
    expect(answer).not.toHaveProperty('annotations');
  });

  it('belongs to answers only', async () => {
    const thread = await answered();
    t.controller.setAnnotations(thread.id, thread.messages[0]!.id, [mark]);
    t.controller.setAnnotations('nope', 'nope', [mark]);
    expect(thread.messages[0]).not.toHaveProperty('annotations');
  });
});

describe('replaceInAnswer', () => {
  it('changes the answer everywhere, keeps `$` as it is, and is saved', async () => {
    const thread = await answered('Why?', 'Look: [box] here.');
    const answer = thread.messages[1]!;
    expect(t.controller.replaceInAnswer(thread.id, answer.id, '[box]', "$& $' x")).toBe(true);
    expect(answer.text).toBe("Look: $& $' x here.");
    expect(t.saves.at(-1)!.messages[1]!.text).toBe(answer.text);
    expect(t.events.at(-1)).toEqual({ type: 'thread', threadId: thread.id });
  });

  it('does nothing if that part is gone, or is in a question', async () => {
    const thread = await answered('Why?', 'Because.');
    expect(t.controller.replaceInAnswer(thread.id, thread.messages[1]!.id, '[box]', 'x')).toBe(false);
    expect(t.controller.replaceInAnswer(thread.id, thread.messages[0]!.id, 'Why', 'x')).toBe(false);
  });
});

describe('renameThread and removeThread', () => {
  it('renames a thread that is only on disk, without changing its date', async () => {
    t.disk.set('old', { id: 'old', docPath: 'a.md', title: 'Why?', createdAt: 1, updatedAt: 2, messages: [{ id: 'm', role: 'user', text: 'Why?', createdAt: 1 }] });
    expect(await t.controller.renameThread('a.md', 'old', 'ROC')).toBe(true);
    expect(t.disk.get('old')).toMatchObject({ title: 'ROC', updatedAt: 2 });
    expect(await t.controller.renameThread('a.md', 'old', '   ')).toBe(true);
    expect(t.disk.get('old')!.title).toBe('ROC');
    expect(await t.controller.renameThread('a.md', 'nope', 'x')).toBe(false);
  });

  it('does not bring a deleted thread back while its file is written', async () => {
    const thread = await answered();
    let write = (): void => {};
    t.store.remove.mockImplementationOnce(async (_doc, id) => {
      await new Promise<void>((resolve) => { write = resolve; });
      t.disk.delete(id);
    });
    const removed = t.controller.removeThread('a.md', thread.id);
    expect(t.events.at(-1)).toEqual({ type: 'deleted', threadId: thread.id, docPath: 'a.md' });
    const next = await t.controller.openLatest('a.md');
    expect(next.id).not.toBe(thread.id);
    expect(await t.controller.open('a.md', thread.id)).toBeNull();
    write();
    await removed;
    expect(t.disk.has(thread.id)).toBe(false);
  });

  it('keeps the thread if the file cannot be changed', async () => {
    const thread = await answered();
    t.store.remove.mockRejectedValueOnce(new Error('disk full'));
    await expect(t.controller.removeThread('a.md', thread.id)).rejects.toThrow('disk full');
    expect(await t.controller.openLatest('a.md')).toBe(thread);
  });

  it('refuses while the thread is answering', async () => {
    const thread = await t.controller.openLatest('a.md');
    const turn = ask(thread, 'Why?');
    await settle();
    await expect(t.controller.removeThread('a.md', thread.id)).rejects.toThrow('still answering');
    t.claude.push(text('x'), DONE);
    await turn;
    expect(thread.messages).toHaveLength(2);
  });
});

describe('renameDoc', () => {
  it('moves threads, drafts and references of one file', async () => {
    const thread = await t.controller.openLatest('a.md');
    t.claude.script = [text('[L2]'), DONE];
    await ask(thread, 'Why?', opus, [quote('a.md', 'beta', 2)]);
    t.controller.setDraft(thread.id, { text: 'draft', quotes: [quote('a.md', 'x', 1), quote('ab.md', 'y', 1)] });
    const sibling = t.controller.newThread('a.md.md');

    t.controller.renameDoc('a.md', 'b.md');
    expect(thread.docPath).toBe('b.md');
    expect(thread.messages[0]!.quotes![0]!.docPath).toBe('b.md');
    expect(thread.messages[1]!.citations![0]!.docPath).toBe('b.md');
    expect(sibling.docPath).toBe('a.md.md');
    expect(t.controller.draft(thread.id)).toMatchObject({ text: 'draft', quotes: [{ docPath: 'b.md' }, { docPath: 'ab.md' }] });
    expect(await t.controller.openLatest('b.md')).toBe(thread);
  });

  it('moves everything below a folder, but not a folder with a longer name', () => {
    const inside = t.controller.newThread('notes/math/a.md');
    const outside = t.controller.newThread('notes2/a.md');
    t.controller.setDraft(outside.id, { quotes: [quote('notes/math/a.md', 'x', 1), quote('notes2/a.md', 'y', 1)] });
    t.controller.renameDoc('notes', 'archive/notes');
    expect(inside.docPath).toBe('archive/notes/math/a.md');
    expect(outside.docPath).toBe('notes2/a.md');
    expect(t.controller.draft(outside.id).quotes.map(({ docPath }) => docPath)).toEqual(['archive/notes/math/a.md', 'notes2/a.md']);
  });

  it('follows a rename during a turn', async () => {
    const thread = await t.controller.openLatest('a.md');
    const turn = ask(thread, 'Why?');
    await settle();
    t.controller.renameDoc('a.md', 'b.md');
    expect(t.controller.active()[0]!.docPath).toBe('b.md');
    t.claude.push(text('[L1]'), DONE);
    await turn;
    expect(thread.messages[1]!.citations![0]!.docPath).toBe('b.md');
    expect(t.saves.at(-1)!.docPath).toBe('b.md');
  });
});

describe('subscribe and dispose', () => {
  it('stops calling a listener that unsubscribed', () => {
    const cb = vi.fn();
    const off = t.controller.subscribe(cb);
    off();
    t.controller.setDraft('t1', { text: 'x', quotes: [] });
    expect(cb).not.toHaveBeenCalled();
  });

  it('waits for running turns and keeps their text', async () => {
    const thread = await t.controller.openLatest('a.md');
    void ask(thread, 'Why?');
    await settle();
    t.claude.push(text('Half'));
    await settle();
    await t.controller.dispose(false);
    expect(t.claude.calls[0]!.ctx.signal.aborted).toBe(true);
    expect(t.controller.active()).toEqual([]);
    expect(t.saves.at(-1)!.messages[1]).toMatchObject({ text: 'Half', outcome: 'cancelled' });
    await expect(ask(thread, 'More?')).rejects.toThrow('closing');
  });

  it('hands partial text to the store at once when immediate', async () => {
    const thread = await t.controller.openLatest('a.md');
    const turn = ask(thread, 'Why?');
    await settle();
    t.claude.push(text('Half'));
    await settle();
    void t.controller.dispose(true);
    expect(t.saves).toHaveLength(2);
    expect(t.saves[1]!.messages[1]).toMatchObject({ text: 'Half', outcome: 'cancelled' });
    await turn;
    expect(t.saves).toHaveLength(2);
  });

  it('redacts subscription secrets in unexpected thrown error details', async () => {
    const local = setup((id) => (id === 'side-ask-secret0000000001' ? 'my-custom-opaque-secret' : null));
    local.settings.subscriptions[0]!.env = [{ name: 'CUSTOM_TOKEN', secretId: 'side-ask-secret0000000001' }];
    local.claude.script = [new Error('boom: my-custom-opaque-secret leaked')];
    const thread = await local.controller.openLatest('a.md');
    await local.controller.send({ threadId: thread.id, question: 'Hi', quotes: [], model: opus });
    const detail = thread.messages[1]?.error?.detail ?? '';
    expect(detail).not.toContain('my-custom-opaque-secret');
    expect(detail).toContain('[REDACTED]');
  });
});
