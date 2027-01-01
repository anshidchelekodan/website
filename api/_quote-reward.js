/**
 * api/_quote-reward.js
 *
 * Private shared pricing, reward generation, cryptographic token verification,
 * rate limiting, and persistent storage bridge for the Quote Builder.
 *
 * Vercel does NOT expose files whose names begin with _ as HTTP endpoints.
 *
 * Persistence Policy:
 * - Primary backend: Existing Google Sheets Apps Script Web App with LockService.
 * - Optional backend: Upstash/Vercel KV REST API (ONLY when both KV_REST_API_URL
 *   and KV_REST_API_TOKEN are explicitly configured).
 * - NO local JSON files, NO /tmp storage, NO in-memory fallback for rewards or submissions.
 * - Fails safely with HTTP 503 if persistent storage or required secrets are missing.
 */

'use strict';

const crypto = require('crypto');
const { encryptToken, decryptToken, hmac256 } = require('./_crypto');

// ── Trusted Server-Side Pricing Table ────────────────────────────────────────
// Verified directly against D:\website\pricing\index.html (wPrices, lines 1819-1826).
// Zero invented prices. Browser-supplied prices/discounts/totals are NEVER trusted.

const QUOTE_SERVICES = Object.freeze({
  seo: Object.freeze({
    id: 'seo',
    label: 'SEO',
    category: 'service_fee',
    discountEligible: true,
    plans: Object.freeze({
      Starter: 14999,
      Growth: 24999,
      Premium: 'Custom'
    })
  }),
  meta: Object.freeze({
    id: 'meta',
    label: 'Meta Ads Management',
    category: 'service_fee',
    discountEligible: true,
    defaultBilling: 'Monthly',
    billingPeriods: Object.freeze({
      Daily: Object.freeze({
        periodLabel: '/day',
        plans: Object.freeze({
          Starter: 299,
          Growth: 499,
          Premium: 749
        })
      }),
      Weekly: Object.freeze({
        periodLabel: '/week',
        plans: Object.freeze({
          Starter: 1499,
          Growth: 2499,
          Premium: 3999
        })
      }),
      Monthly: Object.freeze({
        periodLabel: '/mo',
        plans: Object.freeze({
          Starter: 4999,
          Growth: 9999,
          Premium: 14999
        })
      })
    }),
    plans: Object.freeze({
      Starter: 4999,
      Growth: 9999,
      Premium: 14999
    })
  }),
  google: Object.freeze({
    id: 'google',
    label: 'Google Ads',
    category: 'service_fee',
    discountEligible: true,
    plans: Object.freeze({
      Starter: 14999,
      Growth: 29999,
      Premium: 'Custom'
    })
  }),
  web: Object.freeze({
    id: 'web',
    label: 'Web Design',
    category: 'service_fee',
    discountEligible: true,
    plans: Object.freeze({
      Starter: 14999,
      Growth: 29999,
      Premium: 49999
    })
  }),
  social: Object.freeze({
    id: 'social',
    label: 'Social Media',
    category: 'service_fee',
    discountEligible: true,
    plans: Object.freeze({
      Starter: 11999,
      Growth: 19999,
      Premium: 'Custom'
    })
  }),
  video: Object.freeze({
    id: 'video',
    label: 'Video Production',
    category: 'service_fee',
    discountEligible: true,
    plans: Object.freeze({
      Starter: 9999,
      Growth: 24999,
      Premium: 'Custom'
    })
  })
});

const ALLOWED_SERVICE_IDS = Object.freeze(Object.keys(QUOTE_SERVICES));

// ── Reward Pool & Constants ──────────────────────────────────────────────────

const MAX_DISCOUNT_PERCENT = 5;
const REWARD_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const REWARD_COOKIE_NAME = 'qb_reward_session';
const TOKEN_VERSION = 1;
const EXCLUSION_NOTICE =
  'Percentage discounts apply to eligible service fees only. Advertising spend and third-party pass-through expenses are excluded.';

const FREE_ADDON_FALLBACK = 'Complimentary Service-Specific Consultation';

const FREE_ADDON_BY_SERVICE = Object.freeze({
  meta: 'Free Meta Pixel & Conversion Tracking Readiness Setup',
  google: 'Free Google Ads Conversion Tracking Readiness Check',
  seo: 'Free Basic SEO Audit',
  social: 'Free Social Media Profile Audit',
  web: 'Free Google Analytics 4 Setup Readiness Check',
  branding: 'Free Basic Brand Identity Review'
});

const FREE_ADDON_PRIORITY = Object.freeze(['meta', 'google', 'seo', 'social', 'web', 'branding']);

function resolveFreeAddonDescription(selections) {
  if (!selections || typeof selections !== 'object') {
    return FREE_ADDON_FALLBACK;
  }
  for (const id of FREE_ADDON_PRIORITY) {
    const entry = selections[id];
    if (entry && entry.sel && FREE_ADDON_BY_SERVICE[id]) {
      return FREE_ADDON_BY_SERVICE[id];
    }
  }
  return FREE_ADDON_FALLBACK;
}

