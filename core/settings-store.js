/*!
 * @file        core/settings-store.js
 * @description Settings store - an app's machine settings and preferences: the operator's values, sparse and stored, under the effective view every reader uses, with the source of each value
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
  const D = ROOT.CAMConfig.defaults;
  const MP = ROOT.CAMConfig.machineParameters;

  /*
   * Deep-merges one or more source objects into target.
   * Arrays are replaced, not concatenated.
   */
  function mergeDeep(target, ...sources) {
    for (const source of sources) {
      for (const key of Object.keys(source)) {
        if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])
          && target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])) {
          mergeDeep(target[key], source[key]);
        } else {
          target[key] = source[key];
        }
      }
    }
    return target;
  }

  /** The value at a dot path, or undefined. */
  function readPath(object, path) {
    return path.split('.').reduce((node, key) => node?.[key], object);
  }

  /** Writes a value at a dot path, creating the objects on the way. */
  function writePath(object, path, value) {
    const keys = path.split('.');
    let node = object;
    for (const key of keys.slice(0, -1)) {
      if (!node[key] || typeof node[key] !== 'object') node[key] = {};
      node = node[key];
    }
    node[keys[keys.length - 1]] = value;
  }

  /**
   * userSettings is what the operator set, sparse, and the only part
   * stored. settings is the effective view every reader uses, rebuilt by
   * resolveSettings from CAMConfig.defaults, the schema and the stored
   * values; settingSources records where each schema value came from.
   * Here a value is the operator's ('user') or the schema's ('schema');
   * CamCore adds the post's defaults and locks.
   * Hooks, not globals: emit announces events, storage holds the values.
   */
  class SettingsStore {
    /**
     * @param {Object} [options]
     * @param {(type: string, detail: Object) => void} [options.emit]
     * @param {{getItem: Function, setItem: Function}} [options.storage] - none keeps nothing
     */
    constructor(options = {}) {
      this._emit = options.emit || null;
      this._storage = options.storage || { getItem: () => null, setItem: () => {} };
      // Set by the first save that fails, so its warning shows once
      this._settingsUnsaved = false;
      this.appProfile = null;
      this.userSettings = {};
      this.settings = JSON.parse(JSON.stringify(D));
      this.settingSources = {};
      this.settingsStorageKey = null;
    }

    /**
     * Base declarations under the app's deltas. `null` removes an entry;
     * anything else is merged INTO the base entry, so a profile that only
     * overrides `default` keeps the type, category, unit and bounds.
     * Both the defaults seed and the settings form read this, so a profile
     * can never render one shape and seed another.
     */
    machineSchema(appProfile) {
      const schema = { ...MP };
      for (const [path, override] of Object.entries(appProfile?.machineParameters || {})) {
        if (override === null) delete schema[path];
        else schema[path] = { ...schema[path], ...override };
      }
      return schema;
    }

    /**
     * Reads the operator's stored settings and resolves the effective view.
     * Only what the operator set is stored: a value nobody chose follows
     * the schema, so a later change to it reaches them.
     */
    loadSettings(storageKey) {
      this.settingsStorageKey = storageKey;
      try {
        this.userSettings = JSON.parse(this._storage.getItem(storageKey) ?? '{}');
      } catch (error) {
        console.warn('Error loading settings:', error);
        this.userSettings = {};
      }
      this.resolveSettings();
    }

    /**
     * Persists the operator's values. A failed write is reported once per
     * session (settingsnotsaved): a full or blocked store fails every later
     * save too, and a warning per edit would bury the status line.
     */
    saveSettings() {
      try {
        this._storage.setItem(this.settingsStorageKey, JSON.stringify(this.userSettings));
      } catch (error) {
        console.warn('Error saving settings:', error);
        if (this._settingsUnsaved) return;
        this._settingsUnsaved = true;
        this._emit?.('settingsnotsaved', { error });
      }
    }

    /** Rebuilds the effective view from CAMConfig.defaults, the stored values and the schema. */
    resolveSettings() {
      const settings = mergeDeep(JSON.parse(JSON.stringify(D)), structuredClone(this.userSettings));
      const sources = {};
      for (const [path, def] of Object.entries(this.machineSchema(this.appProfile))) {
        if (!def) continue;
        const { value, source } = this.resolveSetting(path, def);
        if (value !== undefined) writePath(settings, path, structuredClone(value));
        sources[path] = source;
      }
      this.settings = settings;
      this.settingSources = sources;
    }

    /**
     * Where one setting's value comes from: the operator's, else the schema's.
     * @returns {{value: *, source: string}}
     */
    resolveSetting(path, def) {
      const user = readPath(this.userSettings, path);
      if (user !== undefined) return { value: user, source: 'user' };
      return { value: def.default, source: 'schema' };
    }

    /**
     * Stores the operator's value at a dot path and commits.
     * @returns {boolean} false when nothing changed
     */
    setSetting(path, value) {
      if (this.settingSources[path] === 'lock' || readPath(this.settings, path) === value) return false;
      writePath(this.userSettings, path, value);
      this.commitSettings(path);
      return true;
    }

    /**
     * Re-resolves after a change, stores and announces it.
     * @param {string} path - what changed
     */
    commitSettings(path) {
      this.resolveSettings();
      this.saveSettings();
      this._emit?.('settingschange', { category: path.slice(0, path.indexOf('.')), path });
    }
  }

  SettingsStore.mergeDeep = mergeDeep;
  SettingsStore.readPath = readPath;
  SettingsStore.writePath = writePath;

  ROOT.SettingsStore = SettingsStore;
})();