/*!
 * @file        toolpath/toolpath-timing.js
 * @description Toolpath timing - a program's run time with acceleration: a block planner's trapezoids, junction speeds and look-ahead, and where a move stands at a given time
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
  const EPS = 1e-9; // mm: a move no longer than this has no path to plan
  // Junction cosines past which two moves read as a reversal or as one straight run (Grbl's)
  const STRAIGHT = 0.999999;

  /**
   * Run time per move: time[i] is when move i starts and time[count] the
   * total. Inside a move with a path, distance against time follows its
   * trapezoid: up at the acceleration from the entry speed to the peak, on
   * at the peak, down to the exit speed. A move run by time alone (a dwell,
   * a turn of the rotary axis alone, an inverse-time move with no length)
   * moves uniformly.
   * A block planner in the manner of Grbl's, run over the whole program.
   * Where two moves meet, the speed is held to what the junction deviation
   * allows for the corner, to the slower move's nominal speed, to what each
   * move can reach within its length (a backward and a forward pass), and
   * to the look-ahead: the last block a controller holds must be able to
   * stop, so a move's exit is no faster than a stop within the blocks
   * after it. Every event (a tool change, the spindle, coolant, a stop)
   * brings the machine to rest. An arc's speed is held to what the
   * acceleration allows across its radius (v² = a·r).
   * Feeds read as their mode has them (per minute, per revolution, inverse
   * time) and are capped at the machine's maximum feed; rapids run at the
   * rapid rate. A move that only turns the rotary axis runs at its feed in
   * the word's own unit per minute, rapids at the rotary rapid rate. Moves
   * are planned in four axes: the rotary word counts as a length in its
   * unit when it sets a corner's direction, as Grbl treats it.
   */
  class ToolpathTiming {
    constructor(count) {
      this.count = count;
      this.time = new Float64Array(count + 1);
      this.length = new Float64Array(count); // mm; 0 for a move run by time
      this.entry = new Float32Array(count); // mm/s
      this.peak = new Float32Array(count);
      this.exit = new Float32Array(count);
      this.accel = Infinity; // mm/s²
      this.total = 0; // s
      this.unfed = 0; // feed moves the program gives no feed, run at the default
    }

    /**
     * @param {Object} program - a ToolpathProgram
     * @param {Object} limits - ToolpathContext's limits
     * @param {number} limits.rapidFeed - mm/min, G0
     * @param {number} limits.maxFeed - mm/min, the cap on every feed
     * @param {number} [limits.acceleration] - mm/s²; 0 or none for no limit
     * @param {number} limits.junctionDeviation - mm (Grbl's $11)
     * @param {number} [limits.lookahead=0] - blocks a controller plans ahead; 0 for the whole program
     * @param {number} limits.rapidTurn - per minute, rotary-only rapids
     * @param {number} limits.defaultFeed - mm/min, feed moves before any F
     * @param {'s'|'ms'} limits.dwellUnit - what a dwell's P word counts
     * @returns {ToolpathTiming}
     */
    static plan(program, limits) {
      const P = ROOT.ToolpathProgram;
      const { KIND, FLAG, PLANE_AXES } = P;
      const n = program.count;
      const timing = new ToolpathTiming(n);
      // TODO(motion-axes) - per-axis maxRate and acceleration (Grbl's $110-$112, $120-$122): one rate and one acceleration serve every axis, so slow Z and rotary moves come out too fast
      const a = limits.acceleration > 0 ? limits.acceleration : Infinity;
      const deviation = limits.junctionDeviation;
      const lookahead = limits.lookahead >= 1 ? Math.floor(limits.lookahead) : 0;
      const rapidRate = limits.rapidFeed / 60;
      const feedCap = limits.maxFeed / 60;
      const rapidTurn = limits.rapidTurn / 60;
      const defaultFeed = limits.defaultFeed / 60;
      const dwellUnit = limits.dwellUnit;
      timing.accel = a;
      const length = timing.length;
      const base = new Float64Array(n); // seconds each move takes at its nominal speed
      const nominal = new Float64Array(n); // mm/s; 0 marks a move run by time
      // Junction speeds: boundary[i] is the speed where move i starts, 0 at both ends of the program
      const boundary = new Float64Array(n + 1);
      const rest = new Uint8Array(n + 1);
      for (const event of program.events) {
        rest[Math.min(n, event.move)] = 1;
      }
      // Unit directions in (x, y, z, a): this move's start and end, and the last planned move's end
      const startWay = new Float64Array(4);
      const endWay = new Float64Array(4);
      const lastWay = new Float64Array(4);
      const { kind, flags, x, y, z, arcs } = program;
      const from = [0, 0, 0],
        to = [0, 0, 0];
      let sx = program.start[0],
        sy = program.start[1],
        sz = program.start[2],
        sa = program.start[3];
      for (let i = 0; i < n; i++) {
        const k = kind[i];
        from[0] = sx;
        from[1] = sy;
        from[2] = sz;
        to[0] = x[i];
        to[1] = y[i];
        to[2] = z[i];
        const turn = program.a[i] - sa;
        sx = x[i];
        sy = y[i];
        sz = z[i];
        sa = program.a[i];
        if (k === KIND.DWELL) {
          base[i] = P.dwellSeconds(program, i, dwellUnit);
          continue;
        }
        startWay.fill(0);
        endWay.fill(0);
        let move = 0,
          radius = Infinity;
        const row = P.arcIndex(program, i);
        if (row >= 0) {
          const axes = PLANE_AXES[flags[i] & FLAG.PLANE];
          const iu = axes[0],
            iv = axes[1],
            iw = axes[2];
          const cu = arcs[row * 3],
            cv = arcs[row * 3 + 1],
            sweep = Math.abs(arcs[row * 3 + 2]);
          const ru = from[iu] - cu,
            rv = from[iv] - cv,
            eu = to[iu] - cu,
            ev = to[iv] - cv;
          radius = Math.sqrt(ru * ru + rv * rv);
          const rise = to[iw] - from[iw],
            along = radius * sweep;
          move = Math.sqrt(along * along + rise * rise);
          if (move > EPS && radius > EPS) {
            // A quarter turn from the radius: toward v counter-clockwise, which is how the plane axes are ordered
            const sense = k === KIND.ARC_CCW ? 1 : -1,
              end = Math.sqrt(eu * eu + ev * ev) || radius;
            const total = Math.sqrt(move * move + turn * turn);
            const inPlane = along / total;
            startWay[iu] = ((-sense * rv) / radius) * inPlane;
            startWay[iv] = ((sense * ru) / radius) * inPlane;
            startWay[iw] = rise / total;
            startWay[3] = turn / total;
            endWay[iu] = ((-sense * ev) / end) * inPlane;
            endWay[iv] = ((sense * eu) / end) * inPlane;
            endWay[iw] = rise / total;
            endWay[3] = turn / total;
          }
        } else {
          const dx = to[0] - from[0],
            dy = to[1] - from[1],
            dz = to[2] - from[2];
          move = Math.sqrt(dx * dx + dy * dy + dz * dz);
          const total = Math.sqrt(move * move + turn * turn);
          if (total > EPS) {
            startWay[0] = endWay[0] = dx / total;
            startWay[1] = endWay[1] = dy / total;
            startWay[2] = endWay[2] = dz / total;
            startWay[3] = endWay[3] = turn / total;
          }
        }
        // The distance the feed is read along: the path, or the turn when the path has none
        const span = move > EPS ? move : Math.abs(turn);
        let time;
        if (k === KIND.RAPID) {
          time = move > EPS ? move / rapidRate : Math.abs(turn) / rapidTurn;
        } else if (flags[i] & FLAG.INVERSE) {
          if (program.feed[i] > 0) {
            time = 60 / program.feed[i];
          } else {
            timing.unfed++;
            time = span / defaultFeed;
          }
        } else {
          let rate =
            flags[i] & FLAG.PER_REV
              ? (program.feed[i] * program.speed[i]) / 60
              : program.feed[i] / 60;
          if (!(rate > 0)) {
            rate = defaultFeed;
            timing.unfed++;
          }
          time = span / Math.min(rate, feedCap);
        }
        // G93 does not cap: the time is the program's, unless it would outrun the machine
        if (k !== KIND.RAPID && span > EPS) time = Math.max(time, span / feedCap);
        base[i] = time;
        if (!(span > EPS) || !(time > 0)) continue;
        length[i] = span;
        // The centripetal limit, v² = a·r; none without acceleration
        nominal[i] = Math.min(span / time, Math.sqrt(a * radius));
        // lastWay is move i - 1's end only when that move was planned, as a junction needs it to be
        if (i > 0 && nominal[i - 1] !== 0 && nominal[i] !== 0 && !rest[i]) {
          // Grbl's angle: the way in, reversed, against the way out
          const cos = -(
            lastWay[0] * startWay[0] +
            lastWay[1] * startWay[1] +
            lastWay[2] * startWay[2] +
            lastWay[3] * startWay[3]
          );
          let limit;
          if (cos > STRAIGHT) {
            limit = 0;
          } else if (cos < -STRAIGHT || a === Infinity) {
            limit = Infinity;
          } else {
            const sinHalf = Math.sqrt(0.5 * (1 - cos));
            limit = Math.sqrt((a * deviation * sinHalf) / (1 - sinHalf));
          }
          boundary[i] = Math.min(limit, nominal[i - 1], nominal[i]);
        }
        lastWay.set(endWay);
      }

      // Look-ahead: a move's exit stops within the path of the blocks after it in the buffer
      if (lookahead > 0 && a !== Infinity) {
        const sum = new Float64Array(n + 1);
        for (let i = 0; i < n; i++) {
          sum[i + 1] = sum[i] + length[i];
        }
        for (let i = 0; i < n - 1; i++) {
          const ahead = sum[Math.min(n, i + lookahead)] - sum[i + 1];
          boundary[i + 1] = Math.min(boundary[i + 1], Math.sqrt(2 * a * ahead));
        }
      }

      // What each move can reach in its length: from the end backward, then from the start forward
      for (let i = n - 1; i >= 0; i--) {
        if (nominal[i] > 0) boundary[i] = Math.min(boundary[i], Math.sqrt(boundary[i + 1] ** 2 + 2 * a * length[i]));
      }
      for (let i = 0; i < n; i++) {
        if (nominal[i] > 0) boundary[i + 1] = Math.min(boundary[i + 1], Math.sqrt(boundary[i] ** 2 + 2 * a * length[i]));
      }

      // Trapezoids
      let t = 0;
      for (let i = 0; i < n; i++) {
        timing.time[i] = t;
        const vn = nominal[i];
        if (vn === 0) {
          t += base[i];
          continue;
        }
        const s = length[i], v0 = boundary[i], v1 = boundary[i + 1];
        let vp = vn, span;
        if (a === Infinity) {
          span = s / vn;
        } else {
          // Too short to reach the nominal speed: a triangle, peaking where speeding up meets slowing down
          if ((2 * vn * vn - v0 * v0 - v1 * v1) / (2 * a) > s) vp = Math.sqrt((2 * a * s + v0 * v0 + v1 * v1) / 2);
          const ramps = (2 * vp * vp - v0 * v0 - v1 * v1) / (2 * a);
          span = (vp - v0) / a + (vp - v1) / a + Math.max(0, s - ramps) / vp;
        }
        timing.entry[i] = v0;
        timing.peak[i] = vp;
        timing.exit[i] = v1;
        t += span;
      }
      timing.time[n] = t;
      timing.total = t;
      return timing;
    }

    /** The share of move i's path done tau seconds into it, 0..1. */
    fractionAt(i, tau) {
      const span = this.time[i + 1] - this.time[i];
      if (!(span > 0)) return 1;
      const length = this.length[i];
      if (length === 0 || this.accel === Infinity) return Math.min(1, Math.max(0, tau / span));
      const a = this.accel, v0 = this.entry[i], vp = this.peak[i], v1 = this.exit[i];
      const rise = (vp - v0) / a, fall = (vp - v1) / a;
      let s;
      if (tau <= rise) {
        s = v0 * tau + a * tau * tau / 2;
      } else if (tau <= span - fall) {
        s = (v0 + vp) / 2 * rise + vp * (tau - rise);
      } else {
        // Slowing down: what is left, read back from the move's end
        const left = Math.max(0, span - tau);
        s = length - (v1 * left + a * left * left / 2);
      }
      return Math.min(1, Math.max(0, s / length));
    }

    /** Seconds into move i at share f of its path; fractionAt's inverse. */
    elapsedAt(i, f) {
      const span = this.time[i + 1] - this.time[i];
      if (!(span > 0)) return 0;
      const length = this.length[i];
      if (length === 0 || this.accel === Infinity) return f * span;
      const a = this.accel, v0 = this.entry[i], vp = this.peak[i], v1 = this.exit[i];
      const rise = (vp - v0) / a, fall = (vp - v1) / a;
      const up = (v0 + vp) / 2 * rise, down = (vp + v1) / 2 * fall;
      const s = f * length;
      if (s <= up) return (Math.sqrt(v0 * v0 + 2 * a * s) - v0) / a;
      if (s <= length - down) return rise + (s - up) / vp;
      const left = length - s;
      return span - (Math.sqrt(v1 * v1 + 2 * a * left) - v1) / a;
    }

    /** Speed tau seconds into move i, in the planned unit per second; 0 in a move run by time. */
    speedAt(i, tau) {
      const length = this.length[i];
      if (length === 0) return 0;
      const a = this.accel, vp = this.peak[i];
      if (a === Infinity) return vp;
      const span = this.time[i + 1] - this.time[i];
      const v0 = this.entry[i], v1 = this.exit[i];
      if (tau <= (vp - v0) / a) return v0 + a * Math.max(0, tau);
      if (tau <= span - (vp - v1) / a) return vp;
      return v1 + a * Math.max(0, span - tau);
    }

    /** The move under way at time t: the last one that starts at or before it. */
    moveAt(t) {
      const time = this.time;
      let low = 0, high = this.count - 1;
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (time[mid] <= t) low = mid;
        else high = mid - 1;
      }
      return low;
    }

    /**
     * Where playback stands at time t, as {move, f}; the end of the last move past the total.
     * @param {Object} [out] - filled and returned in place of a new object
     */
    positionAt(t, out = { move: 0, f: 0 }) {
      if (this.count === 0) {
        out.move = 0;
        out.f = 0;
      } else if (t >= this.total) {
        out.move = this.count - 1;
        out.f = 1;
      } else {
        const time = Math.max(0, t);
        out.move = this.moveAt(time);
        out.f = this.fractionAt(out.move, time - this.time[out.move]);
      }
      return out;
    }

    /** The time at a playback position. */
    timeAt(position) {
      if (position.move >= this.count) return this.total;
      return this.time[position.move] + this.elapsedAt(position.move, position.f);
    }
  }

  ROOT.ToolpathTiming = ToolpathTiming;
})();