import { useProjectTimezone } from '@/lib/timezone';
import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronsUpDown,
  ChevronUp,
  Clock,
  Minus,
  Search,
  SlidersHorizontal,
} from 'lucide-react';
import { PageRowIcon } from '@/components/analytics-icons';
import { toast } from '@/components/motion/animated-toast-stack';
import { Button } from '@/components/motion/button/base';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/motion/dropdown-menu';
import { Input } from '@/components/motion/input';
import { RefreshButton } from '@/components/motion/refresh-button';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { PageStickyHeader, SidebarToggle } from '@/components/openpanel-layout';
import {
  buildDateRange,
  trackdockApi,
  type PageStatDto,
  type ProjectType,
  type TimeRangeKey,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';
import { getProjectProfile, normalizeProjectType } from '@/lib/project-type-profile';
import { cn } from '@/lib/utils';

type SortKey = 'views' | 'sessions' | 'bounce_rate' | 'avg_duration_ms' | 'entries' | 'exits';
type ColumnKey = 'trend' | 'views' | 'sessions' | 'bounce' | 'duration' | 'entries' | 'exits';

interface PagesPageProps {
  clientId: string;
  projectDomain?: string;
  projectType?: ProjectType;
  range: TimeRangeKey;
  onChangeRange: (r: TimeRangeKey) => void;
  refreshTick: number;
  onRefresh: () => Promise<void>;
}

function formatDurationShort(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

function computeDeltaPct(current: number, previous: number): number | null {
  if (previous <= 0) return current > 0 ? null : 0;
  return Number((((current - previous) / previous) * 100).toFixed(1));
}

function fallbackTitleFromPath(path: string, domain?: string): string {
  if (path === '/' || !path.trim()) {
    return domain ? domain.replace(/^https?:\/\//, '').replace(/\/.*$/, '') : 'Home';
  }
  const clean = path.split('?')[0].replace(/^\/+|\/+$/g, '');
  if (!clean) return 'Home';
  const segments = clean.split('/').filter(Boolean);
  return segments
    .map((seg) =>
      seg
        .replace(/[-_]+/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase()),
    )
    .join(' · ');
}

function PageMiniTrendBars({
  values,
  deltaPct,
}: {
  values: number[];
  deltaPct: number | null;
}) {
  const slots = values.length > 0 ? values.slice(-24) : Array(16).fill(0);
  const maxVal = Math.max(...slots, 1);

  return (
    <div className="flex items-end gap-2.5">
      <div className="flex h-5 w-[112px] items-end gap-[2px]">
        {slots.map((v, idx) => {
          const pct = v > 0 ? Math.max(18, Math.round((v / maxVal) * 100)) : 0;
          return (
            <div
              key={idx}
              className="flex h-full flex-1 items-end"
              title={`${Math.round(v).toLocaleString()}`}
            >
              <div
                className={cn(
                  'w-full rounded-[1px] transition-all',
                  v > 0 ? 'bg-blue-500/85 dark:bg-blue-500/90' : 'bg-blue-500/30 dark:bg-blue-500/25',
                )}
                style={{ height: v > 0 ? `${pct}%` : '2px' }}
              />
            </div>
          );
        })}
      </div>
      <span className="inline-flex w-3.5 shrink-0 items-center justify-center pb-0.5">
        {deltaPct !== null && deltaPct > 0 ? (
          <ArrowUp className="size-3 text-emerald-500" />
        ) : deltaPct !== null && deltaPct < 0 ? (
          <ArrowDown className="size-3 text-rose-500" />
        ) : (
          <Minus className="size-3 text-muted-foreground/45" />
        )}
      </span>
    </div>
  );
}

function SortableHeader({
  label,
  active,
  dir,
  onClick,
}: {
  label: string;
  active: boolean;
  dir: 'asc' | 'desc';
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'inline-flex cursor-pointer items-center justify-end gap-1 text-[11px] font-medium uppercase tracking-wider transition-colors hover:text-foreground',
        active ? 'text-foreground' : 'text-muted-foreground',
      )}
    >
      <span>{label}</span>
      {active ? (
        dir === 'desc' ? (
          <ChevronDown className="size-3" />
        ) : (
          <ChevronUp className="size-3" />
        )
      ) : (
        <ChevronsUpDown className="size-3 opacity-50" />
      )}
    </button>
  );
}

export function PagesPage({
  clientId,
  projectDomain,
  projectType = 'web',
  range,
  onChangeRange,
  refreshTick,
  onRefresh,
}: PagesPageProps) {
  const t = useT();
  const timezone = useProjectTimezone();
  const normalizedType = normalizeProjectType(projectType);
  const isApp = normalizedType === 'app';
  const profile = useMemo(() => getProjectProfile(normalizedType), [normalizedType]);
  const [search, setSearch] = useState('');
  const [bucket, setBucket] = useState<'hour' | 'day'>(range === '24h' ? 'hour' : 'day');
  const [sortBy, setSortBy] = useState<SortKey>('sessions');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [visibleCols, setVisibleCols] = useState<Record<ColumnKey, boolean>>({
    trend: true,
    views: true,
    sessions: true,
    bounce: profile.pages.defaultShowBounce,
    duration: true,
    entries: false,
    exits: false,
  });

  useEffect(() => {
    setVisibleCols((prev) => ({ ...prev, bounce: profile.pages.defaultShowBounce }));
  }, [clientId, profile.pages.defaultShowBounce]);

  useEffect(() => {
    setBucket(range === '24h' ? 'hour' : 'day');
  }, [range]);

  const dateRange = useMemo(() => buildDateRange(range, timezone), [range, refreshTick, timezone]);

  const keepSameProjectData = <T,>(
    prev: T | undefined,
    prevQuery: { queryKey: readonly unknown[] } | undefined,
  ): T | undefined => {
    const key = prevQuery?.queryKey;
    if (key?.[1] !== clientId) return undefined;
    return key[0] === 'pages-trends' && key[2] !== timezone ? undefined : prev;
  };

  const pagesQuery = useQuery({
    queryKey: ['pages-stats', clientId, range, refreshTick] as const,
    enabled: Boolean(clientId),
    placeholderData: keepSameProjectData,
    queryFn: ({ signal }) => trackdockApi.queryPages(clientId, dateRange, 100, signal),
  });

  const trendsQuery = useQuery({
    queryKey: ['pages-trends', clientId, timezone, range, bucket, refreshTick] as const,
    enabled: Boolean(clientId),
    placeholderData: keepSameProjectData,
    queryFn: ({ signal }) =>
      trackdockApi.queryTrends(
        clientId,
        {
          range: dateRange,
          bucket,
          series: [
            {
              id: 'views',
              event_name: 'screen_view',
              agg: 'count',
              agg_field: null,
              filters: [],
            },
          ],
          breakdown: { kind: 'column', name: 'path' },
          breakdown_limit: 50,
        },
        signal,
      ),
  });

  useEffect(() => {
    if (!pagesQuery.error) return;
    toast.error(
      pagesQuery.error instanceof Error ? pagesQuery.error.message : 'Failed to load pages',
    );
  }, [pagesQuery.error]);

  const trendByPath = useMemo(() => {
    const map = new Map<string, number[]>();
    for (const s of trendsQuery.data?.series ?? []) {
      const key = s.breakdown_value || '/';
      map.set(
        key,
        s.points.map((p) => p.value),
      );
    }
    return map;
  }, [trendsQuery.data]);

  const rows = useMemo(() => {
    const list: PageStatDto[] = pagesQuery.data?.pages ?? [];
    const q = search.trim().toLowerCase();
    const filtered = q
      ? list.filter(
          (r) =>
            r.path.toLowerCase().includes(q) ||
            (r.title && r.title.toLowerCase().includes(q)),
        )
      : list;

    return [...filtered].sort((a, b) => {
      const diff = a[sortBy] - b[sortBy];
      if (diff !== 0) return sortDir === 'desc' ? -diff : diff;
      return b.views - a.views;
    });
  }, [pagesQuery.data, search, sortBy, sortDir]);

  const handleSort = (col: SortKey) => {
    if (sortBy === col) {
      setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortBy(col);
      setSortDir('desc');
    }
  };

  const toggleColumn = (col: ColumnKey) => {
    setVisibleCols((prev) => ({ ...prev, [col]: !prev[col] }));
  };

  const columnOptions: Array<{ key: ColumnKey; label: string }> = [
    { key: 'trend', label: t('pages.col.trend') },
    { key: 'views', label: isApp ? t('pages.col.screenViews') : t('pages.col.views') },
    { key: 'sessions', label: t('pages.col.sessions') },
    ...(!isApp ? [{ key: 'bounce' as const, label: t('pages.col.bounce') }] : []),
    { key: 'duration', label: t('pages.col.duration') },
    { key: 'entries', label: t('pages.col.entries') },
    { key: 'exits', label: t('pages.col.exits') },
  ];

  const isLoading = pagesQuery.isLoading && rows.length === 0;

  return (
    <div className="min-h-full">
      <PageStickyHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <SidebarToggle />
            <div>
              <h1 className="text-sm font-semibold leading-tight tracking-tight">
                {isApp ? t('overview.screens') : t('nav.pages')}
              </h1>
              <p className="text-[11px] text-muted-foreground">
                {isApp ? t('pages.screensDesc') : t('pages.desc')}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {pagesQuery.isFetching && (
              <span className="font-mono text-[10px] text-muted-foreground">
                {t('common.syncing')}
              </span>
            )}
            <RefreshButton onRefresh={onRefresh} />
          </div>
        </div>
      </PageStickyHeader>

      <div className="space-y-4 p-4">
        {/* OpenPanel-style Pages Toolbar: Search on left, Range + Granularity + View on right */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="w-full max-w-xs">
            <Input
              size="sm"
              value={search}
              onChange={setSearch}
              placeholder={isApp ? t('pages.searchScreensPlaceholder') : t('pages.searchPlaceholder')}
              leftIcon={<Search className="size-3.5 text-muted-foreground" />}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Tabs
              value={range}
              onValueChange={(v) => onChangeRange(v as TimeRangeKey)}
              variant="segment"
            >
              <TabsList>
                <TabsTrigger value="24h">{t('range.24h')}</TabsTrigger>
                <TabsTrigger value="7d">{t('range.7d')}</TabsTrigger>
                <TabsTrigger value="30d">{t('range.30d')}</TabsTrigger>
                <TabsTrigger value="90d">{t('range.90d')}</TabsTrigger>
              </TabsList>
            </Tabs>

            <Button
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 text-xs"
              onClick={() => setBucket((b) => (b === 'hour' ? 'day' : 'hour'))}
            >
              <Clock className="size-3.5 text-muted-foreground" />
              {bucket === 'hour' ? t('overview.hourly') : t('overview.daily')}
            </Button>

            <DropdownMenu>
              <DropdownMenuTrigger>
                <Button size="sm" variant="outline" className="h-8 gap-1.5 text-xs">
                  <SlidersHorizontal className="size-3.5 text-muted-foreground" />
                  {t('pages.viewColumns')}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuLabel className="text-[11px] font-medium text-muted-foreground">
                  {t('pages.viewColumns')}
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                {columnOptions.map((opt) => (
                  <DropdownMenuItem
                    key={opt.key}
                    onSelect={() => toggleColumn(opt.key)}
                    className="justify-between text-xs"
                  >
                    <span>{opt.label}</span>
                    {visibleCols[opt.key] && <Check className="size-3.5 text-blue-500" />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {/* Crisp OpenPanel-style Full-Width Pages Table */}
        <div className="overflow-hidden rounded-2xl border border-border/80 bg-card">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] border-collapse text-left">
              <thead>
                <tr className="border-b border-border/70 bg-muted/20">
                  <th className="py-3 pl-4 pr-3 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    {isApp ? t('pages.col.screen') : t('pages.col.page')}
                  </th>
                  {visibleCols.trend && (
                    <th className="w-[164px] px-3 py-3 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                      {t('pages.col.trend')}
                    </th>
                  )}
                  {visibleCols.views && (
                    <th className="w-[104px] px-3 py-3 text-right">
                      <SortableHeader
                        label={isApp ? t('pages.col.screenViews') : t('pages.col.views')}
                        active={sortBy === 'views'}
                        dir={sortDir}
                        onClick={() => handleSort('views')}
                      />
                    </th>
                  )}
                  {visibleCols.sessions && (
                    <th className="w-[144px] px-3 py-3 text-right">
                      <SortableHeader
                        label={t('pages.col.sessions')}
                        active={sortBy === 'sessions'}
                        dir={sortDir}
                        onClick={() => handleSort('sessions')}
                      />
                    </th>
                  )}
                  {visibleCols.bounce && (
                    <th className="w-[104px] px-3 py-3 text-right">
                      <SortableHeader
                        label={t('pages.col.bounce')}
                        active={sortBy === 'bounce_rate'}
                        dir={sortDir}
                        onClick={() => handleSort('bounce_rate')}
                      />
                    </th>
                  )}
                  {visibleCols.duration && (
                    <th className="w-[116px] py-3 pl-3 pr-4 text-right">
                      <SortableHeader
                        label={t('pages.col.duration')}
                        active={sortBy === 'avg_duration_ms'}
                        dir={sortDir}
                        onClick={() => handleSort('avg_duration_ms')}
                      />
                    </th>
                  )}
                  {visibleCols.entries && (
                    <th className="w-[108px] px-3 py-3 text-right">
                      <SortableHeader
                        label={t('pages.col.entries')}
                        active={sortBy === 'entries'}
                        dir={sortDir}
                        onClick={() => handleSort('entries')}
                      />
                    </th>
                  )}
                  {visibleCols.exits && (
                    <th className="w-[108px] py-3 pl-3 pr-4 text-right">
                      <SortableHeader
                        label={t('pages.col.exits')}
                        active={sortBy === 'exits'}
                        dir={sortDir}
                        onClick={() => handleSort('exits')}
                      />
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-border/55">
                {isLoading ? (
                  <tr>
                    <td colSpan={8} className="py-12 text-center font-mono text-xs text-muted-foreground">
                      {t('common.loading')}
                    </td>
                  </tr>
                ) : rows.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-12 text-center text-xs text-muted-foreground">
                      {isApp ? t('pages.noScreens') : t('pages.noViews')}
                    </td>
                  </tr>
                ) : (
                  rows.map((row) => {
                    const deltaPct = computeDeltaPct(row.sessions, row.prev_sessions);
                    const displayTitle = row.title?.trim() || fallbackTitleFromPath(row.path, projectDomain);
                    const sparkValues = trendByPath.get(row.path) ?? [];
                    return (
                      <tr
                        key={row.path}
                        className="transition-colors hover:bg-muted/25"
                      >
                        <td className="max-w-[380px] py-3 pl-4 pr-3">
                          <div className="flex items-center gap-3">
                            <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/30">
                              <PageRowIcon projectDomain={projectDomain} />
                            </span>
                            <div className="min-w-0">
                              <div className="truncate text-[13px] font-medium leading-snug text-foreground">
                                {displayTitle}
                              </div>
                              <div className="truncate font-mono text-[11.5px] leading-snug text-muted-foreground">
                                {row.path}
                              </div>
                            </div>
                          </div>
                        </td>
                        {visibleCols.trend && (
                          <td className="px-3 py-3">
                            <PageMiniTrendBars values={sparkValues} deltaPct={deltaPct} />
                          </td>
                        )}
                        {visibleCols.views && (
                          <td className="px-3 py-3 text-right font-mono text-[13px] text-foreground tabular-nums">
                            {row.views.toLocaleString()}
                          </td>
                        )}
                        {visibleCols.sessions && (
                          <td className="px-3 py-3 text-right font-mono text-[13px] tabular-nums">
                            <div className="inline-flex items-baseline justify-end gap-1.5">
                              <span className="font-medium text-foreground">
                                {row.sessions.toLocaleString()}
                              </span>
                              {deltaPct !== null && deltaPct !== 0 && (
                                <span
                                  className={cn(
                                    'text-[11px] font-medium tabular-nums',
                                    deltaPct > 0
                                      ? 'text-emerald-600 dark:text-emerald-400'
                                      : 'text-rose-600 dark:text-rose-400',
                                  )}
                                >
                                  {deltaPct > 0 ? `+${deltaPct.toFixed(1)}%` : `${deltaPct.toFixed(1)}%`}
                                </span>
                              )}
                            </div>
                          </td>
                        )}
                        {visibleCols.bounce && (
                          <td className="px-3 py-3 text-right font-mono text-[13px] text-foreground tabular-nums">
                            {Math.round(row.bounce_rate)}%
                          </td>
                        )}
                        {visibleCols.duration && (
                          <td className="py-3 pl-3 pr-4 text-right font-mono text-[13px] text-foreground tabular-nums">
                            {formatDurationShort(row.avg_duration_ms)}
                          </td>
                        )}
                        {visibleCols.entries && (
                          <td className="px-3 py-3 text-right font-mono text-[13px] text-muted-foreground tabular-nums">
                            {row.entries.toLocaleString()}
                          </td>
                        )}
                        {visibleCols.exits && (
                          <td className="py-3 pl-3 pr-4 text-right font-mono text-[13px] text-muted-foreground tabular-nums">
                            {row.exits.toLocaleString()}
                          </td>
                        )}
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
