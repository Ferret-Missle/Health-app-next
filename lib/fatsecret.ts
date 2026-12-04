// FatSecret food diary reader (read-only, per FR-1.3).
// Pulls food_entries.get for each JST day and aggregates intake kcal + P/F/C.
import { callFatSecret, getFatSecretToken } from './fatsecret-auth'

const JST_OFFSET_MS = 9 * 3600 * 1000
const DAY_MS = 86400000

// FatSecret date_int = number of days since 1970-01-01.
// We attribute to JST calendar days.
function jstDateInt(ms: number): number {
  return Math.floor((ms + JST_OFFSET_MS) / DAY_MS)
}
function dateIntToStr(dateInt: number): string {
  return new Date(dateInt * DAY_MS).toISOString().slice(0, 10)
}

// food_entries.get response: { food_entries: { food_entry: entry | entry[] } }
// or { food_entries: "" } when the day has no entries.
interface FoodEntry {
  food_entry_name?: string
  calories?:        string
  protein?:         string
  fat?:             string
  carbohydrate?:    string
}
interface FoodEntriesResponse {
  food_entries?: { food_entry?: FoodEntry | FoodEntry[] } | string
  error?: { code: number; message: string }
}

function num(v: string | undefined): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

export interface DailyIntakeData {
  date:       string
  intakeKcal: number | null
  pG:         number | null
  fG:         number | null
  cG:         number | null
  foods:      string | null   // logged food names summarized as "name×count, …"
}

/** Summarize logged food names as "name×count, …" (most-eaten first), so advice
 *  can reference what was actually eaten. Caps length to keep the prompt small. */
function summarizeFoods(entries: FoodEntry[]): string | null {
  const counts = new Map<string, number>()
  for (const e of entries) {
    const name = e.food_entry_name?.trim()
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  if (counts.size === 0) return null
  const parts = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, n]) => (n > 1 ? `${name}×${n}` : name))
  const joined = parts.join(', ')
  return joined.length > 300 ? joined.slice(0, 297) + '…' : joined
}

async function fetchOneDay(
  dateInt: number,
  token: string,
  secret: string,
): Promise<DailyIntakeData | null> {
  const data = await callFatSecret(
    'food_entries.get',
    { date: dateInt.toString() },
    token,
    secret,
  ) as FoodEntriesResponse

  if (data.error) throw new Error(`FatSecret food_entries.get: ${data.error.message}`)

  const fe = data.food_entries
  if (!fe || typeof fe === 'string' || !fe.food_entry) return null

  const entries = Array.isArray(fe.food_entry) ? fe.food_entry : [fe.food_entry]
  if (entries.length === 0) return null

  let kcal = 0, p = 0, f = 0, c = 0
  for (const e of entries) {
    kcal += num(e.calories)
    p    += num(e.protein)
    f    += num(e.fat)
    c    += num(e.carbohydrate)
  }

  return {
    date:       dateIntToStr(dateInt),
    intakeKcal: Math.round(kcal),
    pG:         Math.round(p * 10) / 10,
    fG:         Math.round(f * 10) / 10,
    cG:         Math.round(c * 10) / 10,
    foods:      summarizeFoods(entries),
  }
}

// Fetch intake for [startMs, endMs) one JST day at a time (FatSecret has no range
// query; food_entries.get is per-day). Days are fetched in small parallel batches
// to keep the total time well under the function timeout, while bounding
// concurrency so we don't trip FatSecret's rate limits. Empty days are skipped.
const FS_CONCURRENCY = 5

export async function fetchIntakeData(userId: string, startMs: number, endMs: number): Promise<DailyIntakeData[]> {
  const { token, secret } = await getFatSecretToken(userId)
  const startInt = jstDateInt(startMs)
  const endInt   = jstDateInt(endMs - 1)  // inclusive last JST day

  const dateInts: number[] = []
  for (let di = startInt; di <= endInt; di++) dateInts.push(di)

  const out: DailyIntakeData[] = []
  for (let i = 0; i < dateInts.length; i += FS_CONCURRENCY) {
    const batch = dateInts.slice(i, i + FS_CONCURRENCY)
    const results = await Promise.all(batch.map(di => fetchOneDay(di, token, secret)))
    for (const day of results) if (day) out.push(day)
  }
  return out.sort((a, b) => a.date.localeCompare(b.date))
}

// ─────────────────────────────────────────────────────────────────────────────
// Food diary writer (写真から食事を登録)。food_entry.create は OAuth1 のユーザー
// トークンで署名して呼ぶ (読み取りと同じ連携を流用)。
// ─────────────────────────────────────────────────────────────────────────────

export type Meal = 'breakfast' | 'lunch' | 'dinner' | 'other'
export const MEALS: Meal[] = ['breakfast', 'lunch', 'dinner', 'other']

export interface FoodCandidate {
  foodId:      string
  name:        string
  brand:       string | null
  /** 例: "Per 100g - Calories: 52kcal | Fat: 0.17g | Carbs: 13.81g | Protein: 0.26g" */
  description: string
}

interface SearchedFood {
  food_id?: string
  food_name?: string
  brand_name?: string
  food_description?: string
}
interface FoodsSearchResponse {
  foods?: { food?: SearchedFood | SearchedFood[] } | string
  error?: { code: number; message: string }
}

