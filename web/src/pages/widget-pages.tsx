import { useEffect, useMemo, useState } from 'react';
import {
  trackdockApi,
  type PublicBadgeWidgetDto,
  type PublicCounterWidgetDto,
  type PublicRealtimeWidgetDto,
} from '@/lib/api';
import {
  DEFAULT_WIDGET_ACCENT,
  contrastTextColor,
  formatCompactCount,
  sanitizeWidgetHex,
  type BadgeTheme,
  type CounterVariant,
  type WidgetSurface,
  type WidgetTheme,
} from '@/lib/widgets';

const POLL_INTERVAL_MS = 15_000;

const regionNames =
  typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
    ? new Intl.DisplayNames(['en'], { type: 'region' })
    : null;

function formatCountryName(code: string): string {
  const upper = code.trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(upper) && regionNames) {
    return regionNames.of(upper) ?? upper;
  }
  return code;
}

function useResolvedWidgetTheme(initialTheme: WidgetTheme, transparent: boolean): 'light' | 'dark' {
  const [overrideTheme, setOverrideTheme] = useState<WidgetTheme>(initialTheme);
  const [systemDark, setSystemDark] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return true;
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  });

  useEffect(() => {
    setOverrideTheme(initialTheme);
  }, [initialTheme]);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    setSystemDark(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // Allow host websites to sync their own light/dark toggle with embedded Trackdock iframes.
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const data = ev.data as { type?: unknown; theme?: unknown } | null;
      if (!data || data.type !== 'trackdock:theme') return;
      if (data.theme === 'light' || data.theme === 'dark' || data.theme === 'auto') {
        setOverrideTheme(data.theme);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const resolved: 'light' | 'dark' =
    overrideTheme === 'auto' ? (systemDark ? 'dark' : 'light') : overrideTheme;

  // Keep iframe document background transparent so rounded corners & transparent embeds never show a white box.
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const prevHtmlBg = html.style.background;
    const prevBodyBg = body.style.background;
    html.classList.toggle('dark', resolved === 'dark');
    if (transparent) {
      html.style.background = 'transparent';
      body.style.background = 'transparent';
    } else {
      html.style.background = resolved === 'dark' ? '#09090b' : '#ffffff';
      body.style.background = resolved === 'dark' ? '#09090b' : '#ffffff';
    }
    return () => {
      html.style.background = prevHtmlBg;
      body.style.background = prevBodyBg;
    };
  }, [resolved, transparent]);

  return resolved;
}

function PulseDot({ color }: { color: string }) {
  return (
    <span className="relative inline-flex size-2 shrink-0" aria-hidden="true">
      <span
        className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 motion-reduce:animate-none"
        style={{ backgroundColor: color }}
      />
      <span
        className="relative inline-flex size-2 rounded-full"
        style={{ backgroundColor: color }}
      />
    </span>
  );
}

