export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  minAppVersion: string;
  description: string;
  author: string;
  authorUrl?: string;
  fundingUrl?: string | Record<string, string>;
  isDesktopOnly?: boolean;
}

export interface EventRef {
  e: unknown;
}

export interface ListedFiles {
  files: string[];
  folders: string[];
}

export interface DataWriteOptions {
  ctime?: number;
  mtime?: number;
}

export interface Stat {
  type: 'file' | 'folder';
  ctime: number;
  mtime: number;
  size: number;
}

export interface DataAdapter {
  getName(): string;
  getBasePath(): string;
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  readBinary(path: string): Promise<ArrayBuffer>;
  write(path: string, data: string, options?: DataWriteOptions): Promise<void>;
  writeBinary(path: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<void>;
  append(path: string, data: string, options?: DataWriteOptions): Promise<void>;
  process(path: string, fn: (data: string) => string, options?: DataWriteOptions): Promise<string>;
  mkdir(path: string): Promise<void>;
  list(path: string): Promise<ListedFiles>;
  stat(path: string): Promise<Stat | null>;
  remove(path: string): Promise<void>;
  rmdir(path: string, recursive: boolean): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  trashLocal(path: string): Promise<void>;
  trashSystem(path: string, system: boolean): Promise<boolean>;
}

export interface EditorPosition {
  line: number;
  ch: number;
}

export interface EditorRange {
  from: EditorPosition;
  to: EditorPosition;
}

export interface EditorSelection {
  from: EditorPosition;
  to: EditorPosition;
}

export interface Editor {
  getValue(): string;
  setValue(content: string): void;
  getLine(line: number): string;
  lineCount(): number;
  lastLine(): number;
  getCursor(which?: 'from' | 'to'): EditorPosition;
  setCursor(pos: EditorPosition | number, ch?: number): void;
  getSelection(): string;
  somethingSelected(): boolean;
  replaceSelection(content: string): void;
  replaceRange(content: string, from: EditorPosition, to?: EditorPosition): void;
  getRange(from: EditorPosition, to: EditorPosition): string;
  setSelection(anchor: EditorPosition, head?: EditorPosition): void;
  scrollIntoView(range: EditorRange, center?: boolean): void;
  focus(): void;
  blur(): void;
  getScrollInfo(): { clientHeight: number; scrollTop: number; scrollHeight: number };
}

export interface MarkdownSectionInformation {
  text: string;
  lineStart: number;
  lineEnd: number;
}

export interface MarkdownPostProcessorContext {
  docId: string;
  sourcePath: string;
  frontmatter: unknown;
  addChild(child: MarkdownRenderChild): void;
  getSectionInfo(el: HTMLElement): MarkdownSectionInformation | null;
}

export interface RequestUrlParam {
  url: string;
  method?: string;
  contentType?: string;
  body?: string | ArrayBuffer;
  headers?: Record<string, string>;
  throw?: boolean;
}

export interface RequestUrlResponse {
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
  json: unknown;
  text: string;
}

export class Component {
  load(): void {}
  unload(): void {}
  onload(): void {}
  onunload(): void {}
  addChild<T extends Component>(child: T): T {
    return child;
  }
  removeChild<T extends Component>(child: T): T {
    return child;
  }
  register(cb: () => void): void {
    void cb;
  }
  registerEvent(eventRef: EventRef): void {
    void eventRef;
  }
  registerDomEvent(el: EventTarget, type: string, callback: EventListenerOrEventListenerObject): void {
    el.addEventListener(type, callback);
  }
  registerInterval(id: number): number {
    return id;
  }
  loadChildren(): void {}
  unloadChildren(): void {}
}

export class Scope {
  register(mods: unknown[], key: string, handler: (evt: KeyboardEvent | MouseEvent) => unknown): void {
    void mods;
    void key;
    void handler;
  }
  unregister(handler: (evt: KeyboardEvent | MouseEvent) => unknown): void {
    void handler;
  }
}

export class MarkdownRenderChild extends Component {
  containerEl: HTMLElement;
  constructor(containerEl: HTMLElement) {
    super();
    this.containerEl = containerEl;
  }
}

export class TAbstractFile {
  vault!: Vault;
  path = '';
  name = '';
  parent: TFolder | null = null;
}

export class TFile extends TAbstractFile {
  stat: Stat = { type: 'file', ctime: 0, mtime: 0, size: 0 };
  basename = '';
  extension = '';
}

export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];
  isRoot(): boolean {
    return this.path === '' || this.path === '/';
  }
}

