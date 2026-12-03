'use client'

import { useState, useEffect, useRef } from 'react'
import { ThemeProvider, createTheme } from '@mui/material/styles'
import CssBaseline from '@mui/material/CssBaseline'
import { L, D } from '@/lib/colors'
import type { C } from '@/lib/colors'
import { daysUntil } from '@/lib/data'
import { estimateWeightTrend, estimateAdaptiveTdee, computeDailyTarget, evaluateOnTrack, TDEE_WINDOW_DAYS } from '@/lib/forecast'
import { useHealthData, LAUNCH_SYNC_DAYS, RECENT_SYNC_DAYS, FULL_SYNC_DAYS, LAUNCH_SYNC_MIN_INTERVAL_MS } from '@/lib/useHealthData'
import { useLinkStatus } from '@/lib/useLinkStatus'
import { loadUiPrefs, saveUiPrefs } from '@/lib/uiPrefs'
import { useAuth } from '@/lib/useAuth'
import { useSettings } from '@/lib/useSettings'
import { useWeeklyAdvice } from '@/lib/useWeeklyAdvice'
import type { Tab, State, Updater, TabProps } from '@/lib/types'
import HomeTab from '@/components/HomeTab'
import BalanceTab from '@/components/BalanceTab'
import ForecastTab from '@/components/ForecastTab'
import SettingsTab from '@/components/SettingsTab'
import AuthGate from '@/components/AuthGate'
import ErrorBoundary from '@/components/ErrorBoundary'
import PersonaOnboarding from '@/components/PersonaOnboarding'

const NAV = [
  { key: 'home'     as Tab, icon: 'home',       label: 'ホーム' },
  { key: 'balance'  as Tab, icon: 'monitoring',  label: '収支'   },
  { key: 'forecast' as Tab, icon: 'flag',        label: '予実'   },
  { key: 'settings' as Tab, icon: 'settings',    label: '設定'   },
]

export default function App() {
  return (
    <ErrorBoundary>
      <AuthGate>
        <AppInner />
      </AuthGate>
    </ErrorBoundary>
  )
}

