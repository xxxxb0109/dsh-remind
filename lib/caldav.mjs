/**
 * lib/caldav.mjs —— iCloud CalDAV 客户端（零依赖，只用 Node 内置 fetch）
 * ============================================================================
 * 已验证的协议事实：
 *   · 中国区账号入口 caldav.icloud.com.cn，会跳到 pNNN-caldav.icloud.com.cn 分片
 *   · 无凭证 PROPFIND -> 401；凭证无效 -> 403；正确 -> 207
 *   · 写事件必须 Content-Type: text/calendar，用 XML 会被回 501
 *   · 提醒事项(VTODO) 在 iOS 13 后已脱离 CalDAV：写入成功但手机看不到，所以只写日历事件
 *   · 日历 URI 末尾如果多一个斜杠（home//xxx.ics）Apple 会回 403 —— 见 eventUrl 的注释
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import { requestSignal, requireActive } from './lifetime.mjs'
import { readFileSync } from 'node:fs'

import {
  eventSummaryOfIcs, eventUidOfIcs, extractAlarmBlocks,
  forgetOriginalAlarms, peekOriginalAlarms, saveOriginalAlarms,
} from './alarms.mjs'

/** 单次网络请求的超时（毫秒）。没有它，一次网络抽风就能把整个对话卡死 */
const REQUEST_TIMEOUT_MS = 20_000
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const PLUGIN_PRODID = 'PRODID:-//DeepSeek Harness//iCloud Remind//CN'
const PLUGIN_UID = /^dsh-(?:[a-f0-9]{16}|[a-z0-9]{7,10}-[a-z0-9]{6})$/

/** 中国区在前；两个都试，谁先连上算谁 */
export const DEFAULT_HOSTS = ['caldav.icloud.com.cn', 'caldav.icloud.com']

export const DEFAULT_EVENT_MINUTES = 15

/** 需要自己跟的重定向状态码。事件操作**不跟**（可能被引到相邻集合），连接发现才跟。 */
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])
const REDIRECT_REASON = '日历服务器返回了重定向，请刷新后重试'

/**
 * 412 Precondition Failed 的统一说法。
 * 含义是：我们手里的 ETag 已经过期 —— 这条事件在我们读它之后被别处改过（iPhone/网页/另一个工具）。
 * 保留用户所选的版本；冲突后请用户刷新重新选择。
 */
const CONFLICT_REASON = '这条提醒在别处改过，请刷新后再操作'

function conflict() {
  return { ok: false, status: 412, conflict: true, reason: CONFLICT_REASON }
}

function missingEtag() {
  return { ok: false, status: 428, reason: '日历服务器未提供可验证的事件版本，请刷新后再操作' }
}

export function isStrongEtag(etag) {
  return typeof etag === 'string' && /^"[!\x23-\x7e\x80-\xff]*"$/.test(etag)
}

function mutationOptions(input) {
  return typeof input === 'string' ? { etag: input } : (input ?? {})
}

/**
 * uid 只允许这些字符。
 * 为什么必须校验：uid 会被拼进 URL 路径，客户端传 `../../xxx` 能跳出日历目录，
 * 摸到别的日历资源上。虽然接口只对回环+同源开放，但这层防护不能省。
 */
const SAFE_UID = /^[A-Za-z0-9._-]{1,120}$/

export function isSafeUid(uid) {
  return SAFE_UID.test(String(uid ?? ''))
}

/**
 * 只许连 Apple 的 CalDAV 入口和它的分片主机。
 * 为什么必须白名单：发现结果、重定向、磁盘缓存都可能被换成外域地址，
 * 而我们的请求头里带着 Basic 凭据和完整 ICS —— 交出去就是事故。
 * 形如 caldav.icloud.com / caldav.icloud.com.cn / p45-caldav.icloud.com.cn
 */
const ALLOWED_HOST = /^(?:p\d{2,4}-)?caldav\.icloud\.com(?:\.cn)?$/

function safeDecodePath(pathname) {
  try {
    return decodeURIComponent(pathname)
  } catch {
    throw new Error('资源地址的 URL 编码不合法')
  }
}

/**
 * 发请求前的统一门禁：https、443、无 userinfo、主机在白名单里。
 * 发现响应、每一跳重定向、缓存 seed 都要过这里，一处都不能漏。
 */
export function assertAppleUrl(raw) {
  let url
  try {
    url = new URL(String(raw))
  } catch {
    throw new Error('请求地址不是合法 URL')
  }
  if (url.username || url.password) throw new Error('请求地址不许带用户信息')
  if (url.protocol !== 'https:') throw new Error(`只允许 HTTPS，拒绝了 ${url.protocol}`)
  if (url.port && url.port !== '443') throw new Error(`只允许 443 端口，拒绝了 ${url.port}`)
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (!ALLOWED_HOST.test(host)) throw new Error(`不是 Apple 的日历主机，拒绝了 ${url.hostname}`)
  return url
}

/**
 * 缓存里的日历集合地址是否真的落在账号的日历根目录下。
 * 磁盘缓存可以被改写，不能拿它当信任源 —— 不然一次篡改就能让写入落到「个人」日历。
 */
export function isWithinHome(homeHref, href) {
  try {
    const home = assertAppleUrl(homeHref)
    const candidate = assertAppleUrl(new URL(String(href), home).href)
    if (candidate.origin !== home.origin) return false
    const scope = safeDecodePath(home.pathname.endsWith('/') ? home.pathname : `${home.pathname}/`)
    const path = safeDecodePath(candidate.pathname)
    return path.startsWith(scope) && path.length > scope.length
  } catch {
    return false
  }
}

/**
 * 把一个「资源地址」（REPORT 返回的 href）落到绑定的日历集合里。
 * 这是路径穿越的正面修法：不再用 UID 拼路径，而是用服务器自己给的地址，
 * 并且验证它规范化后确实在集合内、还是同一个主机、还是 .ics。
 * UID 从此只是数据，不再参与任何 URL 构造。
 */
