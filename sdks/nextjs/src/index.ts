export interface TrackdockNextOptions {
  /** Public client ID (e.g. `td_pub_xxx`). */
  clientId: string;
  /** Trackdock host origin (e.g. `https://analytics.example.com`). */
  apiUrl: string;
  /** Override script URL (defaults to `${apiUrl}/td.js`). */
  scriptUrl?: string;
  trackScreenViews?: boolean;
  trackOutgoingLinks?: boolean;
  trackAttributes?: boolean;
  /** Exclude exact paths and subtrees such as `/admin/*`. */
  excludePaths?: readonly string[];
  /** Additional URL query parameters to remove, matched case-insensitively. */
  redactParams?: readonly string[];
  globalProperties?: Record<string, unknown>;
}

export interface TrackdockScriptDescriptor {
  src: string;
  defer: boolean;
  async: boolean;
  'data-client-id': string;
  'data-api-url': string;
  'data-track-screen-views': string;
  'data-track-outgoing-links': string;
  'data-track-attributes': string;
  'data-exclude-paths'?: string;
  'data-redact-params'?: string;
}

/** Builds Next.js `<Script>` / `<script>` attributes for zero-bundle drop-in tracking. */
export function buildTrackdockScriptProps(
  options: TrackdockNextOptions,
): TrackdockScriptDescriptor {
  const base = options.apiUrl.replace(/\/+$/, '');
  return {
    src: options.scriptUrl ?? `${base}/td.js`,
    defer: true,
    async: true,
    'data-client-id': options.clientId,
    'data-api-url': `${base}/e`,
    'data-track-screen-views': options.trackScreenViews === false ? 'false' : 'true',
    'data-track-outgoing-links': options.trackOutgoingLinks ? 'true' : 'false',
    'data-track-attributes': options.trackAttributes === false ? 'false' : 'true',
    ...(options.excludePaths && { 'data-exclude-paths': JSON.stringify(options.excludePaths) }),
    ...(options.redactParams && { 'data-redact-params': JSON.stringify(options.redactParams) }),
  };
}

/** Inline bootstrap stub so calls made before `/td.js` finishes loading are queued and replayed. */
export function buildTrackdockInitSnippet(options: TrackdockNextOptions): string {
  const initCfg = JSON.stringify({
    clientId: options.clientId,
    apiUrl: `${options.apiUrl.replace(/\/+$/, '')}/e`,
    trackScreenViews: options.trackScreenViews !== false,
    trackOutgoingLinks: Boolean(options.trackOutgoingLinks),
    trackAttributes: options.trackAttributes !== false,
    excludePaths: options.excludePaths,
    redactParams: options.redactParams,
    globalProperties: options.globalProperties ?? {},
  }).replace(/</g, '\\u003c');
  return `window.td=window.td||(${queueCommand.toString()});window.td('init',${initCfg});`;
}

declare global {
  interface Window {
    td?: {
      (...args: unknown[]): void;
      q?: unknown[][];
    };
  }
}

type EventProperties = Record<string, unknown>;

/** Augment this interface to type custom event names and properties in your app. */
export interface TrackdockEvents {}

export interface EventOptions {
  /** Stable business event identifier. Reuse it when retrying the same event. */
  eventId?: string;
}

type EventArgs<Events> = {
  [Name in keyof Events & string]: {} extends Events[Name]
    ? [name: Name, properties?: Events[Name], options?: EventOptions]
    : [name: Name, properties: Events[Name], options?: EventOptions];
}[keyof Events & string];

export interface AiGenerationInput {
  model: string;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  latencyMs?: number;
  status?: 'ok' | 'error';
  properties?: EventProperties;
}

function dispatch(...args: unknown[]): void {
  if (typeof window === 'undefined') return;
  window.td ??= queueCommand.bind(undefined);
  window.td(...args);
}

// Serialized into the inline bootstrap, so this function must be self-contained.
function queueCommand(...args: unknown[]): void {
  const location = window.location;
  if (location) {
    Object.assign(args, { context: {
      path: location.pathname,
      origin: location.origin,
      search: location.search,
      referrer: typeof document === 'undefined' ? '' : document.referrer,
      timestamp: Date.now(),
    } });
  }
  (window.td!.q ??= []).push(args);
}

export function trackEvent(...args: EventArgs<keyof TrackdockEvents extends never ? Record<string, EventProperties> : TrackdockEvents>): void;
export function trackEvent(name: string, properties: unknown = {}, options?: EventOptions): void {
  if (options) dispatch('track', name, properties, options);
  else dispatch('track', name, properties);
}

