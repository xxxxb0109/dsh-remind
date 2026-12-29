/**
 * dsh-context 联动的单元测试（不联网，用假 ctx）。
 * 这几条对应三个真实风险：检测不到、重复写入把后缀越写越长、移除时误删用户自己写的话。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CONTEXT_RULE, applyContextRule, contextPluginState } from '../lib/server.mjs'
import {
  isValidTimezone, loadConfig, normalizeDoneMode, normalizeTimezone, saveConfig,
} from '../lib/config.mjs'
import { buildEventIcs } from '../lib/caldav.mjs'

/** 造一个假 ctx：settings.describe() 返回一行假的 dsh-context 设置 */
function fakeCtx(initialSuffix = '', { installed = true } = {}) {
  const state = { promptPrefix: '', promptSuffix: initialSuffix }
  return {
    state,
    settings: installed ? {
      describe: () => [{ ns: 'dsh-context', revision: 1, value: { ...state } }],
      update: async (ns, patch) => {
        assert.equal(ns, 'dsh-context')
        Object.assign(state, patch)
      },
    } : undefined,
  }
}

test('更新旧版提示词需主动应用，回读必须确认新版全文', async () => {
  const old = CONTEXT_RULE.replace('我装了', '旧规则：我装了')
  const ctx = fakeCtx('我的规则\n\n' + old)
  assert.equal(contextPluginState(ctx).needsUpdate, true)
  assert.ok(ctx.state.promptSuffix.endsWith(old))
  const update = ctx.settings.update
  ctx.settings.update = async () => {}
  assert.equal((await applyContextRule(ctx, 'apply')).ok, false)
  ctx.settings.update = update
  assert.equal((await applyContextRule(ctx, 'apply')).ok, true)
  assert.equal(contextPluginState(ctx).needsUpdate, false)
  assert.equal(ctx.state.promptSuffix, '我的规则\n\n' + CONTEXT_RULE)
})

test('标记错乱不覆盖用户提示词', async () => {
  for (const input of [CONTEXT_RULE.split('\n')[0], CONTEXT_RULE + CONTEXT_RULE]) {
    const ctx = fakeCtx(input)
    assert.equal((await applyContextRule(ctx, 'apply')).ok, false)
    assert.equal((await applyContextRule(ctx, 'remove')).ok, false)
    assert.equal(ctx.state.promptSuffix, input)
  }
})

test('没装 dsh-context：installed=false，不报错', () => {
  const ctx = { settings: { describe: () => [] } }
  const s = contextPluginState(ctx)
  assert.equal(s.installed, false)
  assert.equal(s.hasRule, false)
  assert.equal(s.supported, true)
})

test('宿主根本没有 settings 服务：supported=false，插件其余功能不受影响', () => {
  const s = contextPluginState({})
  assert.equal(s.supported, false)
  assert.equal(s.installed, false)
})

test('Cordis 未注入 settings 时安全降级，联动服务就绪后能正常获取和回读', async () => {
  const sample = fakeCtx('原有内容')
  let available = false
  const ctx = {
    get settings() { throw new Error('cannot get property "settings" without inject') },
    get(name) { return name === 'settings' && available ? sample.settings : undefined },
  }
  const unavailable = contextPluginState(ctx)
  assert.equal(unavailable.supported, false)
  assert.equal(unavailable.canWrite, false)
  assert.equal((await applyContextRule(ctx, 'apply')).ok, false)
  assert.equal(sample.state.promptSuffix, '原有内容')
  available = true
  assert.equal(contextPluginState(ctx).installed, true)
  assert.equal((await applyContextRule(ctx, 'apply')).verified, true)
  assert.equal(contextPluginState(ctx).hasRule, true)
  available = false
  assert.equal(contextPluginState(ctx).installed, false)
})

test('宿主获取设置服务失败时不抛异常或显示原始报错', async () => {
  const ctx = { get() { throw Error('private') }, get settings() { throw Error('private') } }
  assert.equal(contextPluginState(ctx).supported, false)
  const result = await applyContextRule(ctx, 'remove')
  assert.equal(result.ok, false)
  assert.doesNotMatch(result.reason, /private/)
})

