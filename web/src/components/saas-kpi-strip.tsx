import { useMemo, useState, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { DeltaChip } from '@/components/openpanel-layout';
import { cn } from '@/lib/utils';

export interface SaasKpiTile {
  key: string;
  label: string;
  icon?: ReactNode;
  trailing?: ReactNode;
  display: ReactNode;
  previousDisplay?: string | null;
  delta?: number | null;
  inverted?: boolean;
  color: string;
  bars?: number[];
  customVisual?: ReactNode;
  chartable?: boolean;
  onClick?: () => void;
}

/** Downsamples an arbitrary bucket series into `slots` clean visual bars while preserving peaks. */
function bucketize(values: number[], slots: number): number[] {
  if (values.length === 0) return Array(slots).fill(0);
  if (values.length <= slots) {
    const pad = Array(slots - values.length).fill(0);
    return [...pad, ...values];
  }
  const out: number[] = [];
  const step = values.length / slots;
  for (let i = 0; i < slots; i++) {
    const start = Math.floor(i * step);
    const end = Math.max(start + 1, Math.floor((i + 1) * step));
    const slice = values.slice(start, end);
    out.push(slice.reduce((a, b) => a + b, 0) / slice.length);
  }
  return out;
}

/**
 * Rounded pill-in-track mini bar chart: each bar sits inside a soft rounded vertical slot
 * with progressive opacity from left to right and full saturation on the latest period.
 */
export function SaasMiniBarChart({
  values,
  color = '#3b82f6',
  active = false,
  slots = 8,
}: {
  values: number[];
  color?: string;
  active?: boolean;
  slots?: number;
}) {
  const bars = useMemo(() => bucketize(values, slots), [values, slots]);
  const max = Math.max(...bars, 0.01);

  return (
    <div className="mt-3.5 flex h-10 w-full items-end gap-1.5" aria-hidden="true">
      {bars.map((v, i) => {
        const isLast = i === bars.length - 1;
        const pct = v > 0 ? Math.max(22, Math.round((v / max) * 100)) : 12;
        const progress = bars.length > 1 ? i / (bars.length - 1) : 1;
        const opacity =
          v <= 0
            ? 0.12
            : isLast
              ? 1
              : (active ? 0.28 : 0.22) + progress * (active ? 0.45 : 0.36);

        return (
          <div
            key={i}
            className="flex h-full min-w-0 flex-1 items-end overflow-hidden rounded-[6px] bg-foreground/[0.045] dark:bg-white/[0.04]"
          >
            <span
              className="w-full rounded-[6px] transition-all duration-300"
              style={{
                height: `${pct}%`,
                backgroundColor: color,
                opacity,
              }}
            />
          </div>
        );
      })}
    </div>
  );
}

interface SaasKpiStripProps {
  tiles: SaasKpiTile[];
  activeKey: string;
  onSelect: (key: string) => void;
  layoutId?: string;
  columnsClassName?: string;
  fromPrefix?: string;
}

export function SaasKpiStrip({
  tiles,
  activeKey,
  onSelect,
  layoutId = 'saas-kpi-active-ring',
  columnsClassName = 'grid-cols-2 lg:grid-cols-4',
  fromPrefix = 'from',
}: SaasKpiStripProps) {
  return (
    <div className={cn('grid gap-2.5', columnsClassName)}>
      {tiles.map((tile) => {
        const selected = activeKey === tile.key;
        const interactive = Boolean(tile.onClick) || tile.chartable !== false;
        return (
          <button
            key={tile.key}
            type="button"
            disabled={!interactive}
            onClick={() => {
              if (tile.onClick) tile.onClick();
              else if (tile.chartable !== false) onSelect(tile.key);
            }}
            className={cn(
              'group relative flex flex-col justify-between rounded-2xl border bg-card p-4 text-left transition-all duration-200',
              interactive ? 'cursor-pointer' : 'cursor-default',
              selected
                ? 'border-transparent shadow-sm'
                : interactive
                  ? 'border-border/80 hover:border-border-strong'
                  : 'border-border/80',
            )}
          >
            {selected && (
              <motion.span
                layoutId={layoutId}
                transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
                className="pointer-events-none absolute inset-0 rounded-2xl border-[1.5px]"
                style={{
                  borderColor: tile.color,
                  boxShadow: `0 0 0 1px ${tile.color}30, 0 10px 26px -16px ${tile.color}80`,
                }}
              />
            )}

            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-xs font-medium text-muted-foreground group-hover:text-foreground/90">
                {tile.icon}
                <span className="truncate">{tile.label}</span>
              </span>
              {tile.trailing !== undefined ? (
                tile.trailing
              ) : (
                <DeltaChip deltaPct={tile.delta ?? null} inverted={tile.inverted} />
              )}
            </div>

            <div className="mt-2.5">
              <div className="font-mono text-[24px] leading-tight font-semibold tracking-tight text-foreground tabular-nums">
                {tile.display}
              </div>
              <div className="mt-0.5 h-4 truncate font-mono text-[11px] text-muted-foreground/80 tabular-nums">
                {tile.previousDisplay ? `${fromPrefix} ${tile.previousDisplay}` : ''}
              </div>
            </div>

            {tile.customVisual ?? (
              <SaasMiniBarChart
                values={tile.bars ?? []}
                color={tile.color}
                active={selected}
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

export interface SaasPillBarStatsLabels {
  high: string;
  low: string;
  average: string;
  latest: string;
}

interface SaasPillBarChartProps {
  categories: string[];
  values: number[];
  color: string;
  formatValue: (value: number) => string;
  statsLabels: SaasPillBarStatsLabels;
}

/**
 * Large rounded pill-in-track bar chart with hover inspection and a 4-card High/Low/Avg/Latest
 * summary footer, modeled on modern rounded SaaS telemetry cards.
 */
export function SaasPillBarChart({
  categories,
  values,
  color,
  formatValue,
  statsLabels,
}: SaasPillBarChartProps) {
  // Keep at most 14 readable pill columns by slicing the most recent buckets.
  const { cols, maxVal, stats } = useMemo(() => {
    const len = Math.min(categories.length, values.length);
    const start = Math.max(0, len - 14);
    const items = Array.from({ length: Math.max(len - start, 0) }, (_, i) => ({
      label: categories[start + i] ?? '—',
      value: values[start + i] ?? 0,
    }));
    if (items.length === 0) {
      items.push({ label: '—', value: 0 });
    }
    let high = items[0];
    let low = items[0];
    let sum = 0;
    for (const item of items) {
      if (item.value >= high.value) high = item;
      if (item.value <= low.value) low = item;
      sum += item.value;
    }
    const avg = items.length > 0 ? sum / items.length : 0;
    const latest = items[items.length - 1];
    const prev = items.length >= 2 ? items[items.length - 2] : null;
    const delta = prev ? latest.value - prev.value : latest.value;
    return {
      cols: items,
      maxVal: Math.max(...items.map((c) => c.value), 0.01),
      stats: { high, low, avg, latest, delta },
    };
  }, [categories, values]);

  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const activeIdx = hoveredIdx !== null && hoveredIdx < cols.length ? hoveredIdx : cols.length - 1;
  const activeCol = cols[activeIdx];
  const prevCol = activeIdx > 0 ? cols[activeIdx - 1] : null;

  return (
    <div className="space-y-4">
      {/* Focused bucket comparison pills */}
      <div className="flex flex-wrap items-center justify-end gap-2 font-mono text-[11px] tabular-nums">
        {activeCol && (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-muted/40 px-2.5 py-1 text-foreground">
            <span className="size-1.5 rounded-full" style={{ backgroundColor: color }} />
            <span className="text-muted-foreground">{activeCol.label}</span>
            <span className="font-semibold">{formatValue(activeCol.value)}</span>
          </span>
        )}
        {prevCol && (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-muted/20 px-2.5 py-1 text-muted-foreground">
            <span>{prevCol.label}</span>
            <span>{formatValue(prevCol.value)}</span>
          </span>
        )}
      </div>

      {/* Rounded pill-in-track columns */}
      <div
        className="grid gap-2 sm:gap-2.5"
        style={{ gridTemplateColumns: `repeat(${cols.length}, minmax(0, 1fr))` }}
        onMouseLeave={() => setHoveredIdx(null)}
      >
        {cols.map((col, idx) => {
          const isActive = idx === activeIdx;
          const pct = col.value > 0 ? Math.max(12, Math.round((col.value / maxVal) * 100)) : 8;
          const progress = cols.length > 1 ? idx / (cols.length - 1) : 1;
          const fillOpacity =
            col.value <= 0
              ? 0.1
              : isActive
                ? 1
                : 0.22 + progress * 0.44;

          return (
            <button
              key={`${col.label}_${idx}`}
              type="button"
              onMouseEnter={() => setHoveredIdx(idx)}
              onFocus={() => setHoveredIdx(idx)}
              onClick={() => setHoveredIdx(idx)}
              aria-label={`${col.label}: ${formatValue(col.value)}`}
              className="group flex cursor-pointer flex-col items-center gap-2 rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <div className="flex h-44 w-full items-end overflow-hidden rounded-xl border border-border/45 bg-foreground/[0.03] p-[2px] transition-colors group-hover:border-border-strong dark:bg-white/[0.025]">
                <div
                  className="w-full rounded-[10px] transition-all duration-300"
                  style={{
                    height: `${pct}%`,
                    backgroundColor: color,
                    opacity: fillOpacity,
                    boxShadow: isActive ? `0 0 0 1.5px ${color}` : undefined,
                  }}
                />
              </div>
              <span
                className={cn(
                  'max-w-full truncate font-mono text-[11px] tabular-nums transition-colors',
                  isActive ? 'font-semibold text-foreground' : 'text-muted-foreground/80',
                )}
              >
                {col.label}
              </span>
            </button>
          );
        })}
      </div>

      {/* 4-card rounded summary footer */}
      <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
        <div className="rounded-xl border border-border/70 bg-muted/20 px-3.5 py-2.5">
          <div className="font-mono text-base font-semibold tracking-tight text-foreground tabular-nums">
            {formatValue(stats.high.value)}
          </div>
          <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
            {statsLabels.high} · {stats.high.label}
          </div>
        </div>
        <div className="rounded-xl border border-border/70 bg-muted/20 px-3.5 py-2.5">
          <div className="font-mono text-base font-semibold tracking-tight text-foreground tabular-nums">
            {formatValue(stats.low.value)}
          </div>
          <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
            {statsLabels.low} · {stats.low.label}
          </div>
        </div>
        <div className="rounded-xl border border-border/70 bg-muted/20 px-3.5 py-2.5">
          <div className="font-mono text-base font-semibold tracking-tight text-foreground tabular-nums">
            {formatValue(stats.avg)}
          </div>
          <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
            {statsLabels.average}
          </div>
        </div>
        <div className="rounded-xl border border-border/70 bg-muted/20 px-3.5 py-2.5">
          <div className="font-mono text-base font-semibold tracking-tight text-foreground tabular-nums">
            {formatValue(stats.latest.value)}
          </div>
          <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
            {statsLabels.latest} · {stats.latest.label}
          </div>
        </div>
      </div>
    </div>
  );
}
