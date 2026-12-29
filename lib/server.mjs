/**
 * 桌面设置与清单。优先使用 DSH 的已鉴权 Fetch 路由，旧接口只接受 owner。
 * 模型工具可独立于前端加载。两种协议共享下方同一业务分发器。
 */
import { readFileSync } from 'node:fs'
import { agenda } from './agenda.mjs'
import { channelState, configureDing, publicChannel, dingLocalStatus, sameSelection } from './channel.mjs'
import { pluginLifetime, stopped } from './lifetime.mjs'
import { dingPanel } from './ding-calendar.mjs'
import {
  DEFAULT_HOSTS, ICloudCalDAV, LEAD_PRESETS, formatLocal, icsStamp, isSafeUid, isStrongEtag,
  isWithinHome, parseIcsStamp, resolveResourceHref,
} from './caldav.mjs'
import {
  DEFAULT_LEAD_MINUTES, DONE_MODES, bindCurrentCalendar, configPath, isValidTimezone,
  loadConfig, normalizeDoneMode, normalizeTimezone, requireCurrentCalendar, saveConfig,
} from './config.mjs'
import { describeRrule, expandRowOccurrences, timeBasisOfRow } from './rrule.mjs'
import { addSkipIfNew, clearSkips, readSkipsStore, sanitizeSkips } from './skips.mjs'
import { WORKDAY_CSV_TEMPLATE, parseWorkdayCsv } from './workdays.mjs'
import { builtinWorkdaysRange } from './holidays.mjs'
import { clearCache, loadCache, saveCache } from './cache.mjs'
import { envSummary, exportLog, getDiagnostics, log, logError, resetErrors } from './log.mjs'

const BASE = '/api/dsh-icloud-remind'

/** 发布后把这里改成真实仓库地址；留空时设置页不显示"报告问题"按钮 */
const REPO_URL = 'https://github.com/xxxxb0109/dsh-remind'

/** 「完成时行为」：silent=标题加✓摘闹铃但留记录；delete=直接从日历删掉（枚举在 config.mjs） */

/**
 * 读「完成时行为」。config.mjs 读配置时已经做过归一（非法值回落 silent），
 * 这里只是把"没配置/没读到"也落到默认值，保证接口永远给合法枚举。
 */
function doneModeOf(cfg = loadConfig()) {
  return normalizeDoneMode(cfg?.ok ? cfg.doneMode : undefined)
}

/**
 * 旧系列可能是按之前的节假日设置创建的。无论当前模式是什么，都保护已知的放假日。
 */
function holidayOffDates(cfg) {
  const off = new Set()
  for (const [date, kind] of Object.entries(builtinWorkdaysRange().table)) {
    if (kind === 'off') off.add(date)
  }
  for (const [date, kind] of Object.entries(cfg?.workdays ?? {})) {
    if (kind === 'off') off.add(date)
  }
  return off
}

/** 判断哪些旧跳过可以恢复，保留假日来源不明的记录供以后排查。 */
function skipLedgerFor(rows, cfg) {
  const { entries, verified = {} } = readSkipsStore()
  const legacy = Object.fromEntries(rows.map(({ uid }) => [uid,
    (Object.hasOwn(entries, uid) ? entries[uid] : []).filter((stamp) => !verified[uid]?.includes?.(stamp)),
  ]))
  const { removed } = sanitizeSkips(rows, { entries: legacy, offDates: holidayOffDates(cfg) })
  const protectedByUid = new Map()
  for (const { uid, stamp } of removed) {
    if (!protectedByUid.has(uid)) protectedByUid.set(uid, new Set())
    protectedByUid.get(uid).add(stamp)
  }
  return { entries, protectedByUid }
}

function staleSelection(etag, row) {
  return !isStrongEtag(etag) || etag !== row.etag
}

function eventChanged() {
  return { ok: false, status: 412, reason: '这条提醒已更新，请刷新清单后再操作' }
}

/**
 * 连接 + 目标日历的缓存。
 * 冷路径要 3 个 PROPFIND（发现 principal → home → 列日历）+ 1 个 REPORT，实测 2.5 秒；
 * 面板每开一次、每个操作都重来一遍的话体验会非常钝。
 * 这里把「连上的客户端 + 日历列表 + 专用日历 href」一起缓存 5 分钟；配置一改就失效。
 */
let clientCache = null
let targetLookup = null
const CLIENT_TTL = 5 * 60_000

/**
 * 从一组日历里挑专用日历。
 * 优先用配置里绑定的集合地址；没绑定时按名字找，**重名绝不猜**（猜错就是操作别人的日历）。
 */
export function pickDedicated(calendars, cfg) {
  const list = (Array.isArray(calendars) ? calendars : []).filter((c) => c.name === cfg?.calendar)
  const boundHref = String(cfg?.calendarHref ?? '').trim()
  if (boundHref) {
    const bound = list.find((c) => c.href === boundHref)
    return { target: bound ?? null, ambiguous: [], bindingLost: !bound }
  }
  if (list.length > 1) return { target: null, ambiguous: list }
  return { target: list[0] ?? null, ambiguous: [] }
}

export function requireCalendarBinding(picked) {
  if (picked.bindingLost) throw new Error('原来绑定的专用日历已找不到。请在设置里切换日历名，确认后重新绑定。')
}

/** 工具和本机接口都在实际网络写入前检查目标，防止 REPORT 或 GET 期间发生切换。 */
export function createTargetClient(cfg, hosts, { creatingReminder = false } = {}) {
  return new ICloudCalDAV({
    appleId: cfg.appleId,
    appPassword: cfg.appPassword,
    hosts,
    beforeWrite(method, url) {
      const current = requireCurrentCalendar(cfg)
      if (creatingReminder && !current.autoAdd) throw new Error('新增提醒已暂停，请检查设置后重试')
      if (method === 'MKCALENDAR') return
      if (!current.calendarHref) throw new Error('目标日历尚未绑定，请刷新后重试')
      resolveResourceHref(current.calendarHref, url)
    },
  })
}

