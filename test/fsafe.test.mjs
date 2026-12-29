/**
 * 原子写的测试。
 * 要证明三件事：能覆盖旧文件、不留下半截临时文件、目录不存在也能建。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { writeJsonAtomic } = await import('../lib/fsafe.mjs')

const dir = mkdtempSync(join(tmpdir(), 'ir-fsafe-'))

test.after(() => rmSync(dir, { recursive: true, force: true }))

test('写入新文件：内容正确、目录自动创建', () => {
  const file = join(dir, 'deep', 'nested', 'config.json')
  writeJsonAtomic(file, { a: 1, 中文: '可以' })
  assert.equal(existsSync(file), true)
  const data = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(data, { a: 1, 中文: '可以' })
})

test('覆盖已有文件：读到的永远是完整新内容', () => {
  const file = join(dir, 'over.json')
  writeJsonAtomic(file, { version: 1, value: 'x'.repeat(1000) })
  writeJsonAtomic(file, { version: 2, value: 'y'.repeat(2000) })
  const data = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(data.version, 2)
  assert.equal(data.value.length, 2000)
})

test('不留下临时文件', () => {
  const file = join(dir, 'clean.json')
  writeJsonAtomic(file, { ok: true })
  const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
})

test('也接受字符串（用来写纯文本）', () => {
  const file = join(dir, 'note.txt')
  writeJsonAtomic(file, 'hello 中文')
  assert.equal(readFileSync(file, 'utf8'), 'hello 中文')
})
