/**
 * lib/rrule.mjs —— 重复规则：生成、展开、调休适配
 * ============================================================================
 * 只支持我们真正需要的子集（不引 ical.js —— 多一个依赖就多一个会坏的部件）：
 *   FREQ=DAILY | WEEKLY | MONTHLY | YEARLY
 *   BYDAY=MO,TU,… 或带序号的 1MO / -1FR（序号只用于 MONTHLY / YEARLY；
 *         WEEKLY 只能写普通星期；不写则沿用开始那天）
 *   BYMONTHDAY=1..31（MONTHLY / YEARLY 用；可多值 1,15；负数仍拒绝）
 *   BYMONTH=1..12（YEARLY 用）
 *   INTERVAL=正整数（DAILY / WEEKLY / MONTHLY / YEARLY，WKST 决定周怎么切）
 *   COUNT=数字 / UNTIL=20261130T235900Z / WKST=MO
 *   明确拒绝（isSupportedRrule 给原因，调用方停用实例操作）：BYSETPOS /
 *   BYYEARDAY / BYWEEKNO / 负数 BYMONTHDAY / 裸 YEARLY / 混用等
 *
 * ⚠️ 关键发现：**调休没法用纯 RRULE 表达**（RRULE 只有"每周几"，没有"中国调休"）。
 *    解决办法是标准的三个部件拼起来，Apple 日历都认：
 *      · RRULE: FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR   （默认周一到周五）
 *      · EXDATE: 把"放假的工作日"排掉
 *      · RDATE: 把"调休上班的周末"加进来
 *    三个都是 RFC 5545 的标准字段，同步到手机后系统自己会算。
 * ============================================================================
 */
import { resolveWorkday } from './workdays.mjs'
import {
  dateToZoneWall, icsStamp, icsWallStamp, localWallParts, parseIcsWallValue,
  toIcsSecond, tzOffsetMinutes, wallPartsInTimeBase, zonedWallToDate,
} from './caldav.mjs'

const DAY_INDEX = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 }
const DAY_NAMES = { SU: '周日', MO: '周一', TU: '周二', WE: '周三', TH: '周四', FR: '周五', SA: '周六' }

/** BYDAY 记号：'MO'（每月所有周一）/ '1MO'（第一个周一）/ '-1FR'（最后一个周五） */
const BYDAY_TOKEN_RE = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/

/**
 * 解析一个 BYDAY 记号（大小写不敏感）。
 * @returns {{n:number|null, day:string}|null} n=null 表示不带序号
 */
function parseBydayToken(token) {
  const m = BYDAY_TOKEN_RE.exec(String(token ?? '').trim().toUpperCase())
  if (!m) return null
  if (m[1] === undefined) return { n: null, day: m[2] }
  const n = Number(m[1])
  // RFC 5545：序号只能 ±1..±5（第几个 / 倒数第几个），0 和 6 都是坏写法
  if (!Number.isInteger(n) || n === 0 || Math.abs(n) > 5) return null
  return { n, day: m[2] }
}

/** 日历日序号用来计算相隔的天数，不受夏令时和本机时区影响。 */
function epochDayOf(parts) {
  return Math.round(Date.UTC(parts.year, parts.month - 1, parts.day) / 86_400_000)
}

function daysInMonthOf(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function daysInYearOf(year) {
  return epochDayOf({ year: year + 1, month: 1, day: 1 }) - epochDayOf({ year, month: 1, day: 1 })
}

function dayOfYearOf(parts) {
  return epochDayOf(parts) - epochDayOf({ year: parts.year, month: 1, day: 1 }) + 1
}

/** 按 WKST 切周：这个日子所在那一周的起始日（纪元天）。WEEKLY 的 INTERVAL 靠它数周 */
function weekStartEpochDay(parts, wkstIndex) {
  const back = (parts.weekday - wkstIndex + 7) % 7
  return epochDayOf(parts) - back
}

const DAY_MS = 86_400_000
const LAST_ICS_DAY = Date.UTC(9999, 11, 31) / DAY_MS
/** '20261130T235900Z' */
function icsUtc(date) {
  const d = new Date(date)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T`
    + `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
}

/**
 * 生成 RRULE 字符串。
 * 注意：生成侧只做 DAILY / WEEKLY / MONTHLY（工具写事件只用这三种）；
 * 读取/展开侧支持更大子集（YEARLY / 序号 BYDAY / INTERVAL），见 isSupportedRrule。
 * @param {{freq:'DAILY'|'WEEKLY'|'MONTHLY', byday?:string[], bymonthday?:number[],
 *          count?:number, until?:Date|string, timeBase?:object}} rule
 *   timeBase：这一步先定好事件的时间基准，UNTIL 才能按同一基准序列化
 * @returns {string} 例如 `FREQ=WEEKLY;BYDAY=MO,WE;WKST=MO`
 */
export function buildRrule(rule) {
  const freq = String(rule?.freq ?? '').toUpperCase()
  if (!['DAILY', 'WEEKLY', 'MONTHLY'].includes(freq)) {
    throw new Error(`不支持的重复频率：${rule?.freq}`)
  }
  const parts = [`FREQ=${freq}`]

  if (freq === 'WEEKLY' && Array.isArray(rule?.byday) && rule.byday.length) {
    const days = rule.byday.map((d) => String(d).toUpperCase()).filter((d) => d in DAY_INDEX)
    if (!days.length) throw new Error('BYDAY 里没有合法星期')
    parts.push(`BYDAY=${days.join(',')}`)
    parts.push('WKST=MO')
  }
  if (freq === 'MONTHLY' && Array.isArray(rule?.bymonthday) && rule.bymonthday.length) {
    const doms = rule.bymonthday.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 31)
    if (!doms.length) throw new Error('BYMONTHDAY 里没有合法日期')
    parts.push(`BYMONTHDAY=${doms.join(',')}`)
  }
  if (Number.isInteger(rule?.count) && rule.count > 0) parts.push(`COUNT=${rule.count}`)
  if (rule?.until) {
    // UNTIL 必须和 DTSTART 同一基准（0.1.4 复核 C）：浮动时间写无 Z 墙钟；
    // TZID / UTC 写 UTC-Z（RFC 5545：带 TZID 的 DTSTART 其 UNTIL 必须是 UTC）。
    // 混着写会让 dateutil 这类解析器直接拒绝。
    if (rule?.timeBase?.mode === 'floating') {
      parts.push(`UNTIL=${icsWallStamp(localWallParts(rule.until))}`)
    } else {
      parts.push(`UNTIL=${icsUtc(rule.until)}`)
    }
  }

  // COUNT 和 UNTIL 不能同时出现（RFC 5545 规定），谁先写就留谁
  return parts.filter((p, i) => !(p.startsWith('UNTIL=') && parts.some((q) => q.startsWith('COUNT=')))).join(';')
}

