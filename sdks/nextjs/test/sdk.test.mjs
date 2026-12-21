import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildTrackdockInitSnippet,
  buildTrackdockScriptProps,
  createAiCrawlerReporter,
} from '../dist/index.js';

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
