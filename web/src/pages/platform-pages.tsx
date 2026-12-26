import { TimezoneSelect } from '@/components/TimezoneSelect';
import { projectTime, useProjectTimezone } from '@/lib/timezone';
import { useCallback, useEffect, useState } from 'react';
import {
  ArrowRightLeft,
  ArrowUpRight,
  Bell,
  Cpu,
  KeyRound,
  Link2,
  LogOut,
  Play,
  Plus,
  ShieldCheck,
  Terminal,
  Users,
  Webhook,
} from 'lucide-react';
import { CodeBlock } from '@/components/agents/code-block';
import {
  Alert,
  AlertContent,
  AlertDescription,
  AlertIcon,
  AlertTitle,
} from '@/components/motion/alert';
import { AnimatedBadge } from '@/components/motion/animated-badge';
import { toast } from '@/components/motion/animated-toast-stack';
import { Button } from '@/components/motion/button/base';
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/motion/card';
import { CopyButton } from '@/components/motion/copy-button';
import { DeleteButton } from '@/components/motion/delete-button';
import { Input } from '@/components/motion/input';
import { Switch } from '@/components/motion/switch';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { LanguageSwitcher } from '@/components/language-switcher';
import { BeSelect } from '@/components/openpanel-layout';
import { SdkIntegrationPanel } from '@/components/sdk-integration-panel';
import { WidgetsSettingsPanel } from '@/components/widgets-settings-panel';
import { paymentWebhookClientId } from '@/lib/security';
import { ClientSettings, SecuritySettings } from '@/components/SecuritySettings';
import {
  setStoredAuthToken,
  trackdockApi,
  type AlertDeliveryDto,
  type AlertRuleDto,
  type AuthStatusDto,
  type ClientDto,
  type OrgMembershipDto,
  type PaymentWebhookProvider,
  type PaymentWebhookSettingDto,
  type ProjectDto,
  type ProjectType,
  type ShareLinkDto,
} from '@/lib/api';
import { buildAlertConditionSpec } from '@/lib/analytics-spec';
import { useT } from '@/lib/app-i18n';
import { parseOrigins } from '@/lib/cors';
import { useProjectEvents } from '@/lib/use-project-events';

const MIGRATE_SNIPPET = `# Zero-downtime L0 (SQLite) -> L1 (PostgreSQL) -> L2 (ClickHouse) Playbook
# 1. Migrate metadata (orgs, projects, dashboards, alerts) to PostgreSQL:
trackdock migrate-meta \\
  --from sqlite://./data/trackdock.db \\
  --to   postgres://trackdock:pass@pg:5432/trackdock

# 2. Stream-backfill historical events, profiles, and replays (idempotent):
trackdock migrate-store \\
  --from sqlite://./data/trackdock.db \\
  --to   clickhouse://trackdock:pass@ch:8123/trackdock \\
  --days 365

# 3. Switch live traffic via env vars (zero frontend/SDK changes):
DATABASE_URL=postgres://trackdock:pass@pg:5432/trackdock \\
EVENT_STORE_URL=clickhouse://trackdock:pass@ch:8123/trackdock \\
trackdock serve`;

const STACK_TIERS = [
  { tier: 'L0', key: 'sqlite', title: 'SQLite Single-File', ram: '512 MB RAM', desc: 'Zero config `./trackdock serve` · WAL separated write/read pools', env: '(default)' },
  { tier: 'L1', key: 'postgres', title: 'PostgreSQL', ram: '2 GB RAM', desc: 'Range-partitioned events + native UUID & JSONB + PERCENTILE_CONT', env: 'DATABASE_URL=postgres://...' },
  { tier: 'L2', key: 'clickhouse', title: 'ClickHouse v25.3+', ram: '4 GB RAM', desc: 'Columnar JSONEachRow batching + windowFunnel + quantileExact', env: 'EVENT_STORE_URL=clickhouse://...' },
  { tier: 'L3', key: 'nats', title: 'NATS', ram: 'Multi-node', desc: 'Cross-node realtime SSE fan-out & distributed pub/sub', env: 'QUEUE_URL=nats://...' },
  { tier: 'L4', key: 'redis', title: 'Valkey / Redis', ram: 'Scale-out', desc: 'Shared hot query cache across multiple API replicas', env: 'CACHE_URL=redis://...' },
];

function inferWebhookType(url: string): 'slack' | 'discord' | 'webhook' {
  const lower = url.toLowerCase();
  if (lower.includes('hooks.slack.com')) return 'slack';
  if (lower.includes('discord.com/api/webhooks') || lower.includes('discordapp.com/api/webhooks')) {
    return 'discord';
  }
  return 'webhook';
}

// ---------------------------------------------------------------------------
// Dedicated Alerts Module (1:1 OpenPanel Alerts + Real Outbound Delivery)
// ---------------------------------------------------------------------------

