/*!
 * @file        utils/zip-archive.js
 * @description Zip archives: packs export files stored, and opens dropped archives (stored and deflated members)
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
  const LOCAL_HEADER = 0x04034b50;
  const CENTRAL_HEADER = 0x02014b50;
  const END_RECORD = 0x06054b50;
  // What one archive may unpack to. Sizes are read from the directory
  // before anything inflates, so a small file that claims gigabytes (a zip
  // bomb) is refused instead of filling the tab's memory.
  const MAX_UNPACKED = 1024 * 1024 * 1024;
  // CRC-32 as ZIP defines it: reflected, polynomial 0xEDB88320.
  const CRC_TABLE = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    CRC_TABLE[n] = c;
  }

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  /**
   * An archive that cannot be opened at all, worded by messages.zip.<code>.
   * @param {string} code
   * @param {Object} [values]
   * @returns {Error}
   */
  function fail(code, values = {}) {
    return Object.assign(new Error(`[ZipArchive] ${code}`), { i18n: { key: `messages.zip.${code}`, values } });
  }

  const UTF8 = new TextDecoder();
  const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });
  const WINDOWS_1252 = new TextDecoder('windows-1252');

  /**
   * A member's path. Flag bit 11 marks UTF-8; without it the format says
   * CP437, which TextDecoder does not offer. Most tools that leave the bit
   * clear write UTF-8 anyway, so strict UTF-8 is tried first and
   * windows-1252, which decodes any byte, takes the rest. Extensions are
   * ASCII in every one of these, and the extension is what routes a file.
   * @param {Uint8Array} bytes
   * @param {boolean} utf8
   * @returns {string}
   */
  function decodePath(bytes, utf8) {
    if (utf8) return UTF8.decode(bytes);
    try {
      return UTF8_STRICT.decode(bytes);
    } catch {
      return WINDOWS_1252.decode(bytes);
    }
  }

  /**
   * A deflated member, inflated into exactly the size the directory
   * declares, so a member cannot unpack to more than it claims.
   * @param {Uint8Array} compressed
   * @param {number} size
   * @returns {Promise<?Uint8Array>} null when the data is damaged: it fails to
   *  inflate, or comes out longer or shorter than declared
   */
  async function inflate(compressed, size) {
    let inflater;
    try {
      inflater = new DecompressionStream('deflate-raw');
    } catch {
      // No DecompressionStream, or one without 'deflate-raw' (Safari before
      // 16.4, Chrome before 103): the browser cannot open deflated members.
      throw fail('unsupportedBrowser');
    }
    const reader = new Blob([compressed]).stream().pipeThrough(inflater).getReader();
    const out = new Uint8Array(size);
    let at = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (at + value.length > size) {
          await reader.cancel();
          return null;
        }
        out.set(value, at);
        at += value.length;
      }
    } catch {
      return null;
    }
    return at === size ? out : null;
  }

  const ZipArchive = {
    /**
     * Whether a file is a zip archive, by its extension as every other
     * file is routed.
     * @param {File} file
     * @returns {boolean}
     */
    isZip(file) {
      return /\.zip$/i.test(file.name);
    },

    /**
     * Packs files into one archive stored uncompressed (method 0): a valid
     * zip every unzipper opens, just no smaller than its contents. Names
     * are written as UTF-8 (flag bit 11) and must already be unique.
     * No ZIP64, so at most 65535 entries and 4 GiB in total.
     * @param {Array<{filename: string, blob: Blob}>} files
     * @returns {Promise<Blob>}
     */
    async build(files) {
      if (files.length > 0xFFFF) {
        throw new Error(`[ZipArchive] ${files.length} entries exceed the 65535 a zip without ZIP64 can hold.`);
      }
      const encoder = new TextEncoder();
      // MS-DOS timestamp: local time, 2-second resolution, years from 1980.
      const now = new Date();
      const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
      const dosDate = ((Math.max(now.getFullYear(), 1980) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
      const body = [];
      const directory = [];
      let offset = 0;
      for (const file of files) {
        const name = encoder.encode(file.filename);
        const data = new Uint8Array(await file.blob.arrayBuffer());
        const crc = crc32(data);
        const local = new DataView(new ArrayBuffer(30));
        local.setUint32(0, LOCAL_HEADER, true);
        local.setUint16(4, 10, true); // version needed: 1.0
        local.setUint16(6, 0x0800, true); // UTF-8 names
        local.setUint16(8, 0, true); // method: stored
        local.setUint16(10, dosTime, true);
        local.setUint16(12, dosDate, true);
        local.setUint32(14, crc, true);
        local.setUint32(18, data.length, true); // compressed size
        local.setUint32(22, data.length, true); // uncompressed size
        local.setUint16(26, name.length, true);
        body.push(local, name, data);
        const entry = new DataView(new ArrayBuffer(46));
        entry.setUint32(0, CENTRAL_HEADER, true);
        entry.setUint16(4, 20, true); // made by: spec 2.0, MS-DOS
        entry.setUint16(6, 10, true);
        entry.setUint16(8, 0x0800, true);
        entry.setUint16(10, 0, true);
        entry.setUint16(12, dosTime, true);
        entry.setUint16(14, dosDate, true);
        entry.setUint32(16, crc, true);
        entry.setUint32(20, data.length, true);
        entry.setUint32(24, data.length, true);
        entry.setUint16(28, name.length, true);
        entry.setUint32(42, offset, true); // where this file's local header starts
        directory.push(entry, name);
        offset += 30 + name.length + data.length;
      }
      const directorySize = directory.reduce((sum, part) => sum + part.byteLength, 0);
      if (offset + directorySize > 0xFFFFFFFF) throw new Error('[ZipArchive] Archive exceeds 4 GiB, which needs ZIP64.');
      const end = new DataView(new ArrayBuffer(22));
      end.setUint32(0, END_RECORD, true);
      end.setUint16(8, files.length, true); // entries on this disk
      end.setUint16(10, files.length, true); // entries in total
      end.setUint32(12, directorySize, true);
      end.setUint32(16, offset, true); // where the central directory starts
      return new Blob([...body, ...directory, end], { type: 'application/zip' });
    },

    /**
     * Opens an archive into one File per member, named by its base name:
     * a dropped folder flattens the same way (UIControls.filesFromDrop).
     * Folders, macOS resource forks (__MACOSX/) and hidden files are passed
     * over, as a folder drop passes them. A member that cannot be read is
     * skipped with its reason and the rest still open; an archive that
     * cannot be read at all throws an Error carrying .i18n.
     * The central directory is the authority for every member: archives
     * written by streaming tools (flag bit 3) leave the sizes and CRC in
     * their local headers at zero.
     * @param {Blob} archive
     * @returns {Promise<{files: File[], skipped: Array<{name: string, reason: Object}>}>}
     *  name is the member's path in the archive; reason a { key, values } descriptor
     */
    async read(archive) {
      const bytes = new Uint8Array(await archive.arrayBuffer());
      const view = new DataView(bytes.buffer);
      // The end record is the last 22 bytes before a comment of up to 64 KiB.
      // Its comment length must reach exactly to the end of the file, or the
      // signature is a chance match inside the comment.
      let end = -1;
      for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xFFFF); i--) {
        if (view.getUint32(i, true) === END_RECORD && i + 22 + view.getUint16(i + 20, true) === bytes.length) {
          end = i;
          break;
        }
      }
      if (end < 0) throw fail('notArchive');
      const count = view.getUint16(end + 10, true);
      const directorySize = view.getUint32(end + 12, true);
      const directoryOffset = view.getUint32(end + 16, true);
      const multiDisk = view.getUint16(end + 4, true) !== 0 || view.getUint16(end + 6, true) !== 0
        || view.getUint16(end + 8, true) !== count;
      const zip64 = count === 0xFFFF || directorySize === 0xFFFFFFFF || directoryOffset === 0xFFFFFFFF;
      if (multiDisk || zip64) throw fail('unsupportedFormat');
      // Offsets count from the start of the archive, which data written
      // ahead of it (a self-extractor stub) moves: the directory ends where
      // the end record starts.
      const base = end - directorySize - directoryOffset;
      if (base < 0) throw fail('damaged');

      const entries = [];
      let declared = 0;
      let at = base + directoryOffset;
      for (let k = 0; k < count; k++) {
        if (at + 46 > end || view.getUint32(at, true) !== CENTRAL_HEADER) throw fail('damaged');
        const flags = view.getUint16(at + 8, true);
        const pathEnd = at + 46 + view.getUint16(at + 28, true);
        if (pathEnd > end) throw fail('damaged');
        const entry = {
          path: decodePath(bytes.subarray(at + 46, pathEnd), (flags & 0x0800) !== 0).replace(/\\/g, '/'),
          flags,
          method: view.getUint16(at + 10, true),
          crc: view.getUint32(at + 16, true),
          compressedSize: view.getUint32(at + 20, true),
          size: view.getUint32(at + 24, true),
          header: view.getUint32(at + 42, true)
        };
        at = pathEnd + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
        entry.name = entry.path.slice(entry.path.lastIndexOf('/') + 1);
        if (!entry.name || entry.name.startsWith('.') || /(^|\/)__MACOSX\//.test(entry.path)) continue;
        if (entry.compressedSize === 0xFFFFFFFF || entry.size === 0xFFFFFFFF || entry.header === 0xFFFFFFFF) {
          throw fail('unsupportedFormat');
        }
        entry.header += base;
        declared += entry.size;
        entries.push(entry);
      }
      if (declared > MAX_UNPACKED) throw fail('tooLarge', { max: MAX_UNPACKED / (1024 * 1024) });

      const files = [];
      const skipped = [];
      const skip = (entry, code, values = {}) => {
        skipped.push({ name: entry.path, reason: { key: `messages.zip.${code}`, values } });
      };
      for (const entry of entries) {
        if (entry.flags & 0x0001) {
          skip(entry, 'encrypted');
          continue;
        }
        if (entry.method !== 0 && entry.method !== 8) {
          skip(entry, 'unsupportedMethod', { method: entry.method });
          continue;
        }
        const h = entry.header;
        const start = h + 30 > end || view.getUint32(h, true) !== LOCAL_HEADER
          ? -1
          : h + 30 + view.getUint16(h + 26, true) + view.getUint16(h + 28, true);
        let data = null;
        if (start >= 0 && start + entry.compressedSize <= end) {
          const compressed = bytes.subarray(start, start + entry.compressedSize);
          if (entry.method === 8) data = await inflate(compressed, entry.size);
          else if (entry.compressedSize === entry.size) data = compressed;
        }
        if (!data || crc32(data) !== entry.crc) {
          skip(entry, 'damaged');
          continue;
        }
        // File copies the bytes, so a stored member does not hold the
        // whole archive's buffer alive.
        files.push(new File([data], entry.name));
      }
      if (files.length === 0 && skipped.length === 0) throw fail('empty');
      return { files, skipped };
    }
  };

  ROOT.ZipArchive = ZipArchive;
})();