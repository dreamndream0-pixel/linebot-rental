// src/ragicWriteback.js — 收款回寫 Ragic「租金繳納明細」（Ragic 當備份；回寫失敗不影響系統收款）
// 只動收款相關四個欄位：已繳金額、繳款日期、繳款方式、已收款；其餘欄位一律不碰。
// 環境變數：RAGIC_API_KEY、RAGIC_RENT_FORM_URL（未設定則停用）
const FIELD = {
  contractNo: '1000565',  // 合約編號
  paidAmount: '1000581',  // 已繳金額
  paidDate: '1000582',    // 繳款日期
  payMethod: '1000584',   // 繳款方式
  received: '1000585',    // 已收款
}
const RAGIC_PAY_METHODS = ['匯款', '現金']
const DAY = 86400000

function ymd(d) {
  return d ? new Date(d).toISOString().slice(0, 10) : null
}

// 說明欄 "116/02/20~116/08/19"（民國）→ 期別起日 "2027-02-20"；解析不了回 null
function rocPeriodStart(desc) {
  const m = /(\d{2,3})\/(\d{1,2})\/(\d{1,2})\s*[~\-]/.exec(String(desc || ''))
  if (!m) return null
  return `${parseInt(m[1], 10) + 1911}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
}

// 從同一份合約的 Ragic 列中挑出對應期別：期別起日容許 ±1 天位移；多筆時以應繳金額相同者為準
function pickRow(rows, { periodStart, amount, isParking }) {
  const want = new Date(`${ymd(periodStart)}T00:00:00Z`).getTime()
  const hits = (rows || []).filter(r => {
    const s = rocPeriodStart(r['說明'])
    if (!s || /車位/.test(String(r['說明'] || '')) !== !!isParking) return false
    return Math.abs(new Date(`${s}T00:00:00Z`).getTime() - want) <= DAY
  })
  if (!hits.length) return { status: 'not_found' }
  if (hits.length === 1) return { status: 'ok', row: hits[0] }
  const sameAmount = hits.filter(r => parseInt(r['應繳租金金額'], 10) === amount)
  if (sameAmount.length === 1) return { status: 'ok', row: sameAmount[0] }
  return { status: 'ambiguous', count: hits.length }
}

// 要寫入的欄位：paidAmount > 0 為登記收款，否則清回未收款
function buildFields({ paidAmount, paidDate, payMethod, amountDue, settled }) {
  if (!(paidAmount > 0)) {
    return { [FIELD.paidAmount]: 0, [FIELD.paidDate]: '', [FIELD.received]: 'No' }
  }
  const fields = {
    [FIELD.paidAmount]: paidAmount,
    [FIELD.paidDate]: ymd(paidDate).replace(/-/g, '/'),
    [FIELD.received]: settled || paidAmount >= (amountDue || 0) ? 'Yes' : 'No',
  }
  if (RAGIC_PAY_METHODS.includes(payMethod)) fields[FIELD.payMethod] = payMethod
  return fields
}

const MESSAGES = {
  disabled: 'Ragic 回寫未啟用',
  no_ragic_id: '此合約沒有 Ragic 合約編號',
  not_found: 'Ragic 找不到對應的期別',
  ambiguous: 'Ragic 有多筆相同期別，未回寫',
}

// payment：RentPayment（寫入後的狀態）；回傳 { status, message }，不丟例外
async function writebackRentPayment(lease, payment, { isParking = false, env = process.env } = {}) {
  const key = env.RAGIC_API_KEY
  const url = env.RAGIC_RENT_FORM_URL
  const done = (status, message) => ({ status, message: message || MESSAGES[status] || '' })
  if (!key || !url) return done('disabled')
  if (!lease || !lease.ragicId) return done('no_ragic_id')
  if (!payment || !payment.periodStart) return done('not_found')
  const headers = { Authorization: 'Basic ' + key, 'Content-Type': 'application/json' }
  const base = url.split('?')[0]
  try {
    const listRes = await fetch(
      `${base}?api=&limit=500&where=${FIELD.contractNo},eq,${encodeURIComponent(lease.ragicId)}`,
      { headers, signal: AbortSignal.timeout(8000) }
    )
    if (!listRes.ok) return done('error', `Ragic 讀取失敗（${listRes.status}）`)
    const rows = Object.values(await listRes.json())
      .filter(r => r && typeof r === 'object' && r['合約編號'] === lease.ragicId)
    const picked = pickRow(rows, { periodStart: payment.periodStart, amount: payment.amount || 0, isParking })
    if (picked.status !== 'ok') return done(picked.status)

    const fields = buildFields({
      paidAmount: payment.paidAmount || 0,
      paidDate: payment.paidDate,
      payMethod: payment.payMethod,
      amountDue: payment.amount || 0,
      settled: !!payment.settled,
    })
    const saveRes = await fetch(`${base}/${picked.row._ragicId}?api=&doFormula=true`, {
      method: 'POST', headers, body: JSON.stringify(fields), signal: AbortSignal.timeout(8000),
    })
    const body = await saveRes.json().catch(() => ({}))
    if (!saveRes.ok || body.status !== 'SUCCESS') {
      return done('error', `Ragic 寫入失敗：${body.msg || saveRes.status}`)
    }
    return done('ok', (payment.paidAmount || 0) > 0 ? '已回寫 Ragic' : 'Ragic 已改回未收款')
  } catch (e) {
    return done('error', `Ragic 連線失敗：${e.message}`)
  }
}

// ── 水電收款回寫 Ragic「電費」表 ──
// 只動三個欄位：已繳款金額、已繳款日期、已結清。
// 環境變數：RAGIC_UTILITY_FORM_URL（未設定時沿用租金表網址，把最後一段表單編號換成 9）
const UTIL_FIELD = {
  room: '1000666',       // 套房編號
  paidAmount: '1000741', // 已繳款金額
  paidDate: '1000742',   // 已繳款日期
  settled: '1000740',    // 已結清
}

function utilityFormUrl(env) {
  if (env.RAGIC_UTILITY_FORM_URL) return env.RAGIC_UTILITY_FORM_URL.split('?')[0]
  const rent = (env.RAGIC_RENT_FORM_URL || '').split('?')[0]
  return /\/\d+$/.test(rent) ? rent.replace(/\/\d+$/, '/9') : ''
}

// 同一間房的 Ragic 電費列中挑出對應期別：結算日容許 ±1 天；多筆時依序以合約編號、電費金額分辨
function pickUtilityRow(rows, { endDate, amount, contractNo }) {
  const want = new Date(`${ymd(endDate)}T00:00:00Z`).getTime()
  let hits = (rows || []).filter(r => {
    const d = String(r['電費結算日期'] || '').replace(/\//g, '-')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false
    return Math.abs(new Date(`${d}T00:00:00Z`).getTime() - want) <= DAY
  })
  if (!hits.length) return { status: 'not_found' }
  if (hits.length > 1 && contractNo) {
    const same = hits.filter(r => r['合約編號'] === contractNo)
    if (same.length) hits = same
  }
  if (hits.length > 1) {
    const same = hits.filter(r => parseInt(r['電費金額'], 10) === amount)
    if (same.length) hits = same
  }
  if (hits.length === 1) return { status: 'ok', row: hits[0] }
  return { status: 'ambiguous', count: hits.length }
}

function buildUtilityFields({ paidAmount, paidDate, amountDue }) {
  if (!paidDate) return { [UTIL_FIELD.paidAmount]: '', [UTIL_FIELD.paidDate]: '', [UTIL_FIELD.settled]: 'No' }
  return {
    [UTIL_FIELD.paidAmount]: paidAmount || 0,
    [UTIL_FIELD.paidDate]: ymd(paidDate).replace(/-/g, '/'),
    [UTIL_FIELD.settled]: (paidAmount || 0) >= (amountDue || 0) ? 'Yes' : 'No',
  }
}

// reading：UtilityReading（寫入後的狀態）；回傳 { status, message }，不丟例外
async function writebackUtilityReading(lease, reading, { env = process.env } = {}) {
  const key = env.RAGIC_API_KEY
  const base = utilityFormUrl(env)
  const done = (status, message) => ({ status, message: message || MESSAGES[status] || '' })
  if (!key || !base) return done('disabled')
  if (!lease || !lease.roomLabel) return done('not_found')
  if (!reading || !reading.endDate) return done('not_found')
  const headers = { Authorization: 'Basic ' + key, 'Content-Type': 'application/json' }
  try {
    const listRes = await fetch(
      `${base}?api=&limit=500&where=${UTIL_FIELD.room},eq,${encodeURIComponent(lease.roomLabel)}`,
      { headers, signal: AbortSignal.timeout(8000) }
    )
    if (!listRes.ok) return done('error', `Ragic 讀取失敗（${listRes.status}）`)
    const rows = Object.values(await listRes.json())
      .filter(r => r && typeof r === 'object' && r['套房編號'] === lease.roomLabel)
    const picked = pickUtilityRow(rows, { endDate: reading.endDate, amount: reading.amount || 0, contractNo: lease.ragicId })
    if (picked.status !== 'ok') return done(picked.status)
    const fields = buildUtilityFields({ paidAmount: reading.paidAmount || 0, paidDate: reading.paidDate, amountDue: reading.amount || 0 })
    const saveRes = await fetch(`${base}/${picked.row._ragicId}?api=&doFormula=true`, {
      method: 'POST', headers, body: JSON.stringify(fields), signal: AbortSignal.timeout(8000),
    })
    const body = await saveRes.json().catch(() => ({}))
    if (!saveRes.ok || body.status !== 'SUCCESS') {
      return done('error', `Ragic 寫入失敗：${body.msg || saveRes.status}`)
    }
    return done('ok', reading.paidDate ? '已回寫 Ragic' : 'Ragic 已改回未收款')
  } catch (e) {
    return done('error', `Ragic 連線失敗：${e.message}`)
  }
}

module.exports = {
  FIELD, rocPeriodStart, pickRow, buildFields, writebackRentPayment,
  UTIL_FIELD, utilityFormUrl, pickUtilityRow, buildUtilityFields, writebackUtilityReading,
}
