/*!
 * @file        ui/ui-modal-export.js
 * @description The CAM apps' Export Manager - options, file plan, G-code preview and the export
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function () {
  'use strict';

  // The gated options by intent field. CamCore.settleExportIntent decides which apply.
  const TOGGLES = {
    singleFile: 'exporter-single-file',
    splitDrills: 'exporter-split-drills',
    zip: 'exporter-zip',
    includeComments: 'exporter-include-comments',
    verboseComments: 'exporter-verbose-comments',
    optimize: 'exporter-optimize-paths',
    toolChanges: 'exporter-tool-changes',
    groupByTool: 'exporter-group-by-tool'
  };
  const byId = id => document.getElementById(id);

  /**
   * The Export Manager. Which options a job can use, which files it writes and the programs in
   * them are CamCore's decisions; this view reads the panel into a wanted intent, shows what the
   * core settled it to, and runs the calculation and the export under a task.
   */
  class ExportManagerView extends ModalView {
    constructor(host, modal, name) {
      super(host, modal, name);
      this.operations = []; // the job's operations, sorted for export
      this.settled = null; // the last settleExportIntent answer
      byId('exporter-calculate-btn').addEventListener('click', () => this.calculate());
      byId('exporter-execute-btn').addEventListener('click', () => this.runExport());
      // A tick is recorded as data-wanted before anything reads it: a gate
      // may untick an option that cannot apply, and refresh gives the
      // choice back once it can.
      const wire = (id, after) => {
        const toggle = byId(id);
        toggle.addEventListener('change', () => {
          toggle.dataset.wanted = String(toggle.checked);
          after();
        });
      };
      const replan = () => {
        this.refresh();
        this.invalidateCalculated();
      };
      // These change which files exist or which tools a file holds.
      for (const id of ['exporter-single-file', 'exporter-split-drills', 'exporter-tool-changes']) {
        wire(id, replan);
      }
      // These change the program text only.
      for (const id of [
        'exporter-group-by-tool',
        'exporter-verbose-comments',
        'exporter-optimize-paths'
      ]) {
        wire(id, () => this.invalidateCalculated());
      }
      // Comments change the program text and gate the verbose option.
      wire('exporter-include-comments', replan);
      // Delivery only - calculated programs stay valid.
      wire('exporter-zip', () => this.refresh());
      // The base name only changes file names, so only the summary redraws.
      byId('exporter-filename').addEventListener('input', () => {
        const intent = { ...this.settled.intent, baseName: this.baseName() };
        this.renderSummary(this.ctrl.core.planExportFiles(intent), intent);
      });
      byId('exporter-preview-select').addEventListener('change', e =>
        this.showProgram(e.target.value)
      );
      byId('exporter-copy-btn').addEventListener('click', () => this.copyProgram());
      // The (?) help on every option, from modals.exporter.*: what the option
      // does and when it applies. Why it is off right now is the row's own note.
      // Worded when shown, so a language change reaches them.
      const help = key => () => ({ title: i18n.t(`${key}.label`), text: i18n.t(`${key}.help`) });
      const attachTo = (inputId, key) => {
        // The laser and stencil blocks are EasyTrace's only
        const label = byId(inputId)?.closest('.property-field').querySelector('label');
        if (label) TooltipManager.attachWithIcon(label, help(key), { showOnFocus: true });
      };
      attachTo('exporter-filename', 'modals.exporter.filename');
      for (const [field, id] of Object.entries(TOGGLES)) {
        attachTo(id, `modals.exporter.${field}`);
      }
      attachTo('laser-exporter-padding', 'params.laserExportPadding');
      attachTo('stencil-exporter-padding', 'params.stencilExportPadding');
      const hoverHelp = { 'exporter-order-help': 'order', 'exporter-calculate-btn': 'calculate' };
      for (const [id, key] of Object.entries(hoverHelp)) {
        TooltipManager.attach(byId(id), help(`modals.exporter.${key}`), { showOnFocus: true });
      }
      window.addEventListener('settingschange', () => {
        // The post decides the G-code extension, the laser format the PNG/SVG split.
        this.invalidateCalculated();
        if (this.host.activeModal === this.modal) this.refresh();
      });
    }

    /**
     * What is on screen is decided here, once per open, from what this job could ever use;
     * refresh only enables and disables after this. Class toggles, not inline display, so the
     * CSS grid stays in control.
     * @param {Object} options - operations: the export-ready operations
     */
    show(options) {
      const { ctrl } = this;
      const core = ctrl.core;
      this.operations = ctrl.registry.sortForExport(options.operations);
      this.ui.debug(`[ExportManager] Opening with ${this.operations.length} operation(s)`);
      const all = this.operations;
      const classes = new Set(all.map(op => core.machineClassOf(op)));
      const hasCNC = classes.has('router');
      const hasLaser = classes.has('laser');
      const hasVector = [...classes].some(cls => cls !== 'router' && cls !== 'laser');
      const board = all.filter(op => core.machineClassOf(op) === 'router' && op.type !== 'stencil');
      const splittable = core.splittableDrills(board).length > 0;
      // The laser and stencil blocks are EasyTrace's only
      const show = (id, visible) => byId(id)?.classList.toggle('is-hidden', !visible);
      show('exporter-cnc-options', hasCNC);
      show('exporter-cnc-preview', hasCNC);
      show('exporter-calculate-btn', hasCNC);
      show('exporter-laser-options', hasLaser);
      show('exporter-stencil-options', hasVector);
      show('exporter-single-file-field', core.planExportFiles({ operations: all }).canCombine);
      show('exporter-split-drills-field', splittable);
      show('exporter-zip-field', all.length > 1 || splittable);
      show('exporter-group-by-tool-field', board.length > 1);
      // Without CNC work the preview column is gone and the options take its width.
      this.modal.querySelector('.gcode-options').classList.toggle('is-full-width', !hasCNC);
      // What the G-code depends on, named where it is exported: the post
      // and, when a custom file supplied it, the tool library.
      if (hasCNC) {
        const post = core.settings.gcode.postProcessor;
        byId('post-summary-label').textContent = this.ui.postLabel(post);
        const library = ctrl.customFiles.sourceOf('toolLibrary', 'library');
        show('tool-library-summary', library !== null);
        if (library !== null) byId('tool-library-summary-label').textContent = library;
      }
      // Laser and vector work only exist in apps that keep the laser settings.
      if (hasLaser) {
        byId('laser-exporter-padding').value = core.settings.laser.exportPadding;
        const profile = core.graphicsExporter.getProfileInfo(core.settings.laser.activeProfile);
        if (profile) byId('laser-profile-summary-label').textContent = this.ui.laserLabel(profile.id);
      }
      if (hasVector) byId('stencil-exporter-padding').value = core.settings.laser.exportPadding;
      this.renderOperations();
      // Rebuilt on every open: the header's date and the operation labels are not in
      // exportIntentKey.
      this.invalidateCalculated();
      this.refresh();
    }

    /** The operation list in cut order: a checkbox and a format badge per operation. */
    renderOperations() {
      const list = byId('exporter-operation-order');
      list.replaceChildren();
      const core = this.ctrl.core;
      const cncExt = core.gcodeGenerator.getProcessorInfo(core.settings.gcode.postProcessor).fileExtension.slice(1).toUpperCase();
      const badgeClass = { router: 'cnc', laser: 'laser' };
      const replan = () => {
        this.refresh();
        this.invalidateCalculated();
      };
      for (const op of this.operations) {
        const item = document.createElement('div');
        item.className = 'file-node-content';
        item.dataset.operationId = op.id;
        // The badge is the format the operation is written in. In a PNG
        // laser job that differs per operation: cut-through work stays SVG.
        const format = core.exportFormatOf(op);
        const route = badgeClass[core.machineClassOf(op)] || 'stencil';
        item.innerHTML = `
          <input type="checkbox" class="exporter-op-checkbox" id="exp-check-${op.id}" checked>
          <label for="exp-check-${op.id}">
            <span class="exporter-op-name"></span>
            <span class="exporter-route-badge exporter-route-badge--${route}">${format === 'gcode' ? cncExt : format.toUpperCase()}</span>
          </label>
          `;
        const label = i18n.t('messages.export.operationLabel', {
          type: { key: `ops.${op.type}.short` },
          name: op.file.name
        });
        item.querySelector('.exporter-op-name').textContent = label;
        item.querySelector('input').addEventListener('change', replan);
        // A stencil is its own job on its own material, and the cut that frees the part runs
        // last: neither takes part in the board's processing order.
        if (op.type === 'stencil') {
          item.dataset.locked = 'true';
          item.title = i18n.t('modals.exporter.stencilSeparate');
        } else if (core.getHandler(op.type).getToolpathPolicy().releasesPart) {
          item.dataset.locked = 'true';
          item.title = i18n.t('modals.exporter.releasesPartLast');
        }
        list.appendChild(item);
      }
      UIControls.makeSortable(
        list,
        '.file-node-content',
        (msg, level) => this.ui.setStatus(msg, level),
        replan
      );
    }

    /** @returns {string} the typed base name, without an extension */
    baseName() {
      const typed = byId('exporter-filename').value.trim();
      return typed.replace(/\.[^/.]+$/, '');
    }

    /**
     * The panel read as a wanted intent - the checked operations in list order, each option as
     * the user last set it - and CamCore's answer to it.
     * @returns {{intent: Object, reasons: Object, plan: Object, tooling: Object, support: Object}}
     */
    settle() {
      const operations = [];
      // Document order IS the cut order. Do not sort.
      for (const item of byId('exporter-operation-order').querySelectorAll('.file-node-content')) {
        if (!item.querySelector('.exporter-op-checkbox').checked) continue;
        const op = this.operations.find(o => o.id === item.dataset.operationId);
        if (op) operations.push(op);
      }
      const wanted = { operations };
      for (const [field, id] of Object.entries(TOGGLES)) {
        const toggle = byId(id);
        // The user's choice, from the markup default until they make one: not
        // whatever state the browser restored on reload.
        toggle.dataset.wanted ??= String(toggle.defaultChecked);
        wanted[field] = toggle.dataset.wanted === 'true';
      }
      // The padding fields are EasyTrace's only
      const number = id => {
        const value = parseFloat(byId(id)?.value);
        return Number.isFinite(value) ? value : undefined;
      };
      wanted.baseName = this.baseName();
      wanted.laserPadding = number('laser-exporter-padding');
      wanted.stencilPadding = number('stencil-exporter-padding');
      wanted.stock = this.ctrl.exportStock();
      return this.ctrl.core.settleExportIntent(wanted, this.ctrl.parameterStore);
    }

    /**
     * Re-derives the panel from one settled intent. An option that cannot apply is unticked as
     * well as greyed - what is ticked is what gets written - and its row says why; the user's own
     * choice stays in data-wanted and returns when the option applies again.
     */
    refresh() {
      this.settled = this.settle();
      const { intent, reasons, plan, tooling, support } = this.settled;
      for (const [field, id] of Object.entries(TOGGLES)) {
        const toggle = byId(id);
        toggle.disabled = reasons[field] !== null;
        toggle.checked = !toggle.disabled && toggle.dataset.wanted === 'true';
        // Optimize is never closed and has no note
        const note = toggle.closest('label').querySelector('.option-reason');
        if (note) note.textContent = reasons[field] ? i18n.format(reasons[field]) : '';
      }
      // A shared T number only matters where a T word picks the cutter.
      this.renderToolNotice(support.hint, intent.toolChanges ? tooling.shared : []);
      // Order only matters inside a file that holds several operations.
      byId('exporter-operation-order').classList.toggle(
        'is-orderable',
        plan.files.some(file => file.operationIds.length > 1)
      );
      // Each route's options dim when none of its operations are checked.
      const core = this.ctrl.core;
      const classes = new Set(intent.operations.map(op => core.machineClassOf(op)));
      const hasCNC = classes.has('router');
      const hasVector = [...classes].some(cls => cls !== 'router' && cls !== 'laser');
      byId('exporter-cnc-options').classList.toggle('is-disabled', !hasCNC);
      byId('exporter-cnc-preview').classList.toggle('is-disabled', !hasCNC);
      byId('exporter-laser-options')?.classList.toggle('is-disabled', !classes.has('laser'));
      byId('exporter-stencil-options')?.classList.toggle('is-disabled', !hasVector);
      byId('exporter-calculate-btn').disabled = !hasCNC;
      this.renderSummary(plan, intent);
    }

    /**
     * One line naming what Export writes - the archive, or the count per format - with every
     * file name in its tooltip. A full list would reflow the panel on every toggle, and the
     * G-code names are already in the preview selector.
     */
    renderSummary(plan, intent) {
      // An empty field shows the base name the files will carry.
      byId('exporter-filename').placeholder = plan.baseName;
      const line = byId('exporter-summary');
      const { files } = plan;
      line.title = files.map(file => file.filename).join('\n');
      if (files.length < 2) {
        line.textContent = files[0]?.filename || i18n.t('modals.exporter.summary.none');
        return;
      }
      const counts = new Map();
      for (const file of files) {
        const ext = file.filename.split('.').pop().toUpperCase();
        counts.set(ext, (counts.get(ext) || 0) + 1);
      }
      const kinds = i18n.list(
        [...counts].map(([format, count]) =>
          i18n.t('modals.exporter.summary.kind', { count, format })
        ),
        'unit'
      );
      line.textContent = intent.zip
        ? i18n.t('modals.exporter.summary.zip', { name: `${plan.baseName}.zip`, kinds })
        : i18n.t('modals.exporter.summary.files', { count: files.length, kinds });
    }

    /**
     * Tooling notes, last in the CNC block so appearing pushes nothing the user is about to
     * click. `hint` is a real problem - a file needs a swap the post cannot make - and always
     * shows. `shared` lists T numbers carried by different sizes; the caller passes it only
     * while tool changes are on, because with them off one T word is emitted, nothing swaps and
     * the number is decorative. Grouped by number, so three operations on T1 read as one thing
     * to look at, not three problems. Text nodes only: the labels carry file names.
     */
    renderToolNotice(hint, shared) {
      const panel = byId('exporter-tool-warning');
      const el = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
      panel.textContent = '';
      panel.className = hint || shared.length > 0 ? 'export-gate' : 'is-hidden';
      if (hint) panel.appendChild(el('p', i18n.format(hint)));
      if (shared.length === 0) return;
      const list = document.createElement('ul');
      for (const s of shared) {
        const sizes = s.entries.map(e => ({
          key: 'modals.exporter.toolNotice.size',
          values: { diameter: e.diameter.toFixed(2), label: e.label }
        }));
        list.appendChild(el('li', i18n.t('modals.exporter.toolNotice.shared', { number: s.number, sizes })));
      }
      panel.append(
        el('strong', i18n.t('modals.exporter.toolNotice.title')),
        list,
        el('p', i18n.t('modals.exporter.toolNotice.text'))
      );
    }

    /** G-code is only reusable while nothing that shapes it has moved. */
    invalidateCalculated() {
      this.ctrl.core.exportPrograms = { key: null, results: null };
      this.resetPreview();
    }

    /**
     * Back to the uncalculated state: empty preview, zeroed stats, no warnings and no program
     * selector - that only appears once a calculation returns more than one program. The prompt
     * is the textarea's placeholder, never its value, so it cannot be copied as if it were G-code.
     */
    resetPreview() {
      const preview = byId('exporter-preview-text');
      preview.value = '';
      preview.placeholder = i18n.t('modals.exporter.previewPlaceholder');
      byId('exporter-line-count').textContent = '0';
      byId('exporter-op-count').textContent = '0';
      byId('exporter-est-time').textContent = '--:--';
      byId('exporter-distance').textContent = i18n.t('common.millimeters', { value: 0 });
      const warnings = byId('exporter-warnings');
      warnings.style.display = 'none';
      warnings.replaceChildren();
      byId('exporter-preview-select').replaceChildren();
      byId('exporter-operation-selector').style.display = 'none';
      this.fitCopyButton();
    }

    /** @param {string} key - a planned file's key */
    showProgram(key) {
      const result = this.ctrl.core.exportPrograms.results?.[key];
      if (!result) return;
      byId('exporter-preview-text').value = result.gcode;
      byId('exporter-line-count').textContent = result.lineCount;
      byId('exporter-op-count').textContent = result.planCount;
      byId('exporter-est-time').textContent = UIControls.formatDuration(result.estimatedTime);
      byId('exporter-distance').textContent = i18n.t('common.millimeters', {value: result.totalDistance.toFixed(1)});
      // Pipeline warnings - dropped rotary/indexed plans above all: a post that
      // cannot emit the operation's route writes an empty program that would
      // otherwise look like a clean export.
      const warnings = byId('exporter-warnings');
      const list = result.warnings || [];
      warnings.style.display = list.length ? '' : 'none';
      warnings.replaceChildren(
        ...list.map(w =>
          Object.assign(document.createElement('div'), {
            className: 'preview-warning',
            textContent: `⚠ ${i18n.format(w)}`
          })
        )
      );
      this.fitCopyButton();
    }

    /** The copy button sits clear of the preview's scrollbar, whose width the OS decides. */
    fitCopyButton() {
      const preview = byId('exporter-preview-text');
      const copy = byId('exporter-copy-btn');
      if (preview.scrollHeight > preview.clientHeight) {
        // offsetWidth includes the borders and the scrollbar, clientWidth neither: 2 is the
        // textarea's 1px left and right borders.
        const scrollbar = preview.offsetWidth - preview.clientWidth - 2;
        copy.style.setProperty('--dynamic-scrollbar-width', `${scrollbar}px`);
        copy.classList.add('has-scrollbar');
      } else {
        copy.classList.remove('has-scrollbar');
      }
    }

    async copyProgram() {
      const preview = byId('exporter-preview-text');
      if (!preview.value) {
        this.ui.setStatus(i18n.t('messages.export.nothingToCopy'), 'warning');
        return;
      }
      const copy = byId('exporter-copy-btn');
      try {
        await navigator.clipboard.writeText(preview.value);
        this.ui.setStatus(i18n.t('messages.export.copied'), 'success');
        copy.classList.add('copy-success');
        setTimeout(() => copy.classList.remove('copy-success'), 2000);
      } catch (error) {
        console.error('[ExportManager] Failed to copy text:', error);
        this.ui.setStatus(i18n.t('messages.export.copyFailed'), 'error');
      }
    }

    /**
     * Calculate: the core runs the job under a task and this renders what comes back. Which
     * operations run, whether they are ready and how they group into programs are CamCore's
     * decisions.
     */
    async calculate() {
      const { ctrl, ui } = this;
      try {
        const { intent } = this.settle();
        const job = await ui.runTask(i18n.t('progress.toolpaths'), () =>
          ctrl.core.computeExportPrograms(intent, ctrl.parameterStore)
        );
        this.resetPreview();
        if (!job.ok) {
          if (job.reason === 'not-ready') {
            const files = job.notReady.map(o => o.file.name);
            ui.setStatus(i18n.t('messages.export.notReady', { files }), 'warning');
          } else {
            ui.setStatus(i18n.t('messages.export.noCncOperations'), 'info');
          }
          return;
        }
        const produced = job.files.filter(file => job.results[file.key]);
        if (produced.length === 0) {
          ui.setStatus(i18n.t('messages.export.noGcode'), 'warning');
          return;
        }
        const select = byId('exporter-preview-select');
        select.replaceChildren(...produced.map(file => new Option(file.filename, file.key)));
        select.value = produced[0].key;
        byId('exporter-operation-selector').style.display = produced.length > 1 ? '' : 'none';
        this.showProgram(produced[0].key);
      } catch (error) {
        console.error('[ExportManager] Calculation failed:', error);
        this.resetPreview();
        ui.setStatus(i18n.t('messages.export.calculationFailed', { error }), 'error');
      }
    }

    /** Export: every planned file, delivered by the controller; the modal closes on success. */
    async runExport() {
      const { ctrl, ui } = this;
      const { intent, plan } = this.settle();
      if (intent.operationIds.length === 0) {
        ui.setStatus(i18n.t('messages.export.noneSelected'), 'warning');
        return;
      }
      // Loose files are paced one by one in WebKit; an archive is one download.
      const paced = !intent.zip && plan.files.length > 1 && ctrl.pacesDownloads;
      try {
        const result = await ui.runTask(
          i18n.t(paced ? 'progress.exportingPaced' : 'progress.exporting'),
          () => ctrl.executeExports(intent)
        );
        if (result.success) {
          ui.setStatus(result.message, result.failures.length > 0 ? 'warning' : 'success');
          this.host.closeModal();
        } else {
          ui.setStatus(result.message || i18n.t('messages.export.producedNothing'), 'warning');
        }
      } catch (error) {
        console.error('[ExportManager] Export failed:', error);
        ui.setStatus(i18n.t('messages.export.failed', { error }), 'error');
      }
    }
  }

  window.ExportManagerView = ExportManagerView;
})();