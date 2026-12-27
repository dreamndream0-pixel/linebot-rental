// src/smartlock.js — 智慧門鎖（TTLock）房客自助取密碼
// 移植自 rubyclean：以「房間 → 門鎖」為單位，後台每個房間可填一個房客 LINE User ID。
// 房客在 LINE 輸入「密碼」→ 依其 User ID 找到對應房間 → 回傳當日密碼。
//   - keypad（普通密碼鎖）：依房號＋日期用固定算式計算（免呼叫 API）
//   - ttlock（TTLock 電子鎖）：呼叫 TTLock API 產生當日限時密碼
//   - traditional（傳統喇叭鎖）：無密碼，提示聯絡房東
// 每個房東各自一組 TTLock 帳號（存於 landlord.ttlockConfig）
const crypto = require('crypto')
const prisma = require('./db')
const { findLineTenant } = require('./tenantStore')

const TTLOCK_BASE = 'https://euapi.ttlock.com'
// 密碼鎖算式版本：算式修正時 +1，使當日已快取（用舊算式產生）的密碼會自動重算為正確碼
const KEYPAD_FORMULA_VERSION = 2
const FREE_QUOTA = 3          // 每年免費次數（預設值；房東可在後台「用量／帳款」調整）
const CHARGE_AMOUNT = 100     // 超過後每次系統作業處理費（元，預設值；同上可調整）
// 房東自訂的取密碼規則存在 lockUsage JSON 的這個保留鍵下（LINE userId 一律以 U 開頭，不會相撞）
const LOCK_SETTINGS_KEY = '__settings'
// 取出房東的取密碼規則（未設定或不合法時用預設值）
function lockSettingsOf(usage) {
  const raw = usage && usage[LOCK_SETTINGS_KEY]
  const s = (raw && typeof raw === 'object') ? raw : {}
  const int = (v, def, max) => {
    const n = Number(v)
    return (v !== null && v !== undefined && v !== '' && Number.isInteger(n) && n >= 0 && n <= max) ? n : def
  }
  return { freeQuota: int(s.freeQuota, FREE_QUOTA, 9999), chargeAmount: int(s.chargeAmount, CHARGE_AMOUNT, 1000000) }
}
// 卡片共用說明文字
function policyText(settings) {
  if (settings.chargeAmount <= 0) return '合約期間內可免費索取密碼。'
  return `合約期間內，免費索取 ${settings.freeQuota} 次密碼，第 ${settings.freeQuota + 1} 次起，每次酌收系統作業處理費 $${settings.chargeAmount} 元。`
}
const KEY_REMINDER = '🔑 提醒您！出房門務必記得帶鑰匙。'

// 由 charges 計算累計金額與待收
function chargeTotals(charges) {
  const arr = Array.isArray(charges) ? charges : []
  const total = arr.reduce((s, c) => s + (c.amount || 0), 0)
  const owe = arr.filter(c => !c.paid).reduce((s, c) => s + (c.amount || 0), 0)
  return { total, owe, count: arr.length }
}

function md5(input) {
  return crypto.createHash('md5').update(String(input), 'utf8').digest('hex')
}

// ── 建物 / 房號清單（移植自 rubyclean）──
const BUILDINGS = [
  { id: 'HB11', label: '紅寶石 11號', rooms: ['101','102','201','202','301','302','501','502','601','602'] },
  { id: 'HB21', label: '紅寶石 21號', rooms: ['101','102','103','201','202','203','205','301','302','303','305','501','502','503','505','601','602','603','605','801','802'] },
  { id: 'HB28', label: '紅寶石 28號', rooms: ['101','102','103','201','202','203','205','301','302','303','305','501','502','601'] },
  { id: 'ZF22', label: '致富讚 22號', rooms: ['101','102','103','201','202','203','205','301','302','303','305','501','502','503','505','601','602'] },
  { id: 'QY',   label: '青雲巷 25-21號', rooms: ['1A','1B','2A','2B','3A','3B','4A','4B'] },
]

