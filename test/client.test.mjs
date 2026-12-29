/**
 * 客户端 bundle 的契约测试（不需要浏览器）
 * ============================================================================
 * client.js 是"自注册脚本"，正常运行在浏览器里。这里用最小的 window/document/React 桩
 * 把它跑起来，验证：
 *   · 它能被 __ModuleLoader__ 正确加载，id 对
 *   · 三个槽位都注册了（设置页 / 侧栏按钮 / 弹层）——某个槽位被改坏会立刻红
 *   · 设置页能渲染出关键区块（不炸）
 *   · 侧栏按钮在 wide / 窄 两种形态下尺寸不同、文案只在 wide 出现
 * 这不能替代真浏览器验收，但能挡住"改一刀客户端就白屏"这类事故。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function makeReact() {
  const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  return {
    createElement,
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useCallback: (fn) => fn,
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    Fragment: 'Fragment',
  }
}

/** 收集渲染树里的所有文本 */
function collectText(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { node.forEach((child) => collectText(child, out)); return out }
  if (typeof node === 'object') {
    if (node.children) collectText(node.children, out)
    // 有些文本在 props 里（placeholder/title）
    for (const value of Object.values(node.props ?? {})) {
      if (typeof value === 'string' && value.length <= 120) out.push(value)
    }
  }
  return out
}

// 只取可见文字，排除密码框内部的 value 和 SVG 属性。
function visibleText(node) {
  if (Array.isArray(node)) return node.map(visibleText).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  return node?.children ? visibleText(node.children) : ''
}

/**
 * 把函数组件"渲染"成元素树。
 * 我们的 React 桩只负责 createElement，不会自动执行函数组件，
 * 所以这里手动调用：遇到 typeof type === 'function' 就执行它。
 */
function resolve(node) {
  if (node === null || node === undefined || node === false) return node
  if (Array.isArray(node)) return node.map(resolve)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') return resolve(node.type(node.props ?? {}))
  if (Array.isArray(node.children) && node.children.length) {
    return { ...node, children: node.children.map(resolve) }
  }
  return node
}

/** 执行客户端 bundle，返回它的模块定义 */
function loadClientBundle(options = {}) {
  const React = options.React ?? makeReact()
  const captured = []
  const windowStub = { __ModuleLoader__: { load: (def) => captured.push(def) } }
  const styleEl = { setAttribute() {}, remove() {}, textContent: '' }
  const documentStub = {
    createElement: () => styleEl,
    head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {} },
  }
  // 客户端里所有请求都走全局 fetch；测试里注入假的，绝不访问网络
  const fetchImpl = options.fetchImpl ?? (async () => ({ ok: false, status: 404, json: async () => ({}) }))
  // eslint-disable-next-line no-new-func
  const run = new Function('window', 'document', 'navigator', 'fetch', source)
  run(windowStub, documentStub, { clipboard: { writeText: async () => {} } }, fetchImpl)
  assert.equal(captured.length, 1, '应当自注册一次')
  const def = captured[0]
  const runtime = def.factory((name) => {
    if (name === 'react') return React
    throw new Error(`客户端不该 require(${name})`)
  })
  return { def, runtime, React, styleEl }
}

test('客户端 bundle：id 正确、导出 inject/apply', () => {
  const { def, runtime } = loadClientBundle()
  assert.equal(def.id, 'dsh-icloud-remind')
  assert.deepEqual(runtime.inject, ['slots'])
  assert.equal(typeof runtime.apply, 'function')
})

test('客户端 bundle：三个槽位都注册（设置页 / 侧栏按钮 / 弹层）', () => {
  const { runtime, React } = loadClientBundle()
  const registered = []
  const slots = {
    inject(name, factory) { factory() },
    register(spec, component) {
      registered.push({ ...spec, component })
      return () => {}
    },
  }
  const ctx = { get: () => slots, effect: (fn) => fn() }
  runtime.apply(ctx)
  const names = registered.map((r) => r.name).sort()
  assert.deepEqual(names, ['settings.section', 'shell.overlay', 'sidebar.footer.action'])
  for (const entry of registered) {
    assert.ok(entry.id)
    assert.ok(Number.isFinite(entry.order))
    assert.equal(typeof entry.component, 'function')
  }
  const settings = registered.find((entry) => entry.name === 'settings.section')
  assert.equal(typeof settings.label === 'function' ? settings.label() : settings.label, 'DSH 提醒')
})

test('客户端 bundle：设置页能渲染出关键区块（不炸）', () => {
  const { runtime } = loadClientBundle()
  let panel = null
  const slots = {
    inject(_name, factory) { factory() },
    register(spec, component) {
      if (spec.name === 'settings.section') panel = component
      return () => {}
    },
  }
  runtime.apply({ get: () => slots, effect: (fn) => fn() })
  assert.ok(panel, '应当注册了设置页组件')
  // 组件是 () => h(Panel)，真正执行一次拿到渲染树
  const text = collectText(resolve(panel())).join(' | ')
  for (const keyword of ['接收提醒的应用', '钉钉', 'iCloud', '诊断与日志']) {
    assert.ok(text.includes(keyword), `设置页应包含「${keyword}」`)
  }
})

test('侧栏按钮：wide 有文字、窄态没有；尺寸由 CSS 控制且带自适应', () => {
  const { runtime, styleEl } = loadClientBundle()
  let sidebar = null
  const slots = {
    inject(_name, factory) { factory() },
    register(spec, component) {
      if (spec.name === 'sidebar.footer.action') sidebar = component
      return () => {}
    },
  }
  runtime.apply({ get: () => slots, effect: (fn) => fn() })
  assert.ok(sidebar, '应当注册了侧栏按钮')
  const css = styleEl.textContent

  const wideNode = resolve(sidebar({ wide: true }))
  const narrowNode = resolve(sidebar({ wide: false }))
  const wideText = visibleText(wideNode)
  assert.equal(wideText, 'DSH 提醒')
  const narrowKids = narrowNode.children.filter(Boolean)
  const wideKids = wideNode.children.filter(Boolean)
  assert.equal(narrowKids.length, 1, '收起时应该只有图标')
  assert.equal(narrowKids[0].type, 'svg')
  assert.equal(wideKids.length, 2, '展开时是图标 + 文字')

  // 尺寸在 CSS 里，按 whaleness 规格（42 高 / 收起 36）并带窗口矮时的兜底
  assert.equal(wideNode.props['data-wide'], 'true')
  assert.equal(narrowNode.props['data-wide'], 'false')
  assert.match(css, /\[data-ir-side\][\s\S]*height:42px/)
  assert.match(css, /\[data-ir-side\]\[data-wide="false"\][\s\S]*width:36px/)
  assert.match(css, /@media \(max-height: 640px\)/)
})

test('侧栏按钮：点击能打开/关闭面板（状态存在模块里）', () => {
  const { runtime } = loadClientBundle()
  let sidebar = null
  const slots = {
    inject(_name, factory) { factory() },
    register(spec, component) {
      if (spec.name === 'sidebar.footer.action') sidebar = component
      return () => {}
    },
  }
  runtime.apply({ get: () => slots, effect: (fn) => fn() })
  const before = resolve(sidebar({ wide: true }))
  assert.equal(before.props['aria-pressed'], 'false')
  before.props.onClick() // 打开
  const after = resolve(sidebar({ wide: true }))
  assert.equal(after.props['aria-pressed'], 'true')
  after.props.onClick() // 关掉
  assert.equal(resolve(sidebar({ wide: true })).props['aria-pressed'], 'false')
})

/* ───────────── 有状态渲染：测「点按钮之后文案变没变」 ───────────── */

/**
 * 有状态的迷你 React：useState 真的存值、useEffect 按 deps 决定重跑、
 * 渲染后跑 effect；setState 不自动重渲染 —— 测试里手动再 render() 一次即可。
 * 状态按「组件函数」分开存，所以 SidebarButton / Panel / RemindPanel 互不串号。
 */
function makeInteractiveReact() {
  const byComponent = new Map()
  let current = null
  let stamp = 0
  let pendingEffects = []

  const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })

  const ctxOf = () => {
    if (!byComponent.has(current)) byComponent.set(current, { state: [], effects: [], hook: 0, stamp: -1 })
    const ctx = byComponent.get(current)
    if (ctx.stamp !== stamp) {
      ctx.stamp = stamp
      ctx.hook = 0
    }
    return ctx
  }
  const depsEqual = (a, b) => {
    if (a === b) return true
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((value, i) => Object.is(value, b[i]))
  }

  const React = {
    createElement,
    Fragment: 'Fragment',
    useState(initial) {
      const ctx = ctxOf()
      const i = ctx.hook++
      if (!(i in ctx.state)) ctx.state[i] = typeof initial === 'function' ? initial() : initial
      return [ctx.state[i], (value) => {
        ctx.state[i] = typeof value === 'function' ? value(ctx.state[i]) : value
      }]
    },
    useEffect(fn, deps) {
      const ctx = ctxOf()
      const i = ctx.hook++
      const prev = ctx.effects[i]
      const changed = !prev || deps === undefined || !depsEqual(prev.deps, deps)
      ctx.effects[i] = { deps }
      if (changed) pendingEffects.push(fn)
    },
    useLayoutEffect(fn, deps) {
      React.useEffect(fn, deps)
    },
    useCallback: (fn) => fn,
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }

  function resolveWithHooks(node) {
    if (node === null || node === undefined || node === false) return node
    if (Array.isArray(node)) return node.map(resolveWithHooks)
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const previous = current
      current = node.type
      try {
        return resolveWithHooks(node.type(node.props ?? {}))
      } finally {
        current = previous
      }
    }
    return { ...node, children: Array.isArray(node.children) ? node.children.map(resolveWithHooks) : node.children }
  }

  function render(componentFn, props) {
    stamp += 1
    pendingEffects = []
    current = null
    const tree = resolveWithHooks(createElement(componentFn, props ?? {}))
    const effects = pendingEffects
    pendingEffects = []
    for (const fn of effects) fn()
    return tree
  }

  return { React, render }
}

