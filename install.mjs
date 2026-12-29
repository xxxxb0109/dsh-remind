#!/usr/bin/env node
/**
 * install.mjs —— 一条命令把这插件挂进本机 DSH profile（Windows / macOS / Linux 通用）
 * ============================================================================
 * 它做三件事，都幂等：
 *   1. 在 <profile>/node_modules/ 下建一个指向本仓库的链接
 *      （Windows 用 junction，mac/Linux 用 dir symlink；都不需要管理员权限）
 *   2. 往 <profile>/package.json 的 dependencies 里写一条 `link:<本目录>`
 *   3. 把包名加进 dsh.profile.bundles（不写这条，DSH 不会加载它）
 * 改 package.json 之前会先备份一份。
 *
 * 用法：
 *   node install.mjs               安装 / 更新
 *   node install.mjs --dry-run     只打印计划，不动任何文件
 *   node install.mjs --uninstall   移除
 *   node install.mjs --profile web 指定 profile 名（默认 desktop）
 *   node install.mjs --no-skill    安装或卸载时都不碰已有技能
 *   node install.mjs --skill-only  仅安装或更新未经修改的技能
 *
 * 装完要重启 DSH 才生效（宿主会重读 profile）。
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN = 'dsh-icloud-remind'
const pluginDir = dirname(fileURLToPath(import.meta.url))
// 某些系统上仓库本身可能位于软链后面（macOS 的 /tmp、Windows 的目录联接），
// 比较"链接指回来没有"时要拿真实路径比，否则会误判成别人的链接。
let pluginRealDir = pluginDir
try {
  pluginRealDir = realpathSync(pluginDir)
} catch { /* 目录读不了就退回原路径 */ }

const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const uninstall = argv.includes('--uninstall')
const profileArgIndex = argv.indexOf('--profile')
const profileName = profileArgIndex >= 0 ? argv[profileArgIndex + 1] : 'desktop'

function fail(message) {
  console.error(`\n✗ ${message}\n`)
  process.exit(1)
}

function step(text) {
  console.log(`${dryRun ? '[计划]' : '[执行]'} ${text}`)
}

// DSH 和其他客户端可能共用技能目录。只管理能校验来源且未被编辑的文件。
const noSkill = argv.includes('--no-skill')
const skillOnly = argv.includes('--skill-only')
if (skillOnly && (noSkill || uninstall)) fail('--skill-only 不能与 --no-skill 或 --uninstall 同用。')
if (!profileName || profileName === '.' || profileName === '..' || /[\\/:]|^--/.test(profileName)) {
  fail('--profile 后请填写一个有效的 profile 名称。')
}
function expandHome(path) {
  if (path === '~') return homedir()
  return /^~[\\/]/.test(path) ? join(homedir(), path.slice(2)) : path
}
const agentsHome = expandHome(process.env.DSH_AGENTS_HOME?.trim() || '~/.agents')
const skillsRoot = expandHome(process.env.DSH_SKILLS_DIR?.trim() || join(agentsHome, 'skills'))
const skillSrc = join(pluginDir, 'skill', 'SKILL.md')
const skillDestDir = join(skillsRoot, 'icloud-remind')
const skillDest = join(skillDestDir, 'SKILL.md')
const skillReceipt = join(skillDestDir, '.' + PLUGIN + '.json')
// 0.2.2 和 0.2.3 随包的 SKILL.md 完全相同。只认这份旧版原件的完整字节。
const legacySkillHash = '9a1d38900120598e748363d58b41604a81cecde4182f916ee66ca0b56003152f'
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

function installedSkill() {
  const stat = (file) => lstatSync(file, { throwIfNoEntry: false })
  const dir = stat(skillDestDir)
  if (dir && !dir.isDirectory()) return { protected: true }
  const file = stat(skillDest)
  const receipt = stat(skillReceipt)
  if ((file && !file.isFile()) || (receipt && !receipt.isFile())) return { protected: true }
  const hash = file ? sha256(readFileSync(skillDest)) : null
  if (!receipt) return { hash, protected: Boolean(hash && hash !== legacySkillHash) }
  try {
    const record = JSON.parse(readFileSync(skillReceipt, 'utf8'))
    if (record.plugin === PLUGIN && parseVersion(record.version) && record.sha256 === hash && hash) {
      return { hash, receipt: true, version: record.version }
    }
  } catch { /* 无法校验来源时保留文件 */ }
  return { protected: true }
}

