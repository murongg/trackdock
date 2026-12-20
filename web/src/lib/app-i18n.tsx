import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { LocaleProvider } from '@/lib/i18n';
import {
  LOCALE_BUNDLES,
  resolveLocaleTag,
  SUPPORTED_LOCALES,
  type LocaleCode,
  type LocaleOption,
  type MessageKey,
} from '@/locales';

const STORAGE_KEY = 'trackdock.locale';

export type TranslateFn = (
  key: MessageKey,
  params?: Record<string, string | number>,
) => string;

interface AppI18nContextValue {
  locale: LocaleCode;
  localeOption: LocaleOption;
  setLocale: (next: LocaleCode) => void;
  t: TranslateFn;
}

const AppI18nContext = createContext<AppI18nContextValue | null>(null);

function detectInitialLocale(): LocaleCode {
  if (typeof window === 'undefined') return 'en';
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored && stored in LOCALE_BUNDLES) {
      return stored as LocaleCode;
    }
  } catch {
    // ignore storage errors
  }
  const preferred = navigator.languages?.[0] ?? navigator.language;
  return resolveLocaleTag(preferred);
}

/**
 * Application-wide i18n provider that persists user language choice, syncs `<html lang>`,
 * and wraps beUI's built-in `<LocaleProvider>` so both Trackdock UI and every beUI motion/chart
 * component switch languages together.
 */
export function AppI18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<LocaleCode>(detectInitialLocale);

  const setLocale = useCallback((next: LocaleCode) => {
    setLocaleState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const bundle = LOCALE_BUNDLES[locale] ?? LOCALE_BUNDLES.en;

  const t = useCallback<TranslateFn>(
    (key, params) => {
      const template = bundle.app[key] ?? LOCALE_BUNDLES.en.app[key] ?? key;
      if (!params) return template;
      return template.replace(/\{(\w+)\}/g, (match, name: string) => {
        const val = params[name];
        return val === undefined ? match : String(val);
      });
    },
    [bundle],
  );

  const localeOption = useMemo(
    () => SUPPORTED_LOCALES.find((l) => l.code === locale) ?? SUPPORTED_LOCALES[0],
    [locale],
  );

  const value = useMemo<AppI18nContextValue>(
    () => ({ locale, localeOption, setLocale, t }),
    [locale, localeOption, setLocale, t],
  );

  return (
    <AppI18nContext.Provider value={value}>
      <LocaleProvider locale={locale} messages={bundle.beui}>
        {children}
      </LocaleProvider>
    </AppI18nContext.Provider>
  );
}

export function useAppI18n(): AppI18nContextValue {
  const ctx = useContext(AppI18nContext);
  if (!ctx) {
    throw new Error('useAppI18n must be used inside AppI18nProvider');
  }
  return ctx;
}

export function useT(): TranslateFn {
  return useAppI18n().t;
}
