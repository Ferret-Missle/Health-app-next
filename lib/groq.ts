// Provider-agnostic LLM adapter (FR-4.3). Default = Gemini free tier (Google AI
// Studio, OpenAI-compatible endpoint); BYOK lets the user point at any
// OpenAI-compatible /chat/completions endpoint.
// Groq の llama-3.3-70b-versatile は 2026-08-16 に廃止されたため既定を変更した。

/** マルチモーダル (画像入力) 用のコンテンツ片。OpenAI 互換の content 配列形式。 */
export type LlmContentPart =
  | { type: 'text';      text: string }
  | { type: 'image_url'; image_url: { url: string } }   // data:image/jpeg;base64,... も可

export interface LlmMessage {
  role:    'system' | 'user' | 'assistant'
  content: string | LlmContentPart[]
}

/** Rate-limit signals parsed from Groq's x-ratelimit-* response headers. */
export interface RateLimit {
  remainingRequests: number | null  // x-ratelimit-remaining-requests (RPD remaining)
  remainingTokens:   number | null  // x-ratelimit-remaining-tokens (TPM remaining, per minute)
  resetRequests:     string | null  // x-ratelimit-reset-requests (e.g. "2m59s")
}

export interface LlmResult {
  text:         string
  promptTokens: number
  compTokens:   number
  rateLimit:    RateLimit
}

export interface LlmConfig {
  provider?: 'groq' | 'byok'
  apiKey?:   string   // BYOK key; falls back to GEMINI_API_KEY for the default provider
  baseUrl?:  string   // BYOK endpoint; defaults to Gemini
  model?:    string
}

/** chat() が投げるエラー。status は HTTP ステータス (タイムアウト/通信断は 504 相当)。 */
export type LlmError = Error & {
  status?:       number
  rateLimit?:    RateLimit
  timeout?:      boolean   // 応答が来なかった (全体/無通信タイムアウト・通信断)
  retryAfterMs?: number
}

const DEFAULT_BASE  = 'https://generativelanguage.googleapis.com/v1beta/openai'
const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-3.8-flash'
// 既定モデルが応答しない/失敗したときに 1 度だけ切り替える軽量モデル (既定経路のみ)。
// gemini-2.5-flash は新規ユーザー向けに提供終了 (404) のため gemini-3.5-flash-lite を使う。
const FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || 'gemini-3.5-flash-lite'
// 既定経路は思考トークンも max_tokens を消費するため、BYOK より大きく取る。
const BYOK_MAX_TOKENS    = 700
const DEFAULT_MAX_TOKENS = 2048

const toInt = (v: string | null): number | null => {
  if (v == null) return null
  const n = parseInt(v, 10)
  return Number.isNaN(n) ? null : n
}

// 一時的な過負荷 (503: high demand 等) は数秒で解消することが多いため自動リトライする。
// route の maxDuration (60s) を超えると Vercel が非JSONのエラーページを返してしまうため、
// 全体の時間予算 (TOTAL_BUDGET_MS) を設け、超えそうなら自前でエラーを投げて JSON で返す。
//
// 応答はストリーミング (SSE) で受け取り、「最後のデータ受信から IDLE_TIMEOUT_MS 無通信」を
// 異常とみなす。生成が遅いだけで流れ続けている場合は待ち、固まっている場合は早く見切って
// リトライ/フォールバックモデルへ移る。
const RETRY_STATUSES     = new Set([500, 502, 503, 504])
const MAX_ATTEMPTS       = 3       // 1 モデルあたりの最大試行回数
const RETRY_BASE_MS      = 1000
const RETRY_MAX_WAIT_MS  = 5000
const TOTAL_BUDGET_MS    = 50_000  // DB 取得など LLM 以外の処理を差し引いた上限 (maxDuration 60s)
const PRIMARY_BUDGET_MS  = 25_000  // 既定モデルに使う時間 (残りはフォールバックモデルへ)
const ATTEMPT_TIMEOUT_MS = 25_000  // 1 回の試行の上限
const IDLE_TIMEOUT_MS    = 15_000  // 無通信がこれを超えたら応答なしとみなす
const MIN_ATTEMPT_MS     = 8_000   // これ未満しか残っていなければ再試行しない

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

const retryable = (e: LlmError) => e.timeout === true || (e.status != null && RETRY_STATUSES.has(e.status))

function retryDelay(e: LlmError, attempt: number): number {
  const ms = e.retryAfterMs ?? RETRY_BASE_MS * 2 ** attempt
  return Math.min(ms, RETRY_MAX_WAIT_MS)
}