export function trackScreenView(path?: string, properties: EventProperties = {}): void {
  dispatch('screenView', path, properties);
}

export function identifyUser(
  profileId: string,
  traits?: {
    email?: string;
    firstName?: string;
    lastName?: string;
    avatar?: string;
    properties?: Record<string, unknown>;
  },
): void {
  dispatch('identify', { profileId, ...traits });
}

export function aliasUser(profileId: string, deviceId: string): void {
  if (!profileId?.trim() || !deviceId?.trim() || profileId === deviceId) return;
  dispatch('alias', profileId, deviceId);
}

export function increment(property: string, value = 1): void {
  dispatch('increment', property, value);
}

export function decrement(property: string, value = 1): void {
  dispatch('decrement', property, value);
}

export function trackRevenue(amount: number, currency = 'USD', properties: EventProperties = {}, options?: EventOptions): void {
  if (options) dispatch('revenue', amount, currency, properties, options);
  else dispatch('revenue', amount, currency, properties);
}

export function setGlobalProperties(properties: EventProperties): void {
  dispatch('setGlobalProperties', properties);
}

export function clear(): void {
  dispatch('clear');
}

export function trackAiGeneration(input: AiGenerationInput): void {
  dispatch('track', '$ai_generation', {
    model: input.model,
    provider: input.provider ?? 'custom',
    input_tokens: input.inputTokens ?? 0,
    output_tokens: input.outputTokens ?? 0,
    cost_usd: input.costUsd ?? 0,
    latency_ms: input.latencyMs ?? 0,
    status: input.status ?? 'ok',
    ...(input.properties ?? {}),
  });
}

const AI_BOT_PATTERN =
  /GPTBot|OAI-SearchBot|ChatGPT-User|PerplexityBot|Perplexity-User|ClaudeBot|Claude-SearchBot|Claude-User|Claude-Web|anthropic-ai|Google-Extended|Applebot-Extended|Bytespider|DeepSeekBot|CCBot|Meta-ExternalAgent|MistralAI-User|YouBot/i;

export interface AiCrawlerMiddlewareConfig {
  clientId: string;
  apiUrl: string;
  clientSecret?: string;
  /** Only enable behind a trusted proxy that overwrites this header with one address. */
  trustedIpHeader?: 'cf-connecting-ip' | 'x-real-ip' | 'x-forwarded-for';
  /** Maximum ms to wait for Trackdock before aborting (default 5000). */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_UPSTREAM_TIMEOUT_MS = 5_000;

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit & { next?: { revalidate: number } },
  timeoutMs: number,
): Promise<Response> {
  if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) {
    return fetchFn(url, init);
  }
  const controller = new AbortController();
  let timedOut = false;
  // Keep this per-request timer referenced (it is always cleared in finally) so the event loop
  // cannot exit while an awaited fetch is still pending.
  const timer = setTimeout(() => {
    timedOut = true;
    const err = new Error(`Trackdock upstream timed out after ${timeoutMs}ms`);
    err.name = 'TimeoutError';
    controller.abort(err);
  }, timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      const timeoutErr = new Error(`Trackdock upstream timed out after ${timeoutMs}ms`);
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function isTimeoutError(err: unknown): boolean {
  return Boolean(
    err &&
      typeof err === 'object' &&
      ((err as { name?: string }).name === 'TimeoutError' ||
        (err as { name?: string }).name === 'AbortError'),
  );
}

// Edge runtimes lack node:net. Restrict URL parsing to IP literals and reject shorthand IPv4.
function crawlerIp(value?: string | null): string | undefined {
  if (typeof value !== 'string' || !/^[a-f0-9:.]{2,45}$/i.test(value)) return;
  try {
    if (value.includes(':')) {
      new URL(`http://[${value}]/`);
      return value;
    }
    if (/^\d+(\.\d+){3}$/.test(value) && new URL(`http://${value}/`).hostname === value) return value;
  } catch {
    return;
  }
}

/**
 * Lightweight AI Crawler telemetry reporter for Next.js `middleware.ts`.
 * Non-blocking: detects known AI search/indexing bots and forwards hits to `/v1/ingest/crawlers`.
 */
export function createAiCrawlerReporter(config: AiCrawlerMiddlewareConfig) {
  const base = config.apiUrl.replace(/\/+$/, '');
  const fetchFn = config.fetchImpl ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;

  return async function reportIfAiBot(req: {
    path: string;
    userAgent: string;
    /** Direct peer or trusted platform address. Takes precedence over trustedIpHeader. */
    clientIp?: string;
    headers?: Pick<Headers, 'get'>;
    method?: string;
    statusCode?: number;
  }): Promise<boolean> {
    if (!AI_BOT_PATTERN.test(req.userAgent)) {
      return false;
    }
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'trackdock-client-id': config.clientId,
    };
    if (config.clientSecret) {
      headers['trackdock-client-secret'] = config.clientSecret;
    }
    try {
      const ip = req.clientIp ?? (config.trustedIpHeader && req.headers?.get(config.trustedIpHeader));
      const resp = await fetchWithTimeout(
        fetchFn,
        `${base}/v1/ingest/crawlers`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            path: req.path,
            user_agent: req.userAgent,
            client_ip: crawlerIp(ip),
            method: req.method ?? 'GET',
            status_code: req.statusCode ?? 200,
          }),
        },
        timeoutMs,
      );
      return resp.ok;
    } catch {
      // Never fail user middleware requests if analytics telemetry is temporarily unreachable.
      return false;
    }
  };
}

