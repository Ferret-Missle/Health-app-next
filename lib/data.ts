import { selectBurnFactor } from './forecast'

/**
 * Google Watch's reported calorie burn is treated as possibly over-estimated, so
 * all calculations use this fraction of it (80%). The as-reported (100%) values
 * are kept alongside as `burnRaw` / `dRaw` / `cumRaw` for comparison on charts.
 */
export const GOOGLE_BURN_FACTOR = 0.8;

export interface DayData {
  dt: Date;
  md: string;    // "6/20"
  dom: number;
  mon: number;
  yr: number;
  dow: number;
  burn: number;        // burn used for all calculations = burnRaw × GOOGLE_BURN_FACTOR (80%)
  burnRaw: number;     // Google Health as-reported burn (100%)
  burnFactor: number;  // factor applied to burnRaw (default GOOGLE_BURN_FACTOR; may be calibrated from the user's record)
  intake: number;      // as-logged intake (0 = not logged)
  intakeEst?: number;  // provisional intake used for `d` when this day was not logged (past-2-month logged average)
  d: number;     // balance = burn - (intake, or intakeEst when unlogged)  [80% burn]
  dRaw: number;  // balance using burnRaw (100%), for comparison only
  w: number;     // weight kg
  bf: number;    // body fat %
  p: number;     // protein g
  f: number;     // fat g
  cc: number;    // carbs g
  cum: number;   // cumulative balance [80% burn]
  cumRaw: number; // cumulative balance using burnRaw (100%), for comparison only
  steps?: number;  // optional: only populated from DB rows (not seed mock)
  sleep?: number;  // optional: sleep minutes, from DB rows
  hr?: number;     // optional: daily average heart rate (bpm), from DB rows (0 = no data)
  foods?: string;  // optional: that day's logged food names, from DB rows
}

function gen(): DayData[] {
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const N = 120;
  const today = new Date(2026, 5, 20); // June 20, 2026
  // Seed mock has no Google-reported raw value, so the raw burn is the mock value itself.
  const arr: Omit<DayData, 'cum' | 'cumRaw'>[] = [];

  for (let i = N - 1; i >= 0; i--) {
    const dt = new Date(today);
    dt.setDate(today.getDate() - i);
    const burnRaw = Math.round(2180 + rnd() * 470);
    const burn    = Math.round(burnRaw * GOOGLE_BURN_FACTOR);
    const intake  = Math.round(1720 + rnd() * 560);
    const d    = burn - intake;
    const dRaw = burnRaw - intake;
    const w  = Math.round((81.0  - (N - 1 - i) * 0.047 + (rnd() - 0.5) * 0.62) * 10) / 10;
    const bf = Math.round((27.5  - (N - 1 - i) * 0.014 + (rnd() - 0.5) * 0.4)  * 10) / 10;
    const p  = Math.round(intake * (0.24 + rnd() * 0.04) / 4);
    const f  = Math.round(intake * (0.26 + rnd() * 0.04) / 9);
    const cc = Math.round(intake * (0.46 + rnd() * 0.04) / 4);
    arr.push({
      dt,
      md:  `${dt.getMonth() + 1}/${dt.getDate()}`,
      dom: dt.getDate(),
      mon: dt.getMonth(),
      yr:  dt.getFullYear(),
      dow: dt.getDay(),
      burn, burnRaw, burnFactor: GOOGLE_BURN_FACTOR, intake, d, dRaw, w, bf, p, f, cc,
    });
  }

  let cum = 0, cumRaw = 0;
  return arr.map(x => ({ ...x, cum: (cum += x.d), cumRaw: (cumRaw += x.dRaw) }));
}

export const DATA: DayData[] = gen();

/** A daily_data row as returned from the DB (snake_case, numerics may be strings). */
export interface DailyRow {
  date:           string;        // 'YYYY-MM-DD' (JST calendar date)
  burn_kcal:      number | null;
  steps:          number | null;
  heart_rate_avg: number | null;
  sleep_min:      number | null;
  weight_kg:      number | string | null;
  body_fat_pct:   number | string | null;
  intake_kcal:    number | null;
  p_g:            number | string | null;
  f_g:            number | string | null;
  c_g:            number | string | null;
  foods?:         string | null;
}

/** Lookback (days) for the provisional intake of unlogged days. */
const IMPUTE_WINDOW_DAYS = 60;

const num = (v: number | string | null | undefined): number => {
  const n = typeof v === 'string' ? parseFloat(v) : v;
  return n == null || Number.isNaN(n) ? 0 : n;
};

