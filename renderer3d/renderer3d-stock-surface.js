/*!
 * @file        renderer3d/renderer3d-stock-surface.js
 * @description The carved stock's meshes, for any 3D layer that shows a simulated stock
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import * as THREE from 'three/webgpu';
import { mix, positionLocal, step, uniform } from 'three/tsl';
import { STOCK_OPACITY, STOCK_ORDER } from './renderer3d-core.js';

// How the stock looks, by simulation.stockMaterial; plain takes the theme's stock colour. A
// look's layer lies on its base, `depth` mm thick, so a cut deeper than that shows the base.
// Phong: a highlight that reads as sheen without an environment to reflect
const LOOKS = {
  plain: { base: { specular: 0x111111, shininess: 8 } },
  pcb: {
    base: { color: 0xc8bb84, specular: 0x222222, shininess: 12 }, // FR-4
    layer: { depth: 0.035, color: 0xd5874a, specular: 0xffc8a0, shininess: 60 }, // 1 oz copper
  },
  wood: { base: { color: 0xc49a6c, specular: 0x0a0a0a, shininess: 4 } },
  aluminium: { base: { color: 0xc4c8cd, specular: 0x8a8a8a, shininess: 40 } },
};
const NO_LAYER = 1e9; // a layer floor no stock reaches
const CHUNK = 4; // tiles along a side of one stock mesh
const WIRE_COLOR = 0x33dd55; // the stock's wireframe
const GROWTH = 1.5; // a slot holds this many times what its tile needs when laid out
const MIN_SLOT = 64; // vertices a slot holds at least, with three indices each
const COMPACT_MS = 2000; // ms a roomy chunk goes unwritten before it is laid out tight again
const COMPACT_BUDGET_MS = 4; // ms of layouts one pass of compact() takes at most
const STATS_MS = 5000; // ms between two debug lines on chunk writes
const NO_MESHES = new Map(); // a layout that only moves the tiles it has

const emptyStats = (since) => ({ since, writes: 0, layouts: 0, compacted: 0, ms: 0, bytes: 0 });

/**
 * The carved stock of a StockTiles: a mesh per chunk of its tiles, CHUNK tiles a side, and one
 * for the edge. Each tile has a slot of its own in its chunk's buffers, and its new triangles go
 * into the slot in place, so only the slot's ranges are uploaded. Indices a slot does not use
 * are triangles at the slot's first vertex, which draw nothing, so the whole index draws with no
 * draw range: three builds a wireframe from the whole index. A tile that outgrows its slot lays
 * its chunk out again, into new buffers with room to spare, since three frees a buffer's GPU
 * copy only with its geometry; so does a chunk left roomy once its tiles settle. Positions and
 * normals are in the part frame the tiles measure from, and a look's layer is picked by height
 * in that frame.
 * Any layer can hold one: it draws in whatever group its `object` joins, so a stock that turns
 * with the part goes in the group that turns.
 */