/** 让 fetch 的 Promise 链跑完（客户端全是 .then / async-await，不需要真等 IO） */
async function settle() {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** 假 fetch：按路径返回固定数据，记录调用，绝不联网 */
function makeFetchStub(routes) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const path = String(url).replace('api/dsh-icloud-remind', '').split('?')[0]
    calls.push({ path, method: init.method ?? 'GET', body: init.body,
      url: String(url), mode: init.mode, credentials: init.credentials })
    let data = routes[path]
    if (typeof data === 'function') data = await data(init)
    if (data === undefined) return { ok: false, status: 404, json: async () => ({ error: `no route ${path}` }) }
    // 已经是一个 Response 形状（测 503/403 这类非 200 时用）就原样返回
    if (typeof data === 'object' && data !== null && typeof data.ok === 'boolean' && typeof data.json === 'function') return data
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(data)) }
  }
  return { fetchImpl, calls }
}

/** 宿主 fail-closed：拿不到 connection.admit 时接口统一 503 auth_unavailable */
function authUnavailableResponse() {
  return {
    ok: false,
    status: 503,
    json: async () => ({ ok: false, error: 'auth_unavailable', hint: '请升级 DSH（需要 connection.admit）' }),
  }
}

/** 拿注册到各槽位的组件 */
function getComponents(runtime) {
  const found = {}
  const slots = {
    inject(_name, factory) { factory() },
    register(spec, component) {
      found[spec.name] = component
      return () => {}
    },
  }
  runtime.apply({ get: () => slots, effect: (fn) => fn() })
  return found
}

function findNode(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findNode(child, predicate)
      if (hit) return hit
    }
    return null
  }
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const hit = findNode(child, predicate)
    if (hit) return hit
  }
  return null
}

/** 同 findNode，但收集所有命中（用来按 uid 找多条清单条目） */
function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findNodes(child, predicate, out)
  return out
}

/** @returns {Promise<void>} 点一个「文字包含 label」的按钮并等它跑完 */
async function clickButton(node, label) {
  const button = findNode(node, (n) => n.type === 'button' && collectText(n.children).join('').includes(label))
  assert.ok(button, `找不到按钮「${label}」`)
  await button.props.onClick()
}

/** 设置页用的接口桩数据 */
function settingsRoutes(overrides = {}) {
  return {
    '/config': {
      apple_id: 'me@example.com',
      calendar: 'DSH 提醒',
      lead_minutes: 10,
      auto_add: true,
      has_password: true,
      presets: [0, 5, 10, 15, 30, 60, 120, 1440],
      configPath: 'C:\\Users\\me\\.dsh\\dsh-icloud-remind\\config.json',
    },
    '/context-plugin': { ok: true, supported: false },
    '/diagnostics': { ok: true, errorCount: 0, threshold: 3, logSize: 0 },
    '/summary': {
      ok: true,
      calendar: 'DSH 提醒',
      exists: true,
      upcoming7d: 2,
      next: [{ whenLocal: '11-14 09:00', title: '开会' }],
    },
    '/workdays': {
      ok: true,
      mode: 'cn',
      count: 0,
      work: [],
      off: [],
      builtin: {
        years: [2026, 2027],
        validFrom: '2026-01-01',
        validThrough: '2027-12-31',
        complete: true,
        gaps: [],
        count: 40,
        workdays: 5,
        daysOff: 35,
      },
    },
    ...overrides,
  }
}

test('设置页：一打开就拉 /summary，「当前状态」卡片真的显示摘要', async () => {
  const { fetchImpl, calls } = makeFetchStub(settingsRoutes())
  const ui = makeInteractiveReact()
  const { runtime } = loadClientBundle({ React: ui.React, fetchImpl })
  const panel = getComponents(runtime)['settings.section']

  ui.render(panel)
  await settle()
  const text = collectText(ui.render(panel)).join(' | ')

  assert.ok(calls.some((call) => call.path === '/summary'), '挂载时应当请求 /summary（否则卡片永远不出现）')
  assert.ok(text.includes('当前状态'), '应当渲染「当前状态」卡片')
  assert.ok(text.includes('未来 7 天 2 条'), '应当显示未来 7 天条数')
  assert.ok(text.includes('下一条：11-14 09:00  开会'), '应当显示下一条提醒')

  // 顺带锁住工作日内置表的新口径（server 现在报覆盖区间，不再报单个年份）
  assert.ok(text.includes('内置 2026-01-01 ~ 2027-12-31'), '工作日说明要读 validFrom/validThrough')
  assert.ok(!text.includes('内置 undefined'), '不能显示 undefined')
})

test('设置页：测试连接成功要区分「已保存」和「未保存（记得点保存）」', async () => {
  const { fetchImpl, calls } = makeFetchStub(settingsRoutes({
    '/test': { ok: true, account: 'me@example.com', calendars: [{ name: 'DSH 提醒', writable: true }] },
  }))
  const ui = makeInteractiveReact()
  const { runtime } = loadClientBundle({ React: ui.React, fetchImpl })
  const panel = getComponents(runtime)['settings.section']

  ui.render(panel)
  await settle()

  // 1) 表单和已保存配置一致 ⇒ 说「已保存」
  let tree = ui.render(panel)
  await clickButton(tree, '测试连接')
  await settle()
  tree = ui.render(panel)
  let text = collectText(tree).join(' | ')
  assert.ok(text.includes('连接成功（已保存）'), `表单没改时应说已保存：${text}`)
  assert.ok(!text.includes('（未保存）'), '没改过就别吓唬用户')

  // 2) 改了邮箱但没点保存 ⇒ 必须说「未保存」，并提醒点保存
  const emailInput = findNode(tree, (node) => node.type === 'input' && node.props.type === 'email')
  assert.ok(emailInput, '应当有邮箱输入框')
  emailInput.props.onChange({ target: { value: 'someone-else@example.com' } })

  tree = ui.render(panel)
  await clickButton(tree, '测试连接')
  await settle()
  tree = ui.render(panel)
  text = collectText(tree).join(' | ')
  assert.ok(text.includes('连接成功（未保存）'), `改了表单还没保存时应说未保存：${text}`)
  assert.ok(text.includes('点「保存」'), '未保存时要点名让用户去点保存')

  // 两次测试都真的打了 /test（带的是表单当前值，不是旧配置）
  const testCalls = calls.filter((call) => call.path === '/test')
  assert.equal(testCalls.length, 2)
  assert.equal(JSON.parse(testCalls[0].body).provider, 'icloud')
  assert.match(String(testCalls[1].body), /someone-else@example\.com/)
})

test('提醒面板：删除确认显示具体条数（不再 undefined）', async () => {
  const { fetchImpl } = makeFetchStub({
    '/items': {
      ok: true,
      calendar: 'DSH 提醒',
      exists: true,
      items: [
        { uid: 'a', etag: '"a1"', title: '已完成的事 A', done: true, past: false, whenLocal: '11-01 09:00' },
        { uid: 'b', etag: '"b1"', title: '已完成的事 B', done: true, past: false, whenLocal: '11-02 09:00' },
        { uid: 'c', title: '待办的事 C', done: false, past: false, whenLocal: '11-03 09:00' },
      ],
    },
  })
  const ui = makeInteractiveReact()
  const { runtime } = loadClientBundle({ React: ui.React, fetchImpl })
  const components = getComponents(runtime)

  // 先点侧栏按钮把面板打开（panelOpen 是模块级状态）
  const sidebarTree = ui.render(components['sidebar.footer.action'], { wide: true })
  findNode(sidebarTree, (node) => node.type === 'button' && node.props['aria-label'] === 'DSH 提醒清单')
    .props.onClick()
  ui.render(components['shell.overlay'])
  await settle()
  const tree = ui.render(components['shell.overlay'])

  await clickButton(tree, '一键删除已完成')
  const confirmTree = ui.render(components['shell.overlay'])
  const confirmText = collectText(confirmTree).join(' | ')
  assert.match(confirmText, /将删除 2 条/, `确认文案应当带具体条数：${confirmText}`)
  assert.ok(!confirmText.includes('undefined'), '计数不能显示 undefined')
})

test('设置页底部显示版本号与内置表覆盖范围（且版本与 package.json 同步）', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(source.includes(`const VERSION = '${pkg.version}'`), 'client.js 的 VERSION 必须与 package.json 一致')

  const { runtime } = loadClientBundle()
  let panel = null
  const slots = {
    inject(_name, factory) { factory() },
    register(spec, component) { if (spec.name === 'settings.section') panel = component; return () => {} },
  }
  runtime.apply({ get: () => slots, effect: (fn) => fn() })
  const text = collectText(resolve(panel())).join(' ')
  assert.ok(text.includes(`版本 ${pkg.version}`), `设置页底部应显示版本 ${pkg.version}`)
  const loaded = await renderSettingsWith(settingsRoutes())
  assert.ok(collectText(loaded.tree).join('').includes('内置节假日表覆盖到'), 'iCloud 应显示内置表覆盖范围')
})

test('旧配置保留原有存储方式，手动勾选保护后给出兼容性提示', async () => {
  const routes = settingsRoutes()
  routes['/config'].can_protect_password = true
  const { fetchImpl } = makeFetchStub(routes)
  const ui = makeInteractiveReact()
  const { runtime } = loadClientBundle({ React: ui.React, fetchImpl })
  const panel = getComponents(runtime)['settings.section']
  ui.render(panel)
  await settle()
  const label = findNode(ui.render(panel), n => n.type === 'label' && collectText(n).join('').includes('DPAPI'))
  const toggle = findNode(label, n => n.type === 'input')
  assert.equal(toggle.props.checked, false)
  toggle.props.onChange({ target: { checked: true } })
  assert.match(collectText(ui.render(panel)).join(''), /旧版插件和共用配置的旧脚本将无法读取此密码/)
})

