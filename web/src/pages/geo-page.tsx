import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  Bot,
  ChevronRight,
  Cpu,
  ExternalLink,
  FileSearch,
  Globe,
  Layers,
  Radar,
  Search,
  ShieldAlert,
  Sparkles,
  Zap,
} from 'lucide-react';
import { CrawlerBrandIcon, SourceRowIcon } from '@/components/analytics-icons';
import { BarChart } from '@/components/charts/bar-chart';
import {
  DonutChart,
  DonutChartCenter,
  DonutChartLegend,
  DonutChartPlot,
} from '@/components/charts/donut-chart';
import { LineChart } from '@/components/charts/line-chart';
import { GranularityControl } from '@/components/date-range-picker';
import { GscPanel } from '@/components/gsc-panel';
import {
  AnimatedBadge,
  type AnimatedBadgeStatus,
} from '@/components/motion/animated-badge';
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
import {
  CenterMorphModal,
  CenterMorphModalClose,
  CenterMorphModalContent,
} from '@/components/motion/center-morph-modal';
import { Input } from '@/components/motion/input';
import { NumberTicker } from '@/components/motion/number-ticker';
import { Table } from '@/components/motion/table';
import type { TableColumn } from '@/components/motion/table/types';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import {
  buildDateRange,
  formatRevenue,
  trackdockApi,
  type AiModelStatDto,
  type CrawlerSourceStatDto,
  type GeoAuditResultDto,
  type GeoPageRowDto,
  type GeoPageStatusKey,
  type SearchEngineStatDto,
  type TimeBucketKey,
  type TimeRangeKey,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';
import { getAllowedBuckets, getDefaultBucket } from '@/lib/date-range';
import { bucketLabels, useProjectTimezone } from '@/lib/timezone';

type StatusFilter = 'all' | GeoPageStatusKey;
type SearchEngineCategoryFilter = 'all' | 'organic_search' | 'ai_search';

function formatDurationShort(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec <= 0) return '—';
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

function statusBadgeTone(status: GeoPageStatusKey): AnimatedBadgeStatus {
  switch (status) {
    case 'performing':
      return 'success';
    case 'blocked':
      return 'danger';
    case 'crawled_no_referrals':
      return 'warning';
    case 'under_crawled':
      return 'info';
    default:
      return 'neutral';
  }
}

function httpCodeTone(code: number): AnimatedBadgeStatus {
  if (code >= 500) return 'danger';
  if (code >= 400) return 'warning';
  if (code >= 300) return 'info';
  if (code >= 200) return 'success';
  return 'neutral';
}

function totalRevenueSortKey(row: GeoPageRowDto): number {
  return Object.values(row.ai_revenue_by_currency).reduce((acc, v) => acc + v, 0);
}

function searchEngineRevenueSortKey(row: SearchEngineStatDto): number {
  return Object.values(row.revenue_by_currency).reduce((acc, v) => acc + v, 0);
}

function findingTone(severity: 'pass' | 'warn' | 'fail'): AnimatedBadgeStatus {
  if (severity === 'pass') return 'success';
  if (severity === 'fail') return 'danger';
  return 'warning';
}

function robotsVerdictTone(
  verdict: 'allowed' | 'disallowed' | 'unspecified',
): AnimatedBadgeStatus {
  if (verdict === 'allowed') return 'success';
  if (verdict === 'disallowed') return 'danger';
  return 'neutral';
}

export function GeoPage({
  clientId,
  projectDomain = '',
  canWrite = true,
  range = '30d',
  refreshTick,
}: {
  clientId: string;
  projectDomain?: string;
  canWrite?: boolean;
  range?: TimeRangeKey;
  refreshTick: number;
}) {
  const t = useT();
  const timezone = useProjectTimezone();
  const queryClient = useQueryClient();

  const [activeTab, setActiveTab] = useState<'geo' | 'seo'>(() => {
    if (typeof window === 'undefined') return 'geo';
    const params = new URLSearchParams(window.location.search);
    if (params.get('tab') === 'seo' || params.has('gsc') || params.has('gsc_error')) {
      return 'seo';
    }
    return 'geo';
  });

  const handleTabChange = (next: string) => {
    const val: 'geo' | 'seo' = next === 'seo' ? 'seo' : 'geo';
    setActiveTab(val);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (val === 'seo') {
        url.searchParams.set('tab', 'seo');
      } else {
        url.searchParams.delete('tab');
      }
      window.history.replaceState({}, '', url.toString());
    }
  };

  const [bucket, setBucket] = useState<TimeBucketKey>(() =>
    getDefaultBucket(range, Date.now(), timezone),
  );
  const [pathSearch, setPathSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [engineCategory, setEngineCategory] = useState<SearchEngineCategoryFilter>('all');
  const [selectedRow, setSelectedRow] = useState<GeoPageRowDto | null>(null);
  const [auditOrigin, setAuditOrigin] = useState(projectDomain);
  const [auditResult, setAuditResult] = useState<GeoAuditResultDto | null>(null);
  const [auditing, setAuditing] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [sendingLlm, setSendingLlm] = useState(false);

  useEffect(() => {
    setAuditOrigin(projectDomain);
    setAuditResult(null);
  }, [clientId, projectDomain]);

  // Keep granularity within the allowed options whenever range or timezone changes.
  useEffect(() => {
    const allowed = getAllowedBuckets(range, Date.now(), timezone);
    setBucket((prev) =>
      allowed.includes(prev) ? prev : getDefaultBucket(range, Date.now(), timezone),
    );
  }, [range, timezone]);

  const dateRange = useMemo(
    () => buildDateRange(range, Date.now(), timezone),
    [range, refreshTick, timezone],
  );

  const geoEnabled = Boolean(clientId) && activeTab === 'geo';

  const summaryQuery = useQuery({
    queryKey: ['geo-summary', clientId, timezone, range, refreshTick] as const,
    enabled: geoEnabled,
    queryFn: ({ signal }) => trackdockApi.crawlerSummary(clientId, dateRange, signal),
  });

  const enginesQuery = useQuery({
    queryKey: ['geo-engines', clientId, timezone, range, refreshTick] as const,
    enabled: geoEnabled,
    queryFn: ({ signal }) =>
      trackdockApi.queryBreakdown(
        clientId,
        {
          range: dateRange,
          // PR #31 requires `event_name: 'screen_view'` and `agg: 'count'` for session-level
          // breakdowns; the response includes both `value` (views) and `sessions` (visits).
          dimension: { kind: 'session', name: 'ai_engine' },
          event_name: 'screen_view',
          agg: 'count',
          filters: [{ field: { kind: 'session', name: 'ai_engine' }, op: 'is_set' }],
          limit: 10,
        },
        signal,
      ),
  });

  const llmQuery = useQuery({
    queryKey: ['geo-llm', clientId, timezone, range, refreshTick] as const,
    enabled: geoEnabled,
    queryFn: () => trackdockApi.aiObservability(clientId, dateRange),
  });

  const pagesQuery = useQuery({
    queryKey: ['geo-pages', clientId, timezone, range, refreshTick] as const,
    enabled: geoEnabled,
    queryFn: ({ signal }) => trackdockApi.geoPages(clientId, dateRange, 100, signal),
  });

  const trendsQuery = useQuery({
    queryKey: ['geo-trends', clientId, timezone, range, bucket, refreshTick] as const,
    enabled: geoEnabled,
    queryFn: ({ signal }) => trackdockApi.geoTrends(clientId, dateRange, bucket, signal),
  });

  const searchEnginesQuery = useQuery({
    queryKey: ['geo-search-engines', clientId, timezone, range, refreshTick] as const,
    enabled: geoEnabled,
    queryFn: ({ signal }) => trackdockApi.searchEngines(clientId, dateRange, 30, signal),
  });

  const detailQuery = useQuery({
    queryKey: [
      'geo-path-detail',
      clientId,
      timezone,
      range,
      selectedRow?.path ?? '',
      refreshTick,
    ] as const,
    enabled: Boolean(geoEnabled && selectedRow),
    queryFn: ({ signal }) =>
      trackdockApi.geoPathDetail(clientId, dateRange, selectedRow!.path, signal),
  });

  useEffect(() => {
    const err =
      summaryQuery.error ||
      enginesQuery.error ||
      llmQuery.error ||
      pagesQuery.error ||
      trendsQuery.error ||
      searchEnginesQuery.error;
    if (!err) return;
    toast.error(err instanceof Error ? err.message : 'Failed to load AI & GEO telemetry');
  }, [
    summaryQuery.error,
    enginesQuery.error,
    llmQuery.error,
    pagesQuery.error,
    trendsQuery.error,
    searchEnginesQuery.error,
  ]);

  const invalidateGeo = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['geo-summary', clientId] });
    void queryClient.invalidateQueries({ queryKey: ['geo-engines', clientId] });
    void queryClient.invalidateQueries({ queryKey: ['geo-llm', clientId] });
    void queryClient.invalidateQueries({ queryKey: ['geo-pages', clientId] });
    void queryClient.invalidateQueries({ queryKey: ['geo-trends', clientId] });
    void queryClient.invalidateQueries({ queryKey: ['geo-path-detail', clientId] });
    void queryClient.invalidateQueries({ queryKey: ['geo-search-engines', clientId] });
  }, [queryClient, clientId]);

  const handleRunAudit = async () => {
    if (!clientId || !canWrite) return;
    setAuditing(true);
    try {
      const res = await trackdockApi.runGeoAudit(clientId, dateRange, auditOrigin);
      setAuditResult(res);
      toast.success(t('geo.audit.completed', { score: res.score }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('geo.audit.failed'));
    } finally {
      setAuditing(false);
    }
  };

  const simulateCrawler = async () => {
    if (!clientId) return;
    setSimulating(true);
    try {
      await trackdockApi.ingestCrawlerHit(clientId, {
        path: '/llms.txt',
        status_code: 200,
        user_agent: 'Mozilla/5.0 (compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot)',
      });
      toast.success('Simulated OAI-SearchBot crawl hit on /llms.txt');
      setTimeout(invalidateGeo, 1100);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to simulate bot hit');
    } finally {
      setSimulating(false);
    }
  };

  const simulateLlmCall = async () => {
    if (!clientId) return;
    setSendingLlm(true);
    try {
      await trackdockApi.sendTestAiGeneration(clientId);
      toast.success('Tracked test $ai_generation LLM call');
      setTimeout(invalidateGeo, 1100);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to track test LLM call');
    } finally {
      setSendingLlm(false);
    }
  };

  const crawlers = summaryQuery.data ?? null;
  const aiEngines = enginesQuery.data?.rows ?? [];
  const aiObs = llmQuery.data ?? null;
  const matrixPages = pagesQuery.data?.pages ?? [];
  const trends = trendsQuery.data ?? null;
  const searchEnginesData = searchEnginesQuery.data ?? null;

  const filteredSearchEngines = useMemo(() => {
    const list = searchEnginesData?.engines ?? [];
    if (engineCategory === 'all') return list;
    return list.filter((e) => e.category === engineCategory);
  }, [searchEnginesData, engineCategory]);

  const statusCounts = useMemo(() => {
    const counts: Record<StatusFilter, number> = {
      all: matrixPages.length,
      performing: 0,
      blocked: 0,
      crawled_no_referrals: 0,
      under_crawled: 0,
      observed: 0,
    };
    for (const p of matrixPages) {
      counts[p.status] = (counts[p.status] ?? 0) + 1;
    }
    return counts;
  }, [matrixPages]);

  const filteredMatrix = useMemo(() => {
    const q = pathSearch.trim().toLowerCase();
    return matrixPages.filter((row) => {
      if (statusFilter !== 'all' && row.status !== statusFilter) return false;
      if (!q) return true;
      return (
        row.path.toLowerCase().includes(q) ||
        row.top_bot.toLowerCase().includes(q) ||
        row.top_ai_engine.toLowerCase().includes(q)
      );
    });
  }, [matrixPages, pathSearch, statusFilter]);

  const totalAiSessions = useMemo(
    () => matrixPages.reduce((acc, r) => acc + r.ai_sessions, 0),
    [matrixPages],
  );

  const totalAiRevenueByCurrency = useMemo(() => {
    const acc: Record<string, number> = {};
    for (const row of matrixPages) {
      for (const [cur, val] of Object.entries(row.ai_revenue_by_currency)) {
        acc[cur] = (acc[cur] ?? 0) + val;
      }
    }
    return acc;
  }, [matrixPages]);

  const trendCategories = useMemo(() => {
    const pts = trends?.ai_sessions ?? trends?.search_index_hits ?? [];
    if (pts.length === 0) return [];
    const spanMs = Math.max(1, dateRange.end_ms - dateRange.start_ms);
    return bucketLabels(pts, bucket, timezone, spanMs);
  }, [trends, bucket, timezone, dateRange]);

  const trendSeries = useMemo(() => {
    if (!trends || trendCategories.length === 0) return [];
    return [
      {
        id: 'ai_sessions',
        name: t('geo.series.aiSessions'),
        color: '#2563eb',
        values: trends.ai_sessions.map((p) => p.value),
      },
      {
        id: 'search_index',
        name: t('geo.series.searchIndex'),
        color: '#10b981',
        values: trends.search_index_hits.map((p) => p.value),
      },
      {
        id: 'live_fetch',
        name: t('geo.series.liveFetch'),
        color: '#8b5cf6',
        values: trends.live_fetch_hits.map((p) => p.value),
      },
      {
        id: 'training',
        name: t('geo.series.training'),
        color: '#64748b',
        values: trends.training_hits.map((p) => p.value),
      },
      {
        id: 'errors',
        name: t('geo.series.crawlerErrors'),
        color: '#f43f5e',
        values: trends.crawler_error_hits.map((p) => p.value),
      },
    ];
  }, [trends, trendCategories.length, t]);

  const hasTrendActivity = useMemo(
    () => trendSeries.some((s) => s.values.some((v) => v > 0)),
    [trendSeries],
  );

  const statusLabel = useCallback(
    (status: GeoPageStatusKey) => {
      switch (status) {
        case 'performing':
          return t('geo.status.performing');
        case 'blocked':
          return t('geo.status.blocked');
        case 'crawled_no_referrals':
          return t('geo.status.crawledNoReferrals');
        case 'under_crawled':
          return t('geo.status.underCrawled');
        default:
          return t('geo.status.observed');
      }
    },
    [t],
  );

  const matrixCols: TableColumn<GeoPageRowDto>[] = [
    {
      key: 'path',
      header: t('geo.matrix.page'),
      sortable: true,
      cell: (r) => (
        <button
          type="button"
          onClick={() => setSelectedRow(r)}
          className="group flex w-full min-w-0 cursor-pointer flex-col items-start text-left"
        >
          <span className="max-w-full truncate font-mono text-xs font-semibold text-foreground group-hover:text-blue-500">
            {r.path}
          </span>
          <span className="max-w-full truncate text-[10px] text-muted-foreground">
            {[r.top_bot, r.top_ai_engine].filter(Boolean).join(' · ') || '—'}
          </span>
        </button>
      ),
    },
    {
      key: 'status',
      header: t('geo.matrix.status'),
      width: '150px',
      sortable: true,
      cell: (r) => (
        <AnimatedBadge status={statusBadgeTone(r.status)} size="sm" showIcon={false}>
          {statusLabel(r.status)}
        </AnimatedBadge>
      ),
    },
    {
      key: 'crawler_hits',
      header: t('geo.matrix.crawls'),
      width: '110px',
      align: 'right',
      sortable: true,
      cell: (r) => (
        <div
          className="font-mono text-xs tabular-nums"
          title={`search_index: ${r.search_index_hits} · live_fetch: ${r.live_fetch_hits} · training: ${r.training_hits}`}
        >
          <div>{r.crawler_hits.toLocaleString()}</div>
          {r.crawler_hits > 0 && (
            <div className="text-[10px] text-muted-foreground">
              {Math.round(r.avg_crawler_latency_ms)} ms
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'crawler_error_hits',
      header: '4xx/5xx',
      width: '96px',
      align: 'right',
      sortable: true,
      cell: (r) => {
        const pct =
          r.crawler_hits > 0 ? Math.round((r.crawler_error_hits / r.crawler_hits) * 100) : 0;
        return (
          <div
            className={`font-mono text-xs tabular-nums ${
              r.crawler_error_hits > 0 ? 'text-rose-500' : 'text-muted-foreground'
            }`}
          >
            <div>{r.crawler_error_hits.toLocaleString()}</div>
            {r.crawler_error_hits > 0 && <div className="text-[10px]">{pct}%</div>}
          </div>
        );
      },
    },
    {
      key: 'ai_sessions',
      header: t('geo.matrix.aiSessions'),
      width: '115px',
      align: 'right',
      sortable: true,
      cell: (r) => (
        <div className="font-mono text-xs tabular-nums">
          <div className="font-semibold">{r.ai_sessions.toLocaleString()}</div>
          <div className="text-[10px] text-muted-foreground">
            {r.ai_visitors.toLocaleString()} {t('common.visitors')}
          </div>
        </div>
      ),
    },
    {
      key: 'ai_bounce_rate',
      header: t('geo.matrix.engagement'),
      width: '124px',
      align: 'right',
      sortable: true,
      cell: (r) =>
        r.ai_sessions > 0 ? (
          <div className="font-mono text-xs tabular-nums">
            <div>{Math.round(r.ai_bounce_rate)}%</div>
            <div className="text-[10px] text-muted-foreground">
              {formatDurationShort(r.ai_avg_duration_ms)}
            </div>
          </div>
        ) : (
          <span className="font-mono text-xs text-muted-foreground">—</span>
        ),
    },
    {
      key: 'ai_revenue',
      header: t('geo.matrix.revenue'),
      width: '120px',
      align: 'right',
      sortable: true,
      sortValue: (r) => totalRevenueSortKey(r),
      cell: (r) =>
        Object.keys(r.ai_revenue_by_currency).length > 0 ? (
          <div className="font-mono text-xs tabular-nums">
            <div className="font-semibold text-emerald-600 dark:text-emerald-400">
              {formatRevenue(r.ai_revenue_by_currency)}
            </div>
            <div className="text-[10px] text-muted-foreground">
              {t('geo.matrix.orders', { count: r.ai_revenue_events })}
            </div>
          </div>
        ) : (
          <span className="font-mono text-xs text-muted-foreground">—</span>
        ),
    },
    {
      key: 'inspect',
      header: '',
      width: '44px',
      align: 'right',
      cell: (r) => (
        <Button
          size="sm"
          variant="ghost"
          className="size-7 p-0"
          aria-label={t('geo.detail.inspectPath', { path: r.path })}
          onClick={() => setSelectedRow(r)}
        >
          <ChevronRight className="size-3.5 text-muted-foreground" />
        </Button>
      ),
    },
  ];

  const searchEngineCols: TableColumn<SearchEngineStatDto>[] = [
    {
      key: 'engine',
      header: t('geo.searchEngines.engine'),
      sortable: true,
      cell: (r) => (
        <span className="inline-flex items-center gap-2 font-mono text-xs font-semibold capitalize">
          <SourceRowIcon tab={r.category === 'ai_search' ? 'ai_engines' : 'refs'} value={r.engine} />
          <span>{r.engine}</span>
        </span>
      ),
    },
    {
      key: 'category',
      header: t('geo.searchEngines.channel'),
      width: '140px',
      sortable: true,
      cell: (r) => (
        <AnimatedBadge
          status={r.category === 'ai_search' ? 'info' : 'success'}
          size="sm"
          showIcon={false}
        >
          {r.category === 'ai_search'
            ? t('geo.searchEngines.aiSearch')
            : t('geo.searchEngines.organicSearch')}
        </AnimatedBadge>
      ),
    },
    {
      key: 'sessions',
      header: t('geo.matrix.aiSessions').replace('AI ', ''),
      width: '120px',
      align: 'right',
      sortable: true,
      cell: (r) => (
        <div className="font-mono text-xs tabular-nums">
          <div className="font-semibold">{r.sessions.toLocaleString()}</div>
          <div className="text-[10px] text-muted-foreground">
            {r.visitors.toLocaleString()} {t('common.visitors')}
          </div>
        </div>
      ),
    },
    {
      key: 'bounce_rate',
      header: t('geo.matrix.engagement'),
      width: '130px',
      align: 'right',
      sortable: true,
      cell: (r) => (
        <div className="font-mono text-xs tabular-nums">
          <div>{Math.round(r.bounce_rate)}%</div>
          <div className="text-[10px] text-muted-foreground">
            {formatDurationShort(r.avg_duration_ms)}
          </div>
        </div>
      ),
    },
    {
      key: 'revenue',
      header: t('geo.searchEngines.revenue'),
      width: '130px',
      align: 'right',
      sortable: true,
      sortValue: (r) => searchEngineRevenueSortKey(r),
      cell: (r) =>
        Object.keys(r.revenue_by_currency).length > 0 ? (
          <div className="font-mono text-xs tabular-nums">
            <div className="font-semibold text-emerald-600 dark:text-emerald-400">
              {formatRevenue(r.revenue_by_currency)}
            </div>
            <div className="text-[10px] text-muted-foreground">
              {t('geo.matrix.orders', { count: r.revenue_events })}
            </div>
          </div>
        ) : (
          <span className="font-mono text-xs text-muted-foreground">—</span>
        ),
    },
  ];

  const botCols: TableColumn<CrawlerSourceStatDto>[] = [
    {
      key: 'bot_name',
      header: t('geo.bot'),
      sortable: true,
      cell: (r) => (
        <span className="inline-flex items-center gap-2 font-mono text-xs font-semibold">
          <CrawlerBrandIcon botName={r.bot_name} />
          <span>{r.bot_name}</span>
        </span>
      ),
    },
    {
      key: 'bot_category',
      header: t('geo.intent'),
      cell: (r) => (
        <AnimatedBadge
          status={
            r.bot_category === 'search_index'
              ? 'info'
              : r.bot_category === 'live_fetch'
                ? 'success'
                : 'neutral'
          }
          size="sm"
          showIcon={false}
        >
          {r.bot_category}
        </AnimatedBadge>
      ),
    },
    {
      key: 'verification',
      header: t('geo.verification'),
      cell: (r) => (
        <AnimatedBadge
          status={
            r.verification === 'verified'
              ? 'success'
              : r.verification === 'suspected'
                ? 'warning'
                : 'neutral'
          }
          size="sm"
          showIcon={false}
        >
          {t(`geo.${r.verification}`)}
        </AnimatedBadge>
      ),
    },
    {
      key: 'network',
      header: t('geo.network'),
      cell: (r) => (
        <span className="block truncate" title={r.network}>
          {r.network || '—'}
        </span>
      ),
    },
    {
      key: 'hits',
      header: t('geo.hits'),
      width: '90px',
      align: 'right',
      sortable: true,
      cell: (r) => <span className="font-mono text-xs tabular-nums">{r.hits.toLocaleString()}</span>,
    },
    {
      key: 'error_hits',
      header: '4xx/5xx',
      width: '90px',
      align: 'right',
      cell: (r) => (
        <span
          className={`font-mono text-xs tabular-nums ${
            r.error_hits > 0 ? 'text-rose-500' : 'text-muted-foreground'
          }`}
        >
          {r.error_hits}
        </span>
      ),
    },
  ];

  const llmCols: TableColumn<AiModelStatDto>[] = [
    {
      key: 'model',
      header: 'Model',
      sortable: true,
      cell: (r) => <span className="font-mono text-xs font-semibold">{r.model}</span>,
    },
    {
      key: 'provider',
      header: 'Provider',
      width: '125px',
      cell: (r) => (
        <span className="inline-flex items-center gap-1.5 text-xs capitalize">
          <SourceRowIcon tab="ai_engines" value={r.provider} />
          <span className="truncate">{r.provider}</span>
        </span>
      ),
    },
    {
      key: 'calls',
      header: 'Calls',
      align: 'right',
      sortable: true,
      cell: (r) => <span className="font-mono text-xs tabular-nums">{r.calls}</span>,
    },
    {
      key: 'input_tokens',
      header: 'Tokens (In / Out)',
      align: 'right',
      cell: (r) => (
        <span className="font-mono text-xs tabular-nums">
          {r.input_tokens.toLocaleString()} / {r.output_tokens.toLocaleString()}
        </span>
      ),
    },
    {
      key: 'avg_latency_ms',
      header: 'Avg / P95 ms',
      align: 'right',
      cell: (r) => (
        <span className="font-mono text-xs tabular-nums">
          {Math.round(r.avg_latency_ms)} / {Math.round(r.p95_latency_ms)}
        </span>
      ),
    },
    {
      key: 'total_cost_usd',
      header: 'Cost',
      align: 'right',
      cell: (r) => (
        <span className="font-mono text-xs tabular-nums">${r.total_cost_usd.toFixed(4)}</span>
      ),
    },
  ];

  const aiTotalVisitors = aiEngines.reduce((acc, r) => acc + (r.sessions ?? r.value), 0);
  const detail = detailQuery.data ?? null;
  const detailTotalStatusHits = useMemo(
    () => (detail?.status_codes ?? []).reduce((acc, s) => acc + s.hits, 0),
    [detail],
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs value={activeTab} onValueChange={handleTabChange} variant="pill">
          <TabsList>
            <TabsTrigger value="geo">{t('geo.tabs.geoAi')}</TabsTrigger>
            <TabsTrigger value="seo">{t('geo.tabs.searchConsole')}</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {activeTab === 'seo' ? (
        <GscPanel
          clientId={clientId}
          canWrite={canWrite}
          range={range}
          refreshTick={refreshTick}
        />
      ) : (
        <>
          {/* KPI Header */}
          <section className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
        <Card size="compact">
          <CardHeader className="pb-1">
            <CardDescription className="text-[11px]">{t('geo.aiVisitors')}</CardDescription>
            <CardAction>
              <Sparkles className="size-3.5 text-muted-foreground" />
            </CardAction>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold tabular-nums">
              <NumberTicker value={Math.round(aiTotalVisitors)} />
            </div>
            <div className="mt-1 font-mono text-[11px] text-muted-foreground">
              {totalAiSessions.toLocaleString()} {t('geo.matrix.sessionsShort')}
              {Object.keys(totalAiRevenueByCurrency).length > 0
                ? ` · ${formatRevenue(totalAiRevenueByCurrency)}`
                : ''}
            </div>
          </CardContent>
        </Card>
        <Card size="compact">
          <CardHeader className="pb-1">
            <CardDescription className="text-[11px]">{t('geo.crawlerHits')}</CardDescription>
            <CardAction>
              <Bot className="size-3.5 text-muted-foreground" />
            </CardAction>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold tabular-nums">
              <NumberTicker value={crawlers?.total_hits ?? 0} />
            </div>
            <div className="mt-1 font-mono text-[11px] text-muted-foreground">
              {t('geo.blockedErrors', { count: crawlers?.error_hits ?? 0 })}
            </div>
          </CardContent>
        </Card>
        <Card size="compact">
          <CardHeader className="pb-1">
            <CardDescription className="text-[11px]">{t('geo.llmCalls')}</CardDescription>
            <CardAction>
              <Cpu className="size-3.5 text-muted-foreground" />
            </CardAction>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold tabular-nums">
              <NumberTicker value={aiObs?.total_calls ?? 0} />
            </div>
            <div className="mt-1 font-mono text-[11px] text-muted-foreground">
              avg {Math.round(aiObs?.avg_latency_ms ?? 0)} ms
            </div>
          </CardContent>
        </Card>
        <Card size="compact">
          <CardHeader className="pb-1">
            <CardDescription className="text-[11px]">{t('geo.llmSpend')}</CardDescription>
            <CardAction>
              <Zap className="size-3.5 text-muted-foreground" />
            </CardAction>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold tabular-nums">
              ${(aiObs?.total_cost_usd ?? 0).toFixed(4)}
            </div>
            <div className="mt-1 font-mono text-[11px] text-muted-foreground">
              {((aiObs?.total_input_tokens ?? 0) + (aiObs?.total_output_tokens ?? 0)).toLocaleString()}{' '}
              tokens
            </div>
          </CardContent>
        </Card>
      </section>

      {/* Crawl -> Citation Activity Trend */}
      <Card size="compact">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Activity className="size-4 text-muted-foreground" />
            {t('geo.trendsTitle')}
          </CardTitle>
          <CardDescription>{t('geo.trendsDesc')}</CardDescription>
          <CardAction>
            <GranularityControl range={range} value={bucket} onChange={setBucket} />
          </CardAction>
        </CardHeader>
        <CardContent>
          {hasTrendActivity ? (
            <LineChart
              series={trendSeries}
              categories={trendCategories}
              label={t('geo.trendsTitle')}
              formatValue={(v) => Math.round(v).toLocaleString()}
              status={trendsQuery.isLoading ? 'loading' : 'ready'}
            />
          ) : (
            <div className="py-10 text-center text-xs text-muted-foreground">
              {t('geo.trendsEmpty')}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Page-Level Crawl -> Citation -> Conversion Matrix */}
      <Card size="compact">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Layers className="size-4 text-muted-foreground" />
            {t('geo.matrixTitle')}
          </CardTitle>
          <CardDescription>{t('geo.matrixDesc')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="w-full max-w-xs">
              <Input
                size="sm"
                value={pathSearch}
                onChange={setPathSearch}
                placeholder={t('geo.matrix.searchPlaceholder')}
                leftIcon={<Search className="size-3.5 text-muted-foreground" />}
              />
            </div>
            <Tabs
              value={statusFilter}
              onValueChange={(v) => setStatusFilter(v as StatusFilter)}
              variant="pill"
            >
              <TabsList>
                <TabsTrigger value="all">
                  {t('geo.filter.all')} ({statusCounts.all})
                </TabsTrigger>
                <TabsTrigger value="performing">
                  {t('geo.status.performing')} ({statusCounts.performing})
                </TabsTrigger>
                <TabsTrigger value="blocked">
                  {t('geo.status.blocked')} ({statusCounts.blocked})
                </TabsTrigger>
                <TabsTrigger value="crawled_no_referrals">
                  {t('geo.status.crawledNoReferrals')} ({statusCounts.crawled_no_referrals})
                </TabsTrigger>
                <TabsTrigger value="under_crawled">
                  {t('geo.status.underCrawled')} ({statusCounts.under_crawled})
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          <Table
            data={filteredMatrix}
            columns={matrixCols}
            getRowId={(r) => r.path}
            height={320}
            rowHeight={52}
            loading={pagesQuery.isLoading && matrixPages.length === 0}
            emptyState={
              <div className="py-10 text-center text-xs text-muted-foreground">
                {t('geo.matrix.empty')}
              </div>
            }
          />
        </CardContent>
      </Card>

      {/* Site GEO Readiness Audit (robots.txt / llms.txt / sitemap.xml AI Coverage) */}
      <Card size="compact">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <FileSearch className="size-4 text-muted-foreground" />
            {t('geo.audit.title')}
          </CardTitle>
          <CardDescription>{t('geo.audit.desc')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="min-w-[220px] flex-1 max-w-md">
              <Input
                size="sm"
                value={auditOrigin}
                onChange={setAuditOrigin}
                placeholder={t('geo.audit.originPlaceholder')}
                leftIcon={<Globe className="size-3.5 text-muted-foreground" />}
              />
            </div>
            <Button
              size="sm"
              variant="primary"
              disabled={!canWrite || auditing || !auditOrigin.trim()}
              onClick={handleRunAudit}
            >
              <FileSearch className="size-3.5" />
              {auditing ? t('geo.audit.running') : t('geo.audit.run')}
            </Button>
          </div>

          {auditResult ? (
            <div className="space-y-4">
              {/* Audit KPI Summary */}
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-xl border border-border/70 bg-muted/20 p-3">
                  <div className="text-[11px] text-muted-foreground">{t('geo.audit.score')}</div>
                  <div className="mt-1 flex items-baseline gap-1.5 font-mono">
                    <span className="text-2xl font-semibold tabular-nums">{auditResult.score}</span>
                    <span className="text-xs text-muted-foreground">/ 100</span>
                  </div>
                  <div className="mt-1 truncate font-mono text-[10px] text-muted-foreground">
                    {auditResult.origin}
                  </div>
                </div>
                <div className="rounded-xl border border-border/70 bg-muted/20 p-3">
                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>robots.txt</span>
                    <AnimatedBadge
                      status={auditResult.robots.found ? 'success' : 'warning'}
                      size="sm"
                      showIcon={false}
                    >
                      {auditResult.robots.status_code ?? 'ERR'}
                    </AnimatedBadge>
                  </div>
                  <div className="mt-1.5 font-mono text-sm font-semibold tabular-nums">
                    {auditResult.robots.waf_conflict_count > 0 ? (
                      <span className="text-rose-500">
                        {t('geo.audit.wafConflicts', {
                          count: auditResult.robots.waf_conflict_count,
                        })}
                      </span>
                    ) : (
                      <span className="text-emerald-600 dark:text-emerald-400">
                        {t('geo.audit.noWafConflicts')}
                      </span>
                    )}
                  </div>
                </div>
                <div className="rounded-xl border border-border/70 bg-muted/20 p-3">
                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>llms.txt</span>
                    <AnimatedBadge
                      status={auditResult.llms.found ? 'success' : 'warning'}
                      size="sm"
                      showIcon={false}
                    >
                      {auditResult.llms.found
                        ? `${auditResult.llms.link_count} ${t('geo.audit.links')}`
                        : t('geo.audit.missing')}
                    </AnimatedBadge>
                  </div>
                  <div className="mt-1.5 font-mono text-xs text-muted-foreground tabular-nums">
                    {auditResult.llms.found
                      ? `${auditResult.llms.bytes.toLocaleString()} B · ${auditResult.llms.observed_crawler_hits} ${t('geo.hits')}`
                      : t('geo.audit.llmsHint')}
                  </div>
                </div>
                <div className="rounded-xl border border-border/70 bg-muted/20 p-3">
                  <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                    <span>{t('geo.audit.sitemapCoverage')}</span>
                    <span className="font-mono font-semibold text-foreground tabular-nums">
                      {auditResult.sitemap.coverage_pct.toFixed(1)}%
                    </span>
                  </div>
                  <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-blue-500"
                      style={{ width: `${Math.min(100, Math.max(2, auditResult.sitemap.coverage_pct))}%` }}
                    />
                  </div>
                  <div className="mt-1.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                    {auditResult.sitemap.crawled_urls.toLocaleString()} /{' '}
                    {auditResult.sitemap.total_urls.toLocaleString()} URLs
                  </div>
                  {(auditResult.sitemap.is_index ||
                    (auditResult.sitemap.sitemaps_fetched ?? 0) > 1) && (
                    <div className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground tabular-nums">
                      {t('geo.audit.sitemapIndexMeta', {
                        fetched: auditResult.sitemap.sitemaps_fetched ?? 0,
                        discovered: auditResult.sitemap.sitemaps_discovered ?? 0,
                      })}
                      {auditResult.sitemap.truncated && (
                        <span className="ml-1 text-amber-600 dark:text-amber-400">
                          · {t('geo.audit.sitemapTruncatedShort')}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Actionable Findings */}
              {auditResult.findings.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  {auditResult.findings.map((f) => (
                    <AnimatedBadge
                      key={f.code}
                      status={findingTone(f.severity)}
                      size="sm"
                      showIcon={false}
                    >
                      {f.detail}
                    </AnimatedBadge>
                  ))}
                </div>
              )}

              {/* Detailed Robots Bot Policies + Uncrawled Sitemap URLs */}
              <div className="grid gap-3.5 lg:grid-cols-2">
                <div className="rounded-xl border border-border/70 p-3.5">
                  <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold">
                    <ShieldAlert className="size-3.5 text-muted-foreground" />
                    {t('geo.audit.robotsPolicies')}
                  </div>
                  <div className="max-h-60 space-y-1.5 overflow-y-auto pr-1">
                    {auditResult.robots.bot_policies.map((p) => (
                      <div
                        key={p.bot_name}
                        className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-xs hover:bg-muted/30"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate font-mono font-medium">{p.bot_name}</span>
                          <AnimatedBadge
                            status={robotsVerdictTone(p.verdict)}
                            size="sm"
                            showIcon={false}
                          >
                            {t(`geo.audit.verdict.${p.verdict}`)}
                          </AnimatedBadge>
                          {p.waf_conflict && (
                            <AnimatedBadge status="danger" size="sm" showIcon={false}>
                              {t('geo.audit.wafConflictBadge')}
                            </AnimatedBadge>
                          )}
                        </div>
                        <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                          {p.observed_hits} {t('geo.hits')}
                          {p.observed_error_hits > 0 && (
                            <span className="ml-1 text-rose-500">({p.observed_error_hits} err)</span>
                          )}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="rounded-xl border border-border/70 p-3.5">
                  <div className="mb-2.5 flex items-center justify-between text-xs font-semibold">
                    <span>{t('geo.audit.uncrawledTitle')}</span>
                    <span className="font-mono text-[11px] font-normal text-muted-foreground tabular-nums">
                      {auditResult.sitemap.uncrawled_sample.length}
                    </span>
                  </div>
                  {auditResult.sitemap.uncrawled_sample.length > 0 ? (
                    <div className="max-h-60 space-y-1 overflow-y-auto pr-1 font-mono text-xs">
                      {auditResult.sitemap.uncrawled_sample.map((path) => (
                        <div
                          key={path}
                          className="truncate rounded-md bg-muted/25 px-2.5 py-1 text-muted-foreground"
                          title={path}
                        >
                          {path}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="py-6 text-center text-xs text-muted-foreground">
                      {auditResult.sitemap.found
                        ? t('geo.audit.allCrawled')
                        : t('geo.audit.noSitemap')}
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-border/70 py-7 text-center text-xs text-muted-foreground">
              {t('geo.audit.emptyPrompt')}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Organic Search & AI Search Engine Breakdown */}
      <Card size="compact">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Globe className="size-4 text-muted-foreground" />
            {t('geo.searchEngines.title')}
          </CardTitle>
          <CardDescription>{t('geo.searchEngines.desc')}</CardDescription>
          <CardAction>
            <Tabs
              value={engineCategory}
              onValueChange={(v) => setEngineCategory(v as SearchEngineCategoryFilter)}
              variant="pill"
            >
              <TabsList>
                <TabsTrigger value="all">
                  {t('geo.filter.all')} (
                  {(searchEnginesData?.total_organic_sessions ?? 0) +
                    (searchEnginesData?.total_ai_sessions ?? 0)}
                  )
                </TabsTrigger>
                <TabsTrigger value="organic_search">
                  {t('geo.searchEngines.organicSearch')} (
                  {searchEnginesData?.total_organic_sessions ?? 0})
                </TabsTrigger>
                <TabsTrigger value="ai_search">
                  {t('geo.searchEngines.aiSearch')} ({searchEnginesData?.total_ai_sessions ?? 0})
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </CardAction>
        </CardHeader>
        <CardContent>
          <Table
            data={filteredSearchEngines}
            columns={searchEngineCols}
            getRowId={(r) => `${r.category}:${r.engine}`}
            height={260}
            rowHeight={48}
            loading={searchEnginesQuery.isLoading && filteredSearchEngines.length === 0}
            emptyState={
              <div className="py-8 text-center text-xs text-muted-foreground">
                {t('geo.searchEngines.empty')}
              </div>
            }
          />
        </CardContent>
      </Card>

      {/* AI Search Referral Engines + Top Crawled Paths */}
      <section className="grid gap-4 lg:grid-cols-2">
        <Card size="compact">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <Radar className="size-4 text-muted-foreground" />
              {t('geo.referralsTitle')}
            </CardTitle>
            <CardDescription>{t('geo.referralsDesc')}</CardDescription>
          </CardHeader>
          <CardContent>
            {aiEngines.length > 0 ? (
              <DonutChart
                segments={aiEngines.map((e, i) => ({
                  id: e.key,
                  name: e.key,
                  value: Math.max(1, Math.round(e.sessions ?? e.value)),
                  color: ['#3b82f6', '#475569', '#64748b', '#94a3b8', '#334155', '#cbd5e1'][i % 6],
                }))}
                label={t('geo.referralsTitle')}
                formatValue={(v) => v.toLocaleString()}
              >
                <div className="grid items-center gap-4 sm:grid-cols-[minmax(0,11.5rem)_1fr]">
                  <DonutChartPlot className="mx-auto w-full max-w-[11.5rem]">
                    <DonutChartCenter totalLabel={t('common.sessions')} />
                  </DonutChartPlot>
                  <DonutChartLegend />
                </div>
              </DonutChart>
            ) : (
              <div className="py-10 text-center text-xs text-muted-foreground">
                {t('geo.noReferrals')}
              </div>
            )}
          </CardContent>
        </Card>

        <Card size="compact">
          <CardHeader>
            <CardTitle className="text-sm">{t('geo.topPathsTitle')}</CardTitle>
            <CardDescription>{t('geo.topPathsDesc')}</CardDescription>
            <CardAction>
              <Button size="sm" variant="outline" disabled={simulating} onClick={simulateCrawler}>
                <Bot className="size-3.5" />
                {t('geo.simulateBot')}
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent>
            {crawlers && crawlers.top_paths.length > 0 ? (
              <BarChart
                series={[
                  {
                    id: 'hits',
                    name: t('geo.crawlerHits'),
                    color: '#3b82f6',
                    values: crawlers.top_paths.map(([, v]) => v),
                  },
                ]}
                categories={crawlers.top_paths.map(([p]) => p)}
                label={t('geo.topPathsTitle')}
                formatValue={(v) => Math.round(v).toLocaleString()}
              />
            ) : (
              <div className="py-10 text-center text-xs text-muted-foreground">
                {t('geo.noCrawlerHits')}
              </div>
            )}
          </CardContent>
        </Card>
      </section>

      {/* AI Crawler Telemetry Table */}
      <Card size="compact">
        <CardHeader>
          <CardTitle className="text-sm">{t('geo.crawlerTableTitle')}</CardTitle>
          <CardDescription>{t('geo.crawlerTableDesc')}</CardDescription>
        </CardHeader>
        <CardContent>
          <Table
            data={crawlers?.by_source ?? []}
            columns={botCols}
            getRowId={(r) => JSON.stringify([r.bot_name, r.bot_category, r.verification, r.network])}
            height={240}
            rowHeight={40}
          />
        </CardContent>
      </Card>

      {/* OpenPanel AI / LLM Observability Table */}
      <Card size="compact">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Cpu className="size-4 text-muted-foreground" />
            {t('geo.llmTableTitle')}
          </CardTitle>
          <CardDescription>{t('geo.llmTableDesc')}</CardDescription>
          <CardAction>
            <Button size="sm" variant="outline" disabled={sendingLlm} onClick={simulateLlmCall}>
              <Cpu className="size-3.5" />
              {sendingLlm ? t('common.sending') : t('geo.sendTestLlm')}
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          <Table
            data={aiObs?.by_model ?? []}
            columns={llmCols}
            getRowId={(r) => r.model}
            height={220}
            rowHeight={40}
          />
        </CardContent>
      </Card>

      {/* Single-Path GEO Drill-Down Modal */}
      <CenterMorphModal
        open={Boolean(selectedRow)}
        onOpenChange={(open) => {
          if (!open) setSelectedRow(null);
        }}
      >
        <CenterMorphModalContent
          ariaLabel={
            selectedRow
              ? t('geo.detail.inspectPath', { path: selectedRow.path })
              : t('geo.matrixTitle')
          }
          className="max-h-[85vh] w-full max-w-3xl overflow-y-auto p-5"
        >
          {selectedRow && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3 pr-8">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="truncate font-mono text-base font-semibold">
                      {selectedRow.path}
                    </h2>
                    <AnimatedBadge
                      status={statusBadgeTone(selectedRow.status)}
                      size="sm"
                      showIcon={false}
                    >
                      {statusLabel(selectedRow.status)}
                    </AnimatedBadge>
                  </div>
                  <p className="text-xs text-muted-foreground">{t('geo.detail.subtitle')}</p>
                </div>
              </div>

              {/* Compact Summary Strip */}
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="rounded-xl border border-border/70 bg-muted/20 p-3">
                  <div className="text-[11px] text-muted-foreground">{t('geo.matrix.crawls')}</div>
                  <div className="mt-1 font-mono text-lg font-semibold tabular-nums">
                    {selectedRow.crawler_hits.toLocaleString()}
                  </div>
                  <div className="font-mono text-[10px] text-muted-foreground">
                    {selectedRow.crawler_error_hits} 4xx/5xx
                  </div>
                </div>
                <div className="rounded-xl border border-border/70 bg-muted/20 p-3">
                  <div className="text-[11px] text-muted-foreground">
                    {t('geo.matrix.aiSessions')}
                  </div>
                  <div className="mt-1 font-mono text-lg font-semibold tabular-nums">
                    {selectedRow.ai_sessions.toLocaleString()}
                  </div>
                  <div className="font-mono text-[10px] text-muted-foreground">
                    {selectedRow.ai_visitors.toLocaleString()} {t('common.visitors')}
                  </div>
                </div>
                <div className="rounded-xl border border-border/70 bg-muted/20 p-3">
                  <div className="text-[11px] text-muted-foreground">
                    {t('geo.matrix.engagement')}
                  </div>
                  <div className="mt-1 font-mono text-lg font-semibold tabular-nums">
                    {selectedRow.ai_sessions > 0
                      ? `${Math.round(selectedRow.ai_bounce_rate)}%`
                      : '—'}
                  </div>
                  <div className="font-mono text-[10px] text-muted-foreground">
                    {formatDurationShort(selectedRow.ai_avg_duration_ms)}
                  </div>
                </div>
                <div className="rounded-xl border border-border/70 bg-muted/20 p-3">
                  <div className="text-[11px] text-muted-foreground">{t('geo.matrix.revenue')}</div>
                  <div className="mt-1 font-mono text-lg font-semibold tabular-nums">
                    {Object.keys(selectedRow.ai_revenue_by_currency).length > 0
                      ? formatRevenue(selectedRow.ai_revenue_by_currency)
                      : '—'}
                  </div>
                  <div className="font-mono text-[10px] text-muted-foreground">
                    {t('geo.matrix.orders', { count: selectedRow.ai_revenue_events })}
                  </div>
                </div>
              </div>

              {detailQuery.isLoading && !detail ? (
                <div className="py-10 text-center text-xs text-muted-foreground">
                  {t('common.loading')}
                </div>
              ) : (
                <div className="grid gap-3.5 md:grid-cols-2">
                  {/* Crawlers on this path */}
                  <div className="rounded-xl border border-border/70 p-3.5">
                    <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold">
                      <Bot className="size-3.5 text-muted-foreground" />
                      {t('geo.detail.crawlers')}
                    </div>
                    {detail && detail.bots.length > 0 ? (
                      <div className="space-y-2">
                        {detail.bots.map((b) => (
                          <div
                            key={`${b.bot_name}-${b.bot_category}-${b.verification}-${b.network}`}
                            className="flex items-center justify-between gap-2 text-xs"
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate font-mono font-medium">{b.bot_name}</span>
                              <AnimatedBadge
                                status={
                                  b.bot_category === 'search_index'
                                    ? 'info'
                                    : b.bot_category === 'live_fetch'
                                      ? 'success'
                                      : 'neutral'
                                }
                                size="sm"
                                showIcon={false}
                              >
                                {b.bot_category}
                              </AnimatedBadge>
                            </div>
                            <div className="shrink-0 font-mono tabular-nums">
                              {b.hits.toLocaleString()}
                              {b.error_hits > 0 && (
                                <span className="ml-1.5 text-rose-500">({b.error_hits} err)</span>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="py-4 text-center text-xs text-muted-foreground">
                        {t('geo.noCrawlerHits')}
                      </div>
                    )}
                  </div>

                  {/* HTTP Status Codes */}
                  <div className="rounded-xl border border-border/70 p-3.5">
                    <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold">
                      <Activity className="size-3.5 text-muted-foreground" />
                      {t('geo.detail.statusCodes')}
                    </div>
                    {detail && detail.status_codes.length > 0 ? (
                      <div className="space-y-2">
                        {detail.status_codes.map((sc) => {
                          const pct =
                            detailTotalStatusHits > 0
                              ? Math.round((sc.hits / detailTotalStatusHits) * 100)
                              : 0;
                          return (
                            <div key={sc.status_code} className="space-y-1 text-xs">
                              <div className="flex items-center justify-between">
                                <AnimatedBadge
                                  status={httpCodeTone(sc.status_code)}
                                  size="sm"
                                  showIcon={false}
                                >
                                  HTTP {sc.status_code}
                                </AnimatedBadge>
                                <span className="font-mono tabular-nums">
                                  {sc.hits.toLocaleString()} ({pct}%)
                                </span>
                              </div>
                              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                                <div
                                  className={
                                    sc.status_code >= 400
                                      ? 'h-full rounded-full bg-rose-500'
                                      : 'h-full rounded-full bg-emerald-500'
                                  }
                                  style={{ width: `${Math.max(4, pct)}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="py-4 text-center text-xs text-muted-foreground">
                        {t('geo.noCrawlerHits')}
                      </div>
                    )}
                  </div>

                  {/* AI Search Referral Engines */}
                  <div className="rounded-xl border border-border/70 p-3.5">
                    <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold">
                      <Radar className="size-3.5 text-muted-foreground" />
                      {t('geo.detail.engines')}
                    </div>
                    {detail && detail.engines.length > 0 ? (
                      <div className="space-y-2">
                        {detail.engines.map((e) => (
                          <div
                            key={e.ai_engine}
                            className="flex items-center justify-between gap-2 text-xs"
                          >
                            <span className="font-mono font-medium">{e.ai_engine}</span>
                            <div className="font-mono text-[11px] tabular-nums text-muted-foreground">
                              <span className="font-semibold text-foreground">
                                {e.sessions.toLocaleString()}
                              </span>{' '}
                              {t('geo.matrix.sessionsShort')} · {Math.round(e.bounce_rate)}% ·{' '}
                              {formatDurationShort(e.avg_duration_ms)}
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="py-4 text-center text-xs text-muted-foreground">
                        {t('geo.noReferrals')}
                      </div>
                    )}
                  </div>

                  {/* Downstream Events */}
                  <div className="rounded-xl border border-border/70 p-3.5">
                    <div className="mb-2.5 flex items-center gap-1.5 text-xs font-semibold">
                      <ExternalLink className="size-3.5 text-muted-foreground" />
                      {t('geo.detail.downstreamEvents')}
                    </div>
                    {detail && detail.events.length > 0 ? (
                      <div className="space-y-2">
                        {detail.events.map((ev) => (
                          <div
                            key={ev.event_name}
                            className="flex items-center justify-between gap-2 text-xs"
                          >
                            <span className="truncate font-mono font-medium">{ev.event_name}</span>
                            <div className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                              <span className="font-semibold text-foreground">
                                {ev.count.toLocaleString()}
                              </span>{' '}
                              ({ev.unique_users.toLocaleString()} {t('common.visitors')})
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="py-4 text-center text-xs text-muted-foreground">
                        {t('geo.detail.noEvents')}
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="flex justify-end pt-1">
                <CenterMorphModalClose>
                  <Button size="sm" variant="outline">
                    {t('common.close')}
                  </Button>
                </CenterMorphModalClose>
              </div>
            </div>
          )}
        </CenterMorphModalContent>
      </CenterMorphModal>
        </>
      )}
    </div>
  );
}
