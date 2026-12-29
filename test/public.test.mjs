import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkLine } from '../scripts/check-public.mjs'

test('分发检查拦截编码账号、非示例账户路径和网关密钥，报告不包含值', () => {
  const encoded = Buffer.from('probe@example.invalid:dummy').toString('base64')
  for (const value of [
    'Basic ' + encoded, encoded,
    'https://mcp-gw.dingtalk.com/server/probe?key=' + 'demo',
    '/' + '8'.repeat(11) + '/calendars/fixture/',
    'fixture' + '@mail.' + 'com',
    '/dav/' + 'test-marker/primary/',
    'ding_' + 'password=' + JSON.stringify('demo1234'),
    JSON.stringify({ ['ding_'+'username']: 'test-marker' }),
    Buffer.from('u_'+'example:fixture').toString('base64'),
    'u_' + 'testing',
    'C:\\' + 'Users\\测试用户\\secret.txt',
    '"C:\\' + 'Users\\测试用户"',
    'eyJ' + 'hbGciOiJIUzI1NiJ9.' + 'eyJzdWIiOiIxMjM0NTY3ODkwIn0.' + 'signature12345',
  ]) {
    const issues = checkLine(value)
    assert.ok(issues.length)
    assert.ok(!issues.join('').includes(value))
  }
  assert.deepEqual(checkLine('测试地址 demo@example.invalid'), [])
})
test('联网维护脚本没有分发目录写入口', () => {
  const capture=readFileSync(new URL('../scripts/capture-fixture.mjs',import.meta.url),'utf8')
  assert.doesNotMatch(capture,/node:fs|writeFile|FIXTURE_PATH|test\/fixtures/)
})
