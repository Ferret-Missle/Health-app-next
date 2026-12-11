// Open Food Facts (https://world.openfoodfacts.org) でバーコードから商品情報を引く。
// FatSecret のバーコード検索 (Premier 限定・日本データは地域追加が必要) で見つからないときの
// フォールバック。OFF は商品名・内容量・栄養成分を持つが、FatSecret の food_id は持たないので、
// ここで得た商品名・kcal・グラムを使って FatSecret を名前検索する (lib/fatsecret.ts)。

export interface OffProduct {
  barcode: string
  name:    string            // 表示用の商品名 (日本語優先)
  nameEn:  string | null     // 英語名 (FatSecret の検索語に使う)
  brand:   string | null
  grams:   number | null     // 1 回分 (serving) のグラム数。なければ内容量
  kcal:    number | null     // grams ぶんのカロリー
  per100gKcal: number | null
}

interface OffResponse {
  status?: number
  product?: {
    product_name?:    string
    product_name_ja?: string
    product_name_en?: string
    generic_name?:    string
    brands?:          string
    serving_quantity?: number | string
    product_quantity?: number | string
    nutriments?: Record<string, number | string | undefined>
  }
}

const pos = (v: unknown): number | null => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : null
}
const clean = (s: string | undefined): string | null => {
  const t = (s ?? '').trim()
  return t ? t : null
}

/** OFF のレスポンスから OffProduct を作る (通信と分離してテストしやすくしている)。 */
export function parseOffProduct(barcode: string, d: OffResponse): OffProduct | null {
  const p = d.product
  if (d.status !== 1 || !p) return null
  const nameJa = clean(p.product_name_ja)
  const name = nameJa ?? clean(p.product_name) ?? clean(p.generic_name)
  if (!name) return null
  const brand = clean(p.brands?.split(',')[0])
  const nameEn = clean(p.product_name_en)

  const n = p.nutriments ?? {}
  const per100gKcal = pos(n['energy-kcal_100g'])
  const grams = pos(p.serving_quantity) ?? pos(p.product_quantity)
  const servingKcal = pos(n['energy-kcal_serving'])
  // 1 回分のグラムが serving_quantity のときだけ serving の kcal を採用し、
  // それ以外は 100g あたりを grams に換算する。
  const kcal = p.serving_quantity && servingKcal ? servingKcal
    : per100gKcal && grams ? Math.round(per100gKcal * grams / 100)
    : null
  return { barcode, name, nameEn, brand, grams, kcal, per100gKcal }
}

/** バーコードで OFF を検索。見つからない/通信失敗は null (呼び出し側は手動検索へ誘導する)。 */
export async function lookupOpenFoodFacts(barcode: string): Promise<OffProduct | null> {
  // OFF のコードは先頭ゼロ埋めなしで登録されているものが多いので、13 桁 → 先頭 0 を外した形の順に試す。
  const variants = [...new Set([barcode, barcode.replace(/^0+/, '')])].filter(Boolean)
  const fields = 'product_name,product_name_ja,product_name_en,generic_name,brands,serving_quantity,product_quantity,nutriments'
  for (const code of variants) {
    try {
      const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=${fields}`, {
        headers: { 'User-Agent': 'HealthApp/1.0 (barcode lookup)' },
        signal: AbortSignal.timeout(8000),
        cache: 'no-store',
      })
      if (!res.ok) continue
      const product = parseOffProduct(barcode, await res.json() as OffResponse)
      if (product) return product
    } catch {
      // タイムアウト・通信失敗は次のバリアント/未登録扱いにする
    }
  }
  return null
}
