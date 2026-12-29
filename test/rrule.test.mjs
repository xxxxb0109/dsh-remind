/**
 * 重复规则的测试。
 * 这类代码出错的方式很隐蔽：规则生成了但展开少一次、EXDATE 没排掉、COUNT 算错，
 * 用户只会觉得"提醒怎么没按我想的来"，很难反推。所以边界都要钉住。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildRrule, buildWorkdayRecurrence, describeRrule, expandOccurrences, expandRowOccurrences, isSupportedRrule, nextForEvent, parseRrule,
} from '../lib/rrule.mjs'

const utc = (y, m, d, h = 9, min = 0) => new Date(Date.UTC(y, m - 1, d, h, min))
const fmt = (d) => d.toISOString().slice(0, 10)

// ── 生成 ────────────────────────────────────────────────────────────────
test('buildRrule：每天', () => {
  assert.equal(buildRrule({ freq: 'DAILY' }), 'FREQ=DAILY')
})

test('buildRrule：每周指定星期 + WKST=MO', () => {
  assert.equal(buildRrule({ freq: 'WEEKLY', byday: ['MO', 'WE'] }), 'FREQ=WEEKLY;BYDAY=MO,WE;WKST=MO')
})

test('buildRrule：每月指定几号', () => {
  assert.equal(buildRrule({ freq: 'MONTHLY', bymonthday: [15] }), 'FREQ=MONTHLY;BYMONTHDAY=15')
})

test('buildRrule：COUNT / UNTIL 各自生效', () => {
  assert.ok(buildRrule({ freq: 'DAILY', count: 5 }).includes('COUNT=5'))
  assert.ok(buildRrule({ freq: 'DAILY', until: utc(2026, 12, 31) }).includes('UNTIL=20261231T090000Z'))
})

test('buildRrule：COUNT 和 UNTIL 同时给时只留 COUNT（RFC 不允许并存）', () => {
  const out = buildRrule({ freq: 'DAILY', count: 3, until: utc(2026, 12, 31) })
  assert.ok(out.includes('COUNT=3'))
  assert.ok(!out.includes('UNTIL='))
})

test('buildRrule：非法输入明确报错，不悄悄生成坏规则', () => {
  assert.throws(() => buildRrule({ freq: 'YEARLY' }), /不支持的重复频率/)
  assert.throws(() => buildRrule({ freq: 'WEEKLY', byday: ['XX'] }), /没有合法星期/)
  assert.throws(() => buildRrule({ freq: 'MONTHLY', bymonthday: [0, 99] }), /没有合法日期/)
})

// ── 解析 ────────────────────────────────────────────────────────────────
test('parseRrule：能把自己生成的再解析回来', () => {
  const text = 'FREQ=WEEKLY;BYDAY=MO,WE;WKST=MO;COUNT=4'
  const rule = parseRrule(text)
  assert.equal(rule.freq, 'WEEKLY')
  assert.deepEqual(rule.byday, ['MO', 'WE'])
  assert.equal(rule.count, 4)
})

test('parseRrule：UNTIL 解析成 UTC 时间', () => {
  const rule = parseRrule('FREQ=DAILY;UNTIL=20261231T090000Z')
  assert.equal(rule.until.toISOString(), '2026-12-31T09:00:00.000Z')
})

// ── 展开 ────────────────────────────────────────────────────────────────
test('展开：每天，取接下来 3 次', () => {
  const out = expandOccurrences({
    start: utc(2026, 11, 16), rrule: 'FREQ=DAILY', from: utc(2026, 11, 16), limit: 3,
  })
  assert.deepEqual(out.map(fmt), ['2026-11-16', '2026-11-17', '2026-11-18'])
})

test('展开：每周一三，跳过不在规则里的日子', () => {
  const out = expandOccurrences({
    start: utc(2026, 11, 16), // 周一
    rrule: 'FREQ=WEEKLY;BYDAY=MO,WE;WKST=MO',
    from: utc(2026, 11, 16),
    limit: 4,
  })
  assert.deepEqual(out.map(fmt), ['2026-11-16', '2026-11-18', '2026-11-23', '2026-11-25'])
})

test('展开：COUNT 到了就停', () => {
  const out = expandOccurrences({
    start: utc(2026, 11, 16), rrule: 'FREQ=DAILY;COUNT=2', from: utc(2026, 11, 16), limit: 10,
  })
  assert.equal(out.length, 2)
})

test('展开：UNTIL 之后不再产生', () => {
  const out = expandOccurrences({
    start: utc(2026, 11, 16),
    rrule: 'FREQ=DAILY;UNTIL=20261118T090000Z',
    from: utc(2026, 11, 16),
    limit: 10,
  })
  assert.deepEqual(out.map(fmt), ['2026-11-16', '2026-11-17', '2026-11-18'])
})

test('展开：EXDATE 把那次排掉（"跳过这一次"）', () => {
  const out = expandOccurrences({
    start: utc(2026, 11, 16),
    rrule: 'FREQ=DAILY',
    exdates: [utc(2026, 11, 17)],
    from: utc(2026, 11, 16),
    limit: 2,
  })
  assert.deepEqual(out.map(fmt), ['2026-11-16', '2026-11-18'])
})

test('展开：RDATE 额外加入（调休上班的周末）', () => {
  const out = expandOccurrences({
    start: utc(2026, 11, 16),
    rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=MO',
    rdates: [utc(2026, 11, 21)], // 周六调休上班
    from: utc(2026, 11, 20),
    limit: 10,
  })
  assert.ok(out.map(fmt).includes('2026-11-21'))
})

test('展开：from 之后才算，之前的丢掉', () => {
  const out = expandOccurrences({
    start: utc(2026, 11, 16), rrule: 'FREQ=DAILY', from: utc(2026, 11, 20), limit: 2,
  })
  assert.deepEqual(out.map(fmt), ['2026-11-20', '2026-11-21'])
})

test('展开：非法 start 报错，不静默返回空', () => {
  assert.throws(() => expandOccurrences({ start: new Date('x'), rrule: 'FREQ=DAILY' }), /start/)
})

test('展开：没有 FREQ 的规则报错', () => {
  assert.throws(() => expandOccurrences({ start: utc(2026, 11, 16), rrule: 'BYDAY=MO' }), /FREQ/)
})

// ── 工作日规则 ──────────────────────────────────────────────────────────
test('工作日规则：默认生成周一到周五 + WKST=MO', () => {
  const r = buildWorkdayRecurrence({ start: utc(2026, 11, 16), days: 30 })
  assert.equal(r.rrule, 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=MO')
})

test('工作日规则：放假的工作日进 EXDATE', () => {
  // 2026-11-18（周三）设为放假
  const r = buildWorkdayRecurrence({
    start: utc(2026, 11, 16), days: 10, user: { '2026-11-18': 'off' },
  })
  const has = r.exdates.some((d) => fmt(d) === '2026-11-18')
  assert.equal(has, true)
})

test('工作日规则：调休上班的周六进 RDATE', () => {
  // 2026-11-21 是周六，设为上班
  const r = buildWorkdayRecurrence({
    start: utc(2026, 11, 16), days: 10, user: { '2026-11-21': 'work' },
  })
  const has = r.rdates.some((d) => fmt(d) === '2026-11-21')
  assert.equal(has, true)
})

// ── "下一次是哪天"（面板与 icloud_upcoming 共用）────────────────────────
test('nextForEvent：一次性且还没过 → 就是它自己', () => {
  const out = nextForEvent({ start: utc(2026, 11, 20), from: utc(2026, 11, 16) })
  assert.deepEqual(out.map(fmt), ['2026-11-20'])
})

test('nextForEvent：一次性且已经过去 → 空（不要当未来提醒）', () => {
  const out = nextForEvent({ start: utc(2026, 11, 10), from: utc(2026, 11, 16) })
  assert.deepEqual(out, [])
})

test('nextForEvent：每天的重复，从过去开始时取下一次今天', () => {
  const out = nextForEvent({
    start: utc(2026, 11, 10), rrule: 'FREQ=DAILY', from: utc(2026, 11, 16), limit: 2,
  })
  assert.deepEqual(out.map(fmt), ['2026-11-16', '2026-11-17'])
})

test('nextForEvent：重复但全被 EXDATE 跳过时返回空', () => {
  const out = nextForEvent({
    start: utc(2026, 11, 16),
    rrule: 'FREQ=DAILY;COUNT=3',
    exdates: [utc(2026, 11, 16), utc(2026, 11, 17), utc(2026, 11, 18)],
    from: utc(2026, 11, 16),
    limit: 1,
  })
  assert.deepEqual(out, [])
})

test('nextForEvent：坏输入返回空数组，不抛', () => {
  assert.deepEqual(nextForEvent({ start: 'x' }), [])
})

test('展开：每月 31 号自动跳过没有 31 号的月份', () => {
  // 2027-01-31 起，每月 31 号：2 月、4 月没有 31 号，应被跳过
  const out = expandOccurrences({
    start: utc(2027, 1, 31),
    rrule: 'FREQ=MONTHLY;BYMONTHDAY=31',
    from: utc(2027, 1, 1),
    limit: 3,
  })
  assert.deepEqual(out.map(fmt), ['2027-01-31', '2027-03-31', '2027-05-31'])
})

test('展开：每周多天 + EXDATE 跳过其中一次', () => {
  const out = expandOccurrences({
    start: utc(2026, 11, 16), // 周一
    rrule: 'FREQ=WEEKLY;BYDAY=MO,WE,FR;WKST=MO',
    exdates: [utc(2026, 11, 18)], // 跳过周三那次
    from: utc(2026, 11, 16),
    limit: 3,
  })
  assert.deepEqual(out.map(fmt), ['2026-11-16', '2026-11-20', '2026-11-23'])
})

test('展开：RDATE 排在正确位置（按时间排序）', () => {
  const out = expandOccurrences({
    start: utc(2026, 11, 16),
    rrule: 'FREQ=DAILY',
    rdates: [utc(2026, 11, 16, 18)], // 当天晚上额外一次
    from: utc(2026, 11, 16),
    limit: 3,
  })
  assert.deepEqual(out.map(fmt), ['2026-11-16', '2026-11-16', '2026-11-17'])
  assert.ok(+out[1] > +out[0], '同一天的两个应当按时间升序')
})

// ── 人话 ────────────────────────────────────────────────────────────────
test('describeRrule：说人话', () => {
  assert.equal(describeRrule('FREQ=DAILY'), '每天')
  assert.equal(describeRrule('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR'), '每个工作日')
  assert.equal(describeRrule('FREQ=WEEKLY;BYDAY=MO,WE'), '每周一、周三')
  assert.equal(describeRrule('FREQ=MONTHLY;BYMONTHDAY=15'), '每月 15 号')
})

test('describeRrule：带截止条件', () => {
  assert.ok(describeRrule('FREQ=DAILY;COUNT=5').includes('共 5 次'))
  assert.ok(describeRrule('FREQ=DAILY;UNTIL=20261231T090000Z').includes('为止'))
})

// ===========================================================================
// 0.2：扩展支持子集（序号 BYDAY / 多值 BYMONTHDAY / YEARLY / INTERVAL）
// ---------------------------------------------------------------------------
// 这里的期望日期一律是**手工按日历算的**（不是拿 expander 反推）：
//   2026-11-02 一、2026-11-09 一、2026-11-16 一、…
//   2026-12-07 一（12 月第一个周一）、2027-01-04 一、2027-02-01 一、2027-03-01 一
//   最后几天：2026-11-27 五（11 月最后一个周五）、2026-12-25、2027-01-29、2027-02-26
//   五月第二个周日：2026-05-10、2027-05-09、2028-05-14
// ===========================================================================
const pad = (n) => String(n).padStart(2, '0')
/** 本地钟面的 Date（用户填的「2026-11-02 09:00」就是它） */
const at = (y, m, d, h = 9, min = 0) => new Date(y, m - 1, d, h, min, 0)
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
function expandDates(start, rrule, { limit = 10, from = start, exdates = [] } = {}) {
  return expandOccurrences({ start, rrule, exdates, from, limit }).map(ymd)
}

