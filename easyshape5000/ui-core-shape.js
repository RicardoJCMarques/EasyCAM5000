/*!
 * @file        easyshape5000/ui-core-shape.js
 * @description EasyShape5000 UI orchestrator. extends BaseCamUI for shared
 *              renderer, viewport, status, controls, and theme logic.
 *              Adds shape-specific panels, layers, overlays, and transforms.
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  class EasyShapeUI extends BaseCamUI {
    constructor(ctrl) {
      super(ctrl);
      this.shapeOperationPanel = null;
      this.navScenePanel = null;
      this.opsPanel = null;
      this.vizFilters = { generated: true, preview: true };
      this.panelState = 'no-svg'; // mirrors #right-panel's data-right-panel-state - see setPanelState
      this.activeOpType = null; // the op type a fresh selection is offered under - see setActiveTab
    }

    get operationPanel() {
      return this.shapeOperationPanel;
    }

    // ────────────────────────────────────────────────────────────────────
    // Initialization
    // ────────────────────────────────────────────────────────────────────

    /**
     * The scene tree, the operations list and its tabs, the operation panel, the viz filters,
     * the transform fields and the stock panel.
     */
    initViews() {
      super.initViews();
      this.initTreePanel();
      this.initOperationsPanel();
      this.initOpTypeTabs();
      this.initShapeOperationPanel();
      this.initVizFilters();
      this.setupTransformFields();
      const ctrl = this.ctrl;
      ctrl.selection.addChangeListener(() => this.onSelectionChanged());
      // Stock: the origin fields and buttons, and Fit to Object
      this.bindOriginFields('stock-x-offset', 'stock-y-offset');
      const onClick = (id, fn) => document.getElementById(id)?.addEventListener('click', fn);
      onClick('apply-stock', () => this.commitOrigin());
      onClick('reset-stock', () => this.revertOrigin());
      onClick('stock-center-btn', () => ctrl.placeOrigin('center'));
      onClick('stock-bottom-left-btn', () => ctrl.placeOrigin('bottom-left'));
      onClick('stock-fit-btn', () => ctrl.fitStock());
    }

    // ────────────────────────────────────────────────────────────────────
    // BaseAppUI Overrides
    // ────────────────────────────────────────────────────────────────────

    buildToolContext(canvas) {
      const ctrl = this.ctrl;
      return {
        scene: ctrl.scene,
        selection: ctrl.selection,
        renderer: this.renderer,
        canvas,
        canvasReadout: this.canvasReadout,
        requestRender: () => this.renderer?.render(),
        onCommit: () => this.renderAll(),
        getTopLevelIds: (ids) => ctrl.getTopLevelActionableIds(ids),
        isNodeVisible: (idOrNode) => {
          const n = typeof idOrNode === 'string' ? ctrl.scene.findNode(idOrNode) : idOrNode;
          return n ? n.isVisible : false;
        },
        canMutateNode: (idOrNode) => {
          const n = typeof idOrNode === 'string' ? ctrl.scene.findNode(idOrNode) : idOrNode;
          return ctrl.canMutateNode(n);
        },
        commitTranslate: (ids, dx, dy) => {
          if (!ids?.length || (dx === 0 && dy === 0)) return;
          const topLevel = ctrl.getTopLevelActionableIds(ids);
          if (topLevel.length === 0) return;
          ctrl.history.record(new TranslateCommand(topLevel, dx, dy));
          ctrl.afterMutation();
        },
        syncInspector: () => this.syncTransformFromSelection(),
        createPanZoomTool: () => new PanZoomTool({ allowedButtons: [1, 2], cursor: 'grabbing' })
      };
    }

    createDefaultTool() {
      return new SelectMoveTool();
    }

    // REVIEW - Some consistency is getting lost between EasyShape5000 and EasyTrace5000, double check all these methods maintain some relational predictability to how they work.
    resolveLayerColor(layer) {
      const isBW = this.renderer?.options?.blackAndWhite;
      if (isBW) return this.readCSSVar('--color-bw-white', '#ffffff');

      const opType = layer.operationType;

      // Source outlines resolve from the SOURCE palette, never the
      // operation palette. EasyShape paints a bucket's offsets and
      // preview in the operation colour, so a source layer sharing that
      // token renders the shape and the toolpath generated off it in one
      // indistinguishable colour - and it does so at ASSIGNMENT, which is
      // why it reads as "when the bucket generates".
      // A theme declaring --color-geometry-source-<op> gets a per-op
      // source tint; one that does not falls back to the plain source
      // colour, which is the assignment-blind behaviour.
      if (layer.role === 'source') {
          return (opType && this.readCSSVar(`--color-geometry-source-${opType}`, null))
            || layer.color
            || this.readCSSVar('--color-geometry-source-unassigned', '#228b9d');
      }

      // Operation type wins for every other layer that carries one:
      // EasyShape paints offsets and preview in that operation's colour
      // rather than the shared offset/preview roles the base provides.
      if (opType === 'unassigned') {
        return layer.color || this.readCSSVar('--color-geometry-source-unassigned', '#228b9d');
      }
      const opColor = this.resolveOperationColor(opType);
      if (opColor) return opColor;

      const base = super.resolveLayerColor(layer);
      if (base !== null) return base;

      return layer.color || this.readCSSVar('--color-text-secondary', '#a0a0a0');
    }

    getLayerZIndex(type, opts = {}) {
      const base = super.getLayerZIndex(type, opts);
      if (base !== null) return base;

      switch (type) {
        case 'unassigned': return 100;
        case 'profile':    return 110;
        case 'pocket':     return 120;
        case 'engrave':    return 130;
        case 'vcarve':     return 140;
        case 'relief':     return 150;
        case 'rotary':     return 160;
        case 'pattern':    return 170;
        default:           return 250;
      }
    }

    renderOverlay(ctx, core) {
      this.renderSelectionHighlights(ctx, core);
      if (!this.toolController) return;
      const state = this.toolController.getOverlayState();
      const fc = core.frameCache;
      const uiScale = core.devicePixelRatio || 1;

      const selSize = this.ctrl.selection.size();
      const showAggregateBbox = selSize > 1 || (selSize === 1 && (() => {
        const id = this.ctrl.selection.anchor();
        const n = id ? this.ctrl.scene.findNode(id) : null;
        return n && n.kind === 'group';
      })());

      if (showAggregateBbox) {
        const b = this.ctrl.scene.getSelectionWorldBounds();
        if (b) {
          ctx.save();
          ctx.strokeStyle = this.readCSSVar('--color-interaction-group-bounds', '#22d3ee');
          ctx.lineWidth = (1.5 * uiScale) * fc.invScale;
          ctx.setLineDash([4 * fc.invScale, 4 * fc.invScale]);
          ctx.strokeRect(b.minX, b.minY, b.maxX - b.minX, b.maxY - b.minY);
          ctx.restore();
        }
      }

      if (state?.marqueeRect) {
        const r = state.marqueeRect;
        ctx.save();
        ctx.fillStyle = this.readCSSVar('--color-interaction-marquee-fill', '#112240');
        ctx.strokeStyle = this.readCSSVar('--color-interaction-marquee-stroke', '#3b82f6');
        ctx.lineWidth = (1 * uiScale) * fc.invScale;
        ctx.setLineDash([5 * fc.invScale, 5 * fc.invScale]);
        ctx.globalAlpha = 0.2;
        ctx.fillRect(r.minX, r.minY, r.maxX - r.minX, r.maxY - r.minY);
        ctx.globalAlpha = 1.0;
        ctx.strokeRect(r.minX, r.minY, r.maxX - r.minX, r.maxY - r.minY);
        ctx.restore();
      }
    }

    // ────────────────────────────────────────────────────────────────────
    // Panel Initialization
    // ────────────────────────────────────────────────────────────────────

    initTreePanel() {
      this.navScenePanel = new NavScenePanel(this);
      this.navScenePanel.init('scene-tree-list', this.ctrl.scene);

      this.navScenePanel.on('select', ({ id, shiftKey, ctrlKey }) => {
        const sel = this.ctrl.selection;
        if (shiftKey) sel.toggle(id);
        else if (ctrlKey) sel.add(id);
        else sel.replace([id]);
      });

      this.navScenePanel.on('action', ({ id, action }) => {
        switch (action) {
          case 'lock': this.ctrl.toggleNodeFlag(id, 'locked'); break;
          case 'visibility': this.ctrl.toggleNodeFlag(id, 'visible'); break;
          case 'delete': this.ctrl.deleteShapes([id]); break;
        }
      });

      this.navScenePanel.on('warn', (msg) => this.setStatus(msg, 'warning'));

      this.navScenePanel.on('toolbar', (action) => {
        switch (action) {
          case 'add': this.ctrl.openFilePicker(); break;
          case 'group': this.ctrl.groupSelection(); break;
          case 'ungroup': this.ctrl.ungroupSelection(); break;
          case 'lock': this.ctrl.toggleNodeFlag(this.ctrl.selection.toArray()[0], 'locked'); break;
          case 'visibility': this.ctrl.toggleNodeFlag(this.ctrl.selection.toArray()[0], 'visible'); break;
          case 'delete': this.ctrl.deleteShapes(this.ctrl.getTopLevelActionableIds()); break;
        }
      });
    }

    initOperationsPanel() {
      this.opsPanel = new NavOperationsPanel();
      this.opsPanel.init('operations-bucket-list', this.ctrl.scene, opType =>
        this.ctrl.parameterStore.getArtifacts(opType, this.core.machineClassForType(opType))
      );
      this.opsPanel.on('select', ({ bucketId, stage }) => {
        const bucket = this.opsPanel.getBucket(bucketId);
        if (!bucket) return;
        // Load appropriate stage in right panel
        this.setPanelState('bucket-stage');
        const container = document.getElementById('operation-form-container');
        const operation = this.ctrl.core.store.getOperation(bucket.id);
        this.ctrl.setViewportForNode(stage === 'geometry' ? null : stage, operation);
        if (container && this.shapeOperationPanel) this.shapeOperationPanel.showBucketStage(container, bucket, stage);
        // A rotary bucket puts the radial offsets in the transform grid.
        this.syncTransformFromSelection();
      });
      this.opsPanel.on('action', ({ bucketId, action, stage }) => {
        if ('visibility' === action) {
          this.opsPanel.toggleArtifactVisibility(bucketId, stage, this.ctrl.core);
          this.rebuildLayers();
          return;
        }
        if ('delete' === action) {
          const bucket = this.opsPanel.buckets.get(bucketId);
          this.ctrl.confirmDestructive(
            i18n.t('dialogs.deleteOperation.title'),
            i18n.t('dialogs.deleteOperation.shape', { name: bucket?.label || i18n.t('dialogs.deleteOperation.unnamed') }),
            () => this.ctrl.history.executeAndRecord(new RemoveBucketsCommand([bucketId]))
          );
        } else if (action === 'delete-stage') {
          this.opsPanel.clearBucketStage(bucketId, stage, this.ctrl.core);
          // If the bucket has no offsets and no preview objects just delete it
          const bucket = this.opsPanel.getBucket(bucketId);
          const bucketType = bucket?.type;
          const artifacts = bucketType
            ? this.ctrl.parameterStore.getArtifacts(bucketType, this.core.machineClassForType(bucketType))
            : [];
          const idx = artifacts.indexOf(stage);
          const prevStage = idx > 0 ? artifacts[idx - 1] : 'geometry';
          if (bucket && !bucket.hasOffsets && !bucket.hasPreview) {
            const bucket = this.opsPanel.buckets.get(bucketId);
            this.ctrl.confirmDestructive(
              i18n.t('dialogs.deleteOperation.title'),
              i18n.t('dialogs.deleteOperation.shape', { name: bucket?.label || i18n.t('dialogs.deleteOperation.unnamed') }),
              () => this.ctrl.history.executeAndRecord(new RemoveBucketsCommand([bucketId]))
            );
          } else {
            this.opsPanel.selectStage(bucketId, prevStage);
          }
          this.rebuildLayers();
        }
      });
      this.opsPanel.on('stageCleared', () => this.rebuildLayers());
      this.opsPanel.on('bucketRemoved', ({ bucketId }) => {
        if (this.shapeOperationPanel?.currentBucket?.id === bucketId) {
          this.shapeOperationPanel.clearProperties();
          const form = document.getElementById('operation-form-container');
          if (form) form.innerHTML = '';
          this.onSelectionChanged();
        }
        this.rebuildLayers();
      });
      this.opsPanel.on('bucketRestored', () => this.rebuildLayers());
    }

    /**
     * Builds the op-type strip from the registry. Declaration order in
     * profile-shape.json is the button order; `tab: false` types
     * (pattern, unassigned) are excluded, and so is any type the
     * workspace's dimensions cannot present (allowsOperationType).
     */
    initOpTypeTabs() {
      const strip = document.getElementById('op-type-selector');
      if (!strip) return;
      const registry = this.ctrl.registry;
      // A 2D workspace cannot draw a field-generated surface, so it must
      // not offer to make one. The 3D workspace offers everything.
      const types = registry.tabTypes().filter(t => this.ctrl.allowsOperationType(t));
      strip.innerHTML = '';
      strip.setAttribute('role', 'tablist');
      types.forEach((opType, i) => {
        const btn = document.createElement('button');
        btn.className = 'op-type-tab' + (i === 0 ? ' active' : '');
        btn.dataset.op = opType;
        btn.setAttribute('role', 'tab');
        // .active is a paint. Without aria-selected the chosen
        // operation type is invisible to assistive tech.
        btn.setAttribute('aria-selected', i === 0 ? 'true' : 'false');
        btn.setAttribute('tabindex', i === 0 ? '0' : '-1');
        btn.innerHTML = `<svg class="cam-icon" width="16" height="16" aria-hidden="true"><use href="#${registry.iconFor(opType)}"></use></svg>`;
        strip.appendChild(btn);
      });
      // Names, titles and gates are worded in one place, for a build, a
      // selection change and a language change alike.
      this.updateOpTypeTabsForSelection();
      if (this._opTabsBound) return;
      this._opTabsBound = true;
      strip.addEventListener('click', (e) => {
        const tab = e.target.closest('.op-type-tab');
        if (tab) this.activateOpType(tab.dataset.op);
      });
      strip.addEventListener('keydown', (e) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
        const tabs = Array.from(strip.querySelectorAll('.op-type-tab:not([disabled])'));
        const idx = tabs.indexOf(document.activeElement);
        if (idx === -1) return;
        e.preventDefault();
        const next = e.key === 'ArrowRight' ? tabs[(idx + 1) % tabs.length]
          : e.key === 'ArrowLeft' ? tabs[(idx - 1 + tabs.length) % tabs.length]
          : e.key === 'Home' ? tabs[0]
          : tabs[tabs.length - 1];
        this.activateOpType(next.dataset.op);
        next.focus();
      });
    }

    initShapeOperationPanel() {
      this.shapeOperationPanel = new ShapeOperationPanel(this);
      this.shapeOperationPanel.init({
        core: this.core,
        scene: this.ctrl.scene,
        selection: this.ctrl.selection,
        store: this.ctrl.parameterStore,
        renderer: this.ctrl.inputRenderer,
        appProfile: this.ctrl.appProfile
      });
      // Bucket creation. The bucket is created in the click, and the task
      // that follows makes the app inert in that same click, so a double
      // click cannot create two.
      this.shapeOperationPanel.on('createAndGenerate', async ({ shapeId, opType }) => {
        const node = this.ctrl.scene.findNode(shapeId);
        const label = node?.label && node.label !== '__root__' && node.label !== i18n.t('panels.scene.unnamedShape') ? node.label : i18n.t(`ops.${opType}.short`);
        const rawIds = this.ctrl.selection.size() > 1 ? this.ctrl.selection.toArray() : [shapeId];
        const refs = [];
        for (const id of rawIds) {
          const n = this.ctrl.scene.findNode(id);
          if (!n) continue;
          if (n.kind === 'shape') {
            if (!refs.includes(id)) refs.push(id);
          } else {
            for (const sid of this.ctrl.scene.collectShapeIds(n)) {
              if (!refs.includes(sid)) refs.push(sid);
            }
          }
        }
        if (refs.length === 0) return;
        // One mesh per operation: syncPrimitives keeps a single sourceMesh.
        const meshCount = refs.filter(id => this.ctrl.scene.findShape(id)?.mesh?.triangles?.length).length;
        if (meshCount > 1) {
          this.setStatus(i18n.t('messages.scene.tooManyMeshes', { count: meshCount }), 'warning');
          return;
        }
        const panel = this.shapeOperationPanel;
        try {
          const bucketId = this.opsPanel.createBucket(this.ctrl.core, this.ctrl.scene, opType, label, refs);
          const bucket = this.opsPanel.getBucket(bucketId);
          const captured = panel.captureFormStateForId(bucketId, opType);
          bucket.settings = { ...bucket.settings, ...captured };
          await this.runTask(panel.getSpinnerLabel('geometry', opType), async task => {
            const result = await panel.runGeneration(bucketId, task.tick);
            this.opsPanel.updateBucketAfterGeneration(bucketId, this.ctrl.core);
            if (task.cancelled && !result.success) {
              this.setStatus(i18n.t('messages.operations.cancelled'), 'info');
              return;
            }
            this.setStatus(result.message, result.status, { notes: result.notes });
            if (result.success) {
              this.opsPanel.selectStage(bucketId, 'offsets');
              await this.rebuildLayers();
            }
          }, { cancel: () => panel.cancelGeneration(bucketId) });
        } catch (e) {
          console.error('[EasyShapeUI] Generation failed:', e);
          this.setStatus(i18n.t('messages.operations.generationFailed', { error: e }), 'error');
        }
      });
    }

    /**
     * Per-op-type visibility toggles, generated from the registry into
     * #viz-geometry-filters.
     */
    initVizFilters() {
      // Assigned, not added: a language change runs this again, and the
      // two role toggles at the end are static markup.
      const bind = (id, key) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.checked = this.vizFilters[key] !== false;
        el.onchange = () => {
          this.vizFilters[key] = el.checked;
          this.rebuildLayers();
          };
      };

      const host = document.getElementById('viz-geometry-filters');
      if (host) {
        host.innerHTML = '';
        for (const entry of this.ctrl.registry.vizEntries()) {
            if (this.vizFilters[entry.type] === undefined) this.vizFilters[entry.type] = true;
          const label = document.createElement('label');
          label.className = 'checkbox-control checkbox-label';
          label.setAttribute('for', entry.id);
          const input = Object.assign(document.createElement('input'), { type: 'checkbox', id: entry.id, checked: true });
          const text = Object.assign(document.createElement('span'), { textContent: entry.label });
          label.append(input, text);
          host.appendChild(label);
          bind(entry.id, entry.type);
        }
      }

      // Role toggles - not per-type, stay hand-written.
      bind('show-generated', 'generated');
      bind('show-tool-preview-shape', 'preview');
    }

    // ────────────────────────────────────────────────────────────────────
    // Renderer layer management
    // ────────────────────────────────────────────────────────────────────

    async collectLayers() {
      this.addStockLayer();
      const f = this.vizFilters;

      // Pre-compute selected shape ids (groups expanded). Selected shapes
      // get their OWN layer so the drag fast-path (updateLayerTransform on
      // `shape_${id}`) keeps working - batched shapes have no per-shape
      // layer to update mid-drag.
      const selectedShapeIds = new Set();
      for (const id of this.ctrl.selection.toSet()) {
        const node = this.ctrl.scene.findNode(id);
        if (!node) continue;
        if (node.kind === 'shape') selectedShapeIds.add(node.id);
        else for (const sid of this.ctrl.scene.collectShapeIds(node)) selectedShapeIds.add(sid);
      }

      // Batch identity-transform, unselected shapes by EasyShape op type
      // (or 'unassigned'). Transformed or selected shapes get own layers.
      const batches = new Map(); // opKey → prims[]
      const pushBatch = (opKey, prim) => {
        let arr = batches.get(opKey);
        if (!arr) { arr = []; batches.set(opKey, arr); }
        arr.push(prim);
      }

      for (const shape of this.ctrl.scene.allShapes()) {
        if (!shape.isVisible) continue;
        const opKey = this.opsPanel?.getShapeOpType(shape.id) || 'unassigned';

        // Per-category visibility filter (default true).
        if (f && f[opKey] === false) continue;

        const m = shape.getWorldMatrix();
        const isIdentity = m.a === 1 && m.b === 0 && m.c === 0 && m.d === 1 && m.e === 0 && m.f === 0;
        const isSelected = selectedShapeIds.has(shape.id);
        if (isIdentity && !isSelected) {
          pushBatch(opKey, shape.primitive);
        } else {
          this.renderer.addLayer(window.LayerNaming.shape(shape.id), [shape.primitive], {
            type: opKey,
            operationType: opKey,
            role: 'source',
            visible: true,
            transform: m,
            bounds: this.ctrl.scene.getShapeWorldBounds(shape),
            zIndex: this.getLayerZIndex(opKey, { operationType: opKey })
          });
        }
      }

      // Batches key on the operation TYPE, so `type` IS the operation type
      for (const [type, prims] of batches) {
        this.renderer.addLayer(window.LayerNaming.batch(type), prims, {
          type: type,
          operationType: type,
          role: 'source',
          visible: true,
          zIndex: this.getLayerZIndex(type, { operationType: type })
        });
      }

      // Generated geometry (offsets + previews) from operation buckets
      this.addBucketLayers();
    }

    onThemeChanged() {
      super.onThemeChanged();
      this.rebuildLayers();
    }

    onLocaleChanged() {
      super.onLocaleChanged();
      this.initVizFilters();
      this.renderAll();
      this.updateOpTypeTabsForSelection();
      for (const bucket of this.opsPanel.getAllBuckets()) this.opsPanel.updateBucketDOM(bucket, this.core);
      this.opsPanel.updateEmptyState();
      this.updateHistoryButtons();
    }

    /**
     * Adds offset and preview layers for every operation bucket.
     */
    addBucketLayers() {
      if (!this.opsPanel) return;
      const f = this.vizFilters;
      const showGenerated = !f || f.generated !== false;
      const showPreview = !f || f.preview !== false;
      const core = this.ctrl.core;

      for (const bucket of this.opsPanel.getAllBuckets()) {
        const op = core.store.getOperation(bucket.id);
        if (!op) continue;

        // Rotary developed strips carry y = θ·refRadius starting at
        // 0 (the future A-axis coordinate - data must stay pure).
        // DISPLAY ONLY: translate the strip so it straddles the
        // rotation axis line over the mesh footprint.
        let stripTransform = null;
        const meta0 = op.offsets?.[0]?.metadata;
        if (bucket.type === 'rotary' && meta0?.developedSpace &&
          meta0.circumference > 0) {
          const halfC = meta0.circumference / 2;
          // axis 'x': developed x IS workspace X; translate the arc
          //  dimension so it straddles the axis line.
          // axis 'y': developed x IS workspace Y, and +arc points
          //  toward -workspace X (the slicer's cross-u is -X - see
          //  ShapeRotaryHandler.getInternalOrient). Rotate, don't
          //  mirror: det must stay +1 or the strip renders as the
          //  mirror image of what the machine cuts.
          stripTransform = meta0.rotaryAxis === 'y'
              ? { a: 0, b: 1, c: -1, d: 0, e: halfC, f: 0 }
              : { a: 1, b: 0, c: 0, d: 1, e: 0, f: -halfC };
        }

        // Offsets
        const vis = op.layerVisibility || {};
        const bucketVisible = this.opsPanel.isBucketVisible(bucket, core);
        if (showGenerated && bucketVisible && vis.offsets !== false && op.offsets?.length > 0 && !op.isInvalidated) {
          const allPrims = op.offsets.flatMap(o => o.primitives || []);
          if (allPrims.length > 0) {
            const first = op.offsets[0];
            let offsetType = 'external';
            if (first.distance < 0) offsetType = 'internal';
            else if (first.distance === 0) offsetType = 'on';

            this.renderer.addLayer(window.LayerNaming.bucketOffset(bucket.id), allPrims, {
              type: 'offset',
              visible: true,
              operationId: bucket.id,
              operationType: bucket.type,
              offsetType,
              distance: first.distance,
              combined: true,
              transform: stripTransform || undefined,
              metadata: first.metadata,
              zIndex: this.getLayerZIndex('offset', { operationType: bucket.type })
            });
          }
        }

        // Preview
        if (showPreview && bucketVisible && vis.preview !== false && op.preview?.primitives?.length > 0) {
          this.renderer.addLayer(window.LayerNaming.bucketPreview(bucket.id), op.preview.primitives, {
            type: 'preview',
            visible: true,
            operationId: bucket.id,
            operationType: bucket.type,
            transform: stripTransform || undefined,
            metadata: op.preview.metadata,
            zIndex: this.getLayerZIndex('preview', { operationType: bucket.type })
          });
        }
      }
    }

    addStockLayer() {
      const { width: w, length: h } = this.ctrl.core.stock;
      if (!(w > 0 && h > 0)) return;
      // Fit to Object places the stock around the geometry, not at the
      // world origin.
      const { minX: x, minY: y } = this.ctrl.stockPlacement;
      const prim = new PathPrimitive([{
        points: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }, { x, y }],
        isHole: false, nestingLevel: 0, parentId: null, arcSegments: [], curveIds: []
      }], { stroke: true, fill: false, strokeWidth: 0.5, polarity: 'dark' });
      this.renderer.addLayer(window.LayerNaming.stock(), [prim], { type: 'stock', visible: true, isStock: true, zIndex: this.getLayerZIndex('stock') });
    }

    // ────────────────────────────────────────────────────────────────────
    // Selection highlights
    // ────────────────────────────────────────────────────────────────────

    renderSelectionHighlights(ctx, core) {
      if (this.ctrl.selection.size() === 0) return;
      if (!this.renderer?.primitiveRenderer) return;

      const fc = core.frameCache;
      const uiScale = core.devicePixelRatio || 1;
      const glowWidth = Math.max(2.5 * uiScale * fc.invScale, fc.minWorldWidth * 2);

      const accent = this.readCSSVar('--color-interaction-selection-stroke', '#22d3ee');
      const accentFill = this.readCSSVar('--color-interaction-selection-fill', '#0a3f47');

      const pr = this.renderer.primitiveRenderer;

      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.setLineDash([]);

      // Expand groups into underlying shapes
      const shapeIds = new Set();
      for (const id of this.ctrl.selection.toSet()) {
        const node = this.ctrl.scene.findNode(id);
        if (!node) continue;
        if (node.kind === 'shape') shapeIds.add(node.id);
        else for (const sid of this.ctrl.scene.collectShapeIds(node)) shapeIds.add(sid);
      }

      for (const id of shapeIds) {
        const shape = this.ctrl.scene.findShape(id);
        if (!shape?.primitive) continue;
        const m = shape.getWorldMatrix();
        ctx.save();
        if (m) ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
        const props = shape.primitive.properties || {};
        const isStroked = props.stroke === true || props.isTrace === true;
        const isFilled = !isStroked && props.fill !== false;
        const hlPath = pr.getPath2D(shape.primitive);
        if (isFilled) {
          ctx.fillStyle = accentFill;
          ctx.fill(hlPath, 'evenodd');
        }
        ctx.strokeStyle = accent;
        ctx.lineWidth = glowWidth;
        ctx.stroke(hlPath);
        ctx.restore();
      }
      ctx.restore();
    }

    // ────────────────────────────────────────────────────────────────────
    // Selection change handler
    // ────────────────────────────────────────────────────────────────────

    /**
     * What the right panel shows - 'no-selection', 'source-selected' or 'bucket-stage' -
     * on the panel for the CSS and in `panelState` for get3DFocus.
     */
    setPanelState(state) {
      this.panelState = state;
      document.getElementById('right-panel').dataset.rightPanelState = state;
    }

    /**
     * The one writer of the op-type tab state: `tab` becomes the active tab - its paint,
     * its ARIA state - and its type the one `activeOpType` offers a fresh selection.
     */
    setActiveTab(tab) {
      for (const t of tab.parentElement.querySelectorAll('.op-type-tab')) {
        const on = t === tab;
        t.classList.toggle('active', on);
        t.setAttribute('aria-selected', on ? 'true' : 'false');
        t.setAttribute('tabindex', on ? '0' : '-1');
      }
      this.activeOpType = tab.dataset.op;
    }

    /**
     * Offers the selection under `type` when its tab is enabled: the form, the transform
     * grid and the 3D scene follow. The tab picks the scene before an operation exists:
     * the Rotary tab shows the radial one, with the radial offsets in the transform grid.
     */
    activateOpType(type) {
      const tab = document.querySelector(`#op-type-selector .op-type-tab[data-op="${type}"]`);
      if (!tab || tab.disabled) return;
      this.setActiveTab(tab);
      const anchorId = this.ctrl.selection.anchor();
      const container = document.getElementById('fresh-params-form');
      if (container && anchorId && this.shapeOperationPanel) this.shapeOperationPanel.showFreshSelection(document.getElementById('operation-form-container'), anchorId, type);
      this.syncTransformFromSelection();
      this.ctrl.refresh3DFocus();
    }

    updateOpTypeTabsForSelection() {
      const strip = document.getElementById("op-type-selector");
      if (!strip) return;
      const tabs = strip.querySelectorAll(".op-type-tab");
      if (0 === tabs.length) return;
      strip.setAttribute('aria-label', i18n.t('panels.inspector.operationTypeAria'));
      const selection = this.ctrl.selection;
      let hasMesh = false;
      let hasVector = false;
      if (selection && selection.size() > 0) {
        for (const id of selection.toSet()) {
          const node = this.ctrl.scene.findNode(id);
          if (!node) continue;
          const shapeIds = this.ctrl.scene.collectShapeIds(node);
          for (const sid of shapeIds) {
            const s = this.ctrl.scene.findShape(sid);
            if (s.mesh?.triangles?.length) hasMesh = true;
            else hasVector = true;
          }
        }
      }
      const registry = this.ctrl.registry;
      tabs.forEach(tab => {
        const opType = tab.dataset.op;
        const exts = registry ? registry.extensionsFor(opType) : [];
        const originalLabel = registry ? registry.labelFor(opType) : opType;
        tab.setAttribute('aria-label', originalLabel);
        let allowed = this.ctrl.allowsOperationType(opType);
        if (allowed && (hasMesh || hasVector)) {
          if (hasMesh && hasVector) {
            allowed = false;
              tab.title = i18n.t('panels.inspector.mixedSelection');
          } else if (hasMesh) {
            allowed = exts.includes(".stl");
            tab.title = allowed ? originalLabel : i18n.t('panels.inspector.needsVector', { operation: originalLabel });
          } else if (hasVector) {
            allowed = exts.includes(".svg");
            tab.title = allowed ? originalLabel : i18n.t('panels.inspector.needsMesh', { operation: originalLabel });
          }
        } else {
          tab.title = originalLabel;
        }
        tab.disabled = !allowed;
      });
      // A disabled active tab hands over to the first enabled one. With none enabled (a
      // mesh and a vector shape selected together) no type is offered.
      const active = strip.querySelector('.op-type-tab.active');
      const offered = active && !active.disabled ? active : strip.querySelector('.op-type-tab:not(:disabled)');
      if (offered) this.setActiveTab(offered);
      else this.activeOpType = null;
    }

    onSelectionChanged() {
      if (this.ctrl.selection.size() === 0) {
        this.setPanelState(this.ctrl.scene.shapeCount() === 0 ? 'no-svg' : 'no-selection');
        this.navScenePanel?.updateSelectionHighlights(new Set());
        this.updateOpTypeTabsForSelection();
        this.renderer?.render();
        this.ctrl.refresh3DFocus();
        return;
      }
      this.updateOpTypeTabsForSelection();
      const anchorId = this.ctrl.selection.anchor();
      const container = document.getElementById('operation-form-container');
      this.setPanelState('source-selected');
      if (container && this.shapeOperationPanel) {
        if (this.activeOpType) {
          this.shapeOperationPanel.showFreshSelection(container, anchorId, this.activeOpType);
        } else {
          container.innerHTML = `<div class="empty-state"><strong>${i18n.html('panels.inspector.incompatibleTitle')}</strong><p>${i18n.html('panels.inspector.incompatibleText')}</p></div>`;
        }
      }
      UIControls.collapseAllIn('#sidebar-right');
      // Expand the specific section header for cut settings
      UIControls.expandSection('#sidebar-right .inspector-section .section-header');
      this.navScenePanel?.syncTreeToolbar(this.ctrl.selection, this.ctrl.scene);
      this.navScenePanel?.updateSelectionHighlights(this.ctrl.selection.toSet());
      this.syncTransformFromSelection();
      this.renderer.render();
      this.ctrl.refresh3DFocus();
    }

    // ────────────────────────────────────────────────────────────────────
    // Transform Fields
    // ────────────────────────────────────────────────────────────────────

    setupTransformFields() {
      // The X/Y/Z grid belongs to the scene on show. Flat: the anchor's offsets from the
      // file's own placement, and the mesh's Z from its seat on the stock top. Radial (a rotary
      // operation in focus): the mesh's own offsets from its anchor on the axis. Both share the
      // rotations - X, then Y, then Z. Z and the X/Y rotations belong to a single mesh; anything
      // else shows them disabled at 0. Reset returns to the scene's default placement; scale and
      // mirror keep their own controls.
      const onEnter = (ids, commit) => {
        for (const id of ids) {
          const el = document.getElementById(id);
          el?.addEventListener('keydown', (e) => {
            if (e.key !== 'Enter') return;
            el.blur();
            commit();
          });
        }
      };
      onEnter(['shape-x', 'shape-y', 'shape-z', 'shape-rotation-x', 'shape-rotation-y', 'shape-rotation'], () => this.commitTransform());
      onEnter(['shape-scale'], () => this.commitScale());
      for (const id of ['shape-mirror-x', 'shape-mirror-y']) {
        document.getElementById(id)?.addEventListener('change', () => this.commitMirrorToggle());
      }
      // A focused field shows on the model in 3D what a positive value does: an arrow out of
      // it along the axis an offset moves it on, or around it about the axis a rotation turns.
      // TODO(transform-preview) - scale and mirror could preview their edit the same way. Maybe with some transparency.
      for (const [id, kind, axis] of [
        ['shape-x', 'offset', 'x'],
        ['shape-y', 'offset', 'y'],
        ['shape-z', 'offset', 'z'],
        ['shape-rotation-x', 'rotation', 'x'],
        ['shape-rotation-y', 'rotation', 'y'],
        ['shape-rotation', 'rotation', 'z'],
      ]) {
        const el = document.getElementById(id);
        el?.addEventListener('focus', () => this.ctrl.showTransformCue(kind, axis));
        el?.addEventListener('blur', () => this.ctrl.renderer3D?.setTransformCue(null));
      }
      document.getElementById('shape-apply-transform')?.addEventListener('click', () => this.commitTransform());
      document.getElementById('shape-reset-transform')?.addEventListener('click', () => this.resetTransform());
      document.getElementById('shape-apply-scale')?.addEventListener('click', () => this.commitScale());
      document.getElementById('shape-reset-scale')?.addEventListener('click', () => this.resetScale());
      for (const [id, target] of [['shape-align-bl', 'bottom-left'], ['shape-align-chuck', 'chuck'], ['shape-align-center', 'center']]) {
        document.getElementById(id)?.addEventListener('click', () => this.alignTransform(target));
      }
    }

    syncTransformFromSelection() {
      const targets = this.transformTargets();
      if (!targets) return;
      const { node, mesh, radial } = targets;
      // Flat X/Y/Z move the anchor; radial ones offset the mesh from its anchor on the axis.
      const offsetHead = document.getElementById('shape-col-offset');
      offsetHead.dataset.i18n = radial ? 'panels.transform.offsetOnAxis' : 'panels.transform.offset';
      offsetHead.textContent = i18n.t(offsetHead.dataset.i18n);
      const t = node.transform;
      const m = mesh?.transform;
      const set = (id, v) => {
        const el = document.getElementById(id);
        if (el && document.activeElement !== el) el.value = v;
      };
      const check = (id, on) => {
        const el = document.getElementById(id);
        if (el) el.checked = !!on;
      };
      // Radial: the mesh's offsets from its axis anchor. Flat: the anchor's from the file.
      set('shape-x', (radial ? m.radialX : t.x).toFixed(2));
      set('shape-y', (radial ? m.radialY : t.y).toFixed(2));
      set('shape-rotation', t.rotation.toFixed(1));
      set('shape-scale', Math.abs(t.scaleX).toFixed(3));
      check('shape-mirror-x', t.scaleX < 0);
      check('shape-mirror-y', t.scaleY < 0);
      // Z and the X/Y rotations belong to a mesh. Anything else keeps the cells, disabled
      // at 0, so the grid never shows a hole.
      const disable = (id, off) => {
        const el = document.getElementById(id);
        if (el) el.disabled = off;
      };
      for (const id of ['shape-z', 'shape-rotation-x', 'shape-rotation-y']) disable(id, !mesh);
      set('shape-z', (mesh ? (radial ? m.radialZ : m.z) : 0).toFixed(2));
      set('shape-rotation-x', (mesh ? m.rotationX : 0).toFixed(1));
      set('shape-rotation-y', (mesh ? m.rotationY : 0).toFixed(1));
      // The edge anchor: the bottom-left corner on the bed in the flat scene, the chuck
      // end on the axis in the radial one. They share one slot: only the scene's own shows.
      document.getElementById('shape-align-bl')?.classList.toggle('hidden', radial);
      document.getElementById('shape-align-chuck')?.classList.toggle('hidden', !radial);
      const meta = document.getElementById('shape-meta-size');
      const b = node.getLocalBounds();
      if (meta && b) {
        const width = (b.maxX - b.minX).toFixed(2);
        const depth = (b.maxY - b.minY).toFixed(2);
        meta.textContent = mesh
          ? i18n.t('panels.transform.size3d', { width, depth, height: mesh.primitive.properties.meshHeight.toFixed(2) })
          : i18n.t('panels.transform.size', { width, height: depth });
      }
    }

    /**
     * The selection anchor and, when it holds exactly one shape and that shape is a mesh,
     * that shape. The anchor carries the flat X/Y offsets and the Z rotation; the mesh its
     * tilt, its flat Z and all of its radial offsets. An STL arrives as a file group around
     * its mesh, so the two are usually different nodes. `radial`: the radial scene in focus
     * places this mesh, so the grid edits that placement.
     */
    transformTargets() {
      const node = this.ctrl.scene.findNode(this.ctrl.selection.anchor());
      if (!node) return null;
      const ids = this.ctrl.scene.collectShapeIds(node);
      const only = ids.length === 1 ? this.ctrl.scene.findShape(ids[0]) : null;
      const mesh = only?.mesh ? only : null;
      const focus = mesh ? this.ctrl.get3DFocus() : null;
      return { node, mesh, radial: !!focus?.axis && focus.nodeId === mesh.id };
    }

    /** Shared guard for edits: the targets, or null (and a resync) when the anchor is missing or locked. */
    resolveTransformTarget() {
      const targets = this.transformTargets();
      if (!targets) return null;
      if (!this.ctrl.canMutateNode(targets.node)) {
        this.syncTransformFromSelection();
        this.setStatus(i18n.t('messages.scene.locked'), 'warning');
        return null;
      }
      return { anchorId: targets.node.id, t: targets.node.transform, ...targets };
    }

    /** Full committed transform, for SetShapeTransformCommand's `prev`. */
    transformSnapshot(t) {
      return {
        x: t.x,
        y: t.y,
        z: t.z,
        rotation: t.rotation,
        rotationX: t.rotationX,
        rotationY: t.rotationY,
        scaleX: t.scaleX,
        scaleY: t.scaleY,
        // REVIEW - Where's scaleZ? TODO - Decide the meaning first: mesh height before tilt, or world Z. In the radial scene it changes radius, so sections turn elliptical. Relief already has reliefDepth.
        rotationCenter: t.rotationCenter ?? null,
        radialX: t.radialX,
        radialY: t.radialY,
        radialZ: t.radialZ,
        radialAnchor: t.radialAnchor
      };
    }

    /**
     * Writes the grid verbatim: the flat offsets to the anchor, or the radial ones to
     * the mesh, and the shared rotations. A tilt reshapes the footprint every default
     * pivot sits on, so it pins the pivots of the nodes it edits where they resolve now:
     * an existing rotation or scale cannot slide.
     */
    commitTransform() {
      const ctx = this.resolveTransformTarget();
      if (!ctx) return;
      const { node, t, mesh, radial } = ctx;
      const read = (id, current) => {
        const v = parseFloat(document.getElementById(id)?.value);
        return Number.isFinite(v) ? v : current;
      };
      const rotation = read('shape-rotation', t.rotation);
      const edits = new Map([[node, radial ? { rotation } : { x: read('shape-x', t.x), y: read('shape-y', t.y), rotation }]]);
      let tilting = false;
      if (mesh) {
        const m = mesh.transform;
        const fields = radial
          ? { radialX: read('shape-x', m.radialX), radialY: read('shape-y', m.radialY), radialZ: read('shape-z', m.radialZ), }
          : { z: read('shape-z', m.z) };
        fields.rotationX = read('shape-rotation-x', m.rotationX);
        fields.rotationY = read('shape-rotation-y', m.rotationY);
        tilting = fields.rotationX !== m.rotationX || fields.rotationY !== m.rotationY;
        edits.set(mesh, { ...edits.get(mesh), ...fields });
      }
      if (tilting) {
        for (const [target, fields] of edits) {
          if (target.transform.rotationCenter) continue;
          const b = target.getLocalBounds();
          fields.rotationCenter = { x: (b.minX + b.maxX) / 2, y: (b.minY + b.maxY) / 2 };
        }
      }
      this.recordTransformEdits(edits);
    }

    /**
     * Back to the scene's default placement: offsets and rotations to 0, pivots released,
     * and in the radial scene the anchor cleared, so the mesh sits at its file's own axial
     * coordinate.
     */
    resetTransform() {
      const ctx = this.resolveTransformTarget();
      if (!ctx) return;
      const { node, mesh, radial } = ctx;
      const edits = new Map([[node, radial ? { rotation: 0, rotationCenter: null } : { x: 0, y: 0, rotation: 0, rotationCenter: null }]]);
      if (mesh) {
        const offsets = radial ? { radialX: 0, radialY: 0, radialZ: 0, radialAnchor: null } : { z: 0 };
        edits.set(mesh, { ...edits.get(mesh), ...offsets, rotationX: 0, rotationY: 0, rotationCenter: null });
      }
      this.recordTransformEdits(edits);
    }

    /**
     * Bot-Left / Center move the selection onto the origin. In the radial scene Chuck /
     * Center anchor the mesh on the axis instead, its radial offsets back to 0.
     */
    alignTransform(target) {
      if (!this.transformTargets()?.radial) {
        this.ctrl.alignSelectionTo(target);
        return;
      }
      const ctx = this.resolveTransformTarget();
      if (!ctx) return;
      this.recordTransformEdits(new Map([[ctx.mesh, { radialAnchor: target, radialX: 0, radialY: 0, radialZ: 0 }]]));
    }

    /** One SetShapeTransformCommand per node whose fields differ, recorded as a single undo step. */
    recordTransformEdits(edits) {
      const cmds = [];
      for (const [target, fields] of edits) {
        const t = target.transform;
        if (Object.keys(fields).every(k => (fields[k] ?? null) === (t[k] ?? null))) continue;
        cmds.push(new SetShapeTransformCommand(target.id, this.transformSnapshot(t), fields));
      }
      if (cmds.length === 0) {
        this.syncTransformFromSelection();
        return;
      }
      this.ctrl.history.executeAndRecord(cmds.length === 1 ? cmds[0] : new CompositeCommand(cmds, { key: 'history.editTransform' }));
    }

    /** Scale is absolute magnitude. Mirror sign and rotation are preserved. */
    commitScale() {
      const ctx = this.resolveTransformTarget();
      if (!ctx) return;
      const { anchorId, t } = ctx;

      const magRaw = parseFloat(document.getElementById('shape-scale')?.value);
      const mag = (Number.isFinite(magRaw) && magRaw > 0) ? magRaw : 1;
      const signX = t.scaleX < 0 ? -1 : 1;
      const signY = t.scaleY < 0 ? -1 : 1;
      const next = { scaleX: mag * signX, scaleY: mag * signY };

      if (t.scaleX === next.scaleX && t.scaleY === next.scaleY) {
        this.syncTransformFromSelection();
        return;
      }

      this.ctrl.history.executeAndRecord(new SetShapeTransformCommand(anchorId, this.transformSnapshot(t), next));
    }

    /** Reset scale magnitude to 1, keeping mirror sign; rotation untouched. */
    resetScale() {
      const ctx = this.resolveTransformTarget();
      if (!ctx) return;
      const { anchorId, t } = ctx;
      const signX = t.scaleX < 0 ? -1 : 1;
      const signY = t.scaleY < 0 ? -1 : 1;
      if (Math.abs(t.scaleX) === 1 && Math.abs(t.scaleY) === 1) { this.syncTransformFromSelection(); return; }

      this.ctrl.history.executeAndRecord(new SetShapeTransformCommand(anchorId, this.transformSnapshot(t), { scaleX: signX, scaleY: signY }));
    }

    /**
     * Mirror toggle is absolute and instant. It commits using the COMMITTED
     * x/y/rotation/scale (not the staged text inputs), so a toggle never
     * flushes a half-typed rotation or scale edit.
     */
    commitMirrorToggle() {
      const anchorId = this.ctrl.selection.anchor();
      if (!anchorId) return;
      const node = this.ctrl.scene.findNode(anchorId);
      if (!node) return;
      if (!this.ctrl.canMutateNode(node)) { this.syncTransformFromSelection(); this.setStatus(i18n.t('messages.scene.locked'), 'warning'); return; }

      const t = node.transform;
      const mag = Math.abs(t.scaleX) || 1;
      const nextSX = mag * (document.getElementById('shape-mirror-x')?.checked ? -1 : 1);
      const nextSY = mag * (document.getElementById('shape-mirror-y')?.checked ? -1 : 1);
      if (t.scaleX === nextSX && t.scaleY === nextSY) return;

      this.ctrl.history.executeAndRecord(new SetShapeTransformCommand(
        anchorId,
        { x: t.x, y: t.y, rotation: t.rotation, scaleX: t.scaleX, scaleY: t.scaleY, rotationCenter: t.rotationCenter ?? null },
        { scaleX: nextSX, scaleY: nextSY }
      ));
    }

    // ────────────────────────────────────────────────────────────────────
    // Full render pass & history
    // ────────────────────────────────────────────────────────────────────

    renderAll() {
      this.navScenePanel.refreshTree();
      this.navScenePanel.syncTreeToolbar(this.ctrl.selection, this.ctrl.scene);
      this.syncTransformFromSelection();
      this.rebuildLayers();
    }

    updateHistoryButtons() {
      const h = this.ctrl.history;
      const undoBtn = document.getElementById('btn-undo');
      const redoBtn = document.getElementById('btn-redo');
      if (undoBtn) {
        undoBtn.disabled = !h.canUndo();
        undoBtn.title = h.getTopUndoLabel() ? i18n.t('app.toolbar.undoAction', { action: h.getTopUndoLabel() }) : i18n.t('app.toolbar.undoTip');
      }
      if (redoBtn) {
        redoBtn.disabled = !h.canRedo()
        redoBtn.title = h.getTopRedoLabel() ? i18n.t('app.toolbar.redoAction', { action: h.getTopRedoLabel() }) : i18n.t('app.toolbar.redoTip');
      }
    }
  }

  window.EasyShapeUI = EasyShapeUI;
})();