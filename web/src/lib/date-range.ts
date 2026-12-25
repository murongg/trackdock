export type TimeRangePreset =
  | '30m'
  | '1h'
  | '24h'
  | 'today'
  | 'yesterday'
  | '7d'
  | '14d'
  | '30d'
  | '90d'
  | '6m'
  | '12m'
  | 'wtd'
  | 'mtd'
  | 'last_month'
  | 'ytd'
  | 'last_year';

export type RollingUnit = 'm' | 'h' | 'd';

/**
 * Canonical string-encoded time range so it works seamlessly inside TanStack Query keys,
 * saved Chart Studio `query_spec` JSON, React deps, and backward-compatible `'24h'|'7d'|'30d'|'90d'`.
 */
export type TimeRangeKey =
  | TimeRangePreset
  | `last:${number}${RollingUnit}`
  | `custom:${number}:${number}`;

export type TimeBucketKey = 'minute' | 'hour' | 'day' | 'week' | 'month';

export interface DateRangeDto {
  start_ms: number;
  end_ms: number;
  timezone: string;
}

export type ParsedTimeRange =
  | { kind: 'preset'; preset: TimeRangePreset }
  | { kind: 'rolling'; amount: number; unit: RollingUnit }
  | { kind: 'custom'; startMs: number; endMs: number };

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

// Mirrors `crates/trackdock-core/src/query.rs` `DateRange::validate` ceiling (366 days).
export const MAX_DATE_RANGE_SPAN_MS = 366 * DAY_MS;
export const MAX_ROLLING_DAYS = 365;
export const MAX_ROLLING_HOURS = 365 * 24;
export const MAX_ROLLING_MINUTES = 24 * 60;

export const TIME_RANGE_PRESETS: readonly TimeRangePreset[] = [
  '30m',
  '1h',
  '24h',
  'today',
  'yesterday',
  '7d',
  '14d',
  '30d',
  '90d',
  '6m',
  '12m',
  'wtd',
  'mtd',
  'last_month',
  'ytd',
  'last_year',
] as const;

const PRESET_SET = new Set<string>(TIME_RANGE_PRESETS);

export function isTimeRangePreset(value: string): value is TimeRangePreset {
  return PRESET_SET.has(value);
}

export function makeRollingRangeKey(amount: number, unit: RollingUnit): TimeRangeKey {
  const max =
    unit === 'm'
      ? MAX_ROLLING_MINUTES
      : unit === 'h'
        ? MAX_ROLLING_HOURS
        : MAX_ROLLING_DAYS;
  const clamped = Math.max(1, Math.min(max, Math.round(Number.isFinite(amount) ? amount : 1)));
  return `last:${clamped}${unit}`;
}

export function makeCustomRangeKey(startMs: number, endMs: number): TimeRangeKey {
  const safeStart = Math.floor(Math.min(startMs, endMs));
  let safeEnd = Math.floor(Math.max(startMs, endMs));
  if (safeEnd <= safeStart) {
    safeEnd = safeStart + MINUTE_MS;
  }
  const clampedStart =
    safeEnd - safeStart > MAX_DATE_RANGE_SPAN_MS
      ? safeEnd - MAX_DATE_RANGE_SPAN_MS
      : safeStart;
  return `custom:${clampedStart}:${safeEnd}`;
}

export function parseTimeRangeKey(raw: string | null | undefined): ParsedTimeRange {
  if (!raw) return { kind: 'preset', preset: '7d' };
  if (isTimeRangePreset(raw)) {
    return { kind: 'preset', preset: raw };
  }
  if (raw.startsWith('last:')) {
    const match = /^last:(\d+)(m|h|d)$/.exec(raw);
    if (match) {
      const amount = Number(match[1]);
      const unit = match[2] as RollingUnit;
      if (Number.isFinite(amount) && amount >= 1) {
        return { kind: 'rolling', amount, unit };
      }
    }
  }
  if (raw.startsWith('custom:')) {
    const parts = raw.split(':');
    if (parts.length === 3) {
      const startMs = Number(parts[1]);
      const endMs = Number(parts[2]);
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
        return { kind: 'custom', startMs, endMs };
      }
    }
  }
  return { kind: 'preset', preset: '7d' };
}

export function projectDate(ms: number, timeZone: string) {
  return new Date(ms).toLocaleDateString('sv-SE', { timeZone });
}

