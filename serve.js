const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = path.resolve(__dirname);

// Load local env vars (.env.local takes priority over .env) without overriding
// already-set shell environment variables.
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx < 1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.join(ROOT, '.env.local'));
loadEnvFile(path.join(ROOT, '.env'));

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff'
};

// Mount local Vercel-compatible API routes for Quote Builder & GBP testing.
const gbpUnifiedHandler = require('./api/gbp');
const API_ROUTES = {
  '/api/auth-status': require('./api/auth-status'),
  '/api/gbp-auth-start': gbpUnifiedHandler,
  '/api/gbp-auth-callback': gbpUnifiedHandler,
  '/api/gbp-auth-logout': gbpUnifiedHandler,
  '/api/gbp': gbpUnifiedHandler,
  '/api/quote-reward': require('./api/quote-reward'),
  '/api/quote-submit': require('./api/quote-submit'),
  '/api/quote-pdf': require('./api/quote-pdf')
};

function attachResHelpers(res) {
  res.status = function status(code) {
    res.statusCode = code;
    return res;
  };
  res.json = function json(obj) {
    if (!res.headersSent) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    res.end(JSON.stringify(obj));
    return res;
  };
  return res;
}

const server = http.createServer(async (req, res) => {
  let cleanUrl = (req.url || '/').split('?')[0].split('#')[0];
  try {
    cleanUrl = decodeURIComponent(cleanUrl);
  } catch (e) {
    // ignore malformed URI sequence
  }

  // Attach req.query helper matching Vercel serverless runtime
  const rawUrl = req.url || '/';
  const fullUrlObj = new URL(rawUrl, 'http://localhost');
  req.query = Object.fromEntries(fullUrlObj.searchParams.entries());

  // Handle local serverless API routes
  if (Object.prototype.hasOwnProperty.call(API_ROUTES, cleanUrl)) {
    attachResHelpers(res);
    try {
      await API_ROUTES[cleanUrl](req, res);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({ ok: false, error: 'Internal local server error.' });
      }
    }
    return;
  }

  let filePath = path.join(ROOT, cleanUrl);

  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html');
  }

  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': 'no-cache, no-store, must-revalidate'
  });
  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Local dev server active at http://localhost:${PORT}/`);
  console.log(`Quote Builder direct link: http://localhost:${PORT}/pricing/?tab=quote`);
  console.log(`ROI Calculator direct link: http://localhost:${PORT}/#growth-calc`);
});
