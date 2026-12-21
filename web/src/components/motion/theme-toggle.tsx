"use client";
// beui.dev/components/motion/theme-toggle — upgraded to 3-mode (system / light / dark)

import { Monitor, Moon, Sun } from "lucide-react";
import { useReducedMotion } from "motion/react";
import { useTheme } from "next-themes";
import { type ComponentPropsWithoutRef, useEffect, useState } from "react";
import { EASE_OUT_CSS } from "@/lib/ease";
import { useMessages } from "@/lib/i18n";
import { cn } from "@/lib/utils";

export type ThemeVariant = "rectangle" | "circle" | "circle-blur" | "blinds";
export type ThemeMode = "system" | "light" | "dark";

export type RectStart =
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right"
  | "center"
  | "bottom-up";

/** English defaults. Override per instance with `labels`, or app-wide with `LocaleProvider`. */
export const themeToggleMessages = {
  groupLabel: "Theme mode",
  system: "System theme",
  light: "Light mode",
  dark: "Dark mode",
};

export type ThemeToggleMessages = typeof themeToggleMessages;

export interface ThemeToggleProps
  extends Omit<ComponentPropsWithoutRef<"div">, "children"> {
  /** Animation variant. Default: "rectangle". */
  variant?: ThemeVariant;
  /** Origin direction for the reveal. Default: "bottom-up". */
  start?: RectStart;
  /** Classes merged onto each icon. */
  iconClassName?: string;
  /** Override any built-in string. */
  labels?: Partial<ThemeToggleMessages>;
}

const VT_STYLE_ID = "beui-theme-toggle-vt";

const CIRCLE_EASE_CSS = "cubic-bezier(0.4, 0, 0.2, 1)";
const VT_CSS = `
html[data-beui-vt="rect"]::view-transition-old(root) {
  animation: none;
  mix-blend-mode: normal;
}
html[data-beui-vt="rect"]::view-transition-new(root) {
  mix-blend-mode: normal;
  animation: beui-rect-reveal 400ms ease-out;
}
html[data-beui-vt="circle"]::view-transition-old(root),
html[data-beui-vt="circle-blur"]::view-transition-old(root) {
  animation: none;
  mix-blend-mode: normal;
}
html[data-beui-vt="circle"]::view-transition-new(root) {
  mix-blend-mode: normal;
  animation: beui-circle-reveal 700ms ${CIRCLE_EASE_CSS};
}
html[data-beui-vt="circle-blur"]::view-transition-new(root) {
  mix-blend-mode: normal;
  animation: beui-circle-blur-reveal 700ms ${CIRCLE_EASE_CSS};
}
html[data-beui-vt="blinds"]::view-transition-old(root) {
  animation: none;
  mix-blend-mode: normal;
}
@property --beui-vt-slat {
  syntax: "<length>";
  inherits: false;
  initial-value: 72px;
}
html[data-beui-vt="blinds"]::view-transition-new(root) {
  mix-blend-mode: normal;
  mask-image: linear-gradient(
    90deg,
    #000 0 var(--beui-vt-slat),
    transparent calc(var(--beui-vt-slat) + 20px)
  );
  mask-size: 72px 100%;
  mask-repeat: repeat;
  animation: beui-blinds-reveal 700ms ${EASE_OUT_CSS};
}
@keyframes beui-rect-reveal {
  from { clip-path: var(--beui-vt-from, inset(100% 0 0 0)); }
  to   { clip-path: inset(0 0 0 0); }
}
@keyframes beui-circle-reveal {
  from { clip-path: circle(0% at var(--beui-vt-origin, 50% 100%)); }
  to   { clip-path: circle(150% at var(--beui-vt-origin, 50% 100%)); }
}
@keyframes beui-circle-blur-reveal {
  from { clip-path: circle(0% at var(--beui-vt-origin, 50% 100%)); filter: blur(8px); }
  to   { clip-path: circle(150% at var(--beui-vt-origin, 50% 100%)); filter: blur(0px); }
}
@keyframes beui-blinds-reveal {
  from { --beui-vt-slat: -20px; }
  to   { --beui-vt-slat: 72px; }
}
`;

const RECT_FROM: Record<RectStart, string> = {
  "top-left": "inset(0 100% 100% 0)",
  "top-right": "inset(0 0 100% 100%)",
  "bottom-left": "inset(100% 100% 0 0)",
  "bottom-right": "inset(100% 0 0 100%)",
  center: "inset(50% 50% 50% 50%)",
  "bottom-up": "inset(100% 0 0 0)",
};

