// 食事写真 → 品目リスト (Gemini 画像入力)。FatSecret への登録用に、
// 日本語名・FatSecret 検索用の英語名・推定グラム数・推定カロリーを返す。
import { chat, type LlmConfig, type LlmResult } from './groq'
import type { Meal } from './fatsecret'

export interface PhotoItem {
  name:        string        // 日本語の料理/食品名 (日記に表示)
  query:       string        // FatSecret 検索用の英語名 (例: "chicken curry rice")
  grams:       number | null // 推定グラム数
  kcal:        number | null // AI の推定カロリー (確認用の目安)
}

export interface PhotoAnalysis {
  meal:   Meal | null
  items:  PhotoItem[]
  result: LlmResult
}

const SYSTEM = `あなたは管理栄養士です。食事写真に写っている料理・食品を、食事日記に登録できる粒度で列挙します。
- 1品ごとに分ける (例: ご飯 / 味噌汁 / 焼き鮭)。ひと皿の複合料理 (カレーライス等) は1品でよい。
- 写っていないものは推測で足さない。食べ物が写っていなければ items を空配列にする。
- name: 日本語の一般的な名称。
- query: FatSecret の食品DBで検索するための英語名 (一般的な語。ブランド名は含めない)。
- grams: 写真から見た盛り付け量の推定グラム数 (数値)。
- kcal: その量の推定カロリー (数値)。
- meal: 時間帯の手がかりがなければ null、あれば breakfast / lunch / dinner / other。
出力は JSON のみ (説明文・コードフェンス禁止):
{"meal":"lunch","items":[{"name":"カレーライス","query":"chicken curry with rice","grams":350,"kcal":620}]}`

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
      const query = typeof o.query === 'string' ? o.query.trim() : ''
      if (!name) return null
      return { name, query: query || name, grams: toNum(o.grams), kcal: toNum(o.kcal) }
    })
    .filter((x): x is PhotoItem => x !== null)
    .slice(0, 10)
  return { meal, items, result }
}
