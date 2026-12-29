/** 两个日历共用安装标识，单选只由通过宿主认证的设置页修改。 */
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { configPath, saveConfig } from './config.mjs'
import { protectPassword, unprotectPassword } from './dpapi.mjs'
import { validateDingUrl, openDingSession } from './ding-http.mjs'
import { dingCapabilities } from './ding-schema.mjs'
import { openDingDav, DingProbeError } from './ding-dav.mjs'
import { stopped } from './lifetime.mjs'

const envUrl = () => String(process.env.DSH_DINGTALK_CALENDAR_MCP_URL || '').trim()
export const fingerprint = text => createHash('sha256').update(text).digest('hex')
export const DING = '钉钉默认日历'
export const DING_ZONE = 'Asia/Shanghai'
export const dingUnavailable = '无法连接钉钉日历，请在「设置 → DSH 提醒」检查接入地址和日历授权。'

export function channelState() {
  const file = configPath()
  let data
  try {
    data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error()
    if (Object.hasOwn(data, 'provider') && !['icloud', 'dingtalk'].includes(data.provider)) throw Error()
    if (Object.hasOwn(data, 'ding_mode') && !['mcp','caldav'].includes(data.ding_mode)) throw Error()
    if (!Object.hasOwn(data, 'ding_mode') && (data.ding_dav_dpapi || data.ding_saved_mcp)) throw Error()
  } catch {
    return { provider: null, invalid: true, revision: -1, autoAdd: false, file }
  }
  const oldAccount = data.apple_id || data.app_password || data.app_password_dpapi ||
      process.env.DSH_ICLOUD_APPLE_ID || process.env.DSH_ICLOUD_APP_PASSWORD
  const provider = data.provider ?? (oldAccount ? 'icloud' : null)
  const legacyMcp = data.ding_url_dpapi || data.ding_env_hash || envUrl() || provider === 'dingtalk'
  const inactive = data.ding_mode === 'caldav' ? data.ding_saved_mcp : null
  const encrypted = inactive?.encrypted ?? data.ding_url_dpapi
  return {
    provider, file, revision: data.calendar_revision ?? 0,
    mode: data.ding_mode ?? (legacyMcp ? 'mcp' : null), dav: data.ding_dav_dpapi,
    autoAdd: data.ding_auto_add === undefined || data.ding_auto_add === true,
    encrypted, envHash: inactive?.envHash ?? data.ding_env_hash,
    // 不根据环境变量存在与否自动切换账号或日历。
    envAvailable: Boolean(envUrl()) && !encrypted,
  }
}

export function publicChannel(state = channelState()) {
  return {
    provider: state.provider, ding_has_url: Boolean(state.encrypted || state.envAvailable),
    ding_mode: state.mode ?? null, ding_has_dav: Boolean(state.dav),
    ding_env: Boolean(state.envAvailable), ding_protected: Boolean(state.encrypted),
    ding_auto_add: state.autoAdd,
  }
}

export function sameSelection(state) {
  if (stopped()) return false
  const now = channelState()
  return !now.invalid && state.file === now.file && state.revision === now.revision &&
    state.provider === now.provider && state.envHash === now.envHash &&
    now.encrypted === state.encrypted && now.autoAdd === state.autoAdd &&
    now.mode === state.mode && now.dav === state.dav
}

function chosenUrl(state, input, allowEnvChange) {
  if (input) return validateDingUrl(input)
  if (state.encrypted) return validateDingUrl(unprotectPassword(state.encrypted))
  const url = validateDingUrl(envUrl())
  if (!allowEnvChange && state.envHash !== fingerprint(url)) throw Error(dingUnavailable)
  return url
}

function savedDav(state) {
  const data = JSON.parse(unprotectPassword(state.dav))
  if (data?.kind !== 'dingtalk-caldav-v1' || typeof data.username !== 'string' ||
      typeof data.password !== 'string') throw Error(dingUnavailable)
  return { username: data.username, password: data.password }
}

export function dingLocalStatus(state) {
  let configured = false
  try {
    configured = state.mode === 'caldav' ? Boolean(openDingDav(savedDav(state))) : Boolean(chosenUrl(state, '', false))
  } catch { /* 不泄露账户或密钥 */ }
  return {
    ok: configured, configured, provider: 'dingtalk', autoAdd: state.autoAdd,
    connection: state.mode,
    writeTarget: DING, timezone: DING_ZONE, singleOnly: true,
    ...(configured ? {} : { reason: dingUnavailable }),
    hint: '仅报告本机设置。钉钉支持查询和单次新增，修改、完成或删除请在钉钉确认。通知以钉钉实际设置为准。',
  }
}

// 调用前和每一页请求前核对同一份选择。绝不把日程数据发给替代渠道。
export async function selectedSession(state, writing = false) {
  if (state.provider !== 'dingtalk' || (writing && !state.autoAdd)) throw Error(dingUnavailable)
  if (state.mode === 'caldav') {
    const guard = () => { if (!sameSelection(state)) throw Error(dingUnavailable) }
    guard()
    return openDingDav(savedDav(state), { writing, guard })
  }
  if (state.mode !== 'mcp') throw Error(dingUnavailable)
  const url = chosenUrl(state, '', false)
  const guard = () => {
    if (!sameSelection(state) || (!state.encrypted && chosenUrl(state, '', false) !== url)) {
      throw Error('钉钉日历设置已变更。')
    }
  }
  guard()
  const session = await openDingSession(url)
  guard()
  return {
    tools: session.tools,
    call: async (name, args) => {
      guard()
      if (!writing && name !== 'list_calendar_events') throw Error(dingUnavailable)
      const result = await session.call(name, args)
      guard()
      return result
    },
  }
}

