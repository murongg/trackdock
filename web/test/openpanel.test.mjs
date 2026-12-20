import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

test('OpenPanel drop-in keeps queued consent, device, group and deferred revenue semantics', async () => {
  const sent = [];
  const window = {
    location: { href: 'https://app.example.test/editor' },
    op: { q: [
      ['init', { clientId: 'td_pub_demo', disabled: true }],
      ['track', 'pending'],
    ] },
  };
  const document = { currentScript: { src: 'https://events.example.test/op1.js' }, referrer: '' };
  vm.runInNewContext(readFileSync(new URL('../dist/op1.js', import.meta.url), 'utf8'), {
    document, window, console, URL, setTimeout,
    async fetch(url, options) {
      sent.push({ url, ...JSON.parse(options.body) });
      return Response.json({ accepted: 1, deviceId: 'synth_device', sessionId: 'synth_session' }, { status: 202 });
    },
  });
  assert.equal(sent.length, 0);
  window.op('ready');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent[0].url, 'https://events.example.test/track');
  assert.equal(sent[0].payload.name, 'pending');
  assert.equal(window.op.getSessionId(), 'synth_session');
  await window.op.setGroup('synth_org');
  window.op.pendingRevenue(2000);
  assert.equal(sent.length, 2);
  await window.op.flushRevenue();
  assert.equal(sent[2].payload.properties.__revenue, 2000);
  assert.deepEqual(sent[2].payload.groups, ['synth_org']);
});

test('waitForProfile preserves queued timestamps and local replay URLs with immutable settings', async () => {
  const sent = [];
  const scripts = [];
  const settings = Object.freeze({
    clientId: 'td_pub_demo', waitForProfile: true, sessionReplay: Object.freeze({ enabled: true }),
  });
  const window = {
    location: { href: 'https://app.example.test/docs' },
    op: { q: [['init', settings], ['track', 'before_login']] },
  };
  const document = {
    currentScript: { src: 'https://events.example.test/op1.js?v=1' },
    referrer: '',
    createElement: () => ({}),
    head: { appendChild: script => scripts.push(script.src) },
  };
  vm.runInNewContext(readFileSync(new URL('../dist/op1.js', import.meta.url), 'utf8'), {
    document, window, console, URL, setTimeout,
    async fetch(url, options) {
      sent.push({ url, ...JSON.parse(options.body) });
      return Response.json({ accepted: 1 });
    },
  });
  assert.equal(sent.length, 0);
  window.op.identify({ profileId: 'synth_user' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent[0].url, 'https://events.example.test/track');
  assert.equal(sent[0].payload.profileId, 'synth_user');
  assert.ok(Date.parse(sent[0].payload.properties.__timestamp));
  assert.deepEqual(scripts, ['https://events.example.test/op1-replay.js']);
  assert.equal(window.op.options.sessionReplay.maxPayloadBytes, 480 * 1024);
});
