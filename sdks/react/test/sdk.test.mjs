import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import * as sdk from '../dist/index.js';

const { createTrackdock, TrackdockProvider, useTrackdock } = sdk;

test('Trackdock can be rendered on the server with browser privacy options', () => {
  assert.equal(typeof sdk.Trackdock, 'function');
  assert.equal(renderToString(createElement(sdk.Trackdock, {
    clientId: 'td_pub_synth', excludePaths: ['/admin/*'], redactParams: ['invite'], trackScreenViews: true,
  })), '');
});

test('React resolves the nearest client and rejects a missing provider', () => {
  const client = createTrackdock({ clientId: 'td_pub_synth' });
  function Child() {
    assert.equal(useTrackdock(), client);
    return 'connected';
  }
  assert.equal(renderToString(createElement(TrackdockProvider, { value: client }, createElement(Child))), 'connected');
  assert.throws(() => renderToString(createElement(Child)), /TrackdockProvider/);
});
