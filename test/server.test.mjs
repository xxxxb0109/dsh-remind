/**
 * server 层测试：用"假 iCloud"替换 fetch，把接口链路完整跑一遍。
 * ============================================================================
 * 为什么值得搭这个假服务器：
 *   skip / reset / complete / items 这些逻辑都在 server 层，靠真账号测的话
 *   既慢又会在你日历里留垃圾。假服务器能把这层变成纯逻辑测试。
 *
 * 假服务器只实现我们真正用到的行为：发现、列日历、读列表、读写删事件。
 * ============================================================================
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

import { buildEventIcs, formatLocal, icsStamp } from '../lib/caldav.mjs'

// ── 假 Apple ────────────────────────────────────────────────────────────
const PRINCIPAL = '/123/principal/'
const HOME = '/123/calendars/'
const CAL = '/123/calendars/dsh/'
const CAL_NAME = 'DSH 提醒'

const escapeXml = (text) => String(text)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const multistatus = (inner) => `<?xml version="1.0" encoding="utf-8"?>
<multistatus xmlns="DAV:">${inner}</multistatus>`

const response = (href, props) => `<response><href>${href}</href><propstat><prop>${props}</prop>`
  + '<status>HTTP/1.1 200 OK</status></propstat></response>'

const etagOf = (ics) => `"${createHash('sha256').update(ics).digest('hex')}"`

function makeFakeApple(initialCalendars) {
  const store = new Map() // pathname(.ics) → ics 文本
  let calls = 0
  let callLog = [] // 每次请求的 {method, path}：断言"走的是哪个集合 / 有没有重新发现"
  // 账号下的日历集合（默认就一本专用日历；H3 用例会换成多本 / 同名两本）
  let calendars = initialCalendars ?? [{ name: CAL_NAME, href: CAL }]
  // 模拟"写到一半失败"（比如 Apple 回 503）：开着时所有 PUT 直接返错、不落盘。
  // 用来验证账本时序——远端没写成功时，本机账本不能先清掉/先记上。
  let failPutStatus = 0
  // 模拟 DELETE 失败（比如 503）：验证"完成时删除"失败时不会假装成功
  let failDeleteStatus = 0

  const fetchMock = async (input, init = {}) => {
    calls += 1
    const url = new URL(String(input))
    const path = url.pathname
    const method = String(init.method ?? 'GET').toUpperCase()
    callLog.push({ method, path })
    const reply = (status, text = '', etag = null) => ({
      status,
      headers: { get: (name) => (name === 'etag' ? etag : null) },
      text: async () => text,
    })

    if (path === '/.well-known/caldav') return reply(400)

    if (method === 'PROPFIND' && path === '/') {
      return reply(207, multistatus(response('/', '<d:current-user-principal>'
        + `<d:href>${PRINCIPAL}</d:href></d:current-user-principal>`)))
    }
    if (method === 'PROPFIND' && path === PRINCIPAL) {
      return reply(207, multistatus(response(PRINCIPAL, '<c:calendar-home-set>'
        + `<d:href>${HOME}</d:href></c:calendar-home-set>`)))
    }
    if (method === 'PROPFIND' && path === HOME) {
      const list = calendars.map((c) => response(c.href,
        `<displayname>${escapeXml(c.name)}</displayname>`
        + '<resourcetype><collection/><c:calendar/></resourcetype>'
        + "<c:supported-calendar-component-set><c:comp name='VEVENT'/></c:supported-calendar-component-set>")).join('')
      return reply(207, multistatus(list))
    }
    if (method === 'MKCALENDAR') {
      return reply(201)
    }
    if (method === 'REPORT') {
      // 只回这个集合里的事件（多日历用例靠它区分读的是哪一本）
      const collection = path.endsWith('/') ? path : `${path}/`
      const items = [...store.entries()]
        .filter(([p]) => p.startsWith(collection))
        .map(([p, ics]) => response(p, `<getetag>${etagOf(ics)}</getetag><c:calendar-data>${escapeXml(ics)}</c:calendar-data>`))
        .join('')
      return reply(207, multistatus(items))
    }
    if (method === 'GET' && path.endsWith('.ics')) {
      const ics = store.get(path)
      return ics ? reply(200, ics, etagOf(ics)) : reply(404)
    }
    if (method === 'PUT' && path.endsWith('.ics')) {
      if (failPutStatus) return reply(failPutStatus)
      if (init.headers['if-match'] !== (store.has(path) ? etagOf(store.get(path)) : null)) return reply(412)
      const ics = String(init.body ?? '')
      store.set(path, ics)
      return reply(201, '', etagOf(ics))
    }
    if (method === 'DELETE' && path.endsWith('.ics')) {
      if (failDeleteStatus) return reply(failDeleteStatus)
      if (!store.has(path)) return reply(404)
      if (init.headers['if-match'] !== etagOf(store.get(path))) return reply(412)
      const had = store.delete(path)
      return reply(had ? 204 : 404)
    }
    return reply(404)
  }

  return {
    store,
    fetchMock,
    count: () => calls,
    reset: () => { calls = 0; callLog = [] },
    /** 每次请求的 {method, path}（拷贝），用来断言没重新发现 / 写到了哪个集合 */
    log: () => callLog.slice(),
    /** 换掉账号下的日历集合（多本 / 同名两本 / 改名前后） */
    setCalendars: (list) => { calendars = list },
    /** 让接下来的 PUT 全部返回指定错误码（默认 503），模拟远端暂时写不进去 */
    failPut: (status = 503) => { failPutStatus = status },
    /** 恢复 PUT 正常 */
    allowPut: () => { failPutStatus = 0 },
    /** 让接下来的 DELETE 全部返回指定错误码（默认 503） */
    failDelete: (status = 503) => { failDeleteStatus = status },
    /** 恢复 DELETE 正常 */
    allowDelete: () => { failDeleteStatus = 0 },
  }
}

// ── 测试环境 ────────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), 'ir-srv-'))
const CONFIG_PATH = join(dir, 'dsh-icloud-remind', 'config.json')
const prevHome = process.env.DSH_HOME
process.env.DSH_HOME = dir
mkdirSync(join(dir, 'dsh-icloud-remind'), { recursive: true })
writeFileSync(CONFIG_PATH, JSON.stringify({
  apple_id: 'someone@example.com',
  app_password: 'abcd-efgh-ijkl-mnop',
  calendar: CAL_NAME,
  lead_minutes: 10,
}), 'utf8')

const fake = makeFakeApple()
const realFetch = globalThis.fetch
globalThis.fetch = fake.fetchMock

const { registerRoutes, resetClientCache } = await import('../lib/server.mjs')
const { getSkips } = await import('../lib/skips.mjs')
const { cacheFile, clearCache } = await import('../lib/cache.mjs')

test.after(() => {
  globalThis.fetch = realFetch
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  rmSync(dir, { recursive: true, force: true })
})

/**
 * 默认的"已通过会话鉴权"桩：admit 返回 {peer} 就是放行。
 * 和宿主真实实现一致（官方 admit 只会返回 {peer} 或 {rejection}）。
 * H2 之后没有 connection 的宿主会被 503 拒绝，所以业务用例都必须带上它。
 */
const authedConnection = () => ({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) })

function makeHandler(overrides = {}) {
  let handler = null
  registerRoutes({
    webServer: { register: (def) => { handler = def.handler; return () => {} } },
    effect: (fn) => fn(),
    settings: { describe: () => [], update: async () => {} },
    connection: authedConnection(),
    ...overrides,
  })
  return handler
}

// 客户端提交清单显示版本。专门的过期和缺失版本用例显式传入自己的版本。
function versionOf(uid) {
  const text = fake.store.get(CAL + uid + '.ics')
  return text ? etagOf(text) : undefined
}

function call(handler, { method = 'GET', sub = '/config', body } = {}) {
  return new Promise((resolve) => {
    const res = {
      writeHead(code) { this.code = code },
      end(payload) { resolve({ code: this.code, json: payload ? JSON.parse(payload) : null }) },
    }
    const listeners = {}
    const req = {
      method,
      url: `/api/dsh-icloud-remind${sub}`,
      headers: { host: '127.0.0.1:4481' },
      socket: { remoteAddress: '127.0.0.1' },
      on: (event, fn) => { listeners[event] = fn },
    }
    handler(req, res)
    if (body !== undefined) {
      listeners.data?.(JSON.stringify(body))
      listeners.end?.()
    }
  })
}

/** 往指定日历集合里塞一条事件，返回 uid（H3 多日历用例靠它区分日历） */
function seedIn(href, ics) {
  const uid = (/^UID:(.*)$/im.exec(ics) || [])[1].trim()
  fake.store.set(`${href}${uid}.ics`, ics)
  return uid
}

