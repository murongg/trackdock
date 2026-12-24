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
    window.location.search = '?ref=chatgpt&utm_referrer=fallback';
    client.track('included');
    client.screenView('/signin?ok=yes');
    client.screenView('/manual?email=synth&invite=synth&ok=yes');
    window.location.pathname = '/after';
    window.dispatchEvent(new Event('pagehide'));
    assert.equal(blobs.length, 1);
    const events = JSON.parse(await blobs[0].text());
    assert.deepEqual(events.map(({ payload }) => payload.path), ['/administration', '/manual?ok=yes']);
    assert.equal(events[0].payload.utmSource, 'chatgpt');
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
    maxBatchSize: 1,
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
    maxBatchSize: 1,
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

test('browser SDK never throws synchronously on circular properties, BigInt, or throwing filter/transport', () => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('synchronous fetch failure');
  };

  const circular = { label: 'synth' };
  circular.self = circular;

  const client = createTrackdock({
    clientId: 'td_pub_safe_synth',
    apiUrl: 'https://analytics.example.test/e',
    filter: () => {
      throw new Error('user filter boom');
    },
  });

  const clientNoFilter = createTrackdock({
    clientId: 'td_pub_safe_synth_2',
    apiUrl: 'https://analytics.example.test/e',
  });

  try {
    assert.doesNotThrow(() => client.track('click_cta', { ok: true }));
    assert.doesNotThrow(() => clientNoFilter.track('circular_event', circular));
    assert.doesNotThrow(() => clientNoFilter.track('bigint_event', { count: 1n }));
    assert.doesNotThrow(() => clientNoFilter.flush(true));
  } finally {
    client.destroy();
    clientNoFilter.destroy();
    globalThis.fetch = prevFetch;
  }
});

test('widget polling backs off on failures and resets interval on recovery', async () => {
  const { startWidgetPolling } = await import('../dist/index.js');
  assert.equal(typeof startWidgetPolling, 'function');

  const timestamps = [];
  let attempt = 0;
  const stop = startWidgetPolling(
    async () => {
      attempt += 1;
      timestamps.push(Date.now());
      // Fail first two attempts, then succeed on attempt 3 and 4.
      return attempt >= 3;
    },
    15,
    { minIntervalMs: 10, maxBackoffMs: 60 },
  );

  try {
    await new Promise((resolve) => setTimeout(resolve, 140));
  } finally {
    stop();
  }

  assert.ok(timestamps.length >= 4, `expected at least 4 polls, got ${timestamps.length}`);
  const gapAfterFail1 = timestamps[1] - timestamps[0];
  const gapAfterFail2 = timestamps[2] - timestamps[1];
  const gapAfterRecovery = timestamps[3] - timestamps[2];
  // After 1st failure: 30ms; after 2nd failure: 60ms; after recovery: reset back to 15ms.
  assert.ok(gapAfterFail2 > gapAfterFail1, `expected backoff (${gapAfterFail2}ms > ${gapAfterFail1}ms)`);
  assert.ok(
    gapAfterRecovery < gapAfterFail2,
    `expected reset after recovery (${gapAfterRecovery}ms < ${gapAfterFail2}ms)`,
  );
});

test('attaches clientSignals when browser automation signals are present and omits them for normal browsers', () => {
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevWebdriver = Object.getOwnPropertyDescriptor(globalThis.navigator, 'webdriver');
  const sent = [];

  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, status: 202 };
  };

  try {
    // 1. Automated browser (webdriver + Playwright global)
    globalThis.window = {
      location: new URL('https://app.example.test/'),
      outerWidth: 1280,
      outerHeight: 800,
      __playwright__binding__: {},
    };
    globalThis.window.top = globalThis.window;
    globalThis.document = { referrer: 'https://www.google.com/' };
    Object.defineProperty(globalThis.navigator, 'webdriver', { configurable: true, value: true });

    const botClient = createTrackdock({
      clientId: 'td_pub_bot_signal_synth',
      apiUrl: 'https://analytics.example.test/e',
    });
    botClient.screenView('/');
    botClient.destroy();

    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].payload.clientSignals, ['webdriver', 'automation_global']);

    // 2. Normal human browser
    delete globalThis.window.__playwright__binding__;
    Object.defineProperty(globalThis.navigator, 'webdriver', { configurable: true, value: false });
    const humanClient = createTrackdock({
      clientId: 'td_pub_human_signal_synth',
      apiUrl: 'https://analytics.example.test/e',
    });
    humanClient.screenView('/');
    humanClient.destroy();

    assert.equal(sent.length, 2);
    assert.equal('clientSignals' in sent[1].payload, false);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevWebdriver) Object.defineProperty(globalThis.navigator, 'webdriver', prevWebdriver);
    else delete globalThis.navigator.webdriver;
  }
});