const REWARD_POOL = Object.freeze([
  Object.freeze({
    type: 'PCT_5',
    weight: 20, // 0..19
    label: '5% Discount',
    description: '5% off eligible service fees',
    discountPercent: 5,
    eligibilityNote: 'Applies to eligible service fees only. Advertising spend and third-party pass-through expenses are excluded.'
  }),
  Object.freeze({
    type: 'PCT_3',
    weight: 25, // 20..44
    label: '3% Discount',
    description: '3% off eligible service fees',
    discountPercent: 3,
    eligibilityNote: 'Applies to eligible service fees only. Advertising spend and third-party pass-through expenses are excluded.'
  }),
  Object.freeze({
    type: 'PCT_2',
    weight: 25, // 45..69
    label: '2% Discount',
    description: '2% off eligible service fees',
    discountPercent: 2,
    eligibilityNote: 'Applies to eligible service fees only. Advertising spend and third-party pass-through expenses are excluded.'
  }),
  Object.freeze({
    type: 'FREE_CONSULT',
    weight: 15, // 70..84
    label: 'Free Consultation',
    description: 'Complimentary 1-on-1 strategy consultation',
    discountPercent: 0,
    eligibilityNote: 'Eligible with any selected quote service. Non-monetary reward (INR 0 deducted from quote estimate). Cannot be stacked or redeemed for cash.'
  }),
  Object.freeze({
    type: 'FREE_ADDON',
    weight: 15, // 85..99
    label: 'Free Eligible Add-On',
    description: FREE_ADDON_FALLBACK,
    discountPercent: 0,
    eligibilityNote: 'Eligible with any active service quote. Non-monetary value-add delivered during onboarding (INR 0 deducted from quote estimate). Cannot be stacked or redeemed for cash.'
  })
]);

const REWARD_BY_TYPE = Object.freeze(
  REWARD_POOL.reduce((acc, item) => {
    acc[item.type] = item;
    return acc;
  }, Object.create(null))
);

// ── Errors ───────────────────────────────────────────────────────────────────

class QuoteRewardError extends Error {
  constructor(message, statusCode = 400, code = 'BAD_REQUEST', extra = null) {
    super(message);
    this.name = 'QuoteRewardError';
    this.statusCode = statusCode;
    this.code = code;
    if (extra && typeof extra === 'object') {
      Object.assign(this, extra);
    }
  }
}

// ── Secret & Configuration Resolution (Fail-Closed) ──────────────────────────

function deriveDomainKeyHex(rawSecret, domain) {
  return crypto
    .createHash('sha256')
    .update(`${domain}:${rawSecret}`)
    .digest('hex');
}

function getSigningKeyHex() {
  const raw =
    process.env.QUOTE_REWARD_SECRET ||
    process.env.TOKEN_ENCRYPTION_KEY ||
    process.env.SESSION_SECRET ||
    '';
  if (typeof raw !== 'string' || raw.trim().length < 16) {
    throw new QuoteRewardError(
      'Reward service is not configured. Missing signing secret.',
      503,
      'SERVICE_UNCONFIGURED'
    );
  }
  return deriveDomainKeyHex(raw.trim(), 'anshidck-quote-reward-token-v1');
}

function getScriptUrl() {
  const url = String(process.env.QUOTE_SCRIPT_URL || '').trim();
  if (!url) {
    throw new QuoteRewardError(
      'Lead submission service is not configured.',
      503,
      'STORAGE_UNCONFIGURED'
    );
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new QuoteRewardError(
      'Lead submission endpoint configuration is invalid.',
      503,
      'STORAGE_UNCONFIGURED'
    );
  }
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') &&
    process.env.NODE_ENV !== 'production' &&
    process.env.VERCEL !== '1';
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new QuoteRewardError(
      'Lead submission endpoint must use HTTPS.',
      503,
      'STORAGE_UNCONFIGURED'
    );
  }
  return url;
}

function getBridgeSecret() {
  const secret = String(process.env.QUOTE_REWARD_BRIDGE_SECRET || '').trim();
  if (secret.length < 16) {
    throw new QuoteRewardError(
      'Reward persistence bridge is not configured.',
      503,
      'BRIDGE_UNCONFIGURED'
    );
  }
  return secret;
}

function getKvConfig() {
  const url = String(process.env.KV_REST_API_URL || '').trim().replace(/\/+$/, '');
  const token = String(process.env.KV_REST_API_TOKEN || '').trim();
  if (url && token) {
    return { url, token };
  }
  return null;
}

function getPersistenceMode() {
  if (getKvConfig()) {
    return 'kv';
  }
  // Validates Apps Script URL & bridge secret — fails closed with 503 if absent.
  getScriptUrl();
  getBridgeSecret();
  return 'apps_script';
}

const EXCLUDED_TEST_EMAILS = Object.freeze(new Set([
  'anshidchelekodan@gmail.com',
  'anshidck727@gmail.com',
  'sanuck521@gmail.com',
  'adverixxmedia@gmail.com',
  'adverixmediawork@gmail.com'
]));

function isExcludedTestEmail(email) {
  if (typeof email !== 'string') return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  return EXCLUDED_TEST_EMAILS.has(normalized);
}

// ── Strict Input Validation ──────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_BODY_BYTES = 16 * 1024;

function isValidUuidV4(value) {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

function requireQuoteSessionId(value) {
  if (!isValidUuidV4(value)) {
    throw new QuoteRewardError(
      'A valid quote session ID is required.',
      400,
      'INVALID_SESSION_ID'
    );
  }
  return value.trim().toLowerCase();
}

function requireSubmissionId(value) {
  if (!isValidUuidV4(value)) {
    throw new QuoteRewardError(
      'A valid submission ID is required.',
      400,
      'INVALID_SUBMISSION_ID'
    );
  }
  return value.trim().toLowerCase();
}

function safeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function cleanText(value, maxLen) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new QuoteRewardError('Invalid text field format.', 400, 'INVALID_INPUT');
  }
  // Strip control characters except newlines in multi-line fields
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, maxLen);
}

