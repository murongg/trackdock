import { useEffect, useMemo, useState } from 'react';
import { Globe, Server, Smartphone } from 'lucide-react';
import type { AgentCodeLanguage } from '@/components/agents/agent-code';
import { CodeBlock } from '@/components/agents/code-block';
import { AnimatedBadge } from '@/components/motion/animated-badge';
import { CopyButton } from '@/components/motion/copy-button';
import { Tabs, TabsList, TabsTrigger } from '@/components/motion/tabs';
import type { ProjectType } from '@/lib/api';
import { useT } from '@/lib/app-i18n';

interface SdkSnippetEntry {
  id: string;
  label: string;
  badge?: string;
  installCmd?: string;
  filename: string;
  language: AgentCodeLanguage;
  code: string;
}

interface SdkIntegrationPanelProps {
  clientId: string;
  projectType?: ProjectType;
}

/**
 * Unified OpenPanel-style SDK Integration Hub covering all three project platforms:
 * - Web: Drop-in `/td.js` script tag, Next.js, React, Vue, Solid, vanilla Web/Astro and OpenPanel
 * - App: React Native / Expo (`@trackdock/react-native`), Electron & Tauri (`@trackdock/desktop`), Swift (iOS & macOS), Kotlin (Android), Flutter
 * - Backend / API: Node.js (`@trackdock/node`), Python (`trackdock`), Go (`trackdock-go`), Rust, cURL
 */
