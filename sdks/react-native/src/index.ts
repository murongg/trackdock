export type EventProperties = Record<string, unknown>;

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

export interface MobileAppContext {
  appVersion?: string;
  buildNumber?: string;
  os?: 'ios' | 'android' | 'macos' | 'windows' | string;
  osVersion?: string;
  deviceModel?: string;
  locale?: string;
}

export interface TrackdockMobileConfig {
  /** Public client ID (e.g. `td_pub_xxx`). */
  clientId: string;
  /** Trackdock host origin (e.g. `https://analytics.example.com`). */
  apiUrl: string;
  /** Optional stable anonymous device identifier (e.g. from Expo/AsyncStorage). */
  deviceId?: string;
  /** App version, OS, and device metadata merged into every mobile event. */
  appContext?: MobileAppContext;
  /** Flush batch threshold (default 15, max 100). */
  batchSize?: number;
  /** Background flush interval in ms (default 3000; set 0 to disable timer). */
  flushIntervalMs?: number;
  /** Maximum ms to wait for a flush request before aborting (default 5000). */
  timeoutMs?: number;
  /** Disable all outgoing requests (useful in local dev). */
  disabled?: boolean;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 5_000;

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
  // Keep this per-request timer referenced (always cleared in finally) so pending fetches time out reliably.
  const timer = setTimeout(() => {
    controller.abort(new Error(`Trackdock mobile request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export interface MobileIdentifyTraits {
  profileId: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  avatar?: string;
  properties?: EventProperties;
}

interface MobileEnvelope {
  type: 'track' | 'identify' | 'alias' | 'increment' | 'decrement' | 'revenue';
  payload: Record<string, unknown>;
}

export class TrackdockMobileClient {
  private readonly clientId: string;
  private readonly baseUrl: string;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly disabled: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly appContext: MobileAppContext;
  private deviceId?: string;
  private profileId?: string;
  private globalProperties: EventProperties = {};
  private queue: MobileEnvelope[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(config: TrackdockMobileConfig) {
    this.clientId = config.clientId;
    this.baseUrl = config.apiUrl.replace(/\/+$/, '');
    this.batchSize = Math.max(1, Math.min(config.batchSize ?? 15, 100));
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.disabled = Boolean(config.disabled);
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    this.deviceId = config.deviceId;
    this.appContext = config.appContext ?? {};

    const intervalMs = config.flushIntervalMs ?? 3000;
    if (!this.disabled && intervalMs > 0) {
      this.timer = setInterval(() => {
        void this.flush().catch(() => {});
      }, intervalMs);
      (this.timer as unknown as { unref?: () => void })?.unref?.();
    }
  }

  private contextProps(extra: EventProperties = {}): EventProperties {
    const ctx: EventProperties = {};
    if (this.appContext.appVersion) ctx.app_version = this.appContext.appVersion;
    if (this.appContext.buildNumber) ctx.build_number = this.appContext.buildNumber;
    if (this.appContext.os) ctx.platform = this.appContext.os;
    if (this.appContext.osVersion) ctx.os_version = this.appContext.osVersion;
    if (this.appContext.deviceModel) ctx.device_model = this.appContext.deviceModel;
    if (this.appContext.locale) ctx.locale = this.appContext.locale;
    return { ...ctx, ...this.globalProperties, ...extra };
  }

  private enqueue(envelope: MobileEnvelope): void {
    if (this.disabled) return;
    this.queue.push(envelope);
    if (this.queue.length >= this.batchSize) {
      void this.flush().catch(() => {});
    }
  }

  setGlobalProperties(props: EventProperties): void {
    this.globalProperties = { ...this.globalProperties, ...props };
  }

  clear(): void {
    this.profileId = undefined;
    this.globalProperties = {};
  }

  appLaunch(properties: EventProperties = {}): void {
    this.track('app_launch', properties);
  }

  screenView(screenName: string, properties: EventProperties = {}): void {
    const normalizedPath = screenName.startsWith('/') ? screenName : `/${screenName}`;
    this.enqueue({
      type: 'track',
      payload: {
        name: 'screen_view',
        source: 'mobile',
        deviceId: this.deviceId,
        profileId: this.profileId,
        path: normalizedPath,
        timestamp: Date.now(),
        properties: this.contextProps(properties),
      },
    });
  }

  track(name: string, properties: EventProperties = {}, screenPath?: string): void {
    this.enqueue({
      type: 'track',
      payload: {
        name,
        source: 'mobile',
        deviceId: this.deviceId,
        profileId: this.profileId,
        path: screenPath,
        timestamp: Date.now(),
        properties: this.contextProps(properties),
      },
    });
  }

  identify(traits: MobileIdentifyTraits): void {
    if (!traits.profileId) return;
    this.profileId = traits.profileId;
    this.enqueue({
      type: 'identify',
      payload: {
        deviceId: this.deviceId,
        profileId: traits.profileId,
        email: traits.email,
        firstName: traits.firstName,
        lastName: traits.lastName,
        avatar: traits.avatar,
        timestamp: Date.now(),
        properties: this.contextProps(traits.properties),
      },
    });
  }

  alias(profileId: string, deviceId?: string): void {
    this.profileId = profileId;
    this.enqueue({
      type: 'alias',
      payload: {
        deviceId: deviceId ?? this.deviceId,
        profileId,
        timestamp: Date.now(),
      },
    });
  }

  increment(property: string, value = 1): void {
    this.enqueue({
      type: 'increment',
      payload: {
        deviceId: this.deviceId,
        profileId: this.profileId,
        property,
        value,
        timestamp: Date.now(),
      },
    });
  }

  decrement(property: string, value = 1): void {
    this.enqueue({
      type: 'decrement',
      payload: {
        deviceId: this.deviceId,
        profileId: this.profileId,
        property,
        value,
        timestamp: Date.now(),
      },
    });
  }

  trackAiGeneration(input: AiGenerationInput): void {
    this.track('$ai_generation', {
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

  revenue(amount: number, currency = 'USD', properties: EventProperties = {}): void {
    this.enqueue({
      type: 'revenue',
      payload: {
        name: '$revenue',
        source: 'mobile',
        deviceId: this.deviceId,
        profileId: this.profileId,
        revenue: amount,
        currency: currency.toUpperCase(),
        timestamp: Date.now(),
        properties: this.contextProps(properties),
      },
    });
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
    if (this.disabled || this.queue.length === 0) return 0;
    const batch = this.queue.splice(0, 100);
    let resp: Response;
    try {
      resp = await fetchWithTimeout(
        this.fetchImpl,
        `${this.baseUrl}/track`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'trackdock-client-id': this.clientId,
          },
          body: JSON.stringify(batch),
        },
        this.timeoutMs,
      );
    } catch (err) {
      // Re-queue on network/offline exceptions so offline mobile events survive until reconnect.
      this.queue.unshift(...batch);
      if (this.queue.length > 1000) this.queue.length = 1000;
      throw err;
    }
    if (!resp.ok) {
      // Re-queue only retryable server/rate-limit errors; drop invalid 4xx batches to avoid poison loops.
      if (resp.status >= 500 || resp.status === 429) {
        this.queue.unshift(...batch);
        if (this.queue.length > 1000) this.queue.length = 1000;
      }
      throw new Error(`Trackdock mobile flush failed: HTTP ${resp.status}`);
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

export function createTrackdockMobile(config: TrackdockMobileConfig): TrackdockMobileClient {
  return new TrackdockMobileClient(config);
}