test('设置页说明暂停只影响新增，且不承诺自动处理材料或手机一定响铃', async () => {
  const renderSettings = async (autoAdd) => {
    const routes = settingsRoutes()
    routes['/config'] = { ...routes['/config'], auto_add: autoAdd }
    const { fetchImpl } = makeFetchStub(routes)
    const ui = makeInteractiveReact()
    const { runtime } = loadClientBundle({ React: ui.React, fetchImpl })
    const panel = getComponents(runtime)['settings.section']
    ui.render(panel)
    await settle()
    return collectText(ui.render(panel)).join(' | ')
  }

  const onText = await renderSettings(true)
  assert.match(onText, /允许新增提醒/)
  assert.match(onText, /本人待办/)
  assert.match(onText, /引用、示例和附件里的安排不会自动写入/)
  assert.match(onText, /通知和声音取决于手机/)
  assert.match(onText, /明文保存在本机/)
  assert.doesNotMatch(onText, /永远会响|不发往任何服务器|发现时间点就自动/)

  const offText = await renderSettings(false)
  assert.match(offText, /暂停新增提醒/)
  assert.match(offText, /已有提醒仍可完成、跳过、恢复或删除/)
  assert.doesNotMatch(offText, /不会动你的日历/)
})

test('提醒面板：完成/恢复/跳过失败要显示原因，且不被自动刷新吞掉', async () => {
  const items = [
    { uid: 'one', etag: '"one1"', title: '一次性待办', done: false, past: false, whenLocal: '11-03 09:00' },
    { uid: 'rep', etag: '"rep1"', title: '每周重复', done: false, past: false, repeat: true, state: 'todo', whenLocal: '11-04 09:00', whenIso: '2027-11-04T01:00:00.000Z' },
    { uid: 'done', etag: '"done1"', title: '已完成的系列', done: true, past: false, repeat: true, state: 'done', whenLocal: '11-05 09:00' },
  ]
  let itemsCalls = 0
  const { fetchImpl } = makeFetchStub({
    '/items': () => {
      itemsCalls += 1
      return { ok: true, calendar: 'DSH 提醒', exists: true, items }
    },
    '/complete': { ok: false, reason: '这条在日历里找不到了（可能刚被删）' },
    '/skip': { ok: false, reason: '远端暂时不可用（503），这次没跳过' },
    '/reset': { ok: false, reason: '恢复失败：远端拒绝了这次修改' },
  })
  const ui = makeInteractiveReact()
  const { runtime } = loadClientBundle({ React: ui.React, fetchImpl })
  const components = getComponents(runtime)

  // 打开面板
  const sidebarTree = ui.render(components['sidebar.footer.action'], { wide: true })
  findNode(sidebarTree, (node) => node.type === 'button' && node.props['aria-label'] === 'DSH 提醒清单')
    .props.onClick()
  ui.render(components['shell.overlay'])
  await settle()
  const callsAfterLoad = itemsCalls
  let tree = ui.render(components['shell.overlay'])

  // 跳过失败：显示 reason，且不自动刷新
  await clickButton(tree, '跳过')
  tree = ui.render(components['shell.overlay'])
  let text = collectText(tree).join(' | ')
  assert.ok(text.includes('远端暂时不可用（503），这次没跳过'), `跳过失败要显示原因：${text}`)
  assert.equal(itemsCalls, callsAfterLoad, '失败后不该自动刷新（会把提示和条目状态一起刷没）')

  // 完成失败：同样显示 reason
  await clickButton(tree, '✓')
  tree = ui.render(components['shell.overlay'])
  text = collectText(tree).join(' | ')
  assert.ok(text.includes('这条在日历里找不到了'), `完成失败要显示原因：${text}`)

  // 恢复失败：同样显示 reason
  await clickButton(tree, '恢复')
  tree = ui.render(components['shell.overlay'])
  text = collectText(tree).join(' | ')
  assert.ok(text.includes('恢复失败：远端拒绝了这次修改'), `恢复失败要显示原因：${text}`)

  assert.equal(itemsCalls, callsAfterLoad, '三次失败都不该刷新列表，条目留着可重试')
  // 条目仍在（没被刷掉），用户可以直接再点一次
  assert.ok(text.includes('一次性待办') && text.includes('每周重复'), '失败后条目要保留可重试')
})

test('设置页：宿主 fail-closed（503 auth_unavailable）时显示明确文案并禁用保存', async () => {
  // 2026-11-14 H2：拿不到 connection.admit 时本机接口一律 503；
  // 这时不能显示 "HTTP 503" 或空白，要说清是 DSH 版本不支持安全会话。
  const routes = {}
  for (const path of ['/config', '/context-plugin', '/summary', '/diagnostics', '/workdays']) {
    routes[path] = authUnavailableResponse()
  }
  const { fetchImpl } = makeFetchStub(routes)
  const ui = makeInteractiveReact()
  const { runtime } = loadClientBundle({ React: ui.React, fetchImpl })
  const panel = getComponents(runtime)['settings.section']

  ui.render(panel)
  await settle()
  const tree = ui.render(panel)
  const text = collectText(tree).join(' | ')

  assert.ok(text.includes('当前 DSH 版本不支持安全会话'), `应当显示明确文案：${text}`)
  assert.ok(text.includes('设置页已禁用'), '要说明设置页已被禁用')
  assert.ok(text.includes('请升级 DSH'), '要给出升级建议')
  assert.ok(!text.includes('HTTP 503'), '不能退回通用 HTTP 错误')

  const saveButton = findNode(tree, (n) => n.type === 'button' && collectText(n.children).join('') === '保存')
  assert.ok(saveButton, '应当渲染保存按钮')
  assert.equal(saveButton.props.disabled, true, '接口不可用时保存按钮要禁用')
  const testButton = findNode(tree, (n) => n.type === 'button' && collectText(n.children).join('') === '测试连接')
  assert.equal(testButton.props.disabled, true, '接口不可用时测试按钮也要禁用')
})

test('侧栏清单：宿主 fail-closed（503）时显示明确文案，而不是空列表', async () => {
  const { fetchImpl } = makeFetchStub({ '/items': authUnavailableResponse() })
  const ui = makeInteractiveReact()
  const { runtime } = loadClientBundle({ React: ui.React, fetchImpl })
  const components = getComponents(runtime)

  const sidebarTree = ui.render(components['sidebar.footer.action'], { wide: true })
  findNode(sidebarTree, (node) => node.type === 'button' && node.props['aria-label'] === 'DSH 提醒清单')
    .props.onClick()
  ui.render(components['shell.overlay'])
  await settle()
  const text = collectText(ui.render(components['shell.overlay'])).join(' | ')

  assert.ok(text.includes('当前 DSH 版本不支持安全会话'), `侧栏要显示明确文案：${text}`)
  assert.ok(!text.includes('还没有任何提醒'), '不能显示成"没有提醒"')
  assert.ok(!text.includes('还没读到数据'), '不能显示成"没读到数据"')
})

