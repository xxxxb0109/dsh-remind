/** 钉钉个人主日历。只读探测、按范围查询和单次新增。凭据仅供当前会话使用。 */
import { createHash } from 'node:crypto'
import { requestSignal } from './lifetime.mjs'

const origin = 'https://calendar.dingtalk.com'
const minute = 60000
const pending = new Map()
const confirmed = new Map()
const listName = 'list_calendar_events'
const createName = 'create_calendar_event'
const fail = () => { throw new Error('钉钉日历请求未完成，请核对授权和连接。') }
const check = ok => { if (!ok) fail() }
// 对外只返回本地定义的提示，不转发错误正文、URL 或认证头。
export class DingProbeError extends Error {}
const invalidReply = '无法识别钉钉主日历响应。'
function probeFailure(status) {
  if (status === 401) return '钉钉未接受日历专用凭据。'
  if (status === 403) return '钉钉拒绝访问主日历。'
  if (status === 404) return '找不到主日历。'
  if (status === 429) return '钉钉请求过于频繁。'
  if (status >= 500 && status < 600) return '钉钉日历服务暂时不可用。'
  return invalidReply
}
const stamp = ms => new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z'
const validMs = ms => Number.isSafeInteger(ms) && ms > 0 && ms < 253402300800000
const unescapeText = value => value.replace(/\\([\\,;nN])/g, (_, ch) => /n/i.test(ch) ? '\n' : ch)
const escapeText = value => value.replace(/[\\;,]/g, ch => '\\' + ch).replace(/\r\n?|\n/g, '\\n')
const clean = value => value.replace(/[\r\n\t]+/g, ' ').trim()
const sameTitle = (a,b) => a.trim().normalize('NFKC') === b.trim().normalize('NFKC')

function absoluteTime(value) {
  const match = typeof value === 'string' && /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.000)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value)
  check(match && new Date(match[1]).toISOString().slice(0,10) === match[1])
  return Date.parse(value)
}

function fold(line) {
  let out = '', size = 0
  for (const ch of line) {
    const n = Buffer.byteLength(ch)
    if (size + n > 75) { out += '\r\n '; size = 1 }
    size += n
    out += ch
  }
  return out
}

function calendar({ title, start, end, location, note }, uid) {
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//DSH//Calendar//CN', 'CALSCALE:GREGORIAN',
    'BEGIN:VEVENT', 'UID:' + uid, 'DTSTAMP:' + stamp(Date.now()), 'DTSTART:' + stamp(start),
    'DTEND:' + stamp(end), 'SUMMARY:' + escapeText(title),
    ...(location ? ['LOCATION:' + escapeText(location)] : []),
    ...(note ? ['DESCRIPTION:' + escapeText(note)] : []),
    'END:VEVENT', 'END:VCALENDAR', '',
  ].map(fold).join('\r\n')
}

// 钉钉回读有时将 UTC 改写为中国时区。其它未知基准拒绝猜测。
function instant(field) {
  const match = /^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)(Z)?)?$/.exec(field.value)
  check(match)
  const [, y, mo, d, h = '00', m = '00', s = '00', z] = match
  const zone = /;TZID="?([^";]+)"?/i.exec(field.params)?.[1]
  check(!zone || ['UTC','Asia/Shanghai','Asia/Chongqing','GMT'].includes(zone))
  check(!(z && zone && !['UTC','GMT'].includes(zone)))
  const wall = Date.UTC(+y, +mo-1, +d, +h, +m, +s)
  check(validMs(wall) && stamp(wall) === `${y}${mo}${d}T${h}${m}${s}Z`)
  return wall - (z || ['UTC','GMT'].includes(zone) ? 0 : 8 * 3600000)
}

// RFC 5545 第 3.6.1 节和第 3.3.6 节。仅处理 instant 接受的时区。
function eventEnd(fields, start, first) {
  const dateOnly = /^\d{8}$/.test(first.value)
  const last = fields.get('DTEND'), duration = fields.get('DURATION')
  if (last) {
    check(!duration && /^\d{8}$/.test(last.value) === dateOnly)
    const end = instant(last)
    check(end > start)
    return end
  }
  if (!duration) return dateOnly ? start + 86400000 : start
  const value = duration.value
  check(value.length <= 64)
  const match = /^\+?P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/.exec(value)
  check(match && !value.endsWith('T') && !(dateOnly && value.includes('T')))
  const [, weeks=0, days=0, hours=0, minutes=0, seconds=0] = match
  check(!(hours && seconds && !minutes))
  const end = start + (weeks*604800 + days*86400 + hours*3600 + minutes*60 + Number(seconds))*1000
  check(validMs(end) && end > start)
  return end
}

