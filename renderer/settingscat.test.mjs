/**
 * 设置分类化（Task 3.3）。
 *
 * 这条改造的风险只有一个：**动容器把保存逻辑弄坏**。
 * collectSettingsPatch() 是按 id 收值的，所以只要 id 还在文档里、
 * 每个分类都至少能显示出来，保存结果就该与改造前逐字段一致。
 * 断言的重点因此是「id 一个不少」「每类都覆盖到」「没打标记的小节不会被永久藏起来」。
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

// 分类清单要和 #settings-nav 里的 .sn-item 一一对应。
// 2026-11-27 补上 skill / presets / plugins —— 这三个是后来加的三页
// （Skill 清单、Agent 预设、插件），当时只改了 HTML 没改这份清单，
// 于是 [3] 一直在报「未知分类 skill」。
// 同日晚再补 market —— 用户要求「插件市场放在插件和 MCP 中间」。
// 分类清单直接以代码里的 SETTINGS_CATS 为唯一基准，不再另抄一份硬编码清单导致改版后误报
const catDecl = app.match(/const SETTINGS_CATS\s*=\s*(\[[^\]]+\])/)
assert.ok(catDecl, 'app.js 里应有 SETTINGS_CATS 常量')
const CATS = JSON.parse(catDecl[1].replace(/'/g, '"'))

test('[1] 左导航与 SETTINGS_CATS 完全一致，且在抽屉里、在内容区之前', () => {
  const navAt = html.indexOf('id="settings-nav"')
  const bodyAt = html.indexOf('class="drawer-body"')
  assert.ok(navAt > 0 && bodyAt > navAt, '导航要在内容区之前')
  const navHtml = html.slice(navAt, bodyAt)
  assert.match(navHtml, /sn-item/)
  const navItems = [...navHtml.matchAll(/<(?:button|a)\b[^>]*>/g)]
    .map((m) => m[0])
    .filter((tag) => tag.includes('sn-item'))
    .map((tag) => (tag.match(/data-cat="([a-z-]+)"/) || [])[1])
    .filter(Boolean)
  assert.deepEqual([...navItems].sort(), [...CATS].sort(), '导航分类集合应与 SETTINGS_CATS 完全一致（界面顺序允许微调）')
  assert.equal(navItems.length, CATS.length)
  assert.ok(html.indexOf('id="drawer"') < navAt)
})

test('[2] drawer-main 开合配对：抽屉里不能多也不能少一层', () => {
  const open = (html.match(/<div class="drawer-main">/g) || []).length
  assert.equal(open, 1, 'drawer-main 只该有一个')
  // drawer-main 必须包住 settings-nav 与 drawer-body，并在 drawer-foot 之前收口
  const mainAt = html.indexOf('<div class="drawer-main">')
  const navAt = html.indexOf('id="settings-nav"')
  const bodyAt = html.indexOf('class="drawer-body"')
  const footAt = html.indexOf('<div class="drawer-foot"')
  assert.ok(mainAt < navAt && navAt < bodyAt && bodyAt < footAt)
  // 收口：drawer-body 结束后、drawer-foot 之前要有两个连续 </div>（body 一个、main 一个）
  const between = html.slice(html.lastIndexOf('</section>', footAt), footAt)
  assert.match(between, /<\/div>\s*<\/div>\s*$/, 'drawer-main 要在 drawer-foot 之前闭合')
})

test('[3] 十四类都有对应小节，且没有小节落在不存在的分类上', () => {
  const sections = html.match(/<section class="settings-section[^"]*"[^>]*>/g) || []
  assert.ok(sections.length >= 10, `小节数应 >= 10，实际 ${sections.length}`)
  const used = new Set()
  for (const tag of sections) {
    const m = tag.match(/data-cat="([a-z]+)"/)
    // 没打标记的小节允许存在（新加一节忘了标记时宁可显示，不要藏起来）
    if (!m) continue
    assert.ok(CATS.includes(m[1]), `未知分类 ${m[1]}`)
    used.add(m[1])
  }
  for (const c of CATS) assert.ok(used.has(c), `分类 ${c} 没有任何小节，点了会是空白页`)
})

test('[4] collectSettingsPatch 读的 id 一个不少（分类只是显隐，不能把输入框弄丢）', () => {
  const fnAt = app.indexOf('function collectSettingsPatch()')
  assert.ok(fnAt > 0)
  const fn = app.slice(fnAt, fnAt + 2200)
  // 这个函数里两种写法都有：val('#id') 取输入框、$('#id') 直接拿元素
  const ids = [...fn.matchAll(/(?:\$|val)\('#([\w-]+)'\)/g)].map((m) => m[1])
  assert.ok(ids.length >= 14, `collectSettingsPatch 至少读 14 个 id，实际 ${ids.length}`)
  for (const id of ids) {
    assert.match(html, new RegExp(`id="${id}"`), `${id} 在 index.html 里找不到 —— 保存会静默丢字段`)
  }
})

function sliceFn(src, marker) {
  const at = src.indexOf(marker)
  assert.ok(at > 0, '找不到 ' + marker)
  // 先配平参数列表的圆括号（跳过 opts = {} 这类默认参数对象），再找函数体左花括号
  const paren = src.indexOf('(', at)
  let pd = 0
  let bodyStart = -1
  for (let i = paren; i < src.length; i++) {
    if (src[i] === '(') pd++
    else if (src[i] === ')') { pd--; if (pd === 0) { bodyStart = src.indexOf('{', i); break } }
  }
  assert.ok(bodyStart > 0)
  let depth = 0
  for (let i = bodyStart; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(bodyStart, i + 1) }
  }
  return src.slice(bodyStart)
}

test('[5] 切分类只改 hidden，不改 value / 不重建 DOM', () => {
  const fn = sliceFn(app, 'function setSettingsCat(')
  assert.match(fn, /sec\.hidden = Boolean\(c\) && c !== want/)
  assert.match(fn, /classList\.toggle\('active', b\.dataset\.cat === want\)/)
  assert.ok(!/\.value\s*=/.test(fn), 'setSettingsCat 不许碰任何输入框的值')
  assert.ok(!/innerHTML/.test(fn), 'setSettingsCat 不许重建内容区 DOM')
})

test('[6] CSS：藏起来的小节由 [hidden] 全局规则收口，通栏改由 .wide 自己声明', () => {
  assert.match(css, /\[hidden\]\s*\{\s*display:\s*none\s*!important;\s*\}/)
  assert.match(css, /\.drawer-body > \.settings-section\.wide \{ grid-column: 1 \/ -1; \}/)
  assert.ok(!/\.drawer-body > \.settings-section:nth-child\(1\)/.test(css), 'nth-child 通栏规则不该存在')
  assert.match(css, /\.drawer-main\s*\{[^}]*display:\s*flex/)
  assert.match(css, /\.settings-nav\s*\{[^}]*width:\s*148px[^}]*\}/)
})

test('[7] 打开抽屉恢复上次分类；点导航记住选择', () => {
  const openAt = app.indexOf('function openSettingsDrawer()')
  const openFn = app.slice(openAt, openAt + 700)
  assert.match(openFn, /localStorage\.getItem\('settingsCat'\)/)
  assert.match(openFn, /setSettingsCat\(last\)/)
  // 点导航时记住
  assert.match(app, /localStorage\.setItem\('settingsCat', b\.dataset\.cat\)/)
  // 点导航要绑定在 #settings-nav 的 .sn-item 上
  assert.match(app, /querySelectorAll\('#settings-nav \.sn-item'\)/)
})

test('[8] 新增四类各有实体内容，不是空壳', () => {
  // MCP：清单容器 + 刷新 + 测全部
  assert.match(html, /id="mcp-list"/)
  assert.match(html, /id="btn-mcp-refresh"/)
  assert.match(html, /id="btn-mcp-test-all"/)
  assert.match(app, /async function renderMcpList\(\)/)
  assert.match(app, /api\.mcpListDetailed\(\)/)
  assert.match(app, /api\.mcpTest\(/)
  // 个性化：续跑入口（续跑的真输入框还在独立弹窗里，不能重复摆一套）
  // 「外观」那块 2026-11-27 按用户要求删了（m12734），深浅色入口只在左栏底部
  // 和设置页顶部，个性化页里不该再有第二套 —— 这条断言反过来守住「别加回来」。
  assert.ok(!/id="btn-theme-drawer"/.test(html), '个性化页的「外观」块已删，别再塞回来')
  assert.ok(!/id="theme-state"/.test(html))
  assert.match(html, /id="btn-agent-limits-drawer"/)
  assert.ok(!/id="cfg-agent-max-steps"[^>]*data-cat/.test(html))
  // 网络：magpie 地址与密钥
  assert.match(html, /id="cfg-magpie-url"/)
  assert.match(html, /id="cfg-magpie-key"/)
  assert.match(app, /magpie: \{\s*\n\s*baseUrl:/)
  // 关于：路径查询
  assert.match(html, /id="btn-about-paths"/)
  assert.match(app, /api\.getPaths\(\)/)
})

test('[9] MCP 测试结果要读内层 ok（IPC 通了但服务器没连上是常见结果）', () => {
  const fnAt = app.indexOf('async function renderMcpList()')
  const fn = app.slice(fnAt, fnAt + 2600)
  assert.match(fn, /const d = rr\?\.data/)
  assert.match(fn, /if \(d\?\.ok\)/)
  // 不许把 IPC 的 ok 当成服务器连通
  assert.ok(!/if \(rr\?\.ok\) \{[\s\S]{0,60}mcp-dot ok/.test(fn), 'rr.ok 只代表 IPC 通，不代表服务器通')
})

test('[10] 插件页不再让人先选类型（类型按文件名判）', () => {
  // 用户 m13200：「插件里面不用搞这么多展开栏的选项」—— 指的就是那个五选下拉。
  assert.ok(!/id="plugin-type"/.test(html), '插件页的类型下拉已删，别再塞回来')
  assert.ok(!/class="plugin-type"/.test(html))
  // 前端不该再往主进程传 type：传空让 core/plugins.js guessType 判
  assert.match(app, /api\.pluginInstallFile\('', \{ force \}\)/)
  assert.match(app, /api\.pluginInstallUrl\('', [^,]+, \{ force/)
  // 后端要有 guessType，且 .agent.zip 必须先于 .zip 判
  const core = read('core/plugins.js')
  assert.match(core, /export function guessType\(fileName\)/)
  const fnAt = core.indexOf('export function guessType(')
  const fn = core.slice(fnAt, fnAt + 900)
  assert.ok(fn.indexOf('\\.agent\\.zip') < fn.indexOf('\\.(zip|tar'), '.agent.zip 必须先于泛 .zip 判，否则 agent 包会被当 skill')
})

test('[11] 插件市场页：导航在 plugins 与 mcp 之间，且不是空壳', () => {
  // 用户 m13200：「插件市场就放在设置的插件和MCP中间好了」
  const nav = html.slice(html.indexOf('id="settings-nav"'), html.indexOf('class="drawer-body"'))
  const pAt = nav.indexOf('data-cat="plugins"')
  const mAt = nav.indexOf('data-cat="market"')
  const mcpAt = nav.indexOf('data-cat="mcp"')
  assert.ok(pAt > 0 && mAt > pAt && mcpAt > mAt, '导航顺序要是 插件 → 插件市场 → MCP')
  // 有实体：搜索框、索引地址、类型筛选、列表容器、刷新/恢复
  assert.match(html, /data-cat="market"/)
  assert.match(html, /id="market-list"/)
  assert.match(html, /id="market-search"/)
  assert.match(html, /id="market-index-url"/)
  assert.match(html, /id="market-types"/)
  assert.match(html, /id="btn-market-refresh"/)
  assert.match(html, /id="btn-market-reset"/)
  assert.match(html, /id="btn-market-pull"/)
  assert.match(html, /id="btn-market-paste"/)
  // 逻辑挂钩：进分类就渲染 + 装完刷新
  assert.match(app, /if \(want === 'market'\) renderMarketCat\(\)/)
  assert.match(app, /async function renderMarketCat\(\)/)
  assert.match(app, /api\.marketInstall\(it\.id, \{ force \}\)/)
  // preload 三件套都在
  const pre = read('preload.mjs')
  for (const k of ['marketList', 'marketSetIndex', 'marketReset', 'marketInstall']) {
    assert.match(pre, new RegExp(`${k}:`), `preload 缺 ${k}`)
  }
})

test('[12] 开发者文档：只在插件市场留一个链接，点了去浏览器看', () => {
  // 用户 m13233 曾要求「开发者文档做进设置页」；m16806 改成
  // 「不要坐在这里，只做一个超链接，放在插件市场」，于是就地渲染那一套整体撤掉。
  const novelHtml = read('renderer/novel-mode.html')
  for (const h of [html, novelHtml]) {
    assert.match(h, /id="btn-doc-web"/)
    assert.ok(!/id="doc-tabs"/.test(h), '就地渲染的标签页应该已经撤掉')
    assert.ok(!/id="doc-body"/.test(h), '就地渲染的正文框应该已经撤掉')
  }
  // 链接必须落在插件市场那一节的头部（用户圈的位置：刷新按钮左边）
  const marketAt = html.indexOf('<h3>插件市场</h3>')
  const linkAt = html.indexOf('id="btn-doc-web"')
  assert.ok(marketAt > 0 && linkAt > marketAt && linkAt - marketAt < 400, '超链接要挨着插件市场的标题')
  assert.ok(linkAt < html.indexOf('id="btn-market-refresh"'), '超链接在「刷新」左边')

  // 两个模式都要绑点击（同一个 IPC）
  for (const js of [app, read('renderer/novel-settings.js')]) {
    assert.match(js, /docOpenWeb/)
    assert.match(js, /#btn-doc-web/)
  }
  // 渲染进程不该再有那套 DOM 渲染器 —— 连同**所有调用点**一起清掉
  // （2026-12-02 踩过：函数删了、boot 里还留着 bindDocSection()，界面直接「启动失败」）
  for (const gone of ['docState', 'renderDocSection', 'bindDocSection', 'openDoc(', 'mdToHtml(text)']) {
    assert.ok(!app.includes(gone), `app.js 里还留着已删除的 ${gone}`)
  }

  // 主进程：一个 IPC + 现渲网页的模块
  const main = read('main.js') + read('core/main-settings.js')
  assert.match(main, /handle\('doc:openWeb'/)
  assert.match(main, /docWeb\.renderDocsSite/)
  assert.match(read('preload.mjs'), /docOpenWeb:/)
  const mod = read('core/doc-web.js')
  assert.match(mod, /export function mdToHtml/)
  assert.match(mod, /export async function renderDocsSite/)
  // 字符串渲染先转义再套标签：文档里到处是 `<name>.umd.js`
  assert.match(mod, /const escapeHtml = /)
  assert.ok(!/<section class="doc" id="\$\{d\.id\}"/.test(mod), '锚点 id 要 encodeURIComponent')
})
