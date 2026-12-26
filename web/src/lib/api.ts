import {
  buildDateRange,
  type DateRangeDto,
  type TimeBucketKey,
  type TimeRangeKey,
} from '@/lib/date-range';

export { buildDateRange, type DateRangeDto, type TimeBucketKey, type TimeRangeKey };
import type {
  ProjectWidgetDto,
  PublicBadgeWidgetDto,
  PublicCounterWidgetDto,
  PublicRealtimeWidgetDto,
  WidgetOptionsDto,
  WidgetType,
} from '@/lib/widgets';

export type {
  ProjectWidgetDto,
  PublicBadgeWidgetDto,
  PublicCounterWidgetDto,
  PublicRealtimeWidgetDto,
  WidgetOptionsDto,
  WidgetType,
};

import type { BackendFieldRef as FieldRefDto } from './overview-filters';
export { toFieldRef, type BackendFieldRef as FieldRefDto } from './overview-filters';

export interface FilterRuleDto {
  field: FieldRefDto;
  op: string;
  value?: unknown;
}

export interface MetricsResultDto {
  total_events: number;
  unique_visitors: number;
  total_sessions: number;
  pageviews: number;
  bounce_rate: number;
  avg_session_duration_ms: number;
  total_revenue: number;
  revenue_by_currency: Record<string, number>;
  previous?: MetricsResultDto;
}

export interface LiveStatsDto {
  online_visitors: number;
  ai_online_visitors: number;
  active_sessions: number;
  per_minute: number[];
}

export interface TrendPointDto {
  bucket_ms: number;
  value: number;
}

export interface TrendSeriesDto {
  id: string;
  breakdown_value: string | null;
  points: TrendPointDto[];
}

export interface TrendResultDto {
  series: TrendSeriesDto[];
}

export interface BreakdownRowDto {
  sessions?: number;
  key: string;
  value: number;
}

export interface BreakdownResultDto {
  rows: BreakdownRowDto[];
}

export interface PageStatDto {
  path: string;
  title?: string | null;
  views: number;
  sessions: number;
  prev_sessions: number;
  entries: number;
  exits: number;
  bounce_rate: number;
  avg_duration_ms: number;
}

export interface PagesResultDto {
  pages: PageStatDto[];
}

export interface SessionListRowDto {
  session_id: string;
  profile_id: string;
  device_id: string;
  started_at_ms: number;
  ended_at_ms: number;
  duration_ms: number;
  event_count: number;
  pageview_count: number;
  is_bounce: boolean;
  entry_path: string;
  exit_path: string;
  referrer: string;
  channel: string;
  ai_engine: string;
  utm_source: string;
  country: string;
  device: string;
  browser: string;
  os: string;
}

export interface SessionListPageDto {
  sessions: SessionListRowDto[];
  total: number;
}

export interface FunnelStepResultDto {
  label: string;
  users: number;
  conversion_rate: number;
}

export interface FunnelResultDto {
  steps: FunnelStepResultDto[];
}

export interface RetentionCohortRowDto {
  cohort_ms: number;
  cohort_size: number;
  retained: number[];
}

export interface RetentionResultDto {
  cohorts: RetentionCohortRowDto[];
}

export interface EnrichedEventDto {
  event_id: string;
  project_id: string;
  name: string;
  source: string;
  profile_id: string;
  device_id: string;
  session_id: string;
  created_at_ms: number;
  path: string;
  origin: string;
  referrer: string;
  channel: string;
  ai_engine: string;
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  country: string;
  region: string;
  city: string;
  asn: string;
  network_provider: string;
  device: string;
  browser: string;
  os: string;
  revenue: number | null;
  currency: string | null;
  properties: Record<string, unknown>;
}

export interface EventPageDto {
  events: EnrichedEventDto[];
  next_cursor: [number, string] | null;
}

export interface ProfileSummaryDto {
  profile_id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
  avatar: string | null;
  properties: Record<string, unknown>;
  first_seen_ms: number;
  last_seen_ms: number;
  event_count: number;
  total_revenue: number;
  revenue_by_currency: Record<string, number>;
  counters: [string, number][];
}

export interface ProfileListPageDto {
  profiles: ProfileSummaryDto[];
  total: number;
}

export interface TimelinePageDto {
  events: EnrichedEventDto[];
  counters: [string, number][];
  next_cursor: [number, string] | null;
}

export interface CrawlerBotStatDto {
  bot_name: string;
  bot_category: string;
  hits: number;
  error_hits: number;
}

export interface CrawlerSourceStatDto extends CrawlerBotStatDto {
  verification: 'verified' | 'suspected' | 'unverified';
  network: string;
}

export interface CrawlerSummaryDto {
  total_hits: number;
  error_hits: number;
  by_bot: CrawlerBotStatDto[];
  by_source: CrawlerSourceStatDto[];
  top_paths: [string, number][];
}

export type GeoPageStatusKey =
  | 'blocked'
  | 'performing'
  | 'crawled_no_referrals'
  | 'under_crawled'
  | 'observed';

export interface GeoPageRowDto {
  path: string;
  crawler_hits: number;
  search_index_hits: number;
  live_fetch_hits: number;
  training_hits: number;
  crawler_error_hits: number;
  avg_crawler_latency_ms: number;
  ai_sessions: number;
  ai_visitors: number;
  ai_bounce_rate: number;
  ai_avg_duration_ms: number;
  ai_revenue_events: number;
  ai_revenue: number;
  ai_revenue_by_currency: Record<string, number>;
  top_ai_engine: string;
  top_bot: string;
  status: GeoPageStatusKey;
}

export interface GeoPagesResultDto {
  pages: GeoPageRowDto[];
}

export interface GeoTrendsResultDto {
  search_index_hits: TrendPointDto[];
  live_fetch_hits: TrendPointDto[];
  training_hits: TrendPointDto[];
  crawler_error_hits: TrendPointDto[];
  ai_sessions: TrendPointDto[];
}

export interface GeoStatusCodeStatDto {
  status_code: number;
  hits: number;
}

export interface GeoEngineStatDto {
  ai_engine: string;
  sessions: number;
  visitors: number;
  bounce_rate: number;
  avg_duration_ms: number;
}

export interface GeoPathEventStatDto {
  event_name: string;
  count: number;
  unique_users: number;
}

export interface GeoPathDetailDto {
  path: string;
  bots: CrawlerSourceStatDto[];
  status_codes: GeoStatusCodeStatDto[];
  engines: GeoEngineStatDto[];
  events: GeoPathEventStatDto[];
}

export interface SearchEngineStatDto {
  engine: string;
  category: 'organic_search' | 'ai_search';
  sessions: number;
  visitors: number;
  bounce_rate: number;
  avg_duration_ms: number;
  revenue_events: number;
  revenue: number;
  revenue_by_currency: Record<string, number>;
}