/**
 * 解析 RRULE 字符串成对象（认不出的部分忽略；能不能安全展开由 isSupportedRrule 判定）。
 * UNTIL 两种形态都收：`...Z` → until（UTC 时刻）；无 Z 墙钟 / 8 位日期 → untilWall。
 */
export function parseRrule(text) {
  const out = {
    freq: null, byday: [], bymonthday: [], bymonth: [],
    interval: null, wkst: null, count: null, until: null, untilWall: null,
  }
  for (const part of String(text ?? '').split(';')) {
    const [k, v] = part.split('=')
    if (!k || v === undefined) continue
    const key = k.trim().toUpperCase()
    if (key === 'FREQ') out.freq = v.trim().toUpperCase()
    // BYDAY 保留原记号（'MO' / '1MO' / '-1FR'），序号交给展开器解释
    else if (key === 'BYDAY') {
      out.byday = v.split(',').map((s) => s.trim().toUpperCase()).filter((d) => parseBydayToken(d))
    } else if (key === 'BYMONTHDAY') {
      out.bymonthday = v.split(',').map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 31)
    } else if (key === 'BYMONTH') {
      out.bymonth = v.split(',').map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 12)
    } else if (key === 'INTERVAL') {
      const n = Number(v)
      out.interval = Number.isInteger(n) && n > 0 ? n : null
    } else if (key === 'WKST') {
      const d = v.trim().toUpperCase()
      out.wkst = d in DAY_INDEX ? d : null
    } else if (key === 'COUNT') out.count = Number(v) || null
    else if (key === 'UNTIL') {
      const raw = v.trim()
      out.until = parseIcsUtc(raw)
      if (!out.until) {
        const wall = parseIcsWallValue(raw)
        if (wall) {
          out.untilWall = { year: wall.year, month: wall.month, day: wall.day, hour: wall.hour, minute: wall.minute, second: wall.second }
        } else if (/^\d{8}$/.test(raw)) {
          // 日期型 UNTIL（RFC 5545 允许 8 位日期）：按当日最后一秒算
          out.untilWall = {
            year: Number(raw.slice(0, 4)), month: Number(raw.slice(4, 6)), day: Number(raw.slice(6, 8)),
            hour: 23, minute: 59, second: 59,
          }
        }
      }
    }
  }
  return out
}

function parseIcsUtc(text) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(String(text ?? '').trim())
  if (!m) return null
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]))
}

/**
 * 把规则编译成"某个日历日是否匹配"的判断函数（只看频率/星期/几号，不含 COUNT/UNTIL/EXDATE/RDATE）。
 * 本地钟面展开和事件基准墙钟展开共用同一份语义，避免两处各写一套而走偏。
 * @param {object} rule parseRrule 的结果
 * @param {{year:number, month:number, day:number, weekday:number}} start 开始那天
 */
