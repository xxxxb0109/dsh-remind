/**
 * 发现结果缓存的测试。
 * 这块的价值是"重启后第一次打开不再慢 2 秒"，但缓存错了会连不上——
 * 所以重点是失效条件：换账号、换日历、过期、版本变了，都必须回退全量发现。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'ir-cache-'))
const prev = process.env.DSH_HOME
process.env.DSH_HOME = dir

const { cacheFile, clearCache, loadCache, saveCache } = await import('../lib/cache.mjs')

test.after(() => {
  if (prev === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prev
  rmSync(dir, { recursive: true, force: true })
})

const sample = {
  host: 'caldav.icloud.com.cn',
  principal: '/123/principal/',
  home: '/123/calendars/',
  calendars: [{ name: 'DSH 提醒', href: '/123/calendars/home/', components: ['VEVENT'], readOnly: false }],
}

test('保存后能读回，内容一致', () => {
  saveCache('a@example.com', 'DSH 提醒', sample)
  const cached = loadCache('a@example.com', 'DSH 提醒')
  assert.ok(cached)
  assert.equal(cached.host, sample.host)
  assert.equal(cached.calendars[0].name, 'DSH 提醒')
})

test('缓存里不存邮箱明文，也不存密码', () => {
  saveCache('secret@example.com', 'DSH 提醒', sample)
  const raw = readFileSync(cacheFile(), 'utf8')
  assert.ok(!raw.includes('secret@example.com'), '邮箱不该以明文出现')
  assert.ok(!raw.includes('abcd-efgh'), '密码更不该出现')
})

test('换账号 / 换日历：直接失效', () => {
  saveCache('a@example.com', 'DSH 提醒', sample)
  assert.equal(loadCache('b@example.com', 'DSH 提醒'), null)
  assert.equal(loadCache('a@example.com', '另一个日历'), null)
})

test('过期（超过 1 小时）：失效', () => {
  saveCache('a@example.com', 'DSH 提醒', sample)
  const data = JSON.parse(readFileSync(cacheFile(), 'utf8'))
  data.savedAt = Date.now() - 61 * 60_000
  writeFileSync(cacheFile(), JSON.stringify(data), 'utf8')
  assert.equal(loadCache('a@example.com', 'DSH 提醒'), null)
})

test('版本号变了：失效（避免旧结构被误用）', () => {
  saveCache('a@example.com', 'DSH 提醒', sample)
  const data = JSON.parse(readFileSync(cacheFile(), 'utf8'))
  data.version = 999
  writeFileSync(cacheFile(), JSON.stringify(data), 'utf8')
  assert.equal(loadCache('a@example.com', 'DSH 提醒'), null)
})

test('坏 JSON / 缺字段：失效而不是崩', () => {
  writeFileSync(cacheFile(), '{ 坏掉 ', 'utf8')
  assert.equal(loadCache('a@example.com', 'DSH 提醒'), null)

  writeFileSync(cacheFile(), JSON.stringify({ version: 1, savedAt: Date.now() }), 'utf8')
  assert.equal(loadCache('a@example.com', 'DSH 提醒'), null)
})

test('clearCache：删掉后读不到', () => {
  saveCache('a@example.com', 'DSH 提醒', sample)
  clearCache()
  assert.equal(loadCache('a@example.com', 'DSH 提醒'), null)
})
