import { projectDate, useProjectTimezone } from '@/lib/timezone';
import { buildHeatCalendarMatrix } from '@/lib/date-range';
import { withBotFilterRules, type BotFilterMode } from '@/lib/toolbar-preferences';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowUpRight,
  Pause,
  Play,
  Radio,
  Search,
  Send,
  Users,
  X,
} from 'lucide-react';
import { SourceRowIcon, TechRowIcon } from '@/components/analytics-icons';
import { CodeBlock } from '@/components/agents/code-block';
import { HeatCalendar } from '@/components/charts/heat-calendar';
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
import { DeleteButton } from '@/components/motion/delete-button';
import { Input } from '@/components/motion/input';
import { Table } from '@/components/motion/table';
import type { TableColumn } from '@/components/motion/table/types';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { Timeline } from '@/components/motion/timeline';
import {
  buildDateRange,
  subscribeLive,
  formatAmount,
  formatNetwork,
  formatRevenue,
  trackdockApi,
  type EnrichedEventDto,
  type ProfileSummaryDto,
  type TimeRangeKey,
  type TimelinePageDto,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';

const relativeTimeCache = new Map<string, Intl.RelativeTimeFormat>();

function getRelativeTimeFormat(locale: string): Intl.RelativeTimeFormat {
  let fmt = relativeTimeCache.get(locale);
  if (!fmt) {
    fmt = new Intl.RelativeTimeFormat(locale || undefined, { style: 'short' });
    relativeTimeCache.set(locale, fmt);
  }
  return fmt;
}

function formatAgo(ts: number): string {
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  const fmt = getRelativeTimeFormat(document.documentElement.lang || '');
  if (sec < 60) return fmt.format(-sec, 'second');
  if (sec < 3600) return fmt.format(-Math.floor(sec / 60), 'minute');
  if (sec < 86_400) return fmt.format(-Math.floor(sec / 3600), 'hour');
  return fmt.format(-Math.floor(sec / 86_400), 'day');
}

// ---------------------------------------------------------------------------
// Events Explorer & Live SSE Inspector
// ---------------------------------------------------------------------------

export function EventsPage({
  clientId,
  range = '7d',
  botFilter = 'exclude',
  refreshTick,
  onOpenProfile,
}: {
  clientId: string;
  range?: TimeRangeKey;
  botFilter?: BotFilterMode;
  refreshTick: number;
  onOpenProfile: (profileId: string) => void;
}) {
  const t = useT();
  const timezone = useProjectTimezone();
  const [filterTab, setFilterTab] = useState<'all' | 'ai_search' | 'revenue' | 'ai_llm'>('all');
  const [query, setQuery] = useState('');
  const [events, setEvents] = useState<EnrichedEventDto[]>([]);
  const [selectedEvent, setSelectedEvent] = useState<EnrichedEventDto | null>(null);
  const [ssePaused, setSsePaused] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);

  const request = useRef(0);
  const loadEvents = useCallback(async () => {
    const current = ++request.current;
    if (!clientId) return;
    try {
      const dateRange = buildDateRange(range, Date.now(), timezone);
      const baseFilters =
        filterTab === 'ai_search'
          ? [{ field: { kind: 'column' as const, name: 'channel' }, op: 'eq', value: 'ai_search' }]
          : [];
      const filters = withBotFilterRules(baseFilters, botFilter);
      const eventName =
        filterTab === 'revenue'
          ? '$revenue'
          : filterTab === 'ai_llm'
            ? '$ai_generation'
            : null;
      const res = await trackdockApi.queryEvents(clientId, {
        range: dateRange,
        event_name: eventName,
        filters,
        limit: 120,
      });
      if (current === request.current) setEvents(res.events);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to query events');
    }
  }, [timezone, clientId, range, filterTab, botFilter]);

  useEffect(() => {
    setEvents([]);
    setSelectedEvent(null);
  }, [clientId, filterTab]);

  useEffect(() => {
    void loadEvents();
    return () => { request.current++; };
  }, [loadEvents, refreshTick]);

  useEffect(() => {
    if (!clientId || ssePaused) {
      setSseConnected(false);
      return;
    }
    let refresh: number | undefined;
    const close = subscribeLive(clientId, setSseConnected, () => {
      // Fetch committed event details once per burst, including source, device and revenue.
      refresh ??= window.setTimeout(() => {
        refresh = undefined;
        void loadEvents();
      }, 1000);
    });
    return () => {
      close();
      window.clearTimeout(refresh);
    };
  }, [clientId, ssePaused, loadEvents]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return events;
    return events.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.profile_id.toLowerCase().includes(q) ||
        r.path.toLowerCase().includes(q) ||
        r.ai_engine.toLowerCase().includes(q) ||
        r.country.toLowerCase().includes(q),
    );
  }, [events, query]);

  const handleSendTest = async () => {
    if (!clientId) return;
    setSendingTest(true);
    try {
      await trackdockApi.trackTestEvent(clientId, 'button_click', {
        plan: 'pro',
        source: 'live_inspector',
      });
      toast.success('Test event sent');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to send test event');
    } finally {
      setSendingTest(false);
    }
  };

  const handleExport = (format: 'ndjson' | 'csv') => {
    if (!filtered.length) return;
    try {
      const keys = Object.keys(filtered[0]) as (keyof EnrichedEventDto)[];
      const cell = (value: unknown) => {
        const raw = typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value ?? '');
        const safe = typeof value === 'string' && /^[=+\-@\t\r\n]/.test(raw) ? "'" + raw : raw;
        return '"' + safe.replace(/"/g, '""').replace(/[\r\n]+/g, ' ') + '"';
      };
      const rows = format === 'csv'
        ? [keys.join(','), ...filtered.map(row => keys.map(key => cell(row[key])).join(','))]
        : filtered.map(row => JSON.stringify(row));
      const blob = new Blob([rows.join('\n') + '\n'], {
        type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/x-ndjson',
      });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `trackdock-events.${format}`;
      link.click();
      URL.revokeObjectURL(link.href);
      toast.success(t('common.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Export failed');
    }
  };

  const columns: TableColumn<EnrichedEventDto>[] = [
    {
      key: 'name',
      header: t('events.col.event'),
      sortable: true,
      cell: (r) => {
        const isBotSuspect = r.properties?.__bot === '1';
        const botReasons =
          typeof r.properties?.__bot_reasons === 'string' ? r.properties.__bot_reasons : '';
        return (
          <span className="inline-flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSelectedEvent(r)}
              className="cursor-pointer font-mono text-xs font-semibold text-foreground hover:text-blue-400"
            >
              {r.name}
            </button>
            {isBotSuspect && (
              <span
                title={botReasons || t('events.suspectedBot')}
                className="inline-flex items-center rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-500"
              >
                {t('events.suspectedBot')}
              </span>
            )}
          </span>
        );
      },
    },
    {
      key: 'profile_id',
      header: t('events.col.profile'),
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
      key: 'path',
      header: t('events.col.path'),
      cell: (r) => <span className="font-mono text-xs">{r.path || '/'}</span>,
    },
    {
      key: 'ai_engine',
      header: t('events.col.source'),
      cell: (r) =>
        r.ai_engine ? (
          <span className="inline-flex items-center gap-1.5">
            <SourceRowIcon tab="ai_engines" value={r.ai_engine} />
            <AnimatedBadge status="info" size="sm" showIcon={false}>
              {r.ai_engine}
            </AnimatedBadge>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <SourceRowIcon tab="types" value={r.channel || 'direct'} />
            <span>{r.channel || 'direct'}</span>
          </span>
        ),
    },
    {
      key: 'browser',
      header: t('events.col.tech'),
      width: '155px',
      cell: (r) => (
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          {r.browser ? <TechRowIcon kind="browsers" value={r.browser} /> : null}
          {r.os ? <TechRowIcon kind="os" value={r.os} /> : null}
          <span className="truncate">{[r.browser, r.os].filter(Boolean).join(' · ') || '—'}</span>
        </span>
      ),
    },
    {
      key: 'revenue',
      header: t('events.col.revenue'),
      align: 'right',
      width: '85px',
      cell: (r) => (
        <span className="font-mono text-xs tabular-nums">
          {r.revenue != null ? formatAmount(r.revenue, r.currency) : '—'}
        </span>
      ),
    },
    {
      key: 'created_at_ms',
      header: t('events.col.time'),
      align: 'right',
      width: '80px',
      cell: (r) => (
        <span className="font-mono text-xs text-muted-foreground">{formatAgo(r.created_at_ms)}</span>
      ),
    },
  ];

  return (
    <div className={`grid min-w-0 grid-cols-1 gap-5 ${selectedEvent ? 'lg:grid-cols-[minmax(0,1fr)_360px]' : ''}`}>
      <Card size="compact" className="min-w-0">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Activity className="size-4 text-muted-foreground" />
            {t('events.title')}
            <AnimatedBadge
              status={ssePaused ? 'neutral' : sseConnected ? 'success' : 'neutral'}
              size="sm"
              pulse={!ssePaused && sseConnected}
              icon={<Radio className="size-3" />}
            >
              {ssePaused ? t('common.paused') : sseConnected ? t('events.liveSse') : t('common.connecting')}
            </AnimatedBadge>
          </CardTitle>
          <CardDescription>
            {t('events.desc')}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="outline" onClick={() => setSsePaused((v) => !v)}>
              {ssePaused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
              {ssePaused ? t('common.resume') : t('common.pause')}
            </Button>
            <Button size="sm" variant="outline" disabled={sendingTest} onClick={handleSendTest}>
              <Send className="size-3.5" />
              {t('events.testEvent')}
            </Button>
            {(['csv', 'ndjson'] as const).map(format => (
              <Button key={format} size="sm" variant="outline" disabled={!filtered.length} onClick={() => handleExport(format)}>
                {format.toUpperCase()} ({filtered.length})
              </Button>
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Tabs
              className="min-w-0 max-w-full"
              value={filterTab}
              onValueChange={(v) => setFilterTab(v as typeof filterTab)}
              variant="segment"
            >
              <TabsList>
                <TabsTrigger value="all">{t('events.tab.all')}</TabsTrigger>
                <TabsTrigger value="ai_search">{t('events.tab.aiSearch')}</TabsTrigger>
                <TabsTrigger value="revenue">{t('events.tab.revenue')}</TabsTrigger>
                <TabsTrigger value="ai_llm">{t('events.tab.llm')}</TabsTrigger>
              </TabsList>
            </Tabs>
            <div className="w-60 max-w-full">
              <Input
                value={query}
                onChange={setQuery}
                placeholder={t('events.searchPlaceholder')}
                leftIcon={<Search className="size-3.5 text-muted-foreground" />}
              />
            </div>
          </div>

          <Table
            data={filtered}
            columns={columns}
            getRowId={(r) => r.event_id}
            height={480}
            rowHeight={42}
          />
        </CardContent>
      </Card>

      {selectedEvent && (
        <Card size="compact" className="h-fit">
          <CardHeader>
            <CardTitle className="font-mono text-sm">{selectedEvent.name}</CardTitle>
            <CardDescription className="font-mono text-[11px]">
              {new Date(selectedEvent.created_at_ms).toLocaleString(undefined, {
                timeZone: timezone, timeZoneName: 'short',
                year: 'numeric', month: '2-digit', day: '2-digit',
                hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
              })}
            </CardDescription>
            <CardAction>
              <Button size="sm" variant="ghost" onClick={() => setSelectedEvent(null)}>
                <X className="size-3.5" />
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent className="space-y-4 text-xs">
            <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3 font-mono text-[11px]">
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">profile_id</span>
                <button
                  type="button"
                  onClick={() => onOpenProfile(selectedEvent.profile_id)}
                  className="inline-flex cursor-pointer items-center gap-1 text-blue-400 hover:underline"
                >
                  {selectedEvent.profile_id}
                  <ArrowUpRight className="size-3" />
                </button>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">session_id</span>
                <span className="truncate">{selectedEvent.session_id || '—'}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">{t('events.detail.path')}</span>
                <span className="truncate">{selectedEvent.path || '/'}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">{t('events.detail.channelGeo')}</span>
                <span>{selectedEvent.ai_engine || selectedEvent.channel || 'direct'}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">{t('events.detail.location')}</span>
                <span>
                  {[selectedEvent.city, selectedEvent.region, selectedEvent.country]
                    .filter(Boolean)
                    .join(', ') || '—'}
                </span>
              </div>
              {(selectedEvent.network_provider || selectedEvent.asn) && (
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">{t('geo.network')}</span>
                  <span className="text-right">{formatNetwork(selectedEvent)}</span>
                </div>
              )}
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">{t('events.detail.tech')}</span>
                <span>
                  {[selectedEvent.device, selectedEvent.os, selectedEvent.browser]
                    .filter(Boolean)
                    .join(' · ') || '—'}
                </span>
              </div>
            </div>

            <div>
              <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                {t('events.customProps')}
              </div>
              <CodeBlock
                code={JSON.stringify(selectedEvent.properties ?? {}, null, 2)}
                language="json"
                filename="properties.json"
              />
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Profiles Directory, Activity Heatmap, Stitched Timeline & GDPR Delete
// ---------------------------------------------------------------------------

export function ProfilesPage({
  clientId,
  refreshTick,
  initialProfileId,
  canManageOrg = true,
}: {
  clientId: string;
  refreshTick: number;
  initialProfileId?: string | null;
  canManageOrg?: boolean;
}) {
  const t = useT();
  const timezone = useProjectTimezone();
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [profiles, setProfiles] = useState<ProfileSummaryDto[]>([]);
  const [totalProfiles, setTotalProfiles] = useState(0);
  const [selectedProfile, setSelectedProfile] = useState<ProfileSummaryDto | null>(null);
  const [timeline, setTimeline] = useState<TimelinePageDto | null>(null);
  const [appliedInitialId, setAppliedInitialId] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 220);
    return () => window.clearTimeout(timer);
  }, [search]);

  const loadProfiles = useCallback(async (signal?: AbortSignal) => {
    if (!clientId) return;
    try {
      const res = await trackdockApi.queryProfiles(clientId, debouncedSearch, 60, 0, signal);
      if (signal?.aborted) return;
      let list = res.profiles;
      const shouldApplyInitial = Boolean(initialProfileId && initialProfileId !== appliedInitialId);
      if (shouldApplyInitial && initialProfileId && !list.some((p) => p.profile_id === initialProfileId)) {
        // Deep-linked profile may be anonymous or beyond page 1: fetch exact match or synthesize stub so timeline loads.
        const exact = await trackdockApi
          .queryProfiles(clientId, initialProfileId, 5, 0, signal)
          .catch(() => null);
        if (signal?.aborted) return;
        const found = exact?.profiles.find((p) => p.profile_id === initialProfileId);
        const stub: ProfileSummaryDto = found ?? {
          profile_id: initialProfileId,
          email: null,
          first_name: null,
          last_name: null,
          avatar: null,
          properties: {},
          first_seen_ms: Date.now(),
          last_seen_ms: Date.now(),
          event_count: 0,
          total_revenue: 0,
          revenue_by_currency: {},
          counters: [],
        };
        list = [stub, ...list];
      }
      setProfiles(list);
      setTotalProfiles(res.total);
      setSelectedProfile((prev) => {
        if (shouldApplyInitial && initialProfileId) {
          setAppliedInitialId(initialProfileId);
          const hit = list.find((p) => p.profile_id === initialProfileId);
          if (hit) return hit;
        }
        if (prev) {
          const refreshed = list.find((p) => p.profile_id === prev.profile_id);
          if (refreshed) return refreshed;
          if (initialProfileId && prev.profile_id === initialProfileId) return prev;
        }
        return list[0] ?? null;
      });
    } catch (err) {
      if (signal?.aborted) return;
      toast.error(err instanceof Error ? err.message : 'Failed to load profiles');
    }
  }, [clientId, debouncedSearch, initialProfileId, appliedInitialId]);

  useEffect(() => {
    const controller = new AbortController();
    void loadProfiles(controller.signal);
    return () => controller.abort();
  }, [loadProfiles, refreshTick]);

  useEffect(() => {
    setTimeline(null);
    if (!clientId || !selectedProfile) return;
    const controller = new AbortController();
    void trackdockApi
      .profileTimeline(clientId, selectedProfile.profile_id, 80, controller.signal)
      .then((page) => {
        if (!controller.signal.aborted) setTimeline(page);
      })
      .catch(() => {
        if (!controller.signal.aborted) setTimeline(null);
      });
    return () => controller.abort();
  }, [clientId, selectedProfile]);

  const latestNetwork = timeline?.events.find((event) => event.network_provider || event.asn);

  // Build 8-week activity heatmap aligned by civil date in the project timezone.
  const heatEndIso = projectDate(Date.now(), timezone);
  const { values: heatValues, maxCount: heatMax } = useMemo(() => {
    const totals = new Map<string, number>();
    for (const e of timeline?.events ?? []) {
      const iso = projectDate(e.created_at_ms, timezone);
      totals.set(iso, (totals.get(iso) ?? 0) + 1);
    }
    return buildHeatCalendarMatrix(totals, heatEndIso, 8);
  }, [timeline, heatEndIso, timezone]);

  const handleGdprDelete = async () => {
    if (!clientId || !selectedProfile) return;
    try {
      const targetId = selectedProfile.profile_id;
      await trackdockApi.deleteProfile(clientId, targetId);
      setSelectedProfile(null);
      setTimeline(null);
      await loadProfiles();
      toast.success(`Profile "${targetId}" permanently wiped`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete profile');
    }
  };

  return (
    <div className="grid gap-5 lg:grid-cols-[360px_1fr]">
      <Card size="compact">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Users className="size-4 text-muted-foreground" />
            {t('profiles.title', { count: totalProfiles })}
          </CardTitle>
          <CardDescription>{t('profiles.desc')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Input
            value={search}
            onChange={setSearch}
            placeholder={t('profiles.searchPlaceholder')}
            leftIcon={<Search className="size-3.5 text-muted-foreground" />}
          />
          <div className="max-h-[540px] space-y-1.5 overflow-y-auto pr-1">
            {profiles.length === 0 ? (
              <div className="py-10 text-center text-xs text-muted-foreground">
                {t('profiles.noneMatched')}
              </div>
            ) : (
              profiles.map((p) => {
                const active = selectedProfile?.profile_id === p.profile_id;
                return (
                  <button
                    key={p.profile_id}
                    type="button"
                    onClick={() => setSelectedProfile(p)}
                    className={`flex w-full cursor-pointer items-center justify-between rounded-lg border px-3 py-2.5 text-left transition-colors ${
                      active
                        ? 'border-blue-500/60 bg-blue-500/10'
                        : 'border-border/70 hover:bg-muted/40'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate font-mono text-xs font-semibold">
                        {p.email || p.profile_id}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
                        {p.profile_id} · {formatAgo(p.last_seen_ms)}
                      </div>
                    </div>
                    <div className="shrink-0 text-right font-mono text-[11px] tabular-nums">
                      <div>{p.event_count} ev</div>
                      {Object.keys(p.revenue_by_currency).length > 0 && (
                        <div className="text-blue-400">{formatRevenue(p.revenue_by_currency)}</div>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </CardContent>
      </Card>

      <Card size="compact">
        {selectedProfile ? (
          <>
            <CardHeader>
              <CardTitle className="font-mono text-sm">
                {selectedProfile.email || selectedProfile.profile_id}
              </CardTitle>
              <CardDescription className="font-mono text-[11px]">
                id={selectedProfile.profile_id} · {selectedProfile.event_count ?? 0} stitched events · {formatRevenue(selectedProfile.revenue_by_currency)} LTV
              </CardDescription>
              {canManageOrg && (
                <CardAction>
                  <DeleteButton
                    labels={{
                      delete: t('profiles.gdprDelete'),
                      confirm: t('profiles.wipeProfile'),
                      deleted: t('profiles.wiped'),
                    }}
                    onDelete={handleGdprDelete}
                  />
                </CardAction>
              )}
            </CardHeader>
            <CardContent className="space-y-5">
              {latestNetwork && (
                <div className="flex flex-wrap justify-between gap-2 text-xs">
                  <span className="text-muted-foreground">{t('network.latest')}</span>
                  <span>{formatNetwork(latestNetwork)}</span>
                </div>
              )}
              {/* Activity Heatmap */}
              <div className="rounded-lg border border-border bg-muted/15 p-3">
                <div className="mb-2 text-[11px] font-medium text-muted-foreground">
                  {t('profiles.heatmapTitle')}
                </div>
                <HeatCalendar
                  weeks={8}
                  endDate={new Date(heatEndIso)}
                  values={heatValues}
                  maxCount={heatMax}
                  unit={t('common.events')}
                  color="#3b82f6"
                />
              </div>

              {/* Properties & Counters */}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-lg border border-border bg-muted/20 p-3">
                  <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                    {t('profiles.traitsTitle')}
                  </div>
                  <pre className="overflow-x-auto font-mono text-[11px]">
                    {JSON.stringify(selectedProfile.properties ?? {}, null, 2)}
                  </pre>
                </div>
                <div className="rounded-lg border border-border bg-muted/20 p-3">
                  <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">
                    {t('profiles.countersTitle')}
                  </div>
                  {(timeline?.counters ?? selectedProfile.counters ?? []).length === 0 ? (
                    <div className="text-xs text-muted-foreground">{t('profiles.noCounters')}</div>
                  ) : (
                    <div className="space-y-1">
                      {(timeline?.counters ?? selectedProfile.counters ?? []).map(([k, v]) => (
                        <div key={k} className="flex justify-between font-mono text-xs">
                          <span className="text-muted-foreground">{k}</span>
                          <span className="font-semibold tabular-nums">{v}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Stitched Chronological Timeline */}
              <div>
                <div className="mb-2 text-xs font-semibold">
                  {t('profiles.timelineTitle')}
                </div>
                {timeline && timeline.events.length > 0 ? (
                  <Timeline
                    key={selectedProfile.profile_id}
                    aria-label={t('profiles.timelineTitle')}
                    formatDate={(d) => formatAgo(d.getTime())}
                    events={timeline.events.slice(0, 25).map((e) => ({
                      id: e.event_id,
                      // beUI Timeline parses `date` with `new Date()` + Intl.DateTimeFormat; pass a real Date.
                      date: new Date(e.created_at_ms),
                      title: `${e.name}${e.path ? ` · ${e.path}` : ''}${e.revenue ? ` (${formatAmount(e.revenue, e.currency)})` : ''}`,
                      meta: [e.ai_engine || e.channel, e.browser, e.country, formatNetwork(e)]
                        .filter(Boolean)
                        .join(' · '),
                    }))}
                  />
                ) : (
                  <div className="py-6 text-xs text-muted-foreground">
                    {t('profiles.noTimeline')}
                  </div>
                )}
              </div>
            </CardContent>
          </>
        ) : (
          <CardContent className="py-16 text-center text-xs text-muted-foreground">
            {t('profiles.selectPrompt')}
          </CardContent>
        )}
      </Card>
    </div>
  );
}
