/**
 * lib/log.mjs —— 本地日志与诊断计数
 * ============================================================================
 * 目的：用户报错时，"导出日志"能一键把有用的信息拿出来，不用来回问。
 *
 * 三条硬规则（隐私优先）：
 *   1. **只写本机**：日志在 $DSH_HOME/dsh-icloud-remind/plugin.log，不联网、不上传。
 *   2. **不记敏感内容**：密码、Basic 令牌、提醒标题/备注一律不落盘（只记长度和状态码）。
 *   3. **有上限**：512KB 自动轮转，只留一份旧的；导出时截最近 800 行。
 *
 * 另外维护一个 diag.json：连续/累计错误数。设置页据此在错误达到阈值时提醒
 * "插件可能坏了"，并给出导出日志 / 报告问题的入口。
 * ============================================================================
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from './config.mjs'

const MAX_BYTES = 512 * 1024
const KEEP_TAIL_LINES = 800
const LOG_LABEL = '$DSH_HOME/dsh-icloud-remind/plugin.log'
const ARG_FIELDS = new Set([
  'provider', 'title', 'when', 'location', 'note', 'duration_minutes', 'advance_minutes',
  'repeat', 'repeat_on', 'repeat_until', 'repeat_count', 'allow_duplicate', 'include_names',
  'days', 'keyword', 'expand', 'check_when', 'done', 'scope', 'confirmed', 'restore',
])
const VALID_TIME = /^(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}[T ])?\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?$/
const safeWhen = value => VALID_TIME.test(value) ? value : '[格式异常]'
const knownNames = keys => [...new Set(keys.filter(k => ARG_FIELDS.has(k)))].sort()

/** 错误达到这个数就提醒用户"可能坏了"（用户定的阈值：大于两次） */
export const ERROR_ALERT_THRESHOLD = 3

export function logFile() {
  return join(stateDir(), 'plugin.log')
}

export function diagFile() {
  return join(stateDir(), 'diag.json')
}

/**
 * 脱敏：把像密码/令牌的东西换成 ***。
 * 这里宁可过度替换 —— 日志是给人看的，少一条信息不算损失，漏一次密码是事故。
 */
