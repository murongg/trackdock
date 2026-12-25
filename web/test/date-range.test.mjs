import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_DATE_RANGE_SPAN_MS,
  buildDateRange,
  buildHeatCalendarDateRange,
  buildHeatCalendarMatrix,
  canStepTimeRangeForward,
  formatBucketLabel,
  getAllowedBuckets,
  getAutoRefreshIntervalMs,
  getDefaultBucket,
  isLiveRollingRange,
  makeCustomRangeKey,
  makeRollingRangeKey,
  parseTimeRangeKey,
  projectDayStart,
  resolveRetentionRange,
  stepTimeRange,
} from '../src/lib/date-range.ts';
import { heatCalendarBucket } from '../src/components/charts/heat-calendar/utils.ts';

// Fixed synthetic reference timestamp: 2026-12-21T12:34:20.000Z (Monday)
const REF_NOW = Date.UTC(2026, 11, 21, 12, 34, 20);

test('parseTimeRangeKey parses presets, rolling ranges, custom ranges, and rejects invalid strings', () => {
  assert.deepEqual(parseTimeRangeKey('7d'), { kind: 'preset', preset: '7d' });
  assert.deepEqual(parseTimeRangeKey('mtd'), { kind: 'preset', preset: 'mtd' });
  assert.deepEqual(parseTimeRangeKey('last:45d'), {
    kind: 'rolling',
    amount: 45,
    unit: 'd',
  });
  assert.deepEqual(parseTimeRangeKey('last:15m'), {
    kind: 'rolling',
    amount: 15,
    unit: 'm',
  });
  assert.deepEqual(parseTimeRangeKey('custom:1700000000000:1700086400000'), {
    kind: 'custom',
    startMs: 1700000000000,
    endMs: 1700086400000,
  });
  // Fallback safely for malformed input
  assert.deepEqual(parseTimeRangeKey('invalid'), { kind: 'preset', preset: '7d' });
  assert.deepEqual(parseTimeRangeKey('custom:200:100'), { kind: 'preset', preset: '7d' });
});

test('makeRollingRangeKey clamps rolling durations to valid backend bounds (<= 365 days)', () => {
  assert.equal(makeRollingRangeKey(0, 'd'), 'last:1d');
  assert.equal(makeRollingRangeKey(45, 'd'), 'last:45d');
  assert.equal(makeRollingRangeKey(999, 'd'), 'last:365d');
  assert.equal(makeRollingRangeKey(9000, 'h'), 'last:8760h');
  assert.equal(makeRollingRangeKey(45, 'm'), 'last:45m');
  assert.equal(makeRollingRangeKey(2000, 'm'), 'last:1440m');
});

test('buildDateRange produces accurate spans and respects the 366-day backend ceiling', () => {
  const r30m = buildDateRange('30m', REF_NOW);
  assert.equal(r30m.end_ms - r30m.start_ms, 30 * 60_000);

  const r1h = buildDateRange('1h', REF_NOW);
  assert.equal(r1h.end_ms - r1h.start_ms, 60 * 60_000);

  const r24h = buildDateRange('24h', REF_NOW);
  assert.equal(r24h.end_ms - r24h.start_ms, 24 * 3_600_000);

  const r14d = buildDateRange('14d', REF_NOW);
  assert.equal(r14d.end_ms - r14d.start_ms, 14 * 86_400_000);

  const r90d = buildDateRange('90d', REF_NOW);
  assert.equal(r90d.end_ms - r90d.start_ms, 90 * 86_400_000);
  // 90d aligns end_ms to exact UTC hours for ClickHouse MV cache hits
  assert.equal(r90d.end_ms % 3_600_000, 0);

  const r12m = buildDateRange('12m', REF_NOW);
  assert.ok(r12m.end_ms - r12m.start_ms <= MAX_DATE_RANGE_SPAN_MS);
  assert.equal(r12m.end_ms - r12m.start_ms, 365 * 86_400_000);

  const rCustomRolling = buildDateRange('last:6h', REF_NOW);
  assert.equal(rCustomRolling.end_ms - rCustomRolling.start_ms, 6 * 3_600_000);

  // Over-long custom range is clamped to <= 366 days instead of failing backend validation
  const startTooOld = REF_NOW - 500 * 86_400_000;
  const clamped = buildDateRange(makeCustomRangeKey(startTooOld, REF_NOW), REF_NOW);
  assert.ok(clamped.end_ms - clamped.start_ms <= MAX_DATE_RANGE_SPAN_MS);
  assert.ok(clamped.end_ms > clamped.start_ms);
});

