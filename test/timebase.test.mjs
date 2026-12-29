/**
 * 时间基准的回归测试（审查报告「高·误删与漏提醒 3」）
 * ============================================================================
 * 这一类错都不抛异常，用户只会觉得"提醒怎么怪怪的"：
 *   1. 星期按 UTC 判断 → 北京早上 07:30 的「工作日」系列错排到周六、漏掉周一
 *   2. 例外抹掉秒 → DTSTART 09:00:45 时 EXDATE 写成 09:00:00，Apple 静默排不掉
 *   3. 内置表只到某一年 → 跨进新年份后 1 月 1 日照样提醒，而且没人知道边界在哪
 * 所以这里只钉三件事：本地钟面展开、逐秒一致、以及覆盖截止日期必须可见。
 * ============================================================================
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildEventIcs, chooseEventTimeBase, describeTimeBase, formatLocal, icsStamp, parseIcsStamp, toIcsSecond,
  updateExdatesIcs,
} from '../lib/caldav.mjs'
import {
  buildRrule, buildWorkdayRecurrence, exdateStampForRow, expandOccurrences, expandRowOccurrences,
  isSupportedRrule, timeBasisOfRow,
} from '../lib/rrule.mjs'
import { resolveWorkday } from '../lib/workdays.mjs'
import {
  BUILTIN_YEAR_TABLES, HOLIDAYS_2026, HOLIDAYS_2027, HOLIDAY_META, HOLIDAY_META_2027,
  builtinWorkdays, builtinWorkdaysRange, holidayYearFiles, isCoveredByRange,
} from '../lib/holidays.mjs'

const pad = (n) => String(n).padStart(2, '0')
/** 本地日历日 YYYY-MM-DD（不是 UTC 日：跨时区时两者会差一天） */
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const hms = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
const DAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

// --------------------------------------------------------------------------- //
// 1. 星期必须按 DTSTART 的本地钟面展开，不是按 UTC
// --------------------------------------------------------------------------- //
test('展开：本地周二 07:30 的「工作日」系列按本地星期排，不错排周六、不漏周一', () => {
  // 2026-11-17 是周二；用本地构造，等价于用户在设置页填「2026-11-17 07:30」
  const start = new Date(2026, 10, 17, 7, 30, 0)
  const r = buildWorkdayRecurrence({ start, days: 30 })
  const out = expandOccurrences({ rrule: r.rrule, start, exdates: r.exdates, rdates: r.rdates, from: start, limit: 12 })

  assert.equal(ymd(out[0]), '2026-11-17', '第一次就是开始那天')
  for (const at of out) {
    assert.equal(hms(at), '07:30:00', '时刻不能被展开放大/缩小')
    assert.ok(at.getDay() >= 1 && at.getDay() <= 5, `${ymd(at)}（${DAY_NAMES[at.getDay()]}）不该出现在工作日系列里`)
  }
  // 周二起的连续五个工作日：周二、三、四、五、下周一（漏周一就是这条挂）
  assert.deepEqual(out.slice(0, 5).map(ymd), [
    '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-23',
  ])
})

test('展开：北京时刻（Event 按 UTC 存）也按本地钟面判断星期', () => {
  // 审查里的原始场景：北京 2026-11-17 07:30 = 2026-11-16T23:30Z（UTC 是周一）
  const start = new Date('2026-11-17T07:30:00+08:00')
  const r = buildWorkdayRecurrence({ start, days: 30 })
  const out = expandOccurrences({ rrule: r.rrule, start, exdates: r.exdates, rdates: r.rdates, from: start, limit: 10 })

  // 任何时区都该成立：时刻不变、本地星期只能是周一~周五
  for (const at of out) {
    assert.equal(hms(at), hms(start))
    assert.ok(at.getDay() >= 1 && at.getDay() <= 5, `${ymd(at)}（${DAY_NAMES[at.getDay()]}）落在周末`)
  }
  // 本机是非 UTC 时区时，UTC 星期和本地星期会分叉 —— 这正是旧实现错排的根因；
  // 分叉时把具体序列也钉住（本机 UTC 时无法复现，跳过这半段）。
  if (start.getDay() !== start.getUTCDay()) {
    assert.equal(start.getUTCDay(), 1, '此时 UTC 星期一，本地星期二')
    assert.deepEqual(expandedDays(out), [
      '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-23',
      '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-30',
    ])
  }
})

/** 本地日历日列表 */
function expandedDays(list) {
  return list.map(ymd)
}

// --------------------------------------------------------------------------- //
// 2. 例外 / RDATE 的秒必须与发生时刻逐秒一致
// --------------------------------------------------------------------------- //
test('工作日例外：DTSTART 09:00:45 时 EXDATE/RDATE 逐秒等于实例，真的排得掉', () => {
  // 用显式 UTC 构造，断言不依赖测试机时区（UTC/NY 下也必须绿）
  const start = new Date('2026-11-17T09:00:45Z')
  const wallAt = (day) => new Date(2026, 10, day, start.getHours(), start.getMinutes(), start.getSeconds())
  const user = { '2026-11-18': 'off', '2026-11-21': 'work' } // 周三放假、周六调休上班
  const r = buildWorkdayRecurrence({ start, days: 30, user })

  const offAt = wallAt(18)
  const workAt = wallAt(21)
  assert.ok(r.exdates.some((d) => +d === +offAt), 'EXDATE 必须精确等于原实例（含秒）')
  assert.ok(r.rdates.some((d) => +d === +workAt), 'RDATE 必须精确等于调休实例（含秒）')
  assert.equal(icsStamp(offAt), icsStamp(r.exdates.find((d) => ymd(d) === '2026-11-18')))
  // 秒没被抹掉（具体 UTC 点随测试机时区变，这里只钉"秒=45"）
  assert.match(icsStamp(offAt), /45Z$/)
  // 旧实现写成 09:00:00，和实例差 45 秒 → 按时间戳精确匹配的 Apple 排不掉
  assert.ok(!r.exdates.some((d) => +d === +wallAt(18).setSeconds(0, 0)))

  const out = expandOccurrences({ rrule: r.rrule, start, exdates: r.exdates, rdates: r.rdates, from: start, limit: 8 })
  assert.ok(!out.some((d) => ymd(d) === '2026-11-18'), '放假那天应当被排掉')
  assert.ok(out.every((d) => d.getSeconds() === 45 && hms(d) === hms(start)))
})

