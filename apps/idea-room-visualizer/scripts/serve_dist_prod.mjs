/**
 * Production static HTTP server for `dist/` supporting:
 *  - Automatic redirect from the root to the visualizer
 *  - Gzip compression on `.wasm`, `.js`, `.mjs`, `.css`, `.json`, `.html` (shrinks 28.7 MB WASM -> 7.2 MB over tunnels)
 *  - Mandatory COOP/COEP headers (`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`)
 *  - Zero external runtime dependencies
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '..', 'dist');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4173);
const BASE_PREFIX = '/ai-room-visualizer';
const FACE_DIR = process.env.IDEA_PREVIEW_FACE_DIR;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.wasm', '.onnx', '.svg']);
const gzipCache = new Map();
const brotliCache = new Map();

function getGzippedBuffer(filePath, mtimeMs) {
  const cached = gzipCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs) return cached.buf;
  const raw = fs.readFileSync(filePath);
  const buf = zlib.gzipSync(raw, { level: 9 });
  gzipCache.set(filePath, { mtimeMs, buf });
  return buf;
}

function getBrotliBuffer(filePath, mtimeMs) {
  const cached = brotliCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs) return cached.buf;
  const raw = fs.readFileSync(filePath);
  const buf = zlib.brotliCompressSync(raw, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 },
  });
  brotliCache.set(filePath, { mtimeMs, buf });
  return buf;
}

const server = http.createServer((req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(reqUrl.pathname);

    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (pathname === '/' || pathname === BASE_PREFIX) {
      res.writeHead(302, { Location: `${BASE_PREFIX}/${reqUrl.search}` });
      res.end();
      return;
    }

    const face = FACE_DIR && /^\/images\/material-faces\/([a-f0-9]{24}\.jpg)$/.exec(pathname);
    if (!face && !pathname.startsWith(`${BASE_PREFIX}/`)) {
      res.writeHead(404).end();
      return;
    }
    let relPath = face ? face[1] : pathname.slice(BASE_PREFIX.length + 1);

    if (!relPath || relPath.endsWith('/')) {
      relPath += 'index.html';
    }

    const servingRoot = face ? path.resolve(FACE_DIR) : DIST_DIR;
    const filePath = path.resolve(servingRoot, relPath);
    if (!filePath.startsWith(servingRoot + path.sep) || relPath.split(/[\\/]/).some((part) => part.startsWith('.'))) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    let targetFile = filePath;
    if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
      // SPA fallback only for extensionless navigation routes
      if (!path.extname(targetFile)) {
        targetFile = path.join(DIST_DIR, 'index.html');
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
        return;
      }
    }

    const ext = path.extname(targetFile).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    const stat = fs.statSync(targetFile);

    if (ext === '.html' || targetFile.endsWith('manifest.json') || targetFile.endsWith('local-catalogue.json')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=86400, immutable');
    }
    res.setHeader('Content-Type', mime);

    if (req.method === 'HEAD') {
      res.setHeader('Content-Length', stat.size);
      res.writeHead(200);
      res.end();
      return;
    }

    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (COMPRESSIBLE_EXTS.has(ext) && stat.size > 512 && stat.size <= 35_000_000) {
      if (acceptEnc.includes('br')) {
        const brBuf = getBrotliBuffer(targetFile, stat.mtimeMs);
        res.setHeader('Content-Encoding', 'br');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', brBuf.length);
        res.writeHead(200);
        res.end(brBuf);
        return;
      }
      if (acceptEnc.includes('gzip')) {
        const gzBuf = getGzippedBuffer(targetFile, stat.mtimeMs);
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Content-Length', gzBuf.length);
        res.writeHead(200);
        res.end(gzBuf);
        return;
      }
    }

    res.setHeader('Content-Length', stat.size);
    res.writeHead(200);
    fs.createReadStream(targetFile).pipe(res);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end(String(err));
  }
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

server.listen(PORT, HOST, () => {
  console.log(`Static production server listening on http://${HOST}:${PORT}${BASE_PREFIX}/ (serving ${DIST_DIR})`);
});
