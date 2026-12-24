export type EventProperties = Record<string, unknown>;

export interface EventOptions {
  /** Stable business event identifier. Reuse it when retrying the same event. */
  eventId?: string;
}

export interface TrackEnvelope {
  clientId: string;
  type: 'track' | 'identify' | 'increment' | 'decrement' | 'alias' | 'revenue';
  payload: Record<string, unknown>;
}

export interface TrackdockOptions {
  /** Public client ID (e.g. `td_pub_xxx`). */
  clientId: string;
  /** Ingest URL — supports custom anti-ad-blocker alias paths such as `/e` or `/_td/e`. */
  apiUrl?: string;
  /** Automatically track pageviews on load and SPA History API navigation. */
  trackScreenViews?: boolean;
  /** Automatically track clicks on external links (`link_out`). */
  trackOutgoingLinks?: boolean;
  /** Automatically track clicks on elements with `data-track="event_name"`. */
  trackAttributes?: boolean;
  /** Exclude exact paths and subtrees such as `/admin/*`. */
  excludePaths?: readonly string[];
  /** Additional URL query parameters to remove, matched case-insensitively. */
  redactParams?: readonly string[];
  /** Keep anonymous tracking cookieless by default (server daily BLAKE3 salt). */
  cookieless?: boolean;
  /** Disable all event transmission (useful in local dev / user opt-out). */
  disabled?: boolean;
  /** Optional global properties merged into every outgoing event. */
  globalProperties?: EventProperties;
  /** Client-side filter returning `false` to drop an event before sending. */
  filter?: (envelope: TrackEnvelope) => boolean;
  /** Maximum queued events before flushing a batch immediately (default 10; set 1 to disable batching). */
  maxBatchSize?: number;
  /** Micro-batch flush window in ms when `maxBatchSize > 1` (default 150ms, flushed immediately on pagehide). */
  flushIntervalMs?: number;
  /** Maximum automatic retries for transient network/5xx errors when sending via fetch (default 2). */
  maxRetries?: number;
  /** Initial exponential backoff delay in ms before the first retry (default 500). */
  initialRetryDelayMs?: number;
}

export interface IdentifyTraits {
  profileId?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  avatar?: string;
  properties?: EventProperties;
}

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

const DEVICE_STORAGE_KEY = 'td_device_id';
const DEFAULT_MAX_BATCH_SIZE = 10;
const DEFAULT_FLUSH_INTERVAL_MS = 150;
const MAX_QUEUED_EVENTS = 1000;
// Stay comfortably under the browser 64KB keepalive / sendBeacon payload ceiling (including UTF-8 overhead).
const MAX_KEEPALIVE_BATCH_BYTES = 48_000;
const MAX_KEEPALIVE_SINGLE_BYTES = 60_000;

function normalizeEventId(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  return trimmed;
}

function normalizeCurrency(raw?: string): string {
  const cleaned = (raw ?? 'USD').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(cleaned) ? cleaned : 'USD';
}

const AUTOMATION_GLOBAL_KEYS = [
  '__playwright__binding__',
  '__pw_manual',
  '_phantom',
  'callPhantom',
  '__nightmare',
  'domAutomation',
  'domAutomationController',
] as const;

/**
 * Detects deterministic browser automation / headless signals so Trackdock's ingest server
 * can tag residential-proxy headless scrapers with authoritative `__bot = "1"` metadata.
 * Returns an empty array for normal human browsers (zero extra payload overhead).
 */
function detectClientAutomationSignals(): string[] {
  const signals: string[] = [];
  try {
    if (typeof navigator !== 'undefined') {
      if ((navigator as { webdriver?: unknown }).webdriver === true) {
        signals.push('webdriver');
      }
      if (
        typeof navigator.userAgent === 'string' &&
        /HeadlessChrome|PhantomJS|Playwright|Puppeteer/i.test(navigator.userAgent)
      ) {
        signals.push('headless_ua');
      }
    }
    if (typeof window !== 'undefined') {
      const win = window as unknown as Record<string, unknown>;
      let hasAutomationGlobal = AUTOMATION_GLOBAL_KEYS.some((k) => Boolean(win[k]));
      if (!hasAutomationGlobal && typeof document !== 'undefined' && document) {
        for (const key of Object.keys(document as unknown as Record<string, unknown>)) {
          if (key.startsWith('$cdc_')) {
            hasAutomationGlobal = true;
            break;
          }
        }
      }
      if (hasAutomationGlobal) {
        signals.push('automation_global');
      }
      if (
        window.top === window &&
        window.outerWidth === 0 &&
        window.outerHeight === 0
      ) {
        signals.push('zero_outer_window');
      }
    }
  } catch {
    // Never interrupt host app execution in restricted sandboxes.
  }
  return signals;
}

