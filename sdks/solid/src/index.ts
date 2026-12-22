import { createContext, useContext } from 'solid-js';
import type { TrackdockClient } from '@trackdock/web';

export { createTrackdock, type TrackdockClient, type TrackdockOptions } from '@trackdock/web';

const context = createContext<TrackdockClient>();
export const TrackdockProvider = context.Provider;

export function useTrackdock(): TrackdockClient {
  const client = useContext(context);
  if (!client) throw new Error('useTrackdock requires a TrackdockProvider');
  return client;
}

export {
  TrackdockBadge,
  TrackdockCounter,
  TrackdockRealtime,
  type TrackdockBadgeProps,
  type TrackdockCounterProps,
  type TrackdockRealtimeProps,
} from './widgets.js';
export type {
  TrackdockBadgeTheme,
  TrackdockCounterVariant,
  TrackdockWidgetTheme,
} from '@trackdock/web';
