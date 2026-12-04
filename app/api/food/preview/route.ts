import { type NextRequest, NextResponse } from 'next/server'
import { userGuard } from '@/lib/firebase-admin'
import { previewFood } from '@/lib/fatsecret'

export const dynamic = 'force-dynamic'

// GET ?foodId=&grams= — 登録した場合に記録される serving・倍数・kcal を、登録せずに返す。
export async function GET(req: NextRequest) {
  const auth = await userGuard(req)
  if (auth instanceof NextResponse) return auth
  const sp = req.nextUrl.searchParams
  const foodId = sp.get('foodId') ?? ''
  if (!/^\d+$/.test(foodId)) return NextResponse.json({ ok: false, message: 'foodId が不正です' }, { status: 400 })
  const g = Number(sp.get('grams'))
  const grams = Number.isFinite(g) && g > 0 && g <= 5000 ? g : null
  try {
    return NextResponse.json({ ok: true, preview: await previewFood(auth.uid, foodId, grams) })
  } catch (e) {
    return NextResponse.json({ ok: false, message: e instanceof Error ? e.message : String(e) }, { status: 502 })
  }
}