function installSkill() {
  const previous = installedSkill()
  if (previous.protected) {
    step(`保留已有技能。文件经过修改或来源无法确认，本次未覆盖：${skillDest}`)
    return false
  }
  const source = readFileSync(skillSrc)
  const hash = sha256(source)
  const pkg = readPluginPackage(pluginDir)
  if (previous.hash === hash) {
    step('技能内容已是当前版本，无需改动')
    return true
  }
  if (previous.version && isDowngrade(previous.version, pkg.version)) {
    step(`已安装更高版本的技能 ${previous.version}，保留不变。`)
    return false
  }
  step(`${previous.hash ? '更新未修改的' : '安装'}技能：${skillDest}`)
  if (dryRun) return true
  mkdirSync(skillDestDir, { recursive: true })
  if (previous.hash) writeTextAtomic(skillDest, source)
  else writeFileSync(skillDest, source, { flag: 'wx', mode: 0o600 })
  const receipt = JSON.stringify({ plugin: PLUGIN, version: pkg.version, sha256: hash }) + '\n'
  if (previous.receipt) writeTextAtomic(skillReceipt, receipt)
  else writeFileSync(skillReceipt, receipt, { flag: 'wx', mode: 0o600 })
  return true
}

// --skill-only：只在补装 skill（用 dsh plugin add 装过插件的人走这条，
// 因为那种安装方式不会自动跑本脚本，skill 会漏）。这条路径不需要 profile，
// 所以放在 profile 探测之前——不因为 DSH_HOME 过期就连 skill 都装不了。
if (skillOnly) {
  if (!existsSync(skillSrc)) fail(`仓库里没有 skill/SKILL.md：${skillSrc}`)
  if (!installSkill()) process.exit(0)
  console.log(dryRun
    ? '\n（干跑，什么都没改）\n'
    : '\n✅ skill 装好了。新开一个会话就能看到（技能按目录扫描，不用重启 DSH）。\n')
  process.exit(0)
}

// ── 1. 找到 profile 目录 ──────────────────────────────────────────────────
// 别人电脑上 DSH 可能装在任意路径。原则：只采用「profile 真的存在」的候选；
// 显式环境变量写错时**明确报错**，不静默退回自动探测（否则用户以为 env 生效了，
// 实际装到了另一个 profile 里 —— 2026-11-14 审查 M4）。
function validHome(home) {
  try {
    return Boolean(home) && existsSync(join(home, 'profiles', profileName, 'package.json'))
  } catch {
    return false
  }
}

function detectDshHome() {
  const candidates = [join(homedir(), '.dsh')]
  for (const drive of ['C:', 'D:', 'E:', 'F:']) {
    candidates.push(`${drive}/dsh/dsh-home`)
    candidates.push(`${drive}/deepseek/dsh-home`)
    candidates.push(`${drive}/dsh-home`)
  }
  for (const candidate of candidates) {
    try {
      if (validHome(candidate)) return candidate
    } catch { /* 跳过不可读的路径 */ }
  }
  return null
}

const envHome = (process.env.DSH_HOME || '').trim()
const envProfileDir = (process.env.DSH_PROFILE_DIR || '').trim()

let dshHome = null
let profileDir = null

if (envProfileDir) {
  // 显式指定 profile 目录：以它为准（DSH_HOME 只在它自己有效时用来展示）
  profileDir = envProfileDir
  dshHome = envHome && validHome(envHome) ? envHome : '(来自 DSH_PROFILE_DIR)'
} else if (envHome) {
  // 显式 DSH_HOME 必须先过 profile 存在性验证，不能让失效的 env 挡住自动探测
  if (!validHome(envHome)) {
    fail(`DSH_HOME 环境变量指向的目录里没有「${profileName}」profile：${envHome}\n`
      + '  这个环境变量可能过期或写错了（不是自动探测没找到）。修正方式（任选其一）：\n'
      + `  · 改正或删掉 DSH_HOME —— 删掉后脚本会自动探测常见位置；\n`
      + `  · 用 DSH_PROFILE_DIR 直接指定 profile 目录（.../profiles/${profileName}）；\n`
      + `  · 如果 profile 不叫 ${profileName}，用 --profile <名字> 指定。`)
  }
  dshHome = envHome
  profileDir = join(envHome, 'profiles', profileName)
} else {
  const detected = detectDshHome()
  if (!detected) {
    fail('没找到 DSH 的 profile（自动探测了 ~/.dsh 和常见安装目录）。\n'
      + '  如果你还没装过 DSH 桌面版，先启动一次；\n'
      + '  如果装在别处，用 DSH_HOME 指到它的家目录（含 profiles/ 的那一层），\n'
      + '  或用 DSH_PROFILE_DIR 直接指到 profile 目录；\n'
      + '  如果 profile 不叫 desktop，用 --profile <名字> 指定。')
  }
  dshHome = detected
  profileDir = join(detected, 'profiles', profileName)
}

