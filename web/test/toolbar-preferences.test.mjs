import assert from 'node:assert/strict';
import test from 'node:test';
import {
  loadLastToolbarRange,
  loadProjectToolbarPreferences,
  resolveGranularityForRangeChange,
  saveProjectToolbarPreferences,
  withBotFilterRules,
} from '../src/lib/toolbar-preferences.ts';

// Fixed synthetic reference timestamp: 2026-12-21T12:34:20.000Z (Monday)
const REF_NOW = Date.UTC(2026, 11, 21, 12, 34, 20);

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

test('defaults to 7d, day granularity, empty filters, and exclude bots when storage is empty', () => {
  const storage = createMemoryStorage();
  assert.equal(loadLastToolbarRange(storage), '7d');
  assert.deepEqual(loadProjectToolbarPreferences('proj_a', REF_NOW, 'UTC', storage), {
    range: '7d',
    granularity: 'day',
    filters: [],
    botFilter: 'exclude',
  });
});

test('persists and restores range, granularity, filters, and botFilter independently per project', () => {
  const storage = createMemoryStorage();
  const filtersA = [
    { id: 'flt_1', dimension: 'country', op: 'eq', values: ['US'] },
    { id: 'flt_2', dimension: 'path', op: 'contains', values: ['/docs'] },
  ];

  saveProjectToolbarPreferences(
    'proj_a',
    { range: 'today', granularity: 'minute', filters: filtersA, botFilter: 'only' },
    storage,
  );

  assert.equal(loadLastToolbarRange(storage), 'today');
  assert.deepEqual(loadProjectToolbarPreferences('proj_a', REF_NOW, 'UTC', storage), {
    range: 'today',
    granularity: 'minute',
    filters: filtersA,
    botFilter: 'only',
  });

  // An untouched second project inherits the global last-used range so there is no jump,
  // but never inherits another project's filter rules or botFilter override.
  assert.deepEqual(loadProjectToolbarPreferences('proj_b', REF_NOW, 'UTC', storage), {
    range: 'today',
    granularity: 'hour',
    filters: [],
    botFilter: 'exclude',
  });

  // Saving project B keeps project A's saved selections intact when switching back.
  saveProjectToolbarPreferences(
    'proj_b',
    { range: '30d', granularity: 'week', filters: [], botFilter: 'include' },
    storage,
  );
  assert.deepEqual(loadProjectToolbarPreferences('proj_a', REF_NOW, 'UTC', storage), {
    range: 'today',
    granularity: 'minute',
    filters: filtersA,
    botFilter: 'only',
  });
  assert.deepEqual(loadProjectToolbarPreferences('proj_b', REF_NOW, 'UTC', storage), {
    range: '30d',
    granularity: 'week',
    filters: [],
    botFilter: 'include',
  });
});

test('sanitizes invalid or incompatible stored values gracefully', () => {
  const storage = createMemoryStorage();
  // Corrupt JSON falls back cleanly
  storage.setItem('trackdock.toolbar.project.v1:proj_bad', '{not-json');
  assert.deepEqual(loadProjectToolbarPreferences('proj_bad', REF_NOW, 'UTC', storage), {
    range: '7d',
    granularity: 'day',
    filters: [],
    botFilter: 'exclude',
  });

  // Stored granularity incompatible with stored range (e.g. minute on 30d) snaps to range default
  storage.setItem(
    'trackdock.toolbar.project.v1:proj_mismatch',
    JSON.stringify({
      range: '30d',
      granularity: 'minute',
      botFilter: 'bogus_mode',
      filters: [
        { id: 'ok_1', dimension: 'browser', op: 'in', values: ['Chrome', 'Safari'] },
        { id: 'bad_op', dimension: 'browser', op: 'DROP_TABLE', values: ['x'] },
        { id: '', dimension: 'country', op: 'eq', values: ['US'] },
        null,
      ],
    }),
  );
  assert.deepEqual(loadProjectToolbarPreferences('proj_mismatch', REF_NOW, 'UTC', storage), {
    range: '30d',
    granularity: 'day',
    filters: [{ id: 'ok_1', dimension: 'browser', op: 'in', values: ['Chrome', 'Safari'] }],
    botFilter: 'exclude',
  });
});

test('withBotFilterRules appends __bot is_not_set / is_set cleanly', () => {
  const base = [{ field: { kind: 'column', name: 'country' }, op: 'eq', value: 'US' }];
  assert.deepEqual(withBotFilterRules(base, 'include'), base);
  assert.deepEqual(withBotFilterRules(base, 'exclude'), [
    ...base,
    { field: { kind: 'prop', name: '__bot' }, op: 'is_not_set' },
  ]);
  assert.deepEqual(withBotFilterRules(base, 'only'), [
    ...base,
    { field: { kind: 'prop', name: '__bot' }, op: 'is_set' },
  ]);
});

test('resolveGranularityForRangeChange preserves custom granularity on same-scale step and resets across scales', () => {
  // Stepping today -> yesterday keeps user-picked minute granularity
  assert.equal(
    resolveGranularityForRangeChange('today', 'yesterday', 'minute', REF_NOW, 'UTC'),
    'minute',
  );
  // Stepping 7d -> previous 7d custom window keeps user-picked hour granularity
  const prev7d = `custom:${REF_NOW - 14 * 86_400_000}:${REF_NOW - 7 * 86_400_000}`;
  assert.equal(
    resolveGranularityForRangeChange('7d', prev7d, 'hour', REF_NOW, 'UTC'),
    'hour',
  );
  // Jumping across scales (7d -> today, today -> 30m, 30m -> 30d) switches to the natural default
  assert.equal(
    resolveGranularityForRangeChange('7d', 'today', 'day', REF_NOW, 'UTC'),
    'hour',
  );
  assert.equal(
    resolveGranularityForRangeChange('today', '30m', 'hour', REF_NOW, 'UTC'),
    'minute',
  );
  assert.equal(
    resolveGranularityForRangeChange('30m', '30d', 'minute', REF_NOW, 'UTC'),
    'day',
  );
});
