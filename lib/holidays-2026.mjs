/**
 * lib/holidays-2026.mjs —— 内置节假日表：2026 数据 + 年度表注册与合并
 * ============================================================================
 * 这个文件有两件事（文件名是历史包袱：lib/server.mjs 一直直接 import 它，
 * 所以注册表留在这里，不另起新文件牵动别的模块）：
 *
 *   1. 2026 年的数据本身（下面 HOLIDAYS_2026，口径见文件内注释）
 *   2. **年度表的注册与合并**：builtinWorkdays() 把所有年份合成一张表；
 *      builtinWorkdaysRange() 额外给出"覆盖到哪一天"，供 UI 明确提示边界。
 *
 * 为什么要按年份合并：内置表是静态数据，只写到某一年。合并 + 暴露截止日期后，
 * 跨年的「工作日提醒」才不会在 1 月 1 日静默漏掉假期（2027-01-01 是周五，
 * 只有 2026 表时会被当成上班日排进重复里）。表外的日期只能退化成
 * "周一到周五都算上班"，这个降级必须让 UI 说出来，不能装作没发生。
 *
 * 新增年份的步骤（两分钟）：
 *   ① 放一张同结构的 lib/holidays-YYYY.mjs（导出 HOLIDAYS_YYYY / HOLIDAY_META）
 *   ② 在下面 import 一行，并加进 BUILTIN_YEAR_TABLES
 *   test/timebase.test.mjs 会检查磁盘上的年度表文件都登记过，漏了会红。
 *
 * 数据口径：只收录 **跟默认作息（周一到周五上班）不同** 的日期。
 *   · off  → 落在工作日的放假日（需要从重复里排除）
 *   · work → 落在周末的调休上班日（需要额外加进重复里）
 * ============================================================================
 */
import { readdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { HOLIDAYS_2027, HOLIDAY_META as HOLIDAY_META_2027 } from './holidays-2027.mjs'

export { HOLIDAYS_2027, HOLIDAY_META_2027 }

export const HOLIDAY_META = {
  year: 2026,
  source: '国务院办公厅 2026 年部分节假日安排（2025-11-04 发布）',
  url: 'https://www.news.cn/20251104/76de5bdd2fb249b6a35c83b96115df8b/c.html',
  /** 本插件收录这张表的日期 */
  compiledAt: '2026-11-13',
}

/** 2026：放假（落在周一~周五的那些）+ 调休上班（落在周末的那些） */
export const HOLIDAYS_2026 = {
  // 元旦：1/1(四)~1/3(六) 放假，1/4(日) 上班
  '2026-01-01': 'off',
  '2026-01-02': 'off',
  '2026-01-04': 'work',
  // 春节：2/15(日)~2/23(一) 放假，2/14(六)、2/28(六) 上班
  '2026-02-16': 'off',
  '2026-02-17': 'off',
  '2026-02-18': 'off',
  '2026-02-19': 'off',
  '2026-02-20': 'off',
  '2026-02-23': 'off',
  '2026-02-14': 'work',
  '2026-02-28': 'work',
  // 清明：4/4(六)~4/6(一) 放假（4/4、4/5 本来就是周末，只收 4/6）
  '2026-04-06': 'off',
  // 劳动节：5/1(五)~5/5(二) 放假，5/9(六) 上班
  '2026-05-01': 'off',
  '2026-05-04': 'off',
  '2026-05-05': 'off',
  '2026-05-09': 'work',
  // 端午：6/19(五)~6/21(日) 放假
  '2026-06-19': 'off',
  // 中秋：9/25(五)~9/27(日) 放假
  '2026-09-25': 'off',
  // 国庆：10/1(四)~10/7(三) 放假，9/20(日)、10/10(六) 上班
  '2026-10-01': 'off',
  '2026-10-02': 'off',
  '2026-10-05': 'off',
  '2026-10-06': 'off',
  '2026-10-07': 'off',
  '2026-09-20': 'work',
  '2026-10-10': 'work',
}

/**
 * 已登记的内置年度表（按年份升序）。
 * 合并时同一天以**年份更大**的表为准（新年度数据更可信）；正常不会有重复日期。
 */
export const BUILTIN_YEAR_TABLES = Object.freeze([
  Object.freeze({ year: 2026, meta: HOLIDAY_META, table: HOLIDAYS_2026 }),
  Object.freeze({ year: 2027, meta: HOLIDAY_META_2027, table: HOLIDAYS_2027 }),
])

/** 磁盘上实际存在的年度表文件（年份升序）。用来发现"加了文件却忘了登记"。 */
export function holidayYearFiles() {
  try {
    const dir = dirname(fileURLToPath(import.meta.url))
    return readdirSync(dir)
      .map((name) => /^holidays-(\d{4})\.mjs$/.exec(name))
      .filter(Boolean)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b)
  } catch {
    return []
  }
}

