/*!
 * @file        toolpath/toolpath-program.js
 * @description Toolpath programs - a job's machine-level motion as ordered plans over one batched store. Typed columns hold one entry per move, flags hold the modal state, and side tables hold arcs, dwells, cycles, plans, tools, events and records. A program is plain data, so it crosses workers; ToolpathProgram holds the code that knows its layout.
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
  // Two positions this close are one point, mm
  const SAME = 1e-9;
  const KIND = Object.freeze({ RAPID: 0, LINEAR: 1, ARC_CW: 2, ARC_CCW: 3, DWELL: 4 });
  // Scratch for pointAt and moveLength, which run per piece of every arc drawn
  const FROM = new Float64Array(4);
  const TO = new Float64Array(3);
  // Bits of a move's flags word
  const FLAG = Object.freeze({
    PLANE: 0x00003, // arc plane: 0 XY, 1 ZX, 2 YZ
    INVERSE: 0x00004, // feed is 1/min (G93)
    PER_REV: 0x00008, // feed is mm per spindle turn (G95)
    SPINDLE: 0x00010,
    REVERSE: 0x00020, // spindle turning counter-clockwise (M4)
    MACHINE: 0x00040, // target given in machine coordinates (G53, G28, G30): the end drawn is a stand-in
    CYCLE: 0x00080, // expanded from a canned cycle
    COMP: 0x00100, // cutter compensation on: coordinates are the part's, not the tool centre's
    WCS: 0x00E00, // work coordinate system, 0 = G54
    COOLANT: 0x01000,
    INCH: 0x02000, // written in inches
    PROBE: 0x04000, // probing move (G38.x): drawn to its target, which the probe may stop short of
    PLUNGE: 0x08000, // a plan's plunge, from CAM intent
    RETRACT: 0x10000 // a plan's retract, from CAM intent
  });
  const WCS_SHIFT = 9;
  // Each plane's two arc axes and its linear one, as indices into (x, y, z).
  // The order makes G3 counter-clockwise seen from the positive linear axis.
  const PLANE_AXES = [[0, 1, 2], [2, 0, 1], [1, 2, 0]];
  // Display classes of a move; MOVE_CLASSES names them in toggle order
  const CLASS = Object.freeze({ RAPID: 0, FEED: 1, PLUNGE: 2, ARC_CW: 3, ARC_CCW: 4, CYCLE: 5, MACHINE: 6, NONE: 255 });
  // How each display class shows, in CLASS order: the viz option that toggles it, its theme
  // colour (--color-render3d-move-<color>) and its caption (params.<label>.label)
  // TODO(encodings) - more ways to show a program than this per-class palette: the depth gradient the CAM apps draw, by operation, wireframe, etc; the palette becomes the default encoding, split in a special theme like kind .json file
  const MOVE_VIEW = Object.freeze([
    { name: 'rapid', option: 'showRapids', color: 'rapid', label: 'rapids' },
    { name: 'feed', option: 'showFeeds', color: 'feed', label: 'feeds' },
    { name: 'plunge', option: 'showPlunges', color: 'plunge', label: 'plunges' },
    { name: 'arcCw', option: 'showArcsCw', color: 'arc-cw', label: 'arcsCw' },
    { name: 'arcCcw', option: 'showArcsCcw', color: 'arc-ccw', label: 'arcsCcw' },
    { name: 'cycle', option: 'showCycles', color: 'cycle', label: 'cycles' },
    { name: 'machine', option: 'showMachineMoves', color: 'machine', label: 'machineMoves' }
  ]);
  const MOVE_CLASSES = Object.freeze(MOVE_VIEW.map(view => view.name));
  // Events: state changes between moves. `move` is the first move they apply to.
  const EVENT = Object.freeze({
    TOOL_CHANGE: 'toolChange', // value: the tool index loaded
    SPINDLE: 'spindle', // value: RPM, negative counter-clockwise, 0 stopped
    COOLANT: 'coolant', // value: 0 off, 1 mist, 2 flood, 3 both
    STOP: 'stop', // M0, M60
    OPTIONAL_STOP: 'optionalStop', // M1
    END: 'end' // M2, M30
  });

  /** A typed array that doubles when full. */
  class Packed {
    constructor(Type, capacity = 1024) {
      this.data = new Type(capacity);
      this.length = 0;
    }

    reserve(extra) {
      if (this.length + extra <= this.data.length) return;
      const grown = new this.data.constructor(Math.max(this.data.length * 2, this.length + extra));
      grown.set(this.data.subarray(0, this.length));
      this.data = grown;
    }

    push(value) {
      this.reserve(1);
      this.data[this.length++] = value;
    }

    push3(a, b, c) {
      this.reserve(3);
      this.data[this.length++] = a;
      this.data[this.length++] = b;
      this.data[this.length++] = c;
    }

    trimmed() {
      return this.data.slice(0, this.length);
    }
  }

  /**
   * Fills a program's columns and side tables move by move. Producers (the
   * G-code parser, the plans adapter) keep their own modal state and append
   * finished moves here; finish() returns the program.
   */
  class ProgramBuilder {
    constructor(capacity = 4096) {
      this.count = 0;
      this.capacity = 0;
      this.kind = null;
      this.flags = null;
      this.x = null;
      this.y = null;
      this.z = null;
      this.a = null;
      this.feed = null;
      this.speed = null;
      this.line = null;
      this.ref = null;
      this.arcMove = new Packed(Uint32Array, 256);
      this.arcs = new Packed(Float64Array, 768);
      this.dwellMove = new Packed(Uint32Array, 64);
      this.dwellValue = new Packed(Float64Array, 64);
      this.dwellFromP = new Packed(Uint8Array, 64);
      this.cycles = [];
      this.events = [];
      this.grow(capacity);
      // The end of the last move, where the next one starts
      this.position = [0, 0, 0, 0];
    }

    grow(capacity) {
      const widen = (Type, old) => {
        const next = new Type(capacity);
        if (old) next.set(old.subarray(0, this.count));
        return next;
      };
      this.kind = widen(Uint8Array, this.kind);
      this.flags = widen(Uint32Array, this.flags);
      this.x = widen(Float64Array, this.x);
      this.y = widen(Float64Array, this.y);
      this.z = widen(Float64Array, this.z);
      this.a = widen(Float64Array, this.a);
      this.feed = widen(Float64Array, this.feed);
      this.speed = widen(Float32Array, this.speed);
      this.line = widen(Uint32Array, this.line);
      this.ref = widen(Int32Array, this.ref);
      this.capacity = capacity;
    }

    /**
     * Appends a move whose end is (x, y, z, a) and makes it the position.
     * @returns {number} the move's index
     */
    push(kind, flags, x, y, z, a, feed, speed, line, ref = -1) {
      if (this.count === this.capacity) this.grow(this.capacity * 2);
      const i = this.count++;
      this.kind[i] = kind;
      this.flags[i] = flags;
      this.x[i] = x;
      this.y[i] = y;
      this.z[i] = z;
      this.a[i] = a;
      this.feed[i] = feed;
      this.speed[i] = speed;
      this.line[i] = line;
      this.ref[i] = ref;
      const p = this.position;
      p[0] = x;
      p[1] = y;
      p[2] = z;
      p[3] = a;
      return i;
    }

    /** A straight move, unless it goes nowhere. @returns {number} its index, or -1 */
    straight(kind, flags, x, y, z, a, feed, speed, line) {
      const p = this.position;
      if (Math.abs(x - p[0]) <= SAME && Math.abs(y - p[1]) <= SAME && Math.abs(z - p[2]) <= SAME && Math.abs(a - p[3]) <= SAME) return -1;
      return this.push(kind, flags, x, y, z, a, feed, speed, line);
    }

    /**
     * An arc in the plane flags carry: its centre on the plane's two axes and
     * its signed sweep in radians, more than a turn included.
     */
    arc(clockwise, flags, x, y, z, a, c0, c1, sweep, feed, speed, line) {
      const row = this.arcMove.length;
      this.arcMove.push(this.count);
      this.arcs.push3(c0, c1, sweep);
      return this.push(clockwise ? KIND.ARC_CW : KIND.ARC_CCW, flags, x, y, z, a, feed, speed, line, row);
    }

    /**
     * A dwell where the tool stands.
     * @param {number} value - seconds, or a P word whose unit the controller decides
     * @param {boolean} fromP - value is a P word
     */
    dwell(flags, value, fromP, speed, line) {
      const row = this.dwellMove.length;
      this.dwellMove.push(this.count);
      this.dwellValue.push(value);
      this.dwellFromP.push(fromP ? 1 : 0);
      const p = this.position;
      return this.push(KIND.DWELL, flags, p[0], p[1], p[2], p[3], 0, speed, line, row);
    }

    /**
     * One canned-cycle hole, expanded into the moves a control makes, and its
     * record. A control with no tool position yet starts the hole from R.
     * @param {Object} hole - code (73, 74, 81-89), x, y, r (retract plane), zBottom, clearZ (the
     *  G98 height), retractToClear (G98), peck (mm or 0), dwell (a P word, or seconds when
     *  dwellFromP is false; 0 for none), feed, peckClearance, chipBreak (mm), line
     * @param {number} flags - the cycle's modal flags; CYCLE is added
     * @param {number} speed
     */
    cycle(hole, flags, speed) {
      const f = flags | FLAG.CYCLE;
      const { code, x, y, r, zBottom: bottom, feed, line } = hole;
      const a = this.position[3];
      const first = this.count;
      const rapid = (px, py, pz) => this.straight(KIND.RAPID, f, px, py, pz, a, 0, speed, line);
      const cut = (px, py, pz) => this.straight(KIND.LINEAR, f, px, py, pz, a, feed, speed, line);
      // Preliminary motion: up to R if below it, across at the current height, down to R
      if (this.position[2] < r) rapid(this.position[0], this.position[1], r);
      rapid(x, y, this.position[2]);
      rapid(x, y, r);
      const pecking = (code === 73 || code === 83) && hole.peck > 0;
      if (pecking) {
        let depth = r;
        while (depth > bottom + SAME) {
          const next = Math.max(bottom, depth - hole.peck);
          // G83 feeds again from just above the last depth, G73 from where it backed off
          if (code === 83 && depth < r - SAME) rapid(x, y, Math.min(r, depth + hole.peckClearance));
          cut(x, y, next);
          if (next > bottom + SAME) {
            if (code === 83) rapid(x, y, r);
            else rapid(x, y, Math.min(r, next + hole.chipBreak));
          }
          depth = next;
        }
      } else {
        cut(x, y, bottom);
      }
      const dwellAtBottom = code === 82 || code === 88 || code === 89;
      if (dwellAtBottom && hole.dwell > 0) this.dwell(f, hole.dwell, hole.dwellFromP !== false, speed, line);
      // The way out: feed for tapping and the bores that feed out, rapid for the rest
      const feedOut = code === 74 || code === 84 || code === 85 || code === 89;
      if (feedOut) cut(x, y, r);
      const top = hole.retractToClear ? Math.max(hole.clearZ, r) : r;
      rapid(x, y, top);
      this.cycles.push({
        code,
        x,
        y,
        zBottom: bottom,
        retractZ: r,
        clearZ: top,
        peck: pecking ? hole.peck : null,
        dwell: dwellAtBottom && hole.dwell > 0 ? hole.dwell : null,
        dwellFromP: hole.dwellFromP !== false,
        feed,
        first,
        last: this.count - 1,
        line
      });
    }

    /** @param {string} type - an EVENT value */
    event(type, value, line) {
      this.events.push({ type, move: this.count, line, value });
    }

    /**
     * The finished program. Producers pass what only they know: the tool
     * column, the tables, the source layout and the program's modes.
     * @param {Object} parts - tool (Uint16Array), tools, sections, jobNotes, lineStart, lineCount,
     *  comments, rotaryWord, modes
     */
    finish(parts) {
      const count = this.count;
      this.events.sort((p, q) => p.move - q.move || p.line - q.line);
      const program = {
        count,
        start: [0, 0, 0, 0],
        kind: this.kind.slice(0, count),
        flags: this.flags.slice(0, count),
        x: this.x.slice(0, count),
        y: this.y.slice(0, count),
        z: this.z.slice(0, count),
        a: this.a.slice(0, count),
        feed: this.feed.slice(0, count),
        speed: this.speed.slice(0, count),
        tool: parts.tool ?? new Uint16Array(count),
        line: this.line.slice(0, count),
        ref: this.ref.slice(0, count),
        arcMove: this.arcMove.trimmed(),
        arcs: this.arcs.trimmed(),
        dwellMove: this.dwellMove.trimmed(),
        dwellValue: this.dwellValue.trimmed(),
        dwellFromP: this.dwellFromP.trimmed(),
        cycles: this.cycles,
        sections: parts.sections ?? [{ first: 0, end: count, tool: 0, operation: -1, line: count > 0 ? this.line[0] : 0 }],
        tools: parts.tools ?? [],
        events: this.events,
        jobNotes: parts.jobNotes ?? emptyJobNotes(),
        lineStart: parts.lineStart ?? new Uint32Array(0),
        lineCount: parts.lineCount ?? 0,
        comments: parts.comments ?? new Uint32Array(0),
        rotaryWord: parts.rotaryWord ?? null,
        modes: parts.modes ?? { inch: false, wcs: [0], dwellUnit: null },
        bounds: null,
        totals: null
      };
      ToolpathProgram.measure(program);
      return program;
    }
  }

  const emptyJobNotes = () => ({job: null, stock: null, rotary: null, tools: [],  operations: [], holes: [], raw: [], ignored: false});

  /**
   * Everything that reads a program's columns. A program is data only, so
   * these are functions over it, usable on either side of a worker.
   * Columns, one entry per move: kind, flags, x y z (the move's end, mm, in
   * the program's frame), a (the rotary word at the end, as written: degrees,
   * or arc length on an a-linear route; 0 throughout when rotaryWord is null),
   * feed (as its mode has it: mm/min, 1/min under INVERSE, mm/rev under
   * PER_REV; 0 on a dwell), speed (S while the spindle turns, else 0), tool
   * (index into tools), line (1-based source line), ref (the row of an arc in
   * arcs or of a dwell in the dwell table, else -1).
   * A move starts where the one before it ends; move 0 starts at
   * program.start, the origin. Moves that go nowhere are not stored, except
   * full circles and dwells, and line never decreases.
   */
  const ToolpathProgram = {
    KIND,
    FLAG,
    WCS_SHIFT,
    PLANE_AXES,
    CLASS,
    MOVE_CLASSES,
    MOVE_VIEW,
    EVENT,
    Packed,

    /** A builder for a new program. */
    builder(capacity) {
      return new ProgramBuilder(capacity);
    },

    emptyJobNotes,

    /** Where move i starts, as out = [x, y, z, a]. */
    startOf(program, i, out = [0, 0, 0, 0]) {
      if (i > 0) {
        out[0] = program.x[i - 1];
        out[1] = program.y[i - 1];
        out[2] = program.z[i - 1];
        out[3] = program.a[i - 1];
      } else {
        out[0] = program.start[0];
        out[1] = program.start[1];
        out[2] = program.start[2];
        out[3] = program.start[3];
      }
      return out;
    },

    /** The row of move i in arcs, or -1. */
    arcIndex(program, i) {
      const kind = program.kind[i];
      return kind === KIND.ARC_CW || kind === KIND.ARC_CCW ? program.ref[i] : -1;
    },

    /**
     * Where move i is at fraction f of its way, as out = [x, y, z, a]. An arc
     * is followed on its circle; an arc whose ends sit at slightly different
     * radii is followed on the spiral between them, so f = 1 is the written end.
     */
    pointAt(program, i, f, out = [0, 0, 0, 0]) {
      const from = ToolpathProgram.startOf(program, i, FROM);
      const to = TO;
      to[0] = program.x[i];
      to[1] = program.y[i];
      to[2] = program.z[i];
      out[3] = from[3] + (program.a[i] - from[3]) * f;
      const row = ToolpathProgram.arcIndex(program, i);
      if (row < 0) {
        out[0] = from[0] + (to[0] - from[0]) * f;
        out[1] = from[1] + (to[1] - from[1]) * f;
        out[2] = from[2] + (to[2] - from[2]) * f;
        return out;
      }
      const axes = PLANE_AXES[program.flags[i] & FLAG.PLANE];
      const iu = axes[0], iv = axes[1], iw = axes[2];
      const c0 = program.arcs[row * 3], c1 = program.arcs[row * 3 + 1], sweep = program.arcs[row * 3 + 2];
      const r0 = Math.hypot(from[iu] - c0, from[iv] - c1);
      const r1 = Math.hypot(to[iu] - c0, to[iv] - c1);
      const angle = Math.atan2(from[iv] - c1, from[iu] - c0) + sweep * f;
      const radius = r0 + (r1 - r0) * f;
      const w = from[iw] + (to[iw] - from[iw]) * f;
      out[iu] = c0 + radius * Math.cos(angle);
      out[iv] = c1 + radius * Math.sin(angle);
      out[iw] = w;
      return out;
    },

    /** Path length of move i in mm: along the circle or helix for an arc, 0 for a dwell. */
    moveLength(program, i) {
      const kind = program.kind[i];
      if (kind === KIND.DWELL) return 0;
      const from = ToolpathProgram.startOf(program, i, FROM);
      const row = ToolpathProgram.arcIndex(program, i);
      if (row < 0) return Math.hypot(program.x[i] - from[0], program.y[i] - from[1], program.z[i] - from[2]);
      const axes = PLANE_AXES[program.flags[i] & FLAG.PLANE];
      const to = TO;
      to[0] = program.x[i];
      to[1] = program.y[i];
      to[2] = program.z[i];
      const radius = Math.hypot(from[axes[0]] - program.arcs[row * 3], from[axes[1]] - program.arcs[row * 3 + 1]);
      return Math.hypot(radius * program.arcs[row * 3 + 2], to[axes[2]] - from[axes[2]]);
    },

    /**
     * The feed of move i in mm/min, whatever mode wrote it; 0 for a rapid, a
     * dwell or a feed move with no rate.
     * @param {number} [length] - the move's path length, when the caller has it
     */
    feedRate(program, i, length) {
      const kind = program.kind[i];
      if (kind === KIND.RAPID || kind === KIND.DWELL) return 0;
      const flags = program.flags[i];
      const feed = program.feed[i];
      if (flags & FLAG.INVERSE) return (length ?? ToolpathProgram.moveLength(program, i)) * feed;
      if (flags & FLAG.PER_REV) return feed * program.speed[i];
      return feed;
    },

    /**
     * Seconds a dwell move stands still.
     * @param {'s'|'ms'} dwellUnit - what a P word counts on the controller
     */
    dwellSeconds(program, i, dwellUnit) {
      if (program.kind[i] !== KIND.DWELL) return 0;
      const row = program.ref[i];
      const value = program.dwellValue[row];
      return program.dwellFromP[row] && dwellUnit === 'ms' ? value / 1000 : value;
    },

    /** Every move's display class: CLASS.NONE for a dwell. */
    classify(program) {
      const classes = new Uint8Array(program.count);
      for (let i = 0; i < program.count; i++) {
        const kind = program.kind[i];
        const flags = program.flags[i];
        if (kind === KIND.DWELL) classes[i] = CLASS.NONE;
        else if (flags & FLAG.MACHINE) classes[i] = CLASS.MACHINE;
        else if (flags & FLAG.CYCLE) classes[i] = CLASS.CYCLE;
        else if (kind === KIND.RAPID) classes[i] = CLASS.RAPID;
        else if (kind === KIND.ARC_CW) classes[i] = CLASS.ARC_CW;
        else if (kind === KIND.ARC_CCW) classes[i] = CLASS.ARC_CCW;
        else if (flags & FLAG.PLUNGE) classes[i] = CLASS.PLUNGE;
        else {
          // A plunge is a straight feed down in Z that stays put in X and Y
          const sx = i > 0 ? program.x[i - 1] : program.start[0];
          const sy = i > 0 ? program.y[i - 1] : program.start[1];
          const sz = i > 0 ? program.z[i - 1] : program.start[2];
          const down = program.z[i] < sz && Math.abs(program.x[i] - sx) <= SAME && Math.abs(program.y[i] - sy) <= SAME;
          classes[i] = down ? CLASS.PLUNGE : CLASS.FEED;
        }
      }
      return classes;
    },

    /** First index whose value is not below `value`, in an ascending array. */
    lowerBound(array, value) {
      let low = 0,
        high = array.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (array[mid] < value) low = mid + 1;
        else high = mid;
      }
      return low;
    },

    /**
     * The moves of a source line, as {first, end}, end exclusive. A line that
     * moves nothing gets an empty range at the first move after it.
     */
    movesOfLine(program, line) {
      return {
        first: ToolpathProgram.lowerBound(program.line, line),
        end: ToolpathProgram.lowerBound(program.line, line + 1),
      };
    },

    /** The text of a source line, from the text the program was parsed from; '' for a program made from plans. */
    lineText(program, text, line) {
      if (line < 1 || line > program.lineCount || line >= program.lineStart.length) return '';
      return text.slice(program.lineStart[line - 1], program.lineStart[line]).replace(/[\r\n]+$/, '');
    },

    /**
     * Fills program.bounds and program.totals: the box of all motion and of
     * feed motion alone (arcs by their true extent), and move counts, path
     * lengths by kind and the number of dwells.
     */
    measure(program) {
      const box = () => ({ minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity });
      const all = box(), cut = box();
      const include = (b, px, py, pz) => {
        if (px < b.minX) b.minX = px;
        if (px > b.maxX) b.maxX = px;
        if (py < b.minY) b.minY = py;
        if (py > b.maxY) b.maxY = py;
        if (pz < b.minZ) b.minZ = pz;
        if (pz > b.maxZ) b.maxZ = pz;
      };
      const totals = { rapids: 0, feeds: 0, arcs: 0, dwells: 0, rapidLength: 0, feedLength: 0 };
      const { kind, x, y, z } = program;
      const point = [0, 0, 0, 0];
      let sx = program.start[0], sy = program.start[1], sz = program.start[2];
      include(all, sx, sy, sz);
      for (let i = 0; i < program.count; i++) {
        const k = kind[i];
        if (k === KIND.DWELL) {
          totals.dwells++;
          continue;
        }
        const feeding = k !== KIND.RAPID;
        include(all, x[i], y[i], z[i]);
        if (feeding) {
          include(cut, sx, sy, sz);
          include(cut, x[i], y[i], z[i]);
        }
        const row = ToolpathProgram.arcIndex(program, i);
        if (row >= 0) {
          const [iu, iv] = PLANE_AXES[program.flags[i] & FLAG.PLANE];
          const from = [sx, sy, sz];
          const sweep = program.arcs[row * 3 + 2];
          const start = Math.atan2(from[iv] - program.arcs[row * 3 + 1], from[iu] - program.arcs[row * 3]);
          // The arc reaches past its ends wherever it crosses an axis direction
          // NOTE - Not GeometryTessellation.arcExtents: pointAt also covers the other planes,
          // helices and spiral ends
          const low = Math.min(start, start + sweep), high = Math.max(start, start + sweep);
          for (let q = Math.ceil(low / (Math.PI / 2)); q * (Math.PI / 2) <= high; q++) {
            ToolpathProgram.pointAt(program, i, (q * (Math.PI / 2) - start) / sweep, point);
            include(all, point[0], point[1], point[2]);
            include(cut, point[0], point[1], point[2]);
          }
          totals.arcs++;
        }
        const length = ToolpathProgram.moveLength(program, i);
        if (feeding) {
          totals.feeds++;
          totals.feedLength += length;
        } else {
          totals.rapids++;
          totals.rapidLength += length;
        }
        sx = x[i];
        sy = y[i];
        sz = z[i];
      }
      if (cut.minX === Infinity) Object.assign(cut, all);
      program.bounds = { all, cut };
      program.totals = totals;
    },

    /**
     * Packs CAM plans into a program: machine-ready plans in export order, as
     * MachineProcessor leaves them. A section runs from an operation's start or a
     * tool load to the next; canned cycles expand as a control runs them.
     * @param {Object[]} plans - ToolpathPlan
     * @param {Object} [options]
     * @param {(plan: Object) => ?{number: ?number, type: ?string, geometry: Object}} [options.toolOf]
     *  the tool a plan cuts with; by default its metadata.tool descriptor's snapshot (number, type,
     *  geometry), else its diameter
     * @param {number} [options.speed] - spindle speed for every move, RPM; the descriptor's by default
     * @param {number} [options.peckClearance] - mm, where G83 feeds again; formats.gcode's by default
     * @param {number} [options.chipBreak] - mm G73 backs off; formats.gcode's by default
     * @param {Object} [options.jobNotes] - the job's notes, as GCodeParser reads them
     */
    fromPlans(plans, options = {}) {
      const G = ROOT.CAMConfig.constants.formats.gcode;
      // Plans hold coordinates to precision.coordinate: closer end points are one point
      const coincident = ROOT.CAMConfig.constants.precision.coordinate;
      const builder = new ProgramBuilder(4096);
      const tools = [];
      const toolIndex = new Map();
      const toolOf =
        options.toolOf ??
        (plan => {
          const tool = plan.metadata?.tool;
          const geometry = tool?.geometry ?? (tool?.diameter > 0 ? { diameter: tool.diameter } : null);
          return tool?.type && geometry?.diameter > 0 ? { number: tool.number ?? null, type: tool.type, geometry } : null;
        });
      const indexOf = tool => {
        const key = tool ? `${tool.number ?? ''}|${tool.type}|${JSON.stringify(tool.geometry ?? {})}` : '';
        if (!toolIndex.has(key)) {
          toolIndex.set(key, tools.length);
          tools.push({
            index: tools.length,
            number: tool?.number ?? null,
            line: 0,
            type: tool?.type ?? null,
            geometry: { ...(tool?.geometry ?? {}) },
            source: tool ? 'plan' : null,
            sourceLine: null
          });
        }
        return toolIndex.get(key);
      };
      const toolColumn = new Packed(Uint16Array, 4096);
      const sections = [];
      const p = builder.position;
      const value = (v, current) => (v === null || v === undefined ? current : v);
      let loaded = -1,
        spinning = 0,
        operation = -1;
      for (const [index, plan] of plans.entries()) {
        // MachineProcessor opens each operation's batch with an init plan
        if (index === 0 || plan.operationId === 'init') operation++;
        const tool = indexOf(toolOf(plan));
        const speed = options.speed ?? plan.metadata?.tool?.spindleSpeed ?? 0;
        const flags = speed > 0 ? FLAG.SPINDLE : 0;
        if (tool !== loaded) builder.event(EVENT.TOOL_CHANGE, tool, index + 1);
        if (speed !== spinning) builder.event(EVENT.SPINDLE, speed, index + 1);
        loaded = tool;
        spinning = speed;
        const first = builder.count;
        for (const cmd of plan.commands) {
          const x = value(cmd.x, p[0]), y = value(cmd.y, p[1]), z = value(cmd.z, p[2]);
          const a = value(cmd.a, p[3]);
          const feed = cmd.f ?? plan.metadata?.feedRate ?? 0;
          switch (cmd.type) {
            case 'RAPID':
              builder.straight(KIND.RAPID, flags, x, y, z, a, 0, speed, index + 1);
              break;
            case 'RETRACT':
              builder.straight(KIND.RAPID, flags | FLAG.RETRACT, x, y, z, a, 0, speed, index + 1);
              break;
            case 'LINEAR':
              builder.straight(KIND.LINEAR, flags, x, y, z, a, feed, speed, index + 1);
              break;
            case 'PLUNGE':
              builder.straight(KIND.LINEAR, flags | FLAG.PLUNGE, x, y, z, a, feed, speed, index + 1);
              break;
            case 'ARC_CW':
            case 'ARC_CCW': {
              const clockwise = cmd.type === 'ARC_CW';
              const c0 = p[0] + (cmd.i ?? 0), c1 = p[1] + (cmd.j ?? 0);
              const sweep = ROOT.GeometryTessellation.sweepFromPoints(c0, c1, p[0], p[1], x, y, clockwise, coincident);
              builder.arc(clockwise, flags, x, y, z, a, c0, c1, sweep, feed, speed, index + 1);
              break;
            }
            case 'DWELL':
              builder.dwell(flags, cmd.dwell ?? 0, false, speed, index + 1);
              break;
            case 'CANNED_SIMPLE':
            case 'CANNED_PECK': {
              const peck = cmd.type === 'CANNED_PECK' ? cmd.peckDepth ?? 0 : 0;
              const code = cmd.type === 'CANNED_PECK' ? Number(String(cmd.cycleType ?? 'G83').replace(/\D/g, '')) || 83 : cmd.dwell ? 82 : 81;
              const r = cmd.retract ?? p[2];
              builder.cycle({
                code, x, y, r,
                zBottom: z,
                clearZ: r,
                retractToClear: false,
                peck,
                dwell: cmd.dwell ?? 0,
                dwellFromP: false,
                feed,
                peckClearance: options.peckClearance ?? G.peckClearance,
                chipBreak: options.chipBreak ?? G.chipBreak,
                line: index + 1
              }, flags, speed);
              break;
            }
            default:
              break;
          }
        }
        for (let i = toolColumn.length; i < builder.count; i++) {
          toolColumn.push(tool);
        }
        if (builder.count > first) {
          const last = sections[sections.length - 1];
          if (last && last.operation === operation && last.tool === tool) last.end = builder.count;
          else sections.push({ first, end: builder.count, tool, operation, line: index + 1 });
        }
      }
      return builder.finish({
        tool: toolColumn.trimmed(),
        tools,
        sections: sections.length > 0 ? sections : undefined,
        jobNotes: options.jobNotes,
        lineCount: plans.length,
        rotaryWord: plans.find(plan => plan.metadata?.rotaryAxisWord)?.metadata.rotaryAxisWord ?? (plans.some(plan => plan.commands.some(cmd => cmd.a !== undefined && cmd.a !== null)) ? 'A' : null)
      });
    }
  };

  ROOT.ToolpathProgram = ToolpathProgram;
})();