const CIRCLE_ORIGIN: Record<RectStart, string> = {
  "top-left": "0% 0%",
  "top-right": "100% 0%",
  "bottom-left": "0% 100%",
  "bottom-right": "100% 100%",
  center: "50% 50%",
  "bottom-up": "50% 100%",
};

export function useThemeToggle({
  variant = "rectangle",
  start = "bottom-up",
}: {
  variant?: ThemeVariant;
  start?: RectStart;
} = {}) {
  const { theme, setTheme, resolvedTheme, systemTheme } = useTheme();
  const reduce = useReducedMotion() ?? false;
  const [mounted, setMounted] = useState(false);

  useEffect(() => setMounted(true), []);
  useEffect(() => {
    if (document.getElementById(VT_STYLE_ID)) return;
    const el = document.createElement("style");
    el.id = VT_STYLE_ID;
    el.textContent = VT_CSS;
    document.head.appendChild(el);
  }, []);

  const currentMode: ThemeMode =
    mounted && (theme === "light" || theme === "dark" || theme === "system")
      ? theme
      : "system";
  const isDark = mounted && resolvedTheme === "dark";

  const selectMode = (next: ThemeMode) => {
    if (next === currentMode) return;

    const nextResolved = next === "system" ? systemTheme : next;
    const visualChange = nextResolved !== resolvedTheme;

    if (!visualChange || reduce || !("startViewTransition" in document)) {
      setTheme(next);
      return;
    }

    const root = document.documentElement;
    if (variant === "rectangle") {
      root.style.setProperty("--beui-vt-from", RECT_FROM[start]);
      root.dataset.beuiVt = "rect";
    } else if (variant === "blinds") {
      root.dataset.beuiVt = "blinds";
    } else {
      root.style.setProperty("--beui-vt-origin", CIRCLE_ORIGIN[start]);
      root.dataset.beuiVt = variant;
    }

    const vt = (
      document as Document & {
        startViewTransition(cb: () => void): { finished: Promise<void> };
      }
    ).startViewTransition(() => setTheme(next));

    vt.finished.finally(() => {
      delete root.dataset.beuiVt;
    });
  };

  const toggle = () => {
    const order: ThemeMode[] = ["system", "light", "dark"];
    const next = order[(order.indexOf(currentMode) + 1) % order.length];
    selectMode(next);
  };

  return { currentMode, isDark, mounted, selectMode, toggle };
}

const MODE_OPTIONS: Array<{
  mode: ThemeMode;
  icon: typeof Monitor;
  key: keyof ThemeToggleMessages;
  zhLabel: string;
}> = [
  { mode: "system", icon: Monitor, key: "system", zhLabel: "跟随系统" },
  { mode: "light", icon: Sun, key: "light", zhLabel: "白天模式" },
  { mode: "dark", icon: Moon, key: "dark", zhLabel: "夜晚模式" },
];

export function ThemeToggle({
  variant = "rectangle",
  start = "bottom-up",
  className,
  iconClassName,
  labels,
  ...rest
}: ThemeToggleProps) {
  const t = useMessages("themeToggle", themeToggleMessages, labels);
  const { currentMode, mounted, selectMode } = useThemeToggle({ variant, start });
  const resolvedIconClass = cn("size-3.5", iconClassName);
  const isZh = mounted && document.documentElement.lang.toLowerCase().startsWith("zh");

  return (
    <div
      role="radiogroup"
      aria-label={isZh ? "主题模式" : t("groupLabel")}
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-full border border-border bg-muted/50 p-0.5",
        className,
      )}
      {...rest}
    >
      {MODE_OPTIONS.map(({ mode, icon: Icon, key, zhLabel }) => {
        const active = mounted && currentMode === mode;
        const label = isZh ? zhLabel : t(key);
        return (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={label}
            title={label}
            data-theme-mode={mode}
            onClick={() => selectMode(mode)}
            className={cn(
              "inline-flex size-6 cursor-pointer items-center justify-center rounded-full transition-colors",
              active
                ? "bg-card text-foreground shadow-xs ring-1 ring-border/70"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Icon className={resolvedIconClass} />
          </button>
        );
      })}
    </div>
  );
}