// ── 門鎖預設值（移植自 rubyclean DEFAULT_LOCK_DB）──
// type: 'keypad' | 'ttlock' | 'traditional'；ids: TTLock lockId（可多把）
const DEFAULT_LOCK_DB = {
  'HB11_101':{ type:'keypad' },
  'HB11_102':{ type:'ttlock', ids:[12753002] },
  'HB11_201':{ type:'keypad' },
  'HB11_202':{ type:'keypad' },
  'HB11_301':{ type:'keypad' },
  'HB11_302':{ type:'keypad' },
  'HB11_501':{ type:'keypad' },
  'HB11_502':{ type:'ttlock', ids:[32882028] },
  'HB11_601':{ type:'keypad' },
  'HB11_602':{ type:'keypad' },
  'HB21_101':{ type:'ttlock', ids:[13800282] },
  'HB21_102':{ type:'ttlock', ids:[32878932] },
  'HB21_103':{ type:'keypad' },
  'HB21_201':{ type:'keypad' },
  'HB21_202':{ type:'keypad' },
  'HB21_203':{ type:'ttlock', ids:[32880434] },
  'HB21_205':{ type:'keypad' },
  'HB21_301':{ type:'ttlock', ids:[24395270] },
  'HB21_302':{ type:'ttlock', ids:[10999534] },
  'HB21_303':{ type:'ttlock', ids:[6376868] },
  'HB21_305':{ type:'ttlock', ids:[16918742] },
  'HB21_501':{ type:'ttlock', ids:[15632352] },
  'HB21_502':{ type:'keypad' },
  'HB21_503':{ type:'ttlock', ids:[20489980] },
  'HB21_505':{ type:'ttlock', ids:[33791528] },
  'HB21_601':{ type:'ttlock', ids:[13604176] },
  'HB21_602':{ type:'ttlock', ids:[10246462] },
  'HB21_603':{ type:'keypad' },
  'HB21_605':{ type:'ttlock', ids:[10767426] },
  'HB21_801':{ type:'ttlock', ids:[13414546] },
  'HB21_802':{ type:'ttlock', ids:[15477822,23388358] },
  'HB28_101':{ type:'traditional' },
  'HB28_102':{ type:'traditional' },
  'HB28_103':{ type:'traditional' },
  'HB28_201':{ type:'traditional' },
  'HB28_202':{ type:'traditional' },
  'HB28_203':{ type:'traditional' },
  'HB28_205':{ type:'traditional' },
  'HB28_301':{ type:'traditional' },
  'HB28_302':{ type:'traditional' },
  'HB28_303':{ type:'traditional' },
  'HB28_305':{ type:'traditional' },
  'HB28_501':{ type:'traditional' },
  'HB28_502':{ type:'traditional' },
  'HB28_601':{ type:'traditional' },
  'ZF22_101':{ type:'ttlock', ids:[5581676] },
  'ZF22_102':{ type:'ttlock', ids:[5581754] },
  'ZF22_103':{ type:'ttlock', ids:[5564488] },
  'ZF22_201':{ type:'ttlock', ids:[9752434] },
  'ZF22_202':{ type:'ttlock', ids:[5581690] },
  'ZF22_203':{ type:'ttlock', ids:[5564320] },
  'ZF22_205':{ type:'ttlock', ids:[5581600] },
  'ZF22_301':{ type:'ttlock', ids:[5564472] },
  'ZF22_302':{ type:'ttlock', ids:[5581734] },
  'ZF22_303':{ type:'ttlock', ids:[5564492] },
  'ZF22_305':{ type:'keypad' },
  'ZF22_501':{ type:'keypad' },
  'ZF22_502':{ type:'keypad' },
  'ZF22_503':{ type:'keypad' },
  'ZF22_505':{ type:'keypad' },
  'ZF22_601':{ type:'keypad' },
  'ZF22_602':{ type:'keypad' },
  'QY_1A':{ type:'keypad' },
  'QY_1B':{ type:'keypad' },
  'QY_2A':{ type:'keypad' },
  'QY_2B':{ type:'keypad' },
  'QY_3A':{ type:'keypad' },
  'QY_3B':{ type:'keypad' },
  'QY_4A':{ type:'keypad' },
  'QY_4B':{ type:'keypad' },
}

// 內建的 BUILDINGS / DEFAULT_LOCK_DB 是「原始小蝸（仲介）房東」自 rubyclean 移植的資料，
// 只屬於該房東。其他房東的門鎖管理必須以「自己的代管物件」為準，不可看到這份硬編清單。
const BROKER_LANDLORD_ID = process.env.BROKER_LANDLORD_ID || 'cmqbys4qr0004keruq1niq5xz'
function isBrokerLandlord(landlordId) { return landlordId === BROKER_LANDLORD_ID }

function normalizeRoomLabelForBuilding(buildingId, roomLabel) {
  let room = String(roomLabel || '').trim()
  if (!room) return ''
  const prefixByBuilding = { HB11: '11', HB21: '21', HB28: '28', ZF22: '22' }
  const prefix = prefixByBuilding[buildingId]
  if (prefix) {
    room = room.replace(new RegExp('^' + prefix + '\\s*[-－–—]\\s*', 'i'), '')
  }
  if (buildingId === 'QY') {
    room = room.replace(/^25\s*[-－–—]\s*21\s*[-－–—]\s*/i, '')
    const legacyQyRoom = room.match(/^([1-4])0([12])$/)
    if (legacyQyRoom) return `${legacyQyRoom[1]}${legacyQyRoom[2] === '1' ? 'A' : 'B'}`
    const qyLetterRoom = room.match(/^([1-4])\s*([ab])$/i)
    if (qyLetterRoom) return `${qyLetterRoom[1]}${qyLetterRoom[2].toUpperCase()}`
  }
  return room.trim()
}

// 依房東取得建物清單：原始仲介房東保留內建建物，並合併代管物件內的房間；
// 其他房東由自己的代管物件推導。
async function buildingsForLandlord(landlordId) {
  try {
    const mps = await prisma.managedProperty.findMany({
      where: { landlordId },
      select: { id: true, title: true, leases: { select: { roomLabel: true } } },
    })
    const dynamicBuildings = mps
      .map(mp => {
        const rooms = [...new Set((mp.leases || []).map(l => String(l.roomLabel || '').trim()).filter(Boolean))]
          .sort((a, b) => a.localeCompare(b, 'zh-Hant', { numeric: true }))
        return { id: 'MP' + mp.id, label: mp.title || '(未命名)', rooms }
      })
      .filter(b => b.rooms.length)
    if (!isBrokerLandlord(landlordId)) return dynamicBuildings

    const dynamicByStaticId = new Map()
    const extraDynamicBuildings = []
    for (const b of dynamicBuildings) {
      const staticId = _buildingIdForTitle(b.label)
      if (staticId) {
        if (!dynamicByStaticId.has(staticId)) dynamicByStaticId.set(staticId, new Set())
        b.rooms.forEach(r => {
          const room = normalizeRoomLabelForBuilding(staticId, r)
          if (room) dynamicByStaticId.get(staticId).add(room)
        })
      } else {
        extraDynamicBuildings.push(b)
      }
    }
    const staticBuildings = BUILDINGS.map(b => {
      const rooms = new Set(b.rooms || [])
      const extraRooms = dynamicByStaticId.get(b.id)
      if (extraRooms) extraRooms.forEach(r => rooms.add(r))
      return {
        ...b,
        rooms: [...rooms].sort((a, b) => String(a).localeCompare(String(b), 'zh-Hant', { numeric: true })),
      }
    })
    return [...staticBuildings, ...extraDynamicBuildings]
  } catch (e) {
    console.error('buildingsForLandlord 失敗:', e.message)
    return isBrokerLandlord(landlordId) ? BUILDINGS : []
  }
}

// 依房東取得預設門鎖對照表：只有原始仲介房東才套用內建 DEFAULT_LOCK_DB，其他房東為空。
function defaultLockDbFor(landlordId) {
  return isBrokerLandlord(landlordId) ? DEFAULT_LOCK_DB : {}
}