// ── 支持面：放行清单 / 拒绝清单 ─────────────────────────────────────────
test('isSupportedRrule：0.2 放行的规则都标记 supported', () => {
  const supported = [
    'FREQ=MONTHLY;BYDAY=1MO',
    'FREQ=MONTHLY;BYDAY=-1FR',
    'FREQ=MONTHLY;BYDAY=MO',
    'FREQ=MONTHLY;BYMONTHDAY=1,15',
    'FREQ=MONTHLY;BYDAY=2TU;INTERVAL=3',
    'FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=15',
    'FREQ=YEARLY;BYMONTH=5;BYDAY=2SU',
    'FREQ=YEARLY;BYMONTH=1;BYDAY=-1FR',
    'FREQ=YEARLY;BYMONTH=3',
    'FREQ=DAILY;INTERVAL=2',
    'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;WKST=SU',
    'FREQ=WEEKLY;BYDAY=MO,WE;WKST=MO;COUNT=4',
    'FREQ=DAILY', // 空规则也当一次性
  ]
  for (const rule of supported) {
    assert.deepEqual(isSupportedRrule(rule), { supported: true, reason: null }, `应支持：${rule}`)
  }
})

test('isSupportedRrule：仍明确拒绝无法安全展开的组合，且 reason 说得清', () => {
  const rejected = [
    ['FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1', /BYSETPOS/],
    ['FREQ=YEARLY;BYYEARDAY=100', /BYYEARDAY/],
    ['FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO', /BYWEEKNO/],
    ['FREQ=YEARLY', /裸 YEARLY/], // 裸 YEARLY 没有具体日子，仍拒绝
    ['FREQ=YEARLY;BYDAY=2SU', /BYMONTH/], // 序号 BYDAY 要配 BYMONTH 才知道是哪个月
    ['FREQ=YEARLY;BYMONTHDAY=15', /BYMONTH/],
    ['FREQ=WEEKLY;BYDAY=1MO', /序号/], // RFC 5545：序号只用于 MONTHLY/YEARLY
    ['FREQ=MONTHLY;BYDAY=0MO', /BYDAY/],
    ['FREQ=MONTHLY;BYDAY=6MO', /BYDAY/],
    ['FREQ=MONTHLY;BYMONTHDAY=-1', /负数/], // 负号 BYMONTHDAY 仍未支持
    ['FREQ=MONTHLY;BYDAY=1MO;BYMONTHDAY=15', /同时/],
    ['FREQ=MONTHLY;BYMONTH=3', /BYMONTH/],
    ['FREQ=MONTHLY;INTERVAL=0', /INTERVAL/],
    ['FREQ=DAILY;BYDAY=MO', /DAILY/],
    ['FREQ=WEEKLY;BYMONTHDAY=1', /WEEKLY/],
    ['FREQ=HOURLY', /FREQ=HOURLY/],
  ]
  for (const [rule, expected] of rejected) {
    const res = isSupportedRrule(rule)
    assert.equal(res.supported, false, `不该标成支持：${rule}`)
    assert.match(res.reason, expected, `${rule} 的 reason 不清楚：${res.reason}`)
  }
})

