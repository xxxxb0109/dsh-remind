/**
 * 性能守卫测试。
 * ============================================================================
 * 原则：这里**不断言精确毫秒**（慢机器/CI 上会抖），只守两类红线：
 *   ① 结构性红线：启动阶段不许联网、工具数固定、apply 不因缺依赖而炸
 *   ② 数量级红线：阈值留 10~20 倍余量，只抓"慢了十倍"这类事故
 *
 * 背景（2026-11-13 实测）：
 *   一次工具调用的加固开销 ≈ 0.5ms（写日志 0.43 + 读配置 0.11），
 *   而一次 iCloud 往返 300~2500ms —— 加固本身不可能成为性能瓶颈。
 * ============================================================================
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 用假 fetch 计数：插件加载/注册阶段**绝不允许**发网络请求
let fetched = 0
const realFetch = globalThis.fetch
globalThis.fetch = async () => {
  fetched += 1
  throw new Error('启动阶段不该联网')
}

const dir = mkdtempSync(join(tmpdir(), 'ir-perf-'))
const prevHome = process.env.DSH_HOME
process.env.DSH_HOME = dir

test.after(() => {
  globalThis.fetch = realFetch
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  rmSync(dir, { recursive: true, force: true })
})

test('启动：import + apply 在数量级内完成，且不联网', async () => {
  const t0 = performance.now()
  const mod = await import('../lib/index.js')
  const t1 = performance.now()

  const specs = []
  mod.apply({
    tools: { register: (spec) => { specs.push(spec); return () => {} } },
    webServer: { register: () => () => {} },
    effect: (fn) => fn(),
    settings: { describe: () => [], update: async () => {} },
  })
  const t2 = performance.now()

  assert.equal(specs.length, 6, '工具数量变了要显式确认')
  for (const spec of specs) {
    assert.ok(spec.output?.schema, `${spec.name} 缺少输出契约`)
    assert.equal(typeof spec.output?.render, 'function')
  }
  assert.equal(fetched, 0, '插件加载/注册阶段不该发任何网络请求')
  assert.ok(t1 - t0 < 300, `import 太慢，疑似引入重依赖：${(t1 - t0).toFixed(1)}ms`)
  assert.ok(t2 - t1 < 200, `apply 太慢，疑似在注册阶段做 IO：${(t2 - t1).toFixed(1)}ms`)
})

test('容错：ctx 缺依赖时 apply 不炸（只是少功能）', () => {
  const mod = globalThis.__irMod
  // 这里直接 import 一次拿模块（前一个用例已加载，ESM 缓存复用）
  return import('../lib/index.js').then((m) => {
    assert.doesNotThrow(() => m.apply({}))
    assert.doesNotThrow(() => m.apply({ tools: { register: () => () => {} } }))
  })
})

test('日志写入：单次在 5ms 量级内，且文件不会无限增长', async () => {
  const { log, logFile } = await import('../lib/log.mjs')
  const n = 200
  const t0 = performance.now()
  for (let i = 0; i < n; i += 1) log('info', `性能守卫 ${i}`)
  const perCall = (performance.now() - t0) / n

  assert.ok(perCall < 5, `单次写日志 ${perCall.toFixed(2)}ms，超过数量级红线`)
  const text = readFileSync(logFile(), 'utf8')
  assert.ok(text.trim().split('\n').length >= n, '写入应当落盘')
  // 超过 512KB 会自动轮转（留两份），大小不该失控
  assert.ok(statSync(logFile()).size < 512 * 1024 + 256 * 1024, '日志体积失控')
})

test('读配置：单次在 2ms 量级内（每次工具调用都会读）', async () => {
  const { loadConfig } = await import('../lib/config.mjs')
  const n = 100
  const t0 = performance.now()
  for (let i = 0; i < n; i += 1) loadConfig()
  const perCall = (performance.now() - t0) / n
  assert.ok(perCall < 2, `单次读配置 ${perCall.toFixed(3)}ms，超过数量级红线`)
})

test('脱敏与参数摘要：足够便宜，可以每次调用都跑', async () => {
  const { sanitize, summarizeArgs } = await import('../lib/log.mjs')
  const token = Buffer.from('fixture@example.invalid:test').toString('base64')
  const n = 1000
  const t0 = performance.now()
  for (let i = 0; i < n; i += 1) {
    sanitize('账号 someone@example.com 连不上，Basic ' + token)
    summarizeArgs({ title: '去复查', when: '2026-11-20T14:00', note: '带化验单' })
  }
  const perCall = (performance.now() - t0) / n
  assert.ok(perCall < 0.5, `脱敏+摘要单次 ${perCall.toFixed(3)}ms，太贵`)
})
