import { useEffect, useState, type ReactNode } from 'react';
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
  { match: /(^|\.)google\./i, label: 'Google', domain: 'google.com' },
  { match: /(^|\.)(chatgpt\.com|chat\.openai\.com|openai\.com)$/i, label: 'ChatGPT', domain: 'chatgpt.com' },
  { match: /(^|\.)perplexity\.ai$/i, label: 'Perplexity', domain: 'perplexity.ai' },
  { match: /(^|\.)claude\.ai$/i, label: 'Claude', domain: 'claude.ai' },
  { match: /(^|\.)deepseek\.com$/i, label: 'DeepSeek', domain: 'deepseek.com' },
  { match: /(^|\.)(kimi\.moonshot\.cn|moonshot\.cn)$/i, label: 'Kimi', domain: 'kimi.moonshot.cn' },
  { match: /(^|\.)gemini\.google\.com$/i, label: 'Gemini', domain: 'gemini.google.com' },
  { match: /(^|\.)(bing\.com|cn\.bing\.com)$/i, label: 'Bing', domain: 'bing.com' },
  { match: /(^|\.)yandex\./i, label: 'Yandex', domain: 'yandex.com' },
  { match: /(^|\.)baidu\.com$/i, label: 'Baidu', domain: 'baidu.com' },
  { match: /(^|\.)duckduckgo\.com$/i, label: 'DuckDuckGo', domain: 'duckduckgo.com' },
  { match: /(^|\.)github\.com$/i, label: 'GitHub', domain: 'github.com' },
  { match: /(^|\.)(twitter\.com|x\.com|t\.co)$/i, label: 'X / Twitter', domain: 'x.com' },
  { match: /(^|\.)reddit\.com$/i, label: 'Reddit', domain: 'reddit.com' },
  { match: /(^|\.)youtube\.com$/i, label: 'YouTube', domain: 'youtube.com' },
  { match: /(^|\.)linkedin\.com$/i, label: 'LinkedIn', domain: 'linkedin.com' },
  { match: /(^|\.)news\.ycombinator\.com$/i, label: 'Hacker News', domain: 'news.ycombinator.com' },
  { match: /(^|\.)producthunt\.com$/i, label: 'Product Hunt', domain: 'producthunt.com' },
  { match: /(^|\.)zhihu\.com$/i, label: 'Zhihu', domain: 'zhihu.com' },
];

const KNOWN_DOMAIN_BY_KEYWORD: Record<string, string> = {
  google: 'google.com',
  chatgpt: 'chatgpt.com',
  gpt: 'chatgpt.com',
  openai: 'chatgpt.com',
  perplexity: 'perplexity.ai',
  claude: 'claude.ai',
  deepseek: 'deepseek.com',
  kimi: 'kimi.moonshot.cn',
  gemini: 'gemini.google.com',
  bing: 'bing.com',
  yandex: 'yandex.com',
  baidu: 'baidu.com',
  duckduckgo: 'duckduckgo.com',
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
// Crisp Site Favicon (zero broken image frames + dark-mode monochrome safety)
// ---------------------------------------------------------------------------

/** Monochrome-black favicons that vanish against dark cards unless inverted. */
const DARK_INVERT_FAVICON_HOSTS = new Set([
  'github.com',
  'x.com',
  'twitter.com',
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

function OpenAiGlyph({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className="shrink-0 text-foreground"
    >
      <path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z" />
    </svg>
  );
}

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

  // Use a theme-aware inline SVG for ChatGPT/OpenAI because its external favicon is black-on-transparent
  // and becomes unreadable on dark surfaces.
  if (clean && /(^|\.)(chatgpt\.com|openai\.com)$/i.test(clean)) {
    return (
      <span className="inline-flex size-4 shrink-0 items-center justify-center">
        <OpenAiGlyph size={Math.max(12, size - 1)} />
      </span>
    );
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
  | 'utm_content';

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

export function countryCodeToFlag(code: string): string | null {
  const c = code.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) return null;
  const base = 0x1f1e6;
  return String.fromCodePoint(base + c.charCodeAt(0) - 65, base + c.charCodeAt(1) - 65);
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

function MiniBrandBadge({ letter, color }: { letter: string; color: string }) {
  return (
    <span
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] font-mono text-[9px] font-bold text-white"
      style={{ backgroundColor: color }}
    >
      {letter}
    </span>
  );
}

export function TechRowIcon({
  kind,
  value,
}: {
  kind: 'devices' | 'os' | 'browsers';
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

  if (kind === 'os') {
    if (lc.includes('mac') || lc.includes('ios') || lc.includes('darwin')) {
      return <MiniBrandBadge letter="" color="#52525b" />;
    }
    if (lc.includes('win')) return <MiniBrandBadge letter="W" color="#2563eb" />;
    if (lc.includes('android')) return <MiniBrandBadge letter="A" color="#16a34a" />;
    if (lc.includes('linux') || lc.includes('ubuntu')) return <MiniBrandBadge letter="L" color="#d97706" />;
    if (lc.includes('chrome')) return <MiniBrandBadge letter="C" color="#0284c7" />;
    return (
      <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        <Monitor className="size-3.5" />
      </span>
    );
  }

  // browsers & desktop app runtimes
  if (lc.includes('electron')) return <MiniBrandBadge letter="El" color="#47848f" />;
  if (lc.includes('tauri')) return <MiniBrandBadge letter="Ta" color="#d97706" />;
  if (lc.includes('chrome') || lc.includes('chromium')) return <MiniBrandBadge letter="C" color="#2563eb" />;
  if (lc.includes('safari')) return <MiniBrandBadge letter="S" color="#0ea5e9" />;
  if (lc.includes('firefox')) return <MiniBrandBadge letter="F" color="#ea580c" />;
  if (lc.includes('edge')) return <MiniBrandBadge letter="E" color="#0284c7" />;
  if (lc.includes('brave')) return <MiniBrandBadge letter="B" color="#f97316" />;
  if (lc.includes('arc')) return <MiniBrandBadge letter="A" color="#6366f1" />;
  if (lc.includes('opera')) return <MiniBrandBadge letter="O" color="#dc2626" />;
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
    ) : lc.includes('signup') || lc.includes('register') ? (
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
