import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TD_JS_PATH = path.resolve(__dirname, '../../crates/trackdock-api/assets/td.js');
const TD_JS_SOURCE = fs.readFileSync(TD_JS_PATH, 'utf8');

function createHarness(options = {}) {
  const fetchCalls = [];
  const beaconCalls = [];
  const winListeners = new Map();
  const docListeners = new Map();
  const timers = new Map();
  let nextTimerId = 1;

  const scriptAttrs = options.scriptAttrs ?? null;
  const scriptEl = scriptAttrs
    ? {
        src: scriptAttrs.src ?? 'https://analytics.example.test/td.js',
        getAttribute(name) {
          return Object.prototype.hasOwnProperty.call(scriptAttrs, name)
            ? scriptAttrs[name]
            : null;
        },
      }
    : null;

  const doc = {
    referrer: options.referrer ?? '',
    visibilityState: 'visible',
    currentScript: scriptEl,
    querySelector() {
      return scriptEl;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type) ?? [];
      docListeners.set(type, list.filter((item) => item !== fn));
    },
  };

  const nav = {
    userAgent: options.userAgent ?? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    webdriver: false,
    sendBeacon(url, body) {
      beaconCalls.push({ url, body });
      return true;
    },
  };

  const win = {
    location: {
      pathname: options.pathname ?? '/reports/sample',
      origin: 'https://example.test',
      href: 'https://example.test' + (options.pathname ?? '/reports/sample'),
      search: options.search ?? '',
    },
    history: {
      pushState() {},
      replaceState() {},
    },
    outerWidth: 1280,
    outerHeight: 800,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type) ?? [];
      winListeners.set(type, list.filter((item) => item !== fn));
    },
  };
  win.top = win;

  if (options.preQueue) {
    win.td = Object.assign(function () {}, { q: options.preQueue });
  }

  class FakeBlob {
    constructor(parts, opts) {
      this.textValue = parts.join('');
      this.type = opts?.type ?? '';
    }
  }

  const sandbox = {
    window: win,
    document: doc,
    navigator: nav,
    URL,
    URLSearchParams,
    Blob: FakeBlob,
    Date,
    Object,
    Array,
    Number,
    String,
    JSON,
    Math,
    fetch(url, init) {
      fetchCalls.push({ url, init });
      return Promise.resolve({ ok: true, status: 202 });
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  };
  sandbox.globalThis = sandbox;

  vm.runInNewContext(TD_JS_SOURCE, sandbox);

  return {
    win,
    doc,
    fetchCalls,
    beaconCalls,
    timers,
    runTimers() {
      const entries = Array.from(timers.entries());
      timers.clear();
      for (const [, entry] of entries) {
        entry.fn();
      }
    },
    emitWindow(type) {
      for (const fn of winListeners.get(type) ?? []) fn();
    },
    emitDocument(type) {
      for (const fn of docListeners.get(type) ?? []) fn();
    },
  };
}

test('td.js micro-batches same-tick events into one POST array by default', () => {
  const h = createHarness();
  h.win.td('init', {
    clientId: 'td_pub_test',
    apiUrl: 'https://analytics.example.test/e',
  });

  h.win.td('screenView', '/reports/1');
  h.win.td('track', 'report_open', { slug: 'r1' });

  // Events stay buffered during the 150ms micro-batch window.
  assert.equal(h.fetchCalls.length, 0);
  assert.equal(h.timers.size, 1);

  h.runTimers();
  assert.equal(h.fetchCalls.length, 1);
  const body = JSON.parse(h.fetchCalls[0].init.body);
  assert.ok(Array.isArray(body), 'expected batched JSON array payload');
  assert.equal(body.length, 2);
  assert.equal(body[0].payload.name, 'screen_view');
  assert.equal(body[1].payload.name, 'report_open');
  assert.equal(h.fetchCalls[0].init.keepalive, true);
});

test('td.js flushes immediately on pagehide and visibilitychange(hidden) via sendBeacon', () => {
  const h = createHarness();
  h.win.td('init', {
    clientId: 'td_pub_test',
    apiUrl: 'https://analytics.example.test/e',
  });

  h.win.td('track', 'cta_click', { placement: 'hero' });
  assert.equal(h.beaconCalls.length, 0);

  h.emitWindow('pagehide');
  assert.equal(h.beaconCalls.length, 1);
  const payload1 = JSON.parse(h.beaconCalls[0].body.textValue);
  assert.equal(payload1.payload.name, 'cta_click');

  h.win.td('track', 'scroll_bottom');
  h.doc.visibilityState = 'hidden';
  h.emitDocument('visibilitychange');
  assert.equal(h.beaconCalls.length, 2);
  const payload2 = JSON.parse(h.beaconCalls[1].body.textValue);
  assert.equal(payload2.payload.name, 'scroll_bottom');
});

