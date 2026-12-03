import { sql } from './db'
import { rowsToCalibratedDayData, type DailyRow } from './data'
import { buildAdvicePrompt, LONG_TERM_WINDOW_DAYS, type AdvisorPersona } from './advisor'
import { chat, type LlmConfig } from './groq'
import { estimateQuota, recordUsage, cacheRpd, getCachedRpd, type QuotaEstimate } from './quota'

// Shared advice-generation core, used by both the manual route and the weekly
// auto-run (FR-4.4). Keeps quota tracking / usage recording in one place.

export interface GenerateArgs {
  userId: string
  tgtW: number
  days: number
  cfg:  LlmConfig
  persona: AdvisorPersona
  personaCustom?: string | null
}

export type GenerateResult =
  | { ok: true;  advice: string; quota: QuotaEstimate; promptTokens: number; compTokens: number }
  | { ok: false; reason: 'quota_exhausted' | 'no_data' | 'rate_limited' | 'llm_error'; quota?: QuotaEstimate; message?: string }

async function recentData(userId: string, days = LONG_TERM_WINDOW_DAYS) {
  // Includes today (JST) if a row exists — e.g. today's weigh-in — so the
  // weight trend the advisor references isn't stuck a day stale. Today's food
  // log is usually incomplete though (near-zero/partial intake), so
  // buildAdvicePrompt (lib/advisor.ts) separately excludes today from every
  // calorie-balance-derived figure (7-day table, TDEE window, etc.) while
  // still using it for the weight trend.
  const rows = await sql`
    SELECT date::text AS date,
           burn_kcal, steps, heart_rate_avg, sleep_min,
           weight_kg, body_fat_pct,
           intake_kcal, p_g, f_g, c_g, foods
    FROM (
      SELECT * FROM daily_data
      WHERE user_id = ${userId}
      ORDER BY date DESC LIMIT ${days}
    ) recent
    ORDER BY date ASC
  ` as DailyRow[]
  return rowsToCalibratedDayData(rows)
}

/**
 * Generate advice from the last LONG_TERM_WINDOW_DAYS days and record token
 * usage. Performs a pre-flight quota check for the default (Groq) provider;
 * BYOK skips it (the user's own budget). Does NOT persist to advice_log —
 * the caller decides that.
 */
export async function generateAdvice(args: GenerateArgs): Promise<GenerateResult> {
  const provider = args.cfg.provider ?? 'groq'
  const { userId } = args

  if (provider === 'groq') {
    const pre = await estimateQuota(userId, getCachedRpd(userId))
    if (pre.exhausted) return { ok: false, reason: 'quota_exhausted', quota: pre }
  }

  const data = await recentData(userId)
  if (data.length === 0) return { ok: false, reason: 'no_data' }

  const messages = buildAdvicePrompt({
    data, tgtW: args.tgtW, days: args.days,
    persona: args.persona, personaCustom: args.personaCustom,
  })

  try {
    const result = await chat(messages, args.cfg)
    await recordUsage(userId, result.promptTokens, result.compTokens, provider)
    cacheRpd(userId, result.rateLimit)
    const quota = await estimateQuota(userId, result.rateLimit.remainingRequests)
    return {
      ok: true, advice: result.text, quota,
      promptTokens: result.promptTokens, compTokens: result.compTokens,
    }
  } catch (e) {
    const err = e as import('./groq').LlmError
    if (err.rateLimit) cacheRpd(userId, err.rateLimit)
    console.error('[advice] LLM request failed:', err.message)
    return {
      ok: false,
      reason: err.status === 429 ? 'rate_limited' : 'llm_error',
      // 応答が来なかった場合 (タイムアウト) と、AI側が 5xx を返した場合 (過負荷) を区別して案内する。
      message: err.timeout
        ? 'AIサービスからの応答がありませんでした (時間切れ)。しばらく待ってからもう一度お試しください。'
        : err.status && err.status >= 500
          ? 'AIサービスが混み合っています。しばらく待ってからもう一度お試しください。'
          : err.message,
    }
  }
}

/** Save an advice entry. week_start is required for kind='weekly'. */
export async function logAdvice(userId: string, kind: 'manual' | 'weekly', advice: string, weekStart?: string): Promise<void> {
  await sql`
    INSERT INTO advice_log (user_id, kind, week_start, advice)
    VALUES (${userId}, ${kind}, ${weekStart ?? null}, ${advice})
  `
}
