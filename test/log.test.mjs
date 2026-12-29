/**
 * 日志与诊断的测试。
 * 重点不是"能写文件"，而是**脱敏不能漏**：日志是要发出去给人看的。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 每个用例用独立的临时家目录：log.mjs 每次调用都读 process.env.DSH_HOME
const dir = mkdtempSync(join(tmpdir(), 'ir-log-'))
const prevHome = process.env.DSH_HOME
process.env.DSH_HOME = dir

const {
  ERROR_ALERT_THRESHOLD, diagFile, envSummary, exportLog, getDiagnostics, log, logError, logFile,
  resetErrors, sanitize, summarizeArgs,
} = await import('../lib/log.mjs')

test.after(() => {
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  rmSync(dir, { recursive: true, force: true })
})

test('脱敏：App 专用密码形状被替换', () => {
  // 用假样例，别把真密码写进测试里
  assert.equal(sanitize('password=abcd-efgh-ijkl-mnop'), 'password=***-****-****-****')
})

test('脱敏：个人日历专用凭据、保护字段及旧日志中的账号全部隐藏', () => {
  const token = 'synthetic-value'
  const user = 'u_' + 'synthetic'
  const details = { ding_username:user, ding_password:token, ding_dav_dpapi:token }
  const lines = [JSON.stringify(details), '登录失败 '+user, '日历专用密码：'+token,
    '异常 ' + Object.entries(details).map(([k,v])=>k+'='+v).join('&'),
    '配置 '+ JSON.stringify(JSON.stringify(details))]
  for (const line of lines) {
    const cleaned=sanitize(line)
    assert.ok(!cleaned.includes(user) && !cleaned.includes(token))
  }
})

test('脱敏：完整隐藏 Basic 和 Bearer 令牌', () => {
  const basic = Buffer.from('fixture@example.invalid:test').toString('base64')
  const bearer = Buffer.from('sample-token').toString('base64url')
  const out = sanitize('Authorization: Basic ' + basic + ' Bearer ' + bearer)
  assert.ok(!out.includes(basic) && !out.includes(bearer))
  assert.equal(out, 'Authorization: Basic *** Bearer ***')
})

test('脱敏：完整隐藏邮箱，包含单字符、加号和旧版部分遮蔽格式', () => {
  for (const address of ['x@example.invalid', 'demo+work@example.invalid', 'ab***@example.invalid']) {
    assert.equal(sanitize('账号 ' + address + ' 连不上'), '账号 [邮箱已隐藏] 连不上')
  }
})

test('普通文本不被误伤', () => {
  const text = '工具 icloud_remind 成功 ms=120'
  assert.equal(sanitize(text), text)
})

test('脱敏：完整地址、CalDAV 账号路径和系统用户名不落入导出', () => {
  for (const raw of [
    'https://p01-caldav.icloud.com/123456789/calendars/fixture/event.ics',
    '/123456789/principal/', '/123456789/calendars/fixture/event.ics',
    'https://mcp-gw.dingtalk.com/server/fixture?key=' + 'sample-secret',
    'C:\\Users\\Fixture Name\\Desktop', '/Users/fixture/Desktop', '/home/fixture/Documents',
    JSON.stringify('C:\\Users\\fixture\\Desktop'), 'x%40fixture.invalid',
  ]) {
    const clean = sanitize(raw)
    assert.doesNotMatch(clean, /fixture|123456789|sample-secret|event\.ics/i)
    assert.equal(sanitize(clean), clean)
  }
})

test('调试摘要：只记长度，不记标题/备注内容', () => {
  const summary = summarizeArgs({
    title: '去协和医院复查',
    when: '2026-11-20T14:00',
    note: '带上上次的化验单',
    advance_minutes: 30,
  })
  const text = JSON.stringify(summary)
  assert.ok(!text.includes('协和'))
  assert.ok(!text.includes('化验单'))
  assert.equal(summary.titleLength, 7)
  assert.equal(summary.noteLength, 8)
})

test('调试摘要：when 原文保留（这是定位"时间算错"的关键）', () => {
  const summary = summarizeArgs({ title: 'x', when: '2026-11-20T14:00' })
  assert.equal(summary.when, '2026-11-20T14:00')
})

test('调试摘要：字段清单能看出"少传了什么"', () => {
  const summary = summarizeArgs({ title: 'x' })
  assert.deepEqual(summary.fields, ['title'])
  assert.equal(summary.when, undefined)
})

test('调试摘要：非对象/空输入不炸', () => {
  assert.deepEqual(summarizeArgs(null).fields, [])
  assert.deepEqual(summarizeArgs(undefined).fields, [])
  assert.deepEqual(summarizeArgs('字符串').fields, [])
})

test('调试摘要：when 里的敏感形状也会被脱敏', () => {
  const summary = summarizeArgs({ when: 'call abcd-efgh-ijkl-mnop' })
  assert.ok(!summary.when.includes('abcd-efgh'))
})

test('写日志 + 导出：内容读得回来', () => {
  log('info', '测试一条信息', { ms: 12 })
  const text = exportLog()
  assert.ok(text.includes('测试一条信息'))
  assert.ok(text.includes('ms'))
})

test('错误计数：到阈值后 alert 为真', () => {
  resetErrors()
  logError('第一次错')
  logError('第二次错')
  assert.equal(getDiagnostics().alert, false)
  logError('第三次错')
  const diag = getDiagnostics()
  assert.equal(diag.errorCount, 3)
  assert.equal(diag.alert, true)
  assert.equal(diag.threshold, ERROR_ALERT_THRESHOLD)
})

test('清零：alert 消失', () => {
  resetErrors()
  assert.equal(getDiagnostics().errorCount, 0)
  assert.equal(getDiagnostics().alert, false)
})

test('环境摘要：带版本和错误信息，不含密码', () => {
  const env = envSummary({ pluginVersion: '0.1.0', nodeVersion: 'v24.0.0' })
  assert.ok(env.includes('插件版本: 0.1.0'))
  assert.ok(env.includes('Node: v24.0.0'))
  assert.ok(env.includes('错误计数'))
})

test('轮转：超过 512KB 后自动留下 .1', () => {
  const big = 'x'.repeat(64 * 1024)
  for (let i = 0; i < 9; i += 1) log('info', big)
  const file = join(dir, 'dsh-icloud-remind', 'plugin.log')
  assert.ok(existsSync(file))
  assert.ok(statSync(file).size <= 512 * 1024 + 200_000, '主日志不应无限增长')
  assert.ok(existsSync(`${file}.1`), '应该轮转出一份旧日志')
})


test('导出环境与日志不含本机目录，格式错误的时间不记录原文', () => {
  const secret = '这里不应出现私密内容'
  assert.ok(!summarizeArgs({ when: secret }).when.includes(secret))
  assert.ok(!envSummary().includes(dir))
  log('warn', '目录检查', { file: join(dir, 'dsh-icloud-remind', 'config.json') })
  assert.ok(!exportLog().includes(dir.replaceAll('\\', '\\\\')))
})

test('写入和导出都只保留已知字段，不记录嵌套正文、异常和未知字段名', () => {
  const secret = 'synthetic-private-title'
  const summary = summarizeArgs({ title: secret, when: '2030-06-18T09:00', [secret]: 'private-note' })
  assert.deepEqual(summary.fields, ['title', 'when'])
  log('error', '工具失败', {
    ms: 42, status: 500, code: 'HTTP_500', error: secret,
    [secret]: [{ private: 'private-note' }],
    args: { ...summary, fields: [...summary.fields, secret], title: secret, note: [secret] },
  })
  for (const value of [readFileSync(logFile(), 'utf8'), exportLog()]) {
    assert.doesNotMatch(value, /synthetic-private-title|private-note/)
    assert.match(value, /HTTP_500/)
    assert.match(value, /"ms":42/)
    assert.match(value, /"titleLength":23/)
    assert.match(value, /2030-06-18T09:00/)
  }
})

test('导出旧版日志时重新遮蔽字段及诊断，不回显账号、残留异常和本机目录', () => {
  const legacy = {
    ms: 18, error: 'synthetic-old-detail',
    args: { fields: ['title', 'synthetic-old-key'], when: 'synthetic-old-time', note: 'synthetic-old-note' },
  }
  appendFileSync(logFile(), '旧版 ab***@example.invalid ' + JSON.stringify(legacy) + '\n' +
    '中断 {"error":"synthetic-old-detail\n', 'utf8')
  writeFileSync(diagFile(), JSON.stringify({
    runs: 3, lastError: 'x@example.invalid /123456789/principal/', unexpected: 'synthetic-old-diag',
  }))
  const diagnostics = JSON.stringify(getDiagnostics())
  const value = exportLog()
  assert.match(value, /"ms":18/)
  assert.match(value, /"fields":\["title"\]/)
  for (const output of [value, diagnostics, envSummary()]) {
    assert.doesNotMatch(output, /synthetic-old|123456789|example\.invalid/)
    assert.ok(!output.includes(dir.replaceAll('\\', '\\\\')))
  }
  assert.equal(getDiagnostics().runs, 3)
})