test('td.js splits queued batches safely below 48KB keepalive ceiling', () => {
  const h = createHarness();
  h.win.td('init', {
    clientId: 'td_pub_test',
    apiUrl: 'https://analytics.example.test/e',
  });

  const big = 'x'.repeat(20_000);
  h.win.td('track', 'ev_1', { blob: big });
  h.win.td('track', 'ev_2', { blob: big });
  h.win.td('track', 'ev_3', { blob: big });

  h.win.td('flush');
  assert.equal(h.fetchCalls.length, 2);
  const first = JSON.parse(h.fetchCalls[0].init.body);
  const second = JSON.parse(h.fetchCalls[1].init.body);
  assert.equal(first.length, 2);
  assert.equal(second.payload.name, 'ev_3');
});

test('td.js guards alias, eventId, currency, circular props, and queue cap against batch poisoning', () => {
  const h = createHarness();
  h.win.td('init', {
    clientId: 'td_pub_test',
    apiUrl: 'https://analytics.example.test/e',
    maxBatchSize: 50,
  });

  // Missing or identical deviceId must be skipped so batch is not rejected with HTTP 400.
  h.win.td('alias', 'user_1');
  h.win.td('alias', 'user_1', 'user_1');
  h.win.td('alias', 'user_1', 'dev_abc');

  // Blank or overlong eventId omitted; valid eventId trimmed.
  h.win.td('track', 'bad_id_blank', {}, { eventId: '   ' });
  h.win.td('track', 'bad_id_long', {}, { eventId: 'a'.repeat(129) });
  h.win.td('track', 'good_id', {}, { eventId: '  ord_123  ' });

  // Currency sanitized to 3-letter ASCII uppercase.
  h.win.td('revenue', 19.99, 'eur', { plan: 'pro' });
  h.win.td('revenue', 9.99, 'invalid!', { plan: 'basic' });

  // Circular properties on one event must not break sibling events.
  const circular = {};
  circular.self = circular;
  h.win.td('track', 'broken_circular', circular);
  h.win.td('track', 'healthy_after_circular', { ok: true });

  h.win.td('flush');
  assert.equal(h.fetchCalls.length, 1);
  const batch = JSON.parse(h.fetchCalls[0].init.body);
  const names = batch.map((item) => item.type === 'track' ? item.payload.name : item.type);
  assert.deepEqual(names, [
    'alias',
    'bad_id_blank',
    'bad_id_long',
    'good_id',
    'revenue',
    'revenue',
    'healthy_after_circular',
  ]);
  assert.equal(batch[0].payload.deviceId, 'dev_abc');
  assert.equal(batch[1].payload.eventId, undefined);
  assert.equal(batch[2].payload.eventId, undefined);
  assert.equal(batch[3].payload.eventId, 'ord_123');
  assert.equal(batch[4].payload.currency, 'EUR');
  assert.equal(batch[5].payload.currency, 'USD');
});

test('td.js respects maxBatchSize: 1 for immediate single-event delivery', () => {
  const h = createHarness();
  h.win.td('init', {
    clientId: 'td_pub_test',
    apiUrl: 'https://analytics.example.test/e',
    maxBatchSize: 1,
  });

  h.win.td('track', 'instant_ev', { a: 1 });
  assert.equal(h.fetchCalls.length, 1);
  const body = JSON.parse(h.fetchCalls[0].init.body);
  assert.equal(Array.isArray(body), false);
  assert.equal(body.payload.name, 'instant_ev');
});

test('td.js honors redaction and campaign priority for referral aliases', () => {
  const h = createHarness({ search: '?ref=ignored&utm_referrer=chatgpt' });
  h.win.td('init', { clientId: 'td_pub_test', maxBatchSize: 1, redactParams: ['ref'] });
  h.win.td('track', 'screen_view');
  assert.equal(JSON.parse(h.fetchCalls[0].init.body).payload.utmSource, 'chatgpt');
});
