/*!
 * @file        ui/ui-controls.js
 * @description Shared UI controls.
 *              Static methods: pure DOM utilities (focus zones, collapsibles,
 *              sidebar nav, section expand/collapse).
 *              Instance methods: renderer-aware controls (viz toggles, theme).
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const D = window.CAMConfig.defaults;
  const renderingOptions = D.rendering.defaultOptions;
  const debugState = D.debug;
  const sortables = new WeakMap();

  /** Lightweight event emitter base class for panels: on() and emit(). */
  class EventEmitter {
    constructor() {
      this.listeners = new Map();
    }

    on(event, fn) {
      if (!this.listeners.has(event)) this.listeners.set(event, []);
      this.listeners.get(event).push(fn);
      return this;
    }

    emit(event, data) {
      const fns = this.listeners.get(event);
      if (!fns) return;
      for (const fn of fns) {
        try {
          fn(data);
        } catch (e) {
          console.error(`[EventEmitter] '${event}':`, e);
        }
      }
    }
  }

  class UIControls {
    constructor(ui) {
      this.ui = ui;
      this.renderer = null;
    }

    // ────────────────────────────────────────────────────────────────────
    // Instance Init - called by both apps after renderer is ready
    // ────────────────────────────────────────────────────────────────────

    init(renderer) {
      this.renderer = renderer;
      this.setupVisualizationToggles();
    }

    /** The verbose-debug flag, which needs no view: the shell binds it before any mounts. */
    bindDebugToggle() {
      const toggle = document.getElementById('debug-log-toggle');
      if (!toggle) return;
      toggle.checked = debugState.enabled;
      toggle.addEventListener('change', () => {
        debugState.enabled = toggle.checked;
        this.ui.statusManager.renderLog();
      });
    }

    // ────────────────────────────────────────────────────────────────────
    // Visualization Toggles (instance - needs renderer + ui)
    // ────────────────────────────────────────────────────────────────────

    /**
     * The boxes of the viz panel, and of any panel marked data-viz-controls, as their markup
     * describes them: data-option is the renderer option a box sets, data-dependency names a box
     * it needs on (it is disabled, and cleared, while that one is off) and data-excludes names a
     * box it turns off. What else a change does is the UI's: onVizToggle.
     */
    setupVisualizationToggles() {
      if (!this.renderer) return;
      const hosts = [...document.querySelectorAll('#viz-controls, [data-viz-controls]')];
      const boxes = hosts.flatMap((host) => [
        ...host.querySelectorAll('input[type="checkbox"][data-option]'),
      ]);
      for (const box of boxes) {
        const option = box.dataset.option;
        if (renderingOptions[option] === undefined) continue;
        box.checked = renderingOptions[option];
        this.renderer.setOptions({ [option]: box.checked });
      }
      for (const box of boxes) {
        if (box.dataset.dependency) {
          box.disabled = !document.getElementById(box.dataset.dependency).checked;
        }
      }
      const clear = (box) => {
        box.checked = false;
        this.renderer.setOptions({ [box.dataset.option]: false });
      };
      const onChange = async (e) => {
        const box = e.target;
        // The debug toggle and EasyShape's filters have listeners of their own
        if (!boxes.includes(box)) return;
        if (box.checked && box.dataset.excludes) {
          const other = document.getElementById(box.dataset.excludes);
          if (other.checked) clear(other);
        }
        for (const dependent of boxes) {
          if (dependent.dataset.dependency !== box.id) continue;
          dependent.disabled = !box.checked;
          if (!box.checked) clear(dependent);
        }
        this.renderer.setOptions({ [box.dataset.option]: box.checked });
        await this.ui.onVizToggle(box.dataset.option, box.dataset.action);
      };
      for (const host of hosts) host.addEventListener('change', onChange);
    }

    // ────────────────────────────────────────────────────────────────────
    // Instance convenience (delegates to static)
    // ────────────────────────────────────────────────────────────────────

    debug(message, data = null) {
      if (this.ui.debug) this.ui.debug(`[UIControls] ${message}`, data);
    }

    // ────────────────────────────────────────────────────────────────────
    // Static Methods - Pure DOM, no instance state required
    // ────────────────────────────────────────────────────────────────────

    /**
     * Wires all .section-header.collapsible elements. Each header needs
     * data-target pointing to its content panel.
     */
    static setupCollapsibles(rootEl) {
      const root = rootEl || document;
      root.querySelectorAll('.section-header.collapsible').forEach(header => {
        if (header.dataset.collapsibleInit) return;
        header.dataset.collapsibleInit = 'true';
        const targetId = header.getAttribute('data-target');
        const content = targetId ? document.getElementById(targetId) : null;
        const indicator = header.querySelector('.collapse-indicator');
        if (!content || !indicator) return;
        // Make header focusable
        header.setAttribute('tabindex', '0');
        header.setAttribute('role', 'button');
        header.setAttribute('aria-expanded', !content.classList.contains('collapsed'));
        if (targetId) header.setAttribute('aria-controls', targetId);
        indicator.classList.toggle('collapsed', content.classList.contains('collapsed'));
        // Click handler
        const toggle = () => {
          content.classList.toggle('collapsed');
          indicator.classList.toggle('collapsed');
          header.setAttribute('aria-expanded', !content.classList.contains('collapsed'));
        };
        header.addEventListener('click', toggle);
        // Keyboard handler
        header.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
        });
      });
    }

    /**
     * ArrowUp/ArrowDown navigation across section headers and fields
     * inside a sidebar.
     */
    static setupArrowSidebarNav(sidebarSelector) {
      const sidebar = document.querySelector(sidebarSelector);
      if (!sidebar) return;
      const headers = sidebar.querySelectorAll('.section-header.collapsible');
      headers.forEach((header, idx) => {
          header.setAttribute('tabindex', idx === 0 ? '0' : '-1');
      });
      sidebar.addEventListener('keydown', (e) => {
        if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
        const focused = document.activeElement;
        if (!sidebar.contains(focused)) return;
        // Native stepping owns arrows on these; taking them costs the
        // user the only keyboard way to change the value.
        if (focused.tagName === 'SELECT' || focused.type === 'number') return;
        e.preventDefault();
        if (focused.classList.contains('section-header')) {
          const all = Array.from(headers);
          const idx = all.indexOf(focused);
          if (e.key === 'ArrowDown') {
            const section = focused.closest('.sidebar-section');
            const content = section?.querySelector('.section-content:not(.collapsed)');
            if (content) {
              const first = content.querySelector('input, select, button, [tabindex="0"]');
              if (first) { focused.setAttribute('tabindex', '-1'); first.focus(); return; }
            }
            if (all[idx + 1]) {
              focused.setAttribute('tabindex', '-1');
              all[idx + 1].setAttribute('tabindex', '0');
              all[idx + 1].focus();
            }
          } else if (all[idx - 1]) {
            focused.setAttribute('tabindex', '-1');
            all[idx - 1].setAttribute('tabindex', '0');
            all[idx - 1].focus();
          }
          return;
        }
        if (focused.matches('input, select')) {
          const section = focused.closest('.section-content');
          if (!section) return;
          const fields = Array.from(section.querySelectorAll('input, select, button')).filter(f => !f.disabled && f.closest('.property-field')?.style.display !== 'none');
          const idx = fields.indexOf(focused);
          const next = e.key === 'ArrowDown' ? idx + 1 : idx - 1;
          if (fields[next]) {
            fields[next].focus();
          } else if (e.key === 'ArrowUp' && idx === 0) {
            const header = section.closest('.sidebar-section')?.querySelector('.section-header');
            if (header) header.setAttribute('tabindex', '0'); header.focus();
          }
        }
      });
    }

    
    /**
     * @param {Function} [onStatus] - (message, level) for reorder feedback.
     * @param {Function} [onReorder] - () after a row lands in a new position.
     * A shared control cannot reach the app singleton for this: a global
     * lookup is untestable and no-ops silently before the app is ready.
     * Call it again whenever the rows are rebuilt: row attributes are
     * reapplied, and the container's listeners bind once and read the
     * latest callbacks.
     */
    static makeSortable(container, rowSelector, onStatus = null, onReorder = null) {
      container.querySelectorAll(rowSelector).forEach((item, idx) => {
        item.draggable = true;
        item.setAttribute('tabindex', idx === 0 ? '0' : '-1');
        item.setAttribute('role', 'listitem');
        item.setAttribute('aria-grabbed', 'false');
      });
      const bound = sortables.has(container);
      sortables.set(container, { onStatus, onReorder });
      if (bound) return;
      const status = (msg, level) => sortables.get(container).onStatus?.(msg, level);
      const reordered = () => sortables.get(container).onReorder?.();
      const rowsOf = () => Array.from(container.querySelectorAll(rowSelector));
      // Row the dragged item lands before; undefined means the end of the list.
      const rowAfter = y => [...container.querySelectorAll(`${rowSelector}:not(.dragging)`)].reduce((closest, child) => {
        const box = child.getBoundingClientRect();
        const offset = y - box.top - box.height / 2;
        return offset < 0 && offset > closest.offset ? { offset, element: child } : closest;
      }, { offset: Number.NEGATIVE_INFINITY }).element;
      let draggedItem = null;
      let startIndex = -1;
      container.addEventListener('dragstart', (e) => {
        if (!container.classList.contains('is-orderable')) {
          e.preventDefault();
          return;
        }
        const targetItem = e.target.closest(rowSelector);
        if (targetItem && container.contains(targetItem) && !targetItem.dataset.locked) {
          draggedItem = targetItem;
          startIndex = rowsOf().indexOf(targetItem);
          draggedItem.classList.add('dragging');
          e.dataTransfer.effectAllowed = 'move';
        } else e.preventDefault();
      });
      container.addEventListener('dragend', () => {
        if (!draggedItem) return;
        draggedItem.classList.remove('dragging');
        const moved = rowsOf().indexOf(draggedItem) !== startIndex;
        draggedItem = null;
        if (moved) reordered();
      });
      container.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (!draggedItem) return;
        const afterElement = rowAfter(e.clientY);
        if (afterElement == null) {
          const firstLocked = container.querySelector(`${rowSelector}[data-locked="true"]`);
          if (firstLocked) container.insertBefore(draggedItem, firstLocked);
          else container.appendChild(draggedItem);
        } else if (afterElement.dataset.locked !== 'true') {
          container.insertBefore(draggedItem, afterElement);
        }
      });
      container.addEventListener('keydown', (e) => {
        const focused = document.activeElement;
        if (!focused || !focused.matches(rowSelector) || !container.contains(focused)) return;
        const items = rowsOf();
        const isGrabbed = focused.getAttribute('aria-grabbed') === 'true';
        if (e.key === ' ') {
          e.preventDefault();
          if (!container.classList.contains('is-orderable') || focused.dataset.locked) return;
          if (isGrabbed) {
            focused.setAttribute('aria-grabbed', 'false');
            focused.classList.remove('is-grabbed');
            status(i18n.t('messages.reorder.placed'), 'info');
          } else {
            items.forEach((item) => {
              item.setAttribute('aria-grabbed', 'false');
              item.classList.remove('is-grabbed');
            });
            focused.setAttribute('aria-grabbed', 'true');
            focused.classList.add('is-grabbed');
            status(i18n.t('messages.reorder.grabbed'), 'info');
          }
        }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const idx = items.indexOf(focused);
          const targetIdx = e.key === 'ArrowDown' ? idx + 1 : idx - 1;
          if (isGrabbed) {
            const sibling = e.key === 'ArrowDown' ? focused.nextElementSibling : focused.previousElementSibling;
            if (sibling && sibling.matches(rowSelector) && !sibling.dataset.locked) {
              if (e.key === 'ArrowUp') container.insertBefore(focused, sibling);
              else container.insertBefore(sibling, focused);
              focused.focus();
              reordered();
            }
          } else if (items[targetIdx]) {
            focused.setAttribute('tabindex', '-1');
            items[targetIdx].setAttribute('tabindex', '0');
            items[targetIdx].focus();
          }
        }
        if (e.key === 'Escape' && isGrabbed) {
          e.preventDefault();
          e.stopPropagation();
          focused.setAttribute('aria-grabbed', 'false');
          focused.classList.remove('is-grabbed');
          status(i18n.t('messages.reorder.cancelled'), 'info');
        }
      });
    }

    /**
     * Every file in a drop, folders walked recursively. The DataTransfer
     * is emptied once the drop event returns, so its items are read
     * synchronously here - call this before the handler's first await.
     * readEntries answers in batches (100 at a time in Chromium), so each
     * folder is read until it returns an empty one. Hidden entries (.git,
     * .DS_Store) are skipped.
     * @param {DataTransfer} dataTransfer
     * @returns {Promise<File[]>}
     */
    static async filesFromDrop(dataTransfer) {
      const files = [];
      const folders = [];
      for (const item of Array.from(dataTransfer?.items || [])) {
        if (item.kind !== 'file') continue;
        const entry = item.webkitGetAsEntry?.();
        if (entry?.isDirectory) {
          folders.push(entry);
        } else {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      if (files.length === 0 && folders.length === 0) return Array.from(dataTransfer?.files || []);
      const readBatch = (reader) => new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      const readFile = (entry) => new Promise((resolve, reject) => entry.file(resolve, reject));
      const walk = async (folder) => {
        const reader = folder.createReader();
        for (;;) {
          const batch = await readBatch(reader);
          if (batch.length === 0) return;
          for (const entry of batch) {
            if (entry.name.startsWith('.')) continue;
            if (entry.isDirectory) await walk(entry);
            else files.push(await readFile(entry));
          }
        }
      };
      for (const folder of folders) {
        try {
          await walk(folder);
        } catch (err) {
          console.warn(`[UIControls] Could not read the dropped folder "${folder.name}":`, err);
        }
      }
      return files;
    }

    /**
     * A duration as h:mm:ss, or m:ss under an hour.
     * @param {number} seconds
     * @returns {string}
     */
    static formatDuration(seconds) {
      const total = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0));
      const h = Math.floor(total / 3600), m = Math.floor(total % 3600 / 60), s = total % 60;
      const pad = value => String(value).padStart(2, '0');
      return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
    }

    /**
     * A coordinate or length as the readouts write it, to the configured decimals.
     * @param {number} value - mm, or degrees on a rotary axis
     * @returns {string} '-' for a value that is not a finite number
     */
    static formatCoordinate(value) {
      return Number.isFinite(value) ? value.toFixed(D.geometry.decimals.coordinates) : '-';
    }

    /**
     * The language and theme pickers. Choices from custom files come first,
     * each marked Custom, then the shipped ones. A choice that loads a file
     * holds its picker until the file lands; a failure is reported and the
     * picker goes back to the choice in use.
     * @param {BaseAppUI} ui - reports a failed load
     * @param {{language?: ?HTMLSelectElement, theme?: ?HTMLSelectElement}} selects
     */
    static bindPreferencePickers(ui, { language = null, theme = null }) {
      const hold = async (select, apply, failureKey) => {
        const option = select.selectedOptions[0];
        const label = option.textContent;
        option.textContent = i18n.t('common.loading');
        select.disabled = true;
        const applied = await apply(select.value).then(result => result !== false, error => {
          console.error('[UIControls] Preference change failed:', error);
          ui.setStatus(i18n.t(failureKey, { error }), 'error');
          return false;
        });
        option.textContent = label;
        select.disabled = false;
        select.focus();
        return applied;
      };
      const fill = (select, choices, current) => {
        const option = ({ value, label, shipped }) => new Option(shipped ? label : i18n.t('devices.maturity.custom.label', { name: label }), value, false, value === current);
        select.replaceChildren(...choices.filter(choice => !choice.shipped).map(option), ...choices.filter(choice => choice.shipped).map(option));
      };
      if (language) {
        fill(language, i18n.available().map(([value, label]) => ({ value, label, shipped: i18n.isShipped(value) })), i18n.locale);
        // Every shipped language names itself in its own script: lang lets the
        // browser pick its font and a screen reader its voice, and dir=auto
        // runs a right-to-left name right to left in the open list.
        for (const option of language.options) {
          option.dir = 'auto';
          if (i18n.isShipped(option.value)) option.lang = option.value;
        }
        language.onchange = async () => {
          if (!(await hold(language, value => i18n.setLocale(value), 'messages.language.loadFailed'))) language.value = i18n.locale;
        };
      }
      if (theme) {
        fill(theme, window.ThemeLoader.list().map(({ id, label }) => ({
          value: id,
          label: label != null ? i18n.format(label) : i18n.t(['params', 'theme', 'options', id]),
          shipped: window.ThemeLoader.builtIn.has(id)
        })), window.ThemeLoader.currentTheme);
        theme.onchange = async () => {
          if (!(await hold(theme, value => window.ThemeLoader.applyTheme(value), 'messages.theme.loadFailed'))) theme.value = window.ThemeLoader.currentTheme;
        };
      }
    }

    /**
     * A drop zone: a click, Enter or Space opens its file input, and files
     * dropped on it or picked go to onFiles. Its drops stop at the zone, so
     * the page's own drop target never sees them. Bound through properties,
     * so binding again replaces the handlers.
     * @param {HTMLElement} zone - holds an input[type="file"]
     * @param {(files: File[]) => void} onFiles
     */
    static bindDropZone(zone, onFiles) {
      const input = zone.querySelector('input[type="file"]');
      zone.onclick = e => {
        if (e.target !== input) input.click();
      };
      zone.onkeydown = e => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        input.click();
      };
      input.onchange = () => {
        const files = [...input.files];
        input.value = '';
        if (files.length > 0) onFiles(files);
      };
      zone.ondragover = e => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        e.stopPropagation();
        zone.classList.add('dragging');
      };
      zone.ondragleave = () => zone.classList.remove('dragging');
      zone.ondrop = async e => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        e.stopPropagation();
        zone.classList.remove('dragging');
        // filesFromDrop reads the DataTransfer before this handler yields
        const files = await UIControls.filesFromDrop(e.dataTransfer);
        if (files.length > 0) onFiles(files);
      };
    }

    /** Expands a specific collapsible section by header selector. */
    static expandSection(headerSelector) {
      const header = document.querySelector(headerSelector);
      if (!header) return;
      const targetId = header.getAttribute('data-target') || header.getAttribute('aria-controls');
      const content = targetId ? document.getElementById(targetId) : header.nextElementSibling;
      if (content && content.classList.contains('collapsed')) {
        content.classList.remove('collapsed');
        const indicator = header.querySelector('.collapse-indicator');
        if (indicator) indicator.classList.remove('collapsed');
        header.setAttribute('aria-expanded', 'true');
      }
    }

    /**  Collapses all collapsible sections inside a container. */
    static collapseAllIn(containerSelector) {
      const container = document.querySelector(containerSelector);
      if (!container) return;
      container.querySelectorAll('.section-content.collapsible').forEach(content => {
        content.classList.add('collapsed');
        const header = content.previousElementSibling;
        const indicator = header?.querySelector('.collapse-indicator');
        if (indicator) indicator.classList.add('collapsed');
        if (header) header.setAttribute('aria-expanded', 'false');
      });
    }

    /** Wires the viz panel toggle button and outside-click-to-close. */
    static setupVizPanelButton(btnId, panelId) {
      const btn = document.getElementById(btnId || 'show-viz-panel-btn');
      const panel = document.getElementById(panelId || 'viz-panel');
      if (!btn || !panel) return;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        panel.classList.toggle('collapsed');
        btn.classList.toggle('active', !panel.classList.contains('collapsed'));
      });
      document.addEventListener('click', (e) => {
        if (!panel.classList.contains('collapsed') &&
          !panel.contains(e.target) && !btn.contains(e.target)) {
          panel.classList.add('collapsed');
          btn.classList.remove('active');
        }
      });
      panel.addEventListener('click', (e) => e.stopPropagation());
    }

    /**
     * Attaches arrow-key, Enter, and Escape navigation to a property
     * form container. Used for right-sidebar parameter grids.
     */
    static setupPropertyGridNavigation(container) {
      const getNavigableItems = () => Array.from(container.querySelectorAll(
        '.property-field, input:not([disabled]), select:not([disabled]), button:not([disabled])'
      )).filter(el => el.offsetParent !== null && (!el.matches('input, select') || !el.closest('.property-field')));
      const items = getNavigableItems();
      if (items.length === 0) return;
      items.forEach((el, idx) => {el.setAttribute('tabindex', idx === 0 ? '0' : '-1');});
      if (container.dataset.hasNavListener === 'true') return;
      container.dataset.hasNavListener = 'true';
      container.addEventListener('keydown', (e) => {
        const focused = document.activeElement;
        if (!container.contains(focused)) return;
        const currentItems = getNavigableItems();
        const currentIdx = currentItems.indexOf(focused);
        const isEditing = focused.matches('input, select, textarea') && focused.closest('.property-field');
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          // Native stepping owns arrows on these.
          if (focused.tagName === 'SELECT' || focused.type === 'number') return;
          e.preventDefault();
          if (window.TooltipManager) window.TooltipManager.hide();
          const nextIdx = e.key === 'ArrowDown' ? currentIdx + 1 : currentIdx - 1;
          if (currentItems[nextIdx]) {
            focused.setAttribute('tabindex', '-1');
            currentItems[nextIdx].setAttribute('tabindex', '0');
            currentItems[nextIdx].focus();
          }
          return;
        }
        if ((e.key === 'Enter' || e.key === ' ') && focused.classList.contains('property-field')) {
          e.preventDefault();
          const input = focused.querySelector('input:not([disabled]), select:not([disabled])');
          if (input) { input.focus(); if (input.select) input.select(); }
          return;
        }
        if (e.key === 'Enter' && isEditing && !focused.matches('textarea')) {
          e.preventDefault();
          // The control is not a navigable item - its row is - so step from the row. Looked
          // up before the blur: committing can re-render the form.
          const row = focused.closest('.property-field');
          const next = currentItems[currentItems.indexOf(row) + 1];
          focused.blur();
          if (next?.isConnected) {
            row.setAttribute('tabindex', '-1');
            next.setAttribute('tabindex', '0');
            next.focus();
          }
          return;
        }
        if (e.key === 'Escape') {
          if (isEditing) {
            e.preventDefault();
            e.stopPropagation();
            focused.blur();
            const row = focused.closest('.property-field');
            if (row) { row.setAttribute('tabindex', '0'); row.focus(); }
          }
        }
      });
    }

    /**
     * Attaches standard tree keyboard navigation to a container.
     * Works for NavScenePanel, NavTreePanel and NavOperationsPanel.
     * @param {HTMLElement} container - The tree container element
     * @param {string|Array} rows - A row selector for a flat tree, or an
     *    ordered levels descriptor [{ selector, idFrom, onActivate }] with
     *    index 0 outermost. Descend/ascend are derived from document order:
     *    a child row follows its parent and the run ends at the first row
     *    at the same or shallower depth, so a tree gains a level by adding
     *    an entry rather than a switch arm.
     * @param {Object} callbacks
     * @param {Function} [callbacks.onSelect] - (id, e) Enter/Space, when the
     *    focused level declares no onActivate
     * @param {Function} [callbacks.onDelete] - (id, focused) Delete/Backspace
     * @param {Function} [callbacks.onExpand] - (id, focused) ArrowRight, when
     *    there is no deeper row to move to
     * @param {Function} [callbacks.onCollapse] - (id, focused, items, idx)
     *    ArrowLeft, when there is no shallower row to move to
     *    @param {Function} [callbacks.depthOf] - (el) => number. Overrides the
     *    levels-derived depth for trees whose nesting is runtime, e.g. reading
     *    aria-level. Required for ArrowLeft/ArrowRight to traverse a
     *    variable-depth tree.
     * @param {Function} [callbacks.onKey] - (key, id, focused, e) anything else.
     */
    static setupTreeKeyboard(container, rows, callbacks) {
      const levels = Array.isArray(rows) ? rows : [{ selector: rows, idFrom: null, onActivate: null }];
      const allSelector = levels.map(l => l.selector).join(', ');
      container.addEventListener('keydown', e => {
        const focused = document.activeElement;
        if (!container.contains(focused)) return;
        // offsetParent filters collapsed rows: a hidden row cannot take
        // focus, and stepping onto one strands the roving tabindex.
        const items = Array.from(container.querySelectorAll(allSelector)).filter(el => el.offsetParent !== null);
        const idx = items.indexOf(focused);
        if (idx === -1) return;
        // A tree with runtime depth (nested groups) supplies its own
        // depth reader; a fixed-shape tree derives it from the levels
        // list. Either way descend/ascend below is the same walk.
        const depthOf = callbacks.depthOf || (el => {
          const d = levels.findIndex(l => el.matches(l.selector));
          return d === -1 ? 0 : d;
        });
        const depth = depthOf(focused);
        const level = levels[depth] || levels[0];
        const id = level.idFrom ? level.idFrom(focused) : (focused.dataset.pathId || focused.dataset.groupId
          || focused.dataset.bucketId || focused.dataset.fileId || focused.closest('[data-file-id]')?.dataset.fileId);
        const moveTo = el => {
          if (!el) return;
          focused.setAttribute('tabindex', '-1');
          el.setAttribute('tabindex', '0');
          el.focus();
        };
        // First row deeper than this one, before the run ends.
        const firstChild = () => {
          for (let i = idx + 1; i < items.length; i++) {
            const d = depthOf(items[i]);
            if (d <= depth) return null;
            if (d === depth + 1) return items[i];
          }
          return null;
        };
        // Nearest row above that is shallower - the owning parent.
        const parentRow = () => {
          for (let i = idx - 1; i >= 0; i--) {
            if (depthOf(items[i]) < depth) return items[i];
          }
          return null;
        };

        switch (e.key) {
          case 'ArrowDown':
            e.preventDefault();
            moveTo(items[idx + 1]);
            break;
          case 'ArrowUp':
            e.preventDefault();
            moveTo(items[idx - 1]);
            break;
          case 'ArrowRight': {
            e.preventDefault();
            // Descend if the tree has depth here. A flat tree falls
            // through to onExpand, which is where group expansion
            // lives - the two are different questions.
            const child = firstChild();
            if (child) moveTo(child);
            else if (callbacks.onExpand && id) callbacks.onExpand(id, focused);
            break;
          }
          case 'ArrowLeft': {
            e.preventDefault();
            // onCollapse first: a group that is open should close
            // before focus leaves it. It returns truthy when it acted.
            if (callbacks.onCollapse && callbacks.onCollapse(id, focused, items, idx) === true) break;
            const parent = parentRow();
            if (parent) moveTo(parent);
            break;
          }
          case 'Enter':
          case ' ':
            e.preventDefault();
            if (level.onActivate) level.onActivate(focused, e);
            else if (callbacks.onSelect && id) callbacks.onSelect(id, e);
            break;
          case 'Delete':
          case 'Backspace':
            // Without stopPropagation the same keystroke reaches the
            // document listener and runs the GLOBAL delete on the
            // canvas selection as well as this node.
            e.preventDefault();
            e.stopPropagation();
            if (callbacks.onDelete && id) callbacks.onDelete(id, focused);
            break;
          case 'Home':
            e.preventDefault();
            moveTo(items[0]);
            break;
          case 'End':
            e.preventDefault();
            moveTo(items[items.length - 1]);
            break;
          default:
            if (callbacks.onKey) callbacks.onKey(e.key, id, focused, e);
            break;
        }
      });
    }

    /**
     * Identity of a tree row across a rebuild. Bucket headers carry no id
     * of their own, so the owning row supplies it.
     */
    static treeRowKey(el) {
      if (!el) return null;
      const owner = el.dataset.pathId || el.dataset.groupId || el.dataset.bucketId || el.dataset.fileId || el.closest('[data-bucket-id]')?.dataset.bucketId || '';
      const stage = el.dataset.stage || (el.classList.contains('bucket-header') ? 'geometry' : '');
      return `${owner}|${stage}`;
    }

    /**
     * Exactly one row carries tabindex="0" so Tab can enter the tree.
     * Without it every row is -1 and the panel is mouse-only.
     */
    static seedRovingTabindex(container, rowSelector) {
      if (!container) return null;
      const rows = Array.from(container.querySelectorAll(rowSelector));
      if (!rows.length) return null;
      const entry = rows.find(r => r.getAttribute('tabindex') === '0') || rows.find(r => r.classList.contains('selected')) || rows[0];
      for (const r of rows) r.setAttribute('tabindex', r === entry ? '0' : '-1');
      return entry;
    }

    /**
     * Runs a rebuild that replaces rows and puts focus back on the same
     * logical node, falling back to the same position when it is gone.
     */
    static preserveTreeFocus(container, rowSelector, rebuild) {
      const active = document.activeElement;
      const had = !!container && container.contains(active) && typeof active.matches === 'function' && active.matches(rowSelector);
      const key = had ? UIControls.treeRowKey(active) : null;
      const index = had ? Array.from(container.querySelectorAll(rowSelector)).indexOf(active) : -1;
      rebuild();
      const rows = Array.from(container?.querySelectorAll(rowSelector) || []);
      if (!rows.length) return;
      const target = (key && rows.find(r => UIControls.treeRowKey(r) === key))
        || (index >= 0 ? rows[Math.min(index, rows.length - 1)] : null)
        || rows.find(r => r.classList.contains('selected')) || rows[0];
      for (const r of rows) r.setAttribute('tabindex', r === target ? '0' : '-1');
      if (had) target.focus();
    }
  }

  window.EventEmitter = EventEmitter;
  window.UIControls = UIControls;
})();