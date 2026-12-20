import { deApp, deBeui } from '@/locales/de';
import { enApp, enBeui } from '@/locales/en';
import { esApp, esBeui } from '@/locales/es';
import { frApp, frBeui } from '@/locales/fr';
import { jaApp, jaBeui } from '@/locales/ja';
import { koApp, koBeui } from '@/locales/ko';
import { SUPPORTED_LOCALES, type LocaleBundle, type LocaleCode, type LocaleOption } from '@/locales/types';
import { zhCnApp, zhCnBeui } from '@/locales/zh-CN';
import { zhTwApp, zhTwBeui } from '@/locales/zh-TW';

export { SUPPORTED_LOCALES, type LocaleBundle, type LocaleCode, type LocaleOption };
export type { AppDictionary, MessageKey } from '@/locales/en';

export const LOCALE_BUNDLES: Record<LocaleCode, LocaleBundle> = {
  en: { app: enApp, beui: enBeui },
  'zh-CN': { app: zhCnApp, beui: zhCnBeui },
  'zh-TW': { app: zhTwApp, beui: zhTwBeui },
  ja: { app: jaApp, beui: jaBeui },
  ko: { app: koApp, beui: koBeui },
  es: { app: esApp, beui: esBeui },
  fr: { app: frApp, beui: frBeui },
  de: { app: deApp, beui: deBeui },
};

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
