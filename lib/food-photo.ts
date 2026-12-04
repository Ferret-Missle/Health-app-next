// 食事写真 → 品目リスト (Gemini 画像入力)。FatSecret への登録用に、
// 日本語名・FatSecret 検索用の英語名・推定グラム数・推定カロリーを返す。
import { chat, type LlmConfig, type LlmResult } from './groq'
import type { Meal } from './fatsecret'

export interface PhotoItem {
  name:        string        // 日本語の料理/食品名 (日記に表示)
  queries:     string[]      // FatSecret 検索用の英語名 (具体的→一般的, 1〜2個)
  query:       string        // = queries[0] (確認画面の検索欄の初期値)
  grams:       number | null // 推定グラム数
  kcal:        number | null // AI の推定カロリー (確認用の目安)
}

export interface PhotoAnalysis {
  meal:   Meal | null
  items:  PhotoItem[]
  result: LlmResult
}

const SYSTEM = `あなたは日本の食事に詳しい管理栄養士です。食事写真に写っている料理・食品を、食事日記に登録できる粒度で列挙し、量とカロリーを推定します。

【品目の分け方】
- 1品ごとに分ける (例: ご飯 / 味噌汁 / 焼き鮭)。ひと皿の複合料理 (カレーライス、牛丼等) は1品でよい。
- 写っていないものは足さない。食べ物が写っていなければ items は空配列。

【各項目】
- name: 日本語の一般的な名称。
- queries: FatSecret (米国の食品DB・英語) で検索する英語名を1〜2個。1つ目は具体的 (例: "beef bowl gyudon")、2つ目は一般的な上位語 (例: "beef and rice")。ブランド名は入れない。調理法 (fried, grilled, boiled) を含める。
- grams: 盛り付け全体の重量 (調理後・可食部) の推定グラム数。
- kcal: その量のカロリー推定。**日本の一般的な栄養成分値を基準にする**。

【量の推定の目安】 皿・茶碗・箸・コップなど写真内の物と比べて大きさを判断する。
- ご飯: 小盛100g/普通150g(約250kcal)/大盛230g。おにぎり1個100g前後(約170kcal)。
- 味噌汁1杯 150g(約40kcal)。食パン6枚切1枚60g(約160kcal)。
- 牛丼並 約400g(約650kcal)。カレーライス1皿 約400g(約700kcal)。ラーメン1杯 約500g(500〜700kcal)。
- 焼き魚1切れ 80g前後、鶏むね/もも肉1枚 200〜250g(生)。卵1個 50g(約75kcal)。
- 数量が分かる食品 (餃子〇個、唐揚げ〇個) は個数×1個の重さで合計する。

【出力】 JSON のみ (説明文・コードフェンス禁止)。meal は時間帯の手がかりがなければ null、あれば breakfast / lunch / dinner / other。
{"meal":"lunch","items":[{"name":"牛丼","queries":["beef bowl gyudon","beef and rice"],"grams":400,"kcal":650}]}`

function toNum(v: unknown): number | null {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null
}

function parseJson(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  try { return JSON.parse(t) } catch { /* 前後に余計な文があった場合 */ }
  const a = t.indexOf('{'), b = t.lastIndexOf('}')
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1))
  throw new Error('AIの応答を解釈できませんでした')
}

/** dataUrl: data:image/jpeg;base64,... */
export async function analyzeFoodPhoto(dataUrl: string, note: string | undefined, cfg: LlmConfig): Promise<PhotoAnalysis> {
  const result = await chat([
    { role: 'system', content: SYSTEM },
    { role: 'user', content: [
      { type: 'text', text: note?.trim() ? `この食事を解析してください。補足: ${note.trim().slice(0, 200)}` : 'この食事を解析してください。' },
      { type: 'image_url', image_url: { url: dataUrl } },
    ] },
  ], cfg)

  const raw = parseJson(result.text) as { meal?: unknown; items?: unknown }
  const meals: Meal[] = ['breakfast', 'lunch', 'dinner', 'other']
  const meal = meals.includes(raw.meal as Meal) ? (raw.meal as Meal) : null
  const items: PhotoItem[] = (Array.isArray(raw.items) ? raw.items : [])
    .map((x): PhotoItem | null => {
      const o = x as Record<string, unknown>
      const name = typeof o.name === 'string' ? o.name.trim() : ''
      if (!name) return null
      const raw = Array.isArray(o.queries) ? o.queries : (typeof o.query === 'string' ? [o.query] : [])
      const queries = raw.filter((q): q is string => typeof q === 'string' && q.trim() !== '').map(q => q.trim()).slice(0, 2)
      if (queries.length === 0) queries.push(name)
      return { name, queries, query: queries[0], grams: toNum(o.grams), kcal: toNum(o.kcal) }
    })
    .filter((x): x is PhotoItem => x !== null)
    .slice(0, 10)
  return { meal, items, result }
}
