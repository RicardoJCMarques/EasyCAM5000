/*!
 * @file        toolpath/toolpath-walker.js
 * @description Toolpath walks - a program's moves as straight pieces in the part's frame, turned by the rotary axis where the part turns, for drawing, highlighting and sweeping the tool through the stock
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
  // Segments per vertex buffer: 24 MB, far inside the 256 MB buffer every WebGPU device must allow
  const CHUNK = 1 << 20;
  // Picking's index: 2^BLOCK_SHIFT segments a block, 2^SUPER_SHIFT blocks a super-block. The
  // drawing carries the shifts, so picking reads them
  const BLOCK_SHIFT = 8;
  const SUPER_SHIFT = 4;
  const BLOCK_SEGS = 1 << BLOCK_SHIFT;
  const SUPER_BLOCKS = 1 << SUPER_SHIFT;
  const FIRST_CAPACITY = 1024;

  /**
   * Segment vertices in Float32 buffers of at most CHUNK segments, with a
   * 2-level spatial AABB index (256-segment blocks and 16-block super-blocks)
   * for fast ray picking.
   */
  class SegmentBuffers {
    constructor() {
      this.done = [];
      this.data = new Float32Array(FIRST_CAPACITY * 6);
      this.length = 0;
      this.count = 0;
      this.blocks = new Float32Array(Math.ceil(CHUNK / BLOCK_SEGS) * 6);
      this.supers = new Float32Array(Math.ceil(CHUNK / (BLOCK_SEGS * SUPER_BLOCKS)) * 6);
      this.blockCount = 0;
      this.superCount = 0;
      this._resetBlock();
      this._resetSuper();
    }

    _resetBlock() {
      this.bMinX = Infinity;
      this.bMinY = Infinity;
      this.bMinZ = Infinity;
      this.bMaxX = -Infinity;
      this.bMaxY = -Infinity;
      this.bMaxZ = -Infinity;
    }

    _resetSuper() {
      this.sMinX = Infinity;
      this.sMinY = Infinity;
      this.sMinZ = Infinity;
      this.sMaxX = -Infinity;
      this.sMaxY = -Infinity;
      this.sMaxZ = -Infinity;
    }

    _flushBlock() {
      const bo = this.blockCount++ * 6;
      this.blocks[bo] = this.bMinX;
      this.blocks[bo + 1] = this.bMinY;
      this.blocks[bo + 2] = this.bMinZ;
      this.blocks[bo + 3] = this.bMaxX;
      this.blocks[bo + 4] = this.bMaxY;
      this.blocks[bo + 5] = this.bMaxZ;
      if (this.bMinX < this.sMinX) this.sMinX = this.bMinX;
      if (this.bMinY < this.sMinY) this.sMinY = this.bMinY;
      if (this.bMinZ < this.sMinZ) this.sMinZ = this.bMinZ;
      if (this.bMaxX > this.sMaxX) this.sMaxX = this.bMaxX;
      if (this.bMaxY > this.sMaxY) this.sMaxY = this.bMaxY;
      if (this.bMaxZ > this.sMaxZ) this.sMaxZ = this.bMaxZ;
      this._resetBlock();
      if (this.blockCount % SUPER_BLOCKS === 0) this._flushSuper();
    }

    _flushSuper() {
      if (this.sMinX > this.sMaxX) return;
      const so = this.superCount++ * 6;
      this.supers[so] = this.sMinX;
      this.supers[so + 1] = this.sMinY;
      this.supers[so + 2] = this.sMinZ;
      this.supers[so + 3] = this.sMaxX;
      this.supers[so + 4] = this.sMaxY;
      this.supers[so + 5] = this.sMaxZ;
      this._resetSuper();
    }

    push(x1, y1, z1, x2, y2, z2) {
      if (this.length === this.data.length) {
        if (this.data.length === CHUNK * 6) {
          this._flushSuper();
          this.done.push({
            positions: this.data,
            blocks: this.blocks.slice(0, this.blockCount * 6),
            supers: this.supers.slice(0, this.superCount * 6)
          });
          this.data = new Float32Array(FIRST_CAPACITY * 6);
          this.length = 0;
          this.count = 0;
          this.blockCount = 0;
          this.superCount = 0;
        } else {
          const grown = new Float32Array(Math.min(this.data.length * 2, CHUNK * 6));
          grown.set(this.data);
          this.data = grown;
        }
      }
      const d = this.data;
      let n = this.length;
      d[n++] = x1;
      d[n++] = y1;
      d[n++] = z1;
      d[n++] = x2;
      d[n++] = y2;
      d[n++] = z2;
      this.length = n;
      const loX = x1 < x2 ? x1 : x2, hiX = x1 > x2 ? x1 : x2;
      const loY = y1 < y2 ? y1 : y2, hiY = y1 > y2 ? y1 : y2;
      const loZ = z1 < z2 ? z1 : z2, hiZ = z1 > z2 ? z1 : z2;
      if (loX < this.bMinX) this.bMinX = loX;
      if (loY < this.bMinY) this.bMinY = loY;
      if (loZ < this.bMinZ) this.bMinZ = loZ;
      if (hiX > this.bMaxX) this.bMaxX = hiX;
      if (hiY > this.bMaxY) this.bMaxY = hiY;
      if (hiZ > this.bMaxZ) this.bMaxZ = hiZ;
      this.count++;
      if ((this.count & (BLOCK_SEGS - 1)) === 0) this._flushBlock();
    }

    /** The full buffers, then the last one trimmed to what it holds, each with its first segment. */
    finish() {
      const list = [...this.done];
      if (this.length > 0) {
        if ((this.count & (BLOCK_SEGS - 1)) !== 0) this._flushBlock();
        this._flushSuper();
        list.push({
          positions: this.data.slice(0, this.length),
          blocks: this.blocks.slice(0, this.blockCount * 6),
          supers: this.supers.slice(0, this.superCount * 6)
        });
      }
      let first = 0;
      return list.map(entry => {
        const chunk = {
          positions: entry.positions,
          blocks: entry.blocks,
          supers: entry.supers,
          first,
          count: entry.positions.length / 6
        };
        first += chunk.count;
        return chunk;
      });
    }
  }

  /**
   * A program's path in the part's frame. Without a frame the part's frame
   * is the program's. With one, the part turns on the rotary axis while the
   * tool stays upright: a program point p at turn t sits at R(-t)(p - axis)
   * + axis in the part's frame, which is the sign every 3D view and the CAM
   * export agree on. The turn comes from the rotary word (degrees under
   * a-word, arc length at the blank's radius under a-linear) or, under
   * wrapped-linear, from Y, which then carries no position: the tool stays
   * over the axis.
   * A move is cut into equal steps of its parameter, so piece k of n spans
   * k/n to (k+1)/n of it: arcs by the house's arc rule, turning moves by
   * the same rule at their farthest reach from the axis, other moves whole.
   * The turn's sign is one convention across these sites; flip them together
   * or not at all:
   *  - this walker's place, R(-turn), and toolAxis
   *  - ProgramLayer3D's pivot turn R(+turn), place's inverse
   *  - CylinderStock.stamp, through toolAxis
   *  - MachineProcessor.convertDevelopedToRotary
   *  - ShapeIndexedHandler.buildFaceSliceOptions: the indexed slice rotAboutAxis(+θk)
   *  - GeometryLayer3D's [INDEXED] block (renderer3d-geometry.js): R(-A)
   *  - walkPlans (renderer3d-toolpath.js), until it retires
   */
  class ToolpathWalker {
    /**
     * @param {Object} program - a ToolpathProgram
     * @param {Object} [options]
     * @param {?Object} [options.frame] - ToolpathContext's frame: route, axis, z, cross, radius
     */
    constructor(program, options = {}) {
      const frame = options.frame ?? null;
      this.program = program;
      this.stepCounts = null; // steps(i) + 1 once counted, made by the first steps() call
      this.frame = frame;
      this.byY = frame?.route === 'wrapped-linear';
      this.aboutY = !!frame && !this.byY && frame.axis === 'y';
      // What turns the part, as a column and its value before move 0
      const turning = !!frame && (this.byY || program.rotaryWord !== null);
      this.turns = !turning ? null : this.byY ? program.y : program.a;
      this.turnFrom = this.byY ? program.start[1] : program.start[3];
      this.turnScale = !turning ? 0 : this.byY || frame.route === 'a-linear' ? 1 / frame.radius : Math.PI / 180;
      this.cross = frame?.cross ?? 0;
      this.axisZ = frame?.z ?? 0;
      this.axis = !frame ? null : this.aboutY ? 'y' : 'x';
      // A point on the rotation axis, in the part's frame
      this.axisPoint = !frame ? null : this.aboutY ? [this.cross, 0, this.axisZ] : [0, this.cross, this.axisZ];
      this._point = [0, 0, 0, 0];
      this._a = [0, 0, 0];
      this._b = [0, 0, 0];
    }

    /** The part's turn in radians, f of the way through move i; 0 where the part does not turn. */
    turnAt(i, f) {
      const turns = this.turns;
      if (!turns) return 0;
      const from = i > 0 ? turns[i - 1] : this.turnFrom;
      return (from + (turns[i] - from) * f) * this.turnScale;
    }

    /**
     * The tool's axis, machine +Z, in the part's frame at a turn: R(-turn)·Z, as out = [x, y, z].
     * @param {number} turn - radians
     * @param {boolean} aboutY - the part turns about Y, else about X
     */
    static toolAxis(turn, aboutY, out = [0, 0, 1]) {
      const s = Math.sin(turn);
      out[0] = aboutY ? -s : 0;
      out[1] = aboutY ? 0 : s;
      out[2] = Math.cos(turn);
      return out;
    }

    /**
     * A program point [x, y, z, a] in the part's frame, as out = [x, y, z].
     * @param {number[]} p
     * @param {number} turn - radians, the part's turn there
     */
    place(p, turn, out = [0, 0, 0]) {
      if (!this.turns) {
        out[0] = p[0];
        out[1] = p[1];
        out[2] = p[2];
        return out;
      }
      const c = Math.cos(turn), s = -Math.sin(turn);
      const dz = p[2] - this.axisZ;
      if (this.byY) {
        out[0] = p[0];
        out[1] = this.cross - dz * s;
        out[2] = this.axisZ + dz * c;
      } else if (this.aboutY) {
        const dx = p[0] - this.cross;
        out[0] = this.cross + dx * c + dz * s;
        out[1] = p[1];
        out[2] = this.axisZ - dx * s + dz * c;
      } else {
        const dy = p[1] - this.cross;
        out[0] = p[0];
        out[1] = this.cross + dy * c - dz * s;
        out[2] = this.axisZ + dy * s + dz * c;
      }
      return out;
    }

    /**
     * How many pieces move i is cut into; 0 for a dwell. Counted once per move, as every walk
     * asks again in every carver; the counts are made on the first ask, so a walker that never
     * walks holds none.
     */
    steps(i) {
      const counts = (this.stepCounts ??= new Uint16Array(this.program.count));
      const known = counts[i];
      if (known > 0) return known - 1;
      const steps = this.countSteps(i);
      counts[i] = steps + 1;
      return steps;
    }

    countSteps(i) {
      const P = ROOT.ToolpathProgram;
      const program = this.program;
      if (program.kind[i] === P.KIND.DWELL) return 0;
      let steps = 1;
      const row = P.arcIndex(program, i);
      if (row >= 0) {
        const axes = P.PLANE_AXES[program.flags[i] & P.FLAG.PLANE];
        const start = P.startOf(program, i, this._point);
        const radius = Math.hypot(start[axes[0]] - program.arcs[row * 3], start[axes[1]] - program.arcs[row * 3 + 1]);
        steps = ROOT.GeometryTessellation.arcSteps(radius, program.arcs[row * 3 + 2]);
      }
      if (this.turns) {
        const turned = Math.abs(this.turnAt(i, 1) - this.turnAt(i, 0));
        if (turned > 0) {
          const s = P.startOf(program, i, this._point);
          const reachOf = (x, y, z) => this.byY
            ? Math.abs(z - this.axisZ)
            : Math.hypot((this.aboutY ? x : y) - this.cross, z - this.axisZ);
          const reach = Math.max(reachOf(s[0], s[1], s[2]), reachOf(program.x[i], program.y[i], program.z[i]));
          // The turn sweeps an arc of that radius
          steps = Math.max(steps, ROOT.GeometryTessellation.arcSteps(reach, turned));
        }
      }
      return steps;
    }

    /**
     * Emits the pieces between two playback positions {move, f}, cut at
     * either end where it falls inside a piece: emit(x1, y1, z1, x2, y2, z2,
     * move, f1, f2), f along the move. Nothing when `to` is not after `from`.
     * A piece that goes nowhere in the part's frame is not emitted.
     * @param {?(i: number) => boolean} [keep] - the moves to walk; none walks them all
     */
    walk(from, to, emit, keep = null) {
      const count = this.program.count;
      if (from.move > to.move || (from.move === to.move && from.f >= to.f)) return;
      const last = Math.min(count - 1, to.move);
      for (let i = Math.max(0, from.move); i <= last; i++) {
        const f0 = i === from.move ? from.f : 0;
        const f1 = i === to.move ? to.f : 1;
        if (f1 > f0 && (keep === null || keep(i))) this.walkMove(i, f0, f1, emit);
      }
    }

    /** Move i between f0 and f1. */
    walkMove(i, f0, f1, emit) {
      const n = this.steps(i);
      if (n === 0) return;
      const a = this._a, b = this._b;
      const k0 = Math.min(n - 1, Math.floor(f0 * n));
      const k1 = Math.min(n, Math.ceil(f1 * n));
      this.pieceEnd(i, k0, n, a);
      for (let k = k0; k < k1; k++) {
        this.pieceEnd(i, k + 1, n, b);
        // The share of piece k that is in, 0..1 along it; a whole piece keeps its own ends exactly
        const lo = Math.max(f0 * n - k, 0), hi = Math.min(f1 * n - k, 1);
        if (hi > lo) {
          const x1 = lo === 0 ? a[0] : a[0] + (b[0] - a[0]) * lo;
          const y1 = lo === 0 ? a[1] : a[1] + (b[1] - a[1]) * lo;
          const z1 = lo === 0 ? a[2] : a[2] + (b[2] - a[2]) * lo;
          const x2 = hi === 1 ? b[0] : a[0] + (b[0] - a[0]) * hi;
          const y2 = hi === 1 ? b[1] : a[1] + (b[1] - a[1]) * hi;
          const z2 = hi === 1 ? b[2] : a[2] + (b[2] - a[2]) * hi;
          if (x1 !== x2 || y1 !== y2 || z1 !== z2) emit(x1, y1, z1, x2, y2, z2, i, (k + lo) / n, (k + hi) / n);
        }
        a[0] = b[0];
        a[1] = b[1];
        a[2] = b[2];
      }
    }

    /** The end of piece k-1 (the start of piece k) of n, in the part's frame; the move's own ends exactly. */
    pieceEnd(i, k, n, out) {
      const program = this.program;
      if (k === n && !this.turns) {
        out[0] = program.x[i];
        out[1] = program.y[i];
        out[2] = program.z[i];
        return out;
      }
      if (k === 0 && !this.turns) {
        const s = ROOT.ToolpathProgram.startOf(program, i, this._point);
        out[0] = s[0];
        out[1] = s[1];
        out[2] = s[2];
        return out;
      }
      const f = k / n;
      const point = ROOT.ToolpathProgram.pointAt(program, i, f, this._point);
      return this.place(point, this.turnAt(i, f), out);
    }

    /**
     * Line-segment buffers for a renderer, one set per display class, in
     * program order. Positions are float32 measured from `origin` - the
     * middle of the motion, or the axis point under a frame - so a program
     * far from zero keeps its detail. Per class, moves lists the moves that
     * draw (ascending) and starts each one's first segment, for draw ranges
     * that follow playback and for picking.
     * @param {Uint8Array} classes - each move's ToolpathProgram.CLASS
     * @returns {{origin: number[], axis: ?string, axisPoint: ?number[], classes: Object[], chunk: number,
     *  blockShift: number, superShift: number, box: ?Object, around: number, sphere: ?{center: number[],
     *  radius: number}, segments: number}} chunk: the segments in every chunk
     *  but a class's last; blockShift, superShift: log2 of the segments in a
     *  picking block and of the blocks in a super-block
     */
    buffers(classes) {
      const P = ROOT.ToolpathProgram;
      const program = this.program;
      const names = P.MOVE_CLASSES;
      const builds = names.map(() => ({ buffers: new SegmentBuffers(), moves: new P.Packed(Uint32Array, 1024), starts: new P.Packed(Uint32Array, 1024) }));
      const all = program.bounds.all;
      const origin = this.axisPoint
        ? [...this.axisPoint]
        : [(all.minX + all.maxX) / 2, (all.minY + all.maxY) / 2, (all.minZ + all.maxZ) / 2];
      const [ox, oy, oz] = origin;
      const box = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
      let aroundSq = 0;
      const include = (x, y, z) => {
        if (x < box.minX) box.minX = x;
        if (x > box.maxX) box.maxX = x;
        if (y < box.minY) box.minY = y;
        if (y > box.maxY) box.maxY = y;
        if (z < box.minZ) box.minZ = z;
        if (z > box.maxZ) box.maxZ = z;
        if (this.axisPoint) {
          const across = (this.aboutY ? x : y) - this.cross, up = z - this.axisZ;
          const sq = across * across + up * up;
          if (sq > aroundSq) aroundSq = sq;
        }
      };
      let last = -1, build = null;
      this.walk({ move: 0, f: 0 }, { move: program.count - 1, f: 1 }, (x1, y1, z1, x2, y2, z2, move) => {
        if (move !== last) {
          last = move;
          build = builds[classes[move]] ?? null;
          if (build) {
            build.moves.push(move);
            build.starts.push(build.buffers.count);
          }
        }
        if (!build) return;
        build.buffers.push(x1 - ox, y1 - oy, z1 - oz, x2 - ox, y2 - oy, z2 - oz);
        include(x1, y1, z1);
        include(x2, y2, z2);
      });
      let segments = 0;
      const out = builds.map((built, index) => {
        const count = built.buffers.count;
        segments += count;
        return { name: names[index], chunks: built.buffers.finish(), moves: built.moves.trimmed(), starts: built.starts.trimmed(), count };
      });
      const drawn = box.minX <= box.maxX;
      const around = Math.sqrt(aroundSq);
      let sphere = null;
      if (drawn && this.axisPoint) {
        // Round the axis, the same in every turn
        const along = this.aboutY ? 1 : 0;
        const center = [...this.axisPoint];
        const low = along ? box.minY : box.minX, high = along ? box.maxY : box.maxX;
        center[along] = (low + high) / 2;
        sphere = { center, radius: Math.hypot(around, (high - low) / 2) };
      } else if (drawn) {
        sphere = {
          center: [(box.minX + box.maxX) / 2, (box.minY + box.maxY) / 2, (box.minZ + box.maxZ) / 2],
          radius: Math.hypot(box.maxX - box.minX, box.maxY - box.minY, box.maxZ - box.minZ) / 2
        };
      }
      return {
        origin, axis: this.axis, axisPoint: this.axisPoint, classes: out,
        chunk: CHUNK, blockShift: BLOCK_SHIFT, superShift: SUPER_SHIFT,
        box: drawn ? box : null, around, sphere, segments
      };
    }
  }

  // Playback positions {move, f}: f runs 0..1 along a move, and the end of a move is the start
  // of the next, so one point has one position
  ToolpathWalker.START = Object.freeze({ move: 0, f: 0 });
  /** Whether position p comes before q. */
  ToolpathWalker.before = (p, q) => p.move < q.move || (p.move === q.move && p.f < q.f);
  /** The end of a move as the start of the next. */
  ToolpathWalker.settled = (p) => (p.f >= 1 ? { move: p.move + 1, f: 0 } : { move: p.move, f: p.f });

  ROOT.ToolpathWalker = ToolpathWalker;
})();