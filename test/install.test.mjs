/**
 * 安装器回归测试（不碰真实 profile、不碰真实 iCloud）
 * ============================================================================
 * install.mjs 直接操作 <profile>/package.json 和 junction，改坏了用户的 DSH 起不来，
 * 所以这里把所有动作都放到临时目录里跑一份「复制版」安装脚本，覆盖这些已知事故：
 *   · 仓库被移动/改名后，旧的 junction 悬空 → 重装不该 EEXIST 崩掉
 *   · 卸载不能递归删 user 自己在 node_modules / skills 里加的文件
 *   · 别人的链接、真实的文件/目录，安装和卸载都不许动
 *   · profile/package.json 要原子写，且留 .bak（可解析）
 *   · install.cmd 的批处理必须是 CRLF，并带 Electron 启动器自带 Node 的候选路径
 * ============================================================================
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 维护脚本只 import 其导出的纯函数；脚本的 main() 有 import.meta 守卫，import 不会连 iCloud
import * as acceptanceScript from '../scripts/acceptance-h1.mjs'
import * as captureScript from '../scripts/capture-fixture.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN = 'dsh-icloud-remind'
const nodeExe = process.execPath
const isWin = process.platform === 'win32'

/** Windows 上 junction 的 readlink/realpath 可能带 \\?\ 前缀、大小写也不总一致 */
const norm = (p) => String(p).replace(/^\\\\\?\\/, '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

function lstatOrNull(p) {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

/**
 * 造一个假的 DSH profile：<root>/profiles/desktop/package.json + <root>/skills。
 * 用环境变量 DSH_PROFILE_DIR / DSH_SKILLS_DIR 指过去，安装脚本就不会碰本机真配置。
 */
function makeSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-ir-install-'))
  const profile = join(root, 'profiles', 'desktop')
  const skills = join(root, 'skills')
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
  }, null, 2)}\n`, 'utf8')
  return { root, profile, skills, linkPath: join(profile, 'node_modules', PLUGIN) }
}

/** 复制一份最小安装脚本到临时目录（换目录跑，确保测试不依赖仓库当前位置） */
function copyPlugin(parent) {
  const dir = join(parent, PLUGIN)
  mkdirSync(join(dir, 'skill'), { recursive: true })
  cpSync(join(repo, 'install.mjs'), join(dir, 'install.mjs'))
  cpSync(join(repo, 'install.cmd'), join(dir, 'install.cmd'))
  cpSync(join(repo, 'uninstall.cmd'), join(dir, 'uninstall.cmd'))
  cpSync(join(repo, 'package.json'), join(dir, 'package.json'))
  cpSync(join(repo, 'skill', 'SKILL.md'), join(dir, 'skill', 'SKILL.md'))
  return dir
}

function readPkg(sandbox) {
  return JSON.parse(readFileSync(join(sandbox.profile, 'package.json'), 'utf8'))
}

function backups(sandbox) {
  return readdirSync(sandbox.profile).filter((name) => name.startsWith('package.json.bak-'))
}

function runInstaller(pluginDir, sandbox, extraArgs = []) {
  const r = spawnSync(nodeExe, [join(pluginDir, 'install.mjs'), ...extraArgs], {
    cwd: pluginDir,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, DSH_PROFILE_DIR: sandbox.profile, DSH_SKILLS_DIR: sandbox.skills },
  })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

/** 清掉本机真实的 DSH 环境变量，让测试自己决定 DSH_HOME / DSH_PROFILE_DIR */
function baseEnv() {
  const env = { ...process.env }
  for (const key of ['DSH_HOME', 'DSH_PROFILE_DIR', 'DSH_SKILLS_DIR', 'DSH_AGENTS_HOME']) delete env[key]
  return env
}

function runInstallerEnv(pluginDir, env, extraArgs = []) {
  const r = spawnSync(nodeExe, [join(pluginDir, 'install.mjs'), ...extraArgs], {
    cwd: pluginDir,
    encoding: 'utf8',
    timeout: 60_000,
    env,
  })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

/** 在 <home> 下造一个能通过「profile 存在性验证」的 profile，返回 profile 目录 */
function makeProfileIn(home) {
  const profile = join(home, 'profiles', 'desktop')
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [] } },
  }, null, 2)}\n`, 'utf8')
  return profile
}

/**
 * 断言 profile 里记录的 link: 路径确实指向 expectedDir。
 * 不直接比字符串：macOS 上 /var 与 /private/var、Windows 的 junction 解析都可能不同，
 * 比 realpath 等价才可移植（2026-11-14 审查 M4 附带项）。
 */
function assertLinkSpec(pkg, expectedDir, label = '') {
  const spec = pkg.dependencies[PLUGIN]
  assert.ok(typeof spec === 'string' && spec.startsWith('link:'), `${label} dependencies 里应当是 link: 规格，实际：${spec}`)
  const recorded = spec.slice('link:'.length)
  assert.equal(norm(realpathSync(recorded)), norm(realpathSync(expectedDir)), `${label} link: 应指向插件目录`)
}

function cleanup(t, sandbox) {
  t.after(() => rmSync(sandbox.root, { recursive: true, force: true }))
}

