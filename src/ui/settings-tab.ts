import { ButtonComponent, debounce, Modal, Notice, PluginSettingTab, Setting } from 'obsidian';
import type { App, Plugin } from 'obsidian';
import { PROFILE_ENV_BY_KIND } from '../contracts';
import { agentNames, connection } from '../artifacts/connect';
import type * as C from '../contracts';
import { newSubscription } from '../core/settings';
import { getProvider } from '../providers/registry';
import { ConfirmModal, runAndClose } from './confirm';
import { renderErrorCard } from './error-card';
import { SkillSettings } from './skill-settings';
import { failedProbe, KIND_LABELS, probeSummary, secretIdsOf, SubscriptionModal } from './subscription-modal';
import type { SideAskHost } from './view';

// parseSettings enforces the same limits when it loads the file.
const MIN_BUDGET = 2000;
const MAX_BUDGET = 500000;
const MAX_INSTRUCTIONS = 8000;

export class SideAskSettingTab extends PluginSettingTab {
  private readonly host: SideAskHost & Plugin;
  private listEl!: HTMLElement;
  private defaultModelEl!: HTMLElement;

  /** Test results by subscription, for as long as the plugin runs. */
  private readonly results = new Map<string, C.ProbeResult>();
  private readonly tests = new Map<string, AbortController>();
  private readonly refreshing = new Set<string>();
  private readonly rowUpdaters = new Map<string, () => void>();
  private detection: AbortController | null = null;
  private readonly saveSoon = debounce(() => this.persist(), 500, true);

  constructor(host: SideAskHost & Plugin) {
    super(host.app, host);
    this.host = host;
  }

  override display(): void {
    const { containerEl } = this;
    this.stopJobs();
    containerEl.empty();
    containerEl.addClass('side-ask-settings');

    this.renderSubscriptionActions(containerEl);
    this.listEl = containerEl.createDiv({ cls: 'side-ask-subscription-list' });
    this.renderSubscriptions();

    new Setting(containerEl).setName('General').setHeading();
    this.defaultModelEl = containerEl.createDiv();
    this.renderDefaultModel();
    this.renderGeneral(containerEl);
    this.renderArtifacts(containerEl);
    new SkillSettings(containerEl, this.host, { save: () => void this.persist(), saveSoon: () => this.saveSoon() });
    this.renderStorage(containerEl);
  }

  override hide(): void {
    this.stopJobs();
    this.saveSoon.run();
    super.hide();
  }

  private stopJobs(): void {
    this.detection?.abort();
    this.detection = null;
    for (const controller of this.tests.values()) controller.abort();
    this.tests.clear();
  }

  // ---------- Subscriptions ----------

  private renderSubscriptionActions(parent: HTMLElement): void {
    new Setting(parent).setName('Subscriptions').setHeading();
    new Setting(parent)
      .setName('Add an account')
      .setDesc('Detection looks for installed CLIs, extra Codex homes and a local Ollama server. It adds nothing until you choose.')
      .addButton((button) => {
        button.setButtonText('Detect local CLIs').onClick(() => this.detect(button));
      })
      .addButton((button) => {
        button.setButtonText('Add subscription').setCta().onClick(() => this.editSubscription(newSubscription('claude', KIND_LABELS.claude)));
      });
  }

  private renderSubscriptions(): void {
    const { listEl } = this;
    const { subscriptions } = this.host.settings;
    listEl.empty();
    this.rowUpdaters.clear();
    if (subscriptions.length === 0) {
      listEl.createEl('p', { cls: 'side-ask-empty', text: 'No subscriptions yet. Detect local CLIs, or add one yourself.' });
    }
    for (const sub of subscriptions) this.renderSubscription(sub.id);
  }

