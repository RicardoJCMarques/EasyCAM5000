/*!
* @file        utils/debug-log.js
* @description Tagged console logger behind CAMConfig.defaults.debug.enabled
* @author      Eltryus - Ricardo Marques
* @copyright   2025-2026 Eltryus - Ricardo Marques
* @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
*
* SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
* SPDX-License-Identifier: AGPL-3.0-or-later
*/
(function () {
  'use strict';
  const ROOT = globalThis;

  /**
   * The one console logger. The gate is read on every call, never
   * captured: the field worker installs its config snapshot before
   * importScripts and mutates it per job.
   */
  const DebugLog = {
    /** True while debug output is on. */
    enabled() {
      return ROOT.CAMConfig?.defaults?.debug?.enabled === true;
    },

    /**
     * Logs `[tag] message`, with data as a second argument when given.
     * @param {string} tag
     * @param {string} message
     * @param {*} [data] - logged unless undefined or null
     */
    log(tag, message, data) {
      if (!DebugLog.enabled()) return;
      if (data === undefined || data === null) console.log(`[${tag}] ${message}`);
      else console.log(`[${tag}] ${message}`, data);
    }
  };

  ROOT.DebugLog = DebugLog;
})();