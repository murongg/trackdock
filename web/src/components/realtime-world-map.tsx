import { useId, useMemo, useState } from 'react';
import { geoNaturalEarth1, geoPath, type GeoPermissibleObjects } from 'd3-geo';
import { Minus, Plus, RotateCcw } from 'lucide-react';
import { feature } from 'topojson-client';
import worldAtlas from 'world-atlas/countries-110m.json';
import { countryCodeToFlag } from '@/components/analytics-icons';
import { Button } from '@/components/motion/button/base';
import type { BreakdownRowDto } from '@/lib/api';
import { useAppI18n } from '@/lib/app-i18n';
import { formatCountryName } from '@/lib/country-codes';

// Full ISO 3166-1 numeric (world-atlas 110m feature id) -> ISO-2 country code map
const NUMERIC_TO_ISO2: Record<string, string> = {
  '004': 'AF', '008': 'AL', '012': 'DZ', '024': 'AO', '032': 'AR', '036': 'AU', '040': 'AT', '031': 'AZ',
  '044': 'BS', '050': 'BD', '051': 'AM', '056': 'BE', '064': 'BT', '068': 'BO', '070': 'BA', '072': 'BW',
  '076': 'BR', '084': 'BZ', '090': 'SB', '096': 'BN', '100': 'BG', '104': 'MM', '108': 'BI', '112': 'BY',
  '116': 'KH', '120': 'CM', '124': 'CA', '140': 'CF', '144': 'LK', '148': 'TD', '152': 'CL', '156': 'CN',
  '158': 'TW', '170': 'CO', '178': 'CG', '180': 'CD', '188': 'CR', '191': 'HR', '192': 'CU', '196': 'CY',
  '203': 'CZ', '204': 'BJ', '208': 'DK', '214': 'DO', '218': 'EC', '222': 'SV', '226': 'GQ', '231': 'ET',
  '232': 'ER', '233': 'EE', '238': 'FK', '242': 'FJ', '246': 'FI', '250': 'FR', '260': 'TF', '262': 'DJ',
  '266': 'GA', '268': 'GE', '270': 'GM', '275': 'PS', '276': 'DE', '288': 'GH', '300': 'GR', '304': 'GL',
  '320': 'GT', '324': 'GN', '328': 'GY', '332': 'HT', '340': 'HN', '344': 'HK', '348': 'HU', '352': 'IS',
  '356': 'IN', '360': 'ID', '364': 'IR', '368': 'IQ', '372': 'IE', '376': 'IL', '380': 'IT', '384': 'CI',
  '388': 'JM', '392': 'JP', '398': 'KZ', '400': 'JO', '404': 'KE', '408': 'KP', '410': 'KR', '414': 'KW',
  '417': 'KG', '418': 'LA', '422': 'LB', '426': 'LS', '428': 'LV', '430': 'LR', '434': 'LY', '440': 'LT',
  '442': 'LU', '450': 'MG', '454': 'MW', '458': 'MY', '466': 'ML', '478': 'MR', '484': 'MX', '496': 'MN',
  '498': 'MD', '499': 'ME', '504': 'MA', '508': 'MZ', '512': 'OM', '516': 'NA', '524': 'NP', '528': 'NL',
  '540': 'NC', '548': 'VU', '554': 'NZ', '558': 'NI', '562': 'NE', '566': 'NG', '578': 'NO', '586': 'PK',
  '591': 'PA', '598': 'PG', '600': 'PY', '604': 'PE', '608': 'PH', '616': 'PL', '620': 'PT', '624': 'GW',
  '626': 'TL', '630': 'PR', '634': 'QA', '642': 'RO', '643': 'RU', '646': 'RW', '682': 'SA', '686': 'SN',
  '688': 'RS', '694': 'SL', '702': 'SG', '703': 'SK', '704': 'VN', '705': 'SI', '706': 'SO', '710': 'ZA',
  '716': 'ZW', '724': 'ES', '728': 'SS', '729': 'SD', '732': 'EH', '740': 'SR', '748': 'SZ', '752': 'SE',
  '756': 'CH', '760': 'SY', '762': 'TJ', '764': 'TH', '768': 'TG', '780': 'TT', '784': 'AE', '788': 'TN',
  '792': 'TR', '795': 'TM', '800': 'UG', '804': 'UA', '807': 'MK', '818': 'EG', '826': 'GB', '834': 'TZ',
  '840': 'US', '854': 'BF', '858': 'UY', '860': 'UZ', '862': 'VE', '887': 'YE', '894': 'ZM',
};

