import { useEffect, useState } from 'react';
import { Icon } from '@iconify/react';
import googleIcon from '@iconify-icons/logos/google-icon';
import githubSimpleIcon from '@iconify-icons/simple-icons/github';
import { Building2, KeyRound, Lock, Mail, Radar, ShieldCheck, UserPlus } from 'lucide-react';
import {
  Alert,
  AlertContent,
  AlertDescription,
  AlertIcon,
  AlertTitle,
} from '@/components/motion/alert';
import { AnimatedBadge } from '@/components/motion/animated-badge';
import { Button } from '@/components/motion/button/base';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/motion/card';
import { Input } from '@/components/motion/input';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import { LanguageSwitcher } from '@/components/language-switcher';
import {
  setStoredAuthToken,
  trackdockApi,
  type AuthStatusDto,
  type PublicInvitePreviewDto,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';

interface AuthPageProps {
  authStatus: AuthStatusDto | null;
  inviteToken?: string | null;
  canDismiss?: boolean;
  onDismiss?: () => void;
  onAuthenticated: (joinedOrgId?: string) => Promise<void>;
}

export function AuthPage({
  authStatus,
  inviteToken,
  canDismiss = false,
  onDismiss,
  onAuthenticated,
}: AuthPageProps) {
  const t = useT();
  const isFirstSetup = authStatus ? !authStatus.has_owner : false;
  const allowReg = authStatus?.allow_registration ?? true;
  const [mode, setMode] = useState<'login' | 'register'>(
    isFirstSetup || inviteToken ? 'register' : 'login',
  );

  // Switch automatically into Owner setup once `/v1/auth/status` finishes loading on a fresh instance.
  useEffect(() => {
    if (isFirstSetup) {
      setMode('register');
    }
  }, [isFirstSetup]);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [orgName, setOrgName] = useState('');
  const [invitePreview, setInvitePreview] = useState<PublicInvitePreviewDto | null>(null);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Consume one-time OAuth fragment parameters (`#oauth_code=...` or `#oauth_error=...`) on mount.
  useEffect(() => {
    const rawHash = window.location.hash.replace(/^#/, '');
    if (!rawHash) return;
    const params = new URLSearchParams(rawHash);
    const oauthCode = params.get('oauth_code');
    const oauthError = params.get('oauth_error');
    if (!oauthCode && !oauthError) return;

    // Immediately scrub the fragment so one-time codes never linger in browser history.
    window.history.replaceState(null, '', window.location.pathname + window.location.search);

    if (oauthError) {
      const errorKey =
        oauthError === 'access_denied'
          ? 'auth.oauth.error.access_denied'
          : oauthError === 'email_unverified'
            ? 'auth.oauth.error.email_unverified'
            : oauthError === 'registration_disabled'
              ? 'auth.oauth.error.registration_disabled'
              : oauthError === 'invite_email_mismatch'
                ? 'auth.oauth.error.invite_email_mismatch'
                : 'auth.oauth.error.generic';
      setError(t(errorKey));
      return;
    }

    if (oauthCode) {
      let cancelled = false;
      setSubmitting(true);
      setError('');
      void trackdockApi
        .authOAuthExchange(oauthCode)
        .then(async (res) => {
          if (cancelled) return;
          setStoredAuthToken(res.token);
          await onAuthenticated(res.joined_org_id ?? res.orgs[0]?.org.id);
        })
        .catch((err) => {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : t('auth.oauth.error.generic'));
          }
        })
        .finally(() => {
          if (!cancelled) setSubmitting(false);
        });
      return () => {
        cancelled = true;
      };
    }
  }, []);

  const oauthProviders = authStatus?.oauth_providers ?? [];

  const handleOAuthStart = (providerId: string) => {
    const query = inviteToken ? `?invite_token=${encodeURIComponent(inviteToken)}` : '';
    window.location.assign(`/v1/auth/oauth/${encodeURIComponent(providerId)}/start${query}`);
  };

  useEffect(() => {
    if (!inviteToken) {
      setInvitePreview(null);
      return;
    }
    let cancelled = false;
    void trackdockApi
      .getPublicInvite(inviteToken)
      .then((preview) => {
        if (cancelled) return;
        setInvitePreview(preview);
        if (preview.email && !email) {
          setEmail(preview.email);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Invitation link is invalid');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [inviteToken]);

  const handleAcceptWhileSignedIn = async () => {
    if (!inviteToken) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await trackdockApi.acceptOrgInvite(inviteToken);
      await onAuthenticated(res.joined_org_id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to accept invitation');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError('');
    try {
      if (mode === 'register') {
        const res = await trackdockApi.authRegister(email.trim(), name.trim(), password, {
          org_name: inviteToken ? undefined : orgName.trim() || undefined,
          invite_token: inviteToken || undefined,
        });
        setStoredAuthToken(res.token);
        await onAuthenticated(res.orgs[0]?.org.id);
      } else {
        const res = await trackdockApi.authLogin(email.trim(), password);
        setStoredAuthToken(res.token);
        if (inviteToken) {
          const accepted = await trackdockApi.acceptOrgInvite(inviteToken);
          await onAuthenticated(accepted.joined_org_id);
        } else {
          await onAuthenticated(res.orgs[0]?.org.id);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Authentication failed');
    } finally {
      setSubmitting(false);
    }
  };

  const alreadySignedIn = Boolean(authStatus?.authenticated && authStatus?.user);

  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center bg-background p-4 text-foreground">
      <div className="fixed top-4 right-4 z-10">
        <LanguageSwitcher compact={false} align="end" />
      </div>
      <div className="w-full max-w-md space-y-5">
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="flex size-10 items-center justify-center rounded-xl bg-foreground text-background">
            <Radar className="size-5" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight">Trackdock</h1>
          <p className="text-xs text-muted-foreground">
            {invitePreview
              ? t('auth.subtitle.invite', { orgName: invitePreview.org_name })
              : isFirstSetup
                ? t('auth.subtitle.setup')
                : t('auth.subtitle.login')}
          </p>
        </div>

        {invitePreview && (
          <Alert variant={invitePreview.expired || invitePreview.accepted ? 'warning' : 'info'}>
            <AlertIcon />
            <AlertContent>
              <AlertTitle className="flex items-center gap-2 text-xs">
                <Building2 className="size-3.5" />
                {invitePreview.org_name}
                <AnimatedBadge status="info" size="sm" showIcon={false}>
                  {invitePreview.role}
                </AnimatedBadge>
              </AlertTitle>
              <AlertDescription className="text-xs">
                {invitePreview.accepted
                  ? t('auth.inviteAccepted')
                  : invitePreview.expired
                    ? t('auth.inviteExpired')
                    : t('auth.invitedEmail', { email: invitePreview.email })}
              </AlertDescription>
            </AlertContent>
          </Alert>
        )}

        {error && (
          <Alert variant="destructive">
            <AlertIcon />
            <AlertContent>
              <AlertTitle className="text-xs">{t('auth.errorTitle')}</AlertTitle>
              <AlertDescription className="text-xs">{error}</AlertDescription>
            </AlertContent>
          </Alert>
        )}

        <Card size="compact">
          {alreadySignedIn && inviteToken && invitePreview ? (
            <>
              <CardHeader>
                <CardTitle className="text-sm">{t('auth.acceptTitle')}</CardTitle>
                <CardDescription>
                  {t('auth.signedInAs')} <span className="font-mono">{authStatus?.user?.email}</span>
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {!invitePreview.expired && !invitePreview.accepted && (
                  <Button
                    size="sm"
                    variant="primary"
                    className="w-full"
                    disabled={submitting}
                    onClick={handleAcceptWhileSignedIn}
                  >
                    <UserPlus className="size-3.5" />
                    {submitting
                      ? t('auth.joining')
                      : t('auth.joinAs', { orgName: invitePreview.org_name, role: invitePreview.role })}
                  </Button>
                )}
                {onDismiss && (
                  <Button size="sm" variant="ghost" className="w-full" onClick={onDismiss}>
                    {t('auth.backToWorkspace')}
                  </Button>
                )}
              </CardContent>
            </>
          ) : (
            <>
              <CardHeader className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <CardTitle className="text-sm">
                      {mode === 'register'
                        ? isFirstSetup
                          ? t('auth.claimOwner')
                          : t('auth.createAccount')
                        : t('auth.signIn')}
                    </CardTitle>
                    <CardDescription className="text-xs">
                      {mode === 'register'
                        ? inviteToken
                          ? t('auth.desc.inviteRegister')
                          : isFirstSetup
                            ? t('auth.desc.firstSetup')
                            : t('auth.desc.register')
                        : t('auth.desc.login')}
                    </CardDescription>
                  </div>
                </div>
                {!isFirstSetup && (allowReg || Boolean(inviteToken)) && (
                  <Tabs
                    value={mode}
                    onValueChange={(v) => {
                      setMode(v as 'login' | 'register');
                      setError('');
                    }}
                    variant="segment"
                  >
                    <TabsList className="w-full">
                      <TabsTrigger value="login" className="flex-1">
                        {t('auth.signIn')}
                      </TabsTrigger>
                      <TabsTrigger value="register" className="flex-1">
                        {t('auth.createAccount')}
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>
                )}
              </CardHeader>

              <CardContent>
                {oauthProviders.length > 0 && (
                  <div className="mb-4 space-y-2">
                    {oauthProviders.map((provider) => (
                      <Button
                        key={provider.id}
                        type="button"
                        size="sm"
                        variant="outline"
                        className="w-full justify-center gap-2"
                        disabled={submitting}
                        onClick={() => handleOAuthStart(provider.id)}
                      >
                        {provider.id === 'google' ? (
                          <Icon icon={googleIcon} className="size-3.5 shrink-0" />
                        ) : provider.id === 'github' ? (
                          <Icon icon={githubSimpleIcon} className="size-3.5 shrink-0" />
                        ) : (
                          <KeyRound className="size-3.5 shrink-0" />
                        )}
                        <span>{t('auth.oauth.continueWith', { provider: provider.name })}</span>
                      </Button>
                    ))}
                    <div className="relative py-1">
                      <div className="absolute inset-0 flex items-center">
                        <span className="w-full border-t border-border/70" />
                      </div>
                      <div className="relative flex justify-center text-[11px] uppercase">
                        <span className="bg-card px-2 text-muted-foreground">
                          {t('auth.oauth.orEmail')}
                        </span>
                      </div>
                    </div>
                  </div>
                )}

                <form onSubmit={handleSubmit} className="space-y-3 text-xs">
                  {mode === 'register' && (
                    <div>
                      <label htmlFor="auth-name" className="mb-1 block text-muted-foreground">{t('auth.fullName')}</label>
                      <Input id="auth-name"
                        value={name}
                        onChange={setName}
                        placeholder="Alex Chen"
                      />
                    </div>
                  )}

                  <div>
                    <label htmlFor="auth-email" className="mb-1 block text-muted-foreground">{t('auth.email')}</label>
                    <Input id="auth-email"
                      value={email}
                      onChange={setEmail}
                      leftIcon={<Mail className="size-3.5" />}
                      placeholder="you@company.test"
                    />
                  </div>

                  <div>
                    <label htmlFor="auth-password" className="mb-1 block text-muted-foreground">{t('auth.password')}</label>
                    <Input id="auth-password"
                      value={password}
                      onChange={setPassword}
                      type="password"
                      leftIcon={<Lock className="size-3.5" />}
                      placeholder="••••••••"
                    />
                  </div>

                  {mode === 'register' && !inviteToken && (
                    <div>
                      <label htmlFor="auth-orgName" className="mb-1 block text-muted-foreground">
                        {t('auth.orgName')} <span className="opacity-60">({t('common.optional')})</span>
                      </label>
                      <Input id="auth-orgName"
                        value={orgName}
                        onChange={setOrgName}
                        leftIcon={<Building2 className="size-3.5" />}
                        placeholder="Acme Analytics"
                      />
                    </div>
                  )}

                  <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    className="mt-2 w-full"
                    disabled={
                      submitting ||
                      !email.trim() ||
                      password.length < 8 ||
                      (mode === 'register' && !name.trim())
                    }
                  >
                    <ShieldCheck className="size-3.5" />
                    {submitting
                      ? t('auth.pleaseWait')
                      : mode === 'register'
                        ? inviteToken
                          ? t('auth.submit.inviteRegister')
                          : isFirstSetup
                            ? t('auth.submit.firstSetup')
                            : t('auth.submit.register')
                        : inviteToken
                          ? t('auth.submit.inviteLogin')
                          : t('auth.signIn')}
                  </Button>

                  {canDismiss && onDismiss && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="w-full"
                      onClick={onDismiss}
                    >
                      {t('auth.continueZeroAuth')}
                    </Button>
                  )}
                </form>
              </CardContent>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
