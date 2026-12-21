/*!
 * @file        language/comparator/comparator-llm.js
 * @description LLM batches from the target pack, and replies or reviewed diffs planned back against it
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

  const CONTEXT = 'EasyCAM5000 is a browser CAM suite: EasyTrace5000 makes PCB milling and laser files, EasyShape5000 makes 2.5D and 3D CNC router toolpaths, and EasyView5000 plays back G-code. Its users are makers and machinists. Use the terms that CNC and CAM software in this language use.';

  const KEY_HINTS = {
    '...Tip': 'tooltip',
    '...Aria': 'screen-reader label',
    'params.<name>.label': 'settings field caption',
    'params.<name>.help': 'help text for that field',
    'params.<name>.placeholder': 'hint shown in the empty field',
    'params.<name>.options.<value>': 'one choice in a dropdown',
    'messages.*': 'status bar or log line',
    'dialogs.*': 'prompt or confirmation dialog',
    'history.*': 'name of an undo step, shown after "Undo:" and "Redo:"',
    'progress.*': 'progress overlay label; the app adds the ellipsis',
    'ops.<type>.short': 'short operation name for lists and toggles',
    'apps.<app>.*': 'text one app words differently from the shared key'
  };

  // en.json _schema notes the batch carries. plurals and naming are left out: the rules and key
  // hints state them for this format, and the plurals note allows a string to become a plural
  const SCHEMA_TOPICS = ['interpolation', 'tags', 'html'];

  // Short labels whose existing translations fix the terminology, grouped by what they name so a
  // term with two meanings (the Drill operation, the drill tool) keeps both
  const GLOSSARY_GROUPS = [
    ['operation names', /^ops\.[^.]+\.(?:label|short)$/],
    ['categories', /^categories\.[^.]+$/],
    ['stages and results', /^(?:stages|artifacts)\.[^.]+\.(?:label|label3d)$/],
    ['setting names', /^params\.[^.]+\.label$/],
    ['dropdown choices', /^params\.[^.]+\.options\.[^.]+$/],
    ['tool types', /^tools\.types\.[^.]+$/]
  ];
  const GLOSSARY_MAX = 200;

  // The fields of a batch entry: an entry sent back with only these is untranslated
  const ENTRY_FIELDS = new Set(['en', 'keep', 'prevEn', 'prevTranslation', 'problem']);
  // What the reply example shows in place of a translation, and the reply form's own placeholder
  const PLACEHOLDERS = new Set(['…', '...', '<translation>']);

  const COUNT_LABELS = {
    missing: 'Missing',
    invalid: 'Invalid',
    stale: 'EN changed',
    unreviewed: 'Unreviewed',
    retry: 'Retry',
    orphans: 'Orphans'
  };

  function languageName(locale) {
    try {
      return new Intl.DisplayNames(['en'], { type: 'language' }).of(locale) || locale;
    } catch {
      return locale;
    }
  }

  // Words of two or more letters, once tokens and tags are gone ("{value}%" and "G54" have none)
  const wordCount = text => (text.replace(/\{[^{}]*\}|<[^>]*>/g, '').match(/\p{L}{2,}/gu) || []).length;

  function mentions(haystack, term) {
    const escaped = term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, 'u').test(haystack);
  }

  /** The tokens and tags a translation must keep, as the import checks them. {app} is free. */
  function keepList(en) {
    const forms = typeof en === 'string' ? [en] : Object.values(en);
    const tokens = new Set();
    const tags = new Set();
    for (const form of forms) {
      const shape = Rules.shape(form);
      for (const token of shape.tokens) {
        if (token !== '{app}') tokens.add(token);
      }
      for (const slot of shape.slots) tags.add(slot.endsWith('/') ? `<${slot}>` : `<${slot}>...</${slot}>`);
    }
    return [...tokens, ...tags];
  }

  /** compareText's problem codes as one sentence, for the import report and a retry batch. */
  function describeProblems(problems) {
    return problems.map(p => {
      switch (p.code) {
        case 'tokens': return `keep exactly these placeholders and add none: ${p.expected.join(' ') || '(none)'}`;
        case 'slots': return `keep these tags: ${p.expected.map(s => (s.endsWith('/') ? `<${s}>` : `<${s}>...</${s}>`)).join(' ') || '(none)'}`;
        case 'empty': return 'empty';
        case 'plural': return 'not a plural object: zero, one, two, few, many or other, each a string, other required';
        case 'pluralNoCount': return 'must be a plain string: the English is not given a count';
        case 'notText': return 'not text';
        default: return p.code;
      }
    }).join('; ');
  }

  /**
   * A reply identical to the English: 'skip' for three or more words (a sentence left
   * untranslated), 'same' for one or two (often right as is: Pause, Material), '' otherwise.
   */
  function englishCopy(en, val) {
    const enForms = typeof en === 'string' ? { other: en } : en;
    const valForms = typeof val === 'string' ? { other: val } : val;
    const pairs = Object.entries(valForms).map(([form, text]) => [text, enForms[form] ?? enForms.other]);
    if (!pairs.every(([text, ref]) => text === ref)) return '';
    const words = Math.max(...pairs.map(([text]) => wordCount(text)));
    if (!words) return '';
    return words >= 3 ? 'skip' : 'same';
  }

  /**
   * Existing translations of short labels whose English occurs in the batch, by group.
   * Human-reviewed ones win; stale or rule-breaking ones are left out.
   */
  function buildGlossary(schemaFlat, target, entryTexts) {
    const haystack = entryTexts.join('\n').toLowerCase();
    const keys = Object.keys(schemaFlat);
    const glossary = {};
    let size = 0;
    for (const [group, pattern] of GLOSSARY_GROUPS) {
      const terms = {};
      const groupKeys = keys.filter(key => pattern.test(key));
      for (const humanPass of [true, false]) {
        for (const key of groupKeys) {
          if (size >= GLOSSARY_MAX) break;
          const en = schemaFlat[key];
          const val = target.flat[key];
          if (typeof en !== 'string' || typeof val !== 'string' || !val.trim() || en.length > 40 || !wordCount(en)) continue;
          if (Object.hasOwn(terms, en) || (target.flags.get(key) === 1) !== humanPass) continue;
          if (target.isStale(key) || Rules.compareText(en, val).length || !mentions(haystack, en)) continue;
          terms[en] = val;
          size++;
        }
      }
      if (Object.keys(terms).length) glossary[group] = terms;
    }
    return glossary;
  }

  function buildRules(language, forms, withOrphans) {
    const rules = [
      'Translate only each entry\'s "en" text. Copy keys exactly as given, dots included.',
      'Every item in an entry\'s "keep" list appears in its translation exactly as written: {name} and {name:unit} placeholders in any order, {{name}} literals, <name>...</name> tags with the words between them translated, and <name/> markers moved where the grammar needs them. Add no placeholder or tag the English lacks.',
      '{app} is the app\'s name and may be added or left out.',
      `Where "en" is an object of plural forms, reply with an object of the forms ${language} uses: ${forms.join(', ')} ("other" is required); a form may leave {count} out. Where "en" is a string, reply with a string.`,
      'prevTranslation with prevEn: the English changed from prevEn to en; update prevTranslation to match it and keep the rest of its wording.',
      'prevTranslation alone: an existing translation to check; return it unchanged if it is right, corrected if not.',
      'problem: a previous translation failed this check; the new one must pass it.',
      'The glossary lists translations this pack already uses, grouped by what they name. Use one wherever its English term has that meaning.',
      `Return text unchanged where ${language} writes it the same way: G-code words (G0, M6, T1), axis letters, units, file extensions, product names. Translate every other English word. Leave a key out rather than reply with untranslated English or an empty string.`
    ];
    if (withOrphans) {
      rules.push('orphans are translations whose key no longer exists. Where one fits an entry (same meaning as its "en"), add "_renames": { "<orphan key>": "<entry key>" } to the reply and leave that entry out of "entries". List orphans that fit nothing in "_delete": [ ... ].');
    }
    return rules;
  }

  /** Target keys the batch should carry, in en.json order, each with the reason it was picked. */
  function collectEntries(schemaFlat, target, source, options) {
    const list = [];
    const counts = { missing: 0, invalid: 0, stale: 0, unreviewed: 0, retry: 0 };
    const oldEnglish = source && source.isEnglish ? source.flat : null;
    for (const [key, en] of Object.entries(schemaFlat)) {
      const current = target.has(key) ? target.flat[key] : undefined;
      let reason = null;
      let problem = null;
      if (options.retry) {
        if (!options.retry.has(key)) continue;
        reason = 'retry';
        problem = options.retry.get(key);
      } else if (current === undefined) {
        if (options.missing) reason = 'missing';
      } else {
        const problems = Rules.compareText(en, current);
        if (problems.length) {
          if (options.invalid) {
            reason = 'invalid';
            problem = describeProblems(problems);
          }
        } else if (target.isStale(key)) {
          if (options.stale) reason = 'stale';
        } else if (options.unreviewed && target.flags.get(key) !== 1) {
          reason = 'unreviewed';
        }
      }
      if (!reason) continue;
      const entry = { en };
      const keep = keepList(en);
      if (keep.length) entry.keep = keep;
      if (reason === 'stale' && oldEnglish && Object.hasOwn(oldEnglish, key) && !Core.sameValue(oldEnglish[key], en)) {
        entry.prevEn = oldEnglish[key];
      }
      if (current !== undefined) entry.prevTranslation = current;
      if (problem) entry.problem = problem;
      counts[reason]++;
      list.push([key, entry]);
    }
    return { list, counts };
  }

  /**
   * One self-contained LLM batch for the target pack: task, reply form with an example, rules,
   * en.json's translator notes, a glossary of terms the entries use, and the entries.
   * @param {Object} args
   * @param {{flat: Object}} args.schema - current en.json
   * @param {Object|null} args.schemaText - en.json _schema
   * @param {Object} args.target - ComparatorTarget
   * @param {{flat: Object, isEnglish: boolean}} args.source - the Source column: when it is an older
   *   en.json, EN changed entries carry its text as prevEn
   * @param {string|null} args.enCommit - the en.json commit the page reads
   * @param {Object} args.options - missing, invalid, stale, unreviewed, orphans; or retry, a Map
   *   key -> problem from an import
   * @returns {{payload: Object|null, counts: Object}}
   */
  function buildBatch({ schema, schemaText, target, source, enCommit, options }) {
    const locale = target.locale;
    const { list, counts } = collectEntries(schema.flat, target, source, options);
    let orphans = null;
    if (options.orphans && !options.retry) {
      orphans = {};
      for (const [key, val] of Object.entries(target.flat)) {
        if (Object.hasOwn(schema.flat, key) || Rules.isBlank(val)) continue;
        orphans[key] = { translation: val };
        if (source && source.isEnglish && Object.hasOwn(source.flat, key)) orphans[key].oldEn = source.flat[key];
      }
      counts.orphans = Object.keys(orphans).length;
      if (!counts.orphans) orphans = null;
    }
    if (!list.length && !orphans) return { payload: null, counts };

    const forms = Rules.requiredForms(locale);
    const language = languageName(locale);
    const replyMeta = {
      locale,
      batch: `${locale}-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`,
      enCommit: enCommit ? enCommit.slice(0, 7) : null
    };
    const example = {};
    const firstString = list.find(([, e]) => typeof e.en === 'string');
    const firstPlural = list.find(([, e]) => typeof e.en !== 'string');
    if (firstString) example[firstString[0]] = '…';
    if (firstPlural) example[firstPlural[0]] = Object.fromEntries(forms.map(f => [f, '…']));
    const notes = {};
    for (const topic of SCHEMA_TOPICS) {
      if (schemaText && typeof schemaText[topic] === 'string') notes[topic] = schemaText[topic];
    }
    const glossary = buildGlossary(schema.flat, target, list.map(([, e]) => Core.toPlainText(e.en)));

    const payload = {
      task: `Translate the "en" text of every entry in "entries" into ${language} (${locale}) for the EasyCAM5000 user interface. Reply with one JSON object and nothing else, in the form "reply" shows.`,
      reply: {
        example: { meta: replyMeta, entries: example },
        note: 'Copy "meta" exactly as shown. Give every entry you translated, with your translation in place of each "…". Leave out a key you cannot translate.'
      },
      context: CONTEXT,
      rules: buildRules(language, forms, Boolean(orphans)),
      keyHints: KEY_HINTS
    };
    if (Object.keys(notes).length) payload.schema = notes;
    if (Object.keys(glossary).length) payload.glossary = glossary;
    payload.meta = { ...replyMeta, requiredPluralForms: forms, count: list.length };
    payload.entries = Object.fromEntries(list);
    if (orphans) payload.orphans = orphans;
    payload.reminder = 'Reply with the JSON object only, in the form "reply" shows. Every "keep" item appears unchanged in its translation.';
    return { payload, counts };
  }

  /**
   * The batch as prompt text and file: valid JSON with one entry per line, which reads easily and
   * costs far fewer tokens than full indentation. Models tend to answer in the same layout.
   */
  function promptText(payload) {
    const fields = Object.entries(payload);
    const lines = ['{'];
    fields.forEach(([field, value], index) => {
      const comma = index < fields.length - 1 ? ',' : '';
      if ((field === 'entries' || field === 'orphans') && Core.isObject(value)) {
        const rows = Object.entries(value).map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
        lines.push(`  ${JSON.stringify(field)}: {`);
        if (rows.length) lines.push(rows.join(',\n'));
        lines.push(`  }${comma}`);
      } else {
        lines.push(`  ${JSON.stringify(field)}: ${JSON.stringify(value, null, 2).replace(/\n/g, '\n  ')}${comma}`);
      }
    });
    lines.push('}');
    return lines.join('\n');
  }

  function fileName(payload) {
    return `${payload.meta.locale}.llm-todo.json`;
  }

  /**
   * A reply cut off before its end (a model's output limit): the text up to the last value that
   * closed at the top two levels, with its brackets closed. null when nothing is complete.
   */
  function salvage(text) {
    const start = text.indexOf('{');
    if (start < 0) return null;
    const closers = [];
    let inString = false;
    let escaped = false;
    let cut = -1;
    let cutClosers = null;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === '{' || ch === '[') {
        closers.push(ch === '{' ? '}' : ']');
      } else if (ch === '}' || ch === ']') {
        closers.pop();
        // The whole object closed: the reply was not cut off, it is invalid for another reason
        if (!closers.length) return null;
        if (closers.length <= 2) {
          cut = i + 1;
          cutClosers = closers.slice();
        }
      } else if (ch === ',' && closers.length <= 2) {
        cut = i;
        cutClosers = closers.slice();
      }
    }
    return cut < 0 ? null : text.slice(start, cut) + cutClosers.reverse().join('');
  }

  /** A reply's JSON; truncated is true when it was cut off and only its complete entries are read. */
  function parseReply(raw) {
    try {
      return { data: Core.parseJsonText(raw), truncated: false };
    } catch (err) {
      const salvaged = salvage(String(raw));
      if (!salvaged) throw err;
      try {
        return { data: JSON.parse(salvaged), truncated: true };
      } catch {
        throw err;
      }
    }
  }

  // A reply entry as its translation, or undefined for a batch entry sent back untranslated
  function unwrap(raw, locale) {
    if (!Core.isObject(raw) || Rules.isPlural(raw)) return raw;
    if (Object.hasOwn(raw, 'translation')) return raw.translation;
    if (locale && Object.hasOwn(raw, locale)) return raw[locale];
    if (Object.keys(raw).every(k => ENTRY_FIELDS.has(k))) return undefined;
    return raw;
  }

  /**
   * Accepts an LLM reply ({ meta, entries }), a flat { "<key>": value } object, or a nested pack
   * or diff, each with optional _renames, _delete and _tracking.
   */
  function parsePatch(patch, schemaFlat, locale) {
    if (!Core.isObject(patch)) throw new Error('The reply must be one JSON object.');
    const parsed = {
      meta: Core.isObject(patch.meta) ? patch.meta : {},
      tracking: Core.isObject(patch._tracking) ? Core.readTracking(patch._tracking) : null,
      renames: Core.isObject(patch._renames) ? patch._renames : {},
      deletes: Array.isArray(patch._delete) ? patch._delete.filter(k => typeof k === 'string') : [],
      entries: {},
      ignored: 0
    };
    if (Core.isObject(patch.entries)) {
      for (const [key, raw] of Object.entries(patch.entries)) {
        const value = unwrap(raw, locale);
        if (value === undefined) parsed.ignored++;
        else parsed.entries[key] = value;
      }
      return parsed;
    }
    const keys = Object.keys(patch).filter(k => !k.startsWith('_') && k !== 'meta');
    parsed.entries = keys.some(k => Object.hasOwn(schemaFlat, k))
      ? Object.fromEntries(keys.map(k => [k, patch[k]]))
      : Core.flatten(patch);
    return parsed;
  }

  /** Marks applied values whose English is translated differently elsewhere in the reply or the pack. */
  function markInconsistent(items, schemaFlat, target) {
    const applied = items.filter(i => i.outcome === 'add' || i.outcome === 'update');
    if (!applied.length) return;
    const replaced = new Set(applied.map(i => i.key));
    const groups = new Map();
    const note = (key, value) => {
      const en = schemaFlat[key];
      if (!wordCount(Core.toPlainText(en))) return;
      const id = Core.canonicalSerialize(en);
      if (!groups.has(id)) groups.set(id, new Map());
      const variants = groups.get(id);
      const variant = Core.canonicalSerialize(value);
      if (!variants.has(variant)) variants.set(variant, { value, keys: [] });
      variants.get(variant).keys.push(key);
    };
    for (const key of Object.keys(schemaFlat)) {
      if (!replaced.has(key) && target.has(key)) note(key, target.flat[key]);
    }
    for (const item of applied) note(item.key, item.value);
    for (const item of applied) {
      const variants = groups.get(Core.canonicalSerialize(schemaFlat[item.key]));
      if (!variants || variants.size < 2) continue;
      const mine = Core.canonicalSerialize(item.value);
      item.inconsistent = [...variants]
        .filter(([variant]) => variant !== mine)
        .map(([, v]) => ({ value: v.value, keys: v.keys }));
    }
  }

  /**
   * What a reply or diff would do to the target, key by key, without changing it. Outcomes:
   * add, update (applied); unchanged, protected (a human-reviewed value), conflict (two
   * human-reviewed values differ), english (a sentence left in English, with skipEnglish),
   * rejected. Applied items may carry same (identical to a short English text), inconsistent
   * (the same English is translated differently elsewhere) and warn (missing plural forms).
   * A key whose English changed since it was reviewed is not protected.
   */
  function planPatch({ patch, schema, target, locale, useIncomingTracking, skipEnglish }) {
    const parsed = parsePatch(patch, schema.flat, locale);
    const forms = Rules.requiredForms(locale);
    const incoming = useIncomingTracking && parsed.tracking ? parsed.tracking : { flags: new Map(), src: new Map() };
    const reviewed = Boolean(parsed.tracking);
    const items = [];
    const renames = [];
    const deletes = [];
    const renamed = new Set();

    for (const [from, to] of Object.entries(parsed.renames)) {
      let reason = null;
      if (typeof to !== 'string' || !Object.hasOwn(schema.flat, to)) reason = 'the new key is not in en.json';
      else if (!Object.hasOwn(target.flat, from)) reason = 'the old key is not in the pack';
      else if (Object.hasOwn(schema.flat, from)) reason = 'the old key is still in en.json';
      else if (target.has(to)) reason = 'the new key is translated already';
      else if (renamed.has(to)) reason = 'the new key is named twice';
      else {
        const problems = Rules.compareText(schema.flat[to], target.flat[from]);
        if (problems.length) reason = describeProblems(problems);
      }
      if (reason) {
        items.push({ key: from, to, rename: true, outcome: 'rejected', reason });
        continue;
      }
      renamed.add(to);
      renames.push({
        from,
        to,
        value: target.flat[from],
        flag: incoming.flags.get(to) === 1 ? 1 : 0,
        src: incoming.src.get(to)
      });
    }

    for (const [key, value] of Object.entries(parsed.entries)) {
      const item = { key, value, before: target.has(key) ? target.flat[key] : undefined };
      items.push(item);
      if (!Object.hasOwn(schema.flat, key)) {
        item.outcome = 'rejected';
        item.reason = 'not an en.json key';
        continue;
      }
      const en = schema.flat[key];
      const texts = typeof value === 'string' ? [value] : Rules.isPlural(value) ? Object.values(value) : [];
      if (texts.some(text => PLACEHOLDERS.has(text.trim()))) {
        item.outcome = 'rejected';
        item.reason = 'the example placeholder, not a translation';
        continue;
      }
      const problems = Rules.compareText(en, value);
      if (problems.length) {
        item.outcome = 'rejected';
        item.reason = describeProblems(problems);
        continue;
      }
      const incomingFlag = incoming.flags.get(key);
      const currentFlag = target.flags.get(key);
      const protectedHuman = currentFlag === 1 && !target.isStale(key);
      item.flag = incomingFlag === 1 ? 1 : 0;
      item.src = incoming.src.get(key) || target.enFingerprint(key);
      if (item.before !== undefined && Core.sameValue(item.before, value)) {
        // Same text: worth applying only to refresh a stale stamp or take a reviewer's approval
        const refresh = (target.isStale(key) && !protectedHuman) || (incomingFlag === 1 && currentFlag !== 1);
        item.outcome = refresh ? 'update' : 'unchanged';
      } else if (protectedHuman) {
        item.outcome = incomingFlag === 1 ? 'conflict' : 'protected';
      } else {
        const copy = englishCopy(en, value);
        if (copy === 'skip' && skipEnglish) {
          item.outcome = 'english';
        } else {
          item.outcome = item.before === undefined ? 'add' : 'update';
          if (copy) item.same = true;
        }
      }
      if (Rules.isPlural(value) && (item.outcome === 'add' || item.outcome === 'update')) {
        const missing = forms.filter(f => !Object.hasOwn(value, f));
        if (missing.length) item.warn = `no ${missing.join(', ')} form: other shows there`;
      }
    }
    markInconsistent(items, schema.flat, target);

    for (const key of parsed.deletes) {
      if (!Object.hasOwn(target.flat, key) || renames.some(r => r.from === key)) continue;
      if (Object.hasOwn(schema.flat, key) && !reviewed) {
        items.push({ key, outcome: 'rejected', reason: 'an en.json key: only a reviewed diff (with _tracking) may remove it' });
        continue;
      }
      deletes.push({ key, before: target.flat[key] });
    }

    const declared = typeof parsed.meta.locale === 'string' ? parsed.meta.locale.trim() : '';
    return {
      meta: parsed.meta,
      count: Object.keys(parsed.entries).length,
      ignored: parsed.ignored,
      localeMismatch: declared && declared !== locale ? declared : null,
      reviewed,
      items,
      renames,
      deletes
    };
  }

  /** Keys an import refused or skipped as English, each with what to fix: a retry batch's input. */
  function retryProblems(plan, schemaFlat) {
    const out = new Map();
    for (const item of plan.items) {
      if (item.rename || !Object.hasOwn(schemaFlat, item.key)) continue;
      if (item.outcome === 'rejected') out.set(item.key, item.reason);
      else if (item.outcome === 'english') out.set(item.key, 'the reply repeated the English text; translate it');
    }
    return out;
  }

  ROOT.ComparatorLlm = {
    COUNT_LABELS,
    buildBatch,
    promptText,
    fileName,
    parseReply,
    planPatch,
    retryProblems
  };
})();