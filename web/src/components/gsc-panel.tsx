import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownRight,
  ArrowUpRight,
  Eye,
  Globe,
  Link2,
  Monitor,
  MousePointerClick,
  Percent,
  RefreshCw,
  Search,
  Sparkles,
  Target,
  TrendingUp,
  Unlink,
} from 'lucide-react';
import { GeoRowIcon, SiteFavicon, TechRowIcon } from '@/components/analytics-icons';
import { LineChart } from '@/components/charts/line-chart';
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
import { CopyButton } from '@/components/motion/copy-button';
import { Input } from '@/components/motion/input';
import { NumberTicker } from '@/components/motion/number-ticker';
import { Table } from '@/components/motion/table';
import type { TableColumn } from '@/components/motion/table/types';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { BeSelect } from '@/components/openpanel-layout';
import {
  buildDateRange,
  formatRevenue,
  trackdockApi,
  type GscOpportunityDto,
  type GscOpportunityKind,
  type GscPageInsightDto,
  type GscQueryRowDto,
  type SeoGeoSignalKey,
  type TimeRangeKey,
} from '@/lib/api';
import { useAppI18n } from '@/lib/app-i18n';
import { formatCountryName } from '@/lib/country-codes';
import { useProjectTimezone } from '@/lib/timezone';

function pctChange(curr: number, prev: number): number | null {
  if (prev <= 0) return null;
  return ((curr - prev) / prev) * 100;
}

function signalTone(signal: SeoGeoSignalKey): AnimatedBadgeStatus {
  switch (signal) {
    case 'ai_overview_risk':
      return 'danger';
    case 'seo_strong_geo_weak':
      return 'warning';
    case 'geo_leading_seo':
      return 'info';
    default:
      return 'neutral';
  }
}