/** 1 回分のリクエスト。全体 budgetMs と無通信 IDLE_TIMEOUT_MS の両方で打ち切る。 */
async function requestOnce(
  baseUrl: string, apiKey: string, body: Record<string, unknown>, budgetMs: number,
): Promise<LlmResult> {
  const ac = new AbortController()
  const total = setTimeout(() => ac.abort(), budgetMs)
  let idle: ReturnType<typeof setTimeout> | undefined
  const arm = () => { clearTimeout(idle); idle = setTimeout(() => ac.abort(), IDLE_TIMEOUT_MS) }
  arm()

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body:    JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }),
      signal:  ac.signal,
    })
    const rateLimit: RateLimit = {
      remainingRequests: toInt(res.headers.get('x-ratelimit-remaining-requests')),
      remainingTokens:   toInt(res.headers.get('x-ratelimit-remaining-tokens')),
      resetRequests:     res.headers.get('x-ratelimit-reset-requests'),
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      const err = new Error(`LLM request failed: ${res.status} ${detail}`) as LlmError
      err.status = res.status
      err.rateLimit = rateLimit
      const ra = Number(res.headers.get('retry-after'))
      if (Number.isFinite(ra) && ra > 0) err.retryAfterMs = ra * 1000
      throw err
    }

    let text = ''
    let promptTokens = 0
    let compTokens = 0
    const consume = (json: {
      choices?: { delta?: { content?: string | null }; message?: { content?: string | null } }[]
      usage?:   { prompt_tokens?: number; completion_tokens?: number } | null
    }) => {
      const c = json.choices?.[0]
      text += c?.delta?.content ?? c?.message?.content ?? ''
      if (json.usage) {
        promptTokens = json.usage.prompt_tokens ?? promptTokens
        compTokens   = json.usage.completion_tokens ?? compTokens
      }
    }

    if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      // ストリーミング非対応の BYOK 先などは通常の JSON 応答として読む。
      consume(await res.json())
    } else {
      const reader  = res.body!.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      const handleLine = (line: string) => {
        if (!line.startsWith('data:')) return
        const payload = line.slice(5).trim()
        if (!payload || payload === '[DONE]') return
        try { consume(JSON.parse(payload)) } catch { /* 壊れた断片は無視 */ }
      }
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        arm()
        buf += decoder.decode(value, { stream: true })
        let nl: number
        while ((nl = buf.indexOf('\n')) >= 0) {
          handleLine(buf.slice(0, nl).trimEnd())
          buf = buf.slice(nl + 1)
        }
      }
      handleLine(buf.trim())
    }

    text = text.trim()
    // 本文が空 (思考トークンで max_tokens を使い切った等) なら失敗扱いにし、次のモデルへ回す。
    if (!text) {
      const err = new Error('LLM returned an empty response') as LlmError
      err.timeout = false   // 通信断ではない (catch で 504 に包み直さない・リトライしない)
      throw err
    }
    return { text, promptTokens, compTokens, rateLimit }
  } catch (e) {
    // HTTP エラー・空応答など、すでに LlmError として分類済みのものはそのまま投げる。
    if (!ac.signal.aborted && ((e as LlmError).status != null || (e as LlmError).timeout === false)) throw e
    // 全体/無通信タイムアウトや通信断は 504 相当として扱う。
    const reason = ac.signal.aborted ? 'timed out' : `failed: ${e instanceof Error ? e.message : String(e)}`
    const err = new Error(`LLM request ${reason}`) as LlmError
    err.status  = 504
    err.timeout = true
    throw err
  } finally {
    clearTimeout(total)
    clearTimeout(idle)
  }
}

export async function chat(messages: LlmMessage[], cfg: LlmConfig = {}): Promise<LlmResult> {
  const isByok  = cfg.provider === 'byok'
  const baseUrl = isByok ? (cfg.baseUrl || DEFAULT_BASE) : DEFAULT_BASE
  const apiKey  = cfg.apiKey || process.env.GEMINI_API_KEY
  const model   = cfg.model || DEFAULT_MODEL

  if (!apiKey) throw new Error('LLM API key missing (set GEMINI_API_KEY or supply a BYOK key)')

  const bodyFor = (m: string, isFallback: boolean) => ({
    model: m,
    messages,
    // Low temperature for consistency: the same week's data should yield
    // stable advice rather than a different angle each run.
    temperature: 0.2,
    max_tokens:  isByok ? BYOK_MAX_TOKENS : DEFAULT_MAX_TOKENS,
    // Gemini 3 は思考を完全に無効化できず、'minimal' はエラーになるため 'low' を指定する。
    // BYOK 先が未知の API・フォールバックモデル (対応パラメータ不明) の場合は送らない。
    ...(isByok || isFallback ? {} : { reasoning_effort: 'low' }),
  })

  // 既定経路のみ、既定モデルが失敗したら軽量モデルへ切り替える (BYOK/モデル明示時は対象外)。
  const models = !isByok && !cfg.model && FALLBACK_MODEL !== model ? [model, FALLBACK_MODEL] : [model]

  const start = Date.now()
  const deadline = start + TOTAL_BUDGET_MS
  let firstErr: LlmError | null = null   // 全モデル失敗時は主モデルの原因を返す (フォールバックの404等で隠さない)

  for (let i = 0; i < models.length; i++) {
    // フォールバックが控えている間は、既定モデルが全時間を使い切らないようにする。
    const phaseDeadline = i < models.length - 1 ? Math.min(deadline, start + PRIMARY_BUDGET_MS) : deadline
    const body = bodyFor(models[i], i > 0)

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const remaining = phaseDeadline - Date.now()
      if (attempt > 0 && remaining < MIN_ATTEMPT_MS) break
      try {
        return await requestOnce(baseUrl, apiKey, body, Math.min(ATTEMPT_TIMEOUT_MS, Math.max(remaining, 1000)))
      } catch (e) {
        const err = e as LlmError
        firstErr ??= err
        console.error(`[llm] model=${models[i]} attempt=${attempt + 1} failed:`, err.message.slice(0, 300))
        if (!retryable(err)) {
          // 認証エラーはモデルを変えても直らないので、フォールバックせず即返す。
          if (err.status === 401 || err.status === 403) throw firstErr
          break
        }
        if (attempt < MAX_ATTEMPTS - 1) {
          await sleep(Math.min(retryDelay(err, attempt), Math.max(0, phaseDeadline - Date.now() - MIN_ATTEMPT_MS)))
        }
      }
    }
  }

  throw firstErr ?? new Error('LLM request failed')
}
