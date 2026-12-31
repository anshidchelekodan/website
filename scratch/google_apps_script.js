/**
 * Google Apps Script — Merged Calendar Booking + Legacy Leads + Quote Builder Reward System
 *
 * NOTE: The original live Code.gs source text was not supplied in this session,
 * so the calendar availability (doGet) and booking/conflict (POST action:"book")
 * handlers below match the exact client contract in D:\website\calendar\index.html.
 * Before replacing your live deployment, diff against your live Code.gs and copy
 * over any live-only customizations (e.g. MailApp/GmailApp notifications,
 * CalendarApp events, triggers, or extra webhooks).
 *
 * CONFIRMED GOOGLE SHEET CONFIGURATION:
 * - Leads tab name       : Website Leads  (explicit lookup; NEVER guesses active/first tab)
 * - Header row           : 153  (range A153:R153, STRICTLY READ-ONLY — never modified)
 * - Data starts at       : row 154
 * - Protected rows       : 1–152 (never modified or overwritten)
 * - Reward registry tab  : QuoteRewards  (separate internal tab in the same spreadsheet)
 *
 * EXACT HEADERS (A153:R153):
 *   A: Date, Time
 *   B: Name
 *   C: Contact
 *   D: Email
 *   E: Message
 *   F: Reward ID
 *   G: Reward Type
 *   H: Reward Description
 *   I: Reward Percentage
 *   J: Original Quote Amount
 *   K: Discount Amount
 *   L: Final Quote Amount
 *   M: Reward Status
 *   N: Reward Generated Date
 *   O: Reward Expiry Date
 *   P: Quote Session ID
 *   Q: Submission ID
 *   R: Source
 *
 * COLUMN RULES:
 * - Calendar, chatbot, and blog submissions write columns A–E ONLY at row >= 154.
 * - Quote Builder submissions write columns A–R at row >= 154.
 * - Calendar availability and conflict checks scan rows 2..152 AND 154+ (skipping row 153).
 * - Quote Builder deduplication scans rows 154+ ONLY (rows 1–152 untouched).
 *
 * SCRIPT PROPERTIES (configure manually when ready to deploy):
 * - QUOTE_REWARD_BRIDGE_SECRET : high-entropy shared secret matching Vercel env
 * - LEADS_SHEET_NAME (optional): overrides default 'Website Leads'
 */

const DEFAULT_LEADS_SHEET_NAME = 'Website Leads';
const TIMEZONE = 'Asia/Kolkata';
const REWARDS_SHEET_NAME = 'QuoteRewards';
const QUOTE_HEADER_ROW = 153;
const QUOTE_DATA_START_ROW = 154;
const LEGACY_NUM_COLS = 5;  // A:E
const QUOTE_NUM_COLS = 18;  // A:R

const MAX_DISCOUNT_PERCENT = 5;
const BRIDGE_MAX_SKEW_MS = 5 * 60 * 1000; // 5 minutes
const LOCK_WAIT_MS = 15000;

const EXPECTED_HEADERS_A_TO_R = [
  'Date, Time',            // A
  'Name',                  // B
  'Contact',               // C
  'Email',                 // D
  'Message',               // E
  'Reward ID',             // F
  'Reward Type',           // G
  'Reward Description',    // H
  'Reward Percentage',     // I
  'Original Quote Amount', // J
  'Discount Amount',       // K
  'Final Quote Amount',    // L
  'Reward Status',         // M
  'Reward Generated Date', // N
  'Reward Expiry Date',    // O
  'Quote Session ID',      // P
  'Submission ID',         // Q
  'Source'                 // R
];

const REWARD_HEADERS = [
  'Quote Session ID',
  'Reward ID',
  'Reward Type',
  'Reward Description',
  'Reward Percentage',
  'Eligibility Note',
  'Reward Generated Date',
  'Reward Expiry Date',
  'Scratched',
  'Scratched Date',
  'Redeemed',
  'Redeemed Date',
  'Submission ID',
  'Updated At'
];

const ALLOWED_REWARD_TYPES = {
  PCT_5: 5,
  PCT_3: 3,
  PCT_2: 2,
  FREE_CONSULT: 0,
  FREE_ADDON: 0
};

const CALENDAR_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

// ── HTTP Entry Points ────────────────────────────────────────────────────────