export function SdkIntegrationPanel({
  clientId,
  projectType = 'web',
}: SdkIntegrationPanelProps) {
  const t = useT();
  const [platform, setPlatform] = useState<ProjectType>(projectType);
  const [selectedSdk, setSelectedSdk] = useState<string>(
    projectType === 'app' ? 'react-native' : projectType === 'backend' ? 'node' : 'script',
  );

  const origin =
    typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
  const cid = clientId || 'td_pub_xxx';

  useEffect(() => {
    setPlatform(projectType);
    setSelectedSdk(
      projectType === 'app' ? 'react-native' : projectType === 'backend' ? 'node' : 'script',
    );
  }, [projectType]);

  const catalog = useMemo<Record<ProjectType, SdkSnippetEntry[]>>(
    () => ({
      web: [
        {
          id: 'script',
          label: 'Script Tag (/td.js)',
          badge: 'Zero Build',
          installCmd: `${origin}/td.js`,
          filename: 'index.html',
          language: 'html',
          code: `<!-- Served directly by Trackdock (zero dependencies, /op1.js alias also supported) -->
<script
  src="${origin}/td.js"
  data-client-id="${cid}"
  data-api-url="${origin}/e"
  data-track-screen-views="true"
  data-track-outgoing-links="true"
  data-track-attributes="true"
  data-exclude-paths='["/admin/*", "/signin"]'
  data-redact-params='["invite"]'
  defer
  async
></script>

<script>
  window.td = window.td || function (...args) {
    args.context = {
      path: location.pathname, origin: location.origin, search: location.search,
      referrer: document.referrer, timestamp: Date.now(),
    };
    (window.td.q = window.td.q || []).push(args);
  };
  function onPurchaseConfirmed(profileId, amount, plan, purchaseId) {
    window.td('identify', { profileId });
    window.td('track', 'plan_activated', { plan });
    window.td('revenue', amount, 'USD', { plan }, { eventId: purchaseId });
  }
</script>`,
        },
        {
          id: 'nextjs',
          label: 'Next.js',
          badge: 'App Router + GEO',
          installCmd: 'pnpm add @trackdock/nextjs',
          filename: 'app/analytics.tsx',
          language: 'tsx',
          code: `import Script from 'next/script';
import {
  buildTrackdockScriptProps, createAiCrawlerReporter,
  identifyUser, setGlobalProperties, trackRevenue, clear,
} from '@trackdock/nextjs';

// Render <TrackdockHead /> once in app/layout.tsx
const tdProps = buildTrackdockScriptProps({
  clientId: '${cid}',
  apiUrl: '${origin}',
  trackScreenViews: true,
  trackOutgoingLinks: true,
  trackAttributes: true,
  excludePaths: ['/admin/*', '/signin'],
  redactParams: ['invite'],
});

export function TrackdockHead() {
  return <Script {...tdProps} strategy="afterInteractive" />;
}

// Call from client-side event handlers
export function onPurchaseConfirmed(profileId: string, plan: string, amountUsd: number, purchaseId: string) {
  identifyUser(profileId);
  setGlobalProperties({ plan });
  trackRevenue(amountUsd, 'USD', {}, { eventId: purchaseId });
}

export function onSignOut() {
  clear();
}

// Optional: report GPTBot / PerplexityBot / ClaudeBot hits in middleware.ts
export const reportAiBot = createAiCrawlerReporter({
  clientId: '${cid}',
  apiUrl: '${origin}',
});`,
        },
        {
          id: 'react',
          label: 'React',
          installCmd: 'pnpm add @trackdock/web @trackdock/react',
          filename: 'src/main.tsx',
          language: 'tsx',
          code: `import { createRoot } from 'react-dom/client';
import { createTrackdock, TrackdockProvider, useTrackdock } from '@trackdock/react';

const td = createTrackdock({
  clientId: '${cid}',
  apiUrl: '${origin}/e',
  trackScreenViews: true,
});

function App() {
  const analytics = useTrackdock();
  return <button onClick={() => analytics.track('upgrade_clicked')}>Upgrade</button>;
}

createRoot(document.getElementById('root')!).render(
  <TrackdockProvider value={td}><App /></TrackdockProvider>
);`,
        },
        {
          id: 'vue',
          label: 'Vue 3',
          installCmd: 'pnpm add @trackdock/web @trackdock/vue',
          filename: 'src/main.ts',
          language: 'typescript',
          code: `import { createApp, h } from 'vue';
import { createTrackdock, TrackdockPlugin, useTrackdock } from '@trackdock/vue';

const td = createTrackdock({
  clientId: '${cid}',
  apiUrl: '${origin}/e',
  trackScreenViews: true,
});

const app = createApp({
  setup() {
    const analytics = useTrackdock();
    return () => h('button', {
      onClick: () => analytics.track('upgrade_clicked'),
    }, 'Upgrade');
  },
});
app.use(TrackdockPlugin, td);
app.mount('#app');`,
        },
        {
          id: 'solid',
          label: 'SolidJS',
          installCmd: 'pnpm add @trackdock/web @trackdock/solid',
          filename: 'src/index.tsx',
          language: 'tsx',
          code: `import { render } from 'solid-js/web';
import { createTrackdock, TrackdockProvider, useTrackdock } from '@trackdock/solid';

const td = createTrackdock({
  clientId: '${cid}',
  apiUrl: '${origin}/e',
  trackScreenViews: true,
});

function App() {
  const analytics = useTrackdock();
  return <button onClick={() => analytics.track('upgrade_clicked')}>Upgrade</button>;
}

render(() => <TrackdockProvider value={td}><App /></TrackdockProvider>,
  document.getElementById('root')!);`,
        },
        {
          id: 'web',
          label: 'Web / Vite',
          installCmd: 'pnpm add @trackdock/web',
          filename: 'src/lib/analytics.ts',
          language: 'typescript',
          code: `import { createTrackdock } from '@trackdock/web';

export const td = createTrackdock({
  clientId: '${cid}',
  apiUrl: '${origin}/e',
  trackScreenViews: true,
  trackOutgoingLinks: true,
  trackAttributes: true,
  cookieless: true,
});

export function onSignup(profileId: string, plan: string) {
  td.identify({ profileId });
  td.track('signup_completed', { plan });
}

export function onPurchaseConfirmed(amountUsd: number, plan: string) {
  td.revenue(amountUsd, 'USD', { plan });
}`,
        },
        {
          id: 'openpanel',
          label: 'OpenPanel',
          installCmd: 'pnpm add @openpanel/web@1.5.0',
          filename: 'src/lib/analytics.ts',
          language: 'typescript',
          code: `import { OpenPanel } from '@openpanel/web';

export function startAfterConsent() {
  return new OpenPanel({
    clientId: '${cid}',
    apiUrl: '${origin}',
    trackScreenViews: true,
    trackOutgoingLinks: true,
    trackAttributes: true,
  });
}`,
        },
        {
          id: 'astro',
          label: 'Astro',
          installCmd: 'pnpm add @trackdock/web',
          filename: 'src/plugins/trackdock.ts',
          language: 'typescript',
          code: `import { createTrackdock } from '@trackdock/web';

export const td = createTrackdock({
  clientId: '${cid}',
  apiUrl: '${origin}/e',
  trackScreenViews: true,
  trackAttributes: true,
});

// Track button clicks declaratively anywhere in templates:
// <button data-track="upgrade_clicked" data-track-plan="pro">Upgrade</button>`,
        },
      ],
      app: [
        {
          id: 'react-native',
          label: 'React Native / Expo',
          badge: 'Offline Safe',
          installCmd: 'pnpm add @trackdock/react-native',
          filename: 'src/analytics.ts',
          language: 'typescript',
          code: `import { Platform } from 'react-native';
import { createTrackdockMobile, type AiGenerationInput } from '@trackdock/react-native';

export const td = createTrackdockMobile({
  clientId: '${cid}',
  apiUrl: '${origin}',
  appContext: {
    appVersion: '1.4.0',
    os: Platform.OS,
  },
  batchSize: 15,
  flushIntervalMs: 3000,
});

td.appLaunch();

export function onSignIn(profileId: string) {
  td.identify({ profileId });
  td.screenView('/HomeFeed');
}

export function onWorkoutGenerated(usage: AiGenerationInput) {
  td.trackAiGeneration(usage);
  td.track('workout_generated');
}

export function onPurchaseConfirmed(sku: string, amountUsd: number) {
  td.revenue(amountUsd, 'USD', { sku });
}`,
        },
        {
          id: 'electron',
          label: 'Electron',
          badge: 'Offline Queue',
          installCmd: 'pnpm add @trackdock/desktop',
          filename: 'src/main/analytics.ts',
          language: 'typescript',
          code: `import { app } from 'electron';
import path from 'node:path';
import { createFileStorage, createTrackdockDesktop } from '@trackdock/desktop';

export async function initAnalytics() {
  // Persists install_id + offline event queue in Electron's userData directory
  const storage = await createFileStorage(path.join(app.getPath('userData'), 'trackdock'));
  const td = createTrackdockDesktop({
    clientId: '${cid}',
    apiUrl: '${origin}',
    appContext: {
      runtime: 'Electron',
      appVersion: app.getVersion(),
    },
    storage,
  });

  td.appLaunch({ channel: 'stable' });
  // After sign-in: td.identify({ profileId });
  // On navigation: td.screenView('/Workspace');
  // On sign-out: td.clear();

  app.on('before-quit', () => {
    void td.shutdown();
  });
  return td;
}`,
        },
        {
          id: 'tauri',
          label: 'Tauri',
          badge: 'WebView + Offline',
          installCmd: 'pnpm add @trackdock/desktop',
          filename: 'src/lib/analytics.ts',
          language: 'typescript',
          code: `import { createBrowserStorage, createTrackdockDesktop } from '@trackdock/desktop';

export const td = createTrackdockDesktop({
  clientId: '${cid}',
  apiUrl: '${origin}',
  appContext: {
    runtime: 'Tauri',
    appVersion: '1.0.0', // or await getVersion() from @tauri-apps/api/app
  },
  // Persists install_id + offline queue across restarts in WebView storage
  storage: createBrowserStorage(),
  storagePrefix: 'trackdock_tauri',
});

td.appLaunch();

export function onFileExported(format: string) {
  td.track('file_exported', { format });
  td.increment('exports');
}

window.addEventListener('beforeunload', () => {
  void td.flush();
});`,
        },
        {
          id: 'swift',
          label: 'Swift (iOS & macOS)',
          badge: 'SwiftPM',
          installCmd: 'https://github.com/trackdock/trackdock-swift.git',
          filename: 'Analytics.swift',
          language: 'swift',
          code: `// Package.swift: .package(url: "https://github.com/trackdock/trackdock-swift.git", from: "0.1.0")
import Foundation
import Trackdock

@MainActor
final class Analytics {
    // Persist deviceId in UserDefaults so sessions & retention stay linked across app launches.
    private static let deviceId: String = {
        let key = "trackdock.deviceId"
        if let saved = UserDefaults.standard.string(forKey: key) { return saved }
        let id = UUID().uuidString
        UserDefaults.standard.set(id, forKey: key)
        return id
    }()

    let td = Trackdock(
        clientId: "${cid}",
        apiUrl: URL(string: "${origin}")!,
        deviceId: Analytics.deviceId
    )

    func onSignIn(profileId: String, email: String? = nil) async throws {
        try await td.identify(profileId, email: email)
        try await td.screenView("Home")
    }

    func onPurchaseConfirmed(amount: Double) async throws {
        try await td.revenue(amount, currency: "USD")
    }
}`,
        },
        {
          id: 'kotlin',
          label: 'Kotlin (Android)',
          badge: 'Gradle',
          filename: 'Analytics.kt',
          language: 'kotlin',
          code: `// settings.gradle.kts: includeBuild("../trackdock/sdks/kotlin")
// app/build.gradle.kts: dependencies { implementation("io.trackdock:trackdock:0.1.0") }
// AndroidManifest.xml: <uses-permission android:name="android.permission.INTERNET" />
import android.content.Context
import io.trackdock.Trackdock
import java.util.UUID

fun createAnalytics(context: Context): Trackdock {
    // Persist deviceId in SharedPreferences so sessions & retention stay linked across restarts.
    val prefs = context.getSharedPreferences("trackdock", Context.MODE_PRIVATE)
    val deviceId = prefs.getString("device_id", null) ?: UUID.randomUUID().toString().also {
        prefs.edit().putString("device_id", it).apply()
    }
    return Trackdock(clientId = "${cid}", apiUrl = "${origin}", deviceId = deviceId)
}

suspend fun onSignIn(td: Trackdock, profileId: String, email: String? = null) {
    td.identify(profileId, email = email)
    td.screenView("Home")
}

suspend fun onPurchaseConfirmed(td: Trackdock, amount: Double) {
    td.revenue(amount, currency = "USD")
}`,
        },
        {
          id: 'flutter',
          label: 'Flutter (Dart)',
          filename: 'lib/trackdock.dart',
          language: 'dart',
          code: `import 'dart:convert';
import 'package:http/http.dart' as http;

class Trackdock {
  static const _url = '${origin}/track';
  static const _clientId = '${cid}';

  static Future<void> track(String name, {String path = '/', Map<String, dynamic>? props}) async {
    await http.post(
      Uri.parse(_url),
      headers: {
        'Content-Type': 'application/json',
        'trackdock-client-id': _clientId,
      },
      body: jsonEncode({
        'type': 'track',
        'payload': {
          'name': name,
          'source': 'mobile',
          'path': path,
          'properties': props ?? {},
        },
      }),
    );
  }
}`,
        },
      ],
      backend: [
        {
          id: 'node',
          label: 'Node.js / Edge',
          badge: 'LLM + GEO',
          installCmd: 'pnpm add @trackdock/node',
          filename: 'server-analytics.ts',
          language: 'typescript',
          code: `import { createTrackdockServer } from '@trackdock/node';

export const td = createTrackdockServer({
  clientId: '${cid}',
  // clientSecret: process.env.TRACKDOCK_CLIENT_SECRET, // required for read/root keys
  apiUrl: '${origin}',
});

td.identify({ profileId: 'user_42', email: 'user@example.com' });
td.revenue(49, 'USD', { profileId: 'user_42', properties: { plan: 'pro' } });
td.aiGeneration({
  profileId: 'user_42',
  model: 'gpt-4o-mini',
  provider: 'openai',
  inputTokens: 920,
  outputTokens: 310,
  costUsd: 0.0021,
  latencyMs: 580,
});
await td.flush();`,
        },
        {
          id: 'python',
          label: 'Python',
          badge: 'Zero Deps',
          installCmd: 'pip install trackdock',
          filename: 'analytics.py',
          language: 'python',
          code: `from trackdock import TrackdockClient

with TrackdockClient(
    client_id="${cid}",
    api_url="${origin}",
) as td:
    td.identify("user_42", email="user@example.com")
    td.track("job_completed", profile_id="user_42", path="/v1/jobs", properties={"ms": 140})
    td.revenue(49.0, "USD", profile_id="user_42", properties={"plan": "pro"})
    td.ai_generation(
        model="gpt-4o-mini",
        provider="openai",
        input_tokens=850,
        output_tokens=240,
        cost_usd=0.0019,
        latency_ms=520,
        profile_id="user_42",
    )`,
        },
        {
          id: 'go',
          label: 'Go',
          badge: 'Zero Deps',
          installCmd: 'go get github.com/trackdock/trackdock-go',
          filename: 'analytics.go',
          language: 'go',
          code: `package main

import (
	"context"
	trackdock "github.com/trackdock/trackdock-go"
)

func main() {
	td := trackdock.New(trackdock.Config{
		ClientID: "${cid}",
		APIURL:   "${origin}",
	})
	defer td.Flush(context.Background())

	td.Identify("user_42", "user@example.com", map[string]any{"plan": "pro"})
	td.Track("api_request", "user_42", "/v1/orders", map[string]any{"status": 200})
	td.Revenue(49.0, "USD", "user_42", nil)
	td.AiGeneration("user_42", "gpt-4o-mini", "openai", 850, 240, 0.0019, 520)
}`,
        },
        {
          id: 'rust',
          label: 'Rust',
          filename: 'src/telemetry.rs',
          language: 'rust',
          code: `use serde_json::json;

pub async fn track_event(client: &reqwest::Client) -> reqwest::Result<()> {
    client
        .post("${origin}/track")
        .header("trackdock-client-id", "${cid}")
        .json(&json!({
            "type": "track",
            "payload": {
                "name": "order_created",
                "source": "server",
                "profileId": "user_42",
                "path": "/v1/orders",
                "properties": { "plan": "pro" }
            }
        }))
        .send()
        .await?;
    Ok(())
}`,
        },
        {
          id: 'curl',
          label: 'HTTP / cURL',
          filename: 'track.sh',
          language: 'bash',
          code: `curl -X POST "${origin}/track" \\
  -H "trackdock-client-id: ${cid}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "type": "track",
    "payload": {
      "name": "signup_completed",
      "source": "server",
      "profileId": "user_42",
      "path": "/v1/signup",
      "properties": { "plan": "pro", "seats": 5 }
    }
  }'`,
        },
      ],
    }),
    [cid, origin],
  );

  const items = catalog[platform];
  const current = items.find((item) => item.id === selectedSdk) ?? items[0];

  const handlePlatformChange = (next: ProjectType) => {
    setPlatform(next);
    setSelectedSdk(catalog[next][0].id);
  };

  return (
    <div className="space-y-3">
      {/* Platform selector (Web / App / Backend API) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs
          value={platform}
          onValueChange={(v) => handlePlatformChange(v as ProjectType)}
          variant="segment"
        >
          <TabsList>
            <TabsTrigger value="web" className="gap-1.5">
              <Globe className="size-3.5" />
              {t('projectType.web')}
            </TabsTrigger>
            <TabsTrigger value="app" className="gap-1.5">
              <Smartphone className="size-3.5" />
              {t('projectType.app')}
            </TabsTrigger>
            <TabsTrigger value="backend" className="gap-1.5">
              <Server className="size-3.5" />
              {t('projectType.backend')}
            </TabsTrigger>
          </TabsList>
        </Tabs>

        {current.installCmd && (
          <div className="flex items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1 text-[11px]">
            <code className="font-mono text-foreground">{current.installCmd}</code>
            <CopyButton value={current.installCmd} />
          </div>
        )}
      </div>

      {/* Per-platform SDK tabs */}
      <div className="border-b border-border/80">
        <Tabs value={current.id} onValueChange={setSelectedSdk} variant="underline">
          <TabsList className="gap-1 border-b-0">
            {items.map((item) => (
              <TabsTrigger key={item.id} value={item.id} className="gap-1.5 px-2.5 py-2 text-xs">
                <span>{item.label}</span>
                {item.badge && (
                  <AnimatedBadge status="neutral" size="sm" showIcon={false}>
                    {item.badge}
                  </AnimatedBadge>
                )}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>

      <CodeBlock code={current.code} language={current.language} filename={current.filename} />
    </div>
  );
}
