/**
 * /api/gbp (consolidated Google Business Profile serverless function)
 *
 * Consolidates all 4 GBP endpoints into a single Vercel Serverless Function
 * so the project stays within the Vercel Hobby 12-function deployment cap
 * (11 total public functions across api/).
 *
 * Public routes preserved via vercel.json rewrites:
 *   /api/gbp-auth-start    -> /api/gbp?__gbp_route=start
 *   /api/gbp-auth-callback -> /api/gbp?__gbp_route=callback
 *   /api/gbp-auth-logout   -> /api/gbp?__gbp_route=logout
 *   /api/gbp               -> /api/gbp (default: GBP data proxy)
 *
 * Completely isolated from GA4 & Search Console (dedicated gbp_session and
 * gbp_oauth_nonce cookies, dedicated GBP_CLIENT_ID / GBP_CLIENT_SECRET /
 * GBP_REDIRECT_URI). Never exposes secrets or tokens to the browser.
 */

'use strict';

const crypto = require('crypto');
const {
  encryptSession,
  decryptSession,
  createSessionPayload,
  hmac256,
  parseKeyBuffer,
  SESSION_TTL_SECONDS
} = require('./_crypto');
const { parseCookies } = require('./_ga4');
const {
  GBP_SESSION_COOKIE,
  GBP_NONCE_COOKIE,
  GBP_SCOPE,
  deriveGbpStateSecret,
  getGbpOAuthConfig,
  buildCookie,
  authenticateGbpSession,
  listGbpAccounts,
  listGbpLocations,
  fetchGbpPerformance,
  summarizePerformanceSeries,
  normalizeAccount,
  normalizeLocation,
  formatIST
} = require('./_gbp');

const KNOWN_OAUTH_ERRORS = new Set([
  'access_denied',
  'invalid_request',
  'unauthorized_client',
  'unsupported_response_type',
  'invalid_scope',
  'server_error',
  'temporarily_unavailable',
  'interaction_required'
]);

const PERIOD_MAP = {
  '7d': { days: 7, label: 'Last 7 Days' },
  '28d': { days: 28, label: 'Last 28 Days' },
  '90d': { days: 90, label: 'Last 90 Days' }
};

// ── Route 1: /api/gbp-auth-start ─────────────────────────────────────────────

async function handleAuthStart(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed.' });
  }

  const cfg = getGbpOAuthConfig();
  if (!cfg.configured) {
    return res.status(503).json({
      error: 'Google Business Profile OAuth is not configured on this server.',
      code: 'GBP_UNCONFIGURED',
      missing: cfg.missing
    });
  }

  try {
    parseKeyBuffer(cfg.encKey);
  } catch {
    return res.status(500).json({ error: 'Server encryption configuration error.' });
  }

  const nonce = crypto.randomBytes(32).toString('hex');
  const stateSecret = deriveGbpStateSecret(cfg.sessionSecret);
  const state = `${nonce}.${hmac256(nonce, stateSecret)}`;
  const isSecure = cfg.redirectUri.startsWith('https://');

  const nonceCookie = buildCookie(GBP_NONCE_COOKIE, nonce, {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    path: '/',
    maxAge: 600
  });

  const authParams = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: 'code',
    scope: GBP_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state
  });

  res.setHeader('Set-Cookie', nonceCookie);
  res.setHeader('Location', `https://accounts.google.com/o/oauth2/v2/auth?${authParams.toString()}`);
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  return res.status(302).end();
}

// ── Route 2: /api/gbp-auth-callback ──────────────────────────────────────────

