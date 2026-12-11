'use client'

import { useEffect, useRef, useState } from 'react'
import type { C } from '@/lib/colors'
import { authFetch } from '@/lib/authFetch'
import { getByokKey } from '@/lib/byok'
import type { QuotaInfo } from '@/lib/useAdvice'
import { formatReset } from '@/lib/quotaFormat'
import BarcodeScanner from './BarcodeScanner'

// バーコード (JAN/EAN) → 商品を特定 (AI は使わない) → 同じ確認画面へ。
// 写真 → AI が品目/量を推定 → FatSecret の食品候補を確認 → 1タップで food diary に登録。
// 誤認識がそのまま日記に入らないよう、登録前に必ず確認画面を挟む。

type Meal = 'breakfast' | 'lunch' | 'dinner' | 'other'
const MEAL_LABEL: Record<Meal, string> = { breakfast: '朝食', lunch: '昼食', dinner: '夕食', other: '間食' }

interface Candidate { foodId: string; name: string; brand: string | null; description: string; estKcal: number | null }
/** 登録した場合に FatSecret に記録される内容 (サーバーで food.get から計算) */
interface Preview { kcal: number; units: number; servingLabel: string; exact: boolean }
interface Row {
  key:        number
  include:    boolean
  name:       string
  query:      string
  grams:      string          // 入力欄用 (文字列)
  kcal:       number | null   // AI の推定
  candidates: Candidate[]
  foodId:     string
  preview:    Preview | null
  previewing: boolean
  searching:  boolean
  error:      string | null
}
interface RegResult { ok: boolean; name: string; kcal?: number; actualKcal?: number | null; error?: string }

type Phase = 'idle' | 'scanning' | 'analyzing' | 'review' | 'registering' | 'done'

/** 長辺 1024px の JPEG に縮小 (通信量・Vercel の 4.5MB 制限・AI のトークン対策)。 */
async function downscale(file: File): Promise<string> {
  const bmp = await createImageBitmap(file)
  const r = Math.min(1, 1024 / Math.max(bmp.width, bmp.height))
  const cv = document.createElement('canvas')
  cv.width = Math.round(bmp.width * r); cv.height = Math.round(bmp.height * r)
  cv.getContext('2d')!.drawImage(bmp, 0, 0, cv.width, cv.height)
  bmp.close()
  return cv.toDataURL('image/jpeg', 0.82)
}

interface ItemData { name: string; query: string; grams: number | null; kcal: number | null; candidates: Candidate[]; preview: Preview | null; searchError: string | null }

/** サーバーが返した品目 (写真・バーコード共通) を確認画面の行にする。 */
function toRow(it: ItemData, key: number): Row {
  return {
    key, include: it.candidates.length > 0, name: it.name, query: it.query,
    grams: it.grams ? String(it.grams) : '', kcal: it.kcal,
    candidates: it.candidates, foodId: it.candidates[0]?.foodId ?? '',
    preview: it.preview, previewing: false, searching: false, error: it.searchError,
  }
}

/** 今日 (JST) の 'YYYY-MM-DD'。 */
function todayJst(): string {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' })
}

/** 登録内容の「分量」表示。グラム serving なら推定グラム、それ以外は "1 cup × 1.5" のように出す。 */
function amountLabel(pv: { servingLabel: string; units: number; exact: boolean }, grams: string): string {
  const g = Number(grams)
  if (pv.exact && g > 0 && /^\s*[\d.]*\s*g\s*$/i.test(pv.servingLabel)) return `${g} g`
  return `${pv.servingLabel} × ${pv.units}`
}

function guessMeal(): Meal {
  const h = Number(new Date().toLocaleString('en-US', { hour: 'numeric', hour12: false, timeZone: 'Asia/Tokyo' }))
  return h < 10 ? 'breakfast' : h < 15 ? 'lunch' : h < 21 ? 'dinner' : 'other'
}