export class Vault {
  adapter!: DataAdapter;
  getAbstractFileByPath(path: string): TAbstractFile | null {
    void path;
    return null;
  }
  getFileByPath(path: string): TFile | null {
    void path;
    return null;
  }
  getFolderByPath(path: string): TFolder | null {
    void path;
    return null;
  }
  async read(file: TAbstractFile): Promise<string> {
    void file;
    return '';
  }
  async cachedRead(file: TFile): Promise<string> {
    void file;
    return '';
  }
  async readBinary(file: TFile): Promise<ArrayBuffer> {
    void file;
    return new ArrayBuffer(0);
  }
  async process(file: TFile, fn: (data: string) => string): Promise<string> {
    void file;
    void fn;
    return '';
  }
  async create(path: string, data: string): Promise<TFile> {
    void path;
    void data;
    return new TFile();
  }
  async modify(file: TFile, data: string): Promise<void> {
    void file;
    void data;
  }
  on(event: string, callback: (...args: unknown[]) => unknown): EventRef {
    void event;
    void callback;
    return { e: null };
  }
  off(event: string, callback: (...args: unknown[]) => unknown): void {
    void event;
    void callback;
  }
  offref(eventRef: EventRef): void {
    void eventRef;
  }
}

export class MetadataCache {
  getFileCache(file: TFile): Record<string, unknown> | null {
    void file;
    return null;
  }
  getFirstLinkpathDest(linkpath: string, sourcePath: string): TFile | null {
    void linkpath;
    void sourcePath;
    return null;
  }
  on(event: string, callback: (...args: unknown[]) => unknown): EventRef {
    void event;
    void callback;
    return { e: null };
  }
  offref(eventRef: EventRef): void {
    void eventRef;
  }
}

export class FileManager {
  async renameFile(file: TFile, newPath: string): Promise<void> {
    void file;
    void newPath;
  }
  async processFrontMatter(file: TFile, fn: (frontmatter: Record<string, unknown>) => void): Promise<void> {
    void file;
    void fn;
  }
}

export class SecretStorage {
  getSecret(id: string): string | null {
    void id;
    return null;
  }
  setSecret(id: string, value: string): void {
    void id;
    void value;
  }
  deleteSecret?: (id: string) => void;
  validateId(id: string): boolean {
    return /^[a-z0-9-]+$/.test(id) && id.length <= 64;
  }
  listSecrets(): string[] {
    return [];
  }
}

export class Commands {
  listCommands(): { id: string; name: string }[] {
    return [];
  }
  executeCommandById(id: string): boolean {
    void id;
    return false;
  }
  addCommand(command: unknown): unknown {
    return command;
  }
}

export class View extends Component {
  app!: App;
  leaf!: WorkspaceLeaf;
  containerEl!: HTMLElement;
  constructor(leaf: WorkspaceLeaf) {
    super();
    this.leaf = leaf;
  }
  getViewType(): string {
    return '';
  }
  getDisplayText(): string {
    return '';
  }
  getIcon(): string {
    return '';
  }
  async onOpen(): Promise<void> {}
  async onClose(): Promise<void> {}
  getState(): Record<string, unknown> {
    return {};
  }
  async setState(state: unknown, result: unknown): Promise<void> {
    void state;
    void result;
  }
}

export class ItemView extends View {
  contentEl!: HTMLElement;
  navigation = true;
  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
  }
}

export class WorkspaceLeaf {
  app!: App;
  view!: View;
  containerEl!: HTMLElement;
  async loadIfDeferred(): Promise<void> {}
  getViewState(): { type: string; state: Record<string, unknown> } {
    return { type: '', state: {} };
  }
  async setViewState(viewState: unknown, eState?: unknown): Promise<void> {
    void viewState;
    void eState;
  }
  async openFile(file: TFile, openState?: unknown): Promise<void> {
    void file;
    void openState;
  }
  detach(): void {}
  getDisplayText(): string {
    return '';
  }
  getIcon(): string {
    return '';
  }
}