/** 往默认专用日历里塞一条事件，返回 uid */
function seed(ics) {
  return seedIn(CAL, ics)
}

/** 直接写 config.json（模拟"用户已经保存过某套绑定"的状态） */
function writeConfig(overrides = {}) {
  writeFileSync(CONFIG_PATH, JSON.stringify({
    apple_id: 'someone@example.com',
    app_password: 'abcd-efgh-ijkl-mnop',
    calendar: CAL_NAME,
    lead_minutes: 10,
    ...overrides,
  }), 'utf8')
}

const readConfigFile = () => JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))

const SKIPS_PATH = join(dir, 'dsh-icloud-remind', 'skips.json')

/** 写旧版（0.1.x）账本：裸 { uid: [stamps] }，没有 version 标记，用来测迁移 */
function writeLegacySkips(entries) {
  writeFileSync(SKIPS_PATH, JSON.stringify(entries), 'utf8')
}

const readSkipsFile = () => JSON.parse(readFileSync(SKIPS_PATH, 'utf8'))

/** 账本备份文件（skips.json.bak-<时间戳>）列表 */
const skipsBackups = () => readdirSync(join(dir, 'dsh-icloud-remind'))
  .filter((name) => name.startsWith('skips.json.bak-'))

/** 重置成"干净的默认日历 + 指定完成时行为 + 空缓存"，避免受前面用例影响 */
function resetWorld({ doneMode } = {}) {
  fake.setCalendars([{ name: CAL_NAME, href: CAL }])
  writeConfig(doneMode ? { done_mode: doneMode } : {})
  resetClientCache()
  clearCache()
}

const tomorrow8 = () => {
  const d = new Date(Date.now() + 86400_000)
  d.setHours(8, 0, 0, 0)
  return d
}

/** 本地日期往后挪 N 天（测试环境时区固定，这里只是算"下一次"用的基准） */
const plusDays = (date, n) => {
  const d = new Date(date)
  d.setDate(d.getDate() + n)
  return d
}

/** 从 ICS 里抠出 EXDATE 时间戳（先展开折行，长列表会被切成多段） */
const exdateStamps = (ics) => {
  const out = []
  for (const line of String(ics).replace(/\r\n /g, '').split('\r\n')) {
    const m = /^EXDATE[^:]*:(.*)$/i.exec(line)
    if (!m) continue
    for (const token of m[1].split(',')) out.push(token.trim())
  }
  return out.sort()
}

const findItem = async (handler, uid) => {
  const r = await call(handler, { sub: '/items' })
  assert.equal(r.json.ok, true)
  return r.json.items.find((i) => i.uid === uid)
}

// ── 用例 ────────────────────────────────────────────────────────────────
test('/items：能列出假服务器里的事件', async () => {
  const h = makeHandler()
  const start = tomorrow8()
  seed(buildEventIcs({ uid: 'u-basic', title: '一次性提醒', start, leadMinutes: 0 }))
  const r = await call(h, { sub: '/items' })
  assert.equal(r.json.ok, true)
  const hit = r.json.items.find((i) => i.title === '一次性提醒')
  assert.ok(hit)
  assert.equal(hit.state, 'todo')
  assert.equal(hit.repeat, false)
})

test('/items：重复提醒显示"下一次"而不是开始那次', async () => {
  const h = makeHandler()
  const start = new Date(Date.now() - 3 * 86400_000)
  start.setHours(7, 30, 0, 0)
  seed(buildEventIcs({
    uid: 'u-rep', title: '每天提醒', start, leadMinutes: 0, rrule: 'FREQ=DAILY;COUNT=5',
  }))
  const r = await call(h, { sub: '/items' })
  const hit = r.json.items.find((i) => i.title === '每天提醒')
  assert.ok(hit, '主事件开始在过去，也不能消失')
  assert.equal(hit.repeat, true)
  assert.equal(hit.state, 'todo')
  // 下一次应该比现在晚
  assert.ok(new Date(hit.whenIso).getTime() > Date.now())
})

test('三态：跳过 → 完成 → 恢复，状态与 EXDATE 都对', async () => {
  const h = makeHandler()
  const start = tomorrow8()
  const uid = seed(buildEventIcs({
    uid: 'u-cycle', title: '三态', start, leadMinutes: 0, rrule: 'FREQ=DAILY;COUNT=5',
  }))

  let items = (await call(h, { sub: '/items' })).json.items
  const first = items.find((i) => i.uid === uid)
  assert.equal(first.state, 'todo')
  const firstWhen = first.whenIso

  // 跳过这一次
  const skip = await call(h, { method: 'POST', sub: '/skip', body: { uid, etag: versionOf(uid) } })
  assert.equal(skip.json.ok, true)
  items = (await call(h, { sub: '/items' })).json.items
  const skipped = items.find((i) => i.uid === uid)
  assert.equal(skipped.state, 'skipped')
  assert.notEqual(skipped.whenIso, firstWhen, '跳过后下一次应该往后推')
  // 假服务器里真的写进了 EXDATE
  assert.match(fake.store.get(`${CAL}${uid}.ics`), /^EXDATE:/m)

  // 整系列完成
  await call(h, { method: 'POST', sub: '/complete', body: { uid, done: true, confirmed: true, etag: versionOf(uid) } })
  items = (await call(h, { sub: '/items' })).json.items
  assert.equal(items.find((i) => i.uid === uid).state, 'done')

  // 恢复：取消完成 + 撤销跳过
  fake.reset()
  const reset = await call(h, { method: 'POST', sub: '/reset', body: { uid, etag: versionOf(uid) } })
  assert.equal(reset.json.ok, true)
  assert.equal(fake.log().filter(({ method }) => method === 'PUT').length, 1, '恢复与撤销跳过应在同一次 PUT 完成')
  items = (await call(h, { sub: '/items' })).json.items
  const back = items.find((i) => i.uid === uid)
  assert.equal(back.state, 'todo')
  assert.equal(back.whenIso, firstWhen, '恢复后应该回到原来那次')
  const ics = fake.store.get(`${CAL}${uid}.ics`)
  assert.ok(!/^EXDATE:/m.test(ics), '跳过加的 EXDATE 应该被删掉')
})

test('/skip：假日 EXDATE 存在时跳的是清单那条（不是被排除那天），账本只记新加那条', async () => {
  const h = makeHandler()
  const holiday = tomorrow8() // 假日预置：这一天本来就被 EXDATE 排掉了，清单不会显示它
  const actualNext = plusDays(holiday, 1) // 清单实际显示的下一次
  const uid = seed(buildEventIcs({
    uid: 'u-holiday-skip',
    title: '节假日跳过',
    start: holiday,
    leadMinutes: 0,
    rrule: 'FREQ=DAILY;COUNT=10',
    exdates: [holiday],
  }))

  // 清单：下一次 = 假日之后那天（三态还是 todo）
  const before = await findItem(h, uid)
  assert.equal(before.state, 'todo')
  assert.equal(before.whenLocal, formatLocal(actualNext))

  const r = await call(h, { method: 'POST', sub: '/skip', body: { uid, etag: versionOf(uid) } })
  assert.equal(r.json.ok, true)
  assert.equal(r.json.skipped, formatLocal(actualNext), '回报的"已跳过"必须是清单显示的那天')

  // 写进 EXDATE 的 = 实际下一次（不是被排除的假日那天）
  assert.deepEqual(
    exdateStamps(fake.store.get(`${CAL}${uid}.ics`)),
    [icsStamp(holiday), icsStamp(actualNext)].sort(),
  )
  // 账本只登记本次真正新加的那条：假日预置的 EXDATE 不能记成"用户跳过"
  assert.deepEqual(getSkips(uid), [icsStamp(actualNext)])

  // 三态：已跳过；下一次再往后推一天
  const after = await findItem(h, uid)
  assert.equal(after.state, 'skipped')
  assert.equal(after.skippedAt, formatLocal(actualNext))
  assert.equal(after.whenLocal, formatLocal(plusDays(holiday, 2)))
})

test('/reset：只撤销用户跳过，假日预置的 EXDATE 保留', async () => {
  const h = makeHandler()
  const holiday = tomorrow8()
  const skippedDay = plusDays(holiday, 1)
  const uid = seed(buildEventIcs({
    uid: 'u-holiday-reset',
    title: '假日不误删',
    start: holiday,
    leadMinutes: 0,
    rrule: 'FREQ=DAILY;COUNT=10',
    exdates: [holiday],
  }))

  assert.equal((await call(h, { method: 'POST', sub: '/skip', body: { uid, etag: versionOf(uid) } })).json.ok, true)
  assert.deepEqual(getSkips(uid), [icsStamp(skippedDay)], '跳过只记实际下一次')

  const reset = await call(h, { method: 'POST', sub: '/reset', body: { uid, etag: versionOf(uid) } })
  assert.equal(reset.json.ok, true)
  // 只删账本记过的那条；假日预置的 EXDATE 一字不动
  assert.deepEqual(exdateStamps(fake.store.get(`${CAL}${uid}.ics`)), [icsStamp(holiday)], '假日 EXDATE 必须保留')
  assert.deepEqual(getSkips(uid), [], '恢复后账本清空')
  const back = await findItem(h, uid)
  assert.equal(back.state, 'todo')
  assert.equal(back.whenLocal, formatLocal(skippedDay), '恢复后下一次回到被跳过那天')
})

