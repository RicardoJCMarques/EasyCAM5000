/*!
 * @file        easyview5000/ui-modal-view.js
 * @description EasyView5000's modal views - the welcome and Tool Details
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function () {
  'use strict';

  // Tool Details' input limits by column, mm and degrees; the rest take LENGTH_INPUT
  const TOOL_INPUTS = {
    cornerRadius: { min: 0, step: 0.001 },
    tipDiameter: { min: 0, step: 0.001 },
    angle: { min: 0.5, max: 179.5, step: 0.5 },
    flutes: { min: 1, step: 1 }
  };
  // Lengths to the micron, so inch tools go in exactly (1/8in = 3.175 mm)
  const LENGTH_INPUT = { min: 0.01, step: 0.001 };

  /** Welcome: preferences, the program drop zone and paste box, and Start empty. */
  class ViewerWelcomeView extends ModalView {
    constructor(host, modal, name) {
      super(host, modal, name);
      const zone = modal.querySelector('#welcome-drop-zone');
      const extensions = this.ctrl.intakeExtensions();
      zone.querySelector('.zone-types').textContent = extensions.join(', ');
      zone.querySelector('input[type="file"]').accept = extensions.join(',');
      UIControls.bindDropZone(zone, files => {
        host.closeModal();
        this.ctrl.ingestFiles(files);
      });
      modal.querySelector('#welcome-paste').addEventListener('paste', e => {
        // The text loads as a program and never fills the box, so a long one costs no layout
        e.preventDefault();
        const text = e.clipboardData.getData('text/plain');
        if (!text.trim()) return;
        host.closeModal();
        this.ctrl.openText(text);
      });
    }

    show() {
      this.host.bindWelcomePreferences(this.modal);
    }
  }

  /**
   * Tool Details: one row per tool the open program loads, the one it cuts with before any T
   * word included. Done applies every row; Cancel and the close button leave the tools as they
   * were.
   */
  class ToolDetailsView extends ModalView {
    constructor(host, modal, name) {
      super(host, modal, name);
      this.rows = modal.querySelector('#tool-details-rows');
      this.subtitle = modal.querySelector('#tool-details-subtitle');
      // The template sits beside the modal, not in it
      this.rowTemplate = document.getElementById('tool-details-row-template');
      this.columns = this.buildColumns();
      this.done = modal.querySelector('#tool-details-done');
      this.play = modal.querySelector('#tool-details-play');
      this.done.addEventListener('click', () => this.apply());
      this.play.addEventListener('click', () => this.apply({ play: true }));
    }

    /** @param {{play?: boolean}} [options] - play: opened by Play, which runs once the tools are in */
    show({ play = false } = {}) {
      const tools = this.ctrl.toolRows();
      this.subtitle.textContent = i18n.t('modals.toolDetails.subtitle', {
        file: this.ctrl.openFileName(),
        count: tools.length,
      });
      this.rows.replaceChildren(...tools.map((tool) => this.toolRow(tool)));
      // Opened by Play, Play leads and takes the focus; Done keeps the tools without a run
      this.play.classList.toggle('hidden', !play);
      this.play.toggleAttribute('data-autofocus', play);
      this.done.toggleAttribute('data-autofocus', !play);
      this.done.classList.toggle('btn--primary', !play);
      this.done.classList.toggle('btn--secondary', play);
    }

    /** Done or Play: every row goes to the controller once all are valid; Play then runs. */
    async apply({ play = false } = {}) {
      const rows = [...this.rows.rows];
      const invalid = rows
        .flatMap((row) => [...row.querySelectorAll('input:enabled')])
        .find((input) => !input.checkValidity());
      if (invalid) {
        invalid.reportValidity();
        return;
      }
      this.host.closeModal();
      await this.ctrl.setToolDetails(
        rows.map((row) => {
          const type = row.querySelector('select[data-field="type"]').value;
          const geometry = {};
          for (const input of row.querySelectorAll('input[data-field]:enabled')) {
            if (input.value !== '') {
              geometry[this.geometryField(input.dataset.field, type)] = input.valueAsNumber;
            }
          }
          return { index: Number(row.dataset.index), type, geometry };
        }),
      );
      if (play) this.ctrl.ui.playbackBar.play();
    }

    /**
     * The geometry columns: one per field ToolProfile knows, the types' angle fields sharing
     * one. Each gets a header cell ahead of the source column.
     * @returns {string[]} the columns, as geometry fields and 'angle'
     */
    buildColumns() {
      const angles = new Set(Object.values(ToolProfile.TYPES).map(spec => spec.angle));
      const columns = [
        ...new Set(ToolProfile.GEOMETRY.map(field => (angles.has(field) ? 'angle' : field)))
      ];
      const source = this.rows.closest('table').tHead.rows[0].lastElementChild;
      for (const column of columns) {
        const cell = document.createElement('th');
        cell.scope = 'col';
        const label = document.createElement('span');
        label.dataset.i18n = `modals.toolDetails.columns.${column}`;
        label.textContent = i18n.t(label.dataset.i18n);
        cell.append(label);
        if (column === 'angle') {
          cell.dataset.i18nAttr = 'title:modals.toolDetails.columns.angleTip';
          cell.title = i18n.t('modals.toolDetails.columns.angleTip');
        }
        source.before(cell);
      }
      return columns;
    }

    /**
     * @param {Object} tool - index, number (null for no T word), type and geometry (the tool
     *  library's fields), source
     * @returns {HTMLTableRowElement}
     */
    toolRow(tool) {
      const row = this.rowTemplate.content.firstElementChild.cloneNode(true);
      row.dataset.index = String(tool.index);
      const name = tool.number === null ? i18n.t('modals.toolDetails.unnamed') : `T${tool.number}`;
      row.querySelector('.tool-details-number').textContent = name;
      const source = row.querySelector('.tool-details-source');
      source.textContent = i18n.t(['form', 'source', tool.source]);
      const type = row.querySelector('select[data-field="type"]');
      type.replaceChildren(
        ...Object.keys(ToolProfile.TYPES).map(key => new Option(i18n.t(`tools.types.${key}`), key))
      );
      type.value = tool.type;
      for (const column of this.columns) {
        const input = document.createElement('input');
        input.type = 'number';
        input.dataset.field = column;
        for (const [limit, value] of Object.entries(TOOL_INPUTS[column] ?? LENGTH_INPUT)) {
          input[limit] = String(value);
        }
        const field = this.geometryField(column, tool.type);
        const value = field ? tool.geometry[field] : null;
        input.value = value != null ? String(value) : '';
        const cell = document.createElement('td');
        cell.append(input);
        source.before(cell);
      }
      // A header names a column, so each control's own name spells out its row
      const tableHead = this.rows.closest('table').tHead.rows[0].cells;
      for (const [index, cell] of [...row.cells].entries()) {
        const control = cell.querySelector('input, select');
        if (!control) continue;
        const column = tableHead[index].textContent.trim();
        control.setAttribute(
          'aria-label',
          i18n.t('modals.toolDetails.cellAria', { column, tool: name })
        );
      }
      type.addEventListener('change', () => this.syncRow(row));
      this.syncRow(row);
      return row;
    }

    /** Enables the columns the row's tool type is measured by. */
    syncRow(row) {
      const type = row.querySelector('select[data-field="type"]').value;
      const spec = ToolProfile.TYPES[type];
      for (const input of row.querySelectorAll('input[data-field]')) {
        const field = this.geometryField(input.dataset.field, type);
        input.disabled =
          !field || !(spec.required.includes(field) || spec.optional.includes(field));
        input.required = !!field && spec.required.includes(field);
      }
    }

    /** The geometry field a tool-table column holds for a tool type, or null. */
    geometryField(column, type) {
      return column === 'angle' ? (ToolProfile.TYPES[type]?.angle ?? null) : column;
    }
  }

  window.ViewerWelcomeView = ViewerWelcomeView;
  window.ToolDetailsView = ToolDetailsView;
})();