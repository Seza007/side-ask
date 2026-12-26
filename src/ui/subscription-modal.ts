import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { ButtonComponent, Modal, Notice, Setting } from 'obsidian';
import type { TextAreaComponent, TextComponent } from 'obsidian';
import { PROFILE_ENV_BY_KIND } from '../contracts';
import type * as C from '../contracts';
import { redact } from '../core/errors';
import { newSecretId } from '../core/ids';
import { renderErrorCard } from './error-card';
import type { SideAskHost } from './view';

export const KIND_LABELS: Readonly<Record<C.ProviderKind, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  commandcode: 'Command Code',
  gemini: 'Gemini CLI',
  opencode: 'OpenCode',
  'custom-cli': 'Custom CLI',
  ollama: 'Ollama',
  'openai-http': 'OpenAI-compatible API',
  'anthropic-http': 'Anthropic-compatible API',
};

const BASE_URL_EXAMPLE: Partial<Record<C.ProviderKind, string>> = {
  ollama: 'http://127.0.0.1:11434',
  'openai-http': 'https://api.openai.com/v1',
  'anthropic-http': 'https://api.anthropic.com',
};

/** One line for a probe result. Gemini's free check proves only that the CLI is there. */
export function probeSummary(kind: C.ProviderKind, result: C.ProbeResult): string {
  if (!result.ok) return result.error?.message ?? 'The test failed without a reason.';
  const parts = [kind === 'gemini' ? 'Installed' : 'Connected', result.version, result.account].filter(
    (part): part is string => Boolean(part),
  );
  return Array.from(new Set(parts)).join(' · ');
}

export function failedProbe(error: unknown, secrets: string[] = []): C.ProbeResult {
  const message = redact(error instanceof Error ? error.message : String(error), secrets);
  return { ok: false, error: { code: 'unknown', message: message || 'The test failed without a reason.' } };
}

/** Every keychain entry that belongs to a subscription. */
export function secretIdsOf(sub: C.Subscription): string[] {
  return [sub.apiKeySecretId, ...sub.env.map((entry) => entry.secretId)].filter((id): id is string => !!id);
}

/** Where an error goes (after `anchor`), and what gets the focus. */
interface Target { anchor: HTMLElement; focus: HTMLElement }

interface EnvRow { name: string; text: string; secret: boolean; savedId?: string; target?: Target }
interface ModelRow { model: C.ModelInfo; context: string; target?: Target }
interface RunningTest { controller: AbortController; secretIds: string[] }

class FormError extends Error {
  readonly target: Target | undefined;
  constructor(message: string, target?: Target) {
    super(message);
    this.target = target;
  }
}

let lastFieldId = 0;

/**
 * Edits a copy of `sub`. Keys go to the keychain under new IDs, and the old entries are deleted only
 * after `onSave` succeeds, so that Cancel or a failed save leaves the subscription as it was.
 */
export class SubscriptionModal extends Modal {
  private readonly host: SideAskHost;
  private readonly original: C.Subscription;
  private readonly draft: C.Subscription;
  private readonly onSave: (sub: C.Subscription) => Promise<void>;

  private readonly custom: C.CustomCliConfig;
  private envRows: EnvRow[];
  private modelRows: ModelRow[];
  private apiKey = '';
  private clearKey = false;
  private testModelId = '';

  private fields: Partial<Record<'label' | 'binaryPath' | 'profileHome' | 'baseUrl' | 'apiKey' | 'customArgs' | 'textPath' | 'testModel', Target>> = {};
  private fieldsEl!: HTMLElement;
  private resultEl!: HTMLElement;
  private footerEl!: HTMLElement;
  private errorEl!: HTMLElement;
  private testButtons: ButtonComponent[] = [];
  private saveButton!: ButtonComponent;

  private running: RunningTest | null = null;
  private saving = false;
  private dismissed = false;

  constructor(host: SideAskHost, sub: C.Subscription, onSave: (sub: C.Subscription) => Promise<void>) {
    super(host.app);
    this.host = host;
    this.onSave = onSave;
    this.original = structuredClone(sub);
    this.draft = structuredClone(sub);
    this.custom = structuredClone(sub.custom) ?? { args: [], promptVia: 'stdin', output: 'text' };
    this.envRows = sub.env.map((entry) => ({
      name: entry.name, text: entry.secretId ? '' : entry.value ?? '', secret: !!entry.secretId,
      ...(entry.secretId && { savedId: entry.secretId }),
    }));
    this.modelRows = structuredClone(sub.manualModels).map((model) => ({ model, context: model.contextTokens?.toString() ?? '' }));
  }

