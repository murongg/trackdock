import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { trackdockApi, type ClientDto, type SecurityPolicy } from '@/lib/api';
import { useT } from '@/lib/app-i18n';
import { parseOrigins } from '@/lib/cors';
import { listValues, localTime } from '@/lib/security';
import { toast } from '@/components/motion/animated-toast-stack';
import { Button } from '@/components/motion/button/base';
import { Card, CardHeader, CardTitle, CardContent, CardDescription } from '@/components/motion/card';
import { Input } from '@/components/motion/input';
import { Switch } from '@/components/motion/switch';

export function SecuritySettings({ cid }: { cid: string }) {
  const t = useT();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<{ version: number; policy: SecurityPolicy } | null>(null);
  const { data, error, refetch } = useQuery({
    queryKey: ['project-security', cid],
    queryFn: () => trackdockApi.security(cid),
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  if (error) return <Button variant="outline" onClick={() => void refetch()}>{error.message} · {t('common.retry')}</Button>;
  const policy = saved?.policy ?? data;
  if (!policy) return <p>{t('common.loading')}</p>;

  return (
    <form key={saved?.version ?? 0} className="space-y-4" onSubmit={async (e) => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      const list = (name: string) => listValues(String(form.get(name) ?? ''));
      const limits = (scope: string) => ({
        requests: Number(form.get(`${scope}.requests`)),
        events: Number(form.get(`${scope}.events`)),
      });
      setSaving(true);
      try {
        const updated = await trackdockApi.saveSecurity(cid, {
          domains: list('domains'), excluded_ips: list('excluded_ips'), sensitive_fields: list('sensitive_fields'),
          project: limits('project'), ip: limits('ip'), key: limits('key'),
        });
        // Re-seed uncontrolled inputs with the server-normalized policy (lowercased hosts, canonical CIDRs).
        setSaved((prev) => ({ version: (prev?.version ?? 0) + 1, policy: updated }));
        toast.success(t('common.saved'));
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t('common.error'));
      } finally {
        setSaving(false);
      }
    }}>
      <Card size="compact">
        <CardHeader>
          <CardTitle className="text-sm">{t('security.title')}</CardTitle>
          <CardDescription>{t('security.hint')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {(['domains', 'excluded_ips', 'sensitive_fields'] as const).map((name) => (
            <Input key={name} label={t(`security.${name}`)} name={name} defaultValue={policy[name].join(', ')}
              disabled={saving} spellCheck={false} placeholder={{
                domains: 'app.example.test, shop.example.test', excluded_ips: '192.0.2.10, 2001:db8::/48',
                sensitive_fields: 'password, token, card_number',
              }[name]} />
          ))}
        </CardContent>
      </Card>
      <Card size="compact">
        <CardHeader>
          <CardTitle className="text-sm">{t('security.limits')}</CardTitle>
          <CardDescription>{t('security.limitHint')}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-3">
          {(['project', 'ip', 'key'] as const).map((scope) => (
            <fieldset key={scope} className="grid min-w-0 grid-cols-2 gap-2" disabled={saving}>
              <legend className="mb-2 text-sm font-medium">{t(`security.${scope}`)}</legend>
              {(['requests', 'events'] as const).map((metric) => (
                <Input key={metric} type="number" required min={0} max={4294967295} step={1}
                  name={`${scope}.${metric}`} label={t(`security.${metric}`)} defaultValue={String(policy[scope][metric])} />
              ))}
            </fieldset>
          ))}
        </CardContent>
      </Card>
      <Button type="submit" size="sm" disabled={saving}>{t(saving ? 'common.saving' : 'common.save')}</Button>
    </form>
  );
}

export function ClientSettings({ cid, client, onRefresh, onRotate }: {
  cid: string;
  client: ClientDto;
  onRefresh: (rotatedActive: boolean) => Promise<void>;
  onRotate: (result: Awaited<ReturnType<typeof trackdockApi.rotateClient>>) => void;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [disabled, setDisabled] = useState(client.disabled);
  const [expires, setExpires] = useState(localTime(client.expires_at));
  const [cors, setCors] = useState(client.cors_origins.join(', '));
  const origins = parseOrigins(cors);
  const active = cid === client.client_id;

  async function submit(rotate: boolean) {
    if (rotate && !window.confirm(t('security.rotateHint'))) return;
    setBusy(true);
    try {
      if (rotate) {
        onRotate(await trackdockApi.rotateClient(cid, client.id));
      } else {
        if (!origins) return;
        await trackdockApi.updateClient(cid, client.id, {
          disabled, cors_origins: origins, expires_at: expires ? new Date(expires).getTime() : null,
        });
        toast.success(t('common.saved'));
      }
      setEditing(false);
      await onRefresh(rotate && active);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('common.error'));
    } finally {
      setBusy(false);
    }
  }

  if (!editing) return (
    <div className="flex gap-2">
      <Button size="sm" variant="outline" disabled={busy} onClick={() => {
        setDisabled(client.disabled);
        setExpires(localTime(client.expires_at));
        setCors(client.cors_origins.join(', '));
        setEditing(true);
      }}>{t('common.edit')}</Button>
      {(!active || client.mode === 'write') && <Button size="sm" variant="outline" disabled={busy} onClick={() => void submit(true)}>{t('security.rotate')}</Button>}
    </div>
  );
  return (
    <form className="w-full space-y-3 border-t pt-3" onSubmit={(e) => { e.preventDefault(); void submit(false); }}>
      <Input label={t('settings.corsOrigins')} value={cors} onChange={setCors} disabled={busy}
        error={!origins && t('settings.corsInvalid')} />
      <p className="text-muted-foreground">{t('settings.corsKeyHint')}</p>
      {active ? <p>{t('security.active')}</p> : (
        <div className="flex flex-wrap items-center gap-4">
          <Input label={t('security.expiry')} type="datetime-local" step={1} value={expires} onChange={setExpires} disabled={busy} />
          <Switch label={t('security.disabled')} checked={disabled} onCheckedChange={setDisabled} disabled={busy} />
        </div>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy || !origins}>{t('common.save')}</Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setEditing(false)}>{t('common.cancel')}</Button>
      </div>
    </form>
  );
}
