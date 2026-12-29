/**
 * 钉钉 MCP 网关的 Streamable HTTP 客户端，仅支持带初始化握手的协议。
 * URL 和会话只在本次连接内使用。任何失败都不带远端原文，也不重放写入。
 */
import { readFileSync } from 'node:fs'
import { requestSignal } from './lifetime.mjs'

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26']
const maxBytes = 1024 * 1024
const maxPages = 16
const maxTools = 512
const maxWait = 20_000
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** 在解析 URL 前检查原始字符串，拒绝被 URL 解析器折叠的路径、控制符和凭据。 */
export function validateDingUrl(input) {
  const pattern = /^https:\/\/mcp-gw\.dingtalk\.com\/(?:mserver|server)\/[A-Za-z0-9_-][A-Za-z0-9._~-]*\?key=[A-Za-z0-9._~+/-]+={0,2}$/
  if (typeof input !== 'string' || input.length > 4096 || !pattern.test(input)) {
    throw new Error('请粘贴钉钉 MCP 网关提供的完整 Streamable HTTP 地址。')
  }
  return input
}

function rpcResult(message, id) {
  if (!object(message) || message.jsonrpc !== '2.0' || message.id !== id || 'method' in message
      || 'error' in message || !object(message.result)) throw new Error()
  return message.result
}

/** 按 SSE 的行边界累积 data。遇到本次响应立即结束，不等待服务端关闭长连接。 */
function sseDecoder(id) {
  let tail = ''
  let previousCR = false
  let data = []
  return (text, done) => {
    if (!text && !done) return
    if (previousCR && text.startsWith('\n')) text = text.slice(1)
    previousCR = text.endsWith('\r')
    const lines = text.split(/\r\n|\r|\n/)
    lines[0] = tail + lines[0]
    tail = done ? '' : lines.pop()
    if (done) lines.push('')
    for (const line of lines) {
      if (line.startsWith('data:')) data.push(line.slice(line[5] === ' ' ? 6 : 5))
      else if (line === 'data') data.push('')
      else if (line === '' && data.length) {
        const payload = data.join('\n')
        data = []
        if (!payload.trim()) continue
        const message = JSON.parse(payload)
        // 服务端通知或其它请求的回包均不能代替本次结果。
        if (message?.id !== id) continue
        return rpcResult(message, id)
      }
    }
  }
}

async function readResult(response, id) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (type !== 'application/json' && type !== 'text/event-stream') throw new Error()
  if (Number(response.headers.get('content-length')) > maxBytes) throw new Error()
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const sse = type === 'text/event-stream' ? sseDecoder(id) : null
  let size = 0
  let body = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      size += value?.byteLength ?? 0
      if (size > maxBytes) throw new Error()
      const text = decoder.decode(value, { stream: !done })
      if (sse) {
        const result = sse(text, done)
        if (result) return result
        if (done) throw new Error()
      } else {
        body += text
        if (done) return rpcResult(JSON.parse(body), id)
      }
    }
  } finally {
    reader.cancel().catch(() => {})
  }
}

/** 获取一次工具清单，后续调用复用同一个协商版本和可选的会话标识。 */
export async function openDingSession(url, { fetchImpl = globalThis.fetch } = {}) {
  const endpoint = validateDingUrl(url)
  let sequence = 0
  let session = null
  let protocol = null

  async function post(method, params, timeout = maxWait) {
    const id = method === 'notifications/initialized' ? undefined : ++sequence
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    if (Buffer.byteLength(body) > maxBytes || timeout <= 0) throw new Error()
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }
    if (session) headers['Mcp-Session-Id'] = session
    if (protocol) headers['MCP-Protocol-Version'] = protocol
    const controller = new AbortController()
    let timer
    async function send() {
      const signal = requestSignal(controller.signal)
      const response = await fetchImpl(endpoint, {
        method: 'POST', headers, body, signal,
        credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      })
      try {
        if (!response.ok || signal.aborted || response.redirected
            || (response.url && response.url !== endpoint)) throw new Error()
        const supplied = response.headers.get('Mcp-Session-Id')
        if (supplied !== null) {
          if (!/^[\x21-\x7e]{1,512}$/.test(supplied) || supplied.includes(',')) throw new Error()
          if (method === 'initialize') session = supplied
          else if (supplied !== session) throw new Error()
        }
        if (id === undefined) return
        return await readResult(response, id)
      } finally {
        if (response.body && !response.body.locked) response.body.cancel().catch(() => {})
      }
    }
    try {
      return await Promise.race([
        send(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error()), timeout) }),
      ])
    } finally {
      clearTimeout(timer)
      controller.abort()
    }
  }

  const tools = []
  const names = new Set()
  try {
    const deadline = Date.now() + maxWait
    const discover = (method, params) => post(method, params, deadline - Date.now())
    const initialized = await discover('initialize', {
      protocolVersion: protocols[0], capabilities: {},
      clientInfo: { name: 'dsh-icloud-remind', version },
    })
    if (!protocols.includes(initialized.protocolVersion)) throw new Error()
    protocol = initialized.protocolVersion
    await discover('notifications/initialized')
    const cursors = new Set()
    let cursor
    while (true) {
      const page = await discover('tools/list', cursor ? { cursor } : {})
      if (!Array.isArray(page.tools) || tools.length + page.tools.length > maxTools) throw new Error()
      for (const tool of page.tools) {
        if (!object(tool) || typeof tool.name !== 'string' || !tool.name.trim() || names.has(tool.name)
            || (tool.inputSchema !== undefined && !object(tool.inputSchema))) throw new Error()
        names.add(tool.name)
        tools.push(tool)
      }
      cursor = page.nextCursor
      if (cursor == null || cursor === '') break
      if (typeof cursor !== 'string' || cursor.length > 4096 || cursors.has(cursor)
          || cursors.size >= maxPages - 1) throw new Error()
      cursors.add(cursor)
    }
  } catch {
    throw new Error('钉钉服务连接或读取工具清单失败，请检查服务地址、授权和网络。')
  }

  async function call(name, args = {}) {
    if (!names.has(name) || !object(args)) throw new Error('未找到指定的钉钉工具或调用参数无效。')
    try {
      const result = await post('tools/call', { name, arguments: args })
      if (result.isError !== undefined && typeof result.isError !== 'boolean') throw new Error()
      if (!Array.isArray(result.content) && !object(result.structuredContent)) throw new Error()
      return result
    } catch {
      throw new Error('未能确认钉钉工具结果。涉及新增时请先在钉钉核对，避免重复。')
    }
  }
  return { tools, call }
}
