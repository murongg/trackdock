import { useProjectTimezone } from '@/lib/timezone';
import { useCallback, useEffect, useState } from 'react';
import { ArrowDown, ArrowDownRight, Filter, Plus, Save, Trash2, TrendingDown } from 'lucide-react';
import { FunnelChart } from '@/components/charts/funnel-chart';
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
import { Input } from '@/components/motion/input';
import { NumberTicker } from '@/components/motion/number-ticker';
import { Table } from '@/components/motion/table';
import type { TableColumn } from '@/components/motion/table/types';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { BeSelect } from '@/components/openpanel-layout';
import {
  MONO_STEEL_PALETTE,
  type CustomEventKey,
} from '@/data/studio-dimensions';
import {
  buildDateRange,
  toFieldRef,
  trackdockApi,
  type DashboardDto,
  type FilterRuleDto,
  type FunnelResultDto,
  type ProjectType,
  type TimeRangeKey,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';
import { getProjectProfile, normalizeProjectType } from '@/lib/project-type-profile';
import { useProjectEvents } from '@/lib/use-project-events';
import type { CustomChartSpec } from '@/pages/custom-analytics-pages';

interface FunnelStepDraft {
  id: string;
  label: string;
  event: Exclude<CustomEventKey, '$all'>;
  filterField: string;
  filterValue: string;
}

interface FunnelsPageProps {
  clientId: string;
  projectType?: ProjectType;
  range: TimeRangeKey;
  refreshTick: number;
  dashboards: DashboardDto[];
  canWrite?: boolean;
  onSaveToDashboard: (dashboardId: string, spec: CustomChartSpec) => Promise<void>;
}

const WINDOW_MAP: Record<'1h' | '24h' | '7d' | '30d', number> = {
  '1h': 3600,
  '24h': 86_400,
  '7d': 7 * 86_400,
  '30d': 30 * 86_400,
};

function buildDefaultFunnelSteps(projectType?: ProjectType): FunnelStepDraft[] {
  const profile = getProjectProfile(projectType);
  return profile.funnels.defaultSteps.map((s, idx) => ({
    id: `st_${idx + 1}`,
    label: s.label,
    event: s.event,
    filterField: '',
    filterValue: '',
  }));
}

export function FunnelsPage({
  clientId,
  projectType = 'web',
  range,
  refreshTick,
  dashboards,
  canWrite = true,
  onSaveToDashboard,
}: FunnelsPageProps) {
  const t = useT();
  const timezone = useProjectTimezone();
  const normalizedType = normalizeProjectType(projectType);
  const { options: eventOptions, observedNames } = useProjectEvents(clientId, false);
  const [title, setTitle] = useState('Activation to Paid Funnel');
  const [steps, setSteps] = useState<FunnelStepDraft[]>(() =>
    buildDefaultFunnelSteps(normalizedType),
  );
  const [userEditedSteps, setUserEditedSteps] = useState(false);

  useEffect(() => {
    setSteps(buildDefaultFunnelSteps(normalizedType));
    setUserEditedSteps(false);
  }, [clientId, normalizedType]);

  // For backend projects, auto-seed funnel steps from actual observed project events so users
  // see live conversion data instead of hardcoded web events.
  useEffect(() => {
    if (normalizedType !== 'backend' || userEditedSteps || observedNames.length < 2) return;
    const picked = observedNames.filter((n) => n !== 'screen_view').slice(0, 3);
    if (picked.length < 2) return;
    setSteps(
      picked.map((ev, idx) => ({
        id: `st_${idx + 1}`,
        label: ev,
        event: ev,
        filterField: '',
        filterValue: '',
      })),
    );
    setUserEditedSteps(true);
  }, [normalizedType, userEditedSteps, observedNames]);
  const [windowKey, setWindowKey] = useState<'1h' | '24h' | '7d' | '30d'>('7d');
  const [order, setOrder] = useState<'loose' | 'strict'>('loose');
  const [result, setResult] = useState<FunnelResultDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [vizMode, setVizMode] = useState<'flow' | 'chart'>('flow');
  const [targetDash, setTargetDash] = useState<string>(dashboards[0]?.id ?? '');

  useEffect(() => {
    if (!dashboards.some((d) => d.id === targetDash)) {
      setTargetDash(dashboards[0]?.id ?? '');
    }
  }, [dashboards, targetDash]);

  const runFunnel = useCallback(async (signal?: AbortSignal) => {
    if (!clientId || steps.length < 2) return;
    setLoading(true);
    try {
      const apiSteps = steps.map((s) => {
        const filters: FilterRuleDto[] =
          s.filterField && s.filterValue.trim()
            ? [{ field: toFieldRef(s.filterField), op: 'eq', value: s.filterValue.trim() }]
            : [];
        return {
          label: s.label.trim() || s.event,
          event_name: s.event,
          filters,
        };
      });
      const res = await trackdockApi.queryFunnel(
        clientId,
        {
          range: buildDateRange(range, Date.now(), timezone),
          steps: apiSteps,
          window_seconds: WINDOW_MAP[windowKey],
          order,
        },
        signal,
      );
      if (!signal?.aborted) setResult(res);
    } catch (err) {
      if (signal?.aborted) return;
      toast.error(err instanceof Error ? err.message : 'Funnel query failed');
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [timezone, clientId, steps, range, windowKey, order]);

  useEffect(() => {
    const controller = new AbortController();
    // Debounce step label/filter edits so typing does not fire a funnel query per keystroke.
    const timer = window.setTimeout(() => {
      void runFunnel(controller.signal);
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [runFunnel, refreshTick]);

  const addStep = () => {
    if (steps.length >= 8) return;
    setUserEditedSteps(true);
    setSteps((prev) => [
      ...prev,
      {
        id: `st_${Date.now()}`,
        label: `Step ${prev.length + 1}`,
        event: 'feature_used',
        filterField: '',
        filterValue: '',
      },
    ]);
  };

  const updateStep = (id: string, patch: Partial<FunnelStepDraft>) => {
    setUserEditedSteps(true);
    setSteps((prev) => prev.map((s) => (s.id === id ? { ...s, ...patch } : s)));
  };

  const removeStep = (id: string) => {
    if (steps.length <= 2) return;
    setUserEditedSteps(true);
    setSteps((prev) => prev.filter((s) => s.id !== id));
  };

  const handleSave = async () => {
    const dashId = targetDash || dashboards[0]?.id;
    if (!dashId) return;
    setSaving(true);
    try {
      const spec: CustomChartSpec = {
        id: 'new_funnel',
        title: title.trim() || 'Conversion Funnel',
        chartType: 'funnel',
        series: [{ id: 's1', event: steps[0].event, agg: 'unique_users' }],
        filters: [],
        breakdown: 'none',
        range,
        bucket: 'day',
        cumulative: false,
        comparePrevious: false,
        funnelSteps: steps.map((s) => s.event),
        funnelStepSpecs: steps.map((s) => ({
          label: s.label.trim() || s.event,
          event_name: s.event,
          filters:
            s.filterField && s.filterValue.trim()
              ? [{ field: toFieldRef(s.filterField), op: 'eq', value: s.filterValue.trim() }]
              : [],
        })),
        funnelWindow: windowKey,
        funnelOrder: order,
        retentionPeriod: 'day',
        span: 2,
      };
      await onSaveToDashboard(dashId, spec);
    } finally {
      setSaving(false);
    }
  };

  const resSteps = result?.steps ?? [];
  const enteredUsers = resSteps[0]?.users ?? 0;
  const completedUsers = resSteps.length > 0 ? resSteps[resSteps.length - 1].users : 0;
  const overallConversion =
    resSteps.length >= 2 && enteredUsers > 0
      ? ((completedUsers / enteredUsers) * 100).toFixed(1)
      : '0.0';

  const stepMetrics = resSteps.map((s, idx) => {
    const prevUsers = idx === 0 ? s.users : resSteps[idx - 1].users;
    const fromPrev = idx === 0 ? 100 : prevUsers > 0 ? (s.users / prevUsers) * 100 : 0;
    const dropped = idx === 0 ? 0 : Math.max(0, prevUsers - s.users);
    const dropPct = idx === 0 ? 0 : prevUsers > 0 ? (dropped / prevUsers) * 100 : 0;
    return {
      index: idx + 1,
      label: s.label,
      users: s.users,
      fromPrev,
      dropped,
      dropPct,
      overall: s.conversion_rate,
    };
  });

  const biggestDrop = stepMetrics
    .slice(1)
    .reduce<(typeof stepMetrics)[number] | null>(
      (worst, cur) => (!worst || cur.dropped > worst.dropped ? cur : worst),
      null,
    );

  return (
    <div className="grid min-w-0 grid-cols-1 gap-5 lg:grid-cols-[360px_minmax(0,1fr)]">
      {/* Left Funnel Step Builder */}
      <Card size="compact" className="h-fit min-w-0">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Filter className="size-4 text-muted-foreground" />
            {t('funnels.stepsTitle', { count: steps.length })}
          </CardTitle>
          <CardDescription>
            {t('funnels.stepsDesc')}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 text-xs">
          <div>
            <label className="mb-1 block font-medium text-muted-foreground">{t('funnels.nameLabel')}</label>
            <Input value={title} onChange={setTitle} placeholder={t('funnels.namePlaceholder')} />
          </div>

          <div className="space-y-2">
            {steps.map((step, idx) => (
              <div
                key={step.id}
                className="space-y-2 rounded-xl border border-border bg-muted/20 p-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] font-semibold text-blue-400">
                    STEP {idx + 1}
                  </span>
                  {steps.length > 2 && (
                    <button
                      type="button"
                      aria-label={t('common.delete') + ' ' + (idx + 1)}
                      onClick={() => removeStep(step.id)}
                      className="cursor-pointer text-muted-foreground hover:text-rose-500"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  )}
                </div>
                <Input
                  value={step.label}
                  onChange={(v) => updateStep(step.id, { label: v })}
                  placeholder={t('funnels.stepLabelPlaceholder')}
                />
                <BeSelect
                  value={step.event}
                  onValueChange={(v) =>
                    updateStep(step.id, {
                      event: v as Exclude<CustomEventKey, '$all'>,
                    })
                  }
                  options={eventOptions}
                />
                <div className="grid grid-cols-2 gap-1.5">
                  <BeSelect
                    value={step.filterField || '__none__'}
                    onValueChange={(v) =>
                      updateStep(step.id, { filterField: v === '__none__' ? '' : v })
                    }
                    triggerClassName="h-7 text-[11px]"
                    options={[
                      { value: '__none__', label: t('funnels.noStepFilter') },
                      { value: 'path', label: 'path =' },
                      { value: 'channel', label: 'channel =' },
                      { value: 'ai_engine', label: 'ai_engine =' },
                      { value: 'props.plan', label: 'props.plan =' },
                      { value: 'country', label: 'country =' },
                    ]}
                  />
                  {step.filterField ? (
                    <Input
                      size="xs"
                      value={step.filterValue}
                      onChange={(v) => updateStep(step.id, { filterValue: v })}
                      placeholder={t('funnels.filterValuePlaceholder')}
                    />
                  ) : (
                    <div className="flex items-center px-2 text-[10px] text-muted-foreground">
                      {t('common.optional')}
                    </div>
                  )}
                </div>
              </div>
            ))}
            {steps.length < 8 && (
              <Button size="sm" variant="outline" className="w-full" onClick={addStep}>
                <Plus className="size-3.5" />
                {t('funnels.addStep')}
              </Button>
            )}
          </div>

          <div className="space-y-3 border-t border-border pt-3">
            <div>
              <label className="mb-1 block font-medium text-muted-foreground">{t('funnels.window')}</label>
              <BeSelect
                value={windowKey}
                onValueChange={(v) => setWindowKey(v as typeof windowKey)}
                options={[
                  { value: '1h', label: '1h' },
                  { value: '24h', label: t('range.24h') },
                  { value: '7d', label: t('range.7d') },
                  { value: '30d', label: t('range.30d') },
                ]}
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-muted-foreground">{t('funnels.order')}</label>
              <Tabs
                value={order}
                onValueChange={(v) => setOrder(v as 'loose' | 'strict')}
                variant="segment"
              >
                <TabsList className="w-full">
                  <TabsTrigger value="loose" className="flex-1">{t('funnels.loose')}</TabsTrigger>
                  <TabsTrigger value="strict" className="flex-1">{t('funnels.strict')}</TabsTrigger>
                </TabsList>
              </Tabs>
            </div>
          </div>

          {canWrite && dashboards.length > 0 && (
            <div className="space-y-2 border-t border-border pt-3">
              <BeSelect
                value={targetDash}
                onValueChange={setTargetDash}
                options={dashboards.map((d) => ({
                  value: d.id,
                  label: d.name,
                }))}
              />
              <Button size="sm" variant="primary" className="w-full" disabled={saving} onClick={handleSave}>
                <Save className="size-3.5" />
                {saving ? t('common.saving') : t('funnels.saveToDashboard')}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Right Visualization & Step Drop-off Table */}
      <div className="space-y-4">
        {/* Top Conversion Funnel KPI Strip */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Card size="compact">
            <CardHeader className="pb-1">
              <CardDescription className="text-[11px]">{t('funnels.kpi.entered')}</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="font-mono text-2xl font-semibold tracking-tight tabular-nums">
                <NumberTicker value={enteredUsers} />
              </div>
              <div className="mt-1 font-mono text-[11px] text-muted-foreground tabular-nums">
                {resSteps[0]?.label ?? '—'}
              </div>
            </CardContent>
          </Card>

          <Card size="compact">
            <CardHeader className="pb-1">
              <CardDescription className="text-[11px]">{t('funnels.col.overall')}</CardDescription>
              <CardAction>
                <AnimatedBadge
                  status={Number(overallConversion) >= 20 ? 'success' : 'info'}
                  size="sm"
                  showIcon={false}
                >
                  {completedUsers.toLocaleString()} {t('common.users')}
                </AnimatedBadge>
              </CardAction>
            </CardHeader>
            <CardContent>
              <div className="font-mono text-2xl font-semibold tracking-tight text-blue-400 tabular-nums">
                {overallConversion}%
              </div>
              <div className="mt-1 font-mono text-[11px] text-muted-foreground tabular-nums">
                {resSteps.length >= 2
                  ? `${resSteps[0].label} → ${resSteps[resSteps.length - 1].label}`
                  : '—'}
              </div>
            </CardContent>
          </Card>

          <Card size="compact">
            <CardHeader className="pb-1">
              <CardDescription className="text-[11px]">{t('funnels.kpi.biggestDrop')}</CardDescription>
              <CardAction>
                <TrendingDown className="size-3.5 text-rose-400" />
              </CardAction>
            </CardHeader>
            <CardContent>
              {biggestDrop && biggestDrop.dropped > 0 ? (
                <>
                  <div className="font-mono text-2xl font-semibold tracking-tight text-rose-400 tabular-nums">
                    -{biggestDrop.dropPct.toFixed(1)}%
                  </div>
                  <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground tabular-nums">
                    #{biggestDrop.index - 1} → #{biggestDrop.index} ({biggestDrop.dropped.toLocaleString()})
                  </div>
                </>
              ) : (
                <>
                  <div className="font-mono text-2xl font-semibold tracking-tight text-muted-foreground tabular-nums">
                    —
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                    {t('funnels.kpi.noDrop')}
                  </div>
                </>
              )}
            </CardContent>
          </Card>
        </div>

        <Card size="compact">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle className="flex items-center gap-2 text-sm">
                  {title}
                  <AnimatedBadge status="info" size="sm" showIcon={false}>
                    {t('funnels.overall', { pct: overallConversion })}
                  </AnimatedBadge>
                </CardTitle>
                <CardDescription className="mt-0.5 font-mono text-[11px]">
                  range={range} · window={windowKey} · mode={order} {loading ? `· ${t('common.syncing')}` : ''}
                </CardDescription>
              </div>
              <Tabs
                value={vizMode}
                onValueChange={(v) => setVizMode(v as 'flow' | 'chart')}
                variant="segment"
              >
                <TabsList>
                  <TabsTrigger value="flow">{t('funnels.view.flow')}</TabsTrigger>
                  <TabsTrigger value="chart">{t('funnels.view.chart')}</TabsTrigger>
                </TabsList>
              </Tabs>
            </div>
          </CardHeader>
          <CardContent>
            {resSteps.length > 0 ? (
              vizMode === 'flow' ? (
                <div className="space-y-1.5">
                  {stepMetrics.map((s, idx) => {
                    const barWidth =
                      enteredUsers > 0 ? Math.max(4, Math.min(100, (s.users / enteredUsers) * 100)) : 4;
                    const isBottleneck = Boolean(biggestDrop && biggestDrop.index === s.index && s.dropped > 0);
                    return (
                      <div key={s.index}>
                        {idx > 0 && (
                          <div className="my-1.5 flex items-center gap-2 pl-3 font-mono text-[11px]">
                            <ArrowDown className="size-3 text-muted-foreground/70" />
                            <span className="rounded border border-blue-500/30 bg-blue-500/10 px-1.5 py-0.5 text-blue-400 tabular-nums">
                              {s.fromPrev.toFixed(1)}% {t('funnels.kpi.retained')}
                            </span>
                            {s.dropped > 0 && (
                              <span
                                className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 tabular-nums ${
                                  isBottleneck
                                    ? 'border-rose-500/50 bg-rose-500/15 text-rose-400'
                                    : 'border-border/70 bg-muted/30 text-muted-foreground'
                                }`}
                              >
                                <ArrowDownRight className="size-3" />
                                -{s.dropped.toLocaleString()} ({s.dropPct.toFixed(1)}%)
                              </span>
                            )}
                          </div>
                        )}
                        <div className="rounded-xl border border-border/70 bg-muted/15 p-3">
                          <div className="mb-2 flex items-center justify-between gap-2 text-xs">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="inline-flex size-5 shrink-0 items-center justify-center rounded bg-blue-500/15 font-mono text-[10px] font-semibold text-blue-400">
                                {s.index}
                              </span>
                              <span className="truncate font-medium text-foreground">{s.label}</span>
                            </div>
                            <div className="flex shrink-0 items-baseline gap-2.5 font-mono tabular-nums">
                              <span className="text-sm font-semibold text-foreground">
                                {s.users.toLocaleString()}
                              </span>
                              <span className="w-12 text-right text-[11px] text-muted-foreground">
                                {s.overall.toFixed(1)}%
                              </span>
                            </div>
                          </div>
                          <div className="h-2.5 w-full overflow-hidden rounded-full bg-muted/60">
                            <div
                              className="h-full rounded-full transition-all duration-500"
                              style={{
                                width: `${barWidth}%`,
                                backgroundColor:
                                  idx === 0
                                    ? '#3b82f6'
                                    : idx === stepMetrics.length - 1
                                      ? '#10b981'
                                      : '#60a5fa',
                              }}
                            />
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <FunnelChart
                  stages={resSteps.map((s, idx) => ({
                    id: `f_${idx}`,
                    label: s.label,
                    value: s.users,
                    color: MONO_STEEL_PALETTE[idx % MONO_STEEL_PALETTE.length],
                  }))}
                  label={title}
                  unit={t('common.users')}
                  formatValue={(v) => v.toLocaleString()}
                />
              )
            ) : (
              <div className="py-12 text-center text-xs text-muted-foreground">
                {t('funnels.noEvents')}
              </div>
            )}
          </CardContent>
        </Card>

        <Card size="compact">
          <CardHeader>
            <CardTitle className="text-sm">{t('funnels.dropoffTitle')}</CardTitle>
            <CardDescription>{t('funnels.dropoffDesc')}</CardDescription>
          </CardHeader>
          <CardContent>
            {(() => {
              interface StepRow {
                id: string;
                index: number;
                label: string;
                users: number;
                fromPrev: number;
                dropped: number;
                overall: number;
              }
              const stepRows: StepRow[] = resSteps.map((s, idx) => {
                const prevUsers = idx === 0 ? s.users : resSteps[idx - 1].users;
                return {
                  id: `step_${idx}`,
                  index: idx + 1,
                  label: s.label,
                  users: s.users,
                  fromPrev: idx === 0 ? 100 : prevUsers > 0 ? (s.users / prevUsers) * 100 : 0,
                  dropped: idx === 0 ? 0 : Math.max(0, prevUsers - s.users),
                  overall: s.conversion_rate,
                };
              });
              const cols: TableColumn<StepRow>[] = [
                {
                  key: 'label',
                  header: t('funnels.col.step'),
                  cell: (r) => (
                    <span className="font-medium">
                      <span className="mr-2 font-mono text-[10px] text-muted-foreground">
                        #{r.index}
                      </span>
                      {r.label}
                    </span>
                  ),
                },
                {
                  key: 'users',
                  header: t('funnels.col.users'),
                  align: 'right',
                  cell: (r) => <span className="font-mono text-xs tabular-nums">{r.users.toLocaleString()}</span>,
                },
                {
                  key: 'fromPrev',
                  header: t('funnels.col.fromPrev'),
                  align: 'right',
                  cell: (r) => (
                    <span className="font-mono text-xs text-blue-400 tabular-nums">
                      {r.fromPrev.toFixed(1)}%
                    </span>
                  ),
                },
                {
                  key: 'dropped',
                  header: t('funnels.col.dropoff'),
                  align: 'right',
                  cell: (r) =>
                    r.index === 1 ? (
                      <span className="font-mono text-xs text-muted-foreground">—</span>
                    ) : (
                      <span className="inline-flex items-center gap-0.5 font-mono text-xs text-rose-400 tabular-nums">
                        <ArrowDownRight className="size-3" />
                        {r.dropped.toLocaleString()}
                      </span>
                    ),
                },
                {
                  key: 'overall',
                  header: t('funnels.col.overall'),
                  align: 'right',
                  cell: (r) => (
                    <span className="font-mono text-xs tabular-nums">{r.overall.toFixed(1)}%</span>
                  ),
                },
              ];
              return (
                <Table
                  data={stepRows}
                  columns={cols}
                  getRowId={(r) => r.id}
                  height={Math.max(180, stepRows.length * 44 + 44)}
                  rowHeight={42}
                />
              );
            })()}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
