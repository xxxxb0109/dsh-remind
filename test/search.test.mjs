import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { agenda } from '../lib/agenda.mjs'
import { buildEventIcs, icsStamp, stableEventUid } from '../lib/caldav.mjs'
import { apply } from '../lib/index.js'

const start = new Date(Date.now() + 86400000)
start.setUTCHours(23, 45, 5, 0)
const when = start.toISOString()
const calendar = '/123/calendars/dsh/'
const calendarHref = 'https://caldav.icloud.com.cn' + calendar

// 只使用临时配置和内存中的 CalDAV。记录所有请求，核查关键词不会随 REPORT 发出。
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ir-search-'))
  const env = { DSH_HOME: dir, DSH_ICLOUD_APPLE_ID: 'test@example.invalid', DSH_ICLOUD_APP_PASSWORD: 'fixture' }
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'dsh-icloud-remind'))
  writeFileSync(join(dir, 'dsh-icloud-remind', 'config.json'), JSON.stringify({
    calendar: 'DSH 提醒', calendar_href: calendarHref, lead_minutes: 0, timezone: 'UTC',
  }))
  const store = new Map()
  const requests = []
  const multi = body => new Response(`<multistatus xmlns="DAV:">${body}</multistatus>`, { status: 207 })
  const response = (href, props) => `<response><href>${href}</href><propstat><prop>${props}</prop>`
    + '<status>HTTP/1.1 200 OK</status></propstat></response>'
  t.mock.method(globalThis, 'fetch', async (url, { method, body, headers }) => {
    const path = new URL(url).pathname
    requests.push({ url, method, body })
    if (path === '/.well-known/caldav') return new Response('', { status: 400 })
    if (method === 'PROPFIND') {
      if (path === '/') return multi(response(path, '<current-user-principal><href>/123/principal/</href></current-user-principal>'))
      if (path === '/123/principal/') return multi(response(path, '<calendar-home-set><href>/123/calendars/</href></calendar-home-set>'))
      if (path === '/123/calendars/') return multi(response(calendar,
        '<displayname>DSH 提醒</displayname><resourcetype><calendar/></resourcetype><comp name="VEVENT"/>'))
    }
    if (method === 'REPORT' && path === calendar) {
      return multi([...store].map(([href, ics]) => response(href,
        `<c:calendar-data>${ics.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</c:calendar-data>`)).join(''))
    }
    if (method === 'PUT' && path.startsWith(calendar)) {
      assert.equal(headers['if-none-match'], '*')
      if (store.has(path)) return new Response('', { status: 412 })
      store.set(path, body)
      return new Response('', { status: 201 })
    }
    if (method === 'GET' && store.has(path)) return new Response(store.get(path), { headers: { etag: '"one"' } })
    throw new Error(`意外请求 ${method} ${path}`)
  })
  const tools = {}
  apply({ tools: { register(spec) { tools[spec.name] = spec.execute } } })
  return { store, requests, remind: tools.icloud_remind, upcoming: tools.icloud_upcoming }
}

test('旧版 UID 和默认 15 分钟不变。地点和非默认时长参与去重，换行不会注入新属性', async t => {
  const { remind, store, upcoming } = fixture(t)
  const args = { title: '复诊', when, note: '测试备注' }
  const old = await remind(args)
  assert.equal(old.ok, true, old.reason)
  assert.equal(old.uid, stableEventUid({
    calendarHref, title: args.title, start, opId: JSON.stringify([args.note, 0, '', [], []]),
  }))
  const first = store.get(calendar + old.uid + '.ics')
  assert.ok(first.includes('DTEND:' + icsStamp(new Date(+start + 15 * 60000))))
  assert.doesNotMatch(first, /LOCATION:/)
  assert.equal((await remind({ ...args, duration_minutes: 15, location: ' ' })).existing, true)

  const location = ' Ａ区,楼上;门诊\\西\r\nATTENDEE:无 '
  const place = 'Ａ区,楼上;门诊\\西 ATTENDEE:无'
  const withLocation = await remind({ ...args, location })
  const longer = await remind({ ...args, location, duration_minutes: 30 })
  assert.equal(longer.location, place)
  assert.equal(longer.durationMinutes, 30)
  assert.equal(new Set([old.uid, withLocation.uid, longer.uid]).size, 3)
  assert.equal(store.size, 3)
  const ics = store.get(calendar + longer.uid + '.ics').replace(/\r\n /g, '')
  assert.ok(ics.includes('DTEND:' + icsStamp(new Date(+start + 30 * 60000))))
  assert.ok(ics.includes('LOCATION:Ａ区\\,楼上\\;门诊\\\\西 ATTENDEE:无'))
  assert.doesNotMatch(ics, /^ATTENDEE:/m)
  assert.equal((await remind({ ...args, location: place, duration_minutes: 30 })).existing, true)
  const found = await upcoming({ keyword: ' a区 ' })
  assert.deepEqual(found.items.map(item => item.location), [place, place])
})

