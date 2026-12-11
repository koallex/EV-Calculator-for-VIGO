import type { BotSession } from './session';

export function filtersSummary(s: BotSession): string {
  const conn =
    s.connector === 'any' ? 'любой DC' : s.connector === 'gbt' ? 'GB/T' : s.connector === 'type2' ? 'Type2' : 'CCS2';
  const kw = s.minPowerKw == null ? 'любая' : `≥${s.minPowerKw} кВт`;
  const op = s.operator || 'любой';
  return `Разъём: ${conn}\nМощность: ${kw}\nОператор: ${op}`;
}

export function formatResults(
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
  if (!results.length) {
    return (
      'Свободных станций по заданным фильтрам не найдено.\n\n' +
      filtersSummary(s) +
      '\n\nПопробуйте ослабить мощность или выбрать «любой» оператор.'
    );
  }
  const lines = [
    `⚡ Свободные рядом · ${results.length}`,
    filtersSummary(s),
    '',
  ];
  results.forEach((r, i) => {
    const dist =
      r.distanceKm < 1 ? `${Math.round(r.distanceKm * 1000)} м` : `${r.distanceKm.toFixed(1)} км`;
    const pwr = r.powerKw != null ? ` · ~${Math.round(r.powerKw)} кВт` : '';
    lines.push(
      `${i + 1}. ${r.name}`,
      `   ${dist} · ${r.connector} свободно ${r.free}${r.total ? `/${r.total}` : ''}${pwr}`,
      `   ${r.operator || '—'}`,
      '',
    );
  });
  lines.push('Нажмите 🧭 чтобы открыть маршрут в навигаторе.');
  return lines.join('\n');
}
