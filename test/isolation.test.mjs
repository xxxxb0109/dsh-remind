/**
 * 专用日历的隔离性测试。
 *
 * 为什么单独测这个：插件对外承诺"只往专用日历写，不碰用户日程"。
 * 早先的实现里，专用日历找不到时会 fallback 到「个人/家庭」——等于偷偷往用户日程里塞东西。
 * 这几条用例把这个行为钉死。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { findDedicated } from '../lib/index.js'
import { isSafeUid, parseIcsStamp } from '../lib/caldav.mjs'

const calendars = [
  { name: '飞猪', components: ['VEVENT'], readOnly: false },
  { name: '个人', components: ['VEVENT'], readOnly: false },
  { name: '家庭', components: ['VEVENT'], readOnly: false },
  { name: 'DSH 提醒', components: ['VEVENT'], readOnly: false },
]

test('findDedicated：名字精确命中', () => {
  assert.equal(findDedicated(calendars, 'DSH 提醒').name, 'DSH 提醒')
})

test('findDedicated：只认精确名字，不做模糊匹配', () => {
  // 「DSH」不能命中「DSH 提醒」——模糊匹配会让人把日历写歪
  assert.equal(findDedicated(calendars, 'DSH'), null)
  assert.equal(findDedicated(calendars, 'DSH 提醒2'), null)
})

test('findDedicated：专用日历不存在时返回 null，绝不退到「个人」「家庭」', () => {
  const withoutDedicated = calendars.filter((c) => c.name !== 'DSH 提醒')
  assert.equal(findDedicated(withoutDedicated, 'DSH 提醒'), null)
})

test('findDedicated：空列表不炸', () => {
  assert.equal(findDedicated([], 'DSH 提醒'), null)
  assert.equal(findDedicated(undefined, 'DSH 提醒'), null)
})

// ── uid 校验：uid 会拼进 URL 路径，必须挡住路径跳跃 ──
test('isSafeUid：正常 uid 通过', () => {
  assert.equal(isSafeUid('dsh-mwdpbvzm-qasab1'), true)
  assert.equal(isSafeUid('435EE40C-1C4D-4972-A023-6135F67F1E76'), true)
  assert.equal(isSafeUid('a_b.c-1'), true)
})

test('isSafeUid：路径跳跃 / 空白 / 超长一律拒绝', () => {
  assert.equal(isSafeUid('../../other/cal/x'), false)
  assert.equal(isSafeUid('..%2F..%2Fx'), false)
  assert.equal(isSafeUid('a/b'), false)
  assert.equal(isSafeUid('a b'), false)
  assert.equal(isSafeUid(''), false)
  assert.equal(isSafeUid(null), false)
  assert.equal(isSafeUid('x'.repeat(121)), false)
})

test('parseIcsStamp：UTC 时间戳解析正确，坏输入返回 null', () => {
  assert.equal(parseIcsStamp('20261112T150057Z').toISOString(), '2026-11-12T15:00:57.000Z')
  assert.equal(parseIcsStamp('garbage'), null)
  assert.equal(parseIcsStamp(''), null)
})
