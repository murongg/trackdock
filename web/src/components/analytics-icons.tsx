import { useEffect, useState, type ReactNode } from 'react';
import { Icon, type IconifyIcon } from '@iconify/react';
import { countryCodeToFlag } from '@/lib/country-codes';
// Official full-color brand icons (bundled locally via Vite tree-shaking; zero CDN calls)
import androidIcon from '@iconify-icons/logos/android-icon';
import arcIcon from '@iconify-icons/logos/arc';
import bingIcon from '@iconify-icons/logos/bing';
import braveIcon from '@iconify-icons/logos/brave';
import chromeIcon from '@iconify-icons/logos/chrome';
import claudeIcon from '@iconify-icons/logos/claude-icon';
import deepseekIcon from '@iconify-icons/logos/deepseek-icon';
import duckduckgoIcon from '@iconify-icons/logos/duckduckgo';
import electronIcon from '@iconify-icons/logos/electron';
import firefoxIcon from '@iconify-icons/logos/firefox';
import googleGeminiIcon from '@iconify-icons/logos/google-gemini-icon';
import googleIcon from '@iconify-icons/logos/google-icon';
import kimiIcon from '@iconify-icons/logos/kimi-icon-clean';
import linkedinIcon from '@iconify-icons/logos/linkedin-icon';
import linuxTuxIcon from '@iconify-icons/logos/linux-tux';
import edgeIcon from '@iconify-icons/logos/microsoft-edge';
import windowsIcon from '@iconify-icons/logos/microsoft-windows-icon';
import operaIcon from '@iconify-icons/logos/opera';
import perplexityIcon from '@iconify-icons/logos/perplexity-icon';
import producthuntIcon from '@iconify-icons/logos/producthunt';
import redditIcon from '@iconify-icons/logos/reddit-icon';
import safariIcon from '@iconify-icons/logos/safari';
import tauriIcon from '@iconify-icons/logos/tauri';
import ubuntuIcon from '@iconify-icons/logos/ubuntu';
import yandexIcon from '@iconify-icons/logos/yandex-ru';
import ycombinatorIcon from '@iconify-icons/logos/ycombinator';
import youtubeIcon from '@iconify-icons/logos/youtube-icon';
// Theme-aware monochrome brand icons (prevent black-on-dark invisibility)
import appleSimpleIcon from '@iconify-icons/simple-icons/apple';
import asusSimpleIcon from '@iconify-icons/simple-icons/asus';
import baiduSimpleIcon from '@iconify-icons/simple-icons/baidu';
import bilibiliSimpleIcon from '@iconify-icons/simple-icons/bilibili';
import githubSimpleIcon from '@iconify-icons/simple-icons/github';
import honorSimpleIcon from '@iconify-icons/simple-icons/honor';
import huaweiSimpleIcon from '@iconify-icons/simple-icons/huawei';
import lenovoSimpleIcon from '@iconify-icons/simple-icons/lenovo';
import motorolaSimpleIcon from '@iconify-icons/simple-icons/motorola';
import nokiaSimpleIcon from '@iconify-icons/simple-icons/nokia';
import oneplusSimpleIcon from '@iconify-icons/simple-icons/oneplus';
import openaiSimpleIcon from '@iconify-icons/simple-icons/openai';
import oppoSimpleIcon from '@iconify-icons/simple-icons/oppo';
import samsungSimpleIcon from '@iconify-icons/simple-icons/samsung';
import sonySimpleIcon from '@iconify-icons/simple-icons/sony';
import v2exSimpleIcon from '@iconify-icons/simple-icons/v2ex';
import vivoSimpleIcon from '@iconify-icons/simple-icons/vivo';
import xSimpleIcon from '@iconify-icons/simple-icons/x';
import xiaomiSimpleIcon from '@iconify-icons/simple-icons/xiaomi';
import zhihuSimpleIcon from '@iconify-icons/simple-icons/zhihu';
import {
  Bot,
  Compass,
  Cpu,
  DollarSign,
  Eye,
  FileText,
  Globe,
  Hash,
  Laptop,
  Link2,
  LogIn,
  MapPin,
  Megaphone,
  Monitor,
  Scan,
  Search,
  Server,
  Share2,
  Smartphone,
  Sparkles,
  Tablet,
  Tag,
  UserPlus,
  Zap,
} from 'lucide-react';