test('安装器：全新安装建链接、登记 profile、装 skill，且原子写留 .bak', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const before = readFileSync(join(sb.profile, 'package.json'), 'utf8')
  const src = copyPlugin(join(sb.root, 'src'))

  const r = runInstaller(src, sb)
  assert.equal(r.status, 0, `安装应当成功：\n${r.stdout}\n${r.stderr}`)

  const st = lstatOrNull(sb.linkPath)
  assert.ok(st?.isSymbolicLink(), '应当在 node_modules 下建一个链接（Windows 上是 junction）')
  assert.equal(norm(realpathSync(sb.linkPath)), norm(realpathSync(src)), '链接要指回插件目录')

  const pkg = readPkg(sb)
  assertLinkSpec(pkg, src)
  assert.ok(pkg.dsh.profile.bundles.includes(PLUGIN), '要写进 dsh.profile.bundles，否则 DSH 不加载')
  assert.ok(existsSync(join(sb.skills, 'icloud-remind', 'SKILL.md')), 'skill 应当装上')

  // 原子写：写完后 JSON 能解析、没有临时文件残留、备份内容就是改之前那份
  const baks = backups(sb)
  assert.equal(baks.length, 1, '本轮只该留一份 .bak 备份')
  assert.equal(readFileSync(join(sb.profile, baks[0]), 'utf8'), before, '.bak 应当保存改动前的原文')
  assert.ok(!readdirSync(sb.profile).some((name) => name.endsWith('.tmp')), '不该留下临时文件')
})

test('安装器：仓库搬家后旧链接悬空，重装能自愈（不再 EEXIST）', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const src = copyPlugin(join(sb.root, 'old'))
  assert.equal(runInstaller(src, sb).status, 0)

  // 搬家：old/dsh-icloud-remind → new/dsh-icloud-remind（目录同名、父目录变了，模拟"仓库移走"）
  const movedParent = join(sb.root, 'new')
  mkdirSync(movedParent, { recursive: true })
  const moved = join(movedParent, PLUGIN)
  renameSync(src, moved)

  // 复现事故条件：existsSync 对悬空链接返回 false，但 symlinkSync 会 EEXIST
  assert.equal(existsSync(sb.linkPath), false, '搬走后旧链接应当"看不见"')
  assert.ok(lstatOrNull(sb.linkPath)?.isSymbolicLink(), '但它确实还占着位置（这就是 EEXIST 的来源）')

  const r = runInstaller(moved, sb)
  assert.equal(r.status, 0, `悬空链接重装应当成功：\n${r.stdout}\n${r.stderr}`)
  assert.match(r.stdout, /悬空链接/, '应当认出并说明这是悬空链接')
  assert.equal(norm(realpathSync(sb.linkPath)), norm(realpathSync(moved)), '链接应改指新位置')
  assertLinkSpec(readPkg(sb), moved)
})

test('安装器：重复安装幂等，不重复写 profile、不重复备份', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const src = copyPlugin(join(sb.root, 'src'))
  assert.equal(runInstaller(src, sb).status, 0)
  const bakCount = backups(sb).length

  const r = runInstaller(src, sb)
  assert.equal(r.status, 0)
  assert.equal(backups(sb).length, bakCount, '没有改动就不该再写备份')
  assert.match(r.stdout, /已经是安装状态/)
})

test('安装器：链接位置是真实目录时拒绝安装，且绝不删里面的东西', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const src = copyPlugin(join(sb.root, 'src'))
  mkdirSync(join(sb.profile, 'node_modules'), { recursive: true })
  mkdirSync(sb.linkPath, { recursive: true })
  writeFileSync(join(sb.linkPath, '用户文件.txt'), '别删我', 'utf8')

  const r = runInstaller(src, sb)
  assert.notEqual(r.status, 0, '真实目录占着位置时应当报错退出')
  assert.match(r.stderr, /已存在但不是链接/)
  assert.equal(readFileSync(join(sb.linkPath, '用户文件.txt'), 'utf8'), '别删我', '用户的文件必须还在')
})

test('安装器：链接指向别处时拒绝安装，也不动那个链接', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const other = join(sb.root, 'other-tool')
  mkdirSync(other, { recursive: true })
  writeFileSync(join(other, 'keep.txt'), 'x', 'utf8')
  mkdirSync(join(sb.profile, 'node_modules'), { recursive: true })
  symlinkSync(other, sb.linkPath, isWin ? 'junction' : 'dir')
  const src = copyPlugin(join(sb.root, 'src'))

  const r = runInstaller(src, sb)
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /指向别处/)
  assert.equal(norm(realpathSync(sb.linkPath)), norm(realpathSync(other)), '别人的链接不许改')
})

test('安装器：悬空但认不出归属的链接也拒绝安装（不乱删）', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const vendor = join(sb.root, 'vendor', 'unknown-tool')
  mkdirSync(vendor, { recursive: true })
  mkdirSync(join(sb.profile, 'node_modules'), { recursive: true })
  symlinkSync(vendor, sb.linkPath, isWin ? 'junction' : 'dir')
  rmSync(vendor, { recursive: true, force: true }) // 目标消失，链接悬空、名字也不是本插件

  const src = copyPlugin(join(sb.root, 'src'))
  const r = runInstaller(src, sb)
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /悬空链接/)
  assert.ok(lstatOrNull(sb.linkPath)?.isSymbolicLink(), '认不出归属时不许删链接')
})

