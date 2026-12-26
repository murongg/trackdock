import { ProjectTimezone } from '@/lib/timezone';
import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useNavigate,
  useParams,
  useRouterState,
} from '@tanstack/react-router';
import {
  Activity,
  Bell,
  Bot,
  Building2,
  ChartLine,
  ChevronDown,
  DollarSign,
  Filter,
  FolderPlus,
  GanttChart,
  Globe2,
  Layers,
  LayoutList,
  LayoutPanelTop,
  LogOut,
  PlayCircle,
  Plus,
  Repeat,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  UserCircle,
  UserCog,
  UserPlus,
  Users,
  Wallpaper,
} from 'lucide-react';
import {
  AnimatedSidebar,
  AnimatedSidebarContent,
  AnimatedSidebarFooter,
  AnimatedSidebarGroup,
  AnimatedSidebarGroupContent,
  AnimatedSidebarGroupLabel,
  AnimatedSidebarHeader,
  AnimatedSidebarInset,
  AnimatedSidebarMenu,
  AnimatedSidebarMenuItem,
  AnimatedSidebarProvider,
  AnimatedSidebarRail,
} from '@/components/motion/animated-sidebar';
import { AnimatedSidebarMenuButton } from '@/components/motion/animated-sidebar/menu-button';
import { Toaster, toast } from '@/components/motion/animated-toast-stack';
import { Button } from '@/components/motion/button/base';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/motion/dropdown-menu';
import { DateRangePicker } from '@/components/date-range-picker';
import { RefreshButton } from '@/components/motion/refresh-button';
import { ThemeToggle } from '@/components/motion/theme-toggle';
import { PageStickyHeader, SidebarToggle } from '@/components/openpanel-layout';
import { Input } from '@/components/motion/input';
import { LanguageSwitcher } from '@/components/language-switcher';
import { ProjectSelector } from '@/components/project-selector';
import { TrackdockLogo } from '@/components/trackdock-logo';
import {
  CreateOrgModal,
  CreateProjectModal,
  InviteMemberModal,
} from '@/components/workspace-modals';
import {
  setStoredAuthToken,
  trackdockApi,
  type AuthStatusDto,
  type ChartReportDto,
  type DashboardDto,
  type OrgMembershipDto,
  type ProjectDto,
  type TimeBucketKey,
  type TimeRangeKey,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';
import { getAllowedBuckets, getDefaultBucket } from '@/lib/date-range';
import type { OverviewFilterRule } from '@/lib/overview-filters';
import { getProjectProfile } from '@/lib/project-type-profile';
import {
  loadLastToolbarRange,
  loadProjectToolbarPreferences,
  resolveGranularityForRangeChange,
  saveProjectToolbarPreferences,
  type BotFilterMode,
  type ToolbarPreferences,
} from '@/lib/toolbar-preferences';
import type { CustomChartSpec } from '@/pages/custom-analytics-pages';

const EventsPage = lazy(() =>
  import('@/pages/analytics-pages').then((m) => ({ default: m.EventsPage })),
);
const ProfilesPage = lazy(() =>
  import('@/pages/analytics-pages').then((m) => ({ default: m.ProfilesPage })),
);
const AuthPage = lazy(() =>
  import('@/pages/auth-page').then((m) => ({ default: m.AuthPage })),
);
const ChartStudioPage = lazy(() =>
  import('@/pages/custom-analytics-pages').then((m) => ({ default: m.ChartStudioPage })),
);
const DashboardsPage = lazy(() =>
  import('@/pages/custom-analytics-pages').then((m) => ({ default: m.DashboardsPage })),
);
const FunnelsPage = lazy(() =>
  import('@/pages/funnels-page').then((m) => ({ default: m.FunnelsPage })),
);
const GeoPage = lazy(() =>
  import('@/pages/geo-page').then((m) => ({ default: m.GeoPage })),
);
const OrgMembersPage = lazy(() =>
  import('@/pages/org-pages').then((m) => ({ default: m.OrgMembersPage })),
);
const OrgProjectsPage = lazy(() =>
  import('@/pages/org-pages').then((m) => ({ default: m.OrgProjectsPage })),
);
const OrgSettingsPage = lazy(() =>
  import('@/pages/org-pages').then((m) => ({ default: m.OrgSettingsPage })),
);
const OverviewPage = lazy(() =>
  import('@/pages/overview-page').then((m) => ({ default: m.OverviewPage })),
);
const PagesPage = lazy(() =>
  import('@/pages/pages-page').then((m) => ({ default: m.PagesPage })),
);
const AlertsPage = lazy(() =>
  import('@/pages/platform-pages').then((m) => ({ default: m.AlertsPage })),
);
const AdminPage = lazy(() =>
  import('@/pages/admin-page').then((m) => ({ default: m.AdminPage })),
);
const AccountPage = lazy(() =>
  import('@/pages/account-page').then((m) => ({ default: m.AccountPage })),
);
const SettingsPage = lazy(() =>
  import('@/pages/platform-pages').then((m) => ({ default: m.SettingsPage })),
);
const PublicSharePage = lazy(() =>
  import('@/pages/public-share-page').then((m) => ({ default: m.PublicSharePage })),
);
const PublicCounterWidgetPage = lazy(() =>
  import('@/pages/widget-pages').then((m) => ({ default: m.PublicCounterWidgetPage })),
);
const PublicBadgeWidgetPage = lazy(() =>
  import('@/pages/widget-pages').then((m) => ({ default: m.PublicBadgeWidgetPage })),
);
const PublicRealtimeWidgetPage = lazy(() =>
  import('@/pages/widget-pages').then((m) => ({ default: m.PublicRealtimeWidgetPage })),
);
const RealtimePage = lazy(() =>
  import('@/pages/realtime-page').then((m) => ({ default: m.RealtimePage })),
);
const ReplaysPage = lazy(() =>
  import('@/pages/replays-page').then((m) => ({ default: m.ReplaysPage })),
);
const RetentionPage = lazy(() =>
  import('@/pages/retention-page').then((m) => ({ default: m.RetentionPage })),
);
const RevenuePage = lazy(() =>
  import('@/pages/revenue-page').then((m) => ({ default: m.RevenuePage })),
);
const SessionsPage = lazy(() =>
  import('@/pages/sessions-page').then((m) => ({ default: m.SessionsPage })),
);

// ---------------------------------------------------------------------------
// TanStack Query Client & Shared Workspace Context
// ---------------------------------------------------------------------------

function slugifySegment(raw: string, fallback = 'item'): string {
  const out = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return out || fallback;
}

/**
 * Generates a deterministic, unique slug for a dashboard within the active project so duplicate
 * or non-ASCII dashboard names never collide in `?dashboard=<slug>`.
 * Uses the random tail of UUIDv7 (`slice(-6)`) rather than the shared timestamp prefix.
 */
function dashboardSlugFor(dash: DashboardDto, all: DashboardDto[]): string {
  const base = slugifySegment(dash.name, 'dashboard');
  const dupCount = all.filter((d) => slugifySegment(d.name, 'dashboard') === base).length;
  return dupCount > 1 ? `${base}-${dash.id.slice(-6)}` : base;
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

interface WorkspaceContextValue {
  orgId: string;
  orgSlug: string;
  projectId?: string;
  projectSlug?: string;
  clientId: string;
  authStatus: AuthStatusDto | null;
  orgs: OrgMembershipDto[];
  activeOrg: OrgMembershipDto | null;
  projects: ProjectDto[];
  dashboards: DashboardDto[];
  activeDashboardId: string;
  setActiveDashboardId: (id: string) => void;
  range: TimeRangeKey;
  setRange: (r: TimeRangeKey) => void;
  granularity: TimeBucketKey;
  setGranularity: (b: TimeBucketKey) => void;
  filters: OverviewFilterRule[];
  setFilters: (
    next: OverviewFilterRule[] | ((prev: OverviewFilterRule[]) => OverviewFilterRule[]),
  ) => void;
  botFilter: BotFilterMode;
  setBotFilter: (mode: BotFilterMode) => void;
  refreshTick: number;
  bumpRefresh: () => void;
  liveEngine: string;
  topology: Record<string, string>;
  canManageOrg: boolean;
  canWrite: boolean;
  editingChart: {
    chartId: string;
    dashboardId: string;
    spec: CustomChartSpec;
  } | null;
  setEditingChart: (
    val: { chartId: string; dashboardId: string; spec: CustomChartSpec } | null,
  ) => void;
  openCreateProject: () => void;
  openCreateOrg: () => void;
  openInviteMember: () => void;
  openAuth: () => void;
  signOut: () => void;
  refreshProjects: () => Promise<void>;
  refreshAuthAndOrgs: (preferOrgId?: string) => Promise<void>;
  refreshDashboards: () => Promise<void>;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error('useWorkspace must be used inside OrgLayout');
  return ctx;
}

// ---------------------------------------------------------------------------
// Root Route
// ---------------------------------------------------------------------------

function RouteChunkFallback() {
  return (
    <div className="flex min-h-[40vh] w-full items-center justify-center p-6">
      <div className="h-5 w-5 animate-spin rounded-full border-2 border-border border-t-foreground/70" />
    </div>
  );
}

const rootRoute = createRootRoute({
  component: () => (
    <Suspense fallback={<RouteChunkFallback />}>
      <Outlet />
    </Suspense>
  ),
});

// ---------------------------------------------------------------------------
// Index Route (`/`) — Resolves Auth -> Active Org -> First Project
// ---------------------------------------------------------------------------

function IndexRedirectPage() {
  const t = useT();
  const navigate = useNavigate();
  const { data: auth, isLoading, isError, refetch } = useQuery({
    queryKey: ['auth-status'],
    queryFn: () => trackdockApi.authStatus(),
  });
  const [orgName, setOrgName] = useState('');
  const [creatingOrg, setCreatingOrg] = useState(false);

  useEffect(() => {
    if (isLoading || isError || !auth) return;
    const locked = (auth.has_owner || auth.require_auth) && !auth.authenticated;
    if (locked) {
      void navigate({ to: '/login', replace: true });
      return;
    }
    const firstOrg = auth.orgs[0]?.org;
    if (!firstOrg) {
      // Signed-in user with 0 orgs (e.g. after leaving their last org): stay here to create one
      // instead of looping back to `/login`.
      if (!auth.authenticated) {
        void navigate({ to: '/login', replace: true });
      }
      return;
    }
    void trackdockApi
      .listProjects(firstOrg.id)
      .then((res) => {
        const firstProj = res.projects[0];
        if (firstProj) {
          void navigate({
            to: '/$orgSlug/$projectSlug',
            params: { orgSlug: firstOrg.slug, projectSlug: firstProj.slug },
            replace: true,
          });
        } else {
          void navigate({
            to: '/$orgSlug',
            params: { orgSlug: firstOrg.slug },
            replace: true,
          });
        }
      })
      .catch(() => {
        void navigate({ to: '/$orgSlug', params: { orgSlug: firstOrg.slug }, replace: true });
      });
  }, [auth, isLoading, isError, navigate]);

  if (isError) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-background p-6 text-center text-xs">
        <p className="text-rose-400">{t('router.serverUnreachable')}</p>
        <Button size="sm" variant="outline" onClick={() => void refetch()}>
          {t('common.retry')}
        </Button>
      </div>
    );
  }

  if (!isLoading && auth?.authenticated && auth.orgs.length === 0) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
        <div className="w-full max-w-sm space-y-3 rounded-xl border border-border bg-card p-5">
          <div className="text-sm font-semibold">{t('router.createOrgTitle')}</div>
          <p className="text-xs text-muted-foreground">
            {t('router.createOrgDesc')}
          </p>
          <Input value={orgName} onChange={setOrgName} placeholder="Acme Analytics" />
          <Button
            size="sm"
            variant="primary"
            className="w-full"
            disabled={creatingOrg || !orgName.trim()}
            onClick={async () => {
              setCreatingOrg(true);
              try {
                const res = await trackdockApi.createOrg(orgName.trim());
                await refetch();
                await navigate({ to: '/$orgSlug', params: { orgSlug: res.org.slug }, replace: true });
              } catch (err) {
                toast.error(err instanceof Error ? err.message : 'Failed to create organization');
              } finally {
                setCreatingOrg(false);
              }
            }}
          >
            {t('common.create')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background text-xs text-muted-foreground">
      {t('common.loadingWorkspace')}
    </div>
  );
}

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: IndexRedirectPage,
});