export function sanitize(text) {
  let out = String(text ?? '')
  // 旧版或异常日志可能整段带有设置对象（含转义 JSON）。整段省略，避免只遮住半个值。
  if (/\bding_(?:username|password|dav_dpapi|url(?:_dpapi)?|saved_mcp)\b|日历专用密码\s*[:：=]/i.test(out)) {
    return '[已省略含钉钉凭据的信息]'
  }
  out = out.replace(/\bu_[a-z0-9_-]{5,}\b/gi, '[日历账号已隐藏]')
  const local = stateDir()
  for (const path of [local, local.replaceAll('\\', '/'), local.replaceAll('\\', '\\\\')]) {
    out = out.replaceAll(path, '$DSH_HOME/dsh-icloud-remind')
  }
  // 旧日志可能含完整服务地址、单独的 CalDAV 资源路径或 JSON 中的双反斜杠。
  out = out.replace(/https?:\/\/[^\s"'<>]+/gi, '[地址已隐藏]')
    .replace(/\/dav\/[a-z0-9_-]+\/[^\s"'<>]*/gi, '[日历路径已隐藏]')
    .replace(/([?&](?:key|access_token|token)=)[^&\s"'<>]+/gi, '$1***')
    .replace(/\/(?:\d{5,}\/|[^/\s"'<>]+\/(?:calendars?|principals?)\/|(?:calendars?|principals?)\/)[^\s"'<>]*/gi, '[日历路径已隐藏]')
    .replace(/([\\/]+(?:users|home)[\\/]+)[^\\/"'<>\r\n]+/gi, '$1[用户已隐藏]')
    .replace(/\b[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}\b/gi, '***-****-****-****')
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._~-]+/gi, '$1 ***')
  if (out.includes('@') || out.includes('%40')) {
    // 包含短账号和旧版部分遮蔽的邮箱，移除域名。
    out = out.replace(/[\p{L}\p{N}._%+*'-]{1,320}(?:@|%40)[a-z0-9._-]+/giu, '[邮箱已隐藏]')
  }
  return out
}

// 只接受本插件生成的数值和状态码。异常文本、未知字段和字段名都可能携带用户数据。
function diagnosticFields(fields) {
  const result = {}
  if (!fields || typeof fields !== 'object') return result
  for (const key of ['ms', 'runs', 'status', 'count']) {
    if (Number.isSafeInteger(fields[key]) && fields[key] >= 0) result[key] = fields[key]
  }
  if (typeof fields.code === 'string' &&
      /^(?:HTTP_\d{3}|NEEDS_CONFIRM|AMBIGUOUS|REJECTED|REQUEST_FAILED|ETIMEDOUT|ENOTFOUND|EACCES|ENOENT)$/.test(fields.code)) {
    result.code = fields.code
  } else if (fields.error !== undefined || fields.code !== undefined) {
    result.code = 'REQUEST_FAILED'
  }
  const args = fields.args
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const summary = { fields: knownNames(Array.isArray(args.fields) ? args.fields : Object.keys(args)) }
    for (const key of ['titleLength', 'noteLength', 'advance', 'days']) {
      if (Number.isSafeInteger(args[key]) && args[key] >= 0) summary[key] = args[key]
    }
    if (typeof args.when === 'string') summary.when = safeWhen(args.when)
    if (typeof args.done === 'boolean') summary.done = args.done
    result.args = summary
  }
  return result
}

function extraText(fields) {
  const safe = diagnosticFields(fields)
  return Object.keys(safe).length ? ' ' + JSON.stringify(safe) : ''
}

/** 轮转：超过上限就把当前日志改成 .1（旧的那份直接丢，永远只有两份） */
function rotateIfNeeded() {
  try {
    const file = logFile()
    if (!existsSync(file)) return
    if (statSync(file).size < MAX_BYTES) return
    renameSync(file, `${file}.1`)
  } catch {
    /* 轮转失败不影响写日志 */
  }
}

/**
 * 写一行日志。
 * @param {'info'|'warn'|'error'} level
 * @param {string} message
 * @param {Record<string, unknown>} [fields] 会先脱敏再序列化
 */
export function log(level, message, fields) {
  try {
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
    rotateIfNeeded()
    const stamp = new Date().toISOString()
    const line = sanitize(message).replace(/[\r\n]+/g, ' ')
    const kind = ['info', 'warn', 'error'].includes(level) ? level.toUpperCase() : 'INFO'
    appendFileSync(logFile(), stamp + ' ' + kind.padEnd(5) + ' ' + line + extraText(fields) + '\n',
      { encoding: 'utf8', mode: 0o600 })
  } catch {
    /* 日志绝不能反过来弄挂功能 */
  }
}

function readDiag() {
  try {
    const data = JSON.parse(readFileSync(diagFile(), 'utf8'))
    const stamp = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? value : null
    return {
      errorCount: Number.isSafeInteger(data.errorCount) ? data.errorCount : 0,
      runs: Number.isSafeInteger(data.runs) ? data.runs : 0,
      lastError: typeof data.lastError === 'string' ? sanitize(data.lastError).slice(0, 300) : null,
      lastErrorAt: stamp(data.lastErrorAt), firstErrorAt: stamp(data.firstErrorAt),
    }
  } catch {
    return { errorCount: 0, lastError: null, lastErrorAt: null, firstErrorAt: null, runs: 0 }
  }
}

function writeDiag(data) {
  try {
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 })
    writeFileSync(diagFile(), JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
  } catch {
    /* 同上 */
  }
}

/** 记一次错误（同时更新计数，供"可能坏了"的提醒用） */
export function logError(message, fields) {
  log('error', message, fields)
  const diag = readDiag()
  diag.errorCount = (diag.errorCount || 0) + 1
  diag.lastError = sanitize(message).slice(0, 300)
  diag.lastErrorAt = new Date().toISOString()
  diag.firstErrorAt = diag.firstErrorAt || diag.lastErrorAt
  writeDiag(diag)
}

/** 记一次启动（用于"插件跑了几次、有没有反复崩"） */
export function logBoot(extra = {}) {
  const diag = readDiag()
  diag.runs = (diag.runs || 0) + 1
  writeDiag(diag)
  log('info', '插件已加载', { runs: diag.runs, ...extra })
}

/** 清空错误计数（用户点了"我修好了/忽略"时用） */
export function resetErrors() {
  const diag = readDiag()
  diag.errorCount = 0
  diag.lastError = null
  diag.lastErrorAt = null
  writeDiag(diag)
  log('info', '错误计数已清零')
}

export function getDiagnostics() {
  const diag = readDiag()
  return {
    ...diag,
    alert: (diag.errorCount || 0) >= ERROR_ALERT_THRESHOLD,
    threshold: ERROR_ALERT_THRESHOLD,
    logPath: LOG_LABEL,
    logSize: (() => {
      try { return statSync(logFile()).size } catch { return 0 }
    })(),
  }
}

/** 导出日志：最近 N 行，已脱敏（写的时候就已经脱敏了，这里再兜一次） */
export function exportLog() {
  const file = logFile()
  if (!existsSync(file)) return ''
  const text = readFileSync(file, 'utf8')
  return text.split(/\r?\n/).slice(-KEEP_TAIL_LINES).map(line => {
    // 历史格式为「时间 级别 消息 JSON」。重新筛选字段，解析失败则省略附加内容。
    const start = line.indexOf('{')
    if (start < 0) return sanitize(line)
    const message = sanitize(line.slice(0, start).trimEnd())
    try { return message + extraText(JSON.parse(line.slice(start))) }
    catch { return message + ' [附加信息已省略]' }
  }).join('\n')
}

/**
 * 调试模式下给工具参数做"安全摘要"。
 * 设计边界（用户 2026-11-13 定的 L1）：
 *   ✅ 记：格式符合要求的时间（定位"时间算错"最有用，且几乎不含隐私）、标题**长度**、
 *          备注**长度**、参数字段清单、几个枚举/数字参数
 *   ❌ 不记：标题内容、备注内容（它们才是隐私）
 * 纯函数，好测。
 */
export function summarizeArgs(args) {
  const a = args && typeof args === 'object' ? args : {}
  const out = { fields: knownNames(Object.keys(a)) }
  if (typeof a.when === 'string') out.when = safeWhen(a.when)
  if (typeof a.title === 'string') out.titleLength = a.title.length
  if (typeof a.note === 'string') out.noteLength = a.note.length
  if (typeof a.advance_minutes === 'number') out.advance = a.advance_minutes
  if (typeof a.days === 'number') out.days = a.days
  if (typeof a.done === 'boolean') out.done = a.done
  return out
}

/** 环境摘要：贴进 Issue 的开头，省得来回问版本 */
export function envSummary({ pluginVersion, dshVersion, nodeVersion } = {}) {
  const diag = getDiagnostics()
  return [
    `插件版本: ${pluginVersion ?? 'unknown'}`,
    `DSH 版本: ${dshVersion ?? 'unknown'}`,
    `Node: ${nodeVersion ?? process.version}`,
    `平台: ${process.platform} ${process.arch}`,
    `错误计数: ${diag.errorCount}`,
    `最近错误: ${diag.lastError ?? '无'}`,
    '日志文件: ' + LOG_LABEL,
  ].map(sanitize).join('\n')
}
