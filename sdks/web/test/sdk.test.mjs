import assert from 'node:assert/strict';
import test from 'node:test';
import { createTrackdock } from '../dist/index.js';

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