  private renderSubscription(id: string): void {
    const sub = this.findSubscription(id);
    if (!sub) return;
    const itemEl = this.listEl.createDiv({ cls: 'side-ask-subscription' });
    const setting = new Setting(itemEl).setName(sub.label);
    setting.nameEl.createSpan({ cls: 'side-ask-badge', text: KIND_LABELS[sub.kind] });
    if (PROFILE_ENV_BY_KIND[sub.kind]?.experimental) {
      setting.nameEl.createSpan({
        cls: 'side-ask-badge side-ask-badge-warning', text: 'Experimental profile',
        title: 'Separate accounts for this CLI rely on a redirected home or data folder.',
      });
    }
    const statusEl = setting.descEl.createDiv({ cls: 'side-ask-status', attr: { role: 'status' } });
    const modelsEl = setting.descEl.createDiv({ cls: 'side-ask-status-detail' });
    const errorEl = itemEl.createDiv({ cls: 'side-ask-subscription-error' });

    let edit!: ButtonComponent, test!: ButtonComponent, refresh!: ButtonComponent, remove!: ButtonComponent;
    setting
      .addButton((button) => { edit = button.setButtonText('Edit').onClick(() => this.withSubscription(id, (live) => this.editSubscription(live))); })
      .addButton((button) => { test = button.onClick(() => this.testSubscription(id)); })
      .addButton((button) => { refresh = button.onClick(() => this.refreshModels(id)); })
      .addButton((button) => { remove = button.setButtonText('Remove').setWarning().onClick(() => this.withSubscription(id, (live) => this.confirmRemove(live))); })
      .addToggle((toggle) => {
        toggle.setValue(sub.enabled).onChange((enabled) => this.withSubscription(id, (live) => {
          live.enabled = enabled;
          this.renderDefaultModel();
          void this.persist();
        }));
        toggle.toggleEl.setAttribute('aria-label', `Enable ${sub.label}`);
      });

    // Buttons stay in place during a test or refresh, so that keyboard focus is not lost.
    const update = (): void => {
      const live = this.findSubscription(id);
      if (!live) return;
      const isTesting = this.tests.has(id);
      const isRefreshing = this.refreshing.has(id);
      const result = this.results.get(id);

      statusEl.setText(isTesting ? 'Testing…' : result ? (result.ok ? probeSummary(live.kind, result) : 'Test failed') : 'Not tested');
      statusEl.toggleClass('side-ask-status-ok', !isTesting && result?.ok === true);
      statusEl.toggleClass('side-ask-status-error', !isTesting && result?.ok === false);
      const count = modelsOf(live).length;
      modelsEl.setText(isRefreshing ? 'Loading models…' : count === 0 ? 'No models yet. Refresh to load them.' : `${count} ${count === 1 ? 'model' : 'models'}`);

      errorEl.empty();
      if (!isTesting && result && !result.ok) this.renderTestError(errorEl, live, result);

      test.setButtonText(isTesting ? 'Stop test' : 'Test');
      refresh.setButtonText(isRefreshing ? 'Refreshing…' : 'Refresh models').setDisabled(isRefreshing);
      // A refresh writes to the subscription when it ends.
      edit.setDisabled(isRefreshing);
      remove.setDisabled(isRefreshing);
    };
    this.rowUpdaters.set(id, update);
    update();
  }

  private renderTestError(el: HTMLElement, sub: C.Subscription, result: C.ProbeResult): void {
    const error: C.SideAskError = { ...(result.error ?? { code: 'unknown', message: probeSummary(sub.kind, result) }) };
    const { action } = error.fix ?? {};
    if (action === 'open-settings' || action === 'pick-model') error.fix = { ...error.fix, label: 'Edit subscription', action };
    const edit = (): void => this.withSubscription(sub.id, (live) => this.editSubscription(live));
    renderErrorCard(el, error, { retry: () => void this.testSubscription(sub.id), openSettings: edit, pickModel: edit });
  }

