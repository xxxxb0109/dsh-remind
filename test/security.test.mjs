/**
 * 安全边界回归用例（对应《0.1.0 审查报告》里标「高」的那几条）。
 *
 * 每个 test 的名字都对应审查报告里的一个实测失败场景，谁把它们改回来就会红：
 *   · 路径穿越：UID 写成 ../../Personal/victim 不能再越出专用日历
 *   · 外域重定向 / http 降级 / 换端口：必须在发出凭据之前拒绝
 *   · 伪造缓存：seed 只接受落在日历根目录下的集合
 *   · 同名误删：09:00 和 14:00 两条同名提醒，给 09:00 只能命中一条
 *   · 非法时间：2027-02-30 必须返回 null，不能被 JS 滚成 3 月 2 日
 *   · ICS 回读：多条 EXDATE、长中文标题折行、逗号转义都要完整还原
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ICloudCalDAV, assertAppleUrl, buildEventIcs, isWithinHome, parseIcsStamp, resolveResourceHref,
} from '../lib/caldav.mjs'
import { parseWhen, sameOccurrence } from '../lib/index.js'

const COLLECTION = 'https://caldav.icloud.com/123/calendars/dsh-remind/'
const SECURE_HOME = 'https://caldav.icloud.com/123/calendars/'

// --------------------------------------------------------------------------- //
// 1. 只许连 Apple（外域 / http 降级 / userinfo / 换端口）
// --------------------------------------------------------------------------- //
test('URL 门禁：正常 Apple 入口与分片通过', () => {
  for (const url of [
    'https://caldav.icloud.com/',
    'https://caldav.icloud.com.cn/',
    'https://p45-caldav.icloud.com.cn/123/calendars/',
    'https://p01-caldav.icloud.com/123/principal/',
  ]) {
    assert.equal(assertAppleUrl(url).protocol, 'https:')
  }
})

test('URL 门禁：外域、http 降级、userinfo、换端口都在发请求前被拒绝', () => {
  const bad = [
    'https://evil.example.com/steal',        // 外域
    'http://caldav.icloud.com/',             // 明文
    'https://user:pw@caldav.icloud.com/',    // userinfo
    'https://caldav.icloud.com:8443/',       // 换端口
    'https://caldav.icloud.com.evil.cn/',    // 前缀伪装
    'https://evilcaldav.icloud.com/',        // 子域伪装
    'javascript:alert(1)',
  ]
  for (const url of bad) {
    assert.throws(() => assertAppleUrl(url), undefined, `应当拒绝 ${url}`)
  }
})

// --------------------------------------------------------------------------- //
// 2. 路径穿越：资源地址必须落在绑定的集合里
// --------------------------------------------------------------------------- //
test('路径穿越：UID 样式的删除地址被拒绝（不会再打到 /Personal/victim.ics）', () => {
  assert.throws(() => resolveResourceHref(COLLECTION, '../../Personal/victim.ics'))
  assert.throws(() => resolveResourceHref(COLLECTION, '%2e%2e/Personal/victim.ics'))
  assert.throws(() => resolveResourceHref(COLLECTION, '/Personal/victim.ics'))
})

test('路径穿越：外域资源地址、非 .ics、带查询串一律拒绝', () => {
  assert.throws(() => resolveResourceHref(COLLECTION, 'https://evil.example.com/x.ics'))
  assert.throws(() => resolveResourceHref(COLLECTION, 'https://caldav.icloud.com/123/calendars/dsh-remind/'))
  assert.throws(() => resolveResourceHref(COLLECTION, 'abc.txt'))
  assert.throws(() => resolveResourceHref(COLLECTION, 'abc.ics?x=1'))
})

test('路径穿越：同一集合里的正常资源地址通过', () => {
  assert.equal(
    resolveResourceHref(COLLECTION, '/123/calendars/dsh-remind/abc123.ics'),
    'https://caldav.icloud.com/123/calendars/dsh-remind/abc123.ics',
  )
})

test('缓存被改写：seed 拒绝越界地址与不一致主机', () => {
  const mk = () => new ICloudCalDAV({ appleId: 'a@b.c', appPassword: 'x' })
  assert.equal(mk().seed({ host: 'caldav.icloud.com', principal: 'https://caldav.icloud.com/1/p/', home: SECURE_HOME }), true)
  // 缓存里的 home 指向外域
  assert.equal(mk().seed({ host: 'caldav.icloud.com', principal: 'https://caldav.icloud.com/1/p/', home: 'https://evil.cn/123/calendars/' }), false)
  // host 字段与实际地址不一致
  assert.equal(mk().seed({ host: 'evil.cn', principal: 'https://caldav.icloud.com/1/p/', home: SECURE_HOME }), false)
})

test('缓存被改写：集合地址必须在日历根目录下（isWithinHome）', () => {
  assert.equal(isWithinHome(SECURE_HOME, 'https://caldav.icloud.com/123/calendars/dsh-remind/'), true)
  assert.equal(isWithinHome(SECURE_HOME, 'https://caldav.icloud.com/123/calendars/'), false)
  assert.equal(isWithinHome(SECURE_HOME, 'https://caldav.icloud.com/123/other/'), false)
  assert.equal(isWithinHome(SECURE_HOME, 'https://evil.cn/123/calendars/x/'), false)
})

// --------------------------------------------------------------------------- //
// 3. 时间校验：非法日期不许被静默改写
// --------------------------------------------------------------------------- //
test('时间校验：2 月 30 日、25 点这类越界时间返回 null（不滚成 3 月 2 日）', () => {
  assert.equal(parseWhen('2027-02-30 09:00'), null)
  assert.equal(parseWhen('2027-02-29 09:00'), null) // 2027 不是闰年
  assert.equal(parseWhen('2026-11-13 25:90'), null)
  assert.equal(parseWhen('2026-13-01 09:00'), null)
  assert.equal(parseWhen('2027-02-30T09:00:00+08:00'), null)
})

test('时间校验：合法时间照常解析，秒不丢', () => {
  const a = parseWhen('2026-11-13 09:00:45')
  assert.equal(a.getHours(), 9)
  assert.equal(a.getSeconds(), 45)
  const b = parseWhen('2026-11-13T09:00:00+08:00')
  assert.equal(b.getUTCHours(), 1)
})

// --------------------------------------------------------------------------- //
// 4. 同名误删：必须唯一命中
// --------------------------------------------------------------------------- //
const rowAt = (iso, extra = {}) => ({
  uid: `u-${iso}`,
  href: `${COLLECTION}${iso}.ics`,
  dtstart: iso,
  rrule: '',
  exdates: [],
  rdates: [],
  ...extra,
})

test('同名误删：09:00 与 14:00 两条同名，给 09:00 只命中一条', () => {
  // anchor 显式绑北京时间（不随测试机时区漂移）：2026-11-13 09:00+08:00 = 01:00Z
  const anchor = parseWhen('2026-11-13T09:00:00+08:00')
  const nine = rowAt('20261113T010000Z')  // 北京 09:00
  const two = rowAt('20261113T060000Z')   // 北京 14:00
  assert.equal(sameOccurrence(nine, anchor), true)
  assert.equal(sameOccurrence(two, anchor), false)
})

test('同名误删：只匹配指定时刻', () => {
  const anchor = parseWhen('2026-11-13T09:00:00+08:00')
  assert.equal(sameOccurrence(rowAt('20261113T010000Z'), anchor), true)
  assert.equal(sameOccurrence(rowAt('20261113T010100Z'), anchor), false)
})

test('同名误删：重复提醒按发生时间定位，不是按第一次 DTSTART', () => {
  const anchor = parseWhen('2026-11-23T09:00:00+08:00') // 第二个周一（北京 09:00）
  const weekly = rowAt('20261116T010000Z', { rrule: 'FREQ=WEEKLY;BYDAY=MO' })
  assert.equal(sameOccurrence(weekly, anchor), true)
  assert.equal(sameOccurrence(weekly, parseWhen('2026-11-24T09:00:00+08:00')), false) // 周二不命中
})

// --------------------------------------------------------------------------- //
// 5. ICS 回读：多条 EXDATE、折行长标题、逗号转义
// --------------------------------------------------------------------------- //
function reportXml(entries) {
  const body = entries.map(({ href, etag, ics }) => (
    '<d:response><d:href>' + href + '</d:href><d:propstat><d:prop>'
    + (etag ? `<d:getetag>${etag}</d:getetag>` : '')
    + `<cal:calendar-data>${ics}</cal:calendar-data>`
    + '</d:prop></d:propstat></d:response>'
  )).join('')
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">' + body + '</d:multistatus>'
}

const LONG_TITLE = '这是一个非常长的中文标题用来测试折行回读会不会被截断，逗号,也要还原'
const MONDAYS = [23, 30, 7, 14, 21, 28]
const EXDATES = [
  ...MONDAYS.slice(0, 3).map((d) => new Date(Date.UTC(2026, 10, d, 9))),
  ...MONDAYS.slice(3).map((d) => new Date(Date.UTC(2026, 11, d, 9))),
]
// 用插件自己生成 ICS 再喂回去 —— 审查报告里 6 条只读回 3 条就是这套路径
const GOOD_ICS = buildEventIcs({
  uid: '../../Personal/victim',
  title: LONG_TITLE,
  start: new Date(Date.UTC(2026, 10, 16, 9)),
  rrule: 'FREQ=WEEKLY;BYDAY=MO;WKST=MO',
  exdates: EXDATES,
})

test('ICS 回读：6 条折行 EXDATE 全部读回，长中文标题不截断、逗号转义还原', async () => {
  const client = new ICloudCalDAV({ appleId: 'a@b.c', appPassword: 'x' })
  client.seed({ host: 'caldav.icloud.com', principal: 'https://caldav.icloud.com/123/p/', home: SECURE_HOME })

  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(reportXml([
    { href: '/123/calendars/dsh-remind/good.ics', etag: '"etag-1"', ics: GOOD_ICS },
  ]), { status: 207 })
  try {
    const rows = await client.listEvents(COLLECTION)
    assert.equal(rows.length, 1)
    const row = rows[0]
    assert.equal(row.title, LONG_TITLE, '折行长标题必须完整还原')
    assert.equal(row.exdates.length, 6, '6 条 EXDATE 一条都不能丢')
    assert.equal(row.href, 'https://caldav.icloud.com/123/calendars/dsh-remind/good.ics')
    assert.equal(row.etag, '"etag-1"')
    // UID 只当数据：恶意 UID 不再变成路径
    assert.equal(row.uid, '../../Personal/victim')
  } finally {
    globalThis.fetch = original
  }
})

test('ICS 回读：集合外的资源地址整条丢弃，不做越界写入', async () => {
  const client = new ICloudCalDAV({ appleId: 'a@b.c', appPassword: 'x' })
  client.seed({ host: 'caldav.icloud.com', principal: 'https://caldav.icloud.com/123/p/', home: SECURE_HOME })

  const outside = GOOD_ICS
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(reportXml([
    { href: '/123/calendars/dsh-remind/good.ics', etag: '"e1"', ics: GOOD_ICS },
    { href: '/123/calendars/other/evil.ics', etag: '"e2"', ics: outside },
  ]), { status: 207 })
  try {
    const rows = await client.listEvents(COLLECTION)
    assert.equal(rows.length, 1, '越界的资源必须被丢掉')
    assert.ok(rows[0].href.endsWith('/dsh-remind/good.ics'))
  } finally {
    globalThis.fetch = original
  }
})

test('删除接口：拿 UID 当路径调用会被拒绝，不会发出 DELETE', async () => {
  const client = new ICloudCalDAV({ appleId: 'a@b.c', appPassword: 'x' })
  client.seed({ host: 'caldav.icloud.com', principal: 'https://caldav.icloud.com/123/p/', home: SECURE_HOME })

  let calls = 0
  const original = globalThis.fetch
  globalThis.fetch = async () => { calls += 1; return new Response('', { status: 204 }) }
  try {
    await assert.rejects(() => client.deleteEvent(COLLECTION, '../../Personal/victim.ics'))
    assert.equal(calls, 0, '非法目标不该产生任何网络请求')
    await assert.rejects(() => client.deleteEvent(COLLECTION, 'https://evil.example.com/x.ics'))
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = original
  }
})

test('时间戳解析：折行里的 UTC 时间能认出来', () => {
  assert.equal(parseIcsStamp('20261116T090000Z').toISOString(), '2026-11-16T09:00:00.000Z')
  assert.equal(parseIcsStamp('乱七八糟'), null)
})
test('重定向防线：事件 GET/PUT/DELETE 遇到 302 到相邻集合时拒绝跟随', async () => {
  const client = new ICloudCalDAV({ appleId: 'a@b.c', appPassword: 'x' })
  client.seed({ host: 'caldav.icloud.com', principal: 'https://caldav.icloud.com/123/p/', home: SECURE_HOME })

  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    calls.push(`${init.method ?? 'GET'} ${String(input)}`)
    return {
      status: 302,
      headers: {
        get: (name) => (String(name).toLowerCase() === 'location' ? '/123/calendars/other/moved.ics' : null),
      },
      text: async () => '',
    }
  }
  try {
    const target = `${COLLECTION}event.ics`
    const got = await client.getEventIcs(COLLECTION, target)
    assert.equal(got.ok, false, '302 不能被当成成功')
    assert.equal(got.status, 302)
    assert.match(String(got.reason), /重定向/)

    const put = await client.putRawIcs(COLLECTION, target, 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n', { etag: '"e1"' })
    assert.equal(put.ok, false)

    const del = await client.deleteEvent(COLLECTION, target, { etag: '"e1"' })
    assert.equal(del.ok, false)

    // 只有三次原始请求：绝不能跟着 302 去相邻集合
    assert.equal(calls.length, 3, `不应该跟随重定向：${calls.join(' | ')}`)
    assert.ok(calls.every((c) => c.includes('/dsh-remind/')), '请求不能落到别的集合')
  } finally {
    globalThis.fetch = original
  }
})

// --------------------------------------------------------------------------- //
// 8. 0.2 A：ETag / If-Match 并发保护
// ============================================================================
// 场景：读完一条事件、准备改它的时候，用户在 iPhone/网页上又改了一次。
// 写入只认用户选择的版本。服务器回 412 时结束操作，请用户刷新。
// --------------------------------------------------------------------------- //
const ETAG_TARGET = `${COLLECTION}etag.ics`

function makeEtagClient() {
  const client = new ICloudCalDAV({ appleId: 'a@b.c', appPassword: 'x' })
  client.seed({ host: 'caldav.icloud.com', principal: 'https://caldav.icloud.com/123/p/', home: SECURE_HOME })
  return client
}

/** setEventDone 会写本机闹铃账本，给它一个临时 DSH_HOME，别污染开发者本机 */
async function withTempHome(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ir-sec-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    return await fn(dir)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(dir, { recursive: true, force: true })
  }
}

