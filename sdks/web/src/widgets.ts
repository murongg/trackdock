export type TrackdockWidgetTheme = 'auto' | 'light' | 'dark';
export type TrackdockBadgeTheme = TrackdockWidgetTheme | 'accent';
export type TrackdockCounterVariant = 'pill' | 'minimal';

export interface TrackdockCounterWidgetData {
  online_visitors: number;
  active_sessions: number;
  project_name: string;
  project_domain: string;
  show_branding: boolean;
}

export interface TrackdockBadgeWidgetData {
  visitors_30d: number;
  project_name: string;
  project_domain: string;
  show_branding: boolean;
}

export interface TrackdockRealtimeWidgetData {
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

export interface TrackdockCounterWidgetOptions {
  apiUrl: string;
  shareId: string;
  theme?: TrackdockWidgetTheme;
  variant?: TrackdockCounterVariant;
  accentColor?: string;
  label?: string;
  showBranding?: boolean;
  pollIntervalMs?: number;
}

export interface TrackdockBadgeWidgetOptions {
  apiUrl: string;
  shareId: string;
  theme?: TrackdockBadgeTheme;
  accentColor?: string;
  label?: string;
  showBranding?: boolean;
  href?: string;
}

export interface TrackdockRealtimeWidgetOptions {
  apiUrl: string;
  shareId: string;
  theme?: TrackdockWidgetTheme;
  accentColor?: string;
  transparent?: boolean;
  showBranding?: boolean;
  pollIntervalMs?: number;
}

export interface WidgetMountHandle {
  destroy(): void;
}

export const DEFAULT_WIDGET_ACCENT = '#10b981';
const FONT_SANS = 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
const FONT_MONO = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

export function sanitizeWidgetColor(raw: string | undefined, fallback = DEFAULT_WIDGET_ACCENT): string {
  const trimmed = (raw ?? '').trim();
  const stripped = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  return /^[0-9a-fA-F]{6}$/.test(stripped) ? `#${stripped.toLowerCase()}` : fallback;
}

export function contrastWidgetText(hex: string): '#ffffff' | '#09090b' {
  const clean = sanitizeWidgetColor(hex).slice(1);
  const chan = (offset: number) => {
    const v = parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * chan(0) + 0.7152 * chan(2) + 0.0722 * chan(4);
  return lum > 0.42 ? '#09090b' : '#ffffff';
}

export function formatCompactVisitors(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function escapeWidgetHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function detectHostDarkMode(): boolean {
  if (typeof document !== 'undefined' && document.documentElement) {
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

export function resolveWidgetTheme(theme: TrackdockWidgetTheme = 'auto'): 'light' | 'dark' {
  if (theme === 'light' || theme === 'dark') return theme;
  return detectHostDarkMode() ? 'dark' : 'light';
}

export function observeHostTheme(
  theme: TrackdockWidgetTheme,
  onChange: (resolved: 'light' | 'dark') => void,
): () => void {
  if (theme !== 'auto') {
    onChange(theme);
    return () => {};
  }
  const notify = () => onChange(detectHostDarkMode() ? 'dark' : 'light');
  notify();

  const mq =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;
  mq?.addEventListener('change', notify);

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.documentElement) {
    observer = new MutationObserver(notify);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme'],
    });
  }
  return () => {
    mq?.removeEventListener('change', notify);
    observer?.disconnect();
  };
}

export function buildWidgetApiEndpoint(
  apiUrl: string,
  shareId: string,
  type: 'counter' | 'badge' | 'realtime',
): string {
  return `${apiUrl.replace(/\/+$/, '')}/v1/public/widgets/${encodeURIComponent(shareId)}/${type}`;
}

const DEFAULT_WIDGET_FETCH_TIMEOUT_MS = 5_000;

async function fetchWidgetJson<T>(
  url: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  timeoutMs = DEFAULT_WIDGET_FETCH_TIMEOUT_MS,
): Promise<T | null> {
  if (typeof fetchImpl !== 'function') return null;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
  const timer =
    controller && timeoutMs > 0
      ? setTimeout(() => controller.abort(), timeoutMs)
      : undefined;
  try {
    const res = await fetchImpl(url, controller ? { signal: controller.signal } : undefined);
    if (!res.ok) return null;
    return (await res.json()) as T;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function fetchCounterWidget(
  apiUrl: string,
  shareId: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<TrackdockCounterWidgetData | null> {
  return fetchWidgetJson<TrackdockCounterWidgetData>(
    buildWidgetApiEndpoint(apiUrl, shareId, 'counter'),
    fetchImpl,
  );
}

export async function fetchBadgeWidget(
  apiUrl: string,
  shareId: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<TrackdockBadgeWidgetData | null> {
  return fetchWidgetJson<TrackdockBadgeWidgetData>(
    buildWidgetApiEndpoint(apiUrl, shareId, 'badge'),
    fetchImpl,
  );
}

export async function fetchRealtimeWidget(
  apiUrl: string,
  shareId: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<TrackdockRealtimeWidgetData | null> {
  return fetchWidgetJson<TrackdockRealtimeWidgetData>(
    buildWidgetApiEndpoint(apiUrl, shareId, 'realtime'),
    fetchImpl,
  );
}

function renderRadarSvg(
  accent: string,
  mode: 'light' | 'dark' | 'accent',
  accentFg?: string,
  size = 30,
): string {
  const isLight = mode === 'light';
  const isAccent = mode === 'accent';
  const fg = isAccent ? accentFg ?? '#ffffff' : isLight ? '#09090b' : '#f4f4f5';
  const ringInner = isAccent ? accentFg ?? '#ffffff' : '#71717a';
  const needle = isAccent ? accentFg ?? '#ffffff' : accent;
  const bg = isAccent ? 'rgba(0,0,0,0.18)' : isLight ? '#ffffff' : '#111114';
  const stroke = isAccent
    ? 'rgba(255,255,255,0.28)'
    : isLight
      ? 'rgba(9,9,11,0.14)'
      : 'rgba(255,255,255,0.16)';
  return `<svg width="${size}" height="${size}" viewBox="0 0 64 64" fill="none" aria-hidden="true" style="flex-shrink:0;display:block;"><rect x="1.5" y="1.5" width="61" height="61" rx="15" fill="${bg}" stroke="${stroke}" stroke-width="2.5"/><path d="M49.5 29.2A17.7 17.7 0 1 1 34.8 14.5" stroke="${fg}" stroke-width="4.2" stroke-linecap="round"/><path d="M41.8 33.4A10 10 0 1 1 30.6 22.2" stroke="${ringInner}" stroke-opacity="${isAccent ? '0.55' : '1'}" stroke-width="3.8" stroke-linecap="round"/><path d="M32 32L44.2 19.8" stroke="${needle}" stroke-width="4.2" stroke-linecap="round"/><circle cx="46.2" cy="17.8" r="4.2" fill="${needle}"/><circle cx="32" cy="32" r="4.4" fill="${fg}"/></svg>`;
}

export function renderCounterWidgetHtml(
  data: TrackdockCounterWidgetData | null,
  options: Omit<TrackdockCounterWidgetOptions, 'apiUrl' | 'shareId'>,
  resolvedTheme: 'light' | 'dark',
): string {
  const isDark = resolvedTheme === 'dark';
  const accent = sanitizeWidgetColor(options.accentColor);
  const label = escapeWidgetHtml((options.label ?? 'online now').trim() || 'online now');
  const count = (data?.online_visitors ?? 0).toLocaleString();
  const variant = options.variant === 'minimal' ? 'minimal' : 'pill';
  const showBranding = options.showBranding ?? data?.show_branding ?? true;

  const containerStyle =
    variant === 'minimal'
      ? `display:inline-flex;align-items:center;gap:7px;height:24px;font-family:${FONT_SANS};font-size:12px;font-weight:500;white-space:nowrap;color:${isDark ? '#e4e4e7' : '#27272a'};`
      : `display:inline-flex;align-items:center;gap:8px;height:32px;padding:0 10px 0 12px;border-radius:9999px;font-family:${FONT_SANS};font-size:12px;font-weight:500;white-space:nowrap;background:${isDark ? 'rgba(20,20,24,0.92)' : '#ffffff'};border:1px solid ${isDark ? 'rgba(255,255,255,0.12)' : 'rgba(9,9,11,0.12)'};color:${isDark ? '#f4f4f5' : '#09090b'};box-shadow:${isDark ? '0 1px 2px rgba(0,0,0,0.25)' : '0 1px 2px rgba(0,0,0,0.05)'};`;

  const brandHtml = !showBranding
    ? ''
    : variant === 'minimal'
      ? `<a href="https://trackdock.dev" target="_blank" rel="noopener noreferrer" title="Powered by Trackdock" aria-label="Powered by Trackdock" style="display:inline-flex;align-items:center;gap:5px;flex-shrink:0;opacity:0.75;color:inherit;text-decoration:none;">${renderRadarSvg(accent, resolvedTheme, undefined, 14)}<span style="font-size:11px;font-weight:600;letter-spacing:-0.01em;">Trackdock</span></a>`
      : `<span aria-hidden="true" style="width:1px;height:14px;background:currentColor;opacity:0.16;flex-shrink:0;"></span><a href="https://trackdock.dev" target="_blank" rel="noopener noreferrer" title="Powered by Trackdock" aria-label="Powered by Trackdock" style="display:inline-flex;align-items:center;gap:5px;flex-shrink:0;opacity:0.82;color:inherit;text-decoration:none;">${renderRadarSvg(accent, resolvedTheme, undefined, 15)}<span style="font-size:11px;font-weight:600;letter-spacing:-0.01em;">Trackdock</span></a>`;

  return `<span role="status" aria-atomic="true" style="${containerStyle}"><span aria-hidden="true" style="width:8px;height:8px;border-radius:9999px;background:${accent};box-shadow:0 0 0 3px ${accent}33;flex-shrink:0;"></span><span style="font-family:${FONT_MONO};font-weight:600;font-variant-numeric:tabular-nums;">${count}</span><span style="opacity:0.68;">${label}</span>${brandHtml}</span>`;
}

export function renderBadgeWidgetHtml(
  data: TrackdockBadgeWidgetData | null,
  options: Omit<TrackdockBadgeWidgetOptions, 'apiUrl' | 'shareId'>,
  resolvedTheme: 'light' | 'dark',
): string {
  const mode: 'light' | 'dark' | 'accent' = options.theme === 'accent' ? 'accent' : resolvedTheme;
  const accent = sanitizeWidgetColor(options.accentColor);
  const accentFg = contrastWidgetText(accent);
  const showBranding = options.showBranding ?? data?.show_branding ?? true;
  const title = escapeWidgetHtml(
    showBranding ? 'Trackdock' : data?.project_domain || data?.project_name || 'Analytics',
  );
  const eyebrow = showBranding ? 'VERIFIED BY' : 'ANALYTICS';
  const label = escapeWidgetHtml((options.label ?? '30d visitors').trim() || '30d visitors');
  const count = data ? formatCompactVisitors(data.visitors_30d) : '—';
  const href = escapeWidgetHtml(options.href ?? 'https://trackdock.dev');

  const colors =
    mode === 'accent'
      ? `background:${accent};border:1px solid rgba(255,255,255,0.2);color:${accentFg};`
      : mode === 'light'
        ? 'background:#ffffff;border:1px solid rgba(9,9,11,0.12);color:#09090b;'
        : 'background:#09090b;border:1px solid rgba(255,255,255,0.13);color:#f4f4f5;';

  return `<a href="${href}" target="_blank" rel="noopener noreferrer" role="status" aria-atomic="true" style="display:inline-flex;align-items:center;gap:10px;width:252px;height:52px;padding:0 12px;border-radius:12px;text-decoration:none;font-family:${FONT_SANS};box-sizing:border-box;${colors}">${renderRadarSvg(accent, mode, accentFg)}<span style="display:flex;flex-direction:column;min-width:0;flex:1;line-height:1.15;"><span style="font-size:9px;font-weight:600;letter-spacing:0.08em;opacity:0.65;">${eyebrow}</span><span style="font-size:13.5px;font-weight:600;margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${title}</span></span><span aria-hidden="true" style="width:1px;height:24px;background:currentColor;opacity:0.16;flex-shrink:0;"></span><span style="display:flex;flex-direction:column;align-items:flex-end;flex-shrink:0;line-height:1.15;"><span style="font-family:${FONT_MONO};font-size:14px;font-weight:700;font-variant-numeric:tabular-nums;">${count}</span><span style="font-size:9.5px;opacity:0.65;margin-top:2px;white-space:nowrap;">${label}</span></span></a>`;
}

export function renderRealtimeWidgetHtml(
  data: TrackdockRealtimeWidgetData | null,
  options: Omit<TrackdockRealtimeWidgetOptions, 'apiUrl' | 'shareId'>,
  resolvedTheme: 'light' | 'dark',
): string {
  const isDark = resolvedTheme === 'dark';
  const accent = sanitizeWidgetColor(options.accentColor);
  const borderColor = isDark ? 'rgba(255,255,255,0.09)' : 'rgba(9,9,11,0.09)';
  const fg = isDark ? '#f4f4f5' : '#09090b';
  const bg = options.transparent ? 'transparent' : isDark ? '#0b0b0e' : '#ffffff';
  const border = options.transparent ? 'none' : `1px solid ${borderColor}`;
  const bars = data?.per_minute?.length === 30 ? data.per_minute : Array(30).fill(0);
  const maxBar = Math.max(...bars, 1);

  const barsHtml = bars
    .map((val, idx) => {
      const h = val > 0 ? `${Math.max(12, Math.round((val / maxBar) * 100))}%` : '3px';
      const fill = val > 0 ? accent : 'currentColor';
      const op = val > 0 ? '0.88' : '0.12';
      return `<div title="${30 - idx}m ago: ${val}" style="height:${h};border-radius:2px 2px 1px 1px;background:${fill};opacity:${op};"></div>`;
    })
    .join('');

  const cols: Array<{ title: string; items: Array<{ key: string; value: number }> }> = [];
  if (data) {
    if (data.options.show_countries) cols.push({ title: 'Countries', items: data.countries });
    if (data.options.show_referrers) cols.push({ title: 'Referrers', items: data.referrers });
    if (data.options.show_paths) cols.push({ title: 'Pages', items: data.paths });
  }

  const colsHtml =
    cols.length === 0
      ? ''
      : `<div style="display:grid;grid-template-columns:repeat(${Math.min(cols.length, 3)},minmax(0,1fr));gap:16px;padding:14px 20px 16px;">${cols
          .map((col) => {
            const top = col.items.slice(0, 5);
            const maxVal = Math.max(...top.map((r) => r.value), 1);
            const rowsHtml =
              top.length === 0
                ? `<div style="font-size:12px;opacity:0.45;padding:4px 0;">No activity yet</div>`
                : top
                    .map((item) => {
                      const pct = Math.max(8, Math.round((item.value / maxVal) * 100));
                      return `<div style="position:relative;display:flex;align-items:center;justify-content:space-between;gap:8px;height:28px;padding:0 8px;border-radius:6px;margin-bottom:4px;font-size:12px;overflow:hidden;"><span aria-hidden="true" style="position:absolute;inset:0 auto 0 0;width:${pct}%;background:${accent}1f;border-radius:6px;"></span><span style="position:relative;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeWidgetHtml(item.key)}</span><span style="position:relative;flex-shrink:0;font-family:${FONT_MONO};font-size:11px;font-weight:600;font-variant-numeric:tabular-nums;">${formatCompactVisitors(item.value)}</span></div>`;
                    })
                    .join('');
            return `<div style="min-width:0;"><div style="font-size:10px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;opacity:0.5;margin-bottom:8px;">${col.title}</div>${rowsHtml}</div>`;
          })
          .join('')}</div>`;

  const domainText = data ? escapeWidgetHtml(data.project_domain || data.project_name) : '';
  const countText = data ? data.online_visitors.toLocaleString() : '—';

  return `<section style="display:flex;flex-direction:column;border-radius:14px;overflow:hidden;font-family:${FONT_SANS};color:${fg};background:${bg};border:${border};"><div style="padding:16px 20px 14px;border-bottom:1px solid ${borderColor};"><div style="display:flex;align-items:center;justify-content:space-between;gap:8px;"><span style="display:inline-flex;align-items:center;gap:8px;font-size:11px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;opacity:0.7;"><span aria-hidden="true" style="width:8px;height:8px;border-radius:9999px;background:${accent};box-shadow:0 0 0 3px ${accent}33;"></span>Live · Last 30 minutes</span>${domainText ? `<span style="font-size:11px;opacity:0.6;">${domainText}</span>` : ''}</div><div role="status" aria-atomic="true" style="display:flex;align-items:baseline;gap:10px;margin:10px 0 12px;"><span style="font-family:${FONT_MONO};font-size:36px;font-weight:700;line-height:1;letter-spacing:-0.03em;font-variant-numeric:tabular-nums;">${countText}</span><span style="font-size:12px;opacity:0.6;">active visitors</span></div><div style="display:grid;grid-template-columns:repeat(30,1fr);align-items:end;gap:3px;height:52px;">${barsHtml}</div><div style="display:flex;justify-content:space-between;margin-top:6px;font-family:${FONT_MONO};font-size:10px;opacity:0.45;"><span>30m ago</span><span>15m ago</span><span>Now</span></div></div>${colsHtml}</section>`;
}

export interface WidgetPollingOptions {
  /** Maximum exponential backoff delay in ms after consecutive failures (default 120000). */
  maxBackoffMs?: number;
  /** Minimum base polling interval in ms (default 5000). */
  minIntervalMs?: number;
}

/**
 * Polls a widget loader while the tab is visible, applying exponential backoff on failures
 * (capped at `maxBackoffMs`) so a down analytics backend never floods host proxies or consoles.
 */
export function startWidgetPolling(
  load: () => Promise<boolean>,
  intervalMs: number,
  options: WidgetPollingOptions = {},
): () => void {
  const minMs = Math.max(1, options.minIntervalMs ?? 5_000);
  const baseMs = Math.max(minMs, intervalMs);
  const maxBackoffMs = Math.max(baseMs, options.maxBackoffMs ?? 120_000);
  let stopped = false;
  let failures = 0;
  let running = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const scheduleNext = () => {
    if (stopped) return;
    if (timer !== undefined) clearTimeout(timer);
    const delay = failures === 0 ? baseMs : Math.min(maxBackoffMs, baseMs * 2 ** failures);
    timer = setTimeout(() => {
      timer = undefined;
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void tick();
      } else {
        scheduleNext();
      }
    }, delay);
  };

  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const ok = await load();
      failures = ok ? 0 : Math.min(failures + 1, 10);
    } catch {
      failures = Math.min(failures + 1, 10);
    } finally {
      running = false;
      scheduleNext();
    }
  };

  const onVis = () => {
    if (!stopped && document.visibilityState === 'visible') {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      void tick();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVis);
  }
  void tick();

  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVis);
    }
  };
}

export function mountTrackdockCounter(
  target: HTMLElement | ShadowRoot,
  options: TrackdockCounterWidgetOptions,
): WidgetMountHandle {
  let data: TrackdockCounterWidgetData | null = null;
  let resolved = resolveWidgetTheme(options.theme ?? 'auto');
  const render = () => {
    target.innerHTML = renderCounterWidgetHtml(data, options, resolved);
  };
  render();
  const stopTheme = observeHostTheme(options.theme ?? 'auto', (next) => {
    resolved = next;
    render();
  });
  const stopPoll = startWidgetPolling(async () => {
    try {
      const next = await fetchCounterWidget(options.apiUrl, options.shareId);
      if (next) {
        data = next;
        render();
        return true;
      }
      return false;
    } catch {
      // Keep last known count on transient errors.
      return false;
    }
  }, options.pollIntervalMs ?? 15_000);
  return {
    destroy() {
      stopTheme();
      stopPoll();
    },
  };
}

export function mountTrackdockBadge(
  target: HTMLElement | ShadowRoot,
  options: TrackdockBadgeWidgetOptions,
): WidgetMountHandle {
  let data: TrackdockBadgeWidgetData | null = null;
  const baseTheme: TrackdockWidgetTheme =
    options.theme === 'accent' ? 'dark' : (options.theme ?? 'dark');
  let resolved = resolveWidgetTheme(baseTheme);
  let active = true;
  const render = () => {
    target.innerHTML = renderBadgeWidgetHtml(data, options, resolved);
  };
  render();
  const stopTheme = observeHostTheme(baseTheme, (next) => {
    resolved = next;
    render();
  });
  void fetchBadgeWidget(options.apiUrl, options.shareId)
    .then((next) => {
      if (active && next) {
        data = next;
        render();
      }
    })
    .catch(() => {});
  return {
    destroy() {
      active = false;
      stopTheme();
    },
  };
}

export function mountTrackdockRealtime(
  target: HTMLElement | ShadowRoot,
  options: TrackdockRealtimeWidgetOptions,
): WidgetMountHandle {
  let data: TrackdockRealtimeWidgetData | null = null;
  let resolved = resolveWidgetTheme(options.theme ?? 'auto');
  const render = () => {
    target.innerHTML = renderRealtimeWidgetHtml(data, options, resolved);
  };
  render();
  const stopTheme = observeHostTheme(options.theme ?? 'auto', (next) => {
    resolved = next;
    render();
  });
  const stopPoll = startWidgetPolling(async () => {
    try {
      const next = await fetchRealtimeWidget(options.apiUrl, options.shareId);
      if (next) {
        data = next;
        render();
        return true;
      }
      return false;
    } catch {
      // Keep last known state on transient errors.
      return false;
    }
  }, options.pollIntervalMs ?? 15_000);
  return {
    destroy() {
      stopTheme();
      stopPoll();
    },
  };
}

/**
 * Registers framework-agnostic Custom Elements (`<trackdock-counter>`, `<trackdock-badge>`,
 * `<trackdock-realtime>`) for Vanilla HTML, Astro, Svelte, WordPress, and Webflow.
 */
export function registerTrackdockWidgets(): void {
  if (typeof customElements === 'undefined' || typeof HTMLElement === 'undefined') return;

  const parseTheme = (v: string | null): TrackdockWidgetTheme =>
    v === 'light' || v === 'dark' || v === 'auto' ? v : 'auto';
  const parseBadgeTheme = (v: string | null): TrackdockBadgeTheme =>
    v === 'light' || v === 'dark' || v === 'auto' || v === 'accent' ? v : 'dark';
  const parseOptionalBool = (v: string | null): boolean | undefined => {
    if (v === 'false' || v === '0') return false;
    if (v === 'true' || v === '1') return true;
    return undefined;
  };

  if (!customElements.get('trackdock-counter')) {
    customElements.define(
      'trackdock-counter',
      class TrackdockCounterElement extends HTMLElement {
        static observedAttributes = ['api-url', 'share-id', 'theme', 'variant', 'accent-color', 'label', 'show-branding'];
        private handle?: WidgetMountHandle;
        private root: ShadowRoot;
        constructor() {
          super();
          this.root = this.attachShadow({ mode: 'open' });
        }
        connectedCallback() {
          this.remount();
        }
        attributeChangedCallback() {
          if (this.isConnected) this.remount();
        }
        disconnectedCallback() {
          this.handle?.destroy();
        }
        private remount() {
          this.handle?.destroy();
          const apiUrl = this.getAttribute('api-url') ?? '';
          const shareId = this.getAttribute('share-id') ?? '';
          if (!apiUrl || !shareId) return;
          this.handle = mountTrackdockCounter(this.root, {
            apiUrl,
            shareId,
            theme: parseTheme(this.getAttribute('theme')),
            variant: this.getAttribute('variant') === 'minimal' ? 'minimal' : 'pill',
            accentColor: this.getAttribute('accent-color') ?? undefined,
            label: this.getAttribute('label') ?? undefined,
            showBranding: parseOptionalBool(this.getAttribute('show-branding')),
          });
        }
      },
    );
  }

  if (!customElements.get('trackdock-badge')) {
    customElements.define(
      'trackdock-badge',
      class TrackdockBadgeElement extends HTMLElement {
        static observedAttributes = ['api-url', 'share-id', 'theme', 'accent-color', 'label', 'href', 'show-branding'];
        private handle?: WidgetMountHandle;
        private root: ShadowRoot;
        constructor() {
          super();
          this.root = this.attachShadow({ mode: 'open' });
        }
        connectedCallback() {
          this.remount();
        }
        attributeChangedCallback() {
          if (this.isConnected) this.remount();
        }
        disconnectedCallback() {
          this.handle?.destroy();
        }
        private remount() {
          this.handle?.destroy();
          const apiUrl = this.getAttribute('api-url') ?? '';
          const shareId = this.getAttribute('share-id') ?? '';
          if (!apiUrl || !shareId) return;
          this.handle = mountTrackdockBadge(this.root, {
            apiUrl,
            shareId,
            theme: parseBadgeTheme(this.getAttribute('theme')),
            accentColor: this.getAttribute('accent-color') ?? undefined,
            label: this.getAttribute('label') ?? undefined,
            href: this.getAttribute('href') ?? undefined,
            showBranding: parseOptionalBool(this.getAttribute('show-branding')),
          });
        }
      },
    );
  }

  if (!customElements.get('trackdock-realtime')) {
    customElements.define(
      'trackdock-realtime',
      class TrackdockRealtimeElement extends HTMLElement {
        static observedAttributes = ['api-url', 'share-id', 'theme', 'accent-color', 'transparent', 'show-branding'];
        private handle?: WidgetMountHandle;
        private root: ShadowRoot;
        constructor() {
          super();
          this.root = this.attachShadow({ mode: 'open' });
        }
        connectedCallback() {
          this.remount();
        }
        attributeChangedCallback() {
          if (this.isConnected) this.remount();
        }
        disconnectedCallback() {
          this.handle?.destroy();
        }
        private remount() {
          this.handle?.destroy();
          const apiUrl = this.getAttribute('api-url') ?? '';
          const shareId = this.getAttribute('share-id') ?? '';
          if (!apiUrl || !shareId) return;
          this.handle = mountTrackdockRealtime(this.root, {
            apiUrl,
            shareId,
            theme: parseTheme(this.getAttribute('theme')),
            accentColor: this.getAttribute('accent-color') ?? undefined,
            transparent: this.hasAttribute('transparent'),
            showBranding: parseOptionalBool(this.getAttribute('show-branding')),
          });
        }
      },
    );
  }
}