test('提醒面板：超出支持子集的重复规则禁用实例操作，但保留删除', async () => {
  // 2026-11-14 契约：GET /items 的 item 可能带 unsupported + unsupportedReason
  // （如 BYDAY=1MO、YEARLY 等无法安全展开的规则）。插件算不准实例时，
  // 「跳过 / 完成 / 恢复」会写出从未出现过的 EXDATE → 必须禁用；
  // 「删除」不依赖实例计算 → 保留可用。普通条目行为不变。
  const items = [
    {
      uid: 'bad-todo', etag: '"bad1"', title: '每月第一个周一', done: false, past: false, repeat: true,
      state: 'todo', whenLocal: '12-01 09:00', repeatText: '每月第一个周一',
      unsupported: true, unsupportedReason: 'BYDAY=1MO 暂不支持',
    },
    {
      uid: 'bad-done', title: '每年一次', done: true, past: false, repeat: true,
      state: 'done', whenLocal: '12-25 09:00', unsupported: true,
    },
    {
      uid: 'bad-skipped', title: '每季度最后一个周五', done: false, past: false, repeat: true,
      state: 'skipped', whenLocal: '12-31 09:00', unsupported: true,
    },
    { uid: 'good', etag: '"good1"', title: '每周重复', done: false, past: false, repeat: true, state: 'todo', whenLocal: '11-04 09:00', whenIso: '2027-11-04T01:00:00.000Z' },
  ]
  const { fetchImpl, calls } = makeFetchStub({
    '/items': { ok: true, calendar: 'DSH 提醒', exists: true, items },
    '/skip': { ok: true, skipped: '11-04' },
    '/complete': { ok: true },
    '/reset': { ok: true },
    '/delete': { ok: true, deleted: 1 },
  })
  const ui = makeInteractiveReact()
  const { runtime } = loadClientBundle({ React: ui.React, fetchImpl })
  const components = getComponents(runtime)

  // 打开面板
  const sidebarTree = ui.render(components['sidebar.footer.action'], { wide: true })
  findNode(sidebarTree, (node) => node.type === 'button' && node.props['aria-label'] === 'DSH 提醒清单')
    .props.onClick()
  ui.render(components['shell.overlay'])
  await settle()
  let tree = ui.render(components['shell.overlay'])

  const panelRows = (root) => findNodes(root, (node) => node.props && node.props['data-ir-item'] !== undefined)
  const rowOf = (root, uid) => panelRows(root).find((row) => row.props.key === uid)
  const actionOf = (root, uid) => findNode(rowOf(root, uid), (node) => node.type === 'button')
  const writeCalls = () => calls.filter((call) => ['/skip', '/complete', '/reset'].includes(call.path))

  // 1) 待办态：跳过 disabled + title 说明，条目里能看到「只能查看或删除」
  const todoBtn = actionOf(tree, 'bad-todo')
  assert.equal(todoBtn.props.disabled, true, 'unsupported 条目要禁用「跳过」')
  assert.ok(String(todoBtn.props.title).includes('这条重复规则暂时算不准'),
    `disabled 按钮的 title 要说明原因：${todoBtn.props.title}`)
  assert.ok(String(todoBtn.props.title).includes('BYDAY=1MO 暂不支持'), 'title 要带上服务端给的理由')
  const hint = findNode(rowOf(tree, 'bad-todo'), (node) => node.props && node.props['data-ir-unsupported'] !== undefined)
  assert.ok(hint, 'unsupported 条目要显示提示')
  assert.equal(collectText(hint.children).join(''), '这条重复规则暂时算不准，只能查看或删除')

  // 2) 已完成 / 已跳过态：恢复、完成同样 disabled
  assert.equal(actionOf(tree, 'bad-done').props.disabled, true, 'unsupported 条目要禁用「恢复」')
  assert.equal(actionOf(tree, 'bad-skipped').props.disabled, true, 'unsupported 条目要禁用「完成」')

  // 3) 点禁用按钮不静默：外层提示层接住点击，给一句解释；且不发任何写请求
  const lock = findNode(rowOf(tree, 'bad-todo'), (node) => node.props && node.props['data-ir-locked'] !== undefined)
  assert.ok(lock, '禁用按钮外面应有接住点击的提示层')
  lock.props.onClick()
  tree = ui.render(components['shell.overlay'])
  assert.ok(collectText(tree).join(' | ').includes('暂时算不出来'), '点了要看到提示，不能静默')
  assert.equal(writeCalls().length, 0, '禁用的操作一个都不该发请求')

  // 4) 普通条目不受影响：跳过按钮可点、照常发请求，且没有提示层
  const goodBtn = actionOf(tree, 'good')
  assert.equal(goodBtn.props.disabled, false, '普通条目不能被误禁用')
  assert.equal(collectText(goodBtn.children).join(''), '跳过')
  assert.equal(findNode(rowOf(tree, 'good'), (node) => node.props && node.props['data-ir-locked'] !== undefined), null)
  await goodBtn.props.onClick()
  await settle()
  assert.equal(calls.filter((call) => call.path === '/skip').length, 1, '普通条目点跳过照常生效')
  tree = ui.render(components['shell.overlay'])

  // 5) 删除保留：勾选 unsupported 条目 → 删除选中 → 确认 → /delete 带上 uid
  const badRow = rowOf(tree, 'bad-todo')
  const checkbox = findNode(badRow, (node) => node.type === 'input' && node.props.type === 'checkbox')
  assert.equal(checkbox.props.disabled, undefined, '删除用的勾选框不能被禁用')
  checkbox.props.onChange()
  tree = ui.render(components['shell.overlay'])
  await clickButton(tree, '删除选中')
  tree = ui.render(components['shell.overlay'])
  const confirmBox = findNode(tree, (node) => node.props && node.props['data-ir-confirm'] !== undefined)
  assert.ok(confirmBox, '应当进入删除确认')
  const confirmCheckbox = findNode(confirmBox, (node) => node.type === 'input' && node.props.type === 'checkbox')
  confirmCheckbox.props.onChange({ target: { checked: true } })
  tree = ui.render(components['shell.overlay'])
  await clickButton(tree, '确认删除')
  const deleteCalls = calls.filter((call) => call.path === '/delete')
  assert.equal(deleteCalls.length, 1, '删除 unsupported 条目的请求应当发出去')
  assert.match(String(deleteCalls[0].body), /bad-todo/, '删除请求里要带 unsupported 条目的 uid')
  assert.equal(writeCalls().length, 1, '删完也不该多出跳过/完成/恢复请求')
})

/** 只给客户端内存数据，通过宿主注入的按钮和面板驱动交互。 */
async function openTestPanel(items, { doneMode = 'silent', week, routes = {} } = {}) {
  const { fetchImpl, calls } = makeFetchStub({
    '/items': { ok: true, calendar: '自用待办', exists: true, doneMode, items, week },
    ...routes,
  })
  const ui = makeInteractiveReact()
  const { runtime } = loadClientBundle({ React: ui.React, fetchImpl })
  const components = getComponents(runtime)
  const render = () => ui.render(components['shell.overlay'])
  const confirm = () => findNode(render(), (n) => n.props?.['data-ir-confirm'] !== undefined)
  const check = () => {
    const box = findNode(confirm(), (n) => n.type === 'input' && n.props.type === 'checkbox')
    assert.ok(box)
    box.props.onChange({ target: { checked: true } })
  }
  const click = (label) => clickButton(render(), label)
  const writes = () => calls.filter((call) => call.method === 'POST')
    .map((call) => ({ path: call.path, body: JSON.parse(call.body) }))
  await clickButton(ui.render(components['sidebar.footer.action'], { wide: true }), '提醒')
  render()
  await settle()
  return { render, click, check, confirm, writes, calls }
}

const sampleItem = {
  uid: 'dsh-a', etag: '"v1"', title: '安排会议', whenLocal: '11-03 09:00',
  whenIso: '2027-11-03T01:00:00.000Z', done: false, past: false,
}

test('清单快速关开时，上次读取的迟到结果不能替换本次钉钉清单', async () => {
  let finish, count = 0
  const old = new Promise(resolve => { finish = resolve })
  const { fetchImpl, calls } = makeFetchStub({
    '/items': () => ++count === 1 ? old : {
      ok: true, provider: 'dingtalk', items: [{ ...sampleItem, title: '新账号日程' }],
    },
  })
  const ui = makeInteractiveReact()
  const { runtime } = loadClientBundle({ React: ui.React, fetchImpl })
  const slots = getComponents(runtime)
  const overlay = () => ui.render(slots['shell.overlay'])
  const toggle = () => ui.render(slots['sidebar.footer.action']).props.onClick()
  toggle()
  overlay()
  toggle()
  toggle() // 两次开合可能由 React 合并为一次渲染
  overlay()
  await settle()
  assert.match(visibleText(overlay()), /新账号日程/)
  finish({ ok: true, provider: 'icloud', items: [sampleItem] })
  await settle()
  assert.match(visibleText(overlay()), /新账号日程/)
  assert.doesNotMatch(visibleText(overlay()), /安排会议|删除选中|iCloud/)
  assert.equal(calls.length, 2)
})

test('保存新来源即关闭旧面板，已确认过的旧删除按钮也不能再提交', async () => {
  const { fetchImpl, calls } = makeFetchStub(settingsRoutes({
    '/items': { ok: true, provider: 'icloud', items: [sampleItem] },
    '/config': init => init.method === 'POST'
      ? { ok: true, config: savedDav } : { ...savedDav, provider: 'icloud' },
  }))
  const ui = makeInteractiveReact()
  const { runtime } = loadClientBundle({ React: ui.React, fetchImpl })
  const slots = getComponents(runtime)
  const settings = () => ui.render(slots['settings.section'])
  const overlay = () => ui.render(slots['shell.overlay'])
  settings()
  ui.render(slots['sidebar.footer.action']).props.onClick()
  overlay()
  await settle()
  findNode(overlay(), n => n.type === 'input').props.onChange()
  await clickButton(overlay(), '删除选中')
  const confirm = findNode(overlay(), n => n.props?.['data-ir-confirm'] !== undefined)
  findNode(confirm, n => n.type === 'input').props.onChange({ target: { checked: true } })
  const old = overlay()
  fieldNode(settings(), 'dingtalk').props.onChange()
  await clickButton(settings(), '保存')
  assert.equal(overlay(), null)
  await clickButton(old, '确认删除')
  assert.deepEqual(calls.filter(c => c.method === 'POST').map(c => c.path), ['/config'])
})

test('更换账号后丢弃旧密码、日历测试结果和迟到的摘要', async () => {
  let finish
  const old = new Promise(resolve => { finish = resolve })
  const { panel, ui } = await renderSettingsWith(settingsRoutes({
    '/summary': () => old,
    '/test': { ok: true, account: '旧账号', calendars: [{ name: '旧日历' }] },
  }))
  const render = () => ui.render(panel)
  const input = type => findNode(render(), n => n.type === 'input' && n.props.type === type).props
  input('password').onChange({ target: { value: 'fixture-apple' } })
  await clickButton(render(), '测试连接')
  assert.match(visibleText(render()), /旧日历/)
  input('email').onChange({ target: { value: 'new@example.invalid' } })
  finish({ ok: true, exists: true, calendar: '旧摘要', next: [{ title: '旧提醒' }] })
  await settle()
  assert.equal(input('password').value, '')
  assert.doesNotMatch(visibleText(render()), /旧账号|旧日历|旧摘要|旧提醒/)
  fieldNode(render(), 'dingtalk').props.onChange()
  const change = (name, value) => fieldNode(render(), name).props.onChange({ target: { value } })
  change('ding-username', 'first')
  change('ding-password', 'fixture-dav')
  change('ding-username', 'second')
  assert.equal(fieldNode(render(), 'ding-password').props.value, '')
})

