/*!
 * @file        geometry/geometry-utils-tessellation.js
 * @description Turns analytic curves into linear segments
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Curve -> point tessellation and the analytic-primitive -> PathPrimitive
 * conversions built on it. Leaf module: nothing here reaches outside the
 * group except CAMConfig, globalCurveRegistry and PathPrimitive, so it
 * carries no back-reference to GeometryUtils.
 *
 * Segment counts are a PIPELINE contract, not a quality preference: the
 * 0.01mm targetLength is what ArcReconstructor needs to recover analytic
 * arcs after Clipper. Display tessellation is a different rule entirely
 * (renderer3d-toolpath.js arcSegmentCount, sagitta-bounded).
 *
 * Envelope is globalThis, and the only dependency that could not be
 * satisfied under importScripts is PathPrimitive, which contourArcsToPath
 * does not touch.
 */

(function() {
  'use strict';

  const ROOT = globalThis;
  const C = ROOT.CAMConfig.constants;
  const PRECISION = C.precision.coordinate;
  // Chords per full turn come in multiples of this: a vertex on every
  // quadrant point, so a circle's extremes are vertices.
  const TURN_STEP = 16;
  // Fewest chords for an elliptical arc, however small.
  const MIN_ELLIPTICAL_SEGMENTS = 8;
  // Display arcs: fewest pieces per full turn, so a small circle stays round, and most for one arc
  const ARC_MIN_PER_TURN = 48;
  const ARC_MAX_STEPS = 2048;
  const TAU = 2 * Math.PI;
  // Display arcs: the furthest a baked chord strays from its arc, mm. Baked geometry cannot
  // re-flatten on zoom the way ctx.arc() does, so this keeps circles round up close.
  const ARC_SAGITTA = 0.02;
  // End points closer than this, as a file writes them, are one point
  const TEXT_COINCIDENT = 1e-9;

  // NOTE - The viewer page loads this module without PathPrimitive, ArcPrimitive, GeometryPoints
  // or globalCurveRegistry: code on that page may call only arcSteps and sweepFromPoints
  const GeometryTessellation = {
    TEXT_COINCIDENT,

    // Arc rules

    /**
     * The geometry rule, for an arc that is stored: an arcSegment, an ArcPrimitive. An explicit
     * sweepAngle is the truth, and a full circle is only ever an explicit ±2π, since its angles
     * cannot express one. Without one, the angles fold toward the direction, and angles that are
     * equal, or a whole turn apart, are no sweep. Whatever reads an arc from its end points
     * decides a full circle there, with sweepFromPoints, and stores the sweep: do not add a
     * second geometric test here.
     * Pass angles and direction from the same frame: a mirrored direction with unmirrored angles
     * folds into the other half-plane, which changes the magnitude, not just the sign.
     * @param {{sweepAngle?: number, startAngle: number, endAngle: number, clockwise: boolean}} arc
     * @returns {number} radians, negative clockwise
     */
    sweepOf(arc) {
      if (Number.isFinite(arc.sweepAngle)) return arc.sweepAngle;
      let sweep = (arc.endAngle - arc.startAngle) % TAU;
      if (arc.clockwise && sweep > 0) sweep -= TAU;
      else if (!arc.clockwise && sweep < 0) sweep += TAU;
      return sweep;
    },

    /**
     * The motion rule, for an arc read from its end points: a G-code block, a Gerber arc, a plan
     * command. The signed sweep from (u0, v0) to (u1, v1) round (cu, cv), and a whole turn when
     * the end points lie within `coincident` of each other, as LinuxCNC reads them. Callers pass
     * the threshold their numbers carry: TEXT_COINCIDENT for coordinates as a file writes them,
     * precision.coordinate for plans. Turns past the first (a P word) are the caller's.
     * @returns {number} radians, negative clockwise
     */
    sweepFromPoints(cu, cv, u0, v0, u1, v1, clockwise, coincident) {
      if (Math.hypot(u1 - u0, v1 - v0) <= coincident) return clockwise ? -TAU : TAU;
      let sweep = Math.atan2(v1 - cv, u1 - cu) - Math.atan2(v0 - cv, u0 - cu);
      if (clockwise && sweep >= 0) sweep -= TAU;
      else if (!clockwise && sweep <= 0) sweep += TAU;
      return sweep;
    },

    /**
     * Whether an arc from angle a0 over a signed sweep passes `angle`. Y-up: a negative sweep
     * runs toward decreasing angles.
     */
    arcPasses(a0, sweep, angle) {
      if (Math.abs(sweep) >= TAU) return true;
      const along = sweep >= 0 ? angle - a0 : a0 - angle;
      return ((along % TAU) + TAU) % TAU <= Math.abs(sweep);
    },

    /**
     * Grows bounds {minX, minY, maxX, maxY} in place to the axis extremes an arc reaches, from
     * angle a0 over a signed sweep. Its end points are the caller's.
     */
    arcExtents(bounds, cx, cy, radius, a0, sweep) {
      if (this.arcPasses(a0, sweep, 0)) bounds.maxX = Math.max(bounds.maxX, cx + radius);
      if (this.arcPasses(a0, sweep, Math.PI / 2)) bounds.maxY = Math.max(bounds.maxY, cy + radius);
      if (this.arcPasses(a0, sweep, Math.PI)) bounds.minX = Math.min(bounds.minX, cx - radius);
      if (this.arcPasses(a0, sweep, -Math.PI / 2)) bounds.minY = Math.min(bounds.minY, cy - radius);
    },

    /**
     * Chords an arc of `sweep` radians needs so none strays more than
     * `tolerance` from it: each chord may span 2·acos(1 - tolerance / r).
     * @param {number} radius
     * @param {number} sweep - radians, either sign
     * @param {number} tolerance - mm
     * @returns {number} at least 1
     */
    sagittaSegments(radius, sweep, tolerance) {
      const s = Math.abs(sweep);
      if (!(radius > tolerance) || !(s > 0)) return 1;
      return Math.max(1, Math.ceil(s / (2 * Math.acos(1 - tolerance / radius))));
    },

    /**
     * DISPLAY tessellation: pieces for an arc of `sweep` radians, none further
     * than `sagitta` from it - baked geometry cannot re-flatten on zoom the way
     * ctx.arc() does. The floor is per turn and chord length never lowers the
     * count, so a small circle is as round as a quarter of it. Shared so the 3D
     * views and program walks cut arcs alike.
     * @param {number} radius - mm
     * @param {number} sweep - radians, either sign
     * @returns {number} at least 2
     */
    arcSteps(radius, sweep) {
      const s = Math.abs(sweep);
      const floor = Math.max(2, Math.ceil(ARC_MIN_PER_TURN * s / (2 * Math.PI)));
      if (!(radius > 0 && s > 0)) return floor;
      const ratio = Math.max(-1, Math.min(1, 1 - ARC_SAGITTA / radius));
      const maxStep = 2 * Math.acos(ratio);
      const bySagitta = maxStep > 1e-9 ? Math.ceil(s / maxStep) : ARC_MAX_STEPS;
      return Math.min(ARC_MAX_STEPS, Math.max(floor, bySagitta));
    },

    /**
     * PIPELINE tessellation: chords per full turn at geometry.segments
     * tolerance, a multiple of TURN_STEP within [minPerTurn, maxPerTurn].
     * Feeds Clipper; ArcReconstructor recovers the analytic arcs after.
     * Display tessellation is a different rule: arcSteps.
     * @param {number} radius
     * @returns {number}
     */
    getOptimalSegments(radius) {
      const cfg = C.geometry.segments;
      const n = Math.ceil(this.sagittaSegments(radius, 2 * Math.PI, cfg.tolerance) / TURN_STEP) * TURN_STEP;
      return Math.max(cfg.minPerTurn, Math.min(cfg.maxPerTurn, n));
    },

    /**
     * Segment count for a partial arc at PIPELINE tolerance: the full-
     * circle count scaled by sweep. Floor of 2 keeps a hairline arc a
     * segment rather than a point.
     */
    arcSegmentsFor(radius, sweep) {
      const full = this.getOptimalSegments(radius);
      return Math.max(2, Math.ceil(full * Math.abs(sweep) / (2 * Math.PI)));
    },

    /**
     * Uniform steps a Bézier needs to stay within geometry.segments
     * tolerance (Wang's bound): n = sqrt(d(d - 1) / 8 · M / tolerance),
     * with d the degree and M the largest second difference of the
     * control points. Capped at maxPerTurn.
     * @param {Array<{x, y}>} p - 3 or 4 control points
     * @returns {number}
     */
    bezierSegments(p) {
      const cfg = C.geometry.segments;
      const d = p.length - 1;
      let m = 0;
      for (let i = 0; i + 2 < p.length; i++) {
        m = Math.max(m, Math.hypot(p[i].x - 2 * p[i + 1].x + p[i + 2].x, p[i].y - 2 * p[i + 1].y + p[i + 2].y));
      }
      return Math.min(cfg.maxPerTurn, Math.max(1, Math.ceil(Math.sqrt(d * (d - 1) / 8 * m / cfg.tolerance))));
    },

    tessellateCubicBezier(p0, p1, p2, p3) {
      const a = [];
      const t = this.bezierSegments([p0, p1, p2, p3]);
      // This loop starts at 0, so it *includes* the start point
      for (let s = 0; s <= t; s++) {
        const e = s / t;
        const o = 1 - e;
        a.push({
          x: o * o * o * p0.x + 3 * o * o * e * p1.x + 3 * o * e * e * p2.x + e * e * e * p3.x,
          y: o * o * o * p0.y + 3 * o * o * e * p1.y + 3 * o * e * e * p2.y + e * e * e * p3.y
        });
      }
      return a;
    },

    tessellateQuadraticBezier(p0, p1, p2) {
      const a = [];
      const t = this.bezierSegments([p0, p1, p2]);
      // This loop starts at 0, so it *includes* the start point
      for (let s = 0; s <= t; s++) {
        const e = s / t;
        const o = 1 - e;
        a.push({ x: o * o * p0.x + 2 * o * e * p1.x + e * e * p2.x, y: o * o * p0.y + 2 * o * e * p1.y + e * e * p2.y });
      }
      return a;
    },

    tessellateEllipticalArc(p1, p2, rx, ry, phi, fA, fS) {
      // SVG arc-to-centerpoint conversion logic
      const a = Math.sin(phi * Math.PI / 180),
            s = Math.cos(phi * Math.PI / 180),
            e = (p1.x - p2.x) / 2,
            o = (p1.y - p2.y) / 2,
            r = s * e + a * o,
            h = -a * e + s * o;
      rx = Math.abs(rx);
      ry = Math.abs(ry);
      let c = r * r / (rx * rx) + h * h / (ry * ry);
      if (c > 1) {
        rx *= Math.sqrt(c);
        ry *= Math.sqrt(c);
      }
      const l = (rx * rx * ry * ry - rx * rx * h * h - ry * ry * r * r) / (rx * rx * h * h + ry * ry * r * r),
            d = (fA === fS ? -1 : 1) * Math.sqrt(Math.max(0, l)),
            M = d * (rx * h / ry),
            g = d * (-ry * r / rx),
            x = s * M - a * g + (p1.x + p2.x) / 2,
            y = a * M + s * g + (p1.y + p2.y) / 2;
      const I = (t, p) => {
        const i = t[0] * p[1] - t[1] * p[0] < 0 ? -1 : 1;
        const dot = (t[0] * p[0] + t[1] * p[1]) / (Math.sqrt(t[0] * t[0] + t[1] * t[1]) * Math.sqrt(p[0] * p[0] + p[1] * p[1]));
        return i * Math.acos(Math.max(-1, Math.min(1, dot)));
      };
      const u = I([1, 0], [(r - M) / rx, (h - g) / ry]);
      let m = I([(r - M) / rx, (h - g) / ry], [(-r - M) / rx, (-h - g) / ry]);
      if (fS === 0 && m > 0) m -= 2 * Math.PI;
      else if (fS === 1 && m < 0) m += 2 * Math.PI;
      // Uniform parameter steps stray most at the ends of the major axis,
      // exactly as far as on a circle of the larger radius.
      const k = Math.max(MIN_ELLIPTICAL_SEGMENTS, this.arcSegmentsFor(Math.max(rx, ry), m));
      const P = [];
      // This loop starts at 0, so it *includes* the start point
      for (let t = 0; t <= k; t++) {
        const i = u + m * t / k, e_cos = Math.cos(i), o_sin = Math.sin(i);
        P.push({
          x: x + rx * (s * e_cos - a * o_sin),
          y: y + ry * (a * e_cos + s * o_sin)
        });
      }
      return P;
    },

    // Analytic primitive -> PathPrimitive

    circleToPath(primitive) {
      const segments = this.getOptimalSegments(primitive.radius);
      const points = [];
      const arcSegments = [];
      const isHole = primitive.properties?.polarity === 'clear';
      const directionMult = isHole ? -1 : 1; // CW for holes (-1), CCW for outers (+1) in Y-up
      // Register circle curve
      let curveId = null;
      if (ROOT.globalCurveRegistry) {
        curveId = ROOT.globalCurveRegistry.register({
          type: 'circle',
          center: { x: primitive.center.x, y: primitive.center.y },
          radius: primitive.radius,
          clockwise: isHole,
          source: 'circle_to_path'
        });
      }
      // Generate points natively in correct winding
      for (let i = 0; i < segments; i++) {
        // Base 2*PI prevents negative angle wrap issues
        const angle = (2 * Math.PI + directionMult * (i / segments) * 2 * Math.PI) % (2 * Math.PI);
        const nextAngle = (2 * Math.PI + directionMult * ((i + 1) % segments / segments) * 2 * Math.PI) % (2 * Math.PI);
        points.push({
          x: primitive.center.x + primitive.radius * Math.cos(angle),
          y: primitive.center.y + primitive.radius * Math.sin(angle),
          curveId: curveId,
          segmentIndex: i,
          totalSegments: segments,
          t: i / segments
        });
        arcSegments.push({
          startIndex: i,
          endIndex: (i + 1) % segments,
          center: { x: primitive.center.x, y: primitive.center.y },
          radius: primitive.radius,
          startAngle: angle,
          endAngle: nextAngle,
          clockwise: isHole,
          curveId: curveId
        });
      }
      const contour = {
        points: points,
        isFullCircle: true,
        isHole: isHole,
        nestingLevel: 0,
        parentId: null,
        arcSegments: arcSegments,
        curveIds: curveId ? [curveId] : []
      };
      return new PathPrimitive([contour], {...primitive.properties, closed: true, fill: true});
    },

    /**
     * Obround → closed PathPrimitive, CHORD encoded on the slot points
     * pA..pD that GeometryTranslator.getObroundData also uses (pA/pD left
     * of start → end, pB/pC right). The outer ring runs CCW from pA:
     * start cap, side, end cap, side. A hole is the same ring reversed,
     * from pD. A stadium with no straight run is a circle.
     */
    obroundToPath(primitive) {
      const f = ROOT.GeometryPoints.obroundFrame(primitive);
      const r = f.radius;
      if (r <= PRECISION) return null;
      if (Math.abs(primitive.width - primitive.height) < PRECISION) {
        return this.circleToPath({ center: f.center, radius: r, properties: primitive.properties });
      }
      const isHole = primitive.properties?.polarity === 'clear';
      const startId = ROOT.globalCurveRegistry.register({ type: 'arc', center: f.start, radius: r, clockwise: false, source: 'obround_cap1' });
      const endId = ROOT.globalCurveRegistry.register({ type: 'arc', center: f.end, radius: r, clockwise: false, source: 'obround_cap2' });
      const tangent = (cap, side, curveId) => ({ x: cap.x + side * f.nx * r, y: cap.y + side * f.ny * r, curveId });
      const pA = tangent(f.start, 1, startId);
      const pB = tangent(f.start, -1, startId);
      const pC = tangent(f.end, -1, endId);
      const pD = tangent(f.end, 1, endId);
      const axis = Math.atan2(f.uy, f.ux);
      const quarter = Math.PI / 2;
      const capArc = (startIndex, center, curveId, startAngle, sweepAngle) => ({
        startIndex,
        endIndex: startIndex + 1,
        center,
        radius: r,
        startAngle,
        endAngle: startAngle + sweepAngle,
        sweepAngle,
        clockwise: sweepAngle < 0,
        curveId
      });
      const points = isHole ? [pD, pC, pB, pA] : [pA, pB, pC, pD];
      const arcSegments = isHole
        ? [capArc(0, f.end, endId, axis + quarter, -Math.PI), capArc(2, f.start, startId, axis + 3 * quarter, -Math.PI)]
        : [capArc(0, f.start, startId, axis + quarter, Math.PI), capArc(2, f.end, endId, axis - quarter, Math.PI)];
      const contour = { points, isHole, nestingLevel: 0, parentId: null, arcSegments, curveIds: [startId, endId].filter(Boolean) };
      return new PathPrimitive([contour], { ...primitive.properties, closed: true, fill: true });
    },

    rectangleToPoints(primitive, isHole = false) {
      const { x, y } = primitive.position, w = primitive.width, h = primitive.height;
      // Clipper2 Y-Up Standard:
      // CCW (Outer): Bottom-Left -> Bottom-Right -> Top-Right -> Top-Left
      // CW (Hole): Bottom-Left -> Top-Left -> Top-Right -> Bottom-Right
      return isHole
        ? [
          { x: x, y: y }, // Bottom-left
          { x: x, y: y + h }, // Top-left
          { x: x + w, y: y + h }, // Top-right
          { x: x + w, y: y }
        ]
        : [
          { x: x, y: y }, // Bottom-left
          { x: x + w, y: y }, // Bottom-right
          { x: x + w, y: y + h }, // Top-right
          { x: x, y: y + h }
        ];
    },

    bezierToPoints(primitive) {
      return primitive.points.length === 4
        ? this.tessellateCubicBezier(...primitive.points)
        : primitive.points.length === 3
          ? this.tessellateQuadraticBezier(...primitive.points)
          : [];
    },

    ellipticalArcToPoints(primitive) {
      return this.tessellateEllipticalArc(
        primitive.startPoint, primitive.endPoint,
        primitive.rx, primitive.ry, primitive.phi,
        primitive.fA, primitive.fS
      );
    },

    /**
     * Contour with analytic arcs → dense polygon, as a new contour with no
     * arc metadata; the original is not modified. Every arcSegment is a
     * CHORD: it joins points[startIndex] to points[endIndex], the next
     * vertex (0 for the arc that closes the ring), and points holds no
     * vertex inside an arc. Raw points are therefore lossy wherever arcs
     * exist, so every reader of raw points (booleans, area, containment)
     * comes through here. Each arc gets arcSegmentsFor() points tagged
     * with its curveId for the reconstructor. A circleToPath ring
     * (isFullCircle with its vertices) is already dense and comes back as
     * a plain copy.
     */
    contourArcsToPath(contour) {
      if (!contour.arcSegments || contour.arcSegments.length === 0) return contour;
      if (contour.isFullCircle && contour.points.length > 2) return { ...contour, points: contour.points.slice(), arcSegments: [] };
      const arcMap = new Map();
      contour.arcSegments.forEach(arc => arcMap.set(arc.startIndex, arc));
      const newPoints = [];
      let i = 0;
      while (i < contour.points.length) {
        const arc = arcMap.get(i);
        newPoints.push(contour.points[i]);
        if (!arc) {
          i++;
          continue;
        }
        const sweep = this.sweepOf(arc);
        const segments = this.arcSegmentsFor(arc.radius, sweep);
        for (let s = 1; s < segments; s++) {
          const angle = arc.startAngle + sweep * (s / segments);
          newPoints.push({
            x: arc.center.x + arc.radius * Math.cos(angle),
            y: arc.center.y + arc.radius * Math.sin(angle),
            curveId: arc.curveId,
            segmentIndex: s, // packed into the Clipper Z word with curveId
            totalSegments: segments,
            t: s / segments
          });
        }
        // The arc that closes the ring (endIndex 0) ends the walk.
        if (arc.endIndex <= i) break;
        i = arc.endIndex;
      }
      return {
        points: newPoints,
        isHole: contour.isHole,
        nestingLevel: contour.nestingLevel,
        parentId: contour.parentId,
        arcSegments: [],
        curveIds: contour.curveIds || []
      };
    },

    debug(message, data = null) {
      DebugLog.log('GeometryTessellation', message, data);
    }
  };

  ROOT.GeometryTessellation = GeometryTessellation;
})();