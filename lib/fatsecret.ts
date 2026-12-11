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
  food_entry_id?:   string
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
// 候補の並べ替え・分量の選択は純粋ロジックとして lib/food-match.ts に分離している。
// ─────────────────────────────────────────────────────────────────────────────
import { rankCandidates, chooseServing, type ChosenServing, type Serving, type Ranked, type RankContext } from './food-match'
export type { ChosenServing } from './food-match'

export type Meal = 'breakfast' | 'lunch' | 'dinner' | 'other'
export const MEALS: Meal[] = ['breakfast', 'lunch', 'dinner', 'other']

export interface FoodCandidate {
  foodId:      string
  name:        string
  brand:       string | null
  foodType:    string | null   // 'Generic' | 'Brand'
  /** 例: "Per 100g - Calories: 52kcal | Fat: 0.17g | Carbs: 13.81g | Protein: 0.26g" */
  description: string
}

interface SearchedFood {
  food_id?: string
  food_name?: string
  food_type?: string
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
      foodType:    x.food_type ?? (x.brand_name ? 'Brand' : null),
      description: x.food_description ?? '',
    }))
}

/**
 * 複数の検索語 (具体的→一般的) で検索して候補を統合し、AI の推定 (kcal/グラム) に
 * 近い順に並べ替える。1 つの検索語が空振りしても他で拾えるので、日本の料理でも当たりやすい。
 * 一部の検索語が失敗しても、他が成功していれば候補を返す。
 */
export async function searchFoodsRanked(
  userId: string, queries: string[], ctx: RankContext, limit = 8,
): Promise<{ candidates: Ranked<FoodCandidate>[]; error: string | null }> {
  const qs = [...new Set(queries.map(q => q.trim()).filter(Boolean))].slice(0, 3)
  const settled = await Promise.allSettled(qs.map(q => searchFoods(userId, q, 6)))
  const seen = new Set<string>()
  const merged: FoodCandidate[] = []
  // 検索語ごとに先頭から交互に取り込み、特定の検索語の結果だけが偏らないようにする。
  const lists = settled.map(r => (r.status === 'fulfilled' ? r.value : []))
  for (let i = 0; i < 6; i++) {
    for (const l of lists) {
      const c = l[i]
      if (c && !seen.has(c.foodId)) { seen.add(c.foodId); merged.push(c) }
    }
  }
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected')
  const error = merged.length === 0 && failed
    ? (failed.reason instanceof Error ? failed.reason.message : String(failed.reason))
    : null
  return { candidates: rankCandidates(merged, ctx).slice(0, limit), error }
}

interface FoodGetResponse {
  food?:  { food_id?: string; food_name?: string; servings?: { serving?: Serving | Serving[] } }
  error?: { code: number; message: string }
}

export async function getServings(userId: string, foodId: string): Promise<Serving[]> {
  const { token, secret } = await getFatSecretToken(userId)
  const data = await callFatSecret('food.get.v2', { food_id: foodId }, token, secret) as FoodGetResponse
  if (data.error) throw new Error(`FatSecret food.get.v2: ${data.error.message}`)
  const sv = data.food?.servings?.serving
  if (!sv) return []
  return Array.isArray(sv) ? sv : [sv]
}

interface FoodDetail {
  food_id?: string; food_name?: string; food_type?: string; brand_name?: string
  servings?: { serving?: Serving | Serving[] }
}

/** food.get.v2 で食品の名前・ブランド・分量一覧を取得する (バーコードで見つけた食品を候補にするため)。 */
async function getFoodCandidate(userId: string, foodId: string): Promise<FoodCandidate | null> {
  const { token, secret } = await getFatSecretToken(userId)
  const data = await callFatSecret('food.get.v2', { food_id: foodId }, token, secret) as { food?: FoodDetail; error?: { message: string } }
  const f = data.food
  if (!f?.food_name) return null
  const sv = f.servings?.serving
  const list = !sv ? [] : Array.isArray(sv) ? sv : [sv]
  // 候補の説明文 ("Per 100g - Calories: …") は、100g の serving があればそれ、なければ先頭の serving から作る。
  const s = list.find(x => /^\s*100\s*g\s*$/i.test(x.measurement_description ?? '')) ?? list[0]
  const description = s
    ? `Per ${s.measurement_description ?? s.serving_description ?? '1 serving'} - Calories: ${Math.round(num(s.calories))}kcal | Fat: ${num(s.fat)}g | Carbs: ${num(s.carbohydrate)}g | Protein: ${num(s.protein)}g`
    : ''
  return {
    foodId:      f.food_id ?? foodId,
    name:        f.food_name,
    brand:       f.brand_name ?? null,
    foodType:    f.food_type ?? (f.brand_name ? 'Brand' : null),
    description,
  }
}

