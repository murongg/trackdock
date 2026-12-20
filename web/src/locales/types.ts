import type { LocaleMessages } from '@/lib/i18n';
import type { AppDictionary } from '@/locales/en';

export type LocaleCode = 'en' | 'zh-CN' | 'zh-TW' | 'ja' | 'ko' | 'es' | 'fr' | 'de';

export interface LocaleOption {
  code: LocaleCode;
  nativeName: string;
  englishName: string;
  shortLabel: string;
}

export interface LocaleBundle {
  app: AppDictionary;
  beui: LocaleMessages;
}

export const SUPPORTED_LOCALES: readonly LocaleOption[] = [
  { code: 'en', nativeName: 'English', englishName: 'English', shortLabel: 'EN' },
  { code: 'zh-CN', nativeName: '简体中文', englishName: 'Simplified Chinese', shortLabel: '简中' },
  { code: 'zh-TW', nativeName: '繁體中文', englishName: 'Traditional Chinese', shortLabel: '繁中' },
  { code: 'ja', nativeName: '日本語', englishName: 'Japanese', shortLabel: '日本語' },
  { code: 'ko', nativeName: '한국어', englishName: 'Korean', shortLabel: '한국어' },
  { code: 'es', nativeName: 'Español', englishName: 'Spanish', shortLabel: 'ES' },
  { code: 'fr', nativeName: 'Français', englishName: 'French', shortLabel: 'FR' },
  { code: 'de', nativeName: 'Deutsch', englishName: 'German', shortLabel: 'DE' },
] as const;
