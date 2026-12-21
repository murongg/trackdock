export type ProjectType = 'web' | 'app' | 'backend';

export type OverviewMetricKey =
  | 'visitors'
  | 'sessions'
  | 'pageviews'
  | 'pages_per_session'
  | 'bounce_rate'
  | 'duration'
  | 'events'
  | 'events_per_profile'
  | 'revenue'
  | 'ai_geo';

export type OverviewGeoTab = 'countries' | 'regions' | 'cities' | 'network_provider' | 'asn';

export type OverviewTechTab =
  | 'devices'
  | 'browsers'
  | 'browser_version'
  | 'os'
  | 'os_version'
  | 'brands'
  | 'models'
  | 'app_version'
  | 'build_number';

export type OverviewAttributionTab =
  | 'refs'
  | 'urls'
  | 'ai_engines'
  | 'types'
  | 'utm_source'
  | 'utm_medium'
  | 'utm_campaign'
  | 'utm_term'
  | 'utm_content'
  | 'locale';

export type FilterGroupId = 'traffic' | 'content' | 'geo' | 'tech' | 'userRevenue' | 'custom';

export type RealtimeRightTabKey =
  | 'pages'
  | 'screens'
  | 'endpoints'
  | 'referrers'
  | 'events'
  | 'countries';

export type ShareKpiKey =
  | 'visitors'
  | 'active_users'
  | 'sessions'
  | 'pageviews'
  | 'screen_views'
  | 'total_events'
  | 'active_profiles'
  | 'events_per_profile'
  | 'revenue';

export interface StudioTemplatePatch {
  chartType?: 'line' | 'area' | 'bar' | 'composition' | 'funnel' | 'retention' | 'donut' | 'metric' | 'table';
  series?: Array<{
    id: string;
    event: string;
    agg: 'count' | 'unique_users' | 'unique_sessions' | 'events_per_user' | 'sum' | 'avg' | 'p95';
    numericField?: 'revenue' | 'props.latency_ms' | 'props.seats' | 'props.token_count' | 'props.cart_value';
  }>;
  filters?: Array<{
    id: string;
    field: string;
    op: 'eq' | 'neq' | 'contains' | 'gt' | 'gte' | 'lte' | 'is_set';
    value: string;
  }>;
  breakdown?: string;
  range?: '24h' | '7d' | '30d' | '90d';
  bucket?: 'hour' | 'day' | 'week' | 'month';
  cumulative?: boolean;
  funnelSteps?: string[];
  funnelWindow?: '1h' | '24h' | '7d' | '30d';
  funnelOrder?: 'loose' | 'strict';
  retentionPeriod?: 'day' | 'week' | 'month';
  retentionReturnEvent?: string | null;
}

export interface StudioProfileTemplate {
  id: string;
  labelKey: string;
  patch: StudioTemplatePatch;
}

export interface ProjectTypeProfile {
  type: ProjectType;
  nav: {
    showAiGeo: boolean;
    showPages: boolean;
    showSessions: boolean;
    showReplays: boolean;
    pagesLabelKind: 'pages' | 'screens';
  };
  overview: {
    kpiKeys: OverviewMetricKey[];
    kpiColumnsClass: string;
    defaultMetric: OverviewMetricKey;
    showAiSearchOverlay: boolean;
    heatmapMetric: 'visitors' | 'events';
    attributionTabs: OverviewAttributionTab[];
    defaultAttributionTab: OverviewAttributionTab;
    techTabs: OverviewTechTab[];
    defaultTechTab: OverviewTechTab;
    geoTabs: OverviewGeoTab[];
    mixDimension: 'channel' | 'os' | 'name';
  };
  filters: {
    allowedGroups: FilterGroupId[];
    defaultFieldKey: string;
    presetIds: string[];
    hiddenFieldKeys: string[];
  };
  studio: {
    defaultTitleKey: string;
    defaultBreakdown: string;
    quickBreakdowns: string[];
    templates: StudioProfileTemplate[];
    hiddenDimensions: string[];
  };
  pages: {
    defaultShowBounce: boolean;
  };
  sessions: {
    defaultVisibleCols: {
      bounce: boolean;
      referrer: boolean;
      browser: boolean;
      events: boolean;
    };
  };
  realtime: {
    tabs: [RealtimeRightTabKey, RealtimeRightTabKey, RealtimeRightTabKey];
    defaultPingEvent: string;
  };
  funnels: {
    defaultSteps: Array<{ label: string; event: string }>;
  };
  retention: {
    defaultStartEvent: string | null;
  };
  share: {
    kpis: [ShareKpiKey, ShareKpiKey, ShareKpiKey, ShareKpiKey];
  };
}

