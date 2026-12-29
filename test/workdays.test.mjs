/**
 * 工作日（含调休）的单元测试。
 * 这块最容易出的错是"默认规则把调休日算反"，而且用户只会觉得"提醒没响"，
 * 不会知道是算法问题 —— 所以边界要覆盖到。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { WORKDAY_CSV_TEMPLATE, mergeWorkdays, parseWorkdayCsv, resolveWorkday } from '../lib/workdays.mjs'

test('CSV 解析：正常表 + 注释 + 空行 + 表头', () => {
  const csv = [
    '# 注释不算数据',
    'date,type,note',
    '',
    '2026-10-01,off,国庆',
    '2026-10-11,work,调休上班',
  ].join('\n')
  const { overrides, errors } = parseWorkdayCsv(csv)
  assert.deepEqual(overrides, { '2026-10-01': 'off', '2026-10-11': 'work' })
  assert.equal(errors.length, 0)
})

test('CSV 解析：容忍 BOM / CRLF / 大小写 / 前后空格', () => {
  const csv = '\uFEFFdate,type\r\n 2026-10-01 , OFF ,国庆\r\n2026-10-11, Work ,调休\r\n'
  const { overrides, errors } = parseWorkdayCsv(csv)
  assert.equal(errors.length, 0)
  assert.equal(overrides['2026-10-01'], 'off')
  assert.equal(overrides['2026-10-11'], 'work')
})

test('CSV 解析：坏行被收集，不连累好行', () => {
  const csv = [
    'date,type,note',
    '2026-10-01,off,好的',
    '2026/10/02,off,日期格式错',
    '2026-10-03,放假,type 错',
    '只有一列',
  ].join('\n')
  const { overrides, errors } = parseWorkdayCsv(csv)
  assert.deepEqual(overrides, { '2026-10-01': 'off' })
  assert.equal(errors.length, 3)
  assert.deepEqual(errors.map((e) => e.line), [3, 4, 5])
})

test('判定：默认周一到周五上班、周末休息', () => {
  // 2026-11-16 是周一，2026-11-14 是周六
  assert.equal(resolveWorkday('2026-11-16').isWorkday, true)
  assert.equal(resolveWorkday('2026-11-14').isWorkday, false)
  assert.equal(resolveWorkday('2026-11-16').source, 'default')
})

test('判定：调休上班（周六）覆盖默认规则', () => {
  const tables = { user: { '2026-11-14': 'work' } }
  const r = resolveWorkday('2026-11-14', tables)
  assert.equal(r.isWorkday, true)
  assert.equal(r.source, 'user')
})

test('判定：放假（工作日）覆盖默认规则', () => {
  const tables = { user: { '2026-11-16': 'off' } }
  assert.equal(resolveWorkday('2026-11-16', tables).isWorkday, false)
})

test('判定：用户表优先于内置表', () => {
  const tables = { builtin: { '2026-11-14': 'off' }, user: { '2026-11-14': 'work' } }
  const r = resolveWorkday('2026-11-14', tables)
  assert.equal(r.isWorkday, true)
  assert.equal(r.source, 'user')
})

test('判定：内置表在用户没写时生效', () => {
  const tables = { builtin: { '2026-10-01': 'off' } }
  const r = resolveWorkday('2026-10-01', tables)
  assert.equal(r.isWorkday, false)
  assert.equal(r.source, 'builtin')
})

test('判定：非法日期返回 null，不瞎猜成工作日', () => {
  assert.equal(resolveWorkday('2026-13-01').isWorkday, null)
  assert.equal(resolveWorkday('明天').isWorkday, null)
  assert.equal(resolveWorkday('2026-02-30').isWorkday, null)
})

test('合并表：用户覆盖内置', () => {
  const merged = mergeWorkdays({ '2026-10-01': 'off' }, { '2026-10-01': 'work' })
  assert.equal(merged['2026-10-01'], 'work')
})

test('CSV 解析：同一天写两次，后写的生效（覆盖不是报错）', () => {
  const csv = ['date,type', '2026-11-14,off,先写错', '2026-11-14,work,后改对'].join('\n')
  const { overrides, errors } = parseWorkdayCsv(csv)
  assert.equal(errors.length, 0)
  assert.equal(overrides['2026-11-14'], 'work')
})

test('模板本身能被自己的解析器解析（自洽）', () => {
  const { overrides, errors } = parseWorkdayCsv(WORKDAY_CSV_TEMPLATE)
  assert.equal(errors.length, 0)
  assert.equal(overrides['2026-10-01'], 'off')
  // 2026-10-10 是官方补班日（周六上班），10-11 是周日——模板里写 10-11 会自相矛盾
  assert.equal(overrides['2026-10-10'], 'work')
})
