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

test('op1.js handles init after queued calls, deferred post-load init, and legacy data-client-id scripts', async () => {
  const op1 = readFileSync(new URL('../dist/op1.js', import.meta.url), 'utf8');

  // 1) init queued after setGlobalProperties (init is not at index 0)
  const sentReordered = [];
  const winReordered = {
    location: { href: 'https://app.example.test/reordered' },
    op: {
      q: [
        ['setGlobalProperties', { env: 'staging' }],
        ['init', { clientId: 'td_pub_demo' }],
        ['track', 'after_init'],
      ],
    },
  };
  vm.runInNewContext(op1, {
    document: { currentScript: { src: 'https://events.example.test/op1.js' }, referrer: '' },
    window: winReordered,
    console,
    URL,
    setTimeout,
    async fetch(url, options) {
      sentReordered.push({ url, ...JSON.parse(options.body) });
      return Response.json({ accepted: 1 }, { status: 202 });
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sentReordered.length, 1);
  assert.equal(sentReordered[0].url, 'https://events.example.test/track');
  assert.equal(sentReordered[0].payload.name, 'after_init');
  assert.equal(sentReordered[0].payload.properties.env, 'staging');

  // 2) deferred init called after op1.js loads (with prior queued call)
  const sentDeferred = [];
  const stub = function (...args) {
    (stub.q = stub.q || []).push(args);
  };
  stub('setGlobalProperties', { tier: 'pro' });
  const winDeferred = {
    location: { href: 'https://app.example.test/deferred' },
    op: stub,
  };
  vm.runInNewContext(op1, {
    document: { currentScript: { src: 'https://events.example.test/op1.js', getAttribute: () => null }, referrer: '' },
    window: winDeferred,
    console,
    URL,
    setTimeout,
    async fetch(url, options) {
      sentDeferred.push({ url, ...JSON.parse(options.body) });
      return Response.json({ accepted: 1 }, { status: 202 });
    },
  });
  assert.equal(winDeferred.openpanel, undefined);
  assert.equal(winDeferred.__tdOpDeferred, true);
  winDeferred.op('init', { clientId: 'td_pub_demo' });
  winDeferred.op('track', 'deferred_event');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(winDeferred.__tdOpDeferred, undefined);
  assert.equal(sentDeferred.length, 1);
  assert.equal(sentDeferred[0].url, 'https://events.example.test/track');
  assert.equal(sentDeferred[0].payload.name, 'deferred_event');
  assert.equal(sentDeferred[0].payload.properties.tier, 'pro');

  // 3) legacy <script src="/op1.js" data-client-id="..."> leaves window.openpanel undefined for td.js fallback
  const legacyStub = function (...args) {
    (legacyStub.q = legacyStub.q || []).push(args);
  };
  const winLegacy = {
    location: { href: 'https://app.example.test/legacy' },
    op: legacyStub,
  };
  vm.runInNewContext(op1, {
    document: {
      currentScript: {
        src: 'https://events.example.test/op1.js',
        getAttribute: (name) => (name === 'data-client-id' ? 'td_pub_legacy' : null),
      },
      referrer: '',
    },
    window: winLegacy,
    console,
    URL,
    setTimeout,
    async fetch() {
      return Response.json({ accepted: 1 }, { status: 202 });
    },
  });
  assert.equal(winLegacy.openpanel, undefined);
  assert.equal(winLegacy.__tdOpDeferred, undefined);
});
