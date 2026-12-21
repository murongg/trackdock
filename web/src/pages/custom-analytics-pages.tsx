import { useProjectTimezone, bucketLabels, projectDate } from '@/lib/timezone';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Filter,
  Folder,
  FolderInput,
  FolderPlus,
  Hash,
  Layers,
  LayoutDashboard,
  Link2,
  Pencil,
  PieChart,
  Plus,
  Repeat,
  SlidersHorizontal,
  Sparkles,
  Table2,
  TrendingUp,
  X,
} from 'lucide-react';
import { MenuChoices } from '@/components/dropdown-search';
import {
  BeSelect,
  OpWidget,
  OpWidgetBody,
  OpWidgetHead,
  PageStickyHeader,
  SidebarToggle,
} from '@/components/openpanel-layout';
import { CodeBlock } from '@/components/agents/code-block';
import { BarChart } from '@/components/charts/bar-chart';
import { DonutChart, DonutChartCenter, DonutChartLegend, DonutChartPlot } from '@/components/charts/donut-chart';
import { FunnelChart } from '@/components/charts/funnel-chart';
import { LineChart } from '@/components/charts/line-chart';
import { AnimatedBadge } from '@/components/motion/animated-badge';
import { Button } from '@/components/motion/button/base';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/motion/card';
import {
  DateRangePicker,
  formatBucketOptionLabel,
  formatTimeRangeLabel,
} from '@/components/date-range-picker';
import { CopyButton } from '@/components/motion/copy-button';
import { DeleteButton } from '@/components/motion/delete-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/motion/dropdown-menu';
import { Input } from '@/components/motion/input';
import { NumberTicker } from '@/components/motion/number-ticker';
import { Switch } from '@/components/motion/switch';
import { Table } from '@/components/motion/table';
import type { TableColumn } from '@/components/motion/table/types';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import {
  RETENTION_SAME_AS_ENTRY,
  resolveRetentionReturnEvent,
} from '@/lib/analytics-spec';
import {
  DIMENSION_GROUPS,
  MONO_STEEL_PALETTE,
  NUMERIC_FIELDS,
  STUDIO_AGGS,
  STUDIO_EVENTS,
  type CustomAggKey,
  type CustomBreakdownKey,
  type CustomChartType,
  type CustomEventKey,
  type FilterOpKey,
  type NumericFieldKey,
  type StudioBucketKey,
  type StudioFilterRule,
  type StudioRangeKey,
  type StudioSeriesItem,
} from '@/data/studio-dimensions';
import {
  buildDateRange,
  toFieldRef,
  trackdockApi,
  type BreakdownRowDto,
  type ChartReportDto,
  type DashboardDto,
  type FilterRuleDto,
  type FunnelResultDto,
  type MetricsResultDto,
  type ProjectType,
  type RetentionResultDto,
  type ShareLinkDto,
  type TimeRangeKey,
  type TrendResultDto,
} from '@/lib/api';
import { useAppI18n, useT } from '@/lib/app-i18n';
import {
  coerceBucketForRange,
  getAllowedBuckets,
} from '@/lib/date-range';
import type { MessageKey } from '@/locales';
import {
  getProjectProfile,
  normalizeProjectType,
  type StudioProfileTemplate,
} from '@/lib/project-type-profile';
import { useProjectEvents } from '@/lib/use-project-events';
import { cn } from '@/lib/utils';

export interface PinnedFunnelStepSpec {
  label: string;
  event_name: string;
  filters?: FilterRuleDto[];
}

export interface CustomChartSpec {
  id: string;
  title: string;
  chartType: CustomChartType;
  series: StudioSeriesItem[];
  filters: StudioFilterRule[];
  breakdown: CustomBreakdownKey;
  range: StudioRangeKey;
  bucket: StudioBucketKey;
  cumulative: boolean;
  comparePrevious: boolean;
  funnelSteps: CustomEventKey[];
  funnelStepSpecs?: PinnedFunnelStepSpec[];
  funnelWindow: '1h' | '24h' | '7d' | '30d';
  funnelOrder: 'loose' | 'strict';
  retentionPeriod: 'day' | 'week' | 'month';
  retentionReturnEvent?: CustomEventKey | null;
  retentionPeriods?: number;
  span: 1 | 2;
  /** Optional dashboard section/group name for organizing charts into collapsible groups. */
  group?: string;
}

export function chartRecordToSpec(rec: ChartReportDto): CustomChartSpec {
  const q = rec.query_spec ?? {};
  const fallbackType: CustomChartType =
    rec.chart_type === 'linear'
      ? 'line'
      : rec.chart_type === 'pie'
        ? 'donut'
        : (rec.chart_type as CustomChartType);
  const rawBreakdown = (q.breakdown as string | undefined) ?? 'none';
  const safeBreakdown: CustomBreakdownKey =
    rawBreakdown === 'entry_path' || rawBreakdown === 'exit_path'
      ? 'path'
      : (rawBreakdown as CustomBreakdownKey);
  const rawGroup = typeof q.group === 'string' ? q.group.trim() : '';
  return {
    id: rec.id,
    title: rec.name,
    chartType: (q.chartType as CustomChartType) ?? fallbackType ?? 'line',
    series: (q.series as StudioSeriesItem[]) ?? [
      { id: 's1', event: 'screen_view', agg: 'unique_users' },
    ],
    filters: (q.filters as StudioFilterRule[]) ?? [],
    breakdown: safeBreakdown,
    range: (q.range as StudioRangeKey) ?? '7d',
    bucket: (q.bucket as StudioBucketKey) ?? 'day',
    cumulative: Boolean(q.cumulative),
    comparePrevious: Boolean(q.comparePrevious),
    funnelSteps: (q.funnelSteps as CustomEventKey[]) ?? [
      'screen_view',
      'signup_completed',
      '$revenue',
    ],
    funnelStepSpecs: q.funnelStepSpecs as PinnedFunnelStepSpec[] | undefined,
    funnelWindow: (q.funnelWindow as CustomChartSpec['funnelWindow']) ?? '7d',
    funnelOrder: (q.funnelOrder as CustomChartSpec['funnelOrder']) ?? 'loose',
    retentionPeriod: (q.retentionPeriod as CustomChartSpec['retentionPeriod']) ?? 'day',
    retentionReturnEvent: (q.retentionReturnEvent as CustomEventKey | null | undefined) ?? null,
    retentionPeriods: typeof q.retentionPeriods === 'number' ? q.retentionPeriods : undefined,
    span: q.span === 2 ? 2 : 1,
    group: rawGroup || undefined,
  };
}

function windowToSeconds(win: CustomChartSpec['funnelWindow']): number {
  switch (win) {
    case '1h':
      return 3_600;
    case '24h':
      return 86_400;
    case '7d':
      return 7 * 86_400;
    case '30d':
      return 30 * 86_400;
  }
}

function toApiFilters(filters: StudioFilterRule[]): FilterRuleDto[] {
  return filters
    .filter((f) => f.op === 'is_set' || f.value.trim().length > 0)
    .map((f) => {
      const asNum = Number(f.value);
      const val =
        f.op === 'is_set'
          ? undefined
          : f.op === 'gte' || f.op === 'lte'
            ? Number.isFinite(asNum)
              ? asNum
              : f.value
            : f.value;
      return {
        field: toFieldRef(f.field),
        op: f.op,
        value: val,
      };
    });
}