test('卸载：只删本插件链接和 skill 文件，用户自己加的东西原样保留', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const src = copyPlugin(join(sb.root, 'src'))
  assert.equal(runInstaller(src, sb).status, 0)

  // 用户自己加的东西：node_modules 下的别的包、skill 目录里的笔记、skills 根目录的别的技能
  const userPkg = join(sb.profile, 'node_modules', 'user-pkg')
  mkdirSync(userPkg, { recursive: true })
  writeFileSync(join(userPkg, 'index.js'), '// 我自己写的', 'utf8')
  const userSkill = join(sb.skills, 'icloud-remind', '我的笔记.md')
  writeFileSync(userSkill, '不能删', 'utf8')
  writeFileSync(join(sb.skills, '别的技能.md'), '不能删', 'utf8')

  const r = runInstaller(src, sb, ['--uninstall'])
  assert.equal(r.status, 0, `卸载应当成功：\n${r.stdout}\n${r.stderr}`)

  assert.equal(lstatOrNull(sb.linkPath), null, '本插件的链接要删掉')
  assert.equal(existsSync(join(sb.skills, 'icloud-remind', 'SKILL.md')), false, '本插件的 SKILL.md 要删掉')
  assert.ok(existsSync(userSkill), 'skill 目录里用户自己的文件不能删')
  assert.ok(existsSync(join(userPkg, 'index.js')), 'node_modules 里别的包不能删')
  assert.ok(existsSync(join(sb.skills, '别的技能.md')), '其它技能不能删')
  assert.match(r.stdout, /保留不删/, '目录非空时应当说明保留')

  const pkg = readPkg(sb)
  assert.ok(!(PLUGIN in pkg.dependencies))
  assert.ok(!pkg.dsh.profile.bundles.includes(PLUGIN))
  assert.ok(backups(sb).length >= 1, '卸载改 profile 也要留备份')
})

