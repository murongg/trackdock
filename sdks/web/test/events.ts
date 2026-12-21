import { createTrackdock } from '../dist/index.js';

const td = createTrackdock<{ signup: { plan: 'free' | 'paid' }; ready: { source?: string } }>({
  clientId: 'td_pub_synth',
});
td.track('signup', { plan: 'paid' });
td.track('ready');
// @ts-expect-error signup requires properties.
td.track('signup');
// @ts-expect-error plan must be a known value.
td.track('signup', { plan: 'unknown' });
// @ts-expect-error event names must be declared.
td.track('spelling_error');
