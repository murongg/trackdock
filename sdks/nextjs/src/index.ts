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
  fetchImpl?: typeof fetch;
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
      const resp = await fetchFn(`${base}/v1/ingest/crawlers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          path: req.path,
          user_agent: req.userAgent,
          client_ip: crawlerIp(ip),
          method: req.method ?? 'GET',
          status_code: req.statusCode ?? 200,
        }),
      });
      return resp.ok;
    } catch {
      // Never fail user middleware requests if analytics telemetry is temporarily unreachable.
      return false;
    }
  };
}
