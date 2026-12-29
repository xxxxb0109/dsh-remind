import test from 'node:test'
import assert from 'node:assert/strict'
import { openDingDav } from '../lib/ding-dav.mjs'
import { pluginLifetime } from '../lib/lifetime.mjs'

const fake = { username: 'u_offline', password: 'fixture-only' }
const root = '/dav/u_offline/primary/'
const path = 'https://calendar.dingtalk.com' + root
const start = Date.parse('2099-01-01T01:00:00Z')
const input = { title: '离线,样例;甲\\乙', start, end: start + 30 * 60000, location: '模拟地点', note: '内部备注\r\nATTENDEE:禁止' }
const window = { from: start - 60000, to: start + 60000 }
const report = body => new Response(`<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${body}</d:multistatus>`, { status: 207 })
const row = (resource, data) => `<d:response><d:href>${root}${resource}</d:href><d:propstat><d:prop>${data}</d:prop>`
  + '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'
const safe = err => !/fixture-only|u_offline|离线|内部备注/.test(String(err))
function mock(opts = {}) {
  const requests = []
  const store = new Map()
  const fetchImpl = async (url, options) => {
    requests.push({ url, ...options })
    const { method, body } = options
    const key = url.slice(path.length).replace(/\.ics$/, '')
    if (opts[method]) return opts[method](url, options, store)
    if (method === 'PROPFIND') return report(row('', '<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>'))
    if (method === 'REPORT') return report([...store].map(([id, value]) =>
      row(id, `<c:calendar-data><![CDATA[${value}]]></c:calendar-data>`)).join(''))
    if (method === 'PUT') {
      store.set(key, body)
      return new Response(null, { status: 201 })
    }
    if (method === 'GET' && store.has(key)) return new Response(store.get(key))
    throw Error('unexpected')
  }
  const dav = openDingDav(fake, { fetchImpl, writing: opts.writing ?? true, guard: opts.guard })
  return { requests, store, dav }
}

test('探测仅请求集合属性，默认只读，路径和重定向严格限制', async () => {
  for (const name of ['../other','u_x/y','u_x?key','u_x:bad','u_x\\bad','a\r\nb','']) {
    assert.throws(() => openDingDav({ ...fake, username: name }, { fetchImpl: async () => assert.fail() }), safe)
  }
  const { requests, dav } = mock({ writing: false })
  assert.deepEqual(await dav.probe(), { ok: true, readOnly: true, writable: null })
  await assert.rejects(dav.create(input), safe)
  assert.equal(requests.length, 1)
  const [req] = requests
  assert.equal(req.url, path)
  assert.equal(req.method, 'PROPFIND')
  assert.equal(req.headers.Depth, '0')
  assert.equal(req.redirect, 'error')
  assert.doesNotMatch(req.body, /calendar-data|displayname/i)
  const redirect = mock({ PROPFIND: () => Response.redirect('https://example.invalid/') })
  await assert.rejects(redirect.dav.probe(), safe)
  assert.equal(redirect.requests.length, 1)
})

test('创建前查重，UUID、UTC、.ics、条件头和 UID 回读匹配。再次调用无重复写入', async () => {
  const { requests, dav } = mock()
  const result = await dav.create(input)
  assert.equal(result.verified, true)
  assert.equal(result.hasAlarm, false)
  assert.deepEqual(requests.map(x => x.method), ['PROPFIND','REPORT','PUT','GET'])
  const [, search, put, get] = requests
  assert.match(search.body, /time-range start="20990101T005900Z" end="20990101T010100Z"/)
  assert.match(result.id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/)
  assert.equal(put.headers['If-None-Match'], '*')
  assert.equal(put.headers['Content-Type'], 'text/calendar; charset=utf-8')
  assert.equal(put.url, path + result.id + '.ics')
  assert.equal(get.url, path + result.id)
  assert.ok(put.body.includes('UID:' + result.id + '\r\n'))
  assert.match(put.body, /DTSTART:20990101T010000Z\r\nDTEND:20990101T013000Z/)
  assert.doesNotMatch(put.body, /TZID|VTIMEZONE|VALARM|^ATTENDEE:/m)
  const list = await dav.list(window)
  assert.equal(list[0].title, input.title)
  assert.equal(list[0].location, input.location)
  assert.doesNotMatch(JSON.stringify(list), /内部备注/)
  assert.equal((await dav.create(input)).existing, true)
  assert.equal((await dav.create({ ...input, location: '另一个地点' })).conflict, true)
  assert.equal(requests.filter(r => r.method === 'PUT').length, 1)
  assert.ok(requests.every(r => r.url.startsWith(path) && r.redirect === 'error'))
})

