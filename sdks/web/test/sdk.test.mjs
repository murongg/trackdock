import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createTrackdock,
  formatCompactVisitors,
  renderBadgeWidgetHtml,
  renderCounterWidgetHtml,
  renderRealtimeWidgetHtml,
  sanitizeWidgetColor,
} from '../dist/index.js';

test('filters excluded paths and sensitive URL parameters before flushing on pagehide', async (t) => {
  const window = new EventTarget();
  const document = new EventTarget();
  document.visibilityState = 'visible';
  document.referrer = 'https://ref.example.test/?TOKEN=synth&ok=yes';
  window.location = new URL('https://app.example.test/admin/private');
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Expected beacon delivery'); });
  const blobs = [];
  Object.assign(globalThis, { window, document });
  Object.defineProperty(globalThis.navigator, 'sendBeacon', {
    configurable: true, value: (_, blob) => { blobs.push(blob); return true; },
  });
  const client = createTrackdock({
    clientId: 'td_pub_synth', maxBatchSize: 10, excludePaths: ['/admin/*', '/signin'], redactParams: ['invite'],
  });
  try {
    client.track('excluded');
    window.location.pathname = '/administration';
    client.track('included');
    client.screenView('/signin?ok=yes');
    client.screenView('/manual?email=synth&invite=synth&ok=yes');
    window.location.pathname = '/after';
    window.dispatchEvent(new Event('pagehide'));
    assert.equal(blobs.length, 1);
    const events = JSON.parse(await blobs[0].text());
    assert.deepEqual(events.map(({ payload }) => payload.path), ['/administration', '/manual?ok=yes']);
    assert.ok(events.every(({ payload }) => payload.referrer === 'https://ref.example.test/?ok=yes'));
  } finally {
    client.destroy();
    delete globalThis.navigator.sendBeacon;
    delete globalThis.window;
    delete globalThis.document;
  }
});

test('supports OpenPanel parity methods, global props, filter hook, and batching', () => {
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body), headers: init.headers });
    return { ok: true };
  };

  const client = createTrackdock({
    clientId: 'td_pub_synth_123',
    apiUrl: 'https://analytics.example.test/e',
    globalProperties: { app_version: '1.2.0' },
    maxBatchSize: 10,
    filter: (env) => env.payload.name !== 'ignored_event',
  });

  client.identify({ profileId: 'synth_u1', email: 'u1@example.test' });
  client.track('ignored_event');
  client.track('signup', { plan: 'pro' }, { eventId: 'synth_signup_1' });
  client.increment('logins', 2);
  client.decrement('credits', 1);
  client.revenue(49, 'usd', { plan: 'pro' }, { eventId: 'synth_purchase_1' });
  client.trackAiGeneration({ model: 'gpt-4o-mini', provider: 'openai', inputTokens: 120, outputTokens: 80, costUsd: 0.001, latencyMs: 320 });
  client.flush();
  client.destroy();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://analytics.example.test/e');
  assert.equal(sent[0].headers['Content-Type'], 'text/plain;charset=UTF-8');
  assert.equal(sent[0].body.length, 6);
  assert.equal(sent[0].body[0].type, 'identify');
  assert.equal(sent[0].body[1].payload.properties.app_version, '1.2.0');
  assert.equal(sent[0].body[1].payload.properties.plan, 'pro');
  assert.equal(sent[0].body[1].payload.eventId, 'synth_signup_1');
  assert.equal(sent[0].body[3].type, 'decrement');
  assert.equal(sent[0].body[4].payload.currency, 'USD');
  assert.equal(sent[0].body[4].payload.eventId, 'synth_purchase_1');
  assert.equal(sent[0].body[5].payload.name, '$ai_generation');
});

