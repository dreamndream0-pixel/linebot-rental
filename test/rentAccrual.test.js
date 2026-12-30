const test = require('node:test')
const assert = require('node:assert')
const { allocate } = require('../src/rentAccrual')
const d = s => new Date(s + 'T00:00:00Z')
const eod = s => new Date(s + 'T23:59:59.999Z')

test('租期完全落在期間內：全額', () => {
  assert.strictEqual(allocate(21000, d('2026-10-01'), d('2026-12-31'), d('2026-01-01'), eod('2026-12-31')), 21000)
})
test('租期完全在期間外：0', () => {
  assert.strictEqual(allocate(21000, d('2027-01-01'), d('2027-03-31'), d('2026-01-01'), eod('2026-12-31')), 0)
})
test('年繳跨年：兩年加總等於整筆', () => {
  const a = allocate(120000, d('2026-09-01'), d('2027-08-31'), d('2026-01-01'), eod('2026-12-31'))
  const b = allocate(120000, d('2026-09-01'), d('2027-08-31'), d('2027-01-01'), eod('2027-12-31'))
  assert.strictEqual(a, Math.round(120000 * 122 / 365))
  assert.strictEqual(a + b, 120000)
})
test('逐月加總等於整筆', () => {
  let sum = 0
  for (let m = 0; m < 13; m++) {
    const from = new Date(Date.UTC(2026, 8 + m, 1)), to = new Date(Date.UTC(2026, 9 + m, 0, 23, 59, 59, 999))
    sum += allocate(125400, d('2026-09-18'), d('2027-09-17'), from, to)
  }
  assert.strictEqual(sum, 125400)
})
test('不設限期間：全額；租期不合法：null', () => {
  assert.strictEqual(allocate(5000, d('2026-01-01'), d('2026-01-31'), null, null), 5000)
  assert.strictEqual(allocate(5000, d('2026-02-01'), d('2026-01-01'), null, null), null)
  assert.strictEqual(allocate(5000, null, d('2026-01-01'), null, null), null)
})