  override onOpen(): void {
    const isNew = !this.host.settings.subscriptions.some((sub) => sub.id === this.original.id);
    this.setTitle(isNew ? 'Add subscription' : `Edit ${this.original.label}`);
    this.modalEl.addClass('side-ask-modal', 'side-ask-subscription-modal');

    const { contentEl } = this;
    const form = contentEl.createDiv({ cls: 'side-ask-form' });
    this.renderIdentity(form);
    this.fieldsEl = form.createDiv({ cls: 'side-ask-form-fields' });
    this.renderFields();
    this.renderTests(form);

    this.footerEl = contentEl.createDiv({ cls: 'side-ask-modal-footer' });
    this.errorEl = this.footerEl.createEl('p', { cls: 'side-ask-field-error', attr: { role: 'alert' } });
    this.errorEl.hide();
    const actions = this.footerEl.createDiv({ cls: 'side-ask-modal-actions' });
    new ButtonComponent(actions).setButtonText('Cancel').onClick(() => this.close());
    this.saveButton = new ButtonComponent(actions).setButtonText('Save').setCta().onClick(() => this.submit());

    form.addEventListener('input', () => this.showError(null));
  }

  override onClose(): void {
    this.dismissed = true;
    this.stopTest();
    this.apiKey = '';
    this.envRows = [];
    this.contentEl.empty();
  }

  // ---------- Fields ----------

  private renderIdentity(parent: HTMLElement): void {
    const { draft } = this;
    let labelInput: TextComponent | undefined;

    const kind = new Setting(parent).setName('Provider').addDropdown((dropdown) => {
      dropdown.addOptions({ ...KIND_LABELS }).setValue(draft.kind).onChange((value) => {
        const previous = draft.kind;
        draft.kind = value as C.ProviderKind;
        if (draft.label.trim() === '' || draft.label === KIND_LABELS[previous]) {
          draft.label = KIND_LABELS[draft.kind];
          labelInput?.setValue(draft.label);
        }
        this.stopTest();
        this.resultEl.empty();
        this.showError(null);
        this.renderFields();
      });
      dropdown.selectEl.setAttribute('aria-label', 'Provider');
    });
    kind.setDesc('Changing the provider removes settings and keys that the new one does not use.');

    this.fields.label = this.addTextField(parent, {
      name: 'Label', desc: 'Shown in the model picker and on every answer.', value: draft.label,
      onChange: (value) => { draft.label = value; },
      use: (text) => { labelInput = text; },
    });
  }

  private renderFields(): void {
    const { draft, fieldsEl, fields } = this;
    fieldsEl.empty();
    this.fields = { ...(fields.label && { label: fields.label }), ...(fields.testModel && { testModel: fields.testModel }) };
    if (isHttp(draft.kind)) {
      this.renderHttp(fieldsEl);
    } else {
      this.renderCli(fieldsEl);
      if (draft.kind === 'custom-cli') this.renderCustom(fieldsEl.createDiv({ cls: 'side-ask-form-section' }));
      this.renderAdvanced(fieldsEl);
    }
    this.renderModels(fieldsEl.createDiv({ cls: 'side-ask-form-section' }));
  }

  private renderCli(parent: HTMLElement): void {
    const { draft } = this;
    const isCustom = draft.kind === 'custom-cli';
    this.fields.binaryPath = this.addTextField(parent, {
      name: 'Binary path',
      desc: isCustom ? 'Full path of the program to run. Required for a custom CLI.' : 'Full path of the CLI. Leave blank to detect it.',
      value: draft.binaryPath ?? '', placeholder: isCustom ? '/usr/local/bin/my-cli' : 'Detect automatically',
      onChange: (value) => { draft.binaryPath = value; },
    });

    const profile = PROFILE_ENV_BY_KIND[draft.kind];
    if (profile) {
      const xdg = profile.redirectXdg
        ? ' Also moves XDG_CONFIG_HOME, XDG_DATA_HOME, XDG_STATE_HOME and XDG_CACHE_HOME into this folder.'
        : '';
      this.fields.profileHome = this.addTextField(parent, {
        name: 'Profile home',
        desc: `Folder that holds a second account. Sets ${profile.name}. Leave blank for the default account.${xdg}`,
        value: draft.profileHome ?? '', placeholder: 'Default account',
        ...(profile.experimental && { badge: 'Experimental' }),
        onChange: (value) => { draft.profileHome = value; },
      });
    }

    if (draft.kind === 'codex') {
      this.addTextField(parent, {
        name: 'Profile name', desc: 'Name of a profile in the Codex config, passed as codex -p.',
        value: draft.profileName ?? '', placeholder: 'None',
        onChange: (value) => { draft.profileName = value; },
      });
    }
  }