function compileRuleMatcher(rule, start) {
  const freq = String(rule?.freq ?? '').toUpperCase()
  const interval = Number.isInteger(rule?.interval) && rule.interval > 0 ? rule.interval : 1
  const byday = (Array.isArray(rule?.byday) ? rule.byday : []).map(parseBydayToken).filter(Boolean)
  const bymonthday = Array.isArray(rule?.bymonthday) ? rule.bymonthday : []
  const bymonth = Array.isArray(rule?.bymonth) ? rule.bymonth : []
  /** BYDAY 是否命中：序号在"月"或"年"里数（1MO = 第一个周一；-1FR = 最后一个周五） */
  const bydayMatches = (parts, scope) => byday.some(({ n, day }) => {
    if (DAY_INDEX[day] !== parts.weekday) return false
    if (n === null) return true
    const span = scope === 'year' ? daysInYearOf(parts.year) : daysInMonthOf(parts.year, parts.month)
    const index = scope === 'year' ? dayOfYearOf(parts) : parts.day
    if (n > 0) return Math.ceil(index / 7) === n
    // 倒数第几个：那一天离月末（或年末）还有几个整周
    return Math.ceil((span - index + 1) / 7) === -n
  })

  /** MONTHLY / YEARLY 里"这个月内的哪一天"是否命中（BYMONTHDAY 和 BYDAY 同时出现时取交集） */
  const dayInMonthMatches = (parts) => {
    if (bymonthday.length && !bymonthday.includes(parts.day)) return false
    if (byday.length && !bydayMatches(parts, 'month')) return false
    if (!bymonthday.length && !byday.length && parts.day !== start.day) return false
    return true
  }

  return (parts) => {
    if (!parts) return false
    if (freq === 'MONTHLY') {
      const monthIndex = (parts.year - start.year) * 12 + (parts.month - start.month)
      return monthIndex % interval === 0 && dayInMonthMatches(parts)
    }
    if (freq === 'YEARLY') {
      if ((parts.year - start.year) % interval !== 0) return false
      if (bymonth.length && !bymonth.includes(parts.month)) return false
      // 没写 BYMONTH 的年度序号（一年里第几个星期几）：按 RFC 在"年"里数
      if (byday.length && !bymonth.length) return bydayMatches(parts, 'year')
      if (byday.length || bymonthday.length) return dayInMonthMatches(parts)
      // 裸 YEARLY：沿用开始那天的月日（每年同一天）；读侧 isSupportedRrule 仍会拒绝它
      if (!bymonth.length && parts.month !== start.month) return false
      return parts.day === start.day
    }
    return false
  }
}

/**
 * 以日历周期为单位直接定位查询窗口。COUNT 统计的是排除 EXDATE 之前的实例。
 * 先从 UTC 日期回退两天，覆盖正负时区、夏令时和跨日，再按精确时刻过滤。
 * 日、周无需重放历史。月、年存在闰日及缺少第 31 天的月份，有 COUNT 时才回算历史。
 */
function* occurrenceWalls(rule, start, fromTs) {
  const initial = dayPartsOfWall(start)
  const startDay = epochDayOf(initial)
  if (!Number.isFinite(startDay) || !Number.isFinite(fromTs)) return
  const earliest = Math.max(startDay, Math.floor(fromTs / DAY_MS) - 2)
  const step = Number.isSafeInteger(rule.interval) && rule.interval > 0 ? rule.interval : 1
  const max = rule.count ?? Infinity
  if (rule.freq === 'DAILY') {
    for (let n = Math.ceil((earliest - startDay) / step); n < max; n += 1) {
      if (startDay + n * step > LAST_ICS_DAY) break
      yield wallPlusDays(start, n * step)
    }
    return
  }
  if (rule.freq === 'WEEKLY') {
    const wkst = DAY_INDEX[rule.wkst] ?? DAY_INDEX.MO
    const firstWeek = weekStartEpochDay(initial, wkst)
    const weekdays = rule.byday?.length ? rule.byday.map((s) => DAY_INDEX[s]) : [initial.weekday]
    const offsets = [...new Set(weekdays.filter(Number.isInteger).map((day) => (day - wkst + 7) % 7))].sort((a, b) => a - b)
    if (!offsets.length) return
    const stride = step * 7
    const skip = Math.floor((earliest - firstWeek) / stride)
    // 第一周中早于 DTSTART 的星期不计入 COUNT。
    let seen = skip * offsets.length - offsets.filter((day) => firstWeek + day < startDay).length
    for (let week = firstWeek + skip * stride; week <= LAST_ICS_DAY; week += stride) {
      for (const day of offsets) {
        if (++seen > max || week + day > LAST_ICS_DAY) return
        if (week + day >= earliest) yield wallPlusDays(start, week + day - startDay)
      }
    }
    return
  }
  if (rule.freq !== 'MONTHLY' && rule.freq !== 'YEARLY') return
  const match = compileRuleMatcher(rule, initial)
  const annual = rule.freq === 'YEARLY'
  const first = annual ? start.year : start.year * 12 + start.month - 1
  const query = new Date(earliest * DAY_MS)
  const target = annual ? query.getUTCFullYear() : query.getUTCFullYear() * 12 + query.getUTCMonth()
  const skip = max === Infinity ? Math.max(0, Math.floor((target - first) / step)) : 0
  const months = rule.bymonth?.length ? [...new Set(rule.bymonth)].sort((a, b) => a - b)
    : rule.byday?.length || rule.bymonthday?.length ? Array.from({ length: 12 }, (_, i) => i + 1) : [start.month]
  let seen = 0
  let empty = 0
  const lastPeriod = annual ? 9999 : 10000 * 12 - 1
  for (let period = first + skip * step; period <= lastPeriod; period += step) {
    const year = annual ? period : Math.floor(period / 12)
    const before = seen
    for (const month of annual ? months : [period % 12 + 1]) {
      const days = daysInMonthOf(year, month)
      const firstDay = epochDayOf({ year, month, day: 1 })
      for (let day = 1; day <= days; day += 1) {
        const ordinal = firstDay + day - 1
        if (ordinal < startDay || !match({ year, month, day, weekday: ((ordinal + 4) % 7 + 7) % 7 })) continue
        if (++seen > max) return
        if (ordinal >= earliest) yield { ...start, year, month, day }
      }
    }
    // 完整公历周期都没有合法日期（例如每年 2 月 31 日），之后也不会再命中。
    empty = seen === before ? empty + 1 : 0
    if (empty > (annual ? 400 : 4800)) break
  }
}

