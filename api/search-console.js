/**
 * /api/search-console
 *
 * Serverless Google Search Console Search Analytics API v3 Proxy.
 * Authenticates via the encrypted ga_session cookie using shared OAuth helpers.
 * Never exposes OAuth secrets, refresh tokens, or access tokens to the browser.
 *
 * Note: Google Search Console data has an inherent 2–3 day reporting delay
 * and is kept strictly separate from GA4 historical and realtime metrics.
 */

'use strict';

const {
  formatIST,
  authenticateGoogleSession
} = require('./_ga4');

const DEFAULT_GSC_SITE_URL = 'https://www.anshidck.com/';

const PERIOD_MAP = {
  '7d':  { days: 7,  label: 'Last 7 Days' },
  '28d': { days: 28, label: 'Last 28 Days' },
  '3m':  { days: 90, label: 'Last 3 Months' }
};

/**
 * Shift a YYYY-MM-DD calendar date by deltaDays in UTC.
 * @param {string} yyyyMmDd
 * @param {number} deltaDays
 * @returns {string}
 */
function shiftDate(yyyyMmDd, deltaDays) {
  const d = new Date(`${yyyyMmDd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

/**
 * Resolve selectable reporting period (7d, 28d, 3m) in IST.
 * @param {Record<string, any>} query
 */
function resolveGscDateRange(query) {
  const rawPeriod = String((query && query.period) || '28d').toLowerCase();
  const cfg = PERIOD_MAP[rawPeriod];
  if (!cfg) {
    return {
      ok: false,
      error: 'Invalid period parameter. Supported values: 7d, 28d, 3m.'
    };
  }

  const endDate = formatIST(new Date()).date;
  const startDate = shiftDate(endDate, -(cfg.days - 1));

  return {
    ok: true,
    period: rawPeriod,
    label: cfg.label,
    daysCount: cfg.days,
    startDate,
    endDate
  };
}

/**
 * Execute a Search Console Search Analytics API query.
 * @param {string} siteUrl
 * @param {string} accessToken
 * @param {Object} payload
 */
async function querySearchAnalytics(siteUrl, accessToken, payload) {
  const url = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`;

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
    const errObj = errJson && errJson.error ? errJson.error : {};
    const message = errObj.message || response.statusText || 'Search Console API error';
    const reasons = Array.isArray(errObj.errors) ? errObj.errors.map(e => e.reason).filter(Boolean) : [];
    const detailsStatus = errObj.status || '';

    const error = new Error(`Search Console API error (${response.status}): ${message}`);
    error.status = response.status;
    error.reasons = reasons;
    error.apiStatus = detailsStatus;
    error.isQuota = response.status === 429 || detailsStatus === 'RESOURCE_EXHAUSTED';

    const msgLower = message.toLowerCase();
    const isInsufficientScope =
      response.status === 403 && (
        detailsStatus === 'PERMISSION_DENIED' && msgLower.includes('insufficient') ||
        reasons.includes('insufficientPermissions') ||
        msgLower.includes('insufficient authentication scopes') ||
        msgLower.includes('insufficient permission')
      );

    error.isInsufficientScope = isInsufficientScope;
    error.isForbidden = response.status === 403;
    throw error;
  }

  return response.json();
}

/**
 * Run an optional Search Console breakdown safely without failing the whole response.
 */
