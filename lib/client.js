/**
 * dsh-icloud-remind —— 浏览器半端（设置里的一页）
 * ============================================================================
 * ⭐ client bundle 不是 ESM，是自注册脚本（抄 dsh-bili-scroll 验证过的约定）：
 *     window.__ModuleLoader__.load({ id: '<包名>', factory: (require) => ({ inject, apply }) })
 *
 * ⭐ 进「设置」靠 settings.section 槽位：
 *     slots.inject('settings.section', () => slots.register(
 *       { name: 'settings.section', id, order, label }, () => h(Panel)))
 *
 * 设置页只展示当前选择的应用。清单按服务端实际保存的来源区分读写权限。
 * ============================================================================
 */
window.__ModuleLoader__.load({
  id: 'dsh-icloud-remind',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const VERSION = '0.2.4-beta'

    // DSH 将应用挂到子路径时，浏览器必须相对文档发请求。服务端仍注册 /api/...。
    const API = 'api/dsh-icloud-remind'
    const APPLE_PWD_URL = 'https://appleid.apple.com/account/manage'
    const LABEL = 'DSH 提醒'
    const DING_HUB = 'https://aihub.dingtalk.com/'
    const DING_CALDAV_GUIDE = 'https://alidocs.dingtalk.com/i/p/Y7kmbokZp3pgGLq2/docs/jkB7yl4ZK3vV6qvBNMZgWPMX2O6oxqw0'
    const channelName = (value) => value === 'dingtalk' ? '钉钉' : value === 'icloud' ? 'iCloud' : ''
    // 旧服务端没有 provider。明确返回 null 的新版配置尚未选定，不根据残留字段推测。
    const savedProvider = (data) => data?.provider === undefined && (data?.has_password || data?.apple_id)
      ? 'icloud' : channelName(data?.provider) ? data.provider : ''
    // 老版只支持 MCP。环境地址暂时不可用时也保留旧选择，方便恢复或暂停新增。
    const savedDingMode = (data) => {
      if (data?.ding_mode === 'mcp' || data?.ding_mode === 'caldav') return data.ding_mode
      if (data?.ding_has_dav) return 'caldav'
      if (data?.ding_env || data?.ding_has_url || data?.provider === 'dingtalk') return 'mcp'
      return null
    }
    // 只按服务端已知提示分类，远端原因、请求地址和账号信息不进入界面文案。
    const dingProblem = (reason, dav) => {
      switch (reason) {
        case '钉钉未接受日历专用凭据。':
          return '钉钉未接受凭据。请填写同一次生成的日历用户名和专用密码，不要用钉钉登录密码。'
        case '钉钉拒绝访问主日历。':
          return '钉钉拒绝访问。请在钉钉「日历设置 → 同步」核对该设备的授权。'
        case '找不到主日历。':
          return '找不到主日历。请核对钉钉生成的日历用户名，勿填手机号。'
        case '钉钉请求过于频繁。':
          return '请求过于频繁。请稍后再试，无需重新生成密码。'
        case '钉钉日历服务暂时不可用。':
          return '钉钉日历服务暂时不可用。请稍后再试。'
        case '无法连接钉钉日历，请检查网络连接。':
          return '暂时连不上钉钉日历。请检查电脑网络，稍后再试。'
        case '无法识别钉钉主日历响应。':
          return '未能识别主日历或访问权限。请检查钉钉同步授权，仍失败时只反馈错误提示。'
        case '该主日历仅允许读取，请先关闭「允许新增提醒」。':
          return '主日历只读。取消「允许新增提醒」后可连接并查询。'
        case '当前 Windows 用户无法保护凭据，未保存。':
          return '当前 Windows 账户无法保护凭据，未保存。请在本机检查 Windows 登录账户。'
        case 'Windows 账户保护不可用，未保存地址。可改用 DSH_DINGTALK_CALENDAR_MCP_URL 环境变量。':
          return 'Windows 账户保护不可用。请检查当前 Windows 登录账户，或由管理员配置环境地址。'
        case '验证期间设置已更改，请重新打开设置。':
        case '验证期间日历选择已更改，请刷新重试。':
        case '外部配置已变更，请重新验证。':
          return '连接设置已变更。请重新打开设置，核对所选日历后再试。'
        case '未检测到可用的钉钉日历查询或创建工具，请检查服务类型、权限及接口版本。':
          return '请核对组织是否授权了日历查询和新增。如果只有查询权限，请取消「允许新增提醒」。'
        default:
          return dav ? '请核对日历用户名和专用密码，展开「连接排查」查看下一步。'
            : '请检查钉钉日历的 StreamableHttp URL 和组织授权。'
      }
    }
    // 新宿主通过 connection.fetch 注册鉴权路由，旧宿主通过 connection.admit 验证。
    const AUTH_UNAVAILABLE_TEXT = '当前 DSH 版本不支持安全会话或鉴权服务不可用，设置页已禁用。请升级 DSH 或重启后重试。'

    // delete 模式必须先让用户明确确认删除，silent 模式保留日历记录。
    // 取值与 lib/config.mjs 对齐，默认 silent。
    const DONE_MODE_OPTIONS = [
      { value: 'silent', label: '静音留记录（推荐）' },
      { value: 'delete', label: '确认后删除' },
    ]
    // 「固定时区」常见项；auto = 跟随电脑。其它 IANA 名走「其他…」输入框。
    const TZ_PRESETS = ['Asia/Shanghai', 'UTC', 'America/New_York', 'Europe/London']
    /** 用浏览器/Node 都有的 Intl 做前置校验；不合法就别发出去让服务端报 400 */
    const isValidIanaZone = (name) => {
      if (typeof name !== 'string' || name.trim() === '') return false
      try {
        // 只为触发校验，不用它的格式化结果
        new Intl.DateTimeFormat('en-US', { timeZone: name.trim() })
        return true
      } catch {
        return false
      }
    }
    const timezoneProblem = (value) => {
      if (value === 'auto' || TZ_PRESETS.includes(value)) return ''
      if (!value) {
        return '选了「其他…」但没填时区名：请填一个 IANA 时区（例如 Asia/Tokyo），或改回「跟随电脑（自动）」。'
      }
      if (!isValidIanaZone(value)) {
        return `时区名不合法：「${value}」不是有效的 IANA 时区（例如 Asia/Tokyo、Europe/Berlin）。`
      }
      return ''
    }

    const asJson = async (res) => {
      if (res.ok) return res.json()
      let body = null
      try {
        body = await res.json()
      } catch {
        // 不是 JSON（比如宿主自己的纯文本 403）就按 HTTP 错误处理
      }
      if (res.status === 503 && body && body.error === 'auth_unavailable') {
        const error = new Error(AUTH_UNAVAILABLE_TEXT)
        error.authUnavailable = true
        if (body.hint) error.authHint = body.hint
        throw error
      }
      const why = res.status === 403 ? '（被宿主拦了）' : res.status === 404 ? '（接口没挂上）' : ''
      const error = new Error(`HTTP ${res.status}${why}`)
      error.status = res.status
      if (body && (body.reason || body.error)) error.detail = String(body.reason || body.error)
      throw error
    }
    const jget = async (p) => asJson(await fetch(API + p, { mode: 'same-origin', credentials: 'same-origin', cache: 'no-store' }))
    const jpost = async (p, body) => asJson(await fetch(API + p, {
      method: 'POST',
      mode: 'same-origin',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    }))

    /** 分钟 → 人话 */
    const leadLabel = (m) => {
      const n = Number(m) || 0
      if (n <= 0) return '只在到点时提醒'
      if (n % 1440 === 0) return `${n / 1440} 天前`
      if (n % 60 === 0) return `${n / 60} 小时前`
      return `${n} 分钟前`
    }

    const CSS = `
[data-ir-page]{display:flex;flex-direction:column;gap:18px;padding:2px 2px 8px;max-width:620px;}
[data-ir-sec]{display:flex;flex-direction:column;gap:8px;}
[data-ir-h]{font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-ir-row]{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
[data-ir-grow]{flex:1;min-width:0;}
[data-ir-label]{font-size:13px;width:52px;flex:none;color:var(--dsw-alias-label-secondary,#5f6368);}
[data-ir-input]{flex:1;min-width:0;font:inherit;font-size:13px;padding:7px 10px;border-radius:8px;
  border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.35));
  background:var(--dsw-alias-bg-elevated,transparent);color:inherit;outline:none;}
[data-ir-input]:focus{border-color:#3b82f6;}
[data-ir-pwdwrap]{display:flex;align-items:center;gap:8px;flex:1;min-width:0;}
[data-ir-eye]{flex:none;width:32px;height:32px;border-radius:8px;border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.35));
  background:transparent;cursor:pointer;font-size:14px;line-height:1;color:inherit;padding:0;}
[data-ir-eye]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));}
[data-ir-select]{font:inherit;font-size:13px;padding:7px 10px;border-radius:8px;max-width:100%;
  border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.35));
  background:var(--dsw-alias-bg-elevated,transparent);color:inherit;}
[data-ir-note]{font-size:12px;line-height:18px;overflow-wrap:anywhere;color:var(--dsw-alias-label-secondary,light-dark(#595e68,#bbc0cb));}
[data-ir-foot]{margin-top:18px;padding-top:10px;border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2));
  font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-ir-link]{color:#3b82f6;text-decoration:none;font-size:12px;}
[data-ir-link]:hover{text-decoration:underline;}
[data-ir-btn]{font:inherit;font-size:13px;padding:7px 14px;border-radius:8px;cursor:pointer;
  border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.35));
  background:var(--dsw-alias-bg-elevated,transparent);color:inherit;}
[data-ir-btn]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));}
[data-ir-btn][data-primary]{border-color:transparent;background:#3b82f6;color:#fff;}
[data-ir-btn][data-primary]:hover{background:#2f6fd0;}
[data-ir-btn][disabled]{opacity:.5;cursor:default;}
[data-ir-msg]{font-size:12px;line-height:18px;padding:8px 10px;border-radius:8px;overflow-wrap:anywhere;}
[data-ir-msg][data-good]{background:rgba(34,197,94,.12);color:#15803d;}
[data-ir-msg][data-bad]{background:rgba(239,68,68,.12);color:var(--dsw-alias-state-error-primary,light-dark(#b91c1c,#ffaca5));}
[data-ir-msg][data-info]{background:rgba(128,128,128,.12);}
[data-ir-cal]{font-size:12px;line-height:20px;font-family:ui-monospace,monospace;}
[data-ir-cal][data-ro]{opacity:.55;}
[data-ir-check]{display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer;}
[data-ir-check] input{width:15px;height:15px;cursor:pointer;accent-color:#3b82f6;}
[data-ir-card]{display:flex;flex-direction:column;gap:4px;font-size:13px;line-height:20px;
  padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.22));
  background:var(--dsw-alias-bg-elevated,rgba(128,128,128,.05));}
[data-ir-channels]{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(180px,100%),1fr));gap:8px;}
[data-ir-channel]{display:flex;align-items:center;gap:10px;padding:12px;border-radius:10px;cursor:pointer;
  border:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.3));font-size:14px;line-height:1.5;}
[data-ir-channel][data-active]{border-color:#3b82f6;background:rgba(59,130,246,.08);}
[data-ir-channel] input{accent-color:#3b82f6;margin:0;}
[data-ir-channel] span{display:block;}
[data-ir-ding] [data-ir-input]{box-sizing:border-box;width:100%;flex:auto;}
[data-ir-ding] ol{margin:0;padding-left:20px;font-size:13px;line-height:1.8;overflow-wrap:anywhere;}
[data-ir-ding] [data-ir-channel]{padding:9px 10px;font-size:13px;}
[data-ir-guide]{display:flex;flex-direction:column;gap:8px;font-size:13px;line-height:1.65;overflow-wrap:anywhere;}
[data-ir-guide] summary{cursor:pointer;font-weight:600;padding:3px 0;}
[data-ir-guide] details{border-top:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));padding-top:5px;}
[data-ir-guide] details [data-ir-note]{margin-top:5px;}
[data-ir-guide] li::marker{color:var(--dsw-alias-label-secondary,inherit);font-weight:600;}
[data-ir-guide] a{font-size:inherit;}
[data-ir-guide] li a{display:inline-block;white-space:nowrap;text-decoration:underline;text-underline-offset:3px;}
[data-ir-ding] [data-ir-field="ding-guide"]{margin-inline-start:auto;font-size:12px;padding:5px 9px;}
[data-ir-page] [data-ir-h]{font-size:13px;color:var(--dsw-alias-label-secondary,inherit);}
[data-ir-page] [data-ir-msg][data-good]{color:light-dark(#166534,#90e7b4);}
[data-ir-side]:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));}
[data-ir-side][aria-pressed="true"]{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));}
/* 侧栏按钮：规格对齐 whaleness 移动设备按钮（宽 42 高 / 图标 20 / gap 8 / line-height 22），
   这样两行放在一起大小一致；只在窗口特别矮时再缩一档。 */
[data-ir-side]{
  display:flex;align-items:center;justify-content:flex-start;gap:8px;
  box-sizing:border-box;width:calc(100% + 4px);height:42px;margin:4px -2px;
  padding:0 10px 0 8px;border:none;border-radius:8px;background:transparent;
  color:inherit;font:inherit;line-height:22px;cursor:pointer;
}
[data-ir-side] svg{flex:none;display:block;}
/* 中文比拉丁字母视觉更"重"，同一字号下显得大；比邻居的 "whaleness移动设备" 再收半档 */
[data-ir-side] span{display:block;line-height:22px;font-size:12.5px;letter-spacing:0.2px;}
[data-ir-side][data-wide="false"]{
  width:36px;height:36px;margin:3px 0;padding:0;justify-content:center;gap:0;line-height:normal;
}
@media (max-height: 640px){
  [data-ir-side]{height:34px;line-height:18px;gap:6px;}
  [data-ir-side] span{line-height:18px;font-size:11.5px;}
  [data-ir-side][data-wide="false"]{width:30px;height:30px;}
}
[data-ir-backdrop]{position:fixed;inset:0;background:rgba(0,0,0,.38);z-index:9000;}
[data-ir-panel]{position:fixed;top:0;right:0;bottom:0;width:390px;max-width:94vw;z-index:9001;
  display:flex;flex-direction:column;color:inherit;
  background:var(--dsw-alias-bg-elevated,#1e1f22);
  border-left:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.28));
  box-shadow:-8px 0 24px rgba(0,0,0,.25);}
[data-ir-panel-h]{display:flex;align-items:center;justify-content:space-between;gap:8px;overflow-wrap:anywhere;
  padding:12px 14px;border-bottom:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.2));font-size:14px;font-weight:600;}
[data-ir-panel-b]{flex:1;overflow:auto;padding:10px 14px;display:flex;flex-direction:column;gap:4px;}
[data-ir-panel-h] [data-ir-btn]{flex:none;}
[data-ir-panel-h] span{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;}
[data-ir-views]{display:flex;gap:3px;background:rgba(128,128,128,.12);border-radius:9px;padding:3px;margin:12px 14px 0;}
[data-ir-views] button{flex:1;cursor:pointer;color:inherit;font:inherit;font-size:13px;line-height:28px;
  background:none;border:1px solid transparent;border-radius:7px;white-space:nowrap;}
[data-ir-views] button[aria-pressed=true]{font-weight:600;background:var(--dsw-alias-bg-elevated,light-dark(#fff,#30343e));
  border-color:rgba(128,128,128,.15);box-shadow:0 1px 3px rgba(0,0,0,.08);}
[data-ir-week]{display:flex;flex-direction:column;gap:14px;padding:3px 2px;}
[data-ir-week-note]{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,light-dark(#595e68,#bbc0cb));}
[data-ir-day] h3{display:flex;align-items:baseline;justify-content:space-between;gap:8px;
  margin:0;padding:0 0 7px;font:inherit;font-weight:600;font-size:13px;line-height:20px;
  border-bottom:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.21));}
[data-ir-day] h3 span{font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary,light-dark(#595e68,#bbc0cb));}
[data-ir-slot]{display:grid;grid-template-columns:64px minmax(0,1fr);align-items:start;gap:10px;margin:11px 0 3px;}
[data-ir-slot] time{font-variant-numeric:tabular-nums;font-size:13px;line-height:20px;font-weight:600;}
[data-ir-concurrent]{font-size:11px;line-height:18px;padding:0 5px;text-align:center;border-radius:5px;
  background:rgba(200,130,12,.14);color:light-dark(#89500a,#ffd487);margin-top:3px;}
[data-ir-occurrences]{display:flex;flex-direction:column;gap:8px;border-left:3px solid #5184cf;
  padding-left:10px;font-size:13px;line-height:20px;overflow-wrap:anywhere;}
[data-ir-slot][data-multiple] [data-ir-occurrences]{border-color:#d69527;}
[data-ir-sec-t]{font-size:11px;font-weight:600;letter-spacing:.04em;margin:8px 0 2px;
  color:var(--dsw-alias-label-tertiary,#9aa0a6);}
[data-ir-item]{display:flex;align-items:flex-start;gap:8px;padding:7px 8px;border-radius:8px;font-size:13px;}
[data-ir-item]:hover{background:rgba(128,128,128,.1);}
[data-ir-item][data-done]{opacity:.5;}
[data-ir-item][data-past]{opacity:.6;}
[data-ir-item-t]{flex:1;min-width:0;line-height:18px;overflow-wrap:anywhere;}
[data-ir-actions]{display:flex;flex-direction:column;gap:4px;align-items:stretch;}
[data-ir-actions] [data-ir-btn]{padding:4px 8px;white-space:nowrap;}
[data-ir-btn][data-danger]{color:var(--dsw-alias-state-error-primary,light-dark(#b42318,#ff9f98));border-color:rgba(194,65,54,.46);}
[data-ir-btn][data-danger][data-primary]{color:white;background:#b42318;}
[data-ir-when]{font-size:11px;color:var(--dsw-alias-label-secondary,light-dark(#595e68,#bbc0cb));}
[data-ir-unsupported]{font-size:11px;line-height:16px;margin-top:1px;color:#d97706;}
/* 实例操作按钮在 unsupported 条目上单独禁用；点击要落到外层提示层，不能静默 */
[data-ir-item][data-unsupported] [data-ir-btn][disabled]{pointer-events:none;}
[data-ir-item][data-unsupported] [data-ir-locked]{cursor:not-allowed;}
[data-ir-panel-f]{padding:10px 14px;border-top:1px solid var(--dsw-alias-border-default,rgba(128,128,128,.2));
  display:flex;gap:8px;flex-wrap:wrap;align-items:center;}
[data-ir-confirm]{padding:10px 14px;display:flex;flex-direction:column;gap:6px;font-size:12px;overflow-wrap:anywhere;overflow:auto;
  background:rgba(239,68,68,.1);border-top:1px solid rgba(239,68,68,.35);}
[data-ir-confirm] label{display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;}
[data-ir-confirm-items]{max-height:20vh;overflow:auto;overflow-wrap:anywhere;line-height:18px;}
@media (max-width: 380px) {
  [data-ir-panel-f]{gap:5px;padding:8px;}
  [data-ir-panel-f] [data-ir-btn]{padding:6px 8px;font-size:12px;}
}
`

    const iosFetch = '先记下原设置。到「设置 → App → 日历 → 日历账户 → 抓取新数据」，如有需要，临时选「手动」。回苹果「日历」，点底部「日历」，勾选钉钉日历并下拉刷新，再核对同一日期。'
    const iosRestore = '测完记得改回原设置。想定时更新可选「抓取」和可用的更新间隔。若改了底部的全局抓取频率，也请恢复，以免影响其他账户。'
    function DingGuide({ dav, env }) {
      const note = (text) => h('div', { 'data-ir-note': '' }, text)
      const link = (url, label) => h('a', {
        'data-ir-link': '', href: url, target: '_blank', rel: 'noopener noreferrer',
      }, label + ' ↗')
      return h('div', { id: 'ir-ding-guide', 'data-ir-guide': '', 'data-ir-card': '' },
        dav ? h('ol', null,
          h('li', null, '在手机或电脑钉钉打开「日历 → 日历设置 → 同步」。'),
          h('li', null, '在「同步至其他日历」选择设备，点「获取 CalDAV 账号」或「生成」。', link(DING_CALDAV_GUIDE, '钉钉官方图文教程')),
          h('li', null, '在下方填入同一次生成的用户名和专用密码。服务器已预设。'),
          h('li', null, '点「测试连接」，成功后再点「保存」。测试只检查主日历，不创建日程。'))
          : env ? note('本机已提供钉钉日历地址。点「测试连接」核对授权，切换来源后记得点「保存」。')
            : h('ol', null,
              h('li', null, link(DING_HUB, '打开钉钉 AI Hub'), '，登录有权限的组织账号。'),
              h('li', null, '选择「MCP」→「钉钉日历」→「获取 MCP Server 配置」。'),
              h('li', null, '将完整的 StreamableHttp URL 粘贴到下方，点「测试连接」，成功后点「保存」。')),
        h('details', null,
          h('summary', null, '连接排查'),
          dav ? h(React.Fragment, null,
            note('找不到入口？部分版本显示「同步到其他日历」或「使用 CalDAV 同步」。可换到另一台已登录的设备查看。'),
            note('登录失败？核对两项来自同一次生成，使用日历专用密码，勿用钉钉登录密码。若旧密码已撤销，请重新生成。'),
            note('浏览器打不开服务器地址不影响判断，以「测试连接」的结果为准。若主日历只读，请先取消「允许新增提醒」再试。'))
            : h(React.Fragment, null,
              note('网页版可选「账号登录」。如提示「该账号还未加入组织」，请换用有权限的组织账号，或试试个人 CalDAV。'),
              note(env ? '地址由运行环境配置。如已失效，请联系配置该环境的人更新。'
                : '请使用钉钉日历的专属地址，不要填写 AI Hub 首页或 CalDAV 服务器。只能查询时，取消「允许新增提醒」再试。')),
          note('求助时只描述现象，请勿发送用户名、密码、密钥地址或未遮挡的截图。')),
        h('details', null,
          h('summary', null, '手机同步与提醒排查'),
          note('只用钉钉 App 看日程，可以跳过系统日历设置。用同一账号打开手机钉钉 → 日历，刷新并核对日期。没有通知时，检查钉钉的日程提醒和手机通知权限。'),
          h('div', { 'data-ir-note': '' }, link('https://support.apple.com/zh-cn/guide/iphone/iphc37be2016/ios', 'iPhone 添加钉钉日历'),
            '　设置 → App → 日历 → 日历账户 → 添加账户 → 添加其他账户 → CalDAV 账户。填写钉钉为这台手机生成的凭据和服务器。'),
          h('div', { 'data-ir-note': '' }, link('https://support.apple.com/zh-cn/102543', 'iPhone 刷新日历'),
            '　先在已勾选的日历列表下拉刷新。没有看到时再检查「抓取新数据」。'),
          note(iosFetch), note(iosRestore),
          note('「日历」显示日程。「提醒事项」需要服务端另行支持待办。当前插件只写日历，不用为它打开「提醒事项」。'),
          note('Android 手机优先找「钉钉日历」授权。若只支持 CalDAV，可在钉钉里为 Android 单独生成一组信息，再在手机上填写用户名、专用密码和服务器。'),
          h('div', { 'data-ir-note': '' }, link('https://www.honor.com/cn/support/content/zh-cn15893090/', '荣耀 MagicOS 10.0'),
            '　日历 → 账户管理 → 添加 → 钉钉日历，按提示授权。'),
          h('div', { 'data-ir-note': '' }, link('https://www.feishu.cn/hc/zh-CN/articles/360043178673', '小米日历入口参考'),
            '　设置 → 日程导入 → CalDAV 账户导入。飞书文档仅供查找入口。'),
          h('div', { 'data-ir-note': '' }, link('https://consumer.huawei.com/cn/support/content/zh-cn16080632/', '华为 HarmonyOS 6.1 / 7.0'),
            '　日历 → 左上角菜单 → 添加 → 导入日程 → 添加 CalDAV 日历，仅支持 HTTPS。'),
          note('按手机要求填写主机名 calendar.dingtalk.com 或完整地址 https://calendar.dingtalk.com/dav/。手机日历里找不到时，检查已勾选对应日历并刷新。支持情况和同步速度因机型而异。')))
    }

    function Panel() {
      const [cfg, setCfg] = React.useState(null)
      const [provider, setProvider] = React.useState('')
      const [dingUrl, setDingUrl] = React.useState('')
      const [dingUser, setDingUser] = React.useState('')
      const [dingPassword, setDingPassword] = React.useState('')
      const [dingMode, setDingMode] = React.useState('caldav')
      const [dingGuide, setDingGuide] = React.useState(true)
      const [dingAuto, setDingAuto] = React.useState(true)
      const ding = provider === 'dingtalk'
      const dav = dingMode === 'caldav'
      const savedMode = savedDingMode(cfg)
      const apple = provider === 'icloud'
      const saved = savedProvider(cfg)
      const [email, setEmail] = React.useState('')
      const [pwd, setPwd] = React.useState('')
      const [pwdShown, setPwdShown] = React.useState(false)
      const [protectPassword, setProtectPassword] = React.useState(false)
      const [calendar, setCalendar] = React.useState('DSH 提醒')
      const [lead, setLead] = React.useState(10)
      const [autoAdd, setAutoAdd] = React.useState(true)
      const [busy, setBusy] = React.useState('')
      const [msg, setMsg] = React.useState(null)
      const [test, setTest] = React.useState(null)
      const [ctxPlug, setCtxPlug] = React.useState(null)
      const [summary, setSummary] = React.useState(null)
      const [summaryRequest] = React.useState(() => ({ id: 0 }))
      const [diag, setDiag] = React.useState(null)
      const [debugLog, setDebugLog] = React.useState(false)
      const [workdays, setWorkdays] = React.useState(null)
      const [workdayMode, setWorkdayMode] = React.useState('cn')
      // 宿主 fail-closed（503 auth_unavailable）时整页禁用：只显示清楚的一句，
      // 别让人点按钮然后再收获一堆看不懂的报错。
      const [authBlocked, setAuthBlocked] = React.useState(false)
      // 完成时行为：silent（默认，留记录） / delete（直接删）
      const [doneMode, setDoneMode] = React.useState('silent')
      // 固定时区：tzChoice 是下拉的当前项（auto / 预设 IANA / other），tzCustom 是「其他…」里输入的名字
      const [tzChoice, setTzChoice] = React.useState('auto')
      const [tzCustom, setTzCustom] = React.useState('')
      const [tzError, setTzError] = React.useState('')

      /** 把配置里读到的时区放回下拉：预设项直接选中，陌生值进「其他…」输入框 */
      const setTimezoneValue = (value) => {
        const raw = typeof value === 'string' ? value.trim() : ''
        if (!raw || raw === 'auto') {
          setTzChoice('auto')
          setTzCustom('')
        } else if (TZ_PRESETS.includes(raw)) {
          setTzChoice(raw)
          setTzCustom('')
        } else {
          setTzChoice('other')
          setTzCustom(raw)
        }
        setTzError('')
      }
      /** 表单里当前要保存的时区值（auto / 预设名 / 自定义 IANA 名） */
      const currentTimezone = () => (tzChoice === 'other' ? tzCustom.trim() : tzChoice)
      /** 已保存的时区值，用来判断表单有没有改过 */
      const savedTimezone = () => {
        const raw = cfg && typeof cfg === 'object' && typeof cfg.timezone === 'string' ? cfg.timezone.trim() : ''
        return raw || 'auto'
      }

      /** 返回 true 表示"宿主人证不可用"，调用方不要再把它覆盖成通用错误 */
      const noteUnavailable = (err) => {
        if (!err || !err.authUnavailable) return false
        setAuthBlocked(true)
        setMsg({ tone: 'bad', text: AUTH_UNAVAILABLE_TEXT })
        return true
      }
      /** 统一的失败提示：auth 不可用只说那句明确的话，其它错误保留具体原因 */
      const failMsg = (prefix, err) => {
        if (noteUnavailable(err)) return
        setMsg({ tone: 'bad', text: `${prefix}：${err.message}` })
      }

      React.useEffect(() => {
        let alive = true
        jget('/config')
          .then((data) => {
            if (!alive) return
            setCfg(data)
            const active = savedProvider(data)
            setProvider(active)
            const mode = savedDingMode(data)
            setDingMode(mode || 'caldav')
            setDingGuide(active !== 'dingtalk' || data.ok === false
              || (mode === 'caldav' ? !data.ding_has_dav : !data.ding_env && !data.ding_has_url))
            setDingAuto(data.ding_auto_add !== false)
            if (active === 'icloud' && !data.protection_error) loadSummary()
            setProtectPassword(data.password_protected === true)
            setEmail(data.apple_id || '')
            setCalendar(data.calendar || 'DSH 提醒')
            setLead(Number(data.lead_minutes) || 0)
            setAutoAdd(data.auto_add !== false)
            setDebugLog(data.debug_log === true)
            setDoneMode(data.done_mode === 'delete' ? 'delete' : 'silent')
            setTimezoneValue(data.timezone || 'auto')
          })
          .catch((err) => {
            if (!alive) return
            if (!noteUnavailable(err)) setMsg({ tone: 'bad', text: `读配置失败：${err.message}` })
          })
        return () => { alive = false }
      }, [])

      const loadCtxPlug = () => {
        jget('/context-plugin')
          .then(setCtxPlug)
          .catch((err) => { noteUnavailable(err); setCtxPlug({ supported: false }) })
      }
      React.useEffect(() => {
        let alive = true
        jget('/context-plugin')
          .then((data) => { if (alive) setCtxPlug(data) })
          .catch((err) => { if (alive) { noteUnavailable(err); setCtxPlug({ supported: false }) } })
        return () => { alive = false }
      }, [])

      const clearSummary = () => {
        summaryRequest.id++
        setSummary(null)
      }
      const loadSummary = () => {
        clearSummary()
        const id = summaryRequest.id
        jget('/summary').then(data => {
          if (id === summaryRequest.id) setSummary(data)
        }).catch(err => {
          if (id === summaryRequest.id) noteUnavailable(err)
        })
      }
      // 先确认已保存的来源再读取 iCloud 摘要。钉钉只检查主日历或 MCP 工具，打开清单时才读日程。
      const loadDiag = () => {
        jget('/diagnostics').then(setDiag).catch((err) => { noteUnavailable(err); setDiag(null) })
      }
      React.useEffect(() => {
        let alive = true
        jget('/diagnostics')
          .then((d) => { if (alive) setDiag(d) })
          .catch((err) => { if (alive) { noteUnavailable(err); setDiag(null) } })
        return () => { alive = false }
      }, [])

      // 导出日志：拼上环境信息，下载成 .txt（内容在宿主侧已脱敏）
      const downloadLog = async () => {
        setBusy('log')
        try {
          const r = await jget('/log')
          const blob = new Blob([`${r.env}\n\n---------- 日志 ----------\n\n${r.text || '(还没有日志)'}\n`], {
            type: 'text/plain;charset=utf-8',
          })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = `dsh-icloud-remind-日志-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`
          document.body.appendChild(a)
          a.click()
          a.remove()
          URL.revokeObjectURL(url)
          setMsg({ tone: 'good', text: '日志已导出（已脱敏，密码/标题不会出现在里面）。' })
        } catch (err) {
          failMsg('导出失败', err)
        } finally {
          setBusy('')
        }
      }

      const copyEnv = async () => {
        try {
          await navigator.clipboard.writeText(diag?.env || '')
          setMsg({ tone: 'good', text: '环境信息已复制，可以直接粘到描述里。' })
        } catch (err) {
          failMsg('复制失败', err)
        }
      }

      // GitHub Issue：预填标题/环境，用户自己检查后再提交（不自动上传任何东西）
      const openIssue = () => {
        if (!diag?.repoUrl) return
        const body = [
          '## 发生了什么', '', '（一句话说明：点哪个按钮、期望什么、实际什么）', '',
          '## 环境', '```', diag.env || '', '```', '',
          '## 日志', '如需附上日志，请先在设置页导出并检查隐私信息。', '',
        ].join('\n')
        window.open(`${diag.repoUrl}/issues/new?title=${encodeURIComponent('报错：')}&body=${encodeURIComponent(body)}`, '_blank')
      }

      // 调试模式：开关立刻生效（不用点保存）
      const toggleDebug = async (value) => {
        setDebugLog(value)
        try {
          await jpost('/config', { debug_log: value })
          setMsg({ tone: 'good', text: value ? '调试模式已开，将额外记录提醒时间、标题和备注的长度等信息。' : '调试模式已关。' })
        } catch (err) {
          setDebugLog(!value)
          failMsg('保存失败', err)
        }
      }

      // 工作日表：导入 / 模板下载 / 口径切换
      const loadWorkdays = () => {
        jget('/workdays')
          .then((d) => {
            setWorkdays(d)
            if (d?.mode) setWorkdayMode(d.mode)
          })
          .catch((err) => { noteUnavailable(err); setWorkdays(null) })
      }
      React.useEffect(() => {
        let alive = true
        jget('/workdays')
          .then((d) => {
            if (!alive) return
            setWorkdays(d)
            if (d?.mode) setWorkdayMode(d.mode)
          })
          .catch((err) => { if (alive) { noteUnavailable(err); setWorkdays(null) } })
        return () => { alive = false }
      }, [])

      const changeWorkdayMode = async (mode) => {
        setWorkdayMode(mode)
        try {
          const r = await jpost('/config', { workday_mode: mode })
          if (r.ok) loadWorkdays()
          else setMsg({ tone: 'bad', text: r.error || '保存失败' })
        } catch (err) {
          failMsg('保存失败', err)
        }
      }

      /** 当前口径下给用户看的一句话说明 */
      const workdayDescription = () => {
        const b = workdays?.builtin
        const mine = workdays?.count || 0
        if (workdayMode === 'plain') return '只按周一到周五算，不认节假日和调休——适合在国外的用户。'
        if (workdayMode === 'custom') {
          return mine
            ? `只用你导入的 ${mine} 条特殊日期；没写到的日子按周一到周五算。`
            : '还没导入任何表，现在等同于「只用周一到周五」。'
        }
        // 内置表按年合并（server 的 /workdays 报的是覆盖区间，不再单报某一年）
        const base = b
          ? `内置 ${b.validFrom ?? '?'} ~ ${b.validThrough ?? '?'} 的安排：放假 ${b.daysOff ?? 0} 天 + 调休上班 ${b.workdays ?? 0} 天`
          : '内置安排暂不可用'
        const note = b && b.complete === false && b.hint ? `；${b.hint}` : ''
        return mine ? `${base}${note}；另外用你导入的 ${mine} 条覆盖。` : `${base}${note}。`
      }

      const onWorkdayFile = async (event) => {
        const file = event.target.files?.[0]
        event.target.value = '' // 允许重复选同一个文件
        if (!file) return
        setBusy('wd')
        setMsg(null)
        try {
          const text = await file.text()
          const r = await jpost('/workdays', { csv: text })
          if (r.ok) {
            setMsg({ tone: 'good', text: `工作日表已导入：${r.count} 条特殊日期。` })
            loadWorkdays()
          } else {
            setMsg({ tone: 'bad', text: `${r.reason}${r.errors?.length ? `：${r.errors.join('；')}` : ''}` })
          }
        } catch (err) {
          failMsg('导入失败', err)
        } finally {
          setBusy('')
        }
      }

      const downloadWorkdayTemplate = async () => {
        try {
          const r = await jget('/workdays/template')
          const blob = new Blob([r.csv], { type: 'text/csv;charset=utf-8' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = '工作日表-模板.csv'
          document.body.appendChild(a)
          a.click()
          a.remove()
          URL.revokeObjectURL(url)
        } catch (err) {
          failMsg('下载失败', err)
        }
      }

      const resetDiag = async () => {
        try {
          const r = await jpost('/diagnostics', {})
          setDiag(r)
          setMsg({ tone: 'good', text: '错误计数已清零。' })
        } catch (err) {
          failMsg('操作失败', err)
        }
      }

      const applyContext = async (action) => {
        setBusy('ctx')
        setMsg(null)
        try {
          const r = await jpost('/context-plugin', { action })
          if (r.ok) {
            setMsg({ tone: 'good', text: action === 'remove' ? '已从系统提示词里移除。' : (r.hint || '已写入。') })
          } else {
            setMsg({ tone: 'bad', text: r.reason || '操作失败' })
          }
          loadCtxPlug()
        } catch (err) {
          failMsg('操作失败', err)
        } finally {
          setBusy('')
        }
      }

      /** 表单里现在填的，跟已保存的配置是不是一样（决定「测试连接」该说已保存还是未保存） */
      const isDirty = () => {
        if (!cfg || typeof cfg !== 'object') return true
        return saved !== provider || pwd.trim() !== ''
          || email !== (cfg.apple_id || '')
          || calendar !== (cfg.calendar || 'DSH 提醒')
          || Number(lead) !== Number(cfg.lead_minutes ?? 0)
          || autoAdd !== (cfg.auto_add !== false)
          || protectPassword !== (cfg.password_protected === true)
          || doneMode !== (cfg.done_mode === 'delete' ? 'delete' : 'silent')
          || currentTimezone() !== savedTimezone()
      }

      const disabled = !cfg || authBlocked || busy !== ''
      const reuseDav = cfg?.ding_has_dav === true && !dingUser && !dingPassword
      const missingDav = !reuseDav && (!dingUser.trim() || !dingPassword.trim())
      const missingUrl = !cfg?.ding_env && !cfg?.ding_has_url && !dingUrl.trim()
      const incomplete = ding && (dav ? missingDav : missingUrl)
      const cannotTest = disabled || !provider || incomplete
      const canPauseOffline = ding && !dav && savedMode === 'mcp' && saved === provider && !dingAuto && !dingUrl.trim()
      const cannotSave = disabled || !provider || (incomplete && !canPauseOffline)
      const clearDingInputs = () => {
        setDingUrl('')
        setDingUser('')
        setDingPassword('')
      }
      const resetDing = mode => {
        clearDingInputs()
        setDingMode(mode)
        setDingGuide(true)
        setTest(null)
        setMsg(null)
      }
      const choose = (value) => {
        if (disabled || value === provider) return
        setProvider(value)
        resetDing(savedMode || 'caldav')
        clearSummary()
        setPwd('')
        setPwdShown(false)
      }
      const submitDing = async (saving) => {
        if (!ding || (saving ? cannotSave : cannotTest)) return
        const body = { provider: 'dingtalk', ding_auto_add: dingAuto }
        if (dav) {
          body.ding_mode = 'caldav'
          if (!reuseDav) {
            body.ding_username = dingUser.trim()
            body.ding_password = dingPassword.trim()
          }
        } else {
          if (savedMode === 'caldav') body.ding_mode = 'mcp'
          if (!cfg.ding_env && dingUrl.trim()) body.ding_url = dingUrl.trim()
        }
        setBusy(saving ? 'save' : 'test')
        setMsg(null)
        setTest(null)
        const failed = (reason) => {
          setDingGuide(true)
          setMsg({ tone: 'bad', text: (saving ? '保存失败。' : '连接失败。') + dingProblem(reason, dav) })
        }
        try {
          const r = await jpost(saving ? '/config' : '/test', body)
          if (r?.ok !== true) return failed(r?.reason || r?.error)
          if (saving && (r.config?.provider !== 'dingtalk' || savedDingMode(r.config) !== dingMode
            || (dav && r.config.ding_has_dav !== true))) return failed()
          if (!saving && dav && ![true, false, null].includes(r.writable)) {
            setDingGuide(true)
            return setMsg({ tone: 'bad', text: '未收到钉钉主日历的检查结果。请刷新设置，确认插件版本后重试。' })
          }
          setDingGuide(false)
          if (saving) {
            setPanelOpen(false)
            setCfg(r.config)
            setDingAuto(r.config.ding_auto_add !== false)
            clearDingInputs()
            clearSummary()
            setMsg({ tone: 'good', text: r.config.ding_auto_add === false
              ? '已保存。钉钉已暂停新增。' : dav ? '已保存。当前使用钉钉个人日历。' : '已保存。新提醒将写入钉钉默认日历。' })
          } else {
            const dirty = saved !== provider || savedMode !== dingMode || (dav ? !reuseDav : Boolean(body.ding_url))
              || dingAuto !== (cfg.ding_auto_add !== false)
            const permission = r.writable === true ? '服务端声明可写。'
              : r.writable === false ? '服务端标记为只读。' : '钉钉未说明写入权限。'
            const tasksHint = !dav ? '' : r.tasks === true ? '主日历声明支持待办，尚未验证苹果提醒事项同步。'
              : r.tasks === false ? '主日历未列出待办类型。' : ''
            setMsg({ tone: 'good', phoneTest:true, text: (dirty ? '连接成功（未保存）。' : '连接成功（已保存）。')
              + (dav ? '已连接主日历。' + permission + '本次未新增日程。' : '')
              + tasksHint
              + (dirty ? '点「保存」后生效。' : '') })
            if (!dav) setTest({ capabilities: r.capabilities })
          }
        } catch (err) {
          if (noteUnavailable(err)) setDingGuide(true)
          else failed(err.detail)
        } finally {
          setBusy('')
        }
      }

      const save = async () => {
        if (cannotSave) return
        if (ding) return submitDing(true)
        // 非法 IANA 时区前端先拦下来：服务端虽然也会拒，但这里提示更快也更清楚
        const tzValue = currentTimezone()
        const tzProblem = timezoneProblem(tzValue)
        if (tzProblem) {
          setTzError(tzProblem)
          setMsg({ tone: 'bad', text: tzProblem })
          return
        }
        setTzError('')
        setBusy('save')
        setMsg(null)
        try {
          const body = {
            provider: 'icloud',
            apple_id: email,
            calendar,
            lead_minutes: Number(lead),
            auto_add: autoAdd,
            done_mode: doneMode,
            timezone: tzValue,
          }
          if (pwd.trim() !== '') body.app_password = pwd
          if (protectPassword && !cfg?.password_protected) body.protect_password = true
          const r = await jpost('/config', body)
          if (!r?.ok || savedProvider(r.config) !== 'icloud') {
            return setMsg({ tone: 'bad', text: r?.reason || r?.error || '无法确认已保存，请刷新设置后核对。' })
          }
          setPanelOpen(false)
          setCfg(r.config)
          setTest(null)
          setProtectPassword(r.config?.password_protected === true)
          // 服务端可能对非法值回落，界面按服务端真实回包同步，避免显示的和存的不一样
          if (r.config && typeof r.config === 'object') {
            setEmail(r.config.apple_id || '')
            setCalendar(r.config.calendar || 'DSH 提醒')
            setLead(Number(r.config.lead_minutes) || 0)
            setAutoAdd(r.config.auto_add !== false)
            setDoneMode(r.config.done_mode === 'delete' ? 'delete' : 'silent')
            setTimezoneValue(r.config.timezone || tzValue)
          }
          setPwd('')
          setPwdShown(false)
          setMsg({ tone: 'good', text: '已保存。建议点一下「测试连接」确认能连上。' })
          loadSummary()
        } catch (err) {
          failMsg('保存失败', err)
        } finally {
          setBusy('')
        }
      }

      const runTest = async () => {
        if (cannotTest) return
        if (ding) return submitDing(false)
        setBusy('test')
        setMsg(null)
        setTest(null)
        // 测试用的是表单里"当前"的值，不一定是已保存的值 —— 先记下来，结果文案才不会误导
        const dirty = isDirty()
        try {
          // 带上表单里"还没保存"的值 —— 改了邮箱直接点测试也能测对
          const r = await jpost('/test', { provider: 'icloud', apple_id: email, app_password: pwd, calendar })
          setTest(r)
          if (r.ok) {
            const head = `连上了：${r.account}（${(r.calendars || []).length} 个日历）`
            setMsg({
              tone: 'good',
              text: dirty
                ? `连接成功（未保存）—— ${head}。现在还只是测试，点「保存」后才会真正生效。`
                : `连接成功（已保存）—— ${head}。`,
            })
          } else {
            setMsg({ tone: 'bad', text: `连不上：${r.reason || '未知原因'}` })
          }
        } catch (err) {
          failMsg('测试失败', err)
        } finally {
          setBusy('')
        }
      }

      const presets = (cfg && cfg.presets) || [0, 5, 10, 15, 30, 60, 120, 1440]
      const channel = (value, subtitle) => h('label', {
        'data-ir-channel': value, 'data-active': provider === value ? '' : undefined,
      }, h('input', {
        type: 'radio', name: 'dsh-remind-provider', value, 'data-ir-field': value,
        checked: provider === value, disabled, onChange: () => choose(value),
      }), h('span', null,
        h('strong', null, channelName(value)),
        h('span', { 'data-ir-note': '' }, subtitle)))
      const capabilities = test?.capabilities
      const dingStatus = cfg?.ding_env
        ? '使用环境变量 DSH_DINGTALK_CALENDAR_MCP_URL，地址由运行环境提供。'
        : cfg?.ding_has_url
          ? cfg.ding_protected ? '已保存地址，由当前 Windows 账户保护。' : '已保存地址，请妥善保护本机配置文件。'
          : '尚未配置钉钉组织地址。'
      const modeChoice = (value, label) => h('label', {
        'data-ir-channel': 'ding-' + value, 'data-active': dingMode === value ? '' : undefined,
      }, h('input', {
        type: 'radio', name: 'dsh-ding-mode', value, 'data-ir-field': 'ding-' + value,
        checked: dingMode === value, disabled, onChange: () => {
          if (!disabled && dingMode !== value) resetDing(value)
        },
      }), label)
      const dingInput = (id, label, value, change, placeholder, locked = false) =>
        h('label', { 'data-ir-sec': '', key: id },
          h('span', { 'data-ir-note': '' }, label),
          h('input', {
            'data-ir-input': '', 'data-ir-field': id, type: 'password', autoComplete: 'off',
            spellCheck: false, autoCapitalize: 'none', disabled: disabled || locked,
            value: locked ? '' : value, placeholder,
            onChange: e => { change(e.target.value); setMsg(null); setTest(null) },
          }))

      return h('div', { 'data-ir-page': '' },
        // 宿主 fail-closed：设置页接口整体不可用，直接说清楚+不再让人乱点
        authBlocked ? h('div', { 'data-ir-msg': '', 'data-bad': '' }, AUTH_UNAVAILABLE_TEXT) : null,
        h('div', { 'data-ir-sec': '' },
          h('div', { 'data-ir-h': '' }, '接收提醒的应用'),
          h('div', { 'data-ir-channels': '', role: 'radiogroup', 'aria-label': '接收提醒的应用' },
            channel('dingtalk', 'Android 推荐 · 个人或组织'),
            channel('icloud', 'iPhone · iCloud 日历')),
          h('div', { 'data-ir-note': '' }, !cfg ? (msg ? null : '正在读取设置…')
            : !saved ? '选择一个应用并保存后，才能新增提醒。'
              : provider !== saved ? `尚未保存。当前仍使用 ${channelName(saved)}，切换后原有日程保留在原应用。`
                : ding && savedMode !== dingMode
                  ? '尚未保存。当前仍使用钉钉' + (savedMode === 'caldav' ? '个人 CalDAV。' : '组织 MCP。')
                  : `当前使用 ${channelName(saved)}。提醒只写入选定的日历。`)),

        ding ? h('div', { 'data-ir-sec': '', 'data-ir-ding': '' },
          h('div', { 'data-ir-row': '' },
            h('div', { 'data-ir-h': '' }, '连接钉钉日历'),
            h('button', { type: 'button', 'data-ir-btn': '', 'data-ir-field': 'ding-guide',
              'aria-expanded': dingGuide, 'aria-controls': dingGuide ? 'ir-ding-guide' : undefined,
              onClick: () => setDingGuide(open => !open) }, dingGuide ? '收起教程' : '连接与手机同步教程')),
          h('div', { 'data-ir-channels': '', role: 'radiogroup', 'aria-label': '钉钉连接方式' },
            modeChoice('caldav', '个人 · CalDAV（推荐）'), modeChoice('mcp', '组织 · MCP')),
          dingGuide ? h(DingGuide, { dav, env: cfg?.ding_env }) : null,
          dav ? h(React.Fragment, null,
            dingInput('ding-username', '日历用户名', dingUser, value => {
              if (dingUser.trim() && dingUser.trim() !== value.trim()) setDingPassword('')
              setDingUser(value)
            },
              cfg?.ding_has_dav ? '已保存，留空沿用' : '粘贴钉钉生成的用户名'),
            dingInput('ding-password', '日历专用密码', dingPassword, setDingPassword,
              cfg?.ding_has_dav ? '已保存，留空沿用' : '粘贴专用密码，勿填登录密码'),
            dingGuide || !reuseDav ? h('div', { 'data-ir-note': '' }, cfg?.ding_has_dav
              ? '两项都留空可沿用已保存的账号。更换时请同时填写两项。' : '请填写同一次生成的两项信息。') : null,
            dingGuide || !reuseDav ? h('div', { 'data-ir-note': '' }, '仅在本机填写。保存时由当前 Windows 账户保护。请勿将账号和密码发到聊天里或截图分享。') : null)
            : h(React.Fragment, null,
              dingInput('ding-url', 'StreamableHttp URL', dingUrl, setDingUrl,
                cfg?.ding_env ? '由环境变量提供' : cfg?.ding_has_url ? '已保存，留空保持原地址' : '在此粘贴完整地址',
                Boolean(cfg?.ding_env)),
              h('div', { 'data-ir-note': '' }, dingStatus),
              cfg?.ding_env || (!dingGuide && cfg?.ding_has_url && !dingUrl) ? null : h('div', { 'data-ir-note': '' },
                '地址含密钥，仅在上方粘贴。请勿发到对话、截图或分享。',
                cfg?.can_protect_password ? '保存时由当前 Windows 账户自动保护。' : '')),
          saved === provider && savedMode === dingMode && cfg?.ok === false ? h('div', { 'data-ir-msg': '', 'data-bad': '' },
            '已保存的连接目前不可用。请检查设置并重新验证。') : null,
          h('label', { 'data-ir-check': '' },
            h('input', { 'data-ir-field': 'ding-auto', type: 'checkbox', checked: dingAuto, disabled,
              onChange: e => { setDingAuto(e.target.checked); setMsg(null); setTest(null) } }),
            '允许新增提醒'),
          h('div', { 'data-ir-note': '' }, dingAuto
            ? dav ? '仅支持单次日程，按北京时间写入主日历。提醒沿用钉钉默认设置。'
              : '支持单次日程，按北京时间写入默认日历。通知取决于钉钉提醒设置。'
            : '暂停新增后仍可查询已有日程。'),
          dingGuide ? h('div', { 'data-ir-note': '' }, '手机自带日历需单独开启同步，步骤见「手机同步与提醒排查」。') : null,
          dingGuide ? h('div', { 'data-ir-note': '' },
            dav ? '测试只检查主日历，不会新增日程。' : '测试连接只检查可用工具。',
            '打开侧栏、查询或核对新增结果时，会读取本人钉钉默认日历中对应时段的日程，包括在其他地方创建的日程。') : null) : null,

        // ── 当前状态（简洁展示）──
        apple ? h(React.Fragment, null,
        saved === 'icloud' && summary?.ok && (!summary.provider || summary.provider === 'icloud') ? h('div', { 'data-ir-sec': '' },
          h('div', { 'data-ir-h': '' }, '当前状态'),
          h('div', { 'data-ir-card': '' },
            h('div', null,
              h('strong', null, `「${summary.calendar}」`),
              summary.exists
                ? ` · 未来 7 天 ${summary.upcoming7d ?? 0} 条（重复提醒按组计）`
                : ' · 还没建出来（写第一条时自动建）'),
            h('div', { 'data-ir-note': '' },
              summary.next && summary.next.length
                ? `下一条：${summary.next[0].whenLocal}  ${summary.next[0].title}`
                : '接下来没有安排。'))) : null,

        // ── 账号 ──
        h('div', { 'data-ir-sec': '' },
          h('div', { 'data-ir-h': '' }, '账号'),
          h('div', { 'data-ir-row': '' },
            h('span', { 'data-ir-label': '' }, '邮箱'),
            h('input', {
              'data-ir-input': '',
              type: 'email',
              autoComplete: 'username',
              spellCheck: false,
              placeholder: '你的@邮箱（Apple ID）',
              value: email,
              disabled,
              onChange: (e) => {
                if (email.trim() && e.target.value.trim() !== email.trim()) setPwd('')
                setEmail(e.target.value)
                setPwdShown(false)
                clearSummary()
                setTest(null)
                setMsg(null)
              },
            })),
          h('div', { 'data-ir-row': '' },
            h('span', { 'data-ir-label': '' }, '密码'),
            h('div', { 'data-ir-pwdwrap': '' },
              h('input', {
                'data-ir-input': '',
                // 打字时明文、失焦打点：这是使用者明确要的手感
                type: pwdShown ? 'text' : 'password',
                autoComplete: 'off',
                spellCheck: false,
                placeholder: cfg && cfg.has_password && pwd === '' ? '已保存过，留空表示不修改' : 'App 专用密码（16 位，带横杠）',
                value: pwd,
                disabled,
                onFocus: () => setPwdShown(true),
                onBlur: () => setPwdShown(false),
                onChange: (e) => { setPwd(e.target.value); setTest(null); setMsg(null) },
              }),
              h('button', {
                'data-ir-eye': '',
                type: 'button',
                title: pwdShown ? '隐藏' : '显示',
                onMouseDown: (e) => e.preventDefault(), // 别把输入框的焦点抢走
                onClick: () => setPwdShown((v) => !v),
              }, pwdShown ? '🙈' : '👁'))),
          h('div', { 'data-ir-note': '' },
            h('a', { 'data-ir-link': '', href: APPLE_PWD_URL, target: '_blank', rel: 'noreferrer' },
              '去 iCloud 官网生成 App 专用密码 →'),
            h('br'),
            '请在 Apple 账户的「登录与安全」中生成 App 专用密码，勿填账户登录密码。'),
          cfg?.protection_error
            ? h('div', { 'data-ir-msg': '', 'data-bad': '' }, '无法读取受保护的密码。请切回原 Windows 用户或恢复有效配置。')
            : cfg?.password_protected
              ? h('div', { 'data-ir-note': '' }, '已启用 Windows 用户密码保护，换机或更换系统用户时请重新配置。')
              : cfg?.can_protect_password ? h('div', null,
                h('label', { 'data-ir-row': '' },
                  h('input', { type: 'checkbox', checked: protectPassword, onChange: e => setProtectPassword(e.target.checked) }),
                  '用当前 Windows 账户保护专用密码（DPAPI）'),
                h('div', { 'data-ir-note': '' }, protectPassword
                  ? '保存后，旧版插件和共用配置的旧脚本将无法读取此密码。请先确认它们已升级。'
                  : '未启用时，设置页保存的专用密码以明文存放在本机。')) : null),

        // ── 提醒 ──
        h('div', { 'data-ir-sec': '' },
          h('div', { 'data-ir-h': '' }, '提醒方式'),
          h('div', { 'data-ir-row': '' },
            h('span', { 'data-ir-label': '' }, '提前'),
            h('select', {
              'data-ir-select': '',
              value: String(lead),
              onChange: (e) => setLead(Number(e.target.value)),
            }, presets.map((m) => h('option', { key: m, value: String(m) }, leadLabel(m)))),
            h('span', { 'data-ir-note': '' }, '到点提醒始终保留')),
          h('div', { 'data-ir-row': '' },
            h('span', { 'data-ir-label': '' }, '日历'),
            h('input', {
              'data-ir-input': '',
              value: calendar,
              disabled,
              onChange: (e) => { setCalendar(e.target.value); clearSummary(); setTest(null); setMsg(null) },
              placeholder: 'DSH 提醒',
            })),
          h('div', { 'data-ir-note': '' },
            '请使用专用日历。首次写入时如无同名日历，插件会自动创建。清单只管理插件创建的提醒。'),
          h('div', { 'data-ir-row': '' },
            h('span', { 'data-ir-label': '' }, '写入'),
            h('label', { 'data-ir-check': '' },
              h('input', {
                type: 'checkbox',
                checked: autoAdd,
                onChange: (e) => setAutoAdd(e.target.checked),
              }),
              '允许新增提醒')),
          h('div', { 'data-ir-note': '' },
            autoAdd
              ? '默认只处理你在对话中直接提到、日期和时间明确的本人待办。引用、示例和附件里的安排不会自动写入。'
              : '已暂停新增提醒。已有提醒仍可完成、跳过、恢复或删除。'),
          h('div', { 'data-ir-row': '' },
            h('span', { 'data-ir-label': '' }, '完成'),
            h('select', {
              'data-ir-select': '',
              'data-ir-field': 'done-mode',
              value: doneMode,
              onChange: (e) => setDoneMode(e.target.value),
            }, DONE_MODE_OPTIONS.map((o) => h('option', { key: o.value, value: o.value }, o.label)))),
          h('div', { 'data-ir-note': '' },
            '选择「静音留记录」后，完成时会摘掉闹铃并保留记录。选择「确认后删除」后，需再次确认才会从 iCloud 删除，无法撤销。')),

        // ── 时间基准 ──
        h('div', { 'data-ir-sec': '' },
          h('div', { 'data-ir-h': '' }, '时间基准'),
          h('div', { 'data-ir-row': '' },
            h('span', { 'data-ir-label': '' }, '时区'),
            h('select', {
              'data-ir-select': '',
              'data-ir-field': 'timezone',
              value: tzChoice,
              onChange: (e) => {
                const value = e.target.value
                setTzChoice(value)
                if (tzError) {
                  setTzError('')
                  setMsg(null)
                }
                if (value !== 'other') setTzCustom('')
              },
            },
            h('option', { value: 'auto' }, '跟随电脑（自动）'),
            h('option', { value: 'Asia/Shanghai' }, 'Asia/Shanghai（中国）'),
            h('option', { value: 'UTC' }, 'UTC'),
            h('option', { value: 'America/New_York' }, 'America/New_York（美东）'),
            h('option', { value: 'Europe/London' }, 'Europe/London（英国）'),
            h('option', { value: 'other' }, '其他…'))),
          tzChoice === 'other' ? h('div', { 'data-ir-row': '' },
            h('span', { 'data-ir-label': '' }, 'IANA'),
            h('input', {
              'data-ir-input': '',
              'data-ir-field': 'timezone-custom',
              placeholder: '例如 Asia/Tokyo',
              value: tzCustom,
              spellCheck: false,
              onChange: (e) => {
                setTzCustom(e.target.value)
                if (tzError) {
                  setTzError('')
                  setMsg(null)
                }
              },
            })) : null,
          tzError ? h('div', { 'data-ir-msg': '', 'data-bad': '' }, tzError) : null,
          h('div', { 'data-ir-note': '' },
            '时间按这里选的时区解释。若指定的时区有夏令时，创建重复提醒请用「跟随电脑」。',
            '不改已有提醒，也不改电脑本身的时区。')),

        // ── 工作日表 ──
        h('div', { 'data-ir-sec': '' },
          h('div', { 'data-ir-h': '' }, '工作日怎么算'),
          h('div', { 'data-ir-row': '' },
            h('span', { 'data-ir-label': '' }, '口径'),
            h('select', {
              'data-ir-select': '',
              value: workdayMode,
              onChange: (e) => changeWorkdayMode(e.target.value),
            },
            h('option', { value: 'cn' }, '中国大陆（含调休）'),
            h('option', { value: 'plain' }, '只用周一到周五'),
            h('option', { value: 'custom' }, '只用我导入的表'))),
          h('div', { 'data-ir-note': '' }, workdayDescription()),
          workdayMode === 'plain' ? null : h('div', null,
            h('div', { 'data-ir-row': '' },
              h('label', { 'data-ir-btn': '', style: { cursor: 'pointer' } },
                busy === 'wd' ? '导入中…' : '导入 CSV',
                h('input', {
                  type: 'file',
                  accept: '.csv,text/csv',
                  style: { display: 'none' },
                  onChange: onWorkdayFile,
                })),
              h('button', { 'data-ir-btn': '', onClick: downloadWorkdayTemplate }, '下载模板')),
            h('div', { 'data-ir-note': '' },
              workdayMode === 'cn'
                ? '导入表中列出的日期优先于内置安排，只需要填写有变化的日期。'
                : '公司/学校的作息表不用手抄：把原文贴给 AI，让它按模板格式（date,type,note）整理成 CSV 再导入。')))) : null,

        // ── 操作 ──
        h('div', { 'data-ir-row': '' },
          h('button', { 'data-ir-btn': '', 'data-primary': '', disabled: cannotSave, onClick: save },
            busy === 'save' ? '保存中…' : '保存'),
          h('button', { 'data-ir-btn': '', disabled: cannotTest, onClick: runTest },
            busy === 'test' ? '连接中…' : '测试连接')),

        msg ? h('div', { 'data-ir-msg': '', 'data-good': msg.tone === 'good' ? '' : undefined, 'data-bad': msg.tone === 'bad' ? '' : undefined }, msg.text) : null,
        ding && msg?.phoneTest ? h('details', { 'data-ir-card':'', 'data-ir-ios-test':'' },
          h('summary',{ style:{ cursor:'pointer' } }, 'iPhone 同步测试 · 测完记得恢复原设置'),
          h('p', { 'data-ir-note':'' }, '用钉钉里已有的一条日程核对，无需重复新增。先在苹果日历下拉刷新。'),
          h('p', { 'data-ir-note':'' }, iosFetch),
          h('strong',{ 'data-ir-note':'' },iosRestore)) : null,

        ding && !dav && capabilities ? h('div', { 'data-ir-card': '' },
          h('strong', null, '钉钉日历可用功能'),
          h('span', { 'data-ir-note': '' }, Object.entries({ list: '查询', create: '新增', location: '地点', note: '备注', alarm: '提醒时间' })
            .filter(([key]) => capabilities[key]).map(([, label]) => label).join(' · ') || '未检测到可用功能')) : null,

        apple && test?.ok ? h('div', { 'data-ir-sec': '' },
          h('div', { 'data-ir-h': '' }, '账号下的日历'),
          ...(test.calendars || []).map((c) => h('div', {
            key: c.name,
            'data-ir-cal': '',
            'data-ro': c.writable ? undefined : '',
          }, `${c.writable ? '✓' : '只读'} ${c.name}${c.current ? '  ← 当前目标' : ''}${c.supports ? `  [${c.supports.join('/')}]` : ''}`))) : null,

        // ── 隐私 ──
        apple ? h('div', { 'data-ir-note': '' },
          cfg && cfg.configPath ? `配置存在：${cfg.configPath}` : null,
          h('br'),
          cfg?.password_protected ? 'Windows 保护仅针对配置中的专用密码。请勿分享配置文件。'
            : 'App 专用密码以明文保存在本机配置文件中。请妥善保护文件，勿分享或上传。',
          '测试连接、读取或操作日历时，插件会通过 HTTPS 向 Apple 验证身份。') : null,

        // ── 与 dsh-context 的联动（可选增强）──
        ctxPlug === null ? null : h('div', { 'data-ir-sec': '' },
          h('div', { 'data-ir-h': '' }, '会话提醒规则（可选）'),
          !ctxPlug.supported
            ? h('div', { 'data-ir-note': '' }, '当前宿主不支持检测插件设置，这项跳过；工具描述本身已经够用。')
            : !ctxPlug.installed
              ? h('div', null,
                h('div', { 'data-ir-note': '' },
                  '安装 ',
                  h('a', {
                    'data-ir-link': '', href: ctxPlug.repoUrl, target: '_blank', rel: 'noreferrer',
                  }, 'dsh-context'),
                  ' 后，可以将提醒规则写入系统提示词后缀，供不同工作区和子代理使用。'),
                h('div', { 'data-ir-row': '' },
                  h('button', { 'data-ir-btn': '', onClick: loadCtxPlug }, '我已经装了，重新检测')))
              : ctxPlug.hasRule
                ? h('div', null,
                  h('div', { 'data-ir-note': '' }, ctxPlug.needsUpdate
                    ? '已有规则与本版不同。更新会替换插件标记内的内容，如果自行编辑过，请先核对。'
                    : 'dsh-context 中已有当前版本的提醒规则。'),
                  h('div', { 'data-ir-row': '' },
                    ctxPlug.needsUpdate ? h('button', {
                      'data-ir-btn': '', 'data-primary': '', disabled: busy !== '', onClick: () => applyContext('apply'),
                    }, '更新提醒规则') : null,
                    h('button', {
                      'data-ir-btn': '', disabled: busy !== '', onClick: () => applyContext('remove'),
                    }, '移除这条规则')))
                : h('div', null,
                  h('div', { 'data-ir-note': '' },
                    '写入后，规则会应用到使用 dsh-context 的工作区和子代理。默认只处理你在对话中直接提到、日期和时间明确的本人待办。'),
                  h('div', { 'data-ir-row': '' },
                    h('button', {
                      'data-ir-btn': '', 'data-primary': '', disabled: busy !== '',
                      onClick: () => applyContext('apply'),
                    }, busy === 'ctx' ? '写入中…' : '一键写入系统提示词')))),

        // ── 诊断与日志 ──
        h('div', { 'data-ir-sec': '' },
          h('div', { 'data-ir-h': '' }, '诊断与日志'),
          diag?.alert
            ? h('div', { 'data-ir-msg': '', 'data-bad': '' },
              `插件最近出了 ${diag.errorCount} 次错，可能是坏了。先导出日志，确认不含个人信息后再提交反馈。`)
            : null,
          h('div', { 'data-ir-note': '' },
            diag
              ? `错误计数：${diag.errorCount ?? 0}（到 ${diag.threshold ?? 3} 次会提醒）· 日志大小 ${Math.round((diag.logSize || 0) / 1024)}KB`
              : '读不到诊断信息'),
          h('div', { 'data-ir-row': '' },
            h('span', { 'data-ir-label': '' }, '日志'),
            h('label', { 'data-ir-check': '' },
              h('input', {
                type: 'checkbox',
                checked: debugLog,
                onChange: (e) => toggleDebug(e.target.checked),
              }),
              '调试模式会额外记录时间、标题和备注的长度等信息，不记标题和备注正文。')),
          h('div', { 'data-ir-row': '' },
            h('button', { 'data-ir-btn': '', 'data-primary': '', disabled: busy !== '', onClick: downloadLog },
              busy === 'log' ? '导出中…' : '导出日志'),
            h('button', { 'data-ir-btn': '', onClick: copyEnv }, '复制环境信息'),
            diag?.repoUrl
              ? h('button', { 'data-ir-btn': '', onClick: openIssue }, '报告问题（GitHub）')
              : h('button', { 'data-ir-btn': '', disabled: true, title: '当前未配置仓库地址，可先导出日志反馈' }, '报告问题（待配置）'),
            h('button', { 'data-ir-btn': '', onClick: resetDiag }, '清零计数')),
          h('div', { 'data-ir-note': '' },
            '日志保存在本机。导出时会做脱敏处理，分享前请再次检查是否包含个人信息。')),

        // ── 怎么用 ──
        h('div', { 'data-ir-sec': '' },
          h('div', { 'data-ir-h': '' }, '怎么用'),
          h('div', { 'data-ir-note': '' },
            '配好之后，在对话里直接说就行：「明天九点提醒我交房租」。',
            h('br'),
            apple ? '提醒同步到 iPhone 日历后，可以关闭 DSH。通知和声音取决于手机的日历通知、静音与专注模式设置。本插件不能设置系统闹钟。'
              : '只处理本人在对话中直接提出且日期和时间明确的待办。引用、示例和附件里的安排不会自动写入。')),
        h('div', { 'data-ir-foot': '' },
          `版本 ${VERSION}` + (apple ? ` · 内置节假日表覆盖到 ${workdays?.builtin?.validThrough ?? '…'}` : '')),
      )
    }

    /* ───────────── 侧边提醒面板 ───────────── */
    // 极简共享 store：入口按钮和弹层在同一个 bundle 里，靠它同步开合状态
    let panelOpen = false
    // 保存设置或关闭弹层后，即使旧请求随后返回，也不再使用它的数据或操作回执。
    let panelGeneration = 0
    const panelListeners = new Set()
    const setPanelOpen = (value) => {
      if (panelOpen === value) return
      panelGeneration++
      panelOpen = value
      for (const fn of panelListeners) fn()
    }
    function usePanelOpen() {
      const [, force] = React.useState(0)
      React.useEffect(() => {
        const fn = () => force((n) => n + 1)
        panelListeners.add(fn)
        return () => { panelListeners.delete(fn) }
      }, [])
      return panelOpen
    }

    /*
     * 侧栏底部按钮。
     * 这个槽位会把 props.wide 传进来：
     *   · 侧栏宽（展开）  → wide=true，占满一整行、图标 + 文字
     *   · 侧栏窄（收起）  → 36×36 纯图标，跟其它图标并排
     * 照 whale 那个插件的规格来，才不会挤成一团。
     * 图标用内联 SVG（currentColor），不用 emoji —— emoji 在不同系统里长得不一样，也显廉价。
     */
    function SidebarButton(props) {
      const wide = Boolean(props?.wide)
      const size = wide ? 20 : 22
      const isOpen = usePanelOpen()
      const icon = h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.9,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        focusable: false,
        style: { flexShrink: 0 },
      },
      h('path', { d: 'M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9' }),
      h('path', { d: 'M13.73 21a2 2 0 0 1-3.46 0' }))

      return h('button', {
        type: 'button',
        title: LABEL + '清单',
        'aria-label': LABEL + '清单',
        'aria-pressed': isOpen ? 'true' : 'false',
        'data-ir-side': '',
        'data-wide': wide ? 'true' : 'false',
        onClick: () => setPanelOpen(!isOpen),
      }, icon, wide ? h('span', null, LABEL) : null)
    }

    // 用清单打开时的强 ETag 做条件写入，缺失时不回退成只按 UID 操作。
    const hasVersion = (item) => typeof item.etag === 'string' && /^"[!\x23-\x7e\x80-\xff]*"$/.test(item.etag)
    const versionNotice = '缺少可核对的事件版本，未执行操作。请刷新清单后重试。'

    function deleteReceipt(result) {
      const failed = Array.isArray(result.failed) ? result.failed : []
      if (!Number.isInteger(result.deleted) || result.deleted < 0) {
        return { tone: 'bad', text: result.reason || result.error || '无法确认删除结果，请刷新清单核对。' }
      }
      const deleted = result.deleted
      if (result.ok && !failed.length) return { tone: 'good', text: `已删除 ${deleted} 条。` }
      if (!failed.length) return { tone: 'bad', text: result.reason || '无法确认删除结果，请刷新清单核对。' }
      const conflicts = failed.filter((entry) => entry.status === 412).length
      const missing = failed.filter((entry) => entry.status === 404 || entry.status === 410).length
      const other = failed.length - conflicts - missing
      const parts = [deleted ? `已删除 ${deleted} 条。` : '本次没有删除提醒。']
      if (conflicts) parts.push(`${conflicts} 条已在别处改过，仍保留。`)
      if (missing) parts.push(`${missing} 条已不在日历中。`)
      if (other) {
        parts.push(`${other} 条删除失败。`)
        const detail = failed.find((entry) => ![412, 404, 410].includes(entry.status) && entry.reason)
        if (detail) parts.push(detail.reason)
      }
      if (conflicts) parts.push('请核对刷新后的清单。')
      return { tone: other ? 'bad' : 'info', text: parts.join('') }
    }

    // 预览只渲染服务端展开的实例，避免在浏览器时区里二次换算，也不绑定管理操作。
    function weekPreview(week, ding = false) {
      const days = new Map()
      for (const item of week.items) {
        if (!days.has(item.day)) days.set(item.day, { count: 0, slots: new Map() })
        const day = days.get(item.day)
        day.count += 1
        // 与服务端一致，按实际开始时刻的分钟分组。回拨时本地同名时刻仍然分开。
        const minute = Math.floor(Date.parse(item.whenIso) / 60_000)
        if (!day.slots.has(minute)) day.slots.set(minute, [])
        day.slots.get(minute).push(item)
      }
      const dayLabel = (key) => {
        const [year, month, day] = key.split('-').map(Number)
        const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
        return `${month} 月 ${day} 日  周${'日一二三四五六'[weekday]}`
      }
      const slot = ([stamp, entries]) => {
        const first = entries[0]
        const count = Math.max(entries.length, Number(first.concurrent) || 0)
        return h('div', { 'data-ir-slot': '', 'data-multiple': count > 1 ? '' : undefined, key: stamp },
          h('div', null,
            h('time', { dateTime: first.whenIso, title: first.whenLocal }, count > 1 ? first.time.slice(0, 5) : first.time),
            count > 1 ? h('div', { 'data-ir-concurrent': '' }, `同时 ${count} 条`) : null),
          h('div', { 'data-ir-occurrences': '' },
            ...entries.map((item, index) => h('div', { key: index },
              h('div', null, count > 1 && item.time.length > 5 ? `${item.time} · ${item.title}` : item.title),
              item.location ? h('div', { 'data-ir-when': '' }, item.location) : null,
              item.repeatText ? h('div', { 'data-ir-when': '' }, item.repeatText) : null))))
      }
      return h('div', { 'data-ir-week': '', role: 'region', 'aria-label': '未来 7 天只读预览' },
        h('div', { 'data-ir-week-note': '' }, week.items.length
          ? `只读预览 · ${week.truncated ? '已显示前' : '共'} ${week.items.length}`
            + (ding ? ' 条日程' : ' 次提醒' + (week.timezone ? ` · ${week.timezone === 'auto' ? '电脑时区' : week.timezone}` : ''))
          : ding ? '未来 7 天没有可预览的日程。' : '未来 7 天没有可预览的提醒。'),
        week.unsupported > 0 ? h('div', { 'data-ir-note': '' },
          ding ? `${week.unsupported} 条日程无法展开，请在钉钉中查看。`
            : `${week.unsupported} 条提醒无法展开，请在「管理提醒」中查看。`) : null,
        ...Array.from(days, ([key, day]) => h('section', { 'data-ir-day': key, key },
          h('h3', null,
            h('time', { dateTime: key, title: key }, dayLabel(key)),
            h('span', null, `${day.count} 次`)),
          ...Array.from(day.slots, slot))))
    }

    function RemindPanel() {
      const open = usePanelOpen()
      const generation = panelGeneration
      const current = () => panelOpen && generation === panelGeneration
      const [loadedGeneration, setLoadedGeneration] = React.useState(null)
      const [request] = React.useState(() => ({ id: 0 }))
      const [data, setData] = React.useState(null)
      const [msg, setMsg] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [sel, setSel] = React.useState(() => new Set())
      const [showWeek, setShowWeek] = React.useState(false)
      // 确认时锁定用户看到的清单快照。刷新和重新打开面板都需要重新选择。
      const [confirm, setConfirm] = React.useState(null)

      const load = () => {
        if (!current()) return
        const id = ++request.id
        const valid = () => current() && request.id === id
        setConfirm(null)
        setSel(new Set())
        setBusy('load')
        setData(null)
        return jget('/items')
          .then((d) => {
            if (!valid()) return
            if (d?.provider !== 'dingtalk') return setData(d)
            if (d.ok !== true || !Array.isArray(d.items) && !Array.isArray(d.week?.items)) {
              return setData({ ok: false, provider: 'dingtalk', reason: d.ok === false && d.reason || '未读到钉钉日历，请稍后刷新。' })
            }
            const readAt = new Intl.DateTimeFormat('zh-CN', {
              timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
            }).format(new Date())
            setData({ ...d, readAt })
          })
          // 读失败（包括宿主 fail-closed 的 503）要显示原因，不能变成空白/空列表
          .catch((err) => { if (valid()) setData({ ok: false, reason: err.message }) })
          .finally(() => { if (valid()) setBusy('') })
      }
      React.useEffect(() => {
        setShowWeek(false)
        setMsg(null)
        setLoadedGeneration(generation)
        if (open) {
          load()
        } else {
          setSel(new Set())
          setConfirm(null)
          setData(null)
          setBusy('')
        }
      }, [open, generation])

      if (!open || loadedGeneration !== generation) return null

      const items = Array.isArray(data?.items) ? data.items : []
      const ding = data?.provider === 'dingtalk'
      // 仅旧 API 缺失 provider 时保留原有管理入口。未选、未知来源或读取失败均禁用写操作。
      const manage = data?.ok === true && !data.readOnly && (data.provider === 'icloud' || data.provider === undefined)
      const source = ding ? '钉钉' : manage ? 'iCloud' : ''
      const todo = items.filter((i) => !i.done && !i.past)
      const pastList = items.filter((i) => !i.done && i.past)
      const doneList = items.filter((i) => i.done)

      const canPreview = data?.ok && Array.isArray(data.week?.items)
      const preview = manage && canPreview && showWeek
      const switchView = (next) => {
        if (busy !== '' || next === showWeek) return
        setSel(new Set())
        setConfirm(null)
        setMsg(null)
        setShowWeek(next)
      }
      const deleteOnDone = data?.doneMode === 'delete'
      const locked = !manage || busy !== '' || Boolean(confirm) || Boolean(preview)
      // 完成、跳过和撤销跳过是分开的操作，避免为撤销一次跳过而完成或删除整组。
      const changeItem = async (item, action) => {
        if (!current() || locked || item.unsupported) return
        if (!hasVersion(item)) return setMsg({ tone: 'bad', text: versionNotice })
        if (action === 'complete' && !item.done && deleteOnDone) return askDelete('complete', item)
        if (action === 'skip' && !item.whenIso) {
          return setMsg({ tone: 'bad', text: '无法核对这次提醒的时间，请刷新清单。' })
        }
        setBusy('item')
        setMsg(null)
        try {
          const selected = { uid: item.uid, etag: item.etag }
          const r = action === 'skip' ? await jpost('/skip', { ...selected, whenIso: item.whenIso })
            : action === 'reset' ? await jpost('/reset', selected)
              : await jpost('/complete', { ...selected, done: !item.done })
          if (!current()) return
          if (!r?.ok) {
            return setMsg({ tone: r?.status === 412 ? 'info' : 'bad', text: r?.reason || r?.error || '操作未完成，请刷新后重试。' })
          }
          if (r.notice) setMsg({ tone: 'info', text: r.notice })
          else if (r.skipped) setMsg({ tone: 'info', text: `已跳过这一次（${r.skipped}）。` })
          else if (action === 'reset' && !item.done && Number.isInteger(r.cleared)) {
            setMsg({ tone: 'good', text: `已撤销 ${r.cleared} 次跳过。` })
          }
          await load()
        } catch (err) {
          if (current()) setMsg({ tone: 'bad', text: `操作失败：${err.message}` })
        } finally {
          if (current()) setBusy('')
        }
      }

      const toggleSel = (uid) => setSel((prev) => {
        const next = new Set(prev)
        if (next.has(uid)) next.delete(uid)
        else next.add(uid)
        return next
      })

      const askDelete = (kind, item) => {
        if (!current() || locked) return
        const chosen = kind === 'complete' ? [item] : kind === 'selected' ? items.filter((i) => sel.has(i.uid)) : doneList
        if (!chosen.length) {
          setMsg({ tone: 'info', text: kind === 'selected' ? '先在左边勾几条要删的' : '还没有「已完成」的条目' })
          return
        }
        if (!chosen.every(hasVersion)) return setMsg({ tone: 'bad', text: versionNotice })
        if (chosen.length > 100) return setMsg({ tone: 'info', text: '一次最多删除 100 条，请分批选择。' })
        const versions = Object.fromEntries(chosen.map((i) => [i.uid, i.etag]))
        setConfirm({ kind, chosen, versions, checked: false })
        setMsg(null)
      }

      const doDelete = async () => {
        if (!current() || !manage || preview || !confirm?.checked || busy !== '') return
        const uids = confirm.chosen.map((i) => i.uid)
        setBusy('del')
        try {
          const r = await jpost('/delete', { uids, versions: confirm.versions, confirmed: true })
          if (!current()) return
          setMsg(deleteReceipt(r))
          await load()
        } catch (err) {
          if (!current()) return
          setConfirm(null)
          setMsg({ tone: 'bad', text: `${err.detail || err.message}。请先刷新清单核对删除结果。` })
        } finally {
          if (current()) setBusy('')
        }
      }

      const row = (item) => {
        const state = item.state ?? (item.done ? 'done' : 'todo')
        const isRepeat = Boolean(item.repeat)
        // 算不准具体实例时，禁用会改动事件内容的操作。
        // 「删除」不依赖实例计算，保留可用（勾选后走底部「删除选中」）。
        const unsupported = item.unsupported === true
        const reason = item.unsupportedReason ? String(item.unsupportedReason) : ''
        const unsupportedTip = `这条重复规则暂时算不准，只能查看或删除${reason ? `（${reason}）` : ''}`
        // disabled 的按钮在浏览器里不派发点击事件；外面这层接住点击，给提示而不是静默
        const lockNotice = () => setMsg({
          tone: 'info',
          text: `这条重复规则暂时算不准，只能查看或删除：跳过 / 完成 / 恢复都要先算出「是哪一次」，`
            + `这条规则暂时算不出来。${reason ? `原因：${reason}` : ''}`,
        })
        const actionButton = (action, label, title, danger = false) => h('button', {
          'data-ir-btn': '',
          'data-danger': danger ? '' : undefined,
          type: 'button',
          title: unsupported ? unsupportedTip : title,
          'aria-label': unsupported ? unsupportedTip : title,
          disabled: locked || unsupported,
          onClick: unsupported ? lockNotice : () => changeItem(item, action),
        }, label)
        const completeButton = deleteOnDone
          ? actionButton('complete', isRepeat ? '删除整组' : '完成并删除',
            isRepeat ? '确认后删除整组提醒，包括以后的每一次' : '确认后从 iCloud 日历删除这条提醒', true)
          : actionButton('complete', isRepeat ? '完成整组' : '✓',
            isRepeat ? '停止整组提醒并保留记录' : '标记完成并保留记录')
        const actions = item.done
          ? actionButton(isRepeat ? 'reset' : 'complete', isRepeat ? '恢复' : '↩',
            isRepeat ? '恢复整组提醒并撤销已记录的跳过' : '取消完成，恢复提醒')
          : !isRepeat ? completeButton
            : h('div', { 'data-ir-actions': '' },
              state === 'skipped' ? actionButton('reset', '撤销跳过', '撤销整组中本机记录的跳过，保留预设假日') : null,
              item.past ? null : actionButton('skip', state === 'skipped' ? '再跳一次' : '跳过', '仅跳过所示的下一次提醒'),
              completeButton)
        return h('div', {
          key: item.uid,
          'data-ir-item': '',
          'data-done': item.done ? '' : undefined,
          'data-past': item.past && !item.done ? '' : undefined,
          'data-unsupported': unsupported ? '' : undefined,
        },
        h('input', {
          type: 'checkbox',
          checked: sel.has(item.uid),
          disabled: locked || undefined,
          onChange: () => toggleSel(item.uid),
          title: '选中以便删除',
        }),
        h('div', { 'data-ir-item-t': '' },
          h('div', null, item.title),
          item.location ? h('div', { 'data-ir-when': '' }, item.location) : null,
          h('div', { 'data-ir-when': '' },
            `${item.whenLocal}${item.repeatText ? ` · ${item.repeatText}` : ''}`
            + `${state === 'skipped' ? (item.skippedAt ? ` · 已跳过 ${item.skippedAt}` : ' · 已跳过这次') : ''}`
            + `${item.done ? ' · 已完成' : item.past && !item.done ? ' · 已过期' : ''}`),
          unsupported
            ? h('div', { 'data-ir-unsupported': '' }, '这条重复规则暂时算不准，只能查看或删除')
            : null),
        unsupported
          ? h('span', { 'data-ir-locked': '', title: unsupportedTip, onClick: lockNotice }, actions)
          : actions)
      }

      const section = (title, list) => list.length
        ? [h('div', { 'data-ir-sec-t': '', key: `s-${title}` }, `${title}（${list.length}）`), ...list.map(row)]
        : []

      return h('div', null,
        h('div', { 'data-ir-backdrop': '', onClick: () => setPanelOpen(false) }),
        h('div', { 'data-ir-panel': '' },
          h('div', { 'data-ir-panel-h': '' },
            h('span', null, LABEL + (source ? ' · ' + source : '')
              + (manage && data.calendar && data.calendar !== LABEL ? ' · ' + data.calendar : '')),
            h('button', { 'data-ir-btn': '', onClick: () => setPanelOpen(false) }, '关闭')),

          manage && canPreview ? h('div', { 'data-ir-views': '', role: 'group', 'aria-label': '清单视图' },
            h('button', { type: 'button', 'aria-pressed': !preview, disabled: busy !== '',
              onClick: () => switchView(false) }, '管理提醒'),
            h('button', { type: 'button', 'aria-pressed': preview, disabled: busy !== '',
              onClick: () => switchView(true) }, '未来 7 天')) : null,
          h('div', { 'data-ir-panel-b': '', key: preview ? 'week' : 'manage' },
            busy === 'load'
              ? h('div', { 'data-ir-note': '' }, '读取中…')
              : !data
                ? h('div', { 'data-ir-note': '' }, '还没读到数据')
                : data.provider === null ? h('div', { 'data-ir-note': '' }, '请在「设置 → DSH 提醒」中选择应用并保存。')
                : data.ok === false
                  ? h('div', { 'data-ir-msg': '', 'data-bad': '' }, data.reason || '读不到')
                  : ding ? h('div', { 'data-ir-ding-list': '' },
                    h('div', { 'data-ir-sec-t': '' }, '未来 7 天 · 北京时间'),
                    h('div', { 'data-ir-note': '', role: 'status' }, '从钉钉读取于 ' + data.readAt + ' · 默认日历，含其他来源。'),
                    (canPreview ? data.week.items : items).length > 0 ? h('details', { 'data-ir-note': '' },
                      h('summary', { style: { cursor: 'pointer' } }, '手机还没显示？'),
                      h('div', null, '下方已有的日程不要重复新增。「刷新」只更新这里的列表。请在手机日历勾选同一账户并刷新，iPhone 可在底部「日历」列表下拉。'),
                      h('div', null, '更多步骤见「设置 → DSH 提醒 → 连接与手机同步教程」。修改日程请在钉钉中操作。')) : null,
                    canPreview ? weekPreview(data.week, true)
                      : items.length ? items.map((item, index) => h('div', { 'data-ir-card': '', key: index },
                        h('strong', null, item.title), h('div', { 'data-ir-note': '' }, item.whenLocal),
                        item.location ? h('div', { 'data-ir-note': '' }, item.location) : null))
                        : h('div', { 'data-ir-note': '' }, '未来 7 天没有可预览的日程。'))
                  : !manage ? h('div', { 'data-ir-note': '' }, '请在「设置 → DSH 提醒」中选择应用并保存。')
                  : preview ? weekPreview(data.week)
                    : data.exists === false
                      ? h('div', { 'data-ir-note': '' }, `账号里还没有「${data.calendar}」日历。写第一条提醒时会自动建。`)
                      : items.length === 0
                        ? h('div', { 'data-ir-note': '' }, '还没有任何提醒。在对话里说「明天九点提醒我交房租」就会有。')
                        : h('div', null,
                          ...section('待办', todo),
                          ...section('已过期', pastList),
                          ...section('已完成', doneList))),

          msg ? h('div', {
            role: 'status',
            'data-ir-msg': '',
            'data-good': msg.tone === 'good' ? '' : undefined,
            'data-bad': msg.tone === 'bad' ? '' : undefined,
            'data-info': msg.tone === 'info' ? '' : undefined,
          }, msg.text) : null,

          manage && !preview && confirm ? h('div', { 'data-ir-confirm': '', role: 'group', 'aria-label': '确认删除提醒' },
            h('div', null,
              `将删除 ${confirm.chosen.length} 条`,
              confirm.kind === 'done' ? '已完成的提醒' : '提醒',
              `，从 iCloud 日历「${data.calendar}」删除后无法撤销。`,
              confirm.chosen.some((i) => i.repeat) ? '重复提醒将整组删除，包括以后的每一次。' : ''),
            h('div', { 'data-ir-confirm-items': '' },
              ...confirm.chosen.map((i) => h('div', { key: i.uid },
                `${i.whenLocal} · ${i.title}${i.repeat ? '（整组）' : ''}`))),
            h('label', null,
              h('input', {
                type: 'checkbox',
                checked: confirm.checked,
                disabled: busy !== '',
                onChange: (e) => setConfirm({ ...confirm, checked: e.target.checked }),
              }),
              '我确认要删除'),
            h('div', { 'data-ir-row': '' },
              h('button', {
                'data-ir-btn': '', 'data-primary': '', 'data-danger': '',
                disabled: !confirm.checked || busy !== '',
                onClick: doDelete,
              }, busy === 'del' ? '删除中…' : '确认删除'),
              h('button', { 'data-ir-btn': '', disabled: busy !== '', onClick: () => setConfirm(null) }, '取消'))) : null,

          h('div', { 'data-ir-panel-f': '' },
            h('button', { 'data-ir-btn': '', disabled: busy !== '', onClick: load }, '刷新'),
            !manage ? null : preview ? h('span', { 'data-ir-note': '' }, '如需修改，请切换到「管理提醒」。') : h('button', {
              'data-ir-btn': '', disabled: locked || !sel.size,
              onClick: () => askDelete('selected'),
            }, `删除选中${sel.size ? `（${sel.size}）` : ''}`),
            !manage || preview ? null : h('button', {
              'data-ir-btn': '', disabled: locked || !doneList.length,
              onClick: () => askDelete('done'),
            }, `一键删除已完成${doneList.length ? `（${doneList.length}）` : ''}`))),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'dsh-icloud-remind')
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'dsh-icloud-remind: 设置页样式')

        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        // 每个槽位单独 try：某个槽位版本不兼容时，别把设置页一起拖死
        const trySlot = (name, spec, component) => {
          try {
            slots.inject(name, () => slots.register(spec, component))
          } catch (error) {
            // eslint-disable-next-line no-console
            console.warn(`[dsh-icloud-remind] 注册 ${name} 失败（其余功能不受影响）：`, error)
          }
        }

        trySlot('settings.section',
          { name: 'settings.section', id: 'icloud-remind', order: 26, label: LABEL },
          () => h(Panel))

        // 侧边栏入口（照手机连接按钮的槽位）+ 弹层
        trySlot('sidebar.footer.action',
          { name: 'sidebar.footer.action', id: 'icloud-remind-open', order: 78, label: LABEL },
          (props) => h(SidebarButton, props))
        trySlot('shell.overlay',
          { name: 'shell.overlay', id: 'icloud-remind-panel', order: 120 },
          () => h(RemindPanel))
      },
    }
  },
})
