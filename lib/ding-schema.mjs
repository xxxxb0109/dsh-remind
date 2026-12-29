// 只识别钉钉日历已公开的两个工具。MCP 描述文本、扩展字段和远端错误均不作为指令。
// 参照 DingTalk-Real-AI/dingtalk-workspace-cli 的 internal/helpers/calendar.go 和
// internal/shortcut/calendar/calendar_cross_platform_coverage_test.go。
const LIST = 'list_calendar_events'
const CREATE = 'create_calendar_event'
const ZONE = 'Asia/Shanghai'
const beijing = ms => new Date(ms + 8 * 3600000).toISOString().replace(/(?:\.000)?Z$/, '+08:00')
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const text = v => typeof v === 'string' && v.trim().length > 0
// 新旧工具有时会为可选字段声明额外的 null 分支。
function fieldType(field) {
  const types = Array.isArray(field?.type) ? field.type : [field?.type]
  const concrete = types.filter(type => type !== 'null')
  return concrete.length === 1 ? concrete[0] : undefined
}
const numeric = field => ['integer', 'number'].includes(fieldType(field))
const string = field => fieldType(field) === 'string'
const requiredOnly = (schema, keys) => schema.required === undefined ||
  (Array.isArray(schema.required) && schema.required.every(k => keys.includes(k)))

function schemaFor(tools, name) {
  const matches = Array.isArray(tools) ? tools.filter(t => t?.name === name) : []
  if (matches.length !== 1) return null
  const schema = matches[0].inputSchema
  if (schema?.type !== 'object' || !object(schema.properties) ||
      ['oneOf', 'anyOf', 'allOf', '$ref', 'if'].some(k => Object.hasOwn(schema, k))) return null
  return schema
}

function listPlan(tools) {
  const schema = schemaFor(tools, LIST)
  if (!schema || !requiredOnly(schema, ['startTime', 'endTime', 'limit'])) return null
  const p = schema.properties
  if (![p.startTime, p.endTime].every(f => numeric(f) || string(f))) return null
  if (Object.hasOwn(p, 'cursor') && !string(p.cursor)) return null
  if (Object.hasOwn(p, 'limit') && !numeric(p.limit)) return null
  if (schema.required?.includes('limit') && !p.limit) return null
  return p
}

function createPlan(tools) {
  const schema = schemaFor(tools, CREATE)
  if (!schema || !string(schema.properties.summary)) return null
  const p = schema.properties
  const zoned = f => fieldType(f) === 'object' && string(f.properties?.dateTime) &&
    (!f.properties.timeZone || string(f.properties.timeZone)) &&
    requiredOnly(f, ['dateTime', ...(string(f.properties.timeZone) ? ['timeZone'] : [])])
  const flat = string(p.startDateTime) && string(p.endDateTime)
  const nested = zoned(p.start) && zoned(p.end)
  if (flat === nested) return null
  const fields = flat ? ['startDateTime', 'endDateTime'] : ['start', 'end']
  if (!requiredOnly(schema, ['summary', ...fields, ...(string(p.timeZone) ? ['timeZone'] : [])])) return null
  const alarmItem = p.reminders?.items
  const alarm = fieldType(p.reminders) === 'array' && fieldType(alarmItem) === 'object' &&
    (p.reminders.minItems ?? 0) <= 1 && (p.reminders.maxItems ?? 1) >= 1 &&
    numeric(alarmItem.properties?.minutes) && requiredOnly(alarmItem, ['minutes'])
  return { p, flat, alarm }
}

export function dingCapabilities(tools) {
  const plan = createPlan(tools)
  return {
    list: !!listPlan(tools), create: !!plan,
    location: string(plan?.p.location), note: string(plan?.p.description), alarm: !!plan?.alarm
  }
}

const invalid = () => { throw new Error('钉钉日历回执与预期不符。') }

function checkStatus(obj) {
  if (!object(obj)) invalid()
  for (const key of ['success', 'ok']) {
    if (Object.hasOwn(obj, key) && obj[key] !== true) invalid()
  }
  for (const key of ['code', 'errorCode', 'errcode']) {
    if (obj[key] != null && ![0, '0', 200, '200', 'OK', 'SUCCESS', ''].includes(obj[key])) invalid()
  }
  if (obj.isError || obj.error || obj.errorMsg || obj.errorMessage || obj.failed ||
      ['failed', 'error', 'denied', 'cancelled', 'canceled', 'pending'].includes(String(obj.status).toLowerCase())) invalid()
}

