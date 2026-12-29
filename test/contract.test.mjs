/**
 * 离线契约测试。REPORT 样本完全由人工合成，覆盖命名空间、属性顺序、折行和转义。
 * 仅允许随包发布约定的四个虚构探针，不使用任何真实账号导出的记录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ICloudCalDAV, buildEventIcs, chooseEventTimeBase, describeTimeBase, parseIcsStamp,
} from '../lib/caldav.mjs'
import {
  buildRrule, buildWorkdayRecurrence, exdateStampForRow, expandRowOccurrences, isSupportedRrule,
  parseRrule, timeBasisOfRow,
} from '../lib/rrule.mjs'
import { builtinWorkdaysRange } from '../lib/holidays.mjs'
import { validateSeriesStart, workdayCoverageNote } from '../lib/index.js'
import { checkFixture } from '../scripts/capture-fixture.mjs'

const pad = (n) => String(n).padStart(2, '0')
const ymdLocal = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

const fixture = readFileSync(new URL('./fixtures/apple-report.sanitized.xml', import.meta.url), 'utf8')
const HOME = 'https://caldav.icloud.com/ACCOUNT/calendars/'
const COLLECTION = 'https://caldav.icloud.com/ACCOUNT/calendars/CALENDAR/'

function makeClient() {
  const client = new ICloudCalDAV({ appleId: 'a@b.c', appPassword: 'x' })
  client.seed({ host: 'caldav.icloud.com', principal: 'https://caldav.icloud.com/ACCOUNT/principal/', home: HOME })
  return client
}

async function withFetch(body, fn) {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(body, { status: 207 })
  try { return await fn() } finally { globalThis.fetch = original }
}

test('契约：合成 REPORT 仅含一个集合和四个指定探针，混入非探针时自检拒绝', async () => {
  const check = checkFixture(fixture, fixture)
  assert.equal(check.ok, true, '包内样本必须通过探针自检')
  assert.equal(check.summaryCount, 4)
  assert.equal(fixture.match(/<(?:\w+:)?response\b/gi)?.length, 5)
  assert.equal(fixture.match(/<(?:\w+:)?collection\b/gi)?.length, 1)
  assert.equal(fixture.match(/^BEGIN:VEVENT\s*$/gmi)?.length, 4)
  const mixed = fixture.replace('SUMMARY:【契约探针】', 'SUMMARY:【虚构外部事件】')
  assert.equal(checkFixture(mixed, mixed).ok, false)
  const rows = await withFetch(fixture, () => makeClient().listEvents(COLLECTION))
  assert.equal(rows.length, 4)
  for (const key of ['text', 'fold', 'dates', 'seconds']) {
    const row = rows.find(r => r.uid === 'probe-' + key)
    assert.ok(row?.managed && row.summary.startsWith('【契约探针】'))
    assert.equal(row.href, `${COLLECTION}probe-${key}.ics`)
    assert.equal(row.etag, `"synthetic-${key}"`)
  }
})

test('契约：合成标题和地点的 ICS 转义与 XML 实体原样还原', async () => {
  const rows = await withFetch(fixture, () => makeClient().listEvents(COLLECTION))
  const hit = rows.find(r => r.uid === 'probe-text')
  assert.equal(hit.summary, '【契约探针】逗号,分号;反斜杠\\标题')
  assert.equal(hit.location, '甲,乙;丙\\丁 & <虚构地点>')
  assert.equal(hit.hasAlarm, true)
})

test('契约：长中文 + emoji 标题不截断', async () => {
  const rows = await withFetch(fixture, () => makeClient().listEvents(COLLECTION))
  const hit = rows.find(r => r.uid === 'probe-fold')
  assert.equal(hit.summary, '【契约探针】🎉长标题第一段第二段中文继续折行第三段,带逗号')
  assert.equal(hit.hasAlarm, false)
})

test('契约：合成跨年探针的两个 EXDATE 和一个 RDATE 全部读回', async () => {
  const rows = await withFetch(fixture, () => makeClient().listEvents(COLLECTION))
  const hit = rows.find(r => r.uid === 'probe-dates')
  assert.equal(hit.summary, '【契约探针】跨年工作日')
  assert.equal(hit.rrule, 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;COUNT=8')
  assert.deepEqual(hit.exdates.map(d => d.toISOString()), ['2099-12-31T02:00:00.000Z', '2100-01-01T02:00:00.000Z'])
  assert.deepEqual(hit.rdates.map(d => d.toISOString()), ['2100-01-02T02:00:00.000Z'])
})

test('契约：秒级 DTSTART 原样保留（不抹秒）', async () => {
  const rows = await withFetch(fixture, () => makeClient().listEvents(COLLECTION))
  const hit = rows.find(r => r.uid === 'probe-seconds')
  assert.equal(hit.summary, '【契约探针】秒级时间')
  assert.equal(hit.dtstart, '20990104T010045Z')
  assert.deepEqual(hit.exdates.map(d => d.toISOString()), ['2099-01-05T01:00:45.000Z'])
})

test('契约：自产 ICS 喂回真实格式（折行/换行标题/转义）能完整回读', async () => {
  const hardTitle = '逗号,分号;反斜杠\\换行\n第二行🎉'
  const ics = buildEventIcs({
    uid: 'contract-1',
    title: hardTitle,
    start: new Date('2027-03-01T01:00:00Z'),
    rrule: 'FREQ=WEEKLY;BYDAY=MO,WE;WKST=MO',
    exdates: [new Date('2027-03-03T01:00:00Z'), new Date('2027-03-08T01:00:00Z')],
  })
  const xmlBody = '<?xml version="1.0" encoding="utf-8"?>'
    + '<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">'
    + '<d:response><d:href>/ACCOUNT/calendars/CALENDAR/contract-1.ics</d:href>'
    + '<d:propstat><d:prop><d:getetag>"e1"</d:getetag>'
    + `<cal:calendar-data>${ics.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</cal:calendar-data>`
    + '</d:prop></d:propstat></d:response></d:multistatus>'
  const rows = await withFetch(xmlBody, () => makeClient().listEvents(COLLECTION))
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(row.summary, hardTitle, `标题往返不一致：${JSON.stringify(row.summary)}`)
  assert.equal(row.exdates.length, 2, 'EXDATE 数量对不上')
  assert.match(String(row.rrule), /BYDAY=MO,WE/)
})

// ===========================================================================
// 0.1.3 H1：写给 iCloud 的重复事件按"本地墙钟"基准（TZID / 浮动），回读也要还原
// ===========================================================================
function reportXml(entries) {
  const body = entries.map(({ href, etag, ics }) => (
    '<d:response><d:href>' + href + '</d:href><d:propstat><d:prop>'
    + (etag ? `<d:getetag>${etag}</d:getetag>` : '')
    + `<cal:calendar-data>${String(ics).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</cal:calendar-data>`
    + '</d:prop></d:propstat></d:response>'
  )).join('')
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">' + body + '</d:multistatus>'
}

test('H1：putEvent 写重复事件用本地墙钟基准，读回还是同一批时刻（TZID/浮动都不丢）', async () => {
  const start = new Date(2026, 10, 17, 7, 30, 0) // 本机周二 07:30（UTC+8 即北京周二 07:30）
  const offAt = new Date(2026, 10, 18, 7, 30, 0) // 周三放假
  const expectedBasis = chooseEventTimeBase(start)
  const client = makeClient()
  let putBody = ''
  const original = globalThis.fetch
  globalThis.fetch = async (_url, init = {}) => {
    putBody = String(init.body ?? '')
    return new Response('', { status: 201 })
  }
  let result
  try {
    result = await client.putEvent({
      title: '打卡',
      startUtc: start,
      calendarHref: COLLECTION,
      rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=MO',
      exdates: [offAt],
    })
  } finally {
    globalThis.fetch = original
  }
  assert.equal(result.ok, true)
  assert.equal(result.timeBasis, describeTimeBase(expectedBasis), '结果要回时间基准，方便排查"错日"')

  // 写出的 DTSTART/EXDATE 必须和基准自洽：BYDAY 才能在本地日历上解释
  // （VTIMEZONE 里也有 DTSTART，得先跳过它）
  const bodyLines = putBody.split('\r\n')
  const eventStart = bodyLines.findIndex((l) => l === 'BEGIN:VEVENT')
  const dtstartLine = bodyLines.slice(eventStart + 1).find((l) => l.startsWith('DTSTART'))
  if (expectedBasis.mode === 'tzid') {
    assert.match(dtstartLine, /^DTSTART;TZID=Asia\/Shanghai:20261117T073000$/)
    assert.match(putBody, /BEGIN:VTIMEZONE/)
    assert.match(putBody, /TZOFFSETTO:\+0800/)
    assert.match(putBody, /^EXDATE;TZID=Asia\/Shanghai:20261118T073000$/m)
  } else if (expectedBasis.mode === 'floating') {
    assert.match(dtstartLine, /^DTSTART:20261117T073000$/)
    assert.match(putBody, /^EXDATE:20261118T073000$/m)
  } else {
    assert.match(dtstartLine, /^DTSTART:\d{8}T\d{6}Z$/)
  }

  // 回读：把写出去的 ICS 原样喂回 REPORT，时刻不能变
  const rows = await withFetch(reportXml([{ href: '/ACCOUNT/calendars/CALENDAR/h1.ics', etag: '"e1"', ics: putBody }]),
    () => makeClient().listEvents(COLLECTION))
  assert.equal(rows.length, 1)
  assert.equal(parseIcsStamp(rows[0].dtstart).getTime(), +start, 'DTSTART 回读时刻变了')
  assert.equal(rows[0].exdates.length, 1)
  assert.equal(+rows[0].exdates[0], +offAt, 'EXDATE 回读时刻变了')
})

test('H1：回读 Apple 补全后的 VTIMEZONE（含历史 RRULE）不会把事件的 DTSTART/RRULE 认错', async () => {
  // 真机读回时 VTIMEZONE 会被补成完整历史规则，里面也有 DTSTART 和 RRULE ——
  // 解析必须只看 VEVENT，否则会拿时区规则的 DTSTART 当事件时间。
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VTIMEZONE',
    'TZID:Asia/Shanghai',
    'BEGIN:STANDARD',
    'TZOFFSETFROM:+0800',
    'TZOFFSETTO:+0800',
    'DTSTART:19700101T000000',
    'RRULE:FREQ=YEARLY;BYMONTH=1;BYDAY=1SU',
    'TZNAME:CST',
    'END:STANDARD',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    'UID:u-vtz',
    'DTSTAMP:20261113T160000Z',
    'DTSTART;TZID=Asia/Shanghai:20261117T073000',
    'DTEND;TZID=Asia/Shanghai:20261117T074500',
    'SUMMARY:打卡',
    'RRULE:FREQ=WEEKLY;WKST=MO;BYDAY=MO,TU,WE,TH,FR',
    'EXDATE;TZID=Asia/Shanghai:20261118T073000',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
  const rows = await withFetch(reportXml([{ href: '/ACCOUNT/calendars/CALENDAR/vtz.ics', etag: '"e2"', ics }]),
    () => makeClient().listEvents(COLLECTION))
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.equal(parseIcsStamp(row.dtstart).toISOString(), '2026-11-16T23:30:00.000Z', 'DTSTART 被 VTIMEZONE 的 DTSTART 顶掉了')
  assert.equal(row.dtstartTzid, 'Asia/Shanghai')
  assert.match(row.rrule, /BYDAY=MO,TU,WE,TH,FR/, 'RRULE 顺序可以变，但内容不能丢')
  assert.doesNotMatch(row.rrule, /BYMONTH=1/, 'RRULE 被时区规则顶掉了')
  assert.equal(+row.exdates[0], +new Date('2026-11-17T23:30:00Z'))
})

test('H1：读别人在日历里建的其他时区事件（夏令时）也按真实时刻解析', async () => {
  // Apple 读回时会带完整 VTIMEZONE（历史 STANDARD/DAYLIGHT + RRULE）。这里给一个
  // 美东 7 月的事件：正确时刻是 EDT(-4) = 11:30Z；如果拿 VTIMEZONE 里历史偏移
  // 或只用第一个 TZOFFSETTO 去换算，就会偏一小时。
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VTIMEZONE',
    'TZID:America/New_York',
    'BEGIN:STANDARD',
    'TZOFFSETFROM:-0456',
    'TZOFFSETTO:-0500',
    'DTSTART:18831118T120000',
    'END:STANDARD',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    'UID:u-ny',
    'DTSTAMP:20261113T160000Z',
    'DTSTART;TZID=America/New_York:20260715T073000',
    'SUMMARY:纽约的会',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
  const rows = await withFetch(reportXml([{ href: '/ACCOUNT/calendars/CALENDAR/ny.ics', etag: '"e3"', ics }]),
    () => makeClient().listEvents(COLLECTION))
  assert.equal(rows.length, 1)
  assert.equal(parseIcsStamp(rows[0].dtstart).toISOString(), '2026-07-15T11:30:00.000Z')
})

test('H1：工作日系列的节假日例外以 DTSTART 同一基准写进 ICS，回读仍是同一时刻', async () => {
  const start = new Date(2026, 11, 28, 9, 0, 0) // 本地 2026-12-28 周一
  const range = builtinWorkdaysRange()
  const wr = buildWorkdayRecurrence({ start, days: 10, builtin: range.table, coverage: range })
  const basis = chooseEventTimeBase(start)

  let putBody = ''
  const original = globalThis.fetch
  globalThis.fetch = async (_url, init = {}) => {
    putBody = String(init.body ?? '')
    return new Response('', { status: 201 })
  }
  try {
    await makeClient().putEvent({
      title: '打卡', startUtc: start, calendarHref: COLLECTION, rrule: wr.rrule, exdates: wr.exdates, rdates: wr.rdates,
    })
  } finally {
    globalThis.fetch = original
  }

  // 例外的写法必须跟着 DTSTART 的基准走（UTC-Z / TZID / 浮动三选一）
  // 先 unfold 再按属性比较：EXDATE 列表可能很长，会被物理折行（CRLF+空格）切开，
  // 拿折行首段当完整值在 UTC 时区下会假红（0.1.4 L2）。
  const unfolded = putBody.replace(/\r\n[ \t]/g, '')
  const bodyLines = unfolded.split('\r\n')
  const eventStart = bodyLines.findIndex((l) => l === 'BEGIN:VEVENT')
  const dtstartLine = bodyLines.slice(eventStart + 1).find((l) => l.startsWith('DTSTART'))
  const exdateLines = bodyLines.slice(eventStart + 1).filter((l) => l.startsWith('EXDATE'))
  assert.ok(exdateLines.length > 0, '跨年工作日系列应当有节假日例外')
  const tokensOf = (line) => line.slice(line.indexOf(':') + 1).split(',')
  if (basis.mode === 'tzid') {
    assert.match(dtstartLine, /^DTSTART;TZID=Asia\/Shanghai:/)
    for (const line of exdateLines) {
      assert.match(line, /^EXDATE;TZID=Asia\/Shanghai:/)
      for (const token of tokensOf(line)) assert.match(token, /^\d{8}T\d{6}$/, `TZID 例外不该带 Z：${token}`)
    }
  } else if (basis.mode === 'floating') {
    assert.doesNotMatch(dtstartLine, /TZID|Z$/)
    for (const line of exdateLines) {
      assert.match(line, /^EXDATE:/)
      for (const token of tokensOf(line)) assert.match(token, /^\d{8}T\d{6}$/, `浮动例外不该带 Z：${token}`)
    }
  } else {
    assert.match(dtstartLine, /Z$/)
    for (const line of exdateLines) {
      for (const token of tokensOf(line)) assert.match(token, /^\d{8}T\d{6}Z$/, `UTC 例外应当带 Z：${token}`)
    }
  }

  // 回读：例外时刻必须和生成时完全一致（2027 元旦 = 本地 09:00）
  const rows = await withFetch(reportXml([{ href: '/ACCOUNT/calendars/CALENDAR/wd.ics', etag: '"e4"', ics: putBody }]),
    () => makeClient().listEvents(COLLECTION))
  assert.equal(rows.length, 1)
  const got = rows[0].exdates.map((d) => +d).sort((a, b) => a - b)
  const want = wr.exdates.map((d) => +d).sort((a, b) => a - b)
  assert.deepEqual(got, want, '回读的例外时刻和写出去的不一致')
  assert.ok(got.includes(+new Date(2027, 0, 1, 9, 0, 0)), '2027 元旦应当被排除')
})

// ===========================================================================
// 0.1.3 M1/M2：工具层契约（不联网，纯参数/文案）
// ===========================================================================
test('工具契约：workday 截止条件显式拒绝（M1）+ 「暂停写入」文案（M2）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ir-contract-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    mkdirSync(join(dir, 'dsh-icloud-remind'), { recursive: true })
    writeFileSync(join(dir, 'dsh-icloud-remind', 'config.json'),
      JSON.stringify({ apple_id: 'a@b.c', app_password: 'x', auto_add: false }))
    const mod = await import('../lib/index.js')
    const specs = []
    mod.apply({
      tools: { register: (spec) => { specs.push(spec); return () => {} } },
      webServer: { register: () => () => {} },
      effect: (fn) => fn(),
      settings: { describe: () => [], update: async () => {} },
    })
    const remind = specs.find((s) => s.name === 'icloud_remind')
    assert.ok(remind, 'icloud_remind 应注册成功')
    assert.match(remind.parameters.properties.repeat_until.description, /workday 不支持/)
    assert.match(remind.parameters.properties.repeat_count.description, /workday 不支持/)

    // M1：纯函数裁决
    assert.equal(mod.workdayStopConflict({ repeat: 'workday' }), null)
    assert.equal(mod.workdayStopConflict({ repeat: 'daily', repeat_count: 3 }), null, '非 workday 不拦')
    const byCount = mod.workdayStopConflict({ repeat: 'workday', repeat_count: 3 })
    assert.equal(byCount?.ok, false)
    assert.match(byCount.reason, /不支持截止条件/)
    assert.match(byCount.hint, /repeat=daily|weekly/)
    const byUntil = mod.workdayStopConflict({ repeat: 'workday', repeat_until: '2026-12-31' })
    assert.equal(byUntil?.ok, false)

    // G：auto_add=false = 暂停写入（没有"待确认"通道），且不发任何网络请求
    const suspended = await remind.execute({ title: 'x', when: '2026-11-20 09:00' })
    assert.equal(suspended.ok, false)
    assert.equal(suspended.paused, true, '应当是明确的 paused 状态')
    assert.equal(suspended.needsConfirm, undefined, '不存在"待确认"通道，不要再回报 needsConfirm')
    assert.match(suspended.reason, /暂停写入/)
    assert.match(suspended.hint, /暂停写入/)
    assert.doesNotMatch(suspended.hint, /先问用户要不要提醒/)
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    rmSync(dir, { recursive: true, force: true })
  }
})

// ===========================================================================
// 0.1.5-A：ICS 结构（VTIMEZONE 组件层级、无 METHOD）
// ===========================================================================
test('A：PUT 出去的 VTIMEZONE 有 STANDARD 子块，VCALENDAR 不带 METHOD', async () => {
  const start = new Date('2026-11-17T07:30:00+08:00')
  let body = ''
  const original = globalThis.fetch
  globalThis.fetch = async (_url, init = {}) => {
    body = String(init.body ?? '')
    return new Response('', { status: 201 })
  }
  try {
    await makeClient().putEvent({
      title: '打卡',
      startUtc: start,
      calendarHref: COLLECTION,
      rrule: 'FREQ=WEEKLY;BYDAY=TU;WKST=MO',
      exdates: [new Date('2026-11-24T07:30:00+08:00')],
      timeBase: { mode: 'tzid', tzid: 'Asia/Shanghai', offsetMinutes: 480 },
    })
  } finally {
    globalThis.fetch = original
  }
  const lines = body.replace(/\r\n[ \t]/g, '').split('\r\n')
  const idx = (needle) => lines.indexOf(needle)
  assert.ok(idx('BEGIN:VTIMEZONE') >= 0, '缺少 VTIMEZONE')
  assert.ok(idx('BEGIN:STANDARD') > idx('BEGIN:VTIMEZONE'), 'STANDARD 必须在 VTIMEZONE 内')
  assert.ok(idx('END:STANDARD') < idx('END:VTIMEZONE'), 'STANDARD 必须闭合在 VTIMEZONE 内')
  const standard = lines.slice(idx('BEGIN:STANDARD'), idx('END:STANDARD'))
  for (const prop of ['TZOFFSETFROM:+0800', 'TZOFFSETTO:+0800', 'DTSTART:19700101T000000']) {
    assert.ok(standard.includes(prop), `${prop} 必须放在 STANDARD 子块里（0.1.4 的 dateutil 报错就是缺这个层级）`)
  }
  // VTIMEZONE 顶层不允许直接出现偏移/DTSTART
  for (const line of lines.slice(idx('BEGIN:VTIMEZONE'), idx('END:VTIMEZONE'))) {
    if (/^(TZOFFSETFROM|TZOFFSETTO|DTSTART):/.test(line)) {
      assert.ok(standard.includes(line), `VTIMEZONE 顶层不允许 ${line}`)
    }
  }
  // 事件属性仍在 VEVENT 里
  const vevent = lines.slice(idx('BEGIN:VEVENT'), idx('END:VEVENT'))
  assert.ok(vevent.some((l) => l.startsWith('DTSTART;TZID=Asia/Shanghai:')), 'DTSTART 必须在 VEVENT 里')
  assert.ok(vevent.some((l) => l.startsWith('EXDATE;TZID=Asia/Shanghai:')))
  // RFC 4791 §4.1：CalDAV 资源不带 METHOD
  assert.ok(!lines.some((l) => /^METHOD:/.test(l)), 'CalDAV 对象不能带 METHOD')
  // BEGIN/END 配对
  assert.equal(lines.filter((l) => l === 'BEGIN:STANDARD').length, lines.filter((l) => l === 'END:STANDARD').length)
})

// ===========================================================================
// 0.1.5-B：清单/跳过共用"事件自身时间基准"
// ===========================================================================
const TZID_EVENT_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VTIMEZONE',
  'TZID:Asia/Shanghai',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:+0800',
  'TZOFFSETTO:+0800',
  'DTSTART:19700101T000000',
  'END:STANDARD',
  'END:VTIMEZONE',
  'BEGIN:VEVENT',
  'UID:u-basis',
  'DTSTAMP:20261113T160000Z',
  'DTSTART;TZID=Asia/Shanghai:20261116T003000',
  'DTEND;TZID=Asia/Shanghai:20261116T004500',
  'SUMMARY:上海每周一 00:30',
  'RRULE:FREQ=WEEKLY;BYDAY=MO;WKST=MO',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n')

test('B：TZID 事件按事件自身基准展开，跳过写出系列里真实存在的日期（不再按电脑时区算）', async () => {
  const [row] = await withFetch(reportXml([{ href: '/ACCOUNT/calendars/CALENDAR/tz.ics', etag: '"b1"', ics: TZID_EVENT_ICS }]),
    () => makeClient().listEvents(COLLECTION))
  const basis = timeBasisOfRow(row)
  assert.equal(basis.mode, 'tzid')
  assert.equal(basis.tzid, 'Asia/Shanghai')
  assert.equal(basis.supported, true)

  // 从 2026-11-17T00:00Z 之后的下一次：上海 11-23（周一）00:30 = 11-22T16:30Z
  const next = expandRowOccurrences(row, { from: new Date('2026-11-17T00:00:00Z'), limit: 2 })
  assert.deepEqual(next.map((d) => d.toISOString()), [
    '2026-11-22T16:30:00.000Z',
    '2026-11-29T16:30:00.000Z',
  ])
  const stamp = exdateStampForRow(row, next[0])
  assert.equal(stamp.line, 'EXDATE;TZID=Asia/Shanghai:20261123T003000')
  assert.equal(stamp.value, '20261123T003000')
  // 0.1.4 的 bug：按电脑本地展开会写出 2026-11-17T003000（周二，系列里根本没有）
  assert.notEqual(stamp.value, '20261117T003000')
})

test('B：浮动时间事件按墙钟展开（跨时区也不改变"墙上的时间"）', async () => {
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:u-float',
    'DTSTAMP:20261113T160000Z',
    'DTSTART:20261117T073000',
    'SUMMARY:浮动 07:30',
    'RRULE:FREQ=WEEKLY;BYDAY=TU;WKST=MO',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
  const [row] = await withFetch(reportXml([{ href: '/ACCOUNT/calendars/CALENDAR/fl.ics', etag: '"b2"', ics }]),
    () => makeClient().listEvents(COLLECTION))
  const basis = timeBasisOfRow(row)
  assert.equal(basis.mode, 'floating')
  // 从本机 2026-11-16 00:00 起算，下一次是本地周二 07:30（墙钟语义）
  const next = expandRowOccurrences(row, { from: new Date(2026, 10, 16, 0, 0, 0), limit: 2 })
  assert.equal(next.length, 2)
  for (const at of next) {
    assert.equal(at.getDay(), 2, '浮动时间必须按墙钟的周二展开')
    assert.equal(`${pad(at.getHours())}:${pad(at.getMinutes())}`, '07:30')
  }
  const stamp = exdateStampForRow(row, next[0])
  assert.match(stamp.line, /^EXDATE:\d{8}T073000$/, '浮动事件的 EXDATE 不能带 Z 或 TZID')
})

test('B：UTC-Z 事件按 UTC 展开；复杂规则标记 unsupported 并停用实例操作', async () => {
  const utcIcs = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:u-utc', 'DTSTAMP:20261113T160000Z',
    'DTSTART:20261116T010000Z', 'SUMMARY:UTC', 'RRULE:FREQ=WEEKLY;BYDAY=MO;WKST=MO', 'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n')
  const [utcRow] = await withFetch(reportXml([{ href: '/ACCOUNT/calendars/CALENDAR/utc.ics', etag: '"b3"', ics: utcIcs }]),
    () => makeClient().listEvents(COLLECTION))
  assert.equal(timeBasisOfRow(utcRow).mode, 'utc')
  const next = expandRowOccurrences(utcRow, { from: new Date('2026-11-17T00:00:00Z'), limit: 1 })
  assert.equal(next[0].toISOString(), '2026-11-23T01:00:00.000Z')
  assert.equal(exdateStampForRow(utcRow, next[0]).line, 'EXDATE:20261123T010000Z')

  // 复杂规则（BYSETPOS 的"每月最后一个工作日"）不能按错的语义算：
  // 条目照常显示，但停用跳过/完成。
  // 注：0.2-B 起 BYDAY 带序号（1MO）和裸 YEARLY 已陆续支持，这里固定用仍明确拒绝的
  // BYSETPOS，避免把测试绑在"哪些规则还没支持"的变动清单上。
  const oddIcs = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:u-odd', 'DTSTAMP:20261113T160000Z',
    'DTSTART:20261116T010000Z', 'SUMMARY:复杂规则',
    'RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', 'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n')
  const rows = await withFetch(reportXml([{ href: '/ACCOUNT/calendars/CALENDAR/odd.ics', etag: '"b4"', ics: oddIcs }]),
    () => makeClient().listEvents(COLLECTION))
  assert.equal(rows.length, 1, '复杂规则的条目也要显示，不能静默消失')
  const oddBasis = timeBasisOfRow(rows[0])
  assert.equal(oddBasis.supported, false)
  assert.match(oddBasis.reason, /BYSETPOS/)
  assert.deepEqual(expandRowOccurrences(rows[0], { limit: 3 }), [], '不能安全展开')
  assert.equal(exdateStampForRow(rows[0], new Date()), null, '不能写 EXDATE')
  assert.equal(isSupportedRrule('FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1').supported, false)
  assert.equal(isSupportedRrule('FREQ=WEEKLY;BYDAY=MO,WE;WKST=MO').supported, true)
})

// ===========================================================================
// 0.1.5-C：UNTIL 与时间基准一致
// ===========================================================================
test('C：UNTIL 跟基准一致（浮动无 Z / TZID、UTC 带 Z / 日期型当日最后一秒）', () => {
  const floating = buildRrule({
    freq: 'DAILY', until: new Date(2026, 10, 20, 23, 59, 59),
    timeBase: { mode: 'floating', tzid: null, offsetMinutes: 0 },
  })
  assert.match(floating, /UNTIL=20261120T235959$/)
  assert.doesNotMatch(floating, /UNTIL=\d{8}T\d{6}Z/)

  const tzid = buildRrule({
    freq: 'DAILY', until: new Date('2026-11-20T15:59:59Z'),
    timeBase: { mode: 'tzid', tzid: 'Asia/Shanghai', offsetMinutes: 480 },
  })
  assert.match(tzid, /UNTIL=20261120T155959Z$/)

  const utc = buildRrule({ freq: 'DAILY', until: new Date('2026-11-20T23:59:59Z'), timeBase: { mode: 'utc' } })
  assert.match(utc, /UNTIL=20261120T235959Z$/)

  // 展开器接受无 Z 的 UNTIL；日期型 UNTIL 按当日最后一秒
  const parsed = parseRrule('FREQ=DAILY;UNTIL=20261120T235959')
  assert.equal(parsed.until, null)
  assert.deepEqual(parsed.untilWall, { year: 2026, month: 11, day: 20, hour: 23, minute: 59, second: 59 })
  assert.equal(parseRrule('FREQ=DAILY;UNTIL=20261120').untilWall.second, 59)
})

test('C：浮动行 + 无 Z UNTIL 的展开在截止后停止', async () => {
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:u-until', 'DTSTAMP:20261113T160000Z',
    'DTSTART:20261117T073000', 'SUMMARY:浮动截止', 'RRULE:FREQ=DAILY;UNTIL=20261119T073000',
    'END:VEVENT', 'END:VCALENDAR',
  ].join('\r\n')
  const [row] = await withFetch(reportXml([{ href: '/ACCOUNT/calendars/CALENDAR/un.ics', etag: '"c1"', ics }]),
    () => makeClient().listEvents(COLLECTION))
  assert.equal(timeBasisOfRow(row).mode, 'floating')
  const next = expandRowOccurrences(row, { from: new Date(2026, 10, 16, 0, 0, 0), limit: 10 })
  assert.deepEqual(next.map(ymdLocal), ['2026-11-17', '2026-11-18', '2026-11-19'])
})

// ===========================================================================
// 0.1.5-D：起点与规则匹配校验
// ===========================================================================
test('D：起点与规则不匹配时拒绝，并给出下一个可用日期', () => {
  const sat = new Date(2026, 10, 21, 9, 0, 0) // 本地周六
  const workday = validateSeriesStart({ start: sat, repeat: 'workday' })
  assert.equal(workday.ok, false)
  assert.match(workday.reason, /不是"周一到周五的工作日"/)
  assert.match(workday.hint, /2026-11-23 09:00/)

  // 周六补班（用户表 work）也不该当起点：RRULE 只含周一~五，第一次到底算不算没定义
  const makeup = validateSeriesStart({ start: sat, repeat: 'workday', user: { '2026-11-21': 'work' } })
  assert.equal(makeup.ok, false)

  assert.equal(validateSeriesStart({ start: new Date(2026, 10, 23, 9, 0, 0), repeat: 'workday' }), null)

  const tue = new Date(2026, 10, 17, 9, 0, 0)
  const weekly = validateSeriesStart({ start: tue, repeat: 'weekly', byday: ['MO', 'WE'] })
  assert.equal(weekly.ok, false)
  assert.match(weekly.hint, /2026-11-18 09:00/)
  assert.equal(validateSeriesStart({ start: tue, repeat: 'weekly', byday: ['TU'] }), null)

  const five = new Date(2026, 10, 5, 9, 0, 0)
  const monthly = validateSeriesStart({ start: five, repeat: 'monthly', bymonthday: [1] })
  assert.equal(monthly.ok, false)
  assert.match(monthly.hint, /2026-12-01 09:00/)
  assert.equal(validateSeriesStart({ start: new Date(2026, 11, 1, 9, 0, 0), repeat: 'monthly', bymonthday: [1] }), null)

  // 每天没有起点约束（用户就想每天响）
  assert.equal(validateSeriesStart({ start: tue, repeat: 'daily' }), null)
})

// ===========================================================================
// 0.1.5-F：例外窗口按用户导入表延长；dataCoverage 与 exceptionsThrough 分开
// ===========================================================================
test('F：例外窗口按用户导入表延长，dataCoverage 与 exceptionsThrough 分开返回', () => {
  // 默认 365 天只到 2027-11-16，但用户导入表里有 2027-11-22 放假 → 窗口必须延长
  const start = new Date(2026, 10, 17, 9, 0, 0)
  const user = { '2027-11-22': 'off' }
  const wr = buildWorkdayRecurrence({ start, days: 365, builtin: {}, user, coverage: null })
  assert.equal(wr.exceptionsThrough, '2027-11-22', '窗口要按用户导入表日期延长')
  assert.ok(wr.exdates.some((d) => ymdLocal(d) === '2027-11-22'), '用户表的放假日期要进 EXDATE')
  assert.equal(wr.dataCoverage, null, '没有内置表时 dataCoverage 为空')

  const range = builtinWorkdaysRange()
  const cn = buildWorkdayRecurrence({ start, days: 365, builtin: range.table, user: {}, coverage: range })
  assert.equal(cn.dataCoverage.validThrough, '2027-12-31')

  // 从 2027-12-27 建的无限系列：例外窗口 365 天，但内置数据只到 2027-12-31
  const lateStart = new Date(2027, 11, 27, 9, 0, 0)
  const late = buildWorkdayRecurrence({ start: lateStart, days: 365, builtin: range.table, coverage: range })
  const expectedThrough = new Date(2027, 11, 27)
  expectedThrough.setDate(expectedThrough.getDate() + 364)
  assert.equal(late.exceptionsThrough, ymdLocal(expectedThrough))
  assert.equal(late.dataCoverage.validThrough, '2027-12-31')
  assert.ok(late.exceptionsThrough > late.dataCoverage.validThrough)

  const note = workdayCoverageNote({
    dataCoverage: late.dataCoverage,
    exceptionsThrough: late.exceptionsThrough,
    workdayMode: 'cn',
  })
  assert.match(note, new RegExp(late.exceptionsThrough))
  assert.match(note, /2027-12-31/)
  assert.match(note, /2028 年起只按周一~五/)

  const plainNote = workdayCoverageNote({ dataCoverage: null, exceptionsThrough: '2027-11-16', workdayMode: 'plain' })
  assert.match(plainNote, /按周一到周五/)
})

// ===========================================================================
// 0.2-B：创建幂等（稳定 UID + If-None-Match: *）
// ===========================================================================
/**
 * 假 CalDAV：真的按 URL 存资源。
 * 关键行为与 Apple 一致：PUT 带 If-None-Match: * 且资源已存在 → 412（不覆盖）。
 */