test('zero-config default micro-batches same-tick events into one POST and flushes immediately on pagehide', async () => {
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const sent = [];
  const beacons = [];

  const win = new EventTarget();
  win.location = new URL('https://app.example.test/reports/synth-1');
  const doc = new EventTarget();
  doc.visibilityState = 'visible';
  doc.referrer = '';

  globalThis.window = win;
  globalThis.document = doc;
  globalThis.fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body), keepalive: init.keepalive });
    return { ok: true, status: 202 };
  };
  Object.defineProperty(globalThis.navigator, 'sendBeacon', {
    configurable: true,
    value: (_url, blob) => {
      beacons.push(blob);
      return true;
    },
  });

  // Note: NO maxBatchSize or flushIntervalMs configured — zero-config default!
  const client = createTrackdock({
    clientId: 'td_pub_microbatch_synth',
    apiUrl: 'https://analytics.example.test/e',
  });

  try {
    // 1. Same-tick identify + screenView + custom event + circular poison event
    const circular = { bad: true };
    circular.self = circular;
    client.identify({ profileId: 'synth_u1' });
    client.screenView('/reports/synth-1');
    client.track('poison_event', circular);
    client.track('report_open', { report_origin: 'saved' });

    // Not sent yet synchronously — waiting for the short micro-batch window.
    assert.equal(sent.length, 0);

    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(sent.length, 1, 'same-tick events should coalesce into a single HTTP POST');
    assert.ok(Array.isArray(sent[0].body), 'multi-event batch should serialize as JSON array');
    assert.deepEqual(
      sent[0].body.map((e) => (e.type === 'track' ? e.payload.name : e.type)),
      ['identify', 'screen_view', 'report_open'],
    );
    assert.equal(sent[0].keepalive, true);

    // 2. Quick bounce before the micro-batch timer fires flushes via sendBeacon on pagehide.
    client.track('quick_exit_click');
    assert.equal(beacons.length, 0);
    win.dispatchEvent(new Event('pagehide'));
    assert.equal(beacons.length, 1);
    const beaconBody = JSON.parse(await beacons[0].text());
    assert.equal(beaconBody.payload.name, 'quick_exit_click');

    // 3. Large batches exceeding keepalive safety threshold split cleanly into multiple POSTs.
    const bigText = 'x'.repeat(20_000);
    client.track('big_1', { blob: bigText });
    client.track('big_2', { blob: bigText });
    client.track('big_3', { blob: bigText });
    client.flush();
    assert.equal(sent.length, 3, '60KB+ total batch should split into two safe keepalive POSTs');

    // 4. Invalid alias (cookieless missing deviceId or identical IDs) and blank eventId must never
    // poison sibling events in the same micro-batch.
    client.alias('synth_u2');
    client.alias('synth_u2', 'synth_u2');
    client.track('valid_after_bad_alias', { ok: true }, { eventId: '   ' });
    client.flush();
    assert.equal(sent.length, 4);
    assert.equal(sent[3].body.type, 'track');
    assert.equal(sent[3].body.payload.name, 'valid_after_bad_alias');
    assert.equal(sent[3].body.payload.eventId, undefined);
  } finally {
    client.destroy();
    globalThis.fetch = prevFetch;
    delete globalThis.navigator.sendBeacon;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});
