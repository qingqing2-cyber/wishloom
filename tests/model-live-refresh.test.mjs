/**
 * 模型清单实时更新（2026-12-24 用户：改 magpie 路由 / 加减供应商要重启才生效）。
 *
 * 钉住四件事：
 *   1. magpie 账本（providers.json）一变，主进程立刻强制重探 magpie 各通道，并把新快照
 *      用 `models:live` 推给窗口（不用重启）；
 *   2. 两个 preload 都订阅了 `models:live`，并暴露 `onLiveModels`；
 *   3. 短剧与小说两个模式的设置页都监听它并重画；打开设置 / 切到「文本模型」会当场探一次；
 *   4. magpie 是权威清单：实时清单非空时不再拿内置表并回去（否则删掉的供应商/模型删不掉）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8')

test('主进程：magpie 账本变了 → 强制重探 + 广播 models:live', () => {
  const main = read('main.js')
  assert.match(main, /win\?\.webContents\.send\('models:live', modelLive\.liveSnapshot\(\)\)/)
  assert.match(main, /function probeMagpieNow\(\)/)
  assert.match(main, /modelLive\.probeModels\(\{ force: true, kind: k, providerId: pid \}\)/)
  assert.match(main, /const ids = Object\.keys\(cfg\?\.\[k\]\?\.providers \|\| \{\}\)\.filter\(\(id\) => \/\^magpie\(\$\|-\)\/i\.test\(id\)\)/)
  // 账本回调里触发（隔 350ms / 1600ms 两次，兜住网关重读慢半拍）
  assert.match(main, /magpieBridge\.watchGroups\(\(\) => \{[\s\S]{0,600}probeMagpieNow\(\)[\s\S]{0,200}probeMagpieNow\(\)/)
  // 手动探活也广播，手机/另一页能跟着刷新
  assert.match(main, /handle\('models:probeLive', async \(opts\) => \{[\s\S]{0,200}broadcastLiveModels\(\)/)
})

test('preload 订阅 models:live 并暴露 onLiveModels', () => {
  for (const p of ['preload.cjs', 'preload.mjs']) {
    const src = read(p)
    assert.match(src, /'models:live'/, `${p} 订阅清单里要有 models:live`)
    assert.match(src, /onLiveModels: \(fn\) => \{/, `${p} 要暴露 onLiveModels`)
  }
})

test('短剧设置页：启动即挂监听，实时清单变了会重画；magpie 实时清单是权威', () => {
  const app = read('renderer/app.js')
  assert.match(app, /function startLiveModelsFeed\(\)/)
  assert.match(app, /api\.onLiveModels\(\(snap\) => \{/)
  assert.match(app, /startMagpieRoutesFeed\(\)\s*\n\s*startLiveModelsFeed\(\)/, '启动时要挂上两条监听')
  assert.match(app, /const liveAuthoritative = \/\^magpie\(\$\|-\)\/i\.test\(String\(providerId \|\| ''\)\) && live\.length > 0/)
  assert.match(app, /liveAuthoritative\s*\n?\s*\? \[\.\.\.new Set\(\[\.\.\.live, \.\.\.fetched\]\.filter\(Boolean\)\)\]/)
  // 实时清单指纹没变不重画
  assert.match(app, /if \(sig === liveModelsSig\) return/)
})

test('小说设置页：同样监听实时清单，打开设置/切到文本模型当场探一次 magpie', () => {
  const ns = read('renderer/novel-settings.js')
  assert.match(ns, /function startNovelLiveFeed\(\)/)
  assert.match(ns, /api\.onLiveModels\(\(snap\) => \{/)
  assert.match(ns, /export function openSettings\(\) \{[\s\S]{0,400}startNovelLiveFeed\(\)[\s\S]{0,400}refreshNovelLiveModels\(\)/)
  assert.match(ns, /async function refreshNovelLiveModels\(\)/)
  assert.match(ns, /await api\.probeLiveModels\(\{ force: isMagpie\(pid\), kind: 'llm', providerId: pid \}\)/)
  assert.match(ns, /if \(cat === 'text'\) \{ paintTextCat\(\); void refreshNovelLiveModels\(\) \}/)
  // 小说页的模型下拉本来就是「实时清单说了算」，不用改并集逻辑
  assert.match(ns, /let ids = liveIds\.length \? \[\.\.\.liveIds\] : /)
})

test('magpie 账本文件变了，watchGroups 会回调（Windows 上也成立）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-magpie-watch-'))
  const file = path.join(dir, 'providers.json')
  fs.writeFileSync(file, JSON.stringify({ providers: [], groups: [] }), 'utf8')
  const prev = process.env.MAGPIE_HOME
  process.env.MAGPIE_HOME = dir
  try {
    const { watchGroups } = await import('../core/magpie-bridge.js')
    const hit = await new Promise((resolve) => {
      let off = () => {}
      const timer = setTimeout(() => { off(); resolve(false) }, 4000)
      off = watchGroups(() => {
        clearTimeout(timer)
        off()
        resolve(true)
      }, { debounceMs: 60 })
      setTimeout(() => {
        fs.writeFileSync(file, JSON.stringify({ providers: [{ id: 'p1' }], groups: [{ id: 'g1', name: '新路由', members: ['p1/m'] }] }), 'utf8')
      }, 200)
    })
    assert.equal(hit, true, '写 providers.json 后应触发 watchGroups 回调')
  } finally {
    if (prev === undefined) delete process.env.MAGPIE_HOME
    else process.env.MAGPIE_HOME = prev
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
