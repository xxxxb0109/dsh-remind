/**
 * 加固类测试：接口边界、配置损坏、ICS 缺字段。
 * 这些用例的共同点：**出错时用户会看到"莫名其妙"的现象**，所以必须有明确行为。
 *
 * 注意：这个文件里凡是会读配置的用例，都必须自己造临时 DSH_HOME（见 useTempHome），
 * 不允许依赖开发者本机有没有配过账号——否则干净环境下"还没配置账号"会先顶掉
 * 真正要断言的错误分支，测试就变成了看运气。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { registerRoutes } from '../lib/server.mjs'
import { ICloudCalDAV, buildEventIcs, isTransient, toggleDoneIcs } from '../lib/caldav.mjs'

// ── 假宿主：拿到路由 handler，直接调 ──────────────────────────────────────
/**
 * 默认的"已通过会话鉴权"桩：admit 返回 {peer} 就是放行。
 * H2 之后拿不到 connection 的宿主会被 503 拒绝（失败关闭），所以业务用例都必须带上它；
 * 想测"旧宿主 / 鉴权不可用"就显式传 connection: null。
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

function call(handler, { method = 'GET', sub = '/config', body, remote = '127.0.0.1' } = {}) {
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
      socket: { remoteAddress: remote },
      on: (event, fn) => { listeners[event] = fn },
    }
    handler(req, res)
    if (body !== undefined) {
      listeners.data?.(JSON.stringify(body))
      listeners.end?.()
    }
  })
}

/**
 * 给单个用例造一个只属于它的临时 DSH_HOME，跑完还原现场。
 *   config 是对象 → 写成合法 config.json（假装已配置账号）
 *   config 是字符串 → 原样写盘（用来造坏 JSON）
 *   config 省略 / null → 不建文件（模拟"还没配置"）
 * 返回还原函数，用例里必须放 finally 调用。
 *
 * 顺手清掉 DSH_ICLOUD_* 环境变量：它们的优先级高于 config.json，
 * 开发者在 shell 里 export 过账号的话，会把"未配置"这类用例带偏。
 */
