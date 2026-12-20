import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { createTrackdock, TrackdockProvider, useTrackdock } from '../dist/index.js';

test('React resolves the nearest client and rejects a missing provider', () => {
  const client = createTrackdock({ clientId: 'td_pub_synth' });
  function Child() {
    assert.equal(useTrackdock(), client);
    return 'connected';
  }
  assert.equal(renderToString(createElement(TrackdockProvider, { value: client }, createElement(Child))), 'connected');
  assert.throws(() => renderToString(createElement(Child)), /TrackdockProvider/);
});
