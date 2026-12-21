/*!
 * @file        language/comparator/comparator-grid.js
 * @description Table rendering, lazy cell editors, and row actions for comparator
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const ROOT = globalThis;
  const Rules = ROOT.PackRules;
  const Core = ROOT.ComparatorCore;

  const STATUS_LABELS = {
    human: 'Human (1)',
    llm: 'LLM (0)',
    untracked: 'Untracked'
  };

  const FILTERS = {
    todo: info => info.todo,
    'missing-right': info => info.missing,
    invalid: info => info.warnings.length > 0,
    stale: info => info.stale,
    llm: info => Boolean(info.status && info.status.state !== 'human'),
    human: info => Boolean(info.status && info.status.state === 'human'),
    modified: info => info.modified,
    conflicts: info => info.conflict,
    diff: info => info.flagDiff || !Core.sameValue(info.leftVal, info.rightVal),
    'schema-diff': info => info.schemaDiff,
    orphans: info => info.isOrphan
  };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const badge = (className, text) => el('span', `badge ${className}`, text);

  function button(className, text, title, onClick) {
    const node = el('button', className, text);
    node.type = 'button';
    if (title) node.title = title;
    node.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
    return node;
  }

  function renderStatic(td, val) {
    if (typeof val === 'string') {
      td.appendChild(document.createTextNode(val));
    } else if (Rules.isPlural(val)) {
      for (const [form, str] of Object.entries(val)) td.appendChild(el('div', 'plural-line', `[${form}] ${str}`));
    }
  }

  function emptySummary() {
    return { todo: 0, missing: 0, invalid: 0, stale: 0, orphans: 0, conflicts: 0, human: 0, llm: 0, untracked: 0 };
  }

  function tally(summary, info) {
    if (info.todo) summary.todo++;
    if (info.missing) summary.missing++;
    if (info.warnings.length) summary.invalid++;
    if (info.stale) summary.stale++;
    if (info.isOrphan) summary.orphans++;
    if (info.conflict) summary.conflicts++;
    if (info.hasRight && info.status) summary[info.status.state]++;
  }

  class ComparatorGrid {
    constructor(handlers) {
      this.tbody = handlers.tbody;
      this.h = handlers;
    }

    /**
     * One row's facts. Validation, missing and orphan are against current en.json (the schema the
     * apps check); the Source column only feeds the comparison filters and badges.
     */
    evaluateKey(key, state) {
      const { schema, target, left, sameLocale } = state;
      const hasLeft = Object.hasOwn(left.flat, key);
      const hasRight = Object.hasOwn(target.flat, key);
      const hasEn = Object.hasOwn(schema.flat, key);
      const leftVal = hasLeft ? left.flat[key] : undefined;
      const rightVal = hasRight ? target.flat[key] : undefined;
      const status = target.status(key);
      const warnings = hasEn && hasRight ? this.h.onValidate(schema.flat[key], rightVal) : [];
      const missing = hasEn && (!hasRight || Rules.isBlank(rightVal));
      const stale = Boolean(status && status.stale);
      const leftSeg = left.segments.get(key);
      const rightSeg = target.segments.get(key);
      const enSeg = schema.segments.get(key);
      const segmentDiff = Boolean(hasLeft && hasRight && leftSeg && rightSeg && leftSeg.join('\0') !== rightSeg.join('\0'));
      const rightCanonicalDiff = Boolean(hasRight && enSeg && rightSeg && enSeg.join('\0') !== rightSeg.join('\0'));
      const typeDiff = hasLeft && hasRight && Rules.isPlural(leftVal) !== Rules.isPlural(rightVal);
      const onlyLeft = hasLeft && !hasRight;
      const onlyRight = !hasLeft && hasRight;
      const leftFlag = left.tracking.flags.get(key);
      const rightFlag = target.flags.get(key);
      const flagDiff = Boolean(
        sameLocale && left.locale !== 'en' && left.tracking.flags.size && target.flags.size
        && hasLeft && hasRight && leftFlag !== rightFlag
      );
      return {
        hasLeft,
        hasRight,
        hasEn,
        leftVal,
        rightVal,
        status,
        warnings,
        missing,
        stale,
        isOrphan: hasRight && !hasEn && state.schemaLoaded,
        onlyLeft,
        onlyRight,
        segmentDiff,
        rightCanonicalDiff,
        typeDiff,
        schemaDiff: onlyLeft || onlyRight || segmentDiff || rightCanonicalDiff || typeDiff,
        leftFlag,
        rightFlag,
        flagDiff,
        todo: hasEn && (missing || warnings.length > 0 || stale || Boolean(status && status.state !== 'human')),
        modified: target.modified.has(key),
        conflict: target.conflicts.has(key)
      };
    }

    passesFilter(key, info, state) {
      if (state.changeKeys) {
        if (!state.changeKeys.has(key)) return false;
      } else if (state.filter === 'renames') {
        if (!state.renameMap.has(key)) return false;
      } else if (FILTERS[state.filter] && !FILTERS[state.filter](info)) {
        return false;
      }
      if (!state.search) return true;
      return key.toLowerCase().includes(state.search)
        || Core.toPlainText(info.leftVal).toLowerCase().includes(state.search)
        || Core.toPlainText(info.rightVal).toLowerCase().includes(state.search);
    }

    render(state, scrollSelected = false) {
      this.tbody.textContent = '';
      const fragment = document.createDocumentFragment();
      const summary = emptySummary();
      let renderedCount = 0;
      for (const key of state.keys) {
        const info = this.evaluateKey(key, state);
        tally(summary, info);
        if (!this.passesFilter(key, info, state)) continue;
        fragment.appendChild(this.buildRow(key, state, info));
        renderedCount++;
      }
      this.tbody.appendChild(fragment);
      if (state.selectedKey) this.selectRow(state.selectedKey, scrollSelected);
      return { renderedCount, summary };
    }

    summarize(state) {
      const summary = emptySummary();
      for (const key of state.keys) tally(summary, this.evaluateKey(key, state));
      return summary;
    }

    renderRowOnly(key, state) {
      const tr = this.tbody.querySelector(`tr[data-key="${CSS.escape(key)}"]`);
      if (!tr) return;
      const replacement = this.buildRow(key, state);
      tr.replaceWith(replacement);
      if (key === state.selectedKey) replacement.classList.add('selected');
    }

    selectRow(key, scroll = false) {
      this.tbody.querySelectorAll('tr.selected').forEach(r => r.classList.remove('selected'));
      if (!key) return;
      const tr = this.tbody.querySelector(`tr[data-key="${CSS.escape(key)}"]`);
      if (tr) {
        tr.classList.add('selected');
        if (scroll) tr.scrollIntoView({ block: 'center' });
      }
    }

    moveSelection(delta, currentKey) {
      const rows = Array.from(this.tbody.querySelectorAll('tr'));
      if (!rows.length) return null;
      let idx = rows.findIndex(r => r.dataset.key === currentKey);
      if (delta > 0) idx = idx < rows.length - 1 ? idx + 1 : 0;
      else idx = idx > 0 ? idx - 1 : rows.length - 1;
      const nextKey = rows[idx].dataset.key;
      this.selectRow(nextKey, true);
      return nextKey;
    }

    buildRow(key, state, info = this.evaluateKey(key, state)) {
      const { target, left, sameLocale, filter, renameMap, changeSet } = state;
      const editable = target.editable;
      const tr = el('tr');
      tr.dataset.key = key;
      if (info.modified) tr.classList.add('row-modified');
      tr.addEventListener('click', () => {
        document.body.classList.remove('is-keyboard-nav');
        this.h.onSelectRow(key);
      });

      const tdKey = el('td', 'key-cell');
      const keyInner = el('div', 'key-inner');
      keyInner.appendChild(el('span', 'key-text', key));
      if (info.modified) keyInner.appendChild(button('btn-revert', '↶', 'Revert to the loaded pack', () => this.h.onRevertKey(key)));
      tdKey.appendChild(keyInner);
      if (info.status) tdKey.appendChild(badge(`badge-status badge-${info.status.state}`, STATUS_LABELS[info.status.state]));
      if (info.stale) tdKey.appendChild(badge('badge-status badge-stale', 'EN changed'));
      if (info.conflict) tdKey.appendChild(badge('badge-status badge-conflict', 'Draft conflict'));
      if (info.onlyLeft && (sameLocale || left.locale !== 'en')) {
        tdKey.appendChild(badge(`badge-status ${sameLocale ? 'badge-stale' : 'badge-llm'}`, sameLocale ? 'Removed' : 'Only on Source'));
      }
      if (info.onlyRight) {
        tdKey.appendChild(badge(`badge-status ${sameLocale ? 'badge-human' : 'badge-stale'}`, sameLocale ? 'Added' : 'Only on Target'));
      }
      if (info.segmentDiff || info.rightCanonicalDiff) tdKey.appendChild(badge('badge-status badge-stale', 'Split key'));
      if (info.typeDiff) tdKey.appendChild(badge('badge-status badge-stale', 'Type mismatch'));
      if (info.flagDiff) {
        const fmt = f => (f === 1 ? '1' : f === 0 ? '0' : 'none');
        tdKey.appendChild(badge('badge-status badge-llm', `Flag: ${fmt(info.leftFlag)} -> ${fmt(info.rightFlag)}`));
      }
      tr.appendChild(tdKey);

      const tdLeft = el('td', left.dir === 'rtl' ? 'col-dir-rtl' : 'col-dir-ltr');
      if (!info.hasLeft) {
        tdLeft.appendChild(el('span', 'missing', '[MISSING]'));
      } else {
        renderStatic(tdLeft, info.leftVal);
        if (sameLocale && left.locale !== 'en' && left.tracking.flags.has(key)) {
          const leftState = info.leftFlag === 1 ? 'human' : 'llm';
          tdLeft.appendChild(badge(`badge-status badge-${leftState}`, `Left: ${STATUS_LABELS[leftState]}`));
        }
        if (sameLocale && editable && !Core.sameValue(info.leftVal, info.rightVal)) {
          tdLeft.appendChild(button('btn btn-copy-left', 'Copy Left', 'Copy this version into the editable column', () => this.h.onCopyLeft(key)));
        }
      }
      const renameCand = renameMap.get(key);
      if (filter === 'renames' && renameCand && renameCand.oldEn !== undefined) {
        tdLeft.appendChild(el('div', 'badge badge-prev', `Old EN: ${Core.toPlainText(renameCand.oldEn)}`));
      }
      if (changeSet && Object.hasOwn(changeSet.before, key)) {
        const before = changeSet.before[key].v;
        tdLeft.appendChild(el('div', 'badge badge-prev', before === undefined
          ? 'Before this change set: (absent)'
          : `Before this change set: ${Core.toPlainText(before)}`));
      }
      tr.appendChild(tdLeft);

      const tdRight = el('td', target.dir === 'rtl' ? 'col-dir-rtl' : 'col-dir-ltr');
      if (!info.hasRight) {
        if (editable && (info.hasEn || info.hasLeft)) {
          tdRight.appendChild(button('btn-add-translation', '+ Add Translation', '', () => {
            // Nothing is stored until the editor commits text
            tdRight.textContent = '';
            this.renderLazyCell(tdRight, key, this.h.newValueFor(key), target.dir, target.locale);
            tdRight.firstChild.click();
          }));
        } else {
          tdRight.appendChild(el('span', 'missing', !info.hasEn && !info.hasLeft ? '[DELETED]' : '[MISSING]'));
        }
      } else {
        if (editable) this.renderLazyCell(tdRight, key, info.rightVal, target.dir, target.locale);
        else renderStatic(tdRight, info.rightVal);

        if (info.conflict) {
          const loaded = Object.hasOwn(target.original, key) ? Core.toPlainText(target.original[key]) : '(absent)';
          tdRight.appendChild(el('div', 'badge badge-prev badge-conflict', `Loaded pack now: ${loaded}`));
          if (editable) {
            tdRight.appendChild(button('btn btn-keep-draft', 'Keep Draft', 'Keep this value over the loaded pack (↶ takes the loaded one)', () => this.h.onKeepConflict(key)));
          }
        }
        if (editable && info.status && info.hasEn && !Rules.isBlank(info.rightVal)) {
          const human = info.status.state === 'human' && !info.stale;
          const label = human ? '↺ Mark LLM (0)' : info.stale ? '✓ Confirm EN (1)' : '✓ Approve (1)';
          const title = info.stale ? 'The English changed after this was translated or reviewed: confirm it still fits' : '';
          tdRight.appendChild(button(human ? 'btn btn-approve is-human' : 'btn btn-approve', label, title, () => this.h.onSetFlag(key, human ? 0 : 1)));
        }
        if (editable && info.rightCanonicalDiff) {
          tdRight.appendChild(button('btn btn-action btn-fix-nesting', 'Fix Nesting', 'Repair split dotted key nesting to match en.json', () => this.h.onHealKey(key)));
        }
        if (editable) {
          tdRight.appendChild(button(
            info.isOrphan ? 'btn btn-danger btn-delete-key' : 'btn btn-delete-key',
            info.isOrphan ? 'Delete Orphan' : 'Delete',
            info.isOrphan ? 'Delete key absent from en.json' : 'Remove translation so app falls back to English',
            () => this.h.onDeleteKey(key)
          ));
        }
        if (filter === 'renames' && editable && renameCand) tdRight.appendChild(this.renameControls(key, renameCand, state.renameMissingKeys));
        for (const w of info.warnings) tdRight.appendChild(el('div', 'badge', w));
      }
      tr.appendChild(tdRight);
      return tr;
    }

    renameControls(key, cand, missingKeys) {
      const box = el('div', 'rename-row-controls');
      const select = el('select', 'rename-row-select');
      const listed = new Set();
      for (const opt of cand.options) {
        const note = opt.exact ? 'exact' : opt.byPathOnly ? 'key match' : `${Math.round(opt.score * 100)}%`;
        select.add(new Option(`${opt.to} (${note})`, opt.to));
        listed.add(opt.to);
      }
      for (const mKey of missingKeys) {
        if (!listed.has(mKey)) select.add(new Option(mKey, mKey));
      }
      select.value = cand.suggestedTo;
      select.addEventListener('click', (e) => e.stopPropagation());
      box.append(select, button('btn btn-action', 'Move Here', '', () => this.h.onMoveOrphan(key, select.value)));
      return box;
    }

    /**
     * Renders plain text until clicked or focused, so mounting ~2000 rows does not force
     * field-sizing layout across hundreds of offscreen textareas.
     */
    renderLazyCell(td, key, val, dir, locale) {
      if (typeof val === 'string') {
        const display = el('div', 'cell-display', val);
        display.dir = dir;
        display.tabIndex = 0;
        display.setAttribute('role', 'textbox');
        display.setAttribute('aria-label', key);
        const activate = (e) => {
          e.stopPropagation();
          this.mountStringEditor(display, key, val, dir);
        };
        display.addEventListener('click', activate);
        display.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            activate(e);
          }
        });
        td.appendChild(display);
      } else if (Rules.isPlural(val)) {
        const container = el('div', 'plural-display');
        container.tabIndex = 0;
        const required = Rules.requiredForms(locale);
        const targetForms = Rules.PLURAL_FORMS.filter(form => required.includes(form) || Object.hasOwn(val, form));
        for (const form of targetForms) {
          const row = el('div', 'plural-editor-row');
          row.appendChild(el('span', 'plural-label', form));
          const text = el('span', 'plural-text', val[form] || '');
          text.dir = dir;
          row.appendChild(text);
          container.appendChild(row);
        }
        const activate = (e) => {
          e.stopPropagation();
          this.mountPluralEditor(container, key, val, dir, targetForms);
        };
        container.addEventListener('click', activate);
        container.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            activate(e);
          }
        });
        td.appendChild(container);
      }
    }

    mountStringEditor(display, key, initialVal, dir) {
      if (!display.parentNode) return;
      const input = el('textarea', 'cell-editor');
      input.value = initialVal;
      input.dir = dir;
      input.setAttribute('aria-label', key);
      let cancelled = false;
      input.addEventListener('blur', () => {
        if (!cancelled && input.value !== initialVal) this.h.onEditValue(key, input.value);
        else input.replaceWith(display);
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          cancelled = true;
          input.blur();
        } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          input.blur();
        }
      });
      display.replaceWith(input);
      input.focus();
    }

    mountPluralEditor(display, key, val, dir, targetForms) {
      if (!display.parentNode) return;
      const container = el('div', 'plural-editor-container');
      const draft = { ...val };
      const inputs = [];
      for (const form of targetForms) {
        const row = el('div', 'plural-editor-row');
        row.appendChild(el('span', 'plural-label', form));
        const input = el('input', 'plural-input');
        input.type = 'text';
        input.dir = dir;
        input.value = draft[form] || '';
        input.setAttribute('aria-label', `${key} [${form}]`);
        input.addEventListener('input', () => {
          draft[form] = input.value;
        });
        row.appendChild(input);
        container.appendChild(row);
        inputs.push(input);
      }

      let cancelled = false;
      let pointerInside = false;
      container.addEventListener('mousedown', () => {
        pointerInside = true;
        window.addEventListener('mouseup', () => {
          pointerInside = false;
        }, { once: true });
      });

      const commitOrRestore = () => {
        if (cancelled || !container.parentNode) return;
        if (Core.canonicalSerialize(draft) !== Core.canonicalSerialize(val)) this.h.onEditValue(key, draft);
        else container.replaceWith(display);
      };

      // Commits on focus leaving the editor, so a toolbar or row click sees the edited value
      container.addEventListener('focusout', (e) => {
        if (cancelled || !container.parentNode) return;
        if (e.relatedTarget && container.contains(e.relatedTarget)) return;
        if (pointerInside) {
          if (inputs[0]) inputs[0].focus();
          return;
        }
        commitOrRestore();
      });
      container.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          cancelled = true;
          container.replaceWith(display);
        } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          commitOrRestore();
        }
      });

      display.replaceWith(container);
      if (inputs[0]) inputs[0].focus();
    }
  }

  ROOT.ComparatorGrid = ComparatorGrid;
})();