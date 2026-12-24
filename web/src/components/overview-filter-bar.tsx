import { useProjectTimezone } from '@/lib/timezone';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Check,
  Compass,
  DollarSign,
  FileText,
  Globe,
  Laptop,
  Loader2,
  Plus,
  Search,
  Sparkles,
  Tag,
  X,
} from 'lucide-react';
import { Button } from '@/components/motion/button/base';
import {
  buildDateRange,
  toFieldRef,
  trackdockApi,
  type BreakdownRowDto,
  type ProjectType,
  type TimeRangeKey,
} from '@/lib/api';
import { useT } from '@/lib/app-i18n';
import {
  getProjectProfile,
  isFilterFieldAllowed,
} from '@/lib/project-type-profile';
import {
  createFilterId,
  invertFilterOp,
  isMultiValueFilterOp,
  isNegativeFilterOp,
  isValuelessFilterOp,
  isValidCustomPropKey,
  upsertFilterRule,
  type OverviewFilterOp,
  type OverviewFilterRule,
} from '@/lib/overview-filters';
import { cn } from '@/lib/utils';
import type { AppDictionary } from '@/locales/en';

type MessageKey = keyof AppDictionary;

interface FilterFieldMeta {
  key: string;
  labelKey: MessageKey;
  group: 'traffic' | 'content' | 'geo' | 'tech' | 'userRevenue' | 'custom';
  numeric?: boolean;
  suggestable?: boolean;
}

const CUSTOM_PROP_SENTINEL = '__custom_prop__';

const FILTER_FIELDS: FilterFieldMeta[] = [
  // Traffic & Attribution
  { key: 'channel', labelKey: 'overview.filter.field.channel', group: 'traffic', suggestable: true },
  { key: 'ai_engine', labelKey: 'overview.filter.field.aiEngine', group: 'traffic', suggestable: true },
  { key: 'referrer', labelKey: 'overview.filter.field.referrer', group: 'traffic', suggestable: true },
  { key: 'utm_source', labelKey: 'overview.filter.field.utmSource', group: 'traffic', suggestable: true },
  { key: 'utm_medium', labelKey: 'overview.filter.field.utmMedium', group: 'traffic', suggestable: true },
  { key: 'utm_campaign', labelKey: 'overview.filter.field.utmCampaign', group: 'traffic', suggestable: true },
  { key: 'props.utm_term', labelKey: 'overview.filter.field.utmTerm', group: 'traffic', suggestable: true },
  { key: 'props.utm_content', labelKey: 'overview.filter.field.utmContent', group: 'traffic', suggestable: true },
  // Pages & Events
  { key: 'path', labelKey: 'overview.filter.field.path', group: 'content', suggestable: true },
  { key: 'origin', labelKey: 'overview.filter.field.origin', group: 'content', suggestable: true },
  { key: 'name', labelKey: 'overview.filter.field.eventName', group: 'content', suggestable: true },
  { key: 'source', labelKey: 'overview.filter.field.source', group: 'content', suggestable: true },
  // Geography
  { key: 'country', labelKey: 'overview.filter.field.country', group: 'geo', suggestable: true },
  { key: 'region', labelKey: 'overview.filter.field.region', group: 'geo', suggestable: true },
  { key: 'city', labelKey: 'overview.filter.field.city', group: 'geo', suggestable: true },
  { key: 'network_provider', labelKey: 'network.provider', group: 'geo', suggestable: true },
  { key: 'asn', labelKey: 'network.asn', group: 'geo', suggestable: true },
  // Technology
  { key: 'device', labelKey: 'overview.filter.field.device', group: 'tech', suggestable: true },
  { key: 'browser', labelKey: 'overview.filter.field.browser', group: 'tech', suggestable: true },
  { key: 'props.browser_version', labelKey: 'overview.filter.field.browserVersion', group: 'tech', suggestable: true },
  { key: 'os', labelKey: 'overview.filter.field.os', group: 'tech', suggestable: true },
  { key: 'props.os_version', labelKey: 'overview.filter.field.osVersion', group: 'tech', suggestable: true },
  { key: 'props.device_brand', labelKey: 'overview.filter.field.deviceBrand', group: 'tech', suggestable: true },
  { key: 'props.device_model', labelKey: 'overview.filter.field.deviceModel', group: 'tech', suggestable: true },
  { key: 'props.app_version', labelKey: 'overview.filter.field.appVersion', group: 'tech', suggestable: true },
  { key: 'props.build_number', labelKey: 'overview.filter.field.buildNumber', group: 'tech', suggestable: true },
  // Users & Revenue
  { key: 'profile_id', labelKey: 'overview.filter.field.profileId', group: 'userRevenue', suggestable: true },
  { key: 'currency', labelKey: 'overview.filter.field.currency', group: 'userRevenue', suggestable: true },
  { key: 'revenue', labelKey: 'overview.filter.field.revenue', group: 'userRevenue', numeric: true, suggestable: false },
  // Custom Properties
  { key: 'props.plan', labelKey: 'overview.filter.field.plan', group: 'custom', suggestable: true },
  { key: CUSTOM_PROP_SENTINEL, labelKey: 'overview.filter.field.customProp', group: 'custom', suggestable: true },
];