function sanitizeSelections(rawSelections) {
  if (!rawSelections || typeof rawSelections !== 'object' || Array.isArray(rawSelections)) {
    throw new QuoteRewardError(
      'Service selections must be a valid object.',
      400,
      'INVALID_SELECTIONS'
    );
  }

  const keys = Object.keys(rawSelections);
  if (keys.length > ALLOWED_SERVICE_IDS.length + 2) {
    throw new QuoteRewardError(
      'Unexpected number of service selections.',
      400,
      'INVALID_SELECTIONS'
    );
  }

  const normalized = Object.create(null);
  let selectedCount = 0;

  for (const key of keys) {
    // Reject prototype-pollution and unknown service IDs strictly
    if (!Object.prototype.hasOwnProperty.call(QUOTE_SERVICES, key)) {
      throw new QuoteRewardError(
        `Unsupported service ID: ${String(key).slice(0, 32)}`,
        400,
        'UNKNOWN_SERVICE'
      );
    }

    const entry = rawSelections[key];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new QuoteRewardError(
        `Invalid selection payload for service: ${key}`,
        400,
        'INVALID_SELECTIONS'
      );
    }

    const isSelected = Boolean(entry.sel);
    const planName = typeof entry.plan === 'string' ? entry.plan.trim() : 'Starter';
    const serviceDef = QUOTE_SERVICES[key];

    if (serviceDef.billingPeriods) {
      const rawBilling = entry.billing !== undefined && entry.billing !== null && String(entry.billing).trim() !== ''
        ? String(entry.billing).trim()
        : serviceDef.defaultBilling;
      const billingKey = Object.keys(serviceDef.billingPeriods).find(
        b => b.toLowerCase() === rawBilling.toLowerCase()
      );
      if (!billingKey) {
        throw new QuoteRewardError(
          `Unsupported billing period "${rawBilling.slice(0, 32)}" for service "${key}".`,
          400,
          'UNKNOWN_BILLING'
        );
      }
      const periodPlans = serviceDef.billingPeriods[billingKey].plans;
      if (!Object.prototype.hasOwnProperty.call(periodPlans, planName)) {
        throw new QuoteRewardError(
          `Unsupported plan "${planName.slice(0, 32)}" for service "${key}".`,
          400,
          'UNKNOWN_PLAN'
        );
      }
      normalized[key] = { sel: isSelected, plan: planName, billing: billingKey };
    } else {
      if (!Object.prototype.hasOwnProperty.call(serviceDef.plans, planName)) {
        throw new QuoteRewardError(
          `Unsupported plan "${planName.slice(0, 32)}" for service "${key}".`,
          400,
          'UNKNOWN_PLAN'
        );
      }
      normalized[key] = { sel: isSelected, plan: planName };
    }
    if (isSelected) selectedCount++;
  }

  // Ensure every allowed service has an explicit normalized entry
  for (const id of ALLOWED_SERVICE_IDS) {
    if (!Object.prototype.hasOwnProperty.call(normalized, id)) {
      const svc = QUOTE_SERVICES[id];
      normalized[id] = svc.billingPeriods
        ? { sel: false, plan: 'Starter', billing: svc.defaultBilling }
        : { sel: false, plan: 'Starter' };
    }
  }

  // Return plain JSON-safe object
  const plain = {};
  for (const id of ALLOWED_SERVICE_IDS) {
    plain[id] = normalized[id];
  }
  return { selections: plain, selectedCount };
}

function validateCustomerDetails(body) {
  const name = cleanText(body.name, 120);
  const phone = cleanText(body.phone, 40);
  const email = cleanText(body.email, 160);
  const company = cleanText(body.company, 160);

  if (name.length < 2) {
    throw new QuoteRewardError('Please enter your full name.', 400, 'INVALID_NAME');
  }
  const phoneDigits = phone.replace(/\D/g, '');
  if (phoneDigits.length < 7 || phoneDigits.length > 15) {
    throw new QuoteRewardError('Please enter a valid phone number.', 400, 'INVALID_PHONE');
  }
  if (email && !EMAIL_RE.test(email)) {
    throw new QuoteRewardError('Please enter a valid email address.', 400, 'INVALID_EMAIL');
  }

  return { name, phone, email, company };
}

// ── Trusted Server-Side Pricing Calculation ──────────────────────────────────

/**
 * Recompute quote totals exclusively from QUOTE_SERVICES.
 * Advertising spend and third-party pass-through amounts (if explicitly passed)
 * are strictly excluded from percentage discounts.
 */