function doGet(e) {
  try {
    const params = (e && e.parameter) ? e.parameter : {};
    const action = String(params.action || 'availability').trim().toLowerCase();

    if (action === 'availability') {
      const bookings = collectBookedSlots(getLeadsSheet());
      return jsonResponse({
        status: 'ok',
        timezone: TIMEZONE,
        bookings: bookings
      });
    }

    return jsonResponse({ status: 'error', error: 'Unsupported GET action.' });
  } catch (err) {
    return jsonResponse({
      status: 'error',
      error: err && err.message ? String(err.message) : String(err)
    });
  }
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse({ result: 'error', error: 'Empty request body.' });
    }

    const envelope = JSON.parse(e.postData.contents);

    const isBooking =
      envelope &&
      typeof envelope === 'object' &&
      (String(envelope.email || '').trim().toUpperCase() === 'CALENDAR_BOOKING' ||
        String(envelope.action || '').trim() === 'book');

    // 1. Calendar booking (supports both email==='CALENDAR_BOOKING' and action==='book')
    if (isBooking) {
      return handleCalendarBookingPost(envelope);
    }

    // 2. Legacy website leads (chatbot.js, main.js blog comments — no `action` field)
    if (!envelope || typeof envelope !== 'object' || !envelope.action) {
      return handleLegacyLeadPost(envelope || {});
    }

    const action = String(envelope.action).trim();

    // 3. HMAC-authenticated Quote Builder reward actions
    const bridgeActions = {
      reward_get_or_create: handleRewardGetOrCreate,
      reward_get: handleRewardGet,
      reward_mark_scratched: handleRewardMarkScratched,
      quote_submit: handleQuoteSubmit
    };

    if (!Object.prototype.hasOwnProperty.call(bridgeActions, action)) {
      return jsonResponse({ result: 'error', error: 'Unsupported action.' });
    }

    const authErr = verifyBridgeAuth(action, envelope);
    if (authErr) {
      return jsonResponse({ result: 'unauthorized', error: authErr });
    }

    const payload = JSON.parse(envelope.payloadJson || '{}');

    const rateLimitErr = checkScriptRateLimit(action, payload.clientIpHash);
    if (rateLimitErr) {
      return jsonResponse({
        result: 'rate_limited',
        error: 'Too many requests. Please wait a moment and try again.',
        retryAfterSec: rateLimitErr
      });
    }

    const lock = LockService.getScriptLock();
    if (!lock.tryLock(LOCK_WAIT_MS)) {
      return jsonResponse({ result: 'busy', code: 'LOCK_BUSY', error: 'Spreadsheet is busy. Please retry.' });
    }

    try {
      const handler = bridgeActions[action];
      const result = handler(payload);
      return jsonResponse(result);
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return jsonResponse({
      result: 'error',
      error: err && err.message ? String(err.message) : String(err)
    });
  }
}

function doOptions() {
  return ContentService.createTextOutput('').setMimeType(ContentService.MimeType.JSON);
}

// ── Calendar Booking & Availability (Columns A–E Only) ───────────────────────

function collectBookedSlots(leadsSheet) {
  const lastRow = leadsSheet.getLastRow();
  if (lastRow < 2) return [];

  const scanCols = Math.max(LEGACY_NUM_COLS, leadsSheet.getLastColumn());
  const values = leadsSheet.getRange(2, 1, lastRow - 1, scanCols).getValues();
  const seen = {};
  const bookings = [];

  for (let i = 0; i < values.length; i++) {
    const sheetRowNum = i + 2;
    // Strictly skip header row 153
    if (sheetRowNum === QUOTE_HEADER_ROW) continue;

    const extracted = extractBookingFromAnyColumn(values[i]);
    if (!extracted) continue;

    const key = extracted.dateKey + '|' + extracted.time;
    if (seen[key]) continue;
    seen[key] = true;

    bookings.push({
      date: extracted.dateKey,
      dateKey: extracted.dateKey,
      time: extracted.time,
      message: extracted.message
    });
  }

  return bookings;
}

function extractBookingFromAnyColumn(rowValues) {
  for (let c = 0; c < rowValues.length; c++) {
    const cell = String(rowValues[c] || '').trim();
    if (!cell) continue;
    const parsed = extractBookingFromMessage(cell);
    if (parsed) {
      return {
        dateKey: parsed.dateKey,
        time: parsed.time,
        message: cell
      };
    }
  }
  return null;
}

function extractBookingFromMessage(message) {
  const match = String(message || '').match(/Scheduled for\s+(.+?)\s+at\s+(\d{1,2}:\d{2}\s*(?:AM|PM))/i);
  if (!match) return null;
  const dateKey = parseCalendarDateToKey(match[1]);
  const time = normalizeCalendarTime(match[2]);
  if (!dateKey || !time) return null;
  return { dateKey: dateKey, time: time };
}

