import { type NextRequest, NextResponse } from 'next/server'
import { userGuard } from '@/lib/firebase-admin'
import { findFoodByBarcode, searchFoodsRanked, previewFood, type FoodCandidate, type ChosenServing } from '@/lib/fatsecret'
import { lookupOpenFoodFacts } from '@/lib/open-food-facts'
import { normalizeBarcode } from '@/lib/barcode'
import type { Ranked } from '@/lib/food-match'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

// GET ?code=4901234567894 — バーコード (JAN/EAN/UPC) から食品を特定する。AI は使わない (無料枠を消費しない)。
//  1. FatSecret のバーコード検索 (Premier 限定。使えない/未登録ならスキップ)
//  2. Open Food Facts で商品名・内容量・kcal を取得し、FatSecret を名前検索 (kcal・グラムで並べ替え)
//  3. どちらでも見つからなければ found:false (画面側で名前の手入力検索へ誘導する)
// 成功時は写真登録 (/api/food/analyze) の items と同じ形の item を返し、確認画面を共用する。
export async function GET(req: NextRequest) {
  const auth = await userGuard(req)
  if (auth instanceof NextResponse) return auth
  const barcode = normalizeBarcode(req.nextUrl.searchParams.get('code') ?? '')
  if (!barcode) {
    return NextResponse.json({ ok: false, message: 'バーコードの番号が正しくありません (JAN/EANの8桁・13桁などを入力してください)' }, { status: 400 })
  }
  const uid = auth.uid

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

    const off = await lookupOpenFoodFacts(barcode)
    if (!off) {
      return NextResponse.json({
        ok: true, found: false, barcode, fatsecretBarcodeApi: fs.status,
        message: 'このバーコードの商品は見つかりませんでした。商品名で検索してください。',
      })
    }

    // 日本語名だけだと FatSecret (英語中心) で当たりにくいので、英語名・ブランド付きも含めて検索する。
    const queries = [
      off.nameEn,
      off.brand ? `${off.brand} ${off.name}` : null,
      off.name,
    ].filter((q): q is string => !!q)
    const { candidates, error } = await searchFoodsRanked(uid, queries, { aiKcal: off.kcal, grams: off.grams })
    const preview = candidates[0] ? await previewFood(uid, candidates[0].foodId, off.grams).catch(() => null) : null
    return NextResponse.json({
      ok: true, found: true, source: 'openfoodfacts', barcode,
      product: { name: off.name, brand: off.brand },
      item: { name: off.name, query: off.nameEn ?? off.name, grams: off.grams, kcal: off.kcal, candidates, preview, searchError: error },
    })
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    return NextResponse.json({ ok: false, message: message === 'FatSecret not connected' ? 'FatSecret が連携されていません' : message }, { status: 502 })
  }
}