  private renderHttp(parent: HTMLElement): void {
    const { draft } = this;
    const isOllama = draft.kind === 'ollama';
    const savedId = this.original.apiKeySecretId;
    const isMissing = !!savedId && this.host.secrets.get(savedId) === null;

    this.fields.baseUrl = this.addTextField(parent, {
      name: 'Base URL', desc: isOllama ? 'Leave blank for the local server.' : 'Address of the API.',
      value: draft.baseUrl ?? '', placeholder: BASE_URL_EXAMPLE[draft.kind] ?? '',
      onChange: (value) => { draft.baseUrl = value; updateWarning(); },
    });

    const describeKey = (): string => {
      if (!savedId) return 'Saved in your system keychain, never in the plugin data.';
      if (this.clearKey) return 'The saved key will be deleted when you save.';
      if (isMissing) return 'The saved key was not found in this system keychain. Enter it again.';
      return 'A key is saved in your system keychain. Enter a new one to replace it.';
    };
    let keySetting: Setting | undefined;
    this.fields.apiKey = this.addTextField(parent, {
      name: 'API key', desc: describeKey(), value: this.apiKey, password: true,
      placeholder: savedId && !isMissing ? 'Saved' : isOllama ? 'Not needed for a local server' : '',
      onChange: (value) => { this.apiKey = value; updateWarning(); },
      use: (_text, setting) => { keySetting = setting; },
    });
    if (savedId) {
      keySetting?.addButton((button) => {
        const label = (): string => (this.clearKey ? 'Keep saved key' : 'Clear saved key');
        button.setButtonText(label()).onClick(() => {
          this.clearKey = !this.clearKey;
          button.setButtonText(label());
          keySetting?.setDesc(describeKey());
          updateWarning();
        });
      });
    }

    const warning = parent.createEl('p', { cls: 'side-ask-field-warning', attr: { role: 'status' } });
    const updateWarning = (): void => {
      const hasKey = this.apiKey.trim() !== '' || (!!savedId && !this.clearKey);
      const isExposed = hasKey && isRemoteHttp(draft.baseUrl ?? '');
      warning.setText(isExposed ? 'This address uses http:// and is not on this computer. Your API key would be sent unencrypted. Use https:// instead.' : '');
      warning.toggle(isExposed);
    };
    updateWarning();
  }

  private renderCustom(parent: HTMLElement): void {
    const { custom } = this;
    parent.empty();
    new Setting(parent).setName('Custom command').setHeading();

    this.fields.customArgs = this.addLinesField(parent, {
      name: 'Arguments',
      desc: 'One argument per line, passed as is. Tokens: {{model}} {{effort}} {{system}} {{promptFile}}. Without {{system}}, the rules go in front of the prompt.',
      value: custom.args, placeholder: '--model\n{{model}}',
      onChange: (lines) => { custom.args = lines; },
    });
    new Setting(parent).setName('Send prompt through').setDesc('A file needs the {{promptFile}} token in the arguments.').addDropdown((dropdown) => {
      dropdown.addOptions({ stdin: 'Standard input', file: 'Temporary file' }).setValue(custom.promptVia)
        .onChange((value) => { custom.promptVia = value === 'file' ? 'file' : 'stdin'; });
      dropdown.selectEl.setAttribute('aria-label', 'Send prompt through');
    });
    new Setting(parent).setName('Output format').addDropdown((dropdown) => {
      dropdown.addOptions({ text: 'Plain text', ndjson: 'NDJSON (one JSON object per line)' }).setValue(custom.output)
        .onChange((value) => {
          custom.output = value === 'ndjson' ? 'ndjson' : 'text';
          jsonEl.toggle(custom.output === 'ndjson');
        });
      dropdown.selectEl.setAttribute('aria-label', 'Output format');
    });

    const jsonEl = parent.createDiv({ cls: 'side-ask-form-section' });
    jsonEl.toggle(custom.output === 'ndjson');
    this.fields.textPath = this.addTextField(jsonEl, {
      name: 'Text path', desc: 'Dot path of the answer text in each object.', value: custom.textPath ?? '', placeholder: 'delta.text',
      onChange: (value) => { custom.textPath = value; },
    });
    this.addTextField(jsonEl, {
      name: 'Reasoning path', desc: 'Optional.', value: custom.reasoningPath ?? '', placeholder: 'delta.thinking',
      onChange: (value) => { custom.reasoningPath = value; },
    });
    this.addTextField(jsonEl, {
      name: 'Error path', desc: 'Optional.', value: custom.errorPath ?? '', placeholder: 'error.message',
      onChange: (value) => { custom.errorPath = value; },
    });
    new Setting(jsonEl).setName('Text mode').setDesc('Whether each object holds only new text or the whole answer so far.').addDropdown((dropdown) => {
      dropdown.addOptions({ delta: 'New text only', snapshot: 'Whole answer so far' }).setValue(custom.textMode ?? 'delta')
        .onChange((value) => { custom.textMode = value === 'snapshot' ? 'snapshot' : 'delta'; });
      dropdown.selectEl.setAttribute('aria-label', 'Text mode');
    });

    this.addLinesField(parent, {
      name: 'Model list arguments',
      desc: 'Optional, one per line. The command must print one model per line: the ID, then optionally a tab and a label.',
      value: custom.modelsArgs ?? [], placeholder: 'models',
      onChange: (lines) => { custom.modelsArgs = lines; },
    });
  }

