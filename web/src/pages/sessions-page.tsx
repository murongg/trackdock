import { useProjectTimezone, projectTime } from '@/lib/timezone';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  Filter,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  formatReferrerGroup,
  GeoRowIcon,
  SourceRowIcon,
  TechRowIcon,
} from '@/components/analytics-icons';
import { AnimatedBadge } from '@/components/motion/animated-badge';
import { Button } from '@/components/motion/button/base';
import { CopyButton } from '@/components/motion/copy-button';
import { Input } from '@/components/motion/input';
import { BeSelect } from '@/components/openpanel-layout';
import {
  buildDateRange,
  trackdockApi,
  type EnrichedEventDto,
  type ProjectType,
  type SessionListRowDto,
  type TimeRangeKey,
} from '@/lib/api';
import { useAppI18n, useT } from '@/lib/app-i18n';
import { getProjectProfile, normalizeProjectType } from '@/lib/project-type-profile';

type ColumnKey =
  | 'started'
  | 'sessionId'
  | 'profile'
  | 'entryPage'
  | 'exitPage'
  | 'duration'
  | 'bounce'
  | 'referrer'
  | 'location'
  | 'os'
  | 'browser'
  | 'events';

const ALL_COLUMNS: ColumnKey[] = [
  'started',
  'sessionId',
  'profile',
  'entryPage',
  'exitPage',
  'duration',
  'bounce',
  'referrer',
  'location',
  'os',
  'browser',
  'events',
];

const DEFAULT_VISIBLE_COLUMNS: Record<ColumnKey, boolean> = {
  started: true,
  sessionId: true,
  profile: true,
  entryPage: true,
  exitPage: true,
  duration: true,
  bounce: true,
  referrer: true,
  location: true,
  os: true,
  browser: true,
  events: false,
};

const AVATAR_PALETTES = [
  { bg: '#7c3aed', fg: '#ede9fe' },
  { bg: '#db2777', fg: '#fce7f3' },
  { bg: '#ea580c', fg: '#ffedd5' },
  { bg: '#2563eb', fg: '#dbeafe' },
  { bg: '#059669', fg: '#d1fae5' },
  { bg: '#0891b2', fg: '#cffafe' },
  { bg: '#ca8a04', fg: '#fef9c3' },
  { bg: '#dc2626', fg: '#fee2e2' },
];

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function PixelAvatar({ seed }: { seed: string }) {
  const hash = hashString(seed || 'anon');
  const pal = AVATAR_PALETTES[hash % AVATAR_PALETTES.length];
  const eyeStyle = (hash >> 4) % 3;
  const mouthStyle = (hash >> 7) % 3;
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 20 20"
      className="size-5 shrink-0 rounded-[5px]"
      aria-hidden="true"
    >
      <rect width="20" height="20" rx="5" fill={pal.bg} />
      {eyeStyle === 0 && (
        <>
          <circle cx="7" cy="8" r="1.4" fill={pal.fg} />
          <circle cx="13" cy="8" r="1.4" fill={pal.fg} />
        </>
      )}
      {eyeStyle === 1 && (
        <>
          <rect x="5.5" y="7" width="3" height="1.5" rx="0.7" fill={pal.fg} />
          <rect x="11.5" y="7" width="3" height="1.5" rx="0.7" fill={pal.fg} />
        </>
      )}
      {eyeStyle === 2 && (
        <>
          <path d="M5.5 7.2 L8.2 9.2 M8.2 7.2 L5.5 9.2" stroke={pal.fg} strokeWidth="1.3" strokeLinecap="round" />
          <path d="M11.8 7.2 L14.5 9.2 M14.5 7.2 L11.8 9.2" stroke={pal.fg} strokeWidth="1.3" strokeLinecap="round" />
        </>
      )}
      {mouthStyle === 0 && (
        <path d="M7 13 Q10 15.2 13 13" fill="none" stroke={pal.fg} strokeWidth="1.4" strokeLinecap="round" />
      )}
      {mouthStyle === 1 && (
        <line x1="7.5" y1="13.5" x2="12.5" y2="13.5" stroke={pal.fg} strokeWidth="1.4" strokeLinecap="round" />
      )}
      {mouthStyle === 2 && (
        <circle cx="10" cy="13.5" r="1.5" fill={pal.fg} />
      )}
    </svg>
  );
}

