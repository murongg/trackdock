export type CustomChartType =
  | 'line'
  | 'area'
  | 'bar'
  | 'composition'
  | 'funnel'
  | 'retention'
  | 'donut'
  | 'metric'
  | 'table';

export type CustomEventKey = string;

export type CustomAggKey =
  | 'count'
  | 'unique_users'
  | 'unique_sessions'
  | 'events_per_user'
  | 'sum'
  | 'avg'
  | 'p95';

export type NumericFieldKey =
  | 'revenue'
  | 'props.latency_ms'
  | 'props.seats'
  | 'props.token_count'
  | 'props.cart_value';

export type CustomBreakdownKey =
  | 'none'
  // Traffic & GEO
  | 'ai_engine'
  | 'channel'
  | 'referrer'
  | 'utm_source'
  | 'utm_medium'
  | 'utm_campaign'
  // Content & Product
  | 'name'
  | 'path'
  | 'origin'
  | 'source'
  | 'profile_id'
  // Geo & Tech
  | 'country'
  | 'region'
  | 'city'
  | 'network_provider'
  | 'asn'
  | 'device'
  | 'os'
  | 'browser'
  // App & Custom JSON properties
  | 'props.app_version'
  | 'props.device_model'
  | 'props.plan'
  | 'props.seats'
  | 'props.llm_model';

import type { TimeBucketKey, TimeRangeKey } from '@/lib/date-range';

export type FilterOpKey = 'eq' | 'neq' | 'contains' | 'gt' | 'gte' | 'lte' | 'is_set';
export type StudioRangeKey = TimeRangeKey;
export type StudioBucketKey = TimeBucketKey;

export interface StudioSeriesItem {
  id: string;
  event: CustomEventKey;
  agg: CustomAggKey;
  numericField?: NumericFieldKey;
}

export interface StudioFilterRule {
  id: string;
  field: Exclude<CustomBreakdownKey, 'none'>;
  op: FilterOpKey;
  value: string;
}

export interface DimensionGroup {
  group: string;
  items: Array<{ id: CustomBreakdownKey; label: string; kind: 'column' | 'prop' }>;
}

export const STUDIO_EVENTS: Array<{ id: CustomEventKey; label: string; category: string; baseWeight: number }> = [
  { id: '$all', label: 'All Events', category: 'All', baseWeight: 1.0 },
  { id: 'screen_view', label: 'screen_view', category: 'Web', baseWeight: 1.0 },
  { id: 'signup_completed', label: 'signup_completed', category: 'Growth', baseWeight: 0.24 },
  { id: 'sdk_connected', label: 'sdk_connected', category: 'Activation', baseWeight: 0.16 },
  { id: 'checkout_started', label: 'checkout_started', category: 'Revenue', baseWeight: 0.14 },
  { id: '$revenue', label: '$revenue', category: 'Revenue', baseWeight: 0.38 },
  { id: 'feature_used', label: 'feature_used', category: 'Engagement', baseWeight: 0.52 },
  { id: 'funnel_created', label: 'funnel_created', category: 'Engagement', baseWeight: 0.11 },
  { id: 'geo_audit_run', label: 'geo_audit_run', category: 'GEO', baseWeight: 0.13 },
  { id: 'ai_crawler_hit', label: 'ai_crawler_hit', category: 'GEO', baseWeight: 0.46 },
  { id: '$ai_generation', label: '$ai_generation', category: 'AI Obs', baseWeight: 0.31 },
];

export const STUDIO_AGGS: Array<{ id: CustomAggKey; label: string; needsNumeric?: boolean }> = [
  { id: 'count', label: 'Event Count' },
  { id: 'unique_users', label: 'Unique Users' },
  { id: 'unique_sessions', label: 'Sessions' },
  { id: 'events_per_user', label: 'Events / User' },
  { id: 'sum', label: 'Sum', needsNumeric: true },
  { id: 'avg', label: 'Average', needsNumeric: true },
  { id: 'p95', label: 'P95', needsNumeric: true },
];

export const NUMERIC_FIELDS: Array<{ id: NumericFieldKey; label: string; unit: string; scale: number }> = [
  { id: 'revenue', label: 'revenue ($)', unit: '$', scale: 79 },
  { id: 'props.latency_ms', label: 'props.latency_ms', unit: 'ms', scale: 420 },
  { id: 'props.seats', label: 'props.seats', unit: ' seats', scale: 4.6 },
  { id: 'props.token_count', label: 'props.token_count', unit: ' tok', scale: 1480 },
  { id: 'props.cart_value', label: 'props.cart_value ($)', unit: '$', scale: 124 },
];

