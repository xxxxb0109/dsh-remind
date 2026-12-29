import test from 'node:test'
import assert from 'node:assert/strict'
import { acceptsDingAdvance, createDingEvent, dingCapabilities, listDingEvents } from '../lib/ding-schema.mjs'

const str = { type: 'string' }
const int = { type: 'integer' }
const shape = (properties, required = []) => ({ type: 'object', properties, required })
const list = {
  name: 'list_calendar_events',
  inputSchema: shape({ startTime: int, endTime: int, limit: int, cursor: str })
}
const create = {
  name: 'create_calendar_event',
  inputSchema: shape({
    summary: str, startDateTime: str, endDateTime: str, location: str, description: str,
    reminders: { type: 'array', items: shape({ minutes: { ...int, minimum: 0, maximum: 1440 } }) }
  }, ['summary', 'startDateTime', 'endDateTime'])
}
const span = { from: Date.parse('2030-06-18T08:00:00+08:00'), to: Date.parse('2030-06-18T11:00:00+08:00') }
const event = { title: '整理资料', start: span.from + 3600000, end: span.from + 5400000 }
const record = {
  id: 'event-1', summary: event.title,
  start: { dateTime: '2030-06-18T09:00:00+08:00' }, end: { dateTime: '2030-06-18T09:30:00+08:00' }
}
const structured = structuredContent => ({ structuredContent })
const textOnly = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] })
const page = (events, extra) => ({ success: true, result: { events, hasMore: false, ...extra } })
function mock(replies, tools = [list, create]) {
  const calls = []
  return {
    calls, tools,
    async call(name, args) {
      calls.push({ name, args })
      const reply = replies.shift()
      if (reply instanceof Error) throw reply
      return reply
    }
  }
}

test('按工具名和参数结构识别能力，拒绝重名、额外必填项和不明确的提醒', () => {
  assert.deepEqual(dingCapabilities([list, create]), {
    list: true, create: true, location: true, note: true, alarm: true
  })
  const foreign = { ...create, name: 'other_create_calendar_event' }
  assert.deepEqual(dingCapabilities([foreign, list, list]), {
    list: false, create: false, location: false, note: false, alarm: false
  })
  const unsafe = { ...create, inputSchema: { ...create.inputSchema, required: ['attendees'] } }
  assert.equal(dingCapabilities([unsafe]).create, false)
  const unclear = { ...create, inputSchema: shape({ ...create.inputSchema.properties, reminders: { type: 'array' } }) }
  assert.equal(dingCapabilities([unclear]).alarm, false)
  assert.equal(dingCapabilities(null).list, false)
})

test('按游标逐页只读查询，识别两种 MCP 回执并仅保留必要字段', async () => {
  const first = { ...record, description: '私人备注', attendees: ['A'], location: { displayName: '办公室' } }
  const next = { eventId: 'event-2', title: '第二条', startTime: event.start, endTime: String(event.end) }
  const session = mock([
    textOnly(page([first], { hasMore: true, nextCursor: 'cursor-2' })),
    structured(page([next, { ...record, status: 'cancelled' }]))
  ])
  assert.deepEqual(await listDingEvents(session, span), [
    { id: 'event-1', ...event, location: '办公室' }, { id: 'event-2', ...event, title: '第二条' }
  ])
  const args = { startTime: span.from, endTime: span.to, limit: 100 }
  assert.deepEqual(session.calls, [
    { name: list.name, args }, { name: list.name, args: { ...args, cursor: 'cursor-2' } }
  ])
})

test('只有明确空页和钉钉已知的全空占位行能判空', async () => {
  const sentinel = { attendees: null, categories: null, meetingRooms: null, reminders: null }
  for (const rows of [[], [sentinel]]) {
    assert.deepEqual(await listDingEvents(mock([textOnly(page(rows))]), span), [])
  }
  for (const rows of [[{}], [{ summary: null }], [sentinel, record], [{ ...sentinel, extra: null }]]) {
    await assert.rejects(listDingEvents(mock([structured(page(rows))]), span), /查询失败/)
  }
})

test('兼容钉钉的业务封装、时间别名、明确的北京时间和空末页游标', async () => {
  const item = {
    event_id: ' event-1 ', summary: event.title, timeZone: 'Asia/Shanghai',
    start: { date_time: '2030-06-18T09:00:00' }, end: { timestamp: event.end }
  }
  const responses = [
    { success: true, data: { content: { events: [item], nextCursor: '' } } },
    { success: true, data: [item], hasMore: false }
  ]
  for (const response of responses) {
    assert.deepEqual(await listDingEvents(mock([structured(response)]), span), [{ ...event, id: 'event-1' }])
  }
  const write = { success: true, result: { data: { event: { eventId: 'e1' } } } }
  assert.deepEqual(await createDingEvent(mock([textOnly(write)]), event), { id: 'e1' })
  write.result.data.success = false
  await assert.rejects(createDingEvent(mock([textOnly(write)]), event), /未确认/)
})