test('/reset：PUT 503 时账本保留、返回失败；重试成功后才清账本', async () => {
  const h = makeHandler()
  const first = tomorrow8()
  const stamp = icsStamp(first)
  const uid = seed(buildEventIcs({
    uid: 'u-503-reset', title: '503 重试恢复', start: first, leadMinutes: 0, rrule: 'FREQ=DAILY;COUNT=5',
  }))
  assert.equal((await call(h, { method: 'POST', sub: '/skip', body: { uid, etag: versionOf(uid) } })).json.ok, true)
  assert.deepEqual(getSkips(uid), [stamp])

  fake.failPut(503)
  try {
    const bad = await call(h, { method: 'POST', sub: '/reset', body: { uid, etag: versionOf(uid) } })
    assert.equal(bad.json.ok, false, '远端没写成功就不能报成功')
    assert.match(bad.json.reason, /503/)
  } finally {
    fake.allowPut()
  }
  // 失败后：账本还在（重试才有依据），服务器上的 EXDATE 也还在
  assert.deepEqual(getSkips(uid), [stamp], 'PUT 失败时账本不能丢')
  assert.deepEqual(exdateStamps(fake.store.get(`${CAL}${uid}.ics`)), [stamp], '远端没成功就不该变')
  assert.equal((await findItem(h, uid)).state, 'skipped')

  // 重试：这次远端成功，才清账本
  const ok = await call(h, { method: 'POST', sub: '/reset', body: { uid, etag: versionOf(uid) } })
  assert.equal(ok.json.ok, true)
  assert.deepEqual(exdateStamps(fake.store.get(`${CAL}${uid}.ics`)), [])
  assert.deepEqual(getSkips(uid), [], '远端确认成功后才清账本')
  assert.equal((await findItem(h, uid)).state, 'todo')
})

test('/skip：PUT 503 时不先记账、返回失败；重试成功才写账本', async () => {
  const h = makeHandler()
  const start = tomorrow8()
  const uid = seed(buildEventIcs({
    uid: 'u-503-skip', title: '503 重试跳过', start, leadMinutes: 0, rrule: 'FREQ=DAILY;COUNT=5',
  }))

  fake.failPut(503)
  try {
    const bad = await call(h, { method: 'POST', sub: '/skip', body: { uid, etag: versionOf(uid) } })
    assert.equal(bad.json.ok, false)
  } finally {
    fake.allowPut()
  }
  assert.deepEqual(getSkips(uid), [], '远端没写成，账本不能先记')
  assert.deepEqual(exdateStamps(fake.store.get(`${CAL}${uid}.ics`)), [])
  assert.equal((await findItem(h, uid)).state, 'todo')

  const retry = await call(h, { method: 'POST', sub: '/skip', body: { uid, etag: versionOf(uid) } })
  assert.equal(retry.json.ok, true)
  assert.deepEqual(getSkips(uid), [icsStamp(start)])
  assert.equal((await findItem(h, uid)).state, 'skipped')
})

test('/skip：一次性事件拒绝跳过（没有"这一次"的概念）', async () => {
  const h = makeHandler()
  const uid = seed(buildEventIcs({ uid: 'u-once', title: '一次性', start: tomorrow8() }))
  const r = await call(h, { method: 'POST', sub: '/skip', body: { uid, etag: versionOf(uid) } })
  assert.equal(r.json.ok, false)
  assert.match(r.json.reason, /不是重复/)
})

test('/delete：批量删除能删掉', async () => {
  const h = makeHandler()
  const uid = seed(buildEventIcs({ uid: 'u-del', title: '待删', start: tomorrow8() }))
  const r = await call(h, { method: 'POST', sub: '/delete', body: { uids: [uid], confirmed: true, versions: { [uid]: versionOf(uid) } } })
  assert.equal(r.json.ok, true)
  assert.equal(r.json.deleted, 1)
  assert.equal(fake.store.has(`${CAL}${uid}.ics`), false)
})

test('/delete：清单打开后事件被别处改过 → 不删、明确提示刷新', async () => {
  const h = makeHandler()
  const uid = seed(buildEventIcs({ uid: 'u-del-stale', title: '冲突保护', start: tomorrow8() }))
  // 面板打开时拿到的版本
  const items = await call(h, { sub: '/items' })
  const before = items.json.items.find((item) => item.uid === uid)
  assert.ok(before?.etag, '清单要带 etag')
  // 模拟 iPhone 改时间：同一资源内容变了 → etag 变
  const ics = fake.store.get(`${CAL}${uid}.ics`)
  fake.store.set(`${CAL}${uid}.ics`, ics.replace('SUMMARY:冲突保护', 'SUMMARY:冲突保护（iPhone 改）'))
  // 面板拿旧版本确认删除
  const r = await call(h, { method: 'POST', sub: '/delete', body: { uids: [uid], confirmed: true, versions: { [uid]: before.etag } } })
  assert.equal(r.json.ok, false)
  assert.equal(r.json.deleted, 0)
  assert.match(String(r.json.reason), /改过|刷新/, `要明确告诉用户没有删，收到：${r.json.reason}`)
  assert.ok(fake.store.has(`${CAL}${uid}.ics`), '冲突时事件必须保留')
})

test('/workdays：模板可取、合法表可导入、坏表拒绝', async () => {
  const h = makeHandler()
  const tpl = await call(h, { sub: '/workdays/template' })
  assert.ok(tpl.json.csv.includes('date,type,note'))

  const good = await call(h, {
    method: 'POST',
    sub: '/workdays',
    body: { csv: 'date,type,note\r\n2026-10-01,off,国庆\r\n2026-10-11,work,调休\r\n' },
  })
  assert.equal(good.json.ok, true)
  assert.equal(good.json.count, 2)

  const list = await call(h, { sub: '/workdays' })
  assert.equal(list.json.count, 2)
  assert.deepEqual(list.json.work, ['2026-10-11'])
  assert.deepEqual(list.json.off, ['2026-10-01'])

  const bad = await call(h, { method: 'POST', sub: '/workdays', body: { csv: '2026/10/01,off\n' } })
  assert.equal(bad.json.ok, false)
  assert.ok(bad.json.errors.length >= 1)
})

test('/workdays：返回口径与内置表信息', async () => {
  const h = makeHandler()
  const r = await call(h, { sub: '/workdays' })
  assert.equal(r.json.ok, true)
  assert.ok(['cn', 'plain', 'custom'].includes(r.json.mode))
  // 内置表按年份合并后，接口要给出覆盖范围（设置页据此显示"覆盖到 2027-12-31"）
  assert.deepEqual(r.json.builtin.years, [2026, 2027])
  assert.equal(r.json.builtin.validFrom, '2026-01-01')
  assert.equal(r.json.builtin.validThrough, '2027-12-31')
  assert.equal(r.json.builtin.complete, true)
  assert.deepEqual(r.json.builtin.gaps, [])
  assert.match(r.json.builtin.label, /2026-01-01 ~ 2027-12-31/)
  assert.ok(r.json.builtin.count > 0, '内置表不该是空的')
  assert.ok(r.json.builtin.daysOff > 0 && r.json.builtin.workdays > 0, '放假/调休统计都要有')
})

test('/config：workday_mode 只接受三个值', async () => {
  const h = makeHandler()
  const good = await call(h, { method: 'POST', sub: '/config', body: { workday_mode: 'plain' } })
  assert.equal(good.json.ok, true)
  assert.equal(good.json.config.workday_mode, 'plain')

  const bad = await call(h, { method: 'POST', sub: '/config', body: { workday_mode: 'xx' } })
  assert.equal(bad.code, 400)
  assert.equal(bad.json.ok, false)
})

test('/skip：uid 不合法直接拒（路径防护）', async () => {
  const h = makeHandler()
  const r = await call(h, { method: 'POST', sub: '/skip', body: { uid: '../../x' } })
  assert.equal(r.json.ok, false)
  assert.match(r.json.reason, /不合法/)
})

