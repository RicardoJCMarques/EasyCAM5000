/*!
 * @file        .github/scripts/build.js
 * @description Production build script - CSS inlining, JSON embedding, JS bundling
 * @author      Eltryus - Ricardo Marques
 * @copyright   2025-2026 Eltryus - Ricardo Marques
 * @see         {@link https://github.com/RicardoJCMarques/EasyCAM5000}
 *
 * SPDX-FileCopyrightText: 2025-2026 Eltryus - Ricardo Marques
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

// ────────────────────────────────────────────────────────────────────────
// CONFIGURATION
// ────────────────────────────────────────────────────────────────────────

const CONFIG = {
  // Define your app entry points here
  apps: [
    {
      name: 'EasyTrace5000',
      html: 'easytrace5000/index.html',
      jsBundle: 'easytrace5000/easytrace5000.js'
    },
    {
      name: 'EasyShape5000',
      html: 'easyshape5000/index.html',
      jsBundle: 'easyshape5000/easyshape5000.js'
    },
    {
      name: 'EasyView5000',
      html: 'easyview5000/index.html',
      jsBundle: 'easyview5000/easyview5000.js'
    },
    {
      name: 'I18nComparator',
      html: 'language/comparator/index.html',
      jsBundle: 'language/comparator/comparator.js'
    }
  ],

  // Classic workers bundled by inlining their importScripts() dependencies
  workers: [
    { entry: 'geometry/field-worker.js', label: 'Field Worker' },
    { entry: 'simulation/simulation-worker.js', label: 'Simulation Worker' },
    { entry: 'simulation/simulation-carver.js', label: 'Simulation Carver' }
  ],

  // Files/folders to exclude from dist
  excludePatterns: [
    '.git',
    '.github',
    '.gitignore',
    'NOTICE',
    'node_modules',
    'dist',
    'scripts',
    '*.md',
    'CITATION.cff',
    '.DS_Store',
    'extras',
    'fiveserver.config.js',
    'project.config.js',
    'context-gen.js',
    'PROJECT_CONTEXT_easycam5000.txt',
    'file-bundle.js',
    'FILE_BUNDLE_easycam5000.txt',
    'package.json',
    'package-lock.json',
    // Default theme is inlined via css/theme.css; ThemeLoader never fetches dark.json
    'dark.json',
    // WIP / unreached files
    'geometry-offsetter-analytic.js',
    'geometry-utils-brep.js',
    'shape-pattern-handler.js',
    'parser-gcode-interpreter.js',
    'parser-obj.js',
    'parser-step.js'
  ],

  // ESM 3D preview stack. esbuild bundles the entry point plus every
  // renderer3d-* sibling AND the vendored three files into one module at
  // the SAME path, so the dynamic import specifier never changes and the
  // importmap becomes unnecessary in dist.
  renderer3d: {
    dir: 'renderer3d',
    entry: 'renderer3d/renderer3d-core.js',
    alias: {
      'three': 'renderer3d/three.core.min.js',
      'three/webgpu': 'renderer3d/three.webgpu.min.js',
      'three/tsl': 'renderer3d/three.tsl.min.js'
    }
  },

  // Bundled into the apps, and still loaded on their own by other pages:
  // the docs and landing page (theme loader)
  preserveFiles: [
    'themes/theme-loader.js'
  ],

  // Embedded assets
  embedLanguage: 'language/en.json',
  embedTools: 'tools/tools.json',

  // Profiles to inject directly into the JS controllers
  appProfiles: [
    { path: 'ui/profile-trace.json', target: 'easytrace5000/cam-easytrace5000.js', varName: 'EMBEDDED_PROFILE_TRACE' },
    { path: 'ui/profile-shape.json', target: 'easyshape5000/cam-easyshape5000.js', varName: 'EMBEDDED_PROFILE_SHAPE' },
    { path: 'ui/profile-view.json', target: 'easyview5000/cam-easyview5000.js', varName: 'EMBEDDED_PROFILE_VIEW' }
  ],

  // Shipped setups and laser profiles, embedded in core/cam-controller.js keyed by id.
  // `listed` names the CAMConfig.constants list the app loads them by.
  embedDeviceLists: [
    { dir: 'export/processors', varName: 'EMBEDDED_SETUPS', listed: 'setups' },
    { dir: 'export/profiles', varName: 'EMBEDDED_LASER_PROFILES', listed: 'laserProfiles' }
  ],

  embedFileValidation: 'core/file-validation.json'
};

// ────────────────────────────────────────────────────────────────────────====
// UTILITY FUNCTIONS
// ────────────────────────────────────────────────────────────────────────====

let esbuildCache = null;

function getEsbuild() {
  if (esbuildCache) return esbuildCache;
  try {
    esbuildCache = require('esbuild');
    return esbuildCache;
  } catch {
    throw new Error('Build needs esbuild:\n  npm install esbuild --no-save');
  }
}

function stripComments(content, fileType, keep = false) {
  // Remove comment new lines
  content = content.replace(/\r\n?/g, '\n');
  if (keep) return content.trim();
  if (fileType === 'js') return getEsbuild().transformSync(content, { loader: 'js', legalComments: 'none' }).code.trim();
  // Remove block comments (/* ... */) - works for both JS and CSS
  content = content.replace(/\/\*[\s\S]*?\*\//g, '');
  // Remove excessive blank lines (more than 2 consecutive)
  content = content.replace(/\n{3,}/g, '\n\n');
  return content.trim();
}

function log(msg) {
  console.log(`[build] ${msg}`);
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function copyRecursive(src, dest, excludes = []) {
  if (!fs.existsSync(src)) return;
  const basename = path.basename(src);
  // Check exclusions before stat
  for (const pattern of excludes) {
    if (pattern.startsWith('*')) {
      if (basename.endsWith(pattern.slice(1))) return;
    } else if (basename === pattern) {
      return;
    }
  }
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    ensureDir(dest);
    for (const child of fs.readdirSync(src)) {
      copyRecursive(path.join(src, child), path.join(dest, child), excludes);
    }
  } else {
    fs.copyFileSync(src, dest);
  }
}

function readFile(filepath) {
  return fs.existsSync(filepath) ? fs.readFileSync(filepath, 'utf8') : '';
}

