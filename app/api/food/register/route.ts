import { type NextRequest, NextResponse } from 'next/server'
import { userGuard } from '@/lib/firebase-admin'
import { createFoodEntry, MEALS, todayJstDateInt, jstDateIntFromStr, type Meal } from '@/lib/fatsecret'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

interface ReqItem { foodId?: string; name?: string; grams?: number | null }

// POST { meal, date?: 'YYYY-MM-DD'(JST), items: [{ foodId, name, grams }] }
// → { results: [{ ok, name, kcal?, units?, error? }] }  各品目を FatSecret の food diary に登録。
export async function POST(req: NextRequest) {
  const auth = await userGuard(req)
  if (auth instanceof NextResponse) return auth
  const { uid } = auth

  const body = await req.json().catch(() => ({})) as { meal?: string; date?: string; items?: ReqItem[] }
  const meal: Meal = MEALS.includes(body.meal as Meal) ? (body.meal as Meal) : 'other'
  const dateInt = (body.date && jstDateIntFromStr(body.date)) || todayJstDateInt()
  const items = (body.items ?? []).slice(0, 10)
  if (items.length === 0) return NextResponse.json({ ok: false, message: '登録する品目がありません' }, { status: 400 })

  // 重複登録を避けるため直列で処理する (件数が少ないので十分速い)。
  const results: { ok: boolean; name: string; kcal?: number; actualKcal?: number | null; error?: string }[] = []
  for (const it of items) {
    const name = (it.name ?? '').trim()
    if (!it.foodId || !/^\d+$/.test(it.foodId) || !name) {
      results.push({ ok: false, name: name || '(名称なし)', error: '食品が選択されていません' })
      continue
    }
    const grams = typeof it.grams === 'number' && it.grams > 0 && it.grams <= 5000 ? it.grams : null
    try {
      const r = await createFoodEntry(uid, { foodId: it.foodId, name, grams, meal, dateInt })
      results.push({ ok: true, name, kcal: r.kcal, actualKcal: r.actualKcal })
    } catch (e) {
      results.push({ ok: false, name, error: e instanceof Error ? e.message : String(e) })
    }
  }
  return NextResponse.json({ ok: results.some(r => r.ok), results })
}
