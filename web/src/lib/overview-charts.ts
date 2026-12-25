import {
  bucketLabels,
  projectDate,
  type DateRangeDto,
  type TimeBucketKey,
} from './date-range.ts';

const DAY_MS = 86_400_000;
const MAX_HOURLY_DISTRIBUTION_SPAN_MS = 30 * DAY_MS;

export interface BucketPointLike {
  bucket_ms: number;
  value: number;
}

export interface BreakdownTrendSeriesLike {
  id: string;
  breakdown_value?: string | null;
  points: readonly BucketPointLike[];
}

export interface ActivityDistributionResult {
  categories: string[];
  values: number[];
  peakLabel: string | null;
  peakValue: number;
}

/**
 * Caps the hourly distribution query span to 30 days ending at `range.end_ms` so the
 * backend `DateRange::effective_bucket(Hour)` never coarsens `hour` buckets to `day`
 * when the user inspects 90d / 6m / 12m windows.
 */
export function buildHourlyActivityDateRange(range: DateRangeDto): DateRangeDto {
  const span = range.end_ms - range.start_ms;
  if (span <= MAX_HOURLY_DISTRIBUTION_SPAN_MS) {
    return range;
  }
  return {
    start_ms: range.end_ms - MAX_HOURLY_DISTRIBUTION_SPAN_MS,
    end_ms: range.end_ms,
    timezone: range.timezone,
  };
}

/**
 * Aggregates hourly trend buckets into 24 hour-of-day slots (`00`..`23`) in `timeZone`.
 */
export function buildHourlyActivitySeries(
  points: readonly BucketPointLike[],
  timeZone = 'UTC',
): {
  categories: string[];
  values: number[];
  peakHour: string | null;
  peakValue: number;
} {
  const totals = Array<number>(24).fill(0);
  const hourFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    hourCycle: 'h23',
  });

  for (const pt of points) {
    const val = Math.max(0, Number.isFinite(pt.value) ? pt.value : 0);
    if (val === 0) continue;
    const rawHour = Number(hourFmt.format(pt.bucket_ms).slice(0, 2));
    const hour = Number.isFinite(rawHour) ? ((rawHour % 24) + 24) % 24 : 0;
    totals[hour] += val;
  }

  const categories = Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0'));
  const values = totals.map((v) => Math.round(v));
  let peakIdx = -1;
  let peakValue = 0;
  for (let i = 0; i < values.length; i++) {
    if (values[i] > peakValue) {
      peakValue = values[i];
      peakIdx = i;
    }
  }

  return {
    categories,
    values,
    peakHour: peakIdx >= 0 ? `${categories[peakIdx]}:00` : null,
    peakValue,
  };
}

/**
 * Averages daily trend points by weekday (Monday..Sunday) in `timeZone` so partial
 * weeks at the end of a multi-week window never bias earlier weekdays upward.
 */
export function buildWeekdayActivitySeries(
  points: readonly BucketPointLike[],
  timeZone = 'UTC',
  locale = 'en',
): {
  categories: string[];
  values: number[];
  peakDay: string | null;
  peakValue: number;
} {
  // Collapse multiple buckets on the same civil date first, then average per weekday.
  const perDate = new Map<string, number>();
  for (const pt of points) {
    const iso = projectDate(pt.bucket_ms, timeZone);
    const val = Math.max(0, Number.isFinite(pt.value) ? pt.value : 0);
    perDate.set(iso, (perDate.get(iso) ?? 0) + val);
  }

  const sums = Array<number>(7).fill(0);
  const counts = Array<number>(7).fill(0);
  for (const [iso, total] of perDate.entries()) {
    const utc = Date.parse(`${iso}T00:00:00Z`);
    if (!Number.isFinite(utc)) continue;
    const weekday = (new Date(utc).getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
    sums[weekday] += total;
    counts[weekday] += 1;
  }

  const weekdayFmt = new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    timeZone: 'UTC',
  });
  // 2026-01-05 is a Monday; stepping +0..+6 yields Mon..Sun in the target locale.
  const baseMondayUtc = Date.UTC(2026, 0, 5);
  const categories = Array.from({ length: 7 }, (_, idx) =>
    weekdayFmt.format(baseMondayUtc + idx * DAY_MS),
  );
  const values = sums.map((sum, idx) =>
    counts[idx] > 0 ? Number((sum / counts[idx]).toFixed(1)) : 0,
  );

  let peakIdx = -1;
  let peakValue = 0;
  for (let i = 0; i < values.length; i++) {
    if (values[i] > peakValue) {
      peakValue = values[i];
      peakIdx = i;
    }
  }

  return {
    categories,
    values,
    peakDay: peakIdx >= 0 ? categories[peakIdx] : null,
    peakValue,
  };
}