function makeCreateServer() {
  const store = new Map()
  const state = { requests: [] }
  const reply = (body, status, headers = {}) => new Response(status === 204 ? null : body, { status, headers })
  globalThis.fetch = async (input, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase()
    const headers = init.headers ?? {}
    const path = new URL(String(input)).pathname
    state.requests.push({ method, path, headers, body: String(init.body ?? '') })
    if (method === 'PUT') {
      if (store.has(path) && headers['if-none-match'] === '*') return reply('', 412)
      const etag = `"v${store.size + 1}"`
      store.set(path, { ics: String(init.body ?? ''), etag })
      return reply('', store.size === 1 ? 201 : 204, { etag })
    }
    if (method === 'GET') {
      const hit = store.get(path)
      if (!hit) return reply('', 404)
      return reply(hit.ics, 200, { etag: hit.etag })
    }
    return reply('', 405)
  }
  return { store, state }
}

test('B：同一 opId 连续两次 putEvent 只落一条，第二次返回 existing:true（不产生第二个事件）', async () => {
  const original = globalThis.fetch
  const { store, state } = makeCreateServer()
  try {
    const client = makeClient()
    const start = new Date('2026-11-20T01:00:00Z')
    const first = await client.putEvent({
      title: '复诊', startUtc: start, calendarHref: COLLECTION, opId: 'op-1',
    })
    assert.equal(first.ok, true)
    assert.notEqual(first.existing, true, '第一次是新建，不是"已存在"')
    assert.match(first.uid, /^dsh-[0-9a-f]{16}$/, '稳定 UID 形态：dsh- + sha256 前 16 位')
    assert.equal(store.size, 1)

    const second = await client.putEvent({
      title: '复诊', startUtc: start, calendarHref: COLLECTION, opId: 'op-1',
    })
    assert.equal(second.ok, true, '已存在应当当成功返回，不能报错')
    assert.equal(second.existing, true, '调用方要能看出这是幂等复用')
    assert.equal(second.uid, first.uid)
    assert.equal(store.size, 1, '重试绝不能产生第二个事件')

    // 稳定 UID 可独立复算：sha256(calendar|title|when|timeBasis|opId)[:16]
    const expected = 'dsh-' + createHash('sha256')
      .update([
        COLLECTION.replace(/\/+$/, ''),
        '复诊',
        start.toISOString(),
        describeTimeBase({ mode: 'utc', tzid: null, offsetMinutes: 0 }),
        'op-1',
      ].join('|'))
      .digest('hex')
      .slice(0, 16)
    assert.equal(first.uid, expected, 'UID 必须稳定可复算（换个进程重试也要命中同一条）')

    // 两次新建请求都带 If-None-Match: *（只新建、不覆盖）
    const puts = state.requests.filter((r) => r.method === 'PUT')
    assert.equal(puts.length, 2)
    for (const req of puts) assert.equal(req.headers['if-none-match'], '*')
  } finally {
    globalThis.fetch = original
  }
})

