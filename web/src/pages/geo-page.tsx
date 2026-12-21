import { useProjectTimezone } from '@/lib/timezone';
import { useCallback, useEffect, useState } from 'react';
import { Bot, Cpu, Radar, Sparkles, Zap } from 'lucide-react';
import { BarChart } from '@/components/charts/bar-chart';
import { DonutChart, DonutChartCenter, DonutChartLegend, DonutChartPlot } from '@/components/charts/donut-chart';
import { AnimatedBadge } from '@/components/motion/animated-badge';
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
import { NumberTicker } from '@/components/motion/number-ticker';
import { Table } from '@/components/motion/table';
import type { TableColumn } from '@/components/motion/table/types';
import {
  buildDateRange,
  trackdockApi,
  type AiModelStatDto,
  type AiObservabilityDto,
  type BreakdownRowDto,
  type CrawlerSourceStatDto,
  type CrawlerSummaryDto,
  type TimeRangeKey,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';

export function GeoPage({
  clientId,
  range = '30d',
  refreshTick,
}: {
  clientId: string;
  range?: TimeRangeKey;
  refreshTick: number;
}) {
  const t = useT();
  const timezone = useProjectTimezone();
  const [crawlers, setCrawlers] = useState<CrawlerSummaryDto | null>(null);
  const [aiEngines, setAiEngines] = useState<BreakdownRowDto[]>([]);
  const [aiObs, setAiObs] = useState<AiObservabilityDto | null>(null);
  const [simulating, setSimulating] = useState(false);
  const [sendingLlm, setSendingLlm] = useState(false);

  const loadGeo = useCallback(async () => {
    if (!clientId) return;
    try {
      const dateRange = buildDateRange(range, Date.now(), timezone);
      const [crawlerRes, engineRes, llmRes] = await Promise.all([
        trackdockApi.crawlerSummary(clientId, dateRange),
        trackdockApi.queryBreakdown(clientId, {
          range: dateRange,
          dimension: { kind: 'column', name: 'ai_engine' },
          agg: 'unique_users',
          filters: [{ field: { kind: 'column', name: 'ai_engine' }, op: 'is_set' }],
          limit: 10,
        }),
        trackdockApi.aiObservability(clientId, dateRange),
      ]);
      setCrawlers(crawlerRes);
      setAiEngines(engineRes.rows);
      setAiObs(llmRes);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load AI & GEO telemetry');
    }
  }, [timezone, clientId, range]);

  useEffect(() => {
    void loadGeo();
  }, [loadGeo, refreshTick]);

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
      setTimeout(() => void loadGeo(), 1100);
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
      setTimeout(() => void loadGeo(), 1100);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to track test LLM call');
    } finally {
      setSendingLlm(false);
    }
  };

  const botCols: TableColumn<CrawlerSourceStatDto>[] = [
    {
      key: 'bot_name',
      header: t('geo.bot'),
      sortable: true,
      cell: (r) => <span className="font-mono text-xs font-semibold">{r.bot_name}</span>,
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
          status={r.verification === 'verified' ? 'success' : r.verification === 'suspected' ? 'warning' : 'neutral'}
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
      cell: (r) => <span className="block truncate" title={r.network}>{r.network || '—'}</span>,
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
        <span className={`font-mono text-xs tabular-nums ${r.error_hits > 0 ? 'text-rose-500' : 'text-muted-foreground'}`}>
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
    { key: 'provider', header: 'Provider', width: '100px' },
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
      cell: (r) => <span className="font-mono text-xs tabular-nums">${r.total_cost_usd.toFixed(4)}</span>,
    },
  ];

  const aiTotalVisitors = aiEngines.reduce((acc, r) => acc + r.value, 0);

  return (
    <div className="space-y-5">
      {/* KPI Header */}
      <section className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
        <Card size="compact">
          <CardHeader className="pb-1">
            <CardDescription className="text-[11px]">{t('geo.aiVisitors')}</CardDescription>
            <CardAction><Sparkles className="size-3.5 text-muted-foreground" /></CardAction>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold tabular-nums">
              <NumberTicker value={Math.round(aiTotalVisitors)} />
            </div>
          </CardContent>
        </Card>
        <Card size="compact">
          <CardHeader className="pb-1">
            <CardDescription className="text-[11px]">{t('geo.crawlerHits')}</CardDescription>
            <CardAction><Bot className="size-3.5 text-muted-foreground" /></CardAction>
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
            <CardAction><Cpu className="size-3.5 text-muted-foreground" /></CardAction>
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
            <CardAction><Zap className="size-3.5 text-muted-foreground" /></CardAction>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold tabular-nums">
              ${(aiObs?.total_cost_usd ?? 0).toFixed(4)}
            </div>
            <div className="mt-1 font-mono text-[11px] text-muted-foreground">
              {((aiObs?.total_input_tokens ?? 0) + (aiObs?.total_output_tokens ?? 0)).toLocaleString()} tokens
            </div>
          </CardContent>
        </Card>
      </section>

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
                  value: Math.max(1, Math.round(e.value)),
                  color: ['#3b82f6', '#475569', '#64748b', '#94a3b8', '#334155', '#cbd5e1'][i % 6],
                }))}
                label={t('geo.referralsTitle')}
                formatValue={(v) => v.toLocaleString()}
              >
                <div className="grid items-center gap-4 sm:grid-cols-[minmax(0,11.5rem)_1fr]">
                  <DonutChartPlot className="mx-auto w-full max-w-[11.5rem]">
                    <DonutChartCenter totalLabel={t('common.visitors')} />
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
          <CardDescription>
            {t('geo.llmTableDesc')}
          </CardDescription>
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
    </div>
  );
}
