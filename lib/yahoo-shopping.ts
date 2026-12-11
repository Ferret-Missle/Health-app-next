// Yahoo!ショッピング 商品検索API (v3) で JAN から商品名を引く。
// セブンイレブンなどのプライベートブランドは Open Food Facts に無いことが多く、
// その場合の商品名の手がかりにする。Client ID (無料) を環境変数 YAHOO_CLIENT_ID に設定すると有効になる。
// https://developer.yahoo.co.jp/webapi/shopping/v3/itemsearch.html

export const yahooConfigured = (): boolean => !!process.env.YAHOO_CLIENT_ID

interface YahooResponse {
  hits?: { name?: string; janCode?: string; brand?: { name?: string } }[]
}

/** 出品タイトルから【】の販促文言などを除いて短くする (AI に渡す前の軽い整形)。 */
export function cleanListingTitle(t: string): string {
  return t.replace(/【[^】]*】/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
}

/** JAN (13 桁) に一致する商品名を最大 3 件返す。見つからない/未設定/通信失敗は空配列。 */
export async function lookupYahooShopping(gtin13: string): Promise<string[]> {
  const appid = process.env.YAHOO_CLIENT_ID
  if (!appid) return []
  try {
    const qs = new URLSearchParams({ appid, jan_code: gtin13, results: '5' })
    const res = await fetch(`https://shopping.yahooapis.jp/ShoppingWebService/V3/itemSearch?${qs}`, {
      signal: AbortSignal.timeout(8000), cache: 'no-store',
    })
    if (!res.ok) return []
    const d = await res.json() as YahooResponse
    const names = (d.hits ?? []).map(h => cleanListingTitle(h.name ?? '')).filter(Boolean)
    return [...new Set(names)].slice(0, 3)
  } catch {
    return []
  }
}