  private renderAdvanced(parent: HTMLElement): void {
    const { draft } = this;
    new Setting(parent).setName('Advanced').setHeading();
    this.addLinesField(parent, {
      name: 'Extra arguments',
      desc: 'One argument per line, passed as is, without shell quoting. Never put a key here: other users of this computer can read arguments.',
      value: draft.extraArgs,
      onChange: (lines) => { draft.extraArgs = lines; },
    });

    this.renderEnv(parent.createDiv({ cls: 'side-ask-form-section' }));

    this.addToggleField(parent, {
      name: 'Pass API keys from my environment',
      desc: 'Off by default. When on, variables such as ANTHROPIC_API_KEY and OPENAI_API_KEY reach this CLI. It may then bill your API account instead of your subscription.',
      value: draft.inheritApiKeyEnv, onChange: (value) => { draft.inheritApiKeyEnv = value; },
    });
    if (draft.kind !== 'custom-cli') {
      this.addToggleField(parent, {
        name: 'Load my CLI configuration',
        desc: 'Off by default. When on, a CLI that supports it loads your own configuration, including hooks, plugins and MCP servers. These can run commands on this computer while it reads your notes.',
        value: draft.loadUserConfig, onChange: (value) => { draft.loadUserConfig = value; },
      });
    }
  }

  private renderEnv(parent: HTMLElement, focusRow?: EnvRow | 'add'): void {
    parent.empty();
    new Setting(parent).setName('Environment variables')
      .setDesc('A plain value is stored as readable text in the plugin data. Choose Secret for keys and tokens.')
      .addButton((button) => {
        button.setButtonText('Add variable').onClick(() => {
          const row: EnvRow = { name: '', text: '', secret: false };
          this.envRows.push(row);
          this.renderEnv(parent, row);
        });
        if (focusRow === 'add') button.buttonEl.focus();
      });

    for (const row of this.envRows) {
      const rowEl = parent.createDiv({ cls: 'side-ask-row side-ask-env-row' });
      const name = rowEl.createEl('input', {
        type: 'text', value: row.name, placeholder: 'NAME', attr: { 'aria-label': 'Variable name', spellcheck: 'false' },
      });
      name.addEventListener('input', () => { row.name = name.value; });
      row.target = { anchor: rowEl, focus: name };

      const type = rowEl.createEl('select', { cls: 'dropdown', attr: { 'aria-label': 'Storage' } });
      type.createEl('option', { text: 'Plain', value: 'plain' });
      type.createEl('option', { text: 'Secret', value: 'secret' });
      type.value = row.secret ? 'secret' : 'plain';

      const value = rowEl.createEl('input', { value: row.text, attr: { 'aria-label': 'Value', spellcheck: 'false', autocomplete: 'off' } });
      const updateType = (): void => {
        value.type = row.secret ? 'password' : 'text';
        const isSaved = row.secret && !!row.savedId && this.host.secrets.get(row.savedId) !== null;
        value.placeholder = isSaved ? 'Saved. Enter a new value to replace it' : 'Value';
      };
      updateType();
      value.addEventListener('input', () => { row.text = value.value; });
      type.addEventListener('change', () => {
        row.secret = type.value === 'secret';
        updateType();
      });

      const remove = rowEl.createEl('button', { text: 'Remove', type: 'button' });
      remove.addEventListener('click', () => {
        this.envRows = this.envRows.filter((other) => other !== row);
        this.renderEnv(parent, 'add');
      });
      if (focusRow === row) name.focus();
    }
  }

