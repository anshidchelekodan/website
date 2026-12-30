/**
 * /api/gbp-auth-callback
 *
 * Dedicated Step 2 of the Google Business Profile OAuth 2.0 flow.
 * Callback URI: https://www.anshidck.com/api/gbp-auth-callback
 *
 * Hardening matches existing /api/auth-callback (F1–F7):
 * - Separate cookie: gbp_session (never touches ga_session or GA4/GSC)
 * - Separate CSRF cookie: gbp_oauth_nonce with domain-separated HMAC state
 * - Host validation against GBP_REDIRECT_URI
 * - Allowlisted OAuth error sanitization
 * - AES-256-GCM encryption of refresh token
 */

'use strict';

const crypto = require('crypto');
const {
  encryptSession,
  createSessionPayload,
  hmac256,
  parseKeyBuffer,
  SESSION_TTL_SECONDS
} = require('./_crypto');
const { parseCookies } = require('./_ga4');
const {
  GBP_SESSION_COOKIE,
  GBP_NONCE_COOKIE,
  deriveGbpStateSecret,
  getGbpOAuthConfig,
  buildCookie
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

module.exports = async function handler(req, res) {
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
};
