/**
 * /api/gbp
 *
 * Protected Google Business Profile API proxy for the Analytics Dashboard.
 * Authenticates via the dedicated encrypted gbp_session cookie.
 * Never exposes client secrets, access tokens, or refresh tokens to the browser.
 *
 * Query params:
 *   period   : 7d | 28d | 90d (default: 28d)
 *   account  : optional account resource name (accounts/...)
 *   location : optional location resource name (locations/...)
 */

'use strict';

const {
  authenticateGbpSession,
  listGbpAccounts,
  listGbpLocations,
  fetchGbpPerformance,
  summarizePerformanceSeries,
  normalizeAccount,
  normalizeLocation,
  formatIST
} = require('./_gbp');

const PERIOD_MAP = {
  '7d': { days: 7, label: 'Last 7 Days' },
  '28d': { days: 28, label: 'Last 28 Days' },
  '90d': { days: 90, label: 'Last 90 Days' }
};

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

module.exports = async function handler(req, res) {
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
};
