import { useCallback, useEffect, useMemo, useState } from 'react';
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
import { DownloadButton } from '@/components/motion/download-button';
import { Input } from '@/components/motion/input';
import { Table } from '@/components/motion/table';
import type { TableColumn } from '@/components/motion/table/types';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { Timeline } from '@/components/motion/timeline';
import {
  buildDateRange,
  getStoredAuthToken,
  trackdockApi,
  type EnrichedEventDto,
  type ProfileSummaryDto,
  type TimelinePageDto,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';

function formatAgo(ts: number): string {
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86_400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86_400)}d ago`;
}

// ---------------------------------------------------------------------------
// Events Explorer & Live SSE Inspector
// ---------------------------------------------------------------------------

export function EventsPage({
  clientId,
  refreshTick,
  onOpenProfile,
}: {
  clientId: string;
  refreshTick: number;
  onOpenProfile: (profileId: string) => void;
}) {
  const t = useT();
  const [filterTab, setFilterTab] = useState<'all' | 'ai_search' | 'revenue' | 'ai_llm'>('all');
  const [query, setQuery] = useState('');
  const [events, setEvents] = useState<EnrichedEventDto[]>([]);
  const [selectedEvent, setSelectedEvent] = useState<EnrichedEventDto | null>(null);
  const [ssePaused, setSsePaused] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);

  const loadEvents = useCallback(async () => {
    if (!clientId) return;
    try {
      const range = buildDateRange('7d');
      const filters =
        filterTab === 'ai_search'
          ? [{ field: { kind: 'column' as const, name: 'channel' }, op: 'eq', value: 'ai_search' }]
          : [];
      const eventName =
        filterTab === 'revenue'
          ? '$revenue'
          : filterTab === 'ai_llm'
            ? '$ai_generation'
            : null;
      const res = await trackdockApi.queryEvents(clientId, {
        range,
        event_name: eventName,
        filters,
        limit: 120,
      });
      setEvents(res.events);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to query events');
    }
  }, [clientId, filterTab]);

  useEffect(() => {
    void loadEvents();
  }, [loadEvents, refreshTick]);

  useEffect(() => {
    if (!clientId || ssePaused) {
      setSseConnected(false);
      return;
    }
    const token = getStoredAuthToken();
    const qs = new URLSearchParams({ cid: clientId });
    if (token) qs.set('token', token);
    const es = new EventSource(`/v1/live/stream?${qs.toString()}`);
    es.onopen = () => setSseConnected(true);
    es.onerror = () => setSseConnected(false);
    es.addEventListener('track', (ev) => {
      try {
        const dto = JSON.parse((ev as MessageEvent).data) as {
          event_id: string;
          project_id: string;
          name: string;
          profile_id: string;
          path: string;
          channel: string;
          ai_engine: string;
          country: string;
          created_at_ms: number;
        };
        const liveRow: EnrichedEventDto = {
          ...dto,
          source: 'web',
          device_id: dto.profile_id,
          session_id: '',
          origin: '',
          referrer: '',
          utm_source: '',
          utm_medium: '',
          utm_campaign: '',
          region: '',
          city: '',
          device: '',
          browser: '',
          os: '',
          revenue: null,
          currency: null,
          properties: {},
        };
        const matchesTab =
          filterTab === 'all'
            ? true
            : filterTab === 'ai_search'
              ? dto.channel === 'ai_search' || Boolean(dto.ai_engine)
              : filterTab === 'revenue'
                ? dto.name === '$revenue'
                : filterTab === 'ai_llm'
                  ? dto.name === '$ai_generation'
                  : true;
        if (!matchesTab) return;
        setEvents((prev) =>
          [liveRow, ...prev.filter((e) => e.event_id !== liveRow.event_id)].slice(0, 150),
        );
      } catch {
        // ignore malformed sse payload
      }
    });
    return () => {
      es.close();
      setSseConnected(false);
    };
  }, [clientId, ssePaused, filterTab]);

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

  const handleExport = async (format: 'ndjson' | 'csv') => {
    if (!clientId) return;
    try {
      const range = buildDateRange('7d');
      const url = `/v1/export/events?start_ms=${range.start_ms}&end_ms=${range.end_ms}&format=${format}&limit=2000`;
      const token = getStoredAuthToken();
      const headers: Record<string, string> = { 'trackdock-client-id': clientId };
      if (token) headers.Authorization = `Bearer ${token}`;
      const resp = await fetch(url, { headers });
      if (!resp.ok) throw new Error(`Export failed (${resp.status})`);
      const blob = await resp.blob();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `trackdock-events.${format}`;
      link.click();
      URL.revokeObjectURL(link.href);
      toast.success(`Exported events as ${format.toUpperCase()}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Export failed');
    }
  };

  const columns: TableColumn<EnrichedEventDto>[] = [
    {
      key: 'name',
      header: t('events.col.event'),
      sortable: true,
      cell: (r) => (
        <button
          type="button"
          onClick={() => setSelectedEvent(r)}
          className="cursor-pointer font-mono text-xs font-semibold text-foreground hover:text-blue-400"
        >
          {r.name}
        </button>
      ),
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
          <AnimatedBadge status="info" size="sm" showIcon={false}>
            {r.ai_engine}
          </AnimatedBadge>
        ) : (
          <span className="text-xs text-muted-foreground">{r.channel || 'direct'}</span>
        ),
    },
    {
      key: 'browser',
      header: t('events.col.tech'),
      width: '125px',
      cell: (r) => (
        <span className="text-xs text-muted-foreground">
          {[r.browser, r.os].filter(Boolean).join(' · ') || '—'}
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
          {r.revenue ? `$${r.revenue.toFixed(2)}` : '—'}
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
    <div className={`grid gap-5 ${selectedEvent ? 'lg:grid-cols-[1fr_360px]' : ''}`}>
      <Card size="compact">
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
          <CardAction>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button size="sm" variant="outline" onClick={() => setSsePaused((v) => !v)}>
                {ssePaused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
                {ssePaused ? t('common.resume') : t('common.pause')}
              </Button>
              <Button size="sm" variant="outline" disabled={sendingTest} onClick={handleSendTest}>
                <Send className="size-3.5" />
                {t('events.testEvent')}
              </Button>
              <DownloadButton
                labels={{ download: 'CSV', downloading: 'Exporting', downloaded: 'Saved' }}
                onDownload={async (report) => {
                  report(0.35);
                  await handleExport('csv');
                  report(1);
                }}
              />
              <DownloadButton
                labels={{ download: 'NDJSON', downloading: 'Exporting', downloaded: 'Saved' }}
                onDownload={async (report) => {
                  report(0.35);
                  await handleExport('ndjson');
                  report(1);
                }}
              />
            </div>
          </CardAction>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Tabs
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
            <div className="w-60">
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
              {new Date(selectedEvent.created_at_ms).toISOString()}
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
                <span className="text-muted-foreground">path</span>
                <span className="truncate">{selectedEvent.path || '/'}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">channel / geo</span>
                <span>{selectedEvent.ai_engine || selectedEvent.channel || 'direct'}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">location</span>
                <span>
                  {[selectedEvent.city, selectedEvent.region, selectedEvent.country]
                    .filter(Boolean)
                    .join(', ') || '—'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">tech</span>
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
  const [search, setSearch] = useState('');
  const [profiles, setProfiles] = useState<ProfileSummaryDto[]>([]);
  const [totalProfiles, setTotalProfiles] = useState(0);
  const [selectedProfile, setSelectedProfile] = useState<ProfileSummaryDto | null>(null);
  const [timeline, setTimeline] = useState<TimelinePageDto | null>(null);
  const [appliedInitialId, setAppliedInitialId] = useState<string | null>(null);

  const loadProfiles = useCallback(async () => {
    if (!clientId) return;
    try {
      const res = await trackdockApi.queryProfiles(clientId, search, 60, 0);
      let list = res.profiles;
      const shouldApplyInitial = Boolean(initialProfileId && initialProfileId !== appliedInitialId);
      if (shouldApplyInitial && initialProfileId && !list.some((p) => p.profile_id === initialProfileId)) {
        // Deep-linked profile may be anonymous or beyond page 1: fetch exact match or synthesize stub so timeline loads.
        const exact = await trackdockApi.queryProfiles(clientId, initialProfileId, 5, 0).catch(() => null);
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
      toast.error(err instanceof Error ? err.message : 'Failed to load profiles');
    }
  }, [clientId, search, initialProfileId, appliedInitialId]);

  useEffect(() => {
    void loadProfiles();
  }, [loadProfiles, refreshTick]);

  useEffect(() => {
    if (!clientId || !selectedProfile) {
      setTimeline(null);
      return;
    }
    void trackdockApi
      .profileTimeline(clientId, selectedProfile.profile_id, 80)
      .then(setTimeline)
      .catch(() => setTimeline(null));
  }, [clientId, selectedProfile]);

  // Build 8-week activity heatmap from the profile's real event timestamps
  const { heatValues, heatMax } = useMemo(() => {
    const weeks = 8;
    const grid = Array.from({ length: weeks }, () => Array(7).fill(0));
    const evs = timeline?.events ?? [];
    const now = Date.now();
    let max = 1;
    for (const e of evs) {
      const daysAgo = Math.floor((now - e.created_at_ms) / 86_400_000);
      if (daysAgo >= 0 && daysAgo < weeks * 7) {
        const idxFromStart = weeks * 7 - 1 - daysAgo;
        const w = Math.floor(idxFromStart / 7);
        const d = idxFromStart % 7;
        grid[w][d] += 1;
        if (grid[w][d] > max) max = grid[w][d];
      }
    }
    const normalized = grid.map((col) => col.map((v) => v / max));
    return { heatValues: normalized, heatMax: max };
  }, [timeline]);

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
                      {p.total_revenue > 0 && (
                        <div className="text-blue-400">${p.total_revenue.toFixed(0)}</div>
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
                id={selectedProfile.profile_id} · {selectedProfile.event_count ?? 0} stitched events · $
                {(selectedProfile.total_revenue ?? 0).toFixed(2)} LTV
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
              {/* Activity Heatmap */}
              <div className="rounded-lg border border-border bg-muted/15 p-3">
                <div className="mb-2 text-[11px] font-medium text-muted-foreground">
                  {t('profiles.heatmapTitle')}
                </div>
                <HeatCalendar
                  weeks={8}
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
                      title: `${e.name}${e.path ? ` · ${e.path}` : ''}${e.revenue ? ` ($${e.revenue})` : ''}`,
                      meta: [e.ai_engine || e.channel, e.browser, e.country]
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
