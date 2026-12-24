/**
 * /api/realtime
 *
 * Serverless GA4 Realtime Data API v1beta Proxy.
 * Authenticates via the encrypted ga_session cookie.
 *
 * Clearly distinguished from historical reporting:
 *  - Uses GA4 :runRealtimeReport (rolling 30-minute window, plus 5-minute window).
 *  - Does NOT expose anonymous individual identities or source/medium attribution
 *    (unsupported by GA4 Realtime Data API v1beta).
 *  - Formats timestamps in Asia/Kolkata (IST).
 */

'use strict';

const {
  IST_TIMEZONE,
  formatIST,
  authenticateAnalyticsRequest,
  runGA4RealtimeReport,
  safeGA4Call
} = require('./_ga4');

module.exports = async function handler(req, res) {
  const auth = await authenticateAnalyticsRequest(req, res, ['GET']);
  if (!auth) return;

  const { propertyId, accessToken } = auth;
  const warnings = [];
  const now = new Date();
  const istNow = formatIST(now);

  try {
    // 1. Primary realtime summaries — two independent single-range calls to guarantee
    //    exact 30-min and 5-min window attribution (no overlapping minuteRanges ambiguity).
    const [summary30Res, summary5Res] = await Promise.all([
      runGA4RealtimeReport(propertyId, accessToken, {
        metrics: [
          { name: 'activeUsers' },
          { name: 'screenPageViews' },
          { name: 'eventCount' }
        ],
        minuteRanges: [
          { name: 'last_30_min', startMinutesAgo: 29, endMinutesAgo: 0 }
        ],
        returnPropertyQuota: true
      }),
      safeGA4Call(
        runGA4RealtimeReport(propertyId, accessToken, {
          metrics: [
            { name: 'activeUsers' },
            { name: 'screenPageViews' },
            { name: 'eventCount' }
          ],
          minuteRanges: [
            { name: 'last_5_min', startMinutesAgo: 4, endMinutesAgo: 0 }
          ]
        }),
        'realtime_summary_5m',
        warnings
      )
    ]);

    // 2. Secondary realtime breakdowns (compatible GA4 Realtime dimension/metric pairs)
    // Note: In GA4 Realtime Data API v1beta, `eventName` cannot be queried with `activeUsers`;
    // query `eventName` with `eventCount` and `keyEvents` in separate compatible calls.
    const [
      pagesRes,
      devicesRes,
      geoRes,
      eventsRes,
      keyEventsRes,
      timelineRes
    ] = await Promise.all([
      safeGA4Call(
        runGA4RealtimeReport(propertyId, accessToken, {
          dimensions: [{ name: 'unifiedScreenName' }],
          metrics: [
            { name: 'activeUsers' },
            { name: 'screenPageViews' }
          ],
          orderBys: [{ metric: { metricName: 'activeUsers' }, desc: true }],
          limit: 15
        }),
        'realtime_pages',
        warnings
      ),
      safeGA4Call(
        runGA4RealtimeReport(propertyId, accessToken, {
          dimensions: [{ name: 'deviceCategory' }],
          metrics: [
            { name: 'activeUsers' },
            { name: 'screenPageViews' }
          ],
          orderBys: [{ metric: { metricName: 'activeUsers' }, desc: true }]
        }),
        'realtime_devices',
        warnings
      ),
      safeGA4Call(
        runGA4RealtimeReport(propertyId, accessToken, {
          dimensions: [{ name: 'country' }, { name: 'city' }],
          metrics: [{ name: 'activeUsers' }],
          orderBys: [{ metric: { metricName: 'activeUsers' }, desc: true }],
          limit: 15
        }),
        'realtime_geo',
        warnings
      ),
      safeGA4Call(
        runGA4RealtimeReport(propertyId, accessToken, {
          dimensions: [{ name: 'eventName' }],
          metrics: [{ name: 'eventCount' }],
          orderBys: [{ metric: { metricName: 'eventCount' }, desc: true }],
          limit: 20
        }),
        'realtime_events',
        warnings
      ),
      safeGA4Call(
        runGA4RealtimeReport(propertyId, accessToken, {
          dimensions: [{ name: 'eventName' }],
          metrics: [{ name: 'keyEvents' }],
          orderBys: [{ metric: { metricName: 'keyEvents' }, desc: true }],
          limit: 20
        }),
        'realtime_key_events',
        warnings
      ),
      safeGA4Call(
        runGA4RealtimeReport(propertyId, accessToken, {
          dimensions: [{ name: 'minutesAgo' }],
          metrics: [
            { name: 'activeUsers' },
            { name: 'screenPageViews' },
            { name: 'eventCount' }
          ],
          orderBys: [{ dimension: { orderType: 'NUMERIC', dimensionName: 'minutesAgo' }, desc: true }]
        }),
        'realtime_timeline',
        warnings
      )
    ]);

    // Helper: read metric values by header name (never assume fixed index order)
    function extractWindowMetrics(reportRes) {
      const totals = { activeUsers: 0, screenPageViews: 0, eventCount: 0 };
      if (!reportRes || !Array.isArray(reportRes.rows) || reportRes.rows.length === 0) {
        return totals;
      }
      const headers = (reportRes.metricHeaders || []).map(h => h.name);
      const idxUsers = headers.length ? headers.indexOf('activeUsers') : 0;
      const idxViews = headers.length ? headers.indexOf('screenPageViews') : 1;
      const idxEvents = headers.length ? headers.indexOf('eventCount') : 2;

      for (const row of reportRes.rows) {
        const mv = row.metricValues || [];
        if (idxUsers >= 0) totals.activeUsers += parseInt(mv[idxUsers]?.value || '0', 10);
        if (idxViews >= 0) totals.screenPageViews += parseInt(mv[idxViews]?.value || '0', 10);
        if (idxEvents >= 0) totals.eventCount += parseInt(mv[idxEvents]?.value || '0', 10);
      }
      return totals;
    }

    const win30 = extractWindowMetrics(summary30Res);
    const win5 = extractWindowMetrics(summary5Res);

    const activeUsers30m = win30.activeUsers;
    const pageviews30m = win30.screenPageViews;
    const events30m = win30.eventCount;
    const activeUsers5m = win5.activeUsers;
    const pageviews5m = win5.screenPageViews;
    const events5m = win5.eventCount;

    const activityWithoutActiveUsers =
      activeUsers30m === 0 && (pageviews30m > 0 || events30m > 0);
    if (activityWithoutActiveUsers) {
      console.log(
        `[realtime] Notice: GA4 returned activeUsers=0 while pageviews=${pageviews30m}, events=${events30m} (30m).`
      );
    }

    const activePages = (pagesRes?.rows || []).map(row => ({
      screenName: row.dimensionValues[0]?.value || '(not set)',
      activeUsers: parseInt(row.metricValues[0]?.value || '0', 10),
      pageviews: parseInt(row.metricValues[1]?.value || '0', 10)
    }));

    const devices = (devicesRes?.rows || []).map(row => ({
      device: row.dimensionValues[0]?.value || 'unknown',
      activeUsers: parseInt(row.metricValues[0]?.value || '0', 10),
      pageviews: parseInt(row.metricValues[1]?.value || '0', 10)
    }));

    const geo = (geoRes?.rows || []).map(row => ({
      country: row.dimensionValues[0]?.value || 'Unknown',
      city: row.dimensionValues[1]?.value || 'Unknown',
      activeUsers: parseInt(row.metricValues[0]?.value || '0', 10)
    }));

    const keyEventCounts = new Map();
    for (const row of (keyEventsRes?.rows || [])) {
      const evName = row.dimensionValues[0]?.value;
      if (evName) {
        keyEventCounts.set(evName, parseInt(row.metricValues[0]?.value || '0', 10));
      }
    }

    const events = (eventsRes?.rows || []).map(row => {
      const name = row.dimensionValues[0]?.value || '(unknown)';
      const count = parseInt(row.metricValues[0]?.value || '0', 10);
      return {
        name,
        count,
        keyEvents: keyEventCounts.get(name) || 0
      };
    });

    // Build full 30-minute timeline in IST (minutesAgo 29 down to 0)
    const minuteMap = new Map();
    for (const row of (timelineRes?.rows || [])) {
      const m = parseInt(row.dimensionValues[0]?.value || '-1', 10);
      if (m >= 0 && m <= 29) {
        minuteMap.set(m, {
          activeUsers: parseInt(row.metricValues[0]?.value || '0', 10),
          pageviews: parseInt(row.metricValues[1]?.value || '0', 10),
          events: parseInt(row.metricValues[2]?.value || '0', 10)
        });
      }
    }

    const timeline = [];
    for (let m = 29; m >= 0; m--) {
      const bucketDate = new Date(now.getTime() - m * 60 * 1000);
      const bucketIST = formatIST(bucketDate);
      const stats = minuteMap.get(m) || { activeUsers: 0, pageviews: 0, events: 0 };
      timeline.push({
        minutesAgo: m,
        timeIST: bucketIST.time.slice(0, 5),
        activeUsers: stats.activeUsers,
        pageviews: stats.pageviews,
        events: stats.events
      });
    }

    // Current active users (last 1-2 minutes if available, plus 5m/30m)
    const currentMinuteUsers = (minuteMap.get(0)?.activeUsers || 0);

    return res.status(200).json({
      success: true,
      realtimeOnly: true,
      propertyId,
      timezone: IST_TIMEZONE,
      updatedAt: istNow,
      summary: {
        currentActiveUsers: activeUsers5m > 0 ? activeUsers5m : currentMinuteUsers,
        activeUsersLast5Min: activeUsers5m,
        activeUsersLast30Min: activeUsers30m,
        pageviewsLast5Min: pageviews5m,
        pageviewsLast30Min: pageviews30m,
        eventsLast5Min: events5m,
        eventsLast30Min: events30m
      },
      activePages,
      devices,
      geo,
      events,
      timeline,
      limitations: {
        trafficSourcesSupported: false,
        activityWithoutActiveUsers,
        note: 'GA4 Realtime Data API v1beta reports active users, screens, devices, approximate locations, and events for the last 30 minutes. Session source/medium attribution is only available in historical core reports. Note: GA4 activeUsers counts distinct engaged users (or users with first_visit/user_engagement), so brief single-page hits can record pageviews or events while activeUsers remains 0.'
      },
      warnings: warnings.length > 0 ? warnings : undefined,
      quota: summary30Res.propertyQuota || undefined
    });
  } catch (err) {
    console.error('[realtime] Query execution error:', err.message);
    const status = err.isQuota ? 429 : (err.status || 502);
    return res.status(status).json({
      error: err.isQuota
        ? 'GA4 Realtime API quota temporarily exceeded. Please wait before refreshing.'
        : 'Google Analytics Realtime API request failed.',
      code: err.isQuota ? 'QUOTA_EXCEEDED' : 'GA4_REALTIME_ERROR',
      retryAfter: err.retryAfter || null,
      message: err.message
    });
  }
};