// ── 宿主会话鉴权（connection.admit）─────────────────────────────────────
test('鉴权：connection 拒绝时，路由返回 401 且不读配置', async () => {
  const h = makeHandler({ connection: { admit: () => ({ rejection: 401 }) } })
  const r = await call(h, { sub: '/config' })
  assert.equal(r.code, 401)
  assert.equal(r.json.ok, false)
  assert.equal(r.json.error, 'unauthorized')
  assert.equal(r.json.config, undefined, '未鉴权时不能回配置')
})

test('鉴权：不可信 Host/Origin 被 connection 判 403 时返回 403', async () => {
  const h = makeHandler({ connection: { admit: () => ({ rejection: 403 }) } })
  const r = await call(h, { sub: '/items' })
  assert.equal(r.code, 403)
  assert.equal(r.json.error, 'forbidden')
})

test('鉴权：connection 放行（有 peer）时正常响应', async () => {
  const h = makeHandler({ connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) } })
  const r = await call(h, { sub: '/config' })
  assert.equal(r.code, 200)
  assert.equal(r.json.ok, true)
})

test('鉴权：connection 挂到 ctx.get("connection") 上时同样生效', async () => {
  const h = makeHandler({
    connection: null,
    get: (name) => (name === 'connection' ? authedConnection() : null),
  })
  const r = await call(h, { sub: '/config' })
  assert.equal(r.code, 200)
  assert.equal(r.json.ok, true)
})

// ── H2：鉴权不可用 = 失败关闭（不读配置、不写盘、不发 CalDAV 请求）──────

test('鉴权：旧宿主没有 connection 服务时：本机合法回环请求也失败关闭（503）', async () => {
  const h = makeHandler({ connection: null })
  // 以前这里会退回"回环 + Host 校验"——外域 Host 被 403，但本机无凭据请求 200。
  // H2 之后本机合法回环请求也必须拒绝：回环只能限制来源，不能确认会话身份。
  const r = await call(h, { sub: '/config' })
  assert.equal(r.code, 503)
  assert.equal(r.json.ok, false)
  assert.equal(r.json.error, 'auth_unavailable')
})

test('鉴权：无 connection 时所有请求 503 auth_unavailable，且零网络/零写盘', async () => {
  const h = makeHandler({ connection: null })

  // ① 合法回环 GET /config：503，读不到配置
  const read = await call(h, { sub: '/config' })
  assert.equal(read.code, 503)
  assert.equal(read.json.ok, false)
  assert.equal(read.json.error, 'auth_unavailable')
  assert.match(read.json.hint, /升级/, '要告诉用户升级 DSH')
  assert.equal(read.json.apple_id, undefined, '未鉴权时不能回配置')

  // ② 审查实测"能改配置"那条：合法回环 POST /config 必须 503 且不写盘
  const beforeConfig = readFileSync(CONFIG_PATH, 'utf8')
  const write = await call(h, { method: 'POST', sub: '/config', body: { lead_minutes: 25 } })
  assert.equal(write.code, 503)
  assert.equal(write.json.error, 'auth_unavailable')
  assert.equal(readFileSync(CONFIG_PATH, 'utf8'), beforeConfig, '鉴权不可用时不能写配置')
  assert.equal(JSON.parse(beforeConfig).lead_minutes, 10)

  // ③ 审查实测"能真删事件"那条：POST /delete 必须 503、零网络、事件还在
  const uid = seed(buildEventIcs({ uid: 'u-noauth-del', title: '不该被删', start: tomorrow8() }))
  fake.reset()
  const del = await call(h, { method: 'POST', sub: '/delete', body: { uids: [uid], confirmed: true, versions: { [uid]: versionOf(uid) } } })
  assert.equal(del.code, 503)
  assert.equal(del.json.error, 'auth_unavailable')
  assert.equal(fake.count(), 0, '鉴权不可用时不能发任何 CalDAV 请求')
  assert.ok(fake.store.has(`${CAL}${uid}.ics`), '不能真的删事件')

  // ④ 不是只挡了 /config：所有路径都拒绝
  for (const sub of ['/items', '/workdays/template', '/test', '/diagnostics', '/不存在的路径']) {
    const r = await call(h, { sub })
    assert.equal(r.code, 503, `${sub} 也要拒绝`)
    assert.equal(r.json.error, 'auth_unavailable')
  }
  assert.equal(fake.count(), 0, '全程零网络')
})

test('鉴权：取 connection 抛异常时失败关闭（ctx.get 抛错）', async () => {
  const h = makeHandler({ connection: null, get: () => { throw new Error('connection 服务炸了') } })
  const r = await call(h, { sub: '/config' })
  assert.equal(r.code, 503)
  assert.equal(r.json.ok, false)
  assert.equal(r.json.error, 'auth_unavailable')
})

test('鉴权：读取 ctx.connection 本身抛异常也失败关闭', async () => {
  let handler = null
  const ctx = {
    webServer: { register: (def) => { handler = def.handler; return () => {} } },
    effect: (fn) => fn(),
  }
  Object.defineProperty(ctx, 'connection', { get() { throw new Error('boom') } })
  assert.doesNotThrow(() => registerRoutes(ctx))
  const r = await call(handler, { sub: '/config' })
  assert.equal(r.code, 503)
  assert.equal(r.json.error, 'auth_unavailable')
})

test('鉴权：admit 调用抛异常时失败关闭（不猜成放行）', async () => {
  const h = makeHandler({ connection: { admit: () => { throw new Error('admit boom') } } })
  const r = await call(h, { sub: '/config' })
  assert.equal(r.code, 503)
  assert.equal(r.json.error, 'auth_unavailable')
})

test('鉴权：admit 既不放行也不拒绝时失败关闭（状态不明不猜）', async () => {
  const h = makeHandler({ connection: { admit: () => ({}) } })
  const r = await call(h, { sub: '/config' })
  assert.equal(r.code, 503)
  assert.equal(r.json.error, 'auth_unavailable')
})

test('headless：没有 webServer 时 registerRoutes 直接返回（不崩、不挂路由）', () => {
  assert.doesNotThrow(() => registerRoutes(undefined))
  assert.doesNotThrow(() => registerRoutes({}))
  assert.doesNotThrow(() => registerRoutes({ tools: { register: () => () => {} }, effect: (fn) => fn() }))
  // 有 effect 但没有 webServer.register：同样不注册（工具照常，只是没有设置页接口）
  assert.doesNotThrow(() => registerRoutes({ webServer: {}, effect: (fn) => fn(), connection: authedConnection() }))
})

// ── 诊断 / 日志接口 ─────────────────────────────────────────────────────
test('/log：返回环境摘要，且不含密码', async () => {
  const h = makeHandler()
  const r = await call(h, { sub: '/log' })
  assert.equal(r.json.ok, true)
  assert.ok(String(r.json.env).includes('插件版本'))
  const text = JSON.stringify(r.json)
  assert.ok(!text.includes('abcd-efgh'), '日志里不能出现密码')
})

test('/diagnostics：错误累计到 3 次后提醒，清零后恢复', async () => {
  const { logError, resetErrors } = await import('../lib/log.mjs')
  resetErrors()
  logError('测试错误一')
  logError('测试错误二')
  let r = await call(makeHandler(), { sub: '/diagnostics' })
  assert.equal(r.json.alert, false)
  logError('测试错误三')
  r = await call(makeHandler(), { sub: '/diagnostics' })
  assert.equal(r.json.alert, true)
  assert.equal(r.json.errorCount, 3)

  // 点"清零"
  await call(makeHandler(), { method: 'POST', sub: '/diagnostics', body: {} })
  r = await call(makeHandler(), { sub: '/diagnostics' })
  assert.equal(r.json.alert, false)
  assert.equal(r.json.errorCount, 0)
})

test('磁盘缓存：模拟重启后第一次打开不再走三次发现', async () => {
  const { clearCache } = await import('../lib/cache.mjs')
  clearCache()
  resetClientCache()

  fake.reset()
  const cold = await call(makeHandler(), { sub: '/items' })
  const coldCalls = fake.count()
  assert.equal(cold.json.ok, true)
  assert.ok(coldCalls >= 5, `冷启动应有多次发现请求，实际 ${coldCalls} 次`)

  // 模拟 DSH 重启：内存缓存清空，磁盘缓存还在
  resetClientCache()
  fake.reset()
  const warm = await call(makeHandler(), { sub: '/items' })
  const warmCalls = fake.count()
  assert.equal(warm.json.ok, true)
  assert.ok(warmCalls < coldCalls, `热启动请求数应更少：${warmCalls} vs ${coldCalls}`)
  assert.ok(warmCalls <= 2, `走磁盘缓存时应当只剩 REPORT，实际 ${warmCalls} 次`)
})

