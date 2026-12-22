export interface TrackdockNodeConfig {
  clientId: string;
  clientSecret?: string;
  apiUrl?: string;
  batchSize?: number;
  flushIntervalMs?: number;
  /** Maximum ms to wait for Trackdock HTTP responses before aborting (default 5000). */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_UPSTREAM_TIMEOUT_MS = 5_000;

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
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

export interface TrackOptions {
  /** Stable business event identifier. Reuse it when retrying the same event. */
  eventId?: string;
  profileId?: string;
  deviceId?: string;
  sessionId?: string;
  path?: string;
  referrer?: string;
  timestamp?: number;
  properties?: Record<string, unknown>;
}

export interface IdentifyPayload {
  profileId: string;
  deviceId?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  avatar?: string;
  properties?: Record<string, unknown>;
}

export interface AiGenerationPayload {
  profileId?: string;
  model: string;
  provider: string;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  latencyMs?: number;
  status?: 'ok' | 'error';
  properties?: Record<string, unknown>;
}

export interface CrawlerHitPayload {
  path: string;
  userAgent: string;
  /** Original request IP from the direct peer or a trusted proxy. */
  clientIp?: string;
  method?: string;
  statusCode?: number;
  latencyMs?: number;
  responseBytes?: number;
  botName?: string;
  botCategory?: string;
  timestamp?: number;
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

interface QueuedEnvelope {
  type: string;
  payload: Record<string, unknown>;
}

export class TrackdockServerClient {
  private readonly clientId: string;
  private readonly clientSecret?: string;
  private readonly baseUrl: string;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private queue: QueuedEnvelope[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(config: TrackdockNodeConfig) {
    this.clientId = config.clientId;
    this.clientSecret = config.clientSecret;
    this.baseUrl = (config.apiUrl ?? 'http://localhost:3000').replace(/\/+$/, '');
    this.batchSize = Math.max(1, Math.min(config.batchSize ?? 25, 100));
    this.timeoutMs = config.timeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;

    const intervalMs = config.flushIntervalMs ?? 2000;
    if (intervalMs > 0) {
      this.timer = setInterval(() => {
        void this.flush().catch(() => {});
      }, intervalMs);
      (this.timer as unknown as { unref?: () => void })?.unref?.();
    }
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      'content-type': 'application/json',
      'trackdock-client-id': this.clientId,
    };
    if (this.clientSecret) {
      h['trackdock-client-secret'] = this.clientSecret;
    }
    return h;
  }

  private enqueue(envelope: QueuedEnvelope): void {
    this.queue.push(envelope);
    if (this.queue.length >= this.batchSize) {
      void this.flush().catch(() => {});
    }
  }

  track(name: string, opts: TrackOptions = {}): void {
    this.enqueue({
      type: 'track',
      payload: {
        name,
        eventId: opts.eventId,
        source: 'server',
        profileId: opts.profileId,
        deviceId: opts.deviceId,
        sessionId: opts.sessionId,
        path: opts.path,
        referrer: opts.referrer,
        timestamp: opts.timestamp ?? Date.now(),
        properties: opts.properties ?? {},
      },
    });
  }

  identify(payload: IdentifyPayload): void {
    this.enqueue({
      type: 'identify',
      payload: {
        source: 'server',
        profileId: payload.profileId,
        deviceId: payload.deviceId,
        email: payload.email,
        firstName: payload.firstName,
        lastName: payload.lastName,
        avatar: payload.avatar,
        timestamp: Date.now(),
        properties: payload.properties ?? {},
      },
    });
  }

  increment(profileId: string, property: string, value = 1): void {
    this.enqueue({
      type: 'increment',
      payload: { profileId, property, value, timestamp: Date.now() },
    });
  }

  decrement(profileId: string, property: string, value = 1): void {
    this.enqueue({
      type: 'decrement',
      payload: { profileId, property, value, timestamp: Date.now() },
    });
  }

  alias(deviceId: string, profileId: string): void {
    this.enqueue({
      type: 'alias',
      payload: { deviceId, profileId, timestamp: Date.now() },
    });
  }

  revenue(
    amount: number,
    currency = 'USD',
    opts: TrackOptions = {},
  ): void {
    this.enqueue({
      type: 'revenue',
      payload: {
        name: '$revenue',
        eventId: opts.eventId,
        source: 'server',
        revenue: amount,
        currency: currency.toUpperCase(),
        profileId: opts.profileId,
        deviceId: opts.deviceId,
        sessionId: opts.sessionId,
        path: opts.path,
        referrer: opts.referrer,
        timestamp: opts.timestamp ?? Date.now(),
        properties: opts.properties ?? {},
      },
    });
  }

  /** Tracks an LLM generation event (`$ai_generation`) for Trackdock AI Observability. */
  aiGeneration(payload: AiGenerationPayload): void {
    this.track('$ai_generation', {
      profileId: payload.profileId,
      properties: {
        ...(payload.properties ?? {}),
        model: payload.model,
        provider: payload.provider,
        input_tokens: payload.inputTokens,
        output_tokens: payload.outputTokens,
        cost_usd: payload.costUsd ?? 0,
        latency_ms: payload.latencyMs ?? 0,
        status: payload.status ?? 'ok',
      },
    });
  }

  /** Sends one or more server-side AI crawler hits (`GPTBot`, `PerplexityBot`, `ClaudeBot`, etc.) to GEO telemetry. */
  async trackCrawlerHits(hits: CrawlerHitPayload[]): Promise<{ accepted: number; ignored: number }> {
    const resp = await fetchWithTimeout(
      this.fetchImpl,
      `${this.baseUrl}/v1/ingest/crawlers`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          hits: hits.map((h) => ({
            path: h.path,
            user_agent: h.userAgent,
            client_ip: crawlerIp(h.clientIp),
            method: h.method ?? 'GET',
            status_code: h.statusCode ?? 200,
            latency_ms: h.latencyMs ?? 0,
            response_bytes: h.responseBytes ?? 0,
            bot_name: h.botName,
            bot_category: h.botCategory,
            timestamp: h.timestamp ?? Date.now(),
          })),
        }),
      },
      this.timeoutMs,
    );
    if (!resp.ok) {
      throw new Error(`Trackdock crawler ingest failed: HTTP ${resp.status}`);
    }
    return (await resp.json()) as { accepted: number; ignored: number };
  }

  private readonly inFlight = new Set<Promise<number>>();

  async flush(): Promise<number> {
    const request = this.sendBatch();
    this.inFlight.add(request);
    try {
      return await request;
    } finally {
      this.inFlight.delete(request);
    }
  }

  private async sendBatch(): Promise<number> {
    if (this.queue.length === 0) return 0;
    const batch = this.queue.splice(0, 100);
    let resp: Response;
    try {
      resp = await fetchWithTimeout(
        this.fetchImpl,
        `${this.baseUrl}/track`,
        {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(batch),
        },
        this.timeoutMs,
      );
    } catch (err) {
      // Re-queue on transient network errors (bounded to 1000 items to avoid OOM).
      this.queue.unshift(...batch);
      if (this.queue.length > 1000) this.queue.length = 1000;
      throw err;
    }
    if (!resp.ok) {
      // Only re-queue retryable 5xx/429 responses; drop 4xx poison payloads.
      if (resp.status >= 500 || resp.status === 429) {
        this.queue.unshift(...batch);
        if (this.queue.length > 1000) this.queue.length = 1000;
      }
      throw new Error(`Trackdock track flush failed: HTTP ${resp.status}`);
    }
    return batch.length;
  }

  async shutdown(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const settled = await Promise.allSettled(this.inFlight);
    const failure = settled.find(result => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
    while (this.queue.length > 0) {
      await this.flush();
    }
  }
}

