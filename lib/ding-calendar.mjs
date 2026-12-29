/** 个人钉钉日历。只允许查看和单次创建，不提供邀请、修改、删除或自动转写。 */
import { DING, DING_ZONE, fingerprint, selectedSession, dingUnavailable } from './channel.mjs'
import { dingCapabilities, listDingEvents, createDingEvent, acceptsDingAdvance } from './ding-schema.mjs'
import { keywordFilter } from './agenda.mjs'

const minute = 60_000, day = 86_400_000
const base = { provider: 'dingtalk', calendar: DING, timezone: DING_ZONE }
const fail = (reason, more = {}) => ({ ...base, ok: false, reason, ...more })
const privateUrl = /https?:\/\/(?:mcp-gw|calendar)\.dingtalk\.com[^\s"'<>]*/gi
const display = s => String(s || '').replace(privateUrl, '[已隐藏接入地址]').replace(/[\r\n\t]/g, ' ').slice(0, 512)
const local = ms => new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ').replace(/:00$/, '')
const stamp = ms => new Date(ms).toISOString()
const parseCheckTime = (ms) => Math.floor(ms / minute) * minute

function weekData(events, from, to, keyword) {
  const active = events.filter(ev => ev.start >= from && ev.start < to).sort((a,b) => a.start - b.start)
  const counts = new Map()
  for (const ev of active) {
    const t = parseCheckTime(ev.start)
    counts.set(t, 1 + (counts.get(t) || 0))
  }
  const matches = active.filter(keywordFilter(keyword))
  const items = matches.slice(0, 200).map(ev => {
    const whenLocal = local(ev.start)
    return {
      title: display(ev.title), whenIso: stamp(ev.start), whenLocal, endIso: stamp(ev.end),
      day: whenLocal.slice(0,10), time: whenLocal.slice(11),
      ...(ev.location ? { location: display(ev.location) } : {}),
      concurrent: counts.get(parseCheckTime(ev.start)),
    }
  })
  return { items, from: stamp(from), before: stamp(to), count: items.length,
    truncated: matches.length > items.length, timezone: DING_ZONE, unsupported: 0 }
}

export async function dingUpcoming(state, args = {}, parseWhen) {
  const { days = 7, keyword = '', check_when } = args
  if (typeof keyword !== 'string' || (args.keyword !== undefined && !keyword.trim())) return fail('请提供搜索关键词。')
  if (check_when !== undefined && keyword) return fail('请单独查询同一分钟的日程，不要同时传入关键词。')
  if (!Number.isInteger(days) || days < 1 || days > 31) return fail('钉钉可一次查询 1 至 31 天，请缩小范围。')
  const check = check_when === undefined ? null : parseWhen?.(check_when, DING_ZONE)
  if (check_when !== undefined && !check) return fail('请提供要检查的准确时间。')
  const from = check ? parseCheckTime(+check) : Date.now()
  const to = from + (check ? minute : days * day)
  try {
    const session = await selectedSession(state)
    const events = []
    // 单次窗口不超过七天，窗口交界处跨日的长事件只保留一次。
    for (let t = from; t < to; t += 7 * day) {
      const until = Math.min(to, t + 7 * day)
      const range = { from: t, to: until }
      const batch = state.mode === 'caldav' ? await session.list(range) : await listDingEvents(session, range)
      events.push(...batch.filter(ev => ev.start >= t && ev.start < until))
    }
    return { ...base, ok: true, mode: check ? 'same_minute' : 'agenda', readOnly: true,
      ...weekData(events, from, to, keyword) }
  } catch { return fail('钉钉日程未能完整读取。请核对日历授权、日历选择和查询时间范围。') }
}

export async function dingPanel(state, summary = false) {
  const week = await dingUpcoming(state)
  if (!week.ok) return week
  if (summary) return { ...base, ok: true, exists: true, autoAdd: state.autoAdd,
    upcoming7d: week.count, next: week.items.slice(0,3), truncated: week.truncated }
  return { ...base, ok: true, exists: true, readOnly: true, week,
    items: week.items.map((item, i) => ({ ...item, uid: 'ding-view-' + i })) }
}

const inFlight = new Set()
const uncertain = new Map()
const retryWarning = '钉钉提交结果待核实。请先在钉钉核对，勿重复提交或改写到 iCloud。'
const pending = () => fail(retryWarning, { uncertain: true })

export async function addDingReminder(state, args, parseWhen) {
  if (!state.autoAdd) return fail('钉钉新增已暂停，请在「设置 → DSH 提醒」重新开启。', { paused: true })
  if (['repeat', 'repeat_on', 'repeat_until', 'repeat_count'].some(k => args[k] != null && args[k] !== '')) {
    return fail('钉钉通道仅支持单次日程。未将重复请求拆分或改成单次，请在钉钉设置重复规则。')
  }
  if (Object.keys(args).some(k => !['title','when','location','note','duration_minutes','advance_minutes','allow_duplicate','provider'].includes(k))) {
    return fail('只支持本人单次日程的标题、时间、地点、备注和提醒设置。')
  }
  if (args.allow_duplicate === true) return fail('钉钉通道不强制创建重复日程，请在钉钉核对。')
  const title = typeof args.title === 'string' ? args.title.trim() : ''
  const location = args.location ?? '', note = args.note ?? ''
  if (!title || title.length > 256 || typeof location !== 'string' || location.length > 512 ||
      /[\p{Cc}\p{Cs}]/u.test(title + location) || typeof note !== 'string' || note.length > 4096 ||
      /(?:mcp-gw|calendar)\.dingtalk\.com/i.test(title + location + note)) {
    return fail('请提供有效标题、地点和备注，不要包含接入地址或敏感凭据。')
  }
  const minutes = args.duration_minutes ?? 15
  const advanceMinutes = args.advance_minutes
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) return fail('时长请填 1 到 1440 的整数分钟。')
  if (advanceMinutes !== undefined && (!Number.isInteger(advanceMinutes) || advanceMinutes < 0 || advanceMinutes > 10080)) {
    return fail('提前分钟数须为 0 到 10080 的整数。')
  }
  const when = parseWhen(args.when, DING_ZONE)
  if (!when || +when <= Date.now()) return fail('请提供明确的未来时刻。未指定时区时按北京时间理解。')
  const start = Math.floor(+when / 1000) * 1000, end = start + minutes * minute
  // CalDAV 自带提交互斥、前置查重与按 UID 回读，避免额外发起 MCP 的查询与二次提交。
  if (state.mode === 'caldav') {
    if (advanceMinutes !== undefined) return fail('钉钉 CalDAV 采用钉钉默认提醒，不能指定提前量，未新增。')
    try {
      const dav = await selectedSession(state, true)
      const result = await dav.create({ title, start, end, location, note })
      if (result.serverCreated && result.uncertain) return fail(
        '钉钉服务器已确认创建，但未能完整核对日程内容。请在钉钉核对，勿重复新增。未来 7 天的日程也可在 DSH 侧栏「提醒」中刷新查看。手机系统日历可能稍后同步。',
        { serverCreated:true, verified:false, uncertain:true })
      if (result.uncertain) return pending()
      if (result.conflict) return fail('钉钉有同名同时日程，但场次、时长、地点或备注不一致。未新增，请先核对。', { existing:true, conflict:true })
      const echo = { ...base, title, whenIso: stamp(start), whenLocal: local(start), endIso: stamp(end) }
      if (result.ok && result.existing) return { ...echo, ok:true, existing:true, created:false,
        message:'钉钉已有同名同时日程。未重复创建，未更改原有备注或提醒。' }
      if (!result.ok || !result.created || !result.verified) return pending()
      return { ...echo, ok:true, created:true, verified:true, durationMinutes:minutes,
        ...(location ? { location } : {}),
        message:'钉钉主日历已回读确认。手机通知与系统日历同步受设备设置影响。' }
    } catch { return fail('未能核对钉钉主日历、写入权限或目标时段。未提交新增，请检查连接。') }
  }
  const check = { from: start - minute, to: start + minute }
  const key = fingerprint(JSON.stringify([state.file, state.mode, state.encrypted ?? state.envHash, title.normalize('NFKC'), start]))
  if (inFlight.has(key)) return fail('同一日程正在核对中，请等待上一次回执。', { pending: true })
  inFlight.add(key)
  let submitted = false
  try {
    const session = await selectedSession(state, true)
    const cap = dingCapabilities(session.tools)
    if (!cap.list || !cap.create) return fail('钉钉服务未同时提供可用的日历查询和创建能力，未新增。')
    if ((location && !cap.location) || (note && !cap.note) || !acceptsDingAdvance(session.tools, advanceMinutes)) {
      return fail('钉钉接口不支持本次指定的地点、备注或提前量，未新增。请确认是否调整要求，不能自动忽略。')
    }
    const hit = row => row.start === start && row.title.trim().normalize('NFKC') === title.normalize('NFKC')
    const existing = (await listDingEvents(session, check)).filter(hit)
    const echo = { ...base, title, whenIso: stamp(start), whenLocal: local(start) }
    if (existing.length) {
      uncertain.delete(key)
      if (existing.length !== 1 || existing[0].end !== end || (location && existing[0].location !== location)) {
        return fail('钉钉已有同名同时日程，但场次、时长或地点不一致。未重复创建，请先核对。', { existing: true })
      }
      return { ...echo, ok: true, existing: true, created: false, endIso: stamp(end),
        message: '钉钉已存在同名同时日程，未新增。原有备注和提醒方式未修改或核实。' }
    }
    for (const [k, expiry] of uncertain) if (expiry <= Date.now()) uncertain.delete(k)
    if (uncertain.has(key)) return pending()
    if (start <= Date.now()) return fail('该时间已过，未新增。')
    const createOnce = {
      tools: session.tools,
      call(name, data) {
        if (name !== 'create_calendar_event' || submitted) throw Error('操作不受支持。')
        submitted = true
        uncertain.set(key, Date.now() + 10 * minute)
        return session.call(name, data)
      },
    }
    const written = await createDingEvent(createOnce, { title, start, end, location, note, advanceMinutes })
    const after = (await listDingEvents(session, check)).filter(hit)
    if (after.length !== 1 || after[0].end !== end || (location && after[0].location !== location) ||
        (written.id && written.id !== after[0].id) ||
        !after[0].id) return pending()
    uncertain.delete(key)
    return { ...echo, ok: true, created: true, verified: true, endIso: stamp(end), durationMinutes: minutes,
      ...(location && after[0].location === location ? { location } : {}),
      ...(advanceMinutes === undefined ? {} : { requestedAdvanceMinutes: advanceMinutes }),
      message: '已在钉钉日历回读并核对标题和起止时间。实际提醒和系统日历同步请在手机确认。' }
  } catch { return submitted ? pending() : fail(dingUnavailable + ' 本次未提交。') }
  finally { inFlight.delete(key) }
}