export function normalizeProjectType(raw?: string | null): ProjectType {
  if (raw === 'app' || raw === 'backend') return raw;
  return 'web';
}

const WEB_PROFILE: ProjectTypeProfile = {
  type: 'web',
  nav: {
    showAiGeo: true,
    showPages: true,
    showSessions: true,
    showReplays: true,
    pagesLabelKind: 'pages',
  },
  overview: {
    kpiKeys: [
      'visitors',
      'sessions',
      'pageviews',
      'pages_per_session',
      'bounce_rate',
      'duration',
      'revenue',
      'ai_geo',
    ],
    kpiColumnsClass: 'grid-cols-2 lg:grid-cols-4',
    defaultMetric: 'visitors',
    showAiSearchOverlay: true,
    heatmapMetric: 'visitors',
    attributionTabs: [
      'refs',
      'urls',
      'ai_engines',
      'types',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_term',
      'utm_content',
    ],
    defaultAttributionTab: 'refs',
    techTabs: ['devices', 'browsers', 'browser_version', 'os', 'os_version', 'brands', 'models'],
    defaultTechTab: 'devices',
    geoTabs: ['countries', 'regions', 'cities', 'network_provider', 'asn'],
    mixDimension: 'channel',
  },
  filters: {
    allowedGroups: ['traffic', 'content', 'geo', 'tech', 'userRevenue', 'custom'],
    defaultFieldKey: 'channel',
    presetIds: ['ai', 'organic', 'mobile', 'desktop', 'utm', 'revenue', 'non_direct'],
    hiddenFieldKeys: ['props.app_version', 'props.build_number'],
  },
  studio: {
    defaultTitleKey: 'studio.defaultTitle',
    defaultBreakdown: 'country',
    quickBreakdowns: ['country', 'channel', 'path', 'browser', 'source'],
    hiddenDimensions: ['props.app_version', 'props.device_model'],
    templates: [
      {
        id: 'active_trend',
        labelKey: 'studio.tpl.active_trend',
        patch: {
          chartType: 'line',
          series: [
            { id: 's1', event: 'screen_view', agg: 'unique_users' },
            { id: 's2', event: 'signup_completed', agg: 'unique_users' },
          ],
          filters: [],
          breakdown: 'none',
          range: '7d',
          bucket: 'day',
          cumulative: false,
        },
      },
      {
        id: 'channel_bar',
        labelKey: 'studio.tpl.channel_bar',
        patch: {
          chartType: 'bar',
          series: [{ id: 's1', event: 'screen_view', agg: 'count' }],
          filters: [],
          breakdown: 'channel',
          range: '7d',
          cumulative: false,
        },
      },
      {
        id: 'country_donut',
        labelKey: 'studio.tpl.country_donut',
        patch: {
          chartType: 'donut',
          series: [{ id: 's1', event: 'screen_view', agg: 'unique_users' }],
          filters: [],
          breakdown: 'country',
          range: '7d',
          cumulative: false,
        },
      },
      {
        id: 'signup_funnel',
        labelKey: 'studio.tpl.signup_funnel',
        patch: {
          chartType: 'funnel',
          funnelSteps: ['screen_view', 'pricing_viewed', 'signup_completed'],
          funnelWindow: '7d',
          funnelOrder: 'loose',
          filters: [],
          breakdown: 'none',
          range: '30d',
        },
      },
      {
        id: 'revenue_area',
        labelKey: 'studio.tpl.revenue_area',
        patch: {
          chartType: 'area',
          series: [{ id: 's1', event: '$revenue', agg: 'sum', numericField: 'revenue' }],
          filters: [],
          breakdown: 'none',
          range: '30d',
          bucket: 'day',
          cumulative: false,
        },
      },
      {
        id: 'retention_matrix',
        labelKey: 'studio.tpl.retention_matrix',
        patch: {
          chartType: 'retention',
          series: [{ id: 's1', event: 'screen_view', agg: 'unique_users' }],
          retentionPeriod: 'day',
          retentionReturnEvent: null,
          filters: [],
          breakdown: 'none',
          range: '30d',
        },
      },
    ],
  },
  pages: {
    defaultShowBounce: true,
  },
  sessions: {
    defaultVisibleCols: {
      bounce: true,
      referrer: true,
      browser: true,
      events: false,
    },
  },
  realtime: {
    tabs: ['pages', 'referrers', 'countries'],
    defaultPingEvent: 'screen_view',
  },
  funnels: {
    defaultSteps: [
      { label: 'Landing / View', event: 'screen_view' },
      { label: 'Signed Up', event: 'signup_completed' },
      { label: 'SDK Connected', event: 'sdk_connected' },
      { label: 'Converted ($)', event: '$revenue' },
    ],
  },
  retention: {
    defaultStartEvent: 'screen_view',
  },
  share: {
    kpis: ['visitors', 'sessions', 'pageviews', 'revenue'],
  },
};

