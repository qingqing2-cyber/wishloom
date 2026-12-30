/**
 * 2026-12-26 监控实测补丁：write_file 写 .ps1 自动带 UTF-8 BOM + shell 工具说明不再诱导禁用 run_command。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-ps1bom-'))
process.env.MANJU_STUDIO_HOME = HOME
process.on('exit', () => { try { fs.rmSync(HOME, { recursive: true, force: true }) } catch {} })

const store = await import('../core/store.js')
const caps = await import('../core/dsh-lite/index.js')
caps.init(store.dataRoot())
const tools = await import('../core/agent/tools.js')
const { FS_TOOLS } = await import('../core/agent/tools-fs.js')

test('write_file 新建与覆盖 .ps1 都带 UTF-8 BOM，Windows PowerShell 5.1 读中文不乱码', { skip: process.platform !== 'win32' }, async () => {
  const p = store.createProject({ title: 'ps1测试', mode: 'novel' })
  const writeTool = FS_TOOLS.find((t) => t.name === 'write_file')
  assert.ok(writeTool, 'write_file 工具存在')
  const ctx = { projectId: p.id, mode: 'novel' }
  // 脚本自己把控制台输出编码固定成 UTF-8（与 BOM 无关的那层），这样断言不受父进程代码页影响
  const scriptText = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8\nWrite-Output '中文核查输出正常'\n"
  await writeTool.run(ctx, { path: '关系网核查/bom.ps1', text: scriptText })
  const abs = path.join(store.projectPath(p.id), '关系网核查', 'bom.ps1')
  const buf = fs.readFileSync(abs)
  assert.ok(buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF, '.ps1 文件开头必须是 UTF-8 BOM（EF BB BF）')

  const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', abs]).toString('utf8')
  assert.ok(String(out).includes('中文核查输出正常'), `PowerShell 实际执行中文乱码了：${out}`)

  // 追加时不要重复加 BOM
  await writeTool.run(ctx, { path: '关系网核查/bom.ps1', text: "Write-Output '第二行也正常'\n", append: true })
  const buf2 = fs.readFileSync(abs)
  assert.equal(buf2.subarray(0, 3).toString('hex'), 'efbbbf')
  const bomCount = buf2.filter((b, idx) => b === 0xEF && buf2[idx + 1] === 0xBB && buf2[idx + 2] === 0xBF).length
  assert.equal(bomCount, 1, '追加后 BOM 只能有一个')
  const out2 = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', abs]).toString('utf8')
  assert.ok(String(out2).includes('第二行也正常'))
})

test('shell 工具说明与小说提示词不把 run_command 写成对照禁用名（防模型误读成禁令）', () => {
  const shellTool = tools.toolByName('shell', 'novel', '')
  assert.ok(shellTool)
  assert.ok(!/run_command/.test(shellTool.desc), `shell 的 desc 不应再提 run_command：${shellTool.desc}`)
  const md = fs.readFileSync(path.join(process.cwd(), 'prompts/novel-agent.md'), 'utf8')
  assert.ok(!/不是 run_command/.test(md), '提示词不应写「不是 run_command」诱发模型禁用命令工具')
})