export function AlertsPage({
  clientId,
  refreshTick,
  canWrite = true,
}: {
  clientId: string;
  refreshTick: number;
  canWrite?: boolean;
}) {
  const t = useT();
  const timezone = useProjectTimezone();
  const { options: eventOptions } = useProjectEvents(clientId, true);
  const [alerts, setAlerts] = useState<AlertRuleDto[]>([]);
  const [deliveries, setDeliveries] = useState<AlertDeliveryDto[]>([]);
  const [newName, setNewName] = useState('');
  const [newKind, setNewKind] = useState<
    | 'event_realtime'
    | 'metric_threshold'
    | 'funnel_drop'
    | 'digest'
    | 'geo_crawler_error_spike'
    | 'geo_referral_drop'
  >('event_realtime');
  const [newEventName, setNewEventName] = useState('$revenue');
  const [newMinRev, setNewMinRev] = useState('29');
  const [newWebhookUrl, setNewWebhookUrl] = useState('');
  const [creating, setCreating] = useState(false);

  const loadAlerts = useCallback(async () => {
    if (!clientId) return;
    try {
      const res = await trackdockApi.listAlerts(clientId);
      setAlerts(res.alerts);
      setDeliveries(res.deliveries);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load alerts');
    }
  }, [clientId]);

  useEffect(() => {
    void loadAlerts();
  }, [loadAlerts, refreshTick]);

  const handleCreateAlert = async () => {
    if (!clientId || !newName.trim()) return;
    setCreating(true);
    try {
      const cond = buildAlertConditionSpec({
        kind: newKind,
        eventName: newEventName,
        thresholdValue: newMinRev,
      });
      const url = newWebhookUrl.trim();
      const channels = url
        ? [{ type: inferWebhookType(url), url }]
        : [];
      await trackdockApi.createAlert(clientId, {
        name: newName.trim(),
        kind: newKind,
        condition_spec: cond,
        channels_spec: channels,
        cooldown_seconds:
          newKind === 'digest' || newKind === 'geo_referral_drop' ? 86_400 : 300,
      });
      setNewName('');
      setNewWebhookUrl('');
      toast.success('Alert rule created');
      await loadAlerts();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create alert rule');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="space-y-5">
      <Card size="compact">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <Bell className="size-4 text-muted-foreground" />
            {t('alerts.rulesTitle', { count: alerts.length })}
            {!canWrite && (
              <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                {t('common.readOnly')}
              </AnimatedBadge>
            )}
          </CardTitle>
          <CardDescription>
            {t('alerts.rulesDesc')}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {canWrite && (
            <div className="grid gap-2 rounded-lg border border-border bg-muted/20 p-3 md:grid-cols-[1fr_145px_165px_80px_1fr_auto]">
              <Input value={newName} onChange={setNewName} placeholder={t('alerts.ruleNamePlaceholder')} />
              <BeSelect
                value={newKind}
                onValueChange={(v) => {
                  const next = v as typeof newKind;
                  setNewKind(next);
                  if (next === 'geo_crawler_error_spike') {
                    setNewEventName('$all');
                    setNewMinRev('20');
                  } else if (next === 'geo_referral_drop') {
                    setNewEventName('ai_search');
                    setNewMinRev('40');
                  } else if (next === 'event_realtime') {
                    setNewEventName('$revenue');
                    setNewMinRev('29');
                  }
                }}
                options={[
                  { value: 'event_realtime', label: t('alerts.kind.event_realtime') },
                  { value: 'metric_threshold', label: t('alerts.kind.metric_threshold') },
                  { value: 'funnel_drop', label: t('alerts.kind.funnel_drop') },
                  { value: 'digest', label: t('alerts.kind.digest') },
                  { value: 'geo_crawler_error_spike', label: t('alerts.kind.geo_crawler_error_spike') },
                  { value: 'geo_referral_drop', label: t('alerts.kind.geo_referral_drop') },
                ]}
              />
              {newKind === 'geo_crawler_error_spike' ? (
                <BeSelect
                  value={newEventName}
                  onValueChange={setNewEventName}
                  triggerClassName="font-mono text-xs"
                  options={[
                    { value: '$all', label: t('alerts.geo.allBots') },
                    { value: 'OAI-SearchBot', label: 'OAI-SearchBot' },
                    { value: 'ChatGPT-User', label: 'ChatGPT-User' },
                    { value: 'PerplexityBot', label: 'PerplexityBot' },
                    { value: 'Claude-SearchBot', label: 'Claude-SearchBot' },
                    { value: 'ClaudeBot', label: 'ClaudeBot' },
                    { value: 'GPTBot', label: 'GPTBot' },
                  ]}
                />
              ) : newKind === 'geo_referral_drop' ? (
                <BeSelect
                  value={newEventName}
                  onValueChange={setNewEventName}
                  options={[
                    { value: 'ai_search', label: t('alerts.geo.channelAiSearch') },
                    { value: 'organic_search', label: t('alerts.geo.channelOrganicSearch') },
                  ]}
                />
              ) : newKind !== 'digest' ? (
                <BeSelect
                  value={newEventName}
                  onValueChange={setNewEventName}
                  triggerClassName="font-mono text-xs"
                  options={eventOptions}
                />
              ) : (
                <div className="flex items-center px-2 font-mono text-[11px] text-muted-foreground">
                  {t('alerts.summaryWindow')}
                </div>
              )}
              {(newKind === 'event_realtime' && newEventName === '$revenue') || newKind !== 'event_realtime' ? (
                <Input
                  value={newMinRev}
                  onChange={setNewMinRev}
                  placeholder={
                    newKind === 'event_realtime'
                      ? t('alerts.placeholder.minRevenue')
                      : newKind === 'metric_threshold'
                        ? t('alerts.placeholder.threshold')
                        : newKind === 'funnel_drop'
                          ? t('alerts.placeholder.minPct')
                          : newKind === 'geo_crawler_error_spike'
                            ? t('alerts.placeholder.errorPct')
                            : newKind === 'geo_referral_drop'
                              ? t('alerts.placeholder.dropPct')
                              : t('alerts.placeholder.hours')
                  }
                />
              ) : (
                <div className="flex items-center px-2 font-mono text-[11px] text-muted-foreground">
                  {t('alerts.anyMatch')}
                </div>
              )}
              <Input
                value={newWebhookUrl}
                onChange={setNewWebhookUrl}
                placeholder="https://hooks.slack.com/... (optional)"
              />
              <Button size="sm" variant="primary" disabled={creating || !newName.trim()} onClick={handleCreateAlert}>
                <Plus className="size-3.5" />
                {t('alerts.addRule')}
              </Button>
            </div>
          )}

          <div className="space-y-2">
            {alerts.length === 0 ? (
              <div className="py-8 text-center text-xs text-muted-foreground">
                {t('alerts.noRules')}
              </div>
            ) : (
              alerts.map((r) => (
                <div
                  key={r.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-4 py-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold">{r.name}</span>
                      <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                        {r.kind}
                      </AnimatedBadge>
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                      cond={JSON.stringify(r.condition_spec)} · cooldown={r.cooldown_seconds}s
                    </div>
                  </div>
                  {canWrite && (
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={async () => {
                          try {
                            const rec = await trackdockApi.testAlert(clientId, r.id);
                            if (rec.status === 'failed') {
                              toast.error(rec.message);
                            } else {
                              toast.success(rec.message);
                            }
                            await loadAlerts();
                          } catch (err) {
                            toast.error(err instanceof Error ? err.message : 'Test fire failed');
                          }
                        }}
                      >
                        <Play className="size-3" />
                        {t('alerts.testFire')}
                      </Button>
                      <Switch
                        checked={r.enabled}
                        onCheckedChange={async (checked) => {
                          try {
                            await trackdockApi.updateAlert(clientId, r.id, { enabled: checked });
                            toast.info(checked ? `Enabled "${r.name}"` : `Paused "${r.name}"`);
                            await loadAlerts();
                          } catch (err) {
                            toast.error(err instanceof Error ? err.message : 'Failed to toggle alert');
                          }
                        }}
                        ariaLabel={`Toggle ${r.name}`}
                      />
                      <DeleteButton
                        onDelete={async () => {
                          try {
                            await trackdockApi.deleteAlert(clientId, r.id);
                            toast.success(`Deleted "${r.name}"`);
                            await loadAlerts();
                          } catch (err) {
                            toast.error(err instanceof Error ? err.message : 'Failed to delete alert');
                          }
                        }}
                      />
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        </CardContent>
      </Card>

      <Card size="compact">
        <CardHeader>
          <CardTitle className="text-sm">{t('alerts.historyTitle', { count: deliveries.length })}</CardTitle>
          <CardDescription>{t('alerts.historyDesc')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-1.5">
          {deliveries.length === 0 ? (
            <div className="py-8 text-center text-xs text-muted-foreground">
              {t('alerts.noHistory')}
            </div>
          ) : (
            (() => {
              const ruleNameById = new Map(alerts.map((r) => [r.id, r.name]));
              return deliveries.map((d) => {
                const ruleName = ruleNameById.get(d.alert_id);
                const summary = d.message?.trim() || (ruleName ? `${ruleName} (${d.event_name})` : d.event_name);
                return (
                  <div
                    key={d.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/60 bg-muted/15 px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {ruleName && (
                        <span className="shrink-0 font-medium text-foreground">
                          {ruleName}
                        </span>
                      )}
                      {d.event_name && (
                        <span className="shrink-0 rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                          {d.event_name}
                        </span>
                      )}
                      <span
                        className="truncate font-mono text-[11px] text-foreground/85"
                        title={summary}
                      >
                        {summary}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="font-mono text-[10px] text-muted-foreground">
                        {projectTime(d.created_at_ms, timezone)} {timezone}
                      </span>
                      <AnimatedBadge
                        status={
                          d.status === 'failed'
                            ? 'danger'
                            : d.status === 'test'
                              ? 'info'
                              : 'success'
                        }
                        size="sm"
                        showIcon={false}
                      >
                        {d.status}
                      </AnimatedBadge>
                    </div>
                  </div>
                );
              });
            })()
          )}
        </CardContent>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 5-Tab Project Settings Module (General / Clients / SDK / Shares / Stack & MCP)
// ---------------------------------------------------------------------------

interface SettingsPageProps {
  clientId: string;
  projects: ProjectDto[];
  activeProjectId: string;
  orgs: OrgMembershipDto[];
  activeOrg: OrgMembershipDto | null;
  authStatus: AuthStatusDto | null;
  liveEngine: string;
  topology: Record<string, string>;
  canManageOrg: boolean;
  canWrite: boolean;
  onRefreshProjects: () => Promise<void>;
  onProjectDeleted: () => Promise<void>;
  onProjectTransferred?: (targetOrgSlug: string, projectSlug: string) => Promise<void>;
  onRefreshAuthAndOrgs: (switchToOrgId?: string) => Promise<void>;
  onOpenOrgTeam: () => void;
  onOpenAccount?: () => void;
  onSignOut: () => void;
}

function OriginField({ value, onChange, invalid, readOnly, hint }: {
  value: string;
  onChange: (value: string) => void;
  invalid: boolean;
  readOnly?: boolean;
  hint: string;
}) {
  const t = useT();
  return (
    <div className="space-y-1 text-xs">
      <Input
        label={t('settings.corsOrigins')}
        placeholder="https://app.example.test, https://shop.example.test"
        value={value}
        onChange={onChange}
        readOnly={readOnly}
        spellCheck={false}
        error={invalid && t('settings.corsInvalid')}
      />
      <p className="text-muted-foreground">{hint}</p>
    </div>
  );
}

export function SettingsPage({
  clientId,
  projects,
  activeProjectId,
  orgs,
  activeOrg,
  authStatus,
  liveEngine,
  topology,
  canManageOrg,
  canWrite,
  onRefreshProjects,
  onProjectDeleted,
  onProjectTransferred,
  onRefreshAuthAndOrgs,
  onOpenOrgTeam,
  onOpenAccount,
  onSignOut,
}: SettingsPageProps) {
  const t = useT();
  const [tab, setTab] = useState<'general' | 'security' | 'clients' | 'sdk' | 'shares' | 'widgets' | 'engine'>('general');
  const activeProj = projects.find((p) => p.id === activeProjectId) ?? null;
  const [projName, setProjName] = useState(activeProj?.name ?? '');
  const [projType, setProjType] = useState<ProjectType>(activeProj?.project_type ?? 'web');
  const [projTimezone, setProjTimezone] = useState(activeProj?.timezone ?? 'UTC');
  const [projDomain, setProjDomain] = useState(activeProj?.domain ?? '');
  const [projCors, setProjCors] = useState<string | null>(null);
  // Preserve API-configured origins verbatim when editing unrelated settings.
  const projectOrigins = projCors === null ? activeProj?.cors_origins : parseOrigins(projCors);
  const [projRetention, setProjRetention] = useState(String(activeProj?.retention_days ?? 365));
  const [projSaving, setProjSaving] = useState(false);
  const transferTargets = orgs.filter(
    (m) =>
      m.org.id !== (activeProj?.org_id ?? activeOrg?.org.id) &&
      (m.role === 'owner' || m.role === 'admin'),
  );
  const [transferOrgId, setTransferOrgId] = useState(transferTargets[0]?.org.id ?? '');
  const [transferring, setTransferring] = useState(false);

  useEffect(() => {
    if (!transferTargets.some((m) => m.org.id === transferOrgId)) {
      setTransferOrgId(transferTargets[0]?.org.id ?? '');
    }
  }, [orgs, activeProj?.org_id, activeOrg?.org.id, transferOrgId]);

  const [clients, setClients] = useState<ClientDto[]>([]);
  const [shares, setShares] = useState<ShareLinkDto[]>([]);
  const [paymentWebhooks, setPaymentWebhooks] = useState<Record<PaymentWebhookProvider, PaymentWebhookSettingDto | undefined>>({
    stripe: undefined,
    polar: undefined,
    dodo: undefined,
  });
  const [webhookSecretDrafts, setWebhookSecretDrafts] = useState<Record<PaymentWebhookProvider, string>>({
    stripe: '',
    polar: '',
    dodo: '',
  });
  const [webhookBusy, setWebhookBusy] = useState<PaymentWebhookProvider | null>(null);
  const [newKeyName, setNewKeyName] = useState('');
  const [keyCors, setKeyCors] = useState('');
  const [newKeyMode, setNewKeyMode] = useState<'write' | 'read' | 'root'>('write');
  const keyOrigins = newKeyMode === 'write' ? parseOrigins(keyCors) : [];
  const [mintedSecret, setMintedSecret] = useState<{
    client_id: string;
    secret: string;
    mode: 'write' | 'read' | 'root';
    mcp_token?: string;
  } | null>(null);
  function showCredentials({ client, client_secret }: Awaited<ReturnType<typeof trackdockApi.createClient>>) {
    setMintedSecret({
      client_id: client.client_id,
      secret: client_secret,
      mode: client.mode,
      mcp_token: client.mode !== 'write' && typeof btoa === 'function'
        ? btoa(`${client.client_id}:${client_secret}`) : undefined,
    });
  }
  const [sharePass, setSharePass] = useState('');

  // MCP live discovery & playground + Local Auth
  const [mcpTools, setMcpTools] = useState<Array<{ name: string; description: string; hasHours: boolean; readOnly: boolean }>>([]);
  const [mcpResourceCount, setMcpResourceCount] = useState(3);
  const [mcpPromptCount, setMcpPromptCount] = useState(5);
  const [mcpTool, setMcpTool] = useState<string>('query_metrics');
  const [mcpArgsText, setMcpArgsText] = useState<string>('{"hours": 168}');
  const [mcpConfigTab, setMcpConfigTab] = useState<'http' | 'claude-code' | 'stdio'>('http');
  const [mcpOutput, setMcpOutput] = useState('');
  const [mcpRunning, setMcpRunning] = useState(false);
  const [authEmail, setAuthEmail] = useState('');
  const [authName, setAuthName] = useState('');
  const [authPassword, setAuthPassword] = useState('');

  useEffect(() => {
    if (activeProj) {
      setProjName(activeProj.name);
      setProjType(activeProj.project_type ?? 'web');
      setProjDomain(activeProj.domain);
      setProjTimezone(activeProj.timezone ?? 'UTC');
      setProjCors(null);
      setProjRetention(String(activeProj.retention_days));
    }
  }, [activeProj]);

  const loadSettingsData = useCallback(async () => {
    if (!clientId) return;
    try {
      const [cRes, sRes, wRes] = await Promise.all([
        trackdockApi.listClients(clientId),
        trackdockApi.listShares(clientId),
        trackdockApi.listPaymentWebhookSettings(clientId).catch(() => ({ webhooks: [] })),
      ]);
      setClients(cRes.clients);
      setShares(sRes.shares);
      const byProvider: Record<PaymentWebhookProvider, PaymentWebhookSettingDto | undefined> = {
        stripe: undefined,
        polar: undefined,
        dodo: undefined,
      };
      for (const item of wRes.webhooks) {
        byProvider[item.provider] = item;
      }
      setPaymentWebhooks(byProvider);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load project settings');
    }
  }, [clientId]);

  useEffect(() => {
    void loadSettingsData();
  }, [loadSettingsData]);

  useEffect(() => {
    if (!clientId || tab !== 'engine') return;
    let cancelled = false;
    void Promise.all([
      trackdockApi.callMcp(clientId, 'tools/list', {}),
      trackdockApi.callMcp(clientId, 'resources/list', {}),
      trackdockApi.callMcp(clientId, 'prompts/list', {}),
    ])
      .then(([toolsRes, resRes, promptsRes]) => {
        if (cancelled) return;
        const rawTools = ((toolsRes as { result?: { tools?: Array<Record<string, unknown>> } })?.result?.tools ?? []);
        const parsed = rawTools.map((item) => {
          const schema = (item.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
          const ann = (item.annotations as { readOnlyHint?: boolean } | undefined) ?? {};
          return {
            name: String(item.name ?? ''),
            description: String(item.description ?? ''),
            hasHours: 'hours' in schema,
            readOnly: ann.readOnlyHint !== false,
          };
        });
        if (parsed.length > 0) setMcpTools(parsed);
        const resCount = ((resRes as { result?: { resources?: unknown[] } })?.result?.resources ?? []).length;
        const promptCount = ((promptsRes as { result?: { prompts?: unknown[] } })?.result?.prompts ?? []).length;
        if (resCount > 0) setMcpResourceCount(resCount);
        if (promptCount > 0) setMcpPromptCount(promptCount);
      })
      .catch(() => {
        // Keep static fallback options if MCP discovery is temporarily unavailable.
      });
    return () => {
      cancelled = true;
    };
  }, [clientId, tab]);

  async function refreshClients(rotatedActive = false) {
    // The old ID is invalid. The clientId effect reloads settings with the replacement.
    if (rotatedActive) return onRefreshProjects();
    await Promise.all([loadSettingsData(), onRefreshProjects()]);
  }

  const webhookClientId = paymentWebhookClientId(clients);
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
  const mcpTokenDisplay = mintedSecret?.mcp_token ?? '<YOUR_TRACKDOCK_MCP_TOKEN>';

  const mcpHttpSnippet = JSON.stringify(
    {
      mcpServers: {
        trackdock: {
          type: 'streamable-http',
          url: `${origin}/mcp`,
          headers: {
            Authorization: `Bearer ${mcpTokenDisplay}`,
          },
        },
      },
    },
    null,
    2,
  );

  const mcpClaudeCodeSnippet = `# OpenPanel-compatible Streamable HTTP (Read or Root MCP token)
claude mcp add --transport http trackdock ${origin}/mcp \\
  --header "Authorization: Bearer ${mcpTokenDisplay}"

# Or pass the token as a query parameter when custom headers are unavailable:
# ${origin}/mcp?token=${mcpTokenDisplay}`;

  const mcpStdioSnippet = JSON.stringify(
    {
      mcpServers: {
        trackdock: {
          command: 'trackdock',
          args: ['mcp'],
          env: { TRACKDOCK_DATA_DIR: './data' },
        },
      },
    },
    null,
    2,
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs className="min-w-0 max-w-full" value={tab} onValueChange={(v) => setTab(v as typeof tab)} variant="underline">
          <TabsList>
            <TabsTrigger value="general">{t('settings.tab.general')}</TabsTrigger>
            {canManageOrg && <TabsTrigger value="security">{t('security.title')}</TabsTrigger>}
            <TabsTrigger value="clients">{t('settings.tab.clients')}</TabsTrigger>
            <TabsTrigger value="sdk">{t('settings.tab.sdk')}</TabsTrigger>
            <TabsTrigger value="shares">{t('settings.tab.shares')}</TabsTrigger>
            <TabsTrigger value="widgets">{t('settings.tab.widgets')}</TabsTrigger>
            <TabsTrigger value="engine">{t('settings.tab.stack')}</TabsTrigger>
          </TabsList>
        </Tabs>

        <Button size="sm" variant="outline" onClick={onOpenOrgTeam}>
          <Users className="size-3.5" />
          {t('settings.orgTeamBtn')}
          <ArrowUpRight className="size-3.5 opacity-60" />
        </Button>
      </div>

      {tab === 'security' && canManageOrg && clientId && <SecuritySettings key={clientId} cid={clientId} />}
      {(tab === 'general' || (tab === 'security' && !canManageOrg)) && activeProj && (
        <div className="space-y-5">
          <Card size="compact">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                {t('settings.projectConfig')}
                <AnimatedBadge
                  status={
                    activeProj.project_type === 'backend'
                      ? 'info'
                      : activeProj.project_type === 'app'
                        ? 'success'
                        : 'neutral'
                  }
                  size="sm"
                  showIcon={false}
                >
                  {activeProj.project_type === 'app'
                    ? t('projectType.app')
                    : activeProj.project_type === 'backend'
                      ? t('projectType.backend')
                      : t('projectType.web')}
                </AnimatedBadge>
                {!canManageOrg && (
                  <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                    {t('common.readOnly')}
                  </AnimatedBadge>
                )}
              </CardTitle>
              <CardDescription className="font-mono text-[11px]">
                slug={activeProj.slug} · type={activeProj.project_type ?? 'web'} · org={activeOrg?.org.slug ?? 'default'} · id={activeProj.id}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-xs">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label className="mb-1 block text-muted-foreground">{t('settings.projectName')}</label>
                  <Input value={projName} onChange={setProjName} />
                </div>
                <div>
                  <label className="mb-1 block text-muted-foreground">{t('projectType.label')}</label>
                  <BeSelect
                    value={projType}
                    onValueChange={(v) => setProjType(v as ProjectType)}
                    options={[
                      { value: 'web', label: t('projectType.web') },
                      { value: 'app', label: t('projectType.app') },
                      { value: 'backend', label: t('projectType.backend') },
                    ]}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-muted-foreground">
                    {projType === 'app'
                      ? t('projectType.appIdLabel')
                      : projType === 'backend'
                        ? t('projectType.serviceHostLabel')
                        : t('settings.primaryDomain')}
                  </label>
                  <Input
                    value={projDomain}
                    onChange={setProjDomain}
                    placeholder={
                      projType === 'app'
                        ? 'com.example.app'
                        : projType === 'backend'
                          ? 'api.example.com'
                          : 'app.example.test'
                    }
                  />
                </div>
                <div>
                  <label className="mb-1 block text-muted-foreground">{t('settings.retentionDays')}</label>
                  <Input value={projRetention} onChange={setProjRetention} />
                </div>
              </div>
              <div className="sm:max-w-sm">
                <TimezoneSelect value={projTimezone} onChange={setProjTimezone} disabled={!canManageOrg || projSaving} />
              </div>
              <OriginField
                value={projCors ?? activeProj.cors_origins.join(', ')}
                onChange={setProjCors}
                invalid={!projectOrigins}
                readOnly={!canManageOrg || projSaving}
                hint={t('settings.corsProjectHint')}
              />
              {canManageOrg && (
                <div className="flex items-center gap-2 pt-1">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={projSaving || !projectOrigins}
                    onClick={async () => {
                      if (!projectOrigins) return;
                      setProjSaving(true);
                      try {
                        await trackdockApi.updateProject(clientId, activeProj.id, {
                          name: projName.trim() || activeProj.name,
                          project_type: projType,
                          timezone: projTimezone,
                          domain: projDomain.trim(),
                          cors_origins: projectOrigins,
                          retention_days: Math.max(7, Number(projRetention) || 365),
                        });
                        toast.success(t('common.saved'));
                        await onRefreshProjects();
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : 'Failed to save settings');
                      } finally {
                        setProjSaving(false);
                      }
                    }}
                  >
                    {projSaving ? t('common.saving') : t('settings.saveProject')}
                  </Button>
                </div>
              )}
            </CardContent>
          </Card>

          <Card size="compact">
            <CardHeader>
              <CardTitle className="text-sm">{t('settings.preferences')}</CardTitle>
              <CardDescription>{t('settings.preferencesDesc')}</CardDescription>
            </CardHeader>
            <CardContent className="flex items-center justify-between gap-3 text-xs">
              <span className="text-muted-foreground">{t('common.language')}</span>
              <LanguageSwitcher compact={false} align="end" />
            </CardContent>
          </Card>

          {canManageOrg && transferTargets.length > 0 && (
            <Card size="compact">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <ArrowRightLeft className="size-4 text-muted-foreground" />
                  {t('settings.transfer.title')}
                </CardTitle>
                <CardDescription>{t('settings.transfer.desc')}</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-wrap items-center gap-2 text-xs">
                <div className="min-w-52 flex-1">
                  <BeSelect
                    value={transferOrgId}
                    onValueChange={setTransferOrgId}
                    options={transferTargets.map((m) => ({
                      value: m.org.id,
                      label: `${m.org.name} (${m.role})`,
                    }))}
                  />
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={transferring || !transferOrgId}
                  onClick={async () => {
                    const target = transferTargets.find((m) => m.org.id === transferOrgId);
                    if (!target) return;
                    setTransferring(true);
                    try {
                      const moved = await trackdockApi.transferProject(activeProj.id, target.org.id);
                      toast.success(
                        t('settings.transfer.success', {
                          projectName: moved.name,
                          orgName: target.org.name,
                        }),
                      );
                      if (onProjectTransferred) {
                        await onProjectTransferred(target.org.slug, moved.slug);
                      } else {
                        await onRefreshProjects();
                      }
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : 'Failed to transfer project');
                    } finally {
                      setTransferring(false);
                    }
                  }}
                >
                  <ArrowRightLeft className="size-3.5" />
                  {transferring ? t('settings.transfer.moving') : t('settings.transfer.action')}
                </Button>
              </CardContent>
            </Card>
          )}

          {canManageOrg && (
            <Card size="compact" className="border-destructive/40">
              <CardHeader>
                <CardTitle className="text-sm text-destructive">{t('settings.dangerZone')}</CardTitle>
                <CardDescription>
                  {t('settings.deleteProjectDesc')}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="text-xs font-medium">{t('settings.clearSampleData')}</div>
                  <div className="text-[11px] text-muted-foreground">
                    {t('settings.clearSampleDataDesc')}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={async () => {
                      try {
                        const res = await trackdockApi.clearSampleData(clientId);
                        toast.success(
                          t('settings.clearSampleDataToast', { count: res.deletedEvents }),
                        );
                        await onRefreshProjects();
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : 'Failed to clear sample data');
                      }
                    }}
                  >
                    {t('settings.clearSampleData')}
                  </Button>
                  <DeleteButton
                    disabled={projects.length <= 1}
                    labels={{
                      delete: t('settings.deleteProject'),
                      confirm: t('settings.confirmDeleteProject'),
                      deleted: t('common.delete'),
                    }}
                    onDelete={async () => {
                      try {
                        await trackdockApi.deleteProject(clientId, activeProj.id);
                        toast.success(`Deleted project "${activeProj.name}"`);
                        await onProjectDeleted();
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : 'Failed to delete project');
                      }
                    }}
                  />
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {tab === 'clients' && (
        <Card size="compact">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <KeyRound className="size-4 text-muted-foreground" />
              {t('settings.clients.title')}
            </CardTitle>
            <CardDescription>{t('settings.clients.desc')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {activeProj?.project_type === 'backend' && (
              <Alert variant="info">
                <AlertIcon />
                <AlertContent>
                  <AlertTitle className="text-xs">{t('settings.clients.backendHintTitle')}</AlertTitle>
                  <AlertDescription className="text-xs">
                    {t('settings.clients.backendHintDesc')}
                  </AlertDescription>
                </AlertContent>
              </Alert>
            )}
            {canManageOrg && (
              <div className="grid gap-2 sm:grid-cols-[1fr_160px_auto]">
                <Input
                  value={newKeyName}
                  onChange={setNewKeyName}
                  placeholder={
                    activeProj?.project_type === 'backend'
                      ? t('settings.clients.placeholderBackend')
                      : activeProj?.project_type === 'app'
                        ? t('settings.clients.placeholderApp')
                        : t('settings.clients.placeholderWeb')
                  }
                />
                <BeSelect
                  value={newKeyMode}
                  onValueChange={(v) => setNewKeyMode(v as 'write' | 'read' | 'root')}
                  options={[
                    { value: 'write', label: t('settings.clients.modeWrite') },
                    { value: 'read', label: t('settings.clients.modeRead') },
                    { value: 'root', label: t('settings.clients.modeRoot') },
                  ]}
                />
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!newKeyName.trim() || !keyOrigins}
                  onClick={async () => {
                    if (!keyOrigins) return;
                    try {
                      const res = await trackdockApi.createClient(clientId, newKeyName.trim(), newKeyMode, keyOrigins);
                      showCredentials(res);
                      setNewKeyName('');
                      setKeyCors('');
                      toast.success(`Created ${newKeyMode} client "${res.client.name}"`);
                      await refreshClients();
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : 'Failed to create client');
                    }
                  }}
                >
                  <Plus className="size-3.5" />
                  {t('settings.clients.createBtn')}
                </Button>
                {newKeyMode === 'write' && (
                  <div className="sm:col-span-3">
                    <OriginField value={keyCors} onChange={setKeyCors} invalid={!keyOrigins} hint={t('settings.corsKeyHint')} />
                  </div>
                )}
              </div>
            )}

            {canManageOrg && mintedSecret && (
              <Alert variant="info">
                <AlertIcon />
                <AlertContent>
                  <AlertTitle>{t('settings.clients.secretWarning')}</AlertTitle>
                  <AlertDescription>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-[11px]">
                      <span>client_id={mintedSecret.client_id}</span>
                      <CopyButton value={mintedSecret.client_id} />
                      <span className="ml-2">secret={mintedSecret.secret}</span>
                      <CopyButton value={mintedSecret.secret} />
                    </div>
                    {mintedSecret.mcp_token && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-[11px]">
                        <span>mcp_token={mintedSecret.mcp_token}</span>
                        <CopyButton value={mintedSecret.mcp_token} />
                      </div>
                    )}
                  </AlertDescription>
                </AlertContent>
              </Alert>
            )}

            <div className="space-y-2">
              {clients.filter((c) => c.project_id === activeProjectId).map((c) => (
                <div
                  key={c.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3.5 py-2.5 text-xs"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-semibold">{c.name}</span>
                      <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                        {c.mode}
                      </AnimatedBadge>
                      {c.disabled && (
                        <AnimatedBadge status="danger" size="sm" showIcon={false}>
                          {t('security.disabled')}
                        </AnimatedBadge>
                      )}
                      {c.expires_at !== null && (
                        <AnimatedBadge
                          status={c.expires_at <= Date.now() ? 'danger' : 'warning'}
                          size="sm"
                          showIcon={false}
                        >
                          {t('security.expiry')}: {new Date(c.expires_at).toLocaleString()}
                        </AnimatedBadge>
                      )}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
                      <span>{c.client_id}</span>
                      <CopyButton value={c.client_id} />
                    </div>
                    <div className="mt-1 break-all font-mono text-[11px] text-muted-foreground">
                      CORS · ({activeProj?.cors_origins.join(', ') || '*'}) ∩ ({c.cors_origins.join(', ') || '*'})
                    </div>
                  </div>
                  {canManageOrg && <ClientSettings key={c.client_id} cid={clientId} client={c}
                    onRefresh={refreshClients} onRotate={showCredentials} />}
                  {canManageOrg && c.client_id !== clientId && (
                    <DeleteButton
                      labels={{
                        delete: t('settings.clients.revoke'),
                        confirm: t('settings.clients.confirmRevoke'),
                        deleted: t('settings.clients.revoked'),
                      }}
                      onDelete={async () => {
                        try {
                          await trackdockApi.revokeClient(clientId, c.id);
                          toast.success(`Revoked client "${c.name}"`);
                          await refreshClients();
                        } catch (err) {
                          toast.error(err instanceof Error ? err.message : 'Failed to revoke client');
                        }
                      }}
                    />
                  )}
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {tab === 'sdk' && (
        <div className="space-y-5">
          <Card size="compact">
            <CardHeader>
              <CardTitle className="text-sm">{t('settings.sdk.title')}</CardTitle>
              <CardDescription>{t('settings.sdk.desc')}</CardDescription>
            </CardHeader>
            <CardContent>
              {activeProj?.sdk_client_id ? (
                <SdkIntegrationPanel
                  clientId={activeProj.sdk_client_id}
                  projectType={activeProj.project_type}
                />
              ) : (
                <p className="text-sm text-muted-foreground">{t('settings.sdk.needWrite')}</p>
              )}
            </CardContent>
          </Card>

          <Card size="compact">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                <Webhook className="size-4 text-muted-foreground" />
                {t('settings.webhooks.title')}
              </CardTitle>
              <CardDescription>{t('settings.webhooks.desc')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-xs">
              {(
                [
                  { provider: 'stripe', label: t('settings.webhooks.stripe') },
                  { provider: 'polar', label: t('settings.webhooks.polar') },
                  { provider: 'dodo', label: t('settings.webhooks.dodo') },
                ] as const
              ).map(({ provider, label }) => {
                const url = webhookClientId
                  ? `${origin}/v1/webhooks/${provider}?cid=${encodeURIComponent(webhookClientId)}`
                  : null;
                const setting = paymentWebhooks[provider];
                const draft = webhookSecretDrafts[provider];
                const isBusy = webhookBusy === provider;
                const badgeStatus =
                  setting?.source === 'project'
                    ? 'success'
                    : setting?.source === 'env'
                      ? 'info'
                      : 'neutral';
                const badgeLabel =
                  setting?.source === 'project'
                    ? t('settings.webhooks.statusProject', { hint: setting.secret_hint ?? '••••' })
                    : setting?.source === 'env'
                      ? t('settings.webhooks.statusEnv')
                      : t('settings.webhooks.statusNone');

                return (
                  <div
                    key={provider}
                    className="space-y-2 rounded-lg border border-border bg-muted/20 px-3 py-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold">{label}</span>
                          <AnimatedBadge status={badgeStatus} size="sm" showIcon={false}>
                            {badgeLabel}
                          </AnimatedBadge>
                        </div>
                        <div className="mt-0.5 break-all font-mono text-[11px] text-muted-foreground">
                          {url ?? t('settings.sdk.needWrite')}
                        </div>
                      </div>
                      {url && <CopyButton value={url} />}
                    </div>
                    {canWrite && (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <div className="min-w-[220px] flex-1">
                          <Input
                            type="password"
                            autoComplete="new-password"
                            value={draft}
                            onChange={(val) =>
                              setWebhookSecretDrafts((prev) => ({ ...prev, [provider]: val }))
                            }
                            placeholder={t('settings.webhooks.secretPlaceholder')}
                          />
                        </div>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={isBusy || !draft.trim()}
                          onClick={async () => {
                            if (!clientId || !draft.trim()) return;
                            setWebhookBusy(provider);
                            try {
                              const updated = await trackdockApi.upsertPaymentWebhookSetting(
                                clientId,
                                provider,
                                draft.trim(),
                              );
                              setPaymentWebhooks((prev) => ({ ...prev, [provider]: updated }));
                              setWebhookSecretDrafts((prev) => ({ ...prev, [provider]: '' }));
                              toast.success(t('settings.webhooks.saved'));
                            } catch (err) {
                              toast.error(err instanceof Error ? err.message : 'Failed to save secret');
                            } finally {
                              setWebhookBusy(null);
                            }
                          }}
                        >
                          {t('common.save')}
                        </Button>
                        {setting?.source === 'project' && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={isBusy}
                            onClick={async () => {
                              if (!clientId) return;
                              setWebhookBusy(provider);
                              try {
                                const updated = await trackdockApi.deletePaymentWebhookSetting(
                                  clientId,
                                  provider,
                                );
                                setPaymentWebhooks((prev) => ({ ...prev, [provider]: updated }));
                                toast.success(t('settings.webhooks.cleared'));
                              } catch (err) {
                                toast.error(err instanceof Error ? err.message : 'Failed to remove secret');
                              } finally {
                                setWebhookBusy(null);
                              }
                            }}
                          >
                            {t('settings.webhooks.clearBtn')}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </CardContent>
          </Card>
        </div>
      )}

      {tab === 'shares' && (
        <Card size="compact">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <Link2 className="size-4 text-muted-foreground" />
              {t('settings.shares.title', { count: shares.length })}
            </CardTitle>
            <CardDescription>{t('settings.shares.desc')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {canWrite && (
              <div className="flex flex-wrap items-center gap-2">
                <div className="w-64">
                  <Input value={sharePass} onChange={setSharePass} placeholder={t('settings.shares.passwordPlaceholder')} />
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={async () => {
                    try {
                      await trackdockApi.createShare(clientId, null, sharePass);
                      setSharePass('');
                      toast.success('Public share link created');
                      await loadSettingsData();
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : 'Failed to create share link');
                    }
                  }}
                >
                  <Plus className="size-3.5" />
                  {t('settings.shares.createBtn')}
                </Button>
              </div>
            )}

            <div className="space-y-2">
              {shares.length === 0 ? (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  {t('settings.shares.empty')}
                </div>
              ) : (
                shares.map((s) => {
                  const url = `${origin}/share/${s.token}`;
                  return (
                    <div
                      key={s.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3.5 py-2.5 text-xs"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <a href={url} target="_blank" rel="noreferrer" className="truncate font-mono text-blue-400 hover:underline">
                          {url}
                        </a>
                        {s.has_password && (
                          <AnimatedBadge status="warning" size="sm" showIcon={false}>
                            {t('settings.shares.passwordBadge')}
                          </AnimatedBadge>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <CopyButton value={url} />
                        {canWrite && (
                          <DeleteButton
                            onDelete={async () => {
                              try {
                                await trackdockApi.deleteShare(clientId, s.id);
                                toast.success('Share link deleted');
                                await loadSettingsData();
                              } catch (err) {
                                toast.error(err instanceof Error ? err.message : 'Failed to delete share link');
                              }
                            }}
                          />
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {tab === 'widgets' && clientId && (
        <WidgetsSettingsPanel clientId={clientId} canWrite={canWrite} />
      )}

      {tab === 'engine' && (
        <div className="space-y-5">
          <Card size="compact">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                <Cpu className="size-4 text-muted-foreground" />
                {t('settings.stack.title', { engine: liveEngine })}
              </CardTitle>
              <CardDescription>{t('settings.stack.desc')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid gap-3 md:grid-cols-5">
                {STACK_TIERS.map((tierItem) => {
                  const active =
                    topology.events === tierItem.key ||
                    topology.meta === tierItem.key ||
                    topology.realtime === tierItem.key ||
                    topology.cache === tierItem.key;
                  return (
                    <div
                      key={tierItem.tier}
                      className={`flex flex-col justify-between rounded-lg border p-3 ${
                        active ? 'border-blue-500/60 bg-blue-500/10' : 'border-border bg-muted/25'
                      }`}
                    >
                      <div>
                        <div className="flex items-center justify-between">
                          <span className="font-mono text-xs font-bold">{tierItem.tier}</span>
                          <AnimatedBadge status={active ? 'success' : 'neutral'} size="sm" showIcon={false}>
                            {active ? t('common.active') : tierItem.ram}
                          </AnimatedBadge>
                        </div>
                        <div className="mt-1.5 text-xs font-semibold">{tierItem.title}</div>
                        <p className="mt-1 text-[11px] text-muted-foreground">{tierItem.desc}</p>
                      </div>
                      <code className="mt-2.5 block truncate rounded bg-background/80 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        {tierItem.env}
                      </code>
                    </div>
                  );
                })}
              </div>
              <CodeBlock code={MIGRATE_SNIPPET} language="bash" filename="upgrade-playbook.sh" />
            </CardContent>
          </Card>

          <Card size="compact">
            <CardHeader>
              <CardTitle className="flex flex-wrap items-center gap-2 text-sm">
                <Terminal className="size-4 text-muted-foreground" />
                {t('settings.mcp.title')}
                <AnimatedBadge status="info" size="sm" showIcon={false}>
                  {mcpTools.length || 40} tools
                </AnimatedBadge>
                <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                  {mcpResourceCount} resources
                </AnimatedBadge>
                <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                  {mcpPromptCount} prompts
                </AnimatedBadge>
              </CardTitle>
              <CardDescription>{t('settings.mcp.desc')}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <BeSelect
                  value={mcpTool}
                  onValueChange={(v) => {
                    setMcpTool(v);
                    const found = mcpTools.find((item) => item.name === v);
                    setMcpArgsText(found?.hasHours ? '{"hours": 168}' : '{}');
                  }}
                  className="w-64"
                  triggerClassName="font-mono"
                  options={
                    mcpTools.length > 0
                      ? mcpTools.map((item) => ({
                          value: item.name,
                          label: item.readOnly ? item.name : `${item.name} [write]`,
                        }))
                      : [
                          { value: 'query_metrics', label: 'query_metrics' },
                          { value: 'query_live_stats', label: 'query_live_stats' },
                          { value: 'get_dashboard_urls', label: 'get_dashboard_urls' },
                          { value: 'query_revenue_summary', label: 'query_revenue_summary' },
                          { value: 'query_ai_referrals', label: 'query_ai_referrals' },
                          { value: 'query_crawler_summary', label: 'query_crawler_summary' },
                          { value: 'query_ai_observability', label: 'query_ai_observability' },
                          { value: 'list_dashboards', label: 'list_dashboards' },
                        ]
                  }
                />
                <div className="min-w-[200px] flex-1">
                  <Input
                    value={mcpArgsText}
                    onChange={setMcpArgsText}
                    placeholder='{"hours": 168}'
                    className="font-mono"
                  />
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={mcpRunning}
                  onClick={async () => {
                    setMcpRunning(true);
                    try {
                      let parsedArgs: Record<string, unknown> = {};
                      if (mcpArgsText.trim()) {
                        parsedArgs = JSON.parse(mcpArgsText) as Record<string, unknown>;
                      }
                      const resp = await trackdockApi.callMcp(clientId, 'tools/call', {
                        name: mcpTool,
                        arguments: parsedArgs,
                      });
                      setMcpOutput(JSON.stringify(resp, null, 2));
                      toast.success(`Executed MCP tool "${mcpTool}"`);
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : 'MCP call failed');
                    } finally {
                      setMcpRunning(false);
                    }
                  }}
                >
                  <Play className="size-3.5" />
                  {t('settings.mcp.runTool')}
                </Button>
              </div>
              {mcpTools.find((item) => item.name === mcpTool)?.description && (
                <p className="text-[11px] text-muted-foreground">
                  {mcpTools.find((item) => item.name === mcpTool)?.description}
                </p>
              )}
              {mcpOutput && <CodeBlock code={mcpOutput} language="json" filename="mcp-output.json" />}
              <Tabs value={mcpConfigTab} onValueChange={(v) => setMcpConfigTab(v as typeof mcpConfigTab)} variant="underline">
                <TabsList>
                  <TabsTrigger value="http">Streamable HTTP</TabsTrigger>
                  <TabsTrigger value="claude-code">Claude Code CLI</TabsTrigger>
                  <TabsTrigger value="stdio">Local Stdio</TabsTrigger>
                </TabsList>
              </Tabs>
              {mcpConfigTab === 'http' && (
                <CodeBlock code={mcpHttpSnippet} language="json" filename="claude_desktop_config.json" />
              )}
              {mcpConfigTab === 'claude-code' && (
                <CodeBlock code={mcpClaudeCodeSnippet} language="bash" filename="claude-mcp.sh" />
              )}
              {mcpConfigTab === 'stdio' && (
                <CodeBlock code={mcpStdioSnippet} language="json" filename="mcp-stdio.json" />
              )}
            </CardContent>
          </Card>

          <Card size="compact">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                <ShieldCheck className="size-4 text-muted-foreground" />
                {t('settings.auth.title')}
              </CardTitle>
              <CardDescription>
                {authStatus?.authenticated && authStatus.user
                  ? t('settings.auth.signedInDesc', {
                      name: authStatus.user.name,
                      email: authStatus.user.email,
                      count: orgs.length,
                    })
                  : authStatus?.has_owner
                    ? t('settings.auth.enabledDesc')
                    : t('settings.auth.noOwnerDesc')}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-xs">
              {authStatus?.authenticated && authStatus.user ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 p-3">
                  <div>
                    <div className="font-medium">{authStatus.user.name}</div>
                    <div className="font-mono text-[11px] text-muted-foreground">
                      {authStatus.user.email} · ALLOW_REGISTRATION=
                      {String(authStatus.allow_registration)} · ALLOW_INVITATION=
                      {String(authStatus.allow_invitation)}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    {onOpenAccount && (
                      <Button size="sm" variant="outline" onClick={onOpenAccount}>
                        {t('nav.accountSettings')}
                      </Button>
                    )}
                    <Button size="sm" variant="outline" onClick={onSignOut}>
                      <LogOut className="size-3.5" />
                      {t('common.signOut')}
                    </Button>
                  </div>
                </div>
              ) : (
                <form
                  method="post"
                  autoComplete="on"
                  className="space-y-3"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const form = new FormData(e.currentTarget);
                    const emailVal = (authEmail || String(form.get('email') ?? '')).trim();
                    const nameVal = (authName || String(form.get('name') ?? '')).trim();
                    const passVal = authPassword || String(form.get('password') ?? '');
                    if (!emailVal || passVal.length < 8) return;
                    try {
                      const res = authStatus?.has_owner
                        ? await trackdockApi.authLogin(emailVal, passVal)
                        : await trackdockApi.authRegister(emailVal, nameVal || 'Owner', passVal);
                      setStoredAuthToken(res.token);
                      setAuthPassword('');
                      toast.success(`Signed in as ${res.user.email}`);
                      await onRefreshAuthAndOrgs(res.orgs[0]?.org.id);
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : 'Authentication failed');
                    }
                  }}
                >
                  <div className="grid gap-2 sm:grid-cols-3">
                    <Input
                      name="email"
                      type="email"
                      inputMode="email"
                      autoComplete="username"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      required
                      value={authEmail}
                      onChange={setAuthEmail}
                      placeholder="owner@example.test"
                    />
                    {!authStatus?.has_owner && (
                      <Input
                        name="name"
                        type="text"
                        autoComplete="name"
                        value={authName}
                        onChange={setAuthName}
                        placeholder={t('settings.auth.displayNamePlaceholder')}
                      />
                    )}
                    <Input
                      name="password"
                      type="password"
                      autoComplete={authStatus?.has_owner ? 'current-password' : 'new-password'}
                      minLength={8}
                      required
                      value={authPassword}
                      onChange={setAuthPassword}
                      placeholder={t('auth.password')}
                    />
                  </div>
                  <Button type="submit" size="sm" variant="primary">
                    {authStatus?.has_owner ? t('common.signIn') : t('settings.auth.registerOwner')}
                  </Button>
                </form>
              )}
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
