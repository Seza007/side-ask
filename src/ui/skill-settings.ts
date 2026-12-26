import { debounce, Notice, setIcon, Setting } from 'obsidian';
import type { ButtonComponent } from 'obsidian';
import type * as C from '../contracts';
import { MAX_SKILL_CHARS } from '../contracts';
import { parseSkillsFolder } from '../core/settings';
import { iconButton, setLabel } from './controls';
import { findSkills, starSkill } from './skill-menu';
import type { SideAskHost } from './view';

const NEW_SKILL = `---
name: New skill
description: Say in one sentence what it does and when to use it.
---

Write the instructions for the answer here. They are sent together with your question, the note and what you quoted.

- Say what the answer should contain, and in which order.
- Say how long it should be.
- Say what to leave out.
`;

interface Actions { save(): void; saveSoon(): void }

/** The part of the settings about skills: where they come from, and a list of all of them. */
export class SkillSettings {
  private readonly host: SideAskHost;
  private readonly actions: Actions;
  private readonly countEl: HTMLElement;
  private readonly searchEl: HTMLInputElement;
  private readonly rowsEl: HTMLElement;
  private skills: C.SkillInfo[] | null = null;                       // null while the first look runs
  private looks = 0;
  private readonly findSoon = debounce(() => void this.find(), 600, true);

  constructor(parent: HTMLElement, host: SideAskHost, actions: Actions) {
    this.host = host;
    this.actions = actions;
    new Setting(parent).setName('Skills').setDesc('Instructions for a certain kind of answer. Type / in the question box to use one.').setHeading();
    this.renderSources(parent);

    const library = parent.createDiv({ cls: 'side-ask-ui side-ask-library', attr: { role: 'group', 'aria-label': 'Skill library' } });
    const header = library.createDiv({ cls: 'side-ask-library-header' });
    const label = header.createEl('label', { cls: 'side-ask-library-label' });
    label.createSpan({ text: 'Search skills' });
    this.searchEl = label.createEl('input', { type: 'search', placeholder: 'Name, purpose or source', attr: { spellcheck: 'false' } });
    this.searchEl.addEventListener('input', () => this.render());
    const refresh = iconButton(header, 'refresh-cw', 'Look for skills again');
    refresh.addEventListener('click', () => void this.find());
    const create = header.createEl('button', { type: 'button', text: 'New skill' });
    create.addEventListener('click', () => void this.create(create));
    this.countEl = library.createDiv({ cls: 'side-ask-library-count', attr: { role: 'status' } });
    this.rowsEl = library.createDiv({ cls: 'side-ask-library-rows', attr: { role: 'list', 'aria-label': 'Skills' } });

    this.render();
    void this.find();
  }

  private renderSources(parent: HTMLElement): void {
    const { settings } = this.host;
    new Setting(parent).setName('Skills folder')
      .setDesc('A folder in this vault. Each note in it is a skill, and so is each folder with a SKILL.md.')
      .addText((text) => {
        text.setValue(settings.skillsFolder).setPlaceholder(parseSkillsFolder('')).onChange((value) => {
          settings.skillsFolder = parseSkillsFolder(value);
          this.actions.saveSoon();
          this.findSoon();
        });
        text.inputEl.spellcheck = false;
        text.inputEl.setAttribute('aria-label', 'Skills folder');
        // Shows what is used, for example the default after the field was cleared.
        text.inputEl.addEventListener('blur', () => text.setValue(settings.skillsFolder));
      });

    new Setting(parent).setName('Use skills of this computer')
      .setDesc('Also lists the skills of Claude Code, its plugins, Codex and ~/.agents. Side-Ask only reads their text. It runs no scripts.')
      .addToggle((toggle) => {
        toggle.setValue(settings.useLocalSkills).onChange((value) => {
          settings.useLocalSkills = value;
          this.actions.save();
          void this.find();
        });
        toggle.toggleEl.setAttribute('aria-label', 'Use skills of this computer');
      });
  }

