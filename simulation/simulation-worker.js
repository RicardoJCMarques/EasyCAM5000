/*!
 * @file        simulation/simulation-worker.js
 * @description Classic Web Worker - reads and times a G-code program, builds its drawing buffers and the stock's layout
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

'use strict';

let host = null;

/**
 * Loads the modules on the first job, after that job's config is installed as self.CAMConfig, so
 * module-level CAMConfig reads bind to it; later jobs bring the debug toggle. The defaults carry
 * the coordinate decimals as well: ParserCore reads them here.
 */
function ensureModules(constants, defaults) {
  if (host) {
    // Mutate, never replace: the modules alias these objects
    Object.assign(self.CAMConfig.defaults.debug, defaults.debug);
    return;
  }
  self.CAMConfig ??= { constants, defaults };
  importScripts(
    '../utils/debug-log.js',
    '../utils/worker-client.js',
    '../geometry/geometry-utils-tessellation.js',
    '../geometry/geometry-utils-toolprofile.js',
    '../toolpath/toolpath-program.js',
    '../toolpath/toolpath-context.js',
    '../toolpath/toolpath-walker.js',
    '../toolpath/toolpath-timing.js',
    '../parsers/parser-core.js',
    '../parsers/parser-gcode.js',
    'simulation-stock.js',
    'simulation-mesher.js',
    'simulation-surface.js',
    'simulation-host.js',
  );
  host = SimulationHost.stock();
}

// A job's answer may come later: a batch waits for something to send. A job with no id is a
// post: nothing answers it, and a failure goes to the console
self.onmessage = (e) => {
  const { id, kind, constants, defaults } = e.data;
  // Not fatal: the worker itself failed, so the page may start another or run the stock itself
  const fail = (err, fatal = true) => {
    if (id === undefined) {
      console.warn(`[SimulationWorker] ${kind} failed:`, err);
      return;
    }
    self.postMessage({
      id,
      ok: false,
      error: err.message || String(err),
      i18n: err.i18n ?? null,
      stack: err.stack || null,
      fatal,
    });
  };
  try {
    ensureModules(constants, defaults);
  } catch (err) {
    fail(err, false);
    return;
  }
  try {
    Promise.resolve(host.handle(kind, e.data)).then(({ result, transfer }) => {
      if (id !== undefined) self.postMessage({ id, ok: true, ...result }, transfer ?? []);
    }, fail);
  } catch (err) {
    fail(err);
  }
};