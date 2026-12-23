import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildAlertConditionSpec,
  computeRetentionCurve,
  RETENTION_SAME_AS_ENTRY,
  resolveRetentionReturnEvent,
} from '../src/lib/analytics-spec.ts';

test('computeRetentionCurve excludes immature cohorts so today signups do not dilute D2 retention', () => {
  const cohorts = [
    // 2 days ago: 5 users, 2 returned on D2 -> 40%
    { cohort_ms: 1_766_000_000_000, cohort_size: 5, retained: [5, 3, 2] },
    // Today: 5 brand-new users, only D0 is mature
    { cohort_ms: 1_766_172_800_000, cohort_size: 5, retained: [5] },
  ];

  const curve = computeRetentionCurve(cohorts, 7, 'D');
  assert.deepEqual(curve.categories, ['D0', 'D1', 'D2']);
  assert.deepEqual(curve.values, [100, 60, 40]);
  assert.deepEqual(curve.perPeriod, [100, 60, 40, null, null, null, null]);
});

test('resolveRetentionReturnEvent cleanly distinguishes any event, same as entry, and specific event', () => {
  assert.equal(resolveRetentionReturnEvent('signup_completed', null), null);
  assert.equal(resolveRetentionReturnEvent('signup_completed', '$all'), null);
  assert.equal(
    resolveRetentionReturnEvent('signup_completed', RETENTION_SAME_AS_ENTRY),
    'signup_completed',
  );
  assert.equal(resolveRetentionReturnEvent('$all', RETENTION_SAME_AS_ENTRY), 'screen_view');
  assert.equal(resolveRetentionReturnEvent('signup_completed', 'feature_used'), 'feature_used');
});

test('buildAlertConditionSpec preserves distinct event_name for metric_threshold alerts', () => {
  const signupAlert = buildAlertConditionSpec({
    kind: 'metric_threshold',
    eventName: 'signup_completed',
    thresholdValue: '50',
  });
  const loginAlert = buildAlertConditionSpec({
    kind: 'metric_threshold',
    eventName: 'login',
    thresholdValue: '50',
  });
  const allAlert = buildAlertConditionSpec({
    kind: 'metric_threshold',
    eventName: '$all',
    thresholdValue: '100',
  });
  const revAlert = buildAlertConditionSpec({
    kind: 'metric_threshold',
    eventName: '$revenue',
    thresholdValue: '500',
  });

  assert.equal(signupAlert.metric, 'total_events');
  assert.equal(signupAlert.event_name, 'signup_completed');
  assert.equal(loginAlert.metric, 'total_events');
  assert.equal(loginAlert.event_name, 'login');
  assert.notDeepEqual(signupAlert, loginAlert);
  assert.equal('event_name' in allAlert, false);
  assert.equal(revAlert.metric, 'total_revenue');
  assert.equal(revAlert.event_name, '$revenue');

  const crawlerSpike = buildAlertConditionSpec({
    kind: 'geo_crawler_error_spike',
    eventName: 'OAI-SearchBot',
    thresholdValue: '25',
  });
  assert.equal(crawlerSpike.bot_name, 'OAI-SearchBot');
  assert.equal(crawlerSpike.threshold, 25);
  assert.equal(crawlerSpike.min_hits, 5);

  const referralDrop = buildAlertConditionSpec({
    kind: 'geo_referral_drop',
    eventName: 'organic_search',
    thresholdValue: '45',
  });
  assert.equal(referralDrop.channel, 'organic_search');
  assert.equal(referralDrop.threshold, 45);
});
