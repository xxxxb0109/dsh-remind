/**
 * 在内存核验授权测试日历的 REPORT 响应。绝不覆盖随包分发的合成样本。
 *
 * 安全边界（2026-11-14 复核报告 A）：
 *   · 只认**专用日历的精确 href**（config.calendar_href，或精确同名且唯一），
 *     找不到就退出，绝不 pickCalendar 回退到「个人 / Personal」（那是用户自己的日程）。
 *   · 采集只挑「本次新建资源」的 calendar-data：从 REPORT 响应里按本次写入的 href/UID 过滤，
 *     既有的其它事件一条都不进 fixture。
 *   · 清理只按「本次成功写入的资源 href」删，不按标题前缀扫既有条目。
 *   · 输出前自检：每一条 SUMMARY 都是探针标题；不含账号数字/邮箱/App 密码；
 *     除 href 外的时间戳一个都不能被误伤（前后时间 token 必须完全一致）。
 *
 * 单元测试只 import 纯函数（被 import 时不会连 iCloud；main() 只在直接运行时执行）。
 * 禁止在真实账号上跑本脚本做开发验证；Lead 会在隔离环境验证。
 */
import { pathToFileURL } from 'node:url'

import { ICloudCalDAV } from '../lib/caldav.mjs'
import { runLive } from './live-guard.mjs'
import { resolveDedicated } from './acceptance-h1.mjs'

export const TAG = '【契约探针】'

/** 从 REPORT 响应里按 UID 过滤出「本次新建」的 response 块 */
export function pickProbeResponses(reportXml, uids) {
  const xml = String(reportXml ?? '')
  const wanted = (Array.isArray(uids) ? uids : []).filter(Boolean)
  const responses = xml.match(/<([a-z0-9]*:)?response\b[\s\S]*?<\/\1response>/gi) ?? []
  const kept = responses.filter((block) => wanted.some((uid) => block.includes(uid)))
  return {
    total: responses.length,
    kept,
    // 每个本次写入的资源都必须抓到，缺一条 fixture 就不完整 —— 宁可报错也不写半份
    missing: wanted.filter((uid) => !kept.some((block) => block.includes(uid))),
  }
}

/** 用过滤后的 response 块重建一个 multistatus（保留原根标签的命名空间声明） */
export function rebuildMultistatus(reportXml, blocks) {
  const open = /<([a-z0-9]*:)?multistatus\b[^>]*>/i.exec(String(reportXml ?? ''))
  if (!open) return null
  const prefix = open[1] ?? ''
  return `<?xml version="1.0" encoding="utf-8"?>\n${open[0]}${(blocks ?? []).join('')}</${prefix}multistatus>\n`
}