  private renderModels(parent: HTMLElement, focusRow?: ModelRow | 'add'): void {
    parent.empty();
    new Setting(parent).setName('Manual models')
      .setDesc('Models that the provider does not list. Context tokens are optional.')
      .addButton((button) => {
        button.setButtonText('Add model').onClick(() => {
          const row: ModelRow = { model: { id: '', label: '' }, context: '' };
          this.modelRows.push(row);
          this.renderModels(parent, row);
        });
        if (focusRow === 'add') button.buttonEl.focus();
      });

    for (const row of this.modelRows) {
      const rowEl = parent.createDiv({ cls: 'side-ask-row side-ask-model-row' });
      const addInput = (label: string, placeholder: string, value: string, onInput: (value: string) => void): HTMLInputElement => {
        const input = rowEl.createEl('input', { type: 'text', value, placeholder, attr: { 'aria-label': label, spellcheck: 'false' } });
        input.addEventListener('input', () => onInput(input.value));
        return input;
      };
      const id = addInput('Model ID', 'Model ID', row.model.id, (value) => { row.model.id = value; });
      addInput('Model label', 'Label', row.model.label, (value) => { row.model.label = value; });
      addInput('Context tokens', 'Context tokens', row.context, (value) => { row.context = value; }).inputMode = 'numeric';
      row.target = { anchor: rowEl, focus: id };

      const remove = rowEl.createEl('button', { text: 'Remove', type: 'button' });
      remove.addEventListener('click', () => {
        this.modelRows = this.modelRows.filter((other) => other !== row);
        this.renderModels(parent, 'add');
      });
      if (focusRow === row) id.focus();
    }
  }

  private addTextField(parent: HTMLElement, o: {
    name: string; desc: string; value: string; placeholder?: string; password?: boolean; badge?: string;
    onChange(value: string): void; use?(text: TextComponent, setting: Setting): void;
  }): Target {
    const setting = new Setting(parent).setName(o.name).setDesc(o.desc);
    let focus!: HTMLElement;
    setting.addText((text) => {
      text.setPlaceholder(o.placeholder ?? '').setValue(o.value).onChange(o.onChange);
      text.inputEl.spellcheck = false;
      if (o.password) {
        text.inputEl.type = 'password';
        text.inputEl.autocomplete = 'off';
      }
      labelBy(text, setting);
      focus = text.inputEl;
      o.use?.(text, setting);
    });
    if (o.badge) setting.nameEl.createSpan({ cls: 'side-ask-badge side-ask-badge-warning', text: o.badge });
    return { anchor: setting.settingEl, focus };
  }

  /** One item per line. Blank lines are dropped, nothing else is changed. */
  private addLinesField(parent: HTMLElement, o: {
    name: string; desc: string; value: string[]; placeholder?: string; onChange(lines: string[]): void;
  }): Target {
    const setting = new Setting(parent).setName(o.name).setDesc(o.desc).setClass('side-ask-lines-setting');
    let focus!: HTMLElement;
    setting.addTextArea((text) => {
      text.setPlaceholder(o.placeholder ?? '').setValue(o.value.join('\n'))
        .onChange((value) => o.onChange(value.split(/\r?\n/).filter((line) => line !== '')));
      text.inputEl.rows = 3;
      text.inputEl.spellcheck = false;
      labelBy(text, setting);
      focus = text.inputEl;
    });
    return { anchor: setting.settingEl, focus };
  }

  private addToggleField(parent: HTMLElement, o: { name: string; desc: string; value: boolean; onChange(value: boolean): void }): void {
    new Setting(parent).setName(o.name).setDesc(o.desc).addToggle((toggle) => {
      toggle.setValue(o.value).onChange(o.onChange);
      toggle.toggleEl.setAttribute('aria-label', o.name);
    });
  }

  // ---------- Tests ----------

