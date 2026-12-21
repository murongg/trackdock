export interface TrackdockNodeConfig {
  clientId: string;
  clientSecret?: string;
  apiUrl?: string;
  batchSize?: number;
  flushIntervalMs?: number;
  fetchImpl?: typeof fetch;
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
  private readonly fetchImpl: typeof fetch;
  private queue: QueuedEnvelope[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(config: TrackdockNodeConfig) {
    this.clientId = config.clientId;
    this.clientSecret = config.clientSecret;
    this.baseUrl = (config.apiUrl ?? 'http://localhost:3000').replace(/\/+$/, '');
    this.batchSize = Math.max(1, Math.min(config.batchSize ?? 25, 100));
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
    const resp = await this.fetchImpl(`${this.baseUrl}/v1/ingest/crawlers`, {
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
    });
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
      resp = await this.fetchImpl(`${this.baseUrl}/track`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(batch),
      });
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
