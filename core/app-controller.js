/*!
 * @file        core/app-controller.js
 * @description Application controller base class - what every app shares: the start-up sequence, the profile, the settings store and its forms, custom files, file intake by format, focus zones, dropdowns, downloads, the lazy 3D view and the shared shortcuts. CamController adds the CAM half.
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';
  const ROOT = globalThis;

  const C = ROOT.CAMConfig.constants;
  const D = ROOT.CAMConfig.defaults;
  const debugState = D.debug;

  // Resolved against the page, as the modulepreload <link> is, so both name one module-map entry.
  const RENDERER3D_URL = new URL('../renderer3d/renderer3d-core.js', document.baseURI).href;

  // Resolves on the first sign of a person at work: a click or tap, a key,
  // a wheel turn or a file dragged in. whenSettled waits for it.
  const FIRST_INPUT = new Promise(resolve => {
    const input = new AbortController();
    const seen = () => {
      input.abort();
      resolve();
    };
    for (const type of ['pointerdown', 'keydown', 'wheel', 'dragenter']) {
      window.addEventListener(type, seen, { capture: true, passive: true, signal: input.signal });
    }
  });

  class AppController {
    constructor() {
      this.core = null;
      this.ui = null;
      this.parameterStore = null;
      this.inputRenderer = null;
      this.appProfile = null;
      this.modalManager = null;
      this.shortcutManager = null;
      this.storageKeys = null;
      this.activeDropdown = null;
      this.customFiles = null;
      // The batch ingestFiles is loading: BaseAppUI.reportFileLoaded
      // counts each file that loads into it.
      this.fileTally = null;

      this.initState = {
        coreReady: false,
        uiReady: false,
        fullyReady: false,
        error: null
      };

      this.renderer3D = null;
      this._mount3D = null; // in-flight Renderer3D.mount, shared by concurrent callers
      this._load3D = null; // in-flight renderer3d import, shared by every caller
      this._zoneMemory = new Map(); // focus zone id → last focused element

      // Safari drops back-to-back downloads; deliverFiles spaces them out.
      this.pacesDownloads = /AppleWebKit/.test(navigator.userAgent) && !/Chrome/.test(navigator.userAgent);
    }

    // ────────────────────────────────────────────────────────────────────
    // Shared Initialization Sequence
    // ────────────────────────────────────────────────────────────────────

    async initialize() {
      const appLabel = this.getAppLabel();
      this.debug(`${appLabel} initializing...`);
      try {
        // Language first: everything below may need to word a message.
        await i18n.init();
        // Core
        this.initCore();
        this.onCoreReady();
        // Profile & Data
        const pc = this.getProfileConfig();
        await this.loadProfile(pc.embeddedVar, pc.fetchPath);
        // Per app, from the profile's app id: <app>-settings, <app>-hide-welcome
        const app = this.appProfile.meta.app.toLowerCase().replace(/[^a-z0-9]/g, '');
        this.storageKeys = { settings: `${app}-settings`, hideWelcome: `${app}-hide-welcome` };
        // Static markup is translated before any panel builds on it or
        // clones one of its templates.
        i18n.setApp(this.appProfile.meta.app);
        i18n.applyStaticText();
        await this.onProfileReady();
        // Custom files register after the built-ins they extend and
        // before loadSettings resolves against them.
        this.customFiles = new CustomFiles(this.core, this.customFileHooks());
        if (debugState.enabled) await this.customFiles.checkShipped();
        const startupNotes = await this.customFiles.restore();
        this.core.loadSettings(this.storageKeys.settings);
        startupNotes.push(...this.customFiles.reconcile());
        this.onSettingsReady();
        // UI
        this.ui = this.createUI();
        await this.ui.init();
        this.initState.uiReady = true;
        this.modalManager = new ModalManager(this, this.modalTable());
        // One console handle for every app, set as soon as there is
        // something worth inspecting.
        window.cam = this;
        await this.onUIReady();
        // Events & Shortcuts
        this.shortcutManager = new ShortcutManager(this.modalManager, () => this.dismissDropdown());
        this.registerAppShortcuts();
        this.registerSharedShortcuts();
        this.bindSharedEvents();
        this.bindAppEvents();
        // Finalize
        await this.onFinalize();
        this.hideLoadingOverlay();
        this.initState.fullyReady = true;
        // Download and parse the 3D module without running it; load3D runs it on
        // intent. Skipped when the browser asks to save data.
        this.whenSettled(() => {
          if (this._load3D || navigator.connection?.saveData) return;
          const link = document.createElement('link');
          link.rel = 'modulepreload';
          link.href = RENDERER3D_URL;
          link.fetchPriority = 'low';
          document.head.append(link);
        });
        this.ui.setStatus(i18n.t('status.ready'), startupNotes.length > 0 ? 'warning' : 'normal', { notes: startupNotes });
        console.log(`${appLabel} Ready!`);
      } catch (err) {
        this.initState.error = err.message;
        // Before the status line exists, the page's startup handler
        // shows the failure on the loading overlay.
        if (!this.ui?.statusManager) throw err;
        console.error(`${appLabel} initialization failed:`, err);
        this.ui.setStatus(i18n.t('status.initFailed', { error: err }), 'error');
        this.hideLoadingOverlay();
      }
    }

    // ────────────────────────────────────────────────────────────────────
    // Abstract hooks - subclasses MUST override
    // ────────────────────────────────────────────────────────────────────

    /** @returns {string} Display name for console */
    getAppLabel() {
      return 'App';
    }

    /** @returns {{ embeddedVar: string, fetchPath: string }} */
    getProfileConfig() {
      throw new Error('getProfileConfig() not implemented');
    }

    /** @returns {BaseAppUI} */
    createUI() {
      throw new Error('createUI() not implemented');
    }

    /**
     * Ingests one file the intake routed.
     * @param {File} file
     * @param {string} route - what the app loads it as: a profile's intake route, or a CAM operation type
     * @param {?string} format - the FileFormats id it was identified as, when routed by format
     */
    async processFile(file, route, format) {
      throw new Error('processFile() not implemented');
    }

    // ────────────────────────────────────────────────────────────────────
    // Optional hooks - subclasses MAY override
    // ────────────────────────────────────────────────────────────────────

    /** The settings store: the core every app has. CamController makes a CamCore. */
    createCore(hooks) {
      return new SettingsStore(hooks);
    }

    /** Extra core setup after initCore. */
    onCoreReady() {}

    /** Engine services that need the profile, before custom files restore. */
    async onProfileReady() {}

    /** @returns {Object} the CustomFiles hooks: the kinds the page takes, from the profile */
    customFileHooks() {
      return { kinds: this.appProfile.intake?.customFiles ?? null };
    }

    /** State restored from the settings, before any panel renders. */
    onSettingsReady() {}

    /** @returns {Object} the page's modals by name (ModalManager's table); apps add theirs */
    modalTable() {
      return ModalManager.SHARED;
    }

    /** Engine work that needs the UI to report to. */
    async onUIReady() {}

    /** Register app-specific keyboard handlers. */
    registerAppShortcuts() {}

    /**
     * The page's own toolbar and menu items, window and document events, and
     * the model listeners whose reaction is the controller's. Controls inside
     * the panels bind in the UI's initViews.
     */
    bindAppEvents() {}

    /** Final render pass, show welcome, assign window globals. */
    async onFinalize() {}

    /** The focus zones F6 cycles through, by element id, in order. */
    focusZones() {
      return ['cam-toolbar', 'sidebar-left', 'viewport-3d', 'sidebar-right'];
    }

    /** Where focus lands when a modal closes and the element it came from is gone; null leaves it to the browser. */
    focusFallback() {
      return null;
    }

    /** Subclasses override for escape behavior */
    handleEscapeKey(e) {}

    /** Hook: a click on the 3D view hit something. */
    on3DPick(hit) {}

    /** Hook: the 3D view after a theme change; CamController rebuilds its layers. */
    on3DThemeChanged() {
      this.renderer3D.requestRender();
    }

    /** Hook: empties the workspace before a replacing load. */
    clearWorkspace() {}

    // ────────────────────────────────────────────────────────────────────
    // Shared Shortcut Registration
    // ────────────────────────────────────────────────────────────────────

    registerSharedShortcuts() {
      this.shortcutManager.registerActions({
        zoomFit: () => this.ui.zoomFit(),
        zoomIn: () => this.ui.zoomIn(),
        zoomOut: () => this.ui.zoomOut(),
        toggleGrid: () => {
          const t = document.getElementById('show-grid');
          if (!t) return;
          t.checked = !t.checked;
          t.dispatchEvent(new Event('change', { bubbles: true }));
        },
        escape: e => this.handleEscapeKey(e),
        showHelp: () => this.modalManager.showModal('help'),
        toggleVerboseDebug: () => {
          const t = document.getElementById('debug-log-toggle');
          if (t) {
            t.checked = !t.checked;
            t.dispatchEvent(new Event('change', { bubbles: true }));
            this.ui.setStatus(i18n.t(t.checked ? 'messages.view.verboseOn' : 'messages.view.verboseOff'), 'info', { log: false });
          }
        },
        cycleFocusZone: e => this.cycleFocusZone(e.shiftKey ? -1 : 1)
      });
      // Hard reads. defaults.ui.shortcuts is the vocabulary and is not
      // optional - a `?.` here turns a typo in config.js into an app
      // with no keyboard and no error.
      const profileTable = this.appProfile.ui.shortcuts || [];
      const overridden = new Set(profileTable.map(s => s.combo));
      const shared = D.ui.shortcuts.filter(s => !overridden.has(s.combo));
      this.shortcutManager.applyTable([...profileTable, ...shared]);
    }

    // ────────────────────────────────────────────────────────────────────
    // Focus Zone Cycling
    // ────────────────────────────────────────────────────────────────────

    cycleFocusZone(direction) {
      if (this.modalManager.activeModal) return;
      const zones = this.focusZones();
      const activeEl = document.activeElement;
      let currentIndex = -1;
      // Dynamically find the current zone and save the specific element focused
      zones.forEach((id, index) => {
        const el = document.getElementById(id);
        if (el && el.contains(activeEl)) {
          currentIndex = index;
          if (activeEl !== document.body) {
            this._zoneMemory.set(id, activeEl);
          }
        }
      });
      // Calculate the next zone index, defaulting to the start/end if focus was lost
      const nextIndex = currentIndex === -1
        ? (direction > 0 ? 0 : zones.length - 1)
        : (currentIndex + direction + zones.length) % zones.length;
      const nextId = zones[nextIndex];
      const nextZoneEl = document.getElementById(nextId);
      if (!nextZoneEl) return;
      // Restore focus to the remembered element, or grab the first available target
      let landed = null;
      const remembered = this._zoneMemory.get(nextId);
      if (remembered && document.body.contains(remembered) && remembered.offsetParent !== null) {
        remembered.focus();
        landed = remembered;
      } else if (nextZoneEl.hasAttribute('tabindex')) {
        // querySelector below only searches descendants. The viewport
        // zones ARE the zone element and a canvas has no children so
        // without this branch focus never enters them.
        nextZoneEl.focus();
        landed = nextZoneEl;
      } else {
        const target = nextZoneEl.querySelector(
          '[tabindex="0"], button:not([disabled]):not([tabindex="-1"]), input:not([disabled]), select:not([disabled])'
        );
        if (target) { target.focus(); landed = target; }
      }

      if (!landed) return;
      this.ui.setStatus(i18n.t('messages.view.zoneFocused', {
        zone: nextZoneEl.getAttribute('aria-label')
      }), 'info', { log: false });
    }

    /**
     * Asks before a destructive action and returns focus afterwards. EasyShape's
     * deletes are undoable and still ask; their messages point to Ctrl+Z.
     */
    confirmDestructive(title, message, onConfirm, confirmText = i18n.t('common.delete')) {
      const returnTo = document.activeElement;
      const restore = () => {
        if (returnTo && document.body.contains(returnTo)) returnTo.focus();
      };
      this.modalManager.showWarning(title, message, {
        confirmText,
        onConfirm: () => {
          onConfirm();
          restore();
        },
        onCancel: restore
      });
    }

    // ────────────────────────────────────────────────────────────────────
    // Core Initialization
    // ────────────────────────────────────────────────────────────────────

    initCore() {
      // ParameterStore is built before loadProfile, so registry and
      // toolLibrary are still null here. The getters bind late; a plain
      // value would freeze the nulls and every stage cascade would return
      // empty with no error anywhere.
      const ctrl = this;
      this.core = this.createCore({
        emit: (type, detail) => window.dispatchEvent(new CustomEvent(type, { detail })),
        // Calls, not window.localStorage itself: reading that property
        // throws where site data is blocked, and the store guards its calls.
        storage: {
          getItem: key => localStorage.getItem(key),
          setItem: (key, value) => localStorage.setItem(key, value)
        }
      });
      this.parameterStore = new ParameterStore({
        get settings() { return ctrl.core.settings; },
        get registry() { return ctrl.core.registry ?? null; },
        get toolLibrary() { return ctrl.core.toolLibrary ?? null; },
        get optionGates() { return ctrl.core.optionGates; },
        getOperation: id => ctrl.core.store?.getOperation(id) ?? null
      });
      this.inputRenderer = new InputRenderer(this.parameterStore, this.core);
      this.initState.coreReady = true;
    }

    async loadProfile(embeddedVarName, fetchPath) {
      let data;
      if (typeof window[embeddedVarName] !== 'undefined') {
        data = window[embeddedVarName];
      } else {
        try {
          const resp = await fetch(fetchPath);
          if (resp.ok) data = await resp.json();
          else console.error(`Failed to load profile: ${fetchPath} (${resp.status})`);
        } catch (e) {
          console.error(`Failed to load profile: ${fetchPath}`, e);
        }
      }
      if (!data) return null;
      if (data.parameters) this.parameterStore.setDefinitions(data.parameters);
      this.appProfile = data;
      this.core.appProfile = data;
      return data;
    }

    // ────────────────────────────────────────────────────────────────────
    // Downloads
    // ────────────────────────────────────────────────────────────────────

    /**
     * Safari serialises programmatic downloads and drops everything after
     * the first unless they are paced. An archive is one download, so it
     * needs no pacing anywhere.
     */
    async deliverFiles(files, archiveName = null) {
      if (archiveName) {
        this.triggerDownload(await ZipArchive.build(files), archiveName);
        return;
      }
      for (const file of files) {
        this.triggerDownload(file.blob, file.filename);
        if (this.pacesDownloads) await new Promise(res => setTimeout(res, 500));
      }
    }

    triggerDownload(blob, filename) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }

    // ────────────────────────────────────────────────────────────────────
    // File Intake
    // ────────────────────────────────────────────────────────────────────

    /** The format ids the page takes, from the profile's intake. */
    intakeFormats() {
      return Object.keys(this.appProfile.intake?.formats ?? {});
    }

    /**
     * The extensions a file picker offers and a drop zone names: the
     * formats the page takes, custom files when it takes any, and zips.
     * @returns {string[]}
     */
    intakeExtensions() {
      const extensions = FileFormats.accept(this.intakeFormats());
      if ((this.appProfile.intake?.customFiles ?? []).length > 0) extensions.push('.json');
      extensions.push('.zip');
      return extensions;
    }

    /**
     * Where a file goes: the format FileFormats identifies among the ones
     * the page takes, and the route the profile gives that format.
     * @param {File} file
     * @returns {Promise<?{route: string, format: string}>} null when the page cannot load it
     */
    async routeFile(file) {
      const format = await FileFormats.identify(file, this.intakeFormats());
      return format ? { route: this.appProfile.intake.formats[format], format } : null;
    }

    /** The file picker: it takes what a drop takes. */
    openFilePicker() {
      const input = document.getElementById('file-input-hidden');
      input.accept = this.intakeExtensions().join(',');
      input.onchange = () => {
        const files = [...input.files];
        input.value = '';
        this.ingestFiles(files);
      };
      input.click();
    }

    /**
     * Whether the page turns a drop or a paste away: a modal or a task holds it. A modal's
     * own drop zone or paste box takes its files before the page sees them.
     * @returns {boolean}
     */
    intakeRefused() {
      return !!this.modalManager.activeModal || this.ui.statusManager.busy;
    }

    /**
     * Every way files arrive ends here: a drop, the pickers, a drop zone in
     * a modal and the examples. Zip archives open first, and each member
     * routes as a dropped file: a route the caller pinned is for the files
     * it picked, not for what an archive holds. Custom files go to their
     * importer; the rest load under one task, each through the app's
     * processFile with the route typeOf gives it. A file without a route
     * is skipped, and more than one file, or any skipped, ends in one
     * summary line.
     * @param {File[]} files
     * @param {(file: File) => ?string|Promise<?Object>} [typeOf] - routeFile by default; a string is a route
     * @param {{replace?: boolean}} [options] - replace: clear the workspace first,
     *  inside the task, so the cleared workspace is not painted before the load
     */
    async ingestFiles(files, typeOf = file => this.routeFile(file), { replace = false } = {}) {
      const archives = files.filter(file => ZipArchive.isZip(file));
      const batch = files.filter(file => !archives.includes(file));
      const members = new Set();
      // One note per archive that failed and per member one skipped; the
      // summary counts them with the skipped files.
      const archiveNotes = [];
      if (archives.length > 0) {
        // A task of its own: inflating a large STL needs the overlay, and
        // the inert page keeps a second drop from starting under it.
        const label = file => ({ key: 'progress.unpackingArchive', values: { file: file.name } });
        await this.ui.runTask(label(archives[0]), async task => {
          for (const [i, archive] of archives.entries()) {
            task.tick({ frac: i / archives.length, label: label(archive) });
            try {
              const unpacked = await ZipArchive.read(archive);
              for (const file of unpacked.files) members.add(file);
              batch.push(...unpacked.files);
              for (const { name, reason } of unpacked.skipped) {
                archiveNotes.push({ key: 'messages.files.fileWarning', values: { file: `${archive.name}/${name}`, warning: reason } });
              }
            } catch (error) {
              console.error(`[Controller] Could not unpack ${archive.name}:`, error);
              archiveNotes.push({ key: 'messages.files.loadFailed', values: { file: archive.name, error } });
            }
          }
        });
      }
      let custom;
      try {
        custom = await this.customFiles.take(batch);
      } catch (error) {
        console.error('[Controller] Custom file import failed:', error);
        this.ui.setStatus(i18n.t('customFiles.report.importFailed', { error }), 'error');
        return;
      }
      // A route is a string (CAM types) or {route, format} (routed by format)
      const entries = [];
      for (const file of custom.rest) {
        const routed = await (members.has(file) ? this.routeFile(file) : typeOf(file));
        const entry = typeof routed === 'string' ? { route: routed, format: null } : routed ?? { route: null, format: null };
        entries.push({ file, ...entry });
      }
      const loadable = entries.filter(entry => entry.route);
      const skipped = entries.length - loadable.length + archiveNotes.length;
      const tally = this.fileTally = { loaded: 0, warnings: 0 };
      try {
        if (loadable.length > 0) {
          const label = file => ({ key: 'progress.loadingFile', values: { file: file.name } });
          await this.ui.runTask(label(loadable[0].file), async task => {
            if (replace) this.clearWorkspace();
            for (const [i, { file, route, format }] of loadable.entries()) {
              task.tick({ frac: i / loadable.length, label: label(file) });
              await this.processFile(file, route, format);
            }
          });
        }
      } finally {
        this.fileTally = null;
      }
      if (tally.loaded > 0) this.afterIngest();
      // The custom-file report is a modal: it opens once the load's task
      // has released the page.
      if (custom.results.length > 0) this.ui.reportCustomFiles(custom.results);
      // Custom files only, or one file that keeps the line its own load wrote.
      if (entries.length + archiveNotes.length === 0 || entries.length === 1 && skipped === 0) return;
      const failed = loadable.length - tally.loaded;
      // Skipped files follow the summary as a sentence of their own; what an
      // archive could not open is logged under the line, one note each.
      const withSkipped = message => skipped === 0 ? message : { key: 'messages.files.dropWithSkipped', values: { message, skipped: { key: 'messages.files.dropSkipped', values: { count: skipped } } } };
      const notes = { notes: archiveNotes };
      if (loadable.length === 0) {
        this.ui.setStatus(withSkipped({ key: 'messages.files.dropNothing' }), 'warning', notes);
      } else if (failed > 0) {
        this.ui.setStatus(withSkipped({ key: 'messages.files.dropFailed', values: { count: tally.loaded, failed } }), 'warning', notes);
      } else if (tally.warnings > 0) {
        const warnings = { key: 'messages.files.warningCount', values: { count: tally.warnings } };
        this.ui.setStatus(withSkipped({ key: 'messages.files.dropWarnings', values: { count: tally.loaded, warnings } }), 'warning', notes);
      } else if (skipped > 0) {
        this.ui.setStatus(withSkipped({ key: 'messages.files.dropLoaded', values: { count: tally.loaded } }), 'info', notes);
      } else {
        this.ui.setStatus({ key: 'messages.files.dropSuccess', values: { count: tally.loaded } }, 'success', { log: false });
      }
    }

    /** Hook: after a batch loaded at least one file, once its task has released the page. */
    afterIngest() {
      this.ui.zoomFit();
    }

    // ────────────────────────────────────────────────────────────────────
    // Example Loading
    // ────────────────────────────────────────────────────────────────────

    getExamples() {
      return this.appProfile.examples;
    }

    /** An example's caption from the language pack. */
    exampleLabel(exampleId) {
      return i18n.t(`examples.${exampleId}`);
    }

    /**
     * Replaces the workspace with one of the profile's examples. Files are
     * fetched as bytes, so binary formats survive; each app's processFile
     * decodes what it needs.
     */
    async loadExample(exampleId) {
      const example = this.getExamples()?.[exampleId];
      if (!example) {
        this.ui.setStatus(i18n.t('messages.examples.notFound', { id: exampleId }), 'error');
        return;
      }
      const label = this.exampleLabel(exampleId);
      this.ui.setStatus(i18n.t('messages.examples.loading', { name: label }), 'info');
      // Download before clearing: the workspace never sits empty during the
      // fetch, and a failed download leaves it as it was.
      const fetched = await Promise.all(Object.entries(example.files || {}).map(async ([type, filepath]) => {
        const name = filepath.split('/').pop();
        try {
          const response = await fetch(filepath);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return [new File([await response.arrayBuffer()], name), type];
        } catch (e) {
          console.error(`Failed to load example file ${filepath}:`, e);
          this.ui.setStatus(i18n.t('messages.files.loadFailed', { file: name, error: e }), 'error');
          return null;
        }
      }));
      const types = new Map(fetched.filter(Boolean));
      if (types.size === 0) return;
      await this.ingestFiles([...types.keys()], file => types.get(file), { replace: true });
      this.ui.setStatus(i18n.t('messages.examples.loaded', { name: label }), 'success');
    }

    // ────────────────────────────────────────────────────────────────────
    // UI Wiring
    // ────────────────────────────────────────────────────────────────────

    hideLoadingOverlay(delay = 300) {
      const overlay = document.getElementById('loading-overlay');
      if (overlay) setTimeout(() => overlay.classList.add('is-hidden'), delay);
    }

    setupToolbarDropdown(btnId, menuId) {
      const btn = document.getElementById(btnId);
      const menu = document.getElementById(menuId);
      btn.setAttribute("aria-haspopup", "true");
      btn.setAttribute("aria-expanded", "false");
      menu.setAttribute("role", "menu");
      menu.querySelectorAll(".menu-item").forEach(item => {
        item.setAttribute("role", "menuitem");
        item.setAttribute("tabindex", "-1");
      });
      const closeMenu = (restoreFocus = false) => {
        btn.classList.remove("active");
        btn.setAttribute("aria-expanded", "false");
        menu.classList.remove("is-open");
        if (this.activeDropdown?.menu === menu) this.activeDropdown = null;
        restoreFocus && btn.focus();
      };
      const openMenu = () => {
        this.closeDropdown();
        btn.classList.add("active");
        btn.setAttribute("aria-expanded", "true");
        menu.classList.add("is-open");
        this.activeDropdown = { menu, close: closeMenu };
        menu.querySelector(".menu-item")?.focus();
      };
      btn.addEventListener("click", e => {
        e.stopPropagation();
        menu.classList.contains("is-open") ? closeMenu() : openMenu();
      });
      btn.addEventListener("keydown", e => {
        if ("ArrowDown" === e.key) {
          e.preventDefault();
          openMenu();
        }
      });
      menu.addEventListener("keydown", e => {
        const items = Array.from(menu.querySelectorAll(".menu-item:not([disabled])"));
        const idx = items.indexOf(document.activeElement);
        if ("ArrowDown" === e.key) {
          e.preventDefault();
          items[(idx + 1) % items.length]?.focus();
        } else if ("ArrowUp" === e.key) {
          e.preventDefault();
          items[(idx - 1 + items.length) % items.length]?.focus();
        } else if ("Home" === e.key) {
          e.preventDefault();
          items[0]?.focus();
        } else if ("End" === e.key) {
          e.preventDefault();
          items[items.length - 1]?.focus();
        } else if ("Escape" === e.key) {
          e.preventDefault();
          e.stopPropagation();
          closeMenu(true);
        } else if ("Tab" === e.key) {
          closeMenu();
        }
      });
      document.addEventListener("click", e => {
        menu.classList.contains("is-open") && !btn.contains(e.target) && !menu.contains(e.target) && closeMenu();
      });
      menu.addEventListener("click", e => {
        if (e.target.closest(".menu-item")) closeMenu();
        else e.stopPropagation();
      });
    }

    closeDropdown() {
      this.activeDropdown?.close();
    }

    /**
     * Escape with a toolbar menu open: closes it, focus back on its button.
     * @returns {boolean} whether a menu was open
     */
    dismissDropdown() {
      if (!this.activeDropdown) return false;
      this.activeDropdown.close(true);
      return true;
    }

    /**
     * Events every app has: the shared toolbar buttons, a theme change, and the page as a file
     * drop target. bindAppEvents adds each app's own.
     */
    bindSharedEvents() {
      const onClick = (id, handler) => document.getElementById(id)?.addEventListener('click', handler);
      this.setupToolbarDropdown('quick-actions-btn', 'quick-actions-menu');
      onClick('zoom-fit-btn', () => this.ui.zoomFit());
      onClick('zoom-in-btn', () => this.ui.zoomIn());
      onClick('zoom-out-btn', () => this.ui.zoomOut());
      onClick('btn-help', () => this.modalManager.showModal('help'));
      // The app's addFiles action, as its I key runs it
      onClick('toolbar-add-files', () => {
        this.closeDropdown();
        this.shortcutManager.actions.addFiles();
      });
      window.addEventListener('themechange', () => {
        if (!this.renderer3D) return;
        this.renderer3D.updateThemeColors();
        this.on3DThemeChanged();
      });
      // Pointing at or tabbing to what opens the 3D view runs the 3D module ahead of the click
      for (const el of document.querySelectorAll('[data-preload-3d]')) {
        el.addEventListener('pointerenter', () => this.load3D(), { once: true });
        el.addEventListener('focus', () => this.load3D(), { once: true });
      }
      onClick('dismiss-viewport-bar', () => {
        document.getElementById('workspace-viewport-bar')?.classList.add('dismissed');
      });
      // The whole page takes file drops, except while a modal or a task
      // holds it; drop zones inside modals stop their own drops before
      // here. Other drags, row sorting among them, are left alone.
      document.addEventListener('dragover', e => {
        if (!e.dataTransfer.types.includes('Files')) return;
        // Cancelled so the browser never opens the file itself.
        e.preventDefault();
        if (this.intakeRefused()) e.dataTransfer.dropEffect = 'none';
      });
      document.addEventListener('drop', async e => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        if (this.intakeRefused()) return;
        // filesFromDrop reads the DataTransfer before this handler yields.
        await this.ingestFiles(await UIControls.filesFromDrop(e.dataTransfer));
      });
    }

    /** The 3D module, imported once and shared; a failed import is not kept. */
    load3D() {
      if (!this._load3D) {
        this._load3D = import(RENDERER3D_URL);
        this._load3D.catch(() => { this._load3D = null; });
      }
      return this._load3D;
    }

    /**
     * Runs `task` once the page has settled: after the load event and the
     * first input (FIRST_INPUT), then `timing.settleDelay` and an idle
     * slot. Background warm-ups (the 3D module, EasyShape's worker pool)
     * wait for the input because a lab audit such as PageSpeed never
     * interacts, so they stay out of its trace, while a person who is
     * working has them ready before the first 3D view or generation.
     * @param {Function} task
     */
    whenSettled(task) {
      const idle = () => {
        if ('requestIdleCallback' in window) window.requestIdleCallback(task, { timeout: 2000 });
        else task();
      };
      const loaded = document.readyState === 'complete'
        ? Promise.resolve()
        : new Promise(resolve => window.addEventListener('load', resolve, { once: true }));
      Promise.all([loaded, FIRST_INPUT]).then(() => setTimeout(idle, D.ui.timing.settleDelay));
    }

    // Lazy 3D mount: the view mounts on first use, with the layers the
    // profile lists (ui.layers3d). Concurrent callers share one in-flight
    // mount, so a second F2 or a node selection during a slow first mount
    // cannot create a second renderer, GPU device and canvas.
    async open3DPreview(container) {
      if (!this._mount3D) {
        this._mount3D = (async () => {
          await this.load3D();
          const view = await window.Renderer3D.mount(container, {
            layers: this.appProfile.ui?.layers3d,
            // Device loss is raised by the browser or GPU driver (driver
            // reset, GPU switch, browser bug). Reporting it is the whole
            // handling.
            onDeviceLost: info => this.ui.setStatus(i18n.t('messages.view.gpuLost', { error: info.message }), 'error')
          });
          await view.attachOrbitTool({ onPick: hit => this.on3DPick(hit) });
          this.renderer3D = view;
          return view;
        })();
        // A failed mount must not block the next attempt.
        this._mount3D.catch(() => { this._mount3D = null; });
      }
      return this._mount3D;
    }

    // ────────────────────────────────────────────────────────────────────
    // Debug & Stats
    // ────────────────────────────────────────────────────────────────────

    debug(message, data = null) {
      DebugLog.log(this.constructor.name, message, data);
    }

    getStats() {
      return { initialization: this.initState };
    }
  }

  ROOT.AppController = AppController;
})();