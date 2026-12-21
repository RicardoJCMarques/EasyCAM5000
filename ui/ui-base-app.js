/*!
 * @file        ui/ui-base-app.js
 * @description Shared base UI core class - what every app's UI has: the status line and tasks, the file and custom-file reports, static tooltips, collapsibles, sidebar navigation, markup normalization, theme and locale hooks and zoom through the 3D view. BaseCamUI adds the CAM half.
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  class BaseAppUI {
    constructor(ctrl) {
      this.ctrl = ctrl;
      this.core = ctrl.core;
      this.statusManager = null;
      this.controls = null;
      window.addEventListener('themechange', () => this.onThemeChanged());
      window.addEventListener('localechange', () => this.onLocaleChanged());
    }

    /**
     * Builds the UI in dependency order: the status line before anything reports, the settings
     * forms before the panels that gate against them, the app's views before the passes that walk
     * the sidebars. `controls` starts with what needs no view (the viz panel button, the debug
     * toggle); whoever owns the view it toggles initialises the rest. A throw reaches
     * AppController.initialize, which reports it.
     */
    async init() {
      this.statusManager = new StatusManager(this);
      // The settings store reports a failed settings save once per session.
      window.addEventListener('settingsnotsaved', () =>
        this.setStatus({ key: 'messages.storage.settingsNotSaved' }, 'warning')
      );
      this.controls = new UIControls(this);
      UIControls.setupVizPanelButton();
      this.controls.bindDebugToggle();
      this.renderMachineSettings();
      this.initViews();
      UIControls.setupCollapsibles(document);
      UIControls.setupArrowSidebarNav('#sidebar-right');
      this.initStaticTooltips();
      this.watchMarkup();
      this.debug('initialized');
    }

    /** Hook: the app's panels and views, built once the settings forms exist. */
    initViews() {}

    /**
     * Hook: where each machine-settings category mounts. `default` takes every category without
     * a host of its own; with no default, those are not shown.
     * @returns {Object<string, ?HTMLElement>}
     */
    machineHosts() {
      return {};
    }

    /**
     * The settings forms, into machineHosts(); rendered again when custom files bring new options
     * or the language changes.
     */
    renderMachineSettings() {
      this.ctrl.inputRenderer.renderSettingsForm(
        this.machineHosts(),
        this.core.machineSchema(this.ctrl.appProfile)
      );
    }

    /** Hook: a viz panel box has set its renderer option; `action` is its data-action. */
    onVizToggle(option, action) {}

    /**
     * Hook: the status line while nothing else is on it.
     * @returns {string|Object} text or a message descriptor
     */
    idleStatus() {
      return { key: 'status.ready' };
    }

    /**
     * Help icons on static controls: data-i18n-help names a params-style
     * { label, help } entry. Worded when shown, so a language change
     * reaches them.
     */
    initStaticTooltips() {
      for (const el of document.querySelectorAll('[data-i18n-help]')) {
        const key = el.dataset.i18nHelp;
        window.TooltipManager.attachWithIcon(el, () => ({
          title: i18n.t(`${key}.label`),
          text: i18n.t(`${key}.help`)
        }), { showOnFocus: true });
      }
    }

    /**
     * Normalizes markup however it arrives: index.html, a template, a
     * panel, the log.
     * - A sprite icon beside its own text label is decorative. Left
     *   unmarked, an inline <svg> is exposed as a graphics object by
     *   several screen readers, so every button reads its label twice.
     * - A number field writes numbers as every other number on screen is
     *   written (i18n.number: a '.' decimal point). It follows the page's
     *   language otherwise, and Firefox then shows 1,5 beside a readout
     *   that says 1.5.
     * An observer rather than a call at each render site: icons and fields
     * are injected from tree rows, stage nodes, tabs, the drill grid and
     * the log, and a call list goes stale the first time a panel gains one.
     */
    watchMarkup() {
      const mark = root => {
        if (root.nodeType !== 1) return;
        const each = (selector, apply) => {
          if (root.matches(selector)) apply(root);
          root.querySelectorAll(selector).forEach(apply);
        };
        each('svg.cam-icon:not([aria-hidden]):not([role="img"])', svg => {
          svg.setAttribute('aria-hidden', 'true');
          svg.setAttribute('focusable', 'false');
        });
        each('input[type="number"]:not([lang])', input => {
          input.lang = 'en';
        });
      };
      mark(document.body);
      new MutationObserver(records => {
          for (const record of records) record.addedNodes.forEach(mark);
      }).observe(document.body, { childList: true, subtree: true });
    }

    setStatus(message, type = 'normal', options = {}) {
      this.statusManager.updateStatus(message, type, options);
    }

    /** One long action under the task overlay: see ProgressManager.runTask. */
    runTask(label, work, options) {
      return this.statusManager.runTask(label, work, options);
    }

    /**
     * The status line for a loaded file: its summary, with every parser and
     * handler warning as a note, logged on its own line under the file's
     * name. Parser warnings are message descriptors; handler warnings wrap
     * one as { message, severity }.
     * @param {string} file file name
     * @param {string|Object} message
     * @param {Array} [warnings]
     */
    reportFileLoaded(file, message, warnings = []) {
      const notes = warnings.map(w => ({ key: 'messages.files.fileWarning', values: { file, warning: w.message ?? w } }));
      // AppController.ingestFiles sums its batch from these reports.
      const tally = this.ctrl.fileTally;
      if (tally) {
        tally.loaded++;
        tally.warnings += notes.length;
      }
      this.setStatus(message, notes.length > 0 ? 'warning' : 'success', { notes });
    }

    /**
     * The report on imported custom files: one status line, and a warning
     * that lists per file what was added and where to find it, or why it
     * was refused, with its notes. Added posts and laser profiles are new
     * Machine Settings options, so those pickers render again.
     * @param {Object[]} results - CustomFiles.importFiles()
     */
    reportCustomFiles(results) {
      if (results.some(result => result.entry)) this.renderMachineSettings();
      const added = results.filter(result => result.problems.length === 0);
      const summary = {
        key: 'customFiles.report.summary',
        values: { added: added.length, refused: results.length - added.length }
      };
      this.setStatus(summary, added.length === results.length ? 'success' : 'warning');
      const line = (parent, message) => {
        const item = document.createElement('li');
        item.textContent = i18n.format(message);
        parent.append(item);
        return item;
      };
      this.ctrl.modalManager.showWarning({ key: 'customFiles.report.title' }, summary, {
        onShow: modal => {
          const list = document.createElement('ul');
          list.className = 'custom-files-report';
          for (const result of results) {
            const ok = result.problems.length === 0;
            const { entry } = result;
            const item = entry && {
              key: entry.previous ? 'customFiles.report.itemReplacing' : entry.replaced ? 'customFiles.report.itemReplaced' : 'customFiles.report.item',
              values: { kind: { key: `customFiles.kinds.${result.kind}` }, name: entry.label, previous: entry.previous }
            };
            const head = line(list, ok
              ? { key: 'customFiles.report.added', values: { file: result.source, items: [item] } }
              : { key: 'customFiles.report.refused', values: { file: result.source } });
            if (!ok) head.classList.add('is-refused');
            const details = [...result.problems, ...result.notes];
            if (ok) details.push({ key: `customFiles.report.where.${result.kind}` });
            const sub = document.createElement('ul');
            for (const detail of details) line(sub, detail);
            head.append(sub);
          }
          modal.querySelector('.warning-body').append(list);
        }
      });
    }

    /**
     * Viewport controls, shared by the toolbar buttons and the keyboard
     * shortcuts AppController registers. Without a 2D canvas the 3D view
     * owns fit and zoom; BaseCamUI routes them by render mode.
     */
    zoomFit() {
      this.ctrl.renderer3D?.fitToContent();
    }

    zoomIn() {
      this.ctrl.renderer3D?.orbitTool.dolly(window.CAMConfig.constants.renderer.zoom.factor);
    }

    zoomOut() {
      this.ctrl.renderer3D?.orbitTool.dolly(1 / window.CAMConfig.constants.renderer.zoom.factor);
    }

    /** Hook: a theme swap; the 3D view re-reads its palette through AppController. */
    onThemeChanged() {}

    /**
     * A language change. i18n.setLocale has put every data-i18n text back,
     * over whatever script wrote there since; this renders what script
     * owns: the settings forms and the idle status line. Each app adds its own.
     */
    onLocaleChanged() {
      this.renderMachineSettings();
      this.statusManager.updateStatus();
    }

    /**
     * Console line through DebugLog, mirrored to the status panel's debug log.
     */
    debug(message, data = null) {
      if (!DebugLog.enabled()) return;
      DebugLog.log(this.constructor.name, message, data);
      if (!this.statusManager?.debugLog) return;
      let statusMsg = message;
      if (data !== null && data !== undefined) {
        try {
          statusMsg += ` ${JSON.stringify(data)}`;
        } catch {
          statusMsg += ' [Object]';
        }
      }
      this.statusManager.debugLog(statusMsg);
    }
  }

  window.BaseAppUI = BaseAppUI;
})();