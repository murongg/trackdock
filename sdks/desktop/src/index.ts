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

export interface DesktopStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface DesktopAppContext {
  appVersion?: string;
  appBuild?: string;
  runtime?: 'Electron' | 'Tauri' | 'Desktop' | string;
  os?: 'macOS' | 'Windows' | 'Linux' | string;
  osVersion?: string;
  osArch?: string;
  locale?: string;
}

export interface TrackdockDesktopConfig {
  /** Public client ID (e.g. `td_pub_xxx`). */
  clientId: string;
  /** Trackdock host origin (e.g. `https://analytics.example.com`). */
  apiUrl: string;
  /** Optional explicit stable device ID (defaults to persisted `install_id` in storage). */
  deviceId?: string;
  /** Desktop app metadata merged into every event (`app_version`, `runtime`, `os`, `os_arch`). */
  appContext?: DesktopAppContext;
  /** Optional persistence backend (use `createFileStorage(userDataDir)` in Electron main or `createBrowserStorage()` in WebView). */
  storage?: DesktopStorage;
  /** Optional storage key prefix (default `trackdock_desktop`). */
  storagePrefix?: string;
  /** Flush batch threshold (default 15, max 100). */
  batchSize?: number;
  /** Maximum offline events retained on disk/storage (default 500). */
  maxQueueSize?: number;
  /** Background flush interval in ms (default 5000; set 0 to disable timer). */
  flushIntervalMs?: number;
  /** Maximum ms to wait for a flush request before aborting (default 5000). */
  timeoutMs?: number;
  /** Disable all outgoing requests (useful in local dev or when user opts out). */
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
    controller.abort(new Error(`Trackdock desktop request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export interface DesktopIdentifyTraits {
  profileId: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  avatar?: string;
  properties?: EventProperties;
}

interface DesktopEnvelope {
  type: 'track' | 'identify' | 'alias' | 'increment' | 'decrement' | 'revenue';
  payload: Record<string, unknown>;
}

/**
 * Browser / WebView persistence adapter (Electron renderer or Tauri frontend).
 * Safely falls back to no-op if `localStorage` is unavailable.
 */
export function createBrowserStorage(): DesktopStorage {
  return {
    getItem(key: string): string | null {
      try {
        const ls = (globalThis as { localStorage?: Storage }).localStorage;
        return ls ? ls.getItem(key) : null;
      } catch {
        return null;
      }
    },
    setItem(key: string, value: string): void {
      try {
        const ls = (globalThis as { localStorage?: Storage }).localStorage;
        if (ls) ls.setItem(key, value);
      } catch {
        // Ignore quota / private-mode storage errors
      }
    },
  };
}

/**
 * Node.js / Electron main-process disk persistence adapter backed by atomic file writes.
 * Pass `app.getPath('userData')` in Electron so offline events survive sleep/restarts.
 */
export async function createFileStorage(directory: string): Promise<DesktopStorage> {
  const fs = await import('node:fs');
  const path = await import('node:path');
  fs.mkdirSync(directory, { recursive: true });
  const fileFor = (key: string) =>
    path.join(directory, `${key.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`);

  return {
    getItem(key: string): string | null {
      try {
        return fs.readFileSync(fileFor(key), 'utf8');
      } catch {
        return null;
      }
    },
    setItem(key: string, value: string): void {
      try {
        const target = fileFor(key);
        const tmp = `${target}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, value, 'utf8');
        fs.renameSync(tmp, target);
      } catch {
        // Ignore transient filesystem errors
      }
    },
  };
}

