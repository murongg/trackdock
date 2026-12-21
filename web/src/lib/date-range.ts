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

function resolveTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

function startOfLocalWeekMonday(ms: number): number {
  const d = new Date(ms);
  const dow = (d.getDay() + 6) % 7; // Monday = 0, Sunday = 6
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - dow, 0, 0, 0, 0).getTime();
}

function startOfLocalMonth(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0).getTime();
}

function startOfPrevLocalMonth(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth() - 1, 1, 0, 0, 0, 0).getTime();
}

function startOfLocalYear(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), 0, 1, 0, 0, 0, 0).getTime();
}

function startOfPrevLocalYear(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear() - 1, 0, 1, 0, 0, 0, 0).getTime();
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
): DateRangeDto {
  const parsed = parseTimeRangeKey(range);
  const tz = resolveTimezone();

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
    case 'today': {
      const start_ms = startOfLocalDay(nowMs);
      const end_ms = Math.max(start_ms + MINUTE_MS, Math.ceil(nowMs / MINUTE_MS) * MINUTE_MS);
      return { start_ms, end_ms, timezone: tz };
    }
    case 'yesterday': {
      const end_ms = startOfLocalDay(nowMs);
      const d = new Date(end_ms);
      const start_ms = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 0, 0, 0, 0).getTime();
      return { start_ms, end_ms, timezone: tz };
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
    case 'wtd': {
      const start_ms = startOfLocalWeekMonday(nowMs);
      const end_ms = Math.max(start_ms + MINUTE_MS, Math.ceil(nowMs / (5 * MINUTE_MS)) * (5 * MINUTE_MS));
      return { start_ms, end_ms, timezone: tz };
    }
    case 'mtd': {
      const start_ms = startOfLocalMonth(nowMs);
      const end_ms = Math.max(start_ms + MINUTE_MS, Math.ceil(nowMs / (5 * MINUTE_MS)) * (5 * MINUTE_MS));
      return { start_ms, end_ms, timezone: tz };
    }
    case 'last_month': {
      const start_ms = startOfPrevLocalMonth(nowMs);
      const end_ms = startOfLocalMonth(nowMs);
      return { start_ms, end_ms, timezone: tz };
    }
    case 'ytd': {
      const start_ms = startOfLocalYear(nowMs);
      const end_ms = Math.max(start_ms + MINUTE_MS, Math.ceil(nowMs / HOUR_MS) * HOUR_MS);
      return { ...clampSpan(start_ms, end_ms), timezone: tz };
    }
    case 'last_year': {
      const start_ms = startOfPrevLocalYear(nowMs);
      const end_ms = startOfLocalYear(nowMs);
      return { ...clampSpan(start_ms, end_ms), timezone: tz };
    }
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

export function canStepTimeRangeForward(
  range: TimeRangeKey,
  nowMs: number = Date.now(),
): boolean {
  if (isLiveRollingRange(range)) return false;
  const { end_ms } = buildDateRange(range, nowMs);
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

  const current = buildDateRange(range, nowMs);
  const spanMs = Math.max(MINUTE_MS, current.end_ms - current.start_ms);

  if (direction === -1) {
    const nextEnd = current.start_ms;
    const nextStart = nextEnd - spanMs;
    return makeCustomRangeKey(nextStart, nextEnd);
  }

  // Forward step: cap cleanly at `nowMs` so users never drift into empty future dates.
  const endOfToday = startOfLocalDay(nowMs) + DAY_MS;
  const maxEnd = Math.max(nowMs, endOfToday);
  if (current.end_ms >= nowMs - MINUTE_MS) return range;

  const candidateEnd = current.end_ms + spanMs;
  if (candidateEnd >= nowMs) {
    const cappedEnd = Math.min(candidateEnd, maxEnd);
    const cappedStart = Math.max(current.start_ms + spanMs, cappedEnd - spanMs);
    return makeCustomRangeKey(cappedStart, cappedEnd);
  }
  return makeCustomRangeKey(current.start_ms + spanMs, candidateEnd);
}

/**
 * Valid time buckets for a given range, aligned with backend `DateRange::effective_bucket`
 * so the UI never lets the user pick a granularity the server would silently coarsen.
 */
export function getAllowedBuckets(
  range: TimeRangeKey,
  nowMs: number = Date.now(),
): TimeBucketKey[] {
  const { start_ms, end_ms } = buildDateRange(range, nowMs);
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
): TimeBucketKey {
  const { start_ms, end_ms } = buildDateRange(range, nowMs);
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
): TimeBucketKey {
  const allowed = getAllowedBuckets(range, nowMs);
  return allowed.includes(bucket) ? bucket : getDefaultBucket(range, nowMs);
}

/**
 * Cohort retention requires multi-day windows (>= 48h). Sub-48h ranges safely default to `7d`.
 */
export function resolveRetentionRange(
  range: TimeRangeKey,
  nowMs: number = Date.now(),
): TimeRangeKey {
  const { start_ms, end_ms } = buildDateRange(range, nowMs);
  return end_ms - start_ms < 48 * HOUR_MS ? '7d' : range;
}

/**
 * Formats an epoch bucket timestamp for chart X-axis ticks.
 *
 * Why mixed local/UTC: sub-day buckets (`minute`, `hour`) use local wall-clock time so live
 * inspection matches the viewer's clock; day/week/month buckets are anchored at UTC midnight
 * on the backend (`ts / 86_400_000 * 86_400_000`), so reading UTC date fields prevents
 * off-by-one-day shifts for users in negative UTC offsets.
 */
export function formatBucketLabel(
  bucketMs: number,
  bucket: TimeBucketKey,
  spanMs: number = 7 * DAY_MS,
): string {
  const d = new Date(bucketMs);
  if (bucket === 'minute') {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  if (bucket === 'hour') {
    const hh = `${String(d.getHours()).padStart(2, '0')}:00`;
    if (spanMs > 36 * HOUR_MS) {
      return `${d.getMonth() + 1}/${d.getDate()} ${hh}`;
    }
    return hh;
  }
  if (bucket === 'month') {
    return `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

export function formatResolvedWindow(
  range: TimeRangeKey,
  locale: string = 'en',
  nowMs: number = Date.now(),
): string {
  const { start_ms, end_ms } = buildDateRange(range, nowMs);
  const span = end_ms - start_ms;
  const start = new Date(start_ms);
  const end = new Date(end_ms);
  const sameYear = start.getFullYear() === end.getFullYear();

  if (span <= 24 * HOUR_MS) {
    const fmt = new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return `${fmt.format(start)} – ${fmt.format(end)}`;
  }

  // For full-day calendar ranges whose exclusive `end_ms` sits on local midnight,
  // display the inclusive final date (e.g. Nov 1 – Nov 30 instead of Nov 1 – Dec 1).
  const isEndLocalMidnight =
    end.getHours() === 0 &&
    end.getMinutes() === 0 &&
    end.getSeconds() === 0 &&
    end.getMilliseconds() === 0 &&
    end_ms - start_ms >= DAY_MS;
  const displayEnd = isEndLocalMidnight ? new Date(end_ms - 1) : end;

  const startFmt = new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
  const endFmt = new Intl.DateTimeFormat(locale, {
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
