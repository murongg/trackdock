import { useProjectTimezone } from '@/lib/timezone';
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { STUDIO_EVENTS } from '@/data/studio-dimensions';
import { buildDateRange, trackdockApi } from '@/lib/api';

export interface ProjectEventOption {
  value: string;
  label: string;
  count?: number;
}

/**
 * Dynamically discovers real event names recorded in the active project (last 90d)
 * and merges them with baseline Trackdock events so user-defined custom events
 * immediately appear in Funnels, Retention, Report Studio, and Alerts.
 */
export function useProjectEvents(clientId: string, includeAll = false) {
  const timezone = useProjectTimezone();
  const query = useQuery({
    queryKey: ['project-events', clientId, timezone],
    enabled: Boolean(clientId),
    staleTime: 30_000,
    queryFn: async () => {
      const res = await trackdockApi.queryBreakdown(clientId, {
        range: buildDateRange('90d', Date.now(), timezone),
        dimension: { kind: 'column', name: 'name' },
        agg: 'count',
        limit: 100,
      });
      return res.rows.filter((r) => r.key && r.key !== '(none)');
    },
  });

  const options = useMemo<ProjectEventOption[]>(() => {
    const out: ProjectEventOption[] = [];
    const seen = new Set<string>();

    if (includeAll) {
      out.push({ value: '$all', label: 'All Events ($all)' });
      seen.add('$all');
    }

    // 1. Live discovered events from this project (sorted by volume)
    for (const row of query.data ?? []) {
      if (seen.has(row.key)) continue;
      seen.add(row.key);
      out.push({
        value: row.key,
        label: `${row.key} (${Math.round(row.value).toLocaleString()})`,
        count: row.value,
      });
    }

    // 2. Baseline standard events so brand-new projects still have sensible presets
    for (const preset of STUDIO_EVENTS) {
      if (preset.id === '$all' || seen.has(preset.id)) continue;
      seen.add(preset.id);
      out.push({ value: preset.id, label: preset.label });
    }

    return out;
  }, [query.data, includeAll]);

  const observedNames = useMemo(
    () => (query.data ?? []).map((r) => r.key),
    [query.data],
  );

  return {
    options,
    observedNames,
    discoveredCount: query.data?.length ?? 0,
    isLoading: query.isLoading,
    refetch: query.refetch,
  };
}