export class TrackdockClient<Events extends Record<keyof Events, object> = Record<string, EventProperties>> {
  private readonly clientId: string;
  private readonly endpoint: string;
  private readonly options: TrackdockOptions;
  private readonly redactedParams: Set<string>;
  private profileId?: string;
  private deviceId?: string;
  private globalProperties: EventProperties = {};
  private queue: TrackEnvelope[] = [];
  private flushTimer?: ReturnType<typeof setTimeout>;
  private retryTimers: Set<ReturnType<typeof setTimeout>> = new Set();
  private cleanups: Array<() => void> = [];
  private lastTrackedPath?: string;

  constructor(options: TrackdockOptions) {
    this.options = options;
    this.redactedParams = new Set(['token', 'key', 'email', ...(options.redactParams ?? []).map((name) => name.toLowerCase())]);
    this.clientId = options.clientId;
    this.endpoint = (options.apiUrl ?? '/track').replace(/\/$/, '');
    if (options.globalProperties) {
      this.globalProperties = { ...options.globalProperties };
    }
    if (options.cookieless === false) {
      this.deviceId = this.loadOrCreateDeviceId();
    }

    if (typeof window !== 'undefined' && !options.disabled) {
      if (options.trackScreenViews) {
        this.installScreenViewTracking();
      }
      if (options.trackOutgoingLinks || options.trackAttributes) {
        this.installClickTracking();
      }
      if ((options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE) > 1) {
        const onPageHide = () => this.flush(true);
        const onVisibilityChange = () => {
          if (document.visibilityState === 'hidden') this.flush(true);
        };
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', onVisibilityChange);
          this.cleanups.push(() => document.removeEventListener('visibilitychange', onVisibilityChange));
        }
        if (typeof window.addEventListener === 'function') {
          window.addEventListener('pagehide', onPageHide);
          this.cleanups.push(() => window.removeEventListener('pagehide', onPageHide));
        }
      }
    }
  }

  setGlobalProperties(properties: EventProperties): void {
    this.globalProperties = { ...this.globalProperties, ...properties };
  }

  clear(): void {
    this.profileId = undefined;
    this.globalProperties = {};
  }

  track<Name extends keyof Events & string>(
    name: Name,
    ...args: {} extends Events[Name]
      ? [properties?: Events[Name], options?: EventOptions]
      : [properties: Events[Name], options?: EventOptions]
  ): void {
    this.trackEvent(name, args[0], args[1]);
  }

  private trackEvent(name: string, properties: object = {}, options: EventOptions = {}): void {
    const utm = this.readUtmParams();
    const clientSignals = detectClientAutomationSignals();
    this.enqueue({
      clientId: this.clientId,
      type: 'track',
      payload: {
        name,
        eventId: normalizeEventId(options.eventId),
        deviceId: this.deviceId,
        profileId: this.profileId,
        path: typeof window !== 'undefined' ? window.location.pathname : '',
        origin: typeof window !== 'undefined' ? window.location.origin : '',
        referrer: typeof document !== 'undefined' ? document.referrer : '',
        utmSource: utm.utmSource,
        utmMedium: utm.utmMedium,
        utmCampaign: utm.utmCampaign,
        utmTerm: utm.utmTerm,
        utmContent: utm.utmContent,
        timestamp: Date.now(),
        ...(clientSignals.length > 0 ? { clientSignals } : {}),
        properties: { ...this.globalProperties, ...properties },
      },
    });
  }

  screenView(path?: string, properties: EventProperties = {}): void {
    const targetPath = path ?? (typeof window !== 'undefined' ? window.location.pathname : '/');
    this.lastTrackedPath = targetPath;
    const utm = this.readUtmParams();
    const clientSignals = detectClientAutomationSignals();
    this.enqueue({
      clientId: this.clientId,
      type: 'track',
      payload: {
        name: 'screen_view',
        deviceId: this.deviceId,
        profileId: this.profileId,
        path: targetPath,
        origin: typeof window !== 'undefined' ? window.location.origin : '',
        referrer: typeof document !== 'undefined' ? document.referrer : '',
        utmSource: utm.utmSource,
        utmMedium: utm.utmMedium,
        utmCampaign: utm.utmCampaign,
        utmTerm: utm.utmTerm,
        utmContent: utm.utmContent,
        timestamp: Date.now(),
        ...(clientSignals.length > 0 ? { clientSignals } : {}),
        properties: { ...this.globalProperties, ...properties },
      },
    });
  }

  /** Supports both `identify('user_1', { email })` and OpenPanel's `identify({ profileId: 'user_1', email })`. */
  identify(profileIdOrTraits: string | IdentifyTraits, traits: IdentifyTraits = {}): void {
    const resolved =
      typeof profileIdOrTraits === 'string'
        ? { ...traits, profileId: profileIdOrTraits }
        : profileIdOrTraits;
    if (!resolved.profileId) return;

    this.profileId = resolved.profileId;
    this.enqueue({
      clientId: this.clientId,
      type: 'identify',
      payload: {
        deviceId: this.deviceId,
        profileId: resolved.profileId,
        email: resolved.email,
        firstName: resolved.firstName,
        lastName: resolved.lastName,
        avatar: resolved.avatar,
        timestamp: Date.now(),
        properties: { ...this.globalProperties, ...(resolved.properties ?? {}) },
      },
    });
  }

  alias(profileId: string, deviceId?: string): void {
    const resolvedProfile = typeof profileId === 'string' ? profileId.trim() : '';
    const resolvedDevice = typeof (deviceId ?? this.deviceId) === 'string'
      ? (deviceId ?? this.deviceId)!.trim()
      : '';
    if (resolvedProfile) {
      this.profileId = resolvedProfile;
    }
    // Server rejects alias without two distinct non-empty IDs with HTTP 400, which would reject
    // sibling events in the same micro-batch (especially in cookieless mode where deviceId is unset).
    if (!resolvedProfile || !resolvedDevice || resolvedProfile === resolvedDevice) return;
    this.enqueue({
      clientId: this.clientId,
      type: 'alias',
      payload: {
        deviceId: resolvedDevice,
        profileId: resolvedProfile,
        timestamp: Date.now(),
      },
    });
  }

  increment(property: string, value = 1): void {
    this.enqueue({
      clientId: this.clientId,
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
      clientId: this.clientId,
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

  revenue(amount: number, currency = 'USD', properties: EventProperties = {}, options: EventOptions = {}): void {
    const utm = this.readUtmParams();
    const clientSignals = detectClientAutomationSignals();
    this.enqueue({
      clientId: this.clientId,
      type: 'revenue',
      payload: {
        name: '$revenue',
        eventId: normalizeEventId(options.eventId),
        deviceId: this.deviceId,
        profileId: this.profileId,
        path: typeof window !== 'undefined' ? window.location.pathname : '',
        origin: typeof window !== 'undefined' ? window.location.origin : '',
        referrer: typeof document !== 'undefined' ? document.referrer : '',
        utmSource: utm.utmSource,
        utmMedium: utm.utmMedium,
        utmCampaign: utm.utmCampaign,
        utmTerm: utm.utmTerm,
        utmContent: utm.utmContent,
        revenue: amount,
        currency: normalizeCurrency(currency),
        timestamp: Date.now(),
        ...(clientSignals.length > 0 ? { clientSignals } : {}),
        properties: { ...this.globalProperties, ...properties },
      },
    });
  }

  trackAiGeneration(input: AiGenerationInput): void {
    this.trackEvent('$ai_generation', {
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

  flush(useBeacon = false): void {
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.queue.length === 0) return;

    const pending = this.queue.splice(0);
    let batch: TrackEnvelope[] = [];
    let batchBytes = 2; // `[]`

    const sendBatch = () => {
      if (batch.length === 0) return;
      const payload = batch.length === 1 ? batch[0] : batch;
      this.transmit(payload, useBeacon);
      batch = [];
      batchBytes = 2;
    };

    for (const item of pending) {
      let itemJson: string;
      try {
        itemJson = JSON.stringify(item);
      } catch {
        // Drop unserializable payloads (circular refs / BigInt) without blocking sibling valid events.
        continue;
      }
      const itemBytes = itemJson.length + 1;
      if (batch.length > 0 && (batch.length >= 100 || batchBytes + itemBytes > MAX_KEEPALIVE_BATCH_BYTES)) {
        sendBatch();
      }
      batch.push(item);
      batchBytes += itemBytes;
    }
    sendBatch();
  }

  destroy(): void {
    this.flush(true);
    if (this.flushTimer !== undefined) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    for (const timer of this.retryTimers) {
      clearTimeout(timer);
    }
    this.retryTimers.clear();
    for (const fn of this.cleanups.splice(0)) {
      fn();
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== undefined) return;
    const delay = Math.max(0, this.options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, delay);
  }

  private enqueue(envelope: TrackEnvelope): void {
    try {
      if (this.options.disabled) return;
      const { payload } = envelope;
      if (typeof window !== 'undefined' && this.excludesPath(window.location.pathname)) return;
      if (typeof payload.path === 'string') {
        if (this.excludesPath(payload.path)) return;
        payload.path = this.redactUrl(payload.path);
      }
      if (typeof payload.referrer === 'string') payload.referrer = this.redactUrl(payload.referrer);
      if (this.options.filter && !this.options.filter(envelope)) {
        return;
      }
      const maxBatch = Math.max(1, this.options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE);
      if (maxBatch === 1) {
        this.transmit(envelope);
        return;
      }
      this.queue.push(envelope);
      if (this.queue.length > MAX_QUEUED_EVENTS) {
        this.queue.splice(0, this.queue.length - MAX_QUEUED_EVENTS);
      }
      if (this.queue.length >= maxBatch) {
        this.flush();
      } else {
        this.scheduleFlush();
      }
    } catch {
      // Analytics must never throw synchronously into host app code (e.g. throwing filter hooks
      // or malformed URLs/properties).
    }
  }

  private excludesPath(value: string): boolean {
    const path = value.split(/[?#]/, 1)[0];
    return this.options.excludePaths?.some((pattern) => {
      if (!pattern.endsWith('/*')) return path === pattern;
      const root = pattern.slice(0, -2);
      return path === root || path.startsWith(`${root}/`);
    }) ?? false;
  }

  private redactUrl(value: string): string {
    const queryStart = value.indexOf('?');
    const hashStart = value.indexOf('#');
    if (queryStart === -1 || (hashStart !== -1 && hashStart < queryStart)) return value;
    const params = new URLSearchParams(value.slice(queryStart + 1, hashStart === -1 ? undefined : hashStart));
    const names = [...params.keys()].filter((name) => this.redactedParams.has(name.toLowerCase()));
    if (!names.length) return value;
    for (const name of names) params.delete(name);
    const query = params.toString();
    return value.slice(0, queryStart) + (query ? `?${query}` : '') + (hashStart === -1 ? '' : value.slice(hashStart));
  }

  private transmit(body: TrackEnvelope | TrackEnvelope[], useBeacon = false): void {
    let serialized: string;
    try {
      serialized = JSON.stringify(body);
    } catch {
      // Drop unserializable payloads (circular refs / BigInt) silently so business logic never crashes.
      return;
    }

    try {
      // Use sendBeacon only during page unload/hide (where async fetch retries cannot run) or when
      // fetch is unavailable. During normal activity, prefer fetch(keepalive: true) with text/plain
      // to avoid both CORS preflight OPTIONS and browser privacy extensions that block Ping beacons.
      if (useBeacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        const blob = new Blob([serialized], { type: 'text/plain;charset=UTF-8' });
        if (navigator.sendBeacon(this.endpoint, blob)) {
          return;
        }
      }

      if (typeof fetch === 'function') {
        const maxRetries = Math.max(0, this.options.maxRetries ?? 2);
        const baseDelay = Math.max(0, this.options.initialRetryDelayMs ?? 500);
        this.sendWithRetry(serialized, 0, maxRetries, baseDelay);
        return;
      }

      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        const blob = new Blob([serialized], { type: 'text/plain;charset=UTF-8' });
        navigator.sendBeacon(this.endpoint, blob);
      }
    } catch {
      // Never propagate synchronous browser transport/sandbox errors to host callers.
    }
  }

  private sendWithRetry(
    serialized: string,
    attempt: number,
    maxRetries: number,
    baseDelay: number,
  ): void {
    let req: Promise<Response>;
    try {
      req = fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: serialized,
        keepalive: serialized.length <= MAX_KEEPALIVE_SINGLE_BYTES,
      });
    } catch {
      this.scheduleRetry(serialized, attempt, maxRetries, baseDelay);
      return;
    }

    void req
      .then((res) => {
        if (!res || res.ok || res.status === 200 || res.status === 202) return;
        // Never retry permanent 4xx errors (auth/validation/CORS); retry 429 and 5xx only.
        if (res.status >= 400 && res.status < 500 && res.status !== 429) return;
        this.scheduleRetry(serialized, attempt, maxRetries, baseDelay);
      })
      .catch(() => {
        this.scheduleRetry(serialized, attempt, maxRetries, baseDelay);
      });
  }

  private scheduleRetry(
    serialized: string,
    attempt: number,
    maxRetries: number,
    baseDelay: number,
  ): void {
    if (attempt >= maxRetries) return;
    const delay = baseDelay * 2 ** attempt;
    const timer = setTimeout(() => {
      this.retryTimers.delete(timer);
      this.sendWithRetry(serialized, attempt + 1, maxRetries, baseDelay);
    }, delay);
    this.retryTimers.add(timer);
  }

  private readUtmParams(): {
    utmSource?: string;
    utmMedium?: string;
    utmCampaign?: string;
    utmTerm?: string;
    utmContent?: string;
  } {
    if (typeof window === 'undefined') return {};
    try {
      const params = new URLSearchParams(window.location.search);
      const read = (name: string) => this.redactedParams.has(name) ? undefined : params.get(name) ?? undefined;
      return {
        utmSource: read('utm_source') || read('ref') || read('utm_referrer'),
        utmMedium: read('utm_medium'),
        utmCampaign: read('utm_campaign'),
        utmTerm: read('utm_term'),
        utmContent: read('utm_content'),
      };
    } catch {
      return {};
    }
  }

  private loadOrCreateDeviceId(): string | undefined {
    if (typeof window === 'undefined') return undefined;
    try {
      const existing = window.localStorage.getItem(DEVICE_STORAGE_KEY);
      if (existing) return existing;
      const fresh = `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
      window.localStorage.setItem(DEVICE_STORAGE_KEY, fresh);
      return fresh;
    } catch {
      return undefined;
    }
  }

  private installScreenViewTracking(): void {
    const emitIfChanged = () => {
      try {
        const current = window.location.pathname;
        if (current !== this.lastTrackedPath) {
          this.screenView(current);
        }
      } catch {
        // Never interrupt host SPA routing if reading location or tracking fails.
      }
    };

    emitIfChanged();
    try {
      const origPush = window.history.pushState.bind(window.history);
      const origReplace = window.history.replaceState.bind(window.history);

      window.history.pushState = (...args) => {
        origPush(...args);
        emitIfChanged();
      };
      window.history.replaceState = (...args) => {
        origReplace(...args);
        emitIfChanged();
      };
      window.addEventListener('popstate', emitIfChanged);

      this.cleanups.push(() => {
        try {
          window.history.pushState = origPush;
          window.history.replaceState = origReplace;
        } catch {
          // Ignore read-only history descriptors in locked-down sandboxes.
        }
        window.removeEventListener('popstate', emitIfChanged);
      });
    } catch {
      // Ignore if window.history methods are non-writable.
    }
  }

  private installClickTracking(): void {
    const onClick = (ev: MouseEvent) => {
      try {
        const target = ev.target as HTMLElement | null;
        if (!target || typeof target.closest !== 'function') return;

        if (this.options.trackAttributes) {
          const trackedEl = target.closest('[data-track]') as HTMLElement | null;
          if (trackedEl) {
            const eventName = trackedEl.getAttribute('data-track');
            if (eventName) {
              const props: EventProperties = {};
              for (const attr of Array.from(trackedEl.attributes)) {
                if (attr.name.startsWith('data-track-')) {
                  const key = attr.name.slice('data-track-'.length);
                  props[key] = attr.value;
                }
              }
              this.trackEvent(eventName, props);
            }
          }
        }

        if (this.options.trackOutgoingLinks) {
          const anchor = target.closest('a[href]') as HTMLAnchorElement | null;
          if (anchor && anchor.href) {
            try {
              const url = new URL(anchor.href, window.location.href);
              if (url.origin !== window.location.origin && /^https?:/.test(url.protocol)) {
                this.trackEvent('link_out', { href: this.redactUrl(url.href), host: url.hostname });
              }
            } catch {
              // ignore malformed href
            }
          }
        }
      } catch {
        // Capture-phase click listener must never throw into host UI interactions.
      }
    };

    document.addEventListener('click', onClick, { capture: true });
    this.cleanups.push(() => document.removeEventListener('click', onClick, { capture: true }));
  }
}

export function createTrackdock<Events extends Record<keyof Events, object> = Record<string, EventProperties>>(
  options: TrackdockOptions,
): TrackdockClient<Events> {
  return new TrackdockClient<Events>(options);
}

export * from './widgets.js';
