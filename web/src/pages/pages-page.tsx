import { useCallback, useEffect, useMemo, useState } from 'react';
import { Layers, Search } from 'lucide-react';
import { BarChart } from '@/components/charts/bar-chart';
import { toast } from '@/components/motion/animated-toast-stack';
import { Input } from '@/components/motion/input';
import { Table } from '@/components/motion/table';
import type { TableColumn } from '@/components/motion/table/types';
import { OpWidget, OpWidgetBody, OpWidgetHead } from '@/components/openpanel-layout';
import { buildDateRange, trackdockApi, type TimeRangeKey } from '@/lib/api';
import { useT } from '@/lib/app-i18n';

interface PageStatRow {
  path: string;
  views: number;
  entries: number;
  exits: number;
  sharePct: number;
}

export function PagesPage({
  clientId,
  range,
  refreshTick,
}: {
  clientId: string;
  range: TimeRangeKey;
  refreshTick: number;
}) {
  const t = useT();
  const [search, setSearch] = useState('');
  const [rows, setRows] = useState<PageStatRow[]>([]);

  const loadPages = useCallback(async () => {
    if (!clientId) return;
    try {
      const dateRange = buildDateRange(range);
      const [topRes, entryRes, exitRes] = await Promise.all([
        trackdockApi.queryBreakdown(clientId, {
          range: dateRange,
          event_name: 'screen_view',
          dimension: { kind: 'column', name: 'path' },
          agg: 'count',
          limit: 50,
        }),
        trackdockApi.querySessionBreakdown(clientId, dateRange, 'entry_path', 50),
        trackdockApi.querySessionBreakdown(clientId, dateRange, 'exit_path', 50),
      ]);

      const entryMap = new Map(entryRes.rows.map((r) => [r.key, Math.round(r.value)]));
      const exitMap = new Map(exitRes.rows.map((r) => [r.key, Math.round(r.value)]));
      const totalViews = topRes.rows.reduce((a, b) => a + b.value, 0) || 1;

      setRows(
        topRes.rows.map((r) => ({
          path: r.key,
          views: Math.round(r.value),
          entries: entryMap.get(r.key) ?? 0,
          exits: exitMap.get(r.key) ?? 0,
          sharePct: Number(((r.value / totalViews) * 100).toFixed(1)),
        })),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load pages breakdown');
    }
  }, [clientId, range]);

  useEffect(() => {
    void loadPages();
  }, [loadPages, refreshTick]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? rows.filter((r) => r.path.toLowerCase().includes(q)) : rows;
  }, [rows, search]);

  const columns: TableColumn<PageStatRow>[] = [
    {
      key: 'path',
      header: t('pages.col.path'),
      sortable: true,
      cell: (r) => <span className="font-mono text-xs font-medium">{r.path}</span>,
    },
    {
      key: 'views',
      header: t('pages.col.views'),
      align: 'right',
      sortable: true,
      cell: (r) => <span className="font-mono text-xs tabular-nums">{r.views.toLocaleString()}</span>,
    },
    {
      key: 'entries',
      header: t('pages.col.entries'),
      align: 'right',
      sortable: true,
      cell: (r) => <span className="font-mono text-xs tabular-nums">{r.entries.toLocaleString()}</span>,
    },
    {
      key: 'exits',
      header: t('pages.col.exits'),
      align: 'right',
      sortable: true,
      cell: (r) => <span className="font-mono text-xs tabular-nums">{r.exits.toLocaleString()}</span>,
    },
    {
      key: 'sharePct',
      header: t('pages.col.share'),
      align: 'right',
      sortable: true,
      cell: (r) => (
        <span className="font-mono text-xs text-muted-foreground tabular-nums">{r.sharePct}%</span>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <OpWidget>
        <OpWidgetHead
          title={t('pages.topDistribution')}
          icon={<Layers className="size-3.5" />}
          subtitle={t('pages.subtitle', { range })}
        />
        <OpWidgetBody>
          {rows.length > 0 ? (
            <BarChart
              series={[
                {
                  id: 'views',
                  name: t('common.pageviews'),
                  color: '#3b82f6',
                  values: rows.slice(0, 10).map((r) => r.views),
                },
              ]}
              categories={rows.slice(0, 10).map((r) => r.path)}
              label={t('pages.topDistribution')}
              formatValue={(v) => Math.round(v).toLocaleString()}
            />
          ) : (
            <div className="py-10 text-center text-xs text-muted-foreground">{t('pages.noViews')}</div>
          )}
        </OpWidgetBody>
      </OpWidget>

      <OpWidget>
        <OpWidgetHead
          title={t('pages.allPages', { count: filtered.length })}
          actions={
            <div className="w-56">
              <Input
                value={search}
                onChange={setSearch}
                placeholder={t('pages.searchPlaceholder')}
                leftIcon={<Search className="size-3 text-muted-foreground" />}
              />
            </div>
          }
        />
        <OpWidgetBody>
          <Table
            data={filtered}
            columns={columns}
            getRowId={(r) => r.path}
            height={380}
            rowHeight={40}
          />
        </OpWidgetBody>
      </OpWidget>
    </div>
  );
}
