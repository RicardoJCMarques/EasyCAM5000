/*!
 * @file        ui/ui-program-listing.js
 * @description Program listing - a program's source lines as page text the browser's find reaches, paged and laid out only near the view, with each line's move class, its comments, and the current and selected lines marked
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

(function() {
  'use strict';

  // Lines a page holds: at 20 px a row, well under the tallest box every browser lays out (Firefox's, near 1.79e7 px)
  const PAGE_LINES = 500000;
  const CHUNK_LINES = 200; // lines per chunk: the unit the browser skips laying out while it is off screen
  const AHEAD = '600px'; // how far outside the view a chunk gets its numbers, class colours and comment styling

  /**
   * The program's source lines as plain text in the page, so the browser's
   * own find reaches every line of the page shown. Lines sit in chunks of
   * fixed height that the browser lays out only near the view
   * (content-visibility), so a long program costs little until scrolled.
   * A chunk gets its line numbers (generated content, which find and copy
   * pass by), its class colours and its comment styling as it nears the
   * view. A page holds PAGE_LINES lines, which keeps the list under the
   * browsers' height limits; a longer program pages, and the pager says
   * which lines are in. The current and selected lines are two marks laid
   * under the text. Every line is one row high, so a line's place is its row.
   */
  class ProgramListing {
    /**
     * @param {HTMLElement} root - the scrolling list
     * @param {{label: HTMLElement, prev: HTMLButtonElement, next: HTMLButtonElement}} pager
     * @param {Object} hooks
     * @param {(line: number, options: {scroll: boolean}) => void} hooks.onSelect - a line was picked
     */
    constructor(root, pager, { onSelect }) {
      this.scroller = root;
      this.pager = pager;
      this.onSelect = onSelect;
      this.sheet = document.createElement('div');
      this.sheet.className = 'listing-sheet';
      this.currentMark = this.makeMark('listing-mark--current');
      this.selectedMark = this.makeMark('listing-mark--selected');
      // With no program open: where to paste or drop one
      this.empty = document.createElement('p');
      this.empty.className = 'listing-empty';
      this.empty.textContent = i18n.t('panels.commands.empty');
      root.append(this.sheet, this.empty);
      this.rowHeight = parseFloat(getComputedStyle(root).getPropertyValue('--listing-row-height'));
      // The view's height and scroll as the layout last gave them: reveal() runs on playback
      // frames and must not ask the layout itself
      this.viewHeight = 0;
      this.scrolled = 0;
      new ResizeObserver(() => {
        this.viewHeight = root.clientHeight;
      }).observe(root);
      root.addEventListener(
        'scroll',
        () => {
          this.scrolled = root.scrollTop;
        },
        { passive: true }
      );
      this.view = null;
      this.lineCount = 0;
      this.pageIndex = -1;
      // The page's first and last lines
      this.first = 1;
      this.last = 0;
      this.current = 0; // the line playback stands on
      this.selected = 0;
      this.observer = new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          this.observer.unobserve(entry.target);
          this.decorate(entry.target);
        }
      }, { root, rootMargin: `${AHEAD} 0px` });
      this.sheet.addEventListener('click', e => this.onClick(e));
      root.addEventListener('keydown', e => this.onKeyDown(e));
      pager.prev.addEventListener('click', () => this.showPage(this.pageIndex - 1));
      pager.next.addEventListener('click', () => this.showPage(this.pageIndex + 1));
      this.showPage(0);
    }

    makeMark(modifier) {
      const mark = document.createElement('div');
      mark.className = `listing-mark ${modifier}`;
      mark.hidden = true;
      return mark;
    }

    /**
     * @param {?{program: Object, text: string, classes: Uint8Array}} view - a ToolpathProgram, the text
     *   it was parsed from and each move's display class; null for no program
     */
    setProgram(view) {
      this.view = view;
      this.lineCount = view ? view.program.lineCount : 0;
      this.current = 0;
      this.selected = 0;
      this.showPage(0);
    }

    /** The element focus returns to: the list itself, which moves between lines with the arrow keys. */
    focusTarget() {
      return this.scroller;
    }

    pageCount() {
      return Math.max(1, Math.ceil(this.lineCount / PAGE_LINES));
    }

    /** Puts a page in the list: its lines as text, each chunk laid out as it nears the view. */
    showPage(index) {
      const page = Math.min(Math.max(index, 0), this.pageCount() - 1);
      this.pageIndex = page;
      this.observer.disconnect();
      const chunks = document.createDocumentFragment();
      if (this.view) {
        const { program, text } = this.view;
        this.first = page * PAGE_LINES + 1;
        this.last = Math.min(this.lineCount, this.first + PAGE_LINES - 1);
        // Every chunk holds its text from the start, so the browser's find reaches the ones not
        // laid out yet; 500,000 lines take about 80 ms
        for (let first = this.first; first <= this.last; first += CHUNK_LINES) {
          const last = Math.min(this.last, first + CHUNK_LINES - 1);
          const chunk = document.createElement('div');
          chunk.className = 'listing-chunk';
          chunk.style.setProperty('--rows', last - first + 1);
          chunk.dataset.first = first;
          chunk.dataset.last = last;
          const start = program.lineStart[first - 1];
          let end = program.lineStart[last];
          if (end > start && text.charCodeAt(end - 1) === 10) end--;
          if (end > start && text.charCodeAt(end - 1) === 13) end--;
          let slice = text.slice(start, end);
          if (slice.indexOf('\r') !== -1) slice = slice.replace(/\r\n?/g, '\n');
          chunk.textContent = slice;
          this.observer.observe(chunk);
          chunks.append(chunk);
        }
      } else {
        this.first = 1;
        this.last = 0;
      }
      this.sheet.style.height = `${(this.last - this.first + 1) * this.rowHeight}px`;
      // Wide enough for the program's longest line number
      this.sheet.style.setProperty('--gutter', `calc(${String(Math.max(this.lineCount, 1)).length}ch + 1.25em)`);
      this.sheet.replaceChildren(this.currentMark, this.selectedMark, chunks);
      this.empty.hidden = !!this.view;
      this.scroller.scrollTop = this.scrolled = 0;
      this.placeMark(this.currentMark, this.current);
      this.placeMark(this.selectedMark, this.selected);
      this.renderPager();
    }

    /** Line numbers, class colours and comment styling, once a chunk nears the view. */
    decorate(chunk) {
      if (!this.view) return;
      const first = Number(chunk.dataset.first), last = Number(chunk.dataset.last);
      const numbers = new Array(last - first + 1);
      for (let line = first; line <= last; line++) numbers[line - first] = line;
      // Shown as generated content, which the browser's find and a copy of the text both pass by
      chunk.dataset.numbers = numbers.join('\n');
      chunk.style.backgroundImage = this.classStrip(first, last);
      this.styleComments(chunk, first, last);
    }

    /** Each line's display class as hard stops down the chunk's edge; the colours stay theme variables. */
    classStrip(first, last) {
      const P = ToolpathProgram;
      const { program, classes } = this.view;
      const none = P.CLASS.NONE;
      const h = this.rowHeight;
      const lineCol = program.line;
      const count = program.count;
      let m = P.lowerBound(lineCol, first);
      const stops = [];
      let runClass = null, runStart = first;
      const close = end => {
        if (runClass === null) return;
        const color = runClass === none ? 'transparent' : `var(--color-render3d-move-${P.MOVE_VIEW[runClass].color})`;
        stops.push(`${color} ${(runStart - first) * h}px ${(end - first) * h}px`);
      };
      for (let line = first; line <= last; line++) {
        while (m < count && lineCol[m] < line) m++;
        const cls = m < count && lineCol[m] === line ? classes[m] : none;
        if (cls === runClass) continue;
        close(line);
        runClass = cls;
        runStart = line;
      }
      close(last + 1);
      return stops.length === 1 && runClass === none ? 'none' : `linear-gradient(${stops.join(', ')})`;
    }

    /** Comments as spans in the chunk's text, which stays the same text; a chunk with none keeps its one text node. */
    styleComments(chunk, first, last) {
      const { program, text } = this.view;
      const comments = program.comments;
      // The first comment on the chunk's first line or after it, among (line, start, end) triples
      let low = 0,
        high = comments.length / 3;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (comments[mid * 3] < first) low = mid + 1;
        else high = mid;
      }
      let j = low;
      if (j * 3 >= comments.length || comments[j * 3] > last) return;
      const parts = [];
      let plain = '';
      for (let line = first; line <= last; line++) {
        const source = ToolpathProgram.lineText(program, text, line);
        const lineStart = program.lineStart[line - 1];
        let at = 0;
        for (; j * 3 < comments.length && comments[j * 3] === line; j++) {
          // The parser keeps a comment's body: its '(' or ';' sits just before, a ')' just after
          const start = comments[j * 3 + 1] - lineStart - 1;
          let end = comments[j * 3 + 2] - lineStart;
          if (source[end] === ')') end++;
          parts.push(plain + source.slice(at, start));
          plain = '';
          const span = document.createElement('span');
          span.className = 'listing-comment';
          span.textContent = source.slice(start, end);
          parts.push(span);
          at = end;
        }
        plain += source.slice(at) + (line < last ? '\n' : '');
      }
      parts.push(plain);
      chunk.replaceChildren(...parts);
    }

    placeMark(mark, line) {
      const shown = line > 0 && line >= this.first && line <= this.last;
      mark.hidden = !shown;
      if (shown) mark.style.top = `${(line - this.first) * this.rowHeight}px`;
    }

    /** Brings a line into view, its page first; a line out of view lands a third of the way down. */
    reveal(line) {
      const page = Math.floor((line - 1) / PAGE_LINES);
      if (page !== this.pageIndex) this.showPage(page);
      const top = (line - this.first) * this.rowHeight;
      const view = this.viewHeight;
      if (top >= this.scrolled && top + this.rowHeight <= this.scrolled + view) return;
      this.scrolled = Math.max(0, top - Math.floor(view / 3));
      this.scroller.scrollTop = this.scrolled;
    }

    select(line, { scroll = false } = {}) {
      this.selected = line;
      if (scroll && line > 0) this.reveal(line);
      this.placeMark(this.selectedMark, line);
    }

    /**
     * @param {number} line - the line playback stands on, 0 for none
     * @param {boolean} follow - bring it into view
     */
    setCurrent(line, follow) {
      if (line === this.current) return;
      this.current = line;
      if (follow && line > 0) this.reveal(line);
      this.placeMark(this.currentMark, line);
    }

    onClick(e) {
      // A drag that selected text was a copy, not a pick
      if (!this.view || !document.getSelection().isCollapsed) return;
      const line = this.first + Math.floor((e.clientY - this.sheet.getBoundingClientRect().top) / this.rowHeight);
      if (line >= this.first && line <= this.last) this.onSelect(line, { scroll: false });
    }

    onKeyDown(e) {
      if (!this.view) return;
      const page = Math.max(1, Math.floor(this.viewHeight / this.rowHeight) - 1);
      const from = this.selected || this.current || this.first;
      const target = { ArrowDown: from + 1, ArrowUp: from - 1, PageDown: from + page, PageUp: from - page, Home: 1, End: this.lineCount }[e.key];
      if (target === undefined) return;
      // The page's shortcuts use these keys for playback and zoom
      e.preventDefault();
      e.stopPropagation();
      this.onSelect(Math.min(Math.max(target, 1), this.lineCount), { scroll: true });
    }

    renderPager() {
      const { label, prev, next } = this.pager;
      prev.disabled = !this.view || this.pageIndex <= 0;
      next.disabled = !this.view || this.pageIndex >= this.pageCount() - 1;
      label.textContent = this.view
        ? i18n.t('panels.commands.page', { first: i18n.number(this.first), last: i18n.number(this.last), count: i18n.number(this.lineCount) })
        : '-';
    }

    /** Script-built text, worded again after a language change. */
    refreshText() {
      this.empty.textContent = i18n.t('panels.commands.empty');
      this.renderPager();
    }
  }

  window.ProgramListing = ProgramListing;
})();