// Explicit [lon, lat] fallback for city-states/small territories absent from 110m polygons (e.g. SG, HK)
const SMALL_TERRITORY_COORDS: Record<string, [number, number]> = {
  SG: [103.8198, 1.3521],
  HK: [114.1694, 22.3193],
  MO: [113.5439, 22.1987],
  MT: [14.5146, 35.8997],
  LU: [6.1296, 49.8153],
};

export interface LiveMapPulse {
  id: string;
  country: string;
  label: string;
  isAi: boolean;
  createdAt: number;
}

interface RealtimeWorldMapProps {
  countries: BreakdownRowDto[];
  pulses: LiveMapPulse[];
  selectedCountry: string | null;
  onSelectCountry: (iso2: string | null) => void;
  heightClass?: string;
  unitLabel?: string;
  accent?: 'emerald' | 'blue';
}

interface CountryGeometry {
  numericId: string;
  iso2: string | null;
  name: string;
  d: string;
  centroid: [number, number];
}

const VIEW_W = 960;
const VIEW_H = 440;

interface CachedWorldGeometry {
  geometries: CountryGeometry[];
  centroidByIso2: Map<string, [number, number]>;
}

let cachedWorldGeometry: CachedWorldGeometry | null = null;

// TopoJSON decoding + Natural Earth projection is static for the lifetime of the page;
// caching at module level avoids recomputing 170+ SVG paths across tab/view toggles.
function getWorldGeometry(): CachedWorldGeometry {
  if (cachedWorldGeometry) return cachedWorldGeometry;
  const atlas = worldAtlas as unknown as Parameters<typeof feature>[0] & {
    objects: { countries: Parameters<typeof feature>[1] };
  };
  const fc = feature(atlas, atlas.objects.countries) as unknown as {
    type: 'FeatureCollection';
    features: Array<{
      id?: string | number;
      properties?: { name?: string };
      geometry: GeoPermissibleObjects;
    }>;
  };
  // Exclude Antarctica (010) so populated regions fill the viewport cleanly like OpenPanel.
  const inhabited = {
    type: 'FeatureCollection' as const,
    features: fc.features.filter((f) => String(f.id ?? '').padStart(3, '0') !== '010'),
  };
  const projection = geoNaturalEarth1().fitExtent(
    [
      [16, 12],
      [VIEW_W - 16, VIEW_H - 12],
    ],
    inhabited as unknown as GeoPermissibleObjects,
  );
  const pathGen = geoPath(projection);

  const list: CountryGeometry[] = [];
  const centroids = new Map<string, [number, number]>();

  for (const f of inhabited.features) {
    const numericId = String(f.id ?? '').padStart(3, '0');
    const iso2 = NUMERIC_TO_ISO2[numericId] ?? null;
    const geoObj = f as unknown as GeoPermissibleObjects;
    const d = pathGen(geoObj) ?? '';
    if (!d) continue;
    const c = pathGen.centroid(geoObj);
    const centroid: [number, number] =
      Number.isFinite(c[0]) && Number.isFinite(c[1]) ? [c[0], c[1]] : [VIEW_W / 2, VIEW_H / 2];
    const name = (f.properties?.name as string | undefined) ?? iso2 ?? numericId;
    list.push({ numericId, iso2, name, d, centroid });
    if (iso2) {
      centroids.set(iso2, centroid);
    }
  }

  for (const [iso2, lonLat] of Object.entries(SMALL_TERRITORY_COORDS)) {
    const projected = projection(lonLat);
    if (projected && Number.isFinite(projected[0]) && Number.isFinite(projected[1])) {
      centroids.set(iso2, [projected[0], projected[1]]);
    }
  }

  cachedWorldGeometry = { geometries: list, centroidByIso2: centroids };
  return cachedWorldGeometry;
}

