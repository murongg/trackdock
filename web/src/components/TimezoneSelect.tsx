import { useMemo } from 'react';
import { BeSelect } from '@/components/openpanel-layout';
import { useT } from '@/lib/app-i18n';

export function TimezoneSelect({ value, onChange, disabled }: {
  value: string;
  onChange: (zone: string) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const options = useMemo(() => {
    // Browsers may report an alias (e.g. Asia/Calcutta) absent from the canonical list.
    const zones = new Set(['UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? []), value]);
    return Array.from(zones, zone => ({ value: zone, label: zone }));
  }, [value]);

  return (
    <div role="group" aria-label={t('settings.timezone')}>
      <div className="mb-1 text-muted-foreground">{t('settings.timezone')}</div>
      <BeSelect value={value} onValueChange={onChange} options={options} disabled={disabled} />
    </div>
  );
}
