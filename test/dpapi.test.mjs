import test from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { configPath, loadConfig, saveConfig } from '../lib/config.mjs'

const account = 'fixture@example.invalid'
const password = 'fixture-$&-测试'
const override = 'environment-fixture'
const failure = { code: 'PASSWORD_PROTECTION' }

function fixture(t, data) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-dpapi-'))
  const env = process.env
  process.env = { DSH_HOME: home, SystemRoot: env.SystemRoot }
  t.after(() => {
    process.env = env
    rmSync(home, { recursive: true, force: true })
  })
  const path = join(home, 'dsh-icloud-remind', 'config.json')
  assert.equal(configPath(), path)
  if (data) {
    mkdirSync(dirname(path))
    writeFileSync(path, JSON.stringify(data))
  }
  return { path, text: () => readFileSync(path, 'utf8'), read: () => JSON.parse(readFileSync(path, 'utf8')) }
}

test('明文配置默认兼容，禁止关闭保护和直接注入密文', t => {
  const f = fixture(t)
  saveConfig({ apple_id: account, app_password: password })
  assert.equal(loadConfig().passwordProtected, false)
  assert.equal(f.read().app_password, password)
  const before = f.text()
  for (const patch of [{ protect_password: false }, { protect_password: 'true' }, { app_password_dpapi: 'x' }]) {
    assert.throws(() => saveConfig(patch), failure)
    assert.equal(f.text(), before)
  }
})

test('只有环境变量时不把密码复制到文件，保护失败不创建配置', t => {
  const f = fixture(t)
  process.env.DSH_ICLOUD_APPLE_ID = account
  process.env.DSH_ICLOUD_APP_PASSWORD = override
  assert.equal(loadConfig().appPassword, override)
  assert.throws(() => saveConfig({ protect_password: true }), failure)
  assert.equal(existsSync(f.path), false)
})

test('损坏密文即使旁边有明文或环境变量也不会自动回退或被覆盖', t => {
  const broken = 'invalid-ciphertext!'
  const f = fixture(t, { apple_id: account, app_password: password, app_password_dpapi: broken })
  process.env.DSH_ICLOUD_APP_PASSWORD = override
  const before = f.text()
  const result = loadConfig()
  assert.equal(result.ok, false)
  assert.equal(result.passwordProtected, true)
  assert.equal(result.code, failure.code)
  for (const secret of [password, override, broken]) assert.equal(JSON.stringify(result).includes(secret), false)
  for (const patch of [{ auto_add: false }, { app_password: 'new' }, { protect_password: true }]) {
    assert.throws(() => saveConfig(patch), failure)
    assert.equal(f.text(), before)
  }
})

test('保护不可用时保留旧配置，子进程诊断不会出现在异常里', t => {
  const f = fixture(t, { apple_id: account, app_password: password })
  t.mock.method(childProcess, 'spawnSync', () => { throw new Error(password) })
  const before = f.text()
  assert.throws(() => saveConfig({ protect_password: true, lead_minutes: 30 }), error => {
    assert.equal(error.code, failure.code)
    assert.equal(String(error).includes(password), false)
    assert.equal(error.cause, undefined)
    return true
  })
  assert.equal(f.text(), before)
})

if (process.platform === 'win32') {
  test('Windows DPAPI 真正往返，切换保护不改变目标，换密后不会降级，缓存按密文失效', t => {
    const f = fixture(t, { apple_id: account, app_password: password, calendar_revision: 8, calendar_href: '/test/' })
    const spawn = t.mock.method(childProcess, 'spawnSync')
    process.env.DSH_ICLOUD_APP_PASSWORD = override
    saveConfig({ protect_password: true })
    const first = f.read()
    assert.ok(first.app_password_dpapi)
    assert.equal(Object.hasOwn(first, 'app_password'), false)
    assert.equal(Object.hasOwn(first, 'protect_password'), false)
    assert.equal(first.calendar_revision, 8)
    assert.equal(loadConfig().appPassword, override)
    delete process.env.DSH_ICLOUD_APP_PASSWORD
    assert.equal(loadConfig().appPassword, password)
    assert.equal(loadConfig().passwordProtected, true)
    const calls = spawn.mock.callCount()
    assert.ok(calls >= 2)
    saveConfig({ lead_minutes: 25 })
    assert.equal(f.read().app_password_dpapi, first.app_password_dpapi)
    assert.equal(loadConfig().leadMinutes, 25)
    assert.equal(spawn.mock.callCount(), calls)
    for (const patch of [{ protect_password: false }, { app_password: '' }]) {
      assert.throws(() => saveConfig(patch), failure)
    }
    const updated = 'second-fixture'
    saveConfig({ app_password: updated })
    const second = f.read()
    assert.notEqual(second.app_password_dpapi, first.app_password_dpapi)
    assert.equal(second.calendar_revision, 9)
    assert.equal(second.calendar_href, '/test/')
    assert.equal(Object.hasOwn(second, 'app_password'), false)
    assert.equal(loadConfig().appPassword, updated)
    assert.equal(loadConfig().passwordProtected, true)
    for (const { arguments: [executable, args, options] } of spawn.mock.calls) {
      assert.equal(executable, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
      assert.equal(options.windowsHide, true)
      assert.ok(Buffer.isBuffer(options.input))
      assert.deepEqual(args, spawn.mock.calls[0].arguments[1])
      const command = JSON.stringify([args, options.env])
      for (const secret of [password, updated, override]) {
        assert.equal(f.text().includes(secret), false)
        assert.equal(command.includes(secret), false)
        assert.equal(command.includes(Buffer.from(secret).toString('base64')), false)
      }
    }
    // 合法的 Base64 包含无效 DPAPI 数据时，缓存不能掩盖解密失败。
    const damaged = { ...second, app_password_dpapi: Buffer.from('invalid-test-blob').toString('base64') }
    writeFileSync(f.path, JSON.stringify(damaged))
    assert.equal(loadConfig().code, failure.code)
    assert.throws(() => saveConfig({ app_password: password }), failure)
    assert.deepEqual(f.read(), damaged)
  })
}