export function GscPanel({
  clientId,
  canWrite = true,
  range = '30d',
  refreshTick,
}: {
  clientId: string;
  canWrite?: boolean;
  range?: TimeRangeKey;
  refreshTick: number;
}) {
  const { t, locale } = useAppI18n();
  const timezone = useProjectTimezone();
  const queryClient = useQueryClient();

  const [selectedSite, setSelectedSite] = useState('');
  const [brandTerms, setBrandTerms] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [forceRefreshing, setForceRefreshing] = useState(false);
  const [trendMode, setTrendMode] = useState<'traffic' | 'quality'>('traffic');
  const [oppKind, setOppKind] = useState<GscOpportunityKind>('strike_zone');
  const [querySearch, setQuerySearch] = useState('');
  const [pageSearch, setPageSearch] = useState('');

  // Surface OAuth callback status once when redirected back from Google.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const gsc = url.searchParams.get('gsc');
    const gscErr = url.searchParams.get('gsc_error');
    if (gsc === 'connected') {
      toast.success(t('gsc.toast.connected'));
      url.searchParams.delete('gsc');
      window.history.replaceState({}, '', url.toString());
    } else if (gscErr) {
      toast.error(`${t('gsc.toast.oauthFailed')}: ${gscErr}`);
      url.searchParams.delete('gsc_error');
      window.history.replaceState({}, '', url.toString());
    }
  }, [t]);

  const dateRange = useMemo(
    () => buildDateRange(range, Date.now(), timezone),
    [range, refreshTick, timezone],
  );

  const statusQuery = useQuery({
    queryKey: ['gsc-status', clientId, refreshTick] as const,
    enabled: Boolean(clientId),
    queryFn: ({ signal }) => trackdockApi.gscStatus(clientId, signal),
  });

  const status = statusQuery.data ?? null;

  useEffect(() => {
    if (!status) return;
    setSelectedSite(status.site_url ?? '');
    setBrandTerms(status.brand_terms ?? '');
  }, [status?.site_url, status?.brand_terms, status?.connected]);

  const sitesQuery = useQuery({
    queryKey: ['gsc-sites', clientId, status?.connected, refreshTick] as const,
    enabled: Boolean(clientId && status?.connected && canWrite),
    retry: false,
    queryFn: ({ signal }) => trackdockApi.listGscSites(clientId, signal),
  });

  const reportQuery = useQuery({
    queryKey: ['gsc-report', clientId, timezone, range, status?.site_url, refreshTick] as const,
    enabled: Boolean(clientId && status?.connected && status?.site_url),
    retry: false,
    queryFn: ({ signal }) => trackdockApi.queryGscReport(clientId, dateRange, false, signal),
  });

  const handleConnect = async () => {
    if (!clientId || !canWrite) return;
    setConnecting(true);
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', 'seo');
      url.searchParams.delete('gsc');
      url.searchParams.delete('gsc_error');
      const returnTo = `${url.pathname}${url.search}`;
      const res = await trackdockApi.startGscOAuth(clientId, returnTo);
      window.location.assign(res.authorize_url);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('gsc.toast.oauthFailed'));
      setConnecting(false);
    }
  };

  const handleSaveConfig = async () => {
    if (!clientId || !canWrite) return;
    setSavingConfig(true);
    try {
      await trackdockApi.updateGscConfig(clientId, selectedSite || null, brandTerms);
      toast.success(t('gsc.toast.configSaved'));
      await queryClient.invalidateQueries({ queryKey: ['gsc-status', clientId] });
      await queryClient.invalidateQueries({ queryKey: ['gsc-report', clientId] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('gsc.toast.configFailed'));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleDisconnect = async () => {
    if (!clientId || !canWrite) return;
    setDisconnecting(true);
    try {
      await trackdockApi.deleteGscConnection(clientId);
      toast.success(t('gsc.toast.disconnected'));
      await queryClient.invalidateQueries({ queryKey: ['gsc-status', clientId] });
      await queryClient.invalidateQueries({ queryKey: ['gsc-sites', clientId] });
      await queryClient.invalidateQueries({ queryKey: ['gsc-report', clientId] });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('gsc.toast.disconnectFailed'));
    } finally {
      setDisconnecting(false);
    }
  };

  const handleForceRefresh = async () => {
    if (!clientId || !status?.site_url) return;
    setForceRefreshing(true);
    try {
      const fresh = await trackdockApi.queryGscReport(clientId, dateRange, true);
      queryClient.setQueryData(
        ['gsc-report', clientId, timezone, range, status.site_url, refreshTick],
        fresh,
      );
      toast.success(t('gsc.toast.refreshed'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('gsc.toast.refreshFailed'));
    } finally {
      setForceRefreshing(false);
    }
  };

  const report = reportQuery.data ?? null;
  const siteOptions = useMemo(() => {
    const list = (sitesQuery.data?.sites ?? []).map((s) => ({
      value: s.site_url,
      label: s.site_url,
    }));
    if (selectedSite && !list.some((o) => o.value === selectedSite)) {
      list.unshift({ value: selectedSite, label: selectedSite });
    }
    return list;
  }, [sitesQuery.data, selectedSite]);

  const signalLabel = useCallback(
    (s: SeoGeoSignalKey) => {
      switch (s) {
        case 'ai_overview_risk':
          return t('gsc.signal.aiOverviewRisk');
        case 'seo_strong_geo_weak':
          return t('gsc.signal.seoStrongGeoWeak');
        case 'geo_leading_seo':
          return t('gsc.signal.geoLeadingSeo');
        default:
          return t('gsc.signal.balanced');
      }
    },
    [t],
  );

  const oppCounts = useMemo(() => {
    const counts: Record<GscOpportunityKind, number> = {
      strike_zone: 0,
      low_ctr: 0,
      rising: 0,
      falling: 0,
    };
    for (const o of report?.opportunities ?? []) {
      counts[o.kind] = (counts[o.kind] ?? 0) + 1;
    }
    return counts;
  }, [report?.opportunities]);

  const filteredOpps = useMemo(
    () => (report?.opportunities ?? []).filter((o) => o.kind === oppKind),
    [report?.opportunities, oppKind],
  );

  const filteredQueries = useMemo(() => {
    const list = report?.queries ?? [];
    const q = querySearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter((row) => row.query.toLowerCase().includes(q));
  }, [report?.queries, querySearch]);

  const filteredPages = useMemo(() => {
    const list = report?.pages ?? [];
    const q = pageSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter((row) => row.path.toLowerCase().includes(q));
  }, [report?.pages, pageSearch]);

  const trendCategories = useMemo(
    () => (report?.daily ?? []).map((d) => d.date.slice(5)),
    [report?.daily],
  );

  const trendSeries = useMemo(() => {
    const pts = report?.daily ?? [];
    if (pts.length === 0) return [];
    if (trendMode === 'traffic') {
      return [
        {
          id: 'clicks',
          name: t('gsc.kpi.clicks'),
          color: '#2563eb',
          values: pts.map((p) => p.clicks),
        },
        {
          id: 'impressions',
          name: t('gsc.kpi.impressions'),
          color: '#10b981',
          values: pts.map((p) => p.impressions),
        },
      ];
    }
    return [
      {
        id: 'ctr',
        name: t('gsc.kpi.ctr'),
        color: '#8b5cf6',
        values: pts.map((p) => Number(p.ctr_pct.toFixed(2))),
      },
      {
        id: 'position',
        name: t('gsc.kpi.position'),
        color: '#f59e0b',
        values: pts.map((p) => Number(p.position.toFixed(1))),
      },
    ];
  }, [report?.daily, trendMode, t]);

  const oppCols: TableColumn<GscOpportunityDto>[] = [
    {
      key: 'query',
      header: t('gsc.col.query'),
      sortable: true,
      cell: (r) => <span className="font-mono text-xs font-medium">{r.query}</span>,
    },
    {
      key: 'impressions',
      header: t('gsc.kpi.impressions'),
      width: '110px',
      align: 'right',
      sortable: true,
      cell: (r) => (
        <span className="font-mono text-xs tabular-nums">
          {Math.round(r.impressions).toLocaleString()}
        </span>
      ),
    },
    {
      key: 'clicks',
      header: t('gsc.kpi.clicks'),
      width: '110px',
      align: 'right',
      sortable: true,
      cell: (r) => (
        <div className="font-mono text-xs tabular-nums">
          <span>{Math.round(r.clicks).toLocaleString()}</span>
          {r.clicks_delta !== 0 && (
            <span
              className={`ml-1.5 text-[10px] ${
                r.clicks_delta > 0 ? 'text-emerald-500' : 'text-rose-500'
              }`}
            >
              {r.clicks_delta > 0 ? '+' : ''}
              {Math.round(r.clicks_delta)}
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'ctr_pct',
      header: t('gsc.kpi.ctr'),
      width: '120px',
      align: 'right',
      sortable: true,
      cell: (r) => (
        <div className="font-mono text-xs tabular-nums">
          <div>{r.ctr_pct.toFixed(1)}%</div>
          {r.expected_ctr_pct !== null && (
            <div className="text-[10px] text-muted-foreground">
              {t('gsc.opp.expected', { pct: r.expected_ctr_pct.toFixed(0) })}
            </div>
          )}
        </div>
      ),
    },
    {
      key: 'position',
      header: t('gsc.kpi.position'),
      width: '100px',
      align: 'right',
      sortable: true,
      cell: (r) => <span className="font-mono text-xs tabular-nums">#{r.position.toFixed(1)}</span>,
    },
  ];

  const pageCols: TableColumn<GscPageInsightDto>[] = [
    {
      key: 'path',
      header: t('geo.matrix.page'),
      sortable: true,
      cell: (r) => <span className="block truncate font-mono text-xs font-semibold">{r.path}</span>,
    },
    {
      key: 'signal',
      header: t('gsc.col.seoGeoSignal'),
      width: '160px',
      sortable: true,
      cell: (r) => (
        <AnimatedBadge status={signalTone(r.signal)} size="sm" showIcon={false}>
          {signalLabel(r.signal)}
        </AnimatedBadge>
      ),
    },
    {
      key: 'clicks',
      header: t('gsc.col.googleClicks'),
      width: '115px',
      align: 'right',
      sortable: true,
      cell: (r) => (
        <div className="font-mono text-xs tabular-nums">
          <div className="font-semibold">{Math.round(r.clicks).toLocaleString()}</div>
          <div className="text-[10px] text-muted-foreground">
            {Math.round(r.impressions).toLocaleString()} imp
          </div>
        </div>
      ),
    },
    {
      key: 'ctr_pct',
      header: t('gsc.col.ctrRank'),
      width: '110px',
      align: 'right',
      sortable: true,
      cell: (r) => (
        <div className="font-mono text-xs tabular-nums">
          <div>{r.ctr_pct.toFixed(1)}%</div>
          <div className="text-[10px] text-muted-foreground">
            {r.position > 0 ? `#${r.position.toFixed(1)}` : '—'}
          </div>
        </div>
      ),
    },
    {
      key: 'ai_sessions',
      header: t('gsc.col.geoFootprint'),
      width: '125px',
      align: 'right',
      sortable: true,
      cell: (r) => (
        <div className="font-mono text-xs tabular-nums">
          <div>{r.ai_sessions.toLocaleString()} AI</div>
          <div className="text-[10px] text-muted-foreground">
            {r.ai_crawler_hits.toLocaleString()} {t('geo.hits')}
          </div>
        </div>
      ),
    },
    {
      key: 'ai_revenue',
      header: t('geo.matrix.revenue'),
      width: '115px',
      align: 'right',
      sortable: true,
      sortValue: (r) =>
        Object.values(r.ai_revenue_by_currency).reduce((acc, v) => acc + v, 0),
      cell: (r) =>
        Object.keys(r.ai_revenue_by_currency).length > 0 ? (
          <div className="font-mono text-xs font-semibold text-emerald-600 tabular-nums dark:text-emerald-400">
            {formatRevenue(r.ai_revenue_by_currency)}
          </div>
        ) : (
          <span className="font-mono text-xs text-muted-foreground">—</span>
        ),
    },
  ];

  const queryCols: TableColumn<GscQueryRowDto>[] = [
    {
      key: 'query',
      header: t('gsc.col.query'),
      sortable: true,
      cell: (r) => (
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate font-mono text-xs font-medium">{r.query}</span>
          {r.branded && (
            <AnimatedBadge status="info" size="sm" showIcon={false}>
              {t('gsc.branded.badge')}
            </AnimatedBadge>
          )}
        </div>
      ),
    },
    {
      key: 'clicks',
      header: t('gsc.kpi.clicks'),
      width: '105px',
      align: 'right',
      sortable: true,
      cell: (r) => (
        <span className="font-mono text-xs font-semibold tabular-nums">
          {Math.round(r.clicks).toLocaleString()}
        </span>
      ),
    },
    {
      key: 'impressions',
      header: t('gsc.kpi.impressions'),
      width: '115px',
      align: 'right',
      sortable: true,
      cell: (r) => (
        <span className="font-mono text-xs tabular-nums">
          {Math.round(r.impressions).toLocaleString()}
        </span>
      ),
    },
    {
      key: 'ctr_pct',
      header: t('gsc.kpi.ctr'),
      width: '90px',
      align: 'right',
      sortable: true,
      cell: (r) => <span className="font-mono text-xs tabular-nums">{r.ctr_pct.toFixed(1)}%</span>,
    },
    {
      key: 'position',
      header: t('gsc.kpi.position'),
      width: '105px',
      align: 'right',
      sortable: true,
      cell: (r) => (
        <div className="font-mono text-xs tabular-nums">
          <span>#{r.position.toFixed(1)}</span>
          {Math.abs(r.position_delta) >= 0.3 && (
            <span
              className={`ml-1.5 text-[10px] ${
                r.position_delta > 0 ? 'text-emerald-500' : 'text-rose-500'
              }`}
            >
              {r.position_delta > 0 ? '↑' : '↓'}
              {Math.abs(r.position_delta).toFixed(1)}
            </span>
          )}
        </div>
      ),
    },
  ];

  const clicksDelta = report ? pctChange(report.overview.clicks, report.overview.prev_clicks) : null;
  const impDelta = report
    ? pctChange(report.overview.impressions, report.overview.prev_impressions)
    : null;
  const ctrDelta =
    report && report.overview.prev_impressions > 0
      ? report.overview.ctr_pct - report.overview.prev_ctr_pct
      : null;
  const posDelta =
    report && report.overview.prev_avg_position > 0 && report.overview.avg_position > 0
      ? report.overview.prev_avg_position - report.overview.avg_position
      : null;

  const totalBrandedClicks =
    (report?.branded_split.branded.clicks ?? 0) + (report?.branded_split.non_branded.clicks ?? 0);
  const brandedSharePct =
    totalBrandedClicks > 0
      ? ((report?.branded_split.branded.clicks ?? 0) / totalBrandedClicks) * 100
      : 0;

  return (
    <div className="space-y-5">
      {/* Connection & Property Config Card */}
      <Card size="compact">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <SiteFavicon domain="google.com" size={16} />
            {t('gsc.title')}
            {status?.connected && (
              <AnimatedBadge status="success" size="sm" showIcon={false}>
                {status.google_email || t('gsc.connected')}
              </AnimatedBadge>
            )}
          </CardTitle>
          <CardDescription>{t('gsc.desc')}</CardDescription>
          <CardAction>
            {status?.connected ? (
              <div className="flex items-center gap-2">
                {status.site_url && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={forceRefreshing}
                    onClick={handleForceRefresh}
                  >
                    <RefreshCw className={`size-3.5 ${forceRefreshing ? 'animate-spin' : ''}`} />
                    {t('gsc.refresh')}
                  </Button>
                )}
                {canWrite && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disconnecting}
                    onClick={handleDisconnect}
                  >
                    <Unlink className="size-3.5" />
                    {t('gsc.disconnect')}
                  </Button>
                )}
              </div>
            ) : canWrite && status?.oauth_configured ? (
              <Button size="sm" variant="primary" disabled={connecting} onClick={handleConnect}>
                <Link2 className="size-3.5" />
                {connecting ? t('gsc.connecting') : t('gsc.connect')}
              </Button>
            ) : null}
          </CardAction>
        </CardHeader>
        <CardContent>
          {statusQuery.error ? (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400">
              {statusQuery.error instanceof Error
                ? statusQuery.error.message
                : t('gsc.toast.refreshFailed')}
            </div>
          ) : !status || statusQuery.isLoading ? (
            <div className="py-6 text-center text-xs text-muted-foreground">
              {t('common.loading')}
            </div>
          ) : !status.oauth_configured ? (
            <div className="rounded-xl border border-dashed border-border/80 bg-muted/20 p-4 text-xs text-muted-foreground">
              <div className="font-medium text-foreground">{t('gsc.notConfiguredTitle')}</div>
              <p className="mt-1">{t('gsc.notConfiguredDesc')}</p>
              <pre className="mt-2.5 overflow-x-auto rounded-lg bg-background/80 p-2.5 font-mono text-[11px] text-foreground">
                {`TRACKDOCK_OAUTH_GOOGLE_CLIENT_ID=...\nTRACKDOCK_OAUTH_GOOGLE_CLIENT_SECRET=...\n# Callback URI: ${
                  status.redirect_uri ||
                  `${
                    typeof window !== 'undefined' ? window.location.origin : 'https://analytics.example.com'
                  }/v1/auth/oauth/google/callback`
                }`}
              </pre>
            </div>
          ) : !status.connected ? (
            <div className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border/80 px-4 py-8 text-center">
              <p className="max-w-md text-xs text-muted-foreground">{t('gsc.emptyConnectDesc')}</p>
              {canWrite && (
                <Button size="sm" variant="primary" disabled={connecting} onClick={handleConnect}>
                  <Link2 className="size-3.5" />
                  {connecting ? t('gsc.connecting') : t('gsc.connect')}
                </Button>
              )}
              {status.redirect_uri && (
                <div className="mt-1 flex max-w-full flex-wrap items-center justify-center gap-1.5 rounded-lg bg-muted/40 px-2.5 py-1 text-[11px] text-muted-foreground">
                  <span>{t('gsc.callbackUri')}:</span>
                  <code className="break-all font-mono text-foreground">{status.redirect_uri}</code>
                  <CopyButton value={status.redirect_uri} />
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-2.5">
              {sitesQuery.error && (
                <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400">
                  {sitesQuery.error instanceof Error
                    ? sitesQuery.error.message
                    : t('gsc.toast.refreshFailed')}
                </div>
              )}
              <div className="grid gap-2.5 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                <BeSelect
                  value={selectedSite}
                  onValueChange={setSelectedSite}
                  placeholder={t('gsc.selectSitePlaceholder')}
                  options={siteOptions}
                  disabled={!canWrite}
                />
                <Input
                  size="sm"
                  value={brandTerms}
                  onChange={setBrandTerms}
                  placeholder={t('gsc.brandTermsPlaceholder')}
                  disabled={!canWrite}
                />
                {canWrite && (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={savingConfig || !selectedSite}
                    onClick={handleSaveConfig}
                  >
                    {savingConfig ? t('common.saving') : t('gsc.saveProperty')}
                  </Button>
                )}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Main GSC Analytics (shown once a property is bound) */}
      {status?.connected && status.site_url && (
        <>
          {reportQuery.error && (
            <Card size="compact">
              <CardContent className="py-5 text-center text-xs text-rose-500">
                {reportQuery.error instanceof Error
                  ? reportQuery.error.message
                  : t('gsc.toast.refreshFailed')}
              </CardContent>
            </Card>
          )}

          {/* 4 Overview KPIs with Period Deltas */}
          <section className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
            <Card size="compact">
              <CardHeader className="pb-1">
                <CardDescription className="text-[11px]">{t('gsc.kpi.clicks')}</CardDescription>
                <CardAction>
                  <MousePointerClick className="size-3.5 text-muted-foreground" />
                </CardAction>
              </CardHeader>
              <CardContent>
                <div className="font-mono text-2xl font-semibold tabular-nums">
                  <NumberTicker value={Math.round(report?.overview.clicks ?? 0)} />
                </div>
                {clicksDelta !== null && (
                  <div
                    className={`mt-1 flex items-center gap-0.5 font-mono text-[11px] ${
                      clicksDelta >= 0 ? 'text-emerald-500' : 'text-rose-500'
                    }`}
                  >
                    {clicksDelta >= 0 ? (
                      <ArrowUpRight className="size-3" />
                    ) : (
                      <ArrowDownRight className="size-3" />
                    )}
                    {Math.abs(clicksDelta).toFixed(1)}%
                  </div>
                )}
              </CardContent>
            </Card>
            <Card size="compact">
              <CardHeader className="pb-1">
                <CardDescription className="text-[11px]">{t('gsc.kpi.impressions')}</CardDescription>
                <CardAction>
                  <Eye className="size-3.5 text-muted-foreground" />
                </CardAction>
              </CardHeader>
              <CardContent>
                <div className="font-mono text-2xl font-semibold tabular-nums">
                  <NumberTicker value={Math.round(report?.overview.impressions ?? 0)} />
                </div>
                {impDelta !== null && (
                  <div
                    className={`mt-1 flex items-center gap-0.5 font-mono text-[11px] ${
                      impDelta >= 0 ? 'text-emerald-500' : 'text-rose-500'
                    }`}
                  >
                    {impDelta >= 0 ? (
                      <ArrowUpRight className="size-3" />
                    ) : (
                      <ArrowDownRight className="size-3" />
                    )}
                    {Math.abs(impDelta).toFixed(1)}%
                  </div>
                )}
              </CardContent>
            </Card>
            <Card size="compact">
              <CardHeader className="pb-1">
                <CardDescription className="text-[11px]">{t('gsc.kpi.ctr')}</CardDescription>
                <CardAction>
                  <Percent className="size-3.5 text-muted-foreground" />
                </CardAction>
              </CardHeader>
              <CardContent>
                <div className="font-mono text-2xl font-semibold tabular-nums">
                  {(report?.overview.ctr_pct ?? 0).toFixed(2)}%
                </div>
                {ctrDelta !== null && (
                  <div
                    className={`mt-1 font-mono text-[11px] ${
                      ctrDelta >= 0 ? 'text-emerald-500' : 'text-rose-500'
                    }`}
                  >
                    {ctrDelta >= 0 ? '+' : ''}
                    {ctrDelta.toFixed(2)} pp
                  </div>
                )}
              </CardContent>
            </Card>
            <Card size="compact">
              <CardHeader className="pb-1">
                <CardDescription className="text-[11px]">{t('gsc.kpi.position')}</CardDescription>
                <CardAction>
                  <Target className="size-3.5 text-muted-foreground" />
                </CardAction>
              </CardHeader>
              <CardContent>
                <div className="font-mono text-2xl font-semibold tabular-nums">
                  {report && report.overview.avg_position > 0
                    ? `#${report.overview.avg_position.toFixed(1)}`
                    : '—'}
                </div>
                {posDelta !== null && (
                  <div
                    className={`mt-1 font-mono text-[11px] ${
                      posDelta >= 0 ? 'text-emerald-500' : 'text-rose-500'
                    }`}
                  >
                    {posDelta >= 0 ? '↑' : '↓'} {Math.abs(posDelta).toFixed(1)}
                  </div>
                )}
              </CardContent>
            </Card>
          </section>

          {/* Daily Trend + Branded vs Non-Branded */}
          <Card size="compact">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                <TrendingUp className="size-4 text-muted-foreground" />
                {t('gsc.trendTitle')}
              </CardTitle>
              <CardDescription>
                {report ? `${report.start_date} – ${report.end_date}` : t('gsc.trendDesc')}
              </CardDescription>
              <CardAction>
                <Tabs
                  value={trendMode}
                  onValueChange={(v) => setTrendMode(v as 'traffic' | 'quality')}
                  variant="pill"
                >
                  <TabsList>
                    <TabsTrigger value="traffic">{t('gsc.trend.traffic')}</TabsTrigger>
                    <TabsTrigger value="quality">{t('gsc.trend.quality')}</TabsTrigger>
                  </TabsList>
                </Tabs>
              </CardAction>
            </CardHeader>
            <CardContent className="space-y-4">
              {trendSeries.length > 0 ? (
                <LineChart
                  series={trendSeries}
                  categories={trendCategories}
                  label={t('gsc.trendTitle')}
                  formatValue={(v) =>
                    trendMode === 'traffic' ? Math.round(v).toLocaleString() : v.toFixed(1)
                  }
                  status={reportQuery.isLoading ? 'loading' : 'ready'}
                />
              ) : (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  {reportQuery.isLoading ? t('common.loading') : t('gsc.emptyData')}
                </div>
              )}

              {/* Branded vs Non-Branded Split */}
              {report && (
                <div className="rounded-xl border border-border/70 bg-muted/20 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold">{t('gsc.branded.title')}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {report.branded_split.terms.length > 0
                        ? report.branded_split.terms.join(', ')
                        : t('gsc.branded.noTerms')}
                    </span>
                  </div>
                  <div className="mt-2 flex h-2 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full bg-blue-500"
                      style={{ width: `${Math.min(100, Math.max(0, brandedSharePct))}%` }}
                    />
                    <div
                      className="h-full bg-emerald-500"
                      style={{ width: `${Math.min(100, Math.max(0, 100 - brandedSharePct))}%` }}
                    />
                  </div>
                  <div className="mt-2.5 grid gap-3 sm:grid-cols-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="flex items-center gap-1.5">
                        <span className="size-2 rounded-full bg-blue-500" />
                        {t('gsc.branded.branded')} ({report.branded_split.branded.query_count})
                      </span>
                      <span className="font-mono tabular-nums">
                        {Math.round(report.branded_split.branded.clicks).toLocaleString()}{' '}
                        {t('gsc.kpi.clicks')} · {report.branded_split.branded.ctr_pct.toFixed(1)}%
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="flex items-center gap-1.5">
                        <span className="size-2 rounded-full bg-emerald-500" />
                        {t('gsc.branded.nonBranded')} ({report.branded_split.non_branded.query_count})
                      </span>
                      <span className="font-mono tabular-nums">
                        {Math.round(report.branded_split.non_branded.clicks).toLocaleString()}{' '}
                        {t('gsc.kpi.clicks')} · {report.branded_split.non_branded.ctr_pct.toFixed(1)}%
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          {/* SEO Opportunities */}
          <Card size="compact">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                <Sparkles className="size-4 text-muted-foreground" />
                {t('gsc.opp.title')}
              </CardTitle>
              <CardDescription>{t('gsc.opp.desc')}</CardDescription>
              <CardAction>
                <Tabs
                  value={oppKind}
                  onValueChange={(v) => setOppKind(v as GscOpportunityKind)}
                  variant="pill"
                >
                  <TabsList>
                    <TabsTrigger value="strike_zone">
                      {t('gsc.opp.strikeZone')} ({oppCounts.strike_zone})
                    </TabsTrigger>
                    <TabsTrigger value="low_ctr">
                      {t('gsc.opp.lowCtr')} ({oppCounts.low_ctr})
                    </TabsTrigger>
                    <TabsTrigger value="rising">
                      {t('gsc.opp.rising')} ({oppCounts.rising})
                    </TabsTrigger>
                    <TabsTrigger value="falling">
                      {t('gsc.opp.falling')} ({oppCounts.falling})
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              </CardAction>
            </CardHeader>
            <CardContent>
              <Table
                data={filteredOpps}
                columns={oppCols}
                getRowId={(r) => `${r.kind}:${r.query}`}
                height={240}
                rowHeight={46}
                loading={reportQuery.isLoading && !report}
                emptyState={
                  <div className="py-8 text-center text-xs text-muted-foreground">
                    {t('gsc.opp.empty')}
                  </div>
                }
              />
            </CardContent>
          </Card>

          {/* SEO x GEO x Revenue Page Matrix */}
          <Card size="compact">
            <CardHeader>
              <CardTitle className="text-sm">{t('gsc.pagesTitle')}</CardTitle>
              <CardDescription>{t('gsc.pagesDesc')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="w-full max-w-xs">
                <Input
                  size="sm"
                  value={pageSearch}
                  onChange={setPageSearch}
                  placeholder={t('gsc.pagesSearchPlaceholder')}
                  leftIcon={<Search className="size-3.5 text-muted-foreground" />}
                />
              </div>
              <Table
                data={filteredPages}
                columns={pageCols}
                getRowId={(r) => r.path}
                height={300}
                rowHeight={50}
                loading={reportQuery.isLoading && !report}
                emptyState={
                  <div className="py-8 text-center text-xs text-muted-foreground">
                    {t('gsc.emptyData')}
                  </div>
                }
              />
            </CardContent>
          </Card>

          {/* Top Queries Table + Devices / Countries */}
          <Card size="compact">
            <CardHeader>
              <CardTitle className="text-sm">{t('gsc.queriesTitle')}</CardTitle>
              <CardDescription>{t('gsc.queriesDesc')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="w-full max-w-xs">
                <Input
                  size="sm"
                  value={querySearch}
                  onChange={setQuerySearch}
                  placeholder={t('gsc.queriesSearchPlaceholder')}
                  leftIcon={<Search className="size-3.5 text-muted-foreground" />}
                />
              </div>
              <Table
                data={filteredQueries}
                columns={queryCols}
                getRowId={(r) => r.query}
                height={300}
                rowHeight={44}
                loading={reportQuery.isLoading && !report}
                emptyState={
                  <div className="py-8 text-center text-xs text-muted-foreground">
                    {t('gsc.emptyData')}
                  </div>
                }
              />
            </CardContent>
          </Card>

          <section className="grid gap-4 lg:grid-cols-2">
            <Card size="compact">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <Monitor className="size-4 text-muted-foreground" />
                  {t('gsc.devicesTitle')}
                </CardTitle>
              </CardHeader>
              <CardContent>
                {report && report.devices.length > 0 ? (() => {
                  const maxClicks = Math.max(...report.devices.map((d) => d.clicks), 1);
                  const formatDeviceLabel = (raw: string) => {
                    const key = raw.trim().toLowerCase();
                    if (key === 'desktop') return t('gsc.device.desktop');
                    if (key === 'mobile') return t('gsc.device.mobile');
                    if (key === 'tablet') return t('gsc.device.tablet');
                    return raw;
                  };
                  return (
                    <div className="space-y-1.5">
                      {report.devices.map((d) => {
                        const barWidth = Math.max(3, Math.round((d.clicks / maxClicks) * 100));
                        const rawCode = d.key.trim().toUpperCase();
                        const label = formatDeviceLabel(d.key);
                        return (
                          <div
                            key={d.key}
                            className="relative flex items-center justify-between gap-3 overflow-hidden rounded-lg px-2.5 py-1.5 text-xs"
                          >
                            <div
                              className="pointer-events-none absolute inset-y-0 left-0 rounded-r bg-muted/55 transition-all"
                              style={{ width: `${barWidth}%` }}
                            />
                            <span className="relative z-10 flex min-w-0 items-center gap-2">
                              <TechRowIcon kind="devices" value={d.key} />
                              <span className="truncate font-medium text-foreground">{label}</span>
                              {label.toUpperCase() !== rawCode && (
                                <span className="shrink-0 font-mono text-[10px] text-muted-foreground/75">
                                  {rawCode}
                                </span>
                              )}
                            </span>
                            <span className="relative z-10 shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                              <span className="font-semibold text-foreground">
                                {Math.round(d.clicks).toLocaleString()}
                              </span>{' '}
                              {t('gsc.kpi.clicks')} · {d.ctr_pct.toFixed(1)}% · #{d.position.toFixed(1)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  );
                })() : (
                  <div className="py-6 text-center text-xs text-muted-foreground">
                    {t('gsc.emptyData')}
                  </div>
                )}
              </CardContent>
            </Card>
            <Card size="compact">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <Globe className="size-4 text-muted-foreground" />
                  {t('gsc.countriesTitle')}
                </CardTitle>
              </CardHeader>
              <CardContent>
                {report && report.countries.length > 0 ? (() => {
                  const topCountries = report.countries.slice(0, 10);
                  const maxClicks = Math.max(...topCountries.map((c) => c.clicks), 1);
                  return (
                    <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
                      {topCountries.map((c) => {
                        const barWidth = Math.max(3, Math.round((c.clicks / maxClicks) * 100));
                        const rawCode = c.key.trim().toUpperCase();
                        const countryName = formatCountryName(c.key, locale);
                        return (
                          <div
                            key={c.key}
                            title={`${countryName} (${rawCode})`}
                            className="relative flex items-center justify-between gap-3 overflow-hidden rounded-lg px-2.5 py-1.5 text-xs"
                          >
                            <div
                              className="pointer-events-none absolute inset-y-0 left-0 rounded-r bg-muted/55 transition-all"
                              style={{ width: `${barWidth}%` }}
                            />
                            <span className="relative z-10 flex min-w-0 items-center gap-2">
                              <GeoRowIcon kind="countries" value={c.key} />
                              <span className="truncate font-medium text-foreground">
                                {countryName}
                              </span>
                              {countryName.toUpperCase() !== rawCode && (
                                <span className="shrink-0 font-mono text-[10px] text-muted-foreground/75">
                                  {rawCode}
                                </span>
                              )}
                            </span>
                            <span className="relative z-10 shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                              <span className="font-semibold text-foreground">
                                {Math.round(c.clicks).toLocaleString()}
                              </span>{' '}
                              {t('gsc.kpi.clicks')} · {c.ctr_pct.toFixed(1)}% · #{c.position.toFixed(1)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  );
                })() : (
                  <div className="py-6 text-center text-xs text-muted-foreground">
                    {t('gsc.emptyData')}
                  </div>
                )}
              </CardContent>
            </Card>
          </section>
        </>
      )}
    </div>
  );
}
