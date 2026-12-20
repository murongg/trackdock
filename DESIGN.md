# DESIGN.md — Trackdock Product & UI Design System

This document defines the visual language, layout system, component standards, data visualization rules, and UX conventions for the Trackdock web dashboard (`web/`).

---

## 1. Visual Philosophy

Trackdock follows an **editorial, high-density operational telemetry** aesthetic inspired by OpenPanel — built for engineers and product teams who read metrics for hours without visual fatigue:

1. **Sober Monochrome Architecture**: Neutral zinc/graphite surfaces and hairline `1px` borders carry hierarchy; color is reserved for data series, live state, and semantic deltas.
2. **Flat, Crisp Widgets**: Cards (`OpWidget`) are flat (`shadow-none`), bordered (`border-border/80`), and tightly padded so dense 6-column analytics grids stay scannable.
3. **Disciplined Accent Economy**:
   - Primary actions use high-contrast monochrome (`--primary` / `--primary-foreground`).
   - Focus rings & primary chart curves use crisp cobalt blue (`#2563eb` light / `#3b82f6` dark).
   - Live telemetry & positive deltas use emerald (`#10b981` / `#059669`); negative deltas & destructive actions use crimson (`#b91c1c` / `#dc2626`).
4. **Numeric Precision**: Every KPI, table count, percentage, currency amount, and timestamp uses `tabular-nums` (and `font-mono` where aligned in columns) so numbers never jitter during live updates.
5. **Dark-First, Dual-Theme Parity**: Default theme is `dark` (`ThemeProvider defaultTheme="dark"` in `web/src/main.tsx`), with full first-class `light` theme support via Tailwind CSS v4 `@custom-variant dark`.

---

## 2. Color Tokens (`web/src/styles.css`)

All UI surfaces and borders must reference semantic CSS custom properties rather than ad-hoc hex colors.

| Token | Light Mode (`:root`) | Dark Mode (`.dark`) | Usage |
| :--- | :--- | :--- | :--- |
| `--background` | `#f9f9fb` | `#09090b` | Page canvas |
| `--foreground` | `#09090b` | `#f4f4f5` | Primary text |
| `--card` | `#ffffff` | `#09090b` | Widget & panel surface (unified flat black in dark mode) |
| `--popover` | `#ffffff` | `#141418` | Menus, selects, tooltips |
| `--primary` | `#18181b` | `#f4f4f5` | Primary CTA fill |
| `--primary-foreground` | `#fafafa` | `#09090b` | Primary CTA label |
| `--secondary` | `#f4f4f5` | `#18181c` | Secondary controls & pills |
| `--muted` | `#f4f4f5` | `#16161a` | Subtle tracks, inactive fills |
| `--muted-foreground` | `#71717a` | `#8b8d98` | Labels, metadata, axis ticks |
| `--accent` | `#f1f2f4` | `#1c1c21` | Hover states, active list rows |
| `--border` | `oklch(15% 0 0 / 0.085)` | `rgb(255 255 255 / 0.075)` | Standard hairline divider |
| `--border-strong` | `oklch(15% 0 0 / 0.15)` | `rgb(255 255 255 / 0.14)` | Emphasized / active borders |
| `--ring` | `#2563eb` | `#3b82f6` | Keyboard focus ring |
| `--neon` / `--success` | `#10b981` / `#059669` | `#10b981` | Live indicator, positive delta |
| `--warning` | `#b45309` | `#d97706` | Warnings, degraded states |
| `--destructive` | `#b91c1c` | `#dc2626` | Errors, destructive actions |

### Radius & Glass Utilities
- Base radius `--radius: 0.75rem` with a unified concentric radius scale: `rounded-2xl` for cards & `OpWidget` panels, `rounded-xl` / `rounded-lg` for inner rows & form controls, and `rounded-full` for buttons, badges, and segmented pills. Avoid wrapping KPI grids inside redundant outer container cards.
- Glass overlays (`glass`, `glass-strong`, `glass-thin`) are reserved for sticky headers (`backdrop-blur-md bg-background/90`), floating tooltips, and modal backdrops — never for main data cards.

---

## 3. Typography & Motion

- **UI Font Stack**: `Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif` with OpenType stylistic alternates `font-feature-settings: "cv02", "cv03", "cv04", "cv11"`.
- **Hierarchy**:
  - Page title: `text-base font-semibold tracking-tight`
  - Widget title (`OpWidgetHead`): `text-[13px] font-semibold leading-tight tracking-tight`
  - Widget subtitle / column header: `text-[11px] text-muted-foreground`
  - Dense control text (`BeSelect`, `Input`, `OpWidgetTabs`): `text-xs` / `text-[11px]`
  - Primary KPI value: `text-2xl font-semibold tracking-tight tabular-nums`
