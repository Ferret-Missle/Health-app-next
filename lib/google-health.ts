// Google Health API (health.googleapis.com/v4) client.
// Replaces the legacy Google Fit REST API (fitness.googleapis.com).
//
// Field names and request/response shapes below were confirmed against a real
// account (Pixel Watch 4 / Fitbit platform) via the /api/health/debug route.
//
// Two methods are used:
//   - dailyRollUp (POST): steps, total-calories, heart-rate. Aggregates per civil
//     (local-time) day. HARD LIMIT: max 14 days per request → we chunk the window.
//   - list (GET): sleep. dailyRollUp is NOT supported for sleep; we fetch raw
//     sessions and sum non-AWAKE stage durations per JST day ourselves.

const HEALTH_API = 'https://health.googleapis.com/v4'
const JST_OFFSET_SECONDS = 9 * 3600
const MAX_ROLLUP_DAYS = 14
const DAY_MS = 86400000

// Google Health occasionally returns transient 5xx (e.g. 503 UNAVAILABLE, 500
// INTERNAL) or 429. Retry those with exponential backoff (1s, 2s); 4xx errors
// (auth, scope, bad request) are not retried since they won't change on retry.
// 起動時同期を待たせすぎないよう、リトライは 2 回 (最大 3 秒待ち) に抑える。
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504])
const MAX_RETRIES = 2
const RETRY_BASE_MS = 1000

async function fetchWithRetry(input: string | URL, init: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(input, init)
    if (res.ok || !RETRY_STATUSES.has(res.status) || attempt >= MAX_RETRIES) return res
    await res.text().catch(() => '')  // drain the body before retrying
    await new Promise(r => setTimeout(r, RETRY_BASE_MS * 2 ** attempt))
  }
}

// Promise.allSettled swallows rejections, which made a disabled API / missing
// scope look like "synced, 0 days". Collect them (trimmed — Google's error body
// can be long) so the sync route can show why a data type came back empty.
function collectFailures(
  results: PromiseSettledResult<unknown>[],
  labels: string[],
  failures: string[],
): void {
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      const msg = r.reason instanceof Error ? r.reason.message : String(r.reason)
      failures.push(`${labels[i]}: ${msg.slice(0, 300)}`)
    }
  })
}

// ── CivilDateTime: { date:{year,month,day}, time:{hours,...} }, NO timezone ──
interface CivilDate { year: number; month: number; day: number }
interface CivilDateTime { date: CivilDate; time?: { hours?: number; minutes?: number; seconds?: number; nanos?: number } }

function jstCivil(ms: number): CivilDateTime {
  const j = new Date(ms + JST_OFFSET_SECONDS * 1000)
  return {
    date: { year: j.getUTCFullYear(), month: j.getUTCMonth() + 1, day: j.getUTCDate() },
    time: { hours: 0, minutes: 0, seconds: 0, nanos: 0 },
  }
}

function civilToDateStr(c: CivilDateTime | undefined): string {
  if (!c?.date) return ''
  const { year, month, day } = c.date
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

// ── dailyRollUp ──────────────────────────────────────────────────────────────
interface RollupPoint {
  civilStartTime?: CivilDateTime
  steps?:         { countSum?: string }
  totalCalories?: { kcalSum?: number }
  heartRate?:     { beatsPerMinuteAvg?: number; beatsPerMinuteMax?: number; beatsPerMinuteMin?: number }
  weight?:        { weightGramsAvg?: number }
  bodyFat?:       { bodyFatPercentageAvg?: number }
}
interface DailyRollUpResponse { rollupDataPoints?: RollupPoint[]; nextPageToken?: string }

async function dailyRollUpChunk(
  accessToken: string,
  dataType: string,
  startMs: number,
  endMs: number,
): Promise<RollupPoint[]> {
  const body = {
    range: { start: jstCivil(startMs), end: jstCivil(endMs) },
    windowSizeDays: 1,
  }
  const points: RollupPoint[] = []
  let pageToken: string | undefined
  do {
    const res = await fetchWithRetry(
      `${HEALTH_API}/users/me/dataTypes/${dataType}/dataPoints:dailyRollUp`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(pageToken ? { ...body, pageToken } : body),
      },
    )
    if (!res.ok) throw new Error(`Health[${dataType}] ${res.status}: ${await res.text()}`)
    const data = await res.json() as DailyRollUpResponse
    points.push(...(data.rollupDataPoints ?? []))
    pageToken = data.nextPageToken
  } while (pageToken)
  return points
}

