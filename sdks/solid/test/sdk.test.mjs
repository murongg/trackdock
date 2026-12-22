import assert from 'node:assert/strict';
import test from 'node:test';
import { createComponent } from 'solid-js';
import { renderToString } from 'solid-js/web';
import {
  createTrackdock,
  TrackdockBadge,
  TrackdockCounter,
  TrackdockProvider,
  TrackdockRealtime,
  useTrackdock,
} from '../dist/index.js';

test('Solid resolves the client inside its provider only', () => {
  const client = createTrackdock({ clientId: 'td_pub_synth' });
  const html = renderToString(() => createComponent(TrackdockProvider, {
    value: client,
    get children() {
      assert.equal(useTrackdock(), client);
      return 'connected';
    },
  }));
  assert.equal(html, 'connected');
  assert.throws(() => useTrackdock(), /TrackdockProvider/);
});

test('Solid widget components render SSR-safe markup for counter, badge, and realtime', () => {
  const counterHtml = renderToString(() =>
    createComponent(TrackdockCounter, {
      apiUrl: 'https://analytics.example.test',
      shareId: 'wgt_solid_cnt',
      theme: 'dark',
      label: 'watching',
    }),
  );
  assert.ok(counterHtml.includes('role="status"'));
  assert.ok(counterHtml.includes('watching'));

  const badgeHtml = renderToString(() =>
    createComponent(TrackdockBadge, {
      apiUrl: 'https://analytics.example.test',
      shareId: 'wgt_solid_bdg',
      theme: 'accent',
      accentColor: '#8b5cf6',
      label: '30d users',
    }),
  );
  assert.ok(badgeHtml.includes('Trackdock'));
  assert.ok(badgeHtml.includes('30d users'));
  assert.ok(badgeHtml.includes('#8b5cf6'));

  const rtHtml = renderToString(() =>
    createComponent(TrackdockRealtime, {
      apiUrl: 'https://analytics.example.test',
      shareId: 'wgt_solid_rt',
      theme: 'light',
      transparent: true,
    }),
  );
  assert.ok(rtHtml.includes('Live · Last 30 minutes'));
});
