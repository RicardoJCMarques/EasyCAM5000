/*!
 * @file        geometry/geometry-processor.js
 * @description Processes geometric boolean operations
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
  const debugState = ROOT.CAMConfig.defaults.debug;

  class GeometryProcessor {
    constructor() {
      this.clipper = new ClipperWrapper();
      this.arcReconstructor = new ArcReconstructor();
      this.cachedStates = { preprocessedGeometry: null };
      this.stats = {
        fusionOperations: 0,
        primitivesProcessed: 0,
        primitivesReduced: 0,
        strokesConverted: 0,
        holesDetected: 0,
        curvesRegistered: 0,
        curvesReconstructed: 0,
        unionOperations: 0
      };
      this.initPromise = this.initialize();
    }

    async initialize() {
      try {
        await this.clipper.initialize();
        this.debug('Initialized with arc reconstruction pipeline');
        return true;
      } catch (error) {
        console.error('[GeometryProcessor] Failed to initialize:', error);
        return false;
      }
    }

    async fuseGeometry(primitives, options = {}) {
      await this.ensureInitialized();
      if (!primitives || primitives.length === 0) return [];
      const reconstructArcs = !!options.enableArcReconstruction; // Set only by EasyTrace's fused-geometry display; the clearing zone fuses without it.
      this.debug(`=== FUSION PIPELINE START ===`);
      this.debug(`Input: ${primitives.length} primitives`);
      this.debug(`Arc reconstruction: ${reconstructArcs ? 'Enabled' : 'Disabled'}`);
      // Count registered curves from global registry
      if (reconstructArcs && ROOT.globalCurveRegistry) {
        const registryStats = ROOT.globalCurveRegistry.getStats();
        this.stats.curvesRegistered = registryStats.registrySize;
        this.debug(`Global registry has ${registryStats.registrySize} curves`);
        this.debug(` Circles: ${registryStats.circles}`);
        this.debug(` Arcs: ${registryStats.arcs}`);
        this.debug(` End caps: ${registryStats.endCaps}`);
      }
      const preprocessed = this.preprocessPrimitives(primitives);
      this.cachedStates.preprocessedGeometry = preprocessed;
      if (reconstructArcs && debugState.enabled) this.verifyMetadataPropagation(preprocessed, 'After preprocessing');
      const fused = await this.performFusion(preprocessed);
      if (reconstructArcs && debugState.enabled) this.verifyMetadataPropagation(fused, 'After fusion');
      let finalGeometry = fused;
      if (reconstructArcs) {
        this.debug(`=== RECONSTRUCTION PHASE ===`);
        finalGeometry = this.arcReconstructor.processForReconstruction(fused);
        const stats = this.arcReconstructor.stats;
        this.stats.curvesReconstructed = stats.reconstructed;
        this.debug(`Reconstruction complete:`);
        this.debug(` Primitives: ${fused.length} → ${finalGeometry.length}`);
        this.debug(` Full circles reconstructed: ${stats.fullCircles}`);
        this.debug(` Partial arcs found: ${stats.partialArcs}`);
        this.debug(` Groups with gaps merged: ${stats.wrappedGroups}`);
        if (debugState.enabled) this.verifyReconstructionResults(finalGeometry);
      }
      this.stats.fusionOperations++;
      this.stats.primitivesProcessed += primitives.length;
      this.stats.primitivesReduced = primitives.length - finalGeometry.length;
      this.debug(`=== FUSION PIPELINE COMPLETE ===`);
      this.debug(`Result: ${primitives.length} → ${finalGeometry.length} primitives`);
      return finalGeometry;
    }

    async unionGeometry(primitives) {
      await this.ensureInitialized();
      if (primitives.length === 0) return []; // Empty objects skip a CLIPPER's round-trip.
      this.debug(`=== UNION OPERATION START ===`);
      this.debug(`Input: ${primitives.length} primitives`);
      // Ensure all primitives have dark polarity for union
      // NOTE: this mutates the caller's primitives. Every current caller
      // passes derived geometry (offset results, stroke polygons), so
      // nothing source-level is touched - keep it that way, or clone here.
      for (const p of primitives) {
        if (!p.properties) p.properties = {};
        p.properties.polarity = 'dark';
      }
      try {
        const result = await this.clipper.union(primitives);
        let holesFound = 0;
        result.forEach(p => {
          // Count all contours that are marked as holes
          if (p.contours && p.contours.length > 0) holesFound += p.contours.filter(c => c.isHole).length;
        });
        if (holesFound > 0) this.debug(`Union preserved ${holesFound} holes`);
        this.stats.unionOperations++;
        this.debug(`=== UNION OPERATION COMPLETE ===`);
        this.debug(`Result: ${primitives.length} → ${result.length} primitives`);
        return result;
      } catch (error) {
        console.error('Union operation failed:', error);
        throw error;
      }
    }

    /**
     * Native Clipper2 offsetting. No arc reconstruction, by design.
     * For 3D tool compensation only; the 2D pipeline uses GeometryOffsetter.
     */
    async offsetGeometry(primitives, delta, options = {}) {
      await this.ensureInitialized();
      if (!primitives || primitives.length === 0) return [];
      this.debug(`=== OFFSET OPERATION START ===`);
      this.debug(`Input: ${primitives.length} primitives, delta ${delta}`);
      const result = await this.clipper.offsetPaths(primitives, delta, options);
      this.debug(`=== OFFSET OPERATION COMPLETE ===`);
      this.debug(`Result: ${result.length} primitives`);
      return result;
    }

    async difference(subjectPrimitives, clipPrimitives) {
      await this.ensureInitialized();
      if (!subjectPrimitives || subjectPrimitives.length === 0) return [];
      if (!clipPrimitives || clipPrimitives.length === 0) return subjectPrimitives;
      this.debug(`=== DIFFERENCE OPERATION START ===`);
      this.debug(`Input: ${subjectPrimitives.length} subjects, ${clipPrimitives.length} clips`);
      try {
        const result = await this.clipper.difference(subjectPrimitives, clipPrimitives);
        this.debug(`=== DIFFERENCE OPERATION COMPLETE ===`);
        this.debug(`Result: ${result.length} primitives`);
        return result;
      } catch (error) {
        console.error('Difference operation failed:', error);
        throw error;
      }
    }

    verifyMetadataPropagation(primitives, stage) {
      let pointsWithCurveIds = 0;
      let primitivesWithCurveIds = 0;
      let uniqueCurveIds = new Set();
      primitives.forEach(prim => {
        let hasPointCurveIds = false;
        if (prim.curveIds && prim.curveIds.length > 0) {
          primitivesWithCurveIds++;
          prim.curveIds.forEach(id => uniqueCurveIds.add(id));
        }
        // Iterate over contours to check points
        if (prim.contours && prim.contours.length > 0) {
          prim.contours.forEach(contour => {
            if (contour.points) {
              const taggedPoints = contour.points.filter(p => p.curveId !== undefined && p.curveId > 0);
              if (taggedPoints.length > 0) {
                pointsWithCurveIds += taggedPoints.length;
                hasPointCurveIds = true;
                taggedPoints.forEach(p => uniqueCurveIds.add(p.curveId));
              }
            }
          });
        } 
        if (hasPointCurveIds && !prim.curveIds) primitivesWithCurveIds++; // Count implicit tagging
      });
      this.debug(`${stage}:`);
      this.debug(` ${primitivesWithCurveIds}/${primitives.length} primitives with curve data`);
      this.debug(` ${pointsWithCurveIds} points tagged`);
      this.debug(` ${uniqueCurveIds.size} unique curve IDs`);
    }

    verifyReconstructionResults(primitives) {
      let reconstructedCircles = 0;
      let reconstructedPaths = 0;
      let totalArcSegments = 0;
      primitives.forEach(prim => {
        if (prim.type === 'circle' && prim.properties?.reconstructed) {
          reconstructedCircles++;
          this.debug(`  Reconstructed circle: r=${prim.radius.toFixed(3)}`);
        } else if (prim.type === 'path' && prim.properties?.hasDetectedArcs) {
          reconstructedPaths++;
          prim.contours.forEach(c => {
            if (c.arcSegments && c.arcSegments.length > 0) totalArcSegments += c.arcSegments.length;
          });
        }
      });
      this.debug(`Reconstruction verification:`);
      this.debug(` Circles reconstructed: ${reconstructedCircles}`);
      this.debug(` Paths with arc segments: ${reconstructedPaths}`);
      this.debug(` Total arc segments: ${totalArcSegments}`);
    }

    preprocessPrimitives(primitives) {
      const preprocessed = [];
      let strokeCount = 0;
      for (const primitive of primitives) {
        if (!this.validatePrimitive(primitive)) continue;
        const curveIds = primitive.curveIds || [];
        // Track strokes for statistics
        if ((primitive.properties?.stroke && !primitive.properties?.fill) || 
          primitive.properties?.isTrace) {
          strokeCount++;
        }
        // primitiveToPath handles everything: strokes, analytics, paths
        const processed = this.standardizePrimitive(primitive, curveIds);
        if (processed) {
          // Handle arrays returned by traceToPolygon
          if (Array.isArray(processed)) {
            processed.forEach(p => {
              // Merge inherited curveIds with newly generated ones
              if (curveIds.length > 0) p.curveIds = p.curveIds ? Array.from(new Set([...p.curveIds, ...curveIds])) : curveIds;
              preprocessed.push(p);
            });
          } else {
            if (curveIds.length > 0) processed.curveIds = curveIds;
            preprocessed.push(processed);
          }
        }
      }
      this.stats.strokesConverted = strokeCount;
      this.debug(`Preprocessing: ${primitives.length} → ${preprocessed.length} (${strokeCount} strokes)`);
      return preprocessed;
    }

    /**
     * One primitive in the closed-path form performFusion reads: strokes
     * become filled polygons, analytic shapes become paths, and every arc
     * is tessellated, since arcs are chords and performFusion and Clipper
     * read raw points.
     */
    standardizePrimitive(primitive, curveIds) {
      const props = primitive.properties;
      const isStroke = props.stroke && !props.fill || props.isTrace;
      // Strokes need conversion to filled polygons regardless of primitive type
      let result = isStroke && props.strokeWidth > 0 ? GeometryUtils.primitiveToPath(primitive) : null;
      // If it's already a path, validate it has contours
      if (!result && primitive.type === 'path') {
        if (!primitive.contours || primitive.contours.length === 0) {
          console.error(`[GeometryProcessor] Path primitive ${primitive.id} has no contours!`);
          return null;
        }
        result = primitive;
      } else if (!result) {
        // For analytic primitives, convert to path
        result = GeometryUtils.primitiveToPath(primitive);
        if (!result?.contours?.length) {
          console.error(`[GeometryProcessor] Tessellation failed for ${primitive.type} (ID: ${primitive.id})`);
          return null;
        }
        if (curveIds?.length > 0) result.curveIds = curveIds;
      }
      return Array.isArray(result) ? result.map(p => this.expandArcs(p)) : this.expandArcs(result);
    }

    /**
     * The same path with every arcSegment tessellated into points;
     * returned as is when it has none.
     */
    expandArcs(prim) {
      if (!prim.contours?.some(c => c.arcSegments?.length > 0)) return prim;
      const dense = new PathPrimitive(
        prim.contours.map(c => c.arcSegments?.length > 0 ? GeometryTessellation.contourArcsToPath(c) : c),
        prim.properties
      );
      if (prim.curveIds) dense.curveIds = prim.curveIds;
      return dense;
    }

    async performFusion(primitives) {
      const darkPrimitives = [];
      const clearPrimitives = [];
      primitives.forEach(primitive => {
        if (!primitive) {
          console.warn('[GeometryProcessor] Skipping null primitive');
          return;
        }
        // For paths, check contours; for others, trust getBounds()
        if (primitive.type === 'path') {
          if (!primitive.contours || primitive.contours.length === 0) {
            console.warn('[GeometryProcessor] Skipping path with no contours:', primitive.id);
            return;
          }
          const hasValidGeometry = primitive.contours.some(c => c.points && c.points.length >= 3);
          if (!hasValidGeometry) {
            console.warn('[GeometryProcessor] Skipping path with invalid contour geometry:', primitive.id);
            return;
          }
        }
        if (!primitive.properties) primitive.properties = {};
        const finalPolarity = primitive.properties?.polarity || 'dark';
        if (finalPolarity === 'clear') clearPrimitives.push(primitive);
        else darkPrimitives.push(primitive);
      });
      this.debug(`Received ${primitives.length} total primitives. Separated into: ${darkPrimitives.length} dark (subjects) and ${clearPrimitives.length} clear (clips).`);
      this.debug(`_performFusion Input (Post-Standardization): ${darkPrimitives.length} dark, ${clearPrimitives.length} clear`);
      // Perform Boolean Operation
      const rawResult = await this.clipper.difference(darkPrimitives, clearPrimitives);
      this.debug('Raw Clipper Result Count:', rawResult.length);
      const directHolesCount = rawResult.filter(p => p && p.contours && p.contours.filter(c => c.isHole).length > 0).length;
      this.debug('Primitives with structured hole contours in raw result:', directHolesCount);
      rawResult.forEach(primitive => {
        // Mark as fused. The wrapper already applied properties.
        if (primitive.properties) primitive.properties.isFused = true;
        else primitive.properties = { isFused: true };
      });
      // The raw result IS the final result.
      const finalPrimitives = rawResult;
      const totalFinalHoles = finalPrimitives.reduce((sum, p) => sum + (p.contours ? p.contours.filter(c => c.isHole).length : 0), 0);
      this.debug(`[GeometryProcessor] Mapped ${finalPrimitives.length} final primitives. Total structured hole contours: ${totalFinalHoles}`);
      return finalPrimitives;
    }

    validatePrimitive(primitive) {
      if (!primitive) return false;
      if (!primitive.properties) primitive.properties = {};
      const polarity = primitive.properties.polarity;
      if (polarity !== 'dark' && polarity !== 'clear') primitive.properties.polarity = 'dark';
      return true;
    }

    clearCachedStates() {
      this.cachedStates = { preprocessedGeometry: null };
    }

    /** Every operation awaits this; a failed WASM load surfaces here as one clear error. */
    async ensureInitialized() {
      if (!this.clipper.initialized) await this.initPromise;
      if (!this.clipper.initialized) throw new Error('GeometryProcessor not initialized');
    }

    getStats() {
      return {
        ...this.stats,
        clipper: this.clipper.describe(),
        arcReconstruction: { ...this.arcReconstructor.stats }
      };
    }

    debug(message, data = null) {
      DebugLog.log('GeometryProcessor', message, data);
    }
  }

  ROOT.GeometryProcessor = GeometryProcessor;
})();