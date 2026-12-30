import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')

/**
 * Skill 页的删除模式。
 *
 * 交互是：点「删除」→ 按钮变「退出」、边上冒出「确定」→ 点卡片成选中 → 确定 →
 * 二次确认 → 删（目录挪进 skill-trash）。选中是独立的 picked 集合，不能跟
 * 启用开关共用状态 —— 一旦混了，删一半的 skill 会被顺手停用。
 */

test('[1] 两个模式的工具条都有「删除 / 确定」，且都在「刷新」左边', () => {
  for (const file of ['renderer/index.html', 'renderer/novel-mode.html']) {
    const html = read(file)
    const del = html.indexOf('id="btn-skill-del"')
    const ok = html.indexOf('id="btn-skill-del-ok"')
    const refresh = html.indexOf('id="btn-skill-refresh"')
    assert.ok(del > 0, `${file} 没有 #btn-skill-del`)
    assert.ok(ok > del, `${file} 的「确定」应在「删除」之后`)
    assert.ok(del < refresh, `${file} 的「删除」应在「刷新」左边`)
    assert.match(html.slice(ok, ok + 120), /hidden/, '「确定」默认应当是 hidden 的')
  }
})

test('[2] 删除模式由 skill-panes 的控制器管理，选中集合独立', () => {
  const js = read('renderer/skill-panes.js')
  assert.match(js, /let delMode = false/)
  assert.match(js, /const picked = new Set\(\)/)
  assert.match(js, /return \{\s*setDeleteMode\(on\)/, '控制器要暴露 setDeleteMode')
  assert.match(js, /getSelected: \(\) => \[\.\.\.picked\]/)
  assert.match(js, /classList\.toggle\('skill-del-mode'/)
  // 选中只加类名，不碰 s.enabled —— 这是「别和启用状态搞混」的那条
  assert.match(js, /row\.classList\.remove\('picked'\)/)
  assert.doesNotMatch(js, /picked[\s\S]{0,80}\.enabled\s*=/, '选中不该改 enabled')
  // 删除模式下不许拖动（拖拽会顺手把卡片挪栏）
  assert.match(js, /if \(delMode\) \{ e\.preventDefault\(\); return \}/)
})

test('[3] 短剧侧：进入/退出删除模式、确定按钮跑二次确认', () => {
  const app = read('renderer/app.js')
  assert.match(app, /let skillPanesCtl = null/)
  assert.match(app, /let skillDelMode = false/)
  assert.match(app, /function paintSkillDelUi\(\)/)
  assert.match(app, /del\.textContent = skillDelMode \? '退出' : '删除'/)
  assert.match(app, /skillPanesCtl\?\.setDeleteMode\(skillDelMode\)/, '刷新后要恢复删除模式')
  assert.match(app, /const dirs = skillPanesCtl\?\.getSelected\?\.\(\) \|\| \[\]/)
  assert.match(app, /if \(!dirs\.length\) return toast\('先点几张卡片选中，再点「确定」', 'warn'\)/)
  assert.match(app, /okText: `删除 \$\{dirs\.length\} 个`/)
  assert.match(app, /danger: true/)
  assert.match(app, /api\.skillDelete\(dirs, 'drama'\)/)
})

test('[4] 小说侧有同一套，且不重复实现选择逻辑', () => {
  const js = read('renderer/novel-settings.js')
  assert.match(js, /let novelSkillCtl = null/)
  assert.match(js, /let novelSkillDelMode = false/)
  assert.match(js, /function paintNovelSkillDelUi\(\)/)
  assert.match(js, /novelSkillCtl\?\.getSelected\?\.\(\)/)
  assert.match(js, /api\.skillDelete\(dirs, 'novel'\)/)
  // 小说侧不自己写一套点选 —— 两栏那份是共用的
  assert.doesNotMatch(js, /new Set\(\)[\s\S]{0,40}picked/, '小说侧不该再维护一份选中集合')
})

test('[5] 后端：删除 = 挪进 skill-trash，逐个删不整批失败', () => {
  const pack = read('core/skills-pack.js')
  assert.match(pack, /export async function uninstallSkill\(dir, mode = 'drama'[^)]*\)/)
  assert.match(pack, /skill-trash/)
  assert.match(pack, /fs\.renameSync\(from, dest\)/)
  assert.match(pack, /技能?.*SKILL\.md|SKILL\.md/, '必须确认是 skill 目录才动')

  const main = read('main.js') + read('core/main-settings.js')
  assert.match(main, /handle\('skill:deleteMany'/)
  assert.match(main, /failed\.push\(\{ dir: d, error: String\(e\?\.message \|\| e\) \}\)/)

  assert.match(read('preload.mjs'), /skillDelete: \(dirs, mode\) => call\('skill:deleteMany', dirs, mode\)/)
})

test('[7] 小说侧的弹层要压过抽屉（抽屉 z70，通用 modal 只有 40）', () => {
  const css = read('renderer/style.css')
  assert.match(css, /\.modal\.over-drawer\s*\{\s*z-index:\s*var\(--z-modal\)/)
  const zModal = Number((css.match(/--z-modal:\s*(\d+)/) || [])[1])
  const zPanel = Number((css.match(/--z-panel:\s*(\d+)/) || [])[1])
  assert.ok(zModal > zPanel && zPanel > 0, '弹层层级 --z-modal 必须高于抽屉层 --z-panel')
  const js = read('renderer/novel-settings.js')
  // 两处弹层：确认框、输入框 —— 都得带这个类，否则只暗不显
  assert.ok((js.match(/el\('div', 'modal show over-drawer'\)/g) || []).length >= 2, '小说侧设置弹层都应带 over-drawer 类')
  assert.match(read('renderer/novel-mode.css'), /\.nm-drawer\s*\{\s*z-index:\s*var\(--z-drawer\)/)
  const baseCss = read('renderer/style.css')
  const zDrawer = Number((baseCss.match(/--z-drawer:\s*(\d+)/) || [])[1])
  assert.ok(zDrawer > 0 && zDrawer < zModal, '抽屉 --z-drawer 必须低于弹层 --z-modal')
})

test('[6] 选中的样子：描边 + 底色 +「待删」，且删除模式里藏掉开关', () => {
  const css = read('renderer/style.css')
  assert.match(css, /\.skill-row\.picked \{/)
  assert.match(css, /\.skill-row\.picked \.sk-name::after \{ content: '（待删）'/)
  assert.match(css, /\.skill-del-mode \.skill-row \{ cursor: pointer; user-select: none; \}/)
  assert.match(css, /\.skill-del-mode \.skill-row \.sk-switch,\s*\n\.skill-del-mode \.skill-row \.sk-tools \{ display: none; \}/)
})