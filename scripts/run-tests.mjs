#!/usr/bin/env node
/**
 * scripts/run-tests.mjs —— 一把跑完全部测试（零依赖，只用 Node 标准库）
 * ============================================================================
 * 为什么不用 "test/*.test.mjs" 通配符写在 package.json 里：
 *   1. 不同 shell 对通配符的处理不一样：POSIX 的 sh 会自己展开，Windows 的 cmd
 *      不展开（能不能跑全看 Node 版本是否支持 glob）。枚举交给脚本，两边一致。
 *   2. 手写文件列表一定会漏：这个仓库就漏过 install / timebase / workdays-validation
 *      三个文件、28 项测试。加了新测试文件忘了登记，等于白写。
 *   3. 枚举后按文件名排序，跑的顺序和输出可对比。
 *
 * 为什么把时区钉死成 Asia/Shanghai（0.1.4 L2）：
 *   `npm test` 的结果不该随"开发者的电脑在哪个时区"变化。0.1.4 复核时同一台机器
 *   TZ=UTC 就红 7 条、TZ=America/New_York 红 6 条 —— 这类问题必须能在 CI/别人电脑上
 *   稳定复现，所以默认用 canonical 时区（北京时间，插件的目标用户时区）。
 *   要自查"换时区还绿不绿"，用 `node scripts/check-timezone.mjs`（内部通过 --tz 传参）；
 *   手动临时换时区也可以：`node scripts/run-tests.mjs --tz UTC`。
 *
 * 退出码直接透传 node --test：0 = 全绿，非 0 = 有失败（CI 里不用额外判断）。
 * 只在 macOS / Linux / Windows 的标准库上工作，不装任何依赖。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const testDir = join(root, 'test')

/** 钉死 Canonical 时区：北京时间（插件目标用户的时区，也是测试夹具的基准） */
const CANONICAL_TZ = 'Asia/Shanghai'

/** 从 --tz=<值> / --tz <值> 读时区；默认 canonical。非法/缺值一律回落到 canonical。 */
function pickTimezone(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i])
    if (arg === '--tz') {
      const next = String(argv[i + 1] ?? '').trim()
      return next || CANONICAL_TZ
    }
    if (arg.startsWith('--tz=')) {
      const value = arg.slice('--tz='.length).trim()
      return value || CANONICAL_TZ
    }
  }
  return CANONICAL_TZ
}

/** 枚举 test/ 下的 *.test.mjs（只取本层，按文件名排序） */
function listTestFiles(dir) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    console.error(`[run-tests] 读不到测试目录 ${dir}：${error?.message ?? error}`)
    process.exit(1)
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map((entry) => entry.name)
    // 默认排序是按码位比较，各平台结果一致；localeCompare 会跟系统语言走，不用
    .sort()
}

const timezone = pickTimezone(process.argv.slice(2))
const files = listTestFiles(testDir).map((name) => relative(root, join(testDir, name)))
if (files.length === 0) {
  console.error(`[run-tests] ${testDir} 下没找到任何 *.test.mjs`)
  process.exit(1)
}

console.log(`[run-tests] Node ${process.version} · TZ=${timezone} · 共 ${files.length} 个测试文件`)

// 用 process.execPath 而不是写 "node"：用户机器上 PATH 里的 node 不一定是当前这个
// （DSH 自带运行时 / 系统 Node 可能不是一回事）。
// 参数用数组传给 spawn、不经过 shell：Windows 和 macOS 上带空格/中文的路径都不用拼引号，
// Ctrl+C 也照常传到子进程。
// 子进程统一使用一次性的 DSH 目录，避免环境中的真实账号覆盖测试夹具。
const home = mkdtempSync(join(tmpdir(), 'dsh-ir-offline-'))
const env = { ...process.env, TZ: timezone }
for (const key of Object.keys(env)) {
  if (/^DSH_(?:ICLOUD_.*|HOME|PROFILE_DIR|SKILLS_DIR|AGENTS_HOME)$/i.test(key)) delete env[key]
}
delete env.DSH_DINGTALK_CALENDAR_MCP_URL
Object.assign(env, {
  DSH_HOME: home, DSH_PROFILE_DIR: join(home, 'profiles', 'desktop'),
  DSH_SKILLS_DIR: join(home, 'skills'), DSH_AGENTS_HOME: join(home, 'agents'),
})
const child = spawn(process.execPath, ['--test', ...files], {
  cwd: root,
  stdio: 'inherit',
  env,
})

child.on('error', (error) => {
  console.error(`[run-tests] 启动 node --test 失败：${error?.message ?? error}`)
  process.exitCode = 1
})

child.on('close', (code, signal) => {
  try { rmSync(home, { recursive: true, force: true }) }
  catch {
    console.error('[run-tests] 测试临时目录清理失败。')
    process.exitCode = 1
    return
  }
  if (signal) {
    console.error(`[run-tests] node --test 被信号 ${signal} 终止`)
    process.exitCode = 1
    return
  }
  // code 为 null 的极端情况按失败处理，别让 CI 误判成绿
  process.exitCode = code ?? 1
})
