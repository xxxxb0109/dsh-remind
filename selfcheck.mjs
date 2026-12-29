#!/usr/bin/env node
/** 独立检查入口。config 只读本机状态，其他命令须显式允许连接真实账号。 */
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { ICloudCalDAV, eventUrl } from './lib/caldav.mjs'
import { loadConfig } from './lib/config.mjs'
import { pickDedicated, requireCalendarBinding } from './lib/server.mjs'
import { runLive } from './scripts/live-guard.mjs'

const usage = [
  'node selfcheck.mjs config                    仅检查本机配置状态',
  'node selfcheck.mjs list --live               列出账号下的日历名称',
  'node selfcheck.mjs ensure-calendar --live    如有必要，创建设置指定的专用日历',
  'node selfcheck.mjs test --live [--in 720]    在已绑定的测试日历写入并清理事件，单位为小时',
  'node selfcheck.mjs plugin --live             通过插件工具真实写入、回读和清理',
].join('\n')

async function verifyAndRemove(client, target, uid) {
  let href = eventUrl(target.href, uid)
  try {
    const found = (await client.listEvents(target.href)).find((row) => row.uid === uid)
    if (!found) throw new Error('回读找不到本次测试事件')
    href = found.href
    console.log('已回读本次测试事件。')
  } finally {
    const deleted = await client.deleteEvent(target.href, href, { uid })
    if (!deleted.ok && deleted.status !== 404 && deleted.status !== 410) {
      console.error(`未清理本次测试事件 ${uid}（HTTP ${deleted.status}）`)
      throw new Error('测试事件清理失败')
    }
    console.log('已确认本次测试事件不再存在。')
  }
}

async function pluginTest() {
  const { apply } = await import('./lib/index.js')
  const specs = []
  apply({ tools: { register: (spec) => { specs.push(spec); return () => {} } } })
  for (const spec of specs) {
    if (!spec.output?.schema || typeof spec.output?.render !== 'function') throw new Error('工具输出格式异常')
  }
  const remind = specs.find((s) => s.name === 'icloud_remind')
  if (!remind) throw new Error('未注册提醒工具')
  const when = new Date(Date.now() + 30 * 86400_000).toISOString()
  return remind.execute({ title: `【插件自检】${randomUUID()}`, when })
}

async function perform(cfg, cmd, args) {
  const offset = args.indexOf('--in')
  const hours = offset < 0 ? 720 : Number(args[offset + 1])
  if (!Number.isFinite(hours) || hours <= 0 || !Number.isFinite(+new Date(Date.now() + hours * 3600_000))) {
    console.error('--in 需要有效的正数小时。')
    return 2
  }
  const client = new ICloudCalDAV({ appleId: cfg.appleId, appPassword: cfg.appPassword })
  await client.connect()
  const calendars = await client.listCalendars()
  if (cmd === 'list') {
    for (const c of calendars) console.log(`${c.name} [${c.readOnly ? '只读' : '可写'}]`)
    return 0
  }
  const picked = pickDedicated(calendars, cfg)
  requireCalendarBinding(picked)
  if (picked.ambiguous.length || picked.target?.readOnly) {
    console.error('请先在设置页核实日历名称唯一且可写。')
    return 1
  }
  const target = picked.target
  if (cmd === 'ensure-calendar') {
    if (!target) {
      const result = await client.createCalendar(cfg.calendar)
      if (!result.ok || !(await client.listCalendars()).some((c) => c.href === result.href)) return 1
    }
    console.log('专用日历已存在。请通过设置页检查绑定。')
    return 0
  }
  if (!target) {
    console.error('找不到已绑定的专用测试日历。')
    return 1
  }
  const result = cmd === 'plugin' ? await pluginTest() : await client.putEvent({
    title: `【自检】DSH ${randomUUID()}`, startUtc: new Date(Date.now() + hours * 3600_000),
    minutes: 10, calendarHref: target.href, alarm: args.includes('--alarm'),
  })
  if (!result.ok || result.existing || !result.uid) {
    console.error('没有确认本次新建的测试事件。未删除既有事件，请核对日历。')
    return 1
  }
  await verifyAndRemove(client, target, result.uid)
  console.log('写入、回读和清理通过。')
  return 0
}

export async function main() {
  const [cmd, ...args] = process.argv.slice(2)
  if (cmd === 'config') {
    const cfg = loadConfig()
    console.log(`Node ${process.version}，账号配置${cfg.ok ? '可读取' : '缺失或不可用'}。`)
    if (cfg.ok) console.log(`日历${cfg.calendarHref ? '已绑定' : '尚未绑定'}，新增${cfg.autoAdd ? '开启' : '暂停'}。`)
    return cfg.ok ? 0 : 2
  }
  if (!['list', 'ensure-calendar', 'test', 'plugin'].includes(cmd)) {
    console.log(usage)
    return cmd ? 2 : 0
  }
  const access = cmd === 'list' ? 'read' : cmd === 'ensure-calendar' ? 'ensure' : 'write'
  return runLive((cfg) => perform(cfg, cmd, args), access)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