const profilePkg = join(profileDir, 'package.json')

console.log(`· 插件目录：${pluginDir}`)
console.log(`· DSH_HOME：${dshHome}`)
console.log(`· profile ：${profileDir}`)

if (!existsSync(profileDir)) {
  if (envProfileDir) {
    fail(`DSH_PROFILE_DIR 指向的 profile 目录不存在：${profileDir}\n`
      + '  检查这个环境变量是否写错（应指向 .../profiles/<名字>）；\n'
      + '  或者删掉它，让脚本自动探测。')
  }
  fail(`找不到 profile 目录：${profileDir}\n`
    + '  如果你还没装过 DSH 桌面版，先启动一次；\n'
    + '  如果 profile 不叫 desktop，用 --profile <名字> 指定。')
}
if (!existsSync(profilePkg)) fail(`profile 里没有 package.json：${profilePkg}`)

const linkPath = join(profileDir, 'node_modules', PLUGIN)
const linkTarget = pluginDir.replace(/\\/g, '/')

function readProfile() {
  try {
    return JSON.parse(readFileSync(profilePkg, 'utf8'))
  } catch (error) {
    fail(`读不懂 profile 的 package.json：${error.message}`)
  }
}

/** 路径归一化：统一斜杠、去掉 Windows 的 \\?\ 前缀、忽略大小写 */
function normPath(p) {
  return String(p).replace(/^\\\\\?\\/, '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function lstatOrNull(p) {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}

function readPluginPackage(dir) {
  let pkg
  try {
    pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  } catch {
    fail(`无法读取安装包的 package.json，请确认已完整解压：${dir}`)
  }
  if (pkg?.name !== PLUGIN) fail(`安装包名称不符，已停止：${dir}`)
  if (!parseVersion(pkg.version)) fail('安装包版本字段无效，请检查 package.json。')
  return pkg
}

// 先比较主、次、补丁版本号，再比较预发布标识。正式版高于同号 beta。
// 版本可带 +build，构建信息不参与排序。安装器无第三方运行时依赖。
function parseVersion(version) {
  if (typeof version !== 'string') return null
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version)
  if (!match) return null
  const fields = [...match.slice(1, 4), ...(match[4]?.split('.') ?? [])]
  if (fields.some((v) => /^0\d+$/.test(v))) return null
  return fields.map((v) => /^\d+$/.test(v) ? BigInt(v) : v)
}

function isDowngrade(installed, incoming) {
  const old = parseVersion(installed)
  const next = parseVersion(incoming)
  if (!old || !next) fail('无法核实安装包和已装版本的先后顺序，已停止自动切换。')
  for (let i = 0; i < Math.max(old.length, next.length); i++) {
    const a = old[i]
    const b = next[i]
    if (a === b) continue
    // 没有预发布标识的是正式版；两个预发布版本前缀相同时，较长的版本较新。
    if (a === undefined || b === undefined) return i === 3 ? a === undefined : b === undefined
    if (typeof a !== typeof b) return typeof a === 'string'
    return a > b
  }
  return false
}

/**
 * 原子写文本：先写临时文件，再 rename 覆盖。
 * 直接 writeFileSync 时如果进程被杀/断电，profile/package.json 会留半截 JSON，
 * 宿主下次读 profile 会直接报错——而这是用户的 DSH 主配置，坏了整个 App 起不来。
 * （跟 lib/fsafe.mjs 的 writeJsonAtomic 同一个思路，这里内联一份，安装脚本不依赖 lib。）
 */
function writeTextAtomic(file, text) {
  const tmp = join(dirname(file), `.${PLUGIN}-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp`)
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* 清不掉临时文件也没关系 */ }
    throw error
  }
}

