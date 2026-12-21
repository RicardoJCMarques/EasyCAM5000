/*!
 * @file        export/processors/g2core-processor.js
 * @description Synthetos g2core and TinyG post-processor logic module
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
  // Match Autodesk tinyg.cps (120 deg max sweep): eliminates full-circle
  // endpoint rejections and limits feedhold (!) pause lag to 1/3 turn.
  const MAX_ARC_SWEEP = (2 * Math.PI) / 3;
  const ARC_EPS = 1e-9;

  class G2CorePostProcessor extends BasePostProcessor {
    static parameters = [
      {
        name: 'synthetosWorkOffset',
        type: 'select',
        category: 'machine',
        options: [
          { value: 'G54' },
          { value: 'G55' },
          { value: 'G56' },
          { value: 'G57' },
          { value: 'G58' },
          { value: 'G59' }
        ],
        default: 'G54'
      },
      ...BasePostProcessor.parameters
    ];

    /**
     * M30 does not reset active modals on g2core/TinyG, so incremental IJK
     * (G91.1), cutter comp cancel (G40), blending mode (G64), and WCS must all
     * be restated explicitly ahead of startCode.
     */
    generateHeader(options) {
      const headerLines = [];
      if (this.pushCommentBlock(headerLines, options)) headerLines.push('');
      this.setUnits(options);
      headerLines.push(this.modalState.coordinateMode);
      headerLines.push(this.modalState.units);
      headerLines.push(this.modalState.plane);
      headerLines.push('G91.1');
      headerLines.push('G40');
      headerLines.push('G64');
      headerLines.push(this.modalState.feedRateMode);
      headerLines.push(options.synthetosWorkOffset || 'G54');
      const lengthMode = options.toolLengthCompMode;
      if (lengthMode === 'table' || lengthMode === 'table-implicit') {
        headerLines.push(this.appendComment('G49', 'comments.toolLengthCancel', options));
      }
      headerLines.push('');
      const startCode = this.startBlock(options);
      if (startCode.trim()) headerLines.push(startCode);
      return headerLines.join('\n');
    }

    generateFooter(options) {
      const endCode = this.endBlock(options);
      const base = super.generateFooter(options).trimEnd();
      const end = this.programEnd(endCode);
      if (end.length === 0) return base;
      return base ? `${base}\n${end.join('\n')}` : end.join('\n');
    }

    /** Neither g2core nor TinyG implements M10/M11 vacuum switching. */
    vacuumWords() {
      return null;
    }

    /** Suppress zero-duration dwells: G4 P0 hangs TinyG jobs and skips
    queued-motion synchronization in g2core (synthetos/g2#138). */
    generateDwell(cmd) {
      const formatted = this.formatDwell(cmd.dwell);
      if (!formatted || Number(formatted) <= 0) return '';
      return `G4 ${this.config.dwellWord}${formatted}`;
    }

    setSpindle(speed, dwell = 0, options = {}) {
      const safeDwell = dwell > 0 && Number(this.formatDwell(dwell)) > 0 ? dwell : 0;
      return super.setSpindle(speed, safeDwell, options);
    }

    /**
     * EasyCAM5000 only emits G17 (XY) planar arcs today. If G18/G19 planes are
     * added later, pre-v100 g2core builds (and TinyG v8) reverse CW/CCW on G18
     * and must linearize non-XY arcs.
     * An alternative to splitting full circles here is omitting X and Y on planar
     * full circles (emitting G2/G3 I... J... per NIST RS-274NGC / LinuxCNC),
     * which could be offered as a UI option if 1-line circle blocks are wanted.
     */
    generateArc(cmd) {
      if (!this.config.supportsArcCommands) {
        throw new Error('[PostProcessor] Arc command reached a post without arc support');
      }
      const written = this.arcAsWritten(cmd);
      if (written === 'line') return this.generateLinear(cmd);

      const isFullCircle = written === 'circle';
      const clockwise = cmd.type === 'ARC_CW';
      const x0 = this.currentPosition.x;
      const y0 = this.currentPosition.y;
      const z0 = this.currentPosition.z;
      const cx = x0 + (cmd.i ?? 0);
      const cy = y0 + (cmd.j ?? 0);
      const x1 = isFullCircle ? x0 : (cmd.x ?? x0);
      const y1 = isFullCircle ? y0 : (cmd.y ?? y0);
      const hasZ = cmd.z !== null && cmd.z !== undefined;
      const z1 = hasZ ? cmd.z : z0;

      const sweep = isFullCircle
        ? (clockwise ? -2 * Math.PI : 2 * Math.PI)
        : ROOT.GeometryTessellation.sweepFromPoints(cx, cy, x0, y0, x1, y1, clockwise, 0);

      const segments = Math.max(1, Math.ceil((Math.abs(sweep) - ARC_EPS) / MAX_ARC_SWEEP));
      if (segments === 1) return super.generateArc(cmd);

      const radius = Math.hypot(x0 - cx, y0 - cy);
      const startAngle = Math.atan2(y0 - cy, x0 - cx);
      const step = 10 ** -this.config.coordinateDecimals / this.outputScale;
      const snap = v => Math.round(v / step) * step;
      const invTime = this.modalState.feedRateMode === 'G93';
      const feed = invTime && cmd.f != null
        ? Math.min(cmd.f * segments, this.rotaryCaps.maxInverseTime)
        : cmd.f;

      const lines = [];
      for (let k = 1; k <= segments; k++) {
        const isLast = k === segments;
        const prevX = this.currentPosition.x;
        const prevY = this.currentPosition.y;
        const angle = startAngle + sweep * (k / segments);
        // Snap intermediate endpoints to output grid so the next segment's I/J
        // matches the exact coordinate the controller sits on (guards err 155).
        const nextX = isLast ? x1 : snap(cx + radius * Math.cos(angle));
        const nextY = isLast ? y1 : snap(cy + radius * Math.sin(angle));
        const nextZ = hasZ ? (isLast ? z1 : z0 + (z1 - z0) * (k / segments)) : null;

        const line = super.generateArc({
          type: cmd.type,
          x: nextX,
          y: nextY,
          z: nextZ,
          i: cx - prevX,
          j: cy - prevY,
          f: feed
        });
        if (line) lines.push(line);
      }
      return lines.join('\n');
    }
  }

  ROOT.PostLogic.set('g2core', G2CorePostProcessor);
})();