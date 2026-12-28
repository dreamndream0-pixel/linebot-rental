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