  private async testSubscription(id: string): Promise<void> {
    const running = this.tests.get(id);
    if (running) {
      running.abort();
      this.tests.delete(id);
      this.rowUpdaters.get(id)?.();
      return;
    }
    const sub = this.findSubscription(id);
    if (!sub) return;
    const controller = new AbortController();
    this.tests.set(id, controller);
    this.results.delete(id);
    this.rowUpdaters.get(id)?.();

    let result: C.ProbeResult;
    try {
      result = await this.host.probe(sub, controller.signal);
    } catch (error) {
      result = failedProbe(error);
    }
    if (this.tests.get(id) !== controller) return;  // stopped, or replaced by a newer test
    this.tests.delete(id);
    this.results.set(id, result);
    this.rowUpdaters.get(id)?.();
  }

  private async refreshModels(id: string): Promise<void> {
    if (this.refreshing.has(id)) return;
    this.refreshing.add(id);
    this.rowUpdaters.get(id)?.();
    try {
      await this.host.refreshModels(id);
    } catch (error) {
      new Notice(`The models could not be loaded: ${failedProbe(error).error?.message}`);
    } finally {
      this.refreshing.delete(id);
      this.rowUpdaters.get(id)?.();
      this.renderDefaultModel();
    }
  }

  private editSubscription(sub: C.Subscription): void {
    new SubscriptionModal(this.host, sub, async (saved) => {
      const { subscriptions } = this.host.settings;
      const exists = subscriptions.some((other) => other.id === saved.id);
      await this.replaceSubscriptions(exists
        ? subscriptions.map((other) => (other.id === saved.id ? saved : other))
        : [...subscriptions, saved]);
      this.forget(saved.id);
      this.renderSubscriptions();
      this.renderDefaultModel();
      if (!exists) void this.refreshModels(saved.id);
    }).open();
  }

  private confirmRemove(sub: C.Subscription): void {
    new ConfirmModal(this.app, {
      title: `Remove ${sub.label}?`,
      body: 'This deletes the subscription and its saved keys from Side-Ask. Your side questions and the CLI’s own sign-in stay. You cannot undo this.',
      action: 'Remove subscription',
      typed: sub.label,
      onConfirm: () => this.removeSubscription(sub),
    }).open();
  }

  /** Clears the keys first: if saving then fails, no key is left behind without an owner. */
  private async removeSubscription(sub: C.Subscription): Promise<void> {
    const { settings, secrets } = this.host;
    this.forget(sub.id);
    for (const id of secretIdsOf(sub)) secrets.remove(id);
    settings.subscriptions = settings.subscriptions.filter((other) => other.id !== sub.id);

    const isLive = (ref: C.ModelRef): boolean => settings.subscriptions.some((other) => other.id === ref.subscriptionId);
    if (settings.defaultModel && !isLive(settings.defaultModel)) delete settings.defaultModel;
    if (settings.pictureReader && !isLive(settings.pictureReader)) delete settings.pictureReader;
    if (settings.artifactModel && !isLive(settings.artifactModel)) delete settings.artifactModel;
    settings.favorites = settings.favorites.filter(isLive);
    settings.recents = settings.recents.filter(isLive);

    this.renderSubscriptions();
    this.renderDefaultModel();
    await this.host.saveSettings();
  }

  private async detect(button: ButtonComponent): Promise<void> {
    if (this.detection) {
      this.detection.abort();
      this.detection = null;
      button.setButtonText('Detect local CLIs');
      return;
    }
    const controller = new AbortController();
    this.detection = controller;
    button.setButtonText('Stop detecting');
    try {
      const found = await this.host.detect(controller.signal);
      if (this.detection !== controller) return;
      if (found.length === 0) new Notice('No CLI or local server was found. Add a subscription and set its binary path.');
      else new DetectModal(this.app, found, (chosen) => this.addDetected(chosen)).open();
    } catch (error) {
      if (this.detection === controller) new Notice(`Detection failed: ${failedProbe(error).error?.message}`);
    } finally {
      if (this.detection === controller) {
        this.detection = null;
        button.setButtonText('Detect local CLIs');
      }
    }
  }

