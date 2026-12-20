import assert from 'node:assert/strict';
import test from 'node:test';
import { createTrackdock } from '../dist/index.js';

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
  client.track('signup', { plan: 'pro' });
  client.increment('logins', 2);
  client.decrement('credits', 1);
  client.revenue(49, 'usd', { plan: 'pro' });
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
  assert.equal(sent[0].body[3].type, 'decrement');
  assert.equal(sent[0].body[4].payload.currency, 'USD');
  assert.equal(sent[0].body[5].payload.name, '$ai_generation');
});
