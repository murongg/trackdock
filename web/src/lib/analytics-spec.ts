import type { RetentionCohortRowDto } from '@/lib/api';

export const RETENTION_SAME_AS_ENTRY = '$same' as const;

export interface RetentionCurveData {
  categories: string[];
  values: number[];
  /** Weighted retention percentage per period index (`null` when no cohort has reached that period yet). */
  perPeriod: Array<number | null>;
}

/**
 * Computes the weighted average retention curve across cohorts while excluding cohorts that have
 * not yet matured to a given period (`idx >= c.retained.length`).
 */
export function computeRetentionCurve(
  cohorts: RetentionCohortRowDto[],
  periods: number,
  prefix: 'D' | 'W' | 'M',
): RetentionCurveData {
  const perPeriod: Array<number | null> = Array.from({ length: periods }, (_, idx) => {
    let totalSize = 0;
    let totalRetained = 0;
    for (const c of cohorts) {
      if (idx < c.retained.length && c.cohort_size > 0) {
        totalSize += c.cohort_size;
        totalRetained += c.retained[idx];
      }
    }
    return totalSize > 0 ? Number(((totalRetained / totalSize) * 100).toFixed(1)) : null;
  });

  const categories: string[] = [];
  const values: number[] = [];
  for (let idx = 0; idx < perPeriod.length; idx++) {
    const val = perPeriod[idx];
    if (val === null) continue;
    categories.push(`${prefix}${idx}`);
    values.push(val);
  }

  return { categories, values, perPeriod };
}

/**
 * Resolves the retention return event consistently across Chart Studio preview, natural-language
 * summary, and Dashboard rendering:
 * - `null` / `undefined` / `'$all'` -> `null` (any event counts as a return)
 * - `'$same'` -> `startEvent` (same event as entry)
 * - specific event name -> that event name
 */
export function resolveRetentionReturnEvent(
  startEvent: string,
  retentionReturnEvent?: string | null,
): string | null {
  if (!retentionReturnEvent || retentionReturnEvent === '$all') {
    return null;
  }
  if (retentionReturnEvent === RETENTION_SAME_AS_ENTRY) {
    return startEvent === '$all' ? 'screen_view' : startEvent;
  }
  return retentionReturnEvent;
}

export type AlertKind =
  | 'event_realtime'
  | 'metric_threshold'
  | 'funnel_drop'
  | 'digest'
  | 'geo_crawler_error_spike'
  | 'geo_referral_drop';

/**
 * Builds a clean backend `condition_spec` for alert creation, ensuring `metric_threshold`
 * preserves the selected event name instead of collapsing all non-revenue events into project-wide
 * `total_events`.
 */
export function buildAlertConditionSpec(params: {
  kind: AlertKind;
  eventName: string;
  thresholdValue: string;
  metricOp?: 'gt' | 'gte' | 'lt' | 'lte';
}): Record<string, unknown> {
  const { kind, eventName, thresholdValue, metricOp = 'gt' } = params;
  const parsedNum = Number(thresholdValue);
  const cond: Record<string, unknown> = {};

  if (kind === 'event_realtime') {
    const evTarget = eventName === '$all' ? '*' : eventName.trim() || '*';
    cond.event_name = evTarget;
    if (evTarget === '$revenue' && Number.isFinite(parsedNum) && parsedNum > 0) {
      cond.min_revenue = parsedNum;
    }
    return cond;
  }

  if (kind === 'metric_threshold') {
    const trimmedEvent = eventName.trim();
    if (trimmedEvent === '$revenue') {
      cond.metric = 'total_revenue';
      cond.event_name = '$revenue';
    } else {
      cond.metric = 'total_events';
      if (trimmedEvent && trimmedEvent !== '$all' && trimmedEvent !== '*') {
        cond.event_name = trimmedEvent;
      }
    }
    cond.op = metricOp;
    cond.threshold = Number.isFinite(parsedNum) ? parsedNum : 100;
    cond.window_minutes = 60;
    return cond;
  }

  if (kind === 'funnel_drop') {
    cond.steps = [
      { label: 'View', event_name: 'screen_view' },
      { label: 'Target', event_name: eventName === '$all' ? 'signup_completed' : eventName },
    ];
    cond.min_conversion_rate = Number.isFinite(parsedNum) ? parsedNum : 10;
    cond.window_minutes = 24 * 60;
    return cond;
  }

  if (kind === 'geo_crawler_error_spike') {
    const bot = eventName.trim();
    if (bot && bot !== '$all' && bot !== '*') {
      cond.bot_name = bot;
    }
    cond.threshold = Number.isFinite(parsedNum) && parsedNum > 0 ? Math.min(100, parsedNum) : 20;
    cond.min_hits = 5;
    cond.window_minutes = 60;
    return cond;
  }

  if (kind === 'geo_referral_drop') {
    cond.channel = eventName === 'organic_search' ? 'organic_search' : 'ai_search';
    cond.threshold = Number.isFinite(parsedNum) && parsedNum > 0 ? Math.min(100, parsedNum) : 40;
    cond.min_previous_sessions = 5;
    cond.window_minutes = 24 * 60;
    return cond;
  }

  cond.window_minutes = Number.isFinite(parsedNum) && parsedNum > 0 ? Math.round(parsedNum * 60) : 24 * 60;
  return cond;
}