test('备注在回读中丢失或被替换，不能报成功，也不重试或泄露正文', async () => {
  for (const [index, replacement] of ['', 'DESCRIPTION:服务端其他内容\r\n'].entries()) {
    const { dav, requests } = mock({
      GET: (_,__,store) => new Response([...store.values()][0].replace(/^DESCRIPTION:[^\r\n]*\r\n/m, replacement)),
    })
    const args = { ...input, title:'核验备注' + index }
    const receipt = await dav.create(args)
    assert.deepEqual(receipt,{ ok:false, uncertain:true, serverCreated:true, verified:false })
    assert.deepEqual(await dav.create(args),receipt)
    assert.equal(requests.filter(r=>r.method==='PUT').length,1)
  }
})

test('同名同时日程的备注不一致时拒绝冒认，比较兼容转义、长行和跨平台换行',async () => {
  const { dav, requests } = mock()
  const args = { ...input, title:'核对已有日程', note:'内部备注,;\\甲\r\n'+'多行日程'.repeat(60) }
  assert.equal((await dav.create(args)).verified,true)
  assert.equal((await dav.create({...args,note:args.note.replace('\r\n','\n')})).existing,true)
  const mismatch = await dav.create({...args,note:'内部备注的其他版本'})
  assert.deepEqual(mismatch,{ok:false,existing:true,conflict:true})
  const seen = await dav.list(window)
  assert.doesNotMatch(JSON.stringify(seen),/备注|多行日程|note|description/i)
  assert.equal(requests.filter(r=>r.method==='PUT').length,1)
})

test('回读兼容带后缀资源，服务端自动附加闹铃和上海时区时据实报告', async () => {
  const { dav, requests } = mock({
    GET(url, _, store) {
      if (!url.endsWith('.ics')) return new Response(null, { status: 404 })
      return new Response([...store.values()][0]
        .replace('DTSTART:20990101T010000Z','DTSTART;TZID=Asia/Shanghai:20990101T090000')
        .replace('DTEND:20990101T013000Z','DTEND;TZID=Asia/Shanghai:20990101T093000')
        .replace('END:VEVENT','BEGIN:VALARM\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT'))
    },
  })
  const receipt = await dav.create({ ...input, title: '服务端默认闹铃' })
  assert.equal(receipt.verified, true)
  assert.equal(receipt.hasAlarm, true)
  assert.deepEqual(requests.map(r=>r.method), ['PROPFIND','REPORT','PUT','GET','GET'])
})

test('异常、失败状态、超限、设置变更和错误回执不得泄漏凭据或重复提交', async () => {
  const problem = () => { throw Error('fixture-only u_offline 离线 内部备注') }
  for (const opts of [
    { REPORT: problem }, { guard: problem },
    { REPORT: () => report(row('one', '<d:error/>')) },
    { REPORT: () => report('x'.repeat(2 * 1024 * 1024)) },
    { REPORT: () => new Response('fixture-only', { status: 429 }) },
  ]) {
    const { dav, requests } = mock(opts)
    await assert.rejects(dav.create(input), safe)
    assert.ok(!requests.some(r=>r.method === 'PUT'))
  }
  let count = 0
  for (const opts of [
    { PUT: problem }, { PUT: () => new Response(null, { status: 412 }) },
    { GET: (_,__,store) => new Response([...store.values()][0].replace(/^UID:.*$/m, 'UID:wrong')) },
    { GET: problem },
  ]) {
    const { dav, requests } = mock(opts)
    const args = { ...input, title: '离线模拟' + count++ }
    const receipt = await dav.create(args)
    assert.equal(receipt.uncertain,true)
    assert.equal(Boolean(receipt.serverCreated),Boolean(opts.GET))
    assert.deepEqual(await dav.create(args),receipt)
    assert.equal(requests.filter(r=>r.method === 'PUT').length, 1)
  }
})

test('通用适配器仅列举和单次创建，拒绝额外参加者、重复和删除操作', async () => {
  const { dav, requests } = mock()
  const args = { summary: '适配器', startDateTime: '2099-01-01T09:00:00+08:00', endDateTime:'2099-01-01T09:30:00+08:00' }
  await assert.rejects(dav.call('delete_calendar_event', {}), safe)
  await assert.rejects(dav.call('create_calendar_event', { ...args, attendees:['x'] }), safe)
  await assert.rejects(dav.call('create_calendar_event', { ...args, startDateTime:'2099-02-30T09:00:00Z' }), safe)
  await assert.rejects(dav.call('list_calendar_events', { ...window, cursor:'x' }), safe)
  await assert.rejects(dav.create({ ...input, repeat:'daily' }), safe)
  assert.equal(requests.length, 0)
  const created = await dav.call('create_calendar_event', args)
  const result = await dav.call('list_calendar_events', { startTime: window.from, endTime: window.to })
  assert.equal(result.structuredContent.result.events[0].id, created.structuredContent.result.id)
  assert.equal(result.structuredContent.result.events[0].start, start)
})

