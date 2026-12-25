import { useProjectTimezone } from '@/lib/timezone';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import {
  GeoRowIcon,
  SourceRowIcon,
  countryCodeToFlag,
  formatReferrerGroup,
  isEmptyDimensionValue,
} from '@/components/analytics-icons';
import { toast } from '@/components/motion/animated-toast-stack';
import { Button } from '@/components/motion/button/base';
import { NumberTicker } from '@/components/motion/number-ticker';
import {
  OpWidget,
  OpWidgetBody,
  OpWidgetHead,
  PageStickyHeader,
  SidebarToggle,
} from '@/components/openpanel-layout';
import { RealtimeWorldMap, type LiveMapPulse } from '@/components/realtime-world-map';
import {
  formatNetwork,
  subscribeLive,
  trackdockApi,
  type BreakdownRowDto,
  type LiveStatsDto,
  type ProjectType,
} from '@/lib/api';
import { useAppI18n } from '@/lib/app-i18n';
import { formatCountryName } from '@/lib/country-codes';
import {
  getProjectProfile,
  normalizeProjectType,
  type RealtimeRightTabKey,
} from '@/lib/project-type-profile';
import { withBotFilterRules, type BotFilterMode } from '@/lib/toolbar-preferences';
import { cn } from '@/lib/utils';

interface LiveFeedItem {
  event_id: string;
  name: string;
  profile_id: string;
  path: string;
  referrer?: string;
  channel: string;
  ai_engine: string;
  country: string;
  city?: string;
  asn: string;
  network_provider: string;
  created_at_ms: number;
}

function formatCountryLabel(iso2: string, locale: string): string {
  const trimmed = iso2.trim();
  if (!trimmed) return 'Unknown';
  return formatCountryName(trimmed, locale);
}

