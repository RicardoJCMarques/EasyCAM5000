/*!
 * @file        toolpath/toolpath-primitives.js
 * @description Shared primitive classes for toolpath generation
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
  const PRECISION = ROOT.CAMConfig.constants.precision.coordinate;

  /** Lightweight motion command structure */
  // NOTE - one heap object per move, by design: planning
  // (translate → optimize → machine-process) works on plain, writable commands.
  // If a large relief job needs the memory, pack the machine-ready stream into a
  // batch object after the machine pass, for export and preview only.
  // Sharing one command object across depth-level plans is NOT a cheap version of
  // this: insertIndexMoves elevates cmd.z in place, so a shared object takes the
  // apothem once per plan.
  class MotionCommand {
    constructor(type, coords, params = {}) {
      this.type = type; // 'RAPID', 'LINEAR', 'ARC_CW', 'ARC_CCW', 'PLUNGE', 'RETRACT', 'DWELL'
      // Only set coordinates that are explicitly provided
      this.x = coords.x !== undefined ? coords.x : null;
      this.y = coords.y !== undefined ? coords.y : null;
      this.z = coords.z !== undefined ? coords.z : null;
      // 4th axis (degrees, accumulated - never wrapped). Set only by
      // the rotary θ→A conversion; null/absent means no rotary word.
      if (coords.a !== undefined) this.a = coords.a;
      this.f = params.feed;
      // Arc parameters (I,J are relative offsets from start)
      if (type === 'ARC_CW' || type === 'ARC_CCW') {
        this.i = params.i;
        this.j = params.j;
      }
      // Optional parameters
      if (params.dwell) this.dwell = params.dwell;
      if (params.cycleType) this.cycleType = params.cycleType;
      if (params.retract !== undefined) this.retract = params.retract;
      if (params.peckDepth !== undefined) this.peckDepth = params.peckDepth;
      if (params.comment) this.comment = params.comment;
    }
  }

  /** Toolpath plan container */
  class ToolpathPlan {
    constructor(operationId) {
      this.operationId = operationId;
      this.commands = [];
      this.metadata = {
        tool: null,
        boundingBox: null,
        depthLevels: [],
        entryPoint: null,
        exitPoint: null,
        cutDepth: 0,
        feedRate: 150,
        isClosedLoop: false,
        isSimpleCircle: false,
        primitiveType: 'unknown'
      };
    }

    addCommand(cmd) {
      this.commands.push(cmd);
    }

    addRapid(x, y, z) {
      this.commands.push(new MotionCommand('RAPID', {
        x: x !== undefined ? x : null, 
        y: y !== undefined ? y : null, 
        z: z !== undefined ? z : null
      }));
    }

    addLinear(x, y, z, feed) {
      this.commands.push(new MotionCommand('LINEAR', {
        x: x !== undefined ? x : null, 
        y: y !== undefined ? y : null, 
        z: z !== undefined ? z : null
      }, { feed: feed }));
    }

    addPlunge(z, feed) {
      this.commands.push(new MotionCommand('PLUNGE', {x: null, y: null, z}, {feed}));
    }

    addRetract(z) {
      this.commands.push(new MotionCommand('RETRACT', {x: null, y: null, z}));
    }

    addArc(x, y, z, i, j, clockwise, feed) {
      const type = clockwise ? 'ARC_CW' : 'ARC_CCW';
      this.commands.push(new MotionCommand(type, {x, y, z}, {i, j, feed}));
    }

    addDwell(duration) {
      this.commands.push(new MotionCommand('DWELL', {x: null, y: null, z: null}, {dwell: duration}));
    }

    addCannedSimple(x, y, z, retract, feed, dwell) {
      this.commands.push(new MotionCommand('CANNED_SIMPLE', {x, y, z}, {retract, feed, dwell}));
    }

    addCannedPeck(x, y, z, retract, peckDepth, feed, cycleType = 'G83') {
      this.commands.push(new MotionCommand('CANNED_PECK', {x, y, z}, {retract, peckDepth, feed, cycleType}));
    }

    /** Computes and stores the XY bounding box from this plan's commands.*/
    computeBounds() {
      let minX = Infinity, minY = Infinity;
      let maxX = -Infinity, maxY = -Infinity;
      const include = (x, y) => {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      };
      for (const cmd of this.commands) {
        if (cmd.x !== null && cmd.x !== undefined && cmd.y !== null && cmd.y !== undefined) include(cmd.x, cmd.y);
      }
      // A full circle is a single arc command, so the loop above only sees
      // its start point and the box collapses to that point - proximity
      // clustering then mis-measures it. Use the circle's center/radius
      // (set in analyzePrimitive) for the true extent.
      const c = this.metadata.center;
      const r = this.metadata.radius;
      if (this.metadata.isSimpleCircle && c && typeof r === 'number' && r > 0) {
        include(c.x - r, c.y - r);
        include(c.x + r, c.y + r);
      }
      this.metadata.boundingBox = { minX, minY, maxX, maxY };
      return this.metadata.boundingBox;
    }

    /**
     * Whether a points array forms a closed loop (first ≈ last).
     * @param {Array<{x:number,y:number}>} points
     * @param {number} [precision] - distance threshold (default: config)
     */
    static isClosedPoints(points, precision) {
      if (!points || points.length < 2) return false;
      const first = points[0];
      const last = points[points.length - 1];
      const dx = first.x - last.x;
      const dy = first.y - last.y;
      const threshold = precision !== undefined ? precision : PRECISION;
      return (dx * dx + dy * dy) < (threshold * threshold);
    }
  }

  /**
   * Feed classification shared by generation, reversal and simplification.
   * Lives here rather than on the 3D translator so a 2D-only app never has
   * to load it.
   */
  const ToolpathFeeds = {
    /** tan(descentFeedAngle). Descents steeper than this use plungeRate. */
    slopeGate() {
      const T3D = ROOT.CAMConfig.defaults.toolpath.generation.threeD;
      return Math.tan((T3D.descentFeedAngleDeg * Math.PI) / 180);
    },

    /** Feed for a segment whose delta is (dz, dxy). */
    feedFor(dz, dxy, feedRate, plungeRate, gate) {
      return (dz < 0 && Math.abs(dz) > dxy * gate) ? plungeRate : feedRate;
    }
  };

  ROOT.ToolpathFeeds = ToolpathFeeds;
  ROOT.MotionCommand = MotionCommand;
  ROOT.ToolpathPlan = ToolpathPlan;
})();