test('毫秒按 ICS 秒级精度对齐：DTSTART 带毫秒也不会让 EXDATE 差 0.x 秒', () => {
  const start = new Date(2026, 10, 17, 9, 0, 45, 600)
  const r = buildWorkdayRecurrence({ start, days: 10, user: { '2026-11-18': 'off' } })
  assert.equal(r.exdates[0].getMilliseconds(), 0)
  assert.equal(+r.exdates[0], +new Date(2026, 10, 18, 9, 0, 45))

  // 调用方塞进来的带毫秒 EXDATE（例如从别处反序列化）也按秒对齐比较
  const withMs = [new Date(2026, 10, 19, 9, 0, 45, 400)]
  const out = expandOccurrences({ start, rrule: 'FREQ=DAILY', exdates: withMs, from: start, limit: 5 })
  assert.ok(out.every((d) => d.getMilliseconds() === 0))
  assert.ok(!out.some((d) => ymd(d) === '2026-11-19'), '秒对齐后带毫秒的 EXDATE 也应排掉实例')

  assert.equal(icsStamp(toIcsSecond(new Date(2026, 10, 17, 9, 0, 45, 987))), icsStamp(new Date(2026, 10, 17, 9, 0, 45)))
})

test('buildEventIcs：DTSTART / EXDATE / RDATE 三者秒一致（Apple 才排得掉）', () => {
  // 默认基准是 UTC-Z；期望值一律用 icsStamp 从同一实例算，不写死北京换算结果
  const start = new Date('2026-11-17T01:00:45Z')
  const r = buildWorkdayRecurrence({ start, days: 10, user: { '2026-11-18': 'off', '2026-11-21': 'work' } })
  const ics = buildEventIcs({
    uid: 'u-timebase', title: '打卡', start, rrule: r.rrule, exdates: r.exdates, rdates: r.rdates,
  })
  const unfolded = ics.replace(/\r\n /g, '')
  const line = (name) => unfolded.split('\r\n').find((l) => l.startsWith(`${name}:`))
  assert.equal(line('DTSTART'), `DTSTART:${icsStamp(start)}`)
  assert.match(line('DTSTART'), /45Z$/, 'DTSTART 的秒被抹了')
  assert.deepEqual(line('EXDATE').slice('EXDATE:'.length).split(','), r.exdates.map(icsStamp))
  assert.deepEqual(line('RDATE').slice('RDATE:'.length).split(','), r.rdates.map(icsStamp))
})

test('formatLocal：带秒的时刻显示到秒，整分不多显示 :00', () => {
  assert.match(formatLocal(new Date(2026, 10, 17, 9, 0, 45)), /09:00:45/)
  assert.doesNotMatch(formatLocal(new Date(2026, 10, 17, 9, 0, 0)), /09:00:00/)
})

// --------------------------------------------------------------------------- //
// 3. 内置表按年份合并 + 覆盖截止日期必须可见
// --------------------------------------------------------------------------- //
test('内置表：2026 + 2027 合并，覆盖截止日期是 2027-12-31', () => {
  const table = builtinWorkdays()
  assert.equal(table['2026-10-01'], 'off', '2026 国庆仍在')
  assert.equal(table['2027-01-01'], 'off', '2027 元旦必须收录')
  assert.equal(table['2027-10-04'], 'off', '2027 国庆必须收录')
  assert.equal(table['2027-10-09'], 'work', '2027 国庆调休必须收录')
  assert.equal(table['2027-01-31'], 'work', '2027 春节调休必须收录')

  const range = builtinWorkdaysRange()
  assert.deepEqual(range.years, [2026, 2027])
  assert.equal(range.validFrom, '2026-01-01')
  assert.equal(range.validThrough, '2027-12-31')
  assert.equal(range.complete, true)
  assert.deepEqual(range.gaps, [])
  assert.deepEqual(range.unregisteredYears, [])
  assert.match(range.label, /内置节假日表覆盖 2026-01-01 ~ 2027-12-31/)
  assert.match(range.hint, /2027-12-31/)
  assert.equal(isCoveredByRange(range, '2026-01-01'), true)
  assert.equal(isCoveredByRange(range, '2027-12-31'), true)
  assert.equal(isCoveredByRange(range, '2028-01-01'), false)
  assert.equal(isCoveredByRange(range, '不是日期'), false)
})

test('内置表：磁盘上的年度表文件都必须登记（加了 2028 却忘了合并会红）', () => {
  const registered = BUILTIN_YEAR_TABLES.map((t) => t.year)
  assert.ok(registered.includes(2026) && registered.includes(2027))
  for (const year of holidayYearFiles()) {
    assert.ok(registered.includes(year), `lib/holidays-${year}.mjs 没登记进 BUILTIN_YEAR_TABLES`)
  }
})