// Split [startMs,endMs) into ≤14-day chunks (API limit) and concat results.
async function dailyRollUp(
  accessToken: string,
  dataType: string,
  startMs: number,
  endMs: number,
): Promise<RollupPoint[]> {
  // Chunks cover disjoint date ranges, so fetch them in parallel.
  const ranges: [number, number][] = []
  for (let s = startMs; s < endMs; s += MAX_ROLLUP_DAYS * DAY_MS) {
    ranges.push([s, Math.min(s + MAX_ROLLUP_DAYS * DAY_MS, endMs)])
  }
  const chunks = await Promise.all(ranges.map(([s, e]) => dailyRollUpChunk(accessToken, dataType, s, e)))
  return chunks.flat()
}

// One-off probe for diagnosing "synced but 0 days": returns Google's raw answer
// for a steps rollup over the same window, so the UI can show whether Google
// replied with an empty body (no data for this account) or something else.
export async function probeStepsRollup(
  accessToken: string,
  startMs: number,
  endMs: number,
): Promise<string> {
  const res = await fetch(`${HEALTH_API}/users/me/dataTypes/steps/dataPoints:dailyRollUp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      range: { start: jstCivil(startMs), end: jstCivil(Math.min(endMs, startMs + MAX_ROLLUP_DAYS * DAY_MS)) },
      windowSizeDays: 1,
    }),
  })
  return `steps応答 ${res.status}: ${(await res.text()).replace(/\s+/g, ' ').slice(0, 200)}`
}

// ── sleep via list ───────────────────────────────────────────────────────────
interface SleepStage { startTime: string; endTime: string; type: string }
interface SleepDataPoint { sleep?: { interval?: { startTime?: string; endTime?: string }; stages?: SleepStage[] } }
interface SleepListResponse { dataPoints?: SleepDataPoint[]; nextPageToken?: string }

// JST date string for an RFC3339 instant.
function jstDateStrFromIso(iso: string): string {
  const ms = new Date(iso).getTime() + JST_OFFSET_SECONDS * 1000
  return new Date(ms).toISOString().slice(0, 10)
}

async function fetchSleepMinutesByDate(
  accessToken: string,
  startMs: number,
  endMs: number,
): Promise<Map<string, number>> {
  const byDate = new Map<string, number>()
  let pageToken: string | undefined
  let pages = 0
  let stoppedEarly = false
  do {
    pages++
    const url = new URL(`${HEALTH_API}/users/me/dataTypes/sleep/dataPoints`)
    url.searchParams.set('pageSize', '100')
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const res = await fetchWithRetry(url, { headers: { Authorization: `Bearer ${accessToken}` } })
    if (!res.ok) throw new Error(`Health[sleep] ${res.status}: ${await res.text()}`)
    const data = await res.json() as SleepListResponse

    // 全履歴を読まないための早期打ち切り: セッションが「新しい順」に返っていると確認できた
    // ページ (同ページ内の終了時刻が単調減少) で、全件が期間より前なら以降は不要。
    // 順序を確認できない (昇順・1 件のみ等) ときは従来どおり最後まで読む (取りこぼし防止)。
    const ends = (data.dataPoints ?? [])
      .map(dp => dp.sleep?.interval?.endTime ? new Date(dp.sleep.interval.endTime).getTime() : NaN)
      .filter(n => !Number.isNaN(n))
    const descending = ends.length >= 2 && ends.every((v, i) => i === 0 || v <= ends[i - 1])
    const allBeforeWindow = ends.length > 0 && Math.max(...ends) < startMs

    for (const dp of data.dataPoints ?? []) {
      const stages = dp.sleep?.stages ?? []
      // Attribute the session to the JST date of its end (wake) time — matches how
      // a night of sleep is conventionally logged to "that morning's" date.
      const endIso = dp.sleep?.interval?.endTime
      if (!endIso) continue
      const inWindow = new Date(endIso).getTime()
      if (inWindow < startMs || inWindow >= endMs) continue
      const date = jstDateStrFromIso(endIso)

      let asleepMs = 0
      for (const st of stages) {
        if (st.type === 'AWAKE') continue
        asleepMs += new Date(st.endTime).getTime() - new Date(st.startTime).getTime()
      }
      // Fallback: no stage breakdown → use whole interval.
      if (asleepMs === 0 && dp.sleep?.interval?.startTime) {
        asleepMs = new Date(endIso).getTime() - new Date(dp.sleep.interval.startTime).getTime()
      }
      byDate.set(date, (byDate.get(date) ?? 0) + asleepMs / 60000)
    }
    pageToken = data.nextPageToken
    if (pageToken && descending && allBeforeWindow) { stoppedEarly = true; break }
  } while (pageToken)
  console.log(`[sync] sleep pages=${pages} stoppedEarly=${stoppedEarly}`)
  return byDate
}

export interface DailyActivityData {
  date:          string
  burnKcal:      number | null
  steps:         number | null
  heartRateAvg:  number | null
  sleepMin:      number | null
}

export async function fetchActivityData(
  accessToken: string,
  startMs: number,
  endMs: number,
  failures: string[] = [],
): Promise<DailyActivityData[]> {
  const [stepsRes, calRes, hrRes, sleepRes] = await Promise.allSettled([
    dailyRollUp(accessToken, 'steps',          startMs, endMs),
    dailyRollUp(accessToken, 'total-calories', startMs, endMs),
    dailyRollUp(accessToken, 'heart-rate',     startMs, endMs),
    fetchSleepMinutesByDate(accessToken, startMs, endMs),
  ])
  collectFailures([stepsRes, calRes, hrRes, sleepRes], ['steps', 'total-calories', 'heart-rate', 'sleep'], failures)

  const steps    = stepsRes.status === 'fulfilled' ? stepsRes.value : []
  const calories = calRes.status   === 'fulfilled' ? calRes.value   : []
  const hr       = hrRes.status    === 'fulfilled' ? hrRes.value    : []
  const sleep    = sleepRes.status === 'fulfilled' ? sleepRes.value : new Map<string, number>()

  const byDate = new Map<string, DailyActivityData>()
  const get = (date: string): DailyActivityData => {
    if (!byDate.has(date)) byDate.set(date, { date, burnKcal: null, steps: null, heartRateAvg: null, sleepMin: null })
    return byDate.get(date)!
  }

  for (const p of steps) {
    const date = civilToDateStr(p.civilStartTime)
    const v = p.steps?.countSum
    if (date && v != null) get(date).steps = parseInt(v, 10)
  }
  for (const p of calories) {
    const date = civilToDateStr(p.civilStartTime)
    const v = p.totalCalories?.kcalSum
    if (date && v != null) get(date).burnKcal = Math.round(v)
  }
  for (const p of hr) {
    const date = civilToDateStr(p.civilStartTime)
    const v = p.heartRate?.beatsPerMinuteAvg
    if (date && v != null) get(date).heartRateAvg = Math.round(v)
  }
  for (const [date, minutes] of sleep) {
    get(date).sleepMin = Math.round(minutes)
  }

  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date))
}

// ── Body composition (weight / body fat) ─────────────────────────────────────
// Per spec v0.10, body composition comes from Google Health directly (Tanita data
// is assumed already synced into Google Health, R7). Both are health_metrics scope.
// weight is returned in GRAMS → convert to kg.
export interface DailyBodyData {
  date:        string
  weightKg:    number | null
  bodyFatPct:  number | null
}

export async function fetchBodyData(
  accessToken: string,
  startMs: number,
  endMs: number,
  failures: string[] = [],
): Promise<DailyBodyData[]> {
  const [weightRes, bfRes] = await Promise.allSettled([
    dailyRollUp(accessToken, 'weight',   startMs, endMs),
    dailyRollUp(accessToken, 'body-fat', startMs, endMs),
  ])
  collectFailures([weightRes, bfRes], ['weight', 'body-fat'], failures)

  const weights = weightRes.status === 'fulfilled' ? weightRes.value : []
  const bfPcts  = bfRes.status     === 'fulfilled' ? bfRes.value     : []

  const byDate = new Map<string, DailyBodyData>()
  const get = (date: string): DailyBodyData => {
    if (!byDate.has(date)) byDate.set(date, { date, weightKg: null, bodyFatPct: null })
    return byDate.get(date)!
  }

  for (const p of weights) {
    const date = civilToDateStr(p.civilStartTime)
    const grams = p.weight?.weightGramsAvg
    if (date && grams != null) get(date).weightKg = Math.round(grams / 100) / 10  // g → kg, 1 decimal
  }
  for (const p of bfPcts) {
    const date = civilToDateStr(p.civilStartTime)
    const pct = p.bodyFat?.bodyFatPercentageAvg
    if (date && pct != null) get(date).bodyFatPct = Math.round(pct * 10) / 10
  }

  return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date))
}
