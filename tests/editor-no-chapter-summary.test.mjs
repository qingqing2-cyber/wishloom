import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

// 2026-12-26 22:30 用户截图：编辑区底栏左侧冒出一大段「李星辞以藤蔓和血液为代价净化被污染的巨鳄…」，
// 那是 chapters[].summary（给 Agent 做上下文用的章节摘要），不该显示在编辑器底栏里。已移除界面展示，数据保留。
test('编辑器底栏不再显示章节摘要（ch-summary 已从界面与脚本里拿掉）', () => {
  const html = read('renderer/novel-mode.html')
  const js = read('renderer/novel-mode.js')
  const css = read('renderer/novel-mode.css')
  assert.ok(!/id="ch-summary"/.test(html), '编辑区底栏不应再有 #ch-summary 元素')
  assert.ok(!/ch-summary/.test(js), '脚本不应再往 ch-summary 写章节摘要')
  assert.ok(!/\.ch-summary\b/.test(css), '相关样式一并清掉')
  // 底栏工具条还在，没被误删
  assert.match(html, /class="editor-foot"[\s\S]*class="write-tools"[\s\S]*id="cw-mode"/, '共写档位/工具条仍要留在底栏')
})

test('章节摘要数据本身保留（Agent 上下文还要用），只是不展示在编辑器', () => {
  const js = read('renderer/novel-mode.js')
  assert.match(js, /\.summary\b/, 'novel-mode.js 里其他地方仍会读 summary（如章纲/前情）')
})
