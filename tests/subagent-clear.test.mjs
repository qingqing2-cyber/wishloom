/**
 * 子智能体「清除已结束」回归测试（2026-12-24 用户截图需求）。
 *
 * 钉住三件事：
 *   ① clearFinished 只删「已做完 / 失败 / 已停止 / 幽灵 running（已中断）」，
 *      正在跑（controllers 里）、排队（queue 里）、等你确认（blocked）、别的项目的不动；
 *   ② 真在跑的子任务不会被清掉，跑完之后才清得掉；
 *   ③ IPC / 权限清单 / 手机白名单 / 预加载 / 面板按钮接线齐全，按钮是纯图标。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { IPC_RISK } from '../scripts/ipc-manifest.mjs'
import { REMOTE_CHANNELS } from '../core/remote/allowlist.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

function freshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-sa-clear-'))
  process.env.MANJU_STUDIO_HOME = dir
  return dir
}

const capIndex = await import('../core/dsh-lite/index.js')
const registry = await import('../core/dsh-lite/registry.js')

function writeRec(root, rec) {
  const dir = path.join(root, 'subagents')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, `${rec.id}.json`), JSON.stringify(rec), 'utf8')
}
const rec = (id, state, parentProject = 'p1') => ({
  id,
  state,
  parentProject,
  task: 'x',
  createdAt: '2026-12-24T00:00:00.000Z',
  lineage: { parentId: parentProject },
})
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test('clearFinished：只清已结束/已中断的，等你确认、未知状态、别的项目都不动', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const b = registry.getBundle('subagent')
    assert.equal(typeof b?.api?.clearFinished, 'function', 'subagent 必须暴露 clearFinished')
    const ids = {
      done: 'sub-1-done',
      failed: 'sub-2-failed',
      cancelled: 'sub-3-cancelled',
      ghost: 'sub-4-ghost',
      blocked: 'sub-5-blocked',
      other: 'sub-6-other',
      unknown: 'sub-7-unknown',
    }
    writeRec(root, rec(ids.done, 'done'))
    writeRec(root, rec(ids.failed, 'failed'))
    writeRec(root, rec(ids.cancelled, 'cancelled'))
    writeRec(root, rec(ids.ghost, 'running')) // 没有 controller：进程没了留下的幽灵
    writeRec(root, rec(ids.blocked, 'blocked'))
    writeRec(root, rec(ids.other, 'done', 'p2'))
    writeRec(root, rec(ids.unknown, 'weird'))
    const r = b.api.clearFinished('p1')
    assert.equal(r.ok, true)
    assert.equal(r.cleared, 4, 'done / failed / cancelled / 幽灵 running 都该清掉')
    assert.equal(r.kept, 2, 'blocked 与未知状态要留着')
    const left = fs.readdirSync(path.join(root, 'subagents')).sort()
    assert.deepEqual(left, [`${ids.blocked}.json`, `${ids.other}.json`, `${ids.unknown}.json`].sort())
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('clearFinished：正在跑的子任务不受影响，跑完之后才清得掉', async () => {
  const root = freshHome()
  try {
    capIndex.init(root)
    const b = registry.getBundle('subagent')
    let release
    b.api.attachRunner(() => new Promise((res) => { release = () => res({ ok: true, summary: '做完了' }) }))
    const spawn = b.tools.find((t) => t.name === 'dsh_subagent_spawn')
    const spawned = await spawn.run({ depth: 0, projectId: 'p1' }, { task: '挂一个在跑的子任务' })
    assert.equal(spawned.ok, true)
    const id = spawned.id
    await sleep(20)
    const file = path.join(root, 'subagents', `${id}.json`)
    assert.ok(fs.existsSync(file), '子任务记录应已落盘')
    const during = b.api.clearFinished('p1')
    assert.equal(during.cleared, 0, '正在跑的不能被清掉')
    assert.ok(fs.existsSync(file), '正在跑的子任务记录必须还在')
    release()
    await sleep(30)
    const after = b.api.clearFinished('p1')
    assert.equal(after.cleared, 1, '跑完之后就能清掉')
    assert.equal(fs.existsSync(file), false)
    b.api.attachRunner(null)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('接线：IPC / 权限清单 / 手机白名单 / 预加载齐全', () => {
  const main = read('main.js')
  assert.ok(main.includes("handle('agent:subtasksClear'"), 'main.js 少了 agent:subtasksClear')
  assert.match(main, /handle\('agent:subtasksClear'[\s\S]{0,260}clearFinished/)
  assert.equal(IPC_RISK['agent:subtasksClear'], 'write', 'ipc-manifest 少了 agent:subtasksClear')
  assert.ok(REMOTE_CHANNELS['agent:subtasksClear'], 'allowlist 少了 agent:subtasksClear')
  for (const f of ['preload.cjs', 'preload.mjs']) {
    assert.match(read(f), /subtaskClear: \(projectId\) => call\('agent:subtasksClear', projectId\)/, `${f} 少了 subtaskClear`)
  }
})

test('面板：清除键是纯图标按钮，放在刷新左边，点一下调 subtaskClear 并重画列表', () => {
  const ui = read('renderer/subagent-ui.js')
  assert.match(ui, /import \{ setIcon, setTip \} from '\.\/icons\.js'/)
  assert.match(ui, /el\('button', 'btn ghost mini sa-clear'\)/)
  assert.match(ui, /setIcon\(clearBtn, 'trash'/, '清除键用垃圾桶图标')
  assert.ok(!/clearBtn[^\n]*textContent/.test(ui), '清除键不能写字')
  assert.match(ui, /el\('span', 'sa-head-gap'\), clearBtn\)/, '清除键在留白之后、刷新之前')
  assert.match(ui, /clearBtn\.onclick = async \(\) => \{[\s\S]{0,420}api\.subtaskClear\(/)
  assert.match(ui, /const clearable = rows\.filter\(\(t\) => \['done', 'failed', 'cancelled', 'stale'\]\.includes\(t\.state\)\)\.length/)
  const css = read('renderer/style.css')
  assert.match(css, /\.sa-clear\s*\{[^}]*position:\s*relative/)
  assert.match(css, /\.sa-clear:disabled/)
  assert.match(css, /\.sa-clear\[data-tip\]::after\s*\{[^}]*top:/, '提示朝下，别被面板顶边裁掉')
})
