import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  buildBadgeSvgUrl,
  buildTrackdockInitSnippet,
  buildTrackdockScriptProps,
  buildWidgetIframeProps,
  createAiCrawlerReporter,
  createTrackdockRouteHandler,
  fetchWidgetServerData,
  trackEvent,
} from '../dist/index.js';

const tracker = readFileSync(new URL('../../../crates/trackdock-api/assets/td.js', import.meta.url), 'utf8');
// Flush explicitly so assertions do not depend on the browser batch timer.
const batchTimers = { setTimeout: () => 1, clearTimeout: () => {} };

test('/td.js leaves the OpenPanel queue untouched', () => {
  const op = () => {};
  op.q = [['track', 'synthetic_openpanel_event']];
  let reads = 0;
  const window = { get op() { reads++; return op; } };
  runInNewContext(tracker, { window, document: { querySelector: () => null } });
  assert.equal(reads, 0);
  assert.deepEqual(op.q, [['track', 'synthetic_openpanel_event']]);
  assert.equal(typeof window.td, 'function');
});

test('the /op1.js fallback accepts the legacy queue and keeps the Trackdock API', () => {
  const compatibility = readFileSync(new URL('../../../crates/trackdock-api/assets/op-compat.js', import.meta.url), 'utf8');
  const op = () => {};
  op.q = [['init', { clientId: 'td_pub_synth' }], ['track', 'legacy_event']];
  const window = { op };
  const sent = [];
  runInNewContext(`(${compatibility})(function () { ${tracker} });`, {
    window, document: { querySelector: () => null }, ...batchTimers,
    fetch: async (_, init) => { sent.push(JSON.parse(init.body)); },
  });
  assert.equal(window.op, window.td);
  window.td('flush');
  assert.deepEqual(sent.map(({ payload }) => payload.name), ['legacy_event']);
});

test('queues events when the async tracker loads before its inline configuration', () => {
  const location = new URL('https://app.example.test/checkout');
  const window = { location };
  const sent = [];
  let now = 1000;
  const context = {
    window, document: { querySelector: () => null }, URLSearchParams, Date: { now: () => now }, ...batchTimers,
    fetch: async (_, init) => { sent.push(JSON.parse(init.body)); },
  };
  runInNewContext(tracker, context);
  window.td('track', 'before_config');
  location.pathname = '/completed';
  now = 5000;
  window.td('init', { clientId: 'td_pub_synth' });
  window.td('flush');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.path, '/checkout');
  assert.equal(sent[0].payload.timestamp, 1000);
});

test('replays Next.js commands with their original page context and applies URL privacy rules', (t) => {
  const options = {
    clientId: 'td_pub_demo', apiUrl: 'https://analytics.example.test', trackScreenViews: false,
    trackAttributes: false, excludePaths: ['/admin/*', '/signin'], redactParams: ['invite'],
  };
  const location = new URL('https://app.example.test/original?utm_source=synth');
  const window = { location };
  const document = { referrer: 'https://ref.example.test/?TOKEN=synth&ok=yes', querySelector: () => null };
  const sent = [];
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const context = {
    window, document, URL, URLSearchParams, Date: { now: () => now }, ...batchTimers,
    fetch: async (_, init) => { sent.push(JSON.parse(init.body)); },
  };
  globalThis.window = window;
  globalThis.document = document;
  try {
    trackEvent('before_init', {}, { eventId: 'synth_signup_1' });
    runInNewContext(buildTrackdockInitSnippet(options), context);
    window.td('track', 'before_load');
    window.td('screenView', '/manual?invite=synth&email=synth&ok=yes');
    location.pathname = '/admin/private';
    window.td('track', 'excluded');
    location.pathname = '/later';
    location.search = '?utm_source=later';
    now = 5000;
    runInNewContext(tracker, context);
    window.td('track', 'live');
    window.td('flush');
  } finally {
    delete globalThis.window;
    delete globalThis.document;
  }

  assert.equal(sent.length, 1);
  const [events] = sent;
  assert.ok(Array.isArray(events));
  assert.deepEqual(events.map(({ payload }) => payload.name), ['before_init', 'before_load', 'screen_view', 'live']);
  assert.equal(events[0].payload.path, '/original');
  assert.equal(events[0].payload.eventId, 'synth_signup_1');
  assert.deepEqual(events.map(({ payload }) => [payload.path, payload.timestamp, payload.utmSource]), [
    ['/original', 1000, 'synth'], ['/original', 1000, 'synth'], ['/manual?ok=yes', 1000, 'synth'], ['/later', 5000, 'later'],
  ]);
  assert.equal(events[1].payload.referrer, 'https://ref.example.test/?ok=yes');
  const props = buildTrackdockScriptProps(options);
  assert.deepEqual(JSON.parse(props['data-exclude-paths']), options.excludePaths);
  assert.deepEqual(JSON.parse(props['data-redact-params']), options.redactParams);
});