// ── H3：切换目标日历后必须清旧绑定并重新绑定 ─────────────────────────────
const CAL_A = CAL // '/123/calendars/dsh/'
const CAL_A_NAME = CAL_NAME // 'DSH 提醒'
const CAL_B = '/123/calendars/dsh-new/'
const CAL_B_NAME = '新专用'
const CAL_DUP1 = '/123/calendars/dup-one/'
const CAL_DUP2 = '/123/calendars/dup-two/'
const CAL_DUP_NAME = '同名日历'

/** 发现结果里的 calendar.href 是绝对地址（相对路径按第一入口补全），配置里存的也是它 */
const absHref = (pathname) => `https://caldav.icloud.com.cn${pathname}`

/** 把假账号恢复成一套干净的日历世界：指定日历列表 + 一份已绑定的配置，并清掉所有缓存 */
function resetCalendarWorld({ calendars, config = {} } = {}) {
  fake.setCalendars(calendars ?? [{ name: CAL_A_NAME, href: CAL_A }])
  writeConfig({ calendar: CAL_A_NAME, calendar_href: absHref(CAL_A), ...config })
  resetClientCache()
  clearCache()
}

test('冷启动同时打开设置和侧栏，只请求一次日历发现', async () => {
  resetWorld()
  fake.reset()
  const h = makeHandler()
  const responses = await Promise.all([call(h, { sub: '/summary' }), call(h, { sub: '/items' })])
  assert.ok(responses.every((r) => r.json.ok))
  assert.equal(fake.log().filter(({ method }) => method === 'PROPFIND').length, 3)
  assert.equal(fake.log().filter(({ method }) => method === 'REPORT').length, 2)
  assert.equal(fake.count(), 6)
})

test('H3：A→B 切换后 /items 和 PUT 都走 B 集合，config 绑定更新为 B', async () => {
  const h = makeHandler()
  resetCalendarWorld({ calendars: [{ name: CAL_A_NAME, href: CAL_A }, { name: CAL_B_NAME, href: CAL_B }] })

  const start = tomorrow8()
  const ics = buildEventIcs({
    uid: 'u-switch-b', title: '切换后写到新日历', start, leadMinutes: 0, rrule: 'FREQ=DAILY;COUNT=5',
  })
  seedIn(CAL_A, ics) // 旧日历里也放一条同 uid 的（写错集合时会被发现）
  seedIn(CAL_B, ics)

  // 保存新日历名：旧绑定必须立刻清掉，不能继续指向 A
  const saved = await call(h, { method: 'POST', sub: '/config', body: { calendar: CAL_B_NAME } })
  assert.equal(saved.json.ok, true)
  assert.equal(saved.json.config.calendar, CAL_B_NAME)
  assert.equal(readConfigFile().calendar, CAL_B_NAME)
  assert.equal(readConfigFile().calendar_href, '', '切换日历名后必须清掉旧 calendar_href')

  // 读：只去 B，且重新唯一匹配后把 B 的 href 写回配置
  fake.reset()
  const items = await call(h, { sub: '/items' })
  assert.equal(items.json.ok, true)
  assert.equal(items.json.calendar, CAL_B_NAME)
  assert.ok(items.json.items.some((i) => i.uid === 'u-switch-b'), '要能从 B 读到事件')
  assert.ok(fake.log().some((c) => c.method === 'REPORT' && c.path.startsWith(CAL_B)), 'REPORT 要走 B')
  assert.ok(!fake.log().some((c) => c.method === 'REPORT' && c.path.startsWith(CAL_A)), '不能再去读 A')
  assert.equal(readConfigFile().calendar_href, absHref(CAL_B), '重新匹配后要写回新绑定')

  // 写：跳过 = 给 B 的事件加 EXDATE（PUT 必须落到 B 集合）
  fake.reset()
  const skip = await call(h, { method: 'POST', sub: '/skip', body: { uid: 'u-switch-b', etag: etagOf(ics) } })
  assert.equal(skip.json.ok, true)
  assert.ok(fake.log().some((c) => c.method === 'PUT' && c.path.startsWith(CAL_B)), 'PUT 要打到 B 集合')
  assert.match(fake.store.get(`${CAL_B}u-switch-b.ics`), /^EXDATE:/m)
  assert.ok(!/^EXDATE:/m.test(fake.store.get(`${CAL_A}u-switch-b.ics`)), '绝不能写到旧日历 A')
})

test('先发的旧日历发现晚返回时，保留新日历绑定并拒绝旧写入', async () => {
  resetCalendarWorld({ calendars: [{ name: CAL_A_NAME, href: CAL_A }, { name: CAL_B_NAME, href: CAL_B }],
    config: { calendar_href: '' } })
  const h = makeHandler()
  const uid = seed(buildEventIcs({ uid: 'u-inflight', title: '旧目标', start: tomorrow8(), rrule: 'FREQ=DAILY;COUNT=4' }))
  const started = Promise.withResolvers()
  const proceed = Promise.withResolvers()
  let delayed = false
  globalThis.fetch = async (input, init) => {
    if (!delayed && init.method === 'PROPFIND' && new URL(String(input)).pathname === HOME) {
      delayed = true
      started.resolve()
      await proceed.promise
    }
    return fake.fetchMock(input, init)
  }
  fake.reset()
  const pending = call(h, { method: 'POST', sub: '/skip', body: { uid, etag: etagOf(fake.store.get(CAL_A + uid + '.ics')) } })
  try {
    await started.promise
    assert.equal((await call(h, { method: 'POST', sub: '/config', body: { calendar: CAL_B_NAME } })).json.ok, true)
    assert.equal((await call(h, { sub: '/items' })).json.calendar, CAL_B_NAME)
  } finally {
    proceed.resolve()
    globalThis.fetch = fake.fetchMock
  }
  const stale = await pending
  assert.equal(stale.json.ok, false)
  assert.match(stale.json.reason, /日历.*变更/)
  assert.equal(readConfigFile().calendar_href, absHref(CAL_B))
  assert.ok(!fake.log().some(({ method }) => method === 'PUT'))
})

test('旧操作已经读到事件且尚未写入时切换日历，仍会拒绝 PUT', async () => {
  resetCalendarWorld({ calendars: [{ name: CAL_A_NAME, href: CAL_A }, { name: CAL_B_NAME, href: CAL_B }] })
  const h = makeHandler()
  const uid = seed(buildEventIcs({ uid: 'u-inflight-get', title: '读后切换', start: tomorrow8(), rrule: 'FREQ=DAILY;COUNT=4' }))
  const started = Promise.withResolvers()
  const proceed = Promise.withResolvers()
  globalThis.fetch = async (input, init) => {
    const result = await fake.fetchMock(input, init)
    if (init.method === 'GET' && new URL(String(input)).pathname === `${CAL_A}${uid}.ics`) {
      started.resolve()
      await proceed.promise
    }
    return result
  }
  fake.reset()
  const pending = call(h, { method: 'POST', sub: '/skip', body: { uid, etag: etagOf(fake.store.get(CAL_A + uid + '.ics')) } })
  try {
    await started.promise
    assert.equal((await call(h, { method: 'POST', sub: '/config', body: { calendar: CAL_B_NAME } })).json.ok, true)
  } finally {
    proceed.resolve()
    globalThis.fetch = fake.fetchMock
  }
  const stale = await pending
  assert.equal(stale.json.ok, false)
  assert.match(stale.json.reason, /日历.*变更/)
  assert.ok(!fake.log().some(({ method }) => method === 'PUT'))
})

test('绑定丢失时暂停使用，避免自动改绑到唯一同名的另一个日历', async () => {
  resetCalendarWorld({ calendars: [{ name: CAL_A_NAME, href: CAL_B }] })
  const result = await call(makeHandler(), { sub: '/items' })
  assert.equal(result.json.ok, false)
  assert.match(result.json.reason, /绑定.*找不到/)
  assert.equal(readConfigFile().calendar_href, absHref(CAL_A))
})

test('跳过核对清单上的版本和时刻，任何一个过期都不会写入', async () => {
  resetWorld()
  const h = makeHandler()
  const original = buildEventIcs({ uid: 'u-stale-skip', title: '旧清单', start: tomorrow8(), rrule: 'FREQ=DAILY;COUNT=4' })
  const uid = seed(original)
  const shown = await findItem(h, uid)
  const otherDay = plusDays(new Date(shown.whenIso), 1).toISOString()
  fake.reset()
  const olderDate = await call(h, { method: 'POST', sub: '/skip', body: { uid, etag: shown.etag, whenIso: otherDay } })
  assert.equal(olderDate.json.status, 412)
  fake.store.set(`${CAL}${uid}.ics`, original.replace('SUMMARY:旧清单', 'SUMMARY:手机已改'))
  const olderVersion = await call(h, { method: 'POST', sub: '/skip', body: { uid, etag: shown.etag, whenIso: shown.whenIso } })
  assert.equal(olderVersion.json.status, 412)
  assert.ok(!fake.log().some(({ method }) => method === 'PUT'))
  assert.deepEqual(getSkips(uid), [])
})