export class Workspace {
  activeLeaf: WorkspaceLeaf | null = null;
  on(event: string, callback: (...args: unknown[]) => unknown): EventRef {
    void event;
    void callback;
    return { e: null };
  }
  offref(eventRef: EventRef): void {
    void eventRef;
  }
  getLeaf(newLeaf?: string | boolean | WorkspaceLeaf): WorkspaceLeaf {
    void newLeaf;
    return new WorkspaceLeaf();
  }
  getLeavesOfType(type: string): WorkspaceLeaf[] {
    void type;
    return [];
  }
  getActiveViewOfType<T extends View>(type: new (...args: never[]) => T): T | null {
    void type;
    return null;
  }
  revealLeaf(leaf: WorkspaceLeaf): Promise<void> {
    void leaf;
    return Promise.resolve();
  }
  getActiveFile(): TFile | null {
    return null;
  }
}

export class App {
  vault: Vault = new Vault();
  workspace: Workspace = new Workspace();
  metadataCache: MetadataCache = new MetadataCache();
  fileManager: FileManager = new FileManager();
  secretStorage: SecretStorage = new SecretStorage();
  commands: Commands = new Commands();
  scope: Scope = new Scope();
  loadLocalStorage(key: string): unknown {
    void key;
    return null;
  }
  saveLocalStorage(key: string, value: unknown): void {
    void key;
    void value;
  }
}

export class Notice {
  noticeEl!: HTMLElement;
  constructor(message: string | DocumentFragment, timeout?: number) {
    void message;
    void timeout;
  }
  setMessage(message: string | DocumentFragment): this {
    void message;
    return this;
  }
  hide(): void {}
}

export class TextComponent {
  inputEl!: HTMLInputElement;
  setValue(value: string): this {
    void value;
    return this;
  }
  getValue(): string {
    return '';
  }
  setPlaceholder(placeholder: string): this {
    void placeholder;
    return this;
  }
  onChange(callback: (value: string) => unknown): this {
    void callback;
    return this;
  }
  setDisabled(disabled: boolean): this {
    void disabled;
    return this;
  }
  onChanged(): void {}
}

export class TextAreaComponent {
  inputEl!: HTMLTextAreaElement;
  setValue(value: string): this {
    void value;
    return this;
  }
  getValue(): string {
    return '';
  }
  setPlaceholder(placeholder: string): this {
    void placeholder;
    return this;
  }
  onChange(callback: (value: string) => unknown): this {
    void callback;
    return this;
  }
  setDisabled(disabled: boolean): this {
    void disabled;
    return this;
  }
  onChanged(): void {}
}

export class ToggleComponent {
  toggleEl!: HTMLInputElement;
  getValue(): boolean {
    return false;
  }
  setValue(value: boolean): this {
    void value;
    return this;
  }
  onChange(callback: (value: boolean) => unknown): this {
    void callback;
    return this;
  }
  setDisabled(disabled: boolean): this {
    void disabled;
    return this;
  }
  onChanged(): void {}
}

export class DropdownComponent {
  selectEl!: HTMLSelectElement;
  addOption(value: string, display: string): this {
    void value;
    void display;
    return this;
  }
  addOptions(options: Record<string, string>): this {
    void options;
    return this;
  }
  getValue(): string {
    return '';
  }
  setValue(value: string): this {
    void value;
    return this;
  }
  onChange(callback: (value: string) => unknown): this {
    void callback;
    return this;
  }
  setDisabled(disabled: boolean): this {
    void disabled;
    return this;
  }
  onChanged(): void {}
}

export class ButtonComponent {
  buttonEl!: HTMLButtonElement;
  setButtonText(name: string): this {
    void name;
    return this;
  }
  setTooltip(tooltip: string): this {
    void tooltip;
    return this;
  }
  setIcon(icon: string): this {
    void icon;
    return this;
  }
  setCta(): this {
    return this;
  }
  setWarning(): this {
    return this;
  }
  setDisabled(disabled: boolean): this {
    void disabled;
    return this;
  }
  onClick(callback: (evt: MouseEvent) => unknown): this {
    void callback;
    return this;
  }
}

export class ExtraButtonComponent {
  extraSettingsEl!: HTMLElement;
  setTooltip(tooltip: string): this {
    void tooltip;
    return this;
  }
  setIcon(icon: string): this {
    void icon;
    return this;
  }
  setDisabled(disabled: boolean): this {
    void disabled;
    return this;
  }
  onClick(callback: () => unknown): this {
    void callback;
    return this;
  }
}

