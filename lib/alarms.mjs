/**
 * lib/alarms.mjs —— 「完成时把原闹铃存起来，取消完成时原样插回」
 * ============================================================================
 * 为什么需要：标记完成要摘掉 VALARM（不然勾了还在响），但取消完成时如果只补一条
 * 「到点提醒」，用户原来设的「提前 10 分钟」「提前 1 天」就永久丢了 —— 这是完成态
 * 不可逆。所以要先把原 VALARM 块原样记在本机，恢复时按原顺序插回去。
 *
 * 存储：`$DSH_HOME/dsh-icloud-remind/alarms.json`（跟 skips.json 同一个目录）
 *   {
 *     "version": 1,
 *     "entries": {
 *       "<uid>": { "title": "开会", "wasDone": false, "savedAt": "…", "alarms": [["BEGIN:VALARM", …]] }
 *     }
 *   }
 * 用逻辑行数组而不是一整段文本：恢复时要按行插进 VEVENT，数组天然不会被折行切坏。
 *
 * 可靠性原则：这是"锦上添花"的账本 —— 读坏、写不进去、条目超限都**不能影响**
 * 完成/恢复本身，所以所有函数自己吞异常，只返回 boolean / null。
 * ============================================================================
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { stateDir } from './config.mjs'
import { writeJsonAtomic } from './fsafe.mjs'

/** 账本最多记多少条事件（超了按 savedAt 丢最旧的；防止长期使用后文件无限膨胀） */
export const MAX_ALARM_ENTRIES = 500
/** 账本文件体积上限（字节）；单条事件闹铃再多也远小于这个数 */
const MAX_LEDGER_BYTES = 256 * 1024
/** 单条事件最多记多少个 VALARM 块（Apple 界面最多也就几条） */
const MAX_BLOCKS_PER_EVENT = 20
/** 单个 VALARM 块（展开后的字符数）上限，防止异常数据把文件撑爆 */
const MAX_BLOCK_CHARS = 4096

export function alarmsFile() {
  return join(stateDir(), 'alarms.json')
}

function emptyLedger() {
  return { version: 1, entries: {} }
}

/** 把 ICS 展开成逻辑行（续行以一个空格/Tab 开头；和 caldav.mjs 里的规则一致） */
function unfoldIcs(ics) {
  const text = String(ics ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const logical = []
  for (const line of text.split('\n')) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && logical.length) {
      logical[logical.length - 1] += line.slice(1)
    } else {
      logical.push(line)
    }
  }
  return logical
}

/** ICS TEXT 值 → 原文（只处理我们需要的转义，与 caldav.mjs 保持一致） */
function icsTextValue(raw) {
  return String(raw ?? '').replace(/\\([\\,;nN])/g, (_m, c) => (/[nN]/.test(c) ? '\n' : c))
}

/**
 * 取出 VEVENT 里的全部 VALARM 块（展开后的逻辑行，按出现顺序）。
 * 只认完整闭合的块；没闭合的半个块直接丢掉（宁可少存，不能把坏数据插回去）。
 * @returns {string[][]}
 */
export function extractAlarmBlocks(ics) {
  const logical = unfoldIcs(ics)
  const blocks = []
  let current = null
  for (const line of logical) {
    if (/^BEGIN:VALARM/i.test(line)) {
      current = [line.trimEnd()]
      continue
    }
    if (!current) continue
    current.push(line.trimEnd())
    if (/^END:VALARM/i.test(line)) {
      blocks.push(current)
      current = null
    }
  }
  return blocks.slice(0, MAX_BLOCKS_PER_EVENT).filter((block) => {
    const text = block.join('\r\n')
    return text.length > 0 && text.length <= MAX_BLOCK_CHARS
  })
}

/** 从 ICS 里取 UID（只找 VEVENT 内的，VTIMEZONE 里没有 UID） */
export function eventUidOfIcs(ics) {
  const logical = unfoldIcs(ics)
  const begin = logical.findIndex((line) => /^BEGIN:VEVENT/i.test(line))
  if (begin < 0) return ''
  const end = logical.findIndex((line, i) => i > begin && /^END:VEVENT/i.test(line))
  for (let i = begin + 1; i < (end < 0 ? logical.length : end); i += 1) {
    const m = /^UID:(.*)$/i.exec(logical[i])
    if (m) return icsTextValue(m[1].trim())
  }
  return ''
}

/** 从 ICS 里取原始 SUMMARY（账本里留个标题，方便人看） */
export function eventSummaryOfIcs(ics) {
  const logical = unfoldIcs(ics)
  const begin = logical.findIndex((line) => /^BEGIN:VEVENT/i.test(line))
  if (begin < 0) return ''
  const end = logical.findIndex((line, i) => i > begin && /^END:VEVENT/i.test(line))
  for (let i = begin + 1; i < (end < 0 ? logical.length : end); i += 1) {
    const m = /^SUMMARY:(.*)$/i.exec(logical[i])
    if (m) return icsTextValue(m[1])
  }
  return ''
}

