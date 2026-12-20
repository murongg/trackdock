import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createTrackdockServer } from '../dist/index.js';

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
    assert.equal(received[0].body[2].payload.name, '$ai_generation');
    assert.equal(received[1].url, '/v1/ingest/crawlers');
    assert.equal(received[1].body.hits[0].user_agent, 'PerplexityBot/1.0');
  } finally {
    server.close();
  }
});