function parseAdminTab(raw: unknown): 'overview' | 'orgs' | 'users' | 'settings' {
  return raw === 'orgs' || raw === 'users' || raw === 'settings' ? raw : 'overview';
}

function AdminRedirectRoutePage() {
  const t = useT();
  const navigate = useNavigate();
  const { tab } = adminRoute.useSearch();
  const { data: auth, isLoading } = useQuery({
    queryKey: ['auth-status'],
    queryFn: () => trackdockApi.authStatus(),
  });

  useEffect(() => {
    if (isLoading || !auth) return;
    if (!auth.authenticated || !auth.user) {
      void navigate({ to: '/login', replace: true });
      return;
    }
    if (!auth.user.is_instance_admin) {
      void navigate({ to: '/', replace: true });
      return;
    }
    const targetOrg = auth.orgs[0]?.org;
    if (!targetOrg) {
      void navigate({ to: '/', replace: true });
      return;
    }
    void navigate({
      to: '/$orgSlug/admin',
      params: { orgSlug: targetOrg.slug },
      search: tab && tab !== 'overview' ? { tab } : {},
      replace: true,
    });
  }, [auth, isLoading, navigate, tab]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background text-xs text-muted-foreground">
      {t('common.loadingWorkspace')}
    </div>
  );
}

const adminRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/admin',
  validateSearch: (search: Record<string, unknown>): { tab?: 'overview' | 'orgs' | 'users' | 'settings' } => ({
    tab: typeof search.tab === 'string' ? parseAdminTab(search.tab) : undefined,
  }),
  component: AdminRedirectRoutePage,
});

function AccountRedirectRoutePage() {
  const t = useT();
  const navigate = useNavigate();
  const { data: auth, isLoading } = useQuery({
    queryKey: ['auth-status'],
    queryFn: () => trackdockApi.authStatus(),
  });

  useEffect(() => {
    if (isLoading || !auth) return;
    if (!auth.authenticated || !auth.user) {
      void navigate({ to: '/login', replace: true });
      return;
    }
    const targetOrg = auth.orgs[0]?.org;
    if (!targetOrg) {
      void navigate({ to: '/', replace: true });
      return;
    }
    const hash = window.location.hash || '';
    if (hash) {
      window.location.replace(`/${encodeURIComponent(targetOrg.slug)}/account${hash}`);
      return;
    }
    void navigate({
      to: '/$orgSlug/account',
      params: { orgSlug: targetOrg.slug },
      replace: true,
    });
  }, [auth, isLoading, navigate]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background text-xs text-muted-foreground">
      {t('common.loadingWorkspace')}
    </div>
  );
}

const accountRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/account',
  component: AccountRedirectRoutePage,
});

// ---------------------------------------------------------------------------
// Standalone Public / Auth Routes (`/login`, `/invite/$token`, `/share/$token`)
// ---------------------------------------------------------------------------

function LoginRoutePage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: auth } = useQuery({
    queryKey: ['auth-status'],
    queryFn: () => trackdockApi.authStatus(),
  });
  const locked = Boolean(auth && (auth.has_owner || auth.require_auth) && !auth.authenticated);

  return (
    <AuthPage
      authStatus={auth ?? null}
      canDismiss={!locked}
      onDismiss={() => void navigate({ to: '/' })}
      onAuthenticated={async (joinedOrgId) => {
        await qc.invalidateQueries({ queryKey: ['auth-status'] });
        await qc.invalidateQueries({ queryKey: ['projects'] });
        if (joinedOrgId) {
          const freshAuth = await trackdockApi.authStatus();
          const targetOrg =
            freshAuth.orgs.find((m) => m.org.id === joinedOrgId)?.org ?? freshAuth.orgs[0]?.org;
          if (targetOrg) {
            const projs = await trackdockApi.listProjects(targetOrg.id);
            const first = projs.projects[0];
            if (first) {
              await navigate({
                to: '/$orgSlug/$projectSlug',
                params: { orgSlug: targetOrg.slug, projectSlug: first.slug },
              });
              return;
            }
            await navigate({ to: '/$orgSlug', params: { orgSlug: targetOrg.slug } });
            return;
          }
        }
        await navigate({ to: '/' });
      }}
    />
  );
}

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  component: LoginRoutePage,
});

function InviteRoutePage() {
  const { token } = inviteRoute.useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: auth } = useQuery({
    queryKey: ['auth-status'],
    queryFn: () => trackdockApi.authStatus(),
  });

  return (
    <AuthPage
      authStatus={auth ?? null}
      inviteToken={token}
      onDismiss={() => void navigate({ to: '/' })}
      onAuthenticated={async (joinedOrgId) => {
        await qc.invalidateQueries({ queryKey: ['auth-status'] });
        await qc.invalidateQueries({ queryKey: ['projects'] });
        if (joinedOrgId) {
          const freshAuth = await trackdockApi.authStatus();
          const targetOrg = freshAuth.orgs.find((m) => m.org.id === joinedOrgId)?.org;
          if (targetOrg) {
            await navigate({ to: '/$orgSlug', params: { orgSlug: targetOrg.slug } });
            return;
          }
        }
        await navigate({ to: '/' });
      }}
    />
  );
}

const inviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/invite/$token',
  component: InviteRoutePage,
});

function ShareRoutePage() {
  const { token } = shareRoute.useParams();
  return <PublicSharePage token={token} />;
}

const shareRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/share/$token',
  component: ShareRoutePage,
});

const parseWidgetTheme = (raw: unknown): 'auto' | 'light' | 'dark' =>
  raw === 'light' || raw === 'dark' || raw === 'auto' ? raw : 'auto';
const parseBadgeTheme = (raw: unknown): 'auto' | 'light' | 'dark' | 'accent' =>
  raw === 'light' || raw === 'dark' || raw === 'auto' || raw === 'accent' ? raw : 'dark';
const parseWidgetSurface = (raw: unknown): 'card' | 'transparent' =>
  raw === 'transparent' ? 'transparent' : 'card';
const parseOptionalBool = (raw: unknown): boolean | undefined => {
  if (raw === false || raw === 'false' || raw === '0') return false;
  if (raw === true || raw === 'true' || raw === '1') return true;
  return undefined;
};

const widgetCounterRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/widget/counter',
  validateSearch: (search: Record<string, unknown>) => ({
    shareId: typeof search.shareId === 'string' ? search.shareId : '',
    theme: parseWidgetTheme(search.theme),
    style: (search.style === 'minimal' ? 'minimal' : 'pill') as 'pill' | 'minimal',
    bg: parseWidgetSurface(search.bg),
    color: typeof search.color === 'string' ? search.color : undefined,
    label: typeof search.label === 'string' ? search.label : undefined,
    branding: parseOptionalBool(search.branding),
  }),
  component: function WidgetCounterRouteView() {
    const search = widgetCounterRoute.useSearch();
    return <PublicCounterWidgetPage search={search} />;
  },
});

const widgetBadgeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/widget/badge',
  validateSearch: (search: Record<string, unknown>) => ({
    shareId: typeof search.shareId === 'string' ? search.shareId : '',
    theme: parseBadgeTheme(search.theme),
    color: typeof search.color === 'string' ? search.color : undefined,
    label: typeof search.label === 'string' ? search.label : undefined,
    branding: parseOptionalBool(search.branding),
  }),
  component: function WidgetBadgeRouteView() {
    const search = widgetBadgeRoute.useSearch();
    return <PublicBadgeWidgetPage search={search} />;
  },
});

const widgetRealtimeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/widget/realtime',
  validateSearch: (search: Record<string, unknown>) => ({
    shareId: typeof search.shareId === 'string' ? search.shareId : '',
    theme: parseWidgetTheme(search.theme),
    bg: parseWidgetSurface(search.bg),
    color: typeof search.color === 'string' ? search.color : undefined,
    branding: parseOptionalBool(search.branding),
  }),
  component: function WidgetRealtimeRouteView() {
    const search = widgetRealtimeRoute.useSearch();
    return <PublicRealtimeWidgetPage search={search} />;
  },
});

// ---------------------------------------------------------------------------
// Organization Layout (`/$orgSlug`) — OpenPanel Dual-Scope Sidebar + Modals
// ---------------------------------------------------------------------------