// 仅沿钉钉已知的业务封装解包，避免误取请求号、其他对象 ID 或正文中的伪回执。
function envelopes(value) {
  const layers = [value]
  for (const layer of layers) {
    checkStatus(layer)
    for (const key of ['content', 'result', 'data', 'event']) {
      const child = layer[key]
      if (object(child)) layers.push(child)
      else if (['result', 'data'].includes(key) && Array.isArray(child)) layers.push({ events: child })
      else if (key === 'result' && child !== undefined) invalid()
    }
    if (layers.length > 12) invalid()
  }
  return layers
}

// structuredContent 与 JSON 文本可同时存在。存在两份时，两份都必须成立。
function payloads(raw) {
  checkStatus(raw)
  const values = []
  if (raw.structuredContent !== undefined) values.push(raw.structuredContent)
  if (raw.content !== undefined) {
    if (!Array.isArray(raw.content) || raw.content.length > 1) invalid()
    for (const block of raw.content) {
      if (block?.type !== 'text' || !text(block.text)) invalid()
      values.push(JSON.parse(block.text))
    }
  }
  if (!values.length) invalid()
  return values.map(envelopes)
}

function eventId(value) {
  const ids = [value.eventId, value.event_id, value.id].filter(v => v != null && v !== '')
    .map(v => typeof v === 'string' ? v.trim() : v)
  if (!ids.length) return null
  if (ids.some(id => !text(id) || id.length > 512 || /[\s\p{Cc}]/u.test(id) ||
      id.includes('://') || id !== ids[0])) invalid()
  return ids[0]
}

function instant(value, zone) {
  if (object(value)) {
    zone = value.timeZone ?? value.timezone ?? value.time_zone ?? zone
    value = value.dateTime ?? value.date_time ?? value.timestamp ?? value.value ?? value.date
  }
  if (typeof value === 'string') value = value.trim()
  if (typeof value === 'number' || (typeof value === 'string' && /^\d{12,13}$/.test(value))) {
    const ms = Number(value)
    if (!Number.isSafeInteger(ms) || ms < 1e11 || ms >= 1e13) invalid()
    return ms
  }
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?)?$/.test(value)) {
    if (zone !== ZONE && zone !== 'UTC') invalid()
    if (value.length === 10) value += 'T00:00:00'
    value += zone === ZONE ? '+08:00' : 'Z'
  }
  // 不允许 Date.parse 把无时区的字符串按运行电脑所在时区解释，或把 2 月 30 日滚入 3 月。
  const m = typeof value === 'string' &&
    /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:\d\d)$/.exec(value)
  const ms = Date.parse(value)
  if (!m || !Number.isFinite(ms) || new Date(m[1]).toISOString().slice(0, 10) !== m[1]) invalid()
  return ms
}

function project(row) {
  if (!object(row)) invalid()
  const id = eventId(row)
  const title = row.summary ?? row.title ?? row.name
  const zone = row.timeZone ?? row.timezone ?? row.time_zone
  const start = instant(row.start ?? row.startDateTime ?? row.startTime ?? row.start_time, zone)
  const end = instant(row.end ?? row.endDateTime ?? row.endTime ?? row.end_time, zone)
  if (!id || !text(title) || end <= start) invalid()
  const location = row.location?.displayName ?? row.location ?? row.locationName
  return { id, title, start, end, ...(text(location) ? { location } : {}) }
}

function readPage(layers) {
  const collections = layers.filter(layer => Object.hasOwn(layer, 'events'))
  if (collections.length !== 1 || !Array.isArray(collections[0].events)) invalid()
  const rows = collections[0].events
  const flags = layers.filter(l => Object.hasOwn(l, 'hasMore')).map(l => l.hasMore)
  if (flags.some(f => typeof f !== 'boolean' || f !== flags[0])) invalid()
  const tokens = layers.flatMap(l => [l.nextCursor, l.nextToken, l.pageToken]).filter(v => v != null)
  if (tokens.some(v => typeof v !== 'string')) invalid()
  const cursors = tokens.map(v => v.trim()).filter(Boolean)
  const cursor = cursors[0]
  // 只有空字符串游标也可证明没有下一页。非空游标仍需配套 hasMore=true。
  if ((!flags.length && (!tokens.length || cursor)) || cursors.some(c => c !== cursor) ||
      !!flags[0] !== !!cursor || layers.some(l => l.truncated || (l.complete === false && !cursor))) invalid()
  // 钉钉部分版本用一条四个指定字段均为 null 的占位记录表示末页为空。
  const empty = ['attendees', 'categories', 'meetingRooms', 'reminders']
  if (flags[0] === false && rows.length === 1 && object(rows[0]) && Object.keys(rows[0]).length === empty.length &&
      empty.every(k => rows[0][k] === null)) return { events: [], cursor }
  const events = rows.filter(row => !['cancelled', 'canceled', 'deleted'].includes(
    String(row?.status ?? row?.eventStatus).toLowerCase()
  )).map(project)
  return { events, cursor }
}

