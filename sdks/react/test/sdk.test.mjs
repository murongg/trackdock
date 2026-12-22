import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import * as sdk from '../dist/index.js';

const { createTrackdock, TrackdockProvider, useTrackdock } = sdk;

test('Trackdock can be rendered on the server with browser privacy and retry options', () => {
  assert.equal(typeof sdk.Trackdock, 'function');
  assert.equal(renderToString(createElement(sdk.Trackdock, {
    clientId: 'td_pub_synth',
    apiUrl: '/api/t/e',
    excludePaths: ['/admin/*'],
    redactParams: ['invite'],
    trackScreenViews: true,
    cookieless: true,
    disabled: false,
    globalProperties: { plan: 'pro' },
    maxRetries: 2,
    initialRetryDelayMs: 500,
  })), '');
});

test('React resolves the nearest client and rejects a missing provider', () => {
  const client = createTrackdock({ clientId: 'td_pub_synth' });
  function Child() {
    assert.equal(useTrackdock(), client);
    return 'connected';
  }
  assert.equal(renderToString(createElement(TrackdockProvider, { value: client }, createElement(Child))), 'connected');
  assert.throws(() => renderToString(createElement(Child)), /TrackdockProvider/);
});

test('Embeddable widget components render SSR-safe markup for light, dark, and accent themes', () => {
  const counterHtml = renderToString(
    createElement(sdk.TrackdockCounter, {
      apiUrl: 'https://analytics.example.test',
      shareId: 'wgt_counter_synth',
      theme: 'dark',
      label: 'reading now',
    }),
  );
  assert.ok(counterHtml.includes('role="status"'));
  assert.ok(counterHtml.includes('reading now'));
  assert.ok(counterHtml.includes('Powered by Trackdock'));

  const hiddenBrandHtml = renderToString(
    createElement(sdk.TrackdockCounter, {
      apiUrl: 'https://analytics.example.test',
      shareId: 'wgt_counter_synth',
      showBranding: false,
    }),
  );
  assert.ok(!hiddenBrandHtml.includes('Powered by Trackdock'));

  const badgeHtml = renderToString(
    createElement(sdk.TrackdockBadge, {
      apiUrl: 'https://analytics.example.test',
      shareId: 'wgt_badge_synth',
      theme: 'accent',
      accentColor: '#3b82f6',
      label: '30d visits',
    }),
  );
  assert.ok(badgeHtml.includes('Trackdock'));
  assert.ok(badgeHtml.includes('30d visits'));
  assert.ok(badgeHtml.includes('#3b82f6'));

  const realtimeHtml = renderToString(
    createElement(sdk.TrackdockRealtime, {
      apiUrl: 'https://analytics.example.test',
      shareId: 'wgt_rt_synth',
      theme: 'light',
      transparent: true,
    }),
  );
  assert.ok(realtimeHtml.includes('Live · Last 30 minutes'));
  assert.ok(realtimeHtml.includes('30m ago'));
});

test('Trackdock component does not throw during render when globalProperties are unserializable', () => {
  const circular = { plan: 'pro' };
  circular.self = circular;
  assert.doesNotThrow(() =>
    renderToString(
      createElement(sdk.Trackdock, {
        clientId: 'td_pub_synth',
        globalProperties: circular,
      }),
    ),
  );
});