function formatArrivalAge(createdAtMs: number, nowMs: number, justNowLabel: string): string {
  const diffSec = Math.max(0, Math.floor((nowMs - createdAtMs) / 1000));
  if (diffSec < 5) return justNowLabel;
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h`;
}

export function RealtimePage({
  clientId,
  projectType = 'web',
  botFilter = 'exclude',
  onOpenProfile,
}: {
  clientId: string;
  projectType?: ProjectType;
  botFilter?: BotFilterMode;
  onOpenProfile: (profileId: string) => void;
}) {
  const { t, locale } = useAppI18n();
  const timezone = useProjectTimezone();
  const normalizedType = normalizeProjectType(projectType);
  const profile = useMemo(() => getProjectProfile(normalizedType), [normalizedType]);
  const [live, setLive] = useState<LiveStatsDto>({
    online_visitors: 0,
    ai_online_visitors: 0,
    active_sessions: 0,
    per_minute: Array(30).fill(0),
  });
  const [rightTab, setRightTab] = useState<RealtimeRightTabKey>(profile.realtime.tabs[0]);
  const [activePages, setActivePages] = useState<BreakdownRowDto[]>([]);
  const [activeReferrers, setActiveReferrers] = useState<BreakdownRowDto[]>([]);
  const [activeEvents, setActiveEvents] = useState<BreakdownRowDto[]>([]);
  const [activeCountries, setActiveCountries] = useState<BreakdownRowDto[]>([]);
  const [feed, setFeed] = useState<LiveFeedItem[]>([]);
  const [pulses, setPulses] = useState<LiveMapPulse[]>([]);
  const [selectedCountry, setSelectedCountry] = useState<string | null>(null);
  const [hoveredMinuteIdx, setHoveredMinuteIdx] = useState<number | null>(null);
  const [connected, setConnected] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setRightTab(profile.realtime.tabs[0]);
  }, [clientId, profile]);

  const loadSnapshot = useCallback(async () => {
    if (!clientId) return;
    const now = Date.now();
    const range = { start_ms: now - 30 * 60_000, end_ms: now, timezone };
    const botFilters = withBotFilterRules(
      [],
      normalizedType === 'backend' ? 'include' : botFilter,
    );
    try {
      const [liveRes, pagesRes, secondRes, geoRes, recentRes] = await Promise.all([
        trackdockApi.liveStats(clientId),
        trackdockApi.queryBreakdown(clientId, {
          range,
          dimension: { kind: 'column', name: 'path' },
          agg: normalizedType === 'backend' ? 'count' : 'unique_users',
          filters: botFilters,
          limit: 8,
        }),
        normalizedType === 'web'
          ? trackdockApi.queryBreakdown(clientId, {
              range,
              dimension: { kind: 'column', name: 'referrer' },
              agg: 'unique_users',
              filters: botFilters,
              limit: 8,
            })
          : trackdockApi.queryBreakdown(clientId, {
              range,
              dimension: { kind: 'column', name: 'name' },
              agg: normalizedType === 'backend' ? 'count' : 'unique_users',
              filters: botFilters,
              limit: 8,
            }),
        trackdockApi.queryBreakdown(clientId, {
          range,
          dimension: { kind: 'column', name: 'country' },
          agg: 'unique_users',
          filters: botFilters,
          limit: 30,
        }),
        trackdockApi.queryEvents(clientId, { range, filters: botFilters, limit: 40 }),
      ]);
      setLive(liveRes);
      setActivePages(pagesRes.rows.filter((r) => r.value > 0));
      if (normalizedType === 'web') {
        setActiveReferrers(secondRes.rows.filter((r) => r.value > 0));
        setActiveEvents([]);
      } else {
        setActiveEvents(secondRes.rows.filter((r) => r.value > 0));
        setActiveReferrers([]);
      }
      setActiveCountries(geoRes.rows.filter((r) => r.value > 0));
      setFeed(recentRes.events);
      setNowMs(Date.now());
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load realtime snapshot');
    }
  }, [timezone, clientId, normalizedType, botFilter]);

  useEffect(() => {
    let lastLoadedAt = Date.now();
    const run = () => {
      lastLoadedAt = Date.now();
      void loadSnapshot();
    };
    run();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      run();
    }, 10_000);
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'hidden' && Date.now() - lastLoadedAt >= 10_000) {
        run();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [loadSnapshot]);

  // Keep relative arrival ages ("now", "8s", "2m") ticking smoothly while visible.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      setNowMs(Date.now());
    }, 5_000);
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'hidden') {
        setNowMs(Date.now());
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  // Expire live SSE radar ripples after 6 seconds so the map reflects current moment activity.
  useEffect(() => {
    if (pulses.length === 0) return;
    const timer = setInterval(() => {
      const cutoff = Date.now() - 6_000;
      setPulses((prev) => prev.filter((p) => p.createdAt >= cutoff));
    }, 1000);
    return () => clearInterval(timer);
  }, [pulses.length]);

  useEffect(() => {
    if (!clientId) return;
    return subscribeLive<LiveFeedItem>(clientId, setConnected, (dto) => {
      setFeed((prev) => [dto, ...prev.filter((i) => i.event_id !== dto.event_id)].slice(0, 50));
      setNowMs(Date.now());
      if (dto.country) {
        const code = dto.country.trim().toUpperCase();
        setPulses((prev) => [
          ...prev.slice(-15),
          {
            id: dto.event_id,
            country: code,
            label: dto.path || dto.name,
            isAi: Boolean(dto.ai_engine) || dto.channel === 'ai_search',
            createdAt: Date.now(),
          },
        ]);
      }
    });
  }, [clientId]);

  // Normalize per_minute into exactly 30 buckets and compute trend vs 30 min ago (last 5m vs first 5m).
  const minuteBuckets = useMemo(() => {
    const raw = live.per_minute ?? [];
    if (raw.length >= 30) return raw.slice(-30);
    return [...Array(30 - raw.length).fill(0), ...raw];
  }, [live.per_minute]);

  const maxMinuteVal = useMemo(() => Math.max(...minuteBuckets, 1), [minuteBuckets]);

  const thirtyMinDeltaPct = useMemo(() => {
    const early = minuteBuckets.slice(0, 5).reduce((a, b) => a + b, 0);
    const recent = minuteBuckets.slice(-5).reduce((a, b) => a + b, 0);
    if (early > 0) {
      return Math.round(((recent - early) / early) * 100);
    }
    if (recent > 0) return 100;
    return null;
  }, [minuteBuckets]);

  const visibleFeed = useMemo(() => {
    if (!selectedCountry) return feed;
    return feed.filter((ev) => ev.country.trim().toUpperCase() === selectedCountry);
  }, [feed, selectedCountry]);

  const activeRightRows = useMemo(() => {
    if (rightTab === 'pages' || rightTab === 'screens' || rightTab === 'endpoints') {
      return activePages.slice(0, 6);
    }
    if (rightTab === 'events') return activeEvents.slice(0, 6);
    if (rightTab === 'referrers') return activeReferrers.slice(0, 6);
    return activeCountries.slice(0, 6);
  }, [rightTab, activePages, activeEvents, activeReferrers, activeCountries]);

  const maxRightVal = useMemo(
    () => Math.max(...activeRightRows.map((r) => r.value), 1),
    [activeRightRows],
  );

  const rightTabLabel = (key: RealtimeRightTabKey): string => {
    switch (key) {
      case 'pages':
        return t('realtime.tab.pages');
      case 'screens':
        return t('realtime.tab.screens');
      case 'endpoints':
        return t('realtime.tab.endpoints');
      case 'events':
        return t('realtime.tab.events');
      case 'referrers':
        return t('realtime.tab.referrers');
      case 'countries':
        return t('realtime.tab.countries');
    }
  };
  const rightHeaderLabel = rightTabLabel(rightTab);
  const rightValueHeader =
    normalizedType === 'backend' && rightTab !== 'countries'
      ? t('realtime.col.events')
      : normalizedType === 'app'
        ? t('realtime.col.users')
        : t('realtime.col.visitors');
  const total30mEvents = minuteBuckets.reduce((a, b) => a + b, 0);

  return (
    <div className="min-h-full">
      <PageStickyHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <SidebarToggle />
            <h1 className="text-sm font-semibold tracking-tight">{t('nav.realtime')}</h1>
            <span className="hidden font-mono text-xs text-muted-foreground sm:inline">
              {normalizedType === 'web'
                ? t('realtime.fromAi', { ai: live.ai_online_visitors, sessions: live.active_sessions })
                : normalizedType === 'app'
                  ? `${live.active_sessions.toLocaleString()} ${t('common.sessions')} · ${t('realtime.totalEvents', { count: total30mEvents })}`
                  : `${t('realtime.totalEvents', { count: total30mEvents })} / 30m`}
            </span>
          </div>

          <div className="flex items-center gap-2">
            {selectedCountry && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setSelectedCountry(null)}
              >
                <span>{countryCodeToFlag(selectedCountry) ?? '🌐'}</span>
                <span className="font-mono">{selectedCountry}</span>
                <X className="size-3" />
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              onClick={async () => {
                try {
                  await trackdockApi.trackTestEvent(clientId, profile.realtime.defaultPingEvent, {
                    plan: 'pro',
                    source: 'realtime_ping',
                  });
                  toast.success('Live event ping sent');
                } catch (err) {
                  toast.error(err instanceof Error ? err.message : 'Failed to ping live event');
                }
              }}
            >
              <Send className="size-3.5" />
              {t('realtime.ping')}
            </Button>
          </div>
        </div>
      </PageStickyHeader>

      <div className="space-y-4 p-4">
        {/* Hero Split Live Telemetry Card */}
        <section className="overflow-hidden rounded-2xl border border-border/80 bg-card">
          <div className="grid grid-cols-1 divide-y divide-border/80 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] lg:divide-x lg:divide-y-0">
            {/* Left Pane: Online Counter + 30-Min Capsule Equalizer + Dot-Matrix World Map */}
            <div className="flex flex-col justify-between gap-5 p-5 sm:p-6">
              <div className="space-y-4">
                <div>
                  <div className="flex items-start justify-between gap-3">
                    <div className="text-sm font-medium text-foreground/90">
                      {t('realtime.rightNow')}
                    </div>
                    <div className="inline-flex items-center gap-2 pt-0.5 text-xs font-medium text-muted-foreground">
                      <span className="relative flex size-2">
                        {connected && (
                          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                        )}
                        <span
                          className={cn(
                            'relative inline-flex size-2 rounded-full',
                            connected ? 'bg-emerald-400' : 'bg-zinc-500',
                          )}
                        />
                      </span>
                      <span className={connected ? 'text-foreground/90' : 'text-muted-foreground'}>
                        {connected ? t('realtime.liveStatus') : t('realtime.reconnecting')}
                      </span>
                    </div>
                  </div>
                  <div className="mt-1.5 flex items-baseline gap-2.5">
                    <span className="font-mono text-4xl leading-none font-semibold tracking-tight text-foreground tabular-nums">
                      <NumberTicker value={live.online_visitors} />
                    </span>
                    <span className="text-sm text-muted-foreground">
                      {normalizedType === 'backend'
                        ? t('realtime.profilesActive')
                        : normalizedType === 'app'
                          ? t('realtime.usersOnline')
                          : t('realtime.visitorsOnline')}
                    </span>
                  </div>
                  {/* Keep the chart in place even when there is no comparison yet. */}
                  <div className="mt-2 flex min-h-6 items-center gap-2.5">
                    {thirtyMinDeltaPct !== null && (
                      <>
                        <span
                          className={cn(
                            'inline-flex items-center gap-0.5 rounded-full border px-2 py-0.5 font-mono text-xs font-medium tabular-nums',
                            thirtyMinDeltaPct >= 0
                              ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-400'
                              : 'border-rose-500/35 bg-rose-500/12 text-rose-400',
                          )}
                        >
                          {thirtyMinDeltaPct >= 0 ? (
                            <ArrowUpRight className="size-3" />
                          ) : (
                            <ArrowDownRight className="size-3" />
                          )}
                          {Math.abs(thirtyMinDeltaPct)}%
                        </span>
                        <span className="text-xs text-muted-foreground/80">
                          {t('realtime.vs30mAgo')}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                {/* 30-Minute Symmetrical Capsule Equalizer Strip */}
                <div>
                  <div
                    className="flex h-12 items-center gap-1 sm:gap-1.5"
                    onMouseLeave={() => setHoveredMinuteIdx(null)}
                  >
                    {minuteBuckets.map((val, idx) => {
                      const isNow = idx === minuteBuckets.length - 1;
                      const isHovered = hoveredMinuteIdx === idx;
                      const heightPct =
                        val > 0
                          ? Math.max(28, Math.round(Math.sqrt(val / maxMinuteVal) * 100))
                          : 18;

                      return (
                        <div
                          key={idx}
                          onMouseEnter={() => setHoveredMinuteIdx(idx)}
                          className="flex h-full min-w-0 flex-1 cursor-pointer items-center justify-center"
                        >
                          <span
                            className={cn(
                              'w-full max-w-[11px] rounded-full transition-all duration-300',
                              isNow
                                ? 'bg-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.45)]'
                                : isHovered
                                  ? 'bg-emerald-400/75'
                                  : val > 0
                                    ? 'bg-zinc-500/75 dark:bg-zinc-600/85'
                                    : 'bg-zinc-300/60 dark:bg-zinc-800/90',
                            )}
                            style={{ height: `${heightPct}%` }}
                          />
                        </div>
                      );
                    })}
                  </div>
                  <div className="mt-1.5 flex items-center justify-between font-mono text-[11px] text-muted-foreground/80">
                    <span>{t('realtime.thirtyMinAgo')}</span>
                    {hoveredMinuteIdx !== null && (
                      <span className="text-foreground/90 tabular-nums">
                        {hoveredMinuteIdx === 29
                          ? t('realtime.now')
                          : `-${29 - hoveredMinuteIdx}m`}{' '}
                        · {Math.round(minuteBuckets[hoveredMinuteIdx] ?? 0)}{' '}
                        {t('common.events')}
                      </span>
                    )}
                    <span>{t('realtime.now')}</span>
                  </div>
                </div>
              </div>

              {/* Minimalist Dot-Matrix World Map */}
              <div className="pt-1">
                <RealtimeWorldMap
                  countries={activeCountries}
                  pulses={pulses}
                  selectedCountry={selectedCountry}
                  onSelectCountry={setSelectedCountry}
                />
              </div>
            </div>

            {/* Right Pane: Pages/Referrers/Countries Pill Tabs + Emerald Bars + Latest Arrivals */}
            <div className="flex flex-col justify-between gap-5 p-5 sm:p-6">
              <div className="space-y-4">
                {/* Pill Tab Switcher */}
                <div className="grid grid-cols-3 rounded-full border border-border/80 bg-muted/35 p-1 text-xs">
                  {profile.realtime.tabs.map((tabKey) => {
                    const active = rightTab === tabKey;
                    return (
                      <button
                        key={tabKey}
                        type="button"
                        onClick={() => setRightTab(tabKey)}
                        className={cn(
                          'cursor-pointer rounded-full px-3 py-1.5 font-medium transition-colors',
                          active
                            ? 'bg-card text-foreground shadow-sm ring-1 ring-border/80'
                            : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {rightTabLabel(tabKey)}
                      </button>
                    );
                  })}
                </div>

                {/* Column Header */}
                <div className="flex items-center justify-between px-1 text-xs text-muted-foreground">
                  <span>{rightHeaderLabel}</span>
                  <span>{rightValueHeader}</span>
                </div>

                {/* Reserve all six rows so refreshes keep the arrivals section and map in place. */}
                <div className="grid grid-cols-1 grid-rows-[repeat(6,2.25rem)] gap-2">
                  {activeRightRows.length === 0 ? (
                    <div className="row-span-full self-center text-center text-xs text-muted-foreground">
                      {rightTab === 'pages'
                        ? t('realtime.noActivePages')
                        : rightTab === 'screens'
                          ? t('realtime.noActiveScreens')
                          : rightTab === 'endpoints'
                            ? t('realtime.noActiveEndpoints')
                            : rightTab === 'events'
                              ? t('realtime.noActiveEvents')
                              : rightTab === 'referrers'
                                ? t('realtime.noActiveReferrers')
                                : t('realtime.noActiveRegions')}
                    </div>
                  ) : (
                    activeRightRows.map((row) => {
                      const pct = Math.max(14, Math.round((row.value / maxRightVal) * 100));
                      const isCountry = rightTab === 'countries';
                      const code = row.key.trim().toUpperCase();
                      const isIso = isCountry && /^[A-Z]{2}$/.test(code);
                      const isSelected = isIso && selectedCountry === code;

                      const displayLabel =
                        rightTab === 'referrers'
                          ? isEmptyDimensionValue(row.key)
                            ? t('realtime.direct')
                            : formatReferrerGroup(row.key).label
                          : isCountry
                            ? formatCountryLabel(row.key, locale)
                            : row.key || '/';

                      return (
                        <button
                          key={row.key}
                          type="button"
                          onClick={() => {
                            if (!isIso) return;
                            setSelectedCountry((prev) => (prev === code ? null : code));
                          }}
                          className={cn(
                            'group relative flex w-full items-center justify-between overflow-hidden rounded-xl px-3.5 text-left text-xs transition-colors',
                            isIso ? 'cursor-pointer' : 'cursor-default',
                            isSelected
                              ? 'ring-1 ring-emerald-400/70'
                              : 'hover:bg-muted/20',
                          )}
                        >
                          <div
                            className="pointer-events-none absolute inset-y-0 left-0 rounded-xl bg-emerald-500/18 transition-all duration-300 dark:bg-emerald-500/20"
                            style={{ width: `${pct}%` }}
                          />
                          <span className="relative z-[1] flex min-w-0 items-center gap-2 pr-3">
                            {rightTab === 'referrers' && (
                              <SourceRowIcon
                                tab="refs"
                                value={row.key}
                                domainHint={formatReferrerGroup(row.key).domain}
                              />
                            )}
                            {isCountry && <GeoRowIcon kind="countries" value={row.key} />}
                            <span
                              className={cn(
                                'truncate',
                                rightTab === 'pages' ||
                                  rightTab === 'screens' ||
                                  rightTab === 'endpoints' ||
                                  rightTab === 'events'
                                  ? 'font-mono text-[13px] text-foreground'
                                  : 'text-[13px] text-foreground',
                              )}
                            >
                              {displayLabel}
                            </span>
                          </span>
                          <span className="relative z-[1] shrink-0 font-mono text-[13px] font-medium text-foreground tabular-nums">
                            {Math.round(row.value).toLocaleString()}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Latest Arrivals Feed */}
              <div className="border-t border-border/75 pt-4">
                <div className="mb-3 text-xs font-medium text-muted-foreground">
                  {t('realtime.latestArrivals')}
                </div>
                <div className="grid grid-cols-1 grid-rows-[repeat(4,2.25rem)] gap-2.5">
                  {visibleFeed.length === 0 ? (
                    <div className="row-span-full self-center text-center text-xs text-muted-foreground">
                      {t('realtime.waitingEvents')}
                    </div>
                  ) : (
                    visibleFeed.slice(0, 4).map((ev, idx) => {
                      const network = formatNetwork(ev);
                      const code = ev.country?.trim().toUpperCase();
                      const isIso = Boolean(code && /^[A-Z]{2}$/.test(code));
                      const locationName =
                        ev.city?.trim() || (isIso ? formatCountryLabel(code!, locale) : t('realtime.direct'));
                      const isAi = Boolean(ev.ai_engine) || ev.channel === 'ai_search';
                      const rawSource = ev.ai_engine
                        ? ev.ai_engine
                        : !isEmptyDimensionValue(ev.referrer ?? '')
                          ? formatReferrerGroup(ev.referrer ?? '').label
                          : t('realtime.direct');

                      return (
                        <button
                          key={ev.event_id}
                          type="button"
                          onClick={() => onOpenProfile(ev.profile_id)}
                          className="group flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-1 py-0.5 text-left text-xs transition-colors hover:bg-muted/25"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span
                              className={cn(
                                'size-1.5 shrink-0 rounded-full',
                                idx === 0
                                  ? isAi
                                    ? 'bg-blue-400 shadow-[0_0_8px_rgba(96,165,250,0.8)]'
                                    : 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]'
                                  : 'bg-zinc-600',
                              )}
                            />
                            <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-border/80 bg-muted/40 font-mono text-[10px] font-medium text-muted-foreground">
                              {isIso ? code : '··'}
                            </span>
                            <div className="min-h-8 min-w-0 truncate">
                              <span className="font-medium text-foreground group-hover:text-emerald-400">
                                {locationName}
                              </span>{' '}
                              <span className="font-mono text-muted-foreground">
                                {ev.path || '/'} {t('realtime.fromSource', { source: rawSource })}
                              </span>
                              {network && (
                                <span className="block truncate text-[11px] text-muted-foreground" title={network}>
                                  {network}
                                </span>
                              )}
                            </div>
                          </div>
                          <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                            {formatArrivalAge(ev.created_at_ms, nowMs, t('realtime.justNow'))}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Full Live SSE Event Stream beneath Hero for deep event-level inspection */}
        <OpWidget>
          <OpWidgetHead
            title={t('realtime.liveFeed')}
            icon={<Sparkles className="size-3.5" />}
            actions={
              <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
                <span>
                  {t('realtime.totalEvents', {
                    count: minuteBuckets.reduce((a, b) => a + b, 0),
                  })}
                </span>
                <span className="text-emerald-400">SSE</span>
              </div>
            }
          />
          <OpWidgetBody className="max-h-[300px] overflow-y-auto p-3">
            {visibleFeed.length === 0 ? (
              <div className="py-10 text-center text-xs text-muted-foreground">
                {t('realtime.waitingEvents')}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-1.5 md:grid-cols-2">
                {visibleFeed.slice(0, 20).map((ev) => {
                  const network = formatNetwork(ev);
                  const isAi = Boolean(ev.ai_engine) || ev.channel === 'ai_search';
                  return (
                    <div
                      key={ev.event_id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/15 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 truncate font-mono font-semibold text-foreground">
                          <span
                            className={cn(
                              'size-1.5 shrink-0 rounded-full',
                              isAi ? 'bg-blue-400' : 'bg-emerald-400',
                            )}
                          />
                          <span className="truncate">{ev.name}</span>
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                          <button
                            type="button"
                            onClick={() => onOpenProfile(ev.profile_id)}
                            className="cursor-pointer text-blue-400 hover:underline"
                          >
                            {ev.profile_id}
                          </button>
                          {' · '}
                          {ev.path || '/'}
                        </div>
                        {network && (
                          <div className="truncate text-[11px] text-muted-foreground" title={network}>
                            {network}
                          </div>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-2 font-mono text-[10px] text-muted-foreground">
                        {ev.country && <span>{countryCodeToFlag(ev.country)}</span>}
                        <span>{ev.ai_engine || ev.country || ev.channel}</span>
                        <span className="tabular-nums">
                          {formatArrivalAge(ev.created_at_ms, nowMs, t('realtime.justNow'))}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </OpWidgetBody>
        </OpWidget>
      </div>
    </div>
  );
}
