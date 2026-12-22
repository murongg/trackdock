export type WidgetType = 'realtime' | 'counter' | 'badge';
export type WidgetTheme = 'auto' | 'light' | 'dark';
export type BadgeTheme = WidgetTheme | 'accent';
export type WidgetSurface = 'card' | 'transparent';
export type CounterVariant = 'pill' | 'minimal';
export type BadgeStyle = 'card' | 'flat';

export interface WidgetOptionsDto {
  show_countries: boolean;
  show_referrers: boolean;
  show_paths: boolean;
  show_branding: boolean;
}

export interface ProjectWidgetDto {
  id: string;
  project_id: string;
  widget_type: WidgetType;
  token: string;
  enabled: boolean;
  options: WidgetOptionsDto;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface PublicCounterWidgetDto {
  online_visitors: number;
  active_sessions: number;
  project_name: string;
  project_domain: string;
  show_branding: boolean;
}

export interface PublicBadgeWidgetDto {
  visitors_30d: number;
  project_name: string;
  project_domain: string;
  show_branding: boolean;
}

export interface PublicWidgetBreakdownItem {
  key: string;
  value: number;
}

export interface PublicRealtimeWidgetDto {
  online_visitors: number;
  active_sessions: number;
  per_minute: number[];
  countries: PublicWidgetBreakdownItem[];
  referrers: PublicWidgetBreakdownItem[];
  paths: PublicWidgetBreakdownItem[];
  options: WidgetOptionsDto;
  project_name: string;
  project_domain: string;
  show_branding: boolean;
}

export const DEFAULT_WIDGET_ACCENT = '#10b981';

export const WIDGET_ACCENT_PRESETS: ReadonlyArray<{ label: string; hex: string }> = [
  { label: 'Emerald', hex: '#10b981' },
  { label: 'Blue', hex: '#3b82f6' },
  { label: 'Violet', hex: '#8b5cf6' },
  { label: 'Amber', hex: '#f59e0b' },
  { label: 'Rose', hex: '#f43f5e' },
] as const;

export function sanitizeWidgetHex(raw: string | null | undefined, fallback = DEFAULT_WIDGET_ACCENT): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return fallback;
  const stripped = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  if (/^[0-9a-fA-F]{6}$/.test(stripped)) {
    return `#${stripped.toLowerCase()}`;
  }
  return fallback;
}

