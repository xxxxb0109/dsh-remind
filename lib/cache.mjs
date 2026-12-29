/**
 * lib/cache.mjs —— CalDAV 发现结果的本地缓存
 * ============================================================================
 * 为什么需要：每次 DSH 重启/插件更新后，内存缓存清空，第一次打开面板要重新走
 *   3 次 PROPFIND（找 principal → 找 home → 列日历）再读事件，约 2.5 秒。
 *   把"连接参数 + 日历列表"存本机，第一次打开只剩 1 次 REPORT（约 0.4 秒）。
 *
 * 隐私与安全：
 *   · **不存密码**，key 是 appleId+日历名的 SHA-256 摘要（只用于校验同一账号）
 *   · 内容只有主机名、账号路径、日历 href/名字，不含任何提醒内容
 *   · 1 小时过期；账号/日历名一变就失效
 * ============================================================================
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { stateDir } from './config.mjs'
import { writeJsonAtomic } from './fsafe.mjs'

const VERSION = 1
const TTL = 60 * 60_000 // 1 小时

export function cacheFile() {
  return join(stateDir(), 'caldav-cache.json')
}

function keyOf(appleId, calendar) {
  return createHash('sha256').update(`${appleId}\u0000${calendar}`).digest('hex').slice(0, 16)
}

/** 读缓存；版本/账号/过期任何一项不对就返回 null（回退全量发现） */
export function loadCache(appleId, calendar) {
  if (!existsSync(cacheFile())) return null
  try {
    const data = JSON.parse(readFileSync(cacheFile(), 'utf8'))
    if (!data || data.version !== VERSION) return null
    if (data.key !== keyOf(appleId, calendar)) return null
    if (!Number.isFinite(data.savedAt) || Date.now() - data.savedAt > TTL) return null
    if (!data.host || !data.principal || !data.home) return null
    if (!Array.isArray(data.calendars) || !data.calendars.length) return null
    return data
  } catch {
    return null
  }
}

export function saveCache(appleId, calendar, { host, principal, home, calendars }) {
  try {
    writeJsonAtomic(cacheFile(), {
      version: VERSION,
      key: keyOf(appleId, calendar),
      savedAt: Date.now(),
      host,
      principal,
      home,
      calendars: (calendars ?? []).map((c) => ({
        name: c.name,
        href: c.href,
        components: c.components ?? [],
        readOnly: Boolean(c.readOnly),
      })),
    })
  } catch {
    /* 缓存写不进去不影响功能 */
  }
}

export function clearCache() {
  try { rmSync(cacheFile(), { force: true }) } catch { /* 删不掉也无所谓 */ }
}
