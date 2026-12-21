/*!
 * @file        simulation/simulation-host.js
 * @description Simulation hosts - what the program worker and the carver workers run, or the page itself without workers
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
  // The bytes the carvers' copies of the program may take between them
  const PROGRAM_BYTES = 134217728;
  // What a carver reads of the program: the columns walking and carving use
  const CARVED = ['kind', 'flags', 'x', 'y', 'z', 'a', 'tool', 'ref', 'arcs'];
  // ms a carver works before it answers: short while playing, so the next target is never far
  // behind; longer while playback stands still
  const CARVE_BUDGET = Object.freeze({ playing: 8, still: 30 });
  const MESH_BUDGET = 8; // ms of meshing between two looks at the messages waiting
  // ms a worker carver may stay silent, with neither an answer nor a heartbeat, before it
  // counts as stalled and the page replaces it: a dozen beats missed in a row
  const STALL_MS = 12 * ROOT.StockCarver.BEAT_MS;
  // ms between two batches that bring nothing but how far the carvers got: the page reads that
  // once a frame
  const PUBLISH_EVERY_MS = 16;
  // Bytes of previews on show past which finals come before previews: playback then waits for
  // the meshers, rather than the page holding ever more undecimated tiles
  const FINAL_BACKLOG = 67108864;
  // Bytes of finals kept for blocks that come back to a slice they had, on a replay or a scrub
  // back: those show again with no meshing
  const KEPT_BYTES = 67108864;
  const LOOKUP_MS = 2; // ms a pump spends looking quiet blocks up in the finals kept
  const { START, before, settled } = ROOT.ToolpathWalker;
  const { PAGE_SIDE } = ROOT.StockModel.CHANNELS;

  const cores = () => ROOT.navigator?.hardwareConcurrency || 2;

  /**
   * Workers that only mesh: one from four cores up; below, the stock worker meshes what the
   * carvers leave.
   */
  function mesherCount() {
    return cores() >= 4 ? 1 : 0;
  }

  /**
   * Carvers a program gets in workers: one per core left once the page, the stock worker, the
   * meshers and a core kept for the system have theirs, at least one.
   */
  function carverCount() {
    return Math.max(1, cores() - 3 - mesherCount());
  }

  function drawingBuffers(drawing, transfer) {
    for (const cls of drawing.classes) {
      transfer.push(cls.moves.buffer, cls.starts.buffer);
      for (const chunk of cls.chunks) {
        transfer.push(chunk.positions.buffer, chunk.blocks.buffer, chunk.supers.buffer);
      }
    }
  }

  function timingBuffers(timing, transfer) {
    for (const column of [timing.time, timing.length, timing.entry, timing.peak, timing.exit]) {
      transfer.push(column.buffer);
    }
  }

  // What a carver worker's jobs carry of this thread's config: the debug toggle, as the field
  // workers' jobs carry it
  const forwarded = () => ({ debug: { enabled: ROOT.CAMConfig.defaults.debug.enabled === true } });

  /**
   * The carvers of the open program and the stock they cut, as the stock worker runs them. The
   * page sends the cursor as a target; each carver carves its own rows toward the latest; their
   * patches go into the surface, the blocks they reach are meshed, and the page takes the
   * triangles in batches, with how far the stock is carved. A reply to a carve sent before the
   * epoch last moved is dropped.
   * Each carver is {index, client, inThread, active, programGen, busy, meshing, pending, at,
   * lost, timer, stalledAt, replacing}; a carver with no client is waiting for the page to
   * replace it, or was given up on. Each mesher is {index, mesher, client, meshing, timer}, a
   * worker that only meshes.
   * Meshing: a round's previews go to idle meshers, then to worker carvers with nothing to carve;
   * finals to idle meshers, and to idle carvers only while playback stands still or the previews
   * on show pass FINAL_BACKLOG. The stock worker meshes only where no mesher worker runs, its
   * finals on the same terms.
   */
  class StockControl {
    constructor() {
      this.carvers = [];
      this.program = null;
      this.walker = null; // over the program, in its frame: where the tool stands
      this.programGen = 0; // moves with each program, so a carver gets the columns once
      this.count = 0; // carvers the stock uses
      this.setup = null; // {frame, tools, stock} the carvers build their stock from
      this.surface = null;
      this.stockId = 0; // moves with each new surface; a batch names the one it is of
      this.epoch = 0;
      this.spacing = Infinity; // moves between two checkpoints, as the carvers space them
      this.furthest = { ...START }; // the latest target sent to the carvers
      this.state = 'stopped';
      this.position = { ...START };
      this.point = [0, 0, 0, 0];
      this.waiting = null; // the page's batch request, held until there is something to send
      this.changed = false; // the carved-at position moved since the last batch
      this.publishedAt = -Infinity; // when the last batch went out
      this.publishTimer = 0; // a batch held back to PUBLISH_EVERY_MS
      this.errors = [];
      this.respawn = new Set(); // carvers the page is to replace, by index
      this.meshers = [];
      this.respawnMeshers = new Set(); // meshers the page is to replace, by index
      // Finals kept for the stock `keptFor` describes: Stop, going back and reopening the same
      // stock keep them
      this.kept = null;
      this.keptFor = null;
      this.view = null; // the blocks the page's camera sees, 1 by number; null sees them all
      this.scheduled = false;
      this.wakeTimer = 0; // the pump for the next round or the next block to go quiet
      this.wakeAt = 0; // when that pump runs
      // Since the last run started or stopped: targets, patches and batches, and the edge's bytes
      this.stats = { since: performance.now(), targets: 0, patches: 0, batches: 0, edgeBytes: 0 };
      // A message to itself runs the next pump with no timer's clamping
      this.ticker = typeof MessageChannel === 'function' ? new MessageChannel() : null;
      if (this.ticker) this.ticker.port1.onmessage = () => this.pump();
    }

    /** The carvers the stock uses. */
    active() {
      return this.carvers.filter((carver) => carver?.active);
    }

    /**
     * A program and its stock, carved from the start.
     * @param {Object} setup - {frame, tools, stock}, as the carvers build their stock
     * @param {?Object} spec - StockModel.specOf's; null with no stock
     */
    open(program, walker, setup, spec) {
      this.program = program;
      this.walker = walker;
      this.programGen++;
      this.restock(setup, spec);
    }

    /**
     * A new stock from a new context, or none, carved from the start by as many carvers as the
     * page wired, within the memory their copies of the program may take, each with a band of
     * pages at least.
     */
    restock(setup, spec) {
      this.setup = setup;
      this.count = 0;
      if (spec) {
        const bytes = CARVED.reduce((sum, key) => sum + (this.program[key]?.byteLength ?? 0), 0);
        const copies = Math.floor(PROGRAM_BYTES / Math.max(bytes, 1));
        const bands = Math.ceil(spec.rows / PAGE_SIDE);
        this.count = Math.max(1, Math.min(this.carvers.length, copies, bands));
      }
      this.spacing = ROOT.StockCarver.spacing(this.program.count);
      // All a final depends on besides its slice
      const keptFor = spec
        ? JSON.stringify([
            spec.origin,
            spec.box,
            spec.blank,
            spec.aboutY,
            spec.cols,
            spec.rows,
            spec.eps,
          ])
        : this.keptFor;
      if (keptFor !== this.keptFor) {
        // Another stock: other blocks and slices, so the finals kept and the view go
        this.keptFor = keptFor;
        this.kept = new ROOT.StockFinals(KEPT_BYTES);
        this.view = null;
      }
      this.fresh(spec);
      for (const carver of this.carvers) {
        if (!carver) continue;
        carver.stalledAt = null;
        this.prepare(carver);
      }
    }

    /** A fresh surface for `spec`, or none; the carvers start over on it. */
    fresh(spec) {
      this.surface = spec ? new ROOT.StockSurface(spec, this.kept) : null;
      this.surface?.setView(this.view);
      this.stockId++;
      this.epoch++;
      this.furthest = { ...START };
      this.changed = true;
      this.schedule();
    }

    /** The blocks the page's camera sees, 1 by number, for this surface and the ones after it. */
    setView(seen) {
      this.view = seen;
      this.surface?.setView(seen);
      this.schedule();
    }

    /**
     * Brings a carver to the stock, at its start: the program's columns once per program, its
     * band and the setup each time. Carvers past the stock's count rest. A carve still out
     * answers with an older epoch, and is dropped.
     */
    prepare(carver) {
      carver.pending = null;
      carver.at = { ...START };
      carver.lost = false;
      carver.active = carver.index < this.count;
      if (!carver.client) {
        // One given up on for stalling gets a new worker with the new stock
        if (carver.active && !carver.replacing) this.replace(carver);
        return;
      }
      if (!carver.active) {
        // One the stock does not use lets go of the stock it holds
        if (carver.programGen !== 0) carver.client.post('close', {});
        carver.programGen = 0;
        return;
      }
      const band = { index: carver.index, count: this.count };
      if (carver.programGen === this.programGen) {
        this.order(carver, 'setup', { band, ...this.setup });
        return;
      }
      carver.programGen = this.programGen;
      const transfer = [];
      let program = this.program;
      if (!carver.inThread) {
        // A worker carver's copy of the columns it reads, their buffers moved to it
        const { count, start, rotaryWord } = this.program;
        program = { count, start, rotaryWord };
        for (const key of CARVED) {
          if (!this.program[key]) continue;
          program[key] = this.program[key].slice();
          transfer.push(program[key].buffer);
        }
      }
      this.order(carver, 'init', { program, band, ...this.setup }, transfer);
    }

    /** A job besides a carve. A carver that fails one carves nothing: its rows stay as they are. */
    order(carver, kind, payload, transfer = []) {
      const client = carver.client;
      client.run(kind, payload, transfer)?.catch((err) => {
        if (carver.client === client) this.lose(carver, err);
      });
    }

    /** The program closed: the carvers drop it, and the stock goes. */
    close() {
      for (const carver of this.carvers) {
        if (!carver) continue;
        clearTimeout(carver.timer);
        carver.active = false;
        carver.busy = false;
        carver.pending = null;
        carver.programGen = 0;
        carver.client?.post('close', {});
      }
      this.program = null;
      this.walker = null;
      this.setup = null;
      this.count = 0;
      this.fresh(null);
    }

    /**
     * A carver's channel from the page: a port to its worker, or none, and this thread carves
     * the band itself. A carver attached again, when the page replaces it, takes over its band
     * from the surface where the one before stopped.
     */
    attach(index, port) {
      const client = port
        ? new ROOT.WorkerClient(null, { label: `Carver ${index}`, port, fields: forwarded })
        : new ROOT.LocalClient(carverHost());
      let carver = this.carvers[index];
      if (!carver) {
        carver = this.carvers[index] = {
          index,
          client: null,
          inThread: false,
          active: false,
          programGen: 0,
          busy: false,
          meshing: false,
          pending: null,
          at: { ...START },
          lost: false,
          timer: 0,
          stalledAt: null,
          replacing: false,
        };
      }
      const old = carver.client;
      const resume = carver.active && this.surface ? { at: carver.at, to: carver.pending } : null;
      clearTimeout(carver.timer);
      carver.client = client;
      carver.inThread = !port;
      carver.programGen = 0;
      carver.busy = false;
      carver.meshing = false;
      carver.replacing = false;
      this.respawn.delete(index);
      old?.terminate(new Error(`Carver ${index} replaced`));
      if (!this.program) return;
      this.prepare(carver);
      if (!carver.active) return;
      if (resume) {
        const records = this.surface.cells.records(index, this.count);
        const transfer = [];
        if (!carver.inThread) {
          for (const [, h, n, w] of records) {
            transfer.push(h.buffer, n.buffer, w.buffer);
          }
        }
        this.order(carver, 'seed', { records, at: resume.at }, transfer);
        carver.at = resume.at;
      }
      carver.pending = resume?.to ?? (this.state === 'stopped' ? null : this.furthest);
      if (carver.pending) this.send(carver);
    }

    /**
     * A mesher's channel from the page: a port to its worker, or none where no worker would
     * start, and the meshing goes to the others. A mesher attached again replaces the one there.
     */
    attachMesher(index, port) {
      const old = this.meshers[index];
      if (old) clearTimeout(old.timer);
      old?.client?.terminate(new Error(`Mesher ${index} replaced`));
      this.respawnMeshers.delete(index);
      const label = `Mesher ${index}`;
      this.meshers[index] = port
        ? {
            index,
            mesher: true,
            client: new ROOT.WorkerClient(null, { label, port, fields: forwarded }),
            meshing: false,
            timer: 0,
          }
        : null;
      this.schedule();
    }

    /**
     * The page's cursor: carved to wherever playback stands, except stopped, which starts the
     * stock over. Targets that pile up while a carver works coalesce into the latest.
     */
    target(position, state) {
      if (state !== this.state && (state === 'playing' || this.state === 'playing')) {
        // A run starts or stops: the message rates of one that stopped, for the console
        const s = this.stats;
        const now = performance.now();
        if (this.state === 'playing') {
          const seconds = (now - s.since) / 1000;
          const rate = (count) => (count / seconds).toFixed(1);
          const edge = (s.edgeBytes / 1048576 / seconds).toFixed(2);
          this.debug(
            `${rate(s.targets)} targets, ${rate(s.patches)} patches and ` +
              `${rate(s.batches)} batches a second, ${edge} MB/s of edge`,
          );
        }
        this.stats = { since: now, targets: 0, patches: 0, batches: 0, edgeBytes: 0 };
      }
      this.stats.targets++;
      this.state = state;
      this.position = settled(position);
      if (!this.surface) return;
      const carvers = this.active();
      if (state === 'stopped') {
        for (const carver of carvers) carver.pending = null;
        if (carvers.some((carver) => carver.busy || before(START, carver.at))) this.restart('stop');
        return;
      }
      const to = this.position;
      if (before(to, this.furthest)) {
        // Back before the first checkpoint, every carver would send back each cell it cut
        if (to.move < this.spacing) {
          this.restart(`back to move ${to.move}, before the first checkpoint`);
        } else {
          this.debug(
            `carvers go back from move ${this.furthest.move} to ${to.move}, from a checkpoint`,
          );
          this.surface.rewind();
        }
      }
      this.furthest = to;
      for (const carver of carvers) {
        if (carver.lost) continue;
        // One standing there already has nothing to carve, and meshes meanwhile
        if (!carver.busy && !before(carver.at, to) && !before(to, carver.at)) {
          carver.pending = null;
          continue;
        }
        carver.pending = to;
        if (carver.client && !carver.busy) this.send(carver);
      }
      this.schedule();
    }

    /**
     * Every carver back to the start with nothing to send for it, on a fresh surface: on Stop,
     * and on going back before the first checkpoint.
     */
    restart(reason) {
      this.debug(`carvers restart: ${reason}`);
      this.fresh(this.surface.spec);
      for (const carver of this.active()) {
        carver.at = { ...START };
        carver.stalledAt = null;
        carver.client?.post('reset', {});
      }
    }

    /**
     * Sends a carver its pending target. Its reply sends the next one; out of budget, it goes on
     * to the same target unless a newer one came in. Carvers keep rows of their own, so their
     * patches land in any order.
     */
    send(carver) {
      const target = carver.pending;
      const client = carver.client;
      carver.pending = null;
      const budgetMs = this.state === 'playing' ? CARVE_BUDGET.playing : CARVE_BUDGET.still;
      // A worker carver beats while it carves: silence, not a long carve, means it stalled
      const beat = carver.inThread
        ? null
        : () => {
            if (carver.client === client) this.watch(carver, client);
          };
      const job = client.run('carve', { epoch: this.epoch, target, budgetMs }, [], beat);
      if (!job) {
        carver.pending = target;
        this.stalled(carver, 'its worker is gone');
        return;
      }
      carver.busy = true;
      if (!carver.inThread) this.watch(carver, client);
      job.then(
        (res) => {
          if (carver.client !== client) return;
          clearTimeout(carver.timer);
          carver.busy = false;
          this.changed = true;
          if (res.epoch === this.epoch && this.surface) {
            carver.at = res.at;
            if (res.spans) {
              this.surface.applyPatch(res.spans, res.h, res.n, res.w);
              this.stats.patches++;
            }
            if (!res.done && !carver.pending && this.state !== 'stopped') carver.pending = target;
          }
          if (carver.pending && carver.active && !carver.lost) this.send(carver);
          this.schedule();
        },
        (err) => {
          if (carver.client !== client) return;
          clearTimeout(carver.timer);
          carver.busy = false;
          if (err.fatal) {
            this.lose(carver, err);
            return;
          }
          carver.pending ??= target;
          this.stalled(carver, err.message);
        },
      );
    }

    /** Starts a worker's silence over: STALL_MS more without an answer or a beat. */
    watch(worker, client) {
      clearTimeout(worker.timer);
      worker.timer = setTimeout(() => {
        if (worker.client === client) this.silent(worker, 'no answer');
      }, STALL_MS);
    }

    /** A worker that stopped answering, or whose worker went: a carver or a mesher. */
    silent(worker, why) {
      if (worker.mesher) this.stalledMesher(worker, why);
      else this.stalled(worker, why);
    }

    /**
     * A carver that stopped answering, or whose worker went: the page replaces it, and the new
     * one takes over its band. Its position and target wait here for it. One that stalls again
     * with no move carved since the last time would stall for ever: it is lost instead.
     */
    stalled(carver, why) {
      const client = carver.client;
      if (!client) return;
      clearTimeout(carver.timer);
      carver.client = null;
      carver.busy = false;
      carver.meshing = false;
      client.terminate(new Error(`Carver ${carver.index} stalled`));
      if (carver.stalledAt && !before(carver.stalledAt, carver.at)) {
        const { index } = carver;
        const { move } = carver.at;
        const err = new Error(`Carver ${index} stalls at move ${move}`);
        err.i18n = { key: 'messages.stock.carverStalls', values: { index, move } };
        this.lose(carver, err);
        return;
      }
      carver.stalledAt = { ...carver.at };
      this.debug(`carver ${carver.index} stalled (${why}): the page replaces it`);
      this.replace(carver);
    }

    /** Asks the page, with the next batch, for a new worker for a carver. */
    replace(carver) {
      carver.replacing = true;
      this.respawn.add(carver.index);
      this.schedule();
    }

    /**
     * A mesher that stopped answering: its block goes back for another to take, and the page
     * replaces it with the next batch. Meanwhile the others mesh, or the stock worker.
     */
    stalledMesher(mesher, why) {
      const client = mesher.client;
      if (!client) return;
      clearTimeout(mesher.timer);
      mesher.client = null;
      mesher.meshing = false;
      client.terminate(new Error(`Mesher ${mesher.index} stalled`));
      this.debug(`mesher ${mesher.index} stalled (${why}): the page replaces it`);
      this.respawnMeshers.add(mesher.index);
      this.schedule();
    }

    /**
     * A carver that cannot carve: its rows stay as they are, and playback stops waiting for it.
     * The page hears of it once, as plain data it words: the message, and the descriptor a
     * known failure carries.
     */
    lose(carver, err) {
      if (carver.lost) return;
      clearTimeout(carver.timer);
      carver.lost = true;
      carver.busy = false;
      carver.pending = null;
      this.errors.push({ message: err.message || String(err), i18n: err.i18n ?? null });
      this.debug(`carver ${carver.index} lost: its rows stay as they are`);
      this.schedule();
    }

    /** How far the stock is carved: as far as the carver furthest behind. */
    carvedAt() {
      let at = null;
      for (const carver of this.active()) {
        if (!carver.lost && (!at || before(carver.at, at))) at = carver.at;
      }
      return at ?? START;
    }

    /** Where the tool stands at the latest target, in the surface's grid: meshing starts there. */
    near() {
      const { move, f } = this.position;
      if (!this.program || move >= this.program.count) return null;
      ROOT.ToolpathProgram.pointAt(this.program, move, f, this.point);
      return this.surface.placeOf(this.point, this.walker.turnAt(move, f));
    }

    schedule() {
      if (this.scheduled) return;
      this.scheduled = true;
      if (this.ticker) this.ticker.port2.postMessage(0);
      else setTimeout(() => this.pump(), 0);
    }

    /**
     * Opens a round when one may open, hands blocks to the idle meshers and carvers, meshes here
     * where no mesher worker runs, answers the page's batch request if there is news, and goes
     * on later: at once while this thread has blocks to mesh, otherwise when the next round may
     * open or the next block goes quiet.
     */
    pump() {
      this.scheduled = false;
      const surface = this.surface;
      if (surface) {
        const now = performance.now();
        if (surface.nextRoundIn(now) === 0) surface.openRound(this.near(), now, this.carvedAt());
        surface.fromKept(now, LOOKUP_MS);
        this.dispatch(now);
        const meshersUp = this.meshers.some((mesher) => mesher?.client);
        // Finals here only while playback stands still, or past the backlog: a final keeps the
        // messages waiting
        const finals = this.state !== 'playing' || surface.previewBytes > FINAL_BACKLOG;
        if (!meshersUp && surface.meshHere(MESH_BUDGET, finals)) {
          this.schedule();
        } else {
          const later = performance.now();
          this.wake(Math.min(surface.nextRoundIn(later), surface.nextQuietIn(later)));
        }
      }
      this.publish();
    }

    /** A pump in `ms`. One timer at a time: one set for later gives way to an earlier one. */
    wake(ms) {
      if (!Number.isFinite(ms)) return;
      if (ms <= 0) {
        this.schedule();
        return;
      }
      const at = performance.now() + ms;
      if (this.wakeTimer && this.wakeAt <= at) return;
      clearTimeout(this.wakeTimer);
      this.wakeAt = at;
      this.wakeTimer = setTimeout(() => {
        this.wakeTimer = 0;
        this.pump();
      }, ms);
    }

    /**
     * Hands blocks to the workers with nothing to do: the meshers first, then the worker carvers
     * with nothing to carve. Previews come first, unless the previews on show pass
     * FINAL_BACKLOG; a carver takes a final only then, or while playback stands still, so its
     * next carve waits for a preview at most.
     */
    dispatch(now) {
      const surface = this.surface;
      if (!surface) return;
      const finalsFirst = surface.previewBytes > FINAL_BACKLOG;
      const take = (finals) =>
        (finals && finalsFirst ? surface.takeFinal(now) : null) ??
        surface.takeJob() ??
        (finals ? surface.takeFinal(now) : null);
      for (const mesher of this.meshers) {
        if (!mesher?.client || mesher.meshing) continue;
        const taken = take(true);
        if (!taken) return;
        this.meshOn(mesher, taken);
      }
      const finals = this.state !== 'playing' || finalsFirst;
      for (const carver of this.carvers) {
        if (!carver || !carver.client || carver.inThread || carver.busy || carver.meshing) continue;
        if (carver.lost || carver.pending) continue;
        const taken = take(finals);
        if (!taken) return;
        this.meshOn(carver, taken);
      }
    }

    /**
     * One block meshed on a mesher or a carver. A mesher that fails on it leaves the block as it
     * is; a worker that goes hands the block back for another to take.
     */
    meshOn(worker, taken) {
      const client = worker.client;
      const surface = this.surface;
      const job = client.run('mesh', { job: taken.job });
      if (!job) {
        surface.requeue(taken);
        this.silent(worker, 'its worker is gone');
        return;
      }
      worker.meshing = true;
      this.watch(worker, client);
      const done = () => {
        if (worker.client !== client) return;
        worker.meshing = false;
        // A carve sent meanwhile is still out and keeps the silence timed
        if (!worker.busy) clearTimeout(worker.timer);
      };
      job.then(
        (res) => {
          done();
          if (surface === this.surface) {
            surface.finishJob(taken, res.mesh, worker.mesher ? 'mesher' : 'carver');
          }
          this.schedule();
        },
        (err) => {
          done();
          if (surface === this.surface) {
            if (err.fatal) surface.dropJob(taken);
            else surface.requeue(taken);
          }
          if (err.fatal) console.warn(`[StockMesher] block ${taken.number} failed:`, err);
          else if (worker.client === client) this.silent(worker, err.message);
          this.schedule();
        },
      );
    }

    /**
     * The page's request for the next batch, answered once there is news: at once when the
     * page's triangles are of another stock. A newer request answers an older one as stale.
     * @param {number} stockId - the stock the page's triangles are of
     * @returns {Promise<{result: Object, transfer: Transferable[]}>}
     */
    batch(stockId) {
      this.waiting?.resolve({ result: { stale: true } });
      return new Promise((resolve) => {
        this.waiting = { resolve, stockId };
        this.schedule();
      });
    }

    /**
     * Answers the page's batch request when there is news: blocks or an edge to send, errors,
     * carvers to replace, or a stock the page does not show. How far the carvers got goes out
     * alone once every PUBLISH_EVERY_MS at most.
     */
    publish() {
      const waiting = this.waiting;
      if (!waiting) return;
      const fresh = waiting.stockId !== this.stockId;
      const news =
        fresh ||
        this.errors.length > 0 ||
        this.respawn.size > 0 ||
        this.respawnMeshers.size > 0 ||
        !!this.surface?.hasBatch();
      if (!news) {
        if (!this.changed) return;
        const wait = this.publishedAt + PUBLISH_EVERY_MS - performance.now();
        if (wait > 0) {
          this.publishTimer ||= setTimeout(() => {
            this.publishTimer = 0;
            this.publish();
          }, wait);
          return;
        }
      }
      clearTimeout(this.publishTimer);
      this.publishTimer = 0;
      const transfer = [];
      const { blocks, edge } = this.surface?.takeBatch(transfer) ?? { blocks: [], edge: null };
      const carvedAt = this.carvedAt();
      const meshing = this.surface?.busy() ?? false;
      const result = {
        stockId: this.stockId,
        carvedAt,
        // How far the triangles sent so far show the stock carved: playback waits for this
        meshedAt: meshing ? this.surface.meshedAt : carvedAt,
        busy: meshing || this.active().some((carver) => carver.busy),
        blocks,
        edge,
        respawn: [...this.respawn],
        respawnMeshers: [...this.respawnMeshers],
        errors: this.errors,
      };
      this.waiting = null;
      this.changed = false;
      this.errors = [];
      this.respawn.clear();
      this.respawnMeshers.clear();
      this.publishedAt = performance.now();
      this.stats.batches++;
      if (edge) this.stats.edgeBytes += edge.positions.byteLength;
      waiting.resolve({ result, transfer });
    }

    debug(message, data = null) {
      DebugLog.log('StockControl', message, data);
    }
  }

  /**
   * The stock worker's side of a simulation: parses a program, resolves its context and builds
   * the drawing, the timing and the stock's shape, keeps what a new context rebuilds from, and
   * runs the carvers and the meshing for the stock (StockControl). handle(kind, data) answers
   * {result, transfer}, or a promise of it: a worker posts the result and moves the buffers in
   * transfer; the page takes the result as it is.
   */
  function stockHost() {
    const state = { gen: 0, program: null, classes: null, context: null, origin: [0, 0, 0] };
    const control = new StockControl();
    /**
     * The context's stock as a surface needs it, or null with none. Measured, not built: the
     * carvers build their own.
     */
    const stockSpec = () => {
      const spec = state.context.stock;
      if (!ROOT.StockModel.valid(spec)) return null;
      // The detail's tolerance goes with it: tiles and the page's flat ones mesh to the same
      const measured = ROOT.StockModel.measure(spec);
      return { ...ROOT.StockModel.specOf(measured, state.origin), eps: spec.eps };
    };
    const setupOf = (context) => ({
      frame: context.frame,
      tools: context.tools,
      stock: context.stock,
    });
    /** @param {{gen: number, text: string, contextInput: Object}} data */
    const open = ({ gen, text, contextInput }) => {
      const parsed = new ROOT.GCodeParser().parse(text);
      if (!parsed.success) {
        return {
          result: { gen, success: false, errors: parsed.errors, warnings: parsed.warnings },
        };
      }
      const P = ROOT.ToolpathProgram;
      const program = parsed.program;
      const classes = P.classify(program);
      const context = ROOT.ToolpathContext.resolve(program, contextInput);
      // The columns walking, timing and context read stay here; the page alone reads the rest
      state.program = { ...program, lineStart: null, comments: null, line: null };
      // One walker draws the program and finds where the tool stands, for meshing near it first
      const walker = new ROOT.ToolpathWalker(state.program, { frame: context.frame });
      const drawing = walker.buffers(classes);
      const timing = ROOT.ToolpathTiming.plan(program, context.limits);
      state.gen = gen;
      state.classes = classes;
      state.context = context;
      state.origin = drawing.origin;
      const spec = stockSpec();
      control.open(state.program, walker, setupOf(context), spec);
      // classes stay here for a redraw: the page gets a copy
      const sent = classes.slice();
      const transfer = [
        sent.buffer,
        program.lineStart.buffer,
        program.comments.buffer,
        program.line.buffer,
      ];
      drawingBuffers(drawing, transfer);
      timingBuffers(timing, transfer);
      const result = {
        gen,
        success: true,
        warnings: parsed.warnings,
        program,
        classes: sent,
        context,
        drawing,
        timing,
        stockSpec: spec,
        stockId: control.stockId,
      };
      return { result, transfer };
    };
    /**
     * A new context for the open program: rebuilds only what it changes. Solid and see-through
     * cut the same stock, of any material: only turning it on or off rebuilds it.
     * @param {{gen: number, contextInput: Object}} data
     */
    const changeContext = ({ gen, contextInput }) => {
      if (gen !== state.gen || !state.program) return { result: { gen, stale: true } };
      const same = (p, q) => JSON.stringify(p) === JSON.stringify(q);
      const shape = (stock) => ({
        ...stock,
        mode: stock.mode === 'off' ? 'off' : 'on',
        material: null,
      });
      const last = state.context;
      const next = ROOT.ToolpathContext.resolve(state.program, contextInput);
      const frameChanged = !same(last.frame, next.frame);
      const limitsChanged = !same(last.limits, next.limits);
      const toolsChanged = !same(last.tools, next.tools);
      const stockChanged =
        frameChanged || toolsChanged || !same(shape(last.stock), shape(next.stock));
      state.context = next;
      const transfer = [];
      let drawing = null,
        timing = null,
        spec = null;
      if (frameChanged) {
        control.walker = new ROOT.ToolpathWalker(state.program, { frame: next.frame });
        drawing = control.walker.buffers(state.classes);
        state.origin = drawing.origin;
        drawingBuffers(drawing, transfer);
      }
      if (limitsChanged) {
        timing = ROOT.ToolpathTiming.plan(state.program, next.limits);
        timingBuffers(timing, transfer);
      }
      if (stockChanged) {
        spec = stockSpec();
        control.restock(setupOf(next), spec);
      }
      const result = {
        gen,
        context: next,
        frameChanged,
        limitsChanged,
        toolsChanged,
        stockChanged,
        drawing,
        timing,
        stockSpec: spec,
        stockId: control.stockId,
      };
      return { result, transfer };
    };
    return {
      handle(kind, data) {
        switch (kind) {
          case 'open':
            return open(data);
          case 'context':
            return changeContext(data);
          case 'close':
            state.gen = data.gen;
            state.program = null;
            state.classes = null;
            state.context = null;
            control.close();
            return { result: { gen: data.gen } };
          // A carver's channel: a port to its worker, or none to carve here
          case 'attach':
            control.attach(data.index, data.port ?? null);
            return { result: {} };
          // A mesher's channel: a port to its worker, or none where it would not start
          case 'mesher':
            control.attachMesher(data.index, data.port ?? null);
            return { result: {} };
          // The blocks the page's camera sees
          case 'view':
            control.setView(data.seen ?? null);
            return { result: {} };
          case 'target':
            control.target(data.position, data.state);
            return { result: {} };
          case 'batch':
            return control.batch(data.stockId);
          default:
            throw new Error(`simulation-host: unknown stock job '${kind}'`);
        }
      },
    };
  }

  /**
   * One carver: a StockCarver over its share of the stock's rows, carved from the program start.
   * handle(kind, data) answers as stockHost's does.
   */
  function carverHost() {
    const state = { program: null, band: null, carver: null };
    /**
     * A stock for the program as the context sets it up, carved from the start: the frame the
     * walker turns in, the tools, the stock and this carver's band of it.
     */
    const setup = ({ frame, tools, stock, band }) => {
      // Cleared first, so a setup that throws leaves no carver of the previous stock to carve on
      state.carver = null;
      if (band) state.band = band;
      if (!ROOT.StockModel.valid(stock)) return;
      const walker = new ROOT.ToolpathWalker(state.program, { frame });
      const profiles = tools.map((tool) => ROOT.ToolProfile.fromTool(tool));
      const model = new ROOT.StockModel(state.program, stock, profiles, { band: state.band });
      state.carver = new ROOT.StockCarver(walker, model, state.band.count);
    };
    return {
      /** @param {?Function} [beat] - a worker's heartbeat for the job in hand */
      handle(kind, data, beat = null) {
        switch (kind) {
          // A new program: the columns walking reads and this carver's rows
          case 'init':
            state.program = data.program;
            setup(data);
            return { result: {} };
          case 'setup':
            setup(data);
            return { result: {} };
          case 'mesh': {
            // A block of the stock worker's round: needs nothing of this carver's own stock
            const mesh = ROOT.StockMesher.mesh(data.job);
            const transfer = [mesh.positions.buffer, mesh.normals.buffer, mesh.index.buffer];
            return { result: { mesh }, transfer };
          }
          case 'carve': {
            const { at, done, patch } = state.carver.carveTo(data.target, data.budgetMs, beat);
            const result = {
              epoch: data.epoch,
              at,
              done,
              spans: patch?.spans ?? null,
              h: patch?.h ?? null,
              n: patch?.n ?? null,
              w: patch?.w ?? null,
            };
            const transfer = patch
              ? [patch.spans.buffer, patch.h.buffer, patch.n.buffer, patch.w.buffer]
              : [];
            return { result, transfer };
          }
          // A fresh surface in the stock worker: back to the start, nothing to send
          case 'reset':
            state.carver?.restart();
            return { result: {} };
          // This band as the stock worker keeps it, from a carver that stopped
          case 'seed':
            state.carver?.seed(data.records, data.at);
            return { result: {} };
          case 'close':
            state.program = null;
            state.carver = null;
            return { result: {} };
          default:
            throw new Error(`simulation-host: unknown carver job '${kind}'`);
        }
      },
    };
  }

  ROOT.SimulationHost = Object.freeze({
    stock: stockHost,
    carver: carverHost,
    carverCount,
    mesherCount,
  });
})();