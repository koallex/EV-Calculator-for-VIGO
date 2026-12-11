import { Redis } from '@upstash/redis';

/**
 * Telegram webhook + nearby free chargers (single Vercel function).
 * Rewrites: /api/telegram/webhook → ?route=webhook, /api/chargers/nearby → ?route=nearby
 */

type Connector = 'ccs2' | 'gbt' | 'type2';
type ConnectorFilter = 'ccs2' | 'gbt' | 'type2' | 'any';

const LIVE_OPERATORS = ['forevo', 'malanka', 'zaryadka', 'batteryfly', 'evika'] as const;

interface BotSession {
  connector: ConnectorFilter;
  minPowerKw: number | null;
  operator: string | null;
  updatedAt: number;
}

const sessionStore = new Map<number, BotSession>();
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 90;
const SESSION_KEY_PREFIX = 'evroute:telegram:session:';
let redisClient: Redis | null | undefined;

function getRedis(): Redis | null {
  if (redisClient !== undefined) return redisClient;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    redisClient = null;
    return null;
  }
  try {
    redisClient = new Redis({ url, token });
  } catch (error) {
    console.error('[telegram] Redis init failed:', error);
    redisClient = null;
  }
  return redisClient;
}

function freshSession(): BotSession {
  return {
    connector: 'any',
    minPowerKw: null,
    operator: null,
    updatedAt: Date.now(),
  };
}

async function getSession(chatId: number): Promise<BotSession> {
  const redis = getRedis();
  if (redis) {
    try {
      const saved = await redis.get<BotSession>(`${SESSION_KEY_PREFIX}${chatId}`);
      if (saved) {
        sessionStore.set(chatId, saved);
        return saved;
      }
    } catch (error) {
      console.error('[telegram] Redis session read failed:', error);
    }
  }
  const cached = sessionStore.get(chatId);
  if (cached) return cached;
  const fresh = freshSession();
  sessionStore.set(chatId, fresh);
  return fresh;
}

async function patchSession(chatId: number, patch: Partial<BotSession>): Promise<BotSession> {
  const s = { ...(await getSession(chatId)), ...patch, updatedAt: Date.now() };
  sessionStore.set(chatId, s);
  const redis = getRedis();
  if (redis) {
    try {
      await redis.set(`${SESSION_KEY_PREFIX}${chatId}`, s, { ex: SESSION_TTL_SECONDS });
    } catch (error) {
      console.error('[telegram] Redis session write failed:', error);
    }
  }
  return s;
}

function locationKeyboard() {
  return {
    keyboard: [[{ text: '⚡ Найти рядом', request_location: true }]],
    resize_keyboard: true,
    one_time_keyboard: false,
    is_persistent: true,
    input_field_placeholder: 'Нажмите «Найти рядом»',
  };
}

function filtersKeyboard(s: BotSession) {
  const on = (v: boolean) => (v ? '✓ ' : '');
  return {
    inline_keyboard: [
      [
        { text: `${on(s.connector === 'ccs2')}CCS2`, callback_data: 'f:conn:ccs2' },
        { text: `${on(s.connector === 'gbt')}GB/T`, callback_data: 'f:conn:gbt' },
      ],
      [
        { text: `${on(s.connector === 'type2')}Медленные AC`, callback_data: 'f:conn:type2' },
        { text: `${on(s.connector === 'any')}Любой DC`, callback_data: 'f:conn:any' },
      ],
      ...(s.connector === 'type2'
        ? [[{ text: 'AC · фильтр мощности не применяется', callback_data: 'f:kw:any' }]]
        : [[
            { text: `${on(s.minPowerKw == null)}Любая`, callback_data: 'f:kw:any' },
            { text: `${on(s.minPowerKw === 50)}50+`, callback_data: 'f:kw:50' },
            { text: `${on(s.minPowerKw === 80)}80+`, callback_data: 'f:kw:80' },
            { text: `${on(s.minPowerKw === 120)}120+`, callback_data: 'f:kw:120' },
            { text: `${on(s.minPowerKw === 150)}150+`, callback_data: 'f:kw:150' },
          ]]),
      [
        { text: `${on(!s.operator)}Все операторы`, callback_data: 'f:op:any' },
        { text: `${on(s.operator === 'malanka')}Malanka`, callback_data: 'f:op:malanka' },
        { text: `${on(s.operator === 'zaryadka')}Zaryadka`, callback_data: 'f:op:zaryadka' },
      ],
      [
        { text: `${on(s.operator === 'forevo')}Forevo`, callback_data: 'f:op:forevo' },
        { text: `${on(s.operator === 'evika')}Evika`, callback_data: 'f:op:evika' },
        { text: `${on(s.operator === 'batteryfly')}BatteryFly`, callback_data: 'f:op:batteryfly' },
      ],
      [
        { text: 'Сбросить фильтры', callback_data: 'f:reset' },
        { text: 'Готово', callback_data: 'f:done' },
      ],
    ],
  };
}