test('buildTrackdockScriptProps generates valid drop-in /td.js script attributes', () => {
  const props = buildTrackdockScriptProps({
    clientId: 'td_pub_next123',
    apiUrl: 'https://analytics.example.test/',
    trackScreenViews: true,
    trackOutgoingLinks: true,
  });

  assert.equal(props.src, 'https://analytics.example.test/td.js');
  assert.equal(props['data-client-id'], 'td_pub_next123');
  assert.equal(props['data-api-url'], 'https://analytics.example.test/e');
  assert.equal(props['data-track-screen-views'], 'true');
  assert.equal(props['data-track-outgoing-links'], 'true');
  assert.equal(props['data-track-attributes'], 'true');

  const snippet = buildTrackdockInitSnippet({
    clientId: 'td_pub_next123',
    apiUrl: 'https://analytics.example.test',
  });
  assert.ok(snippet.includes('window.td'));
  assert.ok(snippet.includes('td_pub_next123'));
});

test('createAiCrawlerReporter only reports AI crawlers and ignores human browsers', async () => {
  const calls = [];
  const report = createAiCrawlerReporter({
    clientId: 'td_pub_next123',
    apiUrl: 'https://analytics.example.test',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ accepted: 1, ignored: 0 }), { status: 202 });
    },
  });

  const human = await report({
    path: '/pricing',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0',
  });
  assert.equal(human, false);
  assert.equal(calls.length, 0);

  const bot = await report({
    path: '/llms.txt',
    userAgent: 'Mozilla/5.0 (compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot)',
  });
  assert.equal(bot, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://analytics.example.test/v1/ingest/crawlers');
  assert.equal(calls[0].init.headers['trackdock-client-id'], 'td_pub_next123');
});

test('crawler IP is opt-in and only comes from an explicit address or the configured header', async () => {
  const hits = [];
  const config = {
    clientId: 'td_pub_demo',
    apiUrl: 'https://analytics.example.test',
    fetchImpl: async (_, init) => {
      hits.push(JSON.parse(init.body));
      return new Response(null, { status: 202 });
    },
  };
  const hit = {
    path: '/docs',
    userAgent: 'GPTBot/1.0',
    headers: new Headers({
      'cf-connecting-ip': '2001:db8::7',
      'x-forwarded-for': '192.0.2.9',
      'cookie': 'synthetic=1',
    }),
  };
  await createAiCrawlerReporter(config)(hit);
  const report = createAiCrawlerReporter({ ...config, trustedIpHeader: 'cf-connecting-ip' });
  await report(hit);
  await report({ ...hit, clientIp: '192.0.2.10' });
  assert.equal('client_ip' in hits[0], false);
  assert.equal(hits[1].client_ip, '2001:db8::7');
  assert.equal('headers' in hits[1], false);
  assert.equal(hits[2].client_ip, '192.0.2.10');

  for (const invalid of ['192.0.2.1, 192.0.2.2', '999.1.1.1', '1::2::3', '192.0.2.1:443', '']) {
    hit.headers.set('cf-connecting-ip', invalid);
    assert.equal(await report(hit), true);
    assert.equal('client_ip' in hits.at(-1), false);
  }
});

test('client helpers are SSR-safe and preserve command order across script loading', async () => {
  const td = await import('../dist/index.js');
  td.trackScreenView('/server');
  assert.equal(typeof window, 'undefined');

  globalThis.window = {};
  try {
    td.setGlobalProperties({ channel: 'synth' });
    td.identifyUser('synth_u1');
    td.trackScreenView('/editor', { tab: 'drafts' });
    td.aliasUser('synth_u1', 'synth_u1');
    td.aliasUser('synth_u1', 'synth_device');
    td.increment('exports');
    td.decrement('credits', 3);
    td.trackRevenue(12, 'EUR', { plan: 'demo' });
    assert.deepEqual(window.td.q, [
      ['setGlobalProperties', { channel: 'synth' }],
      ['identify', { profileId: 'synth_u1' }],
      ['screenView', '/editor', { tab: 'drafts' }],
      ['alias', 'synth_u1', 'synth_device'],
      ['increment', 'exports', 1],
      ['decrement', 'credits', 3],
      ['revenue', 12, 'EUR', { plan: 'demo' }],
    ]);

    const live = [];
    window.td = (...args) => live.push(args);
    td.clear();
    td.trackAiGeneration({ model: 'synth_model' });
    assert.deepEqual(live, [
      ['clear'],
      ['track', '$ai_generation', {
        model: 'synth_model', provider: 'custom', input_tokens: 0, output_tokens: 0,
        cost_usd: 0, latency_ms: 0, status: 'ok',
      }],
    ]);
  } finally {
    delete globalThis.window;
  }
});