test('装了但没规则：hasRule=false', () => {
  const ctx = fakeCtx('用户自己写的其他规则')
  const s = contextPluginState(ctx)
  assert.equal(s.installed, true)
  assert.equal(s.hasRule, false)
})

test('写入规则：成功、可回读、且保留用户原有内容', async () => {
  const ctx = fakeCtx('用户自己写的其他规则')
  const r = await applyContextRule(ctx, 'apply')
  assert.equal(r.ok, true)
  assert.ok(ctx.state.promptSuffix.includes('用户自己写的其他规则'))
  assert.ok(ctx.state.promptSuffix.includes(CONTEXT_RULE))
  assert.equal(contextPluginState(ctx).hasRule, true)
})

test('重复写入不会叠加（幂等）', async () => {
  const ctx = fakeCtx('')
  await applyContextRule(ctx, 'apply')
  const once = ctx.state.promptSuffix
  await applyContextRule(ctx, 'apply')
  const twice = ctx.state.promptSuffix
  assert.equal(once, twice)
  // 标记只该出现一次
  assert.equal((twice.match(/【提醒落手机·dsh-icloud-remind】/g) || []).length, 1)
})

test('移除规则：标记消失，用户自己写的内容还在', async () => {
  const ctx = fakeCtx('用户自己写的其他规则')
  await applyContextRule(ctx, 'apply')
  const r = await applyContextRule(ctx, 'remove')
  assert.equal(r.ok, true)
  assert.equal(ctx.state.promptSuffix.includes(CONTEXT_RULE), false)
  assert.equal(ctx.state.promptSuffix, '用户自己写的其他规则')
})

test('写不进去（宿主 update 抛错）时如实报错', async () => {
  const ctx = fakeCtx('')
  ctx.settings.update = async () => { throw new Error('boom') }
  const r = await applyContextRule(ctx, 'apply')
  assert.equal(r.ok, false)
  assert.match(r.reason, /写入失败/)
})

test('写进去但读回来没变：判失败，不谎报成功', async () => {
  const ctx = fakeCtx('')
  ctx.settings.update = async () => { /* 假装写了，其实没写 */ }
  const r = await applyContextRule(ctx, 'apply')
  assert.equal(r.ok, false)
  assert.match(r.reason, /读回来不对/)
})

// --------------------------------------------------------------------------- //
// 配置项与工具层遵守（0.2-C）：done_mode / timezone
// --------------------------------------------------------------------------- //

/** 在临时 DSH_HOME 里跑，不碰用户真实配置 */
async function withTempConfig(data, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ir-cfg-'))
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    if (data) {
      mkdirSync(join(dir, 'dsh-icloud-remind'), { recursive: true })
      writeFileSync(join(dir, 'dsh-icloud-remind', 'config.json'), JSON.stringify(data), 'utf8')
    }
    return await fn(dir)
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    rmSync(dir, { recursive: true, force: true })
  }
}

const CREDS = { apple_id: 'someone@example.com', app_password: 'abcd-efgh-ijkl-mnop' }

test('配置：done_mode 默认 silent、timezone 默认 auto', async () => {
  await withTempConfig(CREDS, () => {
    const cfg = loadConfig()
    assert.equal(cfg.ok, true)
    assert.equal(cfg.doneMode, 'silent')
    assert.equal(cfg.timezone, 'auto')
  })
})

test('配置：非法 done_mode / timezone 回落默认（不因一个错字让行为漂移）', async () => {
  await withTempConfig({ ...CREDS, done_mode: '删除', timezone: 'Mars/Olympus' }, () => {
    const cfg = loadConfig()
    assert.equal(cfg.doneMode, 'silent')
    assert.equal(cfg.timezone, 'auto')
  })
  await withTempConfig({ ...CREDS, done_mode: 'delete', timezone: 'Asia/Shanghai' }, () => {
    const cfg = loadConfig()
    assert.equal(cfg.doneMode, 'delete')
    assert.equal(cfg.timezone, 'Asia/Shanghai')
  })
})

