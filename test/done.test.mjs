/**
 * 「标记完成」的单元测试。
 *
 * 为什么值得单测：完成态是靠**改写 ICS** 实现的（摘掉 VALARM + 标题加 ✓），
 * 这里出错不会报错——只会"勾了还在响"或者"标题变花"，属于最难排查的那类问题。
 *
 * 0.2 D 补充：完成态要可逆 —— 原闹铃（可能两条）先存进本机 alarms.json，
 * 取消完成时原样插回，而不是只补一条默认闹铃。这里同时覆盖纯函数层和
 * setEventDone 的读改写链路（假 CalDAV + 临时 DSH_HOME，绝不联网）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { DONE_PREFIX, ICloudCalDAV, buildEventIcs, isDoneTitle, toggleDoneIcs } from '../lib/caldav.mjs'
import { extractAlarmBlocks, saveOriginalAlarms } from '../lib/alarms.mjs'

const COLLECTION = 'https://caldav.icloud.com/123/calendars/dsh-remind/'
const SECURE_HOME = 'https://caldav.icloud.com/123/calendars/'
const TARGET = `${COLLECTION}event.ics`

const countAlarms = (ics) => (String(ics).match(/BEGIN:VALARM/g) || []).length
const realFetch = globalThis.fetch

function makeClient() {
  const client = new ICloudCalDAV({ appleId: 'a@b.c', appPassword: 'x' })
  client.seed({ host: 'caldav.icloud.com', principal: 'https://caldav.icloud.com/123/p/', home: SECURE_HOME })
  return client
}

/**
 * 假 CalDAV：一条事件的 GET/PUT/DELETE。
 * PUT 校验 If-Match（etag 不匹配回 412），成功后换新 ETag —— 用来断言并发保护真的带上了。
 */
function makeEventServer(initialIcs, etag = '"e1"') {
  const state = { ics: initialIcs, etag, requests: [], puts: [] }
  const reply = (body, status, headers = {}) => new Response(status === 204 ? null : body, { status, headers })
  globalThis.fetch = async (_input, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase()
    const headers = init.headers ?? {}
    state.requests.push({ method, headers, body: init.body ?? '' })
    if (method === 'GET') {
      if (!state.ics) return reply('', 404)
      return reply(state.ics, 200, { etag: state.etag })
    }
    if (method === 'PUT') {
      if (headers['if-match'] && headers['if-match'] !== state.etag) return reply('', 412)
      state.ics = String(init.body ?? '')
      state.puts.push(state.ics)
      state.etag = `"e${state.puts.length + 1}"`
      return reply('', 204, { etag: state.etag })
    }
    if (method === 'DELETE') {
      state.ics = ''
      return reply('', 204)
    }
    return reply('', 405)
  }
  return state
}

/** 每个用例一个只属于自己的临时 DSH_HOME（账本写盘落在里面，不污染开发者本机） */
async function withTempHome(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ir-done-'))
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

const ledgerPath = (dir) => join(dir, 'dsh-icloud-remind', 'alarms.json')
const readLedger = (dir) => JSON.parse(readFileSync(ledgerPath(dir), 'utf8'))

const baseIcs = () => buildEventIcs({
  uid: 'uid-1',
  title: '开会',
  note: '会议室 B',
  start: new Date('2026-11-20T01:00:00Z'),
  minutes: 30,
  leadMinutes: 10,
})

test('标记完成：摘掉所有闹铃（到点那条 + 提前那条）', () => {
  const ics = toggleDoneIcs(baseIcs(), true)
  assert.equal((ics.match(/BEGIN:VALARM/g) || []).length, 0)
  assert.ok(!/TRIGGER:/i.test(ics))
})

test('标记完成：标题加 ✓ 前缀', () => {
  const ics = toggleDoneIcs(baseIcs(), true)
  assert.ok(ics.includes(`SUMMARY:${DONE_PREFIX}开会`))
  assert.equal(isDoneTitle(`${DONE_PREFIX}开会`), true)
})

test('标记完成：其余字段原样保留（UID / 时间 / 备注）', () => {
  const ics = toggleDoneIcs(baseIcs(), true)
  assert.ok(ics.includes('UID:uid-1'))
  assert.ok(ics.includes('DTSTART:20261120T010000Z'))
  assert.ok(ics.includes('DTEND:20261120T013000Z'))
  assert.ok(ics.includes('DESCRIPTION:会议室 B'))
  assert.ok(ics.includes('BEGIN:VCALENDAR') && ics.includes('END:VCALENDAR'))
})

test('取消完成：去掉 ✓ 前缀，并补回到点闹铃', () => {
  const done = toggleDoneIcs(baseIcs(), true)
  const back = toggleDoneIcs(done, false)
  assert.ok(back.includes('SUMMARY:开会'))
  assert.ok(!back.includes(DONE_PREFIX))
  assert.equal((back.match(/BEGIN:VALARM/g) || []).length, 1)
  assert.ok(back.includes('TRIGGER:-PT0M'))
})

test('重复标记完成不会叠加 ✓', () => {
  const once = toggleDoneIcs(baseIcs(), true)
  const twice = toggleDoneIcs(once, true)
  assert.equal((twice.match(/SUMMARY:✓/g) || []).length, 1)
  assert.ok(twice.includes('SUMMARY:✓ 开会'))
})

test('长中文标题（折行）也能正确处理', () => {
  const long = buildEventIcs({
    uid: 'uid-long',
    title: '这是一个很长很长很长的标题'.repeat(4),
    start: new Date('2026-11-20T01:00:00Z'),
    leadMinutes: 10,
  })
  const ics = toggleDoneIcs(long, true)
  // 折行被展开后重新折：每一物理行仍不能超过 75 字节
  for (const line of ics.split('\r\n')) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `行超长：${line.slice(0, 30)}…`)
  }
  assert.equal((ics.match(/BEGIN:VALARM/g) || []).length, 0)
  // 展开后应能读到完整标题
  const unfolded = ics.replace(/\r\n /g, '')
  assert.ok(unfolded.includes('SUMMARY:✓ 这是一个很长很长很长的标题'))
})