// Find the first instant of the civil date, even when a clock change skips midnight.
export function projectDayStart(isoDate: string, timeZone: string, days = 0): number {
  const day = Date.parse(isoDate) + days * DAY_MS;
  if (timeZone === 'UTC') return day;
  const target = new Date(day).toISOString().slice(0, 10);
  const dates = new Intl.DateTimeFormat('sv-SE', { timeZone });
  let lo = day - DAY_MS;
  let hi = day + DAY_MS;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (dates.format(mid) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function clampSpan(startMs: number, endMs: number): { start_ms: number; end_ms: number } {
  const safeEnd = Math.max(endMs, startMs + MINUTE_MS);
  const safeStart =
    safeEnd - startMs > MAX_DATE_RANGE_SPAN_MS
      ? safeEnd - MAX_DATE_RANGE_SPAN_MS
      : startMs;
  return { start_ms: safeStart, end_ms: safeEnd };
}

/**
 * Resolves any `TimeRangeKey` into an API `DateRangeDto`.
 *
 * Cache alignment invariant: rolling windows round `end_ms` upward to coarse boundaries
 * (1m for <=24h, 5m for <=30d, 1h for >=90d) so concurrent viewers, pinned dashboard cards,
 * and reloads share identical backend Singleflight/cache keys and ClickHouse Overview MV hits.
 */
export function buildDateRange(
  range: TimeRangeKey,
  nowMs: number = Date.now(),
  tz = 'UTC',
): DateRangeDto {
  const parsed = parseTimeRangeKey(range);

  if (parsed.kind === 'custom') {
    const clamped = clampSpan(parsed.startMs, parsed.endMs);
    return { ...clamped, timezone: tz };
  }

  if (parsed.kind === 'rolling') {
    const unitMs =
      parsed.unit === 'm' ? MINUTE_MS : parsed.unit === 'h' ? HOUR_MS : DAY_MS;
    const spanMs = Math.min(parsed.amount * unitMs, MAX_ROLLING_DAYS * DAY_MS);
    const stepMs =
      spanMs <= 24 * HOUR_MS
        ? MINUTE_MS
        : spanMs <= 31 * DAY_MS
          ? 5 * MINUTE_MS
          : HOUR_MS;
    const end_ms = Math.ceil(nowMs / stepMs) * stepMs;
    return {
      ...clampSpan(end_ms - spanMs, end_ms),
      timezone: tz,
    };
  }

  // Presets
  const { preset } = parsed;
  switch (preset) {
    case '30m': {
      const end_ms = Math.ceil(nowMs / MINUTE_MS) * MINUTE_MS;
      return { start_ms: end_ms - 30 * MINUTE_MS, end_ms, timezone: tz };
    }
    case '1h': {
      const end_ms = Math.ceil(nowMs / MINUTE_MS) * MINUTE_MS;
      return { start_ms: end_ms - HOUR_MS, end_ms, timezone: tz };
    }
    case '24h': {
      const end_ms = Math.ceil(nowMs / MINUTE_MS) * MINUTE_MS;
      return { start_ms: end_ms - 24 * HOUR_MS, end_ms, timezone: tz };
    }
    case '7d': {
      const end_ms = Math.ceil(nowMs / (5 * MINUTE_MS)) * (5 * MINUTE_MS);
      return { start_ms: end_ms - 7 * DAY_MS, end_ms, timezone: tz };
    }
    case '14d': {
      const end_ms = Math.ceil(nowMs / (5 * MINUTE_MS)) * (5 * MINUTE_MS);
      return { start_ms: end_ms - 14 * DAY_MS, end_ms, timezone: tz };
    }
    case '30d': {
      const end_ms = Math.ceil(nowMs / (5 * MINUTE_MS)) * (5 * MINUTE_MS);
      return { start_ms: end_ms - 30 * DAY_MS, end_ms, timezone: tz };
    }
    case '90d': {
      const end_ms = Math.ceil(nowMs / HOUR_MS) * HOUR_MS;
      return { start_ms: end_ms - 90 * DAY_MS, end_ms, timezone: tz };
    }
    case '6m': {
      const end_ms = Math.ceil(nowMs / HOUR_MS) * HOUR_MS;
      return { start_ms: end_ms - 180 * DAY_MS, end_ms, timezone: tz };
    }
    case '12m': {
      const end_ms = Math.ceil(nowMs / HOUR_MS) * HOUR_MS;
      return { start_ms: end_ms - 365 * DAY_MS, end_ms, timezone: tz };
    }
  }

  // Do calendar arithmetic on date-only values. Only the resulting boundaries are instants.
  const today = projectDate(nowMs, tz);
  const date = new Date(today);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const monthStart = (m: number) =>
    projectDayStart(new Date(Date.UTC(year, m, 1)).toISOString().slice(0, 10), tz);
  const untilNow = (start: number, step: number) => ({
    ...clampSpan(start, Math.ceil(nowMs / step) * step),
    timezone: tz,
  });
  switch (preset) {
    case 'today':
      return untilNow(projectDayStart(today, tz), MINUTE_MS);
    case 'yesterday':
      return { start_ms: projectDayStart(today, tz, -1), end_ms: projectDayStart(today, tz), timezone: tz };
    case 'wtd':
      return untilNow(projectDayStart(today, tz, -((date.getUTCDay() + 6) % 7)), 5 * MINUTE_MS);
    case 'mtd':
      return untilNow(monthStart(month), 5 * MINUTE_MS);
    case 'last_month':
      return { start_ms: monthStart(month - 1), end_ms: monthStart(month), timezone: tz };
    case 'ytd':
      return untilNow(monthStart(0), HOUR_MS);
    case 'last_year':
      return { ...clampSpan(monthStart(-12), monthStart(0)), timezone: tz };
  }
}

export function isLiveRollingRange(range: TimeRangeKey): boolean {
  const parsed = parseTimeRangeKey(range);
  if (parsed.kind === 'custom') return false;
  if (parsed.kind === 'rolling') return true;
  return (
    parsed.preset !== 'yesterday' &&
    parsed.preset !== 'last_month' &&
    parsed.preset !== 'last_year'
  );
}

const SHORT_WINDOW_AUTO_REFRESH_MS = 30_000;

/**
 * Auto-roll short (<= 1h) rolling windows every 30s so live Overview dashboards stay fresh
 * without polling heavy multi-day queries or static historical ranges.
 */
export function getAutoRefreshIntervalMs(range: TimeRangeKey): number | null {
  const parsed = parseTimeRangeKey(range);
  if (parsed.kind === 'preset') {
    return parsed.preset === '30m' || parsed.preset === '1h'
      ? SHORT_WINDOW_AUTO_REFRESH_MS
      : null;
  }
  if (parsed.kind === 'rolling') {
    const unitMs =
      parsed.unit === 'm' ? MINUTE_MS : parsed.unit === 'h' ? HOUR_MS : DAY_MS;
    return parsed.amount * unitMs <= HOUR_MS ? SHORT_WINDOW_AUTO_REFRESH_MS : null;
  }
  return null;
}

export function canStepTimeRangeForward(
  range: TimeRangeKey,
  nowMs: number = Date.now(),
  tz = 'UTC',
): boolean {
  if (isLiveRollingRange(range)) return false;
  const { end_ms } = buildDateRange(range, nowMs, tz);
  return end_ms < nowMs - MINUTE_MS;
}

/**
 * Steps the active window backward (`-1`) or forward (`+1`) by one full period.
 * Calendar shortcuts (`today` <-> `yesterday`, `mtd` <-> `last_month`, `ytd` <-> `last_year`)
 * step between their semantic peers first before transitioning into explicit `custom:` windows.
 */
export function stepTimeRange(
  range: TimeRangeKey,
  direction: -1 | 1,
  nowMs: number = Date.now(),
  tz = 'UTC',
): TimeRangeKey {
  const parsed = parseTimeRangeKey(range);

  if (parsed.kind === 'preset') {
    if (direction === -1) {
      if (parsed.preset === 'today') return 'yesterday';
      if (parsed.preset === 'mtd') return 'last_month';
      if (parsed.preset === 'ytd') return 'last_year';
    } else {
      if (parsed.preset === 'yesterday') return 'today';
      if (parsed.preset === 'last_month') return 'mtd';
      if (parsed.preset === 'last_year') return 'ytd';
      if (isLiveRollingRange(range)) return range;
    }
  }

  const current = buildDateRange(range, nowMs, tz);
  if (direction === 1 && current.end_ms >= nowMs - MINUTE_MS) return range;
  const start = projectDate(current.start_ms, tz);
  const end = projectDate(current.end_ms, tz);
  const tomorrow = projectDayStart(projectDate(nowMs, tz), tz, 1);

  // A period of whole calendar days can change duration when stepping across DST.
  if (start !== end && current.start_ms === projectDayStart(start, tz)
      && current.end_ms === projectDayStart(end, tz)) {
    const days = (Date.parse(end) - Date.parse(start)) / DAY_MS;
    return direction === -1
      ? makeCustomRangeKey(projectDayStart(start, tz, -days), current.start_ms)
      : makeCustomRangeKey(current.end_ms, Math.min(projectDayStart(end, tz, days), tomorrow));
  }

  const spanMs = current.end_ms - current.start_ms;
  return direction === -1
    ? makeCustomRangeKey(current.start_ms - spanMs, current.start_ms)
    : makeCustomRangeKey(current.end_ms, Math.min(current.end_ms + spanMs, tomorrow));
}

/**
 * Valid time buckets for a given range, aligned with backend `DateRange::effective_bucket`
 * so the UI never lets the user pick a granularity the server would silently coarsen.
 */
export function getAllowedBuckets(
  range: TimeRangeKey,
  nowMs: number = Date.now(),
  tz = 'UTC',
): TimeBucketKey[] {
  const { start_ms, end_ms } = buildDateRange(range, nowMs, tz);
  const span = Math.max(MINUTE_MS, end_ms - start_ms);

  if (span <= 2 * HOUR_MS) {
    return ['minute', 'hour'];
  }
  if (span <= 48 * HOUR_MS) {
    return ['minute', 'hour', 'day'];
  }
  if (span <= 31 * DAY_MS) {
    return ['hour', 'day', 'week'];
  }
  return ['day', 'week', 'month'];
}

export function getDefaultBucket(
  range: TimeRangeKey,
  nowMs: number = Date.now(),
  tz = 'UTC',
): TimeBucketKey {
  const { start_ms, end_ms } = buildDateRange(range, nowMs, tz);
  const span = Math.max(MINUTE_MS, end_ms - start_ms);

  if (span <= 2 * HOUR_MS) return 'minute';
  if (span <= 48 * HOUR_MS) return 'hour';
  if (span <= 120 * DAY_MS) return 'day';
  return 'week';
}

export function coerceBucketForRange(
  bucket: TimeBucketKey,
  range: TimeRangeKey,
  nowMs: number = Date.now(),
  tz = 'UTC',
): TimeBucketKey {
  const allowed = getAllowedBuckets(range, nowMs, tz);
  return allowed.includes(bucket) ? bucket : getDefaultBucket(range, nowMs, tz);
}

/**
 * Cohort retention requires multi-day windows (>= 48h). Sub-48h ranges safely default to `7d`.
 */
export function resolveRetentionRange(
  range: TimeRangeKey,
  nowMs: number = Date.now(),
  tz = 'UTC',
): TimeRangeKey {
  const { start_ms, end_ms } = buildDateRange(range, nowMs, tz);
  return end_ms - start_ms < 48 * HOUR_MS ? '7d' : range;
}

export function bucketLabels(
  points: { bucket_ms: number }[],
  bucket: TimeBucketKey,
  timeZone: string,
  spanMs = DAY_MS,
): string[] {
  const day = new Intl.DateTimeFormat('en-US', { timeZone, month: 'numeric', day: 'numeric' });
  const time = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit' });
  return points.map(({ bucket_ms: ms }) => {
    if (bucket === 'minute') return time.format(ms);
    if (bucket === 'hour') {
      const hour = `${time.format(ms).slice(0, 2)}:00`;
      return spanMs > 36 * HOUR_MS ? `${day.format(ms)} ${hour}` : hour;
    }
    if (bucket === 'month') return projectDate(ms, timeZone).slice(0, 7).replace('-', '/');
    return day.format(ms);
  });
}

export function formatBucketLabel(
  bucketMs: number,
  bucket: TimeBucketKey,
  spanMs: number = 7 * DAY_MS,
  timeZone = 'UTC',
): string {
  return bucketLabels([{ bucket_ms: bucketMs }], bucket, timeZone, spanMs)[0];
}

export function formatResolvedWindow(
  range: TimeRangeKey,
  locale: string = 'en',
  nowMs: number = Date.now(),
  tz = 'UTC',
): string {
  const { start_ms, end_ms } = buildDateRange(range, nowMs, tz);
  const span = end_ms - start_ms;
  const start = new Date(start_ms);
  const end = new Date(end_ms);


  if (span <= 24 * HOUR_MS) {
    const fmt = new Intl.DateTimeFormat(locale, {
      timeZone: tz,
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return `${fmt.format(start)} – ${fmt.format(end)}`;
  }

  // The API end is exclusive, so midnight belongs to the following day.
  const displayEnd = new Date(end_ms - 1);
  const sameYear = projectDate(start_ms, tz).slice(0, 4) === projectDate(end_ms - 1, tz).slice(0, 4);
  const startFmt = new Intl.DateTimeFormat(locale, {
    timeZone: tz,
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
  const endFmt = new Intl.DateTimeFormat(locale, {
    timeZone: tz,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
  return `${startFmt.format(start)} – ${endFmt.format(displayEnd)}`;
}

export function formatSpanBadge(startMs: number, endMs: number): string {
  const span = Math.max(MINUTE_MS, endMs - startMs);
  if (span < HOUR_MS) {
    return `${Math.round(span / MINUTE_MS)}m`;
  }
  if (span < 48 * HOUR_MS) {
    return `${Math.round(span / HOUR_MS)}h`;
  }
  const days = Math.round(span / DAY_MS);
  return `${days}d`;
}

/**
 * Builds the exclusive `[start_ms, end_ms)` DateRange covering every civil day in a
 * Monday-anchored `weeks`-column HeatCalendar ending on `endIsoDate` (inclusive),
 * so the heatmap queries its full historical window in daily buckets regardless of
 * the active dashboard range or granularity.
 */
export function buildHeatCalendarDateRange(
  endIsoDate: string,
  weeks: number,
  timeZone = 'UTC',
): DateRangeDto {
  const safeWeeks = Math.max(1, Math.floor(weeks));
  const endUtc = Date.parse(`${endIsoDate}T00:00:00Z`);
  if (!Number.isFinite(endUtc)) {
    const fallbackEnd = projectDate(Date.now(), timeZone);
    return buildHeatCalendarDateRange(fallbackEnd, safeWeeks, timeZone);
  }
  const endWeekday = (new Date(endUtc).getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  const startOffsetDays = -(endWeekday + (safeWeeks - 1) * 7);
  const start_ms = projectDayStart(endIsoDate, timeZone, startOffsetDays);
  const end_ms = projectDayStart(endIsoDate, timeZone, 1);
  return { ...clampSpan(start_ms, end_ms), timezone: timeZone };
}

/**
 * Aligns a map of civil `YYYY-MM-DD -> count` totals onto HeatCalendar's Monday-anchored
 * `[week][weekday]` grid ending on `endIsoDate`, so Mon–Sat end dates never clip or shift
 * recent activity and `maxCount` always matches the normalized visible cells.
 */
export function buildHeatCalendarMatrix(
  dateTotals: ReadonlyMap<string, number>,
  endIsoDate: string,
  weeks: number,
): { values: number[][]; maxCount: number } {
  const safeWeeks = Math.max(1, Math.floor(weeks));
  const endUtc = Date.parse(`${endIsoDate}T00:00:00Z`);
  if (!Number.isFinite(endUtc)) {
    return {
      values: Array.from({ length: safeWeeks }, () => Array(7).fill(0)),
      maxCount: 1,
    };
  }
  const endWeekday = (new Date(endUtc).getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  const startUtc = endUtc - (endWeekday + (safeWeeks - 1) * 7) * DAY_MS;

  const raw: number[][] = Array.from({ length: safeWeeks }, (_, w) =>
    Array.from({ length: 7 }, (_, d) => {
      const cellUtc = startUtc + (w * 7 + d) * DAY_MS;
      if (cellUtc > endUtc) return 0;
      const iso = new Date(cellUtc).toISOString().slice(0, 10);
      return Math.max(0, dateTotals.get(iso) ?? 0);
    }),
  );

  let maxCount = 1;
  for (const col of raw) {
    for (const v of col) {
      if (v > maxCount) maxCount = v;
    }
  }
  const roundedMax = Math.max(1, Math.round(maxCount));
  const values = raw.map((col) => col.map((v) => Math.min(1, v / roundedMax)));
  return { values, maxCount: roundedMax };
}
