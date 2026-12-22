import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createTrackdockProxyHandler, createTrackdockServer } from '../dist/index.js';

test('batches track, revenue, aiGeneration and sends crawler hits with client headers', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        url: req.url,
        cid: req.headers['trackdock-client-id'],
        secret: req.headers['trackdock-client-secret'],
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ accepted: 1, ignored: 0 }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const td = createTrackdockServer({
      clientId: 'td_pub_node_test',
      clientSecret: 'td_sec_node_test',
      apiUrl: `http://127.0.0.1:${port}`,
      flushIntervalMs: 0,
    });

    td.identify({ profileId: 'synth_u1', email: 'synth@example.test' });
    td.revenue(99, 'USD', { profileId: 'synth_u1', properties: { plan: 'pro' } });
    td.aiGeneration({
      profileId: 'synth_u1',
      model: 'gpt-4o-mini',
      provider: 'openai',
      inputTokens: 1200,
      outputTokens: 340,
      costUsd: 0.0021,
      latencyMs: 620,
    });

    const flushed = await td.flush();
    assert.equal(flushed, 3);

    const crawlRes = await td.trackCrawlerHits([
      { path: '/docs/api', userAgent: 'PerplexityBot/1.0', statusCode: 200 },
    ]);
    assert.equal(crawlRes.accepted, 1);

    await td.shutdown();

    assert.equal(received.length, 2);
    assert.equal(received[0].url, '/track');
    assert.equal(received[0].cid, 'td_pub_node_test');
    assert.equal(received[0].secret, 'td_sec_node_test');
    assert.equal(received[0].body.length, 3);
    assert.equal(received[0].body.find(e=>e.type==="identify").payload.source,"server");
    assert.equal(received[0].body[2].payload.name, '$ai_generation');
    assert.equal(received[1].url, '/v1/ingest/crawlers');
    assert.equal(received[1].body.hits[0].user_agent, 'PerplexityBot/1.0');
  } finally {
    server.close();
  }
});

test('sends stable event IDs for tracking and revenue', async () => {
  let batch;
  const client = createTrackdockServer({
    clientId: 'td_pub_synth', flushIntervalMs: 0,
    fetchImpl: async (_, init) => {
      batch = JSON.parse(init.body);
      return Response.json({ accepted: 2 });
    },
  });
  client.track('synth_signup', { eventId: 'synth_signup_1' });
  client.revenue(12, 'USD', { eventId: 'synth_purchase_1' });
  await client.flush();
  assert.deepEqual(batch.map(({ payload }) => payload.eventId), ['synth_signup_1', 'synth_purchase_1']);
});

test('crawler IP is per hit and invalid or missing addresses are omitted', async () => {
  let batch;
  const client = createTrackdockServer({
    clientId: 'td_pub_demo', apiUrl: 'https://analytics.example.test', flushIntervalMs: 0,
    fetchImpl: async (_, init) => {
      batch = JSON.parse(init.body).hits;
      return Response.json({ accepted: 4, ignored: 0 });
    },
  });
  const hit = { path: '/docs', userAgent: 'GPTBot/1.0' };
  await client.trackCrawlerHits([
    { ...hit, clientIp: '192.0.2.10' },
    { ...hit, clientIp: '2001:db8::7' },
    { ...hit, clientIp: '192.0.2.10, 192.0.2.11' },
    hit,
  ]);
  assert.equal(batch[0].client_ip, '192.0.2.10');
  assert.equal(batch[1].client_ip, '2001:db8::7');
  assert.equal('client_ip' in batch[2], false);
  assert.equal('client_ip' in batch[3], false);
});

test('shutdown waits for an automatic flush', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const client = createTrackdockServer({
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
  const client = createTrackdockServer({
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

test('createTrackdockProxyHandler proxies ingest, scripts, and widgets across Fetch runtimes while preserving visitor IP and bot-check headers', async () => {
  const calls = [];
  const proxy = createTrackdockProxyHandler({
    apiUrl: 'https://analytics.example.test/',
    trustedIpHeaders: ['x-edge-client-ip', 'cf-connecting-ip', 'x-forwarded-for'],
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith('/td.js')) {
        return new Response('window.td=window.td||function(){};', {
          status: 200,
          headers: { 'content-type': 'application/javascript; charset=utf-8' },
        });
      }
      if (String(url).includes('/v1/public/widgets/')) {
        return new Response(JSON.stringify({ online_visitors: 8 }), {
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

  const ingestRes = await proxy(
    new Request('https://app.example.test/api/t/e', {
      method: 'POST',
      headers: {
        'content-type': 'text/plain;charset=UTF-8',
        'user-agent': 'SyntheticChrome/131',
        'accept-language': 'en-US,en;q=0.9',
        'sec-ch-ua': '"Chromium";v="131"',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'same-origin',
        origin: 'https://app.example.test',
        'x-edge-client-ip': '203.0.113.88',
        cookie: 'session=must_not_forward',
        authorization: 'Bearer must_not_forward',
      },
      body: JSON.stringify({ clientId: 'td_pub_demo', type: 'track', payload: { name: 'screen_view', path: '/' } }),
    }),
  );
  assert.equal(ingestRes.status, 202);
  assert.equal(calls[0].url, 'https://analytics.example.test/e');
  const fwd = new Headers(calls[0].init.headers);
  assert.equal(fwd.get('trackdock-client-ip'), '203.0.113.88');
  assert.equal(fwd.get('sec-fetch-mode'), 'cors');
  assert.equal(fwd.get('sec-fetch-site'), 'same-origin');
  assert.equal(fwd.get('sec-ch-ua'), '"Chromium";v="131"');
  assert.equal(fwd.get('accept-language'), 'en-US,en;q=0.9');
  assert.equal(fwd.get('cookie'), null);
  assert.equal(fwd.get('authorization'), null);

  const scriptRes = await proxy.GET(new Request('https://app.example.test/api/t/td.js'));
  assert.equal(scriptRes.status, 200);
  assert.equal(calls[1].url, 'https://analytics.example.test/td.js');

  const widgetRes = await proxy.GET(
    new Request('https://app.example.test/api/t/v1/public/widgets/wgt_demo/counter'),
  );
  assert.equal(widgetRes.status, 200);
  assert.deepEqual(await widgetRes.json(), { online_visitors: 8 });

  const blockedRes = await proxy.GET(new Request('https://app.example.test/api/t/v1/admin/users'));
  assert.equal(blockedRes.status, 404);
  assert.equal(calls.length, 3);
});

test('Node SDK client and proxy handler abort hung upstreams on timeout', async () => {
  const hangingFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        reject(err);
      });
    });

  const proxy = createTrackdockProxyHandler({
    apiUrl: 'https://analytics.example.test',
    timeoutMs: 30,
    fetchImpl: hangingFetch,
  });
  const res = await proxy.POST(
    new Request('https://app.example.test/api/t/e', {
      method: 'POST',
      body: JSON.stringify({ clientId: 'td_pub_demo', type: 'track', payload: { name: 'screen_view' } }),
    }),
  );
  assert.equal(res.status, 504);

  const client = createTrackdockServer({
    clientId: 'td_pub_demo',
    apiUrl: 'https://analytics.example.test',
    flushIntervalMs: 0,
    timeoutMs: 30,
    fetchImpl: hangingFetch,
  });
  client.track('synth_timeout_event');
  await assert.rejects(() => client.flush(), /aborted|timeout/i);
});
