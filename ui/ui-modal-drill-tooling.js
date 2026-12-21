/*!
 * @file        ui/ui-modal-drill-tooling.js
 * @description The CAM apps' drill tooling modal - strategy, cutter, T number and feeds per size
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function () {
  'use strict';

  /**
   * Per-row drill tooling. operation.drillTable is the source of truth: this renders it and
   * writes back through DrillHandler, so what stales the operation and what does not stays in
   * one place.
   */
  class DrillToolingView extends ModalView {
    constructor(host, modal, name) {
      super(host, modal, name);
      this.operationId = null;
      this.onChange = null;
      this.stage = 'geometry';
      this.body = modal.querySelector('#drill-tooling-body');
      this.subtitle = modal.querySelector('#drill-tooling-subtitle');
    }

    /**
     * @param {Object} options - operationId; stage, the sidebar stage whose columns it edits;
     *  onChange, run after every edit
     */
    show(options) {
      this.operationId = options.operationId;
      this.onChange = options.onChange ?? null;
      this.stage = options.stage ?? 'geometry';
      this.render();
    }

    render() {
      const operation = this.ctrl.core.store.getOperation(this.operationId);
      const entries = Object.values(operation.drillTable?.rows ?? {});
      if (entries.length === 0) {
        const notice = document.createElement('p');
        notice.className = 'modal-notice';
        notice.textContent = i18n.t('modals.drillTooling.empty');
        this.body.replaceChildren(notice);
        this.subtitle.textContent = '';
        return;
      }
      // By size, each size's hole row before its slot row
      entries.sort((a, b) => a.diameter - b.diameter || a.slots - b.slots);
      this.subtitle.textContent = i18n.t('modals.drillTooling.subtitle', {
        file: operation.file?.name || operation.id,
        count: new Set(entries.map(row => row.diameter)).size
      });
      // Each stage edits the columns of its own sidebar parameters: strategy, cutter and T
      // number at geometry, peck depth at strategy, feeds at machine. Cells marked for another
      // stage are removed; the unmarked columns stay as read-only context.
      const offStage = `[data-stage]:not([data-stage="${this.stage}"])`;
      const view = document.getElementById('drill-tooling-template').content.cloneNode(true);
      view.querySelectorAll(offStage).forEach(el => el.remove());
      for (const th of view.querySelectorAll('th[data-help]')) {
        const column = th.dataset.help;
        TooltipManager.attachWithIcon(th, () => ({
          title: i18n.t(`modals.drillTooling.columns.${column}`),
          text: i18n.t(`modals.drillTooling.help.${column}`)
        }));
      }
      const rowTemplate = document.getElementById('drill-tooling-row-template').content
        .firstElementChild;
      const tbody = view.querySelector('tbody');
      for (const row of entries) {
        const tr = rowTemplate.cloneNode(true);
        tr.querySelectorAll(offStage).forEach(el => el.remove());
        this.fillRow(tr, row);
        tbody.append(tr);
      }
      this.body.replaceChildren(view);
      this.bind(operation);
    }

    /**
     * One row's values and the state of its controls. A column header names a CELL, never a
     * control inside it, so every control's name spells the row: "Strategy for 1 mm slots".
     */
    fillRow(tr, row) {
      tr.dataset.key = row.key;
      const size = tr.querySelector('.drill-tooling-size');
      size.prepend(`⌀${row.diameter.toFixed(3)}`);
      if (row.nativeTools?.length) {
        size.title = i18n.t('modals.drillTooling.excellonCode', {
          codes: i18n.list(row.nativeTools, 'unit')
        });
      }
      tr.querySelector('.drill-tooling-features').textContent =
        row.slots > 0
          ? i18n.t('modals.drillTooling.slots', { count: row.slots })
          : i18n.t('modals.drillTooling.holes', { count: row.holes });
      const label = DrillHandler.rowLabel(row.key);
      const values = {
        strategy: row.strategy,
        toolDiameter: +(row.toolDiameter ?? row.diameter).toFixed(3),
        toolNumber: row.toolNumber,
        feedRate: row.cutting?.feedRate,
        plungeRate: row.cutting?.plungeRate,
        spindleSpeed: row.cutting?.spindleSpeed,
        peckDepth: row.peck?.peckDepth
      };
      // Strategy, cutter and T number are set at geometry; the later stages show them for
      // reference.
      const geometry = this.stage === 'geometry';
      const skip = row.strategy === 'skip';
      const disabled = {
        strategy: !geometry,
        toolDiameter: !geometry || skip,
        toolNumber: !geometry,
        peckDepth: row.strategy !== 'peck',
        feedRate: skip,
        plungeRate: skip,
        spindleSpeed: skip
      };
      for (const input of tr.querySelectorAll('[data-field]')) {
        const field = input.dataset.field;
        input.value = values[field] ?? '';
        input.disabled = disabled[field] === true;
        input.setAttribute(
          'aria-label',
          i18n.t(`modals.drillTooling.${field}Aria`, { holes: label })
        );
      }
      tr.querySelector('[data-field="toolDiameter"]').placeholder = +row.diameter.toFixed(3);
    }

    /** The rendered table's controls; a render replaces them, so they are bound per render. */
    bind(operation) {
      const handler = this.ctrl.core.getHandler('drill');
      for (const button of this.body.querySelectorAll('[data-preset]')) {
        button.onclick = () => {
          // Read on click, not at render: millHoles can change behind the modal and the
          // presets seed from it.
          handler.applyDrillPreset(operation, button.dataset.preset);
          this.afterEdit(operation, true);
          this.render();
        };
      }
      for (const input of this.body.querySelectorAll('[data-field]')) {
        const key = input.closest('tr').dataset.key;
        input.onchange = () => {
          const { stales, value } = handler.setDrillField(
            operation,
            key,
            input.dataset.field,
            input.value
          );
          input.value = value ?? '';
          this.afterEdit(operation, stales);
          // The strategy decides which of the row's inputs apply
          if (input.dataset.field === 'strategy') this.render();
        };
      }
    }

    /**
     * Geometry-affecting edits stale the operation; identity and cutting edits do not - the
     * toolpath pass reads those from the table at export, so discarding generated paths for a T
     * number would be gratuitous. They bump '__identity' instead, which moves the export cache
     * key.
     */
    afterEdit(operation, stales) {
      this.onChange?.();
      const store = this.ctrl.core.store;
      if (!stales) {
        store.bumpOperationRevision(operation.id, '__identity');
        return;
      }
      const reason = { key: 'messages.drill.toolingChanged' };
      if (store.invalidateOperationState(operation.id, reason)) {
        this.ui.setStatus(reason, 'warning');
      }
    }
  }

  window.DrillToolingView = DrillToolingView;
})();