function TrackdockRadarMark({
  accent,
  mode,
  accentFg,
  size = 30,
}: {
  accent: string;
  mode: 'light' | 'dark' | 'accent';
  accentFg?: string;
  size?: number;
}) {
  const isLight = mode === 'light';
  const isAccent = mode === 'accent';
  const fg = isAccent ? accentFg ?? '#ffffff' : isLight ? '#09090b' : '#f4f4f5';
  const ringInner = isAccent ? (accentFg ?? '#ffffff') : '#71717a';
  const needle = isAccent ? accentFg ?? '#ffffff' : accent;
  const bg = isAccent ? 'rgba(0,0,0,0.18)' : isLight ? '#ffffff' : '#111114';
  const stroke = isAccent
    ? 'rgba(255,255,255,0.28)'
    : isLight
      ? 'rgba(9,9,11,0.14)'
      : 'rgba(255,255,255,0.16)';

  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" className="shrink-0" aria-hidden="true">
      <rect x="1.5" y="1.5" width="61" height="61" rx="15" fill={bg} stroke={stroke} strokeWidth="2.5" />
      <path d="M49.5 29.2A17.7 17.7 0 1 1 34.8 14.5" stroke={fg} strokeWidth="4.2" strokeLinecap="round" />
      <path
        d="M41.8 33.4A10 10 0 1 1 30.6 22.2"
        stroke={ringInner}
        strokeOpacity={isAccent ? 0.55 : 1}
        strokeWidth="3.8"
        strokeLinecap="round"
      />
      <path d="M32 32L44.2 19.8" stroke={needle} strokeWidth="4.2" strokeLinecap="round" />
      <circle cx="46.2" cy="17.8" r="4.2" fill={needle} />
      <circle cx="32" cy="32" r="4.4" fill={fg} />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// 1. Live Visitor Counter Widget (`/widget/counter`)
// ---------------------------------------------------------------------------

export interface CounterWidgetSearch {
  shareId?: string;
  theme?: WidgetTheme;
  style?: CounterVariant;
  bg?: WidgetSurface;
  color?: string;
  label?: string;
  branding?: boolean;
}

export function PublicCounterWidgetPage({ search }: { search: CounterWidgetSearch }) {
  const shareId = (search.shareId ?? '').trim();
  const variant: CounterVariant = search.style === 'minimal' ? 'minimal' : 'pill';
  const resolvedTheme = useResolvedWidgetTheme(search.theme ?? 'auto', true);
  const accent = sanitizeWidgetHex(search.color, DEFAULT_WIDGET_ACCENT);
  const label = (search.label ?? '').trim().slice(0, 24) || 'online now';
  const [data, setData] = useState<PublicCounterWidgetDto | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!shareId) return;
    let active = true;
    const load = async () => {
      try {
        const res = await trackdockApi.viewPublicWidgetCounter(shareId);
        if (active) {
          setData(res);
          setFailed(false);
        }
      } catch {
        if (active) setFailed(true);
      }
    };
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_INTERVAL_MS);
    const onVis = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [shareId]);

  const isDark = resolvedTheme === 'dark';
  const count = data?.online_visitors ?? 0;
  const showBranding = search.branding ?? data?.show_branding ?? true;

  if (!shareId || failed) {
    return (
      <div
        className="inline-flex h-8 items-center gap-2 px-2.5 text-xs"
        style={{ color: isDark ? '#8b8d98' : '#71717a' }}
      >
        <span>Widget unavailable</span>
      </div>
    );
  }

  if (variant === 'minimal') {
    return (
      <div
        role="status"
        aria-atomic="true"
        className="inline-flex h-7 items-center gap-2 whitespace-nowrap px-1 text-xs font-medium"
        style={{ color: isDark ? '#e4e4e7' : '#27272a' }}
      >
        <PulseDot color={accent} />
        <span className="font-mono font-semibold tabular-nums">{count.toLocaleString()}</span>
        <span className="min-w-0 truncate opacity-70">{label}</span>
        {showBranding && (
          <a
            href="https://trackdock.dev"
            target="_blank"
            rel="noopener noreferrer"
            title="Powered by Trackdock"
            aria-label="Powered by Trackdock"
            className="inline-flex shrink-0 items-center gap-1.5 opacity-70 transition-opacity hover:opacity-100"
          >
            <TrackdockRadarMark accent={accent} mode={resolvedTheme} size={14} />
            <span className="text-[11px] font-semibold tracking-tight">Trackdock</span>
          </a>
        )}
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-atomic="true"
      className="inline-flex h-8 max-w-full items-center gap-2 whitespace-nowrap rounded-full px-3 text-xs font-medium"
      style={{
        backgroundColor:
          search.bg === 'transparent'
            ? 'transparent'
            : isDark
              ? 'rgba(20,20,24,0.92)'
              : '#ffffff',
        border: isDark
          ? '1px solid rgba(255,255,255,0.12)'
          : '1px solid rgba(9,9,11,0.12)',
        color: isDark ? '#f4f4f5' : '#09090b',
        boxShadow: isDark
          ? '0 1px 2px rgba(0,0,0,0.25)'
          : '0 1px 2px rgba(0,0,0,0.05)',
      }}
    >
      <PulseDot color={accent} />
      <span className="font-mono font-semibold tabular-nums">{count.toLocaleString()}</span>
      <span className="min-w-0 truncate opacity-65">{label}</span>
      {showBranding && (
        <>
          <span
            className="h-3.5 w-px shrink-0"
            style={{ backgroundColor: 'currentColor', opacity: 0.16 }}
            aria-hidden="true"
          />
          <a
            href="https://trackdock.dev"
            target="_blank"
            rel="noopener noreferrer"
            title="Powered by Trackdock"
            aria-label="Powered by Trackdock"
            className="inline-flex shrink-0 items-center gap-1.5 opacity-80 transition-opacity hover:opacity-100"
          >
            <TrackdockRadarMark accent={accent} mode={resolvedTheme} size={15} />
            <span className="text-[11px] font-semibold tracking-tight">Trackdock</span>
          </a>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. 30-Day Analytics Badge Widget (`/widget/badge`)
// ---------------------------------------------------------------------------

export interface BadgeWidgetSearch {
  shareId?: string;
  theme?: BadgeTheme;
  color?: string;
  label?: string;
  branding?: boolean;
}

export function PublicBadgeWidgetPage({ search }: { search: BadgeWidgetSearch }) {
  const shareId = (search.shareId ?? '').trim();
  const isAccent = search.theme === 'accent';
  const baseTheme: WidgetTheme =
    search.theme === 'light' || search.theme === 'dark' || search.theme === 'auto'
      ? search.theme
      : 'dark';
  const resolvedTheme = useResolvedWidgetTheme(baseTheme, true);
  const accent = sanitizeWidgetHex(search.color, DEFAULT_WIDGET_ACCENT);
  const accentFg = contrastTextColor(accent);
  const subLabel = (search.label ?? '').trim().slice(0, 24) || '30d visitors';
  const [data, setData] = useState<PublicBadgeWidgetDto | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!shareId) {
      setLoading(false);
      return;
    }
    let active = true;
    void trackdockApi
      .viewPublicWidgetBadge(shareId)
      .then((res) => {
        if (active) setData(res);
      })
      .catch(() => {
        if (active) setData(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [shareId]);

  const mode: 'light' | 'dark' | 'accent' = isAccent ? 'accent' : resolvedTheme;
  const showBranding = search.branding ?? data?.show_branding ?? true;
  const brandTitle = showBranding
    ? 'Trackdock'
    : data?.project_domain || data?.project_name || 'Analytics';
  const eyebrow = showBranding ? 'Verified by' : 'Analytics';

  const containerStyle =
    mode === 'accent'
      ? {
          background: accent,
          border: '1px solid rgba(255,255,255,0.2)',
          color: accentFg,
        }
      : mode === 'light'
        ? {
            background: '#ffffff',
            border: '1px solid rgba(9,9,11,0.12)',
            color: '#09090b',
          }
        : {
            background: '#09090b',
            border: '1px solid rgba(255,255,255,0.13)',
            color: '#f4f4f5',
          };

  return (
    <div
      className="inline-flex h-[52px] w-[252px] items-center gap-2.5 rounded-xl px-3"
      style={containerStyle}
      role="status"
      aria-atomic="true"
    >
      <TrackdockRadarMark accent={accent} mode={mode} accentFg={accentFg} />
      <div className="flex min-w-0 flex-1 flex-col leading-tight">
        <span className="truncate text-[9px] font-semibold uppercase tracking-[0.08em] opacity-65">
          {eyebrow}
        </span>
        <span className="mt-0.5 truncate text-[13.5px] font-semibold tracking-tight">
          {brandTitle}
        </span>
      </div>
      <span
        className="h-6 w-px shrink-0"
        style={{ backgroundColor: 'currentColor', opacity: 0.16 }}
        aria-hidden="true"
      />
      <div className="flex shrink-0 flex-col items-end leading-tight">
        <span className="font-mono text-sm font-bold tabular-nums">
          {loading ? '—' : formatCompactCount(data?.visitors_30d ?? 0)}
        </span>
        <span className="mt-0.5 whitespace-nowrap text-[9.5px] opacity-65">{subLabel}</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. Realtime 30-Minute Widget (`/widget/realtime`)
// ---------------------------------------------------------------------------

export interface RealtimeWidgetSearch {
  shareId?: string;
  theme?: WidgetTheme;
  bg?: WidgetSurface;
  color?: string;
  branding?: boolean;
}

export function PublicRealtimeWidgetPage({ search }: { search: RealtimeWidgetSearch }) {
  const shareId = (search.shareId ?? '').trim();
  const transparent = search.bg === 'transparent';
  const resolvedTheme = useResolvedWidgetTheme(search.theme ?? 'auto', transparent);
  const accent = sanitizeWidgetHex(search.color, DEFAULT_WIDGET_ACCENT);
  const [data, setData] = useState<PublicRealtimeWidgetDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!shareId) {
      setLoading(false);
      return;
    }
    let active = true;
    const load = async () => {
      try {
        const res = await trackdockApi.viewPublicWidgetRealtime(shareId);
        if (active) {
          setData(res);
          setFailed(false);
        }
      } catch {
        if (active) setFailed(true);
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_INTERVAL_MS);
    const onVis = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [shareId]);

  const isDark = resolvedTheme === 'dark';
  const bars = data?.per_minute?.length === 30 ? data.per_minute : Array(30).fill(0);
  const maxBar = Math.max(...bars, 1);

  const columns = useMemo(() => {
    if (!data) return [];
    const cols: Array<{ title: string; items: Array<{ label: string; value: number }> }> = [];
    if (data.options.show_countries) {
      cols.push({
        title: 'Countries',
        items: data.countries.map((r) => ({ label: formatCountryName(r.key), value: r.value })),
      });
    }
    if (data.options.show_referrers) {
      cols.push({
        title: 'Referrers',
        items: data.referrers.map((r) => ({ label: r.key, value: r.value })),
      });
    }
    if (data.options.show_paths) {
      cols.push({
        title: 'Pages',
        items: data.paths.map((r) => ({ label: r.key, value: r.value })),
      });
    }
    return cols;
  }, [data]);

  const borderColor = isDark ? 'rgba(255,255,255,0.09)' : 'rgba(9,9,11,0.09)';
  const surfaceBg = transparent ? 'transparent' : isDark ? '#0b0b0e' : '#ffffff';
  const fgColor = isDark ? '#f4f4f5' : '#09090b';
  const softFill = `${accent}1f`;

  if (!shareId || failed) {
    return (
      <div
        className="flex h-screen items-center justify-center rounded-xl p-6 text-xs"
        style={{ background: surfaceBg, color: isDark ? '#8b8d98' : '#71717a', border: transparent ? 'none' : `1px solid ${borderColor}` }}
      >
        Widget unavailable or disabled.
      </div>
    );
  }

  return (
    <div
      className="flex min-h-screen w-full flex-col overflow-hidden rounded-xl"
      style={{
        background: surfaceBg,
        color: fgColor,
        border: transparent ? 'none' : `1px solid ${borderColor}`,
      }}
    >
      <div className="px-5 pb-3.5 pt-4" style={{ borderBottom: `1px solid ${borderColor}` }}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.06em] opacity-70">
            <PulseDot color={accent} />
            <span className="truncate">Live · Last 30 minutes</span>
          </div>
          {data && (
            <span className="shrink-0 truncate text-[11px] font-medium opacity-60">
              {data.project_domain || data.project_name}
            </span>
          )}
        </div>

        <div className="my-2.5 flex items-baseline gap-2.5" role="status" aria-atomic="true">
          <span className="font-mono text-4xl font-bold leading-none tracking-tight tabular-nums">
            {loading ? '—' : (data?.online_visitors ?? 0).toLocaleString()}
          </span>
          <span className="text-xs opacity-60">active visitors</span>
        </div>

        <div className="grid h-14 grid-cols-30 items-end gap-[3px]">
          {bars.map((val, idx) => {
            const pct = val > 0 ? Math.max(12, Math.round((val / maxBar) * 100)) : 0;
            return (
              <div
                key={idx}
                className="flex h-full items-end"
                title={`${30 - idx}m ago: ${val}`}
              >
                <div
                  className="w-full rounded-t-[2px] transition-all duration-200"
                  style={{
                    height: val > 0 ? `${pct}%` : '3px',
                    backgroundColor: val > 0 ? accent : 'currentColor',
                    opacity: val > 0 ? 0.88 : 0.12,
                  }}
                />
              </div>
            );
          })}
        </div>
        <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] opacity-45 tabular-nums">
          <span>30m ago</span>
          <span>15m ago</span>
          <span>Now</span>
        </div>
      </div>

      {columns.length > 0 && (
        <div
          className="grid flex-1 gap-4 overflow-y-auto px-5 py-4"
          style={{
            gridTemplateColumns: `repeat(${Math.min(columns.length, 3)}, minmax(0, 1fr))`,
          }}
        >
          {columns.map((col) => {
            const top = col.items.slice(0, 5);
            const rest = col.items.slice(5);
            const restTotal = rest.reduce((acc, r) => acc + r.value, 0);
            const maxVal = Math.max(...top.map((r) => r.value), 1);
            return (
              <div key={col.title} className="min-w-0">
                <div className="mb-2 text-[10px] font-semibold uppercase tracking-[0.08em] opacity-50">
                  {col.title}
                </div>
                {top.length === 0 ? (
                  <div className="py-2 text-xs opacity-45">No activity yet</div>
                ) : (
                  <div className="space-y-1">
                    {top.map((item) => (
                      <div
                        key={item.label}
                        className="relative flex h-7 items-center justify-between gap-2 overflow-hidden rounded-md px-2 text-xs"
                      >
                        <div
                          className="pointer-events-none absolute inset-y-0 left-0 rounded-md"
                          style={{
                            width: `${Math.max(8, Math.round((item.value / maxVal) * 100))}%`,
                            backgroundColor: softFill,
                          }}
                        />
                        <span className="relative min-w-0 truncate">{item.label}</span>
                        <span className="relative shrink-0 font-mono text-[11px] font-semibold tabular-nums">
                          {formatCompactCount(item.value)}
                        </span>
                      </div>
                    ))}
                    {rest.length > 0 && (
                      <div className="flex h-6 items-center justify-between px-2 text-[11px] opacity-55">
                        <span className="truncate">+{rest.length} more</span>
                        <span className="font-mono tabular-nums">{formatCompactCount(restTotal)}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {(search.branding ?? data?.show_branding ?? true) && (
        <div
          className="flex items-center justify-end px-5 py-2 text-[10px] opacity-55"
          style={{ borderTop: `1px solid ${borderColor}` }}
        >
          <a
            href="https://trackdock.dev"
            target="_blank"
            rel="noopener noreferrer"
            className="hover:opacity-100"
          >
            Powered by Trackdock
          </a>
        </div>
      )}
    </div>
  );
}