export interface SearchEnginesResultDto {
  total_organic_sessions: number;
  total_ai_sessions: number;
  engines: SearchEngineStatDto[];
}

export interface RobotsBotPolicyDto {
  bot_name: string;
  bot_category: string;
  verdict: 'allowed' | 'disallowed' | 'unspecified';
  matched_agent: string | null;
  observed_hits: number;
  observed_error_hits: number;
  waf_conflict: boolean;
}

export interface RobotsAuditDto {
  url: string;
  found: boolean;
  status_code: number | null;
  sitemaps: string[];
  bot_policies: RobotsBotPolicyDto[];
  waf_conflict_count: number;
}

export interface LlmsTxtAuditDto {
  url: string;
  found: boolean;
  status_code: number | null;
  bytes: number;
  has_h1: boolean;
  link_count: number;
  full_found: boolean;
  full_status_code: number | null;
  observed_crawler_hits: number;
}

export interface SitemapAuditDto {
  url: string;
  found: boolean;
  status_code: number | null;
  total_urls: number;
  crawled_urls: number;
  search_indexed_urls: number;
  coverage_pct: number;
  uncrawled_sample: string[];
  is_index?: boolean;
  sitemaps_discovered?: number;
  sitemaps_fetched?: number;
  child_sitemaps?: string[];
  truncated?: boolean;
}