// 名稱正規化（比對代管物件 title 與門鎖建物 label 用）
function _normName(s) {
  return String(s || '').replace(/\s|　|號|棟|樓/g, '').toLowerCase()
}
// 代管物件 title → 對應的門鎖建物 id（唯一比對，否則 null）
function _buildingIdForTitle(title) {
  const mn = _normName(title)
  if (!mn) return null
  const matches = BUILDINGS.filter(b => { const bn = _normName(b.label); return bn && (mn === bn || mn.includes(bn) || bn.includes(mn)) })
  return matches.length === 1 ? matches[0].id : null
}

function _normLockText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[－–—_・,，、／/\\()（）[\]【】]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function _compactLockText(s) {
  return _normLockText(s).replace(/\s|　|號|棟|樓|室|房/g, '')
}

function _buildingAliases(b) {
  const label = String(b && b.label || '')
  const aliases = [b.id, label, _normName(label)]
  if (/青雲/.test(label) || b.id === 'QY') aliases.push('青雲', '青雲巷', '清雲', '清雲巷', '25-21', '2521')
  const m = label.match(/(.+?)(\d+\s*-\s*\d+|\d+)\s*號?$/)
  if (m) {
    aliases.push(m[1])
    aliases.push((m[1] + m[2]).replace(/\s+/g, ''))
    aliases.push(m[2])
  }
  return [...new Set(aliases.map(_compactLockText).filter(Boolean))]
}

function _buildingAliasScore(lockName, building) {
  const compact = _compactLockText(lockName)
  if (!compact) return 0
  return _buildingAliases(building).reduce((score, alias) => {
    return alias && compact.includes(alias) ? Math.max(score, alias.length) : score
  }, 0)
}

function _buildingForLockName(lockName, buildings = BUILDINGS) {
  const scored = (buildings || [])
    .map(b => ({ building: b, score: _buildingAliasScore(lockName, b) }))
    .filter(x => x.score > 0)
  const best = scored.reduce((m, x) => Math.max(m, x.score), 0)
  const matches = scored.filter(x => x.score === best).map(x => x.building)
  return matches.length === 1 ? matches[0] : null
}

function _newRoomFromLockName(lockName, building) {
  const compact = _compactLockText(lockName)
  const aliases = _buildingAliases(building).sort((a, b) => b.length - a.length)
  for (const alias of aliases) {
    const i = compact.indexOf(alias)
    if (i < 0) continue
    const before = compact.slice(0, i)
    const after = compact.slice(i + alias.length)
    const token = (after || before).replace(/^[-\s]+|[-\s]+$/g, '').trim()
    if (!token) continue
    if (token.length > 16) continue
    if (!/[0-9a-z\u4e00-\u9fff]/i.test(token)) continue
    return token.toUpperCase()
  }
  return null
}

function _roomInLockName(name, room) {
  const text = _normLockText(name)
  const compact = _compactLockText(name)
  const r = String(room || '').trim().toLowerCase()
  if (!r) return false
  const escaped = r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (new RegExp(`(^|[^0-9])${escaped}([^0-9]|$)`).test(text)) return true
  return compact.endsWith(r) || compact.includes(`-${r}`)
}

// TTLock 帳號抓回的 lockAlias/lockName 若包含建物與房號，可自動對應到 roomKey。
// 只有唯一命中才回傳，避免名字太模糊時配錯鎖。
function inferRoomKeyFromLockName(lockName, buildings = BUILDINGS, options = {}) {
  const compact = _compactLockText(lockName)
  if (!compact) return null
  const hits = []
  const scoredBuildings = (buildings || [])
    .map(b => ({ building: b, score: _buildingAliasScore(lockName, b) }))
    .filter(x => x.score > 0)
  const bestScore = scoredBuildings.reduce((m, x) => Math.max(m, x.score), 0)
  for (const item of scoredBuildings) {
    if (item.score !== bestScore) continue
    const b = item.building
    for (const room of b.rooms || []) {
      if (_roomInLockName(lockName, room)) hits.push(`${b.id}_${room}`)
    }
  }
  const uniq = [...new Set(hits)]
  if (uniq.length === 1) return uniq[0]
  if (!options.allowNewRooms) return null
  const b = _buildingForLockName(lockName, buildings)
  const room = b ? _newRoomFromLockName(lockName, b) : null
  return room ? `${b.id}_${room}` : null
}

function inferLockRoomsFromLiveLocks(liveLocks, buildings = BUILDINGS, options = {}) {
  const byKey = {}
  const byId = {}
  const matched = []
  for (const lock of liveLocks || []) {
    const lockId = Number(lock && lock.lockId)
    if (!lockId) continue
    const key = inferRoomKeyFromLockName(lock.name || '', buildings, options)
    if (!key) continue
    if (!byKey[key]) byKey[key] = []
    if (!byKey[key].includes(lockId)) byKey[key].push(lockId)
    byId[lockId] = key
    matched.push({ roomKey: key, name: lock.name || '(未命名)', lockId })
  }
  return { byKey, byId, matched }
}

// 列出房東「承租中」合約（供門鎖管理下拉選擇）——排除已逾期、已終止
async function listLandlordLeases(landlordId) {
  const now = new Date()
  const mps = await prisma.managedProperty.findMany({
    where: { landlordId },
    select: { id: true, title: true, leases: { where: { status: 'ACTIVE' }, select: { id: true, tenantName: true, roomLabel: true, lineUserId: true, leaseEnd: true } } },
  })
  const out = []
  mps.forEach(mp => {
    const bid = _buildingIdForTitle(mp.title) || ('MP' + mp.id)
    ;(mp.leases || []).forEach(l => {
      if (l.leaseEnd && new Date(l.leaseEnd) < now) return  // 已逾期 → 隱藏
      const roomLabel = normalizeRoomLabelForBuilding(bid, l.roomLabel)
      out.push({
        id: l.id,
        buildingId: bid,
        propertyTitle: mp.title || '',
        roomLabel,
        label: (mp.title ? mp.title + ' ' : '') + (l.roomLabel ? l.roomLabel + ' ' : '') + (l.tenantName || ''),
        lineUserId: l.lineUserId || '',
      })
    })
  })
  // 文字升冪排序（數字自然排序：21-2 在 21-10 之前）
  out.sort((a, b) => String(a.label).localeCompare(String(b.label), 'zh-Hant', { numeric: true }))
  return out
}

