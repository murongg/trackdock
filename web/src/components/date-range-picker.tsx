import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  CornerDownLeft,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { AnimatedBadge } from '@/components/motion/animated-badge';
import { Button } from '@/components/motion/button/base';
import { placeVertical } from '@/components/motion/dropdown-menu/placement';
import { Input } from '@/components/motion/input';
import { usePopoverPortalPosition } from '@/components/motion/popover-position';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { BeSelect } from '@/components/openpanel-layout';
import { useAppI18n, type TranslateFn } from '@/lib/app-i18n';
import {
  MAX_DATE_RANGE_SPAN_MS,
  MAX_ROLLING_DAYS,
  MAX_ROLLING_HOURS,
  MAX_ROLLING_MINUTES,
  buildDateRange,
  canStepTimeRangeForward,
  formatResolvedWindow,
  formatSpanBadge,
  getAllowedBuckets,
  isLiveRollingRange,
  makeCustomRangeKey,
  makeRollingRangeKey,
  parseTimeRangeKey,
  stepTimeRange,
  type RollingUnit,
  type TimeBucketKey,
  type TimeRangeKey,
  type TimeRangePreset,
} from '@/lib/date-range';
import { SPRING_PANEL } from '@/lib/ease';
import { useDismiss } from '@/lib/hooks/use-dismiss';
import { cn } from '@/lib/utils';
import type { MessageKey } from '@/locales';

const PRESET_LABEL_KEYS: Record<TimeRangePreset, MessageKey> = {
  '30m': 'range.30m',
  '1h': 'range.1h',
  '24h': 'range.24h',
  today: 'range.today',
  yesterday: 'range.yesterday',
  '7d': 'range.7d',
  '14d': 'range.14d',
  '30d': 'range.30d',
  '90d': 'range.90d',
  '6m': 'range.6m',
  '12m': 'range.12m',
  wtd: 'range.wtd',
  mtd: 'range.mtd',
  last_month: 'range.lastMonth',
  ytd: 'range.ytd',
  last_year: 'range.lastYear',
};

const BUCKET_LABEL_KEYS: Record<TimeBucketKey, MessageKey> = {
  minute: 'granularity.minute',
  hour: 'granularity.hour',
  day: 'granularity.day',
  week: 'granularity.week',
  month: 'granularity.month',
};

const PRESET_GROUPS: ReadonlyArray<{
  id: 'recent' | 'rolling' | 'calendar';
  labelKey: MessageKey;
  gridClass: string;
  items: readonly TimeRangePreset[];
}> = [
  {
    id: 'recent',
    labelKey: 'range.group.recent',
    gridClass: 'grid-cols-3',
    items: ['30m', '1h', '24h', 'today', 'yesterday'],
  },
  {
    id: 'rolling',
    labelKey: 'range.group.rolling',
    gridClass: 'grid-cols-3',
    items: ['7d', '14d', '30d', '90d', '6m', '12m'],
  },
  {
    id: 'calendar',
    labelKey: 'range.group.calendar',
    gridClass: 'grid-cols-2',
    items: ['wtd', 'mtd', 'last_month', 'ytd', 'last_year'],
  },
];

export function formatTimeRangeLabel(
  range: TimeRangeKey,
  t: TranslateFn,
  locale: string = 'en',
): string {
  const parsed = parseTimeRangeKey(range);
  if (parsed.kind === 'preset') {
    return t(PRESET_LABEL_KEYS[parsed.preset]);
  }
  if (parsed.kind === 'rolling') {
    const key: MessageKey =
      parsed.unit === 'm'
        ? 'range.rolling.display.m'
        : parsed.unit === 'h'
          ? 'range.rolling.display.h'
          : 'range.rolling.display.d';
    return t(key, { n: parsed.amount });
  }
  return formatResolvedWindow(range, locale);
}

export function formatBucketOptionLabel(bucket: TimeBucketKey, t: TranslateFn): string {
  return t(BUCKET_LABEL_KEYS[bucket]);
}

