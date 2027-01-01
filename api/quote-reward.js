/**
 * /api/quote-reward
 *
 * Manages idempotent server-side scratch-card reward generation, reveal
 * persistence, and status verification for the Quote Builder.
 *
 * Endpoints:
 *   GET  /api/quote-reward?quoteSessionId=<uuid>
 *   POST /api/quote-reward  { action: 'generate' | 'scratch' | 'status', quoteSessionId, rewardToken?, selections? }
 *
 * Security:
 * - Zero client-supplied prices or discounts are trusted.
 * - Uses CSPRNG (crypto.randomInt) via api/_quote-reward.js.
 * - Persistent storage via Apps Script LockService (or configured KV REST API).
 * - Fails safely with HTTP 503 if persistent storage or secrets are missing.
 */

'use strict';

const {
  REWARD_COOKIE_NAME,
  QuoteRewardError,
  getSigningKeyHex,
  requireQuoteSessionId,
  isValidUuidV4,
  calculateQuotePricing,
  resolveFreeAddonDescription,
  rollRewardCandidate,
  isRewardExpired,
  toPublicReward,
  issueRewardToken,
  verifyRewardToken,
  parseCookies,
  setRewardCookie,
  readJsonBody,
  getClientIpHash,
  enforceRateLimit,
  repoGetOrCreateReward,
  repoGetReward,
  repoMarkScratched,
  sendJsonError
} = require('./_quote-reward');