test('配置：saveConfig 能落盘并读回 done_mode / timezone', async () => {
  await withTempConfig(CREDS, () => {
    saveConfig({ done_mode: 'delete', timezone: 'UTC' })
    const cfg = loadConfig()
    assert.equal(cfg.doneMode, 'delete')
    assert.equal(cfg.timezone, 'UTC')
  })
})

test('配置：规范化函数（大小写、非法值、Intl 校验）', () => {
  assert.equal(normalizeDoneMode('DELETE'), 'delete')
  assert.equal(normalizeDoneMode('whatever'), 'silent')
  assert.equal(normalizeDoneMode(undefined), 'silent')
  assert.equal(normalizeTimezone('AUTO'), 'auto')
  assert.equal(normalizeTimezone('asia/shanghai'), 'asia/shanghai')
  assert.equal(normalizeTimezone('不是时区'), 'auto')
  assert.equal(normalizeTimezone(undefined), 'auto')
  assert.equal(isValidTimezone('Asia/Shanghai'), true)
  assert.equal(isValidTimezone('UTC'), true)
  assert.equal(isValidTimezone('Nope/Nope'), false)
  assert.equal(isValidTimezone(''), false)
})

/** 假 Apple：只实现发现/列日历/读列表/GET/PUT/DELETE，够跑 icloud_done 全链路 */
function makeFakeApple(seedIcs) {
  const store = seedIcs ? new Map([['/123/calendars/dsh/evt.ics', seedIcs]]) : new Map()
  const calls = []
  const escapeXml = (text) => String(text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const fetchMock = async (input, init = {}) => {
    const url = new URL(String(input))
    const path = url.pathname
    const method = String(init.method ?? 'GET').toUpperCase()
    calls.push({ method, path, body: init.body === undefined ? null : String(init.body) })
    const reply = (status, text = '') => ({
      status, headers: { get: (name) => (name === 'etag' && status === 200 ? '"e1"' : null) }, text: async () => text,
    })

    if (path === '/.well-known/caldav') return reply(400)
    if (method === 'PROPFIND' && path === '/') {
      return reply(207, '<?xml version="1.0" encoding="utf-8"?><multistatus xmlns="DAV:"><response><href>/</href>'
        + '<propstat><prop><current-user-principal><href>/123/principal/</href></current-user-principal>'
        + '</prop></propstat></response></multistatus>')
    }
    if (method === 'PROPFIND' && path === '/123/principal/') {
      return reply(207, '<?xml version="1.0" encoding="utf-8"?><multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
        + '<response><href>/123/principal/</href><propstat><prop>'
        + '<c:calendar-home-set><href>/123/calendars/</href></c:calendar-home-set>'
        + '</prop></propstat></response></multistatus>')
    }
    if (method === 'PROPFIND' && path === '/123/calendars/') {
      return reply(207, '<?xml version="1.0" encoding="utf-8"?><multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
        + '<response><href>/123/calendars/dsh/</href><propstat><prop>'
        + '<displayname>DSH 提醒</displayname><resourcetype><collection/><c:calendar/></resourcetype>'
        + '<c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>'
        + '</prop></propstat></response></multistatus>')
    }
    if (method === 'REPORT') {
      const body = [...store.entries()].map(([p, ics]) => '<response><href>' + p + '</href><propstat><prop>'
        + '<getetag>"e1"</getetag><c:calendar-data>' + escapeXml(ics) + '</c:calendar-data>'
        + '</prop></propstat></response>').join('')
      return reply(207, '<?xml version="1.0" encoding="utf-8"?><multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
        + body + '</multistatus>')
    }
    if (method === 'GET' && store.has(path)) return reply(200, store.get(path))
    if (method === 'DELETE' && store.has(path)) { store.delete(path); return reply(204) }
    if (method === 'PUT') {
      if (init.headers['if-none-match'] === '*' && store.has(path)) return reply(412)
      store.set(path, String(init.body))
      return reply(201)
    }
    return reply(404)
  }
  return { fetchMock, calls, store }
}

/** 假 ctx：只够 apply 注册工具，不发任何网络 */
function makePluginCtx(specs) {
  return {
    tools: { register: (spec) => { specs.push(spec); return () => {} } },
    webServer: { register: () => () => {} },
    effect: (fn) => fn(),
    settings: { describe: () => [], update: async () => {} },
  }
}

/** 跑一次 icloud_done 工具（不联网：fetch 全换成假 Apple） */
async function runDoneTool(config, args) {
  const ics = buildEventIcs({
    uid: 'evt', title: '开会', start: new Date('2026-11-17T01:00:00Z'),
  })
  const apple = makeFakeApple(ics)
  const original = globalThis.fetch
  globalThis.fetch = apple.fetchMock
  try {
    return await withTempConfig(config, async () => {
      const mod = await import('../lib/index.js')
      const specs = []
      mod.apply(makePluginCtx(specs))
      const done = specs.find((s) => s.name === 'icloud_done')
      assert.ok(done, 'icloud_done 应注册成功')
      const result = await done.execute(args)
      return { result, calls: apple.calls, store: apple.store }
    })
  } finally {
    globalThis.fetch = original
  }
}

async function withTools(config, run, seedIcs = '') {
  const apple = makeFakeApple(seedIcs)
  const original = globalThis.fetch
  globalThis.fetch = apple.fetchMock
  try {
    return await withTempConfig(config, async () => {
      const mod = await import('../lib/index.js')
      const specs = []
      mod.apply(makePluginCtx(specs))
      const execute = (name, args) => specs.find((spec) => spec.name === name).execute(args)
      return await run(execute, apple)
    })
  } finally {
    globalThis.fetch = original
  }
}

const runRemindTool = (config, args) => withTools(config, async (execute, apple) => ({
  result: await execute('icloud_remind', args), calls: apple.calls,
}))

test('icloud_done（silent，默认）：标题加 ✓、摘掉闹铃，不删除事件', async () => {
  const { result, calls } = await runDoneTool(CREDS, {
    title: '开会',
    when: '2026-11-17T09:00:00+08:00',
  })
  assert.equal(result.ok, true)
  assert.equal(result.done, true)
  assert.equal(result.deleted, undefined)
  assert.match(result.message, /静音/)
  const puts = calls.filter((c) => c.method === 'PUT')
  assert.equal(puts.length, 1, '应该走 PUT 改写（静音）')
  assert.match(puts[0].body, /SUMMARY:✓ 开会/)
  assert.doesNotMatch(puts[0].body, /BEGIN:VALARM/, '闹铃要摘掉')
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 0)
})