test('卸载：链接位置是真实目录时只跳过、不递归删', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  // 手工造一个"已登记但链接位置被用户自己的目录占了"的状态
  const pkg = readPkg(sb)
  pkg.dependencies[PLUGIN] = `link:${join(sb.root, 'gone').replace(/\\/g, '/')}`
  pkg.dsh.profile.bundles.push(PLUGIN)
  writeFileSync(join(sb.profile, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  mkdirSync(join(sb.profile, 'node_modules'), { recursive: true })
  mkdirSync(sb.linkPath, { recursive: true })
  writeFileSync(join(sb.linkPath, '我的东西.txt'), '保留', 'utf8')

  const src = copyPlugin(join(sb.root, 'src'))
  const r = runInstaller(src, sb, ['--uninstall'])
  assert.equal(r.status, 0)
  assert.match(r.stdout, /真实文件\/目录/)
  assert.equal(readFileSync(join(sb.linkPath, '我的东西.txt'), 'utf8'), '保留')
  assert.ok(!(PLUGIN in readPkg(sb).dependencies), 'profile 登记还是要清掉')
})

/** 复制一份"旧版本"插件目录（带 package.json，升级检测要用它认包名） */
function copyOldPlugin(parent) {
  const dir = copyPlugin(parent)
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: PLUGIN, version: '0.0.1', private: true,
  }, null, 2)}\n`, 'utf8')
  return dir
}

test('升级：从新目录安装时，三者一致才把旧版本链接自动改指新目录', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const oldSrc = copyOldPlugin(join(sb.root, 'old'))
  // 模拟"旧版本已经装过"：链接和 profile 里都是旧目录
  assert.equal(runInstaller(oldSrc, sb).status, 0)
  assert.equal(norm(realpathSync(sb.linkPath)), norm(realpathSync(oldSrc)))

  const newSrc = copyOldPlugin(join(sb.root, 'new'))
  const r = runInstaller(newSrc, sb)
  assert.equal(r.status, 0, `升级应当成功：\n${r.stdout}\n${r.stderr}`)
  assert.match(r.stdout, /旧版本链接/, '应当说明识别到了旧版本链接')
  assert.match(r.stdout, /升级/, '应当说明判定为升级')
  assert.equal(norm(realpathSync(sb.linkPath)), norm(realpathSync(newSrc)), '链接要改指新目录')
  assertLinkSpec(readPkg(sb), newSrc)
  assert.ok(existsSync(join(sb.skills, 'icloud-remind', 'SKILL.md')), 'skill 也要跟着新版本更新')
})

test('升级：链接目标不是本插件（包名不同）时报错并给升级步骤，不动链接', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const oldSrc = copyPlugin(join(sb.root, 'old'))
  // 包名不是本插件 → 三者不一致，绝不能自动覆盖
  assert.equal(runInstaller(oldSrc, sb).status, 0)
  writeFileSync(join(oldSrc, 'package.json'), `${JSON.stringify({ name: 'some-other-plugin' }, null, 2)}\n`, 'utf8')

  const newSrc = copyOldPlugin(join(sb.root, 'new'))
  const r = runInstaller(newSrc, sb)
  assert.notEqual(r.status, 0, '认不出来就必须报错退出')
  assert.match(r.stderr, /认不出/, '要说清为什么没动它')
  assert.match(r.stderr, /旧版本/, '要提到升级场景')
  assert.match(r.stderr, /--uninstall/, '要给出"先到旧目录卸载"的具体命令')
  assert.match(r.stderr, /重启 DSH/, '步骤里要有重启')
  // 陌生链接原样保留
  assert.equal(norm(realpathSync(sb.linkPath)), norm(realpathSync(oldSrc)), '不许覆盖陌生链接')
})

test('升级：旧链接包名对、但 profile 登记对不上时报错（不自动升级）', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const oldSrc = copyOldPlugin(join(sb.root, 'old'))
  assert.equal(runInstaller(oldSrc, sb).status, 0)
  // 篡改 profile 里的登记，让它和链接目标不一致
  const pkg = readPkg(sb)
  pkg.dependencies[PLUGIN] = `link:${join(sb.root, 'somewhere-else').replace(/\\/g, '/')}`
  writeFileSync(join(sb.profile, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')

  const newSrc = copyOldPlugin(join(sb.root, 'new'))
  const r = runInstaller(newSrc, sb)
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /不一致|认不出/)
  assert.match(r.stderr, /--uninstall/)
  assert.equal(norm(realpathSync(sb.linkPath)), norm(realpathSync(oldSrc)), '拿不准时不动链接')
})

test('升级：从新目录卸载能删掉旧版本链接（按三者一致判定）', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const oldSrc = copyOldPlugin(join(sb.root, 'old'))
  assert.equal(runInstaller(oldSrc, sb).status, 0)
  const newSrc = copyOldPlugin(join(sb.root, 'new'))

  const r = runInstaller(newSrc, sb, ['--uninstall'])
  assert.equal(r.status, 0, `从新目录卸载应当成功：\n${r.stdout}\n${r.stderr}`)
  assert.match(r.stdout, /旧版本链接/, '应当说明删的是旧版本链接')
  assert.equal(lstatOrNull(sb.linkPath), null, '旧版本链接要删掉')
  assert.ok(!(PLUGIN in readPkg(sb).dependencies), 'profile 登记也要清掉')
})

test('安装器：DSH_HOME 失效时明确报错，绝不静默装到自动探测的 profile', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const userHome = join(sb.root, 'user-home')
  const decoyProfile = makeProfileIn(join(userHome, '.dsh')) // 自动探测本来能找到这个
  const staleHome = join(sb.root, 'stale-dsh-home')
  mkdirSync(staleHome, { recursive: true }) // 目录存在，但没有 profiles/desktop
  const src = copyPlugin(join(sb.root, 'src'))

  const r = runInstallerEnv(src, {
    ...baseEnv(),
    DSH_HOME: staleHome,
    USERPROFILE: userHome,
    HOME: userHome,
    DSH_SKILLS_DIR: sb.skills,
  })

  assert.notEqual(r.status, 0, '显式 DSH_HOME 无效时必须报错退出')
  assert.match(r.stderr, /DSH_HOME/, '报错要点名是 DSH_HOME 的问题')
  assert.match(r.stderr, /没有「desktop」profile/, '要说清是"这个目录里没有 desktop profile"')
  assert.match(r.stderr, /DSH_PROFILE_DIR|删掉 DSH_HOME/, '要给出修正方式')

  // 自动探测明明能找到 ~/.dsh，但不能因为它存在就偷偷装过去（那会"看起来装好了"）
  const decoyPkg = JSON.parse(readFileSync(join(decoyProfile, 'package.json'), 'utf8'))
  assert.ok(!(PLUGIN in (decoyPkg.dependencies || {})), '不能静默写到自动探测到的 profile')
  assert.equal(existsSync(join(decoyProfile, 'node_modules', PLUGIN)), false)
})

test('安装器：没设 DSH_HOME 时自动探测 ~/.dsh 里的有效 profile', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const userHome = join(sb.root, 'user-home')
  const profile = makeProfileIn(join(userHome, '.dsh'))
  const src = copyPlugin(join(sb.root, 'src'))

  const r = runInstallerEnv(src, {
    ...baseEnv(),
    USERPROFILE: userHome,
    HOME: userHome,
    DSH_SKILLS_DIR: sb.skills,
  })

  assert.equal(r.status, 0, `自动探测应当成功：\n${r.stdout}\n${r.stderr}`)
  assert.ok(lstatOrNull(join(profile, 'node_modules', PLUGIN))?.isSymbolicLink(), '应当在探测到的 profile 里建链接')
  assertLinkSpec(JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8')), src)
})

test('安装器：DSH_HOME 有效时只写它指定的那个 profile', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const chosenHome = join(sb.root, 'chosen-home')
  const chosenProfile = makeProfileIn(chosenHome)
  const userHome = join(sb.root, 'user-home')
  const otherProfile = makeProfileIn(join(userHome, '.dsh')) // 另一个有效 profile，不该被碰
  const src = copyPlugin(join(sb.root, 'src'))

  const r = runInstallerEnv(src, {
    ...baseEnv(),
    DSH_HOME: chosenHome,
    USERPROFILE: userHome,
    HOME: userHome,
    DSH_SKILLS_DIR: sb.skills,
  })

  assert.equal(r.status, 0, `DSH_HOME 有效时应当成功：\n${r.stdout}\n${r.stderr}`)
  assertLinkSpec(JSON.parse(readFileSync(join(chosenProfile, 'package.json'), 'utf8')), src)
  assert.equal(existsSync(join(otherProfile, 'node_modules', PLUGIN)), false, '不许静默写到多个 profile')
})

test('安装器：DSH_PROFILE_DIR 指向不存在的目录时明确报错', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const src = copyPlugin(join(sb.root, 'src'))
  const missing = join(sb.root, 'no-such-profile')

  const r = runInstallerEnv(src, {
    ...baseEnv(),
    DSH_PROFILE_DIR: missing,
    DSH_SKILLS_DIR: sb.skills,
  })

  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /DSH_PROFILE_DIR/, '报错要点名是 DSH_PROFILE_DIR 的问题')
  assert.match(r.stderr, /不存在/, '要说清目录不存在')
})

test('安装器：--skill-only 不需要 profile（DSH_HOME 失效也能补装 skill）', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const src = copyPlugin(join(sb.root, 'src'))
  const staleHome = join(sb.root, 'stale-dsh-home')
  mkdirSync(staleHome, { recursive: true })

  const r = runInstallerEnv(src, {
    ...baseEnv(),
    DSH_HOME: staleHome,
    USERPROFILE: join(sb.root, 'user-home'),
    HOME: join(sb.root, 'user-home'),
    DSH_SKILLS_DIR: sb.skills,
  }, ['--skill-only'])

  assert.equal(r.status, 0, `--skill-only 不该被失效的 DSH_HOME 挡住：\n${r.stdout}\n${r.stderr}`)
  assert.ok(existsSync(join(sb.skills, 'icloud-remind', 'SKILL.md')))
})

test('技能目录：识别 DSH_AGENTS_HOME，并优先使用显式的 DSH_SKILLS_DIR', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const src = copyPlugin(join(sb.root, 'src'))
  const env = {
    ...baseEnv(), USERPROFILE: sb.root, HOME: sb.root, DSH_HOME: sb.root,
    DSH_PROFILE_DIR: sb.profile, DSH_AGENTS_HOME: '~/shared-agents',
  }
  const run = (overrides) => runInstallerEnv(src, { ...env, ...overrides }, ['--skill-only'])
  const shared = join(sb.root, 'shared-agents', 'skills', 'icloud-remind', 'SKILL.md')
  assert.equal(run({ DSH_SKILLS_DIR: sb.skills }).status, 0)
  assert.ok(existsSync(join(sb.skills, 'icloud-remind', 'SKILL.md')))
  assert.ok(!existsSync(shared))
  assert.equal(run({}).status, 0)
  assert.ok(existsSync(shared))
  assert.ok(!existsSync(join(sb.root, '.agents')))
})

test('安装器：定制 SKILL.md 含同名作者及工具名，补装、安装或卸载都应保留', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const src = copyPlugin(join(sb.root, 'src'))
  const dir = join(sb.skills, 'icloud-remind')
  mkdirSync(dir, { recursive: true })
  const custom = 'author: dsh-icloud-remind\n自定义 icloud_remind。只处理本人对话。\n'
  const file = join(dir, 'SKILL.md')
  writeFileSync(file, custom)
  for (const args of [['--skill-only'], [], ['--uninstall']]) {
    const r = runInstaller(src, sb, args)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /保留已有技能/)
    assert.equal(readFileSync(file, 'utf8'), custom)
    assert.deepEqual(readdirSync(dir), ['SKILL.md'])
  }
})

test('技能校验：允许更新原件，保留用户后改的版本和损坏的安装记录', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const src = copyPlugin(join(sb.root, 'src'))
  const dir = join(sb.skills, 'icloud-remind')
  const file = join(dir, 'SKILL.md')
  const receipt = join(dir, '.' + PLUGIN + '.json')
  const install = (...flags) => runInstaller(src, sb, ['--skill-only', ...flags])
  assert.equal(install('--dry-run').status, 0)
  assert.ok(!existsSync(dir))
  assert.equal(install().status, 0)
  const first = readFileSync(file, 'utf8')
  const next = first + '\n更新内容'
  writeFileSync(join(src, 'skill', 'SKILL.md'), next)
  assert.equal(install().status, 0)
  assert.equal(readFileSync(file, 'utf8'), next)
  const custom = next + '\n用户自己的改动'
  writeFileSync(file, custom)
  assert.equal(install().status, 0)
  assert.equal(runInstaller(src, sb, ['--uninstall']).status, 0)
  assert.equal(readFileSync(file, 'utf8'), custom)
  writeFileSync(receipt, 'invalid')
  assert.equal(install().status, 0)
  assert.equal(readFileSync(file, 'utf8'), custom)
  assert.equal(readFileSync(receipt, 'utf8'), 'invalid')
})

test('安装器：--no-skill 对安装和卸载均生效，不能搭配 --skill-only', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const src = copyPlugin(join(sb.root, 'src'))
  assert.notEqual(runInstaller(src, sb, ['--skill-only', '--no-skill']).status, 0)
  assert.equal(runInstaller(src, sb, ['--no-skill']).status, 0)
  assert.ok(!existsSync(sb.skills))
  assert.equal(runInstaller(src, sb, ['--skill-only']).status, 0)
  assert.equal(runInstaller(src, sb, ['--uninstall', '--no-skill']).status, 0)
  assert.ok(!existsSync(sb.linkPath))
  assert.ok(existsSync(join(sb.skills, 'icloud-remind', 'SKILL.md')))
})

test('升级：阻止版本回退，包括正式版退到同号 beta，拒绝时不改链接、技能和配置', (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const installed = copyPlugin(join(sb.root, 'stable'))
  const incoming = copyPlugin(join(sb.root, 'incoming'))
  const version = (dir, value) => writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: PLUGIN, version: value }))
  version(installed, '0.2.4')
  assert.equal(runInstaller(installed, sb).status, 0)
  const before = readPkg(sb)
  const skill = join(sb.skills, 'icloud-remind', 'SKILL.md')
  const contents = readFileSync(skill, 'utf8')
  writeFileSync(join(incoming, 'skill', 'SKILL.md'), '旧版内容')
  for (const [current, older] of [['0.2.4', '0.2.4-beta'], ['0.2.10', '0.2.9'], ['0.2.4-beta.10', '0.2.4-beta.2']]) {
    version(installed, current)
    version(incoming, older)
    const r = runInstaller(incoming, sb)
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /降级/)
    assert.deepEqual(readPkg(sb), before)
    assert.equal(norm(realpathSync(sb.linkPath)), norm(realpathSync(installed)))
    assert.equal(readFileSync(skill, 'utf8'), contents)
  }
  version(incoming, '0.2.4')
  assert.equal(runInstaller(incoming, sb).status, 0)
  assertLinkSpec(readPkg(sb), incoming)
})

test('install.cmd：CRLF 行尾（LF 会让 if/for 块解析失败）且带 Electron 自带 Node 的候选', () => {
  const text = readFileSync(join(repo, 'install.cmd'), 'utf8')
  const lf = (text.match(/\n/g) || []).length
  const crlf = (text.match(/\r\n/g) || []).length
  assert.equal(lf, crlf, 'install.cmd 必须是 CRLF 行尾：cmd.exe 对 LF 的 if/for 多行块会解析错')
  assert.match(text, /primary-runtime\\dependencies\\node\\bin\\node\.exe/, '要探测 Electron 启动器自带的 node')
  assert.match(text, /DSH_DESKTOP_NODE_EXECUTABLE/, '从 DSH 里启动的终端会直接给 node 路径，优先用')
  assert.match(text, /Programs\\DeepSeek Harness/, '要覆盖官方默认安装位置')
  assert.match(text, /dsh-runtimes/, '还要保留 DSH_HOME 下的托管运行时')
  assert.match(text, /设置.*桌面/, '找不到 node 时要指路：设置→桌面')
  assert.match(text, /dsh-runtimes\\dsh-primary-runtime/)
  assert.match(text, /install\.mjs" %\*/)
  const uninstall = readFileSync(join(repo, 'uninstall.cmd'), 'utf8')
  assert.doesNotMatch(uninstall, /(?<!\r)\n/)
  assert.match(uninstall, /install\.cmd" --uninstall %\*/)
  assert.match(uninstall, /exit \/b %RC%/)
})

test('install.cmd：找不到 Node 时给出明确指引（设置→桌面）并退出 1', {
  skip: isWin ? false : '仅 Windows 批处理',
}, (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const src = copyPlugin(join(sb.root, 'src'))
  const cmdPath = join(src, 'install.cmd')
  // 隔离自动发现的运行时和 Electron 安装目录。
  const fake = join(sb.root, 'no-such-dir')
  let text = readFileSync(cmdPath, 'utf8')
  text = text
    .replace(/for %%D in \(C: D: E: F:\)/, 'for %%D in (Z:)')
    .replace(/for %%R in \([^\r\n]+\) do/, `for %%R in ("${fake}") do`)
    .replaceAll('%%D\\', `${fake}\\`)
    .replaceAll('node.exe', 'no-such-node-for-test.exe')
  writeFileSync(cmdPath, text, 'utf8')

  const r = spawnSync('cmd.exe', ['/d', '/c', cmdPath], {
    encoding: 'utf8',
    input: '\r\n',
    timeout: 60_000,
    windowsHide: true,
    env: {
      ...process.env,
      PATH: `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}`,
      USERPROFILE: join(sb.root, 'fake-user'),
      DSH_HOME: join(sb.root, 'fake-home'),
      DSH_DESKTOP_NODE_EXECUTABLE: '', // 保证"这台机器没有 node"的前提不被继承的环境变量破坏
      DSH_PROFILE_DIR: sb.profile,
      DSH_SKILLS_DIR: sb.skills,
    },
  })
  assert.equal(r.status, 1, '找不到 node 应当非零退出')
  assert.match(r.stdout, /Node\.js 22\+ required/)
  // 提示里「设置 -> 桌面」那一行的原文由上面的静态测试锁；这里不查 stdout：
  // 无控制台的 cmd（windowsHide）里 chcp 65001 不生效，UTF-8 批处理个别中文行会被吞，
  // 真实用户双击运行（有控制台）不受影响。
})

test('install.cmd：能找到 DSH 自带的 Node 并完成安装（临时 profile）', {
  skip: isWin ? false : '仅 Windows 批处理',
}, (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const src = copyPlugin(join(sb.root, 'src'))
  const r = spawnSync('cmd.exe', ['/d', '/c', join(src, 'install.cmd')], {
    encoding: 'utf8',
    input: '\r\n', // 应付批处理最后的 pause
    timeout: 90_000,
    windowsHide: true,
    env: { ...baseEnv(), DSH_DESKTOP_NODE_EXECUTABLE: nodeExe, DSH_PROFILE_DIR: sb.profile, DSH_SKILLS_DIR: sb.skills },
  })
  assert.equal(r.status, 0, `install.cmd 应当成功：\n${r.stdout}\n${r.stderr}`)
  assert.match(r.stdout, /\[1\/2\]/, '应当打印到第 1 步')
  assert.match(r.stdout, /\[2\/2\]/, '应当打印到第 2 步（说明真找到 node 并跑完了 install.mjs）')
  assert.ok(lstatOrNull(sb.linkPath)?.isSymbolicLink(), 'install.cmd 最终也要把链接建好')
  assertLinkSpec(readPkg(sb), src)
})

test('批处理：路径含空格与感叹号，安装和卸载透传参数、失败及干跑退出码', {
  skip: isWin ? false : '仅 Windows 批处理',
}, (t) => {
  const sb = makeSandbox()
  cleanup(t, sb)
  const src = copyPlugin(join(sb.root, '目录 ! with spaces'))
  const run = (file, args, profile = sb.profile) => spawnSync('cmd.exe', ['/d', '/c', file, ...args], {
    cwd: src,
    encoding: 'utf8', input: '\r\n', timeout: 30_000, windowsHide: true,
    env: { ...baseEnv(), DSH_DESKTOP_NODE_EXECUTABLE: nodeExe, DSH_PROFILE_DIR: profile, DSH_SKILLS_DIR: sb.skills },
  })
  for (const file of ['install.cmd', 'uninstall.cmd']) {
    const dry = run(file, ['--dry-run', '--no-skill'])
    assert.equal(dry.status, 0, dry.stderr)
    assert.match(dry.stdout, /\[2\/2\] OK/)
    assert.equal(backups(sb).length, 0)
    assert.ok(!existsSync(sb.linkPath))
    assert.ok(!existsSync(sb.skills))
    const fail = run(file, ['--no-skill'], join(sb.root, 'missing'))
    assert.equal(fail.status, 1, fail.stderr)
    assert.doesNotMatch(fail.stdout, /\[2\/2\] OK/)
  }
})

/* ───────────── 维护脚本（真机验收 / 抓 fixture）的安全边界 ───────────── */
// 这两个脚本只在维护时用，但 2026-11-14 复核发现它们会回退到用户自己的日历、
// 按标题清扫既有条目、从 VTIMEZONE 拿 DTSTART。这里把纯函数层的行为锁住。

const VEVENT_WITH_VTIMEZONE = [
  'BEGIN:VCALENDAR',
  'BEGIN:VTIMEZONE',
  'TZID:Asia/Shanghai',
  'BEGIN:STANDARD',
  'DTSTART:19700101T000000', // 时区规则里的 1970 值：绝不能当成事件时间
  'RRULE:FREQ=YEARLY;BYMONTH=1;BYDAY=1SU',
  'END:STANDARD',
  'END:VTIMEZONE',
  'BEGIN:VEVENT',
  'UID:probe-1',
  'DTSTART;TZID=Asia/Shanghai:20261117T073000',
  'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=MO',
  'SUMMARY:探针',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n')

test('维护脚本：DTSTART 只从 VEVENT 取（不拿 VTIMEZONE 里的 1970 值）', () => {
  const line = acceptanceScript.eventProp(VEVENT_WITH_VTIMEZONE, 'DTSTART')
  assert.match(String(line), /TZID=Asia\/Shanghai:20261117T073000/, `拿错行了：${line}`)
  const parsed = acceptanceScript.icsDate(line)
  assert.equal(parsed.year, 2026)
  assert.equal(parsed.hour, 7)
  assert.equal(parsed.minute, 30)
  assert.equal(parsed.tzid, 'Asia/Shanghai')
})

test('维护脚本：按月展开用真实 BYMONTHDAY，断言完整日期 + 小时', () => {
  const byMonthDay = acceptanceScript.parseByMonthDay('FREQ=MONTHLY;BYMONTHDAY=1')
  assert.deepEqual(byMonthDay, [1])
  const expanded = acceptanceScript.expandMonthly({ year: 2026, month: 12, day: 1, hour: 0, minute: 30 }, byMonthDay[0], 4)
  assert.deepEqual(expanded.map((d) => d.date), ['2026-12-01', '2027-01-01', '2027-02-01', '2027-03-01'])
  assert.ok(expanded.every((d) => d.hour === 0 && d.minute === 30), '小时/分钟也要断言（本地钟面）')

  const weekly = acceptanceScript.expandWeekly(
    { year: 2026, month: 11, day: 17, hour: 7, minute: 30 },
    acceptanceScript.parseByDay('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=MO'),
    5,
  )
  assert.deepEqual(weekly.map((d) => `${d.date} ${d.weekday}`),
    ['2026-11-17 TU', '2026-11-18 WE', '2026-11-19 TH', '2026-11-20 FR', '2026-11-23 MO'])
  assert.ok(!weekly.some((d) => d.weekday === 'SA'), '周六绝不能出现')
})

test('维护脚本：专用日历只认精确 href / 精确同名唯一，绝不回退到「个人」', () => {
  const calendars = [
    { name: '个人', href: 'https://x/calendars/personal/' },
    { name: 'DSH 提醒', href: 'https://x/calendars/dsh/' },
  ]
  // 有日历地址绑定：精确命中
  const bound = acceptanceScript.resolveDedicated(calendars, { calendar: 'DSH 提醒', calendarHref: 'https://x/calendars/dsh/' })
  assert.equal(bound.ok, true)
  assert.equal(bound.calendar.name, 'DSH 提醒')
  // 没有专用日历：必须失败，不能拿「个人」顶上
  const missing = acceptanceScript.resolveDedicated([calendars[0]], { calendar: 'DSH 提醒' })
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /绝不回退/)
  // 同名多个：不猜
  const ambiguous = acceptanceScript.resolveDedicated([
    { name: 'DSH 提醒', href: 'a' }, { name: 'DSH 提醒', href: 'b' },
  ], { calendar: 'DSH 提醒' })
  assert.equal(ambiguous.ok, false)
  assert.match(ambiguous.reason, /无法确定/)
  // 绑定的 href 不在了：失败，也不回退
  const staleBind = acceptanceScript.resolveDedicated(calendars, { calendar: 'DSH 提醒', calendarHref: 'https://x/calendars/gone/' })
  assert.equal(staleBind.ok, false)
})

const PROBE_ICS = [
  'BEGIN:VCALENDAR',
  'BEGIN:VEVENT',
  'UID:dsh-aaaa1111-bbbb22',
  'DTSTART;TZID=Asia/Shanghai:20270101T090000',
  'SUMMARY:【契约探针】跨年工作日',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n')
const OTHER_ICS = [
  'BEGIN:VCALENDAR',
  'BEGIN:VEVENT',
  'UID:someone-else',
  'DTSTART:20270102T090000',
  'SUMMARY:别人的会 user@example.com',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n')

function makeReportXml(blocks) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return '<?xml version="1.0" encoding="utf-8"?>'
    + '<d:multistatus xmlns:d="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">'
    + blocks.map(({ href, ics }) => '<d:response><d:href>' + href + '</d:href><d:propstat><d:prop>'
      + `<d:getetag>"e"</d:getetag><cal:calendar-data>${esc(ics)}</cal:calendar-data>`
      + '</d:prop></d:propstat></d:response>').join('')
    + '</d:multistatus>'
}

test('维护脚本：抓 fixture 只保留本次新建资源的 response，并脱敏自检', () => {
  const report = makeReportXml([
    { href: '/12345678/calendars/dsh-cal/dsh-aaaa1111-bbbb22.ics', ics: PROBE_ICS },
    { href: '/12345678/calendars/dsh-cal/someone-else.ics', ics: OTHER_ICS },
  ])
  const picked = captureScript.pickProbeResponses(report, ['dsh-aaaa1111-bbbb22'])
  assert.equal(picked.total, 2)
  assert.equal(picked.kept.length, 1, '只留本次探针那条')
  assert.deepEqual(picked.missing, [])

  const rebuilt = captureScript.rebuildMultistatus(report, picked.kept)
  const sanitized = captureScript.sanitizeReport(rebuilt)
  const check = captureScript.checkFixture(sanitized, rebuilt)
  assert.equal(check.ok, true, `自检应当通过：${JSON.stringify(check.checks)}`)
  assert.ok(!sanitized.includes('user@example.com'), '别人的邮箱/标题绝不能进 fixture')
  assert.ok(sanitized.includes('SUMMARY:【契约探针】跨年工作日'))
  assert.ok(sanitized.includes('20270101T090000'), '时间戳不能被脱敏误伤')
  assert.ok(sanitized.includes('/ACCOUNT/calendars/CALENDAR/'), '账号段/日历段要脱敏')
})

test('维护脚本：不再使用 pickCalendar 回退、不按标题前缀清扫既有条目', () => {
  const h1 = readFileSync(new URL('../scripts/acceptance-h1.mjs', import.meta.url), 'utf8')
  const capture = readFileSync(new URL('../scripts/capture-fixture.mjs', import.meta.url), 'utf8')
  for (const [name, src] of [['acceptance-h1.mjs', h1], ['capture-fixture.mjs', capture]]) {
    assert.ok(!/\bpickCalendar\s*\(/.test(src), `${name} 不能再调 pickCalendar（会回退到「个人 / Personal」）`)
    // 清理只传本次成功写入的地址与 UID。清理前再校验身份。
    assert.ok(!/\.filter\([^)]*includes\(TAG\)/.test(src), `${name} 不能用标题前缀过滤待清理条目`)
    assert.match(src, /deleteCreated\(client, target\.href, created\)/, `${name} 只清理本次写入的事件`)
    assert.match(src, /deleteEvent\(collectionHref, href, \{ uid \}\)/, `${name} 清理前应校验 UID`)
    assert.ok(!/from\s+'\.\/lib\//.test(src), `${name} 的 import 路径必须从 scripts/ 出发写 ../lib/`)
    assert.match(src, /from '\.\.\/lib\/caldav\.mjs'/, `${name} 应当 import ../lib/caldav.mjs`)
  }
  assert.match(h1, /process\.exitCode = 1/, '断言/清理失败必须 exit 非 0')
  assert.match(capture, /process\.exitCode = 1/, '采集/自检失败必须 exit 非 0')
})

test('维护脚本：fixture 自检能挡住非探针标题 / 邮箱 / 时间戳被误伤', () => {
  const badTitle = makeReportXml([
    { href: '/12345678/calendars/dsh-cal/a.ics', ics: PROBE_ICS },
    { href: '/12345678/calendars/dsh-cal/b.ics', ics: OTHER_ICS },
  ])
  assert.equal(captureScript.checkFixture(badTitle, badTitle).ok, false, '混进非探针条目必须自检失败')

  const good = makeReportXml([{ href: '/12345678/calendars/dsh-cal/a.ics', ics: PROBE_ICS }])
  const sanitized = captureScript.sanitizeReport(good)
  const tampered = sanitized.replace('20270101T090000', '20270101T090001')
  assert.equal(captureScript.checkFixture(tampered, good).ok, false, '时间戳被改动必须自检失败')
})
