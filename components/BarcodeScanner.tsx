'use client'

import { useEffect, useRef, useState } from 'react'
import type { C } from '@/lib/colors'
import { normalizeBarcode } from '@/lib/barcode'

// カメラでバーコード (JAN/EAN/UPC) を読み取る。ブラウザ標準の BarcodeDetector があればそれを使い、
// なければ (iOS Safari など) ZXing を読み込んで読み取る。同じコードを 2 回連続で読めたときだけ確定し、
// チェックデジットも検証して誤読を避ける。カメラが使えない場合は手入力に切り替えられる。

interface DetectorLike { detect(src: HTMLVideoElement): Promise<{ rawValue: string }[]> }
type DetectorCtor = new (opts: { formats: string[] }) => DetectorLike

export default function BarcodeScanner({ c, onCode, onCancel }: {
  c: C
  onCode: (gtin13: string) => void
  onCancel: () => void
}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [manual, setManual] = useState('')
  const [manualErr, setManualErr] = useState<string | null>(null)

  useEffect(() => {
    let stopped = false
    let stream: MediaStream | null = null
    let stopZxing: (() => void) | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    let last = '', streak = 0

    const accept = (raw: string) => {
      const code = normalizeBarcode(raw)
      if (!code) { last = ''; streak = 0; return }
      streak = code === last ? streak + 1 : 1
      last = code
      if (streak >= 2 && !stopped) { stopped = true; onCode(code) }
    }

    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setError('このブラウザではカメラを使えません。番号を入力してください。')
        return
      }
      try {
        const Detector = (window as unknown as { BarcodeDetector?: DetectorCtor }).BarcodeDetector
        if (Detector) {
          stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
          if (stopped) { stream.getTracks().forEach(t => t.stop()); return }
          const v = videoRef.current!
          v.srcObject = stream
          await v.play()
          const det = new Detector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e'] })
          const tick = async () => {
            if (stopped) return
            try {
              const found = await det.detect(v)
              if (found[0]) accept(found[0].rawValue)
            } catch { /* 1 フレームの失敗は無視 */ }
            if (!stopped) timer = setTimeout(tick, 150)
          }
          void tick()
        } else {
          const { BrowserMultiFormatReader } = await import('@zxing/browser')
          const { DecodeHintType, BarcodeFormat } = await import('@zxing/library')
          const hints = new Map()
          hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.EAN_13, BarcodeFormat.EAN_8, BarcodeFormat.UPC_A, BarcodeFormat.UPC_E])
          const reader = new BrowserMultiFormatReader(hints)
          const controls = await reader.decodeFromConstraints(
            { video: { facingMode: { ideal: 'environment' } }, audio: false },
            videoRef.current!,
            result => { if (result) accept(result.getText()) },
          )
          if (stopped) controls.stop()
          else stopZxing = () => controls.stop()
        }
      } catch (e) {
        const denied = e instanceof DOMException && (e.name === 'NotAllowedError' || e.name === 'SecurityError')
        setError(denied ? 'カメラの使用が許可されていません。ブラウザの設定で許可するか、番号を入力してください。' : 'カメラを起動できませんでした。番号を入力してください。')
      }
    }
    void start()

    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      stopZxing?.()
      stream?.getTracks().forEach(t => t.stop())
    }
    // onCode は親の再レンダーで変わるが、スキャンは 1 回だけ開始したいので依存に含めない。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const submitManual = () => {
    const code = normalizeBarcode(manual)
    if (!code) { setManualErr('番号が正しくありません (8桁または13桁。数字のみ)'); return }
    onCode(code)
  }

  const input: React.CSSProperties = {
    border: `1px solid ${c.outlineVar}`, borderRadius: 10, background: c.surface, color: c.onSurf,
    fontSize: 14, fontFamily: 'inherit', padding: '8px 10px', minWidth: 0, boxSizing: 'border-box', flex: 1,
  }
  const btn = (primary: boolean): React.CSSProperties => ({
    border: 'none', borderRadius: 999, height: 40, padding: '0 16px', fontSize: 13, fontWeight: 600, fontFamily: 'inherit',
    background: primary ? c.primary : c.surfHighest, color: primary ? c.onPrimary : c.onSurf, cursor: 'pointer', whiteSpace: 'nowrap',
  })

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {!error && (
        <div style={{ position: 'relative', borderRadius: 16, overflow: 'hidden', background: '#000', aspectRatio: '4 / 3' }}>
          <video ref={videoRef} playsInline muted style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          <div aria-hidden style={{ position: 'absolute', left: '10%', right: '10%', top: '38%', bottom: '38%', border: '2px solid rgba(255,255,255,.85)', borderRadius: 8 }} />
        </div>
      )}
      {error
        ? <div style={{ fontSize: 12.5, color: c.offTrack }}>{error}</div>
        : <div style={{ fontSize: 12, color: c.onSurfVar }}>商品のバーコードを枠に合わせてください。</div>}

      <div style={{ display: 'flex', gap: 6 }}>
        <input style={input} inputMode="numeric" placeholder="バーコードの番号 (例: 4901234567894)" value={manual}
          onChange={e => { setManual(e.target.value); setManualErr(null) }}
          onKeyDown={e => { if (e.key === 'Enter') submitManual() }} aria-label="バーコード番号" />
        <button type="button" style={btn(true)} onClick={submitManual}>検索</button>
      </div>
      {manualErr && <div style={{ fontSize: 12, color: c.offTrack }}>{manualErr}</div>}
      <button type="button" style={{ ...btn(false), alignSelf: 'flex-start' }} onClick={onCancel}>やめる</button>
    </div>
  )
}