function LiveChartRenderer({
  clientId,
  spec,
  rangeOverride,
  refreshTick = 0,
  debounceMs = 0,
  lazy = false,
}: {
  clientId: string;
  spec: CustomChartSpec;
  rangeOverride?: TimeRangeKey;
  refreshTick?: number;
  debounceMs?: number;
  lazy?: boolean;
}) {
  const t = useT();
  const timezone = useProjectTimezone();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [activated, setActivated] = useState(!lazy);
  const [trend, setTrend] = useState<TrendResultDto | null>(null);
  const [breakdown, setBreakdown] = useState<BreakdownRowDto[]>([]);
  const [funnel, setFunnel] = useState<FunnelResultDto | null>(null);
  const [retention, setRetention] = useState<RetentionResultDto | null>(null);
  const [metric, setMetric] = useState<MetricsResultDto | null>(null);
  const [scalarMetric, setScalarMetric] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveRange: TimeRangeKey = rangeOverride ?? spec.range;
  // Stabilize spec identity so parent re-renders with identical specs never re-fire queries.
  const specKey = useMemo(() => JSON.stringify(spec), [spec]);

  useEffect(() => {
    if (!lazy || activated) return;
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setActivated(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setActivated(true);
          observer.disconnect();
        }
      },
      { rootMargin: '240px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [lazy, activated]);

  useEffect(() => {
    if (!clientId || !activated) return;
    const controller = new AbortController();
    let cancelled = false;
    const run = async () => {
      setLoading(true);
      setError(null);
      try {
        const dateRange = buildDateRange(effectiveRange, Date.now(), timezone);
        const filters = toApiFilters(spec.filters);

        if (spec.chartType === 'funnel') {
          const steps =
            spec.funnelStepSpecs && spec.funnelStepSpecs.length >= 2
              ? spec.funnelStepSpecs.map((st) => ({
                  label: st.label || st.event_name,
                  event_name: st.event_name === '$all' ? 'screen_view' : st.event_name,
                  filters: [...filters, ...(st.filters ?? [])],
                }))
              : (spec.funnelSteps.length >= 2
                  ? spec.funnelSteps
                  : ['screen_view', 'signup_completed']
                ).map((ev) => ({
                  label: STUDIO_EVENTS.find((e) => e.id === ev)?.label ?? ev,
                  event_name: ev === '$all' ? 'screen_view' : ev,
                  filters,
                }));
          const res = await trackdockApi.queryFunnel(
            clientId,
            {
              range: dateRange,
              steps,
              window_seconds: windowToSeconds(spec.funnelWindow),
              order: spec.funnelOrder,
            },
            controller.signal,
          );
          if (!cancelled) setFunnel(res);
        } else if (spec.chartType === 'retention') {
          const primary = spec.series[0]?.event ?? 'screen_view';
          const startEventName = primary === '$all' ? 'screen_view' : primary;
          const resolvedReturn = resolveRetentionReturnEvent(startEventName, spec.retentionReturnEvent);
          const res = await trackdockApi.queryRetention(
            clientId,
            {
              range: dateRange,
              start_event: {
                label: startEventName,
                event_name: startEventName,
                filters,
              },
              return_event: resolvedReturn
                ? { label: resolvedReturn, event_name: resolvedReturn, filters }
                : null,
              period: spec.retentionPeriod,
              periods: spec.retentionPeriods ?? 7,
            },
            controller.signal,
          );
          if (!cancelled) setRetention(res);
        } else if (spec.chartType === 'metric') {
          const primary = spec.series[0];
          const needsNumericAgg =
            primary &&
            (primary.agg === 'sum' || primary.agg === 'avg' || primary.agg === 'p95');
          if (needsNumericAgg) {
            if (primary.event !== '$all') {
              // Grouping by `name` with a single exact event_name yields 1 row containing
              // the exact global SUM / AVG / P95 across the entire date range.
              const bd = await trackdockApi.queryBreakdown(
                clientId,
                {
                  range: dateRange,
                  event_name: primary.event,
                  dimension: { kind: 'column', name: 'name' },
                  agg: primary.agg,
                  agg_field: primary.numericField ? toFieldRef(primary.numericField) : null,
                  filters,
                  limit: 1,
                },
                controller.signal,
              );
              if (!cancelled) setScalarMetric(bd.rows[0]?.value ?? 0);
            } else {
              const tr = await trackdockApi.queryTrends(
                clientId,
                {
                  range: dateRange,
                  bucket: 'month',
                  series: [
                    {
                      id: primary.id,
                      event_name: null,
                      agg: primary.agg,
                      agg_field: primary.numericField ? toFieldRef(primary.numericField) : null,
                      filters,
                    },
                  ],
                  breakdown: null,
                  breakdown_limit: 1,
                },
                controller.signal,
              );
              if (!cancelled) {
                setTrend(tr);
                const pts = tr.series[0]?.points ?? [];
                const nonZero = pts.map((p) => p.value).filter((v) => v > 0);
                const computed =
                  primary.agg === 'sum'
                    ? pts.reduce((a, b) => a + b.value, 0)
                    : nonZero.length > 0
                      ? primary.agg === 'avg'
                        ? nonZero.reduce((a, b) => a + b, 0) / nonZero.length
                        : Math.max(...nonZero)
                      : 0;
                setScalarMetric(computed);
              }
            }
          } else {
            const metricFilters: FilterRuleDto[] =
              primary && primary.event !== '$all'
                ? [...filters, { field: { kind: 'column', name: 'name' }, op: 'eq', value: primary.event }]
                : filters;
            const res = await trackdockApi.queryMetrics(
              clientId,
              dateRange,
              metricFilters,
              true,
              controller.signal,
            );
            if (!cancelled) setMetric(res);
          }
        } else if (spec.chartType === 'bar' || spec.chartType === 'donut' || spec.chartType === 'table') {
          const primary = spec.series[0] ?? { id: 's1', event: '$all', agg: 'count' as CustomAggKey };
          const dimKey = spec.breakdown === 'none' ? 'name' : spec.breakdown;
          const res = await trackdockApi.queryBreakdown(
            clientId,
            {
              range: dateRange,
              event_name: primary.event === '$all' ? null : primary.event,
              dimension: toFieldRef(dimKey),
              agg: primary.agg,
              agg_field: primary.numericField ? toFieldRef(primary.numericField) : null,
              filters,
              limit: 10,
            },
            controller.signal,
          );
          if (!cancelled) setBreakdown(res.rows);
        } else {
          // line / area / stacked
          const bucket = coerceBucketForRange(spec.bucket, effectiveRange, Date.now(), timezone);
          const res = await trackdockApi.queryTrends(
            clientId,
            {
              range: dateRange,
              bucket,
              series: spec.series.map((s) => ({
                id: s.id,
                event_name: s.event === '$all' ? null : s.event,
                agg: s.agg,
                agg_field: s.numericField ? toFieldRef(s.numericField) : null,
                filters,
              })),
              breakdown: spec.breakdown === 'none' ? null : toFieldRef(spec.breakdown),
              breakdown_limit: 5,
            },
            controller.signal,
          );
          if (!cancelled) setTrend(res);
        }
      } catch (err) {
        if (controller.signal.aborted || cancelled) return;
        setError(err instanceof Error ? err.message : 'Query failed');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    const timer =
      debounceMs > 0
        ? window.setTimeout(() => {
            void run();
          }, debounceMs)
        : null;
    if (timer === null) {
      void run();
    }

    return () => {
      cancelled = true;
      if (timer !== null) window.clearTimeout(timer);
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timezone, clientId, specKey, effectiveRange, refreshTick, activated, debounceMs]);

  if (!activated) {
    return (
      <div
        ref={containerRef}
        className="flex min-h-[160px] items-center justify-center font-mono text-xs text-muted-foreground"
      >
        Waiting for viewport...
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-md border border-rose-500/30 bg-rose-500/10 p-4 font-mono text-xs text-rose-400">
        Query error: {error}
      </div>
    );
  }

  if (
    loading &&
    !trend &&
    breakdown.length === 0 &&
    !funnel &&
    !retention &&
    !metric &&
    scalarMetric === null
  ) {
    return <div className="py-12 text-center font-mono text-xs text-muted-foreground">{t('common.runningQuery')}</div>;
  }

  if (spec.chartType === 'funnel') {
    const steps = funnel?.steps ?? [];
    if (steps.length === 0) {
      return <div className="py-10 text-center text-xs text-muted-foreground">{t('studio.noFunnelEvents')}</div>;
    }
    return (
      <FunnelChart
        stages={steps.map((s, idx) => ({
          id: `step_${idx}`,
          label: s.label,
          value: s.users,
          color: MONO_STEEL_PALETTE[idx % MONO_STEEL_PALETTE.length],
        }))}
        label={spec.title}
        formatValue={(v) => v.toLocaleString()}
      />
    );
  }

  if (spec.chartType === 'retention') {
    const cohorts = retention?.cohorts ?? [];
    if (cohorts.length === 0) {
      return <div className="py-10 text-center text-xs text-muted-foreground">{t('studio.noRetentionCohorts')}</div>;
    }
    const maxCols = Math.max(
      spec.retentionPeriods ?? 7,
      ...cohorts.map((c) => c.retained.length),
      1,
    );
    const prefix = spec.retentionPeriod === 'day' ? 'D' : spec.retentionPeriod === 'week' ? 'W' : 'M';
    return (
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr className="border-b border-border text-muted-foreground">
              <th className="py-2 pr-3 text-left font-medium">{t('studio.cohort')}</th>
              <th className="px-2 py-2 text-right font-medium">{t('common.users')}</th>
              {Array.from({ length: maxCols }).map((_, i) => (
                <th key={i} className="px-2 py-2 text-center font-mono font-medium">
                  {prefix}
                  {i}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {cohorts.slice(-8).map((c) => {
              const label = projectDate(c.cohort_ms, timezone);
              return (
                <tr key={c.cohort_ms} className="border-b border-border/50">
                  <td className="py-1.5 pr-3 font-mono text-[11px]">{label}</td>
                  <td className="px-2 py-1.5 text-right font-mono text-[11px] tabular-nums">
                    {c.cohort_size}
                  </td>
                  {Array.from({ length: maxCols }).map((_, idx) => {
                    if (idx >= c.retained.length) {
                      return (
                        <td key={idx} className="p-1 text-center">
                          <div className="rounded bg-muted/25 px-1.5 py-1 font-mono text-[11px] text-muted-foreground/60">
                            —
                          </div>
                        </td>
                      );
                    }
                    const cnt = c.retained[idx];
                    const pct = c.cohort_size > 0 ? Math.round((cnt / c.cohort_size) * 100) : 0;
                    const alpha = Math.max(0.08, pct / 100);
                    return (
                      <td key={idx} className="p-1 text-center">
                        <div
                          className="rounded px-1.5 py-1 font-mono text-[11px] tabular-nums"
                          style={{
                            backgroundColor: `rgba(59, 130, 246, ${alpha * 0.45})`,
                          }}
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
    );
  }

  const roundMetricValue = (v: number): number => {
    if (!Number.isFinite(v)) return 0;
    if (Number.isInteger(v)) return v;
    return Math.abs(v) < 1 ? Number(v.toFixed(4)) : Number(v.toFixed(2));
  };
  const formatMetricValue = (v: number): string =>
    roundMetricValue(v).toLocaleString(undefined, { maximumFractionDigits: 4 });

  if (spec.chartType === 'metric') {
    const primary = spec.series[0];
    const needsNumericAgg =
      primary && (primary.agg === 'sum' || primary.agg === 'avg' || primary.agg === 'p95');
    if (needsNumericAgg) {
      const numVal = scalarMetric ?? 0;
      const isMoney =
        primary.numericField === 'revenue' || (!primary.numericField && primary.event === '$revenue');
      const rounded = roundMetricValue(numVal);
      const decimals = Number.isInteger(rounded) ? 0 : Math.abs(rounded) < 1 ? 4 : 2;
      return (
        <div className="flex flex-col items-start justify-center gap-2 py-6">
          <div className="font-mono text-4xl font-semibold tracking-tight tabular-nums">
            <NumberTicker value={rounded} decimals={decimals} prefix={isMoney ? '$' : ''} />
          </div>
          <div className="font-mono text-xs text-muted-foreground">
            {primary.agg.toUpperCase()}({primary.numericField ?? 'revenue'})
          </div>
        </div>
      );
    }
    const value =
      primary?.agg === 'unique_users'
        ? metric?.unique_visitors ?? 0
        : primary?.agg === 'unique_sessions'
          ? metric?.total_sessions ?? 0
          : primary?.agg === 'events_per_user'
            ? metric && metric.unique_visitors > 0
              ? Number((metric.total_events / metric.unique_visitors).toFixed(2))
              : 0
            : metric?.total_events ?? 0;
    const prevValue =
      primary?.agg === 'unique_users'
        ? metric?.previous?.unique_visitors
        : primary?.agg === 'unique_sessions'
          ? metric?.previous?.total_sessions
          : primary?.agg === 'events_per_user'
            ? metric?.previous && metric.previous.unique_visitors > 0
              ? metric.previous.total_events / metric.previous.unique_visitors
              : undefined
            : metric?.previous?.total_events;
    const delta =
      prevValue && prevValue > 0 ? (((value - prevValue) / prevValue) * 100).toFixed(1) : null;
    const decimals = primary?.agg === 'events_per_user' ? 2 : 0;
    return (
      <div className="flex flex-col items-start justify-center gap-2 py-6">
        <div className="font-mono text-4xl font-semibold tracking-tight tabular-nums">
          <NumberTicker value={value} decimals={decimals} />
        </div>
        <div className="font-mono text-xs text-muted-foreground">
          {delta !== null
            ? t('studio.vsPrevPeriod', { delta: `${Number(delta) >= 0 ? '+' : ''}${delta}` })
            : t('studio.liveMetric')}
        </div>
      </div>
    );
  }

  if (spec.chartType === 'donut') {
    if (breakdown.length === 0) {
      return <div className="py-10 text-center text-xs text-muted-foreground">{t('common.noData')}</div>;
    }
    return (
      <DonutChart
        segments={breakdown.slice(0, 6).map((r, i) => ({
          id: r.key,
          name: r.key,
          value: Math.max(1, Math.round(r.value)),
          color: MONO_STEEL_PALETTE[i % MONO_STEEL_PALETTE.length],
        }))}
        label={spec.title}
        formatValue={(v) => v.toLocaleString()}
      >
        <div className="grid items-center gap-4 sm:grid-cols-[minmax(0,11.5rem)_1fr]">
          <DonutChartPlot className="mx-auto w-full max-w-[11.5rem]">
            <DonutChartCenter totalLabel={t('common.total')} />
          </DonutChartPlot>
          <DonutChartLegend />
        </div>
      </DonutChart>
    );
  }

  if (spec.chartType === 'bar') {
    if (breakdown.length === 0) {
      return <div className="py-10 text-center text-xs text-muted-foreground">{t('common.noData')}</div>;
    }
    return (
      <BarChart
        series={[
          {
            id: 'val',
            name: spec.series[0]?.event ?? 'Value',
            color: '#3b82f6',
            values: breakdown.map((r) => roundMetricValue(r.value)),
          },
        ]}
        categories={breakdown.map((r) => r.key)}
        label={spec.title}
        formatValue={formatMetricValue}
      />
    );
  }

  if (spec.chartType === 'table') {
    const total = breakdown.reduce((a, b) => a + b.value, 0) || 1;
    const cols: TableColumn<BreakdownRowDto>[] = [
      { key: 'key', header: spec.breakdown === 'none' ? 'Event' : t(DIM_LABEL_KEYS[spec.breakdown]), sortable: true },
      {
        key: 'value',
        header: 'Value',
        align: 'right',
        sortable: true,
        cell: (r) => <span className="font-mono text-xs tabular-nums">{formatMetricValue(r.value)}</span>,
      },
      {
        key: 'share',
        header: 'Share',
        align: 'right',
        cell: (r) => (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {((r.value / total) * 100).toFixed(1)}%
          </span>
        ),
      },
    ];
    return (
      <Table
        data={breakdown}
        columns={cols}
        getRowId={(r) => r.key}
        height={240}
        rowHeight={38}
      />
    );
  }

  // Line / Area / Stacked trend
  const sList = trend?.series ?? [];
  const basePts = sList[0]?.points ?? [];
  const bucket = coerceBucketForRange(spec.bucket, effectiveRange, Date.now(), timezone);
  const resolvedRange = buildDateRange(effectiveRange, Date.now(), timezone);
  const cats = bucketLabels(basePts, bucket, timezone, resolvedRange.end_ms - resolvedRange.start_ms);
  const series = sList.map((s, i) => {
    let running = 0;
    const values = s.points.map((p) => {
      if (spec.cumulative) {
        running += p.value;
        return roundMetricValue(running);
      }
      return roundMetricValue(p.value);
    });
    const matched = spec.series.find((item) => item.id === s.id);
    const label = s.breakdown_value
      ? s.breakdown_value
      : STUDIO_EVENTS.find((e) => e.id === matched?.event)?.label ?? s.id;
    return {
      id: `${s.id}_${s.breakdown_value ?? i}`,
      name: label,
      color: MONO_STEEL_PALETTE[i % MONO_STEEL_PALETTE.length],
      values,
    };
  });

  return (
    <LineChart
      series={series.length ? series : [{ id: 'empty', name: 'No data', color: '#3b82f6', values: [0] }]}
      categories={cats.length ? cats : ['—']}
      variant={spec.chartType === 'area' || spec.chartType === 'composition' ? 'area' : 'line'}
      curve="monotone"
      label={spec.title}
      formatValue={formatMetricValue}
    />
  );
}

// ---------------------------------------------------------------------------
// Dashboards Page (100% live persistence + public Share Links)
// ---------------------------------------------------------------------------

interface DashboardsPageProps {
  clientId: string;
  range: TimeRangeKey;
  refreshTick: number;
  dashboards: DashboardDto[];
  activeDashboardId: string;
  canWrite?: boolean;
  onSelectDashboard: (id: string) => void;
  onCreateDashboard: (name: string) => Promise<void>;
  onUpdateDashboard: (id: string, name: string, description: string) => Promise<void>;
  onDeleteDashboard: (id: string) => Promise<void>;
  onRemoveChart: (chartId: string) => Promise<void>;
  onUpdateChartSpec?: (chartId: string, spec: CustomChartSpec) => Promise<void>;
  onEditChart: (dashboardId: string, chart: ChartReportDto) => void;
  onNewChart: (dashboardId: string, group?: string) => void;
}

export function DashboardsPage({
  clientId,
  range,
  refreshTick,
  dashboards,
  activeDashboardId,
  canWrite = true,
  onSelectDashboard,
  onCreateDashboard,
  onUpdateDashboard,
  onDeleteDashboard,
  onRemoveChart,
  onUpdateChartSpec,
  onEditChart,
  onNewChart,
}: DashboardsPageProps) {
  const t = useT();
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [shareLinks, setShareLinks] = useState<ShareLinkDto[]>([]);
  const [sharing, setSharing] = useState(false);
  const [sharePassword, setSharePassword] = useState('');
  const [showShareForm, setShowShareForm] = useState(false);
  const [editingMeta, setEditingMeta] = useState(false);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');

  // OpenPanel-style Dashboard Chart Groups (persisted via chart query_spec.group;
  // emptyGroups holds newly created sections until their first chart is added).
  const [showNewGroup, setShowNewGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [emptyGroupsByDash, setEmptyGroupsByDash] = useState<Record<string, string[]>>({});
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null);
  const [renameGroupDraft, setRenameGroupDraft] = useState('');
  const [groupBusy, setGroupBusy] = useState(false);

  const active = useMemo(
    () => dashboards.find((d) => d.id === activeDashboardId) ?? dashboards[0] ?? null,
    [dashboards, activeDashboardId],
  );

  const chartEntries = useMemo(
    () => (active?.charts ?? []).map((rec) => ({ rec, spec: chartRecordToSpec(rec) })),
    [active],
  );

  const groupNames = useMemo(() => {
    const names: string[] = [];
    const seen = new Set<string>();
    for (const { spec } of chartEntries) {
      if (spec.group && !seen.has(spec.group)) {
        seen.add(spec.group);
        names.push(spec.group);
      }
    }
    const localEmpty = active ? emptyGroupsByDash[active.id] ?? [] : [];
    for (const g of localEmpty) {
      if (g && !seen.has(g)) {
        seen.add(g);
        names.push(g);
      }
    }
    return names;
  }, [chartEntries, active, emptyGroupsByDash]);

  const handleAddEmptyGroup = () => {
    const trimmed = newGroupName.trim();
    if (!trimmed || !active) return;
    setEmptyGroupsByDash((prev) => {
      const cur = prev[active.id] ?? [];
      if (cur.includes(trimmed)) return prev;
      return { ...prev, [active.id]: [...cur, trimmed] };
    });
    setNewGroupName('');
    setShowNewGroup(false);
  };

  const handleMoveChartToGroup = async (
    entry: { rec: ChartReportDto; spec: CustomChartSpec },
    nextGroup: string | undefined,
  ) => {
    if (!onUpdateChartSpec) return;
    setGroupBusy(true);
    try {
      await onUpdateChartSpec(entry.rec.id, { ...entry.spec, group: nextGroup });
    } finally {
      setGroupBusy(false);
    }
  };

  const handleRenameGroup = async (oldName: string) => {
    const nextName = renameGroupDraft.trim();
    if (!nextName || nextName === oldName || !active) {
      setRenamingGroup(null);
      return;
    }
    setGroupBusy(true);
    try {
      const affected = chartEntries.filter((e) => e.spec.group === oldName);
      if (onUpdateChartSpec && affected.length > 0) {
        await Promise.all(
          affected.map((e) => onUpdateChartSpec(e.rec.id, { ...e.spec, group: nextName })),
        );
      }
      setEmptyGroupsByDash((prev) => {
        const cur = prev[active.id] ?? [];
        const replaced = cur.map((g) => (g === oldName ? nextName : g));
        return { ...prev, [active.id]: Array.from(new Set(replaced)) };
      });
      setRenamingGroup(null);
    } finally {
      setGroupBusy(false);
    }
  };

  const handleDeleteGroup = async (groupName: string) => {
    if (!active) return;
    setGroupBusy(true);
    try {
      // Non-destructive: unassign charts from the deleted group so no charts are lost.
      const affected = chartEntries.filter((e) => e.spec.group === groupName);
      if (onUpdateChartSpec && affected.length > 0) {
        await Promise.all(
          affected.map((e) => onUpdateChartSpec(e.rec.id, { ...e.spec, group: undefined })),
        );
      }
      setEmptyGroupsByDash((prev) => ({
        ...prev,
        [active.id]: (prev[active.id] ?? []).filter((g) => g !== groupName),
      }));
    } finally {
      setGroupBusy(false);
    }
  };

  const loadShares = useCallback(async () => {
    if (!clientId) return;
    try {
      const res = await trackdockApi.listShares(clientId);
      setShareLinks(res.shares);
    } catch {
      // ignore
    }
  }, [clientId]);

  useEffect(() => {
    void loadShares();
  }, [loadShares]);

  const handleAddDashboard = async () => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    setCreating(true);
    try {
      await onCreateDashboard(trimmed);
      setNewName('');
    } finally {
      setCreating(false);
    }
  };

  const handleCreateShare = async () => {
    if (!clientId || !active || !canWrite) return;
    setSharing(true);
    try {
      await trackdockApi.createShare(clientId, active.id, sharePassword);
      setSharePassword('');
      setShowShareForm(false);
      await loadShares();
    } catch {
      // handled gracefully without unhandled rejection
    } finally {
      setSharing(false);
    }
  };

  const activeShare = active
    ? shareLinks.find((s) => s.dashboard_id === active.id)
    : undefined;
  const shareUrl = activeShare ? `${window.location.origin}/share/${activeShare.token}` : '';

  return (
    <div className="space-y-5">
      <Card size="compact">
        <CardContent className="flex flex-wrap items-center justify-between gap-3 py-1">
          <div className="flex flex-wrap items-center gap-2">
            {dashboards.map((d) => (
              <Button
                key={d.id}
                size="sm"
                variant={d.id === active?.id ? 'primary' : 'outline'}
                onClick={() => onSelectDashboard(d.id)}
              >
                <LayoutDashboard className="size-3.5" />
                {d.name}
                <span className="ml-1 font-mono text-[10px] opacity-75">({d.charts.length})</span>
              </Button>
            ))}
          </div>

          {canWrite && (
            <div className="flex items-center gap-2">
              <div className="w-48">
                <Input
                  value={newName}
                  onChange={setNewName}
                  placeholder={t('dashboards.newPlaceholder')}
                />
              </div>
              <Button size="sm" variant="outline" disabled={creating || !newName.trim()} onClick={handleAddDashboard}>
                <Plus className="size-3.5" />
                {t('common.create')}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {active ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            {editingMeta ? (
              <div className="flex flex-wrap items-center gap-2">
                <div className="w-48">
                  <Input value={editName} onChange={setEditName} placeholder={t('dashboards.namePlaceholder')} />
                </div>
                <div className="w-64">
                  <Input value={editDesc} onChange={setEditDesc} placeholder={t('dashboards.descPlaceholder')} />
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={async () => {
                    if (!editName.trim()) return;
                    await onUpdateDashboard(active.id, editName.trim(), editDesc.trim());
                    setEditingMeta(false);
                  }}
                >
                  {t('common.save')}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setEditingMeta(false)}>
                  {t('common.cancel')}
                </Button>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <div>
                  <h2 className="text-base font-semibold tracking-tight">{active.name}</h2>
                  <p className="text-xs text-muted-foreground">
                    {active.description || 'Custom persisted analytics dashboard'}
                  </p>
                </div>
                {canWrite && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setEditName(active.name);
                      setEditDesc(active.description);
                      setEditingMeta(true);
                    }}
                  >
                    <Pencil className="size-3.5 text-muted-foreground" />
                  </Button>
                )}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {activeShare ? (
                <div className="flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-xs">
                  <Link2 className="size-3.5 text-blue-500" />
                  <a
                    href={shareUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="max-w-52 truncate font-mono text-[11px] hover:underline"
                  >
                    {shareUrl}
                  </a>
                  <CopyButton value={shareUrl} />
                </div>
              ) : canWrite ? (
                <Button size="sm" variant="outline" onClick={() => setShowShareForm((v) => !v)}>
                  <Link2 className="size-3.5" />
                  {t('dashboards.share')}
                </Button>
              ) : null}
              {canWrite && (
                <>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setShowNewGroup((v) => !v)}
                  >
                    <FolderPlus className="size-3.5" />
                    {t('dashboards.newGroup')}
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => onNewChart(active.id)}>
                    <Plus className="size-3.5" />
                    {t('dashboards.newChart')}
                  </Button>
                  {dashboards.length > 1 && (
                    <DeleteButton
                      onDelete={() => onDeleteDashboard(active.id)}
                      labels={{ delete: t('common.delete'), confirm: t('common.confirm') }}
                    />
                  )}
                </>
              )}
            </div>
          </div>

          {canWrite && showNewGroup && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs">
              <Folder className="size-3.5 text-blue-400" />
              <div className="w-56">
                <Input
                  size="xs"
                  value={newGroupName}
                  onChange={setNewGroupName}
                  placeholder={t('dashboards.groupNamePlaceholder')}
                />
              </div>
              <Button
                size="sm"
                variant="primary"
                className="h-7 text-xs"
                disabled={!newGroupName.trim()}
                onClick={handleAddEmptyGroup}
              >
                {t('dashboards.createGroup')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="h-7 text-xs"
                onClick={() => {
                  setShowNewGroup(false);
                  setNewGroupName('');
                }}
              >
                {t('common.cancel')}
              </Button>
            </div>
          )}

          {canWrite && showShareForm && !activeShare && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs">
              <div className="w-full break-words">
                <p>{t('share.dashboardFields')}</p>
                <p className="text-muted-foreground">
                  {active.name} · {active.description} · {active.charts.map(chart => chart.name + ' (' + chart.chart_type + ')').join(', ')}
                </p>
              </div>
              <Link2 className="size-3.5 text-muted-foreground" />
              <div className="w-52">
                <Input
                  value={sharePassword}
                  onChange={setSharePassword}
                  placeholder={t('share.passwordPlaceholder')}
                  aria-label={t('share.passwordPlaceholder')}
                />
              </div>
              <Button size="sm" variant="primary" disabled={sharing} onClick={handleCreateShare}>
                Generate Link (7d)
              </Button>
            </div>
          )}

          {active.charts.length === 0 && groupNames.length === 0 ? (
            <Card size="compact">
              <CardContent className="flex flex-col items-center justify-center gap-3 py-14 text-center">
                <SlidersHorizontal className="size-7 text-muted-foreground" />
                <div className="text-sm font-medium">
                  {t('dashboards.noChartsTitle')}
                </div>
                <p className="max-w-sm text-xs text-muted-foreground">
                  {t('dashboards.empty')}
                </p>
                {canWrite && (
                  <div className="flex items-center gap-2">
                    <Button size="sm" variant="outline" onClick={() => setShowNewGroup(true)}>
                      <FolderPlus className="size-3.5" />
                      {t('dashboards.newGroup')}
                    </Button>
                    <Button size="sm" variant="primary" onClick={() => onNewChart(active.id)}>
                      <Plus className="size-3.5" />
                      {t('dashboards.newChart')}
                    </Button>
                  </div>
                )}
              </CardContent>
            </Card>
          ) : (() => {
            const renderChartCard = (entry: { rec: ChartReportDto; spec: CustomChartSpec }) => {
              const { rec, spec } = entry;
              return (
                <Card
                  key={rec.id}
                  size="compact"
                  className={cn(spec.span === 2 && 'lg:col-span-2')}
                >
                  <CardHeader>
                    <CardTitle className="text-sm">{spec.title}</CardTitle>
                    <CardDescription className="font-mono text-[11px]">
                      {spec.chartType} · {range}
                      {spec.breakdown !== 'none' ? ` · breakdown: ${spec.breakdown}` : ''}
                    </CardDescription>
                    {canWrite && (
                      <CardAction>
                        <div className="flex items-center gap-1">
                          {onUpdateChartSpec && groupNames.length > 0 && (
                            <DropdownMenu>
                              <DropdownMenuTrigger>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={groupBusy}
                                  title={t('dashboards.moveToGroup')}
                                >
                                  <FolderInput className="size-3.5 text-muted-foreground" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end" className="w-48">
                                <DropdownMenuLabel>
                                  {t('dashboards.moveToGroup')}
                                </DropdownMenuLabel>
                                <MenuChoices items={groupNames} fields={(name) => [name]}>
                                  {(gName) => (
                                    <DropdownMenuItem
                                      key={gName}
                                      textValue={gName}
                                      onSelect={() => void handleMoveChartToGroup(entry, gName)}
                                    >
                                      <Folder className="size-3.5 text-muted-foreground" />
                                      <span className="truncate">{gName}</span>
                                      {spec.group === gName && (
                                        <Check className="ml-auto size-3.5 text-blue-400" />
                                      )}
                                    </DropdownMenuItem>
                                  )}
                                </MenuChoices>
                                {spec.group && (
                                  <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                      onSelect={() => void handleMoveChartToGroup(entry, undefined)}
                                    >
                                      <X className="size-3.5 text-muted-foreground" />
                                      <span>{t('dashboards.removeFromGroup')}</span>
                                    </DropdownMenuItem>
                                  </>
                                )}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => onEditChart(active.id, rec)}
                          >
                            <Pencil className="size-3.5 text-muted-foreground" />
                          </Button>
                          <DeleteButton
                            onDelete={() => onRemoveChart(rec.id)}
                            labels={{ delete: t('dashboards.removeChart'), confirm: t('common.confirm') }}
                          />
                        </div>
                      </CardAction>
                    )}
                  </CardHeader>
                  <CardContent>
                    <LiveChartRenderer
                      clientId={clientId}
                      spec={spec}
                      rangeOverride={range}
                      refreshTick={refreshTick}
                      lazy
                    />
                  </CardContent>
                </Card>
              );
            };

            if (groupNames.length === 0) {
              return <div className="grid gap-4 lg:grid-cols-2">{chartEntries.map(renderChartCard)}</div>;
            }

            const ungrouped = chartEntries.filter((e) => !e.spec.group);
            const sections: Array<{ key: string; name: string; isUngrouped: boolean; items: typeof chartEntries }> = [
              ...groupNames.map((gName) => ({
                key: `g:${gName}`,
                name: gName,
                isUngrouped: false,
                items: chartEntries.filter((e) => e.spec.group === gName),
              })),
              ...(ungrouped.length > 0
                ? [
                    {
                      key: '__ungrouped__',
                      name: t('dashboards.ungrouped'),
                      isUngrouped: true,
                      items: ungrouped,
                    },
                  ]
                : []),
            ];

            return (
              <div className="space-y-5">
                {sections.map((section) => {
                  const collapsed = Boolean(collapsedGroups[section.key]);
                  const isRenaming = !section.isUngrouped && renamingGroup === section.name;
                  return (
                    <div
                      key={section.key}
                      className="rounded-2xl border border-border/80 bg-card"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              setCollapsedGroups((prev) => ({
                                ...prev,
                                [section.key]: !prev[section.key],
                              }))
                            }
                            className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-foreground hover:text-blue-400"
                          >
                            {collapsed ? (
                              <ChevronRight className="size-3.5 text-muted-foreground" />
                            ) : (
                              <ChevronDown className="size-3.5 text-muted-foreground" />
                            )}
                            <Folder
                              className={cn(
                                'size-3.5',
                                section.isUngrouped ? 'text-muted-foreground' : 'text-blue-400',
                              )}
                            />
                            {!isRenaming && <span className="truncate">{section.name}</span>}
                          </button>

                          {isRenaming ? (
                            <div className="flex items-center gap-1.5">
                              <div className="w-44">
                                <Input
                                  size="xs"
                                  value={renameGroupDraft}
                                  onChange={setRenameGroupDraft}
                                  placeholder={t('dashboards.newGroupNamePlaceholder')}
                                />
                              </div>
                              <Button
                                size="sm"
                                variant="primary"
                                className="h-7 px-2 text-xs"
                                disabled={groupBusy || !renameGroupDraft.trim()}
                                onClick={() => void handleRenameGroup(section.name)}
                              >
                                {t('common.save')}
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 px-2 text-xs"
                                onClick={() => setRenamingGroup(null)}
                              >
                                {t('common.cancel')}
                              </Button>
                            </div>
                          ) : (
                            <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
                              {section.items.length}
                            </span>
                          )}
                        </div>

                        {canWrite && !section.isUngrouped && !isRenaming && (
                          <div className="flex items-center gap-1">
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 px-2 text-[11px] text-blue-400"
                              onClick={() => onNewChart(active.id, section.name)}
                            >
                              <Plus className="size-3" />
                              {t('dashboards.addChartShort')}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 w-7 p-0 text-muted-foreground"
                              title={t('dashboards.renameGroup')}
                              onClick={() => {
                                setRenamingGroup(section.name);
                                setRenameGroupDraft(section.name);
                              }}
                            >
                              <Pencil className="size-3" />
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-7 w-7 p-0 text-muted-foreground hover:text-rose-400"
                              disabled={groupBusy}
                              title={t('dashboards.removeGroupKeepCharts')}
                              onClick={() => void handleDeleteGroup(section.name)}
                            >
                              <X className="size-3.5" />
                            </Button>
                          </div>
                        )}
                      </div>

                      {!collapsed && (
                        <div className="p-3.5">
                          {section.items.length === 0 ? (
                            <div className="flex flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border/70 py-8 text-center text-xs text-muted-foreground">
                              <span>
                                {t('dashboards.emptyGroup', { name: section.name })}
                              </span>
                              {canWrite && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-7 text-xs"
                                  onClick={() => onNewChart(active.id, section.name)}
                                >
                                  <Plus className="size-3" />
                                  {t('dashboards.addChartToGroup')}
                                </Button>
                              )}
                            </div>
                          ) : (
                            <div className="grid gap-4 lg:grid-cols-2">
                              {section.items.map(renderChartCard)}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })()}
        </>
      ) : (
        <Card size="compact">
          <CardContent className="py-12 text-center text-xs text-muted-foreground">
            Create your first dashboard above to start pinning live custom charts.
          </CardContent>
        </Card>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Chart Studio Page (Live OpenPanel-style Insight Builder)
// ---------------------------------------------------------------------------

interface ChartStudioPageProps {
  clientId: string;
  projectType?: ProjectType;
  dashboards: DashboardDto[];
  defaultDashboardId: string;
  defaultGroup?: string;
  canWrite?: boolean;
  editingChart?: { chartId: string; dashboardId: string; spec: CustomChartSpec } | null;
  onCancelEdit?: () => void;
  onSaveChart: (dashboardId: string, spec: CustomChartSpec) => Promise<void>;
  onUpdateChart?: (chartId: string, spec: CustomChartSpec) => Promise<void>;
}

const CHART_TYPE_OPTIONS: Array<{
  key: CustomChartType;
  labelKey: MessageKey;
  descKey: MessageKey;
  icon: React.ReactNode;
}> = [
  { key: 'line', labelKey: 'studio.chartType.line', descKey: 'studio.chartDesc.line', icon: <TrendingUp className="size-3.5" /> },
  { key: 'area', labelKey: 'studio.chartType.area', descKey: 'studio.chartDesc.area', icon: <Layers className="size-3.5" /> },
  { key: 'bar', labelKey: 'studio.chartType.bar', descKey: 'studio.chartDesc.bar', icon: <BarChart3 className="size-3.5" /> },
  { key: 'donut', labelKey: 'studio.chartType.donut', descKey: 'studio.chartDesc.donut', icon: <PieChart className="size-3.5" /> },
  { key: 'funnel', labelKey: 'studio.chartType.funnel', descKey: 'studio.chartDesc.funnel', icon: <Filter className="size-3.5" /> },
  { key: 'retention', labelKey: 'studio.chartType.retention', descKey: 'studio.chartDesc.retention', icon: <Repeat className="size-3.5" /> },
  { key: 'metric', labelKey: 'studio.chartType.metric', descKey: 'studio.chartDesc.metric', icon: <Hash className="size-3.5" /> },
  { key: 'table', labelKey: 'studio.chartType.table', descKey: 'studio.chartDesc.table', icon: <Table2 className="size-3.5" /> },
];

const AGG_LABEL_KEYS: Record<CustomAggKey, MessageKey> = {
  count: 'studio.agg.count',
  unique_users: 'studio.agg.unique_users',
  unique_sessions: 'studio.agg.unique_sessions',
  events_per_user: 'studio.agg.events_per_user',
  sum: 'studio.agg.sum',
  avg: 'studio.agg.avg',
  p95: 'studio.agg.p95',
};

const DIM_LABEL_KEYS: Record<CustomBreakdownKey, MessageKey> = {
  none: 'studio.dim.none',
  ai_engine: 'studio.dim.ai_engine',
  channel: 'studio.dim.channel',
  referrer: 'studio.dim.referrer',
  utm_source: 'studio.dim.utm_source',
  utm_medium: 'studio.dim.utm_medium',
  utm_campaign: 'studio.dim.utm_campaign',
  name: 'studio.dim.name',
  path: 'studio.dim.path',
  origin: 'studio.dim.origin',
  source: 'studio.dim.source',
  profile_id: 'studio.dim.profile_id',
  country: 'studio.dim.country',
  region: 'studio.dim.region',
  city: 'studio.dim.city',
  network_provider: 'network.provider',
  asn: 'network.asn',
  device: 'studio.dim.device',
  os: 'studio.dim.os',
  browser: 'studio.dim.browser',
  'props.app_version': 'studio.dim.props.app_version',
  'props.device_model': 'studio.dim.props.device_model',
  'props.plan': 'studio.dim.props.plan',
  'props.seats': 'studio.dim.props.seats',
  'props.llm_model': 'studio.dim.props.llm_model',
};

const DIM_PLACEHOLDER_HINTS: Partial<Record<Exclude<CustomBreakdownKey, 'none'>, string>> = {
  country: 'US, CN, DE, JP...',
  channel: 'ai_search, direct, organic_search...',
  ai_engine: 'chatgpt, perplexity, claude...',
  name: 'api_request, signup_completed, $revenue...',
  source: 'web, desktop, mobile, server...',
  profile_id: 'user_123, org_acme...',
  browser: 'Chrome, Safari, Electron, Tauri...',
  os: 'macOS, Windows, iOS, Android, Linux...',
  path: '/pricing, /docs, /v1/orders...',
  'props.app_version': '2.4.0, 2.3.1...',
  'props.device_model': 'iPhone 16 Pro, Pixel 9...',
  'props.plan': 'pro, enterprise, free...',
};

function quickDimLabelKey(key: string, projectType: ProjectType): MessageKey {
  if (key === 'path') {
    if (projectType === 'app') return 'studio.quickDim.screen';
    if (projectType === 'backend') return 'studio.quickDim.endpoint';
    return 'studio.quickDim.path';
  }
  switch (key) {
    case 'name':
      return 'studio.quickDim.event';
    case 'profile_id':
      return 'studio.quickDim.profile';
    case 'props.app_version':
      return 'studio.quickDim.appVersion';
    case 'props.device_model':
      return 'studio.quickDim.deviceModel';
    case 'os':
      return 'studio.quickDim.os';
    case 'channel':
      return 'studio.quickDim.channel';
    case 'browser':
      return 'studio.quickDim.browser';
    case 'source':
      return 'studio.quickDim.source';
    default:
      return 'studio.quickDim.country';
  }
}

export function ChartStudioPage({
  clientId,
  projectType = 'web',
  dashboards,
  defaultDashboardId,
  defaultGroup,
  canWrite = true,
  editingChart,
  onCancelEdit,
  onSaveChart,
  onUpdateChart,
}: ChartStudioPageProps) {
  const timezone = useProjectTimezone();
  const { t, locale } = useAppI18n();
  const normalizedType = normalizeProjectType(projectType);
  const profile = useMemo(() => getProjectProfile(normalizedType), [normalizedType]);
  const templates = profile.studio.templates;
  const defaultTemplate = templates[0];
  const { options: allEventOptions } = useProjectEvents(clientId, true);
  const { options: stepEventOptions, observedNames } = useProjectEvents(clientId, false);
  const [title, setTitle] = useState(
    editingChart?.spec.title ?? t(profile.studio.defaultTitleKey as MessageKey),
  );
  const [chartType, setChartType] = useState<CustomChartType>(
    editingChart?.spec.chartType ?? defaultTemplate.patch.chartType ?? 'line',
  );
  const [series, setSeries] = useState<StudioSeriesItem[]>(
    editingChart?.spec.series ??
      (defaultTemplate.patch.series as StudioSeriesItem[] | undefined) ?? [
        { id: 's1', event: 'screen_view', agg: 'unique_users' },
        { id: 's2', event: 'signup_completed', agg: 'unique_users' },
      ],
  );
  const [filters, setFilters] = useState<StudioFilterRule[]>(editingChart?.spec.filters ?? []);
  const [breakdown, setBreakdown] = useState<CustomBreakdownKey>(
    editingChart?.spec.breakdown ??
      ((defaultTemplate.patch.breakdown as CustomBreakdownKey | undefined) ?? 'none'),
  );
  const [range, setRange] = useState<StudioRangeKey>(editingChart?.spec.range ?? '7d');
  const [bucket, setBucket] = useState<StudioBucketKey>(editingChart?.spec.bucket ?? 'day');
  const [cumulative, setCumulative] = useState(editingChart?.spec.cumulative ?? false);
  const [funnelSteps, setFunnelSteps] = useState<CustomEventKey[]>(
    editingChart?.spec.funnelSteps ??
      (normalizedType === 'app'
        ? ['app_launch', 'screen_view', 'signup_completed']
        : normalizedType === 'backend'
          ? ['signup_completed', '$revenue']
          : ['screen_view', 'pricing_viewed', 'signup_completed']),
  );
  const [funnelStepSpecs, setFunnelStepSpecs] = useState<PinnedFunnelStepSpec[] | undefined>(
    editingChart?.spec.funnelStepSpecs,
  );
  const [funnelWindow, setFunnelWindow] = useState<'1h' | '24h' | '7d' | '30d'>(
    editingChart?.spec.funnelWindow ?? '7d',
  );
  const [funnelOrder, setFunnelOrder] = useState<'loose' | 'strict'>(
    editingChart?.spec.funnelOrder ?? 'loose',
  );
  const [retentionPeriod, setRetentionPeriod] = useState<'day' | 'week' | 'month'>(
    editingChart?.spec.retentionPeriod ?? 'day',
  );
  const [retentionReturnEvent, setRetentionReturnEvent] = useState<CustomEventKey | null>(
    editingChart?.spec.retentionReturnEvent ?? null,
  );
  const [retentionPeriods, setRetentionPeriods] = useState<number>(
    editingChart?.spec.retentionPeriods ?? 7,
  );
  const [span, setSpan] = useState<1 | 2>(editingChart?.spec.span ?? 2);
  const [group, setGroup] = useState<string>(editingChart?.spec.group ?? defaultGroup ?? '');
  const [targetDashboardId, setTargetDashboardId] = useState<string>(
    editingChart?.dashboardId || defaultDashboardId || dashboards[0]?.id || '',
  );
  const [activeTemplateId, setActiveTemplateId] = useState<string | null>(
    editingChart ? null : defaultTemplate.id,
  );
  const [showJson, setShowJson] = useState(false);
  const [saving, setSaving] = useState(false);

  // Reset new-chart builder defaults when switching between projects of different types.
  useEffect(() => {
    if (editingChart) return;
    const tpl = profile.studio.templates[0];
    setActiveTemplateId(tpl.id);
    setTitle(t(tpl.labelKey as MessageKey));
    setChartType(tpl.patch.chartType ?? 'line');
    setSeries((tpl.patch.series as StudioSeriesItem[] | undefined) ?? []);
    setFilters([]);
    setBreakdown((tpl.patch.breakdown as CustomBreakdownKey | undefined) ?? 'none');
    setRange(tpl.patch.range ?? '7d');
    setBucket(tpl.patch.bucket ?? 'day');
    setCumulative(tpl.patch.cumulative ?? false);
  }, [clientId, profile, editingChart, t]);

  useEffect(() => {
    if (!editingChart && defaultGroup !== undefined) {
      setGroup(defaultGroup);
    }
  }, [defaultGroup, editingChart]);

  useEffect(() => {
    if (!editingChart) return;
    setActiveTemplateId(null);
    setTitle(editingChart.spec.title);
    setChartType(editingChart.spec.chartType);
    setSeries(editingChart.spec.series);
    setFilters(editingChart.spec.filters);
    setBreakdown(editingChart.spec.breakdown);
    setRange(editingChart.spec.range);
    setBucket(editingChart.spec.bucket);
    setCumulative(editingChart.spec.cumulative);
    setFunnelSteps(editingChart.spec.funnelSteps);
    setFunnelStepSpecs(editingChart.spec.funnelStepSpecs);
    setFunnelWindow(editingChart.spec.funnelWindow);
    setFunnelOrder(editingChart.spec.funnelOrder);
    setRetentionPeriod(editingChart.spec.retentionPeriod);
    setRetentionReturnEvent(editingChart.spec.retentionReturnEvent ?? null);
    setRetentionPeriods(editingChart.spec.retentionPeriods ?? 7);
    setSpan(editingChart.spec.span);
    setGroup(editingChart.spec.group ?? '');
    setTargetDashboardId(editingChart.dashboardId);
  }, [editingChart]);

  const existingDashboardGroups = useMemo(() => {
    const destId = editingChart?.dashboardId || targetDashboardId || dashboards[0]?.id;
    const dash = dashboards.find((d) => d.id === destId);
    if (!dash) return [];
    const seen = new Set<string>();
    const list: string[] = [];
    for (const c of dash.charts) {
      const g = chartRecordToSpec(c).group;
      if (g && !seen.has(g)) {
        seen.add(g);
        list.push(g);
      }
    }
    return list;
  }, [dashboards, targetDashboardId, editingChart]);

  useEffect(() => {
    if (editingChart) return;
    const exists = dashboards.some((d) => d.id === targetDashboardId);
    if (!exists) {
      setTargetDashboardId(dashboards[0]?.id ?? '');
    }
  }, [dashboards, targetDashboardId, editingChart]);

  const isTrendType = chartType === 'line' || chartType === 'area' || chartType === 'composition';
  const isBreakdownType = chartType === 'bar' || chartType === 'donut' || chartType === 'table';
  const supportsBreakdown = isTrendType || isBreakdownType;

  // Automatically select a meaningful default breakdown when switching to bar/donut/table
  // so users immediately see a useful chart instead of an ambiguous flat single bar.
  const handleSelectChartType = (nextType: CustomChartType) => {
    setActiveTemplateId(null);
    setChartType(nextType);
    if ((nextType === 'bar' || nextType === 'donut' || nextType === 'table') && breakdown === 'none') {
      setBreakdown(profile.studio.defaultBreakdown as CustomBreakdownKey);
    }
    if ((nextType === 'funnel' || nextType === 'retention' || nextType === 'metric') && breakdown !== 'none') {
      setBreakdown('none');
    }
  };

  const applyTemplate = (tpl: StudioProfileTemplate) => {
    const p = tpl.patch;
    setActiveTemplateId(tpl.id);
    setTitle(t(tpl.labelKey as MessageKey));
    if (p.chartType) setChartType(p.chartType);
    if (p.series) {
      // Backend retention templates avoid hardcoding `screen_view`; resolve `$all` to the project's
      // top observed event so retention queries execute against real backend traffic.
      if (p.chartType === 'retention' && p.series[0]?.event === '$all') {
        const topEvent =
          observedNames.find((n) => n !== 'screen_view') ??
          stepEventOptions.find((o) => o.value !== 'screen_view')?.value ??
          stepEventOptions[0]?.value ??
          'signup_completed';
        setSeries([{ ...p.series[0], event: topEvent }]);
      } else {
        setSeries(p.series as StudioSeriesItem[]);
      }
    }
    if (p.filters) setFilters(p.filters as StudioFilterRule[]);
    if (p.breakdown !== undefined) setBreakdown(p.breakdown as CustomBreakdownKey);
    if (p.range) setRange(p.range);
    if (p.bucket) setBucket(p.bucket);
    if (p.cumulative !== undefined) setCumulative(p.cumulative);
    if (p.funnelSteps) {
      setFunnelSteps(p.funnelSteps);
      setFunnelStepSpecs(undefined);
    }
    if (p.funnelWindow) setFunnelWindow(p.funnelWindow);
    if (p.funnelOrder) setFunnelOrder(p.funnelOrder);
    if (p.retentionPeriod) setRetentionPeriod(p.retentionPeriod);
    if (p.retentionReturnEvent !== undefined) setRetentionReturnEvent(p.retentionReturnEvent);
  };

  const spec = useMemo<CustomChartSpec>(
    () => ({
      id: 'preview',
      title: title.trim() || t('studio.untitled'),
      chartType,
      series: isBreakdownType || chartType === 'metric' || chartType === 'retention' ? series.slice(0, 1) : series,
      filters,
      breakdown: supportsBreakdown ? breakdown : 'none',
      range,
      bucket,
      cumulative: isTrendType ? cumulative : false,
      comparePrevious: true,
      funnelSteps,
      funnelStepSpecs:
        funnelStepSpecs && funnelStepSpecs.length === funnelSteps.length
          ? funnelStepSpecs
          : undefined,
      funnelWindow,
      funnelOrder,
      retentionPeriod,
      retentionReturnEvent,
      retentionPeriods: chartType === 'retention' ? retentionPeriods : undefined,
      span,
      group: group.trim() || undefined,
    }),
    [
      title,
      t,
      chartType,
      series,
      isBreakdownType,
      supportsBreakdown,
      isTrendType,
      filters,
      breakdown,
      range,
      bucket,
      cumulative,
      funnelSteps,
      funnelStepSpecs,
      funnelWindow,
      funnelOrder,
      retentionPeriod,
      retentionReturnEvent,
      retentionPeriods,
      span,
      group,
    ],
  );

  const handleSave = async () => {
    setSaving(true);
    try {
      if (editingChart && onUpdateChart) {
        await onUpdateChart(editingChart.chartId, spec);
      } else {
        const dest = targetDashboardId || dashboards[0]?.id;
        if (!dest) return;
        await onSaveChart(dest, spec);
      }
    } finally {
      setSaving(false);
    }
  };

  const addSeries = () => {
    if (series.length >= 4) return;
    setActiveTemplateId(null);
    setSeries((prev) => [
      ...prev,
      { id: `s${Date.now()}`, event: '$revenue', agg: 'count' },
    ]);
  };

  const updateSeries = (id: string, patch: Partial<StudioSeriesItem>) => {
    setActiveTemplateId(null);
    setSeries((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  };

  const addFilter = () => {
    setActiveTemplateId(null);
    setFilters((prev) => [
      ...prev,
      { id: `f${Date.now()}`, field: 'country', op: 'eq', value: '' },
    ]);
  };

  const updateFilter = (id: string, patch: Partial<StudioFilterRule>) => {
    setActiveTemplateId(null);
    setFilters((prev) => prev.map((f) => (f.id === id ? { ...f, ...patch } : f)));
  };

  const aggLabel = useCallback((id: CustomAggKey) => t(AGG_LABEL_KEYS[id]), [t]);

  const dimLabel = useCallback((id: CustomBreakdownKey) => t(DIM_LABEL_KEYS[id]), [t]);

  // Human-readable plain-language summary of the active query so users immediately verify intent.
  const naturalSummary = useMemo(() => {
    const rLabel = formatTimeRangeLabel(range, t, locale, timezone);
    if (chartType === 'funnel') {
      return t('studio.summary.funnel', {
        range: rLabel,
        steps: funnelSteps.join(' → '),
        window: funnelWindow,
      });
    }
    if (chartType === 'retention') {
      const startEv = series[0]?.event ?? 'screen_view';
      const resolvedRet = resolveRetentionReturnEvent(startEv, retentionReturnEvent);
      const retEv = resolvedRet ?? t('retention.anyEvent');
      const pLabel =
        retentionPeriod === 'day'
          ? t('studio.period.day')
          : retentionPeriod === 'week'
            ? t('studio.period.week')
            : t('studio.period.month');
      return t('studio.summary.retention', {
        range: rLabel,
        start: startEv,
        ret: retEv,
        period: pLabel,
      });
    }
    const shownSeries = isBreakdownType || chartType === 'metric' ? series.slice(0, 1) : series;
    const metricText = shownSeries
      .map((s) => t('studio.summary.metricItem', { event: s.event, agg: aggLabel(s.agg) }))
      .join(t('studio.summary.andJoin'));
    const bdText =
      supportsBreakdown && breakdown !== 'none'
        ? t('studio.summary.groupedBy', { dim: dimLabel(breakdown) })
        : '';
    const filterText =
      filters.length > 0 ? t('studio.summary.filtersCount', { count: filters.length }) : '';
    return `${rLabel} · ${metricText}${bdText}${filterText}`;
  }, [
    range,
    chartType,
    funnelSteps,
    funnelWindow,
    series,
    retentionReturnEvent,
    retentionPeriod,
    isBreakdownType,
    supportsBreakdown,
    breakdown,
    filters.length,
    t,
    locale,
    timezone,
    aggLabel,
    dimLabel,
  ]);

  const displayedSeries = isBreakdownType || chartType === 'metric' ? series.slice(0, 1) : series;
  const dimensionOptions = useMemo(
    () => [
      {
        value: 'none',
        label: isBreakdownType ? t('studio.dim.eventNameDefault') : t('studio.dim.none'),
      },
      ...DIMENSION_GROUPS.flatMap((g) =>
        g.items
          .filter(
            (dim) =>
              !profile.studio.hiddenDimensions.includes(dim.id) || dim.id === breakdown,
          )
          .map((dim) => ({
            value: dim.id,
            label:
              dim.id === 'path' && normalizedType === 'app'
                ? t('overview.filter.field.screen')
                : dim.id === 'path' && normalizedType === 'backend'
                  ? t('overview.filter.field.endpoint')
                  : dimLabel(dim.id),
          })),
      ),
    ],
    [isBreakdownType, t, dimLabel, profile.studio.hiddenDimensions, breakdown, normalizedType],
  );

  return (
    <div className="min-h-full">
      {/* Clean Single-Row Sticky Header */}
      <PageStickyHeader className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <SidebarToggle />
            <div className="w-full max-w-xs">
              <Input
                size="xs"
                value={title}
                onChange={setTitle}
                placeholder={t('studio.titlePlaceholder')}
              />
            </div>
            <AnimatedBadge status="success" size="sm" showIcon={false}>
              {t('common.live')}
            </AnimatedBadge>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <DateRangePicker
              value={range}
              onChange={(next) => {
                setRange(next);
                setBucket((prev) => coerceBucketForRange(prev, next, Date.now(), timezone));
              }}
              align="end"
              className="shrink-0"
            />

            {!editingChart && dashboards.length > 0 && (
              <BeSelect
                value={targetDashboardId}
                onValueChange={setTargetDashboardId}
                className="w-36"
                triggerClassName="h-8 text-xs"
                options={dashboards.map((d) => ({
                  value: d.id,
                  label: d.name,
                }))}
                placeholder={t('studio.selectDashboard')}
              />
            )}

            {canWrite && (
              <Button
                size="sm"
                variant="primary"
                className="h-8 text-xs"
                disabled={saving || dashboards.length === 0}
                onClick={handleSave}
              >
                <Check className="size-3.5" />
                {saving
                  ? t('common.saving')
                  : editingChart
                    ? t('studio.updateChart')
                    : t('studio.saveToDashboard')}
              </Button>
            )}
            {editingChart && onCancelEdit && (
              <Button size="sm" variant="ghost" className="h-8 text-xs" onClick={onCancelEdit}>
                {t('common.cancel')}
              </Button>
            )}
          </div>
        </div>

        {/* One-Click Quick-Start Presets */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 pr-1 text-[11px] font-medium text-muted-foreground">
            <Sparkles className="size-3 text-blue-400" />
            {t('studio.quickStart')}
          </span>
          {templates.map((tpl) => {
            const active = activeTemplateId === tpl.id;
            return (
              <button
                key={tpl.id}
                type="button"
                onClick={() => applyTemplate(tpl)}
                className={cn(
                  'cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors',
                  active
                    ? 'border-blue-500/50 bg-blue-500/15 text-blue-400'
                    : 'border-border/70 bg-muted/20 text-muted-foreground hover:border-border hover:text-foreground',
                )}
              >
                {t(tpl.labelKey as MessageKey)}
              </button>
            );
          })}
        </div>
      </PageStickyHeader>

      {/* Split Guided Workspace: Left Step-by-Step Builder + Right Sticky Live Preview */}
      <div className="grid items-start gap-4 p-4 lg:grid-cols-[360px_minmax(0,1fr)]">
        {/* LEFT: Guided Stepped Query Builder */}
        <div className="space-y-3 rounded-lg border border-border/80 bg-card p-3.5 text-xs">
          {/* Step 1: Chart Visualization Type */}
          <section className="space-y-2">
            <div className="flex items-center gap-2">
              <span className="inline-flex size-4 items-center justify-center rounded-full bg-blue-500/15 font-mono text-[10px] font-semibold text-blue-400">
                1
              </span>
              <span className="font-semibold text-foreground">
                {t('studio.step.chartType')}
              </span>
            </div>
            <div className="grid grid-cols-4 gap-1.5">
              {CHART_TYPE_OPTIONS.map((opt) => {
                const selected = chartType === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    title={t(opt.descKey)}
                    onClick={() => handleSelectChartType(opt.key)}
                    className={cn(
                      'flex cursor-pointer flex-col items-center justify-center gap-1 rounded-md border px-1.5 py-2 text-[11px] font-medium transition-colors',
                      selected
                        ? 'border-blue-500/60 bg-blue-500/12 text-foreground shadow-xs'
                        : 'border-border/60 bg-muted/15 text-muted-foreground hover:border-border hover:bg-muted/35 hover:text-foreground',
                    )}
                  >
                    <span className={selected ? 'text-blue-400' : 'text-muted-foreground'}>
                      {opt.icon}
                    </span>
                    <span className="truncate">{t(opt.labelKey)}</span>
                  </button>
                );
              })}
            </div>
          </section>

          <div className="border-t border-border/60" />

          {/* Step 2: What to Measure (Adapts cleanly to Trend / Breakdown / Funnel / Retention / KPI) */}
          <section className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="inline-flex size-4 items-center justify-center rounded-full bg-blue-500/15 font-mono text-[10px] font-semibold text-blue-400">
                  2
                </span>
                <span className="font-semibold text-foreground">
                  {chartType === 'funnel'
                    ? t('studio.step.funnelSteps')
                    : chartType === 'retention'
                      ? t('studio.step.cohortEvents')
                      : t('studio.step.metric')}
                </span>
              </div>
              {chartType === 'funnel' && funnelSteps.length < 6 && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11px] text-blue-400"
                  onClick={() => {
                    setActiveTemplateId(null);
                    setFunnelSteps((p) => [...p, 'signup_completed']);
                    setFunnelStepSpecs((prev) =>
                      prev
                        ? [...prev, { label: 'signup_completed', event_name: 'signup_completed', filters: [] }]
                        : prev,
                    );
                  }}
                >
                  <Plus className="size-3" />
                  {t('studio.addStep')}
                </Button>
              )}
              {isTrendType && series.length < 4 && (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-[11px] text-blue-400"
                  onClick={addSeries}
                >
                  <Plus className="size-3" />
                  {t('studio.addMetric')}
                </Button>
              )}
            </div>

            {chartType === 'funnel' ? (
              <div className="space-y-2">
                {funnelSteps.map((step, idx) => (
                  <div
                    key={idx}
                    className="flex items-center gap-2 rounded-md border border-border/70 bg-muted/20 p-2"
                  >
                    <span className="inline-flex size-5 shrink-0 items-center justify-center rounded bg-muted font-mono text-[10px] font-semibold text-foreground">
                      {idx + 1}
                    </span>
                    <BeSelect
                      value={step}
                      onValueChange={(v) => {
                        setActiveTemplateId(null);
                        setFunnelSteps((prev) =>
                          prev.map((cur, i) => (i === idx ? (v as CustomEventKey) : cur)),
                        );
                        setFunnelStepSpecs((prev) =>
                          prev
                            ? prev.map((cur, i) =>
                                i === idx
                                  ? {
                                      ...cur,
                                      label: cur.label === cur.event_name ? v : cur.label,
                                      event_name: v,
                                    }
                                  : cur,
                              )
                            : prev,
                        );
                      }}
                      className="min-w-0 flex-1"
                      triggerClassName="h-7 text-xs"
                      options={stepEventOptions}
                    />
                    {funnelSteps.length > 2 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 w-7 shrink-0 p-0 text-muted-foreground"
                        onClick={() => {
                          setActiveTemplateId(null);
                          setFunnelSteps((p) => p.filter((_, i) => i !== idx));
                          setFunnelStepSpecs((prev) =>
                            prev ? prev.filter((_, i) => i !== idx) : prev,
                          );
                        }}
                      >
                        <X className="size-3.5" />
                      </Button>
                    )}
                  </div>
                ))}
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <div className="space-y-1">
                    <span className="text-[10px] text-muted-foreground">
                      {t('studio.conversionWindow')}
                    </span>
                    <BeSelect
                      value={funnelWindow}
                      onValueChange={(v) => setFunnelWindow(v as CustomChartSpec['funnelWindow'])}
                      triggerClassName="h-7 text-xs"
                      options={[
                        { value: '1h', label: t('studio.window.1h') },
                        { value: '24h', label: t('studio.window.24h') },
                        { value: '7d', label: t('studio.window.7d') },
                        { value: '30d', label: t('studio.window.30d') },
                      ]}
                    />
                  </div>
                  <div className="space-y-1">
                    <span className="text-[10px] text-muted-foreground">
                      {t('studio.stepOrder')}
                    </span>
                    <BeSelect
                      value={funnelOrder}
                      onValueChange={(v) => setFunnelOrder(v as 'loose' | 'strict')}
                      triggerClassName="h-7 text-xs"
                      options={[
                        { value: 'loose', label: t('studio.order.loose') },
                        { value: 'strict', label: t('studio.order.strict') },
                      ]}
                    />
                  </div>
                </div>
              </div>
            ) : chartType === 'retention' ? (
              <div className="space-y-2.5 rounded-md border border-border/70 bg-muted/15 p-2.5">
                <div className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">
                    {t('studio.retentionEntry')}
                  </span>
                  <BeSelect
                    value={series[0]?.event ?? 'screen_view'}
                    onValueChange={(v) => {
                      const first = series[0];
                      if (first) updateSeries(first.id, { event: v as CustomEventKey });
                    }}
                    className="w-full"
                    triggerClassName="h-8 text-xs"
                    options={stepEventOptions}
                  />
                </div>
                <div className="space-y-1">
                  <span className="text-[11px] text-muted-foreground">
                    {t('studio.retentionReturn')}
                  </span>
                  <BeSelect
                    value={retentionReturnEvent ?? '__any__'}
                    onValueChange={(v) => {
                      setActiveTemplateId(null);
                      setRetentionReturnEvent(v === '__any__' ? null : (v as CustomEventKey));
                    }}
                    className="w-full"
                    triggerClassName="h-8 text-xs"
                    options={[
                      {
                        value: '__any__',
                        label: t('retention.anyEvent'),
                      },
                      {
                        value: RETENTION_SAME_AS_ENTRY,
                        label: t('studio.retentionSameAsEntry'),
                      },
                      ...stepEventOptions,
                    ]}
                  />
                </div>
                <div className="grid grid-cols-[1fr_92px] gap-2">
                  <div className="space-y-1">
                    <span className="text-[11px] text-muted-foreground">
                      {t('studio.retentionGranularity')}
                    </span>
                    <Tabs
                      value={retentionPeriod}
                      onValueChange={(v) => setRetentionPeriod(v as 'day' | 'week' | 'month')}
                      variant="segment"
                    >
                      <TabsList className="w-full">
                        <TabsTrigger value="day" className="flex-1">
                          {t('studio.period.day')}
                        </TabsTrigger>
                        <TabsTrigger value="week" className="flex-1">
                          {t('studio.period.week')}
                        </TabsTrigger>
                        <TabsTrigger value="month" className="flex-1">
                          {t('studio.period.month')}
                        </TabsTrigger>
                      </TabsList>
                    </Tabs>
                  </div>
                  <div className="space-y-1">
                    <span className="text-[11px] text-muted-foreground">&nbsp;</span>
                    <BeSelect
                      value={String(retentionPeriods)}
                      onValueChange={(v) => {
                        setActiveTemplateId(null);
                        setRetentionPeriods(Number(v));
                      }}
                      triggerClassName="h-8 font-mono text-xs"
                      options={[
                        { value: '7', label: t('retention.periods', { count: 7 }) },
                        { value: '14', label: t('retention.periods', { count: 14 }) },
                      ]}
                    />
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                {displayedSeries.map((s, idx) => {
                  const needsNumeric = ['sum', 'avg', 'min', 'max', 'p95'].includes(s.agg);
                  const badgeLetter = String.fromCharCode(65 + idx);
                  const dotColor = MONO_STEEL_PALETTE[idx % MONO_STEEL_PALETTE.length];
                  return (
                    <div
                      key={s.id}
                      className="space-y-1.5 rounded-md border border-border/70 bg-muted/15 p-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
                          <span
                            className="inline-block size-2 rounded-full"
                            style={{ backgroundColor: dotColor }}
                          />
                          {isTrendType
                            ? t('studio.metricLabel', { letter: badgeLetter })
                            : t('studio.eventAndCalc')}
                        </span>
                        {isTrendType && displayedSeries.length > 1 && (
                          <button
                            type="button"
                            onClick={() => {
                              setActiveTemplateId(null);
                              setSeries((p) => p.filter((x) => x.id !== s.id));
                            }}
                            className="cursor-pointer text-muted-foreground hover:text-foreground"
                          >
                            <X className="size-3.5" />
                          </button>
                        )}
                      </div>

                      <BeSelect
                        value={s.event}
                        onValueChange={(v) => updateSeries(s.id, { event: v as CustomEventKey })}
                        className="w-full"
                        triggerClassName="h-8 text-xs"
                        options={allEventOptions}
                      />

                      <div className={cn('grid gap-1.5', needsNumeric ? 'grid-cols-2' : 'grid-cols-1')}>
                        <BeSelect
                          value={s.agg}
                          onValueChange={(v) =>
                            updateSeries(s.id, {
                              agg: v as CustomAggKey,
                              numericField: ['sum', 'avg', 'p95'].includes(v)
                                ? (s.numericField ?? 'revenue')
                                : s.numericField,
                            })
                          }
                          className="w-full"
                          triggerClassName="h-7 text-xs"
                          options={STUDIO_AGGS.map((a) => ({
                            value: a.id,
                            label: aggLabel(a.id),
                          }))}
                        />
                        {needsNumeric && (
                          <BeSelect
                            value={s.numericField ?? 'revenue'}
                            onValueChange={(v) =>
                              updateSeries(s.id, { numericField: v as NumericFieldKey })
                            }
                            className="w-full"
                            triggerClassName="h-7 text-xs"
                            options={NUMERIC_FIELDS.map((nf) => ({
                              value: nf.id,
                              label: nf.label,
                            }))}
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Step 3: Breakdown Dimension (Only for charts that actually support grouping) */}
          {supportsBreakdown && (
            <>
              <div className="border-t border-border/60" />
              <section className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="inline-flex size-4 items-center justify-center rounded-full bg-blue-500/15 font-mono text-[10px] font-semibold text-blue-400">
                      3
                    </span>
                    <span className="font-semibold text-foreground">
                      {t('studio.step.groupBy')}
                    </span>
                  </div>
                  {breakdown !== 'none' && isTrendType && (
                    <button
                      type="button"
                      onClick={() => setBreakdown('none')}
                      className="cursor-pointer text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      {t('studio.clear')}
                    </button>
                  )}
                </div>

                <BeSelect
                  value={breakdown}
                  onValueChange={(v) => {
                    setActiveTemplateId(null);
                    setBreakdown(v as CustomBreakdownKey);
                  }}
                  className="w-full"
                  triggerClassName="h-8 text-xs"
                  options={dimensionOptions}
                />

                <div className="flex flex-wrap gap-1">
                  {profile.studio.quickBreakdowns.map((qbKey) => {
                    const key = qbKey as Exclude<CustomBreakdownKey, 'none'>;
                    const active = breakdown === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => {
                          setActiveTemplateId(null);
                          setBreakdown(active && isTrendType ? 'none' : key);
                        }}
                        className={cn(
                          'cursor-pointer rounded border px-2 py-0.5 text-[10px] transition-colors',
                          active
                            ? 'border-blue-500/50 bg-blue-500/15 text-blue-400'
                            : 'border-border/60 bg-muted/15 text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {t(quickDimLabelKey(key, normalizedType))}
                      </button>
                    );
                  })}
                </div>
              </section>
            </>
          )}

          <div className="border-t border-border/60" />

          {/* Step 4: Filters */}
          <section className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="inline-flex size-4 items-center justify-center rounded-full bg-blue-500/15 font-mono text-[10px] font-semibold text-blue-400">
                  {supportsBreakdown ? '4' : '3'}
                </span>
                <span className="font-semibold text-foreground">
                  {t('studio.filters', { count: filters.length })}
                </span>
              </div>
              <Button
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[11px] text-blue-400"
                onClick={addFilter}
              >
                <Plus className="size-3" />
                {t('studio.addFilter')}
              </Button>
            </div>

            {filters.length === 0 ? (
              <div className="rounded-md border border-dashed border-border/70 px-3 py-2.5 text-[11px] text-muted-foreground">
                {t('studio.noFiltersHint')}
              </div>
            ) : (
              <div className="space-y-2">
                {filters.map((f) => (
                  <div
                    key={f.id}
                    className="space-y-1.5 rounded-md border border-border/70 bg-muted/15 p-2"
                  >
                    <div className="flex items-center gap-1.5">
                      <BeSelect
                        value={f.field}
                        onValueChange={(v) =>
                          updateFilter(f.id, {
                            field: v as Exclude<CustomBreakdownKey, 'none'>,
                          })
                        }
                        className="min-w-0 flex-1"
                        triggerClassName="h-7 text-[11px]"
                        options={DIMENSION_GROUPS.flatMap((g) => g.items).map((dim) => ({
                          value: dim.id,
                          label: dimLabel(dim.id),
                        }))}
                      />
                      <BeSelect
                        value={f.op}
                        onValueChange={(v) => updateFilter(f.id, { op: v as FilterOpKey })}
                        className="w-24 shrink-0"
                        triggerClassName="h-7 text-[11px]"
                        options={[
                          { value: 'eq', label: t('studio.op.eq') },
                          { value: 'neq', label: t('studio.op.neq') },
                          { value: 'contains', label: t('studio.op.contains') },
                          { value: 'gte', label: t('studio.op.gte') },
                          { value: 'lte', label: t('studio.op.lte') },
                          { value: 'is_set', label: t('studio.op.is_set') },
                        ]}
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 w-7 shrink-0 p-0 text-muted-foreground"
                        onClick={() => setFilters((p) => p.filter((x) => x.id !== f.id))}
                      >
                        <X className="size-3.5" />
                      </Button>
                    </div>
                    {f.op !== 'is_set' && (
                      <Input
                        size="xs"
                        value={f.value}
                        onChange={(v) => updateFilter(f.id, { value: v })}
                        placeholder={
                          DIM_PLACEHOLDER_HINTS[f.field] ?? t('studio.filterValuePlaceholder')
                        }
                      />
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          <div className="border-t border-border/60" />

          {/* Display & Layout Options */}
          <section className="space-y-2.5">
            {isTrendType && (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-muted-foreground">
                    {t('studio.timeBucket')}
                  </span>
                  <Tabs
                    value={coerceBucketForRange(bucket, range, Date.now(), timezone)}
                    onValueChange={(v) => setBucket(v as StudioBucketKey)}
                    variant="segment"
                  >
                    <TabsList>
                      {getAllowedBuckets(range, Date.now(), timezone).map((b) => (
                        <TabsTrigger key={b} value={b} className="px-2 text-[11px]">
                          {formatBucketOptionLabel(b, t)}
                        </TabsTrigger>
                      ))}
                    </TabsList>
                  </Tabs>
                </div>

                <div className="flex items-center justify-between rounded-md border border-border/60 px-2.5 py-1.5">
                  <span className="text-[11px] text-muted-foreground">
                    {t('studio.cumulativeTotal')}
                  </span>
                  <Switch checked={cumulative} onCheckedChange={setCumulative} ariaLabel={t('studio.cumulativeTotal')} />
                </div>
              </>
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                  <Folder className="size-3 text-blue-400" />
                  {t('studio.dashboardGroup')}
                </span>
                {group.trim() && (
                  <button
                    type="button"
                    onClick={() => setGroup('')}
                    className="cursor-pointer text-[10px] text-muted-foreground hover:text-foreground"
                  >
                    {t('studio.clear')}
                  </button>
                )}
              </div>
              <Input
                size="xs"
                value={group}
                onChange={setGroup}
                placeholder={t('studio.dashboardGroupPlaceholder')}
              />
              {existingDashboardGroups.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {existingDashboardGroups.map((gName) => {
                    const active = group.trim() === gName;
                    return (
                      <button
                        key={gName}
                        type="button"
                        onClick={() => setGroup(active ? '' : gName)}
                        className={cn(
                          'cursor-pointer rounded border px-2 py-0.5 text-[10px] transition-colors',
                          active
                            ? 'border-blue-500/50 bg-blue-500/15 text-blue-400'
                            : 'border-border/60 bg-muted/15 text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {gName}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-muted-foreground">
                {t('studio.cardWidth')}
              </span>
              <Tabs
                value={String(span)}
                onValueChange={(v) => setSpan(v === '2' ? 2 : 1)}
                variant="segment"
              >
                <TabsList>
                  <TabsTrigger value="2" className="px-2 text-[11px]">
                    {t('studio.widthFull')}
                  </TabsTrigger>
                  <TabsTrigger value="1" className="px-2 text-[11px]">
                    {t('studio.widthHalf')}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </div>

            <button
              type="button"
              onClick={() => setShowJson((v) => !v)}
              className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
            >
              <Code2 className="size-3.5" />
              {showJson ? t('studio.hideJson') : t('studio.inspectJson')}
            </button>
          </section>
        </div>

        {/* RIGHT: Sticky Real-Time Visualization Canvas */}
        <div className="min-w-0 space-y-4 lg:sticky lg:top-24">
          <OpWidget>
            <OpWidgetHead title={spec.title} subtitle={naturalSummary} />
            <OpWidgetBody className="min-h-[360px] p-5">
              <LiveChartRenderer clientId={clientId} spec={spec} debounceMs={220} />
            </OpWidgetBody>
          </OpWidget>

          {showJson && (
            <OpWidget>
              <OpWidgetHead
                title={t('studio.jsonTitle')}
                subtitle={t('studio.jsonSubtitle')}
              />
              <OpWidgetBody>
                <CodeBlock
                  code={JSON.stringify(spec, null, 2)}
                  language="json"
                  filename="query-spec.json"
                />
              </OpWidgetBody>
            </OpWidget>
          )}
        </div>
      </div>
    </div>
  );
}