test('H3：A→B→A 切回来，读写都回到 A', async () => {
  const h = makeHandler()
  resetCalendarWorld({ calendars: [{ name: CAL_A_NAME, href: CAL_A }, { name: CAL_B_NAME, href: CAL_B }] })
  seedIn(CAL_A, buildEventIcs({ uid: 'u-back-a', title: 'A 日历事件', start: tomorrow8(), leadMinutes: 0 }))

  // A → B
  assert.equal((await call(h, { method: 'POST', sub: '/config', body: { calendar: CAL_B_NAME } })).json.ok, true)
  let r = await call(h, { sub: '/items' })
  assert.equal(r.json.calendar, CAL_B_NAME)
  assert.equal(readConfigFile().calendar_href, absHref(CAL_B))

  // B → A
  assert.equal((await call(h, { method: 'POST', sub: '/config', body: { calendar: CAL_A_NAME } })).json.ok, true)
  assert.equal(readConfigFile().calendar_href, '', '切回 A 时也要先清掉 B 的绑定')

  fake.reset()
  r = await call(h, { sub: '/items' })
  assert.equal(r.json.ok, true)
  assert.equal(r.json.calendar, CAL_A_NAME)
  assert.ok(r.json.items.some((i) => i.uid === 'u-back-a'), '回到 A 后要能读到 A 的事件')
  assert.equal(readConfigFile().calendar_href, absHref(CAL_A), '绑定回到 A 的集合地址')
  assert.ok(fake.log().some((c) => c.method === 'REPORT' && c.path.startsWith(CAL_A)))
})

test('H3：只改提前量时保留 calendar_href，也不重新做发现', async () => {
  const h = makeHandler()
  resetCalendarWorld()
  await call(h, { sub: '/items' }) // 先正常用一次，让磁盘发现缓存就绪
  const hrefBefore = readConfigFile().calendar_href
  assert.equal(hrefBefore, absHref(CAL_A))

  fake.reset()
  const saved = await call(h, { method: 'POST', sub: '/config', body: { lead_minutes: 25 } })
  assert.equal(saved.json.ok, true)
  assert.equal(readConfigFile().calendar_href, hrefBefore, '只改提前量不能动绑定')
  assert.equal(fake.count(), 0, '保存配置不该联网')

  fake.reset()
  const items = await call(h, { sub: '/items' })
  assert.equal(items.json.ok, true)
  assert.equal(items.json.calendar, CAL_A_NAME)
  assert.equal(fake.log().filter((c) => c.method === 'PROPFIND').length, 0, '不该重新做发现')
  assert.equal(readConfigFile().calendar_href, hrefBefore)
})

test('H3：改 Apple ID 时清旧绑定和发现缓存，重新匹配', async () => {
  const h = makeHandler()
  resetCalendarWorld()
  await call(h, { sub: '/items' })
  assert.ok(existsSync(cacheFile()), '前置：发现缓存已落盘')

  const before = readConfigFile()
  const incomplete = await call(h, { method: 'POST', sub: '/config', body: { apple_id: 'another@example.com' } })
  assert.equal(incomplete.code, 400, '不能借用旧账户的密码')
  assert.deepEqual(readConfigFile(), before)
  assert.ok(existsSync(cacheFile()))
  const saved = await call(h, { method: 'POST', sub: '/config', body: { apple_id: 'another@example.com', app_password: 'NEW-TEST-PASSWORD' } })
  assert.equal(saved.json.ok, true)
  assert.equal(readConfigFile().apple_id, 'another@example.com')
  assert.equal(readConfigFile().calendar_href, '', '换账号后旧集合绑定必须清掉')
  assert.equal(existsSync(cacheFile()), false, '磁盘发现缓存也要清掉')

  fake.reset()
  const items = await call(h, { sub: '/items' })
  assert.equal(items.json.ok, true)
  assert.equal(items.json.calendar, CAL_A_NAME)
  assert.ok(fake.log().some((c) => c.method === 'PROPFIND'), '换账号要重新发现')
  assert.equal(readConfigFile().calendar_href, absHref(CAL_A), '重新唯一匹配后写回绑定')
})

test('H3：切成同名两本时返回歧义候选，不猜也不写', async () => {
  const h = makeHandler()
  resetCalendarWorld({
    calendars: [
      { name: CAL_A_NAME, href: CAL_A },
      { name: CAL_DUP_NAME, href: CAL_DUP1 },
      { name: CAL_DUP_NAME, href: CAL_DUP2 },
    ],
  })

  const saved = await call(h, { method: 'POST', sub: '/config', body: { calendar: CAL_DUP_NAME } })
  assert.equal(saved.json.ok, true)
  assert.equal(readConfigFile().calendar_href, '')

  fake.reset()
  const r = await call(h, { sub: '/items' })
  assert.equal(r.json.ok, false)
  assert.equal(r.json.ambiguous, true)
  assert.equal(r.json.candidates.length, 2)
  assert.deepEqual(
    r.json.candidates.map((c) => c.href).sort(),
    [absHref(CAL_DUP1), absHref(CAL_DUP2)].sort(),
    '两本都要作为候选列出来，不能只报一本',
  )
  assert.equal(readConfigFile().calendar_href, '', '歧义时不能悄悄绑到任何一本')
  assert.equal(fake.log().filter((c) => c.method === 'PUT').length, 0, '歧义时不能写事件')
})

test('H3：换成不存在的日历名时不回退旧日历（读写都不落旧集合）', async () => {
  const h = makeHandler()
  resetCalendarWorld({ calendars: [{ name: CAL_A_NAME, href: CAL_A }] })
  await call(h, { sub: '/items' }) // 先正常绑定 A

  const saved = await call(h, { method: 'POST', sub: '/config', body: { calendar: '不存在的日历' } })
  assert.equal(saved.json.ok, true)
  assert.equal(readConfigFile().calendar_href, '')

  fake.reset()
  const items = await call(h, { sub: '/items' })
  assert.equal(items.json.ok, true)
  assert.equal(items.json.exists, false, '找不到就报不存在，绝不能回退旧日历')
  assert.equal(fake.log().filter((c) => c.method === 'REPORT').length, 0, '不能去读旧集合')

  const skip = await call(h, { method: 'POST', sub: '/skip', body: { uid: 'whatever' } })
  assert.equal(skip.json.ok, false)
  assert.equal(fake.log().filter((c) => c.method === 'PUT').length, 0, '不能往旧日历写')
})

test('/items：规则超出支持子集时标记 unsupported，且跳过被明确拒绝', async () => {
  // 前面的 H3 用例改过日历名/绑定，这里先恢复成默认专用日历，保证独立可跑
  writeFileSync(join(dir, 'dsh-icloud-remind', 'config.json'), JSON.stringify({
    apple_id: 'someone@example.com',
    app_password: 'abcd-efgh-ijkl-mnop',
    calendar: CAL_NAME,
    lead_minutes: 10,
  }), 'utf8')
  const h = makeHandler()
  const start = tomorrow8()
  const uid = seed(buildEventIcs({
    uid: 'u-unsupported',
    title: '每月最后一个工作日',
    start,
    // BYSETPOS 属于"没法安全展开"的规则（0.2 也不会支持），用来测 unsupported 门闸；
    // 原来这里用 BYDAY=1MO，但 0.2 扩展 RRULE 子集后它已经合法了（task-15）。
    rrule: 'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1',
  }))
  const listed = await call(h, { sub: '/items' })
  const item = listed.json.items.find((i) => i.uid === uid)
  assert.ok(item, '超出子集的条目也要显示出来（不能让用户以为它消失了）')
  assert.equal(item.unsupported, true)
  assert.ok(item.unsupportedReason, '要给出算不准的原因')

  const skipped = await call(h, { method: 'POST', sub: '/skip', body: { uid, etag: versionOf(uid) } })
  assert.equal(skipped.json.ok, false)
  assert.match(skipped.json.reason, /算不准/)
})