test('未来 7 天按日分组显示重复实例和同时提醒，切换视图清掉勾选与删除确认，不发请求', async () => {
  const first = {
    day: '2027-01-04', time: '00:30', whenLocal: '2027-01-04 00:30', whenIso: '2027-01-03T16:30:00.000Z',
    title: '核对报告', repeatText: '每天', concurrent: 2,
  }
  const week = {
    timezone: 'Asia/Shanghai', truncated: true, unsupported: 1,
    items: [
      first,
      { ...first, title: '准备会议', time: '00:30:45', whenLocal: '2027-01-04 00:30:45', whenIso: '2027-01-03T16:30:45.000Z', repeatText: null },
      { ...first, day: '2027-01-05', whenLocal: '2027-01-05 00:30', whenIso: '2027-01-04T16:30:00.000Z', concurrent: 1 },
    ],
  }
  const p = await openTestPanel([{ ...sampleItem, repeat: true }], { week })
  const selected = () => findNode(p.render(), (n) => n.type === 'input' && n.props.type === 'checkbox')
  selected().props.onChange()
  await p.click('删除选中')
  p.check()
  assert.ok(p.confirm())
  await p.click('未来 7 天')
  const tree = p.render()
  const preview = findNode(tree, (n) => n.props?.['data-ir-week'] !== undefined)
  assert.ok(preview)
  assert.equal(selected(), null)
  assert.equal(p.confirm(), null)
  assert.equal(findNodes(preview, (n) => n.type === 'button').length, 0)
  const buttons = findNodes(tree, (n) => n.type === 'button').map((n) => collectText(n.children).join(''))
  assert.deepEqual(buttons, ['关闭', '管理提醒', '未来 7 天', '刷新'])
  const groups = findNodes(preview, (n) => n.props?.['data-ir-day'] !== undefined)
  assert.deepEqual(groups.map((n) => n.props['data-ir-day']), ['2027-01-04', '2027-01-05'])
  assert.equal(findNodes(preview, (n) => n.props?.['data-ir-slot'] !== undefined).length, 2)
  const lines = collectText(preview).join(' ')
  assert.match(lines, /1 月 4 日\s+周一/)
  assert.match(lines, /00:30:45 · 准备会议/)
  assert.match(lines, /已显示前 3 次提醒/)
  assert.match(lines, /Asia\/Shanghai/)
  assert.match(lines, /1 条提醒无法展开/)
  assert.equal(lines.match(/同时 2 条/g)?.length, 1)
  assert.equal(lines.match(/核对报告/g)?.length, 2)
  await p.click('管理提醒')
  assert.equal(selected().props.checked, false)
  assert.equal(p.confirm(), null)
  assert.deepEqual(p.calls.map(({ path }) => path), ['/items'])
})

test('旧接口无 week 仍能管理提醒，空周有明确提示并可返回管理', async () => {
  const old = await openTestPanel([sampleItem])
  assert.equal(findNode(old.render(), (n) => n.props?.['data-ir-views'] !== undefined), null)
  assert.match(collectText(old.render()).join(''), /安排会议/)
  const empty = await openTestPanel([], { week: { items: [], truncated: false, unsupported: 0 } })
  await empty.click('未来 7 天')
  assert.match(collectText(empty.render()).join(''), /未来 7 天没有可预览的提醒/)
  await empty.click('管理提醒')
  assert.match(collectText(empty.render()).join(''), /还没有任何提醒/)
  assert.equal(empty.calls.length, 1)
})

test('夏令时回拨后本地时刻相同，实际相隔一小时的提醒在预览中不算同时', async () => {
  const first = { title: '提醒一', whenIso: '2027-11-07T05:15:00.000Z', day: '2027-11-07', time: '01:15', concurrent: 1 }
  const week = { items: [first, { ...first, title: '提醒二', whenIso: '2027-11-07T06:15:00.000Z' }] }
  const p = await openTestPanel([sampleItem], { week })
  await p.click('未来 7 天')
  assert.equal(findNodes(p.render(), (n) => n.props?.['data-ir-slot'] !== undefined).length, 2)
  assert.doesNotMatch(collectText(p.render()).join(''), /同时 2 条/)
})

test('选择完成后删除时，勾选并确认之前绝不发写请求，取消、刷新均使原确认失效', async () => {
  const p = await openTestPanel([sampleItem], {
    doneMode: 'delete', routes: { '/delete': { ok: true, deleted: 1, failed: [] } },
  })
  await p.click('完成并删除')
  assert.ok(p.confirm())
  const text = collectText(p.confirm()).join('')
  assert.match(text, /自用待办/)
  assert.match(text, /安排会议/)
  assert.match(text, /11-03 09:00/)
  assert.match(text, /无法撤销/)
  assert.doesNotMatch(collectText(p.render()).join(''), /保留记录/)
  const confirmBtn = findNode(p.confirm(), (n) => n.type === 'button' && n.children.includes('确认删除'))
  assert.equal(confirmBtn.props.disabled, true)
  await confirmBtn.props.onClick()
  await p.click('取消')
  assert.equal(p.confirm(), null)
  await p.click('完成并删除')
  p.check()
  await p.click('刷新')
  assert.equal(p.confirm(), null)
  assert.deepEqual(p.writes(), [])
  await p.click('完成并删除')
  p.check()
  await p.click('确认删除')
  assert.deepEqual(p.writes(), [{
    path: '/delete', body: { uids: ['dsh-a'], versions: { 'dsh-a': '"v1"' }, confirmed: true },
  }])
  assert.match(collectText(p.render()).join(''), /已删除 1 条/)
})

test('重复提醒可以直接撤销跳过、再次跳过，删除整组需明确确认', async () => {
  const item = { ...sampleItem, repeat: true, state: 'skipped', skippedAt: '10-27 09:00' }
  const p = await openTestPanel([item], {
    doneMode: 'delete',
    routes: { '/reset': { ok: true, cleared: 1 }, '/skip': { ok: true }, '/delete': { ok: true, deleted: 1 } },
  })
  await p.click('撤销跳过')
  assert.deepEqual(p.writes(), [{ path: '/reset', body: { uid: item.uid, etag: item.etag } }])
  await p.click('再跳一次')
  assert.deepEqual(p.writes()[1], { path: '/skip', body: { uid: item.uid, etag: item.etag, whenIso: item.whenIso } })
  await p.click('删除整组')
  assert.match(collectText(p.confirm()).join(''), /整组删除，包括以后的每一次/)
  assert.equal(p.writes().length, 2)
  p.check()
  await p.click('确认删除')
  assert.deepEqual(p.writes()[2], {
    path: '/delete', body: { uids: [item.uid], versions: { [item.uid]: item.etag }, confirmed: true },
  })
})

test('静音完成附上原版本，不会把删除授权传给 /complete', async () => {
  const p = await openTestPanel([sampleItem], { routes: { '/complete': { ok: true, deleted: false } } })
  await p.click('✓')
  assert.equal(p.confirm(), null)
  assert.deepEqual(p.writes(), [{ path: '/complete', body: { uid: sampleItem.uid, etag: sampleItem.etag, done: true } }])
})

test('缺少强 ETag 时不提交完成或批量删除', async () => {
  for (const etag of [undefined, '', 'W/"weak"']) {
    const p = await openTestPanel([{ ...sampleItem, etag }])
    await p.click('✓')
    assert.match(collectText(p.render()).join(''), /缺少可核对的事件版本/)
    const row = findNode(p.render(), (n) => n.props?.['data-ir-item'] !== undefined)
    findNode(row, (n) => n.type === 'input' && n.props.type === 'checkbox').props.onChange()
    await p.click('删除选中')
    assert.equal(p.confirm(), null)
    assert.match(collectText(p.render()).join(''), /缺少可核对的事件版本/)
    assert.deepEqual(p.writes(), [])
  }
})

test('按结构化结果显示批删成功、冲突、缺失和错误数量，纯 412 用提示色', async () => {
  const cases = [
    { deleted: 1, statuses: [412, 412], message: /已删除 1 条。2 条已在别处改过/, tone: 'info' },
    { deleted: 0, statuses: [412], message: /本次没有删除提醒。1 条已在别处改过/, tone: 'info' },
    { deleted: 1, statuses: [404], message: /已删除 1 条。1 条已不在日历中/, tone: 'info' },
    { deleted: 1, statuses: [412, 404, 503], message: /已删除 1 条。1 条已在别处改过.*1 条已不在日历中。1 条删除失败/, tone: 'bad' },
  ]
  for (const { deleted, statuses, message, tone } of cases) {
    const items = Array.from({ length: deleted + statuses.length }, (_, i) =>
      ({ ...sampleItem, uid: 'dsh-' + i, done: true, etag: '"tag-' + i + '"' }))
    const failed = statuses.map((status, i) => ({ status, uid: items[deleted + i].uid }))
    const p = await openTestPanel(items, {
      routes: { '/delete': { ok: false, deleted, failed, reason: '本次一条都没删' } },
    })
    await p.click('一键删除已完成')
    p.check()
    await p.click('确认删除')
    const msg = findNode(p.render(), (n) => n.props?.['data-ir-msg'] !== undefined)
    assert.ok(msg)
    assert.match(collectText(msg).join(''), message)
    assert.equal(msg.props['data-' + tone], '')
    assert.doesNotMatch(collectText(msg).join(''), /本次一条都没删/)
    assert.deepEqual(p.writes()[0].body.versions, Object.fromEntries(items.map((i) => [i.uid, i.etag])))
    assert.equal(p.writes()[0].body.confirmed, true)
  }
})

/* ───────────── 0.2：完成时行为 + 固定时区 ───────────── */

/** 设置页里按 data-ir-field 找控件（新加的字段对旧配置要能显示默认值） */
function fieldNode(tree, field) {
  return findNode(tree, (node) => node.props && node.props['data-ir-field'] === field)
}

async function renderSettingsWith(routes) {
  const { fetchImpl, calls } = makeFetchStub(routes)
  const ui = makeInteractiveReact()
  const { runtime } = loadClientBundle({ React: ui.React, fetchImpl })
  const panel = getComponents(runtime)['settings.section']
  ui.render(panel)
  await settle()
  return { ui, panel, calls, tree: ui.render(panel) }
}

