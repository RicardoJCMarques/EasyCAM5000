/*!
 * @file        simulation/simulation-session.js
 * @description Simulation sessions - one program played back in its context: the drawing, the timing, the transport and the stock its carvers cut, in workers or in the page's thread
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
  const { START, before, settled } = ROOT.ToolpathWalker;
  // Real seconds of motion playback may run ahead of the stock on show: about the time a cut
  // takes to be carved, meshed and drawn, so a fast machine plays at full speed and the tool
  // never runs far ahead of the cut it makes
  const LEAD_SECONDS = 0.12;
  const RATE_SECONDS = 0.5; // real seconds the speed playback reaches is averaged over
  const STOCK_WORKER = '../simulation/simulation-worker.js';
  const CARVER_WORKER = '../simulation/simulation-carver.js';
  // New stock workers started for one that fails, before this thread runs the stock instead
  const STOCK_RESPAWNS = 2;

  /**
   * A time cursor over a timed program, and the state of playback: 'stopped' (the whole
   * program on show, the cursor at the start), 'playing', 'paused', or 'ended' (the cursor at
   * the end). Holds no clock: tick(dt) moves it. Everything that moves the cursor by hand pauses
   * playback, except the ends: To Start and Stop, To End and the end of the run.
   */
  class PlaybackTransport {
    constructor() {
      this.timing = null;
      this.state = 'stopped';
      this.time = 0;
      this.speed = 1;
    }

    /** A new timing: a new program, or the same one retimed. The cursor keeps its move. */
    setTiming(timing) {
      const position =
        this.timing && this.state !== 'stopped' ? this.timing.positionAt(this.time) : null;
      this.timing = timing;
      this.time = position && timing ? Math.min(timing.total, timing.timeAt(position)) : 0;
    }

    get total() {
      return this.timing?.total ?? 0;
    }

    /** {move, f} at the cursor. */
    get position() {
      return this.timing ? this.timing.positionAt(this.time) : { ...START };
    }

    /**
     * From paused, resumes; from stopped or ended, starts at `from` seconds.
     * @param {?number} [from] - seconds; null resumes where the cursor is
     */
    play(from = null) {
      if (!this.timing || this.state === 'playing') return;
      if (from !== null && this.state !== 'paused') this.time = Math.max(0, Math.min(from, this.total));
      this.state = this.time >= this.total ? 'ended' : 'playing';
    }

    pause() {
      if (this.state === 'playing') this.state = 'paused';
    }

    stop() {
      this.time = 0;
      this.state = 'stopped';
    }

    /** @param {number} speed - program seconds per real second */
    setSpeed(speed) {
      if (speed > 0) this.speed = speed;
    }

    /** @param {number} time - seconds; the cursor pauses there, or ends at the end */
    seek(time) {
      if (!this.timing) return;
      this.time = Math.max(0, Math.min(time, this.total));
      this.state = this.time >= this.total ? 'ended' : 'paused';
    }

    /** @param {number} move - the cursor goes to its start */
    seekMove(move) {
      if (!this.timing) return;
      this.seek(this.timing.timeAt({ move: Math.max(0, move), f: 0 }));
    }

    /**
     * One move on or back: to the start of the next move, or of the current one when the cursor
     * is inside it and goes back. Moves that take no time are stepped over.
     * @param {number} direction - 1 or -1
     */
    step(direction) {
      if (!this.timing) return;
      const timing = this.timing;
      const position = this.state === 'stopped' ? { move: 0, f: 0 } : this.position;
      let move = position.move;
      if (direction > 0) {
        do move++;
        while (move < timing.count && !(timing.time[move + 1] > timing.time[move]));
      } else if (!(position.f > 0) || position.move >= timing.count) {
        do move--;
        while (move > 0 && !(timing.time[move + 1] > timing.time[move]));
      }
      this.seekMove(Math.max(0, move));
    }

    /**
     * Moves the cursor dt real seconds on, while playing.
     * @returns {boolean} whether it moved
     */
    tick(dt) {
      if (this.state !== 'playing' || !this.timing) return false;
      this.time = Math.min(this.total, this.time + dt * this.speed);
      if (this.time >= this.total) this.state = 'ended';
      return true;
    }
  }

  /**
   * A timing as the host posts it, made a ToolpathTiming by construction rather than by a
   * prototype swap, which would cost every later read of it.
   */
  const timingOf = (data) => Object.assign(new ROOT.ToolpathTiming(0), data);

  // What every job to a carver worker carries: the debug toggle, as the field workers' jobs do
  const carverFields = () => ({
    debug: { enabled: ROOT.CAMConfig.defaults.debug.enabled === true },
  });

  // The stock worker's jobs carry the coordinate decimals as well: ParserCore reads them there
  const stockFields = () => {
    const d = ROOT.CAMConfig.defaults;
    const decimals = { coordinates: d.geometry.decimals.coordinates };
    return { defaults: { debug: { enabled: d.debug.enabled === true }, geometry: { decimals } } };
  };

  /**
   * The simulation's workers, kept from one program to the next, as FieldWorkerClient keeps the
   * field workers: the stock worker, which parses and plans the program, runs its carvers and
   * has the stock they cut meshed; a carver worker per band and the mesher workers, each joined
   * to it by a channel of its own; and this thread's host once the stock worker's respawns are
   * spent.
   */
  const SimulationWorkerClient = {
    _stock: null,
    _respawns: 0,
    _givenUp: false,
    _local: null,
    _carvers: [],
    _meshers: [],
    _wired: new Set(), // hosts given their carvers

    /** The stock worker, made on first use; null once respawns are spent or no worker runs. */
    stockWorker() {
      if (this._givenUp) return null;
      this._stock ??= new ROOT.WorkerClient(STOCK_WORKER, {
        label: 'SimulationWorker',
        fields: stockFields,
      });
      return this._stock.available() ? this._stock : null;
    },

    /** Whether `host` is the stock worker, rather than this thread's host. */
    isStock(host) {
      return host !== null && host === this._stock;
    },

    /** This thread's host, made on first use. */
    local() {
      return (this._local ??= new ROOT.LocalClient(ROOT.SimulationHost.stock()));
    },

    /** Starts the stock worker and its carvers ahead of the first program. */
    warmUp() {
      const stock = this.stockWorker();
      if (!stock) return;
      stock.warmUp();
      this.wire(stock);
    },

    /**
     * A new stock worker for one that would not start, boot or answer, while respawns last; the
     * carvers join it as it is wired. Once they are spent, this thread's host.
     */
    replaceStock() {
      this._stock?.terminate(new Error('Simulation worker replaced'));
      if (this._respawns >= STOCK_RESPAWNS) {
        this._givenUp = true;
        return this.local();
      }
      this._respawns++;
      this._stock = new ROOT.WorkerClient(STOCK_WORKER, {
        label: 'SimulationWorker',
        fields: stockFields,
      });
      return this._stock;
    },

    /**
     * Gives a host its workers, once: the stock worker a carver worker per band and its mesher
     * workers, this thread one carver of its own.
     */
    wire(host) {
      if (this._wired.has(host)) return;
      this._wired.add(host);
      if (!this.isStock(host)) {
        host.post('attach', { index: 0, port: null });
        return;
      }
      for (let index = 0; index < ROOT.SimulationHost.carverCount(); index++) {
        this.wireCarver(index);
      }
      for (let index = 0; index < ROOT.SimulationHost.mesherCount(); index++) {
        this.wireMesher(index);
      }
    },

    /**
     * Joins carver `index` to the stock worker by a channel of its own. Where no carver worker
     * starts, the stock worker carves that band itself.
     * @param {boolean} [replace] - the stock worker found the one there stalled
     */
    wireCarver(index, replace = false) {
      this._join(this._carvers, 'attach', `Carver ${index}`, index, replace);
    },

    /**
     * Joins mesher `index` to the stock worker by a channel of its own: a carver worker given no
     * band, which only meshes. Where none starts, the carvers and the stock worker mesh.
     * @param {boolean} [replace] - the stock worker found the one there stalled
     */
    wireMesher(index, replace = false) {
      this._join(this._meshers, 'mesher', `Mesher ${index}`, index, replace);
    },

    /**
     * A carver worker joined to the stock worker as `kind`, by a channel of its own: the stock
     * worker gets the channel's other port, or none where no channel opens.
     */
    _join(workers, kind, label, index, replace) {
      if (replace) workers[index]?.terminate(new Error(`${label} replaced`));
      if (replace || !workers[index]?.available()) {
        workers[index] = new ROOT.WorkerClient(CARVER_WORKER, { label, fields: carverFields });
      }
      const stock = this._stock;
      const without = () => stock.post(kind, { index, port: null });
      const channel = typeof MessageChannel === 'function' ? new MessageChannel() : null;
      const connected = channel
        ? workers[index].run('connect', { port: channel.port1 }, [channel.port1])
        : null;
      if (!connected) {
        without();
        return;
      }
      stock.post(kind, { index, port: channel.port2 }, [channel.port2]);
      connected.catch(without);
    },
  };

  /**
   * Plays one program at a time. DOM-free and renderer-free: it holds plain arrays (the
   * drawing, the stock's triangles) and reports through the hooks it was given, as CamCore
   * does. The program, its carvers and the meshing of the stock run in the stock worker, or in
   * this thread where there are no workers (SimulationHost). Positions are read, not sent: a
   * frame calls tick(), then reads `position`. The stopped state is the static view: the whole
   * program on show, no position, nothing cut. Every other state stands at a position, and the
   * stock is carved up to it.
   */
  class SimulationSession {
    /**
     * @param {Object} [hooks]
     * @param {(state: string) => void} [hooks.onState] - the transport's state changed
     * @param {(error: Error) => void} [hooks.onStockError] - a carver failed; its rows stay as
     *  they are
     * @param {() => void} [hooks.onStockPatch] - a batch changed the stock while not playing;
     *  playback's own frames show it
     */
    constructor(hooks = {}) {
      this.onState = hooks.onState ?? null;
      this.onStockError = hooks.onStockError ?? null;
      this.onStockPatch = hooks.onStockPatch ?? null;
      // The client holding the open program: the stock worker, or this thread's
      this.host = null;
      this.program = null;
      this.context = null;
      this.classes = null;
      this.walker = null;
      // The drawing's arrays; drawingRevision moves when they are rebuilt
      this.drawing = null;
      this.drawingRevision = 0;
      this.timing = null;
      // Each tool's ToolProfile, by tool index: the view draws them
      this.profiles = [];
      // The carved stock's triangles (StockTiles), or null with no stock; stockRevision moves
      // with each new set
      this.surface = null;
      this.stockRevision = 0;
      this.transport = new PlaybackTransport();
      this.announced = 'stopped';
      this._gen = 0; // the latest open or close: a reply to an earlier open is dropped
      this._programGen = 0; // the open program's, as its host knows it; 0 with none
      this._stockId = 0; // the stock the triangles are of, as the host numbers them
      // As the latest batch reported: how far the stock is carved, how far its triangles show it,
      // and whether carvers or meshing are at work
      this._carved = { at: { ...START }, meshedAt: { ...START }, busy: false };
      this._batching = null; // the host a batch request is out to
      this._source = null; // the open program's {text, contextInput}, for a new host to open again
      this._recovering = null; // the recovery under way, which every caller waits for
      this._held = 0; // frames of this run playback waited for the stock, of
      this._ticks = 0;
      this._rate = 1; // program seconds playback moved per real second, averaged
      this._cursor = { move: 0, f: 0 }; // positionInto's {move, f}
      this._targetAt = { move: 0, f: 0 }; // _target's
      this._sent = { state: null, move: -1, f: 0 }; // the target the host has
    }

    get state() {
      return this.transport.state;
    }

    get speed() {
      return this.transport.speed;
    }

    /**
     * The speed playback reaches while playing, which the machine may hold under the speed
     * asked for: program seconds per real second, averaged over RATE_SECONDS. Null otherwise.
     */
    get effectiveSpeed() {
      return this.state === 'playing' ? this._rate : null;
    }

    // Program

    /**
     * Opens a program from its text: parse, context, drawing, timing and the stock's shape, in
     * the stock worker, or in this thread when it is missing or would not start.
     * @returns {Promise<Object>} {success, superseded?, program?, context?, warnings, errors}
     */
    async openSource(text, contextInput) {
      const gen = ++this._gen;
      let host = null;
      let res = null;
      // Fatal: the program itself failed, and would fail anywhere. Otherwise the worker would not
      // start or boot: a new one tries, and this thread runs the program once respawns are spent
      let stock = SimulationWorkerClient.stockWorker();
      while (res === null && stock) {
        try {
          res = (await this._open(stock, gen, text, contextInput)) ?? null;
          host = stock;
        } catch (err) {
          if (err.fatal) throw err;
        }
        if (res === null) {
          SimulationWorkerClient.replaceStock();
          stock = SimulationWorkerClient.stockWorker();
        }
      }
      if (res === null) {
        host = SimulationWorkerClient.local();
        res = await this._open(host, gen, text, contextInput);
      }
      if (gen !== this._gen) return { success: false, superseded: true, errors: [], warnings: [] };
      if (!res.success) return { success: false, errors: res.errors, warnings: res.warnings };
      this.close(false);
      this._source = { text, contextInput };
      this._adopt(res, gen, host);
      this.transport.stop();
      this._announce();
      return {
        success: true,
        program: this.program,
        context: this.context,
        warnings: res.warnings,
        errors: [],
      };
    }

    /** The open job on a host, which gets its carvers first. */
    _open(host, gen, text, contextInput) {
      SimulationWorkerClient.wire(host);
      return host.run('open', { gen, text, contextInput });
    }

    /**
     * An open job's answer as the open program on `host`: its drawing, its timing (the cursor
     * keeps its move), its tools' profiles and a fresh stock, whose batches start coming.
     */
    _adopt(res, gen, host) {
      this._programGen = gen;
      this.host = host;
      this.program = res.program;
      this.context = res.context;
      this.classes = res.classes;
      this.walker = new ROOT.ToolpathWalker(this.program, { frame: this.context.frame });
      this.drawing = res.drawing;
      this.drawingRevision++;
      this.timing = timingOf(res.timing);
      this.transport.setTiming(this.timing);
      this.profiles = this.context.tools.map((tool) => ROOT.ToolProfile.fromTool(tool));
      this._setStock(res.stockSpec, res.stockId);
      this._requestBatch();
    }

    /**
     * A new context for the open program, from new settings or edits: the host rebuilds only
     * what it changes. A new frame redraws; new limits retime, and the cursor keeps its move;
     * new tools or a new stock re-carve. A stock worker gone meanwhile is recovered, and the new
     * host opens the program with this context.
     */
    async applyContextInput(contextInput) {
      if (!this.program) return;
      this._source = { ...this._source, contextInput };
      const gen = this._programGen;
      const job = this.host.run('context', { gen, contextInput });
      if (!job) {
        if (SimulationWorkerClient.isStock(this.host)) await this._recover();
        return;
      }
      const res = await job;
      if (res.stale || gen !== this._programGen) return;
      this.context = res.context;
      if (res.frameChanged) {
        this.walker = new ROOT.ToolpathWalker(this.program, { frame: this.context.frame });
        this.drawing = res.drawing;
        this.drawingRevision++;
      }
      if (res.limitsChanged) {
        this.timing = timingOf(res.timing);
        this.transport.setTiming(this.timing);
      }
      if (res.toolsChanged) {
        this.profiles = this.context.tools.map((tool) => ROOT.ToolProfile.fromTool(tool));
      }
      if (res.stockChanged) {
        this._setStock(res.stockSpec, res.stockId);
        this._target();
      }
      this._announce();
    }

    /** @param {boolean} [notifyHost] - false when the host has already moved on to a new program */
    close(notifyHost = true) {
      if (!this.program) return;
      // A close drops an open still in flight, and the host forgets the program and its carvers
      if (notifyHost) this.host.post('close', { gen: ++this._gen });
      this._programGen = 0;
      this._source = null;
      this.transport.stop();
      this.transport.setTiming(null);
      this.host = null;
      this.program = null;
      this.context = null;
      this.classes = null;
      this.walker = null;
      this.drawing = null;
      this.timing = null;
      this.profiles = [];
      this.surface = null;
      this._announce();
    }

    /**
     * A new stock, flat until its batches come: from the open program or a new context. The host
     * starts it with no target, so the next one goes out whatever the last one was.
     * @param {?Object} spec - StockModel.specOf's; null with no stock
     * @param {number} stockId - the host's number for it
     */
    _setStock(spec, stockId) {
      this._stockId = stockId;
      this.surface = spec ? new ROOT.StockTiles(spec) : null;
      this.stockRevision++;
      this._carved = { at: { ...START }, meshedAt: { ...START }, busy: false };
      this._sent.state = null;
    }

    // Transport

    /**
     * From paused, resumes. From stopped or ended, starts at `fromMove`.
     * @param {?number} [fromMove] - null resumes, or starts at the program start
     */
    play(fromMove = null) {
      if (!this.timing) return;
      const from =
        fromMove === null
          ? this.state === 'paused'
            ? null
            : 0
          : this.timing.timeAt({ move: Math.max(0, fromMove), f: 0 });
      this.transport.play(from);
      this._target();
      this._announce();
    }

    pause() {
      this.transport.pause();
      this._announce();
    }

    /** Back to the static view; the stock starts over. */
    stop() {
      this.transport.stop();
      this._target();
      this._announce();
    }

    /** @param {number} direction - 1 or -1, one move */
    step(direction) {
      this.transport.step(direction);
      this._target();
      this._announce();
    }

    toStart() {
      this.transport.seek(0);
      this._target();
      this._announce();
    }

    toEnd() {
      this.transport.seek(this.transport.total);
      this._target();
      this._announce();
    }

    /** @param {number} time - seconds */
    seek(time) {
      this.transport.seek(time);
      this._target();
      this._announce();
    }

    /**
     * Whether a scrub to `time` carves now: never behind the carved stock, which would restore
     * a checkpoint and carve on again at every step of a drag.
     */
    canFollowNow(time) {
      if (!this.surface || !this.timing) return true;
      const to = settled(this.timing.positionAt(Math.max(0, Math.min(time, this.timing.total))));
      return !before(to, this._carved.at);
    }

    /** Updates the cursor and lines during a scrub drag without carving. */
    seekPreview(time) {
      if (!this.timing) return;
      this.transport.seek(time);
      this._announce();
    }

    /** @param {number} move - the cursor goes to its start, paused */
    seekMove(move) {
      this.transport.seekMove(move);
      this._target();
      this._announce();
    }

    /** @param {number} speed - program seconds per real second */
    setSpeed(speed) {
      this.transport.setSpeed(speed);
    }

    /**
     * One frame of playback: the cursor moves dt real seconds on and the host gets it as the
     * carvers' target. Playback waits for the stock on show, LEAD_SECONDS of motion ahead of
     * it at most, as the latest batch reports it carved and meshed, but never goes back for it.
     * @returns {boolean} whether the cursor moved
     */
    tick(dt) {
      const from = this.transport.time;
      const moved = this.transport.tick(dt);
      if (moved && this.surface) {
        const limit = Math.max(
          from,
          this.timing.timeAt(this._carved.meshedAt) + LEAD_SECONDS * this.transport.speed,
        );
        this._ticks++;
        if (this._carved.busy && this.transport.time > limit) {
          this.transport.time = limit;
          this.transport.state = 'playing';
          this._held++;
        }
        this._target();
      }
      if (moved && dt > 0) {
        const rate = (this.transport.time - from) / dt;
        this._rate += (rate - this._rate) * Math.min(1, dt / RATE_SECONDS);
      }
      this._announce();
      return moved;
    }

    /**
     * Which tiles of a block stock the view shows, 1 by block number: the stock worker meshes
     * those first, and the others once quiet, as finals.
     * @param {Uint8Array} seen - the session's to keep
     */
    setView(seen) {
      if (this.surface) this.host?.post('view', { seen });
    }

    /**
     * Brings the stock to the cursor: the host gets it as the carvers' target, unless it has it
     * already. Stopped starts the stock over; any other state carves to the cursor.
     */
    _target() {
      if (!this.surface) return;
      const state = this.state;
      const at =
        state === 'stopped'
          ? START
          : this.timing.positionAt(this.transport.time, this._targetAt);
      const sent = this._sent;
      if (sent.state === state && sent.move === at.move && sent.f === at.f) return;
      sent.state = state;
      sent.move = at.move;
      sent.f = at.f;
      this.host.post('target', { position: at, state });
    }

    /**
     * Keeps one batch request out to the host. Each answer brings errors, the carvers to
     * replace, the triangles meshed since the last and how far the stock is carved; the next
     * request goes out with it, whatever this one held. A batch of a newer stock than the one on
     * show means the host started it over (on Stop, or back before the first checkpoint): the
     * tiles go flat again in place, so the view keeps its meshes and buffers.
     */
    _requestBatch() {
      const host = this.host;
      if (!host || this._batching === host) return;
      this._batching = host;
      const job = host.run('batch', { stockId: this._stockId });
      if (!job) {
        this._batching = null;
        if (SimulationWorkerClient.isStock(host)) this._recover();
        return;
      }
      job.then(
        (res) => {
          if (this._batching === host) this._batching = null;
          if (host !== this.host) return;
          try {
            if (!res.stale) {
              for (const { message, i18n } of res.errors) {
                this.onStockError?.(Object.assign(new Error(message), { i18n }));
              }
              for (const index of res.respawn) {
                SimulationWorkerClient.wireCarver(index, true);
              }
              for (const index of res.respawnMeshers) {
                SimulationWorkerClient.wireMesher(index, true);
              }
              if (this.surface && res.stockId >= this._stockId) {
                if (res.stockId > this._stockId) {
                  this._stockId = res.stockId;
                  this.surface.reset();
                }
                this._carved = { at: res.carvedAt, meshedAt: res.meshedAt, busy: res.busy };
                this.surface.apply(res);
                if (this.state !== 'playing') this.onStockPatch?.();
              }
            }
          } catch (err) {
            // A batch that cannot be applied is reported, and the stock keeps coming
            this.onStockError?.(err);
          }
          this._requestBatch();
        },
        (err) => {
          if (this._batching === host) this._batching = null;
          if (host !== this.host) return;
          // A stock worker that failed is replaced; a batch's own failure is reported
          if (!err.fatal && SimulationWorkerClient.isStock(host)) this._recover();
          else this.onStockError?.(err);
        },
      );
    }

    /**
     * The stock worker failed with a program open: a new one, or this thread once respawns are
     * spent, opens it again from its source, the latest context included, and the stock is
     * carved to the cursor anew.
     */
    async _recover() {
      if (this._recovering) return this._recovering;
      const source = this._source;
      if (!source) return;
      const failed = this.host;
      const reopen = async () => {
        try {
          const host = SimulationWorkerClient.replaceStock();
          const next = SimulationWorkerClient.isStock(host)
            ? 'a new one takes over'
            : 'this thread takes over';
          this.debug(`the stock worker failed: ${next}`);
          const gen = ++this._gen;
          const res = await this._open(host, gen, source.text, source.contextInput);
          if (gen !== this._gen || this.host !== failed || !res?.success) return;
          this._adopt(res, gen, host);
          this._target();
        } catch (err) {
          if (this.host === failed) this.onStockError?.(err);
        }
      };
      this._recovering = reopen();
      try {
        await this._recovering;
      } finally {
        this._recovering = null;
      }
    }

    _announce() {
      const state = this.state;
      if (state === this.announced) return;
      if (this.announced === 'playing' && this._ticks > 0) {
        this.debug(`playback waited for the stock in ${this._held} of ${this._ticks} frames`);
        this._held = 0;
        this._ticks = 0;
      }
      if (state === 'playing') this._rate = this.transport.speed;
      this.announced = state;
      this.onState?.(state);
    }

    // Reads

    get position() {
      return this.positionInto(null);
    }

    /**
     * Fills `out` (or a new object) with the current playback state, avoiding redundant
     * ToolpathProgram.pointAt evaluations and per-frame allocations.
     */
    positionInto(out) {
      const program = this.program;
      if (!program || program.count === 0) return null;
      const P = ROOT.ToolpathProgram;
      const { state, time } = this.transport;
      const timing = this.timing;
      const at = state === 'stopped' ? START : timing.positionAt(time, this._cursor);
      const { move, f } = at;
      const walker = this.walker;
      const turn = walker.turnAt(move, f);
      const target = out || {
        state,
        time,
        total: 0,
        move: 0,
        f: 0,
        line: 0,
        point: [0, 0, 0, 0],
        tip: [0, 0, 0],
        machine: [0, 0, 0],
        turn: 0,
        rapid: false,
        feed: 0,
        speed: 0,
        spindle: 0,
        tool: 0,
      };
      const point = P.pointAt(program, move, f, target.point);
      walker.place(point, turn, target.tip);
      target.machine[0] = point[0];
      target.machine[1] = walker.byY ? walker.cross : point[1];
      target.machine[2] = point[2];
      const kind = program.kind[move];
      const flags = program.flags[move];
      const rapid = kind === P.KIND.RAPID;
      const spin = flags & P.FLAG.SPINDLE ? program.speed[move] : 0;
      target.state = state;
      target.time = time;
      target.total = timing.total;
      target.move = move;
      target.f = f;
      target.line = program.line[move];
      target.turn = turn;
      target.rapid = rapid;
      target.feed = rapid ? this.context.limits.rapidFeed : P.feedRate(program, move);
      target.speed = timing.speedAt(move, time - timing.time[move]) * 60;
      target.spindle = flags & P.FLAG.REVERSE ? -spin : spin;
      target.tool = program.tool[move];
      return target;
    }

    debug(message, data = null) {
      DebugLog.log('SimulationSession', message, data);
    }
  }

  ROOT.SimulationSession = SimulationSession;
  ROOT.SimulationWorkerClient = SimulationWorkerClient;
})();