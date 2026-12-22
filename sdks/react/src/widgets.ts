'use client';

import {
  createElement,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactElement,
} from 'react';

export type TrackdockWidgetTheme = 'auto' | 'light' | 'dark';
export type TrackdockBadgeTheme = TrackdockWidgetTheme | 'accent';

export interface TrackdockCounterProps {
  /** Trackdock server origin, e.g. `https://analytics.example.com`. */
  apiUrl: string;
  /** Public counter widget token (`wgt_...`) from Project Settings -> Widgets. */
  shareId: string;
  theme?: TrackdockWidgetTheme;
  variant?: 'pill' | 'minimal';
  accentColor?: string;
  label?: string;
  showBranding?: boolean;
  pollIntervalMs?: number;
  className?: string;
  style?: CSSProperties;
}

export interface TrackdockBadgeProps {
  apiUrl: string;
  /** Public badge widget token (`wgt_...`) from Project Settings -> Widgets. */
  shareId: string;
  theme?: TrackdockBadgeTheme;
  accentColor?: string;
  label?: string;
  showBranding?: boolean;
  href?: string;
  className?: string;
  style?: CSSProperties;
}

export interface TrackdockRealtimeProps {
  apiUrl: string;
  /** Public realtime widget token (`wgt_...`) from Project Settings -> Widgets. */
  shareId: string;
  theme?: TrackdockWidgetTheme;
  accentColor?: string;
  transparent?: boolean;
  showBranding?: boolean;
  pollIntervalMs?: number;
  className?: string;
  style?: CSSProperties;
}

interface CounterPayload {
  online_visitors: number;
  active_sessions: number;
  project_name: string;
  project_domain: string;
  show_branding: boolean;
}

interface BadgePayload {
  visitors_30d: number;
  project_name: string;
  project_domain: string;
  show_branding: boolean;
}

interface RealtimePayload {
  online_visitors: number;
  active_sessions: number;
  per_minute: number[];
  countries: Array<{ key: string; value: number }>;
  referrers: Array<{ key: string; value: number }>;
  paths: Array<{ key: string; value: number }>;
  options: {
    show_countries: boolean;
    show_referrers: boolean;
    show_paths: boolean;
    show_branding: boolean;
  };
  project_name: string;
  project_domain: string;
  show_branding: boolean;
}

const DEFAULT_ACCENT = '#10b981';
const FONT_SANS = 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
const FONT_MONO = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

function sanitizeHex(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  const stripped = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  return /^[0-9a-fA-F]{6}$/.test(stripped) ? `#${stripped.toLowerCase()}` : DEFAULT_ACCENT;
}

function contrastText(hex: string): '#ffffff' | '#09090b' {
  const clean = sanitizeHex(hex).slice(1);
  const chan = (offset: number) => {
    const v = parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * chan(0) + 0.7152 * chan(2) + 0.0722 * chan(4);
  return lum > 0.42 ? '#09090b' : '#ffffff';
}

function formatCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function detectHostDarkMode(): boolean {
  if (typeof document !== 'undefined') {
    const el = document.documentElement;
    const dataTheme = el.getAttribute('data-theme')?.toLowerCase();
    if (dataTheme === 'dark' || el.classList.contains('dark')) return true;
    if (dataTheme === 'light' || el.classList.contains('light')) return false;
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  return false;
}

function useAutoTheme(theme: TrackdockWidgetTheme): 'light' | 'dark' {
  const [hostDark, setHostDark] = useState<boolean>(() =>
    theme === 'auto' ? detectHostDarkMode() : theme === 'dark',
  );

  useEffect(() => {
    if (theme !== 'auto') {
      setHostDark(theme === 'dark');
      return;
    }
    const sync = () => setHostDark(detectHostDarkMode());
    sync();

    const mq =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    mq?.addEventListener('change', sync);

    // Observe Tailwind `.dark` or `data-theme` changes (e.g. next-themes) on <html>.
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      observer = new MutationObserver(sync);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'data-theme'],
      });
    }
    return () => {
      mq?.removeEventListener('change', sync);
      observer?.disconnect();
    };
  }, [theme]);

  return theme === 'auto' ? (hostDark ? 'dark' : 'light') : theme;
}