function handleCalendarBookingPost(data) {
  const name = String(data.name || '').trim();
  const phone = String(data.phone || '').trim();
  const dateRaw = String(data.dateKey || data.date || '').trim();
  const timeRaw = String(data.time || '').trim();
  const displayDate = String(data.date || dateRaw).trim();

  if (!name || !phone || !dateRaw || !timeRaw) {
    return jsonResponse({ status: 'error', result: 'error', message: 'Missing required booking fields.' });
  }

  const dateKey = parseCalendarDateToKey(dateRaw);
  const slotTime = normalizeCalendarTime(timeRaw);
  if (!dateKey || !slotTime) {
    return jsonResponse({ status: 'error', result: 'error', message: 'Invalid booking date or time format.' });
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    return jsonResponse({ status: 'busy', result: 'busy', message: 'Booking system is busy. Please retry.' });
  }

  try {
    const leadsSheet = getLeadsSheet();
    const existing = collectBookedSlots(leadsSheet);
    for (let i = 0; i < existing.length; i++) {
      if (existing[i].dateKey === dateKey && existing[i].time === slotTime) {
        return jsonResponse({
          status: 'conflict',
          result: 'conflict',
          message: 'Sorry, this time slot was just booked. Please choose another available slot.'
        });
      }
    }

    const message = String(data.message || '').trim() ||
      ('[STRATEGY CALL]: Scheduled for ' + displayDate + ' at ' + slotTime + ' (IST)');

    // Write strictly columns A–E at row >= 154 (never touches rows 1–152, row 153, or F–R)
    const nextRow = getNextDataRow(leadsSheet);
    const rowValues = [[
      new Date(),
      sanitizeSheetCell(name),
      sanitizeSheetCell(phone),
      sanitizeSheetCell(data.email || 'CALENDAR_BOOKING'),
      sanitizeSheetCell(message)
    ]];
    leadsSheet.getRange(nextRow, 1, 1, LEGACY_NUM_COLS).setValues(rowValues);
    SpreadsheetApp.flush();

    return jsonResponse({
      success: true,
      status: 'success',
      result: 'success',
      dateKey: dateKey,
      time: slotTime
    });
  } finally {
    lock.releaseLock();
  }
}

function parseCalendarDateToKey(dateStr) {
  if (!dateStr) return null;
  const s = String(dateStr).trim();
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
    return s;
  }
  const displayMatch = s.match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
  if (displayMatch) {
    const d = Number(displayMatch[1]);
    const monthName = displayMatch[2].toLowerCase();
    const y = Number(displayMatch[3]);
    let mIdx = -1;
    for (let i = 0; i < CALENDAR_MONTHS.length; i++) {
      if (CALENDAR_MONTHS[i].toLowerCase() === monthName) { mIdx = i; break; }
    }
    if (mIdx === -1 || d < 1 || d > 31) return null;
    const dt = new Date(Date.UTC(y, mIdx, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mIdx || dt.getUTCDate() !== d) return null;
    return String(y) + '-' + pad2(mIdx + 1) + '-' + pad2(d);
  }
  return null;
}

function normalizeCalendarTime(t) {
  const m = String(t || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 1 || h > 12 || min < 0 || min > 59) return null;
  return pad2(h) + ':' + pad2(min) + ' ' + m[3].toUpperCase();
}

function pad2(n) {
  return (n < 10 ? '0' : '') + String(n);
}

// ── Legacy Leads (Chatbot & Blog Comments — Columns A–E Only) ────────────────

function handleLegacyLeadPost(data) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_WAIT_MS)) {
    return jsonResponse({ success: false, status: 'busy', result: 'busy', error: 'Spreadsheet is busy. Please retry.' });
  }
  try {
    const leadsSheet = getLeadsSheet();
    const nextRow = getNextDataRow(leadsSheet);
    const rowValues = [[
      toLegacyDateCell(data.date),
      sanitizeSheetCell(data.name || ''),
      sanitizeSheetCell(data.phone || data.contact || ''),
      sanitizeSheetCell(data.email || ''),
      sanitizeSheetCell(data.message || data.details || '')
    ]];
    // Exclusively A–E legacy submissions at row >= 154 (leaves F–R blank, never touches rows 1–153)
    leadsSheet.getRange(nextRow, 1, 1, LEGACY_NUM_COLS).setValues(rowValues);
    SpreadsheetApp.flush();
    return jsonResponse({
      success: true,
      status: 'success',
      result: 'success'
    });
  } finally {
    lock.releaseLock();
  }
}

function toLegacyDateCell(value) {
  if (value instanceof Date && !isNaN(value.getTime())) return value;
  if (value === undefined || value === null || String(value).trim() === '') return new Date();
  const str = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/i.test(str)) {
    const ms = Date.parse(str);
    if (isFinite(ms)) return new Date(ms);
  }
  return sanitizeSheetCell(str);
}

// ── Bridge Auth & Replay Protection ──────────────────────────────────────────

