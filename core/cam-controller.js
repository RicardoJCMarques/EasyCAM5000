/*!
 * @file        core/cam-controller.js
 * @description CAM controller base class - the CAM half on top of AppController:
 *              operation handlers, post-processors, laser profiles and the tool
 *              library, WASM, pipeline state, the 2D/3D switch, the CAM 3D
 *              preview, export coordination and typed file intake.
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

  // Held in constants: build.js embeds the setups and laser profiles in
  // dist and deletes the files.
  const SETUPS_URL = '../export/processors/';
  const LASER_PROFILES_URL = '../export/profiles/';

  // `embedded`: build.js's table keyed by id in dist, null in source.
  async function loadShipped(embedded, baseUrl, id) {
    if (embedded) {
      if (!Object.hasOwn(embedded, id)) throw new Error(`[Controller] '${id}' is not embedded in this build`);
      return embedded[id];
    }
    const response = await fetch(`${baseUrl}${id}.json`);
    if (!response.ok) throw new Error(`[Controller] ${baseUrl}${id}.json: HTTP ${response.status}`);
    return response.json();
  }

  class CamController extends AppController {
    constructor() {
      super();
      this.registry = null;
      this.initState.wasmReady = false;
      this._refresh3DQueued = false;
      this._hasFitted3DOnce = false;
      this._renderMode = '2d';
      this._modeSwitching = false;
    }

    // ────────────────────────────────────────────────────────────────────
    // Initialization Hooks
    // ────────────────────────────────────────────────────────────────────

    createCore(hooks) {
      return new CamCore(hooks);
    }

    /** The job's modals beside the shared ones. EasyTrace adds its laser choice. */
    modalTable() {
      return {
        ...super.modalTable(),
        welcome: {
          id: 'welcome-modal',
          view: CamWelcomeView,
          hashOpen: true,
          onDismiss: 'quickstart'
        },
        quickstart: {
          id: 'quickstart-modal',
          view: QuickstartView,
          hashable: true,
          hashOpen: true,
          skippable: true
        },
        exportManager: { id: 'exporter-manager-modal', view: ExportManagerView },
        drillTooling: { id: 'drill-tooling-modal', view: DrillToolingView }
      };
    }

    async loadProfile(embeddedVarName, fetchPath) {
      const data = await super.loadProfile(embeddedVarName, fetchPath);
      if (!data) return null;
      this.registry = new OperationRegistry(data);
      if (D.debug.enabled) this.registry.validate(); // Keep behind D.debug.enabled to avoid spam
      this.core.setRegistry(this.registry);
      return data;
    }

    /** Engine services live on the core; the UI reaches them through it. */
    async onProfileReady() {
      const toolLibrary = new ToolLibrary();
      toolLibrary.registry = this.registry;
      await toolLibrary.init();
      this.core.toolLibrary = toolLibrary;
      await this.initPostProcessors();
      await this.initGraphicsExporter();
      this.registerHandlers();
    }

    customFileHooks() {
      return {
        ...super.customFileHooks(),
        // A library swap marks the operations whose tools it changed.
        onToolLibraryChange: (previous) => this.invalidateToolChanges(previous),
      };
    }

    /** Restores the machine class the session was left in before any panel renders against it. */
    onSettingsReady() {
      const saved = this.core.settings.pipeline;
      if (saved.machineClass) this.core.setMachineClass(saved.machineClass, saved.classByType);
    }

    async onUIReady() {
      let wasmReady = false;
      try {
        this.debug('Loading Clipper2 WASM modules...');
        wasmReady = !!(await this.core.initializeProcessors());
        if (wasmReady) this.debug('Clipper2 WASM modules loaded successfully');
      } catch (error) {
        console.error('WASM initialization error:', error);
      }
      this.initState.wasmReady = wasmReady;
      if (!wasmReady) {
        console.warn('WASM modules failed - running in fallback mode');
        this.ui.setStatus(i18n.t('status.wasmFailed'), 'warning');
      }
    }

    /** The live viewport is whichever surface the render mode shows. */
    focusZones() {
      const viewportId = this.renderMode === '3d' ? 'viewport-3d' : 'preview-canvas';
      return ['cam-toolbar', 'sidebar-left', viewportId, 'sidebar-right'];
    }

    on3DThemeChanged() {
      this.refresh3D();
    }

    /** Subclasses register PARSERS here, then call super. */
    registerHandlers() {
      this.registerHandlersFromRegistry();
    }

    /**
     * Instantiates every handler the profile declares, by class name off
     * `window`. `optionalHandler` marks a type whose script the page does
     * not load yet (EasyShape's `pattern` stub), so its missing class is
     * silent; any other missing class is an error.
     */
    registerHandlersFromRegistry() {
      if (!this.registry) return;
      const register = (key, className, optional) => {
        const Ctor = window[className];
        if (typeof Ctor === 'undefined') {
          if (!optional) console.error(`[Controller] Handler class '${className}' for '${key}' not loaded`);
          return;
        }
        this.core.registerHandler(key, new Ctor(this.core));
      };
      for (const type of this.registry.handlerTypes()) {
        register(type, this.registry.handlerFor(type), this.registry.isHandlerOptional(type));
      }
      for (const [key, className] of Object.entries(this.registry.auxHandlers())) {
        register(key, className, false);
      }
    }

    // ────────────────────────────────────────────────────────────────────
    // 3D Viewport
    // ────────────────────────────────────────────────────────────────────

    get renderMode() { return this._renderMode || '2d'; }

    async enter3DMode() {
      const container = document.getElementById('viewport-3d');
      const shell = document.querySelector('.canvas-container');
      if (!container || !shell) {
        this.ui.setStatus(i18n.t('messages.view.no3dContainer'), 'error');
        return;
      }
      // Hiding an element that holds the active element sends focus to
      // <body>, so read it before the swap. Focus only moves when it was
      // already in the viewport being swapped out.
      const canvas = document.getElementById('preview-canvas');
      const hadFocus = !!canvas && document.activeElement === canvas;
      shell.dataset.renderMode = '3d';
      container.hidden = false;
      this._renderMode = '3d';
      this.ui.renderer.setSuspended(true);
      try {
        this._refresh3DQueued = false;
        const view = await this.open3DPreview(container);
        // The user left 3D while the first mount was in flight.
        if (this._renderMode !== '3d') return;
        // Content, framing, then the loop: the first frame drawn is
        // the finished scene at the container's real size.
        this.render3D();
        if (!this._hasFitted3DOnce) {
          view.fitToContent();
          this._hasFitted3DOnce = true;
        }
        view.setActive(true);
        if (hadFocus) container.focus();
        const btn3D = document.getElementById('btn-toggle-3d');
        if (btn3D) {
          btn3D.classList.add('active');
          btn3D.querySelector('use')?.setAttribute('href', '#icon-view-2d');
          this.sync3DToggleAvailability();
        }
        this.ui.setStatus(i18n.t('messages.view.view3dActive'), 'info');
      } catch (err) {
        console.error('3D preview failed:', err);
        this.ui.setStatus(i18n.t('messages.view.view3dFailed', { error: err }), 'error');
        this.exit3DMode();
      }
    }

    exit3DMode() {
      const container = document.getElementById('viewport-3d');
      const hadFocus = !!container && container.contains(document.activeElement);
      this.renderer3D?.setActive(false);
      const shell = document.querySelector('.canvas-container');
      if (container) container.hidden = true;
      if (shell) delete shell.dataset.renderMode;
      this._renderMode = '2d';
      const btn3D = document.getElementById('btn-toggle-3d');
      if (btn3D) {
        btn3D.classList.remove('active');
        btn3D.querySelector('use')?.setAttribute('href', '#icon-view-3d');
        this.sync3DToggleAvailability();
      }
      this.ui.renderer.setSuspended(false);
      // EasyTrace has no renderAll; its canvas repaints through the renderer.
      if (this.ui.renderAll) this.ui.renderAll();
      else this.ui.renderer?.render();
      if (hadFocus) document.getElementById('preview-canvas')?.focus();
    }

    /**
     * Whether a 2D canvas view is meaningful. A scene of nothing but
     * meshes has no 2D drawing, so offering the swap only produces an
     * empty canvas the user then has to undo.
     */
    has2DContent() { return true; }

    /** Reflects has2DContent on the toolbar button. */
    sync3DToggleAvailability() {
      const btn = document.getElementById('btn-toggle-3d');
      if (!btn) return;
      const locked = !this.has2DContent();
      btn.disabled = locked && this.renderMode === '3d';
      btn.title = i18n.t(btn.disabled ? 'app.toolbar.toggle3dLocked' : 'app.toolbar.toggle3dTip');
    }

    /**
     * Guarded because enter3DMode awaits a dynamic import: a second
     * toggle mid-load would exit while the first entry is still in
     * flight, leaving refresh3D skipped and the status line claiming
     * 3D over a 2D canvas.
     */
    async toggle3DMode() {
      if (this._modeSwitching) return;
      if (this.renderMode === '3d' && !this.has2DContent()) {
        this.ui.setStatus(i18n.t('messages.view.only3d'), 'info');
        return;
      }
      this._modeSwitching = true;
      try {
        if (this.renderMode === '3d') this.exit3DMode();
        else await this.enter3DMode();
      } finally {
        this._modeSwitching = false;
      }
    }

    /**
     * The viewport follows the SELECTED NODE, in one direction only: a 3D
     * artifact pulls the view into 3D, nothing pushes it back out. Render
     * mode belongs to the session, not the node, so F2 and has2DContent
     * stay the only ways back.
     * @param {?string} artifact 'offsets' | 'preview' | 'toolpath' | null
     * @param {?Object} operation the operation the node belongs to
     */
    async setViewportForNode(artifact, operation = null) {
      const dimension = operation ? this.registry?.dimensionFor(operation.type, this.core.machineClassOf(operation)) : null;
      const want3D = 'toolpath' === artifact || '3d' === dimension;
      if (want3D) {
        if ('3d' !== this.renderMode) {
          await this.enter3DMode();
        } else {
          this.refresh3D();
        }
      } else if ('3d' === this.renderMode) {
        this.refresh3D();
      }
    }

    /**
     * 3D refresh is a SCHEDULER plus one renderer. Generation touches layers,
     * viewport and toolpaths in the same turn, so coalescing is the default;
     * `immediate` exists for callers that read the scene back in the same tick
     * (entering 3D fits the camera to content that would not exist yet).
     */
    refresh3D(immediate = false) {
      if (immediate) {
        this._refresh3DQueued = false;
        this.render3D();
        return;
      }
      if (this._refresh3DQueued) return;
      this._refresh3DQueued = true;
      requestAnimationFrame(() => {
        this._refresh3DQueued = false;
        this.render3D();
      });
    }

    /**
     * App-specific model drawing goes through refresh3DModel. The focus decides the rest
     * (get3DFocus): the Cartesian scene draws the slab and the flat layers and toolpaths,
     * the radial one only what wraps about the rotary axis - each result in the frame it
     * is cut in.
     */
    render3D() {
      if (this.renderMode !== '3d' || !this.renderer3D) return;
      const view = this.renderer3D;
      const focus = this.get3DFocus();
      const frameAxis = focus.axis;
      const radial = frameAxis !== null;
      // Same matrix GeometryTranslator stamps into every plan.
      const machineMatrix = this.core.pipelineContext.getTransforms().machineMatrix;
      const w2m = p => TransformMath.applyToPoint(machineMatrix, p);
      const box = radial ? null : this.get3DStockBox(w2m);
      // The model and the 2D mirror sit on the cut surface; the stock box
      // can extend past it by Fit's margin.
      const topZ = box ? box.surfaceZ : 0;
      this.refresh3DModel({ view, w2m, machineMatrix, topZ, frameAxis, focus });
      if (box) view.stock.setStock(box);
      else view.stock.removeStock();
      const defs = [];
      for (const [name, layer] of this.ui.renderer.layers) {
        if (layer.visible === false || layer.isStock) continue;
        if (!layer.primitives || layer.primitives.length === 0) continue;
        // Rotary results are chains the mirror wraps about the axis; every other
        // layer - a rotary source too - is a flat footprint.
        if ((layer.operationType === 'rotary' && layer.role !== 'source') !== radial) continue;
        const solidWidth = (layer.type === 'preview' && layer.metadata?.toolDiameter) || 0;
        const op = layer.operationId
          ? this.core.store.getOperation(layer.operationId)
          : layer.name?.startsWith('source_') ? this.core.store.getOperation(layer.name.slice(7)) : null;
        const primitives3d = this.layerPrimitives3D(layer, op);
        defs.push({
          name,
          primitives: primitives3d,
          transform: layer.transform || null,
          zIndex: layer.zIndex || 0,
          solidWidth,
          isOffset: layer.type === 'offset' || layer.isOffset === true,
          operationType: layer.operationType || layer.type || null,
          role: layer.role || null,
          machineClass: op ? this.core.machineClassOf(op) : this.core.machineClassForType(layer.operationType || layer.type),
          metadata: layer.metadata || null,
          color: this.ui.resolveLayerColor(layer)
        });
      }
      // The 2D renderer's resolved theme colours, so status and drill marks
      // match the canvas.
      const colors = this.ui.renderer.colors;
      view.geometry.setLayers(defs, {
        baseZ: topZ,
        worldToMachine: w2m,
        palette: {
          good: colors.primitives.peckMarkGood,
          warn: colors.primitives.peckMarkWarn,
          error: colors.primitives.peckMarkError,
          slow: colors.primitives.peckMarkSlow,
          mark: colors.bw.white
        }
      });
      const plans = [];
      for (const [opId, entry] of this.core.toolpaths) {
        if (!entry?.plans?.length) continue;
        // The same split for toolpaths: a developed or indexed batch wraps about the axis.
        if (entry.plans.some(p => p.metadata?.developedSpace === true || p.metadata?.indexedApothem != null) !== radial) continue;
        const vis = this.core.store.getOperation(opId)?.layerVisibility;
        if (vis?.generated !== false && vis?.toolpath !== false) plans.push(...entry.plans);
      }
      view.setPlans(plans);
      view.setFrameAxis(frameAxis);
    }

    /**
     * @param {function} w2m world → machine point map
     * @returns {?{width, depth, thickness, topZ, surfaceZ, centerX, centerY, matrix}}
     * topZ and thickness describe the drawn box; surfaceZ is the cut
     * surface the model and the 2D mirror sit on.
     */
    get3DStockBox(w2m) {
      return null;
    }

    /**
     * The stock the 3D view draws, as an exported program's stock record gives
     * it: the box's bounds in the machine frame, in mm, or null when the app
     * draws none.
     * @returns {?{minX: number, maxX: number, minY: number, maxY: number, minZ: number, maxZ: number}}
     */
    exportStock() {
      const box = this.get3DStockBox();
      if (!box) return null;
      const { minX, maxX, minY, maxY } = TransformMath.transformBounds(box.matrix, {
        minX: box.centerX - box.width / 2,
        maxX: box.centerX + box.width / 2,
        minY: box.centerY - box.depth / 2,
        maxY: box.centerY + box.depth / 2
      });
      return { minX, maxX, minY, maxY, minZ: box.topZ - box.thickness, maxZ: box.topZ };
    }

    /**
     * App-specific model drawing (meshes, rotary/indexed blanks), in the frame
     * ctx.frameAxis names.
     * @param {{view, w2m, machineMatrix, topZ, frameAxis, focus}} ctx
     */
    refresh3DModel(ctx) { }

    /** Hook: the primitives the 3D mirror draws for one 2D layer. */
    layerPrimitives3D(layer, op) {
      return layer.primitives;
    }

    /**
     * Hook: what the 3D view is about. `axis` is the machine rotary axis ('x' | 'y') of the
     * radial scene while a rotary operation is in focus, null for the Cartesian one.
     * @returns {{op: ?Object, nodeId: ?string, axis: ?string, paramsId: ?string}}
     */
    get3DFocus() {
      return { op: null, nodeId: null, axis: null, paramsId: null };
    }

    // ────────────────────────────────────────────────────────────────────
    // Shared Shortcut Registration
    // ────────────────────────────────────────────────────────────────────

    registerSharedShortcuts() {
      this.shortcutManager.registerActions({
        toggle3D: () => this.toggle3DMode(),
        toggleWireframe: () => {
          const t = document.getElementById('show-wireframe');
          if (!t) return;
          t.checked = !t.checked;
          t.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
      super.registerSharedShortcuts();
    }

    /** Hook: puts keyboard focus back on the app's tree after a sidebar action or Escape. */
    returnFocusToTree() {}

    // ────────────────────────────────────────────────────────────────────
    // Core Initialization
    // ────────────────────────────────────────────────────────────────────

    /**
     * The shipped setups, in constants.setups order - the order Machine
     * Settings lists them: embedded by build.js in dist, fetched one file
     * each in source. Without them there is no G-code, so a failure stops
     * the start.
     */
    async initPostProcessors() {
      const generator = new GCodeGenerator(D.gcode, this.core, i18n);
      this.core.gcodeGenerator = generator;
      const embedded = typeof EMBEDDED_SETUPS !== 'undefined' ? EMBEDDED_SETUPS : null;
      const setups = await Promise.all(C.setups.map(id => loadShipped(embedded, SETUPS_URL, id)));
      for (const setup of setups) generator.register(setup);
    }

    /**
     * The shipped laser profiles, in constants.laserProfiles order: embedded
     * by build.js in dist, fetched one file each in source.
     */
    async initGraphicsExporter() {
      const exporter = new GraphicsExporter(i18n);
      this.core.graphicsExporter = exporter;
      const embedded = typeof EMBEDDED_LASER_PROFILES !== 'undefined' ? EMBEDDED_LASER_PROFILES : null;
      const profiles = await Promise.all(C.laserProfiles.map(id => loadShipped(embedded, LASER_PROFILES_URL, id)));
      for (const profile of profiles) exporter.registerProfile(profile);
    }

    // ────────────────────────────────────────────────────────────────────
    // Pipeline State
    // ────────────────────────────────────────────────────────────────────

    /**
     * @param {string} machineClass - 'router' | 'laser'
     * @param {Object} [opts]
     * @param {Object} [opts.classByType] - per-type class overrides
     */
    setMachineClass(machineClass, opts = {}) {
      const state = { machineClass, classByType: opts.classByType || null };
      this.core.setSetting('pipeline.machineClass', state.machineClass);
      this.core.setSetting('pipeline.classByType', state.classByType);
      this.core.setMachineClass(machineClass, state.classByType);
      this.ui.refreshMachineSettings();
      return state;
    }

    /** The pipeline commit behind the laser-config cards. */
    applyPipelineChoice(choice) {
      // Copper goes to the laser, holes and outline to the mill.
      // Per-operation stamps come from this at createOperation.
      if (choice === 'fiber') {
        this.setMachineClass('router', { classByType: { isolation: 'laser', clearing: 'laser' } });
      } else {
        this.setMachineClass('laser');
      }
    }

    // ────────────────────────────────────────────────────────────────────
    // Export Coordination
    // ────────────────────────────────────────────────────────────────────

    /** The one way into the Export Manager: toolbar and every output stage. */
    openExportManager() {
      // prepareExport may reload saved state, so an edit still inside
      // propertyDebounce is saved first.
      this.ui.operationPanel.saveCurrentState();
      const operations = this.core.operations.filter(op => this.core.store.isExportReady(op));
      if (operations.length === 0) {
        this.ui.setStatus(i18n.t('messages.export.noneReady'), 'warning');
        return;
      }
      this.prepareExport(operations);
      this.modalManager.showModal('exportManager', { operations });
    }

    /** Hook: runs before the Export Manager reads the operations' parameters. */
    prepareExport(operations) {}

    /** Per-operation plans, for the toolpath stage and the 3D view. */
    async computeToolpaths(operationId, options = {}) {
      return this.core.computeToolpaths(operationId, this.parameterStore, options);
    }

    /**
     * Generates every planned file on the engine, then delivers them - one
     * by one, or as a single .zip when the intent asks for it and there is
     * more than one. Delivery is a browser fact, which is why this half is
     * not on CamCore.
     * @returns {Promise<{success: boolean, message: string,
     *  failures: Array<{filename: string, reason: Object|string}>}>}
     */
    async executeExports(intent) {
      const { plan, files, failures } = await this.core.buildExportFiles(intent, this.parameterStore);
      const skipped = failures.map(f => i18n.t('messages.export.skippedFile', { file: f.filename, reason: f.reason }));
      if (files.length === 0) {
        return {
          success: false,
          failures,
          message: skipped.length ? i18n.t('messages.export.nothingExported', { files: skipped }) : i18n.t('messages.export.noFiles')
        };
      }
      const archiveName = intent.zip && files.length > 1 ? `${plan.baseName}.zip` : null;
      await this.deliverFiles(files, archiveName);
      const written = archiveName
        ? i18n.t('messages.export.archive', { name: archiveName, count: files.length })
        : files.length === 1 ? files[0].filename : i18n.t('messages.export.fileCount', { count: files.length });
      return {
        success: true,
        failures,
        message: skipped.length
          ? i18n.t('messages.export.exportedSkipped', { written, skipped })
          : i18n.t('messages.export.exported', { written })
      };
    }

    // ────────────────────────────────────────────────────────────────────
    // File Intake
    // ────────────────────────────────────────────────────────────────────

    /**
     * The operation type a file loads as, or null when the app cannot
     * load it: by default the first profile type that declares its
     * extension.
     * @param {File} file
     * @returns {?string}
     */
    routeFile(file) {
      return this.registry.typeForExtension(this.core.ingest.getFileExtension(file.name));
    }

    /**
     * The file picker. Untyped, it takes what a drop takes; typed (an
     * EasyTrace category row), it offers that type's extensions and loads
     * every pick as that type.
     * @param {?string} [type]
     */
    openFilePicker(type = null) {
      const input = document.getElementById('file-input-hidden');
      input.accept = type ? this.registry.acceptFor(type) : [...this.registry.extensions(), '.json', '.zip'].join(',');
      input.onchange = () => {
        const files = [...input.files];
        input.value = '';
        if (type) this.ingestFiles(files, () => type);
        else this.ingestFiles(files);
      };
      input.click();
    }

    /**
     * Marks for regeneration every operation whose tool - or a multi-tool drill row's - a
     * tool library swap removed or changed: its geometry was cut for a tool the library no
     * longer describes.
     * @param {Map<string, Object>} previous - the replaced library's tools by id
     * @returns {number} how many it marked
     */
    invalidateToolChanges(previous) {
      const library = this.core.toolLibrary;
      const changed = (id) => !!id && JSON.stringify(previous.get(id)) !== JSON.stringify(library.getTool(id));
      let count = 0;
      for (const op of this.core.operations) {
        const ids = [this.parameterStore.getAllParameters(op.id).tool];
        for (const row of Object.values(op.drillTable?.rows || {})) ids.push(row.toolId);
        const tool = ids.find(changed);
        if (!tool) continue;
        const reason = { key: 'messages.operations.toolChanged', values: { tool } };
        if (!this.core.store.invalidateOperationState(op.id, reason)) continue;
        this.ui.operationPanel?.onInvalidated(op);
        count++;
      }
      if (count > 0) {
        this.ui.rebuildLayers();
        this.refresh3D();
      }
      return count;
    }

    /** The extensions the profile's operation types declare, custom files and zips. */
    intakeExtensions() {
      return [...this.registry.extensions(), '.json', '.zip'];
    }

    /** A loaded batch is framed again in 3D too. */
    afterIngest() {
      this._hasFitted3DOnce = false;
      super.afterIngest();
    }

    // ────────────────────────────────────────────────────────────────────
    // UI Wiring
    // ────────────────────────────────────────────────────────────────────

    /** The shared events, and the CAM toolbar's 2D/3D switch and exports. */
    bindSharedEvents() {
      super.bindSharedEvents();
      window.addEventListener('settingschange', () => this.refresh3D());
      this.core.scene.addTransformListener(() => this.refresh3D());
      const onClick = (id, handler) => document.getElementById(id)?.addEventListener('click', handler);
      onClick('btn-toggle-3d', () => this.toggle3DMode());
      onClick('toolbar-export-manager', () => {
        this.closeDropdown();
        this.openExportManager();
      });
      onClick('toolbar-export-canvas', () => {
        this.closeDropdown();
        try {
          const svg = this.ui.canvasExporter.buildCanvasSVG();
          if (!svg) {
            this.ui.setStatus(i18n.t('messages.view.canvasEmpty'), 'warning');
            return;
          }
          this.triggerDownload(new Blob([svg], { type: 'image/svg+xml' }), 'EasyCAM5000-CanvasContents.svg');
          this.ui.setStatus(i18n.t('messages.view.canvasExported'), 'success');
        } catch (error) {
          console.error('Canvas export error:', error);
          this.ui.setStatus(i18n.t('messages.view.canvasFailed', { error }), 'error');
        }
      });
    }

    // ────────────────────────────────────────────────────────────────────
    // Debug & Stats
    // ────────────────────────────────────────────────────────────────────

    getStats() {
      return {
        initialization: this.initState,
        core: this.core?.store?.getStats() ?? null,
        renderer: {
          hasRenderer: !!this.ui?.renderer,
          layerCount: this.ui?.renderer?.layers?.size || 0
        }
      };
    }
  }

  ROOT.CamController = CamController;
})();