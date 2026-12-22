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
  'clientId' | 'apiUrl' | 'trackScreenViews' | 'trackOutgoingLinks' | 'trackAttributes' | 'excludePaths' | 'redactParams'
>;

export function Trackdock({
  clientId, apiUrl, trackScreenViews, trackOutgoingLinks, trackAttributes, excludePaths, redactParams,
}: TrackdockProps): null {
  const paths = JSON.stringify(excludePaths ?? []);
  const params = JSON.stringify(redactParams ?? []);
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let cancelled = false;
    // React Strict Mode cleans up the first effect before the microtask can send a page view.
    queueMicrotask(() => {
      if (cancelled) return;
      const client = createTrackdock({
        clientId, apiUrl, trackScreenViews, trackOutgoingLinks, trackAttributes,
        excludePaths: JSON.parse(paths), redactParams: JSON.parse(params),
      });
      dispose = () => client.destroy();
    });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, [clientId, apiUrl, trackScreenViews, trackOutgoingLinks, trackAttributes, paths, params]);
  return null;
}

const context = createContext<TrackdockClient | undefined>(undefined);
export const TrackdockProvider = context.Provider;

export function useTrackdock(): TrackdockClient {
  const client = useContext(context);
  if (!client) throw new Error('useTrackdock requires a TrackdockProvider');
  return client;
}
