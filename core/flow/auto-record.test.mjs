/**
 * 自动记账的「接线」校验。
 *
 * 为什么要单独测这个：main.js 里的 STAGE_OF_CHANNEL 是一张手写的通道 → 阶段表。
 * 只要其中任何一个通道名拼错（比如 'flow:shotImage' 写成 'flow:shotimage'），
 * 自动记账就静默失效 —— 不报错、不报警，任务中心从此停在 0/11，
 * 又回到「功能看起来有、其实一直在骗人」的状态。这种错必须被测试抓住。
 *
 * 纯静态读源码，不启动 Electron、不联网、零余额。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8')
// 2026-12-19：部分通道拆到了 core/main-*.js 等模块里（handle 作为参数传进去），
// 只扫 main.js 会把 export:chapter 这类真注册过的通道误报成「没注册」。一并扫上。
const REG_FILES = ['main.js', 'core/main-files.js', 'core/main-settings.js', 'core/main-updater.js', 'core/edit-route-handlers.js', 'core/hyperframes/handlers.js']
const regSrc = REG_FILES
  .map((f) => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8') } catch { return '' } })
  .join('\n')

/** 从主进程各注册文件里抽出所有真正注册过的 IPC 通道。 */
function registeredChannels() {
  const out = new Set()
  for (const m of regSrc.matchAll(/handle\('([^']+)'/g)) out.add(m[1])
  return out
}

/** 从 main.js 里抽出 STAGE_OF_CHANNEL 表。 */
function stageMap() {
  const block = mainSrc.match(/const STAGE_OF_CHANNEL = \{([\s\S]*?)\n\}/)
  assert.ok(block, 'main.js 里找不到 STAGE_OF_CHANNEL')
  const map = {}
  for (const m of block[1].matchAll(/'([^']+)':\s*'([^']+)'/g)) map[m[1]] = m[2]
  return map
}

test('自动记账表里的每个通道都真的注册过（拼错就静默失效）', () => {
  const channels = registeredChannels()
  const map = stageMap()
  assert.ok(Object.keys(map).length >= 10, `映射表太小了：${Object.keys(map).length} 条`)
  const missing = Object.keys(map).filter((c) => !channels.has(c))
  assert.deepEqual(missing, [], `这些通道名在 main.js 里根本没有注册：${missing.join('、')}`)
})

test('自动记账表里的阶段名都是 task-center 认得的', async () => {
  const { STAGES } = await import('./task-center.js')
  const valid = new Set(STAGES.map((s) => s.id))
  const map = stageMap()
  const bad = [...new Set(Object.values(map))].filter((s) => !valid.has(s))
  assert.deepEqual(bad, [], `这些阶段名不在 11 阶段表里：${bad.join('、')}`)
})

test('handle() 真的会调用记账（不是只写了表没人用）', () => {
  // 2026-12-19：handle() 里的局部变量名是 result（不是 data），断言同步成两种都认
  assert.match(mainSrc, /await noteStageDone\(channel, args, (data|result)\)/, 'handle() 里没有调 noteStageDone')
  // 记账必须在成功分支、且在 return 之前
  const hook = mainSrc.search(/await noteStageDone\(channel, args, (data|result)\)/)
  const ret = mainSrc.indexOf("return { ok: true, data }", hook - 400)
  assert.ok(hook > 0 && ret > hook, '记账没有挂在成功返回之前')
})

test('记账失败绝不连累生成：noteStageDone 里 catch 住全部异常', () => {
  const fn = mainSrc.match(/async function noteStageDone\([\s\S]*?\n\}/)
  assert.ok(fn, '找不到 noteStageDone')
  assert.match(fn[0], /try\s*\{[\s\S]*?catch/, '没有 try/catch，记账一错生成就跟着失败')
  // 返回结构不能被改
  assert.ok(!/return\s*\{[^}]*autoAdvance|autoAdvance[^}]*return { ok/.test(fn[0]))
})
