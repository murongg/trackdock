import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Award,
  ExternalLink,
  Palette,
  Radio,
  Sun,
  Moon,
} from 'lucide-react';
import { toast } from '@/components/motion/animated-toast-stack';
import { Button } from '@/components/motion/button/base';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/motion/card';
import { CodeBlock } from '@/components/agents/code-block';
import { CopyButton } from '@/components/motion/copy-button';
import { Input } from '@/components/motion/input';
import { Switch } from '@/components/motion/switch';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import {
  trackdockApi,
  type ProjectWidgetDto,
  type WidgetOptionsDto,
  type WidgetType,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';
import {
  DEFAULT_WIDGET_ACCENT,
  WIDGET_ACCENT_PRESETS,
  buildBadgeMarkdownSnippet,
  buildBadgeSvgUrl,
  buildWidgetEmbedUrl,
  buildWidgetIframeSnippet,
  buildWidgetReactSnippet,
  buildWidgetSolidSnippet,
  buildWidgetVueSnippet,
  buildWidgetWebComponentSnippet,
  sanitizeWidgetHex,
  type BadgeStyle,
  type BadgeTheme,
  type CounterVariant,
  type WidgetSurface,
  type WidgetTheme,
} from '@/lib/widgets';
import { cn } from '@/lib/utils';

const DEFAULT_OPTIONS: WidgetOptionsDto = {
  show_countries: true,
  show_referrers: true,
  show_paths: false,
  show_branding: true,
};

interface WidgetsSettingsPanelProps {
  clientId: string;
  canWrite: boolean;
}

export function WidgetsSettingsPanel({ clientId, canWrite }: WidgetsSettingsPanelProps) {
  const t = useT();
  const [widgets, setWidgets] = useState<Partial<Record<WidgetType, ProjectWidgetDto>>>({});
  const [loading, setLoading] = useState(true);
  const [savingType, setSavingType] = useState<WidgetType | null>(null);

  // Shared appearance controls (preview + generated embed snippets update live)
  const [theme, setTheme] = useState<WidgetTheme>('auto');
  const [badgeTheme, setBadgeTheme] = useState<BadgeTheme>('auto');
  const [surface, setSurface] = useState<WidgetSurface>('card');
  const [accentInput, setAccentInput] = useState(DEFAULT_WIDGET_ACCENT);
  const [previewStage, setPreviewStage] = useState<'dark' | 'light'>('dark');

  // Per-widget snippet options
  const [counterVariant, setCounterVariant] = useState<CounterVariant>('pill');
  const [counterLabel, setCounterLabel] = useState('');
  const [badgeStyle, setBadgeStyle] = useState<BadgeStyle>('card');
  const [badgeLabel, setBadgeLabel] = useState('');
  const [rtCodeTab, setRtCodeTab] = useState<'iframe' | 'react' | 'vue' | 'solid' | 'web'>('iframe');
  const [cntCodeTab, setCntCodeTab] = useState<'iframe' | 'react' | 'vue' | 'solid' | 'web'>('iframe');
  const [bdgCodeTab, setBdgCodeTab] = useState<'iframe' | 'markdown' | 'react' | 'vue' | 'solid' | 'web'>('iframe');

  const accent = useMemo(
    () => sanitizeWidgetHex(accentInput, DEFAULT_WIDGET_ACCENT),
    [accentInput],
  );
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://analytics.trackdock.dev';

  const loadWidgets = useCallback(async () => {
    if (!clientId) return;
    setLoading(true);
    try {
      const res = await trackdockApi.listWidgets(clientId);
      const map: Partial<Record<WidgetType, ProjectWidgetDto>> = {};
      for (const w of res.widgets) {
        map[w.widget_type] = w;
      }
      setWidgets(map);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load widgets');
    } finally {
      setLoading(false);
    }
  }, [clientId]);

  useEffect(() => {
    void loadWidgets();
  }, [loadWidgets]);

  const updateWidget = async (
    type: WidgetType,
    enabled: boolean,
    options?: WidgetOptionsDto,
  ) => {
    if (!canWrite) return;
    setSavingType(type);
    try {
      const saved = await trackdockApi.upsertWidget(clientId, type, {
        enabled,
        options: options ?? widgets[type]?.options ?? DEFAULT_OPTIONS,
      });
      setWidgets((prev) => ({ ...prev, [type]: saved }));
      toast.success(enabled ? t('settings.widgets.enabledToast') : t('settings.widgets.disabledToast'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update widget');
    } finally {
      setSavingType(null);
    }
  };

  const rtWidget = widgets.realtime;
  const cntWidget = widgets.counter;
  const bdgWidget = widgets.badge;
  const rtOpts = rtWidget?.options ?? DEFAULT_OPTIONS;
  const cntOpts = cntWidget?.options ?? DEFAULT_OPTIONS;
  const bdgOpts = bdgWidget?.options ?? DEFAULT_OPTIONS;

  const previewThemeParam: WidgetTheme =
    theme === 'auto' ? previewStage : theme;
  const previewBadgeThemeParam: BadgeTheme =
    badgeTheme === 'auto' ? previewStage : badgeTheme;

  // Generated embed URLs for copy/paste (respects user's chosen `auto` / `light` / `dark` and branding toggle)
  const rtEmbedUrl = rtWidget?.enabled
    ? buildWidgetEmbedUrl(origin, 'realtime', rtWidget.token, {
        theme,
        bg: surface,
        color: accent,
        showBranding: rtOpts.show_branding,
      })
    : '';
  const rtPreviewUrl = rtWidget?.enabled
    ? buildWidgetEmbedUrl(origin, 'realtime', rtWidget.token, {
        theme: previewThemeParam,
        bg: surface,
        color: accent,
        showBranding: rtOpts.show_branding,
      })
    : '';
  const cntEmbedUrl = cntWidget?.enabled
    ? buildWidgetEmbedUrl(origin, 'counter', cntWidget.token, {
        theme,
        bg: surface,
        color: accent,
        style: counterVariant,
        label: counterLabel,
        showBranding: cntOpts.show_branding,
      })
    : '';
  const cntPreviewUrl = cntWidget?.enabled
    ? buildWidgetEmbedUrl(origin, 'counter', cntWidget.token, {
        theme: previewThemeParam,
        bg: surface,
        color: accent,
        style: counterVariant,
        label: counterLabel,
        showBranding: cntOpts.show_branding,
      })
    : '';
  const bdgEmbedUrl = bdgWidget?.enabled
    ? buildWidgetEmbedUrl(origin, 'badge', bdgWidget.token, {
        theme: badgeTheme,
        color: accent,
        label: badgeLabel,
        showBranding: bdgOpts.show_branding,
      })
    : '';
  const bdgSvgUrl = bdgWidget?.enabled
    ? buildBadgeSvgUrl(origin, bdgWidget.token, {
        style: badgeStyle,
        theme: badgeTheme,
        color: accent,
        label: badgeLabel,
      })
    : '';
  const bdgSvgPreviewUrl = bdgWidget?.enabled
    ? buildBadgeSvgUrl(origin, bdgWidget.token, {
        style: badgeStyle,
        theme: previewBadgeThemeParam,
        color: accent,
        label: badgeLabel,
      })
    : '';

  const stageBgClass =
    previewStage === 'dark'
      ? 'border-zinc-800 bg-zinc-950 text-zinc-100'
      : 'border-zinc-200 bg-zinc-100 text-zinc-900';

  if (loading) {
    return (
      <div className="py-12 text-center text-xs text-muted-foreground">
        {t('common.loading')}
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Shared Appearance Studio */}
      <Card size="compact">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2 text-sm">
                <Palette className="size-4 text-emerald-500" />
                {t('settings.widgets.appearanceTitle')}
              </CardTitle>
              <CardDescription>{t('settings.widgets.appearanceDesc')}</CardDescription>
            </div>
            <div className="inline-flex items-center gap-1 rounded-lg border border-border bg-muted/40 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setPreviewStage('dark')}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors',
                  previewStage === 'dark'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <Moon className="size-3" />
                {t('settings.widgets.stageDark')}
              </button>
              <button
                type="button"
                onClick={() => setPreviewStage('light')}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 font-medium transition-colors',
                  previewStage === 'light'
                    ? 'bg-background text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <Sun className="size-3" />
                {t('settings.widgets.stageLight')}
              </button>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <div className="flex flex-wrap items-center gap-5 text-xs">
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-muted-foreground">
                {t('settings.widgets.themeLabel')}
              </div>
              <Tabs
                value={theme}
                onValueChange={(v) => {
                  const next = v as WidgetTheme;
                  setTheme(next);
                  if (badgeTheme !== 'accent') setBadgeTheme(next);
                }}
              >
                <TabsList>
                  <TabsTrigger value="auto">{t('settings.widgets.themeAuto')}</TabsTrigger>
                  <TabsTrigger value="light">{t('settings.widgets.themeLight')}</TabsTrigger>
                  <TabsTrigger value="dark">{t('settings.widgets.themeDark')}</TabsTrigger>
                </TabsList>
              </Tabs>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-muted-foreground">
                {t('settings.widgets.surfaceLabel')}
              </div>
              <Tabs value={surface} onValueChange={(v) => setSurface(v as WidgetSurface)}>
                <TabsList>
                  <TabsTrigger value="card">{t('settings.widgets.surfaceCard')}</TabsTrigger>
                  <TabsTrigger value="transparent">{t('settings.widgets.surfaceTransparent')}</TabsTrigger>
                </TabsList>
              </Tabs>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-muted-foreground">
                {t('settings.widgets.accentLabel')}
              </div>
              <div className="flex items-center gap-2">
                <div className="flex items-center gap-1.5 rounded-full border border-border bg-muted/40 px-2 py-1">
                  {WIDGET_ACCENT_PRESETS.map((preset) => (
                    <button
                      key={preset.hex}
                      type="button"
                      title={preset.label}
                      aria-label={preset.label}
                      onClick={() => setAccentInput(preset.hex)}
                      className={cn(
                        'size-4 cursor-pointer rounded-full border-2 transition-transform hover:scale-110',
                        accent === preset.hex ? 'border-foreground scale-110' : 'border-transparent',
                      )}
                      style={{ backgroundColor: preset.hex }}
                    />
                  ))}
                </div>
                <div className="w-24">
                  <Input
                    size="sm"
                    value={accentInput}
                    onChange={setAccentInput}
                    placeholder="#10b981"
                    className="font-mono text-xs"
                  />
                </div>
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* 1. Realtime 30-Minute Widget */}
      <Card size="compact">
        <CardHeader>
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-1">
              <CardTitle className="flex items-center gap-2 text-sm">
                <Activity className="size-4 text-emerald-500" />
                {t('settings.widgets.realtimeTitle')}
              </CardTitle>
              <CardDescription>{t('settings.widgets.realtimeDesc')}</CardDescription>
            </div>
            <Switch
              checked={Boolean(rtWidget?.enabled)}
              disabled={!canWrite || savingType === 'realtime'}
              ariaLabel={t('settings.widgets.realtimeTitle')}
              onCheckedChange={(next) => void updateWidget('realtime', next)}
            />
          </div>
        </CardHeader>
        {rtWidget?.enabled && (
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-center gap-5 rounded-lg border border-border bg-muted/20 px-3.5 py-2.5 text-xs">
              <Switch
                checked={rtOpts.show_countries}
                disabled={!canWrite || savingType === 'realtime'}
                label={t('settings.widgets.optCountries')}
                onCheckedChange={(checked) =>
                  void updateWidget('realtime', true, { ...rtOpts, show_countries: checked })
                }
              />
              <Switch
                checked={rtOpts.show_referrers}
                disabled={!canWrite || savingType === 'realtime'}
                label={t('settings.widgets.optReferrers')}
                onCheckedChange={(checked) =>
                  void updateWidget('realtime', true, { ...rtOpts, show_referrers: checked })
                }
              />
              <Switch
                checked={rtOpts.show_paths}
                disabled={!canWrite || savingType === 'realtime'}
                label={t('settings.widgets.optPaths')}
                onCheckedChange={(checked) =>
                  void updateWidget('realtime', true, { ...rtOpts, show_paths: checked })
                }
              />
              <Switch
                checked={rtOpts.show_branding}
                disabled={!canWrite || savingType === 'realtime'}
                label={t('settings.widgets.optBranding')}
                onCheckedChange={(checked) =>
                  void updateWidget('realtime', true, { ...rtOpts, show_branding: checked })
                }
              />
            </div>

            <div className={cn('rounded-xl border p-4 transition-colors', stageBgClass)}>
              <iframe
                key={rtPreviewUrl}
                src={rtPreviewUrl}
                title="Realtime Widget Preview"
                className="h-[360px] w-full rounded-xl border-0 bg-transparent"
              />
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Tabs value={rtCodeTab} onValueChange={(v) => setRtCodeTab(v as typeof rtCodeTab)}>
                  <TabsList>
                    <TabsTrigger value="iframe">HTML &lt;iframe&gt;</TabsTrigger>
                    <TabsTrigger value="react">React / Next.js</TabsTrigger>
                    <TabsTrigger value="vue">Vue</TabsTrigger>
                    <TabsTrigger value="solid">Solid</TabsTrigger>
                    <TabsTrigger value="web">Web Component</TabsTrigger>
                  </TabsList>
                </Tabs>
                <div className="flex items-center gap-1.5">
                  <CopyButton value={rtEmbedUrl} />
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => window.open(rtEmbedUrl, '_blank', 'noopener,noreferrer')}
                  >
                    <ExternalLink className="size-3.5" />
                    {t('settings.widgets.openPreview')}
                  </Button>
                </div>
              </div>
              <CodeBlock
                language={rtCodeTab === 'react' || rtCodeTab === 'solid' ? 'tsx' : 'html'}
                code={
                  rtCodeTab === 'iframe'
                    ? buildWidgetIframeSnippet('realtime', rtEmbedUrl, {
                        transparent: surface === 'transparent',
                      })
                    : rtCodeTab === 'react'
                      ? buildWidgetReactSnippet('realtime', origin, rtWidget.token, {
                          theme,
                          bg: surface,
                          color: accent,
                          showBranding: rtOpts.show_branding,
                        })
                      : rtCodeTab === 'vue'
                        ? buildWidgetVueSnippet('realtime', origin, rtWidget.token, {
                            theme,
                            bg: surface,
                            color: accent,
                            showBranding: rtOpts.show_branding,
                          })
                        : rtCodeTab === 'solid'
                          ? buildWidgetSolidSnippet('realtime', origin, rtWidget.token, {
                              theme,
                              bg: surface,
                              color: accent,
                              showBranding: rtOpts.show_branding,
                            })
                          : buildWidgetWebComponentSnippet('realtime', origin, rtWidget.token, {
                              theme,
                              bg: surface,
                              color: accent,
                              showBranding: rtOpts.show_branding,
                            })
                }
              />
            </div>
          </CardContent>
        )}
      </Card>

      {/* 2. Live Visitor Counter Widget */}
      <Card size="compact">
        <CardHeader>
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-1">
              <CardTitle className="flex items-center gap-2 text-sm">
                <Radio className="size-4 text-emerald-500" />
                {t('settings.widgets.counterTitle')}
              </CardTitle>
              <CardDescription>{t('settings.widgets.counterDesc')}</CardDescription>
            </div>
            <Switch
              checked={Boolean(cntWidget?.enabled)}
              disabled={!canWrite || savingType === 'counter'}
              ariaLabel={t('settings.widgets.counterTitle')}
              onCheckedChange={(next) => void updateWidget('counter', next)}
            />
          </div>
        </CardHeader>
        {cntWidget?.enabled && (
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-center gap-4 rounded-lg border border-border bg-muted/20 px-3.5 py-2.5 text-xs">
              <Tabs value={counterVariant} onValueChange={(v) => setCounterVariant(v as CounterVariant)}>
                <TabsList>
                  <TabsTrigger value="pill">{t('settings.widgets.stylePill')}</TabsTrigger>
                  <TabsTrigger value="minimal">{t('settings.widgets.styleMinimal')}</TabsTrigger>
                </TabsList>
              </Tabs>
              <div className="w-48">
                <Input
                  size="sm"
                  value={counterLabel}
                  onChange={setCounterLabel}
                  placeholder="online now"
                />
              </div>
              <Switch
                checked={cntOpts.show_branding}
                disabled={!canWrite || savingType === 'counter'}
                label={t('settings.widgets.optBranding')}
                onCheckedChange={(checked) =>
                  void updateWidget('counter', true, { ...cntOpts, show_branding: checked })
                }
              />
            </div>

            <div className={cn('flex items-center rounded-xl border p-4 transition-colors', stageBgClass)}>
              <iframe
                key={cntPreviewUrl}
                src={cntPreviewUrl}
                title="Counter Widget Preview"
                className="border-0 bg-transparent"
                width={280}
                height={counterVariant === 'minimal' ? 28 : 36}
              />
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Tabs value={cntCodeTab} onValueChange={(v) => setCntCodeTab(v as typeof cntCodeTab)}>
                  <TabsList>
                    <TabsTrigger value="iframe">HTML &lt;iframe&gt;</TabsTrigger>
                    <TabsTrigger value="react">React / Next.js</TabsTrigger>
                    <TabsTrigger value="vue">Vue</TabsTrigger>
                    <TabsTrigger value="solid">Solid</TabsTrigger>
                    <TabsTrigger value="web">Web Component</TabsTrigger>
                  </TabsList>
                </Tabs>
                <div className="flex items-center gap-1.5">
                  <CopyButton value={cntEmbedUrl} />
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => window.open(cntEmbedUrl, '_blank', 'noopener,noreferrer')}
                  >
                    <ExternalLink className="size-3.5" />
                    {t('settings.widgets.openPreview')}
                  </Button>
                </div>
              </div>
              <CodeBlock
                language={cntCodeTab === 'react' || cntCodeTab === 'solid' ? 'tsx' : 'html'}
                code={
                  cntCodeTab === 'iframe'
                    ? buildWidgetIframeSnippet('counter', cntEmbedUrl, {
                        counterStyle: counterVariant,
                      })
                    : cntCodeTab === 'react'
                      ? buildWidgetReactSnippet('counter', origin, cntWidget.token, {
                          theme,
                          color: accent,
                          style: counterVariant,
                          label: counterLabel,
                          showBranding: cntOpts.show_branding,
                        })
                      : cntCodeTab === 'vue'
                        ? buildWidgetVueSnippet('counter', origin, cntWidget.token, {
                            theme,
                            color: accent,
                            style: counterVariant,
                            label: counterLabel,
                            showBranding: cntOpts.show_branding,
                          })
                        : cntCodeTab === 'solid'
                          ? buildWidgetSolidSnippet('counter', origin, cntWidget.token, {
                              theme,
                              color: accent,
                              style: counterVariant,
                              label: counterLabel,
                              showBranding: cntOpts.show_branding,
                            })
                          : buildWidgetWebComponentSnippet('counter', origin, cntWidget.token, {
                              theme,
                              color: accent,
                              style: counterVariant,
                              label: counterLabel,
                              showBranding: cntOpts.show_branding,
                            })
                }
              />
            </div>
          </CardContent>
        )}
      </Card>

      {/* 3. 30-Day Analytics Badge + Dynamic SVG */}
      <Card size="compact">
        <CardHeader>
          <div className="flex items-start justify-between gap-4">
            <div className="space-y-1">
              <CardTitle className="flex items-center gap-2 text-sm">
                <Award className="size-4 text-emerald-500" />
                {t('settings.widgets.badgeTitle')}
              </CardTitle>
              <CardDescription>{t('settings.widgets.badgeDesc')}</CardDescription>
            </div>
            <Switch
              checked={Boolean(bdgWidget?.enabled)}
              disabled={!canWrite || savingType === 'badge'}
              ariaLabel={t('settings.widgets.badgeTitle')}
              onCheckedChange={(next) => void updateWidget('badge', next)}
            />
          </div>
        </CardHeader>
        {bdgWidget?.enabled && (
          <CardContent className="space-y-4">
            <div className="flex flex-wrap items-center gap-4 rounded-lg border border-border bg-muted/20 px-3.5 py-2.5 text-xs">
              <Tabs value={badgeTheme} onValueChange={(v) => setBadgeTheme(v as BadgeTheme)}>
                <TabsList>
                  <TabsTrigger value="auto">{t('settings.widgets.themeAuto')}</TabsTrigger>
                  <TabsTrigger value="dark">{t('settings.widgets.themeDark')}</TabsTrigger>
                  <TabsTrigger value="light">{t('settings.widgets.themeLight')}</TabsTrigger>
                  <TabsTrigger value="accent">{t('settings.widgets.themeAccent')}</TabsTrigger>
                </TabsList>
              </Tabs>
              <Tabs value={badgeStyle} onValueChange={(v) => setBadgeStyle(v as BadgeStyle)}>
                <TabsList>
                  <TabsTrigger value="card">{t('settings.widgets.badgeCard')}</TabsTrigger>
                  <TabsTrigger value="flat">{t('settings.widgets.badgeFlat')}</TabsTrigger>
                </TabsList>
              </Tabs>
              <div className="w-40">
                <Input
                  size="sm"
                  value={badgeLabel}
                  onChange={setBadgeLabel}
                  placeholder="30d visitors"
                />
              </div>
              <Switch
                checked={bdgOpts.show_branding}
                disabled={!canWrite || savingType === 'badge'}
                label={t('settings.widgets.optBranding')}
                onCheckedChange={(checked) =>
                  void updateWidget('badge', true, { ...bdgOpts, show_branding: checked })
                }
              />
            </div>

            <div className={cn('flex flex-wrap items-center gap-4 rounded-xl border p-4 transition-colors', stageBgClass)}>
              <img
                key={bdgSvgPreviewUrl}
                src={bdgSvgPreviewUrl}
                alt="Trackdock 30-day Analytics Badge Preview"
                className="block"
                height={badgeStyle === 'flat' ? 22 : 52}
              />
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Tabs value={bdgCodeTab} onValueChange={(v) => setBdgCodeTab(v as typeof bdgCodeTab)}>
                  <TabsList>
                    <TabsTrigger value="iframe">HTML &lt;iframe&gt;</TabsTrigger>
                    <TabsTrigger value="markdown">Markdown / SVG</TabsTrigger>
                    <TabsTrigger value="react">React / Next.js</TabsTrigger>
                    <TabsTrigger value="vue">Vue</TabsTrigger>
                    <TabsTrigger value="solid">Solid</TabsTrigger>
                    <TabsTrigger value="web">Web Component</TabsTrigger>
                  </TabsList>
                </Tabs>
                <div className="flex items-center gap-1.5">
                  <CopyButton value={bdgCodeTab === 'markdown' ? bdgSvgUrl : bdgEmbedUrl} />
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      window.open(
                        bdgCodeTab === 'markdown' ? bdgSvgUrl : bdgEmbedUrl,
                        '_blank',
                        'noopener,noreferrer',
                      )
                    }
                  >
                    <ExternalLink className="size-3.5" />
                    {t('settings.widgets.openPreview')}
                  </Button>
                </div>
              </div>
              <CodeBlock
                language={
                  bdgCodeTab === 'react' || bdgCodeTab === 'solid'
                    ? 'tsx'
                    : bdgCodeTab === 'markdown'
                      ? 'bash'
                      : 'html'
                }
                code={
                  bdgCodeTab === 'iframe'
                    ? buildWidgetIframeSnippet('badge', bdgEmbedUrl)
                    : bdgCodeTab === 'markdown'
                      ? buildBadgeMarkdownSnippet(origin, bdgWidget.token, {
                          style: badgeStyle,
                          theme: badgeTheme,
                          color: accent,
                          label: badgeLabel,
                        })
                      : bdgCodeTab === 'react'
                        ? buildWidgetReactSnippet('badge', origin, bdgWidget.token, {
                            theme: badgeTheme,
                            color: accent,
                            label: badgeLabel,
                            showBranding: bdgOpts.show_branding,
                          })
                        : bdgCodeTab === 'vue'
                          ? buildWidgetVueSnippet('badge', origin, bdgWidget.token, {
                              theme: badgeTheme,
                              color: accent,
                              label: badgeLabel,
                              showBranding: bdgOpts.show_branding,
                            })
                          : bdgCodeTab === 'solid'
                            ? buildWidgetSolidSnippet('badge', origin, bdgWidget.token, {
                                theme: badgeTheme,
                                color: accent,
                                label: badgeLabel,
                                showBranding: bdgOpts.show_branding,
                              })
                            : buildWidgetWebComponentSnippet('badge', origin, bdgWidget.token, {
                                theme: badgeTheme,
                                color: accent,
                                label: badgeLabel,
                                showBranding: bdgOpts.show_branding,
                              })
                }
              />
            </div>
          </CardContent>
        )}
      </Card>
    </div>
  );
}
