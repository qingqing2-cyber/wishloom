/**
 * 方向 D QA 修复回归（界面 / IPC / 设置 / 死代码 / 文档）。
 *
 * 这些缺陷大多跨 HTML / 渲染脚本 / 主进程三层，单测只守「关键接线不退回」：
 * 每一类断言都直接对照报告里的行号点，改回去就会红。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { chapterIdForOutline } from '../renderer/chapter-identity.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const main = read('main.js')
const mode = read('renderer/novel-mode.js')
const settings = read('renderer/novel-settings.js')
const app = read('renderer/app.js')
const html = read('renderer/novel-mode.html')
const indexHtml = read('renderer/index.html')
const splash = read('renderer/splash.js')

test('D2 / C9：threads:sync 用 chapterIdForOutline 把 CHxxx 映射成 C01，UI 读数字 added', () => {
  assert.match(main, /import \{ chapterIdForOutline \} from '\.\/renderer\/chapter-identity\.js'/)
  const sync = main.slice(main.indexOf("handle('threads:sync'"), main.indexOf("handle('threads:sync'") + 700)
  assert.match(sync, /chapterIdForOutline\(c, cardChapters\)/)
  assert.match(sync, /bps\.byId\[cid\]/)
  assert.match(mode, /const n = Number\(r\?\.added\) \|\| 0/)
  const syncFn = mode.slice(mode.indexOf('async function syncThreadsFromBlueprint'), mode.indexOf('async function syncThreadsFromBlueprint') + 400)
  assert.doesNotMatch(syncFn, /\.added\?\.length/)
  // 映射本身：CH 条目按标题/序号找回章节卡 id
  const entry = { id: 'CH933912', title: '第一章 起风' }
  const cards = [{ id: 'C01', name: '第一章 起风' }]
  assert.equal(chapterIdForOutline(entry, cards), 'C01')
})

test('B15：style:extract / library:rerank 先 withPromptRoots(id)', () => {
  for (const ch of ['style:extract', 'library:rerank']) {
    const at = main.indexOf(`handle('${ch}'`)
    assert.ok(at > 0, `少了 ${ch}`)
    const body = main.slice(at, at + 260)
    assert.match(body, /withPromptRoots\(id\)/, `${ch} 没调 withPromptRoots(id)`)
  }
})

test('B2 UI：内置态显示生效内容，保存不写空串', () => {
  assert.match(settings, /tplInvoke\('promptRead', tplKey, tplLang, 'builtin'\)/)
  assert.match(settings, /role\.value = tplDoc\.systemRole\s*\n\s*guidance\.value = tplDoc\.taskGuidance/)
  assert.match(settings, /if \(systemRole\.trim\(\)\) payload\.systemRole = systemRole/)
  assert.match(settings, /if \(taskGuidance\.trim\(\)\) payload\.taskGuidance = taskGuidance/)
})

test('D8：tplInvoke 检查内层 {ok:false} 并抛错', () => {
  const fn = settings.slice(settings.indexOf('async function tplInvoke'), settings.indexOf('async function tplInvoke') + 700)
  assert.match(fn, /out && typeof out === 'object' && out\.ok === false/)
  assert.match(fn, /throw new Error\(out\.error/)
})

test('D3：启动动画真的读 ui.launchAnimation；死开关从界面移除；dshWebUrl 有入口', () => {
  assert.match(splash, /launchAnimation === false/)
  assert.match(splash, /skipAnim/)
  for (const dead of ['cfg-dev-platform', 'cfg-update-source', 'btn-save-update-source']) {
    assert.ok(!html.includes(`id="${dead}"`), `小说页不该再有 ${dead}`)
    assert.ok(!indexHtml.includes(`id="${dead}"`), `短剧页不该再有 ${dead}`)
  }
  assert.match(html, /id="cfg-dsh-web-url"/)
  assert.match(indexHtml, /id="cfg-dsh-web-url"/)
  assert.match(settings, /dev: \{ dshWebUrl: v \}/)
  assert.match(app, /dev: \{ dshWebUrl: v \}/)
})

test('D5：右栏收起/展开按钮存在，启动按 novelAgentCollapsed 还原', () => {
  assert.match(html, /id="btn-fold-agent"/)
  assert.match(html, /id="btn-unfold-agent"/)
  assert.match(mode, /uiCfg\.novelAgentCollapsed[\s\S]{0,80}setAgentCollapsed|setAgentCollapsed\(Boolean\(uiCfg\.novelAgentCollapsed\)\)/)
})

test('D6：小说模型有「模型管理」入口，modelsPicked/modelsExtra 生效', () => {
  assert.match(html, /id="btn-manage-novel-llm-models"/)
  assert.match(settings, /import \{[^}]*openModelManager[^}]*\} from '\.\/model-picker\.js'/)
  assert.match(settings, /openModelManager\('llm', pid\)/)
  assert.match(settings, /pickedOf\(cfg, 'llm', activeId\)/)
  assert.match(settings, /patchCfg: async \(patch\)/)
  assert.match(settings, /mergeSources: \(kind, providerId\)/)
})

test('D7：添加检索服务拉模型按 spec.modelKind（embedding）过滤', () => {
  assert.match(settings, /api\.draftModels\(spec\?\.modelKind \|\| channel/)
})

test('D9：人称 combo 也画成分段按钮', () => {
  const block = mode.slice(mode.indexOf('const segOpts ='), mode.indexOf('const segOpts =') + 1200)
  assert.match(block, /f\.combo && Array\.isArray\(f\.opts\)/)
  assert.match(block, /for \(const opt of segOpts\)/)
})

test('D10：zoom / fontScale 统一读写，两端范围一致', () => {
  assert.match(settings, /api\.patchConfig\(\{ ui: \{ zoom: pct, fontScale: pct \/ 100 \} \}\)/)
  assert.match(app, /applyUi\(\{ fontScale: pct \/ 100, zoom: pct \}, '字体大小'\)/)
  assert.match(app, /Number\(ui\.zoom\) \|\| Math\.round\(\(Number\(ui\.fontScale\) \|\| 1\) \* 100\)/)
  assert.match(mode, /applyZoom\(Number\(uiCfg\.zoom\) \|\| Math\.round\(\(Number\(uiCfg\.fontScale\) \|\| 1\) \* 100\)\)/)
  assert.match(indexHtml, /id="font-scale"[^>]*min="80" max="140"/)
  assert.match(html, /id="font-scale"[^>]*min="80" max="140"/)
})

test('D11：README / docs 数字与实现对齐', () => {
  const readme = read('README.md')
  assert.doesNotMatch(readme, /日更曲线|连续天数|单章目标完成度/)
  assert.match(readme, /41 个本地动作/)
  assert.match(readme, /短剧线 38 个、小说线 43 个/)
  const docDev = read('docs/开发手册.md')
  assert.match(docDev, /短剧线技能包（38 个）/)
  assert.match(docDev, /小说线技能包（43 个）/)
  const docMem = read('docs/记忆与压缩与配乐.md')
  assert.doesNotMatch(docMem, /\.probe\//)
  assert.match(docMem, /toolsForMode|113/)
})

test('D12：死掉的 tracebar 代码清掉；manuscriptExport 有界面入口', () => {
  assert.doesNotMatch(mode, /paintTraceBar|#nm-tracebar/)
  assert.doesNotMatch(app, /paintTraceBar|#agent-tracebar/)
  assert.match(html, /id="btn-manuscript-export"/)
  assert.match(read('renderer/novel-writing.js'), /api\.manuscriptExport\(pid\(\)\)/)
})

test('D4 / B14：短剧页也不留已移除开发者控件绑定', () => {
  assert.doesNotMatch(app, /\$\('#btn-show-changelog'\)|\$\('#btn-dev-agent-prompt'\)|\$\('#cfg-force-install'\)/)
  assert.doesNotMatch(app, /\$\('#cfg-dev-platform'\)|\$\('#cfg-update-source'\)/)
})

test('收尾 1：Approve/Skip、剪辑师、import:enrich 都先 withPromptRoots(id)', () => {
  for (const ch of [
    'flow:agentApprove', 'flow:agentSkip',
    'edit:editorState', 'edit:editorSend', 'edit:editorApprove', 'edit:editorSkip',
    'import:enrich',
  ]) {
    const at = main.indexOf(`handle('${ch}'`)
    assert.ok(at > 0, `少了 ${ch}`)
    const body = main.slice(at, at + 320)
    assert.match(body, /withPromptRoots\(id\)/, `${ch} 没调 withPromptRoots(id)`)
  }
})

test('收尾 2a：正文.md.bak 恢复：IPC + preload + 按钮 + 二次确认', () => {
  assert.match(main, /handle\('manuscript:readBackup'/)
  assert.match(read('preload.cjs'), /manuscriptReadBackup: \(projectId, chapterId\) => call\('manuscript:readBackup'/)
  assert.match(read('preload.mjs'), /manuscriptReadBackup: \(projectId, chapterId\) => call\('manuscript:readBackup'/)
  assert.match(read('scripts/ipc-manifest.mjs'), /'manuscript:readBackup': 'read'/)
  assert.match(html, /id="btn-ch-restore-backup"/)
  assert.match(mode, /api\.manuscriptReadBackup\(projectId, chapterId\)/)
  const fn = mode.slice(mode.indexOf("$('#btn-ch-restore-backup').onclick"), mode.indexOf("$('#btn-ch-del').onclick"))
  assert.match(fn, /askConfirm\(/)
  assert.match(fn, /api\.manuscriptWrite\(projectId, chapterId, backupText\)/)
})

test('收尾 2b：formatErrors 在关于页最小展示（有才显示）', () => {
  assert.match(html, /id="about-format-errors"[^>]*hidden/)
  assert.match(settings, /function paintAgentFormatErrors\(\)/)
  assert.match(settings, /p\?\.agent\?\.formatErrors/)
  assert.match(settings, /paintAgentFormatErrors\(\)\s*\n\s*paintUpdaterUi\(\)/)
})

test('收尾 3：dsh:openWeb 接到界面上，dshOpenWeb 不再是死通道', () => {
  assert.match(html, /id="btn-open-dsh-web"/)
  assert.match(indexHtml, /id="btn-open-dsh-web"/)
  assert.match(settings, /api\.dshOpenWeb\(\)/)
  assert.match(app, /api\.dshOpenWeb\(\)/)
})
