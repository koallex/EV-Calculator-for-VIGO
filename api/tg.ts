/**
 * Telegram webhook + nearby free chargers (single Vercel function).
 * Rewrites: /api/telegram/webhook → ?route=webhook, /api/chargers/nearby → ?route=nearby
 */

type Connector = 'ccs2' | 'gbt' | 'type2';
type ConnectorFilter = 'ccs2' | 'gbt' | 'type2' | 'any';

const LIVE_OPERATORS = ['forevo', 'malanka', 'zaryadka', 'batteryfly', 'evika'] as const;

interface BotSession {
  lat?: number;
  lon?: number;
  connector: ConnectorFilter;
  minPowerKw: number | null;
  operator: string | null;
  updatedAt: number;
}

const sessionStore = new Map<number, BotSession>();

function getSession(chatId: number): BotSession {
  const s = sessionStore.get(chatId);
  if (s) return s;
  const fresh: BotSession = {
    connector: 'any',
    minPowerKw: null,
    operator: null,
    updatedAt: Date.now(),
  };
  sessionStore.set(chatId, fresh);
  return fresh;
}

function patchSession(chatId: number, patch: Partial<BotSession>): BotSession {
  const s = { ...getSession(chatId), ...patch, updatedAt: Date.now() };
  sessionStore.set(chatId, s);
  return s;
}

function locationKeyboard() {
  return {
    keyboard: [
      [{ text: '📍 Отправить геолокацию', request_location: true }],
      [{ text: '🔍 Искать у последней точки' }],
    ],
    resize_keyboard: true,
    one_time_keyboard: false,
  };
}

function filtersKeyboard(s: BotSession) {
  const on = (v: boolean) => (v ? '✓ ' : '');
  return {
    inline_keyboard: [
      [
        { text: `${on(s.connector === 'ccs2')}CCS2`, callback_data: 'f:conn:ccs2' },
        { text: `${on(s.connector === 'gbt')}GB/T`, callback_data: 'f:conn:gbt' },
        { text: `${on(s.connector === 'any')}Любой DC`, callback_data: 'f:conn:any' },
      ],
      [
        { text: `${on(s.minPowerKw == null)}Любая`, callback_data: 'f:kw:any' },
        { text: `${on(s.minPowerKw === 50)}50+`, callback_data: 'f:kw:50' },
        { text: `${on(s.minPowerKw === 80)}80+`, callback_data: 'f:kw:80' },
        { text: `${on(s.minPowerKw === 120)}120+`, callback_data: 'f:kw:120' },
        { text: `${on(s.minPowerKw === 150)}150+`, callback_data: 'f:kw:150' },
      ],
      [{ text: `${on(!s.operator)}Все операторы`, callback_data: 'f:op:any' }],
      [
        { text: `${on(s.operator === 'malanka')}Malanka`, callback_data: 'f:op:malanka' },
        { text: `${on(s.operator === 'zaryadka')}Zaryadka`, callback_data: 'f:op:zaryadka' },
        { text: `${on(s.operator === 'forevo')}Forevo`, callback_data: 'f:op:forevo' },
      ],
      [
        { text: `${on(s.operator === 'evika')}Evika`, callback_data: 'f:op:evika' },
        { text: `${on(s.operator === 'batteryfly')}BatteryFly`, callback_data: 'f:op:batteryfly' },
      ],
      [{ text: '⚡ Показать свободные ЭЗС', callback_data: 'f:search' }],
      [
        { text: 'Сбросить', callback_data: 'f:reset' },
        { text: '📍 Изменить точку', callback_data: 'f:reloc' },
      ],
    ],
  };
}

function resultsKeyboard(items: { naviUrl: string; name: string; distanceKm?: number }[]) {
  const rows: any[] = items.map((it, i) => {
    const dist =
      it.distanceKm != null
        ? it.distanceKm < 1
          ? `${Math.round(it.distanceKm * 1000)}м`
          : `${it.distanceKm.toFixed(1)}км`
        : '';
    const label = `${i + 1}. ${dist ? dist + ' · ' : ''}${it.name}`.slice(0, 60);
    return [{ text: `🧭 ${label}`, url: it.naviUrl }];
  });
  rows.push([
    { text: '🔄 Обновить', callback_data: 'f:search' },
    { text: '⚙️ Фильтры', callback_data: 'f:menu' },
  ]);
  rows.push([{ text: '📍 Другая геолокация', callback_data: 'f:reloc' }]);
  return { inline_keyboard: rows };
}