async function safeGSCCall(promise, label, warnings) {
  try {
    return await promise;
  } catch (err) {
    console.warn(`[gsc] Optional query "${label}" failed:`, err.message);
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

function mapMetricRow(row) {
  return {
    clicks: Number(row && row.clicks) || 0,
    impressions: Number(row && row.impressions) || 0,
    ctr: Number(row && row.ctr) || 0,
    position: Number(row && row.position) || 0
  };
}

module.exports = async function handler(req, res) {
  const auth = await authenticateGoogleSession(req, res, ['GET']);
  if (!auth) return;

  const siteUrl = (process.env.GSC_SITE_URL || DEFAULT_GSC_SITE_URL).trim();
  if (!siteUrl) {
    return res.status(503).json({
      error: 'Search Console property URL (GSC_SITE_URL) is not configured on this server.',
      code: 'UNCONFIGURED_GSC_SITE'
    });
  }

  const range = resolveGscDateRange(req.query || {});
  if (!range.ok) {
    return res.status(400).json({ error: range.error });
  }

  const { accessToken } = auth;
  const warnings = [];
  const basePayload = {
    startDate: range.startDate,
    endDate: range.endDate,
    type: 'web',
    dataState: 'all'
  };

  try {
    // Primary totals query (no dimensions) — used to validate scope/property access
    const totalsRes = await querySearchAnalytics(siteUrl, accessToken, basePayload);

    // Parallel breakdown queries
    const [dailyRes, queriesRes, pagesRes, countriesRes, devicesRes] = await Promise.all([
      safeGSCCall(
        querySearchAnalytics(siteUrl, accessToken, { ...basePayload, dimensions: ['date'], rowLimit: 120 }),
        'daily',
        warnings
      ),
      safeGSCCall(
        querySearchAnalytics(siteUrl, accessToken, { ...basePayload, dimensions: ['query'], rowLimit: 25 }),
        'queries',
        warnings
      ),
      safeGSCCall(
        querySearchAnalytics(siteUrl, accessToken, { ...basePayload, dimensions: ['page'], rowLimit: 25 }),
        'pages',
        warnings
      ),
      safeGSCCall(
        querySearchAnalytics(siteUrl, accessToken, { ...basePayload, dimensions: ['country'], rowLimit: 15 }),
        'countries',
        warnings
      ),
      safeGSCCall(
        querySearchAnalytics(siteUrl, accessToken, { ...basePayload, dimensions: ['device'], rowLimit: 10 }),
        'devices',
        warnings
      )
    ]);

    const totalRow = Array.isArray(totalsRes && totalsRes.rows) && totalsRes.rows[0]
      ? totalsRes.rows[0]
      : { clicks: 0, impressions: 0, ctr: 0, position: 0 };

    const daily = ((dailyRes && dailyRes.rows) || [])
      .map(r => ({
        date: (r.keys && r.keys[0]) || '',
        ...mapMetricRow(r)
      }))
      .filter(r => r.date)
      .sort((a, b) => a.date.localeCompare(b.date));

    const queries = ((queriesRes && queriesRes.rows) || []).map(r => ({
      query: (r.keys && r.keys[0]) || '(not set)',
      ...mapMetricRow(r)
    }));

    const pages = ((pagesRes && pagesRes.rows) || []).map(r => ({
      page: (r.keys && r.keys[0]) || '/',
      ...mapMetricRow(r)
    }));

    const countries = ((countriesRes && countriesRes.rows) || []).map(r => ({
      country: ((r.keys && r.keys[0]) || 'unknown').toUpperCase(),
      ...mapMetricRow(r)
    }));

    const devices = ((devicesRes && devicesRes.rows) || []).map(r => ({
      device: ((r.keys && r.keys[0]) || 'UNKNOWN').toLowerCase(),
      ...mapMetricRow(r)
    }));

    const latestDataDate = daily.length > 0 ? daily[daily.length - 1].date : null;

    return res.status(200).json({
      siteUrl,
      period: {
        key: range.period,
        label: range.label,
        startDate: range.startDate,
        endDate: range.endDate,
        daysCount: range.daysCount
      },
      summary: mapMetricRow(totalRow),
      daily,
      queries,
      pages,
      countries,
      devices,
      latestDataDate,
      fetchedAt: formatIST(new Date()),
      warnings
    });
  } catch (err) {
    console.error('[gsc] Search Console query failed:', err.message);

    if (err.isInsufficientScope) {
      return res.status(403).json({
        error: 'Google Search Console read-only permission is required. Please reconnect your Google account.',
        code: 'GSC_INSUFFICIENT_SCOPE',
        requiresReauth: true
      });
    }

    if (err.isForbidden) {
      return res.status(403).json({
        error: `Access denied for Search Console property (${siteUrl}). Ensure your Google account has verified access or reconnect with Search Console permissions.`,
        code: 'GSC_FORBIDDEN',
        requiresReauth: true
      });
    }

    if (err.status === 401) {
      return res.status(401).json({
        error: 'Google authorization expired or revoked. Please reconnect.',
        requiresAuth: true
      });
    }

    if (err.isQuota) {
      return res.status(429).json({
        error: 'Google Search Console API rate limit reached. Please try again shortly.',
        isQuota: true
      });
    }

    return res.status(502).json({
      error: 'Unable to load Google Search Console data right now. Your GA4 analytics remain unaffected.',
      detail: err.message
    });
  }
};
