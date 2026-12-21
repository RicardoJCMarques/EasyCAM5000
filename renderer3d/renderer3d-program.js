/*!
 * @file        renderer3d/renderer3d-program.js
 * @description A toolpath program in the 3D view - its moves by display class, the playback reveal, the part turning on its rotary axis, the tool, the highlighted moves and the carved stock, from a SimulationSession's arrays
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import * as THREE from 'three/webgpu';
import { StockSurfaceMesh3D } from './renderer3d-stock-surface.js';

const { lowerBound } = window.ToolpathProgram;

const PICK_PIXELS = 4; // CSS px between a click and a path that it still lands on
const UNPLAYED_MIX = 0.7; // share of the background in the colour of a move still to run
const MARKER_SIDES = 24;
const MARKER_PROFILE_STEPS = 12; // points along a curved tip's profile
const GRID_CELLS = 40; // about this many cells across the ground grid
const GRID_MARGIN = 1.05;
const MIN_GRID_HALF = 50; // mm
const GROUND_GAP = 1.05; // the radial grid sits this far below the axis, as a share of the part's widest turn
const VIEW_MS = 100; // ms between two looks at which of the stock's tiles the camera sees

// The core's palette entry for each colour the layer draws with besides its move classes'
// (Renderer3D.readThemeColors); a class takes the theme's --color-render3d-move-<color>
const COLOR_KEYS = {
  selection: 'moveSelectionColor',
  tool: 'toolColor',
  stock: 'stockColor'
};

function rayHitsAABB(ray, arr, o, pad) {
  const ox = ray.origin.x, oy = ray.origin.y, oz = ray.origin.z;
  const dx = ray.direction.x, dy = ray.direction.y, dz = ray.direction.z;
  let tmin = -Infinity, tmax = Infinity;
  if (Math.abs(dx) < 1e-12) {
    if (ox < arr[o] - pad || ox > arr[o + 3] + pad) return false;
  } else {
    const inv = 1 / dx;
    let t1 = (arr[o] - pad - ox) * inv;
    let t2 = (arr[o + 3] + pad - ox) * inv;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }
  if (Math.abs(dy) < 1e-12) {
    if (oy < arr[o + 1] - pad || oy > arr[o + 4] + pad) return false;
  } else {
    const inv = 1 / dy;
    let t1 = (arr[o + 1] - pad - oy) * inv;
    let t2 = (arr[o + 4] + pad - oy) * inv;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }
  if (Math.abs(dz) < 1e-12) {
    if (oz < arr[o + 2] - pad || oz > arr[o + 5] + pad) return false;
  } else {
    const inv = 1 / dz;
    let t1 = (arr[o + 2] - pad - oz) * inv;
    let t2 = (arr[o + 5] + pad - oz) * inv;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return false;
  }
  return tmax >= 0;
}

/**
 * One program, as a SimulationSession builds it. Moves are drawn in the
 * part's frame. Under a rotary frame the part turns by the playback turn
 * about the axis line while the tool stays upright, as on the machine: a
 * part point p shows at R(+turn)(p - axis), the inverse of the walker's
 * R(-turn), so the tool tip always sits on the path it is cutting. The
 * whole layer is shifted so the axis line passes through the origin, where
 * Renderer3D's radial frame draws it.
 * Each display class is a run of LineSegments in program order. Playback
 * reveals a class up to the current move through draw ranges, a dimmed copy
 * shows what is still to run, and a two-point line joins the last whole
 * segment to the tool. While stopped the whole program shows with no tool,
 * and the stock only once a run has started on it (startedFor).
 */
