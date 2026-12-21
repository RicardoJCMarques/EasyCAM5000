/*!
 * @file        core/pipeline-context.js
 * @description Tool descriptors, compiled parameters, depth ladders, and frozen pipeline contexts
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Everything between "an operation plus its parameterStore values" and
 * "a frozen context the toolpath pipeline can run": workspace transforms,
 * parameter compilation, depth ladders, tool descriptors and tool-number
 * validation.
 *
 * Pipeline stage, so it takes core - the same shape as
 * new GeometryTranslator(this) / new MachineProcessor(this).
 *
 * Core surface consumed (the whole contract - nothing else is read):
 *  core.settings  machine / gcode / laser / processorSettings
 *  core.scene  transform, getWorkspaceMatrix(), windingFlipped()
 *  core.toolLibrary  getTool()
 *  core.gcodeGenerator  getProcessorInfo(), getProcessor()
 *  core.operations  list, for the "all export-ready" default
 *  core.store.getOperation(id)
 *  core.isExportReady(op)
 *  core.isLaserOperation(op)
 *  core.handlers / core.getHandler(type)  toolpath policy only
 */

(function() {
  'use strict';

  const ROOT = globalThis;
  const C = ROOT.CAMConfig.constants;
  const D = ROOT.CAMConfig.defaults;
  const EPSILON = C.precision.epsilon;

  class PipelineContextBuilder {
    constructor(core) {
      this.core = core;
    }

    // ────────────────────────────────────────────────────────────────────
    // Tooling
    // ────────────────────────────────────────────────────────────────────

    /**
     * The tool an operation cuts with: the library tool, with the operation's own values in
     * place of the geometry they override - the inverse of ParameterStore.toolValues, over the
     * parameters the operation's type declares. A tip shape that names another type changes
     * the type.
     * @param {Object} record - the library tool
     * @param {string} opType
     * @param {Object} params - the operation's values
     * @returns {{type: string, geometry: Object}}
     */
    toolSnapshot(record, opType, params) {
      const T = ToolProfile.TYPES;
      const definitions = this.core.appProfile?.parameters ?? {};
      const value = name => {
        const def = definitions[name];
        const declared = def != null && (def.operationTypes == null || [].concat(def.operationTypes).includes(opType));
        return declared && params[name] != null ? params[name] : undefined;
      };
      let type = record.type;
      let geometry = { ...record.geometry };
      const shape = value('reliefToolShape') ?? value('rotaryToolShape');
      if (shape && shape !== T[type].fieldShape) {
        type = Object.keys(T).find(key => T[key].fieldShape === shape) ?? type;
        const fields = new Set([...T[type].required, ...T[type].optional]);
        geometry = Object.fromEntries(Object.entries(geometry).filter(([field]) => fields.has(field)));
      }
      const spec = T[type];
      const diameter = value('toolDiameter');
      if (diameter > 0) {
        // Where the operation sizes by it, a tapered bit's field holds the width it engraves
        const effective = spec.tapered && this.core.registry?.toolSizingFor(opType) === 'effective';
        geometry[effective ? 'effectiveDiameter' : 'diameter'] = diameter;
      }
      const tipRadius = value('vbitTipRadius');
      if (tipRadius >= 0 && spec.required.includes('tipDiameter')) geometry.tipDiameter = 2 * tipRadius;
      const angle = value('vbitAngle');
      if (angle > 0 && spec.angle === 'angle') geometry.angle = angle;
      else if (angle > 0 && spec.angle === 'halfAngle') geometry.halfAngle = angle / 2;
      const corner = value('reliefCornerRadius') ?? value('rotaryCornerRadius');
      if (corner >= 0 && type === 'bull') geometry.cornerRadius = corner;
      return { type, geometry };
    }

    /**
     * Resolves the tool descriptor for one operation. The T number is the
     * operator's: a router operation always arrives with one (default 1,
     * and runGeneration refuses an empty field). null is a route fact, not
     * a gap: laser and knife never render the field or emit a T word. Gaps
     * are reported, not blocked: DrillHandler flags unassigned rows and
     * describeToolSharing one number on two diameters.
     * @param {Object} operation
     * @param {Object} params merged parameterStore values
     */
    resolveToolDescriptor(operation, params) {
      const record = this.core.toolLibrary.getTool(params.tool) || null;
      const pick = value => {
        const n = Number(value);
        return Number.isInteger(n) && n > 0 ? n : null;
      };
      const descriptor = {
        number: pick(params.toolNumber),
        id: params.tool || null,
        // The library's name for the tool: its own `name`, or a descriptor
        // that words the generated one wherever it is shown.
        name: record ? ToolLibrary.label(record) : null,
        type: record?.type || null,
        diameter: params.toolDiameter,
        spindleSpeed: params.spindleSpeed,
        spindleDwell: params.spindleDwell,
        operationId: operation.id,
        operationLabel: {
          key: 'messages.export.operationLabel',
          values: {
            type: { key: `ops.${operation.type}.short` },
            name: operation.file?.name || operation.id
          }
        },
        cutsWithOwnTool: true
      };
      // The tool as the operation cuts with it: the job notes record it, fromPlans reads it
      if (record) Object.assign(descriptor, this.toolSnapshot(record, operation.type, params));
      // Multi-tool drilling: generation is refused until every active row
      // has its own cutter and T number, so the operation's tool cuts
      // nothing. drillMap is keyed by DrillHandler.rowKey, like the table.
      // Single-tool drilling has none: one number cuts everything, and a map
      // repeating it would report the tool sharing with itself.
      if (operation.type === 'drill' && DrillHandler.isMultiTool(params)) {
        descriptor.cutsWithOwnTool = false;
        const active = Object.values(operation.drillTable?.rows || {}).filter(row => row.strategy !== 'skip');
        if (active.length > 0) {
            descriptor.drillMap = {};
          for (const row of active) {
            const effectiveDiam = row.toolDiameter > 0 ? row.toolDiameter : row.diameter;
            descriptor.drillMap[row.key] = {
              number: pick(row.toolNumber),
              diameter: effectiveDiam,
              strategy: row.strategy
            };
          }
        }
      }
      return descriptor;
    }

    /**
     * Reports T numbers carried by tools of different sizes. Identity is the
     * effective diameter, not the library id: drill_1.0mm and em_1.0mm_flat
     * are often the same cutter in the same collet. The same number on the
     * same diameter is silent; on another diameter it is a note, not a
     * refusal.
     * @param {Array} descriptors from resolveToolDescriptor
     * @returns {Array<{number:number, entries:Array<{label:Object, diameter:number}>}>}
     */
    describeToolSharing(descriptors) {
      // 0.01mm separates 3.175 from 3.0 without splitting 3.175 from a
      // rounded 3.18. precision.coordinate (0.001) is too tight for a
      // hand-entered diameter.
      const DIAMETER_TOLERANCE = 0.01;
      const byNumber = new Map();
      const record = (label, number, diameter) => {
        if (number == null || !(diameter > 0)) return;
        let entries = byNumber.get(number);
        if (!entries) {
          entries = [];
          byNumber.set(number, entries);
        }
        if (!entries.some(e => Math.abs(e.diameter - diameter) < DIAMETER_TOLERANCE)) {
          entries.push({ label, diameter });
        }
      };
      for (const d of descriptors) {
        if (d.cutsWithOwnTool) record(d.operationLabel, d.number, d.diameter);
        for (const [key, entry] of Object.entries(d.drillMap || {})) {
          record({ key: 'messages.export.featureLabel', values: { operation: d.operationLabel, feature: DrillHandler.rowLabel(key) } }, entry.number, entry.diameter);
        }
      }
      const shared = [];
      for (const [number, entries] of byNumber) {
        if (entries.length > 1) shared.push({ number, entries });
      }
      return shared.sort((a, b) => a.number - b.number);
    }

    /**
     * Resolves tool descriptors for a set of operations without building
     * contexts or running a pipeline.
     */
    stageToolDescriptors(operationIds, parameterStore) {
      const core = this.core;
      const ids = operationIds || core.operations.filter(op => core.store.isExportReady(op)).map(op => op.id);
      const staged = [];

      for (const opId of ids) {
        try {
          const operation = core.store.getOperation(opId);
          if (!operation) continue;
          const params = parameterStore.getAllParameters(opId);
          staged.push({
            opId: opId,
            operation: operation,
            tool: this.resolveToolDescriptor(operation, params)
          });
        } catch (err) {
          console.warn(`[PipelineContext] tool staging skipped ${opId}: ${err.message}`);
        }
      }
      return staged;
    }

    /**
     * Everything the export modal needs to know about tooling.
     * `fileGroups` lists the operation ids written into each output file;
     * without it every operation is its own file. A file that holds more
     * than one T number is the one case that needs the changer.
     */
    describeExportTooling(operationIds, parameterStore, fileGroups = null) {
      const staged = this.stageToolDescriptors(operationIds, parameterStore);
      const numbersOf = new Map();
      for (const { opId, tool } of staged) {
        const numbers = new Set();
        if (tool.cutsWithOwnTool !== false && tool.number > 0) numbers.add(tool.number);
        for (const entry of Object.values(tool.drillMap || {})) {
          if (entry.number > 0) numbers.add(entry.number);
        }
        numbersOf.set(opId, numbers);
      }
      const groups = fileGroups || staged.map((s) => [s.opId]);
      const hasMultiToolFile = groups.some((ids) => {
        const inFile = new Set();
        for (const id of ids) {
          for (const n of numbersOf.get(id) || []) inFile.add(n);
        }
        return inFile.size > 1;
      });
      return { shared: this.describeToolSharing(staged.map((s) => s.tool)), hasMultiToolFile, staged };
    }

    /**
     * Whether this job can use tool changes, and what to tell the operator if
     * not.
     * Returns a decision, not markup: the caller writes the DOM.
     * @param {Object} intent {operationIds}
     * @param {ParameterStore} parameterStore
     * @param {Object} [tooling] describeExportTooling's answer for the planned files
     * @returns {{supported:boolean, hint:?Object, shared:Array}}
     */
    describeToolChangeSupport(intent, parameterStore, tooling = null) {
      const post = this.core.gcodeGenerator.getProcessorInfo(this.core.settings.gcode.postProcessor);
      if (!tooling) {
        const routerIds = (intent.operationIds || []).filter(
          (id) => this.core.machineClassOf(this.core.store.getOperation(id)) === 'router',
        );
        tooling = routerIds.length
          ? this.describeExportTooling(routerIds, parameterStore)
          : { shared: [], hasMultiToolFile: false, staged: [] };
      }
      const supported = post.capabilities.supportsToolChange;
      let hint = null;
      if (tooling.hasMultiToolFile && !supported) {
        hint = {
          key: 'messages.export.noToolChange',
          values: { post: post.label }
        };
      }
      return { supported, hint, shared: tooling.shared };
    }

    /**
     * Drill-milling parameter aliases. JSON can't carry two keys with the
     * same name and different conditionals, so the profiles prefix the
     * drill variants. One precedence rule for every alias pair: the
     * prefixed key wins on a drill operation, the plain key otherwise.
     */
    resolveDrillAlias(operation, params, plainKey, drillKey) {
      return operation.type === 'drill' && params[drillKey] !== undefined ? params[drillKey] : params[plainKey];
    }

    // ────────────────────────────────────────────────────────────────────
    // Parameter compilation and depth
    // ────────────────────────────────────────────────────────────────────

    /**
     * Offset Strategy Builder
     * Translates pipeline-specific UI parameters into a pipeline-agnostic
     * strategy object. Called before any handler runs - handlers never
     * need to check pipeline type.
     * @param {Object} operation - The operation with .type and .bounds
     * @param {Object} params - Flat map from parameterStore.getAllParameters()
     * @returns {Object} Strategy object ready for any handler
     */
    compileOperationParams(operation, params) {
      const core = this.core;
      const isLaser = core.machineClassOf(operation) === 'laser';
      const exportFormat = isLaser ? core.settings.laser.exportFormat : null;
      const isPNG = exportFormat === 'png';
      const resolveDrillAlias = (a, b) => this.resolveDrillAlias(operation, params, a, b);

      // Tool dimension
      const toolDiameter = isLaser ? core.settings.laser.spotSize : params.toolDiameter;

      // Step distance
      let stepDistance = null;
      let stepOver = null;
      if (isLaser) {
        if (isPNG) {
          stepDistance = toolDiameter;
        } else {
          const mode = params.laserSpacingMode;
          switch (mode) {
            case 'lpcm':
              stepDistance = 10 / Math.max(params.laserLinesPerCm, 1);
              break;
            case 'lpi':
              stepDistance = 25.4 / Math.max(params.laserLinesPerInch, 1);
              break;
            case 'stepover':
            default:
              stepDistance = toolDiameter * (params.laserStepOver / 100);
              break;
          }
        }
      } else {
        stepOver = resolveDrillAlias('stepOver', 'drillStepOver');
      }

      // Clear strategy
      let clearStrategy = 'offset';
      if (isLaser) clearStrategy = isPNG ? 'filled' : params.laserClearStrategy;

      // Per-operation-type
      let passes = null;
      let targetWidth = null;
      let cutSide = null;
      let combineOffsets = false;

      switch (operation.type) {
        // Shared operation types
        case 'drill':
          passes = 1;
          cutSide = (isLaser && params.laserCutSide) || 'inside';
          break;

        // EasyTrace5000 operation types
        case 'isolation':
          if (isLaser) {
            targetWidth = params.laserIsolationWidth;
          } else {
            passes = params.passes;
            combineOffsets = params.combineOffsets !== false;
          }
          break;
        case 'clearing':
          combineOffsets = true;
          // No targetWidth - handler loop runs until geometry collapses.
          passes = 500;
          break;
        case 'cutout':
          passes = 1;
          cutSide = isLaser ? params.laserCutSide || 'outside' : params.cutSide || 'outside';
          break;
        case 'stencil':
          // Distance comes from stencilOffset and the cutter radius, not
          // from a pass ladder - see TraceStencilHandler.passDistance.
          passes = 1;
          combineOffsets = false;
          break;

        // EasyShape5000 operation types
        case 'profile':
          passes = 1;
          cutSide = params.cutSide || 'outside';
          break;
        case 'pocket':
          combineOffsets = true;
          passes = 500;
          break;
        case 'engrave':
          passes = 1;
          cutSide = 'on';
          break;
        case 'vcarve':
        case 'relief':
        case 'rotary':
          // Depth comes from the generated 3D geometry, not pass distances. No cutSide, no stepOver, single logical pass.
          passes = 1;
          combineOffsets = false;
          break;
      }

      return {
        toolDiameter: toolDiameter,
        stepDistance: stepDistance,
        stepOver: stepOver,
        targetWidth: targetWidth,
        passes: passes,
        cutSide: cutSide,
        clearStrategy: clearStrategy,
        combineOffsets: combineOffsets,
        isLaser: isLaser,
        hatchAngle: params.laserHatchAngle,
        hatchPasses: params.laserHatchPasses,
        isolationWidth: isLaser ? params.laserIsolationWidth : null
      };
    }

    /**
     * Z of the material surface in machine coordinates.
     * Rotary owns its own Z0 (centreline or blank face), so stock
     * thickness never applies to it.
     */
    resolveSurfaceZ(operation) {
      const stock = this.core.settings.machine.stock || {};
      const isBedZero = stock.zeroReference && stock.zeroReference !== 'material';
      return (isBedZero && operation.type !== 'rotary' && stock.thickness) || 0;
    }

    /**
     * Calculates the final Z-depth levels for a toolpath.
     */
    calculateDepthLevels(cutDepth, depthPerPass, multiDepth, surfaceZ = 0) {
      const totalCutDist = Math.abs(cutDepth);
      const finalDepth = surfaceZ - totalCutDist;
      const step = Math.abs(depthPerPass);

      if (!multiDepth || step <= 0 || totalCutDist <= step) return [finalDepth]; // Single pass

      const levels = [];
      let currentDepth = surfaceZ;

      // Loop while currentDepth is greater than (less negative than) finalDepth
      while (currentDepth - step > finalDepth - EPSILON) {
        currentDepth -= step;
        levels.push(currentDepth);
      }

      // Ensure the final depth is always included if not already last
      if (levels.length === 0 || levels[levels.length - 1] > finalDepth) levels.push(finalDepth);

      return levels;
    }

    /**
     * Depth ladders for the drill rows that override depth-per-pass or
     * multi-depth, or that go deeper for a pointed cutter. Built here because
     * calculateDepthLevels is the only ladder in the app and a second copy in
     * the translator would drift. Returns null when no row needs one, so the
     * common case allocates nothing.
     */
    buildDrillDepthLevels(operation, params, depthPerPass, multiDepth, surfaceZ) {
      if (!DrillHandler.isMultiTool(params)) return null;
      const rows = operation.drillTable?.rows;
      if (!rows) return null;
      const handler = this.core.getHandler('drill');
      let levels = null;
      for (const [key, row] of Object.entries(rows)) {
        const step = row.mill?.depthPerPass;
        const multi = row.mill?.multiDepth;
        const point = this.drillPointDepth(params, handler.resolveDrillRow(row, params, key));
        if (step != null || multi != null || point > 0) {
          if (!levels) levels = {};
          levels[key] = this.calculateDepthLevels(Math.abs(params.cutDepth) + point, step ?? depthPerPass, multi ?? multiDepth, surfaceZ);
        }
      }
      return levels;
    }

    /**
     * How much deeper than its cut depth a drill row's cutter goes: its point, where the cut
     * reaches the stock's bottom; 0 for a blind hole, for a cutter that cuts its full width at
     * the tip, and for a single-tool operation with Tip Compensation off. The library tool
     * decides; a row with none is taken for a drill when it pecks.
     * @param {Object} params - the operation's parameters
     * @param {Object} entry - DrillHandler.resolveDrillRow's answer
     * @returns {number} mm
     */
    drillPointDepth(params, entry) {
      // TODO(drill-point): multi-tool rows always compensate when pointAngle has a value; give the drill table a per-row switch
      const multiTool = DrillHandler.isMultiTool(params);
      if (!multiTool && !params.drillPointComp) return 0;
      const thickness = this.core.settings.machine.stock.thickness;
      if (!(thickness > 0) || Math.abs(params.cutDepth) < thickness - EPSILON) return 0;
      const record = entry.tool.id ? this.core.toolLibrary.getTool(entry.tool.id) : null;
      const geometry = { ...(record?.geometry || {}), diameter: entry.toolDiameter };
      // In single-tool mode, checking Tip Compensation asserts a pointed tool even on a flat/unlisted cutter
      const type = multiTool ? (record?.type ?? entry.tool.type) : 'drill';
      return ToolProfile.pointLength({ type, geometry });
    }

    /**
     * The deepest a drill operation's cutters go past its cut depth: its own
     * cutter's point, or in multi-tool mode the deepest row's.
     * @returns {number} mm
     */
    drillPointReach(operation, params) {
      const handler = this.core.getHandler('drill');
      if (!DrillHandler.isMultiTool(params)) return this.drillPointDepth(params, handler.resolveDrillRow(null, params, null));
      let deepest = 0;
      for (const [key, row] of Object.entries(operation.drillTable?.rows ?? {})) {
        if (row.strategy === 'skip') continue;
        deepest = Math.max(deepest, this.drillPointDepth(params, handler.resolveDrillRow(row, params, key)));
      }
      return deepest;
    }

    // ────────────────────────────────────────────────────────────────────
    // Transforms
    // ────────────────────────────────────────────────────────────────────

    /**
     * Returns the current workspace transform from the scene.
     */
    getTransforms() {
      const t = this.core.scene.transform;

      // Workspace matrix (rotation + mirror, NO origin) - still published
      // separately because GraphicsExporter composes origin itself.
      const wsMatrix = TransformMath.clone(this.core.scene.getWorkspaceMatrix());

      // The machine matrix: T(-origin) x workspace. The only transform
      // the toolpath pipeline applies, once, in GeometryTranslator.
      const machineMatrix = TransformMath.multiply(
        TransformMath.translation(-t.origin.x, -t.origin.y),
        wsMatrix
      );

      return {
        origin: { ...t.origin },
        rotation: t.rotation,
        rotationCenter: { ...t.rotationCenter },
        mirrorX: t.mirrorX,
        mirrorY: t.mirrorY,
        mirrorCenter: { ...t.mirrorCenter },
        // Derived, cloned so frozen contexts can't share the cache:
        matrix: wsMatrix,
        machineMatrix: machineMatrix,
        machineIsIdentity: TransformMath.isIdentity(machineMatrix),
        windingFlipped: this.core.scene.windingFlipped()
      };
    }

    // ────────────────────────────────────────────────────────────────────
    // Context assembly
    // ────────────────────────────────────────────────────────────────────

    /**
     * Pipeline Context Builder
     * Assembles all data for a single operation into a
     * self-contained context object. Delegates offset direction
     * to the registered handler so the core never checks
     * operation type names for geometric decisions.
     */
    buildPipelineContext(operationId, parameterStore, resolvedTool = null) {
      const core = this.core;
      const operation = core.store.getOperation(operationId);
      if (!operation) throw new Error(`Operation ${operationId} not found.`);

      // Get all parameters from manager
      const params = parameterStore.getAllParameters(operationId);
      const resolveDrillAlias = (a, b) => this.resolveDrillAlias(operation, params, a, b);

      // Drill milling aliases - JSON can't have duplicate keys with different
      // conditionals, so both apps' profiles uses prefixed names (drillMultiDepth,
      // drillDepthPerPass, drillEntryType) for operation-specific params that
      // share names. Map them to the standard names the pipeline expects.
      // TODO(param-overrides) - per-type definition overrides in the profiles would retire these aliases; per-type defaults only change a starting value.
      const isDrill = operation.type === 'drill';
      const mappedMultiDepth = resolveDrillAlias('multiDepth', 'drillMultiDepth');
      const mappedDepthPerPass = resolveDrillAlias('depthPerPass', 'drillDepthPerPass');
      const mappedEntryType = resolveDrillAlias('entryType', 'drillEntryType');
      const mappedStepOver = resolveDrillAlias('stepOver', 'drillStepOver');

      // Get global settings
      const machine = core.settings.machine;
      const gcode = core.settings.gcode;
      const processorInfo = core.gcodeGenerator.getProcessorInfo(gcode.postProcessor);

      // Rotary 4th-axis export route: the resolved setting, always one the
      // post declares ('off' when it declares none, and any developed plan
      // is dropped downstream with a pipeline warning). Indexed 3+1 needs a
      // REAL rotary word - there is no arc to substitute, so
      // 'wrapped-linear' cannot encode it - and takes 'a-word' when the
      // post declares it, unless the route is pinned. Pinned (set by the
      // operator or locked by the setup), an axis-replacement route says
      // the rotary is wired to the Y driver, and insertIndexMoves refuses
      // indexed on it.
      const rotaryCaps = processorInfo.capabilities.rotary;
      const isIndexedOp = operation.offsets?.[0]?.metadata?.indexed === true;
      const routePinned = ['user', 'lock'].includes(core.settingSources['gcode.rotaryRoute']);
      const rotaryRoute = !routePinned && isIndexedOp && rotaryCaps.routes.includes('a-word') ? 'a-word' : gcode.rotaryRoute;

      // Compute derived values
      const offsetDistances = (operation.offsets || []).map(o => o.distance);

      // Transform Values
      const transforms = this.getTransforms();
      const surfaceZ = this.resolveSurfaceZ(operation);

      // Laser context (null for CNC pipeline)
      let laserContext = null;
      if (core.machineClassOf(operation) === 'laser') {
        const laserMachine = core.settings.laser;
        const strategy = this.compileOperationParams(operation, params);
        let computedPasses = 0;
        if (strategy.targetWidth > 0 && strategy.stepDistance > 0) {
          const span = strategy.targetWidth - strategy.toolDiameter;
          if (span >= 0) computedPasses = Math.floor(span / strategy.stepDistance) + 1;
        }
        // Spread strategy and layer on machine-level fields that compileOperationParams doesn't cover
        laserContext = {
          ...strategy,
          spotSize: laserMachine.spotSize,
          exportFormat: laserMachine.exportFormat,
          exportDPI: laserMachine.exportDPI,
          computedPasses: computedPasses
        };
      }

      // Assemble final context
      const context = {
        // Metadata
        operationId: operation.id,
        operationType: operation.type,
        fileName: operation.file.name,

        // Global Settings
        machine: {
          surfaceZ: surfaceZ,
          safeZ: machine.heights.safeZ + surfaceZ,
          travelZ: machine.heights.travelZ + surfaceZ,
          feedHeight: machine.heights.feedHeight + surfaceZ,
          rapidFeedRate: machine.speeds.rapidFeed,
          maxFeedRate: machine.speeds.maxFeed
        },

        // Processor-specific settings (Roland, Makera, etc.)
        gcode: { ...gcode, supportsCannedCycles: processorInfo.capabilities.supportsCannedCycles },
        processorSettings: { ...(core.settings.processorSettings || {}) },

        // drillNumbers maps each drill row key to its T number; null on every
        // non-drill operation.
        tool: (() => {
          const t = resolvedTool || this.resolveToolDescriptor(operation, params);
          return {
            number: t.number, // null = unassigned, on purpose
            id: t.id,
            name: t.name,
            type: t.type,
            geometry: t.geometry ?? null,
            diameter: params.toolDiameter,
            spindleSpeed: params.spindleSpeed,
            spindleDwell: params.spindleDwell,
            // row key → T number; unassigned rows stay null
            drillNumbers: t.drillMap
              ? Object.fromEntries(Object.entries(t.drillMap).map(([key, entry]) => [key, entry.number]))
              : null,
            // False when the operation mills nothing of its own, so
            // tool batching can sort it by the bits it actually calls
            // rather than by a number no move in it ever uses.
            cutsWithOwnTool: t.cutsWithOwnTool !== false
          };
        })(),

        cutting: {
          feedRate: params.feedRate,
          plungeRate: params.plungeRate,
          spindleSpeed: params.spindleSpeed,
          spindleDwell: params.spindleDwell
        },

        strategy: {
          cutDepth: params.cutDepth,
          depthPerPass: mappedDepthPerPass,
          multiDepth: mappedMultiDepth,
          passes: params.passes,
          stepOver: mappedStepOver,
          entryType: mappedEntryType,
          drill: {
            millHoles: params.millHoles,
            peckDepth: params.peckDepth,
            dwellTime: params.dwellTime,
            cannedCycle: params.cannedCycle,
            retractHeight: params.retractHeight
          },
          cutout: {
            tabs: params.tabs,
            tabWidth: params.tabWidth,
            tabHeight: params.tabHeight,
            cutSide: params.cutSide
          }
        },

        // Computed Values
        computed: {
          offsetDistances: offsetDistances,
          // Both ladders are derived after the post's prepareContext, below.
          depthLevels: null,
          drillDepthLevels: null,
          toolpathPolicy: core.handlers.has(operation.type) ? core.getHandler(operation.type).getToolpathPolicy() : null
        },

        // Authoritative for everything per-diameter that is NOT baked
        // into geometry - tool number, feeds, peck cycle. The
        // geometry-affecting fields were resolved at generation and are
        // stamped on the primitives themselves. Null in single-tool mode
        // so the translator falls through to the operation's values.
        drillTable: (isDrill && params.drillMultiTool && operation.drillTable) || null,

        // Transform Values
        transforms: transforms,

        // Config the machine processor reads off the context
        config: {
          entry: D.toolpath.generation.entry,
          drilling: D.toolpath.generation.drilling
        },

        // Laser-specific (only populated in laser/hybrid pipeline)
        laser: laserContext,

        // Rotary 4th-axis export routing.
        export: {
          rotaryRoute: rotaryRoute,
          // The route as pinned in Machine Settings, '' while it is only
          // the setup's default. insertIndexMoves needs to tell "the
          // default landed on wrapped-linear" (promotable to a-word) from
          // "this machine IS axis replacement" (not promotable).
          requestedRoute: routePinned ? gcode.rotaryRoute : '',
          // [INDEXED] Full declared list, not just the resolved pick:
          // indexed 3+1 requires 'a-word' specifically. See
          // MachineProcessor.insertIndexMoves.
          routes: rotaryCaps.routes,
          axisWords: rotaryCaps.axisWords,
          inverseTime: rotaryCaps.inverseTime,
          maxInverseTime: rotaryCaps.maxInverseTime,
          // A property of the rotary HARDWARE (belt vs geared/servo with
          // a brake): the setup states a value and the operator may
          // change it, because one controller drives both kinds.
          indexDwell: gcode.indexDwell
        }
      };

      // Posts declare their own machine limits; the core does not know which one
      // is loaded. The ladders follow the hook, so a clamp on the strategy
      // (Roland's 2.5D drill step) reaches every pass.
      core.gcodeGenerator.getProcessor(gcode.postProcessor).prepareContext(context, operation);
      const { depthPerPass, multiDepth } = context.strategy;
      // A pointed drill goes past a through cut by its point, so the hole leaves the far face full
      // size: per row in multi-tool mode, the operation's own cutter otherwise
      const point = isDrill && !DrillHandler.isMultiTool(params)
        ? this.drillPointDepth(params, core.getHandler('drill').resolveDrillRow(null, params, null))
        : 0;
      context.computed.depthLevels = this.calculateDepthLevels(Math.abs(params.cutDepth) + point, depthPerPass, multiDepth, surfaceZ);
      context.computed.drillDepthLevels = this.buildDrillDepthLevels(operation, params, depthPerPass, multiDepth, surfaceZ);
      Object.freeze(context);
      return context;
    }

    debug(message, data = null) {
      DebugLog.log('PipelineContextBuilder', message, data);
    }
  }

  ROOT.PipelineContextBuilder = PipelineContextBuilder;
})();