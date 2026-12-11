# Установка Telegram-бота EV Route BY

## 1. Создать бота
1. Откройте [@BotFather](https://t.me/BotFather) в Telegram.
2. `/newbot` → имя и username.
3. Скопируйте **token**.

## 2. Добавить файлы в репозиторий
Скопируйте из этого архива в корень проекта:

```
api/chargers/nearby.ts
api/telegram/webhook.ts
bot/session.ts
bot/keyboards.ts
bot/format.ts
```

## 3. Переменные окружения (Vercel / хостинг)
```
TELEGRAM_BOT_TOKEN=<токен от BotFather>
TELEGRAM_WEBHOOK_SECRET=<придумайте длинную случайную строку>
APP_BASE_URL=https://<ваш-домен>
```

## 4. Деплой
Закоммитьте файлы и задеплойте как обычно (Vercel).

Проверка API:
```bash
curl -X POST "https://<домен>/api/chargers/nearby" \
  -H "Content-Type: application/json" \
  -d '{"lat":53.9,"lon":27.55,"limit":3,"connectors":["ccs2"],"minPowerKw":50}'
```

## 5. Привязать webhook
```bash
curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -d "url=https://<домен>/api/telegram/webhook" \
  -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>"
```

Проверка:
```bash
curl "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"
```

## 6. Тест в Telegram
1. Найдите бота по username.
2. `/start` → отправьте геолокацию.
3. Выберите фильтры → «Искать».
4. Нажмите 🧭 у станции.

## Замечания
- Session в памяти: на serverless между инвокациями может сбрасываться. Для продакшена сохраняйте session в Upstash Redis (зависимость уже есть в проекте).
- Поиск опирается на рабочие `/api/evrace/stations` и `/api/evrace/live-status`.
