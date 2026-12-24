import {
  getAllowedBuckets,
  getDefaultBucket,
  isTimeRangePreset,
  type TimeBucketKey,
  type TimeRangeKey,
} from './date-range.ts';
import {
  isOverviewFilterOp,
  type OverviewFilterRule,
} from './overview-filters.ts';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type BotFilterMode = 'exclude' | 'include' | 'only';

export interface ToolbarPreferences {
  range: TimeRangeKey;
  granularity: TimeBucketKey;
  filters: OverviewFilterRule[];
  botFilter: BotFilterMode;
}

const LAST_RANGE_STORAGE_KEY = 'trackdock.toolbar.range.v1';
const PROJECT_PREFS_PREFIX = 'trackdock.toolbar.project.v1:';
const MAX_STORED_FILTERS = 50;
const VALID_BUCKETS = new Set<string>(['minute', 'hour', 'day', 'week', 'month']);
const VALID_BOT_FILTERS = new Set<string>(['exclude', 'include', 'only']);

export function isValidBotFilterMode(raw: unknown): raw is BotFilterMode {
  return typeof raw === 'string' && VALID_BOT_FILTERS.has(raw);
}

/**
 * Appends the server-authoritative `__bot` property filter matching the user's dashboard toggle.
 * Uses `is_not_set` / `is_set` so ClickHouse, PostgreSQL, and SQLite evaluate NULL/absent keys
 * identically without any schema migration.
 */
export function withBotFilterRules<
  T extends { field: { kind: 'column' | 'prop' | 'session'; name: string }; op: string; value?: unknown },
>(rules: T[], mode: BotFilterMode): T[] {
  if (mode === 'include') return rules;
  const botRule = {
    field: { kind: 'prop' as const, name: '__bot' },
    op: mode === 'exclude' ? 'is_not_set' : 'is_set',
  } as T;
  return [...rules, botRule];
}

export function getBrowserStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isValidTimeRangeKey(raw: unknown): raw is TimeRangeKey {
  if (typeof raw !== 'string' || !raw) return false;
  if (isTimeRangePreset(raw)) return true;
  if (raw.startsWith('last:')) {
    const match = /^last:(\d+)(m|h|d)$/.exec(raw);
    return Boolean(match && Number(match[1]) >= 1);
  }
  if (raw.startsWith('custom:')) {
    const parts = raw.split(':');
    if (parts.length !== 3) return false;
    const startMs = Number(parts[1]);
    const endMs = Number(parts[2]);
    return Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs;
  }
  return false;
}

function isValidTimeBucketKey(raw: unknown): raw is TimeBucketKey {
  return typeof raw === 'string' && VALID_BUCKETS.has(raw);
}

function sanitizeStoredFilters(raw: unknown): OverviewFilterRule[] {
  if (!Array.isArray(raw)) return [];
  const out: OverviewFilterRule[] = [];
  for (const item of raw) {
    if (out.length >= MAX_STORED_FILTERS) break;
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id.trim()) continue;
    if (typeof rec.dimension !== 'string' || !rec.dimension.trim()) continue;
    if (!isOverviewFilterOp(rec.op)) continue;
    if (!Array.isArray(rec.values)) continue;
    const values = rec.values.filter((v): v is string => typeof v === 'string');
    out.push({
      id: rec.id,
      dimension: rec.dimension,
      op: rec.op,
      values,
    });
  }
  return out;
}

export function loadLastToolbarRange(
  storage: StorageLike | null = getBrowserStorage(),
): TimeRangeKey {
  if (!storage) return '7d';
  try {
    const raw = storage.getItem(LAST_RANGE_STORAGE_KEY);
    return isValidTimeRangeKey(raw) ? raw : '7d';
  } catch {
    return '7d';
  }
}

export function loadProjectToolbarPreferences(
  clientId: string,
  nowMs: number = Date.now(),
  timezone = 'UTC',
  storage: StorageLike | null = getBrowserStorage(),
): ToolbarPreferences {
  const fallbackRange = loadLastToolbarRange(storage);
  if (!storage || !clientId) {
    return {
      range: fallbackRange,
      granularity: getDefaultBucket(fallbackRange, nowMs, timezone),
      filters: [],
      botFilter: 'exclude',
    };
  }

  try {
    const raw = storage.getItem(`${PROJECT_PREFS_PREFIX}${clientId}`);
    if (!raw) {
      return {
        range: fallbackRange,
        granularity: getDefaultBucket(fallbackRange, nowMs, timezone),
        filters: [],
        botFilter: 'exclude',
      };
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const range = isValidTimeRangeKey(parsed?.range) ? parsed.range : fallbackRange;
    const allowed = getAllowedBuckets(range, nowMs, timezone);
    const granularity =
      isValidTimeBucketKey(parsed?.granularity) && allowed.includes(parsed.granularity)
        ? parsed.granularity
        : getDefaultBucket(range, nowMs, timezone);
    const filters = sanitizeStoredFilters(parsed?.filters);
    const botFilter: BotFilterMode = isValidBotFilterMode(parsed?.botFilter)
      ? parsed.botFilter
      : 'exclude';
    return { range, granularity, filters, botFilter };
  } catch {
    return {
      range: fallbackRange,
      granularity: getDefaultBucket(fallbackRange, nowMs, timezone),
      filters: [],
      botFilter: 'exclude',
    };
  }
}

export function saveProjectToolbarPreferences(
  clientId: string,
  prefs: ToolbarPreferences,
  storage: StorageLike | null = getBrowserStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(LAST_RANGE_STORAGE_KEY, prefs.range);
    if (clientId) {
      storage.setItem(
        `${PROJECT_PREFS_PREFIX}${clientId}`,
        JSON.stringify({
          range: prefs.range,
          granularity: prefs.granularity,
          filters: prefs.filters.slice(0, MAX_STORED_FILTERS),
          botFilter: prefs.botFilter,
        }),
      );
    }
  } catch {
    // Ignore storage quota or private browsing errors cleanly.
  }
}

/**
 * Keeps the user's explicit granularity when stepping between equal-scale windows
 * (e.g. `today` <-> `yesterday` or previous 7d), while snapping to the natural default
 * when jumping across scales (e.g. `7d` -> `today` or `today` -> `30m`).
 */
export function resolveGranularityForRangeChange(
  prevRange: TimeRangeKey,
  nextRange: TimeRangeKey,
  currentGranularity: TimeBucketKey,
  nowMs: number = Date.now(),
  timezone = 'UTC',
): TimeBucketKey {
  const allowed = getAllowedBuckets(nextRange, nowMs, timezone);
  const prevDefault = getDefaultBucket(prevRange, nowMs, timezone);
  const nextDefault = getDefaultBucket(nextRange, nowMs, timezone);
  if (prevDefault === nextDefault && allowed.includes(currentGranularity)) {
    return currentGranularity;
  }
  return nextDefault;
}
