import type { ReactNode } from 'react';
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

/**
 * Compact rounded-cap bar histogram inspired by editorial SaaS KPI blocks.
 * Highlights the active card with richer bar opacity while keeping unselected cards calm.
 */
export function SaasMiniBarChart({
  values,
  color = '#3b82f6',
  active = false,
}: {
  values: number[];
  color?: string;
  active?: boolean;
}) {
  const slice = values.length > 0 ? values.slice(-24) : [0, 0, 0, 0, 0, 0, 0, 0];
  const max = Math.max(...slice, 0.01);
  return (
    <div className="mt-3 flex h-7 w-full items-end gap-[2.5px]" aria-hidden="true">
      {slice.map((v, i) => {
        const pct = v > 0 ? Math.max(14, Math.round((v / max) * 100)) : 8;
        const isLast = i === slice.length - 1;
        const baseOpacity = v > 0 ? (active ? 0.42 : 0.28) + (pct / 100) * (active ? 0.58 : 0.46) : 0.12;
        return (
          <span
            key={i}
            className="min-w-0 flex-1 rounded-t-[2px] transition-all duration-300"
            style={{
              height: `${pct}%`,
              backgroundColor: color,
              opacity: isLast && v > 0 ? Math.min(1, baseOpacity + 0.12) : baseOpacity,
            }}
          />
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
}

export function SaasKpiStrip({
  tiles,
  activeKey,
  onSelect,
  layoutId = 'saas-kpi-active-bar',
  columnsClassName = 'grid-cols-2 md:grid-cols-4',
}: SaasKpiStripProps) {
  return (
    <div
      className={cn(
        'grid overflow-hidden rounded-md border border-border/80 bg-card',
        columnsClassName,
      )}
    >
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
              'group relative flex flex-col justify-between border-b border-r border-border/60 px-4 py-3.5 text-left transition-colors',
              interactive ? 'cursor-pointer' : 'cursor-default',
              selected
                ? 'bg-muted/45'
                : interactive
                  ? 'hover:bg-muted/25'
                  : '',
            )}
          >
            {selected && (
              <motion.span
                layoutId={layoutId}
                transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                className="pointer-events-none absolute inset-x-0 top-0 h-[2px]"
                style={{ backgroundColor: tile.color }}
              />
            )}

            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-[11px] font-medium text-muted-foreground group-hover:text-foreground/85">
                {tile.icon}
                <span className="truncate">{tile.label}</span>
              </span>
              {tile.trailing !== undefined ? (
                tile.trailing
              ) : (
                <DeltaChip deltaPct={tile.delta ?? null} inverted={tile.inverted} />
              )}
            </div>

            <div className="mt-2 flex items-baseline justify-between gap-2">
              <div className="font-mono text-[22px] leading-none font-semibold tracking-tight tabular-nums">
                {tile.display}
              </div>
              {tile.previousDisplay && (
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground/80 tabular-nums">
                  vs {tile.previousDisplay}
                </span>
              )}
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