test('parseRrule：序号 BYDAY / BYMONTH / INTERVAL / WKST 都解析得出来', () => {
  const rule = parseRrule('FREQ=MONTHLY;BYDAY=1MO,-1FR;INTERVAL=2;WKST=SU')
  assert.equal(rule.freq, 'MONTHLY')
  assert.deepEqual(rule.byday, ['1MO', '-1FR'])
  assert.equal(rule.interval, 2)
  assert.equal(rule.wkst, 'SU')
  assert.deepEqual(parseRrule('FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=15').bymonth, [3])
  // 认不出的记号照旧被忽略（能不能展开由 isSupportedRrule 把关）
  assert.deepEqual(parseRrule('FREQ=MONTHLY;BYDAY=XX,1MO').byday, ['1MO'])
})

// ── MONTHLY + 序号 BYDAY ────────────────────────────────────────────────
test('展开：每月第一个周一（跨年，且不会补出开始前的日子）', () => {
  // 2026-11-02 是 11 月第一个周一；12 月第一个周一 12-07；2027-01-04；2027-02-01
  assert.deepEqual(expandDates(at(2026, 11, 2), 'FREQ=MONTHLY;BYDAY=1MO', { limit: 4 }), [
    '2026-11-02', '2026-12-07', '2027-01-04', '2027-02-01',
  ])
  // 11-10 开始：11 月第一个周一（11-02）已过，下一次是 12-07
  assert.deepEqual(expandDates(at(2026, 11, 10), 'FREQ=MONTHLY;BYDAY=1MO', { limit: 2 }), [
    '2026-12-07', '2027-01-04',
  ])
})

