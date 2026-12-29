import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { channelState, publicChannel, configureDing, selectedSession, sameSelection, dingLocalStatus } from '../lib/channel.mjs'
import { saveConfig, configPath } from '../lib/config.mjs'
import { addDingReminder } from '../lib/ding-calendar.mjs'
import { sanitize } from '../lib/log.mjs'

const user = 'u_offline'
const request = { provider:'dingtalk', ding_mode:'caldav', ding_username:user, ding_password:'fixture-only', ding_auto_add:true }
const unchanged = { provider:'dingtalk', ding_mode:'caldav' }
const envName = 'DSH_DINGTALK_CALENDAR_MCP_URL'
const sampleUrl = 'https://mcp-gw.dingtalk.com/mserver/calendar?key=' + 'mock-only'

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'dav-settings-'))
  const old = process.env
  process.env = { ...old, DSH_HOME:home, [envName]:'', DSH_ICLOUD_APPLE_ID:'', DSH_ICLOUD_APP_PASSWORD:'' }
  t.after(() => { process.env = old; rmSync(home,{recursive:true,force:true}) })
  const context = { requests:[], writable:true, disk:()=>readFileSync(configPath(),'utf8') }
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    context.requests.push(init.method)
    if (context.offline || init.method !== 'PROPFIND' || url !== 'https://calendar.dingtalk.com/dav/'+user+'/primary/') {
      throw Error('Simulated error ' + request.ding_password)
    }
    assert.equal(init.headers.Depth,'0')
    assert.doesNotMatch(init.body,/calendar-data/)
    if(context.status) return new Response(request.ding_password+' '+user, {status:context.status})
    context.beforeReply?.()
    const acl = context.writable === null ? '' : '<d:current-user-privilege-set><d:privilege><d:read/></d:privilege>'
      + (context.writable ? '<d:privilege><d:bind/></d:privilege>' : '') + '</d:current-user-privilege-set>'
    return new Response('<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">'
      + '<d:response><d:href>/dav/'+user+'/primary/</d:href><d:propstat><d:prop>'
      + '<d:resourcetype><c:calendar/></d:resourcetype>'+acl+'</d:prop>'
      + '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>',{status:207})
  })
  return context
}

test('个人连接只检查主日历，区分只读、未声明写权限及已声明写权限',async t=>{
  const c=setup(t)
  assert.equal(publicChannel().ding_mode,null)
  for(const writable of [null,true,false]){
    c.writable=writable
    const reply=await configureDing(request,false)
    assert.equal(reply.ok,writable!==false)
    if(reply.ok)assert.equal(reply.writable,writable)
    assert.equal((await configureDing({...request,ding_auto_add:false},false)).ok,true)
  }
  assert.equal(existsSync(configPath()),false)
  assert.deepEqual(c.requests,Array(6).fill('PROPFIND'))
})

test('连接排查区分凭据、授权、限流、临时故障和协议错误，从不返回服务器正文',async t=>{
  const c=setup(t)
  for (const [status, hint] of [[401,/专用凭据/],[403,/拒绝访问/],[404,/找不到主日历/],
    [429,/过于频繁/],[502,/暂时不可用/],[200,/无法识别/],[207,/无法识别/]]) {
    c.status=status
    const response=await configureDing(request,true)
    assert.equal(response.ok,false)
    assert.match(response.reason,hint)
    assert.doesNotMatch(JSON.stringify(response),/fixture-only|u_offline/)
  }
  c.offline=true
  assert.match((await configureDing(request,false)).reason,/网络连接/)
  assert.deepEqual(c.requests,Array(8).fill('PROPFIND'))
  assert.equal(existsSync(configPath()),false)
})

