import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  Building2,
  FolderKanban,
  LogOut,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Users,
} from 'lucide-react';
import { LanguageSwitcher } from '@/components/language-switcher';
import { AnimatedBadge } from '@/components/motion/animated-badge';
import { toast } from '@/components/motion/animated-toast-stack';
import { Button } from '@/components/motion/button/base';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/motion/card';
import {
  CenterMorphModal,
  CenterMorphModalClose,
  CenterMorphModalContent,
} from '@/components/motion/center-morph-modal';
import { DeleteButton } from '@/components/motion/delete-button';
import { Input } from '@/components/motion/input';
import { RefreshButton } from '@/components/motion/refresh-button';
import { Switch } from '@/components/motion/switch';
import { Table } from '@/components/motion/table';
import type { TableColumn } from '@/components/motion/table/types';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { ThemeToggle } from '@/components/motion/theme-toggle';
import { BeSelect } from '@/components/openpanel-layout';
import { TrackdockLogo } from '@/components/trackdock-logo';
import {
  trackdockApi,
  type AdminOrgSummaryDto,
  type AdminOverviewDto,
  type AdminUserSummaryDto,
  type AuthUserDto,
  type InstanceSettingsDto,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';

type AdminTab = 'overview' | 'orgs' | 'users' | 'settings';

const PLAN_OPTIONS = [
  { value: 'self_hosted', label: 'Self-hosted' },
  { value: 'free', label: 'Free' },
  { value: 'pro', label: 'Pro' },
  { value: 'scale', label: 'Scale' },
  { value: 'enterprise', label: 'Enterprise' },
  { value: 'custom', label: 'Custom' },
];

function formatCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString();
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function resolveTopologyTier(topology?: AdminOverviewDto['topology']): string {
  if (!topology) return 'L0';
  if (topology.tier) return topology.tier.toUpperCase();
  if (topology.cache === 'redis' || topology.cache === 'valkey') return 'L4';
  if (topology.realtime === 'nats' || topology.queue === 'nats') return 'L3';
  if (topology.events === 'clickhouse') return 'L2';
  if (topology.meta === 'postgres') return 'L1';
  return 'L0';
}

interface AdminPageProps {
  currentUser: AuthUserDto;
  onBackToWorkspace: () => void;
  onSignOut: () => void;
  onAuthChanged: () => Promise<void>;
}

export function AdminPage({
  currentUser,
  onBackToWorkspace,
  onSignOut,
  onAuthChanged,
}: AdminPageProps) {
  const t = useT();
  const [tab, setTab] = useState<AdminTab>('overview');
  const [loading, setLoading] = useState(true);
  const [overview, setOverview] = useState<AdminOverviewDto | null>(null);
  const [orgs, setOrgs] = useState<AdminOrgSummaryDto[]>([]);
  const [users, setUsers] = useState<AdminUserSummaryDto[]>([]);
  const [settings, setSettings] = useState<InstanceSettingsDto | null>(null);

  const [orgSearch, setOrgSearch] = useState('');
  const [userSearch, setUserSearch] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);

  // Edit Plan & Quota modal state
  const [editingOrg, setEditingOrg] = useState<AdminOrgSummaryDto | null>(null);
  const [editPlan, setEditPlan] = useState('self_hosted');
  const [editStatus, setEditStatus] = useState<'active' | 'suspended'>('active');
  const [editLimit, setEditLimit] = useState('');
  const [editRetention, setEditRetention] = useState('');
  const [savingOrg, setSavingOrg] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [ov, orgRes, userRes, cfg] = await Promise.all([
        trackdockApi.adminOverview(),
        trackdockApi.adminListOrgs(),
        trackdockApi.adminListUsers(),
        trackdockApi.adminGetSettings(),
      ]);
      setOverview(ov);
      setOrgs(orgRes.orgs);
      setUsers(userRes.users);
      setSettings(cfg);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load admin console');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const openEditOrg = (row: AdminOrgSummaryDto) => {
    setEditingOrg(row);
    setEditPlan(row.org.plan || 'self_hosted');
    setEditStatus(row.org.status === 'suspended' ? 'suspended' : 'active');
    setEditLimit(
      row.org.monthly_event_limit != null ? String(row.org.monthly_event_limit) : '',
    );
    setEditRetention(
      row.org.retention_days != null ? String(row.org.retention_days) : '',
    );
  };

  const handleSaveOrg = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingOrg) return;
    const parsedLimit = editLimit.trim() === '' ? null : Number(editLimit.trim());
    if (parsedLimit !== null && (!Number.isInteger(parsedLimit) || parsedLimit <= 0)) {
      toast.error(t('admin.invalidLimit'));
      return;
    }
    const parsedRetention =
      editRetention.trim() === '' ? null : Number(editRetention.trim());
    if (
      parsedRetention !== null &&
      (!Number.isInteger(parsedRetention) || parsedRetention < 7 || parsedRetention > 3650)
    ) {
      toast.error(t('admin.invalidRetention'));
      return;
    }
    setSavingOrg(true);
    try {
      await trackdockApi.adminUpdateOrg(editingOrg.org.id, {
        plan: editPlan,
        status: editStatus,
        monthly_event_limit: parsedLimit,
        retention_days: parsedRetention,
      });
      toast.success(t('admin.orgUpdated'));
      setEditingOrg(null);
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update organization');
    } finally {
      setSavingOrg(false);
    }
  };

  const handleToggleOrgStatus = async (row: AdminOrgSummaryDto) => {
    const next = row.org.status === 'suspended' ? 'active' : 'suspended';
    try {
      await trackdockApi.adminUpdateOrg(row.org.id, { status: next });
      toast.success(t('admin.orgUpdated'));
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update status');
    }
  };

  const handleDeleteOrg = async (orgId: string) => {
    try {
      await trackdockApi.adminDeleteOrg(orgId);
      toast.success(t('admin.orgDeleted'));
      await loadAll();
      await onAuthChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete organization');
    }
  };

  const handleToggleUserAdmin = async (row: AdminUserSummaryDto) => {
    try {
      await trackdockApi.adminUpdateUser(row.user.id, {
        is_instance_admin: !row.user.is_instance_admin,
      });
      toast.success(t('admin.userUpdated'));
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update user');
    }
  };

  const handleToggleUserDisabled = async (row: AdminUserSummaryDto) => {
    const isDisabled = row.user.disabled_at_ms != null;
    try {
      await trackdockApi.adminUpdateUser(row.user.id, { disabled: !isDisabled });
      toast.success(t('admin.userUpdated'));
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update user');
    }
  };

  const handleDeleteUser = async (userId: string) => {
    try {
      await trackdockApi.adminDeleteUser(userId);
      toast.success(t('admin.userDeleted'));
      await loadAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to delete user');
    }
  };

  const handleUpdateSetting = async (patch: {
    allow_registration?: boolean;
    allow_invitation?: boolean;
  }) => {
    setSavingSettings(true);
    try {
      const updated = await trackdockApi.adminUpdateSettings(patch);
      setSettings(updated);
      toast.success(t('admin.settingsSaved'));
      await onAuthChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update settings');
    } finally {
      setSavingSettings(false);
    }
  };

  const filteredOrgs = useMemo(() => {
    const q = orgSearch.trim().toLowerCase();
    if (!q) return orgs;
    return orgs.filter(
      (r) =>
        r.org.name.toLowerCase().includes(q) ||
        r.org.slug.toLowerCase().includes(q) ||
        r.org.plan.toLowerCase().includes(q),
    );
  }, [orgs, orgSearch]);

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase();
    if (!q) return users;
    return users.filter(
      (r) =>
        r.user.name.toLowerCase().includes(q) ||
        r.user.email.toLowerCase().includes(q) ||
        r.orgs.some((o) => o.org_name.toLowerCase().includes(q)),
    );
  }, [users, userSearch]);

  const maxTopEvents = useMemo(
    () => Math.max(1, ...(overview?.top_orgs.map((o) => o.events_30d) ?? [1])),
    [overview],
  );

  const orgColumns: TableColumn<AdminOrgSummaryDto>[] = [
    {
      key: 'org',
      header: t('admin.col.organization'),
      cell: (row) => (
        <div className="min-w-0">
          <div className="truncate font-medium text-foreground">{row.org.name}</div>
          <div className="truncate font-mono text-[11px] text-muted-foreground">
            /{row.org.slug} · {formatDate(row.org.created_at_ms)}
          </div>
        </div>
      ),
    },
    {
      key: 'plan',
      header: t('admin.col.plan'),
      cell: (row) => (
        <AnimatedBadge status="info" size="sm" showIcon={false}>
          {row.org.plan}
        </AnimatedBadge>
      ),
    },
    {
      key: 'status',
      header: t('admin.col.status'),
      cell: (row) => (
        <AnimatedBadge
          status={row.org.status === 'suspended' ? 'danger' : 'success'}
          size="sm"
          showIcon={false}
        >
          {row.org.status === 'suspended' ? t('admin.status.suspended') : t('admin.status.active')}
        </AnimatedBadge>
      ),
    },
    {
      key: 'counts',
      header: t('admin.col.resources'),
      cell: (row) => (
        <span className="font-mono text-xs text-muted-foreground">
          {row.project_count}p · {row.member_count}m
        </span>
      ),
    },
    {
      key: 'usage',
      header: t('admin.col.usage30d'),
      cell: (row) => {
        const limit = row.org.monthly_event_limit;
        const pct = limit && limit > 0 ? Math.min(100, Math.round((row.events_30d / limit) * 100)) : null;
        return (
          <div className="min-w-[140px] space-y-1">
            <div className="flex items-center justify-between gap-2 font-mono text-xs">
              <span className="text-foreground">{formatCompact(row.events_30d)}</span>
              <span className="text-[11px] text-muted-foreground">
                {limit ? `/ ${formatCompact(limit)}` : t('admin.unlimited')}
              </span>
            </div>
            {pct !== null && (
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={`h-full rounded-full ${pct >= 100 ? 'bg-rose-500' : pct >= 80 ? 'bg-amber-500' : 'bg-emerald-500'}`}
                  style={{ width: `${pct}%` }}
                />
              </div>
            )}
          </div>
        );
      },
    },
    {
      key: 'actions',
      header: t('admin.col.actions'),
      align: 'right',
      cell: (row) => (
        <div className="flex items-center justify-end gap-1.5">
          <Button size="sm" variant="outline" onClick={() => openEditOrg(row)}>
            <SlidersHorizontal className="size-3.5" />
            {t('admin.editQuota')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void handleToggleOrgStatus(row)}
          >
            {row.org.status === 'suspended' ? t('admin.activate') : t('admin.suspend')}
          </Button>
          <DeleteButton
            onDelete={() => handleDeleteOrg(row.org.id)}
            labels={{ delete: t('common.delete'), confirm: t('common.confirm') }}
          />
        </div>
      ),
    },
  ];

  const userColumns: TableColumn<AdminUserSummaryDto>[] = [
    {
      key: 'user',
      header: t('admin.col.user'),
      cell: (row) => (
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 truncate font-medium text-foreground">
            <span className="truncate">{row.user.name}</span>
            {row.user.id === currentUser.id && (
              <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                {t('admin.you')}
              </AnimatedBadge>
            )}
          </div>
          <div className="truncate font-mono text-[11px] text-muted-foreground">
            {row.user.email} · {formatDate(row.user.created_at_ms)}
          </div>
        </div>
      ),
    },
    {
      key: 'role',
      header: t('admin.col.instanceRole'),
      cell: (row) => (
        <AnimatedBadge
          status={row.user.is_instance_admin ? 'success' : 'neutral'}
          size="sm"
          showIcon={false}
        >
          {row.user.is_instance_admin ? t('admin.role.admin') : t('admin.role.user')}
        </AnimatedBadge>
      ),
    },
    {
      key: 'status',
      header: t('admin.col.status'),
      cell: (row) => (
        <AnimatedBadge
          status={row.user.disabled_at_ms != null ? 'danger' : 'success'}
          size="sm"
          showIcon={false}
        >
          {row.user.disabled_at_ms != null ? t('admin.status.disabled') : t('admin.status.active')}
        </AnimatedBadge>
      ),
    },
    {
      key: 'orgs',
      header: t('admin.col.organizations'),
      cell: (row) => (
        <div className="flex flex-wrap gap-1">
          {row.orgs.length === 0 ? (
            <span className="text-xs text-muted-foreground">—</span>
          ) : (
            row.orgs.slice(0, 3).map((o) => (
              <span
                key={o.org_id}
                className="inline-flex items-center rounded-md border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
              >
                {o.org_name} ({o.role})
              </span>
            ))
          )}
          {row.orgs.length > 3 && (
            <span className="font-mono text-[10px] text-muted-foreground">
              +{row.orgs.length - 3}
            </span>
          )}
        </div>
      ),
    },
    {
      key: 'actions',
      header: t('admin.col.actions'),
      align: 'right',
      cell: (row) => {
        const isSelf = row.user.id === currentUser.id;
        const isDisabled = row.user.disabled_at_ms != null;
        return (
          <div className="flex items-center justify-end gap-1.5">
            <Button
              size="sm"
              variant="outline"
              disabled={isSelf}
              onClick={() => void handleToggleUserAdmin(row)}
            >
              {row.user.is_instance_admin ? t('admin.revokeAdmin') : t('admin.grantAdmin')}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={isSelf}
              onClick={() => void handleToggleUserDisabled(row)}
            >
              {isDisabled ? t('admin.enableUser') : t('admin.disableUser')}
            </Button>
            {!isSelf && (
              <DeleteButton
                onDelete={() => handleDeleteUser(row.user.id)}
                labels={{ delete: t('common.delete'), confirm: t('common.confirm') }}
              />
            )}
          </div>
        );
      },
    },
  ];

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="sticky top-0 z-20 border-b border-border/70 bg-background/85 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-5 py-3">
          <div className="flex items-center gap-3">
            <TrackdockLogo className="size-7 shrink-0" />
            <div className="flex items-center gap-2">
              <h1 className="text-sm font-semibold tracking-tight">
                {t('admin.title')}
              </h1>
              <AnimatedBadge status="success" size="sm" showIcon={false}>
                <ShieldCheck className="mr-1 size-3" />
                {t('admin.superAdminBadge')}
              </AnimatedBadge>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" onClick={onBackToWorkspace}>
              <ArrowLeft className="size-3.5" />
              {t('admin.backToWorkspace')}
            </Button>
            <RefreshButton onRefresh={() => loadAll()} />
            <LanguageSwitcher compact align="end" />
            <ThemeToggle variant="circle-blur" />
            <Button
              size="sm"
              variant="ghost"
              className="h-8 w-8 p-0 text-muted-foreground"
              onClick={onSignOut}
              title={t('common.signOut')}
            >
              <LogOut className="size-3.5" />
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-6 px-5 py-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">{t('admin.subtitle')}</p>
          <Tabs
            value={tab}
            onValueChange={(v) => setTab(v as AdminTab)}
            variant="segment"
          >
            <TabsList>
              <TabsTrigger value="overview">{t('admin.tab.overview')}</TabsTrigger>
              <TabsTrigger value="orgs">
                {t('admin.tab.orgs')} ({orgs.length})
              </TabsTrigger>
              <TabsTrigger value="users">
                {t('admin.tab.users')} ({users.length})
              </TabsTrigger>
              <TabsTrigger value="settings">{t('admin.tab.settings')}</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        {loading && !overview ? (
          <div className="py-16 text-center text-xs text-muted-foreground">
            {t('common.loading')}
          </div>
        ) : (
          <>
            {tab === 'overview' && overview && (
              <div className="space-y-6">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  <Card>
                    <CardHeader className="pb-2">
                      <CardDescription className="flex items-center gap-1.5 text-xs">
                        <Building2 className="size-3.5 text-emerald-500" />
                        {t('admin.kpi.orgs')}
                      </CardDescription>
                      <CardTitle className="font-mono text-2xl">
                        {overview.stats.total_orgs}
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="pt-0 font-mono text-[11px] text-muted-foreground">
                      {overview.stats.active_orgs} {t('admin.status.active')} ·{' '}
                      {overview.stats.suspended_orgs} {t('admin.status.suspended')}
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader className="pb-2">
                      <CardDescription className="flex items-center gap-1.5 text-xs">
                        <FolderKanban className="size-3.5 text-blue-500" />
                        {t('admin.kpi.projects')}
                      </CardDescription>
                      <CardTitle className="font-mono text-2xl">
                        {overview.stats.total_projects}
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="pt-0 font-mono text-[11px] text-muted-foreground">
                      v{overview.version} · {resolveTopologyTier(overview.topology)}
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader className="pb-2">
                      <CardDescription className="flex items-center gap-1.5 text-xs">
                        <Users className="size-3.5 text-violet-500" />
                        {t('admin.kpi.users')}
                      </CardDescription>
                      <CardTitle className="font-mono text-2xl">
                        {overview.stats.total_users}
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="pt-0 font-mono text-[11px] text-muted-foreground">
                      {overview.stats.active_admins} {t('admin.role.admin')} ·{' '}
                      {overview.stats.disabled_users} {t('admin.status.disabled')}
                    </CardContent>
                  </Card>

                  <Card>
                    <CardHeader className="pb-2">
                      <CardDescription className="flex items-center gap-1.5 text-xs">
                        <Activity className="size-3.5 text-amber-500" />
                        {t('admin.kpi.events30d')}
                      </CardDescription>
                      <CardTitle className="font-mono text-2xl">
                        {formatCompact(overview.stats.total_events_30d)}
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="pt-0 font-mono text-[11px] text-muted-foreground">
                      24h: {formatCompact(overview.stats.total_events_24h)}
                    </CardContent>
                  </Card>
                </div>

                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2 text-sm">
                      <Server className="size-4 text-emerald-500" />
                      {t('admin.topologyTitle')}
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                      {[
                        ['Tier', resolveTopologyTier(overview.topology)],
                        ['Metadata', overview.topology.meta],
                        ['Events', overview.topology.events],
                        ['Queue', overview.topology.queue],
                        ['Realtime', overview.topology.realtime],
                        ['Cache', overview.topology.cache],
                      ].map(([label, value]) => (
                        <div
                          key={label}
                          className="rounded-xl border border-border/70 bg-muted/25 px-3 py-2"
                        >
                          <div className="text-[10px] uppercase tracking-wider text-muted-foreground">
                            {label}
                          </div>
                          <div className="mt-0.5 truncate font-mono text-xs font-medium text-foreground">
                            {value}
                          </div>
                        </div>
                      ))}
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle className="text-sm">{t('admin.topOrgsTitle')}</CardTitle>
                    <CardDescription className="text-xs">
                      {t('admin.topOrgsDesc')}
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {overview.top_orgs.length === 0 ? (
                      <p className="text-xs text-muted-foreground">{t('common.noData')}</p>
                    ) : (
                      overview.top_orgs.map((item) => {
                        const width = Math.max(
                          2,
                          Math.round((item.events_30d / maxTopEvents) * 100),
                        );
                        return (
                          <div key={item.org.id} className="space-y-1.5">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <div className="flex items-center gap-2">
                                <span className="font-medium text-foreground">
                                  {item.org.name}
                                </span>
                                <AnimatedBadge status="info" size="sm" showIcon={false}>
                                  {item.org.plan}
                                </AnimatedBadge>
                                {item.org.status === 'suspended' && (
                                  <AnimatedBadge status="danger" size="sm" showIcon={false}>
                                    {t('admin.status.suspended')}
                                  </AnimatedBadge>
                                )}
                              </div>
                              <div className="font-mono text-[11px] text-muted-foreground">
                                <span className="font-medium text-foreground">
                                  {formatCompact(item.events_30d)}
                                </span>{' '}
                                / 30d · 24h {formatCompact(item.events_24h)}
                                {item.org.monthly_event_limit
                                  ? ` · cap ${formatCompact(item.org.monthly_event_limit)}`
                                  : ''}
                              </div>
                            </div>
                            <div className="h-2 w-full overflow-hidden rounded-full bg-muted/60">
                              <div
                                className="h-full rounded-full bg-emerald-500/80 transition-all"
                                style={{ width: `${width}%` }}
                              />
                            </div>
                          </div>
                        );
                      })
                    )}
                  </CardContent>
                </Card>
              </div>
            )}

            {tab === 'orgs' && (
              <Card>
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
                  <div>
                    <CardTitle className="text-sm">{t('admin.orgsTitle')}</CardTitle>
                    <CardDescription className="text-xs">
                      {t('admin.orgsDesc')}
                    </CardDescription>
                  </div>
                  <div className="w-64">
                    <Input
                      value={orgSearch}
                      onChange={setOrgSearch}
                      leftIcon={<Search />}
                      placeholder={t('admin.searchOrgs')}
                    />
                  </div>
                </CardHeader>
                <CardContent>
                  <Table
                    columns={orgColumns}
                    data={filteredOrgs}
                    getRowId={(r) => r.org.id}
                  />
                </CardContent>
              </Card>
            )}

            {tab === 'users' && (
              <Card>
                <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
                  <div>
                    <CardTitle className="text-sm">{t('admin.usersTitle')}</CardTitle>
                    <CardDescription className="text-xs">
                      {t('admin.usersDesc')}
                    </CardDescription>
                  </div>
                  <div className="w-64">
                    <Input
                      value={userSearch}
                      onChange={setUserSearch}
                      leftIcon={<Search />}
                      placeholder={t('admin.searchUsers')}
                    />
                  </div>
                </CardHeader>
                <CardContent>
                  <Table
                    columns={userColumns}
                    data={filteredUsers}
                    getRowId={(r) => r.user.id}
                  />
                </CardContent>
              </Card>
            )}

            {tab === 'settings' && settings && (
              <Card>
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-sm">
                    <Settings2 className="size-4 text-emerald-500" />
                    {t('admin.settingsTitle')}
                  </CardTitle>
                  <CardDescription className="text-xs">
                    {t('admin.settingsDesc')}
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="flex items-center justify-between gap-4 rounded-xl border border-border/70 bg-muted/20 p-4">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 text-xs font-medium">
                        <span>{t('admin.setting.registrationTitle')}</span>
                        <AnimatedBadge
                          status={settings.allow_registration_overridden ? 'info' : 'neutral'}
                          size="sm"
                          showIcon={false}
                        >
                          {settings.allow_registration_overridden
                            ? t('admin.setting.dbOverride')
                            : t('admin.setting.envDefault')}
                        </AnimatedBadge>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {t('admin.setting.registrationDesc')}
                      </p>
                    </div>
                    <Switch
                      checked={settings.allow_registration}
                      disabled={savingSettings}
                      onCheckedChange={(checked) =>
                        void handleUpdateSetting({ allow_registration: checked })
                      }
                      ariaLabel={t('admin.setting.registrationTitle')}
                    />
                  </div>

                  <div className="flex items-center justify-between gap-4 rounded-xl border border-border/70 bg-muted/20 p-4">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 text-xs font-medium">
                        <span>{t('admin.setting.invitationTitle')}</span>
                        <AnimatedBadge
                          status={settings.allow_invitation_overridden ? 'info' : 'neutral'}
                          size="sm"
                          showIcon={false}
                        >
                          {settings.allow_invitation_overridden
                            ? t('admin.setting.dbOverride')
                            : t('admin.setting.envDefault')}
                        </AnimatedBadge>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {t('admin.setting.invitationDesc')}
                      </p>
                    </div>
                    <Switch
                      checked={settings.allow_invitation}
                      disabled={savingSettings}
                      onCheckedChange={(checked) =>
                        void handleUpdateSetting({ allow_invitation: checked })
                      }
                      ariaLabel={t('admin.setting.invitationTitle')}
                    />
                  </div>
                </CardContent>
              </Card>
            )}
          </>
        )}
      </main>

      <CenterMorphModal
        open={editingOrg !== null}
        onOpenChange={(open) => {
          if (!open) setEditingOrg(null);
        }}
      >
        <CenterMorphModalContent
          ariaLabel={t('admin.editQuotaModalTitle')}
          closeButtonLabel={t('common.close')}
          className="w-full max-w-md rounded-2xl border border-border bg-card p-6 text-card-foreground shadow-xl"
        >
          <div className="space-y-4">
            <div className="flex items-start gap-3 border-b border-border/70 pb-3.5 pr-8">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/50 text-foreground">
                <Building2 className="size-4" />
              </div>
              <div className="min-w-0">
                <h2 className="text-sm font-semibold tracking-tight">
                  {t('admin.editQuotaModalTitle')}
                </h2>
                <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                  {editingOrg?.org.name} (/{editingOrg?.org.slug})
                </p>
              </div>
            </div>

            <form onSubmit={(e) => void handleSaveOrg(e)} className="space-y-4">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-muted-foreground">
                  {t('admin.col.plan')}
                </label>
                <BeSelect
                  value={editPlan}
                  onValueChange={setEditPlan}
                  options={PLAN_OPTIONS}
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-muted-foreground">
                  {t('admin.col.status')}
                </label>
                <BeSelect
                  value={editStatus}
                  onValueChange={(v) => setEditStatus(v as 'active' | 'suspended')}
                  options={[
                    { value: 'active', label: t('admin.status.active') },
                    { value: 'suspended', label: t('admin.status.suspended') },
                  ]}
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-muted-foreground">
                  {t('admin.monthlyLimitLabel')}
                </label>
                <Input
                  type="number"
                  min={1}
                  value={editLimit}
                  onChange={setEditLimit}
                  placeholder={t('admin.unlimitedPlaceholder')}
                />
              </div>

              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-muted-foreground">
                  {t('admin.retentionLabel')}
                </label>
                <Input
                  type="number"
                  min={7}
                  max={3650}
                  value={editRetention}
                  onChange={setEditRetention}
                  placeholder={t('admin.defaultRetentionPlaceholder')}
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <CenterMorphModalClose>
                  <Button type="button" variant="outline" size="sm">
                    {t('common.cancel')}
                  </Button>
                </CenterMorphModalClose>
                <Button type="submit" variant="primary" size="sm" disabled={savingOrg}>
                  {savingOrg ? t('common.saving') : t('common.save')}
                </Button>
              </div>
            </form>
          </div>
        </CenterMorphModalContent>
      </CenterMorphModal>
    </div>
  );
}
