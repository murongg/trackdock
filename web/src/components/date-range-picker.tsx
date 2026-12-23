import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarDays,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  CornerDownLeft,
} from 'lucide-react';
import { AnimatedBadge } from '@/components/motion/animated-badge';
import { Button } from '@/components/motion/button/base';
import {
  DateRangePicker as BeDateRangePicker,
  DateRangePickerCalendar,
  DateRangePickerContent,
  DateRangePickerFooter,
  DateRangePickerGrid,
  DateRangePickerHeader,
  DateRangePickerSummary,
  DateRangePickerTrigger,
  type DateRange as BeDateRange,
} from '@/components/motion/date-range-picker';
import { useDateRangePickerContext } from '@/components/motion/date-range-picker/context';
import { Input } from '@/components/motion/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { BeSelect } from '@/components/openpanel-layout';
import { useAppI18n, type TranslateFn } from '@/lib/app-i18n';
import {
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
  projectDate,
  projectDayStart,
  stepTimeRange,
  type RollingUnit,
  type TimeBucketKey,
  type TimeRangeKey,
  type TimeRangePreset,
} from '@/lib/date-range';
import { useProjectTimezone } from '@/lib/timezone';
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
  locale: string,
  timezone: string,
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
  return formatResolvedWindow(range, locale, Date.now(), timezone);
}

export function formatBucketOptionLabel(bucket: TimeBucketKey, t: TranslateFn): string {
  return t(BUCKET_LABEL_KEYS[bucket]);
}

function resolveCalendarRange(range: TimeRangeKey, timezone: string): Required<BeDateRange> {
  const { start_ms, end_ms } = buildDateRange(range, Date.now(), timezone);
  return { from: projectDate(start_ms, timezone), to: projectDate(end_ms - 1, timezone) };
}

/**
 * Syncs the internal beUI calendar month (and closes any leftover month/year picker view)
 * to the active range whenever the popover transitions from closed to open.
 *
 * Why: `@beui/date-range-picker` initializes `requestedMonth` once via `useState`, so
 * picking historical presets like "Last month" / "Last year" or stepping `<` / `>` would
 * otherwise reopen the calendar still showing the previous month.
 */
