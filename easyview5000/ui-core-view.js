/*!
 * @file        easyview5000/ui-core-view.js
 * @description EasyView5000 UI orchestrator. Extends BaseAppUI for status, controls, theme and locale; adds the program and command panels, the motion, stock and 4th-axis forms, the playback bar and the viewer's modal views.
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const C = window.CAMConfig.constants;
  // A value the user set, or a default, needs no badge
  const BADGED = new Set(['record', 'note', 'guess', 'fit']);

  class EasyViewUI extends BaseAppUI {
    constructor(ctrl) {
      super(ctrl);
      this.el = null;
      this.playbackBar = null;
      this.listing = null;
      // The open program's views, kept for a re-render after a language change
      this.summary = null;
      this.context = null;
    }

    // Initialization

    /** The panels, the listing, the playback bar and the move toggles, then the empty view. */
    initViews() {
      this.el = this.collectElements();
      const { el, ctrl } = this;
      this.playbackBar = new PlaybackBar(el.playbackBar, {
        lineText: line => ctrl.lineText(line),
        onPosition: position => {
          const line = position.state === 'stopped' ? 0 : position.line;
          this.listing.setCurrent(line, el.follow.checked);
        },
        startMove: () => ctrl.startMove(),
        // A run from stopped or ended asks for the tools nobody described first, then folds the
        // sections a run does not need; the listing and Rendering stay open
        beforeRun: () => {
          if (ctrl.askForTools()) return false;
          for (const section of ['.program-section', '.machine-section', '.stock-section']) {
            UIControls.collapseAllIn(section);
          }
          return true;
        },
        onSpeed: speed => ctrl.core.setSetting('simulation.speed', speed)
      });
      this.playbackBar.setSpeeds(C.simulation.speeds, ctrl.core.settings.simulation.speed);
      this.listing = new ProgramListing(el.listing, el.pager, {
        onSelect: (line, options) => ctrl.selectLine(line, options)
      });
      el.follow.checked = ctrl.core.settings.simulation.follow;
      el.follow.addEventListener('change', () =>
        ctrl.core.setSetting('simulation.follow', el.follow.checked)
      );
      el.goTo.addEventListener('change', () => {
        const line = el.goTo.valueAsNumber;
        if (Number.isInteger(line) && line > 0) ctrl.selectLine(line, { scroll: true });
      });
      el.programSelect.addEventListener('change', () =>
        ctrl.openProgram(Number(el.programSelect.value))
      );
      el.toolsButton.addEventListener('click', () => ctrl.modalManager.showModal('toolDetails'));
      el.emptyOpen.addEventListener('click', () => ctrl.openFilePicker());
      el.emptyPaste.addEventListener('click', () => ctrl.pasteProgram());
      el.stockFit.addEventListener('click', () => ctrl.defaultStockMargins());
      // A toggle per move class; UIControls binds it to the 3D view once that mounts
      for (const { option, color, label } of ToolpathProgram.MOVE_VIEW) {
        const box = document.createElement('label');
        box.className = 'checkbox-control checkbox-label';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = true;
        input.dataset.option = option;
        const swatch = document.createElement('span');
        swatch.className = 'move-swatch';
        swatch.setAttribute('aria-hidden', 'true');
        swatch.style.setProperty('--move-color', `var(--color-render3d-move-${color})`);
        const caption = document.createElement('span');
        caption.dataset.i18n = `params.${label}.label`;
        caption.textContent = i18n.t(caption.dataset.i18n);
        box.append(input, swatch, caption);
        el.moves.append(box);
      }
      this.showEmpty();
    }

    collectElements() {
      const byId = id => document.getElementById(id);
      return {
        programSelect: byId('program-select'),
        programInfo: byId('program-info'),
        toolsButton: byId('program-tools-btn'),
        closeProgram: byId('toolbar-close-program'),
        empty: byId('view-empty'),
        emptyOpen: byId('empty-open-btn'),
        emptyPaste: byId('empty-paste-btn'),
        follow: byId('follow-playback'),
        goTo: byId('go-to-line'),
        listing: byId('program-listing'),
        pager: {
          label: byId('listing-page-label'),
          prev: byId('listing-page-prev'),
          next: byId('listing-page-next')
        },
        moves: byId('move-toggles'),
        playbackBar: byId('playback-bar'),
        rotaryHost: byId('rotary-controls'),
        stockHost: byId('stock-fields'),
        stockFit: byId('stock-fit-btn')
      };
    }

    // BaseAppUI Overrides

    idleStatus() {
      if (!this.summary) return { key: 'status.ready' };
      const moves = { key: 'status.moveCount', values: { count: this.summary.moves } };
      return { key: 'status.programIdle', values: { file: this.summary.file, moves } };
    }

    onLocaleChanged() {
      super.onLocaleChanged();
      this.renderProgram(this.summary);
      this.renderContext(this.context);
      this.playbackBar.refreshText();
      this.listing.refreshText();
    }

    /** Show Toolpaths holds the move toggles: while it is off they keep their state, greyed out. */
    onVizToggle(option) {
      if (option !== 'showToolpaths') return;
      const shown = document.getElementById('show-toolpaths').checked;
      for (const box of this.el.moves.querySelectorAll('input')) box.disabled = !shown;
    }

    // Settings

    /** Machine motion and the stock display: the only settings this page shows. */
    machineHosts() {
      return {
        motion: document.getElementById('machine-motion-fields'),
        stockView: document.getElementById('stock-view-fields')
      };
    }

    /**
     * The settings forms, rendered again when custom files bring new options or the language
     * changes: Dwell P Counts shows the open program's unit again, badged, over the setting.
     */
    renderMachineSettings() {
      super.renderMachineSettings();
      this.showDwellUnit(this.context);
    }

    // Programs

    /**
     * @param {string[]} names - the Files list, in arrival order
     * @param {number} openIndex - the open file, or -1
     */
    showPrograms(names, openIndex) {
      const select = this.el.programSelect;
      select.replaceChildren(...names.map((name, index) => new Option(name, String(index))));
      // Inserted options select the first; -1 must select none, so every file can be picked
      select.selectedIndex = openIndex;
      select.disabled = names.length === 0;
    }

    /** Enables what needs an open program, and hides the empty view while one is. */
    setProgramOpen(open) {
      const el = this.el;
      el.empty.hidden = open;
      el.closeProgram.disabled = !open;
      el.toolsButton.disabled = !open;
      el.stockFit.disabled = !open;
      this.playbackBar.setEnabled(open);
    }

    showEmpty() {
      this.setProgramOpen(false);
      this.renderProgram(null);
      this.renderContext(null);
      this.listing.setProgram(null);
      this.playbackBar.reset();
      this.el.goTo.value = '';
    }

    /**
     * @param {?Object} summary - file, lines, moves, tools ({number, diameter}), time
     *  and unfed (seconds, and moves with no feed rate), distance ({feed, rapid}, mm),
     *  inch, bounds, rotaryWord, warnings (a count); null while no program is open.
     */
    renderProgram(summary) {
      this.summary = summary;
      const info = this.el.programInfo;
      if (!summary) {
        info.replaceChildren(this.note('program-info-empty', 'panels.program.none'));
        return;
      }
      const label = key => i18n.t(['panels', 'program', key]);
      const range = (min, max) => i18n.t('panels.program.values.range', {min: UIControls.formatCoordinate(min),max: UIControls.formatCoordinate(max)});
      const tools = summary.tools.map(({ number, diameter }) => number === null
        ? i18n.t('panels.program.values.toolUnnamed', { diameter })
        : i18n.t('panels.program.values.toolDiameter', { number, diameter })
      );
      const time = UIControls.formatDuration(summary.time);
      const b = summary.bounds;
      const rows = [
        [label('file'), summary.file],
        [label('lines'), i18n.number(summary.lines)],
        [label('moves'), i18n.number(summary.moves)],
        [label('tools'), tools.length > 0 ? i18n.list(tools, 'unit') : i18n.t('panels.program.values.none')],
        [label('time'), summary.unfed > 0 ? i18n.t('panels.program.values.timeUnfed', { time, count: summary.unfed }) : time],
        [label('distance'), i18n.t('panels.program.values.distance', {feed: UIControls.formatCoordinate(summary.distance.feed), rapid: UIControls.formatCoordinate(summary.distance.rapid)})],
        [label('units'), i18n.t(summary.inch ? 'panels.program.values.inch' : 'panels.program.values.mm')],
        ['X', range(b.minX, b.maxX)],
        ['Y', range(b.minY, b.maxY)],
        ['Z', range(b.minZ, b.maxZ)],
        [label('rotary'), summary.rotaryWord ?? i18n.t('panels.program.values.none')],
        [label('warnings'), i18n.t('panels.program.values.warnings', { count: summary.warnings })]
      ];
      const list = document.createElement('div');
      list.className = 'stats-display';
      for (const [name, value] of rows) {
        const item = document.createElement('div');
        item.className = 'stat-item';
        const term = document.createElement('span');
        term.className = 'stat-label';
        term.textContent = name;
        const detail = document.createElement('span');
        detail.className = 'stat-value';
        detail.textContent = value;
        detail.title = value;
        item.append(term, detail);
        list.append(item);
      }
      info.replaceChildren(list);
    }

    // Per-program context

    /**
     * The 4th Axis fields and the stock box, from the open program's context. The route shows
     * for every program: one without a rotary word may still carry the turn on Y (wrapped-linear).
     * @param {?Object} context - values and sources by parameter name, and stockShape (box,
     *   cylinderX or cylinderY); null while no program is open
     */
    renderContext(context) {
      this.context = context;
      this.showDwellUnit(context);
      const { rotaryHost, stockHost } = this.el;
      if (!context) {
        rotaryHost.replaceChildren(this.note('section-empty', 'panels.program.none'));
        stockHost.replaceChildren(this.note('section-empty', 'panels.program.none'));
        return;
      }
      // stockShape is no field: the stock fields' conditionals read it from the bag
      const values = { ...context.values, stockShape: context.stockShape };
      for (const [host, category] of [[rotaryHost, 'rotary'], [stockHost, 'stock']]) {
        const fields = this.ctrl.parameterStore.definitionsIn(category).map((definition) => {
          const value = context.values[definition.name];
          const field = this.ctrl.inputRenderer.createField(definition, value, {
            idPrefix: 'program-',
            onChange: (param, value) => this.ctrl.setContextValue(param, value),
          });
          this.setBadge(field, context.sources[definition.name]);
          return field;
        });
        host.replaceChildren(...fields);
        this.ctrl.inputRenderer.applyConditionals(host, values);
        UIControls.setupPropertyGridNavigation(host);
      }
    }

    /**
     * The open program's context after an edit: values, source badges and conditionals change in
     * place, so focus stays where it was.
     * @param {Object} context - as renderContext takes it
     */
    refreshContext(context) {
      this.context = context;
      this.showDwellUnit(context);
      const values = { ...context.values, stockShape: context.stockShape };
      for (const [host, category] of [[this.el.rotaryHost, 'rotary'], [this.el.stockHost, 'stock']]) {
        for (const definition of this.ctrl.parameterStore.definitionsIn(category)) {
          const field = host.querySelector(`.property-field[data-param="${definition.name}"]`);
          if (!field) continue;
          const value = context.values[definition.name];
          const input = field.querySelector('input, select');
          if (input) input.value = value ?? (definition.nullable ? '' : 0);
          this.setBadge(field, context.sources[definition.name]);
        }
        this.ctrl.inputRenderer.applyConditionals(host, values);
      }
    }

    /**
     * Dwell P Counts as the open program runs it: a unit the file records shows, badged, in
     * place of the setting until the user sets one.
     * @param {?Object} context - as renderContext takes it; null shows the setting
     */
    showDwellUnit(context) {
      const field = this.machineHosts().motion.querySelector(
        '.property-field[data-param="dwellUnit"]'
      );
      field.querySelector('select').value =
        context?.values.dwellUnit ?? this.ctrl.core.settings.machine.motion.dwellUnit;
      this.setBadge(field, context?.sources.dwellUnit);
    }

    /** The label's badge for where a value came from; none for the user's own or a default. */
    setBadge(field, source) {
      field.querySelector('.field-source')?.remove();
      if (!BADGED.has(source)) return;
      const badge = document.createElement('span');
      badge.className = 'field-source';
      badge.textContent = i18n.t(['form', 'source', source]);
      field.querySelector('label').append(badge);
    }

    note(className, key) {
      const note = document.createElement('p');
      note.className = className;
      note.textContent = i18n.t(key);
      return note;
    }

    // Playback

    selectLine(line, { scroll = false } = {}) {
      this.listing.select(line, { scroll });
      this.el.goTo.value = line > 0 ? String(line) : '';
    }
  }

  window.EasyViewUI = EasyViewUI;
})();