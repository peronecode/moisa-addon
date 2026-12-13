const addonInterface = require('../addon');
const { log, logError } = require('../utils/logger');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { pipeline } = require('stream/promises');

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// In-memory rate limiter for failed MOISA_SECRET attempts (100/min per IP).
const AUTH_RATE_LIMIT_MAX = 100;
const AUTH_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const failedAuthAttempts = new Map();

function isPrivateOrLoopbackIp(ip) {
  if (!ip) return false;
  const clean = ip.replace(/^::ffff:/, '');
  if (clean === '127.0.0.1' || clean === '::1') return true;
  if (clean.startsWith('10.') || clean.startsWith('192.168.')) return true;
  const m = clean.match(/^172\.(\d+)\./);
  if (m) {
    const second = Number(m[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function getClientIp(req) {
  const remote = (req.socket && req.socket.remoteAddress) || 'unknown';
  if (isPrivateOrLoopbackIp(remote)) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
    const realIp = req.headers['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) {
      return realIp.trim();
    }
  }
  return remote;
}

function getAuthRateLimitStatus(ip, now) {
  const entry = failedAuthAttempts.get(ip);
  if (!entry) return { limited: false, retryAfterSec: 0 };
  if (now >= entry.resetAt) {
    failedAuthAttempts.delete(ip);
    return { limited: false, retryAfterSec: 0 };
  }
  if (entry.count >= AUTH_RATE_LIMIT_MAX) {
    return {
      limited: true,
      retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
    };
  }
  return { limited: false, retryAfterSec: 0 };
}

function recordFailedAuthAttempt(ip, now) {
  if (failedAuthAttempts.size > 1000) {
    for (const [key, val] of failedAuthAttempts) {
      if (now >= val.resetAt) failedAuthAttempts.delete(key);
    }
    if (failedAuthAttempts.size > 5000) {
      failedAuthAttempts.clear();
    }
  }
  const entry = failedAuthAttempts.get(ip);
  if (!entry || now >= entry.resetAt) {
    failedAuthAttempts.set(ip, {
      count: 1,
      resetAt: now + AUTH_RATE_LIMIT_WINDOW_MS
    });
  } else {
    entry.count += 1;
  }
}

/**
 * Decode a `config=<base64>` query parameter into a plain object.
 */
function decodeConfig(query) {
  if (!query || !query.config) return null;
  try {
    const json = Buffer.from(String(query.config), 'base64').toString('utf8');
    const cfg = JSON.parse(json);
    return cfg && typeof cfg === 'object' ? cfg : null;
  } catch {
    return null;
  }
}

/**
 * Main HTTP handler used both for local `server.js` and Vercel `api/moisa.js`.
 *
 * Routes:
 *   - GET /favicon.ico                     – 32x32 browser tab icon.
 *   - GET /assets/*                       – static assets (PNG/SVG/WebP icons, logos, etc.).
 *   - GET /manifest.json                  – Stremio addon manifest (includes `logo` field).
 *   - GET /stream/:type/:id.json          – Stremio stream resource.
 *   - GET /play?infoHash=...              – proxy that resolves to a direct TorrServer URL.
 *   - GET /config or /configure           – lightweight HTML config UI.
 */
module.exports = async (req, res) => {
  // Derive a full URL object from the incoming request.
  const baseProto =
    req.headers['x-forwarded-proto'] ||
    (req.connection && req.connection.encrypted)
      ? 'https'
      : 'http';
  const baseHost = req.headers.host || 'localhost';
  const fullUrl = new URL(req.url, `${baseProto}://${baseHost}`);
  const baseUrl = `${baseProto}://${baseHost}`;

  // Normalized path relative to the API root, e.g. "/manifest.json".
  let pathname = fullUrl.pathname.replace(/^\/api\/moisa/, '') || '/';
  const query = Object.fromEntries(fullUrl.searchParams.entries());

  // CORS – needed for Stremio Web.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Accept'
  );
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  // Optional secret path prefix gate (MOISA_SECRET).
  // Public routes: /, /config, /configure, /favicon.ico.
  // All other routes require `/<MOISA_SECRET>/...` when MOISA_SECRET is set.
  const serveFavicon = () => {
    const faviconPath = path.join(
      __dirname,
      '..',
      '..',
      'assets',
      'moisa-addon-icon-32.png'
    );

    fs.stat(faviconPath, (err, stat) => {
      if (err || !stat.isFile()) {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }

      res.setHeader('Content-Type', 'image/png');

      const stream = fs.createReadStream(faviconPath);
      stream.on('error', () => {
        res.statusCode = 500;
        res.end('Error reading favicon');
      });
      stream.pipe(res);
    });
  };

  const accessSecret = (process.env.MOISA_SECRET || '').trim();

  const serveConfigurePage = () => {
    const htmlPath = path.join(__dirname, 'configure.html');
    fs.readFile(htmlPath, 'utf8', (err, content) => {
      if (err) {
        logError('Failed to read configure.html', {
          message: err.message || String(err),
          stack: err.stack
        });
        res.statusCode = 500;
        res.end('Internal server error');
        return;
      }

      const rendered = content
        .replace(
          '__MOISA_SECRET_HIDDEN__',
          accessSecret ? '' : ' hidden'
        )
        .replace(
          '__MOISA_SECRET_REQUIRED__',
          accessSecret ? 'true' : 'false'
        );

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.statusCode = 200;
      res.end(rendered);
    });
  };

  if (pathname === '/favicon.ico') {
    serveFavicon();
    return;
  }

  if (pathname === '/' || pathname === '/config' || pathname === '/configure') {
    serveConfigurePage();
    return;
  }

  let secretPathPrefix = '';
  if (accessSecret) {
    const now = Date.now();
    const clientIp = getClientIp(req);
    const rateStatus = getAuthRateLimitStatus(clientIp, now);
    if (rateStatus.limited) {
      res.setHeader('Retry-After', String(rateStatus.retryAfterSec));
      res.statusCode = 429;
      res.end(JSON.stringify({ err: 'too many requests' }));
      return;
    }

    const segments = pathname.split('/');
    const candidateRaw = segments[1] || '';
    let candidate = candidateRaw;
    try {
      candidate = decodeURIComponent(candidateRaw);
    } catch {
      recordFailedAuthAttempt(clientIp, now);
      res.statusCode = 404;
      res.end(JSON.stringify({ err: 'not found' }));
      return;
    }

    if (!candidate || !timingSafeEqualStr(candidate, accessSecret)) {
      recordFailedAuthAttempt(clientIp, now);
      res.statusCode = 404;
      res.end(JSON.stringify({ err: 'not found' }));
      return;
    }

    secretPathPrefix = `/${encodeURIComponent(accessSecret)}`;
    pathname = '/' + segments.slice(2).join('/');
  }

  const publicBaseUrl = `${baseUrl}${secretPathPrefix}`;

  if (pathname === '/favicon.ico') {
    serveFavicon();
    return;
  }

  if (pathname === '/' || pathname === '/config' || pathname === '/configure') {
    serveConfigurePage();
    return;
  }

  // ---------------------------------------------------------------------------
  // Static assets: /assets/* – icons and other static files for the addon.
  // ---------------------------------------------------------------------------

  if (pathname.startsWith('/assets/')) {
    const assetRelPath = pathname.replace(/^\/assets\//, '');
    const assetPath = path.join(__dirname, '..', '..', 'assets', assetRelPath);

    fs.stat(assetPath, (err, stat) => {
      if (err || !stat.isFile()) {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }

      const ext = path.extname(assetPath).toLowerCase();
      const mimeTypes = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.webp': 'image/webp'
      };

      res.setHeader(
        'Content-Type',
        mimeTypes[ext] || 'application/octet-stream'
      );

      const stream = fs.createReadStream(assetPath);
      stream.on('error', () => {
        res.statusCode = 500;
        res.end('Error reading asset');
      });
      stream.pipe(res);
    });

    return;
  }

  // ---------------------------------------------------------------------------
  // Manifest
  // ---------------------------------------------------------------------------

  if (pathname === '/manifest.json') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.statusCode = 200;
    const manifest = {
      ...addonInterface.manifest,
      // Use a single static 256x256 PNG icon for the addon logo.
      logo: `${publicBaseUrl}/assets/moisa-addon-icon-256.png`
    };
    res.end(JSON.stringify(manifest));
    return;
  }

  // ---------------------------------------------------------------------------
  // Stream: /stream/:type/:id.json
  // ---------------------------------------------------------------------------

  if (pathname.startsWith('/stream/')) {
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length < 3) {
      res.statusCode = 404;
      res.end(JSON.stringify({ err: 'not found' }));
      return;
    }

    const type = parts[1];
    const rawId = parts[2].replace(/\.json$/, '');
    const id = decodeURIComponent(rawId);

    const cfg = decodeConfig(query);
    const extra = {
      ...(query || {}),
      ...(cfg && cfg.torrserver ? { torrserver: cfg.torrserver } : {}),
      ...(cfg && typeof cfg.torrserverUser === 'string'
        ? { torrserverUser: cfg.torrserverUser }
        : {}),
      ...(cfg && typeof cfg.torrserverPass === 'string'
        ? { torrserverPass: cfg.torrserverPass }
        : {}),
      ...(cfg && cfg.torrentioPathPrefix
        ? { torrentioPathPrefix: cfg.torrentioPathPrefix }
        : {}),
      _base: publicBaseUrl
    };

    const loggedExtra = { ...extra };
    delete loggedExtra.config;
    delete loggedExtra.torrserverUser;
    delete loggedExtra.torrserverPass;
    if (accessSecret) {
      loggedExtra._base = `${baseUrl}/[REDACTED]`;
    }
    log('HTTP /stream', { type, id, extra: loggedExtra });

    try {
      const response = await addonInterface.get('stream', type, id, extra);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.statusCode = 200;
      res.end(JSON.stringify(response));
    } catch (err) {
      logError('Moisa HTTP stream handler error', {
        message: err.message || String(err),
        stack: err.stack
      });
      res.statusCode = 500;
      res.end(JSON.stringify({ err: 'handler error' }));
    }
    return;
  }

  // ---------------------------------------------------------------------------
  // Play proxy: /play?infoHash=...
  // ---------------------------------------------------------------------------

  if (pathname === '/play') {
    const cfg = decodeConfig(query);

    const infoHash = query.infoHash;
    const type = query.type;
    const id = query.id;
    const filename = query.filename;
    const fileIndex =
      query.fileIndex !== undefined ? parseInt(query.fileIndex, 10) : undefined;

    if (!infoHash || !type || !id) {
      res.statusCode = 400;
      res.end(JSON.stringify({ err: 'missing required parameters' }));
      return;
    }

    // Keep precedence consistent with the /stream handler:
    // 1) explicit ?torrserver=... (set by the addon when building /play URLs)
    // 2) cfg.torrserver decoded from ?config=...
    // 3) TORRSERVER_URL from env
    // 4) localhost default
    const torrServerBase =
      query.torrserver ||
      (cfg && cfg.torrserver) ||
      process.env.TORRSERVER_URL ||
      'http://127.0.0.1:8090';

    const torrserverUser =
      query.torrserverUser !== undefined
        ? query.torrserverUser
        : cfg && cfg.torrserverUser;
    const torrserverPass =
      query.torrserverPass !== undefined
        ? query.torrserverPass
        : cfg && cfg.torrserverPass;

    const season =
      query.season !== undefined ? parseInt(query.season, 10) : undefined;
    const episode =
      query.episode !== undefined ? parseInt(query.episode, 10) : undefined;

    log('HTTP /play request', {
      type,
      id,
      infoHash,
      torrServerBase,
      season,
      episode,
      filename,
      fileIndex
    });

    try {
      const directUrl = await addonInterface.resolvePlayUrl({
        torrServerBase,
        type,
        id,
        infoHash,
        season: Number.isNaN(season) ? undefined : season,
        episode: Number.isNaN(episode) ? undefined : episode,
        filename,
        fileIndex: Number.isNaN(fileIndex) ? undefined : fileIndex
      });

      if (!directUrl) {
        res.statusCode = 404;
        res.end(JSON.stringify({ err: 'unable to resolve stream' }));
        return;
      }

      if (
        typeof torrserverUser === 'string' &&
        torrserverUser &&
        typeof torrserverPass === 'string'
      ) {
        const controller = new AbortController();
        const abort = () => controller.abort();
        res.once('close', abort);

        try {
          const upstream = await axios.request({
            url: directUrl,
            method: req.method === 'HEAD' ? 'HEAD' : 'GET',
            responseType: 'stream',
            signal: controller.signal,
            decompress: false,
            validateStatus: () => true,
            headers: {
              Authorization:
                'Basic ' +
                Buffer.from(`${torrserverUser}:${torrserverPass}`, 'utf8').toString(
                  'base64'
                ),
              ...(req.headers.range ? { Range: req.headers.range } : {}),
              ...(req.headers['if-range']
                ? { 'If-Range': req.headers['if-range'] }
                : {})
            }
          });

          res.statusCode = upstream.status;
          for (const header of [
            'content-type',
            'content-length',
            'content-range',
            'accept-ranges',
            'content-encoding',
            'etag',
            'last-modified'
          ]) {
            if (upstream.headers[header] !== undefined) {
              res.setHeader(header, upstream.headers[header]);
            }
          }
          await pipeline(upstream.data, res);
        } finally {
          res.off('close', abort);
        }
        return;
      }

      log('HTTP /play redirect', {
        type,
        id,
        infoHash,
        location: directUrl
      });

      res.statusCode = 302;
      res.setHeader('Location', directUrl);
      res.end();
    } catch (err) {
      logError('Moisa HTTP play proxy error', {
        message: err.message || String(err),
        stack: err.stack
      });
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      res.statusCode = 500;
      res.end(JSON.stringify({ err: 'play handler error' }));
    }
    return;
  }

  // ---------------------------------------------------------------------------
  // Fallback 404
  // ---------------------------------------------------------------------------

  res.statusCode = 404;
  res.end(JSON.stringify({ err: 'not found' }));
};


