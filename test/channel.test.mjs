// 通过完整设置路由和对话工具测双向切换，MCP 远端仅用内存模拟。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { saveConfig, configPath, loadConfig, requireCurrentCalendar } from '../lib/config.mjs'
import { logFile, sanitize } from '../lib/log.mjs'

const key = 'DUMMY-CALENDAR-TOKEN-832497'
const url = 'https://mcp-gw.dingtalk.com/mserver/mock_calendar?key=' + key
const envName = 'DSH_DINGTALK_CALENDAR_MCP_URL'
const apple = { apple_id: 'test@example.invalid', app_password:'fake-local-password', calendar:'专用测试', auto_add:false }
const ding = { provider: 'dingtalk', ding_auto_add:true }
const str = { type:'string' }, int = { type:'integer' }
const props = properties => ({type:'object',properties})
const list = { name:'list_calendar_events',inputSchema:props({startTime:int,endTime:int,limit:int,cursor:str}) }
const create = { name:'create_calendar_event', inputSchema:props({summary:str,startDateTime:str,endDateTime:str,
  location:str,description:str, reminders:{type:'array',items:props({minutes:{...int,minimum:0,maximum:1440}})}}) }
const future = Math.floor((Date.now()+86400000)/60000)*60000
const when = new Date(future).toISOString()
const event = {title:'周会',when,location:'二楼',duration_minutes:30,advance_minutes:10,note:'仅测试'}
const value = result => ({structuredContent:{success:true,result}})
function sandbox(t, {old=false, external=true}={}) {
  const home = mkdtempSync(join(tmpdir(),'remind-provider-'))
  const env = process.env
  process.env = {...env, DSH_HOME:home, DSH_ICLOUD_APPLE_ID:'', DSH_ICLOUD_APP_PASSWORD:'', [envName]:external?url:''}
  t.after(()=>{process.env=env;rmSync(home,{recursive:true,force:true})})
  if(old) saveConfig(apple)
  const ctx = { tools:new Map(), routes:new Map(), calls:[], events:[], api:[list,create], foreign:0 }
  const stub=async (endpoint, options) => {
    if(endpoint!==url){ctx.foreign++;throw Error('未预期的外部请求')}
    const msg=JSON.parse(options.body)
    ctx.calls.push(msg)
    if(ctx.offline)throw Error('Ding failure '+url)
    let result
    if(msg.method==='initialize')result={protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}}
    else if(msg.method==='notifications/initialized')return new Response(null,{status:202})
    else if(msg.method==='tools/list')result={tools:ctx.api}
    else if(msg.params.name===list.name){
      await ctx.atList?.()
      result=value({events:ctx.events,hasMore:false})
    } else if(msg.params.name===create.name){
      const a=msg.params.arguments
      const e={id:'mock-event-id',summary:a.summary,start:{dateTime:a.startDateTime},end:{dateTime:a.endDateTime},location:a.location}
      if(!ctx.delay)ctx.events.push(e)
      result=value({id:e.id})
      if(ctx.timeout)throw Error(url)
    }else throw Error('意外调用')
    return Response.json({jsonrpc:'2.0',id:msg.id,result})
  }
  t.mock.method(globalThis,'fetch',stub)
  apply({tools:{register:s=>ctx.tools.set(s.name,s)},effect:fn=>fn(),
    connection:{fetch:{register:r=>{ctx.routes.set(r.path.split('/').at(-1),r);return ()=>{}}}}})
  const clean = data => {
    const text=JSON.stringify(data)
    assert.equal(text.includes(key),false,'返回不应包含钉钉密钥')
    assert.equal(text.includes(apple.app_password),false,'返回不应包含 Apple 密码')
    return data
  }
  ctx.http=async(name,body)=>{
    const path=ctx.routes.get(name)
    const res=await path.fetch(new Request('https://host.invalid'+path.path,body?{method:'POST',body:JSON.stringify(body)}:{}))
    return clean(await res.json())
  }
  ctx.run=async(name,args={})=>clean(await ctx.tools.get('icloud_'+name).execute(args))
  ctx.writes=()=>ctx.calls.filter(c=>c.params?.name===create.name)
  ctx.activate=async()=>assert.equal((await ctx.http('config',ding)).ok,true)
  t.after(()=>assert.equal(ctx.foreign,0,'禁止访问第二个日历'))
  return ctx
}