const APP_PROFILE: ProjectTypeProfile = {
  type: 'app',
  nav: {
    showAiGeo: false,
    showPages: true,
    showSessions: true,
    showReplays: false,
    pagesLabelKind: 'screens',
  },
  overview: {
    kpiKeys: ['visitors', 'sessions', 'pageviews', 'pages_per_session', 'duration', 'revenue'],
    kpiColumnsClass: 'grid-cols-2 lg:grid-cols-3',
    defaultMetric: 'visitors',
    showAiSearchOverlay: false,
    heatmapMetric: 'visitors',
    attributionTabs: ['utm_campaign', 'utm_source', 'utm_medium', 'locale'],
    defaultAttributionTab: 'utm_campaign',
    techTabs: ['app_version', 'build_number', 'os', 'os_version', 'models', 'brands', 'devices'],
    defaultTechTab: 'app_version',
    geoTabs: ['countries', 'regions', 'cities', 'network_provider', 'asn'],
    mixDimension: 'os',
  },
  filters: {
    allowedGroups: ['traffic', 'content', 'geo', 'tech', 'userRevenue', 'custom'],
    defaultFieldKey: 'props.app_version',
    presetIds: ['ios', 'android', 'utm', 'revenue'],
    hiddenFieldKeys: [
      'channel',
      'ai_engine',
      'referrer',
      'props.utm_term',
      'props.utm_content',
      'origin',
      'browser',
      'props.browser_version',
    ],
  },
  studio: {
    defaultTitleKey: 'studio.tpl.app_active_trend',
    defaultBreakdown: 'props.app_version',
    quickBreakdowns: ['props.app_version', 'os', 'props.device_model', 'path', 'country'],
    hiddenDimensions: ['ai_engine', 'channel', 'referrer', 'origin', 'browser'],
    templates: [
      {
        id: 'app_active_trend',
        labelKey: 'studio.tpl.app_active_trend',
        patch: {
          chartType: 'line',
          series: [
            { id: 's1', event: 'screen_view', agg: 'unique_users' },
            { id: 's2', event: 'app_launch', agg: 'unique_users' },
          ],
          filters: [],
          breakdown: 'none',
          range: '7d',
          bucket: 'day',
          cumulative: false,
        },
      },
      {
        id: 'app_version_bar',
        labelKey: 'studio.tpl.app_version_bar',
        patch: {
          chartType: 'bar',
          series: [{ id: 's1', event: '$all', agg: 'unique_users' }],
          filters: [],
          breakdown: 'props.app_version',
          range: '7d',
          cumulative: false,
        },
      },
      {
        id: 'os_donut',
        labelKey: 'studio.tpl.os_donut',
        patch: {
          chartType: 'donut',
          series: [{ id: 's1', event: '$all', agg: 'unique_users' }],
          filters: [],
          breakdown: 'os',
          range: '7d',
          cumulative: false,
        },
      },
      {
        id: 'app_onboarding_funnel',
        labelKey: 'studio.tpl.app_onboarding_funnel',
        patch: {
          chartType: 'funnel',
          funnelSteps: ['app_launch', 'screen_view', 'signup_completed'],
          funnelWindow: '7d',
          funnelOrder: 'loose',
          filters: [],
          breakdown: 'none',
          range: '30d',
        },
      },
      {
        id: 'revenue_area',
        labelKey: 'studio.tpl.revenue_area',
        patch: {
          chartType: 'area',
          series: [{ id: 's1', event: '$revenue', agg: 'sum', numericField: 'revenue' }],
          filters: [],
          breakdown: 'none',
          range: '30d',
          bucket: 'day',
          cumulative: false,
        },
      },
      {
        id: 'app_retention_matrix',
        labelKey: 'studio.tpl.retention_matrix',
        patch: {
          chartType: 'retention',
          series: [{ id: 's1', event: 'app_launch', agg: 'unique_users' }],
          retentionPeriod: 'day',
          retentionReturnEvent: null,
          filters: [],
          breakdown: 'none',
          range: '30d',
        },
      },
    ],
  },
  pages: {
    defaultShowBounce: false,
  },
  sessions: {
    defaultVisibleCols: {
      bounce: false,
      referrer: false,
      browser: false,
      events: true,
    },
  },
  realtime: {
    tabs: ['screens', 'events', 'countries'],
    defaultPingEvent: 'screen_view',
  },
  funnels: {
    defaultSteps: [
      { label: 'App Launch', event: 'app_launch' },
      { label: 'Screen View', event: 'screen_view' },
      { label: 'Signed Up', event: 'signup_completed' },
      { label: 'Converted ($)', event: '$revenue' },
    ],
  },
  retention: {
    defaultStartEvent: 'app_launch',
  },
  share: {
    kpis: ['active_users', 'sessions', 'screen_views', 'revenue'],
  },
};