function resultsKeyboard(items: { naviUrl: string; name: string; distanceKm?: number }[]) {
  const rows: any[] = items.map((it, i) => {
    const dist = it.distanceKm != null
      ? (it.distanceKm < 1 ? `${Math.round(it.distanceKm * 1000)} м` : `${it.distanceKm.toFixed(1)} км`)
      : '';
    const shortName = String(it.name || 'Станция').slice(0, 34);
    return [{ text: `${i + 1} · ${shortName}${dist ? ` · ${dist}` : ''}`.slice(0, 60), url: it.naviUrl }];
  });
  rows.push([{ text: '⚙️ Фильтры', callback_data: 'f:menu' }]);
  return { inline_keyboard: rows };
}

function filtersSummary(s: BotSession): string {
  const conn =
    s.connector === 'any'
      ? 'любой DC'
      : s.connector === 'gbt'
        ? 'GB/T'
        : s.connector === 'type2'
          ? 'медленные AC'
          : 'CCS2';
  const kw = s.connector === 'type2' ? 'AC · без порога мощности' : s.minPowerKw == null ? 'любая' : `≥${s.minPowerKw} кВт`;
  const op = s.operator || 'все live';
  return `Разъём: ${conn}\nМощность: ${kw}\nОператор: ${op}`;
}

function filtersPanelText(s: BotSession): string {
  return [
    '⚙️ <b>Фильтры поиска</b>',
    '<i>Выберите параметры. Поиск запустится кнопкой «Найти рядом» внизу.</i>',
    '',
    `<b>Тип зарядки:</b> ${escapeHtml(s.connector === 'any' ? 'любой DC' : s.connector === 'gbt' ? 'GB/T' : s.connector === 'type2' ? 'медленная AC (Type 2)' : 'CCS2')}`,
    `<b>Мощность:</b> ${s.connector === 'type2' ? 'не фильтруется для AC' : s.minPowerKw == null ? 'любая' : `от ${s.minPowerKw} кВт`}`,
    `<b>Оператор:</b> ${escapeHtml(s.operator || 'любой')}`,
  ].join('\n');
}

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"]/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
  })[ch] || ch);
}

function displayOperator(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return 'Оператор не указан';
  const key = raw.toLowerCase().replace(/[\s_-]+/g, '');
  const known: Record<string, string> = {
    malanka: 'Malanka',
    zaryadka: 'Zaryadka',
    forevo: 'Forevo',
    evika: 'Evika',
    batteryfly: 'BatteryFly',
  };
  return known[key] || raw;
}