// 以「合約租約」為準同步門鎖房間的 userId：
//   每個門鎖房間可綁定一筆合約（leaseId）；同步時以該合約的 lineUserId 為準覆蓋。
//   由後台手動在門鎖管理選擇合約，故不做房號猜測，避免綁錯開錯門。
async function syncLockRoomsFromLeases(landlordId) {
  const landlord = await prisma.landlord.findUnique({ where: { id: landlordId }, select: { lockRooms: true } })
  let rooms = {}
  try { const r = JSON.parse((landlord && landlord.lockRooms) || '{}'); rooms = (r && typeof r === 'object') ? r : {} } catch { rooms = {} }
  const leaseIds = [...new Set(Object.values(rooms).map(r => r && r.leaseId).filter(Boolean))]
  if (!leaseIds.length) return { updated: [] }

  const leases = await prisma.lease.findMany({ where: { id: { in: leaseIds } }, select: { id: true, lineUserId: true, status: true, leaseEnd: true } })
  const byId = {}; leases.forEach(l => { byId[l.id] = l })
  const now = new Date()

  const updated = []
  for (const key of Object.keys(rooms)) {
    const r = rooms[key]
    if (!r || !r.leaseId) continue
    const l = byId[r.leaseId]
    if (!l) continue  // 合約可能被刪 → 保留現況
    const ended = l.status !== 'ACTIVE' || (l.leaseEnd && new Date(l.leaseEnd) < now)
    if (ended) {
      // 合約已終止／逾期（換房、退租）→ 清掉此房綁定，避免仍發舊房密碼
      if (r.userId || r.leaseId) { delete r.userId; delete r.leaseId; updated.push({ roomKey: key, cleared: true }) }
    } else if (l.lineUserId) {
      const uid = String(l.lineUserId).trim()
      if (uid && r.userId !== uid) { r.userId = uid; updated.push({ roomKey: key, userId: uid }) }
    }
  }
  if (updated.length) {
    await prisma.landlord.update({ where: { id: landlordId }, data: { lockRooms: JSON.stringify(rooms) } })
  }
  return { updated }
}

// 續約：把綁定舊合約的門鎖房間改指向新合約，讓房客延續門鎖權限（不會被解除綁定）
async function repointLockLease(landlordId, oldLeaseId, newLeaseId) {
  if (!oldLeaseId || !newLeaseId) return { updated: 0 }
  const landlord = await prisma.landlord.findUnique({ where: { id: landlordId }, select: { lockRooms: true } })
  let rooms = {}
  try { const r = JSON.parse((landlord && landlord.lockRooms) || '{}'); rooms = (r && typeof r === 'object') ? r : {} } catch { rooms = {} }
  let updated = 0
  for (const key of Object.keys(rooms)) {
    const r = rooms[key]
    if (r && r.leaseId === oldLeaseId) { r.leaseId = newLeaseId; updated++ }
  }
  if (updated) {
    await prisma.landlord.update({ where: { id: landlordId }, data: { lockRooms: JSON.stringify(rooms) } })
  }
  return { updated }
}

// roomKey（HB11_101）→ 建物 label（紅寶石 11號）
function buildingLabelOf(roomKey) {
  const bid = String(roomKey || '').split('_')[0]
  const b = BUILDINGS.find(x => x.id === bid)
  return b ? b.label : ''
}

// 普通密碼鎖：依房號＋日期計算固定密碼（移植自 rubyclean calcKeypadPassword）
function calcKeypadPassword(room, dateObj) {
  const d = dateObj || new Date()
  const dow = d.getDay() === 0 ? 7 : d.getDay()
  // 青雲巷房號在本系統以字母式呈現（1A/1B…4A/4B），但密碼算式必須用原始 3 碼房號
  // （101/102…401/402），否則去字母後只剩一碼、算出的密碼是錯的。先還原成數字房號。
  let roomInput = String(room).trim()
  const qyLetter = roomInput.match(/^([1-4])\s*([AB])$/i)
  if (qyLetter) roomInput = `${qyLetter[1]}0${qyLetter[2].toUpperCase() === 'A' ? '1' : '2'}`
  const roomStr = roomInput.replace(/[^0-9]/g, '')
  const r1 = parseInt(roomStr[0]) || 0
  const r3 = parseInt(roomStr[2]) || 0
  const isOdd = dow % 2 === 1
  const d1 = isOdd ? dow - 1 : dow + 1
  const reversed = roomStr.split('').reverse().join('')
  const raw = isOdd ? r1 - r3 : r1 + r3
  // 取「絕對值」的個位數：單數星期用 r1-r3 可能為負，門鎖要的是去掉負號後的個位數
  // （例：房號 103 週一 raw=-2 → 2，而非把負數環繞成 8）。避免負號或兩位數。
  const d5 = Math.abs(raw) % 10
  const d6 = d1 + 1
  return `${d1}${reversed}${d5}${d6}#`
}

// 台北時區日期字串 YYYY-MM-DD
function taipeiDateStr(ms = Date.now()) {
  const d = new Date(ms + 8 * 3600 * 1000)
  return d.getUTCFullYear() + '-' +
    String(d.getUTCMonth() + 1).padStart(2, '0') + '-' +
    String(d.getUTCDate()).padStart(2, '0')
}

// 台北「現在」時間（getDay() 依台北星期計算密碼鎖）
function taipeiNow(ms = Date.now()) {
  return new Date(ms + 8 * 3600 * 1000)
}