/**
 * Convert DB rows (one per JST date) into the DayData[] shape the UI consumes.
 * Rows are expected sorted ascending by date. cum (cumulative balance) is
 * recomputed across the returned window, matching the seed generator's logic.
 */
export function rowsToDayData(rows: DailyRow[], factor: number = GOOGLE_BURN_FACTOR): DayData[] {
  let cum = 0, cumRaw = 0;
  const todayJst = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
  const ts = rows.map(r => Date.parse(`${r.date}T00:00:00Z`));
  const kcal = rows.map(r => num(r.intake_kcal));
  // Unlogged past days would otherwise look like a 0-kcal day (falsely large
  // surplus). Use the mean of logged days in the preceding 2 months instead;
  // fall back to the mean of all logged days when nothing precedes.
  const loggedAll = kcal.filter(v => v > 0);
  const overall = loggedAll.length ? loggedAll.reduce((a, b) => a + b, 0) / loggedAll.length : 0;
  const provisional = (i: number): number => {
    let sum = 0, n = 0;
    for (let j = i - 1; j >= 0 && ts[i] - ts[j] <= IMPUTE_WINDOW_DAYS * 86400000; j--) {
      if (kcal[j] > 0) { sum += kcal[j]; n++; }
    }
    return n ? Math.round(sum / n) : Math.round(overall);
  };
  return rows.map((r, i) => {
    // 'YYYY-MM-DD' -> local Date at midnight (treat the string as the calendar date)
    const [yr, mon, dom] = r.date.split('-').map(Number);
    const dt = new Date(yr, mon - 1, dom);
    const burnRaw = num(r.burn_kcal);
    const burn    = Math.round(burnRaw * factor);
    const intake = kcal[i];
    // Today is still in progress, so it is left as-is.
    const intakeEst = intake > 0 || burnRaw <= 0 || r.date >= todayJst ? 0 : provisional(i);
    const used = intakeEst > 0 ? intakeEst : intake;
    const d    = burn - used;      // 80% burn: used for all calculations
    const dRaw = burnRaw - used;   // 100% burn: comparison only
    cum    += d;
    cumRaw += dRaw;
    return {
      dt,
      md:  `${dt.getMonth() + 1}/${dt.getDate()}`,
      dom: dt.getDate(),
      mon: dt.getMonth(),
      yr:  dt.getFullYear(),
      dow: dt.getDay(),
      burn,
      burnRaw,
      burnFactor: factor,
      intake,
      ...(intakeEst > 0 ? { intakeEst } : {}),
      d,
      dRaw,
      w:  num(r.weight_kg),
      bf: num(r.body_fat_pct),
      p:  num(r.p_g),
      f:  num(r.f_g),
      cc: num(r.c_g),
      cum,
      cumRaw,
      steps: num(r.steps),
      sleep: num(r.sleep_min),
      hr: num(r.heart_rate_avg),
      foods: r.foods ?? undefined,
    };
  });
}

/**
 * DB rows -> DayData[] using the burn factor selected from the user's own record
 * (see selectBurnFactor in lib/forecast.ts). Falls back to GOOGLE_BURN_FACTOR.
 */
export function rowsToCalibratedDayData(rows: DailyRow[]): DayData[] {
  const base = rowsToDayData(rows, GOOGLE_BURN_FACTOR)
  const { factor } = selectBurnFactor(base, GOOGLE_BURN_FACTOR)
  return factor === GOOGLE_BURN_FACTOR ? base : rowsToDayData(rows, factor)
}

export function movingAvg(arr: number[], k: number): number[] {
  return arr.map((_, i) => {
    const a = arr.slice(Math.max(0, i - k + 1), i + 1);
    return a.reduce((s, v) => s + v, 0) / a.length;
  });
}

/**
 * Days remaining until a goal date (YYYY-MM-DD), measured in whole JST calendar
 * days. Clamped to a minimum of 1 so past-due dates don't break daily-target /
 * trajectory math (we treat an overdue goal as "1 day left").
 */
export function daysUntil(tgtDate: string, now: Date = new Date()): number {
  const target = new Date(`${tgtDate}T00:00:00+09:00`).getTime()
  // Start of today in JST.
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000)
  jst.setUTCHours(0, 0, 0, 0)
  const todayJst = jst.getTime() - 9 * 60 * 60 * 1000
  const diff = Math.round((target - todayJst) / 86400000)
  return Math.max(1, diff)
}

/** Safe `.toFixed`: tolerates undefined/null/NaN (renders as 0) so a missing
 *  value never crashes the whole render tree. */
export function fx(n: number | null | undefined, digits = 1): string {
  return (typeof n === 'number' && Number.isFinite(n) ? n : 0).toFixed(digits)
}