test('2027 表：日期合法、off 都在工作日、work 都在周末（与 2026 同口径）', () => {
  const weekdayOf = (dateStr) => {
    const [y, m, d] = dateStr.split('-').map(Number)
    const dt = new Date(Date.UTC(y, m - 1, d))
    assert.equal(`${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`, dateStr, `日期不存在：${dateStr}`)
    return dt.getUTCDay()
  }
  for (const [date, kind] of Object.entries(HOLIDAYS_2027)) {
    assert.match(date, /^\d{4}-\d{2}-\d{2}$/, `日期格式不对：${date}`)
    const wd = weekdayOf(date)
    const isWeekend = wd === 0 || wd === 6
    if (kind === 'off') assert.equal(isWeekend, false, `${date} 是周末，"放假"是多余条目`)
    else if (kind === 'work') assert.equal(isWeekend, true, `${date} 是工作日，"调休上班"是多余条目`)
    else assert.fail(`未知类型 ${kind} @ ${date}`)
  }
  // 和 Lead 核实的官方安排对齐（元旦 / 国庆 / 国庆调休）
  assert.equal(HOLIDAYS_2027['2027-01-01'], 'off')
  assert.equal(HOLIDAYS_2027['2027-10-04'], 'off')
  assert.equal(HOLIDAYS_2027['2027-10-09'], 'work')
  assert.equal(HOLIDAY_META_2027.year, 2027)
  assert.match(HOLIDAY_META_2027.source, /国务院办公厅 2027 年部分节假日安排/)
})

test('内置表：注入假 2028 表 → 跨年合并生效、覆盖截止顺延到 2028-12-31', () => {
  const fake2028 = { '2028-01-03': 'off', '2028-01-08': 'work' } // 周一放假、周六上班（仅为结构测试）
  const yearTables = [...BUILTIN_YEAR_TABLES, { year: 2028, meta: { year: 2028 }, table: fake2028 }]
  const range = builtinWorkdaysRange({ yearTables })

  assert.equal(range.table['2026-10-01'], 'off', '旧年份仍然在')
  assert.equal(range.table['2027-01-01'], 'off', '跨年合并保留 2027')
  assert.equal(range.table['2028-01-03'], 'off', '新年份并进来了')
  assert.deepEqual(range.years, [2026, 2027, 2028])
  assert.equal(range.validThrough, '2028-12-31')
  assert.equal(range.complete, true)
  assert.equal(isCoveredByRange(range, '2028-01-03'), true)
  assert.deepEqual(range.conflicts, [])
})

test('内置表：2027 表缺失时明确降级（覆盖截止 2026-12-31，并暴露表外日期的漏排）', () => {
  const only2026 = [{ year: 2026, meta: HOLIDAY_META, table: HOLIDAYS_2026 }]
  const range = builtinWorkdaysRange({ yearTables: only2026 })

  assert.deepEqual(range.years, [2026])
  assert.equal(range.validThrough, '2026-12-31')
  assert.match(range.hint, /2026-12-31/, 'UI 要能显示"覆盖到哪天"')
  assert.equal(isCoveredByRange(range, '2026-12-31'), true)
  assert.equal(isCoveredByRange(range, '2027-01-01'), false)

  // 降级行为是"按默认作息猜"，不是静默正确：2027-01-01（周五）会被当成上班日
  const resolved = resolveWorkday('2027-01-01', { builtin: range.table })
  assert.equal(resolved.isWorkday, true)
  assert.equal(resolved.source, 'default')

  // 把这个已知边界钉住：只有 2026 表时，2027-01-01 会被排进工作日系列（所以必须提示覆盖截止）
  const start = new Date(2026, 11, 28, 9, 0, 0) // 本地 2026-12-28 周一
  const wr = buildWorkdayRecurrence({ start, days: 10, builtin: range.table, coverage: range })
  const out = expandOccurrences({ rrule: wr.rrule, start, exdates: wr.exdates, rdates: wr.rdates, from: start })
  assert.ok(out.some((d) => ymd(d) === '2027-01-01'), '表缺失时它会漏排（旧行为复现）')
  assert.equal(wr.coverage.validThrough, '2026-12-31', '覆盖截止日期要跟着结果一起返回')
})

test('内置表：合并 2027 后，跨年工作日系列正确排除 2027-01-01（元旦）', () => {
  const range = builtinWorkdaysRange()
  const start = new Date(2026, 11, 28, 9, 0, 0) // 本地 2026-12-28 周一
  const wr = buildWorkdayRecurrence({ start, days: 12, builtin: range.table, coverage: range })
  const out = expandOccurrences({ rrule: wr.rrule, start, exdates: wr.exdates, rdates: wr.rdates, from: start, limit: 12 })
  const days = out.map(ymd)

  assert.ok(wr.exdates.some((d) => ymd(d) === '2027-01-01'), '2027 元旦必须进 EXDATE')
  assert.ok(!days.includes('2027-01-01'), '元旦不该提醒')
  assert.ok(days.includes('2027-01-04'), '假期后的周一应当照常提醒（1/4 不是调休）')
  assert.equal(wr.coverage.validThrough, '2027-12-31')
})

