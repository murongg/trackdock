import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  Building2,
  Plus,
  Search,
  ShieldCheck,
  UserPlus,
  Users,
} from 'lucide-react';
import { ProjectTypeIcon } from '@/components/analytics-icons';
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
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/motion/card';
import { CopyButton } from '@/components/motion/copy-button';
import { DeleteButton } from '@/components/motion/delete-button';
import { Input } from '@/components/motion/input';
import { Table } from '@/components/motion/table';
import type { TableColumn } from '@/components/motion/table/types';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { BeSelect, PageStickyHeader, SidebarToggle } from '@/components/openpanel-layout';
import {
  trackdockApi,
  type AuthStatusDto,
  type OrgInviteDto,
  type OrgMemberDto,
  type OrgMembershipDto,
  type OrgRole,
  type ProjectDto,
  type ProjectType,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';

// ---------------------------------------------------------------------------
// 1. Organization Projects Grid (`/$orgSlug`) — 1:1 OpenPanel Projects Overview
// ---------------------------------------------------------------------------

interface OrgProjectsPageProps {
  org: OrgMembershipDto | null;
  projects: ProjectDto[];
  canManageOrg: boolean;
  onOpenProject: (projectSlug: string) => void;
  onCreateProject: () => void;
}

export function OrgProjectsPage({
  org,
  projects,
  canManageOrg,
  onOpenProject,
  onCreateProject,
}: OrgProjectsPageProps) {
  const t = useT();
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | ProjectType>('all');

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return projects.filter((p) => {
      if (typeFilter !== 'all' && (p.project_type ?? 'web') !== typeFilter) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.slug.toLowerCase().includes(q) ||
        p.domain.toLowerCase().includes(q) ||
        (p.default_client_id ?? '').toLowerCase().includes(q) ||
        (p.sdk_client_id ?? '').toLowerCase().includes(q)
      );
    });
  }, [projects, search, typeFilter]);

  const projectTypeLabel = (kind?: ProjectType) =>
    kind === 'app'
      ? t('projectType.app')
      : kind === 'backend'
        ? t('projectType.backend')
        : t('projectType.web');

  return (
    <div className="min-h-full">
      <PageStickyHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <SidebarToggle />
            <h1 className="text-sm font-semibold tracking-tight">
              {t('org.projectsTitle', { orgName: org?.org.name ?? 'Workspace' })}
            </h1>
            {org && (
              <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                {org.role}
              </AnimatedBadge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {projects.length > 1 && (
              <Tabs
                value={typeFilter}
                onValueChange={(v) => setTypeFilter(v as 'all' | ProjectType)}
                variant="segment"
              >
                <TabsList>
                  <TabsTrigger value="all">{t('projectType.all')}</TabsTrigger>
                  <TabsTrigger value="web">{t('projectType.web')}</TabsTrigger>
                  <TabsTrigger value="app">{t('projectType.app')}</TabsTrigger>
                  <TabsTrigger value="backend">{t('projectType.backend')}</TabsTrigger>
                </TabsList>
              </Tabs>
            )}
            {projects.length > 2 && (
              <div className="w-52">
                <Input
                  value={search}
                  onChange={setSearch}
                  leftIcon={<Search className="size-3.5" />}
                  placeholder={t('org.filterProjects')}
                />
              </div>
            )}
            {canManageOrg && (
              <Button size="sm" variant="primary" onClick={onCreateProject}>
                <Plus className="size-3.5" />
                {t('org.newProject')}
              </Button>
            )}
          </div>
        </div>
      </PageStickyHeader>

      <div className="p-5">
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((project) => (
            <Card
              key={project.id}
              interactive
              size="compact"
              onClick={() => onOpenProject(project.slug)}
              className="group rounded-lg border-border/80 bg-card shadow-none hover:border-blue-500/50"
            >
              <CardHeader className="pb-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border/80 bg-muted/40 text-foreground">
                      <ProjectTypeIcon type={project.project_type} className="size-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <CardTitle className="truncate text-sm">{project.name}</CardTitle>
                        <AnimatedBadge
                          status={
                            project.project_type === 'backend'
                              ? 'info'
                              : project.project_type === 'app'
                                ? 'success'
                                : 'neutral'
                          }
                          size="sm"
                          showIcon={false}
                        >
                          {projectTypeLabel(project.project_type)}
                        </AnimatedBadge>
                      </div>
                      <CardDescription className="flex items-center gap-1 truncate font-mono text-[11px]">
                        <ProjectTypeIcon type={project.project_type} className="size-3 shrink-0 opacity-60" />
                        {project.domain || t('org.noDomain')}
                      </CardDescription>
                    </div>
                  </div>
                  <ArrowUpRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-foreground" />
                </div>
              </CardHeader>
              <CardContent className="flex items-center justify-between gap-2 pt-2 text-[11px] text-muted-foreground">
                <span className="truncate font-mono">
                  /{org?.org.slug ?? 'org'}/{project.slug}
                </span>
                <div
                  className="flex items-center gap-1.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                    {project.retention_days}d
                  </AnimatedBadge>
                  {project.sdk_client_id && (
                    <CopyButton value={project.sdk_client_id} />
                  )}
                </div>
              </CardContent>
            </Card>
          ))}

          {canManageOrg && (
            <button
              type="button"
              onClick={onCreateProject}
              className="flex min-h-[124px] cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border/90 bg-muted/15 p-4 text-xs text-muted-foreground transition-colors hover:border-blue-500/60 hover:bg-muted/30 hover:text-foreground"
            >
              <div className="flex size-8 items-center justify-center rounded-md border border-border bg-card">
                <Plus className="size-4" />
              </div>
              <span className="font-medium">{t('nav.createNewProject')}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 2. Organization Members & Invitations (`/$orgSlug/members`)
// ---------------------------------------------------------------------------

interface OrgMembersPageProps {
  org: OrgMembershipDto | null;
  authStatus: AuthStatusDto | null;
  canManageOrg: boolean;
  refreshTick: number;
  onInviteMember: () => void;
  onEnableAuth: () => void;
  onRefreshOrgs: () => Promise<void>;
}

export function OrgMembersPage({
  org,
  authStatus,
  canManageOrg,
  refreshTick,
  onInviteMember,
  onEnableAuth,
  onRefreshOrgs,
}: OrgMembersPageProps) {
  const t = useT();
  const [members, setMembers] = useState<OrgMemberDto[]>([]);
  const [invites, setInvites] = useState<OrgInviteDto[]>([]);
  const [error, setError] = useState('');

  const isOwner = org?.role === 'owner';
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';

  const load = useCallback(async () => {
    if (!org || !authStatus?.authenticated) {
      setMembers([]);
      setInvites([]);
      return;
    }
    try {
      setError('');
      const mRes = await trackdockApi.listOrgMembers(org.org.id);
      setMembers(mRes.members);
      if (canManageOrg) {
        const iRes = await trackdockApi.listOrgInvites(org.org.id);
        setInvites(iRes.invites);
      } else {
        setInvites([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load members');
    }
  }, [org, authStatus?.authenticated, canManageOrg]);

  useEffect(() => {
    void load();
  }, [load, refreshTick]);

  const columns: TableColumn<OrgMemberDto>[] = [
    {
      key: 'name',
      header: 'Member',
      cell: (m) => (
        <div>
          <div className="text-xs font-medium">{m.name}</div>
          <div className="font-mono text-[11px] text-muted-foreground">{m.email}</div>
        </div>
      ),
    },
    {
      key: 'role',
      header: 'Role',
      cell: (m) => {
        const editable =
          org &&
          canManageOrg &&
          (isOwner || m.role !== 'owner') &&
          m.user_id !== authStatus?.user?.id;
        if (!editable) {
          return (
            <AnimatedBadge
              status={m.role === 'owner' ? 'info' : m.role === 'admin' ? 'success' : 'neutral'}
              size="sm"
              showIcon={false}
            >
              {m.role}
            </AnimatedBadge>
          );
        }
        return (
          <BeSelect
            value={m.role}
            onValueChange={async (v) => {
              if (!org) return;
              try {
                setError('');
                await trackdockApi.updateOrgMemberRole(org.org.id, m.user_id, v as OrgRole);
                toast.success(`Updated ${m.email} role to ${v}`);
                await load();
              } catch (err) {
                const msg = err instanceof Error ? err.message : 'Failed to update role';
                setError(msg);
                toast.error(msg);
              }
            }}
            className="w-28"
            triggerClassName="h-7 text-xs"
            options={[
              ...(isOwner ? [{ value: 'owner', label: 'owner' }] : []),
              { value: 'admin', label: 'admin' },
              { value: 'write', label: 'write' },
              { value: 'read', label: 'read' },
            ]}
          />
        );
      },
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      cell: (m) => {
        const canRemove =
          org &&
          (m.user_id === authStatus?.user?.id || (canManageOrg && (isOwner || m.role !== 'owner')));
        if (!canRemove) return null;
        return (
          <DeleteButton
            onDelete={async () => {
              if (!org) return;
              try {
                setError('');
                const leavingSelf = m.user_id === authStatus?.user?.id;
                await trackdockApi.removeOrgMember(org.org.id, m.user_id);
                toast.success(
                  leavingSelf
                    ? `Left ${org.org.name}`
                    : `Removed ${m.email}`,
                );
                await onRefreshOrgs();
                if (!leavingSelf) {
                  await load();
                }
              } catch (err) {
                const msg = err instanceof Error ? err.message : 'Failed to remove member';
                setError(msg);
                toast.error(msg);
              }
            }}
            labels={{
              delete: m.user_id === authStatus?.user?.id ? t('org.leave') : t('org.remove'),
              confirm: t('common.confirm'),
            }}
          />
        );
      },
    },
  ];

  return (
    <div className="min-h-full">
      <PageStickyHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <SidebarToggle />
            <h1 className="text-sm font-semibold tracking-tight">
              {t('org.membersTitle', { orgName: org?.org.name ?? 'Organization' })}
            </h1>
          </div>
          {canManageOrg && authStatus?.authenticated && (
            <Button size="sm" variant="primary" onClick={onInviteMember}>
              <UserPlus className="size-3.5" />
              {t('org.inviteUser')}
            </Button>
          )}
        </div>
      </PageStickyHeader>

      <div className="space-y-5 p-5">
        {!authStatus?.authenticated ? (
          <Alert variant="info">
            <AlertIcon />
            <AlertContent>
              <AlertTitle className="text-xs">{t('org.authNotEnabledTitle')}</AlertTitle>
              <AlertDescription className="mt-1 space-y-2 text-xs">
                <p>{t('org.authNotEnabledDesc')}</p>
                <Button size="sm" variant="primary" onClick={onEnableAuth}>
                  <ShieldCheck className="size-3.5" />
                  {t('auth.submit.firstSetup')}
                </Button>
              </AlertDescription>
            </AlertContent>
          </Alert>
        ) : (
          <>
            {error && (
              <Alert variant="destructive">
                <AlertIcon />
                <AlertContent>
                  <AlertTitle className="text-xs">{t('common.error')}</AlertTitle>
                  <AlertDescription className="text-xs">{error}</AlertDescription>
                </AlertContent>
              </Alert>
            )}

            <Card size="compact">
              <CardHeader>
                <CardTitle className="flex items-center gap-2 text-sm">
                  <Users className="size-4 text-muted-foreground" />
                  {t('org.membersCardTitle', { count: members.length })}
                </CardTitle>
                <CardDescription>
                  {t('org.membersCardDesc')}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Table data={members} columns={columns} getRowId={(m) => m.user_id} />
              </CardContent>
            </Card>

            {canManageOrg && org && (
              <Card size="compact">
                <CardHeader>
                  <CardTitle className="flex items-center gap-2 text-sm">
                    <UserPlus className="size-4 text-muted-foreground" />
                    {t('org.pendingInvitesTitle', { count: invites.length })}
                  </CardTitle>
                  <CardDescription>{t('org.pendingInvitesDesc')}</CardDescription>
                </CardHeader>
                <CardContent className="space-y-2 text-xs">
                  {invites.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border py-6 text-center text-muted-foreground">
                      {t('org.noPendingInvites')}
                    </div>
                  ) : (
                    invites.map((inv) => {
                      const url = `${origin}/invite/${inv.token}`;
                      return (
                        <div
                          key={inv.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="font-medium">{inv.email}</span>
                              <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                                {inv.role}
                              </AnimatedBadge>
                            </div>
                            <div className="truncate font-mono text-[10px] text-muted-foreground">
                              {url}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <CopyButton value={url} />
                            <DeleteButton
                              onDelete={async () => {
                                try {
                                  await trackdockApi.deleteOrgInvite(org.org.id, inv.id);
                                  toast.success(`Revoked invite for ${inv.email}`);
                                  await load();
                                } catch (err) {
                                  toast.error(err instanceof Error ? err.message : 'Failed to revoke invite');
                                }
                              }}
                              labels={{ delete: t('org.revoke'), confirm: t('common.confirm') }}
                            />
                          </div>
                        </div>
                      );
                    })
                  )}
                </CardContent>
              </Card>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. Organization Settings (`/$orgSlug/settings`)
// ---------------------------------------------------------------------------

interface OrgSettingsPageProps {
  org: OrgMembershipDto | null;
  orgsCount: number;
  authenticated: boolean;
  canManageOrg: boolean;
  onRefreshOrgs: (preferOrgId?: string) => Promise<void>;
  onCreateOrg: () => void;
}

export function OrgSettingsPage({
  org,
  orgsCount,
  authenticated,
  canManageOrg,
  onRefreshOrgs,
  onCreateOrg,
}: OrgSettingsPageProps) {
  const t = useT();
  const [name, setName] = useState(org?.org.name ?? '');
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setName(org?.org.name ?? '');
  }, [org?.org.name]);

  return (
    <div className="min-h-full">
      <PageStickyHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <SidebarToggle />
            <h1 className="text-sm font-semibold tracking-tight">
              {t('org.settingsTitle', { orgName: org?.org.name ?? 'Organization' })}
            </h1>
          </div>
          <Button size="sm" variant="outline" onClick={onCreateOrg}>
            <Plus className="size-3.5" />
            {t('nav.newOrganization')}
          </Button>
        </div>
      </PageStickyHeader>

      <div className="max-w-2xl space-y-5 p-5">
        {error && (
          <Alert variant="destructive">
            <AlertIcon />
            <AlertContent>
              <AlertTitle className="text-xs">{t('org.updateFailed')}</AlertTitle>
              <AlertDescription className="text-xs">{error}</AlertDescription>
            </AlertContent>
          </Alert>
        )}

        {org && (
          <Card size="compact">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm">
                <Building2 className="size-4 text-muted-foreground" />
                {t('org.profileTitle')}
              </CardTitle>
              <CardDescription className="font-mono text-[11px]">
                slug={org.org.slug} · plan={org.org.plan} · role={org.role}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block text-muted-foreground">{t('org.nameLabel')}</label>
                <div className="flex items-center gap-2">
                  <div className="flex-1">
                    <Input value={name} onChange={setName} placeholder={t('org.nameLabel')} />
                  </div>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!authenticated || !canManageOrg || !name.trim()}
                    onClick={async () => {
                      try {
                        setError('');
                        await trackdockApi.updateOrg(org.org.id, name.trim());
                        setSaved(true);
                        toast.success(`Organization renamed to "${name.trim()}"`);
                        await onRefreshOrgs(org.org.id);
                        setTimeout(() => setSaved(false), 2000);
                      } catch (err) {
                        const msg = err instanceof Error ? err.message : 'Failed to rename';
                        setError(msg);
                        toast.error(msg);
                      }
                    }}
                  >
                    {saved ? t('common.saved') : t('common.save')}
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>
        )}

        {org && authenticated && org.role === 'owner' && orgsCount > 1 && (
          <Card size="compact" className="border-destructive/40">
            <CardHeader>
              <CardTitle className="text-sm text-destructive">{t('settings.dangerZone')}</CardTitle>
              <CardDescription>
                {t('org.deleteOrgDesc')}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <DeleteButton
                onDelete={async () => {
                  try {
                    setError('');
                    await trackdockApi.deleteOrg(org.org.id);
                    toast.success(`Organization "${org.org.name}" deleted`);
                    await onRefreshOrgs();
                  } catch (err) {
                    const msg = err instanceof Error ? err.message : 'Failed to delete organization';
                    setError(msg);
                    toast.error(msg);
                  }
                }}
                labels={{ delete: t('org.deleteOrg'), confirm: t('settings.confirmDeleteProject') }}
              />
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
