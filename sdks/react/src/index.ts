'use client';

import { createContext, useContext } from 'react';
import type { TrackdockClient } from '@trackdock/web';

export { createTrackdock, type TrackdockClient, type TrackdockOptions } from '@trackdock/web';

const context = createContext<TrackdockClient | undefined>(undefined);
export const TrackdockProvider = context.Provider;

export function useTrackdock(): TrackdockClient {
  const client = useContext(context);
  if (!client) throw new Error('useTrackdock requires a TrackdockProvider');
  return client;
}
