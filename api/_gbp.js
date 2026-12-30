/**
 * api/_gbp.js
 *
 * Private shared Google Business Profile (GBP) OAuth & API helper.
 * Underscore prefix ensures Vercel does not expose this file as an HTTP endpoint.
 *
 * Completely isolated from GA4 & Search Console:
 * - Dedicated OAuth client: GBP_CLIENT_ID / GBP_CLIENT_SECRET / GBP_REDIRECT_URI
 * - Dedicated cookies: gbp_session / gbp_oauth_nonce
 * - Dedicated scope: https://www.googleapis.com/auth/business.manage
 * - Never exposes client secrets, access tokens, or refresh tokens to frontend code.
 */

'use strict';

const { decryptSession, hmac256 } = require('./_crypto');
const { parseCookies, formatIST } = require('./_ga4');

const GBP_SESSION_COOKIE = 'gbp_session';
const GBP_NONCE_COOKIE = 'gbp_oauth_nonce';
const GBP_SCOPE = 'https://www.googleapis.com/auth/business.manage';
const GBP_STATE_DOMAIN = 'anshidck-gbp-oauth-state-v1';

const GBP_DAILY_METRICS = Object.freeze([
  'BUSINESS_IMPRESSIONS_DESKTOP_MAPS',
  'BUSINESS_IMPRESSIONS_DESKTOP_SEARCH',
  'BUSINESS_IMPRESSIONS_MOBILE_MAPS',
  'BUSINESS_IMPRESSIONS_MOBILE_SEARCH',
  'BUSINESS_CONVERSATIONS',
  'BUSINESS_DIRECTION_REQUESTS',
  'CALL_CLICKS',
  'WEBSITE_CLICKS'
]);

function deriveGbpStateSecret(sessionSecret) {
  return hmac256(GBP_STATE_DOMAIN, String(sessionSecret || ''));
}

function getGbpOAuthConfig() {
  const clientId = String(process.env.GBP_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.GBP_CLIENT_SECRET || '').trim();
  const redirectUri = String(process.env.GBP_REDIRECT_URI || '').trim();
  const sessionSecret = String(process.env.SESSION_SECRET || '').trim();
  const encKey = String(process.env.TOKEN_ENCRYPTION_KEY || '').trim();

  const missing = [];
  if (!clientId) missing.push('GBP_CLIENT_ID');
  if (!clientSecret) missing.push('GBP_CLIENT_SECRET');
  if (!redirectUri) missing.push('GBP_REDIRECT_URI');
  if (!sessionSecret) missing.push('SESSION_SECRET');
  if (!encKey) missing.push('TOKEN_ENCRYPTION_KEY');

  return {
    configured: missing.length === 0,
    missing,
    clientId,
    clientSecret,
    redirectUri,
    sessionSecret,
    encKey
  };
}

function buildCookie(name, value, opts = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (opts.httpOnly) parts.push('HttpOnly');
  if (opts.secure) parts.push('Secure');
  if (opts.sameSite) parts.push(`SameSite=${opts.sameSite}`);
  if (opts.path) parts.push(`Path=${opts.path}`);
  if (opts.maxAge !== undefined) parts.push(`Max-Age=${opts.maxAge}`);
  return parts.join('; ');
}

function getGbpSessionStatus(cookieHeader) {
  const cfg = getGbpOAuthConfig();
  if (!cfg.configured) {
    return {
      gbpConfigured: false,
      gbpConnected: false,
      gbpMissingConfig: cfg.missing,
      gbpExpiresAt: null
    };
  }

  const cookies = parseCookies(cookieHeader);
  const raw = cookies[GBP_SESSION_COOKIE];
  if (!raw) {
    return {
      gbpConfigured: true,
      gbpConnected: false,
      gbpMissingConfig: [],
      gbpExpiresAt: null
    };
  }

  try {
    const session = decryptSession(raw, cfg.encKey);
    if (!session || typeof session.token !== 'string' || !session.token) {
      return { gbpConfigured: true, gbpConnected: false, gbpMissingConfig: [], gbpExpiresAt: null };
    }
    const scopes = typeof session.scope === 'string' ? session.scope.split(/\s+/).filter(Boolean) : [];
    const hasScope = scopes.length === 0 ? true : scopes.includes(GBP_SCOPE);
    return {
      gbpConfigured: true,
      gbpConnected: hasScope,
      gbpHasScope: hasScope,
      gbpMissingConfig: [],
      gbpExpiresAt: session.exp || null
    };
  } catch (err) {
    return {
      gbpConfigured: true,
      gbpConnected: false,
      gbpExpired: Boolean(err && err.expired),
      gbpMissingConfig: [],
      gbpExpiresAt: null
    };
  }
}

async function fetchGbpAccessToken(refreshToken, clientId, clientSecret) {
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token'
    })
  });

  if (!tokenRes.ok) {
    const err = new Error(`GBP token exchange failed (${tokenRes.status})`);
    err.status = tokenRes.status;
    throw err;
  }

  const tokenData = await tokenRes.json();
  if (!tokenData || !tokenData.access_token) {
    throw new Error('No access_token returned for GBP session.');
  }
  return tokenData.access_token;
}

