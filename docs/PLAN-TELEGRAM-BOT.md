# План: Telegram-бот «Ближайшая свободная ЭЗС» (EV Route BY)

## Цель
Бот принимает геолокацию и параметры (разъём, оператор, мин. мощность), ищет **свободные** станции по live-данным EVRACE и отдаёт список с кнопкой **Навигатор**.

## Сценарий пользователя
1. `/start` — краткая справка + кнопка «Отправить геолокацию».
2. `/free` или кнопка «🔍 Искать» — запрос локации (если ещё нет).
3. Пользователь шлёт 📍 location.
4. Бот показывает **фильтры** (inline):
   - Разъём: CCS2 | GB/T | Type2 | Любой DC
   - Мощность: Любая | ≥50 | ≥80 | ≥120 | ≥150
   - Оператор: Любой | Malanka | Zaryadka | Evika | BatteryFly | Forevo
5. «✅ Искать» → ответ списком 5 станций.
6. У каждой: `🧭 Навигатор` (URL Яндекс.Карт / geo:).
7. «🔄 Обновить» — повторный поиск с теми же фильтрами и последней точкой.

## Архитектура
```
Telegram → webhook POST /api/telegram/webhook
                ↓
         bot session (chatId → filters + last lat/lon)
                ↓
         GET/POST /api/chargers/nearby  (общий API)
                ↓
         /api/evrace/stations + /api/evrace/live-status
```

Веб-приложение и бот используют **один** nearby API.

## Этапы
| # | Задача | Результат |
|---|--------|-----------|
| 1 | BotFather: создать бота, получить `TELEGRAM_BOT_TOKEN` | токен |
| 2 | Задеплоить `api/chargers/nearby` | HTTP поиск |
| 3 | Задеплоить `api/telegram/webhook` | приём update |
| 4 | `setWebhook` на `https://<domain>/api/telegram/webhook` | связь с TG |
| 5 | Проверить /start → локация → фильтры → список | MVP |
| 6 | (опц.) Redis/Upstash для session на serverless | устойчивость |
| 7 | (опц.) Подписка «уведомить когда освободится» | v2 |

## Переменные окружения
```
TELEGRAM_BOT_TOKEN=123456:ABC...
TELEGRAM_WEBHOOK_SECRET=random_string   # проверка заголовка
APP_BASE_URL=https://your-app.vercel.app
```

## Безопасность
- Webhook только с `X-Telegram-Bot-Api-Secret-Token` == `TELEGRAM_WEBHOOK_SECRET`.
- Не логировать токен.
- Rate-limit по chatId (простой in-memory / KV).

## Ограничения
- Live-статус только у операторов EVRACE (см. LIVE_OPERATORS).
- Без геолокации от пользователя поиск невозможен.
- Serverless: in-memory session сбрасывается при холодном старте → для продакшена Upstash Redis (уже есть `@upstash/redis` в проекте).