function calculateQuotePricing(rawSelections, reward = null, options = {}) {
  const { selections, selectedCount } = sanitizeSelections(rawSelections);

  const items = [];
  let eligibleSubtotal = 0;
  let originalAmount = 0;
  let hasCustom = false;

  for (const id of ALLOWED_SERVICE_IDS) {
    const sel = selections[id];
    if (!sel.sel) continue;

    const svc = QUOTE_SERVICES[id];
    let price;
    let billing = null;
    let periodLabel = '';
    if (svc.billingPeriods) {
      billing = sel.billing || svc.defaultBilling;
      const periodDef = svc.billingPeriods[billing];
      price = periodDef.plans[sel.plan];
      periodLabel = periodDef.periodLabel;
    } else {
      price = svc.plans[sel.plan];
    }
    const isCustom = price === 'Custom';

    if (isCustom) {
      hasCustom = true;
    } else if (typeof price === 'number' && Number.isFinite(price) && price >= 0) {
      originalAmount += price;
      if (svc.discountEligible) {
        eligibleSubtotal += price;
      }
    }

    const item = {
      id: svc.id,
      label: svc.label,
      plan: sel.plan,
      price: isCustom ? 'Custom' : price,
      category: svc.category,
      discountEligible: svc.discountEligible && !isCustom
    };
    if (billing) {
      item.billing = billing;
      item.periodLabel = periodLabel;
    }
    items.push(item);
  }

  // Optional explicit ad spend / third-party pass-through exclusion guard.
  // Never included in eligibleSubtotal and never discounted.
  const excludedPassThrough = sanitizeNonNegativePassThrough(options.passThroughAmount);
  if (excludedPassThrough > 0) {
    originalAmount += excludedPassThrough;
  }

  let effectivePercent = 0;
  let discountAmount = 0;
  let discountAppliesToCustomNote = '';

  if (reward && typeof reward === 'object') {
    const canonical = REWARD_BY_TYPE[reward.type];
    if (canonical && canonical.discountPercent > 0) {
      // Hard cap: monetary discount can NEVER exceed 5%
      effectivePercent = Math.min(canonical.discountPercent, MAX_DISCOUNT_PERCENT);
      if (eligibleSubtotal > 0) {
        const rawDiscount = Math.round((eligibleSubtotal * effectivePercent) / 100);
        const maxAllowed = Math.floor((eligibleSubtotal * MAX_DISCOUNT_PERCENT) / 100);
        discountAmount = Math.max(0, Math.min(rawDiscount, maxAllowed));
      } else if (hasCustom) {
        discountAppliesToCustomNote = `${effectivePercent}% discount will apply to eligible service fees in your final custom quote.`;
      }
    }
  }

  const discountedAmount = Math.max(0, originalAmount - discountAmount);
  const roundingAdjustment =
    selectedCount >= 2 && discountedAmount > 0
      ? discountedAmount - Math.floor(discountedAmount / 100) * 100
      : 0;
  const finalAmount = discountedAmount - roundingAdjustment;

  // Guard invariants:
  // 1) Discount must never exceed 5% of eligible service fees.
  // 2) Multi-service rounding adjustment is strictly 0..99 and never applied to < 2 services.
  if (eligibleSubtotal > 0 && discountAmount > Math.floor((eligibleSubtotal * MAX_DISCOUNT_PERCENT) / 100)) {
    throw new QuoteRewardError('Discount validation invariant violated.', 500, 'PRICING_INVARIANT');
  }
  if (roundingAdjustment < 0 || roundingAdjustment >= 100 || (selectedCount < 2 && roundingAdjustment !== 0)) {
    throw new QuoteRewardError('Rounding validation invariant violated.', 500, 'PRICING_INVARIANT');
  }

  return {
    selections,
    selectedCount,
    items,
    hasCustom,
    originalAmount,
    eligibleSubtotal,
    excludedPassThrough,
    discountPercent: effectivePercent,
    discountAmount,
    discountedAmount,
    roundingAdjustment,
    finalAmount,
    discountAppliesToCustomNote,
    exclusionNotice: EXCLUSION_NOTICE
  };
}

function sanitizeNonNegativePassThrough(value) {
  if (value === undefined || value === null || value === '' || value === 0) return 0;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num);
}

// ── Reward Generation (CSPRNG) ───────────────────────────────────────────────