test('标记完成不破坏重复规则（RRULE / EXDATE / RDATE 原样保留）', () => {
  const recurring = buildEventIcs({
    uid: 'u-rec',
    title: '每周一开会',
    start: new Date('2026-11-16T01:00:00Z'),
    rrule: 'FREQ=WEEKLY;BYDAY=MO;WKST=MO',
    exdates: [new Date('2026-11-23T01:00:00Z')],
    rdates: [new Date('2026-11-14T01:00:00Z')],
    leadMinutes: 10,
  })
  const done = toggleDoneIcs(recurring, true)
  assert.ok(done.includes('RRULE:FREQ=WEEKLY;BYDAY=MO;WKST=MO'))
  assert.ok(done.includes('EXDATE:20261123T010000Z'))
  assert.ok(done.includes('RDATE:20261114T010000Z'))
  assert.equal((done.match(/BEGIN:VALARM/g) || []).length, 0, '完成态不该再响')

  // 再取消完成：规则还在、闹铃回来
  const back = toggleDoneIcs(done, false)
  assert.ok(back.includes('RRULE:FREQ=WEEKLY;BYDAY=MO;WKST=MO'))
  assert.ok(back.includes('EXDATE:20261123T010000Z'))
  assert.equal((back.match(/BEGIN:VALARM/g) || []).length, 1)
})

// ===========================================================================
// 0.2 D：原闹铃保存 / 恢复（完成态可逆）
// ===========================================================================
test('原闹铃恢复（纯函数）：两条 VALARM → 完成 → 恢复，顺序和内容完全一致', () => {
  const ics = baseIcs() // 到点 + 提前 10 分钟，共两条
  const original = extractAlarmBlocks(ics)
  assert.equal(original.length, 2, '样例事件应有两条闹铃')
  assert.equal(countAlarms(toggleDoneIcs(ics, true)), 0)

  const back = toggleDoneIcs(toggleDoneIcs(ics, true), false, { restoreAlarms: original })
  assert.equal(countAlarms(back), 2, '两条原闹铃都要回来')
  // 直接比较展开后的逻辑行：顺序和每个字段（TRIGGER/DESCRIPTION）都必须原样
  assert.deepEqual(extractAlarmBlocks(back), original)
  // 顺序：到点那条在前、提前那条在后（和写入时一致）
  assert.deepEqual(extractAlarmBlocks(back).map((b) => b.find((l) => /^TRIGGER:/i.test(l))), [
    'TRIGGER:-PT0M', 'TRIGGER:-PT10M',
  ])
})

test('原闹铃恢复（纯函数）：没有原闹铃时补一条默认到点提醒', () => {
  const done = toggleDoneIcs(baseIcs(), true)
  const back = toggleDoneIcs(done, false) // 不传 restoreAlarms = 老行为
  assert.equal(countAlarms(back), 1)
  assert.ok(back.includes('TRIGGER:-PT0M'))
})

