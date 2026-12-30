// src/kazuLedger.js — KAZU 對帳 API（待繳清單、登記收款；以 KAZU_LEDGER_KEY Bearer 鑰匙驗證）
const crypto = require('crypto')
const express = require('express')
const router = express.Router()
const { checkKazuKey } = require('./kazuLedgerAuth')
const { parseItemId, parsePaymentBody, KINDS } = require('./kazuLedgerParse')
const {
  buildPendingItems, buildLeaseRows, ymd, startOfDay,
  isParkingRentPayment, isHiddenRentPayment,
} = require('./rentSchedule')
const { writebackRentPayment, writebackUtilityReading } = require('./ragicWriteback')

router.use((req, res, next) => {
  const r = checkKazuKey(req.headers.authorization, process.env)
  if (r === 'disabled') return res.status(404).json({ error: 'not found' })
  if (r === 'unauthorized') return res.status(401).json({ error: 'unauthorized' })
  next()
})

function toItem(it) {
  const ref = it._ref || {}
  let itemId
  if (ref.kind === 'utility') itemId = `ur:${ref.utilityReadingId}`
  else if (ref.rentPaymentId) itemId = `rp:${ref.rentPaymentId}`
  else itemId = `sched:${ref.leaseId}:${ref.kind}:${ymd(ref.periodStart)}`
  return {
    itemId,
    kind: KINDS.includes(ref.kind) ? ref.kind : 'rent',
    period: ref.period,
    amountDue: ref.amountDue,
    paidAmount: ref.paidAmount,
    unpaid: it.amount,
    dueDate: it.dueDate,
    daysUntil: it.daysUntil,
    tenantName: it.tenantName,
    roomLabel: it.roomLabel,
    managedTitle: it.managedTitle,
    inactive: it.inactive,
    settled: it.settled,
  }
}

// GET /api/kazu/ledger/pending?days=&room=
router.get('/ledger/pending', async (req, res) => {
  try {
    let days = null
    if (req.query.days !== undefined && req.query.days !== '') {
      if (!/^\d+$/.test(String(req.query.days))) return res.status(400).json({ error: 'invalid days' })
      days = parseInt(req.query.days, 10)
      if (days < 0 || days > 365) return res.status(400).json({ error: 'invalid days' })
    }
    const room = String(req.query.room || '').trim()

    const prisma = require('./db')
    const leases = await prisma.lease.findMany({
      where: { status: { not: 'PENDING' } },
      include: { managedProperty: { select: { id: true, title: true, ownerName: true } } },
    })
    const leaseIds = leases.map(l => l.id)
    const [rentPayments, readings] = await Promise.all([
      leaseIds.length ? prisma.rentPayment.findMany({ where: { leaseId: { in: leaseIds } } }) : [],
      leaseIds.length ? prisma.utilityReading.findMany({ where: { leaseId: { in: leaseIds } } }) : [],
    ])
    const { rent, util } = buildPendingItems(leases, rentPayments, readings, new Date())
    let items = rent.concat(util)
    if (days !== null) items = items.filter(it => it.daysUntil <= days)
    if (room) items = items.filter(it => String(it.roomLabel || '').includes(room))
    items.sort((a, b) => new Date(a.dueDate) - new Date(b.dueDate))
    res.json({ items: items.map(toItem) })
  } catch (e) {
    console.error('KAZU 待繳清單失敗:', e.message)
    res.status(500).json({ error: 'internal error' })
  }
})

// ── POST /api/kazu/ledger/payment：登記收款（預設推播收款確認給房客；不刪資料、不改金額／合約）──
function fail(status, body) {
  return Object.assign(new Error(body.error), { status, body })
}

function taipeiToday() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

function loadLease(tx, id) {
  return tx.lease.findFirst({
    where: { id, status: { not: 'PENDING' } },
    include: { managedProperty: { select: { id: true, title: true, ownerName: true } } },
  })
}

