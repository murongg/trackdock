import assert from 'node:assert/strict';
import test from 'node:test';
import { listValues, localTime, paymentWebhookClientId } from '../src/lib/security.ts';

test('policy lists support both comma separators and empty lists', () => {
  assert.deepEqual(listValues(' app.example.test， api.example.test,app.example.test '), ['app.example.test', 'api.example.test']);
  assert.deepEqual(listValues(''), []);
});

test('key expiry displays a local time that round trips to UTC', () => {
  const time = Date.UTC(2030, 0, 15, 18, 30, 15);
  assert.equal(new Date(localTime(time)).getTime(), time);
  assert.equal(localTime(null), '');
});

test('payment webhooks prefer active Write over dashboard keys and support legacy Root', () => {
  const read = { mode: 'read', client_id: 'read' };
  const write = { mode: 'write', client_id: 'write' };
  const root = { mode: 'root', client_id: 'root' };
  assert.equal(paymentWebhookClientId([read, write]), 'write');
  assert.equal(paymentWebhookClientId([root, write]), 'write');
  assert.equal(paymentWebhookClientId([{ ...write, disabled: true }, root]), 'root');
  assert.equal(paymentWebhookClientId([read, { ...write, expires_at: 1 }]), null);
});
