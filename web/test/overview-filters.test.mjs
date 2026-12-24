import assert from 'node:assert/strict';
import test from 'node:test';
import {
  invertFilterOp,
  isDimensionValueFiltered,
  isValidCustomPropKey,
  toBackendFilterRules,
  trafficFilters,
  toggleDimensionValueFilter,
  upsertFilterRule,
} from '../src/lib/overview-filters.ts';

test('toBackendFilterRules converts eq, in, is_set, numeric, and custom prop rules accurately', () => {
  const rules = [
    { id: '1', dimension: 'country', op: 'in', values: ['US', 'GB'] },
    { id: '2', dimension: 'utm_source', op: 'is_set', values: [] },
    { id: '3', dimension: 'revenue', op: 'gte', values: ['99.5'] },
    { id: '4', dimension: 'props.plan', op: 'neq', values: ['free'] },
    { id: '5', dimension: 'path', op: 'starts_with', values: ['/docs'] },
    // Empty multi-value or invalid numeric should be safely skipped rather than emitting 400 queries
    { id: '6', dimension: 'browser', op: 'in', values: [] },
    { id: '7', dimension: 'revenue', op: 'gt', values: ['not-a-number'] },
  ];

  assert.deepEqual(toBackendFilterRules(rules), [
    { field: { kind: 'column', name: 'country' }, op: 'in', value: ['US', 'GB'] },
    { field: { kind: 'column', name: 'utm_source' }, op: 'is_set' },
    { field: { kind: 'column', name: 'revenue' }, op: 'gte', value: 99.5 },
    { field: { kind: 'prop', name: 'plan' }, op: 'neq', value: 'free' },
    { field: { kind: 'column', name: 'path' }, op: 'starts_with', value: '/docs' },
  ]);
});

test('invertFilterOp flips reversible operators cleanly and returns null for starts_with', () => {
  assert.equal(invertFilterOp('eq'), 'neq');
  assert.equal(invertFilterOp('neq'), 'eq');
  assert.equal(invertFilterOp('in'), 'not_in');
  assert.equal(invertFilterOp('not_in'), 'in');
  assert.equal(invertFilterOp('contains'), 'not_contains');
  assert.equal(invertFilterOp('not_contains'), 'contains');
  assert.equal(invertFilterOp('is_set'), 'is_not_set');
  assert.equal(invertFilterOp('is_not_set'), 'is_set');
  assert.equal(invertFilterOp('gt'), 'lte');
  assert.equal(invertFilterOp('gte'), 'lt');
  assert.equal(invertFilterOp('starts_with'), null);
});

test('isValidCustomPropKey mirrors backend SQL-safe allowlist rules', () => {
  assert.equal(isValidCustomPropKey('plan'), true);
  assert.equal(isValidCustomPropKey('utm_term'), true);
  assert.equal(isValidCustomPropKey('user.tier-2'), true);
  assert.equal(isValidCustomPropKey(''), false);
  assert.equal(isValidCustomPropKey('.leadingDot'), false);
  assert.equal(isValidCustomPropKey('bad key; DROP'), false);
  assert.equal(isValidCustomPropKey('a'.repeat(65)), false);
});

test('toggleDimensionValueFilter toggles exact row filters without clobbering negative rules', () => {
  const initial = [
    { id: 'neg-1', dimension: 'path', op: 'not_contains', values: ['/admin'] },
  ];
  const added = toggleDimensionValueFilter(initial, 'path', '/pricing', 'eq');
  assert.equal(added.length, 2);
  assert.equal(isDimensionValueFiltered(added, 'path', '/pricing'), true);
  assert.equal(isDimensionValueFiltered(added, 'path', '/admin'), false);

  // Clicking another row of the same positive dimension replaces the single-value positive match
  const switched = toggleDimensionValueFilter(added, 'path', '/docs', 'eq');
  assert.equal(switched.length, 2);
  assert.equal(switched[0].id, 'neg-1');
  assert.deepEqual(switched[1].values, ['/docs']);

  // Clicking the active row again removes it while preserving unrelated negative rule
  const removed = toggleDimensionValueFilter(switched, 'path', '/docs', 'eq');
  assert.equal(removed.length, 1);
  assert.equal(removed[0].id, 'neg-1');
});

test('upsertFilterRule updates an existing rule by id and deduplicates identical new rules', () => {
  const base = [{ id: 'f1', dimension: 'channel', op: 'eq', values: ['ai_search'] }];
  const deduped = upsertFilterRule(base, {
    id: 'f2',
    dimension: 'channel',
    op: 'eq',
    values: ['ai_search'],
  });
  assert.equal(deduped.length, 1);

  const edited = upsertFilterRule(base, {
    id: 'f1',
    dimension: 'channel',
    op: 'in',
    values: ['ai_search', 'organic_search'],
  });
  assert.equal(edited.length, 1);
  assert.deepEqual(edited[0].values, ['ai_search', 'organic_search']);
});

test('source row selections target the session entry even on later views', () => {
  const filters = toggleDimensionValueFilter([], 'session.source', 'chatgpt.com');
  assert.deepEqual(toBackendFilterRules(filters), [
    { field: { kind: 'session', name: 'source' }, op: 'eq', value: 'chatgpt.com' },
  ]);
});

test('web traffic metrics require a view without changing revenue and explicit event filters', () => {
  const bot = { field: { kind: 'prop', name: '__bot' }, op: 'is_not_set' };
  const filters = [bot];
  assert.deepEqual(trafficFilters(filters, 'web'), [
    bot, { field: { kind: 'column', name: 'name' }, op: 'eq', value: 'screen_view' },
  ]);
  assert.deepEqual(filters, [bot]);
  assert.equal(trafficFilters(filters, 'app'), filters);
  const events = [{ field: { kind: 'column', name: 'name' }, op: 'eq', value: 'signup' }];
  assert.equal(trafficFilters(events, 'web'), events);
});

test('a direct entry selects missing session source and can be toggled off', () => {
  const selected = toggleDimensionValueFilter([], 'session.source', '');
  assert.deepEqual(toBackendFilterRules(selected), [
    { field: { kind: 'session', name: 'source' }, op: 'is_not_set' },
  ]);
  assert.equal(isDimensionValueFiltered(selected, 'session.source', ''), true);
  assert.deepEqual(toggleDimensionValueFilter(selected, 'session.source', ''), []);
  const switched = toggleDimensionValueFilter(selected, 'session.source', 'example.test');
  assert.equal(switched.length, 1);
  assert.equal(isDimensionValueFiltered(switched, 'session.source', 'example.test'), true);
});