test('setEventDone：完成时把原闹铃存进本机账本，取消完成时原样插回（全程带 If-Match）', async () => {
  await withTempHome(async (dir) => {
    const ics = buildEventIcs({
      uid: 'u-ledger-1', title: '复诊', start: new Date('2026-11-20T01:00:00Z'), leadMinutes: 10,
    })
    const original = extractAlarmBlocks(ics)
    const server = makeEventServer(ics)
    try {
      const client = makeClient()
      const done = await client.setEventDone(COLLECTION, TARGET, true)
      assert.equal(done.ok, true)
      assert.equal(countAlarms(server.ics), 0, '完成态远端不该再有闹铃')
      // 账本：键是 uid，内容是原闹铃逻辑行（顺序不变）
      const ledger = readLedger(dir)
      assert.ok(ledger.entries['u-ledger-1'], '完成时必须把原闹铃记进账本')
      assert.deepEqual(ledger.entries['u-ledger-1'].alarms, original)
      assert.equal(ledger.entries['u-ledger-1'].title, '复诊')
      // PUT 带上了 GET 给的 ETag
      const put = server.requests.find((r) => r.method === 'PUT')
      assert.equal(put.headers['if-match'], '"e1"', '修改必须带 If-Match')

      const back = await client.setEventDone(COLLECTION, TARGET, false)
      assert.equal(back.ok, true)
      assert.deepEqual(extractAlarmBlocks(server.ics), original, '恢复后两条闹铃要原样回来')
      // 恢复成功后才清账本
      const after = readLedger(dir)
      assert.equal(after.entries['u-ledger-1'], undefined, '恢复成功后账本条目应清掉')
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

test('setEventDone：重复标记完成不会用"零闹铃"覆盖账本里第一次记下的原闹铃', async () => {
  await withTempHome(async (dir) => {
    const ics = buildEventIcs({
      uid: 'u-ledger-2', title: '缴费', start: new Date('2026-11-20T01:00:00Z'), leadMinutes: 10,
    })
    const original = extractAlarmBlocks(ics)
    const server = makeEventServer(ics)
    try {
      const client = makeClient()
      assert.equal((await client.setEventDone(COLLECTION, TARGET, true)).ok, true)
      assert.equal((await client.setEventDone(COLLECTION, TARGET, true)).ok, true)
      // 第二次读到的 ICS 已经没有闹铃，不能把账本覆盖成空
      const ledger = readLedger(dir)
      assert.deepEqual(ledger.entries['u-ledger-2'].alarms, original)
      // 标题也不会叠两个 ✓
      assert.equal((server.ics.replace(/\r\n /g, '').match(/SUMMARY:✓/g) || []).length, 1)

      assert.equal((await client.setEventDone(COLLECTION, TARGET, false)).ok, true)
      assert.deepEqual(extractAlarmBlocks(server.ics), original)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

test('setEventDone：账本里没有记录时，取消完成补一条默认闹铃（老事件兼容）', async () => {
  await withTempHome(async () => {
    // 一条"没有账本、且已经完成（无闹铃）"的事件
    const doneIcs = toggleDoneIcs(buildEventIcs({
      uid: 'u-no-ledger', title: '老提醒', start: new Date('2026-11-20T01:00:00Z'), leadMinutes: 10,
    }), true)
    const server = makeEventServer(doneIcs)
    try {
      const client = makeClient()
      const back = await client.setEventDone(COLLECTION, TARGET, false)
      assert.equal(back.ok, true)
      assert.equal(countAlarms(server.ics), 1, '没有原闹铃就补一条')
      assert.ok(server.ics.includes('TRIGGER:-PT0M'))
      assert.ok(!server.ics.includes(DONE_PREFIX))
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

test('setEventDone：alarms.json 损坏不影响完成/恢复主流程', async () => {
  await withTempHome(async (dir) => {
    mkdirSync(join(dir, 'dsh-icloud-remind'), { recursive: true })
    writeFileSync(ledgerPath(dir), '{ 这不是 JSON ', 'utf8')
    const ics = buildEventIcs({
      uid: 'u-corrupt', title: '取快递', start: new Date('2026-11-20T01:00:00Z'), leadMinutes: 10,
    })
    const server = makeEventServer(ics)
    try {
      const client = makeClient()
      // 读坏账本不能炸"完成"
      const done = await client.setEventDone(COLLECTION, TARGET, true)
      assert.equal(done.ok, true)
      // 这次的完成会把坏文件用合法 JSON 覆盖，原闹铃记下来
      const ledger = readLedger(dir)
      assert.equal(ledger.entries['u-corrupt'].alarms.length, 2)
      // 恢复也正常
      const back = await client.setEventDone(COLLECTION, TARGET, false)
      assert.equal(back.ok, true)
      assert.equal(countAlarms(server.ics), 2)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

test('闹铃账本：坏块/超限数据被忽略，不会把坏数据插回 ICS', async () => {
  await withTempHome(async () => {
    // 缺 END:VALARM、非 VALARM、超长块都不该被记下
    const saved = saveOriginalAlarms('u-bad', {
      alarms: [
        ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT0M'], // 没闭合
        ['BEGIN:VEVENT', 'SUMMARY:x', 'END:VEVENT'], // 不是闹铃
        ['BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${'x'.repeat(5000)}`, 'END:VALARM'], // 超长
      ],
      title: '坏数据',
    })
    assert.equal(saved, false, '一个合法块都没有时不该写账本')
    // 合法的块能存，且原样读回
    const ok = saveOriginalAlarms('u-good', {
      alarms: [['BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:提醒', 'TRIGGER:-PT0M', 'END:VALARM']],
    })
    assert.equal(ok, true)
  })
})

test('闹铃账本：最多保留 500 条（超了丢最旧的）', async () => {
  await withTempHome(async (dir) => {
    const file = ledgerPath(dir)
    const block = ['BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT0M', 'END:VALARM']
    for (let i = 0; i < 505; i += 1) {
      saveOriginalAlarms(`u-${i}`, { alarms: [block], title: `提醒 ${i}` }, file)
    }
    const ledger = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(Object.keys(ledger.entries).length, 500, '账本条目数上限 500')
    assert.ok(ledger.entries['u-504'], '最新的条目要保留')
    assert.equal(ledger.entries['u-0'], undefined, '最旧的条目应被淘汰')
  })
})