test('结构异常、缺页、截断及游标循环都不返回部分结果', async () => {
  for (const reply of [
    { success: true, result: { events: [] } }, { success: true, result: { hasMore: false } },
    page([], { hasMore: true }), page([], { nextCursor: 'inconsistent' }), page([], { hasMore: 'false' }),
    page([], { truncated: true }), page([{ ...record, start: '2030-06-18T09:00' }]),
    page([{ ...record, start: '2030-02-30T09:00Z' }]), page([{ ...record, end: record.start }])
  ]) await assert.rejects(listDingEvents(mock([structured(reply)]), span), /查询失败/)
  const again = structured(page([record], { hasMore: true, nextCursor: 'again' }))
  const session = mock([again, again])
  await assert.rejects(listDingEvents(session, span), /分页不完整/)
  assert.equal(session.calls.length, 2)
  const many = mock(Array.from({ length: 21 }, (_, i) => structured(page([], { hasMore: true, nextCursor: String(i) }))))
  await assert.rejects(listDingEvents(many, span), /分页不完整/)
  assert.equal(many.calls.length, 20)
})

test('使用明确的钉钉字段创建一次，准点提醒不丢失，不发送无关字段', async () => {
  const session = mock([textOnly({ success: true, result: { id: 'event-1', description: '不应返回' } })])
  const result = await createDingEvent(session, {
    ...event, note: '简单记录', location: '办公室', advanceMinutes: 0, attendees: ['A']
  })
  assert.deepEqual(result, { id: 'event-1' })
  assert.deepEqual(session.calls, [{ name: create.name, args: {
    summary: event.title, startDateTime: '2030-06-18T09:00:00+08:00', endDateTime: '2030-06-18T09:30:00+08:00',
    description: '简单记录', location: '办公室', reminders: [{ minutes: 0 }]
  } }])
})

test('嵌套日期对象只按当前工具字段发送，明确成功缺少编号交给上层回读', async () => {
  const zoned = shape({ dateTime: str, timeZone: str })
  const nested = { ...create, inputSchema: shape({ summary: str, start: zoned, end: zoned }) }
  const session = mock([structured({ success: true, result: {} })], [nested])
  assert.deepEqual(await createDingEvent(session, event), { id: null })
  assert.deepEqual(session.calls[0].args, {
    summary: event.title,
    start: { dateTime: '2030-06-18T09:00:00+08:00', timeZone: 'Asia/Shanghai' },
    end: { dateTime: '2030-06-18T09:30:00+08:00', timeZone: 'Asia/Shanghai' }
  })
})

test('时间跨年保留毫秒，未明确允许准点的服务仅接受正提前量', async () => {
  const tool = structuredClone(create)
  tool.inputSchema.properties.timeZone = { type: ['string', 'null'] }
  const field = tool.inputSchema.properties.reminders.items.properties.minutes
  delete field.minimum
  assert.equal(acceptsDingAdvance([tool], 0), false)
  assert.equal(acceptsDingAdvance([tool], 5), true)
  assert.equal(acceptsDingAdvance([tool], 1441), false)
  assert.equal(acceptsDingAdvance([tool], undefined), true)
  field.enum = [0, 15]
  assert.equal(acceptsDingAdvance([tool], 0), true)
  assert.equal(acceptsDingAdvance([tool], 5), false)
  const session = mock([structured({ success: true, result: { id: 'e' } })], [tool])
  const start = Date.parse('2030-12-31T23:59:01.456+08:00')
  await createDingEvent(session, { title: '跨年', start, end: start + 60000, advanceMinutes: 15 })
  const args = session.calls[0].args
  assert.equal(args.timeZone, 'Asia/Shanghai')
  assert.equal(Date.parse(args.startDateTime), start)
  assert.equal(args.endDateTime, '2031-01-01T00:00:01.456+08:00')
  assert.deepEqual(args.reminders, [{ minutes: 15 }])
})

test('能力不足或参数非法时拒绝创建，不静默丢弃请求选项', async () => {
  const bare = { ...create, inputSchema: shape({ summary: str, startDateTime: str, endDateTime: str }) }
  const session = mock([], [bare])
  for (const args of [{ note: '备注' }, { location: '位置' }, { advanceMinutes: 0 }, { end: event.start }]) {
    await assert.rejects(createDingEvent(session, { ...event, ...args }))
  }
  session.tools = [create]
  for (const advanceMinutes of [-5, '1', null, 0.5, 1441]) {
    await assert.rejects(createDingEvent(session, { ...event, advanceMinutes }))
  }
  assert.equal(session.calls.length, 0)
})

test('伪成功、远程异常及冲突回执不泄露敏感信息，也不重试写入', async () => {
  const response = { success: true, result: { eventId: 'e1' } }
  for (const bad of [
    new Error('private-key'), { isError: true, ...textOnly(response) },
    { content: [{ type: 'text', text: 'private-key' }] },
    structured({ result: { id: 'e1' } }), structured({ success: 'true' }),
    structured({ ...response, success: false, error: 'private-key' }),
    structured({ ...response, result: { success: false, id: 'e1' } }),
    structured({ ...response, result: { eventId: 'e1', id: 'e2' } }),
    structured({ ...response, code: 403 }), structured({ ...response, result: false }),
    { ...structured(response), ...textOnly({ success: false, errorMsg: 'private-key' }) }
  ]) {
    const session = mock([bad])
    await assert.rejects(createDingEvent(session, event), err =>
      err.message.includes('未确认') && !err.message.includes('private-key'))
    assert.equal(session.calls.length, 1)
  }
  await assert.rejects(listDingEvents(mock([new Error('private-key')]), span),
    err => err.message.includes('查询失败') && !err.message.includes('private-key'))
})