  private renderTests(parent: HTMLElement): void {
    new Setting(parent).setName('Test').setHeading();
    new Setting(parent).setName('Test connection').setDesc('Free. Checks the version and the sign-in, without asking a model.')
      .addButton((button) => {
        button.setButtonText('Test connection').onClick(() => this.runTest('probe'));
        this.testButtons.push(button);
      });

    const message = new Setting(parent).setName('Send test message')
      .setDesc('Sends one short question. Leave the model blank to use the first one.');
    message.nameEl.createSpan({ cls: 'side-ask-badge side-ask-badge-warning', text: 'Uses quota' });
    message.addText((text) => {
      text.setPlaceholder('Model ID').onChange((value) => { this.testModelId = value; });
      text.inputEl.spellcheck = false;
      text.inputEl.setAttribute('aria-label', 'Model ID for the test message');
      this.fields.testModel = { anchor: message.settingEl, focus: text.inputEl };
    });
    message.addButton((button) => {
      button.setButtonText('Send test message').onClick(() => this.runTest('message'));
      this.testButtons.push(button);
    });

    this.resultEl = parent.createDiv({ cls: 'side-ask-test-result', attr: { 'aria-live': 'polite' } });
  }

  private async runTest(type: 'probe' | 'message'): Promise<void> {
    if (this.saving) return;
    this.stopTest();
    this.showError(null);
    this.resultEl.empty();

    let modelId = '';
    let prepared: { sub: C.Subscription; secretIds: string[] };
    try {
      if (type === 'message') modelId = this.pickTestModel();
      prepared = this.prepare();
    } catch (error) {
      this.showError(error);
      return;
    }

    // A key that is not saved yet stays in the keychain only while the test runs.
    const { sub, secretIds } = prepared;
    const test: RunningTest = { controller: new AbortController(), secretIds };
    this.running = test;
    for (const button of this.testButtons) button.setDisabled(true);
    this.resultEl.createSpan({ text: type === 'probe' ? 'Testing connection…' : `Waiting for ${modelId}…` });
    new ButtonComponent(this.resultEl).setButtonText('Stop').onClick(() => this.stopTest());

    const typed = [this.apiKey.trim(), ...this.envRows.filter((row) => row.secret).map((row) => row.text)];
    let result: C.ProbeResult;
    try {
      const { signal } = test.controller;
      result = await (type === 'probe' ? this.host.probe(sub, signal) : this.host.sendTest(sub, modelId, signal));
    } catch (error) {
      result = failedProbe(error, typed);
    }
    if (this.running !== test) return;  // stopped, and already cleaned up
    this.finishTest(test);
    this.showResult(type, sub.kind, modelId, result);
  }

  private pickTestModel(): string {
    const cached = this.draft.kind === this.original.kind ? this.original.models : [];
    const ids = [this.testModelId, cached[0]?.id, ...this.modelRows.map((row) => row.model.id)];
    const id = ids.map((value) => value?.trim()).find(Boolean);
    if (!id) throw new FormError('Enter a model ID for the test message.', this.fields.testModel);
    return id;
  }

  private showResult(type: 'probe' | 'message', kind: C.ProviderKind, modelId: string, result: C.ProbeResult): void {
    const { resultEl } = this;
    if (result.ok) {
      const text = type === 'probe' ? probeSummary(kind, result) : `${modelId} answered.`;
      resultEl.createEl('p', { cls: 'side-ask-status side-ask-status-ok', text });
      if (result.binary) resultEl.createEl('p', { cls: 'side-ask-status-detail', text: result.binary });
      return;
    }
    const error: C.SideAskError = { ...(result.error ?? { code: 'unknown', message: probeSummary(kind, result) }) };
    if (error.fix?.action === 'open-settings') delete error.fix;  // this form is where that button leads
    renderErrorCard(resultEl, error, {
      retry: () => void this.runTest(type),
      openSettings: () => undefined,
      pickModel: () => this.fields.testModel?.focus.focus(),
    });
  }

  private stopTest(): void {
    const test = this.running;
    if (!test) return;
    test.controller.abort();
    this.finishTest(test);
  }

  private finishTest(test: RunningTest): void {
    this.running = null;
    this.discard(test.secretIds);
    this.resultEl.empty();
    for (const button of this.testButtons) button.setDisabled(false);
  }

  // ---------- Save ----------