interface DayCell {
  date: Date;
  dayStartMs: number;
  inCurrentMonth: boolean;
  isToday: boolean;
  disabled: boolean;
}

function startOfDayLocal(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}

function endOfDayExclusiveLocal(dayStartMs: number): number {
  const d = new Date(dayStartMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0).getTime();
}

function buildMonthGrid(year: number, month: number, todayStartMs: number): DayCell[] {
  const firstOfMonth = new Date(year, month, 1);
  // Monday-first grid matches international analytics conventions cleanly.
  const firstWeekday = (firstOfMonth.getDay() + 6) % 7;
  const gridStart = new Date(year, month, 1 - firstWeekday);
  const cells: DayCell[] = [];
  for (let i = 0; i < 42; i++) {
    const cellDate = new Date(
      gridStart.getFullYear(),
      gridStart.getMonth(),
      gridStart.getDate() + i,
    );
    const dayStartMs = startOfDayLocal(cellDate);
    cells.push({
      date: cellDate,
      dayStartMs,
      inCurrentMonth: cellDate.getMonth() === month,
      isToday: dayStartMs === todayStartMs,
      disabled: dayStartMs > todayStartMs,
    });
  }
  return cells;
}

function resolveInitialDraftDays(range: TimeRangeKey): { startDayMs: number; endDayMs: number } {
  const { start_ms, end_ms } = buildDateRange(range);
  const startDayMs = startOfDayLocal(new Date(start_ms));
  const endDate = new Date(end_ms);
  const isEndMidnight =
    endDate.getHours() === 0 &&
    endDate.getMinutes() === 0 &&
    endDate.getSeconds() === 0 &&
    endDate.getMilliseconds() === 0 &&
    end_ms > start_ms;
  const endDayMs = startOfDayLocal(new Date(isEndMidnight ? end_ms - 1 : end_ms));
  return {
    startDayMs,
    endDayMs: Math.max(startDayMs, endDayMs),
  };
}

export interface DateRangePickerProps {
  value: TimeRangeKey;
  onChange: (next: TimeRangeKey) => void;
  /** Render compact `<` / `>` period-stepping arrows flanking the trigger. Default: true */
  showSteppers?: boolean;
  /** Preferred horizontal alignment of the popover relative to the trigger. */
  align?: 'start' | 'center' | 'end';
  className?: string;
}