test('M1：工作日例外窗口对齐内置表覆盖范围，并返回 exceptionsThrough', () => {
  const range = builtinWorkdaysRange()
  const start = new Date(2026, 10, 13, 9, 0, 0) // 本地 2026-11-13
  // 365 天只到 2027-11-13，覆盖表到 2027-12-31 → 窗口必须自动拉长，否则 12 月的例外会静默漏排
  const wr = buildWorkdayRecurrence({ start, days: 365, builtin: range.table, coverage: range })
  assert.equal(wr.exceptionsThrough, range.validThrough, '例外窗口必须覆盖到内置表截止日')
  assert.ok(wr.exdates.some((d) => ymd(d) === '2027-10-01'), '拉长窗口后 2027 国庆应进 EXDATE')

  // 没有 coverage 信息时窗口还是默认 365 天（无法知道表外还有什么）
  const plain = buildWorkdayRecurrence({ start, days: 365 })
  assert.equal(plain.exceptionsThrough, ymd(new Date(2026, 10, 13 + 364)))
  assert.equal(plain.coverage, null)

  // 上限 5 年：表写坏了也不会生成无限例外
  const far = buildWorkdayRecurrence({ start, days: 365, coverage: { validThrough: '2040-12-31' } })
  assert.ok(far.exceptionsThrough <= '2031-12-31', `窗口上限失效：${far.exceptionsThrough}`)
  assert.ok(far.exceptionsThrough > '2031-01-01')
})

// ===========================================================================
// H1（0.1.3）：写给 iCloud 的 ICS 必须按"本地墙钟"解释 RRULE
// ---------------------------------------------------------------------------
// 验收方式：**独立解析 ICS 文本 + 独立展开**，不复用 lib 里的 expandOccurrences。
// 如果写入侧和本地预览侧用的是同一份坏逻辑，上面那些测试就发现不了 H1 ——
// 这里等于用第三个实现（按 RFC 语义）对一遍账。
// ===========================================================================

const MINUTE = 60_000
const DAY_CODES = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

/** 展开 ICS 逻辑行（续行以空格开头） */
function icsLines(ics) {
  const out = []
  for (const line of String(ics).replace(/\r\n/g, '\n').split('\n')) {
    if (line === '') continue
    if (line.startsWith(' ') && out.length) out[out.length - 1] += line.slice(1)
    else out.push(line)
  }
  return out
}

/** 'NAME;PARAM=x:value' → { name, params, value }（独立实现，不依赖 lib） */
function icsProp(line) {
  const colon = line.indexOf(':')
  if (colon < 0) return null
  const [name, ...rawParams] = line.slice(0, colon).split(';')
  const params = {}
  for (const part of rawParams) {
    const eq = part.indexOf('=')
    if (eq > 0) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1)
  }
  return { name: name.toUpperCase(), params, value: line.slice(colon + 1) }
}

function icsWall(value) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(String(value).trim())
  if (!m) return null
  return {
    y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]),
    h: Number(m[4]), mi: Number(m[5]), s: Number(m[6]), utc: m[7] === 'Z',
  }
}

function icsOffsetMinutes(text) {
  const m = /^([+-])(\d{2})(\d{2})$/.exec(String(text).trim())
  return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : null
}

function wallDayKey(w) { return `${w.y}-${pad(w.mo)}-${pad(w.d)}` }
function wallWeekday(w) { return new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay() }
function wallPlusDays(w, n) {
  const d = new Date(Date.UTC(w.y, w.mo - 1, w.d + n))
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: w.h, mi: w.mi, s: w.s, utc: w.utc }
}

/** 时刻 → 北京时间（测试断言"手机上会是哪一天"用，与时区无关） */
function beijingOf(ms) {
  const d = new Date(ms + 8 * 3600_000)
  return {
    key: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`,
    weekday: d.getUTCDay(),
    hms: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`,
  }
}

/**
 * 独立展开器：按 RFC 语义解释 DTSTART 的时间基准 + RRULE + EXDATE/RDATE。
 * 返回的 walls 是"该时间基准下的墙钟日期"——用户日历上看到的就是这个。
 * instants：TZID/UTC 基准时给出真实时刻（用于换算成北京时间验证"手机上是哪天"）。
 */
