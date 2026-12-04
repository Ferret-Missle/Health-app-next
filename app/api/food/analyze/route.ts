import { type NextRequest, NextResponse } from 'next/server'
import type { LlmConfig, LlmError } from '@/lib/groq'
import { userGuard } from '@/lib/firebase-admin'
import { analyzeFoodPhoto } from '@/lib/food-photo'
import { searchFoodsRanked, previewFood, type FoodCandidate, type ChosenServing } from '@/lib/fatsecret'
import type { Ranked } from '@/lib/food-match'
import { estimateQuota, getCachedRpd, recordUsage, cacheRpd } from '@/lib/quota'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

// GET: 写真登録に使える残り回数の見積もり (LLM は呼ばない)。ホームの無料枠メーター用。
export async function GET(req: NextRequest) {
  const auth = await userGuard(req)
  if (auth instanceof NextResponse) return auth
  const quota = await estimateQuota(auth.uid, getCachedRpd(auth.uid), 'groq', 'photo')
  return NextResponse.json({ quota })
}

// POST { image: 'data:image/jpeg;base64,...', note?, provider?, apiKey?, baseUrl?, model? }
// → { ok, meal, items: [{ name, query, grams, kcal, candidates: FoodCandidate[] }] }
export async function POST(req: NextRequest) {
  const auth = await userGuard(req)
  if (auth instanceof NextResponse) return auth
  const { uid } = auth

  const body = await req.json().catch(() => ({})) as { image?: string; note?: string } & LlmConfig
  const image = body.image ?? ''
  // Vercel のリクエスト上限 (4.5MB) を超えないよう、クライアントで縮小済みの JPEG/PNG/WebP のみ受け付ける。
  if (!/^data:image\/(jpeg|png|webp);base64,/.test(image) || image.length > 4_000_000) {
    return NextResponse.json({ ok: false, message: '画像の形式またはサイズが不正です' }, { status: 400 })
  }

  const provider = body.provider ?? 'groq'
  if (provider === 'groq') {
    const pre = await estimateQuota(uid, getCachedRpd(uid), 'groq', 'photo')
    if (pre.exhausted) {
      return NextResponse.json({ ok: false, reason: 'quota_exhausted', quota: pre, message: '本日のAI無料クォータを使い切りました' }, { status: 429 })
    }
  }

  const cfg: LlmConfig = { provider: body.provider, apiKey: body.apiKey, baseUrl: body.baseUrl, model: body.model }
  let analysis
  try {
    analysis = await analyzeFoodPhoto(image, body.note, cfg)
    await recordUsage(uid, analysis.result.promptTokens, analysis.result.compTokens, provider, 'photo')
    cacheRpd(uid, analysis.result.rateLimit)
  } catch (e) {
    const err = e as LlmError
    console.error('[food/analyze] failed:', err.message)
    return NextResponse.json({
      ok: false,
      message: err.timeout ? 'AIからの応答がありませんでした (時間切れ)。もう一度お試しください。'
        : err.status === 429 ? 'AIの利用上限に達しました。しばらく待ってからお試しください。'
        : err.message,
    }, { status: err.status === 429 ? 429 : 502 })
  }

  // 各品目で FatSecret を検索 (並列)。検索語を複数使い、AI の推定 (kcal/グラム) に近い候補を
  // 先頭にする。先頭候補は、登録した場合の kcal を事前に計算して確認画面に出す。
  // 1件失敗しても他は返す。
  const items = await Promise.all(analysis.items.map(async it => {
    const { candidates, error } = await searchFoodsRanked(uid, it.queries, { aiKcal: it.kcal, grams: it.grams })
    let preview: ChosenServing | null = null
    if (candidates[0]) preview = await previewFood(uid, candidates[0].foodId, it.grams).catch(() => null)
    const out: Ranked<FoodCandidate>[] = candidates
    return { name: it.name, query: it.query, grams: it.grams, kcal: it.kcal, candidates: out, preview, searchError: error }
  }))

  // 今回の消費を反映した残り回数を返す (UI のメーターを更新)。BYOK は自分のキーの枠なので対象外。
  const quota = provider === 'groq' ? await estimateQuota(uid, getCachedRpd(uid), 'groq', 'photo') : null
  return NextResponse.json({ ok: true, meal: analysis.meal, items, quota })
}
