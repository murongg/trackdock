import { useProjectTimezone, bucketLabels, projectDate, projectTime } from '@/lib/timezone';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { BarChart3, CreditCard, DollarSign, Receipt, TrendingUp, Users } from 'lucide-react';
import { BarChart } from '@/components/charts/bar-chart';
import { DonutChart, DonutChartCenter, DonutChartLegend, DonutChartPlot } from '@/components/charts/donut-chart';
import { LineChart } from '@/components/charts/line-chart';
import { AnimatedBadge } from '@/components/motion/animated-badge';
import { toast } from '@/components/motion/animated-toast-stack';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/motion/card';
import { NumberTicker } from '@/components/motion/number-ticker';
import { DeltaChip } from '@/components/openpanel-layout';
import { SaasKpiStrip, SaasPillBarChart, type SaasKpiTile } from '@/components/saas-kpi-strip';
import { Table } from '@/components/motion/table';
import { cn } from '@/lib/utils';
import type { TableColumn } from '@/components/motion/table/types';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import {
  buildDateRange,
  formatAmount,
  trackdockApi,
  type BreakdownRowDto,
  type EnrichedEventDto,
  type MetricsResultDto,
  type TimeRangeKey,
  type TrendResultDto,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';
import { getDefaultBucket } from '@/lib/date-range';

interface RevenuePageProps {
  clientId: string;
  range: TimeRangeKey;
  refreshTick: number;
  onOpenProfile: (profileId: string) => void;
}

export function RevenuePage({
  clientId,
  range,
  refreshTick,
  onOpenProfile,
}: RevenuePageProps) {
  const t = useT();
  const timezone = useProjectTimezone();
  const [activeMetric, setActiveMetric] = useState<'revenue' | 'paying_users' | 'arpu' | 'aov'>('revenue');
  const [detailChartMode, setDetailChartMode] = useState<'bars' | 'line'>('line');
  const [dimTab, setDimTab] = useState<'props.plan' | 'country' | 'ai_engine'>('props.plan');
  const [metrics, setMetrics] = useState<MetricsResultDto | null>(null);
  const [revTrend, setRevTrend] = useState<TrendResultDto | null>(null);
  const [byChannel, setByChannel] = useState<BreakdownRowDto[]>([]);
  const [byDim, setByDim] = useState<BreakdownRowDto[]>([]);
  const [txns, setTxns] = useState<EnrichedEventDto[]>([]);
  const [selected, setSelected] = useState('');
  const [currencies, setCurrencies] = useState<string[]>([]);
  const [currency, setCurrency] = useState('');
  const money = (value: number) => formatAmount(value, currency);

  const loadRevenue = useCallback(async (signal: AbortSignal) => {
    if (!clientId) return;
    try {
      const dateRange = buildDateRange(range, Date.now(), timezone);
      const revFilter = [
        { field: { kind: 'column' as const, name: 'name' }, op: 'eq', value: '$revenue' },
      ];
      const all = await trackdockApi.queryMetrics(clientId, dateRange, revFilter, true, signal);
      const units = Object.keys(all.revenue_by_currency);
      const unit = units.includes(selected) ? selected : units[0] ?? '';
      const filters = unit && (unit !== 'XXX' || units.length > 1)
        ? [{ field: { kind: 'column' as const, name: 'currency' }, op: 'eq', value: unit }]
        : [];
      const [mRes, tRes, chRes, evRes] = await Promise.all([
        units.length > 1 ? trackdockApi.queryMetrics(clientId, dateRange, [...revFilter, ...filters], true, signal) : all,
        trackdockApi.queryTrends(
          clientId,
          {
            range: dateRange,
            bucket: getDefaultBucket(range, Date.now(), timezone),
            series: [
              {
                id: 'revenue',
                event_name: '$revenue',
                agg: 'sum',
                agg_field: { kind: 'column', name: 'revenue' },
                filters,
              },
              {
                id: 'paying_users',
                event_name: '$revenue',
                agg: 'unique_users',
                agg_field: null,
                filters,
              },
              {
                id: 'orders',
                event_name: '$revenue',
                agg: 'count',
                agg_field: null,
                filters,
              },
            ],
          },
          signal,
        ),
        trackdockApi.queryBreakdown(
          clientId,
          {
            range: dateRange,
            event_name: '$revenue',
            filters,
            dimension: { kind: 'column', name: 'channel' },
            agg: 'sum',
            limit: 6,
          },
          signal,
        ),
        trackdockApi.queryEvents(
          clientId,
          {
            range: dateRange,
            event_name: '$revenue',
            filters,
            limit: 60,
          },
          signal,
        ),
      ]);
      if (signal.aborted) return;
      setCurrencies(units);
      setCurrency(unit);
      setMetrics(mRes);
      setRevTrend(tRes);
      setByChannel(chRes.rows.filter(row => row.value > 0));
      setTxns(evRes.events);
    } catch (err) {
      if (signal.aborted) return;
      toast.error(err instanceof Error ? err.message : 'Failed to load revenue analytics');
    }
  }, [timezone, clientId, range, selected]);

  useEffect(() => {
    const controller = new AbortController();
    void loadRevenue(controller.signal);
    return () => controller.abort();
  }, [loadRevenue, refreshTick]);

  // Isolate dimension breakdown fetch so switching `dimTab` only refetches this single chart.
  useEffect(() => {
    if (!clientId) return;
    const controller = new AbortController();
    const dateRange = buildDateRange(range, Date.now(), timezone);
    const filters =
      currency && (currency !== 'XXX' || currencies.length > 1)
        ? [{ field: { kind: 'column' as const, name: 'currency' }, op: 'eq', value: currency }]
        : [];
    void trackdockApi
      .queryBreakdown(
        clientId,
        {
          range: dateRange,
          event_name: '$revenue',
          filters,
          dimension: dimTab.startsWith('props.')
            ? { kind: 'prop', name: dimTab.slice(6) }
            : { kind: 'column', name: dimTab },
          agg: 'sum',
          limit: 8,
        },
        controller.signal,
      )
      .then((res) => {
        if (!controller.signal.aborted) setByDim(res.rows);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        toast.error(err instanceof Error ? err.message : 'Failed to load revenue breakdown');
      });
    return () => controller.abort();
  }, [clientId, timezone, range, dimTab, currency, currencies.length, refreshTick]);

  const { categories, revVals, userVals, arpuVals, aovVals } = useMemo(() => {
    const byId = new Map((revTrend?.series ?? []).map((s) => [s.id, s]));
    const revPts = byId.get('revenue')?.points ?? revTrend?.series[0]?.points ?? [];
    const uVals = (byId.get('paying_users')?.points ?? []).map((p) => p.value);
    const oVals = (byId.get('orders')?.points ?? []).map((p) => p.value);
    const rVals = revPts.map((p) => p.value);
    const revBucket = getDefaultBucket(range, Date.now(), timezone);
    const revDateRange = buildDateRange(range, Date.now(), timezone);
    const spanMs = revDateRange.end_ms - revDateRange.start_ms;
    return {
      categories: bucketLabels(revPts, revBucket, timezone, spanMs),
      revVals: rVals,
      userVals: uVals,
      arpuVals: rVals.map((r, i) => ((uVals[i] ?? 0) > 0 ? Number((r / uVals[i]).toFixed(2)) : 0)),
      aovVals: rVals.map((r, i) => ((oVals[i] ?? 0) > 0 ? Number((r / oVals[i]).toFixed(2)) : 0)),
    };
  }, [revTrend, range, timezone]);

  const prev = metrics?.previous;
  const deltaPct = (cur: number, prevVal?: number): number | null => {
    if (prevVal === undefined || prevVal <= 0) return null;
    return Number((((cur - prevVal) / prevVal) * 100).toFixed(1));
  };

  const totalRev = metrics?.total_revenue ?? 0;
  const payingUsers = metrics?.unique_visitors ?? 0;
  const txnCount = metrics?.total_events ?? 0;
  const arpu = payingUsers > 0 ? totalRev / payingUsers : 0;
  const aov = txnCount > 0 ? totalRev / txnCount : 0;

  const prevRev = prev?.total_revenue;
  const prevUsers = prev?.unique_visitors;
  const prevArpu = prev && prev.unique_visitors > 0 ? prev.total_revenue / prev.unique_visitors : undefined;
  const prevAov = prev && prev.total_events > 0 ? prev.total_revenue / prev.total_events : undefined;

  const refundStats = useMemo(() => {
    let gross = 0;
    let refunded = 0;
    for (const r of txns) {
      const amt = r.revenue ?? 0;
      if (amt < 0 || Boolean(r.properties?.refund)) refunded += Math.abs(amt);
      else gross += amt;
    }
    return { gross, refunded };
  }, [txns]);

  const kpiTiles: SaasKpiTile[] = [
    {
      key: 'revenue',
      label: t('revenue.totalRevenue'),
      icon: <DollarSign className="size-3 text-emerald-400" />,
      display: <span>{money(totalRev)}</span>,
      previousDisplay: prevRev !== undefined ? money(prevRev) : null,
      delta: deltaPct(totalRev, prevRev),
      color: '#10b981',
      bars: revVals,
      chartable: true,
    },
    {
      key: 'paying_users',
      label: t('revenue.payingCustomers'),
      icon: <Users className="size-3 text-blue-400" />,
      display: <NumberTicker value={payingUsers} />,
      previousDisplay: prevUsers !== undefined ? prevUsers.toLocaleString() : null,
      delta: deltaPct(payingUsers, prevUsers),
      color: '#3b82f6',
      bars: userVals,
      chartable: true,
    },
    {
      key: 'arpu',
      label: t('revenue.arpu'),
      icon: <TrendingUp className="size-3 text-violet-400" />,
      display: <span>{money(arpu)}</span>,
      previousDisplay: prevArpu !== undefined ? money(prevArpu) : null,
      delta: deltaPct(arpu, prevArpu),
      color: '#8b5cf6',
      bars: arpuVals,
      chartable: true,
    },
    {
      key: 'aov',
      label: t('revenue.aov', { count: txnCount }),
      icon: <CreditCard className="size-3 text-cyan-400" />,
      display: <span>{money(aov)}</span>,
      previousDisplay: prevAov !== undefined ? money(prevAov) : null,
      delta: deltaPct(aov, prevAov),
      color: '#06b6d4',
      bars: aovVals,
      chartable: true,
    },
  ];
  const activeTile = kpiTiles.find((k) => k.key === activeMetric) ?? kpiTiles[0];
  const activeValues =
    activeMetric === 'paying_users'
      ? userVals
      : activeMetric === 'arpu'
        ? arpuVals
        : activeMetric === 'aov'
          ? aovVals
          : revVals;
  const formatActiveValue = (v: number) =>
    activeMetric === 'paying_users' ? Math.round(v).toLocaleString() : money(v);
  const formatCompactTotal = (v: number) => {
    const abs = Math.abs(v);
    if (abs >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (abs >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
    return v.toFixed(0);
  };

  const columns: TableColumn<EnrichedEventDto>[] = [
    {
      key: 'profile_id',
      header: t('revenue.col.customer'),
      sortable: true,
      cell: (r) => (
        <button
          type="button"
          onClick={() => onOpenProfile(r.profile_id)}
          className="cursor-pointer font-mono text-xs text-blue-400 hover:underline"
        >
          {r.profile_id}
        </button>
      ),
    },
    {
      key: 'revenue',
      header: t('revenue.col.amount'),
      align: 'right',
      sortable: true,
      cell: (r) => {
        const amt = r.revenue ?? 0;
        const isRefund = amt < 0 || Boolean(r.properties?.refund);
        return (
          <span
            className={`font-mono text-xs font-semibold tabular-nums ${
              isRefund ? 'text-rose-400' : ''
            }`}
          >
            {formatAmount(amt, r.currency)}
          </span>
        );
      },
    },
    {
      key: 'source',
      header: t('revenue.col.origin'),
      cell: (r) => {
        const isRefund = (r.revenue ?? 0) < 0 || Boolean(r.properties?.refund);
        return (
          <div className="flex items-center gap-1">
            <AnimatedBadge status={r.source === 'webhook' ? 'info' : 'neutral'} size="sm" showIcon={false}>
              {r.source}
            </AnimatedBadge>
            {isRefund && (
              <AnimatedBadge status="danger" size="sm" showIcon={false}>
                refund
              </AnimatedBadge>
            )}
          </div>
        );
      },
    },
    {
      key: 'plan',
      header: t('revenue.col.plan'),
      cell: (r) => (
        <span className="font-mono text-xs text-muted-foreground">
          {String(r.properties?.plan ?? '—')}
        </span>
      ),
    },
    {
      key: 'channel',
      header: t('revenue.col.source'),
      cell: (r) => (
        <span className="text-xs text-muted-foreground">{r.ai_engine || r.channel || 'direct'}</span>
      ),
    },
    {
      key: 'created_at_ms',
      header: t('revenue.col.date'),
      align: 'right',
      cell: (r) => (
        <span className="font-mono text-xs text-muted-foreground">
          {projectDate(r.created_at_ms, timezone)} {projectTime(r.created_at_ms, timezone).slice(0, 5)}
        </span>
      ),
    },
  ];

  return (
    <div className="space-y-5">
      {currencies.length > 1 && (
        <Tabs value={currency} onValueChange={setSelected} variant="segment" className="min-w-0 max-w-full">
          <TabsList>
            {currencies.map(unit => <TabsTrigger key={unit} value={unit}>{unit}</TabsTrigger>)}
          </TabsList>
        </Tabs>
      )}
      {/* Unwrapped Rounded SaaS KPI Strip + Flush Detail Chart */}
      <div className="space-y-3.5">
        <SaasKpiStrip
          tiles={kpiTiles}
          activeKey={activeMetric}
          onSelect={(k) => setActiveMetric(k as typeof activeMetric)}
          layoutId="revenue-kpi-active-ring"
          columnsClassName="grid-cols-2 lg:grid-cols-4"
          fromPrefix="vs"
        />

        <div className="rounded-2xl border border-border/80 bg-card p-4">
          <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <span
                  className="size-2 rounded-full"
                  style={{ backgroundColor: activeTile.color }}
                />
                <span>{activeTile.label}</span>
                <span>·</span>
                <span>{t('revenue.velocityDesc')}</span>
              </div>
              <div className="mt-1 flex flex-wrap items-baseline gap-2.5">
                <span className="font-mono text-2xl font-semibold tracking-tight text-foreground tabular-nums">
                  {activeTile.display}
                </span>
                <DeltaChip deltaPct={activeTile.delta ?? null} />
                {activeTile.previousDisplay && (
                  <span className="font-mono text-xs text-muted-foreground tabular-nums">
                    vs {activeTile.previousDisplay}
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {refundStats.refunded > 0 && (
                <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums">
                  <span className="text-muted-foreground">
                    Gross {money(refundStats.gross)}
                  </span>
                  <span className="text-rose-400">
                    -{money(refundStats.refunded)}
                  </span>
                </div>
              )}
              <div className="inline-flex rounded-full border border-border/80 bg-muted/30 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setDetailChartMode('line')}
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 font-medium transition-colors',
                    detailChartMode === 'line'
                      ? 'bg-foreground text-background'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <TrendingUp className="size-3" />
                  {t('overview.chart.line')}
                </button>
                <button
                  type="button"
                  onClick={() => setDetailChartMode('bars')}
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 font-medium transition-colors',
                    detailChartMode === 'bars'
                      ? 'bg-foreground text-background'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <BarChart3 className="size-3" />
                  {t('overview.chart.bars')}
                </button>
              </div>
            </div>
          </div>

          {detailChartMode === 'bars' ? (
            <SaasPillBarChart
              categories={categories.length ? categories : ['—']}
              values={activeValues.length ? activeValues : [0]}
              color={activeTile.color}
              formatValue={formatActiveValue}
              statsLabels={{
                high: t('overview.stat.high'),
                low: t('overview.stat.low'),
                average: t('overview.stat.average'),
                latest: t('overview.stat.latest'),
              }}
            />
          ) : (
            <LineChart
              series={[
                {
                  id: activeMetric,
                  name: activeTile.label,
                  color: activeTile.color,
                  values: activeValues.length ? activeValues : [0],
                },
              ]}
              categories={categories.length ? categories : ['—']}
              variant="area"
              curve="monotone"
              label={activeTile.label}
              formatValue={formatActiveValue}
            />
          )}
        </div>
      </div>

      {/* Attribution Breakdown */}
      <section className="grid gap-4 lg:grid-cols-2">
        <Card size="compact">
          <CardHeader>
            <CardTitle className="text-sm">{t('revenue.byChannel')}</CardTitle>
            <CardDescription>{t('revenue.byChannelDesc')}</CardDescription>
          </CardHeader>
          <CardContent>
            {byChannel.length > 0 ? (
              <DonutChart
                segments={byChannel.map((r, i) => ({
                  id: r.key,
                  name: r.key,
                  value: r.value,
                  color: ['#3b82f6', '#475569', '#64748b', '#94a3b8', '#cbd5e1'][i % 5],
                }))}
                label={t('revenue.byChannel')}
                formatValue={money}
              >
                <div className="grid items-center gap-4 sm:grid-cols-[minmax(0,11.5rem)_1fr]">
                  <DonutChartPlot className="mx-auto w-full max-w-[11.5rem]">
                    <DonutChartCenter>
                      {(segment, total) => (
                        <div className="text-center">
                          <div className="font-mono text-lg font-semibold tracking-tight text-foreground tabular-nums">
                            {formatCompactTotal(segment?.value ?? total)}
                          </div>
                          <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
                            {segment?.name ?? (currency || 'USD')}
                          </div>
                        </div>
                      )}
                    </DonutChartCenter>
                  </DonutChartPlot>
                  <DonutChartLegend />
                </div>
              </DonutChart>
            ) : (
              <div className="py-10 text-center text-xs text-muted-foreground">
                {t('revenue.noEvents')}
              </div>
            )}
          </CardContent>
        </Card>

        <Card size="compact">
          <CardHeader>
            <CardTitle className="text-sm">{t('revenue.breakdownTitle')}</CardTitle>
            <CardDescription>{t('revenue.breakdownDesc')}</CardDescription>
            <CardAction>
              <Tabs
                value={dimTab}
                onValueChange={(v) => setDimTab(v as typeof dimTab)}
                variant="underline"
              >
                <TabsList>
                  <TabsTrigger value="props.plan">{t('revenue.tab.plan')}</TabsTrigger>
                  <TabsTrigger value="country">{t('revenue.tab.country')}</TabsTrigger>
                  <TabsTrigger value="ai_engine">{t('revenue.tab.aiEngine')}</TabsTrigger>
                </TabsList>
              </Tabs>
            </CardAction>
          </CardHeader>
          <CardContent>
            {byDim.length > 0 ? (
              <BarChart
                series={[
                  {
                    id: 'rev_dim',
                    name: currency,
                    color: '#3b82f6',
                    values: byDim.map((r) => r.value),
                  },
                ]}
                categories={byDim.map((r) => r.key)}
                label={t('revenue.breakdownTitle')}
                formatValue={money}
              />
            ) : (
              <div className="py-10 text-center text-xs text-muted-foreground">{t('common.noData')}</div>
            )}
          </CardContent>
        </Card>
      </section>

      {/* Recent Revenue Transactions */}
      <Card size="compact">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Receipt className="size-4 text-muted-foreground" />
            {t('revenue.recentTxns')}
          </CardTitle>
          <CardDescription>{t('revenue.recentTxnsDesc')}</CardDescription>
        </CardHeader>
        <CardContent>
          <Table
            data={txns}
            columns={columns}
            getRowId={(r) => r.event_id}
            height={300}
            rowHeight={40}
          />
        </CardContent>
      </Card>
    </div>
  );
}