// 回傳格式同 pending 的 toItem（含更新後 paidAmount）
function itemFromRow(lease, ref, dueDate, now = new Date()) {
  const dayDiff = Math.round((startOfDay(dueDate).getTime() - startOfDay(now).getTime()) / 86400000)
  return toItem({
    amount: Math.max(0, ref.amountDue - ref.paidAmount),
    dueDate,
    daysUntil: dayDiff,
    tenantName: lease.tenantName,
    roomLabel: lease.roomLabel,
    managedTitle: lease.managedProperty ? lease.managedProperty.title : '未連結物業',
    inactive: lease.status !== 'ACTIVE' || !!(lease.leaseEnd && new Date(lease.leaseEnd) < now),
    settled: !!lease.settledAt,
    _ref: { leaseId: lease.id, ...ref },
  })
}

function auditRow(tx, { itemId, leaseId, kind, paidAmount, paidDate, result }) {
  return tx.$executeRaw`
    INSERT INTO kazu_ledger_audit (id, item_id, lease_id, kind, paid_amount, paid_date, result)
    VALUES (${crypto.randomUUID()}, ${itemId}, ${leaseId}, ${kind}, ${paidAmount}::int, ${paidDate}, ${result})
  `
}

function alreadyPaid(paidAmount, paidDate, settled) {
  return fail(409, { error: 'already_paid', existing: { paidAmount: paidAmount || 0, paidDate: ymd(paidDate), settled: !!settled } })
}

async function payUtility(tx, lease, reading, { paidAmount, paidDate, payMethod }) {
  if ((reading.paidAmount || 0) > 0 || reading.paidDate) throw alreadyPaid(reading.paidAmount, reading.paidDate, false)
  if ((reading.amount || 0) > 0 && paidAmount <= 0) throw fail(400, { error: 'paidAmount must be positive' })
  const date = new Date(`${paidDate}T00:00:00Z`)
  const marker = `[水電收款 ${reading.id}]`
  const description = [marker, '水電費', lease.tenantName || '', lease.roomLabel ? `(${lease.roomLabel})` : '']
    .filter(Boolean).join(' ').trim() + ' (KAZU)'
  const recordData = {
    managedPropertyId: lease.managedPropertyId,
    leaseId: lease.id,
    type: 'INCOME',
    category: 'UTILITY',
    amount: paidAmount,
    recordDate: date,
    description,
  }
  const existingRecord = await tx.managementRecord.findFirst({
    where: { managedPropertyId: lease.managedPropertyId, leaseId: lease.id, type: 'INCOME', category: 'UTILITY', description: { startsWith: marker } },
  })
  if (existingRecord) await tx.managementRecord.update({ where: { id: existingRecord.id }, data: recordData })
  else await tx.managementRecord.create({ data: recordData })
  const updated = await tx.utilityReading.update({ where: { id: reading.id }, data: { paidAmount, paidDate: date, payMethod: payMethod || null } })
  const itemId = `ur:${reading.id}`
  await auditRow(tx, { itemId, leaseId: lease.id, kind: 'utility', paidAmount, paidDate, result: 'ok' })
  return itemFromRow(lease, {
    kind: 'utility',
    utilityReadingId: reading.id,
    period: `${ymd(updated.startDate) || ''}~${ymd(updated.endDate) || ''}`,
    amountDue: updated.amount || 0,
    paidAmount: updated.paidAmount || 0,
  }, updated.dueDate || updated.endDate)
}

