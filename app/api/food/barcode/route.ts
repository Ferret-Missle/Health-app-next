import { type NextRequest, NextResponse } from 'next/server'
import type { LlmConfig, LlmError } from '@/lib/groq'
import { userGuard } from '@/lib/firebase-admin'
import { findFoodByBarcode, searchFoodsRanked, previewFood, type FoodCandidate, type ChosenServing } from '@/lib/fatsecret'
import { lookupOpenFoodFacts } from '@/lib/open-food-facts'
import { lookupYahooShopping, yahooConfigured } from '@/lib/yahoo-shopping'
import { guessProduct } from '@/lib/food-barcode-ai'
import { normalizeBarcode } from '@/lib/barcode'
import { estimateQuota, getCachedRpd, recordUsage, cacheRpd } from '@/lib/quota'
import type { Ranked } from '@/lib/food-match'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

type Req = { code?: string } & LlmConfig

// POST { code, provider?, apiKey? } — バーコード (JAN/EAN/UPC) から食品を特定する。
//  1. FatSecret のバーコード検索 (Premier 限定。使えない/未登録ならスキップ)
//  2. Open Food Facts → 無ければ Yahoo!ショッピング (YAHOO_CLIENT_ID 設定時) で商品名を取得
//  3. 商品名から FatSecret を名前検索 (kcal・グラムで並べ替え)。Yahoo 経由、または検索が空のときは、
//     AI (テキストのみ・少量) が英語の検索語と量・kcal を推定してから検索する。AI が使えなければ名前のまま検索。
//  4. どれでも見つからなければ found:false (画面側で名前の手入力検索へ誘導する)
// 成功時は写真登録 (/api/food/analyze) の items と同じ形の item を返し、確認画面を共用する。
export async function POST(req: NextRequest) {
  const auth = await userGuard(req)
  if (auth instanceof NextResponse) return auth
  const uid = auth.uid
  const body = await req.json().catch(() => ({})) as Req
  const barcode = normalizeBarcode(body.code ?? '')
  if (!barcode) {
    return NextResponse.json({ ok: false, message: 'バーコードの番号が正しくありません (JAN/EANの8桁・13桁などを入力してください)' }, { status: 400 })
  }
  const provider = body.provider ?? 'groq'
  const cfg: LlmConfig = { provider: body.provider, apiKey: body.apiKey, baseUrl: body.baseUrl, model: body.model }

  try {
    const fs = await findFoodByBarcode(uid, barcode)
    if (fs.status === 'hit') {
      const cand: Ranked<FoodCandidate> = { ...fs.candidate, estKcal: null }
      const preview: ChosenServing | null = await previewFood(uid, cand.foodId, null).catch(() => null)
      return NextResponse.json({
        ok: true, found: true, source: 'fatsecret', barcode,
        item: { name: cand.name, query: cand.name, grams: null, kcal: preview?.kcal ?? null, candidates: [cand], preview, searchError: null },
      })
    }

    // 商品名の取得 (Open Food Facts → Yahoo!ショッピング)
    const off = await lookupOpenFoodFacts(barcode)
    const yahooTitles = off ? [] : await lookupYahooShopping(barcode)
    if (!off && yahooTitles.length === 0) {
      return NextResponse.json({
        ok: true, found: false, barcode, fatsecretBarcodeApi: fs.status, yahooConfigured: yahooConfigured(),
        message: 'このバーコードの商品は見つかりませんでした。商品名で検索してください。',
      })
    }

    let name    = off?.name ?? yahooTitles[0]
    let queries = off ? [off.nameEn, off.brand ? `${off.brand} ${off.name}` : null, off.name].filter((q): q is string => !!q) : [yahooTitles[0]]
    let grams   = off?.grams ?? null
    let kcal    = off?.kcal ?? null
    let source: 'openfoodfacts' | 'yahoo' = off ? 'openfoodfacts' : 'yahoo'
    let aiUsed = false
    let aiNote: string | null = null

    const rank = () => searchFoodsRanked(uid, queries, { aiKcal: kcal, grams })
    let search = await rank()

    // Yahoo 経由 (英語名・kcal が無い) か、検索が空のときは AI で補う。使えない/失敗しても処理は続ける。
    if (source === 'yahoo' || search.candidates.length === 0) {
      const canAi = provider === 'byok'
        ? !!body.apiKey
        : !(await estimateQuota(uid, getCachedRpd(uid), 'groq', 'photo')).exhausted
      if (canAi) {
        try {
          const g = await guessProduct(off ? [off.name] : yahooTitles, cfg)
          await recordUsage(uid, g.result.promptTokens, g.result.compTokens, provider, 'photo')
          cacheRpd(uid, g.result.rateLimit)
          name = g.name; queries = [...g.queries, ...queries]
          grams = grams ?? g.grams; kcal = kcal ?? g.kcal
          aiUsed = true
          search = await rank()
        } catch (e) {
          aiNote = (e as LlmError).status === 429 ? 'AIの利用上限に達したため、商品名のまま検索しました。' : 'AIによる検索語の補正に失敗したため、商品名のまま検索しました。'
        }
      } else {
        aiNote = 'AIが使えないため、商品名のまま検索しました。'
      }
    }

    const { candidates, error } = search
    const preview = candidates[0] ? await previewFood(uid, candidates[0].foodId, grams).catch(() => null) : null
    const quota = aiUsed && provider === 'groq' ? await estimateQuota(uid, getCachedRpd(uid), 'groq', 'photo') : null
    return NextResponse.json({
      ok: true, found: true, source, barcode, aiUsed, aiNote, quota,
      item: { name, query: queries[0], grams, kcal, candidates, preview, searchError: error },
    })
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return NextResponse.json({ ok: false, message: message === 'FatSecret not connected' ? 'FatSecret が連携されていません' : message }, { status: 502 })
  }
}