function verifyBridgeAuth(action, envelope) {
  const secret = PropertiesService.getScriptProperties().getProperty('QUOTE_REWARD_BRIDGE_SECRET');
  if (!secret || secret.length < 16) {
    return 'Bridge secret is not configured in Script Properties.';
  }

  const auth = envelope.bridgeAuth;
  if (!auth || typeof auth !== 'object') {
    return 'Missing bridge authentication.';
  }

  const timestampStr = String(auth.timestamp || '');
  const nonce = String(auth.nonce || '');
  const signature = String(auth.signature || '');
  const payloadJson = String(envelope.payloadJson || '');

  if (!/^\d{10,15}$/.test(timestampStr) || !/^[0-9a-f]{16,64}$/i.test(nonce) || !/^[0-9a-f]{64}$/i.test(signature)) {
    return 'Malformed bridge authentication fields.';
  }

  const ts = Number(timestampStr);
  if (!isFinite(ts) || Math.abs(Date.now() - ts) > BRIDGE_MAX_SKEW_MS) {
    return 'Bridge request timestamp expired.';
  }

  const signatureInput = timestampStr + '.' + nonce + '.' + action + '.' + payloadJson;
  const expectedSig = computeHmacSha256Hex(signatureInput, secret);
  if (!timingSafeEqualHex(signature.toLowerCase(), expectedSig)) {
    return 'Invalid bridge signature.';
  }

  const cache = CacheService.getScriptCache();
  const nonceKey = 'qb_nonce_' + nonce.toLowerCase();
  if (cache.get(nonceKey)) {
    return 'Bridge request replay detected.';
  }
  cache.put(nonceKey, '1', 360);

  return null;
}

function computeHmacSha256Hex(value, secret) {
  const bytes = Utilities.computeHmacSha256Signature(value, secret, Utilities.Charset.UTF_8);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hex += (b < 16 ? '0' : '') + b.toString(16);
  }
  return hex;
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function checkScriptRateLimit(action, clientIpHash) {
  const hash = String(clientIpHash || '').replace(/[^0-9a-f]/gi, '').slice(0, 24);
  if (!hash) return null;

  const limits = {
    reward_get_or_create: { max: 12, windowSec: 600 },
    reward_mark_scratched: { max: 20, windowSec: 600 },
    reward_get: { max: 30, windowSec: 600 },
    quote_submit: { max: 10, windowSec: 600 }
  };
  const cfg = limits[action];
  if (!cfg) return null;

  const cache = CacheService.getScriptCache();
  const key = 'qb_rl_' + action + '_' + hash;
  const current = Number(cache.get(key) || '0');
  if (current >= cfg.max) {
    return cfg.windowSec;
  }
  cache.put(key, String(current + 1), cfg.windowSec);
  return null;
}

// ── Quote Builder Reward Actions (QuoteRewards Tab, Under LockService) ───────

function handleRewardGetOrCreate(payload) {
  const quoteSessionId = String(payload.quoteSessionId || '').trim().toLowerCase();
  const candidate = payload.candidate;

  if (!quoteSessionId || !candidate || typeof candidate !== 'object') {
    return { result: 'error', error: 'Invalid reward creation payload.' };
  }
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_REWARD_TYPES, candidate.type)) {
    return { result: 'error', error: 'Invalid reward type.' };
  }
  const expectedPct = ALLOWED_REWARD_TYPES[candidate.type];
  if (Number(candidate.discountPercent) !== expectedPct || Number(candidate.discountPercent) > MAX_DISCOUNT_PERCENT) {
    return { result: 'error', error: 'Invalid reward discount percentage.' };
  }

  const sheet = getRewardsSheet();
  const found = findRewardRowBySessionId(sheet, quoteSessionId);
  if (found) {
    return {
      result: 'success',
      isNew: false,
      reward: reconcileRewardWithLeads(found.record)
    };
  }

  const nowIso = new Date().toISOString();
  const record = {
    quoteSessionId: quoteSessionId,
    rewardId: String(candidate.rewardId || '').trim(),
    type: String(candidate.type),
    description: String(candidate.description || ''),
    discountPercent: expectedPct,
    eligibilityNote: String(candidate.eligibilityNote || ''),
    generatedAt: String(candidate.generatedAt || nowIso),
    expiresAt: String(candidate.expiresAt || ''),
    scratched: false,
    scratchedAt: '',
    redeemed: false,
    redeemedAt: '',
    submissionId: '',
    updatedAt: nowIso
  };

  sheet.appendRow(rewardRecordToRow(record));
  SpreadsheetApp.flush();

  return {
    result: 'success',
    isNew: true,
    reward: record
  };
}

