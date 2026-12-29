/**
 * 三态（跳过 / 完成 / 恢复）的纯逻辑测试。
 * 难点：调休事件的 EXDATE 是自动生成的，重置时**不能**把它一起清掉；
 * 所以"跳过"必须单独记账（lib/skips.mjs），这里测的是 ICS 层的增删是否精确。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildEventIcs, updateExdatesIcs } from '../lib/caldav.mjs'

const utc = (y, m, d, h = 9) => new Date(Date.UTC(y, m - 1, d, h, 0, 0))
const exdateValues = (ics) => {
  // 先展开折行，否则长列表会被切成多段
  const unfolded = String(ics).replace(/\r\n /g, '')
  const out = []
  for (const line of unfolded.split('\r\n')) {
    const m = /^EXDATE[^:]*:(.*)$/i.exec(line)
    if (!m) continue
    for (const token of m[1].split(',')) out.push(token.trim())
  }
  return out.sort()
}

const weekly = (extra = {}) => buildEventIcs({
  uid: 'u-skip',
  title: '每周一开会',
  start: utc(2026, 11, 16),
  rrule: 'FREQ=WEEKLY;BYDAY=MO;WKST=MO',
  ...extra,
})

test('跳过这一次：加一条 EXDATE，RRULE 原样保留', () => {
  const ics = updateExdatesIcs(weekly(), { add: [utc(2026, 11, 23)] })
  assert.deepEqual(exdateValues(ics), ['20261123T090000Z'])
  assert.ok(ics.includes('RRULE:FREQ=WEEKLY;BYDAY=MO;WKST=MO'))
})

test('跳过多次：EXDATE 合并成一行、升序', () => {
  let ics = weekly()
  ics = updateExdatesIcs(ics, { add: [utc(2026, 11, 30)] })
  ics = updateExdatesIcs(ics, { add: [utc(2026, 11, 23)] })
  assert.deepEqual(exdateValues(ics), ['20261123T090000Z', '20261130T090000Z'])
  // 只应有一行 EXDATE（不堆叠）
  assert.equal((ics.match(/^EXDATE/gim) || []).length, 1)})

test('恢复：删掉指定的 EXDATE，其他保留', () => {
  const ics = updateExdatesIcs(weekly(), { add: [utc(2026, 11, 23), utc(2026, 11, 30)] })
  const back = updateExdatesIcs(ics, { remove: [utc(2026, 11, 23)] })
  assert.deepEqual(exdateValues(back), ['20261130T090000Z'])
})

test('恢复：EXDATE 删空后整行消失（不留空 EXDATE:）', () => {
  const ics = updateExdatesIcs(weekly(), { add: [utc(2026, 11, 23)] })
  const back = updateExdatesIcs(ics, { remove: [utc(2026, 11, 23)] })
  assert.equal(exdateValues(back).length, 0)
  assert.ok(!/^EXDATE/i.test(back))
})

test('调休例外不被误删：只删指定那一条', () => {
  // 工作日事件：11/18 是自动生成的放假例外
  const workday = buildEventIcs({
    uid: 'u-work',
    title: '打卡',
    start: utc(2026, 11, 16),
    rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=MO',
    exdates: [utc(2026, 11, 18)],
  })
  const skipped = updateExdatesIcs(workday, { add: [utc(2026, 11, 20)] })
  const reset = updateExdatesIcs(skipped, { remove: [utc(2026, 11, 20)] })
  assert.deepEqual(exdateValues(reset), ['20261118T090000Z'], '调休例外必须还在')
})

test('没有 EXDATE 的事件加跳过也合法', () => {
  const oneOff = buildEventIcs({ uid: 'u1', title: '一次', start: utc(2026, 11, 20) })
  const ics = updateExdatesIcs(oneOff, { add: [utc(2026, 11, 20)] })
  assert.deepEqual(exdateValues(ics), ['20261120T090000Z'])
  assert.ok(ics.includes('BEGIN:VEVENT') && ics.includes('END:VCALENDAR'))
})

test('折行后的长 EXDATE 列表仍合法（多个日期）', () => {
  const many = Array.from({ length: 12 }, (_, i) => utc(2026, 12, i + 1))
  const ics = updateExdatesIcs(weekly(), { add: many })
  for (const line of ics.split('\r\n')) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `行超长：${line.slice(0, 30)}`)
  }
  assert.equal(exdateValues(ics).length, 12)
})

// ── 跳过记账（lib/skips.mjs）────────────────────────────────────────────
test('跳过记账：只记"真正新加"的 EXDATE，假日预置的不记', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ir-skips-new-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const { addSkipIfNew, getSkips } = await import('../lib/skips.mjs')
    const holiday = '20261001T010000Z' // 假日预置：本来就写在 EXDATE 里
    const skipped = '20261002T010000Z' // 用户这次真正新加的
    assert.equal(addSkipIfNew('uid-h', holiday, [holiday]), false, '原本就是 EXDATE 的不能记成用户跳过')
    assert.deepEqual(getSkips('uid-h'), [], '假日那条不能进账本')
    assert.equal(addSkipIfNew('uid-h', skipped, [holiday]), true)
    assert.deepEqual(getSkips('uid-h'), [skipped], '只记真正新加的那条')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('跳过记账：记下、读回、清空', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ir-skips-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    const { addSkip, clearSkips, getSkips, isSkipped } = await import('../lib/skips.mjs')
    addSkip('uid-a', '20261123T090000Z')
    addSkip('uid-a', '20261130T090000Z')
    addSkip('uid-b', '20261207T090000Z')
    assert.deepEqual(getSkips('uid-a'), ['20261123T090000Z', '20261130T090000Z'])
    assert.equal(isSkipped('uid-a', '20261123T090000Z'), true)
    assert.deepEqual(clearSkips('uid-a'), ['20261123T090000Z', '20261130T090000Z'])
    assert.deepEqual(getSkips('uid-a'), [])
    assert.deepEqual(getSkips('uid-b'), ['20261207T090000Z'], '别的事件不受影响')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 旧账本迁移（0.2-D）──────────────────────────────────────────────────
test('账本迁移：旧格式先备份 skips.json.bak-<ts> 再升级为 {version:1, entries}', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ir-skips-mig-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  const state = join(dir, 'dsh-icloud-remind')
  mkdirSync(state, { recursive: true })
  try {
    const { loadSkips, skipsFile } = await import('../lib/skips.mjs')
    const legacy = { 'uid-a': ['20261130T090000Z', '20261123T090000Z'] }
    writeFileSync(skipsFile(), JSON.stringify(legacy), 'utf8')

    const entries = loadSkips()
    assert.deepEqual(entries['uid-a'], ['20261123T090000Z', '20261130T090000Z'], '读出来要规范化（去重升序）')

    const backups = readdirSync(state).filter((name) => name.startsWith('skips.json.bak-'))
    assert.equal(backups.length, 1, '旧格式加载时要先备份一次')
    assert.deepEqual(JSON.parse(readFileSync(join(state, backups[0]), 'utf8')), legacy, '备份里必须是迁移前的原始内容')

    const upgraded = JSON.parse(readFileSync(skipsFile(), 'utf8'))
    assert.equal(upgraded.version, 1, '升级后要带 version 标记')
    assert.deepEqual(upgraded.entries['uid-a'], ['20261123T090000Z', '20261130T090000Z'])

    loadSkips()
    assert.equal(
      readdirSync(state).filter((name) => name.startsWith('skips.json.bak-')).length,
      1,
      '已经升级过的账本不能再重复备份',
    )
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('账本迁移：坏 JSON 当空账本，读取阶段不覆盖原文件，写入能恢复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ir-skips-bad-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  mkdirSync(join(dir, 'dsh-icloud-remind'), { recursive: true })
  try {
    const { addSkip, getSkips, loadSkips, skipsFile } = await import('../lib/skips.mjs')
    const corrupt = '{ 这不是合法 JSON'
    writeFileSync(skipsFile(), corrupt, 'utf8')

    assert.deepEqual(loadSkips(), {}, '坏账本当空，不抛错')
    assert.deepEqual(getSkips('uid-x'), [])
    assert.equal(readFileSync(skipsFile(), 'utf8'), corrupt, '只是读的话不要覆盖坏文件（留给人工排查）')

    addSkip('uid-x', '20261123T090000Z')
    assert.deepEqual(getSkips('uid-x'), ['20261123T090000Z'], '写入路径能把账本重新建起来')
    assert.equal(JSON.parse(readFileSync(skipsFile(), 'utf8')).version, 1)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sanitizeSkips：只剔除工作日系列的假日条目，用户跳过与其他系列保留', async () => {
  const { sanitizeSkips } = await import('../lib/skips.mjs')
  const rows = [
    { uid: 'work-1', rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=MO' },
    { uid: 'plain-1', rrule: 'FREQ=WEEKLY;BYDAY=MO;WKST=MO' },
  ]
  const entries = {
    'work-1': ['20270101T010000Z', '20270104T010000Z'], // 元旦(off) / 1/4(普通工作日)
    'plain-1': ['20270101T010000Z'], // 不是工作日系列：不许按假日表动它
    'gone-1': ['20270101T010000Z'], // 当前列表里没有这一行：保守保留
  }
  const { entries: cleaned, removed } = sanitizeSkips(rows, { entries, offDates: ['2027-01-01'] })
  assert.deepEqual(removed, [{ uid: 'work-1', stamp: '20270101T010000Z', date: '2027-01-01' }])
  assert.deepEqual(cleaned['work-1'], ['20270104T010000Z'], '用户真实跳过的那条要保留')
  assert.deepEqual(cleaned['plain-1'], ['20270101T010000Z'], '非工作日系列不按假日表判')
  assert.deepEqual(cleaned['gone-1'], ['20270101T010000Z'], '列表里没有对应行时不许瞎删')
})
