import assert from 'node:assert/strict';
import test from 'node:test';
import {
  needsProjectEventsCheck,
  shouldShowProjectOnboarding,
} from '../src/lib/overview-onboarding.ts';

test('needsProjectEventsCheck only activates when range metrics are zero with no active filters', () => {
  assert.equal(
    needsProjectEventsCheck({
      clientId: 'td_pub_demo',
      totalEvents: 0,
      filterCount: 0,
      botFilter: 'exclude',
    }),
    true,
  );
  // Active time range already has events -> no extra existence check needed.
  assert.equal(
    needsProjectEventsCheck({
      clientId: 'td_pub_demo',
      totalEvents: 5,
      filterCount: 0,
      botFilter: 'exclude',
    }),
    false,
  );
  // Filtered or bots-only views never show onboarding.
  assert.equal(
    needsProjectEventsCheck({
      clientId: 'td_pub_demo',
      totalEvents: 0,
      filterCount: 1,
      botFilter: 'exclude',
    }),
    false,
  );
  assert.equal(
    needsProjectEventsCheck({
      clientId: 'td_pub_demo',
      totalEvents: 0,
      filterCount: 0,
      botFilter: 'only',
    }),
    false,
  );
  // Before metrics resolve (null/undefined), wait before checking.
  assert.equal(
    needsProjectEventsCheck({
      clientId: 'td_pub_demo',
      totalEvents: null,
      filterCount: 0,
      botFilter: 'exclude',
    }),
    false,
  );
});

test('shouldShowProjectOnboarding hides card when 30m range has 0 events but project already has historical events', () => {
  assert.equal(
    shouldShowProjectOnboarding({
      loading: false,
      clientId: 'td_pub_demo',
      totalEvents: 0,
      filterCount: 0,
      botFilter: 'exclude',
      projectHasEvents: true,
    }),
    false,
  );
});

test('shouldShowProjectOnboarding waits while projectHasEvents is unknown to prevent flicker', () => {
  assert.equal(
    shouldShowProjectOnboarding({
      loading: false,
      clientId: 'td_pub_demo',
      totalEvents: 0,
      filterCount: 0,
      botFilter: 'exclude',
      projectHasEvents: undefined,
    }),
    false,
  );
});

test('shouldShowProjectOnboarding shows card only for genuinely empty projects', () => {
  assert.equal(
    shouldShowProjectOnboarding({
      loading: false,
      clientId: 'td_pub_demo',
      totalEvents: 0,
      filterCount: 0,
      botFilter: 'exclude',
      projectHasEvents: false,
    }),
    true,
  );

  // Loading metrics still suppresses onboarding.
  assert.equal(
    shouldShowProjectOnboarding({
      loading: true,
      clientId: 'td_pub_demo',
      totalEvents: 0,
      filterCount: 0,
      botFilter: 'exclude',
      projectHasEvents: false,
    }),
    false,
  );
});