  private async submit(): Promise<void> {
    if (this.saving) return;
    this.stopTest();
    this.showError(null);

    let prepared: { sub: C.Subscription; secretIds: string[] };
    try {
      prepared = this.prepare();
    } catch (error) {
      this.showError(error);
      return;
    }

    const { sub, secretIds } = prepared;
    this.saving = true;
    this.saveButton.setDisabled(true);
    try {
      await this.onSave(sub);
    } catch (error) {
      this.discard(secretIds);
      this.saving = false;
      const message = `The subscription was not saved: ${error instanceof Error ? error.message : String(error)}`;
      if (this.dismissed) {
        new Notice(message);
      } else {
        this.saveButton.setDisabled(false);
        this.showError(new FormError(message));
      }
      return;
    }
    const kept = new Set(secretIdsOf(sub));
    this.discard(secretIdsOf(this.original).filter((id) => !kept.has(id)));
    if (!this.dismissed) this.close();
  }

  /**
   * Checks the form, then stores typed keys under new IDs. Throws a FormError and leaves nothing
   * behind if a field is wrong or the keychain refuses a key.
   */
  private prepare(): { sub: C.Subscription; secretIds: string[] } {
    const { draft, original, fields } = this;
    const { kind } = draft;
    const http = isHttp(kind);
    const pending: { value: string; target: Target | undefined; assign(id: string): void }[] = [];

    const label = draft.label.trim();
    if (!label) throw new FormError('Enter a label.', fields.label);

    const sub: C.Subscription = {
      id: draft.id, kind, label, enabled: draft.enabled,
      env: [], extraArgs: http ? [] : [...draft.extraArgs],
      inheritApiKeyEnv: !http && draft.inheritApiKeyEnv, loadUserConfig: !http && draft.loadUserConfig,
      manualModels: [], models: structuredClone(original.models),
    };
    if (original.modelsFetchedAt !== undefined) sub.modelsFetchedAt = original.modelsFetchedAt;

    if (http) {
      const baseUrl = checkBaseUrl(kind, draft.baseUrl ?? '', fields.baseUrl);
      if (baseUrl) sub.baseUrl = baseUrl;
      const key = this.apiKey.trim();
      if (key) pending.push({ value: key, target: fields.apiKey, assign: (id) => { sub.apiKeySecretId = id; } });
      else if (original.apiKeySecretId && !this.clearKey) sub.apiKeySecretId = original.apiKeySecretId;
    } else {
      const binaryPath = checkPath(draft.binaryPath, fields.binaryPath);
      if (binaryPath) sub.binaryPath = binaryPath;
      else if (kind === 'custom-cli') throw new FormError('Enter the full path of the program to run.', fields.binaryPath);
      if (PROFILE_ENV_BY_KIND[kind]) {
        const profileHome = checkPath(draft.profileHome, fields.profileHome);
        if (profileHome) sub.profileHome = profileHome;
      }
      const profileName = draft.profileName?.trim();
      if (kind === 'codex' && profileName) sub.profileName = profileName;
      if (kind === 'custom-cli') sub.custom = this.checkCustom();
      for (const { entry, secret, target } of this.checkEnv()) {
        sub.env.push(entry);
        if (secret) pending.push({ value: secret, target, assign: (id) => { entry.secretId = id; } });
      }
    }
    sub.manualModels = this.checkModels();

    // Another account, binary or server has another model list.
    if ((['kind', 'binaryPath', 'profileHome', 'baseUrl'] as const).some((key) => (sub[key] ?? '') !== (original[key] ?? ''))) {
      sub.models = [];
      delete sub.modelsFetchedAt;
    }

    const secretIds: string[] = [];
    for (const { value, target, assign } of pending) {
      const id = newSecretId();
      secretIds.push(id);
      const result = this.host.secrets.set(id, value);
      if (!result.ok) {
        this.discard(secretIds);
        throw new FormError(result.message, target);
      }
      assign(id);
    }
    return { sub, secretIds };
  }

  private checkCustom(): C.CustomCliConfig {
    const { custom, fields } = this;
    if (custom.promptVia === 'file' && !custom.args.some((arg) => arg.includes('{{promptFile}}'))) {
      throw new FormError('Add {{promptFile}} to the arguments, or send the prompt through standard input.', fields.customArgs);
    }
    const config: C.CustomCliConfig = { args: [...custom.args], promptVia: custom.promptVia, output: custom.output };
    for (const key of ['textPath', 'reasoningPath', 'errorPath'] as const) {
      const path = custom[key]?.trim();
      if (path) config[key] = path;
    }
    if (config.output === 'ndjson') {
      if (!config.textPath) throw new FormError('Enter the text path for NDJSON output.', fields.textPath);
      config.textMode = custom.textMode ?? 'delta';
    }
    if (custom.modelsArgs?.length) config.modelsArgs = [...custom.modelsArgs];
    return config;
  }

