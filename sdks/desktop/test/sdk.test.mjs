import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFileStorage, createTrackdockDesktop } from '../dist/index.js';

test('desktop SDK persists install_id and replays offline-queued events after restart', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-desktop-sdk-'));
  try {
    const storage1 = await createFileStorage(tmpDir);
    let online = false;
    const delivered = [];

    const mockFetch = async (url, init) => {
      if (!online) {
        throw new Error('offline');
      }
      delivered.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, status: 202 };
    };

    // First launch while offline
    const client1 = createTrackdockDesktop({
      clientId: 'td_pub_desk_synth',
      apiUrl: 'https://analytics.example.test',
      storage: storage1,
      flushIntervalMs: 0,
      appContext: {
        appVersion: '2.1.0',
        runtime: 'Electron',
        os: 'macOS',
        osArch: 'arm64',
      },
      fetchImpl: mockFetch,
    });
    const installId1 = client1.getDeviceId();
    assert.ok(installId1.startsWith('td_desk_'));

    client1.appLaunch({ cold_start_ms: 420 });
    client1.screen('Workspace', { tab: 'overview' });
    await client1.shutdown();
    assert.equal(delivered.length, 0);
    assert.equal(client1.pendingCount(), 2);

    // Simulated restart when back online: restores same install_id & replays persisted queue
    online = true;
    const storage2 = await createFileStorage(tmpDir);
    const client2 = createTrackdockDesktop({
      clientId: 'td_pub_desk_synth',
      apiUrl: 'https://analytics.example.test',
      storage: storage2,
      flushIntervalMs: 0,
      appContext: {
        appVersion: '2.1.0',
        runtime: 'Electron',
        os: 'macOS',
        osArch: 'arm64',
      },
      fetchImpl: mockFetch,
    });
    assert.equal(client2.getDeviceId(), installId1);
    assert.equal(client2.pendingCount(), 2);

    client2.identify({ profileId: 'synth_u_42', email: 'desk@example.test' });
    await client2.shutdown();

    assert.equal(client2.pendingCount(), 0);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].url, 'https://analytics.example.test/track');
    assert.equal(delivered[0].headers['trackdock-client-id'], 'td_pub_desk_synth');
    assert.equal(delivered[0].body.length, 3);
    assert.equal(delivered[0].body[0].payload.name, 'app_launch');
    assert.equal(delivered[0].body[0].payload.source, 'desktop');
    assert.equal(delivered[0].body[0].payload.deviceId, installId1);
    assert.equal(delivered[0].body[0].payload.properties.app_version, '2.1.0');
    assert.equal(delivered[0].body[0].payload.properties.runtime, 'Electron');
    assert.equal(delivered[0].body[1].payload.name, 'screen_view');
    assert.equal(delivered[0].body[1].payload.path, '/Workspace');
    assert.equal(delivered[0].body[2].type, 'identify');
    assert.equal(delivered[0].body[2].payload.deviceId, installId1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('desktop associates counters and AI usage with the active profile until logout', async () => {
  const events = [];
  const td = createTrackdockDesktop({
    clientId: 'td_pub_demo', apiUrl: 'https://example.test', deviceId: 'synth_install',
    flushIntervalMs: 0,
    fetchImpl: async (_, init) => {
      events.push(...JSON.parse(init.body));
      return { ok: true };
    },
  });
  td.setGlobalProperties({ channel: 'synth' });
  td.alias('synth_u1');
  td.alias('synth_install');
  td.increment('exports');
  td.decrement('credits', 2);
  td.trackAiGeneration({ model: 'synth_model', inputTokens: 15, latencyMs: 45 });
  td.clear();
  td.screenView('Welcome');
  await td.shutdown();

  assert.deepEqual(events.map(e => e.type), ['alias', 'increment', 'decrement', 'track', 'track']);
  for (const { payload } of events.slice(0, 4)) {
    assert.equal(payload.source, 'desktop');
    assert.equal(payload.profileId, 'synth_u1');
    assert.equal(payload.deviceId, 'synth_install');
  }
  assert.equal(events[1].payload.property, 'exports');
  assert.equal(events[1].payload.value, 1);
  assert.equal(events[2].payload.value, 2);
  const ai = events[3].payload;
  assert.equal(ai.name, '$ai_generation');
  assert.equal(ai.properties.channel, 'synth');
  assert.equal(ai.properties.input_tokens, 15);
  assert.equal(ai.properties.latency_ms, 45);
  assert.equal(ai.properties.status, 'ok');
  const welcome = events[4].payload;
  assert.equal(welcome.path, '/Welcome');
  assert.equal(welcome.deviceId, 'synth_install');
  assert.equal(welcome.profileId, undefined);
  assert.equal(welcome.properties.channel, undefined);
});

test('desktop SDK aborts hung flush on timeout and never throws on circular properties', async () => {
  const td = createTrackdockDesktop({
    clientId: 'td_pub_desk_timeout',
    apiUrl: 'https://analytics.example.test',
    flushIntervalMs: 0,
    timeoutMs: 30,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('desktop timeout')));
      }),
  });
  const circular = { view: 'main' };
  circular.self = circular;
  assert.doesNotThrow(() => td.track('circular_click', circular));
  td.track('normal_click');
  const started = Date.now();
  await td.flush();
  assert.ok(Date.now() - started < 500, 'desktop flush should abort promptly on timeout');
  assert.ok(td.pendingCount() >= 1);
});
