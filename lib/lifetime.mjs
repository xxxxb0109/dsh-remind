/** 每次装载独立取消。异步调用只继承发起时的实例，重载不会让旧任务复活。 */
import { AsyncLocalStorage } from 'node:async_hooks'

const current = new AsyncLocalStorage()

export function pluginLifetime(ctx) {
  const controller = new AbortController()
  ctx.effect?.(() => () => controller.abort(), 'dsh-icloud-remind: cancel pending requests')
  return {
    signal: controller.signal,
    run: fn => current.run(controller.signal, fn),
  }
}

export const stopped = () => current.getStore()?.aborted === true
export function requireActive() {
  if (stopped()) throw Object.assign(new Error('插件已停用。'), { code:'PLUGIN_STOPPED' })
}
export function requestSignal(local) {
  requireActive()
  const active = current.getStore()
  return active ? AbortSignal.any([active, local]) : local
}