const GROUP_ORDER: Array<{
  id: FilterFieldMeta['group'];
  labelKey: MessageKey;
  icon: ReactNode;
}> = [
  { id: 'traffic', labelKey: 'overview.filter.group.traffic', icon: <Compass className="size-3" /> },
  { id: 'content', labelKey: 'overview.filter.group.content', icon: <FileText className="size-3" /> },
  { id: 'geo', labelKey: 'overview.filter.group.geo', icon: <Globe className="size-3" /> },
  { id: 'tech', labelKey: 'overview.filter.group.tech', icon: <Laptop className="size-3" /> },
  { id: 'userRevenue', labelKey: 'overview.filter.group.userRevenue', icon: <DollarSign className="size-3" /> },
  { id: 'custom', labelKey: 'overview.filter.group.custom', icon: <Tag className="size-3" /> },
];

const TEXT_OPS: OverviewFilterOp[] = [
  'eq',
  'neq',
  'in',
  'not_in',
  'contains',
  'not_contains',
  'starts_with',
  'is_set',
  'is_not_set',
];

const NUMERIC_OPS: OverviewFilterOp[] = ['eq', 'gt', 'gte', 'lt', 'lte', 'is_set'];

interface QuickPreset {
  id: string;
  labelKey: MessageKey;
  dimension: string;
  op: OverviewFilterOp;
  values: string[];
  accent?: string;
}

const QUICK_PRESETS: QuickPreset[] = [
  { id: 'ai', labelKey: 'overview.filter.preset.aiTraffic', dimension: 'channel', op: 'eq', values: ['ai_search'], accent: 'text-indigo-400' },
  { id: 'organic', labelKey: 'overview.filter.preset.organicSearch', dimension: 'channel', op: 'eq', values: ['organic_search'] },
  { id: 'mobile', labelKey: 'overview.filter.preset.mobile', dimension: 'device', op: 'eq', values: ['mobile'] },
  { id: 'desktop', labelKey: 'overview.filter.preset.desktop', dimension: 'device', op: 'eq', values: ['desktop'] },
  { id: 'ios', labelKey: 'overview.filter.preset.ios', dimension: 'os', op: 'eq', values: ['iOS'] },
  { id: 'android', labelKey: 'overview.filter.preset.android', dimension: 'os', op: 'eq', values: ['Android'] },
  { id: 'server_source', labelKey: 'overview.filter.preset.serverSource', dimension: 'source', op: 'eq', values: ['server'] },
  { id: 'webhook_source', labelKey: 'overview.filter.preset.webhookSource', dimension: 'source', op: 'eq', values: ['webhook'] },
  { id: 'has_path', labelKey: 'overview.filter.preset.hasPath', dimension: 'path', op: 'is_set', values: [] },
  { id: 'utm', labelKey: 'overview.filter.preset.hasUtm', dimension: 'utm_source', op: 'is_set', values: [] },
  { id: 'revenue', labelKey: 'overview.filter.preset.revenueEvents', dimension: 'name', op: 'eq', values: ['$revenue'], accent: 'text-emerald-400' },
  { id: 'non_direct', labelKey: 'overview.filter.preset.excludeDirect', dimension: 'referrer', op: 'is_set', values: [] },
];