test('首次接入只发现能力，保存前不选定，接入凭据不回显也不写入日志',async t=>{
  const c=sandbox(t)
  const initial=await c.http('config')
  assert.equal(initial.provider,null)
  assert.equal((await c.run('remind', event)).ok,false)
  assert.equal(c.calls.length,0)
  const probed=await c.http('test',{provider:'dingtalk'})
  assert.equal(probed.capabilities.alarm,true)
  assert.equal((await c.http('config')).provider,null)
  await c.activate()
  assert.equal(c.calls.some(m=>m.method==='tools/call'),false)
  assert.equal((await c.run('remind_setup')).provider,'dingtalk')
  assert.equal((await c.run('calendars')).writeTarget,'钉钉默认日历')
  for(const path of [configPath(),logFile()])if(existsSync(path))assert.equal(readFileSync(path,'utf8').includes(key),false)
  assert.equal(sanitize(url).includes(key),false)
})

test('旧版 iCloud 无需重新配置，切换保留偏好并阻止旧工具和侧栏跨渠道写入',async t=>{
  const c=sandbox(t,{old:true})
  const snapshot=loadConfig()
  assert.equal((await c.http('config')).provider,'icloud')
  assert.equal((await c.run('remind',event)).paused,true)
  assert.equal((await c.http('config',{...ding,apple_id:'hijack'})).ok,false)
  assert.equal((await c.http('config',{provider:'nope'})).ok,false)
  assert.equal((await c.http('config',{...ding,ding_url:'https://example.invalid/'})).ok,false)
  assert.equal(c.calls.length,0)
  await c.activate()
  assert.throws(()=>requireCurrentCalendar(snapshot),{code:'CALENDAR_CHANGED'})
  const n=c.calls.length
  for(const action of ['done','remove'])assert.equal((await c.run(action,{...event,confirmed:true})).blocked,true)
  for(const path of ['delete','reset','skip','complete'])assert.equal((await c.http(path,{confirmed:true})).ok,false)
  assert.equal((await c.run('remind',{...event,provider:'icloud'})).blocked,true)
  assert.equal((await c.http('config',{provider:'icloud',apple_id:'other@example.invalid'})).ok,false)
  assert.equal((await c.http('config',{provider:'icloud'})).config.provider,'icloud')
  assert.equal(loadConfig().appPassword,apple.app_password)
  assert.equal(loadConfig().autoAdd,false)
  assert.equal((await c.run('remind',{...event,provider:'dingtalk'})).blocked,true)
  assert.equal(c.calls.length,n)
})

test('钉钉单次新增先查重，核对 ID 与起止时间后才报成功，侧栏和搜索只读',async t=>{
  const c=sandbox(t)
  await c.activate()
  const result=await c.run('remind',{...event,provider:'dingtalk'})
  assert.equal(result.verified,true)
  assert.equal(result.whenIso,when)
  assert.deepEqual(c.calls.filter(m=>m.method==='tools/call').map(m=>m.params.name),[list.name,create.name,list.name])
  const args=c.writes()[0].params.arguments
  assert.equal(Date.parse(args.startDateTime),future)
  assert.equal(Date.parse(args.endDateTime),future+1800000)
  assert.deepEqual(args.reminders,[{minutes:10}])
  assert.equal(args.location,'二楼')
  assert.equal(args.description,event.note)
  assert.equal('attendees' in args,false)
  assert.equal((await c.run('remind',event)).existing,true)
  assert.equal((await c.run('remind',{...event,duration_minutes:60})).ok,false)
  c.events.push({...c.events[0],id:'other',summary:'外部日程',location:'三楼'})
  const panel=await c.http('items')
  assert.equal(panel.readOnly,true)
  assert.equal(panel.week.items[0].concurrent,2)
  assert.equal((await c.http('summary')).upcoming7d,2)
  assert.equal((await c.run('upcoming',{keyword:'二楼'})).count,1)
  assert.equal((await c.run('upcoming',{check_when:when})).count,2)
  assert.equal(c.writes().length,1)
})