function parseEvents(ics, expectedNote = '') {
  const rows = [], stack = []
  let fields, alarm = false, events = 0
  const unfolded = ics.replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '')
  check(unfolded.trim().startsWith('BEGIN:VCALENDAR') && unfolded.trim().endsWith('END:VCALENDAR'))
  for (const line of unfolded.trim().split('\n')) {
    if (!line) continue
    if (line.startsWith('BEGIN:')) {
      const type = line.slice(6).trim()
      if (type === 'VEVENT') {
        check(stack.length === 1 && stack[0] === 'VCALENDAR')
        fields = new Map()
        alarm = false
        events++
      }
      if (type === 'VALARM' && stack.at(-1) === 'VEVENT') alarm = true
      stack.push(type)
      continue
    }
    if (line.startsWith('END:')) {
      const type = line.slice(4).trim()
      check(type === stack.pop())
      if (type !== 'VEVENT') continue
      if (fields.get('STATUS')?.value.toUpperCase() === 'CANCELLED') continue
      // 不把未展开的系列当作只有第一天，避免漏查重。
      check(!fields.has('RRULE') && !fields.has('RDATE') && !fields.has('EXDATE'))
      const id = fields.get('UID')?.value
      const title = clean(unescapeText(fields.get('SUMMARY')?.value ?? ''))
      const location = clean(unescapeText(fields.get('LOCATION')?.value ?? ''))
      const first = fields.get('DTSTART')
      const start = instant(first)
      const end = eventEnd(fields, start, first)
      check(id && !/[\s\p{Cc}]/u.test(id) && title)
      // 仅在核对新增时比较 VEVENT 备注，不把正文放入日程对象、回执或日志。
      const noteMatches = !expectedNote ||
        unescapeText(fields.get('DESCRIPTION')?.value ?? '') === expectedNote.replace(/\r\n?/g, '\n')
      rows.push({ id, title, start, end, ...(location ? { location } : {}), hasAlarm: alarm,
        ...(expectedNote ? { noteMatches } : {}) })
      continue
    }
    if (stack.at(-1) !== 'VEVENT') continue
    const match = /^(UID|SUMMARY|LOCATION|DESCRIPTION|DTSTART|DTEND|DURATION|RRULE|RDATE|EXDATE|STATUS)(;[^:]*)?:(.*)$/i.exec(line)
    if (!match) continue
    const name = match[1].toUpperCase()
    if (name === 'DESCRIPTION' && !expectedNote) continue
    check(!fields.has(name))
    fields.set(name, { params: match[2] ?? '', value: match[3] })
  }
  check(!stack.length && events > 0)
  return rows
}

function xmlText(raw) {
  const cdata = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(raw.trim())
  if (cdata) return cdata[1]
  const entities = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }
  return raw.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[a-f0-9]+);/gi, (_, key) => {
    const lower = key.toLowerCase()
    if (Object.hasOwn(entities, lower)) return entities[lower]
    return String.fromCodePoint(lower[1] === 'x' ? parseInt(lower.slice(2), 16) : +lower.slice(1))
  })
}