function handleRewardGet(payload) {
  const quoteSessionId = String(payload.quoteSessionId || '').trim().toLowerCase();
  if (!quoteSessionId) {
    return { result: 'error', error: 'Missing quoteSessionId.' };
  }
  const sheet = getRewardsSheet();
  const found = findRewardRowBySessionId(sheet, quoteSessionId);
  if (!found) {
    return { result: 'not_found' };
  }
  return {
    result: 'success',
    reward: reconcileRewardWithLeads(found.record)
  };
}

function handleRewardMarkScratched(payload) {
  const quoteSessionId = String(payload.quoteSessionId || '').trim().toLowerCase();
  const rewardId = String(payload.rewardId || '').trim();
  const scratchedAt = String(payload.scratchedAt || new Date().toISOString());

  if (!quoteSessionId || !rewardId) {
    return { result: 'error', error: 'Missing reward identifiers.' };
  }

  const sheet = getRewardsSheet();
  const found = findRewardRowBySessionId(sheet, quoteSessionId);
  if (!found) {
    return { result: 'not_found' };
  }
  if (found.record.rewardId !== rewardId) {
    return { result: 'mismatch' };
  }
  const expMs = Date.parse(found.record.expiresAt);
  if (!isFinite(expMs) || Date.now() > expMs) {
    return { result: 'expired' };
  }

  if (!found.record.scratched) {
    found.record.scratched = true;
    found.record.scratchedAt = scratchedAt;
    found.record.updatedAt = new Date().toISOString();
    sheet.getRange(found.rowIndex, 1, 1, REWARD_HEADERS.length).setValues([rewardRecordToRow(found.record)]);
    SpreadsheetApp.flush();
  }

  return {
    result: 'success',
    reward: reconcileRewardWithLeads(found.record)
  };
}

// ── Atomic Quote Submission + Reward Redemption (A153:R153, Data Row 154+) ───

