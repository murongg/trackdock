import { useCallback, useEffect, useMemo, useState } from 'react';
import { Icon } from '@iconify/react';
import googleIcon from '@iconify-icons/logos/google-icon';
import githubSimpleIcon from '@iconify-icons/simple-icons/github';
import {
  KeyRound,
  Link2,
  Lock,
  ShieldCheck,
  User,
} from 'lucide-react';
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
import { DeleteButton } from '@/components/motion/delete-button';
import { Input } from '@/components/motion/input';
import { RefreshButton } from '@/components/motion/refresh-button';
import { PageStickyHeader, SidebarToggle } from '@/components/openpanel-layout';
import {
  trackdockApi,
  type AccountInfoDto,
  type AuthUserDto,
  type OAuthProviderDto,
  type UserOAuthAccountDto,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';

interface AccountPageProps {
  currentUser: AuthUserDto;
  returnTo: string;
  onAuthChanged: () => Promise<void>;
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

function providerDisplayName(id: string, providers: OAuthProviderDto[]): string {
  const found = providers.find((p) => p.id === id);
  if (found) return found.name;
  if (id === 'github') return 'GitHub';
  if (id === 'google') return 'Google';
  if (id === 'oidc') return 'SSO';
  return id;
}

function ProviderIcon({ id }: { id: string }) {
  if (id === 'google') return <Icon icon={googleIcon} className="size-4 shrink-0" />;
  if (id === 'github') return <Icon icon={githubSimpleIcon} className="size-4 shrink-0" />;
  return <KeyRound className="size-4 shrink-0 text-muted-foreground" />;
}

export function AccountPage({
  currentUser,
  returnTo,
  onAuthChanged,
}: AccountPageProps) {
  const t = useT();
  const [account, setAccount] = useState<AccountInfoDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [bannerError, setBannerError] = useState('');
  const [bannerSuccess, setBannerSuccess] = useState('');

  const [displayName, setDisplayName] = useState(currentUser.name);
  const [savingName, setSavingName] = useState(false);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);
  const [linkingProvider, setLinkingProvider] = useState<string | null>(null);

  const loadAccount = useCallback(async () => {
    setLoading(true);
    try {
      const data = await trackdockApi.getAccount();
      setAccount(data);
      setDisplayName(data.user.name);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : t('account.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadAccount();
  }, [loadAccount]);

  // Consume OAuth link callback fragments (`#oauth_linked=...` / `#oauth_link_error=...`) on mount.
  useEffect(() => {
    const rawHash = window.location.hash.replace(/^#/, '');
    if (!rawHash) return;
    const params = new URLSearchParams(rawHash);
    const linked = params.get('oauth_linked');
    const linkError = params.get('oauth_link_error');
    if (!linked && !linkError) return;

    window.history.replaceState(null, '', window.location.pathname + window.location.search);

    if (linked) {
      const label = providerDisplayName(linked, account?.oauth_providers ?? []);
      const msg = t('account.oauth.linkedSuccess', { provider: label });
      setBannerSuccess(msg);
      setBannerError('');
      toast.success(msg);
      void loadAccount();
      return;
    }

    if (linkError) {
      const key =
        linkError === 'already_linked_other'
          ? 'account.oauth.error.alreadyLinkedOther'
          : linkError === 'provider_already_linked'
            ? 'account.oauth.error.providerAlreadyLinked'
            : linkError === 'access_denied'
              ? 'auth.oauth.error.access_denied'
              : linkError === 'email_unverified'
                ? 'auth.oauth.error.email_unverified'
                : 'account.oauth.error.generic';
      const msg = t(key);
      setBannerError(msg);
      setBannerSuccess('');
      toast.error(msg);
    }
  }, []);

  const linkedByProvider = useMemo(() => {
    const map = new Map<string, UserOAuthAccountDto>();
    for (const item of account?.oauth_accounts ?? []) {
      map.set(item.provider, item);
    }
    return map;
  }, [account]);

  const providerRows = useMemo(() => {
    const configured = account?.oauth_providers ?? [];
    const seen = new Set<string>();
    const rows: Array<{
      id: string;
      name: string;
      configured: boolean;
      linked: UserOAuthAccountDto | null;
    }> = [];

    for (const p of configured) {
      seen.add(p.id);
      rows.push({
        id: p.id,
        name: p.name,
        configured: true,
        linked: linkedByProvider.get(p.id) ?? null,
      });
    }
    // Keep previously linked providers visible even if the server later disables their env config.
    for (const link of account?.oauth_accounts ?? []) {
      if (!seen.has(link.provider)) {
        seen.add(link.provider);
        rows.push({
          id: link.provider,
          name: providerDisplayName(link.provider, configured),
          configured: false,
          linked: link,
        });
      }
    }
    return rows;
  }, [account, linkedByProvider]);

  const canUnlinkAny = Boolean(
    account && (account.has_password || account.oauth_accounts.length > 1),
  );

  const handleSaveName = async () => {
    const trimmed = displayName.trim();
    if (!trimmed) return;
    setSavingName(true);
    setBannerError('');
    try {
      const res = await trackdockApi.updateAccount(trimmed);
      setAccount((prev) => (prev ? { ...prev, user: res.user } : prev));
      toast.success(t('account.profileSaved'));
      await onAuthChanged();
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('org.updateFailed');
      setBannerError(msg);
      toast.error(msg);
    } finally {
      setSavingName(false);
    }
  };

  const handleStartLink = async (providerId: string) => {
    setLinkingProvider(providerId);
    setBannerError('');
    setBannerSuccess('');
    try {
      const { url } = await trackdockApi.startOAuthLink(providerId, returnTo);
      window.location.assign(url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('account.oauth.error.generic');
      setBannerError(msg);
      toast.error(msg);
      setLinkingProvider(null);
    }
  };

  const handleUnlink = async (providerId: string, providerName: string) => {
    setBannerError('');
    setBannerSuccess('');
    try {
      const res = await trackdockApi.unlinkOAuthAccount(providerId);
      setAccount((prev) => (prev ? { ...prev, oauth_accounts: res.oauth_accounts } : prev));
      toast.success(t('account.oauth.unlinkedSuccess', { provider: providerName }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('account.oauth.error.generic');
      setBannerError(msg);
      toast.error(msg);
    }
  };

  const handleUpdatePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setBannerError('');
    if (newPassword.length < 8) {
      setBannerError(t('account.password.minLength'));
      return;
    }
    if (newPassword !== confirmPassword) {
      setBannerError(t('account.password.mismatch'));
      return;
    }
    if (account?.has_password && !currentPassword) {
      setBannerError(t('account.password.currentRequired'));
      return;
    }
    setSavingPassword(true);
    try {
      await trackdockApi.updateAccountPassword({
        current_password: account?.has_password ? currentPassword : undefined,
        new_password: newPassword,
      });
      setAccount((prev) => (prev ? { ...prev, has_password: true } : prev));
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      toast.success(t('account.password.saved'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('org.updateFailed');
      setBannerError(msg);
      toast.error(msg);
    } finally {
      setSavingPassword(false);
    }
  };

  const activeUser = account?.user ?? currentUser;

  return (
    <div className="min-h-full">
      <PageStickyHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <SidebarToggle />
            <h1 className="text-sm font-semibold tracking-tight">{t('account.title')}</h1>
            {activeUser.is_instance_admin && (
              <AnimatedBadge status="success" size="sm" showIcon={false}>
                <span className="inline-flex items-center gap-1">
                  <ShieldCheck className="size-3 shrink-0" />
                  <span>{t('admin.superAdminBadge')}</span>
                </span>
              </AnimatedBadge>
            )}
          </div>
          <RefreshButton onRefresh={() => loadAccount()} />
        </div>
      </PageStickyHeader>

      <div className="max-w-2xl space-y-5 p-5">
        <p className="text-xs text-muted-foreground">{t('account.subtitle')}</p>

        {bannerError && (
          <Alert variant="destructive">
            <AlertIcon />
            <AlertContent>
              <AlertTitle className="text-xs">{t('common.error')}</AlertTitle>
              <AlertDescription className="text-xs">{bannerError}</AlertDescription>
            </AlertContent>
          </Alert>
        )}

        {bannerSuccess && (
          <Alert variant="success">
            <AlertIcon />
            <AlertContent>
              <AlertTitle className="text-xs">{bannerSuccess}</AlertTitle>
            </AlertContent>
          </Alert>
        )}

        {/* 1. Personal Profile */}
        <Card size="compact">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <User className="size-4 text-muted-foreground" />
              {t('account.profileTitle')}
            </CardTitle>
            <CardDescription className="font-mono text-[11px]">
              {activeUser.email}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            <div>
              <label className="mb-1 block text-muted-foreground">
                {t('account.displayNameLabel')}
              </label>
              <div className="flex items-center gap-2">
                <div className="flex-1">
                  <Input
                    value={displayName}
                    onChange={setDisplayName}
                    placeholder={t('settings.auth.displayNamePlaceholder')}
                  />
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={
                    savingName ||
                    !displayName.trim() ||
                    displayName.trim() === activeUser.name
                  }
                  onClick={() => void handleSaveName()}
                >
                  {savingName ? t('common.saving') : t('common.save')}
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* 2. Connected Accounts (GitHub / Google / OIDC Mutual Binding) */}
        <Card size="compact">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <Link2 className="size-4 text-muted-foreground" />
              {t('account.oauth.title')}
            </CardTitle>
            <CardDescription>{t('account.oauth.desc')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            {loading && !account ? (
              <div className="py-4 text-center text-muted-foreground">{t('common.loading')}</div>
            ) : providerRows.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border bg-muted/20 p-4 text-muted-foreground">
                {t('account.oauth.noneConfigured')}
              </div>
            ) : (
              <>
                <div className="divide-y divide-border/70 rounded-lg border border-border/80">
                  {providerRows.map((row) => {
                    const linked = row.linked;
                    const detailParts: string[] = [];
                    if (linked?.provider_username) {
                      detailParts.push(
                        row.id === 'github'
                          ? `@${linked.provider_username}`
                          : linked.provider_username,
                      );
                    }
                    if (linked?.provider_email) {
                      detailParts.push(linked.provider_email);
                    }
                    return (
                      <div
                        key={row.id}
                        className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-3"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border/80 bg-muted/40">
                            <ProviderIcon id={row.id} />
                          </div>
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-foreground">{row.name}</span>
                              {linked ? (
                                <AnimatedBadge status="success" size="sm" showIcon={false}>
                                  {t('account.oauth.connected')}
                                </AnimatedBadge>
                              ) : (
                                <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                                  {t('account.oauth.notConnected')}
                                </AnimatedBadge>
                              )}
                            </div>
                            <div className="truncate font-mono text-[11px] text-muted-foreground">
                              {linked
                                ? detailParts.length > 0
                                  ? `${detailParts.join(' · ')} · ${formatDate(linked.created_at_ms)}`
                                  : formatDate(linked.created_at_ms)
                                : t('account.oauth.connectHint', { provider: row.name })}
                            </div>
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          {linked ? (
                            canUnlinkAny ? (
                              <DeleteButton
                                onDelete={() => handleUnlink(row.id, row.name)}
                                labels={{
                                  delete: t('account.oauth.disconnect'),
                                  confirm: t('account.oauth.confirmDisconnect'),
                                }}
                              />
                            ) : (
                              <Button size="sm" variant="outline" disabled>
                                {t('account.oauth.disconnect')}
                              </Button>
                            )
                          ) : row.configured ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={linkingProvider !== null}
                              onClick={() => void handleStartLink(row.id)}
                            >
                              {linkingProvider === row.id
                                ? t('common.loading')
                                : t('account.oauth.connect', { provider: row.name })}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {account && !canUnlinkAny && account.oauth_accounts.length > 0 && (
                  <p className="text-[11px] text-muted-foreground">
                    {t('account.oauth.lockoutHint')}
                  </p>
                )}
              </>
            )}
          </CardContent>
        </Card>

        {/* 3. Password & Sign-In Security */}
        <Card size="compact">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-2 text-sm">
                <Lock className="size-4 text-muted-foreground" />
                {account?.has_password
                  ? t('account.password.changeTitle')
                  : t('account.password.setTitle')}
              </CardTitle>
              {account && (
                <AnimatedBadge
                  status={account.has_password ? 'success' : 'neutral'}
                  size="sm"
                  showIcon={false}
                >
                  {account.has_password
                    ? t('account.password.statusSet')
                    : t('account.password.statusNotSet')}
                </AnimatedBadge>
              )}
            </div>
            <CardDescription>
              {account?.has_password
                ? t('account.password.changeDesc')
                : t('account.password.setDesc')}
            </CardDescription>
          </CardHeader>
          <CardContent className="text-xs">
            <form className="space-y-3" onSubmit={(e) => void handleUpdatePassword(e)}>
              {account?.has_password && (
                <div>
                  <label className="mb-1 block text-muted-foreground">
                    {t('account.password.currentLabel')}
                  </label>
                  <Input
                    type="password"
                    autoComplete="current-password"
                    value={currentPassword}
                    onChange={setCurrentPassword}
                    placeholder="••••••••"
                  />
                </div>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-muted-foreground">
                    {t('account.password.newLabel')}
                  </label>
                  <Input
                    type="password"
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={setNewPassword}
                    placeholder="••••••••"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-muted-foreground">
                    {t('account.password.confirmLabel')}
                  </label>
                  <Input
                    type="password"
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={setConfirmPassword}
                    placeholder="••••••••"
                  />
                </div>
              </div>
              <div className="flex justify-end">
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  disabled={savingPassword || !newPassword || !confirmPassword}
                >
                  {savingPassword
                    ? t('common.saving')
                    : account?.has_password
                      ? t('account.password.changeBtn')
                      : t('account.password.setBtn')}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