test('buildDateRange handles calendar presets (today, yesterday, wtd, mtd, last_month, ytd, last_year)', () => {
  const today = buildDateRange('today', REF_NOW);
  assert.ok(today.start_ms < today.end_ms);
  assert.ok(today.end_ms - today.start_ms <= 24 * 3_600_000 + 60_000);

  const yesterday = buildDateRange('yesterday', REF_NOW);
  assert.equal(yesterday.end_ms, today.start_ms);
  assert.ok(yesterday.end_ms - yesterday.start_ms >= 23 * 3_600_000);
  assert.ok(yesterday.end_ms - yesterday.start_ms <= 25 * 3_600_000);

  const mtd = buildDateRange('mtd', REF_NOW);
  assert.ok(mtd.start_ms <= today.start_ms);
  assert.ok(mtd.end_ms >= REF_NOW);

  const lastMonth = buildDateRange('last_month', REF_NOW);
  assert.equal(lastMonth.end_ms, mtd.start_ms);
  assert.ok(lastMonth.end_ms - lastMonth.start_ms >= 28 * 86_400_000);

  const ytd = buildDateRange('ytd', REF_NOW);
  assert.ok(ytd.start_ms <= mtd.start_ms);
  assert.ok(ytd.end_ms - ytd.start_ms <= MAX_DATE_RANGE_SPAN_MS);

  const lastYear = buildDateRange('last_year', REF_NOW);
  assert.equal(lastYear.end_ms, ytd.start_ms);
  assert.ok(lastYear.end_ms - lastYear.start_ms <= MAX_DATE_RANGE_SPAN_MS);
  assert.ok(lastYear.end_ms - lastYear.start_ms >= 364 * 86_400_000);
});

test('stepTimeRange shifts backward and forward cleanly without crossing into the future', () => {
  // Cannot step forward from a live rolling preset
  assert.equal(canStepTimeRangeForward('7d', REF_NOW), false);
  assert.equal(canStepTimeRangeForward('yesterday', REF_NOW), true);

  const prev7d = stepTimeRange('7d', -1, REF_NOW);
  const parsedPrev = parseTimeRangeKey(prev7d);
  assert.equal(parsedPrev.kind, 'custom');
  if (parsedPrev.kind === 'custom') {
    const cur = buildDateRange('7d', REF_NOW);
    assert.equal(parsedPrev.endMs, cur.start_ms);
    assert.equal(parsedPrev.endMs - parsedPrev.startMs, cur.end_ms - cur.start_ms);
  }
  assert.equal(canStepTimeRangeForward(prev7d, REF_NOW), true);

  // Stepping forward from yesterday lands on today
  const nextFromYesterday = stepTimeRange('yesterday', 1, REF_NOW);
  assert.equal(nextFromYesterday, 'today');

  // Stepping backward from today lands on yesterday
  assert.equal(stepTimeRange('today', -1, REF_NOW), 'yesterday');

  // Stepping forward from last_month lands on mtd
  assert.equal(stepTimeRange('last_month', 1, REF_NOW), 'mtd');
  assert.equal(stepTimeRange('mtd', -1, REF_NOW), 'last_month');

  // Stepping forward from last_year lands on ytd
  assert.equal(stepTimeRange('last_year', 1, REF_NOW), 'ytd');
  assert.equal(stepTimeRange('ytd', -1, REF_NOW), 'last_year');
});

test('getAllowedBuckets and getDefaultBucket mirror backend effective_bucket rules', () => {
  assert.equal(getDefaultBucket('30m', REF_NOW), 'minute');
  assert.deepEqual(getAllowedBuckets('30m', REF_NOW), ['minute', 'hour']);

  assert.equal(getDefaultBucket('1h', REF_NOW), 'minute');
  assert.equal(getDefaultBucket('24h', REF_NOW), 'hour');
  assert.deepEqual(getAllowedBuckets('24h', REF_NOW), ['minute', 'hour', 'day']);

  assert.equal(getDefaultBucket('7d', REF_NOW), 'day');
  assert.deepEqual(getAllowedBuckets('7d', REF_NOW), ['hour', 'day', 'week']);

  assert.equal(getDefaultBucket('90d', REF_NOW), 'day');
  assert.deepEqual(getAllowedBuckets('90d', REF_NOW), ['day', 'week', 'month']);

  assert.equal(getDefaultBucket('12m', REF_NOW), 'week');
  assert.deepEqual(getAllowedBuckets('12m', REF_NOW), ['day', 'week', 'month']);
});

