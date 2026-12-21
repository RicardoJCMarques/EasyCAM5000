/*!
 * @file        ui/ui-modal-onboarding.js
 * @description The CAM apps' onboarding - welcome, laser choice and quickstart modal views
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
   * The CAM welcome: preferences, the devices the machine output comes from, and the pipeline
   * cards. The quickstart and the laser choice read the pipeline picked here.
   */
  class CamWelcomeView extends ModalView {
    constructor(host, modal, name) {
      super(host, modal, name);
      this.pipeline = 'cnc';
      for (const card of modal.querySelectorAll('.pipeline-card[data-pipeline]')) {
        // The controller does the app's side of the choice and returns the
        // modal to go on to, or null to land straight in the workspace.
        card.addEventListener('click', e => {
          e.preventDefault();
          this.pipeline = card.dataset.pipeline;
          const next = this.ctrl.onPipelineSelected(card.dataset.pipeline);
          this.host.closeModal();
          if (next) this.host.advanceTo(next);
        });
      }
    }

    show() {
      this.host.bindWelcomePreferences(this.modal);
      this.renderDevices();
    }

    /**
     * One button per kind of device the machine output comes from. It names the one in use and
     * opens Machine Settings where that device is chosen; when a custom file supplied it, the
     * button removes that file instead, once confirmed.
     */
    renderDevices() {
      const { ctrl, ui } = this;
      const settings = ctrl.core.settings;
      const inUse = {
        setup: [settings.gcode.postProcessor, id => ui.postLabel(id)],
        laserProfile: [settings.laser?.activeProfile, id => ui.laserLabel(id)],
        toolLibrary: ['library', null]
      };
      for (const button of this.modal.querySelectorAll('.welcome-device')) {
        const kind = button.dataset.kind;
        const [id, nameOf] = inUse[kind] || [];
        if (!id) continue;
        const file = ctrl.customFiles.sourceOf(kind, id);
        const isCustom = file !== null;
        const message = nameOf
          ? isCustom
            ? 'customDevice'
            : 'device'
          : isCustom
            ? 'customLibrary'
            : 'library';
        const device = i18n.t(`devices.inUse.${message}`, {
          kind: { key: `customFiles.kinds.${kind}` },
          name: nameOf?.(id),
          file
        });
        const label = isCustom ? i18n.t('customFiles.remove.tip', { device }) : device;
        button.classList.toggle('is-custom', isCustom);
        button.tabIndex = isCustom ? 0 : -1;
        button.title = label;
        button.setAttribute('aria-label', label);
        // Per render: what a click removes depends on the file in use now
        button.onclick = !isCustom
          ? null
          : () =>
              ctrl.customFiles.remove(kind, id).then(
                invalidated => {
                  ui.renderMachineSettings();
                  const notes =
                    invalidated > 0
                      ? [
                          {
                            key: 'messages.operations.toolsChanged',
                            values: { count: invalidated }
                          }
                        ]
                      : [];
                  ui.setStatus(i18n.t('customFiles.remove.done', { file }), 'success', { notes });
                  this.renderDevices();
                },
                error => {
                  console.error('[Welcome] Removing a custom file failed:', error);
                  ui.setStatus(i18n.t('customFiles.remove.failed', { file, error }), 'error');
                }
              );
      }
    }
  }

  /** EasyTrace's laser choice: UV for the whole job, or fiber beside the mill. */
  class LaserConfigView extends ModalView {
    constructor(host, modal, name) {
      super(host, modal, name);
      const choose = pipeline => e => {
        e.preventDefault();
        this.ctrl.applyPipelineChoice(pipeline);
        this.host.closeModal();
        this.host.advanceTo('quickstart');
      };
      modal.querySelector('#laser-select-uv').addEventListener('click', choose('uv'));
      modal.querySelector('#laser-select-fiber').addEventListener('click', choose('fiber'));
      modal.querySelector('#laser-config-back-btn').addEventListener('click', () => this.host.goBack('welcome'));
    }

    /** Leaving without a choice means the default UV pipeline. */
    dismissed() {
      this.ctrl.applyPipelineChoice('uv');
    }
  }

  /**
   * The quickstart: an example to load, or one file per drop zone. Each zone's data-op-type is
   * the operation type its file loads as.
   */
  class QuickstartView extends ModalView {
    constructor(host, modal, name) {
      super(host, modal, name);
      this.files = new Map(); // zone -> its file
      this.loadingExample = false;
      this.zones = [...modal.querySelectorAll('.quickstart-drop-zone[data-op-type]')];
      this.examples = modal.querySelector('#quickstart-example-select');
      this.loadButton = modal.querySelector('#load-example-btn');
      this.processButton = modal.querySelector('#process-quickstart-files-btn');
      for (const zone of this.zones) {
        UIControls.bindDropZone(zone, files => {
          const file = files[0];
          const validation = this.ctrl.core.ingest.validateFileType(file.name, zone.dataset.opType);
          if (validation && !validation.valid) {
            this.ui.setStatus(validation.message, 'error');
            return;
          }
          this.files.set(zone, file);
          zone.classList.add('has-file');
          zone.querySelector('.zone-file').textContent = file.name;
          this.processButton.disabled = false;
        });
      }
      this.loadButton.addEventListener('click', () => this.loadExample());
      this.processButton.addEventListener('click', () => this.processFiles());
      modal.querySelector('#quickstart-back-btn').addEventListener('click', () => {
        this.host.goBack(this.host.views.welcome.pipeline === 'laser' ? 'laserConfig' : 'welcome');
      });
    }

    show() {
      const content = this.modal.querySelector('.modal-content');
      content.classList.remove('mode-cnc', 'mode-laser', 'mode-3d');
      content.classList.add(`mode-${this.host.views.welcome.pipeline}`);
      this.files.clear();
      for (const zone of this.zones) {
        zone.classList.remove('has-file', 'dragging');
        zone.querySelector('.zone-file').textContent = '';
      }
      this.processButton.disabled = true;
      // "Don't show again" is a preference like the welcome pickers: it
      // holds the moment it changes, however the quickstart is left.
      this.host.bindWelcomePreferences(this.modal);
      const examples = this.ctrl.getExamples() ?? {};
      const row = this.examples.closest('.quickstart-example-row');
      row.style.display = Object.keys(examples).length > 0 ? '' : 'none';
      this.examples.replaceChildren(
        ...Object.keys(examples).map(key => new Option(this.ctrl.exampleLabel(key), key))
      );
    }

    async loadExample() {
      const example = this.examples.value;
      if (!example || this.loadingExample) return;
      // The fetch is not instant off localhost. Hold the modal open,
      // disable its inputs and say what is happening - closing first
      // leaves the user on an empty canvas with no explanation.
      this.loadingExample = true;
      const label = this.loadButton.textContent;
      this.loadButton.disabled = true;
      this.loadButton.textContent = i18n.t('modals.quickstart.loading');
      this.examples.disabled = true;
      this.processButton.disabled = true;
      try {
        await this.ctrl.loadExample(example);
        this.host.closeModal();
      } catch (error) {
        console.error('[Quickstart] Example load failed:', error);
        this.ui.setStatus(i18n.t('messages.examples.loadFailed', { error }), 'error');
      } finally {
        this.loadingExample = false;
        this.loadButton.disabled = false;
        this.loadButton.textContent = label;
        this.examples.disabled = false;
        this.processButton.disabled = this.files.size === 0;
      }
    }

    /**
     * The zones' files, each as its zone's type. The quickstart closes first: the task overlay
     * says what is loading, and a prompt a file raises opens over the workspace, not over this
     * modal.
     */
    async processFiles() {
      const types = new Map([...this.files].map(([zone, file]) => [file, zone.dataset.opType]));
      this.files.clear();
      this.host.closeModal();
      await this.ctrl.ingestFiles([...types.keys()], file => types.get(file));
    }
  }

  window.CamWelcomeView = CamWelcomeView;
  window.LaserConfigView = LaserConfigView;
  window.QuickstartView = QuickstartView;
})();