export type TrackdockNextWidgetType = 'realtime' | 'counter' | 'badge';
export type TrackdockNextWidgetTheme = 'auto' | 'light' | 'dark' | 'accent';

export interface TrackdockNextWidgetOptions {
  /** Trackdock server origin, e.g. `https://analytics.example.com`. */
  apiUrl: string;
  /** Public widget token (`wgt_...`) from Project Settings -> Widgets. */
  shareId: string;
  theme?: TrackdockNextWidgetTheme;
  bg?: 'card' | 'transparent';
  color?: string;
  style?: 'pill' | 'minimal' | 'card' | 'flat';
  label?: string;
  showBranding?: boolean;
}

export interface TrackdockNextIframeDescriptor {
  src: string;
  width: string | number;
  height: number;
  loading: 'lazy';
  title: string;
  style: {
    border: string;
    overflow?: string;
    background?: string;
    borderRadius?: string;
    pointerEvents?: 'none';
  };
}

function sanitizeNextHex(raw?: string): string | undefined {
  const trimmed = (raw ?? '').trim();
  const stripped = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  return /^[0-9a-fA-F]{6}$/.test(stripped) ? `#${stripped.toLowerCase()}` : undefined;
}

/** Builds Next.js / React `<iframe {...props} />` attributes for any Trackdock embeddable widget. */
export function buildWidgetIframeProps(
  type: TrackdockNextWidgetType,
  options: TrackdockNextWidgetOptions,
): TrackdockNextIframeDescriptor {
  const base = options.apiUrl.replace(/\/+$/, '');
  const qs = new URLSearchParams();
  qs.set('shareId', options.shareId);
  if (options.theme) qs.set('theme', options.theme);
  if (options.bg === 'transparent' && type !== 'badge') qs.set('bg', 'transparent');
  const hex = sanitizeNextHex(options.color);
  if (hex) qs.set('color', hex);
  if (type === 'counter' && options.style === 'minimal') qs.set('style', 'minimal');
  if (options.label?.trim()) qs.set('label', options.label.trim().slice(0, 24));
  if (options.showBranding === false) qs.set('branding', 'false');
  const src = `${base}/widget/${type}?${qs.toString()}`;

  if (type === 'counter') {
    return {
      src,
      width: 260,
      height: options.style === 'minimal' ? 28 : 36,
      loading: 'lazy',
      title: 'Trackdock Live Visitors',
      style: { border: 'none', overflow: 'hidden', background: 'transparent' },
    };
  }
  if (type === 'badge') {
    return {
      src,
      width: 252,
      height: 52,
      loading: 'lazy',
      title: 'Trackdock Analytics Badge',
      style: { border: 'none', overflow: 'hidden', background: 'transparent', pointerEvents: 'none' },
    };
  }
  return {
    src,
    width: '100%',
    height: 390,
    loading: 'lazy',
    title: 'Trackdock Realtime Analytics',
    style:
      options.bg === 'transparent'
        ? { border: 'none', background: 'transparent' }
        : { border: 'none', borderRadius: '14px' },
  };
}