test('DSH 子路径下设置页读写相对文档请求，保存时保留自定义日历名', async () => {
  const routes = settingsRoutes()
  const cfg = { ...routes['/config'], calendar: '工作待办' }
  routes['/config'] = (init) => init.method === 'POST' ? { ok: true, config: cfg } : cfg
  const { tree, calls } = await renderSettingsWith(routes)
  await clickButton(tree, '保存')
  await settle()
  const configPosts = calls.filter((call) => call.path === '/config' && call.method === 'POST')
  assert.equal(configPosts.length, 1)
  assert.equal(JSON.parse(configPosts[0].body).provider, 'icloud')
  assert.equal(JSON.parse(configPosts[0].body).calendar, '工作待办')
  for (const call of calls) {
    const url = new URL(call.url, 'https://desktop.invalid/mount/')
    assert.equal(url.pathname, '/mount/api/dsh-icloud-remind' + call.path)
    assert.equal(call.mode, 'same-origin')
    assert.equal(call.credentials, 'same-origin')
  }
})

test('首次使用须明确选择，改用组织 MCP 只提交地址，保存后清空输入并显示保护状态', async () => {
  const fresh = { provider: null, ding_has_url: false, ding_auto_add: true, can_protect_password: true }
  const active = { ...fresh, provider: 'dingtalk', ding_has_url: true, ding_protected: true }
  const routes = settingsRoutes({
    '/config': init => init.method === 'POST' ? { ok: true, config: active } : fresh,
    '/test': { ok: true, capabilities: { list: true, create: true, location: true, alarm: false } },
  })
  const { ui, panel, calls, tree } = await renderSettingsWith(routes)
  const render = () => ui.render(panel)
  assert.equal(fieldNode(tree, 'dingtalk').props.checked, false)
  assert.equal(fieldNode(tree, 'icloud').props.checked, false)
  assert.match(collectText(tree).join(''), /Android 推荐.*个人或组织/)
  assert.equal(findNode(tree, n => n.type === 'button' && collectText(n).join('') === '保存').props.disabled, true)
  await clickButton(tree, '保存')
  fieldNode(tree, 'dingtalk').props.onChange()
  assert.equal(fieldNode(render(), 'ding-caldav').props.checked, true)
  fieldNode(render(), 'ding-mcp').props.onChange()
  const input = fieldNode(render(), 'ding-url')
  assert.equal(input.props.type, 'password')
  assert.equal(input.props.autoComplete, 'off')
  const guide = collectText(render()).join('')
  assert.match(guide, /账号登录.*该账号还未加入组织/)
  assert.match(guide, /获取 MCP Server 配置/)
  assert.match(guide, /其他地方创建的日程/)
  assert.doesNotMatch(guide, /Apple ID|App 专用密码|静音留记录|工作日怎么算/)
  assert.equal(findNode(render(), n => n.type === 'a').props.href, 'https://aihub.dingtalk.com/')
  await clickButton(render(), '测试连接')
  assert.equal(calls.some(c => c.method === 'POST'), false)
  const url = 'https://calendar.invalid/mcp?key=fixture'
  input.props.onChange({ target: { value: ' ' + url + ' ' } })
  await clickButton(render(), '测试连接')
  assert.equal(fieldNode(render(), 'ding-guide').props['aria-expanded'], false)
  assert.match(collectText(render()).join(''), /连接成功（未保存）.*查询 · 新增 · 地点/)
  assert.doesNotMatch(visibleText(render()), /fixture/)
  await clickButton(render(), '保存')
  assert.equal(fieldNode(render(), 'ding-url').props.value, '')
  assert.match(collectText(render()).join(''), /当前使用 钉钉.*Windows 账户保护/)
  assert.deepEqual(calls.filter(c => c.method === 'POST').map(c => [c.path, JSON.parse(c.body)]), [
    ['/test', { provider: 'dingtalk', ding_url: url, ding_auto_add: true }],
    ['/config', { provider: 'dingtalk', ding_url: url, ding_auto_add: true }],
  ])
  assert.equal(calls.some(c => c.path === '/summary' || c.path === '/items'), false)
})

const savedDav = { provider: 'dingtalk', ding_mode: 'caldav', ding_has_dav: true, ding_auto_add: true, ok: true }
const davPair = { ding_username: 'fixture-calendar-user', ding_password: 'fixture-calendar-password' }

async function dingSettings(cfg, testResult, afterSave = cfg) {
  const { ui, panel, calls } = await renderSettingsWith(settingsRoutes({
    '/config': init => init.method === 'POST' ? { ok: true, config: afterSave } : cfg,
    '/test': testResult,
  }))
  const render = () => ui.render(panel)
  const field = name => fieldNode(render(), name)?.props
  const change = (name, value) => field(name).onChange({ target: { value } })
  const click = text => clickButton(render(), text)
  const posts = () => calls.filter(c => c.method === 'POST').map(c => [c.path, JSON.parse(c.body)])
  return { render, field, change, click, posts, calls }
}

test('个人 CalDAV：首次填两项，教程可随时打开，测试与保存只提交日历配置', async () => {
  const { render, field, change, click, posts, calls } = await dingSettings(
    { provider: null, ding_mode: null, ding_has_dav: false }, { ok: true, writable: null }, savedDav)
  change('dingtalk')
  assert.equal(field('ding-caldav').checked, true)
  assert.equal(field('ding-url'), undefined)
  assert.equal(field('ding-guide')['aria-expanded'], true)
  assert.match(visibleText(render()), /日历设置.*同步至其他日历.*获取 CalDAV 账号.*测试连接.*保存/)
  const official = () => findNodes(render(), n => n.type === 'a' && visibleText(n).includes('钉钉官方图文教程'))
  assert.equal(official().length, 1)
  const { href, target, rel } = official()[0].props
  assert.equal(href, 'https://alidocs.dingtalk.com/i/p/Y7kmbokZp3pgGLq2/docs/jkB7yl4ZK3vV6qvBNMZgWPMX2O6oxqw0')
  assert.equal(target, '_blank')
  assert.equal(rel, 'noopener noreferrer')
  assert.match(visibleText(render()), /手机或电脑.*获取 CalDAV 账号/)
  assert.match(visibleText(render()), /手机同步与提醒排查.*荣耀.*小米.*华为/)
  assert.match(visibleText(render()), /iPhone 添加钉钉日历.*CalDAV 账户.*下拉刷新.*抓取新数据/)
  assert.doesNotMatch(visibleText(render()), /AI Hub|StreamableHttp URL|App 专用密码/)
  for (const name of ['ding-username', 'ding-password']) {
    assert.equal(field(name).type, 'password')
    assert.equal(field(name).autoComplete, 'off')
    assert.equal(field(name).value, '')
  }
  change('ding-username', ' ' + davPair.ding_username + ' ')
  await click('测试连接')
  await click('保存')
  assert.deepEqual(posts(), [])
  change('ding-password', davPair.ding_password)
  await click('测试连接')
  assert.equal(field('ding-guide')['aria-expanded'], false)
  assert.match(visibleText(render()), /连接成功（未保存）.*主日历.*未新增日程.*点「保存」/)
  assert.match(visibleText(render()), /iPhone 同步测试.*「手动」.*测完记得改回原设置.*「抓取」/)
  assert.equal(official().length, 0)
  assert.doesNotMatch(visibleText(render()), /fixture-calendar|日历设置|手机同步与提醒排查/)
  field('ding-guide').onClick()
  assert.equal(official()[0].props.href, href)
  assert.match(visibleText(render()), /连接排查.*手机同步与提醒排查/)
  await click('保存')
  assert.equal(field('ding-guide')['aria-expanded'], false)
  assert.equal(field('ding-username').value, '')
  assert.equal(field('ding-password').value, '')
  assert.doesNotMatch(collectText(render()).join(''), /fixture-calendar/)
  assert.match(visibleText(render()), /已保存。当前使用钉钉个人日历/)
  assert.equal(official().length, 0)
  assert.doesNotMatch(visibleText(render()), /iPhone 同步测试/)
  assert.doesNotMatch(visibleText(render()), /两项都留空|手机自带日历|仅在本机填写|测试只检查主日历/)
  field('ding-guide').onClick()
  assert.match(visibleText(render()), /两项都留空.*手机自带日历/)
  const expected = { provider: 'dingtalk', ding_mode: 'caldav', ding_auto_add: true, ...davPair }
  assert.deepEqual(posts(), [['/test', expected], ['/config', expected]])
  assert.equal(calls.some(c => ['/summary', '/items', '/log'].includes(c.path) || c.url.includes('fixture-calendar')), false)
})

test('已保存 DAV：两项留空沿用，部分替换不得与已存账号拼接，测试不声称写入过', async () => {
  for (const [writable, result] of [[true, '服务端声明可写'], [false, '服务端标记为只读'], [null, '钉钉未说明写入权限']]) {
    const cfg = { ...savedDav, ding_env: true, ding_has_url: true, ding_auto_add: false }
    const { field, render, change, posts, click } = await dingSettings(cfg,
      { ok: true, writable, capabilities: { create: true }, ...davPair })
    assert.equal(field('ding-guide')['aria-expanded'], false)
    assert.equal(field('ding-caldav').checked, true)
    assert.equal(field('ding-url'), undefined)
    assert.equal(field('ding-username').disabled, false)
    for (const name of ['ding-password', 'ding-username']) {
      change(name, 'partial')
      await click('测试连接')
      await click('保存')
      assert.deepEqual(posts(), [])
      change(name, '')
    }
    await click('测试连接')
    assert.ok(visibleText(render()).includes(result))
    assert.match(visibleText(render()), /连接成功（已保存）.*本次未新增日程/)
    assert.doesNotMatch(collectText(render()).join(''), /钉钉日历可用功能|fixture-calendar|DSH_DINGTALK/)
    await click('保存')
    const body = { provider: 'dingtalk', ding_mode: 'caldav', ding_auto_add: false }
    assert.deepEqual(posts(), [['/test', body], ['/config', body]])
  }
})

