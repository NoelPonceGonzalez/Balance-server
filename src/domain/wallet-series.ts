/** Series de valor de una cartera: cálculo puro (sin base de datos ni configuración), probado por separado. */
import { roundMoney } from './finance.js';

export interface SeriesPoint {
  day: string;
  eur: number;
}

export interface Track {
  values: Map<string, number>;
  current: number;
}

export function combineSeries(lines: Track[], today: string): SeriesPoint[] {
  const days = new Set<string>([today]);
  for (const line of lines) {
    for (const day of line.values.keys()) {
      if (day <= today) days.add(day);
    }
  }
  const ordered = [...days].sort();
  const carried = lines.map(() => 0);
  const started = lines.map(() => false);
  const out: SeriesPoint[] = [];
  for (const day of ordered) {
    let sum = 0;
    lines.forEach((line, index) => {
      if (day === today) {
        carried[index] = line.current;
        started[index] = true;
      } else if (line.values.has(day)) {
        carried[index] = line.values.get(day) || 0;
        started[index] = true;
      }
      if (started[index]) sum += carried[index];
    });
    if (started.some(Boolean)) out.push({ day, eur: roundMoney(sum) });
  }
  return out;
}
