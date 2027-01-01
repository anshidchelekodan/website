/**
 * /api/quote-submit
 *
 * Server-validated Quote Builder lead submission with atomic reward redemption.
 *
 * Guarantees:
 * - Strictly ignores all browser-supplied prices, discounts, totals, and reward claims.
 * - Recomputes Original Quote Amount, Discount Amount (<= 5%, excluding ad spend &
 *   third-party pass-through expenses), and Final Quote Amount server-side from
 *   the verified QUOTE_SERVICES table.
 * - Validates reward token authenticity (AES-256-GCM), quoteSessionId binding,
 *   7-day expiry, scratched state, and single-use redemption.
 * - Prevents duplicate submissions and duplicate reward redemption atomically via
 *   Apps Script LockService (lead row appended BEFORE reward marked Redeemed).
 * - If customer submits without scratching, saves Reward Status = "Not Applicable".
 */

'use strict';

const {
  REWARD_COOKIE_NAME,
  QuoteRewardError,
  getSigningKeyHex,
  getKvConfig,
  getScriptUrl,
  getBridgeSecret,
  requireQuoteSessionId,
  requireSubmissionId,
  isExcludedTestEmail,
  validateCustomerDetails,
  calculateQuotePricing,
  resolveFreeAddonDescription,
  normalizeRewardRecord,
  isRewardExpired,
  toPublicReward,
  issueRewardToken,
  verifyRewardToken,
  parseCookies,
  setRewardCookie,
  readJsonBody,
  getClientIpHash,
  enforceRateLimit,
  callAppsScriptBridge,
  buildLeadMessage,
  sendJsonError,
  kvCommand
} = require('./_quote-reward');
const { issuePdfToken, makeQuoteId } = require('./quote-pdf');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method not allowed.' });
  }

  try {
    await enforceRateLimit(req, 'quote_submit', 10, 600);

    // Fail closed with HTTP 503 if the authenticated Apps Script bridge is not configured.
    // Calendar, chatbot, and blog submissions post directly to Apps Script and are unaffected.
    getScriptUrl();
    getBridgeSecret();

    const body = await readJsonBody(req);
    const customer = validateCustomerDetails(body);
    const submissionId = requireSubmissionId(body.submissionId);
    const quoteSessionId = body.quoteSessionId
      ? requireQuoteSessionId(body.quoteSessionId)
      : submissionId;
    const applyReward = body.applyReward !== false;
    const clientIpHash = getClientIpHash(req);

    const cookies = parseCookies(req.headers && req.headers.cookie);
    const cookieToken = cookies[REWARD_COOKIE_NAME] || '';
    const presentedToken = body.rewardToken || '';
    const hasRewardClaim = Boolean(applyReward && (presentedToken || cookieToken));

    // Validate selections and compute baseline server-side quote (ignores client totals/discounts).
    const basePricing = calculateQuotePricing(body.selections || {});

    let validatedReward = null;
    let rewardTokenToVerify = '';

    if (hasRewardClaim) {
      // Fail closed if signing secret / bridge is missing when redeeming a reward.
      getSigningKeyHex();
      rewardTokenToVerify = presentedToken || cookieToken;
      const verified = verifyRewardToken(rewardTokenToVerify, quoteSessionId);

      // Cross-check cookie binding if both cookie and body token are present
      if (presentedToken && cookieToken && presentedToken !== cookieToken) {
        const verifiedCookie = verifyRewardToken(cookieToken, quoteSessionId);
        if (verifiedCookie.rewardId !== verified.rewardId) {
          throw new QuoteRewardError('Reward token conflict detected.', 403, 'REWARD_CONFLICT');
        }
      }

      if (Date.now() > verified.expiresAtMs) {
        throw new QuoteRewardError(
          'Your reward has expired (7-day validity). You can submit your quote without a reward.',
          410,
          'REWARD_EXPIRED'
        );
      }

      // Note: Do not trust verified.scratched alone — Apps Script verifies authoritative
      // Scratched and Redeemed state inside LockService as well.
      validatedReward = verified;
    }

    // Recompute authoritative pricing. Pass reward only if actively applying one.
    const pricing = calculateQuotePricing(basePricing.selections, validatedReward);

    const rewardSummary = validatedReward
      ? {
          rewardId: validatedReward.rewardId,
          rewardType: validatedReward.type,
          rewardDescription:
            pricing.discountPercent > 0
              ? `${pricing.discountPercent}% off eligible service fees`
              : validatedReward.type === 'FREE_CONSULT'
                ? 'Complimentary 1-on-1 strategy consultation'
                : resolveFreeAddonDescription(pricing.selections),
          rewardPercentage: pricing.discountPercent > 0 ? pricing.discountPercent : '',
          originalQuoteAmount: pricing.originalAmount,
          discountAmount: pricing.discountAmount,
          discountedAmount: pricing.discountedAmount,
          roundingAdjustment: pricing.roundingAdjustment,
          finalQuoteAmount: pricing.finalAmount,
          rewardStatus: 'Redeemed',
          rewardGeneratedDate: new Date(validatedReward.generatedAtMs).toISOString(),
          rewardExpiryDate: new Date(validatedReward.expiresAtMs).toISOString()
        }
      : {
          rewardId: '',
          rewardType: '',
          rewardDescription: '',
          rewardPercentage: '',
          originalQuoteAmount: pricing.originalAmount,
          discountAmount: 0,
          discountedAmount: pricing.discountedAmount,
          roundingAdjustment: pricing.roundingAdjustment,
          finalQuoteAmount: pricing.finalAmount,
          rewardStatus: 'Not Applicable',
          rewardGeneratedDate: '',
          rewardExpiryDate: ''
        };

    const message = buildLeadMessage(customer, pricing, rewardSummary);
    const submittedAt = new Date().toISOString();

    // Server-side test email exclusion: allow the full Quote Builder experience
    // (pricing, reward calculation, success response, and PDF generation) WITHOUT
    // appending to production Website Leads or creating/updating QuoteRewards rows.
    if (isExcludedTestEmail(customer.email)) {
      const testPdfToken = issuePdfToken({
        submissionId,
        quoteSessionId,
        issuedAt: submittedAt,
        customer,
        items: pricing.items,
        selectedCount: pricing.selectedCount,
        hasCustom: pricing.hasCustom,
        originalAmount: pricing.originalAmount,
        discountPercent: rewardSummary.rewardPercentage || 0,
        discountAmount: rewardSummary.discountAmount,
        discountedAmount: pricing.discountedAmount,
        roundingAdjustment: pricing.roundingAdjustment,
        finalAmount: rewardSummary.finalQuoteAmount,
        rewardStatus: rewardSummary.rewardStatus,
        reward: validatedReward
          ? {
              rewardId: rewardSummary.rewardId,
              type: rewardSummary.rewardType,
              description: rewardSummary.rewardDescription,
              eligibilityNote: '',
              expiresAt: rewardSummary.rewardExpiryDate
            }
          : null
      });

      return res.status(200).json({
        ok: true,
        testSubmissionExcluded: true,
        submissionId,
        quoteId: makeQuoteId(submissionId),
        quoteSessionId,
        rewardStatus: rewardSummary.rewardStatus,
        pricing: {
          originalAmount: pricing.originalAmount,
          discountAmount: rewardSummary.discountAmount,
          discountedAmount: pricing.discountedAmount,
          roundingAdjustment: pricing.roundingAdjustment,
          selectedCount: pricing.selectedCount,
          finalAmount: rewardSummary.finalQuoteAmount,
          hasCustom: pricing.hasCustom,
          discountPercent: pricing.discountPercent
        },
        reward: validatedReward
          ? {
              rewardId: rewardSummary.rewardId,
              type: rewardSummary.rewardType,
              description: rewardSummary.rewardDescription,
              discountPercent: pricing.discountPercent,
              expiresAt: rewardSummary.rewardExpiryDate,
              scratched: true,
              redeemed: true
            }
          : null,
        pdfToken: testPdfToken
      });
    }

    const sheetPayload = {
      // Legacy-compatible fields preserved intact
      date: submittedAt,
      name: customer.name,
      phone: customer.phone,
      email: customer.email,
      company: customer.company,
      message,
      selections: JSON.stringify(pricing.selections),
      // Quote & Reward columns (Discount Amount stays strictly scratch-card discount only)
      rewardId: rewardSummary.rewardId,
      rewardType: rewardSummary.rewardType,
      rewardDescription: rewardSummary.rewardDescription,
      rewardPercentage: rewardSummary.rewardPercentage,
      originalQuoteAmount: rewardSummary.originalQuoteAmount,
      discountAmount: rewardSummary.discountAmount,
      discountedAmount: rewardSummary.discountedAmount,
      roundingAdjustment: rewardSummary.roundingAdjustment,
      selectedCount: pricing.selectedCount,
      finalQuoteAmount: rewardSummary.finalQuoteAmount,
      rewardStatus: rewardSummary.rewardStatus,
      rewardGeneratedDate: rewardSummary.rewardGeneratedDate,
      rewardExpiryDate: rewardSummary.rewardExpiryDate,
      // Deduplication / audit fields
      quoteSessionId,
      submissionId,
      source: 'quote_builder',
      hasCustomPricing: pricing.hasCustom
    };

    // Optional KV pre-check when KV is configured (still records lead in Google Sheets!)
    if (getKvConfig() && validatedReward) {
      const kvRewardRaw = await kvCommand(['GET', `qb:reward:session:${quoteSessionId}`]);
      if (!kvRewardRaw) {
        throw new QuoteRewardError('Reward record not found in persistent store.', 404, 'REWARD_NOT_FOUND');
      }
      const kvReward = normalizeRewardRecord(JSON.parse(kvRewardRaw));
      if (kvReward.rewardId !== validatedReward.rewardId) {
        throw new QuoteRewardError('Reward session mismatch.', 403, 'REWARD_MISMATCH');
      }
      if (!kvReward.scratched) {
        throw new QuoteRewardError('Please scratch your reward card before applying it.', 400, 'REWARD_NOT_SCRATCHED');
      }
      if (isRewardExpired(kvReward)) {
        throw new QuoteRewardError('Your reward has expired.', 410, 'REWARD_EXPIRED');
      }
      if (kvReward.redeemed && kvReward.submissionId !== submissionId) {
        throw new QuoteRewardError('This reward has already been redeemed.', 409, 'DUPLICATE_REWARD');
      }
    }

    // Primary and ONLY atomic submission path for both reward ("Redeemed") and
    // non-reward ("Not Applicable") Quote Builder submissions:
    // HMAC-authenticated Apps Script LockService writes A–R row FIRST, then marks Redeemed.
    const upstream = await callAppsScriptBridge('quote_submit', {
      lead: sheetPayload,
      clientIpHash
    });

    if (upstream.result === 'duplicate_submission') {
      if (upstream.sameSubmissionReplay === true) {
        const replayReward = upstream.reward ? normalizeRewardRecord(upstream.reward) : null;
        const replayPdfToken = issuePdfToken({
          submissionId,
          quoteSessionId,
          issuedAt: submittedAt,
          customer,
          items: pricing.items,
          selectedCount: pricing.selectedCount,
          hasCustom: pricing.hasCustom,
          originalAmount: pricing.originalAmount,
          discountPercent: rewardSummary.rewardPercentage || 0,
          discountAmount: rewardSummary.discountAmount,
          discountedAmount: rewardSummary.discountedAmount,
          roundingAdjustment: rewardSummary.roundingAdjustment,
          finalAmount: rewardSummary.finalQuoteAmount,
          rewardStatus: upstream.rewardStatus || rewardSummary.rewardStatus,
          reward: validatedReward
            ? {
                rewardId: rewardSummary.rewardId,
                type: rewardSummary.rewardType,
                description: rewardSummary.rewardDescription,
                eligibilityNote: replayReward ? replayReward.eligibilityNote : '',
                expiresAt: rewardSummary.rewardExpiryDate
              }
            : null
        });
        // Safe idempotent retry of the exact same submissionId
        return res.status(200).json({
          ok: true,
          idempotentReplay: true,
          submissionId,
          quoteId: makeQuoteId(submissionId),
          quoteSessionId,
          rewardStatus: upstream.rewardStatus || rewardSummary.rewardStatus,
          pricing: {
            originalAmount: pricing.originalAmount,
            discountAmount: rewardSummary.discountAmount,
            discountedAmount: rewardSummary.discountedAmount,
            roundingAdjustment: rewardSummary.roundingAdjustment,
            selectedCount: pricing.selectedCount,
            finalAmount: rewardSummary.finalQuoteAmount,
            hasCustom: pricing.hasCustom,
            discountPercent: pricing.discountPercent
          },
          reward: replayReward ? toPublicReward(replayReward) : null,
          pdfToken: replayPdfToken
        });
      }
      throw new QuoteRewardError(
        'This quote request has already been submitted.',
        409,
        'DUPLICATE_SUBMISSION'
      );
    }

    if (upstream.result === 'duplicate_reward') {
      throw new QuoteRewardError(
        'This reward has already been redeemed and cannot be used again.',
        409,
        'DUPLICATE_REWARD'
      );
    }

    if (upstream.result === 'expired') {
      throw new QuoteRewardError(
        'Your reward has expired (7-day validity). You can submit your quote without a reward.',
        410,
        'REWARD_EXPIRED'
      );
    }

    if (upstream.result === 'not_scratched') {
      throw new QuoteRewardError(
        'Please reveal your reward card before applying it, or continue without a reward.',
        400,
        'REWARD_NOT_SCRATCHED'
      );
    }

    if (upstream.result === 'not_found' || upstream.result === 'mismatch') {
      throw new QuoteRewardError(
        'Reward could not be verified for this quote session.',
        403,
        'REWARD_VERIFICATION_FAILED'
      );
    }

    if (upstream.result === 'invalid_discount' || upstream.result === 'invalid_input') {
      throw new QuoteRewardError(
        upstream.error || 'Quote validation failed.',
        400,
        'QUOTE_VALIDATION_FAILED'
      );
    }

    if (upstream.result !== 'success') {
      throw new QuoteRewardError(
        upstream.error || 'Quote submission could not be confirmed. Please try again.',
        503,
        'SUBMIT_UNCONFIRMED'
      );
    }

    let updatedReward = null;
    if (upstream.reward) {
      updatedReward = normalizeRewardRecord(upstream.reward);
      const redeemedToken = issueRewardToken(updatedReward);
      setRewardCookie(res, redeemedToken);

      // Update KV mirror only AFTER Google Sheets lead row is confirmed saved.
      if (getKvConfig()) {
        const ttlSec = Math.max(3600, Math.ceil((updatedReward.expiresAtMs - Date.now()) / 1000));
        await kvCommand([
          'SET',
          `qb:reward:session:${quoteSessionId}`,
          JSON.stringify(updatedReward),
          'EX',
          String(ttlSec)
        ]);
      }
    }

    const pdfToken = issuePdfToken({
      submissionId,
      quoteSessionId,
      issuedAt: submittedAt,
      customer,
      items: pricing.items,
      selectedCount: pricing.selectedCount,
      hasCustom: pricing.hasCustom,
      originalAmount: pricing.originalAmount,
      discountPercent: rewardSummary.rewardPercentage || 0,
      discountAmount: rewardSummary.discountAmount,
      discountedAmount: rewardSummary.discountedAmount,
      roundingAdjustment: rewardSummary.roundingAdjustment,
      finalAmount: rewardSummary.finalQuoteAmount,
      rewardStatus: rewardSummary.rewardStatus,
      reward: validatedReward
        ? {
            rewardId: rewardSummary.rewardId,
            type: rewardSummary.rewardType,
            description: rewardSummary.rewardDescription,
            eligibilityNote: updatedReward ? updatedReward.eligibilityNote : '',
            expiresAt: rewardSummary.rewardExpiryDate
          }
        : null
    });

    return res.status(200).json({
      ok: true,
      submissionId,
      quoteId: makeQuoteId(submissionId),
      quoteSessionId,
      rewardStatus: rewardSummary.rewardStatus,
      pricing: {
        originalAmount: pricing.originalAmount,
        discountAmount: rewardSummary.discountAmount,
        discountedAmount: rewardSummary.discountedAmount,
        roundingAdjustment: rewardSummary.roundingAdjustment,
        selectedCount: pricing.selectedCount,
        finalAmount: rewardSummary.finalQuoteAmount,
        hasCustom: pricing.hasCustom,
        discountPercent: pricing.discountPercent
      },
      reward: updatedReward ? toPublicReward(updatedReward) : null,
      pdfToken
    });
  } catch (err) {
    return sendJsonError(res, err);
  }
};
