/**
 * 三条剪辑路线（2026-12-25 第四轮）：剪映草稿 / HyperFrames / 内嵌剪辑台。
 *
 * 证明：① 路由值只认这三个；② 章节覆盖项目；③ 剪辑师在 timeline 路线只看到 timeline_*，
 * 剪映草稿与 HyperFrames 工具都被挡住；④ 界面里有第三个选项与「打开剪辑台」入口。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-route-'))
process.env.MANJU_STUDIO_HOME = home

const { EDIT_ROUTES, normalizeEditRoute, editRouteLabel, editRouteOf } = await import('../core/edit-route.js')
const { editorTool, editorCatalog } = await import('../core/editor-agent/tools.js')
const { editorState } = await import('../core/editor-agent/index.js')
const store = await import('../core/store.js')

test('R1. 路由值：三选一，未知/空回退剪映草稿；章节覆盖项目', () => {
  assert.deepEqual(EDIT_ROUTES.map((r) => r.id), ['jianying', 'hyperframes', 'timeline'])
  assert.equal(normalizeEditRoute('timeline'), 'timeline')
  assert.equal(normalizeEditRoute('hyperframes'), 'hyperframes')
  assert.equal(normalizeEditRoute('jianying'), 'jianying')
  assert.equal(normalizeEditRoute('nope'), 'jianying')
  assert.equal(normalizeEditRoute(''), 'jianying')
  assert.equal(editRouteLabel('timeline'), '内嵌剪辑台')
  assert.equal(editRouteLabel('nope'), '剪映草稿')

  const project = { editRoute: 'hyperframes', chapters: [{ id: 'C1', editRoute: 'timeline' }, { id: 'C2' }] }
  assert.equal(editRouteOf(project, 'C1'), 'timeline', '章节自己设了就用章节的')
  assert.equal(editRouteOf(project, 'C2'), 'hyperframes', '章节没设就用项目的')
  assert.equal(editRouteOf({ chapters: [{ id: 'C1' }] }, 'C1'), 'jianying', '都没设默认剪映草稿')
})

test('R2. timeline 路线的剪辑师工具表：只有 timeline_*，没有剪映草稿/HyperFrames', () => {
  const cat = editorCatalog('timeline')
  for (const name of ['timeline_read', 'timeline_seed', 'timeline_clip_trim', 'timeline_transition', 'timeline_clip_style', 'timeline_export_draft']) {
    assert.ok(editorTool(name, 'timeline'), `${name} 应可用`)
  }
  for (const name of ['render_film', 'preview_film', 'read_draft', 'relink_draft', 'list_drafts', 'delete_draft', 'write_edl', 'review_film', 'delete_film', 'generate_hyperframes', 'render_hyperframes']) {
    assert.equal(editorTool(name, 'timeline'), null, `${name} 应被挡住`)
    assert.ok(!cat.includes(name), `目录里不能出现 ${name}`)
  }
  assert.ok(editorTool('list_chapters', 'timeline'), '章节列表可留作只读上下文')
  assert.ok(cat.includes('timeline_clip_style'))
})

test('R3. 界面：路线选项框出现三项 + timeline 路线的「打开剪辑台」入口', () => {
  const app = read('renderer/app.js')
  assert.match(app, /EDIT_ROUTES/, '选项框要用共享的 EDIT_ROUTES')
  assert.match(app, /打开剪辑台/, 'timeline 路线要有进剪辑台的入口')
  assert.match(app, /内嵌剪辑台/, '路线文案要有内嵌剪辑台')
  const routeSrc = read('core/edit-route-handlers.js')
  assert.match(routeSrc, /normalizeEditRoute\(value\)/, '保存路线时必须归一化')
})

test('R4. editorState 按章节路线返回工具：timeline 项目拿到 timeline 工具、拿不到 render_film', async () => {
  store.writeProject({
    id: 'p-route', title: '路线剧', aspectRatio: '9:16',
    chapters: [{ id: 'C01', name: '第1集', editRoute: 'timeline' }],
    shots: [],
  })
  const st = await editorState('p-route')
  assert.equal(st.editRoute, 'timeline')
  const names = (st.tools || []).map((t) => t.name)
  assert.ok(names.includes('timeline_read'), 'timeline 路线要暴露 timeline_read')
  assert.ok(names.includes('timeline_clip_style'), 'timeline 路线要暴露样式工具')
  assert.ok(!names.includes('render_film'), 'timeline 路线不能暴露 render_film')
  assert.ok(!names.includes('generate_hyperframes'), 'timeline 路线不能暴露 HyperFrames')
})
