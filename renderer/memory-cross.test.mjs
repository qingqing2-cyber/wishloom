import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const drama = read('renderer/index.html')
const novel = read('renderer/novel-mode.html')
const ui = read('renderer/memory-ui.js')

test('两种模式的记忆页都带跨模式回忆入口', () => {
  assert.match(drama, /id="btn-mem-cross"[^>]*>跨模式回忆（看小说）</)
  assert.match(novel, /id="btn-mem-cross"[^>]*>跨模式回忆（看短剧）</)
  for (const h of [drama, novel]) {
    assert.ok(h.includes('id="mem-cross-note"'), '缺跨模式提示位')
    assert.ok(h.includes('id="mem-cross-note"'))
  }
})

test('跨模式只读：另一本账的条目不出现记/删/每轮带上按钮', () => {
  assert.match(ui, /let viewingOther = false/)
  assert.match(ui, /const otherMode = mode === 'drama' \? 'novel' : 'drama'/)
  assert.match(ui, /const activeMode = \(\) => \(viewingOther \? otherMode : mode\)/)
  assert.match(ui, /if \(!viewingOther\) \{[\s\S]{0,600}memUpdate\(mode, rec\.id/)
  assert.match(ui, /if \(viewingOther\) return toast\('在跨模式回忆里只能看，回到本模式再记', 'warn'\)/)
  assert.match(ui, /来自\$\{modeName\(otherMode\)\}模式 · 只读/)
  // 另一本账只走读接口：不新增 memImport / memCopy 之类的写入路径。
  assert.ok(!/mem(Import|Copy|Merge|Bridge)\(/.test(ui), '不该凭空造跨模式写入 API')
})

test('读列表和统计都按当前查看的模式走，切回时复位', () => {
  assert.match(ui, /const st = await api\.memStats\(m\)/)
  assert.match(ui, /api\.memSearch\(m, query/)
  assert.match(ui, /api\.memList\(m\)/)
  assert.match(ui, /viewingOther = !viewingOther/)
  assert.match(ui, /if \(q\) q\.value = ''\s*await render\(''\)/)
  assert.match(ui, /api\.memDir\(activeMode\(\)\)/)
  assert.match(ui, /api\.memSweep\(activeMode\(\)\)/)
})