  private async addDetected(chosen: C.DetectedSubscription[]): Promise<void> {
    const added = chosen.map((item) => {
      const sub = newSubscription(item.kind, item.suggestedLabel);
      if (item.binaryPath) sub.binaryPath = item.binaryPath;
      if (item.profileHome) sub.profileHome = item.profileHome;
      return { sub, probe: item.probe };
    });
    await this.replaceSubscriptions([...this.host.settings.subscriptions, ...added.map(({ sub }) => sub)]);
    for (const { sub, probe } of added) this.results.set(sub.id, probe);
    this.renderSubscriptions();
    this.renderDefaultModel();
    for (const { sub } of added) void this.refreshModels(sub.id);
  }

  // ---------- General ----------

  private renderDefaultModel(): void {
    this.defaultModelEl.empty();
    this.renderModelSetting('defaultModel', 'Default model',
      'Used for a new side question. Automatic takes your first favorite, then the first available model.', () => true);
    this.renderModelSetting('pictureReader', 'Picture reader',
      'Describes your pictures for a model that cannot see them. It gets the pictures and your question, not the note. Automatic takes your default model, a favorite or a recent one if it can see, then the first that can.',
      ({ kind }) => getProvider(kind).takesImages === true);
    this.renderModelSetting('artifactModel', 'Model for artifacts',
      'Writes new ones, and answers on the pages of those that no model has yet. Automatic takes the same as for a new side question.', () => true);
  }

  private renderModelSetting(key: 'defaultModel' | 'pictureReader' | 'artifactModel', name: string, desc: string, isOffered: (sub: C.Subscription) => boolean): void {
    const { settings } = this.host;
    new Setting(this.defaultModelEl)
      .setName(name)
      .setDesc(desc)
      .addDropdown((dropdown) => {
        const { selectEl } = dropdown;
        const refs: C.ModelRef[] = [];
        const addModel = (parent: HTMLElement, ref: C.ModelRef, text: string): void => {
          parent.createEl('option', { text, value: String(refs.push(ref) - 1) });
        };
        dropdown.addOption('', 'Automatic');

        const enabled = settings.subscriptions.filter((sub) => sub.enabled && isOffered(sub));
        for (const sub of enabled) {
          const models = modelsOf(sub);
          if (models.length === 0) continue;
          const twins = enabled.filter((other) => other.label === sub.label);
          const label = twins.length > 1 ? `${sub.label} (${twins.indexOf(sub) + 1})` : sub.label;
          const group = selectEl.createEl('optgroup', { attr: { label } });
          for (const model of models) addModel(group, { subscriptionId: sub.id, modelId: model.id }, model.label || model.id);
        }

        const current = settings[key];
        const indexOfCurrent = (): number => refs.findIndex((ref) => ref.subscriptionId === current?.subscriptionId && ref.modelId === current.modelId);
        if (current && indexOfCurrent() < 0) addModel(selectEl, current, `${current.modelId} (not available)`);

        dropdown.setValue(current ? String(indexOfCurrent()) : '').onChange((value) => {
          const ref = value === '' ? undefined : refs[Number(value)];
          if (ref) settings[key] = ref;
          else delete settings[key];
          void this.persist();
        });
        selectEl.setAttribute('aria-label', name);
      });
  }

