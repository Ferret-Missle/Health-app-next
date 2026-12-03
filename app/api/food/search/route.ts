import { type NextRequest, NextResponse } from 'next/server'
import { userGuard } from '@/lib/firebase-admin'
import { searchFoods } from '@/lib/fatsecret'

export const dynamic = 'force-dynamic'

// GET ?q=... — 確認画面での再検索 (検索語を直したとき)。
export async function GET(req: NextRequest) {
  const auth = await userGuard(req)
  if (auth instanceof NextResponse) return auth
  const q = req.nextUrl.searchParams.get('q') ?? ''
  try {
    return NextResponse.json({ ok: true, candidates: await searchFoods(auth.uid, q.slice(0, 100), 8) })
  } catch (e) {
    return NextResponse.json({ ok: false, message: e instanceof Error ? e.message : String(e) }, { status: 502 })
  }
}