export function formatFilterOpLabel(op: OverviewFilterOp, t: ReturnType<typeof useT>): string {
  switch (op) {
    case 'eq': return t('overview.filter.op.eq');
    case 'neq': return t('overview.filter.op.neq');
    case 'in': return t('overview.filter.op.in');
    case 'not_in': return t('overview.filter.op.notIn');
    case 'contains': return t('overview.filter.op.contains');
    case 'not_contains': return t('overview.filter.op.notContains');
    case 'starts_with': return t('overview.filter.op.startsWith');
    case 'is_set': return t('overview.filter.op.isSet');
    case 'is_not_set': return t('overview.filter.op.isNotSet');
    case 'gt': return t('overview.filter.op.gt');
    case 'gte': return t('overview.filter.op.gte');
    case 'lt': return t('overview.filter.op.lt');
    case 'lte': return t('overview.filter.op.lte');
  }
}

export function formatFilterFieldLabel(
  dimension: string,
  t: ReturnType<typeof useT>,
  projectType?: ProjectType,
): string {
  if (dimension === 'session.source') return t('overview.col.referrer');
  dimension = dimension.replace(/^session\./, '');
  if (dimension === 'path') {
    if (projectType === 'app') return t('overview.filter.field.screen');
    if (projectType === 'backend') return t('overview.filter.field.endpoint');
  }
  const found = FILTER_FIELDS.find((f) => f.key === dimension);
  if (found) return t(found.labelKey);
  return dimension;
}

interface OverviewFilterPanelProps {
  clientId: string;
  projectType?: ProjectType;
  range: TimeRangeKey;
  filters: OverviewFilterRule[];
  editingRule: OverviewFilterRule | null;
  onChangeFilters: (next: OverviewFilterRule[]) => void;
  onClose: () => void;
}

