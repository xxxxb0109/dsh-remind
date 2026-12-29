/**
 * lib/skips.mjs —— 记录"用户主动跳过的那几次"
 * ============================================================================
 * 为什么需要单独记：
 *   重复事件里有两类 EXDATE，长得一样但含义完全相反：
 *     ① 调休/放假日  → 由 buildWorkdayRecurrence 自动生成，**永远不能删**
 *     ② 用户点"跳过这一次" → 临时加的，重置时要能删掉
 *   光看 ICS 分不出来，所以我们在本机记一份：uid → ['20261114T233000Z', …]
 *   只记 uid 和时间戳，不含标题，也不联网。
 *
 * 文件格式（version 1）：
 *   { "version": 1, "entries": { "<uid>": ["20261114T233000Z", …] }, "verified": { … } }
 *   verified 是本版确认由用户新增的 EXDATE 子集。早期记录的来源可能不明。
 *
 * 兼容旧格式（0.1.x 的裸 { uid: [stamps] }）：
 *   加载时先备份 `skips.json.bak-<时间戳>`，再原子升级成 version 1。
 *   旧版本可能把假日预置的 EXDATE 误记成跳过。只对这批记录保留假日保护，原记录仍存档。
 * ============================================================================
 */
import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from './config.mjs'
import { writeJsonAtomic } from './fsafe.mjs'
import { dateToZoneWall, parseIcsStamp, wallPartsInTimeBase } from './caldav.mjs'
import { parseRrule } from './rrule.mjs'

/** 当前账本格式版本；没有 version 标记的文件 = 0.1.x 的旧格式 */
export const SKIPS_VERSION = 1

/** 假日表按中国法定节假日口径（Asia/Shanghai 的日期），迁移时用它判断"这是不是假日" */
const HOLIDAY_ZONE = 'Asia/Shanghai'
const WORKDAY_CODES = ['MO', 'TU', 'WE', 'TH', 'FR']

export function skipsFile() {
  return join(stateDir(), 'skips.json')
}

function stampOf(value) {
  const stamp = String(value ?? '').trim()
  return /^\d{8}T\d{6}Z$/.test(stamp) ? stamp : ''
}

/** 把任意来源的对象规范成 { uid: [stamp…] }（去重、升序、丢掉坏值） */
function normalizeEntries(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = []
  for (const [key, list] of Object.entries(raw)) {
    const uid = String(key ?? '').trim()
    if (!uid || !Array.isArray(list)) continue
    const stamps = [...new Set(list.map(stampOf).filter(Boolean))].sort()
    if (stamps.length) out.push([uid, stamps])
  }
  return Object.fromEntries(out)
}

function isV1Store(raw) {
  return Boolean(raw)
    && raw.version === SKIPS_VERSION
    && raw.entries
    && typeof raw.entries === 'object'
    && !Array.isArray(raw.entries)
}

/**
 * 原子写回账本（version 1）。
 * 所有写入都走这里，保证磁盘上永远是规范格式；写不进去也不影响功能。
 * @param {Record<string, string[]>} entries
 */
function saveSkips(entries, verified = {}) {
  try {
    const store = { version: SKIPS_VERSION, entries: normalizeEntries(entries) }
    const proven = normalizeEntries(verified)
    if (Object.keys(proven).length) store.verified = proven
    writeJsonAtomic(skipsFile(), store)
    return true
  } catch {
    return false
  }
}

/**
 * 读账本，顺带做旧格式迁移。
 * - 旧格式：先备份 `skips.json.bak-<时间戳>`，成功备份后才升级写入新格式（可回滚）。
 * - 坏 JSON：当空账本（不覆盖原文件，留给人工排查），不影响主流程。
 * @returns {{entries: Record<string, string[]>, verified?: Record<string, string[]>, migrated: boolean,
 *            backupPath: string|null, corrupted: boolean}}
 */
export function readSkipsStore() {
  const file = skipsFile()
  if (!existsSync(file)) return { entries: {}, migrated: false, backupPath: null, corrupted: false }
  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    // 文件坏了：这次当作没有跳过记录，但不要覆盖它（万一用户想找回）
    return { entries: {}, migrated: false, backupPath: null, corrupted: true }
  }
  if (isV1Store(raw)) {
    return {
      entries: normalizeEntries(raw.entries), verified: normalizeEntries(raw.verified),
      migrated: false, backupPath: null, corrupted: false,
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { entries: {}, migrated: false, backupPath: null, corrupted: false }
  }
  // 旧格式：裸 { uid: [stamps] }（0.1.x）
  const entries = normalizeEntries(raw)
  const backupPath = `${file}.bak-${Date.now()}`
  try {
    copyFileSync(file, backupPath)
  } catch {
    // 备份失败就不升级：宁可继续用旧格式，也不能在没备份的情况下改写
    return { entries, migrated: false, backupPath: null, corrupted: false }
  }
  const migrated = saveSkips(entries)
  return { entries, migrated, backupPath, corrupted: false }
}

/** 读全部记录；文件坏了就当空（跳过记录丢了顶多重置不彻底，不影响提醒本身） */
export function loadSkips() {
  return readSkipsStore().entries
}

/** 某条事件跳过了哪几次（UTC 时间戳数组） */
export function getSkips(uid) {
  const list = loadSkips()[String(uid ?? '')]
  return Array.isArray(list) ? list : []
}

