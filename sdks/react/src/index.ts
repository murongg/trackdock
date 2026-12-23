'use client';

import { createContext, useContext, useEffect } from 'react';
import { createTrackdock, type TrackdockClient, type TrackdockOptions } from '@trackdock/web';

export { createTrackdock, type TrackdockClient, type TrackdockOptions } from '@trackdock/web';
export {
  TrackdockBadge,
  TrackdockCounter,
  TrackdockRealtime,
  type TrackdockBadgeProps,
  type TrackdockBadgeTheme,
  type TrackdockCounterProps,
  type TrackdockRealtimeProps,
  type TrackdockWidgetTheme,
} from './widgets.js';

export type TrackdockProps = Pick<TrackdockOptions,
  | 'clientId'
  | 'apiUrl'
  | 'trackScreenViews'
  | 'trackOutgoingLinks'
  | 'trackAttributes'
  | 'excludePaths'
  | 'redactParams'
  | 'cookieless'
  | 'disabled'
  | 'globalProperties'
  | 'maxBatchSize'
  | 'flushIntervalMs'
  | 'maxRetries'
  | 'initialRetryDelayMs'
>;

function safeSerialize(value: unknown, fallback: string): string {
  try {
    return JSON.stringify(value) ?? fallback;
  } catch {
    return fallback;
  }
}

export function Trackdock({
  clientId,
  apiUrl,
  trackScreenViews,
  trackOutgoingLinks,
  trackAttributes,
  excludePaths,
  redactParams,
  cookieless,
  disabled,
  globalProperties,
  maxBatchSize,
  flushIntervalMs,
  maxRetries,
  initialRetryDelayMs,
}: TrackdockProps): null {
  const paths = safeSerialize(excludePaths ?? [], '[]');
  const params = safeSerialize(redactParams ?? [], '[]');
  const serializedGlobalProps = globalProperties ? safeSerialize(globalProperties, '') : '';
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let cancelled = false;
    // React Strict Mode cleans up the first effect before the microtask can send a page view.
    queueMicrotask(() => {
      if (cancelled) return;
      try {
        const client = createTrackdock({
          clientId,
          apiUrl,
          trackScreenViews,
          trackOutgoingLinks,
          trackAttributes,
          excludePaths: JSON.parse(paths),
          redactParams: JSON.parse(params),
          cookieless,
          disabled,
          ...(serializedGlobalProps ? { globalProperties: JSON.parse(serializedGlobalProps) } : {}),
          maxBatchSize,
          flushIntervalMs,
          maxRetries,
          initialRetryDelayMs,
        });
        dispose = () => client.destroy();
      } catch {
        // Analytics initialization must never break React rendering or effects.
      }
    });
    return () => {
      cancelled = true;
      try {
        dispose?.();
      } catch {
        // Ignore cleanup errors.
      }
    };
  }, [
    clientId,
    apiUrl,
    trackScreenViews,
    trackOutgoingLinks,
    trackAttributes,
    paths,
    params,
    cookieless,
    disabled,
    serializedGlobalProps,
    maxBatchSize,
    flushIntervalMs,
    maxRetries,
    initialRetryDelayMs,
  ]);
  return null;
}

const context = createContext<TrackdockClient | undefined>(undefined);
export const TrackdockProvider = context.Provider;

export function useTrackdock(): TrackdockClient {
  const client = useContext(context);
  if (!client) throw new Error('useTrackdock requires a TrackdockProvider');
  return client;
}