/** 脱敏：只动 href 里的账号段 / 日历段 / UID；ICS 里的时间戳原样保留 */
export function sanitizeReport(reportXml) {
  return String(reportXml ?? '')
    .replace(/\/\d{8,}\//g, '/ACCOUNT/')
    .replace(/\/calendars\/[^/"'<>\s]+\//g, '/calendars/CALENDAR/')
    .replace(/dsh-[a-z0-9]{4,}-[a-z0-9]{4,}/g, 'dsh-UID')
}

/** 时间 token（20270101T010000Z / 20270101T090000 都算），用于确认脱敏没误伤时间 */
export function timeTokens(text) {
  return String(text ?? '').match(/\d{8}T\d{6}Z?/g) ?? []
}

const sameMultiset = (a, b) => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|')

/**
 * 核验响应中的字段和时间。测试数据只在内存中处理。
 * @param {string} sanitized 脱敏后的 XML
 * @param {string} beforeSanitize 脱敏前的 XML（来自本次新建资源）
 */
export function checkFixture(sanitized, beforeSanitize) {
  const beforeTokens = timeTokens(beforeSanitize)
  const afterTokens = timeTokens(sanitized)
  const summaryLines = String(sanitized ?? '').split(/\r\n|\n/).filter((line) => /^\s*SUMMARY[:;]/i.test(line))
  const checks = {
    账号数字: /\/\d{8,}\//.test(sanitized),
    邮箱: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(sanitized),
    密码: /\b[a-z]{4}-[a-z]{4}-[a-z]{4}-[a-z]{4}\b/.test(sanitized),
    非探针标题: summaryLines.some((line) => !line.includes(TAG)),
    时间戳被误伤: !sameMultiset(beforeTokens, afterTokens),
    没有时间戳: afterTokens.length === 0,
  }
  const ok = !checks.账号数字 && !checks.邮箱 && !checks.密码 && !checks.非探针标题
    && !checks.时间戳被误伤 && !checks.没有时间戳 && summaryLines.length > 0
  return { ok, checks, summaryCount: summaryLines.length, timeCount: afterTokens.length }
}

/* ─────────────────────── 以上为纯函数（可单测） ─────────────────────── */

async function deleteCreated(client, collectionHref, created) {
  let failed = 0
  for (const { href, uid } of created) {
    try {
      const r = await client.deleteEvent(collectionHref, href, { uid })
      if (!r || r.ok !== true) {
        failed += 1
        console.error(`✗ 清理失败：HTTP ${r?.status ?? '?'}`)
      } else {
        console.log(`· 已清理：${uid}`)
      }
    } catch {
      failed += 1
      console.error(`✗ 清理失败：请求未完成`)
    }
  }
  return failed
}

/** 真机采集主流程（只有直接运行脚本时才会执行） */
async function acceptance(cfg) {
  const client = new ICloudCalDAV({ appleId: cfg.appleId, appPassword: cfg.appPassword })
  await client.connect()
  const calendars = await client.listCalendars()
  const picked = resolveDedicated(calendars, cfg)
  if (!picked.ok || picked.calendar.readOnly) {
    console.error('✗ 未找到可写的已绑定专用日历。')
    process.exitCode = 1
    return
  }
  const target = picked.calendar
  console.log('已核对绑定的专用日历。')

  const created = [] // { uid, target } —— 只登记本次成功写入的资源
  let reportXml = ''
  const rawFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const res = await rawFetch(url, init)
    if (String(init?.method ?? '').toUpperCase() === 'REPORT' && res.status === 207) {
      const body = await res.clone().text()
      if (body.includes(TAG)) reportXml = body
    }
    return res
  }

  let cleanupFailures = 0
  try {
    // 覆盖：特殊字符标题、emoji 长标题、秒级重复 + EXDATE、跨年工作日 + EXDATE/RDATE
    const probes = [
      {
        title: `${TAG}逗号,分号;反斜杠\\标题`,
        note: '备注,含逗号;分号\\和换行\n第二行',
        startUtc: new Date(Date.now() + 20 * 86400_000),
      },
      {
        title: `${TAG}🎉很长很长很长很长很长很长很长很长很长很长很长很长的标题,带逗号`,
        startUtc: new Date(Date.now() + 21 * 86400_000),
      },
      (() => {
        const sec = new Date(Date.now() + 22 * 86400_000)
        sec.setHours(9, 0, 45, 0)
        return { title: `${TAG}秒级`, startUtc: sec, rrule: 'FREQ=DAILY;COUNT=5', exdates: [sec] }
      })(),
      {
        title: `${TAG}跨年工作日`,
        startUtc: new Date(2026, 11, 28, 9, 0, 0),
        rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;WKST=MO',
        exdates: [new Date(2027, 0, 1, 9, 0, 0), new Date(2027, 1, 5, 9, 0, 0)],
        rdates: [new Date(2027, 0, 31, 9, 0, 0)],
      },
    ]

    for (const probe of probes) {
      const put = await client.putEvent({
        ...probe,
        minutes: 10,
        calendarHref: target.href,
        leadMinutes: 10,
        alarm: false, // 维护脚本不给人添闹铃
      })
      if (!put?.ok || put.existing || !put.target) {
        console.error(`✗ 写入探针失败：${probe.title} HTTP ${put?.status ?? '?'}`)
        process.exitCode = 1
        return
      }
      created.push({ uid: put.uid, href: put.target })
    }

    await client.listEvents(target.href) // 触发 REPORT 抓取
  } catch (error) {
    console.error(`✗ 采集异常：请求未完成`)
    process.exitCode = 1
  } finally {
    globalThis.fetch = rawFetch
    cleanupFailures = await deleteCreated(client, target.href, created)
  }

  if (!reportXml) {
    console.error('✗ 没抓到含探针的 REPORT 响应')
    process.exitCode = 1
    return
  }

  // 只留本次新建资源的 calendar-data
  const pickedResponses = pickProbeResponses(reportXml, created.map((item) => item.uid))
  if (pickedResponses.missing.length) {
    console.error(`✗ 本次写入的 ${pickedResponses.missing.length} 条资源没出现在 REPORT 响应里`)
    process.exitCode = 1
    return
  }
  console.log(`· REPORT 共 ${pickedResponses.total} 条 response，本次探针 ${pickedResponses.kept.length} 条（只保留这 ${pickedResponses.kept.length} 条）`)

  const beforeSanitize = rebuildMultistatus(reportXml, pickedResponses.kept)
  if (!beforeSanitize) {
    console.error('✗ REPORT 响应结构不认识，重建 multistatus 失败')
    process.exitCode = 1
    return
  }

  // 脱敏后统一检查探针标题、账号和时间。原始 REPORT 本来就含账号路径。
  const sanitized = sanitizeReport(beforeSanitize)
  const checks = checkFixture(sanitized, beforeSanitize)
  console.log('脱敏自检:', JSON.stringify(checks.checks), `(SUMMARY ${checks.summaryCount} 行, 时间 token ${checks.timeCount} 个)`)
  if (!checks.ok || checks.summaryCount !== created.length || pickedResponses.kept.length !== created.length) {
    console.error('✗ 探针核验未通过')
    process.exitCode = 1
    return
  }

  console.log('探针核验通过。本次响应未写入插件目录。')

  if (cleanupFailures) {
    console.error(`✗ 有 ${cleanupFailures} 条探针清理失败，请手动检查测试日历`)
    process.exitCode = 1
  }
}

export const main = () => runLive(acceptance)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main()
}
