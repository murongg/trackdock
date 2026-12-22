import { createEffect, onCleanup, type JSX } from 'solid-js';
import { isServer, ssr } from 'solid-js/web';
import {
  mountTrackdockBadge,
  mountTrackdockCounter,
  mountTrackdockRealtime,
  renderBadgeWidgetHtml,
  renderCounterWidgetHtml,
  renderRealtimeWidgetHtml,
  resolveWidgetTheme,
  type TrackdockBadgeWidgetOptions,
  type TrackdockCounterWidgetOptions,
  type TrackdockRealtimeWidgetOptions,
} from '@trackdock/web';

export interface TrackdockCounterProps extends TrackdockCounterWidgetOptions {
  class?: string;
}

export interface TrackdockBadgeProps extends TrackdockBadgeWidgetOptions {
  class?: string;
}

export interface TrackdockRealtimeProps extends TrackdockRealtimeWidgetOptions {
  class?: string;
}

export function TrackdockCounter(props: TrackdockCounterProps): JSX.Element {
  if (isServer) {
    const html = renderCounterWidgetHtml(null, props, resolveWidgetTheme(props.theme ?? 'auto'));
    return ssr(`<span style="display:inline-flex">${html}</span>`) as unknown as JSX.Element;
  }
  const el = document.createElement('span');
  el.style.display = 'inline-flex';
  createEffect(() => {
    if (props.class) el.className = props.class;
    const handle = mountTrackdockCounter(el, {
      apiUrl: props.apiUrl,
      shareId: props.shareId,
      theme: props.theme,
      variant: props.variant,
      accentColor: props.accentColor,
      label: props.label,
      showBranding: props.showBranding,
      pollIntervalMs: props.pollIntervalMs,
    });
    onCleanup(() => handle.destroy());
  });
  return el;
}

export function TrackdockBadge(props: TrackdockBadgeProps): JSX.Element {
  if (isServer) {
    const baseTheme = props.theme === 'accent' ? 'dark' : (props.theme ?? 'dark');
    const html = renderBadgeWidgetHtml(null, props, resolveWidgetTheme(baseTheme));
    return ssr(`<span style="display:inline-flex">${html}</span>`) as unknown as JSX.Element;
  }
  const el = document.createElement('span');
  el.style.display = 'inline-flex';
  createEffect(() => {
    if (props.class) el.className = props.class;
    const handle = mountTrackdockBadge(el, {
      apiUrl: props.apiUrl,
      shareId: props.shareId,
      theme: props.theme,
      accentColor: props.accentColor,
      label: props.label,
      showBranding: props.showBranding,
      href: props.href,
    });
    onCleanup(() => handle.destroy());
  });
  return el;
}

export function TrackdockRealtime(props: TrackdockRealtimeProps): JSX.Element {
  if (isServer) {
    const html = renderRealtimeWidgetHtml(null, props, resolveWidgetTheme(props.theme ?? 'auto'));
    return ssr(`<div>${html}</div>`) as unknown as JSX.Element;
  }
  const el = document.createElement('div');
  createEffect(() => {
    if (props.class) el.className = props.class;
    const handle = mountTrackdockRealtime(el, {
      apiUrl: props.apiUrl,
      shareId: props.shareId,
      theme: props.theme,
      accentColor: props.accentColor,
      transparent: props.transparent,
      pollIntervalMs: props.pollIntervalMs,
    });
    onCleanup(() => handle.destroy());
  });
  return el;
}