/**
 * 展开接下来的若干次。
 * 所有比较都先对齐到 ICS 的秒级精度：DTSTART 带秒（09:00:45）时，
 * 实例和 EXDATE/RDATE 必须逐秒相等，否则 Apple 静默排不掉。
 * @param {{start:Date, rrule:string, exdates?:Date[], rdates?:Date[], from?:Date, limit?:number}} options
 * @returns {Date[]} 升序的发生时间
 */
export function expandOccurrences({ start, rrule, exdates = [], rdates = [], from = new Date(), limit = 10 }) {
  if (!(start instanceof Date) || Number.isNaN(start.getTime())) throw new Error('start 不是合法时间')
  const rule = typeof rrule === 'string' ? parseRrule(rrule) : rrule
  if (!rule.freq) throw new Error('RRULE 里没有 FREQ')

  const excluded = new Set(exdates.map((d) => +toIcsSecond(d)))
  const extras = rdates
    .map((d) => toIcsSecond(d))
    .filter((d) => !Number.isNaN(d.getTime()))
  const fromTs = +toIcsSecond(from)
  // UNTIL 可能是 UTC-Z（until）或无 Z 墙钟（untilWall，来自浮动时间事件）。
  // 展开在本地钟面上做，所以浮动 UNTIL 按本机时区解释成时刻再比较。
  const untilTs = rule.until
    ? +rule.until
    : rule.untilWall
      ? +new Date(rule.untilWall.year, rule.untilWall.month - 1, rule.untilWall.day,
        rule.untilWall.hour, rule.untilWall.minute, rule.untilWall.second)
      : Infinity
  const out = []
  for (const wall of occurrenceWalls(rule, localWallParts(start), fromTs)) {
    const ts = +wallToInstant({ mode: 'floating' }, wall)
    if (ts > untilTs) break
    if (!excluded.has(ts) && ts >= fromTs) {
      out.push(new Date(ts))
      if (out.length >= limit) break
    }
  }
  // RDATE：额外加入的日子（调休上班的周末）
  for (const extra of extras) {
    const ts = +extra
    if (ts < fromTs || ts > untilTs || excluded.has(ts)) continue
    if (!out.some((d) => +d === ts)) out.push(extra)
  }

  return out.sort((a, b) => a - b).slice(0, limit)
}

/** 工作日例外窗口的上限：5 年。规则是无限的，例外不可能也无限生成 */
const MAX_WORKDAY_WINDOW = 366 * 5

/** 日期表和迭代游标都使用无时区的日历日，避免夏令时改变日期差。 */
function parseCalendarDay(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr ?? '').trim())
  if (!m) return null
  const date = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]))
  return date.toISOString().slice(0, 10) === m[0] ? date : null
}

/**
 * 工作日的重复规则：RRULE(周一到周五) + EXDATE(放假日) + RDATE(调休上班日)
 * @param {{start:Date, days?:number, builtin?:object, user?:object,
 *          coverage?:object, timeBase?:object}} options
 *   coverage：builtinWorkdaysRange() 的结果（可选），原样带回给调用方。
 *   M1：工作日修法的边界。RRULE 是无限的，而 EXDATE/RDATE（节假日/调休例外）
 *   只能生成有限窗口。所以：
 *     · 窗口默认 365 天；如果 coverage 有覆盖截止日期，窗口**至少对齐到那一天**
 *       （否则"表里有 2027 数据、例外只到 2026"这种错配会静默漏排）；
 *     · 上限 5 年，防止表写坏了生成几十万条例外；
 *     · 结果里回 exceptionsThrough（例外只生成到哪天），上层要把它说给用户。
 * @returns {{rrule:string, exdates:Date[], rdates:Date[], coverage:object|null, exceptionsThrough:string}}
 */
export function buildWorkdayRecurrence({
  start, days = 365, builtin = {}, user = {}, coverage = null, timeBase = { mode: 'floating' },
} = {}) {
  const at = new Date(start)
  if (Number.isNaN(at.getTime())) throw new Error('start 不是合法时间')
  const wall = wallPartsInTimeBase(at, timeBase)
  const startDay = Date.UTC(wall.year, wall.month - 1, wall.day)
  const dayMs = 86_400_000

  // 窗口对齐实际数据范围（0.1.4 复核 F）：
  //   · 默认 365 天；
  //   · 内置表覆盖截止日、**用户导入表里最晚的日期**都要扫到，否则"表里有
  //     2027-11-22 放假、例外只生成到 2027-11-16"就会静默漏排；
  //   · 上限 5 年，防止数据写坏时生成几十万条例外。
  let totalDays = Math.min(MAX_WORKDAY_WINDOW, Math.max(1, Math.floor(Number(days) || 365)))
  const scanTo = (dateStr) => {
    const end = parseCalendarDay(dateStr)
    if (!end) return
    const needed = (+end - startDay) / dayMs + 1
    if (needed > totalDays) totalDays = Math.min(needed, MAX_WORKDAY_WINDOW)
  }
  if (coverage?.validThrough) scanTo(coverage.validThrough)
  for (const key of Object.keys(user ?? {})) scanTo(key)

  const exdates = []
  const rdates = []
  for (let i = 0; i < totalDays; i += 1) {
    const day = new Date(startDay + i * dayMs)
    const weekday = day.getUTCDay() >= 1 && day.getUTCDay() <= 5
    const { isWorkday } = resolveWorkday(day.toISOString().slice(0, 10), { builtin, user })
    if (isWorkday === null || isWorkday === weekday) continue
    const occurrence = wallToInstant(timeBase, {
      ...wall,
      year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate(),
    })
    if (isWorkday) rdates.push(occurrence)
    else exdates.push(occurrence)
  }

  const lastDay = new Date(startDay + (totalDays - 1) * dayMs)
  return {
    rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=MO',
    exdates,
    rdates,
    coverage: coverage ?? null,
    // dataCoverage：内置调休数据覆盖到哪天（和"本系列例外生成到哪天"是两件事）
    dataCoverage: coverage ? {
      validFrom: coverage.validFrom ?? null,
      validThrough: coverage.validThrough ?? null,
      years: coverage.years ?? [],
      complete: coverage.complete ?? null,
    } : null,
    exceptionsThrough: lastDay.toISOString().slice(0, 10),
  }
}