test('icloud_done（done_mode=delete）：直接删事件，返回 deleted:true', async () => {
  const { result, calls, store } = await runDoneTool(
    { ...CREDS, done_mode: 'delete', timezone: 'Asia/Shanghai' },
    { title: '开会', when: '2026-11-17 09:00', confirmed: true }, // 按配置时区的墙钟解析 → 01:00Z
  )
  assert.equal(result.ok, true)
  assert.equal(result.deleted, true)
  assert.equal(result.doneMode, 'delete')
  assert.equal(result.timezone, 'Asia/Shanghai')
  assert.match(result.message, /已直接删除/)
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 1)
  assert.equal(calls.filter((c) => c.method === 'PUT').length, 0, '删除模式不该再改写 ICS')
  assert.equal(store.size, 0, '事件应该被真的删掉')
})

test('icloud_done（done_mode=delete 但取消完成）：仍走静音路径，不能"反删除"', async () => {
  const { result, calls } = await runDoneTool(
    { ...CREDS, done_mode: 'delete' },
    { title: '开会', when: '2026-11-17T09:00:00+08:00', done: false, confirmed: true },
  )
  assert.equal(result.ok, true)
  assert.equal(result.deleted, undefined)
  assert.match(result.message, /已取消完成/)
  assert.equal(calls.filter((c) => c.method === 'DELETE').length, 0)
})

