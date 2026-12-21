import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOrigins } from '../src/lib/cors.ts';

test('normalizes browser origins and preserves distinct ports', () => {
  assert.deepEqual(parseOrigins(' https://APP.example.test:443/，https://app.example.test, http://localhost:3000 '),
    ['https://app.example.test', 'http://localhost:3000']);
  assert.deepEqual(parseOrigins('  '), []);
  assert.deepEqual(parseOrigins(' * '), ['*']);
});

test('rejects the entire list on malformed or ambiguous entries', () => {
  for (const entry of ['', '*', 'app.example.test', 'ftp://example.test', 'https://*.example.test',
    'https://example.test/path', 'https://example.test/..', 'https://user@example.test',
    'https://example.test?x', 'https://example.test#x', 'https://', 'https://example.test:99999']) {
    assert.equal(parseOrigins(`https://app.example.test,${entry}`), null, entry);
  }
});
