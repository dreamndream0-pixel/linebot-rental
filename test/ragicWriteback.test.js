const test = require('node:test')
const assert = require('node:assert')
const { FIELD, rocPeriodStart, pickRow, buildFields, writebackRentPayment } = require('../src/ragicWriteback')

test('rocPeriodStart 民國期別轉西元起日', () => {
  assert.strictEqual(rocPeriodStart('116/02/20~116/08/19'), '2027-02-20')
  assert.strictEqual(rocPeriodStart('114/8/1-114/8/31 車位'), '2025-08-01')
  assert.strictEqual(rocPeriodStart('押金'), null)
})

const rows = [
  { _ragicId: 1, '說明': '115/08/20~116/02/19', '應繳租金金額': '93600' },
  { _ragicId: 2, '說明': '116/02/20~116/08/19', '應繳租金金額': '93600' },
  { _ragicId: 3, '說明': '116/02/20~116/08/19 車位', '應繳租金金額': '12000' },
]

test('pickRow 依期別起日與租金／車位挑列', () => {
  assert.strictEqual(pickRow(rows, { periodStart: new Date('2027-02-20'), amount: 93600 }).row._ragicId, 2)
  assert.strictEqual(pickRow(rows, { periodStart: new Date('2027-02-20'), amount: 12000, isParking: true }).row._ragicId, 3)
  // 容許 ±1 天位移
  assert.strictEqual(pickRow(rows, { periodStart: new Date('2027-02-19'), amount: 93600 }).row._ragicId, 2)
  assert.strictEqual(pickRow(rows, { periodStart: new Date('2028-01-01'), amount: 1 }).status, 'not_found')
})

test('pickRow 同期多筆：金額能分辨就挑，否則不回寫', () => {
  const dup = rows.concat({ _ragicId: 4, '說明': '116/02/20~116/08/19', '應繳租金金額': '90000' })
  assert.strictEqual(pickRow(dup, { periodStart: new Date('2027-02-20'), amount: 90000 }).row._ragicId, 4)
  const same = rows.concat({ _ragicId: 5, '說明': '116/02/20~116/08/19', '應繳租金金額': '93600' })
  assert.strictEqual(pickRow(same, { periodStart: new Date('2027-02-20'), amount: 93600 }).status, 'ambiguous')
})

test('buildFields 收款／清除／部分收款／繳款方式', () => {
  assert.deepStrictEqual(
    buildFields({ paidAmount: 93600, paidDate: new Date('2026-12-28'), payMethod: '匯款', amountDue: 93600 }),
    { [FIELD.paidAmount]: 93600, [FIELD.paidDate]: '2026/12/28', [FIELD.received]: 'Yes', [FIELD.payMethod]: '匯款' }
  )
  assert.deepStrictEqual(buildFields({ paidAmount: 0 }), { [FIELD.paidAmount]: 0, [FIELD.paidDate]: '', [FIELD.received]: 'No' })
  const part = buildFields({ paidAmount: 50000, paidDate: new Date('2026-12-28'), payMethod: 'LINE Pay', amountDue: 93600 })
  assert.strictEqual(part[FIELD.received], 'No')
  assert.strictEqual(FIELD.payMethod in part, false) // Ragic 沒有的繳款方式不寫
  assert.strictEqual(buildFields({ paidAmount: 50000, paidDate: new Date('2026-12-28'), amountDue: 93600, settled: true })[FIELD.received], 'Yes')
})

test('writebackRentPayment 未設定或缺合約編號時不連線', async () => {
  assert.strictEqual((await writebackRentPayment({ ragicId: 'x' }, { periodStart: new Date() }, { env: {} })).status, 'disabled')
  const env = { RAGIC_API_KEY: 'k', RAGIC_RENT_FORM_URL: 'https://example.invalid/f/1' }
  assert.strictEqual((await writebackRentPayment({}, { periodStart: new Date() }, { env })).status, 'no_ragic_id')
})

// ── 水電（電費表）回寫 ──
const { UTIL_FIELD, utilityFormUrl, pickUtilityRow, buildUtilityFields, writebackUtilityReading } = require('../src/ragicWriteback')

const utilRows = [
  { _ragicId: 206, '合約編號': '2025-00052', '電費結算日期': '2026/09/30', '電費金額': '5988' },
  { _ragicId: 207, '合約編號': '2026-00070', '電費結算日期': '2026/12/28', '電費金額': '3702' },
]

test('utilityFormUrl 預設由租金表網址換成表單 9，可用環境變數覆寫', () => {
  assert.strictEqual(utilityFormUrl({ RAGIC_RENT_FORM_URL: 'https://x/a/forms9/5' }), 'https://x/a/forms9/9')
  assert.strictEqual(utilityFormUrl({ RAGIC_RENT_FORM_URL: 'https://x/a/forms9/5', RAGIC_UTILITY_FORM_URL: 'https://x/u/3?api' }), 'https://x/u/3')
  assert.strictEqual(utilityFormUrl({}), '')
})

test('pickUtilityRow 依結算日挑列，多筆時以合約編號／金額分辨', () => {
  assert.strictEqual(pickUtilityRow(utilRows, { endDate: new Date('2026-12-28'), amount: 3702 }).row._ragicId, 207)
  assert.strictEqual(pickUtilityRow(utilRows, { endDate: new Date('2026-12-29'), amount: 3702 }).row._ragicId, 207)
  assert.strictEqual(pickUtilityRow(utilRows, { endDate: new Date('2027-03-31'), amount: 1 }).status, 'not_found')
  const dup = [
    { _ragicId: 1, '合約編號': 'A', '電費結算日期': '2026/12/28', '電費金額': '100' },
    { _ragicId: 2, '合約編號': 'B', '電費結算日期': '2026/12/28', '電費金額': '100' },
  ]
  assert.strictEqual(pickUtilityRow(dup, { endDate: new Date('2026-12-28'), amount: 100, contractNo: 'B' }).row._ragicId, 2)
  assert.strictEqual(pickUtilityRow(dup, { endDate: new Date('2026-12-28'), amount: 100 }).status, 'ambiguous')
})

test('buildUtilityFields 已繳／部分繳／未繳', () => {
  assert.deepStrictEqual(buildUtilityFields({ paidAmount: 3702, paidDate: new Date('2026-12-30'), amountDue: 3702 }),
    { [UTIL_FIELD.paidAmount]: 3702, [UTIL_FIELD.paidDate]: '2026/12/30', [UTIL_FIELD.settled]: 'Yes' })
  assert.strictEqual(buildUtilityFields({ paidAmount: 1000, paidDate: new Date('2026-12-30'), amountDue: 3702 })[UTIL_FIELD.settled], 'No')
  assert.deepStrictEqual(buildUtilityFields({ paidAmount: 0, paidDate: null, amountDue: 3702 }),
    { [UTIL_FIELD.paidAmount]: '', [UTIL_FIELD.paidDate]: '', [UTIL_FIELD.settled]: 'No' })
})

test('writebackUtilityReading 未設定金鑰時停用、不丟例外', async () => {
  const r = await writebackUtilityReading({ roomLabel: '21-301' }, { endDate: new Date('2026-12-28') }, { env: {} })
  assert.strictEqual(r.status, 'disabled')
})
