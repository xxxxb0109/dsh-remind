/**
 * icloud_upcoming 的回归测试：
 *  - 已经结束的一次性事件不应该出现在"接下来几天"里（更不能被标成 unsupported）
 *  - 规则超出支持子集的未来事件要显示出来，并标记 unsupported + 原因
 * 用假 CalDAV 跑真实的工具 execute 路径（不联网）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildEventIcs } from '../lib/caldav.mjs'

const PRINCIPAL = '/123/principal/'
const HOME = '/123/calendars/'
const CAL = '/123/calendars/dsh/'
const CAL_NAME = 'DSH 提醒'

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const ms = (inner) => `<?xml version="1.0" encoding="utf-8"?><multistatus xmlns="DAV:">${inner}</multistatus>`
const resp = (href, props) => `<response><href>${href}</href><propstat><prop>${props}</prop><status>HTTP/1.1 200 OK</status></propstat></response>`

function makeFakeApple(icsList) {
  const store = new Map(icsList.map((ics) => {
    const uid = /^UID:(.*)$/im.exec(ics)[1].trim()
    return [`${CAL}${uid}.ics`, ics]
  }))
  const fetchMock = async (input, init = {}) => {
    const url = new URL(String(input))
    const path = url.pathname
    const method = String(init.method ?? 'GET').toUpperCase()
    const reply = (status, text = '') => ({ status, headers: { get: () => null }, text: async () => text })
    if (path === '/.well-known/caldav') return reply(400)
    if (method === 'PROPFIND' && path === '/') return reply(207, ms(resp('/', `<d:current-user-principal><d:href>${PRINCIPAL}</d:href></d:current-user-principal>`)))
    if (method === 'PROPFIND' && path === PRINCIPAL) return reply(207, ms(resp(PRINCIPAL, `<c:calendar-home-set><d:href>${HOME}</d:href></c:calendar-home-set>`)))
    if (method === 'PROPFIND' && path === HOME) return reply(207, ms(resp(CAL, `<displayname>${CAL_NAME}</displayname><resourcetype><collection/><c:calendar/></resourcetype><c:supported-calendar-component-set><c:comp name='VEVENT'/></c:supported-calendar-component-set>`)))
    if (method === 'REPORT') {
      const body = [...store.entries()].map(([p, ics]) => resp(p, `<c:calendar-data>${esc(ics)}</c:calendar-data>`)).join('')
      return reply(207, ms(body))
    }
    return reply(404)
  }
  return { fetchMock }
}

const dir = mkdtempSync(join(tmpdir(), 'ir-upcoming-'))
const prevHome = process.env.DSH_HOME
process.env.DSH_HOME = dir
mkdirSync(join(dir, 'dsh-icloud-remind'), { recursive: true })
writeFileSync(join(dir, 'dsh-icloud-remind', 'config.json'), JSON.stringify({
  apple_id: 'someone@example.com', app_password: 'abcd-efgh-ijkl-mnop', calendar: CAL_NAME, lead_minutes: 10,
}), 'utf8')

const past = new Date(Date.now() - 3 * 86400_000)
const future = new Date(Date.now() + 2 * 86400_000)
future.setUTCSeconds(5, 0)
const secondDay = new Date(+future + 86400_000)
const fake = makeFakeApple([
  buildEventIcs({ uid: 'daily', title: '晨读', start: future, rrule: 'FREQ=DAILY;COUNT=4', exdates: [secondDay] }),
  buildEventIcs({ uid: 'same-minute', title: '晨跑', start: new Date(+future + 50000) }),
  buildEventIcs({ uid: 'quiet', title: '静音', start: future, alarm: false }),
  buildEventIcs({ uid: 'finished', title: '✓ 完成', start: future }),
  buildEventIcs({ uid: 'outside', title: '外部日程', start: future }).replace(/PRODID:.+/, 'PRODID:External'),
  buildEventIcs({ uid: 'past-once', title: '昨天的快递', start: past }),
  buildEventIcs({ uid: 'future-unsupported', title: '每月第一个周一（BYSETPOS）', start: future, rrule: 'FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1' }),
])
const realFetch = globalThis.fetch
globalThis.fetch = fake.fetchMock

const { apply } = await import('../lib/index.js')

test.after(() => {
  globalThis.fetch = realFetch
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  rmSync(dir, { recursive: true, force: true })
})

function makeTools() {
  const specs = []
  apply({
    tools: { register: (spec) => { specs.push(spec); return () => {} } },
    webServer: { register: () => () => {} },
    effect: (fn) => fn(),
    settings: { describe: () => [], update: async () => {} },
    connection: { admit: () => ({ peer: { id: 'owner' } }) },
  })
  return specs
}

test('未来七天逐次预览，仅保留有闹铃的插件实例，并统计同分钟提醒', async () => {
  const tool = makeTools().find(s => s.name === 'icloud_upcoming')
  const week = await tool.execute({ days: 7, expand: true })
  assert.equal(week.mode, 'agenda')
  assert.equal(week.truncated, false)
  assert.equal(week.unsupported, 1)
  assert.deepEqual(week.items.map(r => r.title), ['晨读', '晨跑', '晨读', '晨读'])
  assert.deepEqual(week.items.map(r => r.concurrent), [2, 2, 1, 1])
  assert.equal(week.items[2].whenIso, new Date(+future + 2 * 86400_000).toISOString())
  const at = await tool.execute({ check_when: future.toISOString() })
  assert.equal(at.mode, 'same_minute')
  assert.equal(at.count, 2)
  assert.equal((await tool.execute({ check_when: secondDay.toISOString() })).count, 0)
  assert.equal((await tool.execute({ check_when: '下周' })).ok, false)
})

test('icloud_upcoming：已结束的一次性事件不出现在列表里，也不误标 unsupported', async () => {
  const specs = makeTools()
  const tool = specs.find((s) => s.name === 'icloud_upcoming')
  assert.ok(tool, '应注册 icloud_upcoming')
  const out = await tool.execute({ days: 7 })
  assert.equal(out.ok, true, out.reason ?? '')
  const titles = (out.items ?? []).map((i) => i.title)
  assert.ok(!titles.includes('昨天的快递'), `过去的一次性事件不该出现：${titles.join('、')}`)
  for (const item of out.items ?? []) {
    assert.ok(!(item.unsupported && !item.reason), `unsupported 必须带原因：${JSON.stringify(item)}`)
  }
})

test('icloud_upcoming：超出支持子集的未来事件要显示并标 unsupported + 原因', async () => {
  const specs = makeTools()
  const tool = specs.find((s) => s.name === 'icloud_upcoming')
  const out = await tool.execute({ days: 7 })
  const item = (out.items ?? []).find((i) => i.title === '每月第一个周一（BYSETPOS）')
  assert.ok(item, '规则不支持的未来事件也要显示（不能静默消失）')
  assert.equal(item.unsupported, true)
  assert.ok(item.reason, '应给出算不准的原因')
})
