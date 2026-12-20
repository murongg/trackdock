import assert from 'node:assert/strict';
import test from 'node:test';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createTrackdock, TrackdockPlugin, useTrackdock } from '../dist/index.js';

test('Vue installs a client scoped to each app', async () => {
  const client = createTrackdock({ clientId: 'td_pub_synth' });
  const app = createSSRApp({
    setup() {
      assert.equal(useTrackdock(), client);
      return () => 'connected';
    },
  });
  app.use(TrackdockPlugin, client);
  assert.equal(await renderToString(app), 'connected');
  assert.throws(() => createSSRApp({}).runWithContext(useTrackdock), /TrackdockPlugin/);
});