  private checkEnv(): { entry: C.EnvVar; secret?: string; target: Target | undefined }[] {
    const seen = new Set<string>();
    return this.envRows.filter((row) => row.name.trim() || row.text || row.savedId).map((row) => {
      const { target } = row;
      const name = row.name.trim();
      if (!name) throw new FormError('Enter a name for this variable, or remove it.', target);
      if (/[=\s\0]/.test(name)) throw new FormError(`${name} is not a valid variable name. Remove spaces and equals signs.`, target);
      if (seen.has(name)) throw new FormError(`${name} is listed twice. Remove one of them.`, target);
      seen.add(name);
      if (!row.secret) return { entry: { name, value: row.text }, target };
      if (row.text) return { entry: { name }, secret: row.text, target };
      if (!row.savedId) throw new FormError(`Enter a value for ${name}, or remove it.`, target);
      return { entry: { name, secretId: row.savedId }, target };
    });
  }

  private checkModels(): C.ModelInfo[] {
    const seen = new Set<string>();
    return this.modelRows.filter((row) => row.model.id.trim() || row.model.label.trim() || row.context.trim()).map((row) => {
      const { target } = row;
      const id = row.model.id.trim();
      if (!id) throw new FormError('Enter an ID for this model, or remove it.', target);
      if (seen.has(id)) throw new FormError(`${id} is listed twice. Remove one of them.`, target);
      seen.add(id);
      const model: C.ModelInfo = { ...row.model, id, label: row.model.label.trim() || id };
      delete model.contextTokens;
      const context = row.context.trim();
      if (context) {
        if (!/^[1-9]\d{0,9}$/.test(context)) throw new FormError(`Enter the context tokens of ${id} as a whole number, such as 200000.`, target);
        model.contextTokens = Number(context);
      }
      return model;
    });
  }

  private discard(secretIds: string[]): void {
    for (const id of secretIds) this.host.secrets.remove(id);
  }

  /** Shows the error below its field, or above the buttons if it has none. */
  private showError(error: unknown): void {
    const { errorEl } = this;
    if (error === null) {
      errorEl.hide();
      errorEl.empty();
      return;
    }
    const target = error instanceof FormError ? error.target : undefined;
    if (target?.anchor.isConnected) target.anchor.after(errorEl);
    else this.footerEl.prepend(errorEl);
    errorEl.show();
    errorEl.setText(error instanceof Error ? error.message : String(error));
    target?.focus.focus();
  }
}

function labelBy(text: TextComponent | TextAreaComponent, setting: Setting): void {
  setting.nameEl.id ||= `side-ask-field-${++lastFieldId}`;
  text.inputEl.setAttribute('aria-labelledby', setting.nameEl.id);
}

function isHttp(kind: C.ProviderKind): boolean {
  return kind === 'ollama' || kind === 'openai-http' || kind === 'anthropic-http';
}

/** The child process gets no shell, so a leading ~ must be expanded here. */
function checkPath(raw: string | undefined, target: Target | undefined): string {
  let path = raw?.trim() ?? '';
  if (!path) return '';
  if (/^~(?=$|[\\/])/.test(path)) path = join(homedir(), path.slice(1));
  if (!isAbsolute(path)) throw new FormError('Enter a full path, such as one that starts with / or ~/.', target);
  return path;
}

function checkBaseUrl(kind: C.ProviderKind, raw: string, target: Target | undefined): string {
  const value = raw.trim();
  if (!value) {
    if (kind === 'ollama') return '';
    throw new FormError(`Enter the base URL, such as ${BASE_URL_EXAMPLE[kind]}.`, target);
  }
  const url = parseUrl(value);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new FormError('Enter a URL that starts with https:// or http://.', target);
  }
  // It would end up as plain text in data.json.
  if (url.username || url.password) throw new FormError('Remove the user name and password from the URL. Use the API key field.', target);
  return value;
}

function isRemoteHttp(raw: string): boolean {
  const url = parseUrl(raw.trim());
  if (url?.protocol !== 'http:') return false;
  return !/^(?:(?:.+\.)?localhost\.?|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname);
}

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}
