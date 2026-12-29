/**
 * lib/workdays.mjs —— 工作日判定（含调休）
 * ============================================================================
 * 为什么单独一个模块：调休没有数学规律（周六大上班、工作日放假都可能有），
 * 必须有数据。设计上分两层，都是"静态数据 + 纯函数"：
 *
 *   1. 内置年度表（仓库里的 docs/workdays-YYYY.csv，发版时带一份）
 *   2. 用户自己的覆盖表（公司发的、学校课表；在设置页导入，优先级更高）
 *
 * 判定规则（顺序即优先级）：
 *   用户覆盖表 → 内置表 → 周一~周五算工作日，周六周日算休息
 *
 * 导入格式（CSV，Excel 直接能存）：
 *     date,type,note
 *     2026-10-01,off,国庆
 *     2026-10-10,work,调休上班
 *   · date 用 YYYY-MM-DD
 *   · type 只认 work / off（大小写不敏感）
 *   · note 可空；# 开头是注释；空行忽略；容忍 BOM / CRLF / 字段前后空格
 * ============================================================================
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** 日期字符串是不是真实存在的日历日（2026-02-31 / 2026-13-01 这类格式对、日子不存在的要挡掉） */
function isRealDate(dateStr) {
  if (!DATE_RE.test(dateStr)) return false
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

/** 把 CSV 文本解析成 { 'YYYY-MM-DD': 'work' | 'off' }，同时收集坏行 */
export function parseWorkdayCsv(text) {
  const overrides = {}
  const errors = []
  const raw = String(text ?? '').replace(/^\uFEFF/, '')
  const lines = raw.split(/\r?\n/)

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1
    const line = lines[i].trim()
    if (line === '' || line.startsWith('#')) continue
    // 表头
    if (/^date\s*,\s*type/i.test(line)) continue

    const cols = line.split(',').map((c) => c.trim())
    if (cols.length < 2) {
      errors.push({ line: lineNo, reason: '至少要有 date,type 两列', text: line })
      continue
    }
    const [date, type] = cols
    if (!DATE_RE.test(date)) {
      errors.push({ line: lineNo, reason: `日期格式不对（要 YYYY-MM-DD）：${date}`, text: line })
      continue
    }
    // 格式对但日子不存在（2026-02-31、2026-13-01）也要拒：写进表里永远匹配不到，用户以为改好了
    if (!isRealDate(date)) {
      errors.push({ line: lineNo, reason: `日期不存在（不是真实的日历日）：${date}`, text: line })
      continue
    }
    const kind = type.toLowerCase()
    if (kind !== 'work' && kind !== 'off') {
      errors.push({ line: lineNo, reason: `type 只能是 work 或 off：${type}`, text: line })
      continue
    }
    overrides[date] = kind
  }
  return { overrides, errors }
}

/** 一行 CSV（不带表头），给"下载模板"用 */
export const WORKDAY_CSV_TEMPLATE = [
  '# 工作日覆盖表：一行一个特殊日期',
  '# date,type,note —— type 填 work（上班）或 off（放假）',
  '# 不放心的日期不用写：默认周一到周五上班、周六周日休息',
  'date,type,note',
  '2026-10-01,off,国庆',
  '2026-10-10,work,调休上班',
].join('\r\n') + '\r\n'

/** 日期字符串 → 星期几（0=周日 … 6=周六）；坏日期返回 null */
function weekdayOf(dateStr) {
  if (!DATE_RE.test(dateStr)) return null
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null
  return dt.getUTCDay()
}

/** 默认作息：周一到周五上班 */
function defaultIsWorkday(dateStr) {
  const wd = weekdayOf(dateStr)
  if (wd === null) return null
  return wd >= 1 && wd <= 5
}

/**
 * 判断某天是不是工作日。
 * @param {string} dateStr YYYY-MM-DD
 * @param {{ builtin?: Record<string,string>, user?: Record<string,string> }} tables
 * @returns {{ isWorkday: boolean|null, source: 'user'|'builtin'|'default', reason?: string }}
 */
export function resolveWorkday(dateStr, tables = {}) {
  const user = tables.user ?? {}
  const builtin = tables.builtin ?? {}
  if (Object.hasOwn(user, dateStr)) {
    return { isWorkday: user[dateStr] === 'work', source: 'user' }
  }
  if (Object.hasOwn(builtin, dateStr)) {
    return { isWorkday: builtin[dateStr] === 'work', source: 'builtin' }
  }
  const fallback = defaultIsWorkday(dateStr)
  if (fallback === null) return { isWorkday: null, source: 'default', reason: '日期不合法' }
  return { isWorkday: fallback, source: 'default' }
}

/** 合并两张表（用户优先），给面板/展开逻辑用 */
export function mergeWorkdays(builtin = {}, user = {}) {
  return { ...builtin, ...user }
}
