/**
 * 2026-12-26 监控实测补丁：Windows 下 shell 工具识别 PowerShell 命令并自动改用 powershell.exe，
 * 输出按 UTF-8 解码；普通 node 命令不受影响。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-ps-cmd-'))
process.env.MANJU_STUDIO_HOME = HOME
process.on('exit', () => { try { fs.rmSync(HOME, { recursive: true, force: true }) } catch {} })

const store = await import('../core/store.js')
const { FS_TOOLS, looksPowerShellCommand } = await import('../core/agent/tools-fs.js')

const runTool = FS_TOOLS.find((t) => t.name === 'run_command')

test('looksPowerShellCommand：认 cmdlet / 管道 / 变量写法，不误判 node 命令', () => {
  assert.equal(looksPowerShellCommand('Get-ChildItem -Directory -Path .'), true)
  assert.equal(looksPowerShellCommand("Get-ChildItem . | Where-Object { $_.Name -match '^C' }"), true)
  assert.equal(looksPowerShellCommand('Write-Output $env:PATH'), true)
  assert.equal(looksPowerShellCommand('node -e "console.log(1+1)"'), false)
  assert.equal(looksPowerShellCommand('npm test'), false)
  assert.equal(looksPowerShellCommand('git status'), false)
  assert.equal(looksPowerShellCommand(''), false)
})

test('PowerShell 命令自动换 powershell.exe：能跑通且中文输出不乱码', { skip: process.platform !== 'win32' }, async () => {
  const p = store.createProject({ title: 'shell ps 测试', mode: 'novel' })
  const r = await runTool.run({ projectId: p.id, mode: 'novel' }, { command: "Write-Output '中文命令输出正常'" })
  assert.equal(r.ok, true, `PowerShell 命令没跑通：${r.summary} ${r.stderr || ''}`)
  assert.ok(String(r.summary).includes('PowerShell'), `摘要应说明按 PowerShell 执行：${r.summary}`)
  assert.ok(String(r.stdout).includes('中文命令输出正常'), `中文输出乱码：${r.stdout}`)
})

test('普通命令仍走 cmd：node 计算结果照常返回', { skip: process.platform !== 'win32' }, async () => {
  const p = store.createProject({ title: 'shell cmd 测试', mode: 'novel' })
  const r = await runTool.run({ projectId: p.id, mode: 'novel' }, { command: 'node -e "console.log(6*7)"' })
  assert.equal(r.ok, true, `node 命令没跑通：${r.summary} ${r.stderr || ''}`)
  assert.ok(String(r.stdout).includes('42'), `stdout 不对：${r.stdout}`)
})
