// 模拟宿主生命周期。只调用本地接口，不启动服务或访问 iCloud。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { apply, inject } from '../lib/index.js'
import { configPath } from '../lib/config.mjs'

const base = '/api/dsh-icloud-remind'
const dummy = { apple_id: 'mock@example.invalid', app_password: 'fixture-only', calendar: '测试专用', auto_add: false }

function host(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-icloud-compat-'))
  const env = process.env
  process.env = { ...env, DSH_HOME: home, DSH_ICLOUD_APPLE_ID: '', DSH_ICLOUD_APP_PASSWORD: '' }
  const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('禁止联网') })
  t.after(() => {
    process.env = env
    rmSync(home, { recursive: true, force: true })
    assert.equal(network.mock.callCount(), 0)
  })
  const file = join(home, 'dsh-icloud-remind', 'config.json')
  assert.equal(configPath(), file)
  mkdirSync(dirname(file))
  writeFileSync(file, JSON.stringify(dummy))
  const tools = new Map(), waiting = [], cleanups = []
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool) } },
    inject(names, setup) {
      waiting.push({ names, mount: services => setup({ ...this, ...services }) })
    },
    effect(start) { cleanups.push(start()) },
  }
  function provide(name, service) {
    const next = waiting.shift()
    assert.deepEqual(next?.names, [name])
    next.mount({ [name]: service })
  }
  return { ctx, tools, provide, waiting, file, dispose: () => cleanups.splice(0).reverse().forEach(fn => fn()) }
}

async function checkTools(tools) {
  assert.deepEqual([...tools.keys()].sort(), [
    'icloud_calendars', 'icloud_done', 'icloud_remind', 'icloud_remind_setup', 'icloud_remove', 'icloud_upcoming',
  ])
  const setup = tools.get('icloud_remind_setup')
  const result = await setup.execute({})
  assert.equal(result.writeTarget, dummy.calendar)
  assert.equal(result.autoAdd, false)
  const rendered = setup.output.render({}, result)
  assert.deepEqual(JSON.parse(rendered[0].text), result)
  assert.equal(JSON.stringify(rendered).includes(dummy.app_password), false)
  const add = await tools.get('icloud_remind').execute({ title: '离线检查', when: '明天九点' })
  assert.equal(add.paused, true)
}

test('重新启用插件不会复活旧设置请求、旧路由或旧工具', async t => {
  const h = host(t)
  function mount() {
    const routes = new Map()
    apply(h.ctx)
    h.provide('connection', {fetch:{ register(route) {
      routes.set(route.path,route)
      return () => routes.delete(route.path)
    }}})
    return { settings:routes.get(base+'/config'), setup:h.tools.get('icloud_remind_setup') }
  }
  const old = mount()
  const body = Promise.withResolvers()
  const pending = old.settings.fetch({method:'POST',arrayBuffer:()=>body.promise})
  h.dispose()
  const current = mount()
  body.resolve(Buffer.from('{"auto_add":true}'))
  assert.equal((await pending).status,409)
  assert.equal((await old.settings.fetch({method:'GET'})).status,409)
  assert.equal((await old.setup.execute({})).blocked,true)
  assert.equal((await current.setup.execute({})).autoAdd,false)
  assert.equal((await current.settings.fetch({method:'GET'})).status,200)
  assert.deepEqual(JSON.parse(readFileSync(h.file,'utf8')),dummy)
  h.dispose()
})

test('无界面宿主只提供 tools，配置查询和暂停新增仍可用', async t => {
  const h = host(t)
  assert.deepEqual(inject, ['tools'])
  apply({ tools: h.ctx.tools })
  await checkTools(h.tools)
})

test('新版宿主延迟提供 connection，注册共享 API，卸载时撤销全部路由', async t => {
  const h = host(t)
  const routes = new Map()
  let legacy = 0
  h.ctx.webServer = { register() { legacy++ } }
  apply(h.ctx)
  await checkTools(h.tools)
  h.provide('connection', { fetch: { register(route) {
    assert.equal(routes.has(route.path), false)
    assert.equal(route.requestBody, 'buffered')
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } })
  assert.equal(h.waiting.length, 0)
  assert.equal(legacy, 0)
  for (const name of ['items', 'summary', 'log', 'workdays/template']) {
    assert.deepEqual(routes.get(base + '/' + name)?.methods, ['GET'])
  }
  for (const name of ['test', 'complete', 'delete', 'skip', 'reset']) {
    assert.deepEqual(routes.get(base + '/' + name)?.methods, ['POST'])
  }
  for (const name of ['config', 'workdays', 'context-plugin', 'diagnostics']) {
    assert.deepEqual(routes.get(base + '/' + name)?.methods, ['GET', 'POST'])
  }
  // 新宿主先鉴权，再交给插件。这里只测通过鉴权后的 Request/Response 契约。
  const config = routes.get(base + '/config')
  const invoke = body => config.fetch(new Request('https://host.invalid' + config.path,
    body === undefined ? {} : { method: 'POST', body }))
  const response = await invoke()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const value = await response.json()
  assert.equal(value.has_password, true)
  assert.equal(JSON.stringify(value).includes(dummy.app_password), false)
  assert.equal((await invoke('[]')).status, 400)
  assert.equal((await invoke(' '.repeat(200001))).status, 413)
  assert.equal((await invoke('{"lead_minutes":15}')).status, 200)
  assert.equal((await (await invoke()).json()).lead_minutes, 15)
  h.dispose()
  assert.equal(routes.size, 0)
})

test('新版共享 API 注册失败仍保留对话工具，不另开旧接口', async t => {
  const h = host(t)
  let tried = 0, legacy = 0
  apply({
    ...h.ctx, inject: undefined,
    get: name => name === 'connection' && { fetch: { register() { tried++; throw new Error('不可用') } } },
    webServer: { register() { legacy++ } },
  })
  assert.equal(tried, 1)
  assert.equal(legacy, 0)
  await checkTools(h.tools)
})

test('旧宿主嵌套注入 webServer，等待异步鉴权，拒绝访客、身份缺失及鉴权失败', async t => {
  const h = host(t)
  let route
  apply(h.ctx)
  h.provide('connection', { async admit(req) { return req.admission() } })
  h.provide('webServer', { register(spec) { route = spec; return () => { route = null } } })
  assert.equal(route.path, base)
  assert.equal(route.auth, 'required')
  const owner = { peer: { principal: { kind: 'owner' } } }
  async function call(admission, status) {
    const req = Readable.from([Buffer.from('{"auto_add":true}')])
    Object.assign(req, { method: 'POST', url: base + '/config', admission })
    let code, result
    await route.handler(req, {
      writeHead(value) { code = value },
      end(text) { result = JSON.parse(text) },
    })
    assert.equal(code, status)
    assert.equal(result.ok, status === 200)
    if (status !== 200) {
      assert.equal(req.readableDidRead, false)
      assert.equal(JSON.stringify(result).includes(dummy.apple_id), false)
      assert.deepEqual(JSON.parse(readFileSync(h.file, 'utf8')), dummy)
    }
  }
  await call(() => ({ ...owner, rejection: 401 }), 401)
  await call(() => ({ peer: { principal: { kind: 'guest' } } }), 403)
  await call(() => ({}), 503)
  await call(() => { throw new Error('鉴权服务不可用') }, 503)
  await call(() => owner, 200)
  assert.equal(JSON.parse(readFileSync(h.file, 'utf8')).auto_add, true)
  h.dispose()
  assert.equal(route, null)
})
