// 無料枠メーターの表示用フォーマッタ。

/** リセットまでの残り時間。例: "5時間12分" / "42分" / "まもなく" */
export function formatRemainingTime(resetAt: number, now = Date.now()): string {
  const min = Math.max(0, Math.ceil((resetAt - now) / 60000))
  if (min <= 0) return 'まもなく'
  const h = Math.floor(min / 60), m = min % 60
  return h > 0 ? `${h}時間${m}分` : `${m}分`
}

/** リセット時刻 (日本時間)。例: "17:00" */
export function formatResetClock(resetAt: number): string {
  return new Date(resetAt).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Tokyo' })
}

/** 例: "17:00にリセット（あと5時間12分）" */
export function formatReset(resetAt: number, now = Date.now()): string {
  return `${formatResetClock(resetAt)}にリセット（あと${formatRemainingTime(resetAt, now)}）`
}
