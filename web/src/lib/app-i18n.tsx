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
  EN_LOCALE_BUNDLE,
  getLoadedLocaleBundle,
  isSupportedLocale,
  loadLocaleBundle,
  resolveLocaleTag,
  SUPPORTED_LOCALES,
  type LocaleBundle,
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
    if (stored && isSupportedLocale(stored)) {
      return stored;
    }
  } catch {
    // ignore storage errors
  }
  const preferred = navigator.languages?.[0] ?? navigator.language;
  return resolveLocaleTag(preferred);
}

/** Preloads the active locale chunk before initial render so non-English users see no language flash. */
export async function preloadInitialLocale(): Promise<void> {
  const initial = detectInitialLocale();
  if (initial === 'en') return;
  try {
    await loadLocaleBundle(initial);
  } catch {
    // Fall back gracefully to English if chunk loading fails.
  }
}

/**
 * Application-wide i18n provider that persists user language choice, syncs `<html lang>`,
 * and wraps beUI's built-in `<LocaleProvider>` so both Trackdock UI and every beUI motion/chart
 * component switch languages together.
 */
export function AppI18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<LocaleCode>(detectInitialLocale);
  const [bundle, setBundle] = useState<LocaleBundle>(
    () => getLoadedLocaleBundle(detectInitialLocale()) ?? EN_LOCALE_BUNDLE,
  );

  const setLocale = useCallback((next: LocaleCode) => {
    setLocaleState(next);
    const cached = getLoadedLocaleBundle(next);
    if (cached) {
      setBundle(cached);
    }
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
    const cached = getLoadedLocaleBundle(locale);
    if (cached) {
      setBundle(cached);
      return;
    }
    let cancelled = false;
    void loadLocaleBundle(locale)
      .then((loaded) => {
        if (!cancelled) setBundle(loaded);
      })
      .catch(() => {
        if (!cancelled) setBundle(EN_LOCALE_BUNDLE);
      });
    return () => {
      cancelled = true;
    };
  }, [locale]);

  const t = useCallback<TranslateFn>(
    (key, params) => {
      const template = bundle.app[key] ?? EN_LOCALE_BUNDLE.app[key] ?? key;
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