// 仅探测本人的主日历集合。测试不查日程、不写配置、不改变当前来源。
async function configureDav(body, save, state) {
  const fail = reason => ({ ok: false, reason })
  if (Object.keys(body).some(k => !['provider','ding_mode','ding_username','ding_password','ding_auto_add'].includes(k)) ||
      ['ding_username','ding_password'].some(k => Object.hasOwn(body,k) && typeof body[k] !== 'string')) {
    return fail('请只填写钉钉 CalDAV 用户名和专用密码。')
  }
  const username = body.ding_username?.trim() || ''
  const password = body.ding_password?.trim() || ''
  if (!!username !== !!password || (!username && !state.dav)) return fail('请同时填写 CalDAV 用户名和专用密码。')
  const autoAdd = body.ding_auto_add ?? state.autoAdd
  const patch = { provider:'dingtalk', ding_mode:'caldav', ding_auto_add:autoAdd }
  if (save && !autoAdd && !username && state.provider === 'dingtalk' && state.mode === 'caldav') {
    saveConfig(patch)
    return { ok:true, message:'已暂停钉钉新增。' }
  }
  const guard = () => { if (!sameSelection(state)) throw Error(dingUnavailable) }
  let writable, tasks
  try {
    const account = username ? { username, password } : savedDav(state)
    const result = await openDingDav(account, { guard }).probe()
    if (!result.ok) throw Error()
    writable = result.writable ?? null
    tasks = result.tasks ?? null
    guard()
  } catch (error) {
    if (!sameSelection(state)) return fail('验证期间设置已更改，请重新打开设置。')
    if (error instanceof DingProbeError) return fail(error.message)
    return fail('未能验证钉钉主日历。请检查网络和 CalDAV 专用凭据，勿使用钉钉登录密码。')
  }
  if (autoAdd && writable === false) return fail('该主日历仅允许读取，请先关闭「允许新增提醒」。')
  if (save) {
    if (username) {
      try {
        patch.ding_dav_dpapi = protectPassword(JSON.stringify({ kind:'dingtalk-caldav-v1', username, password }))
      } catch { return fail('当前 Windows 用户无法保护凭据，未保存。') }
    }
    if (!sameSelection(state)) return fail('验证期间设置已更改，请重新打开设置。')
    saveConfig(patch)
  }
  return {
    ok:true, writable, tasks,
    capabilities: { list:true, create:writable === true, location:true, note:true, alarm:false },
    message: save ? '已选择钉钉 CalDAV。' : '已连接主日历，未查询或新增日程。',
  }
}

// 旧版 MCP 设置保留原语义。新模式须显式选择，拒绝混合提交。
export async function configureDing(body, save) {
  const state = channelState()
  const fail = reason => ({ ok: false, reason })
  if (state.invalid) return fail('当前配置无法识别，已保留原文件。')
  if (body.provider !== 'dingtalk' || (body.ding_auto_add !== undefined && typeof body.ding_auto_add !== 'boolean')) {
    return fail('请检查钉钉日历设置。')
  }
  if (body.ding_mode === 'caldav') return configureDav(body, save, state)
  if ((body.ding_mode !== 'mcp' && (body.ding_mode !== undefined || state.mode === 'caldav')) ||
      Object.keys(body).some(k => !['provider', 'ding_mode', 'ding_url', 'ding_auto_add'].includes(k)) ||
      (body.ding_url !== undefined && typeof body.ding_url !== 'string')) {
    return fail('请单独提交钉钉日历设置。')
  }
  const input = body.ding_url?.trim() || ''
  const autoAdd = body.ding_auto_add ?? state.autoAdd
  const patch = { provider: 'dingtalk', ding_mode: 'mcp', ding_auto_add: autoAdd }
  // 关闭写入不能依赖外部网络或尚未过期的凭证。
  if (save && !autoAdd && !input && state.provider === 'dingtalk' && state.mode === 'mcp' &&
      (state.encrypted || (state.envHash && (!envUrl() || state.envHash === fingerprint(envUrl()))))) {
    saveConfig(patch)
    return { ok: true, message: '已暂停钉钉新增。' }
  }
  let url
  try { url = chosenUrl(state, input, true) } catch {
    return fail(input ? '仅接受钉钉官方日历的完整 StreamableHttp 地址，请重新复制。'
      : '请在设置页填写有效的钉钉日历接入地址。受保护的旧地址需要原 Windows 用户。')
  }
  let capabilities
  try {
    const session = await openDingSession(url)
    capabilities = dingCapabilities(session.tools)
  } catch { return fail(dingUnavailable) }
  if (!capabilities.list || (autoAdd && !capabilities.create)) {
    return { ...fail('未检测到可用的钉钉日历查询或创建工具，请检查服务类型、权限及接口版本。'), capabilities }
  }
  if (save) {
    if (!sameSelection(state)) return fail('验证期间日历选择已更改，请刷新重试。')
    if (input) {
      try { patch.ding_url_dpapi = protectPassword(url) } catch {
        return fail('Windows 账户保护不可用，未保存地址。可改用 DSH_DINGTALK_CALENDAR_MCP_URL 环境变量。')
      }
    } else if (!state.encrypted) {
      if (validateDingUrl(envUrl()) !== url) return fail('外部配置已变更，请重新验证。')
      patch.ding_env_hash = fingerprint(url)
    }
    saveConfig(patch)
  }
  return { ok: true, capabilities, message: save ? '已选择钉钉日历。' : '已验证钉钉日历工具，未读取或写入日程。' }
}