/**
 * 读账本。文件不存在 / 坏 JSON / 结构不对 → 返回空账本（绝不抛）。
 */
export function loadAlarmLedger(file = alarmsFile()) {
  if (!existsSync(file)) return emptyLedger()
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) return emptyLedger()
    const raw = data.entries
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyLedger()
    const entries = {}
    for (const [uid, value] of Object.entries(raw)) {
      if (!uid || !value || typeof value !== 'object') continue
      if (!Array.isArray(value.alarms)) continue
      entries[uid] = value
    }
    return { version: 1, entries }
  } catch {
    return emptyLedger()
  }
}

/** 账本写盘（原子写；失败返回 false，不影响调用方） */
function saveLedger(ledger, file = alarmsFile()) {
  try {
    writeJsonAtomic(file, ledger)
    return true
  } catch {
    return false
  }
}

/** 把一条条目的 alarms 规整成"逻辑行数组"，坏块丢掉 */
function normalizeBlocks(rawBlocks) {
  const blocks = []
  for (const raw of Array.isArray(rawBlocks) ? rawBlocks : []) {
    let lines = []
    if (Array.isArray(raw)) lines = raw.map((line) => String(line).trimEnd())
    else if (typeof raw === 'string') lines = raw.split(/\r\n|\n|\r/).map((line) => line.trimEnd())
    if (lines.length < 2) continue
    if (!/^BEGIN:VALARM/i.test(lines[0]) || !/^END:VALARM/i.test(lines[lines.length - 1])) continue
    const block = lines.filter((line) => line.length > 0)
    const text = block.join('\r\n')
    if (!text || text.length > MAX_BLOCK_CHARS) continue
    blocks.push(block)
    if (blocks.length >= MAX_BLOCKS_PER_EVENT) break
  }
  return blocks
}

/** 按 savedAt 丢最旧的条目，直到满足条目数与体积上限 */
function pruneLedger(ledger) {
  const keys = Object.keys(ledger.entries)
  const oldestFirst = keys.sort((a, b) => {
    const ta = Date.parse(ledger.entries[a]?.savedAt ?? '') || 0
    const tb = Date.parse(ledger.entries[b]?.savedAt ?? '') || 0
    return ta - tb
  })
  while (Object.keys(ledger.entries).length > MAX_ALARM_ENTRIES) {
    const victim = oldestFirst.shift()
    if (victim === undefined) break
    delete ledger.entries[victim]
  }
  // 体积兜底：条目都合法时几乎不会触发；真触发了就继续丢最旧的
  while (Object.keys(ledger.entries).length > 1) {
    let text
    try {
      text = JSON.stringify(ledger)
    } catch {
      return
    }
    if (text.length <= MAX_LEDGER_BYTES) return
    const victim = oldestFirst.shift()
    if (victim === undefined) return
    delete ledger.entries[victim]
  }
}

/**
 * 完成时：把原闹铃记进账本。
 * 只在真的取到 VALARM 块时写；没有闹铃（或本来就已经完成过）不覆盖之前记下的内容。
 * @param {string} uid
 * @param {{alarms:Array<string[]|string>, title?:string, wasDone?:boolean}} record
 * @param {string} [file]
 * @returns {boolean} 是否写成功（失败不影响主流程）
 */
export function saveOriginalAlarms(uid, record, file = alarmsFile()) {
  const key = String(uid ?? '').trim()
  if (!key) return false
  const blocks = normalizeBlocks(record?.alarms)
  if (!blocks.length) return false
  const ledger = loadAlarmLedger(file)
  ledger.entries[key] = {
    title: String(record?.title ?? '').slice(0, 200),
    wasDone: Boolean(record?.wasDone),
    savedAt: new Date().toISOString(),
    alarms: blocks,
  }
  pruneLedger(ledger)
  return saveLedger(ledger, file)
}

/**
 * 取消完成前：看看这条事件有没有存过原闹铃（**不删** —— PUT 成功后才删，
 * 否则一次网络失败就把原闹铃弄丢了）。
 * @returns {string[][]|null} 逻辑行数组；没有则 null
 */
export function peekOriginalAlarms(uid, file = alarmsFile()) {
  const key = String(uid ?? '').trim()
  if (!key) return null
  const entry = loadAlarmLedger(file).entries[key]
  if (!entry) return null
  const blocks = normalizeBlocks(entry.alarms)
  return blocks.length ? blocks : null
}

/** 恢复成功后才清账本条目；失败时保留，下次重试还能用 */
export function forgetOriginalAlarms(uid, file = alarmsFile()) {
  const key = String(uid ?? '').trim()
  if (!key) return false
  const ledger = loadAlarmLedger(file)
  if (!(key in ledger.entries)) return false
  delete ledger.entries[key]
  return saveLedger(ledger, file)
}