function independentExpand(ics, { limit = 20 } = {}) {
  const lines = icsLines(ics)

  // 1) VTIMEZONE：只认我们写出去的"全年固定偏移"形态
  const vtimezones = {}
  let tz = null
  for (const line of lines) {
    const p = icsProp(line)
    if (!p) continue
    if (p.name === 'BEGIN' && p.value === 'VTIMEZONE') { tz = {}; continue }
    if (p.name === 'END' && p.value === 'VTIMEZONE' && tz) {
      if (tz.tzid && tz.offset !== undefined && tz.offset !== null) vtimezones[tz.tzid] = tz.offset
      tz = null
      continue
    }
    if (!tz) continue
    if (p.name === 'TZID') tz.tzid = p.value.trim()
    if (p.name === 'TZOFFSETTO' && tz.offset === undefined) tz.offset = icsOffsetMinutes(p.value)
  }

  // 2) VEVENT（只在事件块里找属性，VTIMEZONE 里也有 DTSTART/RRULE）
  const begin = lines.findIndex((l) => /^BEGIN:VEVENT$/i.test(l))
  if (begin < 0) throw new Error('ICS 里没有 VEVENT')
  const end = lines.findIndex((l, i) => i > begin && /^END:VEVENT$/i.test(l))
  const props = lines.slice(begin + 1, end < 0 ? lines.length : end).map(icsProp).filter(Boolean)
  const one = (name) => props.find((p) => p.name === name) ?? null
  const all = (name) => props.filter((p) => p.name === name)

  const dtstart = one('DTSTART')
  if (!dtstart) throw new Error('ICS 里没有 DTSTART')
  const startWall = icsWall(dtstart.value)
  if (!startWall) throw new Error(`DTSTART 解析不了：${dtstart.value}`)
  const tzid = dtstart.params.TZID ?? null
  let basis
  if (startWall.utc) basis = 'utc'
  else if (tzid) {
    if (!(tzid in vtimezones)) throw new Error(`VTIMEZONE 里没有 ${tzid} 的 TZOFFSETTO（BYDAY 会按错的基准解释）`)
    basis = `tzid:${tzid}`
  } else basis = 'floating'

  const tzOffset = basis.startsWith('tzid:') ? vtimezones[tzid] : 0
  /** 墙钟 → 真实时刻（浮动时间没有时区，只能当作墙钟本身比较） */
  const instantOfWall = (w) => {
    const wallMs = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s)
    if (basis === 'utc') return w.utc ? wallMs : wallMs
    if (basis.startsWith('tzid:')) return wallMs - tzOffset * MINUTE
    return wallMs
  }
  const tokenOf = (prop) => prop.value.split(',').map((t) => t.trim()).filter(Boolean).map((value) => {
    const w = icsWall(value)
    if (!w) return null
    const ptr = prop.params.TZID ? vtimezones[prop.params.TZID] : null
    const wallMs = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s)
    const ms = w.utc ? wallMs : (ptr !== null && ptr !== undefined ? wallMs - ptr * MINUTE : wallMs)
    return { value, wall: w, ms }
  }).filter(Boolean)

  const excluded = new Set(all('EXDATE').flatMap(tokenOf).map((t) => t.ms))
  const extras = all('RDATE').flatMap(tokenOf)

  // 3) RRULE：参数顺序不固定（Apple 读回会重排），按名字取
  const rruleProp = one('RRULE')
  if (!rruleProp) throw new Error('ICS 里没有 RRULE')
  const rule = {}
  for (const part of rruleProp.value.split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0) rule[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1)
  }
  const byday = rule.BYDAY ? rule.BYDAY.split(',') : []
  const bymonthday = rule.BYMONTHDAY ? rule.BYMONTHDAY.split(',').map(Number) : []
  const count = rule.COUNT ? Number(rule.COUNT) : Infinity
  const untilWall = rule.UNTIL ? icsWall(rule.UNTIL) : null
  const untilMs = untilWall ? Date.UTC(untilWall.y, untilWall.mo - 1, untilWall.d, untilWall.h, untilWall.mi, untilWall.s) : Infinity

  const matches = (w) => {
    if (rule.FREQ === 'DAILY') return true
    if (rule.FREQ === 'WEEKLY') {
      const days = byday.length ? byday : [DAY_CODES[wallWeekday(startWall)]]
      return days.includes(DAY_CODES[wallWeekday(w)])
    }
    if (rule.FREQ === 'MONTHLY') {
      const doms = bymonthday.length ? bymonthday : [startWall.d]
      return doms.includes(w.d)
    }
    return false
  }

  const walls = []
  let seen = 0
  for (let i = 0; i < 366 * 5 && walls.length < limit; i += 1) {
    const cand = wallPlusDays(startWall, i)
    if (!matches(cand)) continue
    seen += 1
    if (seen > count) break
    const ms = instantOfWall(cand)
    if (ms > untilMs) break
    if (excluded.has(ms)) continue
    walls.push({ wall: cand, ms })
  }
  for (const extra of extras) {
    if (extra.ms > untilMs || excluded.has(extra.ms)) continue
    if (!walls.some((w) => w.ms === extra.ms)) walls.push({ wall: extra.wall, ms: extra.ms })
  }
  walls.sort((a, b) => a.ms - b.ms)

  return {
    basis,
    tzid,
    vtimezones,
    dtstart,
    rule,
    walls: walls.slice(0, limit).map((w) => w.wall),
    instants: basis === 'floating' ? null : walls.slice(0, limit).map((w) => w.ms),
    exdateProps: all('EXDATE'),
    rdateProps: all('RDATE'),
    text: lines.join('\n'),
  }
}

/** 从工具参数选出的基准写 ICS（生产路径就是 putEvent 里这一步） */
const icsFor = ({ start, rrule, exdates = [], rdates = [], timeBase = null }) => buildEventIcs({
  uid: 'h1', title: '打卡', start, rrule, exdates, rdates, timeBase,
})