async function authenticateGbpSession(req, res, allowedMethods = ['GET']) {
  if (!allowedMethods.includes(req.method)) {
    res.setHeader('Allow', allowedMethods.join(', '));
    res.status(405).json({ error: 'Method not allowed.' });
    return null;
  }

  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

  const cfg = getGbpOAuthConfig();
  if (!cfg.configured) {
    res.status(503).json({
      error: 'Google Business Profile OAuth is not configured on this server.',
      code: 'GBP_UNCONFIGURED',
      missing: cfg.missing
    });
    return null;
  }

  const cookies = parseCookies(req.headers.cookie);
  const sessionCookie = cookies[GBP_SESSION_COOKIE];
  if (!sessionCookie) {
    res.status(401).json({
      error: 'Connect your Google Business Profile account to view profile info and metrics.',
      code: 'GBP_AUTH_REQUIRED',
      requiresGbpAuth: true
    });
    return null;
  }

  let session;
  try {
    session = decryptSession(sessionCookie, cfg.encKey);
  } catch (err) {
    res.status(401).json({
      error: err && err.expired
        ? 'Your Google Business Profile session expired. Please reconnect.'
        : 'Your Google Business Profile session is invalid. Please reconnect.',
      code: 'GBP_AUTH_REQUIRED',
      requiresGbpAuth: true,
      expired: Boolean(err && err.expired)
    });
    return null;
  }

  if (!session || typeof session.token !== 'string' || !session.token) {
    res.status(401).json({
      error: 'Google Business Profile session is missing credentials. Please reconnect.',
      code: 'GBP_AUTH_REQUIRED',
      requiresGbpAuth: true
    });
    return null;
  }

  const grantedScopes = typeof session.scope === 'string'
    ? session.scope.split(/\s+/).filter(Boolean)
    : [];
  if (grantedScopes.length > 0 && !grantedScopes.includes(GBP_SCOPE)) {
    res.status(403).json({
      error: 'Google Business Profile permission (business.manage) was not granted. Please reconnect.',
      code: 'GBP_INSUFFICIENT_SCOPE',
      requiresGbpAuth: true
    });
    return null;
  }

  let accessToken;
  try {
    accessToken = await fetchGbpAccessToken(session.token, cfg.clientId, cfg.clientSecret);
  } catch (err) {
    console.error('[gbp] Access token renewal failed:', err.message);
    res.status(401).json({
      error: 'Google Business Profile authorization expired or was revoked. Please reconnect.',
      code: 'GBP_AUTH_REQUIRED',
      requiresGbpAuth: true
    });
    return null;
  }

  return {
    accessToken,
    scope: typeof session.scope === 'string' ? session.scope : ''
  };
}

async function gbpFetchJson(url, accessToken) {
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json'
    }
  });

  if (!response.ok) {
    const errJson = await response.json().catch(() => null);
    const errObj = errJson && errJson.error ? errJson.error : {};
    const message = errObj.message || response.statusText || 'Google Business Profile API error';
    const apiStatus = errObj.status || '';
    const err = new Error(`GBP API error (${response.status}): ${message}`);
    err.status = response.status;
    err.apiStatus = apiStatus;
    err.isQuota = response.status === 429 || apiStatus === 'RESOURCE_EXHAUSTED';
    err.isForbidden = response.status === 403;
    throw err;
  }

  return response.json();
}

async function listGbpAccounts(accessToken) {
  const data = await gbpFetchJson('https://mybusinessaccountmanagement.googleapis.com/v1/accounts', accessToken);
  return Array.isArray(data && data.accounts) ? data.accounts : [];
}

async function listGbpLocations(accountName, accessToken) {
  const readMask = [
    'name',
    'title',
    'storeCode',
    'phoneNumbers',
    'websiteUri',
    'categories',
    'storefrontAddress',
    'openInfo',
    'metadata'
  ].join(',');
  const url = `https://mybusinessbusinessinformation.googleapis.com/v1/${accountName}/locations?readMask=${encodeURIComponent(readMask)}&pageSize=100`;
  const data = await gbpFetchJson(url, accessToken);
  return Array.isArray(data && data.locations) ? data.locations : [];
}

async function fetchGbpPerformance(locationName, accessToken, startDateObj, endDateObj) {
  // Normalize location resource name for Business Profile Performance API: locations/{id}
  const match = String(locationName || '').match(/(locations\/[^/]+)/);
  const locPath = match ? match[1] : String(locationName || '');

  const params = new URLSearchParams();
  for (const metric of GBP_DAILY_METRICS) {
    params.append('dailyMetrics', metric);
  }
  params.set('dailyRange.startDate.year', String(startDateObj.year));
  params.set('dailyRange.startDate.month', String(startDateObj.month));
  params.set('dailyRange.startDate.day', String(startDateObj.day));
  params.set('dailyRange.endDate.year', String(endDateObj.year));
  params.set('dailyRange.endDate.month', String(endDateObj.month));
  params.set('dailyRange.endDate.day', String(endDateObj.day));

  const url = `https://businessprofileperformance.googleapis.com/v1/${locPath}:fetchMultiDailyMetricsTimeSeries?${params.toString()}`;
  return gbpFetchJson(url, accessToken);
}

