import { inject, type InjectionKey, type Plugin } from 'vue';
import type { TrackdockClient } from '@trackdock/web';

export { createTrackdock, type TrackdockClient, type TrackdockOptions } from '@trackdock/web';

const key: InjectionKey<TrackdockClient> = Symbol('Trackdock');
export const TrackdockPlugin: Plugin<[TrackdockClient]> = {
  install(app, client) {
    app.provide(key, client);
  },
};

export function useTrackdock(): TrackdockClient {
  const client = inject(key, undefined);
  if (!client) throw new Error('useTrackdock requires app.use(TrackdockPlugin, client)');
  return client;
}

export { TrackdockBadge, TrackdockCounter, TrackdockRealtime } from './widgets.js';
export type {
  TrackdockBadgeTheme,
  TrackdockCounterVariant,
  TrackdockWidgetTheme,
} from '@trackdock/web';