  private renderGeneral(parent: HTMLElement): void {
    const { settings } = this.host;

    new Setting(parent).setName('Glass effects').setDesc('The header, the question box and the menus let what is behind them shine through. Turn this off for solid surfaces.').addToggle((toggle) => {
      toggle.setValue(settings.glass).onChange((value) => {
        settings.glass = value;
        void this.persist();
      });
      toggle.toggleEl.setAttribute('aria-label', 'Glass effects');
    });

    new Setting(parent).setName('Follow active note').setDesc('The panel switches to the note you open. A pinned note stays.').addToggle((toggle) => {
      toggle.setValue(settings.followActiveDoc).onChange((value) => {
        settings.followActiveDoc = value;
        void this.persist();
      });
      toggle.toggleEl.setAttribute('aria-label', 'Follow active note');
    });

    new Setting(parent).setName('Open automatically in new windows').setDesc('A note that you move to a new window gets its own Side-Ask panel next to it.').addToggle((toggle) => {
      toggle.setValue(settings.openInPopoutWindows).onChange((value) => {
        settings.openInPopoutWindows = value;
        void this.persist();
      });
      toggle.toggleEl.setAttribute('aria-label', 'Open automatically in new windows');
    });

    this.renderBudget(parent, 'contextTokenBudget', 'Context budget',
      'Most tokens of note text and chat history to send with a question. A longer note is cut around your selection or cursor.');
    this.renderBudget(parent, 'filesTokenBudget', 'Budget for files and sources',
      'Most tokens of attached files and sources to send with a question. If they are longer, the parts that fit the question best are sent. Every question sends them again, so more also uses more of your limit.');

    new Setting(parent).setName('Include frontmatter').setDesc('Sends the properties at the top of a note along with its text.').addToggle((toggle) => {
      toggle.setValue(settings.includeFrontmatter).onChange((value) => {
        settings.includeFrontmatter = value;
        void this.persist();
      });
      toggle.toggleEl.setAttribute('aria-label', 'Include frontmatter');
    });

    const instructions = new Setting(parent).setName('Custom instructions')
      .setDesc('Added to every question. CLIs may receive them as an argument, which other users of this computer can read. Do not put secrets here.')
      .setClass('side-ask-lines-setting');
    const counter = instructions.descEl.createDiv({ cls: 'side-ask-counter' });
    const count = (): void => counter.setText(`${settings.customInstructions.length} / ${MAX_INSTRUCTIONS} characters`);
    count();
    instructions.addTextArea((text) => {
      text.setPlaceholder('Answer in short paragraphs.').setValue(settings.customInstructions).onChange((value) => {
        settings.customInstructions = value.slice(0, MAX_INSTRUCTIONS);
        count();
        this.saveSoon();
      });
      text.inputEl.maxLength = MAX_INSTRUCTIONS;
      text.inputEl.rows = 5;
      text.inputEl.setAttribute('aria-label', 'Custom instructions');
    });

    new Setting(parent).setName('Extra PATH folders')
      .setDesc('One full path per line. Searched first when Side-Ask looks for a CLI, and passed on to it.')
      .setClass('side-ask-lines-setting')
      .addTextArea((text) => {
        text.setPlaceholder('/opt/tools/bin').setValue(settings.extraPathDirs.join('\n')).onChange((value) => {
          settings.extraPathDirs = value.split('\n').map((line) => line.trim()).filter(Boolean);
          this.saveSoon();
        });
        text.inputEl.rows = 3;
        text.inputEl.spellcheck = false;
        text.inputEl.setAttribute('aria-label', 'Extra PATH folders');
      });
  }

  private renderArtifacts(parent: HTMLElement): void {
    const { desk, settings } = this.host;
    if (!desk) return;
    new Setting(parent).setName('Artifacts').setHeading();
    new Setting(parent).setName('Open what agents make')
      .setDesc('Slides, documents and pages that an agent outside of Obsidian has just made open next to your note. The focus stays where you are.')
      .addToggle((toggle) => {
        toggle.setValue(settings.openNewArtifacts).onChange((value) => {
          settings.openNewArtifacts = value;
          void this.persist();
        });
        toggle.toggleEl.setAttribute('aria-label', 'Open what agents make');
      });

    const { launcher } = desk;
    const connect = new Setting(parent).setName('Give an agent the Artifact tool');
    if (!launcher && desk.artifacts.state !== 'missing') {
      connect.setDesc('Node.js 22.18 or newer was not found. Install it, or add its folder to "Extra PATH folders" above, then open these settings again.');
      return;
    }
    if (!launcher) {
      connect.setDesc('Any agent that takes MCP servers can make and change the same slides, documents and pages. Install the editor first.')
        .addButton((button) => button.setButtonText('Open artifacts').onClick(() => {
          (this.app as unknown as { setting?: { close(): void } }).setting?.close();         // missing from obsidian.d.ts
          desk.openLibrary(window).catch((e: unknown) => console.error('Side-Ask: could not open the slides and documents', e));
        }));
      return;
    }
    connect.setDesc('Any agent that takes MCP servers can make and change the same slides, documents and pages. ');
    const how = connect.descEl.createSpan();
    const code = connect.descEl.createEl('pre', { cls: 'side-ask-connect', attr: { tabindex: '0' } });
    let agent = 'claude';
    let copy: ButtonComponent;
    const show = (): void => {
      const { text, isCommand } = connection(agent, launcher, process.platform);
      code.setText(text);
      how.setText(isCommand ? 'Run the command once in a terminal, then start the agent again.' : 'Add the entry to the MCP settings file of the agent, for Cursor ~/.cursor/mcp.json, then start the agent again.');
      copy.setButtonText(isCommand ? 'Copy command' : 'Copy entry');
    };
    connect.addDropdown((dropdown) => {
      dropdown.addOptions(agentNames()).setValue(agent).onChange((value) => { agent = value; show(); });
      dropdown.selectEl.setAttribute('aria-label', 'Agent');
    }).addButton((button) => {
      copy = button.onClick(() => {
        const { clipboard } = button.buttonEl.win.navigator;
        clipboard.writeText(code.textContent ?? '').then(() => button.setButtonText('Copied'), () => button.setButtonText('Copy failed'));
      });
    });
    show();
  }

