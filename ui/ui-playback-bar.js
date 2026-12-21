/*!
 * @file        ui/ui-playback-bar.js
 * @description Playback bar - transport buttons, scrubber, time, speed and the position readout, for any app that plays a toolpath program
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  // Scrubber positions per program, whatever its length: about a pixel each on a wide bar, so
  // playback rewrites the value only when the thumb would move
  const SCRUB_STEPS = 2048;
  // ms between two readout writes while playing: digits that change faster do not read
  const READOUT_MS = 100;

  const whole = value => Number.isFinite(value) ? i18n.number(Math.round(value)) : '-';

  // Most of the bar holds still from frame to frame, and an equal write still replaces the text
  // node and lays the bar out again
  const put = (el, text) => {
    if (el.textContent !== text) el.textContent = text;
  };

  // A button's data-action and the verb it runs
  const ACTIONS = {
    toStart: bar => bar.toStart(),
    stepBack: bar => bar.step(-1),
    togglePlay: bar => bar.togglePlay(),
    stop: bar => bar.stop(),
    stepForward: bar => bar.step(1),
    toEnd: bar => bar.toEnd()
  };

  /**
   * The transport for a SimulationSession drawn in a 3D view: the buttons, the scrubber, the
   * speed, the animation loop and the readout. The host keeps the program's files and its
   * selection, and hears where playback stands. In the markup, buttons carry data-action (an
   * ACTIONS name) and readout values data-readout.
   */
  class PlaybackBar {
    /**
     * @param {HTMLElement} root
     * @param {Object} host
     * @param {(line: number) => string} host.lineText - a source line of the open program
     * @param {(position: Object) => void} [host.onPosition] - SimulationSession.position, after
     *  each change
     * @param {() => number} [host.startMove] - where a run from stopped or ended starts; 0 without
     * @param {() => boolean} [host.beforeRun] - before a run from stopped or ended; false holds it
     * @param {(speed: number) => void} [host.onSpeed] - the speed picked, to keep as a setting
     */
    constructor(root, host) {
      this.root = root;
      this.host = host;
      this.session = null;
      this.view = null;
      this.buttons = [...root.querySelectorAll('button[data-action]')];
      this.playButton = root.querySelector('button[data-action="togglePlay"]');
      this.scrubber = root.querySelector('.playback-scrubber');
      this.timeLabel = root.querySelector('.playback-time');
      this.speedSelect = root.querySelector('.playback-speed');
      this.effective = root.querySelector('.playback-effective');
      this._effectiveAt = 0;
      this.block = root.querySelector('.readout-block');
      this.rotaryName = root.querySelector('[data-readout-name="a"]');
      this.fields = {};
      for (const el of root.querySelectorAll('[data-readout]')) {
        this.fields[el.dataset.readout] = el;
      }
      this.state = 'stopped';
      this.time = 0;
      this.total = 0;
      this.speeds = [];
      this.speed = 1;
      this._pos = null;
      this._readout = null;
      this._readoutAt = 0;
      this._shownSec = -1;
      this._shownTotalSec = -1;
      this._cachedLine = -1;
      this._cachedBlock = '';
      this._scrubQueued = false;
      this._program = null;
      this.scrubber.max = String(SCRUB_STEPS);
      for (const button of this.buttons) {
        button.addEventListener('click', () => ACTIONS[button.dataset.action](this));
      }
      this.scrubber.addEventListener('input', () => {
        if (this._scrubQueued) return;
        this._scrubQueued = true;
        requestAnimationFrame(() => {
          this._scrubQueued = false;
          this.scrubFraction(this.scrubber.valueAsNumber / SCRUB_STEPS, false);
        });
      });
      this.scrubber.addEventListener('change', () => {
        this._scrubQueued = false;
        this.scrubFraction(this.scrubber.valueAsNumber / SCRUB_STEPS, true);
      });
      this.speedSelect.addEventListener('change', () => this.setSpeed(Number(this.speedSelect.value)));
      this.setEnabled(false);
      this.reset();
    }

    /**
     * @param {SimulationSession} session - reports its state changes to onState
     * @param {?Renderer3D} view - draws each position and runs the animation loop; null when the
     *  view did not mount, so the bar steps and seeks but does not play
     */
    bind(session, view) {
      this.session = session;
      this.view = view;
      session.setSpeed(this.speed);
      view?.attachSimulation(session);
      this.show();
    }

    // Transport
    ready() {
      return !!this.session?.program;
    }

    togglePlay() {
      if (!this.ready()) return;
      if (this.session.state === 'playing') this.pause();
      else this.play();
    }

    /**
     * From paused, playback resumes. From stopped or ended it starts at the host's start move,
     * unless the host's beforeRun holds it.
     */
    play() {
      if (!this.ready() || !this.view) return;
      const session = this.session;
      const resume = session.state === 'paused';
      if (!resume && this.host.beforeRun?.() === false) return;
      session.play(resume ? null : (this.host.startMove?.() ?? 0));
      if (session.state === 'playing') {
        this.view.startAnimation((dt) => {
          this.session.tick(dt);
          this.show();
        });
      }
      this.show();
    }

    pause() {
      if (this.session?.state !== 'playing') return;
      this.session.pause();
      this.show();
    }

    /** Back to the static full view at the start. */
    stop() {
      if (!this.ready()) return;
      this.session.stop();
      this.show();
    }

    /** @param {number} direction - -1 or 1, one move */
    step(direction) {
      if (!this.ready()) return;
      this.session.step(direction);
      this.show();
    }

    toStart() {
      if (!this.ready()) return;
      this.session.toStart();
      this.show();
    }

    toEnd() {
      if (!this.ready()) return;
      this.session.toEnd();
      this.show();
    }

    scrubFraction(fraction, commit = true) {
      if (!this.ready()) return;
      const time = fraction * this.session.timing.total;
      if (commit || this.session.canFollowNow(time)) {
        this.session.seek(time);
      } else {
        this.session.seekPreview(time);
      }
      this.show();
    }

    /**
     * The session's state changed. Only playback runs the animation loop.
     * @param {'stopped'|'playing'|'paused'|'ended'} state
     */
    onState(state) {
      this.setState(state);
      if (state !== 'playing') this.view?.stopAnimation();
    }

    /** Draws where playback stands, shows it on the bar and tells the host. */
    show() {
      if (!this.ready()) return;
      if (this._program !== this.session.program) {
        this._program = this.session.program;
        this._cachedLine = -1;
        this._cachedBlock = '';
        this._shownSec = -1;
        this._shownTotalSec = -1;
      }
      const position = this.session.positionInto(this._pos);
      if (!position) return;
      this._pos = position;
      this.view?.showPosition(position);
      this.setTime(position.time, position.total);
      this.setEffective(this.session.effectiveSpeed);
      // Playing, the readout is worded every READOUT_MS; any other show writes it at once
      const now = performance.now();
      if (position.state !== 'playing' || now - this._readoutAt >= READOUT_MS) {
        this._readoutAt = now;
        this.setReadout(this.readout(position));
      }
      this.host.onPosition?.(position);
    }

    /** None while stopped: the whole program is on show, not a position. */
    readout(position) {
      if (position.state === 'stopped') return null;
      const program = this.session.program;
      const [x, y, z, a] = position.point;
      if (position.line !== this._cachedLine) {
        this._cachedLine = position.line;
        this._cachedBlock = position.line > 0 ? this.host.lineText(position.line).trim() : '';
      }
      const out = this._readout || (this._readout = {});
      out.x = x;
      out.y = y;
      out.z = z;
      out.a = program.rotaryWord ? a : null;
      out.rotaryWord = program.rotaryWord;
      out.feed = position.feed;
      out.rapid = position.rapid;
      out.speed = position.speed;
      out.spindle = position.spindle;
      out.tool = program.tools[position.tool]?.number ?? null;
      out.line = position.line;
      out.block = this._cachedBlock;
      return out;
    }

    // Display
    /** No program: the bar at rest. The next show() on a program writes everything again. */
    reset() {
      this._program = null;
      this.setState('stopped');
      this.setTime(0, 0);
      this.setReadout(null);
      this.setEffective(null);
    }

    /**
     * @param {number[]} speeds - the multipliers offered
     * @param {number} current
     */
    setSpeeds(speeds, current) {
      this.speeds = speeds;
      this.speed = current;
      const option = speed => new Option(i18n.t('app.playback.speedValue', { speed: i18n.number(speed) }), String(speed), false, speed === current);
      this.speedSelect.replaceChildren(...speeds.map(option));
    }

    /** @param {number} speed - program seconds per real second */
    setSpeed(speed) {
      if (!(speed > 0)) return;
      this.speed = speed;
      if (this.speedSelect.value !== String(speed)) this.speedSelect.value = String(speed);
      this.session?.setSpeed(speed);
      this.host.onSpeed?.(speed);
    }

    /** Off while no program is open. The speed stays on: it is a preference. */
    setEnabled(enabled) {
      this.root.dataset.enabled = String(enabled);
      for (const button of this.buttons) button.disabled = !enabled;
      this.scrubber.disabled = !enabled;
    }

    /** @param {'stopped'|'playing'|'paused'|'ended'} state */
    setState(state) {
      this.state = state;
      this.root.dataset.state = state;
      const playing = state === 'playing';
      this.playButton.dataset.playing = String(playing);
      const name = playing ? 'pause' : 'play';
      this.playButton.setAttribute('aria-label', i18n.t(`app.playback.${name}`));
      this.playButton.title = i18n.t(`app.playback.${name}Tip`);
    }

    /**
     * The speed playback reaches, beside the one picked, while the machine holds it under nine
     * tenths of that; written four times a second at most, so it reads.
     * @param {?number} rate - SimulationSession.effectiveSpeed; null hides it
     */
    setEffective(rate) {
      const limited = rate !== null && rate < 0.9 * this.speed;
      const now = performance.now();
      if (limited && !this.effective.hidden && now - this._effectiveAt < 250) return;
      this._effectiveAt = now;
      this.effective.hidden = !limited;
      if (!limited) return;
      const speed = rate < 10 ? Math.round(rate * 10) / 10 : Math.round(rate);
      put(this.effective, i18n.t('app.playback.speedValue', { speed: i18n.number(speed) }));
    }

    /**
     * @param {number} time - seconds from the start of the program
     * @param {number} total - the program's run time, in seconds
     */
    setTime(time, total) {
      this.time = time;
      this.total = total;
      const step = String(total > 0 ? Math.round(time / total * SCRUB_STEPS) : 0);
      if (this.scrubber.value !== step) this.scrubber.value = step;
      const sec = Math.max(0, Math.round(Number.isFinite(time) ? time : 0));
      const totSec = Math.max(0, Math.round(Number.isFinite(total) ? total : 0));
      if (sec === this._shownSec && totSec === this._shownTotalSec) return;
      this._shownSec = sec;
      this._shownTotalSec = totSec;
      put(this.timeLabel, i18n.t('app.playback.time', {
        elapsed: UIControls.formatDuration(sec),
        total: UIControls.formatDuration(totSec)
      }));
    }

    /**
     * @param {?Object} view - null clears the readout. Otherwise: x, y, z (mm), a (degrees, or
     *   null when the program has no rotary word), rotaryWord (A or B), feed and speed (mm/min),
     *   rapid (the feed shown is the rapid rate), spindle (RPM), tool (T number or null), line,
     *   block (the line's text)
     */
    setReadout(view) {
      const f = this.fields;
      if (!view) {
        for (const el of Object.values(f)) {
          put(el, '-');
          el.classList.remove('is-rapid');
        }
        put(this.rotaryName, 'A');
        put(this.block, '-');
        this.block.title = '';
        return;
      }
      put(f.x, UIControls.formatCoordinate(view.x));
      put(f.y, UIControls.formatCoordinate(view.y));
      put(f.z, UIControls.formatCoordinate(view.z));
      put(f.a, UIControls.formatCoordinate(view.a));
      put(this.rotaryName, view.rotaryWord || 'A');
      put(f.feed, whole(view.feed));
      f.feed.classList.toggle('is-rapid', !!view.rapid);
      put(f.speed, whole(view.speed));
      put(f.spindle, whole(view.spindle));
      put(f.tool, view.tool != null ? String(view.tool) : '-');
      put(f.line, view.line > 0 ? i18n.number(view.line) : '-');
      const block = view.block || '';
      put(this.block, block || '-');
      if (this.block.title !== block) this.block.title = block;
    }

    /** Script-built text, worded again after a language change. */
    refreshText() {
      this._shownSec = -1;
      this._shownTotalSec = -1;
      this.setSpeeds(this.speeds, this.speed);
      this.setState(this.state);
      this.setTime(this.time, this.total);
    }
  }

  window.PlaybackBar = PlaybackBar;
})();