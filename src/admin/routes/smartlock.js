// src/admin/routes/smartlock.js — 智慧門鎖（TTLock）後台管理（移植自 rubyclean）
// 掛在「包租代管」功能底下；需總管理員授權 features.smartlock 才可用。
// 資料模型：房東的 landlord.lockRooms（JSON）= { roomKey: { type, ids, userId } }
const express = require('express')
const router = express.Router()
const prisma = require('../../db')
const { resolveRole } = require('../helpers')
const { listLocks, parseCreds, buildingsForLandlord, normalizeRoomLabelForBuilding, defaultLockDbFor, inferLockRoomsFromLiveLocks, parseUsage, unpaidTotal, lockSettingsOf, LOCK_SETTINGS_KEY, syncLockRoomsFromLeases, listLandlordLeases } = require('../../smartlock')

// smartlock 功能授權：super 一律可用；房東需被授權 features.smartlock
async function hasSmartlock(auth) {
  if (!auth) return false
  if (auth.role === 'super') return true
  if (!auth.landlordId) return false
  try {
    const rows = await prisma.$queryRawUnsafe(`SELECT features FROM landlords WHERE id = $1`, auth.landlordId)
    const f = rows[0] && rows[0].features ? JSON.parse(rows[0].features) : {}
    return f.smartlock === true
  } catch (_) { return false }
}

// 統一權限入口：解析身分 + 檢查功能授權 + 取得目標房東 id
// super 可用 query/body 的 landlordId 指定；房東只能操作自己
async function authLandlord(req, res) {
  const auth = await resolveRole(req.query.key)
  if (!auth) { res.status(401).json({ error: 'unauthorized' }); return null }
  if (!(await hasSmartlock(auth))) { res.status(403).json({ error: '未授權門鎖功能' }); return null }
  let landlordId = auth.landlordId
  if (auth.role === 'super') {
    landlordId = req.query.landlordId || (req.body && req.body.landlordId) || auth.landlordId
  }
  if (!landlordId) { res.status(400).json({ error: '缺少 landlordId（請以房東身分登入或指定 landlordId）' }); return null }
  return { auth, landlordId }
}

// 0～max 的整數；空值／小數／負數／非數字 → null
function toWholeNumber(v, max) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null
  const n = Number(v)
  return (Number.isInteger(n) && n >= 0 && n <= max) ? n : null
}

// 台北時區的西元年（與 Bot 計次用的年份一致；伺服器為 UTC 時跨年那 8 小時不會算錯年）
function taipeiYear() {
  return Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric' }).format(new Date()))
}

function parseRoomsJson(json) {
  if (!json) return {}
  try { const r = JSON.parse(json); return (r && typeof r === 'object') ? r : {} } catch { return {} }
}

function normalizeLockEntry(entry) {
  const e = entry && typeof entry === 'object' ? entry : {}
  const type = ['keypad', 'ttlock', 'traditional'].includes(e.type) ? e.type : 'keypad'
  const out = { type }
  if (type === 'ttlock') {
    const ids = Array.isArray(e.ids) ? e.ids.map(Number).filter(n => !isNaN(n) && n > 0) : []
    if (ids.length) out.ids = [...new Set(ids)]
  }
  if (e.userId) out.userId = String(e.userId).trim()
  if (e.leaseId) out.leaseId = String(e.leaseId).trim()
  return out
}

function hasLockIds(entry) {
  return entry && entry.type === 'ttlock' && Array.isArray(entry.ids) && entry.ids.length > 0
}

function mergeLockEntries(base, extra) {
  const a = normalizeLockEntry(base)
  const b = normalizeLockEntry(extra)
  if (hasLockIds(a) || hasLockIds(b)) {
    const ids = [
      ...(Array.isArray(a.ids) ? a.ids : []),
      ...(Array.isArray(b.ids) ? b.ids : []),
    ].map(Number).filter(n => !isNaN(n) && n > 0)
    const out = { type: 'ttlock' }
    if (ids.length) out.ids = [...new Set(ids)]
    if (a.userId || b.userId) out.userId = a.userId || b.userId
    if (a.leaseId || b.leaseId) out.leaseId = a.leaseId || b.leaseId
    return out
  }
  const out = { type: b.type !== 'keypad' ? b.type : a.type }
  if (a.userId || b.userId) out.userId = a.userId || b.userId
  if (a.leaseId || b.leaseId) out.leaseId = a.leaseId || b.leaseId
  return out
}