// ===========================================================================
// 行时间基准 API（0.1.4 复核 B）
// ---------------------------------------------------------------------------
// 一条事件在 ICS 里可能是 UTC-Z / TZID / 浮动时间三种基准之一。读取（listEvents）、
// 下一次预览（面板 / icloud_upcoming）、跳过/恢复（EXDATE 增删）必须共用**事件自身**
// 的基准，而不是电脑本地时区——否则"上海建的每周一 00:30，电脑切到 UTC 后清单错一天，
// 跳过写出系列里不存在的日期"。
//
// 对外三个入口（server.mjs / 面板都该用它们）：
//   timeBasisOfRow(row)                       这条行是什么基准、能不能安全展开
//   expandRowOccurrences(row, {from, limit})  按事件基准展开接下来 N 次（返回时刻）
//   exdateStampForRow(row, occurrence)        按事件基准拼 EXDATE（跳过/恢复用）
// 认不出的复杂规则（BYSETPOS / BYYEARDAY / 负数 BYMONTHDAY / 裸 YEARLY …）：
// supported=false，条目照常显示，但实例级操作必须停用，不能按错的语义算。
// ===========================================================================
const SUPPORTED_RRULE_KEYS = new Set([
  'FREQ', 'BYDAY', 'BYMONTHDAY', 'BYMONTH', 'COUNT', 'UNTIL', 'WKST', 'INTERVAL',
])
const SUPPORTED_FREQS = new Set(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'])

/** 这些 RRULE 部件本身就没法安全展开，单独给一句人话原因（比"暂不支持 X"清楚） */
const REJECTED_RRULE_KEYS = {
  BYSETPOS: '暂不支持 BYSETPOS（"每月最后一个工作日"这类选中第几个的规则没法安全展开）',
  BYYEARDAY: '暂不支持 BYYEARDAY（一年里的第几天）',
  BYWEEKNO: '暂不支持 BYWEEKNO（一年里的第几周）',
  BYHOUR: '暂不支持 BYHOUR（一天里多个时刻）',
  BYMINUTE: '暂不支持 BYMINUTE（一天里多个时刻）',
  BYSECOND: '暂不支持 BYSECOND（一天里多个时刻）',
  RSCALE: '暂不支持 RSCALE（非公历重复）',
  SKIP: '暂不支持 SKIP（非公历重复）',
}

/**
 * 这条 RRULE 能不能安全展开/改实例。
 * 只放行"确定能按 RFC 语义算对"的形状；拿不准的一律拒绝并给原因，
 * 让上层展示条目但停用实例操作（宁可不做，也别按错的语义算）。
 * @returns {{supported:boolean, reason:string|null}}
 */
export function isSupportedRrule(rrule) {
  const text = typeof rrule === 'string' ? rrule : String(rrule?.text ?? '')
  if (!text.trim()) return { supported: true, reason: null }

  const values = new Map()
  for (const rawPart of text.split(';')) {
    const part = rawPart.trim()
    if (!part) continue
    const eq = part.indexOf('=')
    if (eq < 0) return { supported: false, reason: `RRULE 里有认不出的段：${part}` }
    const key = part.slice(0, eq).trim().toUpperCase()
    const value = part.slice(eq + 1).trim()
    if (REJECTED_RRULE_KEYS[key]) return { supported: false, reason: REJECTED_RRULE_KEYS[key] }
    if (!SUPPORTED_RRULE_KEYS.has(key)) return { supported: false, reason: `暂不支持 RRULE 的 ${key}` }
    if (values.has(key)) return { supported: false, reason: `RRULE 里 ${key} 出现了两次` }
    if (!value) return { supported: false, reason: `RRULE 的 ${key} 没有值` }
    values.set(key, value)
  }

  const freq = (values.get('FREQ') ?? '').toUpperCase()
  if (!freq) return { supported: false, reason: 'RRULE 里没有 FREQ' }
  if (!SUPPORTED_FREQS.has(freq)) return { supported: false, reason: `暂不支持 FREQ=${freq}` }

  // INTERVAL：正整数（0 / 负数 / 小数都没法按"每 N 天"解释）
  const intervalRaw = values.get('INTERVAL')
  if (intervalRaw !== undefined) {
    const n = Number(intervalRaw)
    if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647) {
      return { supported: false, reason: `INTERVAL 必须是正整数（现在是 ${intervalRaw}）` }
    }
  }

  const wkst = (values.get('WKST') ?? '').toUpperCase()
  if (wkst && !(wkst in DAY_INDEX)) return { supported: false, reason: `WKST 认不出：${values.get('WKST')}` }

  const countRaw = values.get('COUNT')
  if (countRaw !== undefined && (!/^\d+$/.test(countRaw) || Number(countRaw) < 1)) {
    return { supported: false, reason: `COUNT 必须是正整数（现在是 ${countRaw}）` }
  }

  const byday = []
  const bydayRaw = values.get('BYDAY')
  if (bydayRaw !== undefined) {
    for (const token of bydayRaw.split(',').map((t) => t.trim().toUpperCase()).filter(Boolean)) {
      const parsed = parseBydayToken(token)
      if (!parsed) return { supported: false, reason: `BYDAY 认不出：${token}（序号只能 1~5 或 -1~-5，如 1MO / -1FR）` }
      byday.push(parsed)
    }
    if (!byday.length) return { supported: false, reason: 'BYDAY 没有合法星期' }
    // RFC 5545：序号只用于 MONTHLY / YEARLY；WEEKLY 里写 1MO 没有定义
    if (byday.some((d) => d.n !== null) && (freq === 'DAILY' || freq === 'WEEKLY')) {
      return { supported: false, reason: `BYDAY 带序号（如 1MO）只用于 MONTHLY/YEARLY，不能配 FREQ=${freq}` }
    }
  }

  const bymonthday = []
  const domRaw = values.get('BYMONTHDAY')
  if (domRaw !== undefined) {
    for (const token of domRaw.split(',').map((t) => t.trim()).filter(Boolean)) {
      const n = Number(token)
      if (!Number.isInteger(n)) return { supported: false, reason: `BYMONTHDAY 认不出：${token}` }
      if (n < 0) return { supported: false, reason: '暂不支持负数月份的 BYMONTHDAY（如 -1）' }
      if (n < 1 || n > 31) return { supported: false, reason: `BYMONTHDAY 超出 1~31：${token}` }
      bymonthday.push(n)
    }
    if (!bymonthday.length) return { supported: false, reason: 'BYMONTHDAY 没有合法日期' }
  }

  const bymonth = []
  const monthRaw = values.get('BYMONTH')
  if (monthRaw !== undefined) {
    for (const token of monthRaw.split(',').map((t) => t.trim()).filter(Boolean)) {
      const n = Number(token)
      if (!Number.isInteger(n) || n < 1 || n > 12) return { supported: false, reason: `BYMONTH 超出 1~12：${token}` }
      bymonth.push(n)
    }
    if (!bymonth.length) return { supported: false, reason: 'BYMONTH 没有合法月份' }
  }

  const until = values.get('UNTIL')
  if (until !== undefined && !/^\d{8}(T\d{6}Z?)?$/.test(until.toUpperCase())) {
    return { supported: false, reason: `UNTIL 格式认不出：${until}` }
  }

  // 组合：每种频率只放行一种"必然能展开对"的形状
  const hasByday = byday.length > 0
  const hasDom = bymonthday.length > 0
  const hasMonth = bymonth.length > 0
  if (freq === 'DAILY') {
    if (hasByday) return { supported: false, reason: 'DAILY 和 BYDAY 的组合暂不支持（按星期重复请用 FREQ=WEEKLY）' }
    if (hasDom) return { supported: false, reason: 'DAILY 和 BYMONTHDAY 的组合暂不支持（按几号重复请用 FREQ=MONTHLY）' }
    if (hasMonth) return { supported: false, reason: 'DAILY 和 BYMONTH 的组合暂不支持' }
  }
  if (freq === 'WEEKLY') {
    if (hasDom) return { supported: false, reason: 'WEEKLY 和 BYMONTHDAY 的组合暂不支持' }
    if (hasMonth) return { supported: false, reason: 'WEEKLY 和 BYMONTH 的组合暂不支持' }
  }
  if (freq === 'MONTHLY') {
    if (hasMonth) return { supported: false, reason: 'MONTHLY 和 BYMONTH 的组合暂不支持' }
    if (hasByday && hasDom) return { supported: false, reason: 'MONTHLY 同时带 BYDAY 和 BYMONTHDAY 的组合暂不支持' }
  }
  if (freq === 'YEARLY') {
    if (hasByday && hasDom) return { supported: false, reason: 'YEARLY 同时带 BYDAY 和 BYMONTHDAY 的组合暂不支持' }
    if (hasByday && !hasMonth) return { supported: false, reason: 'YEARLY 的 BYDAY 需要配 BYMONTH（说明是哪个月的第几个星期几）' }
    if (hasDom && !hasMonth) return { supported: false, reason: 'YEARLY 的 BYMONTHDAY 需要配 BYMONTH（说明是哪个月）' }
    if (!hasByday && !hasDom && !hasMonth) {
      return { supported: false, reason: '裸 YEARLY 暂不支持（要用 BYMONTH/BYMONTHDAY/BYDAY 指明具体日子，例如 FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=15）' }
    }
  }
  return { supported: true, reason: null }
}

