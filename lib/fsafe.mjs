/**
 * lib/fsafe.mjs —— 原子写文件
 * ============================================================================
 * 为什么需要：直接 writeFileSync 覆盖时，如果进程在这中间被杀/断电，
 * 会留下一个"半截"的 JSON —— 下次读配置就崩，用户只会看到"插件坏了"。
 * 做法是机械的：写临时文件 → rename 覆盖。rename 在同一分区上是原子的。
 * ============================================================================
 */
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * 原子写 JSON（或任意文本）。
 * @param {string} file 目标路径
 * @param {unknown} data 对象会被 JSON.stringify；字符串原样写入
 */
export function writeJsonAtomic(file, data) {
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp`)
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
  try {
    // 创建即 0600 + wx：不给"先按默认权限写、再收紧"留任何窗口
    // （2026-11-13 审查：原来在 umask 022 下会短暂存在 0644 的临时文件）
    writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* 清不掉也无所谓 */ }
    throw error
  }
}
