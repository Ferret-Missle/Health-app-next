// 食品候補の並べ替え・分量(serving)の選択。FatSecret への通信を伴わない純粋なロジック。
//
// 精度改善の要点:
//  - AI が推定した「kcal ÷ グラム = 熱量密度」と、候補の food_description
//    ("Per 100g - Calories: 130kcal | ...") から求めた密度を比べ、近い候補を上位にする
//    (ご飯の検索で油っぽい炒飯が先頭に来る、といった取り違えを減らす)。
//  - ブランド品より一般食品 (Generic) を優先する。
//  - 登録時は、グラムが分かる serving (g/ml) なら必ず推定グラムで按分する。

const OZ_G = 28.3495

function num(v: string | number | null | undefined): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

// ── food_description の解析 ──────────────────────────────────────────────────
export interface ParsedDescription {
  kcal:    number            // 説明文中の serving あたりカロリー
  perG:    number | null     // その serving のグラム数 (g/ml/oz で分かる場合のみ)
  perLabel: string           // 例: "100g" / "1 cup" / "1 serving"
}

/** "Per 100g - Calories: 52kcal | Fat: ..." を解析する。解析できなければ null。 */
export function parseDescription(desc: string): ParsedDescription | null {
  const m = /^Per\s+(.+?)\s+-\s+Calories:\s*([\d.,]+)\s*kcal/i.exec(desc.trim())
  if (!m) return null
  const label = m[1]
  const kcal = num(m[2].replace(/,/g, ''))
  let perG: number | null = null
  // "100g" / "240 ml" / "3oz"、または "1 cup (240g)" のような括弧書き
  const direct = /^([\d.]+)\s*(g|ml|oz)$/i.exec(label) ?? /\(\s*([\d.]+)\s*(g|ml|oz)\s*\)/i.exec(label)
  if (direct) {
    const a = num(direct[1])
    const u = direct[2].toLowerCase()
    perG = a > 0 ? (u === 'oz' ? a * OZ_G : a) : null   // ml は水の密度 (1ml≈1g) で近似
  }
  return { kcal, perG, perLabel: label }
}

// ── 候補の並べ替え ───────────────────────────────────────────────────────────
export interface RankableCandidate {
  description: string
  foodType?:   string | null   // FatSecret の food_type: 'Generic' | 'Brand'
}
export type Ranked<T> = T & { estKcal: number | null }

export interface RankContext {
  aiKcal: number | null   // AI が推定したカロリー
  grams:  number | null   // AI/ユーザーの推定グラム数
}

/**
 * 候補を「AI の推定に近い順」に並べ替える。estKcal は、候補の説明文から推定グラム数
 * 分に換算したカロリー (換算できない候補は null)。
 */
export function rankCandidates<T extends RankableCandidate>(cands: T[], ctx: RankContext): Ranked<T>[] {
  const aiDensity = ctx.aiKcal && ctx.grams ? ctx.aiKcal / ctx.grams : null
  const scored = cands.map((c, i) => {
    const p = parseDescription(c.description)
    const density = p?.perG ? p.kcal / p.perG : null
    const estKcal = p?.perG && ctx.grams ? Math.round(p.kcal * ctx.grams / p.perG) : null

    let score = i * 0.12                                   // 検索の関連度順を基本にする
    if (c.foodType === 'Generic') score -= 0.3             // 一般食品を優先
    if (aiDensity != null) {
      if (density != null && density > 0) score += Math.min(2, Math.abs(Math.log(density / aiDensity)))
      else score += 0.4                                    // 密度が分からない候補は中立寄りの減点
    }
    return { c: { ...c, estKcal } as Ranked<T>, score }
  })
  return scored.sort((a, b) => a.score - b.score).map(x => x.c)
}

// ── 分量(serving)の選択 ──────────────────────────────────────────────────────
export interface Serving {
  serving_id?:              string
  serving_description?:     string
  metric_serving_amount?:   string
  metric_serving_unit?:     string
  measurement_description?: string
  number_of_units?:         string
  calories?:                string
  protein?:                 string
  fat?:                     string
  carbohydrate?:            string
}

export interface ChosenServing {
  servingId:    string
  /** serving の何倍か (表示と kcal 計算用)。例: 100 g の serving に対し 250 g → 2.5 */
  units:        number
  /**
   * food_entry.create に渡す number_of_units。FatSecret ではこれは「serving の倍数」ではなく
   * 「serving の単位での数量」: "100 g" の serving に 250 g 登録するなら 250 (2.5 ではない。
   * 2.5 を送ると 2.5 g として記録される)。"1 cup" なら 1.5 = 1.5 カップ。
   */
  entryUnits:   number
  kcal:         number   // 登録される推定カロリー
  protein:      number
  fat:          number
  carbs:        number
  servingLabel: string
  /** false = グラムに換算できず「1 serving」で登録する (量が反映されない)。 */
  exact:        boolean
}

function servingGrams(s: Serving): number | null {
  const a = num(s.metric_serving_amount)
  if (a <= 0) return null
  const u = (s.metric_serving_unit ?? '').toLowerCase()
  if (u === 'g' || u === 'ml') return a   // ml は 1ml≈1g で近似
  if (u === 'oz') return a * OZ_G
  return null
}

/**
 * 推定グラム数に合わせて serving と number_of_units を決める。
 * 優先順: 純粋なグラム serving ("100 g") > 他の g/ml serving ("1 cup (240g)" 等) > 先頭 serving×1。
 *
 * serving の栄養値 (calories 等) は「serving.number_of_units 個ぶん」(例: "100 g" なら 100 g、
 * "1 cup" なら 1 カップ) の値。登録する数量 entryUnits は serving の単位で数える。
 */
export function chooseServing(servings: Serving[], grams: number | null): ChosenServing | null {
  const usable = servings.filter(s => s.serving_id)
  if (usable.length === 0) return null

  let s: Serving | undefined
  let exact = false
  if (grams && grams > 0) {
    const pureGram = usable.find(x => servingGrams(x) != null && /^\s*[\d.]*\s*g\s*$/i.test(x.measurement_description ?? ''))
    s = pureGram ?? usable.find(x => servingGrams(x) != null)
    exact = s != null
  }
  if (!s) s = usable[0]

  const ns = num(s.number_of_units) > 0 ? num(s.number_of_units) : 1   // serving が表す数量 (100 g なら 100)
  const g  = servingGrams(s)
  // 1 serving (ns 個ぶん) = g グラム。推定グラムに換算できるならそれで、できなければ 1 serving。
  let entryUnits = exact && grams && g ? (grams / g) * ns : ns
  entryUnits = Math.max(0.01, Math.round(entryUnits * 100) / 100)
  const units = entryUnits / ns                              // serving の何倍か
  const r1 = (v: number) => Math.round(v * units * 10) / 10
  return {
    servingId:    s.serving_id!,
    units:        Math.round(units * 1000) / 1000,
    entryUnits,
    kcal:         Math.round(num(s.calories) * units),
    protein:      r1(num(s.protein)),
    fat:          r1(num(s.fat)),
    carbs:        r1(num(s.carbohydrate)),
    servingLabel: s.serving_description ?? '',
    exact:        exact || !(grams && grams > 0),   // グラム不明で 1 serving なら「意図どおり」
  }
}
