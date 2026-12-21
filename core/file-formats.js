/*!
 * @file        core/file-formats.js
 * @description File formats - the one registry every app routes incoming files through: each format's extensions and a sniff of its content, registered by the parser that reads it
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
  // Bytes a sniff reads from the head of a file, unless its format asks for more
  const SNIFF_BYTES = 4096;
  const formats = new Map();

  /** The lower-case extension of a file name with its dot, or ''. */
  const extensionOf = name => {
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot).toLowerCase() : '';
  };

  /**
   * Which format a file is, among the ones an app takes. DOM-free: a File
   * or a Blob with a name is all it reads, so a worker can route too.
   *
   * A format: {id, extensions, sniff?, sniffBytes?, read}. sniff(head)
   * scores the start of a file, as text, from 0 (not this format) to 1;
   * read says how the app hands the file to its parser: 'text' or
   * 'binary'.
   */
  const FileFormats = {
    extensionOf,

    /** @param {{id: string, extensions: string[], sniff?: Function, sniffBytes?: number, read: string}} format */
    register(format) {
      formats.set(format.id, {
        ...format,
        extensions: format.extensions.map(extension => extension.toLowerCase())
      });
    },

    /** @returns {?Object} the format registered as id */
    get(id) {
      return formats.get(id) ?? null;
    },

    /**
     * The format a file is, among `accepted`: the one whose extensions name
     * it, when one does; else the best sniff among those that name it, or
     * among all of them when none does. Null when nothing claims it.
     * @param {File|Blob} file
     * @param {string[]} accepted - format ids
     * @returns {Promise<?string>} a format id
     */
    async identify(file, accepted) {
      const known = accepted.map(id => formats.get(id)).filter(Boolean);
      const extension = extensionOf(file.name ?? '');
      const named = known.filter(format => format.extensions.includes(extension));
      if (named.length === 1) return named[0].id;
      const candidates = (named.length > 0 ? named : known).filter(format => format.sniff);
      if (candidates.length === 0) return null;
      const bytes = Math.max(...candidates.map(format => format.sniffBytes ?? SNIFF_BYTES));
      let head;
      try {
        head = await file.slice(0, bytes).text();
      } catch {
        return null;
      }
      let best = null, bestScore = 0;
      for (const format of candidates) {
        const score = format.sniff(head);
        if (score > bestScore) {
          best = format;
          bestScore = score;
        }
      }
      return best?.id ?? null;
    },

    /**
     * The extensions of the formats in `accepted`, for a file picker's
     * accept list and a drop zone's line of file types.
     * @param {string[]} accepted - format ids
     * @returns {string[]}
     */
    accept(accepted) {
      const extensions = new Set();
      for (const id of accepted) {
        for (const extension of formats.get(id)?.extensions ?? []) extensions.add(extension);
      }
      return [...extensions];
    }
  };

  ROOT.FileFormats = FileFormats;
})();