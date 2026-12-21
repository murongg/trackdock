import { createContext, useContext } from 'react';

export const ProjectTimezone = createContext('UTC');

export function useProjectTimezone() {
  return useContext(ProjectTimezone);
}

export function browserTimezone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function projectDate(ms: number, timeZone: string) {
  return new Date(ms).toLocaleDateString('sv-SE', { timeZone });
}

export function projectTime(ms: number, timeZone: string) {
  return new Date(ms).toLocaleTimeString('en-GB', { timeZone });
}

export function bucketLabels(points: { bucket_ms: number }[], bucket: string, timeZone: string) {
  const formatter = new Intl.DateTimeFormat('en-US', bucket === 'hour' || bucket === 'minute'
    ? { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
    : { timeZone, month: 'numeric', day: 'numeric' });
  return points.map(p => formatter.format(p.bucket_ms));
}