async function handleAuthCallback(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed.' });
  }

  const cfg = getGbpOAuthConfig();
  if (!cfg.configured) {
    return res.status(503).json({
      error: 'Google Business Profile OAuth is not configured on this server.',
      code: 'GBP_UNCONFIGURED',
      missing: cfg.missing
    });
  }

  try {
    parseKeyBuffer(cfg.encKey);
  } catch {
    return res.status(500).json({ error: 'Server encryption configuration error.' });
  }

  let expectedUrl;
  try {
    expectedUrl = new URL(cfg.redirectUri);
  } catch {
    return res.status(500).json({ error: 'Server GBP redirect configuration error.' });
  }

  const hostHeader = req.headers['x-forwarded-host'] || req.headers.host;
  if (!hostHeader || hostHeader.toLowerCase() !== expectedUrl.host.toLowerCase()) {
    console.warn('[gbp-auth-callback] Host header mismatch against GBP_REDIRECT_URI.');
    return res.status(403).json({ error: 'Host mismatch. Request rejected.' });
  }

  const { code, state, error: oauthError } = req.query || {};

  if (oauthError) {
    const rawError = String(oauthError);
    const sanitized = KNOWN_OAUTH_ERRORS.has(rawError) ? rawError : 'unspecified_oauth_error';
    console.warn(`[gbp-auth-callback] OAuth returned error: ${sanitized}`);
    return res.status(400).send(
      '<!DOCTYPE html><html><head><meta charset="utf-8"><title>GBP Connection Failed</title></head>' +
      '<body><p>Google Business Profile connection could not be completed.</p>' +
      '<p><a href="/dashboard/?tab=gbp">Return to Dashboard</a></p></body></html>'
    );
  }

  if (!code || typeof code !== 'string' || !state || typeof state !== 'string') {
    return res.status(400).json({ error: 'Missing or invalid OAuth parameters.' });
  }

  const stateParts = state.split('.');
  if (
    stateParts.length !== 2 ||
    !/^[0-9a-fA-F]{64}$/.test(stateParts[0]) ||
    !/^[0-9a-fA-F]{64}$/.test(stateParts[1])
  ) {
    return res.status(400).json({ error: 'Malformed state parameter.' });
  }

  const [stateNonce, stateHmac] = stateParts;
  const stateSecret = deriveGbpStateSecret(cfg.sessionSecret);
  const expectedHmac = hmac256(stateNonce, stateSecret);
  const hmacBuf = Buffer.from(stateHmac, 'utf8');
  const expectedBuf = Buffer.from(expectedHmac, 'utf8');

  if (hmacBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(hmacBuf, expectedBuf)) {
    return res.status(403).json({ error: 'Invalid state parameter. Possible CSRF attempt.' });
  }

  const cookies = parseCookies(req.headers.cookie);
  const storedNonce = cookies[GBP_NONCE_COOKIE];
  if (storedNonce && storedNonce !== stateNonce) {
    return res.status(403).json({ error: 'Session state mismatch. Possible CSRF attempt.' });
  }

  let tokenData;
  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        redirect_uri: cfg.redirectUri,
        grant_type: 'authorization_code'
      })
    });

    if (!tokenRes.ok) {
      console.error('[gbp-auth-callback] Token exchange returned status:', tokenRes.status);
      return res.status(502).json({ error: 'GBP token exchange failed with Google.' });
    }
    tokenData = await tokenRes.json();
  } catch {
    return res.status(502).json({ error: 'Unable to reach Google authentication provider.' });
  }

  if (!tokenData || !tokenData.refresh_token) {
    return res.status(502).json({
      error: 'Google did not provide a refresh token for Business Profile access.',
      detail: 'Ensure offline access and consent prompt are enabled.'
    });
  }

  let encrypted;
  try {
    const payload = createSessionPayload(tokenData.refresh_token, undefined, tokenData.scope);
    encrypted = encryptSession(payload, cfg.encKey);
  } catch {
    return res.status(500).json({ error: 'Failed to encrypt GBP session.' });
  }

  const isSecure = cfg.redirectUri.startsWith('https://');
  const sessionCookie = buildCookie(GBP_SESSION_COOKIE, encrypted, {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_TTL_SECONDS
  });
  const clearNonce = buildCookie(GBP_NONCE_COOKIE, '', {
    httpOnly: true,
    secure: isSecure,
    sameSite: 'Lax',
    path: '/',
    maxAge: 0
  });

  res.setHeader('Set-Cookie', [sessionCookie, clearNonce]);
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Location', '/dashboard/?tab=gbp');
  return res.status(302).end();
}

// ── Route 3: /api/gbp-auth-logout ────────────────────────────────────────────