function handleQuoteSubmit(payload) {
  const lead = payload && payload.lead;
  if (!lead || typeof lead !== 'object') {
    return { result: 'invalid_input', error: 'Missing lead payload.' };
  }

  const submissionId = String(lead.submissionId || '').trim().toLowerCase();
  const quoteSessionId = String(lead.quoteSessionId || '').trim().toLowerCase();
  const rewardStatus = String(lead.rewardStatus || 'Not Applicable').trim();
  const rewardId = String(lead.rewardId || '').trim();

  if (!submissionId) {
    return { result: 'invalid_input', error: 'Missing submissionId.' };
  }

  const leadsSheet = getLeadsSheet();
  // STRICTLY READ-ONLY validation of A153:R153 — never modifies headers!
  const headers = readAndValidateQuoteHeaders(leadsSheet);

  // 1. Check duplicate Submission ID strictly in Quote Builder rows (row 154+)
  const existingLeadBySub = findLeadByColumnValue(leadsSheet, headers, 'Submission ID', submissionId);
  if (existingLeadBySub) {
    const existingRewardId = getLeadField(existingLeadBySub, headers, 'Reward ID');
    const existingStatus = getLeadField(existingLeadBySub, headers, 'Reward Status') || 'Not Applicable';
    const rewardsSheetCheck = getRewardsSheet();
    const rewardEntry = quoteSessionId ? findRewardRowBySessionId(rewardsSheetCheck, quoteSessionId) : null;
    if (existingRewardId === rewardId) {
      return {
        result: 'duplicate_submission',
        sameSubmissionReplay: true,
        rewardStatus: existingStatus,
        reward: rewardEntry ? rewardEntry.record : null
      };
    }
    return { result: 'duplicate_submission', sameSubmissionReplay: false };
  }

  // 2. Validate numeric quote math, 5% cap, and multi-service ₹100 floor rounding defensively.
  //    Discount Amount (column K) remains strictly the scratch-card discount only.
  const originalAmount = Number(lead.originalQuoteAmount);
  const discountAmount = Number(lead.discountAmount);
  const finalAmount = Number(lead.finalQuoteAmount);
  const roundingAdjustment =
    lead.roundingAdjustment === undefined || lead.roundingAdjustment === null || lead.roundingAdjustment === ''
      ? 0
      : Number(lead.roundingAdjustment);
  const hasSelectedCount =
    lead.selectedCount !== undefined && lead.selectedCount !== null && lead.selectedCount !== '';
  const selectedCount = hasSelectedCount ? Number(lead.selectedCount) : null;

  if (
    !isFinite(originalAmount) || originalAmount < 0 ||
    !isFinite(discountAmount) || discountAmount < 0 ||
    !isFinite(finalAmount) || finalAmount < 0 ||
    !isFinite(roundingAdjustment) || roundingAdjustment < 0 || roundingAdjustment >= 100 ||
    Math.floor(roundingAdjustment) !== roundingAdjustment ||
    (hasSelectedCount && (!isFinite(selectedCount) || selectedCount < 0))
  ) {
    return { result: 'invalid_input', error: 'Invalid quote amounts.' };
  }

  const discountedAmount = Math.round(originalAmount - discountAmount);
  if (hasSelectedCount && selectedCount < 2 && roundingAdjustment !== 0) {
    return { result: 'invalid_discount', error: 'Rounding adjustment applies only when 2 or more services are selected.' };
  }
  if (discountedAmount <= 0 && roundingAdjustment !== 0) {
    return { result: 'invalid_discount', error: 'Rounding adjustment cannot apply to a zero-amount quote.' };
  }
  if (Math.round(discountedAmount - roundingAdjustment) !== Math.round(finalAmount)) {
    return { result: 'invalid_discount', error: 'Final quote amount mismatch.' };
  }
  if (roundingAdjustment > 0 && Math.floor(discountedAmount / 100) * 100 !== Math.round(finalAmount)) {
    return { result: 'invalid_discount', error: 'Multi-service rounding must floor discounted amount to the nearest 100.' };
  }
  if (hasSelectedCount && selectedCount >= 2 && discountedAmount > 0 && Math.floor(discountedAmount / 100) * 100 !== Math.round(finalAmount)) {
    return { result: 'invalid_discount', error: 'Multi-service quote must be rounded down to the nearest 100.' };
  }

  // 3. Validate reward before recording anything
  let rewardsSheet = null;
  let rewardFound = null;

  if (rewardStatus === 'Redeemed') {
    if (!rewardId || !quoteSessionId) {
      return { result: 'mismatch', error: 'Missing reward identifiers.' };
    }

    const pct = Number(lead.rewardPercentage || 0);
    if (!isFinite(pct) || pct < 0 || pct > MAX_DISCOUNT_PERCENT) {
      return { result: 'invalid_discount', error: 'Reward percentage exceeds maximum allowed (5%).' };
    }
    if (discountAmount > Math.floor((originalAmount * MAX_DISCOUNT_PERCENT) / 100) + 1) {
      return { result: 'invalid_discount', error: 'Discount amount exceeds 5% cap.' };
    }

    rewardsSheet = getRewardsSheet();
    rewardFound = findRewardRowBySessionId(rewardsSheet, quoteSessionId);
    if (!rewardFound) {
      return { result: 'not_found', error: 'Reward record not found.' };
    }
    if (rewardFound.record.rewardId !== rewardId) {
      return { result: 'mismatch', error: 'Reward does not match quote session.' };
    }
    if (!rewardFound.record.scratched) {
      return { result: 'not_scratched', error: 'Reward has not been scratched yet.' };
    }

    const expMs = Date.parse(rewardFound.record.expiresAt);
    if (!isFinite(expMs) || Date.now() > expMs) {
      return { result: 'expired', error: 'Reward has expired.' };
    }

    // Defense-in-depth: check BOTH QuoteRewards AND Website Leads rows 154+
    if (rewardFound.record.redeemed || isRewardRedeemedInLeads(leadsSheet, headers, rewardId)) {
      return { result: 'duplicate_reward', error: 'Reward has already been redeemed.' };
    }

    const canonicalPct = ALLOWED_REWARD_TYPES[rewardFound.record.type];
    if (pct !== canonicalPct) {
      return { result: 'invalid_discount', error: 'Reward percentage does not match persisted reward.' };
    }
    if (canonicalPct === 0 && discountAmount !== 0) {
      return { result: 'invalid_discount', error: 'Non-monetary rewards cannot deduct from quote total.' };
    }
  } else {
    if (discountAmount !== 0 || Math.round(originalAmount - roundingAdjustment) !== Math.round(finalAmount)) {
      return { result: 'invalid_discount', error: 'Discount must be 0 when reward is Not Applicable.' };
    }
  }

  // 4. CRITICAL ATOMIC ORDER:
  //    Write Lead row strictly to A{nextRow}:R{nextRow} (nextRow >= 154) FIRST and flush.
  //    A reward can NEVER be marked Redeemed unless the lead row is recorded.
  const nextRow = getNextDataRow(leadsSheet);
  const row = buildQuoteRowAtoR(headers, lead);
  leadsSheet.getRange(nextRow, 1, 1, QUOTE_NUM_COLS).setValues([row]);
  SpreadsheetApp.flush();

  // 5. Mark QuoteRewards row Redeemed AFTER Website Leads row is committed
  let updatedReward = null;
  if (rewardFound && rewardsSheet) {
    rewardFound.record.redeemed = true;
    rewardFound.record.redeemedAt = new Date().toISOString();
    rewardFound.record.submissionId = submissionId;
    rewardFound.record.updatedAt = rewardFound.record.redeemedAt;
    rewardsSheet.getRange(rewardFound.rowIndex, 1, 1, REWARD_HEADERS.length).setValues([rewardRecordToRow(rewardFound.record)]);
    SpreadsheetApp.flush();
    updatedReward = rewardFound.record;
  }

  return {
    result: 'success',
    rowNumber: nextRow,
    submissionId: submissionId,
    rewardStatus: rewardStatus,
    reward: updatedReward
  };
}

