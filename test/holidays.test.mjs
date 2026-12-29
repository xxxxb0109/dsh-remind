/**
 * 内置节假日表的测试。
 * 这张表是"手抄官方通知"的静态数据，最容易出的错是：日期打错、把周末写成放假、
 * 把工作日写成调休上班——后果是"工作日提醒"在错误的日子响，用户根本想不到是数据问题。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { HOLIDAYS_2026, HOLIDAY_META, builtinWorkdays } from '../lib/holidays-2026.mjs'
import { resolveWorkday } from '../lib/workdays.mjs'
import { buildWorkdayRecurrence } from '../lib/rrule.mjs'

const weekdayOf = (dateStr) => {
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() // 0=周日,6=周六
}
const fmt = (d) => d.toISOString().slice(0, 10)

test('内置表：所有日期格式合法', () => {
  for (const date of Object.keys(HOLIDAYS_2026)) {
    assert.match(date, /^\d{4}-\d{2}-\d{2}$/, `日期格式不对：${date}`)
    assert.ok(Number.isFinite(weekdayOf(date)), `日期不存在：${date}`)
  }
})

test('内置表：off 必须是工作日、work 必须是周末（自洽检查）', () => {
  for (const [date, kind] of Object.entries(HOLIDAYS_2026)) {
    const wd = weekdayOf(date)
    const isWeekend = wd === 0 || wd === 6
    if (kind === 'off') {
      assert.equal(isWeekend, false, `${date} 是周末，"放假"是多余条目（默认就休）`)
    } else if (kind === 'work') {
      assert.equal(isWeekend, true, `${date} 是工作日，"调休上班"是多余条目（默认就上班）`)
    } else {
      assert.fail(`未知类型 ${kind} @ ${date}`)
    }
  }
})

test('内置表：和官方通知对得上的几个关键日期', () => {
  // 元旦：1/1 周四放假；1/4 周日上班
  assert.equal(HOLIDAYS_2026['2026-01-01'], 'off')
  assert.equal(HOLIDAYS_2026['2026-01-04'], 'work')
  // 春节：2/14 周六、2/28 周六上班
  assert.equal(HOLIDAYS_2026['2026-02-14'], 'work')
  assert.equal(HOLIDAYS_2026['2026-02-28'], 'work')
  // 国庆：9/20 周日、10/10 周六上班；10/1~10/7 里落在工作日的 5 天
  assert.equal(HOLIDAYS_2026['2026-09-20'], 'work')
  assert.equal(HOLIDAYS_2026['2026-10-10'], 'work')
  for (const d of ['2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07']) {
    assert.equal(HOLIDAYS_2026[d], 'off', `${d} 应当放假`)
  }
})

test('内置表：元信息带年份和来源', () => {
  assert.equal(HOLIDAY_META.year, 2026)
  assert.match(HOLIDAY_META.source, /国务院办公厅/)
  assert.match(HOLIDAY_META.url, /^https:\/\//)
})

test('resolveWorkday：内置表生效（国庆工作日放假、周六调休上班）', () => {
  const builtin = builtinWorkdays()
  const holiday = resolveWorkday('2026-10-01', { builtin })
  assert.equal(holiday.isWorkday, false)
  assert.equal(holiday.source, 'builtin')

  const makeup = resolveWorkday('2026-10-10', { builtin })
  assert.equal(makeup.isWorkday, true)
  assert.equal(makeup.source, 'builtin')

  // 用户表优先于内置表
  const overridden = resolveWorkday('2026-10-10', { builtin, user: { '2026-10-10': 'off' } })
  assert.equal(overridden.isWorkday, false)
  assert.equal(overridden.source, 'user')
})

test('buildWorkdayRecurrence：内置表会生成国庆的 EXDATE 和调休的 RDATE', () => {
  const start = new Date(2026, 8, 28, 9, 0, 0) // 2026-09-28 本地时间
  const r = buildWorkdayRecurrence({
    start, days: 45, builtin: builtinWorkdays(), user: {},
  })
  const ex = r.exdates.map(fmt)
  const rd = r.rdates.map(fmt)
  for (const d of ['2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07']) {
    assert.ok(ex.includes(d), `国庆 ${d} 应当被排除`)
  }
  assert.ok(rd.includes('2026-10-10'), '10/10 周六调休应当被加进来')
})
