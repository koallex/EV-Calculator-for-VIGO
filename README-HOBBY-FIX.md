# Фикс лимита Hobby (12 Serverless Functions)

## Было
12 функций уже заняты. Бот добавлял ещё 2 → деплой в Production блокируется.

## Стало
- `api/auth.ts` — login / logout / me / register в **одной** функции
- `api/tg.ts` — webhook бота + nearby в **одной** функции
- `vercel.json` — rewrites, старые URL работают как раньше

## Что сделать на GitHub

### 1. Добавить / заменить файлы
- `api/auth.ts` (новый)
- `api/tg.ts` (новый)
- `bot/session.ts`, `bot/keyboards.ts`, `bot/format.ts` (если ещё нет)
- `vercel.json` (заменить целиком)

### 2. УДАЛИТЬ эти файлы (важно — иначе счётчик не упадёт)
- `api/auth/login.ts`
- `api/auth/logout.ts`
- `api/auth/me.ts`
- `api/auth/register.ts`
- `api/chargers/nearby.ts` (если добавляли)
- `api/telegram/webhook.ts` (если добавляли)

Папку `api/_lib/` **не** трогать.

### 3. Commit → push → дождаться Production Ready

### 4. Счётчик функций после фикса (~10)
admin/users, analytics/visit, auth, cron/evrace-refresh,
evrace/live-status, stations, tariffs, osm/stations, user/data, tg

## Webhook URL (без изменений для Telegram)
https://ВАШ-ДОМЕН/api/telegram/webhook