async function handleAuthLogout(req, res) {
  const cfg = getGbpOAuthConfig();
  const isSecure = cfg.redirectUri.startsWith('https://');
  const cookies = parseCookies(req.headers.cookie);
  const sessionCookie = cookies[GBP_SESSION_COOKIE];

  if (cfg.encKey && sessionCookie) {
    try {
      const session = decryptSession(sessionCookie, cfg.encKey);
      if (session && typeof session.token === 'string' && session.token) {
        const revokeRes = await fetch('https://oauth2.googleapis.com/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: session.token })
        });
        if (!revokeRes.ok) {
          console.warn('[gbp-auth-logout] Revocation status:', revokeRes.status);
        }
      }
    } catch (err) {
      console.warn('[gbp-auth-logout] Non-fatal revoke notice:', err.code || err.message);
    }
  }

  res.setHeader('Set-Cookie', [
    buildCookie(GBP_SESSION_COOKIE, '', { httpOnly: true, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 0 }),
    buildCookie(GBP_NONCE_COOKIE, '', { httpOnly: true, secure: isSecure, sameSite: 'Lax', path: '/', maxAge: 0 })
  ]);
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  if (req.query && req.query.redirect === 'false') {
    return res.status(200).json({ ok: true, message: 'Google Business Profile disconnected.' });
  }

  res.setHeader('Location', '/dashboard/?tab=gbp');
  return res.status(302).end();
}

// ── Route 4 (default): /api/gbp data proxy ───────────────────────────────────

function dateStrToParts(yyyyMmDd) {
  const [y, m, d] = yyyyMmDd.split('-').map(Number);
  return { year: y, month: m, day: d };
}

