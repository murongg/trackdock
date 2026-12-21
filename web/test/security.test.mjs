import assert from 'node:assert/strict';
import test from 'node:test';
import { listValues, localTime } from '../src/lib/security.ts';

test('policy lists support both comma separators and empty lists', () => {
  assert.deepEqual(listValues(' app.example.test， api.example.test,app.example.test '), ['app.example.test', 'api.example.test']);
  assert.deepEqual(listValues(''), []);
});

test('key expiry displays a local time that round trips to UTC', () => {
  const time = Date.UTC(2030, 0, 15, 18, 30, 15);
  assert.equal(new Date(localTime(time)).getTime(), time);
  assert.equal(localTime(null), '');
});