export function resolveResourceHref(collectionHref, itemHref) {
  if (typeof itemHref !== 'string' || !itemHref.trim()) throw new Error('缺少资源地址')
  const base = assertAppleUrl(collectionHref)
  const raw = itemHref.trim()
  if (/[?#]/.test(raw)) throw new Error('资源地址不许带查询串或锚点')
  let resolved
  try {
    resolved = new URL(raw, base)
  } catch {
    throw new Error('资源地址不合法')
  }
  assertAppleUrl(resolved)
  if (resolved.origin !== base.origin) throw new Error('资源主机与绑定的账号入口不一致')
  const decoded = safeDecodePath(resolved.pathname)
  const segments = decoded.split('/')
  if (segments.some((seg) => seg === '.' || seg === '..')) throw new Error('资源地址含越界的点段')
  if (segments.some((seg) => seg.includes('\\') || seg.includes('\u0000'))) throw new Error('资源地址含非法字符')
  if (!/\.ics$/i.test(decoded)) throw new Error('资源不是 .ics 文件')
  const scope = safeDecodePath(base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`)
  if (!decoded.startsWith(scope) || decoded.length <= scope.length) {
    throw new Error('资源不在绑定的日历集合里')
  }
  return resolved.href
}

/** 把 Date 格式化成本地时间字符串。面板和消息统一用这一种格式，避免各写各的 */
export function formatLocal(date) {
  const d = new Date(date)
  const options = {
    hour12: false, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
  }
  // 秒不是 0 才显示：绝大多数提醒是整分，多一个「:00」只是噪音；
  // 但 DTSTART 带秒时（09:00:45），显示成 09:00 会让人以为写到了整点。
  if (d.getSeconds() !== 0) options.second = '2-digit'
  return d.toLocaleString('zh-CN', options)
}

// --------------------------------------------------------------------------- //
// 时间基准：UTC-Z / TZID / 浮动时间（0.1.3 H1）
// ============================================================================
// 为什么必须有三种：
//   · 一次性事件写 UTC-Z：时刻唯一，谁看都不会错。
//   · **重复事件不能写 UTC-Z**：RRULE 的 BYDAY/BYMONTHDAY 是按 DTSTART 的
//     **时间基准**解释的。写 Z 时 BYDAY 按 UTC 星期算，北京周二 07:30
//     （= 周一 23:30Z）会被 Apple 排成"周二~周六"——周六多、周一漏。
//     本地预览对、手机错日就是这么来的（审查 0.1.3 H1）。
//   · 所以重复事件要让规则落在"本地墙钟"上：全年固定偏移的时区写 TZID + 最小
//     VTIMEZONE；有夏令时的时区写浮动时间（无 Z 无 TZID，BYDAY 天然按墙钟解释，
//     切换夏令时也不会错一小时）。
//
// 真机证据（Lead 2026-11-14 用真实 iCloud 账号 写→读→删 验证）：
//   · TZID 路线：`DTSTART;TZID=Asia/Shanghai:20261117T073000` + 最小 VTIMEZONE
//     （TZOFFSETFROM/TO +0800）+ `EXDATE;TZID=Asia/Shanghai:...` + RRULE
//     → Apple 201 接受，读回**原样保留** TZID / EXDATE;TZID / VTIMEZONE
//     （它会把 VTIMEZONE 补成完整历史规则，体积变正常，不是问题），并且会
//     **重排 RRULE 参数顺序**（FREQ=WEEKLY;WKST=MO;BYDAY=...）——解析不能依赖顺序。
//   · 浮动路线：`DTSTART:20261117T073000`（无 Z 无 TZID）→ Apple 接受，读回也保持浮动。
//
// 读取侧三种都要认（parseIcsStamp），否则回读/跳过/完成会把时刻算错一天。
// --------------------------------------------------------------------------- //
const MINUTE_MS = 60_000
const pad2 = (n) => String(n).padStart(2, '0')

/** 本机时区的墙钟组件。导出给 rrule.mjs 的行时间基准 API 用（同一套换算，不各写一份） */
export function localWallParts(date) {
  const d = new Date(date)
  return {
    year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(),
    hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds(),
  }
}

/** 墙钟组件 → ICS 值（无 Z；ICS 时间戳没有毫秒） */
export function icsWallStamp(wall) {
  return `${wall.year}${pad2(wall.month)}${pad2(wall.day)}T`
    + `${pad2(wall.hour)}${pad2(wall.minute)}${pad2(wall.second)}`
}

/** '20261117T073000' / '20261117T073000Z' → { year,..., utc }；认不出返回 null */
export function parseIcsWallValue(value) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/i.exec(String(value ?? '').trim())
  if (!m) return null
  return {
    year: Number(m[1]), month: Number(m[2]), day: Number(m[3]),
    hour: Number(m[4]), minute: Number(m[5]), second: Number(m[6]),
    utc: m[7].toUpperCase() === 'Z',
  }
}

// --------------------------------------------------------------------------- //
// TZID 解析缓存（0.2 C）
// ============================================================================
// 实测量级：new Intl.DateTimeFormat(…, {timeZone}) ≈ 55µs，而 formatToParts 只要 ≈ 4µs。
// 展开 100 条 TZID 系列会做上千次"墙钟 ↔ 时刻"换算，九成以上时间花在**重复构造
// formatter** 上（0.1.5 实测 100 条约 163ms）。这里做两层缓存：
//   ① 按 TZID 缓存 formatter（Map）—— 构造一次，之后只 formatToParts。
//   ② 对「全年固定偏移」的时区（Asia/Shanghai 这种）缓存偏移本身，连 formatToParts 都省掉；
//      对前一年到后两年按月取样，当年的查询复用结果。
// 缓存有上限：TZID 来自服务器数据，不能让 Map 无界增长。
// --------------------------------------------------------------------------- //
const TZ_FORMAT_CACHE_MAX = 64
const tzFormatters = new Map()
const tzInvalid = new Set()
/** tzid -> { offset:number|null, lo:number, hi:number }；offset=null 表示"确认非固定偏移" */
const tzFixed = new Map()

function zoneFormatter(tzid) {
  const name = String(tzid ?? '').trim()
  if (!name) return null
  const hit = tzFormatters.get(name)
  if (hit) return hit
  if (tzInvalid.has(name)) return null
  let fmt
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: name, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
  } catch {
    if (tzInvalid.size >= TZ_FORMAT_CACHE_MAX) tzInvalid.clear()
    tzInvalid.add(name)
    return null
  }
  if (tzFormatters.size >= TZ_FORMAT_CACHE_MAX) tzFormatters.clear()
  tzFormatters.set(name, fmt)
  return fmt
}

/** 某时刻在某时区的墙钟组件；时区认不出 / 运行时没 ICU 返回 null */
function zonePartsAt(tzid, date) {
  const fmt = zoneFormatter(tzid)
  if (!fmt) return null
  try {
    const parts = {}
    for (const p of fmt.formatToParts(date)) parts[p.type] = p.value
    return parts
  } catch {
    return null
  }
}

function wallMsOfParts(parts) {
  // en-US + hour12:false 在半夜可能给出 '24'，取模回 0
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
    Number(parts.hour) % 24, Number(parts.minute), Number(parts.second))
}

/**
 * 这个 TZID 在 date 附近是否全年固定偏移。
 * @returns {number|null} 固定偏移（分钟）；非固定 / 认不出返回 null
 */
export function fixedOffsetNear(tzid, date) {
  const name = String(tzid ?? '').trim()
  if (!name) return null
  const ts = date.getTime()
  if (!Number.isFinite(ts)) return null
  const cached = tzFixed.get(name)
  if (cached && ts >= cached.lo && ts < cached.hi) return cached.offset
  const year = date.getUTCFullYear()
  const samples = [Math.floor(ts / 1000) * 1000]
  for (let month = -12; month < 36; month += 1) {
    samples.push(Date.UTC(year, month, 15, 12, 0, 0))
  }
  let offset = null
  for (const sample of samples) {
    const parts = zonePartsAt(name, new Date(sample))
    if (!parts) return null
    const value = Math.round((wallMsOfParts(parts) - sample) / MINUTE_MS)
    if (offset === null) offset = value
    else if (offset !== value) {
      offset = null
      break
    }
  }
  if (tzFixed.size >= TZ_FORMAT_CACHE_MAX) tzFixed.clear()
  tzFixed.set(name, { offset, lo: Date.UTC(year, 0, 1), hi: Date.UTC(year + 1, 0, 1) })
  return offset
}

/** IANA 时区在某一时刻的偏移（分钟，东正西负）。时区名不认识 / 运行时没 ICU 时返回 null */
export function tzOffsetMinutes(tzid, date) {
  const name = String(tzid ?? '').trim()
  if (!name) return null
  const at = date instanceof Date ? date : new Date(date)
  if (Number.isNaN(at.getTime())) return null
  const fixed = fixedOffsetNear(name, at)
  if (fixed !== null) return fixed
  const parts = zonePartsAt(name, at)
  if (!parts) return null
  return Math.round((wallMsOfParts(parts) - Math.floor(at.getTime() / 1000) * 1000) / MINUTE_MS)
}

/** 某时区的墙钟 → 时刻（夏令时切换附近迭代收敛；时区认不出返回 null） */
export function zonedWallToDate(tzid, wall) {
  const wallMs = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
  // 固定偏移的时区（绝大多数提醒都写 Asia/Shanghai）不用迭代，一次减法到位
  const fixed = fixedOffsetNear(tzid, new Date(wallMs))
  if (fixed !== null) return new Date(wallMs - fixed * MINUTE_MS)
  let ts = wallMs
  for (let i = 0; i < 4; i += 1) {
    const offset = tzOffsetMinutes(tzid, new Date(ts))
    if (offset === null) return null
    const next = wallMs - offset * MINUTE_MS
    if (next === ts) return new Date(ts)
    ts = next
  }
  return new Date(ts)
}

/** 时刻 → 某时区的墙钟组件（时区认不出就退回本机墙钟） */
export function dateToZoneWall(date, tzid) {
  const d = date instanceof Date ? date : new Date(date)
  const fixed = fixedOffsetNear(tzid, d)
  if (fixed !== null) {
    const shifted = new Date(d.getTime() + fixed * MINUTE_MS)
    return {
      year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(), minute: shifted.getUTCMinutes(), second: shifted.getUTCSeconds(),
    }
  }
  const parts = zonePartsAt(tzid, d)
  if (parts) {
    return {
      year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
      hour: Number(parts.hour) % 24, minute: Number(parts.minute), second: Number(parts.second),
    }
  }
  return localWallParts(d)
}

/** 读取 DTSTART 与重复规则共用的墙钟日期及时间。 */
export function wallPartsInTimeBase(date, base) {
  if (!base || base.mode === 'floating') return localWallParts(date)
  if (base.mode === 'tzid') return dateToZoneWall(date, base.tzid)
  const utc = new Date(date)
  return {
    year: utc.getUTCFullYear(), month: utc.getUTCMonth() + 1, day: utc.getUTCDate(),
    hour: utc.getUTCHours(), minute: utc.getUTCMinutes(), second: utc.getUTCSeconds(),
  }
}

/** '+0800' / '-0500' → 分钟 */
function parseIcsUtcOffset(text) {
  const m = /^([+-])(\d{2})(\d{2})$/.exec(String(text ?? '').trim())
  if (!m) return null
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]))
}

/** 分钟 → '+0800' */
function toIcsUtcOffsetText(minutes) {
  const sign = minutes < 0 ? '-' : '+'
  const abs = Math.abs(Math.round(minutes))
  return `${sign}${pad2(Math.floor(abs / 60))}${pad2(abs % 60)}`
}

/**
 * 把一行 ICS 属性拆成 { name, params, value }。
 * 只处理我们需要的形态（`DTSTART;TZID=Asia/Shanghai:20261117T073000`），
 * 不实现完整 RFC 的参数转义 —— 多一个活动部件就多一个会坏的地方。
 */
function parsePropertyLine(line) {
  const text = String(line ?? '')
  const colon = text.indexOf(':')
  if (colon < 0) return null
  const head = text.slice(0, colon)
  const [rawName, ...rawParams] = head.split(';')
  const params = {}
  for (const part of rawParams) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    params[part.slice(0, eq).trim().toUpperCase()] = part.slice(eq + 1).replace(/^"|"$/g, '').trim()
  }
  return { name: rawName.trim().toUpperCase(), params, value: text.slice(colon + 1) }
}

/**
 * 从 ICS 文本里找 VTIMEZONE 的 TZID → 兜底偏移（分钟）。
 * Apple 读回时会把 VTIMEZONE 补成完整历史规则（多年 STANDARD/DAYLIGHT + RRULE），
 * 全量解析不值当：能靠 Intl 认出的 IANA 时区名优先走 Intl，这里只取每块第一个
 * TZOFFSETTO 给认不出的自定义 TZID 兜底。
 */
function parseVtimezoneOffsets(ics) {
  const map = new Map()
  let tzid = null
  let offset = null
  let inTz = false
  for (const line of unfoldIcs(ics)) {
    if (/^BEGIN:VTIMEZONE/i.test(line)) { inTz = true; tzid = null; offset = null; continue }
    if (!inTz) continue
    if (/^END:VTIMEZONE/i.test(line)) {
      if (tzid && offset !== null && !map.has(tzid)) map.set(tzid, offset)
      inTz = false
      continue
    }
    const prop = parsePropertyLine(line)
    if (!prop) continue
    if (prop.name === 'TZID') tzid = prop.value.trim()
    else if (prop.name === 'TZOFFSETTO' && offset === null) offset = parseIcsUtcOffset(prop.value)
  }
  return map
}

/**
 * ICS 时间值 → Date。0.1.3 H1 起支持三种（读取侧必须与写入侧对齐）：
 *   `20261117T073000Z`                  UTC
 *   `20261117T073000` + {tzid}           TZID 时间（按该时区换算；可再给 offsetMinutes 兜底）
 *   `20261117T073000`（无 Z 无上下文）    浮动时间 → 按本机本地时区解释
 * 也接受整行属性（`DTSTART;TZID=...:...`），参数里的 TZID 会自动用上。
 * @param {string} stamp
 * @param {{tzid?:string, offsetMinutes?:number}} [context]
 */
export function parseIcsStamp(stamp, context = {}) {
  const raw = String(stamp ?? '').trim()
  const asLine = raw.includes(':') && raw.includes(';') ? parsePropertyLine(raw) : null
  const wall = parseIcsWallValue(asLine ? asLine.value : raw)
  if (!wall) return null
  const wallMs = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
  if (wall.utc) return new Date(wallMs)

  const tzid = String(asLine?.params?.TZID ?? context?.tzid ?? '').trim()
  const explicitOffset = Number.isFinite(context?.offsetMinutes) ? context.offsetMinutes : null
  if (tzid) {
    // 优先用运行时 tzdata（能区分夏令时，也认 IANA 时区名）；
    // 认不出这个 TZID 才退回 VTIMEZONE 给的固定偏移（例如自定义时区名）。
    const zoned = zonedWallToDate(tzid, wall)
    if (zoned) return zoned
    if (explicitOffset !== null) return new Date(wallMs - explicitOffset * MINUTE_MS)
  } else if (explicitOffset !== null) {
    return new Date(wallMs - explicitOffset * MINUTE_MS)
  }
  // 浮动时间：按本机时区解释（用户在自己电脑上看到的就是这个墙钟）
  return new Date(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
}

/**
 * 固定偏移时区用哪个 TZID：+08:00 统一写 Asia/Shanghai。
 * 名字是 Lead 真机验证过的（偏移等价，全年无夏令时）；写本机 IANA 名（如
 * Asia/Hong_Kong）也没错，但没必要为了"名字更像"去赌 Apple 的一致性。
 */
const TZID_FOR_PLUS_EIGHT = 'Asia/Shanghai'

/** 本机时区在未来三年内是否全年固定偏移（1 月/7 月各采样） */
function isFixedOffsetZone(start) {
  const base = new Date(start).getTimezoneOffset()
  const year = new Date(start).getFullYear()
  for (let i = 0; i < 3; i += 1) {
    for (const month of [0, 6]) {
      if (new Date(year + i, month, 15).getTimezoneOffset() !== base) return false
    }
  }
  return true
}

/**
 * 给"新建的重复事件"选时间基准（一次性事件不用调，直接 UTC-Z）。
 * @returns {{mode:'utc'|'tzid'|'floating', tzid:string|null, offsetMinutes:number}}
 */
export function chooseEventTimeBase(start) {
  const date = new Date(start)
  if (Number.isNaN(date.getTime())) return { mode: 'utc', tzid: null, offsetMinutes: 0 }
  const offsetMinutes = -date.getTimezoneOffset()
  if (!isFixedOffsetZone(date)) {
    // 有夏令时：浮动时间最稳（BYDAY 按墙钟解释，切换夏令时也不会错一小时）
    return { mode: 'floating', tzid: null, offsetMinutes }
  }
  if (offsetMinutes === 480) return { mode: 'tzid', tzid: TZID_FOR_PLUS_EIGHT, offsetMinutes }
  if (offsetMinutes === 0) return { mode: 'utc', tzid: null, offsetMinutes: 0 }
  // 其它全年固定偏移：浮动时间（没有可安全声明的 VTIMEZONE，也不影响 BYDAY）
  return { mode: 'floating', tzid: null, offsetMinutes }
}

/** 时间基准说成人话（回给结果/日志，便于排查"到底按哪种基准写的"） */
export function describeTimeBase(base) {
  if (!base) return 'utc'
  return base.mode === 'tzid' ? `tzid:${base.tzid}` : base.mode
}

/** 把时刻按时间基准序列化成 { params, value } */
function icsStampInBase(date, base) {
  const d = toIcsSecond(date)
  if (base.mode === 'tzid' && base.tzid) {
    return { params: `;TZID=${base.tzid}`, value: icsWallStamp(wallPartsInTimeBase(d, base)) }
  }
  if (base.mode === 'floating') {
    return { params: '', value: icsWallStamp(localWallParts(d)) }
  }
  return { params: '', value: icsStamp(d) }
}

/**
 * 最小 VTIMEZONE：全年一个固定偏移（Asia/Shanghai 这类无夏令时的时区够用）。
 * ⚠️ 偏移必须包在 BEGIN:STANDARD/END:STANDARD 子块里：0.1.4 复核 A 发现
 * TZOFFSETFROM/TZOFFSETTO/DTSTART 直接挂 VTIMEZONE 顶层，独立解析器（dateutil）
 * 会直接 ValueError。层级是协议要求，不是排版偏好。
 */
function vtimezoneLines(base) {
  const offset = toIcsUtcOffsetText(base.offsetMinutes)
  return [
    'BEGIN:VTIMEZONE',
    `TZID:${base.tzid}`,
    `LAST-MODIFIED:${icsStamp(new Date())}`,
    'BEGIN:STANDARD',
    `TZOFFSETFROM:${offset}`,
    `TZOFFSETTO:${offset}`,
    'TZNAME:CST',
    'DTSTART:19700101T000000',
    'END:STANDARD',
    'END:VTIMEZONE',
  ]
}

/** 从一个 ICS 的 DTSTART 行推断它用的时间基准（改 EXDATE 时要跟 DTSTART 保持一致） */
function timeBaseFromProperty(prop) {
  if (!prop) return { mode: 'utc', tzid: null, offsetMinutes: 0 }
  const wall = parseIcsWallValue(prop.value)
  if (!wall || wall.utc) return { mode: 'utc', tzid: null, offsetMinutes: 0 }
  const tzid = String(prop.params?.TZID ?? '').trim()
  if (!tzid) return { mode: 'floating', tzid: null, offsetMinutes: 0 }
  const wallMs = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
  return { mode: 'tzid', tzid, offsetMinutes: tzOffsetMinutes(tzid, new Date(wallMs)) }
}


/**
 * 提前提醒的档位（分钟）。0 = 只在到点那一次提醒。
 * 这套档位对应 Apple 日历/提醒事项界面上常见的选项；协议本身支持任意分钟，
 * 这里收窄是为了用户心智一致（设置页就按这套给人选）。
 */
export const LEAD_PRESETS = [0, 5, 10, 15, 30, 60, 120, 1440]

/** 1440 分钟说成「1天」而不是「1440分钟」 */
export function describeLead(minutes) {
  const m = Number(minutes) || 0
  if (m <= 0) return '到点时'
  if (m % 1440 === 0) return `${m / 1440}天`
  if (m % 60 === 0) return `${m / 60}小时`
  return `${m}分钟`
}

// --------------------------------------------------------------------------- //
// 小工具
// --------------------------------------------------------------------------- //
function icsEscape(s) {
  return String(s)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n')
}

/** REPORT 里的 calendar-data 是 XML 转义过的，先还原成 ICS 原文 */
function xmlUnescape(text) {
  return String(text ?? '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#13;/g, '\r').replace(/&#10;/g, '\n')
    .replace(/&amp;/g, '&')
}

/** ICS TEXT 属性值 → 原文。单趟替换，避免 `\\n` 被拆成两次误伤 */
function icsTextValue(raw) {
  return String(raw ?? '').replace(/\\([\\,;nN])/g, (_m, c) => (/[nN]/.test(c) ? '\n' : c))
}

/** 地点用单行文本。生成 UID、写入和回读共用同一份规范化后的值。 */
export function inlineLocation(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()
}

function eventLocation(lines) {
  let depth = 0
  for (const line of lines) {
    if (/^BEGIN:/i.test(line)) depth++
    else if (/^END:/i.test(line)) depth--
    else if (depth === 0 && /^LOCATION[;:]/i.test(line)) {
      return inlineLocation(icsTextValue(parsePropertyLine(line)?.value))
    }
  }
  return ''
}

/** iCal 单行 ≤75 字节，超了折行（中文一字 3 字节，很容易超） */
function foldLine(line) {
  if (Buffer.byteLength(line, 'utf8') <= 73) return line
  const out = []
  let buf = ''
  let limit = 73
  for (const ch of line) {
    if (Buffer.byteLength(buf + ch, 'utf8') > limit) {
      out.push(buf)
      buf = ch
      limit = 72
    } else {
      buf += ch
    }
  }
  if (buf) out.push(buf)
  return out.join('\r\n ')
}

/**
 * 拼事件 URL。⚠️ 别用 `base.replace(/\/*$/g, '/')` —— 带 g 的全量正则会在末尾
 * 多匹配一次空串，`home/` 会变成 `home//`，而 Apple 对 `home//xxx.ics` 回 403
 * （2026-11-12 为此白查了半小时，误判成 TLS 指纹问题）。这里的写法只用
 * `/\/+$/`（至少一个斜杠），不会重复匹配。
 */
export function eventUrl(calendarHref, uid) {
  return `${String(calendarHref).replace(/\/+$/, '')}/${uid}.ics`
}

/** Date -> 20261112T150057Z */export function icsStamp(date) {
  const d = new Date(date)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T`
    + `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
}

/**
 * 把时刻截到 ICS 的秒级精度（ICS 时间戳本身没有毫秒）。
 * 为什么必须有这一层：展开出来的实例、EXDATE、RDATE 得**逐秒**一致，Apple 才排得掉。
 * Date 带毫秒时（09:00:45.500）实例和例外会差 0.5 秒，Apple 不报错、只是静默不排除。
 */
export function toIcsSecond(date) {
  const d = new Date(date)
  if (Number.isNaN(d.getTime())) return d
  return new Date(Math.floor(d.getTime() / 1000) * 1000)
}

// --------------------------------------------------------------------------- //
// 创建幂等：稳定 UID（0.2 B）
// ============================================================================
// 同一次"我要提醒你这件事"重试时（网络超时后重发、模型重复调用、用户连点两次），
// 必须落成**同一个**日历资源，而不是多出一条重复提醒。
// 做法：由调用方给出稳定操作标识 opId（或 timeKey），把
//   calendar | title | when | timeBasis | opId
// 拼起来取 sha256 前 16 位，作为 UID；PUT 时带 If-None-Match: *，
// 服务器回 412 就说明这条已经存在 —— 读回来校验内容后返回 existing:true。
// 没有 opId 的调用方保持老行为（随机 UID），不改变现有用法。
// --------------------------------------------------------------------------- //
export function stableEventUid({ calendarHref, title, start, timeBasis = null, opId }) {
  const calendar = String(calendarHref ?? '').trim().replace(/\/+$/, '')
  const when = start instanceof Date ? start.toISOString() : String(start ?? '')
  const key = [calendar, String(title ?? ''), when, describeTimeBase(timeBasis), String(opId ?? '')].join('|')
  return 'dsh-' + createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16)
}

/** 从事件取 DTSTART 或 DTEND 的时刻，支持 TZID / 浮动 / UTC。 */
function eventTimeOf(lines, property, offsets) {
  const line = lines.find((l) => property.test(l))
  const prop = line && parsePropertyLine(line)
  if (!prop) return null
  const tzid = String(prop.params?.TZID ?? '').trim()
  const offsetMinutes = tzid ? (offsets.get(tzid) ?? null) : null
  return parseIcsStamp(prop.value.trim(), { tzid, offsetMinutes })
}

// --------------------------------------------------------------------------- //
// XML 解析（不引依赖；Apple 的响应结构很固定）
// --------------------------------------------------------------------------- //
function firstHrefIn(xml, propLocalName) {
  const re = new RegExp(
    `<([a-z0-9]*:)?${propLocalName}\\b[^>]*>[\\s\\S]*?<([a-z0-9]*:)?href[^>]*>([\\s\\S]*?)</([a-z0-9]*:)?href>`,
    'i',
  )
  const m = xml.match(re)
  return m ? m[3].trim() : null
}

function splitResponses(xml) {
  const out = []
  const re = /<([a-z0-9]*:)?response\b[\s\S]*?<\/([a-z0-9]*:)?response>/gi
  let m
  while ((m = re.exec(xml)) !== null) out.push(m[0])
  return out
}

function hrefOf(block) {
  const m = block.match(/<([a-z0-9]*:)?href[^>]*>([\s\S]*?)<\/([a-z0-9]*:)?href>/i)
  return m ? m[2].trim() : null
}

function displayNameOf(block) {
  const m = block.match(/<([a-z0-9]*:)?displayname[^>]*>([\s\S]*?)<\/([a-z0-9]*:)?displayname>/i)
  return m ? m[2].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : ''
}

/** 订阅日历（飞猪、大麦这种）是只读的，写进去会 403，先标出来 */
function isSubscribed(block) {
  return /<([a-z0-9]*:)?subscribed\b/i.test(block)
}

/** 已完成的提醒：标题前面加这个前缀，同时去掉闹铃（留痕但不响） */
export const DONE_PREFIX = '✓ '

/** 标题是不是已完成 */
export function isDoneTitle(title) {
  return String(title ?? '').startsWith(DONE_PREFIX)
}

/** 把 ICS 展开成"逻辑行"（续行以一个空格开头） */
function unfoldIcs(ics) {
  const text = String(ics ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const logical = []
  for (const line of text.split('\n')) {
    if (line.startsWith(' ') && logical.length) logical[logical.length - 1] += line.slice(1)
    else logical.push(line)
  }
  return logical
}

/**
 * 取出 VEVENT 块内的逻辑行（不含 BEGIN/END）。
 * 为什么要划范围：VTIMEZONE 里也有 DTSTART / RRULE（Apple 读回时会把时区规则补全），
 * 拿 `logical.find()` 全文本找会先命中时区规则，把事件的时间/规则读错。
 */
function eventLinesOf(logical) {
  const begin = logical.findIndex((l) => /^BEGIN:VEVENT/i.test(l))
  if (begin < 0) return []
  const end = logical.findIndex((l, i) => i > begin && /^END:VEVENT/i.test(l))
  return logical.slice(begin + 1, end < 0 ? logical.length : end)
}

/** 仅管理本插件创建的单一事件。包含实例覆盖的资源不能作为整条普通事件写回。 */
function managedEvent(logical, uid) {
  const begin = logical.indexOf('BEGIN:VEVENT')
  const end = logical.indexOf('END:VEVENT')
  if (!uid || begin < 0 || end <= begin || logical.some((line) => /^RECURRENCE-ID[;:]/i.test(line))) return false
  if (logical.filter((line) => /^(?:BEGIN|END):VEVENT$/i.test(line)).length !== 2) return false
  return logical.slice(0, begin).includes(PLUGIN_PRODID) || PLUGIN_UID.test(uid)
}

/** 逻辑行重新折行成 ICS 文本 */
function foldIcs(lines) {
  return lines.map(foldLine).join('\r\n') + '\r\n'
}

/**
 * 改动 EXDATE 列表（"跳过这一次"/恢复）。
 * 只动 EXDATE 行；RRULE / RDATE / 调休生成的例外都原样保留。
 *
 * 时间基准（0.1.3 H1）：新写的 EXDATE 必须和 DTSTART 同一基准（UTC-Z / TZID / 浮动），
 * 否则 Apple 按时刻匹配不上，"跳过"就不生效。所以这里先看 DTSTART 用的哪种基准，
 * 再按同一基准把时刻写成值；删除则按**时刻**匹配（三种基准混排也能删对）。
 * 认不出的 token（比如全天事件 VALUE=DATE 的 8 位日期）原样保留，绝不误删。
 * @param {{add?: Date[], remove?: Date[]}} change
 */
export function updateExdatesIcs(ics, { add = [], remove = [] } = {}) {
  const logical = unfoldIcs(ics)
  // 只看 VEVENT 里面：VTIMEZONE 里也有 DTSTART（时区规则的起点），拿错了会把
  // "这事件是什么时间基准"判错，新 EXDATE 就会写成浮动时间、跟 DTSTART 对不上。
  const eventLines = eventLinesOf(logical)
  const dtstartLine = eventLines.find((l) => /^DTSTART[;:]/i.test(l)) ?? null
  // EXDATE 行号要映射回原文位置（重写时原位替换），所以按 VEVENT 范围判断
  const begin = logical.findIndex((l) => /^BEGIN:VEVENT/i.test(l))
  const end = logical.findIndex((l, i) => i > begin && /^END:VEVENT/i.test(l))
  const inEvent = (i) => begin >= 0 && i > begin && (end < 0 || i < end)
  const exdateIndexes = []
  logical.forEach((line, index) => {
    if (inEvent(index) && /^EXDATE[;:]/i.test(line)) exdateIndexes.push(index)
  })
  const dtstartProp = dtstartLine ? parsePropertyLine(dtstartLine) : null
  const vtimezoneOffsets = parseVtimezoneOffsets(ics)
  const base = timeBaseFromProperty(dtstartProp)

  const instantOf = (token, params) => {
    const tzid = String(params?.TZID ?? '').trim()
    const offsetMinutes = tzid ? (vtimezoneOffsets.get(tzid) ?? null) : null
    const at = parseIcsStamp(token, { tzid, offsetMinutes })
    return at ? +toIcsSecond(at) : null
  }

  const removeKeys = new Set(remove.map((d) => +toIcsSecond(d)).filter((n) => Number.isFinite(n)))
  const addKeys = add
    .map((d) => +toIcsSecond(d))
    .filter((n) => Number.isFinite(n))
    .filter((n) => !removeKeys.has(n))

  // 现有 EXDATE 行：保留每行自己的参数（UTC / TZID / 浮动可能混排），按"时刻"增删
  const groups = []
  for (const index of exdateIndexes) {
    const prop = parsePropertyLine(logical[index])
    if (!prop) continue
    const params = prop.params.TZID ? `;TZID=${prop.params.TZID}` : ''
    const tokens = prop.value.split(',').map((t) => t.trim()).filter(Boolean)
      .map((raw) => ({ raw, at: instantOf(raw, prop.params) }))
    groups.push({ index, params, tokens })
  }

  const existingKeys = new Set(groups.flatMap((g) => g.tokens.map((t) => t.at)).filter((n) => n !== null))
  const pendingAdds = addKeys.filter((k) => !existingKeys.has(k))

  // 新 token 用 DTSTART 的时间基准拼（和 RRULE/原实例同一基准，Apple 才排得掉）
  if (pendingAdds.length) {
    const params = base.mode === 'tzid' ? `;TZID=${base.tzid}` : ''
    let target = groups.find((g) => g.params === params)
    if (!target) {
      target = { index: -1, params, tokens: [] }
      groups.push(target)
    }
    for (const ts of pendingAdds) {
      if (!target.tokens.some((t) => t.at === ts)) {
        target.tokens.push({ raw: icsStampInBase(new Date(ts), base).value, at: ts })
      }
    }
  }

  const byIndex = new Map(groups.map((g) => [g.index, g]))
  const emitTokens = (group) => {
    const kept = group.tokens
      .filter((t) => t.at === null || !removeKeys.has(t.at))
      .sort((a, b) => (a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0))
    if (!kept.length) return null
    return `EXDATE${group.params}:${kept.map((t) => t.raw).join(',')}`
  }

  const out = []
  // 原有 EXDATE 行原位重写（删空的整行去掉）
  logical.forEach((line, index) => {
    const group = byIndex.get(index)
    if (!group) { out.push(line); return }
    const emitted = emitTokens(group)
    if (emitted) out.push(emitted)
  })
  // 没有对应原行的新增组，放到 END:VEVENT 之前
  for (const group of groups.filter((g) => g.index === -1)) {
    const emitted = emitTokens(group)
    if (!emitted) continue
    const at = out.findIndex((l) => /^END:VEVENT/i.test(l))
    if (at >= 0) out.splice(at, 0, emitted)
    else out.push(emitted)
  }
  return foldIcs(out)
}

/**
 * 把一条事件的 ICS 改成「已完成」或改回「未完成」。
 * 纯函数，好测：
 *   done=true  → 摘掉所有 VALARM（不再响）+ 标题加 ✓ 前缀
 *   done=false → 去掉 ✓ 前缀 + 补回闹铃
 * 做法是"展开所有折行 → 改逻辑行 → 重新折行"，避免在折行边界上切坏中文。
 *
 * 0.2 D：done=false 时优先插回**原来那几条** VALARM（由 setEventDone 从 alarms.json
 * 账本里取出来传进来），顺序和内容都不变；账本里没有（老事件 / 首次恢复）才补一条
 * 默认的到点闹铃。不带 options 时行为与 0.1.x 完全一致。
 * @param {string} ics
 * @param {boolean} done
 * @param {{restoreAlarms?: Array<string[]|string>|null}} [options]
 */
export function toggleDoneIcs(ics, done, options = {}) {
  const logical = unfoldIcs(ics)
  // 2) done=true 时摘掉 VALARM 块
  const kept = []
  if (done) {
    let inAlarm = false
    for (const line of logical) {
      if (/^BEGIN:VALARM/i.test(line)) { inAlarm = true; continue }
      if (/^END:VALARM/i.test(line)) { inAlarm = false; continue }
      if (!inAlarm) kept.push(line)
    }
  } else {
    kept.push(...logical)
  }
  // 3) 标题前缀
  const out = kept.map((line) => {
    const m = /^SUMMARY:(.*)$/i.exec(line)
    if (!m) return line
    let title = m[1]
    if (title.startsWith(DONE_PREFIX)) title = title.slice(DONE_PREFIX.length)
    return `SUMMARY:${done ? DONE_PREFIX : ''}${title}`
  })
  // 4) 取消完成时把闹铃补回来（否则"改回来"了却还是不响）
  if (!done && !out.some((line) => /^BEGIN:VALARM/i.test(line))) {
    const at = out.findIndex((line) => /^END:VEVENT/i.test(line))
    const restore = Array.isArray(options?.restoreAlarms) ? options.restoreAlarms : null
    const restoredLines = restore?.length ? restoreLinesOf(restore) : null
    const alarm = restoredLines?.length
      ? restoredLines
      : ['BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:提醒', 'TRIGGER:-PT0M', 'END:VALARM']
    if (at >= 0) out.splice(at, 0, ...alarm)
  }
  // 5) 重新折行
  return foldIcs(out)
}

/** 账本里的 VALARM 块（逻辑行数组或原文）→ 可插入的逻辑行序列 */
function restoreLinesOf(blocks) {
  const lines = []
  for (const block of blocks) {
    const blockLines = Array.isArray(block)
      ? block.map((line) => String(line))
      : String(block).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
    const kept = blockLines.filter((line) => line.length > 0)
    if (kept.length < 2) continue
    if (!/^BEGIN:VALARM/i.test(kept[0]) || !/^END:VALARM/i.test(kept[kept.length - 1])) continue
    lines.push(...kept)
  }
  return lines
}

/**
 * 生成一条带闹铃的日历事件 ICS。
 * 单独提出来是为了能单测：折行（75 字节）、转义、双闹铃这三处最容易出错，
 * 而它们出错时 Apple 往往只是静默不提醒，不会报错。
 *
 * timeBase：时间基准（0.1.3 H1）。默认 null = UTC-Z（一次性事件/老调用方）。
 * 重复事件由 putEvent 传 chooseEventTimeBase() 的结果：
 *   · {mode:'tzid'}     → DTSTART/DTEND/EXDATE/RDATE 带 TZID + 最小 VTIMEZONE
 *   · {mode:'floating'} → 无 Z 无 TZID 的本地墙钟
 * 这样 BYDAY/BYMONTHDAY 才按本地日历解释，不会错一天。
 */
export function buildEventIcs({
  uid, title, note = '', location = '', start, minutes = DEFAULT_EVENT_MINUTES,
  leadMinutes = 0, alarm = true, rrule = '', exdates = [], rdates = [],
  timeBase = null,
}) {
  const base = timeBase ?? { mode: 'utc', tzid: null, offsetMinutes: 0 }
  const startAt = new Date(start)
  const endAt = new Date(startAt.getTime() + minutes * MINUTE_MS)
  const place = inlineLocation(location)
  const startStamp = icsStampInBase(startAt, base)
  const endStamp = icsStampInBase(endAt, base)
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    PLUGIN_PRODID,
    'CALSCALE:GREGORIAN',
    // 不带 METHOD:PUBLISH：CalDAV 存的是"日历资源"，不是 iTIP 消息；
    // RFC 4791 §4.1 要求 PUT 上来的 VCALENDAR 不带 METHOD（0.1.4 复核 A）。
  ]
  // VTIMEZONE 必须声明在 VEVENT 之前、VCALENDAR 之内（Apple 认可的标准位置）
  if (base.mode === 'tzid' && base.tzid) lines.push(...vtimezoneLines(base))
  lines.push(
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${icsStamp(new Date())}`,
    `DTSTART${startStamp.params}:${startStamp.value}`,
    `DTEND${endStamp.params}:${endStamp.value}`,
    `SUMMARY:${icsEscape(title)}`,
    ...(place ? [`LOCATION:${icsEscape(place)}`] : []),
    `DESCRIPTION:${icsEscape(note || '由 DSH 自动写入的提醒')}`,
    'TRANSP:OPAQUE',
  )
  // 重复规则与例外必须和 DTSTART 用同一个时间基准，否则 Apple 会"看得见但排除不掉"。
  if (rrule) lines.push(`RRULE:${rrule}`)
  if (exdates.length) {
    lines.push(`EXDATE${startStamp.params}:${exdates.map((d) => icsStampInBase(d, base).value).join(',')}`)
  }
  if (rdates.length) {
    lines.push(`RDATE${startStamp.params}:${rdates.map((d) => icsStampInBase(d, base).value).join(',')}`)
  }
  if (alarm) {
    const description = icsEscape(title)
    // 到点那一次，永远有
    lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${description}`,
      'TRIGGER:-PT0M', 'END:VALARM')
    // 提前提醒（可选）：手表/锁屏上多一次机会，不至于一次没看到就错过
    const lead = Math.max(0, Math.round(Number(leadMinutes) || 0))
    if (lead > 0) {
      lines.push('BEGIN:VALARM', 'ACTION:DISPLAY',
        `DESCRIPTION:${description}（${describeLead(lead)}前）`,
        `TRIGGER:-PT${lead}M`, 'END:VALARM')
    }
  }
  lines.push('END:VEVENT', 'END:VCALENDAR')
  return lines.map(foldLine).join('\r\n') + '\r\n'
}

// --------------------------------------------------------------------------- //
// 重试：只重试"网络瞬断"，不重试 4xx/5xx（重试权限错误没有意义，还会放大问题）
// --------------------------------------------------------------------------- //
const RETRYABLE_CODES = new Set([
  'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
])

export function isTransient(error) {
  if (!error) return false
  const name = String(error.name ?? '')
  if (name === 'TimeoutError' || name === 'AbortError') return true
  const code = String(error.code ?? error.cause?.code ?? '')
  if (RETRYABLE_CODES.has(code)) return true
  return /fetch failed|socket hang up|network|timeout/i.test(String(error.message ?? ''))
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// --------------------------------------------------------------------------- //

export class ICloudCalDAV {
  constructor(options) {
    const appleId = String(options?.appleId ?? '').trim()
    const appPassword = String(options?.appPassword ?? '').trim()
    if (!appleId || !appPassword) throw new Error('缺少 appleId / appPassword')
    this.appleId = appleId
    this.appPassword = appPassword
    this.hosts = options?.hosts?.length ? options.hosts : DEFAULT_HOSTS
    this.beforeWrite = options?.beforeWrite
    this.auth = 'Basic ' + Buffer.from(`${appleId}:${appPassword}`, 'utf8').toString('base64')
    this.principal = null
    this.home = null
    this.host = null
    /**
     * 资源 href -> ETag 的小缓存（0.2 A）。
     * 来源：REPORT（listEvents）、GET、PUT 的响应头。修改/删除时直接拿它当 If-Match，
     * 就不用为了一个 ETag 多跑一次网络往返；拿不准（没有/412）时再重读。
     * 有上限，避免长会话里无限增长。
     */
    this.etagCache = new Map()
  }

  /**
   * 对外的一步：网络瞬断最多重试 3 次（400ms / 800ms 退避）。
   * 只重试网络层错误；4xx/5xx 立刻返回，让用户看到真实原因。
   * PUT/DELETE 天然幂等（同一个 UID / 同一个 URL），重试不会写重。
   */
  async #req(method, url, options = {}) {
    const attempts = 3
    let last
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      requireActive()
      try {
        return await this.#reqOnce(method, url, options)
      } catch (error) {
        requireActive()
        last = error
        if (attempt >= attempts || !isTransient(error)) throw error
        await sleep(400 * attempt)
      }
    }
    throw last
  }

  /**
   * 一次 HTTP 往返。method 可以是 GET/PROPFIND/MKCALENDAR/PUT/DELETE/REPORT。
   * 重定向自己跟（fetch 对非 GET 的 3xx 语义各版本不一致，手动处理最省心）。
   * ifMatch / ifNoneMatch：并发保护头（0.2 A/B）。ETag 原样带引号传进来。
   * @returns {Promise<{status:number, text:string, etag:string}>}
   */
  async #reqOnce(method, url, {
    body = null, depth = null, contentType = null, follow = true,
    ifMatch = null, ifNoneMatch = null,
  } = {}) {
    const headers = {
      authorization: this.auth,
      'user-agent': 'dsh-icloud-remind/' + VERSION,
      accept: '*/*',
    }
    if (body !== null) headers['content-type'] = contentType ?? 'application/xml; charset="utf-8"'
    if (depth !== null) headers.depth = depth
    if (ifMatch) headers['if-match'] = String(ifMatch)
    if (ifNoneMatch) headers['if-none-match'] = String(ifNoneMatch)

    let current = url
    for (let hop = 0; hop < 6; hop += 1) {
      // 每一跳都在发出凭据之前校验：重定向到外域、http 降级、换端口都在这里被拦住
      assertAppleUrl(current)
      if (method === 'PUT' || method === 'DELETE' || method === 'MKCALENDAR') {
        this.beforeWrite?.(method, current)
      }
      let res
      try {
        res = await fetch(current, {
          method,
          headers,
          body: body === null ? undefined : body,
          redirect: 'manual',
          signal: requestSignal(AbortSignal.timeout(REQUEST_TIMEOUT_MS)),
        })
      } catch (error) {
        if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
          const timeout = new Error(`连 iCloud 超时（${REQUEST_TIMEOUT_MS / 1000} 秒没响应）`)
          timeout.code = 'ETIMEDOUT'
          throw timeout
        }
        throw error
      }
      requireActive()
      if (follow && REDIRECT_STATUS.has(res.status)) {
        const location = res.headers.get('location')
        if (location) {
          // 先把下一跳解析出来并校验，通不过就当场停，不带着凭据往前冲
          current = assertAppleUrl(new URL(location, current).href).href
          continue
        }
      }
      const text = await res.text()
      requireActive()
      // 假服务器/旧运行时可能没有 headers.get：拿不到就当没有 ETag，不影响主流程
      let etag = ''
      try {
        etag = String(res.headers?.get?.('etag') ?? '').trim()
      } catch {
        etag = ''
      }
      return { status: res.status, text, etag }
    }
    throw new Error('重定向次数过多')
  }

  // ── ETag 小缓存（0.2 A）───────────────────────────────────────────────
  #rememberEtag(href, etag) {
    const key = String(href ?? '')
    const value = String(etag ?? '').trim()
    if (!key) return
    if (!value) { this.etagCache.delete(key); return }
    if (this.etagCache.size >= 500) this.etagCache.clear()
    this.etagCache.set(key, value)
  }

  #etagFor(href) {
    return this.etagCache.get(String(href ?? '')) ?? null
  }

  #forgetEtag(href) {
    this.etagCache.delete(String(href ?? ''))
  }


  /** 找到账号的 principal + 日历根目录。成功返回 this。 */
  async connect() {
    const notes = []
    for (const host of this.hosts) {
      // 主机来自配置/缓存，先过白名单；一个主机失败（TLS、超时）就试下一个入口
      let base
      try {
        base = assertAppleUrl(`https://${host}`).origin
      } catch (error) {
        notes.push(`${host}: ${error.message}`)
        continue
      }
      try {
        let principal = null

        // ① 标准入口（Apple 对裸 GET 常回 400，只当彩蛋）
        try {
          const r = await this.#req('GET', `${base}/.well-known/caldav`, { follow: false })
          if ([301, 302, 303, 307, 308].includes(r.status)) {
            const m = r.text.match(/<([a-z0-9]*:)?href[^>]*>([\s\S]*?)<\/([a-z0-9]*:)?href>/i)
            if (m) principal = assertAppleUrl(new URL(m[2].trim(), `${base}/.well-known/caldav`).href).href
          }
        } catch {
          /* 走下面的正路 */
        }

        // ② 正路：PROPFIND 根，问"我是谁"
        if (!principal) {
          const body = '<?xml version="1.0" encoding="utf-8"?>'
            + '<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>'
          const r = await this.#req('PROPFIND', `${base}/`, { body, depth: '0', follow: false })
          if (r.status === 401) { notes.push(`${host}: 401 密码不对`); continue }
          if (r.status === 403) { notes.push(`${host}: 403 服务器不认这把钥匙（账号区域可能不匹配）`); continue }
          if (r.status !== 207) { notes.push(`${host}: HTTP ${r.status}`); continue }
          const href = firstHrefIn(r.text, 'current-user-principal')
          if (!href) { notes.push(`${host}: 207 但没有 principal`); continue }
          principal = assertAppleUrl(new URL(href, `${base}/`).href).href
        }

        // ③ principal -> calendar-home-set
        const body = '<?xml version="1.0" encoding="utf-8"?>'
          + '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
          + '<d:prop><c:calendar-home-set/></d:prop></d:propfind>'
        const r2 = await this.#req('PROPFIND', principal, { body, depth: '0', follow: false })
        if (r2.status !== 207) { notes.push(`${host}: 取 calendar-home-set 失败 HTTP ${r2.status}`); continue }
        const homeHref = firstHrefIn(r2.text, 'calendar-home-set')
        if (!homeHref) { notes.push(`${host}: 有 principal 但没 home`); continue }

        this.principal = principal
        this.home = assertAppleUrl(new URL(homeHref, principal).href).href
        this.host = host
        return this
      } catch (error) {
        // 网络层失败（TLS 握手、DNS、超时）不吞：记一笔，继续下一个入口
        notes.push(`${host}: ${String(error?.message ?? error)}`)
      }
    }
    throw new Error('连不上 iCloud 日历：\n  ' + notes.join('\n  '))
  }

  async ensureConnected() {
    if (!this.home) await this.connect()
    return this
  }

  /**
   * 用磁盘缓存里的参数"秒连"：跳过 3 次 PROPFIND 发现。
   * 只设连接信息，不做任何网络请求；如果缓存失效，后续请求会失败，由上层回退。
   */
  seed({ host, principal, home }) {
    if (!host || !principal || !home) return false
    try {
      // 缓存可能被改写：越界地址一律判定失效，让上层重新发现
      const homeUrl = assertAppleUrl(home)
      const principalUrl = assertAppleUrl(principal)
      if (homeUrl.origin !== principalUrl.origin) return false
      if (String(host).toLowerCase() !== homeUrl.hostname.toLowerCase()) return false
      this.host = String(host)
      this.principal = principalUrl.href
      this.home = homeUrl.href
      return true
    } catch {
      return false
    }
  }

  /** 列出所有日历，带支持成分和是否只读（订阅） */
  async listCalendars() {
    await this.ensureConnected()
    const body = '<?xml version="1.0" encoding="utf-8"?>'
      + '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>'
      + '<d:displayname/><d:resourcetype/><c:supported-calendar-component-set/>'
      + '</d:prop></d:propfind>'
    const { status, text } = await this.#req('PROPFIND', this.home, { body, depth: '1', follow: false })
    if (status !== 207) throw new Error(`列日历失败 HTTP ${status}`)

    const out = []
    for (const block of splitResponses(text)) {
      const href = hrefOf(block)
      if (!href) continue
      const comps = [...block.matchAll(/<([a-z0-9]*:)?comp\b([^>]*)>/gi)]
        .map((m) => (m[2].match(/name=['"]([^'"]+)['"]/i) || [])[1])
        .filter(Boolean)
        .map((s) => s.toUpperCase())
      const isCalendar = /<([a-z0-9]*:)?calendar\b/i.test(block)
      if (!isCalendar) continue
      if (!isWithinHome(this.home, href)) continue
      out.push({
        name: displayNameOf(block) || '(未命名)',
        href: new URL(href, this.home).href,
        components: comps,
        readOnly: isSubscribed(block),
      })
    }
    return out
  }

  /**
   * 挑一个能写事件的日历：优先用户指定的名字，其次「个人/家庭/日历」这类常用日历，
   * 最后随便挑一个支持 VEVENT 的。
   * 注意：不按 privileges 排除 —— 实测 Apple 对订阅日历也报 write 权限，
   *   真正可不可写只有 PUT 一次才知道，所以这里只做"尽量选对"，失败了上层会提示换日历。
   */
  pickCalendar(calendars, preferred = '') {
    const capable = calendars.filter((c) => c.components.includes('VEVENT') || c.components.length === 0)
    if (!capable.length) return null
    if (preferred) {
      const exact = capable.find((c) => c.name === preferred)
      if (exact) return exact
      const loose = capable.find((c) => c.name.includes(preferred))
      if (loose) return loose
    }
    const common = capable.find((c) => ['个人', 'Personal', '家庭', 'Home', '日历'].includes(c.name))
    return common ?? capable[0]
  }

  /** 建一个专用日历（MKCALENDAR）。Apple 支持。 */
  async createCalendar(displayName) {
    await this.ensureConnected()
    const slug = 'dsh-remind-' + Date.now().toString(36)
    const url = new URL(slug + '/', this.home).href
    const name = String(displayName).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    const body = '<?xml version="1.0" encoding="utf-8"?>'
      + '<c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop>'
      + `<d:displayname>${name}</d:displayname>`
      + '<c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>'
      + '</d:prop></d:set></c:mkcalendar>'
    const { status, text } = await this.#req('MKCALENDAR', url, { body, follow: false })
    return { ok: status >= 200 && status < 300, status, href: url, text }
  }

  /**
   * 写一条日历事件。
   * @param {{title:string, note?:string, location?:string, startUtc:Date|string, minutes?:number,
   *          calendarHref:string, alarm?:boolean, leadMinutes?:number,
   *          rrule?:string, exdates?:Date[], rdates?:Date[],
   *          timeBase?:object, opId?:string, timeKey?:string}} options
   * alarm=false 时不带闹铃（夜里做验证用，免得叮醒人）
   * leadMinutes>0 时额外挂一条「提前 N 分钟」的提醒（到点那条永远有）
   *
   * 时间基准（0.1.3 H1）：一次性事件写 UTC-Z（时刻唯一最稳）；**重复事件**
   * 按本机时区写 TZID / 浮动时间，让 RRULE 的 BYDAY/BYMONTHDAY 按本地墙钟解释，
   * 否则北京周二 07:30 会被 Apple 排成"周二~周六"。
   * timeBase 显式传入时原样透传（设置里的「固定时区」用），不改变现有调用的选择逻辑。
   *
   * 创建幂等（0.2 B）：给了 opId/timeKey 就用稳定 UID + If-None-Match: *。
   * 同一件事重发第二次时服务器回 412 —— 读回来校验标题/时间一致后返回
   * { ok:true, existing:true, uid }，不会产生第二个事件。
   */
  async putEvent({
    title, note = '', location = '', startUtc, minutes = DEFAULT_EVENT_MINUTES, calendarHref,
    alarm = true, leadMinutes = 0, rrule = '', exdates = [], rdates = [],
    timeBase = null, opId = null, timeKey = null,
  }) {
    await this.ensureConnected()
    const start = new Date(startUtc)
    if (Number.isNaN(start.getTime())) throw new Error(`时间解析失败：${startUtc}`)
    // 基准由调用方（index.js）先定好再序列化 UNTIL；没传就按本机时区自动选一个
    const basis = timeBase ?? (rrule ? chooseEventTimeBase(start) : { mode: 'utc', tzid: null, offsetMinutes: 0 })
    if (rrule && basis.mode === 'zoned') {
      return { ok: false, reason: '该固定时区的 UTC 偏移会变化，无法安全创建重复提醒' }
    }
    const stableKey = opId ?? timeKey ?? null
    const uid = stableKey === null || stableKey === ''
      ? `dsh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      : stableEventUid({ calendarHref, title, start, timeBasis: basis, opId: stableKey })
    const ics = buildEventIcs({ uid, title, note, location, start, minutes, leadMinutes, alarm, rrule, exdates, rdates, timeBase: basis })

    const target = eventUrl(calendarHref, uid)
    // If-None-Match: * = 只许新建、绝不覆盖已有资源。
    // 配合稳定 UID，重复调用时第二次会拿到 412，而不是"静默覆盖/又写一条"。
    const { status, text, etag } = await this.#req('PUT', target, {
      body: ics,
      contentType: 'text/calendar; charset=utf-8',
      ifNoneMatch: '*',
      follow: false,
    })
    const ok = status >= 200 && status < 300
    if (ok) this.#rememberEtag(target, etag)
    else this.#forgetEtag(target)

    const common = { uid, target, startIso: start.toISOString(), timeBasis: describeTimeBase(basis) }
    if (REDIRECT_STATUS.has(status)) return { ...common, ok: false, status, reason: REDIRECT_REASON }
    if (status === 412) {
      // "已存在"不是错误：读回校验，内容一致就当成幂等成功返回
      const verified = await this.#verifyExistingEvent(calendarHref, target, { uid, title, location, start, minutes, alarm })
      return { ...common, ...verified, text: '' }
    }
    return { ...common, ok, status, existing: false, text: text.slice(0, 400) }
  }

  /**
   * 412 之后读回同 UID 的资源，确认"是不是同一条提醒"。
   * 校验标题、地点和起止时刻，避免把手机上已改过的事件误报为创建成功。
   */
  async #verifyExistingEvent(collectionHref, target, { uid, title, location, start, minutes, alarm }) {
    const got = await this.getEventIcs(collectionHref, target)
    if (!got.ok) {
      return {
        ok: false, status: 412, existing: true,
        reason: `这条提醒已经存在（同一 UID），但读回校验失败（HTTP ${got.status}）；为避免重复没有再次写入`,
      }
    }
    const existingUid = eventUidOfIcs(got.ics)
    const existingSummary = eventSummaryOfIcs(got.ics)
    // 已经勾过完成的事件标题带 ✓ 前缀：去掉再比，重发同一创建请求仍算"同一条"
    const existingTitle = isDoneTitle(existingSummary)
      ? existingSummary.slice(DONE_PREFIX.length)
      : existingSummary
    const logical = unfoldIcs(got.ics)
    const lines = eventLinesOf(logical)
    const offsets = parseVtimezoneOffsets(got.ics)
    const existingStart = eventTimeOf(lines, /^DTSTART[;:]/i, offsets)
    const existingEnd = eventTimeOf(lines, /^DTEND[;:]/i, offsets)
    const titleMatches = String(existingTitle).trim() === String(title ?? '').trim()
    const startMatches = Boolean(existingStart)
      && Math.abs(+toIcsSecond(existingStart) - +toIcsSecond(start)) < 1000
    const endMatches = Boolean(existingEnd) && +existingEnd === +toIcsSecond(start) + minutes * MINUTE_MS
    const uidMatches = existingUid === uid && managedEvent(logical, existingUid)
    if (titleMatches && startMatches && uidMatches && endMatches && eventLocation(lines) === inlineLocation(location)) {
      const done = isDoneTitle(existingSummary)
      const hasAlarm = extractAlarmBlocks(got.ics).length > 0
      const state = { existing: true, status: 412, etag: got.etag, done, hasAlarm }
      if (alarm && (done || !hasAlarm)) {
        return {
          ...state, ok: false, needsConfirm: true,
          reason: done ? '这条记录已完成，没有重新启用提醒' : '这条记录没有闹铃，没有重新启用提醒',
        }
      }
      return { ...state, ok: true }
    }
    return {
      ok: false, status: 412, existing: true,
      reason: '同一稳定 UID 的提醒已存在，但标题、地点或起止时间对不上。为保留别处的修改，这次没有写入。',
    }
  }

  /**
   * 读回某日历的全部条目（REPORT）。
   * 关键改动：返回服务器给的资源 href 和 ETag，后续修改/删除只用这个 href，
   * 不再拿 UID 去拼 URL（UID 可以被写成 `../../Personal/victim`）。
   * 也不再 slice(-limit)：截断会让排在后面的未来事件被静默漏掉。
   */
  async listEvents(calendarHref) {
    await this.ensureConnected()
    const collection = assertAppleUrl(calendarHref).href
    const body = '<?xml version="1.0" encoding="utf-8"?>'
      + '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
      + '<d:prop><d:getetag/><c:calendar-data/></d:prop>'
      + '<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"/>'
      + '</c:comp-filter></c:filter></c:calendar-query>'
    const { status, text } = await this.#req('REPORT', collection, { body, depth: '1', follow: false })
    if (status !== 207) throw new Error(`回读失败 HTTP ${status}`)

    const rows = []
    for (const block of splitResponses(text)) {
      const dataMatch = block.match(/<([a-z0-9]*:)?calendar-data[^>]*>([\s\S]*?)<\/([a-z0-9]*:)?calendar-data>/i)
      if (!dataMatch) continue
      // 资源地址必须能落进这个集合，落不进去的行直接丢弃（宁可不显示，也不越界）
      let resourceHref
      try {
        resourceHref = resolveResourceHref(collection, hrefOf(block) ?? '')
      } catch {
        continue
      }
      const etagRaw = (block.match(/<([a-z0-9]*:)?getetag\b[^>]*>([\s\S]*?)<\/([a-z0-9]*:)?getetag>/i) || [])[2]
      const etag = xmlUnescape(etagRaw).trim()
      // ETag 顺手记进小缓存：后面的改/删直接用它当 If-Match，不用多跑一次网络
      this.#rememberEtag(resourceHref, etag)

      const ics = xmlUnescape(dataMatch[2])
      const logical = unfoldIcs(ics)
      // 只在 VEVENT 里找属性：VTIMEZONE（Apple 回读时会补全）里也有 DTSTART/RRULE
      const eventLines = eventLinesOf(logical)
      const vtimezoneOffsets = parseVtimezoneOffsets(ics)
      const propOf = (name) => {
        const line = eventLines.find((l) => new RegExp(`^${name}[:;]`, 'i').test(l))
        return line ? parsePropertyLine(line) : null
      }
      // ICS 时间值可能是 UTC-Z / TZID / 浮动（三种都要认，见本节顶部）
      const parseAt = (value, params = {}) => {
        const tzid = String(params?.TZID ?? '').trim()
        const offsetMinutes = tzid ? (vtimezoneOffsets.get(tzid) ?? null) : null
        return parseIcsStamp(value, { tzid, offsetMinutes })
      }
      const listOf = (name) => {
        const out = []
        for (const line of eventLines) {
          if (!new RegExp(`^${name}[:;]`, 'i').test(line)) continue
          const prop = parsePropertyLine(line)
          if (!prop) continue
          for (const token of prop.value.split(',')) {
            const at = parseAt(token.trim(), prop.params)
            if (at) out.push(at)
          }
        }
        return out
      }

      const rawSummary = icsTextValue(propOf('SUMMARY')?.value ?? '') || '(无标题)'
      const location = eventLocation(eventLines)
      const dtstartProp = propOf('DTSTART')
      const dtstartAt = dtstartProp ? parseAt(dtstartProp.value.trim(), dtstartProp.params) : null
      // 统一成 UTC-Z 字符串：下游（server/面板/删除定位）都按"时刻"算，
      // 不用各自再理解 TZID/浮动；原始值留在 dtstartRaw 里备查。
      const dtstartRaw = dtstartProp ? dtstartProp.value.trim() : ''
      const dtstart = dtstartAt ? icsStamp(dtstartAt) : dtstartRaw
      const uid = propOf('UID')?.value.trim() ?? ''
      const done = isDoneTitle(rawSummary)
      // 这一行事件自己的时间基准。展开/预览/跳过都必须用它，**不能用电脑本地时区**
      // （0.1.4 复核 B：上海「每周一 00:30」，电脑切到 UTC 后清单错一天、跳过写出
      //  系列里不存在的日期）。rrule.mjs 的 timeBasisOfRow/expandRowOccurrences
      // 会在这个基础上再判"这条规则能不能安全展开"。
      const startWall = dtstartProp ? parseIcsWallValue(dtstartProp.value) : null
      const timeBasis = (() => {
        if (!dtstartProp || !startWall) {
          return { mode: 'unsupported', tzid: null, offsetMinutes: null, startWall: null, reason: '缺少可解析的 DTSTART' }
        }
        if (startWall.utc) return { mode: 'utc', tzid: null, offsetMinutes: 0, startWall }
        const tzid = String(dtstartProp.params?.TZID ?? '').trim()
        if (tzid) {
          const wallMs = Date.UTC(startWall.year, startWall.month - 1, startWall.day,
            startWall.hour, startWall.minute, startWall.second)
          const offsetMinutes = tzOffsetMinutes(tzid, new Date(wallMs)) ?? vtimezoneOffsets.get(tzid) ?? null
          return { mode: 'tzid', tzid, offsetMinutes, startWall }
        }
        return { mode: 'floating', tzid: null, offsetMinutes: null, startWall }
      })()
      rows.push({
        managed: managedEvent(logical, uid),
        summary: rawSummary,
        title: done ? rawSummary.slice(DONE_PREFIX.length) : rawSummary,
        ...(location ? { location } : {}),
        done,
        hasAlarm: /BEGIN:VALARM/i.test(ics),
        rrule: propOf('RRULE')?.value.trim() ?? '',
        exdates: listOf('EXDATE'),
        rdates: listOf('RDATE'),
        dtstart,
        dtstartRaw,
        dtstartTzid: dtstartProp?.params?.TZID ?? '',
        timeBasis,
        uid,
        href: resourceHref,
        etag,
      })
    }
    return rows
  }

  /**
   * 取一条事件的原始 ICS + ETag（改它之前要先读）。resourceHref 来自 listEvents。
   * ETag 也记进小缓存，后续 PUT/DELETE 直接当 If-Match。
   */
  async getEventIcs(collectionHref, resourceHref) {
    await this.ensureConnected()
    const target = resolveResourceHref(collectionHref, resourceHref)
    // 事件操作不跟重定向（0.1.4 复核 E）：同主机的 302 可能指向相邻集合，
    // 跟过去就成了"拿 A 集合的授权、写 B 集合"。连接发现仍按原逻辑跟。
    const { status, text, etag } = await this.#req('GET', target, { follow: false })
    if (REDIRECT_STATUS.has(status)) return { ok: false, status, reason: REDIRECT_REASON }
    const ok = status >= 200 && status < 300
    if (ok) this.#rememberEtag(target, etag)
    return { ok, status, ics: text, etag: etag || '' }
  }

  /** 覆盖 ICS 必须有强 ETag。维护脚本可用 create 明确要求只创建资源。 */
  async putRawIcs(collectionHref, resourceHref, ics, optionsOrEtag = null) {
    await this.ensureConnected()
    const target = resolveResourceHref(collectionHref, resourceHref)
    const opts = mutationOptions(optionsOrEtag)
    const ifMatch = opts.create ? null : (Object.hasOwn(opts, 'etag') ? opts.etag : this.#etagFor(target))
    if (!opts.create && !isStrongEtag(ifMatch)) return missingEtag()
    const { status, text, etag } = await this.#req('PUT', target, {
      body: ics,
      contentType: 'text/calendar; charset=utf-8',
      follow: false,
      ifMatch,
      ifNoneMatch: opts.create ? '*' : null,
    })
    if (REDIRECT_STATUS.has(status)) return { ok: false, status, reason: REDIRECT_REASON }
    const ok = status >= 200 && status < 300
    if (ok) this.#rememberEtag(target, etag)
    else if (status === 412) this.#forgetEtag(target)
    if (status === 412) return conflict()
    return { ok, status, etag: etag || '', text: text.slice(0, 300) }
  }

  async #readForMutation(collectionHref, resourceHref, opts) {
    const got = await this.getEventIcs(collectionHref, resourceHref)
    if (!got.ok) return { ok: false, status: got.status, reason: got.reason || '读不到这条事件，请刷新清单' }
    if (!isStrongEtag(got.etag) || (Object.hasOwn(opts, 'etag') && !isStrongEtag(opts.etag))) {
      return missingEtag()
    }
    const uid = eventUidOfIcs(got.ics)
    if (!uid || (opts.etag && opts.etag !== got.etag) || (opts.uid && opts.uid !== uid)) return conflict()
    return { ...got, uid }
  }

  /** 同一版本内完成或恢复，恢复时可以一起撤销确定由用户添加的例外。 */
  async setEventDone(collectionHref, resourceHref, done, optionsOrEtag = null) {
    const opts = mutationOptions(optionsOrEtag)
    const got = await this.#readForMutation(collectionHref, resourceHref, opts)
    if (!got.ok) return { ...got, done }
    const { uid, ics, etag } = got
    let restoreAlarms = null
    // 在移除之前保存闹铃。即使写回失败或进程退出，原始闹铃仍然可找回。
    if (uid) {
      try {
        if (done) {
          const alarms = extractAlarmBlocks(ics)
          const title = eventSummaryOfIcs(ics)
          if (alarms.length) saveOriginalAlarms(uid, { alarms, title, wasDone: isDoneTitle(title) })
        } else {
          restoreAlarms = peekOriginalAlarms(uid)
        }
      } catch {
        // 账本故障时保留完成和恢复操作的现有降级行为。
      }
    }
    const current = opts.removeExdates?.length ? updateExdatesIcs(ics, { remove: opts.removeExdates }) : ics
    const next = toggleDoneIcs(current, done, { restoreAlarms })
    const put = await this.putRawIcs(collectionHref, resourceHref, next, { etag })
    if (put.ok && !done && uid) {
      try { forgetOriginalAlarms(uid) } catch { /* 闹铃已恢复 */ }
    }
    return { ...put, done }
  }

  /** 只对算出目标实例时读到的版本写 EXDATE。 */
  async setEventExdates(collectionHref, resourceHref, change, optionsOrEtag = null) {
    const got = await this.#readForMutation(collectionHref, resourceHref, mutationOptions(optionsOrEtag))
    if (!got.ok) return got
    const next = updateExdatesIcs(got.ics, change)
    return this.putRawIcs(collectionHref, resourceHref, next, { etag: got.etag })
  }

  /** 412 由用户刷新并重新选择，不能拿新 ETag 继续删除。 */
  async deleteEvent(collectionHref, resourceHref, optionsOrEtag = null) {
    await this.ensureConnected()
    const target = resolveResourceHref(collectionHref, resourceHref)
    const opts = mutationOptions(optionsOrEtag)
    const explicitVersion = Object.hasOwn(opts, 'etag')
    let etag = explicitVersion ? opts.etag : (opts.uid ? null : this.#etagFor(target))
    if (!isStrongEtag(etag)) {
      if (explicitVersion) return missingEtag()
      const got = await this.#readForMutation(collectionHref, target, opts)
      if (!got.ok) return got
      etag = got.etag
    }
    const { status } = await this.#req('DELETE', target, { follow: false, ifMatch: etag })
    if (REDIRECT_STATUS.has(status)) return { ok: false, status, reason: REDIRECT_REASON }
    if (status === 412) {
      this.#forgetEtag(target)
      return conflict()
    }
    const ok = status >= 200 && status < 300
    if (ok || status === 404 || status === 410) this.#forgetEtag(target)
    return { ok, status }
  }
}
