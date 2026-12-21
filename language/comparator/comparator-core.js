/*!
 * @file        language/comparator/comparator-core.js
 * @description Comparator data helpers: flat keys, value equality, English fingerprints, tracking trees, rename matching, storage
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

  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const isFlag = value => value === 1 || value === 0;
  const isHash = value => typeof value === 'string' && /^[0-9a-f]{8}$/.test(value);

  function canonicalSerialize(val) {
    if (typeof val === 'string') return `s:${val}`;
    if (Rules.isPlural(val)) {
      const ordered = {};
      for (const form of Rules.PLURAL_FORMS) {
        if (Object.hasOwn(val, form)) ordered[form] = val[form];
      }
      return `p:${JSON.stringify(ordered)}`;
    }
    return `j:${JSON.stringify(val)}`;
  }

  /** Equal pack values; undefined (an absent key) equals only undefined. */
  function sameValue(a, b) {
    if (a === undefined || b === undefined) return a === b;
    return canonicalSerialize(a) === canonicalSerialize(b);
  }

  /**
   * FNV-1a hash of an English value, 8 hex digits: the English a translation was made or
   * reviewed against, stored per key in _tracking.src.
   */
  function fingerprint(val) {
    const text = canonicalSerialize(val);
    let hash = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }

  const cloneValue = val => (Rules.isPlural(val) ? { ...val } : val);

  /**
   * Leaf values by dotted key. segmentsOut records each key's real segments, so a stored value
   * with dots (params.rolandZMode.options.2.5d) keeps its structure on unflatten. Top-level meta
   * and _ keys and the English-only G-code comments are left out.
   */
  function flatten(obj, segmentsOut = null, prefix = []) {
    const res = {};
    if (!isObject(obj)) return res;
    for (const [k, v] of Object.entries(obj)) {
      if (!prefix.length && (k.startsWith('_') || k === 'meta')) continue;
      const segments = [...prefix, k];
      const key = segments.join('.');
      if (Rules.isEnglishOnly(key)) continue;
      if (isObject(v) && !Rules.isPlural(v)) {
        Object.assign(res, flatten(v, segmentsOut, segments));
        continue;
      }
      res[key] = Rules.isPlural(v) ? { ...v } : v === null ? '' : String(v);
      if (segmentsOut) segmentsOut.set(key, segments);
    }
    return res;
  }

  /** Nested pack from flat keys; the first segment map that knows a key gives its segments. */
  function unflatten(flatObj, segmentMaps = []) {
    const root = {};
    for (const [key, val] of Object.entries(flatObj)) {
      let parts = null;
      for (const map of segmentMaps) {
        if (map && map.has(key)) {
          parts = map.get(key);
          break;
        }
      }
      if (!parts) parts = key.split('.');
      let curr = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const p = parts[i];
        if (!isObject(curr[p])) curr[p] = {};
        curr = curr[p];
      }
      curr[parts[parts.length - 1]] = cloneValue(val);
    }
    return root;
  }

  function flattenLeaves(node, accept, prefix = [], out = new Map()) {
    if (!isObject(node)) return out;
    for (const [k, v] of Object.entries(node)) {
      const segments = [...prefix, k];
      if (accept(v)) out.set(segments.join('.'), v);
      else if (isObject(v)) flattenLeaves(v, accept, segments, out);
    }
    return out;
  }

  /**
   * _tracking as maps by flat key: tree holds review flags (1 human, 0 LLM or unreviewed),
   * src the fingerprint of the English each value was made or reviewed against.
   */
  function readTracking(raw) {
    return {
      flags: flattenLeaves(raw?.tree, isFlag),
      src: flattenLeaves(raw?.src, isHash)
    };
  }

  function buildTrackingObject(flags, src, orderedKeys, segmentMaps = []) {
    const ordered = map => {
      const flat = {};
      for (const key of orderedKeys) {
        if (map.has(key)) flat[key] = map.get(key);
      }
      for (const [key, val] of map) {
        if (!Object.hasOwn(flat, key)) flat[key] = val;
      }
      return flat;
    };
    const out = { tree: unflatten(ordered(flags), segmentMaps) };
    if (src.size) out.src = unflatten(ordered(src), segmentMaps);
    return out;
  }

  function toPlainText(val) {
    if (val === undefined || val === null) return '';
    if (typeof val === 'string') return val;
    if (Rules.isPlural(val)) return Object.values(val).join(' ');
    return String(val);
  }

  function normalizeForSimilarity(str) {
    return str.toLowerCase().replace(/[^\p{L}\p{N}{}<>]+/gu, ' ').trim();
  }

  function diceScore(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    const bigrams = str => {
      const map = new Map();
      for (let i = 0; i < str.length - 1; i++) {
        const bg = str.slice(i, i + 2);
        map.set(bg, (map.get(bg) || 0) + 1);
      }
      return map;
    };
    const bgA = bigrams(a);
    const bgB = bigrams(b);
    let inter = 0;
    let total = 0;
    for (const [k, cnt] of bgA) {
      total += cnt;
      if (bgB.has(k)) inter += Math.min(cnt, bgB.get(k));
    }
    for (const cnt of bgB.values()) total += cnt;
    return total > 0 ? (2 * inter) / total : 0;
  }

  function textSimilarity(textA, textB) {
    const a = normalizeForSimilarity(textA);
    const b = normalizeForSimilarity(textB);
    if (!a || !b) return 0;
    if (a === b) return 1;
    const tokensA = new Set(a.split(/\s+/));
    const tokensB = new Set(b.split(/\s+/));
    let tokenInter = 0;
    for (const t of tokensA) {
      if (tokensB.has(t)) tokenInter++;
    }
    const tokenUnion = tokensA.size + tokensB.size - tokenInter;
    const combined = 0.5 * (tokenUnion > 0 ? tokenInter / tokenUnion : 0) + 0.5 * diceScore(a, b);
    // Short strings match too easily by bigrams: only near-identical ones count
    if (a.length < 12 || b.length < 12) return combined >= 0.85 ? combined : 0;
    return combined;
  }

  function keyPathSimilarity(keyA, keyB) {
    const segA = keyA.split('.');
    const segB = keyB.split('.');
    const leafA = segA[segA.length - 1].toLowerCase();
    const leafB = segB[segB.length - 1].toLowerCase();
    let leafScore;
    if (leafA === leafB) leafScore = 0.5;
    else if (leafA.startsWith(leafB) || leafB.startsWith(leafA)) leafScore = 0.4;
    else leafScore = 0.35 * diceScore(leafA, leafB);
    const setA = new Set(segA);
    const setB = new Set(segB);
    let inter = 0;
    for (const s of setA) {
      if (setB.has(s)) inter++;
    }
    const union = setA.size + setB.size - inter;
    return leafScore + 0.5 * (union > 0 ? inter / union : 0);
  }

  /**
   * Orphaned translations (keys en.json no longer has) paired with en.json keys the pack lacks.
   * oldEnFlat is an older English pack when the Source column shows one: an orphan whose old
   * English equals a missing key's English is an exact match. Without it, key paths decide.
   */
  function findRenameCandidates({ oldEnFlat, currentEnFlat, targetFlat, flags, threshold = 0.55 }) {
    const missingKeys = Object.keys(currentEnFlat).filter(
      k => !Object.hasOwn(targetFlat, k) || Rules.isBlank(targetFlat[k])
    );
    const orphanKeys = Object.keys(targetFlat).filter(
      k => !Object.hasOwn(currentEnFlat, k) && !Rules.isBlank(targetFlat[k])
    );
    const byScore = (a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score || b.pathScore - a.pathScore;
    const candidatesByOrphan = new Map();
    const globalPairs = [];

    for (const oKey of orphanKeys) {
      const oldEn = oldEnFlat && Object.hasOwn(oldEnFlat, oKey) ? oldEnFlat[oKey] : undefined;
      const oldPlain = oldEn !== undefined ? toPlainText(oldEn) : '';
      const options = [];
      for (const mKey of missingKeys) {
        const curEn = currentEnFlat[mKey];
        const pathScore = keyPathSimilarity(oKey, mKey);
        const exact = oldEn !== undefined && sameValue(oldEn, curEn);
        const score = exact ? 1 : oldEn !== undefined ? textSimilarity(oldPlain, toPlainText(curEn)) : 0;
        if (!exact && score < threshold && pathScore < 0.72) continue;
        const opt = {
          from: oKey,
          to: mKey,
          exact,
          score: Number((exact ? 1 : Math.max(score, pathScore * 0.85)).toFixed(2)),
          pathScore: Number(pathScore.toFixed(2)),
          byPathOnly: oldEn === undefined || score < threshold
        };
        options.push(opt);
        globalPairs.push(opt);
      }
      if (options.length) candidatesByOrphan.set(oKey, options.sort(byScore).slice(0, 6));
    }

    // One target per orphan: the best pairs claim their keys first
    globalPairs.sort(byScore);
    const assignedFrom = new Set();
    const assignedTo = new Set();
    const bestForOrphan = new Map();
    for (const pair of globalPairs) {
      if (assignedFrom.has(pair.from) || assignedTo.has(pair.to)) continue;
      assignedFrom.add(pair.from);
      assignedTo.add(pair.to);
      bestForOrphan.set(pair.from, pair);
    }

    const candidatesByKey = new Map();
    for (const oKey of orphanKeys) {
      const options = candidatesByOrphan.get(oKey);
      if (!options) continue;
      const best = bestForOrphan.get(oKey) || options[0];
      candidatesByKey.set(oKey, {
        from: oKey,
        suggestedTo: best.to,
        exact: best.exact,
        score: best.score,
        byPathOnly: best.byPathOnly,
        oldEn: oldEnFlat && Object.hasOwn(oldEnFlat, oKey) ? oldEnFlat[oKey] : undefined,
        translation: targetFlat[oKey],
        flag: flags.get(oKey),
        options
      });
    }
    return { candidatesByKey, missingKeys };
  }

  function countSplitKeys(canonicalSegments, targetSegments) {
    let count = 0;
    for (const [key, enSegs] of canonicalSegments) {
      const tSegs = targetSegments.get(key);
      if (tSegs && enSegs.join('\0') !== tSegs.join('\0')) count++;
    }
    return count;
  }

  /**
   * JSON from a file or an LLM reply: the whole text, else the first fenced block, else the
   * span from the first { to the last }, so a sentence around the JSON does not fail it.
   */
  function parseJsonText(rawText) {
    const text = String(rawText).replace(/^\uFEFF/, '').trim();
    try {
      return JSON.parse(text);
    } catch (err) {
      const fence = text.match(/```[a-z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/i);
      if (fence) {
        try {
          return JSON.parse(fence[1].trim());
        } catch {
          // Falls through to the outer braces
        }
      }
      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
      throw err;
    }
  }

  /**
   * localStorage with an in-memory fallback. set() returns false when the browser refuses the
   * write (storage full or blocked): the value then lasts until the page closes.
   */
  const storage = (() => {
    const mem = new Map();
    return {
      get(key) {
        if (mem.has(key)) return mem.get(key);
        try {
          return window.localStorage.getItem(key);
        } catch {
          return null;
        }
      },
      set(key, val) {
        try {
          window.localStorage.setItem(key, val);
          mem.delete(key);
          return true;
        } catch {
          mem.set(key, String(val));
          return false;
        }
      },
      remove(key) {
        mem.delete(key);
        try {
          window.localStorage.removeItem(key);
        } catch {
          // Storage blocked: the memory copy is gone already
        }
      },
      keys(prefix) {
        const out = new Set([...mem.keys()].filter(k => k.startsWith(prefix)));
        try {
          for (let i = 0; i < window.localStorage.length; i++) {
            const k = window.localStorage.key(i);
            if (k && k.startsWith(prefix)) out.add(k);
          }
        } catch {
          // Storage blocked: memory keys only
        }
        return [...out];
      }
    };
  })();

  function downloadText(filename, text) {
    const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  const downloadJson = (filename, obj) => downloadText(filename, JSON.stringify(obj, null, 2) + '\n');

  ROOT.ComparatorCore = {
    isObject,
    isFlag,
    canonicalSerialize,
    sameValue,
    fingerprint,
    cloneValue,
    flatten,
    unflatten,
    readTracking,
    buildTrackingObject,
    toPlainText,
    findRenameCandidates,
    countSplitKeys,
    parseJsonText,
    storage,
    downloadText,
    downloadJson
  };
})();