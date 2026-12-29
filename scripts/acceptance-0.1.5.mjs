/**
 * 0.1.5 真机验收（维护者用；只写专用日历、只删自己创建的事件）
 * 用法：TZ=Asia/Shanghai node scripts/acceptance-0.1.5.mjs --live
 *      TZ=UTC            node scripts/acceptance-0.1.5.mjs --live
 *
 * 验什么：
 *  1) 原始 ICS 结构：无 METHOD；TZID 基准时 VTIMEZONE 内必须有 STANDARD，且顶层不挂 TZOFFSET
 *     （读回的是 Apple 补全后的历史时区，含多段 STANDARD/DAYLIGHT，属正常）
 *  2) 清单"下一次"用事件自身时间基准（与进程 TZ 无关）
 *  3) 跳过 → EXDATE 跟随事件基准；恢复 → 移除；删除 → 清理干净
 */
import { ICloudCalDAV, icsStamp } from '../lib/caldav.mjs'
import { resolveDedicated } from './acceptance-h1.mjs'
import { pathToFileURL } from 'node:url'
import { runLive } from './live-guard.mjs'
import { registerRoutes } from '../lib/server.mjs'

const TAG = '【0.1.5验收】'

function makeRoutes() {
  let handler = null
  registerRoutes({
    webServer: { register: (def) => { handler = def.handler; return () => {} } },
    effect: (fn) => fn(),
    settings: { describe: () => [], update: async () => {} },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  })
  return handler
}
function call(handler, { method = 'GET', sub = '/items', body } = {}) {
  return new Promise((resolve) => {
    const res = { writeHead(code) { this.code = code }, end(payload) { resolve({ code: this.code, json: payload ? JSON.parse(payload) : null }) } }
    const listeners = {}
    const req = {
      method, url: `/api/dsh-icloud-remind${sub}`,
      headers: { host: '127.0.0.1:9439', cookie: 'dsh=ok' },
      socket: { remoteAddress: '127.0.0.1' },
      on: (event, fn) => { listeners[event] = fn },
    }
    handler(req, res)
    if (body !== undefined) { listeners.data?.(JSON.stringify(body)); listeners.end?.() }
  })
}
const unfold = (ics) => ics.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '')

function nextTuesday() {
  const date = new Date()
  date.setDate(date.getDate() + ((9 - date.getDay()) % 7 || 7))
  date.setHours(7, 30, 45, 0)
  return date
}