test('B：不同 opId / 不同标题 / 不同时刻 → 不同 UID（不会错误合并两条提醒）', async () => {
  const original = globalThis.fetch
  const { store } = makeCreateServer()
  try {
    const client = makeClient()
    const when = new Date('2026-11-20T01:00:00Z')
    const a = await client.putEvent({ title: '复诊', startUtc: when, calendarHref: COLLECTION, opId: 'op-a' })
    const b = await client.putEvent({ title: '复诊', startUtc: when, calendarHref: COLLECTION, opId: 'op-b' })
    const c = await client.putEvent({ title: '取报告', startUtc: when, calendarHref: COLLECTION, opId: 'op-a' })
    const d = await client.putEvent({ title: '复诊', startUtc: new Date('2026-11-21T01:00:00Z'), calendarHref: COLLECTION, opId: 'op-a' })
    const uids = new Set([a.uid, b.uid, c.uid, d.uid])
    assert.equal(uids.size, 4, '四个维度任一不同都该是不同的提醒')
    assert.equal(store.size, 4)
    for (const r of [a, b, c, d]) assert.equal(r.ok, true)
  } finally {
    globalThis.fetch = original
  }
})

test('B：412 读回发现标题/时间对不上时明确失败，不冒充成功', async () => {
  const original = globalThis.fetch
  const { store } = makeCreateServer()
  try {
    const client = makeClient()
    const when = new Date('2026-11-20T01:00:00Z')
    const first = await client.putEvent({ title: '复诊', startUtc: when, calendarHref: COLLECTION, opId: 'op-x' })
    assert.equal(first.ok, true)

    // 先确认一个真实场景：这条已经被勾成"完成"（标题带 ✓），重发同一创建请求仍算同一条
    const hit = [...store.entries()][0]
    store.set(hit[0], {
      ics: hit[1].ics.replace('SUMMARY:复诊', 'SUMMARY:✓ 复诊'),
      etag: hit[1].etag,
    })
    const completed = await client.putEvent({ title: '复诊', startUtc: when, calendarHref: COLLECTION, opId: 'op-x' })
    assert.equal(completed.ok, false, '完成态不能当成仍在生效的提醒')
    assert.equal(completed.needsConfirm, true)
    assert.equal(completed.done, true)
    assert.equal(completed.existing, true)

    // 再模拟 UID 撞上了别的内容（同一路径、不同标题）→ 不能冒充成功
    const hit2 = [...store.entries()][0]
    store.set(hit2[0], {
      ics: hit2[1].ics.replace('SUMMARY:✓ 复诊', 'SUMMARY:别人的提醒'),
      etag: hit2[1].etag,
    })
    const second = await client.putEvent({ title: '复诊', startUtc: when, calendarHref: COLLECTION, opId: 'op-x' })
    assert.equal(second.ok, false, '内容不一致不能当成幂等成功')
    assert.equal(second.status, 412)
    assert.match(String(second.reason), /标题或时间|对不上|没有写入/)
    assert.equal(store.size, 1)
  } finally {
    globalThis.fetch = original
  }
})