// ── 0.2-D：完成时行为（silent 静音留记录 / delete 直接删除）─────────────────
test('/complete：delete 模式真的发 DELETE，事件消失并返回 deleted:true', async () => {
  resetWorld({ doneMode: 'delete' })
  const h = makeHandler()
  const uid = seed(buildEventIcs({ uid: 'u-done-del', title: '完成后删除', start: tomorrow8() }))

  fake.reset()
  const r = await call(h, { method: 'POST', sub: '/complete', body: { uid, done: true, confirmed: true, etag: versionOf(uid) } })
  assert.equal(r.json.ok, true)
  assert.equal(r.json.deleted, true)
  assert.equal(r.json.uid, uid)
  assert.ok(
    fake.log().some((c) => c.method === 'DELETE' && c.path.endsWith(`${uid}.ics`)),
    'delete 模式必须真的发 DELETE',
  )
  assert.equal(fake.log().filter((c) => c.method === 'PUT').length, 0, 'delete 模式不该再 PUT 写 ✓')
  assert.equal(fake.store.has(`${CAL}${uid}.ics`), false, '事件要真的从日历消失')
})

test('/complete：silent 模式仍是 PUT + 标题加 ✓（默认行为）', async () => {
  resetWorld({ doneMode: 'silent' })
  const h = makeHandler()
  const uid = seed(buildEventIcs({ uid: 'u-done-silent', title: '静音完成', start: tomorrow8() }))

  fake.reset()
  const r = await call(h, { method: 'POST', sub: '/complete', body: { uid, done: true, confirmed: true, etag: versionOf(uid) } })
  assert.equal(r.json.ok, true)
  assert.equal(r.json.deleted, false)
  assert.ok(fake.log().some((c) => c.method === 'PUT'), 'silent 模式要把 ✓ 写回')
  assert.equal(fake.log().filter((c) => c.method === 'DELETE').length, 0, 'silent 模式不能删事件')
  const ics = fake.store.get(`${CAL}${uid}.ics`)
  assert.ok(ics, '静音完成要保留记录，事件必须还在')
  assert.match(ics, /^SUMMARY:✓ /m, '标题要带 ✓ 前缀')
})

test('/complete：delete 模式删除失败时返回明确 reason，不假装完成', async () => {
  resetWorld({ doneMode: 'delete' })
  const h = makeHandler()
  const uid = seed(buildEventIcs({ uid: 'u-done-del-fail', title: '删不掉', start: tomorrow8() }))

  fake.failDelete(503)
  try {
    const r = await call(h, { method: 'POST', sub: '/complete', body: { uid, done: true, confirmed: true, etag: versionOf(uid) } })
    assert.equal(r.json.ok, false)
    assert.match(String(r.json.reason), /503/)
  } finally {
    fake.allowDelete()
  }
  assert.ok(fake.store.has(`${CAL}${uid}.ics`), '删除失败时事件必须还在')
})

test('/complete：delete 模式下"取消完成"仍走恢复（PUT），不会误删', async () => {
  resetWorld({ doneMode: 'delete' })
  const h = makeHandler()
  const uid = seed(buildEventIcs({ uid: 'u-done-undo', title: '取消完成', start: tomorrow8() }))
  fake.reset()

  const r = await call(h, { method: 'POST', sub: '/complete', body: { uid, done: false, etag: versionOf(uid) } })
  assert.equal(r.json.ok, true)
  assert.equal(r.json.deleted, false)
  assert.ok(fake.log().some((c) => c.method === 'PUT'), '取消完成要写回事件')
  assert.equal(fake.log().filter((c) => c.method === 'DELETE').length, 0, '取消完成不能删事件')
  assert.ok(fake.store.has(`${CAL}${uid}.ics`))
})

test('普通配置保存不启动密码迁移，拒绝伪布尔及主动降级', async () => {
  resetWorld()
  const h = makeHandler()
  const before = readConfigFile()
  for (const protect_password of ['false', 1, false, null]) {
    const r = await call(h, { method: 'POST', sub: '/config', body: { protect_password, auto_add: false } })
    assert.equal(r.code, 400)
    assert.deepEqual(readConfigFile(), before)
  }
  const r = await call(h, { sub: '/config' })
  assert.equal(r.json.password_protected, false)
  assert.equal(r.json.can_protect_password, process.platform === 'win32')
  assert.equal('app_password' in r.json || 'app_password_dpapi' in r.json, false)
})

test('/config：done_mode 可保存/读回，非法值 400', async () => {
  resetWorld()
  const h = makeHandler()
  const saved = await call(h, { method: 'POST', sub: '/config', body: { done_mode: 'delete' } })
  assert.equal(saved.json.ok, true)
  assert.equal(saved.json.config.done_mode, 'delete')
  assert.equal(readConfigFile().done_mode, 'delete')

  const loaded = await call(h, { sub: '/config' })
  assert.equal(loaded.json.done_mode, 'delete', 'GET /config 要暴露 done_mode')

  const bad = await call(h, { method: 'POST', sub: '/config', body: { done_mode: 'rm-rf' } })
  assert.equal(bad.code, 400)
  assert.equal(bad.json.ok, false)
  assert.equal(readConfigFile().done_mode, 'delete', '非法值不能写进配置')
})

test('/config：timezone 可保存/读回，非法值 400', async () => {
  resetWorld()
  const h = makeHandler()
  const saved = await call(h, { method: 'POST', sub: '/config', body: { timezone: 'UTC' } })
  assert.equal(saved.json.ok, true)
  assert.equal(saved.json.config.timezone, 'UTC')
  assert.equal(readConfigFile().timezone, 'UTC')

  const loaded = await call(h, { sub: '/config' })
  assert.equal(loaded.json.timezone, 'UTC', 'GET /config 要暴露 timezone')

  const bad = await call(h, { method: 'POST', sub: '/config', body: { timezone: 'Mars/Olympus' } })
  assert.equal(bad.code, 400)
  assert.equal(bad.json.ok, false)
  assert.equal(readConfigFile().timezone, 'UTC', '非法时区不能写进配置')

  const auto = await call(h, { method: 'POST', sub: '/config', body: { timezone: 'auto' } })
  assert.equal(auto.json.ok, true)
  assert.equal(auto.json.config.timezone, 'auto')

  const shanghai = await call(h, { method: 'POST', sub: '/config', body: { timezone: 'Asia/Shanghai' } })
  assert.equal(shanghai.json.ok, true)
  assert.equal(shanghai.json.config.timezone, 'Asia/Shanghai')
})

test('/config：老配置没有 done_mode / timezone 时默认 silent / auto', async () => {
  resetWorld() // 不写 done_mode/timezone，模拟 0.1.x 的老配置
  const h = makeHandler()
  const r = await call(h, { sub: '/config' })
  assert.equal(r.json.ok, true)
  assert.equal(r.json.done_mode, 'silent')
  assert.equal(r.json.timezone, 'auto')
})

// ── 旧 skips 账本迁移（假日来源不明的记录保留，恢复时保护 EXDATE）──
const HOLIDAY_STAMP = icsStamp(new Date(Date.UTC(2027, 0, 1, 1, 0, 0))) // 2027-01-01 09:00 上海 = 元旦 off
const USER_SKIP_STAMP = icsStamp(new Date(Date.UTC(2027, 0, 4, 1, 0, 0))) // 2027-01-04 周一 09:00 上海 = 普通工作日
const userSkipAt = new Date(Date.UTC(2027, 0, 4, 1, 0, 0))

/** 工作日系列：EXDATE 里既有"假日预置"（元旦），也有"用户跳过"（1/4） */
function workdayIcs(uid) {
  return buildEventIcs({
    uid,
    title: '工作日打卡',
    start: new Date(Date.UTC(2026, 10, 16, 1, 0, 0)), // 2026-11-16 周一 09:00 上海
    rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=MO',
    exdates: [
      new Date(Date.UTC(2027, 0, 1, 1, 0, 0)),
      new Date(Date.UTC(2027, 0, 4, 1, 0, 0)),
    ],
  })
}

test('账本迁移：旧格式先备份升级，假日来源不明的记录保留但不算作用户跳过', async () => {
  resetWorld()
  const h = makeHandler()
  const uid = seed(workdayIcs('u-migrate'))
  writeLegacySkips({ [uid]: [HOLIDAY_STAMP, USER_SKIP_STAMP] })
  const backupsBefore = skipsBackups().length

  const r = await call(h, { sub: '/items' })
  assert.equal(r.json.ok, true)
  const item = r.json.items.find((i) => i.uid === uid)
  assert.ok(item)
  assert.equal(item.state, 'skipped', '用户真实跳过的那条要保留并继续生效')
  assert.equal(item.skippedAt, formatLocal(userSkipAt))

  // 清理账本绝不动远端 EXDATE：假日预置 + 用户跳过都还在
  assert.deepEqual(
    exdateStamps(fake.store.get(`${CAL}${uid}.ics`)),
    [HOLIDAY_STAMP, USER_SKIP_STAMP].sort(),
    '清洗账本不能改远端 EXDATE',
  )

  // 账本升级成 version 1，保留来源尚未验证的历史记录
  const store = readSkipsFile()
  assert.equal(store.version, 1, '旧格式要升级成带 version 的新格式')
  assert.deepEqual(store.entries[uid], [HOLIDAY_STAMP, USER_SKIP_STAMP])

  // 备份一次，且备份里保留旧内容（可回滚）
  const backups = skipsBackups().sort()
  assert.equal(backups.length, backupsBefore + 1, '旧格式加载时要先备份一次')
  const backup = JSON.parse(readFileSync(join(dir, 'dsh-icloud-remind', backups.at(-1)), 'utf8'))
  assert.deepEqual(backup[uid], [HOLIDAY_STAMP, USER_SKIP_STAMP], '备份必须是迁移前的原始内容')
})

