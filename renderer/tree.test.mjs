/**
 * 左栏章节树的静态断言（不启 Electron）。
 *
 * 和 verify-tree.mjs 分工：那边证明「真窗口里长出来了」，这边钉住
 * 「别在后续改动里被悄悄删掉」。三栏布局那次就是静态全绿、真窗口掉第二行，
 * 反过来也有：真窗口看着对，改一行 app.js 就把树删了没人发现。
 * 两边都要。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const html = read('renderer/index.html')
const app = read('renderer/app.js')
const css = read('renderer/style.css')

test('[1] 左栏有章节树容器，且默认隐藏', () => {
  // hidden 是必须的：没项目 / 没章节时整块不该占左栏高度
  assert.match(html, /<div id="rail-tree-wrap"[^>]*hidden/)
  assert.match(html, /<div id="chapter-tree"/)
  assert.match(html, /id="btn-toggle-tree"/)
  // 2026-12-04 改版后收进「章节」标签页（in-chapters），不再夹在旧 #rail 与 #rail-resizer 之间
  assert.match(html, /id="rail-tree-wrap" class="[^"]*in-chapters[^"]*"/)
  const treeAt = html.indexOf('id="rail-tree-wrap"')
  assert.ok(treeAt > 0 && html.indexOf('id="btn-board-mode"') < treeAt, '章节树应收在章节标签页工具条下方')
})

test('[2] renderChapterTree 的骨架：读当前章、只画这一章的镜头', () => {
  assert.match(app, /function renderChapterTree\(\)/)
  // 只画当前章镜头（一本 108 章全铺进来会滚到手酸）
  assert.match(app, /const cur = currentChapter\(\)/)
  assert.match(app, /\(p\.shots \?\? \[\]\)\.filter\(\(s\) => \(s\.chapterId \|\| c\.id\) === c\.id\)/)
  // 没项目 / 没章节 → 整块藏起来
  assert.match(app, /if \(!p \|\| !chapters\.length\) \{[\s\S]{0,80}wrap\.hidden = true/)
  assert.match(app, /wrap\.hidden = false/)
})

test('[3] 章节树默认收起（不上来就展开当前章），折叠状态存在 state.treeOpen', () => {
  assert.match(app, /treeOpen: new Set\(\)/)
  assert.match(app, /const openIds = state\.treeOpen instanceof Set \? state\.treeOpen : \(state\.treeOpen = new Set\(\)\)/)
  // 「默认展开」这件事最多只能发生一次：原来写 `if (cur && !openIds.size)`，
  // 用户把当前章收起后集合变空，下一次 render 又补回来 → 看上去「点一下、闪一下」。
  // 后来连一次都不展开了（140 镜的章节一展开就把左栏铺满），只置 treeInit 记「做过了」，
  // 之后完全听用户的。
  assert.match(app, /if \(cur && !state\.treeInit\) \{\s*state\.treeInit = true/)
  assert.ok(!/openIds\.add\(cur\.id\)/.test(app),
    '不要自动展开当前章：镜头多的章会把整条左栏铺满，滚到手酸')
  assert.ok(!/if \(cur && !openIds\.size\) openIds\.add\(cur\.id\)/.test(app),
    '不能用「集合空就补当前章」的写法，那会让收起的章自己弹回来')
  // 和 collapsedLetters 相反的存法：章节太多，存「开着的」更省
  assert.match(app, /openIds\.delete\(c\.id\)/)
  assert.match(app, /openIds\.add\(c\.id\)/)
})

test('[4] 点章名切章，点镜头跳到那一镜', () => {
  // 点章名：换 state.chapterId + 重画三件套
  assert.match(app, /state\.chapterId = c\.id[\s\S]{0,120}state\.sel\.clear\(\)[\s\S]{0,120}renderHeader\(\)[\s\S]{0,120}renderTabs\(\)[\s\S]{0,120}renderToolbar\(\)[\s\S]{0,120}renderCards\(\)/)
  // 已经是当前章就只切折叠，不白重画中栏
  assert.match(app, /if \(isCur\) \{[\s\S]{0,160}renderChapterTree\(\)[\s\S]{0,40}return/)
  // 点镜头：切剧本标签 + 滚到那张卡 + 闪一下（和画布双击同一条路）
  assert.match(app, /if \(state\.tab !== 'script'\) goTab\('script'\)/)
  assert.match(app, /cards\.find\(\(x\) => x\.dataset\.id === sid\)/)
  assert.match(app, /target\.scrollIntoView\(\{ block: 'center', behavior: 'smooth' \}\)/)
  assert.match(app, /target\.classList\.add\('cast-flash'\)/)
})

test('[5] 树跟着 renderCards 一起重画（切章/切项目/拆完镜都同步）', () => {
  // 挂在 renderCards 最前面：switchTab / useChapterThen / refreshProject / openProject
  // 最后都会走到它，挂这里一处就够，不用四处补
  const idx = app.indexOf('function renderCards()')
  // 窗口要够大：renderCards 开头现在先挂树、再判画布模式（早退）、才清空卡牌区，
  // 400 字符已经装不下那两段了。这里钉的是「先后顺序」，不是「隔多少字」。
  const head = app.slice(idx, idx + 1200)
  assert.match(head, /renderChapterTree\(\)/)
  // 而且必须在 box.innerHTML='' 之前（否则 renderCards 早退时树就不更新了）
  assert.ok(head.indexOf('renderChapterTree()') < head.indexOf("box.innerHTML = ''"),
    'renderChapterTree 要在清空卡牌之前调用')
})

test('[6] 收起按钮只折内容，不丢状态', () => {
  assert.match(app, /\$\('#btn-toggle-tree'\)\.onclick/)
  assert.match(app, /wrap\.classList\.toggle\('collapsed'\)/)
  // 只切 class，不碰 state.treeOpen —— 再展开时开着的章还在
  const block = app.slice(app.indexOf("$('#btn-toggle-tree').onclick"))
  assert.ok(!/state\.treeOpen\s*=\s*new Set/.test(block.slice(0, 400)), '收起不能清空展开状态')
})

test('[7] 章节树的样式：限高、可滚、当前章高亮', () => {
  assert.match(css, /\.rail-tree-wrap \{[\s\S]{0,300}max-height: 46%/)
  assert.match(css, /\.chapter-tree \{ flex: 1; overflow-y: auto;/)
  assert.match(css, /\.rail-tree-wrap\.collapsed \.chapter-tree \{ display: none; \}/)
  assert.match(css, /\.tree-ch-row\.active \{/)
  assert.match(css, /\.tree-ch\.open \.tree-shots \{ display: block; \}/)
  // 深色主题只覆盖变量，不新增规则（§7 验收第 9 条）
  const darkAt = css.indexOf(':root[data-theme="dark"]')
  assert.ok(darkAt < 0 || !/rail-tree|tree-ch|tree-shot/.test(css.slice(darkAt, darkAt + 4000)),
    '深色主题块里不该出现章节树选择器')
})