export function contrastTextColor(hex: string): '#ffffff' | '#09090b' {
  const clean = sanitizeWidgetHex(hex).slice(1);
  const chan = (offset: number) => {
    const v = parseInt(clean.slice(offset, offset + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * chan(0) + 0.7152 * chan(2) + 0.0722 * chan(4);
  return lum > 0.42 ? '#09090b' : '#ffffff';
}

export function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export interface EmbedAppearanceParams {
  theme?: BadgeTheme;
  bg?: WidgetSurface;
  color?: string;
  style?: CounterVariant | BadgeStyle;
  label?: string;
  showBranding?: boolean;
}

export function buildWidgetEmbedUrl(
  origin: string,
  type: WidgetType,
  token: string,
  params: EmbedAppearanceParams = {},
): string {
  const base = origin.replace(/\/+$/, '');
  const qs = new URLSearchParams();
  qs.set('shareId', token);
  if (params.theme && params.theme !== 'auto') {
    qs.set('theme', params.theme);
  } else if (type === 'badge' && params.theme === 'auto') {
    qs.set('theme', 'auto');
  }
  if (params.bg === 'transparent' && type !== 'badge') {
    qs.set('bg', 'transparent');
  }
  const color = sanitizeWidgetHex(params.color, DEFAULT_WIDGET_ACCENT);
  if (color !== DEFAULT_WIDGET_ACCENT) {
    qs.set('color', color);
  }
  if (type === 'counter' && params.style === 'minimal') {
    qs.set('style', 'minimal');
  }
  if (params.label?.trim()) {
    qs.set('label', params.label.trim().slice(0, 24));
  }
  if (params.showBranding === false) {
    qs.set('branding', 'false');
  }
  return `${base}/widget/${type}?${qs.toString()}`;
}

export function buildBadgeSvgUrl(
  origin: string,
  token: string,
  params: {
    style?: BadgeStyle;
    theme?: BadgeTheme;
    color?: string;
    label?: string;
  } = {},
): string {
  const base = origin.replace(/\/+$/, '');
  const qs = new URLSearchParams();
  if (params.style && params.style !== 'card') {
    qs.set('style', params.style);
  }
  if (params.theme && params.theme !== 'dark') {
    qs.set('theme', params.theme);
  }
  const color = sanitizeWidgetHex(params.color, DEFAULT_WIDGET_ACCENT);
  if (color !== DEFAULT_WIDGET_ACCENT) {
    qs.set('color', color);
  }
  if (params.label?.trim()) {
    qs.set('label', params.label.trim().slice(0, 24));
  }
  const suffix = qs.toString();
  return `${base}/v1/public/widgets/${encodeURIComponent(token)}/badge.svg${suffix ? `?${suffix}` : ''}`;
}

export function buildWidgetIframeSnippet(
  type: WidgetType,
  embedUrl: string,
  opts: { counterStyle?: CounterVariant; transparent?: boolean } = {},
): string {
  if (type === 'counter') {
    const height = opts.counterStyle === 'minimal' ? 28 : 36;
    return `<iframe src="${embedUrl}" width="260" height="${height}" frameborder="0" style="border:none;overflow:hidden;background:transparent;" loading="lazy" title="Trackdock Live Visitors"></iframe>`;
  }
  if (type === 'badge') {
    return `<a href="https://trackdock.dev" target="_blank" rel="noopener noreferrer" style="display:inline-block;line-height:0;border-radius:12px;overflow:hidden;">\n  <iframe src="${embedUrl}" width="252" height="52" frameborder="0" style="border:none;overflow:hidden;pointer-events:none;background:transparent;" loading="lazy" title="Trackdock Analytics Badge"></iframe>\n</a>`;
  }
  const bgStyle = opts.transparent ? 'background:transparent;' : 'border-radius:14px;';
  return `<iframe src="${embedUrl}" width="100%" height="390" frameborder="0" style="border:none;${bgStyle}" loading="lazy" title="Trackdock Realtime Analytics"></iframe>`;
}

export function buildWidgetReactSnippet(
  type: WidgetType,
  origin: string,
  token: string,
  params: EmbedAppearanceParams = {},
): string {
  const base = origin.replace(/\/+$/, '');
  const color = sanitizeWidgetHex(params.color, DEFAULT_WIDGET_ACCENT);
  const props: string[] = [
    `apiUrl="${base}"`,
    `shareId="${token}"`,
  ];
  if (params.theme) props.push(`theme="${params.theme}"`);
  if (color !== DEFAULT_WIDGET_ACCENT) props.push(`accentColor="${color}"`);
  if (params.showBranding === false) props.push(`showBranding={false}`);
  if (type === 'counter') {
    if (params.style === 'minimal') props.push(`variant="minimal"`);
    if (params.label?.trim()) props.push(`label="${params.label.trim().slice(0, 24)}"`);
    return `import { TrackdockCounter } from '@trackdock/react';\n\n<TrackdockCounter\n  ${props.join('\n  ')}\n/>`;
  }
  if (type === 'badge') {
    if (params.label?.trim()) props.push(`label="${params.label.trim().slice(0, 24)}"`);
    return `import { TrackdockBadge } from '@trackdock/react';\n\n<TrackdockBadge\n  ${props.join('\n  ')}\n/>`;
  }
  if (params.bg === 'transparent') props.push(`transparent`);
  return `import { TrackdockRealtime } from '@trackdock/react';\n\n<TrackdockRealtime\n  ${props.join('\n  ')}\n/>`;
}

export function buildWidgetVueSnippet(
  type: WidgetType,
  origin: string,
  token: string,
  params: EmbedAppearanceParams = {},
): string {
  const base = origin.replace(/\/+$/, '');
  const color = sanitizeWidgetHex(params.color, DEFAULT_WIDGET_ACCENT);
  const comp =
    type === 'counter'
      ? 'TrackdockCounter'
      : type === 'badge'
        ? 'TrackdockBadge'
        : 'TrackdockRealtime';
  const attrs: string[] = [`api-url="${base}"`, `share-id="${token}"`];
  if (params.theme) attrs.push(`theme="${params.theme}"`);
  if (color !== DEFAULT_WIDGET_ACCENT) attrs.push(`accent-color="${color}"`);
  if (params.showBranding === false) attrs.push(':show-branding="false"');
  if (type === 'counter' && params.style === 'minimal') attrs.push('variant="minimal"');
  if (type !== 'realtime' && params.label?.trim()) {
    attrs.push(`label="${params.label.trim().slice(0, 24)}"`);
  }
  if (type === 'realtime' && params.bg === 'transparent') attrs.push(':transparent="true"');
  return `<script setup lang="ts">\nimport { ${comp} } from '@trackdock/vue';\n</script>\n\n<template>\n  <${comp}\n    ${attrs.join('\n    ')}\n  />\n</template>`;
}

export function buildWidgetSolidSnippet(
  type: WidgetType,
  origin: string,
  token: string,
  params: EmbedAppearanceParams = {},
): string {
  return buildWidgetReactSnippet(type, origin, token, params).replace(
    "'@trackdock/react'",
    "'@trackdock/solid'",
  );
}

export function buildWidgetWebComponentSnippet(
  type: WidgetType,
  origin: string,
  token: string,
  params: EmbedAppearanceParams = {},
): string {
  const base = origin.replace(/\/+$/, '');
  const color = sanitizeWidgetHex(params.color, DEFAULT_WIDGET_ACCENT);
  const tag = `trackdock-${type}`;
  const attrs: string[] = [`api-url="${base}"`, `share-id="${token}"`];
  if (params.theme) attrs.push(`theme="${params.theme}"`);
  if (color !== DEFAULT_WIDGET_ACCENT) attrs.push(`accent-color="${color}"`);
  if (params.showBranding === false) attrs.push('show-branding="false"');
  if (type === 'counter' && params.style === 'minimal') attrs.push('variant="minimal"');
  if (type !== 'realtime' && params.label?.trim()) {
    attrs.push(`label="${params.label.trim().slice(0, 24)}"`);
  }
  if (type === 'realtime' && params.bg === 'transparent') attrs.push('transparent');
  return `<!-- Works in Astro, Svelte, Vanilla HTML, WordPress & Webflow -->\n<script type="module">\n  import { registerTrackdockWidgets } from '@trackdock/web';\n  registerTrackdockWidgets();\n</script>\n\n<${tag}\n  ${attrs.join('\n  ')}\n></${tag}>`;
}

export function buildBadgeMarkdownSnippet(
  origin: string,
  token: string,
  params: { style?: BadgeStyle; theme?: BadgeTheme; color?: string; label?: string } = {},
): string {
  const svgUrl = buildBadgeSvgUrl(origin, token, params);
  return `[![Analytics by Trackdock](${svgUrl})](https://trackdock.dev)`;
}
