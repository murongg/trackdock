import { useCallback, useEffect, useMemo, useState } from 'react';
import { CreditCard, DollarSign, Receipt, TrendingUp, Users } from 'lucide-react';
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
import { Table } from '@/components/motion/table';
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
      const dateRange = buildDateRange(range);
      const revFilter = [
        { field: { kind: 'column' as const, name: 'name' }, op: 'eq', value: '$revenue' },
      ];
      const all = await trackdockApi.queryMetrics(clientId, dateRange, revFilter, false, signal);
      const units = Object.keys(all.revenue_by_currency);
      const unit = units.includes(selected) ? selected : units[0] ?? '';
      const filters = unit && (unit !== 'XXX' || units.length > 1)
        ? [{ field: { kind: 'column' as const, name: 'currency' }, op: 'eq', value: unit }]
        : [];
      const [mRes, tRes, chRes, dimRes, evRes] = await Promise.all([
        units.length > 1 ? trackdockApi.queryMetrics(clientId, dateRange, [...revFilter, ...filters], false, signal) : all,
        trackdockApi.queryTrends(clientId, {
          range: dateRange,
          bucket: range === '24h' ? 'hour' : 'day',
          series: [
            {
              id: 'revenue',
              event_name: '$revenue',
              agg: 'sum',
              agg_field: { kind: 'column', name: 'revenue' },
              filters,
            },
          ],
        }),
        trackdockApi.queryBreakdown(clientId, {
          range: dateRange,
          event_name: '$revenue',
          filters,
          dimension: { kind: 'column', name: 'channel' },
          agg: 'sum',
          limit: 6,
        }),
        trackdockApi.queryBreakdown(clientId, {
          range: dateRange,
          event_name: '$revenue',
          filters,
          dimension: dimTab.startsWith('props.')
            ? { kind: 'prop', name: dimTab.slice(6) }
            : { kind: 'column', name: dimTab },
          agg: 'sum',
          limit: 8,
        }),
        trackdockApi.queryEvents(clientId, {
          range: dateRange,
          event_name: '$revenue',
          filters,
          limit: 60,
        }),
      ]);
      if (signal.aborted) return;
      setCurrencies(units);
      setCurrency(unit);
      setMetrics(mRes);
      setRevTrend(tRes);
      setByChannel(chRes.rows.filter(row => row.value > 0));
      setByDim(dimRes.rows);
      setTxns(evRes.events);
    } catch (err) {
      if (signal.aborted) return;
      toast.error(err instanceof Error ? err.message : 'Failed to load revenue analytics');
    }
  }, [clientId, range, dimTab, selected]);

  useEffect(() => {
    const controller = new AbortController();
    void loadRevenue(controller.signal);
    return () => controller.abort();
  }, [loadRevenue, refreshTick]);

  const { categories, values } = useMemo(() => {
    const pts = revTrend?.series[0]?.points ?? [];
    return {
      categories: pts.map((p) => {
        const d = new Date(p.bucket_ms);
        return range === '24h'
          ? `${String(d.getUTCHours()).padStart(2, '0')}:00`
          : `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
      }),
      values: pts.map((p) => p.value),
    };
  }, [revTrend, range]);

  const totalRev = metrics?.total_revenue ?? 0;
  const payingUsers = metrics?.unique_visitors ?? 0;
  const txnCount = metrics?.total_events ?? 0;
  const arpu = payingUsers > 0 ? totalRev / payingUsers : 0;
  const aov = txnCount > 0 ? totalRev / txnCount : 0;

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
          {new Date(r.created_at_ms).toISOString().slice(0, 16).replace('T', ' ')}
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
      {/* KPI Strip */}
      <section className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
        <Card size="compact">
          <CardHeader className="pb-1">
            <CardDescription className="text-[11px]">{t('revenue.totalRevenue')}</CardDescription>
            <CardAction><DollarSign className="size-3.5 text-muted-foreground" /></CardAction>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold tabular-nums">
              {money(totalRev)}
            </div>
          </CardContent>
        </Card>
        <Card size="compact">
          <CardHeader className="pb-1">
            <CardDescription className="text-[11px]">{t('revenue.payingCustomers')}</CardDescription>
            <CardAction><Users className="size-3.5 text-muted-foreground" /></CardAction>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold tabular-nums">
              <NumberTicker value={payingUsers} />
            </div>
          </CardContent>
        </Card>
        <Card size="compact">
          <CardHeader className="pb-1">
            <CardDescription className="text-[11px]">{t('revenue.arpu')}</CardDescription>
            <CardAction><TrendingUp className="size-3.5 text-muted-foreground" /></CardAction>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold tabular-nums">
              {money(arpu)}
            </div>
          </CardContent>
        </Card>
        <Card size="compact">
          <CardHeader className="pb-1">
            <CardDescription className="text-[11px]">{t('revenue.aov', { count: txnCount })}</CardDescription>
            <CardAction><CreditCard className="size-3.5 text-muted-foreground" /></CardAction>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold tabular-nums">
              {money(aov)}
            </div>
          </CardContent>
        </Card>
      </section>

      {/* Revenue Velocity Line Chart */}
      <Card size="compact">
        <CardHeader>
          <CardTitle className="text-sm">{t('revenue.velocityTitle')}</CardTitle>
          <CardDescription>
            {t('revenue.velocityDesc')}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <LineChart
            series={[{ id: 'rev', name: t('common.revenue'), color: '#3b82f6', values: values.length ? values : [0] }]}
            categories={categories.length ? categories : ['—']}
            variant="area"
            curve="monotone"
            label={t('revenue.velocityTitle')}
            formatValue={money}
          />
        </CardContent>
      </Card>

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
                    <DonutChartCenter totalLabel={currency} />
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
