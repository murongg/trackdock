import { useProjectTimezone, bucketLabels, projectDate } from '@/lib/timezone';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  ArrowRight,
  BarChart3,
  Bot,
  Check,
  ChevronDown,
  Clock,
  DollarSign,
  Eye,
  Filter,
  GitCompareArrows,
  Globe,
  Layers,
  Link2,
  List,
  Map as MapIcon,
  Network,
  PieChart,
  Radio,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  TrendingDown,
  TrendingUp,
  UserCircle,
  Users,
  Zap,
} from 'lucide-react';
import {
  EventRowIcon,
  formatReferrerGroup,
  GeoRowIcon,
  isEmptyDimensionValue,
  PageRowIcon,
  SourceRowIcon,
  TechRowIcon,
  type SourceDimensionTab,
  type TechDimensionTab,
} from '@/components/analytics-icons';
import { BarChart, BarChartPlot, BarChartTooltip } from '@/components/charts/bar-chart';
import {
  CompositionChart,
  CompositionChartLegend,
  CompositionChartPlot,
} from '@/components/charts/composition-chart';
import { DonutChart, DonutChartCenter, DonutChartLegend, DonutChartPlot } from '@/components/charts/donut-chart';
import { HeatCalendar } from '@/components/charts/heat-calendar';
import { LineChart } from '@/components/charts/line-chart';
import { Sparkline } from '@/components/charts/sparkline';
import { toast } from '@/components/motion/animated-toast-stack';

const RealtimeWorldMap = lazy(() =>
  import('@/components/realtime-world-map').then((m) => ({ default: m.RealtimeWorldMap })),
);
import { Button } from '@/components/motion/button/base';
import { CopyButton } from '@/components/motion/copy-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/motion/dropdown-menu';
import { Input } from '@/components/motion/input';
import { NumberTicker } from '@/components/motion/number-ticker';
import { RefreshButton } from '@/components/motion/refresh-button';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import {
  DateRangePicker,
  GranularityControl,
  formatBucketOptionLabel,
  formatTimeRangeLabel,
} from '@/components/date-range-picker';
import {
  DeltaChip,
  OpWidget,
  OpWidgetBody,
  OpWidgetHead,
  PageStickyHeader,
  SidebarToggle,
} from '@/components/openpanel-layout';
import {
  OverviewActiveFilterChips,
  OverviewFilterPanel,
} from '@/components/overview-filter-bar';
import { ProjectOnboardingCard } from '@/components/project-onboarding-card';
import { SaasKpiStrip, SaasPillBarChart, type SaasKpiTile } from '@/components/saas-kpi-strip';
import {
  needsProjectEventsCheck,
  shouldShowProjectOnboarding,
} from '@/lib/overview-onboarding';
import {
  buildDateRange,
  toFieldRef,
  formatAmount,
  formatRevenue,
  trackdockApi,
  type BreakdownRowDto,
  type FilterRuleDto,
  type LiveStatsDto,
  type MetricsResultDto,
  type ProjectType,
  type TimeBucketKey,
  type TimeRangeKey,
  type TrendResultDto,
} from '@/lib/api';
import { useAppI18n, useT } from '@/lib/app-i18n';
import {
  buildHeatCalendarDateRange,
  buildHeatCalendarMatrix,
  getAutoRefreshIntervalMs,
} from '@/lib/date-range';
import {
  buildCompositionTrendData,
  buildHourlyActivityDateRange,
  buildHourlyActivitySeries,
  buildWeekdayActivitySeries,
} from '@/lib/overview-charts';
import {
  invertFilterOp,
  isDimensionValueFiltered,
  toBackendFilterRules,
  trafficFilters,
  toggleDimensionValueFilter,
  type OverviewFilterRule,
} from '@/lib/overview-filters';
import {
  getProjectProfile,
  normalizeProjectType,
  type OverviewMetricKey,
} from '@/lib/project-type-profile';
import { withBotFilterRules, type BotFilterMode } from '@/lib/toolbar-preferences';
import { cn } from '@/lib/utils';

type MetricTabKey = Exclude<OverviewMetricKey, 'ai_geo'>;

interface OverviewPageProps {
  clientId: string;
  sdkClientId?: string | null;
  projectDomain?: string;
  projectType?: ProjectType;
  canWrite?: boolean;
  range: TimeRangeKey;
  onChangeRange: (r: TimeRangeKey) => void;
  granularity: TimeBucketKey;
  onChangeGranularity: (b: TimeBucketKey) => void;
  filters: OverviewFilterRule[];
  onChangeFilters: (
    next: OverviewFilterRule[] | ((prev: OverviewFilterRule[]) => OverviewFilterRule[]),
  ) => void;
  botFilter?: BotFilterMode;
  onChangeBotFilter?: (mode: BotFilterMode) => void;
  refreshTick: number;
  onRefresh: () => Promise<void>;
  onNavigate: (page: 'geo' | 'pages' | 'events' | 'realtime' | 'studio') => void;
}