// --------------------------------------------------------------------------- //
// 固定时区写事件（0.2-C）：用户输入按配置时区解释，写 iCloud 的时间基准也用它
// --------------------------------------------------------------------------- //
const futureDay = new Date(Date.now() + 20 * 86400_000).toISOString().slice(0, 10)
const futureStamp = futureDay.replaceAll('-', '')

test('icloud_remind（timezone=Asia/Shanghai）：09:00 写成 TZID 事件并回显时区', async () => {
  const { result, calls } = await runRemindTool(
    { ...CREDS, timezone: 'Asia/Shanghai' },
    { title: '开会', when: `${futureDay} 09:00` },
  )
  assert.equal(result.ok, true)
  assert.equal(result.timezone, 'Asia/Shanghai')
  assert.match(result.timeBasis, /^tzid:/, '写入基准应是 TZID')
  assert.equal(result.whenLocal, `${futureDay.replaceAll('-', '/')} 09:00`)
  const put = calls.find((c) => c.method === 'PUT')
  assert.ok(put, '应该发出 PUT')
  // 上海墙钟 09:00 → DTSTART;TZID=Asia/Shanghai:20261117T090000（BYDAY 才能按本地日历解释）
  assert.ok(put.body.includes(`DTSTART;TZID=Asia/Shanghai:${futureStamp}T090000`))
  assert.doesNotMatch(put.body, /^METHOD:/m)
})

test('icloud_remind（timezone=UTC）：09:00 就是 09:00Z', async () => {
  const { result, calls } = await runRemindTool(
    { ...CREDS, timezone: 'UTC' },
    { title: '开会', when: `${futureDay} 09:00` },
  )
  assert.equal(result.ok, true)
  assert.equal(result.timezone, 'UTC')
  assert.equal(result.timeBasis, 'utc')
  const put = calls.find((c) => c.method === 'PUT')
  assert.match(put.body, new RegExp(`DTSTART:${futureStamp}T090000Z`))
})

test('icloud_remind（timezone=auto）：保持旧行为，结果回显 auto', async () => {
  const { result, calls } = await runRemindTool(
    { ...CREDS },
    { title: '开会', when: `${futureDay}T09:00:00+08:00` },
  )
  assert.equal(result.ok, true)
  assert.equal(result.timezone, 'auto')
  // 一次性事件在 auto 下仍是 UTC-Z（时刻唯一）
  const put = calls.find((c) => c.method === 'PUT')
  assert.match(put.body, /DTSTART:\d{8}T\d{6}Z/)
})

test('固定 UTC 重复系列以 UTC 日期校验每月起点，并生成逐秒一致的调休例外', async () => {
  const today = new Date()
  const firstOfMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1)).toISOString().slice(0, 10)
  const monday = new Date(Date.now() + 7 * 86400_000)
  monday.setUTCDate(monday.getUTCDate() + (8 - monday.getUTCDay()) % 7)
  const dayAt = (offset) => new Date(+monday + offset * 86400_000).toISOString().slice(0, 10)
  const config = { ...CREDS, timezone: 'UTC', workday_mode: 'custom', workdays: { [dayAt(4)]: 'off', [dayAt(5)]: 'work' } }
  await withTools(config, async (execute, apple) => {
    const monthly = await execute('icloud_remind', {
      title: '每月一号', when: `${firstOfMonth} 23:30`, repeat: 'monthly', repeat_on: '1',
    })
    assert.equal(monthly.ok, true, monthly.reason)
    const workday = await execute('icloud_remind', { title: '交班', when: `${dayAt(0)} 23:30:45`, repeat: 'workday' })
    assert.equal(workday.ok, true, workday.reason)
    const puts = apple.calls.filter(({ method }) => method === 'PUT')
    assert.match(puts[0].body, /^RRULE:FREQ=MONTHLY;BYMONTHDAY=1\r?$/m)
    assert.ok(puts[1].body.includes(`DTSTART:${dayAt(0).replaceAll('-', '')}T233045Z`))
    assert.ok(puts[1].body.includes(`EXDATE:${dayAt(4).replaceAll('-', '')}T233045Z`))
    assert.ok(puts[1].body.includes(`RDATE:${dayAt(5).replaceAll('-', '')}T233045Z`))
  })
})