/** 行里没带 timeBasis 时（老数据/手写对象）从 dtstart 字段兜底推一个 */
function basisFromRowFields(row) {
  const raw = String(row?.dtstartRaw || row?.dtstart || '').trim()
  const wall = parseIcsWallValue(raw)
  if (!wall) return { mode: 'unsupported', tzid: null, offsetMinutes: null, startWall: null, reason: '缺少可解析的 DTSTART' }
  if (wall.utc) return { mode: 'utc', tzid: null, offsetMinutes: 0, startWall: wall }
  const tzid = String(row?.dtstartTzid ?? '').trim()
  if (tzid) {
    const wallMs = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
    return { mode: 'tzid', tzid, offsetMinutes: tzOffsetMinutes(tzid, new Date(wallMs)), startWall: wall }
  }
  return { mode: 'floating', tzid: null, offsetMinutes: null, startWall: wall }
}

/**
 * 一行事件的时间基准 + 规则能不能安全展开。
 * @returns {{mode:'utc'|'tzid'|'floating'|'unsupported', tzid:string|null,
 *            offsetMinutes:number|null, startWall:object|null,
 *            supported:boolean, reason:string|null}}
 */
export function timeBasisOfRow(row) {
  const raw = row?.timeBasis ?? basisFromRowFields(row)
  const support = isSupportedRrule(row?.rrule ?? '')
  const badMode = raw.mode === 'unsupported'
  const reason = badMode ? (raw.reason ?? '这条规则暂不支持展开') : (support.supported ? null : support.reason)
  return { ...raw, supported: !badMode && support.supported, reason }
}