function useTempHome(config) {
  const dir = mkdtempSync(join(tmpdir(), 'ir-hard-'))
  const prev = {
    DSH_HOME: process.env.DSH_HOME,
    DSH_ICLOUD_APPLE_ID: process.env.DSH_ICLOUD_APPLE_ID,
    DSH_ICLOUD_APP_PASSWORD: process.env.DSH_ICLOUD_APP_PASSWORD,
  }
  process.env.DSH_HOME = dir
  delete process.env.DSH_ICLOUD_APPLE_ID
  delete process.env.DSH_ICLOUD_APP_PASSWORD
  if (config !== undefined && config !== null) {
    mkdirSync(join(dir, 'dsh-icloud-remind'), { recursive: true })
    writeFileSync(
      join(dir, 'dsh-icloud-remind', 'config.json'),
      typeof config === 'string' ? config : JSON.stringify(config),
      'utf8',
    )
  }
  return () => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

// 假账号：形状合法即可，这些用例不会联网（uid 校验在发请求之前就返回了）
const FAKE_ACCOUNT = { apple_id: 'test@example.com', app_password: 'abcd-efgh-ijkl-mnop' }

// ── 路由层 ──────────────────────────────────────────────────────────────
test('非回环地址来的请求一律 403（鉴权桩按 remoteAddress 判定，不是固定放行）', async () => {
  // H2 之后来源判断由宿主 connection.admit 负责，所以这里把"只放行本机"写成桩，
  // 外域仍然 403、本机继续走后面的业务断言。
  const h = makeHandler({
    connection: {
      admit: (req) => (req.socket?.remoteAddress === '127.0.0.1'
        ? { peer: { principal: { kind: 'owner' } } }
        : { rejection: 403 }),
    },
  })
  const r = await call(h, { remote: '192.168.1.50' })
  assert.equal(r.code, 403)
  assert.equal(r.json.ok, false)
})

test('未知子路径返回 404，而不是静默成功', async () => {
  const h = makeHandler()
  const r = await call(h, { sub: '/不存在的路径' })
  assert.equal(r.code, 404)
  assert.equal(r.json.ok, false)
})

test('方法不对返回 404（只认约定的方法）', async () => {
  const h = makeHandler()
  const r = await call(h, { method: 'DELETE', sub: '/config' })
  assert.equal(r.code, 404)
})

test('POST /config 空对象被拒（没有字段就不写盘）', async () => {
  const h = makeHandler()
  const r = await call(h, { method: 'POST', sub: '/config', body: {} })
  assert.equal(r.code, 400)
  assert.equal(r.json.ok, false)
})

test('POST /delete 带路径跳跃的 uid：整批拒绝（自带假账号，不读本机配置）', async () => {
  const restore = useTempHome(FAKE_ACCOUNT)
  try {
    const h = makeHandler()
    const r = await call(h, { method: 'POST', sub: '/delete', body: { uids: ['../../etc/passwd'] } })
    assert.equal(r.json.ok, false)
    assert.match(r.json.reason, /不合法/)
  } finally {
    restore()
  }
})

test('POST /delete 未配置账号：先报"还没配置"（这条前置单独断言，不跟非法 uid 混在一起）', async () => {
  const restore = useTempHome(null)
  try {
    const h = makeHandler()
    const r = await call(h, { method: 'POST', sub: '/delete', body: { uids: ['jv7Q2m-sample-uid'] } })
    assert.equal(r.json.ok, false)
    assert.match(r.json.reason, /还没配置/)
  } finally {
    restore()
  }
})

// ── 配置损坏 ────────────────────────────────────────────────────────────
test('config.json 是坏 JSON：返回可读的错误，不崩', async () => {
  const restore = useTempHome('{ 这不是 JSON ')
  try {
    // 动态导入以吃到新的 DSH_HOME（loadConfig 每次调用都读 process.env，
    // 这里保持动态导入只是让依赖关系更明显）
    const { loadConfig } = await import('../lib/config.mjs')
    const cfg = loadConfig()
    assert.equal(cfg.ok, false)
    assert.match(cfg.reason, /不是合法 JSON|JSON/)
  } finally {
    restore()
  }
})

// ── 重试分类：只重试网络瞬断，绝不重试权限/参数错误 ──────────────────────
test('isTransient：网络瞬断值得重试', () => {
  assert.equal(isTransient(Object.assign(new Error('x'), { code: 'ECONNRESET' })), true)
  assert.equal(isTransient(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })), true)
  assert.equal(isTransient(Object.assign(new Error('x'), { code: 'EAI_AGAIN' })), true)
  assert.equal(isTransient(Object.assign(new Error('x'), { name: 'TimeoutError' })), true)
  assert.equal(isTransient(Object.assign(new Error('x'), { cause: { code: 'UND_ERR_SOCKET' } })), true)
})

test('isTransient：权限/参数类错误不重试', () => {
  assert.equal(isTransient(Object.assign(new Error('401 Unauthorized'), { code: 'unauthorized' })), false)
  assert.equal(isTransient(new Error('时间解析失败：明天')), false)
  assert.equal(isTransient(null), false)
  assert.equal(isTransient(undefined), false)
})

// ── ICS 边界 ────────────────────────────────────────────────────────────
/**
 * 比较 ICS 属性前先 unfold：ICS 按 75 字节物理折行（CRLF + 空格/Tab），
 * 长属性在原文里是好几行，不展开直接 includes/正则会误判（0.1.4 L2 的坑）。
 */
const unfoldIcs = (text) => String(text).replace(/\r\n[ \t]/g, '')

test('没有 SUMMARY 的事件：标记完成不抛异常', () => {
  const ics = buildEventIcs({ uid: 'u1', title: 'x', start: new Date('2026-11-20T01:00:00Z') })
  const noSummary = ics.split('\r\n').filter((l) => !l.startsWith('SUMMARY:')).join('\r\n')
  const out = unfoldIcs(toggleDoneIcs(noSummary, true))
  assert.ok(out.includes('BEGIN:VCALENDAR'))
  assert.equal((out.match(/BEGIN:VALARM/g) || []).length, 0)
})