  private renderStorage(parent: HTMLElement): void {
    new Setting(parent).setName('Storage').setHeading();
    new Setting(parent).setName('Side questions of deleted notes')
      .setDesc('Side questions stay on disk after you delete their note.')
      .addButton((button) => {
        button.setButtonText('Delete side questions').setWarning().onClick(() => this.confirmDeleteOrphaned());
      });
  }

  private renderBudget(parent: HTMLElement, key: 'contextTokenBudget' | 'filesTokenBudget', name: string, desc: string): void {
    const { settings } = this.host;
    const setting = new Setting(parent).setName(name).setDesc(desc);
    const errorEl = setting.descEl.createDiv({ cls: 'side-ask-field-error', attr: { role: 'alert' } });
    errorEl.hide();
    setting.addText((text) => {
      const { inputEl } = text;
      const parse = (value: string): number | null => {
        const budget = /^\d{1,9}$/.test(value.trim()) ? Number(value) : NaN;
        return budget >= MIN_BUDGET && budget <= MAX_BUDGET ? budget : null;
      };
      const showError = (isInvalid: boolean): void => {
        errorEl.setText(isInvalid ? `Enter a whole number from ${MIN_BUDGET} to ${MAX_BUDGET}. Still using ${settings[key]}.` : '');
        errorEl.toggle(isInvalid);
        inputEl.setAttribute('aria-invalid', String(isInvalid));
      };
      text.setValue(String(settings[key])).onChange((value) => {
        showError(false);
        const budget = parse(value);
        if (budget === null) return;
        settings[key] = budget;
        this.saveSoon();
      });
      inputEl.inputMode = 'numeric';
      inputEl.setAttribute('aria-label', `${name} in tokens`);
      inputEl.addEventListener('blur', () => showError(parse(inputEl.value) === null));
    });
  }

  private confirmDeleteOrphaned(): void {
    const { vault } = this.app;
    const count = vault.getFiles().length;
    new ConfirmModal(this.app, {
      title: 'Delete side questions of deleted notes?',
      body: `This deletes every side question whose note is no longer in this vault. Those about the ${count} ${count === 1 ? 'file' : 'files'} in the vault stay, and so do those without a note. You cannot undo this.`,
      action: 'Delete side questions',
      onConfirm: async () => {
        // '' is the path of threads that were started without a note. They have no note to lose.
        const existing = new Set(['', ...vault.getFiles().map((file) => file.path)]);
        const deleted = await this.host.store.deleteOrphaned(existing);
        await this.host.deleteOrphanedSources(existing);
        new Notice(deleted === 0 ? 'No side questions of deleted notes were found' : `Deleted ${deleted} side ${deleted === 1 ? 'question' : 'questions'} of deleted notes`);
      },
    }).open();
  }

