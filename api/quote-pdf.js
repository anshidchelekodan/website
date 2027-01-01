/**
 * /api/quote-pdf
 *
 * Generates a print-ready, branded ADVERIX MEDIA A4 Quotation PDF stamped
 * directly onto the EXACT original letterhead template at:
 *   assets/brands/adverix-letterhead.pdf
 *
 * Typography:
 * - Embeds actual Montserrat static TrueType fonts (Regular, Medium, SemiBold, Bold)
 *   via @pdf-lib/fontkit so zero fallback Helvetica fonts are used and the PDF
 *   renders identically on any device.
 *
 * Security (unchanged):
 * - NEVER trusts browser-submitted prices, discounts, totals, or reward claims.
 * - Requires a valid AES-256-GCM encrypted `pdfToken` minted server-side by
 *   POST /api/quote-submit immediately after authoritative pricing & validation.
 * - Rejects tampered, malformed, or expired tokens (403 / 410).
 * - Labeled "QUOTATION" (never "Receipt" or "Invoice"; no bank/payment details).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { PDFDocument, rgb } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const { encryptToken, decryptToken } = require('./_crypto');
const {
  getSigningKeyHex,
  MAX_DISCOUNT_PERCENT,
  REWARD_BY_TYPE,
  EXCLUSION_NOTICE,
  QuoteRewardError,
  readJsonBody,
  sendJsonError
} = require('./_quote-reward');

// Explicit static literal paths so Vercel serverless file tracing (NFT) bundles every asset.
const LETTERHEAD_PATH = path.resolve(__dirname, '..', 'assets', 'brands', 'adverix-letterhead.pdf');
const FONT_PATH_REGULAR = path.resolve(__dirname, '..', 'assets', 'fonts', 'Montserrat-Regular.ttf');
const FONT_PATH_MEDIUM = path.resolve(__dirname, '..', 'assets', 'fonts', 'Montserrat-Medium.ttf');
const FONT_PATH_SEMIBOLD = path.resolve(__dirname, '..', 'assets', 'fonts', 'Montserrat-SemiBold.ttf');
const FONT_PATH_BOLD = path.resolve(__dirname, '..', 'assets', 'fonts', 'Montserrat-Bold.ttf');

const PDF_TOKEN_VERSION = 1;
const PDF_TOKEN_TTL_MS = 72 * 60 * 60 * 1000; // 72 hours to download after submission

// Exact palette sampled from assets/brands/adverix-letterhead.pdf
const COL_CHARCOAL = rgb(0.11, 0.129, 0.125); // #1C2120 (original bottom dark band)
const COL_BODY = rgb(0.22, 0.23, 0.24);       // #383B3D
const COL_MUTED = rgb(0.42, 0.43, 0.45);      // #6B6E73
const COL_RULE = rgb(0.84, 0.85, 0.86);       // #D6D9DB
const COL_RULE_LIGHT = rgb(0.90, 0.905, 0.91);
const COL_RED = rgb(0.902, 0.224, 0.275);     // #E63946 (original letterhead red)
const COL_WHITE = rgb(1, 1, 1);

// Letterhead divider geometry extracted directly from adverix-letterhead.pdf (A4: 595.28 x 841.89 pt)
const LH_MARGIN_X = 59.53;
const LH_RIGHT_X = 535.75;
const LH_CONTENT_W = LH_RIGHT_X - LH_MARGIN_X; // 476.22 pt
const LH_TOP_RULE_Y = 750.03;                  // Original grey divider beneath logo
const LH_FOOTER_RULE_Y = 117.84;               // Original divider above contact footer
const BODY_START_Y = 726;                      // Generous top breathing room under divider
const BODY_MIN_Y = 136;                        // Safe clearance above footer divider (117.84)

let cachedLetterheadBytes = null;
let cachedFontBytes = null;

function loadLetterheadBytes() {
  if (!cachedLetterheadBytes) {
    if (!fs.existsSync(LETTERHEAD_PATH)) {
      throw new QuoteRewardError(
        'ADVERIX MEDIA letterhead template PDF is missing on the server.',
        500,
        'LETTERHEAD_MISSING'
      );
    }
    cachedLetterheadBytes = fs.readFileSync(LETTERHEAD_PATH);
  }
  return cachedLetterheadBytes;
}

function loadMontserratBytes() {
  if (!cachedFontBytes) {
    const entries = [
      ['regular', FONT_PATH_REGULAR],
      ['medium', FONT_PATH_MEDIUM],
      ['semibold', FONT_PATH_SEMIBOLD],
      ['bold', FONT_PATH_BOLD]
    ];
    const loaded = {};
    for (const [key, filePath] of entries) {
      if (!fs.existsSync(filePath)) {
        throw new QuoteRewardError(
          `Required Montserrat font file is missing on the server (${key}).`,
          500,
          'FONT_MISSING'
        );
      }
      loaded[key] = fs.readFileSync(filePath);
    }
    cachedFontBytes = loaded;
  }
  return cachedFontBytes;
}

function makeQuoteId(submissionId) {
  const cleaned = String(submissionId || '').replace(/[^a-f0-9]/gi, '').toUpperCase();
  return `AM-Q-${cleaned.slice(0, 8) || 'QUOTE'}`;
}

function issuePdfToken(snapshot) {
  const keyHex = getSigningKeyHex();
  const now = Date.now();
  const payload = {
    v: PDF_TOKEN_VERSION,
    iat: now,
    exp: now + PDF_TOKEN_TTL_MS,
    quoteId: makeQuoteId(snapshot.submissionId),
    submissionId: snapshot.submissionId,
    quoteSessionId: snapshot.quoteSessionId,
    issuedAt: snapshot.issuedAt || new Date(now).toISOString(),
    customer: {
      name: String(snapshot.customer.name || ''),
      phone: String(snapshot.customer.phone || ''),
      email: String(snapshot.customer.email || ''),
      company: String(snapshot.customer.company || '')
    },
    items: Array.isArray(snapshot.items)
      ? snapshot.items.map(i => ({
          label: String(i.label || ''),
          plan: String(i.plan || ''),
          billing: i.billing ? String(i.billing) : '',
          periodLabel: i.periodLabel ? String(i.periodLabel) : '',
          price: i.price === 'Custom' ? 'Custom' : Number(i.price) || 0,
          discountEligible: Boolean(i.discountEligible)
        }))
      : [],
    hasCustom: Boolean(snapshot.hasCustom),
    selectedCount:
      snapshot.selectedCount !== undefined
        ? Number(snapshot.selectedCount) || 0
        : Array.isArray(snapshot.items)
          ? snapshot.items.length
          : 0,
    originalAmount: Number(snapshot.originalAmount) || 0,
    discountPercent: Math.min(Number(snapshot.discountPercent) || 0, MAX_DISCOUNT_PERCENT),
    discountAmount: Number(snapshot.discountAmount) || 0,
    discountedAmount:
      snapshot.discountedAmount !== undefined
        ? Number(snapshot.discountedAmount) || 0
        : Math.max(0, (Number(snapshot.originalAmount) || 0) - (Number(snapshot.discountAmount) || 0)),
    roundingAdjustment: Number(snapshot.roundingAdjustment) || 0,
    finalAmount: Number(snapshot.finalAmount) || 0,
    rewardStatus: snapshot.rewardStatus === 'Redeemed' ? 'Redeemed' : 'Not Applicable',
    reward: snapshot.reward
      ? {
          rewardId: String(snapshot.reward.rewardId || ''),
          type: String(snapshot.reward.type || ''),
          label: String(
            snapshot.reward.label ||
              (REWARD_BY_TYPE[snapshot.reward.type] && REWARD_BY_TYPE[snapshot.reward.type].label) ||
              ''
          ),
          description: String(snapshot.reward.description || ''),
          eligibilityNote: String(snapshot.reward.eligibilityNote || ''),
          expiresAt: String(snapshot.reward.expiresAt || '')
        }
      : null
  };
  return encryptToken(JSON.stringify(payload), keyHex);
}

function verifyPdfToken(token) {
  if (typeof token !== 'string' || token.trim().length < 20) {
    throw new QuoteRewardError('A valid quotation token is required.', 400, 'MISSING_PDF_TOKEN');
  }
  const keyHex = getSigningKeyHex();
  let parsed;
  try {
    parsed = JSON.parse(decryptToken(token.trim(), keyHex));
  } catch {
    throw new QuoteRewardError('Quotation token verification failed.', 403, 'INVALID_PDF_TOKEN');
  }

  if (!parsed || typeof parsed !== 'object' || parsed.v !== PDF_TOKEN_VERSION || !parsed.quoteId) {
    throw new QuoteRewardError('Invalid quotation token payload.', 403, 'INVALID_PDF_TOKEN');
  }
  if (typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
    throw new QuoteRewardError(
      'This quotation download link has expired. Please contact us for a fresh copy.',
      410,
      'PDF_TOKEN_EXPIRED'
    );
  }
  // Defensive pricing invariant check (backward-compatible with tokens lacking roundingAdjustment)
  const roundingAdjustment =
    parsed.roundingAdjustment === undefined || parsed.roundingAdjustment === null
      ? 0
      : Number(parsed.roundingAdjustment);
  const discountedAmount = Math.round(parsed.originalAmount - parsed.discountAmount);
  const hasSelectedCount = parsed.selectedCount !== undefined && parsed.selectedCount !== null;
  const selectedCount = hasSelectedCount ? Number(parsed.selectedCount) : null;

  if (
    parsed.discountPercent > MAX_DISCOUNT_PERCENT ||
    !Number.isFinite(roundingAdjustment) ||
    roundingAdjustment < 0 ||
    roundingAdjustment >= 100 ||
    Math.floor(roundingAdjustment) !== roundingAdjustment ||
    (hasSelectedCount && (!Number.isFinite(selectedCount) || (selectedCount < 2 && roundingAdjustment !== 0))) ||
    (discountedAmount <= 0 && roundingAdjustment !== 0) ||
    Math.round(discountedAmount - roundingAdjustment) !== Math.round(parsed.finalAmount) ||
    (roundingAdjustment > 0 && Math.floor(discountedAmount / 100) * 100 !== Math.round(parsed.finalAmount))
  ) {
    throw new QuoteRewardError('Quotation pricing integrity check failed.', 403, 'INVALID_PDF_TOKEN');
  }
  parsed.discountedAmount = Math.max(0, discountedAmount);
  parsed.roundingAdjustment = roundingAdjustment;
  return parsed;
}

// Keep every glyph supported by the embedded Montserrat font (including ₹, –, ·, accents).
function sanitizeForFont(value, maxLen = 240, supportedSet = null) {
  const normalized = String(value === undefined || value === null ? '' : value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();

  let out = '';
  for (const ch of normalized) {
    const cp = ch.codePointAt(0);
    if (cp < 0x20 || cp === 0x7f) continue;
    if (supportedSet && !supportedSet.has(cp)) continue;
    out += ch;
    if (out.length >= maxLen) break;
  }
  return out.trim();
}

function formatINR(num) {
  return '₹' + Math.round(Number(num) || 0).toLocaleString('en-IN');
}

function formatDateIST(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  }).format(d);
}

function getRewardDisplayName(reward, discountPercent) {
  if (!reward) return 'Not Applicable';
  if (reward.label && reward.label.trim()) return reward.label.trim();
  const canonical = REWARD_BY_TYPE[reward.type];
  if (canonical) return canonical.label;
  if (discountPercent > 0) return `${discountPercent}% Discount`;
  return 'Complimentary Reward';
}

function isNonMonetaryReward(reward, discountPercent, discountAmount) {
  if (!reward) return false;
  if (reward.type === 'FREE_CONSULT' || reward.type === 'FREE_ADDON') return true;
  return Number(discountPercent) === 0 && Number(discountAmount) === 0;
}

function measureTrackedWidth(text, font, size, tracking) {
  if (!text) return 0;
  let w = 0;
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    w += font.widthOfTextAtSize(chars[i], size);
    if (i < chars.length - 1) w += tracking;
  }
  return w;
}

function drawTrackedText(page, text, opts) {
  const { x, y, size, font, color, tracking = 0, align = 'left' } = opts;
  if (!text) return;
  if (!tracking) {
    const drawX = align === 'right' ? x - font.widthOfTextAtSize(text, size) : x;
    page.drawText(text, { x: drawX, y, size, font, color });
    return;
  }
  const totalW = measureTrackedWidth(text, font, size, tracking);
  let cursorX = align === 'right' ? x - totalW : x;
  const chars = Array.from(text);
  for (const ch of chars) {
    page.drawText(ch, { x: cursorX, y, size, font, color });
    cursorX += font.widthOfTextAtSize(ch, size) + tracking;
  }
}

function wrapText(text, font, size, maxWidth, supportedSet) {
  const clean = sanitizeForFont(text, 900, supportedSet);
  if (!clean) return [];
  const words = clean.split(' ');
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      line = candidate;
    } else {
      if (line) lines.push(line);
      // Break extraordinarily long unbroken words safely
      if (font.widthOfTextAtSize(word, size) > maxWidth) {
        let part = '';
        for (const ch of word) {
          if (font.widthOfTextAtSize(part + ch, size) <= maxWidth) {
            part += ch;
          } else {
            if (part) lines.push(part);
            part = ch;
          }
        }
        line = part;
      } else {
        line = word;
      }
    }
  }
  if (line) lines.push(line);
  return lines;
}

async function generateQuotationPdfBuffer(data) {
  const templateBytes = loadLetterheadBytes();
  const fontBytes = loadMontserratBytes();

  const templateDoc = await PDFDocument.load(templateBytes);
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);

  // Embed all four Montserrat static weights (subset: true keeps PDFs compact & fast)
  const fonts = {
    regular: await doc.embedFont(fontBytes.regular, { subset: true }),
    medium: await doc.embedFont(fontBytes.medium, { subset: true }),
    semibold: await doc.embedFont(fontBytes.semibold, { subset: true }),
    bold: await doc.embedFont(fontBytes.bold, { subset: true })
  };

  // Use regular weight glyph set for fast Unicode filtering across Montserrat weights
  const supportedGlyphs = new Set(fonts.regular.getCharacterSet());

  const clean = (val, maxLen = 200) => sanitizeForFont(val, maxLen, supportedGlyphs);

  const safeQuoteId = clean(data.quoteId || 'AM-Q-QUOTE', 40);
  const issueDateStr = clean(formatDateIST(data.issuedAt), 30);
  const hasReward = data.rewardStatus === 'Redeemed' && data.reward;
  const rewardValidUntilStr = hasReward && data.reward.expiresAt ? clean(formatDateIST(data.reward.expiresAt), 30) : '';
  const validityHeaderStr = rewardValidUntilStr || '14 days from issue';

  const pages = [];

  function addLetterheadPage(isContinuation) {
    return doc.copyPages(templateDoc, [0]).then(([tplPage]) => {
      const p = doc.addPage(tplPage);
      pages.push(p);

      // Top-right document title aligned opposite the original top-left ADVERIX MEDIA logo.
      // Logo occupies x = 61.70..233.47, y = 764.29..816.99; grey divider sits at y = 750.03.
      drawTrackedText(p, isContinuation ? 'QUOTATION' : 'QUOTATION', {
        x: LH_RIGHT_X,
        y: 787,
        size: 21,
        font: fonts.bold,
        color: COL_CHARCOAL,
        tracking: 1.6,
        align: 'right'
      });
      drawTrackedText(
        p,
        isContinuation ? `CONTINUED  ·  ${safeQuoteId}` : 'ESTIMATE SUMMARY  ·  NOT A RECEIPT',
        {
          x: LH_RIGHT_X,
          y: 772,
          size: 7.0,
          font: fonts.medium,
          color: COL_RED,
          tracking: 0.75,
          align: 'right'
        }
      );

      return p;
    });
  }

  function drawSectionHeading(page, label, topY) {
    // Minimal editorial section heading with subtle red accent bar
    page.drawRectangle({
      x: LH_MARGIN_X,
      y: topY - 1,
      width: 2.5,
      height: 10.5,
      color: COL_RED
    });
    drawTrackedText(page, label, {
      x: LH_MARGIN_X + 9,
      y: topY,
      size: 8.2,
      font: fonts.semibold,
      color: COL_CHARCOAL,
      tracking: 1.15
    });
    return topY - 16;
  }

  function drawTableHeader(page, topY) {
    const colNumX = LH_MARGIN_X;
    const colSvcX = LH_MARGIN_X + 28;
    const colPlanX = LH_MARGIN_X + 278;

    drawTrackedText(page, '#', {
      x: colNumX,
      y: topY,
      size: 7.0,
      font: fonts.semibold,
      color: COL_MUTED,
      tracking: 0.5
    });
    drawTrackedText(page, 'SERVICE', {
      x: colSvcX,
      y: topY,
      size: 7.0,
      font: fonts.semibold,
      color: COL_MUTED,
      tracking: 0.8
    });
    drawTrackedText(page, 'PLAN', {
      x: colPlanX,
      y: topY,
      size: 7.0,
      font: fonts.semibold,
      color: COL_MUTED,
      tracking: 0.8
    });
    drawTrackedText(page, 'ESTIMATE', {
      x: LH_RIGHT_X,
      y: topY,
      size: 7.0,
      font: fonts.semibold,
      color: COL_MUTED,
      tracking: 0.8,
      align: 'right'
    });

    const ruleY = topY - 8;
    page.drawLine({
      start: { x: LH_MARGIN_X, y: ruleY },
      end: { x: LH_RIGHT_X, y: ruleY },
      thickness: 1.1,
      color: COL_CHARCOAL
    });
    return ruleY;
  }

  let page = await addLetterheadPage(false);
  let y = BODY_START_Y;

  // ── 1. Client & Quotation Metadata (clean two-column grid) ────────────────
  const colRightX = LH_MARGIN_X + LH_CONTENT_W * 0.58;
  const leftMaxW = LH_CONTENT_W * 0.54;

  // Left: PREPARED FOR
  drawTrackedText(page, 'PREPARED FOR', {
    x: LH_MARGIN_X,
    y,
    size: 7.2,
    font: fonts.semibold,
    color: COL_RED,
    tracking: 1.0
  });

  // Right: QUOTATION DETAILS
  drawTrackedText(page, 'QUOTATION DETAILS', {
    x: LH_RIGHT_X,
    y,
    size: 7.2,
    font: fonts.semibold,
    color: COL_RED,
    tracking: 1.0,
    align: 'right'
  });

  let leftY = y - 17;
  const custName = clean(data.customer && data.customer.name, 90) || 'Valued Client';
  const nameLines = wrapText(custName, fonts.bold, 12.5, leftMaxW, supportedGlyphs);
  for (const ln of nameLines.slice(0, 2)) {
    page.drawText(ln, { x: LH_MARGIN_X, y: leftY, size: 12.5, font: fonts.bold, color: COL_CHARCOAL });
    leftY -= 15.5;
  }

  const custCompany = clean(data.customer && data.customer.company, 90);
  if (custCompany) {
    for (const ln of wrapText(custCompany, fonts.medium, 9.0, leftMaxW, supportedGlyphs).slice(0, 2)) {
      page.drawText(ln, { x: LH_MARGIN_X, y: leftY, size: 9.0, font: fonts.medium, color: COL_BODY });
      leftY -= 12.5;
    }
  }

  leftY -= 2;
  const custPhone = clean(data.customer && data.customer.phone, 36);
  if (custPhone) {
    page.drawText(custPhone, { x: LH_MARGIN_X, y: leftY, size: 8.5, font: fonts.regular, color: COL_MUTED });
    leftY -= 12;
  }
  const custEmail = clean(data.customer && data.customer.email, 96);
  if (custEmail) {
    for (const ln of wrapText(custEmail, fonts.regular, 8.5, leftMaxW, supportedGlyphs).slice(0, 2)) {
      page.drawText(ln, { x: LH_MARGIN_X, y: leftY, size: 8.5, font: fonts.regular, color: COL_MUTED });
      leftY -= 12;
    }
  }

  // Right metadata rows
  let rightY = y - 17;
  const drawMetaRow = (label, value, valueColor = COL_CHARCOAL) => {
    page.drawText(label, {
      x: colRightX,
      y: rightY,
      size: 8.0,
      font: fonts.medium,
      color: COL_MUTED
    });
    const valStr = clean(value, 36);
    const valW = fonts.semibold.widthOfTextAtSize(valStr, 8.3);
    page.drawText(valStr, {
      x: LH_RIGHT_X - valW,
      y: rightY,
      size: 8.3,
      font: fonts.semibold,
      color: valueColor
    });
    rightY -= 14;
  };

  drawMetaRow('Quote ID', safeQuoteId);
  drawMetaRow('Issue Date', issueDateStr);
  drawMetaRow(hasReward ? 'Valid Until' : 'Validity', validityHeaderStr);
  drawMetaRow('Reward Status', hasReward ? 'Redeemed' : 'Not Applicable', hasReward ? COL_RED : COL_MUTED);

  y = Math.min(leftY, rightY) - 6;
  page.drawLine({
    start: { x: LH_MARGIN_X, y },
    end: { x: LH_RIGHT_X, y },
    thickness: 0.6,
    color: COL_RULE
  });
  y -= 20;

  // ── 2. Numbered Service Details Table (transparent so watermark stays clear) ─
  y = drawSectionHeading(page, 'SERVICE DETAILS', y);
  y -= 4;
  y = drawTableHeader(page, y);

  const items = Array.isArray(data.items) ? data.items : [];
  const colNumX = LH_MARGIN_X;
  const colSvcX = LH_MARGIN_X + 28;
  const colPlanX = LH_MARGIN_X + 278;
  const svcMaxW = colPlanX - colSvcX - 14;
  const planMaxW = 112;

  async function ensureSpace(neededHeight, repeatTableHeader) {
    if (y - neededHeight >= BODY_MIN_Y) return;
    page = await addLetterheadPage(true);
    y = BODY_START_Y;
    if (repeatTableHeader) {
      y = drawSectionHeading(page, 'SERVICE DETAILS (CONTINUED)', y);
      y -= 4;
      y = drawTableHeader(page, y);
    }
  }

  if (items.length === 0) {
    await ensureSpace(38, true);
    page.drawText('—', { x: colNumX, y: y - 18, size: 9, font: fonts.regular, color: COL_MUTED });
    page.drawText('No specific services listed.', {
      x: colSvcX,
      y: y - 18,
      size: 9.2,
      font: fonts.regular,
      color: COL_MUTED
    });
    y -= 32;
    page.drawLine({
      start: { x: LH_MARGIN_X, y },
      end: { x: LH_RIGHT_X, y },
      thickness: 0.5,
      color: COL_RULE_LIGHT
    });
  } else {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const numStr = String(i + 1).padStart(2, '0');
      const svcLines = wrapText(clean(item.label, 80), fonts.semibold, 9.6, svcMaxW, supportedGlyphs);
      const isCustom = item.price === 'Custom';
      const hasBilling = Boolean(item.billing);
      const subText = isCustom
        ? 'Custom scope - final pricing confirmed on discovery call'
        : hasBilling
          ? `Eligible management fee · Billing: ${clean(item.billing, 16)} · Ad spend billed separately`
          : 'Eligible service fee';
      const subLines = wrapText(subText, fonts.regular, 7.6, svcMaxW, supportedGlyphs);
      const planStr = hasBilling
        ? clean(`${item.plan || 'Standard'} (${item.billing})`, 32)
        : clean(item.plan || 'Standard', 28);
      const planLines = wrapText(planStr, fonts.medium, 8.6, planMaxW, supportedGlyphs);

      const contentHeight = Math.max(
        svcLines.length * 12 + subLines.length * 9.5,
        planLines.length * 11
      );
      const rowHeight = Math.max(33, contentHeight + 13);

      await ensureSpace(rowHeight + 4, true);

      const topTextY = y - 14.5;
      page.drawText(numStr, {
        x: colNumX,
        y: topTextY,
        size: 8.6,
        font: fonts.medium,
        color: COL_RED
      });

      let sy = topTextY;
      for (const ln of svcLines) {
        page.drawText(ln, { x: colSvcX, y: sy, size: 9.6, font: fonts.semibold, color: COL_CHARCOAL });
        sy -= 12.5;
      }
      for (const ln of subLines) {
        page.drawText(ln, { x: colSvcX, y: sy, size: 7.6, font: fonts.regular, color: COL_MUTED });
        sy -= 10;
      }

      let py = topTextY;
      for (const ln of planLines) {
        page.drawText(ln, { x: colPlanX, y: py, size: 8.6, font: fonts.medium, color: COL_BODY });
        py -= 11.5;
      }

      const priceStr = isCustom
        ? 'Custom'
        : clean(formatINR(item.price) + (hasBilling && item.periodLabel ? item.periodLabel : ''), 28);
      const priceFont = isCustom ? fonts.medium : fonts.semibold;
      const priceColor = isCustom ? COL_MUTED : COL_CHARCOAL;
      const priceW = priceFont.widthOfTextAtSize(priceStr, isCustom ? 8.8 : 9.6);
      page.drawText(priceStr, {
        x: LH_RIGHT_X - priceW,
        y: topTextY,
        size: isCustom ? 8.8 : 9.6,
        font: priceFont,
        color: priceColor
      });

      y -= rowHeight;
      page.drawLine({
        start: { x: LH_MARGIN_X, y },
        end: { x: LH_RIGHT_X, y },
        thickness: i === items.length - 1 ? 0.9 : 0.5,
        color: i === items.length - 1 ? COL_RULE : COL_RULE_LIGHT
      });
    }
  }

  y -= 20;

  // ── 3. Pricing Summary & Reward Details (clean editorial ledger) ──────────
  const rewardObj = hasReward ? data.reward : null;
  const rewardName = hasReward ? clean(getRewardDisplayName(rewardObj, data.discountPercent), 48) : 'Not Applicable';
  const rewardDesc = hasReward ? clean(rewardObj.description, 120) : 'No scratch-card reward applied.';
  const nonMonetary = isNonMonetaryReward(rewardObj, data.discountPercent, data.discountAmount);
  const customOnly = data.originalAmount === 0 && data.hasCustom;
  const roundingAdj = Number(data.roundingAdjustment) || 0;
  const afterDiscountVal =
    data.discountedAmount !== undefined
      ? Number(data.discountedAmount)
      : Math.max(0, Number(data.originalAmount) - Number(data.discountAmount));

  const origStr = customOnly
    ? 'Custom'
    : clean(formatINR(data.originalAmount) + (data.hasCustom ? ' +' : ''), 32);
  const afterDiscStr = customOnly
    ? 'Custom'
    : clean(formatINR(afterDiscountVal) + (data.hasCustom ? ' +' : ''), 32);
  const roundStr = clean(`- ${formatINR(roundingAdj)}`, 32);
  const finalStr = customOnly
    ? 'Custom Quote'
    : clean(formatINR(data.finalAmount) + (data.hasCustom ? ' +' : ''), 32);
  const discStr = data.discountAmount > 0
    ? clean(`- ${formatINR(data.discountAmount)}`, 32)
    : nonMonetary
      ? '₹0 (Non-monetary)'
      : '₹0';

  const summaryBlockHeight = roundingAdj > 0 ? 156 : 140;
  await ensureSpace(summaryBlockHeight, false);

  y = drawSectionHeading(page, 'PRICING SUMMARY', y);
  const summaryTopY = y;

  // Left column: Scratch-card reward details (no heavy box — open clean typography)
  const rewardColW = 186;
  let ry = summaryTopY - 4;
  drawTrackedText(page, hasReward ? 'REWARD BENEFIT' : 'REWARD STATUS', {
    x: LH_MARGIN_X,
    y: ry,
    size: 6.9,
    font: fonts.semibold,
    color: hasReward ? COL_RED : COL_MUTED,
    tracking: 0.9
  });
  ry -= 14;
  page.drawText(rewardName, {
    x: LH_MARGIN_X,
    y: ry,
    size: 9.6,
    font: fonts.semibold,
    color: COL_CHARCOAL
  });
  ry -= 13;
  const rDescLines = wrapText(rewardDesc, fonts.regular, 8.0, rewardColW, supportedGlyphs);
  for (const ln of rDescLines.slice(0, 3)) {
    page.drawText(ln, { x: LH_MARGIN_X, y: ry, size: 8.0, font: fonts.regular, color: COL_BODY });
    ry -= 11;
  }
  if (hasReward) {
    if (nonMonetary) {
      for (const ln of wrapText('Included as a complimentary value-add. No monetary deduction from estimate.', fonts.medium, 7.3, rewardColW, supportedGlyphs).slice(0, 2)) {
        page.drawText(ln, { x: LH_MARGIN_X, y: ry, size: 7.3, font: fonts.medium, color: COL_RED });
        ry -= 10;
      }
    } else if (customOnly && data.discountPercent > 0) {
      for (const ln of wrapText(`${data.discountPercent}% applies to eligible service fees once custom scope is finalized.`, fonts.medium, 7.3, rewardColW, supportedGlyphs).slice(0, 2)) {
        page.drawText(ln, { x: LH_MARGIN_X, y: ry, size: 7.3, font: fonts.medium, color: COL_RED });
        ry -= 10;
      }
    }
    ry -= 2;
    page.drawText(clean(`Ref: ${rewardObj.rewardId}`, 40), {
      x: LH_MARGIN_X, y: ry, size: 7.2, font: fonts.medium, color: COL_MUTED
    });
    ry -= 10;
    if (rewardValidUntilStr) {
      page.drawText(clean(`Valid until: ${rewardValidUntilStr}`, 40), {
        x: LH_MARGIN_X, y: ry, size: 7.2, font: fonts.regular, color: COL_MUTED
      });
      ry -= 10;
    }
  }
  if (roundingAdj > 0) {
    ry -= 2;
    for (const ln of wrapText('Multi-service quote rounded down to nearest ₹100 after discount.', fonts.regular, 7.1, rewardColW, supportedGlyphs).slice(0, 2)) {
      page.drawText(ln, { x: LH_MARGIN_X, y: ry, size: 7.1, font: fonts.regular, color: COL_MUTED });
      ry -= 9.5;
    }
  }

  // Right column: Aligned ledger rows + prominent FINAL ESTIMATED AMOUNT bar
  const ledgerW = 272;
  const ledgerX = LH_RIGHT_X - ledgerW;
  let ly = summaryTopY - 4;

  const drawLedgerRow = (label, value, opts = {}) => {
    const lblFont = opts.bold ? fonts.semibold : fonts.medium;
    const valFont = opts.bold ? fonts.bold : fonts.semibold;
    const sz = opts.size || 8.3;
    page.drawText(label, {
      x: ledgerX,
      y: ly,
      size: sz,
      font: lblFont,
      color: opts.labelColor || COL_BODY
    });
    const valClean = clean(value, 36);
    const valW = valFont.widthOfTextAtSize(valClean, sz);
    page.drawText(valClean, {
      x: LH_RIGHT_X - valW,
      y: ly,
      size: sz,
      font: valFont,
      color: opts.valueColor || COL_CHARCOAL
    });
    ly -= opts.step || 15.5;
  };

  drawLedgerRow('Original Quote Amount', origStr);
  drawLedgerRow(
    data.discountPercent > 0 ? `Scratch-card Discount (${data.discountPercent}%)` : 'Scratch-card Discount',
    discStr,
    {
      valueColor: data.discountAmount > 0 ? COL_RED : COL_MUTED
    }
  );
  drawLedgerRow(
    'Amount After Scratch-card Discount',
    afterDiscStr,
    {
      step: roundingAdj > 0 ? 15.5 : 13
    }
  );
  if (roundingAdj > 0) {
    drawLedgerRow(
      'Multi-service Rounding Adjustment',
      roundStr,
      {
        valueColor: COL_RED,
        step: 13
      }
    );
  }

  // Subtle rule before prominent final estimate bar
  page.drawLine({
    start: { x: ledgerX, y: ly + 2 },
    end: { x: LH_RIGHT_X, y: ly + 2 },
    thickness: 0.6,
    color: COL_RULE
  });

  const barH = 34;
  const barTopY = ly - 5;
  page.drawRectangle({
    x: ledgerX,
    y: barTopY - barH,
    width: ledgerW,
    height: barH,
    color: COL_CHARCOAL
  });
  // Thin brand-red left accent edge mirroring the bottom letterhead motif
  page.drawRectangle({
    x: ledgerX,
    y: barTopY - barH,
    width: 3.5,
    height: barH,
    color: COL_RED
  });

  drawTrackedText(page, 'FINAL ESTIMATED AMOUNT', {
    x: ledgerX + 12,
    y: barTopY - 20.5,
    size: 7.4,
    font: fonts.bold,
    color: COL_WHITE,
    tracking: 0.4
  });
  const finalW = fonts.bold.widthOfTextAtSize(finalStr, 12.8);
  page.drawText(finalStr, {
    x: LH_RIGHT_X - 11 - finalW,
    y: barTopY - 21.5,
    size: 12.8,
    font: fonts.bold,
    color: COL_WHITE
  });

  y = Math.min(ry, barTopY - barH) - 18;

  // ── 4. Validity & Quotation Terms ─────────────────────────────────────────
  const terms = [
    'This document is an estimated quotation prepared by ADVERIX MEDIA. It is not a bill, receipt, or tax invoice.',
    EXCLUSION_NOTICE,
    hasReward
      ? `Scratch-card reward (${rewardObj.rewardId}) is single-use, non-transferable, non-stackable, and valid until ${rewardValidUntilStr || '7 days from generation'}.`
      : 'This quotation is valid for 14 days from the issue date, subject to final scope confirmation.',
    data.hasCustom
      ? 'Services marked "Custom" require a discovery consultation to confirm exact deliverables and pricing.'
      : 'Final deliverables, timelines, and applicable taxes (if any) will be confirmed in the formal engagement proposal.'
  ];

  // Exact height of Terms + Closing so they stay together neatly without premature page breaks
  let termsHeight = 32; // rule (16) + heading (16)
  const wrappedTerms = terms.map((t, idx) => {
    const lines = wrapText(`${idx + 1}. ${t}`, fonts.regular, 7.4, LH_CONTENT_W, supportedGlyphs);
    termsHeight += lines.length * 10.2 + 2.2;
    return lines;
  });
  const closingHeight = 52;

  await ensureSpace(termsHeight + closingHeight, false);

  page.drawLine({
    start: { x: LH_MARGIN_X, y },
    end: { x: LH_RIGHT_X, y },
    thickness: 0.6,
    color: COL_RULE
  });
  y -= 16;

  y = drawSectionHeading(page, 'TERMS & VALIDITY', y);

  for (const lines of wrappedTerms) {
    for (const ln of lines) {
      page.drawText(ln, {
        x: LH_MARGIN_X,
        y,
        size: 7.4,
        font: fonts.regular,
        color: COL_MUTED
      });
      y -= 10.2;
    }
    y -= 2.2;
  }

  // ── 5. Professional Closing & Signature Block (no bank/payment details) ───
  const closeY = Math.max(BODY_MIN_Y + 38, Math.min(y - 18, 206));

  page.drawText('Thank you for considering ADVERIX MEDIA.', {
    x: LH_MARGIN_X,
    y: closeY - 12,
    size: 8.8,
    font: fonts.semibold,
    color: COL_CHARCOAL
  });
  page.drawText('We look forward to building measurable growth for your brand.', {
    x: LH_MARGIN_X,
    y: closeY - 25,
    size: 7.6,
    font: fonts.regular,
    color: COL_MUTED
  });

  // Right-aligned prepared-by / signature line
  const sigLineW = 158;
  const sigX = LH_RIGHT_X - sigLineW;
  page.drawLine({
    start: { x: sigX, y: closeY - 12 },
    end: { x: LH_RIGHT_X, y: closeY - 12 },
    thickness: 0.7,
    color: COL_CHARCOAL
  });
  const prepLbl = 'Prepared by ADVERIX MEDIA';
  const prepW = fonts.semibold.widthOfTextAtSize(prepLbl, 8.2);
  page.drawText(prepLbl, {
    x: LH_RIGHT_X - prepW,
    y: closeY - 24,
    size: 8.2,
    font: fonts.semibold,
    color: COL_CHARCOAL
  });
  const founderLbl = 'Mohammad Anshid CK · Founder';
  const founderW = fonts.regular.widthOfTextAtSize(founderLbl, 7.4);
  page.drawText(founderLbl, {
    x: LH_RIGHT_X - founderW,
    y: closeY - 35,
    size: 7.4,
    font: fonts.regular,
    color: COL_MUTED
  });

  // Subtle page number only on multi-page quotations (never touches footer divider at y=117.84)
  if (pages.length > 1) {
    pages.forEach((p, idx) => {
      const pgLabel = `Page ${idx + 1} of ${pages.length}`;
      const pgW = fonts.regular.widthOfTextAtSize(pgLabel, 6.8);
      p.drawText(pgLabel, {
        x: LH_RIGHT_X - pgW,
        y: LH_FOOTER_RULE_Y + 7,
        size: 6.8,
        font: fonts.regular,
        color: COL_MUTED
      });
    });
  }

  // Set clean PDF document metadata
  doc.setTitle(`ADVERIX MEDIA Quotation ${safeQuoteId}`);
  doc.setAuthor('ADVERIX MEDIA');
  doc.setSubject('Estimated Service Quotation');
  doc.setCreator('ADVERIX MEDIA Quote Builder');

  const pdfBytes = await doc.save();
  return Buffer.from(pdfBytes);
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method !== 'POST' && req.method !== 'GET') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ ok: false, error: 'Method not allowed.' });
  }

  try {
    let token = '';
    if (req.method === 'GET') {
      const urlObj = new URL(req.url || '/api/quote-pdf', 'http://localhost');
      token = urlObj.searchParams.get('token') || '';
    } else {
      const body = await readJsonBody(req);
      token = body.pdfToken || body.token || '';
    }

    const snapshot = verifyPdfToken(token);
    const pdfBuffer = await generateQuotationPdfBuffer(snapshot);
    const safeFilename = `ADVERIX-MEDIA-Quotation-${snapshot.quoteId.replace(/[^A-Z0-9-]/gi, '')}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
    res.setHeader('Content-Length', String(pdfBuffer.length));
    res.statusCode = 200;
    return res.end(pdfBuffer);
  } catch (err) {
    return sendJsonError(res, err);
  }
};

// Export helpers for server-side token minting and testing
module.exports.issuePdfToken = issuePdfToken;
module.exports.verifyPdfToken = verifyPdfToken;
module.exports.generateQuotationPdfBuffer = generateQuotationPdfBuffer;
module.exports.makeQuoteId = makeQuoteId;
