import { sql } from './db'
import type { RateLimit } from './groq'

// Gemini 無料枠の自己管理 (本日あと約N回 / リセットまでの時間)。
//
// - 使用量は自前で llm_usage に記録して数える (Gemini は残量ヘッダーを返さない)。
// - Gemini の日次クォータは **太平洋時間の 0 時 (日本時間 17 時 / 夏時間は 16 時)** にリセットされるため、
//   集計の区切りも太平洋時間にする (日本時間 0 時で区切ると、まだ Google 側で消費済みの分を忘れてしまう)。
// - 1 日のトークン予算 TPD_LIMIT をアドバイスと写真登録で共有する。写真は 1 回あたりのトークンが
//   アドバイスと違うため、平均は用途 (kind) ごとの直近 5 回で出す。
//   用途の区別はスキーマ変更を避けるため provider 列に ':photo' を付けて記録する。
// - GEMINI_RPD_LIMIT (任意) を設定すると、1 日のリクエスト数の上限でも残りを制限する。
const TPD_LIMIT        = parseInt(process.env.GROQ_TPD_LIMIT || '24000', 10)
const RPD_LIMIT        = parseInt(process.env.GEMINI_RPD_LIMIT || '0', 10) || null
const BOOTSTRAP_ADVICE = parseInt(process.env.GROQ_BOOTSTRAP_TOKENS || '1200', 10)   // 履歴がないときの 1 回あたり平均
const BOOTSTRAP_PHOTO  = parseInt(process.env.GEMINI_PHOTO_BOOTSTRAP_TOKENS || '3000', 10)
const QUOTA_TZ         = 'America/Los_Angeles'

export type QuotaKind = 'advice' | 'photo'

export interface QuotaEstimate {
  remaining:      number   // 本日あと約N回 (kind の用途で換算)
  exhausted:      boolean
  tokensUsed:     number   // 今日 (リセット周期) に使ったトークン
  limitTokens:    number   // 1 日のトークン予算 (進捗バー用)
  avgPerQuestion: number   // 見積もりに使った 1 回あたり平均トークン
  remainingRpd:   number | null  // 直近の応答ヘッダー、または GEMINI_RPD_LIMIT 由来の残りリクエスト数
  resetAt:        number   // 次回リセット時刻 (epoch ms)
}

/** 用途ごとに provider 列へ書く値。advice は従来どおり、photo は ':photo' を付ける。 */
const tagOf = (provider: string, kind: QuotaKind) => (kind === 'photo' ? `${provider}:photo` : provider)

/** 現在のリセット周期 (太平洋時間の日付) の開始・終了 (epoch 秒)。夏時間も DB が正しく扱う。 */
async function resetWindow(): Promise<{ startMs: number; resetMs: number }> {
  const rows = await sql`
    SELECT
      EXTRACT(EPOCH FROM date_trunc('day', NOW() AT TIME ZONE ${QUOTA_TZ}) AT TIME ZONE ${QUOTA_TZ}) AS start_s,
      EXTRACT(EPOCH FROM (date_trunc('day', NOW() AT TIME ZONE ${QUOTA_TZ}) + INTERVAL '1 day') AT TIME ZONE ${QUOTA_TZ}) AS reset_s
  ` as { start_s: string; reset_s: string }[]
  return { startMs: Number(rows[0].start_s) * 1000, resetMs: Number(rows[0].reset_s) * 1000 }
}

type Row = { prompt_tokens: number; comp_tokens: number }
const total = (rows: Row[]) => rows.reduce((s, r) => s + (r.prompt_tokens ?? 0) + (r.comp_tokens ?? 0), 0)

/** 今リセット周期の合計トークン・リクエスト数と、kind 別の直近平均トークン。 */
async function usage(userId: string, provider: string, kind: QuotaKind, startMs: number) {
  const photoTag = tagOf(provider, 'photo')
  const [todayRows, recentRows] = await Promise.all([
    sql`
      SELECT prompt_tokens, comp_tokens
      FROM llm_usage
      WHERE user_id = ${userId} AND provider IN (${provider}, ${photoTag})
        AND used_at >= to_timestamp(${startMs / 1000}::float8)
    `,
    sql`
      SELECT prompt_tokens, comp_tokens
      FROM llm_usage
      WHERE user_id = ${userId} AND provider = ${tagOf(provider, kind)}
      ORDER BY used_at DESC
      LIMIT 5
    `,
  ])
  const today = todayRows as Row[]
  const recent = recentRows as Row[]
  const bootstrap = kind === 'photo' ? BOOTSTRAP_PHOTO : BOOTSTRAP_ADVICE
  const avg = recent.length ? total(recent) / recent.length : bootstrap
  return { used: total(today), count: today.length, avg: Math.max(avg, 1) }
}

/**
 * 本日あと約N回 ≒ min(残りRPD, 本日の残りトークン ÷ 1回の平均トークン)
 * remainingRpd は直近の応答ヘッダー (Gemini は返さない) か、GEMINI_RPD_LIMIT − 本日の回数。
 * どちらも分からなければトークン予算だけで見積もる。kind は換算に使う 1 回あたり平均の用途。
 */
export async function estimateQuota(
  userId: string, remainingRpd: number | null = null, provider = 'groq', kind: QuotaKind = 'advice',
): Promise<QuotaEstimate> {
  const { startMs, resetMs } = await resetWindow()
  const { used, count, avg } = await usage(userId, provider, kind, startMs)
  const remainingTokens = Math.max(0, TPD_LIMIT - used)
  const byTokens = Math.floor(remainingTokens / avg)
  const rpd = RPD_LIMIT != null ? Math.max(0, RPD_LIMIT - count) : remainingRpd
  const remaining = rpd != null ? Math.min(rpd, byTokens) : byTokens

  return {
    remaining:      Math.max(0, remaining),
    exhausted:      remaining <= 0,
    tokensUsed:     used,
    limitTokens:    TPD_LIMIT,
    avgPerQuestion: Math.round(avg),
    remainingRpd:   rpd,
    resetAt:        resetMs,
  }
}

/** Record one LLM call's token usage. kind='photo' は provider 列に ':photo' を付けて区別する。 */
export async function recordUsage(
  userId: string, promptTokens: number, compTokens: number, provider = 'groq', kind: QuotaKind = 'advice',
): Promise<void> {
  await sql`
    INSERT INTO llm_usage (user_id, provider, prompt_tokens, comp_tokens)
    VALUES (${userId}, ${tagOf(provider, kind)}, ${promptTokens}, ${compTokens})
  `
}

/** Per-user cache of the latest header-reported remaining RPD so GET can show it
 * without a call. RPD is tied to the API key, which can be per-user (BYOK). */
const rpdCache = new Map<string, { value: number | null; at: number }>()

export function cacheRpd(userId: string, rl: RateLimit): void {
  if (rl.remainingRequests != null) {
    rpdCache.set(userId, { value: rl.remainingRequests, at: Date.now() })
  }
}

export function getCachedRpd(userId: string): number | null {
  const hit = rpdCache.get(userId)
  // Treat as stale after 10 min (RPD resets daily, but a stale value is only a hint).
  if (!hit || Date.now() - hit.at > 10 * 60 * 1000) return null
  return hit.value
}