test('切换方式和切换应用时清空草稿，DAV 切回环境 MCP 必须显式指定模式', async () => {
  const cfg = { ...savedDav, ding_env: true }
  const { field, change, click, render, posts } = await dingSettings(cfg, { ok: true }, { ...cfg, ding_mode: 'mcp' })
  change('ding-username', davPair.ding_username)
  change('ding-password', davPair.ding_password)
  change('ding-mcp')
  assert.equal(field('ding-guide')['aria-expanded'], true)
  assert.equal(field('ding-url').disabled, true)
  assert.match(visibleText(render()), /当前仍使用钉钉个人 CalDAV/)
  assert.doesNotMatch(collectText(render()).join(''), /fixture-calendar/)
  await click('测试连接')
  assert.match(visibleText(render()), /连接成功（未保存）/)
  await click('保存')
  const body = { provider: 'dingtalk', ding_mode: 'mcp', ding_auto_add: true }
  assert.deepEqual(posts(), [['/test', body], ['/config', body]])
  change('ding-caldav')
  assert.equal(field('ding-username').value, '')
  assert.equal(field('ding-password').value, '')
  change('ding-password', davPair.ding_password)
  change('icloud')
  assert.doesNotMatch(collectText(render()).join(''), /fixture-calendar/)
  change('dingtalk')
  assert.equal(field('ding-mcp').checked, true)
  change('ding-caldav')
  assert.equal(field('ding-password').value, '')
})

test('旧 MCP 不自动改绑，切换个人模式不沿用地址，提交失败自动展开教程且不显示服务原文', async () => {
  const cfg = { provider: 'dingtalk', ding_has_url: true, ding_auto_add: true }
  const problem = { reason: Object.values(davPair).join(' ') }
  const responses = [{ ok: false, ...problem }, { ok: false, status: 401, json: async () => problem }]
  const { field, change, click, render, posts } = await dingSettings(cfg, () => responses.shift(), cfg)
  assert.equal(field('ding-mcp').checked, true)
  change('ding-url', 'mcp-draft')
  change('ding-caldav')
  await click('保存')
  assert.deepEqual(posts(), [])
  change('ding-username', davPair.ding_username)
  change('ding-password', davPair.ding_password)
  for (const button of ['测试连接', '测试连接', '保存']) {
    field('ding-guide').onClick()
    assert.equal(field('ding-guide')['aria-expanded'], false)
    await click(button)
    assert.equal(field('ding-guide')['aria-expanded'], true)
    assert.match(visibleText(render()), /当前仍使用钉钉组织 MCP.*失败。请核对/)
    assert.doesNotMatch(visibleText(render()), /fixture-calendar|mcp-draft|连接成功/)
  }
  const body = { provider: 'dingtalk', ding_mode: 'caldav', ding_auto_add: true, ...davPair }
  assert.deepEqual(posts(), [['/test', body], ['/test', body], ['/config', body]])
  change('ding-mcp')
  assert.equal(field('ding-url').value, '')
})

test('个人日历连接失败按类型提示，提示不带服务原文，教程自动展开', async () => {
  for(const [reason,expected] of [
    ['钉钉未接受日历专用凭据。',/同一次生成/],['钉钉拒绝访问主日历。',/拒绝访问/],
    ['找不到主日历。',/勿填手机号/],['钉钉请求过于频繁。',/无需重新生成密码/],
    ['无法连接钉钉日历，请检查网络连接。',/检查电脑网络/],['钉钉日历服务暂时不可用。',/暂时不可用/],
    ['无法识别钉钉主日历响应。',/只反馈错误提示/]
  ]) {
    const {click,field,render}=await dingSettings(savedDav,{ok:false,reason,...davPair})
    await click('测试连接')
    assert.equal(field('ding-guide')['aria-expanded'],true)
    assert.match(visibleText(render()),expected)
    assert.doesNotMatch(visibleText(render()),/fixture-calendar|连接成功/)
  }
})

test('个人模式：旧版工具列表不能冒充主日历回执，只读和本机保护失败有明确提示', async () => {
  const results = [
    { ok: true, capabilities: { list: true, create: true } },
    { ok: false, reason: '该主日历仅允许读取，请先关闭「允许新增提醒」。' },
  ]
  const { click, render, field } = await dingSettings(savedDav, () => results.shift())
  await click('测试连接')
  assert.match(visibleText(render()), /未收到钉钉主日历的检查结果/)
  assert.doesNotMatch(visibleText(render()), /连接成功|钉钉日历可用功能/)
  assert.equal(field('ding-guide')['aria-expanded'], true)
  await click('测试连接')
  assert.match(visibleText(render()), /主日历只读。取消「允许新增提醒」/)
  const failure = { ok: false, status: 400, json: async () => ({ reason: '当前 Windows 用户无法保护凭据，未保存。' }) }
  const { ui, panel, tree } = await renderSettingsWith(settingsRoutes({
    '/config': init => init.method === 'POST' ? failure : savedDav,
  }))
  fieldNode(tree, 'ding-username').props.onChange({ target: { value: davPair.ding_username } })
  fieldNode(tree, 'ding-password').props.onChange({ target: { value: davPair.ding_password } })
  await clickButton(ui.render(panel), '保存')
  assert.match(visibleText(ui.render(panel)), /保存失败。当前 Windows 账户无法保护凭据/)
  assert.doesNotMatch(visibleText(ui.render(panel)), /fixture-calendar/)
})

test('钉钉环境变量和已保存地址均可留空暂停，不回传 Apple 配置或已存地址', async () => {
  for (const env of [true, false]) {
    const cfg = { ...settingsRoutes()['/config'], provider: 'dingtalk', ding_has_url: !env, ding_env: env }
    const routes = settingsRoutes({
      '/config': init => init.method === 'POST' ? { ok: true, config: { ...cfg, ding_auto_add: false } } : cfg,
    })
    const { ui, panel, calls, tree } = await renderSettingsWith(routes)
    assert.equal(fieldNode(tree, 'ding-url').props.disabled, env)
    assert.equal(fieldNode(tree, 'ding-auto').props.checked, true)
    assert.equal(collectText(tree).join('').includes('DSH_DINGTALK_CALENDAR_MCP_URL'), env)
    assert.equal(findNode(tree, n => n.type === 'input' && n.props.type === 'email'), null)
    fieldNode(tree, 'ding-auto').props.onChange({ target: { checked: false } })
    await clickButton(ui.render(panel), '保存')
    assert.match(collectText(ui.render(panel)).join(''), /已暂停新增/)
    assert.equal(calls.some(c => ['/summary', '/test', '/items'].includes(c.path)), false)
    assert.deepEqual(calls.filter(c => c.method === 'POST').map(c => JSON.parse(c.body)),
      [{ provider: 'dingtalk', ding_auto_add: false }])
  }
})

test('仅查询授权按关闭新增测试，已保存的连接丢失环境变量后仍可离线暂停', async () => {
  const cfg = { provider: 'dingtalk', ding_has_url: true, ding_auto_add: true }
  const first = await renderSettingsWith(settingsRoutes({
    '/config': cfg, '/test': { ok: true, capabilities: { list: true, create: false } },
  }))
  fieldNode(first.tree, 'ding-auto').props.onChange({ target: { checked: false } })
  await clickButton(first.ui.render(first.panel), '测试连接')
  assert.deepEqual(JSON.parse(first.calls.find(c => c.path === '/test').body),
    { provider: 'dingtalk', ding_auto_add: false })
  const offline = { ...cfg, ok: false, ding_has_url: false, ding_env: false }
  const second = await renderSettingsWith(settingsRoutes({
    '/config': init => init.method === 'POST' ? { ok: true, config: { ...offline, ding_auto_add: false } } : offline,
  }))
  fieldNode(second.tree, 'ding-auto').props.onChange({ target: { checked: false } })
  const tree = second.ui.render(second.panel)
  assert.equal(findNode(tree, n => n.type === 'button' && visibleText(n) === '测试连接').props.disabled, true)
  await clickButton(tree, '保存')
  assert.deepEqual(second.calls.filter(c => c.method === 'POST').map(c => JSON.parse(c.body)),
    [{ provider: 'dingtalk', ding_auto_add: false }])
})

test('切换来源只改变草稿，校验失败不切换生效来源，错误信息不回显地址', async () => {
  const routes = settingsRoutes()
  const active = { ...routes['/config'], provider: 'icloud' }
  const url = 'https://calendar.invalid/mcp?key=fixture'
  routes['/config'] = init => init.method === 'POST' ? { ok: false, reason: '无效 ' + url } : active
  const { ui, panel, calls, tree } = await renderSettingsWith(routes)
  const render = () => ui.render(panel)
  findNode(tree, n => n.type === 'input' && n.props.type === 'password').props.onChange({ target: { value: 'fake-apple' } })
  fieldNode(render(), 'dingtalk').props.onChange()
  assert.equal(calls.some(c => c.method === 'POST'), false)
  fieldNode(render(), 'ding-mcp').props.onChange()
  fieldNode(render(), 'ding-url').props.onChange({ target: { value: url } })
  await clickButton(render(), '保存')
  const notice = visibleText(render())
  assert.match(notice, /当前仍使用 iCloud.*保存失败/)
  assert.doesNotMatch(notice, /fixture|fake-apple|已保存。新提醒/)
  assert.equal(calls.some(c => c.body?.includes('fake-apple')), false)
  fieldNode(render(), 'icloud').props.onChange()
  assert.equal(findNode(render(), n => n.type === 'input' && n.props.type === 'password').props.value, '')
})

