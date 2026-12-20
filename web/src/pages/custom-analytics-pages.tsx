import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  Check,
  ChevronDown,
  ChevronUp,
  Code2,
  Filter,
  Layers,
  LayoutDashboard,
  Link2,
  Pencil,
  PieChart,
  Plus,
  Repeat,
  SlidersHorizontal,
  Table2,
  TrendingUp,
  X,
} from 'lucide-react';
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
import { Collapsible, CollapsibleContent } from '@/components/motion/collapsible';
import { CopyButton } from '@/components/motion/copy-button';
import { DeleteButton } from '@/components/motion/delete-button';
import { Input } from '@/components/motion/input';
import { NumberTicker } from '@/components/motion/number-ticker';
import { Switch } from '@/components/motion/switch';
import { Table } from '@/components/motion/table';
import type { TableColumn } from '@/components/motion/table/types';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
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
  type RetentionResultDto,
  type ShareLinkDto,
  type TimeRangeKey,
  type TrendResultDto,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';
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

function formatTs(ms: number, bucket: StudioBucketKey): string {
  const d = new Date(ms);
  if (bucket === 'hour') {
    return `${String(d.getUTCHours()).padStart(2, '0')}:00`;
  }
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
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
        const dateRange = buildDateRange(effectiveRange);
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
          const retEv = spec.retentionReturnEvent;
          const res = await trackdockApi.queryRetention(
            clientId,
            {
              range: dateRange,
              start_event: {
                label: primary,
                event_name: primary === '$all' ? 'screen_view' : primary,
                filters,
              },
              return_event:
                retEv && retEv !== '$all'
                  ? { label: retEv, event_name: retEv, filters }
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
          const bucket = effectiveRange === '24h' ? 'hour' : spec.bucket;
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
  }, [clientId, specKey, effectiveRange, refreshTick, activated, debounceMs]);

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
    return <div className="py-12 text-center font-mono text-xs text-muted-foreground">Running query...</div>;
  }

  if (spec.chartType === 'funnel') {
    const steps = funnel?.steps ?? [];
    if (steps.length === 0) {
      return <div className="py-10 text-center text-xs text-muted-foreground">No funnel events in range.</div>;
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
      return <div className="py-10 text-center text-xs text-muted-foreground">No retention cohorts in range.</div>;
    }
    const maxCols = Math.max(...cohorts.map((c) => c.retained.length), 1);
    const prefix = spec.retentionPeriod === 'day' ? 'D' : spec.retentionPeriod === 'week' ? 'W' : 'M';
    return (
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr className="border-b border-border text-muted-foreground">
              <th className="py-2 pr-3 text-left font-medium">Cohort</th>
              <th className="px-2 py-2 text-right font-medium">Users</th>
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
              const label = new Date(c.cohort_ms).toISOString().slice(0, 10);
              return (
                <tr key={c.cohort_ms} className="border-b border-border/50">
                  <td className="py-1.5 pr-3 font-mono text-[11px]">{label}</td>
                  <td className="px-2 py-1.5 text-right font-mono text-[11px] tabular-nums">
                    {c.cohort_size}
                  </td>
                  {c.retained.map((cnt, idx) => {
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

  if (spec.chartType === 'metric') {
    const primary = spec.series[0];
    const needsNumericAgg =
      primary && (primary.agg === 'sum' || primary.agg === 'avg' || primary.agg === 'p95');
    if (needsNumericAgg) {
      const numVal = scalarMetric ?? 0;
      const isMoney = primary.numericField === 'revenue' || primary.event === '$revenue';
      return (
        <div className="flex flex-col items-start justify-center gap-2 py-6">
          <div className="font-mono text-4xl font-semibold tracking-tight tabular-nums">
            <NumberTicker value={Math.round(numVal * 10) / 10} prefix={isMoney ? '$' : ''} />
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
            : primary?.event === '$revenue'
              ? Math.round(metric?.total_revenue ?? 0)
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
            : primary?.event === '$revenue'
              ? metric?.previous?.total_revenue
              : metric?.previous?.total_events;
    const delta =
      prevValue && prevValue > 0 ? (((value - prevValue) / prevValue) * 100).toFixed(1) : null;
    return (
      <div className="flex flex-col items-start justify-center gap-2 py-6">
        <div className="font-mono text-4xl font-semibold tracking-tight tabular-nums">
          <NumberTicker value={value} prefix={primary?.event === '$revenue' ? '$' : ''} />
        </div>
        <div className="font-mono text-xs text-muted-foreground">
          {delta !== null ? `${Number(delta) >= 0 ? '+' : ''}${delta}% vs previous period` : 'Live metric'}
        </div>
      </div>
    );
  }

  if (spec.chartType === 'donut') {
    if (breakdown.length === 0) {
      return <div className="py-10 text-center text-xs text-muted-foreground">No data in range.</div>;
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
            <DonutChartCenter totalLabel="total" />
          </DonutChartPlot>
          <DonutChartLegend />
        </div>
      </DonutChart>
    );
  }

  if (spec.chartType === 'bar') {
    if (breakdown.length === 0) {
      return <div className="py-10 text-center text-xs text-muted-foreground">No data in range.</div>;
    }
    return (
      <BarChart
        series={[
          {
            id: 'val',
            name: spec.series[0]?.event ?? 'Value',
            color: '#3b82f6',
            values: breakdown.map((r) => Math.round(r.value)),
          },
        ]}
        categories={breakdown.map((r) => r.key)}
        label={spec.title}
        formatValue={(v) => Math.round(v).toLocaleString()}
      />
    );
  }

  if (spec.chartType === 'table') {
    const total = breakdown.reduce((a, b) => a + b.value, 0) || 1;
    const cols: TableColumn<BreakdownRowDto>[] = [
      { key: 'key', header: spec.breakdown === 'none' ? 'Event' : spec.breakdown, sortable: true },
      {
        key: 'value',
        header: 'Value',
        align: 'right',
        sortable: true,
        cell: (r) => <span className="font-mono text-xs tabular-nums">{Math.round(r.value).toLocaleString()}</span>,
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
  const bucket = effectiveRange === '24h' ? 'hour' : spec.bucket;
  const cats = basePts.map((p) => formatTs(p.bucket_ms, bucket));
  const series = sList.map((s, i) => {
    let running = 0;
    const values = s.points.map((p) => {
      if (spec.cumulative) {
        running += p.value;
        return Math.round(running);
      }
      return Math.round(p.value);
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
      formatValue={(v) => Math.round(v).toLocaleString()}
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
  onEditChart: (dashboardId: string, chart: ChartReportDto) => void;
  onNewChart: (dashboardId: string) => void;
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

  const active = useMemo(
    () => dashboards.find((d) => d.id === activeDashboardId) ?? dashboards[0] ?? null,
    [dashboards, activeDashboardId],
  );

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
                  <Input value={editName} onChange={setEditName} placeholder="Dashboard name" />
                </div>
                <div className="w-64">
                  <Input value={editDesc} onChange={setEditDesc} placeholder="Description" />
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

          {active.charts.length === 0 ? (
            <Card size="compact">
              <CardContent className="flex flex-col items-center justify-center gap-3 py-14 text-center">
                <SlidersHorizontal className="size-7 text-muted-foreground" />
                <div className="text-sm font-medium">No charts pinned yet</div>
                <p className="max-w-sm text-xs text-muted-foreground">
                  {t('dashboards.empty')}
                </p>
                {canWrite && (
                  <Button size="sm" variant="primary" onClick={() => onNewChart(active.id)}>
                    <Plus className="size-3.5" />
                    {t('dashboards.newChart')}
                  </Button>
                )}
              </CardContent>
            </Card>
          ) : (
            <div className="grid gap-4 lg:grid-cols-2">
              {active.charts.map((rec) => {
                const spec = chartRecordToSpec(rec);
                return (
                  <Card
                    key={rec.id}
                    size="compact"
                    className={cn(spec.span === 2 && 'lg:col-span-2')}
                  >
                    <CardHeader>
                      <CardTitle className="text-sm">{spec.title}</CardTitle>
                      <CardDescription className="font-mono text-[11px]">
                        {spec.chartType} · {range} · breakdown: {spec.breakdown}
                      </CardDescription>
                      {canWrite && (
                        <CardAction>
                          <div className="flex items-center gap-1">
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => onEditChart(active.id, rec)}
                            >
                              <Pencil className="size-3.5 text-muted-foreground" />
                            </Button>
                            <DeleteButton
                              onDelete={() => onRemoveChart(rec.id)}
                              labels={{ delete: 'Remove', confirm: 'Confirm' }}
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
              })}
            </div>
          )}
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
  dashboards: DashboardDto[];
  defaultDashboardId: string;
  canWrite?: boolean;
  editingChart?: { chartId: string; dashboardId: string; spec: CustomChartSpec } | null;
  onCancelEdit?: () => void;
  onSaveChart: (dashboardId: string, spec: CustomChartSpec) => Promise<void>;
  onUpdateChart?: (chartId: string, spec: CustomChartSpec) => Promise<void>;
}

const CHART_TYPE_OPTIONS: Array<{ key: CustomChartType; label: string; icon: React.ReactNode }> = [
  { key: 'line', label: 'Line', icon: <TrendingUp className="size-3.5" /> },
  { key: 'area', label: 'Area', icon: <Layers className="size-3.5" /> },
  { key: 'bar', label: 'Bar', icon: <BarChart3 className="size-3.5" /> },
  { key: 'donut', label: 'Donut', icon: <PieChart className="size-3.5" /> },
  { key: 'funnel', label: 'Funnel', icon: <Filter className="size-3.5" /> },
  { key: 'retention', label: 'Retention', icon: <Repeat className="size-3.5" /> },
  { key: 'metric', label: 'KPI', icon: <Check className="size-3.5" /> },
  { key: 'table', label: 'Table', icon: <Table2 className="size-3.5" /> },
];

export function ChartStudioPage({
  clientId,
  dashboards,
  defaultDashboardId,
  canWrite = true,
  editingChart,
  onCancelEdit,
  onSaveChart,
  onUpdateChart,
}: ChartStudioPageProps) {
  const t = useT();
  const { options: allEventOptions } = useProjectEvents(clientId, true);
  const { options: stepEventOptions } = useProjectEvents(clientId, false);
  const [title, setTitle] = useState(
    editingChart?.spec.title ?? 'Custom AI Search & Activation Trend',
  );
  const [chartType, setChartType] = useState<CustomChartType>(
    editingChart?.spec.chartType ?? 'line',
  );
  const [series, setSeries] = useState<StudioSeriesItem[]>(
    editingChart?.spec.series ?? [
      { id: 's1', event: 'screen_view', agg: 'unique_users' },
      { id: 's2', event: 'signup_completed', agg: 'unique_users' },
    ],
  );
  const [filters, setFilters] = useState<StudioFilterRule[]>(editingChart?.spec.filters ?? []);
  const [breakdown, setBreakdown] = useState<CustomBreakdownKey>(
    editingChart?.spec.breakdown ?? 'none',
  );
  const [range, setRange] = useState<StudioRangeKey>(editingChart?.spec.range ?? '7d');
  const [bucket] = useState<StudioBucketKey>(editingChart?.spec.bucket ?? 'day');
  const [cumulative, setCumulative] = useState(editingChart?.spec.cumulative ?? false);
  const [funnelSteps, setFunnelSteps] = useState<CustomEventKey[]>(
    editingChart?.spec.funnelSteps ?? ['screen_view', 'signup_completed', '$revenue'],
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
  const [span, setSpan] = useState<1 | 2>(editingChart?.spec.span ?? 2);
  const [targetDashboardId, setTargetDashboardId] = useState<string>(
    editingChart?.dashboardId || defaultDashboardId || dashboards[0]?.id || '',
  );
  const [showConfig, setShowConfig] = useState(true);
  const [showJson, setShowJson] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!editingChart) return;
    setTitle(editingChart.spec.title);
    setChartType(editingChart.spec.chartType);
    setSeries(editingChart.spec.series);
    setFilters(editingChart.spec.filters);
    setBreakdown(editingChart.spec.breakdown);
    setRange(editingChart.spec.range);
    setCumulative(editingChart.spec.cumulative);
    setFunnelSteps(editingChart.spec.funnelSteps);
    setFunnelWindow(editingChart.spec.funnelWindow);
    setFunnelOrder(editingChart.spec.funnelOrder);
    setRetentionPeriod(editingChart.spec.retentionPeriod);
    setSpan(editingChart.spec.span);
    setTargetDashboardId(editingChart.dashboardId);
  }, [editingChart]);

  useEffect(() => {
    if (editingChart) return;
    const exists = dashboards.some((d) => d.id === targetDashboardId);
    if (!exists) {
      setTargetDashboardId(dashboards[0]?.id ?? '');
    }
  }, [dashboards, targetDashboardId, editingChart]);

  const spec = useMemo<CustomChartSpec>(
    () => ({
      id: 'preview',
      title: title.trim() || 'Untitled Chart',
      chartType,
      series,
      filters,
      breakdown,
      range,
      bucket,
      cumulative,
      comparePrevious: true,
      funnelSteps,
      funnelWindow,
      funnelOrder,
      retentionPeriod,
      span,
    }),
    [
      title,
      chartType,
      series,
      filters,
      breakdown,
      range,
      bucket,
      cumulative,
      funnelSteps,
      funnelWindow,
      funnelOrder,
      retentionPeriod,
      span,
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
    setSeries((prev) => [
      ...prev,
      { id: `s${Date.now()}`, event: '$revenue', agg: 'count' },
    ]);
  };

  const updateSeries = (id: string, patch: Partial<StudioSeriesItem>) => {
    setSeries((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  };

  const addFilter = () => {
    setFilters((prev) => [
      ...prev,
      { id: `f${Date.now()}`, field: 'props.plan', op: 'eq', value: 'pro' },
    ]);
  };

  const updateFilter = (id: string, patch: Partial<StudioFilterRule>) => {
    setFilters((prev) => prev.map((f) => (f.id === id ? { ...f, ...patch } : f)));
  };

  return (
    <div className="min-h-full">
      {/* OpenPanel Report Editor Sticky Header: Editable Title + Save + Unified Pill Toolbar */}
      <PageStickyHeader className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <SidebarToggle />
            <div className="w-full max-w-md">
              <Input
                value={title}
                onChange={setTitle}
                placeholder="Untitled report..."
              />
            </div>
            <AnimatedBadge status="success" size="sm" showIcon={false}>
              {t('common.live')}
            </AnimatedBadge>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!editingChart && (
              <BeSelect
                value={targetDashboardId}
                onValueChange={setTargetDashboardId}
                className="w-48"
                options={dashboards.map((d) => ({
                  value: d.id,
                  label: `Dashboard: ${d.name}`,
                }))}
                placeholder="Select dashboard"
              />
            )}
            <BeSelect
              value={String(span)}
              onValueChange={(v) => setSpan(v === '2' ? 2 : 1)}
              className="w-32"
              options={[
                { value: '2', label: 'Full Width' },
                { value: '1', label: 'Half Width' },
              ]}
            />
            <Button size="sm" variant="outline" onClick={() => setShowJson((v) => !v)}>
              <Code2 className="size-3.5" />
              JSON
            </Button>
            {canWrite && (
              <Button
                size="sm"
                variant="primary"
                disabled={saving || dashboards.length === 0}
                onClick={handleSave}
              >
                <Plus className="size-3.5" />
                {saving ? t('common.saving') : editingChart ? t('studio.updateChart') : t('studio.saveToDashboard')}
              </Button>
            )}
            {editingChart && onCancelEdit && (
              <Button size="sm" variant="ghost" onClick={onCancelEdit}>
                {t('common.cancel')}
              </Button>
            )}
          </div>
        </div>

        {/* Row 2: Query Summary Pill (left) + Unified Chart Type & Range Toolbar (right) */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => setShowConfig((v) => !v)}
          >
            <SlidersHorizontal className="size-3.5 text-blue-400" />
            <span>
              {chartType === 'funnel'
                ? `${funnelSteps.length} steps (${funnelOrder})`
                : `${series.length} series`}
              {' · '}
              {filters.length} filters
              {' · '}
              breakdown: <span className="font-mono">{breakdown}</span>
            </span>
            {showConfig ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          </Button>

          <div className="flex flex-wrap items-center gap-2">
            <Tabs
              value={chartType}
              onValueChange={(v) => setChartType(v as CustomChartType)}
              variant="segment"
            >
              <TabsList>
                {CHART_TYPE_OPTIONS.map((opt) => (
                  <TabsTrigger key={opt.key} value={opt.key} className="gap-1.5 px-2 text-xs">
                    {opt.icon}
                    <span className="hidden sm:inline">{opt.label}</span>
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>

            <BeSelect
              value={range}
              onValueChange={(v) => setRange(v as StudioRangeKey)}
              className="w-24"
              triggerClassName="font-mono"
              options={[
                { value: '24h', label: t('range.24h') },
                { value: '7d', label: t('range.7d') },
                { value: '30d', label: t('range.30d') },
                { value: '90d', label: t('range.90d') },
              ]}
            />
          </div>
        </div>
      </PageStickyHeader>

      <div className="space-y-4 p-4">
        {/* Collapsible Horizontal Query Configuration Strip */}
        <Collapsible open={showConfig} onOpenChange={setShowConfig}>
          <CollapsibleContent className={showConfig ? 'overflow-visible' : undefined}>
          <div className="grid gap-4 rounded-md border border-border/80 bg-card p-4 text-xs lg:grid-cols-3">
            {/* Column 1: Series or Funnel Steps */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-foreground">
                  {chartType === 'funnel' ? t('funnels.stepsTitle', { count: funnelSteps.length }) : t('studio.eventSeries')}
                </span>
                {chartType === 'funnel' ? (
                  funnelSteps.length < 6 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 text-[11px]"
                      onClick={() => setFunnelSteps((p) => [...p, 'feature_used'])}
                    >
                      + Step
                    </Button>
                  )
                ) : (
                  <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={addSeries}>
                    + Series
                  </Button>
                )}
              </div>

              {chartType === 'funnel' ? (
                <div className="space-y-1.5">
                  {funnelSteps.map((step, idx) => (
                    <div key={idx} className="flex items-center gap-1.5">
                      <span className="w-5 font-mono text-[10px] text-muted-foreground">#{idx + 1}</span>
                      <BeSelect
                        value={step}
                        onValueChange={(v) =>
                          setFunnelSteps((prev) =>
                            prev.map((cur, i) => (i === idx ? (v as CustomEventKey) : cur)),
                          )
                        }
                        className="flex-1"
                        triggerClassName="h-7 text-xs"
                        options={stepEventOptions}
                      />
                      {funnelSteps.length > 2 && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 w-7 p-0 text-muted-foreground"
                          onClick={() => setFunnelSteps((p) => p.filter((_, i) => i !== idx))}
                        >
                          <X className="size-3.5" />
                        </Button>
                      )}
                    </div>
                  ))}
                  <div className="grid grid-cols-2 gap-1.5 pt-1">
                    <BeSelect
                      value={funnelWindow}
                      onValueChange={(v) => setFunnelWindow(v as CustomChartSpec['funnelWindow'])}
                      triggerClassName="h-7 text-xs"
                      options={[
                        { value: '1h', label: 'Window: 1h' },
                        { value: '24h', label: 'Window: 24h' },
                        { value: '7d', label: 'Window: 7d' },
                        { value: '30d', label: 'Window: 30d' },
                      ]}
                    />
                    <BeSelect
                      value={funnelOrder}
                      onValueChange={(v) => setFunnelOrder(v as 'loose' | 'strict')}
                      triggerClassName="h-7 text-xs"
                      options={[
                        { value: 'loose', label: 'Loose Order' },
                        { value: 'strict', label: 'Strict Order' },
                      ]}
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {series.map((s) => (
                    <div key={s.id} className="flex flex-wrap items-center gap-1.5 rounded border border-border/70 bg-muted/20 p-1.5">
                      <BeSelect
                        value={s.event}
                        onValueChange={(v) => updateSeries(s.id, { event: v as CustomEventKey })}
                        className="min-w-28 flex-1"
                        triggerClassName="h-7 text-xs"
                        options={allEventOptions}
                      />
                      <BeSelect
                        value={s.agg}
                        onValueChange={(v) => updateSeries(s.id, { agg: v as CustomAggKey })}
                        className="w-32"
                        triggerClassName="h-7 text-xs"
                        options={STUDIO_AGGS.map((a) => ({
                          value: a.id,
                          label: a.label,
                        }))}
                      />
                      {['sum', 'avg', 'min', 'max', 'p95'].includes(s.agg) && (
                        <BeSelect
                          value={s.numericField ?? 'revenue'}
                          onValueChange={(v) =>
                            updateSeries(s.id, { numericField: v as NumericFieldKey })
                          }
                          className="w-28"
                          triggerClassName="h-7 text-xs"
                          options={NUMERIC_FIELDS.map((nf) => ({
                            value: nf.id,
                            label: nf.label,
                          }))}
                        />
                      )}
                      {series.length > 1 && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 w-7 p-0 text-muted-foreground"
                          onClick={() => setSeries((p) => p.filter((x) => x.id !== s.id))}
                        >
                          <X className="size-3.5" />
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Column 2: Filters */}
            <div className="space-y-2 border-border/60 lg:border-l lg:pl-4">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-foreground">Filters ({filters.length})</span>
                <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" onClick={addFilter}>
                  + Filter
                </Button>
              </div>
              {filters.length === 0 ? (
                <div className="rounded border border-dashed border-border py-5 text-center text-[11px] text-muted-foreground">
                  No filters applied · Click &ldquo;+ Filter&rdquo; to slice by any column or{' '}
                  <code className="font-mono">props.*</code>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {filters.map((f) => (
                    <div key={f.id} className="grid grid-cols-[1fr_68px_1fr_28px] items-center gap-1">
                      <BeSelect
                        value={f.field}
                        onValueChange={(v) =>
                          updateFilter(f.id, {
                            field: v as Exclude<CustomBreakdownKey, 'none'>,
                          })
                        }
                        triggerClassName="h-7 px-1.5 text-[11px]"
                        options={DIMENSION_GROUPS.flatMap((g) => g.items).map((dim) => ({
                          value: dim.id,
                          label: dim.label,
                        }))}
                      />
                      <BeSelect
                        value={f.op}
                        onValueChange={(v) => updateFilter(f.id, { op: v as FilterOpKey })}
                        triggerClassName="h-7 px-1.5 text-[11px]"
                        options={[
                          { value: 'eq', label: '=' },
                          { value: 'neq', label: '!=' },
                          { value: 'contains', label: '~' },
                          { value: 'gte', label: '>=' },
                          { value: 'lte', label: '<=' },
                          { value: 'is_set', label: 'set' },
                        ]}
                      />
                      <Input
                        size="xs"
                        value={f.value}
                        onChange={(v) => updateFilter(f.id, { value: v })}
                        placeholder="value"
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 w-7 p-0 text-muted-foreground"
                        onClick={() => setFilters((p) => p.filter((x) => x.id !== f.id))}
                      >
                        <X className="size-3" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Column 3: Breakdown & Display Options */}
            <div className="space-y-3 border-border/60 lg:border-l lg:pl-4">
              <div>
                <label className="mb-1 block font-semibold text-foreground">Breakdown Dimension</label>
                <BeSelect
                  value={breakdown}
                  onValueChange={(v) => setBreakdown(v as CustomBreakdownKey)}
                  className="w-full"
                  options={[
                    { value: 'none', label: 'None' },
                    ...DIMENSION_GROUPS.flatMap((g) =>
                      g.items.map((dim) => ({
                        value: dim.id,
                        label: `${g.group} · ${dim.label}`,
                      })),
                    ),
                  ]}
                />
              </div>

              {chartType === 'retention' ? (
                <div>
                  <label className="mb-1 block font-semibold text-foreground">Cohort Period</label>
                  <Tabs
                    value={retentionPeriod}
                    onValueChange={(v) => setRetentionPeriod(v as 'day' | 'week' | 'month')}
                    variant="segment"
                  >
                    <TabsList>
                      <TabsTrigger value="day">Day</TabsTrigger>
                      <TabsTrigger value="week">Week</TabsTrigger>
                      <TabsTrigger value="month">Month</TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>
              ) : (
                <div className="flex items-center justify-between rounded-md border border-border/70 px-3 py-2">
                  <span className="text-muted-foreground">Cumulative running total</span>
                  <Switch checked={cumulative} onCheckedChange={setCumulative} ariaLabel="Cumulative" />
                </div>
              )}
            </div>
          </div>
          </CollapsibleContent>
        </Collapsible>

        {/* Full-Width 100% Report Visualization Canvas */}
        <OpWidget>
          <OpWidgetHead
            title={spec.title}
            subtitle={`${chartType} · ${range} · breakdown=${breakdown}`}
          />
          <OpWidgetBody className="p-4">
            <LiveChartRenderer clientId={clientId} spec={spec} debounceMs={250} />
          </OpWidgetBody>
        </OpWidget>

        {showJson && (
          <OpWidget>
            <OpWidgetHead
              title="Portable QuerySpec AST"
              subtitle="Identical JSON executed across SQLite, PostgreSQL, and ClickHouse"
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
  );
}
