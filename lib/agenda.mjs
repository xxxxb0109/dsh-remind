/**
 * 只读预览按实例计算，管理清单仍按日历资源操作。
 * 所有冲突按实际开始时刻归入同一分钟，避免夏令时回拨误报。
 */
import { wallPartsInTimeBase } from './caldav.mjs'
import { describeRrule, expandRowOccurrences, timeBasisOfRow } from './rrule.mjs'

const pad = n => String(n).padStart(2, '0')
const minute = date => Math.floor(+date / 60000)

const searchText = value => String(value ?? '').normalize('NFKC').toLowerCase().trim()

/** 仅在内存中匹配标题或地点。备注、资源链接等不参与搜索。 */
export function keywordFilter(keyword) {
  const needle = searchText(keyword)
  return row => !needle || searchText(row.title ?? row.summary).includes(needle)
    || searchText(row.location).includes(needle)
}

export function agenda(rows, { from = Date.now(), days = 7, check = null, keyword = '', timezone = 'auto', limit = 200 } = {}) {
  const start = check ? minute(check) * 60000 : +from
  const end = check ? start + 60000 : start + days * 86400000
  const base = timezone === 'auto' ? null : { mode: 'tzid', tzid: timezone }
  const matches = keywordFilter(check ? '' : keyword)
  const all = []
  const counts = new Map()
  let unsupported = 0
  let clipped = false
  for (const row of rows) {
    if (!row.managed || row.done || !row.hasAlarm) continue
    const show = matches(row)
    if (!timeBasisOfRow(row).supported || (!row.rrule && (row.exdates?.length || row.rdates?.length))) {
      if (show) unsupported++
      continue
    }
    const span = expandRowOccurrences(row, { from: new Date(start), before: end, limit: limit + 1 })
    if (show && span.length > limit) clipped = true
    for (const at of span) {
      if (+at < start || +at >= end) continue
      const key = minute(at)
      counts.set(key, (counts.get(key) || 0) + 1)
      // 同分钟统计仍包括其它标题的有效提醒，条数上限只用于匹配项。
      if (show) all.push({ at, row })
    }
  }
  all.sort((a, b) => a.at - b.at)
  const items = all.slice(0, limit).map(({ at, row }) => {
    const w = wallPartsInTimeBase(at, base)
    const day = `${w.year}-${pad(w.month)}-${pad(w.day)}`
    const time = `${pad(w.hour)}:${pad(w.minute)}${w.second ? ':' + pad(w.second) : ''}`
    return {
      day, time, whenLocal: day + ' ' + time, whenIso: at.toISOString(),
      title: row.title ?? row.summary, concurrent: counts.get(minute(at)),
      ...(row.location ? { location: row.location } : {}),
      repeatText: row.rrule ? describeRrule(row.rrule) : null,
    }
  })
  return {
    items, count: items.length, truncated: clipped || all.length > limit, unsupported, timezone,
    from: new Date(start).toISOString(), before: new Date(end).toISOString(),
  }
}
