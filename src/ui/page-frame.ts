import { canWrite } from '../artifacts/service';
import type { ArtifactService } from '../artifacts/service';
import { STUDIO } from '../contracts';
import { pageCss, paint, paletteAt } from './page-colours';

/** The parts of an Electron webview that are used here. */
interface WebviewElement extends HTMLElement { reload(): void; getWebContentsId(): number }

const ABORTED = -3;                     // Chromium's number for a load that another one replaced
/** Typefaces of decks come from here. Nothing else of the web is loaded. */
const WEB_FONTS = ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'];
const PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);

/** Every vault has a store of its own, so that its rules are not those of another window of Obsidian. */
export const partitionOf = (vaultId: string): string => `persist:side-ask-artifacts-${vaultId.replace(/\W/g, '') || 'vault'}`;

/** Without the guard no page is shown: it could reach the web and the rest of this computer. */
let isGuarded = false;
export const isPageGuarded = (): boolean => isGuarded;

/**
 * Lets the pages load only what the program lists, and nothing else of this computer or of the web.
 * Has to run before the first page. Undoes it when called.
 */
export function guardPages(service: ArtifactService, vaultId: string): () => void {
  const session = electronRemote()?.session?.fromPartition(partitionOf(vaultId));
  if (!session) {
    console.warn('Side-Ask: this version of Obsidian cannot limit what the pages of artifacts load');
    return () => {};
  }
  isGuarded = true;
  session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }: { url: string }, answer: (is: { cancel: boolean }) => void) => {
    const isOwn = /^(?:data|blob|about|devtools|chrome-extension):/i.test(url);
    answer({ cancel: !(isOwn || service.allows(url) || WEB_FONTS.some((origin) => url.startsWith(`${origin}/`))) });
  });
  session.setPermissionRequestHandler((_: unknown, permission: string, answer: (is: boolean) => void) => answer(PERMISSIONS.has(permission)));
  return () => {
    isGuarded = false;
    session.webRequest.onBeforeRequest(null);
    session.setPermissionRequestHandler(null);
  };
}

export function electronRemote(): any {
  try {
    return (window as unknown as { require?(name: string): unknown }).require?.('@electron/remote');
  } catch {
    return null;
  }
}

export interface PageHooks {
  title(title: string): void;
  /** Where in the artifact the person is, to come back to it. */
  place(hash: string): void;
  home(): void;
  /** The person wants to ask something, by a button of the page. */
  ask(): void;
  loading(isLoading: boolean): void;
  failed(message: string): void;
}

/** The live page of one artifact. An address works once, so every new place on the screen needs another one. */
export class PageFrame {
  private frame: WebviewElement | null = null;
  private view: string | null = null;
  private stopListening: () => void = () => {};
  private runs = 0;
  private isAsked = false;

  constructor(
    private readonly parent: HTMLElement,
    private readonly service: ArtifactService,
    private readonly vaultId: string,
    private readonly id: string,
    private hash: string,
    private readonly hooks: PageHooks,
  ) {}

  async load(): Promise<void> {
    const run = ++this.runs;
    if (!isGuarded) {
      this.hooks.failed('This version of Obsidian cannot limit what the page loads, so it stays closed here.');
      return;
    }
    this.hooks.loading(true);
    try {
      const { src, view, title } = await this.service.openPage(this.id);
      this.isAsked = canWrite(await this.service.typeOf(this.id).catch(() => ''));
      if (run !== this.runs) return;
      this.clear();
      this.view = view;
      this.stopListening = this.service.listenTo(view, (event) => this.heard(event));
      this.hooks.title(title);
      this.build(src);
    } catch (e) {
      if (run === this.runs) this.hooks.failed(e instanceof Error ? e.message : String(e));
    }
  }

  destroy(): void {
    this.runs++;
    this.clear();
  }

