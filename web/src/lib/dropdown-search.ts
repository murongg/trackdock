export const DROPDOWN_SEARCH_THRESHOLD = 6;

export function filterDropdown<T>(items: readonly T[], query: string, fields: (item: T) => string[]) {
  const term = query.trim().toLowerCase();
  if (!term) return items;
  return items.filter((item) => fields(item).some((field) => field.toLowerCase().includes(term)));
}
