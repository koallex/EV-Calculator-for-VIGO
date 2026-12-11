import type { BotSession } from './session';

export function locationKeyboard() {
  return {
    keyboard: [[{ text: '📍 Моя геолокация', request_location: true }]],
    resize_keyboard: true,
    one_time_keyboard: true,
  };
}

export function filtersKeyboard(s: BotSession) {
  const mark = (on: boolean) => (on ? '✓ ' : '');
  return {
    inline_keyboard: [
      [
        { text: `${mark(s.connector === 'ccs2')}CCS2`, callback_data: 'f:conn:ccs2' },
        { text: `${mark(s.connector === 'gbt')}GB/T`, callback_data: 'f:conn:gbt' },
        { text: `${mark(s.connector === 'any')}Любой DC`, callback_data: 'f:conn:any' },
      ],
      [
        { text: `${mark(s.minPowerKw == null)}кВт любая`, callback_data: 'f:kw:any' },
        { text: `${mark(s.minPowerKw === 50)}≥50`, callback_data: 'f:kw:50' },
        { text: `${mark(s.minPowerKw === 80)}≥80`, callback_data: 'f:kw:80' },
        { text: `${mark(s.minPowerKw === 120)}≥120`, callback_data: 'f:kw:120' },
      ],
      [
        { text: `${mark(!s.operator)}Оператор: любой`, callback_data: 'f:op:any' },
      ],
      [
        { text: `${mark(s.operator === 'malanka')}Malanka`, callback_data: 'f:op:malanka' },
        { text: `${mark(s.operator === 'zaryadka')}Zaryadka`, callback_data: 'f:op:zaryadka' },
        { text: `${mark(s.operator === 'evika')}Evika`, callback_data: 'f:op:evika' },
      ],
      [
        { text: '✅ Искать', callback_data: 'f:search' },
        { text: '🔄 Сброс фильтров', callback_data: 'f:reset' },
      ],
    ],
  };
}

export function resultsKeyboard(
  items: { naviUrl: string; name: string }[],
) {
  const rows = items.map((it, i) => [
    {
      text: `🧭 ${i + 1}. ${it.name.slice(0, 28)}`,
      url: it.naviUrl,
    },
  ]);
  rows.push([{ text: '🔄 Обновить поиск', callback_data: 'f:search' } as any]);
  rows.push([{ text: '⚙️ Фильтры', callback_data: 'f:menu' } as any]);
  return { inline_keyboard: rows };
}