/** 基准墙钟 → 时刻。floating 按本机时区解释（RFC 5545 浮动时间语义） */
function wallToInstant(basis, wall) {
  if (basis.mode === 'utc') {
    return new Date(Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second))
  }
  if (basis.mode === 'tzid') {
    const zoned = zonedWallToDate(basis.tzid, wall)
    if (zoned) return zoned
    if (Number.isFinite(basis.offsetMinutes)) {
      const wallMs = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
      return new Date(wallMs - basis.offsetMinutes * 60_000)
    }
  }
  return new Date(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second)
}

function wallPlusDays(wall, n) {
  const d = new Date(Date.UTC(wall.year, wall.month - 1, wall.day + n))
  return { ...wall, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }
}

function wallWeekday(wall) {
  return new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay()
}

/** 墙钟组件 → 和本地展开同形状的"日历日"（序号/星期判断走同一份 compileRuleMatcher） */
function dayPartsOfWall(wall) {
  return { year: wall.year, month: wall.month, day: wall.day, weekday: wallWeekday(wall) }
}

/**
 * 按**事件自身基准**展开接下来 N 次（面板 / icloud_upcoming / 跳过都用它）。
 * 不支持安全展开的规则返回 []（调用方展示条目但停用实例操作）。
 * @param {object} row listEvents 返回的行
 * @param {{from?:Date|string, limit?:number}} [options]
 * @returns {Date[]} 升序时刻
 */
export function expandRowOccurrences(row, { from = new Date(), before = Infinity, limit = 3 } = {}) {
  const basis = timeBasisOfRow(row)
  if (!basis.supported || !basis.startWall) return []
  const startWall = basis.startWall
  const fromDate = from instanceof Date ? from : new Date(from)
  const fromTs = Number.isNaN(fromDate.getTime()) ? Date.now() : +fromDate
  const exdates = (row?.exdates ?? []).map((d) => +toIcsSecond(d)).filter((n) => Number.isFinite(n))
  const rdates = (row?.rdates ?? []).map((d) => toIcsSecond(d)).filter((d) => !Number.isNaN(d.getTime()))
  const excluded = new Set(exdates)
  const rruleText = String(row?.rrule ?? '').trim()

  if (!rruleText) {
    const at = wallToInstant(basis, startWall)
    return +at >= fromTs && +at < before ? [at] : []
  }
  const rule = parseRrule(rruleText)
  if (!rule.freq) return []
  const untilTs = rule.until
    ? +rule.until
    : rule.untilWall
      ? +wallToInstant(basis, rule.untilWall)
      : Infinity
  const out = []
  for (const wall of occurrenceWalls(rule, startWall, fromTs)) {
    const ts = +wallToInstant(basis, wall)
    if (ts > untilTs || ts >= before) break
    if (!excluded.has(ts) && ts >= fromTs) {
      out.push(new Date(ts))
      if (out.length >= limit) break
    }
  }
  for (const extra of rdates) {
    const ts = +extra
    if (ts < fromTs || ts > untilTs || ts >= before || excluded.has(ts)) continue
    if (!out.some((d) => +d === ts)) out.push(extra)
  }
  return out.sort((a, b) => a - b).slice(0, limit)
}

/**
 * 按**事件自身基准**把一次发生拼接成 EXDATE token（跳过/恢复时写回 ICS 用）。
 * 返回 null = 这条行不能安全操作（复杂规则/坏数据），调用方应拒绝写 EXDATE。
 * @returns {{value:string, params:string, line:string}|null}
 */
export function exdateStampForRow(row, occurrence) {
  const basis = timeBasisOfRow(row)
  if (!basis.supported) return null
  const at = toIcsSecond(occurrence instanceof Date ? occurrence : new Date(occurrence))
  if (Number.isNaN(at.getTime())) return null
  if (basis.mode === 'utc') {
    const value = icsStamp(at)
    return { value, params: '', line: `EXDATE:${value}` }
  }
  if (basis.mode === 'tzid' && basis.tzid) {
    const value = icsWallStamp(dateToZoneWall(at, basis.tzid))
    return { value, params: `;TZID=${basis.tzid}`, line: `EXDATE;TZID=${basis.tzid}:${value}` }
  }
  if (basis.mode === 'floating') {
    const value = icsWallStamp(localWallParts(at))
    return { value, params: '', line: `EXDATE:${value}` }
  }
  return null
}

