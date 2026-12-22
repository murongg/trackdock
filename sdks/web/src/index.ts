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
  /** Maximum queued events before flushing a batch (default 1 = immediate, or set e.g. 20). */
  maxBatchSize?: number;
  /** Periodic batch flush interval in ms when `maxBatchSize > 1` (default 1500). */
  flushIntervalMs?: number;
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

export class TrackdockClient<Events extends Record<keyof Events, object> = Record<string, EventProperties>> {
  private readonly clientId: string;
  private readonly endpoint: string;
  private readonly options: TrackdockOptions;
  private readonly redactedParams: Set<string>;
  private profileId?: string;
  private deviceId?: string;
  private globalProperties: EventProperties = {};
  private queue: TrackEnvelope[] = [];
  private flushTimer?: ReturnType<typeof setInterval>;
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
      if ((options.maxBatchSize ?? 1) > 1) {
        const interval = Math.max(250, options.flushIntervalMs ?? 1500);
        this.flushTimer = setInterval(() => this.flush(), interval);
        const onPageHide = () => this.flush();
        const onVisibilityChange = () => {
          if (document.visibilityState === 'hidden') this.flush();
        };
        document.addEventListener('visibilitychange', onVisibilityChange);
        window.addEventListener('pagehide', onPageHide);
        this.cleanups.push(() => {
          document.removeEventListener('visibilitychange', onVisibilityChange);
          window.removeEventListener('pagehide', onPageHide);
        });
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
    this.enqueue({
      clientId: this.clientId,
      type: 'track',
      payload: {
        name,
        eventId: options.eventId,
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
        properties: { ...this.globalProperties, ...properties },
      },
    });
  }

  screenView(path?: string, properties: EventProperties = {}): void {
    const targetPath = path ?? (typeof window !== 'undefined' ? window.location.pathname : '/');
    this.lastTrackedPath = targetPath;
    const utm = this.readUtmParams();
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
    this.profileId = profileId;
    this.enqueue({
      clientId: this.clientId,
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
    this.enqueue({
      clientId: this.clientId,
      type: 'revenue',
      payload: {
        name: '$revenue',
        eventId: options.eventId,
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
        currency: currency.toUpperCase(),
        timestamp: Date.now(),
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

  flush(): void {
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0, 100);
      const payload = batch.length === 1 ? batch[0] : batch;
      this.transmit(payload);
    }
  }

  destroy(): void {
    this.flush();
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = undefined;
    }
    for (const fn of this.cleanups.splice(0)) {
      fn();
    }
  }

  private enqueue(envelope: TrackEnvelope): void {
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
    const maxBatch = Math.max(1, this.options.maxBatchSize ?? 1);
    if (maxBatch === 1) {
      this.transmit(envelope);
      return;
    }
    this.queue.push(envelope);
    if (this.queue.length >= maxBatch) {
      this.flush();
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

  private transmit(body: TrackEnvelope | TrackEnvelope[]): void {
    const serialized = JSON.stringify(body);

    // Prefer sendBeacon with text/plain to survive page unloads and avoid CORS preflight OPTIONS.
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([serialized], { type: 'text/plain;charset=UTF-8' });
      if (navigator.sendBeacon(this.endpoint, blob)) {
        return;
      }
    }

    if (typeof fetch === 'function') {
      void fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: serialized,
        keepalive: true,
      }).catch(() => {});
    }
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
        utmSource: read('utm_source'),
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
      const current = window.location.pathname;
      if (current !== this.lastTrackedPath) {
        this.screenView(current);
      }
    };

    emitIfChanged();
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
      window.history.pushState = origPush;
      window.history.replaceState = origReplace;
      window.removeEventListener('popstate', emitIfChanged);
    });
  }

  private installClickTracking(): void {
    const onClick = (ev: MouseEvent) => {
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