async function acceptance(cfg) {
  const results = []
  const ok = (name, cond, extra = '') => {
    results.push({ name, pass: Boolean(cond) })
    console.log(`${cond ? '✓' : '✗'} ${name}${extra ? '  ' + extra : ''}`)
  }

  const client = new ICloudCalDAV({ appleId: cfg.appleId, appPassword: cfg.appPassword })
  await client.connect()
  const calendars = await client.listCalendars()
  const selected = resolveDedicated(calendars, cfg)
  if (!selected.ok || selected.calendar.readOnly) throw new Error('未找到可写专用日历')
  const target = selected.calendar
  console.log('已核对绑定的专用日历')
  console.log(`· 进程时区：${process.env.TZ ?? '（系统默认）'}`)

  const created = []
  const cleanup = async () => {
    let failed = 0
    for (const { href, uid } of created) {
      const d = await client.deleteEvent(target.href, href, { uid })
      if (!d.ok && d.status !== 404) failed += 1
    }
    return failed
  }

  try {
    const start = nextTuesday()
    const put = await client.putEvent({
      title: `${TAG}工作日0730`, startUtc: start, minutes: 10, calendarHref: target.href,
      alarm: false, rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=MO',
    })
    ok('写入工作日系列', put.ok && !put.existing, `HTTP ${put.status} basis=${put.timeBasis ?? '?'}`)
    if (!put.ok || put.existing) throw new Error('没有创建本次的工作日测试事件')
    created.push({ href: put.target, uid: put.uid })
    const basis = String(put.timeBasis ?? 'utc')
    const isTzid = basis.startsWith('tzid:')
    const offsetMinutes = isTzid ? 480 : 0 // 本轮只跑 +08 / UTC 两种基准

    const raw = await client.getEventIcs(target.href, put.target)
    ok('读回原始 ICS', raw.ok)
    const lines = unfold(raw.ics).split(/\r\n|\n/)
    const noMethod = !lines.some((l) => /^METHOD:/.test(l))
    ok('没有 METHOD 属性（RFC 4791 第 4.1 节）', noMethod)

    if (isTzid) {
      const tzStart = lines.findIndex((l) => l === 'BEGIN:VTIMEZONE')
      const standard = lines.findIndex((l) => l === 'BEGIN:STANDARD')
      const endStandard = lines.findIndex((l) => l === 'END:STANDARD')
      // 顶层（VTIMEZONE 头到第一个 BEGIN:STANDARD 之间）不允许出现 TZOFFSET/TZNAME
      const beforeStandard = lines.slice(tzStart + 1, standard > tzStart ? standard : tzStart + 1)
      const topLevelLeak = beforeStandard.some((l) => /^TZOFFSET/.test(l) || /^TZNAME:/.test(l))
      ok('VTIMEZONE 内有 STANDARD 子块', standard > tzStart && endStandard > standard)
      ok('TZOFFSET/TZNAME 不挂在 VTIMEZONE 顶层', !topLevelLeak, beforeStandard.join('|').slice(0, 80))
      ok('STANDARD 内确实有偏移属性', lines.slice(standard, endStandard).some((l) => /^TZOFFSETFROM:/.test(l)))
      ok('DTSTART 使用 TZID 基准', lines.some((l) => /^DTSTART;TZID=[^;:]+:\d{8}T073045$/.test(l)))
    } else {
      ok('UTC 基准不生成 VTIMEZONE', !lines.some((l) => l === 'BEGIN:VTIMEZONE'))
      ok('DTSTART 使用 UTC-Z', lines.some((l) => new RegExp(`^DTSTART:\\d{8}T\\d{6}Z$`).test(l)), lines.find((l) => l.startsWith('DTSTART')))
    }
    ok('RRULE 保留周一~五', lines.some((l) => /^RRULE:.*BYDAY=MO,TU,WE,TH,FR/.test(l)))

    // ── 清单：下一次必须用事件基准，与进程 TZ 无关 ─────────────────
    const h = makeRoutes()
    const listed = await call(h, { sub: '/items' })
    const item = (listed.json.items ?? []).find((i) => i.uid === put.uid)
    ok('清单能读到该系列', Boolean(item))
    if (item) {
      ok('清单未标记 unsupported', item.unsupported !== true)
      const at = new Date(item.whenIso)
      const expected = new Date(start.getTime()) // 同一本地时刻 → 与进程 TZ 无关
      ok('下一次时刻 = 起点本地时刻（07:30:45）', at.getTime() === expected.getTime(),
        `${at.toISOString()} vs ${expected.toISOString()}`)
      const wallMs = at.getTime() + offsetMinutes * 60_000
      const wall = new Date(wallMs)
      ok('事件基准的墙钟是 07:30:45', wall.getUTCHours() === 7 && wall.getUTCMinutes() === 30 && wall.getUTCSeconds() === 45,
        `${wall.getUTCHours()}:${String(wall.getUTCMinutes()).padStart(2, '0')}:${String(wall.getUTCSeconds()).padStart(2, '0')}`)
      const wd = wall.getUTCDay()
      ok('落在周一~周五（不是周六）', wd >= 1 && wd <= 5, `wd=${wd}`)

      // ── 跳过 → 恢复 ────────────────────────────────────────────
      const skip = await call(h, { method: 'POST', sub: '/skip', body: { uid: put.uid, etag: item.etag, whenIso: item.whenIso } })
      ok('跳过成功', skip.json.ok === true, `HTTP ${skip.code}`)
      const rawSkip = unfold((await client.getEventIcs(target.href, put.target)).ics)
      const exLine = rawSkip.split(/\r\n|\n/).find((l) => /^EXDATE/.test(l))
      if (isTzid) {
        const wallDay = icsStamp(new Date(+start + offsetMinutes * 60_000)).slice(0, -1)
        ok('跳过写入 TZID 下的 07:30:45', exLine?.endsWith(`:${wallDay}`) && exLine.startsWith('EXDATE;TZID='), exLine ?? '(无)')
      } else {
        ok('跳过写入 UTC 例外', exLine === `EXDATE:${icsStamp(start)}`, exLine ?? '(无)')
      }
      const listed2 = await call(h, { sub: '/items' })
      const item2 = (listed2.json.items ?? []).find((i) => i.uid === put.uid)
      ok('跳过后清单状态变 skipped', item2?.state === 'skipped', item2?.state)

      const reset = await call(h, { method: 'POST', sub: '/reset', body: { uid: put.uid, etag: item2?.etag } })
      ok('恢复成功', reset.json.ok === true, `HTTP ${reset.code}`)
      const rawReset = unfold((await client.getEventIcs(target.href, put.target)).ics)
      ok('恢复后 EXDATE 被移除', !/^EXDATE/m.test(rawReset))
    }
  } finally {
    const failedClean = await cleanup()
    ok('清理本次创建的事件', failedClean === 0, `失败 ${failedClean}`)
    const fails = results.filter((r) => !r.pass)
    console.log(`\n结果：${results.length - fails.length}/${results.length} 通过${fails.length ? '；失败：' + fails.map((f) => f.name).join('、') : ''}`)
    if (fails.length) process.exitCode = 1
  }
}

export const main = () => runLive(acceptance)
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await main()
}