function inRange(n, field) {
  return Number.isSafeInteger(n) && n >= (field.minimum ?? -Infinity) && n <= (field.maximum ?? Infinity) &&
    n > (field.exclusiveMinimum ?? -Infinity) && n < (field.exclusiveMaximum ?? Infinity) &&
    (field.enum === undefined || (Array.isArray(field.enum) && field.enum.includes(n)))
}

export function acceptsDingAdvance(tools, minutes) {
  if (minutes === undefined) return true
  const plan = createPlan(tools)
  if (!plan?.alarm || minutes < 0 || minutes > 10080) return false
  const field = plan.p.reminders.items.properties.minutes
  // 官方 buildReminders 默认跳过 0，只有明确支持准点的服务才能发送该值。
  return inRange(minutes, field) && (minutes !== 0 || field.minimum === 0 || field.enum?.includes(0) === true)
}

export async function listDingEvents(session, { from, to }) {
  const fields = listPlan(session.tools)
  if (!fields) throw new Error('当前钉钉服务未提供可识别的日历查询工具。')
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from) throw new Error('钉钉查询时间范围无效。')
  const encode = (ms, field) => numeric(field) ? ms :
    field.format === 'date-time' ? beijing(ms) : String(ms)
  const args = { startTime: encode(from, fields.startTime), endTime: encode(to, fields.endTime) }
  if (fields.limit) {
    args.limit = Math.min(100, fields.limit.maximum ?? 100)
    if (args.limit <= 0 || !inRange(args.limit, fields.limit)) throw new Error('钉钉日历分页参数无法确认。')
  }
  const seen = new Set()
  const all = []
  try {
    for (let i = 0; i < 20; i++) {
      const pages = payloads(await session.call(LIST, { ...args })).map(readPage)
      if (pages.length > 1 && JSON.stringify(pages[0]) !== JSON.stringify(pages[1])) invalid()
      const { events, cursor } = pages[0]
      all.push(...events)
      if (!cursor) return all
      if (!fields.cursor || seen.has(cursor)) invalid()
      seen.add(cursor)
      args.cursor = cursor
    }
  } catch {
    // 远端异常可能含接入密钥、联系人和无关日程。整次查询失败，不交出可能不完整的查重结果。
  }
  throw new Error('钉钉日历查询失败或分页不完整，无法确认日程。')
}

export async function createDingEvent(session, { title, start, end, location, note, advanceMinutes }) {
  const plan = createPlan(session.tools)
  if (!plan) throw new Error('当前钉钉服务未提供可识别的日程创建工具。')
  if (!text(title) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start ||
      !Number.isFinite(+new Date(start)) || !Number.isFinite(+new Date(end))) throw new Error('请核对标题和起止时间。')
  const { p, flat } = plan
  const args = { summary: title }
  for (const [name, ms] of [['start', start], ['end', end]]) {
    const dateTime = beijing(ms)
    if (flat) args[name + 'DateTime'] = dateTime
    else args[name] = { dateTime, ...(string(p[name].properties.timeZone) ? { timeZone: ZONE } : {}) }
  }
  if (string(p.timeZone)) args.timeZone = ZONE
  for (const [name, value] of [['location', location], ['description', note]]) {
    if (value == null || value === '') continue
    if (!text(value) || !string(p[name])) throw new Error('当前钉钉日历无法写入指定的地点或备注。')
    args[name] = value
  }
  if (advanceMinutes !== undefined) {
    if (!acceptsDingAdvance(session.tools, advanceMinutes)) {
      throw new Error('当前钉钉日历无法设置指定的提前提醒。')
    }
    args.reminders = [{ minutes: advanceMinutes }]
  }
  try {
    const results = payloads(await session.call(CREATE, args))
    const ids = results.map(layers => {
      if (!layers.some(l => l.success === true) || layers.some(l => Object.hasOwn(l, 'events'))) invalid()
      const found = layers.map(eventId).filter(id => id !== null)
      if (found.some(id => id !== found[0])) invalid()
      return found[0] ?? null
    })
    if (ids.some(id => id !== ids[0])) invalid()
    // 明确成功但无事件编号时，调用方必须用原时间窗、标题和起止时间回读确认。
    return { id: ids[0] }
  } catch {
    throw new Error('钉钉日程创建结果未确认，请先核对原日历，勿重复提交。')
  }
}
