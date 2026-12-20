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
    globalProperties: options.globalProperties ?? {},
  });
  return `window.td=window.td||function(){(window.td.q=window.td.q||[]).push(arguments);};window.td('init',${initCfg});`;
}

declare global {
  interface Window {
    td?: {
      (...args: unknown[]): void;
      q?: unknown[][];
    };
  }
}

/** Safe client-side dispatch helper compatible with SSR & React Server Components. */
export function trackEvent(name: string, properties?: Record<string, unknown>): void {
  if (typeof window === 'undefined') return;
  window.td =
    window.td ||
    ((...args: unknown[]) => {
      (window.td!.q = window.td!.q || []).push(args);
    });
  window.td('track', name, properties ?? {});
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
  if (typeof window === 'undefined') return;
  window.td =
    window.td ||
    ((...args: unknown[]) => {
      (window.td!.q = window.td!.q || []).push(args);
    });
  window.td('identify', { profileId, ...(traits ?? {}) });
}

const AI_BOT_PATTERN =
  /GPTBot|OAI-SearchBot|ChatGPT-User|PerplexityBot|Perplexity-User|ClaudeBot|Claude-SearchBot|Claude-User|Claude-Web|anthropic-ai|Google-Extended|Applebot-Extended|Bytespider|DeepSeekBot|CCBot|Meta-ExternalAgent|MistralAI-User|YouBot/i;

export interface AiCrawlerMiddlewareConfig {
  clientId: string;
  apiUrl: string;
  clientSecret?: string;
  fetchImpl?: typeof fetch;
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
      const resp = await fetchFn(`${base}/v1/ingest/crawlers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          path: req.path,
          user_agent: req.userAgent,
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
