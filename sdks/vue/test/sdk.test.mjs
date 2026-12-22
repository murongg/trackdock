import assert from 'node:assert/strict';
import test from 'node:test';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import {
  createTrackdock,
  TrackdockBadge,
  TrackdockCounter,
  TrackdockPlugin,
  TrackdockRealtime,
  useTrackdock,
} from '../dist/index.js';

test('Vue installs a client scoped to each app', async () => {
  const client = createTrackdock({ clientId: 'td_pub_synth' });
  const app = createSSRApp({
    setup() {
      assert.equal(useTrackdock(), client);
      return () => 'connected';
    },
  });
  app.use(TrackdockPlugin, client);
  assert.equal(await renderToString(app), 'connected');
  assert.throws(() => createSSRApp({}).runWithContext(useTrackdock), /TrackdockPlugin/);
});

test('Vue widget components render SSR-safe markup for counter, badge, and realtime', async () => {
  const counterHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(TrackdockCounter, {
          apiUrl: 'https://analytics.example.test',
          shareId: 'wgt_vue_cnt',
          theme: 'dark',
          label: 'online',
        }),
    }),
  );
  assert.ok(counterHtml.includes('role="status"'));
  assert.ok(counterHtml.includes('online'));

  const badgeHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(TrackdockBadge, {
          apiUrl: 'https://analytics.example.test',
          shareId: 'wgt_vue_bdg',
          theme: 'accent',
          accentColor: '#3b82f6',
          label: '30d views',
        }),
    }),
  );
  assert.ok(badgeHtml.includes('Trackdock'));
  assert.ok(badgeHtml.includes('30d views'));
  assert.ok(badgeHtml.includes('#3b82f6'));

  const rtHtml = await renderToString(
    createSSRApp({
      render: () =>
        h(TrackdockRealtime, {
          apiUrl: 'https://analytics.example.test',
          shareId: 'wgt_vue_rt',
          theme: 'light',
          transparent: true,
        }),
    }),
  );
  assert.ok(rtHtml.includes('Live · Last 30 minutes'));
});