/** Builds the dynamic SVG badge URL (`/v1/public/widgets/{token}/badge.svg`) for `<img />` or READMEs. */
export function buildBadgeSvgUrl(
  options: Pick<TrackdockNextWidgetOptions, 'apiUrl' | 'shareId' | 'theme' | 'color' | 'label'> & {
    style?: 'card' | 'flat';
  },
): string {
  const base = options.apiUrl.replace(/\/+$/, '');
  const qs = new URLSearchParams();
  if (options.style && options.style !== 'card') qs.set('style', options.style);
  if (options.theme && options.theme !== 'dark') qs.set('theme', options.theme);
  const hex = sanitizeNextHex(options.color);
  if (hex) qs.set('color', hex);
  if (options.label?.trim()) qs.set('label', options.label.trim().slice(0, 24));
  const suffix = qs.toString();
  return `${base}/v1/public/widgets/${encodeURIComponent(options.shareId)}/badge.svg${suffix ? `?${suffix}` : ''}`;
}

/** Fetches public widget aggregates inside Next.js Server Components or Route Handlers. */
export async function fetchWidgetServerData<T = Record<string, unknown>>(
  type: TrackdockNextWidgetType,
  options: {
    apiUrl: string;
    shareId: string;
    revalidateSeconds?: number;
    /** Maximum ms to wait before aborting so SSR never hangs (default 5000). */
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<T | null> {
  const base = options.apiUrl.replace(/\/+$/, '');
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const init: RequestInit & { next?: { revalidate: number } } = {};
  if (typeof options.revalidateSeconds === 'number') {
    init.next = { revalidate: Math.max(0, options.revalidateSeconds) };
  }
  try {
    const resp = await fetchWithTimeout(
      fetchFn,
      `${base}/v1/public/widgets/${encodeURIComponent(options.shareId)}/${type}`,
      init,
      timeoutMs,
    );
    if (!resp.ok) return null;
    return (await resp.json()) as T;
  } catch {
    // Never crash SSR rendering when analytics telemetry is slow or unreachable.
    return null;
  }
}

export interface TrackdockProxyOptions {
  /** Upstream Trackdock server origin, e.g. `https://analytics.trackdock.dev`. */
  apiUrl: string;
  /**
   * Ordered list of request headers trusted to carry the real visitor IP on your edge/proxy.
   * Defaults to `['cf-connecting-ip', 'x-real-ip', 'x-forwarded-for', 'x-vercel-forwarded-for']`.
   * When your app sits behind a custom proxy header (e.g. Caddy's `x-app-client-ip`), put it first.
   */
  trustedIpHeaders?: readonly string[];
  /** Maximum ms to wait for upstream Trackdock responses before returning 504 (default 5000). */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface TrackdockRouteHandler {
  (req: Request): Promise<Response>;
  GET: (req: Request) => Promise<Response>;
  POST: (req: Request) => Promise<Response>;
}

const DEFAULT_PROXY_IP_HEADERS = [
  'cf-connecting-ip',
  'x-real-ip',
  'x-forwarded-for',
  'x-vercel-forwarded-for',
] as const;

const PROXY_WIDGET_PATH_RE = /\/(v1\/public\/widgets\/[A-Za-z0-9_-]+\/(?:counter|badge|realtime|badge\.svg))$/;

function extractProxyVisitorIp(
  headers: Headers,
  headerOrder: readonly string[],
): string | undefined {
  for (const name of headerOrder) {
    const raw = headers.get(name);
    if (!raw) continue;
    const candidate = name.toLowerCase() === 'x-forwarded-for' ? raw.split(',')[0]?.trim() : raw.trim();
    const valid = crawlerIp(candidate);
    if (valid) return valid;
  }
  return undefined;
}

/**
 * First-party reverse proxy route handler for Next.js App Router (or any Fetch-standard runtime).
 *
 * Mount at e.g. `app/api/t/[...path]/route.ts`:
 * ```ts
 * import { createTrackdockRouteHandler } from '@trackdock/nextjs';
 * export const { GET, POST } = createTrackdockRouteHandler({ apiUrl: 'https://analytics.trackdock.dev' });
 * ```
 *
 * Strictly allowlists ingest (`/e`, `/track`), scripts (`/td.js`, `/op1.js`), and public widget
 * endpoints (`/v1/public/widgets/{token}/...`), forwarding the real end-user IP via
 * `trackdock-client-ip` so Cloudflare orange-cloud setups preserve true visitor IPs and GeoIP.
 */
export function createTrackdockRouteHandler(
  options: TrackdockProxyOptions,
): TrackdockRouteHandler {
  const base = options.apiUrl.replace(/\/+$/, '');
  const ipHeaders = options.trustedIpHeaders ?? DEFAULT_PROXY_IP_HEADERS;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;

  const handler = async function trackdockProxyHandler(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const search = url.search;
    const method = req.method.toUpperCase();

    if (method === 'GET') {
      if (pathname.endsWith('/td.js') || pathname.endsWith('/op1.js')) {
        const scriptFile = pathname.endsWith('/op1.js') ? '/op1.js' : '/td.js';
        try {
          const upstream = await fetchWithTimeout(
            fetchFn,
            `${base}${scriptFile}${search}`,
            { method: 'GET' },
            timeoutMs,
          );
          const body = await upstream.text();
          return new Response(body, {
            status: upstream.status,
            headers: {
              'content-type': upstream.headers.get('content-type') ?? 'application/javascript; charset=utf-8',
              'cache-control': 'public, max-age=86400, stale-while-revalidate=86400',
            },
          });
        } catch (err) {
          return new Response(
            JSON.stringify({ error: isTimeoutError(err) ? 'Trackdock script request timed out' : 'Failed to proxy Trackdock script' }),
            {
              status: isTimeoutError(err) ? 504 : 502,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
      }

      const widgetMatch = pathname.match(PROXY_WIDGET_PATH_RE);
      if (widgetMatch) {
        try {
          const upstream = await fetchWithTimeout(
            fetchFn,
            `${base}/${widgetMatch[1]}${search}`,
            { method: 'GET' },
            timeoutMs,
          );
          const body = await upstream.arrayBuffer();
          const outHeaders = new Headers();
          const ct = upstream.headers.get('content-type');
          if (ct) outHeaders.set('content-type', ct);
          const cc = upstream.headers.get('cache-control');
          if (cc) outHeaders.set('cache-control', cc);
          return new Response(body, { status: upstream.status, headers: outHeaders });
        } catch (err) {
          return new Response(
            JSON.stringify({ error: isTimeoutError(err) ? 'Trackdock widget request timed out' : 'Failed to proxy Trackdock widget' }),
            {
              status: isTimeoutError(err) ? 504 : 502,
              headers: { 'content-type': 'application/json' },
            },
          );
        }
      }

      return new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (method === 'POST' && (pathname.endsWith('/e') || pathname.endsWith('/track'))) {
      const targetPath = pathname.endsWith('/track') ? '/track' : '/e';
      const forwardHeaders = new Headers();
      forwardHeaders.set(
        'content-type',
        req.headers.get('content-type') ?? 'text/plain;charset=UTF-8',
      );
      const origin = req.headers.get('origin') ?? `${url.protocol}//${url.host}`;
      forwardHeaders.set('origin', origin);

      // Forward only explicit analytics, client-hint, and fetch-metadata headers (for server-side
      // device parsing and multi-signal bot detection); never forward site cookies or auth.
      for (const h of [
        'user-agent',
        'accept-language',
        'sec-ch-ua',
        'sec-ch-ua-mobile',
        'sec-ch-ua-platform',
        'sec-ch-ua-model',
        'sec-ch-ua-platform-version',
        'sec-fetch-dest',
        'sec-fetch-mode',
        'sec-fetch-site',
        'trackdock-client-id',
        'openpanel-client-id',
      ]) {
        const val = req.headers.get(h);
        if (val) forwardHeaders.set(h, val);
      }

      const visitorIp = extractProxyVisitorIp(req.headers, ipHeaders);
      if (visitorIp) {
        forwardHeaders.set('trackdock-client-ip', visitorIp);
      }

      try {
        const rawBody = await req.arrayBuffer();
        const upstream = await fetchWithTimeout(
          fetchFn,
          `${base}${targetPath}${search}`,
          {
            method: 'POST',
            headers: forwardHeaders,
            body: rawBody,
          },
          timeoutMs,
        );
        const respBody = await upstream.arrayBuffer();
        return new Response(respBody, {
          status: upstream.status,
          headers: {
            'content-type': upstream.headers.get('content-type') ?? 'application/json',
          },
        });
      } catch (err) {
        return new Response(
          JSON.stringify({ error: isTimeoutError(err) ? 'Trackdock ingest request timed out' : 'Failed to proxy Trackdock event' }),
          {
            status: isTimeoutError(err) ? 504 : 502,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
    }

    return new Response(JSON.stringify({ error: 'Not found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  };

  handler.GET = handler;
  handler.POST = handler;
  return handler;
}
