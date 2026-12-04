import { type NextRequest, NextResponse } from 'next/server'
import { userGuard } from '@/lib/firebase-admin'
import { searchFoodsRanked, previewFood } from '@/lib/fatsecret'

export const dynamic = 'force-dynamic'

const posNum = (v: string | null): number | null => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : null
}

// GET ?q=...&kcal=&grams= — 確認画面での再検索 (検索語を直したとき)。
// kcal/grams は AI の推定で、候補の並べ替えと「登録時の kcal」の計算に使う。
export async function GET(req: NextRequest) {
  const auth = await userGuard(req)
  if (auth instanceof NextResponse) return auth
  const sp = req.nextUrl.searchParams
  const q = (sp.get('q') ?? '').slice(0, 100)
  const grams = posNum(sp.get('grams'))
  try {
    const { candidates, error } = await searchFoodsRanked(auth.uid, [q], { aiKcal: posNum(sp.get('kcal')), grams }, 8)
    if (error) throw new Error(error)
    const preview = candidates[0] ? await previewFood(auth.uid, candidates[0].foodId, grams).catch(() => null) : null
    return NextResponse.json({ ok: true, candidates, preview })
  } catch (e) {
    return NextResponse.json({ ok: false, message: e instanceof Error ? e.message : String(e) }, { status: 502 })
  }
}