function radarMark(
  accent: string,
  mode: 'light' | 'dark' | 'accent',
  accentFg?: string,
  size = 30,
): ReactElement {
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

  return createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 64 64',
      fill: 'none',
      'aria-hidden': 'true',
      style: { flexShrink: 0, display: 'block' },
    },
    createElement('rect', { x: 1.5, y: 1.5, width: 61, height: 61, rx: 15, fill: bg, stroke, strokeWidth: 2.5 }),
    createElement('path', {
      d: 'M49.5 29.2A17.7 17.7 0 1 1 34.8 14.5',
      stroke: fg,
      strokeWidth: 4.2,
      strokeLinecap: 'round',
    }),
    createElement('path', {
      d: 'M41.8 33.4A10 10 0 1 1 30.6 22.2',
      stroke: ringInner,
      strokeOpacity: isAccent ? 0.55 : 1,
      strokeWidth: 3.8,
      strokeLinecap: 'round',
    }),
    createElement('path', {
      d: 'M32 32L44.2 19.8',
      stroke: needle,
      strokeWidth: 4.2,
      strokeLinecap: 'round',
    }),
    createElement('circle', { cx: 46.2, cy: 17.8, r: 4.2, fill: needle }),
    createElement('circle', { cx: 32, cy: 32, r: 4.4, fill: fg }),
  );
}

export function TrackdockCounter({
  apiUrl,
  shareId,
  theme = 'auto',
  variant = 'pill',
  accentColor = DEFAULT_ACCENT,
  label = 'online now',
  showBranding: showBrandingProp,
  pollIntervalMs = 15_000,
  className,
  style,
}: TrackdockCounterProps): ReactElement {
  const resolved = useAutoTheme(theme);
  const accent = sanitizeHex(accentColor);
  const [data, setData] = useState<CounterPayload | null>(null);

  useEffect(() => {
    if (!apiUrl || !shareId) return;
    const endpoint = `${apiUrl.replace(/\/+$/, '')}/v1/public/widgets/${encodeURIComponent(shareId)}/counter`;
    let active = true;
    const load = async () => {
      try {
        const res = await fetch(endpoint);
        if (!res.ok) return;
        const json = (await res.json()) as CounterPayload;
        if (active) setData(json);
      } catch {
        // Keep last value on transient network errors.
      }
    };
    void load();
    const ms = Math.max(5_000, pollIntervalMs);
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void load();
      }
    }, ms);
    const onVis = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [apiUrl, shareId, pollIntervalMs]);

  const isDark = resolved === 'dark';
  const count = data?.online_visitors ?? 0;
  const showBranding = showBrandingProp ?? data?.show_branding ?? true;

  const baseStyle: CSSProperties =
    variant === 'minimal'
      ? {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 7,
          height: 24,
          fontFamily: FONT_SANS,
          fontSize: 12,
          fontWeight: 500,
          whiteSpace: 'nowrap',
          color: isDark ? '#e4e4e7' : '#27272a',
          ...style,
        }
      : {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 8,
          height: 32,
          padding: '0 10px 0 12px',
          borderRadius: 9999,
          fontFamily: FONT_SANS,
          fontSize: 12,
          fontWeight: 500,
          whiteSpace: 'nowrap',
          backgroundColor: isDark ? 'rgba(20,20,24,0.92)' : '#ffffff',
          border: isDark ? '1px solid rgba(255,255,255,0.12)' : '1px solid rgba(9,9,11,0.12)',
          color: isDark ? '#f4f4f5' : '#09090b',
          boxShadow: isDark ? '0 1px 2px rgba(0,0,0,0.25)' : '0 1px 2px rgba(0,0,0,0.05)',
          ...style,
        };

  return createElement(
    'span',
    { role: 'status', 'aria-atomic': 'true', className, style: baseStyle },
    createElement('span', {
      'aria-hidden': 'true',
      style: {
        width: 8,
        height: 8,
        borderRadius: 9999,
        backgroundColor: accent,
        boxShadow: `0 0 0 3px ${accent}33`,
        flexShrink: 0,
      },
    }),
    createElement(
      'span',
      { style: { fontFamily: FONT_MONO, fontWeight: 600, fontVariantNumeric: 'tabular-nums' } },
      count.toLocaleString(),
    ),
    createElement('span', { style: { opacity: 0.68 } }, label),
    showBranding && variant !== 'minimal'
      ? createElement('span', {
          'aria-hidden': 'true',
          style: { width: 1, height: 14, backgroundColor: 'currentColor', opacity: 0.16, flexShrink: 0 },
        })
      : null,
    showBranding
      ? createElement(
          'a',
          {
            href: 'https://trackdock.dev',
            target: '_blank',
            rel: 'noopener noreferrer',
            title: 'Powered by Trackdock',
            'aria-label': 'Powered by Trackdock',
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              flexShrink: 0,
              opacity: variant === 'minimal' ? 0.75 : 0.82,
              color: 'inherit',
              textDecoration: 'none',
            },
          },
          radarMark(accent, resolved, undefined, variant === 'minimal' ? 14 : 15),
          createElement(
            'span',
            { style: { fontSize: 11, fontWeight: 600, letterSpacing: '-0.01em' } },
            'Trackdock',
          ),
        )
      : null,
  );
}