test('H1：北京周二 07:30 工作日系列的 ICS，独立展开后是周二~周五 + 下周一，绝不出现周六', () => {
  // 用本地构造 = 用户填「周二 07:30」；本机在 UTC+8 时这就是北京周二 07:30。
  const start = new Date(2026, 10, 17, 7, 30, 0)
  const wr = buildWorkdayRecurrence({ start, days: 30 }) // 默认周一到周五
  const timeBase = chooseEventTimeBase(start)
  const expanded = independentExpand(icsFor({ start, rrule: wr.rrule, exdates: wr.exdates, rdates: wr.rdates, timeBase }), { limit: 12 })
  const dates = expanded.walls.map(wallDayKey)

  assert.deepEqual(dates.slice(0, 5), ['2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-23'])
  for (const w of expanded.walls) {
    assert.ok(wallWeekday(w) >= 1 && wallWeekday(w) <= 5, `${wallDayKey(w)} 落在周末（BYDAY 基准错了）`)
  }
  assert.ok(!dates.includes('2026-11-21'), '周六不该出现（旧 UTC 基准的典型错误）')

  // 本机不是 UTC 时，北京 07:30 的 UTC 星期与本地星期不同 —— 这时再写 UTC-Z 就是 H1。
  if (start.getDay() !== start.getUTCDay()) {
    assert.notEqual(expanded.basis, 'utc', '这种时刻写 UTC-Z 会让 BYDAY 按 UTC 星期解释')
  }
  // TZID 路线：VTIMEZONE 必须声明同一 TZID 的 +0800（BYDAY 才落在本地日历上）
  if (expanded.basis === `tzid:${TZID_ASIA_SHANGHAI}`) {
    assert.equal(expanded.vtimezones[TZID_ASIA_SHANGHAI], 480)
    assert.equal(expanded.dtstart.params.TZID, TZID_ASIA_SHANGHAI)
    // 再按"手机上看到的北京时间"核一遍：绝不出现周六
    for (const ms of expanded.instants) {
      const bj = beijingOf(ms)
      assert.ok(bj.weekday >= 1 && bj.weekday <= 5, `北京 ${bj.key} 落在周末`)
    }
  }
})

const TZID_ASIA_SHANGHAI = 'Asia/Shanghai'

test('H1：每周一 00:30 的系列（跨 UTC 日界）——独立展开必须都是周一/周三', () => {
  // 北京周一 00:30 = 周日 16:30Z；旧实现写 UTC-Z 会把 BYDAY=MO 解释成 UTC 周一 → 北京周二
  const start = new Date(2026, 10, 16, 0, 30, 0) // 本地周一 00:30（UTC+8 即北京周一 00:30）
  const rrule = buildRrule({ freq: 'WEEKLY', byday: ['MO', 'WE'] })
  const timeBase = chooseEventTimeBase(start)
  const expanded = independentExpand(icsFor({ start, rrule, timeBase }), { limit: 6 })

  assert.deepEqual(expanded.walls.map(wallDayKey), [
    '2026-11-16', '2026-11-18', '2026-11-23', '2026-11-25', '2026-11-30', '2026-12-02',
  ])
  for (const w of expanded.walls) assert.ok([1, 3].includes(wallWeekday(w)), `${wallDayKey(w)} 不是周一/周三`)
  if (expanded.instants) {
    for (const ms of expanded.instants) {
      const bj = beijingOf(ms)
      assert.ok([1, 3].includes(bj.weekday), `北京 ${bj.key} 不是周一/周三（BYDAY 基准错）`)
    }
  }
})

test('H1：每月 1 号 00:30 的系列（跨 UTC 日界）——独立展开必须都是"某月 1 号"', () => {
  // 北京 12-01 00:30 = 11-30 16:30Z；旧实现写 UTC-Z 会把 BYMONTHDAY=1 解释成 UTC 1 号 → 北京 2 号
  const start = new Date(2026, 11, 1, 0, 30, 0) // 本地 12-01 00:30（UTC+8 即北京 12-01 00:30）
  const rrule = buildRrule({ freq: 'MONTHLY', bymonthday: [1] })
  const timeBase = chooseEventTimeBase(start)
  const expanded = independentExpand(icsFor({ start, rrule, timeBase }), { limit: 4 })

  assert.deepEqual(expanded.walls.map(wallDayKey), ['2026-12-01', '2027-01-01', '2027-02-01', '2027-03-01'])
  for (const w of expanded.walls) assert.equal(w.d, 1, `${wallDayKey(w)} 不是 1 号`)
  if (expanded.instants) {
    for (const ms of expanded.instants) assert.equal(beijingOf(ms).key.slice(8), '01', '北京日期不是 1 号（BYMONTHDAY 基准错）')
  }
})

test('H1：三种时间基准都能正确序列化（TZID 带 VTIMEZONE / 浮动时间 / UTC-Z）', () => {
  // TZID：北京时刻 + 显式 +0800
  const bjStart = new Date('2026-11-17T07:30:00+08:00')
  const tzidIcs = icsFor({
    start: bjStart,
    rrule: 'FREQ=WEEKLY;BYDAY=TU;WKST=MO',
    exdates: [new Date('2026-11-24T07:30:00+08:00')],
    timeBase: { mode: 'tzid', tzid: TZID_ASIA_SHANGHAI, offsetMinutes: 480 },
  })
  assert.match(tzidIcs, /DTSTART;TZID=Asia\/Shanghai:20261117T073000/)
  assert.match(tzidIcs, /EXDATE;TZID=Asia\/Shanghai:20261124T073000/)
  assert.match(tzidIcs, /BEGIN:VTIMEZONE/)
  assert.match(tzidIcs, /TZOFFSETTO:\+0800/)
  const tzidExp = independentExpand(tzidIcs, { limit: 3 })
  assert.equal(tzidExp.basis, `tzid:${TZID_ASIA_SHANGHAI}`)
  assert.deepEqual(tzidExp.walls.map(wallWeekday), [2, 2, 2])
  for (const ms of tzidExp.instants) assert.equal(beijingOf(ms).hms, '07:30')

  // 浮动时间：本机墙钟 07:30，无 Z 无 TZID
  const floatStart = new Date(2026, 10, 17, 7, 30, 0) // 本机周二 07:30
  const floatIcs = icsFor({ start: floatStart, rrule: 'FREQ=WEEKLY;BYDAY=TU;WKST=MO', timeBase: { mode: 'floating', tzid: null, offsetMinutes: 0 } })
  assert.match(floatIcs, /DTSTART:20261117T073000\r\n/)
  assert.doesNotMatch(floatIcs, /DTSTART[^:]*Z/) // DTSTART 不能带 Z
  assert.doesNotMatch(floatIcs, /DTSTART;TZID/) // 也不能带 TZID
  const floatExp = independentExpand(floatIcs, { limit: 3 })
  assert.equal(floatExp.basis, 'floating')
  assert.deepEqual(floatExp.walls.map(wallWeekday), [2, 2, 2])
  assert.deepEqual(floatExp.walls.map(wallDayKey), ['2026-11-17', '2026-11-24', '2026-12-01'])

  // UTC-Z：UTC 机器上本地就是 UTC，BYDAY 按 UTC 星期即本地星期
  const utcStart = new Date(Date.UTC(2026, 10, 17, 7, 30, 0))
  const utcIcs = icsFor({ start: utcStart, rrule: 'FREQ=WEEKLY;BYDAY=TU;WKST=MO', timeBase: { mode: 'utc', tzid: null, offsetMinutes: 0 } })
  assert.match(utcIcs, /DTSTART:20261117T073000Z/)
  const utcExp = independentExpand(utcIcs, { limit: 3 })
  assert.equal(utcExp.basis, 'utc')
  assert.deepEqual(utcExp.walls.map(wallWeekday), [2, 2, 2])
})