// 今日 TTLock 密碼有效區間：涵蓋整個今天，並對「門鎖時鐘漂移」加容錯緩衝。
// 週期密碼（keyboardPwdType 3）是由門鎖用自己的 RTC 判斷是否在效期內；若門鎖時間
// 慢了，剛發的密碼會被判為「尚未生效」而開不了門；快了則會提早失效。
// 對策：
//  - start 拉到「今天凌晨 00:00」再往前留 8 小時緩衝 → 容忍門鎖「時間慢了」。
//  - end 用台北「隔天 00:00」再往後留 8 小時緩衝 → 容忍門鎖「時間快了」，
//    同時避開 TTLock 會把 endDate 無條件捨去（23:59:59→23:30 提早失效）的問題。
// 註：這是對輕微漂移的容錯；若門鎖時間差很多（整天都開不了），仍需用 TTLock App
//    靠近門鎖以藍牙連線校時（或裝設閘道器自動校時）。
const TTLOCK_DRIFT_MS = 8 * 3600 * 1000  // 容忍門鎖時鐘漂移 ±8 小時
function taipeiTodayWindow() {
  const now = Date.now()
  const d = new Date(now + 8 * 3600 * 1000)
  const startOfTodayUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0) - 8 * 3600 * 1000
  const nextMidnightUtc = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0) - 8 * 3600 * 1000
  // start：今天凌晨與「現在往前 8 小時」取較早者，確保剛發的密碼即使門鎖慢了也已生效
  const startDate = Math.min(startOfTodayUtc, now - TTLOCK_DRIFT_MS)
  const endDate = nextMidnightUtc + TTLOCK_DRIFT_MS
  return { startDate, endDate }
}

// 解析房東的 TTLock 帳密
function parseCreds(landlord) {
  if (!landlord || !landlord.ttlockConfig) return null
  let c
  try { c = JSON.parse(landlord.ttlockConfig) } catch { return null }
  if (!c || !c.clientId || !c.clientSecret || !c.username || !c.password) return null
  return c
}

// 解析房東的門鎖房間設定（{ roomKey: { type, ids, userId } }）
function parseRooms(landlord) {
  if (!landlord || !landlord.lockRooms) return {}
  try {
    const r = JSON.parse(landlord.lockRooms)
    return (r && typeof r === 'object') ? r : {}
  } catch { return {} }
}

// 解析房東的門鎖用量／帳款（{ userId: { year, issued, todayDate, todayData, charges } }）
function parseUsage(landlord) {
  if (!landlord || !landlord.lockUsage) return {}
  try {
    const u = JSON.parse(landlord.lockUsage)
    return (u && typeof u === 'object') ? u : {}
  } catch { return {} }
}

function unpaidTotal(charges) {
  if (!Array.isArray(charges)) return 0
  return charges.filter(c => !c.paid).reduce((s, c) => s + (c.amount || 0), 0)
}

// 是否已授權 smartlock 功能
function landlordHasSmartlock(landlord) {
  if (!landlord) return false
  let f = {}
  try { f = landlord.features ? JSON.parse(landlord.features) : {} } catch { f = {} }
  return f.smartlock === true
}