test('会变更偏移的显式时区拒绝重复，单次仍可按正确的 UTC 时刻写入', async () => {
  const start = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 6, 1)).toISOString().slice(0, 10)
  await withTools({ ...CREDS, timezone: 'America/New_York' }, async (execute, apple) => {
    const rejected = await execute('icloud_remind', { title: '开会', when: `${start} 09:00`, repeat: 'daily' })
    assert.equal(rejected.ok, false)
    assert.match(rejected.reason, /偏移/)
    assert.equal(apple.calls.length, 0)
    const single = await execute('icloud_remind', { title: '单次', when: `${start} 09:00` })
    assert.equal(single.ok, true, single.reason)
    assert.equal(single.whenIso, `${start}T13:00:00.000Z`)
    assert.equal(single.timeBasis, 'utc')
  })
})

test('工具默认去重，同请求并发只创建一次，仍可明确要求一条相同提醒', async () => {
  await withTools({ ...CREDS, timezone: 'UTC' }, async (execute, apple) => {
    const args = { title: '同一请求', when: `${futureDay} 09:00`, note: '约定事项' }
    const created = await Promise.all([execute('icloud_remind', args), execute('icloud_remind', args)])
    assert.ok(created.every((result) => result.ok))
    assert.equal(created[0].uid, created[1].uid)
    assert.equal(created.filter((result) => result.existing).length, 1)
    assert.equal(apple.store.size, 1)
    const actualDuplicate = await execute('icloud_remind', { ...args, allow_duplicate: true })
    assert.equal(actualDuplicate.ok, true)
    assert.notEqual(actualDuplicate.uid, created[0].uid)
    assert.equal(apple.store.size, 2)
  })
})

test('upcoming 的时间可精确定位同名事件，候选消失后不删除相邻时刻', async () => {
  await withTools({ ...CREDS, timezone: 'UTC' }, async (execute, apple) => {
    const title = '同名会议'
    const first = await execute('icloud_remind', { title, when: `${futureDay} 23:30:35` })
    const later = await execute('icloud_remind', { title, when: `${futureDay} 23:33:35` })
    assert.ok(first.ok && later.ok)
    const listing = await execute('icloud_upcoming', { days: 30 })
    assert.equal(listing.timezone, 'UTC')
    const item = listing.items.find((entry) => entry.whenIso === first.whenIso)
    assert.equal(item.whenLocal, `${futureDay.replaceAll('-', '/')} 23:30:35`)
    assert.equal((await execute('icloud_remove', { title, when: item.whenIso, confirmed: true })).ok, true)
    assert.equal((await execute('icloud_remove', { title, when: item.whenIso, confirmed: true })).ok, false)
    assert.equal(apple.store.size, 1)
    assert.ok([...apple.store.keys()][0].endsWith(`${later.uid}.ics`))
  })
})

test('状态查询默认不联网、不返回账号或日历清单，模型不能更改凭证或目标', async () => {
  await withTools({ ...CREDS, auto_add: false }, async (execute, apple) => {
    const saved = loadConfig()
    for (const name of ['icloud_remind_setup', 'icloud_calendars']) {
      const result = await execute(name, {})
      assert.equal(result.ok, true)
      assert.equal(result.autoAdd, false)
      assert.equal(result.calendars, undefined)
      assert.equal(result.account, undefined)
      assert.equal(result.configPath, undefined)
      assert.equal(JSON.stringify(result).includes(saved.appleId), false)
      assert.equal(JSON.stringify(result).includes(saved.appPassword), false)
    }
    assert.equal((await execute('icloud_remind_setup', { calendar: '个人' })).ok, false)
    assert.equal((await execute('icloud_remind_setup', { apple_id: 'other@example.com', app_password: 'invalid' })).ok, false)
    assert.equal((await execute('icloud_calendars', { ensureDedicated: true })).ok, false)
    assert.deepEqual(loadConfig(), saved)
    assert.equal(apple.calls.length, 0)
    const result = await execute('icloud_calendars', { include_names: true })
    assert.deepEqual(result.calendars, [{ name: 'DSH 提醒' }])
    assert.equal(result.account, undefined)
    assert.ok(apple.calls.length > 0)
  })
})

