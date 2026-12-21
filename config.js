/*!
 * @file        config.js
 * @description Centralized application configuration
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Architecture:
 * config.constants - Frozen at runtime (Object.freeze). Values two or more modules
 *  read, format specs and limits, the UI schema. A tunable one module reads is a
 *  constant at the top of that module. Never saved or exported.
 * config.defaults  - Factory-reset values for all user-facing settings. Cloned by
 *  CamCore.loadSettings which merges saved settings over the clone.
 */
// field-worker.js does NOT load this file: it installs a function-stripped snapshot of
// `constants` from the job payload as self.CAMConfig before importScripts, so the
// worker-clean modules bind to a live object.
globalThis.CAMConfig = {
  // ╔═══════════════════════════════════════════════════════════════════════╗
  // ║ MACHINE PARAMETERS                                                    ║
  // ║ Global settings form. The KEY is the settings path; the last segment  ║
  // ║ is the parameter name, used for the en.json lookup, the DOM id and    ║
  // ║ `conditional`. A post's or laser profile's own settings are not here  ║
  // ║ - they come from its descriptor and are keyed by owner automatically. ║
  // ║ An app removes an entry by setting it to null in its profile's        ║
  // ║ machineParameters block.                                              ║
  // ╚═══════════════════════════════════════════════════════════════════════╝
  machineParameters: {
    "gcode.postProcessor": { default: "grbl", type: "select", category: "post", source: "processors", classes: ["router"] },
    "gcode.units": { default: "mm", type: "select", category: "post", capability: "supportsUnits", classes: ["router"], options: [{ value: "mm"}, { value: "inch"}] },
    "gcode.lineNumbers": { default: false, type: "checkbox", category: "post", capability: "supportsLineNumbers", classes: ["router"] },
    "gcode.lineNumberStep": { default: 10, type: "number", category: "post", capability: "supportsLineNumbers", classes: ["router"], conditional: "lineNumbers", min: 1, max: 1000, step: 1 },
    "gcode.arcResolution": { default: 10, type: "number", category: "post", capability: "linearizesArcs", classes: ["router"], min: 1, max: 100, step: 1, unit: "points/mm" }, // Points per mm of arc where the post has no G2/G3
    "gcode.toolLengthCompMode": { default: "none", type: "select", category: "post", source: "tlcModes", classes: ["router"] },
    "gcode.absoluteZ": { default: false, type: "checkbox", category: "post", capability: "supportsAbsoluteZ", classes: ["router"] }, // Machine Z0 is fixed (the bed), not touched off on the stock.
    "machine.stock.thickness": { default: 1.8, type: "number", category: "stock", min: 0.1, step: 0.1, unit: "mm" },
    "machine.stock.width": { default: 200, type: "number", category: "stock", min: 1, step: 1, unit: "mm" },
    "machine.stock.length": { default: 150, type: "number", category: "stock", min: 1, step: 1, unit: "mm" },
    "machine.stock.margin": { default: 0, type: "number", category: "stock", min: 0, step: 1, unit: "mm" }, // Clearance kept around the geometry when fitting stock to it.
    "machine.stock.material": { default: "fr", type: "select", category: "stock", options: [
      { value: "fr" },
      { value: "plywood" },
      { value: "mdf" },
      { value: "hardwood" },
      { value: "softwood" },
      { value: "acrylic" },
      { value: "aluminum" },
      { value: "foam" },
      { value: "custom" }
    ] },
    "machine.stock.zeroReference": { default: "material", type: "select", category: "stock", options: [{value: "material"}, {value: "bed"}] },

    "machine.heights.safeZ": { default: 5, type: "number", category: "heights", step: 0.5, unit: "mm", classes: ["router"] },
    "machine.heights.travelZ": { default: 2, type: "number", category: "heights", step: 0.5, unit: "mm", classes: ["router"] },
    "machine.speeds.rapidFeed": { default: 1000, type: "number", category: "heights", step: 100, unit: "mm/min", classes: ["router"] },
    "machine.coolant": { default: "none", type: "select", category: "heights", capability: "supportsCoolant", classes: ["router"], options: [{ value: "none" }, { value: "mist" }, { value: "flood" }] },
    "machine.vacuum": { default: false, type: "checkbox", category: "heights", capability: "supportsCoolant", classes: ["router"] },

    "machine.heights.feedHeight": { default: 1 }, // Clearance above Z0 where the G0→G1 handoff occurs.
    "machine.heights.maxSafeDepth": { default: -10.1 }, // Negative Z limit. Deeper values raise a warning at generation.
    "machine.speeds.maxFeed": { default: 2000 },
    // Motion planning for timed playback; seeds only: the viewer's profile gives them fields.
    "machine.motion.acceleration": { default: 500 }, // mm/s²
    "machine.motion.junctionDeviation": { default: 0.01 }, // mm, as Grbl's $11
    "machine.motion.lookahead": { default: 32 }, // blocks; 0 plans the whole program
    "machine.motion.dwellUnit": { default: "s" }, // what a dwell's P word counts
    // Playback (simulation/*), seeds only: each app's profile places the fields where it shows the player
    "simulation.stockMode": { default: "solid" },
    "simulation.stockMaterial": { default: "auto" },
    "simulation.stockDetail": { default: "medium" },
    "simulation.speed": { default: 10 }, // program seconds per real second, one of constants.simulation.speeds
    "simulation.follow": { default: true }, // the listing keeps the playing line in view

    "gcode.rotaryAxis": { default: "x", type: "select", category: "rotary", classes: ["router"], invalidates: ["rotary"], options: [{ value: "x" }, { value: "y" }], }, // invalidates: the operation types whose generated geometry reads the setting - a change strikes them through.
    "gcode.rotaryChuckSide": { default: "low", type: "select", category: "rotary", classes: ["router"], invalidates: ["rotary"], options: [{ value: "low" }, { value: "high" }], }, // The end of the rotary axis the chuck holds: chuck-end parameters apply there, tail-end ones at the other.
    "gcode.rotaryRoute": { default: "off", type: "select", category: "rotary", source: "rotaryRoutes", classes: ["router"] }, // "off" only where the active setup declares no route.
    "gcode.indexDwell": { default: 0, type: "number", category: "rotary", min: 0, max: 5, step: 0.1, unit: "s", classes: ["router"] }, // Rotary index settling dwell, SECONDS.
    "gcode.rotaryAxisHeight": { default: null, type: "number", category: "rotary", capability: "supportsAbsoluteZ", classes: ["router"], conditional: "absoluteZ", nullable: true, min: 0, step: 0.1, unit: "mm", }, // Rotation centerline above machine Z0. Unset, absolute Z refuses a 4th-axis export.

    "machine.view.rotaryGrid": { default: true, type: "checkbox", category: "rotary", classes: ["router"] }, // The 4th-axis scene's ground grid; display only.
    "machine.view.rotaryWorkholding": { default: true, type: "checkbox", category: "rotary", classes: ["router"] }, // Its chuck and tailstock; display only.

    "laser.activeProfile": { default: "xtoolstudio", type: "select", category: "laser", source: "laserProfiles", classes: ["laser"] },
    "laser.spotSize": { default: 0.02, type: "number", category: "laser", min: 0.01, max: 1, step: 0.01, unit: "mm", classes: ["laser"] },
    "laser.exportFormat": { default: "svg", type: "select", category: "laser", classes: ["laser"], options: [{ value: "svg" }, { value: "png" }] },
    "laser.exportDPI": { default: 1000, type: "number", category: "laser", conditional: "exportFormat:png", classes: ["laser"], min: 100, max: 4000, step: 100, unit: "DPI" },
    "laser.exportPadding": { default: 5.0 }
  },

  // ╔═══════════════════════════════════════════════════════════════════════╗
  // ║ CONSTANTS                                                             ║
  // ║ Frozen at runtime; never persisted, exported, or imported. Only       ║
  // ║ values several modules or the worker must agree on, and tuning knobs. ║
  // ║ A value that one file reads lives in that file.                       ║
  // ╚═══════════════════════════════════════════════════════════════════════╝
  constants: {
    // ────────────────────────────────────────────────────────────────────
    // PRECISION
    // Canonical tolerance values. Every module references these instead of
    // hardcoding numbers. When adding a new tolerance, check if an existing
    // one already covers the use case before creating a new entry.
    //
    // ────────────────────────────────────────────────────────────────────
    precision: {
      epsilon: 1e-9, // Floating-point near-zero. Guard divisions, cross-product zero checks.
      coordinate: 0.001, // Coordinate tolerance (mm): closer than this is the same point. Booleans quantize separately, on the geometry.clipperScale grid.
      // Squared distance (mm²) under which the arc reconstructor merges two
      // vertices. It stays below one Clipper grid step squared, so only exact
      // duplicates merge; ClipperWrapper.initialize refuses to start otherwise.
      duplicateSq: 1e-9,
      rdpSimplification: 1e-4, // 2D polyline RDP tolerance.
      scalarField: 1e-4 // Height/radius comparison threshold for Float32 terrain fields.
    },
    // ────────────────────────────────────────────────────────────────────
    // 4TH AXIS
    // ────────────────────────────────────────────────────────────────────
    rotary: {
      // ── Generator tuning (read as constants.rotary) ──
      edgeRunCells: 2, // Consecutive covered cells before a row's inward scan calls it the model edge. Rejects single-cell pinholes without trimming genuinely thin tips.
      minRadiusClip: 0.01, // Smallest radius any radial target holds.
      stubDefaultMm: 0.5, // Drive core radius when none is resolved.
      autoLipFraction: 0.1, // Rollover lip depth as a fraction of tool diameter when the user leaves it at 0.
      padSlackMm: 0.1, // Grid padding beyond the cutting reach.
      indexClearance: 2,
      // ── Slicer / chain post-filtering (ride genOptions) ──
      minRadialitySin2: 0.05, // Reject faces within ~13° of axial (0 = off).
      simplifyTolerance: 0.01,
      minSegmentLength:  0.2,
      // ── Export ──
      // Fallback inverse-time (G93) ceiling for posts that don't declare
      // their own. F = feed/length blows up on microscopic segments and
      // hard-alarms most controllers above ~1e4.
      maxInverseTime: 9999.99
    },
    // ────────────────────────────────────────────────────────────────────
    // V-Carving
    // ────────────────────────────────────────────────────────────────────
    vcarve: {
      // Junction-fan prune floors, in multiples of sampleSpacing.
      branchLengthFactor: 3,
      branchDepthFactor: 1.5,
      // Corner-hood gate: minimum SIGNED tangent-direction change across
      // the corner window for a boundary vertex to be a corner. Signed,
      // not per-vertex: rounding short chords to the coordinate grid tilts
      // each one a little, so single vertices on a smooth wall can clear a
      // per-vertex threshold. Those tilts are zero-mean and cancel across
      // the window; a real corner does not.
      // Gates BOTH the resampler's keep decision and the spoke pass, which
      // have to agree or a kept corner never ramps. Deliberately not the
      // user's vcarveCornerAngle - that is contact separation for rib
      // classification, a different quantity at a different stage.
      resampleCornerAngle: 20,
      // Max angle (deg) a circumcentre may sit off a corner's bisector
      // and still be chosen as its spoke target.
      cornerRayMaxAngle: 45,
      // A vertex is a corner only when it owns this share of the ABSOLUTE
      // turn inside the window. A tessellated curve spreads its turn over
      // every sample in the window and fails; a corner concentrates it.
      cornerTurnShare: .5,
      // Corner window half-width, in multiples of sampleSpacing. THE knob
      // for false spokes: too small and a coarsely tessellated curve reads
      // as a run of corners, too large and a sharp apex between tight
      // fillets loses its ramp. Sweep this first.
      cornerWindow: 3,
      // Ring samples each way whose incident triangles are candidate spoke
      // targets. The apex's own ear can land outside the part, leaving it
      // with no candidate of its own.
      spokeSearchSpan: 2,
      // Circle fast path: max radial miss from the fitted circle as a
      // fraction of its radius. This IS the aspect gate: peak deviation
      // of a best-fit circle over an ellipse is (a - b)/2 at both axis
      // ends, so a band of tau*R accepts exactly a/b <= (1+tau)/(1-tau).
      // 0.02 => 1.041. Never floor this with sampleSpacing - that makes
      // the test absolute and size-independent, and small ellipses then
      // collapse to a single plunge while their larger twins do not.
      circleTolerance: 0.02,
      // Circumcentre ridge projection: max Newton-style steps onto the
      // locus equidistant from the two nearest boundary SEGMENTS. This is
      // a centring refinement only - clearance is exact wherever the point
      // ends up, so an unconverged step under-cuts by a hair and can never
      // gouge or step. 0 off.
      ridgeMaxSteps: 6,
      // Below this |n1 - n2| two contact normals are effectively parallel
      // (both contacts on one wall): no ridge here. Used to SELECT the
      // second contact, not to abort. ~20 deg apart.
      ridgeMinSeparation: .35,
      // Clearance grid cell, in multiples of sampleSpacing. Segments are
      // ~sampleSpacing long, so 2 keeps most segments in one or two cells.
      clearanceGridCell: 2,
      // Light x/y-only Laplacian over chain interiors after chaining;
      // t is re-queried from the relaxed positions afterwards.
      clearanceSmoothPasses: 2
    },
    // ────────────────────────────────────────────────────────────────────
    // GEOMETRY ENGINE
    // ────────────────────────────────────────────────────────────────────
    geometry: {
      // Clipper2 runs on integers: every boolean and offset multiplies mm by
      // this and divides the result back. 10,000 puts the grid at 0.1 µm, so
      // rounding moves a vertex at most 0.07 µm: 7% of precision.coordinate
      // (70% at 1,000). Bounds, for an app that needs another value:
      // - precision.duplicateSq must stay below (1 / clipperScale)²: true up to
      //   ~31,600 with 1e-9 (ClipperWrapper.initialize checks it).
      // - Clipper2 tests turns with double products of coordinate differences,
      //   exact while those stay under ~9.5e7 grid units: 9.5 m of part here.
      // - Offset round joins take their tolerance in mm (segments.tolerance),
      //   so the scale does not change their density.
      clipperScale: 10000,
      // Pipeline tessellation: Clipper input, arc reconstruction and laser
      // hatching. Every chord stays within `tolerance` (mm) of its curve, so a
      // full turn of radius r takes π / acos(1 - tolerance / r) chords, rounded
      // up to a multiple of 16 and held to [minPerTurn, maxPerTurn]: 32 at
      // r = 0.1, 112 at r = 1, 320 at r = 10, 1008 at r = 100. Béziers and
      // elliptical arcs keep the same tolerance.
      // - tolerance plus Clipper's rounding (0.71 / clipperScale mm) stays under
      //   precision.coordinate: the arc reconstructor tests points against
      //   their curve at that distance.
      // - minPerTurn 32 keeps each vertex's turn at 11.25° or less, under the
      //   V-Carve resampler's corner angle (vcarve.resampleCornerAngle, 20°).
      segments: { tolerance: 0.0005, minPerTurn: 32, maxPerTurn: 2048 }
    },
    // ────────────────────────────────────────────────────────────────────
    // RENDERER ENGINE
    // ────────────────────────────────────────────────────────────────────
    renderer: {
      context: {
        alpha: false,
        desynchronized: true
      },
      lodThreshold: 1,
      zoom: {
        fitPadding: 1.1,
        factor: 1.2,
        min: 0.01,
        max: 3000
      },
      emptyCanvas: {
        originMarginLeft: 0.10,
        originMarginBottom: 0.12,
        defaultScale: 10
      }
    },
    // ────────────────────────────────────────────────────────────────────
    // LANGUAGES
    // ────────────────────────────────────────────────────────────────────
    // Language packs offered to users, as locale -> name in that language,
    // for the picker. Only listed locales are fetched, so each needs a
    // language/<locale>.json. en stays: it is every pack's fallback.
    languages: {
      en: 'English',
      pt: 'Português',
      es: 'Español',
      fr: 'Français',
      de: 'Deutsch',
      ar: 'العربية' // NOTE - RTL styling not implemented in .css yet but it's tagged on the html and browsers mirror UI automatically.
    },
    // ────────────────────────────────────────────────────────────────────
    // POST-PROCESSOR SETUPS
    // ────────────────────────────────────────────────────────────────────
    // The shipped setups in  order Machine Settings lists them. The ids
    // are stored in settings and no custom setup may reuse one.
    setups: ['grbl', 'makera', 'grblhal', 'g2core', 'tinyg', 'uccnc', 'marlin', 'mach3', 'linuxcnc', 'roland', 'fanuc', 'winpcnc'],
    // ────────────────────────────────────────────────────────────────────
    // G-CODE COMMENT TEXT
    // ────────────────────────────────────────────────────────────────────
    // What BasePostProcessor.transliterate spells out before the NFKD fold to
    // printable ASCII, which drops anything without an ASCII decomposition.
    // Comment text is English, so these arrive in names: a file, an operation,
    // a tool.
    commentTransliteration: {
      '°': ' deg',
      '‘': "'",
      '’': "'",
      '‚': "'",
      '“': '"',
      '”': '"',
      '„': '"',
      '–': '-',
      '—': '-',
      '−': '-',
      '×': 'x',
      '±': '+/-',
      'µ': 'u',
      'μ': 'u',
      'ß': 'ss',
      'æ': 'ae',
      'Æ': 'AE',
      'œ': 'oe',
      'Œ': 'OE',
      'ø': 'o',
      'Ø': 'O',
      'ł': 'l',
      'Ł': 'L',
      'đ': 'd',
      'Đ': 'D',
      'ð': 'd',
      'Ð': 'D',
      'þ': 'th',
      'Þ': 'Th',
      'ı': 'i',
    },
    // ────────────────────────────────────────────────────────────────────
    // FILE FORMATS
    // ────────────────────────────────────────────────────────────────────
    // Each format a page can take: its extensions, how its head is sniffed and
    // its parser's tunables. core/file-formats.js routes files by them.
    formats: {
      gcode: {
        extensions: ['.nc', '.ngc', '.gcode', '.gc', '.g', '.tap', '.cnc', '.iso', '.eia', '.mpt', '.din'],
        sniff: { bytes: 4096, blocks: 3 }, // a file is G-code when its head holds this many G or M blocks
        noteLength: 200, // longer comments are not read for notes
        // Arc ends may miss the circle by rounding: grbl's limits. Past the last one the block is no arc.
        arcRadiusTolerance: 0.005, // mm
        arcRadiusRelative: 0.001,
        arcRadiusLimit: 0.5, // mm
        // Control parameters the file does not carry; they shape how a peck is drawn and timed, not where the hole is
        peckClearance: 0.5, // mm above the last depth where G83 feeds again
        chipBreak: 0.25, // mm G73 backs off
        // Job notes: `(easycam <kind> key=value ...)` comments that describe the job once
        // (CamCore.describeJob), for operators and for a viewer to read back. Keys match
        // case-insensitively; a list types a key as one of its ids, 'id' as a free lower-case id,
        // 'toolType' as one of ToolProfile.TYPES, 'text' as free text (quoted when it holds
        // spaces), 'list' as numbers joined by commas. `version` rises only when a key changes
        // meaning.
        jobNotes: {
          prefix: 'easycam',
          version: 1,
          // Version 1 files name these kinds header and operation
          aliases: { header: 'job', operation: 'op' },
          // The keys naming one note of a kind: a note split across lines repeats them
          identity: { tool: ['n'], op: ['n'], hole: ['op', 'n'] },
          kinds: {
            job: { v: 'int', app: 'id', post: 'id', dwell: ['s', 'ms'], units: ['mm', 'inch'], date: 'text' },
            tool: {
              n: 'int',
              type: 'toolType',
              diameter: 'number',
              cornerRadius: 'number',
              tipDiameter: 'number',
              angle: 'number',
              halfAngle: 'number',
              pointAngle: 'number',
              effectiveDiameter: 'number',
              cuttingLength: 'number',
              shankDiameter: 'number',
              totalLength: 'number',
              flutes: 'int',
              holderDiameter: 'number',
              holderStickout: 'number',
              name: 'text'
            },
            stock: {
              shape: ['box', 'cylinder'],
              minX: 'number',
              minY: 'number',
              minZ: 'number',
              maxX: 'number',
              maxY: 'number',
              maxZ: 'number',
              diameter: 'number'
            },
            rotary: {
              route: ['a-word', 'a-linear', 'wrapped-linear'],
              axis: ['x', 'y'],
              z: 'number',
              diameter: 'number',
              faces: 'list'
            },
            op: {
              n: 'int',
              type: 'id',
              tool: 'int',
              file: 'text',
              feed: 'number',
              plunge: 'number',
              spindle: 'number',
              depth: 'number',
              step: 'number',
              stepover: 'number',
              roughStepover: 'number',
              finishStepover: 'number',
              zmin: 'number'
            },
            hole: {
              op: 'int',
              n: 'int',
              size: 'number',
              slots: 'int',
              tool: 'int',
              diameter: 'number',
              feed: 'number',
              plunge: 'number',
              spindle: 'number'
            }
          }
        }
      }
    },
    // SIMULATION
    // Playback (simulation/*, the playback bar)
    simulation: {
      speeds: [1, 2, 5, 10, 25, 50, 100, 200] // playback speeds offered, program seconds per real second
    },
    // ────────────────────────────────────────────────────────────────────
    // LASER PROFILES
    // ────────────────────────────────────────────────────────────────────
    // The shipped profiles in order Machine Settings lists them. The ids
    // are stored in settings and no custom profile may reuse one.
    laserProfiles: ['generic', 'lasergrbl', 'xtoolstudio', 'lightburn', 'rdworks'],
    // ────────────────────────────────────────────────────────────────────
    // STORAGE KEYS
    // ────────────────────────────────────────────────────────────────────
    storageKeys: {
      // Shared across all apps on this domain
      theme: 'cam-theme',
      language: 'cam-language',
      // Custom files, one key per entry: cam-custom:<kind>:<id> (core/custom-files.js)
      custom: 'cam-custom'
    }
  },


  // ╔────────────────────────────────────────────────────────────────────═══════╗
  // ║ DEFAULTS                                                              ║
  // ║ Factory-reset values for all user-facing settings.                    ║
  // ║ CamCore.loadSettings deep-clones them at startup and merges the saved ║
  // ║ settings over the clone. A bad value here produces suboptimal but     ║
  // ║ recoverable results - it never crashes the engine.                    ║
  // ╚────────────────────────────────────────────────────────────────────═══════╝
  defaults: {
    pipeline: { machineClass: 'router', classByType: null },
    // ────────────────────────────────────────────────────────────────────
    // WORKERS
    // ────────────────────────────────────────────────────────────────────
    // Field worker pool size. Clamped to hardwareConcurrency - 1 at spawn
    // (FieldWorkerClient._poolSize), so this is a ceiling, not a demand.
    // Each worker importScripts the whole geometry stack, so it is a
    // memory/throughput trade:
    //  vcarve - ONE JOB PER SHAPE; scales with pool size. A 200-glyph
    //  relief - one job total. Never uses more than one worker.
    //  rotary - one job total. Never uses more than one worker.
    // 0 = auto (hardwareConcurrency - 1, capped). Set a positive value only
    // to define a static pool for debugging or when memory-constrained.
    fieldWorkerPool: 0,
    // ────────────────────────────────────────────────────────────────────
    // MACHINE
    // ────────────────────────────────────────────────────────────────────
    // Namespace roots for per-device settings. Filled by loadSettings from
    // each registered post-processor and laser profile - the device owns
    // its own settings, so adding one must not need an edit here. The empty
    // objects are the roots setSetting writes into.
    processorSettings: {},
    laserSettings: {},
    // ────────────────────────────────────────────────────────────────────
    // 4TH AXIS
    // ────────────────────────────────────────────────────────────────────
    rotary: {
      // Where a mesh sits along the rotary axis in the radial scene until
      // its Chuck or Center button says otherwise, and where Reset returns
      // it: 'chuck' puts the end the chuck holds on the origin, 'center'
      // its middle, 'file' keeps the file's own axial coordinate. Its
      // cross-section is always centred on the axis. A build-time choice:
      // neither the interface nor a custom file sets it.
      placement: 'file'
    },
    // ────────────────────────────────────────────────────────────────────
    // G-CODE GENERATION
    // ────────────────────────────────────────────────────────────────────
    gcode: {
      optimization: {
        // Or-opt relocation refinement (refinePlanOrder /
        // refineRegionOrder). routeCost is O(blocks), so a pass is
        // O(blocks^3) - the budget is what bounds it, and the block
        // count is only a sanity ceiling. Over budget the greedy NN
        // order stands for whatever was not reached; it is correct,
        // just not polished, and the optimizer says so in its log.
        orOptMaxBlocks: 20000,
        orOptBudgetMs: 250
      }
    },
    // ────────────────────────────────────────────────────────────────────
    // LASER PIPELINE
    // ────────────────────────────────────────────────────────────────────
    // Root only: laser.* machine settings come from machineParameters, and
    // per-type laser defaults from each operation's profile entry.
    laser: {},
    // ────────────────────────────────────────────────────────────────────
    // GEOMETRY PROCESSING
    // ────────────────────────────────────────────────────────────────────
    geometry: {
      decimals: {
        coordinates: 3
      }
    },
    // ────────────────────────────────────────────────────────────────────
    // TOOLPATH GENERATION
    // ────────────────────────────────────────────────────────────────────
    toolpath: {
      generation: {
        entry: {
          helix: {
            radiusFactor: 0.4,
            pitch: 0.5,
            segmentsPerRevolution: 16
          },
          ramp: {
            defaultAngle: 10,
            shallowDepthFactor: 0.1
          }
        },
        // Only the commented-out helix constants lack readers. Kept so they are not re-invented as literals later.
        drilling: {
          peckRapidClearance: 0.1,
          // helixPitchFactor: 0.5,
          // helixMaxDepthFactor: 3.0,
          // helixSegmentsPerRev: 16,
          // slotHelixSegments: 12,
          // slotHelixMaxPitchFactor: 0.5,
          minHelixDiameter: 0.1,
          millMargin: 0.05, // Hole minus cutter below which milling a ring is not worth it and the feature is pecked at centre instead.
          matchTolerance: 0.02 // |bit - hole| within which auto-match calls a library drill an exact fit for that hole.
        },
        rapidCost: {
          // Flat surcharge on every rapid link. Constant across
          // candidates, so it never changes the nearest-neighbour
          // choice - what it does is make any staydown or 3D
          // continuation link out-bid a rapid of any length.
          baseCost: 10000
        },
        simplification: {
          curveToleranceFallback: 0.001,
          straightToleranceFallback: 0.005,
          straightAngleThreshold: 1.0,
          sharpAngleThreshold: 10.0,
          sharpCornerTolerance: 0.00001,
          // ── 3D chains (V-Carve skeletons, relief rasters) ──
          // tolerance3D - max 3D deviation the RDP pass may introduce.
          tolerance3D: 0.01,
          // minSegmentLength3D + collinearAngle3D - drive a cheap O(n)
          //  pre-pass that removes Voronoi micro-segments BEFORE RDP.
          //  A point is collapsed only when its incoming segment is
          //  shorter than minSegmentLength3D OR the turn is under
          //  collinearAngle3D, AND the resulting deviation stays under
          //  tolerance3D * preTolFactor. Total error is therefore
          //  bounded by tolerance3D * (1 + preTolFactor).
          minSegmentLength3D: 0.02,
          collinearAngle3D: 1.0,
          preTolFactor: 0.25
        },
        // Single source of truth for the 3D toolpath layer.
        threeD: {
          // Descents steeper than this angle from horizontal use
          // plungeRate instead of feedRate. 45deg => |dz| > dxy.
          descentFeedAngleDeg: 60,
          // Retract only to feedHeight between chains of the same
          // operation (nothing protrudes above stock top).
          allowHop: true,
          // Entry-depth penalty for 3D chains: mm of rapid travel
          // charged per mm of depth at the approach end. A chain
          // entered at its deep end either plunges into stock or
          // climbs out of a junction, so it should be picked only
          // when the travel saved is worth more than that. It biases,
          // it does not forbid - by the time a deep-entry chain is
          // the cheapest option left, its neighbours have usually
          // already opened that junction. 0 = pure distance.
          entryDepthCost: 10
        }
      },
      tabs: {
        // Shortest straight segment that may hold a tab (mm); it must also be
        // at least one tab wide (tab width + tool diameter).
        minTabLength: 5,
        // How far a tab may slide off its even spot to sit on a straight, as a
        // fraction of the spacing between tabs.
        snapReach: 1 / 3
      }
    },
    // ────────────────────────────────────────────────────────────────────
    // EXPORT
    // ────────────────────────────────────────────────────────────────────
    export: {
      svg: {padding: 5}
    },
    // ────────────────────────────────────────────────────────────────────
    // RENDERING PREFERENCES
    // ────────────────────────────────────────────────────────────────────
    rendering: {
      defaultOptions: {
        showWireframe: false,
        showPads: true,
        blackAndWhite: false,
        showGrid: true,
        showOrigin: true,
        showBounds: false,
        showRulers: true,
        fuseGeometry: false,
        showRegions: true,
        showTraces: true,
        showDrills: true,
        showCutouts: true,
        showStats: false,
        debugPoints: false,
        debugArcs: false,
        showOffsets: true,
        showPreviews: true,
        showPreprocessed: false,
        enableArcReconstruction: false
      },
      // 3D preview (renderer3d/*). Those modules are ESM and
      // dynamically imported, so they read window.CAMConfig at module
      // load with this value.
      preview3D: {
        // WebGPURenderer construction.
        antialias: true,
        forceWebGL: false, // Force Three's WebGL2 rendering pipeline instead of WebGPU
        // Corner of the 3D view the orientation cue sits in; both false is bottom-left.
        orientationCueRight: true,
        orientationCueTop: true,
        // Scene lighting and the flat scene's ground grid
        keyIntensity: 1.4,
        fillIntensity: 1.1,
        gridSize: 400, // mm
        gridDivisions: 40
      },
      canvas: {
        defaultZoom: 10,
        wheelZoomSpeed: 0.002,
        rulerSize: 20,
        rulerTickLength: 5,
        originMarkerSize: 10,
        originCircleSize: 3,
        wireframe: {
          baseThickness: 0.08,
          minThickness: 0.02,
          maxThickness: 0.2
        }
      },
      grid: {
        enabled: true,
        minPixelSpacing: 40,
        steps: [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000],
      }
    },
    // ────────────────────────────────────────────────────────────────────
    // UI PREFERENCES
    // ────────────────────────────────────────────────────────────────────
    ui: {
      theme: 'dark',
      // combo → action name. Handlers are registered in code; which key
      // runs them is data. This is the VOCABULARY, not a per-app list:
      // an entry whose action no app registers is skipped by applyTable,
      // so a verb one app lacks costs nothing and arrives free the day
      // it gains it. Only bindings unique to one app belong in a profile.
      shortcuts: [
        // View
        { combo: "F2", action: "toggle3D" },
        { combo: "f", action: "zoomFit" },
        { combo: "Home", action: "zoomFit" },
        { combo: "=", action: "zoomFit" },
        { combo: "+", action: "zoomIn", shiftOptional: true },
        { combo: "-", action: "zoomOut" },
        { combo: "g", action: "toggleGrid" },
        { combo: "w", action: "toggleWireframe" },
        // Global
        { combo: "Escape", action: "escape" },
        { combo: "F1", action: "showHelp" },
        { combo: "ctrl+alt+d", action: "toggleVerboseDebug", mod: true, alt:true, allowInModal:true },
        { combo: "F6", action: "cycleFocusZone", shiftOptional: true },
        // Editing
        { combo: "ctrl+z", action: "undo", mod: true },
        { combo: "ctrl+shift+z", action: "redo", mod: true },
        { combo: "ctrl+y", action: "redo", mod: true },
        { combo: "ctrl+g", action: "group", mod: true },
        { combo: "ctrl+shift+g", action: "ungroup", mod: true },
        { combo: "ctrl+a", action: "selectAll", mod: true },
        // Destructive: the tree owns Delete for the focused node, so
        // the global selection delete must stay out of it.
        { combo: "Delete", action: "deleteSelection", allowInTree: false },
        { combo: "Backspace", action: "deleteSelection", allowInTree: false },
        // Files & origin
        { combo: "i", action: "addFiles", allowInTree: false },
        { combo: "b", action: "bottomLeftOrigin" },
        { combo: "o", action: "offsetOrigin" },
        { combo: "c", action: "centerOrigin" },
        // Pan. shiftOptional because the handler reads e.shiftKey.
        { combo: "ArrowLeft", action: "pan", args: [1, 0], allowInTree: false, shiftOptional: true },
        { combo: "ArrowRight", action: "pan", args: [-1, 0], allowInTree: false, shiftOptional: true },
        { combo: "ArrowUp", action: "pan", args: [0, 1], allowInTree: false, shiftOptional: true },
        { combo: "ArrowDown", action: "pan", args: [0, -1], allowInTree: false, shiftOptional: true }
      ],
      timing: {
        statusMessageDuration: 5000,
        propertyDebounce: 500,
        settleDelay: 2000, // ms after the load event before whenSettled tasks run
        // Synchronous work a long task runs between yields, in ms: the
        // overlay paints and Cancel is heard at least this often.
        taskSlice: 250
      },
      tooltips: {
        delayShow: 300,
        delayHide: 150
      },
      logHistoryMax: 500
    },
    // ────────────────────────────────────────────────────────────────────
    // DEBUG & DEVELOPMENT
    // ────────────────────────────────────────────────────────────────────
    debug: {
      enabled: false
    }
  }
};


// ────────────────────────────────────────────────────────────────────────────
// RUNTIME FREEZE
// Deep-freeze the constants subtree. Accidental mutation throws in strict mode
// and silently fails in sloppy mode. Defaults stay mutable: the debug toggle
// writes D.debug.enabled at runtime, and CamCore.loadSettings works on a clone.
// ────────────────────────────────────────────────────────────────────────────
(function deepFreeze(obj) {
  Object.freeze(obj);
  for (var i = 0, keys = Object.getOwnPropertyNames(obj); i < keys.length; i++) {
    var value = obj[keys[i]];
    if (value && typeof value === 'object' && !Object.isFrozen(value)) deepFreeze(value);
  }
})(globalThis.CAMConfig.constants);