test('账本迁移：/reset 只撤销用户跳过，假日预置的 EXDATE 保留', async () => {
  resetWorld()
  const h = makeHandler()
  const uid = seed(workdayIcs('u-migrate-reset'))
  writeLegacySkips({ [uid]: [HOLIDAY_STAMP, USER_SKIP_STAMP] })

  const r = await call(h, { method: 'POST', sub: '/reset', body: { uid, etag: versionOf(uid) } })
  assert.equal(r.json.ok, true)
  assert.equal(r.json.cleared, 1, '只该撤销用户跳过那一条')
  assert.deepEqual(
    exdateStamps(fake.store.get(`${CAL}${uid}.ics`)),
    [HOLIDAY_STAMP],
    '假日预置的 EXDATE 必须保留（误删会把法定假日提醒复活）',
  )
  assert.deepEqual(readSkipsFile().entries, { [uid]: [HOLIDAY_STAMP] })
  assert.match(r.json.notice, /保留.*节假日/)
  const item = await findItem(h, uid)
  assert.equal(item.state, 'todo')
})

test('本版确认写入的跳过，即使之后加进假日表也能恢复', async () => {
  resetWorld()
  const h = makeHandler()
  const start = tomorrow8()
  while (start.getDay() === 0 || start.getDay() === 6) start.setDate(start.getDate() + 1)
  const uid = seed(buildEventIcs({ uid: 'u-verified-skip', title: '可恢复', start,
    rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=MO' }))
  const skip = await call(h, { method: 'POST', sub: '/skip', body: { uid, etag: versionOf(uid) } })
  assert.equal(skip.json.recorded, true)
  const stamp = icsStamp(start)
  assert.deepEqual(readSkipsFile().verified[uid], [stamp])
  const shDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(start)
  writeConfig({ workday_mode: 'custom', workdays: { [shDay]: 'off' } })
  assert.equal((await findItem(h, uid)).state, 'skipped')
  const reset = await call(h, { method: 'POST', sub: '/reset', body: { uid, etag: versionOf(uid) } })
  assert.equal(reset.json.cleared, 1)
  assert.deepEqual(exdateStamps(fake.store.get(`${CAL}${uid}.ics`)), [])
})

test('账本迁移：坏 JSON 不影响主流程，也不覆盖原文件', async () => {
  resetWorld()
  const h = makeHandler()
  const uid = seed(workdayIcs('u-bad-skips'))
  const corrupt = '{ 这不是合法 JSON'
  writeFileSync(SKIPS_PATH, corrupt, 'utf8')

  const r = await call(h, { sub: '/items' })
  assert.equal(r.json.ok, true, '坏账本不能让清单挂掉')
  assert.ok(r.json.items.some((i) => i.uid === uid))
  assert.equal(readFileSync(SKIPS_PATH, 'utf8'), corrupt, '坏文件不要覆盖（留给人工排查）')

  // 当空账本处理：恢复照常可用，且不会去删任何 EXDATE
  const reset = await call(h, { method: 'POST', sub: '/reset', body: { uid, etag: versionOf(uid) } })
  assert.equal(reset.json.ok, true)
  assert.equal(reset.json.cleared, 0)
  assert.deepEqual(
    exdateStamps(fake.store.get(`${CAL}${uid}.ics`)),
    [HOLIDAY_STAMP, USER_SKIP_STAMP].sort(),
    '账本读不出来时更不能乱删远端 EXDATE',
  )
})


test('混合结果准确报告一条已删和两条冲突，实际资源和回执一致', async () => {
  resetWorld()
  const h = makeHandler()
  const uids = ['fresh', 'changed1', 'changed2'].map(uid =>
    seed(buildEventIcs({ uid, title: uid, start: tomorrow8() })))
  const versions = Object.fromEntries(uids.map(id => [id, versionOf(id)]))
  for (const uid of uids.slice(1)) {
    seed(buildEventIcs({ uid, title: uid + '改动', start: tomorrow8() }))
  }
  const r = await call(h, { method: 'POST', sub: '/delete', body: { uids, versions, confirmed: true } })
  assert.equal(r.json.deleted, 1)
  assert.equal(r.json.conflict, 2)
  assert.deepEqual(r.json.failed.map(row => row.status), [412, 412])
  assert.match(r.json.reason, /已删除 1 条.+2 条.+保留/)
  assert.deepEqual(uids.map(uid => Boolean(versionOf(uid))), [false, true, true])
})

test('同名日历中的外部事件和有独立实例覆盖的主事件既不展示也不能删除', async () => {
  resetWorld()
  const h = makeHandler()
  const one = buildEventIcs({ uid: 'independent-1', title: '外部', start: tomorrow8() })
  const foreign = seed(one.replace(/PRODID:.+/, 'PRODID:External'))
  const overridden = seed(one.replace('independent-1', 'overridden-1')
    .replace('END:VCALENDAR', 'BEGIN:VEVENT\r\nUID:overridden-1\r\nRECURRENCE-ID:20270102T130000Z\r\nEND:VEVENT\r\nEND:VCALENDAR'))
  const uids = [foreign, overridden]
  const versions = Object.fromEntries(uids.map(id => [id, versionOf(id)]))
  const { json } = await call(h, { sub: '/items' })
  assert.equal(json.items.some(row => uids.includes(row.uid)), false)
  assert.equal(json.week.items.some(row => row.title === '外部'), false)
  const r = await call(h, { method: 'POST', sub: '/delete', body: { uids, versions, confirmed: true } })
  assert.equal(r.json.deleted, 0)
  assert.equal(r.json.missing, 2)
  assert.ok(uids.every(uid => versionOf(uid) === versions[uid]))
})

test('缺少明确确认或有效版本时禁止完成即删、批删、静音', async () => {
  resetWorld({ doneMode: 'delete' })
  const h = makeHandler()
  const uid = seed(buildEventIcs({ uid: 'guarded', title: '保留', start: tomorrow8() }))
  const etag = versionOf(uid)
  assert.equal((await call(h, { sub: '/items' })).json.doneMode, 'delete')
  fake.reset()
  for (const [sub, body] of [
    ['/complete', { uid, etag, done: true }],
    ['/complete', { uid, done: true, confirmed: true }],
    ['/delete', { uids: [uid], versions: { [uid]: etag } }],
    ['/delete', { uids: [uid], confirmed: true }],
    ['/delete', { uids: [uid], confirmed: true, versions: { [uid]: 'W/' + etag } }],
  ]) assert.equal((await call(h, { method: 'POST', sub, body })).json.ok, false)
  resetWorld()
  assert.equal((await call(h, { method: 'POST', sub: '/complete', body: { uid, done: true } })).json.ok, false)
  assert.equal(versionOf(uid), etag)
  assert.ok(!fake.log().some(row => ['PUT', 'DELETE'].includes(row.method)))
})

test('无身份、访客、损坏配置与错误规则动作均不能写入', async () => {
  const request = { method: 'POST', sub: '/config', body: { auto_add: true } }
  for (const [peer, status] of [[{}, 503], [{ principal: { kind: 'guest' } }, 403]]) {
    const h = makeHandler({ connection: { admit: () => ({ peer }) } })
    assert.equal((await call(h, request)).code, status)
  }
  let writes = 0
  const h = makeHandler({ settings: {
    describe: () => [{ ns: 'dsh-context', value: { promptPrefix: '', promptSuffix: '' } }],
    update: async () => { writes++ },
  } })
  for (const body of [{}, { action: 'oops' }, null, []]) {
    assert.equal((await call(h, { method: 'POST', sub: '/context-plugin', body })).code, 400)
  }
  assert.equal(writes, 0)
  const original = readFileSync(CONFIG_PATH, 'utf8')
  try {
    writeFileSync(CONFIG_PATH, '{"broken"')
    assert.equal((await call(h, request)).code, 500)
    assert.equal(readFileSync(CONFIG_PATH, 'utf8'), '{"broken"')
    writeConfig({ auto_add: 'false' })
    assert.equal((await call(h)).json.auto_add, false)
  } finally { writeFileSync(CONFIG_PATH, original) }
})