export const DIMENSION_GROUPS: DimensionGroup[] = [
  {
    group: 'Traffic & GEO',
    items: [
      { id: 'ai_engine', label: 'AI Engine (GEO)', kind: 'column' },
      { id: 'channel', label: 'Channel', kind: 'column' },
      { id: 'referrer', label: 'Referrer Domain', kind: 'column' },
      { id: 'utm_source', label: 'UTM Source', kind: 'column' },
      { id: 'utm_medium', label: 'UTM Medium', kind: 'column' },
      { id: 'utm_campaign', label: 'UTM Campaign', kind: 'column' },
    ],
  },
  {
    group: 'Content & Source',
    items: [
      { id: 'name', label: 'Event Name', kind: 'column' },
      { id: 'path', label: 'Page Path', kind: 'column' },
      { id: 'origin', label: 'Origin Host', kind: 'column' },
      { id: 'source', label: 'Ingest Source', kind: 'column' },
      { id: 'profile_id', label: 'Profile ID', kind: 'column' },
    ],
  },
  {
    group: 'Geography & Tech',
    items: [
      { id: 'country', label: 'Country', kind: 'column' },
      { id: 'region', label: 'Region / State', kind: 'column' },
      { id: 'city', label: 'City', kind: 'column' },
      { id: 'network_provider', label: 'Network provider', kind: 'column' },
      { id: 'asn', label: 'ASN', kind: 'column' },
      { id: 'device', label: 'Device Type', kind: 'column' },
      { id: 'os', label: 'Operating System', kind: 'column' },
      { id: 'browser', label: 'Browser', kind: 'column' },
      { id: 'props.app_version', label: 'App Version', kind: 'prop' },
      { id: 'props.device_model', label: 'Device Model', kind: 'prop' },
    ],
  },
  {
    group: 'Custom JSON Props',
    items: [
      { id: 'props.plan', label: 'props.plan', kind: 'prop' },
      { id: 'props.seats', label: 'props.seats', kind: 'prop' },
      { id: 'props.llm_model', label: 'props.llm_model', kind: 'prop' },
    ],
  },
];

