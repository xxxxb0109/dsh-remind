#!/usr/bin/env node
/**
 * scripts/check-timezone.mjs —— 一条命令自查"测试不依赖电脑时区"（零依赖）
 * ============================================================================
 * 背景（0.1.4 复核 L2）：同一台机器，TZ=UTC 时全量测试红 7 条、TZ=America/New_York
 * 红 6 条 —— 测试里写死了"北京本地时间"的期望，或者拿本地 getDay/getDate 当答案。
 * 这种问题在开发者自己电脑（Asia/Shanghai）上完全看不出来，所以要有自查工具。
 *
 * 做法：依次用 3 个时区各跑一遍**全量**测试（每个时区起独立进程，TZ 环境变量不同），
 * 汇总每个时区的 pass/fail/skip；任一时区有失败 → 整体退出码 1。
 * 不改代码、不改配置、不联网，纯本地。
 *
 * 用法：
 *   node scripts/check-timezone.mjs
 *
 * 注意：它调用 scripts/run-tests.mjs（同一套文件枚举逻辑），
 * 通过 `--tz <zone>` 让 run-tests 钉到指定时区，避免两处各写一份枚举。
 */
import { spawn } from 'node:child_process'
import { closeSync, openSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const runner = join(root, 'scripts', 'run-tests.mjs')

/** canonical（北京时间）在前：先看正常电脑的结果，再看两个"容易踩坑"的时区 */
const ZONES = ['Asia/Shanghai', 'UTC', 'America/New_York']

const SUMMARY_PATTERNS = {
  tests: /^ℹ tests (\d+)$/m,
  pass: /^ℹ pass (\d+)$/m,
  fail: /^ℹ fail (\d+)$/m,
  skipped: /^ℹ skipped (\d+)$/m,
}

function readNumber(text, key) {
  const match = text.match(SUMMARY_PATTERNS[key])
  return match ? Number(match[1]) : null
}

/** 失败用例名：node --test 逐条打 `✖ 名称 (x.xms)`，汇总区会重复一遍，按首次出现去重 */
function failedNames(text) {
  const names = []
  const seen = new Set()
  for (const match of text.matchAll(/^✖ (.+?) \([\d.]+ms\)$/gm)) {
    const name = match[1].trim()
    if (!seen.has(name)) {
      seen.add(name)
      names.push(name)
    }
  }
  return names
}

/** 从日志里截"✖ failing tests:"之后的部分（断言原文在这里，最有用） */
function failingDetails(text, maxLines = 90) {
  const index = text.indexOf('✖ failing tests:')
  if (index === -1) return ''
  const lines = text.slice(index).split(/\r?\n/)
  return lines.slice(0, maxLines).map((line) => `    ${line}`).join('\n')
}

function runZone(tz) {
  const logFile = join(tmpdir(), `dsh-ir-check-tz-${tz.replace(/[^a-z0-9]+/gi, '_')}-${process.pid}.log`)
  const startedAt = Date.now()
  return new Promise((resolve) => {
    const fd = openSync(logFile, 'w')
    const child = spawn(process.execPath, [runner, '--tz', tz], {
      cwd: root,
      env: { ...process.env, TZ: tz },
      stdio: ['ignore', fd, fd],
    })
    const finish = (extra = {}) => {
      try { closeSync(fd) } catch { /* 已经关过就算了 */ }
      let text = ''
      try { text = readFileSync(logFile, 'utf8') } catch { text = '' }
      resolve({
        tz,
        logFile,
        text,
        seconds: ((Date.now() - startedAt) / 1000).toFixed(1),
        ...extra,
      })
    }
    child.on('error', (error) => finish({ error: String(error?.message ?? error), code: null }))
    child.on('close', (code, signal) => finish({ code, signal }))
  })
}

function summarize(r) {
  const tests = readNumber(r.text, 'tests')
  const pass = readNumber(r.text, 'pass')
  const fail = readNumber(r.text, 'fail')
  const skipped = readNumber(r.text, 'skipped')
  const failed = failedNames(r.text)
  const runnerTz = (r.text.match(/^\[run-tests\] .* TZ=(\S+)/m) ?? [])[1] ?? '?'
  const problems = []
  if (r.error) problems.push(`启动失败：${r.error}`)
  if (r.signal) problems.push(`被信号 ${r.signal} 终止`)
  if (tests === null) problems.push('没读到 node --test 的汇总（测试可能根本没跑起来）')
  if (runnerTz !== r.tz) problems.push(`run-tests 实际 TZ=${runnerTz}，与期望 ${r.tz} 不符（钉时区失效）`)
  if (r.code !== 0 && fail !== 0) problems.push(`退出码 ${r.code} / fail=${fail}`)
  else if (r.code !== 0) problems.push(`退出码 ${r.code}（但 fail=0，可能有用例被取消/异常退出）`)
  const ok = problems.length === 0 && failed.length === 0 && tests !== null && runnerTz === r.tz
  return { ...r, tests, pass, fail, skipped, failed, ok, problems }
}

console.log('[check-timezone] 依次用 3 个时区跑全量测试（只改 TZ 环境变量，不改代码）')

const results = []
for (const tz of ZONES) {
  process.stdout.write(`[check-timezone] ${tz} 运行中…\n`)
  const r = summarize(await runZone(tz))
  results.push(r)
  const nums = `tests ${r.tests ?? '?'} · pass ${r.pass ?? '?'} · fail ${r.fail ?? '?'} · skipped ${r.skipped ?? '?'}`
  console.log(`  TZ=${tz.padEnd(20)} ${nums} · ${r.seconds}s · exit ${r.code ?? '?'}  ${r.ok ? '✅' : '❌'}`)
  if (!r.ok) {
    for (const problem of r.problems) console.log(`    ⚠ ${problem}`)
    if (r.failed.length) {
      console.log('    失败用例（按文件归属看谁该修）：')
      for (const name of r.failed) console.log(`      ✖ ${name}`)
    }
    const details = failingDetails(r.text)
    if (details) {
      console.log('    断言详情（节选）：')
      console.log(details)
    }
    console.log(`    完整日志：${r.logFile}`)
  } else {
    // 绿了就不留临时日志
    rmSync(r.logFile, { force: true })
  }
}

console.log('')
console.log('[check-timezone] 汇总：')
for (const r of results) {
  console.log(`  ${r.tz.padEnd(20)} ${String(r.pass ?? '?').padStart(4)} pass / ${String(r.fail ?? '?').padStart(2)} fail / ${String(r.skipped ?? '?').padStart(2)} skip  ${r.ok ? '✅' : '❌'}`)
}

const failedZones = results.filter((r) => !r.ok)
if (failedZones.length) {
  console.error('')
  console.error(`[check-timezone] 结论：❌ ${failedZones.map((r) => r.tz).join('、')} 不是全绿；修完再看上面的失败用例。`)
  process.exitCode = 1
} else {
  console.log('')
  console.log('[check-timezone] 结论：✅ 三个时区全绿，测试不依赖电脑时区。')
}
