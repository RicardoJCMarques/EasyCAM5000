/*!
 * @file        ui/ui-modal-shared.js
 * @description The modals every page has - help, support and the warning prompt - and their table
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function () {
  'use strict';

  /** Support: the sponsor address, copied on request. */
  class SupportView extends ModalView {
    constructor(host, modal, name) {
      super(host, modal, name);
      // Built at runtime and absent from the markup: neither the page nor the
      // bundle holds the address as one string.
      this.email = ['sponsor', 'eltryus.design'].join('@');
      this.text = modal.querySelector('#support-email-text');
      this.copyButton = modal.querySelector('#support-email-copy');
      this.backButton = modal.querySelector('#support-back-btn');
      this.copyButton.addEventListener('click', () => this.copyEmail());
    }

    show() {
      this.text.textContent = this.email;
      this.copyButton.classList.remove('copied');
      // Back returns to the modal underneath (Welcome's sponsor links); opened
      // alone, the same button closes.
      const back = this.backButton;
      back.dataset.i18n = this.host.modalStack.length > 0 ? 'common.back' : 'common.close';
      back.textContent = i18n.t(back.dataset.i18n);
    }

    async copyEmail() {
      try {
        await navigator.clipboard.writeText(this.email);
        this.text.textContent = i18n.t('modals.support.sponsor.copied');
        this.copyButton.classList.add('copied');
        setTimeout(() => {
          this.text.textContent = this.email;
          this.copyButton.classList.remove('copied');
        }, 2000);
      } catch (error) {
        console.error('[Support] Copy failed:', error);
        // Select the address for a manual copy
        const range = document.createRange();
        range.selectNode(this.text);
        window.getSelection().removeAllRanges();
        window.getSelection().addRange(range);
      }
    }
  }

  /**
   * The warning prompt: one element and one set of callbacks, so a prompt raised while another
   * is open or covered waits until that one closes. ModalManager.showWarning asks through it.
   */
  class WarningView extends ModalView {
    constructor(host, modal, name) {
      super(host, modal, name);
      this.callbacks = null; // the open prompt's onConfirm and onCancel
      this.queue = []; // prompts waiting for this one to close
      this.confirmButton = modal.querySelector('.warning-confirm');
      this.cancelButton = modal.querySelector('.warning-cancel');
      this.confirmButton.addEventListener('click', () => this.answer('onConfirm'));
      this.cancelButton.addEventListener('click', () => this.answer('onCancel'));
      // A held Enter that opened a prompt (a remove button) must not confirm it
      // too: its auto-repeat lands on the focused confirm button.
      modal.addEventListener(
        'keydown',
        e => {
          if (e.repeat && e.key === 'Enter') e.preventDefault();
        },
        true
      );
    }

    /**
     * @param {string|Object} title - text or a message descriptor; format() words both
     * @param {string|Object} message
     * @param {Object} [options] - onConfirm, onCancel (its button shows only with it),
     *  onShow(modal) once the prompt is on screen, confirmText, cancelText, bodyHTML in place of
     *  the message
     */
    prompt(title, message, options = {}) {
      const host = this.host;
      if (host.activeModal === this.modal || host.modalStack.includes(this.modal)) {
        this.queue.push([title, message, options]);
        return;
      }
      const {
        onConfirm,
        onCancel,
        onShow,
        confirmText = i18n.t('common.ok'),
        cancelText = i18n.t('common.cancel'),
        bodyHTML = null
      } = options;
      this.callbacks = { onConfirm, onCancel };
      this.modal.querySelector('.warning-title').textContent = i18n.format(title);
      const body = this.modal.querySelector('.warning-body');
      if (bodyHTML) {
        body.innerHTML = bodyHTML;
      } else {
        const p = document.createElement('p');
        p.className = 'warning-message';
        p.textContent = i18n.format(message);
        body.replaceChildren(p);
      }
      this.confirmButton.textContent = i18n.format(confirmText);
      this.confirmButton.disabled = false;
      this.cancelButton.style.display = onCancel ? '' : 'none';
      if (onCancel) this.cancelButton.textContent = i18n.format(cancelText);
      host.showModal(this.name);
      onShow?.(this.modal);
    }

    /** A button's answer: its callback runs once, then the prompt closes. */
    answer(which) {
      const callback = this.callbacks?.[which];
      this.callbacks = null;
      callback?.();
      this.host.closeModal();
    }

    /** Leaving by the ✕, the backdrop or Escape is the cancel button's answer. */
    dismissed() {
      const onCancel = this.callbacks?.onCancel;
      this.callbacks = null;
      onCancel?.();
    }

    closed() {
      if (this.queue.length > 0) this.prompt(...this.queue.shift());
    }
  }

  // Help needs no view: its markup holds the text and its button carries data-modal-close.
  ModalManager.SHARED = Object.freeze({
    support: { id: 'support-modal', view: SupportView, hashable: true, hashOpen: true },
    help: { id: 'help-modal', hashOpen: true },
    warning: { id: 'warning-modal', view: WarningView }
  });
})();