/**
 * /api/gbp-auth-logout
 *
 * Disconnects Google Business Profile ONLY — revokes GBP refresh token and
 * clears gbp_session / gbp_oauth_nonce without disturbing ga_session (GA4 / GSC).
 */

'use strict';

const { decryptSession } = require('./_crypto');
const { parseCookies } = require('./_ga4');
const {
  GBP_SESSION_COOKIE,
  GBP_NONCE_COOKIE,
  getGbpOAuthConfig,
  buildCookie
} = require('./_gbp');

module.exports = async function handler(req, res) {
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
};