function shiftDate(yyyyMmDd, deltaDays) {
  const dt = new Date(`${yyyyMmDd}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function resolveGbpRange(query) {
  const rawPeriod = String((query && query.period) || '28d').toLowerCase();
  const cfg = PERIOD_MAP[rawPeriod];
  if (!cfg) {
    return { ok: false, error: 'Invalid period parameter. Supported values: 7d, 28d, 90d.' };
  }
  const endDate = formatIST(new Date()).date;
  const startDate = shiftDate(endDate, -(cfg.days - 1));
  return {
    ok: true,
    period: rawPeriod,
    label: cfg.label,
    daysCount: cfg.days,
    startDate,
    endDate,
    startParts: dateStrToParts(startDate),
    endParts: dateStrToParts(endDate)
  };
}

async function handleGbpData(req, res) {
  const auth = await authenticateGbpSession(req, res, ['GET']);
  if (!auth) return;

  const query = req.query || {};
  const range = resolveGbpRange(query);
  if (!range.ok) {
    return res.status(400).json({ error: range.error });
  }

  const warnings = [];
  const { accessToken } = auth;

  try {
    const rawAccounts = await listGbpAccounts(accessToken);
    const accounts = rawAccounts.map(normalizeAccount);

    if (accounts.length === 0) {
      return res.status(200).json({
        connected: true,
        accounts: [],
        locations: [],
        selectedAccount: null,
        selectedLocation: null,
        period: { key: range.period, label: range.label, startDate: range.startDate, endDate: range.endDate },
        metrics: null,
        daily: [],
        emptyReason: 'NO_ACCOUNTS',
        message: 'No Google Business Profile accounts were found for this Google account. Confirm the signed-in account is an owner or manager of a Business Profile.',
        fetchedAt: formatIST(new Date()),
        warnings
      });
    }

    const requestedAccount = String(query.account || process.env.GBP_ACCOUNT_ID || '').trim();
    const selectedAccount =
      accounts.find(a => a.name === requestedAccount || a.name === `accounts/${requestedAccount}`) ||
      accounts[0];

    let rawLocations = [];
    try {
      rawLocations = await listGbpLocations(selectedAccount.name, accessToken);
    } catch (err) {
      warnings.push({ report: 'locations', status: err.status || 502, message: err.message });
      if (err.isForbidden) {
        return res.status(403).json({
          error: 'Access denied listing Business Profile locations. Confirm the Business Information API is enabled and this account has location access.',
          code: 'GBP_LOCATIONS_FORBIDDEN',
          accounts
        });
      }
      throw err;
    }

    const locations = rawLocations.map(l => normalizeLocation(l, selectedAccount.name));

    if (locations.length === 0) {
      return res.status(200).json({
        connected: true,
        accounts,
        locations: [],
        selectedAccount,
        selectedLocation: null,
        period: { key: range.period, label: range.label, startDate: range.startDate, endDate: range.endDate },
        metrics: null,
        daily: [],
        emptyReason: 'NO_LOCATIONS',
        message: `Account "${selectedAccount.accountName}" does not have any accessible Business Profile locations yet.`,
        fetchedAt: formatIST(new Date()),
        warnings
      });
    }

    const requestedLocation = String(query.location || process.env.GBP_LOCATION_ID || '').trim();
    const selectedLocation =
      locations.find(l => l.name === requestedLocation || l.name === `locations/${requestedLocation}`) ||
      locations[0];

    let summary = {
      impressionsTotal: 0,
      impressionsSearch: 0,
      impressionsMaps: 0,
      websiteClicks: 0,
      callClicks: 0,
      directionRequests: 0,
      conversations: 0
    };
    let daily = [];

    try {
      const perfRaw = await fetchGbpPerformance(
        selectedLocation.name,
        accessToken,
        range.startParts,
        range.endParts
      );
      const parsed = summarizePerformanceSeries(perfRaw);
      summary = parsed.totals;
      daily = parsed.daily;
    } catch (err) {
      warnings.push({
        report: 'performance',
        status: err.status || 502,
        isQuota: Boolean(err.isQuota),
        message: err.message
      });
    }

    return res.status(200).json({
      connected: true,
      accounts,
      locations,
      selectedAccount,
      selectedLocation,
      period: {
        key: range.period,
        label: range.label,
        startDate: range.startDate,
        endDate: range.endDate,
        daysCount: range.daysCount
      },
      metrics: summary,
      daily,
      emptyReason: null,
      fetchedAt: formatIST(new Date()),
      warnings
    });
  } catch (err) {
    console.error('[gbp] Request failed:', err.message);

    if (err.isForbidden) {
      return res.status(403).json({
        error: 'Google Business Profile API denied access. Ensure GBP APIs are enabled and this account has permission to manage a Business Profile.',
        code: 'GBP_FORBIDDEN',
        requiresGbpAuth: true
      });
    }
    if (err.isQuota) {
      return res.status(429).json({
        error: 'Google Business Profile API quota reached. Please retry shortly.',
        code: 'GBP_QUOTA',
        isQuota: true
      });
    }
    return res.status(502).json({
      error: 'Unable to load Google Business Profile data right now. GA4 and Search Console remain unaffected.',
      detail: err.message
    });
  }
}

// ── Unified Dispatcher ───────────────────────────────────────────────────────

function resolveGbpRoute(req) {
  const rawRoute = req.query && req.query.__gbp_route;
  if (rawRoute !== undefined && rawRoute !== null && String(rawRoute).trim() !== '') {
    return String(rawRoute).trim().toLowerCase();
  }
  // Support direct pathname routing (e.g. local serve.js without Vercel rewrites)
  const rawUrl = String(req.url || '');
  const cleanPath = rawUrl.split('?')[0].split('#')[0];
  if (cleanPath === '/api/gbp-auth-start') return 'start';
  if (cleanPath === '/api/gbp-auth-callback') return 'callback';
  if (cleanPath === '/api/gbp-auth-logout') return 'logout';
  return 'data';
}

async function handler(req, res) {
  const route = resolveGbpRoute(req);
  if (route === 'start') return handleAuthStart(req, res);
  if (route === 'callback') return handleAuthCallback(req, res);
  if (route === 'logout') return handleAuthLogout(req, res);
  if (route === 'data') return handleGbpData(req, res);
  return res.status(404).json({ error: 'Not found.' });
}

handler.handleAuthStart = handleAuthStart;
handler.handleAuthCallback = handleAuthCallback;
handler.handleAuthLogout = handleAuthLogout;
handler.handleGbpData = handleGbpData;

module.exports = handler;
