import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Bridge } from '../../src/artifacts/bridge';
import { connection } from '../../src/artifacts/connect';
import { ArtifactService, isWithin } from '../../src/artifacts/service';
import type { ArtifactInfo, ServiceDeps } from '../../src/artifacts/service';

const MODEL = { subscriptionId: 's', modelId: 'm' };
const DECK = (code: string): string => `@@${code} outline\n- a: A\n@@${code} slide a\n<section id="a"><h2>A</h2></section>\n@@${code} say\nMade with $\\Omega_c$.\n@@${code} done\n`;

/** The program in memory: it holds artifacts, and remembers what it was asked. */
function setup({ model = MODEL as typeof MODEL | null, files = {} as Record<string, string>, answer = DECK, gather = undefined as ServiceDeps['gather'], state = path.join(mkdtempSync(path.join(tmpdir(), 'sa-')), 'deep', 'state.json') } = {}) {
  const artifacts = new Map<string, { title: string; type: string; owner: string; files: Record<string, string>; updatedAt: string }>();
  const calls: [string, any][] = [];
  const shown: [ArtifactInfo, boolean][] = [];
  let options!: ConstructorParameters<typeof Bridge>[0];
  let made = 0;
  const failing: Record<string, unknown> = {};               // a method or an action, and what it throws
  const comments: { id: string; messages: { from: string; text: string }[] }[] = [];
  const run = (args: any, session?: string): unknown => {
    const id = args.url?.split('/').pop();
    const one = artifacts.get(id);
    switch (args.action) {
      case 'list': return { artifacts: [...artifacts].map(([key, a]) => ({ url: `open-artifacts://artifact/${key}`, ...a })) };
      case 'adopt': one!.owner = `obsidian:${session}`; return {};
      case 'publish': {
        if (args.type_url) {
          const key = `new${++made}`;
          artifacts.set(key, { title: args.title, type: args.type_url.split('/').pop(), owner: `obsidian:${session}`, files: {}, updatedAt: new Date().toISOString() });
          return { url: `open-artifacts://artifact/${key}` };
        }
        if (!one) return { error: { code: 'not_found', message: 'No such artifact.' } };
        Object.assign(one.files, args.files);
        return {};
      }
      case 'read': return args.path ? { content: one!.files[args.path] } : { files: Object.keys(one!.files).map((file) => ({ path: file })) };
      default: return { check: { findings: [] } };
    }
  };
  const bridge = {
    state: 'off', problem: '',
    async ensure() { if (this.state === 'ready') return; this.state = 'ready'; await options.onReady(); },
    async call(method: string, params: any) {
      calls.push([method, params]);
      const wrong = failing[method] ?? failing[params?.arguments?.action];
      if (wrong) throw wrong;
      if (method === 'embed.origins') return { origins: ['http://127.0.0.1:4800'] };
      if (method === 'view.open') return { embed_url: 'http://127.0.0.1:4800/a/x', view: 'v1', title: 'T' };
      if (params.name === 'ArtifactComments' && params.arguments.action === 'read') return { threads: comments };
      return method === 'tools.call' ? run(params.arguments, params.caller?.session) : {};
    },
    close() { this.state = 'off'; },
  };
  const ask = vi.fn(async (_: unknown, { system }: { system: string }, onText: (text: string) => void) => { onText(answer(/@@(\w+)/.exec(system)![1]!)); return { cut: false }; });
  const deps: ServiceDeps = {
    runtime: { isInstalled: true, command: () => ({ file: '', args: [], env: {} }), writeLauncher: async () => {}, install: async () => {} },
    stateFile: state, home: '/nowhere', workspace: tmpdir(), ask, model: () => model, models: () => ({ models: [] }), modelOf: () => null,
    show: (info, isNew) => shown.push([info, isNew]), ...(gather && { gather, searchFor: (request: string) => (/find/.test(request) ? 'poles' : null) }),
    createBridge: (given) => { options = given; return bridge as unknown as Bridge; },
  };
  if (Object.keys(files).length > 0) artifacts.set('old', { title: 'Old', type: 'slides', owner: 'claude-code:x', files, updatedAt: '2020-01-01T00:00:00Z' });
  const service = new ArtifactService(deps);
  const settled = async (id: string): Promise<void> => { await vi.waitFor(() => expect(['done', 'failed', undefined]).toContain(service.jobs.get(id)?.state)); };
  const request = (method: string, params: unknown): any => options.requests[method]!(params);
  return { service, artifacts, calls, shown, ask, comments, failing, state, settled, request, event: (event: any) => options.onEvent(event) };
}
const brief = { kind: 'slides' as const, title: 'Note', request: 'Make slides.', material: 'text', pictures: [], model: MODEL };
const replies = (calls: [string, any][]): any[] => calls.filter(([, p]) => p?.name === 'ArtifactComments').map(([, p]) => p.arguments);