export function DateRangePicker({
  value,
  onChange,
  showSteppers = true,
  align = 'start',
  className,
}: DateRangePickerProps) {
  const { t, locale } = useAppI18n();
  const reduce = useReducedMotion() ?? false;
  const [open, setOpen] = useState(false);
  const [mobileTab, setMobileTab] = useState<'presets' | 'calendar'>('presets');

  const triggerWrapRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  const parsed = useMemo(() => parseTimeRangeKey(value), [value]);
  const live = isLiveRollingRange(value);
  const canStepForward = canStepTimeRangeForward(value);
  const triggerLabel = useMemo(
    () => formatTimeRangeLabel(value, t, locale),
    [value, t, locale],
  );

  // Calendar interactive draft state
  const todayStartMs = useMemo(() => startOfDayLocal(new Date()), [open]);
  const [viewYear, setViewYear] = useState(() => new Date().getFullYear());
  const [viewMonth, setViewMonth] = useState(() => new Date().getMonth());
  const [pickingMonthGrid, setPickingMonthGrid] = useState(false);
  const [draftStartMs, setDraftStartMs] = useState<number | null>(null);
  const [draftEndMs, setDraftEndMs] = useState<number | null>(null);
  const [hoverDayMs, setHoverDayMs] = useState<number | null>(null);
  const [calendarDirty, setCalendarDirty] = useState(false);

  // Custom rolling draft state
  const [rollingAmount, setRollingAmount] = useState('14');
  const [rollingUnit, setRollingUnit] = useState<RollingUnit>('d');

  // Re-sync draft calendar and rolling controls each time the popover opens.
  useEffect(() => {
    if (!open) return;
    const { startDayMs, endDayMs } = resolveInitialDraftDays(value);
    setDraftStartMs(startDayMs);
    setDraftEndMs(endDayMs);
    setHoverDayMs(null);
    setCalendarDirty(false);
    setPickingMonthGrid(false);
    const focusDate = new Date(endDayMs);
    setViewYear(focusDate.getFullYear());
    setViewMonth(focusDate.getMonth());
    if (parsed.kind === 'rolling') {
      setRollingAmount(String(parsed.amount));
      setRollingUnit(parsed.unit);
    }
  }, [open, value, parsed]);

  const close = useCallback(() => setOpen(false), []);

  useDismiss(open, close, panelRef, {
    ignore: (target) => Boolean(triggerWrapRef.current?.contains(target)),
  });

  const portalLayout = usePopoverPortalPosition(triggerWrapRef, panelRef, open);
  const placement = useMemo(() => {
    if (!portalLayout) return null;
    return placeVertical(
      portalLayout.trigger,
      portalLayout.content,
      'bottom',
      align,
      6,
    );
  }, [portalLayout, align]);

  // Keep panel measured on open before first animation frame.
  const [mounted, setMounted] = useState(false);
  useLayoutEffect(() => setMounted(true), []);

  const weekdayLabels = useMemo(() => {
    // 2026-01-05 is a Monday; iterate Mon..Sun using the active locale.
    const fmt = new Intl.DateTimeFormat(locale, { weekday: 'short' });
    return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2026, 0, 5 + i)));
  }, [locale]);

  const monthNames = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(locale, { month: 'short' });
    return Array.from({ length: 12 }, (_, m) => fmt.format(new Date(2026, m, 1)));
  }, [locale]);

  const viewMonthTitle = useMemo(() => {
    return new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' }).format(
      new Date(viewYear, viewMonth, 1),
    );
  }, [locale, viewYear, viewMonth]);

  const calendarCells = useMemo(
    () => buildMonthGrid(viewYear, viewMonth, todayStartMs),
    [viewYear, viewMonth, todayStartMs],
  );

  const currentYear = new Date(todayStartMs).getFullYear();
  const currentMonth = new Date(todayStartMs).getMonth();
  const canGoNextMonth =
    viewYear < currentYear || (viewYear === currentYear && viewMonth < currentMonth);

  const shiftMonth = (delta: -1 | 1) => {
    if (delta === 1 && !canGoNextMonth) return;
    const next = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(next.getFullYear());
    setViewMonth(next.getMonth());
  };

  // Effective preview range (either committed selection or active hover preview).
  const previewBounds = useMemo(() => {
    if (draftStartMs === null) return null;
    if (draftEndMs !== null) {
      return { start: draftStartMs, end: draftEndMs };
    }
    if (hoverDayMs !== null) {
      return hoverDayMs >= draftStartMs
        ? { start: draftStartMs, end: hoverDayMs }
        : { start: hoverDayMs, end: draftStartMs };
    }
    return { start: draftStartMs, end: draftStartMs };
  }, [draftStartMs, draftEndMs, hoverDayMs]);

  const handleDayClick = (cell: DayCell) => {
    if (cell.disabled) return;
    setCalendarDirty(true);
    // Start a fresh selection if none exists or if both endpoints were already chosen.
    if (draftStartMs === null || draftEndMs !== null) {
      setDraftStartMs(cell.dayStartMs);
      setDraftEndMs(null);
      return;
    }
    const start = Math.min(draftStartMs, cell.dayStartMs);
    const end = Math.max(draftStartMs, cell.dayStartMs);
    // Enforce backend 366-day max span while keeping the newly clicked date visible.
    const maxDaysSpanMs = MAX_DATE_RANGE_SPAN_MS - 86_400_000;
    if (end - start > maxDaysSpanMs) {
      setDraftStartMs(end - maxDaysSpanMs);
      setDraftEndMs(end);
    } else {
      setDraftStartMs(start);
      setDraftEndMs(end);
    }
  };

  const applyCalendarRange = () => {
    if (draftStartMs === null) return;
    const endDay = draftEndMs ?? draftStartMs;
    const startMs = Math.min(draftStartMs, endDay);
    const endMs = endOfDayExclusiveLocal(Math.max(draftStartMs, endDay));
    onChange(makeCustomRangeKey(startMs, endMs));
    setOpen(false);
  };

  const handleSelectPreset = (preset: TimeRangePreset) => {
    onChange(preset);
    setOpen(false);
  };

  const rollingMax =
    rollingUnit === 'm'
      ? MAX_ROLLING_MINUTES
      : rollingUnit === 'h'
        ? MAX_ROLLING_HOURS
        : MAX_ROLLING_DAYS;

  const parsedRollingNum = Number(rollingAmount);
  const canApplyRolling = Number.isFinite(parsedRollingNum) && parsedRollingNum >= 1;

  const applyRollingRange = () => {
    if (!canApplyRolling) return;
    onChange(makeRollingRangeKey(parsedRollingNum, rollingUnit));
    setOpen(false);
  };

  const formatShortDate = (ms: number | null) => {
    if (ms === null) return '—';
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(new Date(ms));
  };

  // Header preview reflects either the in-progress calendar draft or the active range.
  const headerPreview = useMemo(() => {
    if (calendarDirty && previewBounds) {
      const startMs = previewBounds.start;
      const endMs = endOfDayExclusiveLocal(previewBounds.end);
      return {
        text: formatResolvedWindow(makeCustomRangeKey(startMs, endMs), locale),
        span: formatSpanBadge(startMs, endMs),
        isLive: false,
      };
    }
    const resolved = buildDateRange(value);
    return {
      text: formatResolvedWindow(value, locale),
      span: formatSpanBadge(resolved.start_ms, resolved.end_ms),
      isLive: live,
    };
  }, [calendarDirty, previewBounds, value, locale, live]);

  const calendarSection = (
    <div className="flex flex-col justify-between p-3.5">
      <div className="space-y-3">
        {/* Start / End endpoint pills */}
        <div className="grid grid-cols-2 gap-1.5">
          <div
            className={cn(
              'rounded-xl border px-2.5 py-1.5 transition-colors',
              draftStartMs !== null && draftEndMs === null
                ? 'border-[#93c5fd] bg-[#eff6ff] dark:border-[rgb(59_130_246/0.5)] dark:bg-[rgb(59_130_246/0.12)]'
                : 'border-border/75 bg-muted/20',
            )}
          >
            <div className="text-[10px] font-medium tracking-wider text-muted-foreground uppercase">
              {t('range.calendar.start')}
            </div>
            <div className="mt-0.5 truncate font-mono text-[11px] font-medium text-foreground tabular-nums">
              {formatShortDate(previewBounds?.start ?? draftStartMs)}
            </div>
          </div>
          <div
            className={cn(
              'rounded-xl border px-2.5 py-1.5 transition-colors',
              draftStartMs !== null && draftEndMs === null
                ? 'border-dashed border-[#93c5fd] bg-[#eff6ff]/70 dark:border-[rgb(59_130_246/0.5)] dark:bg-[rgb(59_130_246/0.08)]'
                : 'border-border/75 bg-muted/20',
            )}
          >
            <div className="text-[10px] font-medium tracking-wider text-muted-foreground uppercase">
              {t('range.calendar.end')}
            </div>
            <div className="mt-0.5 truncate font-mono text-[11px] font-medium text-foreground tabular-nums">
              {draftStartMs !== null && draftEndMs === null
                ? hoverDayMs !== null
                  ? formatShortDate(Math.max(draftStartMs, hoverDayMs))
                  : t('range.calendar.pickEnd')
                : formatShortDate(previewBounds?.end ?? draftEndMs)}
            </div>
          </div>
        </div>

        {/* Month header with inline month/year grid toggle */}
        <div className="flex items-center justify-between gap-1">
          <button
            type="button"
            onClick={() =>
              pickingMonthGrid ? setViewYear((y) => y - 1) : shiftMonth(-1)
            }
            aria-label={t('range.step.prev')}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-lg border border-border/75 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          >
            <ChevronLeft className="size-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setPickingMonthGrid((v) => !v)}
            title={t('range.calendar.selectMonth')}
            className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2.5 text-xs font-semibold tracking-tight text-foreground transition-colors hover:bg-muted/60"
          >
            <span>{pickingMonthGrid ? String(viewYear) : viewMonthTitle}</span>
            <ChevronDown
              className={cn(
                'size-3 text-muted-foreground transition-transform',
                pickingMonthGrid && 'rotate-180',
              )}
            />
          </button>

          <button
            type="button"
            disabled={pickingMonthGrid ? viewYear >= currentYear : !canGoNextMonth}
            onClick={() =>
              pickingMonthGrid
                ? setViewYear((y) => Math.min(currentYear, y + 1))
                : shiftMonth(1)
            }
            aria-label={t('range.step.next')}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-lg border border-border/75 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35"
          >
            <ChevronRight className="size-3.5" />
          </button>
        </div>

        {/* Month grid jumper OR 6-week calendar day grid */}
        {pickingMonthGrid ? (
          <div className="grid grid-cols-3 gap-1.5 py-2">
            {monthNames.map((label, mIdx) => {
              const futureMonth =
                viewYear > currentYear ||
                (viewYear === currentYear && mIdx > currentMonth);
              const isSelectedMonth = mIdx === viewMonth;
              return (
                <button
                  key={mIdx}
                  type="button"
                  disabled={futureMonth}
                  onClick={() => {
                    setViewMonth(mIdx);
                    setPickingMonthGrid(false);
                  }}
                  className={cn(
                    'h-9 cursor-pointer rounded-xl border text-xs font-medium transition-colors',
                    isSelectedMonth
                      ? 'border-[#93c5fd] bg-[#eff6ff] text-[#2563eb] dark:border-[rgb(59_130_246/0.5)] dark:bg-[rgb(59_130_246/0.15)] dark:text-[#60a5fa]'
                      : 'border-border/70 bg-muted/20 text-foreground hover:bg-muted/60',
                    futureMonth && 'cursor-not-allowed opacity-35 hover:bg-muted/20',
                  )}
                >
                  {label}
                </button>
              );
            })}
          </div>
        ) : (
          <div>
            <div className="mb-1 grid grid-cols-7 text-center">
              {weekdayLabels.map((wd, idx) => (
                <div
                  key={idx}
                  className="py-1 text-[10px] font-medium text-muted-foreground/80"
                >
                  {wd}
                </div>
              ))}
            </div>
            <div
              className="grid grid-cols-7 gap-y-0.5"
              onMouseLeave={() => setHoverDayMs(null)}
            >
              {calendarCells.map((cell) => {
                const isStart =
                  previewBounds !== null && cell.dayStartMs === previewBounds.start;
                const isEnd =
                  previewBounds !== null && cell.dayStartMs === previewBounds.end;
                const isEndpoint = isStart || isEnd;
                const isBetween =
                  previewBounds !== null &&
                  cell.dayStartMs > previewBounds.start &&
                  cell.dayStartMs < previewBounds.end;
                const isPreviewing = draftStartMs !== null && draftEndMs === null;

                return (
                  <button
                    key={cell.dayStartMs}
                    type="button"
                    disabled={cell.disabled}
                    onMouseEnter={() => {
                      if (!cell.disabled && isPreviewing) {
                        setHoverDayMs(cell.dayStartMs);
                      }
                    }}
                    onClick={() => handleDayClick(cell)}
                    className={cn(
                      'relative mx-auto flex h-7 w-full cursor-pointer items-center justify-center text-[11px] font-mono tabular-nums transition-colors',
                      !cell.inCurrentMonth && !isEndpoint && 'text-muted-foreground/40',
                      cell.inCurrentMonth && !isEndpoint && 'text-foreground/90',
                      cell.disabled && 'cursor-not-allowed opacity-25',
                      isBetween &&
                        (isPreviewing
                          ? 'rounded-none bg-blue-500/12 text-foreground'
                          : 'rounded-none bg-blue-500/18 text-foreground'),
                      isStart && !isEnd && 'rounded-l-lg rounded-r-none',
                      isEnd && !isStart && 'rounded-r-lg rounded-l-none',
                      isStart && isEnd && 'rounded-lg',
                      isEndpoint
                        ? 'bg-foreground font-semibold text-background'
                        : !cell.disabled && !isBetween && 'rounded-lg hover:bg-muted/70',
                      !cell.disabled && isBetween && 'hover:bg-blue-500/25',
                    )}
                  >
                    <span>{cell.date.getDate()}</span>
                    {cell.isToday && !isEndpoint && (
                      <span className="absolute bottom-0.5 size-1 rounded-full bg-emerald-500" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Calendar Footer */}
      <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/70 pt-2.5">
        <span className="text-[10px] text-muted-foreground">
          {t('range.calendar.maxSpanHint')}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-[11px]"
            onClick={() => setOpen(false)}
          >
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            className="h-7 px-2.5 text-[11px]"
            disabled={draftStartMs === null}
            onClick={applyCalendarRange}
          >
            {t('range.calendar.apply')}
          </Button>
        </div>
      </div>
    </div>
  );

  const presetsSection = (
    <div className="flex flex-col justify-between p-3.5">
      <div className="space-y-3">
        {PRESET_GROUPS.map((group) => (
          <div key={group.id}>
            <div className="mb-1.5 text-[10px] font-semibold tracking-wider text-muted-foreground/80 uppercase">
              {t(group.labelKey)}
            </div>
            <div className={cn('grid gap-1', group.gridClass)}>
              {group.items.map((preset) => {
                const active = parsed.kind === 'preset' && parsed.preset === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => handleSelectPreset(preset)}
                    className={cn(
                      'flex h-7 cursor-pointer items-center justify-center rounded-lg border px-2 text-[11px] font-medium transition-colors',
                      // Avoid Tailwind v4 `oklab` alpha `color-mix` on rounded pill borders,
                      // which triggers a Chromium Skia corner-arc green tint artifact in light mode.
                      active
                        ? 'border-[#93c5fd] bg-[#eff6ff] text-[#2563eb] dark:border-[rgb(59_130_246/0.5)] dark:bg-[rgb(59_130_246/0.15)] dark:text-[#60a5fa]'
                        : 'border-border/75 bg-muted/20 text-foreground/85 hover:border-border-strong hover:bg-muted/50 hover:text-foreground',
                    )}
                  >
                    <span className="truncate">{t(PRESET_LABEL_KEYS[preset])}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {/* Multi-unit custom rolling builder (min / hr / days) */}
      <div className="mt-3 space-y-1.5 border-t border-border/70 pt-3">
        <div className="flex items-center justify-between text-[10px] font-semibold tracking-wider text-muted-foreground/80 uppercase">
          <span>{t('range.rolling.label')}</span>
          <span className="font-mono font-normal normal-case tabular-nums opacity-75">
            1–{rollingMax}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="shrink-0 text-[11px] text-muted-foreground">
            {t('range.rolling.last')}
          </span>
          <div className="w-14 shrink-0">
            <Input
              size="xs"
              type="number"
              min={1}
              max={rollingMax}
              value={rollingAmount}
              onChange={setRollingAmount}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  applyRollingRange();
                }
              }}
              aria-label={t('range.rolling.label')}
              classNames={{ input: 'font-mono tabular-nums text-center' }}
            />
          </div>
          <Tabs
            value={rollingUnit}
            onValueChange={(v) => setRollingUnit(v as RollingUnit)}
            variant="segment"
            className="min-w-0 flex-1"
          >
            <TabsList className="grid h-7 w-full grid-cols-3 p-0.5">
              <TabsTrigger value="m" className="h-6 whitespace-nowrap px-1.5 text-[11px]">
                {t('range.rolling.unit.m')}
              </TabsTrigger>
              <TabsTrigger value="h" className="h-6 whitespace-nowrap px-1.5 text-[11px]">
                {t('range.rolling.unit.h')}
              </TabsTrigger>
              <TabsTrigger value="d" className="h-6 whitespace-nowrap px-1.5 text-[11px]">
                {t('range.rolling.unit.d')}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <Button
            size="sm"
            variant="outline"
            className="h-7 shrink-0 px-2 text-[11px]"
            disabled={!canApplyRolling}
            onClick={applyRollingRange}
            title={t('range.rolling.apply')}
          >
            <CornerDownLeft className="size-3" />
          </Button>
        </div>
      </div>
    </div>
  );

  return (
    <div
      ref={triggerWrapRef}
      className={cn(
        'inline-flex h-8 max-w-full items-center gap-0.5 rounded-full border border-border/80 bg-card p-0.5 text-xs transition-colors focus-within:border-border-strong',
        open && 'border-border-strong',
        className,
      )}
    >
      {showSteppers && (
        <button
          type="button"
          onClick={() => onChange(stepTimeRange(value, -1))}
          title={t('range.step.prev')}
          aria-label={t('range.step.prev')}
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus:outline-none focus-visible:bg-muted/70 focus-visible:text-foreground"
        >
          <ChevronLeft className="size-3.5" />
        </button>
      )}

      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={cn(
          'inline-flex h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-full px-2 text-xs font-medium text-foreground transition-colors hover:bg-muted/70 focus:outline-none focus-visible:bg-muted/70',
          open && 'bg-muted/60',
        )}
      >
        <span
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            live ? 'bg-emerald-500' : 'bg-blue-500',
          )}
        />
        <CalendarDays className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="max-w-[190px] truncate tabular-nums">{triggerLabel}</span>
        <ChevronDown
          className={cn(
            'size-3 shrink-0 text-muted-foreground transition-transform',
            open && 'rotate-180',
          )}
        />
      </button>

      {showSteppers && (
        <button
          type="button"
          disabled={!canStepForward}
          onClick={() => onChange(stepTimeRange(value, 1))}
          title={t('range.step.next')}
          aria-label={t('range.step.next')}
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus:outline-none focus-visible:bg-muted/70 focus-visible:text-foreground disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent"
        >
          <ChevronRight className="size-3.5" />
        </button>
      )}

      {mounted &&
        createPortal(
          <AnimatePresence>
            {open && (
              <motion.div
                ref={panelRef}
                role="dialog"
                aria-label={triggerLabel}
                initial={reduce ? false : { opacity: 0, scale: 0.97, y: -4 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={reduce ? { opacity: 0 } : { opacity: 0, scale: 0.97, y: -4 }}
                transition={SPRING_PANEL}
                style={{
                  position: 'fixed',
                  left: placement?.left ?? -9999,
                  top: placement?.top ?? -9999,
                  transformOrigin: placement?.origin ?? 'top left',
                  maxHeight: placement?.maxHeight ? Math.max(320, placement.maxHeight) : undefined,
                  visibility: placement ? 'visible' : 'hidden',
                }}
                className="z-[70] w-[min(94vw,620px)] overflow-y-auto rounded-2xl border border-border/80 bg-popover text-popover-foreground shadow-2xl"
              >
                {/* Top Telemetry Window Bar */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/75 bg-muted/20 px-3.5 py-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <AnimatedBadge
                      status={headerPreview.isLive ? 'success' : 'info'}
                      size="sm"
                      showIcon={false}
                    >
                      {headerPreview.isLive ? t('range.live') : t('range.historical')}
                    </AnimatedBadge>
                    <span className="truncate font-mono text-[11px] font-medium text-foreground tabular-nums">
                      {headerPreview.text}
                    </span>
                    <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">
                      {headerPreview.span}
                    </span>
                  </div>

                  {/* Mobile tab switch */}
                  <div className="sm:hidden">
                    <Tabs
                      value={mobileTab}
                      onValueChange={(v) => setMobileTab(v as 'presets' | 'calendar')}
                      variant="segment"
                    >
                      <TabsList className="h-7 p-0.5">
                        <TabsTrigger value="presets" className="h-6 px-2 text-[11px]">
                          {t('range.tab.presets')}
                        </TabsTrigger>
                        <TabsTrigger value="calendar" className="h-6 px-2 text-[11px]">
                          {t('range.tab.calendar')}
                        </TabsTrigger>
                      </TabsList>
                    </Tabs>
                  </div>
                </div>

                {/* Desktop: Left Calendar + Right Grouped Presets & Rolling Builder */}
                <div className="hidden sm:grid sm:grid-cols-[296px_1fr] sm:divide-x sm:divide-border/75">
                  {calendarSection}
                  {presetsSection}
                </div>

                {/* Mobile: Tabbed Presets / Calendar */}
                <div className="sm:hidden">
                  {mobileTab === 'presets' ? presetsSection : calendarSection}
                </div>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </div>
  );
}

export interface GranularitySelectProps {
  range: TimeRangeKey;
  value: TimeBucketKey;
  onChange: (next: TimeBucketKey) => void;
  className?: string;
}

/**
 * Compact time-bucket selector synchronized with the active date range so only valid
 * granularities (matching backend `DateRange::effective_bucket`) are presented.
 */
export function GranularitySelect({
  range,
  value,
  onChange,
  className,
}: GranularitySelectProps) {
  const { t } = useAppI18n();
  const allowed = useMemo(() => getAllowedBuckets(range), [range]);
  const options = useMemo(
    () =>
      allowed.map((bucket) => ({
        value: bucket,
        label: formatBucketOptionLabel(bucket, t),
      })),
    [allowed, t],
  );

  return (
    <div className={cn('inline-flex items-center', className)}>
      <BeSelect
        value={allowed.includes(value) ? value : allowed[0]}
        onValueChange={(v) => onChange(v as TimeBucketKey)}
        options={options}
        triggerClassName="h-8 gap-1.5 rounded-xl px-2.5 text-xs min-w-[92px]"
      />
    </div>
  );
}

/** Small clock-prefixed granularity pill variant for dense toolbars (e.g. Overview & Pages). */
export function GranularityControl({
  range,
  value,
  onChange,
  className,
}: GranularitySelectProps) {
  const { t } = useAppI18n();
  const allowed = useMemo(() => getAllowedBuckets(range), [range]);
  const options = useMemo(
    () =>
      allowed.map((bucket) => ({
        value: bucket,
        label: formatBucketOptionLabel(bucket, t),
      })),
    [allowed, t],
  );

  return (
    <div
      className={cn(
        'inline-flex h-8 items-center gap-1 rounded-full border border-border/80 bg-card pl-2.5 transition-colors focus-within:border-border-strong',
        className,
      )}
    >
      <Clock className="size-3.5 shrink-0 text-muted-foreground" />
      <BeSelect
        value={allowed.includes(value) ? value : allowed[0]}
        onValueChange={(v) => onChange(v as TimeBucketKey)}
        options={options}
        triggerClassName="h-7 rounded-full border-0 bg-transparent px-1.5 pr-2 text-xs shadow-none focus:outline-none focus-visible:outline-none focus-visible:ring-0"
      />
    </div>
  );
}