test('展开：每月最后一个周五（负序号，跨月跨年）', () => {
  // 2026-11-27 / 2026-12-25 / 2027-01-29 / 2027-02-26 / 2027-03-26
  assert.deepEqual(expandDates(at(2026, 11, 1), 'FREQ=MONTHLY;BYDAY=-1FR', { limit: 5 }), [
    '2026-11-27', '2026-12-25', '2027-01-29', '2027-02-26', '2027-03-26',
  ])
})

test('展开：每月所有周一（不带序号）', () => {
  assert.deepEqual(expandDates(at(2026, 11, 2), 'FREQ=MONTHLY;BYDAY=MO', { limit: 5 }), [
    '2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30',
  ])
})

test('展开：每月 1 号、15 号（BYMONTHDAY 多值）', () => {
  assert.deepEqual(expandDates(at(2026, 11, 1), 'FREQ=MONTHLY;BYMONTHDAY=1,15', { limit: 4 }), [
    '2026-11-01', '2026-11-15', '2026-12-01', '2026-12-15',
  ])
})

test('展开：2 月没有 30 号时自动跳过（BYMONTHDAY=30 跨月）', () => {
  // 2027-01-30 → 2 月无 30 号 → 2027-03-30 → 2027-04-30
  assert.deepEqual(expandDates(at(2027, 1, 30), 'FREQ=MONTHLY;BYMONTHDAY=30', { limit: 3 }), [
    '2027-01-30', '2027-03-30', '2027-04-30',
  ])
})