test('412 回读发现地点或结束时间在别处被改过，保留原记录并提示冲突', async t => {
  const { remind, store } = fixture(t)
  const args = { title: '复诊', when, location: '西门', duration_minutes: 30 }
  const first = await remind(args)
  assert.equal(first.ok, true, first.reason)
  const path = calendar + first.uid + '.ics'
  const ics = store.get(path)
  for (const changed of [ics.replace('西门', '东门'), ics.replace(/^DTEND:.+$/m, 'DTEND:20990101T000000Z')]) {
    store.set(path, changed)
    const result = await remind(args)
    assert.equal(result.ok, false)
    assert.equal(result.status, 412)
    assert.equal(store.get(path), changed)
    assert.equal(store.size, 1)
  }
})

test('本地搜索标题或地点，不搜索和返回备注。逐次结果保留其它标题的同分钟冲突数', async t => {
  const { store, requests, upcoming } = fixture(t)
  const add = (uid, opts) => store.set(calendar + uid + '.ics', buildEventIcs({ uid, start, ...opts }))
  const location = '东楼' + '门诊部'.repeat(12) + 'Ａ２０３'
  add('a', { title: '复诊预约', location, rrule: 'FREQ=DAILY;COUNT=3', exdates: [new Date(+start + 86400000)] })
  add('b', { title: '其它提醒', note: '复诊预约 私密备注' })
  add('c', { title: '领资料', location: '复诊处', alarm: false })
  add('d', { title: '✓ 复诊结束' })
  store.set(calendar + 'other.ics', buildEventIcs({ uid: 'other', title: '复诊', start })
    .replace(/PRODID:.+/, 'PRODID:External'))
  const list = await upcoming({ keyword: '复诊' })
  assert.equal(list.ok, true, list.reason)
  assert.deepEqual(list.items.map(item => item.title), ['复诊预约', '领资料', '复诊结束'])
  assert.ok(!('location' in list.items[2]))
  const expanded = await upcoming({ expand: true, keyword: 'a203', days: 7 })
  assert.deepEqual(expanded.items.map(i => [i.location, i.concurrent]), [[location, 2], [location, 1]])
  assert.deepEqual(expanded.items.map(i => i.whenIso), [when, new Date(+start + 2 * 86400000).toISOString()])
  assert.equal((await upcoming({ keyword: '私密备注' })).count, 0)
  const all = await upcoming({ check_when: when })
  assert.equal(all.count, 2)
  assert.doesNotMatch(JSON.stringify(all), /私密备注|DESCRIPTION/)
  assert.doesNotMatch(JSON.stringify(requests), /复诊|私密备注|a203/)
})

test('时长、地点、关键词无效或把关键词与同分钟检查同时传入时，拒绝且不联网', async t => {
  const { remind, upcoming, requests } = fixture(t)
  const args = { title: '复诊', when }
  for (const duration_minutes of [0, 1.5, -1, 1441, '30', null]) {
    assert.equal((await remind({ ...args, duration_minutes })).ok, false)
  }
  assert.equal((await remind({ ...args, location: {} })).ok, false)
  for (const keyword of ['', '  ', false, null]) assert.equal((await upcoming({ keyword })).ok, false)
  assert.match((await upcoming({ keyword: '复诊', check_when: when })).reason, /check_when/)
  assert.equal(requests.length, 0)
})

test('逐次搜索在条数上限前筛选，不因前 200 条无关提醒漏报匹配项', () => {
  const row = { title: '其它提醒', managed: true, hasAlarm: true, dtstart: icsStamp(start) }
  const rows = [...Array(200).fill(row), { ...row, title: '复诊' }]
  const range = agenda(rows, { keyword: '复诊' })
  assert.equal(range.count, 1)
  assert.equal(range.items[0].concurrent, 201)
  assert.equal(range.truncated, false)
})