export class StockSurfaceMesh3D {
  /**
   * @param {StockTiles} surface
   * @param {string} color - the theme's stock colour, for the plain look
   * @param {'ghost'|'solid'} mode
   * @param {string} material - a look's name (simulation.stockMaterial); any other shows plain
   */
  constructor(surface, color, mode, material) {
    this.surface = surface;
    this.themeColor = color;
    this.kind = 'plain';
    this.ghost = null;
    const u = {
      baseColor: uniform(new THREE.Color()),
      baseSpecular: uniform(new THREE.Color()),
      baseShininess: uniform(1),
      layerColor: uniform(new THREE.Color()),
      layerSpecular: uniform(new THREE.Color()),
      layerShininess: uniform(1),
      layerFloor: uniform(NO_LAYER),
    };
    this.uniforms = u;
    const onLayer = step(u.layerFloor, positionLocal.z);
    this.look = {
      color: mix(u.baseColor, u.layerColor, onLayer),
      specular: mix(u.baseSpecular, u.layerSpecular, onLayer),
      shininess: mix(u.baseShininess, u.layerShininess, onLayer),
    };
    this.material = this.shaded(new THREE.MeshPhongNodeMaterial());
    this.edgeMaterial = this.shaded(new THREE.MeshPhongNodeMaterial({ flatShading: true }));
    // The wireframe's, made when it is first shown
    this.wire = null;
    // Cutting only takes material away: the stock's extent bounds it for good
    const { min, max } = surface.extent();
    this.top = max[2];
    this.bounds = new THREE.Box3(
      new THREE.Vector3(...min),
      new THREE.Vector3(...max),
    ).getBoundingSphere(new THREE.Sphere());
    this.object = new THREE.Group();
    this.object.name = 'stock';
    // Since the last debug line on them: tiles written in place, chunks laid out for a tile that
    // outgrew its slot and chunks compacted, their ms and the bytes they uploaded
    this.stats = emptyStats(performance.now());
    this.places = new Array(surface.blocks.length); // each block's {chunk, k}: its chunk, its slot
    this.loose = new Set(); // chunks with room to spare, laid out tight once quiet
    this.compactTimer = 0;
    // seen()'s scratch, and the view it last looked from
    this._view = new THREE.Matrix4();
    this._lastView = new THREE.Matrix4().makeScale(0, 0, 0);
    this._frustum = new THREE.Frustum();
    this._box = new THREE.Box3();
    // Triangles that came before the renderer: they go in with the first layout
    const meshed = surface.takeMeshed();
    this.chunkCols = Math.ceil(surface.blockCols / CHUNK);
    this.chunks = [];
    for (let cr = 0; cr < Math.ceil(surface.blockRows / CHUNK); cr++) {
      for (let cc = 0; cc < this.chunkCols; cc++) {
        const blocks = [];
        const box = new THREE.Box3();
        for (let br = cr * CHUNK; br < Math.min(surface.blockRows, (cr + 1) * CHUNK); br++) {
          for (let bc = cc * CHUNK; bc < Math.min(surface.blockCols, (cc + 1) * CHUNK); bc++) {
            const block = surface.blocks[br * surface.blockCols + bc];
            blocks.push(block);
            box.expandByPoint(new THREE.Vector3(...block.min));
            box.expandByPoint(new THREE.Vector3(...block.max));
          }
        }
        const chunk = {
          blocks,
          slots: blocks.map(() => ({ v0: 0, vCap: 0, vCount: 0, i0: 0, iCap: 0, iCount: 0 })),
          box,
          sphere: box.getBoundingSphere(new THREE.Sphere()),
          mesh: new THREE.Mesh(new THREE.BufferGeometry(), this.material),
          vertexRoom: 0, // what its buffers hold
          indexRoom: 0,
          triangles: 0,
          writtenAt: 0, // when a tile of it was last written
        };
        blocks.forEach((block, k) => (this.places[block.number] = { chunk, k }));
        this.object.add(chunk.mesh);
        const fresh = new Map(
          blocks.map((block, k) => [k, meshed?.get(block.number) ?? block.flat]),
        );
        this.layout(chunk, fresh);
        this.chunks.push(chunk);
      }
    }
    const edge = surface.edge;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(edge.positions, 3));
    geometry.setIndex(new THREE.BufferAttribute(edge.index, 1));
    geometry.boundingBox = new THREE.Box3(
      new THREE.Vector3(...edge.min),
      new THREE.Vector3(...edge.max),
    );
    geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere());
    this.edgeMesh = new THREE.Mesh(geometry, this.edgeMaterial);
    this.object.add(this.edgeMesh);
    this.setLook(mode, material);
    // What the surface did to the edge before now is in the positions just read
    surface.takeEdge();
    let bytes = 0;
    for (const chunk of this.chunks) bytes += this.bytesOf(chunk);
    this.debug(
      `${surface.blocks.length} tiles in ${this.chunks.length} meshes, ` +
        `${surface.triangles()} triangles, ${(bytes / 1048576).toFixed(1)} MB`,
    );
  }

  /** Look, then shape: every material of the stock shares the look's nodes. */
  shaded(material) {
    material.colorNode = this.look.color;
    material.specularNode = this.look.specular;
    material.shininessNode = this.look.shininess;
    // Behind the paths cut into it, which lie on its surface
    material.polygonOffset = true;
    material.polygonOffsetFactor = 1;
    material.polygonOffsetUnits = 1;
    return material;
  }

  /**
   * Lays a chunk's slots out afresh, into new buffers, each slot GROWTH times what its tile
   * holds: the tiles in `fresh` (slot to mesh) written from their meshes, every other copied
   * from where it stood. The buffers keep three's default usage: under WebGPU a dynamic one is
   * uploaded whole every frame, written or not.
   * @returns {number} the bytes it uploads
   */
  layout(chunk, fresh) {
    const was = chunk.slots;
    const old = chunk.mesh.geometry;
    const oldPosition = old.getAttribute('position')?.array;
    const oldNormal = old.getAttribute('normal')?.array;
    const oldIndex = old.index?.array;
    let vertexRoom = 0,
      indexRoom = 0;
    const slots = was.map((slot, k) => {
      const mesh = fresh.get(k);
      const vCount = mesh ? mesh.positions.length / 3 : slot.vCount;
      const iCount = mesh ? mesh.index.length : slot.iCount;
      const vCap = Math.max(MIN_SLOT, Math.ceil(vCount * GROWTH));
      // Whole triangles, and 16-bit indices in whole 4-byte words: GPU writes go by words
      const iCap = 6 * Math.ceil(Math.max(3 * MIN_SLOT, iCount * GROWTH) / 6);
      const next = { v0: vertexRoom, vCap, vCount, i0: indexRoom, iCap, iCount };
      vertexRoom += vCap;
      indexRoom += iCap;
      return next;
    });
    const position = new Float32Array(3 * vertexRoom);
    const normal = new Float32Array(3 * vertexRoom);
    const index = new (vertexRoom > 65535 ? Uint32Array : Uint16Array)(indexRoom);
    let triangles = 0;
    slots.forEach((slot, k) => {
      const { v0, vCount, i0, iCount } = slot;
      const mesh = fresh.get(k);
      if (mesh) {
        position.set(mesh.positions, 3 * v0);
        normal.set(mesh.normals, 3 * v0);
        const src = mesh.index;
        for (let j = 0; j < iCount; j++) index[i0 + j] = src[j] + v0;
      } else {
        const from = was[k];
        position.set(oldPosition.subarray(3 * from.v0, 3 * (from.v0 + vCount)), 3 * v0);
        normal.set(oldNormal.subarray(3 * from.v0, 3 * (from.v0 + vCount)), 3 * v0);
        const shift = v0 - from.v0;
        for (let j = 0; j < iCount; j++) index[i0 + j] = oldIndex[from.i0 + j] + shift;
      }
      index.fill(v0, i0 + iCount, i0 + slot.iCap);
      triangles += iCount / 3;
    });
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
    geometry.boundingBox = chunk.box;
    geometry.boundingSphere = chunk.sphere;
    // A new mesh, not a new geometry on the old one: three builds its draw state for the mesh
    // afresh, and never draws with buffers of a geometry let go
    const mesh = new THREE.Mesh(geometry, chunk.mesh.material);
    mesh.renderOrder = chunk.mesh.renderOrder;
    mesh.visible = triangles > 0;
    this.object.remove(chunk.mesh);
    this.object.add(mesh);
    old.dispose();
    chunk.mesh = mesh;
    chunk.slots = slots;
    chunk.vertexRoom = vertexRoom;
    chunk.indexRoom = indexRoom;
    chunk.triangles = triangles;
    return this.bytesOf(chunk);
  }

  /**
   * A tile's new triangles into its slot, in place: only the slot's ranges are uploaded, and
   * the indices its last triangles used past the new end draw nothing.
   * @returns {number} the bytes it uploads
   */
  write(chunk, k, mesh) {
    const slot = chunk.slots[k];
    const { v0, i0 } = slot;
    const vCount = mesh.positions.length / 3;
    const iCount = mesh.index.length;
    const geometry = chunk.mesh.geometry;
    const position = geometry.getAttribute('position');
    const normal = geometry.getAttribute('normal');
    const index = geometry.index;
    position.array.set(mesh.positions, 3 * v0);
    normal.array.set(mesh.normals, 3 * v0);
    const src = mesh.index;
    const out = index.array;
    for (let j = 0; j < iCount; j++) out[i0 + j] = src[j] + v0;
    const used = Math.max(iCount, slot.iCount);
    out.fill(v0, i0 + iCount, i0 + used);
    if (vCount > 0) {
      position.addUpdateRange(3 * v0, 3 * vCount);
      normal.addUpdateRange(3 * v0, 3 * vCount);
      position.needsUpdate = true;
      normal.needsUpdate = true;
    }
    if (used > 0) {
      index.addUpdateRange(i0, used + (used & 1));
      index.needsUpdate = true;
    }
    chunk.triangles += (iCount - slot.iCount) / 3;
    chunk.mesh.visible = chunk.triangles > 0;
    slot.vCount = vCount;
    slot.iCount = iCount;
    return 24 * vCount + out.BYTES_PER_ELEMENT * (used + (used & 1));
  }

  /** Whether a chunk's buffers hold over twice what a layout of its tiles now would give them. */
  roomy(chunk) {
    let need = 0;
    for (const slot of chunk.slots) need += Math.max(3 * MIN_SLOT, slot.iCount * GROWTH);
    return chunk.indexRoom > 2 * need;
  }

  /**
   * Which tiles the camera sees, as 1 or 0 by block number into `out`: those whose box, `pad`
   * mm wider each way across the stock, meets the view's frustum as the last frame drew it.
   * @returns {boolean} whether `out` changed
   */
  seen(camera, pad, out) {
    const view = this._view
      .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
      .multiply(this.object.matrixWorld);
    if (view.equals(this._lastView)) return false;
    this._lastView.copy(view);
    this._frustum.setFromProjectionMatrix(view, camera.coordinateSystem);
    const box = this._box;
    let changed = false;
    for (const block of this.surface.blocks) {
      box.min.set(block.min[0] - pad, block.min[1] - pad, block.min[2]);
      box.max.set(block.max[0] + pad, block.max[1] + pad, block.max[2]);
      const on = this._frustum.intersectsBox(box) ? 1 : 0;
      if (out[block.number] === on) continue;
      out[block.number] = on;
      changed = true;
    }
    return changed;
  }

  /** The bytes a chunk's buffers take. */
  bytesOf(chunk) {
    const index = chunk.mesh.geometry.index;
    return chunk.vertexRoom * 24 + (index ? index.array.byteLength : 0);
  }

  /**
   * The stock as green lines along its triangles, unfilled. Its material comes with the first
   * call that turns it on.
   */
  setWireframe(on) {
    if (on && !this.wire) {
      this.wire = new THREE.MeshBasicNodeMaterial({ wireframe: true });
      // NOTE - A colour node, as the shaded materials have: three refreshes a node material's
      // geometry before every draw, so the wireframe index it rebuilds for a chunk written since
      // the last frame is uploaded before the draw that binds it
      this.wire.colorNode = uniform(new THREE.Color(WIRE_COLOR));
    }
    for (const chunk of this.chunks) chunk.mesh.material = on ? this.wire : this.material;
    this.edgeMesh.material = on ? this.wire : this.edgeMaterial;
  }

  /**
   * @param {'ghost'|'solid'} mode
   * @param {string} material - a look's name; any other shows plain
   */
  setLook(mode, material) {
    const ghost = mode === 'ghost';
    // Blending and depth writes are pipeline state, rebuilt only when they change
    if (ghost !== this.ghost) {
      this.ghost = ghost;
      for (const shaded of [this.material, this.edgeMaterial]) {
        shaded.transparent = ghost;
        shaded.opacity = ghost ? STOCK_OPACITY : 1;
        shaded.depthWrite = !ghost;
        shaded.needsUpdate = true;
      }
      for (const mesh of this.object.children) mesh.renderOrder = ghost ? STOCK_ORDER : 0;
    }
    this.kind = LOOKS[material] ? material : 'plain';
    const { base, layer } = LOOKS[this.kind];
    const u = this.uniforms;
    u.baseColor.value.set(base.color ?? this.themeColor);
    u.baseSpecular.value.set(base.specular);
    u.baseShininess.value = base.shininess;
    // A layer lies on a block's top; a blank turns, so it shows its base
    u.layerFloor.value = layer && this.surface.block ? this.top - layer.depth : NO_LAYER;
    if (layer) {
      u.layerColor.value.set(layer.color);
      u.layerSpecular.value.set(layer.specular);
      u.layerShininess.value = layer.shininess;
    }
  }

  /** The theme's stock colour, which the plain look shows. */
  setColor(color) {
    this.themeColor = color;
    if (this.kind === 'plain') this.uniforms.baseColor.value.set(color);
  }

  /**
   * Lays out tight the roomy chunks gone COMPACT_MS without a write, for COMPACT_BUDGET_MS at
   * most, and comes back for the rest: finals in slots sized for previews leave chunks drawing
   * mostly empty triangles. What shows stays the same, so no frame waits for it.
   */
  compact() {
    this.compactTimer = 0;
    const started = performance.now();
    let next = Infinity;
    for (const chunk of this.loose) {
      const quiet = started - chunk.writtenAt;
      if (quiet < COMPACT_MS) {
        next = Math.min(next, COMPACT_MS - quiet);
        continue;
      }
      if (performance.now() - started >= COMPACT_BUDGET_MS) {
        next = 0;
        break;
      }
      this.loose.delete(chunk);
      if (!this.roomy(chunk)) continue;
      this.stats.bytes += this.layout(chunk, NO_MESHES);
      this.stats.compacted++;
    }
    this.stats.ms += performance.now() - started;
    if (Number.isFinite(next)) this.compactTimer = setTimeout(() => this.compact(), next);
  }

  /**
   * Takes what the surface did since the last call: tiles with new triangles, written into
   * their slots, or their chunk laid out again once where one outgrows its slot; and the edge's
   * new floats. A chunk left roomy is laid out tight once quiet.
   */
  apply() {
    const surface = this.surface;
    const meshed = surface.takeMeshed();
    const now = performance.now();
    if (meshed) {
      const stats = this.stats;
      // Chunks to lay out again, each with its tiles' new triangles by slot
      const outgrown = new Map();
      for (const [number, mesh] of meshed) {
        const { chunk, k } = this.places[number];
        chunk.writtenAt = now;
        const fresh = outgrown.get(chunk);
        if (fresh) {
          fresh.set(k, mesh);
          continue;
        }
        const slot = chunk.slots[k];
        if (mesh.positions.length / 3 > slot.vCap || mesh.index.length > slot.iCap) {
          outgrown.set(chunk, new Map([[k, mesh]]));
          continue;
        }
        stats.bytes += this.write(chunk, k, mesh);
        stats.writes++;
        if (this.roomy(chunk)) this.loose.add(chunk);
      }
      for (const [chunk, fresh] of outgrown) {
        stats.bytes += this.layout(chunk, fresh);
        stats.layouts++;
      }
      stats.ms += performance.now() - now;
      if (now - stats.since >= STATS_MS) {
        const mb = (stats.bytes / 1048576 / ((now - stats.since) / 1000)).toFixed(1);
        const ms = Math.round(stats.ms);
        this.debug(
          `${stats.writes} tiles written, ${stats.layouts} chunks laid out and ` +
            `${stats.compacted} compacted in ${ms} ms, ${mb} MB/s uploaded`,
        );
        this.stats = emptyStats(now);
      }
    }
    if (this.loose.size > 0 && !this.compactTimer) {
      this.compactTimer = setTimeout(() => this.compact(), COMPACT_MS);
    }
    const range = surface.takeEdge();
    if (range) {
      const position = this.edgeMesh.geometry.getAttribute('position');
      position.addUpdateRange(range.from, range.to - range.from);
      position.needsUpdate = true;
    }
  }

  dispose() {
    clearTimeout(this.compactTimer);
    this.loose.clear();
    for (const chunk of this.chunks) chunk.mesh.geometry.dispose();
    this.edgeMesh.geometry.dispose();
    for (const material of [this.material, this.edgeMaterial, this.wire]) material?.dispose();
    this.chunks = [];
  }

  debug(message, data = null) {
    DebugLog.log('StockSurfaceMesh3D', message, data);
  }
}