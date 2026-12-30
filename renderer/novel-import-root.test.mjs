/**
 * 「导入已有小说」也要能选资产文件位置（2026-12-07，用户 m06388：
 * 「软件内导入小说的页面不能选创建的资产文件位置……你帮我改一下」）。
 *
 * 导入和「新开一本」是同一件事的两种起点，位置选择不该只在后者有。
 * 风险点照旧是跨文件：HTML 摆了那一行、JS 把选到的 root 接进建书请求、
 * 主进程真的按 root 落盘。少任何一层，用户看到的是「选了文件夹，书却建到默认位置」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const html = read('renderer/novel-mode.html')
const mode = read('renderer/novel-mode.js')
const main = read('main.js')
const importBook = read('core/import-book.js')

/** 截出 #modal-import 那一段 HTML，避免误匹配到 #modal-book 里同名的「放在哪儿」。 */
function importModalHtml() {
  const from = html.indexOf('<div id="modal-import"')
  const to = html.indexOf('<!-- 添加文本通道')
  assert.ok(from > 0 && to > from, '找不到导入弹窗的 HTML')
  return html.slice(from, to)
}

test('导入弹窗里有「放在哪儿」一行，复用 .root-row（与新建小说同一套样式）', () => {
  const seg = importModalHtml()
  assert.match(seg, /<label>放在哪儿/)
  assert.match(seg, /class="root-row"/)
  assert.match(seg, /id="imp-root-input"/)
  assert.match(seg, /id="btn-imp-root"[^>]*>选择…</)
  assert.match(seg, /id="btn-imp-root-clear"/)
  // 与「新开一本」一致：位置行排在作者名下面
  const author = seg.indexOf('id="imp-author"')
  const rootRow = seg.indexOf('id="imp-root-input"')
  assert.ok(author > 0 && rootRow > author, '「放在哪儿」应排在作者名之后')
})

test('选文件夹走主进程的 pickProjectRoot，并回填到输入框', () => {
  assert.match(mode, /api\.pickProjectRoot\(\{ title: '选一个文件夹放这本小说' \}\)/)
  // openImportHint 里拿到 dir 之后写进 root 并重画
  assert.match(mode, /const rootIn = \$\('#imp-root-input'\)/)
  assert.match(mode, /const btnRoot = \$\('#btn-imp-root'\)/)
  assert.match(mode, /if \(r && !r\.canceled && r\.dir\) \{\s*root = r\.dir\s*paintRoot\(\)/)
})

test('建书请求把 root 一起交给 import:create', () => {
  assert.match(mode, /api\.importCreate\(\{[^}]*\broot\b[^}]*\}\)/s)
  // 主进程：透传给 createBookFromText，后者再把 root 交给 store.createProject
  assert.match(main, /handle\('import:create', async \(payload\) => \{[\s\S]{0,500}?importBook\.createBookFromText\(\{ \.\.\.\(payload \|\| \{\}\)/)
  assert.match(importBook, /export async function createBookFromText\(\{[^}]*\broot = ''[^}]*\} = \{\}\)/)
  assert.match(importBook, /store\.createProject\(\{[^}]*\broot: String\(root \|\| ''\)/s)
})

test('「默认」按钮清空位置；关掉弹窗重开会清掉上一次选的文件夹', () => {
  assert.match(mode, /btnRootClear\.onclick = \(\) => \{\s*root = ''\s*paintRoot\(\)/)
  // close() 里重置 root：上一次选的文件夹是上一本书的，不该带进下一本
  const closeBody = mode.slice(mode.indexOf('const close = () => {', mode.indexOf('function openImportHint')), mode.indexOf('const render = () => {', mode.indexOf('function openImportHint')))
  assert.match(closeBody, /root = ''/)
  assert.match(closeBody, /paintRoot\(\)/)
})

test('建好之后的提示里带上所选位置（与新建小说一致）', () => {
  // 导入建书成功的 toast：有位置时附一句，让用户当场确认书落在哪。
  // 实现是 `if (root) bits.push(...)`；「新开一本」那边是三元 `root ? \`...\``，
  // 两种都是「有位置才报」，都认。
  const okBody = mode.slice(mode.indexOf('okBtn.onclick = async () => {', mode.indexOf('function openImportHint')), mode.indexOf("$('#btn-imp-cancel').onclick = close"))
  assert.match(okBody, /放在 \$\{(?:rootShown|root)\}/)
})
