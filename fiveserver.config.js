// fiveserver.config.js with .htaccess emulation
const fs = require('fs');
const path = require('path');

const isFile = (file) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

const isDirectory = (file) => {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
};

module.exports = {
  port: 5500,

  middleware: [
    (req, res, next) => {
      const [pathname, search] = req.url.split('?');
      const query = search ? `?${search}` : '';
      const localPath = path.join(__dirname, decodeURIComponent(pathname));
      const redirect = (location) => {
        res.writeHead(301, { Location: location + query });
        res.end();
      };

      // CLEAN /index, /index.html, /sub/index, /sub/index.html -> / or /sub/
      const index = pathname.match(/^(.*\/)index(\.html)?\/?$/);
      if (index) return redirect(index[1]);

      // ENSURE DIRECTORY SLASH (DirectorySlash On)
      if (!pathname.endsWith('/') && isDirectory(localPath)) return redirect(`${pathname}/`);

      // STRIP .HTML EXTENSION
      if (/\.html\/?$/.test(pathname)) return redirect(pathname.replace(/\.html\/?$/, ''));

      // NO TRAILING SLASH ON A PAGE THAT IS A FILE (/doc/cnc/ -> /doc/cnc)
      const page = localPath.replace(/[\\/]+$/, '');
      const pageWithSlash =
        pathname.length > 1 && pathname.endsWith('/') && !isDirectory(localPath);
      if (pageWithSlash && isFile(`${page}.html`)) return redirect(pathname.slice(0, -1));

      // INTERNAL REWRITE (clean URL -> .html file)
      if (!pathname.endsWith('/') && isFile(`${localPath}.html`)) {
        req.url = `${pathname}.html${query}`;
      }

      // MIME TYPE ENFORCEMENT
      const lower = req.url.split('?')[0].toLowerCase();
      if (lower.endsWith('.wasm')) {
        res.setHeader('Content-Type', 'application/wasm');
      } else if (lower.endsWith('.js') || lower.endsWith('.mjs')) {
        res.setHeader('Content-Type', 'text/javascript');
      } else if (lower.endsWith('.webmanifest')) {
        res.setHeader('Content-Type', 'application/manifest+json');
      } else if (lower.endsWith('.json')) {
        res.setHeader('Content-Type', 'application/json');
      } else if (lower.endsWith('.svg')) {
        res.setHeader('Content-Type', 'image/svg+xml');
      }

      // CACHING: code revalidates on every load, as on the server, so no worker runs a stale copy
      if (/\.(html|css|js|mjs|json|webmanifest|wasm)$/.test(lower)) {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      }

      // SECURITY HEADERS
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
      res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

      next();
    }
  ]
};