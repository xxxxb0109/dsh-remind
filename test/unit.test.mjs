/**
 * 单元测试：不联网、不碰账号，纯逻辑。
 * 跑：node --test test/
 *
 * 这些用例都是"曾经踩过的坑"或"出错时 Apple 不会报错、只会静默失效"的地方。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  LEAD_PRESETS, buildEventIcs, describeLead, eventUrl, icsStamp,
} from '../lib/caldav.mjs'
import { parseWhen, timeBaseForTimezone } from '../lib/index.js'

// ───────────────────────────────────────────────────────────────────────────
// 1. 日历 URL 拼接：曾经因为多一个斜杠，让所有写入被 Apple 回 403
// ───────────────────────────────────────────────────────────────────────────
test('eventUrl：结尾有没有斜杠都不会出现双斜杠', () => {
  const base = 'https://p01-caldav.icloud.com.cn/ACCOUNT/calendars/home/'
  assert.equal(eventUrl(base, 'abc'), 'https://p01-caldav.icloud.com.cn/ACCOUNT/calendars/home/abc.ics')
  assert.equal(eventUrl(base.replace(/\/$/, ''), 'abc'), 'https://p01-caldav.icloud.com.cn/ACCOUNT/calendars/home/abc.ics')
  // 带多个斜杠也要收成一个
  assert.ok(!eventUrl(base + '///', 'abc').includes(('home/') + '//'))
})

test('eventUrl：回归用例——绝不能出现 home//', () => {
  const url = eventUrl('https://h/p/calendars/home/', 'uid1')
  assert.ok(!url.includes('//uid1'), `不该出现双斜杠：${url}`)
  assert.ok(url.endsWith('/calendars/home/uid1.ics'))
})

// ───────────────────────────────────────────────────────────────────────────
// 2. 时间解析：模型给的可能是各种形状
// ───────────────────────────────────────────────────────────────────────────
test('parseWhen：本地时间格式按本地时区解释', () => {
  const d = parseWhen('2026-11-13 09:00')
  assert.equal(d.getFullYear(), 2026)
  assert.equal(d.getMonth(), 10) // 0-based
  assert.equal(d.getDate(), 13)
  assert.equal(d.getHours(), 9)
  assert.equal(d.getMinutes(), 0)

  const d2 = parseWhen('2026-11-13T09:00')
  assert.equal(d2.getTime(), d.getTime())
})

test('parseWhen：带时区的 ISO 用原时区', () => {
  const d = parseWhen('2026-11-13T09:00:00+08:00')
  assert.equal(d.toISOString(), '2026-11-13T01:00:00.000Z')
})

test('parseWhen：只给时分 = 今天', () => {
  const d = parseWhen('09:30')
  const now = new Date()
  assert.equal(d.getFullYear(), now.getFullYear())
  assert.equal(d.getMonth(), now.getMonth())
  assert.equal(d.getDate(), now.getDate())
  assert.equal(d.getHours(), 9)
  assert.equal(d.getMinutes(), 30)
})

test('parseWhen：说不清的时间返回 null（不瞎猜）', () => {
  assert.equal(parseWhen('明天早上'), null)
  assert.equal(parseWhen('下周'), null)
  assert.equal(parseWhen(''), null)
  assert.equal(parseWhen(null), null)
})

// ───────────────────────────────────────────────────────────────────────────
// 3. ICS 生成：折行、转义、双闹铃
// ───────────────────────────────────────────────────────────────────────────
test('icsStamp：标准 UTC 形状', () => {
  assert.equal(icsStamp(new Date('2026-11-12T15:00:57Z')), '20261112T150057Z')
})

test('buildEventIcs：单行不超过 75 字节（中文折行）', () => {
  const ics = buildEventIcs({
    uid: 'u1',
    title: '这是一个很长很长很长的提醒标题'.repeat(6),
    note: '备注也要能折行'.repeat(10),
    start: new Date('2026-11-13T01:00:00Z'),
    minutes: 10,
    leadMinutes: 10,
  })
  // 折行后：按 CRLF 切，续行以空格开头；物理行长度都该 ≤75 字节
  for (const line of ics.split('\r\n')) {
    const bytes = Buffer.byteLength(line, 'utf8')
    assert.ok(bytes <= 75, `行超长 ${bytes} 字节：${line.slice(0, 40)}…`)
  }
})

test('buildEventIcs：特殊字符按 RFC 5545 转义', () => {
  const ics = buildEventIcs({
    uid: 'u2',
    title: '买牛奶, 鸡蛋; 还有面包',
    note: '第一行\n第二行',
    start: new Date('2026-11-13T01:00:00Z'),
  })
  assert.ok(ics.includes('SUMMARY:买牛奶\\, 鸡蛋\\; 还有面包'), '逗号分号要转义')
  assert.ok(ics.includes('\\n'), '换行要转成字面 \\n')
})

test('buildEventIcs：默认双闹铃（到点 + 提前）', () => {
  const ics = buildEventIcs({
    uid: 'u3',
    title: '开会',
    start: new Date('2026-11-13T01:00:00Z'),
    leadMinutes: 15,
  })
  const triggers = [...ics.matchAll(/TRIGGER:(.*)/g)].map((m) => m[1].trim())
  assert.deepEqual(triggers, ['-PT0M', '-PT15M'])
  assert.equal((ics.match(/BEGIN:VALARM/g) || []).length, 2)
})

test('buildEventIcs：leadMinutes=0 时只有到点那一条', () => {
  const ics = buildEventIcs({
    uid: 'u4', title: '不提前', start: new Date('2026-11-13T01:00:00Z'), leadMinutes: 0,
  })
  assert.equal((ics.match(/BEGIN:VALARM/g) || []).length, 1)
  assert.ok(ics.includes('TRIGGER:-PT0M'))
})

test('buildEventIcs：alarm=false 时一条闹铃都没有（静音验证用）', () => {
  const ics = buildEventIcs({
    uid: 'u5', title: '静音', start: new Date('2026-11-13T01:00:00Z'), alarm: false,
  })
  assert.equal((ics.match(/BEGIN:VALARM/g) || []).length, 0)
})

test('buildEventIcs：DTEND 按分钟数算对', () => {
  const ics = buildEventIcs({
    uid: 'u6', title: 'x', start: new Date('2026-11-13T01:00:00Z'), minutes: 30, alarm: false,
  })
  assert.ok(ics.includes('DTSTART:20261113T010000Z'))
  assert.ok(ics.includes('DTEND:20261113T013000Z'))
})

test('buildEventIcs：带 RRULE + EXDATE + RDATE', () => {
  const ics = buildEventIcs({
    uid: 'u7',
    title: '每周一提醒',
    start: new Date('2026-11-16T01:00:00Z'),
    rrule: 'FREQ=WEEKLY;BYDAY=MO;WKST=MO',
    exdates: [new Date('2026-11-23T01:00:00Z')],
    rdates: [new Date('2026-11-14T01:00:00Z')],
  })
  assert.ok(ics.includes('RRULE:FREQ=WEEKLY;BYDAY=MO;WKST=MO'))
  assert.ok(ics.includes('EXDATE:20261123T010000Z'))
  assert.ok(ics.includes('RDATE:20261114T010000Z'))
})

test('buildEventIcs：一次性提醒不出现 RRULE/EXDATE/RDATE', () => {
  const ics = buildEventIcs({ uid: 'u8', title: '一次', start: new Date('2026-11-16T01:00:00Z') })
  assert.ok(!ics.includes('RRULE:'))
  assert.ok(!ics.includes('EXDATE:'))
  assert.ok(!ics.includes('RDATE:'))
})

// ───────────────────────────────────────────────────────────────────────────
// 4. 提前量档位
// ───────────────────────────────────────────────────────────────────────────
test('LEAD_PRESETS：包含"不提前"，且递增', () => {
  assert.equal(LEAD_PRESETS[0], 0)
  const sorted = [...LEAD_PRESETS].sort((a, b) => a - b)
  assert.deepEqual(LEAD_PRESETS, sorted)
  assert.ok(LEAD_PRESETS.includes(1440))
})

test('describeLead：分钟说成人话', () => {
  assert.equal(describeLead(0), '到点时')
  assert.equal(describeLead(10), '10分钟')
  assert.equal(describeLead(60), '1小时')
  assert.equal(describeLead(120), '2小时')
  assert.equal(describeLead(1440), '1天')
})

// ───────────────────────────────────────────────────────────────────────────
// 5. 固定时区解析（0.2-C）：配置 timezone 不是 auto 时按那个时区解释墙钟。
//    断言全用绝对时刻（ISO/UTC），不读本机 getHours/getDay —— 三时区都要绿。
// ───────────────────────────────────────────────────────────────────────────
test('parseWhen 时区：Asia/Shanghai 下 "2026-11-17 09:00" = 01:00Z', () => {
  const d = parseWhen('2026-11-17 09:00', 'Asia/Shanghai')
  assert.equal(d.toISOString(), '2026-11-17T01:00:00.000Z')
  // 带秒/带 T 的写法同一个结果
  assert.equal(parseWhen('2026-11-17T09:00:00', 'Asia/Shanghai').toISOString(), '2026-11-17T01:00:00.000Z')
})

test('parseWhen 时区：UTC 下 "2026-11-17 09:00" = 09:00Z', () => {
  assert.equal(parseWhen('2026-11-17 09:00', 'UTC').toISOString(), '2026-11-17T09:00:00.000Z')
})

test('parseWhen 时区：带偏移的 ISO 自身已绝对，不受配置时区影响', () => {
  assert.equal(
    parseWhen('2026-11-17T09:00:00+08:00', 'UTC').toISOString(),
    '2026-11-17T01:00:00.000Z',
  )
  assert.equal(
    parseWhen('2026-11-17T01:00:00Z', 'Asia/Shanghai').toISOString(),
    '2026-11-17T01:00:00.000Z',
  )
})

test('parseWhen 时区：有夏令时的时区按当天真实偏移算（NY 夏/冬各 1 条）', () => {
  assert.equal(parseWhen('2026-07-15 09:00', 'America/New_York').toISOString(), '2026-07-15T13:00:00.000Z') // EDT -4
  assert.equal(parseWhen('2026-01-15 09:00', 'America/New_York').toISOString(), '2026-01-15T14:00:00.000Z') // EST -5
})

test('parseWhen 时区：不存在的墙钟时间不给假时刻（2 月 30 日 / 夏令时跳变）', () => {
  assert.equal(parseWhen('2027-02-30 09:00', 'Asia/Shanghai'), null)
  // 2026-03-08 美东 02:00→03:00，02:30 不存在
  assert.equal(parseWhen('2026-03-08 02:30', 'America/New_York'), null)
})

test('parseWhen 时区：auto / 非法时区回落本机（与不传参数等价，不读死具体几点）', () => {
  const local = new Date(2026, 10, 17, 9, 0, 0)
  assert.equal(parseWhen('2026-11-17 09:00').getTime(), local.getTime())
  assert.equal(parseWhen('2026-11-17 09:00', 'auto').getTime(), local.getTime())
  assert.equal(parseWhen('2026-11-17 09:00', 'Mars/Olympus').getTime(), local.getTime())
})

test('parseWhen 时区：只给时分时，"今天"也取那个时区的今天', () => {
  const d = parseWhen('09:30', 'UTC')
  const now = new Date()
  assert.equal(d.toISOString(), `${now.toISOString().slice(0, 10)}T09:30:00.000Z`)
})

test('timeBaseForTimezone：写事件时传的时间基准跟配置时区一致', () => {
  const start = new Date('2026-11-17T01:00:00Z')
  assert.equal(timeBaseForTimezone('auto', start), null)
  assert.equal(timeBaseForTimezone('Mars/Olympus', start), null)
  assert.deepEqual(timeBaseForTimezone('Asia/Shanghai', start), {
    mode: 'tzid', tzid: 'Asia/Shanghai', offsetMinutes: 480,
  })
  assert.deepEqual(timeBaseForTimezone('UTC', start), { mode: 'utc', tzid: null, offsetMinutes: 0 })
  // 有夏令时的时区不能只声明一个固定偏移（会在另一半错一小时）→ 交给 timeBase 透传
  const ny = timeBaseForTimezone('America/New_York', start)
  assert.equal(ny.mode, 'zoned')
  assert.equal(ny.tzid, 'America/New_York')
})