export const DIMENSION_BUCKETS: Record<Exclude<CustomBreakdownKey, 'none'>, Array<{ key: string; weight: number }>> = {
  ai_engine: [
    { key: 'chatgpt', weight: 0.36 },
    { key: 'perplexity', weight: 0.22 },
    { key: 'deepseek', weight: 0.16 },
    { key: 'claude', weight: 0.12 },
    { key: 'kimi', weight: 0.08 },
    { key: 'gemini', weight: 0.06 },
  ],
  channel: [
    { key: 'ai_search', weight: 0.38 },
    { key: 'organic_search', weight: 0.31 },
    { key: 'direct', weight: 0.16 },
    { key: 'social', weight: 0.09 },
    { key: 'referral', weight: 0.06 },
  ],
  referrer: [
    { key: 'chatgpt.com', weight: 0.31 },
    { key: 'google.com', weight: 0.28 },
    { key: 'github.com', weight: 0.16 },
    { key: 'perplexity.ai', weight: 0.12 },
    { key: 'news.ycombinator.com', weight: 0.08 },
    { key: 'x.com', weight: 0.05 },
  ],
  utm_source: [
    { key: 'chatgpt.com', weight: 0.33 },
    { key: 'github', weight: 0.24 },
    { key: 'producthunt', weight: 0.19 },
    { key: 'hackernews', weight: 0.14 },
    { key: 'newsletter', weight: 0.1 },
  ],
  utm_medium: [
    { key: 'ai_citation', weight: 0.41 },
    { key: 'organic', weight: 0.29 },
    { key: 'community', weight: 0.18 },
    { key: 'email', weight: 0.12 },
  ],
  utm_campaign: [
    { key: 'launch_v1', weight: 0.32 },
    { key: 'geo_playbook', weight: 0.26 },
    { key: 'rust_benchmark', weight: 0.22 },
    { key: 'sqlite_to_ch', weight: 0.2 },
  ],
  name: [
    { key: 'api_request', weight: 0.36 },
    { key: 'job_completed', weight: 0.24 },
    { key: 'signup_completed', weight: 0.18 },
    { key: 'webhook_received', weight: 0.12 },
    { key: '$revenue', weight: 0.1 },
  ],
  path: [
    { key: '/pricing', weight: 0.28 },
    { key: '/docs/quickstart', weight: 0.24 },
    { key: '/', weight: 0.21 },
    { key: '/geo', weight: 0.13 },
    { key: '/docs/clickhouse', weight: 0.09 },
    { key: '/changelog', weight: 0.05 },
  ],
  origin: [
    { key: 'https://app.example.test', weight: 0.65 },
    { key: 'https://docs.example.test', weight: 0.35 },
  ],
  source: [
    { key: 'web', weight: 0.63 },
    { key: 'server', weight: 0.19 },
    { key: 'webhook', weight: 0.08 },
    { key: 'mobile', weight: 0.05 },
    { key: 'desktop', weight: 0.05 },
  ],
  profile_id: [],
  country: [
    { key: 'US', weight: 0.37 },
    { key: 'CN', weight: 0.19 },
    { key: 'DE', weight: 0.14 },
    { key: 'GB', weight: 0.11 },
    { key: 'SG', weight: 0.1 },
    { key: 'JP', weight: 0.09 },
  ],
  region: [
    { key: 'US-CA', weight: 0.32 },
    { key: 'CN-SH', weight: 0.21 },
    { key: 'DE-BE', weight: 0.18 },
    { key: 'US-NY', weight: 0.16 },
    { key: 'GB-LND', weight: 0.13 },
  ],
  network_provider: [],
  asn: [],
  city: [
    { key: 'San Francisco', weight: 0.26 },
    { key: 'Shanghai', weight: 0.21 },
    { key: 'Singapore', weight: 0.18 },
    { key: 'Berlin', weight: 0.14 },
    { key: 'London', weight: 0.12 },
    { key: 'Tokyo', weight: 0.09 },
  ],
  device: [
    { key: 'desktop', weight: 0.74 },
    { key: 'mobile', weight: 0.22 },
    { key: 'tablet', weight: 0.04 },
  ],
  os: [
    { key: 'macOS', weight: 0.46 },
    { key: 'Windows', weight: 0.24 },
    { key: 'iOS', weight: 0.14 },
    { key: 'Linux', weight: 0.1 },
    { key: 'Android', weight: 0.06 },
  ],
  browser: [
    { key: 'Chrome', weight: 0.54 },
    { key: 'Safari', weight: 0.21 },
    { key: 'Arc', weight: 0.11 },
    { key: 'Firefox', weight: 0.09 },
    { key: 'Edge', weight: 0.05 },
  ],
  'props.app_version': [
    { key: '2.4.0', weight: 0.48 },
    { key: '2.3.1', weight: 0.31 },
    { key: '2.2.0', weight: 0.21 },
  ],
  'props.device_model': [
    { key: 'iPhone 16 Pro', weight: 0.34 },
    { key: 'Pixel 9', weight: 0.24 },
    { key: 'Galaxy S24', weight: 0.22 },
    { key: 'iPad Air', weight: 0.2 },
  ],
  'props.plan': [
    { key: 'pro', weight: 0.42 },
    { key: 'free', weight: 0.31 },
    { key: 'team', weight: 0.19 },
    { key: 'enterprise', weight: 0.08 },
  ],
  'props.seats': [
    { key: '1 seat', weight: 0.44 },
    { key: '2–5 seats', weight: 0.33 },
    { key: '6–20 seats', weight: 0.16 },
    { key: '20+ seats', weight: 0.07 },
  ],
  'props.llm_model': [
    { key: 'gpt-5-mini', weight: 0.34 },
    { key: 'claude-sonnet', weight: 0.27 },
    { key: 'gemini-2.5-flash', weight: 0.21 },
    { key: 'deepseek-r1', weight: 0.18 },
  ],
};

export const FILTER_PRESET_VALUES: Record<Exclude<CustomBreakdownKey, 'none'>, string[]> = Object.fromEntries(
  Object.entries(DIMENSION_BUCKETS).map(([k, list]) => [k, list.map((item) => item.key)]),
) as Record<Exclude<CustomBreakdownKey, 'none'>, string[]>;

export function getTimeCategories(range: StudioRangeKey, bucket: StudioBucketKey): string[] {
  if (bucket === 'minute') {
    return ['00:00', '00:10', '00:20', '00:30', '00:40', '00:50'];
  }
  if (bucket === 'hour' || range === '24h') {
    return ['00:00', '03:00', '06:00', '09:00', '12:00', '15:00', '18:00', '21:00'];
  }
  if (bucket === 'week') {
    return ['W1', 'W2', 'W3', 'W4', 'W5', 'W6', 'W7', 'W8'];
  }
  if (bucket === 'month') {
    return ['Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  }
  return range === '7d'
    ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
    : ['D1', 'D4', 'D7', 'D10', 'D13', 'D16', 'D19', 'D22', 'D25', 'D28'];
}

export const MONO_STEEL_PALETTE = [
  '#1d4ed8',
  '#3b82f6',
  '#60a5fa',
  '#64748b',
  '#94a3b8',
  '#475569',
];