  /** Tells the page the colours of Obsidian. */
  sendTheme(): void {
    const { view } = this;
    if (!view) return;
    this.paint();
    void this.service.tell(view, {
      openArtifacts: 'host_hello', protocol: 1, harness: 'obsidian', agentName: STUDIO,
      // With `sessions` and `toolbar`, the place to ask and the way back to the list are those around the page, not its own.
      // A kind that no model can write here has no such place, and is left to the agent that made it.
      caps: { sessions: this.isAsked, toolbar: true, switcher: true, home: true, browser: true }, theme: themeOf(this.parent.ownerDocument),
    }).catch(() => { /* the page is gone, and a new one gets it again */ });
  }

  private paint(): void {
    const { frame } = this;
    if (!frame) return;
    try {
      paint(electronRemote()?.webContents?.fromId(frame.getWebContentsId())?.mainFrame, pageCss(paletteAt(this.parent), this.isAsked));
    } catch { /* not attached yet: it is painted when it has loaded */ }
  }

  private clear(): void {
    this.stopListening();
    this.stopListening = () => {};
    this.view = null;
    this.frame?.remove();
    this.frame = null;
  }

  private build(src: string): void {
    const frame = this.parent.ownerDocument.createElement('webview') as WebviewElement;
    frame.setAttribute('partition', partitionOf(this.vaultId));      // before `src`, and with neither Node nor a preload
    frame.setAttribute('allowfullscreen', '');
    frame.setAttribute('src', src);
    frame.addClass('side-ask-page');
    let attached = 0;
    let hasFailed = false;               // Chromium also says "stopped loading" after a failure
    const fail = (message: string): void => { hasFailed = true; this.hooks.failed(message); };
    // Moved to another place, the element starts again with its old address, which does not work twice.
    frame.addEventListener('did-attach', () => { if (++attached > 1) void this.load(); });
    // The editor is a page in the page, and comes later than the one around it.
    for (const event of ['dom-ready', 'did-frame-finish-load']) frame.addEventListener(event, () => { if (this.frame === frame) this.paint(); });
    frame.addEventListener('did-stop-loading', () => { if (this.frame === frame && !hasFailed) this.hooks.loading(false); });
    frame.addEventListener('render-process-gone', () => { if (this.frame === frame) fail('The page has crashed.'); });
    frame.addEventListener('did-fail-load', (event) => {
      const { errorCode, errorDescription, isMainFrame } = event as Event & { errorCode?: number; errorDescription?: string; isMainFrame?: boolean };
      if (this.frame === frame && isMainFrame && errorCode !== ABORTED) fail(`The page could not be loaded (${errorDescription || errorCode}).`);
    });
    this.frame = frame;
    this.parent.append(frame);
  }

  private heard(event: Record<string, any>): void {
    switch (event.openArtifacts) {
      case 'shell_hello': this.sendTheme(); if (event.title) this.hooks.title(String(event.title)); break;
      case 'shell_ready': if (this.hash && this.view) void this.service.tell(this.view, { openArtifacts: 'goto', hash: this.hash }).catch(() => {}); break;
      case 'place': this.hash = String(event.hash ?? ''); this.hooks.place(this.hash); break;
      case 'close': this.hooks.home(); break;
      case 'open_session': case 'new_session': this.hooks.ask(); break;
      // Obsidian hands both to the browser of the computer.
      case 'open_external': case 'open_browser': this.openOutside(String(event.url)); break;
      default:
    }
  }

  /** Only after a click on the page, which gives it the focus. A page must not open websites by itself. */
  private openOutside(url: string): void {
    if (!this.frame || this.frame.ownerDocument.activeElement !== this.frame || !/^https?:\/\//i.test(url) || !URL.canParse(url)) return;
    window.open(url);
  }
}

function themeOf(doc: Document): { scheme: 'light' | 'dark'; accent?: string } {
  const probe = doc.body.createDiv({ attr: { style: 'color: var(--interactive-accent); display: none' } });
  const channels = getComputedStyle(probe).color.match(/^rgba?\((\d+), (\d+), (\d+)/);
  probe.remove();
  const accent = channels && `#${channels.slice(1).map((value) => Number(value).toString(16).padStart(2, '0')).join('')}`;
  return { scheme: doc.body.hasClass('theme-dark') ? 'dark' : 'light', ...(accent && { accent }) };
}
