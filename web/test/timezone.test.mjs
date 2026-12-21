import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDateRange } from '../src/lib/date-range.ts';

test('dashboard ranges include the project timezone and keep the rolling window', () => {
  const range = buildDateRange('7d', Date.UTC(2025, 0, 1), 'Asia/Shanghai');
  assert.equal(range.timezone, 'Asia/Shanghai');
  assert.equal(range.end_ms - range.start_ms, 7 * 86_400_000);
});

test('chart and cohort dates follow the project across midnight and DST', async () => {
  const { bucketLabels, projectDate } = await import('../src/lib/timezone.ts');
  const midnight = Date.parse('2025-01-01T16:00:00Z');
  assert.equal(projectDate(midnight, 'Asia/Shanghai'), '2025-01-02');
  assert.deepEqual(bucketLabels([{ bucket_ms: midnight }], 'day', 'Asia/Shanghai'), ['1/2']);
  const points = ['06', '07'].map(h => ({ bucket_ms: Date.parse(`2025-03-09T${h}:00:00Z`) }));
  assert.deepEqual(bucketLabels(points, 'hour', 'America/New_York'), ['01:00', '03:00']);
});
