/**
 * H1 真机验收（维护脚本）：写一条周二 07:30 的工作日重复提醒，读回 ICS，
 * 用独立展开器（不复用插件的展开函数）按 RFC 语义算前几次日期，断言：
 *   · 发给 iCloud 的重复事件按本地墙钟（TZID）解释，周六不出现、周一出现
 *   · 每月系列不会被 UTC 日界挪成上月最后一天
 *
 * 安全边界（2026-11-14 复核报告 A）：
 *   · 只认**专用日历的精确 href**（config.calendar_href，或精确同名且唯一）；
 *     找不到就退出，绝不 pickCalendar 回退到「个人 / Personal」——那是用户自己的日程。
 *   · 清理只删「本次成功写入的资源 href」，不按标题前缀扫既有条目。
 *   · DTSTART 只从 VEVENT 块里取；VTIMEZONE 里也有 DTSTART（1970 值），拿错就会误判。
 *   · 断言失败或清理失败一律 exit 非 0。
 *
 * 单元测试只 import 纯函数（本文件被 import 时不会连 iCloud；main() 只在直接运行时执行）。
 * 禁止在真实账号上跑本脚本做开发验证。
 */
import { pathToFileURL } from 'node:url'

import { ICloudCalDAV } from '../lib/caldav.mjs'
import { runLive } from './live-guard.mjs'

export const TAG = '【H1验收】'
const WD = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']

/** RFC 5545 折行还原（CRLF + 空格/Tab 续行） */
export function unfoldIcs(ics) {
  return String(ics ?? '').replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '')
}

/**
 * 只取 VEVENT 块内的属性行。
 * Apple 读回时会补全 VTIMEZONE，里面同样有 DTSTART（1970）和 RRULE（历史规则），
 * 所以绝不能在整份 ICS 上 find('DTSTART')。
 */
export function eventLines(ics) {
  const lines = unfoldIcs(ics).split(/\r\n|\n/)
  const out = []
  let depth = 0
  for (const line of lines) {
    if (/^BEGIN:VEVENT\b/i.test(line)) {
      depth += 1
      out.push(line)
      continue
    }
    if (/^END:VEVENT\b/i.test(line)) {
      depth = Math.max(0, depth - 1)
      out.push(line)
      continue
    }
    if (depth > 0) out.push(line)
  }
  return out
}

/** 在 VEVENT 里找某属性的第一行（找不到返回 null） */
export function eventProp(ics, name) {
  const re = new RegExp(`^${name}[;:]`, 'i')
  return eventLines(ics).find((line) => re.test(line)) ?? null
}

/** 解析 DTSTART 这类时间行；返回 null 表示格式不认 */
export function icsDate(line, name = 'DTSTART') {
  // 例：DTSTART;TZID=Asia/Shanghai:20261117T073000 / DTSTART:20261117T073000Z
  const m = new RegExp(`^${name}(;([^:]+))?:(\\d{8}T\\d{6})(Z?)$`).exec(String(line ?? ''))
  if (!m) return null
  const params = m[2] ?? ''
  const v = m[3]
  return {
    year: +v.slice(0, 4),
    month: +v.slice(4, 6),
    day: +v.slice(6, 8),
    hour: +v.slice(9, 11),
    minute: +v.slice(11, 13),
    second: +v.slice(13, 15),
    utc: m[4] === 'Z',
    tzid: (/TZID=([^;:]+)/.exec(params) || [])[1] ?? null,
  }
}

export function weekdayName(y, m, d) {
  return WD[new Date(y, m - 1, d).getDay()]
}

