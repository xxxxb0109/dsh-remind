/** 仅使用内存中的 Response，与任何真实钉钉地址、账号或凭证无关。 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { openDingSession, validateDingUrl } from '../lib/ding-http.mjs'

const url = 'https://mcp-gw.dingtalk.com/server/demo-1?key=' + 'fake-secret'
const sessionId = 'fake-session'
const version = '2025-06-18'
const tool = { name: 'createEvent', inputSchema: { type: 'object' }, description: '模拟创建' }
const rpc = (id, result) => ({ jsonrpc: '2.0', id, result })
const ack = () => new Response(null, { status: 202 })
const safe = error => {
  assert.equal(error.cause, undefined)
  assert.doesNotMatch(error.stack, /fake-secret|fake-session|mcp-gw\.dingtalk|私密数据/)
  return true
}

function mockGateway(overrides = {}) {
  const messages = []
  const fetchImpl = async (endpoint, options) => {
    const message = JSON.parse(options.body)
    messages.push({ endpoint, options, message })
    const { id, method } = message
    if (overrides[method]) return overrides[method](message, options)
    if (method === 'initialize') return Response.json(rpc(id, { protocolVersion: version }))
    if (method === 'notifications/initialized') return ack()
    if (method === 'tools/list') return Response.json(rpc(id, { tools: [tool] }))
    throw new Error('意外请求')
  }
  return { messages, open: () => openDingSession(url, { fetchImpl }) }
}

test('地址仅允许钉钉 HTTPS 网关及两种单服务路径，拒绝多余参数、凭证、跳转和控制符', async () => {
  assert.equal(validateDingUrl(url), url)
  const multi = url.replace('/server/', '/mserver/')
  assert.equal(validateDingUrl(multi), multi)
  let requests = 0
  for (const invalid of [
    undefined, null, new URL(url), url.replace('https:', 'http:'), url.replace('.com', '.com.evil.example'),
    url.replace('.com', '.com:8443'), url.replace('//', '//u:p@'), url.replace('.com', '.com@evil.example'),
    url.replace('/server/', '/other/'), url.replace('demo-1', ''), url.replace('demo-1', '..'),
    url.replace('demo-1', 'a/../b'), url.replace('demo-1', 'x%2Fy'), url.replace('demo-1', 'x\\y'),
    url.split('?')[0], url.replace('fake-secret', ''), url + '#x', url + '&key=y', url + '&foo=1',
    url + '\r\n', url + '%0a', url + '\0', url.replace('demo', 'de\tmo'),
  ]) {
    assert.throws(() => validateDingUrl(invalid), safe)
    await assert.rejects(openDingSession(invalid, { fetchImpl: () => { requests++ } }), safe)
  }
  assert.equal(requests, 0)
})

test('只初始化一次，协商协议，分页聚合工具并在同一会话中调用，保留两类回执', async () => {
  const other = { name: 'listEvents', inputSchema: { type: 'object' } }
  const success = { structuredContent: { eventId: 'example' }, content: [{ type: 'text', text: '完成' }] }
  const failure = { isError: true, content: [{ type: 'text', text: '业务拒绝' }] }
  const gateway = mockGateway({
    initialize: ({ id }) => Response.json(rpc(id, { protocolVersion: version }),
      { headers: { 'mcp-session-id': sessionId } }),
    'tools/list': ({ id, params }) => Response.json(rpc(id, params.cursor === 'next'
      ? { tools: [other] } : { tools: [tool], nextCursor: 'next' })),
    'tools/call': ({ id, params }) => Response.json(rpc(id, params.name === tool.name ? success : failure)),
  })
  const session = await gateway.open()
  assert.deepEqual(session.tools, [tool, other])
  assert.deepEqual(await session.call(tool.name, { summary: '测试' }), success)
  assert.deepEqual(await session.call(other.name, {}), failure)
  await assert.rejects(session.call('unknown', {}), safe)
  const messages = gateway.messages.map(row => row.message)
  assert.deepEqual(messages.map(m => m.method),
    ['initialize', 'notifications/initialized', 'tools/list', 'tools/list', 'tools/call', 'tools/call'])
  assert.deepEqual(messages.map(m => m.id), [1, undefined, 2, 3, 4, 5])
  assert.deepEqual(messages[3].params, { cursor: 'next' })
  assert.deepEqual(messages[4].params, { name: tool.name, arguments: { summary: '测试' } })
  for (const { endpoint, options, message } of gateway.messages) {
    assert.equal(endpoint, url)
    assert.equal(options.method, 'POST')
    assert.equal(options.redirect, 'error')
    assert.equal(options.credentials, 'omit')
    assert.equal(message.jsonrpc, '2.0')
    const headers = new Headers(options.headers)
    assert.match(headers.get('accept'), /application\/json.*text\/event-stream/)
    assert.equal(headers.get('mcp-session-id'), message.id === 1 ? null : sessionId)
    assert.equal(headers.get('mcp-protocol-version'), message.id === 1 ? null : version)
  }
})

test('SSE 支持跨字节中文、拆分 CRLF、多行 data 和通知，拿到匹配回执便取消长连接', async () => {
  let cancelled = false
  const gateway = mockGateway({
    'tools/call': ({ id }) => {
      const stream = new ReadableStream({
        start(controller) {
          const data = ': 心跳\r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\r\n\r\n'
            + `data: ${JSON.stringify(rpc(77, { content: [] }))}\n\n`
            + `data: {"jsonrpc":"2.0","id":${id},\r\ndata: "result":{"structuredContent":{"title":"开会"}}}\r\n\r\n`
          for (const byte of Buffer.from(data)) controller.enqueue(Uint8Array.of(byte))
        },
        cancel() { cancelled = true },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
    },
  })
  const session = await gateway.open()
  assert.deepEqual(await session.call(tool.name, {}), { structuredContent: { title: '开会' } })
  assert.equal(cancelled, true)
  assert.ok(gateway.messages.every(m => !new Headers(m.options.headers).has('Mcp-Session-Id')))
})

test('会话异常、协议不兼容、清单重复、分页循环和超限均停止发现，错误不泄漏底层信息', async () => {
  for (const overrides of [
    { initialize: () => { throw new Error(url + sessionId) } },
    { initialize: () => Response.redirect('https://example.invalid/') },
    { initialize: ({ id }) => Response.json(rpc(id, { protocolVersion: 'unknown' })) },
    { initialize: ({ id }) => Response.json(rpc(id, { protocolVersion: version }), { headers: { 'Mcp-Session-Id': 'a b' } }) },
    { 'tools/list': ({ id }) => Response.json(rpc(id, { tools: [tool, tool] })) },
    { 'tools/list': ({ id }) => Response.json(rpc(id, { tools: [], nextCursor: 'same' })) },
    { 'tools/list': ({ id }) => Response.json(rpc(id, { tools: [], nextCursor: String(id) })) },
    { 'tools/list': ({ id }) => Response.json(rpc(id, { tools: [tool] }), { headers: { 'Mcp-Session-Id': sessionId } }) },
  ]) {
    const gateway = mockGateway(overrides)
    await assert.rejects(gateway.open(), safe)
    assert.ok(gateway.messages.length <= 18)
  }
})

test('HTTP、JSON-RPC 或流错误都只尝试一次，最终异常不含地址、服务消息或会话', async () => {
  const detail = '私密数据' + url + sessionId
  for (const handle of [
    () => { throw new Error(detail) },
    () => new Response(detail, { status: 404 }),
    () => new Response(detail, { headers: { 'content-type': 'application/json' } }),
    ({ id }) => Response.json({ jsonrpc: '2.0', id, error: { code: -1, message: detail } }),
    ({ id }) => Response.json(rpc(id + 1, { content: [] })),
    ({ id }) => Response.json(rpc(id, { content: [{ type: 'text', text: 'x'.repeat(1024 * 1024) }] })),
    () => new Response(': keepalive\n\n', { headers: { 'content-type': 'text/event-stream' } }),
  ]) {
    const gateway = mockGateway({ 'tools/call': handle })
    const session = await gateway.open()
    await assert.rejects(session.call(tool.name, {}), safe)
    assert.equal(gateway.messages.filter(m => m.message.method === 'tools/call').length, 1)
  }
})

test('超时会中止请求，未收到创建结果时绝不重试', async t => {
  const gateway = mockGateway({ 'tools/call': () => new Promise(() => {}) })
  const session = await gateway.open()
  t.mock.method(globalThis, 'setTimeout', fn => { queueMicrotask(fn) })
  await assert.rejects(session.call(tool.name, {}), safe)
  assert.equal(gateway.messages.length, 4)
  assert.equal(gateway.messages.at(-1).options.signal.aborted, true)
})