function OrgLayoutShell() {
  const t = useT();
  const { orgSlug: routeOrgParam } = orgRoute.useParams();
  const params = useParams({ strict: false }) as { orgSlug?: string; projectSlug?: string };
  const routeProjectParam = params.projectSlug;
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const locationSearch = useRouterState({
    select: (s) => s.location.search as { tab?: string },
  });
  const navigate = useNavigate();
  const qc = useQueryClient();

  const [toolbarPrefs, setToolbarPrefs] = useState<ToolbarPreferences>(() => {
    const initialRange = loadLastToolbarRange();
    return {
      range: initialRange,
      granularity: getDefaultBucket(initialRange, Date.now(), 'UTC'),
      filters: [],
      botFilter: 'exclude',
    };
  });
  const [refreshTick, setRefreshTick] = useState(0);
  const [activeDashboardId, setActiveDashboardId] = useState('');
  const [editingChart, setEditingChart] = useState<{
    chartId: string;
    dashboardId: string;
    spec: CustomChartSpec;
  } | null>(null);

  const [createProjOpen, setCreateProjOpen] = useState(false);
  const [createOrgOpen, setCreateOrgOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);

  const { data: health } = useQuery({
    queryKey: ['health'],
    queryFn: () => trackdockApi.health(),
  });

  const {
    data: authStatus,
    isLoading: authLoading,
    isError: authError,
    refetch: refetchAuth,
  } = useQuery({
    queryKey: ['auth-status'],
    queryFn: () => trackdockApi.authStatus(),
  });

  const authLocked = Boolean(
    !authLoading &&
      authStatus &&
      (authStatus.has_owner || authStatus.require_auth) &&
      !authStatus.authenticated,
  );

  useEffect(() => {
    if (authLocked) {
      void navigate({ to: '/login', replace: true });
    }
  }, [authLocked, navigate]);

  const orgs = authStatus?.orgs ?? [];
  // Resolve by OpenPanel-style slug first, falling back to UUID for bookmarked links.
  const activeOrg = useMemo(
    () =>
      orgs.find((m) => m.org.slug === routeOrgParam || m.org.id === routeOrgParam) ??
      (routeOrgParam ? null : orgs[0] ?? null),
    [orgs, routeOrgParam],
  );
  const orgId = activeOrg?.org.id ?? '';
  const orgSlug = activeOrg?.org.slug ?? routeOrgParam;
  const canManageOrg = activeOrg
    ? activeOrg.role === 'owner' || activeOrg.role === 'admin'
    : true;
  const canWrite = activeOrg ? activeOrg.role !== 'read' : true;

  const { data: projectsRes, isLoading: projectsLoading } = useQuery({
    queryKey: ['projects', orgId],
    queryFn: () => trackdockApi.listProjects(orgId),
    enabled: !authLoading && !authLocked && Boolean(orgId),
  });
  const projects = projectsRes?.projects ?? [];

  const activeProject = useMemo(
    () =>
      routeProjectParam
        ? projects.find(
            (p) => p.slug === routeProjectParam || p.id === routeProjectParam,
          ) ?? null
        : null,
    [projects, routeProjectParam],
  );
  const projectId = activeProject?.id;
  const projectSlug = activeProject?.slug ?? routeProjectParam;
  const clientId = activeProject?.default_client_id ?? '';
  const projectTimezone = activeProject?.timezone ?? 'UTC';

  // Hydrate remembered toolbar selections (date range, granularity, filters) per project so
  // switching tabs, switching projects, or reloading preserves each project's active view.
  useEffect(() => {
    if (!clientId) return;
    setToolbarPrefs(loadProjectToolbarPreferences(clientId, Date.now(), projectTimezone));
  }, [clientId, projectTimezone]);

  const setRange = useCallback(
    (nextRange: TimeRangeKey) => {
      setToolbarPrefs((prev) => {
        const next: ToolbarPreferences = {
          ...prev,
          range: nextRange,
          granularity: resolveGranularityForRangeChange(
            prev.range,
            nextRange,
            prev.granularity,
            Date.now(),
            projectTimezone,
          ),
        };
        saveProjectToolbarPreferences(clientId, next);
        return next;
      });
    },
    [clientId, projectTimezone],
  );

  const setGranularity = useCallback(
    (nextGranularity: TimeBucketKey) => {
      setToolbarPrefs((prev) => {
        const allowed = getAllowedBuckets(prev.range, Date.now(), projectTimezone);
        const safeGranularity = allowed.includes(nextGranularity)
          ? nextGranularity
          : getDefaultBucket(prev.range, Date.now(), projectTimezone);
        const next: ToolbarPreferences = { ...prev, granularity: safeGranularity };
        saveProjectToolbarPreferences(clientId, next);
        return next;
      });
    },
    [clientId, projectTimezone],
  );

  const setFilters = useCallback(
    (
      updater:
        | OverviewFilterRule[]
        | ((prev: OverviewFilterRule[]) => OverviewFilterRule[]),
    ) => {
      setToolbarPrefs((prev) => {
        const nextFilters =
          typeof updater === 'function' ? updater(prev.filters) : updater;
        const next: ToolbarPreferences = { ...prev, filters: nextFilters };
        saveProjectToolbarPreferences(clientId, next);
        return next;
      });
    },
    [clientId],
  );

  const setBotFilter = useCallback(
    (nextMode: BotFilterMode) => {
      setToolbarPrefs((prev) => {
        const next: ToolbarPreferences = { ...prev, botFilter: nextMode };
        saveProjectToolbarPreferences(clientId, next);
        return next;
      });
    },
    [clientId],
  );

  // Canonicalize legacy UUID links in the address bar to `/<orgSlug>/<projectSlug>/...`
  // while preserving sub-routes and query parameters.
  // Invariant: only rewrite a segment when it explicitly equals the resolved entity's UUID
  // — never rewrite an arbitrary mismatch, because during navigation `pathname` updates
  // before `useParams` settles and would otherwise revert org/project switches back to the old slug.
  useEffect(() => {
    if (!activeOrg) return;
    const segments = pathname.split('/').filter(Boolean);
    if (segments.length === 0) return;

    let changed = false;
    if (segments[0] === activeOrg.org.id && segments[0] !== activeOrg.org.slug) {
      segments[0] = activeOrg.org.slug;
      changed = true;
    }
    if (
      activeProject &&
      segments.length >= 2 &&
      segments[1] === activeProject.id &&
      segments[1] !== activeProject.slug
    ) {
      segments[1] = activeProject.slug;
      changed = true;
    }
    if (changed) {
      const searchStr = typeof window !== 'undefined' ? window.location.search : '';
      router.history.replace(`/${segments.join('/')}${searchStr}`);
    }
  }, [activeOrg, activeProject, pathname]);

  const { data: dashboardsRes } = useQuery({
    queryKey: ['dashboards', clientId],
    queryFn: () => trackdockApi.listDashboards(clientId),
    enabled: Boolean(clientId),
  });
  const dashboards = dashboardsRes?.dashboards ?? [];

  useEffect(() => {
    setActiveDashboardId((prev) =>
      dashboards.some((d) => d.id === prev) ? prev : dashboards[0]?.id ?? '',
    );
  }, [dashboards]);

  // OpenPanel global shortcuts: ⌘I -> Report Editor, ⌘J -> AI & GEO (Web projects only)
  useEffect(() => {
    const activeProjType = projects.find((p) => p.id === projectId)?.project_type;
    const activeProfile = getProjectProfile(activeProjType);
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || !projectSlug) return;
      const k = e.key.toLowerCase();
      if (k === 'i') {
        e.preventDefault();
        setEditingChart(null);
        void navigate({
          to: '/$orgSlug/$projectSlug/reports',
          params: { orgSlug, projectSlug },
        });
      } else if (k === 'j' && activeProfile.nav.showAiGeo) {
        e.preventDefault();
        void navigate({
          to: '/$orgSlug/$projectSlug/geo',
          params: { orgSlug, projectSlug },
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [navigate, orgSlug, projectSlug, projects, projectId]);

  const topology = useMemo(
    () =>
      health?.topology ?? {
        meta: 'sqlite',
        events: 'sqlite',
        queue: 'in_process_wal',
        cache: 'moka',
        storage: 'local_fs',
      },
    [health?.topology],
  );
  const evEngine = topology.events ?? 'sqlite';
  const liveEngine = `${evEngine === 'clickhouse' ? 'L2' : evEngine === 'postgres' ? 'L1' : 'L0'} · ${evEngine}`;

  const refreshProjects = useCallback(async () => {
    await qc.invalidateQueries({ queryKey: ['projects', orgId] });
  }, [qc, orgId]);

  const refreshDashboards = useCallback(async () => {
    await qc.invalidateQueries({ queryKey: ['dashboards', clientId] });
  }, [qc, clientId]);

  const refreshAuthAndOrgs = useCallback(
    async (preferOrgId?: string) => {
      await qc.invalidateQueries({ queryKey: ['auth-status'] });
      const freshAuth = await qc.fetchQuery({
        queryKey: ['auth-status'],
        queryFn: () => trackdockApi.authStatus(),
        staleTime: 0,
      });
      await qc.invalidateQueries({ queryKey: ['projects'] });
      const freshOrgs = freshAuth?.orgs ?? [];
      if (freshOrgs.length === 0) {
        await navigate({ to: '/', replace: true });
        return;
      }
      if (preferOrgId && preferOrgId !== orgId) {
        const target = freshOrgs.find(
          (m) => m.org.id === preferOrgId || m.org.slug === preferOrgId,
        )?.org;
        await navigate({ to: '/$orgSlug', params: { orgSlug: target?.slug ?? preferOrgId } });
      } else if (orgId && !freshOrgs.some((m) => m.org.id === orgId)) {
        await navigate({
          to: '/$orgSlug',
          params: { orgSlug: freshOrgs[0].org.slug },
          replace: true,
        });
      }
    },
    [qc, navigate, orgId],
  );

  const signOut = useCallback(() => {
    setStoredAuthToken(null);
    qc.clear();
    void navigate({ to: '/login', replace: true });
  }, [qc, navigate]);

  const bumpRefresh = useCallback(() => {
    setRefreshTick((t) => t + 1);
    void qc.invalidateQueries({ queryKey: ['project-events'] });
  }, [qc]);

  const openCreateProject = useCallback(() => setCreateProjOpen(true), []);
  const openCreateOrg = useCallback(() => setCreateOrgOpen(true), []);
  const openInviteMember = useCallback(() => setInviteOpen(true), []);
  const openAuth = useCallback(() => void navigate({ to: '/login' }), [navigate]);

  const ctxValue = useMemo<WorkspaceContextValue>(
    () => ({
      orgId,
      orgSlug,
      projectId,
      projectSlug,
      clientId,
      authStatus: authStatus ?? null,
      orgs,
      activeOrg,
      projects,
      dashboards,
      activeDashboardId,
      setActiveDashboardId,
      range: toolbarPrefs.range,
      setRange,
      granularity: toolbarPrefs.granularity,
      setGranularity,
      filters: toolbarPrefs.filters,
      setFilters,
      botFilter: toolbarPrefs.botFilter,
      setBotFilter,
      refreshTick,
      bumpRefresh,
      liveEngine,
      topology,
      canManageOrg,
      canWrite,
      editingChart,
      setEditingChart,
      openCreateProject,
      openCreateOrg,
      openInviteMember,
      openAuth,
      signOut,
      refreshProjects,
      refreshAuthAndOrgs,
      refreshDashboards,
    }),
    [
      orgId,
      orgSlug,
      projectId,
      projectSlug,
      clientId,
      authStatus,
      orgs,
      activeOrg,
      projects,
      dashboards,
      activeDashboardId,
      toolbarPrefs.range,
      setRange,
      toolbarPrefs.granularity,
      setGranularity,
      toolbarPrefs.filters,
      setFilters,
      toolbarPrefs.botFilter,
      setBotFilter,
      refreshTick,
      bumpRefresh,
      liveEngine,
      topology,
      canManageOrg,
      canWrite,
      editingChart,
      openCreateProject,
      openCreateOrg,
      openInviteMember,
      openAuth,
      signOut,
      refreshProjects,
      refreshAuthAndOrgs,
      refreshDashboards,
    ],
  );

  // Build native-link sidebar props so Cmd/Ctrl+Click opens in a new tab, right-click copies URL,
  // and hover/focus prefetches the target React.lazy chunk before click.
  const sidebarNavProps = (
    href: string,
    onSpaNavigate: () => void,
    preload?: () => Promise<unknown>,
  ) => ({
    href,
    onSelect: (e: React.MouseEvent) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      onSpaNavigate();
    },
    onMouseEnter: preload
      ? () => {
          void preload().catch(() => {});
        }
      : undefined,
    onFocus: preload
      ? () => {
          void preload().catch(() => {});
        }
      : undefined,
  });

  const projectBase = projectSlug ? `/${orgSlug}/${projectSlug}` : '';
  const isPath = (exact: string) => pathname === exact || pathname === `${exact}/`;

  if (authError) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-background p-6 text-xs">
        <p className="text-rose-400">{t('router.authLoadFailed')}</p>
        <Button size="sm" variant="outline" onClick={() => void refetchAuth()}>
          {t('common.retry')}
        </Button>
      </div>
    );
  }

  // Prevent any unauthenticated flash of workspace chrome before `/v1/auth/status` resolves or redirects.
  if (authLoading || authLocked) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background text-xs text-muted-foreground">
        {t('common.loadingWorkspace')}
      </div>
    );
  }

  if (routeOrgParam && !activeOrg) return <NotFoundPage />;

  if (routeProjectParam && !projectsLoading && projectsRes && !activeProject) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-background p-6 text-center">
        <div className="font-mono text-2xl font-semibold text-foreground">404</div>
        <div className="text-sm font-medium">Project "{routeProjectParam}" not found</div>
        <p className="max-w-xs text-xs text-muted-foreground">
          The project may have been deleted or belongs to a different organization.
        </p>
        <Button
          size="sm"
          variant="primary"
          onClick={() => void navigate({ to: '/$orgSlug', params: { orgSlug }, replace: true })}
        >
          Back to Projects
        </Button>
      </div>
    );
  }

  return (
    <WorkspaceContext.Provider value={ctxValue}>
      <AnimatedSidebarProvider defaultOpen>
        <div className="flex min-h-screen w-full bg-background text-foreground">
          {/* OpenPanel Dual-Scope Sidebar: Unified ProjectSelector + Org/Project Navigation */}
          <AnimatedSidebar collapsible="icon">
            <AnimatedSidebarHeader>
              <div className="flex h-10 items-center gap-2 px-1 group-data-[state=collapsed]/sidebar:h-auto group-data-[state=collapsed]/sidebar:flex-col">
                <button
                  type="button"
                  onClick={() => void navigate({ to: '/$orgSlug', params: { orgSlug } })}
                  className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition-opacity hover:opacity-90"
                  title={t('router.allOrgProjects')}
                >
                  <TrackdockLogo className="size-7" />
                </button>
                <ProjectSelector
                  orgs={orgs}
                  activeOrg={activeOrg}
                  projects={projects}
                  activeProjectId={projectId}
                  canManageOrg={canManageOrg}
                  onSelectProject={(nextSlug) => {
                    setEditingChart(null);
                    void navigate({
                      to: '/$orgSlug/$projectSlug',
                      params: { orgSlug, projectSlug: nextSlug },
                    });
                  }}
                  onViewAllProjects={() => void navigate({ to: '/$orgSlug', params: { orgSlug } })}
                  onSelectOrg={(nextOrgSlug) =>
                    void navigate({ to: '/$orgSlug', params: { orgSlug: nextOrgSlug } })
                  }
                  onCreateProject={() => setCreateProjOpen(true)}
                  onCreateOrg={() => setCreateOrgOpen(true)}
                />
              </div>
            </AnimatedSidebarHeader>

            <AnimatedSidebarContent>
              {projectSlug ? (
                <>
                  {/* Project Scope: OpenPanel Report (⌘I) + AI & GEO (⌘J) */}
                  <AnimatedSidebarGroup>
                    <AnimatedSidebarGroupContent>
                      <AnimatedSidebarMenu>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<ChartLine className="size-4" />}
                            isActive={isPath(`${projectBase}/reports`)}
                            {...sidebarNavProps(
                              `${projectBase}/reports`,
                              () => {
                                setEditingChart(null);
                                void navigate({
                                  to: '/$orgSlug/$projectSlug/reports',
                                  params: { orgSlug, projectSlug },
                                });
                              },
                              () => import('@/pages/custom-analytics-pages'),
                            )}
                            badge={<kbd className="font-mono text-[10px] text-muted-foreground">⌘I</kbd>}
                          >
                            {t('nav.report')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        {getProjectProfile(activeProject?.project_type).nav.showAiGeo && (
                          <AnimatedSidebarMenuItem>
                            <AnimatedSidebarMenuButton
                              icon={<Sparkles className="size-4" />}
                              isActive={isPath(`${projectBase}/geo`)}
                              {...sidebarNavProps(
                                `${projectBase}/geo`,
                                () =>
                                  void navigate({
                                    to: '/$orgSlug/$projectSlug/geo',
                                    params: { orgSlug, projectSlug },
                                  }),
                                () => import('@/pages/geo-page'),
                              )}
                              badge={<kbd className="font-mono text-[10px] text-muted-foreground">⌘J</kbd>}
                            >
                              {t('nav.aiGeo')}
                            </AnimatedSidebarMenuButton>
                          </AnimatedSidebarMenuItem>
                        )}
                      </AnimatedSidebarMenu>
                    </AnimatedSidebarGroupContent>
                  </AnimatedSidebarGroup>

                  {/* Analytics Section */}
                  <AnimatedSidebarGroup>
                    <AnimatedSidebarGroupLabel>{t('nav.section.analytics')}</AnimatedSidebarGroupLabel>
                    <AnimatedSidebarGroupContent>
                      <AnimatedSidebarMenu>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<LayoutPanelTop className="size-4" />}
                            isActive={isPath(projectBase)}
                            {...sidebarNavProps(
                              projectBase,
                              () =>
                                void navigate({
                                  to: '/$orgSlug/$projectSlug',
                                  params: { orgSlug, projectSlug },
                                }),
                              () => import('@/pages/overview-page'),
                            )}
                          >
                            {t('nav.overview')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<Layers className="size-4" />}
                            isActive={isPath(`${projectBase}/dashboards`)}
                            {...sidebarNavProps(
                              `${projectBase}/dashboards`,
                              () =>
                                void navigate({
                                  to: '/$orgSlug/$projectSlug/dashboards',
                                  params: { orgSlug, projectSlug },
                                }),
                              () => import('@/pages/custom-analytics-pages'),
                            )}
                            badge={
                              dashboards.length > 0 ? (
                                <span className="font-mono text-[10px] text-muted-foreground">
                                  {dashboards.length}
                                </span>
                              ) : undefined
                            }
                          >
                            {t('nav.dashboards')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        {getProjectProfile(activeProject?.project_type).nav.showPages && (
                          <AnimatedSidebarMenuItem>
                            <AnimatedSidebarMenuButton
                              icon={<Wallpaper className="size-4" />}
                              isActive={isPath(`${projectBase}/pages`)}
                              {...sidebarNavProps(
                                `${projectBase}/pages`,
                                () =>
                                  void navigate({
                                    to: '/$orgSlug/$projectSlug/pages',
                                    params: { orgSlug, projectSlug },
                                  }),
                                () => import('@/pages/pages-page'),
                              )}
                            >
                              {getProjectProfile(activeProject?.project_type).nav.pagesLabelKind ===
                              'screens'
                                ? t('overview.screens')
                                : t('nav.pages')}
                            </AnimatedSidebarMenuButton>
                          </AnimatedSidebarMenuItem>
                        )}
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<Globe2 className="size-4" />}
                            isActive={isPath(`${projectBase}/realtime`)}
                            {...sidebarNavProps(
                              `${projectBase}/realtime`,
                              () =>
                                void navigate({
                                  to: '/$orgSlug/$projectSlug/realtime',
                                  params: { orgSlug, projectSlug },
                                }),
                              () => import('@/pages/realtime-page'),
                            )}
                          >
                            {t('nav.realtime')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<Filter className="size-4" />}
                            isActive={isPath(`${projectBase}/funnels`)}
                            {...sidebarNavProps(
                              `${projectBase}/funnels`,
                              () =>
                                void navigate({
                                  to: '/$orgSlug/$projectSlug/funnels',
                                  params: { orgSlug, projectSlug },
                                }),
                              () => import('@/pages/funnels-page'),
                            )}
                          >
                            {t('nav.funnels')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<Repeat className="size-4" />}
                            isActive={isPath(`${projectBase}/retention`)}
                            {...sidebarNavProps(
                              `${projectBase}/retention`,
                              () =>
                                void navigate({
                                  to: '/$orgSlug/$projectSlug/retention',
                                  params: { orgSlug, projectSlug },
                                }),
                              () => import('@/pages/retention-page'),
                            )}
                          >
                            {t('nav.retention')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<DollarSign className="size-4" />}
                            isActive={isPath(`${projectBase}/revenue`)}
                            {...sidebarNavProps(
                              `${projectBase}/revenue`,
                              () =>
                                void navigate({
                                  to: '/$orgSlug/$projectSlug/revenue',
                                  params: { orgSlug, projectSlug },
                                }),
                              () => import('@/pages/revenue-page'),
                            )}
                          >
                            {t('nav.revenue')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<GanttChart className="size-4" />}
                            isActive={isPath(`${projectBase}/events`)}
                            {...sidebarNavProps(
                              `${projectBase}/events`,
                              () =>
                                void navigate({
                                  to: '/$orgSlug/$projectSlug/events',
                                  params: { orgSlug, projectSlug },
                                }),
                              () => import('@/pages/analytics-pages'),
                            )}
                          >
                            {t('nav.events')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        {getProjectProfile(activeProject?.project_type).nav.showSessions && (
                          <AnimatedSidebarMenuItem>
                            <AnimatedSidebarMenuButton
                              icon={<Users className="size-4" />}
                              isActive={isPath(`${projectBase}/sessions`)}
                              {...sidebarNavProps(
                                `${projectBase}/sessions`,
                                () =>
                                  void navigate({
                                    to: '/$orgSlug/$projectSlug/sessions',
                                    params: { orgSlug, projectSlug },
                                  }),
                                () => import('@/pages/sessions-page'),
                              )}
                            >
                              {t('nav.sessions')}
                            </AnimatedSidebarMenuButton>
                          </AnimatedSidebarMenuItem>
                        )}
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<UserCircle className="size-4" />}
                            isActive={isPath(`${projectBase}/profiles`)}
                            {...sidebarNavProps(
                              `${projectBase}/profiles`,
                              () =>
                                void navigate({
                                  to: '/$orgSlug/$projectSlug/profiles',
                                  params: { orgSlug, projectSlug },
                                }),
                              () => import('@/pages/analytics-pages'),
                            )}
                          >
                            {t('nav.profiles')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        {getProjectProfile(activeProject?.project_type).nav.showReplays && (
                          <AnimatedSidebarMenuItem>
                            <AnimatedSidebarMenuButton
                              icon={<PlayCircle className="size-4" />}
                              isActive={isPath(`${projectBase}/replays`)}
                              {...sidebarNavProps(
                                `${projectBase}/replays`,
                                () =>
                                  void navigate({
                                    to: '/$orgSlug/$projectSlug/replays',
                                    params: { orgSlug, projectSlug },
                                  }),
                                () => import('@/pages/replays-page'),
                              )}
                            >
                              {t('nav.replays')}
                            </AnimatedSidebarMenuButton>
                          </AnimatedSidebarMenuItem>
                        )}
                      </AnimatedSidebarMenu>
                    </AnimatedSidebarGroupContent>
                  </AnimatedSidebarGroup>

                  {/* Manage Section */}
                  <AnimatedSidebarGroup>
                    <AnimatedSidebarGroupLabel>{t('nav.section.manage')}</AnimatedSidebarGroupLabel>
                    <AnimatedSidebarGroupContent>
                      <AnimatedSidebarMenu>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<Bell className="size-4" />}
                            isActive={isPath(`${projectBase}/alerts`)}
                            {...sidebarNavProps(
                              `${projectBase}/alerts`,
                              () =>
                                void navigate({
                                  to: '/$orgSlug/$projectSlug/alerts',
                                  params: { orgSlug, projectSlug },
                                }),
                              () => import('@/pages/platform-pages'),
                            )}
                          >
                            {t('nav.alerts')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<Settings className="size-4" />}
                            isActive={isPath(`${projectBase}/settings`)}
                            {...sidebarNavProps(
                              `${projectBase}/settings`,
                              () =>
                                void navigate({
                                  to: '/$orgSlug/$projectSlug/settings',
                                  params: { orgSlug, projectSlug },
                                }),
                              () => import('@/pages/platform-pages'),
                            )}
                          >
                            {t('nav.settings')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        {authStatus?.authenticated && (
                          <AnimatedSidebarMenuItem>
                            <AnimatedSidebarMenuButton
                              icon={<UserCog className="size-4" />}
                              isActive={isPath(`/${orgSlug}/account`)}
                              {...sidebarNavProps(
                                `/${orgSlug}/account`,
                                () =>
                                  void navigate({
                                    to: '/$orgSlug/account',
                                    params: { orgSlug },
                                  }),
                                () => import('@/pages/account-page'),
                              )}
                            >
                              {t('nav.accountSettings')}
                            </AnimatedSidebarMenuButton>
                          </AnimatedSidebarMenuItem>
                        )}
                      </AnimatedSidebarMenu>
                    </AnimatedSidebarGroupContent>
                  </AnimatedSidebarGroup>
                </>
              ) : (
                <>
                  {/* Organization Scope: OpenPanel Action CTA + Projects / Members / Settings */}
                  {canManageOrg && (
                    <div className="px-2 pt-2">
                      <DropdownMenu>
                        <DropdownMenuTrigger>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-9 w-full justify-between rounded-lg px-2.5 text-xs font-medium"
                          >
                            <span className="inline-flex items-center gap-2">
                              <Plus className="size-3.5" />
                              {t('nav.quickActions')}
                            </span>
                            <ChevronDown className="size-3.5 text-muted-foreground" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" className="w-56">
                          <DropdownMenuItem onSelect={() => setCreateProjOpen(true)}>
                            <FolderPlus className="size-3.5 text-muted-foreground" />
                            <span>{t('nav.createProject')}</span>
                          </DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => setInviteOpen(true)}>
                            <UserPlus className="size-3.5 text-muted-foreground" />
                            <span>{t('nav.inviteUser')}</span>
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  )}

                  <AnimatedSidebarGroup>
                    <AnimatedSidebarGroupLabel>{t('nav.section.organization')}</AnimatedSidebarGroupLabel>
                    <AnimatedSidebarGroupContent>
                      <AnimatedSidebarMenu>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<LayoutList className="size-4" />}
                            isActive={isPath(`/${orgSlug}`)}
                            {...sidebarNavProps(
                              `/${orgSlug}`,
                              () => void navigate({ to: '/$orgSlug', params: { orgSlug } }),
                              () => import('@/pages/org-pages'),
                            )}
                            badge={
                              <span className="font-mono text-[10px] text-muted-foreground">
                                {projects.length}
                              </span>
                            }
                          >
                            {t('nav.projects')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<Users className="size-4" />}
                            isActive={isPath(`/${orgSlug}/members`)}
                            {...sidebarNavProps(
                              `/${orgSlug}/members`,
                              () =>
                                void navigate({ to: '/$orgSlug/members', params: { orgSlug } }),
                              () => import('@/pages/org-pages'),
                            )}
                          >
                            {t('nav.members')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<Settings className="size-4" />}
                            isActive={isPath(`/${orgSlug}/settings`)}
                            {...sidebarNavProps(
                              `/${orgSlug}/settings`,
                              () =>
                                void navigate({ to: '/$orgSlug/settings', params: { orgSlug } }),
                              () => import('@/pages/org-pages'),
                            )}
                          >
                            {t('nav.settings')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        {authStatus?.authenticated && (
                          <AnimatedSidebarMenuItem>
                            <AnimatedSidebarMenuButton
                              icon={<UserCog className="size-4" />}
                              isActive={isPath(`/${orgSlug}/account`)}
                              {...sidebarNavProps(
                                `/${orgSlug}/account`,
                                () =>
                                  void navigate({ to: '/$orgSlug/account', params: { orgSlug } }),
                                () => import('@/pages/account-page'),
                              )}
                            >
                              {t('nav.accountSettings')}
                            </AnimatedSidebarMenuButton>
                          </AnimatedSidebarMenuItem>
                        )}
                      </AnimatedSidebarMenu>
                    </AnimatedSidebarGroupContent>
                  </AnimatedSidebarGroup>
                </>
              )}

              {/* Global Instance Admin Group — rendered strictly for instance super-admins */}
              {authStatus?.authenticated && authStatus.user?.is_instance_admin && (() => {
                const isAdminPage = isPath(`/${orgSlug}/admin`);
                const activeAdminTab = parseAdminTab(locationSearch?.tab);
                return (
                  <AnimatedSidebarGroup>
                    <AnimatedSidebarGroupLabel>
                      {t('nav.instanceAdmin')}
                    </AnimatedSidebarGroupLabel>
                    <AnimatedSidebarGroupContent>
                      <AnimatedSidebarMenu>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<Activity className="size-4" />}
                            isActive={isAdminPage && activeAdminTab === 'overview'}
                            {...sidebarNavProps(
                              `/${orgSlug}/admin`,
                              () =>
                                void navigate({
                                  to: '/$orgSlug/admin',
                                  params: { orgSlug },
                                  search: {},
                                }),
                              () => import('@/pages/admin-page'),
                            )}
                          >
                            {t('admin.tab.overview')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<Building2 className="size-4" />}
                            isActive={isAdminPage && activeAdminTab === 'orgs'}
                            {...sidebarNavProps(
                              `/${orgSlug}/admin?tab=orgs`,
                              () =>
                                void navigate({
                                  to: '/$orgSlug/admin',
                                  params: { orgSlug },
                                  search: { tab: 'orgs' },
                                }),
                              () => import('@/pages/admin-page'),
                            )}
                          >
                            {t('admin.tab.orgs')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<Users className="size-4" />}
                            isActive={isAdminPage && activeAdminTab === 'users'}
                            {...sidebarNavProps(
                              `/${orgSlug}/admin?tab=users`,
                              () =>
                                void navigate({
                                  to: '/$orgSlug/admin',
                                  params: { orgSlug },
                                  search: { tab: 'users' },
                                }),
                              () => import('@/pages/admin-page'),
                            )}
                          >
                            {t('admin.tab.users')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                        <AnimatedSidebarMenuItem>
                          <AnimatedSidebarMenuButton
                            icon={<SlidersHorizontal className="size-4" />}
                            isActive={isAdminPage && activeAdminTab === 'settings'}
                            {...sidebarNavProps(
                              `/${orgSlug}/admin?tab=settings`,
                              () =>
                                void navigate({
                                  to: '/$orgSlug/admin',
                                  params: { orgSlug },
                                  search: { tab: 'settings' },
                                }),
                              () => import('@/pages/admin-page'),
                            )}
                          >
                            {t('admin.tab.settings')}
                          </AnimatedSidebarMenuButton>
                        </AnimatedSidebarMenuItem>
                      </AnimatedSidebarMenu>
                    </AnimatedSidebarGroupContent>
                  </AnimatedSidebarGroup>
                );
              })()}
            </AnimatedSidebarContent>

            <AnimatedSidebarFooter>
              <div className="space-y-2 border-t border-border/70 px-1 pt-2">
                {authStatus?.authenticated && authStatus.user ? (
                  <div className="flex items-center justify-between gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        void navigate({ to: '/$orgSlug/account', params: { orgSlug } })
                      }
                      title={t('nav.accountSettings')}
                      className={`group flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors ${
                        isPath(`/${orgSlug}/account`)
                          ? 'bg-muted text-foreground'
                          : 'hover:bg-muted/60'
                      }`}
                    >
                      <UserCircle className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium">{authStatus.user.name}</div>
                        <div className="truncate font-mono text-[10px] text-muted-foreground">
                          {activeOrg ? `${activeOrg.role} · ` : ''}
                          {authStatus.user.email}
                        </div>
                      </div>
                    </button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 w-7 shrink-0 p-0 text-muted-foreground"
                      onClick={signOut}
                      title={t('common.signOut')}
                    >
                      <LogOut className="size-3.5" />
                    </Button>
                  </div>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 w-full justify-start text-[11px]"
                    onClick={() => void navigate({ to: '/login' })}
                  >
                    <ShieldCheck className="size-3.5 text-blue-400" />
                    {t('common.enableAuth')}
                  </Button>
                )}
                <div className="flex items-center justify-between gap-1">
                  <span className="inline-flex min-w-0 items-center gap-1.5 truncate font-mono text-[10px] text-muted-foreground">
                    <Bot className="size-3 shrink-0" />
                    <span className="truncate">{liveEngine}</span>
                  </span>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <LanguageSwitcher compact align="end" />
                    <ThemeToggle variant="circle-blur" />
                  </div>
                </div>
              </div>
            </AnimatedSidebarFooter>
            <AnimatedSidebarRail />
          </AnimatedSidebar>

          <AnimatedSidebarInset className="flex min-w-0 flex-1 flex-col">
            <main className="flex-1">
              <Suspense fallback={<RouteChunkFallback />}>
                <ProjectTimezone value={activeProject?.timezone ?? 'UTC'}>
                  <Outlet />
                </ProjectTimezone>
              </Suspense>
            </main>
          </AnimatedSidebarInset>
        </div>

        {/* In-Place beUI Creation Modals (accessible from ProjectSelector, Org CTA, or Projects Grid) */}
        <CreateProjectModal
          open={createProjOpen}
          onOpenChange={setCreateProjOpen}
          orgId={orgId}
          orgName={activeOrg?.org.name ?? 'Workspace'}
          onCreated={async (newProjectSlug) => {
            await qc.invalidateQueries({ queryKey: ['projects', orgId] });
            await navigate({
              to: '/$orgSlug/$projectSlug',
              params: { orgSlug, projectSlug: newProjectSlug },
            });
          }}
        />

        <CreateOrgModal
          open={createOrgOpen}
          onOpenChange={setCreateOrgOpen}
          authenticated={Boolean(authStatus?.authenticated)}
          onRequireAuth={() => void navigate({ to: '/login' })}
          onCreated={async (newOrgSlug, defaultProjectSlug) => {
            await qc.invalidateQueries({ queryKey: ['auth-status'] });
            await qc.invalidateQueries({ queryKey: ['projects'] });
            await navigate({
              to: '/$orgSlug/$projectSlug',
              params: { orgSlug: newOrgSlug, projectSlug: defaultProjectSlug },
            });
          }}
        />

        <InviteMemberModal
          open={inviteOpen}
          onOpenChange={setInviteOpen}
          orgId={orgId}
          orgName={activeOrg?.org.name ?? 'Organization'}
          isOwner={activeOrg?.role === 'owner'}
          authenticated={Boolean(authStatus?.authenticated)}
          onRequireAuth={() => void navigate({ to: '/login' })}
          onInvited={async () => {
            setRefreshTick((t) => t + 1);
          }}
        />
      </AnimatedSidebarProvider>
    </WorkspaceContext.Provider>
  );
}

const orgRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/$orgSlug',
  component: OrgLayoutShell,
});

// ---------------------------------------------------------------------------
// Organization Scope Child Routes (`/$orgSlug`, `/$orgSlug/members`, `/$orgSlug/settings`)
// ---------------------------------------------------------------------------

function OrgProjectsRouteView() {
  const ws = useWorkspace();
  const navigate = useNavigate();
  return (
    <OrgProjectsPage
      org={ws.activeOrg}
      projects={ws.projects}
      canManageOrg={ws.canManageOrg}
      onOpenProject={(slug) =>
        void navigate({
          to: '/$orgSlug/$projectSlug',
          params: { orgSlug: ws.orgSlug, projectSlug: slug },
        })
      }
      onCreateProject={ws.openCreateProject}
    />
  );
}

const orgIndexRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: '/',
  component: OrgProjectsRouteView,
});

function OrgMembersRouteView() {
  const ws = useWorkspace();
  return (
    <OrgMembersPage
      org={ws.activeOrg}
      authStatus={ws.authStatus}
      canManageOrg={ws.canManageOrg}
      refreshTick={ws.refreshTick}
      onInviteMember={ws.openInviteMember}
      onEnableAuth={ws.openAuth}
      onRefreshOrgs={ws.refreshAuthAndOrgs}
    />
  );
}

const orgMembersRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: '/members',
  component: OrgMembersRouteView,
});

function OrgSettingsRouteView() {
  const ws = useWorkspace();
  return (
    <OrgSettingsPage
      org={ws.activeOrg}
      orgsCount={ws.orgs.length}
      authenticated={Boolean(ws.authStatus?.authenticated)}
      canManageOrg={ws.canManageOrg}
      onRefreshOrgs={ws.refreshAuthAndOrgs}
      onCreateOrg={ws.openCreateOrg}
    />
  );
}

const orgSettingsRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: '/settings',
  component: OrgSettingsRouteView,
});

function OrgAccountRouteView() {
  const ws = useWorkspace();
  if (!ws.authStatus?.authenticated || !ws.authStatus.user) {
    return null;
  }
  return (
    <AccountPage
      currentUser={ws.authStatus.user}
      returnTo={`/${ws.orgSlug}/account`}
      onAuthChanged={() => ws.refreshAuthAndOrgs()}
    />
  );
}

const orgAccountRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: '/account',
  component: OrgAccountRouteView,
});

function OrgAdminRouteView() {
  const ws = useWorkspace();
  const navigate = useNavigate();
  const { tab } = orgAdminRoute.useSearch();
  const isAdmin = Boolean(ws.authStatus?.authenticated && ws.authStatus.user?.is_instance_admin);

  useEffect(() => {
    if (ws.authStatus && !isAdmin) {
      void navigate({ to: '/$orgSlug', params: { orgSlug: ws.orgSlug }, replace: true });
    }
  }, [ws.authStatus, isAdmin, navigate, ws.orgSlug]);

  if (!isAdmin || !ws.authStatus?.user) {
    return null;
  }

  return (
    <AdminPage
      currentUser={ws.authStatus.user}
      activeTab={tab ?? 'overview'}
      onTabChange={(next) =>
        void navigate({
          to: '/$orgSlug/admin',
          params: { orgSlug: ws.orgSlug },
          search: next === 'overview' ? {} : { tab: next },
          replace: true,
        })
      }
      onAuthChanged={() => ws.refreshAuthAndOrgs()}
    />
  );
}

const orgAdminRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: '/admin',
  validateSearch: (search: Record<string, unknown>): { tab?: 'overview' | 'orgs' | 'users' | 'settings' } => ({
    tab: typeof search.tab === 'string' ? parseAdminTab(search.tab) : undefined,
  }),
  component: OrgAdminRouteView,
});

// ---------------------------------------------------------------------------
// Project Scope Layout (`/$orgSlug/$projectSlug`) & Standard Sticky Page Frame
// ---------------------------------------------------------------------------

const projectRoute = createRoute({
  getParentRoute: () => orgRoute,
  path: '/$projectSlug',
  component: () => <Outlet />,
});

function ProjectPageFrame({
  title,
  showRange = false,
  children,
}: {
  title: string;
  showRange?: boolean;
  children: ReactNode;
}) {
  const ws = useWorkspace();
  return (
    <div className="min-h-full">
      <PageStickyHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <SidebarToggle />
            <h1 className="text-sm font-semibold tracking-tight">{title}</h1>
          </div>
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            {showRange && (
              <DateRangePicker
                value={ws.range}
                onChange={ws.setRange}
                align="end"
              />
            )}
            <RefreshButton
              onRefresh={async () => {
                await ws.refreshProjects();
                await ws.refreshDashboards();
                ws.bumpRefresh();
              }}
            />
          </div>
        </div>
      </PageStickyHeader>
      <div className="p-4">{children}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Project Scope Leaf Routes
// ---------------------------------------------------------------------------

function ProjectOverviewView() {
  const ws = useWorkspace();
  const navigate = useNavigate();
  const pslug = ws.projectSlug ?? '';
  const activeProj = ws.projects.find((p) => p.id === ws.projectId);
  return (
    <OverviewPage
      clientId={ws.clientId}
      sdkClientId={activeProj?.sdk_client_id}
      projectDomain={activeProj?.domain}
      projectType={activeProj?.project_type}
      canWrite={ws.canWrite}
      range={ws.range}
      onChangeRange={ws.setRange}
      granularity={ws.granularity}
      onChangeGranularity={ws.setGranularity}
      filters={ws.filters}
      onChangeFilters={ws.setFilters}
      botFilter={ws.botFilter}
      onChangeBotFilter={ws.setBotFilter}
      refreshTick={ws.refreshTick}
      onRefresh={async () => {
        await ws.refreshProjects();
        ws.bumpRefresh();
      }}
      onNavigate={(dest) => {
        if (dest === 'realtime') {
          void navigate({ to: '/$orgSlug/$projectSlug/realtime', params: { orgSlug: ws.orgSlug, projectSlug: pslug } });
        } else if (dest === 'geo') {
          void navigate({ to: '/$orgSlug/$projectSlug/geo', params: { orgSlug: ws.orgSlug, projectSlug: pslug } });
        } else if (dest === 'events') {
          void navigate({ to: '/$orgSlug/$projectSlug/events', params: { orgSlug: ws.orgSlug, projectSlug: pslug } });
        } else {
          void navigate({ to: '/$orgSlug/$projectSlug/pages', params: { orgSlug: ws.orgSlug, projectSlug: pslug } });
        }
      }}
    />
  );
}

const projectIndexRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/',
  component: ProjectOverviewView,
});

