/**
 * IPC 权限清单的覆盖性测试（2026-12-08 审计后补）。
 *
 * 只做一件事，但这条很关键：
 *   main.js 里每新增一个 `handle('xxx:yyy', …)`，都必须在 scripts/ipc-manifest.mjs
 *   的 IPC_RISK 里有登记，且等级合法。
 *
 * 为什么值得一条测试守着：漏登记不会报错，界面上也看不出来。等到某天一个
 * 「应该只读」的通道能做执行类的事，没人会记得当初是谁加的。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { IPC_RISK, ipcByRisk, IPC_COUNT } from '../scripts/ipc-manifest.mjs'

const MAIN = fileURLToPath(new URL('../main.js', import.meta.url))
// 2026-12-08 起 IPC 开始按领域拆分（自动更新 → 本地模型启停 → 导出/下载 → 设置页…）。
// 清单校验要扫「所有会注册 handle 的文件」，否则拆出去一个模块就会被误判成「通道已删」。
//
// 这里改成**自动发现**：main.js + core/ 下所有 main-*.js。新增领域模块按这个名字放，
// 就自动进扫描范围，不用每次回来改这张表（2026-12-08 拆 core/main-files.js 时，
// 手写列表漏了一行，测试立刻红成「清单里有但 main.js 已经没有的通道」）。
const CORE = fileURLToPath(new URL('../core/', import.meta.url))
const REGISTRARS = [
  MAIN,
  ...fs.readdirSync(CORE)
    .filter((f) => /^main-.+\.js$/.test(f))
    .map((f) => fileURLToPath(new URL(`../core/${f}`, import.meta.url))),
].filter((f) => fs.existsSync(f))
const LEVELS = new Set(['read', 'write', 'net', 'exec'])

/** 所有注册器里 handle('channel', …) 的 channel。 */
function channelsInMain() {
  const out = new Set()
  for (const file of REGISTRARS) {
    const src = fs.readFileSync(file, 'utf8')
    for (const m of src.matchAll(/handle\(\s*['"]([^'"]+)['"]/g)) out.add(m[1])
  }
  return out
}

test('main.js 里每个 IPC channel 都在权限清单里', () => {
  const live = channelsInMain()
  const missing = [...live].filter((ch) => !(ch in IPC_RISK))
  assert.deepEqual(missing, [], `这些通道没登记风险等级：${missing.join(', ')}`)
})

test('权限清单里的每个通道都还有对应的 handle（删了要一起删）', () => {
  const live = channelsInMain()
  const dead = Object.keys(IPC_RISK).filter((ch) => !live.has(ch))
  assert.deepEqual(dead, [], `清单里有但 main.js 已经没有的通道：${dead.join(', ')}`)
})

test('等级只能是 read / write / net / exec', () => {
  const bad = Object.entries(IPC_RISK).filter(([, t]) => !LEVELS.has(t))
  assert.deepEqual(bad, [], `等级不合法：${JSON.stringify(bad)}`)
})

test('执行类通道必须是已知的那批（新增 exec 要显式改测试）', () => {
  // 白名单不是「这些永远安全」，而是「这些是当初被认定为执行类的」。
  // 新增一个 exec 通道时下面这条会失败 —— 那是提醒：它需要额外的人审与参数校验。
  const known = new Set([
    'updater:install',
    'comfy:start', 'comfy:wait', 'comfy:stop',
    'ollama:start', 'ollama:wait', 'ollama:stop',
    'framepack:start', 'framepack:wait', 'framepack:stop',
    'gsv:start', 'gsv:wait', 'gsv:stop',
    'doubao:start', 'doubao:stop',
    'novelLine:run',
    'mcp:runtime',
    'localServices:start', 'localServices:stop', 'localServices:startAll', 'localServices:stopAll',
    'localPaths:scan',
    'edit:run',
    'nebula:start', 'nebula:stop',
    'node:installFile', 'node:installUrl',
    'plugin:installFile', 'plugin:installZip', 'plugin:installUrl',
    'market:install',
    'billion:start',
    'cap:diagnose', 'cap:rebuild-index',
    // 2026-12-19：专家包安装 —— 解析 WorkBuddy 专家包（zip/文件夹）并拷进 <数据根>/experts/。
    // 参数只有 mode；路径来自系统文件选择框，包体走 readZip 安全校验 + 文件数/体积上限（core/experts/index.js）。
    'expert:installZip', 'expert:installDir',
  ])
  const actual = ipcByRisk().exec
  const added = actual.filter((x) => !known.has(x))
  assert.deepEqual(added, [], `新增了执行类通道，要确认它的参数校验与用途：${added.join(', ')}`)
})

test('分组数量加起来等于总数', () => {
  const g = ipcByRisk()
  const sum = g.read.length + g.write.length + g.net.length + g.exec.length
  assert.equal(sum, IPC_COUNT)
  assert.equal(IPC_COUNT, Object.keys(IPC_RISK).length)
})
