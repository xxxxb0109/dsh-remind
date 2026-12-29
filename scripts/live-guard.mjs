/** 维护脚本的显式联网入口。普通导入、离线测试及未加 --live 的调用均不读账号。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig, saveConfig } from '../lib/config.mjs'

export async function runLive(run, access = 'write') {
  if (!process.argv.slice(2).includes('--live')) {
    console.error('本命令会访问真实 iCloud，默认不执行。仅对已授权的测试日历显式使用 --live。')
    return 2
  }
  const cfg = loadConfig()
  if (!cfg.ok) {
    console.error('请先在 DSH 设置页配置测试账号。')
    return 2
  }
  if (access !== 'read' && !cfg.autoAdd) {
    console.error('已暂停新增，未连接日历。')
    return 2
  }
  if (access === 'write' && !cfg.calendarHref) {
    console.error('请先在设置页核对并绑定专用测试日历，未连接日历。')
    return 2
  }

  // 临时目录仅保留偏好、缓存及测试账本。凭证由本进程经配置模块的环境变量读取。
  const keys = ['DSH_HOME', 'DSH_ICLOUD_APPLE_ID', 'DSH_ICLOUD_APP_PASSWORD']
  const original = keys.map((key) => process.env[key])
  let isolatedHome
  let status = 1
  try {
    isolatedHome = mkdtempSync(join(tmpdir(), 'dsh-ir-live-'))
    process.env.DSH_HOME = isolatedHome
    process.env.DSH_ICLOUD_APPLE_ID = cfg.appleId
    process.env.DSH_ICLOUD_APP_PASSWORD = cfg.appPassword
    saveConfig({
      calendar: cfg.calendar, calendar_href: cfg.calendarHref, auto_add: cfg.autoAdd,
      timezone: cfg.timezone, lead_minutes: cfg.leadMinutes, done_mode: cfg.doneMode,
    })
    const isolated = loadConfig()
    if (!isolated.ok || isolated.calendarHref !== cfg.calendarHref) throw new Error()
    status = (await run(isolated)) ?? process.exitCode ?? 0
  } catch {
    console.error('验收未完成，请核对测试账号、日历绑定、网络及本次测试事件。')
  } finally {
    keys.forEach((key, index) => {
      if (original[index] === undefined) delete process.env[key]
      else process.env[key] = original[index]
    })
    if (isolatedHome) {
      try { rmSync(isolatedHome, { recursive: true, force: true }) }
      catch {
        status = 1
        console.error('临时验收目录未能移除。')
      }
    }
  }
  return status
}
