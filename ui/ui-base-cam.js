/*!
 * @file        ui/ui-base-cam.js
 * @description CAM base UI class - the CAM half on top of BaseAppUI: the 2D renderer and its interaction, Machine Settings with the devices that shape it, the origin fields, layer rebuilds and colours, and zoom across the 2D and 3D views.
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  const decimals = window.CAMConfig.defaults.geometry.decimals.coordinates;

  class BaseCamUI extends BaseAppUI {
    constructor(ctrl) {
      super(ctrl);
      this.renderer = null;
      this._rebuildPending = false;
      this._rebuildQueued = false;
      this.input = null;
      this.toolController = null;
      this.canvasReadout = null;
      this.canvasExporter = null;
      // Origin the offset fields measure from; see bindOriginFields.
      this.committedOrigin = { x: 0, y: 0 };
      this.originFields = null;
      // Resolved custom properties, cleared whenever the theme changes.
      // getComputedStyle forces a style recalc and resolveLayerColor runs
      // once per layer per rebuildLayers.
      this._cssVarCache = new Map();
    }

    /** The renderer and its interaction exist before anything reads them. */
    async init() {
      this.initRenderer();
      this.initViewportInteraction();
      await super.init();
    }

    /** The viz panel's toggles drive the 2D renderer. */
    initViews() {
      this.controls.init(this.renderer);
    }

    /** The idle line counts what the workspace holds. */
    idleStatus() {
      const store = this.core.store;
      if (!store.operations.some(op => op.primitives?.length > 0)) return { key: 'status.ready' };
      const stats = store.getStats();
      return {
        key: 'status.readyStats',
        values: {
          operations: { key: 'status.operationCount', values: { count: stats.operations } },
          primitives: { key: 'status.primitiveCount', values: { count: stats.totalPrimitives } }
        }
      };
    }

    initRenderer() {
      this.renderer = new RendererCore('preview-canvas', this.core);
      this.renderer.setOptions({
        primitiveFilter: (prim, layerType) => this.shouldRenderPrimitive(prim, layerType),
        resolveLayerColor: (layer) => this.resolveLayerColor(layer),
      });
      this.renderer.onRenderOverlay = (ctx, core) => this.renderOverlay(ctx, core);
      const parent = this.renderer.canvas.parentElement;
      if (parent) new ResizeObserver(() => { if (this.renderer.resizeCanvas()) this.renderer.renderNow(); }).observe(parent);

      // A pixel-ratio change with no CSS size change (window moved to another
      // monitor) reaches no observer. The query only matches the current
      // ratio, so it is re-armed with the new one on every change.
      const watchPixelRatio = () => {
        matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => {
          if (this.renderer.resizeCanvas()) this.renderer.renderNow();
          this.ctrl.renderer3D?.requestRender();
          watchPixelRatio();
        }, { once: true });
      };
      watchPixelRatio();
      this.renderer.render();
      this.canvasExporter = new CanvasExporter(this.renderer);
    }

    /** Subclasses override */
    shouldRenderPrimitive(primitive, layerType) {
      return true;
    }

    renderOverlay(ctx, core) {}

    initViewportInteraction() {
      const canvas = document.getElementById('preview-canvas');
      this.canvasReadout = new CanvasReadout(this.renderer);
      this.input = new InputManager(canvas, { readout: this.canvasReadout });
      this.toolController = new ToolController(this.buildToolContext(canvas));
      this.toolController.setInputManager(this.input);
      this.toolController.setDefaultTool(this.createDefaultTool());
      this.input.attach(this.toolController);
      canvas.blur();
      document.body.focus();
    }

    /**
     * Subclasses override to provide app-specific tool context.
     * EasyTrace returns a simple pan/zoom context.
     * EasyShape returns a context with scene/selection awareness.
     */
    buildToolContext(canvas) {
      return {
        renderer: this.renderer,
        canvas,
        canvasReadout: this.canvasReadout,
        requestRender: () => this.renderer?.render()
      };
    }

    createDefaultTool() {
      return new PanZoomTool({ allowedButtons: [0, 1, 2] });
    }

    /**
     * Where each machine-settings category mounts. An app that gives a
     * category its own panel gets it there; everything else goes to
     * #machine-controls. Read by the render and by the visibility pass.
     */
    machineHosts() {
      const hosts = { default: document.getElementById('machine-controls') };
      const stock = document.getElementById('stock-fields');
      if (stock) hosts.stock = stock;
      return hosts;
    }

    /**
     * What a post or laser profile is called on screen. A device that carries
     * a label is a name and shows as written; one without (a common-word
     * entry such as the generic laser profile) is captioned by its picker
     * option, params.<picker>.options.<id>, and a custom one without either
     * shows its id. A maturity level wraps the name.
     * @param {Object|null} desc
     * @param {string} picker postProcessor | activeProfile
     * @returns {string}
     */
    deviceLabel(desc, picker) {
      if (!desc) return '';
      const caption = ['params', picker, 'options', desc.id];
      const name = desc.label != null ? i18n.format(desc.label) : i18n.has(caption) ? i18n.t(caption) : desc.id;
      return desc.maturity ? i18n.t(['devices', 'maturity', desc.maturity, 'label'], { name }) : name;
    }

    postLabel(id) {
      return this.deviceLabel(this.core.gcodeGenerator.getProcessorInfo(id), 'postProcessor');
    }

    laserLabel(id) {
      return this.deviceLabel(this.core.graphicsExporter.getProfileInfo(id), 'activeProfile');
    }

    /**
     * Opens Machine Settings at one row and focuses it.
     * @param {string} id - the row's element id; a field's is set-<path with dashes>
     */
    revealSetting(id) {
      const header = document.querySelector('[data-target="machine-controls"]');
      if (header.getAttribute('aria-expanded') === 'false') header.click();
      // Absent when the picker has a single option: no field is drawn for it.
      document.getElementById(id)?.focus();
    }

    renderMachineSettings() {
      const hosts = this.machineHosts();
      if (!hosts.default) return;
      const ps = this.ctrl.parameterStore;
      const rend = this.ctrl.inputRenderer;
      const gen = this.core.gcodeGenerator;
      const lasers = this.core.graphicsExporter;
      const post = this.core.settings.gcode.postProcessor;
      const postDesc = gen.getProcessorInfo(post);
      // No active profile is legitimate: an app removes every laser.* entry
      // in its profile, and deviceSchema contributes nothing for a null.
      const laserDesc = lasers.getProfileInfo(this.core.settings.laser?.activeProfile);
      // machineSchema applies the app's deltas per entry, so a profile that
      // only overrides `default` keeps the type, category, unit and bounds.
      // A device's own settings are spliced in at the picker that chose it:
      // the Roland model dropdown is a refinement of "which post", and
      // reading it three fields below the start-code textarea makes no sense.
      const schema = {};
      for (const [path, def] of Object.entries(this.core.machineSchema(this.ctrl.appProfile))) {
        schema[path] = def;
        if (path === 'gcode.postProcessor') Object.assign(schema, ps.deviceSchema(postDesc, 'processorSettings', ['router']));
        if (path === 'laser.activeProfile') Object.assign(schema, ps.deviceSchema(laserDesc, 'laserSettings', ['laser']));
      }
      // Option lists a post declares in code are captioned like profile
      // options: params.<setting>.options.<value>.
      const option = (name, value) => ({ value, label: i18n.t(['params', name, 'options', value]) });
      // One picker option per device; a maturity note shows under the
      // picker while that device is selected.
      const device = (d, picker) => ({
        value: d.id,
        label: this.deviceLabel(d, picker),
        note: d.maturity ? { key: ['devices', 'maturity', d.maturity, 'note'] } : null
      });
      const byCustom = d => d.maturity === 'custom' ? 0 : 1;
      const sources = {
        processors: gen.getAllProcessorDescriptors().sort((a, b) => byCustom(a) - byCustom(b)).map(d => device(d, 'postProcessor')),
        laserProfiles: lasers.getAllProfileDescriptors().sort((a, b) => byCustom(a) - byCustom(b)).map(d => device(d, 'activeProfile')),
        tlcModes: postDesc.capabilities.toolLengthComp.map(m => option('toolLengthCompMode', m)),
        rotaryRoutes: postDesc.capabilities.rotary.routes.map(r => option('rotaryRoute', r))
      };
      rend.renderSettingsForm(hosts, schema, {
        sources,
        // A locked setting names the setup that locks it: the active
        // post for a machine setting, its own post for a post's parameter.
        lockedBy: (path) => {
          if (this.core.settingSources[path] !== 'lock') return null;
          const owner = path.startsWith('processorSettings.') ? path.split('.')[1] : post;
          return i18n.format(gen.getProcessorInfo(owner).label);
        },
        categoryTitle: (c) => i18n.t(`categories.${c}`),
        onChange: (name, value, param) => this.onSettingCascade(name, value, param),
      });
      // The tool library has no picker: the post section ends with a row
      // naming it, so a custom library shows where custom posts do.
      const library = this.ctrl.customFiles.sourceOf('toolLibrary', 'library');
      const note = document.createElement('p');
      note.id = 'machine-tool-library';
      note.className = library ? 'field-note' : 'help-text';
      note.tabIndex = -1;
      note.textContent = i18n.t(`devices.inUse.${library ? 'customLibrary' : 'library'}`, {
        kind: { key: 'customFiles.kinds.toolLibrary' },
        file: library,
      });
      const row = document.createElement('div');
      row.className = 'property-field';
      row.dataset.classes = 'router';
      row.append(note);
      hosts.default.querySelector('[data-category="post"]').append(row);
      this.refreshMachineSettings();
    }

    /** The app's operation panel for shared code to refresh; null until the app builds it. */
    get operationPanel() {
      return null;
    }

    /**
     * Visibility and capability gates. Called on all settings edit; that
     * does not change which fields exist, so it never re-renders.
     */
    refreshMachineSettings() {
      const hosts = this.machineHosts();
      if (!hosts.default) return;
      const rend = this.ctrl.inputRenderer;
      const post = this.core.settings.gcode.postProcessor;
      // The pipeline declaration is the truth, not what happens to be
      // loaded: fiber pins isolation and clearing to the laser while the
      // session class stays 'router', so both blocks must show.
      const classes = new Set([this.core.machineClass, ...Object.values(this.core.classByType || {})]);
      for (const op of this.core.operations) classes.add(this.core.machineClassOf(op));
      const gates = this.core.optionGates;
      const visibility = {
        caps: this.core.gcodeGenerator.getProcessorInfo(post).capabilities,
        classes,
        owners: { processorSettings: post, laserSettings: this.core.settings.laser?.activeProfile }
      };
      for (const host of Object.values(hosts)) {
        rend.applyOptionGates(host, gates);
        rend.applyVisibility(host, visibility);
      }
      this.operationPanel?.refresh();
    }

    /**
     * A post switch renders the form again: the new setup brings fields of
     * its own and may default or lock any other. A laser profile brings
     * fields of its own. Any other edit only re-runs the visibility and
     * gate passes. Nothing here names a device.
     */
    onSettingCascade(name, value, param) {
      if (!param.owner && (name === 'postProcessor' || name === 'activeProfile')) {
        this.renderMachineSettings();
        this.rebuildLayers();
        // A laser profile only styles the exported file; a post changes the program.
        if (name === 'postProcessor') this.setStatus(i18n.t('messages.machine.postSwitched', { post: this.postLabel(value) }), 'warning');
        return;
      }
      this.refreshMachineSettings();
    }

    // ────────────────────────────────────────────────────────────────────
    // Origin offset fields (both apps)
    // ────────────────────────────────────────────────────────────────────
    /**
     * Binds two inputs to the pending origin offset: they show the offset
     * from the committed origin, typing previews it, Enter commits it.
     */
    bindOriginFields(xId, yId) {
      const x = document.getElementById(xId);
      const y = document.getElementById(yId);
      if (!x || !y) return;
      const scene = this.core.scene;
      this.originFields = { x, y };
      this.committedOrigin = { ...scene.transform.origin };
      const preview = () => {
        scene.setOrigin(
          this.committedOrigin.x + (parseFloat(x.value) || 0),
          this.committedOrigin.y + (parseFloat(y.value) || 0)
        );
        this.renderer.render();
      };
      for (const input of [x, y]) {
        input.removeAttribute('readonly');
        input.addEventListener('input', preview);
        input.addEventListener('keydown', e => {
          if (e.key !== 'Enter') return;
          preview();
          this.commitOrigin();
        });
      }
      scene.addTransformListener(() => this.syncOriginFields());
      this.syncOriginFields(true);
    }

    /**
     * Writes the pending offset back into the fields. Skips whichever
     * field has focus unless forced: setOrigin fires this on every
     * keystroke through the transform listener, and reformatting mid-edit
     * moves the caret so a second digit can never be typed. A commit
     * forces it, because the field the user just pressed Enter in has to
     * show 0 again.
     */
    syncOriginFields(force = false) {
      if (!this.originFields) return;
      const { x, y } = this.originFields;
      const o = this.core.scene.transform.origin;
      const active = document.activeElement;
      if (force || active !== x) x.value = (o.x - this.committedOrigin.x).toFixed(decimals);
      if (force || active !== y) y.value = (o.y - this.committedOrigin.y).toFixed(decimals);
    }

    /** Makes the current origin the committed one; a null message commits silently. */
    commitOrigin(message = i18n.t('messages.origin.saved')) {
      this.committedOrigin = { ...this.core.scene.transform.origin };
      this.syncOriginFields(true);
      if (message) this.setStatus(message, 'success');
    }

    revertOrigin() {
      this.core.scene.setOrigin(this.committedOrigin.x, this.committedOrigin.y);
      this.syncOriginFields(true);
      this.renderer.render();
      this.setStatus(i18n.t('messages.origin.reset'), 'info');
    }

    /**
     * Viewport controls, shared by the toolbar buttons and the keyboard shortcuts AppController
     * registers. In 3D the camera owns fit and zoom, so those go to BaseAppUI's. No optional
     * chaining past `renderer`: RendererCore declares zoomFit, zoomIn, zoomOut and the readout,
     * and a `?.` here turns a renamed method into a button that silently does nothing.
     */
    zoomFit() {
      if (this.ctrl.renderMode === '3d') return super.zoomFit();
      this.renderer.zoomFit(true);
      this.renderer.render();
      this.canvasReadout.updateZoom();
    }

    zoomIn() {
      if (this.ctrl.renderMode === '3d') return super.zoomIn();
      this.renderer.zoomIn();
      this.renderer.render();
      this.canvasReadout.updateZoom();
    }

    zoomOut() {
      if (this.ctrl.renderMode === '3d') return super.zoomOut();
      this.renderer.zoomOut();
      this.renderer.render();
      this.canvasReadout.updateZoom();
    }

    /**
     * A theme swap invalidates three caches, and only one of them repaints: the CSS memo,
     * RendererCore.colors (its own listener refreshes the values but cannot repaint), and whatever
     * the canvas last painted. Refreshing the renderer palette explicitly rather than relying on
     * its listener keeps this independent of registration order.
     */
    onThemeChanged() {
      this._cssVarCache.clear();
      this.renderer.updateThemeColors();
      this.renderer.render();
    }

    /**
     * Reads a custom property, memoised until the next 'themechange'. Returns `fallback` when the
     * property is undeclared, so callers can pass null to test for declaration.
     */
    readCSSVar(varName, fallback) {
      let value = this._cssVarCache.get(varName);
      if (value === undefined) {
        value = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
        this._cssVarCache.set(varName, value);
      }
      return value || fallback;
    }

    /**
     * A viz box marked data-action="update" changes what the layers hold, so they rebuild;
     * fusion and arc reconstruction also clear the geometry the processor caches.
     */
    async onVizToggle(option, action) {
      if (action !== 'update') return;
      if (option === 'fuseGeometry' || option === 'enableArcReconstruction') {
        this.core.geometryProcessor.clearCachedStates();
      }
      await this.rebuildLayers();
    }

    /**
     * A language change. i18n.setLocale has put every data-i18n text back,
     * over whatever script wrote there since; this renders what script
     * owns: Machine Settings (and the open form after it), the 3D toggle's
     * title, the idle status line and the canvas. Each app adds its own.
     */
    onLocaleChanged() {
      super.onLocaleChanged();
      this.ctrl.sync3DToggleAvailability();
      this.renderer.render();
    }

    /**
     * The one render funnel. Both apps clear, rebuild from their own source
     * of truth, mirror into 3D and repaint - only the middle step differs,
     * and that is collectLayers().
     * Coalesced: a rebuild requested during a rebuild runs once more on the
     * next frame instead of stacking. EasyTrace's fusion path is async and
     * several UI events fire together.
     */
    async rebuildLayers() {
      if (this._rebuildPending) { this._rebuildQueued = true; return; }
      this._rebuildPending = true;
      try {
        this.renderer.clearLayers();
        await this.collectLayers();
        this.renderer.render();
        // The 3D view mirrors these layers and goes stale unless it
        // rebuilds from the same funnel.
        this.ctrl.refresh3D();
        this.afterRebuildLayers();
      } finally {
        this._rebuildPending = false;
        if (this._rebuildQueued) {
          this._rebuildQueued = false;
          requestAnimationFrame(() => this.rebuildLayers());
        }
      }
    }

    /** Per-app layer population. Overridden in both apps. */
    async collectLayers() {}

    /** Per-app post-rebuild UI sync. EasyTrace refreshes origin and stats. */
    afterRebuildLayers() {}

    /**
     * Colour for an operation TYPE, from the theme's operation palette.
     * Returns null when the theme has not mapped that type, so callers
     * can fall through to a role colour.
     */
    resolveOperationColor(opType) {
      if (!opType) return null;
      return this.readCSSVar(`--color-operation-${opType}`, null);
    }

    resolveLayerColor(layer) {
      const isBW = this.renderer?.options?.blackAndWhite;
      if (isBW) return this.readCSSVar('--color-bw-white');
      // Laser fill passes paint the area they burn, not an offset line.
      if (layer.metadata?.strategy === 'filled') return this.readCSSVar('--color-geometry-laser-filled');
      switch (layer.type) {
        case 'offset':
          if (layer.offsetType === 'external') return this.readCSSVar('--color-geometry-offset-external');
          if (layer.offsetType === 'internal') return this.readCSSVar('--color-geometry-offset-internal');
          if (layer.offsetType === 'on') return this.readCSSVar('--color-geometry-offset-on');
          return '#FF0000';
        case 'preview':
          return this.readCSSVar('--color-geometry-preview');
        case 'unassigned':
          return layer.color || this.readCSSVar('--color-text-secondary');
      }
      return null; // signal subclass to handle
    }

    /** Layer rendering order hierarchy across 2D canvas and 3D WebGPU layers */
    getLayerZIndex(type, opts = {}) {
      if (opts.isStock || type === 'stock') return 0;
      const isDrill = opts.operationType === 'drill' || type === 'drill';
      const isCutout = opts.operationType === 'cutout' || type === 'cutout';
      const isStencil = opts.operationType === 'stencil' || type === 'stencil';
      // Toolpath Previews (Highest)
      if (opts.isPreview || type === 'preview') return isDrill ? 950 : isCutout ? 920 : 900;
      // Offsets and Generated Toolpaths
      if (opts.isOffset || type === 'offset') {
        if (isDrill) return 850;
        if (isCutout) return 800;
        if (isStencil) return 300;
        if (opts.isHatch || opts.strategy === 'filled') return 450;
        return 500;
      }
      // Source Geometries
      if (isDrill) return 750; // Drills cut through everything
      if (isCutout) return 100; // Cutout source is the board substrate (sits directly on stock, below everything else)
      if (type === 'fused') return 400;
      if (isStencil) return 250;
      return null; // signal subclass to handle (isolation=200, clearing=200, etc.)
    }
  }

  window.BaseCamUI = BaseCamUI;
})();