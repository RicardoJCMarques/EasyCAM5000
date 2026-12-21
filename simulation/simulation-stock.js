/*!
 * @file        simulation/simulation-stock.js
 * @description Stock for material removal - a block's grid of top heights or a rotary blank's grid of radii, carved by each move's tool as playback sweeps it, with copy-on-write checkpoints for seeking back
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
  const TWO_PI = Math.PI * 2;
  const STAMP_STEP = 0.5; // tool positions per cell along a path, as a share of a cell: no cell is passed over
  const MIN_ROWS = 8; // angular rows of a blank, however short it is
  const MIN_CELL = 0.01; // mm: the finest cell, whatever the detail; no tool cuts a finer feature
  // Stock snapshots for seeking back: memory budget, most kept, fewest moves between two
  const CHECKPOINTS = Object.freeze({ bytes: 134217728, most: 64, minSpacing: 2000 });
  // Moves between two looks at the clock in a budgeted carve, at most. The slice starts at one
  // move, doubles while it takes under a sixteenth of the budget, and shrinks to fit a quarter of
  // it when it takes more: a carve overruns its budget by about one move, short moves read the
  // clock rarely
  const SLICE_MOST = 256;
  const BEAT_MS = 250; // ms between two heartbeats of a carve still at work
  const ENTRY_TOLERANCE = 1e-4; // mm: where a ray's meeting with a curved tip counts as found
  // Pages of PAGE_SIDE x PAGE_SIDE cells: the unit of storage, checkpoints and carver bands
  const PAGE_SHIFT = 6;
  const PAGE_SIDE = 1 << PAGE_SHIFT;
  const PAGE_MASK = PAGE_SIDE - 1;
  const PAGE_CELLS = PAGE_SIDE * PAGE_SIDE;
  const RECORD_BYTES = PAGE_CELLS * (4 + 4 + 2); // a page record's h, n and w
  const N_SCALE = 32767; // a normal component of 1
  const W_SCALE = 127; // a wall vector component of one cell
  const NO_WALL = -128;

  const { START, before, settled } = ROOT.ToolpathWalker;

  /*
   * Every cell carries three channels, written together by the cut that changes it:
   *  h - height: a block's Z, a blank's radius, mm.
   *  n - the surface normal's two components across the grid, times N_SCALE: a block's (x, y),
   *      a blank's (along the axis, round it toward +θ). The component out of the stock is
   *      positive and follows from them. (0, 0) on uncut stock and flat floors.
   *  w - on material standing within a cell of the tool's vertical side, which a tool cuts with
   *      wherever it goes deeper than its profile's rim (a flat end mill at any depth), the
   *      vector from the cell's centre to the side's nearest point, per axis in 1/W_SCALE of a
   *      cell: a block's (x, y); a blank's (along the axis, round it at the cell's own radius).
   *      NO_WALL in both components when none. A cell lowered by a move that cuts walls drops
   *      it; any other move leaves it, as the wall below it still stands wherever the cell
   *      stays above the floor beyond.
   */

  /**
   * The cells changed since the last take: a span of columns in each row, rows counted round
   * the grid, so a blank's changed rows can run on past its seam (row 0).
   */
  class DirtyCells {
    constructor(rows) {
      this.first = new Int32Array(rows).fill(0x7fffffff);
      this.last = new Int32Array(rows).fill(-1);
      this.any = false;
    }

    /** Columns c0..c1 of rows r0..r1. */
    add(c0, c1, r0, r1) {
      const { first, last } = this;
      const rows = first.length;
      let r = ((r0 % rows) + rows) % rows;
      for (let k = Math.min(r1 - r0 + 1, rows); k > 0; k--) {
        if (c0 < first[r]) first[r] = c0;
        if (c1 > last[r]) last[r] = c1;
        if (++r === rows) r = 0;
      }
      this.any = true;
    }

    /**
     * The changes since the last call, cleared for the next round.
     * @returns {?number[]} [row, first column, last column] for each changed row, in row order;
     * null when nothing changed
     */
    take() {
      if (!this.any) return null;
      const { first, last } = this;
      const spans = [];
      for (let r = 0; r < last.length; r++) {
        if (last[r] < 0) continue;
        spans.push(r, first[r], last[r]);
        first[r] = 0x7fffffff;
        last[r] = -1;
      }
      this.any = false;
      return spans;
    }
  }

  /** Cell i the same in records a and b, a missing record holding an uncut cell `fill` high. */
  function sameCell(a, b, i, fill) {
    if ((a ? a.h[i] : fill) !== (b ? b.h[i] : fill)) return false;
    const j = i * 2;
    if ((a ? a.n[j] : 0) !== (b ? b.n[j] : 0)) return false;
    if ((a ? a.n[j + 1] : 0) !== (b ? b.n[j + 1] : 0)) return false;
    if ((a ? a.w[j] : NO_WALL) !== (b ? b.w[j] : NO_WALL)) return false;
    return (a ? a.w[j + 1] : NO_WALL) === (b ? b.w[j + 1] : NO_WALL);
  }

  /**
   * Storage both grids share, and the stock worker's surface with them. Cells live in page
   * records made on a page's first write, so a carver holds only the pages of its own rows that
   * a cut has reached; an uncut page reads from `uncut`. A snapshot (a checkpoint) is the list
   * of records at the time: a record a snapshot holds is copied before the next write to it, so
   * every channel is saved and restored together. Hot loops read a page's record once per run of
   * columns across it, and call writable() only when the record is missing or shared.
   */
  class StockPages {
    /**
     * @param {number} fill - an uncut cell's height
     * @param {?{index: number, count: number}} band - the carver's share of the rows
     */
    constructor(cols, rows, fill, band) {
      this.cols = cols;
      this.rows = rows;
      this.pageCols = Math.ceil(cols / PAGE_SIDE);
      this.pages = new Array(this.pageCols * Math.ceil(rows / PAGE_SIDE)).fill(null);
      this.shared = new Uint8Array(this.pages.length); // 1: a snapshot holds the record too
      this.fill = Math.fround(fill);
      this.uncut = new Float32Array(PAGE_CELLS).fill(this.fill);
      // The carver's rows: stripes a page tall, dealt round the carvers in turn, so a tool's
      // footprint spreads over several carvers and no two write the same row; null keeps them all
      this.own = null;
      if (band && band.count > 1) {
        this.own = new Uint8Array(rows);
        for (let r = 0; r < rows; r++) {
          this.own[r] = Math.floor(r / PAGE_SIDE) % band.count === band.index ? 1 : 0;
        }
      }
      this.dirty = new DirtyCells(rows);
    }

    /** Page p's record made, or copied from the snapshot holding it, ready to write. */
    writable(p) {
      const from = this.pages[p];
      const record = from
        ? { h: from.h.slice(), n: from.n.slice(), w: from.w.slice() }
        : {
            h: this.uncut.slice(),
            n: new Int16Array(PAGE_CELLS * 2),
            w: new Int8Array(PAGE_CELLS * 2).fill(NO_WALL),
          };
      this.pages[p] = record;
      this.shared[p] = 0;
      return record;
    }

    /** byteLength counts the records this checkpoint is the first to hold. */
    snapshot() {
      const { pages, shared } = this;
      let fresh = 0;
      for (let p = 0; p < pages.length; p++) {
        if (!pages[p] || shared[p]) continue;
        shared[p] = 1;
        fresh++;
      }
      return { pages: pages.slice(), byteLength: fresh * RECORD_BYTES + pages.length * 8 };
    }

    /**
     * The cells as a checkpoint holds them, or uncut with none, marking only the cells that
     * differ, so a seek back leaves untouched tiles alone.
     */
    restore(state) {
      const target = state ? state.pages : null;
      const { pages, shared, pageCols, cols, rows, fill } = this;
      for (let p = 0; p < pages.length; p++) {
        const from = pages[p],
          next = target ? target[p] : null;
        if (from === next) continue;
        const pr = Math.floor(p / pageCols);
        const r0 = pr << PAGE_SHIFT,
          c0 = (p - pr * pageCols) << PAGE_SHIFT;
        const height = Math.min(PAGE_SIDE, rows - r0),
          width = Math.min(PAGE_SIDE, cols - c0);
        for (let dr = 0; dr < height; dr++) {
          const base = dr << PAGE_SHIFT;
          let first = -1,
            last = -1;
          for (let dc = 0; dc < width; dc++) {
            if (sameCell(from, next, base + dc, fill)) continue;
            if (first < 0) first = c0 + dc;
            last = c0 + dc;
          }
          if (first >= 0) this.dirty.add(first, last, r0 + dr, r0 + dr);
        }
        pages[p] = next;
        shared[p] = next ? 1 : 0;
      }
    }

    reset() {
      this.restore(null);
    }

    /**
     * The cells of `spans`, every channel, in span order.
     * @param {?number[]} spans - dirty.take()'s
     * @returns {?{spans: Int32Array, h: Float32Array, n: Int16Array, w: Int8Array}} null when
     * nothing changed
     */
    pack(spans) {
      if (!spans) return null;
      let total = 0;
      for (let k = 0; k < spans.length; k += 3) total += spans[k + 2] - spans[k + 1] + 1;
      const h = new Float32Array(total);
      const n = new Int16Array(total * 2);
      const w = new Int8Array(total * 2).fill(NO_WALL);
      const { pages, pageCols, fill } = this;
      let at = 0;
      for (let k = 0; k < spans.length; k += 3) {
        const r = spans[k],
          c1 = spans[k + 2];
        const pageRow = (r >> PAGE_SHIFT) * pageCols,
          rowOff = (r & PAGE_MASK) << PAGE_SHIFT;
        for (let cs = spans[k + 1], ce = 0; cs <= c1; cs = ce + 1) {
          ce = Math.min(c1, cs | PAGE_MASK);
          const count = ce - cs + 1;
          const record = pages[pageRow + (cs >> PAGE_SHIFT)];
          if (record === null) {
            h.fill(fill, at, at + count);
          } else {
            const i = rowOff | (cs & PAGE_MASK);
            h.set(record.h.subarray(i, i + count), at);
            n.set(record.n.subarray(i * 2, (i + count) * 2), at * 2);
            w.set(record.w.subarray(i * 2, (i + count) * 2), at * 2);
          }
          at += count;
        }
      }
      return { spans: Int32Array.from(spans), h, n, w };
    }

    /**
     * A patch's cells written in, every channel: pack's inverse, for a reader that keeps the
     * carvers' cells. Marks nothing dirty.
     * @param {Int32Array} spans - [row, first column, last column] per changed row
     */
    unpack(spans, h, n, w) {
      const { pages, shared, pageCols } = this;
      let at = 0;
      for (let k = 0; k < spans.length; k += 3) {
        const r = spans[k],
          c1 = spans[k + 2];
        const pageRow = (r >> PAGE_SHIFT) * pageCols,
          rowOff = (r & PAGE_MASK) << PAGE_SHIFT;
        for (let cs = spans[k + 1], ce = 0; cs <= c1; cs = ce + 1) {
          ce = Math.min(c1, cs | PAGE_MASK);
          const count = ce - cs + 1;
          const p = pageRow + (cs >> PAGE_SHIFT);
          const record = pages[p] === null || shared[p] !== 0 ? this.writable(p) : pages[p];
          const i = rowOff | (cs & PAGE_MASK);
          record.h.set(h.subarray(at, at + count), i);
          record.n.set(n.subarray(at * 2, (at + count) * 2), i * 2);
          record.w.set(w.subarray(at * 2, (at + count) * 2), i * 2);
          at += count;
        }
      }
    }

    /**
     * Lets go of a snapshot nothing keeps any more: the pages still holding its records take
     * writes in place again. Only with no other snapshot alive.
     */
    thaw(state) {
      const { pages, shared } = this;
      for (let p = 0; p < pages.length; p++) {
        if (shared[p] !== 0 && pages[p] === state.pages[p]) shared[p] = 0;
      }
    }

    /**
     * Copies of the records of band `index` of `count`, for a carver that takes the band over.
     * @returns {Array[]} [page, h, n, w] for each page a cut has reached
     */
    records(index, count) {
      const { pages, pageCols } = this;
      const out = [];
      for (let p = 0; p < pages.length; p++) {
        const record = pages[p];
        if (record === null || Math.floor(p / pageCols) % count !== index) continue;
        out.push([p, record.h.slice(), record.n.slice(), record.w.slice()]);
      }
      return out;
    }

    /** Records as records() gives them, taken as this grid's own. */
    adopt(records) {
      for (const [p, h, n, w] of records) {
        this.pages[p] = { h, n, w };
        this.shared[p] = 0;
      }
    }
  }

  // Truncated on store, at most one part in N_SCALE short: rounding measured a fifth of a sweep
  function putNormal(n, i, na, nb) {
    n[i * 2] = na * N_SCALE;
    n[i * 2 + 1] = nb * N_SCALE;
  }

  // nearerWall's answer: the wall vector to write, in 1/W_SCALE of a cell
  let wallA = 0;
  let wallB = 0;

  /**
   * Whether a wall (va, vb) mm from cell i is nearer than the one the cell notes, if any; when it
   * is, wallA and wallB hold it as written. Quantized, the same wall reads as not nearer.
   * @param {?Int8Array} w - the cell's page's w channel; null notes no wall
   * @param {number} cellA - mm across a cell along va
   * @param {number} cellB - mm across a cell along vb
   */
  function nearerWall(w, i, va, vb, cellA, cellB) {
    const j = i * 2;
    if (w !== null && w[j] !== NO_WALL) {
      const ma = (w[j] / W_SCALE) * cellA,
        mb = (w[j + 1] / W_SCALE) * cellB;
      if (ma * ma + mb * mb <= va * va + vb * vb) return false;
    }
    const qa = Math.max(-W_SCALE, Math.min(W_SCALE, Math.round((va / cellA) * W_SCALE)));
    const qb = Math.max(-W_SCALE, Math.min(W_SCALE, Math.round((vb / cellB) * W_SCALE)));
    if (w !== null && w[j] === qa && w[j + 1] === qb) return false;
    wallA = qa;
    wallB = qb;
    return true;
  }

  // Exact slopes, by profile: the radii where h(d) changes formula, a ball's radius, a cone's
  // flank slope, a bull nose's torus.
  const SLOPES = new WeakMap();
  const FAST_PROFILES = new WeakMap();

  /**
   * Pre-extracted parameters for inline height evaluation from squared distance d2, avoiding
   * per-cell Math.sqrt and closure calls. rim is the profile's height at its full radius, where
   * a tool cut deeper stands a vertical wall; tilt a cone's flank normal's sine.
   */
  function fastProfile(tool) {
    let fast = FAST_PROFILES.get(tool);
    if (fast) return fast;
    const r = tool.kernelRadius;
    const p = tool.params || {};
    switch (tool.shape) {
      case 'flat':
        fast = { kind: 0, rim: 0, tool };
        break;
      case 'ball':
        fast = { kind: 1, r, r2: r * r, rim: r, tool };
        break;
      case 'bull': {
        const rc = p.cornerRadius ?? 0;
        const fs = r - rc;
        fast = { kind: 2, r, r2: r * r, rc, rc2: rc * rc, fs, fs2: fs * fs, rim: rc, tool };
        break;
      }
      case 'vbit': {
        const tipR = Math.max(0, (p.tipDiameter ?? 0) / 2);
        const slope = 1 / Math.tan((((p.angleDeg ?? 90) / 2) * Math.PI) / 180);
        const top = (r - tipR) * slope;
        fast = {
          kind: 3,
          r,
          r2: r * r,
          tipR,
          tipR2: tipR * tipR,
          slope,
          top,
          rim: top,
          tilt: slope / Math.sqrt(1 + slope * slope),
          tool,
        };
        break;
      }
      case 'taperedBall': {
        const tipR = (p.tipDiameter ?? 0) / 2;
        const alpha = ((p.angleDeg ?? 10) * Math.PI) / 180;
        const dT = tipR * Math.cos(alpha);
        const hT = tipR * (1 - Math.sin(alpha));
        const slope = 1 / Math.tan(alpha);
        const top = hT + (r - dT) * slope;
        fast = {
          kind: 4,
          r,
          r2: r * r,
          tipR,
          tipR2: tipR * tipR,
          dT,
          dT2: dT * dT,
          hT,
          slope,
          top,
          rim: top,
          tilt: slope / Math.sqrt(1 + slope * slope),
          tool,
        };
        break;
      }
      default:
        fast = { kind: 5, rim: tool.h(r), tool };
        break;
    }
    FAST_PROFILES.set(tool, fast);
    return fast;
  }

  function heightAtD2(fast, d2) {
    switch (fast.kind) {
      case 0:
        return 0;
      case 1:
        return d2 >= fast.r2 ? fast.r : fast.r - Math.sqrt(fast.r2 - d2);
      case 2: {
        if (d2 <= fast.fs2) return 0;
        if (d2 >= fast.r2) return fast.rc;
        const e = Math.sqrt(d2) - fast.fs;
        return fast.rc - Math.sqrt(Math.max(0, fast.rc2 - e * e));
      }
      case 3:
        if (d2 <= fast.tipR2) return 0;
        return d2 >= fast.r2 ? fast.top : (Math.sqrt(d2) - fast.tipR) * fast.slope;
      case 4:
        if (d2 <= fast.dT2) return fast.tipR - Math.sqrt(Math.max(0, fast.tipR2 - d2));
        return d2 >= fast.r2 ? fast.top : fast.hT + (Math.sqrt(d2) - fast.dT) * fast.slope;
      default:
        return fast.tool.h(Math.sqrt(d2));
    }
  }

  /**
   * The tool's surface slope at squared distance d2 from its axis, as the sine of its angle from
   * the tip plane over d: an offset (dx, dy) from the axis times this, negated, is the surface
   * normal's component across the grid. Flat past the full radius, where a tool finer than a
   * cell is widened.
   */
  function tiltOver(fast, d2) {
    switch (fast.kind) {
      case 0:
        return 0;
      case 1:
        return d2 >= fast.r2 ? 0 : 1 / fast.r;
      case 2: {
        if (d2 <= fast.fs2 || d2 >= fast.r2) return 0;
        const d = Math.sqrt(d2);
        return Math.min(1, (d - fast.fs) / fast.rc) / d;
      }
      case 3:
        return d2 <= fast.tipR2 || d2 >= fast.r2 ? 0 : fast.tilt / Math.sqrt(d2);
      case 4:
        if (d2 >= fast.r2) return 0;
        return d2 <= fast.dT2 ? 1 / fast.tipR : fast.tilt / Math.sqrt(d2);
      default: {
        const d = Math.sqrt(d2);
        if (d === 0) return 0;
        const step = Math.max(1e-6, d * 1e-3);
        const from = Math.max(0, d - step);
        const slope = (fast.tool.h(d + step) - fast.tool.h(from)) / (d + step - from);
        return slope / Math.sqrt(1 + slope * slope) / d;
      }
    }
  }

  /** @returns {?{kinks: number[], ball: number, slope: number, torusFs: number, torusRc: number}} */
  function slopeShape(tool) {
    let shape = SLOPES.get(tool);
    if (shape !== undefined) return shape;
    // fastProfile's coefficients, so both read the profile with one set of defaults
    const fast = fastProfile(tool);
    const kernel = tool.kernelRadius;
    shape = null;
    if (fast.kind === 0) {
      shape = { kinks: [], ball: 0, slope: 0, torusFs: 0, torusRc: 0 };
    } else if (fast.kind === 1) {
      shape = { kinks: [kernel], ball: kernel, slope: 0, torusFs: 0, torusRc: 0 };
    } else if (fast.kind === 2) {
      shape = { kinks: [fast.fs, kernel], ball: 0, slope: 0, torusFs: fast.fs, torusRc: fast.rc };
    } else if (fast.kind === 3) {
      const kinks = fast.tipR > 0 ? [fast.tipR, kernel] : [kernel];
      shape = { kinks, ball: 0, slope: fast.slope, torusFs: 0, torusRc: 0 };
    } else if (fast.kind === 4) {
      shape = {
        kinks: [fast.dT, kernel],
        ball: fast.tipR,
        slope: fast.slope,
        torusFs: 0,
        torusRc: 0,
      };
    }
    SLOPES.set(tool, shape);
    return shape;
  }

  /**
   * The tool's tip height over a cell when it stands at share t of a move: e2 is the squared
   * distance from the cell to the move's line, near the share nearest the cell.
   */
  function standAt(fast, z1, dz, e2, length2, near, t) {
    const s = t - near;
    return z1 + dz * t + heightAtD2(fast, e2 + length2 * s * s);
  }

  // lowestOnSlope's second answer: the share of the move where the tool stands lowest
  let lowestShare = 0;

  /**
   * The lowest the tool stands over a cell along a sloped move, between shares ta and tb; the
   * share where it does goes to lowestShare, for the normal there. The height along the move is
   * convex on each piece of the profile, so the lowest is at either end, at a kink, or where a
   * curved piece levels off.
   */
  function lowestOnSlope(fast, shape, z1, dz, e2, length2, length, near, ta, tb) {
    let low = standAt(fast, z1, dz, e2, length2, near, ta),
      share = ta;
    let t = tb,
      height = standAt(fast, z1, dz, e2, length2, near, t);
    if (height < low) {
      low = height;
      share = t;
    }
    for (let k = 0; k < shape.kinks.length; k++) {
      const radius = shape.kinks[k];
      if (radius * radius <= e2) continue;
      const s = Math.sqrt((radius * radius - e2) / length2);
      t = near - s;
      if (t > ta && t < tb) {
        height = standAt(fast, z1, dz, e2, length2, near, t);
        if (height < low) {
          low = height;
          share = t;
        }
      }
      t = near + s;
      if (t > ta && t < tb) {
        height = standAt(fast, z1, dz, e2, length2, near, t);
        if (height < low) {
          low = height;
          share = t;
        }
      }
    }
    if (shape.ball * shape.ball > e2) {
      t =
        near +
        (-dz * Math.sqrt(shape.ball * shape.ball - e2)) / (length * Math.sqrt(length2 + dz * dz));
      if (t > ta && t < tb) {
        height = standAt(fast, z1, dz, e2, length2, near, t);
        if (height < low) {
          low = height;
          share = t;
        }
      }
    }
    if (shape.slope > 0) {
      const steep = shape.slope * shape.slope * length2 - dz * dz;
      if (steep > 0) {
        t = near + (-dz * Math.sqrt(e2)) / (length * Math.sqrt(steep));
        if (t > ta && t < tb) {
          height = standAt(fast, z1, dz, e2, length2, near, t);
          if (height < low) {
            low = height;
            share = t;
          }
        }
      }
    }
    if (shape.torusRc > 0 && dz !== 0) {
      const rt = shape.torusFs + shape.torusRc;
      const rt2 = rt * rt;
      if (e2 < rt2) {
        const fs2 = shape.torusFs * shape.torusFs;
        const s0 = fs2 > e2 ? Math.sqrt((fs2 - e2) / length2) : 0;
        const s1 = Math.sqrt((rt2 - e2) / length2);
        const lo = Math.max(ta, dz < 0 ? near + s0 : near - s1);
        const hi = Math.min(tb, dz < 0 ? near + s1 : near - s0);
        if (lo < hi) {
          let a = lo,
            b = hi;
          const phi = 0.6180339887498949;
          let c = b - (b - a) * phi,
            d = a + (b - a) * phi;
          let fc = standAt(fast, z1, dz, e2, length2, near, c);
          let fd = standAt(fast, z1, dz, e2, length2, near, d);
          for (let step = 0; step < 14; step++) {
            if (fc < fd) {
              b = d;
              d = c;
              fd = fc;
              c = b - (b - a) * phi;
              fc = standAt(fast, z1, dz, e2, length2, near, c);
            } else {
              a = c;
              c = d;
              fc = fd;
              d = a + (b - a) * phi;
              fd = standAt(fast, z1, dz, e2, length2, near, d);
            }
          }
          if (fc < low) {
            low = fc;
            share = c;
          }
          if (fd < low) {
            low = fd;
            share = d;
          }
        }
      }
    }
    lowestShare = share;
    return low;
  }

  /**
   * A block of stock: the top height (Z) of a grid of cells over XY, cut down to the bottom at
   * most, where nothing is left. Cell (c, r) is centred at (x0 + c·cellX, y0 + r·cellY). The tool
   * stands along +Z: the frame is the machine's.
   * A carve lowers each cell under the tool to the tool's surface there, the tip's Z plus the
   * profile's h(d) at the cell's distance d from the tool's axis, and writes that surface's
   * normal. Cut past its rim, the tool's side stands a vertical wall reach from its axis: the
   * material standing within a cell outside it notes the wall.
   */
  class BlockStock extends StockPages {
    /**
     * @param {{minX: number, maxX: number, minY: number, maxY: number, top: number, bottom: number}} box - mm
     * @param {number} cells - about how many cells the grid holds
     * @param {?{index: number, count: number}} [band] - the carver's share of the rows; none keeps them all
     */
    constructor(box, cells, band = null) {
      const measured = BlockStock.measure(box, cells);
      super(measured.cols, measured.rows, measured.top, band);
      Object.assign(this, measured);
      this.step = Math.min(this.cellX, this.cellY) * STAMP_STEP;
      // A tool finer than a cell still marks the cell it passes through
      this.minReach = Math.max(this.cellX, this.cellY) / 2;
      this.wallBand = Math.max(this.cellX, this.cellY);
    }

    /** The grid a box gets for about `cells` cells, measured without its cells: all a surface needs of it. */
    static measure(box, cells) {
      const width = box.maxX - box.minX,
        depth = box.maxY - box.minY;
      // REVIEW(scale) - The cell comes from the stock's area and the detail's count alone: a 4 m
      // sheet at High gets ~1.75 mm cells, coarser than a 3 mm cutter, so a round pocket draws
      // as steps, and a PCB's isolation cuts are a few cells wide. To weigh: cells sized from
      // the finest tool, capped by memory; tiles allocated only where cuts reach; carving at
      // twice the drawn detail; exact outlines for constant-depth jobs.
      const cell = Math.max(MIN_CELL, Math.sqrt((width * depth) / cells));
      const cols = Math.max(2, Math.round(width / cell));
      const rows = Math.max(2, Math.round(depth / cell));
      const cellX = width / cols,
        cellY = depth / rows;
      return {
        kind: 'block',
        box: { ...box },
        cols,
        rows,
        cellX,
        cellY,
        x0: box.minX + cellX / 2,
        y0: box.minY + cellY / 2,
        top: box.top,
        bottom: box.bottom,
      };
    }

    /**
     * The tool from tip (x1, y1, z1) to tip (x2, y2, z2).
     * @param {Object} tool - a ToolProfile
     */
    carve(tool, x1, y1, z1, x2, y2, z2) {
      if (z1 >= this.top && z2 >= this.top) return;
      // Past the radius where the tool's surface stays above the stock top it cuts nothing
      const depth = this.top - Math.min(z1, z2);
      const reach = Math.max(Math.min(tool.kernelRadius, tool.radiusAtDepth(depth)), this.minReach),
        b = this.box;
      const outer = reach + this.wallBand;
      if (Math.max(x1, x2) + outer < b.minX || Math.min(x1, x2) - outer > b.maxX) return;
      if (Math.max(y1, y2) + outer < b.minY || Math.min(y1, y2) - outer > b.maxY) return;
      // A plunge cuts all it ever will at its lowest point
      const dx = x2 - x1,
        dy = y2 - y1;
      if (dx * dx + dy * dy === 0) {
        this.stamp(tool, reach, x1, y1, Math.min(z1, z2));
        return;
      }
      if (z1 === z2 || slopeShape(tool)) {
        this.sweep(tool, reach, x1, y1, z1, x2, y2, z2);
        return;
      }
      // A profile with no closed form on a slope: stamps, spaced by the distance across the grid
      const n = Math.ceil(Math.hypot(x2 - x1, y2 - y1) / this.step);
      for (let k = 0; k <= n; k++) {
        const f = k / n;
        this.stamp(tool, reach, x1 + (x2 - x1) * f, y1 + (y2 - y1) * f, z1 + (z2 - z1) * f);
      }
    }

    /**
     * The tool along a straight move, exactly: each cell within reach of the path takes the
     * lowest the tool's surface stands over it along the move, and the normal there. Level, any
     * profile stands lowest where the path passes nearest; on a slope, lowestOnSlope finds where.
     * Row by row, over the columns that part of the path can reach, a page at a time.
     */
    sweep(tool, reach, x1, y1, z1, x2, y2, z2) {
      const { cols, rows, cellX, cellY, x0, y0, bottom, pages, shared, pageCols, uncut } = this;
      const dx = x2 - x1,
        dy = y2 - y1,
        dz = z2 - z1;
      const length2 = dx * dx + dy * dy,
        invLength2 = 1 / length2,
        length = Math.sqrt(length2);
      const flat = tool.shape === 'flat',
        level = dz === 0;
      const fast = fastProfile(tool);
      const shape = level ? null : slopeShape(tool);
      const zLevel = z1 > bottom ? z1 : bottom;
      const rim = fast.rim;
      const walls = reach >= tool.kernelRadius && Math.min(z1, z2) + rim < this.top;
      const outer = walls ? reach + this.wallBand : reach;
      const reach2 = reach * reach,
        outer2 = outer * outer;
      const r0 = Math.max(0, Math.ceil((Math.min(y1, y2) - outer - y0) / cellY));
      const r1 = Math.min(rows - 1, Math.floor((Math.max(y1, y2) + outer - y0) / cellY));
      const own = this.own;
      for (let r = r0; r <= r1; r++) {
        if (own !== null && own[r] === 0) continue;
        const y = y0 + r * cellY;
        // The part of the path within reach of this row
        let t0 = 0,
          t1 = 1;
        if (dy !== 0) {
          const ta = (y - outer - y1) / dy,
            tb = (y + outer - y1) / dy;
          t0 = Math.max(0, Math.min(ta, tb));
          t1 = Math.min(1, Math.max(ta, tb));
          if (t0 > t1) continue;
        }
        const xa = x1 + t0 * dx,
          xb = x1 + t1 * dx;
        const c0 = Math.max(0, Math.ceil((Math.min(xa, xb) - outer - x0) / cellX));
        const c1 = Math.min(cols - 1, Math.floor((Math.max(xa, xb) + outer - x0) / cellX));
        const py = y - y1;
        const pageRow = (r >> PAGE_SHIFT) * pageCols,
          rowOff = (r & PAGE_MASK) << PAGE_SHIFT;
        let first = -1,
          last = -1;
        for (let cs = c0, ce = 0; cs <= c1; cs = ce + 1) {
          ce = Math.min(c1, cs | PAGE_MASK);
          const p = pageRow + (cs >> PAGE_SHIFT);
          let record = pages[p];
          let h = record === null ? uncut : record.h;
          for (let c = cs; c <= ce; c++) {
            const i = rowOff | (c & PAGE_MASK);
            const cur = h[i];
            if (level && zLevel >= cur) continue;
            const px = x0 + c * cellX - x1;
            // The share of the path nearest the cell, and the cell's offset from the path there
            const near = (px * dx + py * dy) * invLength2;
            const t = near < 0 ? 0 : near > 1 ? 1 : near;
            const ex = px - t * dx,
              ey = py - t * dy;
            const d2 = ex * ex + ey * ey;
            let low = Infinity,
              na = 0,
              nb = 0;
            if (level) {
              if (d2 <= reach2) {
                if (flat) {
                  low = z1;
                } else {
                  low = z1 + heightAtD2(fast, d2);
                  const k = tiltOver(fast, d2);
                  na = -ex * k;
                  nb = -ey * k;
                }
              }
            } else {
              // The squared distance square to the path, and the shares of it within reach
              const e2 = Math.max(0, px * px + py * py - near * near * length2);
              const half = e2 <= reach2 ? Math.sqrt((reach2 - e2) * invLength2) : -1;
              const ta = Math.max(0, near - half),
                tb = Math.min(1, near + half);
              if (half >= 0 && ta <= tb) {
                const tipLow = z1 + dz * (dz < 0 ? tb : ta);
                if ((tipLow > bottom ? tipLow : bottom) >= cur) continue;
                if (flat) {
                  low = tipLow;
                  // Inside the move the swept floor slopes: its gradient is dz times that of the
                  // share where the cell leaves the tool (descending) or meets it (climbing)
                  const share = dz < 0 ? tb : ta;
                  if (share > 0 && share < 1 && half > 1e-12) {
                    const side = dz < 0 ? -1 : 1;
                    const qx = px - near * dx,
                      qy = py - near * dy;
                    const ga = dz * (dx + (side * qx) / half) * invLength2;
                    const gb = dz * (dy + (side * qy) / half) * invLength2;
                    const s = -1 / Math.sqrt(1 + ga * ga + gb * gb);
                    na = ga * s;
                    nb = gb * s;
                  }
                } else if (tipLow + heightAtD2(fast, e2) >= cur) {
                  continue;
                } else {
                  low = lowestOnSlope(fast, shape, z1, dz, e2, length2, length, near, ta, tb);
                  const sx = px - lowestShare * dx,
                    sy = py - lowestShare * dy;
                  const k = tiltOver(fast, sx * sx + sy * sy);
                  na = -sx * k;
                  nb = -sy * k;
                }
              }
            }
            if (low !== Infinity) {
              const zc = low > bottom ? low : bottom;
              if (zc >= cur) continue;
              if (record === null || shared[p] !== 0) {
                record = this.writable(p);
                h = record.h;
              }
              h[i] = zc;
              putNormal(record.n, i, na, nb);
              if (walls) {
                record.w[i * 2] = NO_WALL;
                record.w[i * 2 + 1] = NO_WALL;
              }
            } else {
              // Beside the path, above the wall's foot: the material stands at the wall
              if (!walls || d2 <= reach2 || d2 > outer2 || cur <= bottom) continue;
              if (cur <= z1 + dz * t + rim) continue;
              const d = Math.sqrt(d2),
                k = (reach - d) / d;
              if (!nearerWall(record === null ? null : record.w, i, ex * k, ey * k, cellX, cellY)) {
                continue;
              }
              if (record === null || shared[p] !== 0) {
                record = this.writable(p);
                h = record.h;
              }
              record.w[i * 2] = wallA;
              record.w[i * 2 + 1] = wallB;
            }
            if (first < 0) first = c;
            last = c;
          }
        }
        if (first >= 0) this.dirty.add(first, last, r, r);
      }
    }

    /** One tool position: every cell under the tool comes down to it. */
    stamp(tool, reach, px, py, pz) {
      if (pz >= this.top) return;
      const { cols, rows, cellX, cellY, x0, y0, bottom, pages, shared, pageCols, uncut } = this;
      const flat = tool.shape === 'flat';
      const fast = fastProfile(tool);
      const foot = pz + fast.rim;
      const walls = reach >= tool.kernelRadius && foot < this.top;
      const outer = walls ? reach + this.wallBand : reach;
      const c0 = Math.max(0, Math.ceil((px - outer - x0) / cellX));
      const c1 = Math.min(cols - 1, Math.floor((px + outer - x0) / cellX));
      const r0 = Math.max(0, Math.ceil((py - outer - y0) / cellY));
      const r1 = Math.min(rows - 1, Math.floor((py + outer - y0) / cellY));
      if (c0 > c1 || r0 > r1) return;
      const reach2 = reach * reach,
        outer2 = outer * outer;
      const floor = Math.max(pz, bottom);
      const own = this.own;
      for (let r = r0; r <= r1; r++) {
        if (own !== null && own[r] === 0) continue;
        const dy = y0 + r * cellY - py;
        const pageRow = (r >> PAGE_SHIFT) * pageCols,
          rowOff = (r & PAGE_MASK) << PAGE_SHIFT;
        let first = -1,
          last = -1;
        for (let cs = c0, ce = 0; cs <= c1; cs = ce + 1) {
          ce = Math.min(c1, cs | PAGE_MASK);
          const p = pageRow + (cs >> PAGE_SHIFT);
          let record = pages[p];
          let h = record === null ? uncut : record.h;
          for (let c = cs; c <= ce; c++) {
            const i = rowOff | (c & PAGE_MASK);
            const cur = h[i];
            if (floor >= cur) continue;
            const dx = x0 + c * cellX - px,
              d2 = dx * dx + dy * dy;
            if (d2 <= reach2) {
              const zc = flat ? floor : Math.max(pz + heightAtD2(fast, d2), bottom);
              if (zc >= cur) continue;
              if (record === null || shared[p] !== 0) {
                record = this.writable(p);
                h = record.h;
              }
              h[i] = zc;
              const k = flat ? 0 : tiltOver(fast, d2);
              putNormal(record.n, i, -dx * k, -dy * k);
              if (walls) {
                record.w[i * 2] = NO_WALL;
                record.w[i * 2 + 1] = NO_WALL;
              }
            } else {
              // Beside the tool, above the wall's foot: the material stands at the wall
              if (!walls || d2 > outer2 || cur <= foot) continue;
              const d = Math.sqrt(d2),
                k = (reach - d) / d;
              if (!nearerWall(record === null ? null : record.w, i, dx * k, dy * k, cellX, cellY)) {
                continue;
              }
              if (record === null || shared[p] !== 0) {
                record = this.writable(p);
                h = record.h;
              }
              record.w[i * 2] = wallA;
              record.w[i * 2 + 1] = wallB;
            }
            if (first < 0) first = c;
            last = c;
          }
        }
        if (first >= 0) this.dirty.add(first, last, r, r);
      }
    }
  }

  /**
   * A rotary blank: the radius of material left along each ray out from the rotation axis, over
   * a grid of axial columns and angular rows. Column c sits at u0 + c·cellU along the axis, row j
   * at θ = j·dTheta, the ray (sin θ, cos θ) in the cross section's (b, c), rows wrapping round.
   * Like CylMap the grid holds no overhang: a tool cuts a ray from where it first meets it,
   * outward.
   * The frame is the part's, as ToolpathWalker gives it: axis 'x' turns about a line along X
   * through (y, z) = (axisB, axisC), its cross section (b, c) = (y, z); axis 'y' about a line
   * along Y, (b, c) = (x, z). There the tool stands along R(-turn)·Z, square to the rotation axis.
   */
  class CylinderStock extends StockPages {
    /**
     * @param {{axis: string, axisB: number, axisC: number, from: number, to: number, radius: number}} blank - mm
     * @param {number} cells - about how many cells the grid holds
     * @param {?{index: number, count: number}} [band] - the carver's share of the rows; none keeps them all
     */
    constructor(blank, cells, band = null) {
      const measured = CylinderStock.measure(blank, cells);
      super(measured.cols, measured.rows, measured.radius, band);
      Object.assign(this, measured);
      this.toolDirection = [0, 0, 1]; // toolAxis writes here, once per stamp
      this.step = Math.min(this.cellU, this.dTheta * blank.radius) * STAMP_STEP;
      this.minReach = Math.max(this.cellU, this.dTheta * blank.radius) / 2;
      this.wallBand = Math.max(this.cellU, this.dTheta * blank.radius);
      this.sin = new Float64Array(this.rows);
      this.cos = new Float64Array(this.rows);
      for (let j = 0; j < this.rows; j++) {
        this.sin[j] = Math.sin(j * this.dTheta);
        this.cos[j] = Math.cos(j * this.dTheta);
      }
      // Per stamp, per column: the offset along the axis from the tip, its square, and the
      // tool's half width there (-1 out of reach)
      this.du = new Float64Array(this.cols);
      this.du2 = new Float64Array(this.cols);
      this.width = new Float64Array(this.cols);
      // rowRange's answer for the stamp in hand
      this.rowFrom = 0;
      this.rowTo = 0;
      this._lastTool = null;
      this._lastX = NaN;
      this._lastY = NaN;
      this._lastZ = NaN;
      this._lastTurn = NaN;
    }

    /** The grid a blank gets for about `cells` cells, measured without its cells: all a surface needs of it. */
    static measure(blank, cells) {
      const length = blank.to - blank.from,
        around = TWO_PI * blank.radius;
      const cell = Math.max(MIN_CELL, Math.sqrt((length * around) / cells));
      const cols = Math.max(2, Math.round(length / cell));
      const rows = Math.max(MIN_ROWS, Math.round(around / cell));
      const cellU = length / cols;
      return {
        kind: 'cylinder',
        blank: { ...blank },
        aboutY: blank.axis === 'y',
        cols,
        rows,
        cellU,
        dTheta: TWO_PI / rows,
        u0: blank.from + cellU / 2,
        radius: blank.radius,
      };
    }

    restore(state) {
      this._lastTool = null;
      super.restore(state);
    }

    adopt(records) {
      this._lastTool = null;
      super.adopt(records);
    }

    /**
     * The tool from tip (x1, y1, z1) at turn1 to tip (x2, y2, z2) at turn2.
     * @param {Object} tool - a ToolProfile
     */
    carve(tool, x1, y1, z1, x2, y2, z2, turn1, turn2) {
      const reach = Math.max(tool.kernelRadius, this.minReach) + this.wallBand;
      const u1 = this.aboutY ? y1 : x1,
        u2 = this.aboutY ? y2 : x2;
      const uMin = Math.min(u1, u2),
        uMax = Math.max(u1, u2);
      if (
        Math.ceil((uMin - reach - this.u0) / this.cellU) >= this.cols ||
        Math.floor((uMax + reach - this.u0) / this.cellU) < 0
      ) {
        this._lastTool = null;
        return;
      }
      const dTurn = turn2 - turn1;
      if (Math.abs(dTurn) < Math.PI) {
        const pb1 = (this.aboutY ? x1 : y1) - this.blank.axisB,
          pc1 = z1 - this.blank.axisC;
        const pb2 = (this.aboutY ? x2 : y2) - this.blank.axisB,
          pc2 = z2 - this.blank.axisC;
        const axis = ROOT.ToolpathWalker.toolAxis(
          0.5 * (turn1 + turn2),
          this.aboutY,
          this.toolDirection,
        );
        const wb = this.aboutY ? axis[0] : axis[1],
          wc = axis[2];
        const minProjW = Math.min(pb1 * wb + pc1 * wc, pb2 * wb + pc2 * wc);
        if (dTurn === 0) {
          if (minProjW >= this.radius) {
            this._lastTool = null;
            return;
          }
        } else {
          const nb = wc,
            nc = -wb;
          const maxAbsN = Math.max(Math.abs(pb1 * nb + pc1 * nc), Math.abs(pb2 * nb + pc2 * nc));
          const half = 0.5 * Math.abs(dTurn);
          if (minProjW * Math.cos(half) - maxAbsN * Math.sin(half) >= this.radius) {
            this._lastTool = null;
            return;
          }
        }
      }
      const fast = fastProfile(tool);
      const n = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1, z2 - z1) / this.step));
      const startK =
        this._lastTool === tool &&
        this._lastX === x1 &&
        this._lastY === y1 &&
        this._lastZ === z1 &&
        this._lastTurn === turn1
          ? 1
          : 0;
      for (let k = startK; k <= n; k++) {
        const f = k / n;
        this.stamp(
          tool,
          x1 + (x2 - x1) * f,
          y1 + (y2 - y1) * f,
          z1 + (z2 - z1) * f,
          turn1 + dTurn * f,
          fast,
        );
      }
      this._lastTool = tool;
      this._lastX = x2;
      this._lastY = y2;
      this._lastZ = z2;
      this._lastTurn = turn2;
    }

    /**
     * One tool position: every ray under the tool comes in to where it meets the tool, and takes
     * the tool's normal there; material standing beside its side notes the wall.
     */
    stamp(tool, px, py, pz, turn, fast = fastProfile(tool)) {
      const { cols, rows, cellU, u0, dTheta, sin, cos, du, du2, width } = this;
      const { pages, shared, pageCols, uncut } = this;
      // The tip in the cross section, from the axis; the tool's axis w and the direction n square to it
      const pb = (this.aboutY ? px : py) - this.blank.axisB,
        pc = pz - this.blank.axisC;
      const axis = ROOT.ToolpathWalker.toolAxis(turn, this.aboutY, this.toolDirection);
      const wb = this.aboutY ? axis[0] : axis[1],
        wc = axis[2];
      const nb = wc,
        nc = -wb;
      // The rotation axis seen from the tip: up the tool, and across it
      const h0 = -(pb * wb + pc * wc),
        s0 = -(pb * nb + pc * nc);
      // The whole blank lies below the tip, along the tool
      if (h0 + this.radius <= 0) return;
      // Nothing of the blank stands more than h0 + radius up the tool: past the radius where the
      // tool's surface is that high it cuts nothing
      const reach = Math.max(
        Math.min(tool.kernelRadius, tool.radiusAtDepth(h0 + this.radius)),
        this.minReach,
      );
      const rim = fast.rim;
      const walls = reach >= tool.kernelRadius && h0 + this.radius > rim;
      const outer = walls ? reach + this.wallBand : reach;
      // Or off to its side
      if (Math.abs(s0) > this.radius + outer) return;
      const u = this.aboutY ? py : px;
      const c0 = Math.max(0, Math.ceil((u - outer - u0) / cellU)),
        c1 = Math.min(cols - 1, Math.floor((u + outer - u0) / cellU));
      if (c0 > c1) return;
      const reach2 = reach * reach,
        outer2 = outer * outer;
      for (let c = c0; c <= c1; c++) {
        const offset = u0 + c * cellU - u,
          left = reach2 - offset * offset;
        du[c] = offset;
        du2[c] = offset * offset;
        width[c] = left >= 0 ? Math.sqrt(left) : -1;
      }
      this.rowRange(pb, pc, wb, wc, nb, nc, outer);
      const from = this.rowFrom,
        to = this.rowTo;
      // A ball's tip is a sphere: met exactly. Other curved tips settle by iteration; a tool finer than a cell is widened, flat beyond its edge
      const kind =
        tool.shape === 'flat' ? 0 : tool.shape === 'ball' && reach <= tool.kernelRadius ? 1 : 2;
      const radius = tool.kernelRadius,
        hc = h0 - radius;
      // The rows and columns that changed: a cut near the axis reaches round the whole blank, but
      // marks only what it cut
      let kLow = Infinity,
        kHigh = -Infinity,
        cLow = Infinity,
        cHigh = -Infinity;
      let j = ((from % rows) + rows) % rows;
      const own = this.own;
      for (let k = from; k <= to; k++, j = j + 1 === rows ? 0 : j + 1) {
        if (own !== null && own[j] === 0) continue;
        const dw = sin[j] * wb + cos[j] * wc,
          dn = sin[j] * nb + cos[j] * nc;
        const across = Math.abs(dn) > 1e-12,
          inv = across ? 1 / dn : 0;
        // The sphere's entry along the ray, but for the offset along the axis: t² + 2·bq·t + cq = 0, cq less du²
        const bq = dw * hc + dn * s0,
          cq = hc * hc + s0 * s0 - radius * radius;
        // The tool's axis and its n, read round the blank toward +θ at this row
        const roundW = wb * cos[j] - wc * sin[j],
          roundN = nb * cos[j] - nc * sin[j];
        // The radii along this ray within the wall band's width of the tool's axis, above its rim
        let wallFrom = Infinity,
          wallTo = -Infinity;
        if (walls) {
          if (across) {
            const ta = (-outer - s0) * inv,
              tb = (outer - s0) * inv;
            wallFrom = ta < tb ? ta : tb;
            wallTo = ta < tb ? tb : ta;
          } else if (Math.abs(s0) <= outer) {
            wallFrom = 0;
            wallTo = Infinity;
          }
          if (dw > 0) wallFrom = Math.max(wallFrom, (rim - h0) / dw);
          else if (dw < 0) wallTo = Math.min(wallTo, (rim - h0) / dw);
          else if (h0 < rim) wallTo = -Infinity;
        }
        const pageRow = (j >> PAGE_SHIFT) * pageCols,
          rowOff = (j & PAGE_MASK) << PAGE_SHIFT;
        let changed = false;
        for (let cs = c0, ce = 0; cs <= c1; cs = ce + 1) {
          ce = Math.min(c1, cs | PAGE_MASK);
          const p = pageRow + (cs >> PAGE_SHIFT);
          let record = pages[p];
          let h = record === null ? uncut : record.h;
          for (let c = cs; c <= ce; c++) {
            const i = rowOff | (c & PAGE_MASK);
            const cur = h[i];
            let t = -1,
              onSide = false;
            entering: {
              const half = width[c];
              if (half < 0) break entering;
              // Where the ray runs within the tool's width
              let tlo = 0,
                thi = Infinity;
              if (across) {
                const ta = (-half - s0) * inv,
                  tb = (half - s0) * inv;
                const near = ta < tb ? ta : tb,
                  far = ta < tb ? tb : ta;
                if (far < 0) break entering;
                tlo = near > 0 ? near : 0;
                thi = far;
              } else if (Math.abs(s0) > half) {
                break entering;
              }
              // Every cut here stands at tlo or beyond: a cell already as low is passed over
              if (tlo >= cur) break entering;
              const height = h0 + tlo * dw;
              // Coming into the tool's width already inside it, the ray meets the tool's side
              let entry;
              if (kind === 0) {
                if (height >= 0) {
                  entry = tlo;
                  onSide = true;
                } else if (dw > 0) {
                  entry = -h0 / dw;
                } else {
                  break entering;
                }
              } else if (kind === 1) {
                const side = s0 + tlo * dn,
                  rise = radius - height;
                // Within the tool where the ray comes into its width: above the sphere's middle, or in the sphere
                if (rise <= 0 || rise * rise + side * side + du2[c] <= radius * radius) {
                  entry = tlo;
                  onSide = true;
                } else {
                  const disc = bq * bq - cq - du2[c];
                  if (disc < 0) break entering;
                  entry = -bq - Math.sqrt(disc);
                  if (entry < 0) break entering;
                }
              } else {
                const side = s0 + tlo * dn;
                if (height >= heightAtD2(fast, du2[c] + side * side)) {
                  entry = tlo;
                  onSide = true;
                } else {
                  entry = entryAt(fast, h0, s0, du2[c], dw, dn, tlo, thi);
                  if (entry < 0) break entering;
                }
              }
              if (entry > thi) break entering;
              if (entry < tlo) entry = tlo;
              if (entry >= cur) break entering;
              // A ray leaving the tool below its surface keeps that surface: the material out past
              // the tool's side still stands, and the cut inside it is out of sight. The tool is
              // convex, so it holds the ray from entry out when it holds the surface point
              const sOut = s0 + cur * dn,
                dOut2 = du2[c] + sOut * sOut;
              if (dOut2 > reach2 || h0 + cur * dw < heightAtD2(fast, dOut2)) break entering;
              t = entry;
            }
            if (t >= 0) {
              const offset = du[c];
              if (record === null || shared[p] !== 0) {
                record = this.writable(p);
                h = record.h;
              }
              h[i] = t;
              // The tool's normal where the ray meets it, from the contact's offset ρ off the
              // tool's axis: square to the axis on its side, toward the centre on a ball, else
              // the axis tilted back from ρ by the profile's slope
              const across2 = s0 + t * dn;
              if (onSide) {
                const d2 = du2[c] + across2 * across2;
                const k = d2 > 0 ? 1 / Math.sqrt(d2) : 0;
                putNormal(record.n, i, -offset * k, -across2 * k * roundN);
              } else if (kind === 0) {
                putNormal(record.n, i, 0, roundW);
              } else if (kind === 1) {
                const lift = radius - h0 - t * dw;
                putNormal(record.n, i, -offset / radius, (lift * roundW - across2 * roundN) / radius);
              } else {
                const d2 = du2[c] + across2 * across2;
                const k = tiltOver(fast, d2);
                const tilt = k * Math.sqrt(d2);
                const upright = tilt < 1 ? Math.sqrt(1 - tilt * tilt) : 0;
                putNormal(record.n, i, -offset * k, upright * roundW - across2 * k * roundN);
              }
              if (walls) {
                record.w[i * 2] = NO_WALL;
                record.w[i * 2 + 1] = NO_WALL;
              }
            } else {
              // Beside the tool's side, above its rim: the material there stands at the wall
              if (cur <= wallFrom || cur >= wallTo || cur <= 0) continue;
              const across2 = s0 + cur * dn;
              const d2 = du2[c] + across2 * across2;
              if (d2 <= reach2 || d2 > outer2) continue;
              const d = Math.sqrt(d2),
                q = (reach - d) / d;
              const w = record === null ? null : record.w;
              if (!nearerWall(w, i, du[c] * q, across2 * q * roundN, cellU, cur * dTheta)) {
                continue;
              }
              if (record === null || shared[p] !== 0) {
                record = this.writable(p);
                h = record.h;
              }
              record.w[i * 2] = wallA;
              record.w[i * 2 + 1] = wallB;
            }
            changed = true;
            if (c < cLow) cLow = c;
            if (c > cHigh) cHigh = c;
          }
        }
        if (!changed) continue;
        if (k < kLow) kLow = k;
        if (k > kHigh) kHigh = k;
      }
      if (kHigh < kLow) return;
      if (own === null) {
        this.dirty.add(cLow, cHigh, kLow, kHigh);
        return;
      }
      // Only the rows this carver keeps: the others hold nothing to send
      for (let k = kLow; k <= kHigh; k++) {
        const r = ((k % rows) + rows) % rows;
        if (own[r]) this.dirty.add(cLow, cHigh, r, r);
      }
    }

    /**
     * The angular rows the tool can reach, into rowFrom..rowTo (counted round the grid, so
     * either may fall outside 0..rows-1): from its tip out along its axis past the blank,
     * widened by its radius. The whole round when the tool stands over the axis.
     */
    rowRange(pb, pc, wb, wc, nb, nc, reach) {
      const out = this.radius + Math.hypot(pb, pc);
      const base = Math.atan2(pb, pc);
      let lo = Infinity,
        hi = -Infinity,
        whole = false;
      for (let k = 0; k < 4 && !whole; k++) {
        const along = k < 2 ? 0 : out,
          side = k % 2 ? reach : -reach;
        const b = pb + wb * along + nb * side,
          c = pc + wc * along + nc * side;
        if (Math.hypot(b, c) <= reach) {
          whole = true;
          break;
        }
        let d = Math.atan2(b, c) - base;
        d -= TWO_PI * Math.round(d / TWO_PI);
        if (d < lo) lo = d;
        if (d > hi) hi = d;
      }
      if (whole || hi - lo >= Math.PI) {
        this.rowFrom = 0;
        this.rowTo = this.rows - 1;
        return;
      }
      this.rowFrom = Math.floor((base + lo) / this.dTheta) - 1;
      this.rowTo = Math.ceil((base + hi) / this.dTheta) + 1;
      if (this.rowTo - this.rowFrom + 1 > this.rows) this.rowTo = this.rowFrom + this.rows - 1;
    }
  }

  /**
   * Where a ray out from the rotation axis meets a curved tip coming up from below it, or -1.
   * Along the ray, the height up the tool is h0 + t·dw and the offset across it s0 + t·dn, at a
   * fixed squared offset du2 along the rotation axis; the tool holds the points at or above its
   * profile at their distance from its axis, and the ray comes into the tool's width at tlo,
   * outside it. The tip settles in a few steps from the flat answer for rays near the tool's
   * axis, which are most of them. One that runs at a slant to a steep side does not settle that
   * way, so it is bisected: inside the width the tool is entered once, since it is convex.
   */
  function entryAt(fast, h0, s0, du2, dw, dn, tlo, thi) {
    if (!(dw > 0)) return -1;
    const gap = (t) => {
      const s = s0 + t * dn;
      return h0 + t * dw - heightAtD2(fast, du2 + s * s);
    };
    let t = -h0 / dw;
    for (let k = 0; k < 3; k++) {
      const s = s0 + Math.min(Math.max(t, tlo), thi) * dn;
      t = (heightAtD2(fast, du2 + s * s) - h0) / dw;
    }
    if (t >= tlo && t <= thi && Math.abs(gap(t)) <= ENTRY_TOLERANCE) return t;
    // Past the rim's height the ray is inside wherever it is within the width
    let lo = tlo,
      hi = Math.min(thi, (fast.rim - h0) / dw);
    if (!(hi > lo) || gap(hi) < 0) return -1;
    while (hi - lo > ENTRY_TOLERANCE) {
      const mid = 0.5 * (lo + hi);
      if (gap(mid) < 0) lo = mid;
      else hi = mid;
    }
    return hi;
  }

  /** Grid places from the first cell's centre at a step, the two outermost moved onto the stock's edge. */
  function places(count, first, step, min, max) {
    const at = new Float64Array(count);
    for (let i = 0; i < count; i++) at[i] = first + i * step;
    at[0] = min;
    at[count - 1] = max;
    return at;
  }

  /**
   * The stock a run carves: a block under a program drawn flat, a blank round the rotary axis
   * under one that turns, as ToolpathContext's stock describes it.
   */
  class StockModel {
    static valid(spec) {
      if (!spec || spec.mode === 'off') return false;
      if (spec.blank) return spec.blank.to > spec.blank.from && spec.blank.radius > 0;
      const b = spec.box;
      return !!b && b.maxX > b.minX && b.maxY > b.minY && b.top > b.bottom;
    }

    /** The grid a stock gets, measured without its cells, for specOf. */
    static measure(spec) {
      return spec.blank
        ? CylinderStock.measure(spec.blank, spec.cells)
        : BlockStock.measure(spec.box, spec.cells);
    }

    /**
     * What a StockSurface or StockTiles needs of a stock, as plain data a worker can post.
     * @param {BlockStock|CylinderStock} stock - or its measure()
     * @param {number[]} origin - [x, y, z], part frame
     */
    static specOf(stock, origin) {
      const block = stock.kind === 'block';
      return {
        block,
        origin: [...origin],
        cols: stock.cols,
        rows: stock.rows,
        fill: block ? stock.top : stock.radius,
        box: block ? { ...stock.box } : null,
        blank: block ? null : { ...stock.blank },
        aboutY: !block && stock.aboutY,
        dTheta: block ? 0 : stock.dTheta,
        colAt: block
          ? places(stock.cols, stock.x0, stock.cellX, stock.box.minX, stock.box.maxX)
          : places(stock.cols, stock.u0, stock.cellU, stock.blank.from, stock.blank.to),
        rowAt: block
          ? places(stock.rows, stock.y0, stock.cellY, stock.box.minY, stock.box.maxY)
          : null,
      };
    }

    /**
     * @param {Object} program - a ToolpathProgram
     * @param {Object} spec - ToolpathContext's stock
     * @param {Object[]} profiles - each tool's ToolProfile, by tool index
     * @param {{band?: Object}} [options] - band: a carver's share of the rows
     */
    constructor(program, spec, profiles, { band = null } = {}) {
      this.program = program;
      this.grid = spec.blank
        ? new CylinderStock(spec.blank, spec.cells, band)
        : new BlockStock(spec.box, spec.cells, band);
      this.profiles = profiles;
      const FLAG = ROOT.ToolpathProgram.FLAG;
      this.skip = FLAG.MACHINE | FLAG.PROBE;
    }

    sweep(x1, y1, z1, x2, y2, z2, move, turn1, turn2) {
      const program = this.program;
      if (program.flags[move] & this.skip) return;
      this.grid.carve(this.profiles[program.tool[move]], x1, y1, z1, x2, y2, z2, turn1, turn2);
    }
  }

  // What a reader of a patch needs to decode its channels
  StockModel.CHANNELS = Object.freeze({ PAGE_SIDE, N_SCALE, W_SCALE, NO_WALL });

  /**
   * Whether a carver walks move i: not where the model skips it, nor, in a block stock shared
   * among carvers, where every row the move can reach, its tool's reach and the wall band
   * included, lies in other carvers' stripes. Walking a move is most of a carve's work.
   * @returns {(i: number) => boolean}
   */
  function reachesBand(walker, model) {
    const P = ROOT.ToolpathProgram;
    const program = walker.program;
    const { flags, tool, arcs } = program;
    const skip = model.skip;
    const grid = model.grid;
    const own = grid.own;
    if (own === null || grid.kind !== 'block' || walker.turns) {
      return (i) => (flags[i] & skip) === 0;
    }
    const { cellY, y0, rows, wallBand, minReach } = grid;
    const start = [0, 0, 0, 0],
      end = [0, 0, 0];
    return (i) => {
      if (flags[i] & skip) return false;
      const profile = model.profiles[tool[i]];
      if (!profile) return true;
      // A cell more, for rounding at either end
      const reach = Math.max(profile.kernelRadius, minReach) + wallBand + cellY;
      P.startOf(program, i, start);
      end[0] = program.x[i];
      end[1] = program.y[i];
      end[2] = program.z[i];
      let low = Math.min(start[1], end[1]),
        high = Math.max(start[1], end[1]);
      const arc = P.arcIndex(program, i);
      if (arc >= 0) {
        // In a plane holding Y an arc reaches its circle's extent across Y at most; a spiral's
        // larger end sets the circle
        const axes = P.PLANE_AXES[flags[i] & P.FLAG.PLANE];
        const iu = axes[0],
          iv = axes[1];
        const across = iu === 1 ? 0 : iv === 1 ? 1 : -1;
        if (across >= 0) {
          const c0 = arcs[3 * arc],
            c1 = arcs[3 * arc + 1];
          const radius = Math.max(
            Math.hypot(start[iu] - c0, start[iv] - c1),
            Math.hypot(end[iu] - c0, end[iv] - c1),
          );
          const cy = across === 0 ? c0 : c1;
          low = Math.min(low, cy - radius);
          high = Math.max(high, cy + radius);
        }
      }
      const r0 = Math.max(0, Math.ceil((low - reach - y0) / cellY)),
        r1 = Math.min(rows - 1, Math.floor((high + reach - y0) / cellY));
      // Rows are dealt out by stripes: a stripe's first row tells whose it is
      for (let stripe = r0 >> PAGE_SHIFT; stripe <= r1 >> PAGE_SHIFT; stripe++) {
        if (own[stripe << PAGE_SHIFT]) return true;
      }
      return false;
    };
  }

  /**
   * Carves a stock along a program to a position, saving checkpoints to go back to: the loop
   * each carver worker runs over its share of the rows.
   */
  class StockCarver {
    /**
     * @param {Object} walker - a ToolpathWalker over the program
     * @param {StockModel} model
     * @param {number} [carvers] - how many carvers share the checkpoint budget
     */
    constructor(walker, model, carvers = 1) {
      this.walker = walker;
      this.model = model;
      this.budget = CHECKPOINTS.bytes / carvers;
      this.spacing = StockCarver.spacing(walker.program.count);
      this.at = { ...START };
      this.saved = []; // saved[k]: the stock at the start of move k·spacing; none at 0, where restart is
      this.savedBytes = 0;
      this.slice = 1;
      this.beat = null; // the carve in hand's heartbeat, or null
      this.beatAt = 0;
      this.reaches = reachesBand(walker, model); // the moves this carver walks
      this.emit = (x1, y1, z1, x2, y2, z2, move, f1, f2) => {
        model.sweep(x1, y1, z1, x2, y2, z2, move, walker.turnAt(move, f1), walker.turnAt(move, f2));
        // A long carve beats every BEAT_MS: it is not a stalled one
        if (this.beat === null) return;
        const now = performance.now();
        if (now < this.beatAt) return;
        this.beatAt = now + BEAT_MS;
        this.beat();
      };
    }

    /**
     * Moves between two checkpoints in a program of `count` moves. The stock worker asks too:
     * going back before the first one starts every carver over.
     */
    static spacing(count) {
      return Math.max(CHECKPOINTS.minSpacing, Math.ceil(count / CHECKPOINTS.most));
    }

    /**
     * Back to the program start, with nothing to send for it: the stock worker builds a fresh
     * surface.
     */
    restart() {
      const grid = this.model.grid;
      grid.reset();
      grid.dirty.take();
      this.at = { ...START };
    }

    /**
     * Takes over a band from a carver that stopped: its cells, as the stock worker keeps them,
     * and its position. No checkpoints come with it, so going back past `at` starts over.
     * @param {Array[]} records - StockPages.records' of the band
     */
    seed(records, at) {
      this.model.grid.adopt(records);
      this.saved = [];
      this.savedBytes = 0;
      this.at = { ...at };
    }

    /**
     * Carves to `position`, or toward it until budgetMs runs out, saving a checkpoint at each
     * boundary it stops on while the budget holds them. Going back restores the latest
     * checkpoint before it, or the start, and the patch carries the cells that changed.
     * @param {?Function} [beat] - called every BEAT_MS or so while the carve runs
     * @returns {{at: Object, done: boolean, patch: ?Object}}
     */
    carveTo(position, budgetMs, beat = null) {
      const to = settled(position);
      this.beat = beat;
      this.beatAt = performance.now() + BEAT_MS;
      if (before(to, this.at)) {
        let k = Math.min(Math.floor(to.move / this.spacing), this.saved.length - 1);
        while (k > 0 && !this.saved[k]) k--;
        if (k > 0) {
          this.model.grid.restore(this.saved[k]);
          this.at = { move: k * this.spacing, f: 0 };
        } else {
          this.model.grid.reset();
          this.at = { ...START };
        }
      }
      const t0 = budgetMs > 0 ? performance.now() : 0;
      let mark = t0;
      while (before(this.at, to)) {
        const k = Math.floor(this.at.move / this.spacing) + 1;
        const boundary = k * this.spacing;
        const cap = budgetMs > 0
          ? Math.min(this.at.move + this.slice, boundary, to.move)
          : Math.min(boundary, to.move);
        const stop = cap >= to.move ? to : { move: cap, f: 0 };
        this.walker.walk(this.at, stop.f > 0 ? stop : { move: stop.move - 1, f: 1 }, this.emit, this.reaches);
        this.at = stop;
        if (
          stop.move === boundary &&
          stop.f === 0 &&
          !this.saved[k] &&
          this.savedBytes < this.budget
        ) {
          this.saved[k] = this.model.grid.snapshot();
          this.savedBytes += this.saved[k].byteLength;
        }
        if (budgetMs > 0) {
          const now = performance.now();
          const took = now - mark;
          mark = now;
          if (took > budgetMs / 4) {
            this.slice = Math.max(1, Math.floor((this.slice * budgetMs) / (4 * took)));
          } else if (took < budgetMs / 16) {
            this.slice = Math.min(SLICE_MOST, this.slice * 2);
          }
          if (now - t0 >= budgetMs) break;
        }
      }
      this.beat = null;
      const grid = this.model.grid;
      const patch = grid.pack(grid.dirty.take());
      return { at: { ...this.at }, done: !before(this.at, to), patch };
    }
  }

  StockCarver.BEAT_MS = BEAT_MS; // The stock worker times a carver's silence in heartbeats
  ROOT.StockPages = StockPages;
  ROOT.StockModel = StockModel;
  ROOT.StockCarver = StockCarver;
})();