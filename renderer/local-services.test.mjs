import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

/**
 * 本地服务面板：卡片布局 + 添加服务 + 添加模型。
 *
 * 这里的断言都是「结构还在不在」—— 面板是纯 DOM 拼出来的，没有可单测的函数，
 * 但把关键标记钉住，能挡住「改别的节时把这一整块误删」（之前路径胶囊就是
 * 这么没的：某次删 localPaths 引用把 pathButtons 一起带走了，没人发现）。
 */

test('[1] 本地服务那一节铺满整行，不再是抽屉的半个格子', () => {
  const html = read('renderer/index.html')
  const i = html.indexOf('data-fold="local"')
  assert.ok(i > 0, '找不到本地服务那一节')
  // 往回找这一节的 <section ...>
  const open = html.lastIndexOf('<section', i)
  const tag = html.slice(open, html.indexOf('>', open))
  assert.match(tag, /settings-section/, '应当是 settings-section')
  assert.match(tag, /\bwide\b/, '少了 wide —— 会被抽屉的两列网格挤成半宽')
  assert.match(read('renderer/style.css'), /\.drawer-body > \.settings-section\.wide \{ grid-column: 1 \/ -1; \}/)
})

test('[2] 服务列表与额外路径都走卡片网格', () => {
  const html = read('renderer/index.html')
  assert.match(html, /id="local-services-list" class="local-services ls-grid"/)
  assert.match(html, /id="local-extra-paths" class="local-services ls-grid"/)
  const css = read('renderer/style.css')
  assert.match(css, /\.ls-grid \{[^}]*grid-template-columns: repeat\(auto-fill, minmax\(430px, 1fr\)\)/)
  assert.match(css, /\.ls-card \{/)
  assert.match(css, /\.ls-card\.on \{ border-color: var\(--ok-line\); \}/)
  // 路径胶囊不再硬限 260px（卡片够宽时要能多看两段）
  assert.ok(!/\.ls-[^{]*\{[^}]*max-width:\s*260px/.test(css), '本地服务路径胶囊还钉在 260px，路径会被截成两段')
})

test('[3] 一个服务一张卡：启停、说明、路径、脚部动作都在', () => {
  const app = read('renderer/app.js')
  assert.match(app, /function localServiceCard\(s\) \{/)
  assert.match(app, /function pathChips\(s\) \{/)
  assert.match(app, /function openModelForm\(card, s\) \{/)
  assert.match(app, /'＋ 添加模型'/)
  assert.match(app, /function removeLocalServiceCard\(/)
  assert.match(app, /api\.localServiceAddModel\(/)
  assert.match(app, /api\.localServiceRemoveModel\(/)
  // 自定义服务：没填启动命令后端给 startable:false，按钮自然没有；填了就有 ——
  // 所以这里不能再按 custom 一刀切藏按钮
  assert.match(app, /if \(s\.startable !== false\) \{/)
  assert.ok(!app.includes('!s.custom'), '不应再按 custom 一刀切藏起启动/停止')
  assert.match(app, /function cmdRow\(card, s\) \{/)
  assert.match(app, /function openCmdForm\(card, s\) \{/)
  assert.match(app, /api\.localServiceSetCmd\(/)
  assert.match(app, /'改启动命令'/)
  assert.match(app, /'设置启动命令'/)
})

test('[4] 添加本地服务：表单字段齐、提交走 localServiceAdd', () => {
  const html = read('renderer/index.html')
  for (const id of ['btn-local-add', 'local-add-form', 'lsf-name', 'lsf-what', 'lsf-port', 'lsf-home', 'lsf-home-pick', 'lsf-cmd', 'lsf-models-add', 'lsf-models', 'lsf-save', 'lsf-cancel']) {
    assert.ok(html.includes(`id="${id}"`), `缺少 #${id}`)
  }
  const app = read('renderer/app.js')
  assert.match(app, /function addModelRow\(box\) \{/)
  assert.match(app, /api\.localServiceAdd\(\{/)
  assert.match(app, /if \(!name\) return toast\('先给它起个名字', 'warn'\)/)
  assert.match(app, /只从本地服务面板隐藏这张卡片/)
})

test('[5] 表单默认收着，且两次附加 display:none 压得住', () => {
  const html = read('renderer/index.html')
  assert.match(html, /<form id="local-add-form" class="ls-form" hidden>/)
  const css = read('renderer/style.css')
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/)
})

test('[6] 主进程通道 + preload 都接上了', () => {
  const main = read('main.js')
  for (const ch of ['localServices:addCustom', 'localServices:removeCustom', 'localServices:addModel', 'localServices:removeModel', 'localServices:setCmd']) {
    assert.ok(main.includes(`handle('${ch}'`), `main.js 缺 ${ch}`)
  }
  const pre = read('preload.mjs')
  for (const fn of ['localServiceAdd', 'localServiceRemove', 'localServiceAddModel', 'localServiceRemoveModel', 'localServiceSetCmd']) {
    assert.ok(pre.includes(`${fn}:`), `preload 缺 ${fn}`)
  }
})

test('[7] 自定义服务进列表：id 稳定、探活不炸、启动命令可选', () => {
  const lp = read('core/local-paths.js')
  assert.match(lp, /export function customServices\(\) \{/)
  assert.match(lp, /export function addCustomService\(/)
  assert.match(lp, /export function removeCustomService\(/)
  assert.match(lp, /export function addModel\(/)
  assert.match(lp, /export function removeModel\(/)
  assert.match(lp, /export function setCmd\(serviceId, cmd\) \{/)
  assert.match(lp, /function slugId\(name\) \{/)
  const ls = read('core/local-services.js')
  assert.match(ls, /function customEntries\(\) \{/)
  assert.match(ls, /function probePort\(port\) \{/)
  assert.match(ls, /startable: typeof s\.start === 'function'/)
  assert.match(ls, /custom: Boolean\(s\.custom\)/)
  // 填了 cmd 才有启停；启动走 spawn + shell，停止优先杀自己的进程树、其次按端口
  assert.match(ls, /const hasCmd = Boolean\(String\(c\.cmd \|\| ''\)\.trim\(\)\)/)
  assert.match(ls, /start: hasCmd \? \(\) => startCustom\(c\) : null,/)
  assert.match(ls, /spawn\(cmd, \{ shell: true, cwd: customCwd\(c\)/)
  assert.match(ls, /taskkill', \['\/PID', String\(live\.child\.pid\), '\/T', '\/F'\]/)
  assert.match(ls, /async function listenerPids\(port\)/)
  assert.match(ls, /cmd: String\(s\.cmd \|\| ''\),/)
})