test('空标题和保留的完成符号不能作为新提醒写入', async () => {
  await withTools(CREDS, async (execute, apple) => {
    for (const title of ['  ', '✓ 开会']) {
      assert.equal((await execute('icloud_remind', { title, when: futureDay + ' 09:00' })).ok, false)
    }
    assert.equal(apple.calls.length, 0)
  })
})

test('没有本机跳过记录的例外禁止恢复；超出支持范围的系列保持原样', async () => {
  const title = '上班'
  const start = new Date(futureDay + 'T09:00:00Z')
  const later = new Date(+start + 86400_000)
  const holiday = buildEventIcs({
    uid: 'holiday', title, start, rrule: 'FREQ=DAILY', exdates: [later],
  })
  await withTools(CREDS, async (execute, apple) => {
    const r = await execute('icloud_done', { title, when: later.toISOString(), done: false, confirmed: true })
    assert.equal(r.ok, false)
    assert.equal([...apple.store.values()][0], holiday)
  }, holiday)
  const unsupported = buildEventIcs({
    uid: 'complex', title, start, rrule: 'FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1',
  })
  await withTools(CREDS, async (execute, apple) => {
    const r = await execute('icloud_remove', { title, when: start.toISOString(), confirmed: true })
    assert.equal(r.ok, false)
    assert.equal([...apple.store.values()][0], unsupported)
  }, unsupported)
})

test('删除、完成即删除和恢复需要明确布尔确认，均不能在未确认时写入', async () => {
  await withTools({ ...CREDS, done_mode: 'delete' }, async (execute, apple) => {
    const args = { title: '开会', when: futureDay + ' 09:00' }
    for (const name of ['icloud_remove', 'icloud_done']) {
      for (const confirmed of [undefined, 'true', false]) {
        const response = await execute(name, { ...args, confirmed })
        assert.equal(response.needsConfirm, true)
        assert.equal(response.ok, false)
      }
    }
    assert.equal((await execute('icloud_done', { ...args, done: false })).needsConfirm, true)
    assert.equal(apple.calls.length, 0)
  })
})

test('重复事项的操作只影响选中这一次；仅确认整组后才能删除整组', async () => {
  for (const action of ['icloud_remove', 'icloud_done']) {
    await withTools({ ...CREDS, timezone: 'UTC' }, async (execute, apple) => {
      const title = '例会'
      const start = new Date(futureDay + 'T09:00:00Z')
      const second = new Date(+start + 86400_000).toISOString()
      const third = new Date(+start + 2 * 86400_000).toISOString()
      const created = await execute('icloud_remind', { title, when: start.toISOString(), repeat: 'daily' })
      assert.equal(created.ok, true, created.reason)
      const body = () => [...apple.store.values()][0]
      const args = { title, when: second, confirmed: true }
      const before = body()
      assert.equal((await execute(action, { title, confirmed: true })).ok, false)
      assert.equal((await execute(action, { ...args, scope: 'series', confirmed: false })).needsConfirm, true)
      assert.equal((await execute(action, { ...args, scope: 'all' })).ok, false)
      assert.equal(body(), before)
      const skipped = await execute(action, args)
      assert.equal(skipped.skipped, true, skipped.reason)
      assert.equal(skipped.recorded, true)
      assert.equal(skipped.deleted, false)
      assert.equal(skipped.whenIso, second)
      assert.match(body(), /RRULE:FREQ=DAILY/)
      assert.match(body(), /BEGIN:VALARM/)
      assert.match(body(), /EXDATE:/)
      assert.doesNotMatch(body(), /SUMMARY:✓/)
      assert.equal((await execute('icloud_done', { ...args, when: third, done: false })).ok, false)
      const restored = await execute('icloud_done', { ...args, done: false })
      assert.equal(restored.restored, true, restored.reason)
      assert.doesNotMatch(body(), /EXDATE:/)
      assert.equal((await execute('icloud_done', { ...args, scope: 'series' })).ok, true)
      assert.doesNotMatch(body(), /BEGIN:VALARM/)
      assert.equal((await execute('icloud_done', { ...args, scope: 'series', done: false })).ok, true)
      assert.match(body(), /BEGIN:VALARM/)
      assert.equal(apple.calls.filter(({ method }) => method === 'DELETE').length, 0)
      assert.equal((await execute('icloud_remove', { ...args, scope: 'series' })).ok, true)
      assert.equal(apple.store.size, 0)
    })
  }
})

