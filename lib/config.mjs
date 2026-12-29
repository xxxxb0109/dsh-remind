/**
 * lib/config.mjs —— 插件自己的配置（跟 dsh-power-menu 一个套路：存在 ~/.dsh 下的家目录里）
 * ============================================================================
 * 为什么不用 DSH 的设置页：v1 不引 schemastery，少一个依赖少一个坑。
 * 配置项（JSON）：
 *   apple_id       Apple ID（邮箱）
 *   app_password   App 专用密码（16 位，不是主密码）
 *   app_password_dpapi  可选，用户开启 Windows 保护后替代 app_password
 *   calendar       往哪个日历写，默认「DSH 提醒」
 *   lead_minutes   提前多少分钟提醒（0 = 事件开始时提醒）
 *   done_mode      标记完成的动作：'silent'（默认，✓+摘闹铃）/ 'delete'（直接删）
 *   timezone       解释用户输入用的时区：'auto'（默认，本机）/ IANA 名（如 Asia/Shanghai）
 * ============================================================================
 */
import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { writeJsonAtomic } from './fsafe.mjs'
import { requireActive } from './lifetime.mjs'
import { passwordError, protectPassword, unprotectPassword } from './dpapi.mjs'

export const PLUGIN_NAME = 'dsh-icloud-remind'

export function stateDir() {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(dshHome, PLUGIN_NAME)
}

export function configPath() {
  return join(stateDir(), 'config.json')
}

export const DEFAULT_CALENDAR = 'DSH 提醒'

/** 默认提前 10 分钟提醒；设 0 就是只在到点那一次提醒 */
export const DEFAULT_LEAD_MINUTES = 10

/** 标记完成的行为：silent=✓+摘闹铃（记录保留）；delete=直接删除 */
export const DONE_MODES = ['silent', 'delete']
export const DEFAULT_DONE_MODE = 'silent'

/** 解释用户输入时用的时区：auto=本机；其它必须是 Intl 认识 IANA 名 */
export const DEFAULT_TIMEZONE = 'auto'

/** 这个时区名 Intl 认不认识（'auto' 永远合法）。校验用，防止写进配置后工具层每次解析都炸。 */
export function isValidTimezone(name) {
  const s = String(name ?? '').trim()
  if (!s) return false
  if (s.toLowerCase() === 'auto') return true
  try {
    // 只构造一次格式化器：非法 IANA 名在这里会抛 RangeError
    new Intl.DateTimeFormat('en-US', { timeZone: s })
    return true
  } catch {
    return false
  }
}

/** 非法 done_mode 回落 silent（配置是手写的，不能因为一个错字让插件行为漂移） */
export function normalizeDoneMode(value) {
  const s = String(value ?? '').trim().toLowerCase()
  return DONE_MODES.includes(s) ? s : DEFAULT_DONE_MODE
}

/** 非法时区回落 auto；大小写按 'auto' 归一，IANA 名原样保留（Intl 自己会做大小写规范化） */
export function normalizeTimezone(value) {
  const s = String(value ?? '').trim()
  if (!s) return DEFAULT_TIMEZONE
  if (s.toLowerCase() === 'auto') return DEFAULT_TIMEZONE
  return isValidTimezone(s) ? s : DEFAULT_TIMEZONE
}

function storedPassword(data) {
  // 文件中出现密文就必须先验证它，不能回退到明文或通过环境变量掩盖损坏。
  if (Object.hasOwn(data, 'app_password_dpapi')) return unprotectPassword(data.app_password_dpapi)
  return String(data.app_password || '').replace(/\s+/g, '')
}

function calendarSettings(data, password, useEnv = false) {
  return {
    appleId: String((useEnv && process.env.DSH_ICLOUD_APPLE_ID) || data.apple_id || '').trim(),
    appPassword: String((useEnv && process.env.DSH_ICLOUD_APP_PASSWORD) || password).replace(/\s+/g, ''),
    calendar: String(data?.calendar ?? '').trim() || DEFAULT_CALENDAR,
  }
}

function sameCalendarSettings(first, second) {
  return first.appleId === second.appleId && first.appPassword === second.appPassword && first.calendar === second.calendar
}

function revisionOf(data) {
  return Number.isSafeInteger(data?.calendar_revision) ? data.calendar_revision : 0
}