// 取得 TTLock access token
async function getToken(creds) {
  const body = new URLSearchParams({
    clientId: creds.clientId,
    clientSecret: creds.clientSecret,
    username: creds.username,
    password: md5(creds.password),
    grant_type: 'password',
  })
  const resp = await fetch(`${TTLOCK_BASE}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  })
  return resp.json()
}

// TTLock access token 記憶體快取（token 效期通常很長，快取可省下每次索取的取 token 往返，加快速度）
const _tokenCache = new Map()  // key: clientId|username → { access_token, expiresAt }
function _tokenKey(creds) { return creds.clientId + '|' + creds.username }
async function getTokenCached(creds) {
  const key = _tokenKey(creds)
  const c = _tokenCache.get(key)
  if (c && c.expiresAt > Date.now() + 60000) return { access_token: c.access_token }
  const tok = await getToken(creds)
  if (tok && tok.access_token) {
    const ttlMs = Math.min((Number(tok.expires_in) || 3600) * 1000, 12 * 3600 * 1000)
    _tokenCache.set(key, { access_token: tok.access_token, expiresAt: Date.now() + ttlMs })
  }
  return tok
}
function clearTokenCache(creds) { if (creds) _tokenCache.delete(_tokenKey(creds)) }

// 快速判斷房東是否已授權 smartlock（供 Bot 決定要不要回「處理中」）
async function isSmartlockEnabled(landlordId) {
  if (!landlordId) return false
  try {
    const l = await prisma.landlord.findUnique({ where: { id: landlordId }, select: { features: true } })
    return landlordHasSmartlock(l)
  } catch (e) { return false }
}

// 列出房東 TTLock 帳號下所有門鎖
async function listLocks(creds) {
  const token = await getToken(creds)
  if (!token.access_token) return { error: 'token failed', detail: token }
  const api = new URL(`${TTLOCK_BASE}/v3/lock/list`)
  api.searchParams.set('clientId', creds.clientId)
  api.searchParams.set('accessToken', token.access_token)
  api.searchParams.set('pageNo', '1')
  api.searchParams.set('pageSize', '200')
  api.searchParams.set('date', String(Date.now()))
  const resp = await fetch(api, { method: 'GET' })
  const data = await resp.json()
  const list = (data.list || []).map(l => ({
    lockId: l.lockId,
    name: l.lockAlias || l.lockName,
  }))
  return { total: data.total, count: list.length, list }
}

// 產生一組限時鍵盤密碼
async function generatePasscode(accessToken, creds, lockId, startDate, endDate, name) {
  const body = new URLSearchParams({
    clientId: creds.clientId,
    accessToken,
    lockId: String(lockId),
    keyboardPwdVersion: '4',
    keyboardPwdType: '3',
    keyboardPwdName: name,
    startDate: String(startDate),
    endDate: String(endDate),
    date: String(Date.now()),
  })
  const resp = await fetch(`${TTLOCK_BASE}/v3/keyboardPwd/get`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  })
  return resp.json()
}

// 確認索取（第二步）的關鍵字
const CONFIRM_TEXT = '確認索取密碼'
function isPasscodeConfirm(text) {
  return /確認索取密碼|确认索取密码|確認取密碼/.test(text || '')
}

// 是否為索取密碼的訊息（第一步）；排除「確認索取」關鍵字
function isPasscodeRequest(text) {
  if (isPasscodeConfirm(text)) return false
  return /密碼|密码|門鎖密碼|门锁密码|開門|开门|開鎖|开锁/.test(text || '')
}

// 找出綁定此 UID 的房間；若對到多間（換房）→ 以「最新且生效中的合約」為主，避免發舊房
// 回傳：[{ key, type, ids, leaseId }]
async function matchedRoomsForUser(landlord, lineUserId) {
  const rooms = parseRooms(landlord)
  const uid = String(lineUserId).trim()
  let matched = Object.keys(rooms)
    .filter(k => rooms[k] && rooms[k].userId && String(rooms[k].userId).trim() === uid)
    .map(k => ({ key: k, type: rooms[k].type, ids: rooms[k].ids, leaseId: rooms[k].leaseId }))
  if (!matched.length) return matched

  // 以「合約現況」為準驗證每個房間（lockRooms 的 userId 只是快取，可能已過時）：
  // 綁定的合約若不存在／已改綁他人／已解除綁定／已過期／已結束 → 排除該房，避免抓到舊資料。
  const leaseIds = [...new Set(matched.map(r => r.leaseId).filter(Boolean))]
  const byId = {}
  if (leaseIds.length) {
    try {
      const leases = await prisma.lease.findMany({
        where: { id: { in: leaseIds } },
        select: { id: true, lineUserId: true, status: true, leaseStart: true, leaseEnd: true },
      })
      leases.forEach(l => { byId[l.id] = l })
    } catch (e) { console.error('查合約現況失敗:', e.message) }
  }
  const nowD = new Date()
  matched = matched.filter(r => {
    if (!r.leaseId) return true                                   // 無合約綁定（手動）→ 保留
    const l = byId[r.leaseId]
    if (!l) return false                                          // 合約已刪除
    if (String(l.lineUserId || '').trim() !== uid) return false   // 已改綁他人／解除綁定
    if (l.status === 'ENDED') return false                        // 已結算結束
    if (l.leaseEnd && new Date(l.leaseEnd) < nowD) return false   // 已過期
    return true
  })

  // 多房仍有多筆 → 取合約起日最新的一筆（換房情境）
  if (matched.length > 1) {
    const withLease = matched.filter(r => r.leaseId && byId[r.leaseId])
    if (withLease.length) {
      let latestTime = -1, latestLeaseId = null
      withLease.forEach(r => {
        const tt = byId[r.leaseId].leaseStart ? new Date(byId[r.leaseId].leaseStart).getTime() : 0
        if (tt > latestTime) { latestTime = tt; latestLeaseId = r.leaseId }
      })
      matched = withLease.filter(r => r.leaseId === latestLeaseId)
    }
  }
  return matched
}

// 第一步：房客索取密碼 → 回傳「確認索取」卡片（顯示次數，不產生密碼、不計次）
// 回傳：LINE message 物件；房東未授權 → null
async function handleTenantPasscodePrompt(landlordId, lineUserId) {
  if (!landlordId || !lineUserId) return null
  let landlord
  try {
    landlord = await prisma.landlord.findUnique({
      where: { id: landlordId },
      select: { id: true, features: true, lockRooms: true, lockUsage: true },
    })
  } catch (e) { return null }
  if (!landlordHasSmartlock(landlord)) return null

  let tenantName = ''
  try { const t = await findLineTenant(lineUserId, landlordId); if (t) tenantName = t.customName || t.name || '' } catch (e) {}
  const who = tenantName || '房客'

  const matched = await matchedRoomsForUser(landlord, lineUserId)
  if (matched.length === 0) {
    return { type: 'text', text: `${who} 您好，您尚未綁定門鎖，請聯絡房東為您設定後即可自助取當日密碼。` }
  }
  const roomLabels = matched.map(r => {
    const roomNo = r.key.split('_').slice(1).join('_')
    const bl = buildingLabelOf(r.key)
    return (bl ? bl + ' ' : '') + roomNo
  }).join('、')

  const today = taipeiDateStr()
  const year = Number(today.slice(0, 4))
  const usage = parseUsage(landlord)
  const settings = lockSettingsOf(usage)
  const u = usage[lineUserId] || {}
  const alreadyToday = !!(u.todayDate === today && u.todayData)
  const issuedThisYear = (u.year === year) ? (u.issued || 0) : 0
  const totals = chargeTotals(u.charges)

  // 本次狀態
  let thisText, thisColor
  if (alreadyToday) {
    thisText = '您今日已索取過，將顯示同一組密碼（不另計次、不重複收費）。'
    thisColor = '#3A8A5A'
  } else {
    const n = issuedThisYear + 1
    const charged = settings.chargeAmount > 0 && n > settings.freeQuota
    thisText = charged
      ? `本次為第 ${n} 次，需收取系統作業處理費 $${settings.chargeAmount} 元。`
      : (settings.chargeAmount > 0
        ? `本次為第 ${n} 次，免費（尚餘 ${Math.max(0, settings.freeQuota - n)} 次免費）。`
        : `本次為第 ${n} 次，免費。`)
    thisColor = charged ? '#C0504D' : '#3A8A5A'
  }

  function infoRow(label, value, valueColor) {
    return { type: 'box', layout: 'baseline', contents: [
      { type: 'text', text: label, size: 'sm', color: '#999999', flex: 4 },
      { type: 'text', text: value, size: 'sm', flex: 6, weight: 'bold', wrap: true, color: valueColor || '#333333' },
    ]}
  }

  return {
    type: 'flex',
    altText: '請確認索取門鎖密碼',
    contents: {
      type: 'bubble',
      header: {
        type: 'box', layout: 'vertical', backgroundColor: '#6B5A9A', paddingAll: '16px',
        contents: [{ type: 'text', text: '🔐 索取門鎖密碼', weight: 'bold', size: 'lg', color: '#ffffff' }],
      },
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm',
        contents: [
          { type: 'text', text: `${who} 您好`, weight: 'bold', size: 'md' },
          { type: 'separator', margin: 'md' },
          { type: 'box', layout: 'vertical', spacing: 'sm', margin: 'md', contents: [
            infoRow('房間', roomLabels, '#6B5A9A'),
            infoRow('已索取次數', `本年度 ${issuedThisYear} 次`),
            infoRow('累計作業費', `$${totals.total}` + (totals.owe > 0 ? `（待收 $${totals.owe}）` : ''), totals.owe > 0 ? '#C0504D' : '#333333'),
          ]},
          { type: 'separator', margin: 'md' },
          { type: 'text', text: thisText, size: 'sm', color: thisColor, wrap: true, margin: 'md', weight: 'bold' },
          { type: 'text', text: policyText(settings), size: 'xs', color: '#999999', wrap: true, margin: 'md' },
          { type: 'text', text: KEY_REMINDER, size: 'xs', color: '#C9913A', wrap: true, margin: 'sm' },
        ],
      },
      footer: {
        type: 'box', layout: 'vertical',
        contents: [{
          type: 'button', style: 'primary', color: '#6B5A9A',
          action: { type: 'message', label: '確認索取密碼', text: CONFIRM_TEXT },
        }],
      },
    },
  }
}

// 核心：房客索取密碼
// 回傳：LINE message 物件；若房東未授權 smartlock → 回傳 null（讓 Bot 略過此訊息）
async function handleTenantPasscode(landlordId, lineUserId) {
  if (!landlordId || !lineUserId) return null

  let landlord
  try {
    landlord = await prisma.landlord.findUnique({
      where: { id: landlordId },
      select: { id: true, features: true, ttlockConfig: true, lockRooms: true, lockUsage: true },
    })
  } catch (e) { return null }

  // 功能未授權 → 略過（不回應，避免干擾其他房東）
  if (!landlordHasSmartlock(landlord)) return null

  // 房客 LINE 名稱（優先用房東備註名，其次 LINE 顯示名）
  let tenantName = ''
  try {
    const t = await findLineTenant(lineUserId, landlordId)
    if (t) tenantName = t.customName || t.name || ''
  } catch (e) {}
  const who = tenantName || '房客'

  // 找出綁定此 UID 的房間（換房時以最新生效合約為主，不發舊房）
  const matched = await matchedRoomsForUser(landlord, lineUserId)
  if (matched.length === 0) {
    return { type: 'text', text: `${who} 您好，您尚未綁定門鎖，請聯絡房東為您設定後即可自助取當日密碼。` }
  }

  const today = taipeiDateStr()
  const now = taipeiNow()
  const year = Number(today.slice(0, 4))
  const matchedKeys = matched.map(m => m.key).sort()
  const matchedSig = matchedKeys.join(',')

  const usage = parseUsage(landlord)
  const settings = lockSettingsOf(usage)
  const u = usage[lineUserId] || {}
  // 今日那筆收費的實際金額（規則事後調整時，仍顯示當時記帳的金額）
  const todayChargeAmount = () => {
    const c = (Array.isArray(u.charges) ? u.charges : []).filter(x => x && x.date === today).pop()
    return c ? (c.amount || 0) : settings.chargeAmount
  }

  // 同一天重複索取，且綁定房間沒變 → 回同一組密碼，不計次、不重複收費
  // 若房間有變（換房）→ 重新產生新房間密碼，但沿用今天的計次，不重複計費
  let reissue = false
  if (u.todayDate === today && u.todayData) {
    let entries = Array.isArray(u.todayData.entries) ? u.todayData.entries : null
    if (!entries && Array.isArray(u.todayData.lines)) { // 相容舊版快取
      entries = u.todayData.lines.map(function (l) {
        const i = String(l).indexOf('：')
        return i >= 0 ? { label: l.slice(0, i), value: l.slice(i + 1) } : { label: '', value: String(l) }
      })
    }
    const cachedSig = Array.isArray(u.todayData.roomKeys) ? u.todayData.roomKeys.slice().sort().join(',') : null
    // 密碼算式版本相符才沿用快取；算式修正後（fv 提升）今日已取過者會重算為正確碼，但沿用計次不重複收費
    const fvOk = (u.todayData.fv || 1) === KEYPAD_FORMULA_VERSION
    if (entries && entries.length && cachedSig === matchedSig && fvOk) {
      return renderPasscodeReply(who, entries, today, u.todayData.n, u.todayData.charged, settings, todayChargeAmount())
    }
    reissue = true  // 換房／快取格式不符／算式版本更新 → 重新產生，但不重複計次/收費
  }

  // 有 TTLock 房間才連線取 token（用快取加速）
  const needsTtlock = matched.some(r => r.type === 'ttlock' && Array.isArray(r.ids) && r.ids.length)
  let creds = null, token = null
  if (needsTtlock) {
    creds = parseCreds(landlord)
    if (!creds) return { type: 'text', text: '門鎖服務尚未設定完成，請聯絡房東。' }
    token = await getTokenCached(creds)
    if (!token.access_token) {
      return { type: 'text', text: '系統暫時無法連線門鎖服務，請稍後再試。' }
    }
  }

  const { startDate, endDate } = taipeiTodayWindow()
  // 攤平成 slot；TTLock 密碼平行產生以加速
  const slots = []
  for (const r of matched) {
    const roomNo = r.key.split('_').slice(1).join('_')
    const bl = buildingLabelOf(r.key)
    const label = (bl ? bl + ' ' : '') + roomNo
    if (r.type === 'keypad') {
      slots.push({ kind: 'keypad', label, roomNo })
    } else if (r.type === 'ttlock' && Array.isArray(r.ids) && r.ids.length) {
      r.ids.forEach((id, i) => {
        slots.push({ kind: 'ttlock', label: label + (r.ids.length > 1 ? `（門鎖 ${i + 1}）` : ''), id })
      })
    } else {
      slots.push({ kind: 'trad', label })
    }
  }
  let genFailed = false
  await Promise.all(slots.filter(s => s.kind === 'ttlock').map(async (s) => {
    const name = `房客密碼-${today}`
    try {
      s.pw = await generatePasscode(token.access_token, creds, s.id, startDate, endDate, name)
    } catch (e) { s.pw = null }
    if (!s.pw || !s.pw.keyboardPwd) genFailed = true
  }))
  if (genFailed) clearTokenCache(creds)  // 可能是 token 失效，下次重取
  const entries = slots.map(s => {
    if (s.kind === 'keypad') return { label: s.label, value: calcKeypadPassword(s.roomNo, now) }
    if (s.kind === 'ttlock') return (s.pw && s.pw.keyboardPwd)
      ? { label: s.label, value: s.pw.keyboardPwd + '#' }
      : { label: s.label, value: '產生失敗，請稍後再試', muted: true }
    return { label: s.label, value: '傳統鎖，無密碼', muted: true }
  })

  // 計次／計費（換房重發時沿用今天的次數，不重複計費）
  let n, charged, charges, chargedAmount
  if (reissue) {
    n = u.todayData.n
    charged = u.todayData.charged
    charges = Array.isArray(u.charges) ? u.charges.slice() : []
    chargedAmount = todayChargeAmount()
  } else {
    const issuedBase = (u.year === year) ? (u.issued || 0) : 0
    n = issuedBase + 1
    charged = settings.chargeAmount > 0 && n > settings.freeQuota
    charges = (u.year === year && Array.isArray(u.charges)) ? u.charges.slice() : []
    if (charged) charges.push({ date: today, amount: settings.chargeAmount, paid: false })
    chargedAmount = settings.chargeAmount
  }

  usage[lineUserId] = {
    name: who,
    year,
    issued: (u.year === year) ? Math.max(u.issued || 0, n) : n,
    todayDate: today,
    todayData: { entries, n, charged, roomKeys: matchedKeys, fv: KEYPAD_FORMULA_VERSION },
    charges,
  }
  try {
    await prisma.landlord.update({ where: { id: landlordId }, data: { lockUsage: JSON.stringify(usage) } })
  } catch (e) { console.error('更新門鎖用量失敗:', e.message) }

  return renderPasscodeReply(who, entries, today, n, charged, settings, chargedAmount)
}

// 組回覆訊息（Flex 卡片，風格比照租金/水電繳費提醒）
function renderPasscodeReply(who, entries, today, n, charged, settings, chargedAmount) {
  settings = settings || { freeQuota: FREE_QUOTA, chargeAmount: CHARGE_AMOUNT }
  if (chargedAmount === undefined || chargedAmount === null) chargedAmount = settings.chargeAmount
  const rows = entries.map(e => ({
    type: 'box', layout: 'baseline', margin: 'md', contents: [
      { type: 'text', text: e.label, size: 'sm', color: '#999999', flex: 4, wrap: true },
      { type: 'text', text: e.value, size: e.muted ? 'sm' : 'lg', flex: 5, weight: 'bold', wrap: true,
        color: e.muted ? '#aaaaaa' : '#6B5A9A' },
    ],
  }))
  const feeText = charged
    ? `⚠️ 本年度第 ${n} 次索取，已收取作業費 ${chargedAmount} 元並記入帳款。`
    : (settings.chargeAmount > 0
      ? `本年度第 ${n} 次（每年前 ${settings.freeQuota} 次免費，尚餘 ${Math.max(0, settings.freeQuota - n)} 次）`
      : `本年度第 ${n} 次（免費）`)
  const altPw = entries.map(e => `${e.label}：${e.value}`).join('\n')
  return {
    type: 'flex',
    altText: `🔐 門鎖密碼\n${altPw}`,
    contents: {
      type: 'bubble',
      header: {
        type: 'box', layout: 'vertical', backgroundColor: '#6B5A9A', paddingAll: '16px',
        contents: [{ type: 'text', text: '🔐 門鎖密碼', weight: 'bold', size: 'lg', color: '#ffffff' }],
      },
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm',
        contents: [
          { type: 'text', text: `${who} 您好`, weight: 'bold', size: 'md' },
          { type: 'text', text: `以下是您 ${today} 的門鎖密碼`, size: 'sm', color: '#666666', wrap: true },
          { type: 'separator', margin: 'md' },
          ...rows,
          { type: 'separator', margin: 'md' },
          { type: 'text', text: '有效至今日 23:59', size: 'xs', color: '#999999', margin: 'md' },
          { type: 'text', text: feeText, size: 'xs', color: charged ? '#C0504D' : '#aaaaaa', margin: 'sm', wrap: true },
          { type: 'text', text: KEY_REMINDER, size: 'xs', color: '#C9913A', margin: 'md', wrap: true },
        ],
      },
    },
  }
}

module.exports = {
  md5,
  taipeiDateStr,
  taipeiNow,
  taipeiTodayWindow,
  parseCreds,
  parseRooms,
  parseUsage,
  unpaidTotal,
  landlordHasSmartlock,
  getToken,
  listLocks,
  generatePasscode,
  calcKeypadPassword,
  isPasscodeRequest,
  isPasscodeConfirm,
  isSmartlockEnabled,
  syncLockRoomsFromLeases,
  repointLockLease,
  listLandlordLeases,
  handleTenantPasscodePrompt,
  handleTenantPasscode,
  BUILDINGS,
  DEFAULT_LOCK_DB,
  buildingsForLandlord,
  normalizeRoomLabelForBuilding,
  defaultLockDbFor,
  isBrokerLandlord,
  inferRoomKeyFromLockName,
  inferLockRoomsFromLiveLocks,
  buildingLabelOf,
  FREE_QUOTA,
  CHARGE_AMOUNT,
  LOCK_SETTINGS_KEY,
  lockSettingsOf,
}
