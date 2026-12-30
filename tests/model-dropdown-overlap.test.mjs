import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

// 2026-12-26 20:18 截图实测：设置抽屉「文本模型 → 模型」下拉展开后，下面「语音转写」整段文字
// 直接压在模型列表上（穿模）。根因：.fold.open .fold-body 的 animation: foldIn .24s ease both
// 在结束后仍保留 transform: translateY(0)，fold-body 因此成为层叠上下文，
// 把 .mp-panel(z-index:60) 关在里面；后面那些静态的 .settings-section 按文档顺序就盖到了面板上。
test('设置折叠区展开后不能形成层叠上下文，模型下拉要能压住后面的分区', () => {
  const css = fs.readFileSync('renderer/style.css', 'utf8')
  const m = /\.fold\.open\s+\.fold-body\s*\{([^}]*)\}/.exec(css)
  assert.ok(m, '找不到 .fold.open .fold-body 规则')
  const body = m[1].replace(/\/\*[\s\S]*?\*\//g, '')
  assert.ok(!/animation:[^;]*\bboth\b/.test(body), 'foldIn 不能用 fill-mode: both（结束后 transform 常驻会困住下拉面板）')
  // 也不能给 fold-body 加 z-index：抽屉里会同时开多个折叠区，后一个会把前一个里的下拉压住
  assert.ok(!/z-index\s*:/.test(body), 'fold-body 不能设 z-index（会跟后面同级的折叠区互相压）')
  assert.ok(!/position\s*:\s*(relative|absolute|fixed|sticky)/.test(body), 'fold-body 不能定位（会成层叠上下文困住下拉面板）')
})

test('模型下拉面板本身的层级/不透明背景保持正常', () => {
  const css = fs.readFileSync('renderer/style.css', 'utf8')
  const m = /\.mp-panel\s*\{([^}]*)\}/.exec(css)
  assert.ok(m)
  assert.match(m[1], /background:\s*var\(--bg-3\)/)
  assert.match(m[1], /z-index:\s*\d+/)
})