function responses(xml, probing = false, missingResource = '') {
  check(!/<!DOCTYPE|<!ENTITY|<(?:[\w-]+:)?(?:error|limit|number-of-matches-within-limits)\b/i.test(xml))
  if (/^\s*(?:<\?xml[^>]*>\s*)?<(?:[\w-]+:)?multistatus\b[^>]*\/>\s*$/i.test(xml)) return []
  const root = /^\s*(?:<\?xml[^>]*>\s*)?<((?:[\w-]+:)?multistatus)\b[^>]*>([\s\S]*)<\/\1>\s*$/i.exec(xml)
  check(root)
  const rows = []
  const extra = root[2].replace(/<((?:[\w-]+:)?response)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, tag, body) => {
    // 可选权限属性的 404 表示未声明，不能掩盖主集合或事件查询失败。
    if (probing) body = body.replace(/<((?:[\w-]+:)?propstat)\b[^>]*>[\s\S]*?<\/\1>/gi, block =>
      /<(?:[\w-]+:)?status\b[^>]*>\s*HTTP\/[\d.]+\s+404\b/i.test(block) &&
      !/<(?:[\w-]+:)?resourcetype\b/i.test(block) ? '' : block)
    const href = /<(?:[\w-]+:)?href\b[^>]*>([^<]*)<\/(?:[\w-]+:)?href>/i.exec(body)?.[1]
    const statuses = [...body.matchAll(/<(?:[\w-]+:)?status\b[^>]*>([^<]*)</gi)]
    // 仅允许单条核对的目标本身缺失。列表查询、授权失败和其他资源仍严格拒绝。
    if (missingResource && statuses.length === 1 && /^\s*HTTP\/[\d.]+\s+404\b/i.test(statuses[0][1])) {
      check(href && [missingResource, origin + missingResource].includes(xmlText(href.trim())))
      check(!/<(?:[\w-]+:)?(?:propstat|calendar-data)\b/i.test(body))
      rows.push({ missing:true })
      return ''
    }
    check(href && statuses.length && statuses.every(m => /^\s*HTTP\/[\d.]+\s+200\b/i.test(m[1])))
    rows.push({ href: xmlText(href.trim()), body })
    return ''
  })
  check(!extra.trim() && rows.length <= 1000)
  return rows
}

async function readText(response) {
  const limit = 2 * 1024 * 1024
  check(Number(response.headers.get('content-length')) <= limit)
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = '', size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return text + decoder.decode()
      size += value.byteLength
      check(size <= limit)
      text += decoder.decode(value, { stream: true })
    }
  } finally { reader.cancel().catch(() => {}) }
}

const tool = (name, properties) => ({ name, inputSchema: { type: 'object', properties } })
const str = { type: 'string' }, int = { type: 'integer' }
const result = data => ({ structuredContent: { success: true, result: data } })

