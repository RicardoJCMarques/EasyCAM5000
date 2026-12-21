/*!
 * @file        ui/ui-modal-manager.js
 * @description Modal host and ModalView - the page's modals from one table, each filled by its view
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function () {
  'use strict';

  // Drops the hash, keeps the query (?lang)
  const clearHash = () =>
    history.replaceState(history.state, '', location.pathname + location.search);
  const FOCUSABLE =
    'button:not([disabled]), [href]:not([disabled]), input:not([disabled]), ' +
    'select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  // The controls ArrowUp and ArrowDown step between, visible ones only
  const FIELDS =
    'input:not([type="hidden"]):not([disabled]), select:not([disabled]), ' +
    'button:not([disabled]), [tabindex="0"]';

  /**
   * What one modal shows and does. ModalManager builds one for each table entry that names a
   * view and runs the lifecycle around it: the view wires its controls once, in its constructor,
   * and fills the modal in show(). A button marked data-modal-close needs no wiring: the host
   * closes its modal.
   */
  class ModalView {
    /**
     * @param {ModalManager} host
     * @param {HTMLElement} modal - the modal's element
     * @param {string} name - its name in the table
     */
    constructor(host, modal, name) {
      this.host = host;
      this.ctrl = host.ctrl;
      this.ui = host.ui;
      this.modal = modal;
      this.name = name;
    }

    /**
     * Runs each time the modal opens, before focus moves in.
     * @param {Object} options - showModal's
     */
    show(options) {}

    /** Runs when the ✕, the backdrop or Escape leaves the modal, before it closes or hands on. */
    dismissed() {}

    /** Runs once the modal has closed; not while another modal covers it. */
    closed() {}
  }

  /**
   * The page's modals, as a table of names. Each entry:
   *  id - the modal's element id
   *  view - its ModalView class; none for a modal its markup and data-modal-close cover
   *  hashable - the URL carries #name while it is open
   *  hashOpen - safe to open straight from the URL (needs no app state)
   *  onDismiss - the modal to hand on to when dismissed; none closes
   *  skippable - "Don't show again" (storageKeys.hideWelcome) skips it
   * Dismissing is leaving by the ✕, a click on the backdrop or Escape; a modal's own buttons do
   * their own leaving. ModalManager.SHARED (ui-modal-shared.js) holds the modals every page has;
   * each app's controller adds its own in modalTable().
   */
  class ModalManager {
    /**
     * @param {AppController} ctrl
     * @param {Object} table - the modals the page has, by name
     */
    constructor(ctrl, table) {
      this.ctrl = ctrl;
      this.ui = ctrl.ui;
      this.table = table;
      this.activeModal = null;
      this.modalStack = []; // the modals the active one covers, bottom first
      this.returnFocus = []; // per open modal, bottom first: what had focus as it opened
      this.focusTrapListener = null;
      // "Don't show again" on the onboarding, per app. Kept in memory too.
      this.skipWelcome = false;
      try {
        this.skipWelcome = localStorage.getItem(ctrl.storageKeys.hideWelcome) !== null;
      } catch {
        // Storage blocked (private mode, sandboxed frame). Reads stay
        // quiet, as everywhere; CamCore reports the first failed save.
      }
      this.modals = {};
      for (const [name, entry] of Object.entries(table)) {
        const modal = document.getElementById(entry.id);
        if (!modal) throw new Error(`[ModalManager] No #${entry.id} on this page for '${name}'`);
        this.modals[name] = modal;
      }
      // Every element first, so a missing one fails before any view is built
      this.views = {};
      for (const [name, entry] of Object.entries(table)) {
        if (entry.view) this.views[name] = new entry.view(this, this.modals[name], name);
      }
      // The ways out that are not a modal's own buttons: the ✕ and a
      // click on the backdrop. Escape arrives through KeyboardManager.
      for (const [name, modal] of Object.entries(this.modals)) {
        modal.addEventListener('click', e => {
          if (e.target === modal) this.dismissModal(name);
        });
        modal
          .querySelector('.modal-close')
          .addEventListener('click', () => this.dismissModal(name));
        for (const button of modal.querySelectorAll('[data-modal-close]')) {
          button.addEventListener('click', () => this.closeModal());
        }
        this.bindFieldNavigation(modal);
      }
      window.addEventListener('hashchange', () => this.checkHash());
      // In-page links to a modal open it without navigating, so they leave no
      // history entry for Back to replay. Links whose own handler prevented the
      // default (the pipeline cards) and modified clicks are left alone.
      document.addEventListener('click', e => {
        if (e.defaultPrevented || e.button !== 0) return;
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        const name = e.target.closest('a[href^="#"]')?.hash.slice(1);
        if (!this.table[name]?.hashOpen) return;
        e.preventDefault();
        this.showModal(name);
      });
    }

    /**
     * Opens a modal over whatever is open, which it covers until it closes.
     * @param {string} modalName
     * @param {Object} [options] - handed to the view's show()
     */
    showModal(modalName, options = {}) {
      const modal = this.modals[modalName];
      if (!modal) throw new Error(`[ModalManager] No '${modalName}' modal on this page`);
      // replaceState: opening a modal adds no history entry for Back/Forward to replay.
      if (this.table[modalName].hashable) history.replaceState(history.state, '', `#${modalName}`);
      this.returnFocus.push(document.activeElement);
      if (this.activeModal) {
        this.removeFocusTrap();
        this.modalStack.push(this.activeModal);
        this.activeModal.classList.remove('active');
      }
      this.activeModal = modal;
      // Each modal's markup carries its role and aria-labelledby.
      modal.classList.add('active');
      modal.setAttribute('aria-modal', 'true');
      this.views[modalName]?.show(options);
      this.setupFocusTrap(modal);
      // Focus moves in once the modal has laid out: kept where show() put it,
      // else a [data-autofocus] control, else the scroll container.
      requestAnimationFrame(() => {
        const content = modal.querySelector('.modal-content');
        // -1 allows JS to focus it, but users can't Tab to it
        content.setAttribute('tabindex', '-1');
        content.style.outline = 'none';
        // .modal-content is overflow:hidden - .modal-body is the
        // scroller. Focusing the wrapper left arrow keys with nothing
        // to move, and a text-only body (help, quickstart) has no
        // focusable child to scroll it either.
        const body = modal.querySelector('.modal-body');
        const scrolls = !!body && body.scrollHeight > body.clientHeight + 1;
        if (body) body.setAttribute('tabindex', scrolls ? '0' : '-1');
        if (modal.contains(document.activeElement)) return;
        const marked = modal.querySelector('[data-autofocus]:not(:disabled)');
        (marked ?? (scrolls ? body : content)).focus();
      });
    }

    /** Closes the active modal: back to the one it covered, or out to the page. */
    closeModal() {
      if (!this.activeModal) return;
      const closing = this.getActiveModalName();
      const returnTo = this.returnFocus.pop();
      this.removeFocusTrap();
      this.activeModal.classList.remove('active');
      if (this.modalStack.length > 0) {
        this.activeModal = this.modalStack.pop();
        this.activeModal.classList.add('active');
        this.setupFocusTrap(this.activeModal);
        const returning = this.getActiveModalName();
        // The URL names the modal returned to only when it is hashable
        if (this.table[returning].hashable) {
          history.replaceState(history.state, '', `#${returning}`);
        } else {
          clearHash();
        }
        this.restoreFocus(returnTo, this.activeModal.querySelector('.modal-content'));
      } else {
        this.activeModal = null;
        if (window.location.hash) clearHash();
        // The app's fallback, or focus lands on <body> and keyboard
        // navigation restarts from the top.
        this.restoreFocus(returnTo, this.ctrl.focusFallback());
      }
      this.views[closing]?.closed();
    }

    /**
     * Leaves a modal by the ✕, the backdrop or Escape. Its view's dismissed() runs first, then
     * the modal closes or hands on to its onDismiss modal.
     * @param {string} [modalName] - the active modal by default
     */
    dismissModal(modalName = this.getActiveModalName()) {
      this.views[modalName]?.dismissed();
      const next = this.table[modalName].onDismiss;
      if (!next) {
        this.closeModal();
        return;
      }
      // Handing on replaces whatever was stacked underneath; focus goes back to where it was
      // before the first of them opened.
      this.modalStack = [];
      this.returnFocus.length = 1;
      this.closeModal();
      this.advanceTo(next);
    }

    /** @returns {?string} the active modal's name */
    getActiveModalName() {
      if (!this.activeModal) return null;
      for (const [name, modal] of Object.entries(this.modals)) {
        if (modal === this.activeModal) return name;
      }
      return null;
    }

    /**
     * Asks before going on: a title, a message and a confirm button, with a cancel button when
     * options.onCancel is given. The 'warning' view does the asking (ui-modal-shared.js).
     * @param {string|Object} title - text or a message descriptor
     * @param {string|Object} message
     * @param {Object} [options] - onConfirm, onCancel, onShow(modal), confirmText, cancelText,
     *  bodyHTML
     */
    showWarning(title, message, options = {}) {
      this.views.warning.prompt(title, message, options);
    }

    /**
     * Shows the next onboarding step, unless "Don't show again" skips it.
     * @param {string} modalName
     */
    advanceTo(modalName) {
      if (this.skipping(modalName)) return;
      this.showModal(modalName);
    }

    /**
     * A Back button: returns to the modal underneath, or opens the step before when this modal
     * is alone.
     * @param {string} previous
     */
    goBack(previous) {
      const underneath = this.modalStack.length > 0;
      this.closeModal();
      if (!underneath) this.showModal(previous);
    }

    /**
     * Opens the modal the URL hash names, when its table entry allows a deep link. A modal that
     * is not hashable drops the hash at once; closeModal drops the rest.
     * @returns {boolean} whether one opened
     */
    checkHash() {
      const name = window.location.hash.slice(1);
      const entry = this.table[name];
      if (!entry?.hashOpen) return false;
      this.showModal(name);
      if (!entry.hashable) clearHash();
      return true;
    }

    /** First modal of a session: the URL's deep link if it has one, else welcome. */
    showStartupModal() {
      if (!this.checkHash() && !this.skipping('welcome')) this.showModal('welcome');
    }

    /**
     * "Don't show again" on the onboarding.
     * @param {boolean} skip
     */
    setSkipWelcome(skip) {
      this.skipWelcome = skip;
      try {
        if (skip) localStorage.setItem(this.ctrl.storageKeys.hideWelcome, 'true');
        else localStorage.removeItem(this.ctrl.storageKeys.hideWelcome);
      } catch {
        // Storage blocked: the choice lasts for this page load only.
      }
    }

    /**
     * @param {string} modalName
     * @returns {boolean} whether "Don't show again" skips it: the table marks it skippable, and it
     *  was chosen
     */
    skipping(modalName) {
      return this.table[modalName]?.skippable === true && this.skipWelcome;
    }

    /**
     * The onboarding preferences, the same in every app: the language and theme pickers, and the
     * "Don't show again" box, in whichever of them the modal shown holds.
     * @param {HTMLElement} modal
     */
    bindWelcomePreferences(modal) {
      UIControls.bindPreferencePickers(this.ui, {
        language: modal.querySelector('#welcome-language'),
        theme: modal.querySelector('#welcome-theme')
      });
      // dont-show-quickstart in the CAM apps, dont-show-welcome in the viewer
      const dontShow = modal.querySelector('input[id^="dont-show-"]');
      if (!dontShow) return;
      dontShow.checked = this.skipWelcome;
      dontShow.onchange = () => {
        this.setSkipWelcome(dontShow.checked);
        if (!dontShow.checked) this.ui.setStatus(i18n.t('messages.quickstart.willShow'), 'info');
      };
    }

    /**
     * Focus back where it was, else on the fallback: when nothing had focus, or the element is
     * gone, hidden or the 2D canvas.
     * @param {?Element} target - what had focus when the closing modal opened
     * @param {?HTMLElement} fallback
     */
    restoreFocus(target, fallback) {
      const usable =
        target?.isConnected && target !== document.body && target.id !== 'preview-canvas';
      if (usable) target.focus();
      if (!usable || document.activeElement !== target) fallback?.focus();
    }

    /** Tab and Shift+Tab cycle inside the modal; a Tab from outside it enters it. */
    setupFocusTrap(modal) {
      this.focusTrapListener = e => {
        if (e.key !== 'Tab') return;
        const focusables = [...modal.querySelectorAll(FOCUSABLE)];
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const current = document.activeElement;
        if (!modal.contains(current)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
          return;
        }
        if (e.shiftKey && current === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && current === last) {
          e.preventDefault();
          first.focus();
        }
      };
      // On the document, to catch a Tab while focus is still outside the modal
      document.addEventListener('keydown', this.focusTrapListener);
    }

    removeFocusTrap() {
      document.removeEventListener('keydown', this.focusTrapListener);
      this.focusTrapListener = null;
    }

    /** ArrowUp and ArrowDown step between a modal's visible fields. */
    bindFieldNavigation(modal) {
      const content = modal.querySelector('.modal-content');
      content.addEventListener('keydown', e => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        const focused = document.activeElement;
        // Selects, text areas and number fields keep their own arrows
        if (['SELECT', 'TEXTAREA'].includes(focused.tagName) || focused.type === 'number') return;
        const fields = [...content.querySelectorAll(FIELDS)].filter(el => el.offsetParent !== null);
        const index = fields.indexOf(focused);
        if (index === -1) return;
        const next = fields[e.key === 'ArrowDown' ? index + 1 : index - 1];
        if (!next) return;
        e.preventDefault();
        next.focus();
      });
    }
  }

  window.ModalView = ModalView;
  window.ModalManager = ModalManager;
})();