test('拒绝跨类型参数、明文写入和不完整凭据，不向远端发送',async t=>{
  const c=setup(t)
  for(const patch of [{ding_url:sampleUrl},{ding_username:''},{ding_password:''},{ding_auto_add:'true'},
    {ding_username:'../user'},{ding_mode:'other'},{ding_mode:'mcp'},{apple_id:'demo@example.invalid'},
    {ding_dav_dpapi:'fake'},{ding_password:123},{ding_url_dpapi:'fake'}]) {
    assert.equal((await configureDing({...request,...patch},true)).ok,false)
  }
  for(const patch of [request,{provider:'icloud',ding_password:'dummy'},{ding_username:'person'}]) {
    assert.throws(()=>saveConfig(patch))
  }
  assert.deepEqual(c.requests,[])
  assert.equal(existsSync(configPath()),false)
  assert.ok(!sanitize('/dav/'+user+'/primary/').includes(user))
})

test('连接、加密或并发核验失败不覆盖旧配置，且错误不包含用户名、密码',async t=>{
  const c=setup(t)
  saveConfig({provider:'icloud',calendar:'模拟日历'})
  const original=c.disk()
  t.mock.method(childProcess,'spawnSync',()=>{ throw Error(request.ding_password) })
  for(const offline of [true,false]){
    c.offline=offline
    const reply=await configureDing(request,true)
    assert.equal(reply.ok,false)
    for(const part of [user,request.ding_password])assert.ok(!JSON.stringify(reply).includes(part))
    assert.equal(c.disk(),original)
  }
  c.beforeReply=()=>saveConfig({calendar:'已变更'})
  assert.equal((await configureDing(request,false)).ok,false)
  assert.equal(channelState().provider,'icloud')
})

test('Windows 受保护的个人日历和旧 MCP 可来回切换，旧客户端无法误写组织', {skip:process.platform!=='win32'},async t=>{
  const c=setup(t)
  process.env[envName]=sampleUrl
  const previous='a'.repeat(64)
  saveConfig({provider:'dingtalk',ding_env_hash:previous})
  const mcp=channelState()
  assert.equal(mcp.mode,'mcp')
  assert.equal((await configureDing(request,true)).ok,true)
  assert.equal(sameSelection(mcp),false)
  const dav=channelState()
  assert.equal(dav.mode,'caldav')
  assert.equal(publicChannel(dav).ding_has_dav,true)
  assert.equal(dingLocalStatus(dav).ok,true)
  const bytes=c.disk()
  for(const secret of [user,request.ding_password,sampleUrl]){
    assert.ok(!bytes.includes(secret))
    assert.ok(!JSON.stringify(publicChannel(dav)).includes(secret))
  }
  assert.ok(!JSON.parse(bytes).ding_env_hash)
  assert.equal(dav.envHash,previous)
  assert.equal((await configureDing(unchanged,false)).ok,true)
  assert.equal((await configureDing({provider:'dingtalk'},true)).ok,false)
  const n=c.requests.length
  c.offline=true
  assert.equal((await configureDing({...unchanged,ding_auto_add:false},true)).ok,true)
  assert.equal(channelState().autoAdd,false)
  assert.equal(c.requests.length,n)
  await assert.rejects(selectedSession(dav,true))
  assert.equal((await addDingReminder(channelState(),{},Date.parse)).paused,true)
  saveConfig({provider:'dingtalk',ding_mode:'mcp',ding_env_hash:previous})
  assert.equal(JSON.parse(c.disk()).ding_env_hash,previous)
  assert.ok(!JSON.parse(c.disk()).ding_saved_mcp)
  c.offline=false
  assert.equal((await configureDing(unchanged,true)).ok,true)
  assert.equal(channelState().mode,'caldav')
  const broken={...JSON.parse(c.disk()),ding_dav_dpapi:'not-valid'}
  writeFileSync(configPath(),JSON.stringify(broken))
  assert.equal(dingLocalStatus(channelState()).ok,false)
  assert.equal((await configureDing(unchanged,false)).ok,false)
  assert.ok(c.requests.every(m=>m==='PROPFIND'))
})