// ── Sheet & Header Helpers (Explicit 'Website Leads', Read-Only Row 153) ─────

function getLeadsSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const configuredName = PropertiesService.getScriptProperties().getProperty('LEADS_SHEET_NAME');
  const sheetName = (configuredName && String(configuredName).trim()) || DEFAULT_LEADS_SHEET_NAME;
  const sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    // Fail loudly — NEVER fall back to getActiveSheet() or getSheets()[0]!
    throw new Error('Required leads sheet tab "' + sheetName + '" was not found.');
  }
  return sheet;
}

function getNextDataRow(leadsSheet) {
  return Math.max(QUOTE_DATA_START_ROW, leadsSheet.getLastRow() + 1);
}

function getRewardsSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(REWARDS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(REWARDS_SHEET_NAME);
    sheet.getRange(1, 1, 1, REWARD_HEADERS.length).setValues([REWARD_HEADERS]);
    SpreadsheetApp.flush();
  } else if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, REWARD_HEADERS.length).setValues([REWARD_HEADERS]);
    SpreadsheetApp.flush();
  }
  return sheet;
}

function readAndValidateQuoteHeaders(leadsSheet) {
  const headers = leadsSheet
    .getRange(QUOTE_HEADER_ROW, 1, 1, QUOTE_NUM_COLS)
    .getValues()[0]
    .map(function (h) { return String(h || '').trim(); });

  for (let i = 0; i < EXPECTED_HEADERS_A_TO_R.length; i++) {
    const expected = EXPECTED_HEADERS_A_TO_R[i];
    if (headers[i].toLowerCase() !== expected.toLowerCase()) {
      throw new Error(
        'Header mismatch at row ' + QUOTE_HEADER_ROW + ' column ' + columnIndexToLetter(i) +
        ': expected "' + expected + '", found "' + headers[i] + '". No headers were modified.'
      );
    }
  }
  return headers;
}

function columnIndexToLetter(idx) {
  return String.fromCharCode(65 + idx);
}

function toNativeDate(value) {
  if (value instanceof Date && !isNaN(value.getTime())) return value;
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim());
    if (isFinite(ms)) return new Date(ms);
  }
  return new Date();
}

function buildQuoteRowAtoR(headers, lead) {
  return [
    toNativeDate(lead.date),                                                        // A: Date, Time (native Date object)
    sanitizeSheetCell(lead.name || ''),                                             // B: Name
    sanitizeSheetCell(lead.phone || lead.contact || ''),                            // C: Contact
    sanitizeSheetCell(lead.email || ''),                                            // D: Email
    sanitizeSheetCell(lead.message || ''),                                          // E: Message
    sanitizeSheetCell(lead.rewardId || ''),                                         // F: Reward ID
    sanitizeSheetCell(lead.rewardType || ''),                                       // G: Reward Type
    sanitizeSheetCell(lead.rewardDescription || ''),                                // H: Reward Description
    lead.rewardPercentage !== '' && lead.rewardPercentage !== undefined
      ? lead.rewardPercentage
      : '',                                                                         // I: Reward Percentage
    lead.originalQuoteAmount,                                                       // J: Original Quote Amount
    lead.discountAmount,                                                            // K: Discount Amount
    lead.finalQuoteAmount,                                                          // L: Final Quote Amount
    sanitizeSheetCell(lead.rewardStatus || 'Not Applicable'),                       // M: Reward Status
    sanitizeSheetCell(lead.rewardGeneratedDate || ''),                              // N: Reward Generated Date
    sanitizeSheetCell(lead.rewardExpiryDate || ''),                                 // O: Reward Expiry Date
    sanitizeSheetCell(lead.quoteSessionId || ''),                                   // P: Quote Session ID
    sanitizeSheetCell(lead.submissionId || ''),                                     // Q: Submission ID
    sanitizeSheetCell(lead.source || 'quote_builder')                               // R: Source
  ];
}

function findLeadByColumnValue(leadsSheet, headers, columnName, targetValue) {
  const colIdx = findHeaderIndex(headers, columnName);
  if (colIdx < 0) return null;
  const lastRow = leadsSheet.getLastRow();
  if (lastRow < QUOTE_DATA_START_ROW) return null;

  const numRows = lastRow - QUOTE_DATA_START_ROW + 1;
  const values = leadsSheet.getRange(QUOTE_DATA_START_ROW, 1, numRows, QUOTE_NUM_COLS).getValues();
  const target = String(targetValue || '').trim().toLowerCase();
  for (let i = values.length - 1; i >= 0; i--) {
    if (String(values[i][colIdx] || '').trim().toLowerCase() === target) {
      return values[i];
    }
  }
  return null;
}

