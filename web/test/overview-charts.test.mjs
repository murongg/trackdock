import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCompositionTrendData,
  buildHourlyActivityDateRange,
  buildHourlyActivitySeries,
  buildWeekdayActivitySeries,
} from '../src/lib/overview-charts.ts';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

test('buildHourlyActivityDateRange caps long spans to 30 days so backend keeps hourly buckets', () => {
  const end = Date.UTC(2026, 11, 25, 12, 0, 0);
  const shortRange = { start_ms: end - 7 * DAY_MS, end_ms: end, timezone: 'Asia/Shanghai' };
  assert.deepEqual(buildHourlyActivityDateRange(shortRange), shortRange);

  const longRange = { start_ms: end - 90 * DAY_MS, end_ms: end, timezone: 'Asia/Shanghai' };
  const clamped = buildHourlyActivityDateRange(longRange);
  assert.equal(clamped.timezone, 'Asia/Shanghai');
  assert.equal(clamped.end_ms, end);
  assert.equal(clamped.end_ms - clamped.start_ms, 30 * DAY_MS);
});

test('buildHourlyActivitySeries buckets points into 00..23 in the project timezone and finds peak hour', () => {
  // 2026-12-25T06:00:00Z is 14:00 in Asia/Shanghai (+08:00).
  const shanghai14 = Date.UTC(2026, 11, 25, 6, 0, 0);
  const shanghai09 = Date.UTC(2026, 11, 25, 1, 0, 0);
  const prevDayShanghai14 = shanghai14 - DAY_MS;

  const res = buildHourlyActivitySeries(
    [
      { bucket_ms: shanghai09, value: 12 },
      { bucket_ms: shanghai14, value: 25 },
      { bucket_ms: prevDayShanghai14, value: 15 },
    ],
    'Asia/Shanghai',
  );

  assert.equal(res.categories.length, 24);
  assert.equal(res.categories[0], '00');
  assert.equal(res.categories[23], '23');
  assert.equal(res.values[9], 12);
  assert.equal(res.values[14], 40);
  assert.equal(res.peakHour, '14:00');
  assert.equal(res.peakValue, 40);

  const empty = buildHourlyActivitySeries([], 'UTC');
  assert.equal(empty.peakHour, null);
  assert.equal(empty.peakValue, 0);
});

test('buildWeekdayActivitySeries averages daily activity across Mon-Sun without mid-week count bias', () => {
  // 2026-12-21 is Monday; include 2 Mondays (10, 20 -> avg 15) and 1 Friday (18 -> avg 18).
  const mon1 = Date.UTC(2026, 11, 14, 0, 0, 0);
  const mon2 = Date.UTC(2026, 11, 21, 0, 0, 0);
  const fri1 = Date.UTC(2026, 11, 18, 0, 0, 0);

  const res = buildWeekdayActivitySeries(
    [
      { bucket_ms: mon1, value: 10 },
      { bucket_ms: mon2, value: 20 },
      { bucket_ms: fri1, value: 18 },
    ],
    'UTC',
    'en',
  );

  assert.equal(res.categories.length, 7);
  assert.equal(res.values[0], 15); // Monday average, not sum 30
  assert.equal(res.values[4], 18); // Friday average
  assert.equal(res.values[6], 0);  // Sunday
  assert.equal(res.peakDay, res.categories[4]);
  assert.equal(res.peakValue, 18);
});

test('buildCompositionTrendData guarantees unique period labels and rolls tail series into Other', () => {
  // 25-hour window where 08:00 appears twice; labels must stay unique so CompositionChart keeps both.
  const t0 = Date.UTC(2026, 11, 24, 8, 0, 0);
  const t1 = t0 + 24 * HOUR_MS;
  const palette = ['#3b82f6', '#10b981', '#8b5cf6'];

  const res = buildCompositionTrendData(
    [
      { id: 's1', breakdown_value: 'direct', points: [{ bucket_ms: t0, value: 40 }, { bucket_ms: t1, value: 50 }] },
      { id: 's2', breakdown_value: 'organic_search', points: [{ bucket_ms: t0, value: 30 }, { bucket_ms: t1, value: 20 }] },
      { id: 's3', breakdown_value: 'ai_search', points: [{ bucket_ms: t0, value: 15 }, { bucket_ms: t1, value: 15 }] },
      { id: 's4', breakdown_value: 'social', points: [{ bucket_ms: t0, value: 5 }, { bucket_ms: t1, value: 3 }] },
      { id: 's5', breakdown_value: 'referral', points: [{ bucket_ms: t0, value: 2 }, { bucket_ms: t1, value: 2 }] },
    ],
    'hour',
    25 * HOUR_MS,
    'UTC',
    palette,
    'Other',
    3,
  );

  assert.equal(res.periods.length, 2);
  assert.equal(new Set(res.periods).size, 2);
  // Top 3 + Other = 4 series
  assert.equal(res.series.length, 4);
  assert.equal(res.series[0].id, 'direct');
  assert.deepEqual(res.series[0].values, [40, 50]);
  assert.equal(res.series[3].id, '__other__');
  assert.equal(res.series[3].name, 'Other');
  assert.deepEqual(res.series[3].values, [7, 5]);
});