// ---------------------------------------------------------------------------
// Referrer & Brand Normalization (1:1 OpenPanel Refs / Urls / AI GEO labels)
// ---------------------------------------------------------------------------

const KNOWN_BRAND_BY_HOST: Array<{ match: RegExp; label: string; domain: string }> = [
  // Match specific Google AI / product subdomains before Google Search so OAuth (`accounts.google.*`)
  // and Docs/Cloud stay distinct and Gemini is never swallowed into `Google`.
  { match: /(^|\.)gemini\.google\.com$/i, label: 'Gemini', domain: 'gemini.google.com' },
  { match: /(^|\.)notebooklm\.google\.com$/i, label: 'NotebookLM', domain: 'notebooklm.google.com' },
  { match: /(^|\.)aistudio\.google\.com$/i, label: 'Google AI Studio', domain: 'aistudio.google.com' },
  { match: /(^|\.)mail\.google\.com$/i, label: 'Gmail', domain: 'mail.google.com' },
  {
    match: /^(www\.|m\.|search\.|news\.|scholar\.|images\.|cse\.|lens\.)?google\.[a-z.]+$/i,
    label: 'Google',
    domain: 'google.com',
  },
  { match: /(^|\.)(chatgpt\.com|chat\.openai\.com|openai\.com)$/i, label: 'ChatGPT', domain: 'chatgpt.com' },
  { match: /(^|\.)perplexity\.ai$/i, label: 'Perplexity', domain: 'perplexity.ai' },
  { match: /(^|\.)claude\.ai$/i, label: 'Claude', domain: 'claude.ai' },
  { match: /(^|\.)deepseek\.com$/i, label: 'DeepSeek', domain: 'deepseek.com' },
  { match: /(^|\.)(kimi\.moonshot\.cn|moonshot\.cn)$/i, label: 'Kimi', domain: 'kimi.moonshot.cn' },
  { match: /(^|\.)(bing\.com|cn\.bing\.com)$/i, label: 'Bing', domain: 'bing.com' },
  { match: /(^|\.)yandex\./i, label: 'Yandex', domain: 'yandex.com' },
  { match: /(^|\.)baidu\.com$/i, label: 'Baidu', domain: 'baidu.com' },
  { match: /(^|\.)duckduckgo\.com$/i, label: 'DuckDuckGo', domain: 'duckduckgo.com' },
  { match: /(^|\.)brave\.com$/i, label: 'Brave', domain: 'search.brave.com' },
  { match: /(^|\.)github\.com$/i, label: 'GitHub', domain: 'github.com' },
  { match: /(^|\.)(twitter\.com|x\.com|t\.co)$/i, label: 'X / Twitter', domain: 'x.com' },
  { match: /(^|\.)reddit\.com$/i, label: 'Reddit', domain: 'reddit.com' },
  { match: /(^|\.)youtube\.com$/i, label: 'YouTube', domain: 'youtube.com' },
  { match: /(^|\.)linkedin\.com$/i, label: 'LinkedIn', domain: 'linkedin.com' },
  { match: /(^|\.)news\.ycombinator\.com$/i, label: 'Hacker News', domain: 'news.ycombinator.com' },
  { match: /(^|\.)producthunt\.com$/i, label: 'Product Hunt', domain: 'producthunt.com' },
  { match: /(^|\.)zhihu\.com$/i, label: 'Zhihu', domain: 'zhihu.com' },
  { match: /(^|\.)v2ex\.com$/i, label: 'V2EX', domain: 'v2ex.com' },
  { match: /(^|\.)bilibili\.com$/i, label: 'Bilibili', domain: 'bilibili.com' },
];