const etagIcs = () => buildEventIcs({
  uid: 'u-etag', title: '开会', start: new Date('2026-11-20T01:00:00Z'), leadMinutes: 10,
})

test('getEventIcs 返回服务器 ETag；putRawIcs 用它带 If-Match，过期时明确报冲突', async () => {
  const original = globalThis.fetch
  const puts = []
  let current = '"e1"'
  globalThis.fetch = async (_url, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase()
    const headers = init.headers ?? {}
    if (method === 'GET') return new Response(etagIcs(), { status: 200, headers: { etag: current } })
    if (method === 'PUT') {
      puts.push(headers['if-match'])
      // 手里的 ETag 与当前资源不一致 = 别处改过 → 412
      if (headers['if-match'] && headers['if-match'] !== current) return new Response('', { status: 412 })
      current = '"e2"'
      return new Response(null, { status: 204, headers: { etag: current } })
    }
    return new Response('', { status: 405 })
  }
  try {
    const client = makeEtagClient()
    const got = await client.getEventIcs(COLLECTION, ETAG_TARGET)
    assert.equal(got.ok, true)
    assert.equal(got.etag, '"e1"', 'GET 也要把 ETag 带回来（PUT 要用）')
    const put = await client.putRawIcs(COLLECTION, ETAG_TARGET, got.ics)
    assert.equal(put.ok, true, '带对 ETag 的写应当成功')
    assert.deepEqual(puts, ['"e1"'], '覆盖写必须带 If-Match（缓存里的 ETag）')

    // 显式传一个过期 ETag：putRawIcs 自己不知道"变更"是什么，返回冲突，让调用方提示刷新
    const stale = await client.putRawIcs(COLLECTION, ETAG_TARGET, got.ics, '"e1"')
    assert.equal(stale.ok, false)
    assert.equal(stale.status, 412)
    assert.match(String(stale.reason), /别处改过/)
  } finally {
    globalThis.fetch = original
  }
})

