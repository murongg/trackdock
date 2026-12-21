import { useCallback, useEffect, useState } from 'react';
import { Activity, DollarSign, Eye, Layers, Lock, Users, Zap } from 'lucide-react';
import { TrackdockLogo } from '@/components/trackdock-logo';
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
import { Input } from '@/components/motion/input';
import { NumberTicker } from '@/components/motion/number-ticker';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { LanguageSwitcher } from '@/components/language-switcher';
import { ThemeToggle } from '@/components/motion/theme-toggle';
import {
  trackdockApi,
  formatRevenue,
  type ChartReportDto,
  type DashboardDto,
  type MetricsResultDto,
  type ProjectType,
  type TrendResultDto,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';
import { getProjectProfile, normalizeProjectType } from '@/lib/project-type-profile';

interface ShareData {
  project_name: string;
  project_type?: ProjectType;
  dashboard_view: { dashboard: Pick<DashboardDto, 'name' | 'description'>; charts: Pick<ChartReportDto, 'id' | 'name' | 'chart_type'>[] } | null;
  metrics?: MetricsResultDto;
  trends?: TrendResultDto;
}

export function PublicSharePage({ token }: { token: string }) {
  const t = useT();
  const [hours, setHours] = useState<'24' | '168' | '720'>('168');
  const [password, setPassword] = useState('');
  const [submittedPassword, setSubmittedPassword] = useState<string | undefined>(undefined);
  const [submitNonce, setSubmitNonce] = useState(0);
  const [needsPassword, setNeedsPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<ShareData | null>(null);
  const [loading, setLoading] = useState(true);

  const loadShare = useCallback(async () => {
    setLoading(true);
    setError(null);
    setPasswordError(null);
    try {
      const res = await trackdockApi.viewPublicShare(token, Number(hours), submittedPassword);
      setData(res);
      setNeedsPassword(false);
    } catch (err) {
      if (err instanceof Error && err.message === 'PASSWORD_REQUIRED') {
        setNeedsPassword(true);
      } else if (err instanceof Error && err.message === 'INVALID_PASSWORD') {
        setNeedsPassword(true);
        setPasswordError(t('share.invalidPassword'));
      } else if (err instanceof Error && err.message === 'SHARE_EXPIRED') {
        setNeedsPassword(false);
        setError(t('share.expired'));
      } else {
        setNeedsPassword(false);
        setError(err instanceof Error ? err.message : 'Unable to load shared dashboard');
      }
    } finally {
      setLoading(false);
    }
  }, [token, hours, submittedPassword, submitNonce, t]);

  useEffect(() => {
    void loadShare();
  }, [loadShare]);

  if (needsPassword) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
        <Card className="w-full max-w-sm">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <Lock className="size-4 text-blue-500" />
              {t('share.protectedTitle')}
            </CardTitle>
            <CardDescription>{t('share.protectedDesc')}</CardDescription>
          </CardHeader>
          <CardContent>
            <form
              method="post"
              autoComplete="on"
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                const form = new FormData(e.currentTarget);
                const resolved = password || String(form.get('password') ?? '');
                if (!resolved.trim()) return;
                setSubmittedPassword(resolved);
                setSubmitNonce((n) => n + 1);
              }}
            >
              <Input
                name="password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(v) => {
                  setPassword(v);
                  if (passwordError) setPasswordError(null);
                }}
                placeholder={t('share.passwordPlaceholder')}
              />
              {passwordError && (
                <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-400">
                  {passwordError}
                </div>
              )}
              <Button
                type="submit"
                size="sm"
                variant="primary"
                className="w-full"
                disabled={loading}
              >
                {t('share.unlock')}
              </Button>
            </form>
          </CardContent>
        </Card>
      </div>
    );
  }

  const projectType = normalizeProjectType(data?.project_type);
  const profile = getProjectProfile(projectType);

  const pts = data?.trends?.series[0]?.points ?? [];
  const categories = pts.map((p) => {
    const d = new Date(p.bucket_ms);
    return hours === '24'
      ? `${String(d.getUTCHours()).padStart(2, '0')}:00`
      : `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
  });
  const orderedTrendSeries =
    projectType === 'backend'
      ? [...(data?.trends?.series ?? [])].sort((a, b) =>
          a.id === 'events' ? -1 : b.id === 'events' ? 1 : 0,
        )
      : (data?.trends?.series ?? []);
  const series = orderedTrendSeries.map((s, idx) => ({
    id: s.id,
    name:
      s.id === 'visitors'
        ? projectType === 'backend'
          ? t('common.activeProfiles')
          : projectType === 'app'
            ? t('common.activeUsers')
            : t('common.visitors')
        : projectType === 'backend'
          ? t('common.totalEvents')
          : t('common.events'),
    color: idx === 0 ? '#3b82f6' : '#64748b',
    values: s.points.map((p) => Math.round(p.value)),
  }));
  const chartTitle =
    projectType === 'backend'
      ? t('share.backendTrafficTitle')
      : projectType === 'app'
        ? t('share.appTrafficTitle')
        : t('share.trafficTitle');

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="sticky top-0 z-10 border-b border-border bg-background/80 px-6 py-3 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <TrackdockLogo className="size-7" />
            <div>
              <div className="text-sm font-semibold leading-none">
                {data?.dashboard_view?.dashboard.name ?? data?.project_name ?? 'Trackdock'}
              </div>
              <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                {data?.project_name ?? 'Trackdock'} · {t('share.readOnlyView')}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2.5">
            {!data?.dashboard_view && <Tabs value={hours} onValueChange={(v) => setHours(v as typeof hours)} variant="segment">
              <TabsList>
                <TabsTrigger value="24">{t('range.24h')}</TabsTrigger>
                <TabsTrigger value="168">{t('range.7d')}</TabsTrigger>
                <TabsTrigger value="720">{t('range.30d')}</TabsTrigger>
              </TabsList>
            </Tabs>}
            <LanguageSwitcher compact align="end" />
            <ThemeToggle
              variant="circle-blur"
              className="border-border/80 bg-card/80"
            />
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-5 px-6 py-6">
        {error ? (
          <Card size="compact">
            <CardContent className="py-12 text-center text-xs text-rose-400">
              {error}
            </CardContent>
          </Card>
        ) : loading && !data ? (
          <div className="py-16 text-center font-mono text-xs text-muted-foreground">
            {t('share.loading')}
          </div>
        ) : data ? (
          <>
            {data.metrics && <>
            <section className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
              {profile.share.kpis.map((kpiKey) => {
                const m = data.metrics!;
                if (kpiKey === 'visitors' || kpiKey === 'active_users' || kpiKey === 'active_profiles') {
                  const label =
                    kpiKey === 'active_profiles'
                      ? t('common.activeProfiles')
                      : kpiKey === 'active_users'
                        ? t('common.activeUsers')
                        : t('common.visitors');
                  return (
                    <Card key={kpiKey} size="compact">
                      <CardHeader className="pb-1">
                        <CardDescription className="text-[11px]">{label}</CardDescription>
                        <CardAction><Users className="size-3.5 text-muted-foreground" /></CardAction>
                      </CardHeader>
                      <CardContent>
                        <div className="font-mono text-2xl font-semibold tabular-nums">
                          <NumberTicker value={m.unique_visitors} />
                        </div>
                      </CardContent>
                    </Card>
                  );
                }
                if (kpiKey === 'sessions') {
                  return (
                    <Card key={kpiKey} size="compact">
                      <CardHeader className="pb-1">
                        <CardDescription className="text-[11px]">{t('common.sessions')}</CardDescription>
                        <CardAction><Activity className="size-3.5 text-muted-foreground" /></CardAction>
                      </CardHeader>
                      <CardContent>
                        <div className="font-mono text-2xl font-semibold tabular-nums">
                          <NumberTicker value={m.total_sessions} />
                        </div>
                      </CardContent>
                    </Card>
                  );
                }
                if (kpiKey === 'pageviews' || kpiKey === 'screen_views') {
                  return (
                    <Card key={kpiKey} size="compact">
                      <CardHeader className="pb-1">
                        <CardDescription className="text-[11px]">
                          {kpiKey === 'screen_views' ? t('common.screenViews') : t('common.pageviews')}
                        </CardDescription>
                        <CardAction><Eye className="size-3.5 text-muted-foreground" /></CardAction>
                      </CardHeader>
                      <CardContent>
                        <div className="font-mono text-2xl font-semibold tabular-nums">
                          <NumberTicker value={m.pageviews} />
                        </div>
                      </CardContent>
                    </Card>
                  );
                }
                if (kpiKey === 'total_events') {
                  return (
                    <Card key={kpiKey} size="compact">
                      <CardHeader className="pb-1">
                        <CardDescription className="text-[11px]">{t('common.totalEvents')}</CardDescription>
                        <CardAction><Zap className="size-3.5 text-muted-foreground" /></CardAction>
                      </CardHeader>
                      <CardContent>
                        <div className="font-mono text-2xl font-semibold tabular-nums">
                          <NumberTicker value={m.total_events} />
                        </div>
                      </CardContent>
                    </Card>
                  );
                }
                if (kpiKey === 'events_per_profile') {
                  const ratio =
                    m.unique_visitors > 0 ? Number((m.total_events / m.unique_visitors).toFixed(2)) : 0;
                  return (
                    <Card key={kpiKey} size="compact">
                      <CardHeader className="pb-1">
                        <CardDescription className="text-[11px]">{t('common.eventsPerProfile')}</CardDescription>
                        <CardAction><Layers className="size-3.5 text-muted-foreground" /></CardAction>
                      </CardHeader>
                      <CardContent>
                        <div className="font-mono text-2xl font-semibold tabular-nums">
                          <NumberTicker value={ratio} decimals={2} />
                        </div>
                      </CardContent>
                    </Card>
                  );
                }
                return (
                  <Card key={kpiKey} size="compact">
                    <CardHeader className="pb-1">
                      <CardDescription className="text-[11px]">{t('common.revenue')}</CardDescription>
                      <CardAction><DollarSign className="size-3.5 text-muted-foreground" /></CardAction>
                    </CardHeader>
                    <CardContent>
                      <div className="font-mono text-2xl font-semibold tabular-nums">
                        {formatRevenue(m.revenue_by_currency)}
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </section>

            <Card size="compact">
              <CardHeader>
                <CardTitle className="text-sm">{chartTitle}</CardTitle>
                <CardDescription>{t('share.trafficDesc')}</CardDescription>
                <CardAction>
                  <AnimatedBadge status="success" size="sm" showIcon={false}>
                    {t('common.live')}
                  </AnimatedBadge>
                </CardAction>
              </CardHeader>
              <CardContent>
                <LineChart
                  series={series.length ? series : [{ id: 'v', name: t('common.visitors'), color: '#3b82f6', values: [0] }]}
                  categories={categories.length ? categories : ['—']}
                  variant="area"
                  curve="monotone"
                  label={chartTitle}
                  formatValue={(v) => Math.round(v).toLocaleString()}
                />
              </CardContent>
            </Card>

            </>}
            {data.dashboard_view && (
              <Card size="compact">
                <CardHeader>
                  <CardTitle className="text-sm">
                    {t('share.pinnedReports', { count: data.dashboard_view.charts.length })}
                  </CardTitle>
                  <CardDescription>{data.dashboard_view.dashboard.description}</CardDescription>
                </CardHeader>
                <CardContent className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {data.dashboard_view.charts.map((c) => (
                    <div
                      key={c.id}
                      className="rounded-lg border border-border bg-muted/20 p-3 text-xs"
                    >
                      <div className="font-semibold">{c.name}</div>
                      <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                        type: {c.chart_type}
                      </div>
                    </div>
                  ))}
                </CardContent>
              </Card>
            )}
          </>
        ) : null}
      </main>
    </div>
  );
}
