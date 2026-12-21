/*!
 * @file        geometry/geometry-utils-points.js
 * @description 
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * 
 * Point and polyline maths shared by the main thread and the field worker.
 * Stateless geometry queries over plain data: points, rings, and
 * primitive-shaped plain objects. GeometryUtils re-exports every method by
 * reference.
 */

(function() {
  'use strict';

  const ROOT = (typeof self !== 'undefined') ? self : window;

  const GeometryPoints = {
    /**
     * AABB of an array of {x,y} points. Returns null for empty input or if
     * any coordinate is non-finite (callers treat null as "no bounds").
     */
    boundsOfPoints(points) {
      if (!points || points.length === 0) return null;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of points) {
        if (!p) continue;
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      return (Number.isFinite(minX) && Number.isFinite(maxX))
        ? { minX, minY, maxX, maxY }
        : null;
    },

    /**
     * Merges an array of AABB objects ({minX,minY,maxX,maxY}), skipping
     * null/undefined entries. Returns null if nothing merged or the result
     * is non-finite.
     */
    mergeBounds(boundsList) {
      if (!boundsList || boundsList.length === 0) return null;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const b of boundsList) {
        if (!b) continue;
        if (b.minX < minX) minX = b.minX;
        if (b.minY < minY) minY = b.minY;
        if (b.maxX > maxX) maxX = b.maxX;
        if (b.maxY > maxY) maxY = b.maxY;
      }
      return (Number.isFinite(minX) && Number.isFinite(maxX)) ? { minX, minY, maxX, maxY } : null;
    },

    /**
     * Signed area of a closed ring. Y-up: positive = CCW = outer. Arcs,
     * stored as chords, add their circular segment, (r² / 2)(φ - sin φ)
     * for a sweep φ, so a ring of one or two arcs keeps its true area
     * rather than its chords' zero.
     * @param {Array<{x, y}>} points
     * @param {Array<Object>} [arcSegments] - the ring's chord arcs
     * @returns {number}
     */
    calculateWinding(points, arcSegments = null) {
      if (!points || points.length === 0) return 0;
      let area = 0;
      const len = points.length;
      for (let i = 0; i < len; i++) {
        const j = i === len - 1 ? 0 : i + 1;
        area += points[i].x * points[j].y - points[j].x * points[i].y;
      }
      area /= 2;
      for (const arc of arcSegments || []) {
        const sweep = ROOT.GeometryTessellation.sweepOf(arc);
        area += arc.radius * arc.radius * (sweep - Math.sin(sweep)) / 2;
      }
      return area;
    },

    isClockwise(points, arcSegments = null) {
      return this.calculateWinding(points, arcSegments) < 0;
    },

    /** XY length of an open polyline. */
    polylineLength(points) {
      let length = 0;
      for (let i = 1; i < points.length; i++) {
        length += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
      }
      return length;
    },

    /** Squared perpendicular distance from point p to line segment p1→p2. */
    getSqDistToSegment(p, p1, p2) {
      let x = p1.x, y = p1.y;
      let dx = p2.x - x, dy = p2.y - y;
      if (dx !== 0 || dy !== 0) {
        const t = ((p.x - x) * dx + (p.y - y) * dy) / (dx * dx + dy * dy);
        if (t > 1) {
          x = p2.x;
          y = p2.y;
        } else if (t > 0) {
          x += dx * t;
          y += dy * t;
        }
      }
      dx = p.x - x;
      dy = p.y - y;
      return dx * dx + dy * dy;
    },

    /**
     * Non-recursive Douglas-Peucker simplification.
     * @param {Array} points - Array of {x,y} points.
     * @param {number} sqTolerance - Squared distance tolerance.
     * @param {Set} [protectedIndices] - Indices that must survive (e.g. arc endpoints).
     * @returns {Object} { points, indexMap } where indexMap[oldIndex] = newIndex or -1.
     */
    simplifyPolyline2D(points, sqTolerance, protectedIndices = null) {
      const len = points.length;
      if (len < 3) return { points: points.slice(), indexMap: points.map((_, i) => i) };

      const markers = new Uint8Array(len);
      markers[0] = 1;
      markers[len - 1] = 1;

      if (protectedIndices) {
        for (const idx of protectedIndices) {
          if (idx >= 0 && idx < len) markers[idx] = 1;
        }
      }

      const stack = [[0, len - 1]];
      while (stack.length > 0) {
        const [first, last] = stack.pop();
        let maxSqDist = 0;
        let index = first;
        for (let i = first + 1; i < last; i++) {
          const sqDist = this.getSqDistToSegment(points[i], points[first], points[last]);
          if (sqDist > maxSqDist) {
            index = i;
            maxSqDist = sqDist;
          }
        }
        if (maxSqDist > sqTolerance) {
          markers[index] = 1;
          if (index - first > 1) stack.push([first, index]);
          if (last - index > 1) stack.push([index, last]);
        }
      }

      const newPoints = [];
      const indexMap = new Array(len).fill(-1);
      for (let i = 0; i < len; i++) {
        if (markers[i]) {
          indexMap[i] = newPoints.length;
          newPoints.push(points[i]);
        }
      }
      return { points: newPoints, indexMap };
    },

    /**
     * Ray-casting point-in-polygon test. Uses the Jordan curve theorem: a ray
     * from the point crosses the boundary an odd number of times iff the point
     * is inside. Expression order is load-bearing - a boundary point can land
     * on either side by one ULP, and v-carve parity tests read the result.
     */
    pointInPolygon(point, polygon) {
      if (!polygon || polygon.length < 3) return false;
      let inside = false;
      const n = polygon.length;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const xi = polygon[i].x, yi = polygon[i].y;
        const xj = polygon[j].x, yj = polygon[j].y;
        if ((yi > point.y) !== (yj > point.y) && point.x < (xj - xi) * (point.y - yi) / (yj - yi) + xi) {
          inside = !inside;
        }
      }
      return inside;
    },

    /**
     * Stadium geometry of an obround-shaped object: centre, cap radius,
     * cap centres (start/end along the long axis), the unit axis u and
     * its left normal n. rotation is radians CCW about the centre; an
     * unrotated obround keeps its exact axis-aligned values.
     */
    obroundFrame(prim) {
      const { x, y } = prim.position;
      const w = prim.width;
      const h = prim.height;
      const horizontal = w > h;
      const radius = Math.min(w, h) / 2;
      const center = { x: x + w / 2, y: y + h / 2 };
      const rotation = prim.rotation;
      let ux = horizontal ? 1 : 0;
      let uy = horizontal ? 0 : 1;
      let start;
      let end;
      if (rotation === 0) {
        start = horizontal ? { x: x + radius, y: center.y } : { x: center.x, y: y + radius };
        end = horizontal ? { x: x + w - radius, y: center.y } : { x: center.x, y: y + h - radius };
      } else {
        const t = rotation + (horizontal ? 0 : Math.PI / 2);
        const half = Math.abs(w - h) / 2;
        ux = Math.cos(t);
        uy = Math.sin(t);
        start = { x: center.x - ux * half, y: center.y - uy * half };
        end = { x: center.x + ux * half, y: center.y + uy * half };
      }
      return { center, radius, start, end, ux, uy, nx: -uy, ny: ux };
    },

    /**
     * Obround under an affine matrix {a, b, c, d, e, f}, as {position,
     * width, height, rotation}. Null when the matrix shears or scales
     * unevenly: that turns the caps into ellipses.
     */
    transformObround(prim, m) {
      const sx2 = m.a * m.a + m.b * m.b;
      const sy2 = m.c * m.c + m.d * m.d;
      const tol = 1e-9 * Math.max(sx2, sy2);
      if (Math.abs(sx2 - sy2) > tol || Math.abs(m.a * m.c + m.b * m.d) > tol) return null;
      const scale = Math.sqrt(sx2);
      const f = this.obroundFrame(prim);
      const cx = m.a * f.center.x + m.c * f.center.y + m.e;
      const cy = m.b * f.center.x + m.d * f.center.y + m.f;
      const axis = Math.atan2(m.b * f.ux + m.d * f.uy, m.a * f.ux + m.c * f.uy);
      const width = prim.width * scale;
      const height = prim.height * scale;
      return {
        position: { x: cx - width / 2, y: cy - height / 2 },
        width,
        height,
        rotation: axis - (prim.width > prim.height ? 0 : Math.PI / 2)
      };
    },

    /**
     * Point-inside test for a primitive-shaped plain object. Analytic
     * shapes get their exact test; paths use even-odd across ALL
     * contours, so a hole reads as outside.
     */
    pointInPrimitive(prim, pt) {
      if (prim.type === 'circle') {
        const dx = pt.x - prim.center.x;
        const dy = pt.y - prim.center.y;
        return dx * dx + dy * dy <= prim.radius * prim.radius;
      }
      if (prim.type === 'rectangle') {
        return pt.x >= prim.position.x && pt.x <= prim.position.x + prim.width &&
          pt.y >= prim.position.y && pt.y <= prim.position.y + prim.height;
      }
      if (prim.type === 'obround') {
        // A stadium is every point within the cap radius of its axis.
        const f = this.obroundFrame(prim);
        return this.getSqDistToSegment(pt, f.start, f.end) <= f.radius * f.radius;
      }
      if (!prim.contours) return false;
      // XOR across contours, not per contour: an odd number of
      // enclosing rings is inside, which is the even-odd fill rule.
      let inside = false;
      for (const c of prim.contours) {
        if (this.pointInPolygon(pt, this.ringPoints(c))) inside = !inside;
      }
      return inside;
    },

    /**
     * True when pt is within maxDist of the primitive's OUTLINE - the
     * stroke hit-test, and the edge-tolerance pass for filled shapes.
     */
    pointNearPrimitive(prim, pt, maxDist) {
      if (prim.type === 'circle') {
        const dx = pt.x - prim.center.x;
        const dy = pt.y - prim.center.y;
        return Math.abs(Math.sqrt(dx * dx + dy * dy) - prim.radius) <= maxDist;
      }
      if (prim.type === 'obround') {
        const f = this.obroundFrame(prim);
        return Math.abs(Math.sqrt(this.getSqDistToSegment(pt, f.start, f.end)) - f.radius) <= maxDist;
      }
      if (!prim.contours) return false;
      const maxSq = maxDist * maxDist;
      // A closed ring's last point joins its first.
      const closed = prim.properties?.closed !== false;
      for (const c of prim.contours) {
        const pts = this.ringPoints(c);
        if (!pts || pts.length < 2) continue;
        const edges = closed && pts.length > 2 ? pts.length : pts.length - 1;
        for (let i = 0; i < edges; i++) {
          if (this.getSqDistToSegment(pt, pts[i], pts[(i + 1) % pts.length]) <= maxSq) return true;
        }
      }
      return false;
    },

    /**
     * A contour's ring as plain points: chord arcs come back tessellated,
     * so a point test sees the curve rather than its chord.
     * @param {Object} contour
     * @returns {Array<{x, y}>}
     */
    ringPoints(contour) {
      return contour.arcSegments?.length ? ROOT.GeometryTessellation.contourArcsToPath(contour).points : contour.points;
    }
  };

  ROOT.GeometryPoints = GeometryPoints;
}());