test('resolveRetentionRange upgrades sub-48h windows to 7d while keeping longer ranges intact', () => {
  assert.equal(resolveRetentionRange('30m', REF_NOW), '7d');
  assert.equal(resolveRetentionRange('24h', REF_NOW), '7d');
  assert.equal(resolveRetentionRange('today', REF_NOW), '7d');
  assert.equal(resolveRetentionRange('last:12h', REF_NOW), '7d');
  assert.equal(resolveRetentionRange('14d', REF_NOW), '14d');
  assert.equal(resolveRetentionRange('mtd', REF_NOW), 'mtd');
});

test('isLiveRollingRange and formatBucketLabel handle all bucket granularities', () => {
  assert.equal(isLiveRollingRange('30m'), true);
  assert.equal(isLiveRollingRange('7d'), true);
  assert.equal(isLiveRollingRange('today'), true);
  assert.equal(isLiveRollingRange('last:45d'), true);
  assert.equal(isLiveRollingRange('yesterday'), false);
  assert.equal(isLiveRollingRange('last_month'), false);
  assert.equal(isLiveRollingRange('custom:1700000000000:1700086400000'), false);

  const sampleMs = Date.UTC(2026, 11, 21, 9, 5, 0);
  assert.match(formatBucketLabel(sampleMs, 'minute', 30 * 60_000), /^\d{2}:\d{2}$/);
  assert.match(formatBucketLabel(sampleMs, 'hour', 24 * 3_600_000), /^\d{2}:00$/);
  assert.equal(formatBucketLabel(sampleMs, 'day', 7 * 86_400_000), '12/21');
  assert.equal(formatBucketLabel(sampleMs, 'week', 90 * 86_400_000), '12/21');
  assert.equal(formatBucketLabel(sampleMs, 'month', 365 * 86_400_000), '2026/12');
});

test('calendar presets and chart labels use the project date across year boundaries', () => {
  const now = Date.parse('2025-12-31T17:00Z');
  const tz = 'Asia/Shanghai';
  const midnight = Date.parse('2025-12-31T16:00Z');
  for (const range of ['today', 'mtd', 'ytd']) {
    assert.equal(buildDateRange(range, now, tz).start_ms, midnight);
  }
  assert.equal(buildDateRange('wtd', now, tz).start_ms, Date.parse('2025-12-28T16:00Z'));
  assert.equal(buildDateRange('last_month', now, tz).end_ms, midnight);
  assert.equal(buildDateRange('last_year', now, tz).end_ms, midnight);
  assert.equal(getDefaultBucket('today', now, tz), 'minute');
  assert.equal(formatBucketLabel(midnight, 'month', 365 * 86400000, tz), '2026/01');
  assert.equal(formatBucketLabel(midnight, 'hour', 48 * 3600000, tz), '1/1 00:00');
});

test('custom dates and previous days stay on project midnights across DST', () => {
  const tz = 'America/New_York';
  for (const [date, hours] of [['2025-03-09', 23], ['2025-11-02', 25]]) {
    const now = Date.parse(date) + 36 * 3600000;
    const prev = buildDateRange('yesterday', now, tz);
    assert.equal(prev.end_ms - prev.start_ms, hours * 3600000);
    assert.equal(projectDayStart(date, tz), prev.start_ms);
    assert.equal(projectDayStart(date, tz, 1), prev.end_ms);
    const before = stepTimeRange('yesterday', -1, now, tz);
    assert.equal(buildDateRange(before, now, tz).start_ms, prev.start_ms - 24 * 3600000);
    const after = stepTimeRange(before, 1, now, tz);
    assert.deepEqual(buildDateRange(after, now, tz), prev);
  }
});

test('getAutoRefreshIntervalMs enables 30s auto-rolling only for short (<= 1h) rolling windows', () => {
  assert.equal(getAutoRefreshIntervalMs('30m'), 30_000);
  assert.equal(getAutoRefreshIntervalMs('1h'), 30_000);
  assert.equal(getAutoRefreshIntervalMs('last:15m'), 30_000);
  assert.equal(getAutoRefreshIntervalMs('last:60m'), 30_000);
  assert.equal(getAutoRefreshIntervalMs('last:1h'), 30_000);

  assert.equal(getAutoRefreshIntervalMs('last:61m'), null);
  assert.equal(getAutoRefreshIntervalMs('last:2h'), null);
  assert.equal(getAutoRefreshIntervalMs('24h'), null);
  assert.equal(getAutoRefreshIntervalMs('today'), null);
  assert.equal(getAutoRefreshIntervalMs('7d'), null);
  assert.equal(getAutoRefreshIntervalMs('yesterday'), null);
  assert.equal(getAutoRefreshIntervalMs('custom:1700000000000:1700001800000'), null);
});

