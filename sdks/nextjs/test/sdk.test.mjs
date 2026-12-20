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
