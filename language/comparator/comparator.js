/*!
 * @file        language/comparator/comparator.js
 * @description Page controller: pack and version controls, filters, row actions, LLM tools and export
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const Rules = globalThis.PackRules;
  const Core = globalThis.ComparatorCore;
  const Sources = globalThis.ComparatorSources;
  const Target = globalThis.ComparatorTarget;
  const Grid = globalThis.ComparatorGrid;
  const Tools = globalThis.ComparatorTools;

  const PROBLEM_TEXT = {
    notText: () => 'Not text: a string, or a plural object.',
    plural: () => 'Not a plural object: zero, one, two, few, many or other, each a string, other required.',
    pluralNoCount: () => 'A plural object needs {count} in the English text.',
    empty: () => 'Empty: no translation. Export leaves the key out, and the app shows English.',
    tokens: problem => `Keep exactly these tokens: ${problem.expected.join(' ')}`,
    slots: problem => `Keep these tags: ${problem.expected.map(slot => (slot.endsWith('/') ? `<${slot}>` : `<${slot}>…</${slot}>`)).join(' ')}`
  };

  // Filter values that earlier versions of the page wrote into shared links
  const FILTER_ALIASES = { warnings: 'invalid', 'missing-left': 'orphans', 'en-changed': 'stale' };

  function ensureOption(select, value, label = value) {
    if (![...select.options].some(o => o.value === value)) select.add(new Option(label, value));
  }

  function textDirection(locale) {
    try {
      const info = new Intl.Locale(locale);
      const text = typeof info.getTextInfo === 'function' ? info.getTextInfo() : info.textInfo;
      if (text && text.direction) return text.direction;
    } catch {
      // Not a tag Intl reads: the language list below decides
    }
    return /^(?:ar|he|fa|ur|yi|ps|sd|ug|dv|ckb)(?:-|$)/i.test(locale) ? 'rtl' : 'ltr';
  }

  function emptySide() {
    return {
      pack: '',
      version: 'current',
      data: {},
      locale: 'en',
      dir: 'ltr',
      flat: {},
      segments: new Map(),
      tracking: Core.readTracking(null),
      isEnglish: true
    };
  }

  class I18nComparator {
    constructor() {
      this.sources = new Sources();
      this.target = new Target();
      this.enData = {};
      this.schema = { flat: {}, segments: new Map() };
      this.left = emptySide();
      this.leftPack = 'en.json';
      this.leftVersion = 'current';
      this.rightPack = '';
      this.rightVersion = 'current';
      this.keys = [];
      this.selectedKey = null;
      this.renameMap = new Map();
      this.renameMissingKeys = [];
      this.summary = null;
      this.lastModalTrigger = null;
      this.dom = {};
      this.cacheDom();
      this.tools = new Tools(this);
      this.grid = new Grid({
        tbody: this.dom.gridBody,
        onSelectRow: key => this.selectRow(key),
        onEditValue: (key, val) => this.rowAction(key, () => this.target.setValue(key, val)),
        onSetFlag: (key, flag) => this.rowAction(key, () => this.target.setFlag(key, flag)),
        onRevertKey: key => this.rowAction(key, () => this.target.revert(key), true),
        onCopyLeft: key => this.copyLeft(key),
        onDeleteKey: key => this.rowAction(key, () => this.target.removeKeys([key]), true),
        onHealKey: key => this.rowAction(key, () => this.target.heal(key)),
        onKeepConflict: key => this.rowAction(key, () => this.target.keepConflict(key)),
        onMoveOrphan: (from, to) => this.moveOrphan(from, to),
        onValidate: (en, val) => this.validate(en, val),
        newValueFor: key => this.newValueFor(key)
      });
      this.bindEvents();
      this.init();
    }

    cacheDom() {
      const ids = {
        filterMode: 'filter-mode',
        filterSets: 'filter-sets',
        searchInput: 'search-input',
        btnUndoSet: 'btn-undo-set',
        btnPruneOrphans: 'btn-prune-orphans',
        btnExportDiff: 'btn-export-diff',
        btnExportFull: 'btn-export-full',
        btnTools: 'btn-tools',
        btnHelp: 'btn-help',
        messageBar: 'error-bar',
        colKeyStatus: 'col-key-status',
        zoneLeft: 'zone-left',
        selLeft: 'sel-left',
        selLeftVer: 'sel-left-ver',
        btnComparePrev: 'btn-compare-prev',
        fileLeft: 'file-left',
        zoneRight: 'zone-right',
        selRight: 'sel-right',
        selRightVer: 'sel-right-ver',
        rightModeBadge: 'right-mode-badge',
        fileRight: 'file-right',
        btnNewPack: 'btn-new-pack',
        gridBody: 'grid-body',
        stats: 'stats',
        modalTools: 'modal-tools',
        modalToolsClose: 'modal-tools-close',
        chkLlmMissing: 'chk-llm-missing',
        chkLlmInvalid: 'chk-llm-invalid',
        chkLlmStale: 'chk-llm-stale',
        chkLlmUnreviewed: 'chk-llm-unreviewed',
        chkLlmOrphans: 'chk-llm-orphans',
        btnLlmPrepare: 'btn-llm-prepare',
        llmBatch: 'llm-batch',
        txtLlmPatch: 'txt-llm-patch',
        btnLlmLoad: 'btn-llm-load',
        fileLlmPatch: 'file-llm-patch',
        btnLlmPreview: 'btn-llm-preview',
        chkPatchMergeFlags: 'chk-patch-merge-flags',
        chkPatchSkipEnglish: 'chk-patch-skip-english',
        patchPreview: 'patch-preview',
        btnLlmConfirm: 'btn-llm-confirm',
        btnLlmRetry: 'btn-llm-retry',
        btnStampSource: 'btn-stamp-source',
        btnDiscardDraft: 'btn-discard-draft',
        modalWelcome: 'modal-welcome',
        modalWelcomeClose: 'modal-welcome-close'
      };
      for (const [name, id] of Object.entries(ids)) {
        this.dom[name] = document.getElementById(id);
        if (!this.dom[name]) throw new Error(`comparator: #${id} missing from index.html`);
      }
    }

    bindEvents() {
      const d = this.dom;
      d.selLeft.addEventListener('change', () => this.onPackChange('left'));
      d.selRight.addEventListener('change', () => this.onPackChange('right'));
      d.selLeftVer.addEventListener('change', () => this.onVersionChange('left'));
      d.selRightVer.addEventListener('change', () => this.onVersionChange('right'));
      d.btnComparePrev.addEventListener('click', () => this.comparePrevious());
      d.btnNewPack.addEventListener('click', () => this.createLanguage());
      for (const [input, zone, side] of [[d.fileLeft, d.zoneLeft, 'left'], [d.fileRight, d.zoneRight, 'right']]) {
        input.addEventListener('change', (e) => {
          const file = e.target.files[0];
          e.target.value = '';
          if (file) this.loadLocalFile(file, side);
        });
        zone.addEventListener('dragenter', (e) => {
          e.preventDefault();
          zone.classList.add('drop-active');
        });
        zone.addEventListener('dragover', (e) => e.preventDefault());
        zone.addEventListener('dragleave', (e) => {
          if (!zone.contains(e.relatedTarget)) zone.classList.remove('drop-active');
        });
        zone.addEventListener('drop', (e) => {
          e.preventDefault();
          zone.classList.remove('drop-active');
          const file = e.dataTransfer && e.dataTransfer.files[0];
          if (file) this.loadLocalFile(file, side);
        });
      }

      d.filterMode.addEventListener('change', () => {
        this.syncUrl();
        this.render();
      });
      let searchTimer = null;
      d.searchInput.addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => this.render(), 150);
      });
      d.btnUndoSet.addEventListener('click', () => this.undoChangeSet());
      d.btnPruneOrphans.addEventListener('click', () => this.pruneOrphans());
      d.btnExportFull.addEventListener('click', () => this.exportPack(false));
      d.btnExportDiff.addEventListener('click', () => this.exportPack(true));

      d.btnTools.addEventListener('click', () => this.showModal(d.modalTools, true));
      d.modalToolsClose.addEventListener('click', () => this.showModal(d.modalTools, false));
      d.btnHelp.addEventListener('click', () => this.showModal(d.modalWelcome, true));
      d.modalWelcomeClose.addEventListener('click', () => this.showModal(d.modalWelcome, false));
      for (const modal of [d.modalTools, d.modalWelcome]) {
        modal.addEventListener('click', (e) => {
          if (e.target === modal) this.showModal(modal, false);
        });
      }

      d.btnStampSource.addEventListener('click', () => this.stampFromSource());
      d.btnDiscardDraft.addEventListener('click', () => this.discardDraft());

      window.addEventListener('keydown', (e) => this.handleKeyboard(e));
      window.addEventListener('mousemove', () => document.body.classList.remove('is-keyboard-nav'), { passive: true });
      // A draft the browser refused to store lives only in this page
      window.addEventListener('beforeunload', (e) => {
        if (!this.target.saveFailed || !this.target.modified.size) return;
        e.preventDefault();
        e.returnValue = '';
      });
    }

    async init() {
      if (!Core.storage.get('i18n_comparator_welcome_seen')) this.showModal(this.dom.modalWelcome, true);
      const shipped = this.sources.shippedPacks();
      if (shipped) {
        for (const pack of shipped) {
          ensureOption(this.dom.selLeft, pack.file);
          ensureOption(this.dom.selRight, pack.file);
        }
      }
      for (const key of this.sources.restoreLocalPacks()) ensureOption(this.dom.selRight, key, `${key.slice(6)} (local)`);

      const params = new URLSearchParams(window.location.search);
      this.leftPack = this.packParam(params.get('left'), this.dom.selLeft, 'en.json');
      this.leftVersion = params.get('leftVer') || 'current';
      this.rightPack = this.packParam(params.get('right'), this.dom.selRight, this.defaultTargetPack(shipped));
      this.rightVersion = params.get('rightVer') || 'current';
      const filterParam = params.get('filter');
      const filter = FILTER_ALIASES[filterParam] || filterParam;
      this.selectedKey = params.get('key') || null;
      this.dom.selLeft.value = this.leftPack;
      this.dom.selRight.value = this.rightPack;
      this.populateVersions();

      await this.loadSchema();
      await Promise.all([this.loadSide('left'), this.loadSide('right')]);
      this.refreshChangeFilter();
      if (filter && [...this.dom.filterMode.options].some(o => o.value === filter)) this.dom.filterMode.value = filter;
      this.rebuild(Boolean(this.selectedKey));
      this.hydrateCommits();
    }

    packParam(raw, select, fallback) {
      if (!raw || !/^[\w-]+\.json$/i.test(raw)) return fallback;
      ensureOption(select, raw);
      return raw;
    }

    defaultTargetPack(shipped) {
      const listed = shipped && shipped.find(p => p.locale !== 'en' && p.listed);
      if (listed) return listed.file;
      const first = [...this.dom.selRight.options].find(o => o.value !== 'en.json' && !o.value.startsWith('local:'));
      return first ? first.value : 'en.json';
    }

    /** Current en.json: the schema every pack is checked, ordered and stamped against. */
    async loadSchema() {
      try {
        this.enData = await this.sources.fetchPack('en.json', 'current');
      } catch (err) {
        this.enData = {};
        this.showMessage(`${err.message} Without en.json nothing can be checked: serve the repository to load it.`, 'error');
      }
      const segments = new Map();
      this.schema = { flat: Core.flatten(this.enData, segments), segments };
      this.target.setSchema(this.schema.flat, segments);
    }

    trackingOf(data, locale, isLocal, version) {
      if (Core.isObject(data._tracking)) return Core.readTracking(data._tracking);
      if (!isLocal && version === 'current' && locale !== 'en') return Core.readTracking(this.sources.embeddedTracking(locale));
      return Core.readTracking(null);
    }

    async loadSide(side) {
      const pack = side === 'left' ? this.leftPack : this.rightPack;
      const version = side === 'left' ? this.leftVersion : this.rightVersion;
      let data = {};
      if (pack === 'en.json' && version === 'current') {
        data = this.enData;
      } else {
        try {
          data = await this.sources.fetchPack(pack, version);
        } catch (err) {
          this.showMessage(err.message, 'error');
        }
      }
      if (!Core.isObject(data)) data = {};
      const isLocal = pack.startsWith('local:');
      const locale = Core.isObject(data.meta) && typeof data.meta.locale === 'string' ? data.meta.locale : Sources.fileLocale(pack);
      const tracking = this.trackingOf(data, locale, isLocal, version);

      if (side === 'left') {
        const segments = new Map();
        this.left = {
          pack,
          version,
          data,
          locale,
          dir: Core.isObject(data.meta) && data.meta.dir === 'rtl' ? 'rtl' : 'ltr',
          flat: Core.flatten(data, segments),
          segments,
          tracking,
          isEnglish: locale === 'en'
        };
        return;
      }

      const draft = this.target.load({
        data,
        locale,
        tracking,
        editable: isLocal || version === 'current',
        draftKey: `i18n_draft_${isLocal ? pack : locale}`
      });
      this.tools.reset();
      const notes = [];
      if (draft.dropped) notes.push(`${draft.dropped} draft entr${draft.dropped === 1 ? 'y is' : 'ies are'} in the pack already and left the draft`);
      if (draft.conflicts) notes.push(`${draft.conflicts} draft entr${draft.conflicts === 1 ? 'y' : 'ies'} changed in the pack since the draft was made: see the Draft Conflicts filter`);
      if (notes.length) this.showMessage(`${pack.replace(/^local:/, '')}: ${notes.join('; ')}.`, draft.conflicts ? 'error' : 'info');
    }

    rebuild(scrollSelected = false) {
      const seen = new Set();
      this.keys = [];
      for (const flat of [this.schema.flat, this.left.flat, this.target.flat, this.target.original]) {
        for (const key of Object.keys(flat)) {
          if (seen.has(key)) continue;
          seen.add(key);
          this.keys.push(key);
        }
      }
      this.recomputeRenames();
      this.refreshChangeFilter();
      this.syncUrl();
      this.render(scrollSelected);
    }

    recomputeRenames() {
      if (!this.target.tracked || !Object.keys(this.schema.flat).length) {
        this.renameMap = new Map();
        this.renameMissingKeys = [];
        return;
      }
      const res = Core.findRenameCandidates({
        oldEnFlat: this.left.isEnglish ? this.left.flat : null,
        currentEnFlat: this.schema.flat,
        targetFlat: this.target.flat,
        flags: this.target.flags
      });
      this.renameMap = res.candidatesByKey;
      this.renameMissingKeys = res.missingKeys;
    }

    gridState() {
      const filter = this.dom.filterMode.value;
      let changeKeys = null;
      let changeSet = null;
      if (filter === 'session') {
        changeKeys = this.target.sessionKeys();
      } else if (filter.startsWith('set:')) {
        changeSet = this.target.sets.find(s => s.id === filter.slice(4)) || null;
        changeKeys = new Set(changeSet ? Object.keys(changeSet.after) : []);
      }
      return {
        keys: this.keys,
        schema: this.schema,
        schemaLoaded: Object.keys(this.schema.flat).length > 0,
        target: this.target,
        left: this.left,
        sameLocale: this.left.locale === this.target.locale,
        filter,
        search: this.dom.searchInput.value.trim().toLowerCase(),
        renameMap: this.renameMap,
        renameMissingKeys: this.renameMissingKeys,
        changeKeys,
        changeSet,
        selectedKey: this.selectedKey
      };
    }

    render(scrollSelected = false) {
      const { renderedCount, summary } = this.grid.render(this.gridState(), scrollSelected);
      this.summary = summary;
      this.updateUi(renderedCount);
    }

    updateStats() {
      this.summary = this.grid.summarize(this.gridState());
      this.updateUi(this.dom.gridBody.children.length);
    }

    updateUi(renderedCount) {
      const d = this.dom;
      const t = this.target;
      const s = this.summary;
      d.btnExportDiff.disabled = !t.editable;
      d.btnExportFull.disabled = !t.editable;
      d.rightModeBadge.textContent = t.editable ? 'Editable' : 'Read-only';
      d.rightModeBadge.className = `badge badge-mode ${t.editable ? 'badge-human' : 'badge-stale'}`;
      const prev = this.previousTargetCommit();
      d.btnComparePrev.disabled = !prev;
      d.btnComparePrev.title = prev ? `Compare ${this.rightPack} against ${prev.slice(0, 7)}` : 'No earlier commit in history';
      d.btnPruneOrphans.hidden = !t.editable || !s.orphans;
      d.btnPruneOrphans.textContent = `Prune Orphans (${s.orphans})`;
      d.btnUndoSet.hidden = !t.editable || !d.filterMode.value.startsWith('set:');
      d.btnDiscardDraft.disabled = !t.editable || (!t.modified.size && !this.rightPack.startsWith('local:'));
      d.btnStampSource.disabled = !t.editable || !t.tracked || !this.left.isEnglish;
      d.btnStampSource.title = this.left.isEnglish
        ? `Record ${this.sourceLabel()} as the English that unstamped keys were translated against`
        : 'Set Source to en.json (current, or the commit the pack was translated against)';
      d.colKeyStatus.textContent = this.keyColumnNote();

      const parts = [`Showing ${renderedCount} / ${this.keys.length}`, `To do: ${s.todo}`, `Missing: ${s.missing}`, `Warnings: ${s.invalid}`];
      if (t.tracked) parts.push(`EN changed: ${s.stale}`, `Human: ${s.human}`, `LLM: ${s.llm}`, `Untracked: ${s.untracked}`);
      if (s.orphans) parts.push(`Orphans: ${s.orphans}`);
      if (s.conflicts) parts.push(`Conflicts: ${s.conflicts}`);
      parts.push(`Modified: ${t.modified.size}`);
      d.stats.textContent = parts.join(' | ');
    }

    sourceLabel() {
      const name = this.left.pack.replace(/^local:/, '');
      return this.left.version === 'current' ? name : `${name} @ ${this.left.version.slice(0, 7)}`;
    }

    keyColumnNote() {
      const t = this.target;
      if (this.left.locale === t.locale) {
        const short = v => (v === 'current' ? 'current' : v.slice(0, 7));
        return `Diff: ${short(this.leftVersion)} vs ${short(this.rightVersion)}`;
      }
      if (!t.tracked) return 'English reference';
      const split = Core.countSplitKeys(this.schema.segments, t.segments);
      if (split) return `${split} split dotted key(s)`;
      if (!t.flags.size && !t.src.size) return 'Untracked pack';
      if (!t.src.size) return 'No EN stamps yet: Tools → Stamp EN from Source';
      if (this.left.isEnglish && this.left.version !== 'current') return `Source: ${this.sourceLabel()}`;
      return '';
    }

    refreshChangeFilter() {
      const group = this.dom.filterSets;
      const current = this.dom.filterMode.value;
      group.textContent = '';
      const sets = this.target.sets;
      if (sets.some(s => s.session === Target.SESSION)) group.appendChild(new Option('This session', 'session'));
      for (const set of [...sets].reverse()) {
        group.appendChild(new Option(`${set.label} (${Object.keys(set.after).length})`, `set:${set.id}`));
      }
      group.hidden = !group.children.length;
      this.dom.filterMode.value = [...this.dom.filterMode.options].some(o => o.value === current) ? current : 'all';
    }

    populateVersions() {
      this.fillVersionSelect(this.dom.selLeftVer, this.leftPack, this.leftVersion, 'Current');
      this.fillVersionSelect(this.dom.selRightVer, this.rightPack, this.rightVersion, 'Current (Editable)');
    }

    fillVersionSelect(select, pack, active, currentLabel) {
      select.textContent = '';
      if (pack.startsWith('local:')) {
        select.add(new Option('Local file', 'current'));
        select.value = 'current';
        return;
      }
      select.add(new Option(currentLabel, 'current'));
      for (const c of this.sources.commits(Sources.fileLocale(pack))) {
        const option = new Option(c.date ? `@ ${c.sha.slice(0, 7)} (${c.date})` : `@ ${c.sha.slice(0, 7)}`, c.sha);
        if (c.subject) option.title = c.subject;
        select.add(option);
      }
      if (active !== 'current') ensureOption(select, active, `@ ${active.slice(0, 10)}`);
      select.add(new Option('Custom Git ref…', 'prompt'));
      select.value = active;
    }

    /** Fills commit lists from the GitHub API where the build embedded none (a local server). */
    hydrateCommits() {
      const tasks = ['en.json', this.leftPack, this.rightPack]
        .filter(p => !p.startsWith('local:'))
        .map(p => this.sources.ensureCommits(Sources.fileLocale(p)));
      Promise.all(tasks).then(results => {
        if (!results.some(Boolean)) return;
        this.populateVersions();
        this.updateUi(this.dom.gridBody.children.length);
      });
    }

    async onPackChange(side) {
      if (side === 'left') {
        this.leftPack = this.dom.selLeft.value;
        this.leftVersion = 'current';
      } else {
        this.rightPack = this.dom.selRight.value;
        this.rightVersion = 'current';
      }
      this.populateVersions();
      await this.loadSide(side);
      this.rebuild();
      this.hydrateCommits();
    }

    async onVersionChange(side) {
      const select = side === 'left' ? this.dom.selLeftVer : this.dom.selRightVer;
      const pack = side === 'left' ? this.leftPack : this.rightPack;
      let version = select.value;
      if (version === 'prompt') {
        const latest = this.sources.commits(Sources.fileLocale(pack))[0];
        const entered = window.prompt(`Git commit SHA, branch or tag for language/${pack}:`, latest ? latest.sha : 'main');
        if (!entered || !entered.trim()) {
          select.value = side === 'left' ? this.leftVersion : this.rightVersion;
          return;
        }
        version = entered.trim();
      }
      if (side === 'left') this.leftVersion = version;
      else this.rightVersion = version;
      this.populateVersions();
      await this.loadSide(side);
      this.rebuild();
    }

    previousTargetCommit() {
      if (this.rightPack.startsWith('local:')) return null;
      const commits = this.sources.commits(Sources.fileLocale(this.rightPack));
      if (this.rightVersion === 'current') return commits[1] ? commits[1].sha : null;
      const idx = commits.findIndex(c => c.sha === this.rightVersion);
      return idx >= 0 && commits[idx + 1] ? commits[idx + 1].sha : null;
    }

    async comparePrevious() {
      const sha = this.previousTargetCommit();
      if (!sha) return;
      this.leftPack = this.rightPack;
      this.leftVersion = sha;
      ensureOption(this.dom.selLeft, this.leftPack);
      this.dom.selLeft.value = this.leftPack;
      this.populateVersions();
      if (this.dom.filterMode.value === 'all') this.dom.filterMode.value = 'diff';
      await this.loadSide('left');
      this.rebuild();
    }

    loadLocalFile(file, side) {
      file.text()
        .then((text) => {
          const data = Core.parseJsonText(text);
          if (!Core.isObject(data)) throw new Error('not a JSON object');
          return this.openLocalPack(file.name.replace(/^.*[\\/]/, ''), data, side);
        })
        .catch(err => this.showMessage(`Could not read ${file.name}: ${err.message}`, 'error'));
    }

    /** A file on the right is stored in the browser, so its draft survives a reload. */
    async openLocalPack(name, data, side) {
      const { key, stored } = this.sources.addLocalPack(name, data, side === 'right');
      const select = side === 'left' ? this.dom.selLeft : this.dom.selRight;
      ensureOption(select, key, `${name} (local)`);
      select.value = key;
      if (side === 'left') {
        this.leftPack = key;
        this.leftVersion = 'current';
      } else {
        this.rightPack = key;
        this.rightVersion = 'current';
      }
      this.populateVersions();
      await this.loadSide(side);
      this.rebuild();
      if (side === 'right' && !stored) {
        this.showMessage(`${name}: the browser would not store the file, so edits last until this page closes. Export before leaving.`, 'error');
      }
    }

    async createLanguage() {
      const raw = window.prompt('Locale tag of the new language (for example pl, pt-BR, de-x-test):', '');
      if (!raw || !raw.trim()) return;
      let locale;
      try {
        [locale] = Intl.getCanonicalLocales(raw.trim());
      } catch {
        this.showMessage(`'${raw}' is not a language tag.`, 'error');
        return;
      }
      const file = `${locale}.json`;
      if ([...this.dom.selRight.options].some(o => o.value === file)) {
        if (!window.confirm(`A ${file} pack ships already. Open it instead?`)) return;
        this.dom.selRight.value = file;
        await this.onPackChange('right');
        return;
      }
      let suggested = locale;
      try {
        suggested = new Intl.DisplayNames([locale], { type: 'language' }).of(locale) || locale;
      } catch {
        // The tag itself is the suggestion
      }
      const name = window.prompt(`Native name of ${locale}, as the language picker shows it:`, suggested);
      if (!name || !name.trim()) return;
      const meta = { kind: 'language', locale, name: name.trim(), dir: textDirection(locale), fallback: null };
      await this.openLocalPack(file, { meta }, 'right');
      this.dom.filterMode.value = 'missing-right';
      this.syncUrl();
      this.render();
      this.showMessage(`${file} created in this browser. Translate in the grid, or use Tools to export LLM batches; Export Pack writes the file to add as language/${file}.`, 'info');
    }

    /** A grid row action; rerender the row in place, or the grid when the row set changes. */
    rowAction(key, mutate, rowsChange = false) {
      mutate();
      if (rowsChange) this.recomputeRenames();
      this.refreshChangeFilter();
      if (this.dom.gridBody.querySelector(`tr[data-key="${CSS.escape(key)}"]`)) {
        this.grid.renderRowOnly(key, this.gridState());
        this.updateStats();
      } else {
        this.render();
      }
      this.reportSaveFailure();
    }

    copyLeft(key) {
      const same = this.left.locale === this.target.locale;
      this.rowAction(key, () => this.target.copyValue(
        key,
        this.left.flat[key],
        same ? this.left.tracking.flags.get(key) : undefined,
        same ? this.left.tracking.src.get(key) : undefined
      ));
    }

    moveOrphan(from, to) {
      if (this.target.has(to)) {
        this.showMessage(`Cannot move '${from}' to '${to}': it has a translation already.`, 'error');
        return;
      }
      const oldEn = this.left.isEnglish && Object.hasOwn(this.left.flat, from) ? this.left.flat[from] : undefined;
      this.target.move(from, to, oldEn);
      this.rebuild();
      this.reportSaveFailure();
    }

    newValueFor(key) {
      const template = Object.hasOwn(this.schema.flat, key) ? this.schema.flat[key] : this.left.flat[key];
      if (!Rules.isPlural(template)) return '';
      return Object.fromEntries(Rules.requiredForms(this.target.locale).map(form => [form, '']));
    }

    validate(en, val) {
      if (!Rules.isText(en)) return [];
      const warnings = Rules.compareText(en, val).map(problem => (PROBLEM_TEXT[problem.code] || (() => problem.code))(problem));
      if (Rules.isPlural(val)) {
        const locale = this.target.locale;
        const missing = Rules.requiredForms(locale).filter(form => !Object.hasOwn(val, form));
        if (missing.length) warnings.push(`Plural forms ${locale} uses, missing: ${missing.join(', ')} (other shows instead)`);
      }
      return warnings;
    }

    pruneOrphans() {
      if (!Object.keys(this.schema.flat).length) return;
      const orphans = Object.keys(this.target.flat).filter(k => !Object.hasOwn(this.schema.flat, k));
      if (!orphans.length || !window.confirm(`Delete ${orphans.length} orphan key(s) absent from en.json?`)) return;
      this.target.removeKeys(orphans);
      this.rebuild();
      this.reportSaveFailure();
    }

    undoChangeSet() {
      const id = this.dom.filterMode.value.slice(4);
      const set = this.target.sets.find(s => s.id === id);
      if (!set) return;
      const count = Object.keys(set.after).length;
      if (!window.confirm(`Undo "${set.label}" (${count} keys)? Keys edited since keep their newer value.`)) return;
      const res = this.target.undoSet(id);
      this.dom.filterMode.value = 'modified';
      this.rebuild();
      this.showMessage(`Undid "${set.label}": ${res.restored} restored${res.kept ? `, ${res.kept} kept (edited since)` : ''}.`, 'info');
      this.reportSaveFailure();
    }

    stampFromSource() {
      if (this.dom.btnStampSource.disabled) return;
      const ref = this.sourceLabel();
      if (!window.confirm(`Record ${ref} as the English each translated key of ${this.target.locale} was made against?\n\nKeys that carry a stamp keep it. Keys whose English changed since ${ref} then show EN changed.`)) return;
      const count = this.target.stampFrom(this.left.flat, `Stamp from ${ref}`);
      this.showModal(this.dom.modalTools, false);
      this.rebuild();
      this.showMessage(`Stamped ${count} keys from ${ref}. Export the pack to keep the stamps.`, 'info');
      this.reportSaveFailure();
    }

    async discardDraft() {
      const t = this.target;
      const name = this.rightPack.replace(/^local:/, '');
      if (t.modified.size) {
        if (!window.confirm(`Discard all ${t.modified.size} unsaved changes to ${name}?`)) return;
        t.discardDraft();
      }
      if (this.rightPack.startsWith('local:') && window.confirm(`Remove ${name} from this browser? The file on your computer is not touched.`)) {
        t.discardDraft();
        this.sources.removeLocalPack(this.rightPack);
        const option = [...this.dom.selRight.options].find(o => o.value === this.rightPack);
        if (option) option.remove();
        this.rightPack = this.defaultTargetPack(this.sources.shippedPacks());
        this.rightVersion = 'current';
        this.dom.selRight.value = this.rightPack;
        this.populateVersions();
      }
      await this.loadSide('right');
      this.rebuild();
    }

    exportPack(diffOnly) {
      if (!this.target.editable) return;
      if (!Object.keys(this.schema.flat).length && this.target.tracked) {
        this.showMessage('en.json is not loaded: dotted keys such as 2.5d may split, and key order follows the pack.', 'error');
      }
      const name = this.rightPack.replace(/^local:/, '');
      const file = diffOnly ? `${this.target.locale}.diff.json` : name.endsWith('.json') ? name : `${this.target.locale}.json`;
      Core.downloadJson(file, this.target.buildPack({ diffOnly }));
    }

    /** Shows an applied import as its change set, ready to review. */
    afterImport(set, label, rejected) {
      this.refreshChangeFilter();
      if (set) this.dom.filterMode.value = `set:${set.id}`;
      this.rebuild();
      this.showModal(this.dom.modalTools, false);
      this.showMessage(set
        ? `${label}: ${Object.keys(set.after).length} keys changed, shown now. Approve, edit or ↶ each, or Undo Set.${rejected ? ` ${rejected} rejected: Tools → Export Rejected as Batch.` : ''}`
        : `${label}: nothing changed.`, 'info');
      this.reportSaveFailure();
    }

    syncUrl() {
      const url = new URL(window.location);
      const params = url.searchParams;
      const put = (name, value, keep) => (keep ? params.set(name, value) : params.delete(name));
      put('left', this.leftPack, !this.leftPack.startsWith('local:'));
      put('leftVer', this.leftVersion, this.leftVersion !== 'current' && !this.leftPack.startsWith('local:'));
      put('right', this.rightPack, !this.rightPack.startsWith('local:'));
      put('rightVer', this.rightVersion, this.rightVersion !== 'current' && !this.rightPack.startsWith('local:'));
      put('filter', this.dom.filterMode.value, true);
      put('key', this.selectedKey, Boolean(this.selectedKey));
      window.history.replaceState(null, '', url.toString());
    }

    selectRow(key, scroll = false) {
      this.selectedKey = key;
      this.grid.selectRow(key, scroll);
      this.syncUrl();
    }

    showModal(modal, visible) {
      if (visible) {
        this.lastModalTrigger = document.activeElement;
        modal.style.display = 'flex';
        const close = modal.querySelector('.modal-close');
        if (close) close.focus();
        return;
      }
      modal.style.display = 'none';
      if (modal === this.dom.modalWelcome) Core.storage.set('i18n_comparator_welcome_seen', '1');
      if (this.lastModalTrigger && this.lastModalTrigger !== document.body && this.lastModalTrigger.focus) this.lastModalTrigger.focus();
      this.lastModalTrigger = null;
    }

    handleKeyboard(e) {
      if (e.key === 'Escape') {
        const open = [this.dom.modalTools, this.dom.modalWelcome].find(m => m.style.display === 'flex');
        if (open) {
          e.preventDefault();
          this.showModal(open, false);
        }
        return;
      }
      if (!['ArrowDown', 'ArrowUp'].includes(e.key) || ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
      document.body.classList.add('is-keyboard-nav');
      e.preventDefault();
      const next = this.grid.moveSelection(e.key === 'ArrowDown' ? 1 : -1, this.selectedKey);
      if (next) {
        this.selectedKey = next;
        this.syncUrl();
      }
    }

    showMessage(text, kind = 'error') {
      const bar = this.dom.messageBar;
      bar.style.display = text ? 'block' : 'none';
      bar.textContent = text || '';
      bar.classList.toggle('is-info', kind === 'info');
    }

    reportSaveFailure() {
      if (this.target.saveFailed) {
        this.showMessage('The browser would not store the draft (storage full or blocked): export before closing this page.', 'error');
      }
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    window.comparatorApp = new I18nComparator();
  });
})();