function formatResults(
  results: Array<{
    name: string;
    distanceKm: number;
    free: number;
    total: number;
    powerKw: number | null;
    operator: string;
    connector: string;
  }>,
  s: BotSession,
): string {
  const filters = [
    s.connector === 'any' ? 'любой DC' : s.connector === 'gbt' ? 'GB/T' : s.connector === 'type2' ? 'медленные AC' : 'CCS2',
    ...(s.connector === 'type2' ? [] : [s.minPowerKw == null ? 'любая мощность' : `${s.minPowerKw}+ кВт`]),
    s.operator || 'все операторы',
  ].join(' · ');

  if (!results.length) {
    return [
      '🔎 <b>Свободных ЭЗС рядом не найдено</b>',
      '',
      'Попробуйте изменить фильтры или нажмите «Найти рядом» внизу, чтобы обновить поиск.',
      '',
      `<i>${escapeHtml(filters)}</i>`,
    ].join('\n');
  }

  const blocks = results.map((r, i) => {
    const dist = r.distanceKm < 1
      ? `${Math.round(r.distanceKm * 1000)} м`
      : `${r.distanceKm.toFixed(1)} км`;
    const power = r.powerKw != null ? ` · ${Math.round(r.powerKw)} кВт` : '';
    const total = r.total > 0 ? `/${r.total}` : '';
    const operator = displayOperator(r.operator);
    return `<b>${i + 1}. ${escapeHtml(r.name)}</b>\n${escapeHtml(operator)} · ${dist}\n🟢 <b>Свободно ${r.free}${total}</b> · ${escapeHtml(r.connector)}${power}`;
  });

  const countLabel = results.length === 1
    ? 'свободная ЭЗС'
    : results.length >= 2 && results.length <= 4
      ? 'свободные ЭЗС'
      : 'свободных ЭЗС';
  return [
    `⚡ <b>${results.length} ${countLabel} рядом</b>`,
    '',
    blocks.join('\n\n'),
    '',
    `<i>Фильтры: ${escapeHtml(filters)}</i>`,
  ].join('\n');
}

