/**
 * /api/analytics
 *
 * Serverless GA4 Data API v1beta Proxy.
 * Authenticates via the encrypted refresh token stored in the ga_session cookie.
 * Exchanging refresh tokens for short-lived access tokens occurs entirely server-side.
 * Never exposes OAuth secrets, tokens, or personal visitor data.
 *
 * Preserves all existing response fields while adding Stage 2 Visitor Intelligence:
 *  - Accurate inclusive date-range windows (7d = 6daysAgo..today, 30d = 29daysAgo..today)
 *  - Strict custom date validation
 *  - New vs Returning users, sessionsPerUser, averageSessionDuration, engagedSessions
 *  - Hourly arrival patterns & busiest days (Asia/Kolkata labelling)
 *  - Normalized page paths (consolidating trailing-slash / index.html / title variants without losing raw variants)
 *  - Landing pages, Browser, OS, and Device breakdowns
 *  - Source/Medium categorization (Google Organic, LinkedIn, AI Referrals, Social, Direct, Paid, Referral) & UTM Campaigns
 */

'use strict';

const {
  IST_TIMEZONE,
  formatIST,
  authenticateAnalyticsRequest,
  runGA4Report,
  safeGA4Call,
  normalizePagePath
} = require('./_ga4');

/**
 * Validate a strict YYYY-MM-DD calendar date string.
 */
function parseStrictDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return null;
  const d = new Date(`${str}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  if (d.toISOString().slice(0, 10) !== str) return null;
  return d;
}

/**
 * Resolve and validate date ranges from query parameters.
 * Note: GA4 runReport dateRanges are inclusive of both startDate and endDate.
 */
function resolveDateRange(query) {
  const period = String(query.period || '7d').toLowerCase();

  if (period === 'today') {
    return {
      ok: true,
      period: 'today',
      startDate: 'today',
      endDate: 'today',
      label: 'Today (IST)',
      daysCount: 1
    };
  }

  if (period === '7d') {
    return {
      ok: true,
      period: '7d',
      startDate: '6daysAgo',
      endDate: 'today',
      label: 'Last 7 Days',
      daysCount: 7
    };
  }

  if (period === '30d') {
    return {
      ok: true,
      period: '30d',
      startDate: '29daysAgo',
      endDate: 'today',
      label: 'Last 30 Days',
      daysCount: 30
    };
  }

  if (period === 'custom') {
    const start = String(query.startDate || '').trim();
    const end = String(query.endDate || '').trim();
    const startParsed = parseStrictDate(start);
    const endParsed = parseStrictDate(end);

    if (!startParsed || !endParsed) {
      return {
        ok: false,
        error: 'Custom date range requires valid startDate and endDate in YYYY-MM-DD format.'
      };
    }

    if (startParsed.getTime() > endParsed.getTime()) {
      return {
        ok: false,
        error: 'Custom startDate cannot be later than endDate.'
      };
    }

    const istToday = formatIST(new Date()).date;
    if (end > istToday) {
      return {
        ok: false,
        error: `Custom endDate cannot be in the future (latest allowed: ${istToday} IST).`
      };
    }

    const daysCount = Math.round((endParsed.getTime() - startParsed.getTime()) / 86400000) + 1;
    return {
      ok: true,
      period: 'custom',
      startDate: start,
      endDate: end,
      label: `${start} to ${end}`,
      daysCount
    };
  }

  // Default to Last 7 Days (inclusive)
  return {
    ok: true,
    period: '7d',
    startDate: '6daysAgo',
    endDate: 'today',
    label: 'Last 7 Days',
    daysCount: 7
  };
}

/**
 * Categorize a GA4 sessionSourceMedium string accurately without combining unrelated sources.
 */
function classifyTrafficSource(sourceMedium) {
  const raw = String(sourceMedium || '').trim().toLowerCase();
  const parts = raw.split('/').map(s => s.trim());
  const source = parts[0] || '';
  const medium = parts[1] || '';

  if (!raw || raw === '(not set)') return 'Unassigned';
  if (source === '(direct)' && (medium === '(none)' || !medium)) return 'Direct';

  if (
    medium === 'cpc' ||
    medium === 'ppc' ||
    medium === 'paid' ||
    medium === 'paidsocial' ||
    medium === 'paid_social' ||
    medium === 'display' ||
    medium === 'cpm'
  ) {
    return 'Paid Campaigns';
  }

  const aiDomains = [
    'chatgpt.com',
    'chat.openai.com',
    'openai.com',
    'perplexity.ai',
    'gemini.google.com',
    'bard.google.com',
    'claude.ai',
    'copilot.microsoft.com',
    'you.com',
    'phind.com',
    'meta.ai'
  ];
  if (aiDomains.some(d => source.includes(d))) {
    return 'AI Referrals';
  }

  if (source.includes('linkedin') || source.includes('lnkd.in')) {
    return 'LinkedIn';
  }

  if (source === 'google' && medium === 'organic') {
    return 'Google Organic';
  }

  if (medium === 'organic') {
    return 'Other Organic Search';
  }

  const socialKeywords = [
    'instagram',
    'facebook',
    'fb.com',
    't.co',
    'twitter',
    'x.com',
    'youtube',
    'pinterest',
    'reddit',
    'quora',
    'threads.net',
    'whatsapp',
    'wa.me',
    'telegram'
  ];
  if (
    medium === 'social' ||
    medium === 'organic_social' ||
    socialKeywords.some(k => source.includes(k))
  ) {
    return 'Social Media';
  }

  if (medium === 'referral') {
    return 'Referral Websites';
  }

  return 'Other';
}

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function getWeekdayFromYYYYMMDD(yyyymmdd) {
  if (!yyyymmdd || yyyymmdd.length !== 8) return null;
  const y = parseInt(yyyymmdd.slice(0, 4), 10);
  const m = parseInt(yyyymmdd.slice(4, 6), 10) - 1;
  const d = parseInt(yyyymmdd.slice(6, 8), 10);
  const dt = new Date(Date.UTC(y, m, d));
  return Number.isNaN(dt.getTime()) ? null : WEEKDAY_NAMES[dt.getUTCDay()];
}

module.exports = async function handler(req, res) {
  const auth = await authenticateAnalyticsRequest(req, res, ['GET', 'POST']);
  if (!auth) return;

  const { propertyId, accessToken } = auth;

  // ── 1. Resolve & Validate Date Range ──────────────────────────────────────
  const query = req.method === 'POST' ? { ...(req.query || {}), ...(req.body || {}) } : (req.query || {});
  const dateRange = resolveDateRange(query);
  if (!dateRange.ok) {
    return res.status(400).json({
      error: dateRange.error,
      code: 'INVALID_DATE_RANGE'
    });
  }

  const gaDateRanges = [{ startDate: dateRange.startDate, endDate: dateRange.endDate }];
  const warnings = [];
  const generatedAt = formatIST(new Date());

  try {
    // ── 2. Batch 1: Core Historical Reports (6 concurrent requests) ─────────
    const [
      overviewRes,
      trendsRes,
      channelsRes,
      sourcesRes,
      pagesRes,
      devicesRes
    ] = await Promise.all([
      runGA4Report(propertyId, accessToken, {
        dateRanges: gaDateRanges,
        metrics: [
          { name: 'activeUsers' },
          { name: 'totalUsers' },
          { name: 'newUsers' },
          { name: 'sessions' },
          { name: 'sessionsPerUser' },
          { name: 'screenPageViews' },
          { name: 'engagementRate' },
          { name: 'engagedSessions' },
          { name: 'userEngagementDuration' },
          { name: 'averageSessionDuration' }
        ],
        returnPropertyQuota: true
      }),
      runGA4Report(propertyId, accessToken, {
        dateRanges: gaDateRanges,
        dimensions: [{ name: 'date' }],
        metrics: [
          { name: 'activeUsers' },
          { name: 'newUsers' },
          { name: 'sessions' },
          { name: 'screenPageViews' }
        ],
        keepEmptyRows: true,
        orderBys: [{ dimension: { orderType: 'ALPHANUMERIC', dimensionName: 'date' } }]
      }),
      runGA4Report(propertyId, accessToken, {
        dateRanges: gaDateRanges,
        dimensions: [{ name: 'sessionDefaultChannelGroup' }],
        metrics: [
          { name: 'sessions' },
          { name: 'activeUsers' },
          { name: 'newUsers' },
          { name: 'screenPageViews' },
          { name: 'engagementRate' },
          { name: 'conversions' }
        ],
        orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
        limit: 20
      }),
      runGA4Report(propertyId, accessToken, {
        dateRanges: gaDateRanges,
        dimensions: [{ name: 'sessionSourceMedium' }],
        metrics: [
          { name: 'sessions' },
          { name: 'activeUsers' },
          { name: 'newUsers' },
          { name: 'screenPageViews' },
          { name: 'engagementRate' },
          { name: 'conversions' }
        ],
        orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
        limit: 50
      }),
      runGA4Report(propertyId, accessToken, {
        dateRanges: gaDateRanges,
        dimensions: [{ name: 'pagePath' }, { name: 'pageTitle' }],
        metrics: [
          { name: 'screenPageViews' },
          { name: 'activeUsers' },
          { name: 'userEngagementDuration' }
        ],
        orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }],
        limit: 100
      }),
      runGA4Report(propertyId, accessToken, {
        dateRanges: gaDateRanges,
        dimensions: [{ name: 'deviceCategory' }],
        metrics: [
          { name: 'activeUsers' },
          { name: 'sessions' },
          { name: 'screenPageViews' },
          { name: 'engagementRate' }
        ]
      })
    ]);

    // ── 3. Batch 2: Geo, Events, New/Returning & Hourly (4 concurrent) ──────
    const [
      geoRes,
      eventsRes,
      newVsReturningRes,
      hourlyRes
    ] = await Promise.all([
      safeGA4Call(
        runGA4Report(propertyId, accessToken, {
          dateRanges: gaDateRanges,
          dimensions: [{ name: 'country' }, { name: 'city' }],
          metrics: [
            { name: 'activeUsers' },
            { name: 'sessions' },
            { name: 'engagementRate' }
          ],
          orderBys: [{ metric: { metricName: 'activeUsers' }, desc: true }],
          limit: 25
        }),
        'geo',
        warnings
      ),
      safeGA4Call(
        runGA4Report(propertyId, accessToken, {
          dateRanges: gaDateRanges,
          dimensions: [{ name: 'eventName' }],
          metrics: [
            { name: 'eventCount' },
            { name: 'activeUsers' }
          ],
          orderBys: [{ metric: { metricName: 'eventCount' }, desc: true }],
          limit: 100
        }),
        'events',
        warnings
      ),
      safeGA4Call(
        runGA4Report(propertyId, accessToken, {
          dateRanges: gaDateRanges,
          dimensions: [{ name: 'newVsReturning' }],
          metrics: [
            { name: 'activeUsers' },
            { name: 'sessions' },
            { name: 'screenPageViews' },
            { name: 'engagementRate' },
            { name: 'averageSessionDuration' }
          ]
        }),
        'new_vs_returning',
        warnings
      ),
      safeGA4Call(
        runGA4Report(propertyId, accessToken, {
          dateRanges: gaDateRanges,
          dimensions: [{ name: 'dateHour' }],
          metrics: [
            { name: 'activeUsers' },
            { name: 'sessions' },
            { name: 'screenPageViews' }
          ],
          orderBys: [{ dimension: { orderType: 'ALPHANUMERIC', dimensionName: 'dateHour' } }],
          limit: 800
        }),
        'hourly',
        warnings
      )
    ]);

    // ── 4. Batch 3: Landing Pages, Browsers, OS, Campaigns (4 concurrent) ───
    const [
      landingPagesRes,
      browsersRes,
      osRes,
      campaignsRes
    ] = await Promise.all([
      safeGA4Call(
        runGA4Report(propertyId, accessToken, {
          dateRanges: gaDateRanges,
          dimensions: [{ name: 'landingPagePlusQueryString' }],
          metrics: [
            { name: 'sessions' },
            { name: 'activeUsers' },
            { name: 'newUsers' },
            { name: 'screenPageViews' },
            { name: 'engagementRate' },
            { name: 'averageSessionDuration' }
          ],
          orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
          limit: 30
        }),
        'landing_pages',
        warnings
      ),
      safeGA4Call(
        runGA4Report(propertyId, accessToken, {
          dateRanges: gaDateRanges,
          dimensions: [{ name: 'browser' }],
          metrics: [
            { name: 'activeUsers' },
            { name: 'sessions' },
            { name: 'engagementRate' }
          ],
          orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
          limit: 12
        }),
        'browsers',
        warnings
      ),
      safeGA4Call(
        runGA4Report(propertyId, accessToken, {
          dateRanges: gaDateRanges,
          dimensions: [{ name: 'operatingSystem' }],
          metrics: [
            { name: 'activeUsers' },
            { name: 'sessions' },
            { name: 'engagementRate' }
          ],
          orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
          limit: 12
        }),
        'operating_systems',
        warnings
      ),
      safeGA4Call(
        runGA4Report(propertyId, accessToken, {
          dateRanges: gaDateRanges,
          dimensions: [{ name: 'sessionCampaignName' }],
          metrics: [
            { name: 'sessions' },
            { name: 'activeUsers' },
            { name: 'screenPageViews' },
            { name: 'engagementRate' },
            { name: 'conversions' }
          ],
          orderBys: [{ metric: { metricName: 'sessions' }, desc: true }],
          limit: 25
        }),
        'campaigns',
        warnings
      )
    ]);

    // ── 5. Transform Overview & New vs Returning ────────────────────────────
    const overviewRow = overviewRes.rows && overviewRes.rows[0];
    const activeUsers = overviewRow ? parseInt(overviewRow.metricValues[0]?.value || '0', 10) : 0;
    const totalUsers = overviewRow ? parseInt(overviewRow.metricValues[1]?.value || '0', 10) : 0;
    const newUsers = overviewRow ? parseInt(overviewRow.metricValues[2]?.value || '0', 10) : 0;
    const totalSessions = overviewRow ? parseInt(overviewRow.metricValues[3]?.value || '0', 10) : 0;
    const sessionsPerUser = overviewRow ? parseFloat(overviewRow.metricValues[4]?.value || '0') : 0;
    const totalViews = overviewRow ? parseInt(overviewRow.metricValues[5]?.value || '0', 10) : 0;
    const engRate = overviewRow ? parseFloat(overviewRow.metricValues[6]?.value || '0') : 0;
    const engagedSessions = overviewRow ? parseInt(overviewRow.metricValues[7]?.value || '0', 10) : 0;
    const engDuration = overviewRow ? parseFloat(overviewRow.metricValues[8]?.value || '0') : 0;
    const avgSessionDuration = overviewRow ? parseFloat(overviewRow.metricValues[9]?.value || '0') : 0;
    const avgEngTime = activeUsers > 0 ? Math.round(engDuration / activeUsers) : 0;
    const hasData = activeUsers > 0 || totalSessions > 0 || totalViews > 0;

    const newVsReturning = (newVsReturningRes?.rows || []).map(row => ({
      segment: row.dimensionValues[0]?.value || '(not set)',
      users: parseInt(row.metricValues[0]?.value || '0', 10),
      sessions: parseInt(row.metricValues[1]?.value || '0', 10),
      pageviews: parseInt(row.metricValues[2]?.value || '0', 10),
      engagementRate: parseFloat(row.metricValues[3]?.value || '0'),
      avgSessionDuration: Math.round(parseFloat(row.metricValues[4]?.value || '0'))
    }));

    const returningEntry = newVsReturning.find(r => r.segment.toLowerCase() === 'returning');
    const newEntry = newVsReturning.find(r => r.segment.toLowerCase() === 'new');
    const returningUsers = returningEntry ? returningEntry.users : 0;
    const resolvedNewUsers = newEntry ? newEntry.users : newUsers;

    // ── 6. Timeline Trends & Busiest Days ───────────────────────────────────
    const trends = (trendsRes.rows || []).map(row => {
      const dateStr = row.dimensionValues[0]?.value || '';
      return {
        date: dateStr,
        weekday: getWeekdayFromYYYYMMDD(dateStr),
        users: parseInt(row.metricValues[0]?.value || '0', 10),
        newUsers: parseInt(row.metricValues[1]?.value || '0', 10),
        sessions: parseInt(row.metricValues[2]?.value || '0', 10),
        views: parseInt(row.metricValues[3]?.value || '0', 10)
      };
    });

    const weekdayAgg = new Map(WEEKDAY_NAMES.map(w => [w, { day: w, sessions: 0, users: 0, views: 0, occurrences: 0 }]));
    let busiestDate = null;
    for (const t of trends) {
      if (!busiestDate || t.sessions > busiestDate.sessions) {
        busiestDate = t;
      }
      if (t.weekday && weekdayAgg.has(t.weekday)) {
        const entry = weekdayAgg.get(t.weekday);
        entry.sessions += t.sessions;
        entry.users += t.users;
        entry.views += t.views;
        entry.occurrences += 1;
      }
    }
    const busiestDays = Array.from(weekdayAgg.values()).map(d => ({
      day: d.day,
      sessions: d.sessions,
      users: d.users,
      views: d.views,
      avgSessions: d.occurrences > 0 ? Number((d.sessions / d.occurrences).toFixed(1)) : 0
    }));
    const peakWeekday = [...busiestDays].sort((a, b) => b.sessions - a.sessions)[0] || null;

    // ── 7. Hourly Arrival Patterns (dateHour -> 24-hour distribution + recent windows) ──
    const hourBuckets = Array.from({ length: 24 }, (_, h) => ({
      hour: h,
      label: `${String(h).padStart(2, '0')}:00`,
      users: 0,
      sessions: 0,
      views: 0
    }));

    const recentActivityWindows = [];
    for (const row of (hourlyRes?.rows || [])) {
      const dh = row.dimensionValues[0]?.value || '';
      if (dh.length !== 10) continue;
      const y = dh.slice(0, 4);
      const m = dh.slice(4, 6);
      const d = dh.slice(6, 8);
      const h = parseInt(dh.slice(8, 10), 10);
      const u = parseInt(row.metricValues[0]?.value || '0', 10);
      const s = parseInt(row.metricValues[1]?.value || '0', 10);
      const pv = parseInt(row.metricValues[2]?.value || '0', 10);

      if (h >= 0 && h <= 23) {
        hourBuckets[h].users += u;
        hourBuckets[h].sessions += s;
        hourBuckets[h].views += pv;
      }

      if (u > 0 || s > 0 || pv > 0) {
        recentActivityWindows.push({
          dateHour: dh,
          date: `${y}-${m}-${d}`,
          hourWindowIST: `${String(h).padStart(2, '0')}:00–${String(h).padStart(2, '0')}:59 IST`,
          users: u,
          sessions: s,
          views: pv
        });
      }
    }

    recentActivityWindows.sort((a, b) => b.dateHour.localeCompare(a.dateHour));
    const peakHour = [...hourBuckets].sort((a, b) => b.sessions - a.sessions || b.views - a.views)[0] || null;
    const latestRecordedActivity = recentActivityWindows[0] || null;

    // ── 8. Channels, Sources & UTM Campaigns ────────────────────────────────
    const channels = (channelsRes.rows || []).map(row => {
      const sessions = parseInt(row.metricValues[0]?.value || '0', 10);
      const users = parseInt(row.metricValues[1]?.value || '0', 10);
      const chNewUsers = parseInt(row.metricValues[2]?.value || '0', 10);
      const pageviews = parseInt(row.metricValues[3]?.value || '0', 10);
      const engagementRate = parseFloat(row.metricValues[4]?.value || '0');
      const conversions = parseInt(row.metricValues[5]?.value || '0', 10);
      return {
        channel: row.dimensionValues[0]?.value || '(Other)',
        sessions,
        users,
        newUsers: chNewUsers,
        pageviews,
        engagementRate,
        conversions,
        conversionRate: sessions > 0 ? conversions / sessions : 0
      };
    });

    const sourceCategoryMap = new Map();
    const sources = (sourcesRes.rows || []).map(row => {
      const sourceMedium = row.dimensionValues[0]?.value || '(not set)';
      const sessions = parseInt(row.metricValues[0]?.value || '0', 10);
      const users = parseInt(row.metricValues[1]?.value || '0', 10);
      const srcNewUsers = parseInt(row.metricValues[2]?.value || '0', 10);
      const pageviews = parseInt(row.metricValues[3]?.value || '0', 10);
      const engagementRate = parseFloat(row.metricValues[4]?.value || '0');
      const conversions = parseInt(row.metricValues[5]?.value || '0', 10);
      const category = classifyTrafficSource(sourceMedium);

      if (!sourceCategoryMap.has(category)) {
        sourceCategoryMap.set(category, {
          category,
          sessions: 0,
          users: 0,
          newUsers: 0,
          pageviews: 0,
          engagedWeightedSum: 0,
          conversions: 0
        });
      }
      const agg = sourceCategoryMap.get(category);
      agg.sessions += sessions;
      agg.users += users;
      agg.newUsers += srcNewUsers;
      agg.pageviews += pageviews;
      agg.engagedWeightedSum += engagementRate * sessions;
      agg.conversions += conversions;

      return {
        sourceMedium,
        category,
        sessions,
        users,
        newUsers: srcNewUsers,
        pageviews,
        engagementRate,
        conversions,
        conversionRate: sessions > 0 ? conversions / sessions : 0
      };
    });

    const sourceCategories = Array.from(sourceCategoryMap.values())
      .map(c => ({
        category: c.category,
        sessions: c.sessions,
        users: c.users,
        newUsers: c.newUsers,
        pageviews: c.pageviews,
        engagementRate: c.sessions > 0 ? c.engagedWeightedSum / c.sessions : 0,
        conversions: c.conversions,
        conversionRate: c.sessions > 0 ? c.conversions / c.sessions : 0
      }))
      .sort((a, b) => b.sessions - a.sessions);

    const campaigns = (campaignsRes?.rows || [])
      .map(row => {
        const name = row.dimensionValues[0]?.value || '(not set)';
        const sessions = parseInt(row.metricValues[0]?.value || '0', 10);
        const users = parseInt(row.metricValues[1]?.value || '0', 10);
        const pageviews = parseInt(row.metricValues[2]?.value || '0', 10);
        const engagementRate = parseFloat(row.metricValues[3]?.value || '0');
        const conversions = parseInt(row.metricValues[4]?.value || '0', 10);
        return {
          campaign: name,
          sessions,
          users,
          pageviews,
          engagementRate,
          conversions,
          conversionRate: sessions > 0 ? conversions / sessions : 0
        };
      })
      .filter(c => c.campaign && !['(not set)', '(direct)', '(organic)', '(referral)'].includes(c.campaign.toLowerCase()));

    // ── 9. Normalized Pages (Preserving Raw Historical Variants) ─────────────
    const normalizedPageMap = new Map();
    for (const row of (pagesRes.rows || [])) {
      const rawPath = row.dimensionValues[0]?.value || '/';
      const title = row.dimensionValues[1]?.value || 'Untitled';
      const views = parseInt(row.metricValues[0]?.value || '0', 10);
      const users = parseInt(row.metricValues[1]?.value || '0', 10);
      const duration = parseFloat(row.metricValues[2]?.value || '0');
      const canonicalPath = normalizePagePath(rawPath);

      if (!normalizedPageMap.has(canonicalPath)) {
        normalizedPageMap.set(canonicalPath, {
          path: canonicalPath,
          title,
          topVariantViews: views,
          views: 0,
          users: 0,
          duration: 0,
          variants: []
        });
      }

      const entry = normalizedPageMap.get(canonicalPath);
      entry.views += views;
      entry.users = Math.max(entry.users, users); // Avoid over-counting same user across slash/title variants
      entry.duration += duration;
      if (views >= entry.topVariantViews && title && title !== '(not set)') {
        entry.title = title;
        entry.topVariantViews = views;
      }
      entry.variants.push({ rawPath, title, views, users });
    }

    const pages = Array.from(normalizedPageMap.values())
      .map(p => ({
        path: p.path,
        title: p.title,
        views: p.views,
        users: p.users,
        duration: p.duration,
        avgEngagementSeconds: p.users > 0 ? Math.round(p.duration / p.users) : 0,
        variantCount: p.variants.length,
        variants: p.variants
      }))
      .sort((a, b) => b.views - a.views)
      .slice(0, 35);

    // ── 10. Landing Pages ───────────────────────────────────────────────────
    const landingPages = (landingPagesRes?.rows || []).map(row => {
      const rawLanding = row.dimensionValues[0]?.value || '/';
      const sessions = parseInt(row.metricValues[0]?.value || '0', 10);
      const users = parseInt(row.metricValues[1]?.value || '0', 10);
      const lpNewUsers = parseInt(row.metricValues[2]?.value || '0', 10);
      const pageviews = parseInt(row.metricValues[3]?.value || '0', 10);
      const engagementRate = parseFloat(row.metricValues[4]?.value || '0');
      const avgSessionDuration = Math.round(parseFloat(row.metricValues[5]?.value || '0'));
      return {
        rawPath: rawLanding,
        path: normalizePagePath(rawLanding),
        sessions,
        users,
        newUsers: lpNewUsers,
        pageviews,
        engagementRate,
        avgSessionDuration
      };
    });

    // ── 11. Devices, Browsers, OS & Geo ─────────────────────────────────────
    const devices = (devicesRes.rows || []).map(row => ({
      device: row.dimensionValues[0]?.value || 'unknown',
      users: parseInt(row.metricValues[0]?.value || '0', 10),
      sessions: parseInt(row.metricValues[1]?.value || '0', 10),
      pageviews: parseInt(row.metricValues[2]?.value || '0', 10),
      engagementRate: parseFloat(row.metricValues[3]?.value || '0')
    }));

    const browsers = (browsersRes?.rows || []).map(row => ({
      browser: row.dimensionValues[0]?.value || '(not set)',
      users: parseInt(row.metricValues[0]?.value || '0', 10),
      sessions: parseInt(row.metricValues[1]?.value || '0', 10),
      engagementRate: parseFloat(row.metricValues[2]?.value || '0')
    }));

    const operatingSystems = (osRes?.rows || []).map(row => ({
      os: row.dimensionValues[0]?.value || '(not set)',
      users: parseInt(row.metricValues[0]?.value || '0', 10),
      sessions: parseInt(row.metricValues[1]?.value || '0', 10),
      engagementRate: parseFloat(row.metricValues[2]?.value || '0')
    }));

    const geo = (geoRes?.rows || []).map(row => ({
      country: row.dimensionValues[0]?.value || 'Unknown',
      city: row.dimensionValues[1]?.value || 'Unknown',
      users: parseInt(row.metricValues[0]?.value || '0', 10),
      sessions: parseInt(row.metricValues[1]?.value || '0', 10),
      engagementRate: parseFloat(row.metricValues[2]?.value || '0')
    }));

    // ── 12. Conversion & Action Events (Preserved + Expanded Limit) ─────────
    const rawEvents = (eventsRes?.rows || []).map(row => ({
      name: row.dimensionValues[0]?.value,
      count: parseInt(row.metricValues[0]?.value || '0', 10),
      users: parseInt(row.metricValues[1]?.value || '0', 10)
    }));

    const findEventData = (exactName, ...fallbackAliases) => {
      const exactLower = exactName.toLowerCase();
      let exactCount = 0;
      let hasExact = false;

      for (const ev of rawEvents) {
        const lower = (ev.name || '').toLowerCase();
        if (lower === exactLower) {
          exactCount += ev.count;
          hasExact = true;
        }
      }

      if (hasExact) {
        return { count: exactCount, configured: true, exactMatch: true, eventName: exactName };
      }

      let fallbackCount = 0;
      let hasFallback = false;
      for (const ev of rawEvents) {
        const lower = (ev.name || '').toLowerCase();
        if (fallbackAliases.some(alias => lower === alias.toLowerCase() || lower.includes(alias.toLowerCase()))) {
          fallbackCount += ev.count;
          hasFallback = true;
        }
      }
      return { count: fallbackCount, configured: hasFallback, exactMatch: false, eventName: exactName };
    };

    const conversions = {
      whatsapp: findEventData('whatsapp_click', 'wa_click', 'whatsapp'),
      email: findEventData('email_click', 'mailto_click', 'email_inquiry'),
      phone: findEventData('phone_click', 'tel_click', 'call_click'),
      formSubmissions: findEventData('form_submit_success', 'form_submit', 'contact_submit', 'generate_lead'),
      allEvents: rawEvents
    };

    return res.status(200).json({
      success: true,
      propertyId,
      timezone: IST_TIMEZONE,
      generatedAt,
      period: {
        period: dateRange.period,
        startDate: dateRange.startDate,
        endDate: dateRange.endDate,
        label: dateRange.label,
        daysCount: dateRange.daysCount
      },
      isEmpty: !hasData,
      overview: {
        activeUsers,
        totalUsers,
        newUsers: resolvedNewUsers,
        returningUsers,
        sessions: totalSessions,
        sessionsPerUser: Number(sessionsPerUser.toFixed(2)),
        pageviews: totalViews,
        engagementRate: engRate,
        engagedSessions,
        averageEngagementTime: avgEngTime,
        averageSessionDuration: Math.round(avgSessionDuration),
        hasData
      },
      newVsReturning,
      trends,
      hourly: {
        distribution: hourBuckets,
        peakHour: peakHour && peakHour.sessions > 0 ? peakHour : null,
        busiestDays,
        peakWeekday: peakWeekday && peakWeekday.sessions > 0 ? peakWeekday : null,
        busiestDate: busiestDate && busiestDate.sessions > 0 ? busiestDate : null,
        recentActivityWindows: recentActivityWindows.slice(0, 24),
        latestRecordedActivity,
        note: 'GA4 provides aggregate hourly buckets and last recorded activity windows; exact individual visitor exit timestamps are not exposed by GA4.'
      },
      channels,
      sources,
      sourceCategories,
      campaigns,
      pages,
      landingPages,
      devices,
      browsers,
      operatingSystems,
      geo,
      conversions,
      warnings: warnings.length > 0 ? warnings : undefined,
      quota: overviewRes.propertyQuota || undefined
    });
  } catch (err) {
    console.error('[analytics] Query execution error:', err.message);
    const status = err.isQuota ? 429 : (err.status || 502);
    return res.status(status).json({
      error: err.isQuota
        ? 'GA4 Data API quota temporarily exceeded. Please wait before retrying.'
        : 'Google Analytics Data API request failed.',
      code: err.isQuota ? 'QUOTA_EXCEEDED' : 'GA4_API_ERROR',
      retryAfter: err.retryAfter || null,
      message: err.message,
      details: err.details || null
    });
  }
};
