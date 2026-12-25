import { useProjectTimezone, projectDate } from '@/lib/timezone';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Repeat, Save } from 'lucide-react';
import { LineChart } from '@/components/charts/line-chart';
import { toast } from '@/components/motion/animated-toast-stack';
import { Button } from '@/components/motion/button/base';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/motion/card';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { BeSelect } from '@/components/openpanel-layout';
import { type CustomEventKey } from '@/data/studio-dimensions';
import {
  buildDateRange,
  trackdockApi,
  type DashboardDto,
  type ProjectType,
  type RetentionResultDto,
  type TimeRangeKey,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';
import { resolveRetentionRange } from '@/lib/date-range';
import { computeRetentionCurve } from '@/lib/analytics-spec';
import { getProjectProfile, normalizeProjectType } from '@/lib/project-type-profile';
import { useProjectEvents } from '@/lib/use-project-events';
import type { CustomChartSpec } from '@/pages/custom-analytics-pages';

interface RetentionPageProps {
  clientId: string;
  projectType?: ProjectType;
  range: TimeRangeKey;
  refreshTick: number;
  dashboards: DashboardDto[];
  canWrite?: boolean;
  onSaveToDashboard: (dashboardId: string, spec: CustomChartSpec) => Promise<void>;
}

export function RetentionPage({
  clientId,
  projectType = 'web',
  range,
  refreshTick,
  dashboards,
  canWrite = true,
  onSaveToDashboard,
}: RetentionPageProps) {
  const t = useT();
  const timezone = useProjectTimezone();
  const normalizedType = normalizeProjectType(projectType);
  const profile = useMemo(() => getProjectProfile(normalizedType), [normalizedType]);
  const { options: eventOptions, observedNames } = useProjectEvents(clientId, false);
  const [startEvent, setStartEvent] = useState<Exclude<CustomEventKey, '$all'>>(
    profile.retention.defaultStartEvent ?? 'signup_completed',
  );
  const [userPickedStart, setUserPickedStart] = useState(false);

  useEffect(() => {
    setStartEvent(profile.retention.defaultStartEvent ?? 'signup_completed');
    setUserPickedStart(false);
  }, [clientId, profile.retention.defaultStartEvent]);

  // For backend projects, auto-select the top observed non-screen_view event as cohort entry.
  useEffect(() => {
    if (normalizedType !== 'backend' || userPickedStart || observedNames.length === 0) return;
    const topEvent = observedNames.find((n) => n !== 'screen_view') ?? observedNames[0];
    if (topEvent) {
      setStartEvent(topEvent);
      setUserPickedStart(true);
    }
  }, [normalizedType, userPickedStart, observedNames]);
  const [returnEvent, setReturnEvent] = useState<string>('any');
  const [period, setPeriod] = useState<'day' | 'week' | 'month'>('day');
  const [periods, setPeriods] = useState<number>(7);
  const [result, setResult] = useState<RetentionResultDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [targetDash, setTargetDash] = useState<string>(dashboards[0]?.id ?? '');

  useEffect(() => {
    if (!dashboards.some((d) => d.id === targetDash)) {
      setTargetDash(dashboards[0]?.id ?? '');
    }
  }, [dashboards, targetDash]);

  const loadRetention = useCallback(async (signal?: AbortSignal) => {
    if (!clientId) return;
    setLoading(true);
    try {
      const effectiveRange = resolveRetentionRange(range, Date.now(), timezone);
      const res = await trackdockApi.queryRetention(
        clientId,
        {
          range: buildDateRange(effectiveRange, Date.now(), timezone),
          start_event: { label: startEvent, event_name: startEvent, filters: [] },
          return_event:
            returnEvent === 'any'
              ? null
              : { label: returnEvent, event_name: returnEvent, filters: [] },
          period,
          periods,
        },
        signal,
      );
      if (!signal?.aborted) setResult(res);
    } catch (err) {
      if (signal?.aborted) return;
      toast.error(err instanceof Error ? err.message : 'Retention query failed');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [timezone, clientId, range, startEvent, returnEvent, period, periods]);

  useEffect(() => {
    const controller = new AbortController();
    void loadRetention(controller.signal);
    return () => controller.abort();
  }, [loadRetention, refreshTick]);

  const cohorts = result?.cohorts ?? [];
  const prefix = period === 'day' ? 'D' : period === 'week' ? 'W' : 'M';

  // Weighted average retention curve across mature cohorts only (immature cohorts excluded).
  const tableColumns = useMemo(
    () => Array.from({ length: periods }, (_, i) => `${prefix}${i}`),
    [periods, prefix],
  );
  const { categories: curveCategories, values: curveValues, perPeriod } = useMemo(
    () => computeRetentionCurve(cohorts, periods, prefix),
    [cohorts, periods, prefix],
  );

  const handleSave = async () => {
    const dashId = targetDash || dashboards[0]?.id;
    if (!dashId) return;
    setSaving(true);
    try {
      const spec: CustomChartSpec = {
        id: 'new_retention',
        title: `${startEvent} → ${returnEvent === 'any' ? 'Any Event' : returnEvent} (${period})`,
        chartType: 'retention',
        series: [{ id: 's1', event: startEvent, agg: 'unique_users' }],
        filters: [],
        breakdown: 'none',
        range: resolveRetentionRange(range, Date.now(), timezone),
        bucket: period,
        cumulative: false,
        comparePrevious: false,
        funnelSteps: ['screen_view', 'signup_completed'],
        funnelWindow: '7d',
        funnelOrder: 'loose',
        retentionPeriod: period,
        retentionReturnEvent: returnEvent === 'any' ? null : returnEvent,
        retentionPeriods: periods,
        span: 2,
      };
      await onSaveToDashboard(dashId, spec);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Control Strip */}
      <Card size="compact">
        <CardContent className="flex flex-wrap items-center justify-between gap-3 py-1 text-xs">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1.5">
              <span className="text-muted-foreground">{t('retention.cohortStart')}</span>
              <BeSelect
                value={startEvent}
                onValueChange={(v) => {
                  setUserPickedStart(true);
                  setStartEvent(v as Exclude<CustomEventKey, '$all'>);
                }}
                className="w-44"
                triggerClassName="font-mono"
                options={eventOptions}
              />
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-muted-foreground">{t('retention.returnEvent')}</span>
              <BeSelect
                value={returnEvent}
                onValueChange={setReturnEvent}
                className="w-44"
                triggerClassName="font-mono"
                options={[
                  { value: 'any', label: t('retention.anyEvent') },
                  ...eventOptions,
                ]}
              />
            </div>
            <Tabs
              value={period}
              onValueChange={(v) => setPeriod(v as 'day' | 'week' | 'month')}
              variant="segment"
            >
              <TabsList>
                <TabsTrigger value="day">{t('retention.daily')}</TabsTrigger>
                <TabsTrigger value="week">{t('retention.weekly')}</TabsTrigger>
                <TabsTrigger value="month">{t('retention.monthly')}</TabsTrigger>
              </TabsList>
            </Tabs>
            <BeSelect
              value={String(periods)}
              onValueChange={(v) => setPeriods(Number(v))}
              className="w-28"
              triggerClassName="font-mono"
              options={[
                { value: '7', label: t('retention.periods', { count: 7 }) },
                { value: '14', label: t('retention.periods', { count: 14 }) },
              ]}
            />
          </div>

          {canWrite && dashboards.length > 0 && (
            <div className="flex items-center gap-2">
              {dashboards.length > 1 && (
                <BeSelect
                  value={targetDash}
                  onValueChange={setTargetDash}
                  className="w-40"
                  options={dashboards.map((d) => ({ value: d.id, label: d.name }))}
                />
              )}
              <Button size="sm" variant="primary" disabled={saving} onClick={handleSave}>
                <Save className="size-3.5" />
                {t('retention.pinToDashboard')}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Weighted Retention Curve */}
      <Card size="compact">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Repeat className="size-4 text-muted-foreground" />
            {t('retention.curveTitle')}
          </CardTitle>
          <CardDescription>
            {t('retention.curveDesc', { count: periods })} {loading ? `· ${t('common.syncing')}` : ''}
          </CardDescription>
          <CardAction>
            <span className="font-mono text-xs text-blue-400">
              {prefix}1: {perPeriod[1] !== null && perPeriod[1] !== undefined ? `${perPeriod[1]}%` : '—'}
            </span>
          </CardAction>
        </CardHeader>
        <CardContent>
          <LineChart
            series={[
              {
                id: 'retention',
                name: '%',
                color: '#3b82f6',
                values: curveValues,
              },
            ]}
            categories={curveCategories}
            variant="area"
            curve="monotone"
            label={t('retention.curveTitle')}
            formatValue={(v) => `${v}%`}
          />
        </CardContent>
      </Card>

      {/* Cohort Heatmap Matrix */}
      <Card size="compact">
        <CardHeader>
          <CardTitle className="text-sm">{t('retention.matrixTitle')}</CardTitle>
          <CardDescription>
            {t('retention.matrixDesc', { event: startEvent })}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {cohorts.length === 0 ? (
            <div className="py-12 text-center text-xs text-muted-foreground">
              {t('retention.noCohorts')}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="border-b border-border text-muted-foreground">
                    <th className="py-2 pr-3 text-left font-medium">{t('retention.cohortDate')}</th>
                    <th className="px-2 py-2 text-right font-medium">{t('common.users')}</th>
                    {tableColumns.map((col) => (
                      <th key={col} className="px-1.5 py-2 text-center font-mono font-medium">
                        {col}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {cohorts.map((c) => {
                    const dateLabel = projectDate(c.cohort_ms, timezone);
                    return (
                      <tr key={c.cohort_ms} className="border-b border-border/50">
                        <td className="py-2 pr-3 font-mono text-[11px]">{dateLabel}</td>
                        <td className="px-2 py-2 text-right font-mono text-[11px] tabular-nums">
                          {c.cohort_size}
                        </td>
                        {tableColumns.map((_, idx) => {
                          if (idx >= c.retained.length) {
                            return (
                              <td key={idx} className="p-1 text-center">
                                <div className="rounded bg-muted/25 px-2 py-1.5 font-mono text-[11px] text-muted-foreground/60">
                                  —
                                </div>
                              </td>
                            );
                          }
                          const count = c.retained[idx];
                          const pct =
                            c.cohort_size > 0 ? Math.round((count / c.cohort_size) * 100) : 0;
                          const alpha = idx === 0 ? 0.55 : Math.max(0.06, (pct / 100) * 0.5);
                          return (
                            <td key={idx} className="p-1 text-center">
                              <div
                                className="rounded px-2 py-1.5 font-mono text-[11px] tabular-nums"
                                style={{ backgroundColor: `rgba(59, 130, 246, ${alpha})` }}
                                title={`${count} / ${c.cohort_size} users (${pct}%)`}
                              >
                                {pct}%
                              </div>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
