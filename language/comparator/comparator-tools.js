/*!
 * @file        language/comparator/comparator-tools.js
 * @description The Tools dialog: an LLM batch out of the target pack, replies and reviewed diffs back in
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
  const Core = ROOT.ComparatorCore;
  const Llm = ROOT.ComparatorLlm;

  const byOutcome = outcome => plan => plan.items.filter(i => i.outcome === outcome);

  // Preview groups in display order; the first five are what a reviewer should read
  const PREVIEW_GROUPS = [
    { id: 'rejected', heading: 'Rejected by the pack rules', note: 'not applied', open: true, pick: byOutcome('rejected') },
    { id: 'english', heading: 'Sentences left in English', note: 'skipped', open: true, pick: byOutcome('english') },
    { id: 'conflict', heading: 'Differs from a human-reviewed value', note: 'not applied', open: true, pick: byOutcome('conflict') },
    { id: 'inconsistent', heading: 'Same English, different translation', note: 'applied, check', open: true, pick: plan => plan.items.filter(i => i.inconsistent) },
    { id: 'same', heading: 'Same as the English', note: 'applied, check', open: true, pick: plan => plan.items.filter(i => i.same) },
    { id: 'add', heading: 'Add', note: '', open: false, pick: byOutcome('add') },
    { id: 'update', heading: 'Update', note: '', open: false, pick: byOutcome('update') },
    { id: 'rename', heading: 'Move (_renames)', note: '', open: false, pick: plan => plan.renames },
    { id: 'delete', heading: 'Delete (_delete)', note: '', open: false, pick: plan => plan.deletes },
    { id: 'protected', heading: 'Human (1), kept', note: 'not applied', open: false, pick: byOutcome('protected') },
    { id: 'unchanged', heading: 'Unchanged', note: 'not applied', open: false, pick: byOutcome('unchanged') }
  ];

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const clip = (val, max = 160) => {
    const text = Core.toPlainText(val);
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };

  function previewLine(group, item) {
    switch (group) {
      case 'rejected': return item.rename ? `→ ${item.to}: ${item.reason}` : item.reason;
      case 'update': return `${clip(item.before)} → ${clip(item.value)}`;
      case 'conflict': return `here: ${clip(item.before)} | reply: ${clip(item.value)}`;
      case 'inconsistent': return `${clip(item.value)} | elsewhere: ${item.inconsistent
        .map(v => `${clip(v.value, 60)} (${v.keys.slice(0, 2).join(', ')}${v.keys.length > 2 ? ', …' : ''})`)
        .join('; ')}`;
      case 'protected':
      case 'unchanged':
      case 'delete': return clip(item.before);
      default: return clip(item.value);
    }
  }

  /**
   * Reads the page's state (target, schema, Source column, sources) through app and hands an
   * applied import back through app.afterImport.
   */
  class ComparatorTools {
    constructor(app) {
      this.app = app;
      this.dom = app.dom;
      this.pendingPatch = null;
      this.lastRetry = null;
      this.batch = null;
      const d = this.dom;
      d.btnLlmPrepare.addEventListener('click', () => this.prepareBatch());
      d.btnLlmLoad.addEventListener('click', () => d.fileLlmPatch.click());
      d.fileLlmPatch.addEventListener('change', (e) => this.loadPatchFile(e));
      d.btnLlmPreview.addEventListener('click', () => this.previewPatch(d.txtLlmPatch.value, 'pasted reply'));
      d.chkPatchMergeFlags.addEventListener('change', () => this.renderPreview());
      d.chkPatchSkipEnglish.addEventListener('change', () => this.renderPreview());
      d.btnLlmConfirm.addEventListener('click', () => this.applyPatch());
      d.btnLlmRetry.addEventListener('click', () => this.exportRetry());
    }

    /** A new target: the batch, preview and retry list belong to the old one. */
    reset() {
      this.pendingPatch = null;
      this.lastRetry = null;
      this.batch = null;
      this.dom.llmBatch.textContent = '';
      this.dom.patchPreview.textContent = '';
      this.dom.btnLlmConfirm.disabled = true;
      this.dom.btnLlmRetry.disabled = true;
    }

    canPatch() {
      const target = this.app.target;
      if (target.tracked && target.editable) return true;
      this.app.showMessage('Select an editable translation pack on the right first.', 'error');
      return false;
    }

    prepareBatch(retry = null) {
      if (!this.canPatch()) return;
      const d = this.dom;
      const app = this.app;
      const latestEn = app.sources.commits('en')[0];
      const { payload, counts } = Llm.buildBatch({
        schema: app.schema,
        schemaText: app.sources.englishSchema(app.enData),
        target: app.target,
        source: app.left,
        enCommit: latestEn ? latestEn.sha : null,
        options: retry || {
          missing: d.chkLlmMissing.checked,
          invalid: d.chkLlmInvalid.checked,
          stale: d.chkLlmStale.checked,
          unreviewed: d.chkLlmUnreviewed.checked,
          orphans: d.chkLlmOrphans.checked
        }
      });
      this.batch = payload;

      const box = d.llmBatch;
      box.textContent = '';
      if (!payload) {
        box.appendChild(el('p', 'tools-hint', 'Nothing to export for this selection.'));
        return;
      }
      const tally = Object.entries(counts).filter(([, n]) => n).map(([k, n]) => `${Llm.COUNT_LABELS[k]} ${n}`).join(', ');
      const text = Llm.promptText(payload);
      const row = el('div', 'batch-row');
      row.appendChild(el('span', 'batch-label', `${payload.meta.batch}: ${tally}`));
      const copy = el('button', 'btn btn-action', 'Copy Prompt');
      copy.type = 'button';
      copy.addEventListener('click', () => {
        navigator.clipboard.writeText(text)
          .then(() => {
            copy.textContent = '✓ Copied';
          })
          .catch(err => app.showMessage(`Clipboard copy failed: ${err.message}`, 'error'));
      });
      const download = el('button', 'btn', 'Download');
      download.type = 'button';
      download.addEventListener('click', () => Core.downloadText(Llm.fileName(payload), `${text}\n`));
      row.append(copy, download);
      box.appendChild(row);
    }

    /** A batch of the keys the pending (or last applied) reply got wrong, each with what to fix. */
    exportRetry() {
      let retry = this.lastRetry;
      if (this.pendingPatch) {
        try {
          retry = Llm.retryProblems(this.plan(), this.app.schema.flat);
        } catch {
          retry = null;
        }
      }
      if (retry && retry.size) this.prepareBatch({ retry });
    }

    async loadPatchFile(e) {
      const file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        const text = await file.text();
        this.dom.txtLlmPatch.value = text;
        this.previewPatch(text, file.name);
      } catch (err) {
        this.app.showMessage(`Could not read ${file.name}: ${err.message}`, 'error');
      }
    }

    previewPatch(raw, label) {
      if (!this.canPatch()) return;
      if (!raw.trim()) {
        this.app.showMessage('Paste a reply or load a file first.', 'error');
        return;
      }
      let parsed;
      try {
        parsed = Llm.parseReply(raw);
      } catch (err) {
        this.pendingPatch = null;
        this.renderPreview();
        this.app.showMessage(`Not valid JSON: ${err.message}`, 'error');
        return;
      }
      this.app.showMessage(null);
      this.pendingPatch = { data: parsed.data, truncated: parsed.truncated, label };
      // A reviewed diff carries _tracking: keep its flags unless the reviewer unticks this
      this.dom.chkPatchMergeFlags.checked = Core.isObject(parsed.data._tracking);
      this.renderPreview();
    }

    plan() {
      const app = this.app;
      return Llm.planPatch({
        patch: this.pendingPatch.data,
        schema: app.schema,
        target: app.target,
        locale: app.target.locale,
        useIncomingTracking: this.dom.chkPatchMergeFlags.checked,
        skipEnglish: this.dom.chkPatchSkipEnglish.checked
      });
    }

    renderPreview() {
      const d = this.dom;
      const box = d.patchPreview;
      box.textContent = '';
      d.btnLlmConfirm.disabled = true;
      d.btnLlmRetry.disabled = !(this.lastRetry && this.lastRetry.size);
      if (!this.pendingPatch) return;
      let plan;
      try {
        plan = this.plan();
      } catch (err) {
        this.pendingPatch = null;
        box.appendChild(el('p', 'patch-head', err.message));
        return;
      }

      const { meta } = plan;
      const locale = this.app.target.locale;
      const head = [meta.batch ? `${this.pendingPatch.label}: batch ${meta.batch}, ${plan.count} entries.` : `${this.pendingPatch.label}: ${plan.count} entries.`];
      if (this.pendingPatch.truncated) head.push('The reply was cut off: the entries before the cut are read, and a new batch picks up the rest.');
      if (plan.localeMismatch) head.push(`The reply is for '${plan.localeMismatch}'; the target is '${locale}'.`);
      const latestEn = this.app.sources.commits('en')[0];
      if (typeof meta.enCommit === 'string' && latestEn && !latestEn.sha.startsWith(meta.enCommit)) {
        head.push(`en.json changed since this batch was made (${meta.enCommit} → ${latestEn.sha.slice(0, 7)}): changed keys still show EN changed after applying.`);
      }
      if (plan.ignored) head.push(`${plan.ignored} entries came back untranslated and are ignored.`);
      const warned = plan.items.filter(i => i.warn).length;
      if (warned) head.push(`${warned} plural(s) lack forms ${locale} uses.`);
      box.appendChild(el('p', 'patch-head', head.join(' ')));

      for (const group of PREVIEW_GROUPS) {
        const items = group.pick(plan);
        if (!items.length) continue;
        const details = el('details', `patch-group patch-${group.id}`);
        details.open = group.open;
        details.appendChild(el('summary', '', `${group.heading} (${items.length})${group.note ? ` - ${group.note}` : ''}`));
        const list = el('ul', 'patch-list');
        for (const item of items) {
          const line = el('li');
          line.appendChild(el('code', '', group.id === 'rename' ? `${item.from} → ${item.to}` : item.key));
          const extra = item.warn && (group.id === 'add' || group.id === 'update') ? ` (${item.warn})` : '';
          line.appendChild(document.createTextNode(` ${previewLine(group.id, item)}${extra}`));
          list.appendChild(line);
        }
        details.appendChild(list);
        box.appendChild(details);
      }

      d.btnLlmConfirm.disabled = !(plan.renames.length || plan.deletes.length
        || plan.items.some(i => i.outcome === 'add' || i.outcome === 'update'));
      d.btnLlmRetry.disabled = !Llm.retryProblems(plan, this.app.schema.flat).size;
    }

    applyPatch() {
      if (!this.pendingPatch) return;
      const app = this.app;
      // Planned again against the pack as it is now: rows edited since the preview stay edited
      const plan = this.plan();
      if (plan.localeMismatch && !window.confirm(`This reply is for '${plan.localeMismatch}'; the target is '${app.target.locale}'. Apply anyway?`)) return;
      const label = `Import ${plan.meta.batch || this.pendingPatch.label}`;
      const set = app.target.applyPlan(plan, label);
      this.lastRetry = Llm.retryProblems(plan, app.schema.flat);
      this.pendingPatch = null;
      this.dom.txtLlmPatch.value = '';
      this.renderPreview();
      app.afterImport(set, label, this.lastRetry.size);
    }
  }

  ROOT.ComparatorTools = ComparatorTools;
})();