/** 环境变量只覆盖运行时设置，绝不能作为保存密码时的来源。 */
export function loadConfig({ includeInactive = false } = {}) {
  let data = {}
  const file = configPath()
  if (existsSync(file)) {
    try {
      data = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      // 不把 JSON.parse 的原始错误带出去：它会把出错的片段（可能是密码）一起打印到设置页或工具返回里
      return {
        ok: false, passwordProtected: false,
        reason: 'config.json 不是合法 JSON',
        hint: `请打开 ${file} 检查：常见原因是多了一个逗号、少了引号。`,
      }
    }
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, passwordProtected: false, reason: 'config.json 必须是 JSON 对象' }
  }
  // 仅设置表单可以查看停用中的 iCloud 偏好。旧操作和维护脚本在切换后也必须停止。
  if (Object.hasOwn(data, 'provider') && data.provider !== 'icloud' && !includeInactive) {
    return { ok: false, reason: '当前未选用 iCloud 日历，请核对「设置 → DSH 提醒」中的日历选择。' }
  }
  const passwordProtected = Object.hasOwn(data, 'app_password_dpapi')
  let credentials
  try {
    credentials = calendarSettings(data, storedPassword(data), true)
  } catch {
    return {
      ok: false, passwordProtected, code: 'PASSWORD_PROTECTION',
      reason: '无法读取受 Windows 保护的 App 专用密码。',
      hint: '请使用原来的 Windows 用户，或从备份恢复有效的配置文件。',
    }
  }
  const { appleId, appPassword, calendar } = credentials
  const rawLead = Number(data.lead_minutes)
  const leadMinutes = Number.isFinite(rawLead) && rawLead >= 0 ? Math.round(rawLead) : DEFAULT_LEAD_MINUTES
  // 非布尔配置也按暂停处理，字符串 "false" 不能打开自动新增。
  const autoAdd = data.auto_add === undefined || data.auto_add === true
  // 调试模式（默认关）：日志里多记 when 原文与标题/备注长度，用于定位"时间算错"类问题
  const debugLog = data.debug_log === true
  // 绑定的专用日历集合地址（href）。有了它，同名日历再多也不会写错集合。
  const calendarHref = String(data.calendar_href ?? '').trim()
  // 用户导入的工作日覆盖表（YYYY-MM-DD → 'work' | 'off'）
  const workdays = data.workdays && typeof data.workdays === 'object' && !Array.isArray(data.workdays)
    ? data.workdays
    : {}
  // 工作日口径：cn=内置调休表（默认）/ plain=只按周一到周五 / custom=只用导入表
  const workdayRaw = String(data.workday_mode ?? 'cn').toLowerCase()
  const workdayMode = ['cn', 'plain', 'custom'].includes(workdayRaw) ? workdayRaw : 'cn'
  // 标记完成的动作：silent=✓+摘闹铃（默认）/ delete=直接删（非法值回落 silent）
  const doneMode = normalizeDoneMode(data.done_mode)
  // 解释用户输入用的时区：auto=本机（默认）/ IANA 名（非法名回落 auto）
  const timezone = normalizeTimezone(data.timezone)

  if (!appleId || !appPassword) {
    return {
      ok: false, passwordProtected,
      reason: '还没配置 iCloud 账号',
      hint: passwordProtected ? '请在设置页填写 Apple ID。' : `请在 ${file} 里写 {"apple_id": "你的@邮箱", "app_password": "abcd-efgh-ijkl-mnop"}`
        + '（App 专用密码在 appleid.apple.com → 登录与安全 → App 专用密码 生成）',
    }
  }

  return {
    ok: true, appleId, appPassword, passwordProtected, calendar, calendarHref, leadMinutes, autoAdd, debugLog,
    workdays, workdayMode, doneMode, timezone, path: file, calendarRevision: revisionOf(data),
  }
}

