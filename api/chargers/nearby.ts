/**
 * Shared HTTP API: nearest free chargers.
 * Used by the Telegram bot and (optionally) the web app.
 *
 * POST /api/chargers/nearby
 * Body JSON:
 * {
 *   lat: number, lon: number,
 *   radiusKm?: number,          // default 30
 *   limit?: number,             // default 5
 *   connectors?: ('ccs2'|'gbt'|'type2')[],
 *   operators?: string[],       // lowercase: malanka, zaryadka, ...
 *   minPowerKw?: number | null
 * }
 */
import type { VercelRequest, VercelResponse } from '@vercel/node';

type Connector = 'ccs2' | 'gbt' | 'type2';

const LIVE_OPERATORS = ['forevo', 'malanka', 'zaryadka', 'batteryfly', 'evika'] as const;

function baseUrl(req: VercelRequest): string {
  const env = process.env.APP_BASE_URL?.replace(/\/$/, '');
  if (env) return env;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const proto = (req.headers['x-forwarded-proto'] as string) || 'https';
  return `${proto}://${host}`;
}

function haversineKm(aLat: number, aLon: number, bLat: number, bLon: number) {
  const R = 6371;
  const r = Math.PI / 180;
  const dLat = (bLat - aLat) * r;
  const dLon = (bLon - aLon) * r;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function isCcs(label: unknown) {
  const s = String(label ?? '').toLowerCase().replace(/[\s_-]+/g, '');
  return s.includes('ccs') || s === 'combo' || s === 'combo2';
}
function isGbt(label: unknown) {
  const s = String(label ?? '').toLowerCase().replace(/[\s_-]+/g, '');
  return s.includes('gbt') || s.includes('gb/t') || s === 'guobiao';
}
function isFree(status: unknown) {
  const s = String(status ?? '').toLowerCase().trim();
  return s === 'available' || s === 'free' || s === 'availableidle' || s === 'idle';
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const body = req.method === 'GET' ? req.query : req.body || {};
    const lat = Number(body.lat);
    const lon = Number(body.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      return res.status(400).json({ error: 'lat and lon required' });
    }

    const radiusKm = Math.min(80, Math.max(5, Number(body.radiusKm) || 30));
    const limit = Math.min(15, Math.max(1, Number(body.limit) || 5));
    const minPowerKw =
      body.minPowerKw === null || body.minPowerKw === undefined || body.minPowerKw === ''
        ? null
        : Number(body.minPowerKw);
    const connectors: Connector[] = Array.isArray(body.connectors)
      ? body.connectors
      : body.connectors
        ? String(body.connectors).split(',')
        : ['ccs2', 'gbt'];
    const operatorFilter: string[] = Array.isArray(body.operators)
      ? body.operators.map((o: string) => String(o).toLowerCase())
      : body.operators
        ? String(body.operators).split(',').map((s) => s.trim().toLowerCase())
        : [];

    const origin = baseUrl(req);
    const pad = radiusKm / 111;
    const lonPad = radiusKm / (111 * Math.max(0.2, Math.cos((lat * Math.PI) / 180)));
    const stParams = new URLSearchParams({
      minLat: String(lat - pad),
      maxLat: String(lat + pad),
      minLon: String(lon - lonPad),
      maxLon: String(lon + lonPad),
    });

    const stRes = await fetch(`${origin}/api/evrace/stations?${stParams}`, {
      headers: { Accept: 'application/json' },
    });
    if (!stRes.ok) {
      return res.status(502).json({ error: 'stations unavailable', status: stRes.status });
    }
    const payload = await stRes.json();
    const groups = Array.isArray(payload?.groups) ? payload.groups : [];

    type Cand = {
      id: string;
      name: string;
      address: string;
      lat: number;
      lon: number;
      operator: string;
      distanceKm: number;
      powerKw: number | null;
      externalIds: { op: string; id: string }[];
    };

    const candidates: Cand[] = [];
    for (const g of groups) {
      const glat = Number(g.lat ?? g.latitude);
      const glon = Number(g.lon ?? g.longitude);
      if (!Number.isFinite(glat) || !Number.isFinite(glon)) continue;
      const d = haversineKm(lat, lon, glat, glon);
      if (d > radiusKm) continue;

      const op = String(g.operator || g.aggregator || '').toLowerCase();
      if (operatorFilter.length && !operatorFilter.some((f) => op.includes(f))) continue;

      const poles = Array.isArray(g.poles) ? g.poles : Array.isArray(g.stations) ? g.stations : [];
      const extIds: { op: string; id: string }[] = [];
      for (const p of poles) {
        const ext = String(p.external_id || '').trim();
        if (!ext) continue;
        const pop = String(p.operator || op).toLowerCase();
        const liveOp = LIVE_OPERATORS.find((x) => pop.includes(x));
        if (liveOp) extIds.push({ op: liveOp, id: ext });
      }

      const powerRaw = [
        g.ccs2_power,
        g.ccs_power,
        g.dc_power,
        g.gbt_power,
        ...poles.map((p: any) => p.power_kw ?? p.power ?? p.kw),
      ]
        .map((v) => Number(v))
        .filter((v) => Number.isFinite(v) && v > 0);
      const powerKw = powerRaw.length ? Math.max(...powerRaw) : null;
      if (minPowerKw != null && Number.isFinite(minPowerKw) && (powerKw == null || powerKw < minPowerKw)) {
        continue;
      }

      candidates.push({
        id: String(g.location_id ?? g.slug ?? `${glat},${glon}`),
        name: g.location_name || [g.city, g.address].filter(Boolean).join(', ') || 'Станция',
        address: [g.city, g.address].filter(Boolean).join(', ') || '',
        lat: glat,
        lon: glon,
        operator: g.operator || g.aggregator || '',
        distanceKm: d,
        powerKw,
        externalIds: extIds,
      });
    }

    candidates.sort((a, b) => a.distanceKm - b.distanceKm);
    const near = candidates.slice(0, Math.max(limit * 4, 20));

    // Live status by operator
    const byOp: Record<string, string[]> = {};
    for (const c of near) {
      for (const { op, id } of c.externalIds) {
        byOp[op] = byOp[op] || [];
        if (!byOp[op].includes(id)) byOp[op].push(id);
      }
    }

    const liveByExt = new Map<string, { free: number; total: number; matched: string }>();
    await Promise.all(
      Object.entries(byOp).map(async ([op, ids]) => {
        for (let i = 0; i < ids.length; i += 50) {
          const chunk = ids.slice(i, i + 50);
          const params = new URLSearchParams({ operator: op, ids: chunk.join(',') });
          try {
            const r = await fetch(`${origin}/api/evrace/live-status?${params}`, {
              headers: { Accept: 'application/json' },
            });
            if (!r.ok) continue;
            const data = await r.json();
            const poles = Array.isArray(data.poles) ? data.poles : [];
            for (const pole of poles) {
              const ext = String(pole.external_id || '').trim();
              if (!ext) continue;
              let free = 0;
              let total = 0;
              let matched = 'CCS';
              const guns = [
                { type: pole.gun1_type, status: pole.gun1_status },
                { type: pole.gun2_type, status: pole.gun2_status },
                { type: pole.gun3_type, status: pole.gun3_status },
                { type: pole.gun4_type, status: pole.gun4_status },
              ];
              for (const g of guns) {
                if (!g.type) continue;
                const ccs = isCcs(g.type);
                const gbt = isGbt(g.type);
                const want =
                  (connectors.includes('ccs2') && ccs) ||
                  (connectors.includes('gbt') && gbt) ||
                  connectors.length === 0;
                if (!want) continue;
                total += 1;
                if (isFree(g.status)) {
                  free += 1;
                  matched = ccs ? 'CCS' : gbt ? 'GB/T' : 'DC';
                }
              }
              if (total > 0) {
                const prev = liveByExt.get(ext);
                if (!prev || free > prev.free) liveByExt.set(ext, { free, total, matched });
              }
            }
          } catch {
            /* ignore operator failure */
          }
        }
      }),
    );

    const results = [];
    for (const c of near) {
      let free = 0;
      let total = 0;
      let matched = 'CCS';
      for (const { id } of c.externalIds) {
        const live = liveByExt.get(id);
        if (!live) continue;
        free += live.free;
        total += live.total;
        matched = live.matched;
      }
      if (free <= 0) continue;
      results.push({
        id: c.id,
        name: c.name,
        address: c.address,
        lat: c.lat,
        lon: c.lon,
        operator: c.operator,
        distanceKm: Math.round(c.distanceKm * 100) / 100,
        powerKw: c.powerKw,
        free,
        total,
        connector: matched,
        naviUrl: `https://yandex.ru/maps/?rtext=~${c.lat},${c.lon}&rtt=auto`,
        geoUrl: `geo:${c.lat},${c.lon}`,
      });
      if (results.length >= limit) break;
    }

    return res.status(200).json({
      ok: true,
      count: results.length,
      results,
      meta: { radiusKm, limit, minPowerKw, connectors, operators: operatorFilter },
    });
  } catch (e) {
    return res.status(500).json({
      error: e instanceof Error ? e.message : String(e),
    });
  }
}