export class SearchComponent {
  inputEl!: HTMLInputElement;
  setValue(value: string): this {
    void value;
    return this;
  }
  getValue(): string {
    return '';
  }
  setPlaceholder(placeholder: string): this {
    void placeholder;
    return this;
  }
  onChange(callback: (value: string) => unknown): this {
    void callback;
    return this;
  }
  setDisabled(disabled: boolean): this {
    void disabled;
    return this;
  }
  onChanged(): void {}
}

export class SliderComponent {
  sliderEl!: HTMLInputElement;
  getValue(): number {
    return 0;
  }
  setValue(value: number): this {
    void value;
    return this;
  }
  setLimits(min: number, max: number, step: number | 'any'): this {
    void min;
    void max;
    void step;
    return this;
  }
  setDynamicTooltip(): this {
    return this;
  }
  onChange(callback: (value: number) => unknown): this {
    void callback;
    return this;
  }
  setDisabled(disabled: boolean): this {
    void disabled;
    return this;
  }
  onChanged(): void {}
}

export class Setting {
  settingEl!: HTMLElement;
  nameEl!: HTMLElement;
  descEl!: HTMLElement;
  controlEl!: HTMLElement;
  constructor(containerEl: HTMLElement) {
    void containerEl;
  }
  setName(name: string): this {
    void name;
    return this;
  }
  setDesc(desc: string): this {
    void desc;
    return this;
  }
  setClass(cls: string): this {
    void cls;
    return this;
  }
  setHeading(): this {
    return this;
  }
  setDisabled(disabled: boolean): this {
    void disabled;
    return this;
  }
  addText(cb: (component: TextComponent) => unknown): this {
    cb(new TextComponent());
    return this;
  }
  addTextArea(cb: (component: TextAreaComponent) => unknown): this {
    cb(new TextAreaComponent());
    return this;
  }
  addToggle(cb: (component: ToggleComponent) => unknown): this {
    cb(new ToggleComponent());
    return this;
  }
  addDropdown(cb: (component: DropdownComponent) => unknown): this {
    cb(new DropdownComponent());
    return this;
  }
  addButton(cb: (component: ButtonComponent) => unknown): this {
    cb(new ButtonComponent());
    return this;
  }
  addExtraButton(cb: (component: ExtraButtonComponent) => unknown): this {
    cb(new ExtraButtonComponent());
    return this;
  }
  addSearch(cb: (component: SearchComponent) => unknown): this {
    cb(new SearchComponent());
    return this;
  }
  addSlider(cb: (component: SliderComponent) => unknown): this {
    cb(new SliderComponent());
    return this;
  }
  then(cb: (setting: Setting) => unknown): this {
    cb(this);
    return this;
  }
}

export class MenuItem {
  setTitle(title: string): this {
    void title;
    return this;
  }
  setIcon(icon: string): this {
    void icon;
    return this;
  }
  setChecked(checked: boolean): this {
    void checked;
    return this;
  }
  setDisabled(disabled: boolean): this {
    void disabled;
    return this;
  }
  setSection(section: string): this {
    void section;
    return this;
  }
  onClick(cb: (evt: MouseEvent | KeyboardEvent) => unknown): this {
    void cb;
    return this;
  }
  onclick(cb: () => unknown): this {
    void cb;
    return this;
  }
}

export class Menu {
  addItem(cb: (item: MenuItem) => unknown): this {
    cb(new MenuItem());
    return this;
  }
  addSeparator(): this {
    return this;
  }
  showAtMouseEvent(evt: MouseEvent): this {
    void evt;
    return this;
  }
  showAtPosition(pos: { x: number; y: number }): this {
    void pos;
    return this;
  }
  hide(): void {}
  close(): void {}
  onHide(cb: () => unknown): this {
    void cb;
    return this;
  }
}

export class MarkdownRenderer {
  static async render(app: App, markdown: string, el: HTMLElement, sourcePath: string, component: Component): Promise<void> {
    void app;
    void markdown;
    void el;
    void sourcePath;
    void component;
  }
  static async renderMarkdown(markdown: string, el: HTMLElement, sourcePath: string, component: Component): Promise<void> {
    void markdown;
    void el;
    void sourcePath;
    void component;
  }
}