test('权限明确时要求可读且能新增，无法读取、只读和非日程集合禁止创建', async () => {
  const type = '<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>'
  const acl = (...permissions) => '<d:current-user-privilege-set>'
    + permissions.map(p => '<d:privilege><d:' + p + '/></d:privilege>').join('')
    + '</d:current-user-privilege-set>'
  const grant = data => mock({ PROPFIND: () => report(row('', data)) })
  const reader = grant(type + acl('read','write-content'))
  assert.equal((await reader.dav.probe()).writable, false)
  await assert.rejects(reader.dav.create(input), safe)
  assert.ok(reader.requests.every(r => r.method === 'PROPFIND'))
  for (const attr of [acl('all'), type + acl('bind'), type + '<c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>']) {
    await assert.rejects(grant(attr).dav.probe(), safe)
  }
  const writer = grant(type + acl('read','bind') + '<c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>')
  assert.equal((await writer.dav.probe()).writable, true)
  assert.equal((await writer.dav.probe()).tasks, false)
  const both = grant(type+'<c:supported-calendar-component-set><c:comp name="VEVENT"/><c:comp name="VTODO"/></c:supported-calendar-component-set>')
  assert.equal((await both.dav.probe()).tasks,true)
  assert.equal(both.requests.length,1)
  const unrelated=grant(type+'<c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set><c:comp name="VTODO"/>')
  assert.equal((await unrelated.dav.probe()).tasks,false)
  const optional = '<d:propstat><d:prop><d:current-user-privilege-set/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>'
  const unknown = mock({ PROPFIND: () => report(row('', type).replace('</d:response>', optional + '</d:response>')) })
  assert.equal((await unknown.dav.probe()).writable, null)
})

test('同键并发和回读后索引延迟均不再写入，异步 guard 撤销后禁止提交', async () => {
  const args = { ...input, title: '并发离线' }
  const { dav, requests, store } = mock()
  const [a,b] = await Promise.all([dav.create(args), dav.create({ ...args, title: ' 并发离线 ' })])
  assert.equal(a.verified, true)
  assert.equal(b.uncertain, true)
  store.clear()
  assert.equal((await dav.create(args)).uncertain, true)
  assert.equal(requests.filter(r => r.method === 'PUT').length, 1)
  let allowed = true
  const blocked = mock({ guard: async () => allowed, REPORT: () => { allowed = false; return report('') } })
  await assert.rejects(blocked.dav.create({ ...input, title: '撤销授权' }), safe)
  assert.deepEqual(blocked.requests.map(r => r.method), ['PROPFIND','REPORT'])
})

test('两种 GET 路径均不可用时只用一次 calendar-multiget 按 UID 回读', async () => {
  const { dav, requests } = mock({
    GET: () => new Response(null, { status:405 }),
    REPORT: (_, { body }, store) => {
      if (!body.includes('calendar-multiget')) return report('')
      const [[id,ics]] = store
      assert.ok(body.includes('<d:href>' + root + id + '</d:href>'))
      return report(row(id, '<c:calendar-data><![CDATA[' + ics + ']]></c:calendar-data>'))
    }
  })
  const receipt = await dav.create({ ...input, title:'只允许批量读取' })
  assert.equal(receipt.verified, true)
  assert.deepEqual(requests.map(r=>r.method), ['PROPFIND','REPORT','PUT','GET','GET','REPORT'])
})

