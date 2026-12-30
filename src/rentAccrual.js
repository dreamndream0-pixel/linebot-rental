// src/rentAccrual.js — 依租期分攤：把一筆租金收款按天數攤到它的租期，算出落在某段期間內的金額
const DAY = 86400000
const dayNo = d => Math.floor(new Date(d).getTime() / DAY)

// amount：整筆收款；periodStart~periodEnd：租期（含頭尾）；from~to：要算的期間（null 表示不設限）
// 用累計進位，連續不重疊的期間加總會剛好等於 amount。租期不合法時回 null。
function allocate(amount, periodStart, periodEnd, from, to) {
  if (!periodStart || !periodEnd) return null
  const s = dayNo(periodStart), e = dayNo(periodEnd)
  const total = e - s + 1
  if (!(total > 0)) return null
  const cum = x => Math.round(amount * Math.min(Math.max(x - s, 0), total) / total)
  const lo = from ? dayNo(from) : -Infinity
  const hi = to ? dayNo(to) + 1 : Infinity
  if (hi <= lo) return 0
  return cum(hi) - cum(lo)
}

module.exports = { allocate }