test('H1：TZID 事件的 EXDATE/RDATE 与 DTSTART 同基准（独立展开排除生效）', () => {
  // 显式 +08 构造事件与例外：TZID 序列化按上海墙钟换算，断言与测试机时区无关
  const timeBase = { mode: 'tzid', tzid: TZID_ASIA_SHANGHAI, offsetMinutes: 480 }
  const start = new Date('2026-11-17T07:30:00+08:00') // 上海周二 07:30
  const offAt = new Date('2026-11-18T07:30:00+08:00') // 周三放假
  const workAt = new Date('2026-11-21T07:30:00+08:00') // 周六调休上班
  const ics = icsFor({
    start,
    rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=MO',
    exdates: [offAt],
    rdates: [workAt],
    timeBase,
  })
  assert.match(ics, /EXDATE;TZID=Asia\/Shanghai:20261118T073000/)
  assert.match(ics, /RDATE;TZID=Asia\/Shanghai:20261121T073000/)

  const expanded = independentExpand(ics, { limit: 8 })
  const dates = expanded.walls.map(wallDayKey)
  assert.ok(!dates.includes('2026-11-18'), '放假那天必须被 EXDATE 排掉')
  assert.ok(dates.includes('2026-11-21'), '调休上班的周六必须由 RDATE 加进来')
})

test('读取侧：parseIcsStamp 认 UTC-Z / TZID / 浮动 / 整行属性', () => {
  assert.equal(parseIcsStamp('20261117T073000Z').toISOString(), '2026-11-17T07:30:00.000Z')
  assert.equal(parseIcsStamp('20261117T073000', { tzid: TZID_ASIA_SHANGHAI }).toISOString(), '2026-11-16T23:30:00.000Z')
  assert.equal(parseIcsStamp('20261117T073000', { offsetMinutes: 480 }).toISOString(), '2026-11-16T23:30:00.000Z')
  assert.equal(
    parseIcsStamp('DTSTART;TZID=Asia/Shanghai:20261117T073000').toISOString(),
    '2026-11-16T23:30:00.000Z',
  )
  // 浮动时间：按本机时区解释（用户在自己电脑上看到的就是这个墙钟）
  const floating = parseIcsStamp('20261117T073000')
  assert.equal(ymd(floating), '2026-11-17')
  assert.equal(hms(floating), '07:30:00')
  // IANA 时区优先走运行时 tzdata（能区分夏令时），VTIMEZONE 兜底偏移不能盖过它
  assert.equal(
    parseIcsStamp('20260715T073000', { tzid: 'America/New_York', offsetMinutes: -300 }).toISOString(),
    '2026-07-15T11:30:00.000Z',
    '7 月纽约是 EDT(-4)，不能被兜底的 -5 盖掉',
  )
  assert.equal(parseIcsStamp('乱七八糟'), null)
  assert.equal(parseIcsStamp(''), null)
})

test('跳过：TZID 事件的 EXDATE 仍写 TZID 形式，且按时刻生效', () => {
  const start = new Date('2026-11-17T07:30:00+08:00')
  const wr = buildWorkdayRecurrence({ start, days: 10 })
  const timeBase = { mode: 'tzid', tzid: TZID_ASIA_SHANGHAI, offsetMinutes: 480 }
  const ics = icsFor({ start, rrule: wr.rrule, timeBase })
  const skipAt = new Date('2026-11-19T07:30:00+08:00')

  const skipped = updateExdatesIcs(ics, { add: [skipAt] })
  assert.match(skipped, /EXDATE;TZID=Asia\/Shanghai:20261119T073000/)
  const expanded = independentExpand(skipped, { limit: 5 })
  assert.ok(!expanded.walls.map(wallDayKey).includes('2026-11-19'), '跳过后不该再出现这一天')

  const restored = updateExdatesIcs(skipped, { remove: [skipAt] })
  assert.doesNotMatch(restored, /EXDATE/)
  const back = independentExpand(restored, { limit: 5 })
  assert.ok(back.walls.map(wallDayKey).includes('2026-11-19'), '恢复后这一天要回来')
})

