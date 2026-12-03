import { type NextRequest, NextResponse } from 'next/server'
import type { LlmConfig, LlmError } from '@/lib/groq'
import { userGuard } from '@/lib/firebase-admin'
import { analyzeFoodPhoto } from '@/lib/food-photo'
import { searchFoods, type FoodCandidate } from '@/lib/fatsecret'
import { estimateQuota, getCachedRpd, recordUsage, cacheRpd } from '@/lib/quota'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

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
    const pre = await estimateQuota(uid, getCachedRpd(uid))
    if (pre.exhausted) {
      return NextResponse.json({ ok: false, reason: 'quota_exhausted', message: '本日のAI無料クォータを使い切りました' }, { status: 429 })
    }
  }

  const cfg: LlmConfig = { provider: body.provider, apiKey: body.apiKey, baseUrl: body.baseUrl, model: body.model }
  let analysis
  try {
    analysis = await analyzeFoodPhoto(image, body.note, cfg)
    await recordUsage(uid, analysis.result.promptTokens, analysis.result.compTokens, provider)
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

  // 各品目で FatSecret を検索 (並列)。1件失敗しても他は返す。
  const items = await Promise.all(analysis.items.map(async it => {
    let candidates: FoodCandidate[] = []
    let searchError: string | null = null
    try { candidates = await searchFoods(uid, it.query, 5) }
    catch (e) { searchError = e instanceof Error ? e.message : String(e) }
    return { ...it, candidates, searchError }
  }))

  return NextResponse.json({ ok: true, meal: analysis.meal, items })
}