const KNOWN_DOMAIN_BY_KEYWORD: Record<string, string> = {
  google: 'google.com',
  chatgpt: 'chatgpt.com',
  gpt: 'chatgpt.com',
  openai: 'chatgpt.com',
  perplexity: 'perplexity.ai',
  claude: 'claude.ai',
  anthropic: 'claude.ai',
  deepseek: 'deepseek.com',
  kimi: 'kimi.moonshot.cn',
  moonshot: 'kimi.moonshot.cn',
  gemini: 'gemini.google.com',
  bing: 'bing.com',
  yandex: 'yandex.com',
  baidu: 'baidu.com',
  duckduckgo: 'duckduckgo.com',
  brave: 'search.brave.com',
  github: 'github.com',
  twitter: 'x.com',
  x: 'x.com',
  reddit: 'reddit.com',
  youtube: 'youtube.com',
  linkedin: 'linkedin.com',
  hackernews: 'news.ycombinator.com',
  producthunt: 'producthunt.com',
  v2ex: 'v2ex.com',
  zhihu: 'zhihu.com',
  bilibili: 'bilibili.com',
  doubao: 'doubao.com',
  grok: 'grok.com',
};

export function isEmptyDimensionValue(val: string): boolean {
  const s = val.trim().toLowerCase();
  return !s || s === '(none)' || s === '(direct)' || s === 'direct' || s === 'unknown';
}

export function extractHostname(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || isEmptyDimensionValue(trimmed)) return null;
  const kw = KNOWN_DOMAIN_BY_KEYWORD[trimmed.toLowerCase()];
  if (kw) return kw;
  try {
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const u = new URL(withProto);
    if (!u.hostname.includes('.')) return null;
    return u.hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return null;
  }
}

/** Formats a raw referrer URL/host into an OpenPanel-style friendly label (e.g. `Google`, `v2ex.com`). */
export function formatReferrerGroup(raw: string, directLabel = 'Direct / Not set'): {
  label: string;
  domain: string | null;
} {
  if (isEmptyDimensionValue(raw)) {
    return { label: directLabel, domain: null };
  }
  const host = extractHostname(raw);
  if (!host) {
    return { label: raw, domain: null };
  }
  const known = KNOWN_BRAND_BY_HOST.find((b) => b.match.test(host));
  if (known) {
    return { label: known.label, domain: known.domain };
  }
  return { label: host, domain: host };
}

// ---------------------------------------------------------------------------
// Offline-first Official Brand Icons + Fallback Site Favicon
// ---------------------------------------------------------------------------

interface BrandIconSpec {
  icon: IconifyIcon;
  className?: string;
}

const BRAND_ICON_BY_HOST: Array<{ match: RegExp; spec: BrandIconSpec }> = [
  { match: /(^|\.)(chatgpt\.com|openai\.com)$/i, spec: { icon: openaiSimpleIcon, className: 'text-foreground' } },
  { match: /(^|\.)claude\.ai$/i, spec: { icon: claudeIcon } },
  { match: /(^|\.)perplexity\.ai$/i, spec: { icon: perplexityIcon } },
  { match: /(^|\.)gemini\.google\.com$/i, spec: { icon: googleGeminiIcon } },
  { match: /(^|\.)deepseek\.com$/i, spec: { icon: deepseekIcon } },
  { match: /(^|\.)(kimi\.moonshot\.cn|moonshot\.cn)$/i, spec: { icon: kimiIcon } },
  { match: /(^|\.)google\./i, spec: { icon: googleIcon } },
  { match: /(^|\.)bing\.com$/i, spec: { icon: bingIcon } },
  { match: /(^|\.)duckduckgo\.com$/i, spec: { icon: duckduckgoIcon } },
  { match: /(^|\.)brave\.com$/i, spec: { icon: braveIcon } },
  { match: /(^|\.)yandex\./i, spec: { icon: yandexIcon } },
  { match: /(^|\.)baidu\.com$/i, spec: { icon: baiduSimpleIcon, className: 'text-[#2932E1] dark:text-[#4E6EF2]' } },
  { match: /(^|\.)github\.com$/i, spec: { icon: githubSimpleIcon, className: 'text-foreground' } },
  { match: /(^|\.)(x\.com|twitter\.com|t\.co)$/i, spec: { icon: xSimpleIcon, className: 'text-foreground' } },
  { match: /(^|\.)youtube\.com$/i, spec: { icon: youtubeIcon } },
  { match: /(^|\.)reddit\.com$/i, spec: { icon: redditIcon } },
  { match: /(^|\.)linkedin\.com$/i, spec: { icon: linkedinIcon } },
  { match: /(^|\.)news\.ycombinator\.com$/i, spec: { icon: ycombinatorIcon } },
  { match: /(^|\.)producthunt\.com$/i, spec: { icon: producthuntIcon } },
  { match: /(^|\.)zhihu\.com$/i, spec: { icon: zhihuSimpleIcon, className: 'text-[#0066FF] dark:text-[#3B82F6]' } },
  { match: /(^|\.)v2ex\.com$/i, spec: { icon: v2exSimpleIcon, className: 'text-foreground' } },
  { match: /(^|\.)bilibili\.com$/i, spec: { icon: bilibiliSimpleIcon, className: 'text-[#FB7299]' } },
];

