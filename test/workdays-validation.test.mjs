/**
 * 工作日表导入的「日历合法性」测试
 * ============================================================================
 * 背景：parseWorkdayCsv 原来只查 YYYY-MM-DD 的格式，2026-02-31 / 2026-13-01 这种
 * 「格式对、日子不存在」的日期会被原样收进覆盖表。表里既匹配不到真实日期，
 * 用户还以为是改好了 —— 静默失效比报错难查得多。这里锁住新加的日历校验，并保证
 * 两份模板（仓库里的 docs CSV 与设置页"下载模板"用的常量）内容一致、示例是官方补班日。
 * ============================================================================
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { WORKDAY_CSV_TEMPLATE, parseWorkdayCsv } from '../lib/workdays.mjs'

test('导入：格式对但不存在的日期要被拒（2026-02-31 / 2026-13-01 等）', () => {
  const csv = [
    'date,type,note',
    '2026-02-31,off,2 月没有 31 号',
    '2026-13-01,off,没有 13 月',
    '2026-04-31,off,4 月只有 30 天',
    '2026-02-30,off,2 月没有 30 号',
    '2026-10-01,off,正常行',
  ].join('\n')
  const { overrides, errors } = parseWorkdayCsv(csv)

  assert.equal(errors.length, 4, '四条坏日期都该报错')
  assert.deepEqual(errors.map((e) => e.line), [2, 3, 4, 5], '行号要指对，用户才好改')
  for (const error of errors) assert.match(error.reason, /日期不存在/)
  assert.deepEqual(overrides, { '2026-10-01': 'off' }, '好行不能被连累')
})

test('导入：真实日期（含闰日）要放行', () => {
  const csv = [
    'date,type,note',
    '2026-01-01,off,元旦',
    '2026-02-28,work,月末',
    '2026-12-31,work,跨年前一天',
    '2028-02-29,work,闰日',
    '2026-02-29,work,不是闰年',
  ].join('\n')
  const { overrides, errors } = parseWorkdayCsv(csv)

  assert.equal(errors.length, 1, '只有 2026-02-29 不存在')
  assert.equal(errors[0].line, 6)
  assert.deepEqual(overrides, {
    '2026-01-01': 'off',
    '2026-02-28': 'work',
    '2026-12-31': 'work',
    '2028-02-29': 'work',
  })
})

test('导入：格式错误仍按「格式不对」报，不跟日历校验混淆', () => {
  const { errors } = parseWorkdayCsv('date,type\n2026/10/01,off\n2026-10-01,放假\n')
  assert.equal(errors.length, 2)
  assert.match(errors[0].reason, /日期格式不对/)
  assert.match(errors[1].reason, /type 只能是 work 或 off/)
})

test('模板：设置页"下载模板"用的常量自洽，示例是官方补班日 2026-10-10', () => {
  const { overrides, errors } = parseWorkdayCsv(WORKDAY_CSV_TEMPLATE)
  assert.equal(errors.length, 0, '模板自己必须能被自己的解析器吃掉')
  assert.equal(overrides['2026-10-01'], 'off')
  assert.equal(overrides['2026-10-10'], 'work', '2026-10-10 是补班日（周六上班）')
  assert.equal(overrides['2026-10-11'], undefined, '2026-10-11 是周日，不该出现')
})

test('模板：docs/workdays.template.csv 与内置常量内容一致（两处不能各写各的）', () => {
  const docsCsv = readFileSync(new URL('../docs/workdays.template.csv', import.meta.url), 'utf8')
  const docs = parseWorkdayCsv(docsCsv)
  const builtin = parseWorkdayCsv(WORKDAY_CSV_TEMPLATE)

  assert.equal(docs.errors.length, 0, '仓库里的模板也必须能直接导入')
  assert.equal(docs.overrides['2026-10-10'], 'work')
  assert.equal(docs.overrides['2026-10-11'], undefined)
  assert.deepEqual(docs.overrides, builtin.overrides, 'docs 模板与 WORKDAY_CSV_TEMPLATE 的日期必须一致')
})