// --------------------------------------------------------------------------- //
// 5. 0.2 扩展的规则（序号 BYDAY / YEARLY / INTERVAL）也必须按事件自身基准展开
// --------------------------------------------------------------------------- //
// 这些日子是手工按日历算的：2026-11-02 一、2026-12-07 一、2027-01-04 一；
// 2026-11-27 五、2026-12-25 五、2027-01-29 五；5 月第二个周日 2026-05-10…
test('0.2：UTC 基准的「每月第一个周一」按时区无关的时刻展开，EXDATE 仍写 Z', () => {
  const row = { dtstartRaw: '20261102T010000Z', rrule: 'FREQ=MONTHLY;BYDAY=1MO' }
  const basis = timeBasisOfRow(row)
  assert.equal(basis.mode, 'utc')
  assert.equal(basis.supported, true)

  const next = expandRowOccurrences(row, { from: new Date('2026-11-01T00:00:00Z'), limit: 3 })
  assert.deepEqual(next.map((d) => d.toISOString()), [
    '2026-11-02T01:00:00.000Z',
    '2026-12-07T01:00:00.000Z',
    '2027-01-04T01:00:00.000Z',
  ])
  assert.equal(exdateStampForRow(row, next[1]).line, 'EXDATE:20261207T010000Z')
})

test('0.2：TZID 基准的「每两周的周一 00:30」按上海墙钟算，EXDATE 写系列里真实存在的日期', () => {
  const row = {
    dtstartRaw: '20261116T003000',
    dtstartTzid: TZID_ASIA_SHANGHAI,
    rrule: 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;WKST=MO',
  }
  const basis = timeBasisOfRow(row)
  assert.equal(basis.mode, 'tzid')
  assert.equal(basis.supported, true)

  const next = expandRowOccurrences(row, { from: new Date('2026-11-01T00:00:00Z'), limit: 3 })
  // 上海 11-16 / 11-30 / 12-14 的 00:30 = UTC 前一天 16:30
  assert.deepEqual(next.map((d) => d.toISOString()), [
    '2026-11-15T16:30:00.000Z',
    '2026-11-29T16:30:00.000Z',
    '2026-12-13T16:30:00.000Z',
  ])
  assert.equal(exdateStampForRow(row, next[1]).line, 'EXDATE;TZID=Asia/Shanghai:20261130T003000')
})

test('0.2：TZID 基准的「每月最后一个周五」跨月展开（负序号）', () => {
  const row = {
    dtstartRaw: '20261101T003000',
    dtstartTzid: TZID_ASIA_SHANGHAI,
    rrule: 'FREQ=MONTHLY;BYDAY=-1FR',
  }
  const next = expandRowOccurrences(row, { from: new Date('2026-11-01T00:00:00Z'), limit: 3 })
  // 上海 11-27 00:30 = 11-26T16:30Z；12-25 → 12-24T16:30Z；2027-01-29 → 01-28T16:30Z
  assert.deepEqual(next.map((d) => d.toISOString()), [
    '2026-11-26T16:30:00.000Z',
    '2026-12-24T16:30:00.000Z',
    '2027-01-28T16:30:00.000Z',
  ])
  assert.equal(exdateStampForRow(row, next[0]).line, 'EXDATE;TZID=Asia/Shanghai:20261127T003000')
  assert.equal(exdateStampForRow(row, next[1]).line, 'EXDATE;TZID=Asia/Shanghai:20261225T003000')
  assert.equal(exdateStampForRow(row, next[2]).line, 'EXDATE;TZID=Asia/Shanghai:20270129T003000')
})

test('0.2：浮动时间基准的「每年 5 月第二个周日」按墙钟展开', () => {
  const row = { dtstartRaw: '20260501T080000', rrule: 'FREQ=YEARLY;BYMONTH=5;BYDAY=2SU' }
  const basis = timeBasisOfRow(row)
  assert.equal(basis.mode, 'floating')
  assert.equal(basis.supported, true)

  const next = expandRowOccurrences(row, { from: new Date(2026, 4, 1, 0, 0, 0), limit: 3 })
  assert.deepEqual(next.map(ymd), ['2026-05-10', '2027-05-09', '2028-05-14'])
  for (const at of next) assert.equal(at.getDay(), 0, `${ymd(at)} 不是周日`)
  assert.equal(hms(next[0]), '08:00:00')
})

test('0.2：仍不支持的组合在行基准确认层就挡住（展示条目，但停用实例操作）', () => {
  const cases = [
    ['FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1', /BYSETPOS/],
    ['FREQ=YEARLY;BYDAY=2SU', /BYMONTH/],
    ['FREQ=YEARLY', /裸 YEARLY/],
    ['FREQ=MONTHLY;BYMONTHDAY=-1', /负数/],
    ['FREQ=MONTHLY;BYDAY=1MO;BYMONTHDAY=15', /同时/],
  ]
  for (const [rrule, expected] of cases) {
    const row = { dtstartRaw: '20261102T010000Z', rrule }
    const basis = timeBasisOfRow(row)
    assert.equal(basis.supported, false, `不该标成支持：${rrule}`)
    assert.match(basis.reason, expected, `${rrule} 的 reason 不清楚：${basis.reason}`)
    assert.deepEqual(expandRowOccurrences(row, { from: new Date('2026-11-01T00:00:00Z'), limit: 3 }), [])
    assert.equal(exdateStampForRow(row, new Date('2026-11-01T00:00:00Z')), null)
  }
  // 对照组：同一批里新放行的规则是真的 supported（不是全部拒绝）
  assert.equal(isSupportedRrule('FREQ=MONTHLY;BYDAY=1MO').supported, true)
})