function writeFile(filepath, content) {
  ensureDir(path.dirname(filepath));
  fs.writeFileSync(filepath, content);
}

/**
 * Every embed step rewrites a module with a regex and then DELETES the file
 * it embedded. A regex that stops matching is invisible: the rewrite no-ops,
 * the input is removed anyway, and dist ships a module that fetches a 404 -
 * or, for a profile, an app that cannot start. Nothing may delete an input it
 * has not proved it consumed.
 */
function mustReplace(content, pattern, replacement, what) {
  const out = content.replace(pattern, replacement);
  if (out === content) {
    throw new Error(`${what}: pattern did not match - refusing to delete the source it embeds`);
  }
  return out;
}

/** Where every embed goes: the head of the module's IIFE. */
const IIFE_HEAD = /\(function\(\)\s*\{\s*'use strict';/;

/**
 * A JSON file without its _ keys, the notes for authors no app reads: at
 * the top level, or at every depth.
 */
function withoutNotes(value, deep = false) {
  if (Array.isArray(value)) return deep ? value.map(item => withoutNotes(item, true)) : value;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !key.startsWith('_'))
    .map(([key, item]) => [key, deep ? withoutNotes(item, true) : item]));
}

function deleteFile(filepath) {
  if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
}

function deleteDir(dirpath) {
  if (fs.existsSync(dirpath)) fs.rmSync(dirpath, { recursive: true, force: true });
}