function ProjectDashboardsView() {
  const t = useT();
  const ws = useWorkspace();
  const navigate = useNavigate();
  const pslug = ws.projectSlug ?? '';
  const { dashboard: dashboardParam } = projectDashboardsRoute.useSearch();

  const { dashboards, activeDashboardId, setActiveDashboardId, orgSlug: wsOrgSlug } = ws;

  // Sync `?dashboard=<slug>` query param into activeDashboardId only when the URL param or
  // dashboard list changes (never when activeDashboardId updates ahead of async `navigate`).
  useEffect(() => {
    if (!dashboardParam || dashboards.length === 0) return;
    const matched =
      dashboards.find((d) => dashboardSlugFor(d, dashboards) === dashboardParam) ??
      dashboards.find((d) => d.id === dashboardParam) ??
      dashboards.find((d) => slugifySegment(d.name, 'dashboard') === dashboardParam);
    if (matched) {
      setActiveDashboardId(matched.id);
    }
    if (matched && dashboardParam === matched.id) {
      const canonical = dashboardSlugFor(matched, dashboards);
      if (canonical !== dashboardParam) {
        void navigate({
          to: '/$orgSlug/$projectSlug/dashboards',
          params: { orgSlug: wsOrgSlug, projectSlug: pslug },
          search: { dashboard: canonical },
          replace: true,
        });
      }
    }
  }, [dashboardParam, dashboards, setActiveDashboardId, navigate, pslug, wsOrgSlug]);

  const handleSelectDashboard = (dashId: string) => {
    setActiveDashboardId(dashId);
    const dash = dashboards.find((d) => d.id === dashId);
    if (dash) {
      void navigate({
        to: '/$orgSlug/$projectSlug/dashboards',
        params: { orgSlug: wsOrgSlug, projectSlug: pslug },
        search: { dashboard: dashboardSlugFor(dash, dashboards) },
        replace: true,
      });
    }
  };

  return (
    <ProjectPageFrame title={t('nav.dashboards')} showRange>
      <DashboardsPage
        clientId={ws.clientId}
        range={ws.range}
        refreshTick={ws.refreshTick}
        dashboards={ws.dashboards}
        activeDashboardId={ws.activeDashboardId}
        canWrite={ws.canWrite}
        onSelectDashboard={handleSelectDashboard}
        onCreateDashboard={async (name) => {
          if (!ws.clientId) return;
          try {
            const created = await trackdockApi.createDashboard(
              ws.clientId,
              name,
              'Custom analytics dashboard',
            );
            await ws.refreshDashboards();
            ws.setActiveDashboardId(created.id);
            void navigate({
              to: '/$orgSlug/$projectSlug/dashboards',
              params: { orgSlug: ws.orgSlug, projectSlug: pslug },
              search: { dashboard: dashboardSlugFor(created, [...ws.dashboards, created]) },
              replace: true,
            });
            toast.success(`Created dashboard "${name}"`);
          } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to create dashboard');
          }
        }}
        onUpdateDashboard={async (id, name, desc) => {
          if (!ws.clientId) return;
          try {
            await trackdockApi.updateDashboard(ws.clientId, id, name, desc);
            await ws.refreshDashboards();
            toast.success('Dashboard updated');
          } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to update dashboard');
          }
        }}
        onDeleteDashboard={async (id) => {
          if (!ws.clientId) return;
          try {
            await trackdockApi.deleteDashboard(ws.clientId, id);
            await ws.refreshDashboards();
            toast.success('Dashboard deleted');
          } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to delete dashboard');
          }
        }}
        onRemoveChart={async (chartId) => {
          if (!ws.clientId) return;
          try {
            await trackdockApi.deleteChart(ws.clientId, chartId);
            await ws.refreshDashboards();
            toast.success('Chart removed');
          } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to remove chart');
          }
        }}
        onUpdateChartSpec={async (chartId, spec) => {
          if (!ws.clientId) return;
          try {
            await trackdockApi.updateChart(
              ws.clientId,
              chartId,
              spec.title,
              spec.chartType,
              spec as unknown as Record<string, unknown>,
            );
            await ws.refreshDashboards();
          } catch (err) {
            toast.error(err instanceof Error ? err.message : 'Failed to update chart group');
          }
        }}
        onEditChart={(dashId, chart: ChartReportDto) => {
          void import('@/pages/custom-analytics-pages').then(({ chartRecordToSpec }) => {
            ws.setEditingChart({
              chartId: chart.id,
              dashboardId: dashId,
              spec: chartRecordToSpec(chart),
            });
            void navigate({
              to: '/$orgSlug/$projectSlug/reports',
              params: { orgSlug: ws.orgSlug, projectSlug: pslug },
            });
          });
        }}
        onNewChart={(dashId, group) => {
          ws.setEditingChart(null);
          ws.setActiveDashboardId(dashId);
          void navigate({
            to: '/$orgSlug/$projectSlug/reports',
            params: { orgSlug: ws.orgSlug, projectSlug: pslug },
            search: group ? { group } : {},
          });
        }}
      />
    </ProjectPageFrame>
  );
}

const projectDashboardsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/dashboards',
  validateSearch: (search: Record<string, unknown>): { dashboard?: string } => ({
    dashboard: typeof search.dashboard === 'string' ? search.dashboard : undefined,
  }),
  component: ProjectDashboardsView,
});

function ProjectReportsView() {
  const ws = useWorkspace();
  const navigate = useNavigate();
  const pslug = ws.projectSlug ?? '';
  const activeProj = ws.projects.find((p) => p.id === ws.projectId);
  const { group: defaultGroup } = projectReportsRoute.useSearch();

  return (
    <ChartStudioPage
      clientId={ws.clientId}
      projectType={activeProj?.project_type}
      dashboards={ws.dashboards}
      defaultDashboardId={ws.activeDashboardId}
      defaultGroup={defaultGroup}
      editingChart={ws.editingChart}
      canWrite={ws.canWrite}
      onCancelEdit={() => {
        ws.setEditingChart(null);
        void navigate({
          to: '/$orgSlug/$projectSlug/dashboards',
          params: { orgSlug: ws.orgSlug, projectSlug: pslug },
        });
      }}
      onSaveChart={async (dashId, spec) => {
        if (!ws.clientId) return;
        try {
          await trackdockApi.createChart(
            ws.clientId,
            dashId,
            spec.title,
            spec.chartType,
            spec as unknown as Record<string, unknown>,
          );
          ws.setEditingChart(null);
          await ws.refreshDashboards();
          ws.setActiveDashboardId(dashId);
          toast.success(`Saved "${spec.title}" to dashboard`);
          await navigate({
            to: '/$orgSlug/$projectSlug/dashboards',
            params: { orgSlug: ws.orgSlug, projectSlug: pslug },
          });
        } catch (err) {
          toast.error(err instanceof Error ? err.message : 'Failed to save chart');
        }
      }}
      onUpdateChart={async (chartId, spec) => {
        if (!ws.clientId) return;
        try {
          await trackdockApi.updateChart(
            ws.clientId,
            chartId,
            spec.title,
            spec.chartType,
            spec as unknown as Record<string, unknown>,
          );
          ws.setEditingChart(null);
          await ws.refreshDashboards();
          toast.success(`Updated "${spec.title}"`);
          await navigate({
            to: '/$orgSlug/$projectSlug/dashboards',
            params: { orgSlug: ws.orgSlug, projectSlug: pslug },
          });
        } catch (err) {
          toast.error(err instanceof Error ? err.message : 'Failed to update chart');
        }
      }}
    />
  );
}

const projectReportsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/reports',
  validateSearch: (search: Record<string, unknown>): { group?: string } => ({
    group: typeof search.group === 'string' ? search.group : undefined,
  }),
  component: ProjectReportsView,
});

const projectPagesRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/pages',
  component: function ProjectPagesView() {
    const ws = useWorkspace();
    const activeProj = ws.projects.find((p) => p.id === ws.projectId);
    return (
      <PagesPage
        clientId={ws.clientId}
        projectDomain={activeProj?.domain}
        projectType={activeProj?.project_type}
        range={ws.range}
        onChangeRange={ws.setRange}
        granularity={ws.granularity}
        onChangeGranularity={ws.setGranularity}
        refreshTick={ws.refreshTick}
        onRefresh={async () => {
          await ws.refreshProjects();
          ws.bumpRefresh();
        }}
      />
    );
  },
});

const projectRealtimeRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/realtime',
  component: function ProjectRealtimeView() {
    const ws = useWorkspace();
    const navigate = useNavigate();
    const pslug = ws.projectSlug ?? '';
    const activeProj = ws.projects.find((p) => p.id === ws.projectId);
    return (
      <RealtimePage
        clientId={ws.clientId}
        projectType={activeProj?.project_type}
        botFilter={ws.botFilter}
        onOpenProfile={(profileId) =>
          void navigate({
            to: '/$orgSlug/$projectSlug/profiles',
            params: { orgSlug: ws.orgSlug, projectSlug: pslug },
            search: { profile: profileId },
          })
        }
      />
    );
  },
});

const projectFunnelsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/funnels',
  component: function ProjectFunnelsView() {
    const t = useT();
    const ws = useWorkspace();
    const navigate = useNavigate();
    const pslug = ws.projectSlug ?? '';
    const activeProj = ws.projects.find((p) => p.id === ws.projectId);
    return (
      <ProjectPageFrame title={t('nav.funnels')} showRange>
        <FunnelsPage
          clientId={ws.clientId}
          projectType={activeProj?.project_type}
          range={ws.range}
          refreshTick={ws.refreshTick}
          dashboards={ws.dashboards}
          canWrite={ws.canWrite}
          onSaveToDashboard={async (dashId, spec) => {
            if (!ws.clientId) return;
            try {
              await trackdockApi.createChart(
                ws.clientId,
                dashId,
                spec.title,
                spec.chartType,
                spec as unknown as Record<string, unknown>,
              );
              await ws.refreshDashboards();
              ws.setActiveDashboardId(dashId);
              toast.success('Funnel pinned to dashboard');
              await navigate({
                to: '/$orgSlug/$projectSlug/dashboards',
                params: { orgSlug: ws.orgSlug, projectSlug: pslug },
              });
            } catch (err) {
              toast.error(err instanceof Error ? err.message : 'Failed to save funnel');
            }
          }}
        />
      </ProjectPageFrame>
    );
  },
});

const projectRetentionRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/retention',
  component: function ProjectRetentionView() {
    const t = useT();
    const ws = useWorkspace();
    const navigate = useNavigate();
    const pslug = ws.projectSlug ?? '';
    const activeProj = ws.projects.find((p) => p.id === ws.projectId);
    return (
      <ProjectPageFrame title={t('nav.retention')} showRange>
        <RetentionPage
          clientId={ws.clientId}
          projectType={activeProj?.project_type}
          range={ws.range}
          refreshTick={ws.refreshTick}
          dashboards={ws.dashboards}
          canWrite={ws.canWrite}
          onSaveToDashboard={async (dashId, spec) => {
            if (!ws.clientId) return;
            try {
              await trackdockApi.createChart(
                ws.clientId,
                dashId,
                spec.title,
                spec.chartType,
                spec as unknown as Record<string, unknown>,
              );
              await ws.refreshDashboards();
              ws.setActiveDashboardId(dashId);
              toast.success('Retention cohort pinned to dashboard');
              await navigate({
                to: '/$orgSlug/$projectSlug/dashboards',
                params: { orgSlug: ws.orgSlug, projectSlug: pslug },
              });
            } catch (err) {
              toast.error(err instanceof Error ? err.message : 'Failed to pin retention');
            }
          }}
        />
      </ProjectPageFrame>
    );
  },
});

const projectRevenueRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/revenue',
  component: function ProjectRevenueView() {
    const t = useT();
    const ws = useWorkspace();
    const navigate = useNavigate();
    const pslug = ws.projectSlug ?? '';
    return (
      <ProjectPageFrame title={t('nav.revenue')} showRange>
        <RevenuePage
          clientId={ws.clientId}
          range={ws.range}
          refreshTick={ws.refreshTick}
          onOpenProfile={(profileId) =>
            void navigate({
              to: '/$orgSlug/$projectSlug/profiles',
              params: { orgSlug: ws.orgSlug, projectSlug: pslug },
              search: { profile: profileId },
            })
          }
        />
      </ProjectPageFrame>
    );
  },
});

const projectEventsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/events',
  component: function ProjectEventsView() {
    const t = useT();
    const ws = useWorkspace();
    const navigate = useNavigate();
    const pslug = ws.projectSlug ?? '';
    return (
      <ProjectPageFrame title={t('nav.events')} showRange>
        <EventsPage
          clientId={ws.clientId}
          range={ws.range}
          botFilter={ws.botFilter}
          refreshTick={ws.refreshTick}
          onOpenProfile={(profileId) =>
            void navigate({
              to: '/$orgSlug/$projectSlug/profiles',
              params: { orgSlug: ws.orgSlug, projectSlug: pslug },
              search: { profile: profileId },
            })
          }
        />
      </ProjectPageFrame>
    );
  },
});

const projectSessionsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/sessions',
  component: function ProjectSessionsView() {
    const t = useT();
    const ws = useWorkspace();
    const navigate = useNavigate();
    const pslug = ws.projectSlug ?? '';
    const activeProj = ws.projects.find((p) => p.id === ws.projectId);
    return (
      <ProjectPageFrame title={t('nav.sessions')} showRange>
        <SessionsPage
          clientId={ws.clientId}
          projectType={activeProj?.project_type}
          range={ws.range}
          refreshTick={ws.refreshTick}
          onOpenProfile={(profileId) =>
            void navigate({
              to: '/$orgSlug/$projectSlug/profiles',
              params: { orgSlug: ws.orgSlug, projectSlug: pslug },
              search: { profile: profileId },
            })
          }
        />
      </ProjectPageFrame>
    );
  },
});

const projectProfilesRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/profiles',
  validateSearch: (search: Record<string, unknown>): { profile?: string } => ({
    profile: typeof search.profile === 'string' ? search.profile : undefined,
  }),
  component: function ProjectProfilesView() {
    const t = useT();
    const ws = useWorkspace();
    const { profile } = projectProfilesRoute.useSearch();
    return (
      <ProjectPageFrame title={t('nav.profiles')}>
        <ProfilesPage
          clientId={ws.clientId}
          refreshTick={ws.refreshTick}
          initialProfileId={profile ?? null}
          canManageOrg={ws.canManageOrg}
        />
      </ProjectPageFrame>
    );
  },
});

const projectReplaysRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/replays',
  component: function ProjectReplaysView() {
    const t = useT();
    const ws = useWorkspace();
    const navigate = useNavigate();
    const pslug = ws.projectSlug ?? '';
    return (
      <ProjectPageFrame title={t('nav.replays')} showRange>
        <ReplaysPage
          clientId={ws.clientId}
          range={ws.range}
          refreshTick={ws.refreshTick}
          onOpenProfile={(profileId) =>
            void navigate({
              to: '/$orgSlug/$projectSlug/profiles',
              params: { orgSlug: ws.orgSlug, projectSlug: pslug },
              search: { profile: profileId },
            })
          }
        />
      </ProjectPageFrame>
    );
  },
});

const projectGeoRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/geo',
  component: function ProjectGeoView() {
    const t = useT();
    const ws = useWorkspace();
    const activeProj = ws.projects.find((p) => p.id === ws.projectId);
    return (
      <ProjectPageFrame title={t('nav.aiGeo')} showRange>
        <GeoPage
          clientId={ws.clientId}
          projectDomain={activeProj?.domain}
          canWrite={ws.canWrite}
          range={ws.range}
          refreshTick={ws.refreshTick}
        />
      </ProjectPageFrame>
    );
  },
});

const projectAlertsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/alerts',
  component: function ProjectAlertsView() {
    const t = useT();
    const ws = useWorkspace();
    return (
      <ProjectPageFrame title={t('nav.alerts')}>
        <AlertsPage
          clientId={ws.clientId}
          refreshTick={ws.refreshTick}
          canWrite={ws.canWrite}
        />
      </ProjectPageFrame>
    );
  },
});

const projectSettingsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/settings',
  component: function ProjectSettingsView() {
    const t = useT();
    const ws = useWorkspace();
    const navigate = useNavigate();
    return (
      <ProjectPageFrame title={t('nav.settings')}>
        <SettingsPage
          key={ws.projectId}
          clientId={ws.clientId}
          projects={ws.projects}
          activeProjectId={ws.projectId ?? ''}
          orgs={ws.orgs}
          activeOrg={ws.activeOrg}
          authStatus={ws.authStatus}
          liveEngine={ws.liveEngine}
          topology={ws.topology}
          canManageOrg={ws.canManageOrg}
          canWrite={ws.canWrite}
          onRefreshProjects={ws.refreshProjects}
          onProjectDeleted={async () => {
            await ws.refreshProjects();
            await navigate({ to: '/$orgSlug', params: { orgSlug: ws.orgSlug } });
          }}
          onProjectTransferred={async (targetOrgSlug, projectSlug) => {
            await ws.refreshProjects();
            await navigate({
              to: '/$orgSlug/$projectSlug/settings',
              params: { orgSlug: targetOrgSlug, projectSlug },
            });
          }}
          onRefreshAuthAndOrgs={ws.refreshAuthAndOrgs}
          onOpenOrgTeam={() =>
            void navigate({ to: '/$orgSlug/members', params: { orgSlug: ws.orgSlug } })
          }
          onOpenAccount={() =>
            void navigate({ to: '/$orgSlug/account', params: { orgSlug: ws.orgSlug } })
          }
          onSignOut={ws.signOut}
        />
      </ProjectPageFrame>
    );
  },
});

// ---------------------------------------------------------------------------
// Assemble Route Tree & Export TanStack Router Provider
// ---------------------------------------------------------------------------

const routeTree = rootRoute.addChildren([
  indexRoute,
  adminRoute,
  accountRoute,
  loginRoute,
  inviteRoute,
  shareRoute,
  widgetCounterRoute,
  widgetBadgeRoute,
  widgetRealtimeRoute,
  orgRoute.addChildren([
    orgIndexRoute,
    orgMembersRoute,
    orgSettingsRoute,
    orgAccountRoute,
    orgAdminRoute,
    projectRoute.addChildren([
      projectIndexRoute,
      projectDashboardsRoute,
      projectReportsRoute,
      projectPagesRoute,
      projectRealtimeRoute,
      projectFunnelsRoute,
      projectRetentionRoute,
      projectRevenueRoute,
      projectEventsRoute,
      projectSessionsRoute,
      projectProfilesRoute,
      projectReplaysRoute,
      projectGeoRoute,
      projectAlertsRoute,
      projectSettingsRoute,
    ]),
  ]),
]);

function NotFoundPage() {
  const t = useT();
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-background p-6 text-center text-foreground">
      <div className="font-mono text-3xl font-semibold">404</div>
      <div className="text-sm font-medium">{t('router.notFoundTitle')}</div>
      <p className="max-w-xs text-xs text-muted-foreground">
        {t('router.notFoundDesc')}
      </p>
      <a
        href="/"
        className="rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium hover:bg-muted"
      >
        {t('router.goToWorkspace')}
      </a>
    </div>
  );
}

function RouteErrorFallback({ error, reset }: { error: unknown; reset: () => void }) {
  const t = useT();
  const message = error instanceof Error ? error.message : String(error ?? 'Unexpected error');
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 bg-background p-6 text-center text-foreground">
      <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-500 dark:text-rose-400">
        {message}
      </div>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="primary" onClick={() => reset()}>
          {t('common.retry')}
        </Button>
        <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
          {t('router.goToWorkspace')}
        </Button>
      </div>
    </div>
  );
}

export const router = createRouter({
  routeTree,
  defaultPreload: 'intent',
  defaultNotFoundComponent: NotFoundPage,
  defaultErrorComponent: RouteErrorFallback,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

export function TrackdockRouterApp() {
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
      <Toaster position="bottom-right" richColors closeButton />
    </QueryClientProvider>
  );
}