/** Monochrome-black favicons on long-tail domains that vanish against dark cards unless inverted. */
const DARK_INVERT_FAVICON_HOSTS = new Set([
  'grok.com',
  'apple.com',
  'vercel.com',
  'notion.so',
  'medium.com',
  'threads.net',
  'linear.app',
  'cursor.com',
  'nextjs.org',
  'ollama.com',
]);

function isNonPublicFaviconHost(host: string): boolean {
  // Skip external favicon lookups for local/synthetic domains and reverse-DNS app bundle IDs
  // (e.g. `com.trackdock.desktop`), avoiding noisy 404 network errors on App/Backend projects.
  if (
    /\.(local|localhost|test|example|invalid|internal|demo)$/i.test(host) ||
    host === 'localhost' ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
  ) {
    return true;
  }
  const parts = host.split('.');
  if (parts.length >= 3 && /^(com|org|net|io|app|dev|me|co|cn|jp|de)$/i.test(parts[0])) {
    return true;
  }
  return false;
}

function BrandGlyph({ spec, size = 15 }: { spec: BrandIconSpec; size?: number }) {
  return (
    <span className="inline-flex size-4 shrink-0 items-center justify-center">
      <Icon
        icon={spec.icon}
        width={size}
        height={size}
        className={spec.className}
        aria-hidden="true"
      />
    </span>
  );
}