// Deterministic build id. A wall-clock timestamp in every banner changes the
// content hash of every bundled artifact on every run, so the FTP deploy
// re-uploads both app bundles, the worker and every HTML file even when
// nothing changed. The commit is the only thing that should move the bytes.
const BUILD_ID = (() => {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA.slice(0, 7);
  try {
    return require('child_process')
      .execFileSync('git', ['rev-parse', '--short', 'HEAD'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim();
  } catch { return 'local'; }
})();

function buildHeader(title, subtitle, format = 'js') {
  const YEARS  = '2025-2026';
  const HOLDER = 'Eltryus - Ricardo Marques';
  const REPO   = 'https://github.com/RicardoJCMarques/EasyCAM5000';
  const heading = subtitle ? `${title} - ${subtitle}` : title;
  const timestamp = BUILD_ID;
  if (format === 'html') {
    return `<!--!
${heading}
Copyright (C) ${YEARS} ${HOLDER}
SPDX-License-Identifier: AGPL-3.0-or-later
Source: ${REPO}
Build: ${timestamp}
-->`;
  }
  return `/*!
* ${heading}
* Copyright (C) ${YEARS} ${HOLDER}
* SPDX-License-Identifier: AGPL-3.0-or-later
* Source: ${REPO}
* Build: ${timestamp}
*/\n\n`;
}

// ────────────────────────────────────────────────────────────────────────====
// BUILD STEPS
// ────────────────────────────────────────────────────────────────────────====

class Builder {
  constructor(srcDir, distDir, options = {}) {
    this.srcDir = path.resolve(srcDir);
    this.distDir = path.resolve(distDir);
    this.keepComments = options.keepComments === true;
    this.minifyMode = options.minifyMode || 'full';
    // The regex comment stripper cannot tell a comment from a '/*' inside
    // a string or regex literal. Under --minify terser removes comments
    // with a real tokenizer immediately afterwards, so running the regex
    // first takes that risk for no benefit. Only a plain dist needs it.
    this.keepJsComments = this.keepComments || options.willMinify === true;
    this.stats = { css: 0, js: 0, html: 0 };
    this.processedFiles = new Set();
  }

  /**
   * Every HTML in dist that is not an app entry. Hardcoding this list means
   * a new page keeps <link>s to stylesheets cleanup has already deleted:
   * an unstyled page in production and no build step that notices.
   */
  docPages() {
    const appHtml = new Set(CONFIG.apps.map(a => path.join(this.distDir, a.html)));
    const out = [];
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const item of fs.readdirSync(dir)) {
        const p = path.join(dir, item);
        if (fs.statSync(p).isDirectory()) walk(p);
        else if (p.toLowerCase().endsWith('.html') && !appHtml.has(p)) out.push(p);
      }
    };
    walk(this.distDir);
    return out;
  }

  /** Bundle markers name files by repo path, not by the <script src> path. */
  repoPath(absPath) {
    return path.relative(this.distDir, absPath).split(path.sep).join('/');
  }

  run() {
    log(`Source: ${this.srcDir}`);
    log(`Output: ${this.distDir}`);
    this.cleanDist();
    this.copySource();
    this.config = this.readConfig();
    // Assets to embed
    this.embedLanguageJSON();
    this.embedToolsJSON();
    this.embedDeviceLists();
    this.embedFileValidation();
    this.embedAppProfiles();
    this.embedIconSprite();
    this.embedComparatorMeta();
    this.processApps();
    this.bundleWorkers();
    this.bundleRenderer3D();
    this.processDocPages();
    this.cleanup();
    this.verify();
    this.printStats();
  }

  cleanDist() {
    log('Cleaning dist folder...');
    deleteDir(this.distDir);
    ensureDir(this.distDir);
  }

  copySource() {
    log('Copying source files...');
    copyRecursive(this.srcDir, this.distDir, CONFIG.excludePatterns);
  }

  /**
   * CAMConfig as the apps see it, read from config.js: the embeds check
   * the lists it holds against the files they ship.
   */
  readConfig() {
    const context = vm.createContext({});
    context.self = context;
    vm.runInContext(readFile(path.join(this.srcDir, 'config.js')), context, { filename: 'config.js' });
    if (!context.CAMConfig?.constants) throw new Error('readConfig: config.js set no CAMConfig.constants');
    return context.CAMConfig;
  }

  /**
   * Writes `data` as a constant at the head of a module's IIFE, where the
   * module looks for it (typeof EMBEDDED_* !== 'undefined'), or as a
   * window global.
   * @param {string} target - the module, relative to dist
   * @param {string} name - the constant, or window.<name>
   * @param {*} data
   * @param {string} note - what the BUILD comment above it says
   */
  embedInto(target, name, data, note) {
    const file = path.join(this.distDir, target);
    if (!fs.existsSync(file)) throw new Error(`embed ${name}: ${target} missing in dist`);
    const declaration = name.startsWith('window.') ? name : `const ${name}`;
    const embedCode = `\n    // BUILD: ${note}\n    ${declaration} = ${JSON.stringify(data)};\n`;
    // A function, not a string: a JSON value may hold $& or $' (a start
    // code, a rule's pattern), which a replacement string reads as a pattern.
    writeFile(file, mustReplace(readFile(file), IIFE_HEAD, () => `(function() {\n    'use strict';${embedCode}`, `embed/${name}`));
  }

  embedLanguageJSON() {
    log('Embedding language/en.json into language-manager.js...');
    const langDir = path.join(this.distDir, 'language');
    const langPath = path.join(this.distDir, CONFIG.embedLanguage);
    if (!fs.existsSync(langPath)) throw new Error(`embedLanguage: ${CONFIG.embedLanguage} missing in dist`);
    // Every pack ships without translator notes (_schema, _projectInfo).
    // meta.locale must name the file: LanguageManager fetches
    // language/<locale>.json and reads meta.dir and meta.fallback.
    const readPack = file => {
      const pack = JSON.parse(readFile(path.join(langDir, file)));
      const locale = path.basename(file, '.json');
      if (pack.meta?.locale !== locale) {
        throw new Error(`embedLanguage: language/${file} has meta.locale '${pack.meta?.locale}', expected '${locale}'`);
      }
      return withoutNotes(pack);
    };
    const payload = readPack(path.basename(CONFIG.embedLanguage));
    if (!Object.keys(payload).some(k => k !== 'meta')) {
      throw new Error(`embedLanguage: ${CONFIG.embedLanguage} has no strings - schema changed?`);
    }
    this.embedInto('language/language-manager.js', 'EMBEDDED_LANGUAGE', payload, 'Embedded English pack');
    log(`  Embedded ${CONFIG.embedLanguage} (${Object.keys(payload).length} sections)`);

     // Every pack also ships as a file, English included: the apps fetch a
    // translation when it is chosen, and the comparator reads them all.
    const files = fs.readdirSync(langDir).filter(f => f.endsWith('.json'));
    const packFiles = [];
    for (const file of files) {
      if (file.endsWith('.diff.json') || file.endsWith('.llm-todo.json')) {
        deleteFile(path.join(langDir, file));
        continue;
      }
      packFiles.push(file);
    }
    const unshipped = Object.keys(this.config.constants.languages).filter(locale => locale !== 'en' && !packFiles.includes(`${locale}.json`));
    if (unshipped.length > 0) {
      throw new Error(`embedLanguage: no language/<locale>.json for ${unshipped.join(', ')}, which CAMConfig.constants.languages lists`);
    }
    for (const file of packFiles) {
      writeFile(path.join(langDir, file), JSON.stringify(readPack(file)));
      log(`  Shipped language/${file}`);
    }
  }

  readGitCommits(relPath, limit = 10) {
    try {
      const out = execFileSync(
        'git',
        ['log', '--follow', '-n', String(limit), '--name-only', '--format=%x1e%H%x1f%cs%x1f%s', '--', relPath],
        { cwd: this.srcDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      );
      return out
        .split('\x1e')
        .map(chunk => chunk.trim())
        .filter(Boolean)
        .map(chunk => {
          const lines = chunk.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
          const [sha = '', date = '', subject = ''] = (lines[0] || '').split('\x1f');
          const commitPath = lines.length > 1 ? lines[lines.length - 1] : '';
          const entry = { sha, date, subject };
          if (commitPath && commitPath !== relPath && !commitPath.includes('\x1f')) {
            entry.path = commitPath;
          }
          return entry;
        })
        .filter(entry => entry.sha);
    } catch {
      return [];
    }
  }

  embedComparatorMeta() {
    log('Embedding language history, review tracking and translator notes into comparator-sources.js...');
    const COMMIT_LIMIT = 10;
    const srcLangDir = path.join(this.srcDir, 'language');
    const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    const english = JSON.parse(readFile(path.join(srcLangDir, 'en.json')));
    const enCommits = this.readGitCommits('language/en.json', COMMIT_LIMIT);
    const packFiles = fs.readdirSync(srcLangDir)
      .filter(f => (
        f.endsWith('.json')
        && f !== 'en.json'
        && !f.endsWith('.diff.json')
        && !f.endsWith('.llm-todo.json')
      ))
      .sort();

    // The deployed packs lose _tracking with the other _ keys; the comparator reads it from here
    const packMeta = {};
    for (const file of packFiles) {
      const locale = path.basename(file, '.json');
      const tracking = JSON.parse(readFile(path.join(srcLangDir, file)))._tracking;
      packMeta[locale] = {
        listed: Object.hasOwn(this.config.constants.languages, locale),
        commits: this.readGitCommits(`language/${file}`, COMMIT_LIMIT),
        tracking: isObject(tracking) && (isObject(tracking.tree) || isObject(tracking.src))
          ? { tree: isObject(tracking.tree) ? tracking.tree : {}, src: isObject(tracking.src) ? tracking.src : {} }
          : null
      };
    }

    const target = 'language/comparator/comparator-sources.js';
    this.embedInto(target, 'EMBEDDED_EN_COMMITS', enCommits, 'Embedded recent en.json commits');
    this.embedInto(target, 'EMBEDDED_PACK_META', packMeta, 'Embedded per-pack listing, commits and _tracking');
    // LLM batches carry en.json's translator notes, which the deployed en.json lacks
    this.embedInto(target, 'EMBEDDED_EN_SCHEMA', isObject(english._schema) ? english._schema : null, 'Embedded en.json _schema');
    log(`  Embedded ${enCommits.length} en.json commit(s), ${Object.keys(packMeta).length} pack entry/entries and the translator notes`);
  }

  embedToolsJSON() {
    log('Embedding tools.json into tool-library.js...');
    const toolsPath = path.join(this.distDir, CONFIG.embedTools);
    if (!fs.existsSync(toolsPath)) throw new Error(`embedTools: ${CONFIG.embedTools} missing in dist`);
    // _projectInfo and _schema are notes for library authors; the app never reads them.
    this.embedInto('tools/tool-library.js', 'EMBEDDED_TOOLS', withoutNotes(JSON.parse(readFile(toolsPath))), 'Embedded default tools');
    deleteFile(toolsPath);
    log('  Embedded and removed tools.json');
  }

  embedDeviceLists() {
    log('Embedding setups and laser profiles into cam-controller.js...');
    const consumed = [];
    for (const { dir, varName, listed } of CONFIG.embedDeviceLists) {
      const abs = path.join(this.distDir, dir);
      const files = fs.existsSync(abs) ? fs.readdirSync(abs).filter(f => f.endsWith('.json')) : [];
      if (files.length === 0) throw new Error(`embedDeviceLists: no JSON in ${dir}`);
      const ids = this.config.constants[listed];
      const byId = {};
      const unlisted = [];
      for (const file of files) {
        const filePath = path.join(abs, file);
        const data = JSON.parse(readFile(filePath));
        if (data.id !== path.basename(file, '.json')) throw new Error(`embedDeviceLists: ${dir}/${file} has id '${data.id}'`);
        consumed.push(filePath);
        if (!ids.includes(data.id)) {
          unlisted.push(data.id);
          continue;
        }
        // _projectInfo, _readme and _notes are for authors; the app never reads them.
        byId[data.id] = withoutNotes(data);
      }
      // CamController loads every listed id from this table and cannot start without one.
      const missing = ids.filter(id => !Object.hasOwn(byId, id));
      if (missing.length > 0) throw new Error(`embedDeviceLists: CAMConfig.constants.${listed} lists ${missing.join(', ')}, not in ${dir}`);
      if (unlisted.length > 0) log(`  Not in CAMConfig.constants.${listed}, skipped and removed from dist: ${unlisted.join(', ')}`);
      this.embedInto('core/cam-controller.js', varName, byId, `Embedded ${dir}, keyed by id`);
    }
    for (const file of consumed) {
      deleteFile(file);
    }
    log(`  Embedded and removed ${consumed.length} setup and laser profile files`);
  }

  embedFileValidation() {
    log('Embedding file-validation.json into custom-files.js...');
    const rulesPath = path.join(this.distDir, CONFIG.embedFileValidation);
    if (!fs.existsSync(rulesPath)) throw new Error(`embedFileValidation: ${CONFIG.embedFileValidation} missing in dist`);
    // _ keys, at every depth, are notes for authors and the docs page; the app never reads them.
    this.embedInto('core/custom-files.js', 'EMBEDDED_FILE_VALIDATION', withoutNotes(JSON.parse(readFile(rulesPath)), true), 'Embedded custom file rules');
    deleteFile(rulesPath);
    log(`  Embedded and removed ${CONFIG.embedFileValidation}`);
  }

  embedAppProfiles() {
    log('Embedding app profiles into controllers...');
    for (const profile of CONFIG.appProfiles) {
      const profilePath = path.join(this.distDir, profile.path);
      if (!fs.existsSync(profilePath)) throw new Error(`appProfiles: ${profile.path} missing in dist`);
      // Profiles carry _ notes at every depth (_comment beside a key).
      const data = withoutNotes(JSON.parse(readFile(profilePath)), true);
      const appDir = path.dirname(path.join(this.distDir, profile.target));
      for (const example of Object.values(data.examples || {})) {
        for (const rel of Object.values(example.files || {})) {
          if (!fs.existsSync(path.resolve(appDir, rel))) throw new Error(`appProfiles: ${profile.path} references missing example ${rel}`);
        }
      }
      this.embedInto(profile.target, `window.${profile.varName}`, data, 'Embedded App Profile');
      deleteFile(profilePath);
      log(`  Embedded and removed ${profile.path}`);
    }
  }

  extractDependencies(htmlContent, htmlFilePath) {
    const css = [];
    const js = [];
    const htmlDir = path.dirname(htmlFilePath);
    // Map out every <!-- ... --> span so tags inside comments can be ignored
    const commentRanges = [];
    const commentRegex = /<!--[\s\S]*?-->/g;
    let c;
    while ((c = commentRegex.exec(htmlContent)) !== null) {
      commentRanges.push([c.index, c.index + c[0].length]);
    }
    const isCommented = (idx) => commentRanges.some(([s, e]) => idx >= s && idx < e);
    const cssRegex = /<link[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*>/gi;
    let match;
    while ((match = cssRegex.exec(htmlContent)) !== null) {
      if (isCommented(match.index)) continue;
      css.push({ tag: match[0], relPath: match[1], absPath: path.resolve(htmlDir, match[1]) });
    }
    const jsRegex = /<script[^>]*src=["']([^"']+)["'][^>]*><\/script>/gi;
    while ((match = jsRegex.exec(htmlContent)) !== null) {
      if (isCommented(match.index)) continue;
      js.push({ tag: match[0], relPath: match[1], absPath: path.resolve(htmlDir, match[1]) });
    }
    return { css, js };
  }

  embedIconSprite() {
    log('Embedding icon sprite into HTML files...');
    const iconsDir = path.join(this.srcDir, 'images', 'icons');
    if (!fs.existsSync(iconsDir)) {
      log('  Warning: images/icons/ not found, skipping');
      return;
    }
    const symbols = [];
    const iconFiles = fs.readdirSync(iconsDir).filter(f => f.startsWith('icon-') && f.endsWith('.svg')).sort();
    for (const file of iconFiles) {
      const content = readFile(path.join(iconsDir, file));
      const id = file.replace('.svg', '');
      const vbMatch = content.match(/viewBox=["']([^"']+)["']/);
      const viewBox = vbMatch ? vbMatch[1] : '0 0 24 24';
      const svgTagMatch = content.match(/<svg([^>]*)>/i);
      let gAttrs = '';
      const allowedAttrs = ['fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin']
      if (svgTagMatch) {
        allowedAttrs.forEach(attr => {
          const attrMatch = svgTagMatch[1].match(new RegExp(`${attr}=["']([^"']+)["']`, 'i'));
          if (attrMatch) gAttrs += ` ${attr}="${attrMatch[1]}"`;
        });
      }
      if (!gAttrs.includes('fill=')) gAttrs += ' fill="none"';
      if (!gAttrs.includes('stroke=')) gAttrs += ' stroke="currentColor"';
      if (!gAttrs.includes('stroke-width=')) gAttrs += ' stroke-width="2"';
      if (!gAttrs.includes('stroke-linecap=')) gAttrs += ' stroke-linecap="round"';
      if (!gAttrs.includes('stroke-linejoin=')) gAttrs += ' stroke-linejoin="round"';
      const innerMatch = content.match(/<svg[^>]*>([\s\S]*)<\/svg>/i);
      if (!innerMatch) continue;
      const inner = innerMatch[1].trim();
      symbols.push(`  <symbol id="${id}" viewBox="${viewBox}">\n    <g${gAttrs}>\n      ${inner}\n    </g>\n  </symbol>`);
    }
    if (symbols.length === 0) {
      log('  Warning: No icon SVGs found');
      return;
    }
    const spriteBlock = `<svg id="cam-icon-sprite" aria-hidden="true" style="position: absolute; width: 0; height: 0; visibility: hidden;">\n${symbols.join('\n')}\n</svg>`;
    // Remove sprite fetch call cleanly, accounting for nested parentheses inside .catch(...)
    const fetchScriptRegex = /[ \t]*(?:\/\/[^\r\n]*\r?\n[ \t]*)?fetch\(["'][^"']*images\/icons\/sprite\.svg["']\)[\s\S]*?\.catch\((?:[^()]|\([^()]*\))*\)\s*;?\r?\n?/g;
    // Inject into each app HTML
    const htmlTargets = [
      ...CONFIG.apps.map(app => path.join(this.distDir, app.html)),
      ...this.docPages()
    ];

    for (const htmlPath of htmlTargets) {
      if (!fs.existsSync(htmlPath)) continue;
      let html = readFile(htmlPath);
      if (!html.includes('cam-icon') && !html.includes('sprite.svg')) continue;
      // Inject sprite directly after <body> tag (supports attributes)
      html = html.replace(/<body\b[^>]*>/i, match => `${match}\n${spriteBlock}`);
      // Strip the inline fetch script
      html = html.replace(fetchScriptRegex, '');
      writeFile(htmlPath, html);
    }
    log(`  Embedded ${symbols.length} icons as inline sprite`);
  }

  /**
   * Inline each classic worker's importScripts() dependencies into a
   * self-contained script at the worker's own path.
   */
  bundleWorkers() {
    log('Bundling classic workers...');
    const importPattern = /^[ \t]*importScripts\s*\(([\s\S]*?)\)\s*;?/m;
    for (const { entry, label } of CONFIG.workers) {
      const workerPath = path.join(this.distDir, entry);
      if (!fs.existsSync(workerPath)) throw new Error(`bundleWorkers: ${entry} not found in dist`);
      const workerDir = path.dirname(workerPath);
      let worker = stripComments(readFile(workerPath), 'js', this.keepJsComments);
      const m = worker.match(importPattern);
      if (!m) throw new Error(`bundleWorkers: ${entry} has no importScripts() call`);
      // Strip line and block comments before extracting dependency file paths
      const cleanScriptArgs = m[1].replace(/\/\/[^\r\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
      const deps = [...cleanScriptArgs.matchAll(/['"]([^'"]+)['"]/g)].map(x => x[1]);
      let inlinedBundle = '/* importScripts inlined by build */\n';
      for (const dep of deps) {
        const p = path.resolve(workerDir, dep);
        if (!fs.existsSync(p)) throw new Error(`${entry} importScripts dep not found in dist: ${dep}`);
        this.processedFiles.add(p);
        inlinedBundle += `\n/*! --- ${this.repoPath(p)} --- */\n${stripComments(readFile(p), 'js', this.keepJsComments)}\n`;
      }

      worker = mustReplace(worker, importPattern, () => inlinedBundle, `worker/${entry}`);
      writeFile(workerPath, buildHeader(label, 'Bundled', 'js') + worker);
      log(`  Bundled ${entry} (${deps.length} deps inlined)`);
    }
  }

  processApps() {
    log('Processing application entry points...');
    for (const app of CONFIG.apps) {
      const htmlPath = path.join(this.distDir, app.html);
      if (!fs.existsSync(htmlPath)) throw new Error(`App entry point not found in dist: ${app.html}`);
      let htmlContent = readFile(htmlPath).replace(/\0/g, '');
      // Strip the main header
      htmlContent = htmlContent.replace(/\s*<!--![\s\S]*?-->/g, '');
      // Strip <!-- AppName ... --> blocks (GPL prose)
      htmlContent = htmlContent.replace(/\s*<!--\s*Easy(?:Trace|Shape|View)5000[\s\S]*?-->/g, '');
      // Inject the new compact deployment header
      const htmlHeader = buildHeader(app.name, 'Main Workspace', 'html');
      if (htmlContent.match(/<!DOCTYPE[^>]*>/i)) htmlContent = htmlContent.replace(/(<!DOCTYPE[^>]*>)/i, `$1\n${htmlHeader}\n`);
      else htmlContent = htmlHeader + '\n' + htmlContent; // Fallback
      const deps = this.extractDependencies(htmlContent, htmlPath);
      let cssContents = buildHeader(app.name, 'Bundled Styles', 'css');
      for (const item of deps.css) {
        if (fs.existsSync(item.absPath)) {
          cssContents += `/* ${this.repoPath(item.absPath)} */\n${stripComments(readFile(item.absPath), 'css', this.keepComments)}\n\n`;
          this.processedFiles.add(item.absPath);
          htmlContent = htmlContent.split(item.tag).join('');
        }
      }
      this.stats.css += cssContents.length;
      const styleTag = `\n    <style>\n${cssContents}    </style>\n`;
      htmlContent = htmlContent.replace('</head>', () => `${styleTag}</head>`);
      // REVIEW - Not very important but while this logic removes the comments, it doesn't remove the "new lines" where comments existed. (Everything is still handled by the deployment minifier)
      let jsContents = buildHeader(app.name, 'Bundled Logic', 'js');
      for (const item of deps.js) {
        if (!fs.existsSync(item.absPath)) throw new Error(`${app.html}: <script> ${item.relPath} not found in dist`);
        let content = stripComments(readFile(item.absPath), 'js', this.keepJsComments);
        if (item.relPath.includes('clipper2z')) content = content.replace(/["'](\.?\/)?(geometry\/)?clipper2z\.wasm["']/g, '"../geometry/clipper2z.wasm"');
        jsContents += `\n/*! --- ${this.repoPath(item.absPath)} --- */\n${content}\n`;
        this.processedFiles.add(item.absPath);
        htmlContent = htmlContent.split(item.tag).join('');
      }
      this.stats.js += jsContents.length;
      // A fixed bundle name, no content hash as .htaccess serves html/css/js/json/wasm
      // with "Cache-Control: no-cache, must-revalidate".
      const bundleAbsPath = path.join(this.distDir, app.jsBundle);
      writeFile(bundleAbsPath, jsContents);
      let bundleRelPath = path.relative(path.dirname(htmlPath), bundleAbsPath).replace(/\\/g, '/');
      if (!bundleRelPath.startsWith('.')) bundleRelPath = './' + bundleRelPath;
      const bundleTag = `    \n    <script defer fetchpriority="high" src="${bundleRelPath}"></script>\n`;
      htmlContent = htmlContent.replace('</body>', () => `${bundleTag}</body>`);
      htmlContent = htmlContent.replace(/^\s*[\r\n]/gm, '');
      this.stats.html += htmlContent.length;
      writeFile(htmlPath, htmlContent);
      log(`  Processed ${app.html} -> generated ${app.jsBundle}`);
    }
  }

  processDocPages() {
      log('Processing documentation pages...');
      for (const pagePath of this.docPages()) {
        let htmlContent = readFile(pagePath).replace(/\0/g, '');
        // Inline doc figures so the built page needs no fetch.
        // Match any tag with data-figure regardless of attribute order or inner whitespace.
        const figureRegex = /<([a-z0-9]+)\b([^>]*?\bdata-figure=["']([^"']+)["'][^>]*)>([\s\S]*?)<\/\1>/gi;
        htmlContent = htmlContent.replace(
          figureRegex,
          (match, tag, attrs, file, inner) => {
            if (inner.includes('<svg')) return match;
            let figurePath = path.join(this.srcDir, 'images', 'doc', file);
            if (!fs.existsSync(figurePath)) {
              const altPath = path.resolve(path.dirname(pagePath), file);
              if (fs.existsSync(altPath)) {
                figurePath = altPath;
              } else {
                console.warn(`  - Missing figure: ${file}`);
                return match;
              }
            }
            let svg = fs.readFileSync(figurePath, 'utf8')
              .replace(/<\?xml[^>]*\?>\s*/i, '')
              .replace(/<!DOCTYPE[^>]*>\s*/i, '')
              .replace(/<metadata>[\s\S]*?<\/metadata>/gi, '')
              .replace(/<script\b[\s\S]*?<\/script>/gi, '');
            // Strip width and height only from the root <svg> element so child shapes (e.g. <rect>) retain dimensions
            svg = svg.replace(/<svg\b([^>]*)>/i, (match, svgAttrs) => {
              const cleanAttrs = svgAttrs.replace(/\s+(?:width|height)=["'][^"']*["']/gi, '');
              return `<svg${cleanAttrs}>`;
            });
            // Strip data-figure-pending so inlined SVGs are immediately displayed
            const cleanAttrs = attrs.replace(/\s*data-figure-pending(=["'][^"']*["'])?/gi, '');
            return `<${tag}${cleanAttrs}>${svg}</${tag}>`;
          }
        );
      // Strip the original headers
      htmlContent = htmlContent.replace(/\s*<!--![\s\S]*?-->/g, '');
      htmlContent = htmlContent.replace(/\s*<!--\s*Easy(?:Trace|Shape|View)5000[\s\S]*?-->/g, '');
      // Inject the new compact deployment header
      const isRoot = path.dirname(pagePath) === this.distDir;
      const fileName = path.basename(pagePath);
      const title = isRoot ? 'EasyCAM5000' : 'Documentation';
      const subtitle = isRoot ? (fileName === '404.html' ? 'Error Page' : 'Landing Page') : 'Manual';
      const htmlHeader = buildHeader(title, subtitle, 'html');
      if (htmlContent.match(/<!DOCTYPE[^>]*>/i)) htmlContent = htmlContent.replace(/(<!DOCTYPE[^>]*>)/i, `$1\n${htmlHeader}\n`);
      else htmlContent = htmlHeader + '\n' + htmlContent;
      const deps = this.extractDependencies(htmlContent, pagePath);
      let cssContents = buildHeader(title, 'Bundled Styles', 'css');
      for (const item of deps.css) {
        if (fs.existsSync(item.absPath)) {
          cssContents += `/* ${this.repoPath(item.absPath)} */\n${stripComments(readFile(item.absPath), 'css', this.keepComments)}\n\n`;
          this.processedFiles.add(item.absPath);
          htmlContent = htmlContent.split(item.tag).join('');
        }
      }
      if (deps.css.length > 0) {
        const styleTag = `\n    \n    <style>\n${cssContents}    </style>\n`;
        htmlContent = htmlContent.replace('</head>', () => `${styleTag}</head>`);
        log(` Inlined CSS for ${this.repoPath(pagePath)}`);
      }
      htmlContent = htmlContent.replace(/(<pre\b[\s\S]*?<\/pre>|<textarea\b[\s\S]*?<\/textarea>)|^[ \t]*\r?\n/gm, (m, keep) => keep || '');
      writeFile(pagePath, htmlContent);
    }
  }

  /**
   * One ESM file at the entry point's own path. Runs in BOTH dist states
   * so plain dist and minified dist have the same module graph - the three
   * states rule.
   */
  bundleRenderer3D() {
    const cfg = CONFIG.renderer3d;
    const dir = path.join(this.distDir, cfg.dir);
    if (!fs.existsSync(dir)) {
      log('  renderer3d/ not found, skipping 3D bundle');
      return;
    }
    const esbuild = getEsbuild();
    const entry = path.join(this.distDir, cfg.entry);
    if (!fs.existsSync(entry)) throw new Error(`bundleRenderer3D: ${cfg.entry} not found in dist`);
    const alias = {};
    for (const [spec, rel] of Object.entries(cfg.alias)) {
      const target = path.join(this.distDir, rel);
      if (!fs.existsSync(target)) throw new Error(`bundleRenderer3D: alias target ${rel} not found in dist`);
      alias[spec] = target;
    }
    const result = esbuild.buildSync({
      entryPoints: [entry],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      alias,
      legalComments: 'inline',
      write: false
    });
    const code = result.outputFiles[0].text;
    // esbuild inlines an import() of a string literal. Any other import() stays in the
    // bundle and fetches, at run time, a file the sweep deletes.
    const unresolved = stripComments(code, 'js', false).match(/\bimport\s*\([^)]{0,80}\)?/g);
    if (unresolved) throw new Error(`bundleRenderer3D: import() esbuild could not inline:\n  ${unresolved.join('\n  ')}`);
    // Delete every other file in the directory BEFORE writing, so the bundle cannot be deleted by its own sweep.
    for (const f of fs.readdirSync(dir)) {
      const p = path.join(dir, f);
      if (p !== entry) deleteFile(p);
    }
    writeFile(entry, code);
    // The importmap only existed to resolve three/*; three is inlined now.
    for (const app of CONFIG.apps) {
      const htmlPath = path.join(this.distDir, app.html);
      if (!fs.existsSync(htmlPath)) continue;
      let html = readFile(htmlPath);
      html = html.replace(/[ \t]*<script type="importmap">[\s\S]*?<\/script>\r?\n?/g, '');
      writeFile(htmlPath, html);
    }
    log(`  Bundled renderer3d → ${cfg.entry} (${(code.length / 1024).toFixed(0)}KB)`);
  }

  cleanup() {
    log('Cleaning up bundled files and empty directories...');
    const appBundles = new Set(CONFIG.apps.map(a => path.resolve(this.distDir, a.jsBundle)));
    const workerBundles = new Set(CONFIG.workers.map(w => path.resolve(this.distDir, w.entry)));
    // CSS was inlined into all pages, safe to remove
    for (const filePath of this.processedFiles) {
      const resolved = path.resolve(filePath);
      if (appBundles.has(resolved) || workerBundles.has(resolved)) continue;
      if (CONFIG.preserveFiles.some(p => filePath.endsWith(path.normalize(p)))) {
        log(`  Preserving ${path.basename(filePath)}`);
        continue;
      }
      deleteFile(filePath);
    }

    // Remove the icons directory since the sprite has been embedded into the HTML
    const iconsDir = path.join(this.distDir, 'images/icons');
    if (fs.existsSync(iconsDir)) {
      deleteDir(iconsDir);
      log('  Removed redundant images/icons directory');
    }
    // Doc figures are inlined into doc pages during processDocPages()
    const docFiguresDir = path.join(this.distDir, 'images/doc');
    if (fs.existsSync(docFiguresDir)) {
      deleteDir(docFiguresDir);
      log('  Removed redundant images/doc directory');
    }
    // Clean any remaining empty directories
    const cleanEmptyDirs = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const item of fs.readdirSync(dir)) {
        const itemPath = path.join(dir, item);
        if (fs.statSync(itemPath).isDirectory()) {
          cleanEmptyDirs(itemPath);
          if (fs.readdirSync(itemPath).length === 0) {
            fs.rmdirSync(itemPath);
          }
        }
      }
    };
    cleanEmptyDirs(this.distDir);
  }

  /**
   * Optional local minification (--minify).
   * It lives here so the deployment artifact can be reproduced and
   * tested locally.
   * Requires: npm install terser html-minifier-terser --no-save
   */
  async minify() {
    log('Minifying...');
    let terser, htmlMin;
    try {
        terser = require('terser');
        htmlMin = require('html-minifier-terser');
    } catch {
        throw new Error('--minify needs terser and html-minifier-terser:\n' +
          '  npm install terser html-minifier-terser --no-save');
    }
    const names = this.minifyMode === 'names';
    // /^!/ is what preserves the AGPL banner and the /*! --- path --- */ markers.
    // names mode keeps identifiers; compress still runs, so an unreferenced
    // helper inside an IIFE can be dropped.
    const jsOpts = {
      compress: true,
      mangle: !names,
      format: { comments: this.keepComments ? 'all' : /^!/ }
    };
    const jsTargets = [
      ...CONFIG.apps.map(a => a.jsBundle),
      ...CONFIG.workers.map(w => w.entry),
      'themes/theme-loader.js'
    ];
    if (fs.existsSync(path.join(this.distDir, 'images/figures.js'))) jsTargets.push('images/figures.js');
    // renderer3d is one ESM bundle by now; it still needs module:true.
    if (fs.existsSync(path.join(this.distDir, CONFIG.renderer3d.entry))) jsTargets.push(CONFIG.renderer3d.entry);
    for (const rel of jsTargets) {
      const p = path.join(this.distDir, rel);
      if (!fs.existsSync(p)) throw new Error(`minify: ${rel} not found in dist`);
      const out = await terser.minify(readFile(p), {...jsOpts, module: rel.startsWith('renderer3d/')});
      writeFile(p, out.code);
    }
    log(`  Minified ${jsTargets.length} JS file(s)`);
    const walk = (dir, out = []) => {
      for (const item of fs.readdirSync(dir)) {
        const p = path.join(dir, item);
        if (fs.statSync(p).isDirectory()) walk(p, out);
        else out.push(p);
      }
      return out;
    };
    const all = walk(this.distDir);
    const jsonFiles = all.filter(f => f.endsWith('.json'));
    for (const p of jsonFiles) writeFile(p, JSON.stringify(JSON.parse(readFile(p))));
    log(`  Minified ${jsonFiles.length} JSON file(s)`);
    const htmlOpts = {
      collapseWhitespace: true,
      removeComments: true,
      ignoreCustomComments: [/^!/],
      caseSensitive: true,
      minifyCSS: true,
      minifyJS: names ? { mangle: false } : true
    };
    const htmlFiles = all.filter(f => f.endsWith('.html'));
    for (const p of htmlFiles) writeFile(p, await htmlMin.minify(readFile(p), htmlOpts));
    log(`  Minified ${htmlFiles.length} HTML file(s)`);
  }

  /**
   * dist/ must be self-contained. Every embed step deletes the file it
   * embedded, every bundling step deletes what it inlined, and all of it is
   * regex-driven - so the only check that means anything is whether the
   * output still points at something that is no longer there. This is what
   * catches a silently-failed embed, a deleted stylesheet an unlisted doc
   * page still links, and a wasm path the clipper rewrite missed.
   */
  verify() {
    log('Verifying dist references...');
    const walkAll = (dir, out = []) => {
      for (const item of fs.readdirSync(dir)) {
        const p = path.join(dir, item);
        if (fs.statSync(p).isDirectory()) walkAll(p, out);
        else out.push(p);
      }
      return out;
    };

    // A commented-out <script> is not a reference. extractDependencies
    // already knows this - it maps comment spans and skips matches inside
    // them - and scanning the raw text here reported every disabled tag and
    // every usage example in a file header as a missing file.
    const uncomment = (content, ext) => {
      if (ext === '.html') return content.replace(/<!--[\s\S]*?-->/g, '');
      return stripComments(content, ext === '.js' ? 'js' : 'css', false);
    };

    // Doc pages link to clean URLs - href="guide", not "guide.html" - and
    // the server resolves them. existsSync does not, so all 61 doc nav links
    // read as broken. Resolve the way the host does before deciding.
    const resolves = (target) => fs.existsSync(target) || fs.existsSync(`${target}.html`) || fs.existsSync(path.join(target, 'index.html'));
    const problems = [];
    const seen = new Set();
    for (const file of walkAll(this.distDir)) {
      const ext = path.extname(file).toLowerCase();
      if (!['.html', '.js', '.css'].includes(ext)) continue;
      const content = uncomment(readFile(file), ext);
      const dir = path.dirname(file);
      const vars = new Map();
      if (ext === '.js') {
        for (const m of content.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*["']([^"']+\.js)["']/g)) {
          vars.set(m[1], m[2]);
        }
      }
      const refs = [
        ...content.matchAll(/(?:src|href)\s*=\s*["']([^"'>]+)["']/gi),
        ...content.matchAll(/fetch\(\s*["']([^"']+\.(?:json|svg|wasm|txt))["']/gi),
        ...content.matchAll(/url\(\s*["']?([^"')]+\.(?:woff2?|ttf|otf|png|jpe?g|gif|webp|svg))["']?\s*\)/gi),
        // A module the page imports at run time: AppController's 3D module. The app bundle sits
        // beside its page, so the file's directory is the document's base URI.
        ...content.matchAll(/new URL\(\s*["']([^"']+\.js)["']/g),
        ...(ext === '.js' ? [
          ...[...content.matchAll(/\bimportScripts\s*\(([^)]*)\)/g)]
            .flatMap(m => [...m[1].matchAll(/["']([^"']+)["']/g)]),
          ...[...content.matchAll(/\b(?:new\s+Worker|new\s+(?:[\w$.]+\.)?WorkerClient)\(\s*(?:["']([^"']+\.js)["']|([A-Za-z_$][\w$]*)(?=\s*[,)]))/g)]
            .map(m => [m[0], m[1] || vars.get(m[2])]).filter(([, v]) => v),
          ...content.matchAll(/\.register\(\s*["'][^"']+["']\s*,\s*["'](\/[^"']+\.json)["']\s*\)/g)
        ] : [])
      ].map(m => m[1].split(/[?#]/)[0]).filter(Boolean);
      for (const ref of refs) {
        if (/^(?:https?:|data:|blob:|mailto:|javascript:|\/\/|#)/i.test(ref)) continue;
        const target = ref.startsWith('/') ? path.join(this.distDir, ref) : path.resolve(dir, ref);
        const key = `${file}>${target}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (!resolves(target)) problems.push(`${this.repoPath(file)} -> ${ref}`);
      }
    }
    if (problems.length) throw new Error(`dist references ${problems.length} missing file(s):\n  ` + problems.join('\n  '));
    log(`  ${seen.size} references resolve`);
  }

  printStats() {
    log('');
    log('Build complete!');
    log(`  CSS inlined: ${(this.stats.css / 1024).toFixed(1)}KB`);
    log(`  JS bundled:  ${(this.stats.js / 1024).toFixed(1)}KB`);
    log(`  HTML size:   ${(this.stats.html / 1024).toFixed(1)}KB`);
  }
}

// ────────────────────────────────────────────────────────────────────────====
// CLI ENTRY POINT
// ────────────────────────────────────────────────────────────────────────====

async function main() {
  const args = process.argv.slice(2);
  // Parse arguments
  let srcDir = '.';
  let distDir = './dist';
  let doMinify = false;
  let minifyMode = 'full';
  let keepComments = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--src' && args[i + 1]) srcDir = args[++i];
    else if (args[i] === '--dist' && args[i + 1]) distDir = args[++i];
    else if (args[i] === '--minify') doMinify = true;
    else if (args[i].startsWith('--minify=')) {
      doMinify = true;
      minifyMode = args[i].slice('--minify='.length);
      if (minifyMode !== 'full' && minifyMode !== 'names') {
        console.error(`Error: --minify must be 'full' or 'names', got '${minifyMode}'`);
        process.exit(1);
      }
    }
    else if (args[i].startsWith('--comments=')) {
      const mode = args[i].slice('--comments='.length);
      if (mode !== 'keep' && mode !== 'strip') {
        console.error(`Error: --comments must be 'keep' or 'strip', got '${mode}'`);
        process.exit(1);
      }
      keepComments = mode === 'keep';
    }
    else if (args[i] === '--help' || args[i] === '-h') {
      console.log(`
EasyCAM5000 Build Script

Usage: node build.js [options]

Options:
  --src <dir>       Source directory (default: current directory)
  --dist <dir>      Output directory (default: ./dist)
  --comments=MODE   strip (default) or keep. Keep produces a readable
                    bundle for review; deployment uses strip.
  --minify[=MODE]   full (default, deployment) or names. names keeps
                    identifiers readable while still compressing.
                    Needs: npm install terser html-minifier-terser --no-save
  --help, -h        Show this help

Examples:
  node build.js                                # Build from . to ./dist
  node build.js --dist ./build                 # Build from . to ./build
  node build.js --comments=keep --dist ./llm   # Readable bundle
  node build.js --minify=names --dist ./llm    # Compressed, names intact
`);
      process.exit(0);
    }
  }
  // Validate source exists
  if (!fs.existsSync(srcDir)) {
    console.error(`Error: Source directory '${srcDir}' does not exist`);
    process.exit(1);
  }
  // Run build
  const builder = new Builder(srcDir, distDir, { keepComments, minifyMode, willMinify: doMinify });
  builder.run();
  if (doMinify) await builder.minify();
}

main().catch(err => {
  console.error(`[build] ${err.message}`);
  process.exit(1);
});