function writeProfile(pkg) {
  const current = readFileSync(profilePkg, 'utf8') // 备份的就是现在这份原文
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = `${profilePkg}.bak-${PLUGIN}-${stamp}`
  step(`备份 profile 配置 → ${backup}`)
  if (!dryRun) {
    writeFileSync(backup, current, { flag: 'wx', encoding: 'utf8', mode: 0o600 })
    step('写入 profile 的 package.json（原子替换）')
    try {
      writeTextAtomic(profilePkg, `${JSON.stringify(pkg, null, 2)}\n`)
    } catch (error) {
      fail(`写 profile 失败：${error.message}\n  原文件没动，备份在：${backup}`)
    }
  } else {
    step('写入 profile 的 package.json（原子替换）')
  }
}

/**
 * linkPath 现在是什么状态？只读，不改任何东西。
 *   absent          没有这个路径
 *   ours            是指回当前仓库的有效链接
 *   dangling-ours   是链接，但目标已不存在；从链接记的原目标能确认属于本插件（仓库被移动/改名过）
 *   unknown/dangling-unknown 悬空、但认不出是谁的
 *   other-link      是链接，但指向别的地方（不是本插件装的）
 *   foreign         是真实文件/目录（用户自己放的）
 */
function inspectLink() {
  const st = lstatOrNull(linkPath)
  if (!st) return { state: 'absent' }
  if (!st.isSymbolicLink()) return { state: 'foreign' }
  let target = ''
  try {
    target = readlinkSync(linkPath)
  } catch {
    // 读不到目标时无法确认归属，交给下面的 dangling-unknown 处理
  }
  let resolved = null
  try {
    resolved = realpathSync(linkPath)
  } catch {
    // 目标不存在 ⇒ 悬空链接
  }
  if (resolved) {
    return normPath(resolved) === normPath(pluginRealDir)
      ? { state: 'ours' }
      : { state: 'other-link', target: resolved }
  }
  // 悬空：junction / symlink 里记着原目标。只有目标路径最后一段等于本插件目录名，
  // 才能确认「这是我们的链接，只是仓库搬家了」；否则不动。
  const base = normPath(target).split('/').filter(Boolean).pop()
  return base === PLUGIN
    ? { state: 'dangling-ours', target }
    : { state: 'dangling-unknown', target }
}

/**
 * 「指向别处」的链接，是不是本插件**旧版本**装的（升级场景）？
 * 只有三者完全一致才敢自动切换，任何一条拿不准都返回 ok:false 交给调用方报错：
 *   ① 链接目标目录里 package.json 的 name === 本插件包名
 *   ② profile 的 dependencies[本插件] 是 link:<同一个旧目录>
 *   ③ 调用方另行核对当前安装包名称并阻止误降级
 * @param {string} resolvedTarget inspectLink() 给的 other-link 目标（已被 realpath 解析）
 * @param {object} profileJson 已读出的 profile package.json
 */
function detectOldInstall(resolvedTarget, profileJson) {
  const oldDir = String(resolvedTarget ?? '')
  let oldName = null
  let oldVersion
  try {
    const oldPkg = JSON.parse(readFileSync(join(oldDir, 'package.json'), 'utf8'))
    oldName = typeof oldPkg?.name === 'string' ? oldPkg.name : null
    oldVersion = oldPkg?.version
  } catch {
    return { ok: false, oldDir, oldName, reason: '旧链接目标里没有可读的 package.json，认不出是不是本插件' }
  }
  if (oldName !== PLUGIN) {
    return { ok: false, oldDir, oldName, reason: `旧链接目标的包名是「${oldName ?? '未知'}」，不是 ${PLUGIN}` }
  }
  const spec = profileJson?.dependencies?.[PLUGIN]
  if (typeof spec !== 'string' || !spec.startsWith('link:')) {
    return { ok: false, oldDir, oldName, reason: 'profile 的 dependencies 里没有本插件的 link: 登记' }
  }
  const specTarget = spec.slice('link:'.length)
  let same = false
  try {
    same = normPath(realpathSync(specTarget)) === normPath(oldDir)
  } catch {
    same = normPath(specTarget) === normPath(oldDir)
  }
  if (!same) {
    return { ok: false, oldDir, oldName, reason: `profile 里登记的是另一个路径（${specTarget}），和链接目标不一致` }
  }
  return { ok: true, oldDir, oldName, oldVersion, reason: '' }
}