test('单条核对找不到无后缀资源时，仅按原写入路径再读一次，不重发或扩大范围', async () => {
  for (const mode of ['missing', 'empty', 'denied', 'foreign', 'wrongUid']) {
    const { dav, requests } = mock({
      GET: () => new Response(null, { status:405 }),
      REPORT: (_, { body }, store) => {
        if (!body.includes('calendar-multiget')) return report('')
        const [[id, ics]] = store
        if (body.includes('<d:href>' + root + id + '.ics</d:href>')) {
          const content = mode === 'wrongUid' ? ics.replace('UID:' + id, 'UID:other') : ics
          return report(row(id + '.ics', '<c:calendar-data><![CDATA[' + content + ']]></c:calendar-data>'))
        }
        if (mode === 'empty') return report('')
        const resource = mode === 'foreign' ? 'other' : id
        const status = mode === 'denied' ? '403 Forbidden' : '404 Not Found'
        return report('<d:response><d:href>' + root + resource + '</d:href><d:status>HTTP/1.1 ' + status + '</d:status></d:response>')
      }
    })
    const args = { ...input, title: '核对原路径 ' + mode }
    const receipt = await dav.create(args)
    const blocked = ['denied', 'foreign'].includes(mode)
    assert.equal(receipt.verified, !blocked && mode !== 'wrongUid')
    if (!receipt.verified) {
      assert.equal(receipt.serverCreated,true)
      assert.deepEqual(await dav.create(args),receipt)
    }
    assert.equal(requests.filter(r => r.method === 'PUT').length,1)
    assert.equal(requests.filter(r => r.method === 'REPORT' && r.body.includes('calendar-multiget')).length, blocked ? 1 : 2)
    assert.equal(requests.filter(r => r.method === 'REPORT' && r.body.includes('calendar-query')).length,1)
  }
})

test('已展开实例按上海时区筛选，排除取消项，未知时区、未展开重复和错误响应均中止', async () => {
  const { dav, requests, store } = mock()
  const event = (day, extra = '') => ['BEGIN:VEVENT','UID:series','SUMMARY:例会',
    'RECURRENCE-ID:2099010' + day + 'T010000Z',
    'DTSTART;TZID="Asia/Shanghai":2099010' + day + 'T090000',
    'DTEND;TZID="Asia/Shanghai":2099010' + day + 'T093000',extra,'END:VEVENT'].join('\r\n')
  const calendar = text => 'BEGIN:VCALENDAR\r\n' + text + '\r\nEND:VCALENDAR'
  store.set('series', calendar([event(1),event(2,'STATUS:CANCELLED'),event(3)].join('\r\n')))
  const rows = await dav.list({ from: window.from, to: start + 3 * 86400000 })
  assert.deepEqual(rows.map(r => r.start), [start, start + 2 * 86400000])
  assert.match(requests[0].body, /<c:expand /)
  for (const bad of [event(1,'RRULE:FREQ=DAILY'),event(1).replace('Asia/Shanghai','Nowhere'),event(1,'RDATE:20990104T010000Z')]) {
    store.set('series', calendar(bad))
    await assert.rejects(dav.create({ ...input, title:'禁止误判为空' }), safe)
  }
  assert.ok(!requests.some(r => r.method === 'PUT'))
  await assert.rejects(dav.list({ from:start, to:start+32*86400000 }), safe)
  const empty = mock({ REPORT: () => new Response('<d:multistatus xmlns:d="DAV:"/>', { status:207 }) })
  assert.deepEqual(await empty.dav.list(window), [])
})

test('全天日期按中国零点处理，区间两端采用半开边界，拒绝错误路径和截断结果', async () => {
  const { dav, store } = mock()
  const midnight = Date.parse('2099-01-01T00:00:00+08:00')
  store.set('day', ['BEGIN:VCALENDAR','BEGIN:VEVENT','UID:day','SUMMARY:全天',
    'DTSTART;VALUE=DATE:20990101','END:VEVENT','END:VCALENDAR'].join('\n'))
  const [day] = await dav.list(window)
  assert.equal(day.start, midnight)
  assert.equal(day.end, midnight+86400000)
  assert.deepEqual(await dav.list({ from:midnight-60000, to:midnight }), [])
  assert.deepEqual(await dav.list({ from:day.end, to:day.end+60000 }), [])
  for (const body of [row('x','').replace(root, 'https://example.invalid/'), row('x','').slice(0,-10),row('x','').replace('200 OK','403 Forbidden')]) {
    const bad = mock({ REPORT: () => report(body) })
    await assert.rejects(bad.dav.list(window), safe)
    assert.equal(bad.requests.length, 1)
  }
})

test('探测兼容主日历末尾缺少斜杠，拒绝跨账号和查询参数', async () => {
  const probe = href => mock({ PROPFIND: () => report(row('', '<d:resourcetype><c:calendar/></d:resourcetype>').replace(root,href)) }).dav.probe()
  for (const href of [root.slice(0,-1),path.slice(0,-1)]) assert.equal((await probe(href)).ok, true)
  for (const href of [root+'?key=no',root.replace('offline','x'),path+'event']) await assert.rejects(probe(href),safe)
})