async function getTarget(cfg) {
  requireCurrentCalendar(cfg)
  const key = JSON.stringify([cfg.path, cfg.calendarRevision, cfg.appleId, cfg.appPassword, cfg.calendar])
  if (clientCache && clientCache.key === key && Date.now() - clientCache.at < CLIENT_TTL
      && (!cfg.calendarHref || cfg.calendarHref === clientCache.target.href)) {
    bindCurrentCalendar(cfg, clientCache.target.href)
    return { client: clientCache.client, target: clientCache.target, ambiguous: [], cached: 'memory' }
  }

  // 设置摘要和侧栏可能同时首次打开。同一配置只做一次连接发现。
  if (targetLookup?.key === key && targetLookup.href === cfg.calendarHref) return targetLookup.promise
  const promise = discoverTarget(cfg, key)
  targetLookup = { key, href: cfg.calendarHref, promise }
  try {
    return await promise
  } finally {
    if (targetLookup?.promise === promise) targetLookup = null
  }
}

async function discoverTarget(cfg, key) {
  // ① 磁盘缓存：跳过 3 次 PROPFIND 发现（首次打开从 ~2.5s 降到 ~0.4s）
  const disk = loadCache(cfg.appleId, cfg.calendar)
  if (disk) {
    const seeded = createTargetClient(cfg, [disk.host, ...DEFAULT_HOSTS.filter((h) => h !== disk.host)])
    if (seeded.seed(disk)) {
      // 缓存可能被改写：只认确实落在日历根目录下的集合地址
      const trusted = (disk.calendars ?? []).filter((c) => isWithinHome(disk.home, c.href))
      const picked = pickDedicated(trusted, cfg)
      if (picked.ambiguous.length) {
        return { client: seeded, target: null, ambiguous: picked.ambiguous, cached: 'disk' }
      }
      if (picked.target) {
        // 只按名字匹配出来的结果也要把绑定写回配置，否则下次冷启动又会变成"只认名字"
        bindCurrentCalendar(cfg, picked.target.href)
        clientCache = { key, client: seeded, calendars: trusted, target: picked.target, at: Date.now() }
        return { client: seeded, target: picked.target, ambiguous: [], cached: 'disk' }
      }
    }
  }

  // ② 全量发现（冷路径）
  const client = createTargetClient(cfg)
  await client.connect()
  const calendars = await client.listCalendars()
  const picked = pickDedicated(calendars, cfg)
  requireCurrentCalendar(cfg)
  requireCalendarBinding(picked)
  if (picked.target) {
    // 首次认领就钉住地址：以后同名日历再多也不会漂移
    bindCurrentCalendar(cfg, picked.target.href)
  }
  saveCache(cfg.appleId, cfg.calendar, {
    host: client.host, principal: client.principal, home: client.home, calendars,
  })
  // 有明确目标才进内存缓存；歧义（target=null）不能缓存成"没歧义"，
  // 否则下一次请求会误报"找不到日历"，把用户该看到的候选藏掉。
  if (picked.target) {
    clientCache = { key, client, calendars, target: picked.target, at: Date.now() }
  }
  return { client, target: picked.target, ambiguous: picked.ambiguous, cached: 'none' }
}

/** 重名日历的统一回话（面板侧） */
function ambiguousTarget(want, matches) {
  return {
    ok: false,
    ambiguous: true,
    reason: `账号下有 ${matches.length} 个都叫「${want}」的日历，我不猜是哪一个`,
    candidates: matches.map((c) => ({ name: c.name, href: c.href })),
    hint: '在 iPhone 日历里删掉或改名多余的，再刷新；写错日历是不可接受的。',
  }
}

/** 测试用：清掉内存缓存（磁盘缓存单独有 clearCache） */
export function resetClientCache({ disk = false } = {}) {
  clientCache = null
  targetLookup = null
  if (disk) clearCache()
}

/** 检测 dsh-context 时用的仓库地址（它自己 package.json 里就是这个） */
export const CONTEXT_REPO = 'https://github.com/bowenliang123/dsh-context'

/**
 * 写进 dsh-context「系统提示词 → 后缀」的那段规则。
 * 用成对标记包起来，这样"移除"时能精确摘掉，不误伤用户自己写的内容。
 */
const MARK_START = '【提醒落手机·dsh-icloud-remind】'
const MARK_END = '【/提醒落手机】'
export const CONTEXT_RULE = [
  MARK_START,
  '我装了 DSH 提醒插件。用 icloud_remind_setup 只读核对当前日历，工具旧名 icloud_remind 同时支持 iCloud 和钉钉。',
  '仅在已选日历处理，不双写，不自动切换。若我指定其他应用，请先提示我在设置中切换。钉钉仅支持本人单次日程和查询。',
  '仅当我在对话中直接说明自己有明确日期和时间的未来待办，或明确要求添加时，才可调用 icloud_remind。',
  '只出现在材料、引文、示例或假设中的时间不触发新增。时间、归属有歧义或涉及敏感内容、同日三条以上时先问。',
  '删除、整组操作和恢复需先确认具体对象与范围。取消某一次只处理该次。按工具的实际结果汇报。',
  '写之前不确定是否重复，先调 icloud_upcoming 看接下来几天。',
  '检查同一时刻可用 icloud_upcoming 的 check_when；查询未来一周用 expand=true。系统闹钟无法设置，通知和声音取决于设备设置。',
  '别把过去的事、或不需要提醒的信息塞进日历。',
  MARK_END,
].join('\n')

/** 从自己的 package.json 读版本号（不硬编码，免得发版忘了改） */
function pluginVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    return pkg.version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

// settings 是可选服务。Cordis 对未注入的属性会直接抛错，不能只靠可选链。
function optionalSettings(ctx) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get('settings') : ctx?.settings
  } catch {
    return undefined
  }
}

/** 找出 dsh-context 的设置行：靠它独有的 promptSuffix 字段认，不依赖 ns 取值 */
function findContextRow(settings) {
  try {
    const rows = settings?.describe?.() ?? []
    return rows.find((row) => {
      const value = row?.value
      return value && typeof value === 'object' && 'promptSuffix' in value && 'promptPrefix' in value
    }) ?? null
  } catch {
    return null
  }
}

/** 给设置页看的状态：装没装、有没有我们的规则、能不能写 */
export function contextPluginState(ctx) {
  const settings = optionalSettings(ctx)
  const supported = typeof settings?.describe === 'function'
  const row = findContextRow(settings)
  const suffix = row ? String(row.value.promptSuffix ?? '') : ''
  return {
    supported,
    installed: Boolean(row),
    hasRule: suffix.includes(MARK_START),
    needsUpdate: suffix.includes(MARK_START) && !suffix.replace(/\r\n/g, '\n').includes(CONTEXT_RULE),
    canWrite: typeof settings?.update === 'function',
    ns: row?.ns ?? null,
    repoUrl: CONTEXT_REPO,
    suffixChars: suffix.length,
  }
}