/** 升级场景的固定指引（报错时原样给用户，别让他自己猜顺序） */
function upgradeSteps(oldDir) {
  const oldInstaller = join(oldDir, 'install.mjs').replace(/\\/g, '/')
  const newInstaller = join(pluginDir, 'install.mjs').replace(/\\/g, '/')
  return '  如果这是本插件的旧版本（你把新版解压到了另一个目录），按这个顺序升级：\n'
    + `    1) 先到旧目录执行卸载：node "${oldInstaller}" --uninstall\n`
    + `    2) 再回到新目录执行安装：node "${newInstaller}"（或双击 install.cmd）\n`
    + '    3) 重启 DSH（右上角电源按钮 → 重启）\n'
    + '  如果它不是本插件的旧版本：不要覆盖，先确认这个链接是谁的。'
}

/**
 * 卸载 skill：只删确认是本插件的 SKILL.md，再用 rmdir 删「空目录」。
 * 绝不用 rmSync(recursive)——那个目录是用户的 ~/.agents/skills/icloud-remind，
 * 用户自己在里面放的文件不能跟着陪葬。
 */
function removeSkillIfOurs() {
  const previous = installedSkill()
  if (previous.protected) {
    step(`保留已有技能。文件经过修改或来源无法确认，本次未删除：${skillDest}`)
    return
  }
  if (!previous.hash) {
    step(existsSync(skillDestDir)
      ? `skill 文件不在，跳过（目录里其它东西不动）：${skillDestDir}`
      : 'skill 没装，跳过')
    return
  }
  step(`删除 skill：${skillDest}`)
  if (dryRun) return
  try {
    unlinkSync(skillDest)
    if (previous.receipt) unlinkSync(skillReceipt)
  } catch (error) {
    fail(`移除技能或安装记录失败：${error.message}`)
  }
  try {
    rmdirSync(skillDestDir) // 目录空了才成功
    step(`skill 目录已空，删掉：${skillDestDir}`)
  } catch {
    step(`skill 目录里还有别的东西，保留不删：${skillDestDir}`)
  }
}

// ── 2. 卸载 ──────────────────────────────────────────────────────────────
if (uninstall) {
  const pkg = readProfile()
  const linkState = inspectLink()
  if (linkState.state === 'ours' || linkState.state === 'dangling-ours') {
    step(`删除链接：${linkPath}`)
    if (!dryRun) {
      try {
        unlinkSync(linkPath) // junction / symlink 用 unlink 删；不会删到源目录
      } catch (error) {
        fail(`删链接失败：${error.message}\n  手动删掉这个目录即可：${linkPath}`)
      }
    }
  } else if (linkState.state === 'other-link') {
    const old = detectOldInstall(linkState.target, pkg)
    if (old.ok) {
      // 从新目录卸载旧版本：三者一致 ⇒ 确认是旧版本装的链接，可以安全删掉（不删旧目录本身）
      step(`删除本插件旧版本链接（目标 ${old.oldDir}）`)
      if (!dryRun) {
        try {
          unlinkSync(linkPath)
        } catch (error) {
          fail(`删链接失败：${error.message}\n  手动删掉这个目录即可：${linkPath}`)
        }
      }
    } else {
      step(`跳过：${linkPath} 指向别处（${linkState.target}），认不出是不是本插件装的，没动它`)
    }
  } else if (linkState.state === 'dangling-unknown') {
    step(`跳过：${linkPath} 是悬空链接，但认不出是不是本插件的，没动它`)
  } else if (linkState.state === 'foreign') {
    step(`跳过：${linkPath} 是真实文件/目录，不是本插件的链接，没动它（要删请手动删）`)
  } else {
    step('链接不存在，跳过')
  }

  let changed = false
  if (pkg.dependencies && PLUGIN in pkg.dependencies) {
    delete pkg.dependencies[PLUGIN]
    changed = true
    step(`从 dependencies 移除 ${PLUGIN}`)
  }
  const bundles = pkg.dsh?.profile?.bundles
  if (Array.isArray(bundles) && bundles.includes(PLUGIN)) {
    bundles.splice(bundles.indexOf(PLUGIN), 1)
    changed = true
    step(`从 dsh.profile.bundles 移除 ${PLUGIN}`)
  }
  if (changed) writeProfile(pkg)
  else step('profile 里本来就没登记它')

  if (noSkill) step('跳过 skill 卸载（--no-skill）')
  else removeSkillIfOurs()

  console.log(dryRun ? '\n计划检查完毕，未做修改。\n' : '\n✅ 已移除。重启 DSH 生效。\n')
  process.exit(0)
}

// ── 3. 安装 ──────────────────────────────────────────────────────────────
const pkg = readProfile()
const incoming = readPluginPackage(pluginDir)
let changed = false