export class MarkdownView extends ItemView {
  editor!: Editor;
  file: TFile | null = null;
  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
  }
  getMode(): 'source' | 'preview' {
    return 'source';
  }
  getViewData(): string {
    return '';
  }
  async setViewData(data: string, clear: boolean): Promise<void> {
    void data;
    void clear;
  }
  async clear(): Promise<void> {}
}

export class SettingTab {
  app: App;
  containerEl!: HTMLElement;
  constructor(app: App) {
    this.app = app;
  }
  display(): void {}
  hide(): void {}
}

export class Plugin extends Component {
  app: App;
  manifest: PluginManifest;
  constructor(app: App, manifest: PluginManifest) {
    super();
    this.app = app;
    this.manifest = manifest;
  }
  onload(): void | Promise<void> {}
  onunload(): void {}
  async loadData(): Promise<unknown> {
    return null;
  }
  async saveData(data: unknown): Promise<void> {
    void data;
  }
  addRibbonIcon(icon: string, title: string, callback: (evt: MouseEvent) => unknown): HTMLElement {
    void icon;
    void title;
    void callback;
    return null as unknown as HTMLElement;
  }
  addStatusBarItem(): HTMLElement {
    return null as unknown as HTMLElement;
  }
  addCommand(command: unknown): unknown {
    return command;
  }
  addSettingTab(settingTab: PluginSettingTab): void {
    void settingTab;
  }
  registerView(type: string, viewCreator: unknown): void {
    void type;
    void viewCreator;
  }
  registerEvent(eventRef: EventRef): void {
    super.registerEvent(eventRef);
  }
  registerMarkdownPostProcessor(processor: unknown, sortOrder?: number): unknown {
    void sortOrder;
    return processor;
  }
  registerEditorExtension(extension: unknown): void {
    void extension;
  }
  registerInterval(id: number): number {
    return id;
  }
  registerDomEvent(el: EventTarget, type: string, callback: EventListenerOrEventListenerObject): void {
    super.registerDomEvent(el, type, callback);
  }
}

export class PluginSettingTab extends SettingTab {
  plugin: Plugin;
  constructor(app: App, plugin: Plugin) {
    super(app);
    this.plugin = plugin;
  }
}

export class Modal {
  app: App;
  containerEl!: HTMLElement;
  modalEl!: HTMLElement;
  titleEl!: HTMLElement;
  contentEl!: HTMLElement;
  scope: Scope = new Scope();
  constructor(app: App) {
    this.app = app;
  }
  open(): void {}
  close(): void {}
  onOpen(): void {}
  onClose(): void {}
  setTitle(title: string): this {
    void title;
    return this;
  }
}

export interface Debouncer<T extends unknown[], V> {
  (...args: T): void;
  cancel(): void;
  run(): V | undefined;
}

export function debounce<T extends unknown[], V>(cb: (...args: T) => V, timeout = 0, resetTimer = false): Debouncer<T, V> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastArgs: T | null = null;
  const run = (): V | undefined => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const args = lastArgs;
    lastArgs = null;
    return args === null ? undefined : cb(...args);
  };
  const fn = ((...args: T): void => {
    lastArgs = args;
    if (timer !== null) {
      if (!resetTimer) {
        return;
      }
      clearTimeout(timer);
      timer = null;
    }
    timer = setTimeout(() => {
      timer = null;
      const args = lastArgs;
      lastArgs = null;
      if (args !== null) {
        cb(...args);
      }
    }, timeout);
  }) as Debouncer<T, V>;
  fn.cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    lastArgs = null;
  };
  fn.run = run;
  return fn;
}

export function setIcon(parent: HTMLElement, iconId: string, size?: number): void {
  void parent;
  void iconId;
  void size;
}

export function normalizePath(path: string): string {
  let normalized = path.replace(/([\\/])+/g, '/');
  normalized = normalized.replace(/(^\/+|\/+$)/g, '');
  return normalized === '' ? '/' : normalized;
}

export function requestUrl(request: RequestUrlParam | string): Promise<RequestUrlResponse> {
  void request;
  return Promise.reject(new Error('not implemented'));
}

export const Platform = {
  isDesktop: true,
  isDesktopApp: true,
  isMobile: false,
  isMobileApp: false,
  isMacOS: false,
  isWin: false,
  isLinux: true,
  isIosApp: false,
  isAndroidApp: false,
  isPhone: false,
  isTablet: false,
  isSafari: false,
} as const;

export const apiVersion = '1.11.4';
