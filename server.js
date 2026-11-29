// vivMorph standalone server (Railway / any Node host).
//
// Serves the static app and mounts every Netlify function under the same
// /.netlify/functions/<name> path, by calling the function's own handler. One
// implementation per endpoint means Railway and Netlify can never drift apart
// (previously this file re-implemented a subset and was missing image-styles,
// upscale and background-remove, so those features broke here).
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const MAX_BODY_SIZE = 50 * 1024 * 1024; // 50MB max request body

const FUNCTION_NAMES = [
  'image-generate', 'image-edit', 'image-multi-edit', 'chat-completions',
  'list-models', 'image-styles', 'upscale', 'background-remove',
];
const HANDLERS = {};
for (const name of FUNCTION_NAMES) {
  try { HANDLERS[name] = require(path.join(ROOT, 'netlify', 'functions', name + '.js')).handler; }
  catch (e) { console.warn('[vivMorph] could not load function', name, e.message); }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
};

// Only these top-level entries are ever served as static files. Everything else
// (server.js, package.json, node_modules, .env, netlify/, docs/) stays private.
const PUBLIC_FILES = new Set(['index.html', 'styles.css', 'sw.js', 'manifest.json', 'demo.html']);
const PUBLIC_DIRS = new Set(['assets']);

const SECURITY_HEADERS = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_SIZE) { req.destroy(); reject(new Error('Request body too large')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

async function runFunction(name, req, res, url) {
  const handler = HANDLERS[name];
  if (!handler) {
    cors(res);
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Unknown function' }));
  }
  try {
    const body = req.method === 'POST' ? await readBody(req) : null;
    const event = {
      httpMethod: req.method,
      path: url.pathname,
      headers: req.headers,
      queryStringParameters: Object.fromEntries(url.searchParams),
      body,
      isBase64Encoded: false,
    };
    const result = (await handler(event, {})) || {};
    const headers = { ...(result.headers || {}) };
    if (!Object.keys(headers).some(h => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json';
    res.writeHead(result.statusCode || 200, headers);
    res.end(result.isBase64Encoded ? Buffer.from(result.body || '', 'base64') : (result.body || ''));
  } catch (error) {
    cors(res);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Internal server error', message: error.message }));
  }
}

function sendFile(res, fullPath, status = 200) {
  fs.readFile(fullPath, (err, data) => {
    if (err) {
      res.writeHead(404, SECURITY_HEADERS);
      return res.end('Not found');
    }
    const ext = path.extname(fullPath).toLowerCase();
    const base = path.basename(fullPath);
    // The shell and the worker must revalidate so a deploy reaches phones quickly;
    // icons and images can be cached for a day.
    const cache = (ext === '.html' || base === 'sw.js' || base === 'manifest.json' || base === 'styles.css')
      ? 'no-cache'
      : 'public, max-age=86400';
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': cache,
    });
    res.end(data);
  });
}

function serveStatic(req, res, url) {
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { rel = '/'; }
  rel = rel.replace(/^\/+/, '');
  if (!rel) rel = 'index.html';

  const parts = rel.split('/');
  const isPublic = (parts.length === 1 && PUBLIC_FILES.has(parts[0])) ||
                   (parts.length > 1 && PUBLIC_DIRS.has(parts[0]) && !parts.some(p => p.startsWith('.') || p === '..'));
  const fullPath = path.join(ROOT, rel);

  if (isPublic && fullPath.startsWith(ROOT + path.sep) && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
    return sendFile(res, fullPath);
  }
  // Unknown asset-looking paths get a real 404 so the service worker never caches
  // the HTML shell under an image URL; everything else is an SPA route.
  if (path.extname(rel) && path.extname(rel) !== '.html') {
    res.writeHead(404, SECURITY_HEADERS);
    return res.end('Not found');
  }
  return sendFile(res, path.join(ROOT, 'index.html'));
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    cors(res);
    res.writeHead(204);
    return res.end();
  }
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const m = url.pathname.match(/^\/\.netlify\/functions\/([a-z-]+)\/?$/);
  if (m) return runFunction(m[1], req, res, url);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, SECURITY_HEADERS);
    return res.end('Method not allowed');
  }
  return serveStatic(req, res, url);
});

// Slow, high-fidelity models (GPT Image in particular) regularly need 1-3 minutes,
// and the proxy retries transient Venice errors on top of that. Give each request
// up to 6 minutes before the socket is dropped.
server.requestTimeout = 6 * 60 * 1000;
server.timeout = 6 * 60 * 1000;
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

server.listen(PORT, () => {
  console.log(`vivMorph server running on port ${PORT}`);
});