test('Next.js widget helpers build iframe descriptors, SVG URLs, and server fetches', async () => {
  const iframe = buildWidgetIframeProps('realtime', {
    apiUrl: 'https://analytics.example.test/',
    shareId: 'wgt_next_rt',
    theme: 'auto',
    bg: 'transparent',
    color: '#3b82f6',
  });
  assert.equal(
    iframe.src,
    'https://analytics.example.test/widget/realtime?shareId=wgt_next_rt&theme=auto&bg=transparent&color=%233b82f6',
  );
  assert.equal(iframe.height, 390);
  assert.equal(iframe.style.background, 'transparent');

  const svg = buildBadgeSvgUrl({
    apiUrl: 'https://analytics.example.test',
    shareId: 'wgt_next_bdg',
    style: 'flat',
    theme: 'auto',
    color: '#10b981',
  });
  assert.equal(
    svg,
    'https://analytics.example.test/v1/public/widgets/wgt_next_bdg/badge.svg?style=flat&theme=auto&color=%2310b981',
  );

  let capturedInit;
  const fetched = await fetchWidgetServerData('counter', {
    apiUrl: 'https://analytics.example.test',
    shareId: 'wgt_next_cnt',
    revalidateSeconds: 15,
    fetchImpl: async (url, init) => {
      capturedInit = { url, init };
      return new Response(JSON.stringify({ online_visitors: 9 }), { status: 200 });
    },
  });
  assert.deepEqual(fetched, { online_visitors: 9 });
  assert.equal(capturedInit.url, 'https://analytics.example.test/v1/public/widgets/wgt_next_cnt/counter');
  assert.deepEqual(capturedInit.init.next, { revalidate: 15 });
});

