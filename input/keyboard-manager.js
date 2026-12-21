/*!
 * @file        input/keyboard-manager.js
 * @description Centralized keyboard shortcut routing. Single document-level
 *              keydown listener replaces the fragmented keyboard handling
 *              previously spread across CamController, ModalManager, and
 *              UIControls. Handles modal suppression, input-field guarding,
 *              and priority-based shortcut matching.
 *
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  class ShortcutManager {
    /**
     * @param {ModalManager} modalManager
     * @param {Function} dismissMenu - closes an open toolbar menu; returns whether one was open
     */
    constructor(modalManager, dismissMenu) {
      this.shortcuts = [];
      this.actions = {};
      this.modalManager = modalManager;
      this.dismissMenu = dismissMenu;
      document.addEventListener('keydown', e => this.handleKeyDown(e));
    }

    /**
     * Named actions, so a combo table can be data. An action with no handler
     * is a table entry for a feature this app does not have - skipped, not an
     * error, because both apps read from the same shared table.
     */
    registerActions(map) {
      Object.assign(this.actions, map);
    }

    /**
     * [{ combo, action, args, mod, shift, alt, allowInTree, shiftOptional }]
     * `args` is what lets one action back many keys - five category keys and
     * four pan directions are one handler each, not nine.
     * Handlers come from registerActions; a combo whose action has none is a
     * table entry for a feature this app lacks, skipped rather than an error.
     */
    applyTable(table) {
      for (const entry of table || []) {
        const fn = this.actions[entry.action];
        if (typeof fn !== 'function') continue;
        const args = entry.args;
        this.register(entry.combo, args ? e => fn(e, ...args) : fn, entry);
      }
    }

    /**
     * Register a keyboard shortcut.
     *
     * @param {string}   combo      Key or combo: 'g', 'Delete', 'ctrl+z',
     *                              'ctrl+shift+g', 'ArrowLeft', 'F1', 'F6'
     * @param {Function} callback   (event) => void
     * @param {object}   [options]
     * @param {boolean}  [options.mod]           Requires Ctrl/Meta
     * @param {boolean}  [options.shift]         Requires Shift
     * @param {boolean}  [options.allowInTree]   If false, skip when focus
     *                                           is inside a tree panel
     * @param {boolean}  [options.shiftOptional] Allow Shift to be held.
     *                                           Set it when the callback
     *                                           reads e.shiftKey, or when
     *                                           the key is itself shifted.
     */
    register(combo, callback, options = {}) {
      const parsed = this.parseCombo(combo);
      this.shortcuts.push({
        ...parsed,
        callback,
        allowInTree: options.allowInTree !== false,
        allowInModal: options.allowInModal === true,
        // Shift is exclusive by default. Opt out when the callback
        // reads e.shiftKey itself (F6 reverse cycling, Shift-pan) or
        // when the key IS a shifted keystroke ('+' is Shift+= on most
        // layouts, so a strict check would make it unreachable).
        shiftOptional: options.shiftOptional === true,
        mod: options.mod || parsed.mod,
        shift: options.shift || parsed.shift,
        alt: options.alt || parsed.alt
      });
    }

    parseCombo(combo) {
      const parts = combo.toLowerCase().split('+');
      const key = parts[parts.length - 1];
      const mod = parts.includes('ctrl') || parts.includes('meta');
      const shift = parts.includes('shift');
      const alt = parts.includes('alt');
      return { key, mod, shift, alt };
    }

    handleKeyDown(e) {
      const inModal = !!this.modalManager.activeModal;

      // Modal active → Escape dismisses
      if (inModal && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.modalManager.dismissModal();
        return;
      }

      const isEditing = this.isEditing(e.target);
      if (isEditing && e.key === 'Escape') {
        e.preventDefault();
        e.target.blur();
        return;
      }

      // An open toolbar menu takes Escape before any shortcut
      if (e.key === 'Escape' && this.dismissMenu()) {
        e.preventDefault();
        return;
      }

      // Match against registered shortcuts
      const isMod = e.ctrlKey || e.metaKey;
      const isShift = e.shiftKey;
      const isAlt = e.altKey;
      const keyLower = e.key.toLowerCase();

      for (const shortcut of this.shortcuts) {
        if (shortcut.mod && !isMod) continue;
        if (!shortcut.mod && isMod && shortcut.key !== 'escape') continue;
        if (shortcut.shift && !isShift) continue;
        if (!shortcut.shift && isShift && !shortcut.shiftOptional) continue;
        if (shortcut.alt && !isAlt) continue;
        if (!shortcut.alt && isAlt) continue;
        // Named keys match on their code too: 'Space' is e.key ' '
        const matchKey = shortcut.key === keyLower || shortcut.key === e.key || shortcut.key === e.code.toLowerCase();
        if (!matchKey) continue;
        // Modal guard: allow only explicit modal-whitelisted shortcuts
        if (inModal && !shortcut.allowInModal) return;
        // Editing guard: allow modal-whitelisted shortcuts even if a field has focus
        if (isEditing && !shortcut.allowInModal) return;
        // Every app's trees carry the ARIA role while they hold rows
        const inTree = !inModal && !!e.target.closest('[role="tree"]');
        const inForm = !inModal && !!e.target.closest('.property-field');
        const isArrowKey = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key);
        if ((inTree || inForm) && isArrowKey) return;
        if (inTree && !shortcut.allowInTree) return;
        const isTypeable = !isMod && !isAlt && (e.key.length === 1 || ['Delete', 'Backspace', 'Enter', ' '].includes(e.key));
        if (inForm && isTypeable) return;
        // Space and Enter belong to a focused button or link: it acts on them itself
        if (!inModal && (e.key === ' ' || e.key === 'Enter') && e.target.closest('button, a[href], summary, [role="button"], [role="menuitem"]')) return;
        e.preventDefault();
        shortcut.callback(e);
        return;
      }
    }

    isEditing(target) {
      return target.matches('input, textarea, select, [contenteditable="true"], .property-field input, .property-field select');
    }
  }

  window.ShortcutManager = ShortcutManager;
})();