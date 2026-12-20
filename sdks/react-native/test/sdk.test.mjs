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