  // ---------- Shared ----------

  private findSubscription(id: string): C.Subscription | undefined {
    return this.host.settings.subscriptions.find((sub) => sub.id === id);
  }

  /** Looks the subscription up again, because a refresh may have replaced the object. */
  private withSubscription(id: string, run: (sub: C.Subscription) => void): void {
    const sub = this.findSubscription(id);
    if (sub) run(sub);
  }

  /** Drops the test of a subscription that was changed or removed. */
  private forget(id: string): void {
    this.tests.get(id)?.abort();
    this.tests.delete(id);
    this.results.delete(id);
  }

  private async replaceSubscriptions(next: C.Subscription[]): Promise<void> {
    const { settings } = this.host;
    const before = settings.subscriptions;
    settings.subscriptions = next;
    try {
      await this.host.saveSettings();
    } catch (error) {
      settings.subscriptions = before;
      throw error;
    }
  }

  private async persist(): Promise<void> {
    try {
      await this.host.saveSettings();
    } catch (error) {
      new Notice(`Side-Ask could not save its settings: ${failedProbe(error).error?.message}`);
    }
  }
}

function modelsOf(sub: C.Subscription): C.ModelInfo[] {
  const seen = new Set<string>();
  return [...sub.models, ...sub.manualModels].filter((model) => !seen.has(model.id) && seen.add(model.id));
}

class DetectModal extends Modal {
  private readonly found: C.DetectedSubscription[];
  private readonly onAdd: (chosen: C.DetectedSubscription[]) => Promise<void>;

  constructor(app: App, found: C.DetectedSubscription[], onAdd: (chosen: C.DetectedSubscription[]) => Promise<void>) {
    super(app);
    this.found = found;
    this.onAdd = onAdd;
  }

  override onOpen(): void {
    const { contentEl, found } = this;
    this.setTitle('Detected subscriptions');
    this.modalEl.addClass('side-ask-modal');
    contentEl.createEl('p', { text: 'Choose what to add. You can change the names later.' });

    // Preselect only what works now.
    const chosen = new Set(found.filter((item) => item.probe.ok && !item.alreadyAdded));
    const list = contentEl.createDiv({ cls: 'side-ask-detect-list' });
    for (const item of found) {
      const row = list.createEl('label', { cls: 'side-ask-detect-item' });
      const box = row.createEl('input', { type: 'checkbox' });
      box.checked = chosen.has(item);
      box.disabled = item.alreadyAdded;
      box.addEventListener('change', () => {
        if (box.checked) chosen.add(item);
        else chosen.delete(item);
        update();
      });

      const text = row.createSpan({ cls: 'side-ask-detect-text' });
      const name = text.createSpan({ cls: 'side-ask-detect-name', text: item.suggestedLabel });
      name.createSpan({ cls: 'side-ask-badge', text: KIND_LABELS[item.kind] });
      if (item.alreadyAdded) name.createSpan({ cls: 'side-ask-badge', text: 'Already added' });
      text.createSpan({
        cls: `side-ask-status ${item.probe.ok ? 'side-ask-status-ok' : 'side-ask-status-error'}`,
        text: probeSummary(item.kind, item.probe),
      });
      for (const path of [item.binaryPath, item.profileHome]) {
        if (path) text.createSpan({ cls: 'side-ask-status-detail', text: path });
      }
    }

    const errorEl = contentEl.createEl('p', { cls: 'side-ask-field-error', attr: { role: 'alert' } });
    const actions = contentEl.createDiv({ cls: 'side-ask-modal-actions' });
    new ButtonComponent(actions).setButtonText('Cancel').onClick(() => this.close());
    const add = new ButtonComponent(actions).setCta()
      .onClick(() => runAndClose(this, add, errorEl, () => this.onAdd(found.filter((item) => chosen.has(item)))));
    const update = (): void => {
      add.setButtonText(chosen.size === 1 ? 'Add 1 subscription' : `Add ${chosen.size} subscriptions`).setDisabled(chosen.size === 0);
    };
    update();
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
