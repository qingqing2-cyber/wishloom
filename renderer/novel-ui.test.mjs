/**
 * 小说模式的「保存界面」与设置底栏（2026-12-02，用户 m18863：
 * 「小说模式里的左下角没有保存界面，设置里也没有恢复默认和保存」）。
 *
 * 风险点：这两处都是**跨文件**的（HTML 摆位置、JS 接线、main.js 落盘）。
 * 断言因此分三层：元素在文档里、接线在脚本里、字段在主进程的落盘白名单里。
 * 少任何一层，用户看到的都是「点了没反应」——那是这次要修的原始症状。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const html = read('renderer/novel-mode.html')
const mode = read('renderer/novel-mode.js')
const settings = read('renderer/novel-settings.js')
const main = read('main.js')
const store = read('core/store.js')

test('左栏有「保存界面」按钮，且在设置按钮上面', () => {
  assert.match(html, /id="btn-save-ui"/)
  assert.match(html, /保存界面/)
  const saveUi = html.indexOf('id="btn-save-ui"')
  const btnSettings = html.indexOf('id="btn-settings"')
  assert.ok(saveUi > 0 && btnSettings > 0)
  // 人找「保存界面」的手和找「设置」的手是同一条路线，两个按钮要挨着
  assert.ok(saveUi < btnSettings, '保存界面应排在设置按钮之前')
})

test('保存界面按钮接了 saveUiLayout，落盘字段是小说自己的两个宽度 + 窗口', () => {
  assert.match(mode, /\$\('#btn-save-ui'\)\.onclick = saveUiLayout/)
  assert.match(mode, /async function saveUiLayout\(\)/)
  assert.match(mode, /api\.saveUiLayout\(/)
  assert.match(mode, /novelNavWidth:/)
  assert.match(mode, /novelAgentWidth:/)
})

test('栏宽在 localStorage 丢失时回落到 config 里存的那份', () => {
  assert.match(mode, /let uiCfg = \{\}/)
  assert.match(mode, /uiCfg\?\.novelNavWidth/)
  assert.match(mode, /uiCfg\?\.novelAgentWidth/)
  // boot 里读到配置就要把 uiCfg 填上，否则回落永远是空的
  assert.match(mode, /uiCfg = cfg\?\.ui \|\| \{\}/)
})

test('设置抽屉底部有「改动会自动保存 / 恢复默认设置 / 保存设置」', () => {
  for (const sel of ['drawer-foot', 'cfg-save-state', 'btn-reset-config', 'btn-save-config']) {
    assert.ok(html.includes(sel), `少了 ${sel}`)
  }
  // 底栏必须在 drawer-main 之后、#drawer 之内 —— 挂在 body 上就不会跟着抽屉收放
  const mainClose = html.indexOf('<div class="drawer-foot">')
  assert.ok(mainClose > 0)
  const drawerStart = html.indexOf('class="drawer nm-drawer"')
  assert.ok(drawerStart > 0 && drawerStart < mainClose)
})

test('两个按钮都接了处理：保存走 patchConfig，恢复走出厂确认 + resetConfig', () => {
  assert.match(settings, /function bindFooter\(\)/)
  assert.match(settings, /function collectSettingsPatch\(\)/)
  assert.match(settings, /bindFooter\(\)\r?\n\s*setCat\('general'\)/) // 必须在 bindSettings 里被调用
  assert.match(settings, /api\.patchConfig\(collectSettingsPatch\(\)\)/)
  assert.match(settings, /askConfirm\(\{/)
  assert.match(settings, /api\.resetConfig\(\)/)
  // 恢复出厂后要叫小说侧按新配置重刷主题，不能靠重载页面（正文会丢）
  assert.match(settings, /manju:settings-reset/)
  assert.match(mode, /addEventListener\('manju:settings-reset'/)
})

test('落盘白名单：ui:save 只写传过来的键，新字段是小说自己的', () => {
  // 无条件写 railWidth 会让小说保存时把短剧的栏宽清成 null
  assert.match(main, /if \('railWidth' in src\)/)
  assert.match(main, /if \('novelNavWidth' in src\)/)
  assert.match(main, /if \('novelAgentWidth' in src\)/)
  assert.match(store, /novelNavWidth: null/)
  assert.match(store, /novelAgentWidth: null/)
})

test('右栏宽度上限已调高（1200），且拖拽时给中间正文留 MAIN_MIN', () => {
  // 2026-12-19 用户反馈：右栏拉到 760 就拉不动了；上限放到 1200，
  // 真正生效的是 agentWidthMax()（不超过 1200，同时保证中间还剩 MAIN_MIN）。
  assert.match(mode, /const AGENT_W_MAX = 1200/)
  assert.match(mode, /const MAIN_MIN = 260/)
  assert.match(mode, /function agentWidthMax\(\)/)
  assert.match(mode, /Math\.min\(agentWidthMax\(\), Math\.round\(px\)\)/)
})

test('点弹层里的按钮不算「点抽屉外面」：确认框开着，抽屉不许先关', () => {
  // askConfirm 的 .modal 是 append 到 body 的，不在 #drawer 里；
  // 少这一条守卫，点「卸载 / 恢复出厂」的确认键会把设置页一起关掉。
  assert.match(settings, /closest\?\.\('\.modal'\)/)
  const block = settings.slice(settings.indexOf("document.addEventListener('mousedown'"))
  assert.match(block.slice(0, 700), /if \(e\.target\.closest\?\.\('\.modal'\)\) return/)
})