test('没有结束时间的瞬时事项保留在起始边界，同名同时也应阻止重复提交', async () => {
  const { dav, store, requests } = mock()
  store.set('point', ['BEGIN:VCALENDAR','BEGIN:VEVENT','UID:point','SUMMARY:打卡',
    'DTSTART:20990101T010000Z','END:VEVENT','END:VCALENDAR'].join('\r\n'))
  const [point] = await dav.list({from:start,to:start+60000})
  assert.equal(point.end, start)
  assert.deepEqual(await dav.list({from:start-60000,to:start}),[])
  assert.deepEqual(await dav.list({from:start+1000,to:start+60000}),[])
  assert.equal((await dav.create({...input,title:'打卡'})).conflict,true)
  assert.ok(!requests.some(r=>r.method==='PUT'))
})

test('能识别以时长表示的日程，拒绝冲突的截止字段和无效时长', async () => {
  const { dav, store, requests } = mock()
  const put = (dur, allDay=false) => store.set('duration', ['BEGIN:VCALENDAR','BEGIN:VEVENT','UID:duration',
    'SUMMARY:离线时长',allDay?'DTSTART;VALUE=DATE:20990101':'DTSTART:20990101T010000Z',
    'DURATION:'+dur,'END:VEVENT','END:VCALENDAR'].join('\r\n'))
  for (const [dur,seconds] of [['PT1H15M',4500],['P1DT2H3M4S',93784],['+PT30S',30],['P1W',604800],['P2D',172800]]) {
    put(dur,dur==='P2D')
    const [row] = await dav.list(window)
    assert.equal(row.end-row.start,seconds*1000)
  }
  for(const dur of ['P','PT','P2DT','-PT1M','PT0S','PT1H30S','P1W1D','PT1H\r\nDTEND:20990101T020000Z','P999999999999D']) {
    put(dur)
    await assert.rejects(dav.list(window),safe)
  }
  put('PT4H',true)
  await assert.rejects(dav.list(window),safe)
  assert.ok(!requests.some(r=>r.method==='PUT'))
})

test('卸载会中断进行中的请求。重新启用后旧查重不发起新增，已提交的日程不重放',async () => {
  for(const phase of ['REPORT','PUT']) {
    let dispose
    const old=pluginLifetime({effect:start=>{dispose=start()}})
    const started=Promise.withResolvers(), release=Promise.withResolvers()
    const {dav,requests}=mock({[phase]:async (_,options)=>{
      started.resolve(options.signal)
      await release.promise
      return phase==='PUT' ? new Response(null,{status:201}) : report('')
    }})
    const args = {...input,title:'重载模拟 '+phase}
    const pending = old.run(()=>dav.create(args))
    const signal = await started.promise
    assert.equal(signal.aborted,false)
    dispose()
    const current=pluginLifetime({})
    assert.equal(signal.aborted,true)
    release.resolve()
    if (phase==='REPORT') await assert.rejects(pending,safe)
    else assert.deepEqual(await pending,{ok:false,uncertain:true})
    assert.equal(requests.at(-1).method,phase)
    const next=mock()
    const retry=await current.run(()=>next.dav.create(args))
    assert.equal(next.requests.filter(r=>r.method==='PUT').length,phase==='REPORT'?1:0)
    assert.equal(phase==='REPORT'?retry.verified:retry.uncertain,true)
  }
})

test('在发送前最后检查时取消授权不会报待核实，也不锁住后续主动新增', async () => {
  let n = 0
  const { dav, requests } = mock({ guard: () => ++n !== 5 })
  const args = { ...input, title:'发送前停用' }
  await assert.rejects(dav.create(args),safe)
  assert.deepEqual(requests.map(r=>r.method),['PROPFIND','REPORT'])
  assert.equal((await dav.create(args)).verified,true)
  assert.equal(requests.filter(r=>r.method==='PUT').length,1)
})

test('同一会话最多 32 次请求，授权在提交后变化也不得重放', async () => {
  const { dav, requests } = mock()
  for (let i=0; i<32; i++) await dav.probe()
  await assert.rejects(dav.probe(), safe)
  assert.equal(requests.length, 32)
  let active = true
  const changed = mock({ guard: () => active, PUT: () => { active = false; return new Response(null, {status:201}) } })
  const task = { ...input, title:'提交后切换账号' }
  assert.deepEqual(await changed.dav.create(task), { ok:false, uncertain:true })
  active = true
  assert.deepEqual(await changed.dav.create(task), { ok:false, uncertain:true })
  assert.deepEqual(changed.requests.map(r => r.method), ['PROPFIND','REPORT','PUT'])
})