test('展开：序号规则也遵守 COUNT 和 EXDATE', () => {
  assert.deepEqual(expandDates(at(2026, 11, 2), 'FREQ=MONTHLY;BYDAY=1MO;COUNT=3', { limit: 10 }), [
    '2026-11-02', '2026-12-07', '2027-01-04',
  ])
  // 跳过 12-07 那次，下一次应补上 2027-01-04
  assert.deepEqual(
    expandDates(at(2026, 11, 2), 'FREQ=MONTHLY;BYDAY=1MO', { limit: 2, exdates: [at(2026, 12, 7)] }),
    ['2026-11-02', '2027-01-04'],
  )
})

// ── YEARLY ──────────────────────────────────────────────────────────────
test('展开：每年 3 月 15 号（YEARLY + BYMONTH + BYMONTHDAY）', () => {
  assert.deepEqual(expandDates(at(2026, 3, 15), 'FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=15', { limit: 3 }), [
    '2026-03-15', '2027-03-15', '2028-03-15',
  ])
  // 开始日不是 3/15：第一响应是 2026-03-15，不是开始日
  assert.deepEqual(expandDates(at(2026, 3, 1), 'FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=15', { limit: 2 }), [
    '2026-03-15', '2027-03-15',
  ])
  // 11 月才开始：第一次落在 2027-03-15（跨年）
  assert.deepEqual(expandDates(at(2026, 11, 20), 'FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=15', { limit: 2 }), [
    '2027-03-15', '2028-03-15',
  ])
})

test('展开：每年 5 月第二个周日（YEARLY + 序号 BYDAY）', () => {
  // 2026-05-10、2027-05-09、2028-05-14 都是 5 月第二个周日
  assert.deepEqual(expandDates(at(2026, 5, 1), 'FREQ=YEARLY;BYMONTH=5;BYDAY=2SU', { limit: 3 }), [
    '2026-05-10', '2027-05-09', '2028-05-14',
  ])
})

test('展开：每年 1 月最后一个周五（YEARLY + 负序号）', () => {
  assert.deepEqual(expandDates(at(2027, 1, 1), 'FREQ=YEARLY;BYMONTH=1;BYDAY=-1FR', { limit: 2 }), [
    '2027-01-29', '2028-01-28',
  ])
})

test('展开：每年 12 月 31 号（跨年）', () => {
  assert.deepEqual(expandDates(at(2026, 12, 31), 'FREQ=YEARLY;BYMONTH=12;BYMONTHDAY=31', { limit: 3 }), [
    '2026-12-31', '2027-12-31', '2028-12-31',
  ])
})

test('展开：YEARLY 只写 BYMONTH 时沿用开始那天的日', () => {
  assert.deepEqual(expandDates(at(2026, 3, 15), 'FREQ=YEARLY;BYMONTH=3', { limit: 2 }), [
    '2026-03-15', '2027-03-15',
  ])
})

test('展开：闰年 2 月 29 号（平年自动跳过）', () => {
  // 2027 平年，2028 闰年 → 只有 2028-02-29
  assert.deepEqual(expandDates(at(2027, 1, 1), 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29', { limit: 1 }), [
    '2028-02-29',
  ])
})

