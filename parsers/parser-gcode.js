/*!
 * @file        parsers/parser-gcode.js
 * @description G-code (RS-274) reader - runs a program the way a control does and writes its motion into a ToolpathProgram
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
  const TAU = Math.PI * 2;
  const INCH = 25.4;
  const POW10 = [1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15];

  const LETTER = {};
  const BIT = {};
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    LETTER[letter] = letter.charCodeAt(0) - 65;
    BIT[letter] = 1 << LETTER[letter];
  }
  const AXIS_WORDS = BIT.X | BIT.Y | BIT.Z;
  const ROTARY_WORDS = BIT.A | BIT.B | BIT.C;

  // Tool notes as posts write them. Order matters: the first type that matches wins.
  const NOTE_TOOL_NUMBER = /\bT\s*(\d+)\b/i;
  const NOTE_DIAMETER = /(?:\bD\s*=|\bDIA(?:METER)?\b\.?\s*[=:]?|Ø|⌀)\s*(\d*\.?\d+)\s*(MM|IN(?:CH)?\b|")?/i;
  const NOTE_REACH = 6; // lines between a diameter comment and the tool word it describes
  const NOTE_TYPES = [
    [/\btaper\w*\s*ball\b/i, 'taperedBall'],
    [/\bbull\b/i, 'bull'],
    [/\bball\b/i, 'ball'],
    [/\b(?:v-?bit|chamfer|engrav\w*)\b/i, 'vbit'],
    [/\bdrill\b/i, 'drill'],
    [/\bcorn\b/i, 'corn'],
    [/\b(?:flat|end\s*mill)\b/i, 'flat']
  ];
  // One key=value pair of a job note, the value in double quotes when it holds spaces
  const NOTE_PAIR = /\s+([a-z][a-z0-9]*)=(?:"([^"]*)"|([^\s"=]+))/gi;
  const NOTE_LISTS = { tool: 'tools', op: 'operations', hole: 'holes' };
  const SNIFF_BLOCK = /^[ \t]*(?:N\d+[ \t]*)?[GM]\d/gim;

  const gName = g => (g % 10 === 0 ? String(g / 10) : (g / 10).toFixed(1));

  class GCodeParser extends ParserCore {
    /**
     * Runs a G-code program and returns its motion move by move, in
     * millimetres and in one fixed frame: unit switches, incremental moves and
     * G92 / G52 shifts are resolved, canned cycles are expanded. Nothing is
     * read beyond what the control would do; GCodeInterpreter reads intent
     * from the result.
     * @param {string|ArrayBuffer|Uint8Array} content
     * @returns {{success: boolean, format: 'gcode', type: 'motion', units: 'mm', program: ?Object,
     *   errors: Array, warnings: Array}} program is a ToolpathProgram
     */
    parse(content) {
      this.reset();
      try {
        let text;
        if (typeof content === 'string') text = content;
        else if (content instanceof ArrayBuffer || ArrayBuffer.isView(content)) text = new TextDecoder().decode(content);
        else throw new Error('Unsupported G-code content type');
        this.run(text);
        if (this.builder.count === 0) {
          throw Object.assign(new Error('No motion found in G-code'), { i18n: { key: 'messages.parser.gcode.noMotion' } });
        }
        const program = this.buildProgram();
        // Each counted warning once, with how often it came up and its first line
        for (const [name, { count, line }] of this.counts) {
          this.warnings.push({ key: `messages.parser.gcode.${name}`, values: { count, line } });
        }
        if (this.unknownG.size) {
          const codes = [...this.unknownG].join(' ');
          this.warnings.push({ key: 'messages.parser.gcode.unknownG', values: { codes } });
        }
        if (this.unknownM.size) {
          const codes = [...this.unknownM].join(' ');
          this.warnings.push({ key: 'messages.parser.gcode.unknownM', values: { codes } });
        }
        this.debug(`G-code parsed: ${program.count} moves from ${program.lineCount} lines, ${program.tools.length} tool(s), ${program.sections.length} section(s)`);
        return { success: true, format: 'gcode', type: 'motion', units: 'mm', program, errors: [], warnings: this.warnings };
      } catch (error) {
        this.errors.push(error.i18n ?? error.message);
        return { success: false, format: 'gcode', type: 'motion', units: 'mm', program: null, errors: this.errors, warnings: this.warnings };
      } finally {
        this.builder = null;
        this.lineStart = null;
        this.comments = null;
      }
    }

    reset() {
      super.reset();
      const P = ROOT.ToolpathProgram;
      this.builder = P.builder(4096);
      this.lineStart = new P.Packed(Uint32Array, 4096);
      this.comments = new P.Packed(Uint32Array, 3072); // line, start, end
      this.lineCount = 0;
      this.state = {
        motion: null, // modal motion: 0..3, a canned cycle's number, or null before the first
        resume: null, // the motion a cycle replaced
        cancelled: false, // G80 ended a cycle and no motion word has followed
        probing: false, // the modal G1 is a G38.x probe
        absolute: true,
        scale: 1, // file length unit to mm
        plane: 0,
        centreAbsolute: false, // I J K measured from the origin instead of the arc start
        centreLocked: false,
        feedMode: 0, // 0 per minute, 1 inverse time, 2 per revolution
        f: 0,
        s: 0,
        spindle: 0, // 0 off, 1 clockwise, 2 counter-clockwise
        coolant: 0, // bit 1 mist, bit 2 flood
        compensation: false,
        wcs: 0,
        shift: { x: 0, y: 0, z: 0, a: 0 }, // G92: frame = programmed + shift
        savedShift: null, // G92.2 keeps the shift it suspends
        local: { x: 0, y: 0, z: 0 }, // G52
        retractToClear: true, // G98
        cycle: null, // {initialZ, r, z, q, p} while a canned cycle is modal
        ended: false
      };
      // The block being read
      this.has = 0; // one bit per letter
      this.value = new Float64Array(26);
      this.gWords = new Int16Array(16); // G numbers times 10
      this.gCount = 0;
      this.mWords = new Int16Array(16);
      this.mCount = 0;
      this.rotaryWord = null;
      this.parkFrom = -1; // first move standing at an unknown machine Z, or -1
      this.parks = []; // [from, to) move ranges drawn at the program's highest Z
      this.toolEvents = []; // {move, line, number} for a T word, {move, line, change: true} for M6
      this.toolNotes = [];
      this.jobNotes = ROOT.ToolpathProgram.emptyJobNotes();
      this.unknownG = new Set();
      this.unknownM = new Set();
      this.counts = new Map(); // warning name to {count, line}
      this.usedInch = false;
    }

    count(name, line) {
      const entry = this.counts.get(name);
      if (entry) entry.count++;
      else this.counts.set(name, { count: 1, line });
    }

    // Lexing

    /**
     * One pass over the text, block by block. No line is copied: words go
     * straight into the block registers and comments are kept as offsets.
     */
    run(text) {
      const length = text.length;
      let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
      let line = 0;
      while (pos < length) {
        line++;
        this.lineStart.push(pos);
        pos = this.readBlock(text, pos, line);
        // The terminator: LF, CR LF or a lone CR
        if (text.charCodeAt(pos) === 13 && text.charCodeAt(pos + 1) === 10) pos += 2;
        else pos++;
      }
      this.lineStart.push(length);
      this.lineCount = line;
    }

    /**
     * Reads the block that starts at pos and runs it. A block holding anything
     * but words and comments - a parameter, an expression, flow control - is
     * skipped whole: running the words that happen to parse would move the tool
     * somewhere the program never does.
     * @returns {number} offset of the line terminator
     */
    readBlock(text, pos, line) {
      const length = text.length;
      this.has = 0;
      this.gCount = 0;
      this.mCount = 0;
      let words = 0;
      let discard = false;
      let i = pos;
      const toLineEnd = () => {
        let c;
        while (i < length && (c = text.charCodeAt(i)) !== 10 && c !== 13) i++;
      };
      const isBlank = c => c === 32 || c === 9;
      for (;;) {
        if (i >= length) break;
        const c = text.charCodeAt(i);
        if (c === 10 || c === 13) break;
        if (isBlank(c)) {
          i++;
          continue;
        }
        if (c === 40) {
          // '(' comment: ends at the first ')'; comments do not nest
          const start = ++i;
          let d;
          while (i < length && (d = text.charCodeAt(i)) !== 41 && d !== 10 && d !== 13) i++;
          this.noteComment(text, start, i, line);
          if (d === 41) i++;
          continue;
        }
        if (c === 59) {
          // ';' comment to the end of the line
          const start = ++i;
          toLineEnd();
          this.noteComment(text, start, i, line);
          break;
        }
        if (c === 37 || c === 42) {
          // '%' tape mark; '*' checksum
          if (c === 37) discard = true;
          toLineEnd();
          break;
        }
        // REVIEW - This is the old version of the if (c === 47 && words === 0) check, is it really worse?
        // if (c === 47 && words === 0) {
        //   // '/' block delete
        //   if (this.blockDelete) {
        //     discard = true;
        //     toLineEnd();
        //     break;
        //   }
        //   this.count('blockDelete', line);
        //   i++;
        //   continue;
        // }
        if (c === 47 && words === 0) {
          // '/' block delete: the block runs, as on a control with the switch off, and is counted
          this.count('blockDelete', line);
          i++;
          continue;
        }
        if (c === 36 && words === 0) {
          // '$' sender or firmware command
          this.count('systemCommand', line);
          discard = true;
          toLineEnd();
          break;
        }
        const letter = (c & ~32) - 65;
        let valid = letter >= 0 && letter < 26;
        if (valid) {
          // Blanks inside a word are ignored, as controls that strip whitespace read it
          let j = i + 1;
          let d = text.charCodeAt(j);
          while (isBlank(d)) d = text.charCodeAt(++j);
          let negative = false;
          if (d === 43 || d === 45) {
            negative = d === 45;
            d = text.charCodeAt(++j);
            while (isBlank(d)) d = text.charCodeAt(++j);
          }
          const numberStart = j;
          let mantissa = 0, digits = 0, decimals = 0, point = false;
          for (;;) {
            if (d >= 48 && d <= 57) {
              mantissa = mantissa * 10 + (d - 48);
              digits++;
              if (point) decimals++;
            } else if (d === 46 && !point) {
              point = true;
            } else if (isBlank(d)) {
              // A blank ends the word unless a digit or the point follows it
              let k = j + 1;
              let e = text.charCodeAt(k);
              while (isBlank(e)) e = text.charCodeAt(++k);
              if (!((e >= 48 && e <= 57) || (e === 46 && !point))) break;
              j = k - 1;
            } else {
              break;
            }
            d = text.charCodeAt(++j);
          }
          if (digits === 0) {
            valid = false;
          } else {
            // An integer mantissa over an exact power of ten rounds once, as parseFloat does
            let value = digits <= 15
              ? (decimals ? mantissa / POW10[decimals] : mantissa)
              : parseFloat(text.slice(numberStart, j).replace(/[ \t]/g, ''));
            if (negative) value = -value;
            if (letter === LETTER.G) {
              if (this.gCount < this.gWords.length) this.gWords[this.gCount++] = Math.round(value * 10);
            } else if (letter === LETTER.M) {
              if (this.mCount < this.mWords.length) this.mWords[this.mCount++] = Math.round(value);
            } else if (letter !== LETTER.N) {
              this.has |= 1 << letter;
              this.value[letter] = value;
            }
            words++;
            i = j;
            continue;
          }
        }
        if (!valid) {
          this.count('unsupportedSyntax', line);
          discard = true;
          toLineEnd();
          break;
        }
      }
      if (words > 0 && !discard) this.runBlock(line);
      return i;
    }

    // Execution

    /**
     * Runs the block in the registers in the order a control does: modes,
     * then F, S and T, then M words, then the one motion of the block, then
     * the end of the program. That order is what makes `T1 M6` load T1.
     */
    runBlock(line) {
      const st = this.state;
      if (st.ended) return;
      const has = this.has, value = this.value;
      let motion = -1; // this block's motion word
      let nonModal = 0; // G4, G10, G28, G30, G52, G92, times 10
      let machine = false; // G53
      let probe = false;
      for (let k = 0; k < this.gCount; k++) {
        const g = this.gWords[k];
        switch (g) {
          case 0:
          case 10:
          case 20:
          case 30:
            motion = g / 10;
            break;
          case 382:
          case 383:
          case 384:
          case 385:
            this.count('probe', line);
            motion = 1;
            probe = true;
            break;
          case 50:
          case 51:
          case 52:
          case 53:
            // Splines and NURBS run to the written end; the curve between is not followed
            this.count('splineAsLine', line);
            motion = 1;
            break;
          case 40:
          case 100:
          case 280:
          case 300:
          case 520:
          case 920:
            nonModal = g;
            break;
          case 170:
            st.plane = 0;
            break;
          case 180:
            st.plane = 1;
            break;
          case 190:
            st.plane = 2;
            break;
          case 200:
            st.scale = INCH;
            this.usedInch = true;
            break;
          case 210:
            st.scale = 1;
            break;
          case 700:
          case 710:
            // Inch and millimetre on WinPC-NC and Siemens-style controls, written alone;
            // with other words the pair is a lathe cycle this reader does not run
            if (has || this.gCount > 1) {
              this.unknownG.add(`G${gName(g)}`);
            } else if (g === 700) {
              st.scale = INCH;
              this.usedInch = true;
            } else {
              st.scale = 1;
            }
            break;
          case 400:
            st.compensation = false;
            break;
          case 410:
          case 411:
          case 420:
          case 421:
            st.compensation = true;
            this.count('cutterCompensation', line);
            break;
          case 530:
            machine = true;
            break;
          case 540:
          case 550:
          case 560:
          case 570:
          case 580:
          case 590:
            st.wcs = (g - 540) / 10;
            break;
          case 591:
            st.wcs = 6;
            break;
          case 592:
          case 593:
            st.wcs = 7;
            break;
          case 730:
          case 740:
          case 810:
          case 820:
          case 830:
          case 840:
          case 850:
          case 860:
          case 890:
            motion = g / 10;
            break;
          case 870:
          case 880:
            // Back boring and manual retract: the hole is exact, the way out is a guess
            this.count('cycleApproximate', line);
            motion = g / 10;
            break;
          case 800:
            motion = 80;
            break;
          case 900:
            st.absolute = true;
            break;
          case 910:
            st.absolute = false;
            break;
          case 901:
            st.centreAbsolute = true;
            st.centreLocked = true;
            break;
          case 911:
            st.centreAbsolute = false;
            st.centreLocked = true;
            break;
          case 921:
            st.shift = { x: 0, y: 0, z: 0, a: 0 };
            st.savedShift = null;
            break;
          case 922:
            st.savedShift = st.shift;
            st.shift = { x: 0, y: 0, z: 0, a: 0 };
            break;
          case 923:
            if (st.savedShift) st.shift = st.savedShift;
            break;
          case 930:
            st.feedMode = 1;
            break;
          case 940:
            st.feedMode = 0;
            break;
          case 950:
            st.feedMode = 2;
            break;
          case 980:
            st.retractToClear = true;
            break;
          case 990:
            st.retractToClear = false;
            break;
          // No effect on where the tool goes in the program's frame
          case 150:
          case 281:
          case 301:
          case 430:
          case 431:
          case 432:
          case 490:
          case 500:
          case 510:
          case 610:
          case 611:
          case 640:
          case 690:
          case 960:
          case 970:
            break;
          default:
            this.unknownG.add(`G${gName(g)}`);
        }
      }
      // On a dwell block F and S are times, not rates
      if (nonModal !== 40) {
        if (has & BIT.F) st.f = st.feedMode === 1 ? value[LETTER.F] : value[LETTER.F] * st.scale;
        if (has & BIT.S) this.setSpeed(value[LETTER.S], line);
      }
      if (has & BIT.T) this.toolEvents.push({ move: this.builder.count, line, number: Math.round(value[LETTER.T]) });
      const EVENT = ROOT.ToolpathProgram.EVENT;
      let end = false;
      for (let k = 0; k < this.mCount; k++) {
        const m = this.mWords[k];
        switch (m) {
          case 0:
          case 60:
            this.builder.event(EVENT.STOP, 0, line);
            break;
          case 1:
            this.builder.event(EVENT.OPTIONAL_STOP, 0, line);
            break;
          case 2:
          case 30:
            end = true;
            break;
          case 3:
            this.setSpindle(1, line);
            break;
          case 4:
            this.setSpindle(2, line);
            break;
          case 5:
            this.setSpindle(0, line);
            break;
          case 6:
            this.toolEvents.push({ move: this.builder.count, line, change: true });
            break;
          case 7:
            this.setCoolant(st.coolant | 1, line);
            break;
          case 8:
            this.setCoolant(st.coolant | 2, line);
            break;
          case 9:
            this.setCoolant(0, line);
            break;
          case 98:
          case 99:
            // Subprogram calls and returns are not followed
            this.count('subprogram', line);
            break;
          // No effect on motion: spindle orientation, overrides, outputs, modal state
          case 19:
          case 48:
          case 49:
          case 50:
          case 51:
          case 52:
          case 53:
          case 62:
          case 63:
          case 64:
          case 65:
          case 66:
          case 67:
          case 68:
          case 70:
          case 71:
          case 72:
          case 73:
            break;
          default:
            this.unknownM.add(`M${m}`);
        }
      }
      if (nonModal === 40) this.dwell(line);
      else if (nonModal === 920) this.setShift();
      else if (nonModal === 520) this.setLocal();
      else if (nonModal === 100) this.count('offsetTable', line);
      else if (nonModal === 280 || nonModal === 300) this.home(line);
      else if (machine) this.machineMove(motion, line, false);
      else this.move(motion, probe, line);
      if (end) {
        st.ended = true;
        this.builder.event(EVENT.END, 0, line);
      }
    }

    setSpindle(direction, line) {
      const st = this.state;
      if (st.spindle === direction) return;
      st.spindle = direction;
      this.builder.event(ROOT.ToolpathProgram.EVENT.SPINDLE, direction === 0 ? 0 : direction === 2 ? -st.s : st.s, line);
    }

    setSpeed(speed, line) {
      const st = this.state;
      if (st.s === speed) return;
      st.s = speed;
      if (st.spindle) this.builder.event(ROOT.ToolpathProgram.EVENT.SPINDLE, st.spindle === 2 ? -speed : speed, line);
    }

    setCoolant(coolant, line) {
      const st = this.state;
      if (st.coolant === coolant) return;
      st.coolant = coolant;
      this.builder.event(ROOT.ToolpathProgram.EVENT.COOLANT, coolant, line);
    }

    flags() {
      const { FLAG, WCS_SHIFT } = ROOT.ToolpathProgram;
      const st = this.state;
      return st.plane
        | (st.feedMode === 1 ? FLAG.INVERSE : st.feedMode === 2 ? FLAG.PER_REV : 0)
        | (st.spindle ? FLAG.SPINDLE : 0)
        | (st.spindle === 2 ? FLAG.REVERSE : 0)
        | (st.compensation ? FLAG.COMP : 0)
        | (st.wcs << WCS_SHIFT)
        | (st.coolant ? FLAG.COOLANT : 0)
        | (st.scale !== 1 ? FLAG.INCH : 0);
    }

    spindleSpeed() {
      return this.state.spindle ? this.state.s : 0;
    }

    /** A straight move from the current position, unless it goes nowhere. */
    straight(kind, x, y, z, a, line, extraFlags = 0) {
      const KIND = ROOT.ToolpathProgram.KIND;
      const feed = kind === KIND.RAPID ? 0 : this.state.f;
      return this.builder.straight(kind, this.flags() | extraFlags, x, y, z, a, feed, this.spindleSpeed(), line);
    }

    /** The frame coordinate an axis word asks for. */
    target(letter, current, shift) {
      if (!(this.has & (1 << letter))) return current;
      const st = this.state;
      const written = this.value[letter] * st.scale;
      return st.absolute ? written + shift : current + written;
    }

    /**
     * The rotary word of the block, as a frame value. One rotary axis is
     * followed, the first the program names; its values are not scaled by
     * the length unit.
     */
    rotaryTarget(line) {
      const st = this.state;
      const has = this.has;
      const current = this.builder.position[3];
      const word = has & BIT.A ? 'A' : has & BIT.B ? 'B' : has & BIT.C ? 'C' : null;
      if (!word) return current;
      if (!this.rotaryWord) this.rotaryWord = word;
      if (word !== this.rotaryWord) {
        this.count('secondRotary', line);
        return current;
      }
      const written = this.value[LETTER[word]];
      return st.absolute ? written + st.shift.a : current + written;
    }

    /** Closes a stretch at unknown machine Z once a block says where Z is. */
    endPark(line) {
      if (this.parkFrom < 0) return;
      if (!this.state.absolute) this.count('relativeAfterMachine', line);
      if (this.builder.count > this.parkFrom) this.parks.push(this.parkFrom, this.builder.count);
      this.parkFrom = -1;
    }

    move(motion, probe, line) {
      const { KIND, FLAG } = ROOT.ToolpathProgram;
      const st = this.state;
      const has = this.has;
      const axisWords = has & (AXIS_WORDS | ROTARY_WORDS);
      if (motion === 80) {
        // G80 ends a cycle and nothing else: the motion the cycle replaced is
        // modal again, as on a Fanuc. LinuxCNC-style controls leave no motion
        // mode at all and refuse bare axis words after it, so those blocks are
        // drawn and reported.
        if (st.motion >= 73) {
          st.motion = st.resume;
          st.cancelled = true;
          st.cycle = null;
        }
      } else if (motion >= 0) {
        if (motion >= 73 && !(st.motion >= 73)) {
          st.resume = st.motion;
          st.cycle = { initialZ: this.builder.position[2], r: null, z: null, q: 0, p: 0 };
        }
        st.motion = motion;
        st.probing = probe;
        st.cancelled = false;
      } else if (axisWords && st.cancelled) {
        this.count('motionAfterCancel', line);
      }
      if (st.motion === null) {
        if (!axisWords) return;
        // Axis words before any motion word: controls start in rapid
        this.count('noMotionMode', line);
        st.motion = 0;
      }
      const mode = st.motion;
      if (mode >= 73) {
        if (has & (AXIS_WORDS | BIT.R)) this.cycle(mode, line);
        return;
      }
      const arc = mode === 2 || mode === 3;
      if (!axisWords && !(arc && has & (BIT.I | BIT.J | BIT.K | BIT.R))) return;
      if (has & BIT.Z) this.endPark(line);
      const p = this.builder.position;
      const x = this.target(LETTER.X, p[0], st.shift.x + st.local.x);
      const y = this.target(LETTER.Y, p[1], st.shift.y + st.local.y);
      const z = this.target(LETTER.Z, p[2], st.shift.z + st.local.z);
      const a = this.rotaryTarget(line);
      if (!arc) {
        this.straight(mode === 0 ? KIND.RAPID : KIND.LINEAR, x, y, z, a, line, st.probing ? FLAG.PROBE : 0);
        return;
      }
      const solved = this.solveArc(x, y, z, mode === 2, line);
      if (!solved) {
        this.count('badArc', line);
        this.straight(KIND.LINEAR, x, y, z, a, line);
        return;
      }
      this.builder.arc(mode === 2, this.flags(), x, y, z, a, solved.c0, solved.c1, solved.sweep, st.f, this.spindleSpeed(), line);
    }

    /**
     * Centre and signed sweep of the block's arc, in the active plane. An
     * I J K centre is read in the programmed mode; when its two radii
     * disagree and no G90.1 / G91.1 fixed the mode, the other reading is
     * tried and kept if it fits (controls differ on the default).
     * @returns {?{c0: number, c1: number, sweep: number}} null when the words describe no arc
     */
    solveArc(x, y, z, clockwise, line) {
      const G = ROOT.CAMConfig.constants.formats.gcode;
      const PLANE_AXES = ROOT.ToolpathProgram.PLANE_AXES;
      const st = this.state;
      const has = this.has, value = this.value;
      const [iu, iv] = PLANE_AXES[st.plane];
      const p = this.builder.position;
      const from = [p[0], p[1], p[2]], to = [x, y, z];
      const u0 = from[iu], v0 = from[iv], u1 = to[iu], v1 = to[iv];
      const du = u1 - u0, dv = v1 - v0;
      const chord = Math.hypot(du, dv);
      const offsetLetters = [LETTER.I, LETTER.J, LETTER.K];
      const letterU = offsetLetters[iu], letterV = offsetLetters[iv];
      const offsets = has & ((1 << letterU) | (1 << letterV));
      let c0, c1;
      if (has & BIT.R && !offsets) {
        // Radius form, as grbl solves it: a positive R is the arc of at most half a turn
        const radius = value[LETTER.R] * st.scale;
        if (chord <= 1e-9 || radius === 0) return null;
        let h2 = 4 * radius * radius - chord * chord;
        if (h2 < 0) {
          if (chord - 2 * Math.abs(radius) > G.arcRadiusTolerance + G.arcRadiusRelative * Math.abs(radius)) return null;
          h2 = 0;
        }
        let h = -Math.sqrt(h2) / chord;
        if (!clockwise) h = -h;
        if (radius < 0) h = -h;
        c0 = u0 + 0.5 * (du - dv * h);
        c1 = v0 + 0.5 * (dv + du * h);
      } else if (offsets) {
        const offU = has & (1 << letterU) ? value[letterU] * st.scale : null;
        const offV = has & (1 << letterV) ? value[letterV] * st.scale : null;
        // An absolute centre is written in the program's coordinates: the plane's shifts apply to it
        const shifts = [st.shift.x + st.local.x, st.shift.y + st.local.y, st.shift.z + st.local.z];
        const solve = absolute => {
          const cu = absolute ? (offU === null ? u0 : offU + shifts[iu]) : u0 + (offU ?? 0);
          const cv = absolute ? (offV === null ? v0 : offV + shifts[iv]) : v0 + (offV ?? 0);
          const r0 = Math.hypot(u0 - cu, v0 - cv), r1 = Math.hypot(u1 - cu, v1 - cv);
          return { cu, cv, r0, miss: Math.abs(r0 - r1) };
        };
        const fits = s => s.r0 > 1e-9 && s.miss <= Math.max(G.arcRadiusTolerance, G.arcRadiusRelative * s.r0);
        let solution = solve(st.centreAbsolute);
        if (!fits(solution) && !st.centreLocked) {
          const other = solve(!st.centreAbsolute);
          if (fits(other)) {
            solution = other;
            st.centreAbsolute = !st.centreAbsolute;
            st.centreLocked = true;
            this.count(st.centreAbsolute ? 'arcCenterAbsolute' : 'arcCenterRelative', line);
          }
        }
        if (!fits(solution)) {
          if (!(solution.r0 > 1e-9) || solution.miss > G.arcRadiusLimit) return null;
          this.count('arcRadiusMismatch', line);
        }
        c0 = solution.cu;
        c1 = solution.cv;
      } else {
        return null;
      }
      const T = ROOT.GeometryTessellation;
      let sweep = T.sweepFromPoints(c0, c1, u0, v0, u1, v1, clockwise, T.TEXT_COINCIDENT);
      // P counts turns on controls that take it (LinuxCNC): one is the plain arc
      if (has & BIT.P) {
        const turns = Math.round(value[LETTER.P]);
        if (turns > 1) sweep += (clockwise ? -TAU : TAU) * (turns - 1);
      }
      return { c0, c1, sweep };
    }

    /**
     * G4. A P word keeps the value as written: whether it counts seconds or
     * milliseconds is the controller's, resolved when the program is timed.
     * X, U, S and F give seconds.
     */
    dwell(line) {
      const has = this.has, value = this.value;
      let seconds = 0;
      let fromP = false;
      if (has & BIT.P) {
        seconds = value[LETTER.P];
        fromP = true;
      } else if (has & BIT.X) {
        seconds = value[LETTER.X];
      } else if (has & BIT.U) {
        seconds = value[LETTER.U];
      } else if (has & BIT.S) {
        seconds = value[LETTER.S];
      } else if (has & BIT.F) {
        seconds = value[LETTER.F];
      }
      if (!(seconds > 0)) return;
      this.builder.dwell(this.flags(), seconds, fromP, this.spindleSpeed(), line);
    }

    /** G92: the current position takes the written values; the frame does not move. */
    setShift() {
      const st = this.state;
      const has = this.has, value = this.value;
      const p = this.builder.position;
      const shift = { ...st.shift };
      if (has & BIT.X) shift.x = p[0] - value[LETTER.X] * st.scale - st.local.x;
      if (has & BIT.Y) shift.y = p[1] - value[LETTER.Y] * st.scale - st.local.y;
      if (has & BIT.Z) shift.z = p[2] - value[LETTER.Z] * st.scale - st.local.z;
      const word = this.rotaryWord ?? (has & BIT.A ? 'A' : has & BIT.B ? 'B' : has & BIT.C ? 'C' : null);
      if (word && has & BIT[word]) shift.a = p[3] - value[LETTER[word]];
      st.shift = shift;
    }

    /** G52: a local offset on top of the work coordinate system. */
    setLocal() {
      const st = this.state;
      const has = this.has, value = this.value;
      if (has & BIT.X) st.local.x = value[LETTER.X] * st.scale;
      if (has & BIT.Y) st.local.y = value[LETTER.Y] * st.scale;
      if (has & BIT.Z) st.local.z = value[LETTER.Z] * st.scale;
    }

    /**
     * G28, G30: through the intermediate point the block names, in the
     * program's frame, then home in machine coordinates.
     */
    home(line) {
      const KIND = ROOT.ToolpathProgram.KIND;
      const st = this.state;
      const named = this.has & (AXIS_WORDS | ROTARY_WORDS);
      if (named) {
        if (this.has & BIT.Z) this.endPark(line);
        const p = this.builder.position;
        const x = this.target(LETTER.X, p[0], st.shift.x + st.local.x);
        const y = this.target(LETTER.Y, p[1], st.shift.y + st.local.y);
        const z = this.target(LETTER.Z, p[2], st.shift.z + st.local.z);
        const a = this.rotaryTarget(line);
        this.straight(KIND.RAPID, x, y, z, a, line);
      }
      this.machineMove(-1, line, true);
    }

    /**
     * A move whose target is in machine coordinates (G53) or at machine home
     * (G28, G30). The program's frame cannot place it: Z is drawn at the
     * highest Z the program reaches, set once that is known; X and Y hold; a
     * homed rotary axis reads zero and a G53 rotary word is taken as written.
     * @param {number} motion - the block's motion word, -1 for none
     * @param {boolean} homing - G28 / G30
     */
    machineMove(motion, line, homing) {
      const { KIND, FLAG } = ROOT.ToolpathProgram;
      const st = this.state;
      const has = this.has, value = this.value;
      this.count('machineMove', line);
      if (motion === 0 || motion === 1) {
        st.motion = motion;
        st.probing = false;
      }
      const all = homing && (has & (AXIS_WORDS | ROTARY_WORDS)) === 0;
      if (!all && has & (BIT.X | BIT.Y)) this.count('machineXY', line);
      const p = this.builder.position;
      let a = p[3];
      const rotary = has & BIT.A ? 'A' : has & BIT.B ? 'B' : has & BIT.C ? 'C' : null;
      if (rotary && !this.rotaryWord) this.rotaryWord = rotary;
      const word = this.rotaryWord;
      if (word && (all || has & BIT[word])) a = homing ? 0 : value[LETTER[word]];
      const kind = !homing && st.motion === 1 ? KIND.LINEAR : KIND.RAPID;
      const flags = this.flags() | FLAG.MACHINE;
      if (all || has & BIT.Z) {
        if (this.parkFrom < 0) this.parkFrom = this.builder.count;
        // Stored even where it stands: its height is set once the program's highest Z is known
        this.builder.push(kind, flags, p[0], p[1], p[2], a, kind === KIND.RAPID ? 0 : st.f, this.spindleSpeed(), line);
        return;
      }
      this.builder.straight(kind, flags, p[0], p[1], p[2], a, kind === KIND.RAPID ? 0 : st.f, this.spindleSpeed(), line);
    }

    /**
     * One canned-cycle block: R, Z, Q and P stay until the cycle ends; in
     * incremental mode R counts from the Z the cycle started at and Z from R.
     * L (or K) repeats the hole, stepping by the incremental X and Y in G91.
     */
    cycle(code, line) {
      const G = ROOT.CAMConfig.constants.formats.gcode;
      const st = this.state;
      const has = this.has, value = this.value;
      const c = st.cycle;
      const shiftZ = st.shift.z + st.local.z;
      if (has & BIT.R) c.r = st.absolute ? value[LETTER.R] * st.scale + shiftZ : c.initialZ + value[LETTER.R] * st.scale;
      if (has & BIT.Z) c.z = st.absolute ? value[LETTER.Z] * st.scale + shiftZ : (c.r ?? c.initialZ) + value[LETTER.Z] * st.scale;
      if (has & BIT.Q) c.q = Math.abs(value[LETTER.Q]) * st.scale;
      if (has & BIT.P) c.p = value[LETTER.P];
      if (c.z === null) {
        this.count('cycleNoDepth', line);
        return;
      }
      const repeatWord = has & BIT.L ? LETTER.L : has & BIT.K ? LETTER.K : -1;
      const repeats = repeatWord >= 0 ? Math.max(1, Math.round(value[repeatWord])) : 1;
      // Standing at an unknown machine Z, the hole's approach starts the known heights
      this.endPark(line);
      const p = this.builder.position;
      for (let repeat = 0; repeat < repeats; repeat++) {
        const x = this.target(LETTER.X, p[0], st.shift.x + st.local.x);
        const y = this.target(LETTER.Y, p[1], st.shift.y + st.local.y);
        this.builder.cycle({
          code,
          x,
          y,
          r: c.r ?? c.initialZ,
          zBottom: c.z,
          clearZ: c.initialZ,
          retractToClear: st.retractToClear,
          peck: c.q,
          dwell: c.p,
          feed: st.f,
          peckClearance: G.peckClearance,
          chipBreak: G.chipBreak,
          line
        }, this.flags(), this.spindleSpeed());
      }
    }

    // Comments

    /**
     * Keeps a comment's place and reads the two kinds of note a viewer can use:
     * an `easycam <kind> key=value ...` job note, and a tool as common posts
     * describe it. Notes are hints with their source line; nothing in the
     * motion depends on them.
     */
    noteComment(text, start, end, line) {
      const G = ROOT.CAMConfig.constants.formats.gcode;
      this.comments.push3(line, start, end);
      if (end - start < 4 || end - start > G.noteLength) return;
      const body = text.slice(start, end).trim();
      const prefix = G.jobNotes.prefix;
      if (body.slice(0, prefix.length).toLowerCase() === prefix && /\s/.test(body.charAt(prefix.length))) {
        this.readNote(body.slice(prefix.length).trim(), line);
        return;
      }
      const diameter = NOTE_DIAMETER.exec(body);
      if (!diameter) return;
      const unit = diameter[2]?.toUpperCase();
      const scale = unit === 'MM' ? 1 : unit ? INCH : this.state.scale;
      const number = NOTE_TOOL_NUMBER.exec(body);
      this.toolNotes.push({
        number: number ? Number(number[1]) : null,
        diameter: Number(diameter[1]) * scale,
        line
      });
    }

    /**
     * One job note: a kind, then key=value pairs typed by the vocabulary in CAMConfig. A note
     * split across lines repeats the keys that name it (jobNotes.identity), and each line fills
     * what the earlier ones left out. Unknown kinds and keys stay raw, so a newer file still
     * reads; notes of a newer vocabulary version are not read at all.
     */
    readNote(rest, line) {
      const N = ROOT.CAMConfig.constants.formats.gcode.jobNotes;
      const notes = this.jobNotes;
      const head = /^[a-z]+(?=\s|$)/i.exec(rest);
      const body = head ? rest.slice(head[0].length) : '';
      if (!head || body.replace(NOTE_PAIR, '').trim() !== '') {
        this.count('recordIgnored', line);
        return;
      }
      if (notes.ignored) return;
      const kind = N.aliases[head[0].toLowerCase()] ?? head[0].toLowerCase();
      const vocabulary = N.kinds[kind] ?? null;
      const canonical = {};
      if (vocabulary) for (const key of Object.keys(vocabulary)) canonical[key.toLowerCase()] = key;
      const values = {};
      const extra = {};
      for (const [, rawKey, quoted, bare] of body.matchAll(NOTE_PAIR)) {
        const raw = quoted ?? bare;
        const key = canonical[rawKey.toLowerCase()];
        const value = key ? this.noteValue(vocabulary[key], raw) : undefined;
        if (value === undefined) extra[rawKey] = raw;
        else values[key] = value;
      }
      if (kind === 'job' && values.v > N.version) {
        notes.ignored = true;
        this.count('recordIgnored', line);
        return;
      }
      const note = { ...values, line };
      if (Object.keys(extra).length > 0) note.extra = extra;
      const fill = target => {
        for (const [key, value] of Object.entries(note)) target[key] ??= value;
        return target;
      };
      const list = NOTE_LISTS[kind];
      if (list) {
        const identity = N.identity[kind];
        if (!identity.every(key => Number.isInteger(values[key]))) {
          this.count('recordIgnored', line);
          return;
        }
        const known = notes[list].find(entry => identity.every(key => entry[key] === values[key]));
        if (known) fill(known);
        else notes[list].push(kind === 'op' ? { ...note, move: this.builder.count } : note);
      } else if (vocabulary) {
        notes[kind] = notes[kind] ? fill(notes[kind]) : note;
      } else {
        notes.raw.push({ kind, values: { ...values, ...extra }, line });
      }
    }

    /** A note value typed by its key's vocabulary entry, or undefined when it does not fit. */
    noteValue(type, raw) {
      const ids = type === 'toolType' ? Object.keys(ROOT.ToolProfile.TYPES) : type;
      // Upper-cased by a control or post, an id still names its value
      if (Array.isArray(ids)) return ids.find(option => option.toLowerCase() === raw.toLowerCase());
      if (type === 'id') return raw.toLowerCase();
      if (type === 'text') return raw;
      if (type === 'list') {
        const list = raw.split(',').map(Number);
        return list.every(Number.isFinite) ? list : undefined;
      }
      const number = Number(raw);
      if (!Number.isFinite(number)) return undefined;
      return type === 'int' ? Math.round(number) : number;
    }

    // Result

    /**
     * The tool in the spindle at each move. With an M6 anywhere in the
     * program, T only selects and M6 loads; without one, T loads. Moves before
     * the first load take the tool their operation's job note names, else an
     * unnamed tool. A program that never changes tools takes each operation's
     * tool from its note: the changes are the operator's, by hand, and a warning
     * counts them. Each tool takes its type and geometry from a job note with
     * its number, else from a note beside it.
     */
    resolveTools() {
      const EVENT = ROOT.ToolpathProgram.EVENT;
      const b = this.builder;
      const count = b.count;
      const column = new Uint16Array(count);
      const tools = [];
      const byNumber = new Map();
      const toolFor = (number, line) => {
        if (!byNumber.has(number)) {
          byNumber.set(number, tools.length);
          tools.push({ index: tools.length, number, line, type: null, geometry: {}, source: null, sourceLine: null });
        }
        return byNumber.get(number);
      };
      const loads = []; // {move, number, line}
      const changes = this.toolEvents.some(event => event.change);
      let selected = null;
      for (const event of this.toolEvents) {
        if (event.change) {
          if (selected !== null) loads.push({ move: event.move, number: selected, line: event.line });
        } else {
          selected = event.number;
          if (!changes) loads.push({ move: event.move, number: selected, line: event.line });
        }
      }
      const toolLoads = [];
      const byNote = loads.length <= 1;
      const operations = this.jobNotes.operations;
      let next = 0;
      let current = -1;
      let operation = -1;
      let loaded = false;
      for (let i = 0; i < count; i++) {
        while (next < loads.length && loads[next].move <= i) {
          const load = loads[next++];
          const index = toolFor(load.number, load.line);
          loaded = true;
          if (index !== current) {
            current = index;
            b.events.push({ type: EVENT.TOOL_CHANGE, move: load.move, line: load.line, value: index });
            toolLoads.push(load.move);
          }
        }
        // Until a T word loads one, and all along a program that never changes tools, an
        // operation's note names the tool it cuts with
        while (operation + 1 < operations.length && operations[operation + 1].move <= i) {
          operation++;
          const note = operations[operation];
          if (!(note.tool > 0) || (loaded && !byNote)) continue;
          const index = toolFor(note.tool, note.line);
          if (current >= 0 && index !== current) {
            b.events.push({
              type: EVENT.TOOL_CHANGE,
              move: note.move,
              line: note.line,
              value: index
            });
            toolLoads.push(note.move);
            if (loaded) this.count('toolByNote', note.line);
          }
          current = index;
        }
        if (current < 0) current = toolFor(null, b.line[i]);
        column[i] = current;
      }
      const notes = this.toolNotes;
      for (const tool of tools) {
        const note = this.jobNotes.tools.find(entry => entry.n === tool.number);
        if (note) {
          const { n, name, type, line, extra, ...geometry } = note;
          tool.name = name ?? null;
          tool.type = type ?? null;
          tool.geometry = geometry;
          tool.source = 'record';
          tool.sourceLine = line;
          continue;
        }
        const lines = loads.filter(load => load.number === tool.number).map(load => load.line);
        let best = null;
        for (const note of notes) {
          const named = note.number !== null && note.number === tool.number;
          const near = note.number === null && lines.some(line => Math.abs(note.line - line) <= NOTE_REACH);
          if (named || (near && !best)) best = note;
          if (named) break;
        }
        if (best) {
          tool.type = best.type;
          tool.geometry = { diameter: best.diameter };
          tool.source = 'note';
          tool.sourceLine = best.line;
        }
      }
      return { column, tools, toolLoads };
    }

    /**
     * Sections: a new one at the start, at each tool load and at each operation
     * note, each with the tool it starts with and its operation note.
     */
    resolveSections(column, toolLoads) {
      const b = this.builder;
      const count = b.count;
      const operations = this.jobNotes.operations;
      const starts = new Set([0, ...toolLoads, ...operations.map(operation => operation.move)]);
      const firsts = [...starts].filter(first => first < count).sort((p, q) => p - q);
      const sections = [];
      let operation = -1;
      for (const [k, first] of firsts.entries()) {
        while (operation + 1 < operations.length && operations[operation + 1].move <= first) operation++;
        sections.push({ first, end: k + 1 < firsts.length ? firsts[k + 1] : count, tool: column[first], operation, line: b.line[first] });
      }
      return sections;
    }

    buildProgram() {
      const { FLAG, WCS_SHIFT } = ROOT.ToolpathProgram;
      const b = this.builder;
      const count = b.count;
      if (this.parkFrom >= 0 && count > this.parkFrom) this.parks.push(this.parkFrom, count);
      // Parked moves stand at the highest Z the rest of the program reaches, the start included
      if (this.parks.length > 0) {
        const parked = new Uint8Array(count);
        for (let k = 0; k < this.parks.length; k += 2) {
          parked.fill(1, this.parks[k], this.parks[k + 1]);
        }
        let top = 0;
        for (let i = 0; i < count; i++) {
          if (!parked[i] && b.z[i] > top) top = b.z[i];
        }
        for (let i = 0; i < count; i++) {
          if (parked[i]) b.z[i] = top;
        }
      }
      const { column, tools, toolLoads } = this.resolveTools();
      const wcs = new Set();
      for (let i = 0; i < count; i++) {
        wcs.add((b.flags[i] & FLAG.WCS) >> WCS_SHIFT);
      }
      if (wcs.size > 1) this.warnings.push({ key: 'messages.parser.gcode.severalWcs', values: { count: wcs.size } });
      const job = this.jobNotes.job;
      return b.finish({
        tool: column,
        tools,
        sections: this.resolveSections(column, toolLoads),
        jobNotes: this.jobNotes,
        lineStart: this.lineStart.trimmed(),
        lineCount: this.lineCount,
        comments: this.comments.trimmed(),
        rotaryWord: this.rotaryWord,
        modes: {
          inch: this.usedInch,
          wcs: [...wcs].sort((p, q) => p - q),
          dwellUnit: job?.dwell === 's' || job?.dwell === 'ms' ? job.dwell : null,
        }
      });
    }

    debug(message, data = null) {
      DebugLog.log('GCodeParser', message, data);
    }
  }

  /**
   * How much the head of a file reads as G-code, 0 to 1: blocks that start
   * with a G or M word, enough of them that a text file mentioning one
   * does not pass.
   * @param {string} head
   * @returns {number}
   */
  GCodeParser.sniff = head => {
    const G = ROOT.CAMConfig.constants.formats.gcode.sniff;
    const blocks = head.match(SNIFF_BLOCK)?.length ?? 0;
    return blocks >= G.blocks ? Math.min(1, blocks / (2 * G.blocks)) : 0;
  };

  ROOT.GCodeParser = GCodeParser;
  // Only pages that route dropped files by format load the registry
  ROOT.FileFormats?.register({
    id: 'gcode',
    extensions: ROOT.CAMConfig.constants.formats.gcode.extensions,
    sniff: GCodeParser.sniff,
    sniffBytes: ROOT.CAMConfig.constants.formats.gcode.sniff.bytes,
    read: 'text'
  });
})();