test('widget helpers sanitize colors, escape HTML, and render light/dark/accent markup', () => {
  assert.equal(sanitizeWidgetColor('#3B82F6'), '#3b82f6');
  assert.equal(sanitizeWidgetColor('red;position:fixed'), '#10b981');
  assert.equal(formatCompactVisitors(24_100), '24.1K');

  const counter = renderCounterWidgetHtml(
    { online_visitors: 14, active_sessions: 14, project_name: 'Demo', project_domain: 'demo.test', show_branding: true },
    { variant: 'pill', label: '<b>live</b>', accentColor: '#3b82f6' },
    'dark',
  );
  assert.ok(counter.includes('role="status"'));
  assert.ok(counter.includes('&lt;b&gt;live&lt;/b&gt;'));
  assert.ok(!counter.includes('<b>live</b>'));
  assert.ok(counter.includes('Powered by Trackdock'));

  const counterNoBrand = renderCounterWidgetHtml(
    { online_visitors: 14, active_sessions: 14, project_name: 'Demo', project_domain: 'demo.test', show_branding: false },
    { variant: 'pill', label: 'online' },
    'light',
  );
  assert.ok(!counterNoBrand.includes('Powered by Trackdock'));

  const badge = renderBadgeWidgetHtml(
    { visitors_30d: 12_500, project_name: 'Demo', project_domain: 'demo.test', show_branding: true },
    { theme: 'accent', accentColor: '#fde047' },
    'dark',
  );
  assert.ok(badge.includes('12.5K'));
  assert.ok(badge.includes('#09090b'));

  const realtime = renderRealtimeWidgetHtml(
    {
      online_visitors: 7,
      active_sessions: 8,
      per_minute: Array(30).fill(1),
      countries: [{ key: 'US', value: 5 }],
      referrers: [],
      paths: [{ key: '/docs', value: 4 }],
      options: { show_countries: true, show_referrers: false, show_paths: true, show_branding: true },
      project_name: 'Demo',
      project_domain: 'demo.test',
      show_branding: true,
    },
    { transparent: true },
    'light',
  );
  assert.ok(realtime.includes('Live · Last 30 minutes'));
  assert.ok(realtime.includes('/docs'));
});

test('prefers fetch keepalive with exponential retry over sendBeacon during normal activity', async () => {
  const prevFetch = globalThis.fetch;
  let beaconCalls = 0;
  let fetchAttempts = 0;
  let capturedInit;
  Object.defineProperty(globalThis.navigator, 'sendBeacon', {
    configurable: true,
    value: () => {
      beaconCalls += 1;
      return true;
    },
  });
  globalThis.fetch = async (url, init) => {
    fetchAttempts += 1;
    capturedInit = { url, init };
    if (fetchAttempts === 1) return { ok: false, status: 503 };
    if (fetchAttempts === 2) throw new Error('temporary network blip');
    return { ok: true, status: 202 };
  };

  const client = createTrackdock({
    clientId: 'td_pub_retry_synth',
    apiUrl: 'https://analytics.example.test/e',
    maxRetries: 2,
    initialRetryDelayMs: 5,
  });
  try {
    client.screenView('/pricing');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(beaconCalls, 0);
    assert.equal(fetchAttempts, 3);
    assert.equal(capturedInit.url, 'https://analytics.example.test/e');
    assert.equal(capturedInit.init.keepalive, true);
    assert.equal(capturedInit.init.headers['Content-Type'], 'text/plain;charset=UTF-8');
  } finally {
    client.destroy();
    globalThis.fetch = prevFetch;
    delete globalThis.navigator.sendBeacon;
  }
});

test('does not retry permanent 4xx client errors', async () => {
  const prevFetch = globalThis.fetch;
  let fetchAttempts = 0;
  globalThis.fetch = async () => {
    fetchAttempts += 1;
    return { ok: false, status: 401 };
  };

  const client = createTrackdock({
    clientId: 'td_pub_401_synth',
    apiUrl: 'https://analytics.example.test/e',
    maxRetries: 2,
    initialRetryDelayMs: 5,
  });
  try {
    client.track('checkout');
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(fetchAttempts, 1);
  } finally {
    client.destroy();
    globalThis.fetch = prevFetch;
  }
});
