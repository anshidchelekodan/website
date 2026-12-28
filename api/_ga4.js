/**
 * api/_ga4.js
 *
 * Private shared Google Analytics 4 Data API v1beta & OAuth helper.
 * Underscore prefix ensures Vercel does not expose this file as an HTTP endpoint.
 *
 * Preserves existing encrypted cookie session auth (ga_session via _crypto.js)
 * and zero-secret-leakage guarantees.
 */

'use strict';

const { decryptSession } = require('./_crypto');

const IST_TIMEZONE = 'Asia/Kolkata';

/**
 * Parse Cookie header safely.
 * @param {string|undefined} header
 * @returns {Record<string, string>}
 */
function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const pair of header.split(';')) {
    const idx = pair.indexOf('=');
    if (idx < 1) continue;
    const key = pair.slice(0, idx).trim();
    const rawVal = pair.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

/**
 * Format a Date (or timestamp) in Indian Standard Time (Asia/Kolkata).
 * @param {Date|number} input
 * @returns {{ isoIST: string, display: string, date: string, time: string }}
 */
function formatIST(input = new Date()) {
  const d = input instanceof Date ? input : new Date(input);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(d);

  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const hour = map.hour === '24' ? '00' : map.hour;
  const dateStr = `${map.year}-${map.month}-${map.day}`;
  const timeStr = `${hour}:${map.minute}:${map.second}`;
  const display = new Intl.DateTimeFormat('en-IN', {
    timeZone: IST_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  }).format(d);

  return {
    isoIST: `${dateStr}T${timeStr}+05:30`,
    display: `${display} IST`,
    date: dateStr,
    time: timeStr
  };
}

/**
 * Exchange encrypted session refresh token for a short-lived Google OAuth access token.
 */
async function fetchAccessToken(refreshToken, clientId, clientSecret) {
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token'
    })
  });

  if (!tokenRes.ok) {
    const err = new Error(`Token exchange failed (${tokenRes.status})`);
    err.status = tokenRes.status;
    throw err;
  }

  const tokenData = await tokenRes.json();
  if (!tokenData || !tokenData.access_token) {
    throw new Error('No access_token returned by Google token endpoint.');
  }

  return tokenData.access_token;
}

/**
 * Authenticate an incoming dashboard API request via the encrypted ga_session cookie
 * and obtain a fresh Google OAuth access token server-side.
 *
 * Returns null if it has already written an HTTP error response.
 */
async function authenticateGoogleSession(req, res, allowedMethods = ['GET']) {
  if (!allowedMethods.includes(req.method)) {
    res.setHeader('Allow', allowedMethods.join(', '));
    res.status(405).json({ error: 'Method not allowed.' });
    return null;
  }

  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  const encKey = process.env.TOKEN_ENCRYPTION_KEY;
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;

  if (!encKey || !clientId || !clientSecret) {
    res.status(500).json({
      error: 'Server OAuth configuration is incomplete.',
      code: 'SERVER_CONFIG_ERROR'
    });
    return null;
  }

  const cookies = parseCookies(req.headers.cookie);
  const sessionCookie = cookies['ga_session'];

  if (!sessionCookie) {
    res.status(401).json({
      error: 'Authentication required. Please connect your Google account.',
      requiresAuth: true
    });
    return null;
  }

  let session;
  try {
    session = decryptSession(sessionCookie, encKey);
  } catch (err) {
    const errorMsg = err.expired
      ? 'Session expired. Please sign in again.'
      : 'Session invalid or corrupted. Please sign in again.';
    res.status(401).json({
      error: errorMsg,
      requiresAuth: true,
      expired: Boolean(err.expired)
    });
    return null;
  }

  const refreshToken = session && session.token;
  if (!refreshToken || typeof refreshToken !== 'string') {
    res.status(401).json({
      error: 'Session missing refresh token. Please sign in again.',
      requiresAuth: true
    });
    return null;
  }

  let accessToken;
  try {
    accessToken = await fetchAccessToken(refreshToken, clientId, clientSecret);
  } catch (err) {
    console.error('[oauth] Access token renewal failed:', err.message);
    res.status(401).json({
      error: 'Google authorization expired or revoked. Please reconnect.',
      requiresAuth: true
    });
    return null;
  }

  return {
    accessToken,
    scope: typeof session.scope === 'string' ? session.scope : ''
  };
}

