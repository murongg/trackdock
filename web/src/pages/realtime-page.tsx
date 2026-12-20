import { useCallback, useEffect, useMemo, useState } from 'react';
import { Activity, Eye, Globe, Radio, Send, Sparkles, X } from 'lucide-react';
import { GeoRowIcon, countryCodeToFlag } from '@/components/analytics-icons';
import { BarChart } from '@/components/charts/bar-chart';
import { AnimatedBadge } from '@/components/motion/animated-badge';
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
  getStoredAuthToken,
  trackdockApi,
  type BreakdownRowDto,
  type LiveStatsDto,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';

interface LiveFeedItem {
  event_id: string;
  name: string;
  profile_id: string;
  path: string;
  channel: string;
  ai_engine: string;
  country: string;
  created_at_ms: number;
}

export function RealtimePage({
  clientId,
  onOpenProfile,
}: {
  clientId: string;
  onOpenProfile: (profileId: string) => void;
}) {
  const t = useT();
  const [live, setLive] = useState<LiveStatsDto>({
    online_visitors: 0,
    ai_online_visitors: 0,
    active_sessions: 0,
    per_minute: Array(30).fill(0),
  });
  const [activePages, setActivePages] = useState<BreakdownRowDto[]>([]);
  const [activeCountries, setActiveCountries] = useState<BreakdownRowDto[]>([]);
  const [feed, setFeed] = useState<LiveFeedItem[]>([]);
  const [pulses, setPulses] = useState<LiveMapPulse[]>([]);
  const [selectedCountry, setSelectedCountry] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);

  const loadSnapshot = useCallback(async () => {
    if (!clientId) return;
    const now = Date.now() + 60_000;
    const range = { start_ms: now - 30 * 60_000, end_ms: now, timezone: 'UTC' };
    try {
      const [liveRes, pagesRes, geoRes, recentRes] = await Promise.all([
        trackdockApi.liveStats(clientId),
        trackdockApi.queryBreakdown(clientId, {
          range,
          dimension: { kind: 'column', name: 'path' },
          agg: 'count',
          limit: 10,
        }),
        trackdockApi.queryBreakdown(clientId, {
          range,
          dimension: { kind: 'column', name: 'country' },
          agg: 'unique_users',
          limit: 30,
        }),
        trackdockApi.queryEvents(clientId, { range, limit: 40 }),
      ]);
      setLive(liveRes);
      setActivePages(pagesRes.rows);
      setActiveCountries(geoRes.rows);
      setFeed(recentRes.events);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load realtime snapshot');
    }
  }, [clientId]);

  useEffect(() => {
    void loadSnapshot();
    const timer = setInterval(() => void loadSnapshot(), 10_000);
    return () => clearInterval(timer);
  }, [loadSnapshot]);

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
    const token = getStoredAuthToken();
    const qs = new URLSearchParams({ cid: clientId });
    if (token) qs.set('token', token);
    const es = new EventSource(`/v1/live/stream?${qs.toString()}`);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.addEventListener('track', (ev) => {
      try {
        const dto = JSON.parse((ev as MessageEvent).data) as LiveFeedItem;
        setFeed((prev) => [dto, ...prev.filter((i) => i.event_id !== dto.event_id)].slice(0, 50));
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
          setActiveCountries((prev) => {
            const idx = prev.findIndex((c) => c.key.toUpperCase() === code);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = { ...next[idx], value: next[idx].value + 1 };
              return next;
            }
            return [{ key: code, value: 1 }, ...prev];
          });
        }
        void trackdockApi.liveStats(clientId).then(setLive).catch(() => {});
      } catch {
        // ignore malformed SSE frame
      }
    });
    return () => {
      es.close();
      setConnected(false);
    };
  }, [clientId]);

  const categories = live.per_minute.map((_, i) => `-${29 - i}m`);

  const visibleFeed = useMemo(() => {
    if (!selectedCountry) return feed;
    return feed.filter((ev) => ev.country.trim().toUpperCase() === selectedCountry);
  }, [feed, selectedCountry]);

  return (
    <div className="min-h-full">
      <PageStickyHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <SidebarToggle />
            <h1 className="text-sm font-semibold tracking-tight">{t('nav.realtime')}</h1>
            <AnimatedBadge
              status={connected ? 'success' : 'neutral'}
              size="sm"
              pulse={connected}
              icon={<Radio className="size-3" />}
            >
              <NumberTicker value={live.online_visitors} /> {t('realtime.onlineNow')}
            </AnimatedBadge>
            <span className="hidden font-mono text-xs text-muted-foreground sm:inline">
              {t('realtime.fromAi', { ai: live.ai_online_visitors, sessions: live.active_sessions })}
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
                  await trackdockApi.trackTestEvent(clientId, 'screen_view', {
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

      <div className="grid grid-cols-6 gap-4 p-4">
        {/* Hero Row: OpenPanel-style Interactive Live World Map (4 cols) + Live SSE Stream (2 cols) */}
        <OpWidget className="col-span-6 lg:col-span-4">
          <OpWidgetHead
            title={t('realtime.activeCountries')}
            icon={<Globe className="size-3.5" />}
            actions={
              <span className="font-mono text-[11px] text-muted-foreground">
                {activeCountries.filter((c) => /^[A-Z]{2}$/i.test(c.key.trim())).length} regions live
              </span>
            }
          />
          <OpWidgetBody className="p-2">
            <RealtimeWorldMap
              countries={activeCountries}
              pulses={pulses}
              selectedCountry={selectedCountry}
              onSelectCountry={setSelectedCountry}
            />
          </OpWidgetBody>
        </OpWidget>

        <OpWidget className="col-span-6 lg:col-span-2">
          <OpWidgetHead
            title={t('realtime.liveFeed')}
            icon={<Sparkles className="size-3.5" />}
            actions={<span className="font-mono text-[10px] text-emerald-500">SSE</span>}
          />
          <OpWidgetBody className="max-h-[356px] space-y-1.5 overflow-y-auto">
            {visibleFeed.length === 0 ? (
              <div className="py-12 text-center text-xs text-muted-foreground">
                {t('realtime.waitingEvents')}
              </div>
            ) : (
              visibleFeed.slice(0, 25).map((ev) => (
                <div
                  key={ev.event_id}
                  className="flex items-center justify-between gap-2 rounded border border-border/60 bg-muted/20 px-2.5 py-1.5 text-xs"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 truncate font-mono font-semibold">
                      <span
                        className={`size-1.5 shrink-0 rounded-full ${
                          ev.ai_engine || ev.channel === 'ai_search'
                            ? 'bg-blue-400'
                            : 'bg-emerald-400'
                        }`}
                      />
                      <span className="truncate">{ev.name}</span>
                    </div>
                    <div className="truncate font-mono text-[10px] text-muted-foreground">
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
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[10px] text-muted-foreground">
                    {ev.country && <span>{countryCodeToFlag(ev.country)}</span>}
                    <span>{ev.ai_engine || ev.country || ev.channel}</span>
                  </span>
                </div>
              ))
            )}
          </OpWidgetBody>
        </OpWidget>

        {/* 30-Minute Live Activity Bar Chart */}
        <OpWidget className="col-span-6">
          <OpWidgetHead
            title={t('realtime.eventsPerMinute')}
            icon={<Activity className="size-3.5" />}
            actions={
              <span className="font-mono text-xs text-muted-foreground">
                {t('realtime.totalEvents', { count: live.per_minute.reduce((a, b) => a + b, 0) })}
              </span>
            }
          />
          <OpWidgetBody>
            <BarChart
              series={[
                {
                  id: 'live_m',
                  name: t('common.events'),
                  color: '#3b82f6',
                  values: live.per_minute,
                },
              ]}
              categories={categories}
              label={t('realtime.eventsPerMinute')}
              formatValue={(v) => Math.round(v).toLocaleString()}
            />
          </OpWidgetBody>
        </OpWidget>

        {/* Active Pages */}
        <OpWidget className="col-span-6 md:col-span-3">
          <OpWidgetHead title={t('realtime.activePages')} icon={<Eye className="size-3.5" />} />
          <OpWidgetBody className="space-y-1.5">
            {activePages.length === 0 ? (
              <div className="py-8 text-center text-xs text-muted-foreground">{t('realtime.noActivePages')}</div>
            ) : (
              activePages.map((p) => (
                <div
                  key={p.key}
                  className="flex items-center justify-between rounded bg-muted/35 px-2.5 py-1.5 font-mono text-xs"
                >
                  <span className="truncate pr-2">{p.key}</span>
                  <span className="tabular-nums text-muted-foreground">{Math.round(p.value)}</span>
                </div>
              ))
            )}
          </OpWidgetBody>
        </OpWidget>

        {/* Active Geography (Synced with World Map Selection) */}
        <OpWidget className="col-span-6 md:col-span-3">
          <OpWidgetHead title={t('realtime.activeCountries')} icon={<Globe className="size-3.5" />} />
          <OpWidgetBody className="space-y-1.5">
            {activeCountries.length === 0 ? (
              <div className="py-8 text-center text-xs text-muted-foreground">{t('realtime.noActiveRegions')}</div>
            ) : (
              activeCountries.slice(0, 10).map((c) => {
                const code = c.key.trim().toUpperCase();
                const isIso = /^[A-Z]{2}$/.test(code);
                const selected = isIso && selectedCountry === code;
                return (
                  <button
                    key={c.key}
                    type="button"
                    onClick={() => {
                      if (!isIso) return;
                      setSelectedCountry(selected ? null : code);
                    }}
                    className={`flex w-full items-center justify-between rounded px-2.5 py-1.5 text-left text-xs transition-colors ${
                      isIso ? 'cursor-pointer' : 'cursor-default'
                    } ${
                      selected
                        ? 'bg-blue-500/15 text-foreground ring-1 ring-blue-500/40'
                        : 'bg-muted/35 hover:bg-muted/55'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2 font-medium">
                      <GeoRowIcon kind="countries" value={c.key} />
                      <span>{c.key}</span>
                    </span>
                    <span className="font-mono tabular-nums text-muted-foreground">
                      {Math.round(c.value)}
                    </span>
                  </button>
                );
              })
            )}
          </OpWidgetBody>
        </OpWidget>
      </div>
    </div>
  );
}
