import { enApp, enBeui } from '@/locales/en';
import { SUPPORTED_LOCALES, type LocaleBundle, type LocaleCode, type LocaleOption } from '@/locales/types';

export { SUPPORTED_LOCALES, type LocaleBundle, type LocaleCode, type LocaleOption };
export type { AppDictionary, MessageKey } from '@/locales/en';

export const EN_LOCALE_BUNDLE: LocaleBundle = { app: enApp, beui: enBeui };

const SUPPORTED_LOCALE_SET = new Set<string>(SUPPORTED_LOCALES.map((l) => l.code));

export function isSupportedLocale(code: string): code is LocaleCode {
  return SUPPORTED_LOCALE_SET.has(code);
}

const loadedLocaleCache = new Map<LocaleCode, LocaleBundle>([['en', EN_LOCALE_BUNDLE]]);
const inflightLocaleLoads = new Map<LocaleCode, Promise<LocaleBundle>>();

export function getLoadedLocaleBundle(code: LocaleCode): LocaleBundle | undefined {
  return loadedLocaleCache.get(code);
}

/**
 * Loads a single locale dictionary chunk on demand so unused languages stay out of the main bundle.
 */
export function loadLocaleBundle(code: LocaleCode): Promise<LocaleBundle> {
  const cached = loadedLocaleCache.get(code);
  if (cached) return Promise.resolve(cached);

  const pending = inflightLocaleLoads.get(code);
  if (pending) return pending;

  const loader: Promise<LocaleBundle> = (async () => {
    switch (code) {
      case 'zh-CN': {
        const m = await import('@/locales/zh-CN');
        return { app: m.zhCnApp, beui: m.zhCnBeui };
      }
      case 'zh-TW': {
        const m = await import('@/locales/zh-TW');
        return { app: m.zhTwApp, beui: m.zhTwBeui };
      }
      case 'ja': {
        const m = await import('@/locales/ja');
        return { app: m.jaApp, beui: m.jaBeui };
      }
      case 'ko': {
        const m = await import('@/locales/ko');
        return { app: m.koApp, beui: m.koBeui };
      }
      case 'es': {
        const m = await import('@/locales/es');
        return { app: m.esApp, beui: m.esBeui };
      }
      case 'fr': {
        const m = await import('@/locales/fr');
        return { app: m.frApp, beui: m.frBeui };
      }
      case 'de': {
        const m = await import('@/locales/de');
        return { app: m.deApp, beui: m.deBeui };
      }
      default:
        return EN_LOCALE_BUNDLE;
    }
  })()
    .then((bundle) => {
      loadedLocaleCache.set(code, bundle);
      inflightLocaleLoads.delete(code);
      return bundle;
    })
    .catch((err) => {
      inflightLocaleLoads.delete(code);
      throw err;
    });

  inflightLocaleLoads.set(code, loader);
  return loader;
}

/** Maps any BCP-47 browser language tag (e.g. `zh-HK`, `ja-JP`, `fr-CA`) to a supported locale. */
export function resolveLocaleTag(tag?: string | null): LocaleCode {
  if (!tag) return 'en';
  const normalized = tag.trim().toLowerCase();
  if (normalized === 'zh-tw' || normalized === 'zh-hk' || normalized === 'zh-mo' || normalized.includes('hant')) {
    return 'zh-TW';
  }
  if (normalized.startsWith('zh')) return 'zh-CN';
  if (normalized.startsWith('ja')) return 'ja';
  if (normalized.startsWith('ko')) return 'ko';
  if (normalized.startsWith('es')) return 'es';
  if (normalized.startsWith('fr')) return 'fr';
  if (normalized.startsWith('de')) return 'de';
  return 'en';
}