describe('the slides and documents of Side-Ask', () => {
  it('shows a new deck at once, writes it, and remembers its model', async () => {
    const { service, artifacts, settled, state } = setup();
    const { id } = await service.make(brief);
    expect(service.isOwn(id)).toBe(true);
    await vi.waitFor(() => expect(service.jobs.get(id)?.state).toBe('done'));
    await settled(id);
    expect(Object.keys(artifacts.get(id)!.files)).toContain('project/slides/a.html');
    expect(service.jobs.get(id)!.text).not.toContain('$');
    await service.close();
    expect(JSON.parse(readFileSync(state, 'utf8'))[id].model).toEqual(MODEL);
    const again = setup({ state });
    await again.service.ready();
    expect(again.service.isOwn(id)).toBe(true);
  });

  it('makes a page with the sources of its note, and searches again only when it is asked to', async () => {
    const gather = vi.fn(async (doc: string, _: string, { find }: { find?: string }) => ({ text: doc && '<source id="S1">about poles</source>', told: find ? ['Added a source.'] : [] }));
    const page = (code: string): string => `@@${code} page\n<!doctype html>\n<html><head><title>P</title></head><body><p>Hi</p></body></html>\n@@${code} say\nMade.\n@@${code} done`;
    const { service, artifacts, ask, settled, request, state } = setup({ gather, answer: page });
    const { id } = await service.make({ ...brief, kind: 'page', doc: 'a/Note.md', sources: true, find: 'poles' });
    await vi.waitFor(() => expect(service.jobs.get(id)?.state).toBe('done'));
    expect(service.jobs.get(id)!.text).toBe('Made.\nAdded a source.');
    expect(ask.mock.calls[0]![1]).toMatchObject({ user: expect.stringContaining('about poles') });
    expect(artifacts.get(id)!.files['index.html']).toContain('<p>Hi</p>');
    service.renameDoc('a', 'b');
    await vi.waitFor(() => expect(JSON.parse(readFileSync(state, 'utf8'))[id].doc).toBe('b/Note.md'));
    request('wake.deliver', { artifactId: id, text: 'x', source: { type: 'page', requests: [{ id: 'r', text: 'make it blue' }] } });
    await vi.waitFor(() => expect(gather).toHaveBeenCalledTimes(2));
    expect(gather.mock.calls[1]![0]).toBe('b/Note.md');
    expect(gather.mock.calls[1]![2]).toMatchObject({ withNote: true });
    expect(gather.mock.calls[1]![2]).not.toHaveProperty('find');
    await settled(id);
  });
  it('tells why a model failed, and offers to try again', async () => {
    const { service, ask, settled } = setup();
    ask.mockRejectedValueOnce(new Error('No credit left.'));
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    const { id } = await service.make(brief);
    await vi.waitFor(() => expect(service.jobs.get(id)?.state).toBe('failed'));
    expect(service.jobs.get(id)!.text).toBe('No credit left.');
    service.jobs.get(id)!.retry!();
    await vi.waitFor(() => expect(service.jobs.get(id)?.state).toBe('done'));
    await settled(id);
  });

  it('answers on the page what the person asks there, and nobody else', async () => {
    const { service, request, calls, ask } = setup({ files: { 'project/deck.json': '{}' } });
    await service.ready();
    const wake = (kind: string) => request('wake.deliver', { artifactId: 'old', session: 'x', text: 'all of it', source: { type: 'slides', reason: 'request', from: { kind }, requests: [{ id: 'r1', userText: 'Write it.' }] } });
    expect(await wake('collaborator')).toEqual({ status: 'held' });
    expect(ask).not.toHaveBeenCalled();
    expect(await wake('owner')).toEqual({ status: 'delivered' });
    await vi.waitFor(() => expect(replies(calls)).toHaveLength(1));
    expect(replies(calls)[0]).toMatchObject({ action: 'reply', thread_id: 'r1' });
    // The page shows it, so the pane need not.
    await vi.waitFor(() => expect(service.jobs.has('old')).toBe(false));
  });

  it('reads the words of a sent comment in its thread, and answers there', async () => {
    const { service, request, calls, ask, comments } = setup({ files: { 'project/deck.json': '{}' } });
    comments.push({ id: 'c_1', messages: [{ from: 'user', text: 'Old wish' }, { from: 'agent', text: 'Done.' }, { from: 'user', text: 'Shorter headline' }] }, { id: 'c_2', messages: [{ from: 'user', text: 'Not sent' }] });
    await service.ready();
    const text = 'Request: r1\nLabel: Comment: Slide 1\nComment: #1 (thread c_1)\nWhere: Slide 1\n\nThe thread:\n- You: Shorter headline';
    await request('wake.deliver', { artifactId: 'old', session: 'x', text, source: { type: 'slides', reason: 'request', from: { kind: 'owner' }, threads: [], requests: [{ id: 'r1', text: 'A comment thread was sent to you.' }] } });
    await vi.waitFor(() => expect(replies(calls).filter(({ action }) => action === 'reply')).toMatchObject([{ thread_id: 'c_1' }]));
    const asked = JSON.stringify(ask.mock.calls[0]![1]);
    expect(asked).toContain('Shorter headline');
    expect(asked).not.toContain('Old wish');
  });

  it('answers a comment and what was typed with it, each in its place', async () => {
    const { service, request, calls, ask, comments } = setup({ files: { 'project/deck.json': '{}' } });
    comments.push({ id: 'c_1', messages: [{ from: 'user', text: 'Shorter headline' }] });
    await service.ready();
    const text = '[Artifact edit request sent to agent]\nRequest: r1\nComment: #1 (thread c_1)\n\nA comment thread was sent to you.\n\n[Artifact edit request sent to agent]\nRequest: r2\n\nAdd a last slide';
    await request('wake.deliver', { artifactId: 'old', session: 'x', text, source: { type: 'slides', requests: [{ id: 'r1', text: 'A comment thread was sent to you.' }, { id: 'r2', userText: 'Add a last slide' }] } });
    const told = () => replies(calls).filter(({ action }) => action === 'reply').map((one) => one.thread_id);
    await vi.waitFor(() => expect(told()).toEqual(['c_1', 'r2']));
    expect(ask.mock.calls[0]![1]).toMatchObject({ user: expect.stringContaining('Shorter headline\n\nAdd a last slide') });
  });

  it('keeps the answer in the pane when the page did not take it', async () => {
    const { service, request, failing } = setup({ files: { 'project/deck.json': '{}' } });
    await service.ready();
    failing.reply = new Error('offline');
    vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
    await request('wake.deliver', { artifactId: 'old', session: 'x', text: 'x', source: { type: 'slides', requests: [{ id: 'r1', userText: 'Write it.' }] } });
    await vi.waitFor(() => expect(service.jobs.get('old')?.state).toBe('done'));
    await new Promise((done) => { setTimeout(done, 20); });
    expect(service.jobs.get('old')?.text).toContain('Made with');
  });

  it('never stays at work when something unexpected breaks', async () => {
    const { service, failing } = setup();
    await service.ready();
    failing['session.status'] = new Error('EPIPE');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { id } = await service.make(brief);
    await vi.waitFor(() => expect(service.jobs.get(id)).toMatchObject({ state: 'failed', text: 'EPIPE' }));
  });

  it('tells when it could not begin on a page, and tries again', async () => {
    const { service, request, failing, ask } = setup({ files: { 'project/deck.json': '{}' } });
    await service.ready();
    failing['session.attach'] = new Error('No room.');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await request('session.start', { text: 'Write it.', artifact: { id: 'old', type: 'slides' } })).toMatchObject({ started: true });
    await vi.waitFor(() => expect(service.jobs.get('old')).toMatchObject({ state: 'failed', text: 'No room.' }));
    delete failing['session.attach'];
    service.jobs.get('old')!.retry!();
    await vi.waitFor(() => expect(service.jobs.get('old')?.state).toBe('done'));
    expect(ask).toHaveBeenCalledOnce();
  });

  it('tries again with the model that was chosen meanwhile', async () => {
    const { service, ask } = setup();
    ask.mockRejectedValueOnce(new Error('No credit left.'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { id } = await service.make(brief);
    await vi.waitFor(() => expect(service.jobs.get(id)?.state).toBe('failed'));
    const other = { subscriptionId: 's2', modelId: 'm2' };
    await service.setModel(id, other, 'Note');
    service.jobs.get(id)!.retry!();
    await vi.waitFor(() => expect(service.jobs.get(id)?.state).toBe('done'));
    expect(ask.mock.calls.at(-1)![0]).toEqual(other);
  });

  it('holds a request when there is no model', async () => {
    const { service, request } = setup({ model: null, files: { a: '' } });
    await service.ready();
    expect(await request('wake.deliver', { artifactId: 'old', source: { requests: [{ id: 'r', text: 'x' }] } })).toEqual({ status: 'held' });
  });

  it('takes over an artifact of an agent only when a model is chosen for it', async () => {
    const { service, artifacts } = setup({ files: { a: '' } });
    await service.openPage('old');
    expect(service.isOwn('old')).toBe(false);
    expect(artifacts.get('old')!.owner).toBe('claude-code:x');
    await service.setModel('old', MODEL, 'Old');
    expect(artifacts.get('old')!.owner).toMatch(/^obsidian:side-ask-/);
  });

  it('shows what an agent makes once, but not what was there or what it made itself', async () => {
    vi.useFakeTimers();
    try {
      const { service, artifacts, shown, event } = setup({ files: { a: '' } });
      await service.ready();
      expect(shown).toEqual([]);
      artifacts.set('fresh', { title: 'Fresh', type: 'docs', owner: 'codex:1', files: {}, updatedAt: new Date().toISOString() });
      event({ type: 'artifacts/changed', id: 'fresh' });
      event({ type: 'artifacts/changed', id: 'fresh' });
      await vi.advanceTimersByTimeAsync(2000);
      event({ type: 'artifacts/changed', id: 'fresh' });
      event({ type: 'artifacts/changed', id: 'old' });
      await vi.advanceTimersByTimeAsync(2000);
      expect(shown.map(([{ id }, isNew]) => [id, isNew])).toEqual([['fresh', true]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('survives a broken file of what it remembers', async () => {
    const state = path.join(mkdtempSync(path.join(tmpdir(), 'sa-')), 'state.json');
    writeFileSync(state, '{"a": {"session": 1}, "b"');
    vi.spyOn(console, 'error').mockImplementationOnce(() => {});
    const { service } = setup({ state });
    await service.ready();
    expect(service.isOwn('a')).toBe(false);
  });
});

describe('the addresses that a page may load', () => {
  it.each([
    ['http://127.0.0.1:4800', 'http://127.0.0.1:4800/a/x', true],
    ['http://127.0.0.1:4800', 'ws://127.0.0.1:4800/live', true],
    ['http://127.0.0.1:4800', 'http://127.0.0.1:48000/', false],
    ['http://127.0.0.1:4800', 'http://127.0.0.1:4800@evil.com/', false],
    ['http://*.frame.localhost:4800', 'http://a1.frame.localhost:4800/x', true],
    ['http://*.frame.localhost:4800', 'http://art_0my49.frame.localhost:4800/_f/x/', true],
    ['http://*.frame.localhost:4800', 'http://evil.com/.frame.localhost:4800', false],
    ['http://*.frame.localhost:4800', 'http://frame.localhost:4800/', false],
    ['http://127.0.0.1:4800', 'file:///etc/passwd', false],
  ])('%s and %s', (origin, url, isAllowed) => expect(isWithin(origin, url)).toBe(isAllowed));
});

describe('connecting an agent', () => {
  const program = { node: '/usr/bin/node', script: "/home/it's me/launch.mjs" };
  it('quotes paths for the shell', () => {
    expect(connection('codex', program, 'linux')).toEqual({ text: `codex mcp add artifacts -- /usr/bin/node '/home/it'\\''s me/launch.mjs' mcp --harness codex`, isCommand: true });
    expect(connection('claude', program, 'win32').text).toContain(`"/home/it's me/launch.mjs"`);
  });
  it('gives any other agent an entry for its settings', () => {
    const { text, isCommand } = connection('other', program, 'linux');
    expect(isCommand).toBe(false);
    expect(JSON.parse(text).mcpServers.artifacts.args[0]).toBe(program.script);
  });
});
