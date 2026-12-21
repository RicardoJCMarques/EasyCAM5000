/*!
 * @file        simulation/simulation-surface.js
 * @description Stock surface - the page's copy of a carved stock: its heights as patches bring
 *              them, the blocks the mesher draws them in and each block's latest triangles,
 *              and the stock's walls and floor or end caps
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
  // ms a round of meshing runs before it sends its blocks as they come, not all at its close
  const ROUND_MS = 250;
  // ms between two rounds opening, as a display's frame: patches landing meanwhile share a
  // round, so a block under the tool is meshed once a frame at most
  const ROUND_EVERY_MS = 16;
  // ms a block on show as a preview goes without a patch before its final may be meshed
  const QUIET_MS = 100;
  const { PAGE_SIDE, NO_WALL } = ROOT.StockModel.CHANNELS;
  // What the meshing did since it last ran dry, for the debug line: when it started; previews
  // and finals meshed, their ms, finals found kept and finals a patch overtook; blocks meshed
  // by mesher workers and by carvers; rounds, their ms, the blocks they opened on and the ms
  // those waited; and for finals meshed while the debug log is on, their count, the triangles
  // built and kept, and the ms of each mesher stage
  const emptyStats = () => ({
    started: 0,
    previews: 0,
    previewMs: 0,
    finals: 0,
    finalMs: 0,
    cached: 0,
    overtaken: 0,
    byMesher: 0,
    byCarver: 0,
    rounds: 0,
    roundMs: 0,
    opened: 0,
    waited: 0,
    timed: 0,
    built: 0,
    kept: 0,
    stages: [0, 0, 0, 0, 0, 0],
  });

  /** Runs of a line of cells, a tile long and aligned with the pages; the last may be short. */
  function partition(cells) {
    const { TILE } = ROOT.StockMesher;
    const out = [];
    for (let from = 0; from < cells; from += TILE) {
      out.push([from, Math.min(TILE, cells - from)]);
    }
    return out;
  }

  /**
   * A stock's grid as both sides of a simulation lay it out, from a spec: places measured from
   * `origin` as the program's drawing measures its own, the blocks the mesher works in, and the
   * edge - a block's walls and floor, a blank's end caps - as positions. Grid vertex (c, r)
   * stands over cell (c, r), the outermost ones on the stock's edge, so the surface fills the
   * stock's extent. A height is a block's top or a blank's radius; a blank's row `rows` is its
   * row 0 again, and its last row of cells closes onto row 0.
   */
  class StockGrid {
    /**
     * @param {Object} spec - StockModel.specOf's
     * @param {{edgeIndex?: boolean}} [options] - edgeIndex: false where the edge is only written,
     *  never drawn (the stock worker)
     */
    constructor(spec, { edgeIndex = true } = {}) {
      this.spec = spec;
      this.block = spec.block;
      this.origin = [...spec.origin];
      this.cols = spec.cols;
      this.rows = spec.rows;
      this.fill = Math.fround(spec.fill);
      this.box = spec.box;
      this.blank = spec.blank;
      this.aboutY = spec.aboutY;
      this.colAt = spec.colAt;
      this.rowAt = spec.rowAt;
      if (!this.block) {
        this.radius = this.blank.radius;
        this.dTheta = spec.dTheta;
        // The origin along the axis and across it, (u, b, c) as the blank measures them
        this.originU = this.aboutY ? this.origin[1] : this.origin[0];
        this.originB = this.aboutY ? this.origin[0] : this.origin[1];
        this.originC = this.origin[2];
        // As CylinderStock computes them, so a ray here is the ray it cut along
        this.sin = new Float64Array(this.rows);
        this.cos = new Float64Array(this.rows);
        for (let j = 0; j < this.rows; j++) {
          this.sin[j] = Math.sin(j * this.dTheta);
          this.cos[j] = Math.cos(j * this.dTheta);
        }
      }
      // Grid places from the origin, for the mesher: a block's x by column and y by row, a
      // blank's place along its axis by column; the outermost on the stock's edge
      this.xs = Float64Array.from(
        this.colAt,
        (at) => at - (this.block ? this.origin[0] : this.originU),
      );
      this.ys = this.block ? Float64Array.from(this.rowAt, (at) => at - this.origin[1]) : null;
      const step = (at) => (at.length > 2 ? at[2] - at[1] : at[1] - at[0]);
      this.stepX = step(this.colAt);
      this.stepY = this.block ? step(this.rowAt) : 0;
      // A cell's side, mm: the finest, for the mesher's tolerance and slopes
      this.cell = this.block
        ? Math.min(this.stepX, this.stepY)
        : Math.min(this.stepX, this.radius * this.dTheta);
      const across = partition(this.cols - 1),
        up = partition(this.block ? this.rows - 1 : this.rows);
      this.blockCols = across.length;
      this.blockRows = up.length;
      this.starts = across.map(([c0]) => c0);
      this.blocks = [];
      up.forEach(([r0, rows], br) => {
        across.forEach(([c0, cols], bc) => {
          this.blocks.push({
            number: this.blocks.length,
            bc,
            br,
            c0,
            r0,
            nc: cols + 1,
            nr: rows + 1,
          });
        });
      });
      const { min, max } = this.extent();
      this.edge = this.block ? this.blockEdge(edgeIndex) : this.blankEdge(edgeIndex);
      this.edge.min = min;
      this.edge.max = max;
      this.writeEdge();
    }

    /**
     * What the mesher needs for a block: its slice of every channel, held at a block's edges and
     * wrapped round a blank, its grid places, and the stock's frame.
     * @param {?Array} [pages] - a StockPages' page list to read the slice from; none for a
     *  block no cut has reached, all at fill
     */
    job(block, pages = null) {
      const { HALO } = ROOT.StockMesher;
      const { cols, rows, fill } = this;
      const sc = block.nc + 2 * HALO,
        sr = block.nr + 2 * HALO;
      const col = (c) => Math.max(0, Math.min(cols - 1, c));
      const row = this.block
        ? (r) => Math.max(0, Math.min(rows - 1, r))
        : (r) => ((r % rows) + rows) % rows;
      let heights = null,
        normals = null,
        walls = null;
      if (pages) {
        heights = new Float32Array(sc * sr);
        normals = new Int16Array(2 * sc * sr);
        walls = new Int8Array(2 * sc * sr).fill(NO_WALL);
        const pageCols = Math.ceil(cols / PAGE_SIDE);
        for (let j = 0; j < sr; j++) {
          const r = row(block.r0 - HALO + j);
          const pageRow = Math.floor(r / PAGE_SIDE) * pageCols,
            within = (r % PAGE_SIDE) * PAGE_SIDE;
          for (let i = 0; i < sc; i++) {
            const c = col(block.c0 - HALO + i);
            const record = pages[pageRow + Math.floor(c / PAGE_SIDE)];
            const s = j * sc + i;
            if (!record) {
              heights[s] = fill;
              continue;
            }
            const at = within + (c % PAGE_SIDE);
            heights[s] = record.h[at];
            normals[2 * s] = record.n[2 * at];
            normals[2 * s + 1] = record.n[2 * at + 1];
            walls[2 * s] = record.w[2 * at];
            walls[2 * s + 1] = record.w[2 * at + 1];
          }
        }
      }
      const job = {
        c0: block.c0,
        r0: block.r0,
        nc: block.nc,
        nr: block.nr,
        heights,
        normals,
        walls,
        height: fill,
        block: this.block,
        cols,
        rows,
        xs: Float64Array.from({ length: sc }, (_, i) => this.xs[col(block.c0 - HALO + i)]),
        ys: this.block
          ? Float64Array.from({ length: sr }, (_, j) => this.ys[row(block.r0 - HALO + j)])
          : null,
        stepX: this.stepX,
        stepY: this.stepY,
        cell: this.cell,
        eps: this.spec.eps ?? null,
      };
      if (this.block) {
        job.originZ = this.origin[2];
        // Heights stay absolute in the job, as the cells hold them, and the mesher tests them
        // against `through` before it moves a vertex into the part frame: a triangle all down at
        // the stock's floor is cut through and goes
        job.through = Math.fround(this.box.bottom) + 0.01 * this.cell;
      } else {
        Object.assign(job, {
          radius: this.radius,
          dTheta: this.dTheta,
          aboutY: this.aboutY,
          axisB: this.blank.axisB,
          axisC: this.blank.axisC,
          originB: this.originB,
          originC: this.originC,
          through: -Infinity,
        });
      }
      return job;
    }

    /** A blank's point, along its axis at u and out from it by (b, c), into target at o as x, y, z. */
    point(target, o, u, b, c) {
      const along = u - this.originU,
        across = this.blank.axisB + b - this.originB;
      target[o] = this.aboutY ? across : along;
      target[o + 1] = this.aboutY ? along : across;
      target[o + 2] = this.blank.axisC + c - this.originC;
    }

    /**
     * A block's four walls, a strip of quads down from its outer cells each, and its floor. The
     * index only where the edge is drawn.
     */
    blockEdge(indexed) {
      const { cols, rows } = this;
      // Two vertices per outer cell round the four sides, then the floor's four corners
      const base = 4 * (cols + rows);
      const positions = new Float32Array((base + 4) * 3);
      if (!indexed) return { positions, index: null };
      const index = new Uint32Array((2 * (cols - 1) + 2 * (rows - 1) + 1) * 6);
      let k = 0;
      const quad = (a, b, c, d) => {
        index[k++] = a;
        index[k++] = b;
        index[k++] = c;
        index[k++] = a;
        index[k++] = c;
        index[k++] = d;
      };
      let side = 0;
      for (const length of [cols, rows, cols, rows]) {
        for (let i = 0; i < length - 1; i++) {
          const top = side + 2 * i;
          quad(top + 1, top + 3, top + 2, top);
        }
        side += 2 * length;
      }
      quad(base, base + 3, base + 2, base + 1);
      return { positions, index };
    }

    /**
     * A blank's two end caps: a fan from the axis out to each end column. The index only where
     * the edge is drawn.
     */
    blankEdge(indexed) {
      const rows = this.rows;
      const positions = new Float32Array(2 * (rows + 1) * 3);
      if (!indexed) return { positions, index: null };
      const index = new Uint32Array(2 * rows * 3);
      let k = 0;
      const triangle = (a, b, c) => {
        index[k++] = a;
        index[k++] = this.aboutY ? c : b;
        index[k++] = this.aboutY ? b : c;
      };
      const low = 0,
        high = rows + 1;
      for (let r = 0; r < rows; r++) {
        const next = r < rows - 1 ? r + 1 : 0;
        triangle(low, low + 1 + r, low + 1 + next);
        triangle(high, high + 1 + next, high + 1 + r);
      }
      return { positions, index };
    }

    /** The edge as the stock starts: walls up to its top, or caps out to its radius. */
    writeEdge() {
      const { cols, rows, fill } = this;
      const p = this.edge.positions;
      if (this.block) {
        const b = this.box;
        const [ox, oy, oz] = this.origin;
        let o = 0;
        const put = (x, y, z) => {
          p[o++] = x - ox;
          p[o++] = y - oy;
          p[o++] = z - oz;
        };
        for (let c = 0; c < cols; c++) {
          put(this.colAt[c], b.minY, fill);
          put(this.colAt[c], b.minY, b.bottom);
        }
        for (let r = 0; r < rows; r++) {
          put(b.maxX, this.rowAt[r], fill);
          put(b.maxX, this.rowAt[r], b.bottom);
        }
        for (let c = cols - 1; c >= 0; c--) {
          put(this.colAt[c], b.maxY, fill);
          put(this.colAt[c], b.maxY, b.bottom);
        }
        for (let r = rows - 1; r >= 0; r--) {
          put(b.minX, this.rowAt[r], fill);
          put(b.minX, this.rowAt[r], b.bottom);
        }
        put(b.minX, b.minY, b.bottom);
        put(b.maxX, b.minY, b.bottom);
        put(b.maxX, b.maxY, b.bottom);
        put(b.minX, b.maxY, b.bottom);
      } else {
        for (const end of [0, 1]) {
          const start = end * (rows + 1),
            c = end ? cols - 1 : 0;
          this.point(p, start * 3, this.colAt[c], 0, 0);
          for (let r = 0; r < rows; r++) {
            this.point(
              p,
              (start + 1 + r) * 3,
              this.colAt[c],
              fill * this.sin[r],
              fill * this.cos[r],
            );
          }
        }
      }
    }

    /** The stock's box in the part frame: {min, max} as [x, y, z]. */
    extent() {
      const [ox, oy, oz] = this.origin;
      if (this.block) {
        const b = this.box;
        return {
          min: [b.minX - ox, b.minY - oy, b.bottom - oz],
          max: [b.maxX - ox, b.maxY - oy, b.top - oz],
        };
      }
      const { from, to, axisB, axisC, radius } = this.blank;
      const min = [0, 0, axisC - radius - oz],
        max = [0, 0, axisC + radius - oz];
      const along = this.aboutY ? 1 : 0,
        across = this.aboutY ? 0 : 1;
      min[along] = from - this.origin[along];
      max[along] = to - this.origin[along];
      min[across] = axisB - radius - this.origin[across];
      max[across] = axisB + radius - this.origin[across];
      return { min, max };
    }
  }

  const meshBytes = (mesh) =>
    mesh.positions.byteLength + mesh.normals.byteLength + mesh.index.byteLength;

  /**
   * A final's key in StockFinals: its block and a 64-bit hash, in two 32-bit lanes, of every
   * channel of the slice it is meshed from. While the spec holds, a final depends on nothing
   * else.
   */
  function finalKey(number, job) {
    const { heights, normals, walls } = job;
    let a = 0x811c9dc5 ^ number,
      b = 0x2545f491 ^ number;
    for (const words of [
      new Uint32Array(heights.buffer, heights.byteOffset, heights.length),
      new Uint32Array(normals.buffer, normals.byteOffset, normals.length >> 1),
      new Uint16Array(walls.buffer, walls.byteOffset, walls.length >> 1),
    ]) {
      for (let k = 0; k < words.length; k++) {
        const w = words[k];
        a = Math.imul(a ^ w, 0x01000193);
        let m = Math.imul(w, 0xcc9e2d51);
        m = Math.imul((m << 15) | (m >>> 17), 0x1b873593);
        b ^= m;
        b = (Math.imul((b << 13) | (b >>> 19), 5) + 0xe6546b64) | 0;
      }
    }
    return `${number}:${(a >>> 0).toString(36)}:${(b >>> 0).toString(36)}`;
  }

  /**
   * Finals kept by finalKey, so a block that comes back to a slice it had, on a replay or a
   * scrub back, shows its final again without meshing it. Past `budget` bytes the least recently
   * used go first. It keeps copies and hands out copies: a batch moves the buffers it sends.
   */
  class StockFinals {
    /** @param {number} budget - bytes */
    constructor(budget) {
      this.budget = budget;
      this.bytes = 0;
      this.meshes = new Map(); // by key, the least recently used first
    }

    /** A copy of the final kept for `key`, or null. */
    get(key) {
      const mesh = this.meshes.get(key);
      if (!mesh) return null;
      this.meshes.delete(key);
      this.meshes.set(key, mesh);
      return {
        positions: mesh.positions.slice(),
        normals: mesh.normals.slice(),
        index: mesh.index.slice(),
        ms: 0,
      };
    }

    /** Keeps a copy of a final. */
    set(key, mesh) {
      if (this.meshes.has(key)) return;
      const kept = {
        positions: mesh.positions.slice(),
        normals: mesh.normals.slice(),
        index: mesh.index.slice(),
      };
      this.meshes.set(key, kept);
      this.bytes += meshBytes(kept);
      for (const [old, gone] of this.meshes) {
        if (this.bytes <= this.budget) break;
        this.meshes.delete(old);
        this.bytes -= meshBytes(gone);
      }
    }
  }

  /**
   * The carved stock as the stock worker keeps it: every channel of every cell as the carvers'
   * patches leave them, and the blocks those patches reach, meshed in two passes. A patch gives
   * each block whose slice it reaches a new version. A round meshes the blocks dirty when it
   * opens as previews, undecimated, against the cells as they stood then, so its blocks agree
   * along every seam, and sends them together when it closes, or what it has so far once it
   * runs past ROUND_MS. A preview shows the cells exactly, with more triangles. Once its block
   * has gone QUIET_MS without a patch, a final, decimated from the cells as they stand, takes
   * its place, unless a patch reaches the block before the final comes back. Both keep the
   * same border vertices, so a swap never cracks a seam. Jobs of either kind go to whoever is
   * free (StockControl).
   * With a view from the page, dirty blocks off screen stay out of the rounds, so playback does
   * not wait for them, and get a final once quiet, after the blocks on screen. A final kept in
   * the StockFinals for its slice goes out at once, with no meshing.
   */
  class StockSurface extends StockGrid {
    /**
     * @param {Object} spec - StockModel.specOf's
     * @param {?StockFinals} [finals] - finals kept for this spec, from one surface to the next
     */
    constructor(spec, finals = null) {
      super(spec, { edgeIndex: false });
      this.cells = new ROOT.StockPages(this.cols, this.rows, this.fill, null);
      for (const block of this.blocks) {
        block.version = 0; // patches that reached its slice
        block.meshing = 0; // the version the round in hand meshes it at
        block.patch = -1; // the last patch to reach it, so a patch counts once per block
        block.dirtyAt = 0; // when a patch last made it dirty, for the debug line's waits
        block.touchedAt = 0; // when a patch last reached it
        block.shown = 0; // the version of the triangles last sent
        block.shownFinal = true; // they are final, or flat: nothing finer of that version comes
        block.previewBytes = 0; // its preview's bytes while one is on show
        block.finalOut = false; // a final of it is out
        block.checked = -1; // the version last looked up in the finals kept, under `key`
        block.key = null;
      }
      this.finals = finals;
      this.seen = null; // the blocks the page's camera sees, 1 by number; null sees them all
      this.patches = 0;
      this.patchAt = 0; // when the latest patch landed
      this.dirty = new Set(); // blocks whose triangles lack a patch, by number, oldest first
      // Blocks on show as a preview, by number, the latest sent last: each gets a final once quiet
      this.hot = new Set();
      this.previewBytes = 0; // the previews on show, together
      this.finalsOut = 0;
      this.round = null;
      this.opened = -Infinity; // when the last round opened
      // How far the program was carved when the last round to close opened: the triangles sent
      // show the stock that far
      this.meshedAt = { move: 0, f: 0 };
      this.ready = []; // blocks meshed and not yet sent: {number, version, final, mesh}
      // The edge's floats written since the last batch, as [edgeFrom, edgeTo). The page builds
      // the edge as the stock starts for itself
      this.edgeFrom = Infinity;
      this.edgeTo = 0;
      this.stats = emptyStats();
      this.toolDirection = [0, 0, 1]; // toolAxis writes here
    }

    /**
     * The blocks the page's camera sees, 1 by number. Null, or a view of another stock's
     * blocks, sees them all.
     */
    setView(seen) {
      this.seen = seen !== null && seen.length === this.blocks.length ? seen : null;
    }

    /**
     * Writes a patch's cells, the edge where they reach it, and gives each block whose slice
     * holds them a new version to mesh.
     * @param {Int32Array} spans - [row, first column, last column] per changed row
     * @param {Float32Array} h - the spans' heights, in order; n and w their normals and walls
     */
    applyPatch(spans, h, n, w) {
      this.patches++;
      this.patchAt = performance.now();
      this.cells.unpack(spans, h, n, w);
      let at = 0;
      for (let k = 0; k < spans.length; k += 3) {
        const r = spans[k],
          c0 = spans[k + 1],
          c1 = spans[k + 2];
        this.writeEdgeSpan(r, c0, c1, h, at);
        this.touch(r, c0, c1);
        at += c1 - c0 + 1;
      }
    }

    /** A new version for every block whose slice holds cells (c0..c1, r). */
    touch(r, c0, c1) {
      const { HALO, TILE } = ROOT.StockMesher;
      const { blockCols, blockRows, blocks, starts } = this;
      const home = (k, count) => Math.min(count - 1, Math.floor(k / TILE));
      // A blank's row r stands again a turn on and a turn back in the slices across its seam
      const along = this.block ? [r] : [r, r + this.rows, r - this.rows];
      for (const v of along) {
        const rowHome = home(
          Math.max(0, Math.min(v, this.block ? this.rows - 1 : this.rows)),
          blockRows,
        );
        for (let br = Math.max(0, rowHome - 1); br <= Math.min(blockRows - 1, rowHome + 1); br++) {
          const first = blocks[br * blockCols];
          if (v < first.r0 - HALO || v > first.r0 + first.nr - 1 + HALO) continue;
          const low = home(c0, blockCols),
            high = home(c1, blockCols);
          for (let bc = Math.max(0, low - 1); bc <= Math.min(blockCols - 1, high + 1); bc++) {
            const from = starts[bc] - HALO,
              to = starts[bc] + blocks[bc].nc - 1 + HALO;
            if (c1 < from || c0 > to) continue;
            const block = blocks[br * blockCols + bc];
            if (block.patch === this.patches) continue;
            block.patch = this.patches;
            block.version++;
            block.touchedAt = this.patchAt;
            if (!this.dirty.has(block.number)) block.dirtyAt = this.patchAt;
            this.dirty.add(block.number);
          }
        }
      }
    }

    /**
     * The edge vertices over cells (c0..c1, r) from values[at...]: a block's wall tops along its
     * outer rows and columns, a blank's cap rims at its end columns.
     */
    writeEdgeSpan(r, c0, c1, values, at) {
      const { cols, rows } = this;
      const p = this.edge.positions;
      if (this.block) {
        const oz = this.origin[2];
        if (r === 0) {
          for (let c = c0; c <= c1; c++) p[c * 6 + 2] = values[at + c - c0] - oz;
          this.edgeWrote(2 * c0, 2 * c1);
        }
        if (r === rows - 1) {
          const base = 2 * cols + 2 * rows;
          for (let c = c0; c <= c1; c++) {
            p[(base + 2 * (cols - 1 - c)) * 3 + 2] = values[at + c - c0] - oz;
          }
          this.edgeWrote(base + 2 * (cols - 1 - c1), base + 2 * (cols - 1 - c0));
        }
        if (c1 === cols - 1) {
          const vertex = 2 * cols + 2 * r;
          p[vertex * 3 + 2] = values[at + c1 - c0] - oz;
          this.edgeWrote(vertex, vertex);
        }
        if (c0 === 0) {
          const vertex = 4 * cols + 2 * rows + 2 * (rows - 1 - r);
          p[vertex * 3 + 2] = values[at] - oz;
          this.edgeWrote(vertex, vertex);
        }
        return;
      }
      if (c0 === 0) {
        const rho = values[at];
        this.point(p, (1 + r) * 3, this.colAt[0], rho * this.sin[r], rho * this.cos[r]);
        this.edgeWrote(1 + r, 1 + r);
      }
      if (c1 === cols - 1) {
        const rho = values[at + c1 - c0];
        const vertex = rows + 2 + r;
        this.point(p, vertex * 3, this.colAt[cols - 1], rho * this.sin[r], rho * this.cos[r]);
        this.edgeWrote(vertex, vertex);
      }
    }

    /** Edge vertices first..last written: the next batch sends their floats. */
    edgeWrote(first, last) {
      this.edgeFrom = Math.min(this.edgeFrom, 3 * first);
      this.edgeTo = Math.max(this.edgeTo, 3 * last + 3);
    }

    /**
     * The grid place under a tool tip at program point [x, y, ...] and `turn`, as [column, row]:
     * where meshing starts.
     */
    placeOf(point, turn) {
      if (this.block) {
        const b = this.box;
        return [
          ((point[0] - b.minX) / (b.maxX - b.minX)) * (this.cols - 1),
          ((point[1] - b.minY) / (b.maxY - b.minY)) * (this.rows - 1),
        ];
      }
      const { from, to } = this.blank;
      const u = this.aboutY ? point[1] : point[0];
      // The ray the tool points down
      const axis = ROOT.ToolpathWalker.toolAxis(turn, this.aboutY, this.toolDirection);
      const facing = Math.atan2(this.aboutY ? axis[0] : axis[1], axis[2]) / this.dTheta;
      return [
        ((u - from) / (to - from)) * (this.cols - 1),
        ((facing % this.rows) + this.rows) % this.rows,
      ];
    }

    /**
     * The carvers go back to a checkpoint: the triangles show the stock carved further than the
     * cells are about to be, so until a round opened after this closes, they count as showing
     * it carved no further than the start.
     */
    rewind() {
      this.meshedAt = { move: 0, f: 0 };
      if (this.round !== null) this.round.carvedAt = { move: 0, f: 0 };
    }

    /**
     * Whether blocks on screen wait for triangles: a round under way, or dirty ones for the
     * next.
     */
    busy() {
      return this.round !== null || this.dirtyInView();
    }

    /** Whether a dirty block is on screen. */
    dirtyInView() {
      const seen = this.seen;
      if (seen === null) return this.dirty.size > 0;
      for (const number of this.dirty) {
        if (seen[number]) return true;
      }
      return false;
    }

    /** ms until the next round may open: 0 when it may now, Infinity with nothing to mesh. */
    nextRoundIn(now) {
      if (this.round !== null || !this.dirtyInView()) return Infinity;
      return Math.max(0, this.opened + ROUND_EVERY_MS - now);
    }

    /**
     * Calls visit(block) for each block that may get a final once quiet, those on screen first,
     * until visit returns true: on show as a preview of its version, or dirty off screen, with
     * no final out.
     * @returns {boolean} whether visit stopped it
     */
    eachCandidate(visit) {
      const seen = this.seen;
      for (const number of this.hot) {
        const block = this.blocks[number];
        if (seen !== null && !seen[number]) continue;
        if (!block.finalOut && block.shown === block.version && visit(block)) return true;
      }
      if (seen === null) return false;
      for (const number of this.hot) {
        const block = this.blocks[number];
        if (seen[number]) continue;
        if (!block.finalOut && block.shown === block.version && visit(block)) return true;
      }
      for (const number of this.dirty) {
        const block = this.blocks[number];
        if (!seen[number] && !block.finalOut && visit(block)) return true;
      }
      return false;
    }

    /**
     * ms until a block goes quiet, for a final: 0 when one has and waits to be looked up in the
     * finals kept; Infinity with none to wait for. One looked up there waits for a free mesher,
     * which pumps again.
     */
    nextQuietIn(now) {
      let soonest = Infinity;
      this.eachCandidate((block) => {
        const wait = block.touchedAt + QUIET_MS - now;
        if (wait > 0) soonest = Math.min(soonest, wait);
        else if (this.finals !== null && block.checked !== block.version) soonest = 0;
        return soonest === 0;
      });
      return soonest;
    }

    /** Whether a block may get a final now. */
    hasFinal(now) {
      return this.eachCandidate((block) => now - block.touchedAt >= QUIET_MS);
    }

    /**
     * Opens a round on the dirty blocks on screen, nearest `near` first, then oldest, reading a
     * snapshot of the cells, so patches landing meanwhile wait for the next round.
     * @param {?number[]} near - placeOf's, or null
     * @param {Object} carvedAt - how far the cells are carved: the round shows the stock that far
     */
    openRound(near, now, carvedAt) {
      const seen = this.seen;
      const blocks = [];
      for (const number of this.dirty) {
        if (seen !== null && !seen[number]) continue;
        const block = this.blocks[number];
        block.meshing = block.version;
        this.stats.opened++;
        this.stats.waited += now - block.dirtyAt;
        blocks.push(block);
      }
      for (const block of blocks) this.dirty.delete(block.number);
      if (near) {
        const [c, r] = near;
        const rows = this.rows;
        const away = (block) => {
          const dc = block.c0 + block.nc / 2 - c;
          let dr = Math.abs(block.r0 + block.nr / 2 - r);
          if (!this.block) dr = Math.min(dr, rows - dr);
          return dc * dc + dr * dr;
        };
        blocks.sort((a, b) => away(a) - away(b));
      }
      if (this.stats.started === 0) this.stats.started = now;
      this.opened = now;
      this.round = {
        blocks,
        next: 0,
        retry: [], // taken jobs whose mesher went, for another to take
        pending: 0, // jobs out
        meshed: [],
        frozen: this.cells.snapshot(),
        started: now,
        carvedAt: { ...carvedAt },
      };
    }

    /** Whether the round has blocks nobody has taken. */
    hasJobs() {
      const round = this.round;
      return round !== null && (round.retry.length > 0 || round.next < round.blocks.length);
    }

    /**
     * The round's next block to mesh as a preview, as {round, final, number, version, job}, or
     * null. The job holds its own copy of the cells, so the snapshot thaws once the last one is
     * cut.
     */
    takeJob() {
      const round = this.round;
      if (round === null) return null;
      let taken = round.retry.pop() ?? null;
      if (taken === null) {
        if (round.next >= round.blocks.length) return null;
        const block = round.blocks[round.next++];
        const job = this.job(block, round.frozen.pages);
        job.preview = true;
        taken = { round, final: false, number: block.number, version: block.meshing, job };
        if (round.next === round.blocks.length) {
          this.cells.thaw(round.frozen);
          round.frozen = null;
        }
      }
      round.pending++;
      return taken;
    }

    /**
     * Looks a block up in the finals kept, by its slice as it stands: one found goes out at
     * once.
     * @returns {?Object} the block's job when none was found; null when one was
     */
    lookUp(block) {
      const job = this.job(block, this.cells.pages);
      block.checked = block.version;
      block.key = finalKey(block.number, job);
      const mesh = this.finals.get(block.key);
      if (mesh === null) return job;
      this.stats.cached++;
      this.show({ number: block.number, version: block.version, final: true, mesh });
      return null;
    }

    /**
     * Looks up in the finals kept, for up to budgetMs, the blocks quiet now that have not been
     * at their version: those found go out with no meshing.
     */
    fromKept(now, budgetMs) {
      if (this.finals === null) return;
      const started = performance.now();
      let found = false;
      this.eachCandidate((block) => {
        if (now - block.touchedAt < QUIET_MS || block.checked === block.version) return false;
        if (this.lookUp(block) === null) found = true;
        return performance.now() - started >= budgetMs;
      });
      if (found) this.settled();
    }

    /**
     * A final for the quiet block that waited longest, those on screen first, as {final,
     * number, version, key, job}, or null. It reads the cells as they stand: a quiet block's
     * slice, halo included, is as its preview read it, since a change would have reached the
     * block. One found in the finals kept goes out at once instead.
     */
    takeFinal(now) {
      let taken = null,
        found = false;
      this.eachCandidate((block) => {
        if (now - block.touchedAt < QUIET_MS) return false;
        let job = null;
        if (this.finals !== null && block.checked !== block.version) {
          job = this.lookUp(block);
          if (job === null) {
            found = true;
            return false;
          }
        }
        job ??= this.job(block, this.cells.pages);
        block.finalOut = true;
        this.finalsOut++;
        if (this.stats.started === 0) this.stats.started = now;
        const { number, version, key } = block;
        taken = { final: true, number, version, key, job };
        return true;
      });
      if (found) this.settled();
      return taken;
    }

    /**
     * A taken block's triangles. A preview goes out with its round. A final goes out at once,
     * and is kept for its slice, unless a patch reached its block while it was meshed: the
     * preview that patch brings replaces it. A reply from a round already given up on is
     * dropped.
     * @param {'here'|'mesher'|'carver'} [by] - who meshed it
     */
    finishJob(taken, mesh, by = 'here') {
      const stats = this.stats;
      if (by === 'mesher') stats.byMesher++;
      else if (by === 'carver') stats.byCarver++;
      if (mesh.preview) {
        stats.previews++;
        stats.previewMs += mesh.ms;
      } else {
        stats.finals++;
        stats.finalMs += mesh.ms;
        if (mesh.stages) {
          stats.timed++;
          stats.built += mesh.built;
          stats.kept += mesh.index.length / 3;
          for (let k = 0; k < mesh.stages.length; k++) stats.stages[k] += mesh.stages[k];
        }
      }
      if (taken.final) {
        const block = this.blocks[taken.number];
        block.finalOut = false;
        this.finalsOut--;
        if (taken.version !== block.version) {
          stats.overtaken++;
        } else {
          if (taken.key !== null) this.finals?.set(taken.key, mesh);
          this.show({ number: taken.number, version: taken.version, final: true, mesh });
        }
        this.settled();
        return;
      }
      const round = this.round;
      if (taken.round !== round) return;
      round.pending--;
      const { number, version } = taken;
      round.meshed.push({ number, version, final: !mesh.preview, mesh });
      this.settle(round);
    }

    /**
     * A block's triangles into the next batch. A preview joins the blocks waiting for a final,
     * the latest last; a final or a flat tile leaves them. Triangles older than those on show,
     * as a round's preview behind a final taken off screen meanwhile, are dropped.
     */
    show(out) {
      const block = this.blocks[out.number];
      if (out.version < block.shown) return;
      if (out.version === block.shown && block.shownFinal && !out.final) return;
      const bytes = out.final ? 0 : meshBytes(out.mesh);
      block.shown = out.version;
      block.shownFinal = out.final;
      if (out.version === block.version) this.dirty.delete(out.number);
      this.previewBytes += bytes - block.previewBytes;
      block.previewBytes = bytes;
      this.hot.delete(out.number);
      if (!out.final) this.hot.add(out.number);
      this.ready.push(out);
    }

    /** A taken block its mesher failed on: it keeps its triangles until a patch changes it. */
    dropJob(taken) {
      const block = this.blocks[taken.number];
      if (taken.final) {
        // The same final would fail again: what is on show stays
        block.finalOut = false;
        this.finalsOut--;
        if (taken.version === block.version) {
          this.hot.delete(taken.number);
          this.dirty.delete(taken.number);
          this.previewBytes -= block.previewBytes;
          block.previewBytes = 0;
        }
        this.settled();
        return;
      }
      const round = this.round;
      if (taken.round !== round) return;
      round.pending--;
      // None of this version are coming: what is on show stays as it is
      block.shown = Math.max(block.shown, taken.version);
      block.shownFinal = true;
      this.hot.delete(taken.number);
      this.previewBytes -= block.previewBytes;
      block.previewBytes = 0;
      this.settle(round);
    }

    /** A taken block whose mesher went: another takes it. */
    requeue(taken) {
      if (taken.final) {
        this.blocks[taken.number].finalOut = false;
        this.finalsOut--;
        return;
      }
      const round = this.round;
      if (taken.round !== round) return;
      round.pending--;
      round.retry.push(taken);
    }

    /**
     * Meshes blocks here for up to budgetMs: the round's previews, then finals if `finals`.
     * @returns {boolean} whether blocks are left that this thread may take now
     */
    meshHere(budgetMs, finals) {
      const started = performance.now();
      for (;;) {
        const taken = this.takeJob() ?? (finals ? this.takeFinal(performance.now()) : null);
        if (taken === null) break;
        let mesh = null;
        try {
          mesh = ROOT.StockMesher.mesh(taken.job);
        } catch (err) {
          console.warn(`[StockMesher] block ${taken.number} failed:`, err);
        }
        if (mesh) this.finishJob(taken, mesh);
        else this.dropJob(taken);
        if (performance.now() - started >= budgetMs) break;
      }
      return this.hasJobs() || (finals && this.hasFinal(performance.now()));
    }

    /**
     * Sends what a round has meshed once it runs past ROUND_MS, and closes it when every block
     * is back: its blocks go out together and the stock shows `carvedAt`.
     */
    settle(round) {
      const done = !this.hasJobs() && round.pending === 0;
      if (done || performance.now() - round.started >= ROUND_MS) {
        for (const out of round.meshed) this.show(out);
        round.meshed = [];
      }
      if (!done) return;
      if (round.frozen) this.cells.thaw(round.frozen);
      this.round = null;
      this.stats.rounds++;
      this.stats.roundMs += performance.now() - round.started;
      this.meshedAt = round.carvedAt;
      this.settled();
    }

    /** The debug line, once nothing is left to mesh. */
    settled() {
      if (this.round !== null || this.finalsOut > 0) return;
      if (this.dirty.size === 0 && this.hot.size === 0) this.idle();
    }

    /** Nothing left to mesh: what the meshing did since the last time, for the console. */
    idle() {
      const s = this.stats;
      if (s.previews + s.finals + s.cached === 0) return;
      const took = Math.round(performance.now() - s.started);
      const per = (ms, count) => (count > 0 ? (ms / count).toFixed(1) : '-');
      let line =
        `${s.previews} previews of ${per(s.previewMs, s.previews)} ms, ${s.finals} finals of ` +
        `${per(s.finalMs, s.finals)} ms and ${s.cached} from those kept in ${took} ms, ` +
        `${s.overtaken} finals overtaken; ${s.byMesher} by meshers, ${s.byCarver} by carvers; ` +
        `${s.rounds} rounds of ${per(s.roundMs, s.rounds)} ms, ` +
        `${per(s.waited, s.opened)} ms a block waited for one`;
      if (s.timed > 0) {
        const names = ['decode', 'planes', 'build', 'seam', 'border', 'decimate'];
        const ms = names.map((name, k) => `${name} ${(s.stages[k] / s.timed).toFixed(2)}`);
        const kept = Math.round((100 * s.kept) / Math.max(1, s.built));
        line += `; a final's ms: ${ms.join(', ')}; ${kept}% of its triangles kept`;
      }
      if (this.finals !== null) {
        const mb = (this.finals.bytes / 1048576).toFixed(1);
        line += `; ${this.finals.meshes.size} finals kept, ${mb} MB`;
      }
      this.debug(line);
      this.stats = emptyStats();
    }

    /** Whether takeBatch has something to send. */
    hasBatch() {
      return this.ready.length > 0 || this.edgeTo > this.edgeFrom;
    }

    /**
     * The blocks meshed since the last call, and the edge's floats written, cleared for the next
     * batch.
     * @param {Transferable[]} transfer - receives the buffers the batch moves
     * @returns {{blocks: Object[], edge: ?{at: number, positions: Float32Array}}}
     */
    takeBatch(transfer) {
      const blocks = this.ready;
      this.ready = [];
      for (const { mesh } of blocks) {
        transfer.push(mesh.positions.buffer, mesh.normals.buffer, mesh.index.buffer);
      }
      let edge = null;
      if (this.edgeTo > this.edgeFrom) {
        const positions = this.edge.positions.slice(this.edgeFrom, this.edgeTo);
        edge = { at: this.edgeFrom, positions };
        transfer.push(positions.buffer);
        this.edgeFrom = Infinity;
        this.edgeTo = 0;
      }
      return { blocks, edge };
    }

    debug(message, data = null) {
      DebugLog.log('StockSurface', message, data);
    }
  }

  /**
   * The carved stock's triangles as the page draws them: each block's as the stock worker's
   * batches leave them, and the edge. A block no batch has reached is flat, meshed here once and
   * kept for reset(). Other triangles go to the renderer once, through takeMeshed(), and are not
   * kept here: the renderer's buffers hold them.
   */
  class StockTiles extends StockGrid {
    /** @param {Object} spec - StockModel.specOf's */
    constructor(spec) {
      super(spec);
      const { min, max } = this.edge;
      for (const block of this.blocks) {
        block.flat = ROOT.StockMesher.mesh(this.job(block));
        block.meshed = 0; // the version its triangles are of
        block.final = true; // they are final or flat: nothing finer of that version comes
        block.triangles = block.flat.index.length / 3;
        this.blockBounds(block, min, max);
      }
      this.flatEdge = this.edge.positions.slice();
      this.meshed = null; // triangles new to the renderer, by block number; null with none
      // The edge's floats new to the renderer, as [edgeFrom, edgeTo): none yet, as the renderer
      // builds the edge from the positions as they stand
      this.edgeFrom = Infinity;
      this.edgeTo = 0;
    }

    /**
     * The stock as it starts, in place, when the stock worker starts it over: every block flat
     * again and the edge as built, all new to the renderer, which rewrites its own buffers.
     */
    reset() {
      this.meshed = new Map();
      for (const block of this.blocks) {
        block.meshed = 0;
        block.final = true;
        block.triangles = block.flat.index.length / 3;
        this.meshed.set(block.number, block.flat);
      }
      this.edge.positions.set(this.flatEdge);
      this.edgeFrom = 0;
      this.edgeTo = this.edge.positions.length;
    }

    /**
     * A batch from the stock worker: a block's triangles taken if of a newer version than its
     * own, or the final of the version on show; the edge's floats written in place.
     */
    apply(batch) {
      for (const { number, version, final, mesh } of batch.blocks) {
        const block = this.blocks[number];
        if (version < block.meshed) continue;
        if (version === block.meshed && (block.final || !final)) continue;
        block.meshed = version;
        block.final = final;
        block.triangles = mesh.index.length / 3;
        (this.meshed ??= new Map()).set(number, mesh);
      }
      if (batch.edge) {
        const { at, positions } = batch.edge;
        this.edge.positions.set(positions, at);
        this.edgeFrom = Math.min(this.edgeFrom, at);
        this.edgeTo = Math.max(this.edgeTo, at + positions.length);
      }
    }

    /** The triangles new since the last call, by block number, or null with none. */
    takeMeshed() {
      const meshed = this.meshed;
      this.meshed = null;
      return meshed;
    }

    /** The edge's floats new since the last call, as {from, to}, or null with none. */
    takeEdge() {
      if (this.edgeTo <= this.edgeFrom) return null;
      const range = { from: this.edgeFrom, to: this.edgeTo };
      this.edgeFrom = Infinity;
      this.edgeTo = 0;
      return range;
    }

    /** Triangles the blocks draw now. */
    triangles() {
      let count = 0;
      for (const block of this.blocks) count += block.triangles;
      return count;
    }

    /**
     * A block's box in the part frame, for culling: a block's columns and rows over the stock's
     * height; a blank block's sector, its rows' rays from the axis out to the radius, a cell
     * wider all round.
     */
    blockBounds(block, min, max) {
      const c1 = block.c0 + block.nc - 1;
      if (this.block) {
        block.min = [this.xs[block.c0], this.ys[block.r0], min[2]];
        block.max = [this.xs[c1], this.ys[block.r0 + block.nr - 1], max[2]];
        return;
      }
      const { rows, radius, sin, cos, dTheta } = this;
      let lowB = 0,
        highB = 0,
        lowC = 0,
        highC = 0;
      for (let j = 0; j < block.nr; j++) {
        const r = (block.r0 + j) % rows;
        lowB = Math.min(lowB, radius * sin[r]);
        highB = Math.max(highB, radius * sin[r]);
        lowC = Math.min(lowC, radius * cos[r]);
        highC = Math.max(highC, radius * cos[r]);
      }
      const pad = radius * dTheta;
      block.min = [0, 0, 0];
      block.max = [0, 0, 0];
      this.point(block.min, 0, this.colAt[block.c0], lowB - pad, lowC - pad);
      this.point(block.max, 0, this.colAt[c1], highB + pad, highC + pad);
      for (let k = 0; k < 3; k++) {
        const low = Math.min(block.min[k], block.max[k]);
        block.max[k] = Math.max(block.min[k], block.max[k]);
        block.min[k] = low;
      }
    }
  }

  ROOT.StockSurface = StockSurface;
  ROOT.StockFinals = StockFinals;
  ROOT.StockTiles = StockTiles;
})();