test('createTrackdockRouteHandler proxies ingest, scripts, and widgets while forwarding visitor IP safely', async () => {
  const calls = [];
  const handler = createTrackdockRouteHandler({
    apiUrl: 'https://analytics.example.test/',
    trustedIpHeaders: ['x-custom-edge-ip', 'cf-connecting-ip', 'x-forwarded-for'],
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith('/td.js')) {
        return new Response('window.td=window.td||function(){};', {
          status: 200,
          headers: { 'content-type': 'application/javascript; charset=utf-8' },
        });
      }
      if (String(url).includes('/v1/public/widgets/')) {
        return new Response(JSON.stringify({ online_visitors: 12 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ accepted: 1 }), {
        status: 202,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  // 1. Proxies POST /api/t/e -> /e and writes visitor IP into trackdock-client-ip.
  const ingestReq = new Request('https://app.example.test/api/t/e', {
    method: 'POST',
    headers: {
      'content-type': 'text/plain;charset=UTF-8',
      'user-agent': 'SyntheticBrowser/1.0',
      'accept-language': 'en-US,en;q=0.9',
      'sec-ch-ua': '"Chromium";v="131"',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
      origin: 'https://app.example.test',
      'x-custom-edge-ip': '203.0.113.42',
      'x-forwarded-for': '198.51.100.7, 10.0.0.1',
      cookie: 'session=secret_should_not_forward',
    },
    body: JSON.stringify({ clientId: 'td_pub_demo', type: 'track', payload: { name: 'screen_view', path: '/' } }),
  });
  const ingestRes = await handler.POST(ingestReq);
  assert.equal(ingestRes.status, 202);
  assert.equal(calls[0].url, 'https://analytics.example.test/e');
  const forwardedHeaders = new Headers(calls[0].init.headers);
  assert.equal(forwardedHeaders.get('trackdock-client-ip'), '203.0.113.42');
  assert.equal(forwardedHeaders.get('user-agent'), 'SyntheticBrowser/1.0');
  assert.equal(forwardedHeaders.get('accept-language'), 'en-US,en;q=0.9');
  assert.equal(forwardedHeaders.get('sec-ch-ua'), '"Chromium";v="131"');
  assert.equal(forwardedHeaders.get('sec-fetch-mode'), 'cors');
  assert.equal(forwardedHeaders.get('sec-fetch-site'), 'same-origin');
  assert.equal(forwardedHeaders.get('origin'), 'https://app.example.test');
  assert.equal(forwardedHeaders.get('cookie'), null);

  // 2. Proxies GET /api/t/td.js -> /td.js with cache headers.
  const scriptRes = await handler.GET(new Request('https://app.example.test/api/t/td.js'));
  assert.equal(scriptRes.status, 200);
  assert.equal(calls[1].url, 'https://analytics.example.test/td.js');
  assert.ok(scriptRes.headers.get('cache-control')?.includes('max-age=86400'));

  // 3. Proxies GET /api/t/v1/public/widgets/wgt_demo/counter -> /v1/public/widgets/wgt_demo/counter.
  const widgetRes = await handler.GET(
    new Request('https://app.example.test/api/t/v1/public/widgets/wgt_demo/counter?theme=auto'),
  );
  assert.equal(widgetRes.status, 200);
  assert.equal(
    calls[2].url,
    'https://analytics.example.test/v1/public/widgets/wgt_demo/counter?theme=auto',
  );
  assert.deepEqual(await widgetRes.json(), { online_visitors: 12 });

  // 4. Rejects arbitrary/admin paths with 404 (never an open proxy).
  const blockedRes = await handler.GET(new Request('https://app.example.test/api/t/v1/projects'));
  assert.equal(blockedRes.status, 404);
  assert.equal(calls.length, 3);
});

test('proxy handler, crawler reporter, and server widget fetch abort hung upstreams on timeout', async () => {
  const hangingFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        reject(err);
      });
    });

  const handler = createTrackdockRouteHandler({
    apiUrl: 'https://analytics.example.test',
    timeoutMs: 30,
    fetchImpl: hangingFetch,
  });

  const started = Date.now();
  const ingestRes = await handler.POST(
    new Request('https://app.example.test/api/t/e', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'td_pub_demo', type: 'track', payload: { name: 'screen_view' } }),
    }),
  );
  assert.equal(ingestRes.status, 504);
  assert.ok(Date.now() - started < 500, 'proxy POST should abort quickly on timeout');

  const widgetRes = await handler.GET(
    new Request('https://app.example.test/api/t/v1/public/widgets/wgt_demo/counter'),
  );
  assert.equal(widgetRes.status, 504);

  const reportBot = createAiCrawlerReporter({
    clientId: 'td_pub_demo',
    apiUrl: 'https://analytics.example.test',
    timeoutMs: 30,
    fetchImpl: hangingFetch,
  });
  const botResult = await reportBot({ path: '/docs', userAgent: 'GPTBot/1.0' });
  assert.equal(botResult, false);

  const serverWidget = await fetchWidgetServerData('counter', {
    apiUrl: 'https://analytics.example.test',
    shareId: 'wgt_demo',
    timeoutMs: 30,
    fetchImpl: hangingFetch,
  });
  assert.equal(serverWidget, null);
});

test('/td.js never throws synchronously on unserializable event properties', () => {
  const window = { location: new URL('https://app.example.test/') };
  runInNewContext(tracker, {
    window,
    document: { querySelector: () => null },
    URL,
    URLSearchParams,
    fetch: async () => ({ ok: true }),
  });
  window.td('init', { clientId: 'td_pub_synth' });
  const circular = { label: 'synth' };
  circular.self = circular;
  assert.doesNotThrow(() => window.td('track', 'circular_event', circular));
  assert.doesNotThrow(() => window.td('track', 'bigint_event', { amount: 10n }));
});

test('/td.js attaches clientSignals for webdriver browsers and omits them for normal browsers', () => {
  const sent = [];
  const win = {
    location: new URL('https://app.example.test/'),
    outerWidth: 1280,
    outerHeight: 720,
  };
  win.top = win;
  runInNewContext(tracker, {
    window: win,
    document: { referrer: 'https://www.google.com/', querySelector: () => null },
    navigator: { webdriver: true, userAgent: 'Mozilla/5.0 Chrome/131.0.0.0' },
    URL,
    URLSearchParams,
    ...batchTimers,
    fetch: async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return { ok: true };
    },
  });
  win.td('init', { clientId: 'td_pub_synth' });
  win.td('screenView', '/');
  win.td('flush');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].payload.clientSignals, ['webdriver']);
});