// ── INTERVAL ────────────────────────────────────────────────────────────
test('展开：DAILY;INTERVAL=2 隔天一次（from 之后按开始日的奇偶算）', () => {
  assert.deepEqual(expandDates(at(2026, 11, 16), 'FREQ=DAILY;INTERVAL=2', { limit: 4 }), [
    '2026-11-16', '2026-11-18', '2026-11-20', '2026-11-22',
  ])
  assert.deepEqual(
    expandDates(at(2026, 11, 16), 'FREQ=DAILY;INTERVAL=2', { limit: 3, from: at(2026, 11, 20) }),
    ['2026-11-20', '2026-11-22', '2026-11-24'],
  )
})

test('展开：WEEKLY;INTERVAL=2 隔周（顺带验证 WKST 语义）', () => {
  // 从周三 11-18 开始，按 WKST=MO 切周：11-16 那一周算第 0 周 → 11-18 命中；
  // 隔一周（11-30 那周）→ 11-30 一、12-02 三；再隔一周（12-14 那周）→ 12-14 一
  assert.deepEqual(
    expandDates(at(2026, 11, 18), 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;WKST=MO', { limit: 4 }),
    ['2026-11-18', '2026-11-30', '2026-12-02', '2026-12-14'],
  )
})

test('展开：WKST 改变 INTERVAL=2 的"隔哪一周"（同一规则两种结果）', () => {
  const start = at(2026, 11, 15) // 周日
  // WKST=SU：11-15 那周是第 0 周 → 周一 11-16；再隔一周 → 11-30；再隔一周 → 12-14
  assert.deepEqual(expandDates(start, 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;WKST=SU', { limit: 3 }), [
    '2026-11-16', '2026-11-30', '2026-12-14',
  ])
  // WKST=MO：11-15 属于 11-09 那周（第 0 周），那周周一已过 → 第一响应落到第 2 周 11-23；
  // 之后 12-07、12-21
  assert.deepEqual(expandDates(start, 'FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;WKST=MO', { limit: 3 }), [
    '2026-11-23', '2026-12-07', '2026-12-21',
  ])
})

test('展开：MONTHLY;INTERVAL=2 隔月（跨年）', () => {
  assert.deepEqual(expandDates(at(2026, 11, 15), 'FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=15', { limit: 3 }), [
    '2026-11-15', '2027-01-15', '2027-03-15',
  ])
  // 隔月的"第一个周一"：2026-11-02 → 2027-01-04 → 2027-03-01
  assert.deepEqual(expandDates(at(2026, 11, 2), 'FREQ=MONTHLY;INTERVAL=2;BYDAY=1MO', { limit: 3 }), [
    '2026-11-02', '2027-01-04', '2027-03-01',
  ])
})

test('展开：YEARLY;INTERVAL=2 隔年', () => {
  assert.deepEqual(
    expandDates(at(2026, 3, 15), 'FREQ=YEARLY;INTERVAL=2;BYMONTH=3;BYMONTHDAY=15', { limit: 3 }),
    ['2026-03-15', '2028-03-15', '2030-03-15'],
  )
})

test('展开：COUNT / UNTIL 和 INTERVAL 一起用', () => {
  assert.deepEqual(expandDates(at(2026, 11, 16), 'FREQ=DAILY;INTERVAL=2;COUNT=3', { limit: 10 }), [
    '2026-11-16', '2026-11-18', '2026-11-20',
  ])
  // UNTIL 用本地钟面构造（和 expander 的本地比较基准一致），不依赖测试机时区
  const out = expandOccurrences({
    start: at(2026, 11, 16),
    rrule: { freq: 'DAILY', interval: 2, until: new Date(2026, 10, 20, 23, 59, 59) },
    from: at(2026, 11, 16),
    limit: 10,
  }).map(ymd)
  assert.deepEqual(out, ['2026-11-16', '2026-11-18', '2026-11-20'])
})

// ── 人话（新规则）───────────────────────────────────────────────────────
test('describeRrule：序号 BYDAY / 多值 BYMONTHDAY / YEARLY / INTERVAL 说人话', () => {
  assert.equal(describeRrule('FREQ=MONTHLY;BYDAY=1MO'), '每月第一个周一')
  assert.equal(describeRrule('FREQ=MONTHLY;BYDAY=-1FR'), '每月最后一个周五')
  assert.equal(describeRrule('FREQ=MONTHLY;BYDAY=2TU'), '每月第二个周二')
  assert.equal(describeRrule('FREQ=MONTHLY;BYDAY=MO'), '每月每个周一')
  assert.equal(describeRrule('FREQ=MONTHLY;BYMONTHDAY=1,15'), '每月 1 号、15 号')
  assert.equal(describeRrule('FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=15'), '每年 3 月 15 号')
  assert.equal(describeRrule('FREQ=YEARLY;BYMONTH=5;BYDAY=2SU'), '每年 5 月第二个周日')
  assert.equal(describeRrule('FREQ=YEARLY;BYMONTH=1;BYDAY=-1FR'), '每年 1 月最后一个周五')
  assert.equal(describeRrule('FREQ=YEARLY;BYMONTH=3'), '每年 3 月')
  assert.equal(describeRrule('FREQ=DAILY;INTERVAL=2'), '每 2 天')
  assert.equal(describeRrule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE'), '每 2 周的周一、周三')
  assert.equal(describeRrule('FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=15'), '每 2 个月的 15 号')
  assert.equal(describeRrule('FREQ=YEARLY;INTERVAL=2;BYMONTH=5;BYDAY=2SU'), '每 2 年的 5 月第二个周日')
  assert.ok(describeRrule('FREQ=MONTHLY;BYDAY=1MO;COUNT=3').includes('共 3 次'))
})

test('超过五年的系列从查询时刻展开，跨年时区和有限 COUNT 不变', () => {
  const rule = { dtstart: '20000101T090000Z', rrule: 'FREQ=DAILY' }
  const from = utc(2027, 1, 1)
  const days = (+from - +utc(2000, 1, 1)) / 86400_000
  const occurrences = (extra) => expandRowOccurrences({ ...rule, ...extra }, { from, limit: 2 }).map(fmt)
  assert.deepEqual(occurrences({}), ['2027-01-01', '2027-01-02'])
  assert.deepEqual(occurrences({ rrule: 'FREQ=DAILY;COUNT=' + days }), [])
  assert.deepEqual(occurrences({ rrule: 'FREQ=DAILY;COUNT=' + (days + 1) }), ['2027-01-01'])
  assert.deepEqual(occurrences({ rrule: 'FREQ=DAILY;COUNT=' + (days + 1), exdates: [from] }), [])
  assert.deepEqual(occurrences({ rrule: 'FREQ=DAILY;UNTIL=20261231T235959Z' }), [])
  const shanghai = { dtstartRaw: '20000101T003000', dtstartTzid: 'Asia/Shanghai', rrule: 'FREQ=DAILY' }
  const [at] = expandRowOccurrences(shanghai, { from: utc(2026, 12, 31, 16), limit: 1 })
  assert.equal(at.toISOString(), '2026-12-31T16:30:00.000Z')
  const local = expandOccurrences({ start: new Date(2000, 0, 1, 9), rrule: 'FREQ=DAILY', from: new Date(2027, 0, 1), limit: 1 })
  assert.equal(+local[0], +new Date(2027, 0, 1, 9))
})

test('长期隔周查询从首周的有效星期开始计数，排除日期也占一次 COUNT', () => {
  const first = utc(2000, 1, 5) // 周三，第一周的周一不计入 COUNT
  const later = new Date(+first + 14 * 600 * 86400_000)
  const rule = { dtstart: '20000105T090000Z', rrule: 'FREQ=WEEKLY;BYDAY=MO,WE;INTERVAL=2;WKST=MO;COUNT=1201' }
  const options = { from: later, limit: 2 }
  assert.deepEqual(expandRowOccurrences(rule, options), [later])
  assert.deepEqual(expandRowOccurrences({ ...rule, exdates: [later] }, options), [])
  assert.deepEqual(expandRowOccurrences({ ...rule, rrule: rule.rrule.replace('1201', '1200') }, options), [])
})

test('月末、闰日和稀疏规则跨越五年仍能按 COUNT 定位', () => {
  const from = utc(2020, 1, 1)
  const next = (dtstart, rrule) => expandRowOccurrences({ dtstart, rrule }, { from, limit: 2 }).map(fmt)
  assert.deepEqual(next('20000131T090000Z', 'FREQ=MONTHLY;BYMONTHDAY=31;COUNT=141'), ['2020-01-31'])
  assert.deepEqual(next('20000229T090000Z', 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;COUNT=6'), ['2020-02-29'])
  assert.deepEqual(next('20000229T090000Z', 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;INTERVAL=12'), ['2024-02-29', '2036-02-29'])
})

