/** 维护者真机验收。只对已存在的专用日历写入本次测试数据。 */
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

import { ICloudCalDAV, buildEventIcs, eventUrl, parseIcsStamp } from '../lib/caldav.mjs'
import { saveConfig } from '../lib/config.mjs'
import { runLive } from './live-guard.mjs'
import { apply } from '../lib/index.js'
import { resolveDedicated, unfoldIcs } from './acceptance-h1.mjs'

const EXPECTED_CHECKS = 14

async function acceptance(cfg) {
  const client = new ICloudCalDAV({ appleId: cfg.appleId, appPassword: cfg.appPassword })
  const tag = `【0.2验收 ${randomUUID()}】`
  const day = new Date(Date.now() + 35 * 86400_000).toISOString().slice(0, 10)
  const results = []
  const check = (name, pass, detail = '') => {
    results.push(Boolean(pass))
    console.log(`${pass ? '通过' : '失败'} ${name}${detail ? `（${detail}）` : ''}`)
  }
  const recorded = new Map()
  let target
  let aborted = false

  try {
    await client.connect()
    const selected = resolveDedicated(await client.listCalendars(), cfg)
    if (!selected.ok || selected.calendar.readOnly) throw new Error('没有可写的已绑定测试日历')
    target = selected.calendar
    console.log(`已定位测试专用日历。本次标记 ${tag}`)

    saveConfig({ timezone: 'UTC', lead_minutes: 0 })
    const tools = []
    apply({ tools: { register: (spec) => { tools.push(spec); return () => {} } } })
    const remind = tools.find((tool) => tool.name === 'icloud_remind')
    const done = tools.find((tool) => tool.name === 'icloud_done')
    if (!remind || !done) throw new Error('工具注册失败')
    const create = async (name, time = '09:00') => {
      const result = await remind.execute({ title: `${tag}${name}`, when: `${day} ${time}` })
      if (result.ok && !result.existing) recorded.set(result.uid, eventUrl(target.href, result.uid))
      return result
    }

    const utc = await create('UTC时区')
    check('UTC 写入成功', utc.ok && !utc.existing)
    check('UTC 09:00 写成 09:00Z', utc.whenIso === `${day}T09:00:00.000Z`)
    const utcRow = (await client.listEvents(target.href)).find((row) => row.uid === utc.uid)
    check('回读确认 UTC 时刻', parseIcsStamp(utcRow?.dtstart)?.toISOString() === `${day}T09:00:00.000Z`)

    saveConfig({ timezone: 'Asia/Shanghai' })
    const sh = await create('上海时区')
    check('上海 09:00 写成 01:00Z', sh.ok && sh.whenIso === `${day}T01:00:00.000Z`)

    const first = await create('幂等')
    const again = await create('幂等')
    const copies = (await client.listEvents(target.href)).filter((row) => row.title === `${tag}幂等`)
    check('重复调用创建工具只产生一条事件', first.ok && again.ok && copies.length === 1)
    check('重试返回初次创建的 UID', again.existing === true && again.uid === first.uid)

    const uid = `dsh-accept-alarms-${randomUUID()}`
    const href = eventUrl(target.href, uid)
    const body = buildEventIcs({ uid, title: `${tag}两条闹铃`, start: new Date(`${day}T02:00:00Z`), leadMinutes: 10 })
    const sent = await client.putRawIcs(target.href, href, body, { create: true })
    if (sent.ok) recorded.set(uid, href)
    check('写入两条闹铃的事件', sent.ok, `HTTP ${sent.status}`)
    if (!sent.ok) throw new Error('两条闹铃的测试事件未创建')
    const completed = await client.setEventDone(target.href, href, true, { uid })
    const silent = await client.getEventIcs(target.href, href)
    check('完成后闹铃全部移除', completed.ok && silent.ok && !/BEGIN:VALARM/.test(silent.ics))
    const restored = await client.setEventDone(target.href, href, false, { uid })
    const active = await client.getEventIcs(target.href, href)
    const alarms = active.ok ? unfoldIcs(active.ics) : ''
    check('恢复后两条原闹铃都回来', restored.ok && (alarms.match(/BEGIN:VALARM/g) ?? []).length === 2)
    check('恢复后保留提前 10 分钟的闹铃', /TRIGGER:-PT10M/.test(alarms))

    saveConfig({ done_mode: 'delete' })
    const disposable = await create('完成即删', '10:00')
    check('写入待删除事件', disposable.ok && !disposable.existing)
    if (!disposable.ok || disposable.existing) throw new Error('未创建待删除的测试事件')
    const removed = await done.execute({
      title: `${tag}完成即删`, when: disposable.whenIso, done: true, confirmed: true,
    })
    check('完成即删除状态生效', removed.ok && removed.deleted === true)
    const gone = (await client.listEvents(target.href)).every((row) => row.uid !== disposable.uid)
    check('回读确认事件已删除', gone)
  } catch {
    aborted = true
    console.error('验收中断，请检查绑定、写权限和网络连接。')
  } finally {

    let failures = 0
    for (const [uid, href] of recorded) {
      try {
        const deleted = await client.deleteEvent(target.href, href, { uid })
        if (!deleted.ok && deleted.status !== 404 && deleted.status !== 410) {
          failures += 1
          console.error(`未清理测试事件 ${uid}（HTTP ${deleted.status}）`)
        }
      } catch {
        failures += 1
        console.error(`未清理测试事件 ${uid}`)
      }
    }
    check('清理本次创建的事件', failures === 0, `失败 ${failures} 条`)
  }

  const passed = results.filter(Boolean).length
  console.log(`结果 ${passed}/${EXPECTED_CHECKS} 通过，实际执行 ${results.length} 项`)
  return !aborted && passed === EXPECTED_CHECKS && results.length === EXPECTED_CHECKS ? 0 : 1
}

export const main = () => runLive(acceptance)
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await main()
}
