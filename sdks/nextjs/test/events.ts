import { trackEvent } from '../dist/index.js';

declare module '../dist/index.js' {
  interface TrackdockEvents {
    signup: { plan: 'free' | 'paid' };
    ready: { source?: string };
  }
}

trackEvent('signup', { plan: 'paid' });
trackEvent('ready');
// @ts-expect-error signup requires properties.
trackEvent('signup');
// @ts-expect-error plan must be a known value.
trackEvent('signup', { plan: 'unknown' });
// @ts-expect-error event names must be declared.
trackEvent('spelling_error');