test('B：timeKey 是 opId 的别名；不传稳定键的老调用仍是随机 UID（行为不变）', async () => {
  const original = globalThis.fetch
  const { store } = makeCreateServer()
  try {
    const client = makeClient()
    const when = new Date('2026-11-20T02:00:00Z')
    const a = await client.putEvent({ title: '喝茶', startUtc: when, calendarHref: COLLECTION, timeKey: 'tk-1' })
    const b = await client.putEvent({ title: '喝茶', startUtc: when, calendarHref: COLLECTION, timeKey: 'tk-1' })
    assert.equal(a.uid, b.uid)
    assert.equal(b.existing, true)
    assert.equal(store.size, 1)
    // 不传稳定键：保持 0.1.x 的随机 UID 行为，两条不同事件
    const c = await client.putEvent({ title: '喝茶', startUtc: when, calendarHref: COLLECTION })
    const d = await client.putEvent({ title: '喝茶', startUtc: when, calendarHref: COLLECTION })
    assert.notEqual(c.uid, d.uid)
    assert.equal(store.size, 3)
  } finally {
    globalThis.fetch = original
  }
})

// ===========================================================================
// timeBase 透传（设置里的「固定时区」用；不改变现有调用的行为）
// ===========================================================================
test('timeBase 透传：显式基准原样写进 ICS；不传时仍按老逻辑（一次性事件 UTC-Z）', async () => {
  const original = globalThis.fetch
  try {
    let body = ''
    globalThis.fetch = async (_url, init = {}) => {
      body = String(init.body ?? '')
      return new Response(null, { status: 201 })
    }
    const explicit = await makeClient().putEvent({
      title: '上海九点',
      startUtc: new Date('2026-11-17T01:30:00Z'), // = 上海 09:30
      calendarHref: COLLECTION,
      timeBase: { mode: 'tzid', tzid: 'Asia/Shanghai', offsetMinutes: 480 },
    })
    assert.equal(explicit.ok, true)
    assert.equal(explicit.timeBasis, 'tzid:Asia/Shanghai', '结果里要回显实际用的基准')
    const unfolded = body.replace(/\r\n[ \t]/g, '')
    assert.match(unfolded, /DTSTART;TZID=Asia\/Shanghai:20261117T093000/)
    assert.match(unfolded, /BEGIN:VTIMEZONE/)

    let legacyBody = ''
    globalThis.fetch = async (_url, init = {}) => {
      legacyBody = String(init.body ?? '')
      return new Response(null, { status: 201 })
    }
    const legacy = await makeClient().putEvent({
      title: 'UTC', startUtc: new Date('2026-11-17T01:30:00Z'), calendarHref: COLLECTION,
    })
    assert.equal(legacy.timeBasis, 'utc', '不传 timeBase 的老调用行为不能变')
    assert.match(legacyBody.replace(/\r\n[ \t]/g, ''), /DTSTART:20261117T013000Z/)
  } finally {
    globalThis.fetch = original
  }
})

