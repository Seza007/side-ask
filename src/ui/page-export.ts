import type { ArtifactService } from '../artifacts/service';
import { electronRemote, isPageGuarded, partitionOf } from './page-frame';

/** The parts of an Electron webview that are used here. */
interface WebviewElement extends HTMLElement { getWebContentsId(): number; executeJavaScript(code: string): Promise<unknown> }
interface Frame { url: string; executeJavaScript(code: string): Promise<unknown> }

const READY_MS = 30_000;
const EXPORT_MS = 120_000;
const STEP_MS = 200;

/**
 * Runs in the page around the editor. The program would write the file into the folder for downloads. Here the page
 * keeps it instead, and tells how far the editor is.
 */
const CATCH = `(() => {
  const state = window.__sideAsk = { formats: null, file: null, state: '', reason: '' };
  const send = window.fetch;
  window.fetch = async function (to, options) {
    const url = new URL(to && to.url || String(to), location.href);
    if (!(options && options.method === 'POST' && url.pathname.endsWith('/_api/downloads'))) return send.apply(this, arguments);
    const blob = await new Response(options.body).blob();
    state.file = await new Promise((done, fail) => {
      const reader = new FileReader();
      reader.onload = () => done(String(reader.result).split(',')[1] || '');
      reader.onerror = () => fail(reader.error);
      reader.readAsDataURL(blob);
    });
    return new Response(JSON.stringify({ savedTo: url.searchParams.get('name') || 'file' }), { headers: { 'content-type': 'application/json' } });
  };
  window.addEventListener('message', ({ data }) => {
    if (data?.openArtifacts === 'chrome_report' && data.report?.formats?.length) state.formats = data.report.formats.map(({ format, disabled }) => ({ format, disabled: disabled === true }));
    if (data?.openArtifacts === 'chrome_export' && data.request === 'side-ask') { state.state = data.state; state.reason = String(data.reason || ''); }
  });
})(); 0`;

/** For some formats the editor first asks how. The last button of its dialog starts with what is set there. */
const CONFIRM = `(() => {
  const button = [...document.querySelectorAll('[role="dialog"] button')].at(-1);
  if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
  button.click();
  return true;
})()`;
const ASKS_HOW: Record<string, string[]> = { slides: ['pdf', 'html'] };

/** One at a time: every page takes the memory of a browser tab. */
let queue: Promise<unknown> = Promise.resolve();

/** Has the editor of an artifact make a file of it, in a page that nobody sees. */
export function exportPage(service: ArtifactService, vaultId: string, id: string, kind: string, format: string): Promise<ArrayBuffer> {
  const next = queue.then(() => exportNow(service, vaultId, id, kind, format));
  queue = next.catch(() => {});
  return next;
}

async function exportNow(service: ArtifactService, vaultId: string, id: string, kind: string, format: string): Promise<ArrayBuffer> {
  if (!isPageGuarded()) throw new Error('This version of Obsidian cannot limit what the page loads, so nothing is exported here.');
  const { src } = await service.openPage(id);
  // In the main window, which is there as long as the plugin is.
  const frame = document.createElement('webview') as WebviewElement;
  frame.setAttribute('partition', partitionOf(vaultId));
  frame.setAttribute('webpreferences', 'backgroundThrottling=no');
  frame.setAttribute('src', src);
  frame.setAttribute('aria-hidden', 'true');
  frame.addClass('side-ask-export');
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('The editor did not open.')), READY_MS);
      frame.addEventListener('dom-ready', () => { window.clearTimeout(timer); resolve(); }, { once: true });
      document.body.append(frame);
    });
    await frame.executeJavaScript(CATCH);
    const read = (): Promise<{ formats: { format: string; disabled: boolean }[] | null; hasFile: boolean; state: string; reason: string }> =>
      frame.executeJavaScript('({ formats: __sideAsk.formats, hasFile: __sideAsk.file !== null, state: __sideAsk.state, reason: __sideAsk.reason })') as ReturnType<typeof read>;

    await until(READY_MS, 'The editor did not get ready.', async () => (await read()).formats?.some((one) => one.format === format && !one.disabled) ?? false);
    const variant = kind === 'docs' && format === 'pdf' ? { variant: 'a4' } : {};
    const command = { openArtifacts: 'chrome_cmd', cmd: 'export_format', request: 'side-ask', format, ...variant };
    await frame.executeJavaScript(`document.querySelector('iframe').contentWindow.postMessage(${JSON.stringify(command)}, '*'); 0`);
    let isAsked = !ASKS_HOW[kind]?.includes(format);
    await until(EXPORT_MS, 'The editor did not finish the file.', async () => {
      const { hasFile, state, reason } = await read();
      if (hasFile) return true;
      if (['failed', 'unsupported', 'busy'].includes(state)) throw new Error(reason || 'The editor could not make this file.');
      if (!isAsked) isAsked = await editorOf(frame)?.executeJavaScript(CONFIRM) === true;
      return false;
    });
    const data = await frame.executeJavaScript('__sideAsk.file') as string;
    if (!data) throw new Error('The editor made an empty file.');
    return new Uint8Array(Buffer.from(data, 'base64')).buffer;
  } finally {
    frame.remove();
  }
}

/** The editor is a page inside of the page. */
function editorOf(frame: WebviewElement): Frame | undefined {
  const page = electronRemote()?.webContents?.fromId(frame.getWebContentsId())?.mainFrame;
  return page?.frames?.[0] as Frame | undefined;
}

async function until(ms: number, message: string, isDone: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + ms;
  while (!(await isDone())) {
    if (Date.now() > end) throw new Error(message);
    await new Promise((resolve) => window.setTimeout(resolve, STEP_MS));
  }
}
