import assert from 'node:assert/strict';
import test from 'node:test';
import { createTrackdockMobile } from '../dist/index.js';

test('mobile SDK batches screen views and events with source=mobile and appContext', async () => {
  const sent = [];
  const td = createTrackdockMobile({
    clientId: 'td_pub_mobile123',
    apiUrl: 'https://analytics.example.test',
    deviceId: 'dev_ios_001',
    appContext: { appVersion: '2.1.0', os: 'ios', deviceModel: 'iPhone 16' },
    batchSize: 10,
    flushIntervalMs: 0,
    fetchImpl: async (url, init) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ accepted: 3 }), { status: 202 });
    },
  });

  td.identify({ profileId: 'user_mobile_1', email: 'mobile@example.test' });
  td.screenView('OnboardingWelcome');
  td.revenue(9.99, 'usd', { sku: 'pro_monthly' });

  const count = await td.flush();
  assert.equal(count, 3);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://analytics.example.test/track');
  assert.equal(sent[0].headers['trackdock-client-id'], 'td_pub_mobile123');

  const [idEv, screenEv, revEv] = sent[0].body;
  assert.equal(idEv.type, 'identify');
  assert.equal(screenEv.payload.name, 'screen_view');
  assert.equal(screenEv.payload.source, 'mobile');
  assert.equal(screenEv.payload.path, '/OnboardingWelcome');
  assert.equal(screenEv.payload.properties.app_version, '2.1.0');
  assert.equal(screenEv.payload.properties.platform, 'ios');
  assert.equal(revEv.type, 'revenue');
  assert.equal(revEv.payload.currency, 'USD');
});

test('mobile SDK re-queues batch on transient network/HTTP failure', async () => {
  let attempt = 0;
  const td = createTrackdockMobile({
    clientId: 'td_pub_mobile123',
    apiUrl: 'https://analytics.example.test',
    batchSize: 10,
    flushIntervalMs: 0,
    fetchImpl: async () => {
      attempt += 1;
      return new Response('', { status: attempt === 1 ? 503 : 202 });
    },
  });

  td.track('tap_upgrade');
  await assert.rejects(() => td.flush(), /HTTP 503/);
  const flushed = await td.flush();
  assert.equal(flushed, 1);
});

test('shutdown waits for an automatic flush', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const client = createTrackdockMobile({
    clientId: 'td_pub_demo', apiUrl: 'https://example.test', batchSize: 1,
    flushIntervalMs: 0, fetchImpl: () => pending,
  });
  client.track('synth_event');
  let closed = false;
  const done = client.shutdown().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  release(new Response(null, { status: 202 }));
  await done;
  assert.equal(closed, true);
});

test('shutdown waits for remaining requests on failure and preserves the retry batch', async () => {
  let release;
  let calls = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const client = createTrackdockMobile({
    clientId: 'td_pub_demo', apiUrl: 'https://example.test', batchSize: 1,
    flushIntervalMs: 0, fetchImpl: async () => ++calls === 2 ? pending : new Response(null, { status: calls === 1 ? 503 : 202 }),
  });
  client.track('synth_event');
  client.track('synth_second');
  let closed = false;
  const done = assert.rejects(client.shutdown(), /503/).then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  release(new Response(null, { status: 202 }));
  await done;
  await client.shutdown();
  assert.equal(calls, 3);
});

test('mobile batches app launches and AI usage with device, profile and app context', async () => {
  const events = [];
  const td = createTrackdockMobile({
    clientId: 'td_pub_demo', apiUrl: 'https://example.test', deviceId: 'synth_device',
    appContext: { appVersion: '1.0.0' }, flushIntervalMs: 0,
    fetchImpl: async (_, init) => {
      events.push(...JSON.parse(init.body));
      return { ok: true };
    },
  });
  td.appLaunch({ cold: true });
  td.identify({ profileId: 'synth_u1' });
  td.trackAiGeneration({
    model: 'synth_model', provider: 'synth_provider', inputTokens: 12, outputTokens: 4,
    costUsd: 0.01, latencyMs: 50, status: 'error', properties: { feature: 'draft' },
  });
  await td.shutdown();

  const [launch, , ai] = events;
  assert.equal(launch.payload.name, 'app_launch');
  assert.equal(launch.payload.properties.cold, true);
  assert.equal(ai.payload.name, '$ai_generation');
  assert.equal(ai.payload.source, 'mobile');
  assert.equal(ai.payload.deviceId, 'synth_device');
  assert.equal(ai.payload.profileId, 'synth_u1');
  assert.deepEqual(ai.payload.properties, {
    app_version: '1.0.0', feature: 'draft', model: 'synth_model', provider: 'synth_provider',
    input_tokens: 12, output_tokens: 4, cost_usd: 0.01, latency_ms: 50, status: 'error',
  });
});

test('mobile SDK aborts hung requests after timeoutMs and re-queues events', async () => {
  let attempt = 0;
  const td = createTrackdockMobile({
    clientId: 'td_pub_timeout',
    apiUrl: 'https://analytics.example.test',
    flushIntervalMs: 0,
    timeoutMs: 30,
    fetchImpl: (_url, init) => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('timeout abort')));
        });
      }
      return Promise.resolve(new Response(JSON.stringify({ accepted: 1 }), { status: 202 }));
    },
  });

  td.track('offline_tap');
  await assert.rejects(() => td.flush(), /timeout abort/);
  assert.equal(await td.flush(), 1);
});