function isRewardRedeemedInLeads(leadsSheet, headers, rewardId) {
  const rwdCol = findHeaderIndex(headers, 'Reward ID');
  const statusCol = findHeaderIndex(headers, 'Reward Status');
  if (rwdCol < 0) return false;
  const lastRow = leadsSheet.getLastRow();
  if (lastRow < QUOTE_DATA_START_ROW) return false;

  const numRows = lastRow - QUOTE_DATA_START_ROW + 1;
  const values = leadsSheet.getRange(QUOTE_DATA_START_ROW, 1, numRows, QUOTE_NUM_COLS).getValues();
  const target = String(rewardId || '').trim().toUpperCase();
  for (let i = values.length - 1; i >= 0; i--) {
    if (String(values[i][rwdCol] || '').trim().toUpperCase() === target) {
      const st = statusCol >= 0 ? String(values[i][statusCol] || '').trim().toLowerCase() : 'redeemed';
      if (st === 'redeemed') return true;
    }
  }
  return false;
}

function reconcileRewardWithLeads(record) {
  if (record.redeemed) return record;
  try {
    const leadsSheet = getLeadsSheet();
    const lastRow = leadsSheet.getLastRow();
    if (lastRow >= QUOTE_DATA_START_ROW) {
      const headers = readAndValidateQuoteHeaders(leadsSheet);
      if (isRewardRedeemedInLeads(leadsSheet, headers, record.rewardId)) {
        record.redeemed = true;
      }
    }
  } catch (e) {
    // Non-fatal read reconciliation
  }
  return record;
}

function findHeaderIndex(headers, name) {
  const target = String(name || '').trim().toLowerCase();
  for (let i = 0; i < headers.length; i++) {
    if (String(headers[i] || '').trim().toLowerCase() === target) return i;
  }
  return -1;
}

function getLeadField(rowValues, headers, name) {
  const idx = findHeaderIndex(headers, name);
  return idx >= 0 ? String(rowValues[idx] || '').trim() : '';
}

function findRewardRowBySessionId(sheet, quoteSessionId) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  const values = sheet.getRange(2, 1, lastRow - 1, REWARD_HEADERS.length).getValues();
  const target = String(quoteSessionId || '').trim().toLowerCase();
  for (let i = 0; i < values.length; i++) {
    if (String(values[i][0] || '').trim().toLowerCase() === target) {
      return {
        rowIndex: i + 2,
        record: rowToRewardRecord(values[i])
      };
    }
  }
  return null;
}

function rewardRecordToRow(r) {
  return [
    sanitizeSheetCell(r.quoteSessionId),
    sanitizeSheetCell(r.rewardId),
    sanitizeSheetCell(r.type),
    sanitizeSheetCell(r.description),
    r.discountPercent,
    sanitizeSheetCell(r.eligibilityNote),
    sanitizeSheetCell(r.generatedAt),
    sanitizeSheetCell(r.expiresAt),
    r.scratched ? 'true' : 'false',
    sanitizeSheetCell(r.scratchedAt || ''),
    r.redeemed ? 'true' : 'false',
    sanitizeSheetCell(r.redeemedAt || ''),
    sanitizeSheetCell(r.submissionId || ''),
    sanitizeSheetCell(r.updatedAt || new Date().toISOString())
  ];
}

function rowToRewardRecord(row) {
  return {
    quoteSessionId: String(row[0] || '').trim().toLowerCase(),
    rewardId: String(row[1] || '').trim(),
    type: String(row[2] || '').trim(),
    description: String(row[3] || '').trim(),
    discountPercent: Number(row[4] || 0),
    eligibilityNote: String(row[5] || '').trim(),
    generatedAt: String(row[6] || '').trim(),
    expiresAt: String(row[7] || '').trim(),
    scratched: row[8] === true || String(row[8] || '').toLowerCase() === 'true',
    scratchedAt: String(row[9] || '').trim(),
    redeemed: row[10] === true || String(row[10] || '').toLowerCase() === 'true',
    redeemedAt: String(row[11] || '').trim(),
    submissionId: String(row[12] || '').trim(),
    updatedAt: String(row[13] || '').trim()
  };
}

// Prevent spreadsheet formula injection (=, +, -, @)
function sanitizeSheetCell(val) {
  if (val === undefined || val === null) return '';
  const str = String(val);
  if (/^[=+\-@\t\r]/.test(str)) {
    return "'" + str;
  }
  return str;
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