test('钉钉清单和预览只读，即使收到 iCloud 同名字段也不渲染管理入口', async () => {
  const item = { ...sampleItem, day: '2027-11-03', time: '09:00', location: '线上会议室' }
  for (const week of [undefined, { items: [item], unsupported: 1 }]) {
    const panel = await openTestPanel([], { routes: {
      '/items': { ok: true, provider: 'dingtalk', doneMode: 'delete', items: [item], week },
    } })
    const content = collectText(panel.render()).join('')
    assert.match(content, /DSH 提醒 · 钉钉.*北京时间.*其他来源.*安排会议.*线上会议室/)
    assert.match(content, /从钉钉读取于 \d\d:\d\d:\d\d.*手机还没显示.*不要重复新增/)
    assert.doesNotMatch(content, /iCloud|管理提醒|删除|完成|跳过|恢复/)
    assert.equal(findNodes(panel.render(), n => n.type === 'input').length, 0)
    await panel.click('刷新')
    assert.deepEqual(panel.writes(), [])
  }
})

test('钉钉刷新失败时清除旧时间与旧日程，空列表不提示手机同步成功', async () => {
  let step = 0
  const panel = await openTestPanel([], { routes: { '/items': () => [
    { ok:true, provider:'dingtalk', items:[sampleItem] },
    { ok:false, provider:'dingtalk', reason:'暂时无法查询' },
    { ok:true, provider:'dingtalk', items:[] },
  ][step++] } })
  assert.match(visibleText(panel.render()), /从钉钉读取于.*安排会议/)
  await panel.click('刷新')
  assert.match(visibleText(panel.render()), /暂时无法查询/)
  assert.doesNotMatch(visibleText(panel.render()), /读取于|安排会议|手机还没显示/)
  await panel.click('刷新')
  assert.match(visibleText(panel.render()), /从钉钉读取于.*没有可预览的日程/)
  assert.doesNotMatch(visibleText(panel.render()), /手机还没显示|手机同步成功/)
  assert.deepEqual(panel.writes(), [])
})

test('设置页：「完成时行为」「固定时区」两个控件渲染，默认 silent / auto', async () => {
  // 旧配置里没有 done_mode / timezone：界面必须显示默认值（silent / auto），不能 undefined
  const { tree } = await renderSettingsWith(settingsRoutes())

  const doneSelect = fieldNode(tree, 'done-mode')
  assert.ok(doneSelect, '应当渲染「完成时行为」下拉')
  assert.equal(doneSelect.type, 'select')
  assert.equal(doneSelect.props.value, 'silent', '默认完成时行为应是「静音留记录」')
  const doneLabels = findNodes(doneSelect, (n) => n.type === 'option').map((o) => collectText(o.children).join(''))
  assert.deepEqual(doneLabels, ['静音留记录（推荐）', '确认后删除'])

  const tzSelect = fieldNode(tree, 'timezone')
  assert.ok(tzSelect, '应当渲染「固定时区」下拉')
  assert.equal(tzSelect.type, 'select')
  assert.equal(tzSelect.props.value, 'auto', '默认时区应「跟随电脑」')
  const tzValues = findNodes(tzSelect, (n) => n.type === 'option').map((o) => o.props.value)
  for (const value of ['auto', 'Asia/Shanghai', 'UTC', 'America/New_York', 'Europe/London', 'other']) {
    assert.ok(tzValues.includes(value), `时区下拉缺少 ${value}`)
  }
  const tzLabels = findNodes(tzSelect, (n) => n.type === 'option').map((o) => collectText(o.children).join(''))
  assert.ok(tzLabels.some((label) => label.includes('跟随电脑（自动）')))
  assert.ok(tzLabels.some((label) => label.includes('其他…')))

  // 说明文字要点明两者的区别、时区只影响以后新建的提醒
  const text = collectText(tree).join(' | ')
  assert.ok(text.includes('摘掉闹铃'), `要说明静音留记录做什么：${text}`)
  assert.ok(text.includes('需再次确认才会从 iCloud 删除'), '要说明删除需要明确确认')
  assert.ok(text.includes('九点'), '时区说明要讲清影响的是「你说的九点」')
  assert.ok(text.includes('不改已有提醒'), '时区说明要讲清不改已有提醒')
})

test('设置页：从配置读回 done_mode / timezone 并显示（含自定义 IANA 名）', async () => {
  // 预设值直接选中
  const presetRoutes = settingsRoutes()
  presetRoutes['/config'] = { ...presetRoutes['/config'], done_mode: 'delete', timezone: 'America/New_York' }
  const { tree } = await renderSettingsWith(presetRoutes)
  assert.equal(fieldNode(tree, 'done-mode').props.value, 'delete')
  assert.equal(fieldNode(tree, 'timezone').props.value, 'America/New_York')

  // 非预设的自定义 IANA 名要落到「其他…」并填进输入框
  const customRoutes = settingsRoutes()
  customRoutes['/config'] = { ...customRoutes['/config'], done_mode: 'silent', timezone: 'Asia/Tokyo' }
  const custom = await renderSettingsWith(customRoutes)
  assert.equal(fieldNode(custom.tree, 'timezone').props.value, 'other', '自定义时区应选中「其他…」')
  const customInput = fieldNode(custom.tree, 'timezone-custom')
  assert.ok(customInput, '选「其他…」后要有 IANA 名输入框')
  assert.equal(customInput.props.value, 'Asia/Tokyo')
})

test('设置页：切换完成时行为/时区后，保存 POST /config 带上 done_mode 与 timezone', async () => {
  const routes = settingsRoutes()
  const baseConfig = settingsRoutes()['/config']
  routes['/config'] = (init) => (init.method === 'POST'
    ? { ok: true, config: { ...baseConfig, done_mode: 'delete', timezone: 'Europe/London' } }
    : baseConfig)
  const { ui, panel, calls } = await renderSettingsWith(routes)

  let tree = ui.render(panel)
  fieldNode(tree, 'done-mode').props.onChange({ target: { value: 'delete' } })
  tree = ui.render(panel)
  fieldNode(tree, 'timezone').props.onChange({ target: { value: 'Europe/London' } })
  tree = ui.render(panel)
  await clickButton(tree, '保存')
  await settle()

  const posts = calls.filter((call) => call.path === '/config' && call.method === 'POST')
  assert.equal(posts.length, 1, '点保存应当发一次 POST /config')
  const body = JSON.parse(String(posts[0].body))
  assert.equal(body.done_mode, 'delete', 'POST body 要带 done_mode')
  assert.equal(body.timezone, 'Europe/London', 'POST body 要带 timezone')
  // 原有字段不能丢
  assert.equal(body.auto_add, true)
  assert.equal(body.calendar, 'DSH 提醒')

  // 保存成功后仍显示选中的值
  tree = ui.render(panel)
  assert.equal(fieldNode(tree, 'done-mode').props.value, 'delete')
  assert.equal(fieldNode(tree, 'timezone').props.value, 'Europe/London')
  assert.ok(collectText(tree).join(' | ').includes('已保存'))
})

test('设置页：非法 IANA 时区前端拦截并提示，不发给服务端；改合法后可保存', async () => {
  const routes = settingsRoutes()
  const baseConfig = settingsRoutes()['/config']
  routes['/config'] = (init) => (init.method === 'POST'
    ? { ok: true, config: { ...baseConfig, done_mode: 'silent', timezone: 'Asia/Tokyo' } }
    : baseConfig)
  const { ui, panel, calls } = await renderSettingsWith(routes)

  // 选「其他…」→ 输入一个不存在的时区
  let tree = ui.render(panel)
  fieldNode(tree, 'timezone').props.onChange({ target: { value: 'other' } })
  tree = ui.render(panel)
  const input = fieldNode(tree, 'timezone-custom')
  assert.ok(input, '选「其他…」后应当出现输入框')

  // 选了「其他…」却留空：也要提示，不能静默发空串
  await clickButton(tree, '保存')
  await settle()
  tree = ui.render(panel)
  assert.ok(collectText(tree).join(' | ').includes('没填时区名'), '空的自定义时区要提示')
  assert.equal(calls.filter((call) => call.path === '/config' && call.method === 'POST').length, 0)

  // 输入一个不存在的时区
  fieldNode(tree, 'timezone-custom').props.onChange({ target: { value: 'Mars/Phobos' } })
  tree = ui.render(panel)

  await clickButton(tree, '保存')
  await settle()
  tree = ui.render(panel)
  const text = collectText(tree).join(' | ')
  assert.ok(text.includes('时区名不合法'), `非法时区要提示：${text}`)
  assert.ok(text.includes('Mars/Phobos'), '提示里要带上用户输入的值，方便改')
  assert.equal(calls.filter((call) => call.path === '/config' && call.method === 'POST').length, 0,
    '非法时区不能发给服务端')

  // 改成合法的 IANA 名 → 提示消失，保存成功并带上该值
  fieldNode(ui.render(panel), 'timezone-custom').props.onChange({ target: { value: 'Asia/Tokyo' } })
  tree = ui.render(panel)
  assert.ok(!collectText(tree).join(' | ').includes('时区名不合法'), '改了之后错误提示要消失')
  await clickButton(tree, '保存')
  await settle()
  tree = ui.render(panel)
  const posts = calls.filter((call) => call.path === '/config' && call.method === 'POST')
  assert.equal(posts.length, 1, '合法时区应当保存成功')
  assert.equal(JSON.parse(String(posts[0].body)).timezone, 'Asia/Tokyo')
  assert.ok(collectText(tree).join(' | ').includes('已保存'))
})