test('完成即删除模式下重复事件按单次处理也不会删除整组', async () => {
  await withTools({ ...CREDS, done_mode: 'delete' }, async (execute, apple) => {
    const args = { title: '打卡', when: futureDay + ' 09:00' }
    assert.equal((await execute('icloud_remind', { ...args, repeat: 'daily' })).ok, true)
    const answer = await execute('icloud_done', { ...args, confirmed: true })
    assert.equal(answer.skipped, true)
    assert.equal(apple.store.size, 1)
    assert.equal(apple.calls.some(({ method }) => method === 'DELETE'), false)
  })
})

test('重提已完成或已静音的日程，先提示恢复，确认后才重新加闹铃', async () => {
  await withTools(CREDS, async (execute, apple) => {
    const args = { title: '交费', when: futureDay + ' 09:00' }
    assert.equal((await execute('icloud_remind', args)).ok, true)
    assert.equal((await execute('icloud_done', args)).ok, true)
    const retry = await execute('icloud_remind', args)
    assert.equal(retry.ok, false)
    assert.equal(retry.existing, true)
    assert.equal(retry.done, true)
    assert.equal(retry.hasAlarm, false)
    assert.equal(retry.needsConfirm, true)
    const [path, ics] = [...apple.store][0]
    apple.store.set(path, ics.replace('SUMMARY:✓ 交费', 'SUMMARY:交费'))
    const silent = await execute('icloud_remind', args)
    assert.equal(silent.ok, false)
    assert.equal(silent.done, false)
    assert.equal(silent.hasAlarm, false)
    assert.equal(silent.needsConfirm, true)
    assert.equal((await execute('icloud_done', { ...args, done: false, confirmed: true })).ok, true)
    assert.equal((await execute('icloud_remind', args)).ok, true)
    assert.equal(apple.store.size, 1)
    assert.match(apple.store.get(path), /BEGIN:VALARM/)
  })
})

test('同日历中第三方事件、非单独 VEVENT 和实例覆盖均不可读取或变更', async () => {
  const title = '个人安排'
  const when = futureDay + 'T09:00:00Z'
  const own = buildEventIcs({ uid: 'foreign-event', title, start: new Date(when) })
  const other = own.replace(/^PRODID:.+$/m, 'PRODID:-//Other//Calendar//EN')
  for (const ics of [
    other, other.replace('foreign-event', 'dsh-short'),
    own.replace('END:VEVENT', 'RECURRENCE-ID:20260101T090000Z\r\nEND:VEVENT'),
    own.replace('END:VCALENDAR', 'BEGIN:VEVENT\r\nUID:second\r\nEND:VEVENT\r\nEND:VCALENDAR'),
  ]) {
    await withTools(CREDS, async (execute, apple) => {
      assert.equal((await execute('icloud_upcoming', { days: 30 })).count, 0)
      for (const name of ['icloud_done', 'icloud_remove']) {
        assert.equal((await execute(name, { title, when, confirmed: true })).ok, false)
      }
      assert.equal(apple.calls.some(({ method }) => ['DELETE', 'PUT'].includes(method)), false)
    }, ics)
  }
  for (const uid of ['dsh-abcdef1234567890', 'dsh-mnxn2026-b3fz7a']) {
    await withTools(CREDS, async (execute) => {
      assert.equal((await execute('icloud_upcoming', { days: 30 })).count, 1)
    }, other.replace('foreign-event', uid))
  }
})
