export type OverviewFilterOp =
  | 'eq'
  | 'neq'
  | 'in'
  | 'not_in'
  | 'contains'
  | 'not_contains'
  | 'starts_with'
  | 'is_set'
  | 'is_not_set'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte';

export interface OverviewFilterRule {
  id: string;
  dimension: string;
  op: OverviewFilterOp;
  values: string[];
}

export interface BackendFieldRef {
  kind: 'column' | 'prop' | 'session';
  name: string;
}

export interface BackendFilterRule {
  field: BackendFieldRef;
  op: OverviewFilterOp;
  value?: unknown;
}

const PROP_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
export const OVERVIEW_FILTER_OPS: readonly OverviewFilterOp[] = [
  'eq',
  'neq',
  'in',
  'not_in',
  'contains',
  'not_contains',
  'starts_with',
  'is_set',
  'is_not_set',
  'gt',
  'gte',
  'lt',
  'lte',
] as const;
const FILTER_OP_SET = new Set<string>(OVERVIEW_FILTER_OPS);
const NUMERIC_OPS = new Set<OverviewFilterOp>(['gt', 'gte', 'lt', 'lte']);
const MULTI_VALUE_OPS = new Set<OverviewFilterOp>(['in', 'not_in']);
const VALUELESS_OPS = new Set<OverviewFilterOp>(['is_set', 'is_not_set']);
const NEGATIVE_OPS = new Set<OverviewFilterOp>(['neq', 'not_in', 'not_contains', 'is_not_set']);

export function isOverviewFilterOp(op: unknown): op is OverviewFilterOp {
  return typeof op === 'string' && FILTER_OP_SET.has(op);
}

export function isValidCustomPropKey(key: string): boolean {
  return PROP_KEY_RE.test(key);
}

export function isNumericFilterOp(op: OverviewFilterOp): boolean {
  return NUMERIC_OPS.has(op);
}

export function isMultiValueFilterOp(op: OverviewFilterOp): boolean {
  return MULTI_VALUE_OPS.has(op);
}

export function isValuelessFilterOp(op: OverviewFilterOp): boolean {
  return VALUELESS_OPS.has(op);
}

export function isNegativeFilterOp(op: OverviewFilterOp): boolean {
  return NEGATIVE_OPS.has(op);
}

export function invertFilterOp(op: OverviewFilterOp): OverviewFilterOp | null {
  switch (op) {
    case 'eq':
      return 'neq';
    case 'neq':
      return 'eq';
    case 'in':
      return 'not_in';
    case 'not_in':
      return 'in';
    case 'contains':
      return 'not_contains';
    case 'not_contains':
      return 'contains';
    case 'is_set':
      return 'is_not_set';
    case 'is_not_set':
      return 'is_set';
    case 'gt':
      return 'lte';
    case 'lte':
      return 'gt';
    case 'gte':
      return 'lt';
    case 'lt':
      return 'gte';
    case 'starts_with':
      return null;
  }
}

export function toFieldRef(dimension: string): BackendFieldRef {
  if (dimension.startsWith('session.')) return { kind: 'session', name: dimension.slice(8) };
  if (dimension.startsWith('props.')) {
    return { kind: 'prop', name: dimension.slice('props.'.length) };
  }
  return { kind: 'column', name: dimension };
}

/**
 * Compiles UI filter rules into exact backend `FilterRuleDto` JSON shapes.
 * ClickHouse / PG / SQLite strictly validate `value` types per operator
 * (arrays for `in`/`not_in`, numbers for `gt`/`gte`/`lt`/`lte`, omitted for `is_set`/`is_not_set`).
 */
export function toBackendFilterRules(filters: OverviewFilterRule[]): BackendFilterRule[] {
  const out: BackendFilterRule[] = [];
  for (const rule of filters) {
    const field = toFieldRef(rule.dimension);
    if (field.kind === 'prop' && !isValidCustomPropKey(field.name)) continue;

    if (isValuelessFilterOp(rule.op)) {
      out.push({ field, op: rule.op });
      continue;
    }

    if (isMultiValueFilterOp(rule.op)) {
      const clean = rule.values.map((v) => v.trim()).filter(Boolean);
      if (clean.length === 0) continue;
      out.push({ field, op: rule.op, value: clean });
      continue;
    }

    const raw = (rule.values[0] ?? '').trim();
    if (!raw) continue;

    if (isNumericFilterOp(rule.op) || (rule.dimension === 'revenue' && (rule.op === 'eq' || rule.op === 'neq'))) {
      const num = Number(raw);
      if (!Number.isFinite(num)) continue;
      out.push({ field, op: rule.op, value: num });
      continue;
    }

    out.push({ field, op: rule.op, value: raw });
  }
  return out;
}

// Explicit event filters retain their own audience, including custom-event-only sessions.
export function trafficFilters(filters: BackendFilterRule[], projectType: string): BackendFilterRule[] {
  if (projectType !== 'web' || filters.some(({ field }) => field.kind === 'column' && field.name === 'name')) {
    return filters;
  }
  return [...filters, { field: { kind: 'column', name: 'name' }, op: 'eq', value: 'screen_view' }];
}

export function createFilterId(): string {
  return `flt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function ruleSignature(rule: Pick<OverviewFilterRule, 'dimension' | 'op' | 'values'>): string {
  const normalized = isValuelessFilterOp(rule.op)
    ? []
    : isMultiValueFilterOp(rule.op)
      ? [...new Set(rule.values.map((v) => v.trim()).filter(Boolean))].sort()
      : [(rule.values[0] ?? '').trim()];
  return `${rule.dimension}::${rule.op}::${normalized.join('\u0001')}`;
}

export function upsertFilterRule(
  filters: OverviewFilterRule[],
  next: OverviewFilterRule,
): OverviewFilterRule[] {
  const idxById = filters.findIndex((f) => f.id === next.id);
  if (idxById >= 0) {
    const copy = [...filters];
    copy[idxById] = next;
    return copy;
  }
  const sig = ruleSignature(next);
  if (filters.some((f) => ruleSignature(f) === sig)) {
    return filters;
  }
  return [...filters, next];
}

export function toggleDimensionValueFilter(
  filters: OverviewFilterRule[],
  dimension: string,
  value: string,
  op: 'eq' | 'contains' = 'eq',
): OverviewFilterRule[] {
  const missing = dimension.startsWith('session.') && !value;
  if (!missing && (!value || value === '(none)' || value === '(direct)')) return filters;
  const exact = filters.find((f) => f.dimension === dimension && (missing
    ? f.op === 'is_not_set'
    : f.op === op && f.values.length === 1 && f.values[0] === value));
  if (exact) return filters.filter((f) => f.id !== exact.id);

  // A direct visit and a named source are mutually exclusive single-row selections.
  const rest = filters.filter((f) => {
    if (f.dimension !== dimension) return true;
    if (dimension.startsWith('session.') && f.op === 'is_not_set') return false;
    return !((f.op === 'eq' || f.op === 'contains') && f.values.length === 1);
  });
  return [
    ...rest,
    { id: createFilterId(), dimension, op: missing ? 'is_not_set' : op, values: missing ? [] : [value] },
  ];
}

export function isDimensionValueFiltered(
  filters: OverviewFilterRule[],
  dimension: string,
  value: string,
): boolean {
  if (dimension.startsWith('session.') && !value) {
    return filters.some((f) => f.dimension === dimension && f.op === 'is_not_set');
  }
  return filters.some(
    (f) =>
      f.dimension === dimension &&
      (f.op === 'eq' || f.op === 'contains' || f.op === 'in') &&
      f.values.includes(value),
  );
}
