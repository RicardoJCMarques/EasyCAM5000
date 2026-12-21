/*!
 * @file        renderer3d/renderer3d-core.js
 * @description 3D preview renderer - ESM entry for the renderer3d family.
 *              Owns the full lifecycle (scene, camera, resize, dispose)
 *              and the sub-layers (ToolpathLayer3D, StockLayer3D). No
 *              index.js: importing this module IS mounting the pipeline.
 *
 *              Coordinate frame: machine coordinates, mm, Z-up. Consumes
 *              machine-ready ToolpathPlans (post-MachineProcessor), i.e.
 *              the exact array handed to GCodeGenerator.generate - the
 *              preview can never diverge from the export.
 *
 *              Frames run in three's animation loop while the view is
 *              active (setActive). requestRender() only marks the scene
 *              dirty; the loop callback sizes the drawing buffer first and
 *              draws second, so a drawn frame is never resized before it is
 *              presented. A hidden view runs no loop at all.
 *
 *              WebGPURenderer initializes WebGPU and falls back to WebGL2
 *              automatically on unsupported browsers.
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import * as THREE from 'three/webgpu';
import { Orbit3DTool } from './renderer3d-orbit-tool.js';
import { OrientationCue3D } from './renderer3d-orientation.js';

// Machine coordinates are Z-up. Must be set before cameras/controls exist.
THREE.Object3D.DEFAULT_UP.set(0, 0, 1);

// The layers an app can build, under the field the view keeps each one in. Only the modules of
// the layers an app lists load. The orientation cue belongs to the view and is always built.
// A layer takes the view in its constructor and adds its own group to contentGroup. The view
// calls whichever of these a layer has: setOptions(options), setColors(options), reach(),
// pick(cssX, cssY), attachSimulation(session), showPosition(position), setHighlight(range).
// Anything else is the layer's own, called by the app through the view's field.
const LAYERS = {
  toolpaths: () => import('./renderer3d-toolpath.js').then(m => m.ToolpathLayer3D),
  stock: () => import('./renderer3d-stock.js').then(m => m.StockLayer3D),
  workholding: () => import('./renderer3d-workholding.js').then(m => m.WorkholdingLayer3D),
  geometry: () => import('./renderer3d-geometry.js').then(m => m.GeometryLayer3D),
  transformCue: () => import('./renderer3d-transform-cue.js').then(m => m.TransformCue3D),
  program: () => import('./renderer3d-program.js').then(m => m.ProgramLayer3D)
};
const DEPTH_MARGIN = 1.05;
// The near plane stays at least this share of the orbit radius ahead of the camera
const NEAR_SHARE = 0.002;
const MAX_PIXEL_RATIO = 2; // drawing-buffer pixels per CSS pixel, at most: denser screens cost fill rate the eye barely sees
// See-through stock, the CAM layers' box and blank and the viewer's carved surface alike: its
// opacity, and its draw order after the paths, its edges one step after it
export const STOCK_OPACITY = 0.2;
export const STOCK_ORDER = 10;

export class Renderer3D {
  /**
   * Preferred entry: const view = await Renderer3D.mount(container);
   * The view starts inactive; the owner calls setActive(true) once the
   * container is visible and populated.
   */
  static async mount(container, options) {
    // `this`: a subclass mounts as itself
    const r = new this(container, options);
    await r.init();
    return r;
  }

  /**
   * @param {HTMLElement} container - sized by layout; the canvas fills it
   * @param {Object} options - layers, the layer names to build (the profile's
   *  ui.layers3d), and onDeviceLost(info), called once when the WebGPU device
   *  or WebGL context is lost. Colours come from readThemeColors; an option
   *  of the same name overrides one.
   */
  constructor(container, options) {
    this.container = container;
    const cfg = window.CAMConfig.defaults.rendering.preview3D;
    this.options = {
      keyIntensity: cfg.keyIntensity,
      fillIntensity: cfg.fillIntensity,
      gridSize: cfg.gridSize,
      gridDivisions: cfg.gridDivisions,
      ...Renderer3D.readThemeColors(),
      ...options
    };
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.controls = null;
    this.contentGroup = null; // everything fitToContent frames
    this.hemi = null;
    this.dir = null;
    this.grid = null;
    this.toolpaths = null;
    this.stock = null;
    this.geometry = null;
    this.orientation = null;
    this.transformCue = null;
    this.workholding = null;
    this.program = null;
    this.radialGridZ = null; // the radial scene's ground grid height, null for none - see setRadialGrid
    this.axes = null;
    this.frameAxis = null;
    this.axisLine = null;
    // The built layers by name, in build order
    this.layers = new Map();
    this.toolController = null;
    this.input = null;
    this.orbitTool = null;
    this._orbitKeyHandler = null;
    this._width = 0; // CSS px the drawing buffer is sized to
    this._height = 0;
    this._pixelRatio = 0;
    this._containerWidth = null; // CSS px the ResizeObserver last read; null until the first read
    this._containerHeight = null;
    this._active = false;
    this._needsRender = false;
    this._deviceLost = false;
    this._animTick = null;
    this._lastTime = null;
    this._onFrame = (time) => this._frame(time);
    this._fitSphere = new THREE.Sphere();
    this._extraSphere = new THREE.Sphere();
  }

  async init() {
    const cfg = window.CAMConfig.defaults.rendering.preview3D;

    // The scene graph needs no GPU, and the camera has to exist before
    // the first size sync sets its aspect.
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(this.options.background);

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.5, 5000);
    this.camera.position.set(120, -120, 140); // iso-ish, looking at origin
    this.camera.lookAt(0, 0, 0);

    // Lighting: soft hemisphere + one directional for surface relief.
    // Kept as fields because a light theme needs a light ground bounce -
    // a dark bounce under a dark surface colour reads as heavy shadow.
    this.hemi = new THREE.HemisphereLight(this.options.skyColor, this.options.groundColor, this.options.fillIntensity);
    this.scene.add(this.hemi);
    // The key light rides with the camera, above and to the right of it, so whichever side the
    // view turns to is lit and modelled the same way
    this.dir = new THREE.DirectionalLight(this.options.skyColor, this.options.keyIntensity);
    this.dir.position.set(1, 1.5, 0.5);
    this.dir.target.position.set(0, 0, -1);
    this.camera.add(this.dir, this.dir.target);
    this.scene.add(this.camera);

    // Ground grid: GridHelper lies in XZ by default → rotate into XY (Z-up)
    this.grid = this.buildGrid();
    this.scene.add(this.grid);
    this.axes = new THREE.AxesHelper(20);
    this.axes.setColors(this.options.axisXColor, this.options.axisYColor, this.options.axisZColor);
    this.scene.add(this.axes);

    this.contentGroup = new THREE.Group();
    this.contentGroup.name = 'content';
    this.scene.add(this.contentGroup);

    // Sub-layers: the ones the app lists, each on its field and in `layers`
    if (!Array.isArray(this.options.layers)) throw new Error('[Renderer3D] options.layers names the layers to build');
    const names = this.options.layers;
    for (const name of names) {
      if (!LAYERS[name]) throw new Error(`[Renderer3D] Unknown layer '${name}'`);
    }
    const classes = await Promise.all(names.map(name => LAYERS[name]()));
    names.forEach((name, i) => {
      const layer = new classes[i](this);
      this[name] = layer;
      this.layers.set(name, layer);
    });
    this.orientation = new OrientationCue3D(this);

    const renderer = new THREE.WebGPURenderer({
      antialias: cfg.antialias,
      alpha: false, // the scene background is opaque
      forceWebGL: cfg.forceWebGL
    });
    this.renderer = renderer;

    // pixel ratio and size before init, so the canvas context is
    // configured at its real size.
    this._syncSize(true);
    try {
      await renderer.init();
    } catch (err) {
      this.renderer = null; // the canvas was never attached
      throw err;
    }
    // init() starts three's internal rAF loop; setActive() runs it only
    // while the view is shown.
    renderer._animation.stop();

    // Wrapped, not replaced: three's handler logs the loss and sets the
    // flag that stops its own render path. WebGL context loss arrives
    // through the same hook.
    const handleDeviceLost = renderer.onDeviceLost;
    renderer.onDeviceLost = (info) => {
      handleDeviceLost.call(renderer, info);
      this._deviceLost = true;
      this.setActive(false);
      this.options.onDeviceLost?.(info);
    };

    this.container.appendChild(renderer.domElement);
    // Size changes mark the view dirty and keep the size the layout gave: _frame applies it
    // before drawing without asking the layout itself
    new ResizeObserver(() => {
      this._containerWidth = this.container.clientWidth;
      this._containerHeight = this.container.clientHeight;
      if (this._active) this._needsRender = true;
    }).observe(this.container);

    this.debug(`three r${THREE.REVISION}, ${renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL2'} backend`);
  }

  // Public data API

  /**
   * @param {Array<ToolpathPlan>} plans - machine-ready (post-processor)
   * @param {Object} [o]
   * @param {boolean} [o.fit=false] - frame content after loading.
   *        Live refreshes pass nothing so the camera never jumps.
   */
  setPlans(plans, o = {}) {
    this.toolpaths.setPlans(plans);
    if (o.fit) this.fitToContent();
    this.requestRender();
  }

  /** GridHelper lies in XZ by default → rotate into XY (Z-up). */
  buildGrid() {
    const grid = new THREE.GridHelper(
      this.options.gridSize,
      this.options.gridDivisions,
      this.options.gridCenterColor,
      this.options.gridColor
    );
    grid.rotation.x = Math.PI / 2;
    return grid;
  }

  /**
   * Display flags, the viz panel's: merged over the live options and handed to each
   * sub-layer. Colours change only through updateThemeColors.
   */
  setOptions(options = {}) {
    for (const [k, v] of Object.entries(options)) {
      if (v !== undefined) this.options[k] = v;
    }
    if (this.grid && options.showGrid !== undefined) this.buildFrame();
    for (const layer of this.layers.values()) {
      layer.setOptions?.(this.options);
    }
    this.requestRender();
  }

  /** The ground grid's span (mm) and cell count; a change rebuilds it. */
  setGrid(size, divisions) {
    if (size === this.options.gridSize && divisions === this.options.gridDivisions) return;
    this.options.gridSize = size;
    this.options.gridDivisions = divisions;
    if (!this.grid) return;
    this.rebuildGrid();
    this.requestRender();
  }

  rebuildGrid() {
    this.scene.remove(this.grid);
    this.grid.geometry?.dispose?.();
    const m = this.grid.material;
    Array.isArray(m) ? m.forEach(x => x.dispose?.()) : m?.dispose?.();
    this.grid = this.buildGrid();
    this.scene.add(this.grid);
    this.buildFrame();
  }

  /**
   * The 3D palette from the --color-render3d-* custom properties, the way
   * RendererCore.updateThemeColors reads the 2D one. Names are kebab-case
   * end to end (theme.css is generated by sync-theme.js). A property that
   * reads empty is left out, so the current value stays.
   */
  static readThemeColors() {
    const style = getComputedStyle(document.documentElement);
    const names = {
      background: 'background',
      skyColor: 'sky',
      groundColor: 'ground',
      gridColor: 'grid',
      gridCenterColor: 'grid-center',
      rapidColor: 'rapid',
      cutColorShallow: 'cut-shallow',
      cutColorDeep: 'cut-deep',
      stockColor: 'stock',
      surfaceColor: 'surface',
      axisXColor: 'axis-x',
      axisYColor: 'axis-y',
      axisZColor: 'axis-z',
      workholdingColor: 'workholding',
      toolColor: 'tool',
      moveSelectionColor: 'move-selection'
    };
    const colors = {};
    for (const [key, name] of Object.entries(names)) {
      const value = style.getPropertyValue(`--color-render3d-${name}`).trim();
      if (value) colors[key] = value;
    }
    return colors;
  }

  /**
   * Re-reads the theme palette once and applies it: what this class owns (background, lights,
   * grid, frame line, axes, cues), then each sub-layer's setColors. Layers that bake colours
   * into what they build are rebuilt by the app's on3DThemeChanged (CamController.refresh3D).
   */
  updateThemeColors() {
    if (!this.scene) return;
    const o = Object.assign(this.options, Renderer3D.readThemeColors());
    this.scene.background = new THREE.Color(o.background);
    this.hemi.color.set(o.skyColor);
    this.hemi.groundColor.set(o.groundColor);
    this.dir.color.set(o.skyColor);
    this.rebuildGrid();
    this.axes.setColors(o.axisXColor, o.axisYColor, o.axisZColor);
    this.orientation.build();
    this.transformCue?.refresh();
    for (const layer of this.layers.values()) {
      layer.setColors?.(o);
    }
    this.requestRender();
  }

  fitToContent() {
    this._syncSize(true);
    this.contentGroup.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.contentGroup);
    if (box.isEmpty()) return;

    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    // One non-finite vertex makes the box non-finite, and a camera placed
    // from it leaves the orbit state NaN.
    if (!Number.isFinite(center.x + center.y + center.z + size.x + size.y + size.z)) return;
    if (size.x <= 0 && size.y <= 0 && size.z <= 0) return;

    // Isometric view direction (Z-up)
    const dirV = new THREE.Vector3(0.55, -0.55, 0.63).normalize();
    const fovV = (this.camera.fov * Math.PI) / 180;
    const aspect = Math.max(0.1, this.camera.aspect);
    const tanV = Math.tan(fovV / 2);
    const tanH = tanV * aspect;

    // Camera coordinate frame looking at center from dirV
    const camPosTemp = center.clone().add(dirV);
    const lookMat = new THREE.Matrix4().lookAt(camPosTemp, center, new THREE.Vector3(0, 0, 1));
    const camRight = new THREE.Vector3(lookMat.elements[0], lookMat.elements[1], lookMat.elements[2]);
    const camUp = new THREE.Vector3(lookMat.elements[4], lookMat.elements[5], lookMat.elements[6]);

    // 8 corners of the bounding box
    const corners = [
      new THREE.Vector3(box.min.x, box.min.y, box.min.z),
      new THREE.Vector3(box.min.x, box.min.y, box.max.z),
      new THREE.Vector3(box.min.x, box.max.y, box.min.z),
      new THREE.Vector3(box.min.x, box.max.y, box.max.z),
      new THREE.Vector3(box.max.x, box.min.y, box.min.z),
      new THREE.Vector3(box.max.x, box.min.y, box.max.z),
      new THREE.Vector3(box.max.x, box.max.y, box.min.z),
      new THREE.Vector3(box.max.x, box.max.y, box.max.z)
    ];

    let maxDist = 0;
    for (const pt of corners) {
      const rel = pt.clone().sub(center);
      const x = Math.abs(rel.dot(camRight));
      const y = Math.abs(rel.dot(camUp));
      const z = -rel.dot(dirV); // depth along camera view vector
      const reqDist = z + Math.max(x / tanH, y / tanV);
      if (reqDist > maxDist) maxDist = reqDist;
    }

    const dist = Math.max(5, maxDist * 1.15);

    this.camera.position.copy(center).add(dirV.multiplyScalar(dist));
    this.camera.near = Math.max(0.01, dist / 1000);
    this.camera.far = Math.max(1000, dist * 20);
    this.camera.updateProjectionMatrix();
    this.camera.lookAt(center);

    if (this.controls) {
      this.controls.target.copy(center);
      this.controls.update();
    }
    this.requestRender();
  }

  // Frame loop

  /** Marks the scene dirty; the next frame of an active view draws it. */
  requestRender() {
    this._needsRender = true;
  }

  /**
   * Near and far planes that hold the scene wherever the camera is: what
   * the layers report they reach, the ground grid and the radial frame's
   * axis line. Without a layer that reports its reach, the planes stay as
   * the orbit tool and fitToContent set them.
   */
  fitDepth() {
    const camera = this.camera;
    if (!camera || !this.layers) return;
    const sphere = this._fitSphere;
    let hasSphere = false;
    for (const layer of this.layers.values()) {
      const reach = layer.reach?.();
      if (!reach) continue;
      if (hasSphere) {
        sphere.union(reach);
      } else {
        sphere.copy(reach);
        hasSphere = true;
      }
    }
    if (!hasSphere) return;
    if (this.grid?.visible) {
      this._extraSphere.set(this.grid.position, this.options.gridSize * Math.SQRT1_2);
      sphere.union(this._extraSphere);
    }
    if (this.frameAxis !== null) {
      this._extraSphere.center.set(0, 0, 0);
      this._extraSphere.radius = this.options.gridSize;
      sphere.union(this._extraSphere);
    }
    const distance = camera.position.distanceTo(sphere.center);
    const far = (distance + sphere.radius) * DEPTH_MARGIN;
    const looking = this.orbitTool?.radius ?? distance;
    const near = Math.max(distance - sphere.radius * DEPTH_MARGIN, looking * NEAR_SHARE);
    if (near === camera.near && far === camera.far) return;
    camera.near = near;
    camera.far = far;
    camera.updateProjectionMatrix();
  }

  /**
   * The scene's frame: null is the Cartesian one (ground grid, cube cue), 'x' | 'y'
   * the radial one about that machine axis through the origin (axis line, cylinder
   * cue). The content moves between frames, so a change frames it again.
   */
  setFrameAxis(axis) {
    const next = axis === 'x' || axis === 'y' ? axis : null;
    if (next !== this.frameAxis) {
      this.frameAxis = next;
      this.buildFrame();
      this.orientation.setAxis(next);
      this.fitToContent();
    }
    this.requestRender();
  }

  /**
   * What the frame owns in the scene: the ground grid at Z0 in the Cartesian one; in the
   * radial one the axis line, and the ground grid at the height setRadialGrid gave, or
   * none.
   */
  buildFrame() {
    if (this.axisLine) {
      this.scene.remove(this.axisLine);
      this.axisLine.geometry.dispose();
      this.axisLine.material.dispose();
      this.axisLine = null;
    }
    const gridZ = this.frameAxis === null ? 0 : this.radialGridZ;
    this.grid.visible = gridZ !== null && this.options.showGrid !== false;
    this.grid.position.z = gridZ ?? 0;
    if (this.frameAxis === null) return;
    const h = this.options.gridSize;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(this.frameAxis === 'y' ? [0, -h, 0, 0, h, 0] : [-h, 0, 0, h, 0, 0], 3),
    );
    this.axisLine = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: this.options.gridCenterColor }));
    this.scene.add(this.axisLine);
  }

  /**
   * The radial scene's ground grid at height `z` (machine frame), or none
   * for null. The Cartesian scene's always sits at Z0.
   * @param {?number} z
   */
  setRadialGrid(z) {
    const next = Number.isFinite(z) ? z : null;
    if (next === this.radialGridZ) return;
    this.radialGridZ = next;
    this.buildFrame();
    this.requestRender();
  }

  /**
   * Shows on the model in view what a positive value of a focused Shape
   * Transform field does to it.
   * @param {?Object} cue - see TransformCue3D.show; null clears it
   */
  setTransformCue(cue) {
    this.transformCue.show(cue);
    this.requestRender();
  }

  /**
   * The simulation session the layers that draw one read from.
   * @param {?SimulationSession} session
   */
  attachSimulation(session) {
    for (const layer of this.layers.values()) layer.attachSimulation?.(session);
    this.requestRender();
  }

  /**
   * A playback position, for the layers that show one.
   * @param {?Object} position - SimulationSession.position; null or stopped shows the whole program
   */
  showPosition(position) {
    for (const layer of this.layers.values()) layer.showPosition?.(position);
    this.requestRender();
  }

  /** @param {?{first: number, end: number}} range - moves drawn in the selection colour; null clears them */
  setHighlight(range) {
    for (const layer of this.layers.values()) layer.setHighlight?.(range);
    this.requestRender();
  }

  /** The first hit a layer reports at a CSS point, or null. */
  pick(cssX, cssY) {
    for (const layer of this.layers.values()) {
      const hit = layer.pick?.(cssX, cssY);
      if (hit) return hit;
    }
    return null;
  }

  /**
   * Starts or stops the frame loop. Called by the owner when the view is
   * shown or hidden: a hidden canvas is neither resized nor drawn.
   */
  setActive(active) {
    const run = active && !this._deviceLost;
    if (run === this._active) return;
    this._active = run;
    // setAnimationLoop(null) only drops the callback; three's loop itself
    // stops only through _animation, which is private API - re-check it on
    // three upgrades.
    if (run) {
      this._needsRender = true;
      this._lastTime = null;
      // start() runs one tick synchronously, so the callback goes in
      // after it and the first _frame gets a real rAF timestamp.
      this.renderer._animation.start();
      this.renderer.setAnimationLoop(this._onFrame);
    } else {
      this.renderer.setAnimationLoop(null);
      this.renderer._animation.stop();
    }
  }

  /**
   * Matches the drawing buffer to the container. Returns false while the
   * container has no size, keeping the last buffer. Writes only on a real
   * change: every canvas size write discards the current WebGPU texture
   * and three's canvas attachments.
   * @param {boolean} [measure] - read the container now; frames take the size the
   *  ResizeObserver last read, so a frame never forces a layout
   */
  _syncSize(measure = false) {
    if (measure || this._containerWidth === null) {
      this._containerWidth = this.container.clientWidth;
      this._containerHeight = this.container.clientHeight;
    }
    const w = this._containerWidth;
    const h = this._containerHeight;
    if (w === 0 || h === 0) return false;
    const pixelRatio = Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO);
    if (w === this._width && h === this._height && pixelRatio === this._pixelRatio) return true;
    this._width = w;
    this._height = h;
    this._pixelRatio = pixelRatio;
    // One buffer write for both: setPixelRatio alone already resizes the
    // buffer at the previous size. CSS sizes the canvas element.
    this.renderer.setDrawingBufferSize(w, h, pixelRatio);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    return true;
  }

  /** three's animation-loop callback: size first, then draw, once per dirty frame. */
  _frame(time) {
    if (this._animTick) {
      const dt = this._lastTime === null ? 0 : Math.min(0.1, (time - this._lastTime) / 1000); // clamp tab-switch jumps
      this._lastTime = time;
      this._animTick(dt);
      this._needsRender = true;
    }
    if (!this._needsRender || !this._syncSize()) return;
    this._needsRender = false;
    this.fitDepth();
    this.renderer.render(this.scene, this.camera);
    this.orientation.render(this.renderer, this._width, this._height);
    for (const layer of this.layers.values()) {
      layer.drawn?.();
    }
  }

  startAnimation(tick) {
    this._animTick = tick;
    this._lastTime = null;
  }

  stopAnimation() {
    this._animTick = null;
    this._needsRender = true;
  }

  /**
   * Wires the app's shared input stack (InputManager + ToolController
   * + Orbit3DTool) as the camera controls. Requires the IIFE input
   * modules - without them the view stays static (OrbitControls is
   * gone). The adapter object keeps fitToContent()'s controls.target /
   * controls.update() contract working unchanged.
   */
  async attachOrbitTool(options = {}) {
    if (typeof window.InputManager === 'undefined' ||
      typeof window.ToolController === 'undefined') {
      console.warn('[Renderer3D] Input stack not loaded - 3D view will be static');
      return false;
    }

    // Re-attaching without tearing down the previous stack leaves a
    // second InputManager listening on the same canvas.
    if (this.input) { this.input.detach(); this.input = null; }
    if (this.controls) { this.controls.dispose(); this.controls = null; }

    const orbit = new Orbit3DTool(this, options);
    const context = { view: this, canvas: this.renderer.domElement };
    this.toolController = new window.ToolController(context);
    this.input = new window.InputManager(this.renderer.domElement);
    this.toolController.setInputManager(this.input);
    this.input.attach(this.toolController);
    this.toolController.setDefaultTool(orbit);

    this.orbitTool = orbit;

    // ShortcutManager listens on document; without stopPropagation the
    // same arrow press also pans the hidden 2D renderer in EasyTrace.
    this._orbitKeyHandler = (e) => {
      if (orbit.onKeyDown(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    this.container?.addEventListener('keydown', this._orbitKeyHandler);

    this.controls = {
      target: orbit.target,
      update: () => orbit.syncFromCamera(),
      dispose: () => {
        this.container?.removeEventListener('keydown', this._orbitKeyHandler);
      }
    };
    return true;
  }

  debug(message, data = null) {
      DebugLog.log('Renderer3D', message, data);
    }
}

window.Renderer3D = Renderer3D;