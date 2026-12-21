/*!
 * @file        utils/worker-client.js
 * @description One web worker run by jobs, each answered by id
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
   * A worker started by its first job, or a port to one. A job posts {id, kind, ...fields}, the
   * first one with the config's constants; the worker answers {id, ok: true, ...}, {id, ok:
   * false, error, i18n, stack, fatal}, or {id, progress} while a long job runs. A post is a job
   * with no id: nobody waits for it and nothing answers it. A worker that fails, or a port whose
   * other end closes, rejects its jobs as not fatal, so their callers may run them themselves,
   * and the client stays unavailable.
   */
  class WorkerClient {
    /**
     * @param {?string} url - the worker's script; none with a port
     * @param {{label: string, fields?: () => Object, port?: MessagePort}} options - label: for
     *  the console and the errors of a failed worker; fields: what every job carries besides
     *  its own; port: a channel to a worker someone else started, served the same way
     */
    constructor(url, { label, fields = () => ({}), port = null }) {
      this.url = url;
      this.label = label;
      this.fields = fields;
      this.port = port;
      this._worker = null;
      this._jobs = new Map();
      this._seq = 0;
      this._configSent = false;
      this._disabled = false;
    }

    available() {
      return (this.port !== null || typeof Worker !== 'undefined') && !this._disabled;
    }

    /** Jobs posted and not yet answered. */
    get pending() {
      return this._jobs.size;
    }

    /** Starts the worker ahead of its first job, so that job pays no start-up. */
    warmUp() {
      this._get();
    }

    _get() {
      if (!this.available()) return null;
      if (this._worker) return this._worker;
      try {
        const w = this.port ?? new Worker(this.url);
        w.onmessage = (e) => {
          const job = this._jobs.get(e.data.id);
          if (!job) return;
          // A long job's heartbeat: the job stays live
          if (e.data.progress) {
            job.onProgress?.(e.data.progress);
            return;
          }
          this._jobs.delete(e.data.id);
          if (e.data.ok) {
            job.resolve(e.data);
            return;
          }
          const err = new Error(e.data.error);
          err.i18n = e.data.i18n;
          // The page's stack ends where the worker was made; the worker's shows where it threw
          if (e.data.stack) err.stack = `${err.stack}\n--- worker ---\n${e.data.stack}`;
          // Fatal: the same job would throw again on the page, so its caller must not retry it
          err.fatal = e.data.fatal === true;
          job.reject(err);
        };
        const fail = (why) => {
          if (this._disabled) return;
          console.warn(`[${this.label}] ${why}`);
          const err = new Error(`${this.label} error`);
          err.fatal = false;
          this.terminate(err);
          this._disabled = true;
        };
        if (this.port) {
          // A port has no error event. Where the browser fires it (Chromium), its close event says
          // the worker at the other end is gone: its jobs fail at once instead of after a silence
          this.port.addEventListener('close', () => fail('the port closed'));
        } else {
          w.onerror = (e) => fail(`${this.url} failed: ${e.message || e}`);
        }
        this._worker = w;
        return w;
      } catch (_) {
        // No workers here, or this one blocked
        this._disabled = true;
        return null;
      }
    }

    /**
     * Posts a job with the fields every job carries, and the config's constants with the first:
     * they never change in a session, and a worker takes its messages in order.
     */
    _send(w, msg, transfer) {
      Object.assign(msg, this.fields());
      if (!this._configSent) {
        msg.constants = ROOT.CAMConfig.constants;
        this._configSent = true;
      }
      w.postMessage(msg, transfer);
    }

    /**
     * @param {string} kind
     * @param {Object} payload - the job's own fields
     * @param {Transferable[]} [transfer]
     * @param {?Function} [onProgress] - with each heartbeat's progress
     * @returns {?Promise<Object>} the worker's answer; null with no worker to run it
     */
    run(kind, payload, transfer = [], onProgress = null) {
      const w = this._get();
      if (!w) return null;
      const id = ++this._seq;
      return new Promise((resolve, reject) => {
        this._jobs.set(id, { resolve, reject, onProgress });
        this._send(w, { id, kind, ...payload }, transfer);
      });
    }

    /**
     * A job nobody waits for: no answer comes back, and with no worker to run it, it is dropped.
     * @param {string} kind
     * @param {Object} payload - the job's own fields
     * @param {Transferable[]} [transfer]
     */
    post(kind, payload, transfer = []) {
      const w = this._get();
      if (w) this._send(w, { kind, ...payload }, transfer);
    }

    /**
     * Stops the worker, rejecting every job in flight with the error. The next job starts a new
     * one, unless the worker failed; a port, once closed, stays closed.
     */
    terminate(error) {
      for (const job of this._jobs.values()) {
        job.reject(error);
      }
      this._jobs.clear();
      if (this.port) {
        this.port.close();
        this._disabled = true;
      } else {
        this._worker?.terminate();
      }
      this._worker = null;
      this._configSent = false;
    }
  }

  /**
   * A host run in this thread behind WorkerClient's interface, where there are no workers or a
   * worker would not start. Each job runs in a task of its own, in the order it came, so long
   * jobs let frames through as a worker's replies do; a host may answer a job later, with a
   * promise.
   */
  class LocalClient {
    /**
     * @param {{handle: (kind: string, data: Object) => Object}} host - answers {result,
     *  transfer}, or a promise of it
     */
    constructor(host) {
      this.host = host;
    }

    available() {
      return true;
    }

    run(kind, payload) {
      const fatal = (err) => {
        err.fatal = true;
        return Promise.reject(err);
      };
      return new Promise((resolve) => setTimeout(resolve, 0))
        .then(() => this.host.handle(kind, payload))
        .then((answer) => answer.result, fatal);
    }

    /** A job nobody waits for; a failure goes to the console. */
    post(kind, payload) {
      new Promise((resolve) => setTimeout(resolve, 0))
        .then(() => this.host.handle(kind, payload))
        .catch((err) => console.warn(`[LocalClient] ${kind} failed:`, err));
    }

    /** Nothing to stop: the host lives in this thread. */
    terminate() {}
  }

  ROOT.WorkerClient = WorkerClient;
  ROOT.LocalClient = LocalClient;
})();