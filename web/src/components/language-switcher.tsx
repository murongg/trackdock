import { Check, Globe } from 'lucide-react';
import { MenuChoices } from '@/components/dropdown-search';
import { Button } from '@/components/motion/button/base';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/motion/dropdown-menu';
import { useAppI18n } from '@/lib/app-i18n';
import { SUPPORTED_LOCALES } from '@/locales';

interface LanguageSwitcherProps {
  compact?: boolean;
  align?: 'start' | 'center' | 'end';
}

/**
 * Official beUI `<DropdownMenu>` language picker supporting all 8 built-in Trackdock locales.
 */
export function LanguageSwitcher({ compact = true, align = 'end' }: LanguageSwitcherProps) {
  const { locale, localeOption, setLocale, t } = useAppI18n();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger>
        <Button
          size="sm"
          variant={compact ? 'ghost' : 'outline'}
          className={
            compact
              ? 'h-7 gap-1 px-1.5 font-mono text-[10px] text-muted-foreground hover:text-foreground'
              : 'h-8 gap-1.5 px-2.5 text-xs'
          }
          title={t('common.language')}
        >
          <Globe className="size-3.5 shrink-0" />
          <span>{compact ? localeOption.shortLabel : localeOption.nativeName}</span>
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align={align} className="w-48">
        <DropdownMenuLabel>{t('common.language')}</DropdownMenuLabel>
        <MenuChoices
          items={SUPPORTED_LOCALES}
          fields={(opt) => [opt.nativeName, opt.englishName, opt.code, opt.shortLabel]}
        >
          {(opt) => (
            <DropdownMenuItem
              key={opt.code}
              textValue={`${opt.nativeName} ${opt.englishName}`}
              onSelect={() => setLocale(opt.code)}
            >
              <span className="truncate">{opt.nativeName}</span>
              <DropdownMenuShortcut>
                {opt.code === locale ? (
                  <Check className="size-3.5 text-foreground" />
                ) : (
                  <span className="font-mono text-[10px] uppercase opacity-60">{opt.shortLabel}</span>
                )}
              </DropdownMenuShortcut>
            </DropdownMenuItem>
          )}
        </MenuChoices>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