// payment = 既有 RentPayment；null 時以 row（排程期別）新建
async function payRent(tx, lease, kind, payment, row, { paidAmount, paidDate, payMethod }) {
  if (payment && ((payment.paidAmount || 0) > 0 || payment.paidDate || payment.settled)) {
    throw alreadyPaid(payment.paidAmount, payment.paidDate, payment.settled)
  }
  if (paidAmount <= 0) throw fail(400, { error: 'paidAmount must be positive' })
  const src = payment || row
  const date = new Date(`${paidDate}T00:00:00Z`)
  const noun = kind === 'parking' ? '車位租金' : '租金'
  const record = await tx.managementRecord.create({
    data: {
      managedPropertyId: lease.managedPropertyId,
      leaseId: lease.id,
      type: 'INCOME',
      category: kind === 'parking' ? 'PARKING' : 'RENT',
      amount: paidAmount,
      recordDate: date,
      description: `${noun} ${ymd(src.periodStart)}~${ymd(src.periodEnd)} (KAZU)`,
    },
  })
  const saved = payment
    ? await tx.rentPayment.update({ where: { id: payment.id }, data: { paidAmount, paidDate: date, payMethod: payMethod || null, recordId: record.id } })
    : await tx.rentPayment.create({
      data: {
        leaseId: lease.id,
        recordId: record.id,
        periodStart: row.periodStart,
        periodEnd: row.periodEnd,
        dueDate: row.dueDate,
        amount: row.amount,
        paidAmount,
        paidDate: date,
        payMethod: payMethod || null,
        note: kind === 'parking' ? `汽車位租金${lease.parkingSpotId ? ` ${lease.parkingSpotId}` : ''}` : null,
      },
    })
  await auditRow(tx, {
    itemId: `rp:${saved.id}`, leaseId: lease.id, kind, paidAmount, paidDate, result: payment ? 'updated' : 'created',
  })
  return itemFromRow(lease, {
    kind,
    rentPaymentId: saved.id,
    periodStart: saved.periodStart,
    period: `${ymd(saved.periodStart)}~${ymd(saved.periodEnd)}`,
    amountDue: saved.amount || 0,
    paidAmount: saved.paidAmount || 0,
  }, saved.dueDate)
}

// 收款確認推播：沿用後台「收款確認」卡片；不丟例外，回傳 { status, message }
async function sendReceipt(prisma, item, pay) {
  try {
    const { pushToLeaseTenant, rentReceiptFlex, utilReceiptFlex } = require('./leaseReminder')
    const id = String(item.itemId).slice(3)
    const isUtil = item.kind === 'utility'
    const row = isUtil
      ? await prisma.utilityReading.findUnique({ where: { id } })
      : await prisma.rentPayment.findUnique({ where: { id } })
    const lease = row && await prisma.lease.findUnique({ where: { id: row.leaseId }, include: { managedProperty: true } })
    if (!lease) return { status: 'error', message: '找不到租約' }
    if (!lease.lineUserId) return { status: 'no_line', message: '此租約尚未綁定 LINE 租客，未推播' }
    const data = {
      ...lease, managedTitle: lease.managedProperty ? lease.managedProperty.title : '',
      paidAmount: pay.paidAmount, paidDateStr: pay.paidDate, payMethod: pay.payMethod,
    }
    let message
    if (isUtil) { data.reading = row; message = utilReceiptFlex(data) } else {
      data.isParking = item.kind === 'parking'
      data.periodStartStr = ymd(row.periodStart)
      data.periodEndStr = ymd(row.periodEnd)
      message = rentReceiptFlex(data)
    }
    const r = await pushToLeaseTenant(lease, message)
    return { status: 'ok', message: '已推播收款確認', via: r.via }
  } catch (e) {
    return { status: 'error', message: e.message }
  }
}

