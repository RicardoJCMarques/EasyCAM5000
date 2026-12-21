/*!
 * @file        simulation/simulation-mesher.js
 * @description Stock mesher - one block of a carved stock's heights into triangles: walls
 *              smoothed off the cell steps, simplified by quadric error, borders shared
 *              exactly with the next block, normals split at creases. A classic worker, and
 *              the same code in the page where there are no workers
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function () {
  'use strict';

  const ROOT = globalThis;
  const TILE = 64; // cells along a tile's side
  const HALO = 1; // vertices a tile reads beyond its own on every side
  // Tolerances in cells, so they scale with the detail
  // TODO(mesh-lod) - The same tolerance in every tile, however far from the camera // REVIEW - Outdated comment?
  // How far a decimated surface may stand off the surface it covers, where a job names no eps;
  // below, EPS_Z stands for the tile's tolerance, T.eps
  const EPS_Z = 0.1;
  const EPS_PLANE = 0.01; // a vertex this close to a plane lies on it
  const EPS_CHAIN = 0.1; // how far a simplified wall or crease may stand off its line
  const STEP_MIN = 0.02; // the lowest step drawn as a wall
  const COS_SAME = Math.cos((0.5 * Math.PI) / 180); // normals this close are one plane's
  const CREASE = (10 * Math.PI) / 180; // a crease turns the normal at least this much...
  const SPIKE = 2; // ...and this many times more than the edges beside it on its line
  const COS_GUARD = Math.cos((8 * Math.PI) / 180); // a decimated face against its corners' normals
  const COS_WALL = Math.cos((45 * Math.PI) / 180); // walls turning more meet at a corner
  const COS_ONE_WALL = Math.cos((30 * Math.PI) / 180); // wall vectors this close are one wall's
  const TRUST = 0.1; // a wall vector this long, in cells, points true enough to pick its wall
  const MAX_DEGREE = 48; // triangles round one vertex that decimation may leave
  const MAX_SLOPE = 50; // tangent planes steeper than this are held to it
  const STEPS = 8; // decimation takes collapses in this many steps of EPS_Z

  const SLICE_SIDE = TILE + 1 + 2 * HALO;
  const MAX_SLICE = SLICE_SIDE * SLICE_SIDE;
  const MAX_LATTICE = (TILE + 1) * (TILE + 1);
  const MAX_CELLS = TILE * TILE;
  const MAX_EDGES = 2 * TILE * (TILE + 1);
  const MAX_VERTS = MAX_LATTICE + MAX_EDGES + MAX_CELLS;
  // A lattice vertex has one surface attribute, a crossing one a side, a cell vertex one a sector
  const MAX_ATTRS = MAX_LATTICE + 2 * MAX_EDGES + 4 * MAX_CELLS;
  // A cell with k crossings fans 4 + k triangles round them
  const MAX_TRIS = 8 * MAX_CELLS;
  const MAX_FEDGES = 4 * MAX_CELLS;
  // Room round a vertex: a border vertex the seam rule keeps takes in half a border's run from
  // each side, past what decimation may leave
  const STAR = 2 * MAX_DEGREE;

  const LATTICE = 0,
    CROSSING = 1,
    CELL = 2;
  // Vertex flags
  const LOCKED = 1, // stays: a tile corner, a border vertex the seam rule keeps, a chain's end
    BORDER = 2,
    DROP = 4, // a border vertex the seam rule drops, in both tiles alike
    GONE = 8;
  // Feature edge types
  const WALL = 1,
    CREASE_LINE = 2;
  // Collapse checks
  const FULL = 0,
    PLANAR = 1, // u and every corner round it lie on one plane: no error to check
    FORCED = 2; // the seam rule vouches for the plane

  /*
   * One set of buffers per thread, sized for the largest tile and reused. The slice holds the
   * tile's vertices and a halo round them. The mesh's vertices are the tile's lattice vertices,
   * then the crossings, then the cell vertices. A vertex has one surface attribute (height and
   * normal) on each side of the features through it, and a triangle names the attribute each of
   * its corners uses: so the two sides of a wall or crease stand and shade apart.
   */
  let B = null;
  function buffers() {
    if (B) return B;
    B = {
      // Slice: plan place (mm), height, tangent plane's gradient, normal, wall vector (NaN: none)
      sx: new Float64Array(MAX_SLICE),
      sy: new Float64Array(MAX_SLICE),
      sz: new Float64Array(MAX_SLICE),
      sgx: new Float64Array(MAX_SLICE),
      sgy: new Float64Array(MAX_SLICE),
      snx: new Float64Array(MAX_SLICE),
      sny: new Float64Array(MAX_SLICE),
      snz: new Float64Array(MAX_SLICE),
      swx: new Float64Array(MAX_SLICE),
      swy: new Float64Array(MAX_SLICE),
      // Vertices
      px: new Float64Array(MAX_VERTS),
      py: new Float64Array(MAX_VERTS),
      kind: new Uint8Array(MAX_VERTS),
      flags: new Uint8Array(MAX_VERTS),
      attrCount: new Uint8Array(MAX_VERTS),
      attrs: new Int32Array(MAX_VERTS * 4),
      degree: new Uint8Array(MAX_VERTS),
      star: new Int32Array(MAX_VERTS * STAR),
      feCount: new Uint8Array(MAX_VERTS),
      fe: new Int32Array(MAX_VERTS * 4),
      // A feature line's plan normal there: a wall's points into the cut
      mx: new Float64Array(MAX_VERTS),
      my: new Float64Array(MAX_VERTS),
      ctype: new Uint8Array(MAX_VERTS),
      // Decimation: a vertex's best collapse when last worked out
      cost: new Float64Array(MAX_VERTS),
      target: new Int32Array(MAX_VERTS),
      // Lattice vertices whose four cells lie in one plane with no wall, and each lattice
      // vertex's plane. A plane is its first vertex's tangent plane, by slice index
      flat: new Uint8Array(MAX_LATTICE),
      latticePlane: new Int32Array(MAX_LATTICE),
      planeS: new Int32Array(MAX_LATTICE),
      planeSize: new Int32Array(MAX_LATTICE),
      bigPlanes: new Int32Array(MAX_LATTICE),
      // Attributes; their plane, or -1
      az: new Float64Array(MAX_ATTRS),
      plane: new Int32Array(MAX_ATTRS),
      anx: new Float64Array(MAX_ATTRS),
      any: new Float64Array(MAX_ATTRS),
      anz: new Float64Array(MAX_ATTRS),
      out: new Int32Array(MAX_ATTRS),
      written: new Uint8Array(MAX_ATTRS),
      // Triangles: 0 gone, 1 drawn, 2 dropped at a cut-through floor
      tv: new Int32Array(MAX_TRIS * 3),
      ta: new Int32Array(MAX_TRIS * 3),
      terr: new Float64Array(MAX_TRIS),
      talive: new Uint8Array(MAX_TRIS),
      // Feature edges, from a crossing to a cell vertex at first
      fa: new Int32Array(MAX_FEDGES),
      fb: new Int32Array(MAX_FEDGES),
      ftype: new Uint8Array(MAX_FEDGES),
      ferr: new Float64Array(MAX_FEDGES),
      falive: new Uint8Array(MAX_FEDGES),
      // A wall edge's plan normal toward its lower side, and its two sides' heights at each end
      fnx: new Float64Array(MAX_FEDGES),
      fny: new Float64Array(MAX_FEDGES),
      fz: new Float64Array(MAX_FEDGES * 4),
      // Crossings by lattice edge: horizontal ones row by row, vertical ones column by column
      hEdge: new Int32Array(TILE * (TILE + 1)),
      vEdge: new Int32Array(TILE * (TILE + 1)),
      // Cells with no crossing: whether a neighbour's corner fans over one, and the first of the
      // two triangles of one built, which go when a neighbour takes it in after
      joined: new Uint8Array(MAX_CELLS),
      cellTri: new Int32Array(MAX_CELLS),
      // Decimation queue: an indexed binary heap of vertices
      heapKey: new Float64Array(MAX_VERTS),
      heapVert: new Int32Array(MAX_VERTS),
      heapPos: new Int32Array(MAX_VERTS),
      candidates: new Int32Array(STAR + 2),
      levels: new Uint8Array(STAR + 2),
      // A collapse's scratch: the triangles round u, those on edge uv, u's sides onto v's
      starU: new Int32Array(STAR),
      edgeTris: new Int32Array(4),
      mapFrom: new Int32Array(4),
      mapTo: new Int32Array(4),
      seen: new Int32Array(MAX_VERTS),
    };
    return B;
  }

  // The tile in hand
  const T = {
    job: null,
    nc: 0,
    nr: 0,
    sc: 0,
    cell: 1,
    eps: EPS_Z, // the tile's tolerance, in cells
    block: true,
    radius: 0,
    stepV: 0,
    run: 0,
    verts: 0,
    attrsUsed: 0,
    tris: 0,
    fedges: 0,
    heapSize: 0,
    stamp: 0,
    planes: 0,
    bigPlanes: 0,
    starCount: 0, // triangles round the last collapse's u, in starU
    step: 1,
    forced: 0, // the error a border run's triangles carry
    bare: 0, // a wall end this short has no height
  };

  const sliceAt = (i, j) => (j + HALO) * T.sc + (i + HALO);

  function clampSlope(g) {
    return g > MAX_SLOPE ? MAX_SLOPE : g < -MAX_SLOPE ? -MAX_SLOPE : g;
  }

  /**
   * Rows a flat stretch of a blank may span, so its chord stands off the circle by half of
   * EPS_Z at most, leaving the rest to the heights along it. Both tiles along a seam, and the
   * page's flat tiles, keep the rows that are multiples.
   */
  function runRows(job) {
    const cos = 1 - (0.5 * T.eps * job.cell) / job.radius;
    return Math.max(1, Math.floor((2 * Math.acos(Math.max(-1, cos))) / job.dTheta));
  }

  /**
   * The slice as plan places, heights, tangent planes, normals and walls. Round a blank the
   * plan's second axis is arc length at the blank's radius, so a wall's angular part and a
   * slope across the rows scale by it.
   */
  function decode(job) {
    const b = B;
    const { heights, normals, walls, xs, ys } = job;
    const { N_SCALE, W_SCALE, NO_WALL } = ROOT.StockModel.CHANNELS;
    const sc = T.sc,
      sr = T.nr + 2 * HALO;
    const across = T.block ? job.stepY : T.stepV;
    for (let j = 0; j < sr; j++) {
      for (let i = 0; i < sc; i++) {
        const s = j * sc + i;
        const z = heights[s];
        let nx = normals[2 * s] / N_SCALE,
          ny = normals[2 * s + 1] / N_SCALE;
        const nn = nx * nx + ny * ny;
        if (nn > 1) {
          const k = 1 / Math.sqrt(nn);
          nx *= k;
          ny *= k;
        }
        const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
        const q = 1 / Math.max(nz, 1 / MAX_SLOPE);
        b.snx[s] = nx;
        b.sny[s] = ny;
        b.snz[s] = nz;
        b.sz[s] = z;
        b.sx[s] = xs[i];
        b.sgx[s] = clampSlope(-nx * q);
        if (T.block) {
          b.sy[s] = ys[j];
          b.sgy[s] = clampSlope(-ny * q);
        } else {
          b.sy[s] = (job.r0 - HALO + j) * T.stepV;
          b.sgy[s] = clampSlope(-ny * q * (z / T.radius));
        }
        const wa = walls[2 * s];
        if (wa === NO_WALL) {
          b.swx[s] = NaN;
          b.swy[s] = NaN;
        } else {
          b.swx[s] = (wa / W_SCALE) * job.stepX;
          b.swy[s] = (walls[2 * s + 1] / W_SCALE) * across;
        }
      }
    }
  }

  function planeAt(s, x, y) {
    const b = B;
    return b.sz[s] + b.sgx[s] * (x - b.sx[s]) + b.sgy[s] * (y - b.sy[s]);
  }

  function angleBetween(s, q) {
    const b = B;
    const dot = b.snx[s] * b.snx[q] + b.sny[s] * b.sny[q] + b.snz[s] * b.snz[q];
    return Math.acos(Math.max(-1, Math.min(1, dot)));
  }

  function attr(z, nx, ny, nz) {
    const b = B;
    const a = T.attrsUsed++;
    b.az[a] = z;
    b.anx[a] = nx;
    b.any[a] = ny;
    b.anz[a] = nz;
    b.plane[a] = -1;
    return a;
  }

  function vertex(x, y, kind, flags) {
    const b = B;
    const v = T.verts++;
    b.px[v] = x;
    b.py[v] = y;
    b.kind[v] = kind;
    b.flags[v] = flags;
    b.attrCount[v] = 0;
    b.degree[v] = 0;
    b.feCount[v] = 0;
    b.ctype[v] = 0;
    b.mx[v] = 0;
    b.my[v] = 0;
    return v;
  }

  function addAttr(v, a) {
    B.attrs[v * 4 + B.attrCount[v]++] = a;
  }

  function starAdd(v, t) {
    const b = B;
    const d = b.degree[v];
    if (d >= STAR) throw new Error('StockMesher: too many triangles round a vertex');
    b.star[v * STAR + d] = t;
    b.degree[v] = d + 1;
  }

  function starRemove(v, t) {
    const b = B;
    const base = v * STAR;
    const d = b.degree[v];
    for (let k = 0; k < d; k++) {
      if (b.star[base + k] !== t) continue;
      b.star[base + k] = b.star[base + d - 1];
      b.degree[v] = d - 1;
      return;
    }
  }

  function triangle(v0, a0, v1, a1, v2, a2) {
    const b = B;
    const t = T.tris++;
    b.tv[3 * t] = v0;
    b.tv[3 * t + 1] = v1;
    b.tv[3 * t + 2] = v2;
    b.ta[3 * t] = a0;
    b.ta[3 * t + 1] = a1;
    b.ta[3 * t + 2] = a2;
    b.terr[t] = 0;
    b.talive[t] = 1;
    starAdd(v0, t);
    starAdd(v1, t);
    starAdd(v2, t);
  }

  function featureEdge(x, v, type) {
    const b = B;
    const e = T.fedges++;
    b.fa[e] = x;
    b.fb[e] = v;
    b.ftype[e] = type;
    b.ferr[e] = 0;
    b.falive[e] = 1;
    b.fe[x * 4 + b.feCount[x]++] = e;
    b.fe[v * 4 + b.feCount[v]++] = e;
  }

  // The wall line found for the last crossing: its plan normal into the cut, t along the edge,
  // and whether it missed the edge
  const line = { nx: 0, ny: 0, t: 0, missed: false };

  /**
   * The wall crossing the edge from upper end s down to lower end q. Each wall vector puts a
   * point on the wall, but its direction is quantized to 1/127 of a cell per component, which
   * leaves a short one pointing nowhere in particular; the vectors round s, summed, weight each
   * by its length. Beside a corner they point to two walls: s's own picks its wall, when long
   * enough to trust. Crossings on a seam read the same cells from both tiles.
   */
  function wallLine(s, q) {
    const b = B;
    const wx = b.swx[s],
      wy = b.swy[s];
    let rx = wx,
      ry = wy;
    const own = Math.sqrt(wx * wx + wy * wy);
    if (own < TRUST * T.cell) {
      rx = ry = 0;
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          const r = s + dj * T.sc + di;
          if (Number.isNaN(b.swx[r]) || b.swx[r] * wx + b.swy[r] * wy < 0) continue;
          rx += b.swx[r];
          ry += b.swy[r];
        }
      }
    }
    const rl = Math.sqrt(rx * rx + ry * ry);
    let nx = 0,
      ny = 0;
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        const r = s + dj * T.sc + di;
        const px = b.swx[r];
        if (Number.isNaN(px)) continue;
        const py = b.swy[r];
        if (px * rx + py * ry < COS_ONE_WALL * rl * Math.sqrt(px * px + py * py)) continue;
        nx += px;
        ny += py;
      }
    }
    const dx = b.sx[q] - b.sx[s],
      dy = b.sy[q] - b.sy[s];
    let n = Math.sqrt(nx * nx + ny * ny);
    if (n < 1e-12) {
      // No wall direction at all: one square to the edge
      nx = dx;
      ny = dy;
      n = Math.sqrt(nx * nx + ny * ny);
    }
    nx /= n;
    ny /= n;
    const along = dx * nx + dy * ny,
      off = wx * nx + wy * ny;
    const t = along > 1e-12 ? off / along : 2;
    line.nx = nx;
    line.ny = ny;
    // Past the edge, the wall vector belongs to another wall
    line.missed = t > 1.25;
    line.t = line.missed ? 0.5 : Math.max(0.02, Math.min(0.98, t));
  }

  /**
   * The crossing on the lattice edge from (i, j) one step along (di, dj), if any. A wall: the
   * upper end stands beside a vertical tool side whose line crosses the edge; each side's height
   * comes from its own end's tangent plane. A crease: the normal turns sharply across the edge
   * and far less on the edges beside it on the same line, and the two ends' tangent planes meet
   * inside it. Where the upper end's wall line misses the edge, a crease explains the step if one
   * is there; if not, the wall is taken at the edge's middle.
   * @returns {number} the crossing's vertex, or -1
   */
  function crossing(i, j, di, dj) {
    const b = B;
    const sa = sliceAt(i, j),
      sb = sliceAt(i + di, j + dj);
    const ax = b.sx[sa],
      ay = b.sy[sa];
    const ex = b.sx[sb] - ax,
      ey = b.sy[sb] - ay;
    const za = b.sz[sa],
      zb = b.sz[sb];
    const upper = za >= zb ? sa : sb,
      lower = upper === sa ? sb : sa;
    let type = 0;
    if (Math.abs(za - zb) > STEP_MIN * T.cell && !Number.isNaN(b.swx[upper])) {
      wallLine(upper, lower);
      const t = upper === sa ? line.t : 1 - line.t;
      if (!line.missed || !crease(sa, sb, i, j, di, dj)) {
        const x = ax + ex * t,
          y = ay + ey * t;
        const zu = planeAt(upper, x, y),
          zl = Math.min(zu, planeAt(lower, x, y));
        // Else a wall vector a later cut left behind, over a surface that now runs on smoothly
        if (zu - zl > STEP_MIN * T.cell) {
          found.t = t;
          found.mx = line.nx;
          found.my = line.ny;
          found.zA = upper === sa ? zu : zl;
          found.zB = upper === sa ? zl : zu;
          type = WALL;
        }
      } else {
        type = CREASE_LINE;
      }
    }
    if (type === 0 && crease(sa, sb, i, j, di, dj)) type = CREASE_LINE;
    if (type === 0) return -1;
    const t = found.t;
    const border = dj === 0 ? j === 0 || j === T.nr - 1 : i === 0 || i === T.nc - 1;
    const x = ax + ex * t,
      y = ay + ey * t;
    const v = vertex(x, y, CROSSING, border ? LOCKED | BORDER : 0);
    const a = attr(found.zA, b.snx[sa], b.sny[sa], b.snz[sa]),
      c = attr(found.zB, b.snx[sb], b.sny[sb], b.snz[sb]);
    const la = j * T.nc + i,
      lb = la + dj * T.nc + di;
    if (onPlane(b.latticePlane[la], x, y, found.zA, sa)) b.plane[a] = b.latticePlane[la];
    if (onPlane(b.latticePlane[lb], x, y, found.zB, sb)) b.plane[c] = b.latticePlane[lb];
    addAttr(v, a);
    addAttr(v, c);
    b.mx[v] = found.mx;
    b.my[v] = found.my;
    b.ctype[v] = type;
    return v;
  }

  // The crossing found on an edge: t along it, its line's plan normal, each side's height
  const found = { t: 0, mx: 0, my: 0, zA: 0, zB: 0 };

  /** Whether a crease crosses the edge from slice sa to sb, lattice (i, j) along (di, dj). */
  function crease(sa, sb, i, j, di, dj) {
    const b = B;
    const turn = angleBetween(sa, sb);
    if (turn < CREASE) return false;
    const before = sliceAt(i - di, j - dj),
      after = sliceAt(i + 2 * di, j + 2 * dj);
    if (turn < SPIKE * Math.max(angleBetween(before, sa), angleBetween(sb, after))) return false;
    const ex = b.sx[sb] - b.sx[sa],
      ey = b.sy[sb] - b.sy[sa];
    const riseA = b.sgx[sa] * ex + b.sgy[sa] * ey,
      riseB = b.sgx[sb] * ex + b.sgy[sb] * ey;
    const den = riseA - riseB;
    if (Math.abs(den) < 1e-9 * T.cell) return false;
    // Planes meeting at or past an end mean the crease passes that close to it
    const t = Math.max(0.02, Math.min(0.98, (b.sz[sb] - riseB - b.sz[sa]) / den));
    found.t = t;
    found.zA = found.zB = b.sz[sa] + riseA * t;
    const gx = b.sgx[sa] - b.sgx[sb],
      gy = b.sgy[sa] - b.sgy[sb];
    const g = Math.sqrt(gx * gx + gy * gy);
    if (g > 1e-9) {
      found.mx = gx / g;
      found.my = gy / g;
    } else {
      const k = 1 / Math.sqrt(ex * ex + ey * ey);
      found.mx = ex * k;
      found.my = ey * k;
    }
    return true;
  }

  /**
   * The tile's fine mesh: crossings on every lattice edge; two triangles over a cell with
   * none; over a cell with some, a vertex where the feature lines through them meet, fanned
   * to each sector between them, and a feature edge from each crossing to it.
   */
  function build() {
    const b = B;
    const { nc, nr } = T;
    // Lattice vertices, one attribute each: their ids are their attributes'
    for (let j = 0; j < nr; j++) {
      for (let i = 0; i < nc; i++) {
        const s = sliceAt(i, j);
        const onBorder = i === 0 || j === 0 || i === nc - 1 || j === nr - 1;
        const corner = (i === 0 || i === nc - 1) && (j === 0 || j === nr - 1);
        const flags = corner ? LOCKED | BORDER : onBorder ? BORDER : 0;
        const v = vertex(b.sx[s], b.sy[s], LATTICE, flags);
        const a = attr(b.sz[s], b.snx[s], b.sny[s], b.snz[s]);
        b.plane[a] = b.latticePlane[v];
        addAttr(v, a);
      }
    }
    for (let j = 0; j < nr; j++) {
      for (let i = 0; i < nc - 1; i++) b.hEdge[j * (nc - 1) + i] = crossing(i, j, 1, 0);
    }
    for (let i = 0; i < nc; i++) {
      for (let j = 0; j < nr - 1; j++) b.vEdge[i * (nr - 1) + j] = crossing(i, j, 0, 1);
    }
    b.joined.fill(0, 0, (nc - 1) * (nr - 1));
    for (let j = 0; j < nr - 1; j++) {
      for (let i = 0; i < nc - 1; i++) buildCell(i, j);
    }
  }

  // A cell's boundary, counterclockwise: its corners and crossings, and for a crossing the
  // attributes of its side before and after it
  const walkVert = new Int32Array(8);
  const walkBefore = new Int32Array(8);
  const walkAfter = new Int32Array(8);
  const walkCross = new Uint8Array(8);
  const crossAt = new Int32Array(4);
  const crossVert = new Int32Array(4); // the crossings' vertices, in the walk's order
  const sectorZ = new Float64Array(4);
  const sectorN = new Float64Array(12);
  const sectorCorners = new Int32Array(4);
  const sectorAttr = new Int32Array(4);
  const sectorPlane = new Int32Array(4);
  const group = new Int32Array(4);

  function root(s) {
    while (group[s] !== s) s = group[s];
    return s;
  }

  /**
   * Cell (i, j), when it lies in the tile, has no crossing and no neighbour's corner over it
   * yet: its index, for a neighbour's corner to fan over it too; else -1.
   */
  function joinable(i, j) {
    const b = B;
    const { nc, nr } = T;
    if (i < 0 || j < 0 || i > nc - 2 || j > nr - 2) return -1;
    const cell = j * (nc - 1) + i;
    if (b.joined[cell]) return -1;
    if (b.hEdge[j * (nc - 1) + i] >= 0 || b.hEdge[(j + 1) * (nc - 1) + i] >= 0) return -1;
    if (b.vEdge[i * (nr - 1) + j] >= 0 || b.vEdge[(i + 1) * (nr - 1) + j] >= 0) return -1;
    return cell;
  }

  function buildCell(i, j) {
    const b = B;
    const { nc, nr } = T;
    const v00 = j * nc + i,
      v10 = v00 + 1,
      v01 = v00 + nc,
      v11 = v01 + 1;
    const bottom = b.hEdge[j * (nc - 1) + i],
      top = b.hEdge[(j + 1) * (nc - 1) + i],
      left = b.vEdge[i * (nr - 1) + j],
      right = b.vEdge[(i + 1) * (nr - 1) + j];
    const cell = j * (nc - 1) + i;
    if (bottom < 0 && top < 0 && left < 0 && right < 0) {
      // A neighbour's corner fans over it already
      if (b.joined[cell]) return;
      b.cellTri[cell] = T.tris;
      // Split along the diagonal whose ends differ least in height
      if (Math.abs(b.az[v00] - b.az[v11]) <= Math.abs(b.az[v10] - b.az[v01])) {
        triangle(v00, v00, v10, v10, v11, v11);
        triangle(v00, v00, v11, v11, v01, v01);
      } else {
        triangle(v00, v00, v10, v10, v01, v01);
        triangle(v10, v10, v11, v11, v01, v01);
      }
      return;
    }
    // The crossings, counterclockwise from the bottom side
    let k = 0;
    if (bottom >= 0) crossVert[k++] = bottom;
    if (right >= 0) crossVert[k++] = right;
    if (top >= 0) crossVert[k++] = top;
    if (left >= 0) crossVert[k++] = left;
    // The cell vertex: where the crossings' feature lines meet, least squares
    const x0 = b.px[v00],
      y0 = b.py[v00],
      x1 = b.px[v11],
      y1 = b.py[v11];
    let vx, vy;
    if (k === 1) {
      // A feature ending in this cell: its vertex a third of the cell in along its line
      const x = crossVert[0];
      let dx = -b.my[x],
        dy = b.mx[x];
      if (dx * ((x0 + x1) / 2 - b.px[x]) + dy * ((y0 + y1) / 2 - b.py[x]) < 0) {
        dx = -dx;
        dy = -dy;
      }
      vx = b.px[x] + dx * 0.33 * (x1 - x0);
      vy = b.py[x] + dy * 0.33 * (y1 - y0);
    } else {
      let a11 = 0,
        a12 = 0,
        a22 = 0,
        r1 = 0,
        r2 = 0,
        cx = 0,
        cy = 0;
      for (let q = 0; q < k; q++) {
        const x = crossVert[q];
        const mx = b.mx[x],
          my = b.my[x];
        const d = mx * b.px[x] + my * b.py[x];
        a11 += mx * mx;
        a12 += mx * my;
        a22 += my * my;
        r1 += mx * d;
        r2 += my * d;
        cx += b.px[x];
        cy += b.py[x];
      }
      cx /= k;
      cy /= k;
      // Pulled toward the crossings' middle, where parallel lines leave it undecided
      const lambda = 0.05 * k;
      a11 += lambda;
      a22 += lambda;
      r1 += lambda * cx;
      r2 += lambda * cy;
      const det = a11 * a22 - a12 * a12;
      vx = (a22 * r1 - a12 * r2) / det;
      vy = (a11 * r2 - a12 * r1) / det;
    }
    // Kept inside the cell, a margin off its sides. Two lines that meet past one side, in a cell
    // with no crossing, take that cell in: the two fan round the one vertex, and a convex corner
    // keeps its point where the lattice holds none of it
    const inX = 0.05 * (x1 - x0),
      inY = 0.05 * (y1 - y0);
    const outX = vx < x0 + inX ? -1 : vx > x1 - inX ? 1 : 0,
      outY = vy < y0 + inY ? -1 : vy > y1 - inY ? 1 : 0;
    const join = k === 2 && (outX === 0) !== (outY === 0) ? joinable(i + outX, j + outY) : -1;
    let lowX = x0,
      highX = x1,
      lowY = y0,
      highY = y1;
    if (join >= 0) {
      if (outX > 0) highX = b.px[v10 + 1];
      else if (outX < 0) lowX = b.px[v00 - 1];
      else if (outY > 0) highY = b.py[v01 + nc];
      else lowY = b.py[v00 - nc];
      // Built already, as two triangles: they give way to the fan
      if (join < cell) {
        for (let t = b.cellTri[join]; t < b.cellTri[join] + 2; t++) {
          b.talive[t] = 0;
          for (let c = 0; c < 3; c++) starRemove(b.tv[3 * t + c], t);
        }
      }
      b.joined[join] = 1;
    }
    vx = Math.max(lowX + inX, Math.min(highX - inX, vx));
    vy = Math.max(lowY + inY, Math.min(highY - inY, vy));
    let n = 0;
    k = 0;
    const corner = (v) => {
      walkVert[n] = v;
      walkBefore[n] = v;
      walkAfter[n] = v;
      walkCross[n] = 0;
      n++;
    };
    // A crossing's first attribute is its edge's lower-numbered end's side
    const cross = (x, forward) => {
      walkVert[n] = x;
      walkBefore[n] = b.attrs[x * 4 + (forward ? 0 : 1)];
      walkAfter[n] = b.attrs[x * 4 + (forward ? 1 : 0)];
      walkCross[n] = 1;
      crossAt[k++] = n;
      n++;
    };
    // The cell taken in adds its two far corners where the side they share was
    corner(v00);
    if (join >= 0 && outY < 0) {
      corner(v00 - nc);
      corner(v10 - nc);
    }
    if (bottom >= 0) cross(bottom, true);
    corner(v10);
    if (join >= 0 && outX > 0) {
      corner(v10 + 1);
      corner(v11 + 1);
    }
    if (right >= 0) cross(right, true);
    corner(v11);
    if (join >= 0 && outY > 0) {
      corner(v11 + nc);
      corner(v01 + nc);
    }
    if (top >= 0) cross(top, false);
    corner(v01);
    if (join >= 0 && outX < 0) {
      corner(v01 - 1);
      corner(v00 - 1);
    }
    if (left >= 0) cross(left, false);
    // A chain runs through a cell of two crossings of one kind; anywhere else it ends or meets
    const first = walkVert[crossAt[0]];
    const chain = k === 2 && b.ctype[first] === b.ctype[walkVert[crossAt[1]]];
    const cv = vertex(vx, vy, CELL, chain ? 0 : LOCKED);
    // Sector s runs from crossing s to crossing s + 1: its corners' tangent planes give the
    // cell vertex its height, and their normals its normal, on that side
    for (let s = 0; s < k; s++) {
      sectorZ[s] = 0;
      sectorN[3 * s] = sectorN[3 * s + 1] = sectorN[3 * s + 2] = 0;
      sectorCorners[s] = 0;
      sectorPlane[s] = b.latticePlane[walkVert[(crossAt[s] + 1) % n]];
      group[s] = s;
      for (let q = (crossAt[s] + 1) % n; !walkCross[q]; q = (q + 1) % n) {
        const v = walkVert[q];
        const sl = sliceAt(v % nc, Math.floor(v / nc));
        sectorZ[s] += planeAt(sl, vx, vy);
        sectorN[3 * s] += b.snx[sl];
        sectorN[3 * s + 1] += b.sny[sl];
        sectorN[3 * s + 2] += b.snz[sl];
        sectorCorners[s]++;
        if (b.latticePlane[v] !== sectorPlane[s]) sectorPlane[s] = -1;
      }
    }
    // A crease joins the sectors either side of it into one height there; a wall parts them
    for (let s = 0; s < k && k > 1; s++) {
      if (b.ctype[walkVert[crossAt[s]]] !== CREASE_LINE) continue;
      const ra = root((s + k - 1) % k),
        rb = root(s);
      if (ra !== rb) group[Math.max(ra, rb)] = Math.min(ra, rb);
    }
    // A sector joined to another by a crease takes its height from both: on neither plane
    for (let s = 0; s < k; s++) {
      for (let q = 0; q < k; q++) {
        if (q !== s && root(q) === root(s)) sectorPlane[s] = -1;
      }
    }
    for (let s = 0; s < k; s++) {
      let z = 0,
        count = 0;
      for (let q = 0; q < k; q++) {
        if (root(q) !== root(s)) continue;
        z += sectorZ[q];
        count += sectorCorners[q];
      }
      const nx = sectorN[3 * s],
        ny = sectorN[3 * s + 1],
        nz = sectorN[3 * s + 2];
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      const a = (sectorAttr[s] = attr(z / count, nx / l, ny / l, nz / l));
      // On a plane when every corner of its sector is, and so is its height
      const p = sectorPlane[s];
      if (p >= 0 && Math.abs(b.az[a] - planeHeight(p, vx, vy)) <= 2 * EPS_PLANE * T.cell) {
        b.plane[a] = p;
      }
      addAttr(cv, a);
    }
    for (let s = 0; s < k; s++) {
      const start = crossAt[s];
      const x = walkVert[start];
      featureEdge(x, cv, b.ctype[x]);
      let prevV = x,
        prevA = walkAfter[start];
      for (let q = (start + 1) % n; ; q = (q + 1) % n) {
        const v = walkVert[q];
        const a = walkCross[q] ? walkBefore[q] : v;
        triangle(cv, sectorAttr[s], prevV, prevA, v, a);
        if (walkCross[q]) break;
        prevV = v;
        prevA = a;
      }
    }
  }

  /** Plane p's height at plan place (x, y). */
  function planeHeight(p, x, y) {
    const b = B;
    const s = b.planeS[p];
    return b.sz[s] + b.sgx[s] * (x - b.sx[s]) + b.sgy[s] * (y - b.sy[s]);
  }

  /** Whether a point with slice s's normal at (x, y, z) lies on plane p. */
  function onPlane(p, x, y, z, s) {
    const b = B;
    const q = b.planeS[p];
    return (
      b.snx[s] * b.snx[q] + b.sny[s] * b.sny[q] + b.snz[s] * b.snz[q] >= COS_SAME &&
      Math.abs(z - planeHeight(p, x, y)) <= 2 * EPS_PLANE * T.cell
    );
  }

  /**
   * Marks the lattice vertices whose four cells hold no wall and lie in one plane with one
   * normal, as the slice shows them, and puts every lattice vertex on a plane: its left or lower
   * neighbour's, a large one already found, or a new one of its own. A plane is its first
   * vertex's tangent plane, so a slow curve never passes for one.
   */
  function planes() {
    const b = B;
    const { nc, nr } = T;
    const tol = EPS_PLANE * T.cell;
    T.planes = 0;
    T.bigPlanes = 0;
    const joins = (p, c) => onPlane(p, b.sx[c], b.sy[c], b.sz[c], c);
    for (let j = 0; j < nr; j++) {
      for (let i = 0; i < nc; i++) {
        const v = j * nc + i,
          c = sliceAt(i, j);
        let level = true;
        for (let dj = -1; dj <= 1 && level; dj++) {
          for (let di = -1; di <= 1; di++) {
            const s = c + dj * T.sc + di;
            const dot = b.snx[s] * b.snx[c] + b.sny[s] * b.sny[c] + b.snz[s] * b.snz[c];
            if (
              !Number.isNaN(b.swx[s]) ||
              dot < COS_SAME ||
              Math.abs(b.sz[s] - planeAt(c, b.sx[s], b.sy[s])) > tol
            ) {
              level = false;
              break;
            }
          }
        }
        b.flat[v] = level ? 1 : 0;
        let p = -1;
        if (i > 0 && joins(b.latticePlane[v - 1], c)) p = b.latticePlane[v - 1];
        else if (j > 0 && joins(b.latticePlane[v - nc], c)) p = b.latticePlane[v - nc];
        else {
          for (let q = 0; q < T.bigPlanes; q++) {
            if (!joins(b.bigPlanes[q], c)) continue;
            p = b.bigPlanes[q];
            break;
          }
        }
        if (p < 0) {
          p = T.planes++;
          b.planeS[p] = c;
          b.planeSize[p] = 0;
        }
        b.latticePlane[v] = p;
        // Planes this large are worth trying where a vertex's neighbours lie on others
        if (++b.planeSize[p] === 16) b.bigPlanes[T.bigPlanes++] = p;
      }
    }
  }

  /**
   * The seam rule: a border vertex goes, in this tile and its neighbour alike, when its four
   * cells lie flat, as the halo shows them. Every vertex on the stock's own sides stays, where
   * the page's edge meets the surface at every cell, and round a blank so do the rows a flat
   * stretch may not span.
   */
  function seam() {
    const b = B;
    const { nc, nr, job } = T;
    const sides = outerSides();
    for (let j = 0; j < nr; j++) {
      for (let i = 0; i < nc; i++) {
        const v = j * nc + i;
        if ((b.flags[v] & (BORDER | LOCKED)) !== BORDER || !b.flat[v]) continue;
        if ((i === 0 && sides.left) || (i === nc - 1 && sides.right)) continue;
        if ((j === 0 && sides.bottom) || (j === nr - 1 && sides.top)) continue;
        if (!T.block && j !== 0 && j !== nr - 1 && (job.r0 + j) % T.run === 0) continue;
        b.flags[v] |= DROP;
      }
    }
  }

  /** Which of the tile's sides lie on the stock's own: a block's four, a blank's two ends. */
  function outerSides() {
    const job = T.job;
    sides.left = job.c0 === 0;
    sides.right = job.c0 + T.nc - 1 === job.cols - 1;
    sides.bottom = T.block && job.r0 === 0;
    sides.top = T.block && job.r0 + T.nr - 1 === job.rows - 1;
    return sides;
  }

  const sides = { left: false, right: false, bottom: false, top: false };

  /**
   * Takes out the dropped border vertices, each run onto the kept vertex nearer it at either
   * end, in a fixed order, and every border vertex left stays: both tiles along a seam end up
   * with the same border. Flat cells may still curve slowly along a border, so a run ends
   * before its chord stands more than half of EPS_Z off a vertex it drops; its triangles carry
   * that as their error.
   */
  function dropBorder() {
    const b = B;
    const { nc, nr } = T;
    const tol = 0.5 * T.eps * T.cell;
    const off = (from, to, at) => {
      const a = at(from),
        c = at(to);
      const ax = b.px[a],
        ay = b.py[a],
        az = b.az[a];
      const span = Math.abs(b.px[c] - ax) + Math.abs(b.py[c] - ay);
      let worst = 0;
      for (let r = from + 1; r < to; r++) {
        const v = at(r);
        const f = (Math.abs(b.px[v] - ax) + Math.abs(b.py[v] - ay)) / span;
        worst = Math.max(worst, Math.abs(b.az[v] - az - (b.az[c] - az) * f));
      }
      return worst;
    };
    const side = (count, at) => {
      let kept = 0;
      for (let q = 1; q < count; q++) {
        const v = at(q);
        if (b.flags[v] & DROP) {
          // Kept after all where the run reaching past it would stray
          if (off(kept, q + 1, at) <= tol) continue;
          b.flags[v] &= ~DROP;
        }
        // A run from kept + 1 to q - 1: its first half onto at(kept), the rest onto at(q)
        T.forced = off(kept, q, at);
        const half = (kept + q) >> 1;
        for (let r = kept + 1; r <= half; r++) collapse(at(r), at(kept), true, FORCED);
        for (let r = q - 1; r > half; r--) collapse(at(r), at(q), true, FORCED);
        kept = q;
      }
    };
    side(nc, (q) => q);
    side(nc, (q) => (nr - 1) * nc + q);
    side(nr, (q) => q * nc);
    side(nr, (q) => q * nc + nc - 1);
    for (let v = 0; v < T.verts; v++) {
      if ((b.flags[v] & (BORDER | GONE)) === BORDER) b.flags[v] |= LOCKED;
    }
  }

  // A chain vertex's two neighbours along its chain, and the feature edges to them
  const chainNext = new Int32Array(2);
  const chainEdge = new Int32Array(2);
  function chainOf(u) {
    const b = B;
    let n = 0;
    for (let k = 0; k < b.feCount[u]; k++) {
      const e = b.fe[u * 4 + k];
      if (!b.falive[e]) continue;
      if (n === 2) return 3;
      chainEdge[n] = e;
      chainNext[n] = b.fa[e] === u ? b.fb[e] : b.fa[e];
      n++;
    }
    return n;
  }

  function isEdgeTri(t, nEdge) {
    const b = B;
    for (let q = 0; q < nEdge; q++) {
      if (b.edgeTris[q] === t) return true;
    }
    return false;
  }

  /**
   * Collapses u onto its neighbour v, if that leaves a valid mesh within the tolerances. Every
   * triangle round u not on edge uv stays, with v in u's place and v's attribute on that side in
   * u's: a vertex with one attribute may go onto any neighbour, a chain vertex only along its
   * chain. The new triangles' error bound is the old ones' largest plus how far u stood off
   * them. PLANAR and FORCED skip the error checks, PLANAR keeping a blank's chord check.
   * @returns {number} the error bound; Infinity when the collapse is not allowed
   */
  function collapse(u, v, apply, mode) {
    const b = B;
    const cell = T.cell;
    const baseU = u * STAR;
    const du = b.degree[u];
    T.starCount = du;
    let nEdge = 0;
    for (let k = 0; k < du; k++) {
      const t = b.star[baseU + k];
      b.starU[k] = t;
      if (b.tv[3 * t] === v || b.tv[3 * t + 1] === v || b.tv[3 * t + 2] === v) {
        if (nEdge === 2) return Infinity;
        b.edgeTris[nEdge++] = t;
      }
    }
    if (nEdge === 0) return Infinity;
    // u's attributes onto v's, side by side, through the triangles on edge uv
    let maps = 0;
    for (let q = 0; q < nEdge; q++) {
      const t = b.edgeTris[q];
      let au = -1,
        av = -1;
      for (let c = 0; c < 3; c++) {
        if (b.tv[3 * t + c] === u) au = b.ta[3 * t + c];
        else if (b.tv[3 * t + c] === v) av = b.ta[3 * t + c];
      }
      let m = 0;
      while (m < maps && b.mapFrom[m] !== au) m++;
      if (m < maps) {
        if (b.mapTo[m] !== av) return Infinity;
      } else {
        b.mapFrom[maps] = au;
        b.mapTo[maps] = av;
        maps++;
      }
    }
    if (maps !== b.attrCount[u]) return Infinity;
    const multi = maps > 1;
    let other = -1,
      edgeUV = -1,
      edgeUP = -1;
    if (multi) {
      if (chainOf(u) !== 2) return Infinity;
      const at = chainNext[0] === v ? 0 : chainNext[1] === v ? 1 : -1;
      if (at < 0) return Infinity;
      edgeUV = chainEdge[at];
      edgeUP = chainEdge[1 - at];
      other = chainNext[1 - at];
      if (b.ftype[edgeUV] !== b.ftype[edgeUP]) return Infinity;
    }
    // No triangle turns over or flattens in plan
    const minArea = 1e-4 * cell * cell;
    const vx = b.px[v],
      vy = b.py[v];
    let worst = 0;
    for (let k = 0; k < du; k++) {
      const t = b.starU[k];
      if (b.terr[t] > worst) worst = b.terr[t];
      if (isEdgeTri(t, nEdge)) continue;
      let p1 = -1,
        p2 = -1;
      for (let c = 0; c < 3; c++) {
        if (b.tv[3 * t + c] !== u) continue;
        p1 = b.tv[3 * t + ((c + 1) % 3)];
        p2 = b.tv[3 * t + ((c + 2) % 3)];
      }
      const area = (b.px[p1] - vx) * (b.py[p2] - vy) - (b.py[p1] - vy) * (b.px[p2] - vx);
      if (area < minArea) return Infinity;
    }
    let bound = worst,
      chainError = 0;
    if (mode !== FORCED) {
      let off = 0;
      if (multi) {
        // How far u stands off the chain's new edge, in plan and on each side in height
        const ox = b.px[other],
          oy = b.py[other];
        const ex = vx - ox,
          ey = vy - oy;
        const len2 = ex * ex + ey * ey;
        if (len2 < 1e-12) return Infinity;
        const s = Math.max(0, Math.min(1, ((b.px[u] - ox) * ex + (b.py[u] - oy) * ey) / len2));
        const dx = b.px[u] - (ox + ex * s),
          dy = b.py[u] - (oy + ey * s);
        chainError = Math.max(b.ferr[edgeUV], b.ferr[edgeUP]) + Math.sqrt(dx * dx + dy * dy);
        if (chainError > EPS_CHAIN * cell) return Infinity;
        for (let m = 0; m < maps && mode === FULL; m++) {
          const ap = attrAt(u, b.mapFrom[m], other);
          if (ap < 0) return Infinity;
          const z = b.az[ap] + (b.az[b.mapTo[m]] - b.az[ap]) * s;
          off = Math.max(off, Math.abs(b.az[b.mapFrom[m]] - z));
        }
      } else if (mode === FULL) {
        const z = surfaceAt(u, v, nEdge, b.mapTo[0]);
        if (Number.isNaN(z)) return Infinity;
        off = Math.abs(b.az[b.mapFrom[0]] - z);
      }
      // NOTE - The bound counts u's own distance from the new faces, not where the old edges
      // cross the new ones, so across a saddle it can fall short. Carved saddles measured within
      // EPS_Z at 0.1-0.4 cells anyway, and checking the crossings cost 35-60% of a curved
      // final's time for only ~3% more triangles
      bound = worst + off;
      if (bound > T.eps * cell) return Infinity;
      for (let k = 0; k < du; k++) {
        const t = b.starU[k];
        if (isEdgeTri(t, nEdge)) continue;
        const holds = mode === FULL ? faceHolds(t, u, v, maps, bound) : T.block || chordHolds(t, u, v, bound);
        if (!holds) return Infinity;
      }
    }
    // Last, as the dearest: u and v share no neighbours but the third corners of edge uv's
    // triangles
    const stamp = ++T.stamp;
    for (let k = 0; k < du; k++) {
      const t = b.starU[k];
      for (let c = 0; c < 3; c++) {
        b.seen[b.tv[3 * t + c]] = stamp;
      }
    }
    for (let q = 0; q < nEdge; q++) {
      const t = b.edgeTris[q];
      for (let c = 0; c < 3; c++) {
        b.seen[b.tv[3 * t + c]] = 0;
      }
    }
    const baseV = v * STAR;
    const dv = b.degree[v];
    for (let k = 0; k < dv; k++) {
      const t = b.star[baseV + k];
      for (let c = 0; c < 3; c++) {
        if (b.seen[b.tv[3 * t + c]] === stamp) return Infinity;
      }
    }
    const degree = dv + du - 2 * nEdge;
    if (degree > (mode === FORCED ? STAR : MAX_DEGREE)) return Infinity;
    if (!apply) return bound;
    if (mode === FORCED) bound = Math.max(bound, T.forced);
    for (let q = 0; q < nEdge; q++) {
      const t = b.edgeTris[q];
      b.talive[t] = 0;
      for (let c = 0; c < 3; c++) {
        const w = b.tv[3 * t + c];
        if (w !== u) starRemove(w, t);
      }
    }
    for (let k = 0; k < du; k++) {
      const t = b.starU[k];
      if (!b.talive[t]) continue;
      for (let c = 0; c < 3; c++) {
        if (b.tv[3 * t + c] !== u) continue;
        b.tv[3 * t + c] = v;
        const a = b.ta[3 * t + c];
        for (let m = 0; m < maps; m++) {
          if (b.mapFrom[m] === a) b.ta[3 * t + c] = b.mapTo[m];
        }
      }
      b.terr[t] = bound;
      starAdd(v, t);
    }
    b.degree[u] = 0;
    if (multi) {
      // The chain closes over u: edge u-other becomes v-other
      b.falive[edgeUV] = 0;
      if (b.fa[edgeUP] === u) b.fa[edgeUP] = v;
      else b.fb[edgeUP] = v;
      b.ferr[edgeUP] = chainError;
      for (let q = 0; q < b.feCount[v]; q++) {
        if (b.fe[v * 4 + q] === edgeUV) b.fe[v * 4 + q] = edgeUP;
      }
    }
    b.flags[u] |= GONE;
    return bound;
  }

  /** The attribute neighbour p uses in a triangle round u where u uses attribute au. */
  function attrAt(u, au, p) {
    const b = B;
    const base = u * STAR;
    for (let k = 0; k < b.degree[u]; k++) {
      const t = b.star[base + k];
      let hasU = false,
        ap = -1;
      for (let c = 0; c < 3; c++) {
        if (b.tv[3 * t + c] === u && b.ta[3 * t + c] === au) hasU = true;
        if (b.tv[3 * t + c] === p) ap = b.ta[3 * t + c];
      }
      if (hasU && ap >= 0) return ap;
    }
    return -1;
  }

  /**
   * The height at u's plan place of the triangles round u with v in its place, on v's attribute
   * av; NaN where none covers it.
   */
  function surfaceAt(u, v, nEdge, av) {
    const b = B;
    const x = b.px[u],
      y = b.py[u];
    const x0 = b.px[v],
      y0 = b.py[v];
    for (let k = 0; k < b.degree[u]; k++) {
      const t = b.starU[k];
      if (isEdgeTri(t, nEdge)) continue;
      let i0 = 0;
      while (b.tv[3 * t + i0] !== u) {
        i0++;
      }
      const c1 = 3 * t + ((i0 + 1) % 3),
        c2 = 3 * t + ((i0 + 2) % 3);
      const p1 = b.tv[c1],
        p2 = b.tv[c2];
      const d = (b.px[p1] - x0) * (b.py[p2] - y0) - (b.py[p1] - y0) * (b.px[p2] - x0);
      if (Math.abs(d) < 1e-15) continue;
      const l1 = ((x - x0) * (b.py[p2] - y0) - (y - y0) * (b.px[p2] - x0)) / d;
      const l2 = ((b.px[p1] - x0) * (y - y0) - (b.py[p1] - y0) * (x - x0)) / d;
      const l0 = 1 - l1 - l2;
      if (l0 < -1e-6 || l1 < -1e-6 || l2 < -1e-6) continue;
      return l0 * b.az[av] + l1 * b.az[b.ta[c1]] + l2 * b.az[b.ta[c2]];
    }
    return NaN;
  }

  /**
   * Whether triangle t, with v in u's place, faces within COS_GUARD of each corner's normal,
   * and round a blank stays within EPS_Z of the circle across its rows. A blank's plan slope
   * across the rows is the surface's scaled by its radius over the blank's.
   */
  function faceHolds(t, u, v, maps, bound) {
    const b = B;
    let i0 = 0;
    while (b.tv[3 * t + i0] !== u) {
      i0++;
    }
    const c1 = 3 * t + ((i0 + 1) % 3),
      c2 = 3 * t + ((i0 + 2) % 3);
    const p1 = b.tv[c1],
      p2 = b.tv[c2];
    let a0 = b.ta[3 * t + i0];
    for (let m = 0; m < maps; m++) {
      if (b.mapFrom[m] === a0) a0 = b.mapTo[m];
    }
    const a1 = b.ta[c1],
      a2 = b.ta[c2];
    const ux = b.px[p1] - b.px[v],
      uy = b.py[p1] - b.py[v],
      uz = b.az[a1] - b.az[a0];
    const wx = b.px[p2] - b.px[v],
      wy = b.py[p2] - b.py[v],
      wz = b.az[a2] - b.az[a0];
    const nx = uy * wz - uz * wy,
      nz = ux * wy - uy * wx;
    let ny = uz * wx - ux * wz;
    if (!T.block) ny *= (3 * T.radius) / (b.az[a0] + b.az[a1] + b.az[a2]);
    const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (l < 1e-15) return false;
    const cos = COS_GUARD * l;
    if (nx * b.anx[a0] + ny * b.any[a0] + nz * b.anz[a0] < cos) return false;
    if (nx * b.anx[a1] + ny * b.any[a1] + nz * b.anz[a1] < cos) return false;
    if (nx * b.anx[a2] + ny * b.any[a2] + nz * b.anz[a2] < cos) return false;
    if (!T.block) {
      const low = Math.min(b.py[v], b.py[p1], b.py[p2]),
        high = Math.max(b.py[v], b.py[p1], b.py[p2]);
      const rho = Math.max(b.az[a0], b.az[a1], b.az[a2]);
      const sag = rho * (1 - Math.cos((high - low) / T.radius / 2));
      if (bound + sag > T.eps * T.cell) return false;
    }
    return true;
  }

  /** Whether triangle t, with v in u's place, stays within EPS_Z of a blank's circle. */
  function chordHolds(t, u, v, bound) {
    const b = B;
    let low = b.py[v],
      high = low,
      rho = 0;
    for (let c = 0; c < 3; c++) {
      const w = b.tv[3 * t + c];
      if (w === u) continue;
      low = Math.min(low, b.py[w]);
      high = Math.max(high, b.py[w]);
      rho = Math.max(rho, b.az[b.ta[3 * t + c]]);
    }
    rho = Math.max(rho, b.az[b.attrs[u * 4]]);
    return bound + rho * (1 - Math.cos((high - low) / T.radius / 2)) <= T.eps * T.cell;
  }

  /** Whether every triangle round u lies on one plane, a plane to each side of a chain. */
  function planarStar(u) {
    const b = B;
    const base = u * STAR;
    for (let k = 0; k < b.degree[u]; k++) {
      const c = 3 * b.star[base + k];
      const p = b.plane[b.ta[c]];
      if (p < 0 || b.plane[b.ta[c + 1]] !== p || b.plane[b.ta[c + 2]] !== p) return false;
    }
    return true;
  }

  const TOP_LEVEL = 7;

  /** A lattice vertex's quadtree level: how many times two divides both its column and row. */
  function level(v) {
    const i = v % T.nc,
      j = (v - i) / T.nc;
    const m = i | j;
    return m === 0 ? TOP_LEVEL - 1 : Math.min(TOP_LEVEL - 1, 31 - Math.clz32(m & -m));
  }

  function heapPush(v, key) {
    const b = B;
    let i = b.heapPos[v];
    if (i < 0) {
      i = T.heapSize++;
      b.heapVert[i] = v;
      b.heapPos[v] = i;
      b.heapKey[i] = key;
      heapUp(i);
      return;
    }
    const old = b.heapKey[i];
    b.heapKey[i] = key;
    if (key < old) heapUp(i);
    else heapDown(i);
  }

  function heapPop() {
    const b = B;
    const v = b.heapVert[0];
    b.heapPos[v] = -1;
    const last = --T.heapSize;
    if (last > 0) {
      b.heapVert[0] = b.heapVert[last];
      b.heapKey[0] = b.heapKey[last];
      b.heapPos[b.heapVert[0]] = 0;
      heapDown(0);
    }
    return v;
  }

  function heapUp(i) {
    const b = B;
    const v = b.heapVert[i],
      key = b.heapKey[i];
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (b.heapKey[p] <= key) break;
      b.heapVert[i] = b.heapVert[p];
      b.heapKey[i] = b.heapKey[p];
      b.heapPos[b.heapVert[i]] = i;
      i = p;
    }
    b.heapVert[i] = v;
    b.heapKey[i] = key;
    b.heapPos[v] = i;
  }

  function heapDown(i) {
    const b = B;
    const n = T.heapSize;
    const v = b.heapVert[i],
      key = b.heapKey[i];
    for (;;) {
      let c = 2 * i + 1;
      if (c >= n) break;
      if (c + 1 < n && b.heapKey[c + 1] < b.heapKey[c]) c++;
      if (b.heapKey[c] >= key) break;
      b.heapVert[i] = b.heapVert[c];
      b.heapKey[i] = b.heapKey[c];
      b.heapPos[b.heapVert[i]] = i;
      i = c;
    }
    b.heapVert[i] = v;
    b.heapKey[i] = key;
    b.heapPos[v] = i;
  }

  // TODO(mesh-perf) - Curved tiles cost up to ~25 ms, most of it in one-by-one collapses
  /**
   * Removes vertices cheapest first while the surface stays within EPS_Z and the chains within
   * EPS_CHAIN. A vertex coming up tries the collapse found for it last, as its triangles stand
   * now, and looks for another only when that no longer holds; it waits again while another
   * may cost less. One that cannot go comes back when a collapse changes its triangles.
   */
  function decimate() {
    const b = B;
    T.heapSize = 0;
    T.step = (T.eps * T.cell) / STEPS;
    // Lattice vertices come up finest level first, as in a quadtree, so a plane coarsens
    // evenly instead of in long fans
    const nLattice = T.nc * T.nr;
    for (let v = 0; v < T.verts; v++) {
      b.heapPos[v] = -1;
      b.cost[v] = 0;
      b.target[v] = -1;
      if (!(b.flags[v] & (LOCKED | GONE))) heapPush(v, v < nLattice ? level(v) * 1e-9 * T.step : 0);
    }
    const candidates = b.candidates;
    while (T.heapSize > 0) {
      const u = heapPop();
      if (b.flags[u] & (LOCKED | GONE)) continue;
      // On a plane every collapse costs the same: the first the mesh allows will do
      const mode = planarStar(u) ? PLANAR : FULL;
      let target = b.target[u],
        cost = Infinity;
      if (target >= 0 && !(b.flags[target] & GONE)) cost = collapse(u, target, false, mode);
      if (cost === Infinity) {
        let n = 0;
        if (b.attrCount[u] > 1) {
          if (chainOf(u) !== 2) continue;
          candidates[n++] = chainNext[0];
          candidates[n++] = chainNext[1];
        } else {
          const stamp = ++T.stamp;
          b.seen[u] = stamp;
          for (let k = 0; k < b.degree[u]; k++) {
            const t = b.star[u * STAR + k];
            for (let c = 0; c < 3; c++) {
              const w = b.tv[3 * t + c];
              if (b.seen[w] === stamp) continue;
              b.seen[w] = stamp;
              // Coarser targets first: they stay longest
              const l = w < nLattice ? level(w) : TOP_LEVEL;
              let q = n++;
              while (q > 0 && b.levels[q - 1] < l) {
                candidates[q] = candidates[q - 1];
                b.levels[q] = b.levels[q - 1];
                q--;
              }
              candidates[q] = w;
              b.levels[q] = l;
            }
          }
        }
        // Any collapse in the step being taken will do as well as the cheapest
        const enough = T.heapSize > 0 ? (Math.floor(b.heapKey[0] / T.step) + 1) * T.step : Infinity;
        target = -1;
        for (let q = 0; q < n; q++) {
          const c = collapse(u, candidates[q], false, mode);
          if (c < cost) {
            cost = c;
            target = candidates[q];
            if (mode === PLANAR || c < enough) break;
          }
        }
      }
      b.cost[u] = cost;
      b.target[u] = target;
      if (target < 0) continue;
      // Costs are compared by steps of the tolerance: a finer order buys little and keeps
      // putting vertices back
      if (T.heapSize > 0 && Math.floor(cost / T.step) > Math.floor(b.heapKey[0] / T.step)) {
        heapPush(u, cost);
        continue;
      }
      collapse(u, target, true, mode);
      // Those that could not go may now: back in the queue
      for (let k = 0; k < T.starCount; k++) {
        const t = b.starU[k];
        for (let c = 0; c < 3; c++) {
          const w = b.tv[3 * t + c];
          if (b.flags[w] & (LOCKED | GONE) || b.heapPos[w] >= 0) continue;
          heapPush(w, Number.isFinite(b.cost[w]) ? b.cost[w] : T.eps * T.cell);
        }
      }
    }
  }

  /**
   * Each wall edge's plan normal toward its lower side and its two sides' heights at each end,
   * from the triangles either side of it. False when it no longer stands between two.
   */
  function wallSides(e) {
    const b = B;
    const p = b.fa[e],
      q = b.fb[e];
    const ex = b.px[q] - b.px[p],
      ey = b.py[q] - b.py[p];
    let found = 0,
      leftP = 0,
      leftQ = 0,
      rightP = 0,
      rightQ = 0;
    for (let k = 0; k < b.degree[p]; k++) {
      const t = b.star[p * STAR + k];
      let ap = -1,
        aq = -1,
        third = -1;
      for (let c = 0; c < 3; c++) {
        const w = b.tv[3 * t + c];
        if (w === p) ap = b.ta[3 * t + c];
        else if (w === q) aq = b.ta[3 * t + c];
        else third = w;
      }
      if (aq < 0) continue;
      found++;
      if (ex * (b.py[third] - b.py[p]) - ey * (b.px[third] - b.px[p]) > 0) {
        leftP = b.az[ap];
        leftQ = b.az[aq];
      } else {
        rightP = b.az[ap];
        rightQ = b.az[aq];
      }
    }
    if (found !== 2) return false;
    const l = Math.sqrt(ex * ex + ey * ey);
    const leftLower = leftP + leftQ < rightP + rightQ;
    const sign = leftLower ? 1 : -1;
    // Left of p to q is (-ey, ex)
    b.fnx[e] = (-ey / l) * sign;
    b.fny[e] = (ex / l) * sign;
    const z = 4 * e;
    b.fz[z] = leftLower ? rightP : leftP;
    b.fz[z + 1] = leftLower ? leftP : rightP;
    b.fz[z + 2] = leftLower ? rightQ : leftQ;
    b.fz[z + 3] = leftLower ? leftQ : rightQ;
    return true;
  }

  // A wall end's heights, top down, into endZ[side]
  const endZ = [new Float64Array(12), new Float64Array(12)];

  /**
   * Wall edge e's heights at its end v, top down: its own top and foot, and between them every
   * other wall's there, so walls meeting at a vertex share their vertical edges. One height
   * where the wall has none there.
   * @returns {number} how many
   */
  function wallEnd(e, v, side) {
    const b = B;
    const list = endZ[side];
    const z = 4 * e + (b.fa[e] === v ? 0 : 2);
    const top = b.fz[z],
      foot = b.fz[z + 1];
    let n = 0;
    list[n++] = top;
    if (top - foot <= T.bare) return n;
    for (let k = 0; k < b.feCount[v]; k++) {
      const g = b.fe[v * 4 + k];
      if (g === e || !b.falive[g] || b.ftype[g] !== WALL) continue;
      const y = 4 * g + (b.fa[g] === v ? 0 : 2);
      for (let h = 0; h < 2; h++) {
        const at = b.fz[y + h];
        if (at >= top - T.bare || at <= foot + T.bare) continue;
        // In order, once each
        let q = n;
        while (q > 1 && list[q - 1] < at) {
          q--;
        }
        if (Math.abs(list[q - 1] - at) <= T.bare) continue;
        for (let r = n; r > q; r--) list[r] = list[r - 1];
        list[q] = at;
        n++;
      }
    }
    list[n++] = foot;
    return n;
  }

  // A wall vertex's plan normal on the edge in hand
  const wallN = new Float64Array(2);

  /**
   * Vertex v's wall normal on wall edge e: its wall edges' normals weighted by length, those
   * turning a corner from e left out. A crossing on the tile's border has the carver's wall
   * direction instead, which the tile across the seam reads alike.
   */
  function wallNormal(v, e) {
    const b = B;
    const fx = b.fnx[e],
      fy = b.fny[e];
    if (b.kind[v] === CROSSING && b.flags[v] & BORDER && b.mx[v] * fx + b.my[v] * fy >= COS_WALL) {
      wallN[0] = b.mx[v];
      wallN[1] = b.my[v];
      return;
    }
    let sx = 0,
      sy = 0;
    for (let k = 0; k < b.feCount[v]; k++) {
      const g = b.fe[v * 4 + k];
      if (!b.falive[g] || b.ftype[g] !== WALL) continue;
      const gx = b.fnx[g],
        gy = b.fny[g];
      if (gx * fx + gy * fy < COS_WALL) continue;
      const l = Math.hypot(b.px[b.fb[g]] - b.px[b.fa[g]], b.py[b.fb[g]] - b.py[b.fa[g]]);
      sx += gx * l;
      sy += gy * l;
    }
    const l = Math.sqrt(sx * sx + sy * sy);
    wallN[0] = sx / l;
    wallN[1] = sy / l;
  }

  /**
   * A blank's turn at plan row y. On a grid row it is the row's own, as the carver and the end
   * caps work it out, so points there meet theirs and the seam's exactly.
   */
  function turnAt(y) {
    const job = T.job;
    const f = y / T.stepV,
      r = Math.round(f);
    if (Math.abs(f - r) > 1e-6) return y / T.radius;
    return (((r % job.rows) + job.rows) % job.rows) * job.dTheta;
  }

  /** A point of the tile in the part frame, from its plan place and height, into out at o. */
  function place(out, o, x, y, z) {
    const job = T.job;
    if (T.block) {
      out[o] = x;
      out[o + 1] = y;
      out[o + 2] = z - job.originZ;
      return;
    }
    const theta = turnAt(y);
    const across = job.axisB + z * Math.sin(theta) - job.originB;
    out[o] = job.aboutY ? across : x;
    out[o + 1] = job.aboutY ? x : across;
    out[o + 2] = job.axisC + z * Math.cos(theta) - job.originC;
  }

  /**
   * A normal in the part frame from the tile's frame at plan row y: along the axis, along the
   * turn, and out from the axis round a blank.
   */
  function turn(out, o, nx, ny, nz, y) {
    if (T.block) {
      out[o] = nx;
      out[o + 1] = ny;
      out[o + 2] = nz;
      return;
    }
    const theta = turnAt(y);
    const s = Math.sin(theta),
      c = Math.cos(theta);
    const across = ny * c + nz * s;
    out[o] = T.job.aboutY ? across : nx;
    out[o + 1] = T.job.aboutY ? nx : across;
    out[o + 2] = -ny * s + nz * c;
  }

  /**
   * The arrays the page draws: the surface's triangles, one vertex for each vertex side they
   * use, and a quad down each wall edge from its upper side to its lower, facing the cut. A
   * triangle all down at a block's cut-through floor is dropped. Round a blank turned about Y,
   * the part frame mirrors the plan, so every triangle turns over.
   */
  function output(started) {
    const b = B;
    const through = T.block ? T.job.through : -Infinity;
    const out = b.out;
    out.fill(-1, 0, T.attrsUsed);
    b.written.fill(0, 0, T.attrsUsed);
    let count = 0,
      triangles = 0;
    for (let t = 0; t < T.tris; t++) {
      if (!b.talive[t]) continue;
      const c = 3 * t;
      const low = Math.max(b.az[b.ta[c]], b.az[b.ta[c + 1]], b.az[b.ta[c + 2]]) <= through;
      if (low) {
        b.talive[t] = 2;
        continue;
      }
      triangles++;
      for (let k = 0; k < 3; k++) {
        const a = b.ta[c + k];
        if (out[a] < 0) out[a] = count++;
      }
    }
    // A strip down each wall edge
    let wallVerts = 0,
      wallTris = 0;
    T.bare = 1e-6 * T.cell;
    for (let e = 0; e < T.fedges; e++) {
      if (!b.falive[e] || b.ftype[e] !== WALL) continue;
      if (!wallSides(e)) b.falive[e] = 0;
    }
    for (let e = 0; e < T.fedges; e++) {
      if (!b.falive[e] || b.ftype[e] !== WALL) continue;
      const nP = wallEnd(e, b.fa[e], 0),
        nQ = wallEnd(e, b.fb[e], 1);
      if (nP + nQ < 3) {
        b.falive[e] = 0;
        continue;
      }
      wallVerts += nP + nQ;
      wallTris += nP + nQ - 2;
    }
    // The page's edge runs straight from cell to cell along the stock's sides: a feature
    // crossing one leaves a sliver between that and the tile's border, filled in the side's plane
    const ends = sidePatches(null, null, null, 0, 0);
    const total = count + wallVerts + 4 * ends;
    const positions = new Float32Array(3 * total);
    const normals = new Float32Array(3 * total);
    const length = 3 * (triangles + wallTris + 2 * ends);
    const index = total > 65535 ? new Uint32Array(length) : new Uint16Array(length);
    const mirror = !T.block && T.job.aboutY;
    let k = 0;
    for (let t = 0; t < T.tris; t++) {
      if (b.talive[t] !== 1) continue;
      for (let c = 0; c < 3; c++) {
        const a = b.ta[3 * t + c];
        if (b.written[a]) continue;
        b.written[a] = 1;
        const v = b.tv[3 * t + c];
        place(positions, 3 * out[a], b.px[v], b.py[v], b.az[a]);
        turn(normals, 3 * out[a], b.anx[a], b.any[a], b.anz[a], b.py[v]);
      }
      index[k++] = out[b.ta[3 * t]];
      index[k++] = out[b.ta[3 * t + (mirror ? 2 : 1)]];
      index[k++] = out[b.ta[3 * t + (mirror ? 1 : 2)]];
    }
    let w = count;
    for (let e = 0; e < T.fedges; e++) {
      if (!b.falive[e] || b.ftype[e] !== WALL) continue;
      const p = b.fa[e],
        q = b.fb[e];
      const nP = wallEnd(e, p, 0),
        nQ = wallEnd(e, q, 1);
      const zP = endZ[0],
        zQ = endZ[1];
      for (let c = 0; c < nP; c++) {
        wallPoint(positions, normals, w + c, p, e, zP[c]);
      }
      for (let c = 0; c < nQ; c++) {
        wallPoint(positions, normals, w + nP + c, q, e, zQ[c]);
      }
      // Facing the cut: the strip's turn follows the side its normal points to
      const ex = b.px[q] - b.px[p],
        ey = b.py[q] - b.py[p];
      const forward = ex * b.fny[e] - ey * b.fnx[e] > 0 !== mirror;
      // Zipped down both ends together, the higher next point first
      let a = 0,
        c = 0;
      while (a < nP - 1 || c < nQ - 1) {
        if (c < nQ - 1 && (a === nP - 1 || zQ[c + 1] >= zP[a + 1])) {
          k = wallTriangle(index, k, w + a, w + nP + c, w + nP + c + 1, forward);
          c++;
        } else {
          k = wallTriangle(index, k, w + a, w + nP + c, w + a + 1, forward);
          a++;
        }
      }
      w += nP + nQ;
    }
    if (ends > 0) k = sidePatches(positions, normals, index, k, w);
    return { positions, normals, index: index.subarray(0, k), ms: performance.now() - started };
  }

  // A side patch's corners: the lattice vertex before the crossing, its two sides, the one after
  const patchV = new Int32Array(4);
  const patchZ = new Float64Array(4);
  const outward = new Float64Array(3);

  /**
   * For each crossing on the stock's own sides: the page's edge runs straight between the
   * lattice vertices either side of it, the tile's border through the crossing's two sides. Each
   * triangle between them faces out on its own, as they overlap the edge where the border dips
   * inside its line. With no arrays, only counts them.
   * @returns {number} the patches; with arrays, k past their indices
   */
  function sidePatches(positions, normals, index, k, w) {
    const b = B;
    const { nc, nr } = T;
    const job = T.job;
    const s = outerSides();
    let count = 0;
    // Each side: its first lattice vertex and the step to the next, its crossings from where
    // they start and how many edges, and which way is out of the stock, x and y in plan
    const runs = [];
    if (s.bottom) runs.push([0, 1, b.hEdge, 0, nc - 1, 0, -1]);
    if (s.top) runs.push([(nr - 1) * nc, 1, b.hEdge, (nr - 1) * (nc - 1), nc - 1, 0, 1]);
    if (s.left) runs.push([0, nc, b.vEdge, 0, nr - 1, -1, 0]);
    if (s.right) runs.push([nc - 1, nc, b.vEdge, (nc - 1) * (nr - 1), nr - 1, 1, 0]);
    for (const [first, step, edges, base, length, ox, oy] of runs) {
      // Round a blank its ends face along the axis
      outward[0] = T.block || !job.aboutY ? ox : 0;
      outward[1] = T.block ? oy : job.aboutY ? ox : 0;
      outward[2] = 0;
      for (let q = 0; q < length; q++) {
        const x = edges[base + q];
        if (x < 0) continue;
        count++;
        if (!positions) continue;
        patchV[0] = first + q * step;
        patchV[1] = patchV[2] = x;
        patchV[3] = first + (q + 1) * step;
        patchZ[0] = b.az[patchV[0]];
        patchZ[1] = b.az[b.attrs[x * 4]];
        patchZ[2] = b.az[b.attrs[x * 4 + 1]];
        patchZ[3] = b.az[patchV[3]];
        for (let c = 0; c < 4; c++) {
          const o = 3 * (w + c);
          place(positions, o, b.px[patchV[c]], b.py[patchV[c]], patchZ[c]);
          normals[o] = outward[0];
          normals[o + 1] = outward[1];
          normals[o + 2] = outward[2];
        }
        if (patchZ[1] !== patchZ[2]) k = sideTriangle(positions, index, k, w, w + 1, w + 2);
        k = sideTriangle(positions, index, k, w, w + 2, w + 3);
        w += 4;
      }
    }
    return positions ? k : count;
  }

  /** Triangle (a, b, c) of a side patch, turned to face outward. */
  function sideTriangle(positions, index, k, a, b, c) {
    const p = 3 * a,
      q = 3 * b,
      r = 3 * c;
    const ux = positions[q] - positions[p],
      uy = positions[q + 1] - positions[p + 1],
      uz = positions[q + 2] - positions[p + 2];
    const vx = positions[r] - positions[p],
      vy = positions[r + 1] - positions[p + 1],
      vz = positions[r + 2] - positions[p + 2];
    const facing =
      (uy * vz - uz * vy) * outward[0] +
      (uz * vx - ux * vz) * outward[1] +
      (ux * vy - uy * vx) * outward[2];
    index[k++] = a;
    index[k++] = facing >= 0 ? b : c;
    index[k++] = facing >= 0 ? c : b;
    return k;
  }

  function wallTriangle(index, k, a, b, c, forward) {
    index[k++] = a;
    index[k++] = forward ? b : c;
    index[k++] = forward ? c : b;
    return k;
  }

  /**
   * A wall corner: vertex v's plan place at height z, and its wall normal on edge e. Round a
   * blank a plan direction across the rows shrinks with the radius, so the normal tilts with it.
   */
  function wallPoint(positions, normals, o, v, e, z) {
    const b = B;
    wallNormal(v, e);
    let nx = wallN[0],
      ny = wallN[1];
    if (!T.block) {
      nx *= z / T.radius;
      const l = Math.sqrt(nx * nx + ny * ny);
      nx /= l;
      ny /= l;
    }
    place(positions, 3 * o, b.px[v], b.py[v], z);
    turn(normals, 3 * o, nx, ny, 0, b.py[v]);
  }

  /**
   * A tile all one height with no feature, or no cut yet: a block's two triangles; a blank's
   * strip between its border columns, keeping the rows the seam rule keeps there.
   */
  function flat(job, started) {
    const height = job.heights ? job.heights[0] : job.height;
    const nc = job.nc,
      nr = job.nr;
    const x0 = job.xs[HALO],
      x1 = job.xs[HALO + nc - 1];
    if (job.block) {
      if (height <= job.through) {
        return {
          positions: new Float32Array(0),
          normals: new Float32Array(0),
          index: new Uint16Array(0),
          ms: performance.now() - started,
        };
      }
      const s = outerSides();
      const z = height - job.originZ;
      if (!s.left && !s.right && !s.bottom && !s.top) {
        const y0 = job.ys[HALO],
          y1 = job.ys[HALO + nr - 1];
        return {
          positions: new Float32Array([x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z]),
          normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
          index: new Uint16Array([0, 1, 2, 0, 2, 3]),
          ms: performance.now() - started,
        };
      }
      return flatSides(job, s, z, started);
    }
    const keep = (j, every) => every || j === 0 || j === nr - 1 || (job.r0 + j) % T.run === 0;
    const left = [],
      right = [];
    for (let j = 0; j < nr; j++) {
      if (keep(j, job.c0 === 0)) left.push(j);
      if (keep(j, job.c0 + nc - 1 === job.cols - 1)) right.push(j);
    }
    const count = left.length + right.length;
    const positions = new Float32Array(3 * count);
    const normals = new Float32Array(3 * count);
    let o = 0;
    for (const j of left) {
      const y = (job.r0 + j) * T.stepV;
      place(positions, 3 * o, x0, y, height);
      turn(normals, 3 * o++, 0, 0, 1, y);
    }
    for (const j of right) {
      const y = (job.r0 + j) * T.stepV;
      place(positions, 3 * o, x1, y, height);
      turn(normals, 3 * o++, 0, 0, 1, y);
    }
    // Zip the two columns up, the lower next row first
    const index = new Uint16Array(3 * (count - 2));
    const base = left.length,
      mirror = job.aboutY;
    let a = 0,
      c = 0,
      k = 0;
    const put = (p, q, r) => {
      index[k++] = p;
      index[k++] = mirror ? r : q;
      index[k++] = mirror ? q : r;
    };
    while (a < left.length - 1 || c < right.length - 1) {
      const nextLeft = a < left.length - 1 ? left[a + 1] : Infinity,
        nextRight = c < right.length - 1 ? right[c + 1] : Infinity;
      if (nextRight <= nextLeft) {
        put(a, base + c, base + c + 1);
        c++;
      } else {
        put(a, base + c, a + 1);
        a++;
      }
    }
    return { positions, normals, index, ms: performance.now() - started };
  }

  /**
   * A flat block tile on the stock's sides: every lattice vertex along those, as the seam rule
   * keeps them, its corners elsewhere, fanned from its middle.
   */
  function flatSides(job, s, z, started) {
    const { nc, nr } = job;
    const xs = job.xs,
      ys = job.ys;
    const loop = [];
    // Counterclockwise from (0, 0): along the bottom, up the right, back along the top, down
    for (let i = 0; i < nc - 1; i++) if (i === 0 || s.bottom) loop.push(xs[HALO + i], ys[HALO]);
    for (let j = 0; j < nr - 1; j++) {
      if (j === 0 || s.right) loop.push(xs[HALO + nc - 1], ys[HALO + j]);
    }
    for (let i = nc - 1; i > 0; i--) {
      if (i === nc - 1 || s.top) loop.push(xs[HALO + i], ys[HALO + nr - 1]);
    }
    for (let j = nr - 1; j > 0; j--) if (j === nr - 1 || s.left) loop.push(xs[HALO], ys[HALO + j]);
    const n = loop.length / 2;
    const positions = new Float32Array(3 * (n + 1));
    const normals = new Float32Array(3 * (n + 1));
    positions[0] = (xs[HALO] + xs[HALO + nc - 1]) / 2;
    positions[1] = (ys[HALO] + ys[HALO + nr - 1]) / 2;
    positions[2] = z;
    for (let q = 0; q < n; q++) {
      positions[3 * q + 3] = loop[2 * q];
      positions[3 * q + 4] = loop[2 * q + 1];
      positions[3 * q + 5] = z;
    }
    for (let q = 0; q <= n; q++) {
      normals[3 * q + 2] = 1;
    }
    const index = new Uint16Array(3 * n);
    for (let q = 0; q < n; q++) {
      index[3 * q] = 0;
      index[3 * q + 1] = q + 1;
      index[3 * q + 2] = q + 1 < n ? q + 2 : 1;
    }
    return { positions, normals, index, ms: performance.now() - started };
  }

  /** Whether a job's whole slice is one height, facing straight out, with no wall. */
  function uniform(job) {
    const { heights, normals, walls } = job;
    const { NO_WALL } = ROOT.StockModel.CHANNELS;
    const h = heights[0];
    for (let s = 0; s < heights.length; s++) {
      if (heights[s] !== h || walls[2 * s] !== NO_WALL) return false;
      if (normals[2 * s] !== 0 || normals[2 * s + 1] !== 0) return false;
    }
    return true;
  }

  /**
   * Meshes one tile. Walls and creases become sharp edges where the carver's data puts them,
   * the rest is decimated within the tile's tolerance, and normals come from the carver, never
   * from the triangles. A preview skips decimation: exact, with more triangles. Both tiles along
   * a seam keep the same border vertices from the same data, a preview's and a final's alike,
   * so their triangles meet without cracks.
   * @param {Object} job - StockGrid.job's: the tile's slice of every channel, HALO round it; eps,
   * the tolerance in cells (EPS_Z when null); preview, true to skip decimation
   * @returns {{positions: Float32Array, normals: Float32Array, index: Uint16Array|Uint32Array,
   *  ms: number, stages?: number[], built?: number, preview?: true}} positions and normals in
   *  the part frame; stages and built while the debug log is on; preview where decimation was
   *  skipped, which a flat tile never needs
   */
  function mesh(job) {
    const started = performance.now();
    T.job = job;
    T.nc = job.nc;
    T.nr = job.nr;
    T.sc = job.nc + 2 * HALO;
    T.cell = job.cell;
    T.eps = job.eps ?? EPS_Z;
    T.block = job.block;
    T.radius = job.block ? 0 : job.radius;
    T.stepV = job.block ? 0 : job.radius * job.dTheta;
    T.run = job.block ? 0 : runRows(job);
    if (!job.heights || uniform(job)) return flat(job, started);
    buffers();
    T.verts = 0;
    T.attrsUsed = 0;
    T.tris = 0;
    T.fedges = 0;
    // Marks restart each tile, so they never run out
    B.seen.fill(0);
    T.stamp = 0;
    // Each stage's ms go with the triangles while the debug log is on, for StockSurface's line:
    // decode, planes, build, seam, dropBorder, decimate; output's are what ms leaves over
    const timed = DebugLog.enabled();
    const stages = timed ? [0, 0, 0, 0, 0, 0] : null;
    let mark = started;
    const lap = (stage) => {
      if (!timed) return;
      const now = performance.now();
      stages[stage] = now - mark;
      mark = now;
    };
    decode(job);
    lap(0);
    planes();
    lap(1);
    build();
    lap(2);
    seam();
    lap(3);
    dropBorder();
    lap(4);
    const built = T.tris;
    // A preview is exact as built; its border vertices are a final's, so a swap leaves no crack
    if (!job.preview) decimate();
    lap(5);
    const result = output(started);
    if (timed) Object.assign(result, { stages, built });
    if (job.preview) result.preview = true;
    return result;
  }

  ROOT.StockMesher = Object.freeze({ TILE, HALO, mesh });
})();