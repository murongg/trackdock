import assert from 'node:assert/strict';
import test from 'node:test';
import { createComponent } from 'solid-js';
import { renderToString } from 'solid-js/web';
import { createTrackdock, TrackdockProvider, useTrackdock } from '../dist/index.js';

test('Solid resolves the client inside its provider only', () => {
  const client = createTrackdock({ clientId: 'td_pub_synth' });
  const html = renderToString(() => createComponent(TrackdockProvider, {
    value: client,
    get children() {
      assert.equal(useTrackdock(), client);
      return 'connected';
    },
  }));
  assert.equal(html, 'connected');
  assert.throws(() => useTrackdock(), /TrackdockProvider/);
});
