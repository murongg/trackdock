import { useEffect, useState } from 'react';
import { Icon } from '@iconify/react';
import googleIcon from '@iconify-icons/logos/google-icon';
import githubSimpleIcon from '@iconify-icons/simple-icons/github';
import {
  ArrowUpRight,
  Blocks,
  Building2,
  KeyRound,
  Layers,
  Lock,
  Mail,
  ShieldCheck,
  Sparkles,
  User,
  UserPlus,
} from 'lucide-react';
import {
  Alert,
  AlertContent,
  AlertDescription,
  AlertIcon,
  AlertTitle,
} from '@/components/motion/alert';
import { AnimatedBadge } from '@/components/motion/animated-badge';
import { Button } from '@/components/motion/button/base';
import { Input } from '@/components/motion/input';
import { ThemeToggle } from '@/components/motion/theme-toggle';
import { LanguageSwitcher } from '@/components/language-switcher';
import { TrackdockLogo } from '@/components/trackdock-logo';
import {
  setStoredAuthToken,
  trackdockApi,
  type AuthStatusDto,
  type PublicInvitePreviewDto,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';
import { cn } from '@/lib/utils';

interface AuthPageProps {
  authStatus: AuthStatusDto | null;
  inviteToken?: string | null;
  canDismiss?: boolean;
  onDismiss?: () => void;
  onAuthenticated: (joinedOrgId?: string) => Promise<void>;
}

const PREVIEW_EQ_BARS = [
  24, 34, 46, 38, 52, 60, 48, 66, 58, 72, 64, 78, 70, 84, 74, 68, 82, 90, 76, 86, 80, 92, 88, 100,
];

const PREVIEW_CHANNELS = [
  { label: 'ChatGPT', pct: 34, color: '#10b981' },
  { label: 'Claude', pct: 24, color: '#818cf8' },
  { label: 'Perplexity', pct: 19, color: '#06b6d4' },
  { label: 'Google', pct: 23, color: '#3b82f6' },
];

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
                : oauthError === 'provider_already_linked'
                  ? 'account.oauth.error.providerAlreadyLinked'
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

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    // Fall back to DOM FormData so browser/1Password pre-interaction autofill still submits cleanly.
    const form = new FormData(e.currentTarget);
    const resolvedEmail = (email || String(form.get('email') ?? '')).trim();
    const resolvedName = (name || String(form.get('name') ?? '')).trim();
    const resolvedPassword = password || String(form.get('password') ?? '');
    const resolvedOrgName = (orgName || String(form.get('organization') ?? '')).trim();
    if (!resolvedEmail || resolvedPassword.length < 8 || (mode === 'register' && !resolvedName)) {
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      if (mode === 'register') {
        const res = await trackdockApi.authRegister(resolvedEmail, resolvedName, resolvedPassword, {
          org_name: inviteToken ? undefined : resolvedOrgName || undefined,
          invite_token: inviteToken || undefined,
        });
        setStoredAuthToken(res.token);
        await onAuthenticated(res.orgs[0]?.org.id);
      } else {
        const res = await trackdockApi.authLogin(resolvedEmail, resolvedPassword);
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

  const headingTitle =
    alreadySignedIn && inviteToken && invitePreview
      ? t('auth.acceptTitle')
      : mode === 'register'
        ? isFirstSetup
          ? t('auth.claimOwner')
          : t('auth.createAccount')
        : t('auth.signIn');

  const headingDesc =
    alreadySignedIn && inviteToken && invitePreview
      ? `${t('auth.signedInAs')} ${authStatus?.user?.email ?? ''}`
      : invitePreview
        ? t('auth.subtitle.invite', { orgName: invitePreview.org_name })
        : mode === 'register'
          ? inviteToken
            ? t('auth.desc.inviteRegister')
            : isFirstSetup
              ? t('auth.desc.firstSetup')
              : t('auth.desc.register')
          : t('auth.desc.login');

  return (
    <div className="grid min-h-screen bg-background text-foreground lg:grid-cols-[1.18fr_1fr]">
      {/* Left Brand & Live Telemetry Showcase Stage */}
      <aside className="relative hidden flex-col justify-between overflow-hidden border-r border-border/80 bg-card p-10 xl:p-14 lg:flex">
        {/* Subtle atmospheric dot texture + restrained emerald/blue radial glow */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 opacity-[0.32] dark:opacity-[0.22]"
          style={{
            backgroundImage: 'radial-gradient(currentColor 0.8px, transparent 0.8px)',
            backgroundSize: '22px 22px',
            maskImage: 'radial-gradient(ellipse 85% 75% at 35% 45%, black 35%, transparent 100%)',
          }}
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-32 -left-24 size-[460px] rounded-full bg-emerald-500/[0.08] blur-[110px]"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -right-24 -bottom-32 size-[420px] rounded-full bg-blue-500/[0.08] blur-[110px]"
        />

        {/* Top Brand Wordmark */}
        <div className="relative z-10 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <TrackdockLogo className="size-9 shadow-sm" />
            <span className="text-base font-semibold tracking-tight">Trackdock</span>
          </div>
          <span className="inline-flex items-center gap-1.5 rounded-full border border-border/80 bg-background/70 px-3 py-1 text-[11px] font-medium text-muted-foreground backdrop-blur-sm">
            <Sparkles className="size-3 text-emerald-400" />
            {t('auth.hero.badge')}
          </span>
        </div>

        {/* Center Hero Copy + Telemetry Preview Deck */}
        <div className="relative z-10 my-auto max-w-xl space-y-8 py-8">
          <div className="space-y-3.5">
            <h1 className="text-3xl leading-[1.18] font-semibold tracking-tight text-foreground xl:text-[38px]">
              {t('auth.hero.headline')}
            </h1>
            <p className="max-w-lg text-sm leading-relaxed text-muted-foreground xl:text-[15px]">
              {t('auth.hero.subheadline')}
            </p>
          </div>

          {/* Signature Rounded Telemetry Preview Deck */}
          <div className="rounded-2xl border border-border/80 bg-background/85 p-5 shadow-[0_24px_80px_-32px_rgba(0,0,0,0.65)] backdrop-blur-md">
            <div className="flex items-center justify-between gap-2 pb-4">
              <div className="inline-flex items-center gap-2 text-xs font-medium text-foreground">
                <span className="relative flex size-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                  <span className="relative inline-flex size-2 rounded-full bg-emerald-400" />
                </span>
                <span>{t('auth.hero.previewLive')}</span>
              </div>
              <span className="rounded-full border border-border/80 bg-muted/30 px-2.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                ClickHouse · SSE · GEO
              </span>
            </div>

            {/* 3 Mini Metric Tiles */}
            <div className="grid grid-cols-3 gap-2.5">
              <div className="rounded-xl border border-border/80 bg-card p-3">
                <div className="text-[11px] text-muted-foreground">{t('auth.hero.previewOnline')}</div>
                <div className="mt-1.5 flex items-baseline justify-between gap-1">
                  <span className="font-mono text-lg font-semibold tracking-tight tabular-nums">128</span>
                  <span className="inline-flex items-center gap-0.5 font-mono text-[10px] text-emerald-400">
                    <ArrowUpRight className="size-2.5" />
                    24%
                  </span>
                </div>
              </div>
              <div className="rounded-xl border border-border/80 bg-card p-3">
                <div className="text-[11px] text-muted-foreground">{t('auth.hero.previewGeo')}</div>
                <div className="mt-1.5 flex items-baseline justify-between gap-1">
                  <span className="font-mono text-lg font-semibold tracking-tight tabular-nums">28.4%</span>
                  <span className="inline-flex items-center gap-0.5 font-mono text-[10px] text-indigo-400">
                    <ArrowUpRight className="size-2.5" />
                    9.2%
                  </span>
                </div>
              </div>
              <div className="rounded-xl border border-border/80 bg-card p-3">
                <div className="text-[11px] text-muted-foreground">{t('auth.hero.previewRevenue')}</div>
                <div className="mt-1.5 flex items-baseline justify-between gap-1">
                  <span className="font-mono text-lg font-semibold tracking-tight tabular-nums">$52.5K</span>
                  <span className="inline-flex items-center gap-0.5 font-mono text-[10px] text-emerald-400">
                    <ArrowUpRight className="size-2.5" />
                    18%
                  </span>
                </div>
              </div>
            </div>

            {/* Symmetrical 24-Capsule Equalizer */}
            <div className="mt-4 flex h-11 items-center gap-1.5" aria-hidden="true">
              {PREVIEW_EQ_BARS.map((pct, i) => {
                const isLast = i === PREVIEW_EQ_BARS.length - 1;
                return (
                  <div key={i} className="flex h-full flex-1 items-center justify-center">
                    <span
                      className={cn(
                        'w-full max-w-[9px] rounded-full',
                        isLast
                          ? 'bg-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.5)]'
                          : 'bg-zinc-400/45 dark:bg-zinc-600/75',
                      )}
                      style={{ height: `${pct}%` }}
                    />
                  </div>
                );
              })}
            </div>

            {/* Segmented AI & Search Attribution Bar */}
            <div className="mt-4 space-y-2 border-t border-border/70 pt-3.5">
              <div className="flex h-1.5 w-full gap-1 overflow-hidden rounded-full">
                {PREVIEW_CHANNELS.map((c) => (
                  <span
                    key={c.label}
                    className="h-full rounded-full"
                    style={{ width: `${c.pct}%`, backgroundColor: c.color }}
                  />
                ))}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] text-muted-foreground">
                {PREVIEW_CHANNELS.map((c) => (
                  <span key={c.label} className="inline-flex items-center gap-1.5">
                    <span
                      className="size-1.5 rounded-full"
                      style={{ backgroundColor: c.color }}
                    />
                    <span>{c.label}</span>
                    <span className="text-foreground/80 tabular-nums">{c.pct}%</span>
                  </span>
                ))}
              </div>
            </div>
          </div>
        </div>

        {/* Bottom 3 Capability Pillars */}
        <div className="relative z-10 grid grid-cols-3 gap-5 border-t border-border/70 pt-6">
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Layers className="size-3.5 text-emerald-400" />
              <span>{t('auth.hero.pillar1Title')}</span>
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t('auth.hero.pillar1Desc')}
            </p>
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <Blocks className="size-3.5 text-blue-400" />
              <span>{t('auth.hero.pillar2Title')}</span>
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t('auth.hero.pillar2Desc')}
            </p>
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <ShieldCheck className="size-3.5 text-indigo-400" />
              <span>{t('auth.hero.pillar3Title')}</span>
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {t('auth.hero.pillar3Desc')}
            </p>
          </div>
        </div>
      </aside>

      {/* Right Spacious Auth Form Canvas */}
      <main className="flex min-h-screen flex-col justify-between p-6 sm:p-10 xl:p-14">
        {/* Top Utility Header */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 lg:invisible">
            <TrackdockLogo className="size-8" />
            <span className="text-sm font-semibold tracking-tight">Trackdock</span>
          </div>

          <div className="flex items-center gap-2">
            <ThemeToggle variant="circle-blur" className="border-border/80 bg-card/80" />
            <LanguageSwitcher compact={false} align="end" />
          </div>
        </div>

        {/* Centered Auth Container */}
        <div className="mx-auto my-auto w-full max-w-[420px] space-y-6 py-8">
          <div className="space-y-2">
            <h2 className="text-2xl font-semibold tracking-tight text-foreground">
              {headingTitle}
            </h2>
            <p className="text-sm leading-relaxed text-muted-foreground">{headingDesc}</p>
          </div>

          {/* Mode Pill Switcher */}
          {!alreadySignedIn && !isFirstSetup && (allowReg || Boolean(inviteToken)) && (
            <div className="grid grid-cols-2 rounded-full border border-border/80 bg-muted/35 p-1 text-xs">
              <button
                type="button"
                onClick={() => {
                  setMode('login');
                  setError('');
                }}
                className={cn(
                  'cursor-pointer rounded-full py-2 font-medium transition-colors',
                  mode === 'login'
                    ? 'bg-card text-foreground shadow-sm ring-1 ring-border/80'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {t('auth.signIn')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('register');
                  setError('');
                }}
                className={cn(
                  'cursor-pointer rounded-full py-2 font-medium transition-colors',
                  mode === 'register'
                    ? 'bg-card text-foreground shadow-sm ring-1 ring-border/80'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {t('auth.createAccount')}
              </button>
            </div>
          )}

          {invitePreview && (
            <Alert
              variant={invitePreview.expired || invitePreview.accepted ? 'warning' : 'info'}
              className="rounded-2xl"
            >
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
            <Alert variant="destructive" className="rounded-2xl">
              <AlertIcon />
              <AlertContent>
                <AlertTitle className="text-xs">{t('auth.errorTitle')}</AlertTitle>
                <AlertDescription className="text-xs">{error}</AlertDescription>
              </AlertContent>
            </Alert>
          )}

          {alreadySignedIn && inviteToken && invitePreview ? (
            <div className="space-y-3 rounded-2xl border border-border/80 bg-card p-5">
              {!invitePreview.expired && !invitePreview.accepted && (
                <Button
                  size="md"
                  variant="primary"
                  className="w-full rounded-xl"
                  disabled={submitting}
                  onClick={handleAcceptWhileSignedIn}
                >
                  <UserPlus className="size-4" />
                  {submitting
                    ? t('auth.joining')
                    : t('auth.joinAs', {
                        orgName: invitePreview.org_name,
                        role: invitePreview.role,
                      })}
                </Button>
              )}
              {onDismiss && (
                <Button
                  size="md"
                  variant="ghost"
                  className="w-full rounded-xl"
                  onClick={onDismiss}
                >
                  {t('auth.backToWorkspace')}
                </Button>
              )}
            </div>
          ) : (
            <div className="space-y-5">
              {/* OAuth SSO Providers */}
              {oauthProviders.length > 0 && (
                <div className="space-y-3">
                  <div className="grid gap-2.5">
                    {oauthProviders.map((provider) => (
                      <Button
                        key={provider.id}
                        type="button"
                        size="md"
                        variant="outline"
                        className="h-10 w-full justify-center gap-2.5 rounded-xl text-sm"
                        disabled={submitting}
                        onClick={() => handleOAuthStart(provider.id)}
                      >
                        {provider.id === 'google' ? (
                          <Icon icon={googleIcon} className="size-4 shrink-0" />
                        ) : provider.id === 'github' ? (
                          <Icon icon={githubSimpleIcon} className="size-4 shrink-0" />
                        ) : (
                          <KeyRound className="size-4 shrink-0" />
                        )}
                        <span>{t('auth.oauth.continueWith', { provider: provider.name })}</span>
                      </Button>
                    ))}
                  </div>
                  <div className="relative py-1">
                    <div className="absolute inset-0 flex items-center">
                      <span className="w-full border-t border-border/80" />
                    </div>
                    <div className="relative flex justify-center text-[11px] uppercase">
                      <span className="bg-background px-3 text-muted-foreground">
                        {t('auth.oauth.orEmail')}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {/* Email & Password Form — keyed by mode so password managers re-classify login vs signup */}
              <form key={mode} method="post" autoComplete="on" onSubmit={handleSubmit} className="space-y-4">
                {mode === 'register' && (
                  <div className="space-y-1.5">
                    <label htmlFor="auth-name" className="block text-xs font-medium text-foreground/90">
                      {t('auth.fullName')}
                    </label>
                    <Input
                      id="auth-name"
                      name="name"
                      type="text"
                      autoComplete="name"
                      required
                      value={name}
                      onChange={setName}
                      leftIcon={<User className="size-4" />}
                      placeholder="Alex Chen"
                    />
                  </div>
                )}

                <div className="space-y-1.5">
                  <label htmlFor="auth-email" className="block text-xs font-medium text-foreground/90">
                    {t('auth.email')}
                  </label>
                  <Input
                    id="auth-email"
                    name="email"
                    type="email"
                    inputMode="email"
                    autoComplete="username"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    required
                    value={email}
                    onChange={setEmail}
                    leftIcon={<Mail className="size-4" />}
                    placeholder="you@company.test"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="auth-password" className="block text-xs font-medium text-foreground/90">
                    {t('auth.password')}
                  </label>
                  <Input
                    id="auth-password"
                    name="password"
                    type="password"
                    autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                    minLength={8}
                    required
                    value={password}
                    onChange={setPassword}
                    leftIcon={<Lock className="size-4" />}
                    placeholder="••••••••"
                  />
                </div>

                {mode === 'register' && !inviteToken && (
                  <div className="space-y-1.5">
                    <label htmlFor="auth-orgName" className="block text-xs font-medium text-foreground/90">
                      {t('auth.orgName')}{' '}
                      <span className="font-normal text-muted-foreground">
                        ({t('common.optional')})
                      </span>
                    </label>
                    <Input
                      id="auth-orgName"
                      name="organization"
                      type="text"
                      autoComplete="organization"
                      value={orgName}
                      onChange={setOrgName}
                      leftIcon={<Building2 className="size-4" />}
                      placeholder="Acme Analytics"
                    />
                  </div>
                )}

                <Button
                  type="submit"
                  size="md"
                  variant="primary"
                  className="mt-2 h-11 w-full rounded-xl text-sm font-medium"
                  disabled={submitting}
                >
                  <ShieldCheck className="size-4" />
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
                    className="w-full rounded-xl text-xs"
                    onClick={onDismiss}
                  >
                    {t('auth.continueZeroAuth')}
                  </Button>
                )}
              </form>
            </div>
          )}
        </div>

        {/* Bottom Grounded Footer */}
        <footer className="text-center text-xs text-muted-foreground/75">
          {t('auth.footerNote')}
        </footer>
      </main>
    </div>
  );
}
