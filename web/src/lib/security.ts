import type { ClientDto } from './api';

export function listValues(value: string) {
  return [...new Set(value.split(/[,，]/).map((item) => item.trim()).filter(Boolean))];
}

export function localTime(ms: number | null) {
  if (ms === null) return '';
  const date = new Date(ms);
  return new Date(ms - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}

export function paymentWebhookClientId(clients: ClientDto[]) {
  const now = Date.now();
  const active = clients.filter((c) => !c.disabled && (c.expires_at == null || c.expires_at > now));
  // Legacy projects may have only a Root client. Read cannot accept signed payments.
  return active.find((c) => c.mode === 'write')?.client_id
    ?? active.find((c) => c.mode === 'root')?.client_id
    ?? null;
}