export function SiteFavicon({
  domain,
  fallback,
  size = 16,
}: {
  domain?: string | null;
  fallback?: ReactNode;
  size?: number;
}) {
  const rawHost = domain ? extractHostname(domain) : null;
  const clean = rawHost && !isNonPublicFaviconHost(rawHost) ? rawHost : null;
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [clean]);

  // Prefer bundled official Iconify vectors for major platforms & AI engines (offline-safe & dark-mode-safe).
  if (clean) {
    const knownBrand = BRAND_ICON_BY_HOST.find((entry) => entry.match.test(clean));
    if (knownBrand) {
      return <BrandGlyph spec={knownBrand.spec} size={Math.max(13, size - 1)} />;
    }
  }

  if (!clean || failed) {
    return (
      <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        {fallback ?? <Globe className="size-3.5" />}
      </span>
    );
  }

  const shouldInvertDark = DARK_INVERT_FAVICON_HOSTS.has(clean);

  return (
    <img
      src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(clean)}&sz=32`}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      className={`size-4 shrink-0 rounded-[3px] object-contain${shouldInvertDark ? ' dark:invert dark:brightness-95' : ''}`}
    />
  );
}

// ---------------------------------------------------------------------------
// Dimension-specific Row Icons (Sources, Pages, Geo, Tech, Events)
// ---------------------------------------------------------------------------

export type SourceDimensionTab =
  | 'refs'
  | 'urls'
  | 'ai_engines'
  | 'types'
  | 'utm_source'
  | 'utm_medium'
  | 'utm_campaign'
  | 'utm_term'
  | 'utm_content'
  | 'locale';

export function SourceRowIcon({
  tab,
  value,
  domainHint,
}: {
  tab: SourceDimensionTab;
  value: string;
  domainHint?: string | null;
}) {
  if (isEmptyDimensionValue(value)) {
    return (
      <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground/80">
        <Scan className="size-3.5" />
      </span>
    );
  }

  if (tab === 'refs' || tab === 'urls' || tab === 'ai_engines') {
    const dom = domainHint ?? extractHostname(value);
    return (
      <SiteFavicon
        domain={dom}
        fallback={
          tab === 'ai_engines' ? (
            <Sparkles className="size-3.5 text-blue-400" />
          ) : (
            <Globe className="size-3.5" />
          )
        }
      />
    );
  }

  if (tab === 'types') {
    const lc = value.toLowerCase();
    const icon =
      lc === 'ai_search' ? (
        <Sparkles className="size-3.5 text-blue-400" />
      ) : lc === 'organic' || lc === 'organic_search' ? (
        <Search className="size-3.5 text-emerald-400" />
      ) : lc === 'social' ? (
        <Share2 className="size-3.5 text-sky-400" />
      ) : lc === 'paid' ? (
        <Megaphone className="size-3.5 text-amber-400" />
      ) : lc === 'referral' ? (
        <Link2 className="size-3.5 text-indigo-400" />
      ) : (
        <Compass className="size-3.5 text-muted-foreground" />
      );
    return <span className="inline-flex size-4 shrink-0 items-center justify-center">{icon}</span>;
  }

  if (tab === 'utm_source') {
    const dom = extractHostname(value);
    if (dom) return <SiteFavicon domain={dom} />;
    return (
      <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        <Tag className="size-3.5" />
      </span>
    );
  }

  if (tab === 'locale') {
    return (
      <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        <Globe className="size-3.5" />
      </span>
    );
  }

  const icon =
    tab === 'utm_campaign' ? (
      <Megaphone className="size-3.5" />
    ) : tab === 'utm_term' ? (
      <Hash className="size-3.5" />
    ) : (
      <Tag className="size-3.5" />
    );
  return (
    <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
      {icon}
    </span>
  );
}

export function PageRowIcon({ projectDomain }: { projectDomain?: string | null }) {
  return (
    <SiteFavicon
      domain={projectDomain}
      fallback={<FileText className="size-3.5 text-muted-foreground" />}
    />
  );
}

export { countryCodeToFlag };

export function CrawlerBrandIcon({ botName }: { botName: string }) {
  const lc = botName.trim().toLowerCase();
  if (lc.includes('oai') || lc.includes('gpt') || lc.includes('chatgpt') || lc.includes('openai')) {
    return <BrandGlyph spec={{ icon: openaiSimpleIcon, className: 'text-foreground' }} size={14} />;
  }
  if (lc.includes('claude') || lc.includes('anthropic')) {
    return <BrandGlyph spec={{ icon: claudeIcon }} size={14} />;
  }
  if (lc.includes('perplexity')) {
    return <BrandGlyph spec={{ icon: perplexityIcon }} size={14} />;
  }
  if (lc.includes('gemini')) {
    return <BrandGlyph spec={{ icon: googleGeminiIcon }} size={14} />;
  }
  if (lc.includes('google')) {
    return <BrandGlyph spec={{ icon: googleIcon }} size={14} />;
  }
  if (lc.includes('bing') || lc.includes('msnbot')) {
    return <BrandGlyph spec={{ icon: bingIcon }} size={14} />;
  }
  if (lc.includes('apple')) {
    return <BrandGlyph spec={{ icon: appleSimpleIcon, className: 'text-foreground/90' }} size={14} />;
  }
  if (lc.includes('duck')) {
    return <BrandGlyph spec={{ icon: duckduckgoIcon }} size={14} />;
  }
  if (lc.includes('yandex')) {
    return <BrandGlyph spec={{ icon: yandexIcon }} size={14} />;
  }
  if (lc.includes('baidu')) {
    return <BrandGlyph spec={{ icon: baiduSimpleIcon, className: 'text-[#2932E1] dark:text-[#4E6EF2]' }} size={14} />;
  }
  if (lc.includes('deepseek')) {
    return <BrandGlyph spec={{ icon: deepseekIcon }} size={14} />;
  }
  if (lc.includes('brave')) {
    return <BrandGlyph spec={{ icon: braveIcon }} size={14} />;
  }
  return (
    <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
      <Bot className="size-3.5" />
    </span>
  );
}

export function GeoRowIcon({
  kind,
  value,
}: {
  kind: 'countries' | 'regions' | 'cities';
  value: string;
}) {
  if (kind === 'countries') {
    const flag = countryCodeToFlag(value);
    if (flag) {
      return (
        <span className="inline-flex size-4 shrink-0 items-center justify-center text-sm leading-none">
          {flag}
        </span>
      );
    }
  }
  return (
    <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
      {kind === 'countries' ? <Globe className="size-3.5" /> : <MapPin className="size-3.5" />}
    </span>
  );
}

export type TechDimensionTab =
  | 'devices'
  | 'browsers'
  | 'browser_version'
  | 'os'
  | 'os_version'
  | 'brands'
  | 'models'
  | 'app_version'
  | 'build_number';

function renderHardwareBrandIcon(lc: string): ReactNode | null {
  if (lc.includes('apple') || lc.includes('iphone') || lc.includes('ipad') || lc.includes('mac')) {
    return <BrandGlyph spec={{ icon: appleSimpleIcon, className: 'text-foreground/90' }} size={14} />;
  }
  if (lc.includes('samsung') || lc.startsWith('sm-') || lc.includes('galaxy')) {
    return <BrandGlyph spec={{ icon: samsungSimpleIcon, className: 'text-blue-400' }} size={15} />;
  }
  if (lc.includes('google') || lc.includes('pixel')) {
    return <BrandGlyph spec={{ icon: googleIcon }} size={14} />;
  }
  if (
    lc.includes('xiaomi') ||
    lc.includes('redmi') ||
    lc.includes('poco') ||
    /^(22|23|24|25)\d{2}[a-z0-9]{4,8}$/.test(lc)
  ) {
    return <BrandGlyph spec={{ icon: xiaomiSimpleIcon, className: 'text-orange-400' }} size={14} />;
  }
  if (lc.includes('huawei') || lc.startsWith('vog-') || lc.startsWith('els-') || lc.startsWith('noh-')) {
    return <BrandGlyph spec={{ icon: huaweiSimpleIcon, className: 'text-rose-400' }} size={14} />;
  }
  if (lc.includes('honor')) {
    return <BrandGlyph spec={{ icon: honorSimpleIcon, className: 'text-sky-400' }} size={14} />;
  }
  if (lc.includes('oneplus')) {
    return <BrandGlyph spec={{ icon: oneplusSimpleIcon, className: 'text-rose-500' }} size={14} />;
  }
  if (lc.includes('oppo')) {
    return <BrandGlyph spec={{ icon: oppoSimpleIcon, className: 'text-emerald-400' }} size={14} />;
  }
  if (lc.includes('vivo')) {
    return <BrandGlyph spec={{ icon: vivoSimpleIcon, className: 'text-blue-400' }} size={14} />;
  }
  if (lc.includes('sony') || lc.startsWith('xq-')) {
    return <BrandGlyph spec={{ icon: sonySimpleIcon, className: 'text-foreground/90' }} size={15} />;
  }
  if (lc.includes('moto')) {
    return <BrandGlyph spec={{ icon: motorolaSimpleIcon, className: 'text-foreground/90' }} size={14} />;
  }
  if (lc.includes('lenovo')) {
    return <BrandGlyph spec={{ icon: lenovoSimpleIcon, className: 'text-rose-400' }} size={15} />;
  }
  if (lc.includes('asus') || lc.includes('rog')) {
    return <BrandGlyph spec={{ icon: asusSimpleIcon, className: 'text-foreground/90' }} size={15} />;
  }
  if (lc.includes('nokia')) {
    return <BrandGlyph spec={{ icon: nokiaSimpleIcon, className: 'text-blue-400' }} size={15} />;
  }
  if (lc.includes('microsoft') || lc.includes('surface')) {
    return <BrandGlyph spec={{ icon: windowsIcon }} size={14} />;
  }
  return null;
}

export function TechRowIcon({
  kind,
  value,
}: {
  kind: TechDimensionTab;
  value: string;
}) {
  const lc = value.toLowerCase();

  if (kind === 'devices') {
    const icon = lc.includes('mobile') || lc.includes('phone') ? (
      <Smartphone className="size-3.5" />
    ) : lc.includes('tablet') || lc.includes('ipad') ? (
      <Tablet className="size-3.5" />
    ) : lc.includes('bot') ? (
      <Bot className="size-3.5 text-blue-400" />
    ) : lc.includes('laptop') ? (
      <Laptop className="size-3.5" />
    ) : (
      <Monitor className="size-3.5" />
    );
    return (
      <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        {icon}
      </span>
    );
  }

  if (kind === 'brands' || kind === 'models') {
    const matched = renderHardwareBrandIcon(lc);
    if (matched) return matched;
    return (
      <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        {kind === 'brands' ? <Cpu className="size-3.5" /> : <Smartphone className="size-3.5" />}
      </span>
    );
  }

  if (
    kind === 'browser_version' ||
    kind === 'os_version' ||
    kind === 'app_version' ||
    kind === 'build_number'
  ) {
    return (
      <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        <Hash className="size-3.5" />
      </span>
    );
  }

  if (kind === 'os') {
    if (lc.includes('mac') || lc.includes('ios') || lc.includes('darwin')) {
      return <BrandGlyph spec={{ icon: appleSimpleIcon, className: 'text-foreground/90' }} size={14} />;
    }
    if (lc.includes('win')) return <BrandGlyph spec={{ icon: windowsIcon }} size={14} />;
    if (lc.includes('android')) return <BrandGlyph spec={{ icon: androidIcon }} size={15} />;
    if (lc.includes('ubuntu')) return <BrandGlyph spec={{ icon: ubuntuIcon }} size={15} />;
    if (lc.includes('linux') || lc.includes('debian') || lc.includes('fedora')) {
      return <BrandGlyph spec={{ icon: linuxTuxIcon }} size={15} />;
    }
    if (lc.includes('chrome')) return <BrandGlyph spec={{ icon: chromeIcon }} size={15} />;
    return (
      <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        <Monitor className="size-3.5" />
      </span>
    );
  }

  // Browsers & desktop app runtimes (official Iconify vectors)
  if (lc.includes('electron')) return <BrandGlyph spec={{ icon: electronIcon }} size={15} />;
  if (lc.includes('tauri')) return <BrandGlyph spec={{ icon: tauriIcon }} size={15} />;
  if (lc.includes('edge') || lc.includes('edg')) return <BrandGlyph spec={{ icon: edgeIcon }} size={15} />;
  if (lc.includes('brave')) return <BrandGlyph spec={{ icon: braveIcon }} size={15} />;
  if (lc.includes('opera') || lc.includes('opr')) return <BrandGlyph spec={{ icon: operaIcon }} size={15} />;
  if (lc.includes('arc')) return <BrandGlyph spec={{ icon: arcIcon }} size={15} />;
  if (lc.includes('firefox') || lc.includes('fxios')) return <BrandGlyph spec={{ icon: firefoxIcon }} size={15} />;
  if (lc.includes('chrome') || lc.includes('chromium') || lc.includes('crios')) {
    return <BrandGlyph spec={{ icon: chromeIcon }} size={15} />;
  }
  if (lc.includes('safari')) return <BrandGlyph spec={{ icon: safariIcon }} size={15} />;
  return (
    <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
      <Globe className="size-3.5" />
    </span>
  );
}

export function ProjectTypeIcon({
  type,
  className = 'size-3.5',
}: {
  type?: 'web' | 'app' | 'backend' | null;
  className?: string;
}) {
  if (type === 'app') return <Smartphone className={className} />;
  if (type === 'backend') return <Server className={className} />;
  return <Globe className={className} />;
}

export function EventRowIcon({ name }: { name: string }) {
  const lc = name.toLowerCase();
  const icon =
    lc === '$revenue' || lc.includes('checkout') || lc.includes('purchase') ? (
      <DollarSign className="size-3.5 text-emerald-400" />
    ) : lc === '$ai_generation' || lc.includes('ai_') ? (
      <Cpu className="size-3.5 text-blue-400" />
    ) : lc === 'signup_completed' || lc.includes('signup') || lc.includes('register') ? (
      <UserPlus className="size-3.5 text-sky-400" />
    ) : lc.includes('login') || lc.includes('signin') ? (
      <LogIn className="size-3.5 text-indigo-400" />
    ) : lc === 'screen_view' ? (
      <Eye className="size-3.5 text-muted-foreground" />
    ) : (
      <Zap className="size-3.5 text-muted-foreground" />
    );
  return <span className="inline-flex size-4 shrink-0 items-center justify-center">{icon}</span>;
}
