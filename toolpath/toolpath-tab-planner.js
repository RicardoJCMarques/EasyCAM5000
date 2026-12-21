/*!
 * @file        toolpath/toolpath-tab-planner.js
 * @description Calculates tab positions for cutout polygons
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
  const C = ROOT.CAMConfig.constants;
  const D = ROOT.CAMConfig.defaults;
  const PRECISION = C.precision.coordinate;
  // Tab layouts scored: evenly spaced from phase 0, then from a phase
  // centred on each of the longest straights, and the best one kept. A
  // fixed candidate list, each scored once; the cap bounds the cost on
  // dense outlines.
  const TAB_PHASE_CANDIDATES = 64;

  /** Calculates and returns tab positions (start/end distances) along a closed contour. */
  class ToolpathTabPlanner {
    constructor(translator) {
      this.translator = translator;
    }

    /**
     * Tab placement for one contour, as a flat list of LINEAR/ARC motion
     * commands in machine coordinates (transforms applied), each tagged
     * metadata.isTab for MachineProcessor's Z lifts.
     * @param {Object} geometrySource - contour with points and arcSegments
     * @param {Object} context - pipeline context
     * @returns {Array<MotionCommand>}
     */
    calculateTabPositions(geometrySource, context) {
      const tabWidth = context.strategy.cutout.tabWidth;
      const tabCount = context.strategy.cutout.tabs;
      if (tabCount <= 0 || !geometrySource.points) return [];
      const toolDiameter = context.tool.diameter;
      // Add the tool diameter to the requested width to create the physical gap
      const compensatedTabWidth = tabWidth + toolDiameter;
      const segments = this.mapSegmentsToDistance(geometrySource);
      const totalLength = segments.length === 0 ? 0 : segments[segments.length - 1].endDistance;
      if (totalLength <= PRECISION || totalLength < compensatedTabWidth * tabCount) return [];
      // Pass the compensated width down into the range calculator
      const tabRanges = this.calculateTabRanges(segments, tabCount, compensatedTabWidth, totalLength);
      // Split Geometry using Tab Ranges (with transforms for correct G-code output)
      const motionCommands = this.splitGeometryByRanges(geometrySource, tabRanges, context.cutting.feedRate, context.transforms);
      return motionCommands;
    }

    /**
     * Tab ranges [start, end] along the contour, sorted by start.
     * Tabs start evenly spaced; each one then slides onto the nearest
     * straight segment that can hold it, if one is within reach
     * (tabs.snapReach of the spacing, capped so neighbours never touch).
     * The phase of the even layout is chosen to put the most tabs on
     * straights; a tab centred on one of the longest straights is always
     * a candidate. A tab that finds no straight stays on its arc or
     * corner (splitGeometryByRanges cuts arcs at tab ends), and a tab
     * over the seam splits in two (handleBoundary).
     */
    calculateTabRanges(segments, tabCount, tabWidth, totalLength) {
      const cfg = D.toolpath.tabs;
      const half = tabWidth / 2;
      const spacing = totalLength / tabCount;
      // Two neighbours sliding toward each other stay at least a tab apart.
      const reach = Math.max(0, Math.min(spacing * cfg.snapReach, (spacing - tabWidth) / 2));
      // Tab-centre intervals that keep a whole tab on one straight segment.
      const windows = segments
        .filter(s => s.type === 'linear' && s.length >= Math.max(cfg.minTabLength, tabWidth))
        .map(s => ({ from: s.startDistance + half, to: s.endDistance - half, length: s.length }));
      const wrap = d => ((d % totalLength) + totalLength) % totalLength;
      // Nearest centre on any straight, measured around the closed contour.
      const snap = target => {
        let best = null;
        for (const w of windows) {
          for (const t of [target - totalLength, target, target + totalLength]) {
            const pos = Math.min(w.to, Math.max(w.from, t));
            const dist = Math.abs(t - pos);
            if (!best || dist < best.dist) best = { pos, dist, length: w.length };
          }
        }
        return best;
      };
      const layout = phase => {
        const result = { centres: [], onStraight: 0, shift: 0, straightLength: 0 };
        for (let k = 0; k < tabCount; k++) {
          const target = wrap(phase + k * spacing);
          const hit = snap(target);
          if (hit && hit.dist <= reach + PRECISION) {
            result.centres.push(hit.pos);
            result.onStraight++;
            result.shift += hit.dist;
            result.straightLength += hit.length;
          } else {
            result.centres.push(target);
          }
        }
        return result;
      };
      // Most tabs on straights, then the least sliding, then longer straights.
      const better = (a, b) => {
        if (a.onStraight !== b.onStraight) return a.onStraight > b.onStraight;
        if (Math.abs(a.shift - b.shift) > PRECISION) return a.shift < b.shift;
        return a.straightLength > b.straightLength;
      };
      let best = layout(0);
      const longest = [...windows].sort((a, b) => b.length - a.length).slice(0, TAB_PHASE_CANDIDATES);
      for (const w of longest) {
        const candidate = layout(wrap((w.from + w.to) / 2));
        if (better(candidate, best)) best = candidate;
      }
      return best.centres
        .flatMap(c => this.handleBoundary({ start: c - half, end: c + half }, totalLength))
        .sort((a, b) => a.start - b.start);
    }

    /** Create new MotionCommand segments, splitting existing ones where a tab starts or ends. */
    splitGeometryByRanges(geometrySource, tabRanges, feedRate, transforms) {
      const points = geometrySource.points;
      const arcMap = new Map();
      if (geometrySource.arcSegments) {
        for (const arc of geometrySource.arcSegments) {
          arcMap.set(arc.startIndex, arc);
        }
      }
      const motionCommands = [];
      const numPoints = points.length;
      const isPhysicallyClosed = ToolpathPlan.isClosedPoints(points);
      const segmentsToProcess = isPhysicallyClosed ? numPoints - 1 : numPoints;
      let currentPos = { ...points[0] };
      let currentDistance = 0;
      // Assume tabRanges are sorted by distance.
      for (let i = 0; i < segmentsToProcess; i++) {
        const nextI = (i + 1) % numPoints;
        const arc = arcMap.get(i);
        const segmentEndPos = points[nextI];
        const segmentStartDistance = currentDistance;
        let segmentLength = 0;
        // Calculate Segment Length and Arc Center
        let segData = null;
        if (arc) {
          segData = this.getArcData(points[i], segmentEndPos, arc);
          segmentLength = segData.length;
        } else {
          segmentLength = Math.hypot(segmentEndPos.x - points[i].x, segmentEndPos.y - points[i].y);
        }
        const segmentEndDistance = currentDistance + segmentLength;
        let lastSplitDistance = segmentStartDistance;
        let lastSplitPos = currentPos;
        // Collect all split points on this segment (tab start and tab end points)
        const splitPoints = [];
        // Add all tab starts/ends that fall within this segment
        for (const tab of tabRanges) {
          if (tab.start > segmentStartDistance && tab.start < segmentEndDistance) splitPoints.push({ dist: tab.start, type: 'start' });
          if (tab.end > segmentStartDistance && tab.end < segmentEndDistance) splitPoints.push({ dist: tab.end, type: 'end' });
        }
        // Sort split points to iterate correctly
        splitPoints.sort((a, b) => a.dist - b.dist);
        for (const split of splitPoints) {
          const splitDistance = split.dist;
          // Check if the path is currently in a tab (distance-wise)
          const isInTab = tabRanges.some(t => t.start <= lastSplitDistance + PRECISION && t.end >= splitDistance - PRECISION);
          // Calculate Split Position
          const distAlongSegment = splitDistance - segmentStartDistance;
          const splitPos = this.getPointAlongSegment(points[i], segmentEndPos, arc, segData, distAlongSegment);
          // Add the segment piece (from last split to current split)
          if (splitDistance > lastSplitDistance + PRECISION) {
            const newCmd = this.createSegmentCommand(lastSplitPos, splitPos, arc, segData, feedRate, isInTab, transforms);
            motionCommands.push(newCmd);
          }
          lastSplitDistance = splitDistance;
          lastSplitPos = splitPos;
        }
        // Define the remaining length before checking it
        const remainingLength = segmentEndDistance - lastSplitDistance;
        // Add the remaining segment (from the last split point to the end of the segment)
        if (remainingLength > PRECISION) {
          const isInTab = tabRanges.some(t => t.start <= lastSplitDistance + PRECISION && t.end >= segmentEndDistance - PRECISION);
          const finalCmd = this.createSegmentCommand(lastSplitPos, segmentEndPos, arc, segData, feedRate, isInTab, transforms);
          motionCommands.push(finalCmd);
        }
        currentPos = segmentEndPos;
        currentDistance = segmentEndDistance;
      }
      return motionCommands;
    }

    // Geometric Utility Methods

    getArcData(startPoint, endPoint, arc) {
      const center = { x: arc.center.x, y: arc.center.y };
      const radius = Math.hypot(startPoint.x - center.x, startPoint.y - center.y);
      const startAngle = Math.atan2(startPoint.y - center.y, startPoint.x - center.x);
      const endAngle = Math.atan2(endPoint.y - center.y, endPoint.x - center.x);
      const sweep = GeometryTessellation.sweepOf({
        sweepAngle: arc.sweepAngle,
        startAngle,
        endAngle,
        clockwise: arc.clockwise
      });
      return {
        center,
        radius,
        startAngle,
        endAngle,
        sweep,
        length: Math.abs(sweep * radius),
        clockwise: arc.clockwise
      };
    }

    getPointAlongSegment(startPoint, endPoint, arc, segData, distanceAlong) {
      if (distanceAlong < PRECISION) return startPoint;
      if (!arc) {
        // Linear Interpolation
        const dx = endPoint.x - startPoint.x;
        const dy = endPoint.y - startPoint.y;
        const len = Math.hypot(dx, dy);
        if (len < PRECISION) return startPoint;
        const ratio = Math.min(1.0, distanceAlong / len);
        return { x: startPoint.x + dx * ratio, y: startPoint.y + dy * ratio };
      } 
      else {
        // Angular Interpolation (Preserves Radius)
        if (!segData || segData.length < PRECISION) return startPoint;
        const ratio = Math.min(1.0, distanceAlong / segData.length);
        const targetAngle = segData.startAngle + (segData.sweep * ratio);
        return { 
          x: segData.center.x + segData.radius * Math.cos(targetAngle), 
          y: segData.center.y + segData.radius * Math.sin(targetAngle)
        };
      }
    }

    createSegmentCommand(startPos, endPos, arc, segData, feedRate, isTab, transforms) {
      let finalStart = startPos;
      let finalEnd = endPos;
      let finalCenter = arc ? segData.center : null;
      let isClockwise = arc ? segData.clockwise : false;
      // Apply transformations via the translator (mirrors, rotation)
      if (transforms && this.translator) {
        finalStart = this.translator.applyTransforms(startPos, transforms);
        finalEnd = this.translator.applyTransforms(endPos, transforms);
        if (arc) {
          finalCenter = this.translator.applyTransforms(segData.center, transforms);
          // Handle winding flips caused by mirroring
          if (transforms.windingFlipped) isClockwise = !isClockwise;
        }
      }
      // Calculate I/J using the transformed coordinates
      const i_val = arc ? finalCenter.x - finalStart.x : null;
      const j_val = arc ? finalCenter.y - finalStart.y : null;
      const type = arc ? (isClockwise ? 'ARC_CW' : 'ARC_CCW') : 'LINEAR';
      const cmd = new MotionCommand(type, 
        { x: finalEnd.x, y: finalEnd.y },
        { i: i_val, j: j_val, feed: feedRate }
      );
      cmd.metadata = cmd.metadata || {}; 
      cmd.metadata.isTab = isTab; 
      return cmd;
    }

    /** Clamps tab boundaries to (0, totalLength) and splits tabs that wrap around the seam.*/
    handleBoundary(tab, totalLength) {
      const newTabs = [];
      if (tab.start < 0) {
        newTabs.push({ start: tab.start + totalLength, end: totalLength });
        newTabs.push({ start: 0, end: tab.end });
      } else if (tab.end > totalLength) {
        newTabs.push({ start: tab.start, end: totalLength });
        newTabs.push({ start: 0, end: tab.end - totalLength });
      } else {
        newTabs.push(tab);
      }
      return newTabs.filter(t => (t.end - t.start) > PRECISION);
    }

    mapSegmentsToDistance(geometry) {
      const segments = [];
      const points = geometry.points;
      const arcMap = new Map();
      if (geometry.arcSegments) {
        for (const arc of geometry.arcSegments) {
          arcMap.set(arc.startIndex, arc);
        }
      }
      const numPoints = points.length;
      const isPhysicallyClosed = ToolpathPlan.isClosedPoints(points);
      const segmentsToProcess = isPhysicallyClosed ? numPoints - 1 : numPoints;
      let currentDistance = 0;
      for (let i = 0; i < segmentsToProcess; i++) {
        const nextI = (i + 1) % numPoints;
        const arc = arcMap.get(i);
        const startPoint = points[i];
        const endPoint = points[nextI];
        let segmentLength = 0;
        let type = 'linear';
        if (arc) {
          type = 'arc';
          const segData = this.getArcData(startPoint, endPoint, arc);
          segmentLength = segData.length;
        } else {
          segmentLength = Math.hypot(endPoint.x - startPoint.x, endPoint.y - startPoint.y);
        }
        segments.push({
          type: type,
          index: i,
          length: segmentLength,
          startDistance: currentDistance,
          endDistance: currentDistance + segmentLength
        });
        currentDistance += segmentLength;
      }
      return segments;
    }
  }

  ROOT.ToolpathTabPlanner = ToolpathTabPlanner;
})();