- **Easing Tokens**:
  - `--ease-out: cubic-bezier(0.16, 1, 0.3, 1)` (entrances, hover transitions)
  - `--ease-in-out: cubic-bezier(0.77, 0, 0.175, 1)` (state morphs)
  - `--ease-drawer: cubic-bezier(0.32, 0.72, 0, 1)` (sidebar & panel drawers)
- **Motion Discipline**: Use `motion` (Framer Motion) through beUI primitives (`NumberTicker`, `DigitSwap`, `AnimatedBadge`, `Tabs` layout indicator). Avoid decorative loops except the live-event pulse indicator.

---

## 4. Layout & Navigation Architecture

### 4.1 Dual-Scope Shell (`web/src/router.tsx`)
Trackdock uses a persistent collapsible left sidebar (`AnimatedSidebar`, keyboard shortcut `⌘B` via `SidebarToggle`) and **no redundant global top navbar**. Every page owns its own `PageStickyHeader` (`sticky top-0 z-20`).

- **Organization Scope** (`/$orgSlug/...`):
  - Projects directory (`/$orgSlug/projects`)
  - Team & Invitations (`/$orgSlug/team`)
  - Organization Settings (`/$orgSlug/settings`)
  - Billing / Usage (`/$orgSlug/billing`)
- **Project Scope** (`/$orgSlug/$projectSlug/...`):
  - **Analytics**: Overview, Realtime, Insights / Chart Studio, Funnels, Retention, Revenue, Pages/Screens, GEO (AI Search & Citations)
  - **Users & Events**: Profiles (with `/$profileId` deep-link), Live Events, Session Replays
  - **Platform**: Alerts, Custom Dashboards (`/$dashboardSlug`), Clients & SDK Integration, Project Settings
- **Public & Auth Routes**:
  - `/login`, `/setup` (first-boot Owner creation), `/invite/$token`
  - `/share/$shareToken` (read-only public dashboard with password/expiry handling)

### 4.2 Slug-First URL Design
- Every organization and project has a URL-safe, unique, human-readable `slug` (auto-generated from name with collision suffixing, editable in settings).
- All internal links, switcher actions, and deep links must construct canonical slug routes (`/$orgSlug/$projectSlug/...`).

### 4.3 Overview 6-Column Grid (`web/src/pages/overview-page.tsx`)
The Overview dashboard uses a 6-column responsive grid (`grid-cols-1 lg:grid-cols-6 gap-3.5`):
- **Row 1 (full width, `col-span-6`)**: KPI summary strip (interactive metric tabs controlling the primary trend curve + `DeltaChip` comparison vs previous period) and main time-series chart.
- **Subsequent rows (`col-span-3` or `col-span-2`)**: Breakdown `OpWidget` cards with `OpWidgetTabs` in the header (e.g., Referrers `Refs / Urls / Types / Source / Medium / Campaign / Term / Content`, Pages `Top / Entry / Exit`, Geography `Countries / Regions / Cities`, Devices `Browser / OS / Device`).

---

## 5. Official beUI Component Policy

Trackdock is standardized on **official beUI** components vendored under `web/src/components/motion/` and `web/src/components/charts/`, wrapped with OpenPanel-aligned density helpers in `web/src/components/openpanel-layout.tsx`.

### Hard Rules
1. **No Raw Form Controls**: Never write raw `<input>`, `<select>`, or `<textarea>` in `web/src/pages/` or feature components. Always use:
   - `Input` (`web/src/components/motion/input.tsx`)
   - `BeSelect` (`web/src/components/openpanel-layout.tsx`, wrapping `motion/select.tsx` with automatic open-state `z-50` elevation)
   - `Switch` / `Checkbox` (`web/src/components/motion/switch.tsx`, `checkbox.tsx`)
2. **Compact Control Density**: Toolbar and inline form controls must stay compact (`h-8` for `BeSelect`/`Input`/`Button`, `h-7` for segmented `OpWidgetTabs`). Never let tall default inputs bloat filters or modal forms.
3. **Overflow Safety on Cards**: `OpWidget` intentionally keeps overflow visible so non-portaled `SelectContent` popovers inside card headers are never clipped.
4. **Canonical Component Inventory**:
   - **Layout & Chrome**: `OpWidget`, `OpWidgetHead`, `OpWidgetBody`, `OpWidgetTabs`, `PageStickyHeader`, `SidebarToggle`, `AnimatedSidebar`, `CenterMorphModal`, `Collapsible`, `DropdownMenu`
   - **Actions**: `Button`, `CopyButton`, `DeleteButton`, `DownloadButton`, `RefreshButton`, `ThemeToggle`, `ActionSwap`
   - **Feedback & Status**: `Alert`, `AnimatedBadge`, `DeltaChip`, `AnimatedToastStack`, `Tooltip`, `NumberTicker`, `DigitSwap`, `TextShimmer`
   - **Data Display**: `Table`, `Timeline`, `Tabs`
   - **Charts**: `LineChart`, `BarChart`, `DonutChart`, `CompositionChart`, `FunnelChart`, `HeatCalendar`, `Sparkline`, `StatusBar`, `RealtimeWorldMap`