export interface GeoAuditFindingDto {
  code: string;
  severity: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface GeoAuditResultDto {
  origin: string;
  checked_at_ms: number;
  score: number;
  robots: RobotsAuditDto;
  llms: LlmsTxtAuditDto;
  sitemap: SitemapAuditDto;
  findings: GeoAuditFindingDto[];
}

export interface GscStatusDto {
  oauth_configured: boolean;
  connected: boolean;
  google_email: string | null;
  site_url: string | null;
  brand_terms: string;
  updated_at_ms: number | null;
  redirect_uri?: string | null;
}

export interface GscSiteEntryDto {
  site_url: string;
  permission_level: string;
}

export interface GscOverviewMetricsDto {
  clicks: number;
  impressions: number;
  ctr_pct: number;
  avg_position: number;
  prev_clicks: number;
  prev_impressions: number;
  prev_ctr_pct: number;
  prev_avg_position: number;
}

export interface GscDailyPointDto {
  date: string;
  clicks: number;
  impressions: number;
  ctr_pct: number;
  position: number;
}

export interface GscSegmentSummaryDto {
  clicks: number;
  impressions: number;
  ctr_pct: number;
  avg_position: number;
  query_count: number;
}

export interface GscBrandedSplitDto {
  terms: string[];
  branded: GscSegmentSummaryDto;
  non_branded: GscSegmentSummaryDto;
}

export interface GscQueryRowDto {
  query: string;
  branded: boolean;
  clicks: number;
  impressions: number;
  ctr_pct: number;
  position: number;
  prev_clicks: number;
  prev_impressions: number;
  clicks_delta: number;
  position_delta: number;
}

export type GscOpportunityKind = 'strike_zone' | 'low_ctr' | 'rising' | 'falling';

export interface GscOpportunityDto {
  kind: GscOpportunityKind;
  query: string;
  clicks: number;
  impressions: number;
  ctr_pct: number;
  position: number;
  clicks_delta: number;
  position_delta: number;
  expected_ctr_pct: number | null;
}

export type SeoGeoSignalKey =
  | 'ai_overview_risk'
  | 'seo_strong_geo_weak'
  | 'geo_leading_seo'
  | 'balanced';

export interface GscPageInsightDto {
  path: string;
  clicks: number;
  impressions: number;
  ctr_pct: number;
  position: number;
  prev_clicks: number;
  prev_impressions: number;
  prev_ctr_pct: number;
  prev_position: number;
  site_sessions: number;
  site_bounce_rate: number;
  site_avg_duration_ms: number;
  ai_crawler_hits: number;
  ai_sessions: number;
  ai_revenue_events: number;
  ai_revenue: number;
  ai_revenue_by_currency: Record<string, number>;
  signal: SeoGeoSignalKey;
}

export interface GscDimensionRowDto {
  key: string;
  clicks: number;
  impressions: number;
  ctr_pct: number;
  position: number;
}

export interface GscReportDto {
  site_url: string;
  start_date: string;
  end_date: string;
  overview: GscOverviewMetricsDto;
  daily: GscDailyPointDto[];
  branded_split: GscBrandedSplitDto;
  queries: GscQueryRowDto[];
  opportunities: GscOpportunityDto[];
  pages: GscPageInsightDto[];
  devices: GscDimensionRowDto[];
  countries: GscDimensionRowDto[];
  synced_at_ms: number;
}

export interface AiModelStatDto {
  model: string;
  provider: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  total_cost_usd: number;
  avg_latency_ms: number;
  p95_latency_ms: number;
  error_rate: number;
}

export interface AiObservabilityDto {
  total_calls: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cost_usd: number;
  avg_latency_ms: number;
  by_model: AiModelStatDto[];
}

export interface ReplaySessionDto {
  session_id: string;
  profile_id: string;
  started_at_ms: number;
  ended_at_ms: number;
  duration_ms: number;
  segment_count: number;
  event_count: number;
}

export interface ReplaySegmentDto {
  segment_id: string;
  session_id: string;
  profile_id: string;
  seq: number;
  started_at_ms: number;
  ended_at_ms: number;
  event_count: number;
  payload: unknown[];
}

export type ProjectType = 'web' | 'app' | 'backend';

export interface ProjectDto {
  id: string;
  org_id: string;
  slug: string;
  name: string;
  project_type: ProjectType;
  timezone: string;
  domain: string;
  cors_origins: string[];
  retention_days: number;
  default_client_id: string | null;
  sdk_client_id?: string | null;
}

export interface ClientDto {
  id: string;
  project_id: string;
  name: string;
  client_id: string;
  mode: 'read' | 'write' | 'root';
  cors_origins: string[];
  has_secret: boolean;
  disabled: boolean;
  expires_at: number | null;
}

export type SecurityPolicy = {
  domains: string[];
  excluded_ips: string[];
  sensitive_fields: string[];
} & Record<'project' | 'ip' | 'key', { requests: number; events: number }>;

export interface ChartReportDto {
  id: string;
  dashboard_id: string;
  project_id: string;
  name: string;
  chart_type: string;
  query_spec: Record<string, unknown>;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface DashboardDto {
  id: string;
  project_id: string;
  name: string;
  description: string;
  is_default: boolean;
  created_at_ms: number;
  updated_at_ms: number;
  charts: ChartReportDto[];
}

export interface AlertRuleDto {
  id: string;
  project_id: string;
  name: string;
  enabled: boolean;
  kind: string;
  condition_spec: Record<string, unknown>;
  channels_spec: unknown[];
  cooldown_seconds: number;
  last_triggered_at_ms: number | null;
  created_at_ms: number;
}

export interface AlertDeliveryDto {
  id: string;
  alert_id: string;
  project_id: string;
  event_name: string;
  status: string;
  message: string;
  created_at_ms: number;
}

export interface ShareLinkDto {
  id: string;
  project_id: string;
  dashboard_id: string | null;
  token: string;
  has_password: boolean;
  expires_at_ms: number | null;
  created_at_ms: number;
}

export type OrgRole = 'owner' | 'admin' | 'write' | 'read';

export interface OrganizationDto {
  id: string;
  name: string;
  slug: string;
  plan: string;
  status?: 'active' | 'suspended' | string;
  monthly_event_limit?: number | null;
  retention_days?: number | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface OrgMembershipDto {
  org: OrganizationDto;
  role: OrgRole;
}

export interface OrgMemberDto {
  org_id: string;
  user_id: string;
  email: string;
  name: string;
  role: OrgRole;
  created_at_ms: number;
}

export interface OrgInviteDto {
  id: string;
  org_id: string;
  org_name: string;
  email: string;
  role: OrgRole;
  token: string;
  invited_by: string | null;
  expires_at_ms: number;
  accepted_at_ms: number | null;
  created_at_ms: number;
}

export interface PublicInvitePreviewDto {
  org_id: string;
  org_name: string;
  email: string;
  role: OrgRole;
  expired: boolean;
  accepted: boolean;
  expires_at_ms: number;
}

export interface AuthUserDto {
  id: string;
  email: string;
  name: string;
  is_instance_admin?: boolean;
  disabled_at_ms?: number | null;
  created_at_ms: number;
}

export interface InstanceSettingsDto {
  allow_registration: boolean;
  allow_invitation: boolean;
  allow_registration_overridden: boolean;
  allow_invitation_overridden: boolean;
}

export interface AdminOrgSummaryDto {
  org: OrganizationDto;
  member_count: number;
  project_count: number;
  events_24h: number;
  events_30d: number;
}

export interface AdminUserOrgRefDto {
  org_id: string;
  org_name: string;
  org_slug: string;
  role: OrgRole;
}

export interface AdminUserSummaryDto {
  user: AuthUserDto;
  org_count: number;
  orgs: AdminUserOrgRefDto[];
}

export interface AdminOverviewDto {
  version: string;
  topology: {
    tier?: string;
    meta: string;
    events: string;
    queue: string;
    mode: string;
    realtime: string;
    cache: string;
    storage: string;
  };
  settings: InstanceSettingsDto;
  stats: {
    total_orgs: number;
    active_orgs: number;
    suspended_orgs: number;
    total_projects: number;
    total_users: number;
    disabled_users: number;
    active_admins: number;
    total_events_24h: number;
    total_events_30d: number;
  };
  top_orgs: AdminOrgSummaryDto[];
}

export interface OAuthProviderDto {
  id: string;
  name: string;
}

export interface UserOAuthAccountDto {
  id: string;
  user_id: string;
  provider: string;
  provider_user_id: string;
  provider_email?: string | null;
  provider_username?: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface AccountInfoDto {
  user: AuthUserDto;
  has_password: boolean;
  oauth_accounts: UserOAuthAccountDto[];
  oauth_providers: OAuthProviderDto[];
}

export interface AuthStatusDto {
  has_owner: boolean;
  require_auth: boolean;
  allow_registration: boolean;
  allow_invitation: boolean;
  authenticated: boolean;
  user: AuthUserDto | null;
  orgs: OrgMembershipDto[];
  oauth_providers?: OAuthProviderDto[];
}

export const AUTH_TOKEN_KEY = 'td_auth_token';

export function getStoredAuthToken(): string | null {
  try {
    return localStorage.getItem(AUTH_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setStoredAuthToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(AUTH_TOKEN_KEY, token);
    else localStorage.removeItem(AUTH_TOKEN_KEY);
  } catch {
    // ignore storage failures
  }
}

const NIL_UUID = '00000000-0000-0000-0000-000000000000';

export function mapChartTypeToBackend(uiType: string): string {
  switch (uiType) {
    case 'line':
    case 'area':
    case 'linear':
      return 'linear';
    case 'donut':
    case 'pie':
      return 'pie';
    case 'bar':
    case 'stacked':
      return 'bar';
    case 'funnel':
      return 'funnel';
    case 'retention':
      return 'retention';
    case 'metric':
      return 'metric';
    default:
      return 'table';
  }
}

async function apiFetch<T>(
  path: string,
  clientId: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  if (clientId) {
    headers.set('trackdock-client-id', clientId);
  }
  if (!headers.has('Authorization')) {
    const token = getStoredAuthToken();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const resp = await fetch(path, { ...init, headers });
  if (!resp.ok) {
    let msg = `HTTP ${resp.status}`;
    try {
      const errBody = (await resp.json()) as { error?: string };
      if (errBody.error) msg = errBody.error;
    } catch {
      // ignore non-json errors
    }
    throw new Error(msg);
  }
  if (resp.status === 204) {
    return undefined as T;
  }
  return (await resp.json()) as T;
}

export type PaymentWebhookProvider = 'stripe' | 'polar' | 'dodo';

export interface PaymentWebhookSettingDto {
  provider: PaymentWebhookProvider;
  configured: boolean;
  source: 'project' | 'env' | 'none';
  secret_hint?: string;
  updated_at_ms?: number;
}

export const trackdockApi = {
  health: () =>
    apiFetch<{ status: string; version: string; topology: Record<string, string> }>('/healthz', ''),

  bootstrap: () =>
    apiFetch<{
      auth_required?: boolean;
      default_client_id: string | null;
      project_id: string | null;
      org_id?: string | null;
    }>('/v1/bootstrap', ''),

  listProjects: (orgId?: string) =>
    apiFetch<{ projects: ProjectDto[] }>(
      orgId ? `/v1/projects?org_id=${encodeURIComponent(orgId)}` : '/v1/projects',
      '',
    ),

  createProject: (
    name: string,
    domain: string,
    orgId?: string,
    projectType: ProjectType = 'web',
    timezone = 'UTC',
  ) =>
    apiFetch<{ project: ProjectDto; client: ClientDto; client_secret: string }>('/v1/projects', '', {
      method: 'POST',
      body: JSON.stringify({ name, domain, org_id: orgId ?? null, project_type: projectType, timezone }),
    }),

  updateProject: (
    cid: string,
    projectId: string,
    body: {
      name: string;
      project_type?: ProjectType;
      timezone: string;
      domain: string;
      cors_origins: string[];
      retention_days: number;
    },
  ) =>
    apiFetch<ProjectDto>(`/v1/projects/${projectId}`, cid, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  deleteProject: (cid: string, projectId: string) =>
    apiFetch<void>(`/v1/projects/${projectId}`, cid, { method: 'DELETE' }),

  transferProject: (projectId: string, targetOrgId: string) =>
    apiFetch<ProjectDto>(`/v1/projects/${projectId}/transfer`, '', {
      method: 'POST',
      body: JSON.stringify({ target_org_id: targetOrgId }),
    }),

  listClients: (cid: string) => apiFetch<{ clients: ClientDto[] }>('/v1/clients', cid),

  security: (cid: string) => apiFetch<SecurityPolicy>('/v1/security', cid),
  saveSecurity: (cid: string, policy: SecurityPolicy) =>
    apiFetch<SecurityPolicy>('/v1/security', cid, { method: 'PUT', body: JSON.stringify(policy) }),

  updateClient: (cid: string, id: string, policy: Pick<ClientDto, 'disabled' | 'expires_at' | 'cors_origins'>) =>
    apiFetch<ClientDto>(`/v1/clients/${id}`, cid, { method: 'PATCH', body: JSON.stringify(policy) }),
  rotateClient: (cid: string, id: string) =>
    apiFetch<{ client: ClientDto; client_secret: string }>(`/v1/clients/${id}/rotate`, cid, { method: 'POST' }),

  createClient: (cid: string, name: string, mode: 'read' | 'write' | 'root', corsOrigins: string[] = []) =>
    apiFetch<{ client: ClientDto; client_secret: string }>('/v1/clients', cid, {
      method: 'POST',
      body: JSON.stringify({ name, mode, cors_origins: corsOrigins }),
    }),

  revokeClient: (cid: string, clientRecordId: string) =>
    apiFetch<void>(`/v1/clients/${clientRecordId}`, cid, { method: 'DELETE' }),

  liveStats: (cid: string) => apiFetch<LiveStatsDto>('/v1/query/live', cid),

  hasProjectEvents: (cid: string, signal?: AbortSignal) =>
    apiFetch<{ has_events: boolean }>('/v1/query/has-events', cid, { signal }),

  queryMetrics: (
    cid: string,
    range: DateRangeDto,
    filters: FilterRuleDto[] = [],
    comparePrevious = true,
    signal?: AbortSignal,
  ) =>
    apiFetch<MetricsResultDto>('/v1/query/metrics', cid, {
      method: 'POST',
      signal,
      body: JSON.stringify({
        project_id: NIL_UUID,
        range,
        filters,
        compare_previous: comparePrevious,
      }),
    }),

  queryTrends: (
    cid: string,
    params: {
      range: DateRangeDto;
      bucket: 'minute' | 'hour' | 'day' | 'week' | 'month';
      series: Array<{
        id: string;
        event_name: string | null;
        agg: string;
        agg_field: FieldRefDto | null;
        filters: FilterRuleDto[];
      }>;
      breakdown?: FieldRefDto | null;
      breakdown_limit?: number;
    },
    signal?: AbortSignal,
  ) =>
    apiFetch<TrendResultDto>('/v1/query/trends', cid, {
      method: 'POST',
      signal,
      body: JSON.stringify({ project_id: NIL_UUID, ...params }),
    }),

  queryBreakdown: (
    cid: string,
    params: {
      range: DateRangeDto;
      event_name?: string | null;
      dimension: FieldRefDto;
      agg: string;
      agg_field?: FieldRefDto | null;
      filters?: FilterRuleDto[];
      limit?: number;
    },
    signal?: AbortSignal,
  ) =>
    apiFetch<BreakdownResultDto>('/v1/query/breakdown', cid, {
      method: 'POST',
      signal,
      body: JSON.stringify({
        project_id: NIL_UUID,
        event_name: params.event_name ?? null,
        dimension: params.dimension,
        agg: params.agg,
        agg_field: params.agg_field ?? null,
        filters: params.filters ?? [],
        limit: params.limit ?? 12,
        range: params.range,
      }),
    }),

  queryPages: (
    cid: string,
    range: DateRangeDto,
    limit = 100,
    signal?: AbortSignal,
  ) =>
    apiFetch<PagesResultDto>('/v1/query/pages', cid, {
      method: 'POST',
      signal,
      body: JSON.stringify({
        project_id: NIL_UUID,
        range,
        limit,
      }),
    }),

  querySessionBreakdown: (
    cid: string,
    range: DateRangeDto,
    dimension: 'entry_path' | 'exit_path' | 'referrer' | 'channel' | 'ai_engine',
    limit = 10,
    signal?: AbortSignal,
    filters: FilterRuleDto[] = [],
  ) =>
    apiFetch<BreakdownResultDto>('/v1/query/sessions/breakdown', cid, {
      method: 'POST',
      signal,
      body: JSON.stringify({ project_id: NIL_UUID, range, dimension, filters, limit }),
    }),

  querySessions: (
    cid: string,
    params: {
      range: DateRangeDto;
      search?: string;
      bounce?: boolean;
      country?: string;
      channel?: string;
      os?: string;
      browser?: string;
      limit?: number;
      offset?: number;
    },
    signal?: AbortSignal,
  ) =>
    apiFetch<SessionListPageDto>('/v1/query/sessions', cid, {
      method: 'POST',
      signal,
      body: JSON.stringify({
        project_id: NIL_UUID,
        range: params.range,
        search: params.search?.trim() || null,
        bounce: params.bounce ?? null,
        country: params.country?.trim() || null,
        channel: params.channel?.trim() || null,
        os: params.os?.trim() || null,
        browser: params.browser?.trim() || null,
        limit: params.limit ?? 50,
        offset: params.offset ?? 0,
      }),
    }),

  queryFunnel: (
    cid: string,
    params: {
      range: DateRangeDto;
      steps: Array<{ label: string; event_name: string; filters: FilterRuleDto[] }>;
      window_seconds: number;
      order: 'loose' | 'strict';
    },
    signal?: AbortSignal,
  ) =>
    apiFetch<FunnelResultDto>('/v1/query/funnel', cid, {
      method: 'POST',
      signal,
      body: JSON.stringify({ project_id: NIL_UUID, ...params }),
    }),

  queryRetention: (
    cid: string,
    params: {
      range: DateRangeDto;
      start_event: { label: string; event_name: string; filters: FilterRuleDto[] };
      return_event: { label: string; event_name: string; filters: FilterRuleDto[] } | null;
      period: 'day' | 'week' | 'month';
      periods: number;
    },
    signal?: AbortSignal,
  ) =>
    apiFetch<RetentionResultDto>('/v1/query/retention', cid, {
      method: 'POST',
      signal,
      body: JSON.stringify({ project_id: NIL_UUID, ...params }),
    }),

  queryEvents: (
    cid: string,
    params: {
      range: DateRangeDto;
      event_name?: string | null;
      profile_id?: string | null;
      filters?: FilterRuleDto[];
      limit?: number;
    },
    signal?: AbortSignal,
  ) =>
    apiFetch<EventPageDto>('/v1/query/events', cid, {
      method: 'POST',
      signal,
      body: JSON.stringify({
        project_id: NIL_UUID,
        range: params.range,
        event_name: params.event_name ?? null,
        profile_id: params.profile_id ?? null,
        filters: params.filters ?? [],
        cursor: null,
        limit: params.limit ?? 100,
      }),
    }),

  queryProfiles: (cid: string, search = '', limit = 50, offset = 0, signal?: AbortSignal) =>
    apiFetch<ProfileListPageDto>('/v1/query/profiles', cid, {
      method: 'POST',
      signal,
      body: JSON.stringify({
        project_id: NIL_UUID,
        search: search.trim() ? search.trim() : null,
        limit,
        offset,
      }),
    }),

  profileTimeline: (cid: string, profileId: string, limit = 60, signal?: AbortSignal) =>
    apiFetch<TimelinePageDto>(
      `/v1/query/profiles/${encodeURIComponent(profileId)}/timeline?include_anonymous=true&limit=${limit}`,
      cid,
      { signal },
    ),

  deleteProfile: (cid: string, profileId: string) =>
    apiFetch<{ profile_id: string; deleted_events: number }>(
      `/v1/profiles/${encodeURIComponent(profileId)}`,
      cid,
      { method: 'DELETE' },
    ),

  crawlerSummary: (cid: string, range: DateRangeDto, signal?: AbortSignal) =>
    apiFetch<CrawlerSummaryDto>('/v1/geo/crawlers/summary', cid, {
      method: 'POST',
      body: JSON.stringify({ range }),
      signal,
    }),

  geoPages: (cid: string, range: DateRangeDto, limit = 50, signal?: AbortSignal) =>
    apiFetch<GeoPagesResultDto>('/v1/geo/pages', cid, {
      method: 'POST',
      body: JSON.stringify({ range, limit }),
      signal,
    }),

  geoTrends: (cid: string, range: DateRangeDto, bucket: TimeBucketKey, signal?: AbortSignal) =>
    apiFetch<GeoTrendsResultDto>('/v1/geo/trends', cid, {
      method: 'POST',
      body: JSON.stringify({ range, bucket }),
      signal,
    }),

  geoPathDetail: (cid: string, range: DateRangeDto, path: string, signal?: AbortSignal) =>
    apiFetch<GeoPathDetailDto>('/v1/geo/pages/detail', cid, {
      method: 'POST',
      body: JSON.stringify({ range, path }),
      signal,
    }),

  searchEngines: (cid: string, range: DateRangeDto, limit = 25, signal?: AbortSignal) =>
    apiFetch<SearchEnginesResultDto>('/v1/geo/search-engines', cid, {
      method: 'POST',
      body: JSON.stringify({ range, limit }),
      signal,
    }),

  runGeoAudit: (cid: string, range: DateRangeDto, origin?: string) =>
    apiFetch<GeoAuditResultDto>('/v1/geo/audit', cid, {
      method: 'POST',
      body: JSON.stringify({ range, origin: origin?.trim() || undefined }),
    }),

  gscStatus: (cid: string, signal?: AbortSignal) =>
    apiFetch<GscStatusDto>('/v1/gsc/status', cid, { signal }),

  startGscOAuth: (cid: string, returnTo?: string) =>
    apiFetch<{ authorize_url: string }>('/v1/gsc/oauth/start', cid, {
      method: 'POST',
      body: JSON.stringify({ return_to: returnTo }),
    }),

  listGscSites: (cid: string, signal?: AbortSignal) =>
    apiFetch<{ sites: GscSiteEntryDto[] }>('/v1/gsc/sites', cid, { signal }),

  updateGscConfig: (cid: string, siteUrl: string | null, brandTerms: string) =>
    apiFetch<GscStatusDto>('/v1/gsc/config', cid, {
      method: 'PUT',
      body: JSON.stringify({ site_url: siteUrl, brand_terms: brandTerms }),
    }),

  deleteGscConnection: (cid: string) =>
    apiFetch<{ deleted: boolean }>('/v1/gsc/connection', cid, {
      method: 'DELETE',
    }),

  queryGscReport: (
    cid: string,
    range: DateRangeDto,
    forceRefresh = false,
    signal?: AbortSignal,
  ) =>
    apiFetch<GscReportDto>('/v1/gsc/report', cid, {
      method: 'POST',
      body: JSON.stringify({ range, force_refresh: forceRefresh }),
      signal,
    }),

  ingestCrawlerHit: (cid: string, hit: { path: string; status_code: number; user_agent: string }) =>
    apiFetch<{ accepted: number; ignored: number }>('/v1/ingest/crawlers', cid, {
      method: 'POST',
      body: JSON.stringify(hit),
    }),

  aiObservability: (cid: string, range: DateRangeDto) =>
    apiFetch<AiObservabilityDto>('/v1/query/ai', cid, {
      method: 'POST',
      body: JSON.stringify({ range }),
    }),

  listReplays: (cid: string, range: DateRangeDto, limit = 20) =>
    apiFetch<ReplaySessionDto[]>('/v1/query/replays', cid, {
      method: 'POST',
      body: JSON.stringify({ range, limit }),
    }),

  replaySegments: (cid: string, sessionId: string) =>
    apiFetch<ReplaySegmentDto[]>(`/v1/query/replays/${encodeURIComponent(sessionId)}`, cid),

  listDashboards: (cid: string) => apiFetch<{ dashboards: DashboardDto[] }>('/v1/dashboards', cid),

  createDashboard: (cid: string, name: string, description = '') =>
    apiFetch<DashboardDto>('/v1/dashboards', cid, {
      method: 'POST',
      body: JSON.stringify({ name, description }),
    }),

  updateDashboard: (cid: string, dashboardId: string, name: string, description: string) =>
    apiFetch<DashboardDto>(`/v1/dashboards/${dashboardId}`, cid, {
      method: 'PATCH',
      body: JSON.stringify({ name, description }),
    }),

  deleteDashboard: (cid: string, dashboardId: string) =>
    apiFetch<void>(`/v1/dashboards/${dashboardId}`, cid, { method: 'DELETE' }),

  createChart: (
    cid: string,
    dashboardId: string,
    name: string,
    chartType: string,
    querySpec: Record<string, unknown>,
  ) =>
    apiFetch<ChartReportDto>(`/v1/dashboards/${dashboardId}/charts`, cid, {
      method: 'POST',
      body: JSON.stringify({
        name,
        chart_type: mapChartTypeToBackend(chartType),
        query_spec: querySpec,
      }),
    }),

  updateChart: (
    cid: string,
    chartId: string,
    name: string,
    chartType: string,
    querySpec: Record<string, unknown>,
  ) =>
    apiFetch<ChartReportDto>(`/v1/charts/${chartId}`, cid, {
      method: 'PATCH',
      body: JSON.stringify({
        name,
        chart_type: mapChartTypeToBackend(chartType),
        query_spec: querySpec,
      }),
    }),

  deleteChart: (cid: string, chartId: string) =>
    apiFetch<void>(`/v1/charts/${chartId}`, cid, { method: 'DELETE' }),

  listShares: (cid: string) => apiFetch<{ shares: ShareLinkDto[] }>('/v1/shares', cid),

  createShare: (
    cid: string,
    dashboardId?: string | null,
    password?: string,
    expiresInHours = 168,
  ) =>
    apiFetch<ShareLinkDto>('/v1/shares', cid, {
      method: 'POST',
      body: JSON.stringify({
        dashboard_id: dashboardId ?? null,
        password: password?.trim() ? password.trim() : null,
        expires_in_hours: expiresInHours,
      }),
    }),

  viewPublicShare: async (token: string, hours = 168, password?: string) => {
    const headers: Record<string, string> = {};
    if (password) headers['x-share-password'] = password;
    const resp = await fetch(`/v1/public/share/${encodeURIComponent(token)}?hours=${hours}`, {
      headers,
    });
    if (resp.status === 401) {
      let msg = '';
      try {
        const body = (await resp.json()) as { error?: string };
        msg = body.error ?? '';
      } catch {
        // ignore JSON parse failure
      }
      if (msg.toLowerCase().includes('expired')) {
        throw new Error('SHARE_EXPIRED');
      }
      throw new Error(password ? 'INVALID_PASSWORD' : 'PASSWORD_REQUIRED');
    }
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return (await resp.json()) as {
      share: ShareLinkDto;
      project_name: string;
      project_type?: ProjectType;
      timezone: string;
      dashboard_view: { dashboard: Pick<DashboardDto, 'name' | 'description'>; charts: Pick<ChartReportDto, 'id' | 'name' | 'chart_type'>[] } | null;
      metrics?: MetricsResultDto;
      trends?: TrendResultDto;
    };
  },

  listWidgets: (cid: string) =>
    apiFetch<{ widgets: ProjectWidgetDto[] }>('/v1/widgets', cid),

  listPaymentWebhookSettings: (cid: string) =>
    apiFetch<{ webhooks: PaymentWebhookSettingDto[] }>('/v1/webhooks/settings', cid),

  upsertPaymentWebhookSetting: (
    cid: string,
    provider: PaymentWebhookProvider,
    signingSecret: string,
  ) =>
    apiFetch<PaymentWebhookSettingDto>(`/v1/webhooks/settings/${provider}`, cid, {
      method: 'PUT',
      body: JSON.stringify({ signing_secret: signingSecret }),
    }),

  deletePaymentWebhookSetting: (cid: string, provider: PaymentWebhookProvider) =>
    apiFetch<PaymentWebhookSettingDto>(`/v1/webhooks/settings/${provider}`, cid, {
      method: 'DELETE',
    }),

  upsertWidget: (
    cid: string,
    widgetType: WidgetType,
    payload: { enabled: boolean; options?: WidgetOptionsDto },
  ) =>
    apiFetch<ProjectWidgetDto>(`/v1/widgets/${widgetType}`, cid, {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  viewPublicWidgetCounter: async (token: string): Promise<PublicCounterWidgetDto> => {
    const resp = await fetch(`/v1/public/widgets/${encodeURIComponent(token)}/counter`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return (await resp.json()) as PublicCounterWidgetDto;
  },

  viewPublicWidgetBadge: async (token: string): Promise<PublicBadgeWidgetDto> => {
    const resp = await fetch(`/v1/public/widgets/${encodeURIComponent(token)}/badge`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return (await resp.json()) as PublicBadgeWidgetDto;
  },

  viewPublicWidgetRealtime: async (token: string): Promise<PublicRealtimeWidgetDto> => {
    const resp = await fetch(`/v1/public/widgets/${encodeURIComponent(token)}/realtime`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return (await resp.json()) as PublicRealtimeWidgetDto;
  },

  authStatus: (bearerToken?: string) =>
    apiFetch<AuthStatusDto>('/v1/auth/status', '', {
      headers: bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {},
    }),

  authRegister: (
    email: string,
    name: string,
    password: string,
    opts?: { org_name?: string; invite_token?: string },
  ) =>
    apiFetch<{ user: AuthUserDto; token: string; orgs: OrgMembershipDto[] }>(
      '/v1/auth/register',
      '',
      {
        method: 'POST',
        body: JSON.stringify({
          email,
          name,
          password,
          org_name: opts?.org_name?.trim() || undefined,
          invite_token: opts?.invite_token?.trim() || undefined,
        }),
      },
    ),

  authLogin: (email: string, password: string) =>
    apiFetch<{ user: AuthUserDto; token: string; orgs: OrgMembershipDto[] }>(
      '/v1/auth/login',
      '',
      {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      },
    ),

  authOAuthExchange: (code: string) =>
    apiFetch<{
      user: AuthUserDto;
      token: string;
      orgs: OrgMembershipDto[];
      joined_org_id?: string | null;
    }>('/v1/auth/oauth/exchange', '', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),

  getAccount: () => apiFetch<AccountInfoDto>('/v1/account', ''),

  updateAccount: (name: string) =>
    apiFetch<{ user: AuthUserDto }>('/v1/account', '', {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),

  updateAccountPassword: (body: { current_password?: string; new_password: string }) =>
    apiFetch<{ ok: boolean; has_password: boolean }>('/v1/account/password', '', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  startOAuthLink: (provider: string, returnTo = '/account') =>
    apiFetch<{ url: string }>(`/v1/account/oauth/${encodeURIComponent(provider)}/link`, '', {
      method: 'POST',
      body: JSON.stringify({ return_to: returnTo }),
    }),

  unlinkOAuthAccount: (provider: string) =>
    apiFetch<{ ok: boolean; oauth_accounts: UserOAuthAccountDto[] }>(
      `/v1/account/oauth/${encodeURIComponent(provider)}`,
      '',
      { method: 'DELETE' },
    ),

  listOrgs: () => apiFetch<{ orgs: OrgMembershipDto[] }>('/v1/orgs', ''),

  createOrg: (name: string) =>
    apiFetch<{
      org: OrganizationDto;
      role: OrgRole;
      default_project: ProjectDto;
      default_client_id: string;
    }>('/v1/orgs', '', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),

  updateOrg: (orgId: string, name: string) =>
    apiFetch<OrganizationDto>(`/v1/orgs/${orgId}`, '', {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    }),

  deleteOrg: (orgId: string) =>
    apiFetch<void>(`/v1/orgs/${orgId}`, '', { method: 'DELETE' }),

  listOrgMembers: (orgId: string) =>
    apiFetch<{ members: OrgMemberDto[] }>(`/v1/orgs/${orgId}/members`, ''),

  updateOrgMemberRole: (orgId: string, userId: string, role: OrgRole) =>
    apiFetch<{ org_id: string; user_id: string; role: OrgRole }>(
      `/v1/orgs/${orgId}/members/${userId}`,
      '',
      {
        method: 'PATCH',
        body: JSON.stringify({ role }),
      },
    ),

  removeOrgMember: (orgId: string, userId: string) =>
    apiFetch<void>(`/v1/orgs/${orgId}/members/${userId}`, '', { method: 'DELETE' }),

  listOrgInvites: (orgId: string) =>
    apiFetch<{ invites: OrgInviteDto[] }>(`/v1/orgs/${orgId}/invites`, ''),

  createOrgInvite: (orgId: string, email: string, role: OrgRole, expiresInHours = 168) =>
    apiFetch<OrgInviteDto>(`/v1/orgs/${orgId}/invites`, '', {
      method: 'POST',
      body: JSON.stringify({ email, role, expires_in_hours: expiresInHours }),
    }),

  deleteOrgInvite: (orgId: string, inviteId: string) =>
    apiFetch<void>(`/v1/orgs/${orgId}/invites/${inviteId}`, '', { method: 'DELETE' }),

  getPublicInvite: (token: string) =>
    apiFetch<PublicInvitePreviewDto>(`/v1/invites/${encodeURIComponent(token)}`, ''),

  acceptOrgInvite: (token: string) =>
    apiFetch<{ joined_org_id: string; role: OrgRole; orgs: OrgMembershipDto[] }>(
      `/v1/invites/${encodeURIComponent(token)}/accept`,
      '',
      { method: 'POST' },
    ),

  deleteShare: (cid: string, shareId: string) =>
    apiFetch<void>(`/v1/shares/${shareId}`, cid, { method: 'DELETE' }),

  listAlerts: (cid: string) =>
    apiFetch<{ alerts: AlertRuleDto[]; deliveries: AlertDeliveryDto[] }>('/v1/alerts', cid),

  createAlert: (
    cid: string,
    body: {
      name: string;
      kind: string;
      condition_spec: Record<string, unknown>;
      channels_spec: unknown[];
      cooldown_seconds: number;
    },
  ) =>
    apiFetch<AlertRuleDto>('/v1/alerts', cid, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateAlert: (cid: string, alertId: string, body: { enabled?: boolean; name?: string }) =>
    apiFetch<AlertRuleDto>(`/v1/alerts/${alertId}`, cid, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),

  deleteAlert: (cid: string, alertId: string) =>
    apiFetch<void>(`/v1/alerts/${alertId}`, cid, { method: 'DELETE' }),

  testAlert: (cid: string, alertId: string) =>
    apiFetch<AlertDeliveryDto>(`/v1/alerts/${alertId}/test`, cid, { method: 'POST' }),

  callMcp: (cid: string, method: string, params: Record<string, unknown> = {}) =>
    apiFetch<Record<string, unknown>>('/v1/mcp', cid, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, params }),
    }),

  trackTestEvent: (
    cid: string,
    name: string,
    properties: Record<string, unknown> = {},
    revenue?: number,
  ) =>
    apiFetch<{ accepted: number }>('/track', cid, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({
        clientId: cid,
        type: revenue ? 'revenue' : 'track',
        payload: {
          name,
          deviceId: 'dev_studio_preview',
          profileId: 'synth_live_preview',
          path: '/pricing',
          referrer: 'https://chatgpt.com/',
          revenue,
          currency: revenue ? 'USD' : undefined,
          timestamp: Date.now(),
          properties: { ...properties, $synthetic: true },
        },
      }),
    }),

  /**
   * Sends a 4-event synthetic onboarding journey isolated under a deterministic synthetic profile
   * (`demo_onboarding_visitor`, tagged with `$synthetic: true` and without fabricating revenue)
   * so it can be erased cleanly with one click via `clearSampleData`.
   */
  sendSampleJourney: async (cid: string) => {
    const now = Date.now();
    const pid = 'demo_onboarding_visitor';
    const did = 'dev_onboarding_visitor';
    const batch = [
      {
        type: 'identify',
        payload: {
          profileId: pid,
          deviceId: did,
          email: `${pid}@example.test`,
          firstName: 'Demo',
          lastName: 'Visitor',
          timestamp: now - 40_000,
          properties: { plan: 'pro', $synthetic: true },
        },
      },
      {
        type: 'track',
        payload: {
          name: 'screen_view',
          profileId: pid,
          deviceId: did,
          path: '/',
          referrer: 'https://chatgpt.com/',
          timestamp: now - 35_000,
          properties: { plan: 'pro', $synthetic: true },
        },
      },
      {
        type: 'track',
        payload: {
          name: 'signup_completed',
          profileId: pid,
          deviceId: did,
          path: '/signup',
          referrer: 'https://chatgpt.com/',
          timestamp: now - 20_000,
          properties: { plan: 'pro', $synthetic: true },
        },
      },
      {
        type: 'track',
        payload: {
          name: 'feature_used',
          profileId: pid,
          deviceId: did,
          path: '/dashboard',
          timestamp: now - 10_000,
          properties: { feature: 'funnel_builder', plan: 'pro', $synthetic: true },
        },
      },
    ];
    return apiFetch<{ accepted: number }>('/track', cid, {
      method: 'POST',
      body: JSON.stringify(batch),
    });
  },

  /**
   * Removes synthetic onboarding/test profiles (including legacy `demo_*@example.test` profiles)
   * and all their events, sessions, and replays via GDPR profile erasure.
   */
  clearSampleData: async (cid: string): Promise<{ deletedProfiles: number; deletedEvents: number }> => {
    const targets = new Set<string>([
      'demo_onboarding_visitor',
      'synth_live_preview',
      'synth_ai_tester',
    ]);
    try {
      const demoPage = await trackdockApi.queryProfiles(cid, 'demo_', 50);
      for (const p of demoPage.profiles) {
        if (
          p.profile_id === 'demo_onboarding_visitor' ||
          (p.profile_id.startsWith('demo_') && (p.email?.endsWith('@example.test') || !p.email))
        ) {
          targets.add(p.profile_id);
        }
      }
    } catch {
      // Fall back to deterministic synthetic profile IDs if profile search fails.
    }

    let deletedProfiles = 0;
    let deletedEvents = 0;
    for (const pid of targets) {
      try {
        const res = await trackdockApi.deleteProfile(cid, pid);
        if (res.deleted_events > 0) {
          deletedProfiles += 1;
          deletedEvents += res.deleted_events;
        }
      } catch {
        // Ignore missing synthetic profiles.
      }
    }
    return { deletedProfiles, deletedEvents };
  },

  // ---- Instance Admin Console (/v1/admin/*) ----
  adminOverview: () => apiFetch<AdminOverviewDto>('/v1/admin/overview', ''),

  adminListOrgs: () =>
    apiFetch<{ orgs: AdminOrgSummaryDto[] }>('/v1/admin/orgs', ''),

  adminUpdateOrg: (
    orgId: string,
    patch: {
      name?: string;
      plan?: string;
      status?: 'active' | 'suspended';
      monthly_event_limit?: number | null;
      retention_days?: number | null;
    },
  ) =>
    apiFetch<OrganizationDto>(`/v1/admin/orgs/${encodeURIComponent(orgId)}`, '', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  adminDeleteOrg: (orgId: string) =>
    apiFetch<void>(`/v1/admin/orgs/${encodeURIComponent(orgId)}`, '', {
      method: 'DELETE',
    }),

  adminListUsers: () =>
    apiFetch<{ users: AdminUserSummaryDto[] }>('/v1/admin/users', ''),

  adminUpdateUser: (
    userId: string,
    patch: { is_instance_admin?: boolean; disabled?: boolean },
  ) =>
    apiFetch<AuthUserDto>(`/v1/admin/users/${encodeURIComponent(userId)}`, '', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  adminDeleteUser: (userId: string) =>
    apiFetch<void>(`/v1/admin/users/${encodeURIComponent(userId)}`, '', {
      method: 'DELETE',
    }),

  adminGetSettings: () =>
    apiFetch<InstanceSettingsDto>('/v1/admin/settings', ''),

  adminUpdateSettings: (patch: {
    allow_registration?: boolean;
    allow_invitation?: boolean;
  }) =>
    apiFetch<InstanceSettingsDto>('/v1/admin/settings', '', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  /** Ingests a synthetic LLM generation event (`$ai_generation`) for live AI Observability verification. */
  sendTestAiGeneration: (cid: string) =>
    apiFetch<{ accepted: number }>('/track', cid, {
      method: 'POST',
      body: JSON.stringify({
        type: 'track',
        payload: {
          name: '$ai_generation',
          profileId: 'synth_ai_tester',
          deviceId: 'dev_ai_tester',
          path: '/api/chat',
          timestamp: Date.now(),
          properties: {
            model: 'gpt-4o-mini',
            provider: 'openai',
            input_tokens: 840,
            output_tokens: 260,
            cost_usd: 0.0019,
            latency_ms: 540,
            status: 'ok',
          },
        },
      }),
    }),

  /** Ingests a synthetic session replay segment (`POST /v1/ingest/replay`) for instant Replay playback verification. */
  sendTestReplay: async (cid: string) => {
    const now = Date.now();
    const sid = `sess_replay_${Math.random().toString(36).slice(2, 8)}`;
    const res = await apiFetch<{ segment_id: string; event_count: number }>('/v1/ingest/replay', cid, {
      method: 'POST',
      body: JSON.stringify({
        session_id: sid,
        profile_id: 'synth_replay_user',
        seq: 0,
        started_at_ms: now - 12_000,
        ended_at_ms: now,
        events: [
          { type: 'navigate', timestamp: now - 12_000, href: 'https://app.example.test/pricing', path: '/pricing', width: 1440, height: 900 },
          { type: 'scroll', timestamp: now - 8_500, path: '/pricing', target: '#pro-tier' },
          { type: 'click', timestamp: now - 4_200, path: '/pricing', target: 'button[data-track="start_trial"]' },
          { type: 'input', timestamp: now - 1_200, path: '/onboarding', target: 'input[name="workspace"] (masked)' },
          { type: 'navigate', timestamp: now, href: 'https://app.example.test/onboarding/setup', path: '/onboarding/setup' },
        ],
      }),
    });
    return { ...res, sessionId: sid };
  },
};


export function subscribeLive<T>(
  cid: string,
  onStatus: (connected: boolean) => void,
  onTrack: (event: T) => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let retry: number | undefined;

  async function connect() {
    const token = getStoredAuthToken();
    try {
      const response = await fetch('/v1/live/stream', {
        headers: {
          'trackdock-client-id': cid,
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
        },
        signal,
      });
      if (!response.ok || !response.body) return;
      onStatus(true);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let pending = '';
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        const frames = (pending + value).split(/\r?\n\r?\n/);
        pending = frames.pop() ?? '';
        for (const frame of frames) {
          const data = frame.match(/^data: ?(.+)$/m);
          if (data && /^event: ?track\r?$/m.test(frame)) onTrack(JSON.parse(data[1]));
        }
      }
    } catch {
      // Network interruptions and aborts both end the current stream.
    } finally {
      if (!signal.aborted) {
        onStatus(false);
        retry = window.setTimeout(connect, 3000);
      }
    }
  }
  void connect();
  return () => {
    controller.abort();
    window.clearTimeout(retry);
  };
}

export function formatAmount(amount: number, currency?: string | null) {
  const locale = document.documentElement.lang || undefined;
  if (!currency) {
    return amount.toLocaleString(locale, { maximumFractionDigits: 4 });
  }
  if (currency === 'XXX' || !/^[a-z]{3}$/i.test(currency)) {
    return amount.toLocaleString(locale, { maximumFractionDigits: 4 }) + ' ' + currency;
  }
  return amount.toLocaleString(locale, { style: 'currency', currency, currencyDisplay: 'code' });
}

export function formatNetwork(event: Pick<EnrichedEventDto, 'network_provider' | 'asn'>) {
  return [event.network_provider, event.asn].filter(Boolean).join(' · ');
}

export function formatRevenue(totals?: Record<string, number>) {
  return Object.entries(totals ?? {}).map(([unit, value]) => formatAmount(value, unit)).join(' · ') || '0';
}