// 3a. 链接
const linkState = inspectLink()
if (linkState.state === 'ours') {
  step(`链接已存在，跳过：${linkPath}`)
} else if (linkState.state === 'dangling-ours') {
  // 仓库被移动/改名后重装：旧 junction 已经悬空（existsSync 返回 false，但 symlinkSync 会 EEXIST）。
  // 只有从链接记录的目标能确认是本插件，才删掉重建；不是我们的链接一律不碰。
  step(`发现悬空链接（目标已不存在：${linkState.target}），删掉重建`)
  changed = true
  if (!dryRun) {
    try {
      unlinkSync(linkPath)
    } catch (error) {
      fail(`删悬空链接失败：${error.message}\n  手动删掉它再重试：${linkPath}`)
    }
    mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
    symlinkSync(pluginDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  }
} else if (linkState.state === 'other-link') {
  const old = detectOldInstall(linkState.target, pkg)
  if (old.ok) {
    if (isDowngrade(old.oldVersion, incoming.version)) {
      fail(`已安装 ${old.oldVersion}，当前安装包为 ${incoming.version}。为避免误降级，已停止自动切换。`)
    }
    // 升级场景：旧版本链接 → 新目录安装。只有三者一致（旧包名 / profile link: / 当前包名）才自动切换；
    // 拿不准就报错（见下面 else），绝不静默覆盖陌生链接。
    step(`检测到本插件旧版本链接：${old.oldDir}`)
    step('旧包名 / profile link: / 当前包名 三者一致 → 判定为升级，把链接改指新目录')
    changed = true
    if (!dryRun) {
      try {
        unlinkSync(linkPath)
      } catch (error) {
        fail(`删除旧版本链接失败：${error.message}\n  手动删掉它再重试：${linkPath}`)
      }
      mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
      symlinkSync(pluginDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    }
  } else {
    fail(`${linkPath} 已经是一个指向别处的链接（→ ${linkState.target}）。\n`
      + `  我认不出它是不是本插件的旧版本：${old.reason}。\n\n`
      + upgradeSteps(old.oldDir))
  }
} else if (linkState.state === 'dangling-unknown') {
  fail(`${linkPath} 是一个悬空链接（目标已不存在），但从它记录的目标认不出是不是本插件：\n`
    + `  ${linkState.target || '（读不到目标）'}\n`
    + '  为安全起见没有动它。确认没用后手动删掉，再重新运行本脚本。')
} else if (linkState.state === 'foreign') {
  fail(`${linkPath} 已存在但不是链接（可能是你自己放的文件/目录）。\n  先手动删掉它，再重新运行本脚本。`)
} else {
  step(`建链接：${linkPath} → ${pluginDir}`)
  changed = true
  if (!dryRun) {
    mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
    // Windows 用 junction（不需要管理员）；其他平台用目录软链
    symlinkSync(pluginDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  }
}

// 3b. dependencies
pkg.dependencies = pkg.dependencies || {}
const wantSpec = `link:${linkTarget}`
if (pkg.dependencies[PLUGIN] === wantSpec) {
  step(`dependencies 里已经是 ${wantSpec}`)
} else {
  pkg.dependencies[PLUGIN] = wantSpec
  changed = true
  step(`dependencies 写入 ${PLUGIN}: "${wantSpec}"`)
}

// 3c. bundles
pkg.dsh = pkg.dsh || {}
pkg.dsh.profile = pkg.dsh.profile || {}
pkg.dsh.profile.bundles = pkg.dsh.profile.bundles || []
if (pkg.dsh.profile.bundles.includes(PLUGIN)) {
  step('dsh.profile.bundles 里已经有了')
} else {
  pkg.dsh.profile.bundles.push(PLUGIN)
  changed = true
  step(`dsh.profile.bundles 追加 ${PLUGIN}`)
}

if (changed) writeProfile(pkg)
else step('已经是安装状态，不需要改动')

// 3d. 与 --skill-only 使用同一份技能校验规则
if (noSkill) {
  step('跳过 skill 安装（--no-skill）')
} else if (!existsSync(skillSrc)) {
  step('仓库里没有 skill/SKILL.md，跳过')
} else {
  installSkill()
}

console.log(`
✅ ${dryRun ? '计划检查完毕（什么都没改）' : '装好了'}
   下一步：重启 DSH（右上角电源按钮 → 重启），
   然后打开「设置 → DSH 提醒」，选择 iCloud 或钉钉日历。
`)