function CalendarMonthSync({
  open,
  targetIso,
}: {
  open: boolean;
  targetIso: string | undefined;
}) {
  const { goToMonth } = useDateRangePickerContext('CalendarMonthSync');
  const wasOpen = useRef(false);
  const goToMonthRef = useRef(goToMonth);
  goToMonthRef.current = goToMonth;

  useEffect(() => {
    if (open && !wasOpen.current && targetIso) {
      goToMonthRef.current(`${targetIso.slice(0, 7)}-01`);
    }
    wasOpen.current = open;
  }, [open, targetIso]);

  return null;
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

/**
 * Trackdock DateRangePicker composed on top of official `@beui/date-range-picker` primitives
 * (`MorphPopover`, `DateRangePickerCalendar`, `Header`, `Grid`, `Summary`, `Footer`),
 * extended with `< / >` period stepping, 16 analytics presets, and multi-unit custom rolling windows.
 */
export function DateRangePicker({
  value,
  onChange,
  showSteppers = true,
  align = 'start',
  className,
}: DateRangePickerProps) {
  const { t, locale } = useAppI18n();
  const timezone = useProjectTimezone();
  const [open, setOpen] = useState(false);
  const [mobileTab, setMobileTab] = useState<'presets' | 'calendar'>('presets');

  const parsed = useMemo(() => parseTimeRangeKey(value), [value]);
  const live = isLiveRollingRange(value);
  const canStepForward = canStepTimeRangeForward(value, Date.now(), timezone);
  const triggerLabel = useMemo(
    () => formatTimeRangeLabel(value, t, locale, timezone),
    [value, t, locale, timezone],
  );

  const todayIso = useMemo(() => projectDate(Date.now(), timezone), [open, timezone]);
  const resolvedCalendar = useMemo(() => resolveCalendarRange(value, timezone), [value, open, timezone]);
  const [draftRange, setDraftRange] = useState<BeDateRange | null>(resolvedCalendar);
  const [calendarDirty, setCalendarDirty] = useState(false);

  // Custom rolling draft state
  const [rollingAmount, setRollingAmount] = useState('14');
  const [rollingUnit, setRollingUnit] = useState<RollingUnit>('d');

  // Re-sync draft calendar & rolling values every time the popover opens.
  useEffect(() => {
    if (!open) return;
    setDraftRange(resolvedCalendar);
    setCalendarDirty(false);
    if (parsed.kind === 'rolling') {
      setRollingAmount(String(parsed.amount));
      setRollingUnit(parsed.unit);
    }
  }, [open, resolvedCalendar, parsed]);

  // Enforce the backend 366-day max span while selecting the second endpoint in the beUI grid.
  const isDateDisabled = useMemo(() => {
    if (!draftRange || draftRange.to) return undefined;
    const anchorMs = Date.parse(draftRange.from);
    const maxOffsetMs = 365 * 86_400_000;
    return (isoDate: string) =>
      Math.abs(Date.parse(isoDate) - anchorMs) > maxOffsetMs;
  }, [draftRange]);

  const beuiLabels = useMemo(
    () => ({
      startDate: t('range.calendar.start'),
      endDate: t('range.calendar.end'),
      selectEnd: t('range.calendar.pickEnd'),
      chooseMonth: t('range.calendar.selectMonth'),
    }),
    [t],
  );

  const handleCalendarChange = (next: BeDateRange | null) => {
    setDraftRange(next);
    setCalendarDirty(true);
  };

  const applyCalendarRange = () => {
    if (!draftRange) return;
    const fromIso = draftRange.from;
    const toIso = draftRange.to ?? draftRange.from;
    const startMs = projectDayStart(fromIso, timezone);
    const endMs = projectDayStart(toIso, timezone, 1);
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

  const headerPreview = useMemo(() => {
    if (calendarDirty && draftRange) {
      const startMs = projectDayStart(draftRange.from, timezone);
      const endMs = projectDayStart(draftRange.to ?? draftRange.from, timezone, 1);
      return {
        text: formatResolvedWindow(makeCustomRangeKey(startMs, endMs), locale, Date.now(), timezone),
        span: formatSpanBadge(startMs, endMs),
        isLive: false,
      };
    }
    const resolved = buildDateRange(value, Date.now(), timezone);
    return {
      text: formatResolvedWindow(value, locale, Date.now(), timezone),
      span: formatSpanBadge(resolved.start_ms, resolved.end_ms),
      isLive: live,
    };
  }, [calendarDirty, draftRange, value, locale, live, timezone]);

  const calendarSection = (
    <DateRangePickerCalendar className="w-full rounded-none border-0 bg-transparent p-3.5">
      <DateRangePickerSummary className="mb-2.5 rounded-xl px-3 py-1.5" />
      <DateRangePickerHeader />
      <DateRangePickerGrid />
      <DateRangePickerFooter className="mt-3 flex items-center justify-between gap-2 pt-2.5">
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
            disabled={!draftRange}
            onClick={applyCalendarRange}
          >
            {t('range.calendar.apply')}
          </Button>
        </div>
      </DateRangePickerFooter>
    </DateRangePickerCalendar>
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
              type="text"
              inputMode="numeric"
              value={rollingAmount}
              onChange={(raw) => setRollingAmount(raw.replace(/\D+/g, '').slice(0, 4))}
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
            <TabsList className="grid h-7 w-full grid-cols-3 items-center border border-border/75 bg-muted/40 p-0.5">
              <TabsTrigger value="m" className="flex h-[22px] w-full whitespace-nowrap px-1.5 py-0 text-[11px] leading-none">
                {t('range.rolling.unit.m')}
              </TabsTrigger>
              <TabsTrigger value="h" className="flex h-[22px] w-full whitespace-nowrap px-1.5 py-0 text-[11px] leading-none">
                {t('range.rolling.unit.h')}
              </TabsTrigger>
              <TabsTrigger value="d" className="flex h-[22px] w-full whitespace-nowrap px-1.5 py-0 text-[11px] leading-none">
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
      className={cn(
        'inline-flex h-8 max-w-full items-center gap-0.5 rounded-full border border-border/80 bg-card p-0.5 text-xs transition-colors focus-within:border-border-strong',
        open && 'border-border-strong',
        className,
      )}
    >
      {showSteppers && (
        <button
          type="button"
          onClick={() => onChange(stepTimeRange(value, -1, Date.now(), timezone))}
          title={t('range.step.prev')}
          aria-label={t('range.step.prev')}
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus:outline-none focus-visible:bg-muted/70 focus-visible:text-foreground"
        >
          <ChevronLeft className="size-3.5" />
        </button>
      )}

      <BeDateRangePicker
        open={open}
        onOpenChange={setOpen}
        value={draftRange}
        onValueChange={handleCalendarChange}
        today={todayIso}
        max={todayIso}
        isDateDisabled={isDateDisabled}
        locale={locale}
        labels={beuiLabels}
        label={triggerLabel}
      >
        <CalendarMonthSync open={open} targetIso={resolvedCalendar.to} />
        <DateRangePickerTrigger
          aria-label={triggerLabel}
          className={cn(
            'h-7 border-0 bg-transparent px-2 text-xs font-medium shadow-none hover:bg-muted/70 focus-visible:ring-0',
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
        </DateRangePickerTrigger>

        <DateRangePickerContent
          align={align === 'end' ? 'end' : 'start'}
          autoFocus={false}
          className="w-[min(94vw,644px)] overflow-hidden rounded-2xl border border-border/80 bg-popover p-0 text-popover-foreground shadow-2xl"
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
            <span className="truncate text-[11px] text-muted-foreground">{timezone}</span>

            {/* Mobile tab switch */}
            <div className="sm:hidden">
              <Tabs
                value={mobileTab}
                onValueChange={(v) => setMobileTab(v as 'presets' | 'calendar')}
                variant="segment"
              >
                <TabsList className="h-7 items-center border border-border/75 bg-muted/40 p-0.5">
                  <TabsTrigger
                    value="presets"
                    className="flex h-[22px] whitespace-nowrap px-2.5 py-0 text-[11px] leading-none"
                  >
                    {t('range.tab.presets')}
                  </TabsTrigger>
                  <TabsTrigger
                    value="calendar"
                    className="flex h-[22px] whitespace-nowrap px-2.5 py-0 text-[11px] leading-none"
                  >
                    {t('range.tab.calendar')}
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </div>
          </div>

          {/* Desktop: Official beUI Calendar on Left + Grouped Presets & Rolling Builder on Right */}
          <div className="hidden sm:grid sm:grid-cols-[316px_1fr] sm:divide-x sm:divide-border/75">
            {calendarSection}
            {presetsSection}
          </div>

          {/* Mobile: Tabbed Presets / Calendar */}
          <div className="sm:hidden">
            {mobileTab === 'presets' ? presetsSection : calendarSection}
          </div>
        </DateRangePickerContent>
      </BeDateRangePicker>

      {showSteppers && (
        <button
          type="button"
          disabled={!canStepForward}
          onClick={() => onChange(stepTimeRange(value, 1, Date.now(), timezone))}
          title={t('range.step.next')}
          aria-label={t('range.step.next')}
          className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground focus:outline-none focus-visible:bg-muted/70 focus-visible:text-foreground disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent"
        >
          <ChevronRight className="size-3.5" />
        </button>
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
  const timezone = useProjectTimezone();
  const allowed = useMemo(() => getAllowedBuckets(range, Date.now(), timezone), [range, timezone]);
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
  const timezone = useProjectTimezone();
  const allowed = useMemo(() => getAllowedBuckets(range, Date.now(), timezone), [range, timezone]);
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
        contentClassName="left-auto w-max min-w-full [&_[role=option]]:px-2 [&_[role=option]]:text-xs"
      />
    </div>
  );
}