export function RealtimeWorldMap({
  countries,
  pulses,
  selectedCountry,
  onSelectCountry,
  heightClass = 'h-[250px] sm:h-[300px]',
  unitLabel,
  accent = 'emerald',
}: RealtimeWorldMapProps) {
  const { t, locale } = useAppI18n();
  const patternPrefix = useId().replace(/:/g, '');
  const dotsId = `${patternPrefix}-dots`;
  const activeDotsId = `${patternPrefix}-dots-active`;
  const [zoom, setZoom] = useState(1);
  const [hovered, setHovered] = useState<{
    iso2: string;
    name: string;
    visitors: number;
    x: number;
    y: number;
  } | null>(null);

  const { geometries, centroidByIso2 } = useMemo(() => getWorldGeometry(), []);

  const countByIso2 = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of countries) {
      const code = row.key.trim().toUpperCase();
      if (/^[A-Z]{2}$/.test(code) && row.value > 0) {
        map.set(code, (map.get(code) ?? 0) + row.value);
      }
    }
    return map;
  }, [countries]);

  const maxCount = useMemo(() => {
    let m = 1;
    for (const v of countByIso2.values()) {
      if (v > m) m = v;
    }
    return m;
  }, [countByIso2]);

  const totalMappedVisitors = useMemo(() => {
    let sum = 0;
    for (const v of countByIso2.values()) sum += v;
    return sum;
  }, [countByIso2]);

  const activeMarkers = useMemo(() => {
    const out: Array<{ iso2: string; name: string; count: number; x: number; y: number }> = [];
    for (const [iso2, count] of countByIso2.entries()) {
      const pos = centroidByIso2.get(iso2);
      if (!pos) continue;
      out.push({
        iso2,
        name: formatCountryName(iso2, locale),
        count,
        x: pos[0],
        y: pos[1],
      });
    }
    return out;
  }, [countByIso2, centroidByIso2, locale]);

  const activePulses = useMemo(() => {
    const out: Array<LiveMapPulse & { x: number; y: number }> = [];
    for (const p of pulses) {
      const code = p.country.trim().toUpperCase();
      const pos = centroidByIso2.get(code);
      if (!pos) continue;
      out.push({ ...p, country: code, x: pos[0], y: pos[1] });
    }
    return out;
  }, [pulses, centroidByIso2]);

  const viewBox = useMemo(() => {
    const w = VIEW_W / zoom;
    const h = VIEW_H / zoom;
    const x = (VIEW_W - w) / 2;
    const y = (VIEW_H - h) / 2;
    return `${x} ${y} ${w} ${h}`;
  }, [zoom]);

  return (
    <div className="group/map relative overflow-hidden">
      {/* Subtle Zoom Controls (always visible on touch/zoomed; hover/focus on desktop) */}
      <div
        className={`absolute right-1 top-1 z-10 flex items-center gap-1 transition-opacity duration-200 ${
          zoom > 1
            ? 'opacity-100'
            : 'opacity-100 sm:opacity-0 sm:group-hover/map:opacity-100 sm:group-focus-within/map:opacity-100'
        }`}
      >
        <Button
          size="sm"
          variant="outline"
          className="size-7 rounded-full px-0"
          onClick={() => setZoom((z) => Math.min(2.6, Number((z + 0.35).toFixed(2))))}
          aria-label={t('realtime.map.zoomIn')}
        >
          <Plus className="size-3.5" />
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="size-7 rounded-full px-0"
          onClick={() => setZoom((z) => Math.max(1, Number((z - 0.35).toFixed(2))))}
          aria-label={t('realtime.map.zoomOut')}
        >
          <Minus className="size-3.5" />
        </Button>
        {zoom > 1 && (
          <Button
            size="sm"
            variant="outline"
            className="size-7 rounded-full px-0"
            onClick={() => setZoom(1)}
            aria-label={t('realtime.map.resetZoom')}
          >
            <RotateCcw className="size-3" />
          </Button>
        )}
      </div>

      <svg
        viewBox={viewBox}
        className={`relative z-[1] block w-full select-none ${heightClass}`}
        role="img"
        aria-label={t('realtime.map.ariaLabel')}
      >
        <defs>
          <pattern
            id={dotsId}
            width="8"
            height="8"
            patternUnits="userSpaceOnUse"
          >
            <circle
              cx="4"
              cy="4"
              r="1.45"
              className="fill-zinc-400/55 dark:fill-zinc-600/75"
            />
          </pattern>
          <pattern
            id={activeDotsId}
            width="8"
            height="8"
            patternUnits="userSpaceOnUse"
          >
            <circle
              cx="4"
              cy="4"
              r="1.6"
              className={accent === 'blue' ? 'fill-blue-400/85' : 'fill-emerald-400/80'}
            />
          </pattern>
        </defs>

        {/* Dot-matrix world continents */}
        <g>
          {geometries.map((g) => {
            const count = g.iso2 ? countByIso2.get(g.iso2) ?? 0 : 0;
            const isSelected = Boolean(g.iso2 && selectedCountry === g.iso2);
            const isHovered = Boolean(g.iso2 && hovered?.iso2 === g.iso2);
            const hasTraffic = count > 0;
            return (
              <path
                key={g.numericId}
                d={g.d}
                onMouseEnter={() => {
                  if (g.iso2) {
                    setHovered({
                      iso2: g.iso2,
                      name: formatCountryName(g.iso2, locale),
                      visitors: count,
                      x: g.centroid[0],
                      y: g.centroid[1],
                    });
                  }
                }}
                onMouseLeave={() => setHovered(null)}
                onClick={() => {
                  if (!g.iso2) return;
                  onSelectCountry(selectedCountry === g.iso2 ? null : g.iso2);
                }}
                className={g.iso2 ? 'cursor-pointer' : undefined}
                fill={
                  isSelected || isHovered || hasTraffic
                    ? `url(#${activeDotsId})`
                    : `url(#${dotsId})`
                }
                fillOpacity={
                  isSelected || isHovered
                    ? 1
                    : hasTraffic
                      ? Math.max(0.38, Math.min(0.95, 0.35 + Math.sqrt(count / maxCount) * 0.6))
                      : 1
                }
                stroke="none"
              />
            );
          })}
        </g>

        {/* Glowing visitor pins */}
        <g>
          {activeMarkers.map((m) => {
            const r = (4.8 + Math.min(3.8, Math.sqrt(m.count / maxCount) * 3.8)) / zoom;
            const selected = selectedCountry === m.iso2;
            const haloFill =
              accent === 'blue'
                ? selected
                  ? 'rgba(96, 165, 250, 0.32)'
                  : 'rgba(59, 130, 246, 0.2)'
                : selected
                  ? 'rgba(52, 211, 153, 0.28)'
                  : 'rgba(16, 185, 129, 0.18)';
            const pinFill =
              accent === 'blue'
                ? selected
                  ? '#60a5fa'
                  : '#3b82f6'
                : selected
                  ? '#34d399'
                  : '#10b981';
            return (
              <g
                key={m.iso2}
                transform={`translate(${m.x}, ${m.y})`}
                className="cursor-pointer"
                onMouseEnter={() =>
                  setHovered({
                    iso2: m.iso2,
                    name: m.name,
                    visitors: m.count,
                    x: m.x,
                    y: m.y,
                  })
                }
                onMouseLeave={() => setHovered(null)}
                onClick={() => onSelectCountry(selected ? null : m.iso2)}
              >
                <circle
                  r={r * 2.15}
                  fill={haloFill}
                  className={pulses.length > 0 ? 'animate-pulse' : undefined}
                />
                <circle
                  r={r}
                  fill={pinFill}
                />
              </g>
            );
          })}
        </g>

        {/* Live SSE event radar ripples */}
        <g className="pointer-events-none">
          {activePulses.map((p) => {
            const color = p.isAi ? '#60a5fa' : '#34d399';
            return (
              <g key={p.id} transform={`translate(${p.x}, ${p.y})`}>
                <circle
                  r={14 / zoom}
                  fill="none"
                  stroke={color}
                  strokeWidth={1.8 / zoom}
                  opacity={0.75}
                >
                  <animate
                    attributeName="r"
                    from={String(4 / zoom)}
                    to={String(24 / zoom)}
                    dur="1.6s"
                    repeatCount="indefinite"
                  />
                  <animate
                    attributeName="opacity"
                    from="0.9"
                    to="0"
                    dur="1.6s"
                    repeatCount="indefinite"
                  />
                </circle>
                <circle r={4.5 / zoom} fill={color} />
              </g>
            );
          })}
        </g>
      </svg>

      {/* Hover Tooltip */}
      {hovered && (
        <div className="pointer-events-none absolute left-2 top-2 z-20 rounded-xl border border-border/80 bg-popover/95 px-2.5 py-1.5 text-xs shadow-md backdrop-blur-sm">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <span>{countryCodeToFlag(hovered.iso2) ?? '🌐'}</span>
            <span>{hovered.name}</span>
            <span className="font-mono text-[10px] text-muted-foreground">{hovered.iso2}</span>
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
            <span className="font-semibold text-foreground">{Math.round(hovered.visitors)}</span>{' '}
            {unitLabel ?? t('realtime.col.visitors')}
            {totalMappedVisitors > 0 && hovered.visitors > 0 && (
              <span> · {Math.round((hovered.visitors / totalMappedVisitors) * 100)}%</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
