import { type ReactNode, useState } from 'react';
import { PanelLeft } from 'lucide-react';
import { AnimatedBadge } from '@/components/motion/animated-badge';
import { AnimatedSidebarTrigger } from '@/components/motion/animated-sidebar';
import { Card } from '@/components/motion/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { useT } from '@/lib/app-i18n';
import { cn } from '@/lib/utils';

/**
 * Visible beUI sidebar collapse/expand toggle.
 * Upstream `AnimatedSidebarTrigger` renders an empty button shell expecting children,
 * so we provide the PanelLeft icon and subtle border/hover styling here.
 */
export function SidebarToggle({ className }: { className?: string }) {
  const t = useT();
  return (
    <AnimatedSidebarTrigger
      title={t('nav.toggleSidebar')}
      className={cn(
        'size-8 cursor-pointer rounded-full border border-border/80 bg-card text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
        className,
      )}
    >
      <PanelLeft className="size-4" />
    </AnimatedSidebarTrigger>
  );
}

/**
 * OpenPanel-style sticky per-page toolbar (`sticky top-0 z-20`) so every workspace owns
 * its exact controls (range, filters, actions) without a redundant global top bar.
 */
export function PageStickyHeader({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'sticky top-0 z-20 border-b border-border/80 bg-background/90 px-4 py-3 backdrop-blur-md',
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * OpenPanel-style crisp flat bordered Widget card built directly on beUI `<Card>`.
 */
export function OpWidget({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  // Keep overflow visible so non-portaled beUI SelectContent dropdowns inside
  // widget headers/bodies are never clipped by card bounds.
  return (
    <Card
      size="compact"
      className={cn(
        'flex flex-col gap-0 rounded-2xl border-border/80 p-0 shadow-none',
        className,
      )}
    >
      {children}
    </Card>
  );
}

export function OpWidgetHead({
  title,
  subtitle,
  icon,
  actions,
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center justify-between gap-2 border-b border-border/80 px-4 py-2.5',
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        {icon && <span className="text-muted-foreground">{icon}</span>}
        <div className="min-w-0">
          <div className="truncate text-[13px] font-semibold leading-tight tracking-tight">
            {title}
          </div>
          {subtitle && (
            <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{subtitle}</div>
          )}
        </div>
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
    </div>
  );
}

export function OpWidgetBody({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return <div className={cn('flex-1 p-3.5', className)}>{children}</div>;
}

/**
 * Segmented widget tabs backed by official beUI `<Tabs variant="segment">`.
 */
export function OpWidgetTabs<T extends string>({
  value,
  onChange,
  items,
}: {
  value: T;
  onChange: (next: T) => void;
  items: Array<{ value: T; label: string }>;
}) {
  return (
    <Tabs value={value} onValueChange={(v) => onChange(v as T)} variant="segment">
      <TabsList className="h-7 p-0.5">
        {items.map((item) => (
          <TabsTrigger key={item.value} value={item.value} className="h-6 px-2 text-[11px]">
            {item.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

/**
 * Comparison delta badge backed by official beUI `<AnimatedBadge>`.
 */
export function DeltaChip({
  deltaPct,
  inverted = false,
}: {
  deltaPct: number | null;
  inverted?: boolean;
}) {
  if (deltaPct === null) {
    return (
      <AnimatedBadge status="neutral" size="sm" showIcon={false}>
        <span className="font-mono text-[10px]">—</span>
      </AnimatedBadge>
    );
  }
  const good = inverted ? deltaPct <= 0 : deltaPct >= 0;
  return (
    <AnimatedBadge status={good ? 'success' : 'danger'} size="sm" showIcon={false}>
      <span className="font-mono text-[10px] tabular-nums">
        {deltaPct > 0 ? `+${deltaPct}%` : `${deltaPct}%`}
      </span>
    </AnimatedBadge>
  );
}

export interface BeSelectOption {
  value: string;
  label: string;
}

/**
 * Compact ergonomic wrapper around official beUI `<Select>` that automatically elevates
 * z-index when open so stacked selects never clip under neighbouring cards or rows.
 */
export function BeSelect({
  value,
  onValueChange,
  options,
  placeholder = 'Select...',
  className,
  triggerClassName,
  contentClassName,
  disabled,
}: {
  value: string;
  onValueChange: (value: string) => void;
  options: BeSelectOption[];
  placeholder?: string;
  className?: string;
  triggerClassName?: string;
  contentClassName?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);

  return (
    <Select
      value={value}
      onValueChange={onValueChange}
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
      className={cn('relative', open ? 'z-50' : 'z-10', className)}
    >
      <SelectTrigger
        className={cn(
          'h-8 rounded-xl px-2.5 text-xs',
          triggerClassName,
        )}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent className={cn('max-h-64', contentClassName)}>
        {options.map((opt) => (
          <SelectItem key={opt.value} value={opt.value}>
            {opt.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