export function OverviewFilterPanel({
  clientId,
  projectType = 'web',
  range,
  filters,
  editingRule,
  onChangeFilters,
  onClose,
}: OverviewFilterPanelProps) {
  const t = useT();
  const timezone = useProjectTimezone();
  const profile = useMemo(() => getProjectProfile(projectType), [projectType]);

  const initialIsCustom = Boolean(
    editingRule &&
      editingRule.dimension.startsWith('props.') &&
      !FILTER_FIELDS.some((f) => f.key === editingRule.dimension),
  );

  const defaultField = projectType === 'web' ? 'session.channel' : profile.filters.defaultFieldKey;
  const [fieldSearch, setFieldSearch] = useState('');
  const [selectedFieldKey, setSelectedFieldKey] = useState<string>(
    editingRule
      ? initialIsCustom
        ? CUSTOM_PROP_SENTINEL
        : editingRule.dimension
      : defaultField,
  );
  const [customPropKey, setCustomPropKey] = useState<string>(
    initialIsCustom && editingRule ? editingRule.dimension.slice('props.'.length) : '',
  );
  const [op, setOp] = useState<OverviewFilterOp>(editingRule?.op ?? 'eq');
  const [valueInput, setValueInput] = useState<string>(
    editingRule && !isMultiValueFilterOp(editingRule.op) ? (editingRule.values[0] ?? '') : '',
  );
  const [selectedValues, setSelectedValues] = useState<string[]>(
    editingRule && isMultiValueFilterOp(editingRule.op) ? editingRule.values : [],
  );
  const [suggestions, setSuggestions] = useState<BreakdownRowDto[]>([]);
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);

  // Sync draft state whenever user clicks a different chip to edit.
  useEffect(() => {
    if (!editingRule) return;
    const isCustom =
      editingRule.dimension.startsWith('props.') &&
      !FILTER_FIELDS.some((f) => f.key === editingRule.dimension);
    setSelectedFieldKey(isCustom ? CUSTOM_PROP_SENTINEL : editingRule.dimension);
    setCustomPropKey(isCustom ? editingRule.dimension.slice('props.'.length) : '');
    setOp(editingRule.op);
    if (isMultiValueFilterOp(editingRule.op)) {
      setSelectedValues(editingRule.values);
      setValueInput('');
    } else {
      setSelectedValues([]);
      setValueInput(editingRule.values[0] ?? '');
    }
  }, [editingRule]);

  // Keep selected dimension valid when switching project types (e.g. Web -> Backend).
  useEffect(() => {
    if (editingRule) return;
    if (
      selectedFieldKey !== CUSTOM_PROP_SENTINEL &&
      !isFilterFieldAllowed(projectType, selectedFieldKey)
    ) {
      setSelectedFieldKey(defaultField);
      setValueInput('');
      setSelectedValues([]);
    }
  }, [projectType, defaultField, selectedFieldKey, editingRule]);

  const activeFieldMeta = useMemo(
    () => FILTER_FIELDS.find((f) => f.key === selectedFieldKey.replace(/^session\./, '')) ?? FILTER_FIELDS[0],
    [selectedFieldKey],
  );

  const effectiveDimension = useMemo(() => {
    if (selectedFieldKey === CUSTOM_PROP_SENTINEL) {
      const clean = customPropKey.trim();
      return isValidCustomPropKey(clean) ? `props.${clean}` : '';
    }
    return selectedFieldKey;
  }, [selectedFieldKey, customPropKey]);

  const availableOps = activeFieldMeta.numeric ? NUMERIC_OPS : TEXT_OPS;

  // Keep operator valid when switching between numeric (`revenue`) and text dimensions.
  useEffect(() => {
    if (!availableOps.includes(op)) {
      setOp('eq');
    }
  }, [availableOps, op]);

  // Fetch live top values from ClickHouse / PG / SQLite for the selected dimension & range.
  useEffect(() => {
    if (!clientId || !effectiveDimension || !activeFieldMeta.suggestable || isValuelessFilterOp(op)) {
      setSuggestions([]);
      setLoadingSuggestions(false);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoadingSuggestions(true);
      try {
        const res = await trackdockApi.queryBreakdown(
          clientId,
          {
            range: buildDateRange(range, Date.now(), timezone),
            dimension: toFieldRef(effectiveDimension),
            event_name: effectiveDimension.startsWith('session.') ? 'screen_view' : null,
            agg: 'count',
            limit: 24,
          },
          controller.signal,
        );
        if (!controller.signal.aborted) {
          setSuggestions(
            res.rows.filter((r) => r.key && r.key !== '(none)' && r.key !== '(direct)'),
          );
        }
      } catch {
        if (!controller.signal.aborted) setSuggestions([]);
      } finally {
        if (!controller.signal.aborted) setLoadingSuggestions(false);
      }
    }, selectedFieldKey === CUSTOM_PROP_SENTINEL ? 280 : 40);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [timezone, clientId, range, effectiveDimension, activeFieldMeta.suggestable, op, selectedFieldKey]);

  const visiblePresets = useMemo(
    () =>
      profile.filters.presetIds
        .map((id) => QUICK_PRESETS.find((p) => p.id === id))
        .filter((p): p is QuickPreset => Boolean(p))
        .map((p) => {
          if (projectType !== 'web') return p;
          if (p.id === 'non_direct') return { ...p, dimension: 'session.source' };
          if (p.dimension === 'channel' || p.dimension === 'utm_source') {
            return { ...p, dimension: `session.${p.dimension}` };
          }
          return p;
        }),
    [profile.filters.presetIds, projectType],
  );

  const filteredGroups = useMemo(() => {
    const q = fieldSearch.trim().toLowerCase();
    return GROUP_ORDER.filter((g) => profile.filters.allowedGroups.includes(g.id))
      .map((g) => {
        const items = FILTER_FIELDS.filter((f) => {
          if (f.group !== g.id) return false;
          if (f.key !== CUSTOM_PROP_SENTINEL && !isFilterFieldAllowed(projectType, f.key)) {
            return false;
          }
          if (!q) return true;
          return (
            formatFilterFieldLabel(f.key, t, projectType).toLowerCase().includes(q) ||
            f.key.toLowerCase().includes(q)
          );
        });
        return { ...g, items };
      })
      .filter((g) => g.items.length > 0);
  }, [fieldSearch, t, projectType, profile.filters.allowedGroups]);

  const filteredSuggestions = useMemo(() => {
    const q = valueInput.trim().toLowerCase();
    if (!q) return suggestions;
    return suggestions.filter((s) => s.key.toLowerCase().includes(q));
  }, [suggestions, valueInput]);

  const isMulti = isMultiValueFilterOp(op);
  const isValueless = isValuelessFilterOp(op);

  const canApply = useMemo(() => {
    if (!effectiveDimension) return false;
    if (isValueless) return true;
    if (isMulti) {
      return selectedValues.length > 0 || Boolean(valueInput.trim());
    }
    const raw = valueInput.trim();
    if (!raw) return false;
    if (activeFieldMeta.numeric) return Number.isFinite(Number(raw));
    return true;
  }, [effectiveDimension, isValueless, isMulti, selectedValues, valueInput, activeFieldMeta.numeric]);

  const commitRule = (overrideValues?: string[]) => {
    if (!effectiveDimension) return;
    let finalValues: string[] = [];
    if (!isValueless) {
      if (overrideValues) {
        finalValues = overrideValues;
      } else if (isMulti) {
        const extra = valueInput.trim();
        finalValues = Array.from(
          new Set([...selectedValues, ...(extra ? [extra] : [])]),
        );
      } else {
        finalValues = [valueInput.trim()];
      }
      if (finalValues.length === 0 || !finalValues[0]) return;
      if (activeFieldMeta.numeric && !Number.isFinite(Number(finalValues[0]))) return;
    }

    const nextRule: OverviewFilterRule = {
      id: editingRule?.id ?? createFilterId(),
      dimension: effectiveDimension,
      op,
      values: finalValues,
    };
    onChangeFilters(upsertFilterRule(filters, nextRule));
    onClose();
  };

  const togglePreset = (preset: QuickPreset) => {
    const existing = filters.find(
      (f) =>
        f.dimension === preset.dimension &&
        f.op === preset.op &&
        f.values.join('\u0001') === preset.values.join('\u0001'),
    );
    if (existing) {
      onChangeFilters(filters.filter((f) => f.id !== existing.id));
    } else {
      onChangeFilters(
        upsertFilterRule(filters, {
          id: createFilterId(),
          dimension: preset.dimension,
          op: preset.op,
          values: preset.values,
        }),
      );
    }
  };

  const isPresetActive = (preset: QuickPreset) =>
    filters.some(
      (f) =>
        f.dimension === preset.dimension &&
        f.op === preset.op &&
        f.values.join('\u0001') === preset.values.join('\u0001'),
    );

  const toggleMultiValue = (val: string) => {
    setSelectedValues((prev) =>
      prev.includes(val) ? prev.filter((v) => v !== val) : [...prev, val],
    );
  };

  return (
    <div className="mt-3 overflow-hidden rounded-2xl border border-border/80 bg-card shadow-lg">
      {/* Top Quick Presets Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/75 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 pr-1 text-[11px] font-medium text-muted-foreground">
            <Sparkles className="size-3 text-blue-400" />
            {t('overview.filter.quickPresets')}
          </span>
          {visiblePresets.map((preset) => {
            const active = isPresetActive(preset);
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => togglePreset(preset)}
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors',
                  active
                    ? 'border-blue-500/50 bg-blue-500/15 text-blue-400'
                    : 'border-border/80 bg-muted/20 text-muted-foreground hover:border-border-strong hover:text-foreground',
                )}
              >
                {active && <Check className="size-2.5" />}
                <span className={active ? undefined : preset.accent}>{t(preset.labelKey)}</span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={onClose}
          className="inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
          aria-label="Close"
        >
          <X className="size-3.5" />
        </button>
      </div>

      {/* Main Two-Pane Rule Builder */}
      <div className="grid divide-y divide-border/75 md:grid-cols-[240px_1fr] md:divide-x md:divide-y-0">
        {/* Left Pane: Searchable Grouped Dimensions */}
        <div className="flex flex-col">
          <div className="relative border-b border-border/70 px-3 py-2">
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              value={fieldSearch}
              onChange={(e) => setFieldSearch(e.target.value)}
              placeholder={t('overview.filter.searchFields')}
              className="w-full bg-transparent pl-6 text-xs text-foreground placeholder:text-muted-foreground/70 focus:outline-none"
            />
          </div>
          <div className="max-h-72 space-y-2.5 overflow-y-auto p-2">
            {filteredGroups.map((group) => (
              <div key={group.id}>
                <div className="mb-1 flex items-center gap-1.5 px-2 text-[10px] font-semibold tracking-wider text-muted-foreground/80 uppercase">
                  {group.icon}
                  <span>{t(group.labelKey)}</span>
                </div>
                <div className="space-y-0.5">
                  {group.items.map((field) => {
                    const fieldKey = projectType === 'web' && field.group === 'traffic' && !field.key.startsWith('props.')
                      ? `session.${field.key}`
                      : field.key;
                    const active = selectedFieldKey === fieldKey || selectedFieldKey === field.key;
                    return (
                      <button
                        key={field.key}
                        type="button"
                        onClick={() => {
                          setSelectedFieldKey(fieldKey);
                          setValueInput('');
                          setSelectedValues([]);
                        }}
                        className={cn(
                          'flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors',
                          active
                            ? 'bg-blue-500/15 font-medium text-blue-400'
                            : 'text-foreground/85 hover:bg-muted/50 hover:text-foreground',
                        )}
                      >
                        <span className="truncate">{formatFilterFieldLabel(field.key, t, projectType)}</span>
                        {field.key !== CUSTOM_PROP_SENTINEL && (
                          <span className="shrink-0 font-mono text-[10px] text-muted-foreground/70">
                            {field.key.replace(/^props\./, '')}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Right Pane: Operator Strip + Custom Key / Value Input + Live Suggestions */}
        <div className="flex flex-col justify-between p-3.5">
          <div className="space-y-3">
            {/* Custom Property Key Input when CUSTOM_PROP_SENTINEL is selected */}
            {selectedFieldKey === CUSTOM_PROP_SENTINEL && (
              <div className="space-y-1">
                <div className="flex items-center overflow-hidden rounded-xl border border-border/80 bg-background/60 focus-within:border-blue-500/60">
                  <span className="border-r border-border/70 bg-muted/30 px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
                    props.
                  </span>
                  <input
                    type="text"
                    value={customPropKey}
                    onChange={(e) => setCustomPropKey(e.target.value)}
                    placeholder={t('overview.filter.customPropPlaceholder')}
                    className="w-full bg-transparent px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/70 focus:outline-none"
                  />
                </div>
                <p className="text-[11px] text-muted-foreground/80">
                  {t('overview.filter.customPropHint')}
                </p>
              </div>
            )}

            {/* Operator Pill Strip */}
            <div className="flex flex-wrap items-center gap-1.5">
              {availableOps.map((candidate) => {
                const active = op === candidate;
                const negative = isNegativeFilterOp(candidate);
                return (
                  <button
                    key={candidate}
                    type="button"
                    onClick={() => {
                      const prevMulti = isMultiValueFilterOp(op);
                      const nextMulti = isMultiValueFilterOp(candidate);
                      if (!prevMulti && nextMulti && valueInput.trim()) {
                        setSelectedValues([valueInput.trim()]);
                        setValueInput('');
                      } else if (prevMulti && !nextMulti && selectedValues.length > 0) {
                        setValueInput(selectedValues[0]);
                        setSelectedValues([]);
                      }
                      setOp(candidate);
                    }}
                    className={cn(
                      'cursor-pointer rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors',
                      active
                        ? negative
                          ? 'border-rose-500/50 bg-rose-500/15 text-rose-400'
                          : 'border-blue-500/50 bg-blue-500/15 text-blue-400'
                        : 'border-border/80 bg-muted/20 text-muted-foreground hover:border-border-strong hover:text-foreground',
                    )}
                  >
                    {formatFilterOpLabel(candidate, t)}
                  </button>
                );
              })}
            </div>

            {/* Value Input + Multi-Select Tokens + Live Suggestions */}
            {isValueless ? (
              <div className="rounded-xl border border-dashed border-border/80 bg-muted/15 px-3.5 py-5 text-center text-xs text-muted-foreground">
                {t('overview.filter.noValueNeeded')}
              </div>
            ) : (
              <div className="space-y-2.5">
                {/* Selected Value Pills (Multi-Select Mode) */}
                {isMulti && selectedValues.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {selectedValues.map((val) => (
                      <span
                        key={val}
                        className="inline-flex items-center gap-1 rounded-full border border-blue-500/40 bg-blue-500/15 px-2.5 py-0.5 font-mono text-[11px] text-blue-300"
                      >
                        <span className="max-w-44 truncate">{val}</span>
                        <button
                          type="button"
                          onClick={() => toggleMultiValue(val)}
                          className="cursor-pointer opacity-75 hover:opacity-100"
                        >
                          <X className="size-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                {/* Value Search / Entry Box */}
                <div className="relative flex items-center rounded-xl border border-border/80 bg-background/60 focus-within:border-blue-500/60">
                  <Search className="pointer-events-none ml-3 size-3.5 shrink-0 text-muted-foreground" />
                  <input
                    type={activeFieldMeta.numeric ? 'number' : 'text'}
                    step="any"
                    value={valueInput}
                    onChange={(e) => setValueInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      if (isMulti && valueInput.trim()) {
                        toggleMultiValue(valueInput.trim());
                        setValueInput('');
                      } else if (canApply) {
                        commitRule();
                      }
                    }}
                    placeholder={
                      activeFieldMeta.numeric
                        ? t('overview.filter.numericPlaceholder')
                        : t('overview.filter.searchValues')
                    }
                    className="w-full bg-transparent px-2.5 py-2 text-xs text-foreground placeholder:text-muted-foreground/70 focus:outline-none"
                  />
                  {isMulti && valueInput.trim() && (
                    <button
                      type="button"
                      onClick={() => {
                        toggleMultiValue(valueInput.trim());
                        setValueInput('');
                      }}
                      className="mr-1.5 inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-muted/60 px-2 py-1 text-[11px] text-foreground hover:bg-muted"
                    >
                      <Plus className="size-3" />
                    </button>
                  )}
                </div>

                {/* Live Value Suggestions from Current Range */}
                {activeFieldMeta.suggestable && effectiveDimension && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>{t('overview.filter.liveValues')}</span>
                      {loadingSuggestions && (
                        <span className="inline-flex items-center gap-1">
                          <Loader2 className="size-3 animate-spin" />
                          {t('overview.filter.loadingValues')}
                        </span>
                      )}
                    </div>

                    <div className="max-h-40 overflow-y-auto rounded-xl border border-border/70 bg-muted/15 p-1">
                      {!loadingSuggestions && filteredSuggestions.length === 0 ? (
                        <div className="px-2.5 py-4 text-center text-[11px] text-muted-foreground/80">
                          {t('overview.filter.noValues')}
                        </div>
                      ) : (
                        <div className="grid gap-0.5 sm:grid-cols-2">
                          {filteredSuggestions.map((row) => {
                            const checked = isMulti
                              ? selectedValues.includes(row.key)
                              : valueInput === row.key;
                            return (
                              <button
                                key={row.key}
                                type="button"
                                onClick={() => {
                                  if (isMulti) {
                                    toggleMultiValue(row.key);
                                  } else {
                                    commitRule([row.key]);
                                  }
                                }}
                                className={cn(
                                  'flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors',
                                  checked
                                    ? 'bg-blue-500/15 text-blue-300'
                                    : 'text-foreground/90 hover:bg-muted/60',
                                )}
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  {isMulti && (
                                    <span
                                      className={cn(
                                        'flex size-3.5 shrink-0 items-center justify-center rounded border',
                                        checked
                                          ? 'border-blue-500 bg-blue-500 text-white'
                                          : 'border-border-strong',
                                      )}
                                    >
                                      {checked && <Check className="size-2.5" />}
                                    </span>
                                  )}
                                  <span className="truncate font-mono text-[11px]">
                                    {row.key}
                                  </span>
                                </span>
                                <span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
                                  {Math.round(row.value).toLocaleString()}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Footer Apply Controls */}
          <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/70 pt-3">
            <div className="truncate font-mono text-[11px] text-muted-foreground">
              {effectiveDimension || 'props.<key>'} · {formatFilterOpLabel(op, t)}
              {isMulti && selectedValues.length > 0
                ? ` · ${t('overview.filter.selectedCount', { count: selectedValues.length })}`
                : ''}
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={onClose}>
                {t('common.cancel')}
              </Button>
              <Button
                size="sm"
                variant="primary"
                className="h-7 text-xs"
                disabled={!canApply}
                onClick={() => commitRule()}
              >
                {editingRule ? t('overview.filter.updateRule') : t('overview.filter.addRule')}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

interface OverviewActiveFilterChipsProps {
  filters: OverviewFilterRule[];
  projectType?: ProjectType;
  onEdit: (rule: OverviewFilterRule) => void;
  onInvertOp: (ruleId: string) => void;
  onRemove: (ruleId: string) => void;
  onClearAll: () => void;
  onAddMore: () => void;
}

export function OverviewActiveFilterChips({
  filters,
  projectType = 'web',
  onEdit,
  onInvertOp,
  onRemove,
  onClearAll,
  onAddMore,
}: OverviewActiveFilterChipsProps) {
  const t = useT();
  if (filters.length === 0) return null;

  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
      {filters.map((rule) => {
        const negative = isNegativeFilterOp(rule.op);
        const canInvert = invertFilterOp(rule.op) !== null;
        const valueless = isValuelessFilterOp(rule.op);
        const valuePreview =
          rule.values.length <= 2
            ? rule.values.join(', ')
            : `${rule.values.slice(0, 2).join(', ')} +${rule.values.length - 2}`;

        return (
          <div
            key={rule.id}
            className={cn(
              'inline-flex items-center overflow-hidden rounded-full border text-[11px]',
              negative
                ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                : 'border-blue-500/40 bg-blue-500/10 text-blue-300',
            )}
          >
            <button
              type="button"
              onClick={() => onEdit(rule)}
              title={t('overview.filter.clickToEdit')}
              className="cursor-pointer px-2.5 py-0.5 font-medium transition-colors hover:bg-white/5"
            >
              {formatFilterFieldLabel(rule.dimension, t, projectType)}
            </button>

            <button
              type="button"
              disabled={!canInvert}
              onClick={() => canInvert && onInvertOp(rule.id)}
              title={canInvert ? t('overview.filter.clickOpToInvert') : undefined}
              className={cn(
                'border-x px-1.5 py-0.5 font-mono text-[10px] transition-colors',
                negative ? 'border-rose-500/25' : 'border-blue-500/25',
                canInvert ? 'cursor-pointer hover:bg-white/10' : 'cursor-default opacity-80',
              )}
            >
              {formatFilterOpLabel(rule.op, t)}
            </button>

            {!valueless && (
              <button
                type="button"
                onClick={() => onEdit(rule)}
                title={t('overview.filter.clickToEdit')}
                className="max-w-48 cursor-pointer truncate px-2 py-0.5 font-mono transition-colors hover:bg-white/5"
              >
                {valuePreview}
              </button>
            )}

            <button
              type="button"
              onClick={() => onRemove(rule.id)}
              className="inline-flex cursor-pointer items-center justify-center px-1.5 py-0.5 opacity-75 transition-opacity hover:opacity-100"
              aria-label="Remove filter"
            >
              <X className="size-3" />
            </button>
          </div>
        );
      })}

      <button
        type="button"
        onClick={onAddMore}
        className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-dashed border-border-strong px-2.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-foreground/50 hover:text-foreground"
      >
        <Plus className="size-3" />
        {t('overview.filter.addFilter')}
      </button>

      <button
        type="button"
        onClick={onClearAll}
        className="cursor-pointer px-1.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
      >
        {t('common.clearAll')}
      </button>
    </div>
  );
}