export function openDingDav({ username, password } = {}, { fetchImpl = globalThis.fetch, writing = false, guard = () => {} } = {}) {
  check(typeof username === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(username))
  check(typeof password === 'string' && password.trim() && password.length <= 512 && !/[\p{Cc}\p{Cs}]/u.test(password))
  const collection = `/dav/${username}/primary/`
  const authorization = 'Basic ' + Buffer.from(username + ':' + password, 'utf8').toString('base64')
  const canWrite = writing === true
  let requests = 0
  async function request(method, resource, body, allowed, onDispatch) {
    const controller = new AbortController()
    let timer
    const send = async () => {
      check(++requests <= 32 && (!resource || /^[\da-f-]{36}(?:\.ics)?$/.test(resource)))
      const url = origin + collection + resource
      const headers = { Authorization: authorization, 'Cache-Control': 'no-cache' }
      if (method === 'PUT') {
        check(canWrite)
        headers['If-None-Match'] = '*'
        headers['Content-Type'] = 'text/calendar; charset=utf-8'
      } else if (body) {
        headers.Depth = method === 'REPORT' ? '1' : '0'
        headers['Content-Type'] = 'application/xml; charset=utf-8'
      }
      const signal = requestSignal(controller.signal)
      check(await guard() !== false && !signal.aborted)
      onDispatch?.()
      const response = await fetchImpl(url, { method, headers, body, signal,
        credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' })
      try {
        check(!signal.aborted && !response.redirected && (!response.url || response.url === url))
        if (method === 'PROPFIND' && response.status !== 207) throw new DingProbeError(probeFailure(response.status))
        check(allowed.includes(response.status))
        const text = method === 'PUT' || response.status >= 400 ? '' : await readText(response)
        check(await guard() !== false && !signal.aborted)
        return { status: response.status, text }
      } finally {
        if (response.body && !response.body.locked) response.body.cancel().catch(() => {})
      }
    }
    try {
      return await Promise.race([send(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error()), 12000)
      })])
    } catch (error) {
      if (method === 'PROPFIND') {
        if (error instanceof DingProbeError) throw error
        throw new DingProbeError('无法连接钉钉日历，请检查网络连接。')
      }
      fail()
    } finally { clearTimeout(timer); controller.abort() }
  }

  async function probe() {
    try {
      const xml = '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop>'
        + '<d:resourcetype/><d:current-user-privilege-set/><c:supported-calendar-component-set/></d:prop></d:propfind>'
      const data = responses((await request('PROPFIND', '', xml, [207])).text, true)
      check(data.length === 1)
      const target = data[0].href.replace(/\/?$/, '/')
      check([collection, origin + collection].includes(target))
      const { body } = data[0]
      const types = /<(?:[\w-]+:)?resourcetype\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?resourcetype>/i.exec(body)?.[1]
      check(types && /<(?:[\w-]+:)?calendar(?:\s|\/?>)/i.test(types))
      // 只认主日历明确声明的类型。无声明时不猜测待办能力。
      let tasks
      const properties = body.replace(/<!--[\s\S]*?-->/g,'')
      const groups = [...properties.matchAll(/<((?:[\w-]+:)?supported-calendar-component-set)\b[^>]*>([\s\S]*?)<\/\1>/gi)]
      if (/<(?:[\w-]+:)?supported-calendar-component-set\b/i.test(properties)) {
        check(groups.length === 1)
        const names = [...groups[0][2].matchAll(/<(?:[\w-]+:)?comp(?=\s)[^>]*?\sname\s*=\s*["']([a-z0-9-]+)["']/gi)]
          .map(m=>m[1].toUpperCase())
        check(names.includes('VEVENT'))
        tasks = names.includes('VTODO')
      }
      let writable = null
      if (/<(?:[\w-]+:)?current-user-privilege-set\b/i.test(body)) {
        const acl = /<(?:[\w-]+:)?current-user-privilege-set\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?current-user-privilege-set>/i.exec(body)?.[1]
        check(acl && /<(?:[\w-]+:)?(?:read|all)(?:\s|\/?>)/i.test(acl))
        writable = /<(?:[\w-]+:)?(?:bind|write|all)(?:\s|\/?>)/i.test(acl)
      }
      return { ok: true, readOnly: true, writable, ...(tasks === undefined ? {} : { tasks }) }
    } catch (error) {
      if (error instanceof DingProbeError) throw error
      throw new DingProbeError(invalidReply)
    }
  }

  const list = range => query(range)
  async function query({ from, to } = {}, expectedNote = '') {
    try {
      check(validMs(from) && validMs(to) && to > from && to - from <= 31 * 86400000)
      const range = `start="${stamp(from)}" end="${stamp(Math.ceil(to / 1000) * 1000)}"`
      const xml = '<c:calendar-query xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:d="DAV:">'
        + `<d:prop><c:calendar-data><c:expand ${range}/></c:calendar-data></d:prop>`
        + '<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">'
        + `<c:time-range ${range}/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`
      const data = responses((await request('REPORT', '', xml, [207])).text)
      const rows = []
      for (const { href, body } of data) {
        const path = href.startsWith(origin + '/') ? href.slice(origin.length) : href
        if (path === collection.slice(0,-1)) continue
        check(path.startsWith(collection))
        const resource = path.slice(collection.length)
        if (!resource) continue
        check(/^[\w.@+-]+$/.test(resource) && !['.','..'].includes(resource))
        const block = /<(?:[\w-]+:)?calendar-data\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?calendar-data>/i.exec(body)
        check(block)
        for (const row of parseEvents(xmlText(block[1]), expectedNote)) {
          if (row.start < to && (row.start === row.end ? row.start >= from : row.end > from)) rows.push(row)
          check(rows.length <= 1000)
        }
      }
      return rows
    } catch { fail() }
  }

  async function readBack(uid, expectedNote) {
    for (const path of [uid, uid + '.ics']) {
      const read = await request('GET', path, undefined, [200,404,405])
      if (read.status === 200) return parseEvents(read.text, expectedNote)
    }
    // 服务端可能只索引带 .ics 的原路径。始终只查本地生成的同一 UID，绝不重发 PUT。
    for (const suffix of ['', '.ics']) {
      const path = collection + uid + suffix
      const xml = '<c:calendar-multiget xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:d="DAV:">'
        + '<d:prop><c:calendar-data/></d:prop><d:href>' + path + '</d:href></c:calendar-multiget>'
      const data = responses((await request('REPORT', '', xml, [207])).text, false, path)
      check(data.length <= 1)
      if (!data.length || data[0].missing) continue
      const { href, body } = data[0]
      check([collection + uid, origin + collection + uid].includes(href.replace(/\.ics$/, '')))
      const block = /<(?:[\w-]+:)?calendar-data\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?calendar-data>/i.exec(body)
      check(block)
      return parseEvents(xmlText(block[1]), expectedNote)
    }
    fail()
  }

  async function create(input = {}) {
    check(canWrite && input && !Object.keys(input).some(k => !['title','start','end','location','note'].includes(k)))
    const { title, start, end, location = '', note = '' } = input
    check(typeof title === 'string' && title.trim() && title.length <= 256 &&
      typeof location === 'string' && location.length <= 512 && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(title + location) &&
      typeof note === 'string' && note.length <= 4096 && !/[\p{Cc}\p{Cs}]/u.test(note.replace(/[\r\n\t]/g,'')))
    check(validMs(start) && validMs(end) && start > Date.now() && start % 1000 === 0 &&
      end % 1000 === 0 && end > start && end - start <= 1440 * minute)
    const key = createHash('sha256').update(JSON.stringify([origin, username, title.trim().normalize('NFKC'), start])).digest('hex')
    for (const [k,v] of pending) if (v.until < Date.now()) pending.delete(k)
    for (const [k,until] of confirmed) if (until < Date.now()) confirmed.delete(k)
    const unresolved = () => ({ ok:false, uncertain:true,
      ...(pending.get(key)?.serverCreated ? { serverCreated:true, verified:false } : {}) })
    if (pending.has(key)) return unresolved()
    const attempt = { until:Infinity, serverCreated:false }
    pending.set(key, attempt)
    let sent = false
    try {
      check((await probe()).writable !== false)
      const before = await query({ from: start - minute, to: start + minute }, note)
      const matches = row => row.start === start && sameTitle(row.title, title)
      const exact = row => matches(row) && row.end === end && (row.location ?? '') === location.trim()
        && (!note || row.noteMatches === true)
      const existing = before.filter(matches)
      if (existing.length) return existing.length === 1 && exact(existing[0])
        ? { ok: true, created: false, existing: true, id: existing[0].id }
        : { ok: false, existing: true, conflict: true }
      // 索引可能晚于回读。跨进程重放仍使用同一资源路径和条件头。
      if (confirmed.has(key)) return { ok: false, uncertain: true }
      check(start > Date.now())
      const uid = [key.slice(0,8),key.slice(8,12),'4'+key.slice(13,16),'8'+key.slice(17,20),key.slice(20,32)].join('-')
      const body = calendar({ title, start, end, location, note }, uid)
      await request('PUT', uid + '.ics', body, [201], () => {
        // 只有真正开始发送后，才需要锁住结果未知的新增请求。
        sent = true
        attempt.until = Date.now() + 10 * minute
      })
      // 服务器已返回 201。回读失败不应把已创建的日程说成未提交。
      attempt.serverCreated = true
      const rows = await readBack(uid, note)
      check(rows.length === 1 && rows[0].id === uid && exact(rows[0]))
      confirmed.set(key, Date.now() + 10 * minute)
      pending.delete(key)
      return { ok: true, created: true, verified: true, id: uid, hasAlarm: rows[0].hasAlarm }
    } catch {
      if (sent) return unresolved()
      fail()
    } finally { if (!sent) pending.delete(key) }
  }

  const tools = [tool(listName, { startTime: int, endTime: int })]
  if (canWrite) tools.push(tool(createName, { summary: str, startDateTime: str, endDateTime: str, location: str, description: str }))
  async function call(name, args) {
    try {
      if (name === listName) {
        check(Object.keys(args).every(k => ['startTime','endTime'].includes(k)))
        return result({ events: await list({ from: args.startTime, to: args.endTime }), hasMore: false })
      }
      check(name === createName && !Object.keys(args).some(k => !['summary','startDateTime','endDateTime','location','description'].includes(k)))
      const reply = await create({ title: args.summary, start: absoluteTime(args.startDateTime), end: absoluteTime(args.endDateTime),
        location: args.location, note: args.description })
      check(reply.ok && reply.created)
      return result({ id: reply.id })
    } catch { fail() }
  }
  return { probe, list, create, tools, call }
}
