/*!
 * @file        easyview5000/cam-easyview5000.js // REVIEW - This file probably shouldn't be named CAM anything? Rework controller naming for consistency across apps?
 * @description EasyView5000 controller - Files list, simulation session, playback, selection, modals and the 3D view
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  class EasyViewController extends AppController {
    constructor() {
      super();
      this.session = null;
      // The files of the last drop, pick or paste, in arrival order: {name, file}, each read when it opens.
      this.files = [];
      this.openIndex = -1;
      this.text = ''; // the open program's source
      this.warnings = [];
      // The open program's edits: context values by parameter name, tools by tool index
      this.edits = {};
      this.toolEdits = {};
      this.selectedLine = 0;
      // Files whose tool details were asked for once already
      this.askedTools = new WeakSet();
      this._stockFrame = 0; // the frame a stock patch waits for
      this._contextSeq = 0; // the latest context edit sent
    }

    /** The open program, as the session holds it; null with none. */
    get program() {
      return this.session?.program ?? null;
    }

    /** The open program's context, as the session resolved it last. */
    get context() {
      return this.session?.context ?? null;
    }

    // Template Hooks

    getAppLabel() {
      return 'EasyView5000 G-code Viewer';
    }

    getProfileConfig() {
      return { embeddedVar: 'EMBEDDED_PROFILE_VIEW', fetchPath: '../ui/profile-view.json' };
    }

    onCoreReady() {
      this.session = new SimulationSession({
        onState: (state) => this.ui.playbackBar.onState(state),
        onStockError: (error) => this.onStockError(error),
        // The stock worker's batches share one frame
        onStockPatch: () => {
          if (this._stockFrame) return;
          this._stockFrame = requestAnimationFrame(() => {
            this._stockFrame = 0;
            this.ui.playbackBar.show();
          });
        },
      });
    }

    createUI() {
      return new EasyViewUI(this);
    }

    modalTable() {
      return {
        ...super.modalTable(),
        welcome: { id: 'welcome-modal', view: ViewerWelcomeView, hashOpen: true, skippable: true },
        toolDetails: { id: 'tool-details-modal', view: ToolDetailsView }
      };
    }

    focusZones() {
      return ['cam-toolbar', 'sidebar-left', 'viewport-3d', 'playback-bar', 'sidebar-right'];
    }

    focusFallback() {
      return this.ui.listing.focusTarget();
    }

    registerAppShortcuts() {
      const bar = this.ui.playbackBar;
      this.shortcutManager.registerActions({
        togglePlay: () => bar.togglePlay(),
        stop: () => bar.stop(),
        stepBack: () => bar.step(-1),
        stepForward: () => bar.step(1),
        toStart: () => bar.toStart(),
        toEnd: () => bar.toEnd(),
        addFiles: () => this.openFilePicker()
      });
    }

    /** Escape pauses playback first; with nothing playing, it clears the selected line. */
    handleEscapeKey() {
      if (this.session.state === 'playing') {
        this.ui.playbackBar.pause();
      } else if (this.selectedLine > 0) {
        this.selectedLine = 0;
        this.renderer3D?.setHighlight(null);
        this.ui.selectLine(0);
      }
    }

    bindAppEvents() {
      document.getElementById('toolbar-close-program').addEventListener('click', () => {
        this.closeDropdown();
        this.closeProgram();
      });
      document.getElementById('toolbar-paste-program').addEventListener('click', () => {
        this.closeDropdown();
        this.pasteProgram();
      });
      window.addEventListener('settingschange', e => this.onSettingsChanged(e.detail.path));
      document.addEventListener('paste', e => this.onPaste(e));
    }

    /** The 3D view is the app: it mounts at start, then the start-up modal opens over it. */
    async onFinalize() {
      try {
        const view = await this.open3DPreview(document.getElementById('viewport-3d'));
        this.ui.controls.init(view);
        this.ui.playbackBar.bind(this.session, view);
        view.setActive(true);
      } catch (error) {
        console.error('[EasyView] 3D view failed:', error);
        this.ui.setStatus(i18n.t('messages.view.view3dFailed', { error }), 'error');
        this.ui.playbackBar.bind(this.session, null);
      }
      this.modalManager.showStartupModal();
      this.whenSettled(() => window.SimulationWorkerClient.warmUp());
    }

    on3DPick(hit) {
      if (hit.layer === 'program' && hit.line > 0) this.selectLine(hit.line, { scroll: true });
    }

    // Intake

    /**
     * One file into the Files list. The first program a batch loads opens inside the batch's task,
     * so its parse runs under the same overlay; the rest wait in the list.
     * @param {File} file
     * @param {string} route - 'program', the profile's route for G-code
     */
    async processFile(file, route) {
      // TODO(mesh-view) - a mesh or object file (STL, OBJ, STEP) and SVGs takes no listing: its
      // objects show by name, as EasyShape5000's scene list shows contents, just without grouping
      // and ungrouping functionality
      if (route !== 'program') return;
      this.files.push({ name: file.name, file });
      const index = this.files.length - 1;
      if (this.fileTally.loaded === 0) {
        await this.loadProgram(index);
        return;
      }
      this.ui.showPrograms(this.fileNames(), this.openIndex);
      this.ui.reportFileLoaded(file.name, { key: 'messages.files.programListed', values: { file: file.name } });
    }

    /**
     * Text into the Files list, as a drop adds a file: the formats sniff it, and text none of them
     * claims opens as a program, so its parse says what is wrong with it.
     * @param {string} text
     * @returns {Promise} settles once the load has run
     */
    openText(text) {
      const name = i18n.t('panels.commands.pastedName');
      const file = new File([text], name, { type: 'text/plain' });
      return this.ingestFiles(
        [file],
        async (pasted) => (await this.routeFile(pasted)) ?? 'program',
      );
    }

    /** A paste outside every field, the listing and its empty state included, opens as a program. */
    onPaste(e) {
      if (e.target.closest?.('input, textarea, select, [contenteditable]')) return;
      if (this.intakeRefused()) return;
      const text = e.clipboardData?.getData('text/plain') ?? '';
      if (!text.trim()) return;
      e.preventDefault();
      this.openText(text);
    }

    /** Reads G-code from the clipboard (for touch devices without Ctrl+V). */
    async pasteProgram() {
      if (this.intakeRefused()) return;
      if (!navigator.clipboard?.readText) {
        this.ui.setStatus(i18n.t('messages.files.clipboardUnavailable'), 'error');
        return;
      }
      let text;
      try {
        text = await navigator.clipboard.readText();
      } catch (error) {
        this.ui.setStatus(i18n.t('messages.files.clipboardFailed', { error }), 'error');
        return;
      }
      if (!text.trim()) {
        this.ui.setStatus(i18n.t('messages.files.clipboardEmpty'), 'info');
        return;
      }
      await this.openText(text);
    }

    // Programs

    /** @param {number} index - into the Files list */
    async openProgram(index) {
      if (index === this.openIndex || !this.files[index]) return;
      const label = { key: 'progress.loadingFile', values: { file: this.files[index].name } };
      await this.ui.runTask(label, () => this.loadProgram(index));
    }

    /**
     * Parses one file of the list, opens it in the session and shows it. A file that does not
     * parse leaves the open program as it was.
     */
    async loadProgram(index) {
      const entry = this.files[index];
      // A file that cannot open leaves the list, and the open program stays as it was
      const fail = (error, detail) => {
        console.error(`[EasyView] Could not load ${entry.name}:`, detail);
        this.files.splice(index, 1);
        if (index < this.openIndex) this.openIndex--;
        this.ui.setStatus(i18n.t('messages.files.loadFailed', { file: entry.name, error }), 'error');
        this.ui.showPrograms(this.fileNames(), this.openIndex);
      };
      let text, parsed;
      try {
        text = await entry.file.text();
        parsed = await this.session.openSource(text, {
          settings: this.core.settings,
          sources: this.core.settingSources,
          edits: {},
          tools: {},
        });
      } catch (error) {
        // openSource throws only when the simulation itself fails: a file that does not parse
        // comes back as !success
        fail(error, error);
        return;
      }
      if (!parsed.success) {
        if (!parsed.superseded) fail(i18n.format(parsed.errors[0]), parsed.errors);
        return;
      }
      this.text = text;
      this.warnings = parsed.warnings;
      this.openIndex = index;
      this.edits = {};
      this.toolEdits = {};
      this.selectedLine = 0;
      this.ui.showPrograms(this.fileNames(), index);
      this.ui.setProgramOpen(true);
      this.ui.listing.setProgram({ program: this.program, text, classes: this.session.classes });
      this.ui.selectLine(0);
      this.ui.renderProgram(this.summary());
      this.ui.renderContext(this.contextView());
      this.ui.playbackBar.reset();
      this.ui.playbackBar.show();
      this.ui.zoomFit();
      const moves = { key: 'status.moveCount', values: { count: this.program.count } };
      const message = { key: 'messages.files.programLoaded', values: { file: entry.name, moves } };
      this.ui.reportFileLoaded(entry.name, message, parsed.warnings);
    }

    /**
     * Takes the open program out of the Files list.
     * @param {{quiet?: boolean}} [options] - quiet: no status line, for a replacing load
     */
    closeProgram({ quiet = false } = {}) {
      if (this.openIndex < 0) return;
      const [entry] = this.files.splice(this.openIndex, 1);
      this.session.close();
      this.renderer3D?.showPosition(null);
      this.text = '';
      this.warnings = [];
      this.edits = {};
      this.toolEdits = {};
      this.openIndex = -1;
      this.selectedLine = 0;
      this.ui.showPrograms(this.fileNames(), -1);
      this.ui.showEmpty();
      if (!quiet) this.ui.setStatus({ key: 'messages.files.programClosed', values: { file: entry.name } }, 'info');
    }

    fileNames() {
      return this.files.map(entry => entry.name);
    }

    openFileName() {
      return this.files[this.openIndex]?.name ?? '';
    }

    // Playback
    /** Where a run from stopped or ended starts: the selected line's first move, else the start. */
    startMove() {
      return this.selectedLine > 0 ? ToolpathProgram.movesOfLine(this.program, this.selectedLine).first : 0;
    }

    /** @param {number} line - 1-based, of the open program */
    lineText(line) {
      return ToolpathProgram.lineText(this.program, this.text, line);
    }

    /** A carver failed: its rows stay as they are. */
    onStockError(error) {
      console.error('[EasyView] Material removal failed:', error);
      this.ui.setStatus({ key: 'messages.stock.removalFailed', values: { error: error.i18n ?? error.message } }, 'error');
    }

    // Selection

    /**
     * Highlights a line's command and moves the cursor to its start, as NCViewer does: playback
     * pauses there, and after Stop, Play starts there.
     * @param {number} line - 1-based source line
     */
    selectLine(line, { scroll = false } = {}) {
      if (!this.program) return;
      const moves = ToolpathProgram.movesOfLine(this.program, line);
      this.selectedLine = line;
      this.renderer3D?.setHighlight(moves.end > moves.first ? moves : null);
      this.ui.selectLine(line, { scroll });
      this.session.seekMove(moves.first);
      this.ui.playbackBar.show();
    }

    // Context

    /** A 4th Axis or stock field changed. */
    setContextValue(name, value) {
      this.edits[name] = value;
      this.applyContext();
    }

    /** The default margins round the cuts, over a record's and the user's. */
    defaultStockMargins() {
      if (!this.program) return;
      Object.assign(this.edits, ToolpathContext.STOCK_MARGINS);
      this.applyContext();
    }

    /**
     * @param {Object[]} rows - index, type and geometry, from Tool Details
     * @returns {Promise} the context's update
     */
    setToolDetails(rows) {
      for (const row of rows) {
        const edit = ToolpathContext.toolEdit(this.program.tools[row.index], row);
        if (edit) this.toolEdits[row.index] = edit;
        else delete this.toolEdits[row.index];
      }
      return this.applyContext();
    }

    async applyContext() {
      if (!this.program) return;
      const seq = ++this._contextSeq;
      try {
        await this.session.applyContextInput({
          settings: this.core.settings,
          sources: this.core.settingSources,
          edits: this.edits,
          tools: this.toolEdits,
        });
      } catch (error) {
        console.error('[EasyView] Context failed:', error);
        this.ui.setStatus({ key: 'messages.view.contextFailed', values: { error: error.i18n ?? error.message } }, 'error');
        return;
      }
      if (seq !== this._contextSeq || !this.program) return;
      this.ui.renderProgram(this.summary());
      this.ui.refreshContext(this.contextView());
      this.ui.playbackBar.show();
    }

    toolRows() {
      return this.context.tools.map(({ index, number, type, geometry, source }) => ({ index, number, type, geometry, source }));
    }

    /**
     * Once per file, as a run starts: asks for the tools nobody described, while the stock is
     * shown.
     * @returns {boolean} whether Tool Details opened
     */
    askForTools() {
      const entry = this.files[this.openIndex];
      if (!entry || this.askedTools.has(entry)) return false;
      if (this.core.settings.simulation.stockMode === 'off') return false;
      if (!this.context.tools.some((tool) => tool.source === 'default')) return false;
      this.askedTools.add(entry);
      this.modalManager.showModal('toolDetails', { play: true });
      return true;
    }

    /** Machine motion and the stock settings feed the context; speed and follow are read where they act. */
    onSettingsChanged(path) {
      if (!this.program || !path) return;
      if (path.startsWith('machine.') || path.startsWith('simulation.stock')) this.applyContext();
    }

    // Views

    summary() {
      const program = this.program;
      return {
        file: this.openFileName(),
        lines: program.lineCount,
        moves: program.count,
        tools: this.context.tools.map(tool => ({ number: tool.number, diameter: tool.geometry.diameter })),
        time: this.session.timing.total,
        unfed: this.session.timing.unfed,
        distance: { feed: program.totals.feedLength, rapid: program.totals.rapidLength },
        inch: program.modes.inch,
        bounds: program.bounds.all,
        rotaryWord: program.rotaryWord,
        warnings: this.warnings.length
      };
    }

    contextView() {
      const { values, sources, stock } = this.context;
      return { values, sources, stockShape: stock.shape };
    }
  }

  // Bootstrap
  let ctrl = null;

  async function startViewApp() {
    if (ctrl) return ctrl;
    ctrl = new EasyViewController();
    await ctrl.initialize();
    return ctrl;
  }

  window.startViewApp = startViewApp;
})();