const pad2 = (n) => String(n).padStart(2, '0')
const dateOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`

/**
 * 独立展开 WEEKLY;BYDAY（从 DTSTART 墙钟日期起，按本地日期逐天扫）。
 * 返回 [{ date:'YYYY-MM-DD', weekday:'TU', hour, minute }]，用于断言完整日期+小时。
 */
export function expandWeekly(start, byday, count = 5) {
  if (!start || !Array.isArray(byday) || !byday.length) return []
  const set = new Set(byday)
  const out = []
  const cur = new Date(start.year, start.month - 1, start.day)
  for (let i = 0; i < 400 && out.length < count; i += 1) {
    const weekday = WD[cur.getDay()]
    if (set.has(weekday)) {
      out.push({ date: dateOf(cur), weekday, hour: start.hour, minute: start.minute })
    }
    cur.setDate(cur.getDate() + 1)
  }
  return out
}

/**
 * 独立展开 MONTHLY;BYMONTHDAY（按 DTSTART 的本地月份递增）。
 * byMonthDay 必须是 RRULE 里真实的数字（不许写死 1），负数从月末倒数。
 */
export function expandMonthly(start, byMonthDay, count = 4) {
  if (!start || !Number.isInteger(byMonthDay) || byMonthDay === 0) return []
  const out = []
  for (let i = 0; i < count; i += 1) {
    const year = start.year
    const monthIndex = start.month - 1 + i
    const first = new Date(year, monthIndex, 1)
    const y = first.getFullYear()
    const m = first.getMonth()
    let day = byMonthDay
    if (byMonthDay < 0) {
      const lastDay = new Date(y, m + 1, 0).getDate()
      day = lastDay + byMonthDay + 1
    }
    const d = new Date(y, m, day)
    if (d.getMonth() !== m) continue // 该月没有这一天（如 2/30），跳过
    out.push({ date: dateOf(d), day: d.getDate(), hour: start.hour, minute: start.minute })
  }
  return out
}

/** 从 RRULE 里取 BYMONTHDAY（返回数字数组或 null） */
export function parseByMonthDay(rrule) {
  const m = /BYMONTHDAY=([-\d,]+)/i.exec(String(rrule ?? ''))
  if (!m) return null
  // 只留 -31..31 的整数（导出 0 是非法值）
  return m[1].split(',').map(Number).filter((n) => Number.isInteger(n) && n !== 0 && Math.abs(n) <= 31)
}

/** 从 RRULE 里取 BYDAY（返回如 ['MO','TU'] 或 null） */
export function parseByDay(rrule) {
  const m = /BYDAY=([A-Za-z,]+)/.exec(String(rrule ?? ''))
  if (!m) return null
  return m[1].split(',').map((s) => s.trim().toUpperCase()).filter((s) => /^(MO|TU|WE|TH|FR|SA|SU)$/.test(s))
}

/**
 * 只认专用日历，绝不回退到用户自己的「个人 / Personal」。
 * 规则：
 *   ① config.calendar_href 存在 → 必须精确命中这个 href（同名多个也不会拿错）
 *   ② 否则按名字精确同名 → 必须唯一（0 个或 ≥2 个都不猜）
 * @returns {{ ok:true, calendar:object } | { ok:false, reason:string }}
 */
export function resolveDedicated(calendars, cfg) {
  const list = Array.isArray(calendars) ? calendars : []
  const want = String(cfg?.calendar ?? '').trim()
  const boundHref = String(cfg?.calendarHref ?? '').trim()
  if (boundHref) {
    const hit = list.find((c) => c?.href === boundHref && c?.name === want)
    if (hit) return { ok: true, calendar: hit }
    return {
      ok: false,
      reason: `config.calendar_href 指向的日历不在账号里了：${boundHref}\n`
        + '  请先在设置页点一次「测试连接」重新绑定，或检查是不是换了账号。绝不回退到其它日历。',
    }
  }
  const exact = list.filter((c) => String(c?.name ?? '') === want)
  if (exact.length === 1) return { ok: true, calendar: exact[0] }
  if (exact.length === 0) {
    return {
      ok: false,
      reason: `账号里没有名为「${want}」的专用日历。\n`
        + `  请先在设置页/工具里写一条提醒把「${want}」建出来，再重试；绝不回退到「个人」等其它日历。`,
    }
  }
  return {
    ok: false,
    reason: `账号里有 ${exact.length} 个都叫「${want}」的日历，无法确定写哪个。\n`
      + '  请先在设置页点「测试连接」并确认识别到正确的那个（或改名区分），再重试。',
  }
}

/* ─────────────────────── 以上为纯函数（可单测） ─────────────────────── */

async function deleteCreated(client, collectionHref, created) {
  let failed = 0
  for (const { href, uid } of created) {
    try {
      const r = await client.deleteEvent(collectionHref, href, { uid })
      if (!r || r.ok !== true) {
        failed += 1
        console.error(`✗ 清理失败：${uid} HTTP ${r?.status ?? '?'}`)
      } else {
        console.log(`· 已清理：${uid}`)
      }
    } catch {
      failed += 1
      console.error(`✗ 清理失败：${uid} 请求未完成`)
    }
  }
  return failed
}

/** 真机验收主流程（只有直接运行脚本时才会执行） */
async function acceptance(cfg) {
  const client = new ICloudCalDAV({ appleId: cfg.appleId, appPassword: cfg.appPassword })
  await client.connect()
  const calendars = await client.listCalendars()
  const picked = resolveDedicated(calendars, cfg)
  if (!picked.ok || picked.calendar.readOnly) {
    console.error('✗ 未找到可写的已绑定专用日历。')
    process.exitCode = 1
    return
  }
  const target = picked.calendar
  console.log('已核对绑定的专用日历。')
  console.log('  只写这一个日历；清理只按本次写入的资源 href，不扫既有条目。\n')

  const created = [] // 只登记「本次成功写入」的资源 href
  const results = []
  const ok = (name, cond, extra = '') => {
    results.push({ name, pass: Boolean(cond) })
    console.log(`${cond ? '✓' : '✗'} ${name}${extra ? `  ${extra}` : ''}`)
  }

  try {
    // ── 用例 1：周二 07:30 工作日 ───────────────────────────────
    const start1 = new Date(2026, 10, 17, 7, 30, 0) // 2026-11-17 周二 07:30 本地
    const put1 = await client.putEvent({
      title: `${TAG}周二0730工作日`,
      startUtc: start1,
      minutes: 10,
      calendarHref: target.href,
      leadMinutes: 10,
      alarm: false, // 维护脚本不给人添闹铃
      rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=MO',
    })
    const createdOk1 = Boolean(put1?.ok && !put1.existing && put1.target)
    ok('写入工作日系列', createdOk1, `HTTP ${put1?.status ?? '?'} basis=${put1?.timeBasis ?? '?'}`)
    if (createdOk1) created.push({ href: put1.target, uid: put1.uid })

    const raw1 = createdOk1 ? await client.getEventIcs(target.href, put1.target) : { ok: false }
    ok('读回原始 ICS', raw1.ok === true)

    // DTSTART 必须从 VEVENT 里取（VTIMEZONE 里也有 DTSTART=1970）
    const dtLine = eventProp(raw1.ics ?? '', 'DTSTART')
    const rrLine = eventProp(raw1.ics ?? '', 'RRULE')
    console.log('  DTSTART(VEVENT):', dtLine ?? '(缺)')
    console.log('  RRULE  (VEVENT):', rrLine ?? '(缺)')
    ok('DTSTART 在 VEVENT 里且带 TZID（不再 UTC-Z）', Boolean(dtLine) && /;TZID=/.test(dtLine), dtLine ?? '')
    ok('RRULE 里 BYDAY 是本地周一~五', /BYDAY=MO,TU,WE,TH,FR/.test(rrLine ?? ''), rrLine ?? '')

    const start1Parsed = dtLine ? icsDate(dtLine) : null
    const byday = parseByDay(rrLine) ?? []
    const weekly = start1Parsed ? expandWeekly(start1Parsed, byday, 5) : []
    console.log('  独立展开前 5 次:', weekly.map((d) => `${d.date} ${d.weekday}`).join(' | '))
    const wantWeekly = [
      '2026-11-17 TU', '2026-11-18 WE', '2026-11-19 TH', '2026-11-20 FR', '2026-11-23 MO',
    ]
    ok('前 5 次是完整日期：周二~周五 + 下周一',
      JSON.stringify(weekly.map((d) => `${d.date} ${d.weekday}`)) === JSON.stringify(wantWeekly),
      weekly.map((d) => `${d.date} ${d.weekday}`).join(','))
    ok('每次都是 07:30（本地钟面，别拿 UTC 算）', weekly.length === 5 && weekly.every((d) => d.hour === 7 && d.minute === 30))
    ok('绝不出现周六', !weekly.some((d) => d.weekday === 'SA'))

    // ── 用例 2：每月 BYMONTHDAY 系列（跨 UTC 日界）────────────────
    const start2 = new Date(2026, 11, 1, 0, 30, 0) // 2026-12-01 周二 00:30 本地
    const put2 = await client.putEvent({
      title: `${TAG}每月1号0030`,
      startUtc: start2,
      minutes: 10,
      calendarHref: target.href,
      leadMinutes: 10,
      alarm: false,
      rrule: 'FREQ=MONTHLY;BYMONTHDAY=1',
    })
    const createdOk2 = Boolean(put2?.ok && !put2.existing && put2.target)
    ok('写入每月系列', createdOk2, `HTTP ${put2?.status ?? '?'}`)
    if (createdOk2) created.push({ href: put2.target, uid: put2.uid })

    const raw2 = createdOk2 ? await client.getEventIcs(target.href, put2.target) : { ok: false }
    const dt2 = eventProp(raw2.ics ?? '', 'DTSTART')
    const rr2 = eventProp(raw2.ics ?? '', 'RRULE')
    const parsed2 = dt2 ? icsDate(dt2) : null
    const byMonthDay = (parseByMonthDay(rr2) ?? [])[0]
    const monthDays = parsed2 && byMonthDay ? expandMonthly(parsed2, byMonthDay, 4) : []
    console.log('  DTSTART:', dt2 ?? '(缺)', '| RRULE:', rr2 ?? '(缺)', '| 独立展开:', monthDays.map((d) => d.date).join(' | '))
    ok('RRULE 里有真实的 BYMONTHDAY=1', byMonthDay === 1, `BYMONTHDAY=${byMonthDay ?? '缺'}`)
    const wantMonthly = ['2026-12-01', '2027-01-01', '2027-02-01', '2027-03-01']
    ok('每月都是完整日期 1 号（不会被 UTC 挪成上月最后一天）',
      JSON.stringify(monthDays.map((d) => d.date)) === JSON.stringify(wantMonthly),
      monthDays.map((d) => d.date).join(','))
    ok('每次都是 00:30（本地钟面）', monthDays.length === 4 && monthDays.every((d) => d.hour === 0 && d.minute === 30))

    // ── 用例 3：TZID 系列的 EXDATE 增删 ────────────────────────
    const skipAt = new Date(2026, 10, 18, 7, 30, 0) // 周三
    const dtTzid = (/TZID=([^;:]+)/.exec(dtLine ?? '') || [])[1] ?? ''
    if (createdOk1) {
      const add = await client.setEventExdates(target.href, put1.target, { add: [skipAt], remove: [] })
      const raw3 = await client.getEventIcs(target.href, put1.target)
      const exLine = eventProp(raw3.ics ?? '', 'EXDATE')
      const exTzid = (/TZID=([^;:]+)/.exec(exLine ?? '') || [])[1] ?? ''
      console.log('  EXDATE:', exLine ?? '(缺)')
      ok('跳过写入的 EXDATE 与 DTSTART 同一基准（TZID 一致、时刻一致）',
        Boolean(add?.ok) && /20261118T073000/.test(exLine ?? '') && exTzid === dtTzid,
        exLine ?? '')
      const removed = await client.setEventExdates(target.href, put1.target, { add: [], remove: [skipAt] })
      const raw4 = await client.getEventIcs(target.href, put1.target)
      ok('恢复移除 EXDATE', Boolean(removed?.ok) && !eventProp(raw4.ics ?? '', 'EXDATE'))
    } else {
      ok('跳过写入的 EXDATE 与 DTSTART 同一基准（TZID 一致、时刻一致）', false, '前置写入失败，跳过')
      ok('恢复移除 EXDATE', false, '前置写入失败，跳过')
    }
  } catch (error) {
    results.push({ name: '脚本异常', pass: false })
    console.error(`✗ 脚本异常：请求未完成`)
  } finally {
    const cleanupFailures = await deleteCreated(client, target.href, created)
    const fails = results.filter((r) => !r.pass)
    console.log(`\n结果：${results.length - fails.length}/${results.length} 通过${fails.length ? `；失败：${fails.map((f) => f.name).join('、')}` : ''}`)
    console.log(`清理：${created.length - cleanupFailures}/${created.length} 成功（只按本次写入的 href 删）`)
    if (fails.length || cleanupFailures) process.exitCode = 1
  }
}

export const main = () => runLive(acceptance)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