---

## 6. Project-Type UI Adaptation (`web` | `app` | `backend`)

Projects declare a `project_type` so the UI speaks the native vocabulary of the tracked surface instead of forcing web jargon onto mobile apps or backend APIs:

| Dimension | `web` (Default) | `app` (Mobile / Desktop) | `backend` (API / Server) |
| :--- | :--- | :--- | :--- |
| Primary view metric | Pageviews / Views | Screen Views | API Events / Requests |
| Primary path breakdown | Pages (`path`) | Screens (`path` / screen) | Endpoints / Events |
| Acquisition / Referrer cards | Shown (`Refs / UTM / AI`) | Adapted / Optional | Hidden when irrelevant |
| Device / Browser card | Browser / OS / Device | OS / Device / App Version | Runtime / SDK / Region |
| Onboarding & SDK Panel | `/td.js`, `@trackdock/web`, `@trackdock/nextjs` | `@trackdock/react-native` | `@trackdock/node`, `trackdock` (Python), `trackdock-go` |

---

## 7. Data Visualization & Brand Icon Rules

### 7.1 Chart Palette
Keep charts restrained and legible on both `#ffffff` and `#09090b` card backgrounds:
- Primary series: Cobalt Blue (`#3b82f6`)
- Comparison / secondary series: Emerald (`#10b981`), Slate/Indigo (`#6366f1`), Amber (`#f59e0b`), Rose (`#f43f5e`), Cyan (`#06b6d4`)
- Gridlines & axes: `var(--border)` / `var(--muted-foreground)` at low opacity; never heavy solid lines.
- Tooltips: High-contrast popover surface with aligned `tabular-nums` values and exact bucket timestamp.

### 7.2 Realtime World Map (`web/src/components/realtime-world-map.tsx`)
- Rendered with `d3-geo` + `topojson-client` + `world-atlas` (covering 170+ ISO countries/territories).
- Landmasses use subtle neutral fills (`--muted` / `--border-strong`), while active visitors render as emerald pulse beacons with interactive country hover counts.

### 7.3 Dark-Mode Brand & Favicon Contrast (`web/src/components/analytics-icons.tsx`)
- Monochrome dark brand marks (e.g., OpenAI/ChatGPT, X, GitHub, Apple, Vercel, Notion, Linear) become invisible on `#09090b` dark cards if rendered raw.
- Use `OpenAiGlyph` (`currentColor`) for ChatGPT/OpenAI icons and maintain `DARK_INVERT_FAVICON_HOSTS` so known black-on-transparent favicons automatically apply `dark:invert dark:brightness-110`.
- Always provide a clean geometric fallback badge when a favicon fails to load (`onError`).

---

## 8. UX States, Accessibility & Internationalization

### 8.1 Mandatory UI States
Every page and widget must explicitly handle:
1. **First-Boot / Auth Gate**: Redirect unauthenticated users to `/setup` (0 users) or `/login` when `require_auth` is active.
2. **Zero-Org / Zero-Project**: Present a clear creation CTA (`WorkspaceModals`) instead of a blank shell.
3. **Empty Telemetry State**: Show `ProjectOnboardingCard` / `SdkIntegrationPanel` with copyable snippet + live verification indicator until the first event arrives.
4. **Loading & Error States**: Preserve layout height (prevent CLS), show concise actionable error banners with retry, and render an explicit 404 view for unknown slugs/shares.
5. **Public Share States**: Clearly distinguish invalid token, expired link, and password-required `<form>` (supporting Enter-to-submit and inline wrong-password feedback).

### 8.2 Accessibility
- Interactive icon-only buttons require `aria-label` or `title`.
- Modal dialogs lock background scroll (`web/src/lib/scroll-lock.ts`), trap focus, and dismiss on `Escape`.
- Focus-visible outlines use `--ring` (`outline-ring/50`).

### 8.3 Internationalization (`web/src/locales/`)
- 8 first-class locales are maintained in sync: `en`, `zh-CN`, `zh-TW`, `ja`, `ko`, `de`, `es`, `fr` (`web/src/lib/app-i18n.tsx` + `LanguageSwitcher`).
- TypeScript enforces key parity against `web/src/locales/types.ts`. Keep labels concise so German/French/Japanese strings do not overflow compact `OpWidgetTabs` or `h-8` buttons.