test('不支持的重复、提前量及混合配置不能静默降级，离线也可暂停',async t=>{
  const c=sandbox(t)
  await c.activate()
  assert.equal((await c.run('remind',{...event,repeat:'workday'})).ok,false)
  const excessive=await c.run('remind',{...event,advance_minutes:2000})
  assert.equal(excessive.ok,false)
  assert.equal(excessive.uncertain,undefined)
  c.api=[list,{...create,inputSchema:props({summary:str,startDateTime:str,endDateTime:str})}]
  assert.equal((await c.run('remind',event)).ok,false)
  assert.equal((await c.run('remind',{title:'定时',when,advance_minutes:10})).ok,false)
  assert.equal(c.writes().length,0)
  c.offline=true
  assert.equal((await c.http('config',{...ding,ding_auto_add:false})).ok,true)
  assert.equal((await c.run('remind',event)).paused,true)
  assert.equal((await c.http('config',ding)).ok,false)
  assert.equal((await c.run('remind',event)).paused,true)
})

test('并行请求只有一个写入，云端未回读或失败时不重复提交',async t=>{
  const c=sandbox(t)
  await c.activate()
  c.delay=true
  const both=await Promise.all([c.run('remind',event),c.run('remind',event)])
  assert.ok(both.some(r=>r.pending))
  assert.ok(both.some(r=>r.uncertain))
  assert.equal((await c.run('remind',event)).uncertain,true)
  assert.equal(c.writes().length,1)
  c.timeout=true
  const other={...event,title:'故障'}
  assert.equal((await c.run('remind',other)).uncertain,true)
  assert.equal((await c.run('remind',other)).uncertain,true)
  assert.equal(c.writes().length,2)
})

test('查重期间切回 iCloud 或外部地址变动时不会发起钉钉写入',async t=>{
  const c=sandbox(t,{old:true})
  await c.activate()
  process.env[envName]=url+'2'
  assert.equal((await c.run('remind',event)).ok,false)
  process.env[envName]=url
  c.atList=()=>saveConfig({provider:'icloud'})
  assert.equal((await c.run('remind',event)).ok,false)
  assert.equal(c.writes().length,0)
  assert.equal((await c.http('config')).provider,'icloud')
})

test('只读钉钉服务可用，外部密钥改变后必须重新验证',async t=>{
  const c=sandbox(t)
  c.api=[list]
  const view={...ding,ding_auto_add:false}
  assert.equal((await c.http('test',view)).ok,true)
  assert.equal((await c.http('config',ding)).ok,false)
  assert.equal((await c.http('config',view)).ok,true)
  assert.equal((await c.run('remind',event)).paused,true)
  assert.equal((await c.run('upcoming')).ok,true)
  process.env[envName]='invalid'
  assert.equal((await c.http('config',view)).ok,false)
  assert.equal((await c.run('remind_setup')).configured,false)
  delete process.env[envName]
  const paused=await c.http('config',view)
  assert.equal(paused.ok,true)
  assert.equal(paused.config.ding_auto_add,false)
  assert.equal(paused.config.ok,false)
  assert.equal(c.writes().length,0)
})

test('环境提供的 Apple 账号或密码与表单冲突时不调用网络',async t=>{
  const c=sandbox(t,{old:true})
  process.env.DSH_ICLOUD_APPLE_ID='first@example.invalid'
  for(const path of ['config','test']) {
    assert.equal((await c.http(path,{provider:'icloud',apple_id:'other@example.invalid',app_password:'new'})).ok,false)
  }
  process.env.DSH_ICLOUD_APP_PASSWORD='dummy-env'
  assert.equal((await c.http('config',{provider:'icloud',app_password:'new'})).ok,false)
  assert.equal(c.calls.length,0)
})

test('Windows 设置页粘贴地址后仅保存 DPAPI 密文，切换再切回无需重填',{skip:process.platform!=='win32'},async t=>{
  const c=sandbox(t,{old:true,external:false})
  const saved=await c.http('config',{...ding,ding_url:url})
  assert.equal(saved.ok,true)
  assert.equal(saved.config.ding_protected,true)
  assert.equal(saved.config.ding_env,false)
  const disk=readFileSync(configPath(),'utf8')
  assert.equal(disk.includes(key),false)
  assert.ok(JSON.parse(disk).ding_url_dpapi)
  assert.equal((await c.http('config',{provider:'icloud'})).ok,true)
  await c.activate()
  assert.equal((await c.run('remind',event)).verified,true)
  assert.equal(c.writes().length,1)
})
