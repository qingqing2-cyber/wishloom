import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const html = read('renderer/novel-mode.html')
const settings = read('renderer/novel-settings.js')
const css = read('renderer/style.css')

test('小说设置导航含开发者分类，且居记忆与关于之间', () => {
  assert.match(html, /<nav id="settings-nav" class="settings-nav">/)
  assert.match(html, /class="sn-item" type="button" data-cat="dev">开发者</)
  const nav = html.slice(html.indexOf('id="settings-nav"'), html.indexOf('class="drawer-body"'))
  const mem = nav.indexOf('data-cat="memory"')
  const dev = nav.indexOf('data-cat="dev"')
  const about = nav.indexOf('data-cat="about"')
  assert.ok(mem > 0 && mem < dev && dev < about, '开发者要排在记忆与关于之间')
})

test('开发者小节只剩真控件：tools / 引导 / DSH 地址 / localStorage', () => {
  const sec = html.slice(html.indexOf('<section class="settings-section wide" data-cat="dev">'))
  const end = sec.indexOf('</section>')
  const body = sec.slice(0, end)
  for (const id of ['btn-devtools', 'btn-reset-wizard', 'cfg-dsh-web-url', 'btn-save-dsh-web-url',
    'btn-ls-import', 'btn-ls-export', 'btn-ls-refresh', 'ls-file', 'ls-list']) {
    assert.ok(body.includes('id="' + id + '"'), '开发者小节少了 ' + id)
  }
  // 2026-12-06 有意移除的（更新说明 / 手动安装插件 / 模拟平台 / 自定义更新源）与无效按钮不许再回来
  for (const id of ['btn-show-changelog', 'btn-dev-provider', 'btn-dev-agent-prompt',
    'cfg-dev-platform', 'cfg-update-source', 'btn-save-update-source',
    'cfg-node-target', 'btn-pick-node-file', 'node-install-status', 'cfg-node-url',
    'btn-install-node-url', 'cfg-force-install']) {
    assert.ok(!body.includes('id="' + id + '"'), '开发者小节不该再有 ' + id)
    assert.ok(!settings.includes('#'.length ? "'#" + id + "'" : id), 'novel-settings.js 里不该再绑定 ' + id)
  }
  assert.ok(!body.includes('id="local-tools-section"'), '不该把本地工具搬进小说模式')
  assert.ok(!/id="(magpie|comfy|localService)/.test(body), '不该把本地服务搬进小说模式')
})

test('开发者控件接线齐全：render + bind + 进页加载', () => {
  assert.match(settings, /function renderDevCat\(\)/)
  assert.match(settings, /function renderLocalStorageList\(\)/)
  assert.match(settings, /function bindDevCat\(\)/)
  assert.match(settings, /if \(cat === 'dev'\) renderDevCat\(\)/)
  const bs = settings.indexOf('export function bindSettings()')
  assert.ok(bs > 0)
  const bindFn = settings.slice(bs, settings.indexOf('function bindFooter()', bs) > 0 ? settings.indexOf('function bindFooter()', bs) : bs + 3000)
  assert.ok(bindFn.includes('bindDevCat()'), 'bindSettings 里没接 bindDevCat')
  assert.match(settings, /api\.openDevTools\(\)/)
  assert.match(settings, /cfg-dsh-web-url/)
  assert.doesNotMatch(settings, /api\.getChangelog\(/)
  assert.doesNotMatch(settings, /api\.getAgentPrompt\(/)
  assert.doesNotMatch(settings, /api\.saveAgentPrompt\(/)
  assert.doesNotMatch(settings, /api\.nodeInstallFile\(/)
  assert.doesNotMatch(settings, /api\.nodeInstallUrl\(/)
  assert.match(settings, /localStorage\.setItem\(k/)
})

test('共享样式类都在（不另写一套 CSS）', () => {
  for (const cls of ['.sw-row', '.inline-row', '.ls-list', '.ls-row', '.ls-key', '.ls-val', '.ls-tools', '.ls-empty']) {
    assert.ok(css.includes(cls), 'style.css 缺 ' + cls)
  }
})