/**
 * Compiles breakdown trend series into normalized CompositionChart inputs:
 * - Guarantees unique chronological period labels so `buildComposition` never drops duplicate hours.
 * - Keeps the top `maxSeries` groups by total volume and merges tail groups into `otherLabel`.
 */
export function buildCompositionTrendData(
  seriesList: readonly BreakdownTrendSeriesLike[],
  bucket: TimeBucketKey,
  spanMs: number,
  timeZone: string,
  palette: readonly string[],
  otherLabel: string,
  maxSeries = 5,
  formatName?: (rawKey: string) => string,
): {
  periods: string[];
  series: Array<{ id: string; name: string; color: string; values: number[] }>;
} {
  const tsSet = new Set<number>();
  for (const s of seriesList) {
    for (const pt of s.points) {
      tsSet.add(pt.bucket_ms);
    }
  }
  const timestamps = Array.from(tsSet).sort((a, b) => a - b);
  if (timestamps.length === 0) {
    return { periods: [], series: [] };
  }

  const pointStubs = timestamps.map((bucket_ms) => ({ bucket_ms }));
  let periods = bucketLabels(pointStubs, bucket, timeZone, spanMs);
  if (new Set(periods).size < periods.length) {
    // Disambiguate colliding short labels (e.g. 25h hourly window containing two 08:00 slots).
    const dayFmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      month: 'numeric',
      day: 'numeric',
    });
    const timeFmt = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
    });
    periods = timestamps.map((ms) => `${dayFmt.format(ms)} ${timeFmt.format(ms)}`);
  }

  const normalized = seriesList
    .map((s) => {
      const key = (s.breakdown_value ?? '').trim();
      const map = new Map<number, number>();
      let total = 0;
      for (const pt of s.points) {
        const val = Math.max(0, Number.isFinite(pt.value) ? pt.value : 0);
        map.set(pt.bucket_ms, (map.get(pt.bucket_ms) ?? 0) + val);
        total += val;
      }
      return {
        key: key || '(direct)',
        total,
        values: timestamps.map((ms) => Math.round(map.get(ms) ?? 0)),
      };
    })
    .filter((s) => s.total > 0)
    .sort((a, b) => b.total - a.total);

  if (normalized.length === 0) {
    return { periods, series: [] };
  }

  const safeLimit = Math.max(1, maxSeries);
  const head = normalized.slice(0, safeLimit);
  const tail = normalized.slice(safeLimit);

  const out = head.map((item, idx) => ({
    id: item.key,
    name: formatName ? formatName(item.key) : item.key,
    color: palette[idx % palette.length],
    values: item.values,
  }));

  if (tail.length > 0) {
    const otherValues = timestamps.map((_, i) =>
      tail.reduce((acc, item) => acc + item.values[i], 0),
    );
    if (otherValues.some((v) => v > 0)) {
      out.push({
        id: '__other__',
        name: otherLabel,
        color: '#64748b',
        values: otherValues,
      });
    }
  }

  return { periods, series: out };
}