function AppInner() {
  const [s, setS] = useState<State>({
    tab: 'home', dark: false,
    view: 'cumulative', range: 30,
    tgtW: 72.0, tgtDate: '', llm: 'groq',
    balOff: 0, grpOff: 0, calOff: 0, pfcOff: 0,
    wRange: 90, wOff: 0,
    tRange: 0,
    trajBasis: 'trend',
    advisorPersona: null, advisorPersonaCustom: null,
  })

  const { data: DATA, loading: dataLoading, syncing, progress, lastSynced, error: syncError, sync } = useHealthData()
  const { user, logout } = useAuth()
  const link = useLinkStatus()
  const [settingsLoaded, setSettingsLoaded] = useState(false)

  // Surface the result of an OAuth link flow. The provider callbacks redirect
  // back with ?auth=success / ?auth_error=… / ?fatsecret=success / ?fatsecret_error=…;
  // without this the user returns to the app with no idea it failed (or why).
  const [linkNotice, setLinkNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const justLinkedRef = useRef(false)   // returned from a successful link → full sync
  // Sync problems reported by the sync route (provider failures, or Google
  // returning 0 days) — shown in the same banner so they aren't silent.
  const [dismissedSyncError, setDismissedSyncError] = useState<string | null>(null)
  const notice = linkNotice
    ?? (syncError && syncError !== dismissedSyncError
      ? { ok: false, text: `同期に問題があります: ${syncError}` }
      : null)
  useEffect(() => {
    const q = new URLSearchParams(window.location.search)
    let n: { ok: boolean; text: string } | null = null
    if (q.get('auth') === 'success')            { n = { ok: true,  text: 'Google Health と連携しました。' }; justLinkedRef.current = true }
    else if (q.get('auth_error'))               n = { ok: false, text: `Google 連携に失敗しました: ${q.get('auth_error')}` }
    else if (q.get('fatsecret') === 'success')  { n = { ok: true,  text: 'FatSecret と連携しました。' }; justLinkedRef.current = true }
    else if (q.get('fatsecret_error'))          n = { ok: false, text: `FatSecret 連携に失敗しました: ${q.get('fatsecret_error')}` }
    if (n) {
      setLinkNotice(n)
      const url = new URL(window.location.href)
      for (const k of ['auth', 'auth_error', 'fatsecret', 'fatsecret_error']) url.searchParams.delete(k)
      window.history.replaceState({}, '', url.pathname + url.search + url.hash)
    }
  }, [])

  // Auto-sync once link status is known: a full-period sync right after linking,
  // otherwise a short (LAUNCH_SYNC_DAYS) sync on launch. Skipped entirely when no
  // provider is linked (nothing to pull), and when the last sync (persisted in the
  // DB, so known once the initial data load finishes) is still fresh — the manual
  // sync button is always available.
  const autoSyncRan = useRef(false)
  useEffect(() => {
    if (link.loading || dataLoading || autoSyncRan.current) return
    if (justLinkedRef.current) {
      autoSyncRan.current = true
      void sync(FULL_SYNC_DAYS)
    } else if (link.google || link.fatsecret) {
      autoSyncRan.current = true
      const fresh = lastSynced != null && Date.now() - lastSynced.getTime() < LAUNCH_SYNC_MIN_INTERVAL_MS
      if (!fresh) void sync(LAUNCH_SYNC_DAYS)
    }
  }, [link.loading, dataLoading, link.google, link.fatsecret, lastSynced, sync])

  const set: Updater = (patch) => setS(prev => ({ ...prev, ...patch }))

  // Restore this user's saved period-switch selections once their uid is known,
  // then persist any change. Stored per-uid in localStorage (see lib/uiPrefs).
  const prefsLoaded = useRef(false)
  useEffect(() => {
    const uid = user?.uid
    if (!uid || prefsLoaded.current) return
    prefsLoaded.current = true
    const p = loadUiPrefs(uid)
    const patch: Partial<State> = {}
    if (p.range  != null) patch.range  = p.range
    if (p.view   != null) patch.view   = p.view
    if (p.wRange != null) patch.wRange = p.wRange
    if (p.tRange != null) patch.tRange = p.tRange
    if (p.trajBasis != null) patch.trajBasis = p.trajBasis
    if (Object.keys(patch).length) set(patch)
  }, [user])

  useEffect(() => {
    const uid = user?.uid
    if (!uid || !prefsLoaded.current) return
    saveUiPrefs(uid, { range: s.range, view: s.view, wRange: s.wRange, tRange: s.tRange, trajBasis: s.trajBasis })
  }, [user, s.range, s.view, s.wRange, s.tRange, s.trajBasis])

  // Persist goal settings to the cloud; load stored values on mount.
  useSettings(
    { tgtW: s.tgtW, tgtDate: s.tgtDate, llm: s.llm, advisorPersona: s.advisorPersona, advisorPersonaCustom: s.advisorPersonaCustom },
    loaded => {
      set({
        tgtW: loaded.tgtW, tgtDate: loaded.tgtDate, llm: loaded.llm,
        advisorPersona: loaded.advisorPersona, advisorPersonaCustom: loaded.advisorPersonaCustom,
      })
      setSettingsLoaded(true)
    },
  )

  // Days remaining is DERIVED from the goal date, so it counts down over time
  // and keeps the balance-target line correct. Falls back to a sane horizon
  // before settings load (tgtDate is still '').
  const daysLeft = s.tgtDate ? daysUntil(s.tgtDate) : 86

  const c: C = s.dark ? D : L

  const theme = createTheme({
    palette: { mode: s.dark ? 'dark' : 'light' },
    typography: { fontFamily: 'Roboto, "Noto Sans JP", system-ui, sans-serif' },
  })

  const handleSync = () => { void sync(RECENT_SYNC_DAYS) }

  // Friendly "how much is syncing" label for the progress row.
  const syncScopeLabel = (d: number) => d >= FULL_SYNC_DAYS ? '全期間' : `直近${d}日分`

  // Weight-trend estimator (outlier-cleaned, EWMA-smoothed weight vs. calendar
  // time only — never against self-reported cumulative balance) drives both the
  // trajectory prediction and the adaptive-TDEE-based daily target. See
  // lib/forecast.ts and docs/SPEC.md §5.2.4 for why k is now a fixed constant
  // instead of a regression-calibrated value. curW/startW are derived from the
  // same trend (not a separately-computed moving average) so that the
  // displayed current weight, progress bar, and dailyTarget/AI-advisor
  // calculations all agree — a single source of truth (see lib/advisor.ts,
  // which independently derives curW the same way).
  const trend    = estimateWeightTrend(DATA)
  const curW     = Math.round(trend.latestSmoothed * 10) / 10
  const startW   = trend.points.length ? Math.round(trend.points[0].smoothed * 10) / 10 : 0
  const remainKg = Math.max(0, curW - s.tgtW)
  const pct      = Math.min(100, Math.max(0, (startW - curW) / ((startW - s.tgtW) || 1) * 100))
  // Unsmoothed — EWMA lags by design, so a display explicitly labeled "latest
  // as-logged value" (Settings) needs the raw last weigh-in, not the trend.
  const latestRawWeight = trend.points.length ? trend.points[trend.points.length - 1].raw : curW

  const tdeeWindow = DATA.slice(-TDEE_WINDOW_DAYS)
  const tdee = estimateAdaptiveTdee(tdeeWindow, estimateWeightTrend(tdeeWindow))
  const avgBurnFallback = tdeeWindow.length ? tdeeWindow.reduce((s, x) => s + x.burn, 0) / tdeeWindow.length : 0
  const { dailyTargetSurplus: dailyTarget, targetIntake, tdeeSource } =
    computeDailyTarget({ curW, tgtW: s.tgtW, daysLeft, tdee, avgBurnFallback })
  const today   = DATA[DATA.length - 1]
  const { onTrack } = evaluateOnTrack({ curW, tgtW: s.tgtW, daysLeft, trend })

  // FR-4.4: on launch, run this week's auto-advice once (catch-up if Sunday was
  // missed). Wait until goal settings are loaded so we pass the real target.
  const { advice: weeklyAdvice } = useWeeklyAdvice({
    tgtW: s.tgtW, days: daysLeft, provider: s.llm, ready: settingsLoaded,
    persona: s.advisorPersona ?? 'trainer', personaCustom: s.advisorPersonaCustom,
  })

  const tabTitle = { home: 'ホーム', balance: '収支', forecast: '予実', settings: '設定' }[s.tab]
  const backdrop = s.dark ? '#05140f' : '#c4cfc8'

  const props: TabProps = { s, set, c, data: DATA, daysLeft, dailyTarget, targetIntake, tdeeSource, curW, latestRawWeight, startW, remainKg, pct, onTrack, today, syncing, lastSynced, sync, weeklyAdvice, userEmail: user?.email ?? null }

  const syncLabel = (() => {
    if (!lastSynced) return '未同期'
    const now = new Date()
    const sameDay = lastSynced.toDateString() === now.toDateString()
    const time = lastSynced.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
    if (sameDay) return `最終同期 ${time}`
    const date = lastSynced.toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' })
    return `最終同期 ${date} ${time}`
  })()

  return (
    <ThemeProvider theme={theme}>
      <CssBaseline />
      <div className="app-backdrop" style={{
        display: 'flex', justifyContent: 'center', alignItems: 'flex-start',
        background: backdrop,
        fontFamily: '"Noto Sans JP", Roboto, system-ui, sans-serif',
        transition: 'background .3s',
      }}>
        <div className="app-frame" style={{
          background: c.surface, color: c.onSurf,
          display: 'flex', flexDirection: 'column',
          position: 'relative',
        }}>

          {/* Top App Bar */}
          <div style={{
            flex: 'none', height: 60, display: 'flex', alignItems: 'center',
            gap: 4, padding: '0 8px 0 18px',
            background: c.surface, position: 'relative', zIndex: 5,
          }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 22, fontWeight: 500, lineHeight: '26px', color: c.onSurf }}>{tabTitle}</div>
              <div style={{ fontSize: 11, color: c.onSurfVar, lineHeight: '14px', marginTop: 1 }}>{syncLabel}</div>
            </div>
            <button type="button" onClick={handleSync} title="同期" style={{
              width: 44, height: 44, border: 'none', background: 'none',
              borderRadius: 999, display: 'flex', alignItems: 'center', justifyContent: 'center',
              cursor: 'pointer', color: c.onSurfVar,
            }}>
              <span className="ms" style={{
                fontSize: 22, display: 'inline-block',
                animation: syncing ? 'spin 1s linear infinite' : 'none',
              }}>sync</span>
            </button>
            <button type="button" onClick={() => set({ dark: !s.dark })} title="テーマ切替" style={{
              width: 44, height: 44, border: 'none', background: 'none',
              borderRadius: 999, display: 'flex', alignItems: 'center', justifyContent: 'center',
              cursor: 'pointer', color: c.onSurfVar,
            }}>
              <span className="ms" style={{ fontSize: 22 }}>{s.dark ? 'light_mode' : 'dark_mode'}</span>
            </button>
            <button type="button" onClick={() => { void logout() }} title="サインアウト" style={{
              width: 44, height: 44, border: 'none', background: 'none',
              borderRadius: 999, display: 'flex', alignItems: 'center', justifyContent: 'center',
              cursor: 'pointer', color: c.onSurfVar,
            }}>
              <span className="ms" style={{ fontSize: 22 }}>logout</span>
            </button>
          </div>

          {/* OAuth link result / sync problem banner (success / failure with the reason). */}
          {notice && (
            <div style={{
              flex: 'none', display: 'flex', alignItems: 'flex-start', gap: 8,
              padding: '10px 14px', zIndex: 5,
              background: notice.ok ? c.onTrackC : c.offTrackC,
              color: notice.ok ? c.onTrack : c.offTrack,
            }}>
              <span className="ms" style={{ fontSize: 18, flex: 'none', marginTop: 1 }}>
                {notice.ok ? 'check_circle' : 'error'}
              </span>
              <span style={{ flex: 1, fontSize: 12.5, lineHeight: '18px', wordBreak: 'break-word' }}>{notice.text}</span>
              <button type="button" onClick={() => (linkNotice ? setLinkNotice(null) : setDismissedSyncError(syncError))} aria-label="閉じる" style={{
                flex: 'none', border: 'none', background: 'none', cursor: 'pointer',
                color: 'inherit', display: 'inline-flex', padding: 0,
              }}>
                <span className="ms" style={{ fontSize: 18 }}>close</span>
              </button>
            </div>
          )}

          {/* Sync progress bar (determinate, step-based). 3px track + label row. */}
          <div style={{
            flex: 'none', height: 3, background: syncing ? c.primaryC : 'transparent',
            overflow: 'hidden', position: 'relative', zIndex: 5,
          }} role="progressbar"
            aria-valuenow={progress?.pct ?? 0} aria-valuemin={0} aria-valuemax={100} aria-label="同期の進捗">
            {syncing && (
              <div style={{
                position: 'absolute', top: 0, bottom: 0, left: 0,
                width: `${progress?.pct ?? 0}%`, background: c.primary,
                transition: 'width .3s ease',
              }} />
            )}
          </div>
          {syncing && progress && (
            <div style={{
              flex: 'none', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '4px 16px', background: c.surface, zIndex: 5,
              fontSize: 11, color: c.onSurfVar,
            }}>
              <span>{syncScopeLabel(progress.days)}・{progress.label}</span>
              <span style={{ fontFeatureSettings: '"tnum"' }}>{progress.pct}%</span>
            </div>
          )}

          {/* Scroll content */}
          <div className="scroll" style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', padding: '4px 14px 96px' }}>
            {s.tab === 'home'     && <HomeTab     {...props} />}
            {s.tab === 'balance'  && <BalanceTab  {...props} />}
            {s.tab === 'forecast' && <ForecastTab {...props} />}
            {s.tab === 'settings' && <SettingsTab {...props} />}
          </div>

          {/* Bottom Navigation */}
          <div style={{
            flex: 'none', height: 80,
            background: c.surf, borderTop: `1px solid ${c.outlineVar}`,
            display: 'flex', alignItems: 'flex-start',
            padding: '12px 8px 0', position: 'relative', zIndex: 5,
          }}>
            {NAV.map(item => {
              const active = s.tab === item.key
              return (
                <button type="button" key={item.key} onClick={() => set({ tab: item.key })} style={{
                  flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center',
                  gap: 4, background: 'none', border: 'none', padding: '2px 0',
                  cursor: 'pointer', fontFamily: 'inherit',
                }}>
                  <div style={{
                    width: 60, height: 30, borderRadius: 999,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    background: active ? c.secondaryC : 'transparent',
                    transition: 'background .2s',
                  }}>
                    <span className="ms" style={{
                      fontSize: 23,
                      color: active ? c.onSecC : c.onSurfVar,
                      fontVariationSettings: active ? "'FILL' 1" : "'FILL' 0",
                    }}>{item.icon}</span>
                  </div>
                  <span style={{ fontSize: 11, fontWeight: active ? 700 : 500, color: active ? c.onSurf : c.onSurfVar }}>
                    {item.label}
                  </span>
                </button>
              )
            })}
          </div>

        </div>
      </div>
      {settingsLoaded && s.advisorPersona == null && (
        <PersonaOnboarding c={c} onChange={(persona, personaCustom) => set({ advisorPersona: persona, advisorPersonaCustom: personaCustom })} />
      )}
    </ThemeProvider>
  )
}
