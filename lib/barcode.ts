// JAN/EAN/UPC バーコードの正規化と検証 (純粋ロジック。通信なし)。
//
// FatSecret の food.find_id_for_barcode は GTIN-13 (13 桁) を要求し、UPC-A (12 桁)・
// EAN-8 などは先頭を 0 で埋めて 13 桁にする。日本の JAN は EAN-13 (45/49 始まり) と
// EAN-8 (短縮版) があり、セブンイレブン等のプライベートブランドもこの形式。

/** GTIN (8/12/13/14 桁) のチェックデジットが正しいか。 */
export function isValidGtin(code: string): boolean {
  if (!/^\d+$/.test(code) || ![8, 12, 13, 14].includes(code.length)) return false
  const digits = code.split('').map(Number)
  const check = digits.pop()!
  // 右端 (チェックデジットの左隣) から 3,1,3,1… の重みで合計する。
  const sum = digits.reverse().reduce((s, d, i) => s + d * (i % 2 === 0 ? 3 : 1), 0)
  return (10 - (sum % 10)) % 10 === check
}

/**
 * 入力 (全角数字・ハイフン・空白を許容) を検証し、13 桁の GTIN-13 に正規化して返す。
 * 不正 (桁数違い・チェックデジット不一致) なら null。
 */
export function normalizeBarcode(input: string): string | null {
  const half = input
    .replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/[\s-]/g, '')
  if (!isValidGtin(half)) return null
  if (half.length === 14) return half[0] === '0' ? half.slice(1) : null   // GTIN-14 は先頭 0 のときだけ 13 桁へ
  return half.padStart(13, '0')
}