test('完成与跳过：首次写入返回 412 即停止，保留报告中的版本', async () => {
  const original = globalThis.fetch
  try {
    await withTempHome(async () => {
      for (const action of ['done', 'skip']) {
        const calls = []
        globalThis.fetch = async (_url, init) => {
          calls.push([init.method, init.headers['if-match']])
          if (init.method === 'GET') return new Response(etagIcs(), { status: 200, headers: { etag: '"e1"' } })
          return new Response('', { status: 412 })
        }
        const client = makeEtagClient()
        const expected = { uid: 'u-etag', etag: '"e1"' }
        const result = action === 'done'
          ? await client.setEventDone(COLLECTION, ETAG_TARGET, true, expected)
          : await client.setEventExdates(COLLECTION, ETAG_TARGET, { add: [new Date('2026-11-23T01:00:00Z')] }, expected)
        assert.equal(result.status, 412)
        assert.match(result.reason, /别处改过/)
        assert.deepEqual(calls, [['GET', undefined], ['PUT', '"e1"']])
      }
    })
  } finally {
    globalThis.fetch = original
  }
})

test('完成：REPORT 后 ETag 或 UID 已变化时拒绝发出 PUT', async () => {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (_url, init) => {
    calls.push(init.method)
    return new Response(etagIcs(), { status: 200, headers: { etag: '"changed"' } })
  }
  try {
    const client = makeEtagClient()
    for (const expected of [{ uid: 'u-etag', etag: '"selected"' }, { uid: 'other', etag: '"changed"' }]) {
      const result = await client.setEventDone(COLLECTION, ETAG_TARGET, true, expected)
      assert.equal(result.status, 412)
    }
    assert.deepEqual(calls, ['GET', 'GET'])
  } finally {
    globalThis.fetch = original
  }
})