function normalizeRoomKey(key) {
  const i = String(key || '').indexOf('_')
  if (i < 1) return key
  const buildingId = String(key).slice(0, i)
  const room = String(key).slice(i + 1)
  const normalizedRoom = normalizeRoomLabelForBuilding(buildingId, room)
  return normalizedRoom ? `${buildingId}_${normalizedRoom}` : key
}

function normalizeRoomsByKey(rooms) {
  const out = {}
  for (const key of Object.keys(rooms || {})) {
    const normalizedKey = normalizeRoomKey(key)
    out[normalizedKey] = out[normalizedKey]
      ? mergeLockEntries(out[normalizedKey], rooms[key])
      : normalizeLockEntry(rooms[key])
  }
  return out
}

function compactLockLabel(s) {
  return String(s || '')
    .trim()
    .replace(/\s|　|號|棟|樓|室|房/g, '')
    .toUpperCase()
}

function leaseLockLabels(lease) {
  const labels = new Set()
  const room = compactLockLabel(lease && lease.roomLabel)
  const title = compactLockLabel(lease && lease.propertyTitle)
  if (room) labels.add(room)
  if (title && room) labels.add(title + room)
  if (title && (!room || room === title)) labels.add(title)
  return [...labels].filter(Boolean)
}

function augmentBuildingsWithRoomKeys(buildings, rooms) {
  const out = (buildings || []).map(b => ({
    ...b,
    rooms: Array.isArray(b.rooms) ? [...b.rooms] : [],
  }))
  const byId = new Map(out.map(b => [b.id, b]))
  for (const key of Object.keys(rooms || {})) {
    const i = key.indexOf('_')
    if (i < 1) continue
    const buildingId = key.slice(0, i)
    const room = key.slice(i + 1)
    if (!room) continue
    const building = byId.get(buildingId)
    if (!building) continue
    if (!building.rooms.includes(room)) building.rooms.push(room)
  }
  out.forEach(b => {
    b.rooms.sort((a, b) => String(a).localeCompare(String(b), 'zh-Hant', { numeric: true }))
  })
  return out
}

function inferLocksFromUniqueLeaseRooms(liveLocks, leases, alreadyMatchedIds) {
  const byRoom = new Map()
  ;(leases || []).forEach(l => {
    if (!l || !l.buildingId || !l.roomLabel) return
    const room = String(l.roomLabel).trim()
    const hit = {
      key: `${l.buildingId}_${room}`,
      room,
      leaseId: l.id || '',
      userId: l.lineUserId || '',
    }
    leaseLockLabels(l).forEach(label => {
      if (!byRoom.has(label)) byRoom.set(label, [])
      byRoom.get(label).push(hit)
    })
  })

  const byKey = {}
  const byId = {}
  const matched = []
  const leaseByKey = {}
  ;(liveLocks || []).forEach(lock => {
    const lockId = Number(lock && lock.lockId)
    if (!lockId || (alreadyMatchedIds && alreadyMatchedIds.has(lockId))) return
    const name = compactLockLabel(lock.name || '')
    if (!name) return
    const hits = byRoom.get(name) || []
    const uniqueKeys = [...new Set(hits.map(h => h.key))]
    if (uniqueKeys.length !== 1) return
    const hit = hits.find(h => h.key === uniqueKeys[0])
    if (!hit) return
    if (!byKey[hit.key]) byKey[hit.key] = []
    if (!byKey[hit.key].includes(lockId)) byKey[hit.key].push(lockId)
    byId[lockId] = hit.key
    if (!leaseByKey[hit.key]) leaseByKey[hit.key] = hit
    matched.push({ roomKey: hit.key, name: lock.name || '(未命名)', lockId })
  })
  return { byKey, byId, matched, leaseByKey }
}