export function createTrackdockServer(config: TrackdockNodeConfig): TrackdockServerClient {
  return new TrackdockServerClient(config);
}

export interface TrackdockProxyOptions {
  /** Upstream Trackdock server origin, e.g. `https://analytics.trackdock.dev`. */
  apiUrl: string;
  /**
   * Ordered list of request headers trusted to carry the real visitor IP on your edge/proxy.
   * Defaults to `['cf-connecting-ip', 'x-real-ip', 'x-forwarded-for', 'x-vercel-forwarded-for']`.
   */
  trustedIpHeaders?: readonly string[];
  /** Maximum ms to wait for upstream Trackdock responses before returning 504 (default 5000). */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface TrackdockProxyHandler {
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

const PROXY_WIDGET_PATH_RE =
  /\/(v1\/public\/widgets\/[A-Za-z0-9_-]+\/(?:counter|badge|realtime|badge\.svg))$/;

function extractProxyVisitorIp(
  headers: Headers,
  headerOrder: readonly string[],
): string | undefined {
  for (const name of headerOrder) {
    const raw = headers.get(name);
    if (!raw) continue;
    const candidate =
      name.toLowerCase() === 'x-forwarded-for' ? raw.split(',')[0]?.trim() : raw.trim();
    const valid = crawlerIp(candidate);
    if (valid) return valid;
  }
  return undefined;
}

/**
 * Framework-agnostic first-party reverse proxy handler using standard Web Fetch `Request`/`Response`
 * (works with Hono, Cloudflare Workers, Bun, Deno, Astro, SvelteKit, Remix, and Next.js).
 *
 * Strictly allowlists ingest (`/e`, `/track`), scripts (`/td.js`, `/op1.js`), and public widget
 * endpoints (`/v1/public/widgets/{token}/...`), forwarding the real end-user IP via
 * `trackdock-client-ip` plus browser client-hint/fetch-metadata headers while stripping cookies.
 */
export function createTrackdockProxyHandler(
  options: TrackdockProxyOptions,
): TrackdockProxyHandler {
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
              'content-type':
                upstream.headers.get('content-type') ?? 'application/javascript; charset=utf-8',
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

      // Forward only explicit analytics, client-hint, and fetch-metadata headers; never forward
      // cookies or authorization credentials from the host site.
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