function stripRule(text) {
  const pattern = new RegExp(`\\n*${MARK_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${MARK_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n*`, 'g')
  return text.replace(pattern, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

/**
 * 写入 / 移除那条规则，写完**回读校验**（update 不报错 ≠ 真的生效，bili-scroll 踩过）。
 * @param {'apply'|'remove'} action
 */
export async function applyContextRule(ctx, action) {
  const settings = optionalSettings(ctx)
  const row = findContextRow(settings)
  if (!row) {
    return { ok: false, reason: '没检测到 dsh-context 的设置项（没装，或版本不同）', repoUrl: CONTEXT_REPO }
  }
  if (typeof settings?.update !== 'function') {
    return { ok: false, reason: '当前宿主不支持写插件设置' }
  }
  const current = String(row.value.promptSuffix ?? '')
  const start = current.indexOf(MARK_START)
  const end = current.indexOf(MARK_END)
  if ((start !== -1 || end !== -1) && (start < 0 || end <= start ||
      start !== current.lastIndexOf(MARK_START) || end !== current.lastIndexOf(MARK_END))) {
    return { ok: false, reason: '已有规则的标记不完整或重复，请先在 dsh-context 中手动核对。' }
  }
  const cleaned = stripRule(current)
  const next = action === 'remove'
    ? cleaned
    : (cleaned ? `${cleaned}\n\n${CONTEXT_RULE}` : CONTEXT_RULE)

  try {
    await settings.update(row.ns, { promptSuffix: next }, row.revision)
  } catch {
    return { ok: false, reason: '写入失败，请刷新设置后核对 dsh-context 中的规则。' }
  }

  const after = findContextRow(optionalSettings(ctx))
  const suffix = String(after?.value?.promptSuffix ?? '')
  const verified = Boolean(after) && suffix.replace(/\r\n/g, '\n') === next.replace(/\r\n/g, '\n')
  if (!verified) {
    return { ok: false, reason: '写进去了但读回来不对（可能被宿主覆盖），去 dsh-context 设置页手动看一眼' }
  }
  return {
    ok: true,
    action,
    verified,
    hint: '修改从下一轮对话开始应用；新开的会话立刻就是新规则。',
  }
}

const METHODS = {
  '/config': ['GET', 'POST'], '/test': ['POST'], '/summary': ['GET'], '/items': ['GET'],
  '/complete': ['POST'], '/delete': ['POST'], '/skip': ['POST'], '/reset': ['POST'],
  '/context-plugin': ['GET', 'POST'], '/diagnostics': ['GET', 'POST'], '/log': ['GET'],
  '/workdays': ['GET', 'POST'], '/workdays/template': ['GET'],
}
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
const MAX_BODY = 200_000
const reply = (status, value) => ({ status, value })
const badBody = (status = 400) => Object.assign(new Error('请求格式错误'), { status })

function parseBody(bytes) {
  if (bytes.length > MAX_BODY) throw badBody(413)
  let value
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { throw badBody() }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badBody()
  return value
}

function readNodeBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    if (typeof req?.on !== 'function') return reject(badBody())
    req.on('data', (chunk) => {
      const block = Buffer.from(chunk)
      size += block.length
      if (size > MAX_BODY) return reject(badBody(413))
      chunks.push(block)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', () => reject(badBody()))
    req.on('aborted', () => reject(badBody()))
  })
}

/** 给前端的配置视图：不含密码本身 */
function publicConfig() {
  const selected = channelState()
  const cfg = loadConfig({ includeInactive: true })
  const raw = cfg.ok ? cfg : null
  const active = selected.provider === 'dingtalk' ? dingLocalStatus(selected) : cfg
  return {
    ...publicChannel(selected),
    ok: !selected.invalid && active.ok,
    reason: selected.invalid ? '无法读取日历设置。' : active.ok ? null : active.reason,
    apple_id: raw?.appleId ?? '',
    calendar: raw?.calendar ?? 'DSH 提醒',
    lead_minutes: raw?.leadMinutes ?? DEFAULT_LEAD_MINUTES,
    auto_add: raw ? raw.autoAdd : true,
    debug_log: raw ? Boolean(raw.debugLog) : false,
    workday_mode: raw?.workdayMode ?? 'cn',
    done_mode: doneModeOf(cfg),
    timezone: normalizeTimezone(raw?.timezone),
    has_password: Boolean(raw?.appPassword),
    can_protect_password: process.platform === 'win32',
    password_protected: cfg.passwordProtected === true,
    protection_error: cfg.code === 'PASSWORD_PROTECTION',
    configPath: configPath(),
    presets: LEAD_PRESETS,
    defaultLead: DEFAULT_LEAD_MINUTES,
  }
}

/**
 * 连线测试：真连一次，返回账号和日历。
 * 支持传入「还没保存」的表单值 —— 否则用户改了邮箱直接点测试，测的是旧配置，
 * 会误以为填错了（2026-11-13 自查发现）。
 */
async function runTest(overrides = {}) {
  const cfg = loadConfig({ includeInactive: true })
  const appleId = String(overrides.apple_id || (cfg.ok ? cfg.appleId : '') || '').trim()
  const appPassword = String(overrides.app_password || (cfg.ok ? cfg.appPassword : '') || '').trim().replace(/\s+/g, '')
  const calendar = String(overrides.calendar || (cfg.ok ? cfg.calendar : '') || '').trim()
  if (!appleId || !appPassword) {
    return { ok: false, reason: '还没填邮箱或密码（先填上，不用点保存也能测）' }
  }
  try {
    const client = new ICloudCalDAV({ appleId, appPassword })
    await client.connect()
    const calendars = await client.listCalendars()
    return {
      ok: true,
      account: appleId,
      calendars: calendars.map((c) => ({
        name: c.name,
        writable: !c.readOnly,
        supports: c.components,
        current: c.name === calendar,
      })),
    }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/**
 * 设置页顶部的「当前状态」摘要：配了哪个日历、未来几天有几条、下一条是什么。
 * 只读，不碰写入路径。
 */
async function summary() {
  const cfg = loadConfig()
  if (!cfg.ok) return { ok: false, reason: cfg.reason, hint: cfg.hint }
  try {
    const { client, target, ambiguous } = await getTarget(cfg)
    if (ambiguous?.length) return ambiguousTarget(cfg.calendar, ambiguous)
    if (!target) {
      return {
        ok: true,
        calendar: cfg.calendar,
        exists: false,
        leadMinutes: cfg.leadMinutes,
        autoAdd: cfg.autoAdd,
        hint: `账号里还没有「${cfg.calendar}」日历，下一条提醒写进去时会自动建一个。`,
      }
    }
    const rows = (await client.listEvents(target.href)).filter((row) => row.managed === true)
    requireCurrentCalendar(cfg)
    const now = Date.now()
    const upcoming = rows
      .filter((row) => !row.done)
      .map((row) => ({
        title: row.title ?? row.summary,
        at: expandRowOccurrences(row, { from: new Date(now - 60_000), limit: 1 })[0],
      }))
      .filter((row) => row.at)
      .sort((a, b) => a.at - b.at)
    return {
      ok: true,
      calendar: cfg.calendar,
      exists: true,
      leadMinutes: cfg.leadMinutes,
      autoAdd: cfg.autoAdd,
      total: rows.length,
      upcoming7d: upcoming.filter((r) => r.at.getTime() <= now + 7 * 86400_000).length,
      next: upcoming.slice(0, 3).map((r) => ({ title: r.title, whenLocal: formatLocal(r.at) })),
    }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/**
 * 侧边面板用的列表：专用日历里的全部条目，按时间排好。
 * 只读；不改任何东西。
 * 缓存命中时如果请求失败（比如日历刚被删），自动清缓存 + 重来一次。
 */
async function listItems() {
  const cfg = loadConfig()
  if (!cfg.ok) return { ok: false, reason: cfg.reason, hint: cfg.hint }
  try {
    return await listItemsOnce(cfg)
  } catch (error) {
    if (error?.code === 'CALENDAR_CHANGED') return { ok: false, reason: error.message }
    // 可能是磁盘缓存过期（日历被删/账号变了）⇒ 清掉重来一次
    resetClientCache({ disk: true })
    try {
      return await listItemsOnce(cfg)
    } catch (second) {
      return { ok: false, reason: String(second?.message ?? second) }
    }
  }
}

async function listItemsOnce(cfg) {
  const { client, target, ambiguous } = await getTarget(cfg)
    if (ambiguous?.length) return ambiguousTarget(cfg.calendar, ambiguous)
    if (!target) {
      return { ok: true, calendar: cfg.calendar, exists: false, items: [], doneMode: doneModeOf(cfg), week: agenda([], { timezone: cfg.timezone }) }
    }
    const rows = (await client.listEvents(target.href)).filter((row) => row.managed === true)
    requireCurrentCalendar(cfg)
    const now = Date.now()
    const { entries, protectedByUid } = skipLedgerFor(rows, cfg)
    const items = rows
      .map((row) => {
        const basis = timeBasisOfRow(row)
        const start = parseIcsStamp(row.dtstart)
        const isRepeat = Boolean(row.rrule)
        // 时间基准不支持安全展开（BYDAY=1MO / YEARLY 等）：条目照常显示，
        // 但标记 unsupported，侧栏会禁用"跳过/完成/恢复"，避免往算不准的日期写 EXDATE。
        const supported = basis.supported && Boolean(basis.startWall || start)
        // 重复事件：按事件自己的时间基准展开"下一次"（不是按电脑时区）
        const next = supported ? expandRowOccurrences(row, { from: new Date(now), limit: 1 }) : []
        const at = next[0] ?? start
        if (!at) return null
        // 三态：完成 > 跳过这一次 > 待办。
        // "已跳过"以账本为准，但要求那次跳过仍然生效（对应 EXDATE 还在远端）：
        // 账本里只会记"用户跳过时真正新加的 EXDATE"（UTC 时刻），假日预置的 EXDATE 不在账本里。
        const exdateSet = new Set((row.exdates ?? []).map(icsStamp))
        const userSkips = Object.hasOwn(entries, row.uid) ? entries[row.uid] : []
        const protectedStamps = protectedByUid.get(row.uid)
        const activeSkips = supported && isRepeat
          ? userSkips.filter((stamp) => exdateSet.has(stamp) && !protectedStamps?.has(stamp))
          : []
        const skipped = activeSkips.length > 0
        const skippedDates = activeSkips.map(parseIcsStamp).filter(Boolean)
        const skippedAt = skippedDates.length
          ? new Date(Math.max(...skippedDates.map((d) => d.getTime())))
          : null
        const state = row.done ? 'done' : skipped ? 'skipped' : 'todo'
        return {
          uid: row.uid,
          etag: row.etag,
          title: row.title ?? row.summary,
          ...(row.location ? { location: row.location } : {}),
          done: Boolean(row.done),
          hasAlarm: Boolean(row.hasAlarm),
          repeat: isRepeat,
          repeatText: isRepeat ? describeRrule(row.rrule) : null,
          state,
          skippedAt: skippedAt ? formatLocal(skippedAt) : null,
          at: at.getTime(),
          whenIso: at.toISOString(),
          whenLocal: formatLocal(at),
          ...(supported ? {} : {
            unsupported: true,
            unsupportedReason: basis.reason ?? '这条重复规则暂时算不准',
          }),
          // 重复项：展开不出下一次 = 已经结束（或全被跳过），按"过期"处理
          past: supported ? (isRepeat ? next.length === 0 : at.getTime() < now - 60_000) : false,
        }
      })
      .filter(Boolean)
      .sort((a, b) => a.at - b.at)
    const week = agenda(rows, { from: now, timezone: cfg.timezone })
    return { ok: true, calendar: target.name, exists: true, items, now, doneMode: doneModeOf(cfg), week }
}

/** 标记完成 / 取消完成 */
async function setDone(uid, done, etag, confirmed) {
  const cfg = loadConfig()
  if (!cfg.ok) return { ok: false, reason: cfg.reason }
  const id = String(uid ?? '').trim()
  if (!id) return { ok: false, reason: '缺少 uid' }
  if (typeof done !== 'boolean') return { ok: false, reason: '完成状态必须是真或假' }
  // uid 会拼进 URL 路径，不校验就能被 `../../` 跳出日历目录
  if (!isSafeUid(id)) return { ok: false, reason: 'uid 格式不合法' }
  try {
    const { client, target, ambiguous } = await getTarget(cfg)
    if (ambiguous?.length) return ambiguousTarget(cfg.calendar, ambiguous)
    if (!target) return { ok: false, reason: `找不到「${cfg.calendar}」日历` }
    // 用 REPORT 拿到的真实资源地址，不用 uid 拼 URL
    const rows = (await client.listEvents(target.href)).filter((row) => row.managed === true)
    const row = rows.find((item) => item.uid === id)
    if (!row) return { ok: false, reason: '找不到这条事件（可能已被删），刷新一下列表' }
    if (staleSelection(etag, row)) return eventChanged()
    const expected = { uid: row.uid, etag: row.etag }
    // 完成时行为（done_mode）：delete = 标记完成时直接删掉事件，不写 ✓。
    // 只有"标记完成"走删除；取消完成（done=false）永远走恢复逻辑，不受影响。
    if (done && doneModeOf(cfg) === 'delete') {
      if (confirmed !== true) return { ok: false, needsConfirm: true, reason: '当前设置会直接删除，请刷新并确认后再操作。' }
      const del = await client.deleteEvent(target.href, row.href, expected)
      if (!del.ok) {
        return { ok: false, status: del.status, reason: del.reason || `删除失败 HTTP ${del.status}` }
      }
      return { ok: true, uid: id, deleted: true }
    }
    const r = await client.setEventDone(target.href, row.href, done, expected)
    return { ok: r.ok, status: r.status, done, deleted: false, reason: r.ok ? undefined : (r.reason || `HTTP ${r.status}`) }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/** 批量删除（面板的多选删 / 一键删已完成都走这里） */
async function removeItems(uids, versions, confirmed) {
  const cfg = loadConfig()
  if (!cfg.ok) return { ok: false, reason: cfg.reason }
  const raw = Array.isArray(uids) ? uids.map((u) => String(u).trim()).filter(Boolean) : []
  if (!raw.length) return { ok: false, reason: '没有选中任何条目' }
  if (raw.length > 100) return { ok: false, reason: `一次最多删 100 条（这次 ${raw.length} 条）` }
  const list = raw.filter(isSafeUid)
  // 有一个不合法就整批拒绝：宁可不动，也不想删错东西
  if (list.length !== raw.length) return { ok: false, reason: '有 uid 格式不合法，整批操作已拒绝' }
  if (confirmed !== true) return { ok: false, needsConfirm: true, deleted: 0, reason: '请确认删除范围后再操作。' }
  if (!versions || list.some(uid => !Object.hasOwn(versions, uid) || !isStrongEtag(versions[uid]))) {
    return { ok: false, deleted: 0, reason: '缺少有效的事件版本，未删除任何提醒。请刷新清单后再试。' }
  }
  try {
    const { client, target, ambiguous } = await getTarget(cfg)
    if (ambiguous?.length) return ambiguousTarget(cfg.calendar, ambiguous)
    if (!target) return { ok: false, reason: `找不到「${cfg.calendar}」日历` }
    const rows = (await client.listEvents(target.href)).filter((row) => row.managed === true)
    const byUid = new Map(rows.map((row) => [row.uid, row]))
    const results = []
    for (const uid of new Set(list)) {
      const row = byUid.get(uid)
      if (!row) { results.push({ uid, ok: false, status: 404 }); continue }
      const etag = versions && Object.hasOwn(versions, uid) ? versions[uid] : undefined
      try {
        const r = staleSelection(etag, row)
          ? eventChanged()
          : await client.deleteEvent(target.href, row.href, { uid: row.uid, etag: row.etag })
        results.push({ uid, ok: r.ok, status: r.status, reason: r.reason })
      } catch (error) {
        results.push({ uid, ok: false, reason: String(error?.message ?? error) })
      }
    }
    const failed = results.filter((r) => !r.ok)
    const deleted = results.length - failed.length
    if (!failed.length) return { ok: true, deleted, failed }
    const conflict = failed.filter((entry) => entry.status === 412).length
    const missing = failed.filter((entry) => entry.status === 404).length
    const other = failed.length - conflict - missing
    const parts = [deleted ? '已删除 ' + deleted + ' 条' : '本次没有删除任何提醒']
    if (conflict) parts.push(conflict + ' 条已在别处改过，已保留')
    if (missing) parts.push(missing + ' 条已不存在')
    if (other) parts.push(other + ' 条操作失败')
    return { ok: false, deleted, failed, conflict, missing, other, reason: parts.join('，') + '。请刷新清单查看最新结果。' }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/** 按 uid 找一条事件（跳过/重置要用） */
async function findRowByUid(client, target, uid) {
  const rows = (await client.listEvents(target.href)).filter((row) => row.managed === true)
  return rows.find((row) => row.uid === uid) ?? null
}

/** 跳过这一次：给"清单上显示的下一次"加 EXDATE，并且只把这次新加的记进账本 */
async function skipNext(uid, whenIso, etag) {
  const cfg = loadConfig()
  if (!cfg.ok) return { ok: false, reason: cfg.reason }
  const id = String(uid ?? '').trim()
  if (!isSafeUid(id)) return { ok: false, reason: 'uid 格式不合法' }
  try {
    const { client, target, ambiguous } = await getTarget(cfg)
    if (ambiguous?.length) return ambiguousTarget(cfg.calendar, ambiguous)
    if (!target) return { ok: false, reason: `找不到「${cfg.calendar}」日历` }
    const row = await findRowByUid(client, target, id)
    if (!row) return { ok: false, reason: '找不到这条事件（可能已被删）' }
    if (staleSelection(etag, row)) return eventChanged()
    if (!row.rrule) return { ok: false, reason: '这条不是重复提醒，没有"跳过这一次"' }
    const basis = timeBasisOfRow(row)
    if (!basis.supported) {
      return {
        ok: false,
        reason: `这条重复规则暂时算不准，不能跳过：${basis.reason ?? '规则超出支持范围'}`,
      }
    }
    const existing = row.exdates ?? []
    // ⚠️ 必须按事件自己的时间基准、并计入已有 EXDATE 算"清单显示的下一次"，
    // 否则换时区/旧 UTC 系列会跳到一个从未出现的日期（0.1.4 及以前的 bug）。
    const actualNext = expandRowOccurrences(row, { from: new Date(), limit: 1 })[0]
    if (!actualNext) return { ok: false, reason: '这条重复已经结束了' }
    if (whenIso !== undefined && whenIso !== actualNext.toISOString()) return eventChanged()
    const stamp = icsStamp(actualNext)
    const r = await client.setEventExdates(target.href, row.href, { add: [actualNext] }, { uid: row.uid, etag: row.etag })
    // 远端确认成功之后才记账；写失败不记，重试时账本不会脏
    if (!r.ok) return { ok: false, status: r.status, reason: r.reason || `写入失败 HTTP ${r.status}` }
    // 账本只登记"本次真正新加的 EXDATE"：假日预置的那条本来就在，不能记成用户跳过
    const recorded = addSkipIfNew(id, stamp, existing.map(icsStamp))
    return {
      ok: true, uid: id, skipped: formatLocal(actualNext), recorded,
      notice: recorded ? undefined : '已跳过这一次。本机跳过记录保存失败，恢复时可能需要在日历中手动调整。',
    }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

/** 恢复：只撤销"我加的跳过" + 取消完成态（假日/调休预置的 EXDATE 绝不动） */
async function resetEvent(uid, etag) {
  const cfg = loadConfig()
  if (!cfg.ok) return { ok: false, reason: cfg.reason }
  const id = String(uid ?? '').trim()
  if (!isSafeUid(id)) return { ok: false, reason: 'uid 格式不合法' }
  try {
    const { client, target, ambiguous } = await getTarget(cfg)
    if (ambiguous?.length) return ambiguousTarget(cfg.calendar, ambiguous)
    if (!target) return { ok: false, reason: `找不到「${cfg.calendar}」日历` }
    const row = await findRowByUid(client, target, id)
    if (!row) return { ok: false, reason: '找不到这条事件（可能已被删）' }
    if (staleSelection(etag, row)) return eventChanged()
    const { entries, protectedByUid } = skipLedgerFor([row], cfg)
    const ledger = Object.hasOwn(entries, id) ? entries[id] : []
    const protectedStamps = protectedByUid.get(id)
    const clearedStamps = ledger.filter((stamp) => !protectedStamps?.has(stamp))
    const basis = timeBasisOfRow(row)
    const currentExdates = new Set((row.exdates ?? []).map(icsStamp))
    const removeDates = clearedStamps
      .filter((stamp) => currentExdates.has(stamp))
      .map((stamp) => parseIcsStamp(stamp))
      .filter(Boolean)
    // 规则算不准时不能安全地按“时刻”删 EXDATE：退回去只取消完成态，跳过留着
    if (removeDates.length && !basis.supported) {
      return {
        ok: false,
        reason: `这条重复规则暂时算不准，没法安全撤销跳过：${basis.reason ?? '规则超出支持范围'}`,
      }
    }
    const expected = { uid: row.uid, etag: row.etag }
    if (row.done || removeDates.length) {
      const r = row.done
        ? await client.setEventDone(target.href, row.href, false, { ...expected, removeExdates: removeDates })
        : await client.setEventExdates(target.href, row.href, { remove: removeDates }, expected)
      if (!r.ok) return { ok: false, status: r.status, reason: r.reason || `恢复失败 HTTP ${r.status}` }
    }
    clearSkips(id, { only: clearedStamps })
    const protectedCount = [...(protectedStamps ?? [])].filter((stamp) => currentExdates.has(stamp)).length
    return {
      ok: true, uid: id, cleared: removeDates.length,
      notice: protectedCount ? `保留了 ${protectedCount} 个可能是节假日预置的旧例外。` : undefined,
    }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error) }
  }
}

// 仅在宿主已验证身份后进入。请求体解析失败的 POST 不进行任何状态变更。
function dispatch(lifetime, ctx, method, sub, readBytes) {
  return lifetime.run(async () => {
    const inactive = () => reply(409, { ok:false, error:'插件已停用，请重新打开设置并核对操作结果。' })
    if (stopped()) return inactive()
    const result = await dispatchActive(ctx, method, sub, readBytes)
    return stopped() ? inactive() : result
  })
}

async function dispatchActive(ctx, method, sub, readBytes) {
  if (!Object.hasOwn(METHODS, sub) || !METHODS[sub].includes(method)) {
    return reply(404, { ok: false, error: 'no endpoint' })
  }
  let body
  if (method === 'POST') {
    try { body = parseBody(await readBytes()) } catch (error) {
      return reply(error?.status === 413 ? 413 : 400, { ok: false, error: '请提交有效的 JSON 对象。' })
    }
  }
  try {
    if (stopped()) return reply(409, { ok:false, error:'插件已停用。' })
    if (sub === '/config' && method === 'GET') {
      return reply(200, publicConfig())
    }

    const state = channelState()
    if ((sub === '/summary' || sub === '/items') && method === 'GET') {
      const result = state.provider === 'dingtalk' ? await dingPanel(state, sub === '/summary')
        : sub === '/summary' ? await summary() : await listItems()
      if (result?.ok && !sameSelection(state)) return reply(200,{ ok:false, reason:'日历设置已变更，请刷新后再查看。' })
      return reply(200, { ...result, provider: state.provider })
    }

    if (method === 'POST' && (sub === '/config' || sub === '/test')) {
      if (Object.hasOwn(body, 'provider') && !['icloud', 'dingtalk'].includes(body.provider)) {
        return reply(400, { ok: false, error: '请选择 iCloud 或钉钉日历。' })
      }
      if (body.provider === 'dingtalk') {
        const result = await configureDing(body, sub === '/config')
        if (sub === '/test') return reply(200, result)
        if (!result.ok) return reply(400, { ...result, error: result.reason })
        resetClientCache()
        return reply(200, { ...result, config: publicConfig() })
      }
      if (Object.keys(body).some(k => k.startsWith('ding_')) ||
          (state.provider === 'dingtalk' && !body.provider && (sub === '/test' ||
           Object.keys(body).some(k => k !== 'debug_log')))) {
        return reply(400, { ok: false, error: '请明确选择一个日历，单独提交该日历的设置。' })
      }
      if (Object.hasOwn(body, 'apple_id') || Object.hasOwn(body, 'app_password')) {
        const envId = process.env.DSH_ICLOUD_APPLE_ID?.trim()
        const submittedId = typeof body.apple_id === 'string' ? body.apple_id.trim() : ''
        const submittedPwd = typeof body.app_password === 'string' ? body.app_password.trim() : ''
        if ((envId && submittedId && submittedId !== envId) ||
            (process.env.DSH_ICLOUD_APP_PASSWORD && submittedPwd)) {
          return reply(400, { ok: false, error: 'Apple 账户或密码由环境变量提供，请先在运行环境中核对并修改。' })
        }
        const current = loadConfig({ includeInactive: true })
        if (current.ok && submittedId && submittedId !== current.appleId && !submittedPwd) {
          return reply(400, { ok: false, error: '更换 Apple 账户时必须同时填写新的 App 专用密码。' })
        }
      }
      if (body.provider === 'icloud' && sub === '/config') {
        const apple = loadConfig({ includeInactive: true })
        const id = body.apple_id ?? apple.appleId
        if (typeof id !== 'string' || !id.trim() ||
            (!(typeof body.app_password === 'string' && body.app_password.trim()) &&
            (!apple.ok || id.trim() !== apple.appleId))) {
          return reply(400, { ok: false, error: '保存 iCloud 前请填写有效的 Apple 账户和 App 专用密码。' })
        }
      }
    }
    if (state.provider === 'dingtalk' && ['/complete', '/delete', '/skip', '/reset'].includes(sub)) {
      return reply(409, { ok: false, error: '钉钉日历仅支持查看和单次新增，请在钉钉内管理。' })
    }
    if (sub === '/complete' && method === 'POST') {
      return reply(200, await setDone(body.uid, body.done, body.etag, body.confirmed))
    }
    if (sub === '/delete' && method === 'POST') {
      return reply(200, await removeItems(body.uids, body.versions, body.confirmed))
    }

    // 三态：跳过这一次 / 恢复（完成走 /complete）
    if (sub === '/skip' && method === 'POST') {
      return reply(200, await skipNext(body.uid, body.whenIso, body.etag))
    }
    if (sub === '/reset' && method === 'POST') {
      return reply(200, await resetEvent(body.uid, body.etag))
    }

    if (sub === '/config' && method === 'POST') {
      const patch = {}
      if (body.provider === 'icloud') patch.provider = 'icloud'
      if (Object.hasOwn(body, 'protect_password')) {
        if (body.protect_password !== true || process.platform !== 'win32') {
          return reply(400, { ok: false, error: '仅支持在 Windows 上主动开启密码保护。' })
        }
        patch.protect_password = true
      }
      if (typeof body.apple_id === 'string') patch.apple_id = body.apple_id.trim()
      // 关键：留空表示"不改密码"，只有真的填了才覆盖
      if (typeof body.app_password === 'string' && body.app_password.trim() !== '') {
        patch.app_password = body.app_password.replace(/\s+/g, '')
      }
      if (typeof body.calendar === 'string' && body.calendar.trim() !== '') {
        patch.calendar = body.calendar.trim()
      }
      if (typeof body.lead_minutes === 'number' && Number.isFinite(body.lead_minutes)) {
        patch.lead_minutes = Math.max(0, Math.round(body.lead_minutes))
      }
      if (typeof body.auto_add === 'boolean') patch.auto_add = body.auto_add
      if (typeof body.debug_log === 'boolean') patch.debug_log = body.debug_log
      if (typeof body.done_mode === 'string') {
        const mode = body.done_mode.trim().toLowerCase()
        if (!DONE_MODES.includes(mode)) {
          return reply(400, { ok: false, error: `done_mode 只能是 ${DONE_MODES.join(' / ')}` })
        }
        patch.done_mode = mode
      }
      if (typeof body.timezone === 'string') {
        const tz = body.timezone.trim()
        const isAuto = tz.toLowerCase() === 'auto'
        if (!isAuto && !isValidTimezone(tz)) {
          return reply(400, {
            ok: false,
            error: `timezone 只能是 auto 或合法的 IANA 时区名（如 UTC / Asia/Shanghai），收到「${tz}」`,
          })
        }
        patch.timezone = isAuto ? 'auto' : tz
      }
      if (typeof body.workday_mode === 'string') {
        const mode = body.workday_mode.toLowerCase()
        if (!['cn', 'plain', 'custom'].includes(mode)) {
          return reply(400, { ok: false, error: 'workday_mode 只能是 cn / plain / custom' })
        }
        patch.workday_mode = mode
      }
      if (!Object.keys(patch).length) {
        return reply(400, { ok: false, error: '没有要保存的字段' })
      }
      const beforeSave = loadConfig({ includeInactive: true })
      try {
        saveConfig(patch)
      } catch (error) {
        if (error?.code === 'PASSWORD_PROTECTION') {
          return reply(400, { ok: false, error: 'Windows 无法保护或读取专用密码，未保存。请核对当前 Windows 用户、原配置及专用密码。' })
        }
        throw error
      }
      if (beforeSave.calendarRevision !== loadConfig({ includeInactive: true }).calendarRevision) {
        resetClientCache({ disk: true })
      }
      return reply(200, { ok: true, saved: Object.keys(patch), config: publicConfig() })
    }

    if (sub === '/test' && method === 'POST') {
      return reply(200, await runTest(body))
    }

    // dsh-context 联动：检测装没装、有没有我们的规则、一键写入/移除
    if (sub === '/context-plugin' && method === 'GET') {
      return reply(200, { ok: true, ...contextPluginState(ctx), rule: CONTEXT_RULE })
    }
    if (sub === '/context-plugin' && method === 'POST') {
      const action = body.action
      if (!['remove', 'apply'].includes(action)) return reply(400, { ok: false, error: '请选择写入或移除规则。' })
      return reply(200, await applyContextRule(ctx, action))
    }

    // ── 诊断与日志（用户报错时用）──
    if (sub === '/diagnostics' && method === 'GET') {
      return reply(200, {
        ok: true,
        ...getDiagnostics(),
        repoUrl: REPO_URL,
        env: envSummary({
          pluginVersion: pluginVersion(),
          dshVersion: process.env.DSH_VERSION ?? null,
          nodeVersion: process.version,
        }),
      })
    }
    if (sub === '/diagnostics' && method === 'POST') {
      resetErrors()
      return reply(200, { ok: true, ...getDiagnostics() })
    }
    if (sub === '/log' && method === 'GET') {
      return reply(200, {
        ok: true,
        text: exportLog(),
        env: envSummary({ pluginVersion: pluginVersion(), nodeVersion: process.version }),
      })
    }

    // ── 工作日表（导入 / 模板）──
    if (sub === '/workdays' && method === 'GET') {
      const cfg = loadConfig({ includeInactive: true })
      const table = cfg.ok ? cfg.workdays : {}
      // 内置表按年合并（2026+2027），同时把覆盖范围报给界面
      const range = builtinWorkdaysRange()
      const builtinTable = range.table
      return reply(200, {
        ok: true,
        mode: cfg.ok ? cfg.workdayMode : 'cn',
        count: Object.keys(table).length,
        work: Object.entries(table).filter(([, v]) => v === 'work').map(([k]) => k).sort(),
        off: Object.entries(table).filter(([, v]) => v === 'off').map(([k]) => k).sort(),
        builtin: {
          years: range.years,
          validFrom: range.validFrom,
          validThrough: range.validThrough,
          complete: range.complete,
          gaps: range.gaps,
          label: range.label,
          hint: range.hint,
          count: Object.keys(builtinTable).length,
          workdays: Object.values(builtinTable).filter((v) => v === 'work').length,
          daysOff: Object.values(builtinTable).filter((v) => v === 'off').length,
        },
      })
    }
    if (sub === '/workdays/template' && method === 'GET') {
      return reply(200, { ok: true, csv: WORKDAY_CSV_TEMPLATE })
    }
    if (sub === '/workdays' && method === 'POST') {
      const { overrides, errors } = parseWorkdayCsv(String(body.csv ?? ''))
      if (errors.length) {
        return reply(200, {
          ok: false,
          reason: `有 ${errors.length} 行看不懂，先修一下再导入`,
          errors: errors.slice(0, 5).map((e) => `第 ${e.line} 行：${e.reason}`),
        })
      }
      if (!Object.keys(overrides).length) {
        return reply(200, { ok: false, reason: '表里没有有效数据（只有注释和表头）' })
      }
      let file
      try {
        file = saveConfig({ workdays: overrides })
      } catch (error) {
        if (error?.code === 'PASSWORD_PROTECTION') {
          return reply(400, { ok: false, error: 'Windows 无法保护或读取专用密码，未保存。请核对当前 Windows 用户、原配置及专用密码。' })
        }
        throw error
      }
      log('info', '工作日表已导入', { count: Object.keys(overrides).length })
      return reply(200, { ok: true, count: Object.keys(overrides).length, file })
    }

    return reply(404, { ok: false, error: 'no endpoint' })
  } catch (error) {
    const message = error?.code === 'CONFIG_UNREADABLE'
      ? '配置无法读取，已保留原文件。请检查配置或从备份恢复。'
      : '暂时无法处理请求，请检查设置和诊断信息。'
    logError('日历接口请求失败', { code: error?.code || 'REQUEST_FAILED' })
    return reply(500, { ok: false, error: message })
  }
}

function getConnection(ctx) {
  try { if (ctx.connection) return ctx.connection } catch { /* 服务尚未就绪 */ }
  try { return ctx.get?.('connection') } catch { return null }
}

function registerFetch(ctx, api) {
  const lifetime = pluginLifetime(ctx)
  // 由 DSH 的共享 /api 在调用 fetch 前检查来源、会话与 owner 身份。
  for (const [sub, methods] of Object.entries(METHODS)) {
    ctx.effect(() => api.register({
      path: BASE + sub, methods: [...methods], requestBody: 'buffered',
      async fetch(request) {
        const result = await dispatch(lifetime, ctx, request.method, sub, async () => Buffer.from(await request.arrayBuffer()))
        return new Response(JSON.stringify(result.value), { status: result.status, headers: JSON_HEADERS })
      },
    }), 'dsh-icloud-remind: ' + sub)
  }
}

function registerLegacy(ctx) {
  if (typeof ctx.webServer?.register !== 'function') return
  const lifetime = pluginLifetime(ctx)
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix', path: BASE, auth: 'required',
    async handler(req, res) {
      const send = (status, value) => {
        res.writeHead(status, JSON_HEADERS)
        res.end(JSON.stringify(value))
      }
      const unavailable = () => send(503, { ok: false, error: 'auth_unavailable',
        hint: '当前 DSH 不能验证会话身份，设置页已禁用。请升级 DSH 或检查连接服务。' })
      let admission
      try {
        admission = getConnection(ctx)?.admit?.(req)
        if (typeof admission?.then === 'function') admission = await admission
      } catch { return unavailable() }
      if (admission?.rejection === 401 || admission?.rejection === 403) {
        return send(admission.rejection, { ok: false, error: admission.rejection === 401 ? 'unauthorized' : 'forbidden' })
      }
      if (admission?.rejection != null || !admission?.peer?.principal?.kind) return unavailable()
      if (admission.peer.principal.kind !== 'owner') return send(403, { ok: false, error: 'forbidden' })
      let sub
      try {
        const pathname = new URL(req.url, 'http://localhost').pathname
        if (pathname !== BASE && !pathname.startsWith(BASE + '/')) {
          return send(404, { ok: false, error: 'no endpoint' })
        }
        sub = pathname.slice(BASE.length).replace(/\/+$/, '')
      } catch { sub = '' }
      const result = await dispatch(lifetime, ctx, req.method, sub, () => readNodeBody(req))
      return send(result.status, result.value)
    },
  }), 'dsh-icloud-remind: legacy api')
}

export function registerRoutes(ctx) {
  if (typeof ctx?.effect !== 'function') return
  const mount = (scope) => {
    const api = getConnection(scope)?.fetch
    if (typeof api?.register === 'function') return registerFetch(scope, api)
    if (typeof scope.inject === 'function') return scope.inject(['webServer'], registerLegacy)
    return registerLegacy(scope)
  }
  // Cordis 负责服务稍后就绪、失效与热重载。无 UI 的宿主仍可注册模型工具。
  if (typeof ctx.inject === 'function') return ctx.inject(['connection'], mount)
  return mount(ctx)
}