function generateInstallId(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return `td_desk_${cryptoObj.randomUUID().replace(/-/g, '')}`;
  }
  return `td_desk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function detectDesktopContext(override?: DesktopAppContext): DesktopAppContext {
  const proc = (globalThis as {
    process?: {
      platform?: string;
      arch?: string;
      versions?: { electron?: string; node?: string };
    };
  }).process;
  const win = globalThis as { __TAURI__?: unknown; __TAURI_INTERNALS__?: unknown };

  let runtime = override?.runtime;
  if (!runtime) {
    if (proc?.versions?.electron) {
      runtime = 'Electron';
    } else if (win.__TAURI__ || win.__TAURI_INTERNALS__) {
      runtime = 'Tauri';
    } else {
      runtime = 'Desktop';
    }
  }

  let os = override?.os;
  if (!os && proc?.platform) {
    os =
      proc.platform === 'darwin'
        ? 'macOS'
        : proc.platform === 'win32'
          ? 'Windows'
          : proc.platform === 'linux'
            ? 'Linux'
            : proc.platform;
  }

  return {
    appVersion: override?.appVersion,
    appBuild: override?.appBuild,
    runtime,
    os,
    osVersion: override?.osVersion,
    osArch: override?.osArch ?? proc?.arch,
    locale: override?.locale,
  };
}

export class TrackdockDesktopClient {
  private readonly clientId: string;
  private readonly baseUrl: string;
  private readonly batchSize: number;
  private readonly maxQueueSize: number;
  private readonly timeoutMs: number;
  private readonly storage?: DesktopStorage;
  private readonly queueKey: string;
  private readonly deviceKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly appContext: DesktopAppContext;
  private disabled: boolean;
  private deviceId: string;
  private profileId?: string;
  private globalProperties: EventProperties = {};
  private queue: DesktopEnvelope[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlightFlush: Promise<void> | null = null;

  constructor(config: TrackdockDesktopConfig) {
    this.clientId = config.clientId;
    this.baseUrl = config.apiUrl.replace(/\/+$/, '');
    this.batchSize = Math.max(1, Math.min(config.batchSize ?? 15, 100));
    this.maxQueueSize = Math.max(this.batchSize, config.maxQueueSize ?? 500);
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.disabled = Boolean(config.disabled);
    this.storage = config.storage;
    const prefix = config.storagePrefix ?? 'trackdock_desktop';
    this.queueKey = `${prefix}_queue`;
    this.deviceKey = `${prefix}_device_id`;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.appContext = detectDesktopContext(config.appContext);

    this.deviceId = this.resolveOrPersistDeviceId(config.deviceId);
    this.restoreQueue();

    const interval = config.flushIntervalMs ?? 5000;
    if (interval > 0 && !this.disabled) {
      this.timer = setInterval(() => {
        void this.flush();
      }, interval);
      if (typeof this.timer === 'object' && 'unref' in this.timer && typeof this.timer.unref === 'function') {
        this.timer.unref();
      }
    }
  }

  /** Returns the stable persisted desktop installation identifier. */
  getDeviceId(): string {
    return this.deviceId;
  }

  /** Returns the current number of buffered/offline envelopes waiting to flush. */
  pendingCount(): number {
    return this.queue.length;
  }

  /** Toggle telemetry at runtime (e.g. user privacy preference toggle in desktop settings). */
  setEnabled(enabled: boolean): void {
    this.disabled = !enabled;
  }

  setGlobalProperties(props: EventProperties): void {
    this.globalProperties = { ...this.globalProperties, ...props };
  }

  /** Convenience helper to record a desktop application launch event. */
  appLaunch(properties: EventProperties = {}): void {
    this.track('app_launch', properties);
  }

  /** Record a desktop window/view navigation as a Trackdock `screen_view`. */
  screen(screenName: string, properties: EventProperties = {}): void {
    const normalizedPath = screenName.startsWith('/') ? screenName : `/${screenName}`;
    this.enqueue({
      type: 'track',
      payload: {
        name: 'screen_view',
        source: 'desktop',
        path: normalizedPath,
        deviceId: this.deviceId,
        profileId: this.profileId,
        timestamp: Date.now(),
        properties: this.mergeProps({ screen_name: screenName, ...properties }),
      },
    });
  }

  screenView(screenName: string, properties: EventProperties = {}): void {
    this.screen(screenName, properties);
  }

  /** Track a custom desktop product event. */
  track(name: string, properties: EventProperties = {}): void {
    this.enqueue({
      type: 'track',
      payload: {
        name,
        source: 'desktop',
        deviceId: this.deviceId,
        profileId: this.profileId,
        timestamp: Date.now(),
        properties: this.mergeProps(properties),
      },
    });
  }

  /** Identify the signed-in user and stitch anonymous desktop history via `deviceId`. */
  identify(traits: DesktopIdentifyTraits): void {
    this.profileId = traits.profileId;
    this.enqueue({
      type: 'identify',
      payload: {
        source: 'desktop',
        profileId: traits.profileId,
        deviceId: this.deviceId,
        email: traits.email,
        firstName: traits.firstName,
        lastName: traits.lastName,
        avatar: traits.avatar,
        timestamp: Date.now(),
        properties: this.mergeProps(traits.properties ?? {}),
      },
    });
  }

  /** Clear signed-in user identity (e.g. on sign-out) while keeping device `install_id`. */
  clearIdentity(): void {
    this.profileId = undefined;
  }

  /** Reset user-scoped state without changing the persisted installation ID. */
  clear(): void {
    this.clearIdentity();
    this.globalProperties = {};
  }

  alias(profileId: string, deviceId = this.deviceId): void {
    // A rejected alias would block replay of the entire offline batch.
    if (!profileId?.trim() || !deviceId?.trim() || profileId === deviceId) return;
    this.profileId = profileId;
    this.enqueue({
      type: 'alias',
      payload: { source: 'desktop', deviceId, profileId, timestamp: Date.now() },
    });
  }

  increment(property: string, value = 1): void {
    this.updateCounter('increment', property, value);
  }

  decrement(property: string, value = 1): void {
    this.updateCounter('decrement', property, value);
  }

  private updateCounter(type: 'increment' | 'decrement', property: string, value: number): void {
    this.enqueue({
      type,
      payload: {
        source: 'desktop',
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

  /** Record desktop in-app purchase or license activation revenue. */
  revenue(amount: number, currency = 'USD', properties: EventProperties = {}): void {
    this.enqueue({
      type: 'revenue',
      payload: {
        name: '$revenue',
        source: 'desktop',
        deviceId: this.deviceId,
        profileId: this.profileId,
        revenue: amount,
        currency,
        timestamp: Date.now(),
        properties: this.mergeProps(properties),
      },
    });
  }

  /** Flush buffered and offline-queued envelopes to Trackdock. */
  async flush(): Promise<void> {
    if (this.disabled) return;
    if (this.inFlightFlush) {
      await this.inFlightFlush;
      if (this.queue.length === 0) return;
    }
    if (this.queue.length === 0) return;

    const run = (async () => {
      try {
        while (this.queue.length > 0) {
          const batch = this.queue.slice(0, this.batchSize);
          let body: string;
          try {
            body = JSON.stringify(batch);
          } catch {
            // Drop poison batch containing unserializable values (e.g. circular references/BigInt)
            // so it cannot permanently block subsequent valid events.
            this.queue.splice(0, batch.length);
            this.persistQueue();
            continue;
          }
          const res = await fetchWithTimeout(
            this.fetchImpl,
            `${this.baseUrl}/track`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'trackdock-client-id': this.clientId,
              },
              body,
            },
            this.timeoutMs,
          );
          if (!res.ok) {
            break;
          }
          this.queue.splice(0, batch.length);
          this.persistQueue();
        }
      } catch {
        // Keep unsent envelopes persisted for automatic replay once network returns.
        this.persistQueue();
      }
    })();

    this.inFlightFlush = run;
    try {
      await run;
    } finally {
      if (this.inFlightFlush === run) {
        this.inFlightFlush = null;
      }
    }
  }

  /** Stop background timer and flush remaining events (call inside Electron `before-quit`). */
  async shutdown(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush();
  }

  private resolveOrPersistDeviceId(explicit?: string): string {
    if (explicit && explicit.trim().length > 0) {
      this.storage?.setItem(this.deviceKey, explicit.trim());
      return explicit.trim();
    }
    const stored = this.storage?.getItem(this.deviceKey)?.trim();
    if (stored) {
      return stored;
    }
    const fresh = generateInstallId();
    this.storage?.setItem(this.deviceKey, fresh);
    return fresh;
  }

  private restoreQueue(): void {
    const raw = this.storage?.getItem(this.queueKey);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.queue = parsed
          .filter((item) => item && typeof item === 'object' && typeof item.type === 'string')
          .slice(-this.maxQueueSize);
      }
    } catch {
      // Ignore corrupt offline queue file
    }
  }

  private persistQueue(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(this.queueKey, JSON.stringify(this.queue));
    } catch {
      // Ignore serialization/storage errors so analytics never interrupts desktop UX.
    }
  }

  private mergeProps(props: EventProperties): EventProperties {
    const ctx: EventProperties = {};
    if (this.appContext.appVersion) ctx.app_version = this.appContext.appVersion;
    if (this.appContext.appBuild) ctx.app_build = this.appContext.appBuild;
    if (this.appContext.runtime) ctx.runtime = this.appContext.runtime;
    if (this.appContext.os) ctx.os = this.appContext.os;
    if (this.appContext.osVersion) ctx.os_version = this.appContext.osVersion;
    if (this.appContext.osArch) ctx.os_arch = this.appContext.osArch;
    if (this.appContext.locale) ctx.locale = this.appContext.locale;
    return { ...ctx, ...this.globalProperties, ...props };
  }

  private enqueue(envelope: DesktopEnvelope): void {
    if (this.disabled) return;
    try {
      // Validate serializability up front so a circular/BigInt payload cannot poison the whole batch.
      JSON.stringify(envelope);
    } catch {
      return;
    }
    this.queue.push(envelope);
    if (this.queue.length > this.maxQueueSize) {
      this.queue.splice(0, this.queue.length - this.maxQueueSize);
    }
    this.persistQueue();
    if (this.queue.length >= this.batchSize) {
      void this.flush();
    }
  }
}

export function createTrackdockDesktop(config: TrackdockDesktopConfig): TrackdockDesktopClient {
  return new TrackdockDesktopClient(config);
}