export class ProgramLayer3D {
  /** @param {Renderer3D} core */
  constructor(core) {
    this.core = core;
    // group: the shift that puts the rotary axis on the origin; pivot: on the
    // axis line, turns; part: the vertices, measured from the drawing's origin
    this.group = new THREE.Group();
    this.group.name = 'program';
    this.pivot = new THREE.Group();
    this.part = new THREE.Group();
    this.pivot.add(this.part);
    this.group.add(this.pivot);
    core.contentGroup.add(this.group);

    this.session = null;
    this.drawing = null;
    this.drawingRevision = -1;
    this.stockRevision = -1;
    this.classes = [];
    this.visible = {};
    for (const { name, option } of window.ToolpathProgram.MOVE_VIEW) {
      this.visible[name] = core.options.showToolpaths !== false && core.options[option] !== false;
    }
    this.axisPoint = new THREE.Vector3();
    this.chunkSize = 0; // segments per drawing buffer, set with the drawing
    this.complete = true;
    this.colors = {};
    this.background = new THREE.Color();
    this.highlight = null;
    this.marker = null;
    this.markerMaterial = null;
    this.markerTool = -1;
    this.markerHeight = 0;
    this.headClass = null;
    this.raycaster = null;
    this.stock = null;
    this.stockMode = 'off';
    this.stockMaterial = null;
    this.stockShown = false;
    this.startedFor = null; // The program a run has started on: its stock stays on show once it is stopped
    // The tiles of a block stock the camera saw at the last look, 1 by block number, as the
    // session has them; when that look was, and the timer for the next
    this.seenTiles = null;
    this.viewAt = 0;
    this.viewTimer = 0;
    this._local = new THREE.Vector3();
    this._stockSphere = new THREE.Sphere();
    this._reachSphere = new THREE.Sphere();
    this._reachDirty = true;
    this._invPart = new THREE.Matrix4();
    this._localRay = new THREE.Ray();
    this._segA = new THREE.Vector3();
    this._segB = new THREE.Vector3();
    this._ptRay = new THREE.Vector3();
    this._ptSeg = new THREE.Vector3();
    this._ndc = new THREE.Vector2();

    const headGeometry = new THREE.BufferGeometry();
    const headPosition = new THREE.BufferAttribute(new Float32Array(6), 3);
    headPosition.setUsage(THREE.DynamicDrawUsage);
    headGeometry.setAttribute('position', headPosition);
    // Empty, so fitToContent never frames the zeros the line holds while hidden
    headGeometry.boundingBox = new THREE.Box3();
    this.head = new THREE.Line(headGeometry, new THREE.LineBasicMaterial());
    this.head.frustumCulled = false;
    this.head.renderOrder = 3;
    this.head.visible = false;
    this.part.add(this.head);
    this.takeColors(core.options);
  }

  // Renderer3D's layer contract

  /**
   * The session whose arrays this layer draws, or null to clear it.
   * @param {?SimulationSession} session
   */
  attachSimulation(session) {
    this.session = session;
    this.drawingRevision = -1;
    this.stockRevision = -1;
    this.sync();
    this.showPosition(session?.position ?? null);
  }

  /**
   * Shows the program as it stands at a playback position: the part turned,
   * every class drawn up to there, the tool on it, the stock cut to it.
   * @param {?Object} position - SimulationSession.position; null or stopped shows the whole program
   */
  showPosition(position) {
    this.sync();
    if (!this.drawing) return;
    if (!position || position.state === 'stopped') {
      this.showWhole();
      return;
    }
    this.startedFor = this.session.program;
    const drawing = this.drawing;
    if (drawing.axis) {
      if (drawing.axis === 'y') {
        if (this.pivot.rotation.y !== position.turn) {
          this.pivot.rotation.set(0, position.turn, 0);
          this._reachDirty = true;
        }
      } else if (this.pivot.rotation.x !== position.turn) {
        this.pivot.rotation.set(position.turn, 0, 0);
        this._reachDirty = true;
      }
    }
    this.setMarker(position.tool);
    this.marker?.position.set(...position.machine);
    if (this.marker) this.marker.visible = true;
    const count = this.session.program.count;
    this.complete = position.move >= count - 1 && position.f >= 1;
    let head = null;
    for (const cls of this.classes) {
      if (cls.count === 0) continue;
      const j = lowerBound(cls.moves, position.move);
      let drawn = j < cls.moves.length ? cls.starts[j] : cls.count;
      if (j < cls.moves.length && cls.moves[j] === position.move) {
        const end = j + 1 < cls.moves.length ? cls.starts[j + 1] : cls.count;
        const span = end - drawn;
        const whole = Math.min(span, Math.floor(position.f * span));
        // From the end of the last whole segment, or from the start of the move
        if (whole < span) head = { cls, segment: whole > 0 ? drawn + whole - 1 : drawn, atEnd: whole > 0 };
        drawn += whole;
      }
      const showClass = this.visible[cls.name];
      for (const chunk of cls.chunks) {
        const played = Math.min(Math.max(drawn - chunk.first, 0), chunk.count);
        chunk.lines.geometry.setDrawRange(0, played * 2);
        chunk.ghost.geometry.setDrawRange(played * 2, (chunk.count - played) * 2);
        chunk.lines.visible = showClass && played > 0;
        chunk.ghost.visible = showClass && played < chunk.count && !this.complete;
      }
    }
    this.updateHead(head, position.machine);
    this.setStockShown(true);
    this.stock?.apply();
    this.core.requestRender();
  }

