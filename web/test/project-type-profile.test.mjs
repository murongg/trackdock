import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getProjectProfile,
  isFilterFieldAllowed,
  normalizeProjectType,
} from '../src/lib/project-type-profile.ts';

test('normalizeProjectType defaults unknown or missing values to web', () => {
  assert.equal(normalizeProjectType('web'), 'web');
  assert.equal(normalizeProjectType('app'), 'app');
  assert.equal(normalizeProjectType('backend'), 'backend');
  assert.equal(normalizeProjectType(undefined), 'web');
  assert.equal(normalizeProjectType(null), 'web');
  assert.equal(normalizeProjectType('desktop'), 'web');
});

test('navigation visibility isolates web-only features cleanly', () => {
  const web = getProjectProfile('web').nav;
  const app = getProjectProfile('app').nav;
  const backend = getProjectProfile('backend').nav;

  assert.deepEqual(web, {
    showAiGeo: true,
    showPages: true,
    showSessions: true,
    showReplays: true,
    pagesLabelKind: 'pages',
  });
  assert.deepEqual(app, {
    showAiGeo: false,
    showPages: true,
    showSessions: true,
    showReplays: false,
    pagesLabelKind: 'screens',
  });
  assert.deepEqual(backend, {
    showAiGeo: false,
    showPages: false,
    showSessions: false,
    showReplays: false,
    pagesLabelKind: 'pages',
  });
});

test('overview KPI sets, grid columns, and overlays match web, app, and backend profiles', () => {
  const web = getProjectProfile('web').overview;
  const app = getProjectProfile('app').overview;
  const backend = getProjectProfile('backend').overview;

  assert.equal(web.kpiKeys.length, 8);
  assert.equal(web.kpiColumnsClass, 'grid-cols-2 lg:grid-cols-4');
  assert.equal(web.defaultMetric, 'visitors');
  assert.equal(web.showAiSearchOverlay, true);

  assert.equal(app.kpiKeys.length, 6);
  assert.equal(app.kpiColumnsClass, 'grid-cols-2 lg:grid-cols-3');
  assert.equal(app.defaultMetric, 'visitors');
  assert.equal(app.showAiSearchOverlay, false);
  assert.equal(app.kpiKeys.includes('bounce_rate'), false);
  assert.equal(app.kpiKeys.includes('ai_geo'), false);
  assert.equal(app.techTabs[0], 'app_version');
  assert.equal(app.techTabs.includes('browsers'), false);

  assert.equal(backend.kpiKeys.length, 4);
  assert.deepEqual(backend.kpiKeys, ['events', 'visitors', 'events_per_profile', 'revenue']);
  assert.equal(backend.defaultMetric, 'events');
  assert.equal(backend.showAiSearchOverlay, false);
  assert.equal(backend.heatmapMetric, 'events');
  assert.deepEqual(backend.geoTabs, ['countries', 'regions', 'cities']);
});

test('filter fields hide web-only dimensions in app and backend projects', () => {
  // Web keeps browser, referrer, ai_engine
  assert.equal(isFilterFieldAllowed('web', 'browser'), true);
  assert.equal(isFilterFieldAllowed('web', 'ai_engine'), true);
  assert.equal(isFilterFieldAllowed('web', 'referrer'), true);

  // App drops browser/browser_version/channel/ai_engine/referrer but keeps app_version & utm
  assert.equal(isFilterFieldAllowed('app', 'browser'), false);
  assert.equal(isFilterFieldAllowed('app', 'props.browser_version'), false);
  assert.equal(isFilterFieldAllowed('app', 'ai_engine'), false);
  assert.equal(isFilterFieldAllowed('app', 'referrer'), false);
  assert.equal(isFilterFieldAllowed('app', 'props.app_version'), true);
  assert.equal(isFilterFieldAllowed('app', 'props.build_number'), true);
  assert.equal(isFilterFieldAllowed('app', 'utm_campaign'), true);

  // Backend drops traffic, tech, origin, network_provider, asn; keeps name, path, source, profile_id, custom
  assert.equal(isFilterFieldAllowed('backend', 'channel'), false);
  assert.equal(isFilterFieldAllowed('backend', 'browser'), false);
  assert.equal(isFilterFieldAllowed('backend', 'os'), false);
  assert.equal(isFilterFieldAllowed('backend', 'origin'), false);
  assert.equal(isFilterFieldAllowed('backend', 'network_provider'), false);
  assert.equal(isFilterFieldAllowed('backend', 'asn'), false);
  assert.equal(isFilterFieldAllowed('backend', 'name'), true);
  assert.equal(isFilterFieldAllowed('backend', 'path'), true);
  assert.equal(isFilterFieldAllowed('backend', 'source'), true);
  assert.equal(isFilterFieldAllowed('backend', 'profile_id'), true);
  assert.equal(isFilterFieldAllowed('backend', '__custom_prop__'), true);
});

test('studio templates for backend never hardcode screen_view or channel', () => {
  const backendStudio = getProjectProfile('backend').studio;
  assert.equal(backendStudio.templates.length, 6);
  for (const tpl of backendStudio.templates) {
    assert.notEqual(tpl.patch.breakdown, 'channel');
    for (const s of tpl.patch.series ?? []) {
      assert.notEqual(s.event, 'screen_view');
    }
    for (const step of tpl.patch.funnelSteps ?? []) {
      assert.notEqual(step, 'screen_view');
    }
  }
  assert.deepEqual(backendStudio.quickBreakdowns, ['name', 'path', 'profile_id', 'source', 'country']);
});

test('realtime tabs and public share KPIs adapt cleanly per project type', () => {
  assert.deepEqual(getProjectProfile('web').realtime.tabs, ['pages', 'referrers', 'countries']);
  assert.deepEqual(getProjectProfile('app').realtime.tabs, ['screens', 'events', 'countries']);
  assert.deepEqual(getProjectProfile('backend').realtime.tabs, ['events', 'endpoints', 'countries']);

  assert.deepEqual(getProjectProfile('web').share.kpis, ['visitors', 'sessions', 'pageviews', 'revenue']);
  assert.deepEqual(getProjectProfile('app').share.kpis, ['active_users', 'sessions', 'screen_views', 'revenue']);
  assert.deepEqual(getProjectProfile('backend').share.kpis, [
    'total_events',
    'active_profiles',
    'events_per_profile',
    'revenue',
  ]);
});
