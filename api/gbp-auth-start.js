/**
 * /api/gbp-auth-start
 *
 * Dedicated Step 1 of the Google Business Profile OAuth 2.0 flow.
 * Completely isolated from /api/auth-start (GA4 + Search Console).
 */

'use strict';

const crypto = require('crypto');
const { hmac256, parseKeyBuffer } = require('./_crypto');
const {
  GBP_NONCE_COOKIE,
  GBP_SCOPE,
  deriveGbpStateSecret,
  getGbpOAuthConfig,
  buildCookie
} = require('./_gbp');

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
};