function isAnonymousProfile(s: SessionListRowDto): boolean {
  const pid = (s.profile_id || '').trim();
  if (!pid) return true;
  if (pid.startsWith('anon_') || pid.startsWith('td_anon_')) return true;
  if (s.device_id && pid === s.device_id) return true;
  return false;
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function formatRelativeTime(tsMs: number, locale: string, timezone: string): string {
  const diffSec = Math.round((tsMs - Date.now()) / 1000);
  const absSec = Math.abs(diffSec);
  if (typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function') {
    const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    if (absSec < 60) return rtf.format(diffSec, 'second');
    if (absSec < 3600) return rtf.format(Math.round(diffSec / 60), 'minute');
    if (absSec < 86400) return rtf.format(Math.round(diffSec / 3600), 'hour');
    return rtf.format(Math.round(diffSec / 86400), 'day');
  }
  return new Date(tsMs).toLocaleString(locale, { timeZone: timezone });
}

function formatCountryLabel(code: string, locale: string): string {
  const upper = (code || '').trim().toUpperCase();
  if (!upper) return '—';
  if (/^[A-Z]{2}$/.test(upper) && typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
    try {
      return new Intl.DisplayNames([locale], { type: 'region' }).of(upper) ?? upper;
    } catch {
      return upper;
    }
  }
  return code;
}

export function SessionsPage({
  clientId,
  projectType = 'web',
  range,
  refreshTick,
  onOpenProfile,
}: {
  clientId: string;
  projectType?: ProjectType;
  range: TimeRangeKey;
  refreshTick: number;
  onOpenProfile: (profileId: string) => void;
}) {
  const t = useT();
  const timezone = useProjectTimezone();
  const { locale } = useAppI18n();
  const normalizedType = normalizeProjectType(projectType);
  const isApp = normalizedType === 'app';
  const profile = useMemo(() => getProjectProfile(normalizedType), [normalizedType]);

  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [showFilters, setShowFilters] = useState(false);
  const [bounceFilter, setBounceFilter] = useState<'all' | 'yes' | 'no'>('all');
  const [channelFilter, setChannelFilter] = useState('');
  const [countryFilter, setCountryFilter] = useState('');
  const [osFilter, setOsFilter] = useState('');
  const [browserFilter, setBrowserFilter] = useState('');

  const [showViewMenu, setShowViewMenu] = useState(false);
  const [visibleCols, setVisibleCols] = useState<Record<ColumnKey, boolean>>({
    ...DEFAULT_VISIBLE_COLUMNS,
    ...profile.sessions.defaultVisibleCols,
  });
  const viewMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setVisibleCols({
      ...DEFAULT_VISIBLE_COLUMNS,
      ...profile.sessions.defaultVisibleCols,
    });
    setBounceFilter('all');
    setChannelFilter('');
    setBrowserFilter('');
  }, [clientId, profile]);

  const [page, setPage] = useState(0);
  const pageSize = 50;

  const [sessions, setSessions] = useState<SessionListRowDto[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);

  const [selected, setSelected] = useState<SessionListRowDto | null>(null);
  const [trailEvents, setTrailEvents] = useState<EnrichedEventDto[]>([]);
  const [loadingTrail, setLoadingTrail] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(0);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    setPage(0);
  }, [range, bounceFilter, channelFilter, countryFilter, osFilter, browserFilter, clientId]);

  useEffect(() => {
    if (!showViewMenu) return;
    const onDocClick = (e: MouseEvent) => {
      if (viewMenuRef.current && !viewMenuRef.current.contains(e.target as Node)) {
        setShowViewMenu(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [showViewMenu]);

  useEffect(() => {
    if (!clientId) return;
    const ctrl = new AbortController();
    let cancelled = false;
    setLoading(true);
    void trackdockApi
      .querySessions(
        clientId,
        {
          range: buildDateRange(range, Date.now(), timezone),
          search: debouncedSearch || undefined,
          bounce: bounceFilter === 'all' ? undefined : bounceFilter === 'yes',
          channel: channelFilter || undefined,
          country: countryFilter || undefined,
          os: osFilter || undefined,
          browser: browserFilter || undefined,
          limit: pageSize,
          offset: page * pageSize,
        },
        ctrl.signal,
      )
      .then((res) => {
        if (!cancelled) {
          setSessions(res.sessions);
          setTotal(res.total);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSessions([]);
          setTotal(0);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [
    clientId,
    timezone,
    range,
    debouncedSearch,
    bounceFilter,
    channelFilter,
    countryFilter,
    osFilter,
    browserFilter,
    page,
    refreshTick,
  ]);

  // Load chronological event trail when a session row is clicked
  useEffect(() => {
    if (!clientId || !selected) {
      setTrailEvents([]);
      return;
    }
    const ctrl = new AbortController();
    let cancelled = false;
    setLoadingTrail(true);
    const padMs = 60_000;
    void trackdockApi
      .queryEvents(
        clientId,
        {
          range: {
            start_ms: Math.max(0, selected.started_at_ms - padMs),
            end_ms: Math.max(selected.ended_at_ms, selected.started_at_ms) + padMs,
            timezone,
          },
          filters: [
            {
              field: { kind: 'column', name: 'session_id' },
              op: 'eq',
              value: selected.session_id,
            },
          ],
          limit: 100,
        },
      )
      .then((res) => {
        if (!cancelled) {
          setTrailEvents([...res.events].reverse());
        }
      })
      .catch(() => {
        if (!cancelled) setTrailEvents([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingTrail(false);
      });
    return () => {
      cancelled = true;
      ctrl.abort();
    };
  }, [timezone, clientId, selected]);

  const activeFilterCount = useMemo(() => {
    let n = 0;
    if (bounceFilter !== 'all') n++;
    if (channelFilter.trim()) n++;
    if (countryFilter.trim()) n++;
    if (osFilter.trim()) n++;
    if (browserFilter.trim()) n++;
    return n;
  }, [bounceFilter, channelFilter, countryFilter, osFilter, browserFilter]);

  const colLabel = (col: ColumnKey): string => {
    switch (col) {
      case 'started':
        return t('sessions.col.started');
      case 'sessionId':
        return t('sessions.col.sessionId');
      case 'profile':
        return t('sessions.col.profile');
      case 'entryPage':
        return isApp ? t('sessions.col.entryScreen') : t('sessions.col.entryPage');
      case 'exitPage':
        return isApp ? t('sessions.col.exitScreen') : t('sessions.col.exitPage');
      case 'duration':
        return t('sessions.col.duration');
      case 'bounce':
        return t('sessions.col.bounce');
      case 'referrer':
        return t('sessions.col.referrer');
      case 'location':
        return t('sessions.col.location');
      case 'os':
        return t('sessions.col.os');
      case 'browser':
        return t('sessions.col.browser');
      case 'events':
        return t('sessions.col.events');
    }
  };

  const fromIdx = total === 0 ? 0 : page * pageSize + 1;
  const toIdx = Math.min(total, (page + 1) * pageSize);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {isApp ? t('sessions.appSubtitle') : t('sessions.subtitle')}
        </p>
        <div className="font-mono text-[11px] text-muted-foreground">
          {total.toLocaleString()} {t('common.sessions')}
        </div>
      </div>

      {/* Toolbar: Search + Filters + View (column visibility) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-72 max-w-full">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchInput}
              onChange={setSearchInput}
              placeholder={t('sessions.searchPlaceholder')}
              className="pl-8"
            />
          </div>
          <Button
            size="sm"
            variant={showFilters || activeFilterCount > 0 ? 'secondary' : 'outline'}
            onClick={() => setShowFilters((v) => !v)}
          >
            <Filter className="size-3.5" />
            {t('sessions.filters')}
            {activeFilterCount > 0 && (
              <span className="ml-1 rounded bg-foreground/15 px-1.5 py-0.2 font-mono text-[10px]">
                {activeFilterCount}
              </span>
            )}
          </Button>
          {activeFilterCount > 0 && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setBounceFilter('all');
                setChannelFilter('');
                setCountryFilter('');
                setOsFilter('');
                setBrowserFilter('');
              }}
            >
              {t('common.clearAll')}
            </Button>
          )}
        </div>

        <div className="relative" ref={viewMenuRef}>
          <Button size="sm" variant="outline" onClick={() => setShowViewMenu((v) => !v)}>
            <SlidersHorizontal className="size-3.5" />
            {t('sessions.view')}
          </Button>
          {showViewMenu && (
            <div className="absolute right-0 top-full z-30 mt-1.5 w-48 rounded-lg border border-border bg-popover p-2 shadow-lg">
              <div className="mb-1.5 px-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {t('sessions.columns')}
              </div>
              <div className="space-y-0.5">
                {ALL_COLUMNS.map((col) => (
                  <label
                    key={col}
                    className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-xs hover:bg-muted/60"
                  >
                    <input
                      type="checkbox"
                      className="size-3.5 rounded border-border accent-blue-500"
                      checked={visibleCols[col]}
                      onChange={(e) =>
                        setVisibleCols((prev) => ({ ...prev, [col]: e.target.checked }))
                      }
                    />
                    <span>{colLabel(col)}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Expandable Filters Bar */}
      {showFilters && (
        <div
          className={
            isApp
              ? 'grid gap-2 rounded-xl border border-border/80 bg-card p-3 sm:grid-cols-2'
              : 'grid gap-2 rounded-xl border border-border/80 bg-card p-3 sm:grid-cols-2 lg:grid-cols-5'
          }
        >
          {!isApp && (
            <BeSelect
              value={bounceFilter}
              onValueChange={(v) => setBounceFilter(v as 'all' | 'yes' | 'no')}
              options={[
                { value: 'all', label: t('sessions.bounceAll') },
                { value: 'yes', label: t('sessions.bounceYes') },
                { value: 'no', label: t('sessions.bounceNo') },
              ]}
            />
          )}
          {!isApp && (
            <Input
              value={channelFilter}
              onChange={setChannelFilter}
              placeholder={t('sessions.filterChannel')}
            />
          )}
          <Input
            value={countryFilter}
            onChange={setCountryFilter}
            placeholder={t('sessions.filterCountry')}
          />
          <Input
            value={osFilter}
            onChange={setOsFilter}
            placeholder={t('sessions.filterOs')}
          />
          {!isApp && (
            <Input
              value={browserFilter}
              onChange={setBrowserFilter}
              placeholder={t('sessions.filterBrowser')}
            />
          )}
        </div>
      )}

      {/* Sessions Table + Optional Right Detail Panel */}
      <div className={selected ? 'grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]' : ''}>
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border bg-muted/20 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {visibleCols.started && <th className="whitespace-nowrap px-3.5 py-2.5">{colLabel('started')}</th>}
                  {visibleCols.sessionId && <th className="whitespace-nowrap px-3 py-2.5">{colLabel('sessionId')}</th>}
                  {visibleCols.profile && <th className="whitespace-nowrap px-3 py-2.5">{colLabel('profile')}</th>}
                  {visibleCols.entryPage && <th className="whitespace-nowrap px-3 py-2.5">{colLabel('entryPage')}</th>}
                  {visibleCols.exitPage && <th className="whitespace-nowrap px-3 py-2.5">{colLabel('exitPage')}</th>}
                  {visibleCols.duration && <th className="whitespace-nowrap px-3 py-2.5">{colLabel('duration')}</th>}
                  {visibleCols.bounce && <th className="whitespace-nowrap px-3 py-2.5">{colLabel('bounce')}</th>}
                  {visibleCols.referrer && <th className="whitespace-nowrap px-3 py-2.5">{colLabel('referrer')}</th>}
                  {visibleCols.location && <th className="whitespace-nowrap px-3 py-2.5">{colLabel('location')}</th>}
                  {visibleCols.os && <th className="whitespace-nowrap px-3 py-2.5">{colLabel('os')}</th>}
                  {visibleCols.browser && <th className="whitespace-nowrap px-3 py-2.5">{colLabel('browser')}</th>}
                  {visibleCols.events && <th className="whitespace-nowrap px-3 py-2.5 text-right">{colLabel('events')}</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {loading && sessions.length === 0 ? (
                  <tr>
                    <td
                      colSpan={ALL_COLUMNS.filter((c) => visibleCols[c]).length || 1}
                      className="px-4 py-12 text-center font-mono text-xs text-muted-foreground"
                    >
                      {t('common.loading')}
                    </td>
                  </tr>
                ) : sessions.length === 0 ? (
                  <tr>
                    <td
                      colSpan={ALL_COLUMNS.filter((c) => visibleCols[c]).length || 1}
                      className="px-4 py-12 text-center text-xs text-muted-foreground"
                    >
                      {t('sessions.empty')}
                    </td>
                  </tr>
                ) : (
                  sessions.map((s) => {
                    const anon = isAnonymousProfile(s);
                    const refRaw = s.ai_engine || s.referrer || '';
                    const refFmt = refRaw
                      ? formatReferrerGroup(refRaw, t('sessions.direct'))
                      : { label: t('sessions.direct'), domain: null };
                    const isSelected = selected?.session_id === s.session_id;
                    return (
                      <tr
                        key={s.session_id}
                        onClick={() => setSelected(s)}
                        className={`cursor-pointer transition-colors hover:bg-muted/35 ${
                          isSelected ? 'bg-blue-500/10' : ''
                        }`}
                      >
                        {visibleCols.started && (
                          <td
                            className="whitespace-nowrap px-3.5 py-2.5 text-muted-foreground"
                            title={new Date(s.started_at_ms).toLocaleString(locale, { timeZone: timezone, timeZoneName: 'short' })}
                          >
                            {formatRelativeTime(s.started_at_ms, locale, timezone)}
                          </td>
                        )}
                        {visibleCols.sessionId && (
                          <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] text-foreground/90">
                            {s.session_id.length > 10 ? `${s.session_id.slice(0, 10)}...` : s.session_id}
                          </td>
                        )}
                        {visibleCols.profile && (
                          <td className="whitespace-nowrap px-3 py-2.5">
                            <div className="flex items-center gap-2">
                              <PixelAvatar seed={anon ? s.session_id : s.profile_id} />
                              {anon ? (
                                <span className="text-foreground/85">{t('sessions.anonymous')}</span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onOpenProfile(s.profile_id);
                                  }}
                                  className="max-w-[140px] truncate font-medium text-blue-400 hover:underline"
                                  title={s.profile_id}
                                >
                                  {s.profile_id}
                                </button>
                              )}
                            </div>
                          </td>
                        )}
                        {visibleCols.entryPage && (
                          <td
                            className="max-w-[200px] truncate px-3 py-2.5 font-mono text-[11px] text-foreground/90"
                            title={s.entry_path || '/'}
                          >
                            {s.entry_path || '/'}
                          </td>
                        )}
                        {visibleCols.exitPage && (
                          <td
                            className="max-w-[200px] truncate px-3 py-2.5 font-mono text-[11px] text-foreground/80"
                            title={s.exit_path || s.entry_path || '/'}
                          >
                            {s.exit_path || s.entry_path || '/'}
                          </td>
                        )}
                        {visibleCols.duration && (
                          <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] tabular-nums text-foreground/90">
                            {formatDuration(s.duration_ms)}
                          </td>
                        )}
                        {visibleCols.bounce && (
                          <td className="whitespace-nowrap px-3 py-2.5">
                            <span
                              className={
                                s.is_bounce
                                  ? 'font-medium text-rose-400'
                                  : 'font-medium text-emerald-400'
                              }
                            >
                              {s.is_bounce ? t('sessions.yes') : t('sessions.no')}
                            </span>
                          </td>
                        )}
                        {visibleCols.referrer && (
                          <td className="whitespace-nowrap px-3 py-2.5">
                            <div className="flex items-center gap-1.5">
                              <SourceRowIcon tab={s.ai_engine ? 'ai_engines' : 'refs'} value={refRaw} />
                              <span className="max-w-[140px] truncate text-foreground/90" title={refFmt.label}>
                                {refFmt.label}
                              </span>
                            </div>
                          </td>
                        )}
                        {visibleCols.location && (
                          <td className="whitespace-nowrap px-3 py-2.5">
                            <div className="flex items-center gap-1.5">
                              {s.country ? <GeoRowIcon kind="countries" value={s.country} /> : null}
                              <span className="max-w-[130px] truncate text-foreground/90">
                                {formatCountryLabel(s.country, locale)}
                              </span>
                            </div>
                          </td>
                        )}
                        {visibleCols.os && (
                          <td className="whitespace-nowrap px-3 py-2.5">
                            <div className="flex items-center gap-1.5">
                              {s.os ? <TechRowIcon kind="os" value={s.os} /> : null}
                              <span>{s.os || '—'}</span>
                            </div>
                          </td>
                        )}
                        {visibleCols.browser && (
                          <td className="whitespace-nowrap px-3 py-2.5">
                            <div className="flex items-center gap-1.5">
                              {s.browser ? <TechRowIcon kind="browsers" value={s.browser} /> : null}
                              <span>{s.browser || '—'}</span>
                            </div>
                          </td>
                        )}
                        {visibleCols.events && (
                          <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[11px] tabular-nums text-muted-foreground">
                            {s.event_count}
                          </td>
                        )}
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* Pagination Footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/15 px-3.5 py-2 text-xs text-muted-foreground">
            <span>
              {t('sessions.showing', {
                from: fromIdx,
                to: toIdx,
                total: total.toLocaleString(),
              })}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="outline"
                disabled={page === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
              >
                <ChevronLeft className="size-3.5" />
                {t('sessions.prev')}
              </Button>
              <span className="px-2 font-mono text-[11px]">
                {page + 1} / {totalPages}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={page + 1 >= totalPages}
                onClick={() => setPage((p) => p + 1)}
              >
                {t('sessions.next')}
                <ChevronRight className="size-3.5" />
              </Button>
            </div>
          </div>
        </div>

        {/* Right-side Session Inspector Drawer */}
        {selected && (
          <div className="flex flex-col rounded-xl border border-border bg-card">
            <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
              <div className="min-w-0">
                <div className="text-xs font-semibold">{t('sessions.detailTitle')}</div>
                <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                  <span className="truncate">{selected.session_id}</span>
                  <CopyButton value={selected.session_id} />
                </div>
              </div>
              <Button
                size="sm"
                variant="ghost"
                className="size-7 px-0"
                onClick={() => setSelected(null)}
              >
                <X className="size-4" />
              </Button>
            </div>

            <div className="space-y-4 p-4 text-xs">
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  <PixelAvatar seed={isAnonymousProfile(selected) ? selected.session_id : selected.profile_id} />
                  <div className="min-w-0">
                    <div className="truncate font-medium">
                      {isAnonymousProfile(selected) ? t('sessions.anonymous') : selected.profile_id}
                    </div>
                    <div className="font-mono text-[10px] text-muted-foreground">
                      {new Date(selected.started_at_ms).toLocaleString(locale, { timeZone: timezone })}
                    </div>
                  </div>
                </div>
                {!isAnonymousProfile(selected) && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => onOpenProfile(selected.profile_id)}
                  >
                    {t('sessions.openProfile')}
                    <ExternalLink className="size-3" />
                  </Button>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2 text-[11px]">
                <div className="rounded-md border border-border/60 bg-muted/15 px-2.5 py-2">
                  <div className="text-[10px] uppercase text-muted-foreground">{colLabel('duration')}</div>
                  <div className="mt-0.5 font-mono font-semibold">{formatDuration(selected.duration_ms)}</div>
                </div>
                <div className="rounded-md border border-border/60 bg-muted/15 px-2.5 py-2">
                  <div className="text-[10px] uppercase text-muted-foreground">{colLabel('bounce')}</div>
                  <div className={`mt-0.5 font-semibold ${selected.is_bounce ? 'text-rose-400' : 'text-emerald-400'}`}>
                    {selected.is_bounce ? t('sessions.yes') : t('sessions.no')} · {selected.event_count} {t('common.events')}
                  </div>
                </div>
                <div className="rounded-md border border-border/60 bg-muted/15 px-2.5 py-2">
                  <div className="text-[10px] uppercase text-muted-foreground">{colLabel('entryPage')}</div>
                  <div className="mt-0.5 truncate font-mono" title={selected.entry_path || '/'}>
                    {selected.entry_path || '/'}
                  </div>
                </div>
                <div className="rounded-md border border-border/60 bg-muted/15 px-2.5 py-2">
                  <div className="text-[10px] uppercase text-muted-foreground">{colLabel('exitPage')}</div>
                  <div className="mt-0.5 truncate font-mono" title={selected.exit_path || selected.entry_path || '/'}>
                    {selected.exit_path || selected.entry_path || '/'}
                  </div>
                </div>
                <div className="rounded-md border border-border/60 bg-muted/15 px-2.5 py-2">
                  <div className="text-[10px] uppercase text-muted-foreground">{colLabel('location')}</div>
                  <div className="mt-0.5 flex items-center gap-1.5">
                    {selected.country ? <GeoRowIcon kind="countries" value={selected.country} /> : null}
                    <span className="truncate">{formatCountryLabel(selected.country, locale)}</span>
                  </div>
                </div>
                <div className="rounded-md border border-border/60 bg-muted/15 px-2.5 py-2">
                  <div className="text-[10px] uppercase text-muted-foreground">{colLabel('os')} / {colLabel('browser')}</div>
                  <div className="mt-0.5 flex items-center gap-1.5 truncate">
                    {selected.os ? <TechRowIcon kind="os" value={selected.os} /> : null}
                    {selected.browser ? <TechRowIcon kind="browsers" value={selected.browser} /> : null}
                    <span className="truncate">
                      {[selected.os, selected.browser].filter(Boolean).join(' · ') || '—'}
                    </span>
                  </div>
                </div>
              </div>

              <div>
                <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-muted-foreground">
                  <Clock className="size-3.5" />
                  {t('sessions.eventTrail', { count: trailEvents.length })}
                </div>
                {loadingTrail ? (
                  <div className="py-6 text-center font-mono text-[11px] text-muted-foreground">
                    {t('common.loading')}
                  </div>
                ) : trailEvents.length === 0 ? (
                  <div className="py-6 text-center text-[11px] text-muted-foreground">
                    {t('sessions.noTrailEvents')}
                  </div>
                ) : (
                  <div className="max-h-[380px] space-y-1.5 overflow-y-auto pr-1">
                    {trailEvents.map((ev) => (
                      <div
                        key={ev.event_id}
                        className="rounded-md border border-border/60 bg-muted/15 px-2.5 py-2 text-[11px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-foreground">{ev.name}</span>
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {projectTime(ev.created_at_ms, timezone)}
                          </span>
                        </div>
                        <div className="mt-0.5 flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                          <span className="truncate font-mono">{ev.path || '/'}</span>
                          {typeof ev.revenue === 'number' && ev.revenue > 0 && (
                            <AnimatedBadge status="success" size="sm" showIcon={false}>
                              {ev.currency || 'USD'} {ev.revenue}
                            </AnimatedBadge>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