test('删除：用 REPORT 的 ETag 发送一次 If-Match，冲突后停止', async () => {
  const original = globalThis.fetch
  const xml = reportXml([{ href: ETAG_TARGET, etag: '"e1"', ics: etagIcs() }])
  const calls = []
  globalThis.fetch = async (_url, init) => {
    calls.push([init.method, init.headers['if-match']])
    if (init.method === 'REPORT') return new Response(xml, { status: 207 })
    return new Response('', { status: 412 })
  }
  try {
    const client = makeEtagClient()
    const [row] = await client.listEvents(COLLECTION)
    assert.equal(row.etag, '"e1"')
    const result = await client.deleteEvent(COLLECTION, row.href, { uid: row.uid, etag: row.etag })
    assert.equal(result.status, 412)
    assert.match(result.reason, /别处改过/)
    assert.deepEqual(calls, [['REPORT', undefined], ['DELETE', '"e1"']])
  } finally {
    globalThis.fetch = original
  }
})

test('无有效强 ETag 时不覆盖也不删除已有资源', async () => {
  const original = globalThis.fetch
  const calls = []
  let etag = ''
  globalThis.fetch = async (_url, init) => {
    calls.push(init.method)
    return new Response(etagIcs(), { status: 200, headers: { etag } })
  }
  try {
    const client = makeEtagClient()
    for (const missing of ['', 'W/"weak"']) {
      etag = missing
      const done = await client.setEventDone(COLLECTION, ETAG_TARGET, true, { uid: 'u-etag', etag: '"e1"' })
      const del = await client.deleteEvent(COLLECTION, ETAG_TARGET, { uid: 'u-etag', etag })
      assert.equal(done.status, 428)
      assert.equal(del.status, 428)
    }
    assert.deepEqual(calls, ['GET', 'GET'])
  } finally {
    globalThis.fetch = original
  }
})

test('创建事件和日历都停在原始集合的响应，拒绝跟随重定向', async () => {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init) => {
    calls.push({ path: new URL(String(input)).pathname, method: init.method, headers: init.headers })
    return new Response('', { status: 307, headers: { Location: '/123/calendars/other/' } })
  }
  try {
    const client = makeEtagClient()
    const created = await client.putEvent({
      title: '提醒', startUtc: new Date('2027-03-15T09:00:00Z'), calendarHref: COLLECTION,
    })
    const calendar = await client.createCalendar('日历')
    assert.equal(created.status, 307)
    assert.equal(created.ok, false)
    assert.equal(calendar.ok, false)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].headers['if-none-match'], '*')
    assert.match(calls[0].path, /dsh-remind/)
    assert.equal(calls[1].method, 'MKCALENDAR')
  } finally {
    globalThis.fetch = original
  }
})