test('混合行尾（\\r\\n 与 \\n）也能正常处理', () => {
  const ics = buildEventIcs({ uid: 'u2', title: '开会', start: new Date('2026-11-20T01:00:00Z') })
  const mixed = ics.replace(/\r\n/g, '\n')
  const out = toggleDoneIcs(mixed, true)
  const unfolded = unfoldIcs(out)
  assert.ok(unfolded.includes('SUMMARY:✓ 开会'))
  assert.ok(out.includes('\r\n'))
})

test('ICS 时间戳按 UTC 写出：期望值用显式 UTC 计算，不读本机时区', () => {
  // 2026-11-20T01:00:00Z 就是北京时间 11-20 09:00。期望值只按 UTC 算，
  // 这样无论电脑在 Asia/Shanghai、UTC 还是 America/New_York，断言都成立。
  const ics = unfoldIcs(buildEventIcs({ uid: 'u-tz', title: '开会', start: new Date('2026-11-20T01:00:00Z') }))
  assert.match(ics, /DTSTART:20261120T010000Z/, '一次性事件默认 UTC-Z，且与电脑时区无关')
  assert.match(ics, /DTEND:20261120T011500Z/, '结束时间 = 开始 + 15 分钟（显式 UTC 计算）')
  // DTSTAMP 是"现在"，只校验 UTC-Z 形状，不钉具体时刻
  assert.match(ics, /DTSTAMP:\d{8}T\d{6}Z/)
})

// ── 0.2 D：闹铃账本不可写，不能影响完成/恢复主流程 ──────────────────────
test('闹铃账本不可写（alarms.json 被占成目录）：完成/恢复照常成功，不抛异常', async () => {
  const COLLECTION = 'https://caldav.icloud.com/123/calendars/dsh-remind/'
  const TARGET = `${COLLECTION}ledger.ics`
  const restore = useTempHome(FAKE_ACCOUNT)
  const state = {
    ics: buildEventIcs({
      uid: 'u-ledger-broken', title: '值班', start: new Date('2026-11-20T01:00:00Z'), leadMinutes: 10,
    }),
    etag: '"e1"',
    puts: 0,
  }
  const original = globalThis.fetch
  globalThis.fetch = async (_url, init = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase()
    const headers = init.headers ?? {}
    if (method === 'GET') return new Response(state.ics, { status: 200, headers: { etag: state.etag } })
    if (method === 'PUT') {
      if (headers['if-match'] && headers['if-match'] !== state.etag) return new Response('', { status: 412 })
      state.ics = String(init.body ?? '')
      state.puts += 1
      state.etag = `"e${state.puts + 1}"`
      return new Response(null, { status: 204, headers: { etag: state.etag } })
    }
    return new Response('', { status: 405 })
  }
  try {
    // 把账本路径做成目录：原子写的 rename 必然失败（模拟磁盘满/权限问题）
    mkdirSync(join(process.env.DSH_HOME, 'dsh-icloud-remind', 'alarms.json'), { recursive: true })
    const client = new ICloudCalDAV({ appleId: 'a@b.c', appPassword: 'x' })
    client.seed({
      host: 'caldav.icloud.com',
      principal: 'https://caldav.icloud.com/123/p/',
      home: 'https://caldav.icloud.com/123/calendars/',
    })
    const done = await client.setEventDone(COLLECTION, TARGET, true)
    assert.equal(done.ok, true, '账本写不进去也必须能完成（账本只是锦上添花）')
    assert.equal((state.ics.match(/BEGIN:VALARM/g) || []).length, 0)
    const back = await client.setEventDone(COLLECTION, TARGET, false)
    assert.equal(back.ok, true)
    assert.equal((state.ics.match(/BEGIN:VALARM/g) || []).length, 1, '读不到账本就补默认一条')
  } finally {
    globalThis.fetch = original
    restore()
  }
})