/**
 * 把多张年度表合成一张 { 'YYYY-MM-DD': 'work'|'off' }。
 * @param {Array<{year:number, table:Record<string,string>}>} yearTables
 * @returns {{ table: Record<string,string>, conflicts: Array<{date:string, from:{year:number,kind:string}, to:{year:number,kind:string}}> }}
 */
export function mergeYearTables(yearTables = BUILTIN_YEAR_TABLES) {
  const table = {}
  const yearOf = {}
  const conflicts = []
  const sorted = [...(yearTables ?? [])].filter((t) => t && Number.isInteger(t.year)).sort((a, b) => a.year - b.year)
  for (const { year, table: rows } of sorted) {
    for (const [date, kind] of Object.entries(rows ?? {})) {
      if (Object.hasOwn(table, date) && table[date] !== kind) {
        conflicts.push({ date, from: { year: yearOf[date], kind: table[date] }, to: { year, kind } })
      }
      table[date] = kind
      yearOf[date] = year
    }
  }
  return { table, conflicts }
}

/**
 * 合并后的内置表（默认就是所有已登记年份）。
 * 保持返回**纯对象**：lib/server.mjs 的 /workdays 接口和 buildWorkdayRecurrence
 * 都直接拿它当表用；覆盖范围另看 builtinWorkdaysRange()。
 * @param {{yearTables?: Array<{year:number, table:Record<string,string>}>}} [options]
 */
export function builtinWorkdays(options = {}) {
  return mergeYearTables(options?.yearTables ?? BUILTIN_YEAR_TABLES).table
}

/**
 * 内置表的覆盖范围：表本身 + "覆盖到哪一天" + 缺表/漏登记提示。
 * UI 可以原样显示 label；判断某天有没有内置数据用 isCoveredByRange()。
 * @param {{yearTables?: Array<{year:number, table:Record<string,string>}>}} [options]
 * @returns {{
 *   table: Record<string,string>, years: number[],
 *   validFrom: string|null, validThrough: string|null,
 *   complete: boolean, gaps: number[], conflicts: Array<{date:string,years:number[]}>,
 *   unregisteredYears: number[], label: string, hint: string|null,
 * }}
 */
export function builtinWorkdaysRange(options = {}) {
  const usingDefault = !options?.yearTables
  const yearTables = [...(options?.yearTables ?? BUILTIN_YEAR_TABLES)]
    .filter((t) => t && Number.isInteger(t.year) && t.table)
    .sort((a, b) => a.year - b.year)
  const { table, conflicts } = mergeYearTables(yearTables)
  const years = yearTables.map((t) => t.year)
  const unregisteredYears = usingDefault ? holidayYearFiles().filter((y) => !years.includes(y)) : []

  if (!years.length) {
    return {
      table,
      years: [],
      validFrom: null,
      validThrough: null,
      complete: false,
      gaps: [],
      conflicts,
      unregisteredYears,
      label: '内置节假日表为空',
      hint: '一条内置表都没有：所有日期按周一~周五默认作息算，节假日可能漏排。',
    }
  }

  const validFrom = `${years[0]}-01-01`
  const validThrough = `${years[years.length - 1]}-12-31`
  // 中间年份缺表（例如有 2026、2028 却没有 2027）会让那一年的调休静默失效
  const gaps = []
  for (let y = years[0]; y <= years[years.length - 1]; y += 1) {
    if (!years.includes(y)) gaps.push(y)
  }
  return {
    table,
    years,
    validFrom,
    validThrough,
    complete: gaps.length === 0 && unregisteredYears.length === 0,
    gaps,
    conflicts,
    unregisteredYears,
    label: `内置节假日表覆盖 ${validFrom} ~ ${validThrough}`,
    hint: `内置表只覆盖到 ${validThrough}：之后的日期按周一到周五默认作息算，节假日可能漏排。`,
  }
}

/**
 * 某个 YYYY-MM-DD 是否落在这张内置表的覆盖范围内。
 * 覆盖范围之外不是"错误"，而是"只能按默认作息猜"—— UI 应该提示用户。
 */
export function isCoveredByRange(range, dateStr) {
  const s = String(dateStr ?? '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  if (!range?.validFrom || !range?.validThrough) return false
  return s >= range.validFrom && s <= range.validThrough
}