function baseUrl(req: any): string {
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
function isType2(label: unknown) {
  const s = String(label ?? '')
    .toLowerCase()
    .replace(/[\s_-]+/g, '')
    .replace('type2c', 'type2');
  // Match AC Type 2 only. Do not classify CCS Combo 2 as a slow Type 2 socket.
  return s === 'type2' || s === 'type2ac' || s === 'actype2';
}
function isFree(status: unknown) {
  const s = String(status ?? '').toLowerCase().trim();
  return s === 'available' || s === 'free' || s === 'availableidle' || s === 'idle';
}


async function handleNearby(req: any, res: any) {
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
    const requestedMinPowerKw =
      body.minPowerKw === null || body.minPowerKw === undefined || body.minPowerKw === ''
        ? null
        : Number(body.minPowerKw);
    const connectors: Connector[] = Array.isArray(body.connectors)
      ? body.connectors
      : body.connectors
        ? String(body.connectors).split(',')
        : ['ccs2', 'gbt'];
    const minPowerKw = connectors.length === 1 && connectors[0] === 'type2' ? null : requestedMinPowerKw;
    const operatorFilter: string[] = Array.isArray(body.operators)
      ? body.operators.map((o: string) => String(o).toLowerCase())
      : body.operators
        ? String(body.operators)
            .split(',')
            .map((s: string) => s.trim().toLowerCase())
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
      const poles = Array.isArray(g.poles) ? g.poles : Array.isArray(g.stations) ? g.stations : [];
      // EVRACE: coordinates live on poles (lat/lng), not on the group
      let glat = Number(g.lat ?? g.latitude);
      let glon = Number(g.lon ?? g.lng ?? g.longitude);
      if (!Number.isFinite(glat) || !Number.isFinite(glon)) {
        for (const p of poles) {
          const plat = Number(p.lat ?? p.latitude);
          const plon = Number(p.lng ?? p.lon ?? p.longitude);
          if (Number.isFinite(plat) && Number.isFinite(plon)) {
            glat = plat;
            glon = plon;
            break;
          }
        }
      }
      if (!Number.isFinite(glat) || !Number.isFinite(glon)) continue;

      const d = haversineKm(lat, lon, glat, glon);
      if (d > radiusKm) continue;

      const operatorRaw = g.operator || g.operator_name || g.network || g.aggregator || poles[0]?.operator || poles[0]?.aggregator || '';
      const op = String(operatorRaw).toLowerCase();
      if (operatorFilter.length && !operatorFilter.some((f) => op.includes(f) || String(g.aggregator || '').toLowerCase().includes(f))) {
        continue;
      }

      const extIds: { op: string; id: string }[] = [];
      for (const p of poles) {
        const ext = String(p.external_id || '').trim();
        if (!ext) continue;
        const pop = String(p.operator || op).toLowerCase();
        const agg = String(p.aggregator || g.aggregator || '').toLowerCase();
        // Live feed key: prefer known LIVE_OPERATORS from operator or aggregator
        const liveOp =
          LIVE_OPERATORS.find((x) => pop.includes(x)) ||
          LIVE_OPERATORS.find((x) => agg.includes(x)) ||
          (LIVE_OPERATORS.includes(op as any) ? op : null);
        if (!liveOp) continue;
        if (!extIds.some((e) => e.id === ext && e.op === liveOp)) {
          extIds.push({ op: liveOp, id: ext });
        }
      }

      const type2Poles = poles.filter((p: any) => {
        const connectorValues = [
          p.type, p.connector, p.connector_type, p.gun_type, p.standard,
          p.gun1_type, p.gun2_type, p.gun3_type, p.gun4_type,
          ...(Array.isArray(p.connectors) ? p.connectors.map((c: any) => c.label ?? c.type ?? c.gun_type) : []),
        ];
        return connectorValues.some(isType2);
      });
      const powerRaw = connectors.length === 1 && connectors[0] === 'type2'
        ? [
            g.type2_power,
            g.ac_power,
            ...type2Poles.flatMap((p: any) => [p.ac_power, p.power_kw, p.power, p.kw]),
          ]
        : [
            g.ccs2_power,
            g.ccs_power,
            g.dc_power,
            g.gbt_power,
            ...poles.map((p: any) => p.dc_power ?? p.power_kw ?? p.power ?? p.kw),
          ];
      const normalizedPower = powerRaw
        .map((v) => Number(v))
        .filter((v) => Number.isFinite(v) && v > 0);
      const powerKw = normalizedPower.length ? Math.max(...normalizedPower) : null;
      if (minPowerKw != null && Number.isFinite(minPowerKw) && (powerKw == null || powerKw < minPowerKw)) {
        continue;
      }

      // Skip groups with no live external ids — cannot verify free status
      if (!extIds.length) continue;

      candidates.push({
        id: String(g.location_id ?? g.slug ?? `${glat},${glon}`),
        name: g.location_name || [g.city, g.address].filter(Boolean).join(', ') || 'Станция',
        address: [g.city, g.address].filter(Boolean).join(', ') || '',
        lat: glat,
        lon: glon,
        operator: operatorRaw,
        distanceKm: d,
        powerKw,
        externalIds: extIds,
      });
    }

    candidates.sort((a, b) => a.distanceKm - b.distanceKm);
    const near = candidates.slice(0, Math.max(limit * 5, 30));

    const byOp: Record<string, string[]> = {};
    for (const c of near) {
      for (const { op, id } of c.externalIds) {
        byOp[op] = byOp[op] || [];
        if (!byOp[op].includes(id)) byOp[op].push(id);
      }
    }

    const liveByExt = new Map<string, { free: number; total: number; matched: string }>();

    const consumePole = (pole: any) => {
      const ext = String(pole.external_id || '').trim();
      if (!ext) return;
      let free = 0;
      let total = 0;
      let matched = 'CCS';

      // New EVRACE shape: connectors[{label, status}]
      const connectorsArr = Array.isArray(pole.connectors) ? pole.connectors : [];
      if (connectorsArr.length) {
        for (const c of connectorsArr) {
          const label = c.label ?? c.type ?? c.gun_type;
          const status = c.status ?? c.rawStatus;
          if (!label) continue;
          const ccs = isCcs(label);
          const gbt = isGbt(label);
          const type2 = isType2(label);
          const want =
            (connectors.includes('ccs2') && ccs) ||
            (connectors.includes('gbt') && gbt) ||
            (connectors.includes('type2') && type2) ||
            connectors.length === 0;
          if (!want) continue;
          total += 1;
          if (isFree(status)) {
            free += 1;
            matched = ccs ? 'CCS' : gbt ? 'GB/T' : type2 ? 'Type 2 AC' : 'DC';
          }
        }
      } else {
        // Legacy gun1..gun4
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
          const type2 = isType2(g.type);
          const want =
            (connectors.includes('ccs2') && ccs) ||
            (connectors.includes('gbt') && gbt) ||
            (connectors.includes('type2') && type2) ||
            connectors.length === 0;
          if (!want) continue;
          total += 1;
          if (isFree(g.status)) {
            free += 1;
            matched = ccs ? 'CCS' : gbt ? 'GB/T' : type2 ? 'Type 2 AC' : 'DC';
          }
        }
        // pole-level status fallback
        if (total === 0 && connectors.includes('type2') && !connectors.includes('ccs2') && !connectors.includes('gbt')) {
          // Type 2 must be explicitly identified; a generic pole status is not enough to classify AC.
        } else if (total === 0 && isFree(pole.status)) {
          free = 1;
          total = 1;
        }
      }

      if (total > 0) {
        const prev = liveByExt.get(ext);
        if (!prev || free > prev.free) liveByExt.set(ext, { free, total, matched });
      }
    };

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
            for (const pole of poles) consumePole(pole);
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
        if (live.free > 0) matched = live.matched;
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
      meta: {
        radiusKm,
        limit,
        minPowerKw,
        connectors,
        operators: operatorFilter,
        candidates: candidates.length,
        liveChecked: liveByExt.size,
      },
    });
  } catch (e) {
    console.error('nearby error', e);
    return res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
}



