/**
 * 设置 → 专家包 页（renderer/experts-ui.js）的 DOM 桩验收（2026-12-19）。
 * 不启动 Electron：用 tests/dom-stub.mjs 把 bindExpertsCat 真跑一遍，
 * 验证「列出来、选哪个用哪个、取消使用、装 zip、删掉、事件通知」都真的调了 IPC。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeDom } from './dom-stub.mjs'

const { bindExpertsCat } = await import('../renderer/experts-ui.js')

const tick = () => new Promise((r) => setTimeout(r, 5))

function walk(node, out = []) {
  for (const c of node.children || []) { out.push(c); walk(c, out) }
  return out
}

test('专家包页：只列当前模式的包；使用/取消/安装/删除都走对应 IPC 并广播变更事件', async () => {
  const dom = makeDom()
  globalThis.document = dom
  const events = []
  globalThis.window = { dispatchEvent: (ev) => events.push(ev), confirm: () => true }
  globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail } }

  const box = dom.mount('experts-panel-drama')
  const calls = []
  const toasts = []
  const state = {
    active: '',
    items: [
      {
        id: 'drama-x', name: '短剧测试专家团', version: '2.0.0', expertType: 'team', mode: 'drama', memberCount: 2,
        profession: '短剧创作', description: '短剧测试说明', members: [{ id: 'writer', name: '编剧' }, { id: 'art', name: '美术' }],
        quickPrompts: ['写第 1 集', '出分镜'], avatarAbs: '', skillCount: 1, active: false,
      },
    ],
  }
  const api = {
    expertList: async (mode) => { calls.push(['list', mode]); return { ok: true, data: { mode, active: state.active, items: JSON.parse(JSON.stringify(state.items)) } } },
    expertSetActive: async (mode, id) => { calls.push(['setActive', mode, id]); state.active = id; return { ok: true, data: { mode, active: id } } },
    expertRemove: async (id) => { calls.push(['remove', id]); state.items = state.items.filter((x) => x.id !== id); return { ok: true } },
    expertInstallZip: async (mode) => { calls.push(['installZip', mode]); return { ok: true, data: { canceled: true } } },
    expertInstallDir: async (mode) => { calls.push(['installDir', mode]); return { ok: true, data: { canceled: true } } },
    mediaUrl: (p) => `manju://abs/${p}`,
  }

  const page = bindExpertsCat({
    api,
    el: dom.el,
    toast: (m, k) => toasts.push([m, k]),
    friendly: (e) => String(e),
    mode: 'drama',
    mount: () => box,
    confirm: async () => true,
  })
  await page.open()

  const text = () => dom.text(box)
  const btn = (label) => walk(box).find((n) => n.tagName === 'BUTTON' && n.textContent === label)
  const click = async (label) => {
    const b = btn(label)
    assert.ok(b, `找不到按钮「${label}」；当前：${text().slice(0, 300)}`)
    await b.onclick()
    await tick()
  }

  // 1. 列表：名字 / 类型 / 成员 / 快捷话术 / 状态
  assert.ok(text().includes('短剧测试专家团'), '卡片没画出专家名')
  assert.ok(text().includes('专家团 · 2 人'), '没标出专家团人数')
  assert.ok(text().includes('成员：编剧（writer）、美术（art）'), '成员列表没画出来')
  assert.ok(text().includes('快捷话术'), '快捷话术没画出来')
  assert.ok(text().includes('当前短剧模式没有使用专家包'), '未选中时的状态说明不对')
  assert.deepEqual(calls[0], ['list', 'drama'], '打开时应按短剧模式拉清单')

  // 2. 使用这个 → expertSetActive('drama', id) → 重画为「在用」→ 广播事件
  await click('使用这个')
  assert.ok(calls.some((c) => c[0] === 'setActive' && c[1] === 'drama' && c[2] === 'drama-x'), '没有调用 expertSetActive(drama, id)')
  assert.ok(text().includes('当前短剧模式在用：短剧测试专家团'), '选中后状态说明没更新')
  assert.ok(text().includes('取消使用（改用预设）'), '选中后应出现「取消使用」按钮')
  assert.ok(events.some((e) => e.type === 'manju:experts-changed' && e.detail?.mode === 'drama'), '变更后没有广播 manju:experts-changed')

  // 3. 取消使用 → expertSetActive('drama', '') → 回到未使用
  await click('取消使用（改用预设）')
  assert.ok(calls.some((c) => c[0] === 'setActive' && c[1] === 'drama' && c[2] === ''), '取消使用应传空 id')
  assert.ok(text().includes('当前短剧模式没有使用专家包'), '取消后状态没回到未使用')
  assert.ok(btn('使用这个'), '取消后应重新出现「使用这个」')

  // 4. 安装按钮走当前模式
  await click('从 zip 安装…')
  assert.ok(calls.some((c) => c[0] === 'installZip' && c[1] === 'drama'), '从 zip 安装没按短剧模式调')
  await click('从文件夹安装…')
  assert.ok(calls.some((c) => c[0] === 'installDir' && c[1] === 'drama'), '从文件夹安装没按短剧模式调')

  // 5. 删掉 → expertRemove(id) → 空态
  await click('删掉')
  assert.ok(calls.some((c) => c[0] === 'remove' && c[1] === 'drama-x'), '没调用 expertRemove')
  assert.ok(text().includes('还没有装到短剧模式的专家包'), '删空后应显示空态')
})

test('专家包页：读不到清单时显示错误而不是空白', async () => {
  const dom = makeDom()
  globalThis.document = dom
  globalThis.window = { dispatchEvent: () => {}, confirm: () => true }
  globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail } }
  const box = dom.mount('experts-panel-novel')
  const page = bindExpertsCat({
    api: { expertList: async () => ({ ok: false, error: '磁盘炸了' }) },
    el: dom.el,
    toast: () => {},
    friendly: (e) => String(e),
    mode: 'novel',
    mount: () => box,
  })
  await page.open()
  assert.ok(dom.text(box).includes('读不出专家包'), '读失败时应给错误提示')
  assert.ok(dom.text(box).includes('磁盘炸了'))
})

test('两个模式的设置页与右栏「谁在干活」都接上了专家包（静态接线）', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const root = path.resolve(import.meta.dirname, '..')
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')
  const indexHtml = read('renderer/index.html')
  const novelHtml = read('renderer/novel-mode.html')
  const app = read('renderer/app.js')
  const novelMode = read('renderer/novel-mode.js')
  const novelSettings = read('renderer/novel-settings.js')
  const preload = read('preload.cjs')
  const main = read('main.js')

  // 设置页：导航项 + 面板容器
  assert.ok(indexHtml.includes('<button class="sn-item" data-cat="experts">专家包</button>'), '短剧设置导航缺专家包')
  assert.ok(indexHtml.includes('id="experts-panel-drama"'), '短剧设置缺专家包面板')
  assert.ok(novelHtml.includes('data-cat="experts"'), '小说设置导航缺专家包')
  assert.ok(novelHtml.includes('id="experts-panel-novel"'), '小说设置缺专家包面板')

  // 短剧渲染层：按 drama 模式拉清单；选专家；选预设时清专家；监听变更事件
  assert.ok(app.includes("api.expertList('drama')"), 'app.js 没有按短剧模式拉专家包')
  assert.ok(app.includes('async function pickExpert(id)'), 'app.js 缺 pickExpert')
  assert.ok(app.includes("api.expertSetActive('drama', '')"), 'app.js 选预设时没清专家包')
  assert.ok(app.includes("addEventListener('manju:experts-changed'"), 'app.js 没监听专家包变更')
  assert.ok(app.includes("'experts'"), 'SETTINGS_CATS 没包含 experts')
  // 小说渲染层：按 novel 模式拉清单
  assert.ok(novelMode.includes("api.expertList('novel')"), 'novel-mode.js 没有按小说模式拉专家包')
  assert.ok(novelMode.includes('async function pickExpert(id)'), 'novel-mode.js 缺 pickExpert')
  assert.ok(novelMode.includes("api.expertSetActive('novel', '')"), 'novel-mode.js 选预设时没清专家包')
  assert.ok(novelSettings.includes("cat === 'experts'"), 'novel-settings.js 没接专家包分类')

  // preload ↔ main：通道都在
  for (const ch of ['expert:list', 'expert:setActive', 'expert:remove', 'expert:setMode', 'expert:installZip', 'expert:installDir']) {
    assert.ok(preload.includes(`'${ch}'`), `preload.cjs 缺 ${ch}`)
    assert.ok(main.includes(`handle('${ch}'`), `main.js 缺 ${ch}`)
  }
  // 默认自动放行开关：设置项在两端都有
  assert.ok(indexHtml.includes('cfg-agent-subagent-auto-approve') && app.includes('subagentAutoApprove'), '短剧续跑设置缺子任务自动放行开关')
  assert.ok(novelHtml.includes('cfg-agent-subagent-auto-approve') && novelSettings.includes('subagentAutoApprove'), '小说设置缺子任务自动放行开关')
})

test('人设不打架：所有「选预设」入口都会清掉本模式专家包；专家在用时预设页不标错', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const root = path.resolve(import.meta.dirname, '..')
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')
  const novelSettings = read('renderer/novel-settings.js')
  const app = read('renderer/app.js')

  // 小说设置 → Agent 预设 →「用这个」：必须顺手清掉小说专家包并通知刷新（以前漏了 → 专家继续盖预设）
  const useBlock = novelSettings.slice(novelSettings.indexOf("const use = el('button', 'btn ghost mini', '用这个')"), novelSettings.indexOf("const fold = el('button', 'btn ghost mini', '展开')"))
  assert.ok(useBlock.includes("api.expertSetActive('novel', '')"), '小说设置页「用这个」没清专家包')
  assert.ok(useBlock.includes("manju:experts-changed"), '小说设置页「用这个」没通知右栏刷新')

  // 专家在用时：小说预设页状态行说清「专家包在用、预设暂不生效」，卡片不标 active
  assert.ok(novelSettings.includes('当前用专家包「${exActive.name}」'), '小说预设页没提示专家包在用')
  assert.ok(novelSettings.includes('presetCache = { active: exActive ? \'\' :'), '小说预设页专家在用时仍把预设标成 active')
  // 短剧预设页同样处理
  assert.ok(app.includes('短剧当前用专家包「${exDrama.name}」'), '短剧预设页没提示专家包在用')
  assert.ok(app.includes('const effByRunner = exDrama ? { ...byRunner, maker: \'\', editor: \'\' } : byRunner'), '短剧预设页专家在用时仍把预设标成 active')
})