export function TrackdockBadge({
  apiUrl,
  shareId,
  theme = 'dark',
  accentColor = DEFAULT_ACCENT,
  label = '30d visitors',
  showBranding: showBrandingProp,
  href = 'https://trackdock.dev',
  className,
  style,
}: TrackdockBadgeProps): ReactElement {
  const isAccent = theme === 'accent';
  const resolved = useAutoTheme(isAccent ? 'dark' : theme);
  const accent = sanitizeHex(accentColor);
  const accentFg = contrastText(accent);
  const [data, setData] = useState<BadgePayload | null>(null);

  useEffect(() => {
    if (!apiUrl || !shareId) return;
    const endpoint = `${apiUrl.replace(/\/+$/, '')}/v1/public/widgets/${encodeURIComponent(shareId)}/badge`;
    let active = true;
    void fetch(endpoint)
      .then((res) => (res.ok ? (res.json() as Promise<BadgePayload>) : null))
      .then((json) => {
        if (active && json) setData(json);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [apiUrl, shareId]);

  const mode: 'light' | 'dark' | 'accent' = isAccent ? 'accent' : resolved;
  const showBranding = showBrandingProp ?? data?.show_branding ?? true;
  const title = showBranding ? 'Trackdock' : data?.project_domain || data?.project_name || 'Analytics';
  const eyebrow = showBranding ? 'VERIFIED BY' : 'ANALYTICS';

  const cardColors: CSSProperties =
    mode === 'accent'
      ? { background: accent, border: '1px solid rgba(255,255,255,0.2)', color: accentFg }
      : mode === 'light'
        ? { background: '#ffffff', border: '1px solid rgba(9,9,11,0.12)', color: '#09090b' }
        : { background: '#09090b', border: '1px solid rgba(255,255,255,0.13)', color: '#f4f4f5' };

  return createElement(
    'a',
    {
      href,
      target: '_blank',
      rel: 'noopener noreferrer',
      className,
      role: 'status',
      'aria-atomic': 'true',
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 10,
        width: 252,
        height: 52,
        padding: '0 12px',
        borderRadius: 12,
        textDecoration: 'none',
        fontFamily: FONT_SANS,
        boxSizing: 'border-box',
        ...cardColors,
        ...style,
      },
    },
    radarMark(accent, mode, accentFg),
    createElement(
      'span',
      { style: { display: 'flex', flexDirection: 'column', minWidth: 0, flex: 1, lineHeight: 1.15 } },
      createElement(
        'span',
        { style: { fontSize: 9, fontWeight: 600, letterSpacing: '0.08em', opacity: 0.65 } },
        eyebrow,
      ),
      createElement(
        'span',
        {
          style: {
            fontSize: 13.5,
            fontWeight: 600,
            marginTop: 2,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        },
        title,
      ),
    ),
    createElement('span', {
      'aria-hidden': 'true',
      style: { width: 1, height: 24, backgroundColor: 'currentColor', opacity: 0.16, flexShrink: 0 },
    }),
    createElement(
      'span',
      { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', flexShrink: 0, lineHeight: 1.15 } },
      createElement(
        'span',
        { style: { fontFamily: FONT_MONO, fontSize: 14, fontWeight: 700, fontVariantNumeric: 'tabular-nums' } },
        data ? formatCompact(data.visitors_30d) : '—',
      ),
      createElement(
        'span',
        { style: { fontSize: 9.5, opacity: 0.65, marginTop: 2, whiteSpace: 'nowrap' } },
        label,
      ),
    ),
  );
}

export function TrackdockRealtime({
  apiUrl,
  shareId,
  theme = 'auto',
  accentColor = DEFAULT_ACCENT,
  transparent = false,
  pollIntervalMs = 15_000,
  className,
  style,
}: TrackdockRealtimeProps): ReactElement {
  const resolved = useAutoTheme(theme);
  const accent = sanitizeHex(accentColor);
  const [data, setData] = useState<RealtimePayload | null>(null);

  useEffect(() => {
    if (!apiUrl || !shareId) return;
    const endpoint = `${apiUrl.replace(/\/+$/, '')}/v1/public/widgets/${encodeURIComponent(shareId)}/realtime`;
    let active = true;
    const load = async () => {
      try {
        const res = await fetch(endpoint);
        if (!res.ok) return;
        const json = (await res.json()) as RealtimePayload;
        if (active) setData(json);
      } catch {
        // Keep last value on transient network errors.
      }
    };
    void load();
    const ms = Math.max(5_000, pollIntervalMs);
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void load();
      }
    }, ms);
    const onVis = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [apiUrl, shareId, pollIntervalMs]);

  const isDark = resolved === 'dark';
  const borderColor = isDark ? 'rgba(255,255,255,0.09)' : 'rgba(9,9,11,0.09)';
  const fg = isDark ? '#f4f4f5' : '#09090b';
  const bars = data?.per_minute?.length === 30 ? data.per_minute : Array(30).fill(0);
  const maxBar = Math.max(...bars, 1);

  const columns = useMemo(() => {
    if (!data) return [];
    const out: Array<{ title: string; items: Array<{ key: string; value: number }> }> = [];
    if (data.options.show_countries) out.push({ title: 'Countries', items: data.countries });
    if (data.options.show_referrers) out.push({ title: 'Referrers', items: data.referrers });
    if (data.options.show_paths) out.push({ title: 'Pages', items: data.paths });
    return out;
  }, [data]);

  return createElement(
    'section',
    {
      className,
      style: {
        display: 'flex',
        flexDirection: 'column',
        borderRadius: 14,
        overflow: 'hidden',
        fontFamily: FONT_SANS,
        color: fg,
        background: transparent ? 'transparent' : isDark ? '#0b0b0e' : '#ffffff',
        border: transparent ? 'none' : `1px solid ${borderColor}`,
        ...style,
      },
    },
    createElement(
      'div',
      { style: { padding: '16px 20px 14px', borderBottom: `1px solid ${borderColor}` } },
      createElement(
        'div',
        { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
        createElement(
          'span',
          {
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 11,
              fontWeight: 600,
              letterSpacing: '0.06em',
              textTransform: 'uppercase',
              opacity: 0.7,
            },
          },
          createElement('span', {
            'aria-hidden': 'true',
            style: {
              width: 8,
              height: 8,
              borderRadius: 9999,
              backgroundColor: accent,
              boxShadow: `0 0 0 3px ${accent}33`,
            },
          }),
          'Live · Last 30 minutes',
        ),
        data
          ? createElement(
              'span',
              { style: { fontSize: 11, opacity: 0.6 } },
              data.project_domain || data.project_name,
            )
          : null,
      ),
      createElement(
        'div',
        {
          role: 'status',
          'aria-atomic': 'true',
          style: { display: 'flex', alignItems: 'baseline', gap: 10, margin: '10px 0 12px' },
        },
        createElement(
          'span',
          {
            style: {
              fontFamily: FONT_MONO,
              fontSize: 36,
              fontWeight: 700,
              lineHeight: 1,
              letterSpacing: '-0.03em',
              fontVariantNumeric: 'tabular-nums',
            },
          },
          data ? data.online_visitors.toLocaleString() : '—',
        ),
        createElement('span', { style: { fontSize: 12, opacity: 0.6 } }, 'active visitors'),
      ),
      createElement(
        'div',
        {
          style: {
            display: 'grid',
            gridTemplateColumns: 'repeat(30, 1fr)',
            alignItems: 'end',
            gap: 3,
            height: 52,
          },
        },
        ...bars.map((val, idx) =>
          createElement('div', {
            key: idx,
            title: `${30 - idx}m ago: ${val}`,
            style: {
              height: val > 0 ? `${Math.max(12, Math.round((val / maxBar) * 100))}%` : '3px',
              borderRadius: '2px 2px 1px 1px',
              backgroundColor: val > 0 ? accent : 'currentColor',
              opacity: val > 0 ? 0.88 : 0.12,
            },
          }),
        ),
      ),
      createElement(
        'div',
        {
          style: {
            display: 'flex',
            justifyContent: 'space-between',
            marginTop: 6,
            fontFamily: FONT_MONO,
            fontSize: 10,
            opacity: 0.45,
          },
        },
        createElement('span', null, '30m ago'),
        createElement('span', null, '15m ago'),
        createElement('span', null, 'Now'),
      ),
    ),
    columns.length > 0
      ? createElement(
          'div',
          {
            style: {
              display: 'grid',
              gridTemplateColumns: `repeat(${Math.min(columns.length, 3)}, minmax(0, 1fr))`,
              gap: 16,
              padding: '14px 20px 16px',
            },
          },
          ...columns.map((col) => {
            const top = col.items.slice(0, 5);
            const maxVal = Math.max(...top.map((r) => r.value), 1);
            return createElement(
              'div',
              { key: col.title, style: { minWidth: 0 } },
              createElement(
                'div',
                {
                  style: {
                    fontSize: 10,
                    fontWeight: 600,
                    letterSpacing: '0.08em',
                    textTransform: 'uppercase',
                    opacity: 0.5,
                    marginBottom: 8,
                  },
                },
                col.title,
              ),
              ...(top.length === 0
                ? [
                    createElement(
                      'div',
                      { key: 'empty', style: { fontSize: 12, opacity: 0.45, padding: '4px 0' } },
                      'No activity yet',
                    ),
                  ]
                : top.map((item) =>
                    createElement(
                      'div',
                      {
                        key: item.key,
                        style: {
                          position: 'relative',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          height: 28,
                          padding: '0 8px',
                          borderRadius: 6,
                          marginBottom: 4,
                          fontSize: 12,
                          overflow: 'hidden',
                        },
                      },
                      createElement('span', {
                        'aria-hidden': 'true',
                        style: {
                          position: 'absolute',
                          inset: '0 auto 0 0',
                          width: `${Math.max(8, Math.round((item.value / maxVal) * 100))}%`,
                          backgroundColor: `${accent}1f`,
                          borderRadius: 6,
                        },
                      }),
                      createElement(
                        'span',
                        {
                          style: {
                            position: 'relative',
                            minWidth: 0,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          },
                        },
                        item.key,
                      ),
                      createElement(
                        'span',
                        {
                          style: {
                            position: 'relative',
                            flexShrink: 0,
                            fontFamily: FONT_MONO,
                            fontSize: 11,
                            fontWeight: 600,
                            fontVariantNumeric: 'tabular-nums',
                          },
                        },
                        formatCompact(item.value),
                      ),
                    ),
                  )),
            );
          }),
        )
      : null,
  );
}
