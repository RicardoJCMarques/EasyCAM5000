/*!
 * @file        export/gcode-generator.js
 * @description Complete G-code generation from toolpath plans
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
  const EPSILON = C.precision.epsilon;
  // Fewest lines per full turn when a post linearizes arcs, so a small hole stays round
  const MIN_ARC_LINES_PER_TURN = 16;

  class GCodeGenerator {
    constructor(config, core, lang) {
      this.config = config;
      this.core = core;
      this.lang = lang;
      // Built posts and the setups they came from, by setup id, in
      // registration order: constants.setups first, then custom setups.
      this.processors = new Map();
      this.setups = new Map();
      this.currentProcessor = null;
      this.lastWarnings = [];
      this.lastJobNotes = [];
      this.limitWarnings = new Map(); // the program in progress's limit warnings, one per key with its count
      this.lastToolChangeCount = 0; // swaps the last program made, for the export preview
      this.untransformedPosition = { x: 0, y: 0, z: 0 };
    }

    /**
     * Builds a setup with the logic it names and registers it under its
     * id; the same id again replaces it.
     * @param {Object} setup - a shipped setup file, or a custom one
     * @returns {BasePostProcessor|RolandPostProcessor}
     */
    register(setup) {
      const Logic = ROOT.PostLogic.get(setup.logic);
      if (!Logic) throw new Error(`[GCodeGenerator] Setup '${setup.id}' names logic '${setup.logic}', which this page does not load`);
      const post = new Logic(setup);
      this.setups.set(setup.id, setup);
      this.processors.set(setup.id, post);
      return post;
    }

    /** Takes a custom setup out of use (CustomFiles.remove). */
    unregister(id) {
      this.setups.delete(id);
      this.processors.delete(id);
    }

    /**
     * Lookup by setup id. An unknown id is already a supported answer -
     * every caller either guards or wants the null from getProcessorInfo.
     */
    getProcessor(id) {
      return this.processors.get(id);
    }

    /** Returns the full descriptor for a registered processor. */
    getProcessorInfo(id) {
      return this.processors.get(id)?.descriptor ?? null;
    }

    /** Returns descriptors for all registered processors. */
    getAllProcessorDescriptors() {
      return [...this.processors.values()].map((p) => p.descriptor);
    }

    /**
     * Capability gates for profile <option>s. Indexed 3+1 needs the real
     * word for the machine's rotary axis (A about X, B about Y). A pinned
     * route other than 'a-word' - set by the operator or locked by the
     * setup - says the rotary is wired as axis replacement, and the two
     * cannot coexist on one machine. An unpinned route is only the setup's
     * default, which buildPipelineContext promotes to 'a-word' for an
     * indexed operation, so gating on it would disable indexed on every
     * setup that defaults to wrapped-linear.
     * @param {Object} settings - CamCore.settings
     * @param {boolean} routePinned
     */
    getOptionGates(settings, routePinned) {
      const desc = this.getProcessorInfo(settings.gcode.postProcessor);
      const rotary = desc.capabilities.rotary;
      const word = settings.gcode.rotaryAxis === 'y' ? 'B' : 'A';
      const hasWord = rotary.routes.includes('a-word') && rotary.axisWords.includes(word);
      const pinnedElsewhere = routePinned && settings.gcode.rotaryRoute !== 'a-word';
      return {
        'rotary.indexed': {
          ok: hasWord && !pinnedElsewhere,
          reason: hasWord
            ? { key: 'messages.export.routeIsReplacement' }
            : { key: 'messages.export.noRotaryWord', values: { post: desc.label, word, axis: word === 'B' ? 'Y' : 'X' } }
        },
        // Patterns that keep turning the axis need unlimited travel. A post
        // with no 4th axis gates nothing, so a pattern survives until a
        // rotary post is chosen.
        'rotary.continuous': {
          ok: rotary.routes.length === 0 || rotary.continuous === true,
          reason: { key: 'messages.export.rotaryNotContinuous', values: { post: desc.label } }
        }
      };
    }

    /**
     * Turns of the rotary axis a program spans, from its lowest rotary
     * position to its highest. a-word plans carry degrees in cmd.a;
     * a-linear carries mm of arc in cmd.a and wrapped-linear in cmd.y,
     * both at the blank radius (metadata.refRadius); indexed faces add
     * metadata.indexedA.
     * @param {Array<ToolpathPlan>} plans - machine-ready plans
     * @returns {number} 0 for a program without rotary motion
     */
    rotaryTurns(plans) {
      let lo = Infinity;
      let hi = -Infinity;
      let perTurn = 360;
      const take = v => {
        if (v === null || v === undefined) return;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      };
      for (const plan of plans) {
        const m = plan.metadata || {};
        const wrapped = m.refRadius > 0 && !m.rotaryAxisWord;
        if (m.refRadius > 0 && (wrapped || m.rotaryUnits === 'mm')) perTurn = 2 * Math.PI * m.refRadius;
        take(m.indexedA);
        for (const cmd of plan.commands) take(wrapped ? cmd.y : cmd.a);
      }
      return hi > lo ? (hi - lo) / perTurn : 0;
    }

    /**
     * The job as comments. Comments on: the header in words (title, date, post, the operations
     * with their tools, the rotary setup) and the line that opens each operation's moves.
     * Verbose adds the job notes, the values a person checks and a viewer reads back: job,
     * tools, stock or rotary frame in a block of their own after the header, and each
     * operation's note and hole notes under its opening line.
     * @param {Object} job - CamCore.describeJob
     * @param {Array<ToolpathPlan>} toolpathPlans
     * @param {Object} options - generator options
     * @param {number} zDatum - the absolute-Z lift
     * @returns {{header: string[], byPlan: Map<number, string[]>, written: Array<{kind: string,
     *  values: Object}>}} the comment lines, and each note's values as written
     */
    jobNotes(job, toolpathPlans, options, zDatum) {
      const post = this.currentProcessor;
      const verbose = options.verboseComments === true;
      const written = [];
      const note = (kind, values) => {
        if (!verbose) return [];
        const { lines, values: as } = post.formatNote(kind, values, options);
        if (lines.length > 0) written.push({ kind, values: as });
        return lines;
      };
      const words = (key, values) => {
        const comment = post.formatComment(options.text(key, values), options);
        return comment ? [comment] : [];
      };
      // The same line lists an operation in the header and opens its moves
      const entry = op =>
        words(op.tools.length > 0 ? 'comments.operationEntryTool' : 'comments.operationEntry', {
          n: op.n,
          type: { key: `ops.${op.type}.short` },
          file: op.file ?? '-',
          tools: {
            list: op.tools.map(values => ({ key: 'output.gcode.comments.tool', values })),
            type: 'unit'
          }
        });
      // ISO 8601 local time: files never follow the browser locale
      const now = new Date();
      const date = new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
      const rotary = this.rotaryReference(toolpathPlans, options, zDatum);
      const notes = [
        ...note('job', {
          v: C.formats.gcode.jobNotes.version,
          app: job.app,
          post: job.post,
          dwell: post.config.dwellUnit === 'ms' ? 'ms' : 's',
          units: job.units,
          date
        }),
        ...job.tools.flatMap(tool =>
          note('tool', { ...tool.geometry, n: tool.n, type: tool.type })
        ),
        ...(job.rotary
          ? note('rotary', { ...job.rotary, z: job.rotary.z + zDatum })
          : job.stock
            ? note('stock', job.stock)
            : [])
      ];
      const header = [
        ...words('comments.header'),
        ...words('comments.date', { date: date.replace('T', ' ') }),
        // A custom post says so: what it writes is not what a shipped post writes
        ...words(
          post.descriptor.maturity === 'custom' ? 'comments.processorCustom' : 'comments.processor',
          { processor: post.descriptor.label }
        ),
        ...words('comments.separator'),
        ...words('comments.operationCount', { count: job.operations.length }),
        ...job.operations.flatMap(entry),
        ...words('comments.separator'),
        ...(rotary.length > 0 ? [...rotary, ...words('comments.separator')] : []),
        // Notes are in mm whatever the program's units: the heading says so
        ...(notes.length > 0
          ? [...words('comments.jobNotes'), ...notes, ...words('comments.separator')]
          : [])
      ];
      const byPlan = new Map();
      for (const op of job.operations) {
        const lines = [
          ...entry(op),
          ...note('op', { ...op, zmin: op.zmin != null ? op.zmin + zDatum : null }),
          ...(op.holes ?? []).flatMap(hole => note('hole', { ...hole, op: op.n }))
        ];
        if (lines.length > 0) byPlan.set(op.start, [...(byPlan.get(op.start) ?? []), ...lines]);
      }
      return { header, byPlan, written };
    }
    /**
     * The rotary setup in words, an instruction to the operator rather than a note: how the
     * program writes the axis, and where Z is measured from. A wrong Z touch-off on a rotary job
     * cuts the antipode of the part. Under absolute Z0 there is nothing to touch off: the line
     * says where the centerline sits instead.
     */
    rotaryReference(toolpathPlans, options, zDatum) {
      const plan = toolpathPlans.find(p => p.metadata?.rotaryAxisWord);
      if (!plan) return [];
      const text = options.text;
      const m = plan.metadata;
      const absoluteZero =
        zDatum > 0 ? text('comments.rotaryAbsoluteZero', { height: zDatum.toFixed(3) }) : null;
      let lines;
      if (toolpathPlans.some(p => p.metadata?.indexedA != null)) {
        // [INDEXED] the plan found may be the injected index link, so faces and apothem are read
        // across the batch
        const faces = [
          ...new Set(toolpathPlans.map(p => p.metadata?.indexedA).filter(a => a != null))
        ];
        const apothem =
          toolpathPlans.map(p => p.metadata?.indexedApothem).find(v => v != null) || 0;
        lines = [
          text('comments.rotaryIndexed', {
            word: m.rotaryAxisWord,
            faces: { list: faces.map(a => a.toFixed(1)), type: 'unit' }
          }),
          absoluteZero ?? text('comments.rotaryIndexedZero', { apothem: apothem.toFixed(3) })
        ];
      } else {
        lines = [
          text('comments.rotaryWrapped', {
            word: m.rotaryAxisWord,
            units: {
              key:
                m.rotaryUnits === 'mm'
                  ? 'output.gcode.comments.rotaryUnitsArc'
                  : 'output.gcode.comments.rotaryUnitsDegrees'
            }
          }),
          absoluteZero ??
            text('comments.rotaryWrappedZero', { radius: (m.refRadius || 0).toFixed(3) })
        ];
      }
      // TODO(zzero-workoffset) - emit the apothem as a work offset (G10 L2 or G92, per-post
      // capability) instead of having the operator dial it into Z0. Blocked on a guaranteed
      // cancel path and per-post bench tests: both are modal state, and an abort before the
      // cancel leaves a wrong origin. Absolute Z0 machines take the axis height instead (zDatum).
      return lines.map(line => this.currentProcessor.formatComment(line, options)).filter(Boolean);
    }

    generate(toolpathPlans, options) {
      // No plans, no program: the caller omits the file and says so.
      if (toolpathPlans.length === 0) return '';
      // Rotary developed-space plans: y is an unwound arc, not a machine
      // Y. Reaching here means MachineProcessor neither converted nor
      // dropped them - a routing bug, not a user error.
      if (toolpathPlans.some((p) => p.metadata?.developedSpace)) {
        throw new Error('Rotary plans reached the post unconverted - MachineProcessor did not resolve an export route.');
      }
      // Rotary output is metric-only for now. A words must never be
      // rescaled by G20, and under 'a-linear'/'wrapped-linear' the arc
      // travel rides a word whose unit is a machine-side calibration.
      // Refuse rather than emit a plausible-looking wrong program.
      if (options.units === 'inch' && toolpathPlans.some((p) => p.metadata?.rotaryAxisWord)) {
        throw Object.assign(
          new Error('Rotary (4th-axis) export requires metric units. Switch the G-code units to mm.'),
          {i18n: {key: 'messages.export.rotaryNeedsMetric'}}
        );
      }
      const processorName = options.postProcessor;
      this.currentProcessor = this.getProcessor(processorName);
      if (!this.currentProcessor) {
        throw Object.assign(
          new Error(`Post-processor '${processorName}' not found`),
          {i18n: {key: 'messages.export.postNotFound', values: {post: processorName}}}
        );
      }
      const caps = this.currentProcessor.descriptor.capabilities;
      this.currentProcessor.resetState();
      this.lastWarnings = [];
      this.lastJobNotes = [];
      this.limitWarnings = new Map();
      this.untransformedPosition = { x: 0, y: 0, z: 0 };
      // Shallow clone
      options = { ...options };
      // File text is English whatever the interface language. Controls read comments as
      // ASCII, and folding to it (BasePostProcessor.sanitizeComment) leaves a non-Latin
      // pack's comments with no words at all; one language also keeps a program reading the
      // same for whoever opens it later - another operator, a forum, a support request.
      // Names stay as written, folded.
      options.text = (key, values = null) => this.lang.english(`output.gcode.${key}`, values);
      // An indexer (rotary.continuous false) has limited travel: a program that
      // turns it more than once is refused rather than run into its stops.
      if (caps.rotary.routes.length > 0 && !caps.rotary.continuous) {
        const turns = this.rotaryTurns(toolpathPlans);
        if (turns > 1 + 1e-6) {
          throw Object.assign(
            new Error(`[GCodeGenerator] rotary travel ${turns.toFixed(2)} turns on a limited indexer`),
            {i18n: {key: 'messages.export.rotaryTravel', values: {post: this.currentProcessor.descriptor.label, turns: turns.toFixed(2)}}}
          );
        }
      }
      // Absolute Z0: the control's Z0 is fixed - the bed - rather than
      // touched off. Nothing may run below it, and a 4th-axis program,
      // whose Z is measured from the rotation centerline, is lifted by
      // the axis height as one datum for the whole program.
      // TODO(absolute-z) - Carry the Z frame per plan through the
      // pipeline. Until a plan says which frame its Z is in, a flat job
      // needs zeroReference 'bed' (the floor refuses the rest), and a
      // program mixing flat and 4th-axis work, or wrapped-linear's
      // blank-surface frame, is refused rather than guessed.
      let zDatum = 0;
      if (options.absoluteZ) {
        const refuse = (key) => {
          throw Object.assign(
            new Error(`[GCodeGenerator] ${key}`),
            {i18n: {key: `messages.export.${key}`}}
          );
        };
        const cutting = toolpathPlans.filter((p) => p.metadata?.synthetic !== true);
        const rotary = cutting.filter((p) => p.metadata?.rotaryAxisWord);
        if (cutting.some((p) => p.metadata?.refRadius > 0 && !p.metadata.rotaryAxisWord)) refuse('absoluteZWrapped');
        if (rotary.length > 0) {
          if (rotary.length < cutting.length) refuse('absoluteZFrames');
          if (!(options.rotaryAxisHeight > 0)) refuse('absoluteZHeight');
          zDatum = options.rotaryAxisHeight;
        }
      }
      this.currentProcessor.zDatum = zDatum;
      this.currentProcessor.zFloor = options.absoluteZ ? 0 : null;
      // The first height the program rapids to, in its own frame - above
      // the rotation centerline on a 4th-axis program, where safe Z alone
      // sits inside the blank. A swap before any motion (Fanuc's first
      // G43 H Z) comes down to it.
      const firstZ = toolpathPlans.find((p) => p.operationId === 'init')?.commands.find((cmd) => cmd.z != null)?.z;
      options.startZ = Math.max(options.safeZ, firstZ ?? options.safeZ);
      const output = [];
      // Job notes (CamCore.describeJob): the header's, then each operation's ahead of its moves
      const notes = options.job && this.currentProcessor.commentsOn(options) ? this.jobNotes(options.job, toolpathPlans, options, zDatum) : null;
      this.lastJobNotes = notes?.written ?? [];
      options.headerBlock = notes?.header ?? [];
      // First operational plan for the header's feed setup. Synthetic
      // plans (init/connection/entry/plunge/retract/final/index) carry no
      // cutting parameters; MachineProcessor stamps metadata.synthetic on each.
      options.firstPlan = toolpathPlans.find((p) => p.metadata?.synthetic !== true) || toolpathPlans[0];
      // Tool state. Resolved BEFORE the header, so the {toolNumber}
      // placeholder in the start block gets a real value.
      const enableToolChanges = options.toolChanges === true && caps.supportsToolChange;
      const firstTool = toolpathPlans.find((p) => p.metadata?.tool?.number > 0)?.metadata.tool || null;
      if (options.toolNumber == null && firstTool) options.toolNumber = firstTool.number;
      let toolChangeCount = 0;
      // Router operations carry a T word; laser and knife/vector do not.
      // A post that declares emitsInitialTool with nothing resolved means
      // no router operation reached here - the program has no T word and a
      // control that needs one will refuse to move. Rendered by the export
      // modal's warning panel.
      if (caps.emitsInitialTool && !firstTool) this.lastWarnings.push({ key: 'messages.export.noToolNumber' });
      // Generate header
      output.push(this.currentProcessor.generateHeader(options));
      // Each operation's note opens its moves, ahead of the tool it loads
      output.push(...(notes?.byPlan.get(0) ?? []));
      // Initial tool selection, before any motion. Grbl-family controls
      // refuse to move without one; changer-equipped controls must be
      // told to LOAD the first tool rather than assume it.
      const initialTool = this.currentProcessor.generateInitialTool(firstTool, options);
      if (initialTool) output.push(initialTool);
      // Find init plan and process it first (safety height before spindle)
      const initPlanIndex = toolpathPlans.findIndex(p => p.operationId === 'init');
      if (initPlanIndex !== -1) {
        const initPlan = toolpathPlans[initPlanIndex];
        for (const cmd of initPlan.commands) {
          const gcode = this.currentProcessor.processCommand(cmd);
          if (gcode) output.push(gcode);
          // Update untransformed position tracking
          if (cmd.x !== null && cmd.x !== undefined) this.untransformedPosition.x = cmd.x;
          if (cmd.y !== null && cmd.y !== undefined) this.untransformedPosition.y = cmd.y;
          if (cmd.z !== null && cmd.z !== undefined) this.untransformedPosition.z = cmd.z;
        }
      }
      // Handle initial spindle command (after safety height)
      const firstPlanWithSpindle = toolpathPlans.find(p => p.metadata?.spindleSpeed > 0);
      if (firstPlanWithSpindle) {
        const spindle = firstPlanWithSpindle.metadata.spindleSpeed;
        const dwell = firstPlanWithSpindle.metadata.spindleDwell || 0;
        const spindleGcode = this.currentProcessor.setSpindle(spindle, dwell, options);
        if (spindleGcode) output.push(spindleGcode);
      }
      // Coolant follows the spindle, here as after every tool change; the
      // operator's start block may switch it already.
      if (caps.supportsCoolant) {
        const coolant = this.currentProcessor.coolantOn(options, options.startCode);
        if (coolant) output.push(coolant);
      }
      // Machine limits every command is validated against.
      const validationOptions = { maxFeed: options.maxFeed, maxSafeDepth: options.maxSafeDepth };
      let inCannedCycle = false;
      // Process remaining plans
      for (let i = 0; i < toolpathPlans.length; i++) {
        // Only skip the specific init plan index processed manually.
        // Do not skip plans by ID, as subsequent operations also have 'init' plans.
        if (i === initPlanIndex) continue;
        const plan = toolpathPlans[i];
        const metadata = plan.metadata || {};
        // Tool transition. Mirrors the spindle logic directly below.
        // MachineProcessor's backward fill puts the incoming tool on
        // the connection rapid and the entry plunge, so this fires on
        // the approach - not on the cutting plan, which would swap
        // with the machine already at depth holding the old cutter.
        const planTool = metadata.tool;
        const changesTool = enableToolChanges && planTool && planTool.number > 0 && planTool.number !== this.currentProcessor.currentToolNumber;
        // A cycle left modal by the previous plan ends before this plan writes anything: the tool
        // change below moves Z, and a plan that does not open with a cycle has no use for one
        const opensWithCycle = plan.commands[0]?.type === 'CANNED_SIMPLE' || plan.commands[0]?.type === 'CANNED_PECK';
        if (inCannedCycle && (changesTool || !opensWithCycle)) {
          const cancelCode = this.currentProcessor.cancelCannedCycle(options);
          if (cancelCode) output.push(cancelCode);
          inCannedCycle = false;
        }
        const opNotes = notes?.byPlan.get(i);
        if (opNotes) output.push(...opNotes);
        if (changesTool) {
          // The change block contains motion (retract, and G43 H..
          // Z.. on table posts). Under a G93 left modal by a
          // preceding rotary plan those blocks carry no F and fault.
          const fm = this.currentProcessor.setFeedRateMode('G94', options);
          if (fm) output.push(fm);
          const tcGcode = this.currentProcessor.generateToolChange(planTool, options);
          if (tcGcode) {
            output.push(tcGcode);
            toolChangeCount++;
          }
        }
        // 4th-axis per-plan modal state. Both must be set BEFORE any
        // command of this plan is formatted:
        //  rotaryAxisWord - which word carries cmd.a ('A'|'B'), or
        //   null so a 3-axis plan can't leak one.
        //  feed mode - inverse time (G93) only over plans that carry
        //   converted durations; links and retracts stay G94.
        this.currentProcessor.rotaryAxisWord = metadata.rotaryAxisWord || null;
        if (!metadata.synthetic) {
          if (metadata.rotaryAxisWord) {
            this.currentProcessor.wrappedRotaryActive = false;
            this.currentProcessor.rotaryPerTurn = metadata.rotaryUnits === 'mm' && metadata.refRadius > 0
              ? 2 * Math.PI * metadata.refRadius
              : 360;
          } else if (metadata.refRadius > 0) {
            this.currentProcessor.wrappedRotaryActive = true;
            this.currentProcessor.rotaryPerTurn = 2 * Math.PI * metadata.refRadius;
          } else {
            this.currentProcessor.wrappedRotaryActive = false;
          }
        }
        const fm = this.currentProcessor.setFeedRateMode(metadata.rotaryInverseTime ? 'G93' : 'G94', options);
        if (fm) output.push(fm);
        // Handle spindle speed changes mid-job
        const spindle = metadata.spindleSpeed;
        if (spindle !== undefined && spindle !== this.currentProcessor.currentSpindle) {
          const dwell = metadata.spindleDwell || 0;
          const spindleGcode = this.currentProcessor.setSpindle(spindle, dwell, options);
          if (spindleGcode) output.push(spindleGcode);
        }
        // Process commands
        for (const cmd of plan.commands) {
          const startPosForTransform = { ...this.untransformedPosition };
          // Check modal transitions for Canned Cycles
          const isCannedCmd = (cmd.type === 'CANNED_SIMPLE' || cmd.type === 'CANNED_PECK');
          if (inCannedCycle && !isCannedCmd) {
            // Transitioning out of canned cycle, issue G80
            const cancelCode = this.currentProcessor.cancelCannedCycle(options);
            if (cancelCode) output.push(cancelCode);
            inCannedCycle = false;
          } else if (isCannedCmd) {
            inCannedCycle = true;
          }
          let commandsToProcess = [cmd];
          // Linearize arcs if processor doesn't support them
          if ((cmd.type === 'ARC_CW' || cmd.type === 'ARC_CCW') && !this.currentProcessor.config.supportsArcCommands) {
            commandsToProcess = this.linearizeArc(cmd, startPosForTransform, C.precision.coordinate, options.arcResolution);
          }
          // Process each command/segment
          for (const commandToProcess of commandsToProcess) {
            const validation = this.currentProcessor.validateCommand(commandToProcess, validationOptions);
            if (validation.errors && validation.errors.length > 0) {
              // Hard abort. This bubbles up to your UI try/catch block.
              throw Object.assign(
                new Error(`Validation failed: ${validation.errors.map(e => e.key).join(' | ')}`),
                {i18n: {key: 'messages.export.validationFailed', values: {errors: validation.errors}}}
              );
            }
            if (validation.warnings && validation.warnings.length > 0) {
              // Per command: each kind is kept once with its count, or a
              // relief pass past the depth limit repeats it on every move.
              for (const w of validation.warnings) {
                const seen = this.limitWarnings.get(w.key);
                if (seen) seen.count++;
                else this.limitWarnings.set(w.key, { warning: w, count: 1 });
              }
            }
            const gcode = this.currentProcessor.processCommand(commandToProcess);
            if (gcode) output.push(gcode);
            // Update untransformed position to end of segment
            if (commandToProcess.x !== null && commandToProcess.x !== undefined) this.untransformedPosition.x = commandToProcess.x;
            if (commandToProcess.y !== null && commandToProcess.y !== undefined) this.untransformedPosition.y = commandToProcess.y;
            if (commandToProcess.z !== null && commandToProcess.z !== undefined) this.untransformedPosition.z = commandToProcess.z;
          }
        }
      }
      // Cancel canned cycle if it was the last operation before footer
      if (inCannedCycle) {
        const cancelCode = this.currentProcessor.cancelCannedCycle(options);
        if (cancelCode) output.push(cancelCode);
      }
      // Never leave G93 modal into the footer/end code - its G0 X0Y0
      // would be fine, but any later G1 without an F would fault.
      const fm = this.currentProcessor.setFeedRateMode('G94', options);
      if (fm) output.push(fm);
      output.push(this.currentProcessor.generateFooter(options));
      const program = output.join('\n');
      // One warning per kind, worded with the first offending move and
      // the count. Rendered by the export modal's warning panel.
      for (const { warning, count } of this.limitWarnings.values()) {
        this.lastWarnings.push({ key: warning.key, values: { ...warning.values, count } });
      }
      const capped = this.currentProcessor.spindleCapped;
      if (capped) {
        this.lastWarnings.push({
          key: 'messages.export.spindleCapped',
          values: { rpm: capped, max: this.currentProcessor.config.maxSpindleSpeed, post: this.currentProcessor.descriptor.label }
        });
      }
      // Final numeric audit. formatNumberSafe stops a non-finite word at
      // the source, but two routes bypass it: a post that formats its own
      // coordinates (Roland), and every {safeZ}/{travelZ}/{toolNumber}
      // token substituted into user start/end code. Both reach the file as
      // text. A dropped word is equally unsafe - the control holds its
      // last value and the move goes somewhere the operator did not ask
      // for - so a non-zero fault count refuses too.
      const faults = this.auditProgram(program);
      if (faults.length > 0) {
        throw Object.assign(
          new Error(`Export refused - non-numeric value in the program (${faults.length} line(s))`),
          {i18n: {key: 'messages.export.nonNumeric', values: {faults}}}
        );
      }
      if (this.currentProcessor.numericFaults > 0) {
        throw Object.assign(
          new Error(`Export refused - ${this.currentProcessor.numericFaults} non-finite word(s) dropped`),
          {i18n: {key: 'messages.export.droppedWords', values: {count: this.currentProcessor.numericFaults}}}
        );
      }
      // Read by runCNCPipeline for the export preview: the operator
      // decides whether the count justifies grouping by tool. The
      // software does not reorder their list to reduce it on its own.
      this.lastToolChangeCount = toolChangeCount;
      return this.currentProcessor.applyLineNumbers(program, options);
    }

    /**
     * Refuses a program containing a NaN, Infinity, undefined or null word,
     * glued to its letter (XNaN, RML's !VZNaN;) or not. Case-sensitive, as
     * JavaScript prints them, so a word such as "Ronan" in an M117 message
     * passes. Comment stripping is per line, so `(null)` in an operator note
     * is not a fault - which is why this cannot be one regex over the whole
     * string. The whole-string test is a gate, not the test: a clean 30MB
     * program never allocates the line array.
     */
    auditProgram(program) {
      const BAD = /(?:NaN|Infinity|undefined|null)\b/;
      if (!BAD.test(program)) return [];
      const faults = [];
      const lines = program.split('\n');
      for (let i = 0; i < lines.length && faults.length < 5; i++) {
        const code = lines[i].replace(/\([^)]*\)/g, '').split(';')[0];
        if (BAD.test(code)) faults.push({ key: 'messages.export.faultLine', values: { line: i + 1, text: lines[i].trim() } });
      }
      return faults;
    }

    /**
     * An arc as LINEAR moves for a post without G2/G3: `density` lines per mm of arc and at least
     * MIN_ARC_LINES_PER_TURN per full turn, with Z interpolated along it.
     * @param {MotionCommand} cmd - ARC_CW / ARC_CCW
     * @param {{x, y, z}} startPos
     * @param {number} tolerance - mm, the precision the end points are read at
     * @param {number} density - lines per mm of arc (Machine Settings > Arc Resolution)
     * @returns {Array<MotionCommand>}
     */
    linearizeArc(cmd, startPos, tolerance, density) {
      const linearizedCmds = [];
      const start = {x: startPos.x, y: startPos.y, z: startPos.z};
      const hasZ = cmd.z !== null && cmd.z !== undefined;
      const end = {
        x: cmd.x !== null && cmd.x !== undefined ? cmd.x : start.x,
        y: cmd.y !== null && cmd.y !== undefined ? cmd.y : start.y,
        z: hasZ ? cmd.z : start.z
      };
      const center = {x: start.x + (cmd.i || 0), y: start.y + (cmd.j || 0)};
      const radius = Math.hypot(cmd.i || 0, cmd.j || 0);
      if (radius < EPSILON) return [new MotionCommand('LINEAR', { x: end.x, y: end.y, z: hasZ ? end.z : null }, { feed: cmd.f })];
      const startAngle = Math.atan2(start.y - center.y, start.x - center.x);
      // Read from its end points at the plans' precision, as a control reads the block
      const sweep = GeometryTessellation.sweepFromPoints(center.x, center.y, start.x, start.y, end.x, end.y, cmd.type === 'ARC_CW', tolerance);
      // Machine Settings commits numbers unvalidated
      const perMm = density > 0 ? density : ROOT.CAMConfig.machineParameters['gcode.arcResolution'].default;
      const turns = Math.abs(sweep) / (2 * Math.PI);
      const segments = Math.max(1, Math.ceil(MIN_ARC_LINES_PER_TURN * turns), Math.ceil(radius * Math.abs(sweep) * perMm));
      const angleStep = sweep / segments;
      const zStep = hasZ ? (end.z - start.z) / segments : 0;
      for (let i = 1; i <= segments; i++) {
        const angle = startAngle + i * angleStep;
        const nextX = i === segments ? end.x : center.x + radius * Math.cos(angle);
        const nextY = i === segments ? end.y : center.y + radius * Math.sin(angle);
        const nextZ = hasZ ? (i === segments ? end.z : start.z + i * zStep) : null;
        linearizedCmds.push(new MotionCommand('LINEAR', { x: nextX, y: nextY, z: nextZ }, { feed: cmd.f }));
      }
      return linearizedCmds;
    }
  }

  ROOT.GCodeGenerator = GCodeGenerator;
})();