// ===========================================================================
// 0.2-C：TZID 解析性能（按 TZID 缓存 formatter）
// ===========================================================================
test('C：100 条 TZID 系列不重复构造 Intl.DateTimeFormat（性能回归守卫）', async () => {
  const tzidIcs = (i) => [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VTIMEZONE',
    'TZID:Asia/Shanghai',
    'BEGIN:STANDARD',
    'TZOFFSETFROM:+0800',
    'TZOFFSETTO:+0800',
    'DTSTART:19700101T000000',
    'END:STANDARD',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    `UID:dsh-perf-${i}`,
    'DTSTAMP:20261113T160000Z',
    'DTSTART;TZID=Asia/Shanghai:20261117T073000',
    'DTEND;TZID=Asia/Shanghai:20261117T074500',
    `SUMMARY:打卡 ${i}`,
    'RRULE:FREQ=WEEKLY;WKST=MO;BYDAY=MO,TU,WE,TH,FR',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n')
  const xml = reportXml(Array.from({ length: 100 }, (_, i) => ({
    href: `/ACCOUNT/calendars/CALENDAR/perf${i}.ics`,
    etag: `"p${i}"`,
    ics: tzidIcs(i),
  })))

  // 结构性断言（不依赖机器快慢）：100 条同一 TZID 的事件只该构造极少量 formatter。
  // 0.1.5 的写法是每次换算都 new Intl.DateTimeFormat（≈55µs/次），这条会直接爆。
  const OriginalDtf = Intl.DateTimeFormat
  let constructed = 0
  Intl.DateTimeFormat = class extends OriginalDtf {
    constructor(...args) {
      super(...args)
      constructed += 1
    }
  }
  let rows = []
  let elapsed = 0
  try {
    const t0 = performance.now()
    rows = await withFetch(xml, () => makeClient().listEvents(COLLECTION))
    for (const row of rows) {
      expandRowOccurrences(row, { from: new Date('2026-11-13T00:00:00Z'), limit: 5 })
    }
    elapsed = performance.now() - t0
  } finally {
    Intl.DateTimeFormat = OriginalDtf
  }
  assert.equal(rows.length, 100)
  assert.ok(constructed <= 8,
    `100 条同一 TZID 事件应复用 formatter，实际构造了 ${constructed} 次 Intl.DateTimeFormat`)
  // 宽松时间红线（只抓"又回到每条都构造 formatter"这类退化，正常应为十几毫秒）
  assert.ok(elapsed < 400, `100 条 TZID 事件解析+展开用了 ${elapsed.toFixed(1)}ms，疑似性能退化`)
})