export type BarcodeLookup =
  | { status: 'hit'; candidate: FoodCandidate }
  | { status: 'miss' }          // 検索できたが未登録
  | { status: 'unavailable' }   // Premier 未契約などで API 自体が使えない (OFF へフォールバックする)

/**
 * FatSecret のバーコード検索 (food.find_id_for_barcode)。Premier 限定で、無料プランでは
 * エラーになるため、失敗は例外にせず 'unavailable' として返す。barcode は GTIN-13 (13 桁)。
 */
export async function findFoodByBarcode(userId: string, gtin13: string): Promise<BarcodeLookup> {
  try {
    const { token, secret } = await getFatSecretToken(userId)
    const data = await callFatSecret('food.find_id_for_barcode', { barcode: gtin13 }, token, secret) as {
      food_id?: { value?: string } | string
      error?: { code: number; message: string }
    }
    if (data.error) return data.error.code === 211 ? { status: 'miss' } : { status: 'unavailable' }
    const id = typeof data.food_id === 'object' ? data.food_id?.value : data.food_id
    // 見つからないときは food_id "0" が返ることがある。
    if (!id || id === '0') return { status: 'miss' }
    const candidate = await getFoodCandidate(userId, id)
    return candidate ? { status: 'hit', candidate } : { status: 'miss' }
  } catch (e) {
    // 未連携の場合は呼び出し側で扱えるよう再送出し、それ以外 (権限不足など) は利用不可扱いにする。
    if (e instanceof Error && e.message === 'FatSecret not connected') throw e
    return { status: 'unavailable' }
  }
}

/** 登録した場合にどう記録されるか (serving・倍数・kcal) を、登録せずに計算する。 */
export async function previewFood(userId: string, foodId: string, grams: number | null): Promise<ChosenServing | null> {
  return chooseServing(await getServings(userId, foodId), grams)
}

export interface NewEntry {
  foodId:    string
  name:      string          // 日記に表示される名前
  grams:     number | null   // 推定グラム数 (不明なら 1 serving)
  meal:      Meal
  dateInt:   number          // days since epoch (JST 日付)
}

/**
 * 登録済みの food entry を food_entries.get で読み戻し、FatSecret 上の実際のカロリーを返す。
 * 登録内容と日記の実際の値が食い違っていないか確認するために使う (取得できなければ null)。
 */
export async function readBackEntryKcal(userId: string, dateInt: number, entryId: string): Promise<number | null> {
  try {
    const { token, secret } = await getFatSecretToken(userId)
    const data = await callFatSecret('food_entries.get', { date: String(dateInt) }, token, secret) as FoodEntriesResponse
    const fe = data.food_entries
    if (!fe || typeof fe === 'string' || !fe.food_entry) return null
    const list = Array.isArray(fe.food_entry) ? fe.food_entry : [fe.food_entry]
    const hit = list.find(x => x.food_entry_id === entryId)
    return hit ? Math.round(num(hit.calories)) : null
  } catch {
    return null
  }
}

/** 1 品を food diary に登録する。戻り値は登録された内容 (確認表示用)。 */
export async function createFoodEntry(userId: string, e: NewEntry): Promise<ChosenServing & { entryId: string | null; actualKcal: number | null }> {
  const chosen = await previewFood(userId, e.foodId, e.grams)
  if (!chosen) throw new Error('この食品には登録可能な分量(serving)がありません')

  const { token, secret } = await getFatSecretToken(userId)
  const data = await callFatSecret('food_entry.create', {
    food_id:         e.foodId,
    food_entry_name: e.name.slice(0, 100),
    serving_id:      chosen.servingId,
    // serving の倍数ではなく「serving の単位での数量」を渡す (food-match.ts の ChosenServing 参照)。
    number_of_units: String(chosen.entryUnits),
    meal:            e.meal,
    date:            String(e.dateInt),
  }, token, secret) as { food_entry_id?: { value?: string } | string; error?: { code: number; message: string } }
  if (data.error) throw new Error(`FatSecret food_entry.create: ${data.error.message}`)
  const id = typeof data.food_entry_id === 'object' ? data.food_entry_id?.value : data.food_entry_id
  // 読み戻して、FatSecret 上の実際のカロリーを確認する (想定とのずれを画面で警告するため)。
  const actualKcal = id ? await readBackEntryKcal(userId, e.dateInt, id) : null
  return { ...chosen, entryId: id ?? null, actualKcal }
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
