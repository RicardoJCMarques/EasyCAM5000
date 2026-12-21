/*!
 * @file        toolpath/toolpath-context.js
 * @description Toolpath contexts - what a program needs from outside itself to be drawn, timed and carved: its tools, its stock, its rotary setup and the machine's motion limits, each value with where it came from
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
  // What a tool nobody described cuts as
  const DEFAULT_TOOL = Object.freeze({ type: 'flat', geometry: Object.freeze({ diameter: 3.175 }) });
  const DEFAULT_FEED = 300; // mm/min, feed moves before any F
  const RAPID_TURN = 7200; // per minute, rapids that only turn the rotary axis
  const BLANK_DIAMETER = 40; // mm, a rotary blank nothing sizes
  // mm of stock past the cuts' reach, by side, when neither the user nor a record sets them:
  // round the cuts in X and Y, the top at the surface and a millimetre under the deepest cut
  const STOCK_MARGINS = Object.freeze({
    stockMinX: 10,
    stockMaxX: 10,
    stockMinY: 10,
    stockMaxY: 10,
    stockMinZ: 0,
    stockMaxZ: 0,
  });
  // What simulation.stockDetail sets: about how many cells a stock grid holds; how far its
  // decimated surface may stand off the cells, in cells, which grows on finer grids to keep
  // about the same in mm as low's 0.1 cell; and how many tiles past the view's edges still
  // count as on screen, fewer at the lower levels slower machines pick
  const STOCK_DETAIL = Object.freeze({
    low: Object.freeze({ cells: 2097152, eps: 0.1, cull: 0 }),
    medium: Object.freeze({ cells: 5242880, eps: 0.16, cull: 1 }),
    high: Object.freeze({ cells: 10485760, eps: 0.22, cull: 2 }),
  });
  // The stock material 'auto' takes, by the app the program's job notes name (an id, read lower-case)
  const AUTO_MATERIAL = Object.freeze({ easytrace5000: 'pcb' });
  const ROUTES = ['a-word', 'a-linear', 'wrapped-linear'];
  const BOX_FIELDS = ['stockMinX', 'stockMaxX', 'stockMinY', 'stockMaxY', 'stockMinZ', 'stockMaxZ'];
  const BOX_KEYS = { stockMinX: 'minX', stockMaxX: 'maxX', stockMinY: 'minY', stockMaxY: 'maxY', stockMinZ: 'minZ', stockMaxZ: 'maxZ' };

  const finite = value => typeof value === 'number' && Number.isFinite(value);

  /**
   * The first candidate with a value, as {value, source}.
   * @param {Array<[string, *]>} candidates - [source, value] in precedence order; a function
   *   value is called only when every candidate before it is empty
   */
  const first = (candidates) => {
    for (const [source, candidate] of candidates) {
      const value = typeof candidate === 'function' ? candidate() : candidate;
      if (
        value !== undefined &&
        value !== null &&
        value !== '' &&
        !(typeof value === 'number' && !Number.isFinite(value))
      ) {
        return { value, source };
      }
    }
    return { value: null, source: 'default' };
  };

  /** The box the cuts take, or of all motion when nothing cuts. */
  const cutBox = program => {
    const { cut, all } = program.bounds;
    return [cut, all].find(box => box && finite(box.minX) && box.maxX >= box.minX) ?? null;
  };

  /**
   * Where the cuts reach: their box widened by the widest tool's radius, its top at Z0 when they
   * go below it, else at the top of the cuts. The stock's margins measure from its sides.
   * @returns {?Object} minX, maxX, minY, maxY, minZ and maxZ; null for a program with no extent
   */
  const reachBox = (program, tools) => {
    const box = cutBox(program);
    if (!box) return null;
    let reach = DEFAULT_TOOL.geometry.diameter / 2;
    for (const tool of tools) reach = Math.max(reach, (tool.geometry.diameter ?? 0) / 2);
    const top = box.minZ < 0 ? 0 : box.maxZ;
    return {
      minX: box.minX - reach,
      maxX: box.maxX + reach,
      minY: box.minY - reach,
      maxY: box.maxY + reach,
      minZ: Math.min(box.minZ, top),
      maxZ: top,
    };
  };

  /**
   * One description of a program's surroundings, as plain data. Pure: the
   * same program and input give the same context, so a consumer can compare
   * two by JSON to see what changed.
   * Precedence, per value: what the user set (an edit of this program, or
   * a machine setting they stored), a record in the file, a note or a
   * guess from the program itself, a fit to its motion, the default.
   * Sources: 'user', 'record', 'note', 'guess', 'fit', 'default'.
   */
  const ToolpathContext = {
    STOCK_MARGINS,

    /**
     * @param {Object} program - a ToolpathProgram
     * @param {Object} input
     * @param {Object} input.settings - the effective settings (SettingsStore.settings)
     * @param {Object} [input.sources] - their sources by path (SettingsStore.settingSources)
     * @param {Object} [input.edits] - this program's field edits by parameter name
     * @param {Object} [input.tools] - this program's tool edits by tool index: {type, geometry}
     * @returns {Object} values and sources by parameter name, the dwell unit's among them;
     *  tools, frame, stock and limits
     */
    resolve(program, input) {
      const settings = input.settings;
      const settingSources = input.sources ?? {};
      const edits = input.edits ?? {};
      const notes = program.jobNotes;
      const values = {};
      const sources = {};
      const put = (name, resolved) => {
        values[name] = resolved.value;
        sources[name] = resolved.source;
        return resolved.value;
      };

      const tools = program.tools.map(tool => ToolpathContext.resolveTool(tool, input.tools?.[tool.index]));

      // Rotary: the route says what turns the part and in what unit
      const word = program.rotaryWord;
      const record = notes.rotary;
      const recordRoute = ROUTES.includes(record?.route) ? record.route : null;
      const guessedRoute = word === 'A' || word === 'B' ? 'a-word' : null;
      const route = put('rotaryRoute', first([
        ['user', edits.rotaryRoute],
        ['record', recordRoute],
        ['guess', guessedRoute],
        ['default', 'off']
      ]));
      const recordAxis = record?.axis === 'x' || record?.axis === 'y' ? record.axis : null;
      const guessedAxis = word === 'B' ? 'y' : word === 'A' ? 'x' : null;
      let axis = put('rotaryAxis', first([
        ['user', edits.rotaryAxis],
        ['record', recordAxis],
        ['guess', guessedAxis],
        ['default', 'x']
      ]));
      // The arc rides the Y word, so the part can only turn about X
      if (route === 'wrapped-linear') axis = values.rotaryAxis = 'x';
      const recordStock = notes.stock;
      const diameter = put('rotaryBlankDiameter', first([
        ['user', edits.rotaryBlankDiameter],
        ['record', record?.diameter],
        ['record', recordStock?.shape === 'cylinder' ? recordStock.diameter : null],
        // A fit loops over every move: only when nothing before it holds a value, and only on a
        // route that turns the part
        ['fit', () => route === 'off' ? null : ToolpathContext.fitBlankDiameter(program, route, axis, edits.rotaryAxisZ ?? record?.z ?? 0, edits.rotaryAxisOffset ?? 0)],
        ['default', BLANK_DIAMETER]
      ]));
      // a-word and a-linear measure Z from the axis; wrapped-linear from the blank's top
      put('rotaryAxisZ', first([
        ['user', edits.rotaryAxisZ],
        ['record', record?.z],
        [route === 'wrapped-linear' ? 'guess' : 'default', route === 'wrapped-linear' ? -diameter / 2 : 0]
      ]));
      put('rotaryAxisOffset', first([
        ['user', edits.rotaryAxisOffset],
        ['default', 0]
      ]));
      const frame = route === 'off' ? null : {
        route,
        axis,
        z: values.rotaryAxisZ,
        cross: values.rotaryAxisOffset,
        radius: diameter / 2
      };

      // Stock: a box under a program drawn flat, a blank round the axis under one that turns
      // Each side a margin past the cuts' reach, positive adding stock and negative trimming it
      // into the cuts; a recorded box shows as the margins it leaves
      const reach = reachBox(program, tools);
      const boxRecord = recordStock?.shape === 'box' ? recordStock : null;
      const cylinderRecord = recordStock?.shape === 'cylinder' ? recordStock : null;
      // Outward from the reach box: down on a min side, up on a max side
      const outward = (name) => (BOX_KEYS[name].startsWith('min') ? -1 : 1);
      for (const name of BOX_FIELDS) {
        const key = BOX_KEYS[name];
        const along = frame && key.endsWith(frame.axis.toUpperCase()) ? cylinderRecord?.[key] : null;
        const recorded = boxRecord?.[key] ?? along;
        // A recorded side as the margin it leaves, to 0.1 µm: a 1/8" tool's radius stays exact
        const margin = reach && finite(recorded) ? (recorded - reach[key]) * outward(name) : null;
        put(
          name,
          first([
            ['user', edits[name]],
            ['record', margin === null ? null : Math.round(margin * 1e4) / 1e4],
            ['default', STOCK_MARGINS[name]],
          ]),
        );
      }
      // Where a side of the stock lands; null for a program with no extent
      const side = (name) => (reach ? reach[BOX_KEYS[name]] + values[name] * outward(name) : null);
      const shape = !frame ? 'box' : frame.axis === 'y' ? 'cylinderY' : 'cylinderX';
      const aboutY = frame?.axis === 'y';
      const material = settings.simulation.stockMaterial === 'auto'
        ? (AUTO_MATERIAL[notes.job?.app] ?? 'plain')
        : settings.simulation.stockMaterial;
      const detail = STOCK_DETAIL[settings.simulation.stockDetail] ?? STOCK_DETAIL.medium;
      const stock = {
        shape,
        mode: settings.simulation.stockMode,
        material,
        cells: detail.cells,
        eps: detail.eps,
        cull: detail.cull,
        box: frame
          ? null
          : {
              minX: side('stockMinX'),
              maxX: side('stockMaxX'),
              minY: side('stockMinY'),
              maxY: side('stockMaxY'),
              top: side('stockMaxZ'),
              bottom: side('stockMinZ'),
            },
        blank: frame
          ? {
              axis: frame.axis,
              axisB: frame.cross,
              axisC: frame.z,
              from: side(aboutY ? 'stockMinY' : 'stockMinX'),
              to: side(aboutY ? 'stockMaxY' : 'stockMaxX'),
              radius: frame.radius,
            }
          : null,
      };

      // Motion limits: the machine's settings; the dwell unit from the file unless the user set it
      const motion = settings.machine.motion;
      const dwellUnit = put(
        'dwellUnit',
        first([
          ['user', settingSources['machine.motion.dwellUnit'] === 'user' ? motion.dwellUnit : null],
          ['record', program.modes.dwellUnit],
          ['default', motion.dwellUnit]
        ])
      );
      const limits = {
        rapidFeed: settings.machine.speeds.rapidFeed,
        maxFeed: settings.machine.speeds.maxFeed,
        acceleration: motion.acceleration,
        junctionDeviation: motion.junctionDeviation,
        lookahead: motion.lookahead,
        rapidTurn: RAPID_TURN,
        defaultFeed: DEFAULT_FEED,
        dwellUnit
      };
      return { values, sources, tools, frame, stock, limits };
    },

    /**
     * One tool as it cuts: the user's edit, else the program's own type and
     * geometry where they describe a cutter, else the default tool.
     * @param {Object} tool - an entry of program.tools
     * @param {?{type: string, geometry: Object}} edit
     */
    resolveTool(tool, edit) {
      const base = { index: tool.index, number: tool.number, line: tool.line };
      if (edit?.type && edit.geometry?.diameter > 0) {
        return { ...base, type: edit.type, geometry: { ...edit.geometry }, source: 'user', sourceLine: null };
      }
      if (tool.geometry?.diameter > 0) {
        // A note gives a size; a type it does not name is read as a flat end mill
        return { ...base, type: tool.type ?? 'flat', geometry: { ...tool.geometry }, source: tool.source, sourceLine: tool.sourceLine };
      }
      return { ...base, type: DEFAULT_TOOL.type, geometry: { ...DEFAULT_TOOL.geometry }, source: 'default', sourceLine: null };
    },

    /**
     * The edit a Tool Details row makes: null when the row is the program's own tool as it
     * resolves with no edit, so an untouched row keeps its source.
     * @param {Object} tool - an entry of program.tools
     * @param {{type: string, geometry: Object}} row
     * @returns {?{type: string, geometry: Object}}
     */
    toolEdit(tool, row) {
      const own = ToolpathContext.resolveTool(tool, null);
      const spec = ROOT.ToolProfile.TYPES[row.type];
      // Only the fields the type uses: one the row cannot show is no edit
      const same = row.type === own.type && [...spec.required, ...spec.optional].every(
        field => (row.geometry[field] ?? null) === (own.geometry[field] ?? null)
      );
      return same ? null : { type: row.type, geometry: { ...row.geometry } };
    },

    /**
     * The blank's diameter from the program's motion, or null: under a-word
     * and a-linear Z is the distance from the axis, so the blank holds the
     * farthest cut; under wrapped-linear Y carries the arc, so one turn
     * spans pi times the diameter, at least.
     */
    fitBlankDiameter(program, route, axis, axisZ, cross) {
      const box = cutBox(program);
      if (!box || route === 'off') return null;
      const round = value => Math.round(value * 1000) / 1000;
      if (route === 'wrapped-linear') {
        const span = box.maxY - box.minY;
        const depth = Math.max(0, -box.minZ);
        const diameter = round(Math.max(span / Math.PI, 2 * depth));
        return diameter > 0 ? diameter : null;
      }
      const { kind, x, y, z } = program;
      const KIND = ROOT.ToolpathProgram.KIND;
      let far = 0;
      for (let i = 0; i < program.count; i++) {
        if (kind[i] === KIND.RAPID || kind[i] === KIND.DWELL) continue;
        const across = (axis === 'y' ? x[i] : y[i]) - cross;
        const reach = Math.hypot(across, z[i] - axisZ);
        if (reach > far) far = reach;
      }
      return far > 0 ? round(2 * far) : null;
    }
  };

  ROOT.ToolpathContext = ToolpathContext;
})();