const BACKEND_PROFILE: ProjectTypeProfile = {
  type: 'backend',
  nav: {
    showAiGeo: false,
    showPages: false,
    showSessions: false,
    showReplays: false,
    pagesLabelKind: 'pages',
  },
  overview: {
    kpiKeys: ['events', 'visitors', 'events_per_profile', 'revenue'],
    kpiColumnsClass: 'grid-cols-2 lg:grid-cols-4',
    defaultMetric: 'events',
    showAiSearchOverlay: false,
    heatmapMetric: 'events',
    attributionTabs: [],
    defaultAttributionTab: 'refs',
    techTabs: [],
    defaultTechTab: 'devices',
    geoTabs: ['countries', 'regions', 'cities'],
    mixDimension: 'name',
  },
  filters: {
    allowedGroups: ['content', 'geo', 'userRevenue', 'custom'],
    defaultFieldKey: 'name',
    presetIds: ['server_source', 'webhook_source', 'revenue', 'has_path'],
    hiddenFieldKeys: [
      'channel',
      'ai_engine',
      'referrer',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'props.utm_term',
      'props.utm_content',
      'origin',
      'network_provider',
      'asn',
      'device',
      'browser',
      'props.browser_version',
      'os',
      'props.os_version',
      'props.device_brand',
      'props.device_model',
      'props.app_version',
      'props.build_number',
    ],
  },
  studio: {
    defaultTitleKey: 'studio.tpl.backend_throughput',
    defaultBreakdown: 'name',
    quickBreakdowns: ['name', 'path', 'profile_id', 'source', 'country'],
    hiddenDimensions: [
      'ai_engine',
      'channel',
      'referrer',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'origin',
      'network_provider',
      'asn',
      'device',
      'os',
      'browser',
      'props.app_version',
      'props.device_model',
    ],
    templates: [
      {
        id: 'backend_throughput',
        labelKey: 'studio.tpl.backend_throughput',
        patch: {
          chartType: 'line',
          series: [
            { id: 's1', event: '$all', agg: 'count' },
            { id: 's2', event: '$all', agg: 'unique_users' },
          ],
          filters: [],
          breakdown: 'none',
          range: '7d',
          bucket: 'day',
          cumulative: false,
        },
      },
      {
        id: 'backend_events_bar',
        labelKey: 'studio.tpl.backend_events_bar',
        patch: {
          chartType: 'bar',
          series: [{ id: 's1', event: '$all', agg: 'count' }],
          filters: [],
          breakdown: 'name',
          range: '7d',
          cumulative: false,
        },
      },
      {
        id: 'backend_endpoints_bar',
        labelKey: 'studio.tpl.backend_endpoints_bar',
        patch: {
          chartType: 'bar',
          series: [{ id: 's1', event: '$all', agg: 'count' }],
          filters: [],
          breakdown: 'path',
          range: '7d',
          cumulative: false,
        },
      },
      {
        id: 'revenue_area',
        labelKey: 'studio.tpl.revenue_area',
        patch: {
          chartType: 'area',
          series: [{ id: 's1', event: '$revenue', agg: 'sum', numericField: 'revenue' }],
          filters: [],
          breakdown: 'none',
          range: '30d',
          bucket: 'day',
          cumulative: false,
        },
      },
      {
        id: 'backend_source_donut',
        labelKey: 'studio.tpl.backend_source_donut',
        patch: {
          chartType: 'donut',
          series: [{ id: 's1', event: '$all', agg: 'unique_users' }],
          filters: [],
          breakdown: 'source',
          range: '7d',
          cumulative: false,
        },
      },
      {
        id: 'backend_retention_matrix',
        labelKey: 'studio.tpl.backend_retention_matrix',
        patch: {
          chartType: 'retention',
          series: [{ id: 's1', event: '$all', agg: 'unique_users' }],
          retentionPeriod: 'day',
          retentionReturnEvent: null,
          filters: [],
          breakdown: 'none',
          range: '30d',
        },
      },
    ],
  },
  pages: {
    defaultShowBounce: false,
  },
  sessions: {
    defaultVisibleCols: {
      bounce: false,
      referrer: false,
      browser: false,
      events: true,
    },
  },
  realtime: {
    tabs: ['events', 'endpoints', 'countries'],
    defaultPingEvent: 'api_request',
  },
  funnels: {
    defaultSteps: [
      { label: 'Step 1', event: 'signup_completed' },
      { label: 'Step 2', event: '$revenue' },
    ],
  },
  retention: {
    defaultStartEvent: null,
  },
  share: {
    kpis: ['total_events', 'active_profiles', 'events_per_profile', 'revenue'],
  },
};

const PROFILES: Record<ProjectType, ProjectTypeProfile> = {
  web: WEB_PROFILE,
  app: APP_PROFILE,
  backend: BACKEND_PROFILE,
};

export function getProjectProfile(projectType?: string | null): ProjectTypeProfile {
  return PROFILES[normalizeProjectType(projectType)];
}

export function isFilterFieldAllowed(projectType: string | null | undefined, fieldKey: string): boolean {
  const profile = getProjectProfile(projectType);
  return !profile.filters.hiddenFieldKeys.includes(fieldKey);
}