// ── 門鎖設定狀態（TTLock 帳密是否已填；不回傳密鑰）+ 建物清單 ──
router.get('/admin/api/smartlock/config', async (req, res) => {
  const ctx = await authLandlord(req, res); if (!ctx) return
  try {
    const landlord = await prisma.landlord.findUnique({
      where: { id: ctx.landlordId },
      select: { ttlockConfig: true, lockRooms: true },
    })
    const creds = parseCreds(landlord)
    const rooms = normalizeRoomsByKey(parseRoomsJson(landlord && landlord.lockRooms))
    const buildings = augmentBuildingsWithRoomKeys(await buildingsForLandlord(ctx.landlordId), rooms)
    res.json({
      hasCreds: !!creds,
      username: creds ? creds.username : '',
      landlordId: ctx.landlordId,
      buildings,
    })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── 儲存房東 TTLock 帳密 ──
router.post('/admin/api/smartlock/config', express.json(), async (req, res) => {
  const ctx = await authLandlord(req, res); if (!ctx) return
  const { clientId, clientSecret, username, password } = req.body || {}
  if (!clientId || !clientSecret || !username || !password) {
    return res.status(400).json({ error: '請完整填寫 clientId / clientSecret / username / password' })
  }
  try {
    await prisma.landlord.update({
      where: { id: ctx.landlordId },
      data: { ttlockConfig: JSON.stringify({ clientId, clientSecret, username, password }) },
    })
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── 列出該房東 TTLock 帳號下所有門鎖（供對照 lockId）──
router.get('/admin/api/smartlock/locks', async (req, res) => {
  const ctx = await authLandlord(req, res); if (!ctx) return
  try {
    const landlord = await prisma.landlord.findUnique({
      where: { id: ctx.landlordId },
      select: { ttlockConfig: true },
    })
    const creds = parseCreds(landlord)
    if (!creds) return res.status(400).json({ error: '尚未設定 TTLock 帳密' })
    const result = await listLocks(creds)
    if (result.error) return res.status(502).json(result)
    res.json(result)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── 讀取房間門鎖設定（建物 + 每間 type/ids/userId）──
router.get('/admin/api/smartlock/rooms', async (req, res) => {
  const ctx = await authLandlord(req, res); if (!ctx) return
  try {
    const landlord = await prisma.landlord.findUnique({
      where: { id: ctx.landlordId },
      select: { lockRooms: true },
    })
    const leases = await listLandlordLeases(ctx.landlordId)
    const rooms = normalizeRoomsByKey(parseRoomsJson(landlord && landlord.lockRooms))
    const buildings = augmentBuildingsWithRoomKeys(await buildingsForLandlord(ctx.landlordId), rooms)
    res.json({ buildings, rooms, leases })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── 儲存房間門鎖設定（整包覆蓋）──
// body: { rooms: { roomKey: { type, ids:[Int], userId } } }
router.post('/admin/api/smartlock/rooms', express.json(), async (req, res) => {
  const ctx = await authLandlord(req, res); if (!ctx) return
  const incoming = (req.body && req.body.rooms && typeof req.body.rooms === 'object') ? req.body.rooms : null
  if (!incoming) return res.status(400).json({ error: '缺少 rooms 資料' })

  try {
    const landlord = await prisma.landlord.findUnique({
      where: { id: ctx.landlordId },
      select: { lockRooms: true },
    })
    const cur = normalizeRoomsByKey(parseRoomsJson(landlord && landlord.lockRooms))
    // 正規化 + 只保留合法的 roomKey：固定房號，以及已由 TTLock 匯入建立的房號。
    const validKeys = new Set()
    const buildings = augmentBuildingsWithRoomKeys(await buildingsForLandlord(ctx.landlordId), cur)
    buildings.forEach(b => b.rooms.forEach(r => validKeys.add(b.id + '_' + r)))
    const clean = {}
    for (const key of Object.keys(incoming)) {
      if (!validKeys.has(key)) continue
      const v = incoming[key] || {}
      const type = ['keypad', 'ttlock', 'traditional'].includes(v.type) ? v.type : 'keypad'
      const entry = { type }
      if (type === 'ttlock') {
        entry.ids = Array.isArray(v.ids)
          ? v.ids.map(Number).filter(n => !isNaN(n) && n > 0)
          : []
      }
      const userId = (v.userId == null ? '' : String(v.userId)).trim()
      if (userId) entry.userId = userId
      const leaseId = (v.leaseId == null ? '' : String(v.leaseId)).trim()
      if (leaseId) entry.leaseId = leaseId
      const normalizedKey = normalizeRoomKey(key)
      clean[normalizedKey] = clean[normalizedKey] ? mergeLockEntries(clean[normalizedKey], entry) : entry
    }
    await prisma.landlord.update({
      where: { id: ctx.landlordId },
      data: { lockRooms: JSON.stringify(clean) },
    })
    res.json({ ok: true, count: Object.keys(clean).length })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── 匯入 rubyclean 預設門鎖資料（保留已填 userId）──
router.post('/admin/api/smartlock/seed', express.json(), async (req, res) => {
  const ctx = await authLandlord(req, res); if (!ctx) return
  try {
    const landlord = await prisma.landlord.findUnique({
      where: { id: ctx.landlordId },
      select: { lockRooms: true },
    })
    const cur = normalizeRoomsByKey(parseRoomsJson(landlord && landlord.lockRooms))
    const seedDb = defaultLockDbFor(ctx.landlordId)
    // 非原始仲介房東沒有內建預設門鎖 → 不覆蓋，保留現有綁定
    if (!Object.keys(seedDb).length) {
      return res.json({ ok: true, count: Object.keys(cur).length, skipped: true })
    }
    const merged = {}
    for (const k of Object.keys(cur)) merged[k] = normalizeLockEntry(cur[k])
    for (const key of Object.keys(seedDb)) {
      const def = seedDb[key]
      const curEntry = normalizeLockEntry(cur[key])
      const entry = hasLockIds(curEntry) ? curEntry : { type: def.type }
      if (!hasLockIds(curEntry) && def.type === 'ttlock' && Array.isArray(def.ids)) entry.ids = def.ids.slice()
      // 保留原本已填的房客 User ID 與綁定的合約（不覆蓋）
      if (cur[key] && cur[key].userId) entry.userId = cur[key].userId
      if (cur[key] && cur[key].leaseId) entry.leaseId = cur[key].leaseId
      merged[key] = entry
    }
    await prisma.landlord.update({
      where: { id: ctx.landlordId },
      data: { lockRooms: JSON.stringify(merged) },
    })
    res.json({ ok: true, count: Object.keys(merged).length })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── 從 TTLock 帳號抓取現有門鎖，覆蓋房間門鎖資料（保留 userId/leaseId）──
// 依內建 room↔lockId 對照表指派，但只保留 TTLock 帳號目前實際存在的鎖；
// 帳號中尚未對應到房間的鎖（可能是新加的）會回報，供房東手動綁定。
router.post('/admin/api/smartlock/import-ttlock', express.json(), async (req, res) => {
  const ctx = await authLandlord(req, res); if (!ctx) return
  try {
    const landlord = await prisma.landlord.findUnique({
      where: { id: ctx.landlordId },
      select: { ttlockConfig: true, lockRooms: true },
    })
    const creds = parseCreds(landlord)
    if (!creds) return res.status(400).json({ error: '尚未設定 TTLock 帳密' })
    const result = await listLocks(creds)
    if (result.error) return res.status(502).json(result)
    const liveLocks = result.list || []
    const liveIds = new Set(liveLocks.map(l => Number(l.lockId)))
    const cur = normalizeRoomsByKey(parseRoomsJson(landlord && landlord.lockRooms))
    const buildings = await buildingsForLandlord(ctx.landlordId)
    const inferred = inferLockRoomsFromLiveLocks(liveLocks, buildings, { allowNewRooms: true })
    const leaseInferred = inferLocksFromUniqueLeaseRooms(liveLocks, await listLandlordLeases(ctx.landlordId), new Set(Object.keys(inferred.byId || {}).map(Number)))
    for (const key of Object.keys(leaseInferred.byKey || {})) {
      if (!inferred.byKey[key]) inferred.byKey[key] = []
      leaseInferred.byKey[key].forEach(id => {
        if (!inferred.byKey[key].includes(id)) inferred.byKey[key].push(id)
        inferred.byId[id] = key
      })
    }
    inferred.matched = [...(inferred.matched || []), ...(leaseInferred.matched || [])]

    // 先保留房東現有資料；下方再用 TTLock 雲端最新清單更新硬體設定。
    // userId / leaseId 是房客合約綁定，匯入硬體資料時一律保留。
    const merged = {}
    for (const k of Object.keys(cur)) merged[k] = normalizeLockEntry(cur[k])
    const usedIds = new Set()
    const seedDb = defaultLockDbFor(ctx.landlordId)
    const importKeys = new Set([...Object.keys(cur), ...Object.keys(seedDb), ...Object.keys(inferred.byKey || {})])
    for (const key of importKeys) {
      const def = seedDb[key]
      let entry
      const curEntry = normalizeLockEntry(cur[key])
      const inferredIds = ((inferred.byKey && inferred.byKey[key]) || []).map(Number).filter(id => liveIds.has(id))
      const defaultIds = (def && def.type === 'ttlock' && Array.isArray(def.ids))
        ? def.ids.map(Number).filter(id => liveIds.has(id))
        : []
      const currentLiveIds = hasLockIds(curEntry)
        ? curEntry.ids.map(Number).filter(id => liveIds.has(id))
        : []

      if (inferredIds.length) {
        entry = { type: 'ttlock', ids: [...new Set(inferredIds)] }
      } else if (defaultIds.length) {
        entry = { type: 'ttlock', ids: [...new Set(defaultIds)] }
      } else if (currentLiveIds.length) {
        // 手動配對過、且 TTLock 雲端仍存在的 Lock ID，保留為最新有效硬體資料。
        entry = { type: 'ttlock', ids: [...new Set(currentLiveIds)] }
      } else {
        entry = { type: (def && def.type && def.type !== 'ttlock') ? def.type : (curEntry.type === 'traditional' ? 'traditional' : 'keypad') }
      }
      // 保留已填的房客 UID 與綁定合約
      if (cur[key] && cur[key].userId) entry.userId = cur[key].userId
      if (cur[key] && cur[key].leaseId) entry.leaseId = cur[key].leaseId
      const leaseHit = leaseInferred.leaseByKey && leaseInferred.leaseByKey[key]
      if (leaseHit && !entry.leaseId && leaseHit.leaseId) entry.leaseId = leaseHit.leaseId
      if (leaseHit && !entry.userId && leaseHit.userId) entry.userId = leaseHit.userId
      merged[key] = entry
    }
    // 計算所有已使用（且實際存在）的 lockId：涵蓋預設對照與既有手動綁定
    for (const k of Object.keys(merged)) {
      const e = merged[k]
      if (e && e.type === 'ttlock' && Array.isArray(e.ids)) {
        e.ids.forEach(id => { if (liveIds.has(Number(id))) usedIds.add(Number(id)) })
      }
    }
    await prisma.landlord.update({
      where: { id: ctx.landlordId },
      data: { lockRooms: JSON.stringify(merged) },
    })
    const unmatched = liveLocks
      .filter(l => !usedIds.has(Number(l.lockId)))
      .map(l => ({ name: l.name || '(未命名)', lockId: l.lockId }))
    res.json({
      ok: true,
      count: Object.keys(merged).length,
      totalLocks: liveLocks.length,
      matched: usedIds.size,
      autoMatched: inferred.matched || [],
      unmatched,
    })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── 用量／帳款：列出各房客本年度取密碼次數與待收帳款 ──
router.get('/admin/api/smartlock/usage', async (req, res) => {
  const ctx = await authLandlord(req, res); if (!ctx) return
  try {
    const landlord = await prisma.landlord.findUnique({
      where: { id: ctx.landlordId },
      select: { lockUsage: true, lockRooms: true },
    })
    const usage = parseUsage(landlord)
    const settings = lockSettingsOf(usage)
    const rooms = parseRoomsJson(landlord && landlord.lockRooms)
    const year = taipeiYear()
    // 綁定房間對照：userId → [房間 label]
    const roomsByUser = {}
    Object.keys(rooms).forEach(k => {
      const uid = rooms[k] && rooms[k].userId
      if (uid) { (roomsByUser[uid] = roomsByUser[uid] || []).push(k) }
    })
    // 棟別名稱與排序（依門鎖管理的棟別順序）；房間鍵＝「棟別代號_房號」
    const buildings = await buildingsForLandlord(ctx.landlordId)
    const bIndex = new Map((buildings || []).map((b, i) => [b.id, { label: b.label, order: i }]))
    const cmpRoom = (a, b) => String(a).localeCompare(String(b), 'zh-Hant', { numeric: true })
    const roomInfoOf = (key) => {
      const i = key.indexOf('_')
      const buildingId = i > 0 ? key.slice(0, i) : ''
      const b = bIndex.get(buildingId)
      return {
        key, buildingId,
        buildingLabel: b ? b.label : (buildingId || ''),
        buildingOrder: b ? b.order : 9998,
        roomNo: i > 0 ? key.slice(i + 1) : key,
      }
    }
    const cmpRoomInfo = (a, b) => (a.buildingOrder - b.buildingOrder) || cmpRoom(a.buildingLabel, b.buildingLabel) || cmpRoom(a.roomNo, b.roomNo)
    const list = Object.keys(usage).filter(uid => uid !== LOCK_SETTINGS_KEY).map(uid => {
      const u = usage[uid] || {}
      return {
        userId: uid,
        name: u.name || '',
        rooms: roomsByUser[uid] || [],
        // 綁定的房間（依棟別、房號排序）；第一筆為分類依據
        roomInfo: (roomsByUser[uid] || []).map(roomInfoOf).sort(cmpRoomInfo),
        issuedThisYear: (u.year === year) ? (u.issued || 0) : 0,
        owe: unpaidTotal(u.charges),
        charges: Array.isArray(u.charges) ? u.charges : [],
      }
    }).sort((a, b) => {
      // 依棟別 → 房號排序；未綁定房間的排最後（其中待收多的在前）
      const ra = a.roomInfo[0], rb = b.roomInfo[0]
      if (ra && rb) return cmpRoomInfo(ra, rb) || cmpRoom(a.name, b.name)
      if (ra || rb) return ra ? -1 : 1
      return (b.owe - a.owe) || cmpRoom(a.name, b.name)
    })
    res.json({ freeQuota: settings.freeQuota, chargeAmount: settings.chargeAmount, list })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── 結清某房客帳款（全部標記已收）──
router.post('/admin/api/smartlock/usage/settle', express.json(), async (req, res) => {
  const ctx = await authLandlord(req, res); if (!ctx) return
  const userId = req.body && req.body.userId
  if (!userId) return res.status(400).json({ error: '缺少 userId' })
  try {
    const landlord = await prisma.landlord.findUnique({
      where: { id: ctx.landlordId },
      select: { lockUsage: true },
    })
    const usage = parseUsage(landlord)
    if (userId === LOCK_SETTINGS_KEY || !usage[userId]) return res.status(404).json({ error: '找不到該房客用量資料' })
    const charges = (Array.isArray(usage[userId].charges) ? usage[userId].charges : []).map(c => ({ ...c, paid: true }))
    usage[userId].charges = charges
    await prisma.landlord.update({ where: { id: ctx.landlordId }, data: { lockUsage: JSON.stringify(usage) } })
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── 取密碼規則：每年免費次數、超過後每次收費金額（每個房東各自一組）──
router.post('/admin/api/smartlock/usage/settings', express.json(), async (req, res) => {
  const ctx = await authLandlord(req, res); if (!ctx) return
  const freeQuota = toWholeNumber(req.body && req.body.freeQuota, 9999)
  const chargeAmount = toWholeNumber(req.body && req.body.chargeAmount, 1000000)
  if (freeQuota === null) return res.status(400).json({ error: '免費次數請填 0～9999 的整數' })
  if (chargeAmount === null) return res.status(400).json({ error: '每次金額請填 0～1000000 的整數' })
  try {
    const landlord = await prisma.landlord.findUnique({ where: { id: ctx.landlordId }, select: { lockUsage: true } })
    if (!landlord) return res.status(404).json({ error: '找不到房東' })
    const usage = parseUsage(landlord)
    usage[LOCK_SETTINGS_KEY] = { freeQuota, chargeAmount }
    await prisma.landlord.update({ where: { id: ctx.landlordId }, data: { lockUsage: JSON.stringify(usage) } })
    res.json({ ok: true, freeQuota, chargeAmount })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── 手動調整某房客「今年已索取次數」（填 0＝歸零）。只改次數，不新增也不刪除收費記錄 ──
router.post('/admin/api/smartlock/usage/adjust', express.json(), async (req, res) => {
  const ctx = await authLandlord(req, res); if (!ctx) return
  const userId = req.body && req.body.userId
  const issued = toWholeNumber(req.body && req.body.issued, 9999)
  if (!userId || userId === LOCK_SETTINGS_KEY) return res.status(400).json({ error: '缺少 userId' })
  if (issued === null) return res.status(400).json({ error: '次數請填 0～9999 的整數' })
  try {
    const landlord = await prisma.landlord.findUnique({ where: { id: ctx.landlordId }, select: { lockUsage: true } })
    const usage = parseUsage(landlord)
    const u = usage[userId]
    if (!u) return res.status(404).json({ error: '找不到該房客用量資料' })
    u.year = taipeiYear()
    u.issued = issued
    // 今日快取的「第 n 次」不可高於調整後的次數，否則當日重發密碼時會把舊次數寫回來
    if (u.todayData && typeof u.todayData.n === 'number' && u.todayData.n > issued) u.todayData.n = issued
    await prisma.landlord.update({ where: { id: ctx.landlordId }, data: { lockUsage: JSON.stringify(usage) } })
    res.json({ ok: true, issued })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── 刪除某房客的單筆收費記錄（以序號＋日期＋金額比對，資料已變動就拒絕，避免刪錯筆）──
router.post('/admin/api/smartlock/usage/charge-delete', express.json(), async (req, res) => {
  const ctx = await authLandlord(req, res); if (!ctx) return
  const b = req.body || {}
  const index = toWholeNumber(b.index, 100000)
  if (!b.userId || b.userId === LOCK_SETTINGS_KEY) return res.status(400).json({ error: '缺少 userId' })
  if (index === null) return res.status(400).json({ error: '缺少收費記錄序號' })
  try {
    const landlord = await prisma.landlord.findUnique({ where: { id: ctx.landlordId }, select: { lockUsage: true } })
    const usage = parseUsage(landlord)
    const u = usage[b.userId]
    if (!u) return res.status(404).json({ error: '找不到該房客用量資料' })
    const charges = Array.isArray(u.charges) ? u.charges.slice() : []
    const c = charges[index]
    if (!c || String(c.date || '') !== String(b.date || '') || Number(c.amount || 0) !== Number(b.amount || 0)) {
      return res.status(409).json({ error: '收費記錄已變動，請重新開啟「用量／帳款」後再試' })
    }
    charges.splice(index, 1)
    u.charges = charges
    await prisma.landlord.update({ where: { id: ctx.landlordId }, data: { lockUsage: JSON.stringify(usage) } })
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── 以合約租約為準，同步門鎖房間的 userId（房號比對）──
router.post('/admin/api/smartlock/sync-from-lease', express.json(), async (req, res) => {
  const ctx = await authLandlord(req, res); if (!ctx) return
  try {
    const result = await syncLockRoomsFromLeases(ctx.landlordId)
    res.json({ ok: true, ...result })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

module.exports = router