async function tgApi(method: string, body: Record<string, unknown>) {
  const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json();
}

function connectorsFromSession(s: BotSession): string[] {
  if (s.connector === 'any') return ['ccs2', 'gbt'];
  return [s.connector];
}

async function runSearch(chatId: number, origin: string, location: { lat: number; lon: number }) {
  const s = await getSession(chatId);
  await tgApi('sendMessage', { chat_id: chatId, text: 'Ищу свободные ЭЗС…', reply_markup: locationKeyboard() });

  try {
    const res = await fetch(`${origin}/api/tg?route=nearby`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lat: location.lat,
        lon: location.lon,
        radiusKm: 35,
        limit: 5,
        connectors: connectorsFromSession(s),
        operators: s.operator ? [s.operator] : [],
        minPowerKw: s.minPowerKw,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.ok) {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: `Не удалось выполнить поиск. Попробуйте ещё раз.`,
        reply_markup: locationKeyboard(),
      });
      return;
    }
    const results = data.results || [];
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: formatResults(results, s),
      parse_mode: 'HTML',
      reply_markup: resultsKeyboard(results),
    });
    // Keep the persistent bottom search button available after every result.
  } catch (e) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: 'Не удалось выполнить поиск. Попробуйте ещё раз.',
      reply_markup: locationKeyboard(),
    });
  }
}

