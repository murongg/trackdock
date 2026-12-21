import { Search } from 'lucide-react';
import { useState, type ComponentProps, type ReactNode } from 'react';
import { Input } from '@/components/motion/input';
import { useT } from '@/lib/app-i18n';
import { DROPDOWN_SEARCH_THRESHOLD, filterDropdown } from '@/lib/dropdown-search';

export function useDropdownSearch(count: number) {
  const [query, setQuery] = useState('');
  const searchable = count >= DROPDOWN_SEARCH_THRESHOLD;
  if (!searchable && query) setQuery('');
  return { searchable, query, setQuery };
}

export function DropdownSearch({
  empty,
  sticky = true,
  ...props
}: ComponentProps<typeof Input> & { empty: boolean; sticky?: boolean }) {
  const t = useT();
  return (
    <div
      className={
        sticky
          ? 'sticky -top-2 z-10 -mt-2 shrink-0 bg-background pt-2 pb-1.5'
          : 'shrink-0 bg-background px-2 pt-2 pb-1.5'
      }
    >
      <Input
        type="search"
        autoComplete="off"
        aria-label={t('common.search')}
        placeholder={t('common.search')}
        leftIcon={<Search />}
        {...props}
      />
      {empty && (
        <div role="status" className="px-2 pt-2 text-center text-xs text-muted-foreground">
          {t('common.noMatches')}
        </div>
      )}
    </div>
  );
}

export function MenuChoices<T>({
  items, fields, children,
}: {
  items: readonly T[];
  fields: (item: T) => string[];
  children: (item: T) => ReactNode;
}) {
  const { searchable, query, setQuery } = useDropdownSearch(items.length);
  const results = filterDropdown(items, query, fields);

  return (
    <>
      {searchable && <DropdownSearch value={query} onChange={setQuery} empty={!results.length} />}
      {results.map(children)}
    </>
  );
}
