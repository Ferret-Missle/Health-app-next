// バーコードで商品名だけ分かった場合に、FatSecret 検索用の英語名・量・kcal を AI (テキストのみ) で推定する。
import { chat, type LlmConfig, type LlmResult } from './groq'

export interface ProductGuess {
  name:    string          // 日記に表示する短い日本語名
  queries: string[]        // FatSecret 検索用の英語名 (具体的→一般的, 1〜2個)
  grams:   number | null   // 1 パッケージ (1 個) の重量の推定
  kcal:    number | null   // その量のカロリー推定 (確認用の目安)
  result:  LlmResult
}

const SYSTEM = `あなたは日本のコンビニ・スーパーの食品に詳しい管理栄養士です。バーコード(JAN)から見つかった商品の出品タイトル(販促文言や容量が混ざっていることがある)から、食事日記に登録するための情報を推定します。

- name: 商品名を短い日本語に整える (ブランド名・容量・販促文言は除く。例: "ツナマヨおにぎり")。
- queries: FatSecret (米国の食品DB・英語) で検索する英語名を1〜2個。1つ目は具体的 (例: "tuna mayo rice ball onigiri")、2つ目は一般的な上位語 (例: "rice ball")。ブランド名は入れない。
- grams: 1個(1パッケージ)の可食部の重量の推定グラム数。タイトルに内容量があればそれを使う。
- kcal: その量のカロリー。**日本の一般的な栄養成分値を基準にする**。分からない場合は無理に推定せず null。

【出力】 JSON のみ (説明文・コードフェンス禁止)。
{"name":"ツナマヨおにぎり","queries":["tuna mayo rice ball onigiri","rice ball"],"grams":110,"kcal":230}`

const toNum = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null
}

function parseJson(text: string): Record<string, unknown> {
  const t = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  try { return JSON.parse(t) } catch { /* 前後に余計な文があった場合 */ }
  const a = t.indexOf('{'), b = t.lastIndexOf('}')
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1))
  throw new Error('AIの応答を解釈できませんでした')
}

/** 商品名の候補 (出品タイトルなど) から、検索用の情報を推定する。 */
export async function guessProduct(titles: string[], cfg: LlmConfig): Promise<ProductGuess> {
  const result = await chat([
    { role: 'system', content: SYSTEM },
    { role: 'user', content: `商品名の候補:\n${titles.map(t => `- ${t}`).join('\n')}` },
  ], cfg)
  const o = parseJson(result.text)
  const name = typeof o.name === 'string' ? o.name.trim() : ''
  const queries = (Array.isArray(o.queries) ? o.queries : [])
    .filter((q): q is string => typeof q === 'string' && q.trim() !== '').map(q => q.trim()).slice(0, 2)
  if (!name && queries.length === 0) throw new Error('AIが商品を推定できませんでした')
  return { name: name || titles[0], queries: queries.length ? queries : [name], grams: toNum(o.grams), kcal: toNum(o.kcal), result }
}