async function handleWebhook(req: any, res: any) {
  if (req.method !== 'POST') return res.status(200).send('ok');

  const SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || '';
  const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';

  if (SECRET) {
    const hdr = req.headers['x-telegram-bot-api-secret-token'];
    if (hdr !== SECRET) return res.status(401).json({ error: 'unauthorized' });
  }
  if (!TOKEN) {
    return res.status(500).json({ error: 'TELEGRAM_BOT_TOKEN missing' });
  }

  const origin = baseUrl(req);

  try {
    const update = req.body || {};
    const msg = update.message;
    const cb = update.callback_query;

    if (cb) {
      const chatId = cb.message?.chat?.id as number;
      const data = String(cb.data || '');
      await tgApi('answerCallbackQuery', { callback_query_id: cb.id });

      if (data === 'f:menu') {
        const s = await getSession(chatId);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: filtersPanelText(s),
          parse_mode: 'HTML',
          reply_markup: filtersKeyboard(s),
        });
      } else if (data === 'f:search') {
        await tgApi('sendMessage', { chat_id: chatId, text: 'Нажмите «⚡ Найти рядом» внизу — бот получит вашу текущую геолокацию.', reply_markup: locationKeyboard() });
      } else if (data === 'f:done') {
        const s = await getSession(chatId);
        await tgApi('sendMessage', { chat_id: chatId, text: `Фильтры сохранены: ${filtersSummary(s)}\n\nНажмите «⚡ Найти рядом» внизу.`, reply_markup: locationKeyboard() });
      } else if (data === 'f:reloc') {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: 'Отправьте новую геолокацию:',
          reply_markup: locationKeyboard(),
        });
      } else if (data === 'f:reset') {
        const s = await patchSession(chatId, { connector: 'any', minPowerKw: null, operator: null });
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: filtersPanelText(s),
          parse_mode: 'HTML',
          reply_markup: filtersKeyboard(s),
        });
      } else if (data.startsWith('f:conn:')) {
        const v = data.split(':')[2] as ConnectorFilter;
        const s = await patchSession(chatId, { connector: v, ...(v === 'type2' ? { minPowerKw: null } : {}) });
        await tgApi('editMessageText', {
          chat_id: chatId,
          message_id: cb.message.message_id,
          text: filtersPanelText(s),
          parse_mode: 'HTML',
          reply_markup: filtersKeyboard(s),
        });
      } else if (data.startsWith('f:kw:')) {
        const raw = data.split(':')[2];
        const current = await getSession(chatId);
        const minPowerKw = current.connector === 'type2' || raw === 'any' ? null : Number(raw);
        const s = await patchSession(chatId, { minPowerKw });
        await tgApi('editMessageText', {
          chat_id: chatId,
          message_id: cb.message.message_id,
          text: filtersPanelText(s),
          parse_mode: 'HTML',
          reply_markup: filtersKeyboard(s),
        });
      } else if (data.startsWith('f:op:')) {
        const raw = data.split(':')[2];
        const s = await patchSession(chatId, { operator: raw === 'any' ? null : raw });
        await tgApi('editMessageText', {
          chat_id: chatId,
          message_id: cb.message.message_id,
          text: filtersPanelText(s),
          parse_mode: 'HTML',
          reply_markup: filtersKeyboard(s),
        });
      }
      return res.status(200).json({ ok: true });
    }

    if (msg) {
      const chatId = msg.chat.id as number;
      const text = String(msg.text || '').trim();

      if (msg.location) {
        // Use the fresh coordinates only for this search; do not persist location history.
        await runSearch(chatId, origin, { lat: msg.location.latitude, lon: msg.location.longitude });
        return res.status(200).json({ ok: true });
      }

      if (text === '/start' || text === '/help') {
        const s = await getSession(chatId);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: [
            '⚡ <b>EV Route BY</b>',
            '<b>Свободные зарядки рядом</b>',
            '',
            'Нажмите <b>«Найти рядом»</b> внизу — я определю ваше местоположение и покажу ближайшие свободные ЭЗС.',
            '',
            `<i>Фильтры: ${escapeHtml(filtersSummary(s).replace(/\n/g, ' · '))}</i>`,
            'Фильтры можно изменить кнопкой под результатами или командой /filters.',
          ].join('\n'),
          parse_mode: 'HTML',
          reply_markup: locationKeyboard(),
        });
      } else if (text === '/filters') {
        const s = await getSession(chatId);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: filtersPanelText(s),
          parse_mode: 'HTML',
          reply_markup: filtersKeyboard(s),
        });
      } else if (text === '/free' || text === '⚡ Найти рядом') {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: 'Нажмите кнопку «⚡ Найти рядом» внизу, чтобы передать текущую геолокацию.',
          reply_markup: locationKeyboard(),
        });
      } else {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: 'Для поиска нажмите «⚡ Найти рядом» внизу.',
          reply_markup: locationKeyboard(),
        });
      }
    }

    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('webhook error', e);
    return res.status(200).json({ ok: true });
  }
}

export default async function handler(req: any, res: any) {
  const route = String(req.query?.route || '').toLowerCase();

  if (route === 'nearby') return handleNearby(req, res);
  if (route === 'webhook') return handleWebhook(req, res);

  if (
    req.method === 'POST' &&
    req.body &&
    (req.body.lat != null || req.body.lon != null) &&
    !req.body.update_id &&
    !req.body.message &&
    !req.body.callback_query
  ) {
    return handleNearby(req, res);
  }

  if (req.method === 'POST') return handleWebhook(req, res);

  return res.status(404).json({ error: 'Use ?route=webhook or ?route=nearby' });
}