function resolveSessionIdFromRequest(req, bodySessionId, cookieToken) {
  let cookieSessionId = null;
  if (cookieToken) {
    // Reject tampered cookies instead of silently minting a fresh reward.
    const verifiedCookie = verifyRewardToken(cookieToken, null);
    cookieSessionId = verifiedCookie.quoteSessionId;
  }

  if (bodySessionId !== undefined && bodySessionId !== null && bodySessionId !== '') {
    const requestedSessionId = requireQuoteSessionId(bodySessionId);
    // Keep cookie bound if a client sends a different valid session ID only when
    // no tampered token is provided; prefer explicit session ID only if it matches
    // or if no cookie exists.
    if (cookieSessionId && cookieSessionId !== requestedSessionId) {
      throw new QuoteRewardError(
        'This browser already has an active quote reward session.',
        409,
        'SESSION_CONFLICT',
        { activeQuoteSessionId: cookieSessionId }
      );
    }
    return { quoteSessionId: requestedSessionId, cookieSessionId };
  }

  if (cookieSessionId && isValidUuidV4(cookieSessionId)) {
    return { quoteSessionId: cookieSessionId, cookieSessionId };
  }

  throw new QuoteRewardError('A valid quote session ID is required.', 400, 'INVALID_SESSION_ID');
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  try {
    // Verify signing key is configured up front (fail-closed 503).
    getSigningKeyHex();

    const cookies = parseCookies(req.headers && req.headers.cookie);
    const cookieToken = cookies[REWARD_COOKIE_NAME] || '';
    const clientIpHash = getClientIpHash(req);

    if (req.method === 'GET') {
      await enforceRateLimit(req, 'reward_status', 30, 600);

      const urlObj = new URL(req.url || '/api/quote-reward', 'http://localhost');
      const querySessionId = urlObj.searchParams.get('quoteSessionId') || '';

      let quoteSessionId;
      if (cookieToken) {
        const verified = verifyRewardToken(cookieToken, null);
        quoteSessionId = verified.quoteSessionId;
        if (querySessionId && requireQuoteSessionId(querySessionId) !== quoteSessionId) {
          throw new QuoteRewardError(
            'Reward session does not match the active browser session.',
            403,
            'SESSION_MISMATCH'
          );
        }
      } else {
        quoteSessionId = requireQuoteSessionId(querySessionId);
      }

      const reward = await repoGetReward(quoteSessionId, clientIpHash);
      if (!reward) {
        return res.status(200).json({ ok: true, exists: false, reward: null });
      }

      const freshToken = issueRewardToken(reward);
      setRewardCookie(res, freshToken);

      return res.status(200).json({
        ok: true,
        exists: true,
        quoteSessionId: reward.quoteSessionId,
        reward: toPublicReward(reward),
        rewardToken: freshToken
      });
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return res.status(405).json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed.' });
    }

    const body = await readJsonBody(req);
    const action = String(body.action || 'generate').trim().toLowerCase();

    if (action === 'generate') {
      await enforceRateLimit(req, 'reward_generate', 12, 600);

      // Explicitly validate any caller-provided rewardToken (rejects tampering)
      if (body.rewardToken) {
        verifyRewardToken(body.rewardToken, null);
      }

      const { quoteSessionId } = resolveSessionIdFromRequest(req, body.quoteSessionId, cookieToken);

      // Validate selections strictly and compute baseline pricing before rolling
      const basePricing = calculateQuotePricing(body.selections || {});
      if (basePricing.selectedCount === 0) {
        throw new QuoteRewardError(
          'Please select at least one service to generate your quote.',
          400,
          'NO_SERVICES_SELECTED'
        );
      }

      // Generate CSPRNG candidate; repository guarantees idempotency under lock.
      const candidate = rollRewardCandidate(quoteSessionId, basePricing.selections);
      const { reward, isNew } = await repoGetOrCreateReward(quoteSessionId, candidate, clientIpHash);

      // Ensure cookie matches persisted session
      const rewardToken = issueRewardToken(reward);
      setRewardCookie(res, rewardToken);

      // Compute authoritative pricing using persisted reward (no client trust)
      const pricing = calculateQuotePricing(basePricing.selections, reward);
      const publicReward = toPublicReward(reward);
      if (publicReward.type === 'FREE_ADDON') {
        publicReward.description = resolveFreeAddonDescription(basePricing.selections);
      }

      return res.status(200).json({
        ok: true,
        isNew,
        quoteSessionId: reward.quoteSessionId,
        reward: publicReward,
        rewardToken,
        pricing
      });
    }

    if (action === 'scratch') {
      await enforceRateLimit(req, 'reward_scratch', 20, 600);

      const quoteSessionId = requireQuoteSessionId(body.quoteSessionId);
      const presentedToken = body.rewardToken || cookieToken;
      const verified = verifyRewardToken(presentedToken, quoteSessionId);

      // If cookie is also present, ensure it matches the same session & reward
      if (cookieToken && cookieToken !== presentedToken) {
        const verifiedCookie = verifyRewardToken(cookieToken, quoteSessionId);
        if (verifiedCookie.rewardId !== verified.rewardId) {
          throw new QuoteRewardError('Reward token conflict detected.', 403, 'REWARD_CONFLICT');
        }
      }

      if (Date.now() > verified.expiresAtMs) {
        throw new QuoteRewardError('This reward has expired.', 410, 'REWARD_EXPIRED');
      }

      const updated = await repoMarkScratched(quoteSessionId, verified.rewardId, clientIpHash);
      const freshToken = issueRewardToken(updated);
      setRewardCookie(res, freshToken);

      const pricing = body.selections
        ? calculateQuotePricing(body.selections, updated)
        : null;
      const publicReward = toPublicReward(updated);
      if (publicReward.type === 'FREE_ADDON' && pricing) {
        publicReward.description = resolveFreeAddonDescription(pricing.selections);
      }

      return res.status(200).json({
        ok: true,
        quoteSessionId: updated.quoteSessionId,
        reward: publicReward,
        rewardToken: freshToken,
        pricing
      });
    }

    if (action === 'status') {
      await enforceRateLimit(req, 'reward_status', 30, 600);

      const quoteSessionId = requireQuoteSessionId(body.quoteSessionId);
      if (body.rewardToken) {
        verifyRewardToken(body.rewardToken, quoteSessionId);
      }
      if (cookieToken) {
        verifyRewardToken(cookieToken, quoteSessionId);
      }

      const reward = await repoGetReward(quoteSessionId, clientIpHash);
      if (!reward) {
        return res.status(200).json({ ok: true, exists: false, reward: null });
      }

      const freshToken = issueRewardToken(reward);
      setRewardCookie(res, freshToken);

      const pricing = body.selections
        ? calculateQuotePricing(
            body.selections,
            reward.scratched && !isRewardExpired(reward) && !reward.redeemed ? reward : null
          )
        : null;

      return res.status(200).json({
        ok: true,
        exists: true,
        quoteSessionId: reward.quoteSessionId,
        reward: toPublicReward(reward),
        rewardToken: freshToken,
        pricing
      });
    }

    throw new QuoteRewardError(`Unsupported action: ${action}`, 400, 'INVALID_ACTION');
  } catch (err) {
    if (err instanceof QuoteRewardError && err.code === 'SESSION_CONFLICT' && err.activeQuoteSessionId) {
      return res.status(409).json({
        ok: false,
        code: err.code,
        error: err.message,
        activeQuoteSessionId: err.activeQuoteSessionId
      });
    }
    return sendJsonError(res, err);
  }
};
