import assert from 'node:assert/strict';
import test from 'node:test';
import { filterDropdown } from '../src/lib/dropdown-search.ts';

const options = [
  { label: '支付成功', value: 'demo_checkout' },
  { label: 'Demo Start', value: 'demo_begin' },
  { label: 'Demo Restart', value: 'demo_retry' },
];

const search = (query) => filterDropdown(options, query, (opt) => [opt.label, opt.value]);

test('matches part of a localized label or underlying value, preserving the original order', () => {
  assert.deepEqual(search('成功'), [options[0]]);
  assert.deepEqual(search('  CHECKout '), [options[0]]);
  assert.deepEqual(search('starT'), [options[1], options[2]]);
});

test('returns no unrelated choices and restores the full list after clearing', () => {
  assert.deepEqual(search('missing'), []);
  assert.deepEqual(search('   '), options);
});