export function saveConfig(patch) {
  requireActive()
  const file = configPath()
  let current = {}
  if (existsSync(file)) {
    try {
      current = JSON.parse(readFileSync(file, 'utf8'))
      if (!current || typeof current !== 'object' || Array.isArray(current)) throw new Error()
    } catch {
      throw Object.assign(new Error('无法读取现有配置，未覆盖原文件。请检查 config.json。'), { code: 'CONFIG_UNREADABLE' })
    }
  }
  if (Object.hasOwn(patch, 'provider') && !['icloud','dingtalk'].includes(patch.provider)) {
    throw new Error('请选择有效日历。')
  }
  // 仅在钉钉独立的设置分支接收受保护的凭据。两种连接模式互不回退。
  if (patch.provider !== 'dingtalk' && Object.keys(patch).some(k => k.startsWith('ding_'))) {
    throw new Error('请单独配置钉钉连接。')
  }
  if (patch.provider === 'dingtalk') {
    const mode = patch.ding_mode ?? current.ding_mode ?? 'mcp'
    const allowed = ['provider','ding_auto_add','ding_mode',
      ...(mode === 'caldav' ? ['ding_dav_dpapi'] : ['ding_url_dpapi','ding_env_hash'])]
    if (!['caldav','mcp'].includes(mode) || Object.keys(patch).some(k => !allowed.includes(k)) ||
        (Object.hasOwn(patch, 'ding_auto_add') && typeof patch.ding_auto_add !== 'boolean') ||
        (patch.ding_url_dpapi && patch.ding_env_hash)) {
      throw new Error('不可混合保存两个日历的设置。')
    }
    const next = { ...current, ...patch, ding_mode: mode, calendar_revision: revisionOf(current) + 1 }
    // 旧版本不认识 ding_mode。选用个人日历时隐藏旧连接，防止回退版本后把日程写进组织。
    if (mode === 'caldav') {
      if (current.ding_url_dpapi || current.ding_env_hash) {
        next.ding_saved_mcp = { encrypted: current.ding_url_dpapi, envHash: current.ding_env_hash }
      }
      delete next.ding_url_dpapi
      delete next.ding_env_hash
    } else if (next.ding_saved_mcp) {
      if (!next.ding_url_dpapi && !next.ding_env_hash) {
        next.ding_url_dpapi = next.ding_saved_mcp.encrypted
        next.ding_env_hash = next.ding_saved_mcp.envHash
      }
      delete next.ding_saved_mcp
    }
    if (patch.ding_env_hash) delete next.ding_url_dpapi
    if (patch.ding_url_dpapi) delete next.ding_env_hash
    if (mode === 'caldav' ? !next.ding_dav_dpapi : !next.ding_url_dpapi && !next.ding_env_hash) {
      throw new Error('尚未配置所选的钉钉连接。')
    }
    writeJsonAtomic(file, next)
    return file
  }
  // protect_password 是一次性启用指令。禁止传入原始密文、隐式降级或覆盖读不出的旧密码。
  if (Object.hasOwn(patch, 'app_password_dpapi') ||
      (Object.hasOwn(patch, 'protect_password') && patch.protect_password !== true)) throw passwordError()
  const wasProtected = Object.hasOwn(current, 'app_password_dpapi')
  const next = { ...current, ...patch }
  delete next.protect_password
  const before = calendarSettings(current, storedPassword(current))
  const replacing = Object.hasOwn(patch, 'app_password')
  const after = calendarSettings(next, replacing ? String(patch.app_password || '') : before.appPassword)
  if (wasProtected || patch.protect_password === true) {
    if (!after.appPassword || (replacing && typeof patch.app_password !== 'string')) throw passwordError()
    if (!wasProtected || after.appPassword !== before.appPassword) {
      next.app_password_dpapi = protectPassword(after.appPassword)
    }
    delete next.app_password
  }
  if (!sameCalendarSettings(before, after) || current.provider !== next.provider) {
    next.calendar_revision = revisionOf(current) + 1
    if ((before.appleId !== after.appleId || before.calendar !== after.calendar)
        && !Object.hasOwn(patch, 'calendar_href')) next.calendar_href = ''
  }
  // 原子写：避免写到一半被杀留下坏 JSON（见 lib/fsafe.mjs 的注释）
  writeJsonAtomic(file, next)
  // Windows 沿用父目录 ACL。使用个人独占目录，避免泄露未加密的设置。
  if (process.platform !== 'win32') {
    try { chmodSync(file, 0o600) } catch { /* 改不动权限不影响功能 */ }
  }
  return file
}

function calendarChanged() {
  return Object.assign(new Error('目标日历或账号设置已变更，请刷新后重试'), { code: 'CALENDAR_CHANGED' })
}

/** 网络往返期间可能发生切换，写配置或日历前重新核对当前选择。 */
export function requireCurrentCalendar(snapshot) {
  requireActive()
  const current = loadConfig()
  if (!current.ok || snapshot.path !== current.path || snapshot.calendarRevision !== current.calendarRevision
      || !sameCalendarSettings(snapshot, current)) throw calendarChanged()
  return current
}

export function bindCurrentCalendar(snapshot, href) {
  const current = requireCurrentCalendar(snapshot)
  if (current.calendarHref === href) return
  if (current.calendarHref !== snapshot.calendarHref) throw calendarChanged()
  saveConfig({ calendar_href: href })
}
