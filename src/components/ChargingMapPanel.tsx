import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MapZoomButtons } from './MapZoomButtons';
import { zoomMapBundle } from '../utils/mapZoom';
import {
  MapPin,
  Navigation,
  Loader2,
  X,
  Zap,
  PlugZap,
  Filter,
  LocateFixed,
} from 'lucide-react';
import { UserSettings } from '../types';
import {
  createBestMap,
  makeDotMarkerEl,
  makeChargerMarkerEl,
  makeClusterMarkerEl,
  clusterPointsByZoom,
  resetClusterEnterAnimations,
  toLonLat,
  type AnyMapBundle,
} from '../utils/yandexMaps';
import {
  resolveEffectiveConnectors,
  type ConnectorOverride,
} from '../data/vehicleProfiles';
import type { VehicleConnector } from '../services/chargingStations';
import { fetchOsmStationsInBounds } from '../services/chargingStations';
import { triggerHaptic } from '../utils/haptics';
import { openInNavigator, openWebInNewTab } from '../utils/openNavigator';
import { useFeedback } from './ui/Feedback';
import { findNearbyFreeCcsChargers, type FreeChargerResult } from '../services/nearbyFreeCharging';
import { useEvraceTariffs, matchEvraceTariff, type EvraceTariff } from '../hooks/useEvraceTariffs';

/** Port group: same connector + same power on a location */
type PortGroup = {
  connector: string;
  powerKw?: number;
  count: number;
};

interface MapStation {
  id: string;
  lat: number;
  lon: number;
  name: string;
  address: string;
  operator: string;
  operatorKey: string;
  hasCcs2: boolean;
  hasGbt: boolean;
  hasType2: boolean;
  ccs2PowerKw?: number;
  gbtPowerKw?: number;
  type2PowerKw?: number;
  /** Detailed ports (may include several powers for one connector type) */
  portGroups: PortGroup[];
  freeCcs?: number;
  freeGbt?: number;
  freeType2?: number;
  totalCcs?: number;
  totalGbt?: number;
  totalType2?: number;
  liveChecked?: boolean;
  _poles?: any[];
  /** Разъёмы не удалось определить по основным полям (gun1..4_type) — такую станцию не прячем фильтром. */
  legacyUnknown?: boolean;
}

const OPERATOR_COLORS: Record<string, string> = {
  // Primary (user)
  malanka: '#22c55e',      // green
  zaryadka: '#00FFFF',     // pure cyan
  batteryfly: '#3b82f6',   // blue
  forevo: '#a855f7',       // purple
  // Others — distinct on dark map, not colliding with primary four
  evika: '#f43f5e',        // rose-red
  united: '#38bdf8',       // sky (not pure cyan)
  csms: '#2dd4bf',         // teal
  цсмс: '#2dd4bf',
  evon: '#fb7185',         // soft rose
  orange: '#fb923c',       // orange
  skat: '#c084fc',         // light violet
  prizma: '#60a5fa',       // light blue
  gto: '#94a3b8',          // slate
  belteh: '#94a3b8',
  other: '#64748b',
};