/** 记一次跳过 */
export function addSkip(uid, stamp) {
  const key = String(uid ?? '').trim()
  const value = stampOf(stamp)
  if (!key || !value) return false
  const { entries, verified = {} } = readSkipsStore()
  const prior = Object.hasOwn(entries, key) ? entries[key] : []
  const proven = Object.hasOwn(verified, key) ? verified[key] : []
  return saveSkips({ ...entries, [key]: [...prior, value] }, { ...verified, [key]: [...proven, value] })
}

/**
 * 记一次"用户跳过"，但只在这次是**真正新加的 EXDATE** 时才登记。
 * ----------------------------------------------------------------------------
 * 为什么要这个判断：EXDATE 有两种，长得一样但来路完全相反——
 *   · 假日/调休预置的（早就写在 ICS 里，恢复时绝不能删）
 *   · 用户点"跳过"加的（恢复时要能删）
 * 如果账本把"本来就在的 EXDATE"也记成用户跳过，恢复时就会把法定假日一起撤销。
 * 所以调用方要把"当前事件已有的 EXDATE 时间戳"传进来，已存在的就不记账。
 * @param {string} uid 事件 uid
 * @param {string} stamp 本次要加的 EXDATE 时间戳（ICS 的 UTC 写法）
 * @param {Iterable<string>} existingStamps 事件当前已有的 EXDATE 时间戳
 * @returns {boolean} true = 确实是新加的、已登记；false = 原本就是 EXDATE，没记账
 */
export function addSkipIfNew(uid, stamp, existingStamps = []) {
  const key = String(uid ?? '')
  const value = String(stamp ?? '')
  if (!key || !value) return false
  const existing = new Set([...existingStamps].map((s) => String(s)))
  if (existing.has(value)) return false
  return addSkip(key, value)
}

/** 可只清理本次恢复时读到的记录，保留其他请求期间登记的新跳过。 */
export function clearSkips(uid, { only } = {}) {
  const key = String(uid ?? '')
  const { entries, verified = {} } = readSkipsStore()
  if (!Object.hasOwn(entries, key)) return []
  const selected = new Set(only ?? entries[key])
  const cleared = entries[key].filter((stamp) => selected.has(stamp))
  if (cleared.length) {
    entries[key] = entries[key].filter((stamp) => !selected.has(stamp))
    if (Object.hasOwn(verified, key)) verified[key] = verified[key].filter((stamp) => !selected.has(stamp))
    if (!saveSkips(entries, verified)) return []
  }
  return cleared
}

/** 某个时间戳是否被标记为跳过 */
export function isSkipped(uid, stamp) {
  return getSkips(uid).includes(String(stamp ?? ''))
}

/** RRULE 是不是"每周一~五"的工作日系列（插件生成的工作日提醒长这样） */
export function isWorkdaySeries(rruleText) {
  const text = String(rruleText ?? '').trim()
  if (!text) return false
  const rule = parseRrule(text)
  if (String(rule.freq ?? '').toUpperCase() !== 'WEEKLY') return false
  const days = Array.isArray(rule.byday) ? rule.byday : []
  return days.length === 5 && WORKDAY_CODES.every((d) => days.includes(d))
}

function isoDay(wall) {
  if (!wall) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${wall.year}-${pad(wall.month)}-${pad(wall.day)}`
}

/**
 * 识别旧账本中可能属于假日预置的 EXDATE，供恢复时跳过这些条目。
 * ----------------------------------------------------------------------------
 * 判定条件：
 *   ① 事件是工作日系列（RRULE = 每周一~五）；
 *   ② 对照旧版节假日口径及事件时间基准，有一个日期落在 off 表里。
 * 只返回内存中的判断，不写本机或远端。
 *
 * @param {Array<object>} rows listEvents 返回的行（需要 uid / rrule）
 * @param {{entries?: Record<string,string[]>, offDates?: Iterable<string>, timeZone?: string}} [options]
 * @returns {{entries: Record<string,string[]>, removed: Array<{uid:string, stamp:string, date:string}>}}
 */
export function sanitizeSkips(rows, { entries, offDates = [], timeZone = HOLIDAY_ZONE } = {}) {
  const source = entries && typeof entries === 'object' ? entries : loadSkips()
  const off = new Set([...offDates].map((d) => String(d)).filter(Boolean))
  const workdayRows = new Map(
    (Array.isArray(rows) ? rows : [])
      .filter((row) => isWorkdaySeries(row?.rrule))
      .map((row) => [String(row?.uid ?? ''), row]),
  )
  const cleaned = []
  const removed = []
  for (const [uid, list] of Object.entries(source)) {
    const stamps = Array.isArray(list) ? list : []
    const kept = []
    const row = workdayRows.get(uid)
    for (const stamp of stamps) {
      const value = String(stamp ?? '')
      if (!value) continue
      if (row) {
        const at = parseIcsStamp(value)
        const originalDay = at && isoDay(dateToZoneWall(at, timeZone))
        const eventDay = at && row.timeBasis && isoDay(wallPartsInTimeBase(at, row.timeBasis))
        const date = [originalDay, eventDay].find((day) => off.has(day))
        if (date) {
          removed.push({ uid, stamp: value, date })
          continue
        }
      }
      kept.push(value)
    }
    if (kept.length) cleaned.push([uid, [...new Set(kept)].sort()])
  }
  return { entries: Object.fromEntries(cleaned), removed }
}
