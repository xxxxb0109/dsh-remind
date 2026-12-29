/** 离线检查干净的插件分发目录。只报告规则编号与行号，绝不回显命中内容。 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'

const approved = new Set([
  // 清单由维护者在核对内容后更新。禁止从未知目录自动扩充。
  '.gitignore',
  'CHANGELOG.md',
  'LICENSE',
  'README.md',
  'cordis.patch.yml',
  'docs/LICENSE-srt180.txt',
  'docs/workdays.template.csv',
  'docs/已知问题.md',
  'docs/恢复与备份.md',
  'docs/重复提醒-设计.md',
  'install.cmd',
  'install.mjs',
  'lib/agenda.mjs',
  'lib/alarms.mjs',
  'lib/cache.mjs',
  'lib/caldav.mjs',
  'lib/channel.mjs',
  'lib/client.js',
  'lib/config.mjs',
  'lib/ding-calendar.mjs',
  'lib/ding-dav.mjs',
  'lib/ding-http.mjs',
  'lib/ding-schema.mjs',
  'lib/dpapi.mjs',
  'lib/fsafe.mjs',
  'lib/holidays-2026.mjs',
  'lib/holidays-2027.mjs',
  'lib/holidays.mjs',
  'lib/index.js',
  'lib/lifetime.mjs',
  'lib/log.mjs',
  'lib/rrule.mjs',
  'lib/server.mjs',
  'lib/skips.mjs',
  'lib/workdays.mjs',
  'package.json',
  'scripts/acceptance-0.1.5.mjs',
  'scripts/acceptance-0.2.mjs',
  'scripts/acceptance-h1.mjs',
  'scripts/capture-fixture.mjs',
  'scripts/check-public.mjs',
  'scripts/check-timezone.mjs',
  'scripts/live-guard.mjs',
  'scripts/run-tests.mjs',
  'selfcheck.mjs',
  'skill/SKILL.md',
  'test/agenda.test.mjs',
  'test/cache.test.mjs',
  'test/channel.test.mjs',
  'test/client.test.mjs',
  'test/compat.test.mjs',
  'test/context.test.mjs',
  'test/contract.test.mjs',
  'test/ding-config.test.mjs',
  'test/ding-dav.test.mjs',
  'test/ding-http.test.mjs',
  'test/ding-schema.test.mjs',
  'test/done.test.mjs',
  'test/dpapi.test.mjs',
  'test/fixtures/README.md',
  'test/fixtures/apple-report.sanitized.xml',
  'test/fsafe.test.mjs',
  'test/hardening.test.mjs',
  'test/holidays.test.mjs',
  'test/install.test.mjs',
  'test/isolation.test.mjs',
  'test/log.test.mjs',
  'test/performance.test.mjs',
  'test/public.test.mjs',
  'test/rrule.test.mjs',
  'test/search.test.mjs',
  'test/security.test.mjs',
  'test/server.test.mjs',
  'test/skip.test.mjs',
  'test/timebase.test.mjs',
  'test/unit.test.mjs',
  'test/upcoming.test.mjs',
  'test/workdays-validation.test.mjs',
  'test/workdays.test.mjs',
  'uninstall.cmd',
  '介绍.html',
  '内测说明.md',
  '反馈模板.md',
])
const pinned = {
  'test/fixtures/apple-report.sanitized.xml': 'bf0301140380c480945c0f6329fa577bba250e526b6c665b4c317760682075d9',
  '介绍.html': '42060d05fbb89a83ce457041aef31aa948bf6ebd358bc3c2658eba377830bc8d',
}
const digest = text => createHash('sha256').update(text.replaceAll('\r\n','\n')).digest('hex')
const rules = [
  ['钉钉个人账号', /(?:\/dav\/(?!u_offline\/)[\w-]+\/primary(?:\/|\b)|\bu_(?!offline\b)[A-Za-z0-9_-]{5,}\b)/i],
  ['钉钉专用凭据', /["']?\bding_(?:username|password)["']?\s*[:=]\s*["'`](?!(?:fixture-only|fixture-calendar-(?:user|password)|dummy|person|\.\.\/user)["'`])[^"'`\r\n]+["'`]/i],
  ['认证头', /\b(?:Basic|Bearer)\s+[a-z0-9+_.=~/-]{8,}/i],
  ['个人目录', /(?:\b[a-z]:[\\/]+Users[\\/]+(?!fixture\b|me(?:[\\/\s"'`]|$))[^\\/\r\n:"'*?<>|`]+(?:[\\/"'`]|$)|(?:\/Users\/|\/home\/(?!['"/]))(?!fixture\b|me[\\/])[\w.-]+[\\/])/i],
  ['云密钥', /(?:\b(?:sk-|gh[pousr]_|github_pat_|xox[bpa]-|AKIA|LTAI)[A-Za-z0-9_-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b)/],
  ['远端接入地址', /mcp-gw\.dingtalk\.com\/[^"'`\s]+[?&]key=[a-z0-9~_+%-]/i],
  ['应用口令', /\b(?!abcd-efgh-ijkl-mnop\b)[a-z0-9]{4}(?:-[a-z0-9]{4}){3}\b/i],
  ['账号路径', /\/(?!12345678(?:9)?\/)\d{8,}\/(?:calendars|principal)/i],
  ['账号邮箱', /[A-Za-z0-9._%+-]+@(?!(?:example\.(?:org|com|net)|[a-z0-9.-]+\.(?:invalid|test|example)|caldav\.icloud\.com)(?![\w.-]))[a-z0-9.-]+\.[a-z]{2,}/i],
  ['密钥赋值', /["']?(?:api_?key|app_?secret|access_?token|client_?secret)["']?\s*[:=]\s*["'][^\s"']{10,}/i],
]
export function checkLine(line) {
  const types = rules.filter(([, pattern]) => pattern.test(line)).map(([type])=>type)
  for (const [value] of line.matchAll(/[A-Za-z0-9+/_-]{12,}={0,2}/g)) {
    if (value.length > 4096) continue
    const decoded = Buffer.from(value, 'base64').toString()
    if (/[\w.%+-]+@[\w.-]+\.[a-z]{2,}|[?&]key=|https?:\/\/mcp-gw\.dingtalk\.com|\bu_[\w-]{5,}:[^\s]+|\/dav\/[\w-]+\/primary\//i.test(decoded)) {
      types.push('编码凭据')
      break
    }
  }
  return types
}
export function checkPackage(root = fileURLToPath(new URL('../', import.meta.url))) {
  const errors = []
  const found = new Set()
  function visit(prefix) {
    for (const entry of readdirSync(join(root,prefix), {withFileTypes:true})) {
      const file = prefix + entry.name
      if (entry.isDirectory() && [...approved].some(item=>item.startsWith(file+'/'))) {
        visit(file+'/')
        continue
      }
      if (!entry.isFile() || !approved.has(file)) {
        errors.push('清单外的文件、目录或链接')
        continue
      }
      found.add(file)
      let text = new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(join(root,file)))
      if (Object.hasOwn(pinned,file) && digest(text)!==pinned[file]) errors.push(file+' 需重新审核样本或图片')
      if (file==='介绍.html') text = text.replace(/data:image\/png;base64,[a-z0-9+/=]+/gi,'')
      for (const [index,line] of text.split('\n').entries()) {
        const issues = checkLine(line)
        if (issues.length) errors.push(file+' 第 '+(index+1)+' 行 '+issues.join('、'))
      }
    }
  }
  visit('')
  for (const file of approved) if(!found.has(file)) errors.push('缺少 '+file)
  return {count:found.size, errors}
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const {count,errors}=checkPackage()
    if (errors.length) {
      console.error(errors.join('\n'))
      process.exitCode=1
    } else console.log('分发检查通过，已核对 '+count+' 个文件。')
  } catch {
    console.error('读取分发目录失败，请检查权限、文本编码和文件清单。')
    process.exitCode=1
  }
}