/** foods.search で食品候補を取得 (上位 max 件)。 */
export async function searchFoods(userId: string, query: string, max = 5): Promise<FoodCandidate[]> {
  const q = query.trim()
  if (!q) return []
  const { token, secret } = await getFatSecretToken(userId)
  const data = await callFatSecret(
    'foods.search',
    { search_expression: q, max_results: String(max), page_number: '0' },
    token, secret,
  ) as FoodsSearchResponse
  if (data.error) throw new Error(`FatSecret foods.search: ${data.error.message}`)

  const f = data.foods
  if (!f || typeof f === 'string' || !f.food) return []
  const list = Array.isArray(f.food) ? f.food : [f.food]
  return list
    .filter(x => x.food_id && x.food_name)
    .map(x => ({
      foodId:      x.food_id!,
      name:        x.food_name!,
      brand:       x.brand_name ?? null,
      description: x.food_description ?? '',
    }))
}

interface Serving {
  serving_id?:            string
  serving_description?:   string
  metric_serving_amount?: string
  metric_serving_unit?:   string
  measurement_description?: string
  number_of_units?:       string
  calories?:              string
  protein?:               string
  fat?:                   string
  carbohydrate?:          string
}
interface FoodGetResponse {
  food?:  { food_id?: string; food_name?: string; servings?: { serving?: Serving | Serving[] } }
  error?: { code: number; message: string }
}

export interface ChosenServing {
  servingId:    string
  units:        number   // number_of_units to register
  kcal:         number   // 登録される推定カロリー
  protein:      number
  fat:          number
  carbs:        number
  servingLabel: string
}

/**
 * 食品の serving 一覧から、推定グラム数に最も合う serving を選び number_of_units を計算する。
 * g 単位の serving (例: "100 g") があればグラムで按分、なければ最初の serving を grams が
 * 分かる範囲でそのまま 1 食分として扱う。
 */
export function chooseServing(servings: Serving[], grams: number | null): ChosenServing | null {
  if (servings.length === 0) return null
  const metricG = (s: Serving) => s.metric_serving_unit === 'g' && num(s.metric_serving_amount) > 0
  // 「100 g」「1 g」のような純粋なグラム serving を最優先 (按分が正確)。
  const gram = servings.find(s => metricG(s) && /^\s*\d*\.?\d*\s*g\s*$/i.test(s.measurement_description ?? s.serving_description ?? ''))
    ?? servings.find(metricG)
  let s: Serving, units: number
  if (gram && grams && grams > 0) {
    s = gram
    units = grams / num(gram.metric_serving_amount)
  } else {
    s = servings[0]
    units = 1
  }
  units = Math.max(0.01, Math.round(units * 100) / 100)
  // serving の栄養値はその serving 1 つ分。登録する number_of_units は serving の倍数。
  const k = units
  return {
    servingId:    s.serving_id!,
    units,
    kcal:         Math.round(num(s.calories) * k),
    protein:      Math.round(num(s.protein) * k * 10) / 10,
    fat:          Math.round(num(s.fat) * k * 10) / 10,
    carbs:        Math.round(num(s.carbohydrate) * k * 10) / 10,
    servingLabel: s.serving_description ?? '',
  }
}

export async function getServings(userId: string, foodId: string): Promise<Serving[]> {
  const { token, secret } = await getFatSecretToken(userId)
  const data = await callFatSecret('food.get.v2', { food_id: foodId }, token, secret) as FoodGetResponse
  if (data.error) throw new Error(`FatSecret food.get.v2: ${data.error.message}`)
  const sv = data.food?.servings?.serving
  if (!sv) return []
  return Array.isArray(sv) ? sv : [sv]
}

export interface NewEntry {
  foodId:    string
  name:      string          // 日記に表示される名前
  grams:     number | null   // 推定グラム数 (不明なら 1 serving)
  meal:      Meal
  dateInt:   number          // days since epoch (JST 日付)
}

/** 1 品を food diary に登録する。戻り値は登録された内容 (確認表示用)。 */
export async function createFoodEntry(userId: string, e: NewEntry): Promise<ChosenServing & { entryId: string | null }> {
  const servings = await getServings(userId, e.foodId)
  const chosen = chooseServing(servings, e.grams)
  if (!chosen) throw new Error('この食品には登録可能な分量(serving)がありません')

  const { token, secret } = await getFatSecretToken(userId)
  const data = await callFatSecret('food_entry.create', {
    food_id:         e.foodId,
    food_entry_name: e.name.slice(0, 100),
    serving_id:      chosen.servingId,
    number_of_units: String(chosen.units),
    meal:            e.meal,
    date:            String(e.dateInt),
  }, token, secret) as { food_entry_id?: { value?: string } | string; error?: { code: number; message: string } }
  if (data.error) throw new Error(`FatSecret food_entry.create: ${data.error.message}`)
  const id = typeof data.food_entry_id === 'object' ? data.food_entry_id?.value : data.food_entry_id
  return { ...chosen, entryId: id ?? null }
}

/** 今日 (JST) の date_int。 */
export function todayJstDateInt(): number {
  return jstDateInt(Date.now())
}
export function jstDateIntFromStr(ymd: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return null
  const t = Date.parse(`${ymd}T00:00:00Z`)
  return Number.isFinite(t) ? Math.floor(t / DAY_MS) : null
}