function normalizeOperatorKey(op: string): string {
  const o = op.toLowerCase().replace(/\s+/g, '').replace(/[«»"']/g, '');
  if (!o) return 'other';
  if (o.includes('malanka') || o.includes('маланка')) return 'malanka';
  if (o.includes('zaryad') || o.includes('заряд')) return 'zaryadka';
  if (o.includes('battery') || o.includes('батар')) return 'batteryfly';
  if (o.includes('forevo')) return 'forevo';
  if (o.includes('evika') || o.includes('белтелеком')) return 'evika';
  if (o.includes('united')) return 'united';
  if (o.includes('csms') || o.includes('цсмс')) return 'csms';
  if (o.includes('evon')) return 'evon';
  if (o.includes('orange')) return 'orange';
  if (o.includes('skat')) return 'skat';
  if (o.includes('prizma')) return 'prizma';
  if (o.includes('gto') || o.includes('белтех')) return 'gto';
  return o.slice(0, 16);
}

function operatorColor(op: string): string {
  const key = normalizeOperatorKey(op);
  return OPERATOR_COLORS[key] || OPERATOR_COLORS.other || '#64748b';
}

/** Идентификатор столба в реестре EVRACE (ключи у разных записей отличаются). */
function poleExtId(p: any): string {
  return String(p?.external_id ?? p?.externalId ?? p?.pole_id ?? p?.poleId ?? p?.uid ?? p?.id ?? '').trim();
}

/** Подписи разъёмов столба: gun1..4_type, массивы connectors/guns/evses/ports, строковые поля. */
function poleGunTypes(p: any): string[] {
  const out: string[] = [];
  const push = (v: unknown) => {
    if (v === null || v === undefined) return;
    const t = String(v).trim();
    if (t) out.push(t);
  };
  for (const k of ['gun1_type', 'gun2_type', 'gun3_type', 'gun4_type', 'gun5_type', 'gun6_type']) push(p?.[k]);
  for (const key of ['connectors', 'guns', 'evses', 'ports', 'sockets']) {
    const arr = p?.[key];
    if (!Array.isArray(arr)) continue;
    for (const c of arr) {
      if (typeof c === 'string') push(c);
      else push(c?.type ?? c?.label ?? c?.connector_type ?? c?.standard ?? c?.name ?? c?.gun_type);
    }
  }
  for (const key of ['connector_type', 'connector_types', 'gun_type', 'gun_types', 'types']) {
    const v = p?.[key];
    if (Array.isArray(v)) v.forEach(push);
    else if (typeof v === 'string') v.split(/[,;/|]+/).forEach(push);
  }
  return out;
}

function connectorLabelFromGun(g: string): string | null {
  if (isCcsLabel(g)) return 'CCS';
  if (isGbtLabel(g)) return 'GB/T';
  if (isType2Label(g) || /type\s*2/i.test(g)) return 'Type2';
  if (/chademo|чад?емо/i.test(g)) return 'CHAdeMO';
  return null;
}

function buildPortGroups(poles: any[], group: any): PortGroup[] {
  const map = new Map<string, PortGroup>();
  const add = (connector: string, powerKw?: number) => {
    const key = `${connector}|${powerKw ?? 'x'}`;
    const cur = map.get(key);
    if (cur) cur.count += 1;
    else map.set(key, { connector, powerKw, count: 1 });
  };

  for (const p of poles) {
    const pw =
      parsePowerKw(p?.power_kw) ??
      parsePowerKw(p?.power) ??
      parsePowerKw(p?.kw) ??
      parsePowerKw(p?.dc_power) ??
      parsePowerKw(p?.ac_power);
    let anyGun = false;
    for (const gun of poleGunTypes(p)) {
      const label = connectorLabelFromGun(gun);
      if (!label) continue;
      anyGun = true;
      const power =
        label === 'Type2'
          ? parsePowerKw(p?.ac_power) ?? pw ?? parsePowerKw(group?.ac_power)
          : pw ??
            parsePowerKw(group?.ccs2_power) ??
            parsePowerKw(group?.ccs_power) ??
            parsePowerKw(group?.dc_power);
      add(label, power);
    }
    if (!anyGun && pw) {
      // pole without gun types — still show power bucket as DC if present
      add('DC', pw);
    }
  }

  // fallback from group-level flags if nothing collected
  if (!map.size) {
    const maxDc = [
      group?.ccs2_power,
      group?.ccs_power,
      group?.dc_power,
      ...poles.flatMap((p: any) => [p?.power_kw, p?.power, p?.kw, p?.dc_power]),
    ]
      .map(parsePowerKw)
      .filter((v): v is number => v !== undefined && v > 0);
    const dc = maxDc.length ? Math.max(...maxDc) : undefined;
    const ac = parsePowerKw(group?.ac_power ?? poles[0]?.ac_power);
    const guns: string[] = [];
    for (const p of poles) guns.push(...poleGunTypes(p));
    for (const g of poleGunTypes(group)) guns.push(g);
    if (guns.some((g) => isCcsLabel(g))) add('CCS', dc);
    if (guns.some((g) => isGbtLabel(g))) add('GB/T', dc);
    if (guns.some((g) => isType2Label(g) || /type\s*2/i.test(g))) add('Type2', ac);
  }

  return Array.from(map.values()).sort((a, b) => (b.powerKw ?? 0) - (a.powerKw ?? 0));
}

interface ChargingMapPanelProps {
  settings: UserSettings;
  /** False while the ЭЗС tab (or its «Карта» view) is hidden: the panel stays mounted but stops reacting to GPS/timers. */
  active?: boolean;
}

const isCcsLabel = (label: unknown) => {
  const s = String(label ?? '')
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
  return s.includes('ccs') || s === 'combo' || s === 'combo2';
};

const isGbtLabel = (label: unknown) => {
  const s = String(label ?? '')
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
  return s.includes('gbt') || s.includes('gb/t') || s === 'guobiao';
};

const isType2Label = (label: unknown) => {
  const s = String(label ?? '')
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
  return (
    s.includes('type2') ||
    s === 'type2ac' ||
    s.includes('mennekes') ||
    s.includes('iec62196') ||
    s === 't2' ||
    s === 'ac'
  );
};

const isAvailable = (status: unknown) => {
  const s = String(status ?? '')
    .toLowerCase()
    .trim();
  return s === 'available' || s === 'free' || s === 'idle';
};

const parsePowerKw = (raw?: unknown): number | undefined => {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const m = String(raw)
    .replace(',', '.')
    .match(/([\d.]+)/);
  return m ? Number(m[1]) : undefined;
};

function distM(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const r = Math.PI / 180;
  const dLat = (bLat - aLat) * r;
  const dLon = (bLon - aLon) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Станция из OpenStreetMap (нет в EVRACE) → формат карты. Живого статуса у неё нет. */
function osmToMapStation(st: import('../services/chargingStations').ChargingStation): MapStation {
  const operator = st.operator || '';
  return {
    id: st.id,
    lat: st.lat,
    lon: st.lon,
    name: st.name || 'Зарядная станция',
    address: st.address || '',
    operator,
    operatorKey: normalizeOperatorKey(operator),
    hasCcs2: st.hasCcs2,
    hasGbt: !!st.hasGbt,
    hasType2: st.hasType2,
    ccs2PowerKw: st.ccs2PowerKw,
    gbtPowerKw: st.gbtPowerKw,
    type2PowerKw: st.type2PowerKw,
    portGroups: [],
    _poles: [],
  };
}

function groupToMapStation(group: any, index: number): MapStation | null {
  const poles = Array.isArray(group?.poles) ? group.poles : [];
  // Координаты: у разных записей EVRACE ключи отличаются (lat/lng, latitude/longitude, y/x, вложенный location/coordinates).
  const pick = (...vals: unknown[]): number | undefined => {
    for (const v of vals) {
      if (v === null || v === undefined || v === '') continue;
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
    return undefined;
  };
  let lat: number | undefined;
  let lon: number | undefined;
  for (const p of poles) {
    const la = pick(p?.lat, p?.latitude, p?.y, p?.location?.lat, p?.location?.latitude);
    const lo = pick(p?.lng, p?.lon, p?.longitude, p?.x, p?.location?.lng, p?.location?.lon, p?.location?.longitude);
    if (la !== undefined && lo !== undefined) {
      lat = la;
      lon = lo;
      break;
    }
  }
  if (lat === undefined || lon === undefined) {
    lat = pick(group?.lat, group?.latitude, group?.y, group?.location?.lat, group?.location?.latitude, group?.coordinates?.lat, group?.coordinates?.latitude);
    lon = pick(group?.lng, group?.lon, group?.longitude, group?.x, group?.location?.lng, group?.location?.lon, group?.location?.longitude, group?.coordinates?.lng, group?.coordinates?.lon, group?.coordinates?.longitude);
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;

  const guns: string[] = [];
  for (const p of poles) guns.push(...poleGunTypes(p));
  guns.push(...poleGunTypes(group));
  // Основные поля (как до расширенного разбора): если по ним разъёмы не определились, станция всегда остаётся на карте.
  const legacyGuns: string[] = [];
  for (const p of poles) {
    for (const k of ['gun1_type', 'gun2_type', 'gun3_type', 'gun4_type']) {
      if (p?.[k]) legacyGuns.push(String(p[k]));
    }
  }
  const legacyUnknown = !legacyGuns.some(
    (g) => isCcsLabel(g) || isGbtLabel(g) || isType2Label(g) || /type\s*2/i.test(g),
  );
  const hasCcs2 = guns.some((g) => isCcsLabel(g));
  const hasGbt = guns.some((g) => isGbtLabel(g));
  const hasType2 = guns.some((g) => isType2Label(g) || /type\s*2/i.test(g));

  const dcPowers = [
    group?.ccs2_power,
    group?.ccs_power,
    group?.dc_power,
    ...poles.flatMap((p: any) => [p?.power_kw, p?.power, p?.kw, p?.dc_power]),
  ]
    .map(parsePowerKw)
    .filter((v): v is number => v !== undefined && v > 0);
  const maxDc = dcPowers.length ? Math.max(...dcPowers) : undefined;

  const id = String(group?.location_id ?? group?.slug ?? (poleExtId(poles[0]) || index));

  const operator = String(group?.operator || poles[0]?.operator || '');
  const portGroups = buildPortGroups(poles, group);

  return {
    id: `evrace:${id}`,
    lat: lat!,
    lon: lon!,
    name:
      group?.location_name ||
      [group?.city, group?.address].filter(Boolean).join(', ') ||
      'Станция',
    address: [group?.city, group?.address].filter(Boolean).join(', ') || '',
    operator,
    operatorKey: normalizeOperatorKey(operator),
    hasCcs2,
    hasGbt,
    hasType2,
    ccs2PowerKw: hasCcs2 ? maxDc : undefined,
    gbtPowerKw: hasGbt ? maxDc : undefined,
    type2PowerKw: parsePowerKw(group?.ac_power ?? poles[0]?.ac_power),
    portGroups,
    _poles: poles,
    legacyUnknown,
  };
}

function isNightTariffHour(d = new Date()) {
  const h = d.getHours();
  return h >= 23 || h < 7;
}

function tariffFromEvrace(
  operator: string,
  tariffs: EvraceTariff[],
  preferDc = true,
): {
  label: string;
  rate: number | null;
  period: string;
  asOf?: string | null;
  source: string;
} {
  const t = matchEvraceTariff(operator, tariffs);
  if (!t) {
    return { label: operator || 'ЭЗС', rate: null, period: '', source: 'нет данных' };
  }
  const night = isNightTariffHour();
  let rate: number | null = null;
  let period = '';
  if (preferDc) {
    if (night && t.dcNight != null) {
      rate = t.dcNight;
      period = 'DC ночь';
    } else if (t.dcDay != null) {
      rate = t.dcDay;
      period = 'DC день';
    } else if (t.dcNight != null) {
      rate = t.dcNight;
      period = 'DC ночь';
    } else if (t.acDay != null) {
      rate = t.acDay;
      period = 'AC';
    }
  } else if (t.acDay != null) {
    rate = t.acDay;
    period = 'AC';
  } else if (t.dcDay != null) {
    rate = t.dcDay;
    period = 'DC день';
  }
  return {
    label: t.name,
    rate,
    period,
    asOf: t.asOf,
    source: 'база тарифов',
  };
}

const LIVE_OPS = ['forevo', 'malanka', 'zaryadka', 'batteryfly', 'evika'] as const;

function operatorForLive(station: any): (typeof LIVE_OPS)[number] | null {
  const opRaw = String(station?.operator || '');
  const aggRaw = String(station?.aggregator || '');
  // normalizeOperatorKey понимает и «Malanka», и «Маланка», и «ООО Маланка».
  const norm = (v: string) => {
    const k = normalizeOperatorKey(v);
    return ['malanka', 'zaryadka', 'forevo', 'batteryfly', 'evika'].includes(k) ? k : v.toLowerCase().trim();
  };
  const op = norm(opRaw);
  const agg = norm(aggRaw);
  const ext = String(station?.external_id || '');
  if (op === 'forevo' && ext.includes('forevo-ocpi-')) return 'forevo';
  if (op === 'zaryadka') return 'zaryadka';
  if (op === 'evika') return 'evika';
  if (op === 'batteryfly' || agg === 'batteryfly') return 'batteryfly';
  if (op === 'malanka' || agg === 'malanka') return 'malanka';
  if (op === 'forevo') return 'malanka';
  if ((LIVE_OPS as readonly string[]).includes(op)) return op as (typeof LIVE_OPS)[number];
  return null;
}

export const ChargingMapPanel: React.FC<ChargingMapPanelProps> = ({ settings, active = true }) => {
  const { toast } = useFeedback();
  const activeRef = useRef(active);
  activeRef.current = active;

  // Портрет: высота панели = «большая» высота окна (lvh) минус реальный отступ сверху (шапка + переключатель).
  // Так карта сразу доходит до нижнего края и не «доезжает» после скролла, когда Safari прячет свою панель.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [panelTop, setPanelTop] = useState<number | null>(null);
  useEffect(() => {
    if (!active) return;
    const measure = () => {
      const el = rootRef.current;
      if (!el) return;
      const top = Math.round(el.getBoundingClientRect().top + window.scrollY);
      if (top > 0) setPanelTop((prev) => (prev === top ? prev : top));
    };
    measure();
    const timers = [100, 400, 1000].map((ms) => window.setTimeout(measure, ms));
    window.addEventListener('resize', measure);
    window.addEventListener('orientationchange', measure);
    return () => {
      timers.forEach((t) => window.clearTimeout(t));
      window.removeEventListener('resize', measure);
      window.removeEventListener('orientationchange', measure);
    };
  }, [active]);
  const isDark = settings.theme !== 'light';
  const profileConnectors = useMemo(
    () =>
      resolveEffectiveConnectors(
        settings.vehicleProfileId,
        settings.connectorOverride as ConnectorOverride | undefined,
      ),
    [settings.vehicleProfileId, settings.connectorOverride],
  );

  const [onlyFree, setOnlyFree] = useState(false);
  /** Empty = all operators */
  const [operatorFilter, setOperatorFilter] = useState<string[]>([]);
  /** Min station power kW; null = any */
  const [minPowerKw, setMinPowerKw] = useState<number | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [findingNearest, setFindingNearest] = useState(false);
  const [nearestFreeList, setNearestFreeList] = useState<FreeChargerResult[]>([]);
  const [nearestFreeOpen, setNearestFreeOpen] = useState(false);
  const [stations, setStations] = useState<MapStation[]>([]);
  const [mapZoom, setMapZoom] = useState(12);
  const stationsSigRef = useRef('');
  useEffect(() => {
    const sig = stations.map((s) => s.id).join('|');
    if (sig !== stationsSigRef.current) {
      stationsSigRef.current = sig;
      resetClusterEnterAnimations();
    }
  }, [stations]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<MapStation | null>(null);
  const [liveBusy, setLiveBusy] = useState(false);
  const { tariffs: evraceTariffs } = useEvraceTariffs();

  const mapRef = useRef<any>(null);
  const bundleRef = useRef<AnyMapBundle | null>(null);
  const [mapReady, setMapReady] = useState(false);
  const markersLayerRef = useRef<any[]>([]);
  const markersLayerSigRef = useRef('');
  /** Full EVRace snapshot for the session — pan/zoom filters client-side (fast). */
  const allStationsCacheRef = useRef<MapStation[] | null>(null);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const lastBoundsKeyRef = useRef('');
  const userMarkerRef = useRef<any>(null);
  const userWatchRef = useRef<number | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [userPos, setUserPos] = useState<{ lat: number; lon: number } | null>(null);
  const fetchTimerRef = useRef<number | null>(null);
  const lastFetchAtRef = useRef(0);
  const stationsRef = useRef<MapStation[]>([]);
  stationsRef.current = stations;
  const onlyFreeRef = useRef(onlyFree);
  onlyFreeRef.current = onlyFree;
  const refreshLiveRef = useRef<(s: MapStation) => void>(() => {});

  const tariff = selected
    ? tariffFromEvrace(
        selected.operator,
        evraceTariffs,
        selected.hasCcs2 || selected.hasGbt,
      )
    : null;

  const stationMaxPowerKw = useCallback((s: MapStation): number => {
    const fromGroups = (s.portGroups || [])
      .map((g) => (typeof g.powerKw === 'number' && g.powerKw > 0 ? g.powerKw : 0));
    return Math.max(
      s.ccs2PowerKw ?? 0,
      s.gbtPowerKw ?? 0,
      s.type2PowerKw ?? 0,
      ...(fromGroups.length ? fromGroups : [0]),
      0,
    );
  }, []);

  const matchesFilters = useCallback(
    (s: MapStation) => {
      const typeOk =
        (profileConnectors.includes('ccs2') && s.hasCcs2) ||
        (profileConnectors.includes('gbt') && s.hasGbt) ||
        (profileConnectors.includes('type2') && s.hasType2);
      // Станция без распознанных разъёмов (в реестре не указаны или нестандартная подпись) — показываем:
      // раньше такие станции молча пропадали с карты (например, зарядки на АЗС).
      const connectorsUnknown = (!s.hasCcs2 && !s.hasGbt && !s.hasType2) || !!s.legacyUnknown;
      if (!typeOk && !connectorsUnknown) return false;
      if (operatorFilter.length && !operatorFilter.includes(s.operatorKey)) return false;
      if (minPowerKw != null) {
        const pw = stationMaxPowerKw(s);
        // Stations without power metadata stay visible only when filter is off.
        if (pw <= 0 || pw < minPowerKw) return false;
      }
      if (onlyFree) {
        if (!s.liveChecked) return false;
        const free =
          (profileConnectors.includes('ccs2') && (s.freeCcs ?? 0) > 0) ||
          (profileConnectors.includes('gbt') && (s.freeGbt ?? 0) > 0) ||
          (profileConnectors.includes('type2') && (s.freeType2 ?? 0) > 0);
        return free;
      }
      return true;
    },
    [profileConnectors, onlyFree, operatorFilter, minPowerKw, stationMaxPowerKw],
  );

  const operatorsInView = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of stations) {
      if (!s.operatorKey || s.operatorKey === 'other') continue;
      if (!map.has(s.operatorKey)) map.set(s.operatorKey, s.operator || s.operatorKey);
    }
    return Array.from(map.entries())
      .map(([key, label]) => ({ key, label }))
      .sort((a, b) => a.label.localeCompare(b.label, 'ru'));
  }, [stations]);

  const enrichLive = useCallback(async (list: MapStation[]): Promise<MapStation[]> => {
    const byOp: Record<string, string[]> = {};
    const stationByExt = new Map<string, MapStation>();
    for (const s of list) {
      for (const pole of s._poles || []) {
        const ext = poleExtId(pole);
        if (!ext) continue;
        const op = operatorForLive({
          operator: pole.operator || s.operator,
          aggregator: pole.aggregator,
          external_id: ext,
        });
        if (!op) continue;
        byOp[op] = byOp[op] || [];
        if (!byOp[op].includes(ext)) byOp[op].push(ext);
        stationByExt.set(ext, s);
      }
    }

    const liveByExt = new Map<string, any>();
    await Promise.all(
      Object.entries(byOp).map(async ([op, ids]) => {
        for (let i = 0; i < ids.length; i += 50) {
          const chunk = ids.slice(i, i + 50);
          try {
            const res = await fetch(
              `/api/evrace/live-status?operator=${op}&ids=${encodeURIComponent(chunk.join(','))}`,
              { headers: { Accept: 'application/json' } },
            );
            if (!res.ok) continue;
            const data = await res.json();
            for (const pole of data.poles || []) {
              const pid = poleExtId(pole);
              if (pid) liveByExt.set(pid, pole);
            }
          } catch {
            /* ignore */
          }
        }
      }),
    );

    const acc = new Map<string, MapStation>();
    for (const s of list) {
      acc.set(s.id, {
        ...s,
        freeCcs: 0,
        freeGbt: 0,
        freeType2: 0,
        totalCcs: 0,
        totalGbt: 0,
        liveChecked: false,
      });
    }

    for (const [ext, livePole] of liveByExt) {
      const base = stationByExt.get(ext);
      if (!base) continue;
      const cur = acc.get(base.id);
      if (!cur) continue;
      cur.liveChecked = true;
      const connectors = Array.isArray(livePole.connectors) ? livePole.connectors : [];
      if (connectors.length) {
        for (const c of connectors) {
          const free = isAvailable(c.status ?? c.state ?? c.availability);
          const cl = c.label ?? c.type ?? c.connector_type ?? c.standard ?? c.name;
          if (isCcsLabel(cl)) {
            cur.totalCcs = (cur.totalCcs || 0) + 1;
            if (free) cur.freeCcs = (cur.freeCcs || 0) + 1;
          } else if (isGbtLabel(cl)) {
            cur.totalGbt = (cur.totalGbt || 0) + 1;
            if (free) cur.freeGbt = (cur.freeGbt || 0) + 1;
          } else if (isType2Label(cl)) {
            cur.totalType2 = (cur.totalType2 || 0) + 1;
            if (free) cur.freeType2 = (cur.freeType2 || 0) + 1;
          }
        }
      } else {
        // Живой статус без разбивки по разъёмам: считаем столб целиком (занятые тоже идут в «всего»).
        const free = isAvailable(livePole.status ?? livePole.state);
        if (cur.hasCcs2) {
          cur.totalCcs = (cur.totalCcs || 0) + 1;
          if (free) cur.freeCcs = (cur.freeCcs || 0) + 1;
        } else if (cur.hasGbt) {
          cur.totalGbt = (cur.totalGbt || 0) + 1;
          if (free) cur.freeGbt = (cur.freeGbt || 0) + 1;
        } else if (cur.hasType2) {
          cur.totalType2 = (cur.totalType2 || 0) + 1;
          if (free) cur.freeType2 = (cur.freeType2 || 0) + 1;
        }
      }
    }

    return Array.from(acc.values());
  }, []);

  const readMapBounds = useCallback((): number[][] | null => {
    const map = mapRef.current as any;
    if (!map) return null;
    try {
      const bundle = bundleRef.current as any;
      if (bundle?.apiVersion === 2 && typeof map.getBounds === 'function') {
        const b = map.getBounds();
        if (b) return b;
      } else if (typeof map.bounds === 'object' && map.bounds) {
        const b = map.bounds;
        return [
          [b[0][1], b[0][0]],
          [b[1][1], b[1][0]],
        ];
      } else if (typeof map.getBounds === 'function') {
        const b = map.getBounds();
        if (b) {
          return [
            [b[0][1], b[0][0]],
            [b[1][1], b[1][0]],
          ];
        }
      }
      const c = map.center || map.location?.center || [27.5667, 53.9];
      const z = map.zoom ?? map.location?.zoom ?? 12;
      const lon = Array.isArray(c) ? c[0] : 27.5667;
      const lat = Array.isArray(c) ? c[1] : 53.9;
      const dLat = (180 / Math.pow(2, z)) * 1.4;
      const dLon = dLat / Math.max(0.3, Math.cos((lat * Math.PI) / 180));
      return [
        [lat - dLat, lon - dLon],
        [lat + dLat, lon + dLon],
      ];
    } catch {
      return null;
    }
  }, []);

  const filterStationsToBounds = useCallback((list: MapStation[], bounds: number[][]) => {
    const minLat = Math.min(bounds[0][0], bounds[1][0]);
    const maxLat = Math.max(bounds[0][0], bounds[1][0]);
    const minLon = Math.min(bounds[0][1], bounds[1][1]);
    const maxLon = Math.max(bounds[0][1], bounds[1][1]);
    // Slight pad so edge stations don't pop when panning a little
    const padLat = (maxLat - minLat) * 0.08;
    const padLon = (maxLon - minLon) * 0.08;
    let out = list.filter(
      (s) =>
        s.lat >= minLat - padLat &&
        s.lat <= maxLat + padLat &&
        s.lon >= minLon - padLon &&
        s.lon <= maxLon + padLon,
    );
    if (out.length > 120) {
      // Не режем «первые 120» по порядку снапшота (из-за этого часть станций пропадала) — оставляем ближайшие к центру экрана.
      const cLat = (minLat + maxLat) / 2;
      const cLon = (minLon + maxLon) / 2;
      out = out
        .map((s) => ({ s, d: (s.lat - cLat) ** 2 + (s.lon - cLon) ** 2 }))
        .sort((a, b) => a.d - b.d)
        .slice(0, 120)
        .map((x) => x.s);
    }
    return out;
  }, []);

  /** Станции из OSM, которых нет в EVRACE (накапливаются по мере движения карты). */
  const osmExtraRef = useRef<Map<string, MapStation>>(new Map());
  const osmBoundsKeyRef = useRef('');
  const mergeOsmExtras = useCallback((list: MapStation[], bounds: number[][]): MapStation[] => {
    if (!osmExtraRef.current.size) return list;
    const minLat = Math.min(bounds[0][0], bounds[1][0]);
    const maxLat = Math.max(bounds[0][0], bounds[1][0]);
    const minLon = Math.min(bounds[0][1], bounds[1][1]);
    const maxLon = Math.max(bounds[0][1], bounds[1][1]);
    const out = list.slice();
    osmExtraRef.current.forEach((o) => {
      if (o.lat < minLat || o.lat > maxLat || o.lon < minLon || o.lon > maxLon) return;
      out.push(o);
    });
    return out;
  }, []);

  /** Load full snapshot once per session (Redis-backed API is already cached). */
  const ensureAllStations = useCallback(async (): Promise<MapStation[]> => {
    if (allStationsCacheRef.current && allStationsCacheRef.current.length) {
      return allStationsCacheRef.current;
    }
    fetchAbortRef.current?.abort();
    const ac = new AbortController();
    fetchAbortRef.current = ac;
    const res = await fetch('/api/evrace/stations', {
      headers: { Accept: 'application/json' },
      signal: ac.signal,
    });
    if (!res.ok) throw new Error(`Станции недоступны (${res.status})`);
    const payload = await res.json();
    const groups = Array.isArray(payload?.groups) ? payload.groups : [];
    const list: MapStation[] = [];
    groups.forEach((g: any, i: number) => {
      const s = groupToMapStation(g, i);
      if (s) list.push(s);
    });
    allStationsCacheRef.current = list;
    return list;
    // groupToMapStation is a stable helper in this module scope of the component body
  }, []);

  const applyBoundsFromCacheRef = useRef<((b: number[][], o?: { silent?: boolean }) => Promise<void>) | null>(null);
  const applyBoundsFromCache = useCallback(
    async (bounds: number[][], opts?: { silent?: boolean }) => {
      const silent = !!opts?.silent && stations.length > 0;
      if (!silent) {
        setLoading(true);
        setError('');
      }
      try {
        let list = await ensureAllStations();
        const evraceAll = list;
        list = filterStationsToBounds(list, bounds);
        // OSM-дозагрузка: только когда не включён режим «только свободные» (у OSM нет живого статуса).
        if (!onlyFreeRef.current) list = mergeOsmExtras(list, bounds);
        const bKey = bounds.flat().map((n) => n.toFixed(2)).join(',');
        if (bKey !== osmBoundsKeyRef.current) {
          osmBoundsKeyRef.current = bKey;
          const [[la1, lo1], [la2, lo2]] = bounds;
          void fetchOsmStationsInBounds(Math.min(la1, la2), Math.min(lo1, lo2), Math.max(la1, la2), Math.max(lo1, lo2))
            .then((osm) => {
              let added = 0;
              for (const st of osm) {
                if (osmExtraRef.current.has(st.id)) continue;
                const dup = evraceAll.some((e) => Math.abs(e.lat - st.lat) < 0.0012 && Math.abs(e.lon - st.lon) < 0.0012 && distM(e.lat, e.lon, st.lat, st.lon) <= 80);
                if (dup) continue;
                osmExtraRef.current.set(st.id, osmToMapStation(st));
                added++;
              }
              if (added > 0) {
                const b = readMapBounds();
                if (b) void applyBoundsFromCacheRef.current?.(b, { silent: true });
              }
            })
            .catch(() => { /* OSM опционален */ });
        }
        if (onlyFreeRef.current) {
          setLiveBusy(true);
          try {
            list = await enrichLive(list);
          } finally {
            setLiveBusy(false);
          }
        }
        setStations(list);
        lastFetchAtRef.current = Date.now();
      } catch (e: any) {
        if (e?.name === 'AbortError') return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [ensureAllStations, filterStationsToBounds, mergeOsmExtras, readMapBounds, enrichLive, stations.length],
  );

  applyBoundsFromCacheRef.current = applyBoundsFromCache;

  const scheduleFetch = useCallback(
    (opts?: { immediate?: boolean }) => {
      if (!mapRef.current) return;
      if (fetchTimerRef.current) window.clearTimeout(fetchTimerRef.current);

      const run = () => {
        try {
          const bounds = readMapBounds();
          if (!bounds) return;
          const key = bounds.flat().map((n) => n.toFixed(3)).join(',');
          // Skip duplicate viewport (same ~100m grid) when cache is warm
          if (
            key === lastBoundsKeyRef.current &&
            allStationsCacheRef.current &&
            Date.now() - lastFetchAtRef.current < 8000 &&
            !onlyFreeRef.current
          ) {
            return;
          }
          lastBoundsKeyRef.current = key;
          const hasCache = !!(allStationsCacheRef.current && allStationsCacheRef.current.length);
          void applyBoundsFromCache(bounds, { silent: hasCache });
        } catch {
          /* ignore */
        }
      };

      // First paint: no wait. Pan/zoom: short debounce only.
      const delay = opts?.immediate || !allStationsCacheRef.current ? 0 : 280;
      if (delay === 0) run();
      else fetchTimerRef.current = window.setTimeout(run, delay);
    },
    [readMapBounds, applyBoundsFromCache],
  );

  /** Live status for one station (on card open). */
  const refreshStationLive = useCallback(
    async (station: MapStation) => {
      setLiveBusy(true);
      try {
        const [enriched] = await enrichLive([station]);
        if (!enriched) return;
        setStations((prev) => prev.map((s) => (s.id === enriched.id ? { ...s, ...enriched } : s)));
        setSelected((cur) => (cur && cur.id === enriched.id ? { ...cur, ...enriched } : cur));
      } finally {
        setLiveBusy(false);
      }
    },
    [enrichLive],
  );
  refreshLiveRef.current = (s: MapStation) => {
    void refreshStationLive(s);
  };

  // Re-load with live data when "only free" is enabled
  useEffect(() => {
    if (!mapRef.current) return;
    lastBoundsKeyRef.current = '';
    scheduleFetch({ immediate: true });
  }, [onlyFree, scheduleFetch]);


  // Init Yandex Maps API v3
  useEffect(() => {
    let cancelled = false;
    if (!containerRef.current) return;

    createBestMap(containerRef.current, {
      lat: 53.9,
      lon: 27.5667,
      zoom: 12,
      isDark,
      // Свои крупные кнопки «+/−» (MapZoomButtons) вместо штатного контрола — без мультитача (CarPlay) щипок недоступен.
      showZoom: false,
    })
      .then((bundle) => {
        if (cancelled) {
          bundle.destroy();
          return;
        }
        bundleRef.current = bundle;
        mapRef.current = bundle.map;
        setMapReady(true);

        const onMoveEnd = () => scheduleFetch();
        // v3: listen via YMapListener for location changes is complex; poll bounds on action end via DOM
        const el = containerRef.current;
        const onUp = () => scheduleFetch();
        el?.addEventListener('pointerup', onUp);
        el?.addEventListener('wheel', onUp, { passive: true });
        (bundle.map as any).__vigoCleanupListeners = () => {
          el?.removeEventListener('pointerup', onUp);
          el?.removeEventListener('wheel', onUp);
        };

        scheduleFetch({ immediate: true });

        if (navigator.geolocation) {
          navigator.geolocation.getCurrentPosition(
            (pos) => {
              if (cancelled || !bundleRef.current) return;
              const lat = pos.coords.latitude;
              const lon = pos.coords.longitude;
              // placeUserMarker from closure after first paint
              const b = bundleRef.current;
              try {
                const el = document.createElement('div');
                el.style.cssText =
                  'position:relative;width:22px;height:22px;transform:translate(-50%,-50%);pointer-events:none;';
                el.innerHTML =
                  '<span class="vigo-user-pulse-ring"></span><span class="vigo-user-dot"></span>';
                if ((b as any).apiVersion === 3) {
                  const { YMapMarker } = (b as any).ymaps3;
                  const marker = new YMapMarker(
                    { coordinates: [lon, lat] },
                    el,
                  );
                  (b as any).map.addChild(marker);
                  userMarkerRef.current = marker;
                }
                setUserPos({ lat, lon });
              } catch {
                /* ignore */
              }
              bundleRef.current.setLocation(lat, lon, 13);
              scheduleFetch({ immediate: true });
            },
            () => {},
            { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 },
          );
          try {
            userWatchRef.current = navigator.geolocation.watchPosition(
              (pos) => {
                if (cancelled || !bundleRef.current) return;
                // Hidden tab (e.g. driving in the HUD): skip marker updates and the re-render they trigger.
                if (!activeRef.current) return;
                const lat = pos.coords.latitude;
                const lon = pos.coords.longitude;
                const b = bundleRef.current as any;
                if (userMarkerRef.current && b.apiVersion === 3) {
                  try {
                    userMarkerRef.current.update({ coordinates: [lon, lat] });
                  } catch {
                    /* ignore */
                  }
                } else if (userMarkerRef.current && b.apiVersion === 2) {
                  try {
                    userMarkerRef.current.geometry.setCoordinates([lat, lon]);
                  } catch {
                    /* ignore */
                  }
                }
                setUserPos({ lat, lon });
              },
              () => {},
              { enableHighAccuracy: true, maximumAge: 15000, timeout: 20000 },
            );
          } catch {
            /* ignore */
          }
        }
      })
      .catch((e) => setError(e instanceof Error ? e.message : 'Не удалось загрузить карту'));

    return () => {
      cancelled = true;
      if (fetchTimerRef.current) window.clearTimeout(fetchTimerRef.current);
      try {
        (mapRef.current as any)?.__vigoCleanupListeners?.();
      } catch {
        /* ignore */
      }
      markersLayerRef.current = [];
      if (userWatchRef.current != null && navigator.geolocation) {
        try {
          navigator.geolocation.clearWatch(userWatchRef.current);
        } catch {
          /* ignore */
        }
        userWatchRef.current = null;
      }
      userMarkerRef.current = null;
      bundleRef.current?.destroy();
      bundleRef.current = null;
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);


  // Zoom for clustering
  useEffect(() => {
    const id = window.setInterval(() => {
      if (!activeRef.current) return;
      const b = bundleRef.current as any;
      if (!b?.map) return;
      try {
        const map = b.map;
        const z =
          (typeof map.zoom === 'number' && map.zoom) ||
          (typeof map.location?.zoom === 'number' && map.location.zoom) ||
          null;
        if (typeof z === 'number' && Number.isFinite(z)) {
          setMapZoom((prev) => (Math.abs(prev - z) >= 0.45 ? z : prev));
        }
      } catch { /* ignore */ }
    }, 450);
    return () => window.clearInterval(id);
  }, []);

  // Update markers when stations / filters change
  useEffect(() => {
    const bundle = bundleRef.current as any;
    if (!bundle) return;
    const map = bundle.map;
    const visible = stations.filter(matchesFilters);

    const zoomInto = (lat: number, lon: number) => {
      try {
        if (bundle.apiVersion === 3) {
          map.setLocation?.({
            center: toLonLat(lat, lon),
            zoom: Math.min(16, (mapZoom || 12) + 2),
            duration: 280,
          });
        } else {
          bundle.setLocation?.(lat, lon, Math.min(16, (mapZoom || 12) + 2));
        }
      } catch { /* ignore */ }
    };

    const points = visible.map((s) => ({
      ...s,
      lat: s.lat,
      lon: s.lon,
      recommended: false,
    }));
    const zCluster = Math.round(mapZoom * 2) / 2;
    // EVSE map: cluster earlier / larger cells → fewer DOM nodes when panned out
    const buckets = clusterPointsByZoom(points, zCluster, {
      individualAboveZoom: 14,
      cellScale: zCluster < 12 ? 1.6 : 1.25,
    });

    // Hard cap on drawn objects (clusters count as 1)
    const MAX_MAP_OBJECTS = 70;
    const drawn =
      buckets.length > MAX_MAP_OBJECTS
        ? [
            ...buckets.filter((b) => b.type === 'cluster'),
            ...buckets.filter((b) => b.type === 'point'),
          ].slice(0, MAX_MAP_OBJECTS)
        : buckets;

    const sig = drawn
      .map((b) =>
        b.type === 'cluster'
          ? `c:${b.cellKey}:${b.count}`
          : `p:${(b.item as MapStation).id}:${Math.round(stationMaxPowerKw(b.item as MapStation))}`,
      )
      .join('|');
    if (sig === markersLayerSigRef.current && markersLayerRef.current.length > 0) {
      return;
    }
    markersLayerSigRef.current = sig;

    // clear previous only when redrawing
    markersLayerRef.current.forEach((m) => {
      try {
        if (bundle.apiVersion === 3) map.removeChild(m);
        else map.geoObjects.remove(m);
      } catch {
        /* ignore */
      }
    });
    markersLayerRef.current = [];

    for (const bucket of drawn) {
      if (bucket.type === 'cluster') {
        if (bundle.apiVersion === 3) {
          const { YMapMarker } = bundle.ymaps3;
          const el = makeClusterMarkerEl({
            count: bucket.count,
            title: `${bucket.count} станций — приблизьте`,
            stableKey: `map:${bucket.cellKey}:${bucket.count}`,
          });
          el.addEventListener('click', (ev) => {
            ev.stopPropagation();
            zoomInto(bucket.lat, bucket.lon);
          });
          const marker = new YMapMarker({ coordinates: toLonLat(bucket.lat, bucket.lon) }, el);
          map.addChild(marker);
          markersLayerRef.current.push(marker);
        } else {
          const ymaps = bundle.ymaps;
          const marker = new ymaps.Placemark(
            [bucket.lat, bucket.lon],
            { iconContent: String(bucket.count), hintContent: `${bucket.count} станций` },
            { preset: 'islands#darkBlueCircleIcon' },
          );
          marker.events.add('click', () => zoomInto(bucket.lat, bucket.lon));
          map.geoObjects.add(marker);
          markersLayerRef.current.push(marker);
        }
        continue;
      }

      const s = bucket.item as MapStation;
      const pw = stationMaxPowerKw(s);
      const accent = operatorColor(s.operator);

      if (bundle.apiVersion === 3) {
        const { YMapMarker } = bundle.ymaps3;
        const el = makeChargerMarkerEl({
          powerKw: pw > 0 ? pw : null,
          recommended: false,
          accentColor: accent,
          title: s.name + (pw > 0 ? ` · ${Math.round(pw)} кВт` : ''),
        });
        if (s.liveChecked) {
          const free =
            (profileConnectors.includes('ccs2') && (s.freeCcs ?? 0) > 0) ||
            (profileConnectors.includes('gbt') && (s.freeGbt ?? 0) > 0) ||
            (profileConnectors.includes('type2') && (s.freeType2 ?? 0) > 0);
          const disc = el.querySelector('.vigo-chg-marker__disc') as HTMLElement | null;
          if (disc) disc.style.boxShadow = free ? '0 0 0 2px #34d399' : '0 0 0 2px #f87171';
        }
        el.addEventListener('click', (ev) => {
          ev.stopPropagation();
          setSelected(s);
          triggerHaptic('light', settings.hapticFeedback);
          if (!s.liveChecked) refreshLiveRef.current(s);
        });
        const marker = new YMapMarker({ coordinates: toLonLat(s.lat, s.lon) }, el);
        map.addChild(marker);
        markersLayerRef.current.push(marker);
      } else {
        const ymaps = bundle.ymaps;
        const marker = new ymaps.Placemark(
          [s.lat, s.lon],
          {
            hintContent: s.name,
            iconContent: pw > 0 ? String(Math.round(pw)) : '⚡',
          },
          { preset: 'islands#circleIcon', iconColor: accent },
        );
        marker.events.add('click', () => {
          setSelected(s);
          triggerHaptic('light', settings.hapticFeedback);
          if (!s.liveChecked) refreshLiveRef.current(s);
        });
        map.geoObjects.add(marker);
        markersLayerRef.current.push(marker);
      }
    }
  }, [stations, matchesFilters, profileConnectors, settings.hapticFeedback, mapZoom, stationMaxPowerKw]);

  useEffect(() => {
    bundleRef.current?.setTheme(isDark);
  }, [isDark]);


  const placeUserMarker = useCallback((lat: number, lon: number) => {
    const bundle = bundleRef.current as any;
    if (!bundle) return;
    const map = bundle.map;

    const el = document.createElement('div');
    el.style.cssText =
      'position:relative;width:22px;height:22px;transform:translate(-50%,-50%);pointer-events:none;z-index:1000;';
    el.innerHTML =
      '<span class="vigo-user-pulse-ring"></span><span class="vigo-user-dot"></span>';

    if (bundle.apiVersion === 3) {
      const { YMapMarker } = bundle.ymaps3;
      const coords = toLonLat(lat, lon);
      if (userMarkerRef.current) {
        try {
          userMarkerRef.current.update({ coordinates: coords });
        } catch {
          try {
            map.removeChild(userMarkerRef.current);
          } catch {
            /* ignore */
          }
          userMarkerRef.current = new YMapMarker({ coordinates: coords }, el);
          map.addChild(userMarkerRef.current);
        }
      } else {
        userMarkerRef.current = new YMapMarker({ coordinates: coords }, el);
        map.addChild(userMarkerRef.current);
      }
    } else {
      const ymaps = bundle.ymaps;
      const coords: [number, number] = [lat, lon];
      if (userMarkerRef.current) {
        try {
          userMarkerRef.current.geometry.setCoordinates(coords);
        } catch {
          /* ignore */
        }
      } else {
        const layout = ymaps.templateLayoutFactory.createClass(
          '<div style="transform:translate(-50%,-50%);width:22px;height:22px;position:relative;">' +
            '<div style="position:absolute;inset:-10px;border-radius:50%;background:rgba(56,189,248,0.4);"></div>' +
            '<div style="position:absolute;inset:0;border-radius:50%;background:#38bdf8;border:3px solid #fff;box-shadow:0 0 0 2px #0284c7,0 2px 10px rgba(0,0,0,.5);"></div>' +
            '</div>',
        );
        const m = new ymaps.Placemark(
          coords,
          { hintContent: 'Вы здесь' },
          {
            iconLayout: layout,
            iconShape: { type: 'Circle', coordinates: [0, 0], radius: 18 },
            zIndex: 2000,
          },
        );
        map.geoObjects.add(m);
        userMarkerRef.current = m;
      }
    }
    setUserPos({ lat, lon });
  }, []);

  const goToMe = () => {
    if (!navigator.geolocation || !mapRef.current) return;
    triggerHaptic('light', settings.hapticFeedback);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lon = pos.coords.longitude;
        placeUserMarker(lat, lon);
        bundleRef.current?.setLocation(lat, lon, 14);
        scheduleFetch();
      },
      () => setError('Геолокация недоступна'),
      { enableHighAccuracy: true, timeout: 10000 },
    );
  };

  /** Search nearby free chargers (same service as Calculator) and show a short list. */
  const findNearestFree = async () => {
    if (!navigator.geolocation) {
      setError('Геолокация недоступна');
      return;
    }
    triggerHaptic('medium', settings.hapticFeedback);
    setFindingNearest(true);
    setNearestFreeList([]);
    setNearestFreeOpen(true);
    setFiltersOpen(false);
    setOnlyFree(true);
    setError('');

    try {
      const pos = await new Promise<GeolocationPosition>((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: true,
          timeout: 12000,
          maximumAge: 15000,
        }),
      );
      const lat = pos.coords.latitude;
      const lon = pos.coords.longitude;
      placeUserMarker(lat, lon);
      bundleRef.current?.setLocation(lat, lon, 13);
      scheduleFetch();

      const vehicleConnectors = resolveEffectiveConnectors(
        settings.vehicleProfileId,
        settings.connectorOverride as any,
      );
      const { results } = await findNearbyFreeCcsChargers(
        { lat, lon },
        { radiusKm: 40, limit: 10, vehicleConnectors },
      );
      setNearestFreeList(results);
      if (!results.length) {
        setError('Свободных ЭЗС рядом не найдено. Расширьте радиус или снимите фильтры.');
      } else {
        // Focus map on the closest result without auto-selecting only one card permanently
        const best = results[0];
        if (best?.station) {
          bundleRef.current?.setLocation(best.station.lat, best.station.lon, 14);
        }
        triggerHaptic('success', settings.hapticFeedback);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось найти свободные ЭЗС');
    } finally {
      setFindingNearest(false);
    }
  };

  const selectNearestResult = (item: FreeChargerResult) => {
    triggerHaptic('light', settings.hapticFeedback);
    // Map onto MapStation shape if present in current stations; else synthesize minimal card
    const match = stationsRef.current.find(
      (s) =>
        s.id === item.station.id ||
        (Math.abs(s.lat - item.station.lat) < 1e-4 && Math.abs(s.lon - item.station.lon) < 1e-4),
    );
    if (match) {
      setSelected(match);
    } else {
      setSelected({
        id: item.station.id,
        lat: item.station.lat,
        lon: item.station.lon,
        name: item.station.name,
        address: item.station.address || '',
        operator: item.operator || item.station.operator || '',
        operatorKey: String(item.station.operator || item.operator || 'other').toLowerCase(),
        hasCcs2: true,
        hasGbt: item.matchedConnector === 'gbt',
        hasType2: item.matchedConnector === 'type2',
        freeCcs: item.freeCcs,
        totalCcs: item.totalCcs,
        liveChecked: true,
      } as any);
    }
    bundleRef.current?.setLocation(item.station.lat, item.station.lon, 15);
  };

  type PortChip = { key: string; label: string; free?: number; total?: number; live: boolean };
  const portChips = (s: MapStation): PortChip[] => {
    const chips: PortChip[] = [];
    if (s.hasCcs2 || (s.totalCcs ?? 0) > 0) {
      chips.push({
        key: 'ccs',
        label: 'CCS',
        free: s.freeCcs,
        total: s.totalCcs,
        live: !!s.liveChecked,
      });
    }
    if (s.hasGbt || (s.totalGbt ?? 0) > 0) {
      chips.push({
        key: 'gbt',
        label: 'GB/T',
        free: s.freeGbt,
        total: s.totalGbt,
        live: !!s.liveChecked,
      });
    }
    if (s.hasType2 || (s.totalType2 ?? 0) > 0) {
      chips.push({
        key: 't2',
        label: 'Type2',
        free: s.freeType2,
        total: s.totalType2,
        live: !!s.liveChecked,
      });
    }
    return chips;
  };

  const powerLine = (s: MapStation) => {
    if (s.portGroups?.length) {
      return s.portGroups
        .map((g) => {
          const pw = g.powerKw != null ? `${Math.round(g.powerKw)} кВт` : '? кВт';
          return g.count > 1 ? `${g.connector} ${pw} ×${g.count}` : `${g.connector} ${pw}`;
        })
        .join(' · ');
    }
    const parts: string[] = [];
    if (s.hasCcs2 && s.ccs2PowerKw) parts.push(`CCS ${Math.round(s.ccs2PowerKw)} кВт`);
    if (s.hasGbt && s.gbtPowerKw) parts.push(`GB/T ${Math.round(s.gbtPowerKw)} кВт`);
    if (s.hasType2 && s.type2PowerKw) parts.push(`Type2 ${Math.round(s.type2PowerKw)} кВт`);
    return parts.join(' · ') || 'мощность н/д';
  };

  const fullTariff = (s: MapStation) => {
    const t = matchEvraceTariff(s.operator, evraceTariffs);
    if (!t) return null;
    return t;
  };

  const visibleCount = stations.filter(matchesFilters).length;

  const selectedTariff = selected ? fullTariff(selected) : null;
  const selectedChips = selected ? portChips(selected) : [];
  const subText = isDark ? 'text-slate-500' : 'text-slate-400';
  const tileBg = isDark ? 'bg-slate-900' : 'bg-slate-50';
  const fmtByn = (n: number | null | undefined) =>
    n != null ? `${String(n).replace('.', ',')} BYN` : '—';
  const panelSurface = isDark
    ? 'bg-slate-950/95 border border-slate-700 text-slate-100'
    : 'bg-white/95 border border-slate-200 text-slate-900 shadow-lg';

  return (
    <div
      ref={rootRef}
      style={panelTop != null ? ({ '--chg-top': `${panelTop}px` } as React.CSSProperties) : undefined}
      className="relative h-[calc(var(--app-lh)-var(--chg-top,7rem))] landscape:h-[calc(var(--app-h)-var(--chg-top,3.5rem))] max-h-none min-h-[320px] w-full overflow-hidden rounded-none sm:rounded-2xl border-0 sm:border border-slate-800/60">
      <div ref={containerRef} className="absolute inset-0 bg-slate-900" />

      {/*
        Overlay grid (one place for all floating UI, no hard-coded "top: 6.75rem"):
        - Portrait: single column -> [filters + locate] / [CTA] / [filters sheet OR nearest list]
        - Landscape: three columns -> left: filters (+ sheet), centre: free map, right: CTA (+ nearest list)
        Safe-area insets are applied on all sides (notch / Dynamic Island in landscape).
      */}
      <div
        className="pointer-events-none absolute inset-0 z-30 grid grid-cols-1 pt-1.5 landscape:pt-[calc(0.5rem_+_env(safe-area-inset-top,0px))] grid-rows-[auto_auto_minmax(0,1fr)] gap-2 landscape:grid-cols-[minmax(0,min(19rem,38%))_minmax(0,1fr)_minmax(0,min(19rem,38%))] landscape:grid-rows-[auto_minmax(0,1fr)]"
        style={{
          paddingLeft: 'max(0.5rem, env(safe-area-inset-left, 0px))',
          paddingRight: 'max(0.5rem, env(safe-area-inset-right, 0px))',
          paddingBottom: 'max(0.5rem, env(safe-area-inset-bottom, 0px))',
        }}
      >
        {/* Filters chip + counter + locate */}
        <div className="chg-ov-filters pointer-events-none flex items-start gap-2 landscape:col-start-1 landscape:row-start-1">
          <div
            className={`pointer-events-auto flex min-w-0 flex-1 flex-wrap items-center gap-1.5 rounded-xl px-2 py-1.5 backdrop-blur-md ${
              isDark ? 'bg-slate-950/85 text-slate-100' : 'bg-white/90 text-slate-900 shadow'
            }`}
          >
            <button
              type="button"
              onClick={() => {
                setFiltersOpen((v) => !v);
                setNearestFreeOpen(false);
              }}
              className={`flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-bold ${
                filtersOpen ? 'bg-cyan-600 text-white' : isDark ? 'bg-slate-800' : 'bg-slate-100'
              }`}
            >
              <Filter className="h-3.5 w-3.5" />
              Фильтры
            </button>
            {onlyFree && (
              <span className="rounded-full bg-emerald-600/90 px-2 py-0.5 text-[10px] font-semibold text-white">
                свободные
              </span>
            )}
            <span className={`ml-auto text-[10px] tabular-nums ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
              {loading || liveBusy ? '…' : `${visibleCount}`}
            </span>
          </div>
          <button
            type="button"
            onClick={goToMe}
            className={`pointer-events-auto shrink-0 rounded-xl p-2 backdrop-blur-md ${
              isDark ? 'bg-slate-950/85 text-cyan-400' : 'bg-white/90 text-cyan-600 shadow'
            }`}
            title="Моё местоположение"
          >
            <LocateFixed className="h-5 w-5" />
          </button>
        </div>

        {/* CTA: portrait — centred under filters; landscape — top-right column */}
        <div className="chg-ov-cta pointer-events-none flex justify-center landscape:col-start-3 landscape:row-start-1 landscape:justify-end">
          <button
            type="button"
            onClick={findNearestFree}
            disabled={findingNearest}
            className={`pointer-events-auto inline-flex items-center gap-2 rounded-full border px-5 py-2.5 text-[13px] font-bold active:scale-[0.98] disabled:opacity-80 landscape:gap-2.5 landscape:px-7 landscape:py-3.5 landscape:text-[16px] landscape:border-2 ${
              findingNearest
                ? 'bg-teal-800 text-white border-teal-600/50 shadow-md'
                : 'chg-cta-idle chg-cta-primary'
            }`}
          >
            {findingNearest ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin landscape:h-6 landscape:w-6" />
                Ищем свободную…
              </>
            ) : (
              <>
                <PlugZap className="h-4 w-4 landscape:h-6 landscape:w-6" />
                Ближайшая свободная
              </>
            )}
          </button>
        </div>

        {/*
          Кнопки масштаба. Ландшафт: у ПРАВОГО края экрана, сверху (под кнопкой «Ближайшая свободная»); при открытом списке «ближайших» сдвигаются левее него, при открытой карточке станции скрыты. Историческая справка (прежняя схема — центральная колонка):
          панель карты высотой var(--app-h) начинается под переключателем «Карта ЭЗС / Стоимость» и частично уходит за нижний край,
          так что «центр» сетки оказывался под нижней навигацией; сверху кнопки видны всегда и не мешают карточке станции
          (она прижата к правому нижнему углу). Портрет: справа по центру свободной области; пока открыт список/фильтры/карточка — скрыты.
        */}
        <div
          className={`chg-ov-zoomwrap pointer-events-none flex col-start-1 row-start-3 justify-self-end self-center landscape:absolute landscape:col-auto landscape:row-auto landscape:z-30 landscape:top-[calc(env(safe-area-inset-top,0px)_+_5rem)] ${
            nearestFreeOpen
              ? 'landscape:right-[calc(min(19rem,38%)_+_max(0.5rem,env(safe-area-inset-right,0px)))]'
              : 'landscape:right-[max(0.5rem,env(safe-area-inset-right,0px))]'
          } ${filtersOpen || nearestFreeOpen || selected ? 'portrait:hidden' : ''} ${selected ? 'landscape:hidden' : ''}`}
        >
          <MapZoomButtons onZoom={(d) => zoomMapBundle(bundleRef.current, d)} isDark={isDark} disabled={!mapReady} />
        </div>

        {/* Nearest free list. Landscape: right column, hidden while a station card is open. */}
        {nearestFreeOpen && (
          <div
            className={`chg-ov-sheet vigo-fade-up pointer-events-auto flex min-h-0 flex-col self-start overflow-hidden rounded-2xl backdrop-blur-md landscape:col-start-3 landscape:row-start-2 landscape:max-h-full ${
              selected ? 'max-h-[min(calc(var(--app-h)*0.22),11rem)] landscape:hidden' : 'max-h-[min(calc(var(--app-h)*0.42),20rem)]'
            } ${panelSurface}`}
          >
            <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-3 py-2">
              <span className="text-[11px] font-bold uppercase tracking-wide opacity-70">
                {findingNearest ? 'Поиск…' : `Свободные рядом · ${nearestFreeList.length}`}
              </span>
              <button
                type="button"
                onClick={() => {
                  setNearestFreeOpen(false);
                  setNearestFreeList([]);
                }}
                className="rounded-lg p-1 opacity-70 hover:opacity-100"
                aria-label="Закрыть"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {findingNearest ? (
              <div className="flex items-center gap-2 px-3 py-4 text-[12px] opacity-80">
                <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
                Сканируем станции вокруг…
              </div>
            ) : nearestFreeList.length === 0 ? (
              <div className="px-3 py-4 text-[12px] opacity-70">Ничего не найдено</div>
            ) : (
              <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-1.5">
                {nearestFreeList.map((item, idx) => {
                  const isActive =
                    selected &&
                    (selected.id === item.station.id ||
                      (Math.abs(selected.lat - item.station.lat) < 1e-4 &&
                        Math.abs(selected.lon - item.station.lon) < 1e-4));
                  return (
                    <li
                      key={item.station.id}
                      className="vigo-fade-up"
                      style={{ animationDelay: `${Math.min(idx, 6) * 40}ms` }}
                    >
                      <button
                        type="button"
                        onClick={() => selectNearestResult(item)}
                        className={`w-full rounded-xl border px-3 py-2 text-left transition-colors duration-200 ${
                          isActive
                            ? isDark
                              ? 'bg-emerald-950/50 border-emerald-600/50'
                              : 'bg-emerald-50 border-emerald-300'
                            : isDark
                              ? 'bg-slate-900/80 border-transparent hover:bg-slate-800'
                              : 'bg-white border-slate-100 hover:bg-slate-50'
                        }`}
                      >
                        <div className="truncate text-[12px] font-semibold">{item.station.name}</div>
                        <div className="mt-0.5 text-[11px] opacity-60">
                          {item.distanceKm < 1
                            ? `${Math.round(item.distanceKm * 1000)} м`
                            : `${item.distanceKm.toFixed(1)} км`}
                          {' · '}
                          {item.matchedConnector === 'gbt' ? 'GB/T' : item.matchedConnector === 'type2' ? 'Type2' : 'CCS'}{' '}
                          свободно {item.freeCcs}
                          {item.operator ? ` · ${item.operator}` : ''}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {/* Filter sheet. Landscape: left column under the filters chip. */}
        {filtersOpen && (
          <div
            className={`chg-ov-sheet pointer-events-auto min-h-0 self-start overflow-y-auto overscroll-contain rounded-2xl p-3 backdrop-blur-md landscape:col-start-1 landscape:row-start-2 landscape:max-h-full landscape:p-2.5 ${
              selected ? 'max-h-[min(calc(var(--app-h)*0.3),17rem)]' : 'max-h-[min(calc(var(--app-h)*0.56),26rem)]'
            } ${panelSurface}`}
          >
            <div className={`mb-3 rounded-xl px-3 py-2 text-[11px] landscape:mb-2 ${isDark ? 'bg-slate-900 text-slate-300' : 'bg-slate-100 text-slate-600'}`}>
              <span className="font-semibold">Разъёмы:</span>{' '}
              {profileConnectors.map((c) => c === 'ccs2' ? 'CCS2' : c === 'gbt' ? 'GB/T' : 'Type2').join(' + ') || 'из профиля авто'}
            </div>

            <p className={`mb-1.5 text-[11px] font-bold uppercase tracking-wide ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
              Мощность от
            </p>
            <div className="mb-3 flex flex-wrap gap-1.5 landscape:mb-2">
              {(
                [
                  { v: null as number | null, label: 'Любая' },
                  { v: 50, label: '≥ 50 кВт' },
                  { v: 80, label: '≥ 80 кВт' },
                  { v: 120, label: '≥ 120 кВт' },
                  { v: 150, label: '≥ 150 кВт' },
                  { v: 180, label: '≥ 180 кВт' },
                ] as const
              ).map((opt) => (
                <button
                  key={String(opt.v)}
                  type="button"
                  onClick={() => {
                    setMinPowerKw(opt.v);
                    triggerHaptic('light', settings.hapticFeedback);
                  }}
                  className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${
                    minPowerKw === opt.v
                      ? 'bg-cyan-600 text-white'
                      : isDark
                        ? 'bg-slate-800 text-slate-300'
                        : 'bg-slate-100 text-slate-600'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => {
                setOnlyFree((v) => !v);
                triggerHaptic('light', settings.hapticFeedback);
              }}
              className={`w-full rounded-xl py-2 text-[12px] font-bold ${
                onlyFree
                  ? 'bg-emerald-600 text-white'
                  : isDark
                    ? 'bg-slate-800 text-slate-200'
                    : 'bg-slate-100 text-slate-700'
              }`}
            >
              Только свободные
            </button>

            <p className={`mt-3 text-[10px] font-bold uppercase tracking-wide landscape:mt-2 ${subText}`}>
              Оператор
            </p>
            <div className="mt-1.5 flex max-h-24 flex-wrap gap-1.5 overflow-y-auto landscape:max-h-none">
              <button
                type="button"
                onClick={() => {
                  setOperatorFilter([]);
                  triggerHaptic('light', settings.hapticFeedback);
                }}
                className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${
                  !operatorFilter.length
                    ? 'bg-cyan-600 text-white'
                    : isDark
                      ? 'bg-slate-800 text-slate-300'
                      : 'bg-slate-100 text-slate-600'
                }`}
              >
                Все
              </button>
              {operatorsInView.map((op) => {
                const active = operatorFilter.includes(op.key);
                return (
                  <button
                    key={op.key}
                    type="button"
                    onClick={() => {
                      setOperatorFilter((prev) =>
                        prev.includes(op.key)
                          ? prev.filter((k) => k !== op.key)
                          : [...prev, op.key],
                      );
                      triggerHaptic('light', settings.hapticFeedback);
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold ${
                      active
                        ? 'text-white'
                        : isDark
                          ? 'bg-slate-800 text-slate-300'
                          : 'bg-slate-100 text-slate-600'
                    }`}
                    style={active ? { backgroundColor: operatorColor(op.key) } : undefined}
                  >
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: operatorColor(op.key) }}
                    />
                    {op.label}
                  </button>
                );
              })}
            </div>

            <p className={`mt-2 text-[10px] ${subText}`}>
              Разъёмы — из профиля авто. Цвет маркера = оператор.
              {minPowerKw != null ? ` · Мощность ≥ ${minPowerKw} кВт` : ''}
            </p>
          </div>
        )}
      </div>

      {/* Loading pill: header counter already shows "…", so hide the pill while a card is open */}
      {(loading || liveBusy) && !selected && (
        <div className="absolute bottom-24 left-1/2 z-20 -translate-x-1/2 rounded-full bg-slate-950/80 px-3 py-1.5 text-[11px] text-slate-200 backdrop-blur landscape:bottom-3">
          <Loader2 className="mr-1.5 inline h-3.5 w-3.5 animate-spin" />
          Обновление…
        </div>
      )}

      {error && (
        <div
          className={`absolute left-2 right-2 z-50 rounded-xl bg-rose-950/90 px-3 py-2 text-[11px] text-rose-200 landscape:bottom-3 landscape:left-1/2 landscape:right-auto landscape:w-[min(28rem,50vw)] landscape:-translate-x-1/2 ${
            selected ? 'bottom-[calc(6rem_+_min(calc(var(--app-h)*0.4),24rem))]' : 'bottom-24'
          }`}
        >
          {error}
        </div>
      )}

      {/*
        Selected station card.
        Portrait: bottom sheet above the bottom nav.
        Landscape: compact two-column card pinned to the bottom-right (no bottom nav offset),
        so it never overlaps the filters/CTA and keeps the map centre visible.
      */}
      {selected && (
        <div
          className={`chg-ov-card fixed left-3 right-3 z-40 mx-auto max-w-md overflow-y-auto overscroll-contain rounded-2xl border p-3 shadow-2xl backdrop-blur-md bottom-[calc(5.25rem_+_env(safe-area-inset-bottom,0px))] max-h-[min(calc(var(--app-h)*0.4),24rem)] landscape:left-auto landscape:right-[max(0.5rem,env(safe-area-inset-right,0px))] landscape:mx-0 landscape:w-[min(26rem,54vw)] landscape:max-w-none landscape:bottom-[max(0.5rem,env(safe-area-inset-bottom,0px))] landscape:max-h-[calc(var(--app-h)_-_4rem_-_env(safe-area-inset-top,0px)_-_env(safe-area-inset-bottom,0px))] landscape:p-2.5 ${
            isDark
              ? 'border-slate-700 bg-slate-950/95 text-slate-100'
              : 'border-slate-200 bg-white/95 text-slate-900'
          }`}
        >
          <div className="flex items-start gap-2">
            <div className={`mt-0.5 rounded-lg p-1.5 ${isDark ? 'bg-cyan-500/15 text-cyan-400' : 'bg-cyan-50 text-cyan-600'}`}>
              <PlugZap className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-[13px] font-bold leading-tight">{selected.name}</p>
                  {selected.address && (
                    <p className={`truncate text-[11px] ${isDark ? 'text-slate-400' : 'text-slate-500'}`}>
                      {selected.address}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setSelected(null)}
                  aria-label="Закрыть"
                  className={`shrink-0 rounded-lg p-1 ${isDark ? 'text-slate-400' : 'text-slate-500'}`}
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {/* Portrait: one column. Landscape: two columns (info | tariffs + navigate). */}
              <div className="landscape:grid landscape:grid-cols-2 landscape:gap-x-3">
                <div className="min-w-0">
                  {/* Operator */}
                  <div className="mt-2 flex items-center gap-2">
                    <span
                      className="h-3 w-3 shrink-0 rounded-full ring-2 ring-black/20"
                      style={{ backgroundColor: operatorColor(selected.operator) }}
                    />
                    <span className="truncate text-[12px] font-bold">{selected.operator || 'Оператор н/д'}</span>
                  </div>

                  {/* Free ports */}
                  <div className="mt-2">
                    <span className={`mb-1 block text-[10px] font-bold uppercase tracking-wide ${subText}`}>
                      Свободные порты
                      {liveBusy && !selected.liveChecked ? ' · обновление…' : ''}
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {selectedChips.map((chip) => {
                        const hasFree = chip.live && (chip.free ?? 0) > 0;
                        const allBusy = chip.live && (chip.free ?? 0) === 0 && (chip.total ?? 0) > 0;
                        return (
                          <span
                            key={chip.key}
                            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-bold ${
                              hasFree
                                ? 'bg-emerald-600 text-white'
                                : allBusy
                                  ? 'bg-rose-600/90 text-white'
                                  : isDark
                                    ? 'bg-slate-800 text-slate-200'
                                    : 'bg-slate-100 text-slate-700'
                            }`}
                          >
                            {chip.label}
                            {chip.live ? ` ${chip.free ?? 0}/${chip.total ?? '—'}` : ''}
                          </span>
                        );
                      })}
                      {!selectedChips.length && <span className={`text-[11px] ${subText}`}>—</span>}
                    </div>
                  </div>

                  {/* Ports × power */}
                  <div className="mt-2">
                    <span className={`mb-1 block text-[10px] font-bold uppercase tracking-wide ${subText}`}>
                      Порты и мощность
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {(selected.portGroups?.length ? selected.portGroups : []).map((g, i) => (
                        <span
                          key={`${g.connector}-${g.powerKw}-${i}`}
                          className={`rounded-lg px-2 py-1 text-[11px] font-semibold ${
                            isDark ? 'bg-slate-900 text-slate-200' : 'bg-slate-50 text-slate-800'
                          }`}
                        >
                          {g.connector}
                          {g.powerKw != null ? ` ${Math.round(g.powerKw)} кВт` : ''}
                          {g.count > 1 ? ` ×${g.count}` : ''}
                        </span>
                      ))}
                      {!selected.portGroups?.length && (
                        <span className={`text-[11px] ${subText}`}>{powerLine(selected)}</span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="min-w-0">
                  {/* Day / night tariffs */}
                  <div className={`mt-2 grid grid-cols-2 gap-2 text-[11px] ${isDark ? 'text-slate-300' : 'text-slate-700'}`}>
                    <div className={`rounded-xl px-2.5 py-2 ${tileBg}`}>
                      <span className={`block text-[10px] uppercase ${subText}`}>DC день</span>
                      <span className="font-semibold">{fmtByn(selectedTariff?.dcDay)}</span>
                    </div>
                    <div className={`rounded-xl px-2.5 py-2 ${tileBg}`}>
                      <span className={`block text-[10px] uppercase ${subText}`}>DC ночь</span>
                      <span className="font-semibold">{fmtByn(selectedTariff?.dcNight)}</span>
                    </div>
                    {selectedTariff?.acDay != null && (
                      <div className={`col-span-2 rounded-xl px-2.5 py-2 ${tileBg}`}>
                        <span className={`block text-[10px] uppercase ${subText}`}>AC</span>
                        <span className="font-semibold">{fmtByn(selectedTariff.acDay)}</span>
                      </div>
                    )}
                    {!selectedTariff && (
                      <p className={`col-span-2 text-[10px] ${subText}`}>Тариф оператора не найден</p>
                    )}
                  </div>
                  {selectedTariff?.asOf && (
                    <p className={`mt-1 text-[10px] ${subText}`}>Тарифы на {selectedTariff.asOf}</p>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic('medium', settings.hapticFeedback);
                      const { lat, lon } = selected;
                      openInNavigator({ to: { lat, lon } }, (info) =>
                        toast({
                          message: `Не открылся «${info.appLabel}». На ГУ его может не быть — другой навигатор выбирается в «Ещё».`,
                          actionLabel: 'Открыть на сайте',
                          onAction: () => openWebInNewTab(info.web),
                          durationMs: 9000,
                          tone: 'error',
                        }),
                      );
                    }}
                    className="mt-3 flex w-full items-center justify-center gap-2 rounded-xl bg-yellow-500 py-2.5 text-[13px] font-black text-slate-950 active:scale-[0.98] landscape:py-2"
                  >
                    <Navigation className="h-4 w-4" />
                    Яндекс Навигатор
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
