/*!
 * @file        simulation/simulation-carver.js
 * @description Classic Web Worker for EasyView5000's stock - carves its stripes of the stock's rows toward each target, with copy-on-write checkpoints for seeking back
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
 * module-level CAMConfig reads bind to it; later jobs bring the debug toggle, as the field
 * workers' jobs do.
 */
function ensureModules(constants, debug) {
  if (host) {
    // Mutate, never replace: the modules alias these objects
    if (debug) Object.assign(self.CAMConfig.defaults.debug, debug);
    return;
  }
  self.CAMConfig ??= { constants, defaults: { debug: debug || { enabled: false } } };
  importScripts(
    '../utils/debug-log.js',
    '../geometry/geometry-utils-tessellation.js',
    '../geometry/geometry-utils-toolprofile.js',
    '../toolpath/toolpath-program.js',
    '../toolpath/toolpath-walker.js',
    'simulation-stock.js',
    'simulation-mesher.js',
    'simulation-host.js',
  );
  host = SimulationHost.carver();
}

/**
 * Answers a job on the channel it came by: the page's, which only connects this carver, or the
 * port to the stock worker, which sends the rest. A carve beats on its channel while it runs, so
 * the stock worker can tell a long carve from a stalled one. A job with no id is a post: nothing
 * answers it, and a failure goes to the console.
 */
function serve(e, channel) {
  const { id, kind, constants, debug } = e.data;
  try {
    ensureModules(constants, debug);
    if (kind === 'connect') {
      const port = e.data.port;
      port.onmessage = (message) => serve(message, port);
      channel.postMessage({ id, ok: true });
      return;
    }
    const beat = () => channel.postMessage({ id, progress: 1 });
    const { result, transfer } = host.handle(kind, e.data, beat);
    if (id !== undefined) channel.postMessage({ id, ok: true, ...result }, transfer ?? []);
  } catch (err) {
    if (id === undefined) {
      console.warn(`[SimulationCarver] ${kind} failed:`, err);
      return;
    }
    channel.postMessage({
      id,
      ok: false,
      error: err.message || String(err),
      i18n: err.i18n ?? null,
      stack: err.stack || null,
      fatal: true,
    });
  }
}

self.onmessage = (e) => serve(e, self);