import test from 'node:test'
import assert from 'node:assert/strict'
import { agenda } from '../lib/agenda.mjs'
import { icsStamp } from '../lib/caldav.mjs'

// 所有输入都是内存中的模拟事件。显式指定 UTC，用本机以外的时区核对显示。
const from = new Date('2027-01-01T12:00:00Z')
const at = seconds => new Date(+from + seconds * 1000)
const event = (seconds, patch = {}) => ({
  title: '提醒', dtstart: icsStamp(at(seconds)), managed: true, hasAlarm: true, ...patch,
})
const preview = (rows, options = {}) => agenda(rows, { from, timezone: 'UTC', ...options })

test('同一分钟查询覆盖第 0 至 59 秒，邻接分钟不冲突', () => {
  const result = preview([event(60), event(59), event(-1), event(0)], { check: at(45.9) })
  assert.equal(result.from, from.toISOString())
  assert.equal(result.before, at(60).toISOString())
  assert.deepEqual(result.items.map(i => [i.time, i.concurrent]), [['12:00', 2], ['12:00:59', 2]])
  assert.equal(result.count, 2)
  assert.equal(result.truncated, false)
})

test('未来七天含起点，不含末端，末端之外的重复实例不会触发截断提示', () => {
  const week = 7 * 86400
  const result = preview([event(-1), event(week), event(week - 1), event(0)])
  assert.equal(result.before, at(week).toISOString())
  assert.deepEqual(result.items.map(i => i.whenIso), [from, at(week - 1)].map(d => d.toISOString()))
  const daily = preview([event(0, { rrule: 'FREQ=DAILY' })], { limit: 7 })
  assert.equal(daily.count, 7)
  assert.equal(daily.truncated, false)
  assert.equal(daily.items.at(-1).day, '2027-01-07')
})

test('预览忽略非插件、已完成和无闹铃的记录，单独统计无法安全展开的规则', () => {
  const result = preview([
    event(0, { managed: false }), event(0, { done: true }), event(0, { hasAlarm: false }),
    event(0, { rrule: 'FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1' }),
    event(0, { rdates: [at(60)] }), event(0, { title: '有效提醒' }),
  ])
  assert.equal(result.unsupported, 2)
  assert.equal(result.count, 1)
  assert.equal(result.items[0].title, '有效提醒')
  assert.equal(result.items[0].concurrent, 1)
})

test('按次排除、补充日期去重和 COUNT 在预览中同时生效', () => {
  const series = event(0, {
    rrule: 'FREQ=DAILY;COUNT=3', exdates: [at(86400)],
    rdates: [at(86400), at(172800), at(3600), at(3600), at(7 * 86400)],
  })
  const result = preview([series])
  assert.deepEqual(result.items.map(i => i.whenIso), [0, 3600, 172800].map(s => at(s).toISOString()))
  assert.ok(result.items.every(i => i.concurrent === 1 && i.repeatText))
})

test('先排序再截断，跨记录冲突数包含未展示项，单系列超限也会标记', () => {
  const result = preview([event(59), event(30), event(0)], { limit: 2 })
  assert.equal(result.truncated, true)
  assert.equal(result.count, 2)
  assert.deepEqual(result.items.map(i => [i.time, i.concurrent]), [['12:00', 3], ['12:00:30', 3]])
  const daily = preview([event(0, { rrule: 'FREQ=DAILY' })], { limit: 2 })
  assert.equal(daily.truncated, true)
  assert.deepEqual(daily.items.map(i => i.day), ['2027-01-01', '2027-01-02'])
})

test('默认最多返回 200 次，同分钟检查仍反映全部有效记录', () => {
  const rows = Array.from({ length: 201 }, (_, i) => event(i % 60))
  const result = preview(rows, { check: from })
  assert.equal(result.count, 200)
  assert.equal(result.truncated, true)
  assert.ok(result.items.every(i => i.concurrent === 201))
})

test('夏令时回拨时，两次墙钟 01:30 按实际时刻区分', () => {
  const early = new Date('2026-11-01T05:30:00Z')
  const late = new Date('2026-11-01T06:30:00Z')
  const rows = [early, late].map(d => event(0, { dtstart: icsStamp(d) }))
  const result = preview(rows, { from: early, timezone: 'America/New_York' })
  assert.deepEqual(result.items.map(i => [i.time, i.concurrent]), [['01:30', 1], ['01:30', 1]])
  assert.deepEqual(result.items.map(i => i.whenIso), [early.toISOString(), late.toISOString()])
})