function summarizePerformanceSeries(apiData) {
  const totals = {
    impressionsTotal: 0,
    impressionsSearch: 0,
    impressionsMaps: 0,
    websiteClicks: 0,
    callClicks: 0,
    directionRequests: 0,
    conversations: 0
  };
  const dailyMap = new Map();

  const multiGroups = Array.isArray(apiData && apiData.multiDailyMetricTimeSeries)
    ? apiData.multiDailyMetricTimeSeries
    : [];

  for (const group of multiGroups) {
    const seriesList = Array.isArray(group && group.dailyMetricTimeSeries)
      ? group.dailyMetricTimeSeries
      : [];
    for (const s of seriesList) {
      const metric = s && s.dailyMetric;
      const points = (s && s.timeSeries && Array.isArray(s.timeSeries.datedValues))
        ? s.timeSeries.datedValues
        : [];
      for (const pt of points) {
        if (!pt || !pt.date) continue;
        const val = Number(pt.value) || 0;
        const dateStr = `${pt.date.year}-${String(pt.date.month).padStart(2, '0')}-${String(pt.date.day).padStart(2, '0')}`;
        if (!dailyMap.has(dateStr)) {
          dailyMap.set(dateStr, {
            date: dateStr,
            impressions: 0,
            websiteClicks: 0,
            callClicks: 0,
            directionRequests: 0,
            conversations: 0
          });
        }
        const day = dailyMap.get(dateStr);

        if (metric === 'BUSINESS_IMPRESSIONS_DESKTOP_SEARCH' || metric === 'BUSINESS_IMPRESSIONS_MOBILE_SEARCH') {
          totals.impressionsSearch += val;
          totals.impressionsTotal += val;
          day.impressions += val;
        } else if (metric === 'BUSINESS_IMPRESSIONS_DESKTOP_MAPS' || metric === 'BUSINESS_IMPRESSIONS_MOBILE_MAPS') {
          totals.impressionsMaps += val;
          totals.impressionsTotal += val;
          day.impressions += val;
        } else if (metric === 'WEBSITE_CLICKS') {
          totals.websiteClicks += val;
          day.websiteClicks += val;
        } else if (metric === 'CALL_CLICKS') {
          totals.callClicks += val;
          day.callClicks += val;
        } else if (metric === 'BUSINESS_DIRECTION_REQUESTS') {
          totals.directionRequests += val;
          day.directionRequests += val;
        } else if (metric === 'BUSINESS_CONVERSATIONS') {
          totals.conversations += val;
          day.conversations += val;
        }
      }
    }
  }

  const daily = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));
  return { totals, daily };
}

function normalizeAccount(a) {
  return {
    name: a.name || '',
    accountName: a.accountName || a.name || 'Unnamed Account',
    type: a.type || '',
    verificationState: a.verificationState || '',
    role: a.role || ''
  };
}

function normalizeLocation(loc, accountName) {
  const addr = loc.storefrontAddress || {};
  const addressParts = [
    ...(Array.isArray(addr.addressLines) ? addr.addressLines : []),
    addr.locality,
    addr.administrativeArea,
    addr.postalCode
  ].filter(Boolean);

  return {
    name: loc.name || '',
    accountName: accountName || '',
    title: loc.title || 'Untitled Location',
    primaryPhone: (loc.phoneNumbers && loc.phoneNumbers.primaryPhone) || '',
    websiteUri: loc.websiteUri || '',
    primaryCategory: (loc.categories && loc.categories.primaryCategory && loc.categories.primaryCategory.displayName) || '',
    address: addressParts.join(', '),
    openStatus: (loc.openInfo && loc.openInfo.status) || '',
    mapsUri: (loc.metadata && loc.metadata.mapsUri) || '',
    newReviewUri: (loc.metadata && loc.metadata.newReviewUri) || '',
    placeId: (loc.metadata && loc.metadata.placeId) || '',
    hasVoiceOfMerchant: Boolean(loc.metadata && loc.metadata.hasVoiceOfMerchant)
  };
}

module.exports = {
  GBP_SESSION_COOKIE,
  GBP_NONCE_COOKIE,
  GBP_SCOPE,
  GBP_DAILY_METRICS,
  deriveGbpStateSecret,
  getGbpOAuthConfig,
  buildCookie,
  getGbpSessionStatus,
  authenticateGbpSession,
  listGbpAccounts,
  listGbpLocations,
  fetchGbpPerformance,
  summarizePerformanceSeries,
  normalizeAccount,
  normalizeLocation,
  formatIST
};