function filtersSummary(s: BotSession): string {
  const conn =
    s.connector === 'any'
      ? 'любой DC'
      : s.connector === 'gbt'
        ? 'GB/T'
        : s.connector === 'type2'
          ? 'Type2'
          : 'CCS2';
  const kw = s.minPowerKw == null ? 'любая' : `≥${s.minPowerKw} кВт`;
  const op = s.operator || 'все live';
  return `Разъём: ${conn}\nМощность: ${kw}\nОператор: ${op}`;
}

function filtersPanelText(s: BotSession): string {
  return [
    '⚙️ <b>Настройки поиска</b>',
    '<i>Нажимайте на параметры, чтобы выбрать подходящие.</i>',
    '',
    '<b>Сейчас выбрано</b>',
    `🔌 Разъём: ${escapeHtml(s.connector === 'any' ? 'любой DC' : s.connector === 'gbt' ? 'GB/T' : s.connector === 'type2' ? 'Type 2' : 'CCS2')}`,
    `⚡ Мощность: ${s.minPowerKw == null ? 'любая' : `от ${s.minPowerKw} кВт`}`,
    `🏢 Оператор: ${escapeHtml(s.operator || 'любой')}`,
  ].join('\n');
}

function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"]/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
  })[ch] || ch);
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
  const filters = filtersSummary(s)
    .split('\n')
    .map((line) => `  · ${escapeHtml(line)}`)
    .join('\n');

  if (!results.length) {
    return [
      '🔎 <b>Поблизости пока нет свободных ЭЗС</b>',
      '',
      'По текущим параметрам свободные коннекторы не найдены.',
      '',
      '<b>Ваш поиск</b>',
      filters,
      '',
      'Попробуйте выбрать другой разъём, снизить минимальную мощность или снять ограничение по оператору.',
    ].join('\n');
  }

  const blocks = results.map((r, i) => {
    const dist = r.distanceKm < 1
      ? `${Math.round(r.distanceKm * 1000)} м`
      : `${r.distanceKm.toFixed(1)} км`;
    const power = r.powerKw != null ? ` · до ${Math.round(r.powerKw)} кВт` : '';
    const total = r.total > 0 ? `/${r.total}` : '';
    return [
      `<b>${i + 1}. ${escapeHtml(r.name)}</b>`,
      `📍 ${dist} от вас`,
      `🟢 <b>${r.free}${total}</b> свободно · ${escapeHtml(r.connector)}${power}`,
      `🏢 ${escapeHtml(r.operator || 'Оператор не указан')}`,
    ].join('\n');
  });

  return [
    `⚡ <b>Найдено свободных ЭЗС: ${results.length}</b>`,
    '<i>Данные о доступности получены в live-режиме</i>',
    '',
    blocks.join('\n\n────────────\n\n'),
    '',
    '<b>Параметры поиска</b>',
    filters,
    '',
    'Нажмите кнопку под станцией, чтобы построить маршрут.',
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

      const op = String(g.operator || g.aggregator || '').toLowerCase();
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

      const powerRaw = [
        g.ccs2_power,
        g.ccs_power,
        g.dc_power,
        g.gbt_power,
        ...poles.map((p: any) => p.dc_power ?? p.power_kw ?? p.power ?? p.kw ?? p.ac_power),
      ]
        .map((v) => Number(v))
        .filter((v) => Number.isFinite(v) && v > 0);
      const powerKw = powerRaw.length ? Math.max(...powerRaw) : null;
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
        operator: g.operator || g.aggregator || poles[0]?.operator || '',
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
          const want =
            (connectors.includes('ccs2') && ccs) ||
            (connectors.includes('gbt') && gbt) ||
            (connectors.includes('type2') && /type\s*2|type2/i.test(String(label))) ||
            connectors.length === 0;
          if (!want) continue;
          total += 1;
          if (isFree(status)) {
            free += 1;
            matched = ccs ? 'CCS' : gbt ? 'GB/T' : 'DC';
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
        // pole-level status fallback
        if (total === 0 && isFree(pole.status)) {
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

async function runSearch(chatId: number, origin: string) {
  const s = getSession(chatId);
  if (s.lat == null || s.lon == null) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: 'Сначала отправьте геолокацию 📍',
      reply_markup: locationKeyboard(),
    });
    return;
  }

  await tgApi('sendMessage', { chat_id: chatId, text: 'Ищу свободные станции…' });

  try {
    const res = await fetch(`${origin}/api/tg?route=nearby`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        lat: s.lat,
        lon: s.lon,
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
        text: `Не удалось получить станции: ${data.error || res.status}`,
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
  } catch (e) {
    await tgApi('sendMessage', {
      chat_id: chatId,
      text: `Ошибка поиска: ${e instanceof Error ? e.message : String(e)}`,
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
        const s = getSession(chatId);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: filtersPanelText(s),
          parse_mode: 'HTML',
          reply_markup: filtersKeyboard(s),
        });
      } else if (data === 'f:search') {
        await runSearch(chatId, origin);
      } else if (data === 'f:reloc') {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: 'Отправьте новую геолокацию:',
          reply_markup: locationKeyboard(),
        });
      } else if (data === 'f:reset') {
        const s = patchSession(chatId, { connector: 'any', minPowerKw: null, operator: null });
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: 'Фильтры сброшены.\n' + filtersSummary(s),
          reply_markup: filtersKeyboard(s),
        });
      } else if (data.startsWith('f:conn:')) {
        const v = data.split(':')[2] as ConnectorFilter;
        const s = patchSession(chatId, { connector: v });
        await tgApi('editMessageText', {
          chat_id: chatId,
          message_id: cb.message.message_id,
          text: filtersPanelText(s),
          parse_mode: 'HTML',
          reply_markup: filtersKeyboard(s),
        });
      } else if (data.startsWith('f:kw:')) {
        const raw = data.split(':')[2];
        const minPowerKw = raw === 'any' ? null : Number(raw);
        const s = patchSession(chatId, { minPowerKw });
        await tgApi('editMessageText', {
          chat_id: chatId,
          message_id: cb.message.message_id,
          text: filtersPanelText(s),
          parse_mode: 'HTML',
          reply_markup: filtersKeyboard(s),
        });
      } else if (data.startsWith('f:op:')) {
        const raw = data.split(':')[2];
        const s = patchSession(chatId, { operator: raw === 'any' ? null : raw });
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
        patchSession(chatId, { lat: msg.location.latitude, lon: msg.location.longitude });
        const s = getSession(chatId);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '📍 <b>Местоположение получено</b>\nНастройте параметры и запустите поиск свободных ЭЗС.\n\n<b>Параметры поиска</b>\n' + filtersSummary(s),
          parse_mode: 'HTML',
          reply_markup: filtersKeyboard(s),
        });
        return res.status(200).json({ ok: true });
      }

      if (text === '/start' || text === '/help') {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text:
            '⚡ <b>EV Route BY</b>\n<b>Свободные зарядки рядом</b>\n\n' +
            'Найду ближайшие ЭЗС с доступными коннекторами по актуальным данным операторов.\n\n' +
            '<b>Как это работает</b>\n' +
            '1. Отправьте свою геолокацию.\n' +
            '2. Выберите разъём, мощность и оператора.\n' +
            '3. Получите список свободных станций и откройте маршрут.\n\n' +
            '<i>Live-статусы: Malanka · Zaryadka · Forevo · Evika · BatteryFly</i>\n\n' +
            '/free — начать новый поиск',
          parse_mode: 'HTML',
          reply_markup: locationKeyboard(),
        });
      } else if (text === '/free') {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: 'Отправьте текущую геолокацию:',
          reply_markup: locationKeyboard(),
        });
      } else if (text.includes('Искать у последней') || text === '🔍 Искать') {
        await runSearch(chatId, origin);
      } else {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: 'Отправьте геолокацию кнопкой ниже или /free',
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