test('buildHeatCalendarMatrix aligns civil dates to Monday-anchored weeks without clipping Mon-Sat', () => {
  // 2026-12-21 is a Monday (weekday index d=0 in the final week column w=1).
  const monday = buildHeatCalendarMatrix(
    new Map([
      ['2026-12-21', 20], // Monday of final week (w=1, d=0)
      ['2026-12-20', 10], // Sunday of previous week (w=0, d=6)
      ['2026-12-14', 5],  // Monday of previous week (w=0, d=0)
      ['2026-12-22', 99], // Future day after endIsoDate must be ignored
    ]),
    '2026-12-21',
    2,
  );
  assert.equal(monday.maxCount, 20);
  assert.equal(monday.values.length, 2);
  assert.equal(Math.round(monday.values[1][0] * monday.maxCount), 20);
  assert.equal(Math.round(monday.values[0][6] * monday.maxCount), 10);
  assert.equal(Math.round(monday.values[0][0] * monday.maxCount), 5);
  // Future Tue-Sun cells in the final week stay 0 (never shift Monday onto Sunday).
  assert.equal(monday.values[1][1], 0);
  assert.equal(monday.values[1][6], 0);

  // 2026-12-27 is a Sunday (d=6 in final week w=1).
  const sunday = buildHeatCalendarMatrix(
    new Map([['2026-12-27', 8], ['2026-12-21', 4]]),
    '2026-12-27',
    2,
  );
  assert.equal(sunday.maxCount, 8);
  assert.equal(Math.round(sunday.values[1][6] * sunday.maxCount), 8);
  assert.equal(Math.round(sunday.values[1][0] * sunday.maxCount), 4);
});

test('buildHeatCalendarDateRange spans the full Monday-anchored calendar window in the project timezone', () => {
  // Friday 2026-12-25 in Asia/Shanghai: 12-week grid starts Monday 2026-10-05 and ends after 2026-12-25.
  const shanghai = buildHeatCalendarDateRange('2026-12-25', 12, 'Asia/Shanghai');
  assert.equal(shanghai.timezone, 'Asia/Shanghai');
  assert.equal(shanghai.start_ms, projectDayStart('2026-10-05', 'Asia/Shanghai'));
  assert.equal(shanghai.end_ms, projectDayStart('2026-12-26', 'Asia/Shanghai'));
  assert.equal(shanghai.end_ms - shanghai.start_ms, 82 * 86_400_000);

  // Monday end date covers 11 full previous weeks + 1 day (78 days).
  const monday = buildHeatCalendarDateRange('2026-12-21', 12, 'UTC');
  assert.equal(monday.start_ms, Date.parse('2026-10-05T00:00:00Z'));
  assert.equal(monday.end_ms, Date.parse('2026-12-22T00:00:00Z'));

  // Sunday end date across US fall-back DST spans 84 civil days (84d + 1h).
  const ny = buildHeatCalendarDateRange('2026-12-27', 12, 'America/New_York');
  assert.equal(ny.start_ms, projectDayStart('2026-10-05', 'America/New_York'));
  assert.equal(ny.end_ms, projectDayStart('2026-12-28', 'America/New_York'));
  assert.equal(ny.end_ms - ny.start_ms, 84 * 86_400_000 + 3_600_000);
});

test('heatCalendarBucket keeps non-zero activity visible instead of collapsing low ratios to empty', () => {
  assert.equal(heatCalendarBucket(0), 0);
  assert.equal(heatCalendarBucket(-0.1), 0);
  assert.equal(heatCalendarBucket(0.01), 1);
  assert.equal(heatCalendarBucket(0.19), 1);
  assert.equal(heatCalendarBucket(0.25), 1);
  assert.equal(heatCalendarBucket(0.26), 2);
  assert.equal(heatCalendarBucket(0.5), 2);
  assert.equal(heatCalendarBucket(0.75), 3);
  assert.equal(heatCalendarBucket(0.76), 4);
  assert.equal(heatCalendarBucket(1), 4);
});