function rollRewardCandidate(quoteSessionId, selections = null) {
  const roll = crypto.randomInt(100); // Uniform 0..99, CSPRNG
  let cumulative = 0;
  let chosen = REWARD_POOL[REWARD_POOL.length - 1];

  for (const candidate of REWARD_POOL) {
    cumulative += candidate.weight;
    if (roll < cumulative) {
      chosen = candidate;
      break;
    }
  }

  const now = Date.now();
  const expiresAt = now + REWARD_TTL_MS;
  const rewardId = `RWD-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const description = chosen.type === 'FREE_ADDON'
    ? resolveFreeAddonDescription(selections)
    : chosen.description;

  return {
    rewardId,
    quoteSessionId,
    type: chosen.type,
    label: chosen.label,
    description,
    discountPercent: Math.min(chosen.discountPercent, MAX_DISCOUNT_PERCENT),
    eligibilityNote: chosen.eligibilityNote,
    generatedAt: new Date(now).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    generatedAtMs: now,
    expiresAtMs: expiresAt,
    scratched: false,
    scratchedAt: '',
    redeemed: false,
    redeemedAt: '',
    submissionId: ''
  };
}

function normalizeRewardRecord(raw) {
  if (!raw || typeof raw !== 'object') {
    throw new QuoteRewardError('Invalid persisted reward record.', 503, 'STORAGE_CORRUPT');
  }
  const canonical = REWARD_BY_TYPE[raw.type];
  if (!canonical) {
    throw new QuoteRewardError('Unknown persisted reward type.', 503, 'STORAGE_CORRUPT');
  }
  const generatedMs = Date.parse(raw.generatedAt || raw.rewardGeneratedDate || '');
  const expiresMs = Date.parse(raw.expiresAt || raw.rewardExpiryDate || '');
  if (!Number.isFinite(generatedMs) || !Number.isFinite(expiresMs)) {
    throw new QuoteRewardError('Persisted reward timestamps are invalid.', 503, 'STORAGE_CORRUPT');
  }
  return {
    rewardId: String(raw.rewardId || '').trim(),
    quoteSessionId: String(raw.quoteSessionId || '').trim().toLowerCase(),
    type: canonical.type,
    label: canonical.label,
    description: canonical.description,
    discountPercent: Math.min(canonical.discountPercent, MAX_DISCOUNT_PERCENT),
    eligibilityNote: canonical.eligibilityNote,
    generatedAt: new Date(generatedMs).toISOString(),
    expiresAt: new Date(expiresMs).toISOString(),
    generatedAtMs: generatedMs,
    expiresAtMs: expiresMs,
    scratched: raw.scratched === true || String(raw.scratched).toLowerCase() === 'true',
    scratchedAt: raw.scratchedAt ? String(raw.scratchedAt) : '',
    redeemed: raw.redeemed === true || String(raw.redeemed).toLowerCase() === 'true',
    redeemedAt: raw.redeemedAt ? String(raw.redeemedAt) : '',
    submissionId: raw.submissionId ? String(raw.submissionId) : ''
  };
}

function isRewardExpired(reward, nowMs = Date.now()) {
  return !reward || typeof reward.expiresAtMs !== 'number' || nowMs > reward.expiresAtMs;
}

function toPublicReward(reward) {
  const expired = isRewardExpired(reward);
  return {
    rewardId: reward.rewardId,
    quoteSessionId: reward.quoteSessionId,
    type: reward.type,
    label: reward.label,
    description: reward.description,
    discountPercent: reward.discountPercent,
    eligibilityNote: reward.eligibilityNote,
    generatedAt: reward.generatedAt,
    expiresAt: reward.expiresAt,
    scratched: reward.scratched,
    scratchedAt: reward.scratchedAt || null,
    redeemed: reward.redeemed,
    redeemedAt: reward.redeemedAt || null,
    expired,
    exclusionNotice: EXCLUSION_NOTICE
  };
}

// ── AES-256-GCM Reward Token Binding & Tamper Detection ──────────────────────

function issueRewardToken(reward) {
  const keyHex = getSigningKeyHex();
  const payload = {
    v: TOKEN_VERSION,
    rewardId: reward.rewardId,
    quoteSessionId: reward.quoteSessionId,
    type: reward.type,
    discountPercent: Math.min(reward.discountPercent, MAX_DISCOUNT_PERCENT),
    generatedAtMs: reward.generatedAtMs,
    expiresAtMs: reward.expiresAtMs,
    scratched: Boolean(reward.scratched),
    redeemed: Boolean(reward.redeemed)
  };
  return encryptToken(JSON.stringify(payload), keyHex);
}

function verifyRewardToken(token, expectedQuoteSessionId) {
  if (typeof token !== 'string' || token.trim().length < 20) {
    throw new QuoteRewardError('Missing or malformed reward token.', 403, 'INVALID_REWARD_TOKEN');
  }
  const keyHex = getSigningKeyHex();
  let parsed;
  try {
    const plaintext = decryptToken(token.trim(), keyHex);
    parsed = JSON.parse(plaintext);
  } catch {
    throw new QuoteRewardError(
      'Reward token verification failed. Possible tampering detected.',
      403,
      'INVALID_REWARD_TOKEN'
    );
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.v !== TOKEN_VERSION ||
    typeof parsed.rewardId !== 'string' ||
    !parsed.rewardId ||
    typeof parsed.quoteSessionId !== 'string' ||
    !Object.prototype.hasOwnProperty.call(REWARD_BY_TYPE, parsed.type) ||
    typeof parsed.expiresAtMs !== 'number' ||
    typeof parsed.generatedAtMs !== 'number'
  ) {
    throw new QuoteRewardError('Reward token payload is invalid.', 403, 'INVALID_REWARD_TOKEN');
  }

  if (expectedQuoteSessionId && !safeEqualStrings(parsed.quoteSessionId, expectedQuoteSessionId)) {
    throw new QuoteRewardError(
      'Reward token does not belong to this quote session.',
      403,
      'SESSION_MISMATCH'
    );
  }

  const canonical = REWARD_BY_TYPE[parsed.type];
  if (parsed.discountPercent !== canonical.discountPercent || parsed.discountPercent > MAX_DISCOUNT_PERCENT) {
    throw new QuoteRewardError('Reward token discount integrity mismatch.', 403, 'INVALID_REWARD_TOKEN');
  }

  return parsed;
}

// ── Cookies & Request Parsing Helpers ────────────────────────────────────────

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function setRewardCookie(res, token) {
  const isProd = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';
  const maxAge = Math.floor(REWARD_TTL_MS / 1000);
  const attrs = [
    `${REWARD_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`
  ];
  if (isProd) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (req.body !== undefined && req.body !== null) {
      if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
        return resolve(req.body);
      }
      if (typeof req.body === 'string') {
        if (Buffer.byteLength(req.body, 'utf8') > MAX_BODY_BYTES) {
          return reject(new QuoteRewardError('Request payload is too large.', 413, 'PAYLOAD_TOO_LARGE'));
        }
        try {
          return resolve(JSON.parse(req.body || '{}'));
        } catch {
          return reject(new QuoteRewardError('Invalid JSON payload.', 400, 'INVALID_JSON'));
        }
      }
    }

    let size = 0;
    const chunks = [];
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        reject(new QuoteRewardError('Request payload is too large.', 413, 'PAYLOAD_TOO_LARGE'));
        if (typeof req.destroy === 'function') req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new QuoteRewardError('Request body must be a JSON object.', 400, 'INVALID_JSON'));
        }
        resolve(parsed);
      } catch {
        reject(new QuoteRewardError('Invalid JSON payload.', 400, 'INVALID_JSON'));
      }
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new QuoteRewardError('Failed to read request body.', 400, 'INVALID_BODY'));
    });
  });
}

function getClientIpHash(req) {
  const fwd = req.headers && req.headers['x-forwarded-for'];
  const rawIp = typeof fwd === 'string' && fwd.trim()
    ? fwd.split(',')[0].trim()
    : (req.headers && req.headers['x-real-ip']) || (req.socket && req.socket.remoteAddress) || 'unknown';
  const salt = process.env.QUOTE_REWARD_BRIDGE_SECRET || process.env.SESSION_SECRET || 'rate-limit-salt';
  return hmac256(String(rawIp), salt).slice(0, 24);
}

// ── Rate Limiting (KV Distributed OR Apps Script Cache; Edge Burst Guard) ────
// NOTE: The in-process map below is ONLY a supplementary hot-instance burst
// limiter to reject rapid floods before calling upstream. It is NEVER used
// for reward or submission persistence.

const edgeBuckets = new Map();

function checkEdgeBurstLimit(bucketKey, maxRequests, windowMs) {
  const now = Date.now();
  // Periodic pruning
  if (edgeBuckets.size > 5000) {
    for (const [k, v] of edgeBuckets.entries()) {
      if (v.resetAt <= now) edgeBuckets.delete(k);
    }
  }
  let entry = edgeBuckets.get(bucketKey);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowMs };
    edgeBuckets.set(bucketKey, entry);
  }
  entry.count++;
  if (entry.count > maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    throw new QuoteRewardError(
      'Too many requests. Please wait a moment and try again.',
      429,
      'RATE_LIMITED',
      { retryAfterSec }
    );
  }
}

async function kvCommand(args) {
  const kv = getKvConfig();
  if (!kv) {
    throw new QuoteRewardError('KV store is not configured.', 503, 'STORAGE_UNCONFIGURED');
  }
  const timeoutMs = getUpstreamTimeoutMs();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(kv.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${kv.token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(args),
      signal: controller.signal
    });
    if (!resp.ok) {
      throw new QuoteRewardError(`KV storage error (HTTP ${resp.status}).`, 503, 'STORAGE_ERROR');
    }
    const data = await resp.json();
    if (data && data.error) {
      throw new QuoteRewardError('KV storage returned an error.', 503, 'STORAGE_ERROR');
    }
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

async function enforceRateLimit(req, action, maxRequests, windowSec) {
  const ipHash = getClientIpHash(req);
  const bucketKey = `qb:rl:${action}:${ipHash}`;

  // Supplementary hot-instance burst protection
  checkEdgeBurstLimit(bucketKey, maxRequests, windowSec * 1000);

  // Distributed rate limit when KV is configured (Apps Script enforces its own
  // cross-instance rate limit using CacheService on every bridge call).
  if (getKvConfig()) {
    try {
      const count = await kvCommand(['INCR', bucketKey]);
      if (Number(count) === 1) {
        await kvCommand(['EXPIRE', bucketKey, String(windowSec)]);
      }
      if (Number(count) > maxRequests) {
        throw new QuoteRewardError(
          'Too many requests. Please wait a moment and try again.',
          429,
          'RATE_LIMITED',
          { retryAfterSec: windowSec }
        );
      }
    } catch (err) {
      if (err instanceof QuoteRewardError && err.code === 'RATE_LIMITED') {
        throw err;
      }
      // Fail safely on KV errors rather than allowing unbounded abuse
      throw new QuoteRewardError(
        'Reward service is temporarily unavailable. Please try again shortly.',
        503,
        'STORAGE_UNAVAILABLE'
      );
    }
  }
}

// ── Upstream Apps Script Signed Bridge (Timeouts + Idempotent Retries) ───────

function getUpstreamTimeoutMs() {
  const raw = Number(process.env.QUOTE_SCRIPT_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 500 && raw <= 30000) return Math.round(raw);
  return 10000;
}

function getUpstreamMaxRetries() {
  const raw = Number(process.env.QUOTE_SCRIPT_MAX_RETRIES);
  if (Number.isFinite(raw) && raw >= 0 && raw <= 4) return Math.round(raw);
  return 2;
}

function signBridgeRequest(action, bodyObj, bridgeSecret) {
  const timestamp = String(Date.now());
  const nonce = crypto.randomBytes(12).toString('hex');
  const payloadJson = JSON.stringify(bodyObj);
  const signatureInput = `${timestamp}.${nonce}.${action}.${payloadJson}`;
  const signature = hmac256(signatureInput, bridgeSecret);
  return {
    action,
    payloadJson,
    bridgeAuth: {
      timestamp,
      nonce,
      signature
    }
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callAppsScriptBridge(action, payload, options = {}) {
  const scriptUrl = getScriptUrl();
  const bridgeSecret = getBridgeSecret();
  const timeoutMs = options.timeoutMs || getUpstreamTimeoutMs();
  const maxRetries = options.maxRetries !== undefined ? options.maxRetries : getUpstreamMaxRetries();

  let lastError = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // Mint a fresh timestamp + nonce per attempt so retries after LOCK_BUSY or
    // timeout are not rejected by Apps Script's nonce replay cache. The logical
    // operation stays strictly idempotent via quoteSessionId / submissionId.
    const signedBody = signBridgeRequest(action, payload, bridgeSecret);
    const bodyJson = JSON.stringify(signedBody);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(scriptUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain;charset=utf-8'
        },
        body: bodyJson,
        redirect: 'follow',
        signal: controller.signal
      });

      const rawText = (await response.text()).trim();

      if (response.status >= 500 || response.status === 429) {
        throw new QuoteRewardError(
          `Upstream persistence temporarily busy (HTTP ${response.status}).`,
          503,
          'UPSTREAM_TRANSIENT',
          { retryable: true }
        );
      }

      if (!response.ok) {
        throw new QuoteRewardError(
          `Upstream persistence rejected request (HTTP ${response.status}).`,
          503,
          'UPSTREAM_ERROR',
          { retryable: false }
        );
      }

      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new QuoteRewardError(
          'Reward persistence backend returned an invalid response. Please ensure the updated Apps Script is deployed.',
          503,
          'UPSTREAM_INVALID_RESPONSE',
          { retryable: false }
        );
      }

      if (!parsed || typeof parsed !== 'object') {
        throw new QuoteRewardError(
          'Reward persistence backend returned an empty response.',
          503,
          'UPSTREAM_INVALID_RESPONSE',
          { retryable: false }
        );
      }

      // Transient lock contention reported by Apps Script LockService
      if (parsed.result === 'busy' || parsed.code === 'LOCK_BUSY') {
        throw new QuoteRewardError(
          'Reward persistence is temporarily busy. Please retry.',
          503,
          'LOCK_BUSY',
          { retryable: true }
        );
      }

      if (parsed.result === 'rate_limited') {
        throw new QuoteRewardError(
          parsed.error || 'Too many requests. Please wait a moment and try again.',
          429,
          'RATE_LIMITED',
          { retryable: false, retryAfterSec: Number(parsed.retryAfterSec) || 60 }
        );
      }

      if (parsed.result === 'unauthorized') {
        throw new QuoteRewardError(
          'Reward persistence bridge authentication failed.',
          503,
          'BRIDGE_AUTH_FAILED',
          { retryable: false }
        );
      }

      return parsed;
    } catch (err) {
      const isAbort = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
      const isNetwork =
        err instanceof TypeError ||
        (err && ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN'].includes(err.code));
      const isRetryable =
        isAbort ||
        isNetwork ||
        (err instanceof QuoteRewardError && err.retryable === true);

      lastError = isAbort
        ? new QuoteRewardError(
            'Reward persistence request timed out. Please try again.',
            504,
            'UPSTREAM_TIMEOUT',
            { retryable: true }
          )
        : err instanceof QuoteRewardError
          ? err
          : new QuoteRewardError(
              'Unable to reach reward persistence service.',
              503,
              'UPSTREAM_UNREACHABLE',
              { retryable: isNetwork }
            );

      if (!isRetryable || attempt >= maxRetries) {
        throw lastError;
      }

      // Exponential backoff with small deterministic-safe jitter
      const delayMs = 200 * Math.pow(2, attempt) + crypto.randomInt(150);
      await sleep(delayMs);
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError || new QuoteRewardError('Reward persistence unavailable.', 503, 'UPSTREAM_UNAVAILABLE');
}

// ── Persistent Repository Operations ─────────────────────────────────────────

async function repoGetOrCreateReward(quoteSessionId, candidate, clientIpHash) {
  const mode = getPersistenceMode();

  if (mode === 'kv') {
    const key = `qb:reward:session:${quoteSessionId}`;
    const existingRaw = await kvCommand(['GET', key]);
    if (existingRaw) {
      return { reward: normalizeRewardRecord(JSON.parse(existingRaw)), isNew: false };
    }
    const stored = await kvCommand([
      'SET',
      key,
      JSON.stringify(candidate),
      'NX',
      'EX',
      String(Math.floor(REWARD_TTL_MS / 1000))
    ]);
    if (stored === 'OK') {
      await kvCommand([
        'SET',
        `qb:reward:id:${candidate.rewardId}`,
        quoteSessionId,
        'NX',
        'EX',
        String(Math.floor(REWARD_TTL_MS / 1000))
      ]);
      return { reward: normalizeRewardRecord(candidate), isNew: true };
    }
    // Race lost — fetch winning record
    const raceRaw = await kvCommand(['GET', key]);
    if (!raceRaw) {
      throw new QuoteRewardError('Concurrent reward lookup failed. Please retry.', 503, 'STORAGE_RACE');
    }
    return { reward: normalizeRewardRecord(JSON.parse(raceRaw)), isNew: false };
  }

  // Primary: Google Sheets Apps Script with LockService
  const res = await callAppsScriptBridge('reward_get_or_create', {
    quoteSessionId,
    candidate,
    clientIpHash
  });

  if (res.result !== 'success' || !res.reward) {
    throw new QuoteRewardError(
      res.error || 'Could not persist reward record.',
      503,
      'STORAGE_ERROR'
    );
  }

  return {
    reward: normalizeRewardRecord(res.reward),
    isNew: Boolean(res.isNew)
  };
}

async function repoGetReward(quoteSessionId, clientIpHash) {
  const mode = getPersistenceMode();

  if (mode === 'kv') {
    const existingRaw = await kvCommand(['GET', `qb:reward:session:${quoteSessionId}`]);
    if (!existingRaw) return null;
    return normalizeRewardRecord(JSON.parse(existingRaw));
  }

  const res = await callAppsScriptBridge('reward_get', {
    quoteSessionId,
    clientIpHash
  });

  if (res.result === 'not_found') return null;
  if (res.result !== 'success' || !res.reward) {
    throw new QuoteRewardError(res.error || 'Could not retrieve reward.', 503, 'STORAGE_ERROR');
  }
  return normalizeRewardRecord(res.reward);
}

async function repoMarkScratched(quoteSessionId, rewardId, clientIpHash) {
  const mode = getPersistenceMode();
  const scratchedAt = new Date().toISOString();

  if (mode === 'kv') {
    const key = `qb:reward:session:${quoteSessionId}`;
    const existingRaw = await kvCommand(['GET', key]);
    if (!existingRaw) {
      throw new QuoteRewardError('Reward record not found.', 404, 'REWARD_NOT_FOUND');
    }
    const reward = normalizeRewardRecord(JSON.parse(existingRaw));
    if (!safeEqualStrings(reward.rewardId, rewardId)) {
      throw new QuoteRewardError('Reward ID mismatch.', 403, 'REWARD_MISMATCH');
    }
    if (isRewardExpired(reward)) {
      throw new QuoteRewardError('This reward has expired.', 410, 'REWARD_EXPIRED');
    }
    if (!reward.scratched) {
      reward.scratched = true;
      reward.scratchedAt = scratchedAt;
      const ttlSec = Math.max(60, Math.ceil((reward.expiresAtMs - Date.now()) / 1000));
      await kvCommand(['SET', key, JSON.stringify(reward), 'EX', String(ttlSec)]);
    }
    return reward;
  }

  const res = await callAppsScriptBridge('reward_mark_scratched', {
    quoteSessionId,
    rewardId,
    scratchedAt,
    clientIpHash
  });

  if (res.result === 'expired') {
    throw new QuoteRewardError('This reward has expired.', 410, 'REWARD_EXPIRED');
  }
  if (res.result === 'not_found') {
    throw new QuoteRewardError('Reward record not found.', 404, 'REWARD_NOT_FOUND');
  }
  if (res.result === 'mismatch') {
    throw new QuoteRewardError('Reward session mismatch.', 403, 'REWARD_MISMATCH');
  }
  if (res.result !== 'success' || !res.reward) {
    throw new QuoteRewardError(res.error || 'Could not update reward status.', 503, 'STORAGE_ERROR');
  }
  return normalizeRewardRecord(res.reward);
}

// ── Lead Message Formatting (Preserves Existing Human-Readable Format) ───────

function buildLeadMessage(customer, pricing, rewardSummary) {
  let details = 'Requested Services:\n';
  if (pricing.items.length === 0) {
    details += 'None selected.\n';
  } else {
    for (const item of pricing.items) {
      if (item.billing) {
        const feeLabel = `INR ${item.price.toLocaleString('en-IN')}${item.periodLabel || ''}`;
        details += `- ${item.label}: Plan: ${item.plan} | Billing: ${item.billing} | Management Fee: ${feeLabel} (Ad spend billed separately)\n`;
      } else {
        const priceLabel = item.price === 'Custom' ? 'Custom Pricing' : `INR ${item.price.toLocaleString('en-IN')}`;
        details += `- ${item.label}: ${item.plan} (${priceLabel})\n`;
      }
    }
  }
  details += `\nOriginal Estimate: INR ${pricing.originalAmount.toLocaleString('en-IN')}${pricing.hasCustom ? ' +' : ''}`;
  if (rewardSummary.rewardStatus === 'Redeemed') {
    details += `\nReward Applied: ${rewardSummary.rewardDescription} (${rewardSummary.rewardId})`;
    if (rewardSummary.discountAmount > 0) {
      details += `\nScratch-card Discount: -INR ${rewardSummary.discountAmount.toLocaleString('en-IN')} (${rewardSummary.rewardPercentage}% on eligible service fees)`;
    }
    details += `\nAmount After Scratch-card Discount: INR ${pricing.discountedAmount.toLocaleString('en-IN')}${pricing.hasCustom ? ' +' : ''}`;
    if (pricing.roundingAdjustment > 0) {
      details += `\nMulti-service Rounding Adjustment: -INR ${pricing.roundingAdjustment.toLocaleString('en-IN')}`;
    }
    details += `\nFinal Estimate: INR ${rewardSummary.finalQuoteAmount.toLocaleString('en-IN')}${pricing.hasCustom ? ' +' : ''}`;
    details += `\nReward Status: Redeemed`;
    details += `\nReward Expiry Date: ${rewardSummary.rewardExpiryDate}`;
  } else {
    details += `\nReward Status: Not Applicable`;
    if (pricing.roundingAdjustment > 0) {
      details += `\nAmount After Scratch-card Discount: INR ${pricing.discountedAmount.toLocaleString('en-IN')}${pricing.hasCustom ? ' +' : ''}`;
      details += `\nMulti-service Rounding Adjustment: -INR ${pricing.roundingAdjustment.toLocaleString('en-IN')}`;
    }
    details += `\nFinal Estimate: INR ${rewardSummary.finalQuoteAmount.toLocaleString('en-IN')}${pricing.hasCustom ? ' +' : ''}`;
  }
  if (customer.company) {
    details += `\nCompany/Website: ${customer.company}`;
  }
  return '[CUSTOM QUOTE BUILDER]:\n' + details;
}

function sendJsonError(res, err) {
  const status = err instanceof QuoteRewardError ? err.statusCode : 500;
  const code = err instanceof QuoteRewardError ? err.code : 'INTERNAL_ERROR';
  const message =
    err instanceof QuoteRewardError
      ? err.message
      : 'An unexpected error occurred. Please try again.';

  if (err && err.retryAfterSec) {
    res.setHeader('Retry-After', String(err.retryAfterSec));
  }
  return res.status(status).json({
    ok: false,
    code,
    error: message
  });
}

module.exports = {
  QUOTE_SERVICES,
  ALLOWED_SERVICE_IDS,
  REWARD_POOL,
  REWARD_BY_TYPE,
  FREE_ADDON_BY_SERVICE,
  FREE_ADDON_FALLBACK,
  resolveFreeAddonDescription,
  MAX_DISCOUNT_PERCENT,
  REWARD_TTL_MS,
  REWARD_COOKIE_NAME,
  EXCLUSION_NOTICE,
  QuoteRewardError,
  getSigningKeyHex,
  getScriptUrl,
  getBridgeSecret,
  getKvConfig,
  getPersistenceMode,
  isValidUuidV4,
  isExcludedTestEmail,
  requireQuoteSessionId,
  requireSubmissionId,
  sanitizeSelections,
  validateCustomerDetails,
  calculateQuotePricing,
  rollRewardCandidate,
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
  repoGetOrCreateReward,
  repoGetReward,
  repoMarkScratched,
  buildLeadMessage,
  sendJsonError,
  kvCommand
};