/**
 * 给一条事件算"接下来 N 次是哪天"。
 * 一次性事件：开始时间还没过就算一次，过了就没有了。
 * 重复事件：按规则展开（EXDATE 排掉、RDATE 加成）。
 * 这是 panel 和 icloud_upcoming 共用的入口，避免两处各写一套。
 * @deprecated 读取侧已改用 expandRowOccurrences（按事件自身时间基准）；
 *   这个函数按"本机钟面"展开，只适合写入侧校验/本地预览。
 */
export function nextForEvent({ start, rrule = '', exdates = [], rdates = [], from = new Date(), limit = 3 }) {
  const s = start instanceof Date ? start : new Date(start)
  if (Number.isNaN(s.getTime())) return []
  if (!rrule) return +s >= +from ? [s] : []
  return expandOccurrences({ start: s, rrule, exdates, rdates, from, limit })
}

/** 序号说法：1MO → 第一个周一，-1FR → 最后一个周五 */
const ORDINAL_NAMES = {
  1: '第一个', 2: '第二个', 3: '第三个', 4: '第四个', 5: '第五个',
  '-1': '最后一个', '-2': '倒数第二个', '-3': '倒数第三个', '-4': '倒数第四个', '-5': '倒数第五个',
}

/** 一个 BYDAY 记号 → 人话（'1MO' → '第一个周一'；'MO' → '每个周一'） */
function describeBydayToken(token) {
  const parsed = parseBydayToken(token)
  if (!parsed) return String(token ?? '')
  const name = DAY_NAMES[parsed.day] ?? parsed.day
  return parsed.n === null ? `每个${name}` : `${ORDINAL_NAMES[parsed.n] ?? `第 ${parsed.n} 个`}${name}`
}

function describeBydayList(rule) {
  return (rule.byday ?? []).map(describeBydayToken).filter(Boolean).join('、')
}

function describeWeekly(rule, interval) {
  const parsed = (rule.byday ?? []).map(parseBydayToken).filter(Boolean)
  if (!parsed.length) return interval > 1 ? `每 ${interval} 周（按开始那天的星期）` : '每周（按开始那天的星期）'
  const isWorkday = parsed.length === 5
    && ['MO', 'TU', 'WE', 'TH', 'FR'].every((d) => parsed.some((p) => p.day === d))
  const days = parsed.map((p) => DAY_NAMES[p.day] ?? p.day).join('、')
  if (interval > 1) return isWorkday ? `每 ${interval} 周的工作日` : `每 ${interval} 周的${days}`
  return isWorkday ? '每个工作日' : `每${days}`
}

function describeMonthly(rule, interval) {
  const prefix = interval > 1 ? `每 ${interval} 个月的` : '每月'
  if ((rule.byday ?? []).length) return `${prefix}${describeBydayList(rule)}`
  if ((rule.bymonthday ?? []).length) {
    const days = rule.bymonthday.map((d) => `${d} 号`).join('、')
    return interval > 1 ? `${prefix} ${days}` : `每月 ${days}`
  }
  return interval > 1 ? `${prefix}同一天（按开始那天）` : '每月同一天（按开始那天）'
}

function describeYearly(rule, interval) {
  const prefix = interval > 1 ? `每 ${interval} 年的` : '每年'
  const months = rule.bymonth ?? []
  const monthdays = rule.bymonthday ?? []
  const bydayTokens = (rule.byday ?? []).filter((t) => parseBydayToken(t))
  if (months.length && bydayTokens.length) {
    const parts = []
    for (const m of months) for (const token of bydayTokens) parts.push(`${m} 月${describeBydayToken(token)}`)
    return `${prefix} ${parts.join('、')}`
  }
  if (months.length && monthdays.length) {
    const parts = []
    for (const m of months) for (const d of monthdays) parts.push(`${m} 月 ${d} 号`)
    return `${prefix} ${parts.join('、')}`
  }
  if (months.length) return `${prefix} ${months.map((m) => `${m} 月`).join('、')}`
  if (bydayTokens.length) return `${prefix} ${bydayTokens.map(describeBydayToken).join('、')}`
  if (monthdays.length) return `${prefix} ${monthdays.map((d) => `${d} 号`).join('、')}`
  return `${prefix}同一天（按开始那天）`
}

/** 把 RRULE 说成人话（面板/消息用） */
export function describeRrule(rrule) {
  const rule = typeof rrule === 'string' ? parseRrule(rrule) : (rrule ?? {})
  const interval = Number.isInteger(rule.interval) && rule.interval > 1 ? rule.interval : 1
  const freq = String(rule.freq ?? '').toUpperCase()
  let text = ''
  if (freq === 'DAILY') text = interval > 1 ? `每 ${interval} 天` : '每天'
  else if (freq === 'WEEKLY') text = describeWeekly(rule, interval)
  else if (freq === 'MONTHLY') text = describeMonthly(rule, interval)
  else if (freq === 'YEARLY') text = describeYearly(rule, interval)
  else text = '按规则重复'

  if (rule.count) text += `，共 ${rule.count} 次`
  if (rule.until) text += `，到 ${rule.until.toLocaleDateString('zh-CN')} 为止`
  else if (rule.untilWall) {
    const w = rule.untilWall
    text += `，到 ${new Date(w.year, w.month - 1, w.day).toLocaleDateString('zh-CN')} 为止`
  }
  return text
}

export { icsUtc, parseIcsUtc }
