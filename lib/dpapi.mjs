import childProcess from 'node:child_process'
import { debuglog } from 'node:util'

// 不经 shell、PATH 或用户配置。固定脚本只接收 stdin 中的操作名和 Base64 数据。
const system = 'C:\\Windows'
const powershell = system + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const command = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Security
  $mode = [Console]::In.ReadLine()
  $data = [Convert]::FromBase64String([Console]::In.ReadToEnd())
  $scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  if ($mode -ceq 'protect') {
    $result = [System.Security.Cryptography.ProtectedData]::Protect($data, $null, $scope)
    $check = [System.Security.Cryptography.ProtectedData]::Unprotect($result, $null, $scope)
    if ([Convert]::ToBase64String($check) -cne [Convert]::ToBase64String($data)) { exit 1 }
  } elseif ($mode -ceq 'unprotect') {
    $result = [System.Security.Cryptography.ProtectedData]::Unprotect($data, $null, $scope)
  } else { exit 1 }
  [Console]::Out.Write([Convert]::ToBase64String($result))
} catch { exit 1 }
`

export function passwordError() {
  return Object.assign(new Error('无法使用当前 Windows 用户保护或读取 App 专用密码。'), {
    code: 'PASSWORD_PROTECTION',
  })
}

const debugChildProcess = debuglog('child_process')
function run(mode, base64) {
  let input, result
  try {
    // NODE_DEBUG=child_process 会打印 spawnSync 的 input，拒绝在该模式下传递密码。
    if (process.platform !== 'win32' || process.env.SystemRoot?.toLowerCase() !== system.toLowerCase() ||
        debugChildProcess.enabled) throw passwordError()
    if (!base64 || typeof base64 !== 'string' || base64.length > 65536 ||
        Buffer.from(base64, 'base64').toString('base64') !== base64) throw passwordError()
    input = Buffer.from(mode + '\n' + base64, 'ascii')
    result = childProcess.spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
      cwd: system + '\\System32', env: { SystemRoot: system, WINDIR: system },
      windowsHide: true, timeout: 10000, maxBuffer: 65536, input,
    })
    if (result.error || result.status !== 0) throw passwordError()
    const output = result.stdout.toString('utf8').trim()
    const bytes = Buffer.from(output, 'base64')
    if (!bytes.length || bytes.toString('base64') !== output) throw passwordError()
    return bytes
  } catch {
    // 子进程异常、诊断输出、密文均不可进入调用方的日志。
    throw passwordError()
  } finally {
    input?.fill(0)
    result?.stdout?.fill(0)
    result?.stderr?.fill(0)
  }
}

let cache
function forget() {
  if (!cache) return
  clearTimeout(cache.timer)
  cache.bytes.fill(0)
  cache = undefined
}

export function protectPassword(password) {
  if (typeof password !== 'string' || !password.trim()) throw passwordError()
  const bytes = Buffer.from(password, 'utf8')
  try {
    if (bytes.toString('utf8') !== password) throw passwordError()
    const ciphertext = run('protect', bytes.toString('base64')).toString('base64')
    forget()
    return ciphertext
  } finally {
    bytes.fill(0)
  }
}

// 只缓存最近一次成功解密的结果，密文变化立即失效。到期主动清空，不等待下一次读取。
export function unprotectPassword(ciphertext) {
  if (cache && cache.ciphertext === ciphertext && performance.now() < cache.until) {
    return cache.bytes.toString('utf8')
  }
  forget()
  const bytes = run('unprotect', ciphertext)
  const password = bytes.toString('utf8')
  if (!password.trim() || !Buffer.from(password, 'utf8').equals(bytes)) {
    bytes.fill(0)
    throw passwordError()
  }
  cache = { ciphertext, bytes, until: performance.now() + 30000, timer: setTimeout(forget, 30000).unref() }
  return password
}