export default function FoodPhotoCard({ c, llm, onRegistered }: {
  c: C
  llm: 'groq' | 'byok'
  onRegistered: () => void
}) {
  const cameraRef  = useRef<HTMLInputElement>(null)   // capture 付き: カメラ起動
  const galleryRef = useRef<HTMLInputElement>(null)   // capture なし: アルバム/ファイル選択
  const [phase, setPhase]   = useState<Phase>('idle')
  const [error, setError]   = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)   // バーコード検索の結果メッセージ
  const [thumb, setThumb]   = useState<string | null>(null)
  const [meal, setMeal]     = useState<Meal>('lunch')
  const [date, setDate]     = useState<string>(todayJst())   // 登録先の日付 (JST)
  const [rows, setRows]     = useState<Row[]>([])
  const [results, setResults] = useState<RegResult[]>([])
  // Gemini 無料枠の残り (写真登録に換算した目安)。BYOK は自分のキーの枠なので対象外。
  const [quota, setQuota]   = useState<QuotaInfo | null>(null)
  const [now, setNow]       = useState(() => Date.now())

  const loadQuota = () => {
    authFetch('/api/food/analyze', { cache: 'no-store' })
      .then(r => r.json())
      .then((d: { quota?: QuotaInfo }) => { if (d.quota) setQuota(d.quota) })
      .catch(() => {})
  }
  useEffect(() => { if (llm === 'groq') loadQuota() }, [llm])
  // 残り時間表示を 1 分ごとに更新し、リセット時刻を過ぎたら取り直す。
  useEffect(() => {
    const t = setInterval(() => {
      setNow(Date.now())
      if (llm === 'groq' && quota && Date.now() >= quota.resetAt) loadQuota()
    }, 60_000)
    return () => clearInterval(t)
  }, [llm, quota])

  const byokMissing = llm === 'byok' && !getByokKey()
  const exhausted   = llm === 'groq' && (quota?.exhausted ?? false)
  const blocked     = byokMissing || exhausted
  const patch = (key: number, p: Partial<Row>) => setRows(rs => rs.map(r => r.key === key ? { ...r, ...p } : r))

  const reset = () => { setDate(todayJst()); setPhase('idle'); setError(null); setNotice(null); setThumb(null); setRows([]); setResults([]) }

  async function onFile(file: File | undefined) {
    if (!file) return
    setError(null); setPhase('analyzing')
    try {
      const image = await downscale(file)
      setThumb(image)
      const res = await authFetch('/api/food/analyze', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image, provider: llm, apiKey: llm === 'byok' ? getByokKey() : undefined }),
      })
      const d = await res.json().catch(() => null) as {
        ok: boolean; message?: string; meal?: Meal | null; quota?: QuotaInfo | null
        items?: { name: string; query: string; grams: number | null; kcal: number | null; candidates: Candidate[]; preview: Preview | null; searchError: string | null }[]
      } | null
      if (!d) throw new Error(`サーバーから想定外の応答がありました (${res.status})`)
      if (d.quota) setQuota(d.quota)
      if (!res.ok || !d.ok) throw new Error(d.message || `エラー (${res.status})`)
      if (!d.items || d.items.length === 0) throw new Error('食べ物が見つかりませんでした。別の写真でお試しください。')
      setMeal(d.meal ?? guessMeal())
      setRows(d.items.map((it, i) => toRow(it, i)))
      setPhase('review')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setPhase('idle')
    } finally {
      if (cameraRef.current)  cameraRef.current.value = ''
      if (galleryRef.current) galleryRef.current.value = ''
    }
  }

  /** バーコードから商品を特定し、確認画面に出す。見つからなければ名前の手入力検索用の空の行を出す。 */
  async function onBarcode(code: string) {
    setError(null); setNotice(null); setThumb(null); setPhase('analyzing')
    try {
      const res = await authFetch('/api/food/barcode', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, provider: llm, apiKey: llm === 'byok' ? getByokKey() : undefined }),
      })
      const d = await res.json().catch(() => null) as {
        ok: boolean; found?: boolean; message?: string; source?: 'fatsecret' | 'openfoodfacts' | 'yahoo'
        item?: ItemData; aiUsed?: boolean; aiNote?: string | null; quota?: QuotaInfo | null; yahooConfigured?: boolean
      } | null
      if (!d) throw new Error(`サーバーから想定外の応答がありました (${res.status})`)
      if (d.quota) setQuota(d.quota)
      if (!res.ok || !d.ok) throw new Error(d.message || `エラー (${res.status})`)
      if (d.found && d.item) {
        setRows([toRow(d.item, 0)])
        setNotice(d.source === 'fatsecret'
          ? `バーコード ${code} → FatSecret の商品が見つかりました。`
          : `バーコード ${code} → 商品情報から「${d.item.name}」を特定し、FatSecret の食品を検索しました。${d.aiUsed ? 'AIで検索語と量・カロリーを推定しています (目安)。' : (d.aiNote ?? '')}違う場合は候補・検索語を直してください。`)
      } else {
        setRows([{ key: 0, include: false, name: '', query: '', grams: '', kcal: null, candidates: [], foodId: '', preview: null, previewing: false, searching: false, error: null }])
        setNotice(`バーコード ${code}: ${d.message ?? '商品が見つかりませんでした。'} 検索語に商品名 (英語だと見つかりやすい) を入れて「再検索」してください。`)
      }
      setMeal(guessMeal())
      setPhase('review')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setPhase('idle')
    }
  }

  /** 候補またはグラム数を変えたとき、登録時の kcal を取り直す。 */
  async function refreshPreview(key: number, foodId: string, grams: string) {
    if (!foodId) return
    patch(key, { previewing: true })
    try {
      const res = await authFetch(`/api/food/preview?${new URLSearchParams({ foodId, grams })}`)
      const d = await res.json() as { ok: boolean; preview?: Preview | null }
      // 取得中に別の候補へ切り替えられていたら古い結果は捨てる。
      setRows(rs => rs.map(r => r.key === key && r.foodId === foodId ? { ...r, preview: d.ok ? d.preview ?? null : null, previewing: false } : r))
    } catch {
      patch(key, { previewing: false })
    }
  }

  async function research(r: Row) {
    patch(r.key, { searching: true, error: null })
    try {
      const qs = new URLSearchParams({ q: r.query, grams: r.grams, ...(r.kcal ? { kcal: String(r.kcal) } : {}) })
      const res = await authFetch(`/api/food/search?${qs}`)
      const d = await res.json() as { ok: boolean; candidates?: Candidate[]; preview?: Preview | null; message?: string }
      if (!d.ok) throw new Error(d.message || '検索に失敗しました')
      const cs = d.candidates ?? []
      patch(r.key, {
        // バーコードが未登録で名前が空の行は、見つかった候補の名前を日記の名前にする。
        ...(r.name.trim() ? {} : { name: cs[0]?.name ?? r.query }),
        candidates: cs, foodId: cs[0]?.foodId ?? '', preview: d.preview ?? null,
        include: cs.length > 0, searching: false, error: cs.length ? null : '候補が見つかりません',
      })
    } catch (e) {
      patch(r.key, { searching: false, error: e instanceof Error ? e.message : String(e) })
    }
  }

  async function register() {
    const targets = rows.filter(r => r.include && r.foodId)
    if (targets.length === 0) return
    setPhase('registering'); setError(null)
    try {
      const res = await authFetch('/api/food/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meal, date,
          items: targets.map(r => ({ foodId: r.foodId, name: r.name, grams: Number(r.grams) || null })),
        }),
      })
      const d = await res.json().catch(() => null) as { ok: boolean; message?: string; results?: RegResult[] } | null
      if (!d) throw new Error(`サーバーから想定外の応答がありました (${res.status})`)
      if (!d.results) throw new Error(d.message || `エラー (${res.status})`)
      setResults(d.results)
      setPhase('done')
      if (d.results.some(x => x.ok)) onRegistered()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setPhase('review')
    }
  }

  const card: React.CSSProperties = { background: c.surfLow, borderRadius: 24, padding: 20, display: 'flex', flexDirection: 'column', gap: 12 }
  const btn = (primary: boolean, disabled = false): React.CSSProperties => ({
    border: 'none', borderRadius: 999, height: 44, padding: '0 20px', fontSize: 14, fontWeight: 600, fontFamily: 'inherit',
    background: disabled ? c.surfHighest : primary ? c.primary : c.surfHighest,
    color: disabled ? c.onSurfVar : primary ? c.onPrimary : c.onSurf,
    cursor: disabled ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
    whiteSpace: 'nowrap', flexShrink: 0,
  })
  const input: React.CSSProperties = {
    border: `1px solid ${c.outlineVar}`, borderRadius: 10, background: c.surface, color: c.onSurf,
    fontSize: 13, fontFamily: 'inherit', padding: '8px 10px', minWidth: 0, boxSizing: 'border-box',
  }

  const meter = (
    <div style={{ background: c.surface, borderRadius: 12, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
      {llm === 'byok' ? (
        <div style={{ fontSize: 11.5, color: c.onSurfVar }}>BYOK（自分のAPIキー）を使用中のため、無料枠の残りは表示しません。</div>
      ) : !quota ? (
        <div style={{ fontSize: 11.5, color: c.onSurfVar }}>AI無料枠を確認中…</div>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 12, color: c.onSurfVar, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <span className="ms" style={{ fontSize: 15 }}>bolt</span>AI無料枠
            </span>
            <span style={{ fontSize: 13, fontWeight: 600, fontFeatureSettings: '"tnum"', color: quota.exhausted || quota.remaining <= 2 ? c.offTrack : c.onSurf }}>
              {quota.exhausted ? '使い切りました' : `写真登録 あと約${quota.remaining}回`}
            </span>
          </div>
          <div style={{ height: 6, borderRadius: 999, background: c.surfHighest, overflow: 'hidden' }}
            role="progressbar" aria-valuemin={0} aria-valuemax={100}
            aria-valuenow={Math.min(100, Math.round(quota.tokensUsed / quota.limitTokens * 100))} aria-label="本日のAI無料枠の使用率">
            <div style={{
              height: '100%', borderRadius: 999, transition: 'width .4s',
              width: `${Math.min(100, quota.tokensUsed / quota.limitTokens * 100)}%`,
              background: quota.exhausted || quota.remaining <= 2 ? c.offTrack : c.primary,
            }} />
          </div>
          <div style={{ fontSize: 11, lineHeight: '16px', color: c.onSurfVar }}>
            {formatReset(quota.resetAt, now)}。アドバイスと共有の目安です。
          </div>
        </>
      )}
    </div>
  )

  return (
    <div style={card}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span className="ms" style={{ fontSize: 22, color: c.primary }}>photo_camera</span>
        <span style={{ fontSize: 15, fontWeight: 600, color: c.onSurf }}>写真・バーコードで食事を登録</span>
      </div>

      <input ref={cameraRef} type="file" accept="image/*" capture="environment" hidden
        onChange={e => void onFile(e.target.files?.[0])} />
      <input ref={galleryRef} type="file" accept="image/*" hidden
        onChange={e => void onFile(e.target.files?.[0])} />

      {phase === 'idle' && (
        <>
          <div style={{ fontSize: 12.5, lineHeight: '19px', color: c.onSurfVar }}>
            食事の写真を撮るとAIが料理と量を推定し、FatSecret の食事日記に登録します。登録前に内容を確認できます。
          </div>
          {meter}
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" style={{ ...btn(true, blocked), flex: 1 }} disabled={blocked} onClick={() => cameraRef.current?.click()}>
              <span className="ms" style={{ fontSize: 20 }}>add_a_photo</span>撮影する
            </button>
            <button type="button" style={{ ...btn(false, blocked), flex: 1 }} disabled={blocked} onClick={() => galleryRef.current?.click()}>
              <span className="ms" style={{ fontSize: 20 }}>photo_library</span>写真を選ぶ
            </button>
          </div>
          {byokMissing && <div style={{ fontSize: 11.5, color: c.offTrack }}>設定でBYOKのAPIキーを入力してください</div>}
          {/* バーコードは AI を使わないので、無料枠を使い切っていても使える */}
          <button type="button" style={btn(false)} onClick={() => { setError(null); setPhase('scanning') }}>
            <span className="ms" style={{ fontSize: 20 }}>barcode_scanner</span>バーコードで探す（コンビニ商品など）
          </button>
        </>
      )}

      {phase === 'scanning' && (
        <BarcodeScanner c={c} onCode={code => void onBarcode(code)} onCancel={() => setPhase('idle')} />
      )}

      {phase === 'analyzing' && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: c.onSurfVar }}>
          <span className="ms" style={{ fontSize: 20, animation: 'spin 1s linear infinite' }}>progress_activity</span>
          食品を検索しています…
        </div>
      )}

      {(phase === 'review' || phase === 'registering') && (
        <>
          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
            {thumb && <img src={thumb} alt="" style={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 12 }} />}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <input type="date" value={date} max={todayJst()} aria-label="登録する日付"
                onChange={e => setDate(e.target.value || todayJst())}
                style={{ ...input, alignSelf: 'flex-start' }} />
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {(Object.keys(MEAL_LABEL) as Meal[]).map(m => (
                <button key={m} type="button" onClick={() => setMeal(m)} style={{
                  border: 'none', borderRadius: 999, padding: '6px 14px', fontSize: 12.5, fontWeight: 600, fontFamily: 'inherit', cursor: 'pointer',
                  background: meal === m ? c.primary : c.surfHighest, color: meal === m ? c.onPrimary : c.onSurf,
                }}>{MEAL_LABEL[m]}</button>
              ))}
              </div>
            </div>
          </div>

          {notice && <div style={{ fontSize: 12, lineHeight: '18px', color: c.onSurfVar }}>{notice}</div>}
          {rows.map(r => {
            const sel = r.candidates.find(cd => cd.foodId === r.foodId)
            const nudge = (d: number) => {
              const g = String(Math.max(0, (Number(r.grams) || 0) + d))
              patch(r.key, { grams: g })
              void refreshPreview(r.key, r.foodId, g)
            }
            const stepBtn: React.CSSProperties = {
              border: 'none', borderRadius: 999, width: 34, height: 34, fontSize: 18, lineHeight: '34px', padding: 0,
              fontFamily: 'inherit', cursor: 'pointer', background: c.surfHighest, color: c.onSurf, flexShrink: 0,
            }
            return (
            <div key={r.key} style={{ background: c.surface, borderRadius: 16, padding: 12, display: 'flex', flexDirection: 'column', gap: 10, opacity: r.include ? 1 : .55, minWidth: 0 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input type="checkbox" checked={r.include} disabled={!r.foodId}
                  onChange={e => patch(r.key, { include: e.target.checked })} />
                <input style={{ ...input, flex: 1 }} value={r.name} onChange={e => patch(r.key, { name: e.target.value })} aria-label="名前" />
              </label>

              {/* 分量: AI の推定グラム数が初期値。±10g で微調整できる */}
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                <button type="button" style={stepBtn} aria-label="10g 減らす" onClick={() => nudge(-10)}>−</button>
                <input style={{ ...input, width: 72, textAlign: 'right' }} inputMode="numeric" placeholder="分量" value={r.grams}
                  onChange={e => patch(r.key, { grams: e.target.value.replace(/[^\d]/g, '') })}
                  onBlur={() => void refreshPreview(r.key, r.foodId, r.grams)} aria-label="分量(グラム)" />
                <span style={{ fontSize: 12, color: c.onSurfVar }}>g</span>
                <button type="button" style={stepBtn} aria-label="10g 増やす" onClick={() => nudge(10)}>＋</button>
                {r.kcal != null && <span style={{ fontSize: 11.5, color: c.onSurfVar, marginLeft: 4 }}>AI推定 約{r.kcal}kcal</span>}
              </div>

              <div style={{ display: 'flex', gap: 6 }}>
                <input style={{ ...input, flex: 1 }} value={r.query} onChange={e => patch(r.key, { query: e.target.value })} aria-label="検索語" />
                <button type="button" style={{ ...btn(false, r.searching), height: 34, padding: '0 12px', fontSize: 12 }}
                  disabled={r.searching} onClick={() => void research(r)}>{r.searching ? '検索中…' : '再検索'}</button>
              </div>

              {r.candidates.length > 0 ? (
                <>
                  <select style={{ ...input, width: '100%', textOverflow: 'ellipsis' }} value={r.foodId} aria-label="食品候補"
                    onChange={e => { patch(r.key, { foodId: e.target.value, preview: null }); void refreshPreview(r.key, e.target.value, r.grams) }}>
                    {r.candidates.map(cd => (
                      <option key={cd.foodId} value={cd.foodId}>
                        {cd.name}{cd.brand ? ` (${cd.brand})` : ''}{cd.estKcal != null ? ` ≈${cd.estKcal}kcal` : ''}
                      </option>
                    ))}
                  </select>
                  {/* 選択中の候補の栄養表記は折り返して全文表示 (select 内では切れるため) */}
                  {sel?.description && (
                    <div style={{ fontSize: 11, lineHeight: '16px', color: c.onSurfVar, overflowWrap: 'anywhere' }}>{sel.description}</div>
                  )}
                </>
              ) : (
                <div style={{ fontSize: 12, color: c.offTrack }}>{r.error ?? '候補が見つかりません。検索語を英語で直して再検索してください。'}</div>
              )}

              {r.foodId && (() => {
                const pv = r.preview
                const dev = pv && r.kcal ? pv.kcal / r.kcal : null     // AI推定との比
                const warn = dev != null && (dev < 0.65 || dev > 1.5)
                return (
                  <div style={{ fontSize: 12.5, lineHeight: '18px', color: warn || (pv && !pv.exact) ? c.offTrack : c.onSurf }}>
                    {r.previewing || !pv ? <span style={{ color: c.onSurfVar }}>登録内容を計算中…</span> : (
                      <>
                        登録: <b>約{pv.kcal}kcal</b>（{amountLabel(pv, r.grams)}）
                        {warn && r.kcal != null && <div style={{ fontSize: 11.5 }}>AIの推定（約{r.kcal}kcal）と差があります。別の候補を選ぶか、分量を直してください。</div>}
                        {!pv.exact && <div style={{ fontSize: 11.5 }}>この食品はグラムに換算できないため、1食分で登録されます（量は反映されません）。</div>}
                      </>
                    )}
                  </div>
                )
              })()}
            </div>
            )
          })}

          {error && <div style={{ fontSize: 12.5, color: c.offTrack }}>{error}</div>}
          {(() => {
            const n = rows.filter(r => r.include && r.foodId).length
            const off = phase === 'registering' || n === 0
            return (
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" style={btn(false)} onClick={reset} disabled={phase === 'registering'}>やめる</button>
                <button type="button" style={{ ...btn(true, off), flex: 1, minWidth: 0 }} disabled={off} onClick={() => void register()}>
                  <span className="ms" style={{ fontSize: 20 }}>{phase === 'registering' ? 'progress_activity' : 'check'}</span>
                  {phase === 'registering' ? '登録中…' : `FatSecret に登録（${n}品）`}
                </button>
              </div>
            )
          })()}
        </>
      )}

      {phase === 'done' && (
        <>
          {results.map((x, i) => (
            // FatSecret 上の実際の kcal (読み戻し) が想定と 15% 以上ずれていたら警告する。
            <div key={i} style={{ fontSize: 13, color: x.ok ? c.credit : c.debit, display: 'flex', gap: 6 }}>
              <span className="ms" style={{ fontSize: 18 }}>{x.ok ? 'check_circle' : 'error'}</span>
              <span>
                {x.name}{x.ok ? ` — 約${x.actualKcal ?? x.kcal}kcal を登録しました` : `: ${x.error}`}
                {x.ok && x.actualKcal != null && x.kcal != null && Math.abs(x.actualKcal - x.kcal) > Math.max(5, x.kcal * 0.15) && (
                  <div style={{ color: c.offTrack }}>想定は約{x.kcal}kcalでしたが、FatSecret上は約{x.actualKcal}kcalで記録されています。FatSecretの日記で確認・修正してください。</div>
                )}
              </span>
            </div>
          ))}
          {meter}
          <button type="button" style={btn(true, blocked)} disabled={blocked} onClick={reset}>続けて登録する</button>
        </>
      )}

      {phase === 'idle' && error && <div style={{ fontSize: 12.5, color: c.offTrack }}>{error}</div>}
    </div>
  )
}