/**
 * Authenticate an incoming GA4 dashboard API request via the encrypted ga_session cookie,
 * validate GA4_PROPERTY_ID, and obtain a fresh access token server-side.
 *
 * Returns null if it has already written an HTTP error response.
 */
async function authenticateAnalyticsRequest(req, res, allowedMethods = ['GET']) {
  const auth = await authenticateGoogleSession(req, res, allowedMethods);
  if (!auth) return null;

  const propertyId = process.env.GA4_PROPERTY_ID;
  const isPropertyConfigured = Boolean(
    propertyId &&
    !propertyId.startsWith('REPLACE_WITH') &&
    propertyId.trim() !== ''
  );

  if (!isPropertyConfigured) {
    res.status(503).json({
      error: 'GA4 Property ID is not configured on this server.',
      code: 'UNCONFIGURED_PROPERTY',
      requiresConfig: true,
      message: 'Add GA4_PROPERTY_ID in environment variables (GA4 Admin > Property Settings > Property ID).'
    });
    return null;
  }

  return {
    propertyId: propertyId.trim(),
    accessToken: auth.accessToken
  };
}

/**
 * Execute a GA4 Data API v1beta report (:runReport or :runRealtimeReport).
 */
async function callGA4Endpoint(propertyId, accessToken, endpoint, payload) {
  const url = `https://analyticsdata.googleapis.com/v1beta/properties/${encodeURIComponent(propertyId)}:${endpoint}`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const errJson = await response.json().catch(() => null);
    const message = errJson && errJson.error ? errJson.error.message : response.statusText;
    const error = new Error(`GA4 API error (${response.status}): ${message}`);
    error.status = response.status;
    error.isQuota = response.status === 429 || (errJson?.error?.status === 'RESOURCE_EXHAUSTED');
    error.retryAfter = response.headers.get('retry-after') || null;
    error.details = errJson && errJson.error ? { code: errJson.error.code, status: errJson.error.status, message } : null;
    throw error;
  }

  return response.json();
}

function runGA4Report(propertyId, accessToken, reportConfig) {
  return callGA4Endpoint(propertyId, accessToken, 'runReport', reportConfig);
}

function runGA4RealtimeReport(propertyId, accessToken, reportConfig) {
  return callGA4Endpoint(propertyId, accessToken, 'runRealtimeReport', reportConfig);
}

/**
 * Run an optional GA4 report safely without failing the whole response.
 */
async function safeGA4Call(promise, label, warnings) {
  try {
    return await promise;
  } catch (err) {
    console.warn(`[ga4] Optional report "${label}" failed:`, err.message);
    if (Array.isArray(warnings)) {
      warnings.push({
        report: label,
        status: err.status || 502,
        isQuota: Boolean(err.isQuota),
        message: err.message
      });
    }
    return null;
  }
}

/**
 * Normalize duplicate page paths while preserving raw variant mapping.
 * Consolidates /about, /about/, /about/index.html -> /about/ and /index.html -> /.
 */
function normalizePagePath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '/';
  let p = rawPath.trim();
  if (!p) return '/';

  // Strip query string / hash if any leaked into pagePath
  const qIdx = p.indexOf('?');
  if (qIdx !== -1) p = p.slice(0, qIdx);
  const hIdx = p.indexOf('#');
  if (hIdx !== -1) p = p.slice(0, hIdx);

  if (!p.startsWith('/')) p = '/' + p;
  p = p.replace(/\/{2,}/g, '/');

  // Collapse /index.html or /index.htm
  if (p.toLowerCase() === '/index.html' || p.toLowerCase() === '/index.htm') {
    return '/';
  }
  p = p.replace(/\/index\.html?$/i, '/');

  // Ensure consistent trailing slash for extensionless directory routes
  const lastSeg = p.split('/').pop() || '';
  const hasFileExt = /\.[a-z0-9]{1,8}$/i.test(lastSeg);
  if (!hasFileExt && !p.endsWith('/')) {
    p += '/';
  }

  return p;
}

module.exports = {
  IST_TIMEZONE,
  parseCookies,
  formatIST,
  authenticateGoogleSession,
  authenticateAnalyticsRequest,
  runGA4Report,
  runGA4RealtimeReport,
  safeGA4Call,
  normalizePagePath
};