interface DualRankRow {
  key: string;
  filterKey: string;
  label: string;
  domainHint?: string | null;
  views: number;
  secondary: number;
}

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${rem}s`;
}

function computeDeltaPct(current: number, previous?: number): number | null {
  if (previous === undefined || previous <= 0) return null;
  return Number((((current - previous) / previous) * 100).toFixed(1));
}

function MiniSplitGauge({ bounceRate }: { bounceRate: number }) {
  const bounced = Math.max(0, Math.min(100, bounceRate));
  const engaged = Math.max(0, Number((100 - bounced).toFixed(1)));
  return (
    <div className="mt-3 space-y-1">
      <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted/60">
        <div
          className="h-full bg-amber-500/80 transition-all duration-300"
          style={{ width: `${bounced}%` }}
        />
        <div
          className="h-full bg-emerald-500/75 transition-all duration-300"
          style={{ width: `${engaged}%` }}
        />
      </div>
      <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground/80 tabular-nums">
        <span>{bounced.toFixed(0)}%</span>
        <span className="text-emerald-400/90">{engaged.toFixed(0)}%</span>
      </div>
    </div>
  );
}

function MiniDurationGauge({ durationMs, previousMs }: { durationMs: number; previousMs?: number }) {
  const scaleMs = Math.max(durationMs, previousMs ?? 0, 180_000);
  const fillPct = durationMs > 0 ? Math.max(6, Math.min(100, (durationMs / scaleMs) * 100)) : 0;
  const prevPct =
    previousMs && previousMs > 0 ? Math.max(4, Math.min(100, (previousMs / scaleMs) * 100)) : null;
  return (
    <div className="mt-3 space-y-1">
      <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted/60">
        <div
          className="h-full rounded-full bg-amber-500/80 transition-all duration-300"
          style={{ width: `${fillPct}%` }}
        />
        {prevPct !== null && (
          <div
            className="absolute inset-y-0 w-0.5 bg-foreground/50"
            style={{ left: `${prevPct}%` }}
          />
        )}
      </div>
      <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground/80 tabular-nums">
        <span>0m</span>
        <span>{formatDuration(scaleMs)}</span>
      </div>
    </div>
  );
}

const EMPTY_LIVE_STATS: LiveStatsDto = {
  online_visitors: 0,
  ai_online_visitors: 0,
  active_sessions: 0,
  per_minute: Array(30).fill(0),
};
const EMPTY_ROWS: BreakdownRowDto[] = [];
// Match OpWidgetHead's symmetric header height and override TabsTrigger's
// default min-h-[44px] / -mb-px so tab labels, leading icons, and actions stay
// vertically centered and the active underline is not clipped by overflow-x-auto.
const OVERVIEW_TAB_TRIGGER_CLASS = 'mb-0 min-h-0 px-2 py-2.5 text-xs';

export function OverviewPage({
  clientId,
  sdkClientId,
  projectDomain,
  projectType = 'web',
  canWrite = true,
  range,
  onChangeRange,
  granularity: interval,
  onChangeGranularity: setIntervalMode,
  filters,
  onChangeFilters: setFilters,
  botFilter = 'exclude',
  onChangeBotFilter,
  refreshTick,
  onRefresh,
  onNavigate,
}: OverviewPageProps) {
  const timezone = useProjectTimezone();
  const { t, locale } = useAppI18n();
  const normalizedType = normalizeProjectType(projectType);
  const profile = useMemo(() => getProjectProfile(normalizedType), [normalizedType]);
  const [activeMetric, setActiveMetric] = useState<MetricTabKey>(
    profile.overview.defaultMetric as MetricTabKey,
  );
  const [detailChartMode, setDetailChartMode] = useState<'bars' | 'line'>('line');
  const [showRevenueOverlay, setShowRevenueOverlay] = useState(false);
  const [comparePeriod, setComparePeriod] = useState(false);
  const [showAddFilter, setShowAddFilter] = useState(false);
  const [editingFilter, setEditingFilter] = useState<OverviewFilterRule | null>(null);

  const [sourceTab, setSourceTab] = useState<SourceDimensionTab>(
    profile.overview.defaultAttributionTab,
  );
  const [sourceSort, setSourceSort] = useState<'views' | 'secondary'>('views');
  const [pageTab, setPageTab] = useState<'top' | 'entry' | 'exit'>('top');
  const [pageSort, setPageSort] = useState<'views' | 'secondary'>('views');
  const [geoTab, setGeoTab] = useState<'countries' | 'regions' | 'cities' | 'network_provider' | 'asn'>('countries');
  const [geoView, setGeoView] = useState<'list' | 'map'>('list');
  const [mixView, setMixView] = useState<'donut' | 'trend'>('donut');
  const [activityMode, setActivityMode] = useState<'hour' | 'weekday'>('hour');
  const [techTab, setTechTab] = useState<TechDimensionTab>(profile.overview.defaultTechTab);
  const [techSort, setTechSort] = useState<'views' | 'secondary'>('views');
  const [sourceSearch, setSourceSearch] = useState('');
  const [pageSearch, setPageSearch] = useState('');
  const [techSearch, setTechSearch] = useState('');
  const [eventsSearch, setEventsSearch] = useState('');
  const [eventsSort, setEventsSort] = useState<'views' | 'secondary'>('views');
  const [profilesSearch, setProfilesSearch] = useState('');
  const [shareUrl, setShareUrl] = useState('');
  const [clearingSample, setClearingSample] = useState(false);
  const [autoRefreshTick, setAutoRefreshTick] = useState(0);
  const autoRefreshMs = useMemo(() => getAutoRefreshIntervalMs(range), [range]);

  // Roll short (<= 1h) windows forward every 30s while visible, and catch up immediately
  // when returning to a backgrounded tab so 30m/1h views never freeze on an old timestamp.
  useEffect(() => {
    if (!clientId || autoRefreshMs === null) return;
    let lastTickAt = Date.now();
    const advance = () => {
      lastTickAt = Date.now();
      setAutoRefreshTick((prev) => prev + 1);
    };
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      advance();
    }, autoRefreshMs);
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'hidden' && Date.now() - lastTickAt >= autoRefreshMs) {
        advance();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [clientId, autoRefreshMs, refreshTick]);

  // Clear project-scoped transient UI state and align default tabs when switching projects or types.
  useEffect(() => {
    setShareUrl('');
    setEditingFilter(null);
    setShowAddFilter(false);
    setSourceSearch('');
    setPageSearch('');
    setTechSearch('');
    setEventsSearch('');
    setProfilesSearch('');
    setActiveMetric(profile.overview.defaultMetric as MetricTabKey);
    setSourceTab(profile.overview.defaultAttributionTab);
    setPageTab('top');
    setGeoTab('countries');
    setTechTab(profile.overview.defaultTechTab);
  }, [clientId, profile]);

  const effectiveBotFilter: BotFilterMode =
    normalizedType === 'backend' ? 'include' : botFilter;
  const filterRules = useMemo(
    () => withBotFilterRules(toBackendFilterRules(filters), effectiveBotFilter),
    [filters, effectiveBotFilter],
  );
  const traffic = trafficFilters(filterRules, normalizedType);
  const filterKey = useMemo(() => JSON.stringify(filterRules), [filterRules]);
  // Combine manual and automatic ticks into one monotonic key so all range-scoped widgets
  // query the exact same window without resetting or colliding with previous cache entries.
  const windowRefreshTick = refreshTick + autoRefreshTick;
  // Pin a single date window per (range, windowRefreshTick) so all independent widgets query the
  // exact same time span and reuse backend query cache entries across tab switches.
  const dateRange = useMemo(
    () => buildDateRange(range, Date.now(), timezone),
    [range, windowRefreshTick, timezone],
  );
  const heatEndIso = projectDate(dateRange.end_ms - 1, timezone);
  const heatmapDateRange = useMemo(
    () => buildHeatCalendarDateRange(heatEndIso, 12, timezone),
    [heatEndIso, timezone],
  );

  const toggleFilter = (dimension: string, value: string, op: 'eq' | 'contains' = 'eq') => {
    setFilters((prev) => toggleDimensionValueFilter(prev, dimension, value, op));
  };

  const isFiltered = (dimension: string, value: string) =>
    isDimensionValueFiltered(filters, dimension, value);

  const handleInvertFilterOp = (ruleId: string) => {
    setFilters((prev) =>
      prev.map((rule) => {
        if (rule.id !== ruleId) return rule;
        const inverted = invertFilterOp(rule.op);
        return inverted ? { ...rule, op: inverted } : rule;
      }),
    );
  };

  // Preserve previous widget data during same-project tab/filter changes to prevent flicker,
  // while clearing immediately when switching to a different project (`clientId`).
  const keepSameProjectData = <T,>(
    prev: T | undefined,
    prevQuery: { queryKey: readonly unknown[] } | undefined,
  ): T | undefined => {
    const key = prevQuery?.queryKey;
    return key?.[1] === clientId && key[2] === timezone ? prev : undefined;
  };

  const liveQuery = useQuery({
    queryKey: ['overview-live', clientId, timezone, refreshTick] as const,
    enabled: Boolean(clientId),
    refetchInterval: 15_000,
    placeholderData: keepSameProjectData,
    queryFn: () => trackdockApi.liveStats(clientId),
  });

  const metricsQuery = useQuery({
    queryKey: ['overview-metrics', clientId, timezone, range, normalizedType, filterKey, windowRefreshTick] as const,
    enabled: Boolean(clientId),
    placeholderData: keepSameProjectData,
    queryFn: async ({ signal }) => {
      const all = trackdockApi.queryMetrics(clientId, dateRange, filterRules, true, signal);
      if (traffic === filterRules) return all;
      // Revenue and custom event totals must survive the traffic-only screen_view constraint.
      const [events, visits] = await Promise.all([
        all,
        trackdockApi.queryMetrics(clientId, dateRange, traffic, true, signal),
      ]);
      const combine = (events: MetricsResultDto, visits: MetricsResultDto) => ({
        ...visits,
        total_events: events.total_events,
        total_revenue: events.total_revenue,
        revenue_by_currency: events.revenue_by_currency,
      });
      return {
        ...combine(events, visits),
        previous: events.previous && visits.previous ? combine(events.previous, visits.previous) : undefined,
      };
    },
  });

  useEffect(() => {
    if (!metricsQuery.error) return;
    toast.error(
      metricsQuery.error instanceof Error
        ? metricsQuery.error.message
        : 'Failed to load overview metrics',
    );
  }, [metricsQuery.error]);

  const metrics = metricsQuery.data ?? null;
  // Query project-wide event existence only when the selected range has 0 events; omit `range`
  // from the key so switching between short empty windows (e.g. 30m/1h) reuses the cached result.
  const projectHasEventsQuery = useQuery({
    queryKey: ['overview-has-events', clientId, refreshTick] as const,
    enabled: needsProjectEventsCheck({
      clientId,
      totalEvents: metrics?.total_events,
      filterCount: filters.length,
      botFilter: effectiveBotFilter,
    }),
    queryFn: ({ signal }) => trackdockApi.hasProjectEvents(clientId, signal),
  });
  const revenueUnits = useMemo(
    () => Object.keys(metrics?.revenue_by_currency ?? {}).sort(),
    [metrics],
  );
  const isMultiCurrency = revenueUnits.length > 1;

  // Fire trends in parallel with metrics instead of gating on `metricsQuery.isFetched`.
  // Single-currency / zero-revenue projects keep `isMultiCurrency === false` across the fetch
  // so no second request occurs; multi-currency projects drop the summed revenue curve once detected.
  const trendsQuery = useQuery({
    queryKey: [
      'overview-trends',
      clientId,
      timezone,
      range,
      interval,
      comparePeriod,
      projectType,
      filterKey,
      isMultiCurrency,
      windowRefreshTick,
    ] as const,
    enabled: Boolean(clientId),
    placeholderData: keepSameProjectData,
    queryFn: async ({ signal }): Promise<{ trends: TrendResultDto; prevTrends: TrendResultDto | null }> => {
      // Batch all KPI card sparkline series into a single `queryTrends` call so every KPI tile
      // displays real per-bucket trends and switching the active metric tab updates instantaneously.
      const seriesReq: Array<{
        id: string;
        event_name: string | null;
        agg: string;
        agg_field: { kind: 'column' | 'prop'; name: string } | null;
        filters: FilterRuleDto[];
      }> = [
        {
          id: 'kpi_visitors',
          event_name: null,
          agg: 'unique_users',
          agg_field: null,
          filters: traffic,
        },
        ...(projectType === 'backend'
          ? []
          : [
              {
                id: 'kpi_sessions',
                event_name: null,
                agg: 'unique_sessions',
                agg_field: null,
                filters: traffic,
              },
            ]),
        {
          id: 'kpi_pageviews',
          event_name: normalizedType === 'backend' ? null : 'screen_view',
          agg: 'count',
          agg_field: null,
          filters: traffic,
        },
        ...(profile.overview.showAiSearchOverlay
          ? [
              {
                id: 'kpi_ai_search',
                event_name: null,
                agg: 'unique_sessions',
                agg_field: null,
                filters: [
                  ...traffic,
                  { field: { kind: 'session' as const, name: 'channel' }, op: 'eq', value: 'ai_search' },
                ],
              },
            ]
          : []),
      ];
      if (!isMultiCurrency) {
        seriesReq.push({
          id: 'kpi_revenue',
          event_name: '$revenue',
          agg: 'sum',
          agg_field: { kind: 'column' as const, name: 'revenue' },
          filters: filterRules,
        });
      }

      const prevSpanMs = dateRange.end_ms - dateRange.start_ms;
      const prevDateRange = {
        start_ms: dateRange.start_ms - prevSpanMs,
        end_ms: dateRange.start_ms,
        timezone: dateRange.timezone,
      };

      const [trendsRes, prevTrendsRes] = await Promise.all([
        trackdockApi.queryTrends(
          clientId,
          { range: dateRange, bucket: interval, series: seriesReq },
          signal,
        ),
        comparePeriod
          ? trackdockApi.queryTrends(
              clientId,
              { range: prevDateRange, bucket: interval, series: seriesReq },
              signal,
            )
          : Promise.resolve(null),
      ]);
      return { trends: trendsRes, prevTrends: prevTrendsRes };
    },
  });

  // Query the 12-week heatmap independently in daily buckets so short dashboard ranges
  // (e.g. today/24h/7d) still populate prior weeks, sub-day buckets never double-count
  // unique visitors, and weekly/monthly granularity never leaves non-anchor days blank.
  const heatmapQuery = useQuery({
    queryKey: [
      'overview-heatmap',
      clientId,
      timezone,
      heatEndIso,
      normalizedType,
      profile.overview.heatmapMetric,
      filterKey,
      windowRefreshTick,
    ] as const,
    enabled: Boolean(clientId),
    placeholderData: keepSameProjectData,
    queryFn: ({ signal }) => {
      const isEvents = profile.overview.heatmapMetric === 'events';
      return trackdockApi.queryTrends(
        clientId,
        {
          range: heatmapDateRange,
          bucket: 'day',
          series: [
            {
              id: isEvents ? 'heatmap_events' : 'heatmap_visitors',
              event_name: null,
              agg: isEvents ? 'count' : 'unique_users',
              agg_field: null,
              filters: traffic,
            },
          ],
        },
        signal,
      );
    },
  });

  // Per-widget breakdown queries are isolated so clicking a tab in one card only refetches that
  // card (1-2 requests) instead of all overview endpoints.
  const sourceDim = {
    refs: 'source', urls: 'referrer', types: 'channel', ai_engines: 'ai_engine',
    utm_term: 'props.utm_term', utm_content: 'props.utm_content', locale: 'props.locale',
    utm_source: 'utm_source', utm_medium: 'utm_medium', utm_campaign: 'utm_campaign',
  }[sourceTab];
  const sourceFilterDim = normalizedType === 'web' && !sourceDim.startsWith('props.')
    ? `session.${sourceDim}`
    : sourceDim;
  const sourcesQuery = useQuery({
    queryKey: ['overview-sources', clientId, timezone, range, sourceTab, normalizedType, filterKey, windowRefreshTick] as const,
    enabled: Boolean(clientId) && profile.overview.attributionTabs.length > 0,
    placeholderData: keepSameProjectData,
    queryFn: async ({ signal }) => {
      const dimension = toFieldRef(sourceFilterDim);
      const filters = sourceTab === 'locale' || sourceTab === 'ai_engines'
        ? [...filterRules, { field: dimension, op: 'is_set' }]
        : filterRules;
      const query = {
        range: dateRange,
        event_name: normalizedType === 'web' ? 'screen_view' : null,
        dimension, filters, limit: 30,
      };
      const [views, sessions] = await Promise.all([
        trackdockApi.queryBreakdown(clientId, { ...query, agg: 'count' }, signal),
        dimension.kind === 'session' ? null
          : trackdockApi.queryBreakdown(clientId, { ...query, agg: 'unique_sessions' }, signal),
      ]);
      const counts = new Map(sessions?.rows.map((r) => [r.key, r.value]));
      return views.rows.map((r) => ({ ...r, sessions: r.sessions ?? counts.get(r.key) ?? 0 }));
    },
  });

  const pagesQuery = useQuery({
    queryKey: ['overview-pages', clientId, timezone, range, pageTab, projectType, filterKey, windowRefreshTick] as const,
    enabled: Boolean(clientId),
    placeholderData: keepSameProjectData,
    queryFn: async ({ signal }) => {
      const [viewsRes, usersRes] = await Promise.all([
        pageTab === 'top' || projectType === 'backend'
          ? trackdockApi.queryBreakdown(
              clientId,
              {
                range: dateRange,
                event_name: projectType === 'backend' ? null : 'screen_view',
                dimension: { kind: 'column', name: 'path' },
                agg: 'count',
                filters: filterRules,
                limit: 20,
              },
              signal,
            )
          : trackdockApi.querySessionBreakdown(
              clientId,
              dateRange,
              pageTab === 'entry' ? 'entry_path' : 'exit_path',
              20,
              signal,
              traffic,
            ),
        pageTab === 'top' || projectType === 'backend'
          ? trackdockApi.queryBreakdown(
              clientId,
              {
                range: dateRange,
                event_name: projectType === 'backend' ? null : 'screen_view',
                dimension: { kind: 'column', name: 'path' },
                agg: projectType === 'backend' ? 'unique_users' : 'unique_sessions',
                filters: filterRules,
                limit: 20,
              },
              signal,
            )
          : Promise.resolve({ rows: EMPTY_ROWS }),
      ]);
      return { views: viewsRes.rows, users: usersRes.rows };
    },
  });

  const geoQuery = useQuery({
    queryKey: ['overview-geo', clientId, timezone, range, geoTab, projectType, filterKey, windowRefreshTick] as const,
    enabled: Boolean(clientId),
    placeholderData: keepSameProjectData,
    queryFn: async ({ signal }) => {
      const geoIsNetwork =
        projectType !== 'backend' && (geoTab === 'network_provider' || geoTab === 'asn');
      const geoDim =
        geoTab === 'countries'
          ? 'country'
          : geoTab === 'regions'
            ? 'region'
            : geoTab === 'cities'
              ? 'city'
              : geoIsNetwork
                ? geoTab
                : 'country';
      const geoFilters = geoIsNetwork
        ? [...traffic, { field: { kind: 'column' as const, name: geoDim }, op: 'is_set' }]
        : traffic;
      const res = await trackdockApi.queryBreakdown(
        clientId,
        {
          range: dateRange,
          dimension: { kind: 'column', name: geoDim },
          agg: 'unique_users',
          filters: geoFilters,
          limit: geoTab === 'countries' ? 80 : 25,
        },
        signal,
      );
      return res.rows;
    },
  });

  const geoCountriesQuery = useQuery({
    queryKey: ['overview-geo-countries', clientId, timezone, range, projectType, filterKey, windowRefreshTick] as const,
    enabled: Boolean(clientId) && geoView === 'map' && geoTab !== 'countries',
    placeholderData: keepSameProjectData,
    queryFn: async ({ signal }) => {
      const res = await trackdockApi.queryBreakdown(
        clientId,
        {
          range: dateRange,
          dimension: { kind: 'column', name: 'country' },
          agg: 'unique_users',
          filters: traffic,
          limit: 80,
        },
        signal,
      );
      return res.rows;
    },
  });

  const mixTrendQuery = useQuery({
    queryKey: [
      'overview-mix-trend',
      clientId,
      timezone,
      range,
      interval,
      normalizedType,
      filterKey,
      windowRefreshTick,
    ] as const,
    enabled: Boolean(clientId) && mixView === 'trend',
    placeholderData: keepSameProjectData,
    queryFn: ({ signal }) => {
      const isBackend = normalizedType === 'backend';
      const isApp = normalizedType === 'app';
      return trackdockApi.queryTrends(
        clientId,
        {
          range: dateRange,
          bucket: interval,
          breakdown: {
            kind: 'column',
            name: isBackend ? 'name' : isApp ? 'os' : 'channel',
          },
          breakdown_limit: 12,
          series: [
            {
              id: 'mix_trend',
              event_name: null,
              agg: isBackend ? 'count' : isApp ? 'unique_users' : 'unique_sessions',
              agg_field: null,
              filters: isBackend ? filterRules : traffic,
            },
          ],
        },
        signal,
      );
    },
  });

  const hourlyActivityRange = useMemo(
    () => buildHourlyActivityDateRange(dateRange),
    [dateRange],
  );
  const hourlyActivityQuery = useQuery({
    queryKey: [
      'overview-hourly-activity',
      clientId,
      timezone,
      hourlyActivityRange.start_ms,
      hourlyActivityRange.end_ms,
      normalizedType,
      filterKey,
      windowRefreshTick,
    ] as const,
    enabled: Boolean(clientId) && activityMode === 'hour',
    placeholderData: keepSameProjectData,
    queryFn: ({ signal }) =>
      trackdockApi.queryTrends(
        clientId,
        {
          range: hourlyActivityRange,
          bucket: 'hour',
          series: [
            {
              id: 'hourly_activity',
              event_name: normalizedType === 'backend' ? null : 'screen_view',
              agg: 'count',
              agg_field: null,
              filters: traffic,
            },
          ],
        },
        signal,
      ),
  });

  const techQuery = useQuery({
    queryKey: ['overview-tech', clientId, timezone, range, techTab, normalizedType, filterKey, windowRefreshTick] as const,
    enabled: Boolean(clientId) && profile.overview.techTabs.length > 0,
    placeholderData: keepSameProjectData,
    queryFn: async ({ signal }) => {
      const techDimKey =
        techTab === 'devices'
          ? 'device'
          : techTab === 'os'
            ? 'os'
            : techTab === 'browser_version'
              ? 'props.browser_version'
              : techTab === 'os_version'
                ? 'props.os_version'
                : techTab === 'brands'
                  ? 'props.device_brand'
                  : techTab === 'models'
                    ? 'props.device_model'
                    : techTab === 'app_version'
                      ? 'props.app_version'
                      : techTab === 'build_number'
                        ? 'props.build_number'
                        : 'browser';
      const techDimField = toFieldRef(techDimKey);
      const [viewsRes, sessRes] = await Promise.all([
        trackdockApi.queryBreakdown(
          clientId,
          {
            range: dateRange,
            event_name: normalizedType === 'web' ? 'screen_view' : null,
            dimension: techDimField,
            agg: 'count',
            filters: filterRules,
            limit: 25,
          },
          signal,
        ),
        trackdockApi.queryBreakdown(
          clientId,
          { range: dateRange, dimension: techDimField, agg: 'unique_sessions', filters: traffic, limit: 25 },
          signal,
        ),
      ]);
      return { views: viewsRes.rows, sessions: sessRes.rows };
    },
  });

  const channelsEventsQuery = useQuery({
    queryKey: ['overview-channels-events', clientId, timezone, range, normalizedType, filterKey, windowRefreshTick] as const,
    enabled: Boolean(clientId),
    placeholderData: keepSameProjectData,
    queryFn: async ({ signal }) => {
      if (normalizedType === 'backend') {
        const [eventsCountRes, eventsUsersRes, profilesRes, eventSourcesRes] = await Promise.all([
          trackdockApi.queryBreakdown(
            clientId,
            {
              range: dateRange,
              dimension: { kind: 'column', name: 'name' },
              agg: 'count',
              filters: filterRules,
              limit: 25,
            },
            signal,
          ),
          trackdockApi.queryBreakdown(
            clientId,
            {
              range: dateRange,
              dimension: { kind: 'column', name: 'name' },
              agg: 'unique_users',
              filters: filterRules,
              limit: 25,
            },
            signal,
          ),
          trackdockApi.queryBreakdown(
            clientId,
            {
              range: dateRange,
              dimension: { kind: 'column', name: 'profile_id' },
              agg: 'count',
              filters: [
                ...filterRules,
                { field: { kind: 'column', name: 'profile_id' }, op: 'is_set' },
              ],
              limit: 25,
            },
            signal,
          ),
          trackdockApi.queryBreakdown(
            clientId,
            {
              range: dateRange,
              dimension: { kind: 'column', name: 'source' },
              agg: 'unique_users',
              filters: filterRules,
              limit: 8,
            },
            signal,
          ),
        ]);
        return {
          channels: EMPTY_ROWS,
          osMix: EMPTY_ROWS,
          businessEvents: eventsCountRes.rows,
          businessEventUsers: eventsUsersRes.rows,
          topProfiles: profilesRes.rows,
          eventSources: eventSourcesRes.rows,
        };
      }

      const [mixRes, eventsRes] = await Promise.all([
        trackdockApi.queryBreakdown(
          clientId,
          {
            range: dateRange,
            dimension: normalizedType === 'app' ? { kind: 'column', name: 'os' } : { kind: 'session', name: 'channel' },
            event_name: normalizedType === 'app' ? null : 'screen_view',
            agg: normalizedType === 'app' ? 'unique_users' : 'count',
            filters: filterRules,
            limit: 6,
          },
          signal,
        ),
        trackdockApi.queryBreakdown(
          clientId,
          {
            range: dateRange,
            dimension: { kind: 'column', name: 'name' },
            agg: 'count',
            filters: [
              ...filterRules,
              { field: { kind: 'column', name: 'name' }, op: 'neq', value: 'screen_view' },
            ],
            limit: 25,
          },
          signal,
        ),
      ]);
      return {
        channels: normalizedType === 'web' ? mixRes.rows.map((r) => ({ ...r, value: r.sessions ?? 0 })) : EMPTY_ROWS,
        osMix: normalizedType === 'app' ? mixRes.rows : EMPTY_ROWS,
        businessEvents: eventsRes.rows,
        businessEventUsers: EMPTY_ROWS,
        topProfiles: EMPTY_ROWS,
        eventSources: EMPTY_ROWS,
      };
    },
  });

  const syntheticProfilesQuery = useQuery({
    queryKey: ['overview-synthetic-profiles', clientId, timezone, refreshTick] as const,
    enabled: Boolean(clientId) && canWrite,
    queryFn: async () => {
      const res = await trackdockApi.queryProfiles(clientId, 'demo_', 5);
      return res.profiles.filter(
        (p) =>
          p.profile_id === 'demo_onboarding_visitor' ||
          (p.profile_id.startsWith('demo_') && (p.email?.endsWith('@example.test') || !p.email)),
      );
    },
  });

  const live = liveQuery.data ?? EMPTY_LIVE_STATS;
  const trends = trendsQuery.data?.trends ?? null;
  const prevTrends = trendsQuery.data?.prevTrends ?? null;
  const sourceViews = sourcesQuery.data ?? EMPTY_ROWS;
  const pageViews = pagesQuery.data?.views ?? EMPTY_ROWS;
  const pageUsers = pagesQuery.data?.users ?? EMPTY_ROWS;
  const geos = geoQuery.data ?? EMPTY_ROWS;
  const techViews = techQuery.data?.views ?? EMPTY_ROWS;
  const techSessions = techQuery.data?.sessions ?? EMPTY_ROWS;
  const channels = channelsEventsQuery.data?.channels ?? EMPTY_ROWS;
  const osMix = channelsEventsQuery.data?.osMix ?? EMPTY_ROWS;
  const businessEvents = channelsEventsQuery.data?.businessEvents ?? EMPTY_ROWS;
  const businessEventUsers = channelsEventsQuery.data?.businessEventUsers ?? EMPTY_ROWS;
  const topProfiles = channelsEventsQuery.data?.topProfiles ?? EMPTY_ROWS;
  const eventSources = channelsEventsQuery.data?.eventSources ?? EMPTY_ROWS;
  const loading = metricsQuery.isFetching || trendsQuery.isFetching;

  const multiCurrency = revenueUnits.length > 1;
  useEffect(() => {
    if (!multiCurrency) return;
    if (activeMetric === 'revenue') {
      setActiveMetric(profile.overview.defaultMetric as MetricTabKey);
    }
    if (showRevenueOverlay) setShowRevenueOverlay(false);
  }, [multiCurrency, activeMetric, showRevenueOverlay, profile.overview.defaultMetric]);

  const units = Object.keys(metrics?.revenue_by_currency ?? {});
  const singleUnit = units.length === 1 ? units[0] : undefined;
  const revenueLabel = [t('common.revenue'), singleUnit].filter(Boolean).join(' · ');
  const { categories, chartSeries, kpiSeriesMap } = useMemo(() => {
    const sList = trends?.series ?? [];
    const byId = new Map(sList.map((s) => [s.id, s]));
    const prevById = new Map((prevTrends?.series ?? []).map((s) => [s.id, s]));
    const basePoints =
      byId.get(normalizedType === 'backend' ? 'kpi_pageviews' : 'kpi_visitors')?.points ??
      sList[0]?.points ??
      [];
    const spanMs = dateRange.end_ms - dateRange.start_ms;
    const cats = bucketLabels(basePoints, interval, timezone, spanMs);

    const visitorsVals = (byId.get('kpi_visitors')?.points ?? []).map((p) => p.value);
    const sessionsVals = (byId.get('kpi_sessions')?.points ?? []).map((p) => p.value);
    const pageviewsVals = (byId.get('kpi_pageviews')?.points ?? []).map((p) => p.value);
    const revenueVals = (byId.get('kpi_revenue')?.points ?? []).map((p) => p.value);
    const aiSearchVals = (byId.get('kpi_ai_search')?.points ?? []).map((p) => p.value);
    const pagesPerSessionVals = pageviewsVals.map((pv, idx) => {
      const sess = sessionsVals[idx] ?? 0;
      return sess > 0 ? Number((pv / sess).toFixed(2)) : 0;
    });
    const depthPerVisitorVals = pageviewsVals.map((pv, idx) => {
      const vis = visitorsVals[idx] ?? 0;
      return vis > 0 ? Number((pv / vis).toFixed(2)) : 0;
    });

    const primaryValues =
      activeMetric === 'revenue'
        ? revenueVals
        : activeMetric === 'pages_per_session'
          ? pagesPerSessionVals
          : activeMetric === 'events_per_profile'
            ? depthPerVisitorVals
            : activeMetric === 'pageviews' || activeMetric === 'events'
              ? pageviewsVals
              : activeMetric === 'sessions'
                ? sessionsVals
                : visitorsVals;
    const primaryName =
      activeMetric === 'revenue'
        ? revenueLabel
        : activeMetric === 'pages_per_session'
          ? normalizedType === 'app'
            ? t('common.screensPerSession')
            : t('common.pagesPerSession')
          : activeMetric === 'events_per_profile'
            ? t('common.eventsPerProfile')
            : activeMetric === 'events'
              ? t('common.totalEvents')
              : activeMetric === 'pageviews'
                ? normalizedType === 'app'
                  ? t('common.screenViews')
                  : t('common.pageviews')
                : activeMetric === 'sessions'
                  ? t('common.sessions')
                  : normalizedType === 'backend'
                    ? t('common.activeProfiles')
                    : normalizedType === 'app'
                      ? t('common.activeUsers')
                      : t('common.visitors');
    const primaryColor =
      activeMetric === 'revenue'
        ? '#10b981'
        : activeMetric === 'pages_per_session' || activeMetric === 'events_per_profile'
          ? '#8b5cf6'
          : activeMetric === 'pageviews' || activeMetric === 'events'
            ? '#06b6d4'
            : activeMetric === 'sessions'
              ? '#14b8a6'
              : '#3b82f6';

    const mapped: Array<{ id: string; name: string; color: string; values: number[] }> = [
      {
        id: 'primary',
        name: primaryName,
        color: primaryColor,
        values: primaryValues,
      },
    ];
    if (comparePeriod && prevTrends) {
      const prevVis = (prevById.get('kpi_visitors')?.points ?? []).map((p) => p.value);
      const prevSess = (prevById.get('kpi_sessions')?.points ?? []).map((p) => p.value);
      const prevPv = (prevById.get('kpi_pageviews')?.points ?? []).map((p) => p.value);
      const prevRev = (prevById.get('kpi_revenue')?.points ?? []).map((p) => p.value);
      const rawPrev =
        activeMetric === 'revenue'
          ? prevRev
          : activeMetric === 'pages_per_session'
            ? prevPv.map((pv, idx) => {
                const s = prevSess[idx] ?? 0;
                return s > 0 ? Number((pv / s).toFixed(2)) : 0;
              })
            : activeMetric === 'events_per_profile'
              ? prevPv.map((pv, idx) => {
                  const v = prevVis[idx] ?? 0;
                  return v > 0 ? Number((pv / v).toFixed(2)) : 0;
                })
              : activeMetric === 'pageviews' || activeMetric === 'events'
                ? prevPv
                : activeMetric === 'sessions'
                  ? prevSess
                  : prevVis;
      if (rawPrev.length > 0 && primaryValues.length > 0) {
        // Align previous-period buckets right-to-left with current-period categories.
        const aligned = primaryValues.map((_, idx) => {
          const offset = rawPrev.length - primaryValues.length + idx;
          return offset >= 0 && offset < rawPrev.length ? rawPrev[offset] : 0;
        });
        mapped.push({
          id: 'previous_period',
          name: t('overview.previousPeriod'),
          color: '#64748b',
          values: aligned,
        });
      }
    }
    if (
      profile.overview.showAiSearchOverlay &&
      activeMetric === 'visitors' &&
      aiSearchVals.length > 0 &&
      !comparePeriod
    ) {
      mapped.push({
        id: 'ai_search',
        name: t('overview.aiShare'),
        color: '#818cf8',
        values: aiSearchVals,
      });
    }
    if (showRevenueOverlay && activeMetric !== 'revenue' && revenueVals.length > 0) {
      mapped.push({
        id: 'revenue_overlay',
        name: revenueLabel,
        color: '#10b981',
        values: revenueVals,
      });
    }

    return {
      categories: cats.length ? cats : ['—'],
      chartSeries:
        mapped[0].values.length > 0
          ? mapped
          : [{ id: 'primary', name: primaryName, color: primaryColor, values: [0] }],
      kpiSeriesMap: {
        visitors: visitorsVals,
        sessions: sessionsVals,
        pageviews: pageviewsVals,
        pages_per_session: pagesPerSessionVals,
        depth_per_visitor: depthPerVisitorVals,
        revenue: revenueVals,
        ai_search: aiSearchVals,
      },
    };
  }, [
    trends,
    prevTrends,
    dateRange,
    timezone,
    range,
    comparePeriod,
    interval,
    activeMetric,
    showRevenueOverlay,
    t,
    normalizedType,
    profile.overview.showAiSearchOverlay,
    revenueLabel,
  ]);

  const prev = metrics?.previous;
  const pagesPerSession =
    metrics && metrics.total_sessions > 0
      ? Number((metrics.pageviews / metrics.total_sessions).toFixed(2))
      : 0;
  const prevPagesPerSession =
    prev && prev.total_sessions > 0 ? prev.pageviews / prev.total_sessions : undefined;
  const eventsPerProfile =
    metrics && metrics.unique_visitors > 0
      ? Number((metrics.total_events / metrics.unique_visitors).toFixed(2))
      : 0;
  const prevEventsPerProfile =
    prev && prev.unique_visitors > 0 ? prev.total_events / prev.unique_visitors : undefined;

  const aiSharePct = useMemo(() => {
    const total = channels.reduce((a, b) => a + b.value, 0);
    const ai = channels.find((c) => c.key === 'ai_search')?.value ?? 0;
    return total > 0 ? Number(((ai / total) * 100).toFixed(1)) : 0;
  }, [channels]);

  const filteredSources = useMemo<DualRankRow[]>(() => {
    const directLabel = t('overview.directNotSet');
    let rows = sourceViews.map((r) => {
      const info = sourceTab === 'refs' ? formatReferrerGroup(r.key, directLabel) : null;
      return {
        key: r.key,
        filterKey: r.key,
        label: info?.label ?? (isEmptyDimensionValue(r.key) ? directLabel : r.key),
        domainHint: info?.domain,
        views: Math.round(r.value),
        secondary: Math.round(r.sessions ?? 0),
      };
    });

    const q = sourceSearch.trim().toLowerCase();
    if (q) {
      rows = rows.filter(
        (r) => r.label.toLowerCase().includes(q) || r.filterKey.toLowerCase().includes(q),
      );
    }
    return rows.sort((a, b) =>
      sourceSort === 'secondary' ? b.secondary - a.secondary : b.views - a.views,
    );
  }, [sourceViews, sourceTab, sourceSearch, sourceSort, t]);

  const filteredPages = useMemo<DualRankRow[]>(() => {
    const sessMap = new Map(pageUsers.map((r) => [r.key, Math.round(r.value)]));
    let rows: DualRankRow[] = pageViews.map((r) => ({
      key: r.key,
      filterKey: r.key,
      label: r.key || '/',
      views: Math.round(r.value),
      secondary: pageTab === 'top' ? sessMap.get(r.key) ?? 0 : Math.round(r.value),
    }));
    const q = pageSearch.trim().toLowerCase();
    if (q) {
      rows = rows.filter((r) => r.label.toLowerCase().includes(q));
    }
    return rows.sort((a, b) =>
      pageSort === 'secondary' ? b.secondary - a.secondary : b.views - a.views,
    );
  }, [pageViews, pageUsers, pageTab, pageSearch, pageSort]);

  const techFilterDimension =
    techTab === 'devices'
      ? 'device'
      : techTab === 'os'
        ? 'os'
        : techTab === 'browser_version'
          ? 'props.browser_version'
          : techTab === 'os_version'
            ? 'props.os_version'
            : techTab === 'brands'
              ? 'props.device_brand'
              : techTab === 'models'
                ? 'props.device_model'
                : techTab === 'app_version'
                  ? 'props.app_version'
                  : techTab === 'build_number'
                    ? 'props.build_number'
                    : 'browser';

  const filteredTech = useMemo<DualRankRow[]>(() => {
    const sessMap = new Map(techSessions.map((r) => [r.key, Math.round(r.value)]));
    let rows: DualRankRow[] = techViews
      .filter((r) => !isEmptyDimensionValue(r.key))
      .map((r) => ({
        key: r.key,
        filterKey: r.key,
        label: r.key,
        views: Math.round(r.value),
        secondary: sessMap.get(r.key) ?? 0,
      }));
    const q = techSearch.trim().toLowerCase();
    if (q) {
      rows = rows.filter((r) => r.label.toLowerCase().includes(q));
    }
    return rows.sort((a, b) =>
      techSort === 'secondary' ? b.secondary - a.secondary : b.views - a.views,
    );
  }, [techViews, techSessions, techSearch, techSort]);

  const filteredBackendEvents = useMemo<DualRankRow[]>(() => {
    const usersMap = new Map(businessEventUsers.map((r) => [r.key, Math.round(r.value)]));
    let rows: DualRankRow[] = businessEvents.map((r) => ({
      key: r.key,
      filterKey: r.key,
      label: r.key,
      views: Math.round(r.value),
      secondary: usersMap.get(r.key) ?? 0,
    }));
    const q = eventsSearch.trim().toLowerCase();
    if (q) {
      rows = rows.filter((r) => r.label.toLowerCase().includes(q));
    }
    return rows.sort((a, b) =>
      eventsSort === 'secondary' ? b.secondary - a.secondary : b.views - a.views,
    );
  }, [businessEvents, businessEventUsers, eventsSearch, eventsSort]);

  const filteredTopProfiles = useMemo<BreakdownRowDto[]>(() => {
    const q = profilesSearch.trim().toLowerCase();
    if (!q) return topProfiles;
    return topProfiles.filter((r) => r.key.toLowerCase().includes(q));
  }, [topProfiles, profilesSearch]);

  // Align 12-week activity heatmap by real civil dates in the project timezone so Mon–Sat
  // end dates never clip or shift recent buckets.
  const heatmapSeries = heatmapQuery.data?.series[0];
  const { values: heatValues, maxCount: heatMax } = useMemo(() => {
    const totals = new Map<string, number>();
    for (const pt of heatmapSeries?.points ?? []) {
      const iso = projectDate(pt.bucket_ms, timezone);
      totals.set(iso, (totals.get(iso) ?? 0) + Math.max(0, pt.value));
    }
    return buildHeatCalendarMatrix(totals, heatEndIso, 12);
  }, [heatmapSeries, heatEndIso, timezone]);

  const selectedCountry = useMemo(() => {
    const rule = filters.find(
      (f) => f.dimension === 'country' && f.op === 'eq' && f.values.length === 1,
    );
    return rule ? rule.values[0].trim().toUpperCase() : null;
  }, [filters]);

  const mapCountryRows = geoTab === 'countries' ? geos : (geoCountriesQuery.data ?? EMPTY_ROWS);

  const mixTrendData = useMemo(
    () =>
      buildCompositionTrendData(
        mixTrendQuery.data?.series ?? [],
        interval,
        dateRange.end_ms - dateRange.start_ms,
        timezone,
        ['#3b82f6', '#10b981', '#8b5cf6', '#f59e0b', '#06b6d4'],
        t('overview.mix.other'),
        5,
      ),
    [mixTrendQuery.data, interval, dateRange.start_ms, dateRange.end_ms, timezone, t],
  );

  const hourlyActivity = useMemo(
    () =>
      buildHourlyActivitySeries(
        hourlyActivityQuery.data?.series[0]?.points ?? [],
        timezone,
      ),
    [hourlyActivityQuery.data, timezone],
  );

  const weekdayActivity = useMemo(
    () => buildWeekdayActivitySeries(heatmapSeries?.points ?? [], timezone, locale),
    [heatmapSeries, timezone, locale],
  );

  const renderGeoViewToggle = () => (
    <div className="inline-flex shrink-0 rounded-full border border-border/80 bg-muted/30 p-0.5 text-[11px]">
      <button
        type="button"
        onClick={() => setGeoView('list')}
        className={cn(
          'inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 font-medium transition-colors',
          geoView === 'list'
            ? 'bg-foreground text-background'
            : 'text-muted-foreground hover:text-foreground',
        )}
        title={t('overview.geo.list')}
      >
        <List className="size-3" />
        <span className="hidden sm:inline">{t('overview.geo.list')}</span>
      </button>
      <button
        type="button"
        onClick={() => setGeoView('map')}
        className={cn(
          'inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 font-medium transition-colors',
          geoView === 'map'
            ? 'bg-foreground text-background'
            : 'text-muted-foreground hover:text-foreground',
        )}
        title={t('overview.geo.map')}
      >
        <MapIcon className="size-3" />
        <span className="hidden sm:inline">{t('overview.geo.map')}</span>
      </button>
    </div>
  );

  const renderGeoMap = () => (
    <div className="flex h-full min-h-0 flex-1 flex-col justify-center">
      <Suspense
        fallback={
          <div className="flex h-[276px] items-center justify-center text-xs text-muted-foreground">
            {t('common.loading')}
          </div>
        }
      >
        <RealtimeWorldMap
          countries={mapCountryRows}
          pulses={[]}
          selectedCountry={selectedCountry}
          onSelectCountry={(iso2) => {
            if (iso2) {
              toggleFilter('country', iso2);
            } else if (selectedCountry) {
              toggleFilter('country', selectedCountry);
            }
          }}
          heightClass="h-[276px]"
          accent="blue"
          unitLabel={
            normalizedType === 'backend'
              ? t('common.activeProfiles')
              : normalizedType === 'app'
                ? t('common.activeUsers')
                : t('common.visitors')
          }
        />
      </Suspense>
    </div>
  );

  const renderMixViewToggle = () => (
    <div className="inline-flex shrink-0 rounded-full border border-border/80 bg-muted/30 p-0.5 text-[11px]">
      <button
        type="button"
        onClick={() => setMixView('donut')}
        className={cn(
          'inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 font-medium transition-colors',
          mixView === 'donut'
            ? 'bg-foreground text-background'
            : 'text-muted-foreground hover:text-foreground',
        )}
        title={t('overview.mix.donut')}
      >
        <PieChart className="size-3" />
        <span className="hidden sm:inline">{t('overview.mix.donut')}</span>
      </button>
      <button
        type="button"
        onClick={() => setMixView('trend')}
        className={cn(
          'inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 font-medium transition-colors',
          mixView === 'trend'
            ? 'bg-foreground text-background'
            : 'text-muted-foreground hover:text-foreground',
        )}
        title={t('overview.mix.trend')}
      >
        <BarChart3 className="size-3" />
        <span className="hidden sm:inline">{t('overview.mix.trend')}</span>
      </button>
    </div>
  );

  const renderMixTrend = (label: string) =>
    mixTrendData.series.length > 0 ? (
      <CompositionChart
        className="w-full"
        view="bar"
        series={mixTrendData.series}
        periods={mixTrendData.periods}
        formatValue={(v) => Math.round(v).toLocaleString()}
        label={label}
      >
        <div className="grid gap-3">
          <CompositionChartPlot plotClassName="h-44" />
          <CompositionChartLegend />
        </div>
      </CompositionChart>
    ) : (
      <div className="w-full py-10 text-center text-xs text-muted-foreground">
        {mixTrendQuery.isLoading ? t('common.syncing') : t('common.noData')}
      </div>
    );

  const handleQuickShare = async () => {
    if (!clientId || !canWrite) return;
    try {
      const created = await trackdockApi.createShare(clientId, null);
      setShareUrl(`${window.location.origin}/share/${created.token}`);
      toast.success('Public share link created');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create share link');
    }
  };

  const prevRevDisplay =
    singleUnit && prev?.revenue_by_currency[singleUnit] !== undefined
      ? formatAmount(prev.revenue_by_currency[singleUnit], singleUnit)
      : null;

  const metricTiles: SaasKpiTile[] =
    normalizedType === 'backend'
      ? [
          {
            key: 'events',
            label: t('common.totalEvents'),
            icon: <Zap className="size-3.5 text-muted-foreground" />,
            display: <NumberTicker value={metrics?.total_events ?? 0} />,
            previousDisplay: prev ? prev.total_events.toLocaleString() : null,
            delta: computeDeltaPct(metrics?.total_events ?? 0, prev?.total_events),
            color: '#06b6d4',
            bars: kpiSeriesMap.pageviews,
            chartable: true,
          },
          {
            key: 'visitors',
            label: t('common.activeProfiles'),
            icon: <Users className="size-3.5 text-muted-foreground" />,
            display: <NumberTicker value={metrics?.unique_visitors ?? 0} />,
            previousDisplay: prev ? prev.unique_visitors.toLocaleString() : null,
            delta: computeDeltaPct(metrics?.unique_visitors ?? 0, prev?.unique_visitors),
            color: '#3b82f6',
            bars: kpiSeriesMap.visitors,
            chartable: true,
          },
          {
            key: 'events_per_profile',
            label: t('common.eventsPerProfile'),
            icon: <Layers className="size-3.5 text-muted-foreground" />,
            display: <NumberTicker value={eventsPerProfile} decimals={2} />,
            previousDisplay:
              prevEventsPerProfile !== undefined ? prevEventsPerProfile.toFixed(2) : null,
            delta: computeDeltaPct(eventsPerProfile, prevEventsPerProfile),
            color: '#8b5cf6',
            bars: kpiSeriesMap.depth_per_visitor,
            chartable: true,
          },
          {
            key: 'revenue',
            label: t('common.revenue'),
            icon: <DollarSign className="size-3.5 text-muted-foreground" />,
            display: <span className="break-words">{formatRevenue(metrics?.revenue_by_currency)}</span>,
            previousDisplay: prevRevDisplay,
            delta: singleUnit
              ? computeDeltaPct(metrics?.total_revenue ?? 0, prev?.revenue_by_currency[singleUnit])
              : null,
            color: '#10b981',
            bars: kpiSeriesMap.revenue,
            chartable: units.length <= 1,
          },
        ]
      : normalizedType === 'app'
        ? [
            {
              key: 'visitors',
              label: t('common.activeUsers'),
              icon: <Users className="size-3.5 text-muted-foreground" />,
              display: <NumberTicker value={metrics?.unique_visitors ?? 0} />,
              previousDisplay: prev ? prev.unique_visitors.toLocaleString() : null,
              delta: computeDeltaPct(metrics?.unique_visitors ?? 0, prev?.unique_visitors),
              color: '#3b82f6',
              bars: kpiSeriesMap.visitors,
              chartable: true,
            },
            {
              key: 'sessions',
              label: t('common.sessions'),
              icon: <Activity className="size-3.5 text-muted-foreground" />,
              display: <NumberTicker value={metrics?.total_sessions ?? 0} />,
              previousDisplay: prev ? prev.total_sessions.toLocaleString() : null,
              delta: computeDeltaPct(metrics?.total_sessions ?? 0, prev?.total_sessions),
              color: '#14b8a6',
              bars: kpiSeriesMap.sessions,
              chartable: true,
            },
            {
              key: 'pageviews',
              label: t('common.screenViews'),
              icon: <Eye className="size-3.5 text-muted-foreground" />,
              display: <NumberTicker value={metrics?.pageviews ?? 0} />,
              previousDisplay: prev ? prev.pageviews.toLocaleString() : null,
              delta: computeDeltaPct(metrics?.pageviews ?? 0, prev?.pageviews),
              color: '#06b6d4',
              bars: kpiSeriesMap.pageviews,
              chartable: true,
            },
            {
              key: 'pages_per_session',
              label: t('common.screensPerSession'),
              icon: <Layers className="size-3.5 text-muted-foreground" />,
              display: <NumberTicker value={pagesPerSession} decimals={2} />,
              previousDisplay:
                prevPagesPerSession !== undefined ? prevPagesPerSession.toFixed(2) : null,
              delta: computeDeltaPct(pagesPerSession, prevPagesPerSession),
              color: '#8b5cf6',
              bars: kpiSeriesMap.pages_per_session,
              chartable: true,
            },
            {
              key: 'duration',
              label: t('common.avgDuration'),
              icon: <Clock className="size-3.5 text-muted-foreground" />,
              display: <span>{formatDuration(metrics?.avg_session_duration_ms ?? 0)}</span>,
              previousDisplay: prev ? formatDuration(prev.avg_session_duration_ms) : null,
              delta: computeDeltaPct(
                metrics?.avg_session_duration_ms ?? 0,
                prev?.avg_session_duration_ms,
              ),
              color: '#f59e0b',
              customVisual: (
                <MiniDurationGauge
                  durationMs={metrics?.avg_session_duration_ms ?? 0}
                  previousMs={prev?.avg_session_duration_ms}
                />
              ),
              chartable: false,
            },
            {
              key: 'revenue',
              label: t('common.revenue'),
              icon: <DollarSign className="size-3.5 text-muted-foreground" />,
              display: <span className="break-words">{formatRevenue(metrics?.revenue_by_currency)}</span>,
              previousDisplay: prevRevDisplay,
              delta: singleUnit
                ? computeDeltaPct(metrics?.total_revenue ?? 0, prev?.revenue_by_currency[singleUnit])
                : null,
              color: '#10b981',
              bars: kpiSeriesMap.revenue,
              chartable: units.length <= 1,
            },
          ]
        : [
            {
              key: 'visitors',
              label: t('common.visitors'),
              icon: <Users className="size-3.5 text-muted-foreground" />,
              display: <NumberTicker value={metrics?.unique_visitors ?? 0} />,
              previousDisplay: prev ? prev.unique_visitors.toLocaleString() : null,
              delta: computeDeltaPct(metrics?.unique_visitors ?? 0, prev?.unique_visitors),
              color: '#3b82f6',
              bars: kpiSeriesMap.visitors,
              chartable: true,
            },
            {
              key: 'sessions',
              label: t('common.sessions'),
              icon: <Activity className="size-3.5 text-muted-foreground" />,
              display: <NumberTicker value={metrics?.total_sessions ?? 0} />,
              previousDisplay: prev ? prev.total_sessions.toLocaleString() : null,
              delta: computeDeltaPct(metrics?.total_sessions ?? 0, prev?.total_sessions),
              color: '#14b8a6',
              bars: kpiSeriesMap.sessions,
              chartable: true,
            },
            {
              key: 'pageviews',
              label: t('common.pageviews'),
              icon: <Eye className="size-3.5 text-muted-foreground" />,
              display: <NumberTicker value={metrics?.pageviews ?? 0} />,
              previousDisplay: prev ? prev.pageviews.toLocaleString() : null,
              delta: computeDeltaPct(metrics?.pageviews ?? 0, prev?.pageviews),
              color: '#06b6d4',
              bars: kpiSeriesMap.pageviews,
              chartable: true,
            },
            {
              key: 'pages_per_session',
              label: t('common.pagesPerSession'),
              icon: <Layers className="size-3.5 text-muted-foreground" />,
              display: <NumberTicker value={pagesPerSession} decimals={2} />,
              previousDisplay:
                prevPagesPerSession !== undefined ? prevPagesPerSession.toFixed(2) : null,
              delta: computeDeltaPct(pagesPerSession, prevPagesPerSession),
              color: '#8b5cf6',
              bars: kpiSeriesMap.pages_per_session,
              chartable: true,
            },
            {
              key: 'bounce_rate',
              label: t('common.bounceRate'),
              icon: <TrendingDown className="size-3.5 text-muted-foreground" />,
              display: (
                <NumberTicker
                  value={Number((metrics?.bounce_rate ?? 0).toFixed(1))}
                  decimals={1}
                  suffix="%"
                />
              ),
              previousDisplay: prev ? `${prev.bounce_rate.toFixed(1)}%` : null,
              delta: computeDeltaPct(metrics?.bounce_rate ?? 0, prev?.bounce_rate),
              inverted: true,
              color: '#f43f5e',
              customVisual: <MiniSplitGauge bounceRate={metrics?.bounce_rate ?? 0} />,
              chartable: false,
            },
            {
              key: 'duration',
              label: t('common.avgDuration'),
              icon: <Clock className="size-3.5 text-muted-foreground" />,
              display: <span>{formatDuration(metrics?.avg_session_duration_ms ?? 0)}</span>,
              previousDisplay: prev ? formatDuration(prev.avg_session_duration_ms) : null,
              delta: computeDeltaPct(
                metrics?.avg_session_duration_ms ?? 0,
                prev?.avg_session_duration_ms,
              ),
              color: '#f59e0b',
              customVisual: (
                <MiniDurationGauge
                  durationMs={metrics?.avg_session_duration_ms ?? 0}
                  previousMs={prev?.avg_session_duration_ms}
                />
              ),
              chartable: false,
            },
            {
              key: 'revenue',
              label: t('common.revenue'),
              icon: <DollarSign className="size-3.5 text-muted-foreground" />,
              display: <span className="break-words">{formatRevenue(metrics?.revenue_by_currency)}</span>,
              previousDisplay: prevRevDisplay,
              delta: singleUnit
                ? computeDeltaPct(metrics?.total_revenue ?? 0, prev?.revenue_by_currency[singleUnit])
                : null,
              color: '#10b981',
              bars: kpiSeriesMap.revenue,
              chartable: units.length <= 1,
            },
            {
              key: 'ai_geo',
              label: `${t('overview.aiShare')} (GEO)`,
              icon: <Sparkles className="size-3.5 text-blue-400" />,
              trailing: (
                <ArrowRight className="size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
              ),
              display: <span>{aiSharePct}%</span>,
              color: '#818cf8',
              bars: kpiSeriesMap.ai_search,
              onClick: () => onNavigate('geo'),
            },
          ];
  const liveEvents30m = live.per_minute.reduce((a, b) => a + b, 0);
  const activeTile = metricTiles.find((m) => m.key === activeMetric) ?? metricTiles[0];
  const effectiveChartMode: 'bars' | 'line' =
    comparePeriod || showRevenueOverlay ? 'line' : detailChartMode;

  return (
    <div className="min-h-full">
      {/* 1. OpenPanel Sticky Toolbar (Range + Interval + Filter + Live Counter + Share) */}
      <PageStickyHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <SidebarToggle />
            <DateRangePicker value={range} onChange={onChangeRange} />

            <GranularityControl
              range={range}
              value={interval}
              onChange={setIntervalMode}
            />

            <Button
              size="sm"
              variant="outline"
              className={cn(
                'h-8 gap-1.5 text-xs',
                (showAddFilter || filters.length > 0) &&
                  'border-blue-500/50 bg-blue-500/10 text-blue-400 hover:bg-blue-500/15 hover:text-blue-300',
              )}
              onClick={() => {
                setEditingFilter(null);
                setShowAddFilter((v) => !v);
              }}
            >
              <Filter className="size-3.5" />
              <span>{t('common.filter')}</span>
              {filters.length > 0 && (
                <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-blue-500 px-1 font-mono text-[10px] font-semibold text-white tabular-nums">
                  {filters.length}
                </span>
              )}
            </Button>

            {normalizedType !== 'backend' && onChangeBotFilter && (
              <DropdownMenu>
                <DropdownMenuTrigger>
                  <Button
                    size="sm"
                    variant="outline"
                    className={cn(
                      'h-8 gap-1.5 text-xs',
                      botFilter === 'only' &&
                        'border-amber-500/50 bg-amber-500/10 text-amber-500 hover:bg-amber-500/15 hover:text-amber-400',
                      botFilter === 'include' &&
                        'border-border/80 text-muted-foreground',
                    )}
                  >
                    {botFilter === 'only' ? (
                      <Bot className="size-3.5" />
                    ) : botFilter === 'include' ? (
                      <Users className="size-3.5" />
                    ) : (
                      <ShieldCheck className="size-3.5 text-emerald-500" />
                    )}
                    <span>{t(`overview.botFilter.${botFilter}`)}</span>
                    <ChevronDown className="size-3 opacity-60" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-64">
                  {(['exclude', 'include', 'only'] as const).map((mode) => (
                    <DropdownMenuItem
                      key={mode}
                      onSelect={() => onChangeBotFilter(mode)}
                      className="flex items-start justify-between gap-2 py-2"
                    >
                      <div className="flex flex-col gap-0.5">
                        <span className="text-xs font-medium">
                          {t(`overview.botFilter.${mode}`)}
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          {t(`overview.botFilter.${mode}Desc`)}
                        </span>
                      </div>
                      {botFilter === mode && (
                        <Check className="mt-0.5 size-3.5 shrink-0 text-blue-500" />
                      )}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onNavigate('realtime')}
              className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-md border border-border/80 bg-card px-2.5 text-xs font-medium transition-colors hover:bg-muted/60"
            >
              <span className="relative flex size-2">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
              </span>
              <span className="font-mono tabular-nums">
                {normalizedType === 'backend'
                  ? `${t('realtime.totalEvents', { count: liveEvents30m })} / 30m`
                  : t('overview.onlineNow', { count: live.online_visitors })}
              </span>
            </button>

            {shareUrl ? (
              <div className="flex h-8 items-center gap-1.5 rounded-md border border-border bg-card px-2 text-xs">
                <a
                  href={shareUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="max-w-44 truncate font-mono text-[11px] text-blue-400 hover:underline"
                >
                  {shareUrl}
                </a>
                <CopyButton value={shareUrl} />
              </div>
            ) : canWrite ? (
              <Button size="sm" variant="outline" className="h-8 text-xs" onClick={handleQuickShare}>
                <Link2 className="size-3.5" />
                {t('overview.createShareLink')}
              </Button>
            ) : null}

            <RefreshButton onRefresh={onRefresh} />
          </div>
        </div>

        {/* Structured Overview Filter Builder + Interactive Filter Chips */}
        {showAddFilter && (
          <OverviewFilterPanel
            clientId={clientId}
            projectType={normalizedType}
            range={range}
            filters={filters}
            editingRule={editingFilter}
            onChangeFilters={setFilters}
            onClose={() => {
              setShowAddFilter(false);
              setEditingFilter(null);
            }}
          />
        )}

        <OverviewActiveFilterChips
          filters={filters}
          projectType={normalizedType}
          onEdit={(rule) => {
            setEditingFilter(rule);
            setShowAddFilter(true);
          }}
          onInvertOp={handleInvertFilterOp}
          onRemove={(id) => setFilters((prev) => prev.filter((f) => f.id !== id))}
          onClearAll={() => setFilters([])}
          onAddMore={() => {
            setEditingFilter(null);
            setShowAddFilter(true);
          }}
        />
      </PageStickyHeader>

      {/* 2. Exact OpenPanel 6-Column Grid (`grid grid-cols-6 gap-4 p-4`) */}
      <div className="grid grid-cols-6 gap-4 p-4">
        {shouldShowProjectOnboarding({
          loading,
          clientId,
          totalEvents: metrics?.total_events,
          filterCount: filters.length,
          botFilter: effectiveBotFilter,
          projectHasEvents: projectHasEventsQuery.data?.has_events,
        }) && (
          <div className="col-span-6">
            {sdkClientId ? (
              <ProjectOnboardingCard
                clientId={sdkClientId}
                dashboardClientId={clientId}
                projectType={projectType}
                onEventArrived={onRefresh}
              />
            ) : (
              <p className="text-sm text-muted-foreground">{t('settings.sdk.needWrite')}</p>
            )}
          </div>
        )}

        {canWrite && (syntheticProfilesQuery.data?.length ?? 0) > 0 && (
          <div className="col-span-6 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs">
            <span className="text-amber-600 dark:text-amber-300">
              {t('overview.sampleDataBanner')}
            </span>
            <Button
              size="sm"
              variant="outline"
              className="h-7 border-amber-500/40 text-xs"
              disabled={clearingSample}
              onClick={async () => {
                setClearingSample(true);
                try {
                  const res = await trackdockApi.clearSampleData(clientId);
                  toast.success(
                    t('settings.clearSampleDataToast', { count: res.deletedEvents }),
                  );
                  await onRefresh();
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : 'Failed to clear sample data');
                } finally {
                  setClearingSample(false);
                }
              }}
            >
              {t('settings.clearSampleData')}
            </Button>
          </div>
        )}

        {/* Hero Block: Unwrapped Rounded SaaS KPI Strip + Flush Detail Chart */}
        <div className="col-span-6 space-y-3.5">
          <SaasKpiStrip
            tiles={metricTiles}
            activeKey={activeMetric}
            onSelect={(key) => setActiveMetric(key as MetricTabKey)}
            layoutId="overview-kpi-active-ring"
            columnsClassName={profile.overview.kpiColumnsClass}
            fromPrefix="vs"
          />

          {/* Rounded Detail Panel directly beneath the KPI cards */}
          <div className="rounded-2xl border border-border/80 bg-card p-4">
            <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span
                    className="size-2 rounded-full"
                    style={{ backgroundColor: activeTile?.color ?? '#3b82f6' }}
                  />
                  <span>{activeTile?.label}</span>
                  <span className="font-mono text-[11px] opacity-75">
                    · {formatTimeRangeLabel(range, t, locale, timezone)} / {formatBucketOptionLabel(interval, t)}
                  </span>
                  {loading && <span className="font-mono text-[10px]">{t('common.syncing')}</span>}
                </div>
                <div className="mt-1 flex flex-wrap items-baseline gap-2.5">
                  <span className="font-mono text-2xl font-semibold tracking-tight text-foreground tabular-nums">
                    {activeTile?.display}
                  </span>
                  <DeltaChip deltaPct={activeTile?.delta ?? null} inverted={activeTile?.inverted} />
                  {activeTile?.previousDisplay && (
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      vs {activeTile.previousDisplay}
                    </span>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <div className="inline-flex rounded-full border border-border/80 bg-muted/30 p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setDetailChartMode('line')}
                    className={cn(
                      'inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 font-medium transition-colors',
                      effectiveChartMode === 'line'
                        ? 'bg-foreground text-background'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <TrendingUp className="size-3" />
                    {t('overview.chart.line')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setComparePeriod(false);
                      setShowRevenueOverlay(false);
                      setDetailChartMode('bars');
                    }}
                    className={cn(
                      'inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 font-medium transition-colors',
                      effectiveChartMode === 'bars'
                        ? 'bg-foreground text-background'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <BarChart3 className="size-3" />
                    {t('overview.chart.bars')}
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => setComparePeriod((v) => !v)}
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors',
                    comparePeriod
                      ? 'border-blue-500/50 bg-blue-500/15 text-blue-400'
                      : 'border-border text-muted-foreground hover:text-foreground',
                  )}
                >
                  <GitCompareArrows className="size-3" />
                  {t('overview.comparePeriod')}
                </button>
                {activeMetric !== 'revenue' && units.length <= 1 && (
                  <button
                    type="button"
                    onClick={() => setShowRevenueOverlay((v) => !v)}
                    className={cn(
                      'inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors',
                      showRevenueOverlay
                        ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-400'
                        : 'border-border text-muted-foreground hover:text-foreground',
                    )}
                  >
                    <DollarSign className="size-3" />
                    {t('overview.revenueOverlay')}
                  </button>
                )}
              </div>
            </div>

            {effectiveChartMode === 'bars' ? (
              <SaasPillBarChart
                categories={categories}
                values={chartSeries[0]?.values ?? [0]}
                color={activeTile?.color ?? '#3b82f6'}
                formatValue={(v) =>
                  activeMetric === 'revenue'
                    ? formatAmount(v, singleUnit)
                    : activeMetric === 'pages_per_session' || activeMetric === 'events_per_profile'
                      ? v.toFixed(2)
                      : Math.round(v).toLocaleString()
                }
                statsLabels={{
                  high: t('overview.stat.high'),
                  low: t('overview.stat.low'),
                  average: t('overview.stat.average'),
                  latest: t('overview.stat.latest'),
                }}
              />
            ) : (
              <LineChart
                series={chartSeries}
                categories={categories}
                variant="area"
                curve="monotone"
                label={t('nav.overview')}
                formatValue={(v) =>
                  activeMetric === 'revenue'
                    ? formatAmount(v, singleUnit)
                    : activeMetric === 'pages_per_session' || activeMetric === 'events_per_profile'
                      ? v.toFixed(2)
                      : Math.round(v).toLocaleString()
                }
              />
            )}
          </div>
        </div>

        {/* Project-Type Specific Breakdown Matrix */}
        {normalizedType === 'web' && (
          <>
            {/* Web Row 1: Sources (9 tabs) + Pages */}
            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <div className="shrink-0 border-b border-border/80 px-3">
                <Tabs
                  value={sourceTab}
                  onValueChange={(v) => setSourceTab(v as SourceDimensionTab)}
                  variant="underline"
                >
                  <TabsList className="flex w-full gap-0.5 overflow-x-auto border-b-0">
                    <TabsTrigger value="refs" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.refs')}</TabsTrigger>
                    <TabsTrigger value="urls" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.urls')}</TabsTrigger>
                    <TabsTrigger value="ai_engines" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.aiEngines')}</TabsTrigger>
                    <TabsTrigger value="types" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.types')}</TabsTrigger>
                    <TabsTrigger value="utm_source" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.utmSource')}</TabsTrigger>
                    <TabsTrigger value="utm_medium" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.utmMedium')}</TabsTrigger>
                    <TabsTrigger value="utm_campaign" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.utmCampaign')}</TabsTrigger>
                    <TabsTrigger value="utm_term" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.utmTerm')}</TabsTrigger>
                    <TabsTrigger value="utm_content" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.utmContent')}</TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
              <div className="shrink-0 border-b border-border/70 bg-muted/15 px-2.5 py-1">
                <Input
                  size="xs"
                  value={sourceSearch}
                  onChange={setSourceSearch}
                  placeholder={t('overview.searchSources')}
                  leftIcon={<Search className="size-3.5 text-muted-foreground" />}
                  classNames={{ field: 'border-0 bg-transparent ring-0' }}
                />
              </div>
              <OpDualRankTable
                rows={filteredSources}
                nameHeader={t('overview.col.referrer')}
                primaryHeader={t('overview.col.views')}
                secondaryHeader={t('overview.col.sess')}
                sortBy={sourceSort}
                onChangeSort={setSourceSort}
                renderIcon={(r) => (
                  <SourceRowIcon tab={sourceTab} value={r.filterKey} domainHint={r.domainHint} />
                )}
                isSelected={(r) => isFiltered(sourceFilterDim, r.filterKey)}
                onPick={(r) => toggleFilter(sourceFilterDim, r.filterKey)}
              />
            </OpWidget>

            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/80 px-3">
                <Tabs
                  value={pageTab}
                  onValueChange={(v) => setPageTab(v as typeof pageTab)}
                  variant="underline"
                >
                  <TabsList className="flex gap-1 border-b-0">
                    <TabsTrigger value="top" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.pages')}</TabsTrigger>
                    <TabsTrigger value="entry" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.entryPages')}</TabsTrigger>
                    <TabsTrigger value="exit" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.exitPages')}</TabsTrigger>
                  </TabsList>
                </Tabs>
                <button
                  type="button"
                  onClick={() => onNavigate('pages')}
                  className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                >
                  {t('overview.viewAll')} <ArrowRight className="size-3" />
                </button>
              </div>
              <div className="shrink-0 border-b border-border/70 bg-muted/15 px-2.5 py-1">
                <Input
                  size="xs"
                  value={pageSearch}
                  onChange={setPageSearch}
                  placeholder={t('overview.searchPages')}
                  leftIcon={<Search className="size-3.5 text-muted-foreground" />}
                  classNames={{ field: 'border-0 bg-transparent ring-0' }}
                />
              </div>
              <OpDualRankTable
                rows={filteredPages}
                mono
                nameHeader={t('overview.col.path')}
                primaryHeader={pageTab === 'top' ? t('overview.col.views') : t('overview.col.sess')}
                secondaryHeader={t('overview.col.sess')}
                hideSecondary={pageTab !== 'top'}
                sortBy={pageTab === 'top' ? pageSort : 'views'}
                onChangeSort={setPageSort}
                renderIcon={() => <PageRowIcon projectDomain={projectDomain} />}
                isSelected={(r) => isFiltered('path', r.filterKey)}
                onPick={(r) => toggleFilter('path', r.filterKey)}
              />
            </OpWidget>

            {/* Web Row 2: Top Devices (7 tabs) + Top Events */}
            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <div className="shrink-0 overflow-x-auto border-b border-border/80 px-3 scrollbar-hide">
                <Tabs
                  value={techTab}
                  onValueChange={(v) => setTechTab(v as TechDimensionTab)}
                  variant="underline"
                >
                  <TabsList className="flex gap-1 border-b-0 whitespace-nowrap">
                    <TabsTrigger value="devices" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.devices')}</TabsTrigger>
                    <TabsTrigger value="browsers" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.browsers')}</TabsTrigger>
                    <TabsTrigger value="browser_version" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.browserVersion')}</TabsTrigger>
                    <TabsTrigger value="os" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.os')}</TabsTrigger>
                    <TabsTrigger value="os_version" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.osVersion')}</TabsTrigger>
                    <TabsTrigger value="brands" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.brands')}</TabsTrigger>
                    <TabsTrigger value="models" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.models')}</TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
              <div className="shrink-0 border-b border-border/70 bg-muted/15 px-2.5 py-1">
                <Input
                  size="xs"
                  value={techSearch}
                  onChange={setTechSearch}
                  placeholder={t('overview.searchDevices')}
                  leftIcon={<Search className="size-3.5 text-muted-foreground" />}
                  classNames={{ field: 'border-0 bg-transparent ring-0' }}
                />
              </div>
              <OpDualRankTable
                rows={filteredTech}
                mono={techTab === 'browser_version' || techTab === 'os_version' || techTab === 'models'}
                nameHeader={t('overview.col.device')}
                primaryHeader={t('overview.col.views')}
                secondaryHeader={t('overview.col.sess')}
                sortBy={techSort}
                onChangeSort={setTechSort}
                renderIcon={(r) => <TechRowIcon kind={techTab} value={r.label} />}
                isSelected={(r) => isFiltered(techFilterDimension, r.filterKey)}
                onPick={(r) => toggleFilter(techFilterDimension, r.filterKey)}
              />
            </OpWidget>

            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <OpWidgetHead
                className="shrink-0"
                title={t('overview.topEvents')}
                icon={<Zap className="size-3.5" />}
                actions={
                  <button
                    type="button"
                    onClick={() => onNavigate('events')}
                    className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                  >
                    {t('overview.viewAll')} <ArrowRight className="size-3" />
                  </button>
                }
              />
              <OpWidgetBody className="min-h-0 overflow-y-auto">
                <OpRankList
                  rows={businessEvents}
                  mono
                  renderIcon={(k) => <EventRowIcon name={k} />}
                  isSelected={(k) => isFiltered('name', k)}
                  onPick={(k) => toggleFilter('name', k)}
                />
              </OpWidgetBody>
            </OpWidget>

            {/* Web Row 3: Geography & Networks + Channel Mix Donut */}
            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <div className="flex shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-border/80 px-3 scrollbar-hide">
                <div className="flex items-center gap-2">
                  <span className="inline-flex shrink-0 items-center text-muted-foreground">
                    {geoView === 'list' && (geoTab === 'network_provider' || geoTab === 'asn') ? (
                      <Network className="size-3.5" />
                    ) : (
                      <Globe className="size-3.5" />
                    )}
                  </span>
                  <Tabs
                    value={geoTab}
                    onValueChange={(v) => {
                      setGeoTab(v as typeof geoTab);
                      setGeoView('list');
                    }}
                    variant="underline"
                  >
                    <TabsList className="flex gap-1 border-b-0 whitespace-nowrap">
                      <TabsTrigger value="countries" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.countries')}</TabsTrigger>
                      <TabsTrigger value="regions" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.regions')}</TabsTrigger>
                      <TabsTrigger value="cities" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.cities')}</TabsTrigger>
                      <TabsTrigger value="network_provider" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('network.provider')}</TabsTrigger>
                      <TabsTrigger value="asn" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('network.asn')}</TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>
                {renderGeoViewToggle()}
              </div>
              <OpWidgetBody className={geoView === 'map' ? 'flex min-h-0 flex-1 items-center overflow-hidden p-2' : 'min-h-0 overflow-y-auto'}>
                {geoView === 'map' ? (
                  renderGeoMap()
                ) : (
                  <OpRankList
                    rows={geos}
                    totalVisitors={
                      geoTab === 'network_provider' || geoTab === 'asn'
                        ? metrics?.unique_visitors
                        : undefined
                    }
                    mono={geoTab === 'asn'}
                    renderIcon={(k) =>
                      geoTab === 'network_provider' || geoTab === 'asn' ? (
                        <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                          <Network className="size-3.5" />
                        </span>
                      ) : (
                        <GeoRowIcon kind={geoTab} value={k} />
                      )
                    }
                    isSelected={(k) =>
                      isFiltered(
                        geoTab === 'countries'
                          ? 'country'
                          : geoTab === 'regions'
                            ? 'region'
                            : geoTab === 'cities'
                              ? 'city'
                              : geoTab,
                        k,
                      )
                    }
                    onPick={(k) =>
                      toggleFilter(
                        geoTab === 'countries'
                          ? 'country'
                          : geoTab === 'regions'
                            ? 'region'
                            : geoTab === 'cities'
                              ? 'city'
                              : geoTab,
                        k,
                      )
                    }
                  />
                )}
              </OpWidgetBody>
            </OpWidget>

            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <OpWidgetHead
                className="shrink-0"
                title={t('overview.channelMix')}
                actions={renderMixViewToggle()}
              />
              <OpWidgetBody className="flex min-h-0 items-center overflow-y-auto">
                {mixView === 'trend' ? (
                  renderMixTrend(t('overview.channelMix'))
                ) : channels.length > 0 ? (
                  <DonutChart
                    className="w-full"
                    segments={channels.map((c, i) => ({
                      id: c.key,
                      name: c.key,
                      color: ['#3b82f6', '#475569', '#64748b', '#94a3b8', '#cbd5e1'][i % 5],
                      value: Math.max(1, Math.round(c.value)),
                    }))}
                    onSelect={(id) => toggleFilter('session.channel', id)}
                    formatValue={(v) => v.toLocaleString()}
                    label={t('overview.channelMix')}
                  >
                    <div className="grid items-center gap-4 sm:grid-cols-[minmax(0,10.5rem)_1fr]">
                      <DonutChartPlot className="mx-auto w-full max-w-[10.5rem]">
                        <DonutChartCenter totalLabel={t('common.sessions')} />
                      </DonutChartPlot>
                      <DonutChartLegend />
                    </div>
                  </DonutChart>
                ) : (
                  <div className="w-full py-10 text-center text-xs text-muted-foreground">
                    {t('common.noData')}
                  </div>
                )}
              </OpWidgetBody>
            </OpWidget>
          </>
        )}

        {normalizedType === 'app' && (
          <>
            {/* App Row 1: Screens (Top/Entry/Exit) + Top Events */}
            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/80 px-3">
                <Tabs
                  value={pageTab}
                  onValueChange={(v) => setPageTab(v as typeof pageTab)}
                  variant="underline"
                >
                  <TabsList className="flex gap-1 border-b-0">
                    <TabsTrigger value="top" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.screens')}</TabsTrigger>
                    <TabsTrigger value="entry" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.entryPages')}</TabsTrigger>
                    <TabsTrigger value="exit" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.exitPages')}</TabsTrigger>
                  </TabsList>
                </Tabs>
                <button
                  type="button"
                  onClick={() => onNavigate('pages')}
                  className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                >
                  {t('overview.viewAll')} <ArrowRight className="size-3" />
                </button>
              </div>
              <div className="shrink-0 border-b border-border/70 bg-muted/15 px-2.5 py-1">
                <Input
                  size="xs"
                  value={pageSearch}
                  onChange={setPageSearch}
                  placeholder={t('overview.searchScreens')}
                  leftIcon={<Search className="size-3.5 text-muted-foreground" />}
                  classNames={{ field: 'border-0 bg-transparent ring-0' }}
                />
              </div>
              <OpDualRankTable
                rows={filteredPages}
                mono
                nameHeader={t('overview.col.screen')}
                primaryHeader={pageTab === 'top' ? t('overview.col.views') : t('overview.col.sess')}
                secondaryHeader={t('overview.col.sess')}
                hideSecondary={pageTab !== 'top'}
                sortBy={pageTab === 'top' ? pageSort : 'views'}
                onChangeSort={setPageSort}
                renderIcon={() => <PageRowIcon projectDomain={projectDomain} />}
                isSelected={(r) => isFiltered('path', r.filterKey)}
                onPick={(r) => toggleFilter('path', r.filterKey)}
              />
            </OpWidget>

            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <OpWidgetHead
                className="shrink-0"
                title={t('overview.topEvents')}
                icon={<Zap className="size-3.5" />}
                actions={
                  <button
                    type="button"
                    onClick={() => onNavigate('events')}
                    className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                  >
                    {t('overview.viewAll')} <ArrowRight className="size-3" />
                  </button>
                }
              />
              <OpWidgetBody className="min-h-0 overflow-y-auto">
                <OpRankList
                  rows={businessEvents}
                  mono
                  renderIcon={(k) => <EventRowIcon name={k} />}
                  isSelected={(k) => isFiltered('name', k)}
                  onPick={(k) => toggleFilter('name', k)}
                />
              </OpWidgetBody>
            </OpWidget>

            {/* App Row 2: App Versions & Devices (App Version first) + OS / Platform Mix Donut */}
            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <div className="shrink-0 overflow-x-auto border-b border-border/80 px-3 scrollbar-hide">
                <Tabs
                  value={techTab}
                  onValueChange={(v) => setTechTab(v as TechDimensionTab)}
                  variant="underline"
                >
                  <TabsList className="flex gap-1 border-b-0 whitespace-nowrap">
                    <TabsTrigger value="app_version" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.filter.field.appVersion')}</TabsTrigger>
                    <TabsTrigger value="build_number" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.buildNumber')}</TabsTrigger>
                    <TabsTrigger value="os" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.os')}</TabsTrigger>
                    <TabsTrigger value="os_version" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.osVersion')}</TabsTrigger>
                    <TabsTrigger value="models" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.models')}</TabsTrigger>
                    <TabsTrigger value="brands" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.brands')}</TabsTrigger>
                    <TabsTrigger value="devices" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.devices')}</TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
              <div className="shrink-0 border-b border-border/70 bg-muted/15 px-2.5 py-1">
                <Input
                  size="xs"
                  value={techSearch}
                  onChange={setTechSearch}
                  placeholder={t('overview.searchDevices')}
                  leftIcon={<Search className="size-3.5 text-muted-foreground" />}
                  classNames={{ field: 'border-0 bg-transparent ring-0' }}
                />
              </div>
              <OpDualRankTable
                rows={filteredTech}
                mono={
                  techTab === 'app_version' ||
                  techTab === 'build_number' ||
                  techTab === 'os_version' ||
                  techTab === 'models'
                }
                nameHeader={t('overview.col.device')}
                primaryHeader={t('overview.col.events')}
                secondaryHeader={t('overview.col.sess')}
                sortBy={techSort}
                onChangeSort={setTechSort}
                renderIcon={(r) => <TechRowIcon kind={techTab} value={r.label} />}
                isSelected={(r) => isFiltered(techFilterDimension, r.filterKey)}
                onPick={(r) => toggleFilter(techFilterDimension, r.filterKey)}
              />
            </OpWidget>

            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <OpWidgetHead
                className="shrink-0"
                title={t('overview.osMix')}
                actions={renderMixViewToggle()}
              />
              <OpWidgetBody className="flex min-h-0 items-center overflow-y-auto">
                {mixView === 'trend' ? (
                  renderMixTrend(t('overview.osMix'))
                ) : osMix.length > 0 ? (
                  <DonutChart
                    className="w-full"
                    segments={osMix.map((c, i) => ({
                      id: c.key,
                      name: c.key,
                      color: ['#3b82f6', '#10b981', '#8b5cf6', '#f59e0b', '#64748b'][i % 5],
                      value: Math.max(1, Math.round(c.value)),
                    }))}
                    onSelect={(id) => toggleFilter('os', id)}
                    formatValue={(v) => v.toLocaleString()}
                    label={t('overview.osMix')}
                  >
                    <div className="grid items-center gap-4 sm:grid-cols-[minmax(0,10.5rem)_1fr]">
                      <DonutChartPlot className="mx-auto w-full max-w-[10.5rem]">
                        <DonutChartCenter totalLabel={t('common.activeUsers')} />
                      </DonutChartPlot>
                      <DonutChartLegend />
                    </div>
                  </DonutChart>
                ) : (
                  <div className="w-full py-10 text-center text-xs text-muted-foreground">
                    {t('common.noData')}
                  </div>
                )}
              </OpWidgetBody>
            </OpWidget>

            {/* App Row 3: Geography & Networks + Campaigns & Locale */}
            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <div className="flex shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-border/80 px-3 scrollbar-hide">
                <div className="flex items-center gap-2">
                  <span className="inline-flex shrink-0 items-center text-muted-foreground">
                    {geoView === 'list' && (geoTab === 'network_provider' || geoTab === 'asn') ? (
                      <Network className="size-3.5" />
                    ) : (
                      <Globe className="size-3.5" />
                    )}
                  </span>
                  <Tabs
                    value={geoTab}
                    onValueChange={(v) => {
                      setGeoTab(v as typeof geoTab);
                      setGeoView('list');
                    }}
                    variant="underline"
                  >
                    <TabsList className="flex gap-1 border-b-0 whitespace-nowrap">
                      <TabsTrigger value="countries" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.countries')}</TabsTrigger>
                      <TabsTrigger value="regions" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.regions')}</TabsTrigger>
                      <TabsTrigger value="cities" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.cities')}</TabsTrigger>
                      <TabsTrigger value="network_provider" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('network.provider')}</TabsTrigger>
                      <TabsTrigger value="asn" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('network.asn')}</TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>
                {renderGeoViewToggle()}
              </div>
              <OpWidgetBody className={geoView === 'map' ? 'flex min-h-0 flex-1 items-center overflow-hidden p-2' : 'min-h-0 overflow-y-auto'}>
                {geoView === 'map' ? (
                  renderGeoMap()
                ) : (
                  <OpRankList
                    rows={geos}
                    totalVisitors={
                      geoTab === 'network_provider' || geoTab === 'asn'
                        ? metrics?.unique_visitors
                        : undefined
                    }
                    mono={geoTab === 'asn'}
                    renderIcon={(k) =>
                      geoTab === 'network_provider' || geoTab === 'asn' ? (
                        <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                          <Network className="size-3.5" />
                        </span>
                      ) : (
                        <GeoRowIcon kind={geoTab} value={k} />
                      )
                    }
                    isSelected={(k) =>
                      isFiltered(
                        geoTab === 'countries'
                          ? 'country'
                          : geoTab === 'regions'
                            ? 'region'
                            : geoTab === 'cities'
                              ? 'city'
                              : geoTab,
                        k,
                      )
                    }
                    onPick={(k) =>
                      toggleFilter(
                        geoTab === 'countries'
                          ? 'country'
                          : geoTab === 'regions'
                            ? 'region'
                            : geoTab === 'cities'
                              ? 'city'
                              : geoTab,
                        k,
                      )
                    }
                  />
                )}
              </OpWidgetBody>
            </OpWidget>

            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <div className="shrink-0 border-b border-border/80 px-3">
                <Tabs
                  value={sourceTab}
                  onValueChange={(v) => setSourceTab(v as SourceDimensionTab)}
                  variant="underline"
                >
                  <TabsList className="flex w-full gap-1 overflow-x-auto border-b-0">
                    <TabsTrigger value="utm_campaign" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.utmCampaign')}</TabsTrigger>
                    <TabsTrigger value="utm_source" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.utmSource')}</TabsTrigger>
                    <TabsTrigger value="utm_medium" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.utmMedium')}</TabsTrigger>
                    <TabsTrigger value="locale" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.locale')}</TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
              <div className="shrink-0 border-b border-border/70 bg-muted/15 px-2.5 py-1">
                <Input
                  size="xs"
                  value={sourceSearch}
                  onChange={setSourceSearch}
                  placeholder={t('overview.searchSources')}
                  leftIcon={<Search className="size-3.5 text-muted-foreground" />}
                  classNames={{ field: 'border-0 bg-transparent ring-0' }}
                />
              </div>
              <OpDualRankTable
                rows={filteredSources}
                mono={sourceTab === 'locale'}
                nameHeader={t('overview.col.campaign')}
                primaryHeader={t('overview.col.events')}
                secondaryHeader={t('overview.col.sess')}
                sortBy={sourceSort}
                onChangeSort={setSourceSort}
                renderIcon={(r) => (
                  <SourceRowIcon tab={sourceTab} value={r.filterKey} domainHint={r.domainHint} />
                )}
                isSelected={(r) => isFiltered(sourceFilterDim, r.filterKey)}
                onPick={(r) => toggleFilter(sourceFilterDim, r.filterKey)}
              />
            </OpWidget>
          </>
        )}

        {normalizedType === 'backend' && (
          <>
            {/* Backend Row 1: Top Events (dual-col Events / Profiles) + Endpoints (Events / Profiles) */}
            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <OpWidgetHead
                className="shrink-0"
                title={t('overview.topEvents')}
                icon={<Zap className="size-3.5" />}
                actions={
                  <button
                    type="button"
                    onClick={() => onNavigate('events')}
                    className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                  >
                    {t('overview.viewAll')} <ArrowRight className="size-3" />
                  </button>
                }
              />
              <div className="shrink-0 border-b border-border/70 bg-muted/15 px-2.5 py-1">
                <Input
                  size="xs"
                  value={eventsSearch}
                  onChange={setEventsSearch}
                  placeholder={t('overview.searchEvents')}
                  leftIcon={<Search className="size-3.5 text-muted-foreground" />}
                  classNames={{ field: 'border-0 bg-transparent ring-0' }}
                />
              </div>
              <OpDualRankTable
                rows={filteredBackendEvents}
                mono
                nameHeader={t('overview.col.event')}
                primaryHeader={t('overview.col.events')}
                secondaryHeader={t('overview.col.profiles')}
                sortBy={eventsSort}
                onChangeSort={setEventsSort}
                renderIcon={(r) => <EventRowIcon name={r.key} />}
                isSelected={(r) => isFiltered('name', r.filterKey)}
                onPick={(r) => toggleFilter('name', r.filterKey)}
              />
            </OpWidget>

            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <OpWidgetHead
                className="shrink-0"
                title={t('overview.endpoints')}
                icon={<Server className="size-3.5" />}
                actions={
                  <button
                    type="button"
                    onClick={() => onNavigate('events')}
                    className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                  >
                    {t('overview.viewAll')} <ArrowRight className="size-3" />
                  </button>
                }
              />
              <div className="shrink-0 border-b border-border/70 bg-muted/15 px-2.5 py-1">
                <Input
                  size="xs"
                  value={pageSearch}
                  onChange={setPageSearch}
                  placeholder={t('overview.searchEndpoints')}
                  leftIcon={<Search className="size-3.5 text-muted-foreground" />}
                  classNames={{ field: 'border-0 bg-transparent ring-0' }}
                />
              </div>
              <OpDualRankTable
                rows={filteredPages}
                mono
                nameHeader={t('overview.col.endpoint')}
                primaryHeader={t('overview.col.events')}
                secondaryHeader={t('overview.col.profiles')}
                sortBy={pageSort}
                onChangeSort={setPageSort}
                renderIcon={() => <Server className="size-3.5 shrink-0 text-muted-foreground" />}
                isSelected={(r) => isFiltered('path', r.filterKey)}
                onPick={(r) => toggleFilter('path', r.filterKey)}
              />
            </OpWidget>

            {/* Backend Row 2: Top Active Profiles + Event Mix Donut */}
            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <OpWidgetHead
                className="shrink-0"
                title={t('overview.topProfiles')}
                icon={<UserCircle className="size-3.5" />}
              />
              <div className="shrink-0 border-b border-border/70 bg-muted/15 px-2.5 py-1">
                <Input
                  size="xs"
                  value={profilesSearch}
                  onChange={setProfilesSearch}
                  placeholder={t('overview.searchProfiles')}
                  leftIcon={<Search className="size-3.5 text-muted-foreground" />}
                  classNames={{ field: 'border-0 bg-transparent ring-0' }}
                />
              </div>
              <OpWidgetBody className="min-h-0 overflow-y-auto">
                <OpRankList
                  rows={filteredTopProfiles}
                  mono
                  renderIcon={() => (
                    <UserCircle className="size-3.5 shrink-0 text-muted-foreground" />
                  )}
                  isSelected={(k) => isFiltered('profile_id', k)}
                  onPick={(k) => toggleFilter('profile_id', k)}
                />
              </OpWidgetBody>
            </OpWidget>

            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <OpWidgetHead
                className="shrink-0"
                title={t('overview.eventMix')}
                actions={renderMixViewToggle()}
              />
              <OpWidgetBody className="flex min-h-0 items-center overflow-y-auto">
                {mixView === 'trend' ? (
                  renderMixTrend(t('overview.eventMix'))
                ) : businessEvents.length > 0 ? (
                  <DonutChart
                    className="w-full"
                    segments={businessEvents.slice(0, 6).map((c, i) => ({
                      id: c.key,
                      name: c.key,
                      color: ['#06b6d4', '#3b82f6', '#8b5cf6', '#10b981', '#f59e0b', '#64748b'][i % 6],
                      value: Math.max(1, Math.round(c.value)),
                    }))}
                    onSelect={(id) => toggleFilter('name', id)}
                    formatValue={(v) => v.toLocaleString()}
                    label={t('overview.eventMix')}
                  >
                    <div className="grid items-center gap-4 sm:grid-cols-[minmax(0,10.5rem)_1fr]">
                      <DonutChartPlot className="mx-auto w-full max-w-[10.5rem]">
                        <DonutChartCenter totalLabel={t('common.events')} />
                      </DonutChartPlot>
                      <DonutChartLegend />
                    </div>
                  </DonutChart>
                ) : (
                  <div className="w-full py-10 text-center text-xs text-muted-foreground">
                    {t('common.noData')}
                  </div>
                )}
              </OpWidgetBody>
            </OpWidget>

            {/* Backend Row 3: Geography (Countries/Regions/Cities) + Event Sources Donut */}
            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <div className="flex shrink-0 items-center justify-between gap-2 overflow-x-auto border-b border-border/80 px-3 scrollbar-hide">
                <div className="flex items-center gap-2">
                  <span className="inline-flex shrink-0 items-center text-muted-foreground">
                    <Globe className="size-3.5" />
                  </span>
                  <Tabs
                    value={geoTab}
                    onValueChange={(v) => {
                      setGeoTab(v as typeof geoTab);
                      setGeoView('list');
                    }}
                    variant="underline"
                  >
                    <TabsList className="flex gap-1 border-b-0 whitespace-nowrap">
                      <TabsTrigger value="countries" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.countries')}</TabsTrigger>
                      <TabsTrigger value="regions" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.regions')}</TabsTrigger>
                      <TabsTrigger value="cities" className={OVERVIEW_TAB_TRIGGER_CLASS}>{t('overview.cities')}</TabsTrigger>
                    </TabsList>
                  </Tabs>
                </div>
                {renderGeoViewToggle()}
              </div>
              <OpWidgetBody className={geoView === 'map' ? 'flex min-h-0 flex-1 items-center overflow-hidden p-2' : 'min-h-0 overflow-y-auto'}>
                {geoView === 'map' ? (
                  renderGeoMap()
                ) : (
                  <OpRankList
                    rows={geos}
                    renderIcon={(k) => (
                      <GeoRowIcon
                        kind={geoTab === 'regions' || geoTab === 'cities' ? geoTab : 'countries'}
                        value={k}
                      />
                    )}
                    isSelected={(k) =>
                      isFiltered(
                        geoTab === 'regions' ? 'region' : geoTab === 'cities' ? 'city' : 'country',
                        k,
                      )
                    }
                    onPick={(k) =>
                      toggleFilter(
                        geoTab === 'regions' ? 'region' : geoTab === 'cities' ? 'city' : 'country',
                        k,
                      )
                    }
                  />
                )}
              </OpWidgetBody>
            </OpWidget>

            <OpWidget className="col-span-6 h-[380px] overflow-hidden md:col-span-3">
              <OpWidgetHead className="shrink-0" title={t('overview.eventSources')} />
              <OpWidgetBody className="flex min-h-0 items-center overflow-y-auto">
                {eventSources.length > 0 ? (
                  <DonutChart
                    className="w-full"
                    segments={eventSources.map((c, i) => ({
                      id: c.key,
                      name: c.key,
                      color: ['#3b82f6', '#10b981', '#8b5cf6', '#f59e0b', '#64748b'][i % 5],
                      value: Math.max(1, Math.round(c.value)),
                    }))}
                    onSelect={(id) => toggleFilter('source', id)}
                    formatValue={(v) => v.toLocaleString()}
                    label={t('overview.eventSources')}
                  >
                    <div className="grid items-center gap-4 sm:grid-cols-[minmax(0,10.5rem)_1fr]">
                      <DonutChartPlot className="mx-auto w-full max-w-[10.5rem]">
                        <DonutChartCenter totalLabel={t('common.activeProfiles')} />
                      </DonutChartPlot>
                      <DonutChartLegend />
                    </div>
                  </DonutChart>
                ) : (
                  <div className="py-10 text-center text-xs text-muted-foreground">
                    {t('common.noData')}
                  </div>
                )}
              </OpWidgetBody>
            </OpWidget>
          </>
        )}

        {/* Row 4: 12-Week Activity Heatmap + Peak Activity Distribution (`col-span-3` + `col-span-3`) */}
        <OpWidget className="col-span-6 lg:col-span-3">
          <OpWidgetHead
            title={
              normalizedType === 'backend'
                ? t('overview.eventActivity')
                : t('overview.activityHeatmap')
            }
            icon={<Radio className="size-3.5" />}
            actions={
              <div className="flex items-center gap-2.5">
                <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                  {t('realtime.totalEvents', { count: liveEvents30m })} / 30m
                </span>
                <div className="w-24 sm:w-28">
                  <Sparkline
                    data={live.per_minute.length >= 2 ? live.per_minute : [0, 0]}
                    label={
                      normalizedType === 'backend'
                        ? t('overview.eventActivity')
                        : t('overview.activityHeatmap')
                    }
                    variant="area"
                    curve="step"
                    color="#3b82f6"
                    height={22}
                  />
                </div>
              </div>
            }
          />
          <OpWidgetBody className="flex items-center justify-center overflow-x-auto py-4">
            <HeatCalendar
              weeks={12}
              endDate={new Date(heatEndIso)}
              values={heatValues}
              maxCount={heatMax}
              unit={
                normalizedType === 'backend'
                  ? t('common.events')
                  : normalizedType === 'app'
                    ? t('common.activeUsers')
                    : t('common.visitors')
              }
              color="#3b82f6"
            />
          </OpWidgetBody>
        </OpWidget>

        <OpWidget className="col-span-6 lg:col-span-3">
          <OpWidgetHead
            title={t('overview.peakActivity')}
            icon={<Clock className="size-3.5" />}
            actions={
              <div className="flex items-center gap-2">
                {((activityMode === 'hour' && hourlyActivity.peakHour) ||
                  (activityMode === 'weekday' && weekdayActivity.peakDay)) && (
                  <span className="hidden font-mono text-[11px] text-muted-foreground tabular-nums sm:inline">
                    {t('overview.peakActivity.peak', {
                      slot:
                        activityMode === 'hour'
                          ? (hourlyActivity.peakHour ?? '')
                          : (weekdayActivity.peakDay ?? ''),
                    })}
                  </span>
                )}
                <div className="inline-flex shrink-0 rounded-full border border-border/80 bg-muted/30 p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setActivityMode('hour')}
                    className={cn(
                      'cursor-pointer rounded-full px-2 py-0.5 font-medium transition-colors',
                      activityMode === 'hour'
                        ? 'bg-foreground text-background'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {t('overview.peakActivity.byHour')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setActivityMode('weekday')}
                    className={cn(
                      'cursor-pointer rounded-full px-2 py-0.5 font-medium transition-colors',
                      activityMode === 'weekday'
                        ? 'bg-foreground text-background'
                        : 'text-muted-foreground hover:text-foreground',
                    )}
                  >
                    {t('overview.peakActivity.byWeekday')}
                  </button>
                </div>
              </div>
            }
          />
          <OpWidgetBody className="flex flex-col justify-center">
            <BarChart
              series={[
                {
                  id: activityMode === 'hour' ? 'hourly' : 'weekday',
                  name:
                    activityMode === 'hour'
                      ? normalizedType === 'backend'
                        ? t('common.events')
                        : normalizedType === 'app'
                          ? t('common.screenViews')
                          : t('common.pageviews')
                      : normalizedType === 'backend'
                        ? t('overview.peakActivity.avgEvents')
                        : normalizedType === 'app'
                          ? t('overview.peakActivity.avgUsers')
                          : t('overview.peakActivity.avgVisitors'),
                  color: '#3b82f6',
                  values:
                    activityMode === 'hour' ? hourlyActivity.values : weekdayActivity.values,
                },
              ]}
              categories={
                activityMode === 'hour'
                  ? hourlyActivity.categories
                  : weekdayActivity.categories
              }
              formatValue={(v) =>
                activityMode === 'hour' ? Math.round(v).toLocaleString() : v.toLocaleString()
              }
              label={t('overview.peakActivity')}
            >
              <BarChartPlot height={192} />
              <BarChartTooltip />
            </BarChart>
          </OpWidgetBody>
        </OpWidget>
      </div>
    </div>
  );
}

function OpDualRankTable({
  rows,
  mono,
  nameHeader,
  primaryHeader,
  secondaryHeader,
  hideSecondary = false,
  sortBy,
  onChangeSort,
  renderIcon,
  isSelected,
  onPick,
}: {
  rows: DualRankRow[];
  mono?: boolean;
  nameHeader: string;
  primaryHeader: string;
  secondaryHeader: string;
  hideSecondary?: boolean;
  sortBy: 'views' | 'secondary';
  onChangeSort: (next: 'views' | 'secondary') => void;
  renderIcon: (row: DualRankRow) => React.ReactNode;
  isSelected: (row: DualRankRow) => boolean;
  onPick: (row: DualRankRow) => void;
}) {
  const t = useT();
  const maxVal = Math.max(
    ...rows.map((r) => (!hideSecondary && sortBy === 'secondary' ? r.secondary : r.views)),
    1,
  );
  const gridCols = hideSecondary ? 'grid-cols-[1fr_72px]' : 'grid-cols-[1fr_64px_64px]';

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* OpenPanel-style sortable header strip */}
      <div className={cn('grid shrink-0 items-center border-b border-border/70 px-3.5 py-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground', gridCols)}>
        <span className="truncate">{nameHeader}</span>
        <button
          type="button"
          onClick={() => onChangeSort('views')}
          className={cn(
            'inline-flex cursor-pointer items-center justify-end gap-0.5 transition-colors hover:text-foreground',
            (hideSecondary || sortBy === 'views') && 'text-foreground',
          )}
        >
          <span>{primaryHeader}</span>
          <ChevronDown className={cn('size-3', hideSecondary || sortBy === 'views' ? 'opacity-100' : 'opacity-40')} />
        </button>
        {!hideSecondary && (
          <button
            type="button"
            onClick={() => onChangeSort('secondary')}
            className={cn(
              'inline-flex cursor-pointer items-center justify-end gap-0.5 transition-colors hover:text-foreground',
              sortBy === 'secondary' && 'text-foreground',
            )}
          >
            <span>{secondaryHeader}</span>
            <ChevronDown className={cn('size-3', sortBy === 'secondary' ? 'opacity-100' : 'opacity-40')} />
          </button>
        )}
      </div>

      {rows.length === 0 ? (
        <div className="flex flex-1 items-center justify-center py-10 text-center text-xs text-muted-foreground">
          {t('overview.noMatchingRows')}
        </div>
      ) : (
        <div className="min-h-0 flex-1 divide-y divide-border/40 overflow-y-auto">
          {rows.map((row) => {
            const active = isSelected(row);
            const metric = !hideSecondary && sortBy === 'secondary' ? row.secondary : row.views;
            const barWidth = Math.max(2, Math.round((metric / maxVal) * 100));
            return (
              <button
                key={row.key}
                type="button"
                onClick={() => onPick(row)}
                className={cn(
                  'group relative grid w-full cursor-pointer items-center px-3.5 py-2 text-left text-xs transition-colors',
                  gridCols,
                  active ? 'bg-blue-500/15' : 'hover:bg-muted/35',
                )}
              >
                <div
                  className={cn(
                    'pointer-events-none absolute inset-y-0.5 left-0 rounded-r transition-all',
                    active ? 'bg-blue-500/20' : 'bg-muted/45',
                  )}
                  style={{ width: `${barWidth}%` }}
                />
                <span className="relative z-10 flex min-w-0 items-center gap-2.5 pr-2">
                  {renderIcon(row)}
                  <span className={cn('truncate font-medium text-foreground', mono && 'font-mono text-[11.5px]')}>
                    {row.label}
                  </span>
                </span>
                <span className="relative z-10 text-right font-mono text-xs font-medium text-foreground tabular-nums">
                  {row.views.toLocaleString()}
                </span>
                {!hideSecondary && (
                  <span className="relative z-10 text-right font-mono text-xs text-muted-foreground tabular-nums">
                    {row.secondary.toLocaleString()}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function OpRankList({
  rows,
  totalVisitors,
  mono,
  renderIcon,
  isSelected,
  onPick,
}: {
  rows: BreakdownRowDto[];
  totalVisitors?: number;
  mono?: boolean;
  renderIcon?: (key: string) => React.ReactNode;
  isSelected: (key: string) => boolean;
  onPick: (key: string) => void;
}) {
  const t = useT();
  if (rows.length === 0) {
    return (
      <div className="py-8 text-center text-xs text-muted-foreground">
        {t('overview.noMatchingRows')}
      </div>
    );
  }
  const total = (totalVisitors ?? rows.reduce((acc, r) => acc + r.value, 0)) || 1;
  const max = rows[0]?.value || 1;

  return (
    <div className="space-y-1">
      {rows.map((row) => {
        const active = isSelected(row.key);
        const pct = Math.round((row.value / total) * 100);
        const barWidth = Math.max(3, Math.round((row.value / max) * 100));
        return (
          <button
            key={row.key}
            title={row.key}
            type="button"
            onClick={() => onPick(row.key)}
            className={cn(
              'group relative flex w-full cursor-pointer items-center justify-between overflow-hidden rounded px-2.5 py-1.5 text-left text-xs transition-colors',
              active
                ? 'bg-blue-500/15 ring-1 ring-blue-500/50'
                : 'hover:bg-muted/40',
            )}
          >
            <div
              className={cn(
                'pointer-events-none absolute inset-y-0 left-0 rounded-r transition-all',
                active ? 'bg-blue-500/20' : 'bg-muted/60',
              )}
              style={{ width: `${barWidth}%` }}
            />
            <span className="relative z-10 flex min-w-0 items-center gap-2 pr-3">
              {renderIcon?.(row.key)}
              <span className={cn('truncate font-medium', mono && 'font-mono')}>
                {row.key}
              </span>
            </span>
            <span className="relative z-10 flex shrink-0 items-center gap-2.5 font-mono text-[11px] tabular-nums">
              <span className="font-medium text-foreground">
                {Math.round(row.value).toLocaleString()}
              </span>
              <span className="w-8 text-right text-muted-foreground">{pct}%</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