router.post('/ledger/payment', express.json(), async (req, res) => {
  const parsed = parsePaymentBody(req.body, taipeiToday())
  if (!parsed.ok) return res.status(400).json({ error: parsed.error })
  const pay = parsed.value
  const ref = parseItemId(pay.itemId)
  try {
    const prisma = require('./db')
    const item = await prisma.$transaction(async tx => {
      if (ref.type === 'ur') {
        const reading = await tx.utilityReading.findUnique({ where: { id: ref.id } })
        const lease = reading && await loadLease(tx, reading.leaseId)
        if (!lease) throw fail(404, { error: 'item_not_found' })
        return payUtility(tx, lease, reading, pay)
      }
      if (ref.type === 'rp') {
        const payment = await tx.rentPayment.findUnique({ where: { id: ref.id } })
        const lease = payment && !isHiddenRentPayment(payment) && await loadLease(tx, payment.leaseId)
        if (!lease) throw fail(404, { error: 'item_not_found' })
        return payRent(tx, lease, isParkingRentPayment(payment) ? 'parking' : 'rent', payment, null, pay)
      }
      // sched
      const lease = await loadLease(tx, ref.leaseId)
      if (!lease) throw fail(404, { error: 'item_not_found' })
      if (ref.kind === 'utility') {
        const readings = (await tx.utilityReading.findMany({ where: { leaseId: lease.id } }))
          .filter(r => ymd(r.endDate) === ref.period)
        const reading = readings.find(r => !((r.paidAmount || 0) > 0 || r.paidDate)) || readings[0]
        if (!reading) throw fail(404, { error: 'item_not_found' })
        return payUtility(tx, lease, reading, pay)
      }
      const payments = await tx.rentPayment.findMany({ where: { leaseId: lease.id } })
      const isParking = ref.kind === 'parking'
      const existing = payments.find(p => !isHiddenRentPayment(p) && isParkingRentPayment(p) === isParking && ymd(p.periodStart) === ref.period)
      if (existing) return payRent(tx, lease, ref.kind, existing, null, pay)
      const hit = buildLeaseRows(lease, payments).find(x => x.kind === ref.kind && !x.row.id && ymd(x.row.periodStart) === ref.period)
      if (!hit) throw fail(404, { error: 'item_not_found' })
      return payRent(tx, lease, ref.kind, null, hit.row, pay)
    })
    // 租金／車位收款回寫 Ragic（備份）；失敗不影響已登記的收款，結果一併回傳
    let ragic = null
    if (item.kind !== 'utility' && String(item.itemId).startsWith('rp:')) {
      const saved = await prisma.rentPayment.findUnique({ where: { id: item.itemId.slice(3) } })
      const lease = saved && await prisma.lease.findUnique({ where: { id: saved.leaseId } })
      if (lease) ragic = await writebackRentPayment(lease, saved, { isParking: item.kind === 'parking' })
    }
    if (item.kind === 'utility' && String(item.itemId).startsWith('ur:')) {
      const saved = await prisma.utilityReading.findUnique({ where: { id: item.itemId.slice(3) } })
      const lease = saved && await prisma.lease.findUnique({ where: { id: saved.leaseId } })
      if (lease) ragic = await writebackUtilityReading(lease, saved)
    }
    // 推播「收款確認」給房客（notify:false 可關閉）；推播失敗不影響已登記的收款，結果一併回傳
    let notify = { status: 'skipped' }
    if (pay.notify) notify = await sendReceipt(prisma, item, pay)
    res.json({ ok: true, item, ragic, notify })
  } catch (e) {
    if (e.status) return res.status(e.status).json(e.body)
    console.error('KAZU 登記收款失敗:', e.message)
    res.status(500).json({ error: 'internal error' })
  }
})

// ── POST /api/kazu/ledger/receipt：對已登記的收款補發「收款確認」推播（不改任何資料）──
router.post('/ledger/receipt', express.json(), async (req, res) => {
  const ref = parseItemId(req.body && req.body.itemId)
  if (!ref || ref.type === 'sched') return res.status(400).json({ error: 'invalid itemId' })
  try {
    const prisma = require('./db')
    const isUtil = ref.type === 'ur'
    const row = isUtil
      ? await prisma.utilityReading.findUnique({ where: { id: ref.id } })
      : await prisma.rentPayment.findUnique({ where: { id: ref.id } })
    if (!row || (!isUtil && isHiddenRentPayment(row))) return res.status(404).json({ error: 'item_not_found' })
    if (!((row.paidAmount || 0) > 0 && row.paidDate)) return res.status(409).json({ error: 'not_paid' })
    const kind = isUtil ? 'utility' : (isParkingRentPayment(row) ? 'parking' : 'rent')
    const notify = await sendReceipt(prisma, { itemId: req.body.itemId, kind }, {
      paidAmount: row.paidAmount, paidDate: ymd(row.paidDate), payMethod: row.payMethod || '匯款',
    })
    res.json({ ok: notify.status === 'ok', notify })
  } catch (e) {
    console.error('KAZU 補發收款確認失敗:', e.message)
    res.status(500).json({ error: 'internal error' })
  }
})

module.exports = router