  private async find(): Promise<void> {
    const look = ++this.looks;
    try {
      const skills = await this.host.skills.list();
      if (look !== this.looks) return;  // a setting changed meanwhile, and its own look brings the right list
      this.skills = skills;
      this.render();
    } catch (e) {
      if (look !== this.looks) return;
      console.error('Side-Ask: could not list the skills', e);
      this.countEl.setText('The skills could not be listed. Try again.');
    }
  }

  // ---------------------------------------------------------------------------------------- list

  private render(): void {
    const { skills, rowsEl, countEl } = this;
    rowsEl.replaceChildren();
    if (!skills) {
      countEl.setText('Looking for skills…');
      return;
    }
    const query = this.searchEl.value.trim();
    const found = findSkills(skills, query);
    const all = `${skills.length} ${skills.length === 1 ? 'skill' : 'skills'}`;
    countEl.setText(query ? `${found.length} of ${all}` : all);
    for (const skill of found) this.renderRow(skill);
    if (found.length === 0) this.renderNothing(query);
  }

  private renderRow(skill: C.SkillInfo): void {
    const { settings } = this.host;
    const row = this.rowsEl.createDiv({ cls: 'side-ask-library-row', attr: { role: 'listitem' } });
    const text = row.createDiv({ cls: 'side-ask-library-text' });
    const name = text.createDiv({ cls: 'side-ask-library-name', text: skill.name });
    name.createSpan({ cls: 'side-ask-badge', text: skill.source === 'vault' ? 'This vault' : skill.source === 'built-in' ? 'Built in' : skill.origin });
    if (skill.description) text.createDiv({ cls: 'side-ask-library-detail', text: skill.description });
    if (skill.chars > MAX_SKILL_CHARS) {
      text.createDiv({ cls: 'side-ask-library-detail', text: `Long: only the first ${MAX_SKILL_CHARS.toLocaleString()} characters are used.` });
    }

    const star = row.createEl('button', { cls: 'side-ask-picker-icon side-ask-picker-star', type: 'button' });
    setIcon(star, 'star');
    const update = (): void => {
      const isFavorite = settings.favoriteSkills.includes(skill.id);
      star.setAttribute('aria-pressed', String(isFavorite));
      setLabel(star, `Favorite ${skill.name}`);
    };
    star.addEventListener('click', () => {
      starSkill(settings, skill.id);
      update();
      this.actions.save();
    });
    update();
  }

  /** The built-in skills are always there, so an empty list is the result of a search. */
  private renderNothing(query: string): void {
    const empty = this.rowsEl.createDiv({ cls: 'side-ask-library-empty', attr: { role: 'listitem' } });
    empty.createDiv({ cls: 'side-ask-library-name', text: `No skill matches “${query}”` });
    empty.createDiv({ cls: 'side-ask-library-detail', text: 'Search for another word, or write a skill of your own.' });
    const clear = empty.createEl('button', { type: 'button', text: 'Clear search' });
    clear.addEventListener('click', () => {
      this.searchEl.value = '';
      this.render();
      this.searchEl.focus();
    });
  }

  // ------------------------------------------------------------------------------------- new skill

  /** Writes a note to start from into the skills folder, and shows it. */
  private async create(button: HTMLButtonElement): Promise<void> {
    const { app, settings } = this.host;
    const { vault, workspace } = app;
    const folder = settings.skillsFolder;
    button.disabled = true;
    try {
      if (!(await vault.adapter.exists(folder))) await vault.createFolder(folder);
      let path = `${folder}/New skill.md`;
      for (let n = 2; await vault.adapter.exists(path); n++) path = `${folder}/New skill ${n}.md`;
      const file = await vault.create(path, NEW_SKILL.replace('name: New skill', `name: ${path.slice(folder.length + 1, -3)}`));
      await workspace.getLeaf('tab').openFile(file);
      // Missing from obsidian.d.ts. The new note is behind the settings.
      (app as unknown as { setting?: { close(): void } }).setting?.close();
    } catch (e) {
      console.error('Side-Ask: could not create a skill', e);
      new Notice(`Could not create a skill in “${folder}”`);
    } finally {
      button.disabled = false;
    }
  }
}
