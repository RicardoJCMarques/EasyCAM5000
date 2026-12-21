/*!
 * @file        language/comparator/comparator-target.js
 * @description The editable target pack: values, review flags and English stamps, browser draft, change sets, export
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
  const MAX_SETS = 12;
  // Marks the change sets made since this page loaded (the This session filter)
  const SESSION = Date.now().toString(36);
  let setCounter = 0;

  const own = (obj, key) => (Object.hasOwn(obj, key) ? obj[key] : undefined);
  const sameState = (a, b) => Core.sameValue(a.v, b.v) && a.f === b.f && a.s === b.s;
  const stamp = () => new Date().toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

  /**
   * A key's state is { v, f, s }: value, review flag, English fingerprint; undefined is absent.
   * Every change goes through a change set, which records each key's state before and after it.
   */
  class ComparatorTarget {
    constructor() {
      this.schema = { flat: {}, segments: new Map() };
      this.fingerprints = new Map();
      this.reset();
    }

    reset() {
      this.data = {};
      this.locale = '';
      this.dir = 'ltr';
      this.editable = false;
      this.draftKey = null;
      this.flat = {};
      this.original = {};
      this.flags = new Map();
      this.originalFlags = new Map();
      this.src = new Map();
      this.originalSrc = new Map();
      this.segments = new Map();
      this.originalSegments = new Map();
      this.healed = new Set();
      // to -> from for moves made in this draft: Export My Changes writes them as _renames
      this.moves = new Map();
      this.modified = new Set();
      // key -> the value the draft was made over, where the loaded pack has changed it since
      this.conflicts = new Map();
      this.sets = [];
      this.editSetId = null;
      this.saveFailed = false;
    }

    setSchema(flat, segments) {
      this.schema = { flat, segments };
      this.fingerprints.clear();
    }

    get tracked() {
      return this.locale !== 'en';
    }

    /** Fingerprint of the current English, or undefined for a key en.json lacks. */
    enFingerprint(key) {
      if (!Object.hasOwn(this.schema.flat, key)) return undefined;
      if (!this.fingerprints.has(key)) this.fingerprints.set(key, Core.fingerprint(this.schema.flat[key]));
      return this.fingerprints.get(key);
    }

    /**
     * Loads a pack and lays its browser draft over it.
     * @returns {{dropped: number, conflicts: number}} draft entries the pack already holds (removed
     *   from the draft), and entries whose base value the loaded pack has changed since
     */
    load({ data, locale, tracking, editable, draftKey }) {
      this.reset();
      this.data = Core.isObject(data) ? data : {};
      this.locale = locale;
      this.dir = Core.isObject(this.data.meta) && this.data.meta.dir === 'rtl' ? 'rtl' : 'ltr';
      this.editable = editable;
      this.draftKey = editable ? draftKey : null;
      this.flat = Core.flatten(this.data, this.segments);
      this.original = structuredClone(this.flat);
      for (const [key, segments] of this.segments) this.originalSegments.set(key, [...segments]);
      this.flags = new Map(tracking.flags);
      this.originalFlags = new Map(tracking.flags);
      this.src = new Map(tracking.src);
      this.originalSrc = new Map(tracking.src);
      return this.applyDraft();
    }

    has(key) {
      return Object.hasOwn(this.flat, key) && !Rules.isBlank(this.flat[key]);
    }

    stateOf(key) {
      return { v: own(this.flat, key), f: this.flags.get(key), s: this.src.get(key) };
    }

    setState(key, state) {
      if (state.v === undefined) {
        delete this.flat[key];
        this.segments.delete(key);
      } else {
        this.flat[key] = Core.cloneValue(state.v);
        const segments = this.segments.get(key) || this.originalSegments.get(key) || this.schema.segments.get(key);
        if (segments) this.segments.set(key, [...segments]);
      }
      if (state.f === undefined) this.flags.delete(key);
      else this.flags.set(key, state.f);
      if (state.s === undefined) this.src.delete(key);
      else this.src.set(key, state.s);
    }

    recompute(key) {
      const changed = !Core.sameValue(own(this.flat, key), own(this.original, key))
        || this.flags.get(key) !== this.originalFlags.get(key)
        || this.src.get(key) !== this.originalSrc.get(key)
        || this.healed.has(key);
      if (changed) this.modified.add(key);
      else this.modified.delete(key);
    }

    /** The English changed after this value was made or reviewed. */
    isStale(key) {
      const recorded = this.src.get(key);
      const current = this.enFingerprint(key);
      return Boolean(recorded && current && recorded !== current);
    }

    status(key) {
      if (!this.tracked || !Object.hasOwn(this.flat, key)) return null;
      const flag = this.flags.get(key);
      let state = flag === 1 ? 'human' : flag === 0 ? 'llm' : 'untracked';
      if (state === 'human' && Rules.isBlank(this.flat[key])) state = 'untracked';
      return { state, stale: this.isStale(key) };
    }

    beginSet(kind, label) {
      const set = {
        id: `${kind}-${Date.now().toString(36)}${(setCounter++).toString(36)}`,
        kind,
        label,
        time: new Date().toISOString(),
        session: SESSION,
        before: {},
        after: {}
      };
      this.sets.push(set);
      while (this.sets.length > MAX_SETS) this.sets.shift();
      return set;
    }

    track(set, key, mutate) {
      const before = this.stateOf(key);
      mutate();
      if (!Object.hasOwn(set.before, key)) set.before[key] = before;
      set.after[key] = this.stateOf(key);
      this.recompute(key);
    }

    /** One set holds this page load's hand edits. */
    editSet() {
      let set = this.sets.find(s => s.id === this.editSetId);
      if (!set) {
        set = this.beginSet('edit', `Edits ${stamp()}`);
        this.editSetId = set.id;
      }
      return set;
    }

    sessionKeys() {
      return new Set(this.sets.filter(s => s.session === SESSION).flatMap(s => Object.keys(s.after)));
    }

    dropMoves(key) {
      for (const [to, from] of this.moves) {
        if (to === key || from === key) this.moves.delete(to);
      }
    }

    /** A reviewer's edit: a non-empty value becomes human-reviewed against the current English. */
    setValue(key, val) {
      if (!this.editable) return;
      const tracked = this.tracked && Object.hasOwn(this.schema.flat, key);
      const blank = Rules.isBlank(val);
      this.track(this.editSet(), key, () => this.setState(key, {
        v: val,
        f: tracked ? (blank ? 0 : 1) : this.flags.get(key),
        s: tracked && !blank ? this.enFingerprint(key) : this.src.get(key)
      }));
      this.conflicts.delete(key);
      this.save();
    }

    /** 1 approves the value against the current English; 0 keeps the English it was made against. */
    setFlag(key, flag) {
      if (!this.editable || !this.tracked || !this.has(key) || !Object.hasOwn(this.schema.flat, key)) return;
      this.track(this.editSet(), key, () => this.setState(key, {
        v: this.flat[key],
        f: flag === 1 ? 1 : 0,
        s: flag === 1 ? this.enFingerprint(key) : this.src.get(key)
      }));
      this.save();
    }

    /** Copy Left: a value from another version of this pack, with that version's flag and stamp. */
    copyValue(key, val, flag, recorded) {
      if (!this.editable) return;
      const tracked = this.tracked && Object.hasOwn(this.schema.flat, key);
      this.track(this.editSet(), key, () => this.setState(key, {
        v: val,
        f: tracked ? (!Rules.isBlank(val) && flag === 1 ? 1 : 0) : this.flags.get(key),
        s: tracked ? recorded : this.src.get(key)
      }));
      this.conflicts.delete(key);
      this.save();
    }

    removeKeys(keys) {
      if (!this.editable) return 0;
      const set = this.editSet();
      let count = 0;
      for (const key of keys) {
        if (!Object.hasOwn(this.flat, key)) continue;
        this.healed.delete(key);
        this.dropMoves(key);
        this.track(set, key, () => this.setState(key, {}));
        count++;
      }
      this.save();
      return count;
    }

    heal(key) {
      if (!this.editable || !this.schema.segments.has(key) || !Object.hasOwn(this.flat, key)) return;
      this.segments.set(key, [...this.schema.segments.get(key)]);
      this.healed.add(key);
      this.recompute(key);
      this.save();
    }

    /**
     * Moves an orphaned translation to the en.json key that replaced it. With the old English
     * known, the stamp records it: the same text keeps the flag, different text shows EN changed.
     */
    move(from, to, oldEn) {
      if (!this.editable || !Object.hasOwn(this.flat, from) || this.has(to)) return false;
      const set = this.editSet();
      const val = this.flat[from];
      const flag = this.flags.get(from);
      const exact = oldEn !== undefined && Core.sameValue(oldEn, this.schema.flat[to]);
      this.healed.delete(from);
      this.track(set, to, () => this.setState(to, {
        v: val,
        f: exact && Core.isFlag(flag) ? flag : 0,
        s: oldEn === undefined ? undefined : Core.fingerprint(oldEn)
      }));
      this.track(set, from, () => this.setState(from, {}));
      if (this.schema.segments.has(to)) this.segments.set(to, [...this.schema.segments.get(to)]);
      this.moves.set(to, from);
      this.save();
      return true;
    }

    /** Back to the loaded pack: value, flag, stamp and key structure. */
    revert(key) {
      this.setState(key, {
        v: own(this.original, key),
        f: this.originalFlags.get(key),
        s: this.originalSrc.get(key)
      });
      if (this.originalSegments.has(key)) this.segments.set(key, [...this.originalSegments.get(key)]);
      this.healed.delete(key);
      this.conflicts.delete(key);
      this.dropMoves(key);
      this.recompute(key);
      this.save();
    }

    keepConflict(key) {
      this.conflicts.delete(key);
      this.save();
    }

    /** Records the English a pack was translated against, for keys that carry no stamp yet. */
    stampFrom(sourceFlat, label) {
      if (!this.editable || !this.tracked) return 0;
      const set = this.beginSet('stamp', label);
      for (const key of Object.keys(this.flat)) {
        if (this.src.has(key) || !this.has(key) || !Object.hasOwn(this.schema.flat, key) || !Object.hasOwn(sourceFlat, key)) continue;
        this.track(set, key, () => this.src.set(key, Core.fingerprint(sourceFlat[key])));
      }
      const count = Object.keys(set.after).length;
      this.save();
      return count;
    }

    /**
     * Applies a plan from ComparatorLlm.planPatch as one change set. The caller plans against the
     * state as it is now, never a plan kept from an earlier preview.
     */
    applyPlan(plan, label) {
      if (!this.editable) return null;
      const set = this.beginSet('import', label);
      for (const r of plan.renames) {
        this.healed.delete(r.from);
        this.track(set, r.to, () => this.setState(r.to, { v: r.value, f: r.flag, s: r.src }));
        this.track(set, r.from, () => this.setState(r.from, {}));
        this.moves.set(r.to, r.from);
      }
      for (const item of plan.items) {
        if (item.outcome !== 'add' && item.outcome !== 'update') continue;
        this.track(set, item.key, () => this.setState(item.key, { v: item.value, f: item.flag, s: item.src }));
        this.conflicts.delete(item.key);
      }
      for (const del of plan.deletes) {
        this.healed.delete(del.key);
        this.dropMoves(del.key);
        this.track(set, del.key, () => this.setState(del.key, {}));
      }
      const changed = Object.keys(set.after).length > 0;
      this.save();
      return changed ? set : null;
    }

    /** Restores each key to its state before the set; a key changed again since keeps its value. */
    undoSet(id) {
      const set = this.sets.find(s => s.id === id);
      if (!set) return null;
      let restored = 0;
      let kept = 0;
      for (const [key, after] of Object.entries(set.after)) {
        if (!sameState(this.stateOf(key), after)) {
          kept++;
          continue;
        }
        this.setState(key, set.before[key] || {});
        this.dropMoves(key);
        this.recompute(key);
        restored++;
      }
      this.sets = this.sets.filter(s => s !== set);
      if (this.editSetId === id) this.editSetId = null;
      this.save();
      return { restored, kept };
    }

    applyDraft() {
      const result = { dropped: 0, conflicts: 0 };
      const raw = this.draftKey ? Core.storage.get(this.draftKey) : null;
      if (!raw) return result;
      let draft;
      try {
        draft = JSON.parse(raw);
      } catch {
        Core.storage.remove(this.draftKey);
        return result;
      }
      if (!Core.isObject(draft)) return result;

      // A draft written before change sets: values, flags and deleted keys, without base values
      const legacy = draft.v !== 2;
      const entries = {};
      if (legacy) {
        const values = Core.isObject(draft.values) ? draft.values : {};
        for (const [key, v] of Object.entries(values)) entries[key] = { v };
        for (const [key, f] of Object.entries(Core.isObject(draft.flags) ? draft.flags : {})) {
          entries[key] = { ...(entries[key] || {}), f };
        }
        for (const key of Array.isArray(draft.deleted) ? draft.deleted : []) entries[key] = { deleted: true };
      } else if (Core.isObject(draft.entries)) {
        Object.assign(entries, draft.entries);
      }

      for (const [key, entry] of Object.entries(entries)) {
        if (!Core.isObject(entry)) continue;
        const current = this.stateOf(key);
        let state;
        if (!legacy) {
          state = { v: entry.v, f: Core.isFlag(entry.f) ? entry.f : undefined, s: typeof entry.s === 'string' ? entry.s : undefined };
        } else if (entry.deleted) {
          state = {};
        } else {
          state = {
            v: Object.hasOwn(entry, 'v') ? entry.v : current.v,
            f: Core.isFlag(entry.f) ? entry.f : current.f,
            s: current.s
          };
        }
        if (sameState(state, current)) {
          result.dropped++;
          continue;
        }
        if (!legacy && !Core.sameValue(own(entry, 'b'), own(this.original, key))) {
          this.conflicts.set(key, own(entry, 'b'));
          result.conflicts++;
        }
        this.setState(key, state);
        this.recompute(key);
      }
      for (const key of Array.isArray(draft.healed) ? draft.healed : []) {
        if (!this.schema.segments.has(key) || !Object.hasOwn(this.flat, key)) continue;
        this.segments.set(key, [...this.schema.segments.get(key)]);
        this.healed.add(key);
        this.recompute(key);
      }
      for (const [to, from] of Object.entries(Core.isObject(draft.moves) ? draft.moves : {})) {
        if (Object.hasOwn(this.flat, to) && typeof from === 'string') this.moves.set(to, from);
      }
      if (!legacy && Array.isArray(draft.sets)) {
        this.sets = draft.sets.filter(s => Core.isObject(s) && Core.isObject(s.before) && Core.isObject(s.after) && typeof s.id === 'string');
      }
      if (result.dropped || legacy) this.save();
      return result;
    }

    /**
     * Writes the draft: each modified key's state and the loaded value it was made over (b), which
     * the next load compares to spot a pack that changed underneath. An unresolved conflict keeps
     * its old base until Keep Draft or a revert settles it.
     */
    save() {
      this.sets = this.sets.filter(s => Object.keys(s.after).length);
      if (!this.draftKey) return true;
      if (!this.modified.size) {
        this.sets = [];
        this.editSetId = null;
        Core.storage.remove(this.draftKey);
        this.saveFailed = false;
        return true;
      }
      const entries = {};
      for (const key of this.modified) {
        const state = this.stateOf(key);
        const entry = {};
        if (state.v !== undefined) entry.v = state.v;
        if (state.f !== undefined) entry.f = state.f;
        if (state.s !== undefined) entry.s = state.s;
        const base = this.conflicts.has(key) ? this.conflicts.get(key) : own(this.original, key);
        if (base !== undefined) entry.b = base;
        entries[key] = entry;
      }
      const draft = {
        v: 2,
        entries,
        healed: [...this.healed],
        moves: Object.fromEntries(this.moves),
        sets: this.sets
      };
      this.saveFailed = !Core.storage.set(this.draftKey, JSON.stringify(draft));
      return !this.saveFailed;
    }

    discardDraft() {
      if (this.draftKey) Core.storage.remove(this.draftKey);
    }

    /**
     * The pack as a file, keys in en.json order then the pack's extra keys. diffOnly keeps the
     * modified keys and adds _renames and _delete for the moves and removals in this draft.
     */
    buildPack({ diffOnly = false } = {}) {
      const order = [
        ...Object.keys(this.schema.flat),
        ...Object.keys(this.flat).filter(k => !Object.hasOwn(this.schema.flat, k))
      ];
      const flat = {};
      const flags = new Map();
      const src = new Map();
      for (const key of order) {
        if (!this.has(key) || (diffOnly && !this.modified.has(key))) continue;
        flat[key] = Core.cloneValue(this.flat[key]);
        if (!this.tracked) continue;
        if (this.flags.has(key)) flags.set(key, this.flags.get(key));
        if (this.src.has(key)) src.set(key, this.src.get(key));
      }
      const maps = [this.schema.segments, this.segments];
      const out = {};
      if (!diffOnly && this.data._projectInfo) out._projectInfo = this.data._projectInfo;
      out.meta = diffOnly
        ? { locale: this.locale }
        : { ...(Core.isObject(this.data.meta) ? this.data.meta : {}), locale: this.locale, dir: this.dir };
      Object.assign(out, Core.unflatten(flat, maps));
      if (diffOnly) {
        const renames = {};
        for (const [to, from] of this.moves) {
          if (Object.hasOwn(this.flat, to)) renames[from] = to;
        }
        const deleted = [...this.modified].filter(
          k => !Object.hasOwn(this.flat, k) && Object.hasOwn(this.original, k) && !Object.hasOwn(renames, k)
        );
        if (Object.keys(renames).length) out._renames = renames;
        if (deleted.length) out._delete = deleted;
      }
      if (this.tracked && (flags.size || src.size)) out._tracking = Core.buildTrackingObject(flags, src, order, maps);
      return out;
    }
  }

  ComparatorTarget.SESSION = SESSION;
  ROOT.ComparatorTarget = ComparatorTarget;
})();