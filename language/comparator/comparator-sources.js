/*!
 * @file        language/comparator/comparator-sources.js
 * @description Where the comparator's packs come from: shipped files, Git history, local files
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
  const GITHUB_REPO = 'RicardoJCMarques/EasyCAM5000';
  const SNAPSHOT_CACHE = 'easycam-i18n-snapshots-v1';
  // Only a full SHA names fixed content: a branch, tag or short SHA is fetched again every time
  const FULL_SHA = /^[0-9a-f]{40}$/i;
  const LOCAL_PREFIX = 'i18n_local_';

  // The build writes these at the head of this module (build.js embedComparatorMeta)
  const embedded = {
    enCommits: typeof EMBEDDED_EN_COMMITS !== 'undefined' && Array.isArray(EMBEDDED_EN_COMMITS) ? EMBEDDED_EN_COMMITS : [],
    packs: typeof EMBEDDED_PACK_META !== 'undefined' && Core.isObject(EMBEDDED_PACK_META) ? EMBEDDED_PACK_META : null,
    schema: typeof EMBEDDED_EN_SCHEMA !== 'undefined' && Core.isObject(EMBEDDED_EN_SCHEMA) ? EMBEDDED_EN_SCHEMA : null
  };

  const fileLocale = file => String(file).replace(/^local:/, '').replace(/\.json$/i, '');
  const validCommits = list => (Array.isArray(list) ? list.filter(c => c && typeof c.sha === 'string' && c.sha) : []);

  async function fetchJson(url) {
    let resp;
    try {
      resp = await fetch(url);
    } catch (err) {
      throw new Error(`Failed to fetch ${url}: ${err.message}. From file:// only local files open.`);
    }
    if (!resp.ok) throw new Error(`Failed to fetch ${url}: HTTP ${resp.status}.`);
    return resp.json();
  }

  async function loadSnapshot(url) {
    let cache = null;
    if ('caches' in ROOT) {
      try {
        cache = await caches.open(SNAPSHOT_CACHE);
        const hit = await cache.match(url);
        if (hit) return hit.json();
      } catch {
        cache = null;
      }
    }
    const data = await fetchJson(url);
    if (cache) {
      cache.put(url, new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } })).catch(() => {});
    }
    return data;
  }

  class ComparatorSources {
    constructor() {
      this.commitLists = new Map();
      this.commitTried = new Set();
      this.commitFetches = new Map();
      this.snapshots = new Map();
      this.snapshotFetches = new Map();
      this.localPacks = new Map();
      if (embedded.enCommits.length) this.commitLists.set('en', validCommits(embedded.enCommits));
      for (const [locale, entry] of Object.entries(embedded.packs || {})) {
        const commits = validCommits(entry && entry.commits);
        if (commits.length) this.commitLists.set(locale, commits);
      }
    }

    /** Shipped packs as { file, locale, listed }, or null without build data: the page's own list stands. */
    shippedPacks() {
      if (!embedded.packs) return null;
      return [
        { file: 'en.json', locale: 'en', listed: true },
        ...Object.entries(embedded.packs).map(([locale, entry]) => ({
          file: `${locale}.json`,
          locale,
          listed: entry.listed !== false
        }))
      ];
    }

    /** en.json's _schema notes for translators: embedded by the build, read from the file in development. */
    englishSchema(enData) {
      if (embedded.schema) return embedded.schema;
      return Core.isObject(enData) && Core.isObject(enData._schema) ? enData._schema : null;
    }

    /** _tracking of a shipped pack: the deployed file has it stripped with the other _ keys. */
    embeddedTracking(locale) {
      return (embedded.packs && embedded.packs[locale] && embedded.packs[locale].tracking) || null;
    }

    commits(locale) {
      return this.commitLists.get(locale) || [];
    }

    findCommit(locale, sha) {
      return this.commits(locale).find(c => c.sha === sha) || null;
    }

    /** Fills a commit list from the GitHub API once, for a page served without build data. Resolves true when it added one. */
    ensureCommits(locale) {
      if (!locale || this.commits(locale).length || this.commitTried.has(locale)) return Promise.resolve(false);
      if (!this.commitFetches.has(locale)) {
        const url = `https://api.github.com/repos/${GITHUB_REPO}/commits?path=${encodeURIComponent(`language/${locale}.json`)}&per_page=10`;
        const pending = fetch(url)
          .then(resp => (resp.ok ? resp.json() : []))
          .then(rows => (Array.isArray(rows) ? rows : [])
            .map(row => ({
              sha: (row && row.sha) || '',
              date: String((row && row.commit && row.commit.committer && row.commit.committer.date) || '').slice(0, 10),
              subject: String((row && row.commit && row.commit.message) || '').split('\n')[0]
            }))
            .filter(c => c.sha))
          .catch(() => [])
          .then(list => {
            this.commitTried.add(locale);
            this.commitFetches.delete(locale);
            if (list.length) this.commitLists.set(locale, list);
            return list.length > 0;
          });
        this.commitFetches.set(locale, pending);
      }
      return this.commitFetches.get(locale);
    }

    resolveUrl(file, ref = 'current', path = null) {
      if (!ref || ref === 'current') return `../${file}`;
      const cleanRef = String(ref).split('/').map(encodeURIComponent).join('/');
      return `https://raw.githubusercontent.com/${GITHUB_REPO}/${cleanRef}/${path || `language/${file}`}`;
    }

    /**
     * A pack's JSON: 'current' is the deployed file, any other ref is read from GitHub, and a
     * local: key is a dropped or new file. Throws with a message for the page's error bar.
     */
    async fetchPack(file, ref = 'current') {
      if (file.startsWith('local:')) {
        const local = this.localPacks.get(file);
        if (!local) throw new Error(`Local file ${file.slice(6)} is no longer available.`);
        return local.data;
      }
      const commit = this.findCommit(fileLocale(file), ref);
      const url = this.resolveUrl(file, ref, commit && commit.path ? commit.path : null);
      if (!FULL_SHA.test(ref)) return fetchJson(url);
      const key = `${file}@${ref}`;
      if (this.snapshots.has(key)) return this.snapshots.get(key);
      if (!this.snapshotFetches.has(key)) {
        this.snapshotFetches.set(key, loadSnapshot(url)
          .then(data => {
            this.snapshots.set(key, data);
            return data;
          })
          .finally(() => this.snapshotFetches.delete(key)));
      }
      return this.snapshotFetches.get(key);
    }

    /** Local packs stored by earlier visits, so a new language's draft survives a reload. */
    restoreLocalPacks() {
      for (const storageKey of Core.storage.keys(LOCAL_PREFIX)) {
        const name = storageKey.slice(LOCAL_PREFIX.length);
        try {
          const data = JSON.parse(Core.storage.get(storageKey));
          if (Core.isObject(data)) this.localPacks.set(`local:${name}`, { name, data });
        } catch {
          Core.storage.remove(storageKey);
        }
      }
      return [...this.localPacks.keys()];
    }

    /** persist keeps the file in the browser; stored is false when the browser refused it. */
    addLocalPack(name, data, persist) {
      const key = `local:${name}`;
      this.localPacks.set(key, { name, data });
      const stored = persist ? Core.storage.set(`${LOCAL_PREFIX}${name}`, JSON.stringify(data)) : false;
      return { key, stored };
    }

    removeLocalPack(key) {
      this.localPacks.delete(key);
      Core.storage.remove(`${LOCAL_PREFIX}${key.slice(6)}`);
    }
  }

  ComparatorSources.fileLocale = fileLocale;
  ROOT.ComparatorSources = ComparatorSources;
})();