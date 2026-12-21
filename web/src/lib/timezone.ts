import { createContext, useContext } from 'react';

export const ProjectTimezone = createContext('UTC');

export function useProjectTimezone() {
  return useContext(ProjectTimezone);
}

export function browserTimezone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export { projectDate, bucketLabels } from './date-range.ts';

export function projectTime(ms: number, timeZone: string) {
  return new Date(ms).toLocaleTimeString('en-GB', { timeZone });
}
