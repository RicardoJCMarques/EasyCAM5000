/*!
 * @file        core/cam-core.js
 * @description Core engine - state, parsing, shared infrastructure, pipeline execution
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

  const D = ROOT.CAMConfig.defaults;
  const MP = ROOT.CAMConfig.machineParameters;
  const { mergeDeep, readPath, writePath } = ROOT.SettingsStore;

  class CamCore extends SettingsStore {
    constructor(options = {}) {
      super(options);
      this.store = new OperationStore({
        settingsRevision: () => this.settingsRevision,
        machineClassOf: operation => this.machineClassOf(operation),
        machineClassForType: type => this.machineClassForType(type),
      });
      // Operation + parameterStore values -> frozen pipeline context.
      // Pipeline stage, so it takes core - same shape as
      // new GeometryTranslator(this) / new MachineProcessor(this).
      this.pipelineContext = new PipelineContextBuilder(this);
      // Tool library reference
      this.toolLibrary = null;
      // Initialization control
      this.isInitializing = false;
      this.isInitialized = false;
      // Operation handler registry
      this.handlers = new Map();
      // Pipeline components (engine-owned)
      this.geometryTranslator = new GeometryTranslator(this);
      this.toolpathOptimizer = new ToolpathOptimizer();
      this.machineProcessor = new MachineProcessor(this);
      this.gcodeGenerator = null;
      this.graphicsExporter = null;
      // Operation registry and app profile - installed by CamController.loadProfile
      this.registry = null;
      this.appProfile = null;
      // Universal workspace state
      // Scene owns the geometry tree, selection, the global workspace
      // transform (origin/rotation/mirror), spatial queries (pick,
      // marquee, viewport), AND coordinate-space conversions.
      this.scene = new Scene();
      this.machineClass = 'router';
      this.classByType = null;
      // Monotonic counter for every GLOBAL input a generated artifact
      // depends on but no per-operation flag watched: machine heights,
      // stock thickness and zero reference, the workspace transform,
      // the post-processor and the tool library. Artifacts stamp it;
      // isArtifactStale compares.
      this.settingsRevision = 0;
      this.scene.addTransformListener((change) => {
        if (change.action === 'setBoardBounds' || change.action === 'boardBoundsCleared') return;
        this.bumpSettingsRevision({ source: 'scene', action: change.action });
        for (const op of this.operations) {
          this.store.refreshStaleFlags(op.id, { key: 'messages.operations.transformChanged' });
        }
      });
      // Initialise scene with an empty 100x100 board so the renderer
      // has something to fit on before any geometry loads.
      this.scene.initializeEmptyBoardBounds();
      // Geometry processors
      this.geometryProcessor = null;
      this.ingest = new OperationIngest(this);
      this.geometryOffsetter = null;
      this.initializationPromise = null;
      // Computed export programs, keyed by exportIntentKey. Reuse is a
      // decision, not a view concern - a headless caller of
      // computeExportPrograms gets the same reuse the modal does.
      this.exportPrograms = { key: null, results: null };
    }

    // Read-only view of settings.machine.stock. Writes go through
    // setSetting, which bumps the settings revision.
    get stock() {
      return this.settings?.machine?.stock || null;
    }

    /** Install the operation registry. */
    setRegistry(registry) {
      this.registry = registry;
      this.store.setRegistry(registry);
    }

    registerHandler(type, handler) {
      this.handlers.set(type, handler);
      this.debug(`Registered handler for '${type}': ${handler.constructor.name}`);
    }

    getHandler(type) {
      const handler = this.handlers.get(type);
      if (!handler) throw new Error(`No handler registered for operation type: ${type}`);
      return handler;
    }

    async initializeProcessors() {
      if (this.isInitializing || this.isInitialized) return this.initializationPromise || true;
      this.isInitializing = true;
      this.debug('Initializing processors with Clipper2...');
      this.geometryProcessor = new GeometryProcessor();
      this.geometryOffsetter = new GeometryOffsetter(this.geometryProcessor);
      // Wait for Clipper2 WASM
      this.initializationPromise = this.geometryProcessor.initPromise;
      try {
        // initialize() reports a failed WASM load by resolving false.
        this.isInitialized = (await this.initializationPromise) === true;
        if (this.isInitialized) this.debug('Clipper2 initialized');
        return this.isInitialized;
      } catch (error) {
        console.error('Clipper2 initialization failed:', error);
        return false;
      } finally {
        this.isInitializing = false;
      }
    }

    /**
     * Sets the session machine class. `classByType` carries per-type
     * overrides; nothing here is authoritative for an operation that
     * already carries its own `machineClass` stamp.
     */
    setMachineClass(machineClass, classByType = null) {
      this.machineClass = machineClass || 'router';
      this.classByType = classByType || null;
      this.debug(`Machine class set: ${this.machineClass}`, classByType);
    }

    /** Class an operation runs on. */
    machineClassOf(operation) {
      if (operation?.machineClass) return operation.machineClass;
      return this.machineClassForType(operation?.type);
    }

    /**
     * Same rule with no operation to consult. Callers holding only a type are
     * building a synthetic `{ type }` so the stamp lookup above would miss on
     * it, which reads as an operation that exists.
     */
    machineClassForType(type) {
      const preferred = (type && this.classByType?.[type]) || this.machineClass;
      return this.registry?.resolveMachineClass(type, preferred) || preferred;
    }

    // Settings

    /**
     * Rebuilds the effective view - the one every reader uses - from
     * CAMConfig.defaults, the stored values and each setting's resolution:
     * the machine schema against the active post's setup, each post's own
     * parameters against its own setup, and each laser profile's against
     * the operator alone.
     */
    resolveSettings() {
      const settings = mergeDeep(JSON.parse(JSON.stringify(D)), structuredClone(this.userSettings));
      const sources = {};
      const put = (path, def, setup) => {
        const { value, source } = this.resolveSetting(path, def, setup);
        writePath(settings, path, structuredClone(value));
        sources[path] = source;
      };
      const schema = this.machineSchema(this.appProfile);
      put('gcode.postProcessor', schema['gcode.postProcessor'], null);
      const post = this.gcodeGenerator.getProcessorInfo(settings.gcode.postProcessor);
      for (const [path, def] of Object.entries(schema)) {
        if (path !== 'gcode.postProcessor') put(path, def, def.classes?.includes('laser') ? null : post);
      }
      for (const desc of this.gcodeGenerator.getAllProcessorDescriptors()) {
        for (const p of desc.parameters) {
          put(`processorSettings.${desc.id}.${p.name}`, p, desc);
        }
      }
      for (const desc of this.graphicsExporter.getAllProfileDescriptors()) {
        for (const p of desc.parameters) {
          put(`laserSettings.${desc.id}.${p.name}`, p, null);
        }
      }
      this.settings = settings;
      this.settingSources = sources;
      // Option gates follow the settings; every form reads this one copy.
      const routePinned = ['user', 'lock'].includes(sources['gcode.rotaryRoute']);
      this.optionGates = this.gcodeGenerator.getOptionGates(settings, routePinned);
    }

    /**
     * The one function that decides a setting, and where its value came
     * from. Order: the setup's lock, the operator's value, the setup's
     * default, the schema's. A setting the setup has no capability for
     * keeps the schema's neutral value. A picker offers only what the
     * setup declares: a value outside its list is passed over, a list of
     * one leaves nothing to choose, and an empty one means the setting
     * does not apply.
     * @param {string} path
     * @param {Object} def - its schema entry or device parameter
     * @param {?Object} setup - the post descriptor whose defaults and locks apply
     * @returns {{value: *, source: 'lock'|'user'|'setup'|'schema'}}
     */
    resolveSetting(path, def, setup) {
      const leaf = path.slice(path.lastIndexOf('.') + 1);
      const schema = { value: def.default, source: 'schema' };
      if (def.capability && setup?.capabilities[def.capability] !== true) return schema;
      if (setup && Object.hasOwn(setup.locks, leaf)) return { value: setup.locks[leaf], source: 'lock' };
      const offered = def.source ? this.offeredValues(def.source, setup) : null;
      if (offered?.length === 0) return schema;
      if (offered?.length === 1) return { value: offered[0], source: 'setup' };
      const user = readPath(this.userSettings, path);
      if (user !== undefined && (!offered || offered.includes(user))) return { value: user, source: 'user' };
      if (setup && Object.hasOwn(setup.defaults, leaf)) return { value: setup.defaults[leaf], source: 'setup' };
      return schema;
    }

    /**
     * The values a picker offers: the registered devices, or what the
     * setup declares.
     * @param {string} source - a schema entry's `source`
     * @param {?Object} setup - a post descriptor
     * @returns {Array}
     */
    offeredValues(source, setup) {
      switch (source) {
        case 'processors':
          return this.gcodeGenerator.getAllProcessorDescriptors().map((d) => d.id);
        case 'laserProfiles':
          return this.graphicsExporter.getAllProfileDescriptors().map((d) => d.id);
        case 'tlcModes':
          return setup.capabilities.toolLengthComp;
        case 'rotaryRoutes':
          return setup.capabilities.rotary.routes;
      }
      throw new Error(`[Core] Unknown settings source '${source}'`);
    }

    /**
     * Re-resolves after a change and runs the commit tail: store,
     * announce, and retire generated geometry an effective value moved
     * under. Compared on the resolved view, not the one path written: a
     * post switch can move every value its setup defaults or locks.
     * A post switch stales every generated operation. Other changes under
     * machine and gcode are re-derived in buildPipelineContext at export,
     * except the entries that name the operation types they stale
     * (`invalidates`).
     * @param {string} path - what changed
     */
    commitSettings(path) {
      const before = this.settings;
      this.resolveSettings();
      this.saveSettings();
      const category = path.slice(0, path.indexOf('.'));
      // The renderer still needs the event; only the revision is held
      // back, so nothing is marked stale by a change nothing reads.
      if (CamCore.PRESENTATION_SETTINGS.has(path) || category === 'laserSettings') {
        this._emit?.('settingschange', { category, path, presentation: true });
      } else if (category !== 'pipeline') {
        this.bumpSettingsRevision({ category });
      }
      const post = this.settings.gcode.postProcessor;
      if (before.gcode.postProcessor !== post) this.store.invalidateForPost(this.gcodeGenerator.getProcessorInfo(post).label);
      for (const [p, def] of Object.entries(MP)) {
        if (!def.invalidates || readPath(before, p) === readPath(this.settings, p)) continue;
        const param = { key: `params.${p.slice(p.lastIndexOf('.') + 1)}.label` };
        this.store.invalidateOperationsOfType(def.invalidates, { key: 'messages.operations.paramChanged', values: { param } });
      }
    }

    // Operation state (delegated to OperationStore)
    // Kept as forwards so call sites migrate to core.store.* gradually
    get operations() { return this.store.operations; }
    get toolpaths() { return this.store.toolpaths; }
    get stats() { return this.store.stats; }

    // Revisions & artifact stamps

    /**
     * Setting paths that no pipeline stage reads: the stock rectangle and the 4th-axis
     * view toggles are only drawn, and the laser profile only styles the exported file,
     * as does every laserSettings.* parameter (setSetting checks that prefix).
     * laser.exportFormat is not one of them: PNG switches generation to filled regions.
     */
    static PRESENTATION_SETTINGS = new Set([
      'machine.stock.width',
      'machine.stock.length',
      'machine.stock.margin',
      'machine.view.rotaryGrid',
      'machine.view.rotaryWorkholding',
      'laser.activeProfile',
      'laser.exportDPI',
    ]);

    /**
     * Announces that a settings revision moved. The emitter is injected in
     * CamController.initCore so the engine can run with no window. Absent
     * one, the event is dropped rather than routed to a global: a caller
     * that wanted the event and did not supply an emitter has a wiring bug,
     * and a silent global dispatch hides it.
     */
    bumpSettingsRevision(detail = {}) {
      this.settingsRevision++;
      this._emit?.('settingschange', { ...detail, revision: this.settingsRevision });
    }

    // Per-operation toolpaths

    /** Context pairs → plans → metrics. */
    async computePlans(operationIds, parameterStore, opts = {}) {
      const pairs = this.buildOperationContextPairs(operationIds, parameterStore, { warnLabel: opts.warnLabel });
      if (pairs.length === 0) return { pairs: [], plans: [], warnings: [], metrics: null };
      const { plans, warnings } = await this.runStages(pairs, {
        optimize: opts.optimize !== false,
        convertRotary: opts.convertRotary !== false,
        groupByTool: opts.groupByTool === true
      });
      const metrics = this.machineProcessor.calculatePathMetrics(plans, pairs[0].context);
      return { pairs, plans, warnings: warnings || [], metrics };
    }

    /**
     * Machine-ready plans for ONE operation, stopping before G-code.
     * This is the same pipeline the exporter runs, with a single pair
     * and convertRotary off (the preview semantic MachineProcessor
     * already understands as previewMode). Three behaviours in that
     * pipeline are BATCH-stateful, so a per-operation plan is correct
     * WITHIN the operation and has no defined relationship to its
     * neighbours:
     * - runStages threads currentMachinePos across operations;
     *   here it starts at safeZ over the origin.
     * - MachineProcessor.processPlans backward-fills metadata.tool
     *   over the list it is given, so this run assumes its own tool
     *   is already in the spindle.
     * - convertDevelopedToRotary runs one cursor per call.
     * The job export recomputes as a batch rather than concatenating
     * these. Do not "optimise" that away.
     */
    async computeToolpaths(operationId, parameterStore, options = {}) {
      const operation = this.store.getOperation(operationId);
      if (!operation) throw new Error(`Operation ${operationId} not found`);
      // Preview frame: rotary stays in developed space and insertIndexMoves
      // runs in previewMode.
      const { plans, warnings, metrics } = await this.computePlans([operationId], parameterStore, {
        optimize: options.optimize,
        convertRotary: false,
        warnLabel: 'toolpath'
      });
      if (!plans.length && !metrics) throw Object.assign(
        new Error('Could not build a toolpath context for this operation'),
        {i18n: {key: 'messages.toolpaths.noContext'}}
      );
      this.store.setToolpaths(operationId, { plans, warnings, metrics });
      this.store.stampArtifact(operationId, 'toolpath');
      this.store.updateStatistics();
      return { plans, warnings, metrics };
    }

    /*
     * TO-DO
     * Generates the full-board clearance polygon to remove all unused copper - requires a cutout file for an outer-edge.
     * Implement a dedicated operation handler extension to trace-cutout?
     * async generateUnusedCopperPolygon() {}
     */

    /**
     * Executes the full toolpath pipeline for a set of operation/context
     * pairs.  Returns machine-ready plans and the final machine position.
     *
     * @param {Array<{operation, context}>} operationContextPairs
     * @param {Object} [options]
     * @param {boolean} [options.optimize=true]  Run path optimizer
     * @param {{x,y,z}} [options.startPos]       Override starting position
     * @returns {{ plans: Array, endPos: {x,y,z} }}
     */
    async runStages(operationContextPairs, options = {}) {
      const optimize = options.optimize !== false;
      const allMachineReadyPlans = [];
      const pipelineWarnings = [];
      if (!operationContextPairs || operationContextPairs.length === 0) {
        return { plans: allMachineReadyPlans, endPos: { x: 0, y: 0, z: 0 } };
      }
      // Tool batching. The optimizer can never do this - runStages
      // hands it ONE operation at a time, so cross-operation ordering has
      // to happen here, before the loop. Gated: with tool changes off, the
      // export modal's drag order is the user's explicit instruction and
      // silently resorting it would be surprising.
      if (options.groupByTool) {
        // A peck-only drill operation never calls its own number, and a
        // multi-bit one leads with its lowest. Sorting on the operation
        // tool would batch it against a cutter no move in it uses.
        const leadNumber = context => {
          const tool = context?.tool;
          if (!tool) return Number.MAX_SAFE_INTEGER;
          const numbers = [];
          if (tool.cutsWithOwnTool !== false && tool.number > 0) numbers.push(tool.number);
          for (const n of Object.values(tool.drillNumbers || {})) if (n > 0) numbers.push(n);
          return numbers.length > 0 ? Math.min(...numbers) : Number.MAX_SAFE_INTEGER;
        };
        operationContextPairs = operationContextPairs
          .map((pair, index) => ({ pair, index }))
          .sort((a, b) => {
            // Unassigned sorts last: an operation with no number
            // must not silently lead the program.
            const ta = leadNumber(a.pair.context);
            const tb = leadNumber(b.pair.context);
            return ta !== tb ? ta - tb : a.index - b.index;
          })
          .map(entry => entry.pair);
      }
      // The cut that frees the part runs after every other operation, grouped by tool or not
      const freesPart = pair => pair.context.computed?.toolpathPolicy?.releasesPart === true;
      if (operationContextPairs.some(freesPart)) {
        operationContextPairs = [
          ...operationContextPairs.filter(pair => !freesPart(pair)),
          ...operationContextPairs.filter(freesPart)
        ];
      }
      const firstContext = operationContextPairs[0].context;
      let currentMachinePos = options.startPos || { x: 0, y: 0, z: firstContext.machine.safeZ };
      this.debug(`Executing pipeline: ${operationContextPairs.length} operation(s), optimize=${optimize}`);
      for (const { operation, context } of operationContextPairs) {
        this.debug(`--- Processing Operation: ${operation.type} (${operation.id}) ---`);
        // Translate
        const opPlans = await this.geometryTranslator.translateOperation(operation, context);
        if (!opPlans || opPlans.length === 0) {
          this.debug(`--- Operation ${operation.type} produced no plans. Skipping. ---`);
          continue;
        }
        // Optimize
        let plansToProcess = opPlans;
        if (optimize) {
          this.debug(`Optimizing ${opPlans.length} plans...`);
          plansToProcess = this.toolpathOptimizer.optimize(opPlans, currentMachinePos);
        }
        if (plansToProcess.length === 0) {
          this.debug(`--- Operation ${operation.type} empty after optimization. Skipping. ---`);
          continue;
        }
        // Machine processing
        this.debug('Adding machine operations...');

        // The name the Export Manager lists the operation by.
        const opName = {
          key: 'messages.export.operationLabel',
          values: {
            type: { key: `ops.${operation.type}.short` },
            name: operation.file?.name || operation.id 
          }
        };
        const { plans: machineReadyPlans, endPos, droppedDeveloped, droppedIndexed } =
          this.machineProcessor.processPlans(
            plansToProcess,
            context,
            currentMachinePos,
            { convertRotary: options.convertRotary !== false }
          );
        if (droppedDeveloped > 0) {
          pipelineWarnings.push({
            key: 'messages.toolpaths.droppedRotary',
            values: {
              op: opName,
              count: droppedDeveloped
            }
          });
        }
        if (droppedIndexed) {
          pipelineWarnings.push({
            key: 'messages.toolpaths.droppedIndexed',
            values: {
              op: opName,
              param: { key: 'params.rotaryRoute.label' },
              route: { key: ['params', 'rotaryRoute', 'options', 'a-word'] }
            }
          });
        }
        for (const w of this.machineProcessor.warnings || []) {
          pipelineWarnings.push({
            key: 'messages.toolpaths.operationNote',
            values: {op: opName, note: w}
          });
        }
        if (optimize) {
          for (const w of this.toolpathOptimizer.warnings) {
            pipelineWarnings.push({
              key: 'messages.toolpaths.operationNote',
              values: {op: opName, note: w}
            });
          }
        }
        allMachineReadyPlans.push(...machineReadyPlans);
        currentMachinePos = endPos;
        this.debug(`--- Operation complete. Machine pos: (${endPos.x.toFixed(2)}, ${endPos.y.toFixed(2)}, ${endPos.z.toFixed(2)}) ---`);
      }
      this.debug(`Pipeline complete: ${allMachineReadyPlans.length} machine-ready plans`);
      return { plans: allMachineReadyPlans, endPos: currentMachinePos, warnings: pipelineWarnings };
    }

    /**
     * Not delegators: each keeps the aggregate board AABB in step with the
     * store's operation list. Detaching through the store directly leaves
     * the workspace rect on the bounds of geometry that is gone, and every
     * fit-to-content read after it is wrong. A caller that drops the
     * returned token has removed the operation for good.
     */
    detachOperation(operationId) {
      const token = this.store.detachOperation(operationId);
      if (token) this.updateBoardBounds();
      return token;
    }

    attachOperation(token) {
      if (!this.store.attachOperation(token)) return false;
      this.updateBoardBounds();
      return true;
    }

    clearAll() {
      this.store.clearAll();
      this.updateBoardBounds();
    }

    /**
     * Recomputes scene.boardBounds from the aggregate of all operation
     * bounds.
     */
    updateBoardBounds() {
      const merged = GeometryUtils.mergeBounds(this.operations.map(op => op.bounds));
      if (merged) this.scene.setBoardBounds(merged);
      else this.scene.initializeEmptyBoardBounds();
    }

    /**
     * How one operation is written: 'gcode', 'png' or 'svg'. A PNG laser job
     * rasterizes only work that does not cut through - a raster cannot cut,
     * so outlines and holes stay vector beside it.
     */
    exportFormatOf(operation) {
      const cls = this.machineClassOf(operation);
      if (cls === 'router') return 'gcode';
      const raster = cls === 'laser' &&
        this.settings.laser?.exportFormat === 'png' &&
        !this.registry?.cutsThrough(operation.type);
      return raster ? 'png' : 'svg';
    }

    /**
     * Every file an export intent writes - route, format, the operations in
     * it and its final name - decided without generating anything. The
     * modal lists it, generation follows it and delivery names files from
     * it, so the list the user reads is the list that gets written.
     * Stencils never combine: they are cut from different stock.
     * @param {Object} intent {operations, singleFile, splitDrillOpIds, baseName};
     *  an empty baseName is the first operation's name
     * @returns {{baseName: string, canCombine: boolean, files: Array<{key: string,
     *  route: string, format: string, filename: string, operationIds: string[],
     *  splitKey?: string, detail?: string}>}}
     */
    planExportFiles(intent) {
      // One filename part: letters and digits in any script plus . _ -.
      // Everything else becomes _, path separators included - a zip entry
      // named "a/b" unpacks into a folder.
      const safe = (text) => String(text ?? '').trim().replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^[._]+|_+$/g, '');
      const stemOf = (op) => safe(op.file?.name?.replace(/\.[^.]+$/, '')) || op.id;
      const ops = intent.operations || [];
      // The typed base name, else the first operation's own name.
      const baseName = safe(intent.baseName) || (ops.length > 0 ? stemOf(ops[0]) : '');
      const drafts = [];
      const ownFile = (op, route) =>
        drafts.push({
          key: op.id,
          route,
          format: this.exportFormatOf(op),
          operationIds: [op.id],
          parts: [op.type, stemOf(op)],
        });
      const sharedFile = (key, route, format, group, parts) => drafts.push({ key, route, format, operationIds: group.map((op) => op.id), parts });

      const router = ops.filter((op) => this.machineClassOf(op) === 'router');
      const board = router.filter((op) => op.type !== 'stencil');
      const splitIds = new Set(intent.splitDrillOpIds || []);
      if (intent.singleFile && board.length > 0) {
        sharedFile('__combined__', 'router', 'gcode', board, []);
      } else {
        for (const op of board) {
          const splits = splitIds.has(op.id) ? DrillHandler.splitDrillFiles(op) : [];
          if (splits.length < 2) {
            ownFile(op, 'router');
            continue;
          }
          for (const split of splits) {
            drafts.push({
              key: `${op.id}_${split.key}`,
              route: 'router',
              format: 'gcode',
              operationIds: [op.id],
              splitKey: split.key,
              parts: [split.key.replace(/_/g, '-'), stemOf(op)],
            });
          }
        }
      }
      for (const op of router) {
        if (op.type === 'stencil') ownFile(op, 'router');
      }

      const laser = ops.filter((op) => this.machineClassOf(op) === 'laser');
      const raster = laser.filter((op) => this.exportFormatOf(op) === 'png');
      const vector = laser.filter((op) => this.exportFormatOf(op) === 'svg');
      if (intent.singleFile) {
        if (raster.length > 0) sharedFile('__laser_png__', 'laser', 'png', raster, []);
        if (vector.length > 0) sharedFile('__laser_svg__', 'laser', 'svg', vector, raster.length > 0 ? ['vectors'] : []);
      } else {
        for (const op of laser) ownFile(op, 'laser');
      }

      // Knife and drag cutters: plain vector, one file per operation.
      for (const op of ops) {
        const cls = this.machineClassOf(op);
        if (cls !== 'router' && cls !== 'laser') ownFile(op, 'vector');
      }

      const extension = {
        gcode: this.gcodeGenerator.getProcessorInfo(this.settings.gcode.postProcessor).fileExtension,
        png: '.png',
        svg: '.svg',
      };
      // Case-insensitive: Windows and macOS filesystems, and most unzippers,
      // treat names that differ only in case as one file.
      const taken = new Set();
      const files = drafts.map(({ parts, ...file }) => {
        // A part that repeats the base name is dropped, or the first
        // operation's own file would read board-isolation-board.
        const stem = [baseName, ...parts.filter(part => part !== baseName)].join('-');
        const ext = extension[file.format];
        let filename = stem + ext;
        for (let n = 2; taken.has(filename.toLowerCase()); n++) filename = `${stem}-${n}${ext}`;
        taken.add(filename.toLowerCase());
        return { ...file, filename };
      });
      return {
        baseName,
        canCombine: board.length > 1 || raster.length > 1 || vector.length > 1,
        files,
      };
    }

    /**
     * Router drills whose preview holds more than one bit: a split writes each of them as a
     * file per bit.
     * @param {Object[]} operations
     * @returns {Object[]}
     */
    splittableDrills(operations) {
      return operations.filter(
        op =>
          op.type === 'drill' &&
          this.machineClassOf(op) === 'router' &&
          DrillHandler.splitDrillFiles(op).length > 1
      );
    }

    /**
     * An export as the user wants it, settled against its job: each option applies only where
     * it can. The gates run in dependency order, each on the intent the ones before it settled.
     * The Export Manager shows the reasons beside its options; a headless caller gets the intent
     * the panel would export.
     * @param {Object} wanted - operations, in cut order; singleFile, splitDrills, zip,
     *  includeComments, verboseComments, optimize, toolChanges, groupByTool: true where wanted,
     *  a missing one is off; baseName, laserPadding, stencilPadding, stock
     * @param {ParameterStore} parameterStore
     * @returns {{intent: Object, reasons: Object, plan: Object, tooling: Object, support: Object}}
     *  reasons: per option, null where it applies, else a message saying why not
     */
    settleExportIntent(wanted, parameterStore) {
      const caps = this.gcodeGenerator.getProcessorInfo(this.settings.gcode.postProcessor).capabilities;
      const operations = wanted.operations;
      const intent = {
        operations,
        operationIds: operations.map(op => op.id),
        singleFile: false,
        splitDrillOpIds: [],
        optimize: false,
        includeComments: false,
        verboseComments: false,
        toolChanges: false,
        groupByTool: false,
        zip: false,
        baseName: wanted.baseName ?? '',
        laserPadding: wanted.laserPadding,
        stencilPadding: wanted.stencilPadding,
        stock: wanted.stock ?? null
      };
      const reasons = {};
      const why = key => ({ key: `modals.exporter.reasons.${key}` });
      // An option applies when no gate closes it and the user wants it
      const gate = (option, reason) => {
        reasons[option] = reason;
        return reason === null && wanted[option] === true;
      };
      intent.singleFile = gate(
        'singleFile',
        this.planExportFiles(intent).canCombine ? null : why('nothingToCombine')
      );
      const drills = operations.filter(op => op.type === 'drill' && this.machineClassOf(op) === 'router');
      const splittable = this.splittableDrills(drills);
      const split = gate(
        'splitDrills',
        intent.singleFile
          ? why('singleFileOn')
          : drills.length === 0
            ? why('noDrill')
            : splittable.length > 0
              ? null
              : why('oneBit')
      );
      if (split) intent.splitDrillOpIds = splittable.map(op => op.id);
      const plan = this.planExportFiles(intent);
      intent.zip = gate('zip', plan.files.length > 1 ? null : why('oneFile'));
      // Every SVG carries the comment block; G-code only where the post can hold comments.
      const gcodeComments =
        plan.files.length === 0 ||
        plan.files.some(file => file.format === 'gcode' && caps.supportsComments);
      const commented = gcodeComments || plan.files.some(file => file.format === 'svg');
      intent.includeComments = gate('includeComments', commented ? null : why('notOnPost'));
      // Verbose notes extend the G-code header: they need comments on and a G-code file that
      // carries them.
      intent.verboseComments = gate(
        'verboseComments',
        !intent.includeComments ? why('commentsOff') : gcodeComments ? null : why('gcodeOnly')
      );
      intent.optimize = gate('optimize', null);
      // A split file holds one bit by construction; only whole-operation files can need a swap.
      const routerIds = operations.filter(op => this.machineClassOf(op) === 'router').map(op => op.id);
      const fileGroups = plan.files.filter(file => file.route === 'router' && !file.splitKey).map(file => file.operationIds);
      const tooling = routerIds.length
        ? this.pipelineContext.describeExportTooling(routerIds, parameterStore, fileGroups)
        : { shared: [], hasMultiToolFile: false, staged: [] };
      const support = this.pipelineContext.describeToolChangeSupport(intent, parameterStore, tooling);
      intent.toolChanges = gate(
        'toolChanges',
        !support.supported
          ? why('notOnPost')
          : tooling.hasMultiToolFile
            ? null
            : why('oneToolPerFile')
      );
      intent.groupByTool = gate(
        'groupByTool',
        !intent.singleFile
          ? why('singleFileOnly')
          : tooling.hasMultiToolFile
            ? null
            : why('oneToolInFile')
      );
      return { intent, reasons, plan, tooling, support };
    }

    /**
     * G-code for each planned router file, keyed by file key.
     * @param {Array} files planExportFiles entries; other routes are skipped
     * @param {Object} intent {singleFile, optimize, includeComments, verboseComments, toolChanges, groupByTool}
     * @param {parameterStore} parameterStore
     * @param {Object} intent {singleFile, optimize, includeComments, verboseComments, toolChanges, groupByTool, stock}
     * @returns {Object} keyed results: { [key]: { gcode, lineCount, planCount, estimatedTime, totalDistance, label } }
     */
    async generateGCodeResults(files, intent, parameterStore) {
      const gcode = this.settings.gcode;
      const machine = this.settings.machine;
      const genOptions = {
        // The active post's own settings: its start and end blocks and
        // whatever else its logic reads.
        ...this.settings.processorSettings[gcode.postProcessor],
        postProcessor: gcode.postProcessor,
        includeComments: intent.includeComments,
        verboseComments: intent.verboseComments,
        lineNumbers: gcode.lineNumbers,
        lineNumberStep: gcode.lineNumberStep,
        arcResolution: gcode.arcResolution,
        singleFile: intent.singleFile,
        toolChanges: intent.toolChanges,
        groupByTool: intent.groupByTool,
        units: gcode.units,
        toolLengthCompMode: gcode.toolLengthCompMode,
        absoluteZ: gcode.absoluteZ,
        rotaryAxisHeight: gcode.rotaryAxisHeight,
        safeZ: machine.heights.safeZ,
        travelZ: machine.heights.travelZ,
        maxSafeDepth: machine.heights.maxSafeDepth,
        maxFeed: machine.speeds.maxFeed,
        coolant: machine.coolant,
        vacuum: machine.vacuum,
        stock: intent.stock ?? null
      };
      const optimize = intent.optimize !== false;
      const results = {};
      for (const file of files) {
        if (file.route !== 'router') continue;
        let result;
        if (file.splitKey) {
          const op = this.store.getOperation(file.operationIds[0]);
          const split = op && DrillHandler.splitDrillFiles(op).find((s) => s.key === file.splitKey);
          if (!split) continue;
          // The pipeline reads geometry off the operation, so the subset
          // is swapped in for this one run and always restored.
          const savedPreview = op.preview;
          const savedOffsets = op.offsets;
          op.preview = { ...savedPreview, primitives: split.primitives, ready: true };
          op.offsets = [{ ...savedOffsets[0], primitives: split.primitives }];
          try {
            result = await this.generateGCode([op.id], optimize, genOptions, parameterStore);
          } finally {
            op.preview = savedPreview;
            op.offsets = savedOffsets;
          }
        } else {
          result = await this.generateGCode(file.operationIds, optimize, genOptions, parameterStore);
        }
        if (result?.gcode) {
          results[file.key] = { ...result, label: file.filename };
        } else {
          console.warn(`[Core] no G-code produced for ${file.filename} - omitted from the export.`);
        }
      }
      return results;
    }

    /**
     * Everything that changes the emitted files, in one string. currentStamp
     * already folds each operation's per-stage revisions and the global
     * settingsRevision together, so a post-processor change made in machine
     * settings invalidates this key without the export modal knowing machine
     * settings exists.
     */
    exportIntentKey(intent) {
      const ids = intent.operationIds || [];
      return JSON.stringify({
        // Order is meaningful: the drag order is the cut order.
        ops: ids.map((id) => `${id}:${JSON.stringify(this.store.currentStamp(id))}`),
        singleFile: !!intent.singleFile,
        splitDrillOpIds: [...(intent.splitDrillOpIds || [])].sort(),
        optimize: intent.optimize ?? true,
        includeComments: !!intent.includeComments,
        verboseComments: !!intent.verboseComments,
        toolChanges: !!intent.toolChanges,
        groupByTool: !!intent.groupByTool,
        stock: intent.stock ?? null
      });
    }

    /**
     * Turns an export intent into G-code programs. DOM-free, and the entry a
     * headless caller uses: the modal builds the intent by reading its
     * controls, a script passes one as a literal.
     * The router filter, the readiness gate and the split-drill narrowing
     * live here because they are decisions about the job, not about the panel
     * showing it; which operations share a program is planExportFiles'
     * answer. Rendering the result is the caller's problem, and so is
     * deciding what to say about a refusal - this returns the reason, not a
     * status string.
     * @param {Object} intent {operations, operationIds, singleFile,
     *  splitDrillOpIds, toolChanges, groupByTool, includeComments, ...}
     * @param {ParameterStore} parameterStore
     * @returns {Promise<{ok:boolean, reason:?string, notReady:Array,
     *  intent:?Object, key:?string, results:?Object, files:Array}>}
     */
    async computeExportPrograms(intent, parameterStore) {
      const refuse = (reason, notReady = []) => ({
        ok: false,
        reason,
        notReady,
        intent: null,
        key: null,
        results: null,
        files: [],
      });
      const cncOps = (intent.operations || []).filter((op) => this.machineClassOf(op) === 'router');
      if (cncOps.length === 0) return refuse('no-cnc-operations');
      const notReady = cncOps.filter((op) => !this.store.isExportReady(op));
      if (notReady.length > 0) return refuse('not-ready', notReady);
      const ids = cncOps.map((op) => op.id);
      const cncIntent = {
        ...intent,
        operations: cncOps,
        operationIds: ids,
        splitDrillOpIds: (intent.splitDrillOpIds || []).filter((id) => ids.includes(id)),
      };
      const files = this.planExportFiles(cncIntent).files;
      const key = this.exportIntentKey(cncIntent);
      if (this.exportPrograms.key !== key || !this.exportPrograms.results) {
        const results = await this.generateGCodeResults(files, cncIntent, parameterStore);
        this.exportPrograms = { key, results };
      }
      return {
        ok: true,
        reason: null,
        notReady: [],
        intent: cncIntent,
        key,
        results: this.exportPrograms.results,
        files,
      };
    }

    /**
     * Generates every planned file without delivering it - the headless
     * counterpart of the Export button. A file that fails is reported in
     * `failures` and does not take the rest of the job down with it.
     * @returns {Promise<{plan: Object, files: Array<{filename: string, blob: Blob}>,
     *  failures: Array<{filename: string, reason: Object|string}>}>}
     */
    async buildExportFiles(intent, parameterStore) {
      const plan = this.planExportFiles(intent);
      const planned = (route) => plan.files.filter((file) => file.route === route);
      const blobs = new Map();
      const failures = [];
      const routerFiles = planned('router');
      if (routerFiles.length > 0) {
        const job = await this.computeExportPrograms(intent, parameterStore);
        for (const file of routerFiles) {
          const gcode = job.ok ? job.results[file.key]?.gcode : null;
          if (gcode) {
            blobs.set(file.filename, new Blob([gcode], { type: 'text/plain' }));
          } else {
            failures.push({
              filename: file.filename,
              reason: { key: job.reason === 'not-ready' ? 'messages.export.reasonNotReady' : 'messages.export.reasonNoGcode' },
            });
          }
        }
      }
      const render = async (files, overrides) => {
        if (files.length === 0) return;
        const result = await this.generateLaserExportFiles(files, {
          includeComments: intent.includeComments,
          ...overrides,
        });
        for (const file of result.files) blobs.set(file.filename, file.blob);
        failures.push(...result.failures);
      };
      await render(planned('laser'), { padding: intent.laserPadding });
      // Knife and drag cutters: plain vector, none of the laser profile's styling.
      await render(planned('vector'), {
        layerColors: { stencil: '#000000' },
        padding: intent.stencilPadding ?? 5,
        heatManagement: 'off',
        reverseCutOrder: false,
        svgGrouping: 'layer',
        colorPerPass: false,
      });
      // Plan order, so loose downloads and archive entries read the same way.
      const files = plan.files
        .filter((file) => blobs.has(file.filename))
        .map((file) => ({ filename: file.filename, blob: blobs.get(file.filename) }));
      return { plan, files, failures };
    }

    /**
     * Assembles { operation, context } pairs for the toolpath pipeline.
     * Tool numbers are resolved for the WHOLE batch before any context is
     * built: buildPipelineContext ends in Object.freeze, so a descriptor
     * assembled per-operation could not see its siblings' claims, and a
     * post-hoc `context.tool = …` would throw under 'use strict'.
     * @param {string[]|null} operationIds null = every export-ready op
     * @param {parameterStore} parameterStore
     * @param {{warnLabel?:string}} [options]
     */
    buildOperationContextPairs(operationIds, parameterStore, options = {}) {
      const label = options.warnLabel || "pipeline";
      // Commit pending edits before staging.
      for (const id of operationIds || []) {
        if (!parameterStore.hasUnsavedChanges(id)) continue;
        const op = this.store.getOperation(id);
        if (op) parameterStore.commitToOperation(op);
      }
      const staged = this.pipelineContext.stageToolDescriptors(operationIds, parameterStore);
      // Build contexts against the resolved descriptors
      const pairs = [];
      for (const entry of staged) {
        try {
          const context = this.pipelineContext.buildPipelineContext(entry.opId, parameterStore, entry.tool);
          pairs.push({ operation: entry.operation, context: context });
        } catch (err) {
          console.warn(`[${label}] skipping operation ${entry.opId}: ${err.message}`);
        }
      }
      return pairs;
    }

    /**
     * The job a batch of plans makes, described once for the job notes: the app, post and
     * units, its tools by number (each operation's snapshot), the rotary frame or the stock
     * box, and its operations in the order their moves run, each at the index of the plan its
     * moves start at. With verbose comments the operations also carry what they cut with,
     * their deepest Z and their drill rows. Z is in the plans' frame; the post lifts it by its
     * datum.
     * @param {Array<{operation: Object, context: Object}>} pairs - the batch's operations
     * @param {Array<ToolpathPlan>} plans - the batch, machine-ready
     * @param {Object} options - generator options: postProcessor, units, stock, verboseComments
     * @returns {{app: ?string, post: string, units: string, tools: Object[], rotary: ?Object,
     *  stock: ?Object, operations: Object[]}}
     */
    describeJob(pairs, plans, options) {
      const contexts = new Map(pairs.map(({ operation, context }) => [operation.id, context]));
      const tools = new Map();
      for (const plan of plans) {
        const tool = plan.metadata?.tool;
        if (tool?.number > 0 && !tools.has(tool.number)) tools.set(tool.number, tool);
      }
      return {
        app: this.appProfile?.meta?.app ?? null,
        post: options.postProcessor,
        units: options.units === 'inch' ? 'inch' : 'mm',
        tools: [...tools.keys()].sort((p, q) => p - q).map(n => this.describeTool(n, tools.get(n))),
        rotary: this.describeRotary(plans),
        stock: options.stock ? { ...options.stock, shape: 'box' } : null,
        operations: this.describeOperations(plans, contexts, options.verboseComments === true)
      };
    }

    /**
     * One tool of the job: its number, type and geometry. A drill row's cutter has no snapshot,
     * so its library entry and the row's diameter stand in.
     */
    describeTool(n, tool) {
      if (tool.geometry) return { n, type: tool.type, geometry: { ...tool.geometry } };
      const entry = tool.id ? this.toolLibrary?.getTool(tool.id) : null;
      const geometry = { ...entry?.geometry };
      if (tool.diameter > 0 && !ToolProfile.TYPES[entry?.type]?.tapered) geometry.diameter = tool.diameter;
      return { n, type: entry?.type ?? tool.type, geometry };
    }

    /**
     * How the job turns the part, or null when it does not. An axis word carries degrees
     * (a-word) or mm of arc (a-linear), and Z is measured from the axis; with no word, Y carries
     * the arc (wrapped-linear) and Z is measured from the blank's top. An indexed job adds the
     * angles of its faces.
     */
    describeRotary(plans) {
      const first = key => plans.find(p => p.metadata?.[key])?.metadata[key];
      const word = first('rotaryAxisWord');
      // The blank: the radius a turning job is developed at, else the circle an indexed blank's corners sweep
      const radius = first('refRadius') ?? first('indexedClearRadius') ?? 0;
      const diameter = radius > 0 ? 2 * radius : null;
      if (word) {
        const linear = plans.some(p => p.metadata?.rotaryAxisWord && p.metadata.rotaryUnits === 'mm');
        const faces = [...new Set(plans.map(p => p.metadata?.indexedA).filter(a => a != null))];
        return {
          route: linear ? 'a-linear' : 'a-word',
          axis: word === 'B' ? 'y' : 'x',
          z: 0,
          diameter,
          faces: faces.length > 0 ? faces : null
        };
      }
      return radius > 0 ? { route: 'wrapped-linear', axis: 'x', z: -radius, diameter, faces: null } : null;
    }

    /**
     * The job's operations in the order their moves run. MachineProcessor opens every
     * operation's batch with an init plan and fills the tool of its first cut back onto it; the
     * cutting plans carry the operation's id and the tool they cut with, so `tools` lists a
     * multi-tool drill's bits in the order they cut.
     */
    describeOperations(plans, contexts, verbose) {
      const operations = [];
      let start = 0;
      let op = null;
      for (let i = 0; i < plans.length; i++) {
        const plan = plans[i];
        if (i > 0 && plan.operationId === 'init') {
          start = i;
          op = null;
        }
        if (!op) {
          const operation = this.store.getOperation(plan.operationId);
          if (!operation) continue;
          const first = plans[start].metadata?.tool;
          op = {
            n: operations.length + 1,
            start,
            type: operation.type,
            tool: first?.number > 0 ? first.number : null,
            tools: [],
            file: operation.sourceLabel || operation.file?.name || null
          };
          const context = contexts.get(operation.id);
          if (verbose && context) Object.assign(op, this.describeCut(operation, context, plans));
          operations.push(op);
        }
        const tool = plan.metadata?.tool;
        if (tool?.number > 0 && tool.diameter > 0 && !op.tools.some(t => t.n === tool.number)) op.tools.push({ n: tool.number, diameter: tool.diameter });
      }
      return operations;
    }

    /**
     * What an operation cut with, for verbose job notes: its feeds or, for a multi-tool drill,
     * its rows, its depth and step, its stepover and its deepest Z.
     */
    describeCut(operation, context, plans) {
      const { tool, cutting, strategy, drillTable } = context;
      const metadata = operation.offsets?.[0]?.metadata ?? null;
      const cut = {};
      if (tool.cutsWithOwnTool) {
        Object.assign(cut, { feed: cutting.feedRate, plunge: cutting.plungeRate, spindle: cutting.spindleSpeed });
      } else {
        // A multi-tool drill cuts only with its rows' bits; a row's null feed keeps the operation's
        cut.holes = Object.values(drillTable?.rows ?? {})
          .filter(row => row.strategy !== 'skip')
          .map((row, index) => ({
            n: index + 1,
            size: row.diameter,
            slots: row.slots > 0 ? row.slots : null,
            tool: tool.drillNumbers?.[row.key] ?? null,
            diameter: row.toolDiameter > 0 ? row.toolDiameter : row.diameter,
            feed: row.cutting?.feedRate ?? cutting.feedRate,
            plunge: row.cutting?.plungeRate ?? cutting.plungeRate,
            spindle: row.cutting?.spindleSpeed ?? cutting.spindleSpeed
          }));
      }
      // Unsigned: EasyTrace stores depths negative, EasyShape positive
      if (Number.isFinite(strategy.cutDepth)) {
        cut.depth = Math.abs(strategy.cutDepth);
        if (strategy.multiDepth && Math.abs(strategy.depthPerPass) > 0) cut.step = Math.abs(strategy.depthPerPass);
      }
      cut.stepover = strategy.stepOver;
      // 3D results: the stepover each pass ran with
      if (metadata?.roughStepover > 0) cut.roughStepover = metadata.roughStepover;
      if (metadata?.finishStepover > 0) cut.finishStepover = metadata.finishStepover;
      let zmin = Infinity;
      for (const plan of plans) {
        if (plan.operationId !== operation.id || plan.metadata?.synthetic) continue;
        for (const cmd of plan.commands) if (cmd.z != null && cmd.z < zmin) zmin = cmd.z;
      }
      if (Number.isFinite(zmin)) cut.zmin = zmin;
      return cut;
    }

    /** Internal: buildContext → computePlans → generate G-code. */
    async generateGCode(operationIds, optimize, genOptions, parameterStore) {
      // Reordering is the user's call, not a side effect of asking for
      // tool-change commands: it overrides the drag order they set in the
      // export list.
      const { pairs, plans, warnings, metrics } = await this.computePlans(operationIds, parameterStore, {
        optimize,
        groupByTool: genOptions?.groupByTool === true && genOptions?.singleFile === true,
        warnLabel: 'CNC'
      });
      if (warnings.length) {
        // runStages collects these (dropped rotary plans, etc.)
        console.warn('[Core] Pipeline warnings:', warnings);
      }
      // Nothing reached the stages: the caller omits this file and reports it.
      if (pairs.length === 0) return { gcode: null };
      // The job notes describe the batch once; the post writes them (GCodeGenerator.jobNotes)
      const options = genOptions?.includeComments ? { ...genOptions, job: this.describeJob(pairs, plans, genOptions) } : genOptions;
      const gcode = this.gcodeGenerator.generate(plans, options);
      const lineCount = typeof gcode === 'string' && gcode.length > 0 ? gcode.trim().split('\n').length : 0;
      return {
        gcode,
        lineCount,
        planCount: plans.length,
        jobNotes: this.gcodeGenerator.lastJobNotes,
        estimatedTime: metrics.estimatedTime,
        totalDistance: metrics.totalDistance,
        toolChanges: this.gcodeGenerator.lastToolChangeCount || 0,
        warnings: [...warnings, ...(this.gcodeGenerator.lastWarnings || [])]
      };
    }

    /**
     * Renders planned laser or plain-vector files. The engine supplies the
     * session facts; the exporter maps operations to layers and renders.
     * @param {Array} files planExportFiles entries of one route
     */
    generateLaserExportFiles(files, exportOverrides = {}) {
      const groups = files.map(file => ({
        filename: file.filename,
        format: file.format,
        operations: file.operationIds.map(id => this.store.getOperation(id)).filter(Boolean)
      }));
      return this.graphicsExporter.exportGroups(
        groups,
        {
          laser: this.settings.laser,
          profile: this.graphicsExporter.resolveOptions(this.settings),
          transforms: this.pipelineContext.getTransforms(),
          bounds: this.scene.boardBounds
        },
        exportOverrides
      );
    }

    debug(message, data = null) {
      DebugLog.log('CamCore', message, data);
    }
  }

  ROOT.CamCore = CamCore;
})();