/**
 * Telegram Bot webhook for EV Route BY — nearest free chargers.
 *
 * Setup:
 * 1. @BotFather → /newbot → TELEGRAM_BOT_TOKEN
 * 2. TELEGRAM_WEBHOOK_SECRET = random string
 * 3. APP_BASE_URL = https://your-domain
 * 4. curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
 *      -d "url=https://your-domain/api/telegram/webhook" \
 *      -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>"
 */
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { getSession, patchSession, type BotSession } from '../../bot/session';
import { filtersKeyboard, locationKeyboard, resultsKeyboard } from '../../bot/keyboards';
import { filtersSummary, formatResults } from '../../bot/format';

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || '';
const APP = (process.env.APP_BASE_URL || '').replace(/\/$/, '');

async function tg(method: string, body: Record<string, unknown>) {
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

async function runSearch(chatId: number) {
  const s = getSession(chatId);
  if (s.lat == null || s.lon == null) {
    await tg('sendMessage', {
      chat_id: chatId,
      text: 'Сначала отправьте геолокацию 📍',
      reply_markup: locationKeyboard(),
    });
    return;
  }

  await tg('sendMessage', { chat_id: chatId, text: 'Ищу свободные станции…' });

  const res = await fetch(`${APP}/api/chargers/nearby`, {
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
    await tg('sendMessage', {
      chat_id: chatId,
      text: `Не удалось получить станции: ${data.error || res.status}`,
    });
    return;
  }

  const results = data.results || [];
  await tg('sendMessage', {
    chat_id: chatId,
    text: formatResults(results, s),
    reply_markup: resultsKeyboard(results),
  });
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') return res.status(200).send('ok');

  if (SECRET) {
    const hdr = req.headers['x-telegram-bot-api-secret-token'];
    if (hdr !== SECRET) return res.status(401).json({ error: 'unauthorized' });
  }

  if (!TOKEN || !APP) {
    return res.status(500).json({ error: 'TELEGRAM_BOT_TOKEN or APP_BASE_URL missing' });
  }

  try {
    const update = req.body || {};
    const msg = update.message;
    const cb = update.callback_query;

    if (cb) {
      const chatId = cb.message?.chat?.id as number;
      const data = String(cb.data || '');
      await tg('answerCallbackQuery', { callback_query_id: cb.id });

      if (data === 'f:menu') {
        const s = getSession(chatId);
        await tg('sendMessage', {
          chat_id: chatId,
          text: 'Фильтры:\n' + filtersSummary(s),
          reply_markup: filtersKeyboard(s),
        });
      } else if (data === 'f:search') {
        await runSearch(chatId);
      } else if (data === 'f:reset') {
        const s = patchSession(chatId, { connector: 'ccs2', minPowerKw: 80, operator: null });
        await tg('sendMessage', {
          chat_id: chatId,
          text: 'Фильтры сброшены.\n' + filtersSummary(s),
          reply_markup: filtersKeyboard(s),
        });
      } else if (data.startsWith('f:conn:')) {
        const v = data.split(':')[2] as BotSession['connector'];
        const s = patchSession(chatId, { connector: v });
        await tg('editMessageReplyMarkup', {
          chat_id: chatId,
          message_id: cb.message.message_id,
          reply_markup: filtersKeyboard(s),
        });
      } else if (data.startsWith('f:kw:')) {
        const raw = data.split(':')[2];
        const minPowerKw = raw === 'any' ? null : Number(raw);
        const s = patchSession(chatId, { minPowerKw });
        await tg('editMessageReplyMarkup', {
          chat_id: chatId,
          message_id: cb.message.message_id,
          reply_markup: filtersKeyboard(s),
        });
      } else if (data.startsWith('f:op:')) {
        const raw = data.split(':')[2];
        const s = patchSession(chatId, { operator: raw === 'any' ? null : raw });
        await tg('editMessageReplyMarkup', {
          chat_id: chatId,
          message_id: cb.message.message_id,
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
        await tg('sendMessage', {
          chat_id: chatId,
          text:
            'Локация принята.\nНастройте фильтры и нажмите «Искать».\n\n' + filtersSummary(s),
          reply_markup: filtersKeyboard(s),
        });
        return res.status(200).json({ ok: true });
      }

      if (text === '/start' || text === '/help') {
        await tg('sendMessage', {
          chat_id: chatId,
          text:
            'EV Route BY — поиск ближайших свободных ЭЗС по Беларуси.\n\n' +
            '1. Отправьте геолокацию\n' +
            '2. Выберите разъём, мощность, оператора\n' +
            '3. Получите список и откройте навигатор\n\n' +
            'Команды: /free — новый поиск',
          reply_markup: locationKeyboard(),
        });
      } else if (text === '/free') {
        await tg('sendMessage', {
          chat_id: chatId,
          text: 'Отправьте текущую геолокацию:',
          reply_markup: locationKeyboard(),
        });
      } else {
        await tg('sendMessage', {
          chat_id: chatId,
          text: 'Отправьте геолокацию или /free',
          reply_markup: locationKeyboard(),
        });
      }
    }

    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error(e);
    return res.status(200).json({ ok: true }); // always 200 to Telegram
  }
}