  /**
   * Draws moves first..end-1 over everything, in the selection colour.
   * @param {?{first: number, end: number}} range - null clears it
   */
  setHighlight(range) {
    this.clearHighlight();
    if (!range || !this.drawing || range.end <= range.first) return;
    const pieces = [];
    const kinds = this.session.classes;
    for (let move = range.first; move < range.end; move++) {
      const cls = this.classes[kinds[move]];
      if (!cls || cls.count === 0) continue;
      const j = lowerBound(cls.moves, move);
      if (cls.moves[j] !== move) continue;
      const end = j + 1 < cls.moves.length ? cls.starts[j + 1] : cls.count;
      for (let segment = cls.starts[j]; segment < end; segment++) {
        const chunk = cls.chunks[Math.floor(segment / this.chunkSize)];
        const source = chunk.positions;
        const o = (segment - chunk.first) * 6;
        for (let k = 0; k < 6; k++) {
          pieces.push(source[o + k]);
        }
      }
    }
    if (pieces.length === 0) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(pieces, 3));
    this.highlight = new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({
      color: this.colors.selection,
      depthTest: false,
      transparent: true
    }));
    this.highlight.frustumCulled = false;
    this.highlight.renderOrder = 4;
    this.part.add(this.highlight);
    this.core.requestRender();
  }

  /** The Rendering panel's toggles: Show Toolpaths over each class's own, and Wireframe. */
  setOptions(options) {
    const shown = options.showToolpaths !== false;
    for (const { name, option } of window.ToolpathProgram.MOVE_VIEW) {
      this.visible[name] = shown && options[option] !== false;
    }
    for (const cls of this.classes) {
      for (const chunk of cls.chunks) {
        // The draw ranges hold what the last position left to each: an empty one stays hidden
        chunk.lines.visible = this.visible[cls.name] && chunk.lines.geometry.drawRange.count > 0;
        chunk.ghost.visible = this.visible[cls.name] && chunk.ghost.geometry.drawRange.count > 0 && !this.complete;
      }
    }
    if (this.headClass && !this.visible[this.headClass.name]) this.head.visible = false;
    this.stock?.setWireframe(options.stockWireframe === true);
  }

  /** The palette after a theme change: the core's options, the theme's colours merged in. */
  setColors(options) {
    this.takeColors(options);
    for (const cls of this.classes) {
      cls.material?.color.set(this.colors[cls.name]);
      cls.ghostMaterial?.color.copy(this.unplayedColor(cls.name));
    }
    if (this.headClass) this.head.material.color.set(this.colors[this.headClass.name]);
    this.highlight?.material.color.set(this.colors.selection);
    this.markerMaterial?.color.set(this.colors.tool);
    this.stock?.setColor(this.colors.stock);
  }

  /**
   * This layer's colours: its move classes' from the theme, the rest from the core's palette. A
   * colour the theme leaves out stays.
   */
  takeColors(options) {
    const style = getComputedStyle(document.documentElement);
    for (const { name, color } of window.ToolpathProgram.MOVE_VIEW) {
      const value = style.getPropertyValue(`--color-render3d-move-${color}`).trim();
      if (value) this.colors[name] = value;
    }
    for (const [name, key] of Object.entries(COLOR_KEYS)) {
      if (options[key]) this.colors[name] = options[key];
    }
    if (options.background) this.background.set(options.background);
  }

  /** A move still to run: its class colour mixed toward the background. */
  unplayedColor(name) {
    return new THREE.Color(this.colors[name]).lerp(this.background, UNPLAYED_MIX);
  }

  /**
   * The move under a click, among the classes shown, whether playback has
   * reached it or not.
   * @returns {?{move: number, line: number, layer: string}}
   */
  pick(cssX, cssY) {
    if (!this.drawing) return null;
    const camera = this.core.camera;
    const canvas = this.core.renderer.domElement;
    if (!this.raycaster) this.raycaster = new THREE.Raycaster();
    this._ndc.set((cssX / (canvas.clientWidth || 1)) * 2 - 1, -(cssY / (canvas.clientHeight || 1)) * 2 + 1);
    this.raycaster.setFromCamera(this._ndc, camera);
    const distance = this.core.orbitTool?.radius ?? camera.position.length();
    const perPixel = (2 * distance * Math.tan((camera.fov * Math.PI) / 360)) / (canvas.clientHeight || 1);
    const threshold = perPixel * PICK_PIXELS;
    const thresholdSq = threshold * threshold;
    this.part.updateWorldMatrix(true, false);
    this._invPart.copy(this.part.matrixWorld).invert();
    this._localRay.copy(this.raycaster.ray).applyMatrix4(this._invPart);
    const localRay = this._localRay;
    // Segment to block, and block to super-block, as the walker indexed them
    const { blockShift, superShift } = this.drawing;
    const superSegShift = blockShift + superShift;
    let bestMove = -1;
    let bestRayDist = Infinity;
    const scanRange = (cls, chunk, startSeg, endSeg) => {
      if (endSeg <= startSeg) return;
      const pos = chunk.positions;
      const sb0 = startSeg >> superSegShift,
        sb1 = (endSeg - 1) >> superSegShift;
      for (let sb = sb0; sb <= sb1; sb++) {
        if (!rayHitsAABB(localRay, chunk.supers, sb * 6, threshold)) continue;
        const b0 = Math.max(sb << superShift, startSeg >> blockShift);
        const b1 = Math.min(((sb + 1) << superShift) - 1, (endSeg - 1) >> blockShift);
        for (let b = b0; b <= b1; b++) {
          if (!rayHitsAABB(localRay, chunk.blocks, b * 6, threshold)) continue;
          const s0 = Math.max(b << blockShift, startSeg);
          const s1 = Math.min(((b + 1) << blockShift) - 1, endSeg - 1);
          for (let s = s0; s <= s1; s++) {
            const p = s * 6;
            this._segA.set(pos[p], pos[p + 1], pos[p + 2]);
            this._segB.set(pos[p + 3], pos[p + 4], pos[p + 5]);
            const d2 = localRay.distanceSqToSegment(this._segA, this._segB, this._ptRay, this._ptSeg);
            if (d2 <= thresholdSq) {
              const rayDist = localRay.origin.distanceTo(this._ptRay);
              if (rayDist < bestRayDist) {
                bestRayDist = rayDist;
                bestMove = cls.moves[lowerBound(cls.starts, chunk.first + s + 1) - 1];
              }
            }
          }
        }
      }
    };
    for (const cls of this.classes) {
      if (!this.visible[cls.name]) continue;
      for (const chunk of cls.chunks) {
        const showLines = chunk.lines.visible;
        const showGhost = chunk.ghost.visible;
        if (!showLines && !showGhost) continue;
        const lRange = chunk.lines.geometry.drawRange;
        const gRange = chunk.ghost.geometry.drawRange;
        const lStart = lRange.start >> 1;
        const lEnd = Math.min(chunk.count, (lRange.start + lRange.count) >> 1);
        const gStart = gRange.start >> 1;
        const gEnd = Math.min(chunk.count, (gRange.start + gRange.count) >> 1);
        if (showLines && showGhost && lEnd === gStart && lStart < gEnd) {
          scanRange(cls, chunk, lStart, gEnd);
        } else {
          if (showLines) scanRange(cls, chunk, lStart, lEnd);
          if (showGhost) scanRange(cls, chunk, gStart, gEnd);
        }
      }
    }
    return bestMove < 0 ? null : { move: bestMove, line: this.session.program.line[bestMove], layer: 'program' };
  }

  /**
   * A world-frame sphere round everything this layer may draw - the
   * program in every turn, the tool on it, the stock - for the view's depth
   * range; null with nothing drawn.
   */
  reach() {
    const sphere = this.drawing?.sphere;
    if (!sphere) return null;
    if (this._reachDirty) {
      this._reachDirty = false;
      const out = this._reachSphere;
      // The axis point is the world origin: the shift takes it there
      out.center.set(...sphere.center).sub(this.axisPoint);
      out.radius = sphere.radius + this.markerHeight;
      if (this.stock && this.stockShown) {
        this.part.updateWorldMatrix(true, false);
        this._stockSphere.copy(this.stock.bounds).applyMatrix4(this.part.matrixWorld);
        out.union(this._stockSphere);
      }
    }
    return this._reachSphere;
  }

  /**
   * After each frame drawn: at most every VIEW_MS, which tiles of a block stock the camera
   * sees, given to the session when that changes, so the stock worker meshes those first. A
   * blank turns with the part, so it never leaves a tile out.
   */
  drawn() {
    if (this.viewTimer || !this.seenTiles) return;
    const wait = Math.max(0, this.viewAt + VIEW_MS - performance.now());
    this.viewTimer = setTimeout(() => {
      this.viewTimer = 0;
      this.viewAt = performance.now();
      const { stock, session, seenTiles } = this;
      if (!stock || !session || !seenTiles) return;
      // The stock detail's cull: tiles this many past the view's edges count as on screen
      const tiles = session.context?.stock.cull ?? 0;
      const pad = tiles * window.StockMesher.TILE * stock.surface.cell;
      if (stock.seen(this.core.camera, pad, seenTiles)) session.setView(seenTiles.slice());
    }, wait);
  }

  dispose() {
    this.clear();
    this.core.contentGroup.remove(this.group);
    this.head.geometry.dispose();
    this.head.material.dispose();
  }

  // Building

  /** Rebuilds what the session rebuilt since the last look: the drawing, the stock. */
  sync() {
    const session = this.session;
    if (!session?.drawing) {
      if (this.drawing) this.clear();
      return;
    }
    if (session.drawingRevision !== this.drawingRevision) {
      this.drawingRevision = session.drawingRevision;
      this.setDrawing(session.drawing);
      this.stockRevision = -1;
    }
    const { mode, material } = session.context.stock;
    if (session.stockRevision !== this.stockRevision) {
      this.stockRevision = session.stockRevision;
      this.setStock(session.surface, mode, material);
    } else if (mode !== this.stockMode || material !== this.stockMaterial) {
      this.stockMode = mode;
      this.stockMaterial = material;
      this.stock?.setLook(mode, material);
    }
  }

  setDrawing(drawing) {
    this.clear();
    this.drawing = drawing;
    this.chunkSize = drawing.chunk;
    this._reachDirty = true;
    const axisPoint = drawing.axisPoint ?? [0, 0, 0];
    this.axisPoint.set(...axisPoint);
    this.group.position.copy(this.axisPoint).negate();
    this.pivot.position.copy(this.axisPoint);
    this.pivot.rotation.set(0, 0, 0);
    this.part.position.set(...drawing.origin).sub(this.axisPoint);
    this.classes = drawing.classes.map(source => {
      const cls = { ...source, chunks: [], material: null, ghostMaterial: null };
      if (source.count === 0) return cls;
      cls.material = new THREE.LineBasicMaterial({ color: this.colors[source.name] });
      // Moves still to run lie in stock not cut yet: they skip the depth test, so a solid stock
      // never hides what is left of the program
      cls.ghostMaterial = new THREE.LineBasicMaterial({
        color: this.unplayedColor(source.name),
        depthTest: false,
        depthWrite: false
      });
      for (const chunk of source.chunks) {
        // The ghost shares the vertex buffer: one upload, two draw ranges, the played segments
        // in the lines and the rest in the ghost
        const position = new THREE.BufferAttribute(chunk.positions, 3);
        // Every chunk has at least one super-block, and their corners bound it
        const box = new THREE.Box3().setFromArray(chunk.supers);
        const lines = this.addLines(position, cls.material, 2, box);
        const ghost = this.addLines(position, cls.ghostMaterial, 1, box);
        cls.chunks.push({ ...chunk, lines, ghost });
      }
      return cls;
    });
    this.frameDrawing();
  }

  addLines(position, material, renderOrder, box) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', position);
    geometry.boundingBox = box;
    geometry.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
    const lines = new THREE.LineSegments(geometry, material);
    lines.renderOrder = renderOrder;
    this.part.add(lines);
    return lines;
  }

  /**
   * The scene's frame for the drawing: the radial one about its rotary axis
   * with the ground grid under the part's widest turn, or the Cartesian one;
   * the grid sized to cover the program in round steps.
   */
  frameDrawing() {
    const drawing = this.drawing;
    const box = drawing.box;
    const axis = this.axisPoint;
    let half = MIN_GRID_HALF;
    if (box && drawing.axis) {
      const along = drawing.axis === 'y' ? [box.minY - axis.y, box.maxY - axis.y] : [box.minX - axis.x, box.maxX - axis.x];
      half = Math.max(Math.abs(along[0]), Math.abs(along[1]), drawing.around);
    } else if (box) {
      half = Math.max(Math.abs(box.minX), Math.abs(box.maxX), Math.abs(box.minY), Math.abs(box.maxY));
    }
    // The grid's span: the smallest of 1, 2 or 5 times a power of ten that holds the moves
    const need = Math.max(half, MIN_GRID_HALF) * GRID_MARGIN;
    const power = 10 ** Math.floor(Math.log10(need));
    const nice = [1, 2, 5, 10].find((m) => m * power >= need) * power;
    this.core.setGrid(2 * nice, GRID_CELLS);
    this.core.setRadialGrid(drawing.axis ? -drawing.around * GROUND_GAP : null);
    this.core.setFrameAxis(drawing.axis);
  }

  /** The tool drawn at the tip, from the profile it cuts with, upright in the machine's frame. */
  setMarker(index) {
    if (index === this.markerTool && this.marker) return;
    this.removeMarker();
    const profile = this.session.profiles[index];
    if (!profile) return;
    this.markerTool = index;
    const tool = this.session.context.tools[index];
    const radius = profile.kernelRadius;
    const height = Math.max(tool?.geometry.cuttingLength ?? 0, 3 * (tool?.geometry.diameter ?? 2 * radius));
    // The silhouette from the tip outwards along h(d), then up the side
    const points = [new THREE.Vector2(0, 0)];
    for (let k = 1; k <= MARKER_PROFILE_STEPS; k++) {
      const d = radius * k / MARKER_PROFILE_STEPS;
      points.push(new THREE.Vector2(d, Math.min(profile.h(d), height)));
    }
    points.push(new THREE.Vector2(radius, height), new THREE.Vector2(0, height));
    const geometry = new THREE.LatheGeometry(points, MARKER_SIDES);
    // Lathe turns about +Y: the tool's axis is +Z
    geometry.rotateX(Math.PI / 2);
    const material = new THREE.MeshStandardMaterial({ color: this.colors.tool, side: THREE.DoubleSide });
    this.marker = new THREE.Mesh(geometry, material);
    this.marker.name = 'tool';
    // After the ghosts, which write no depth: the tool covers the moves behind it
    this.marker.renderOrder = 3;
    this.markerMaterial = material;
    this.markerHeight = height;
    this._reachDirty = true;
    this.group.add(this.marker);
  }

  removeMarker() {
    if (!this.marker) return;
    this.group.remove(this.marker);
    this.marker.geometry.dispose();
    this.markerMaterial.dispose();
    this.marker = null;
    this.markerMaterial = null;
    this.markerTool = -1;
    this.markerHeight = 0;
    this._reachDirty = true;
  }

  /** @param {?{cls: Object, segment: number, atEnd: boolean}} head */
  updateHead(head, machine) {
    const line = this.head;
    if (!head || !this.visible[head.cls.name]) {
      line.visible = false;
      return;
    }
    const chunk = head.cls.chunks[Math.floor(head.segment / this.chunkSize)];
    const vertex = (head.segment - chunk.first) * 2 + (head.atEnd ? 1 : 0);
    const source = chunk.positions;
    const target = line.geometry.getAttribute('position');
    target.array[0] = source[vertex * 3];
    target.array[1] = source[vertex * 3 + 1];
    target.array[2] = source[vertex * 3 + 2];
    // The tool tip in the part's frame, as the part is turned now
    this.part.updateWorldMatrix(true, false);
    const local = this.part.worldToLocal(this.group.localToWorld(this._local.set(...machine)));
    target.array[3] = local.x;
    target.array[4] = local.y;
    target.array[5] = local.z;
    target.needsUpdate = true;
    if (head.cls !== this.headClass) {
      this.headClass = head.cls;
      line.material.color.set(this.colors[head.cls.name]);
    }
    line.visible = true;
  }

  /**
   * The whole program: every class drawn in full, no tool, the part unturned; the stock only
   * once the program has played.
   */
  showWhole() {
    if (this.pivot.rotation.x !== 0 || this.pivot.rotation.y !== 0) {
      this.pivot.rotation.set(0, 0, 0);
      this._reachDirty = true;
    }
    this.complete = true;
    for (const cls of this.classes) {
      const showClass = this.visible[cls.name];
      for (const chunk of cls.chunks) {
        chunk.lines.geometry.setDrawRange(0, chunk.count * 2);
        chunk.ghost.geometry.setDrawRange(0, 0);
        chunk.lines.visible = showClass && chunk.count > 0;
        chunk.ghost.visible = false;
      }
    }
    this.head.visible = false;
    if (this.marker) this.marker.visible = false;
    // A program not played yet shows no stock; once played, the stock stays, as Stop leaves it
    const started = this.session !== null && this.startedFor === this.session.program;
    this.setStockShown(started);
    if (started) this.stock?.apply();
    this.core.requestRender();
  }

  /**
   * The stock a run carves, in the part's frame so it turns with the part.
   * @param {?StockTiles} surface
   * @param {'off'|'ghost'|'solid'} mode
   * @param {string} material - a stock look's name (simulation.stockMaterial)
   */
  setStock(surface, mode, material) {
    this.clearStock();
    this.stockMode = mode;
    this.stockMaterial = material;
    this._reachDirty = true;
    if (!surface || mode === 'off') return;
    this.stock = new StockSurfaceMesh3D(surface, this.colors.stock, mode, material);
    this.stock.setWireframe(this.core.options.stockWireframe === true);
    this.stock.object.visible = this.stockShown;
    this.part.add(this.stock.object);
    // Unknown at first, so the first look goes to the session whatever the camera sees
    this.seenTiles = surface.block ? new Uint8Array(surface.blocks.length).fill(2) : null;
    this.core.requestRender();
  }

  setStockShown(shown) {
    if (shown === this.stockShown) return;
    this.stockShown = shown;
    this._reachDirty = true;
    if (this.stock) this.stock.object.visible = shown;
  }

  clearStock() {
    if (!this.stock) return;
    this.part.remove(this.stock.object);
    this.stock.dispose();
    this.stock = null;
    clearTimeout(this.viewTimer);
    this.viewTimer = 0;
    this.seenTiles = null;
    this._reachDirty = true;
    this.core.requestRender();
  }

  clearHighlight() {
    if (!this.highlight) return;
    this.part.remove(this.highlight);
    this.highlight.geometry.dispose();
    this.highlight.material.dispose();
    this.highlight = null;
    this.core.requestRender();
  }

  clear() {
    this.clearStock();
    for (const cls of this.classes) {
      for (const chunk of cls.chunks) {
        for (const object of [chunk.lines, chunk.ghost]) {
          this.part.remove(object);
          object.geometry.dispose();
        }
      }
      cls.material?.dispose();
      cls.ghostMaterial?.dispose();
    }
    this.classes = [];
    this.clearHighlight();
    this.removeMarker();
    this.head.visible = false;
    this.headClass = null;
    this.drawing = null;
    this.complete = true;
    this.group.position.set(0, 0, 0);
    this.pivot.position.set(0, 0, 0);
    this.pivot.rotation.set(0, 0, 0);
    this.part.position.set(0, 0, 0);
    this._reachDirty = true;
    this.core.requestRender();
  }
}