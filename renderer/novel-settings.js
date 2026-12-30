/**
 * 小说模式的设置抽屉。
 *
 * 跟短剧模式的设置是**同一份 config.json**，只是摆出来的分类不同：
 * 媒体模型、账号通道（豆包/可灵/即梦那批出图出视频的号）在这儿一个都用不上，
 * 摆出来只会让人以为自己配错了地方。所以这个文件不是「另一套设置」，
 * 是「同一套设置的一扇窄窗」。
 *
 * 三个约定：
 *   · 所有值都从 api.getConfig() 读，改完立刻 api.patchConfig() —— 没有「保存全部」。
 *   · 界面上看到的数字与 config 里的字段一一对应，不做隐式换算（除了行距那种
 *     用 16~24 的整数表示 1.6~2.4 的滑杆，换算写在一处，别处不许再变）。
 *   · 只有「文本模型」和「人设正文」有保存按钮：前者要试连通，后者是长文本，
 *     边打边存会把半截话写进文件。
 */

import { bindMemoryCat } from './memory-ui.js'
import { bindBillionCat } from './billion-ui.js'
import { bindCapabilityCat } from './capability-ui.js'
import { sortProviders, sortLabelsBy, initialOf } from './sort.js'
import { friendly } from './friendly.js'
import { esc, svgAsImg } from './esc.js'
import { renderSkillPanes } from './skill-panes.js'
import { createMarketView } from './market-ui.js'
import { initModelPicker, mountModelPickers, syncModelPickers, openModelManager, pickedOf, extraOf } from './model-picker.js'
import { bindAboutStorage } from './about-storage.js'
import { bindExpertsCat } from './experts-ui.js'
import { bindRemoteCat } from './remote-ui.js'

const api = window.manju

function $(sel) {
  return document.querySelector(sel)
}
function el(tag, cls, text) {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}
function unwrap(res) {
  if (!res || res.ok === false) {
    const e = new Error(res?.error || '操作失败')
    // code 要挂在 Error 上一起抛：界面靠它区分「账号没额度了（暂停等换模型）」
    // 和「这一条就是失败了（记进失败清单）」，只看人话文案会认错。
    if (res?.code) e.code = res.code
    if (res?.detail) e.detail = res.detail
    throw e
  }
  return res.data
}

/* ---------------------------------------------------------------- 模型下拉 */
/**
 * 把「模型」那个原生 select 换成带搜索的下拉（和短剧模式同一套控件）。
 *
 * 为什么必须自己画：原生 select 的选项列表是操作系统画的，页面里塞不进搜索框。
 * renderer/model-picker.js 保留原生 select 当唯一数据源、只是把它藏起来，
 * 所以 fillModelSelect / saveLlmField 那些读写全都不用改。
 *
 * 「模型管理」面板依赖几份清单（实时探活 / 手刷 / 内置），小说页没有短剧页那份
 * state，这里用三个模块级缓存补齐，合并规则与短剧页 mergeModelSources 对齐。
 */
let novelLiveCache = {}
let novelBuiltinCache = {}
const novelFetchedCache = {}

let pickerReady = false
export function mountNovelModelPicker() {
  if (pickerReady) {
    mountModelPickers()
    return
  }
  pickerReady = true
  initModelPicker({
    api,
    getConfig: () => cfgCache || {},
    patchCfg: async (patch) => {
      const r = await api.patchConfig(patch).catch(() => null)
      if (!r?.ok) {
        toast(r?.error || '保存失败', 'error')
        return false
      }
      try {
        const fresh = await api.getConfig()
        if (fresh?.ok && fresh.data) cfgCache = fresh.data
      } catch {
        /* 重读失败就沿用本地缓存 */
      }
      // 清单变了：把设置页的模型下拉跟着重画（勾掉的消失、手加的进来）
      paintLlm().catch(() => {})
      return true
    },
    refreshModelList: async (kind, providerId) => {
      const r = await api.fetchModels(kind, providerId).catch(() => null)
      if (r?.ok && r.data?.ok) {
        const ids = Array.isArray(r.data.models) ? r.data.models : Array.isArray(r.data.ids) ? r.data.ids : []
        novelFetchedCache[kind + ':' + providerId] = ids
        novelLiveCache = { ...novelLiveCache, [kind + ':' + providerId]: { ok: true, ids } }
        try {
          const fresh = await api.getConfig()
          if (fresh?.ok && fresh.data) cfgCache = fresh.data
        } catch {
          /* 同上 */
        }
      }
    },
    toast,
    mergeSources: (kind, providerId) => {
      const key = kind + ':' + providerId
      const prov = cfgCache?.[kind]?.providers?.[providerId] || {}
      const live = novelLiveCache[key]?.ok && Array.isArray(novelLiveCache[key].ids) ? novelLiveCache[key].ids : []
      return [
        ...new Set([
          ...live,
          ...(novelFetchedCache[key] || []),
          ...(prov.models || []),
          ...(novelBuiltinCache[key] || []),
        ].filter(Boolean)),
      ]
    },
    labelOf: (providerId, id) => {
      const l = liveLabelOf(novelLiveCache, providerId, id)
      return l ? (String(id).startsWith('group/') ? `${l} · 路由组` : l) : ''
    },
    orderModels: (_pid, list) => list,
  })
  mountModelPickers()
}


let toastFn = () => {}
/** 由 novel-mode.js 注入，免得两个文件各写一份 toast。 */
export function attachToast(fn) {
  if (typeof fn === 'function') toastFn = fn
}
function toast(msg, kind) {
  toastFn(msg, kind)
}

/**
 * 当前打开的项目 id。由 novel-mode.js 注入 —— 设置页不该自己去读
 * novel-mode 的 state（那是另一个模块的内部状态，读进来就是耦合）。
 */
let projectIdFn = () => ''
export function attachProject(fn) {
  if (typeof fn === 'function') projectIdFn = fn
}
function currentProjectId() {
  return String(projectIdFn() || '')
}

// ------------------------------------------------------------------ 打开/关闭

export function openSettings() {
  $('#drawer')?.classList.add('show')
  startNovelLiveFeed()
  loadAll()
    .catch((e) => toast(`设置读不出来：${e.message}`, 'error'))
    .finally(() => { void refreshNovelLiveModels() })
}

/** 实时清单指纹（内容没变就不重画）。 */
function novelLiveSigOf(snap) {
  return Object.keys(snap || {})
    .sort()
    .map((k) => `${k}=${(snap[k]?.ids || []).join(',')}|${JSON.stringify(snap[k]?.labels || {})}`)
    .join('||')
}
let novelLiveSig = ''
let novelLiveUnsub = null
let novelLiveBusy = false

/**
 * 主进程推来的实时清单（探活完 / magpie 账本变了）→ 更新缓存；设置页开着就重画文本模型。
 * 2026-12-24：之前小说页完全没有这条监听，改 magpie 路由 / 加删供应商只能重启才看得到。
 */
function startNovelLiveFeed() {
  if (novelLiveUnsub || !api.onLiveModels) return
  novelLiveUnsub = api.onLiveModels((snap) => {
    if (!snap || typeof snap !== 'object') return
    const sig = novelLiveSigOf(snap)
    novelLiveCache = snap
    if (sig === novelLiveSig) return
    novelLiveSig = sig
    if (isSettingsOpen()) paintLlm().catch(() => {})
  })
}

/**
 * 打开设置 / 切到「文本模型」时把清单刷新一遍：
 *   · magpie 这一家强制重探（本机 HTTP，几十毫秒，账本随时在变）
 *   · 其它通道走 10 分钟缓存（不拖慢打开速度）
 * 探完主进程会推 models:live，上面的监听负责重画。
 */
async function refreshNovelLiveModels() {
  if (novelLiveBusy) return
  novelLiveBusy = true
  try {
    const cfg = cfgCache || {}
    const activeId = String(cfg?.llm?.active || '')
    const isMagpie = (id) => /^magpie($|-)/i.test(String(id || ''))
    const ids = [...new Set([activeId, ...Object.keys(cfg?.llm?.providers || {}).filter(isMagpie)].filter(Boolean))]
    for (const pid of ids) {
      await api.probeLiveModels({ force: isMagpie(pid), kind: 'llm', providerId: pid }).catch(() => null)
    }
    const snapR = await api.liveModels().catch(() => null)
    if (snapR?.ok && snapR.data) {
      const sig = novelLiveSigOf(snapR.data)
      novelLiveCache = snapR.data
      if (sig !== novelLiveSig) {
        novelLiveSig = sig
        if (isSettingsOpen()) await paintLlm().catch(() => {})
      }
    }
  } finally {
    novelLiveBusy = false
  }
}
export function closeSettings() {
  $('#drawer')?.classList.remove('show')
}
export function isSettingsOpen() {
  return Boolean($('#drawer')?.classList.contains('show'))
}

// ------------------------------------------------------------------ 分段选择器

/**
 * 设置页里的分段按钮。**目前没有调用点** —— 唯一用它的「人称」已经搬到
 * 「本书详情」（人称是每本书自己的事，放全局设置里语义就不对）。留着是因为
 * 下一个需要二选一的设置项直接就能用，删了下次还得重写一遍。
 */
function seg(id, value, onChange) {
  const box = $(`#${id}`)
  if (!box) return
  for (const b of box.querySelectorAll('button')) {
    b.classList.toggle('on', b.dataset.v === value)
    b.onclick = () => {
      for (const x of box.querySelectorAll('button')) x.classList.toggle('on', x === b)
      onChange(b.dataset.v)
    }
  }
}

// ------------------------------------------------------------------ 分类切换

/**
 * 「记忆」分类。实现与短剧模式共用 renderer/memory-ui.js，只是 mode 传 'novel' ——
 * 两边的库是两本账，界面是同一套。
 */
let memoryCatRef = null
function memoryCat() {
  if (!memoryCatRef) memoryCatRef = bindMemoryCat({ mode: 'novel', api, el, toast, project: () => currentProjectId() })
  return memoryCatRef
}

/**
 * 「能力」分类。实现与短剧模式共用 renderer/capability-ui.js —— 两边的 15 个
 * 能力包是同一份 core/dsh-lite/bundles/，界面自然也只需要一份。
 */
let capabilityCatRef = null
function capabilityCat() {
  if (!capabilityCatRef) {
    capabilityCatRef = bindCapabilityCat({
      api,
      el,
      toast,
      friendly,
      // 清单跟着项目走：不传的话「清单」那一项永远显示「当前没有打开的项目」
      projectId: () => currentProjectId(),
      // 「设目标」要一段文字：用本文件 3493 行那个 askText，别退回到 window.prompt
      askText,
    })
  }
  return capabilityCatRef
}

/**
 * 「上下文压缩」分类。实现与短剧模式共用 renderer/billion-ui.js —— 压缩代理本身
 * 就只有一份（同一个 bili 实例、同一份状态），两个模式没有理由画两套界面。
 */
let billionCatRef = null
function billionCat() {
  if (!billionCatRef) billionCatRef = bindBillionCat({ api, toast, friendly })
  return billionCatRef
}

/**
 * 「专家包」分类（小说模式，2026-12-19）。实现与短剧设置页共用 renderer/experts-ui.js；
 * 这里只列装到小说模式的专家包（短剧的不会出现在这儿）。改动后由 experts-ui 派发
 * manju:experts-changed，novel-mode.js 里的监听器刷新右栏「谁在干活」。
 */
let expertsCatRef = null
function expertsCat() {
  if (!expertsCatRef) {
    expertsCatRef = bindExpertsCat({
      api,
      el,
      toast,
      friendly,
      mode: 'novel',
      mount: () => document.querySelector('#experts-panel-novel'),
    })
  }
  return expertsCatRef
}

/**
 * 「手机连接」分类（小说模式，2026-12-20）。实现与短剧设置页共用 renderer/remote-ui.js；
 * 这里只传小说这一侧的挂载点。
 */
let remoteCatRef = null
function remoteCat() {
  if (!remoteCatRef) {
    remoteCatRef = bindRemoteCat({
      api,
      el,
      toast,
      friendly,
      mount: () => document.querySelector('#remote-panel-novel'),
    })
  }
  return remoteCatRef
}

function setCat(cat) {
  for (const b of document.querySelectorAll('#settings-nav .sn-item')) b.classList.toggle('active', b.dataset.cat === cat)
  for (const s of document.querySelectorAll('#drawer .settings-section')) {
    s.hidden = s.dataset.cat !== cat
  }
  // 进页才加载：Skill 清单要扫盘、预设要读文件，没必要一开抽屉全跑一遍
  if (cat === 'skill') renderSkills().catch(() => {})
  if (cat === 'presets') renderPresets().catch(() => {})
  if (cat === 'experts') expertsCat().open().catch(() => {})
  if (cat === 'remote') remoteCat().open().catch(() => {})
  if (cat === 'plugins') renderPluginCat().catch(() => {})
  if (cat === 'market') renderMarketCat().catch(() => {})
  if (cat === 'mcp') renderMcpList().catch(() => {})
  if (cat === 'memory') memoryCat().open().catch(() => {})
  if (cat === 'billion') billionCat().open().catch(() => {})
  if (cat === 'capability') capabilityCat().open().catch(() => {})
  if (cat === 'usage') renderUsagePage().catch(() => {})
  if (cat === 'prompt') renderPromptCat().catch(() => {})
  if (cat === 'routing') renderRoutingCat().catch(() => {})
  if (cat === 'retrieval') renderRetrievalCat().catch(() => {})
  if (cat === 'text') { paintTextCat(); void refreshNovelLiveModels() }
  if (cat === 'dev') renderDevCat()
  // 白屏修复 v8（2026-12-05，与短剧 app.js 同一套）：
  // 真凶是「窗口最小化/被遮挡 → 恢复」时 Chromium 回收合成纹理，恢复后拿空纹理画
  // （DOM 全在、rAF 跑满 63fps，只有画面停在米色底）。
  // 实测 body display toggle 救不回来（白屏照旧 14253B），
  // 唯一有效的是「改根元素自定义属性」—— 它让整个文档样式失效并重新光栅化。
  for (const d of [0, 150, 400]) {
    setTimeout(() => {
      try {
        document.documentElement.style.setProperty('--repaint-ping', String(Date.now()) + ':' + d)
      } catch { /* 单次失败无所谓 */ }
    }, d)
  }
}

// 恢复可见 / 重新获得焦点时各补一次 —— 这才是白屏的主要触发路径。
if (typeof document !== 'undefined' && !window.__novelRepaintHooked) {
  window.__novelRepaintHooked = true
  const ping = () => {
    for (const d of [0, 150, 400]) {
      setTimeout(() => {
        try {
          document.documentElement.style.setProperty('--repaint-ping', String(Date.now()) + ':' + d)
        } catch { /* 忽略 */ }
      }, d)
    }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) ping() })
  window.addEventListener('focus', () => ping())
}

// ------------------------------------------------------------------ 提示词模板（照 Pagekin 6.3）
//
// 列表只认后端返回的项。编辑器只露两框：创作角色定位（systemRole）和补充
// 创作指导（taskGuidance）；systemSuffix 属于输出合同，界面不显示也不让改，
// 保存时把读到的 content 原样带回去，免得改文案顺手把合同弄丢。
//
// preload 里确认过模板函数名：promptList / promptRead / promptWrite /
// promptReset / promptReload。当前桥接对象叫 window.manju，新桥接可能叫
// window.api；这里优先挑带 promptList 的那个，其余设置分类继续用原来的 api。

const TPL_SCOPE_LABEL = { user: '我的全局', project: '这本书', builtin: '内置' }
const TPL_CATEGORY_LABEL = { planning: '规划', characters: '角色', drafting: '正文', review: '审校' }
const TPL_PRIORITY = '优先级：这本书 > 我的全局 > 内置；输出合同由软件锁定，不在这里改'

/**
 * 这些模板目前没有任何代码调用 —— 在设置页改它们，保存会成功，但写小说时
 * 不会有任何变化。接线情况以 core/novel-line.js 等调用点为准，
 * 接上调用方之后要同步删掉这里的 key。
 *
 * 2026-12-03：最后 5 份（立项简报 / 首章正文 / 连贯性审稿 / 章节精修 / 按审稿意见修订）
 * 都接到了 `core/novel-line.js` 的文本模型线上，这里清空。留着空集合是为了让
 * 脚本的「声明 vs 实际」比对继续有效：以后再有模板掉线，扫出来就能直接填回来。
 */
const TPL_UNWIRED = new Set([])

let tplItems = []
let tplKey = ''
let tplScope = 'user'
let tplLang = 'zh-CN'
let tplCategory = '' // 空 = 全部；再点一次同一个 chip 回到全部
let tplBound = false
let tplDoc = { systemRole: '', content: '', taskGuidance: '', source: 'builtin' }
let tplLastFocus = null

/** 当前项目 id。模板的新 IPC 不再收 projectId，但范围按钮要靠它判断能不能写「这本书」。 */
function tplPid() {
  try {
    return String(currentProjectId() || '')
  } catch {
    return ''
  }
}

function tplApi() {
  if (window.api && typeof window.api.promptList === 'function') return window.api
  if (window.manju && typeof window.manju.promptList === 'function') return window.manju
  return api
}

/** 兼容两种返回：老 IPC 包一层 {ok,data}，新签名直接给数组/对象。 */
function tplUnwrap(res) {
  if (res && Object.prototype.hasOwnProperty.call(res, 'ok')) return unwrap(res)
  return res
}

async function tplInvoke(name, ...args) {
  const bridge = tplApi()
  if (!bridge || typeof bridge[name] !== 'function') throw new Error(`当前桥接没有暴露 ${name}`)
  // 新 IPC 统一把项目 id 放在第一个参数：主进程要据此算「这本书」的提示词目录。
  const out = tplUnwrap(await bridge[name](tplPid(), ...args))
  // 外层 handle 成功不代表动作成功：promptWrite / promptReset 失败时 data 里是
  // { ok:false, error }，不在这里拦下来，界面会照样提示「已保存」。
  if (out && typeof out === 'object' && out.ok === false) {
    throw new Error(out.error || `${name} 失败`)
  }
  return out
}

function tplSetState(msg) {
  const st = $('#tpl-state')
  if (!st) return
  const warn = TPL_UNWIRED.has(String(tplKey || ''))
    ? ' · ⚠ 这份模板目前没有功能在用，改了不会生效'
    : ''
  st.textContent = msg ? `${msg}${warn} · ${TPL_PRIORITY}` : `${warn ? warn.replace(/^ · /, '') + ' · ' : ''}${TPL_PRIORITY}`
}

function tplSourceOf(it) {
  return String(it?.source || 'builtin')
}

/** 列表右上角三档中文：本书已改 > 全局已改 > 内置。 */
function tplBadgeOf(it) {
  if (!it) return '内置'
  if (tplSourceOf(it) === 'project' || it.modifiedProject) return '本书已改'
  if (tplSourceOf(it) === 'user' || it.modifiedUser) return '全局已改'
  return '内置'
}

function tplSourceScopeOf(it) {
  if (!it) return 'builtin'
  if (tplSourceOf(it) === 'project' || it.modifiedProject) return 'project'
  if (tplSourceOf(it) === 'user' || it.modifiedUser) return 'user'
  return 'builtin'
}

function tplOverrideAt(it, scope) {
  if (!it) return false
  if (scope === 'project') return Boolean(it.modifiedProject || tplSourceOf(it) === 'project')
  if (scope === 'user') return Boolean(it.modifiedUser || tplSourceOf(it) === 'user')
  return tplSourceOf(it) === 'builtin'
}

function tplCurrentItem() {
  return tplItems.find((i) => i.key === tplKey) || null
}

async function renderPromptCat() {
  const list = $('#tpl-list')
  if (!list) return
  if (!tplBound) {
    bindTemplateUI()
    tplBound = true
  }
  let res
  try {
    res = await tplInvoke('promptList', tplLang)
  } catch (e) {
    list.innerHTML = ''
    tplSetState('模板列表读失败：' + (e?.message || e))
    return
  }
  tplItems = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : []
  list.innerHTML = ''
  if (!tplItems.length) {
    tplSetState('没读到模板：后端返回了 0 项')
    return
  }
  const visible = tplItems.filter((it) => !tplCategory || it.category === tplCategory)
  if (!tplKey || !tplItems.some((it) => it.key === tplKey)) tplKey = tplItems[0].key
  // 切分类后，原来选中的那份不在这一类里时自动落到第一类第一份，避免编辑器和列表对不上
  if (tplCategory && visible.length && !visible.some((it) => it.key === tplKey)) tplKey = visible[0].key
  renderTplCats()
  for (const it of visible) list.appendChild(promptCard(it))
  syncScopeButtons()
  await fillTemplate()
}

function renderTplCats() {
  for (const b of document.querySelectorAll('.tpl-cats [data-category]')) {
    const cat = b.dataset.category
    b.classList.toggle('on', cat === tplCategory)
    const n = tplItems.filter((it) => it.category === cat).length
    b.title = `${TPL_CATEGORY_LABEL[cat] || cat}（${n} 项），再点一次显示全部`
  }
}

/** 一张模板卡：名字 + 来源标记 + 一句话说明 + 覆盖文件损坏提示。 */
function promptCard(it) {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'tpl-card' + (it.key === tplKey ? ' on' : '')
  b.title = String(it.key || '')
  const unwired = TPL_UNWIRED.has(String(it.key || ''))
  if (unwired) {
    b.classList.add('unwired')
    b.title = `${it.key}　暂时没有功能在用这份模板，改了不会生效`
  }
  const top = document.createElement('div')
  top.className = 'tpl-card-top'
  const nm = document.createElement('span')
  nm.className = 'tpl-card-name'
  nm.textContent = it.name || it.key || '（未命名模板）'
  const bd = document.createElement('span')
  const badge = tplBadgeOf(it)
  bd.className = 'tpl-badge' + (badge === '内置' ? '' : ' changed')
  bd.textContent = badge
  top.append(nm, bd)
  if (unwired) {
    const tag = document.createElement('span')
    tag.className = 'tpl-badge unwired-tag'
    tag.textContent = '未启用'
    top.appendChild(tag)
  }
  const ds = document.createElement('div')
  ds.className = 'tpl-card-desc'
  ds.textContent = it.desc || '（这份没写说明）'
  b.append(top, ds)
  if (it.error) {
    const warn = document.createElement('div')
    warn.className = 'tpl-card-err'
    warn.textContent = '⚠ 覆盖文件无效，已用内置'
    b.appendChild(warn)
  }
  b.onclick = () => {
    tplKey = it.key
    renderPromptCat()
  }
  return b
}

/** 范围按钮：没选书时「这本书」禁用，不能让它骗人。 */
function syncScopeButtons() {
  const hasProject = !!tplPid()
  if (!hasProject && tplScope === 'project') tplScope = 'user'
  for (const b of document.querySelectorAll('#tpl-scope .seg')) {
    // 高亮必须每次都对齐 tplScope：之前只在「没书回退」那一支里同步，
    // 选中「这本书」之后按钮永远不会亮，看着就像没点上。
    b.classList.toggle('on', b.dataset.scope === tplScope)
    if (b.dataset.scope !== 'project') continue
    if (!hasProject) {
      // 故意不设 disabled 属性：disabled 会把 click 事件整个吞掉，
      // 用户点了连一句「先去选书」都听不到，只能以为按钮坏了。
      // 改用 aria-disabled（无障碍语义不变，CSS 也能选中），
      // 点击由 bindTemplateUI 拦下来给提示。
      b.setAttribute('aria-disabled', 'true')
      b.title = '先在书架上选一本书，才能改「只有这本书」这一层'
    } else {
      b.removeAttribute('aria-disabled')
      b.title = '只影响这本书，优先于全局'
    }
  }
}

function bindTemplateUI() {
  const lang = $('#tpl-lang')
  if (lang) {
    lang.value = tplLang
    lang.onchange = () => {
      tplLang = lang.value || 'zh-CN'
      renderPromptCat().catch((e) => tplSetState('切换语言失败：' + (e?.message || e)))
    }
  }
  for (const b of document.querySelectorAll('.tpl-cats [data-category]')) {
    b.onclick = () => {
      tplCategory = tplCategory === b.dataset.category ? '' : b.dataset.category
      renderPromptCat().catch((e) => tplSetState('筛选失败：' + (e?.message || e)))
    }
  }
  for (const b of document.querySelectorAll('#tpl-scope .seg')) {
    b.onclick = () => {
      const scope = b.dataset.scope
      if (scope === 'project' && !tplPid()) {
        // 没选书：给一句人话，别让点击消失在空气里
        tplSetState('还没打开书，所以「这本书」这一层用不了 —— 回书架挑一本，再进来改')
        toast('先在书架上选一本书，才能改「只有这本书」这一层', 'error')
        return
      }
      if (scope === tplScope) {
        // 已经在这个范围：不是坏了，是没变化。明说一句。
        tplSetState(`已经在「${TPL_SCOPE_LABEL[scope]}」这一层了`)
        return
      }
      tplScope = scope
      syncScopeButtons()
      fillTemplate()
    }
  }
  for (const sel of ['#tpl-role', '#tpl-guidance']) {
    const ta = $(sel)
    if (ta) ta.addEventListener('focus', () => { tplLastFocus = ta })
  }
  const vars = $('#tpl-vars')
  if (vars) {
    vars.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-key]')
      if (btn) insertTplVar(btn.dataset.key)
    })
  }
  document.querySelector('#btn-tpl-save').onclick = async () => {
    if (!tplKey) return
    const systemRole = $('#tpl-role')?.value || ''
    const taskGuidance = $('#tpl-guidance')?.value || ''
    try {
      // content 不在界面上出现，但必须原样带回：输出合同锁在内置 content 里。
      // 空串不写盘：留空 = 用内置，别把用户没改过的字段写成空串覆盖掉内置模板。
      const payload = { content: tplDoc.content || '' }
      if (systemRole.trim()) payload.systemRole = systemRole
      if (taskGuidance.trim()) payload.taskGuidance = taskGuidance
      await tplInvoke('promptWrite', tplKey, tplLang, tplScope, payload)
      toast(`已保存到「${TPL_SCOPE_LABEL[tplScope]}」`)
      await renderPromptCat()
    } catch (e) {
      toast(e.message || '保存失败', 'error')
    }
  }
  document.querySelector('#btn-tpl-reset').onclick = async () => {
    if (!tplKey) return
    if (!confirm(`把「${tplKey}」的本项目和全局覆盖都删掉，回到内置？`)) return
    const errs = []
    // 顺序是硬要求：先删本书，再删全局，最后清缓存并重列
    for (const scope of ['project', 'user']) {
      try {
        await tplInvoke('promptReset', tplKey, tplLang, scope)
      } catch (e) {
        errs.push(`${TPL_SCOPE_LABEL[scope]}：${e?.message || e}`)
      }
    }
    try {
      await tplInvoke('promptReload')
    } catch (e) {
      errs.push('重新读取：' + (e?.message || e))
    }
    await renderPromptCat()
    if (errs.length) toast('恢复默认有问题：' + errs.join('；'), 'error')
    else toast('已恢复默认')
  }
  document.querySelector('#btn-tpl-reload').onclick = async () => {
    try {
      await tplInvoke('promptReload')
      await renderPromptCat()
      toast('已重新读取')
    } catch (e) {
      toast(e.message || '重读失败', 'error')
    }
  }
}

/** 变量按钮插到上次聚焦的框；没聚焦过就插到补充创作指导。 */
function insertTplVar(key) {
  if (!key) return
  let ta = tplLastFocus && document.contains(tplLastFocus) ? tplLastFocus : null
  if (ta !== $('#tpl-role') && ta !== $('#tpl-guidance')) ta = $('#tpl-guidance')
  if (!ta) return
  const token = `{{${key}}}`
  const start = Number.isInteger(ta.selectionStart) ? ta.selectionStart : ta.value.length
  const end = Number.isInteger(ta.selectionEnd) ? ta.selectionEnd : start
  ta.value = ta.value.slice(0, start) + token + ta.value.slice(end)
  const pos = start + token.length
  ta.focus()
  ta.setSelectionRange(pos, pos)
}

function renderTplVars(item) {
  const box = $('#tpl-vars')
  if (!box) return
  box.innerHTML = ''
  const variables = Array.isArray(item?.variables) ? item.variables : []
  if (!variables.length) {
    box.appendChild(el('span', 'tpl-vars-empty', '（这份没有可插入变量）'))
    return
  }
  for (const v of variables) {
    const key = String(v?.key || '')
    if (!key) continue
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'tpl-var'
    b.dataset.key = key
    b.textContent = tplLang === 'en-US' ? (v.en || v.zh || key) : (v.zh || v.en || key)
    b.title = `{{${key}}}`
    box.appendChild(b)
  }
}

/**
 * 把当前生效值铺进两框。
 *
 * builtin 且本层没改过时两框必须留空，并用 placeholder + 状态行说明「留空即用内置」；
 * user/project 有覆盖时填当前生效值（必要时从更高优先级那层取）。
 */
async function fillTemplate() {
  const role = $('#tpl-role')
  const guidance = $('#tpl-guidance')
  if (!role || !guidance) return
  if (!tplKey) {
    role.value = ''
    guidance.value = ''
    role.placeholder = '留空即用内置'
    guidance.placeholder = '留空即用内置'
    renderTplVars(null)
    tplSetState('')
    return
  }
  const item = tplCurrentItem()
  let doc
  try {
    doc = await tplInvoke('promptRead', tplKey, tplLang, tplScope)
    // 当前层没有覆盖文件时主进程返回 null（不是空模板）：退回读内置层，
    // 让「内置」态也能显示真正生效的内容，而不是一片空白。
    if (!doc || typeof doc !== 'object') {
      try {
        const base = await tplInvoke('promptRead', tplKey, tplLang, 'builtin')
        if (base && typeof base === 'object') doc = base
      } catch {
        /* 读不到内置就按空处理，保存时不会写空串 */
      }
    }
  } catch (e) {
    role.value = ''
    guidance.value = ''
    tplSetState(`读取「${tplKey}」失败：${e?.message || e}`)
    return
  }
  if (!doc || typeof doc !== 'object') {
    doc = { systemRole: '', content: String(doc || ''), taskGuidance: '', source: 'builtin' }
  }
  if (doc.error) tplSetState(`读取「${tplKey}」失败：${doc.error}`)
  tplDoc = {
    systemRole: String(doc.systemRole || ''),
    content: String(doc.content || ''),
    taskGuidance: String(doc.taskGuidance || ''),
    source: String(doc.source || tplSourceOf(item)),
  }
  const badge = tplBadgeOf(item)
  const overrideAtCurrent = tplOverrideAt(item, tplScope)
  if (badge === '内置' && !overrideAtCurrent) {
    // 内置态也要把真正生效的内置内容摆出来：留空会让用户以为模板是空的，
    // 一保存又把空串写进覆盖文件（B2）。这里显示的是 promptRead 返回的生效版本。
    role.value = tplDoc.systemRole
    guidance.value = tplDoc.taskGuidance
    role.placeholder = '留空即用内置'
    guidance.placeholder = '留空即用内置'
    tplSetState(`「${tplKey}」现在生效：内置 · 当前范围：${TPL_SCOPE_LABEL[tplScope]}（下方是生效中的内置内容，改了保存才会写覆盖）`)
  } else {
    let systemRole = tplDoc.systemRole
    let taskGuidance = tplDoc.taskGuidance
    let content = tplDoc.content
    // 当前层没写、但更高层有覆盖时，把那份当起点；不自动保存，保存只发生在点按钮后
    const effectiveScope = tplSourceScopeOf(item)
    if (effectiveScope !== 'builtin' && effectiveScope !== tplScope && !systemRole && !taskGuidance) {
      try {
        const base = await tplInvoke('promptRead', tplKey, tplLang, effectiveScope)
        if (base && typeof base === 'object' && !base.error) {
          systemRole = String(base.systemRole || systemRole || '')
          taskGuidance = String(base.taskGuidance || taskGuidance || '')
          content = String(base.content || content || '')
        }
      } catch {
        /* 取不到就用当前层读到的，状态行已经说明来源 */
      }
    }
    tplDoc.content = content
    role.value = systemRole
    guidance.value = taskGuidance
    role.placeholder = '可留空；留空即用内置'
    guidance.placeholder = '可留空；留空即用内置'
    const warn = item?.error ? ' · ⚠ 覆盖文件无效，已用内置' : ''
    tplSetState(`「${tplKey}」正在改：${TPL_SCOPE_LABEL[tplScope]} · 现在生效：${badge}${warn}`)
  }
  renderTplVars(item)
}

// ------------------------------------------------------------------ 模型分工
//
// 四类活四个下拉。选项按服务商分组（optgroup），值写 `服务商|模型`，
// 空值＝跟随文本模型那一页的当前默认通道。
// 这一页只管「存」，真正按 stage 取模型是 core/routing.js 的 resolveStageLlm()。
//
// 两级，没有第三级：槽位配了按槽位，没配跟默认通道。槽位指到一条后来被删掉的通道，
// 生成时会直接报错（点名是哪一槽、哪个 id），不会悄悄退回默认 —— 悄悄降级的话，
// 用户只会觉得「今天模型变笨了」。所以这里的「跟随默认」是真的跟随，不是兜底。

function modelOptionsHtml(llms) {
  const frag = document.createDocumentFragment()
  for (const p of llms || []) {
    const models = Array.isArray(p.models) && p.models.length ? p.models : p.model ? [p.model] : []
    if (!models.length) continue
    const g = document.createElement('optgroup')
    g.label = p.label || p.name || p.id
    for (const m of models) {
      const o = document.createElement('option')
      o.value = `${p.id}|${m}`
      o.textContent = m
      g.appendChild(o)
    }
    frag.appendChild(g)
  }
  return frag
}

let routingBound = false

async function renderRoutingCat() {
  const pid = tplPid()
  const cur = pid ? unwrap(await api.routingRead(pid)) : {}
  const llms = unwrap(await api.llmList())
  for (const k of ['structure', 'draft', 'check', 'judge']) {
    const sel = document.querySelector('#route-' + k)
    if (!sel) continue
    sel.innerHTML = '<option value="">跟随默认通道</option>'
    sel.appendChild(modelOptionsHtml(llms))
    sel.value = cur?.[k] || ''
  }
  if (!routingBound) {
    routingBound = true
    document.querySelector('#btn-route-save').onclick = async () => {
      const p = tplPid()
      if (!p) return toast('先选一本书，分工是记在书上的', 'error')
      const patch = {}
      for (const k of ['structure', 'draft', 'check', 'judge']) {
        patch[k] = document.querySelector('#route-' + k)?.value || ''
      }
      try {
        unwrap(await api.routingWrite(p, patch))
        toast('分工已保存')
      } catch (e) {
        toast(e.message || '保存失败', 'error')
      }
    }
  }
}

// ------------------------------------------------------------------ 检索模型（语义）
//
// 这一页只做一件事：把「资料库能不能按意思搜」这件事交到人的手里。
// 三种状态必须一眼分清：①没配 key ②配了但没建索引 ③建好了 —— 因为
// 搜索走的是哪一路，直接决定「搜不到」是正常还是出了错。
//
// 维度不做成自由发挥：模型给多少维就该是多少维，填错会在 embedTexts 里
// 直接报「维度对不上」，比默默截断好。

let rtBound = false

async function renderRetrievalCat() {
  const st = (m) => {
    const e = document.querySelector('#rt-state')
    if (e) e.textContent = m || ''
  }
  let cfg = {}
  try {
    cfg = unwrap(await api.retrievalGet()) || {}
  } catch (e) {
    st('读不到检索配置：' + (e?.message || e))
    return
  }
  const setVal = (id, v) => {
    const el = document.querySelector(id)
    if (el) el.value = v == null ? '' : v
  }

  // ---- 服务商下拉（2026-12-03）：跟文本模型那一页同一套手感 ——
  // 一行只写「哪家 · 哪个模型」，点开才改 Key / 地址。
  // 「自定义」那一项对应 providerId 为空：字段直接读写 retrieval 顶层，老配置就停在这里。
  const psel = document.querySelector('#rt-provider')
  if (psel) {
    psel.innerHTML = ''
    const provs = Array.isArray(cfg.providers) ? cfg.providers : []
    const pid = String(cfg.providerId || '')
    for (const p of provs) {
      const o = document.createElement('option')
      o.value = p.id
      const init = initialOf(p.label || p.id)
      const group = init === '★' ? '本机' : init === '#' ? '其他' : init
      const needKey = p.needsKey !== false && !p.hasKey
      o.textContent = `${group} · ${p.label || p.id}${needKey ? '（未配置）' : ''}`
      psel.appendChild(o)
    }
    const o = document.createElement('option')
    o.value = ''
    o.textContent = '自定义 · 直接填地址'
    psel.appendChild(o)
    psel.value = pid && provs.some((p) => p.id === pid) ? pid : ''
    psel.onchange = async () => {
      try {
        unwrap(await api.retrievalUse(psel.value))
        await renderRetrievalCat()
        toast(psel.value ? '换成这家了' : '回到手填地址')
      } catch (e) {
        toast(`没切过去：${e.message}`, 'error')
      }
    }
  }

  setVal('#rt-base', cfg.baseUrl)
  setVal('#rt-model', cfg.model)
  setVal('#rt-dim', cfg.dim)
  setVal('#rt-metric', cfg.metric || 'cosine')
  // 内置那家不让删；自定义的才给按钮
  const delBtn = document.querySelector('#btn-rt-del')
  if (delBtn) {
    const cur = (cfg.providers || []).find((p) => p.id === cfg.providerId)
    delBtn.hidden = !cur || !cur.custom
  }
  const keyEl = document.querySelector('#rt-key')
  if (keyEl) {
    keyEl.value = ''
    // 内置那家的 Key 也能来自环境变量，所以提示里保留那句；自己加的只看它自己的条目
    const builtin = !cfg.providerId
    keyEl.placeholder = cfg.hasKey
      ? `已存：${cfg.keyHint}（留空＝不改；填新的会覆盖）`
      : (builtin ? 'sk-…（也可以设 SILICONFLOW_API_KEY 环境变量）' : 'sk-…（这家还没填 Key）')
  }
  st(cfg.hasKey ? 'Key 已就位。点「测试连接」看模型回不回、维度对不对。' : '还没填 Key：填上并保存，再点「测试连接」。')

  const pid = tplPid()
  const idxEl = document.querySelector('#rt-index-state')
  const spaceEl = document.querySelector('#rt-space')
  // 空间徽标：三态各说各的，因为要人做的事不一样
  //   未验证 → 建一次索引
  //   要重建 → 换过模型/维度/比较方式，旧向量不能比
  //   就绪   → 能比，附带指纹（万一「模型名没变但口径变了」能对上号）
  const paintSpace = (check, info) => {
    if (!spaceEl) return
    const code = check?.code || 'SPACE_UNPROVEN'
    if (code === 'OK') {
      spaceEl.className = 'rt-space ok'
      spaceEl.textContent = `空间就绪 · ${info.model} ${info.dim} 维 · ${info.metric} · 指纹 ${info.fingerprint || '—'}`
    } else if (code === 'SPACE_NOT_MATCHED') {
      spaceEl.className = 'rt-space warn'
      spaceEl.textContent = '空间不一致：' + (check.why || []).join('；') + ' —— 需要重建索引'
    } else {
      spaceEl.className = 'rt-space'
      spaceEl.textContent = '空间未验证：还没有索引（只有关键词这一路可用）'
    }
  }
  const paintIdx = async () => {
    if (!idxEl) return
    if (!pid) {
      idxEl.textContent = '索引状态：先选一本书（索引建在书上）'
      paintSpace(null, {})
      return
    }
    try {
      const r = unwrap(await api.retrievalSpace(pid)) || {}
      const s = r.info || {}
      idxEl.textContent = s.built
        ? `索引状态：${s.model} · ${s.dim} 维 · ${s.chunks} 段 / ${s.docs} 篇（${s.builtAt ? new Date(s.builtAt).toLocaleString() : '时间未知'}）`
        : '索引状态：还没建 —— 现在资料库只走关键词'
      paintSpace(r.check, s)
    } catch (e) {
      idxEl.textContent = '索引状态：读失败 ' + (e?.message || e)
      // 读失败也要写在徽标上：不然界面看起来像「没建索引」，其实是没读到
      if (spaceEl) {
        spaceEl.className = 'rt-space warn'
        spaceEl.textContent = '空间状态读失败：' + (e?.message || e)
      }
    }
  }
  await paintIdx()

  if (rtBound) return
  rtBound = true

  document.querySelector('#btn-rt-save').onclick = async () => {
    try {
      const patch = {
        baseUrl: document.querySelector('#rt-base').value.trim(),
        model: document.querySelector('#rt-model').value.trim(),
        metric: document.querySelector('#rt-metric')?.value || 'cosine',
      }
      const dim = Number(document.querySelector('#rt-dim').value)
      if (dim) patch.dim = dim
      const kv = document.querySelector('#rt-key').value.trim()
      if (kv) patch.apiKey = kv
      const r = unwrap(await api.retrievalSet(patch)) || {}
      document.querySelector('#rt-key').value = ''
      document.querySelector('#rt-key').placeholder = r.hasKey
        ? `已存：${r.keyHint}（留空＝不改）`
        : 'sk-…（也可以设 SILICONFLOW_API_KEY 环境变量）'
      toast('检索配置已保存')
    } catch (e) {
      toast(e.message || '保存失败', 'error')
    }
  }

  document.querySelector('#btn-rt-test').onclick = async (ev) => {
    const b = ev.currentTarget
    const old = b.textContent
    b.disabled = true
    b.textContent = '测试中…'
    try {
      const r = unwrap(await api.retrievalTest()) || {}
      st(`通了：模型回 ${r.dim} 维向量，前四位 [${(r.sample || []).join(', ')}]`)
    } catch (e) {
      // 失败原因必须原样显示：超时 / Key 错 / 维度不对，三者的处理方式完全不同
      st(String(e?.message || e))
    }
    b.disabled = false
    b.textContent = old
  }

  // 加一家：复用同一个弹层，通道传 retrieval（协议表与模型筛选都按它走）
  const addBtn = document.querySelector('#btn-add-rt-provider')
  if (addBtn) addBtn.onclick = () => openNovelProviderModal('retrieval')

  // 删掉自己加的那家：内置的不给删（删了就没有向量通道了）
  const delBtn2 = document.querySelector('#btn-rt-del')
  if (delBtn2) {
    delBtn2.onclick = async () => {
      const id = document.querySelector('#rt-provider')?.value || ''
      if (!id) return toast('现在这家是手填的，没有可删的通道', 'warn')
      const ok = await askConfirm({
        title: '删掉这家检索服务？',
        body: '只是把这家从列表里去掉，已经建好的索引不受影响。',
        okText: '删掉',
      })
      if (!ok) return
      try {
        unwrap(await api.removeProvider('retrieval', id))
        // 后端删的时候已经把 providerId 挪到剩下的第一家（或清空），这里只重读
        await renderRetrievalCat()
        toast('删掉了')
      } catch (e) {
        toast(String(e?.message || e), 'error')
      }
    }
  }

  document.querySelector('#btn-rt-index').onclick = async (ev) => {
    const p = tplPid()
    if (!p) return toast('先选一本书：索引是建在这本书上的', 'error')
    const b = ev.currentTarget
    b.disabled = true
    b.textContent = '建索引…'
    try {
      const r = unwrap(await api.retrievalIndex(p)) || {}
      // 重建要说清为什么慢：换了模型/维度/比较方式时旧向量不能沿用，只能全算一遍
      if (r.rebuilt && (r.why || []).length) {
        toast(`索引重建好了：${r.chunks} 段 / ${r.docs} 篇（${r.why.join('；')}）`)
      } else {
        toast(`索引好了：${r.chunks} 段 / ${r.docs} 篇（这次算 ${r.added} 段，沿用 ${r.kept} 段）`)
      }
      await paintIdx()
    } catch (e) {
      toast(String(e?.message || e), 'error')
    }
    b.disabled = false
    b.textContent = '建索引'
  }

  document.querySelector('#btn-rt-drop').onclick = async () => {
    const p = tplPid()
    if (!p) return
    try {
      unwrap(await api.retrievalDrop(p))
      toast('索引已删：之后搜索只走关键词')
      await paintIdx()
    } catch (e) {
      toast(String(e?.message || e), 'error')
    }
  }
}

// ------------------------------------------------------------------ 插件市场
//
// 与短剧模式那一页是同一份索引、同一套安装逻辑（preload 的 market* 四件套），
// 区别只在摆位：小说模式这边也要能装，否则想装个工具插件还得切回短剧模式。
//
// 已装的不列出来（filterMarket 里滤掉），但数字要说清楚，所以状态行拆成
// 「可装 N 个 · 已装 M 个（不列在这里）」，否则「0 / 2」会让人以为漏了。
//
// 列表只在内存里留一份（marketState）：点类型 chip 就重新 IPC 一遍既慢
// 又会让搜索框丢焦点，所以 chips / 搜索只触发 paintMarket（纯重画）。

// 注意：不要在这里 const X = PLUGIN_TYPE_LABEL —— PLUGIN_TYPE_LABEL 在本文件
// 靠后（「插件（文件型）」小节）才定义，模块顶层 const 会 TDZ 报错，整份脚本挂掉。
// 直接用就行，函数体是运行期才求值的。
let marketState = { items: [], types: [], type: '', q: '', source: '', error: '', name: '', updated: '' }

// 市场界面本体与短剧模式共用 `market-ui.js`。这里只造一次视图，把本文件的
// el / toast / 确认框（签名是 body 不是 desc）递进去。
let marketView = null
function ensureMarketView() {
  if (marketView) return marketView
  marketView = createMarketView({
    api,
    el,
    toast,
    friendly: (e) => String(e?.message || e),
    askConfirm: (o = {}) => askConfirm({ title: o.title, body: o.desc ?? o.body ?? '', okText: o.okText }),
  })
  marketView.bind()
  return marketView
}

async function renderMarketCat() {
  await ensureMarketView().render()
}

/** 只重画列表与筛选 chips（不动输入框，避免打字时丢焦点）。 */
function paintMarket() {
  const box = $('#market-list')
  const st = $('#market-status')
  const chips = $('#market-types')
  if (!box) return
  const items = marketState.items
  const shown = filterMarket(items)

  const parts = []
  if (marketState.error) parts.push(marketState.error)
  else if (marketState.source === 'local') parts.push(`自定义索引${marketState.name ? ` · ${marketState.name}` : ''}`)
  else parts.push('内置索引')
  const installedN = items.filter((it) => it.installed).length
  parts.push(`可装 ${shown.length} 个`)
  if (installedN) parts.push(`已装 ${installedN} 个（不列在这里）`)
  if (st) st.textContent = parts.join(' · ')

  if (chips) {
    chips.innerHTML = ''
    const all = el('button', 'mt-chip', '全部')
    all.classList.toggle('on', !marketState.type)
    all.onclick = () => { marketState.type = ''; paintMarket() }
    chips.appendChild(all)
    for (const t of marketState.types) {
      const b = el('button', 'mt-chip', PLUGIN_TYPE_LABEL[t] || t)
      b.classList.toggle('on', marketState.type === t)
      b.onclick = () => { marketState.type = marketState.type === t ? '' : t; paintMarket() }
      chips.appendChild(b)
    }
  }

  box.innerHTML = ''
  if (!items.length) {
    box.appendChild(el('div', 'market-empty', '这份索引里没有插件。把插件仓库的索引地址粘到上面点「拉取索引」，或者把索引 JSON 直接粘贴进来（格式见 market 目录下的示例）。'))
    return
  }
  if (!shown.length) {
    box.appendChild(el('div', 'market-empty', installedN
      ? `这份索引里的 ${installedN} 个插件都已经装上了。要重装或升级，去「插件」页看已装清单。`
      : '没有匹配的插件。换个关键词，或者点「全部」清掉类型筛选。'))
    return
  }
  for (const it of shown) box.appendChild(marketCard(it))
}

/** 按类型 + 关键词过滤（纯前端，逻辑跟 core/plugin-market.js searchItems 一致）。 */
function filterMarket(items) {
  const q = String(marketState.q || '').trim().toLowerCase()
  let list = items
  // 已安装的不再在市场重复出现
  list = list.filter((it) => !it.installed)
  if (marketState.type) list = list.filter((it) => it.type === marketState.type)
  if (!q) return list
  return list.filter((it) => {
    const hay = [it.id, it.name, it.displayName, it.description, it.author, ...(it.tags || [])]
      .join(' ').toLowerCase()
    return hay.includes(q)
  })
}

/** 一张市场卡片：类型 + 名字 + 版本 + 已装/可升级标记 + 说明 + 标签 + 安装按钮。 */
function marketCard(it) {
  const card = el('div', `market-card${it.installed ? ' installed' : ''}`)
  const body = el('div', 'mk-body')
  const head = el('div', 'mk-head')
  head.appendChild(el('span', 'mk-type', PLUGIN_TYPE_LABEL[it.type] || it.type))
  head.appendChild(el('span', 'mk-name', it.displayName || it.name))
  if (it.version) head.appendChild(el('span', 'mk-ver', it.version))
  if (it.installed && !it.upgradable) head.appendChild(el('span', 'mk-badge', `已装 ${it.installedVersion || ''}`.trim()))
  if (it.upgradable) head.appendChild(el('span', 'mk-badge up', `可升级 ${it.installedVersion} → ${it.version}`))
  if (it.sha256) head.appendChild(el('span', 'mk-badge', '校验'))
  if (it.incompatible) head.appendChild(el('span', 'mk-badge warn', it.incompatible))
  body.appendChild(head)
  if (it.description) body.appendChild(el('p', 'mk-desc', it.description))
  const tagBits = []
  if (it.author) tagBits.push(`by ${it.author}`)
  for (const t of (it.tags || [])) tagBits.push(t)
  if (tagBits.length) {
    const tags = el('div', 'mk-tags')
    for (const t of tagBits) tags.appendChild(el('span', 'mk-tag', t))
    body.appendChild(tags)
  }
  card.appendChild(body)

  const acts = el('div', 'mk-actions')
  const btn = el('button', 'btn mini', it.installed && !it.upgradable ? '重装' : (it.upgradable ? '升级' : '安装'))
  if (it.incompatible) {
    btn.disabled = true
    btn.textContent = '版本不够'
    btn.title = it.incompatible
  }
  btn.onclick = async () => {
    btn.disabled = true
    btn.textContent = '装…'
    const force = Boolean($('#market-force')?.checked)
    const r = await api.marketInstall(it.id, { force }).catch((e) => ({ ok: false, error: String(e?.message || e) }))
    btn.disabled = false
    btn.textContent = it.installed && !it.upgradable ? '重装' : (it.upgradable ? '升级' : '安装')
    if (!r?.ok) return toast(r?.error || '装不上', 'error')
    toast(`装好了：${r.data?.displayName || r.data?.name || it.name} ${r.data?.version || ''}`)
    // 装完两边都要刷：市场少一条、插件页多一条
    await renderMarketCat()
    renderPluginCat().catch(() => {})
  }
  acts.appendChild(btn)
  card.appendChild(acts)
  return card
}

function bindMarketCat() {
  // 开发者文档：设置页不再就地渲染，点这个链接去浏览器看（与短剧模式同一个 IPC）
  const docLink = $('#btn-doc-web')
  if (docLink) {
    docLink.onclick = async (ev) => {
      ev.preventDefault()
      const r = await api.docOpenWeb().catch((e) => ({ ok: false, error: String(e?.message || e) }))
      if (!r?.ok) toast(r?.error || '打不开开发者文档', 'error')
    }
  }
  // 刷新 / 恢复内置索引 / 拉取索引 / 搜索 / 页签 / 订阅源 都由同构模块绑
  ensureMarketView()
  const paste = $('#btn-market-paste')
  if (paste) {
    paste.onclick = async () => {
      const txt = await askText({
        title: '粘贴索引 JSON',
        body: '整份索引的 JSON（{"items":[...]}）。只认 node / tool / ext / skill / agent 五种类型，file 必须在 market/ 下。',
        placeholder: '{"items":[{"id":"x","type":"tool","name":"x","version":"1.0.0","file":"market/x.tool.js"}]}',
        okText: '用它',
      })
      if (!txt) return
      const r = await api.marketSetIndex({ raw: String(txt) }).catch((e) => ({ ok: false, error: String(e?.message || e) }))
      if (!r?.ok) return toast(r?.error || '这份 JSON 用不了', 'error')
      toast(`索引已换：${(r.data?.index?.items || []).length} 个插件`)
      await renderMarketCat()
    }
  }
  // 搜索框的 oninput 由市场模块自己绑（它要维护页签/类型筛选后的重画）
}

// ------------------------------------------------------------------ 插件（文件型）
//
// 这一页列的是 plugins/<类型>/ 里的文件（.tool.js / .umd.js / .ext.js / .agent.zip），
// 跟短剧模式那一页同一个来源。MCP 挪到了隔壁「MCP」分类 —— 那是一条要启动的命令，
// 不在这台机器的 plugins 目录里。两页各归各的，用户才不会觉得「插件怎么变成 MCP 了」。
//
// Skill 不在这里列（它自己有「Skill」那一页）。

const PLUGIN_TYPE_LABEL = { node: '节点', tool: '工具', ext: '扩展', skill: 'Skill', agent: 'Agent' }

async function renderPluginCat() {
  const box = $('#plugin-list')
  const st = $('#plugin-status')
  if (!box) return
  if (st) st.textContent = '读取中…'
  box.innerHTML = ''
  const r = await api.pluginList().catch((e) => ({ ok: false, error: String(e?.message || e) }))
  if (!r?.ok) {
    if (st) st.textContent = r?.error || '读不到插件清单'
    return
  }
  const files = (r.data || []).filter((p) => p.type !== 'skill')
  // 只有 .tool.js 会被 core/plugin-runtime.js 加载成 Agent 能调的函式，
  // 其余三类（画布节点 / 渲染进程扩展 / 团队配置）Agent 都用不到。
  const CALLABLE = new Set(['tool'])
  const onFiles = files.filter((p) => p.enabled).length
  if (st) {
    const callable = files.filter((p) => CALLABLE.has(p.type) && p.enabled).length
    st.textContent = files.length
      ? `${files.length} 个插件（${onFiles} 启用${callable ? `，其中 ${callable} 个 Agent 能调` : '，没有 Agent 能调的'}）`
      : '还没装文件型插件'
  }
  if (!files.length) {
    box.appendChild(el('div', 'nm-empty', 'plugins/ 里还没有插件。点上面「从文件安装」或「从网址安装」——类型按文件名自动判断。'))
    return
  }
  for (const p of files) {
    const row = el('div', `plugin-row${p.enabled ? '' : ' off'}`)
    row.appendChild(el('span', 'pl-type', PLUGIN_TYPE_LABEL[p.type] || p.type))
    row.appendChild(el('span', 'pl-name', p.displayName || p.name))
    row.appendChild(el('span', 'pl-ver', p.version || ''))
    row.appendChild(
      el(
        'span',
        `pl-can${CALLABLE.has(p.type) && p.enabled ? ' on' : ''}`,
        CALLABLE.has(p.type) ? (p.enabled ? 'Agent 可调' : '停用中') : '不进 Agent',
      ),
    )
    if (p.loadError) row.appendChild(el('span', 'pl-err', `读不出来：${p.loadError}`))
    else row.appendChild(el('span', 'pl-desc', p.description || ''))
    const nameEl = row.querySelector('.pl-name')
    if (nameEl && !p.loadError) {
      nameEl.classList.add('pl-open')
      nameEl.title = '点开看它的设置'
      nameEl.onclick = () => renderPluginDetail(p.type, p.fileName || p.name)
    }
    const tools = el('div', 'pl-tools')
    const cfg = el('button', 'btn ghost mini', '设置')
    cfg.onclick = () => renderPluginDetail(p.type, p.fileName || p.name)
    tools.appendChild(cfg)
    const tg = el('button', 'btn ghost mini', p.enabled ? '禁用' : '启用')
    tg.onclick = async () => {
      tg.disabled = true
      const rr = await api.pluginSetEnabled(p.type, p.fileName || p.name, !p.enabled).catch((e) => ({ ok: false, error: String(e?.message || e) }))
      tg.disabled = false
      if (!rr?.ok) return toast(rr?.error || '改不了状态', 'error')
      await renderPluginCat()
    }
    tools.appendChild(tg)
    const del = el('button', 'btn ghost mini', '卸载')
    del.onclick = async () => {
      const ok = await askConfirm({
        title: '卸载插件',
        desc: `确定删掉 ${p.displayName || p.name} 吗？\n\n文件会被直接从 plugins/${p.type}/ 里删掉，删了就没了（没有回收站，也不留 .bak）。要再装得重新来一遍。`,
        okText: '卸载',
        danger: true,
      })
      if (!ok) return
      const rr = await api.pluginUninstall(p.type, p.fileName || p.name).catch((e) => ({ ok: false, error: String(e?.message || e) }))
      if (!rr?.ok) return toast(rr?.error || '卸载失败', 'error')
      toast('已卸载')
      await renderPluginCat()
    }
    tools.appendChild(del)
    row.appendChild(tools)
    box.appendChild(row)
  }
}

/** 一个插件的设置详情。控件由插件自己在元数据里声明的 configRules 生成。 */
async function renderPluginDetail(type, name) {
  const box = $('#plugin-detail')
  if (!box) return
  box.hidden = false
  box.innerHTML = ''
  box.appendChild(el('div', 'pd-loading', '读取中…'))

  const r = await api.pluginConfigGet(type, name).catch((e) => ({ ok: false, error: String(e?.message || e) }))
  box.innerHTML = ''
  if (!r?.ok) {
    box.appendChild(el('div', 'pd-err', r?.error || '读不到这个插件的设置'))
    const close = el('button', 'btn ghost mini', '收起')
    close.onclick = () => { box.hidden = true }
    box.appendChild(close)
    return
  }
  const d = r.data

  const head = el('div', 'pd-head')
  head.appendChild(el('span', 'pd-type', PLUGIN_TYPE_LABEL[d.type] || d.type))
  head.appendChild(el('span', 'pd-name', d.displayName || d.name))
  if (d.version) head.appendChild(el('span', 'pd-ver', d.version))
  const close = el('button', 'btn ghost mini pd-close', '收起')
  close.onclick = () => { box.hidden = true }
  head.appendChild(close)
  box.appendChild(head)
  if (d.description) box.appendChild(el('p', 'hint pd-desc', d.description))
  if (d.loadError) box.appendChild(el('p', 'pd-err', `元数据读不出来：${d.loadError}`))

  if (!d.hasForm) {
    box.appendChild(el('p', 'hint pd-empty', '这个插件没有声明任何设置项，装上就能用，没有可调的东西。'))
    return
  }

  const form = el('div', 'pd-form')
  const inputs = {}
  for (const rule of d.rules) {
    const line = el('label', 'pd-line')
    line.dataset.key = rule.key
    line.appendChild(el('span', 'pd-label', rule.label + (rule.required ? ' *' : '')))
    let ctl
    if (rule.type === 'boolean') {
      ctl = el('input')
      ctl.type = 'checkbox'
      ctl.checked = Boolean(d.values[rule.key])
    } else if (rule.type === 'select') {
      ctl = el('select')
      for (const o of rule.options || []) {
        const op = el('option', '', o.label ?? o.value)
        op.value = o.value
        ctl.appendChild(op)
      }
      ctl.value = String(d.values[rule.key] ?? '')
    } else {
      ctl = el('input')
      ctl.type = rule.type === 'password' ? 'password' : rule.type === 'number' ? 'number' : 'text'
      ctl.value = d.values[rule.key] == null ? '' : String(d.values[rule.key])
    }
    inputs[rule.key] = { ctl, rule }
    line.appendChild(ctl)
    if (rule.description) line.appendChild(el('span', 'pd-tip', rule.description))
    form.appendChild(line)
  }
  box.appendChild(form)

  const bar = el('div', 'row pd-actions')
  const save = el('button', 'btn mini', '保存设置')
  save.onclick = async () => {
    const values = {}
    for (const [k, { ctl, rule }] of Object.entries(inputs)) {
      values[k] = rule.type === 'boolean' ? Boolean(ctl.checked) : ctl.value
    }
    save.disabled = true
    const rr = await api.pluginConfigSave(d.type, d.name, values).catch((e) => ({ ok: false, error: String(e?.message || e) }))
    save.disabled = false
    if (!rr?.ok) return toast(rr?.error || '存不下', 'error')
    toast('设置已保存')
    renderPluginDetail(d.type, d.name)
  }
  bar.appendChild(save)
  box.appendChild(bar)
}

/** 装完统一收尾：报结果、刷新清单。 */
async function afterPluginInstall(promise, what) {
  const st = $('#plugin-status')
  if (st) st.textContent = `${what}…`
  const r = await promise.catch((e) => ({ ok: false, error: String(e?.message || e) }))
  if (!r?.ok) {
    if (st) st.textContent = ''
    return toast(r?.error || `${what}失败`, 'error')
  }
  if (r.data?.canceled) {
    if (st) st.textContent = ''
    return
  }
  if (st) st.textContent = ''
  toast(`${what}好了：${r.data?.displayName || r.data?.name || ''} ${r.data?.version || ''}`)
  await renderPluginCat()
}

// ------------------------------------------------------------------ MCP
//
// 为什么小说模式的设置页要单独写一份清单、而不是复用短剧那个 renderMcpList：
// 短剧那份列的是「全部」，因为短剧本来就是全家桶。小说这边要的是「我能用哪些」——
// 列一堆出图/剪辑服务在这儿，等于天天提醒模型「那边有工具」，人设里写十遍
// 「不要碰」都不如界面上根本看不见。

/**
 * 那一小枚徽章该写什么。
 *
 * 原来直接写 `s.kind || s.transport`，于是界面上出现一排「custom」——
 * kind 是配置里的自由标签（custom / comfyui / cloud…），不是「这是什么」。
 * 用户看这一眼想知道的是「它怎么跑起来、在哪跑」，所以按 transport 写人话，
 * 只有 kind 本身有意义（不是 custom）时才把 kind 带上。
 */
function mcpBadge(s) {
  const how = s.transport === 'stdio' ? '本机进程' : '远程 http'
  const k = String(s.kind || '').trim()
  return !k || k === 'custom' ? how : `${k} · ${how}`
}

async function renderMcpList() {
  const box = $('#mcp-list')
  const st = $('#mcp-status')
  if (!box) return
  if (st) st.textContent = '读取中…'
  // detailed 版多一个 resolved：这台服务的命令现在会翻成哪个真实路径、缺什么。
  // 纯本地 stat 不连服务，所以列表一渲染就能标出「起不来」，不用等点「测」。
  const r = await api.mcpListDetailed('novel').catch((e) => ({ ok: false, error: String(e?.message || e) }))
  if (!r?.ok) {
    if (st) st.textContent = r?.error || '读不到清单'
    box.innerHTML = ''
    return
  }
  const list = r.data || []
  const broken = list.filter((s) => s.enabled !== false && s.resolved && !s.resolved.ok).length
  if (st) st.textContent = broken ? `${list.length} 个可用 · ${broken} 个起不来` : `${list.length} 个可用`
  box.innerHTML = ''
  if (!list.length) {
    box.appendChild(el('div', 'nm-empty', '小说模式下还没有可用的 MCP 服务。点上面的「＋ 添加服务」。'))
    return
  }
  for (const s of list) {
    const row = el('div', 'nm-mcp-row')
    if (s.enabled === false) row.classList.add('off')
    const dot = el('span', 'nm-mcp-dot')
    // 一进来就按「能不能起来」上色，省掉一次点「测」的来回
    if (s.enabled !== false && s.resolved && !s.resolved.ok) dot.className = 'nm-mcp-dot bad'
    row.appendChild(dot)
    row.appendChild(el('span', 'nm-mcp-name', s.name || s.id))
    row.appendChild(el('span', 'nm-mcp-kind', mcpBadge(s)))
    const meta = el('span', 'nm-mcp-meta', s.enabled === false ? '未启用' : (s.hasToken ? '有 Token' : '免鉴权'))
    row.appendChild(meta)
    const test = el('button', 'btn ghost mini', '测')
    test.onclick = async () => {
      test.disabled = true
      // mcp:test 自己返回 {ok, tools|error}，外面还包一层 IPC 的 {ok,data}，
      // 所以看 rr.data.ok，不是 rr.ok —— IPC 通了但服务没连上是很正常的结果。
      const rr = await api.mcpTest(s.id).catch(() => null)
      test.disabled = false
      const d = rr?.data
      if (d?.ok) {
        dot.className = 'nm-mcp-dot ok'
        meta.textContent = `通 · ${(d.tools || []).length} 个工具`
      } else {
        dot.className = 'nm-mcp-dot bad'
        meta.textContent = d?.error || rr?.error || '不通'
      }
    }
    row.appendChild(test)

    // 起不来时把原因摊开：缺哪个包、该 pip install 什么。以前这种情况
    // 只会在点「测」之后变成一句 ENOENT，人不知道该去装什么。
    const res = s.resolved
    if (s.enabled !== false && res && !res.ok && (res.missing || []).length) {
      row.appendChild(el('p', 'nm-mcp-why', res.missing.join('；')))
    }
    if (res && res.ok && (res.notes || []).length) {
      const d = el('details', 'nm-mcp-notes')
      d.appendChild(el('summary', '', '看它实际怎么跑'))
      d.appendChild(el('div', '', res.notes.join('；')))
      row.appendChild(d)
    }

    box.appendChild(row)
  }
}

/**
 * 「添加 MCP 服务」表单（小说侧）。
 *
 * 与短剧侧 `renderer/app.js` 的 `bindMcpAdd()` 是同一套字段、同一套 IPC，
 * 唯一差别是默认勾选「小说模式」而不是短剧。两边都得有 —— 用户在哪个模式下
 * 想起来要加一个服务，就该能在当前这个页面加完，不用切过去再切回来。
 */
function bindMcpAdd() {
  const form = $('#mcp-add-form')
  const open = $('#btn-mcp-add')
  if (!form || !open) return
  if (form.dataset.bound === '1') return
  form.dataset.bound = '1'

  const nameIn = $('#maf-name')
  const cmdIn = $('#maf-command')
  const argsIn = $('#maf-args')
  const urlIn = $('#maf-url')
  const tokenIn = $('#maf-token')
  const stdioBox = $('#maf-stdio-box')
  const httpBox = $('#maf-http-box')
  const bStdio = $('#maf-t-stdio')
  const bHttp = $('#maf-t-http')
  const modeDrama = $('#maf-mode-drama')
  const modeNovel = $('#maf-mode-novel')
  const pickBtn = $('#maf-pick')
  let transport = 'stdio'

  const paintTransport = () => {
    const isStdio = transport === 'stdio'
    if (stdioBox) stdioBox.hidden = !isStdio
    if (httpBox) httpBox.hidden = isStdio
    if (bStdio) bStdio.classList.toggle('on', isStdio)
    if (bHttp) bHttp.classList.toggle('on', !isStdio)
  }

  const reset = () => {
    if (nameIn) nameIn.value = ''
    if (cmdIn) cmdIn.value = ''
    if (argsIn) argsIn.value = ''
    if (urlIn) urlIn.value = ''
    if (tokenIn) tokenIn.value = ''
    // 小说侧默认只给小说用 —— 这一页是小说模式的设置，用户在这儿加的东西
    // 十有八九是给小说家用的。要两边都用就自己再勾上短剧。
    if (modeDrama) modeDrama.checked = false
    if (modeNovel) modeNovel.checked = true
    transport = 'stdio'
    paintTransport()
  }

  const show = (on) => {
    form.hidden = !on
    open.textContent = on ? '收起' : '＋ 添加服务'
    if (on) nameIn?.focus()
  }

  open.onclick = () => show(form.hidden)
  $('#maf-cancel')?.addEventListener('click', () => {
    reset()
    show(false)
  })
  bStdio?.addEventListener('click', () => {
    transport = 'stdio'
    paintTransport()
  })
  bHttp?.addEventListener('click', () => {
    transport = 'http'
    paintTransport()
  })

  pickBtn?.addEventListener('click', async () => {
    const r = await api.localPathPickFile({ title: '选 MCP 服务的可执行文件或入口脚本' }).catch(() => null)
    if (!r?.ok || r.data?.canceled || !r.data?.file) return
    const file = r.data.file
    if (cmdIn) cmdIn.value = file
    if (nameIn && !nameIn.value.trim()) {
      nameIn.value = String(r.data.name || file).replace(/\.[^.]+$/, '')
    }
  })

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const draft = { name: nameIn?.value || '', transport }
    const modes = []
    if (modeDrama?.checked) modes.push('drama')
    if (modeNovel?.checked) modes.push('novel')
    if (modes.length && modes.length < 2) draft.modes = modes
    if (transport === 'stdio') {
      draft.command = cmdIn?.value || ''
      draft.args = String(argsIn?.value || '')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
    } else {
      draft.url = urlIn?.value || ''
      if (tokenIn?.value) draft.token = tokenIn.value
    }
    const btn = $('#maf-save')
    if (btn) btn.disabled = true
    const r = await api.mcpCreate(draft, 'novel').catch((e) => ({ ok: false, error: String(e?.message || e) }))
    if (btn) btn.disabled = false
    if (!r?.ok) return toast(r?.error || '加不上', 'error')
    const created = r.data?.created
    toast(created ? `已添加 ${created.name || created.id}` : '已添加')
    reset()
    show(false)
    await renderMcpList()
  })
}

async function testAllMcp() {
  const st = $('#mcp-status')
  const btn = $('#btn-mcp-test-all')
  if (btn) btn.disabled = true
  try {
    const r = await api.mcpListDetailed('novel').catch(() => null)
    const list = (r?.ok ? (r.data || []) : []).filter((s) => s.enabled !== false)
    let good = 0
    for (const s of list) {
      const rr = await api.mcpTest(s.id).catch(() => null)
      if (rr?.data?.ok) good++
    }
    if (st) st.textContent = `${good} / ${list.length} 个通`
    await renderMcpList()
  } finally {
    if (btn) btn.disabled = false
  }
}

// ------------------------------------------------------------------ 读配置 → 铺界面

let cfgCache = null

function paintWriting(w) {
  const v = {
    words: Number(w?.wordsPerChapter) || 2200,
  }
  const words = $('#set-words')
  if (words) {
    // 滑杆的绿色进度靠 CSS 里的 --fill 画。这里不写，它就永远停在 CSS 兜底的
    // 50%（800~6000 的中点是 3400，可刻度标签把 2200 摆在正中间 —— 看着就像
    // 卡在 2200）。拖动和铺配置两条路都要算一遍，不能只管其中一条。
    const min = Number(words.min) || 800
    const max = Number(words.max) || 6000
    const fill = () => {
      const pct = ((Number(words.value) - min) / (max - min)) * 100
      words.style.setProperty('--fill', `${Math.max(0, Math.min(100, pct))}%`)
    }
    words.value = String(v.words)
    $('#set-words-val').textContent = `${v.words} 字`
    fill()
    words.oninput = () => {
      $('#set-words-val').textContent = `${words.value} 字`
      fill()
    }
    words.onchange = () => patchWriting({ wordsPerChapter: Number(words.value) })
  }
}

function patchWriting(patch) {
  api.patchConfig({ writing: patch }).then(
    () => toast('记下了'),
    (e) => toast(`没存上：${e.message}`, 'error'),
  )
}

/* ── 颜色工具：从一个主色推出 accent-2 / accent-soft / accent-line ── */
function hexToRgb(hex) {
  const h = String(hex || '').replace('#', '')
  if (!/^[0-9a-f]{6}$/i.test(h)) return null
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) }
}
const rgbHex = (r, g, b) =>
  '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')
const mixWhite = (c, amount) => {
  const x = hexToRgb(c)
  if (!x) return c
  return rgbHex(x.r + (255 - x.r) * amount, x.g + (255 - x.g) * amount, x.b + (255 - x.b) * amount)
}
const mixBlack = (c, amount) => {
  const x = hexToRgb(c)
  if (!x) return c
  return rgbHex(x.r * (1 - amount), x.g * (1 - amount), x.b * (1 - amount))
}

/**
 * 把 ui.* 里的外观三件套作用到界面上。跟短剧模式那份逐行一致 ——
 * 两个模式的「通用」看起来一样，改起来也必须是同一套算法，否则同一个色值
 * 在两个模式里深浅不同，人一眼就看出是两套东西。
 */
export function applyAppearance(ui = {}) {
  const root = document.documentElement
  const mode = ['light', 'dark', 'system'].includes(ui.themeMode) ? ui.themeMode : 'system'
  const sysDark = Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
  const dark = mode === 'dark' || (mode === 'system' && sysDark)
  root.dataset.theme = dark ? 'dark' : 'light'
  // 深浅色记忆仍写 localStorage：theme-boot.js 靠它压住首帧闪烁
  try {
    localStorage.setItem('manju.theme', root.dataset.theme)
  } catch {
    /* 隐私模式 */
  }

  const st = root.style
  const color = String(ui.themeColor || '').trim()
  if (hexToRgb(color)) {
    st.setProperty('--accent', color)
    st.setProperty('--accent-2', mixBlack(color, 0.16))
    // 深色主题的软底要暗、浅色主题的软底要亮，否则要么刺眼要么看不出选中
    st.setProperty('--accent-soft', dark ? mixBlack(color, 0.72) : mixWhite(color, 0.88))
    st.setProperty('--accent-line', dark ? mixBlack(color, 0.45) : mixWhite(color, 0.55))
  } else {
    for (const k of ['--accent', '--accent-2', '--accent-soft', '--accent-line']) st.removeProperty(k)
  }

  const r = Number.isFinite(Number(ui.radius)) ? Number(ui.radius) : 8
  st.setProperty('--radius', `${r}px`)
  st.setProperty('--radius-sm', `${Math.max(2, Math.round(r * 0.72))}px`)
  st.setProperty('--radius-lg', `${Math.round(r * 1.3)}px`)

  // 这里曾经写 root.style.zoom = ui.fontScale。那是错的：
  // zoom 只有一个，而「字体大小」和「界面缩放」两个控件都在写它，
  // 后写的一次把前一次整个盖掉 —— 拖字号滑杆，缩放被打回 100%；
  // 点缩放按钮，字号设置当场失效。两个设置看起来各自「保存成功」，
  // 实际上永远只有一个生效，而且没人知道是哪一个。
  //
  // 现在 zoom 只由 applyZoom() 写，「字体大小」滑杆直接驱动它（见 bindFontSize）。
  // 全站都是 px，除了 zoom 没有别的办法把界面连字一起等比放大 ——
  // 所以这两个控件本质上就是同一个量，界面里也照这个事实说话。
}

/** 预览条：把当前三件套按原样再算一遍，等于「点了立刻看到」。 */
function previewAppearance() {
  const ui = cfgCache?.ui || {}
  applyAppearance(ui)
  toast('外观已应用')
}

function paintUi(ui) {
  const mode = ['light', 'dark', 'system'].includes(ui?.themeMode) ? ui.themeMode : 'system'
  const color = String(ui?.themeColor || '#B34A63').trim()
  // 字号与缩放是同一个量：新配置存 zoom（80–140），老配置只有 fontScale（0.8–1.4）。
  // 优先读 zoom，读不到再按 fontScale 换算，两代配置都能正确显示。
  const fsPct = Math.round(
    Number(ui?.zoom) || (Number(ui?.fontScale) || 1) * 100,
  )
  const radius = Number.isFinite(Number(ui?.radius)) ? Number(ui.radius) : 8

  // 外观三卡：点一下就存 + 立刻生效
  for (const card of document.querySelectorAll('#mode-cards .mode-card')) {
    card.classList.toggle('on', card.dataset.mode === mode)
    card.onclick = () => {
      const v = card.dataset.mode
      for (const c of document.querySelectorAll('#mode-cards .mode-card')) c.classList.toggle('on', c === card)
      cfgCache = { ...(cfgCache || {}), ui: { ...(cfgCache?.ui || {}), themeMode: v } }
      applyAppearance(cfgCache.ui)
      api.syncTitleBar?.(document.documentElement.dataset.theme === 'dark')?.catch?.(() => {})
      api.patchConfig({ ui: { themeMode: v } }).then(
        () => toast('外观已保存'),
        (e) => toast(`没存上：${e.message}`, 'error'),
      )
    }
  }

  // 主题色：六个色点 + 自定义取色
  const val = $('#theme-color-val')
  if (val) val.textContent = color
  for (const sw of document.querySelectorAll('#swatches .sw')) {
    sw.classList.toggle('on', String(sw.dataset.color).toLowerCase() === color.toLowerCase())
    sw.onclick = () => pickColor(sw.dataset.color)
  }
  const pick = $('#theme-color-pick')
  if (pick) {
    pick.value = hexToRgb(color) ? color : '#B34A63'
    pick.oninput = () => {
      if (val) val.textContent = pick.value
      applyAppearance({ ...(cfgCache?.ui || {}), themeColor: pick.value })
    }
    pick.onchange = () => pickColor(pick.value)
  }

  // 字体大小：80–140%，滑杆填充靠 --fill。
  // 它和「界面缩放」是同一个量（见 applyZoom 的注释），所以这里直接调 applyZoom，
  // 不再自己去写 zoom —— 以前两个都写，谁后写谁赢，另一个控件当场失效。
  const fsEl = $('#font-scale')
  if (fsEl) {
    fsEl.value = String(fsPct)
    $('#font-scale-val').textContent = `${fsPct}%`
    fsEl.style.setProperty('--fill', `${((fsPct - 80) / 60) * 100}%`)
    fsEl.oninput = () => {
      const v = Number(fsEl.value)
      applyZoom(v)
    }
    fsEl.onchange = () => {
      const v = Number(fsEl.value)
      cfgCache = { ...(cfgCache || {}), ui: { ...(cfgCache?.ui || {}), zoom: v, fontScale: v / 100 } }
      api.patchConfig({ ui: { zoom: v, fontScale: v / 100 } }).then(
        () => toast('字号已保存'),
        (e) => toast(`没存上：${e.message}`, 'error'),
      )
    }
  }

  // 界面圆角
  const rEl = $('#ui-radius')
  if (rEl) {
    rEl.value = String(radius)
    $('#radius-val').textContent = `${radius} px`
    rEl.style.setProperty('--fill', `${(radius / 20) * 100}%`)
    rEl.oninput = () => {
      const v = Number(rEl.value)
      $('#radius-val').textContent = `${v} px`
      rEl.style.setProperty('--fill', `${(v / 20) * 100}%`)
      applyAppearance({ ...(cfgCache?.ui || {}), radius: v })
    }
    rEl.onchange = () => {
      const v = Number(rEl.value)
      cfgCache = { ...(cfgCache || {}), ui: { ...(cfgCache?.ui || {}), radius: v } }
      api.patchConfig({ ui: { radius: v } }).then(
        () => toast('圆角已保存'),
        (e) => toast(`没存上：${e.message}`, 'error'),
      )
    }
  }

  const prev = $('#btn-preview-appearance')
  if (prev) prev.onclick = previewAppearance

  // 通用开关：启动动画 / Agent 通知
  bindSwitch('#cfg-launch-anim', 'launchAnimation')
  bindSwitch('#cfg-agent-notify', 'agentNotify')

  // Agent 单轮工具调用预算（0 = 不限）。
  // 和短剧模式「续跑设置」弹窗写的是同一个 config.agent.maxToolCalls ——
  // 两个模式读同一份配置，在哪边改都立刻对两边生效。
  const toolCalls = $('#cfg-agent-max-tool-calls')
  if (toolCalls) {
    paintAgentLimits()
    toolCalls.onchange = () => {
      const n = Number(toolCalls.value)
      // 空 / 负数 / 非数字都当 0（不限），不偷偷回退成某个默认值。
      const v = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
      toolCalls.value = String(v)
      cfgCache = { ...(cfgCache || {}), agent: { ...(cfgCache?.agent || {}), maxToolCalls: v } }
      api.patchConfig({ agent: { maxToolCalls: v } }).then(
        () => toast(v > 0 ? `单轮最多 ${v} 次工具调用` : '单轮不限制工具调用数'),
        (e) => toast(`没存上：${e.message}`, 'error'),
      )
    }
  }

  // 子任务默认自动放行（2026-12-19）：和短剧模式「续跑设置」里的下拉是同一个
  // config.agent.subagentAutoApprove；缺省（老配置没有这个键）按开处理。
  const subAuto = $('#cfg-agent-subagent-auto-approve')
  if (subAuto) {
    subAuto.checked = cfgCache?.agent?.subagentAutoApprove !== false
    subAuto.onchange = () => {
      const v = subAuto.checked
      cfgCache = { ...(cfgCache || {}), agent: { ...(cfgCache?.agent || {}), subagentAutoApprove: v } }
      api.patchConfig({ agent: { subagentAutoApprove: v } }).then(
        () => toast(v ? '子任务将默认自动放行内部待确认动作' : '子任务遇到待确认动作会停下交回主对话'),
        (e) => toast(`没存上：${e.message}`, 'error'),
      )
    }
  }

  // 正文字号与行距：小说模式自己的两个值，存在 ui 里跟其它界面偏好放一起
  const font = Number(ui?.novelFontSize) || 15
  const fontEl = $('#set-font')
  if (fontEl) {
    fontEl.value = String(font)
    $('#set-font-val').textContent = `${font} px`
    fontEl.style.setProperty('--fill', `${((font - 13) / 8) * 100}%`)
    fontEl.oninput = () => {
      const v = Number(fontEl.value)
      $('#set-font-val').textContent = `${v} px`
      fontEl.style.setProperty('--fill', `${((v - 13) / 8) * 100}%`)
      applyNovelType(v, null)
    }
    fontEl.onchange = () => api.patchConfig({ ui: { novelFontSize: Number(fontEl.value) } })
  }

  // 行距存的是 16~24 的整数（×10 就是 1.6~2.4），滑杆只能拖整数
  const lh = Number(ui?.novelLineHeight) || 195
  const lhEl = $('#set-lineheight')
  if (lhEl) {
    const tick = Math.round(lh / 10)
    lhEl.value = String(tick)
    $('#set-line-val').textContent = (lh / 100).toFixed(2)
    lhEl.style.setProperty('--fill', `${((tick - 16) / 8) * 100}%`)
    lhEl.oninput = () => {
      const v = Number(lhEl.value)
      $('#set-line-val').textContent = (v / 10).toFixed(2)
      lhEl.style.setProperty('--fill', `${((v - 16) / 8) * 100}%`)
      applyNovelType(null, v / 10)
    }
    lhEl.onchange = () => api.patchConfig({ ui: { novelLineHeight: Number(lhEl.value) * 10 } })
  }

  // 字体 / 缩放 / 自动翻页：三样都只改界面与写作习惯，不碰正文内容。
  // 注意这三行不能写在上面 if (lhEl) 里面 —— 那样行距滑杆一旦不在，
  // 字体和缩放会一起静默失效，界面上没有任何提示。
  bindFontPair(ui)
  bindZoom(ui)
  bindSwitch('#cfg-open-next', 'openNextAfterDone', false)
}

// ------------------------------------------------------------------ 字体 / 缩放
//
// 界面字体与写作字体分开存：界面要被「看清」，正文要被「读进去」，需求不同。
// 没装某款字体时不报错 —— CSS 回退链会退到系统字体，只是看起来不一样。
const FONT_STACKS = {
  system: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
  'source-han-sans': '"Source Han Sans SC", "Noto Sans SC", "Microsoft YaHei", sans-serif',
  'source-han-serif': '"Source Han Serif SC", "Noto Serif SC", "Songti SC", SimSun, serif',
  yahei: '"Microsoft YaHei", "PingFang SC", sans-serif',
  pingfang: '"PingFang SC", "Microsoft YaHei", sans-serif',
  lxgw: '"LXGW WenKai", "Kaiti SC", STKaiti, KaiTi, serif',
  songti: '"Songti SC", SimSun, "Noto Serif SC", serif',
}

/** 两个字体变量写到根元素上；预览行跟着写作字体走。 */
export function applyNovelFonts(uiFontKey, writeFontKey) {
  const ui = FONT_STACKS[String(uiFontKey || 'system')] || FONT_STACKS.system
  const wr = FONT_STACKS[String(writeFontKey || 'lxgw')] || FONT_STACKS.lxgw
  document.documentElement.style.setProperty('--novel-ui-font', ui)
  document.documentElement.style.setProperty('--novel-write-font', wr)
  document.documentElement.style.setProperty('--novel-write-font-key', String(writeFontKey || 'lxgw'))
  const pv = document.querySelector('#font-preview')
  if (pv) pv.style.fontFamily = wr
}

/**
 * 界面缩放 —— 这是全站唯一写 zoom 的地方。
 *
 * 「字体大小」和「界面缩放」两个滑杆写的是同一个量（全站都是 px，
 * 除了 zoom 没有别的办法把界面连字一起等比放大），所以这里顺手把
 * 另一个控件也同步过去：谁改都行，两个显示必须一致，不能各说各话。
 */
export function applyZoom(percent) {
  const v = Math.max(80, Math.min(140, Number(percent) || 100))
  document.documentElement.style.zoom = v === 100 ? '' : String(v / 100)
  const lab = document.querySelector('#zoom-val')
  if (lab) lab.textContent = v + '%'
  const fsEl = document.querySelector('#font-scale')
  if (fsEl && Number(fsEl.value) !== v) {
    fsEl.value = String(v)
    fsEl.style.setProperty('--fill', `${((v - 80) / 60) * 100}%`)
    const fv = document.querySelector('#font-scale-val')
    if (fv) fv.textContent = `${v}%`
  }
  return v
}

function bindZoom(ui) {
  // 读和写都对齐短剧页：zoom 与 fontScale 一起存，启动时优先 zoom、老配置回退 fontScale
  let pct = Number(ui?.zoom) || Math.round((Number(ui?.fontScale) || 1) * 100) || 100
  pct = applyZoom(pct)
  const stepTo = (next) => {
    pct = applyZoom(next)
    api.patchConfig({ ui: { zoom: pct, fontScale: pct / 100 } })
  }
  const out = document.querySelector('#btn-zoom-out')
  if (out) out.onclick = () => stepTo(pct - 10)
  const inb = document.querySelector('#btn-zoom-in')
  if (inb) inb.onclick = () => stepTo(pct + 10)
  const rst = document.querySelector('#btn-zoom-reset')
  if (rst) rst.onclick = () => stepTo(100)
}

/** 两个字体下拉：改了就生效，顺手存 config。 */
function bindFontPair(ui) {
  applyNovelFonts(ui?.novelUiFont || 'system', ui?.novelWriteFont || 'lxgw')
  const uiSel = document.querySelector('#set-ui-font')
  if (uiSel) {
    uiSel.value = ui?.novelUiFont || 'system'
    uiSel.onchange = () => {
      applyNovelFonts(uiSel.value, document.querySelector('#set-write-font')?.value || 'lxgw')
      api.patchConfig({ ui: { novelUiFont: uiSel.value } })
    }
  }
  const wrSel = document.querySelector('#set-write-font')
  if (wrSel) {
    wrSel.value = ui?.novelWriteFont || 'lxgw'
    wrSel.onchange = () => {
      applyNovelFonts(document.querySelector('#set-ui-font')?.value || 'system', wrSel.value)
      api.patchConfig({ ui: { novelWriteFont: wrSel.value } })
    }
  }
}

/** 一个开关：读 config 回填 + 改动即存。字段名就是 ui 里的键名。 */
function bindSwitch(sel, key, defaultOn = true) {
  const el = $(sel)
  if (!el) return
  // 没存过值时按 defaultOn：外观类开关默认开（启动动画、通知），
  // 行为类开关默认关（自动翻页）—— 默认替人做动作是坏事。
  el.checked = cfgCache?.ui?.[key] === undefined ? defaultOn : !!cfgCache.ui[key]
  el.onchange = () => {
    cfgCache = { ...(cfgCache || {}), ui: { ...(cfgCache?.ui || {}), [key]: el.checked } }
    // 这个开关是「行为」不是「外观」：页面上的 uiCfg 得跟着变，否则下一次
    // 自动保存还按老值走。复用已有的 settings-reset 通道重读一遍配置即可。
    if (key === 'openNextAfterDone') window.dispatchEvent(new Event('manju:settings-reset'))
    api.patchConfig({ ui: { [key]: el.checked } }).then(
      () => toast(el.checked ? '已开启' : '已关闭'),
      (e) => toast(`没存上：${e.message}`, 'error'),
    )
  }
}

/** 选一个主题色：写 config + 立刻应用到界面 + 高亮色点。 */
function pickColor(hex) {
  const c = String(hex || '').trim()
  if (!hexToRgb(c)) return
  cfgCache = { ...(cfgCache || {}), ui: { ...(cfgCache?.ui || {}), themeColor: c } }
  applyAppearance(cfgCache.ui)
  const val = $('#theme-color-val')
  if (val) val.textContent = c
  const pick = $('#theme-color-pick')
  if (pick) pick.value = c
  for (const sw of document.querySelectorAll('#swatches .sw')) {
    sw.classList.toggle('on', String(sw.dataset.color).toLowerCase() === c.toLowerCase())
  }
  api.patchConfig({ ui: { themeColor: c } }).then(
    () => toast('主题色已保存'),
    (e) => toast(`没存上：${e.message}`, 'error'),
  )
}

/** 把字号/行距写到编辑器上。值从滑杆来，不读 config，省一次往返。 */
export function applyNovelType(fontPx, lineHeight) {
  const ta = $('#ch-text')
  if (!ta) return
  if (fontPx) ta.style.fontSize = `${fontPx}px`
  if (lineHeight) ta.style.lineHeight = String(lineHeight)
}

// ------------------------------------------------------------------ 文本模型
//
// 布局与短剧模式那份一致（renderer/app.js 的 renderLlmSection）：一行「服务商」，
// 其余收进「参数与模型」折叠面板 —— 平时只看得见「哪家 · 哪个模型」。
//
// 为什么不是直接调 renderLlmSection：那个函数读的是短剧页的 state（config +
// modelLive + freeModels + providerSpecs 一堆），小说页没有那份 state。这里用
// 主进程给的 llmList() 现取现画，只搬布局和判断，不搬状态。

/** 文本通道按拼音首字母 A→Z 排（跟短剧同一个排序器）。 */
function llmProviderEntries(list) {
  const provs = {}
  for (const p of list || []) provs[p.id] = p
  return sortProviders(provs)
}

const LLM_FOLD_KEY = 'llm'

function paintLlmFold(open) {
  const box = $('.fold[data-fold="llm"]')
  if (box) box.classList.toggle('open', Boolean(open))
}

function bindLlmFold() {
  const btn = $('[data-fold-toggle="llm"]')
  if (!btn || btn.dataset.bound) return
  btn.dataset.bound = '1'
  btn.onclick = () => {
    // 折叠状态只活在这一次打开里：下次进来还是收起 —— 收起就是它的正常形态。
    paintLlmFold(!$('.fold[data-fold="llm"]')?.classList.contains('open'))
  }
}

/** 拉齐画这块面板要用的四份数据：通道清单、配置、实时模型、免费标记。 */
async function loadLlmData() {
  const [listR, cfgR, liveR, freeR] = await Promise.all([
    api.llmList().catch(() => null),
    api.getConfig().catch(() => null),
    api.liveModels().catch(() => null),
    api.freeModels().catch(() => null),
  ])
  const list = listR && listR.ok ? listR.data || [] : []
  const cfg = cfgR && cfgR.ok ? cfgR.data || {} : cfgCache || {}
  return {
    list,
    cfg,
    live: liveR && liveR.ok ? liveR.data || {} : {},
    free: freeR && freeR.ok ? freeR.data || {} : {},
  }
}

function liveIdsOf(live, providerId) {
  const e = live && live['llm:' + providerId]
  return e && e.ok && Array.isArray(e.ids) ? e.ids : []
}

/** 网关里的显示名（group/xxx 是用户在网关里建的择优通道，名字得显出来）。 */
function liveLabelOf(live, providerId, id) {
  for (const [k, e] of Object.entries(live || {})) {
    if (!k.endsWith(':' + providerId)) continue
    const l = e?.labels?.[id]
    if (l) return l
  }
  return ''
}

/** 模型下拉里的一行文字：名字 · id（带「免费」「思考开/关」的角标）。 */
function llmModelLabel(live, free, traits, providerId, id, thinkingOff) {
  const label = liveLabelOf(live, providerId, id)
  let text = label
    ? (String(id).startsWith('group/') ? `${label} · 路由组` : label)
    : id
  const f = free && free['llm:' + providerId] ? free['llm:' + providerId][id] : ''
  if (f) text += `（${f}）`
  const t = traits && traits[providerId + '|' + id]
  const think = t?.verdict === 'thinking'
    ? (t.canDisable === false ? '(思考开启)' : thinkingOff ? '(思考关闭)' : '(思考开启)')
    : ''
  return text + think
}

/**
 * 思考强度的档位表 —— 只取一次，之后走缓存。
 *
 * 表在主进程（core/reasoning.js），这里不复制一份：短剧页和小说页各写一份
 * 迟早会漂，到时候「小说里能选最高、短剧里选不了」找起来最费劲。
 */
let effortMeta = null
async function loadEffortMeta() {
  if (effortMeta) return effortMeta
  try {
    const r = unwrap(await api.reasoningEfforts())
    effortMeta = r || null
  } catch {
    effortMeta = null
  }
  return effortMeta
}

/**
 * 模型名归一化 —— 目录里的键和我们配置里的模型名写法常不一样：
 *   nvidia/llama-3.1-...   带厂商前缀
 *   glm-4.6-250615         带日期尾巴
 * 归一成小写、去前缀、去日期尾巴，好让两边对上。
 *
 * ⚠ 必须和 core/reasoning.js 的 normModelId、tools/gen-model-efforts.mjs 的 normId 一致。
 */
function normModelForCatalog(id) {
  let s = String(id || '').toLowerCase().trim()
  if (!s) return ''
  const slash = s.indexOf('/')
  if (slash > 0 && !s.slice(0, slash).includes('.')) s = s.slice(slash + 1)
  s = s.replace(/-\d{4}-\d{2}-\d{2}$/, '')
  s = s.replace(/-\d{6}$/, '')
  s = s.replace(/-\d{4}$/, '')
  return s
}

/**
 * 画「思考强度」下拉 —— 三层信息，越靠前越权威：
 *
 *   ① 实测 meta.measured[`通道|模型`]
 *      本机打请求试出来的（core/effort-probe.js 写进 config.modelTraits）。
 *   ② 目录 meta.catalog[模型]
 *      随包发的模型目录（抄自 DSH 的 pi-ai catalog）。**装了就有**，
 *      不用联网、不用花额度 —— DSH 里每个模型都能选，靠的就是这一层。
 *   ③ 通道出厂表 meta.support[providerId]
 *   ④ 只有 default
 *
 * 当前值不在支持范围时回落 default，但不写盘 —— 切个供应商就悄悄改配置
 * 是最不该有的副作用。
 */
async function paintEffortSelect(box, providerId, current, model) {
  if (!box) return
  const meta = await loadEffortMeta()
  const all = meta?.efforts || [{ id: 'default', label: '默认（跟随模型）' }]
  const key = providerId && model ? `${providerId}|${model}` : ''
  const measured = key ? meta?.measured?.[key] : null
  const cat = model ? (meta?.catalog?.[model] || meta?.catalog?.[normModelForCatalog(model)]) : null
  const allow = measured || cat || meta?.support?.[providerId] || ['default']
  const list = all.filter((e) => allow.includes(e.id))
  box.innerHTML = ''
  for (const e of list) {
    const o = document.createElement('option')
    o.value = e.id
    // 实测过的标「实测」；目录来的不标（那是出厂知识，不是这台机器验过的）
    o.textContent = measured ? `${e.label} · 实测` : e.label
    box.appendChild(o)
  }
  const want = String(current || 'default')
  box.value = list.some((e) => e.id === want) ? want : 'default'
  // 只有一档时置灰：点了也没得选，留着更像坏掉的控件
  box.disabled = list.length <= 1
  const btn = $('#btn-probe-llm-effort')
  if (btn) {
    btn.disabled = !model
    const names = list.filter((e) => e.id !== 'default').map((e) => e.label).join(' / ')
    if (measured) {
      btn.title = `已实测：这个模型认 ${names || '只有默认'}。点一下重新测。`
    } else if (cat) {
      btn.title = `档位来自模型目录（${names || '只有默认'}）。点一下在本机实测一遍，确认这条通道没被阉割。`
    } else {
      btn.title = '这个模型不在目录里，实测一下它到底认哪几档（每档一次请求，只花几个 token）'
    }
  }
}

/* 旧的 llmThinkingOffSupported 已删：档位表统一在 core/reasoning.js，
 * 由主进程 llm:reasoningEfforts 吐出来，两个渲染进程共用一个来源。 */
/**
 * 「实测」按钮：让主进程真发请求，问这个模型到底认哪几档。
 *
 * 为什么要按钮而不是自动测：一档一次请求，六档就是六次。自动跑会在
 * 用户完全不知情的情况下花掉额度；按钮是显式动作，点一下才花。
 *
 * 测完重新拉一次 meta（主进程把结果写进 config.modelTraits 后，
 * llm:reasoningEfforts 吐的 measured 就变了），当场重画下拉。
 */
async function probeNovelEfforts() {
  const btn = $('#btn-probe-llm-effort')
  const out = $('#llm-status')
  const providerId = $('#set-llm-active')?.value || ''
  const model = $('#set-llm-model-select')?.value || ''
  if (!providerId || !model) {
    if (out) out.textContent = '还没选模型，先选一个再测'
    return
  }
  const old = btn ? btn.textContent : ''
  if (btn) { btn.disabled = true; btn.textContent = '测…' }
  if (out) out.textContent = `正在问「${model}」认哪几档（每档一次请求，最多 6 次）……`
  try {
    const r = await api.probeEfforts(providerId, model)
    const d = r?.data ?? {}
    const results = Array.isArray(d.results) ? d.results : []
    const ok = results.filter((x) => x.verdict === 'ok')
    const bad = results.filter((x) => x.verdict === 'rejected')
    const unk = results.filter((x) => x.verdict === 'unknown')
    const parts = []
    if (ok.length) parts.push(`认：${ok.map((x) => x.effort).join(' / ')}`)
    if (bad.length) parts.push(`不认：${bad.map((x) => x.effort).join(' / ')}`)
    if (unk.length) parts.push(`没测出来：${unk.map((x) => x.effort).join(' / ')}`)
    if (out) out.textContent = parts.length
      ? `${model} · ${parts.join('　')}`
      : `${model} · 没拿到结果（这家可能不支持逐档探测）`
    // 清缓存再拉，否则读到的是旧的 support 表
    effortMeta = null
    const meta = await loadEffortMeta()
    if (meta) effortMeta = meta
    const conf = cfgCache?.llm?.providers?.[providerId] || {}
    const effortSel = $('#set-llm-effort')
    if (effortSel) {
      await paintEffortSelect(effortSel, providerId, conf.reasoningEffort || 'default', model)
    }
  } catch (e) {
    if (out) out.textContent = `实测失败：${e.message}`
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old || '实测' }
  }
}

async function paintLlm() {
  const sel = $('#set-llm-active')
  if (!sel) return
  bindLlmFold()

  const { list, cfg, live, free } = await loadLlmData()
  cfgCache = cfg
  const traits = cfg?.modelTraits || {}
  const provs = cfg?.llm?.providers || {}
  const activeId = cfg?.llm?.active || list.find((p) => p.active)?.id || list[0]?.id || ''

  // ---- 服务商下拉
  sel.innerHTML = ''
  const entries = llmProviderEntries(list)
  for (const [id, p] of entries) {
    const o = document.createElement('option')
    o.value = id
    const init = initialOf(p.label || id)
    const group = init === '★' ? '本机' : init === '#' ? '其他' : init
    o.textContent = `${group} · ${p.label || id}${p.hasKey || p.needsKey === false ? '' : '（未配置）'}`
    sel.appendChild(o)
  }
  if (!entries.length) {
    const o = document.createElement('option')
    o.value = ''
    o.textContent = '（没读到通道）'
    sel.appendChild(o)
  }
  sel.value = activeId
  sel.onchange = async () => {
    const id = sel.value
    if (!id) return
    try {
      const r = unwrap(await api.patchConfig({ llm: { active: id } }))
      cfgCache = r
      await paintLlm()
      toast('换成这家了')
    } catch (e) {
      toast(`没切过去：${e.message}`, 'error')
    }
  }

  const p = list.find((x) => x.id === activeId) || { id: activeId, label: activeId }
  const conf = provs[activeId] || {}

  // ---- 参数折叠体
  // 收起时这一行就是全部信息：只写模型名看不出走的是哪家，而同一个模型
  // 在两家通道上的行为经常不一样，所以写「供应商 · 模型」。
  const sum = $('#fold-sum-llm')
  if (sum) sum.textContent = p.model ? `${p.label || activeId} · ${p.model}` : '未选模型'

  const note = $('#llm-provider-note')
  if (note) {
    note.innerHTML = ''
    if (p.note) note.appendChild(document.createTextNode(p.note))
    if (p.docs) {
      if (p.note) note.appendChild(document.createElement('br'))
      const a = document.createElement('a')
      a.href = '#'
      a.textContent = '获取 API Key →'
      a.onclick = (e) => { e.preventDefault(); api.openExternal(p.docs) }
      note.appendChild(a)
    }
  }

  // ---- Key：本地模型 / 账号型通道整行藏掉，别留一个填不进去的框
  const keyRow = $('#set-llm-key-row')
  const keyEl = $('#set-llm-key')
  const needsKey = p.needsKey !== false
  if (keyRow) keyRow.hidden = !needsKey
  if (keyEl) {
    // 不回显：主进程只给 maskedKey。留空 = 不改。
    keyEl.value = ''
    keyEl.placeholder = needsKey
      ? (p.hasKey ? `已填（${p.maskedKey || '••••'}）· 留空表示不改 · 一行一个可填多个` : 'sk-...（一行一个可填多个）')
      : '这家不用 Key'
    keyEl.disabled = !needsKey
    keyEl.onchange = () => saveLlmField('apiKey', keyEl.value.trim())
  }

  const base = $('#set-llm-base')
  if (base) {
    base.value = conf.baseUrl || p.baseUrl || ''
    base.onchange = () => saveLlmField('baseUrl', base.value.trim())
  }

  // ---- 模型下拉：实时清单说了算，探不到才退回内置/配置
  const msel = $('#set-llm-model-select')
  if (msel) {
    msel.innerHTML = ''
    const liveIds = liveIdsOf(live, activeId)
    novelLiveCache = live || {}
    const built = await api.builtinModels('llm', activeId).catch(() => null)
    const builtIds = built && built.ok && Array.isArray(built.data) ? built.data : []
    novelBuiltinCache = { ...novelBuiltinCache, ['llm:' + activeId]: builtIds }
    let ids = liveIds.length ? [...liveIds] : [...new Set([...(p.models || []), ...builtIds].filter(Boolean))]
    // 「模型管理」里取消勾选的模型不进下拉（没写过 modelsPicked = 全选），
    // 手加的模型补进来；当前选中的值永远留住。和短剧页 mergeModelSources 同一套规则。
    const picked = pickedOf(cfg, 'llm', activeId)
    if (picked) {
      const keep = new Set([...picked, p.model].filter(Boolean))
      ids = ids.filter((m) => keep.has(m))
      for (const m of picked) if (m && !ids.includes(m)) ids.push(m)
    }
    if (p.model && !ids.includes(p.model)) ids = [...ids, p.model]
    // 档位优先：选了 low/medium/high/max 就是明确要它想，老开关留着 true 也不能标成关闭
  const effortNow = String(conf.reasoningEffort || '')
  const thinkingOff = effortNow ? effortNow === 'none' : Boolean(conf.thinkingOff)
    if (ids.length) {
      for (const m of ids) {
        const o = document.createElement('option')
        o.value = m
        o.textContent = llmModelLabel(live, free, traits, activeId, m, thinkingOff)
        if (m === p.model) o.selected = true
        msel.appendChild(o)
      }
    } else {
      const o = document.createElement('option')
      o.value = p.model || ''
      o.textContent = p.model || '（这家没列模型）'
      msel.appendChild(o)
    }
    msel.onchange = () => saveLlmField('model', msel.value)
    // 原生 select 是数据源，浮层只是它的视图：这里重填完 options 要让它重读一次。
    // （MutationObserver 也能兜住，但那个是异步的，切分类时按钮文字会闪一下旧的。）
    syncModelPickers()
  }

  // ---- 思考强度：档位表从主进程取，这里只画。
  //      跟短剧页同一个来源（core/reasoning.js），不会两边漂。
  const effortSel = $('#set-llm-effort')
  if (effortSel) {
    await paintEffortSelect(effortSel, activeId, conf.reasoningEffort || (conf.thinkingOff ? 'none' : 'default'), conf.model)
    effortSel.onchange = async () => {
      const v = effortSel.value || 'default'
      // 老开关跟着写一份：账号型通道那条路还在读 thinkingOff
      await saveLlmField('reasoningEffort', v)
      await saveLlmField('thinkingOff', v === 'none')
    }
  }

  // ---- Ollama 启停：只在选中它时出现
  const ollamaRow = $('#set-ollama-row')
  if (ollamaRow) ollamaRow.style.display = activeId === 'ollama' ? '' : 'none'
  if (activeId === 'ollama') refreshNovelOllama().catch(() => {})

  bindLlmButtons(activeId)
}

/** 改一个字段就存一次 —— 没有「保存这一家」按钮，跟短剧模式一致。 */
async function saveLlmField(field, value) {
  const id = $('#set-llm-active')?.value
  if (!id) return
  const st = $('#llm-status')
  if (st) st.textContent = '保存中…'
  try {
    const r = unwrap(await api.patchConfig({ llm: { providers: { [id]: { [field]: value } } } }))
    cfgCache = r
    if (st) st.textContent = '存好了'
    // Key 存完要把占位符换成「已填」—— 不然看着像没存上
    if (field === 'apiKey') await paintLlm()
  } catch (e) {
    if (st) st.textContent = `没存上：${e.message}`
    toast(`没存上：${e.message}`, 'error')
  }
}

function bindLlmButtons(activeId) {
  const test = $('#btn-test-llm')
  const probeBtn = $('#btn-probe-llm-effort')
  if (probeBtn && !probeBtn.dataset.bound) {
    probeBtn.dataset.bound = '1'
    probeBtn.onclick = () => probeNovelEfforts()
  }
  // 「模型管理」：和短剧页那 5 个 data-mp-manage 按钮同一套面板（model-picker.js），
  // 老板在小说页也挑模型、手加模型。
  const mgr = $('#btn-manage-novel-llm-models')
  if (mgr && !mgr.dataset.bound) {
    mgr.dataset.bound = '1'
    mgr.onclick = () => {
      const pid = $('#set-llm-active')?.value || activeId || ''
      if (!pid) return toast('先挑一家供应商', 'warn')
      void openModelManager('llm', pid)
    }
  }

  if (test && !test.dataset.bound) {
    test.dataset.bound = '1'
    test.onclick = async () => {
      const out = $('#llm-status')
      test.disabled = true
      test.textContent = '测试中…'
      if (out) out.textContent = '正在发一次最小请求（会花极少量 token）……'
      try {
        const r = await api.testLlm()
        const d = r?.data ?? {}
        if (!r || !r.ok) {
          if (out) out.textContent = `失败：${r?.error || '没返回原因'}`
        } else {
          const secs = `${(Number(d.latencyMs ?? 0) / 1000).toFixed(1)}s`
          const head = `${d.status ?? 0} ${d.note ?? ''}`.trim()
          if (out) {
            out.textContent = d.ok
              ? `${head} · ${secs} · 回：${d.reply || '（空）'}`
              : `${head} · ${secs} · ${d.error || d.raw || ''}`
          }
        }
      } catch (e) {
        if (out) out.textContent = `失败：${e.message}`
      } finally {
        test.disabled = false
        test.textContent = '测试连接'
      }
    }
  }

  const refresh = $('#btn-refresh-llm-models')
  if (refresh && !refresh.dataset.bound) {
    refresh.dataset.bound = '1'
    refresh.onclick = async () => {
      const id = $('#set-llm-active')?.value
      if (!id) return
      const out = $('#llm-status')
      refresh.disabled = true
      refresh.textContent = '拉取中…'
      if (out) out.textContent = '正在问这家有哪些模型…'
      try {
        const r = await api.fetchModels('llm', id)
        const n = r?.ok && r.data?.ok ? (r.data.models || []).length : 0
        if (out) out.textContent = n ? `拉到 ${n} 个模型` : `没拉到：${r?.data?.reason || r?.error || '这家不给公开清单'}`
        if (n) {
          // 主进程已经把这份结果落进 config.modelLive 了，重画就能看到
          await paintLlm()
        }
      } catch (e) {
        if (out) out.textContent = `拉取失败：${e.message}`
      } finally {
        refresh.disabled = false
        refresh.textContent = '刷新模型清单'
      }
    }
  }

  const start = $('#btn-set-ollama-start')
  if (start && !start.dataset.bound) {
    start.dataset.bound = '1'
    start.onclick = async () => {
      start.disabled = true
      start.textContent = '启动中…'
      const st = $('#set-ollama-status')
      if (st) st.textContent = '正在拉起来，一般 3-10 秒……'
      const r = await api.ollamaStart().catch((e) => ({ ok: false, error: e.message }))
      start.disabled = false
      start.textContent = '启动 Ollama'
      if (!r?.ok) {
        if (st) st.textContent = `失败：${r?.error || '未知原因'}`
        return
      }
      await refreshNovelOllama(true)
    }
  }
  const stop = $('#btn-set-ollama-stop')
  if (stop && !stop.dataset.bound) {
    stop.dataset.bound = '1'
    stop.onclick = async () => {
      const st = $('#set-ollama-status')
      if (st) st.textContent = '正在停……'
      const r = await api.ollamaStop().catch((e) => ({ ok: false, error: e.message }))
      if (!r?.ok && st) st.textContent = `失败：${r?.error || '未知原因'}`
      await refreshNovelOllama(true)
    }
  }

  const add = $('#btn-add-llm-provider')
  if (add && !add.dataset.bound) {
    add.dataset.bound = '1'
    add.onclick = () => openNovelProviderModal()
  }
}

let novelOllamaAt = 0
async function refreshNovelOllama(force = false) {
  if (!force && Date.now() - novelOllamaAt < 4000) return null
  novelOllamaAt = Date.now()
  const r = await api.ollamaStatus().catch(() => null)
  const st = $('#set-ollama-status')
  if (!r || !r.ok || !st) return null
  const d = r.data || {}
  const models = d.models || []
  st.textContent = d.online
    ? `Ollama 在线 · ${models.length} 个模型${models.length ? `（${models.slice(0, 3).join('、')}${models.length > 3 ? '…' : ''}）` : ''}`
    : '没在运行 —— 点「启动 Ollama」，约 3-10 秒'
  return d
}

/* ── 「＋ 添加供应商」：小说页自己一份弹层 ────────────────────────
   不复用短剧那个 #modal-provider：它在 index.html 里，小说页没有这份 DOM。
   字段与保存逻辑照抄短剧（provider:add 是同一个通道），少掉「高级」那几栏 ——
   那几栏是异步视频任务才用得上，文本通道填了也是空着。

   channel 参数化（2026-12-03）：检索模型那一页也用这个弹层，只有三处不同 ——
   协议表取哪一套、自动拉清单按哪类筛、加完写哪个「当前在用」字段。
   那三处都由后端返回的 activeBlock/activeKey 决定，这里不猜。 */

async function openNovelProviderModal(channel = 'llm') {
  const box = $('#modal-llm-provider')
  if (!box) return
  const specs = await api.providerSpecs().catch(() => null)
  const spec = (specs && specs.ok ? specs.data || [] : []).find((s) => s.channel === channel)
  const protoSel = $('#npp-protocol')
  if (protoSel) {
    protoSel.innerHTML = ''
    for (const pr of spec?.protocols || []) {
      const o = document.createElement('option')
      o.value = pr.id
      o.textContent = pr.label || pr.id
      protoSel.appendChild(o)
    }
    if (spec?.protocols?.length) protoSel.value = spec.protocols[0].id
  }
  // 标题跟着通道走，否则在检索页点开写着「添加文本模型」会让人以为点错了
  const title = $('#npp-title')
  if (title) title.textContent = channel === 'retrieval' ? '添加检索服务' : '添加文本模型'
  for (const id of ['#npp-label', '#npp-base', '#npp-key', '#npp-models']) {
    const n = $(id)
    if (n) n.value = ''
  }
  const st = $('#npp-status')
  if (st) st.textContent = ''
  box.classList.add('show')

  const close = () => box.classList.remove('show')
  $('#npp-cancel').onclick = close
  $('#npp-fetch').onclick = async () => {
    const baseUrl = String($('#npp-base')?.value || '').trim()
    if (!baseUrl) return toast('先填 API 地址，才知道去哪儿拉清单', 'warn')
    const b = $('#npp-fetch')
    b.disabled = true
    if (st) st.textContent = '正在拉模型清单…'
    try {
      const r = await api.draftModels(spec?.modelKind || channel, { baseUrl, apiKey: String($('#npp-key')?.value || '').trim() })
      const d = r?.ok ? r.data || {} : {}
      if (d.ok && d.models?.length) {
        $('#npp-models').value = d.models.join('\n')
        if (st) st.textContent = `拉到 ${d.models.length} 个模型`
      } else if (st) {
        st.textContent = `没拉到：${d.reason || r?.error || '这家不给公开清单'} —— 手动把模型 id 贴进去也一样能用`
      }
    } catch (e) {
      if (st) st.textContent = `拉取失败：${e.message}`
    } finally {
      b.disabled = false
    }
  }
  $('#npp-save').onclick = async () => {
    const btn = $('#npp-save')
    btn.disabled = true
    try {
      const r = await api.addProvider({
        channel,
        label: String($('#npp-label')?.value || '').trim(),
        baseUrl: String($('#npp-base')?.value || '').trim(),
        apiKey: String($('#npp-key')?.value || '').trim(),
        protocol: String($('#npp-protocol')?.value || ''),
        models: String($('#npp-models')?.value || ''),
      })
      if (!r || !r.ok) throw new Error(r?.error || '保存失败')
      const made = r.data || {}
      if (made.id) {
        if (channel === 'retrieval') {
          unwrap(await api.retrievalUse(made.id))
        } else {
          unwrap(await api.patchConfig({ llm: { active: made.id } }))
        }
      }
      close()
      toast('加好了，已经切到这家')
      if (channel === 'retrieval') await renderRetrievalCat()
      else await paintLlm()
    } catch (e) {
      if (st) st.textContent = `没存上：${e.message}`
    } finally {
      btn.disabled = false
    }
  }
}

// ------------------------------------------------------------------ 总览 / 账号渠道
//
// 2026-12-03 用户要求：短剧那边「总览」和「账号型免费渠道」两块也搬进小说模式，
// 并放在「文本模型」这一页里 —— 写小说只用文本通道，所以总览只列文本这一路；
// 账号那几家能聊天的，正好是写正文时能顶上的免费额度。
//
// 两块都默认收起：展开账号那块要挨家去问额度（七家、每家还带子账号），
// 一开抽屉就全跑一遍纯属浪费。收起时右边那行摘要把规模说清楚就够了。

// voicein 默认展开（2026-12-25）：新加的语音输入设置，收着的话没人发现
const TEXT_FOLD_OPEN = { overview: false, acct: false, voicein: true }

function paintTextFold(kind, open) {
  const box = $(`.fold[data-fold="${kind}"]`)
  if (box) box.classList.toggle('open', Boolean(open))
}

function bindTextFolds() {
  for (const btn of document.querySelectorAll('[data-fold-toggle="overview"], [data-fold-toggle="acct"]')) {
    if (btn.dataset.bound) continue
    btn.dataset.bound = '1'
    btn.onclick = () => {
      const kind = btn.dataset.foldToggle
      TEXT_FOLD_OPEN[kind] = !TEXT_FOLD_OPEN[kind]
      paintTextFold(kind, TEXT_FOLD_OPEN[kind])
      // 懒加载：总览便宜（一次 IPC），账号那块要挨家问，点开才去
      if (kind === 'overview' && TEXT_FOLD_OPEN.overview) renderOverviewCat().catch(() => {})
      if (kind === 'acct' && TEXT_FOLD_OPEN.acct) renderAccountCat().catch(() => {})
    }
  }
}

/**
 * 进「文本模型」这一页时把两块折叠摆回原状。
 * 收着的只留摘要（摘要要真数据，所以还是得问一次；但只问摘要，不画整块）。
 * 展开的才去画整块。
 */
function paintTextCat() {
  for (const kind of ['overview', 'acct', 'voicein']) paintTextFold(kind, TEXT_FOLD_OPEN[kind])
  // 两块收起时也照画：摘要行（「文本 N 家」/「N 家 · N 家能聊天」）就是靠它填的。
  // fold-body 收起时是 display:none，画了不占地方，也不会闪。
  renderOverviewCat().catch(() => {})
  renderAccountCat().catch(() => {})
  // 语音输入（2026-12-25）：本地 whisper 装没装是环境事实，每次进「文本模型」都重查
  void paintAsrCat()
}

/**
 * 语音输入设置（2026-12-25）：转写完自动发送 + 云端转写通道 + 本地环境状态。
 * 和短剧设置页同一份 config.asr；本地能否使用取决于机器环境，不缓存。
 */
let asrBound = false
async function paintAsrCat() {
  const auto = $('#set-asr-autosend')
  if (!auto) return
  if (!asrBound) {
    asrBound = true
    auto.onchange = () => { api.patchConfig({ asr: { autoSend: Boolean(auto.checked) } }).catch(() => {}) }
    const skipBox = $('#set-asr-skippreview')
    if (skipBox) {
      skipBox.onchange = () => { api.patchConfig({ asr: { skipPreview: Boolean(skipBox.checked) } }).catch(() => {}) }
    }
    for (const [id, key] of [['set-asr-cloud-base', 'baseUrl'], ['set-asr-cloud-key', 'apiKey'], ['set-asr-cloud-model', 'model']]) {
      const input = $(`#${id}`)
      if (!input) continue
      input.onchange = () => {
        api.patchConfig({ asr: { cloud: { [key]: String(input.value || '').trim() } } })
          .then(() => paintAsrCat())
          .catch(() => {})
      }
    }
    $('#btn-set-asr-refresh')?.addEventListener('click', () => { void paintAsrCat() })
  }
  let cfg = {}
  try { cfg = unwrap(await api.getConfig()) || {} } catch { cfg = cfgCache || {} }
  const asrCfg = cfg.asr || {}
  auto.checked = asrCfg.autoSend === true
  const skipBox = $('#set-asr-skippreview')
  if (skipBox) skipBox.checked = asrCfg.skipPreview === true
  const cloud = asrCfg.cloud || {}
  const put = (id, v) => { const input = $(`#${id}`); if (input) input.value = String(v || '') }
  put('set-asr-cloud-base', cloud.baseUrl)
  put('set-asr-cloud-key', cloud.apiKey)
  put('set-asr-cloud-model', cloud.model)
  const box = $('#set-asr-status')
  if (!box) return
  box.textContent = '正在检查语音环境…'
  try {
    const d = unwrap(await api.voiceStatus()) || {}
    const local = d.local || {}
    const cl = d.cloud || {}
    const localText = local.ok
      ? '本地转写：可用（faster-whisper，CPU）'
      : `本地转写：不可用（${(local.modelMissing || []).length ? `模型目录缺 ${local.modelMissing.join('、')}` : (local.pythonError ? `python：${String(local.pythonError).slice(0, 80)}` : '没找到 python / 模型目录')}）`
    box.textContent = `${localText}\n${cl.ok ? `云端转写：已配置（${cl.model}）` : '云端转写：没配 Key（本地不可用时转不了文字）'}`
    auto.checked = Boolean(d.autoSend)
    if (skipBox) skipBox.checked = Boolean(d.skipPreview)
    const sum = $('#fold-sum-voicein')
    if (sum) {
      sum.textContent = [local.ok ? '本地转写' : (cl.ok ? '云端转写' : '未配置'), d.autoSend ? '转完自动发' : '', d.skipPreview ? '录完直发' : '']
        .filter(Boolean).join(' · ')
    }
  } catch (e) {
    box.textContent = `语音环境读不到：${String(e?.message || e).slice(0, 120)}`
  }
}

let overviewLoading = false

/** 总览：小说模式只列「文本」这一类 —— 生图/视频/语音在这页用不上，列出来只会误导。 */
async function renderOverviewCat() {
  const grid = $('#caps-grid')
  if (!grid || overviewLoading) return
  overviewLoading = true
  const sum = $('#fold-sum-overview')
  try {
    const r = await api.capsGroup()
    if (!r || !r.ok || !r.data) throw new Error(r?.error || '读不到通道清单')
    const arr = r.data.text || []
    grid.innerHTML = ''

    const card = el('div', 'cap-card')
    const head = el('div', 'cap-card-head')
    head.appendChild(el('span', 'cap-card-title', '文本'))
    head.appendChild(el('span', 'cap-card-count', `${arr.length} 家`))
    card.appendChild(head)

    const chips = el('div', 'cap-chips')
    // 跟短剧同一套顺序（本机在前，其余拼音 A→Z），两边找同一个人不用换记忆
    for (const x of sortLabelsBy(arr, (v) => v.label)) {
      const cls = 'cap-chip' + (x.active ? ' active' : '') + (x.ready && !x.offline ? ' ok' : '')
      const chip = el('button', cls, x.label)
      chip.type = 'button'
      chip.title = `${x.label}${x.model ? ' · ' + x.model : ''}${x.active ? '（当前选中）' : ''}`
      chip.onclick = async () => {
        try {
          cfgCache = unwrap(await api.patchConfig({ llm: { active: x.providerId } }))
          await paintLlm()
          await renderOverviewCat()
          toast(`已切到 ${x.label}`)
        } catch (e) {
          toast(`没切过去：${e.message}`, 'error')
        }
      }
      chips.appendChild(chip)
    }
    card.appendChild(chips)
    grid.appendChild(card)

    if (sum) sum.textContent = `文本 ${arr.length} 家`
  } catch (e) {
    if (sum) sum.textContent = `读不到：${friendly(e)}`
  } finally {
    overviewLoading = false
  }
}

/** 哪几家能在本软件里直接登录加号（每行一个「+ 添加账号」） */
const ACCOUNT_CAN_ADD = new Set(['loomy', 'raccoon', 'trae', 'minimax'])
/** 已实现的登录流程；没登记的走说明弹窗 */
const ACCOUNT_LOGIN = {
  trae: () => addTraeAccount(),
  raccoon: () => addRaccoonAccount(),
  minimax: () => addMinimaxAccount(),
  loomy: () => addLoomyAccount(),
}

async function addAccountFor(id, label) {
  const fn = ACCOUNT_LOGIN[id]
  if (fn) return fn()
  return explainAddAccount(label)
}

let acctLoading = false

/**
 * 账号型免费渠道：复用本机已登录的账号（四家都在本软件里登录）。
 * 「能聊天」和「只能查额度」必须分开说，否则会以为 TRAE 也能直接拿来写正文。
 *
 * 跟短剧那版的差别只有一处：末尾不再追挂 WorkBuddy / 豆包 / 可灵 / 即梦
 * 四块媒体号 —— 那四家出图出视频，小说模式一个都用不上。
 */
async function renderAccountCat() {
  const list = $('#acct-list')
  if (!list || acctLoading) return
  acctLoading = true
  const btn = $('#btn-refresh-acct')
  const hint = $('#acct-status')
  if (btn) btn.disabled = true
  if (hint) hint.textContent = '正在问各家……'
  try {
    const r = await api.accountsList()
    if (!r.ok) throw new Error(r.error)
    list.innerHTML = ''
    // 读登录态本身失败（比如 python 缺 PyYAML）时先把原因摆出来，
    // 否则每行都写「还没登录」，人会去反复登录一个根本没坏的东西。
    const credErr = (r.data || [])[0]?.error || ''
    if (credErr) {
      const warn = el('div', 'quota-row')
      warn.appendChild(el('span', 'quota-value bad', `读不到登录态：${credErr}`))
      list.appendChild(warn)
    }
    for (const c of (r.data || [])) {
      const row = el('div', 'quota-row')

      const name = el('span', 'quota-name', c.label)
      name.title = c.note || ''
      row.appendChild(name)

      const tag = el('span', 'quota-tier' + (c.canChat ? ' a' : ''), c.canChat ? '能聊天' : (c.canQuota ? '只能查额度' : '不可用'))
      row.appendChild(tag)

      let val
      if (!c.accountCount && !c.supported) {
        val = el('span', 'quota-value bad', c.canQuota ? '还没登录（点「添加账号」登录）' : (c.note || '做不到'))
      } else if (!c.accountCount) {
        val = el('span', 'quota-value bad', c.error ? '读不到登录态（见上面的原因）' : '还没登录（点「添加账号」登录）')
      } else {
        val = el('span', 'quota-value', `${c.accountCount} 个账号 · 查额中…`)
      }
      row.appendChild(val)

      // 有账号的，异步补真实额度（多账号时逐个显示）
      if (c.accountCount && c.canQuota) {
        api.accountQuota(c.id).then((res) => {
          if (res.ok && res.data?.ok) {
            const q = res.data
            const parts = []
            if (q.summary) parts.push(q.summary)
            if (q.checkin?.claimable) parts.push(`可签到 +${q.checkin.credits}`)
            val.className = 'quota-value ok'
            val.textContent = parts.join(' · ') || `${c.accountCount} 个账号`
          } else {
            val.className = 'quota-value bad'
            val.textContent = (res.ok ? res.data?.error : res.error) || '查不到'
          }
        }).catch(() => { val.className = 'quota-value bad'; val.textContent = '查不到' })
      } else if (c.accountCount && !c.canQuota) {
        val.className = 'quota-value bad'
        val.textContent = `${c.accountCount} 个账号 · ${c.note || '做不到'}`
      }

      // 多账号：每个号一行，冷却中的给「恢复」，能删的给「删除」
      if (c.accounts?.length > 1) {
        const sub = el('div', 'acct-subs')
        // 余额与手选状态异步补 —— 这两样都要现查，不能拖慢整行渲染
        const balCells = new Map()
        const pinnedRef = { v: '' }
        const paintPick = () => {
          for (const [ref, cell] of balCells) {
            const isPin = ref === pinnedRef.v
            cell.btn.dataset.pinned = isPin ? '1' : ''
            cell.btn.classList.toggle('acc-pin-on', isPin)
            cell.btn.textContent = isPin ? '已锁定' : '就用这个'
          }
        }
        api.accountImageList(c.id).then((res) => {
          if (!res?.ok) return
          for (const a of res.data || []) {
            const cell = balCells.get(a.ref)
            if (!cell) continue
            const hasBal = a.balance !== null && a.balance !== undefined
            cell.bal.textContent = hasBal
              ? `${a.balance} ${a.unit || '积分'}`
              : (a.balanceError ? '余额查不到' : '余额未知')
            cell.bal.title = a.balanceError || ''
            cell.bal.className = 'acct-bal'
              + (hasBal && Number(a.balance) === 0 ? ' zero' : '')
              + (hasBal && Number(a.balance) > 0 ? ' good' : '')
            if (a.pinned) pinnedRef.v = a.ref
          }
          paintPick()
        }).catch(() => {})
        api.accountPinned(c.id).then((res) => {
          if (res?.ok) { pinnedRef.v = res.data || ''; paintPick() }
        }).catch(() => {})

        for (const a of c.accounts) {
          const line = el('div', 'acct-sub')
          line.appendChild(el('span', 'acct-dot' + (a.cooling ? ' cool' : ' ok'), '●'))
          line.appendChild(el('span', 'acct-nick', a.nickname))

          const bal = el('span', 'acct-bal', '…')
          line.appendChild(bal)
          const pinBtn = el('button', 'acc-pin', '就用这个')
          pinBtn.type = 'button'
          pinBtn.title = '写正文时固定用这个账号（它冷却时会自动让位给别的号）'
          pinBtn.onclick = async () => {
            const next = pinnedRef.v === a.ref ? '' : a.ref
            const rr = await api.accountPin(c.id, next)
            if (!rr?.ok) return toast(rr?.error || '设置失败', 'error')
            pinnedRef.v = rr.data || ''
            paintPick()
            toast(next ? `固定用「${a.nickname}」` : '已改回自动挑账号')
          }
          line.appendChild(pinBtn)
          balCells.set(a.ref, { bal, btn: pinBtn })

          if (a.cooling) {
            const mins = Math.max(1, Math.round((a.cooling.until - Date.now()) / 60000))
            line.appendChild(el('span', 'acct-cool', `冷却中 ${mins} 分`))
            const fix = el('button', 'acct-fix', '恢复')
            fix.type = 'button'
            fix.title = a.cooling.reason || ''
            fix.onclick = async () => {
              const rr = await api.accountClearCooldown(a.ref)
              if (rr.ok) { toast(`${a.nickname} 已恢复`); renderAccountCat() }
            }
            line.appendChild(fix)
          } else {
            line.appendChild(el('span', 'acct-ok', '可用'))
          }

          // 删除这个账号（只动本机登录态，不注销对方账号）
          const del = el('button', 'acct-fix', '删除')
          del.type = 'button'
          del.onclick = async () => {
            // 小说这边的 askConfirm 只认 body，没有 desc/danger 两个键
            const yes = await askConfirm({
              title: `删掉「${a.nickname}」？`,
              body: '只是从本软件的登录态里移除，不会注销对方的账号。删了想再用需要重新登录。',
              okText: '删除',
            })
            if (!yes) return
            const rr = await api.accountDeleteCredential(a.ref)
            if (!rr.ok) return toast(rr.error, 'error')
            toast('已删除')
            renderAccountCat()
          }
          line.appendChild(del)
          sub.appendChild(line)
        }
        row.appendChild(sub)
      }

      if (c.accounts?.length) row.title = c.accounts.map((a) => a.nickname).join(' / ')

      // 每家一个「+ 添加账号」：能登录的直接走流程，还没接的给说明
      if (ACCOUNT_CAN_ADD.has(c.id)) {
        const acts = el('div', 'acct-acts')
        const add = el('button', 'acct-fix', '+ 添加账号')
        add.type = 'button'
        add.onclick = () => addAccountFor(c.id, c.label)
        acts.appendChild(add)
        row.appendChild(acts)
      }
      list.appendChild(row)
    }
    if (hint) hint.textContent = `${(r.data || []).length} 家 · 读的是本机登录态`
    const chatty = (r.data || []).filter((c) => c.canChat && c.accountCount).length
    const sum = $('#fold-sum-acct')
    if (sum) sum.textContent = `${(r.data || []).length} 家 · ${chatty} 家能聊天`
  } catch (e) {
    if (hint) hint.textContent = `失败：${friendly(e)}`
  } finally {
    acctLoading = false
    if (btn) btn.disabled = false
  }
}

/* ------------------------------ 四家账号的登录弹窗 ------------------------------ */
//
// 结构统一：开弹窗 → 轮询 → 成功/取消都走 done()，done() 里重画这一块。
// 四家的差别只在「怎么让人把码扫了」：Raccoon 是 SVG 二维码，Loomy 是图片二维码，
// MiniMax 是设备码 + 授权页，TRAE 是浏览器里登录后回跳本机端口。

async function addRaccoonAccount() {
  const r = await api.raccoonBeginLogin()
  if (!r.ok) return toast(r.error, 'error')
  const { state, svg, qrText } = r.data
  const box = el('div', 'modal show over-drawer')
  const inner = el('div', 'modal-box ask-box')
  inner.appendChild(el('h4', 'form-h', '登录 Raccoon'))
  inner.appendChild(el('p', 'hint-sm', '用手机扫码登录。扫完这里会自动继续。'))
  const qrBox = el('div', 'qr-img')
  // 2026-12-05 审计：原来是 `qrBox.innerHTML = svg`，SVG 里的 <script>/onload 会执行。
  // 走 data: URI 的 <img>，浏览器按图片解码，脚本不执行（详见 esc.js svgAsImg）。
  qrBox.innerHTML = svgAsImg(svg, qrText || '登录二维码')
  qrBox.style.cssText = 'width:220px;height:220px;display:block;margin:8px auto'
  qrBox.title = qrText || ''
  inner.appendChild(qrBox)
  const status = el('p', 'hint-sm', '等待扫码…')
  inner.appendChild(status)
  const acts = el('div', 'row')
  const cancel = el('button', 'btn ghost', '取消')
  cancel.type = 'button'
  acts.appendChild(cancel)
  inner.appendChild(acts)
  box.appendChild(inner)
  document.body.appendChild(box)

  let alive = true
  const done = (msg) => {
    alive = false
    box.remove()
    if (msg) toast(msg)
    renderAccountCat()
  }
  cancel.onclick = () => { api.raccoonForgetLogin(state); done('') }

  const tick = async () => {
    if (!alive) return
    try {
      const p = await api.raccoonPollLogin(state)
      if (!p.ok) { status.textContent = `出错：${p.error}`; return }
      if (p.data?.status === 'ok') {
        const acc = p.data.account || {}
        done(`已添加 ${acc.nickname || acc.userId || 'Raccoon 账号'}`)
        return
      }
      status.textContent = p.data?.status === 'logging' ? '已扫码，正在确认…' : '等待扫码…'
      setTimeout(tick, 2000)
    } catch (e) {
      status.textContent = `出错：${friendly(e)}`
    }
  }
  setTimeout(tick, 2000)
}

async function addMinimaxAccount() {
  const r = await api.minimaxBeginLogin()
  if (!r.ok) return toast(r.error, 'error')
  const { state, userCode, verificationUri } = r.data
  const box = el('div', 'modal show over-drawer')
  const inner = el('div', 'modal-box ask-box')
  inner.appendChild(el('h4', 'form-h', '登录 MiniMax'))
  inner.appendChild(el('p', 'hint-sm', '打开链接输入下面这串设备码，确认后这里会自动继续。'))
  const codeBox = el('p', '')
  codeBox.style.cssText = 'font-size:22px;letter-spacing:3px;font-weight:600;text-align:center;margin:10px 0'
  codeBox.textContent = userCode
  inner.appendChild(codeBox)
  const urlBox = el('input', 'ask-input')
  urlBox.value = verificationUri
  urlBox.readOnly = true
  urlBox.onclick = () => urlBox.select()
  inner.appendChild(urlBox)
  const status = el('p', 'hint-sm', '等待授权…')
  inner.appendChild(status)
  const acts = el('div', 'row')
  const openBtn = el('button', 'btn primary', '打开授权页')
  openBtn.type = 'button'
  openBtn.onclick = () => api.openExternal(verificationUri)
  acts.appendChild(openBtn)
  const copyBtn = el('button', 'btn ghost', '复制设备码')
  copyBtn.type = 'button'
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(userCode)
      toast('设备码已复制')
    } catch {
      toast('复制失败，手动选一下吧', 'warn')
    }
  }
  acts.appendChild(copyBtn)
  const cancel = el('button', 'btn ghost', '取消')
  cancel.type = 'button'
  acts.appendChild(cancel)
  inner.appendChild(acts)
  box.appendChild(inner)
  document.body.appendChild(box)

  let alive = true
  const done = (msg) => {
    alive = false
    box.remove()
    if (msg) toast(msg)
    renderAccountCat()
  }
  cancel.onclick = () => { api.minimaxForgetLogin(state); done('') }
  api.openExternal(verificationUri)

  const tick = async () => {
    if (!alive) return
    try {
      const p = await api.minimaxPollLogin(state)
      if (!p.ok) { status.textContent = `出错：${p.error}`; return }
      const st = p.data?.status
      if (st === 'ok') { done('已添加 MiniMax 账号'); return }
      if (st === 'denied') { status.textContent = '授权被拒绝'; return }
      if (st === 'expired') { status.textContent = '设备码过期了，重新点一次「添加账号」'; return }
      status.textContent = p.data?.slow ? '稍等，正在轮询…' : '等待授权…'
      setTimeout(tick, 2000)
    } catch (e) {
      status.textContent = `出错：${friendly(e)}`
    }
  }
  setTimeout(tick, 2500)
}

async function addLoomyAccount() {
  const r = await api.loomyBeginLogin()
  if (!r.ok) return toast(r.error, 'error')
  const { state, qrDataUrl, qrUrl } = r.data
  const box = el('div', 'modal show over-drawer')
  const inner = el('div', 'modal-box ask-box')
  inner.appendChild(el('h4', 'form-h', '登录 Loomy'))
  inner.appendChild(el('p', 'hint-sm', '用微信扫下面的码。扫完这里会自动继续。'))
  const img = el('img', 'qr-img')
  img.src = qrDataUrl || qrUrl
  img.alt = '微信二维码'
  img.style.cssText = 'width:220px;height:220px;display:block;margin:8px auto'
  inner.appendChild(img)
  const status = el('p', 'hint-sm', '等待扫码…')
  inner.appendChild(status)
  const acts = el('div', 'row')
  const cancel = el('button', 'btn ghost', '取消')
  cancel.type = 'button'
  acts.appendChild(cancel)
  inner.appendChild(acts)
  box.appendChild(inner)
  document.body.appendChild(box)

  let alive = true
  const done = (msg) => {
    alive = false
    box.remove()
    if (msg) toast(msg)
    renderAccountCat()
  }
  cancel.onclick = () => { api.loomyForgetLogin(state); done('') }

  const tick = async () => {
    if (!alive) return
    try {
      const p = await api.loomyPollLogin(state)
      if (!p.ok) { status.textContent = `出错：${p.error}`; return }
      const st = p.data?.status
      if (st === 'ok') {
        const acc = p.data.account || {}
        done(`已添加 ${acc.nickname || acc.userid || 'Loomy 账号'}`)
        return
      }
      if (st === 'cancelled' || st === 'expired' || st === 'need_phone') {
        status.textContent = p.data?.error || '登录没有完成'
        return
      }
      status.textContent = st === 'scanned' ? '已扫码，请在手机上确认…' : '等待扫码…'
      setTimeout(tick, 2000)
    } catch (e) {
      status.textContent = `出错：${friendly(e)}`
    }
  }
  setTimeout(tick, 2000)
}

async function addTraeAccount() {
  const r = await api.traeBeginLogin()
  if (!r.ok) return toast(r.error, 'error')
  const { state, url, port } = r.data
  const box = el('div', 'modal show over-drawer')
  const inner = el('div', 'modal-box ask-box')
  inner.appendChild(el('h4', 'form-h', '登录 TRAE'))
  inner.appendChild(el('p', 'hint-sm', `在浏览器里打开下面的地址登录。登录完浏览器会跳回本机 127.0.0.1:${port}，这里会自动继续。`))
  const urlBox = el('input', 'ask-input')
  urlBox.value = url
  urlBox.readOnly = true
  urlBox.onclick = () => urlBox.select()
  inner.appendChild(urlBox)
  const status = el('p', 'hint-sm', '等待登录…')
  inner.appendChild(status)
  const acts = el('div', 'row')
  const openBtn = el('button', 'btn primary', '在浏览器里打开')
  openBtn.type = 'button'
  openBtn.onclick = () => api.openExternal(url)
  acts.appendChild(openBtn)
  const cancel = el('button', 'btn ghost', '取消')
  cancel.type = 'button'
  acts.appendChild(cancel)
  inner.appendChild(acts)
  box.appendChild(inner)
  document.body.appendChild(box)

  let alive = true
  const done = (msg) => {
    alive = false
    box.remove()
    if (msg) toast(msg)
    renderAccountCat()
  }
  cancel.onclick = () => { api.traeForgetLogin(state); done('') }
  api.openExternal(url)

  const tick = async () => {
    if (!alive) return
    try {
      const p = await api.traePollLogin(state)
      if (!p.ok) { status.textContent = `出错：${p.error}`; return }
      const st = p.data?.status
      if (st === 'ok') { done('已添加 TRAE 账号'); return }
      if (st === 'expired' || st === 'cancelled') {
        status.textContent = p.data?.error || '登录没有完成'
        return
      }
      status.textContent = '等待登录…'
      setTimeout(tick, 2000)
    } catch (e) {
      status.textContent = `出错：${friendly(e)}`
    }
  }
  setTimeout(tick, 2000)
}

/**
 * 没登记登录流程的那几家：如实说明 + 给出入口，不假装能一键登录。
 * （WorkBuddy 那类能在这里直接登录的不走这条。）
 */
function explainAddAccount(label = '') {
  const box = el('div', 'modal show over-drawer')
  const inner = el('div', 'modal-box ask-box')
  inner.appendChild(el('h4', 'form-h', label ? `添加 ${label} 账号` : '添加账号'))
  inner.appendChild(el('p', 'hint-sm', 'Loomy / Raccoon / TRAE / MiniMax 这四家都能在本软件里直接登录（在账号列表里点「添加账号」）。'))
  inner.appendChild(el('p', 'hint-sm', '这家暂时没有登记登录流程；能在这里登录的是 Loomy / Raccoon / TRAE / MiniMax / WorkBuddy。'))
  const acts = el('div', 'row')
    const ok = el('button', 'btn ghost', '知道了')
  ok.type = 'button'
  ok.onclick = () => box.remove()
  acts.appendChild(ok)
  inner.appendChild(acts)
  box.appendChild(inner)
  document.body.appendChild(box)
}
// ------------------------------------------------------------------ Skill（只看 skills-novel/）

/**
 * 一个 skill 的启用开关。
 *
 * 关掉不等于卸载：文件还在、导出的包里照旧带着它，只是 Agent 读不到。
 * 所以这里先改界面再发请求 —— 开关这种控件等一个来回才动，手感很差；
 * 失败了再翻回去并报错。
 */
function skillSwitch(s, mode, onChange) {
  const wrap = el('label', 'sk-switch')
  const box = document.createElement('input')
  box.type = 'checkbox'
  box.checked = s.enabled !== false
  const word = el('span', '', box.checked ? '启用' : '停用')
  wrap.title = box.checked ? '现在能用。点一下停用（文件不删）' : '现在用不了。点一下启用'
  box.onchange = async () => {
    const want = box.checked
    word.textContent = want ? '启用' : '停用'
    wrap.title = want ? '现在能用。点一下停用（文件不删）' : '现在用不了。点一下启用'
    const row = wrap.closest('.skill-row')
    if (row) row.classList.toggle('is-off', !want)
    try {
      unwrap(await api.skillSetEnabled(s.dir || s.name, want, mode))
      toast(want ? `「${s.name}」已启用` : `「${s.name}」已停用`)
      onChange?.()
    } catch (e) {
      // 请求没成功就别让界面继续骗人
      box.checked = !want
      word.textContent = !want ? '启用' : '停用'
      if (row) row.classList.toggle('is-off', want)
      toast(`没改成：${e.message}`, 'error')
    }
  }
  wrap.appendChild(box)
  wrap.appendChild(word)
  return wrap
}

/* ── Skill 删除模式（跟短剧侧同一套交互；选中状态独立于启用开关） ── */
let novelSkillCtl = null
let novelSkillDelMode = false

function paintNovelSkillDelUi() {
  const del = $('#btn-skill-del')
  const ok = $('#btn-skill-del-ok')
  if (del) del.textContent = novelSkillDelMode ? '退出' : '删除'
  if (ok) {
    ok.hidden = !novelSkillDelMode
    ok.textContent = '确定'
  }
}

function paintNovelSkillPick(n) {
  const ok = $('#btn-skill-del-ok')
  if (ok && novelSkillDelMode) ok.textContent = n ? `确定 (${n})` : '确定'
}

async function renderSkills() {
  const box = $('#skill-list')
  // 状态行跟短剧那份同名（#skill-status）。原来这里还叫 #skill-state，
  // HTML 改名之后它就永远读不到，扫完一个提示都没有。
  const st = $('#skill-status')
  if (!box) return
  box.innerHTML = ''
  if (st) st.textContent = '正在扫…'
  try {
    const list = unwrap(await api.skillList('novel')) || []
    const offCount = list.filter((s) => s.enabled === false).length
    if (st) st.textContent = `${list.length} 个${offCount ? `，${offCount} 个已停用` : ''}`
    if (!list.length) {
      box.appendChild(el('div', 'nm-empty', '一个都没有。skills-novel/ 是空的？'))
      return
    }
    // 两栏：通用 / 小说专用，栏内再按种类分区。和短剧侧同一份实现（renderer/skill-panes.js）。
    // 分区表从后端拿（口径只有一份）；顺序也交给后端，别再按名字重排 ——
    // 重排会把「设为优先」的那一个压回中间，界面和 Agent 目录就对不上了。
    const cr = await api.skillCategories?.('novel').catch(() => null)
    novelSkillCtl = renderSkillPanes({
      box,
      list,
      mode: 'novel',
      api,
      categories: cr?.ok ? cr.data || [] : [],
      reload: renderSkills,
      hooks: { toast, skillSwitch, askText, downloadText, onPick: paintNovelSkillPick },
    })
    novelSkillCtl?.setDeleteMode(novelSkillDelMode)
  } catch (e) {
    if (st) st.textContent = `读不出来：${e.message}`
  }
}

function bindPluginButtons() {
  // 插件页（文件型）
  const pr = $('#btn-plugin-refresh')
  if (pr) pr.onclick = () => renderPluginCat().catch(() => {})
  const file = $('#btn-plugin-file')
  if (file) {
    file.onclick = () => {
      const force = Boolean($('#plugin-force')?.checked)
      afterPluginInstall(api.pluginInstallFile('', { force }), '安装')
    }
  }
  const url = $('#btn-plugin-url')
  if (url) {
    url.onclick = async () => {
      const force = Boolean($('#plugin-force')?.checked)
      const addr = await askText({
        title: '从网址安装插件',
        desc: '给一个 http(s) 直链（.umd.js / .tool.js / .ext.js / .agent.zip / .md / .zip）。类型按文件名自动判断。',
        placeholder: 'https://example.com/xxx.tool.js',
      })
      if (!addr) return
      afterPluginInstall(api.pluginInstallUrl('', String(addr).trim(), { force }), '安装')
    }
  }

  // MCP 页
  const r = $('#btn-mcp-refresh')
  if (r) r.onclick = () => renderMcpList().catch(() => {})
  const a = $('#btn-mcp-test-all')
  if (a) a.onclick = () => testAllMcp().catch(() => {})
  bindMcpAdd()
}

function bindSkillButtons() {
  $('#btn-skill-refresh').onclick = () => renderSkills()

  // 删除模式：点「删除」→ 变「退出」并冒出「确定」；点卡片选中；确定 → 二次确认 → 删。
  // 选中用一套独立的 Set（在 skill-panes.js 里），跟启用/停用的开关互不干扰。
  paintNovelSkillDelUi()
  const del = $('#btn-skill-del')
  const delOk = $('#btn-skill-del-ok')
  if (del) {
    del.onclick = () => {
      novelSkillDelMode = !novelSkillDelMode
      novelSkillCtl?.setDeleteMode(novelSkillDelMode)
      paintNovelSkillDelUi()
      const st = $('#skill-status')
      if (novelSkillDelMode) {
        if (st) st.textContent = '删除模式：点卡片选中，选完点「确定」'
      } else {
        renderSkills().catch(() => {})
      }
    }
  }
  if (delOk) {
    delOk.onclick = async () => {
      const dirs = novelSkillCtl?.getSelected?.() || []
      if (!dirs.length) return toast('先点几张卡片选中，再点「确定」', 'warn')
      const yes = await askConfirm({
        title: `删掉这 ${dirs.length} 个 Skill？`,
        body: `${dirs.slice(0, 8).join('、')}${dirs.length > 8 ? ` …等 ${dirs.length} 个` : ''} —— 目录会被直接删掉，删了就没了（没有回收站）。`,
        okText: `删除 ${dirs.length} 个`,
      })
      if (!yes) return
      try {
        const d = unwrap(await api.skillDelete(dirs, 'novel')) || {}
        if (d.failed?.length) toast(`${d.done?.length || 0} 个删了，${d.failed.length} 个失败：${d.failed[0]?.error || ''}`, 'warn')
        else toast(`删掉了 ${d.done?.length || 0} 个 Skill`)
      } catch (e) {
        return toast(`没删成：${e.message}`, 'error')
      }
      novelSkillDelMode = false
      paintNovelSkillDelUi()
      await renderSkills()
    }
  }

  // 全部启用 / 全部停用。先确认再动 —— 一次关掉三十个 skill，
  const allOn = $('#btn-skill-all-on')
  if (allOn) {
    allOn.onclick = async () => {
      const list = unwrap(await api.skillList('novel')) || []
      const dirs = list.filter((s) => s.enabled === false).map((s) => s.dir || s.name)
      if (!dirs.length) return toast('本来就全是启用的')
      try {
        unwrap(await api.skillSetMany(dirs, true, 'novel'))
        toast(`启用了 ${dirs.length} 个`)
        await renderSkills()
      } catch (e) {
        toast(`没改成：${e.message}`, 'error')
      }
    }
  }
  const allOff = $('#btn-skill-all-off')
  if (allOff) {
    allOff.onclick = async () => {
      const list = unwrap(await api.skillList('novel')) || []
      const dirs = list.filter((s) => s.enabled !== false).map((s) => s.dir || s.name)
      if (!dirs.length) return toast('本来就全是停用的')
      const yes = await askConfirm({
        title: '全部停用？',
        desc: `${dirs.length} 个 skill 会一起关掉，Agent 就读不到它们了。文件不删，随时能再打开。`,
        okText: '全部停用',
      })
      if (!yes) return
      try {
        unwrap(await api.skillSetMany(dirs, false, 'novel'))
        toast(`停用了 ${dirs.length} 个`)
        await renderSkills()
      } catch (e) {
        toast(`没改成：${e.message}`, 'error')
      }
    }
  }

  $('#btn-skill-export').onclick = async () => {
    const r = await api.skillExport(null, 'novel').catch(() => null)
    if (!r?.ok) return toast(r?.error || '导出失败', 'error')
    downloadText(`wishloom-novel-skills-${Date.now()}.json`, r.data)
    toast('全部小说 Skill 已导出成一个包')
  }

  const file = $('#skill-file')
  $('#btn-skill-import').onclick = () => file?.click()
  if (file) {
    file.onchange = async () => {
      const f = file.files?.[0]
      if (!f) return
      const st = $('#skill-status')
      if (st) st.textContent = `正在装 ${f.name}…`
      try {
        const text = await f.text()
        // mode:'novel' 决定落点：装进 skills-novel/，短剧那侧看不见
        const r = unwrap(await api.skillImport(text, { overwrite: false, mode: 'novel' }))
        toast(`装好了${r?.installed?.length ? `：${r.installed.join('、')}` : ''}`)
        await renderSkills()
      } catch (e) {
        if (st) st.textContent = `装不进去：${e.message}`
        toast(`装不进去：${e.message}`, 'error')
      } finally {
        file.value = ''
      }
    }
  }
}

// ------------------------------------------------------------------ Agent 预设（小说专属 + 通用）

let presetCache = { active: '', items: [] }

/** 预设的归属：老数据只有 runner，按 runner 推 —— 跟主进程 scopeOf 同一套规则。 */
function presetScope(p) {
  const s = String(p?.scope || '')
  if (s === 'any' || s === 'maker' || s === 'editor' || s === 'novel') return s
  return p?.runner === 'novel' ? 'novel' : p?.runner === 'editor' ? 'editor' : 'maker'
}

async function renderPresets() {
  const novelBox = $('#preset-cards')
  const anyBox = $('#preset-cards-any')
  const st = $('#preset-state')
  if (!novelBox && !anyBox) return
  if (novelBox) novelBox.innerHTML = ''
  if (anyBox) anyBox.innerHTML = ''
  try {
    // 传 runner：主进程只回小说用得上的（专属 + 通用），active 也就对得上
    // （不传会拿到 maker 的 active，高亮会错行）
    const all = unwrap(await api.presetList('novel'))
    const items = all?.items || []
    // 专家包激活时预设不生效（专家优先）：卡片别再标「在用」，状态行说清楚谁在干活。
    let exActive = null
    try {
      const ex = unwrap(await api.expertList('novel'))
      exActive = (ex?.items || []).find((x) => x.id === ex?.active) || null
    } catch { /* 读不到专家包就按纯预设显示 */ }
    presetCache = { active: exActive ? '' : all?.active || '', items }
    const novel = items.filter((p) => presetScope(p) === 'novel')
    const any = items.filter((p) => presetScope(p) === 'any')

    if (novelBox) {
      if (!novel.length) {
        novelBox.appendChild(el('div', 'nm-empty', '没有写小说的预设。重建一份 prompts/novel-agent.md 就有了。'))
      } else {
        for (const p of novel) novelBox.appendChild(presetCard(p, p.id === presetCache.active))
      }
    }
    if (anyBox) {
      if (!any.length) {
        anyBox.appendChild(el('div', 'nm-empty', '还没有通用预设。去短剧模式 → 设置 → Agent 预设 → 通用 Agent 里加一个。'))
      } else {
        for (const p of any) {
          // 通用预设：短剧和小说两边只要有一边指着它，就算「在用」
          const on = presetCache.active === p.id
          anyBox.appendChild(presetCard(p, on))
        }
      }
    }
    if (st) {
      if (exActive) {
        st.textContent = `${items.length} 套 · 当前用专家包「${exActive.name}」（预设暂不生效；点「用这个」或到专家包页取消使用才切回）`
      } else {
        const cur = items.find((p) => p.id === presetCache.active) || novel[0]
        st.textContent = `${items.length} 套 · 现在用「${cur?.name || '—'}」`
      }
    }
  } catch (e) {
    if (st) st.textContent = `读不出来：${e.message}`
  }
}

/**
 * 一张预设卡。结构与短剧那边一致（.preset-card 一族样式在 style.css 里共用）：
 * 头一行是名字 + 循环 + 内置/在用标记 + 右侧两个动作，人设正文收在展开区里。
 *
 * 为什么不直接复用短剧的 paintPresetBlock：它按 runner 分两块画（短剧/小说各一块），
 * 而这一页只会出现小说那套，多一层分组只会让人以为还有别的块没加载出来。
 */
function presetCard(p, isActive) {
  const card = el('div', `preset-card${isActive ? ' active' : ''}`)
  const sc = presetScope(p)

  const head = el('div', 'pc-head')
  head.appendChild(el('span', 'pc-name', p.name))
  const loopLabel =
    p.flavor === 'maintain' ? '维护' : sc === 'any' ? '通用' : '写作循环'
  head.appendChild(el('span', 'pc-runner', loopLabel))
  if (p.builtin) head.appendChild(el('span', 'pc-badge', '内置'))
  if (isActive) head.appendChild(el('span', 'pc-badge on', '在用'))
  card.appendChild(head)
  if (p.description) card.appendChild(el('div', 'pc-desc', p.description))

  const body = el('div', 'pc-body')
  body.hidden = true
  const ta = el('textarea', 'pc-prompt')
  ta.rows = 12
  ta.value = stripPromptWrap(p.prompt || '')
  ta.placeholder = '这里是人设正文：写这位小说家是谁、怎么说话、先干什么后干什么。留空就等于用内置那份。'
  body.appendChild(ta)

  const bar = el('div', 'row pc-actions')
  const save = el('button', 'btn mini', '保存人设')
  save.type = 'button'
  save.onclick = async () => {
    save.disabled = true
    try {
      unwrap(await api.presetUpdate(p.id, { prompt: ta.value }))
      toast('人设已保存，下一轮对话生效')
      await renderPresets()
    } catch (e) {
      toast(e.message, 'error')
    } finally {
      save.disabled = false
    }
  }
  bar.appendChild(save)
  if (!p.builtin) {
    const del = el('button', 'btn ghost mini', '删掉这个预设')
    del.type = 'button'
    del.onclick = async () => {
      const ok = await askConfirm({
        title: '删掉预设',
        body: `确定删掉「${p.name}」吗？它的人设文件 prompts/${p.promptFile}.md 会一起删掉。正在写的书不受影响。`,
        okText: '删掉',
      })
      if (!ok) return
      try {
        unwrap(await api.presetRemove(p.id))
        toast('已删掉')
        await renderPresets()
      } catch (e) {
        toast(e.message, 'error')
      }
    }
    bar.appendChild(del)
  }
  body.appendChild(bar)
  card.appendChild(body)

  const acts = el('div', 'pc-tools')
  if (!isActive) {
    const use = el('button', 'btn ghost mini', '用这个')
    use.type = 'button'
    use.onclick = async (e) => {
      e.stopPropagation()
      try {
        unwrap(await api.presetSetActive(p.id))
        // 2026-12-19：选预设 = 不再用专家包（和右栏下拉 pickPreset / 短剧设置页 selectPreset 同一口径）。
        // 以前这里直接 presetSetActive，专家包还留着 active → 系统提示仍用专家人设，
        // 界面弹「已切到 XX」但实际还是专家在干活（专家和人设抢人设的漏洞入口）。
        try {
          const ex = unwrap(await api.expertList('novel'))
          if (ex?.active) {
            unwrap(await api.expertSetActive('novel', ''))
            window.dispatchEvent(new CustomEvent('manju:experts-changed', { detail: { mode: 'novel' } }))
          }
        } catch { /* 清不掉专家也不挡换预设 */ }
        toast(`已切到「${p.name}」`)
        await renderPresets()
      } catch (err) {
        toast(err.message, 'error')
      }
    }
    acts.appendChild(use)
  }
  const fold = el('button', 'btn ghost mini', '展开')
  fold.type = 'button'
  fold.onclick = (e) => {
    e.stopPropagation()
    body.hidden = !body.hidden
    fold.textContent = body.hidden ? '展开' : '收起'
  }
  acts.appendChild(fold)
  head.appendChild(acts)
  card.appendChild(head)
  return card
}

/**
 * 一句问话 + 确定/算了。小说页没有短剧那边的 askConfirm（它在 novel-mode.js 里，
 * 那个模块不导出任何东西），所以这里自带一份，结构照 askText 来。
 */
function askConfirm({ title = '', body = '', okText = '确定', cancelText = '算了' } = {}) {
  return new Promise((resolve) => {
    const mask = el('div', 'modal show over-drawer')
    const box = el('div', 'modal-box')
    box.appendChild(el('h2', '', title))
    if (body) {
      const p = el('p', 'hint-sm', body)
      p.style.marginTop = '8px'
      p.style.lineHeight = '1.75'
      p.style.whiteSpace = 'pre-wrap'
      box.appendChild(p)
    }
    const acts = el('div', 'modal-actions')
    const cancel = el('button', 'btn ghost', cancelText)
    cancel.type = 'button'
    const ok = el('button', 'btn primary', okText)
    ok.type = 'button'
    acts.appendChild(cancel)
    acts.appendChild(ok)
    box.appendChild(acts)
    mask.appendChild(box)
    document.body.appendChild(mask)

    let done = false
    const close = (val) => {
      if (done) return
      done = true
      document.removeEventListener('keydown', onKey, true)
      mask.remove()
      resolve(val)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close(false)
      }
    }
    document.addEventListener('keydown', onKey, true)
    cancel.onclick = () => close(false)
    ok.onclick = () => close(true)
    mask.onclick = (e) => {
      if (e.target === mask) close(false)
    }
    setTimeout(() => ok.focus(), 30)
  })
}

/**
 * 人设文件是 `<!-- 注释 -->\n===== SYSTEM =====\n正文` 的格式，
 * 编辑器里只该看到正文 —— 让人对着分隔符写文章是没道理的。
 * 存回去时 wrapPrompt 会重新加，所以这里剥掉是安全的。
 */
function stripPromptWrap(text) {
  const s = String(text || '')
  const at = s.indexOf('===== SYSTEM =====')
  if (at < 0) return s.trim()
  return s.slice(at + '===== SYSTEM ====='.length).trim()
}

function bindPresetButtons() {
  const makeAdd = (scope) => async () => {
    const isAny = scope === 'any'
    const name = (await askText({
      title: isAny ? '新通用预设叫什么' : '新预设叫什么',
      body: isAny
        ? '起个你认得出来的名字。通用预设只有一份，短剧和小说两个模式都看得见、都能选。'
        : '起个你认得出来的名字。建好之后人设正文可以慢慢改。',
      placeholder: isAny ? '安装助手' : '我的小说家',
      okText: '建',
    })) || ''
    if (!name.trim()) return
    try {
      const base = presetCache.items.find((p) => p.id === presetCache.active)?.prompt || ''
      unwrap(
        await api.presetAdd({
          name: name.trim(),
          scope,
          description: isAny ? '两个模式通用的助手' : '自己写的写作人设',
          prompt: stripPromptWrap(base),
        }),
      )
      toast(`建好了「${name.trim()}」`)
      await renderPresets()
    } catch (e) {
      toast(e.message, 'error')
    }
  }
  const addBtn = $('#btn-preset-add')
  if (addBtn) addBtn.onclick = makeAdd('novel')
  const addAnyBtn = $('#btn-preset-add-any')
  if (addAnyBtn) addAnyBtn.onclick = makeAdd('any')

  const refresh = $('#btn-preset-refresh')
  if (refresh) refresh.onclick = () => renderPresets()
}

/**
 * 一个只要一行字的弹层。
 *
 * 为什么不用 window.prompt：Electron 里它直接抛
 * "prompt() is and will not be supported"，点了必崩，而且样式跟软件完全不搭。
 * 这个函数只做一件事 —— 要一个字符串，给就给，取消就返回 null。
 */
function askText({ title = '', body = '', desc = '', placeholder = '', okText = '确定', value = '', multiline = false } = {}) {
  return new Promise((resolve) => {
    const mask = el('div', 'modal show over-drawer')
    const box = el('div', 'modal-box')
    box.appendChild(el('h2', '', title))
    const note = body || desc
    if (note) {
      const p = el('p', 'hint-sm', note)
      p.style.marginTop = '8px'
      p.style.lineHeight = '1.75'
      p.style.whiteSpace = 'pre-wrap'
      box.appendChild(p)
    }
    // 更新说明 / Agent 提示词 / localStorage 的值都是长文本：给一个可滚的 textarea，
    // 单行 input 会把整段话挤成一条看不见尾的横线。Enter 在 textarea 里留给换行，
    // 确认只走按钮（短剧那边也是这么做的）。
    const inp = multiline ? el('textarea') : el('input')
    if (multiline) {
      inp.rows = 14
      inp.style.cssText = 'width:100%;margin-top:12px;resize:vertical;line-height:1.6'
    } else {
      inp.type = 'text'
      inp.style.marginTop = '12px'
      inp.placeholder = placeholder
    }
    inp.value = value == null ? '' : String(value)
    box.appendChild(inp)

    const acts = el('div', 'modal-actions')
    const cancel = el('button', 'btn ghost', '算了')
    cancel.type = 'button'
    const ok = el('button', 'btn primary', okText)
    ok.type = 'button'
    acts.appendChild(cancel)
    acts.appendChild(ok)
    box.appendChild(acts)
    mask.appendChild(box)
    document.body.appendChild(mask)

    let done = false
    const close = (val) => {
      if (done) return
      done = true
      document.removeEventListener('keydown', onKey, true)
      mask.remove()
      resolve(val)
    }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close(null)
      } else if (e.key === 'Enter' && !multiline) {
        e.stopPropagation()
        close(inp.value)
      }
    }
    document.addEventListener('keydown', onKey, true)
    cancel.onclick = () => close(null)
    ok.onclick = () => close(inp.value)
    mask.onclick = (e) => {
      if (e.target === mask) close(null)
    }
    setTimeout(() => inp.focus(), 30)
  })
}

// ------------------------------------------------------------------ 开发者选项
//
// 与短剧模式共用同一份 config.json 和 localStorage，控件 id 也逐项对齐。
// 只少两块：本地服务、本地工具 —— 小说模式用不上，按约定不摆。

const WZ_KEY = 'manju.wizardDone'

function renderDevCat() {
  const cfg = cfgCache || {}
  const d = cfg.dev || {}
  const dsh = $('#cfg-dsh-web-url')
  if (dsh) dsh.value = d.dshWebUrl || ''
  renderLocalStorageList()
}

/** 浏览器持久缓存：列 localStorage，允许改 / 删 / 导入 / 导出。 */
function renderLocalStorageList() {
  const box = $('#ls-list')
  if (!box) return
  box.innerHTML = ''
  let keys = []
  try {
    for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i))
  } catch { keys = [] }
  keys = keys.filter(Boolean).sort()
  if (!keys.length) {
    box.appendChild(el('div', 'ls-empty', '这个站点还没有写过 localStorage。'))
    return
  }
  for (const k of keys) {
    let v = ''
    try { v = localStorage.getItem(k) ?? '' } catch { v = '' }
    const row = el('div', 'ls-row')
    const body = el('div', 'ls-body')
    body.appendChild(el('div', 'ls-key', k))
    body.appendChild(el('div', 'ls-val', v.length > 160 ? `${v.slice(0, 160)}…` : v))
    row.appendChild(body)
    const tools = el('div', 'ls-tools')
    const edit = el('button', 'btn ghost mini', '修改')
    edit.onclick = async () => {
      const nv = await askText({ title: `修改 ${k}`, desc: '存的就是这段原文（JSON 也可以）。', value: v, multiline: true })
      if (nv === null) return
      try { localStorage.setItem(k, nv); renderLocalStorageList(); toast('已写入') } catch (e) { toast(`写不进去：${friendly(e)}`, 'error') }
    }
    const del = el('button', 'btn ghost mini', '删除')
    del.onclick = async () => {
      const ok = await askConfirm({ title: `删掉 ${k}？`, body: '只删这一条，其它键不动。', okText: '删除' })
      if (!ok) return
      try { localStorage.removeItem(k); renderLocalStorageList(); toast('已删除') } catch { /* 忽略 */ }
    }
    tools.appendChild(edit)
    tools.appendChild(del)
    row.appendChild(tools)
    box.appendChild(row)
  }
}

function bindDevCat() {
  const devBtn = $('#btn-devtools')
  if (devBtn) {
    devBtn.onclick = async () => {
      const r = await api.openDevTools().catch(() => null)
      if (!r?.ok) toast(`打不开 DevTools：${r?.error || '未知原因'}`, 'error')
    }
  }
  // 小说模式没有引导页，这个按钮重置的是短剧那边的引导标记（同一份 localStorage）。
  const wizBtn = $('#btn-reset-wizard')
  if (wizBtn) {
    wizBtn.onclick = async () => {
      const ok = await askConfirm({
        title: '重置引导标记？',
        body: '小说模式没有首次引导页。这里只清掉短剧模式的引导标记，下次进短剧模式会重新跑一遍；不动任何 Key 或项目数据。',
        okText: '重置',
      })
      if (!ok) return
      try { localStorage.removeItem(WZ_KEY) } catch { /* 隐私模式 */ }
      toast('引导标记已重置，短剧模式下次会重新引导', 'info')
    }
  }

  // DSH 网页地址：主进程 dsh:openWeb / dshWebUrl() 读 config.dev.dshWebUrl
  const dshSave = $('#btn-save-dsh-web-url')
  if (dshSave) {
    dshSave.onclick = async () => {
      const v = ($('#cfg-dsh-web-url')?.value || '').trim()
      if (v && !/^https?:\/\//i.test(v)) return toast('要填 http(s) 地址，留空表示用默认地址', 'warn')
      try {
        unwrap(await api.patchConfig({ dev: { dshWebUrl: v } }))
        cfgCache = { ...(cfgCache || {}), dev: { ...(cfgCache?.dev || {}), dshWebUrl: v } }
        toast('DSH 地址已保存')
      } catch (e) { toast(`保存失败：${e.message}`, 'error') }
    }
  }
  // 「打开 DSH」：走 main.js 的 dsh:openWeb（读上面这个地址；留空用默认端口）
  const dshOpen = $('#btn-open-dsh-web')
  if (dshOpen) {
    dshOpen.onclick = async () => {
      const r = await api.dshOpenWeb().catch((e) => ({ ok: false, error: e?.message || String(e) }))
      if (!r?.ok) toast(`打不开 DSH：${r?.error || '未知原因'}`, 'error')
    }
  }
  const lsImport = $('#btn-ls-import')
  const lsFile = $('#ls-file')
  if (lsImport && lsFile) {
    lsImport.onclick = () => lsFile.click()
    lsFile.onchange = async () => {
      const f = lsFile.files?.[0]
      if (!f) return
      try {
        const obj = JSON.parse(await f.text())
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('要一个 { key: value } 的 JSON 对象')
        let n = 0
        for (const [k, v] of Object.entries(obj)) {
          localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v))
          n += 1
        }
        renderLocalStorageList()
        toast(`导入了 ${n} 项（同名的已覆盖）`, 'info')
      } catch (e) {
        toast(`导入失败：${friendly(e)}`, 'error')
      } finally {
        lsFile.value = ''
      }
    }
  }
  const lsExport = $('#btn-ls-export')
  if (lsExport) {
    lsExport.onclick = () => {
      const out = {}
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i)
          if (k) out[k] = localStorage.getItem(k) ?? ''
        }
      } catch { /* 读不到就当空 */ }
      if (!Object.keys(out).length) return toast('没有可导出的项', 'warn')
      downloadText(`manju-localstorage-${Date.now()}.json`, JSON.stringify(out, null, 2))
    }
  }
  const lsRefresh = $('#btn-ls-refresh')
  if (lsRefresh) lsRefresh.onclick = () => renderLocalStorageList()
}

// ------------------------------------------------------------------ 关于

/**
 * 关于页。跟短剧模式那一页逐项对齐：运行环境 / 数据目录 / 项目目录 / 配置文件，
 * 两个按钮（查看数据目录、复制环境信息），下面是可展开的路径块。
 *
 * 短剧那边版本号是写死在 HTML 里的（preload 当年没有 appInfo），这里的
 * `config:paths` 已经带 version 了，就用真的。
 */
let aboutPathsCache = null

function aboutRuntimeText() {
  const ua = navigator.userAgent || ''
  const el = /Electron\/([\d.]+)/.exec(ua)
  const cr = /Chrome\/([\d.]+)/.exec(ua)
  return `Electron ${el ? el[1] : '?'} · Chromium ${cr ? cr[1] : '?'}`
}

/**
 * 「查看数据目录」和「复制环境信息」两个按钮贴的是同一段文字 —— 跟短剧模式
 * 那一页逐字一致（数据目录 / 项目目录 / 配置文件三行），不多塞运行环境。
 * 想让用户看版本号，上面那块 .about-grid 已经写着，不必在两处重复。
 */
function aboutPathsText() {
  const d = aboutPathsCache
  if (!d) return '读不到路径'
  return `数据目录：${d.dataRoot || '—'}\n项目目录：${d.projectsRoot || '—'}\n配置文件：${d.configFile || '—'}\n备份目录：${d.backupDir || '—'}`
}

async function paintAbout() {
  // 这里每个 id 都直接取一次，不抽成 set(sel, v) —— 页面契约自检
  // （tests/ 里的页面契约核对）是靠「美元符号 + 括号 + 井号 id」这个字面量
  // 判断「HTML 里的 id 有没有人用」的，包一层函数它就读不到了，
  // 会把这几个框报成死节点。
  const rt = $('#about-runtime')
  if (rt) rt.textContent = aboutRuntimeText()
  try {
    const p = unwrap(await api.getPaths())
    aboutPathsCache = p || null
    const fill = (node, v) => {
      if (!node) return
      node.textContent = v || '—'
      node.title = v || ''
    }
    fill($('#about-ver'), p?.version ? `v${p.version}` : '')
    fill($('#about-dataroot'), p?.dataRoot)
    fill($('#about-projroot'), p?.projectsRoot)
    fill($('#about-cfgfile'), p?.configFile)
    fill($('#about-backupdir'), p?.backupDir)
    // config.json 读坏时主进程会把现场带过来（见 core/store.js noteConfigLoadError）。
    // 这时 API key 全没了、用户只会觉得「软件坏了」，所以必须告诉他原文件还在。
    // 2026-12-05：这段原来只在短剧模式（app.js）有，小说模式这边漏了 ——
    // 同一个软件两套界面，一套会解释、一套只显示「读不到」，用户会以为是自己的项目坏了。
    const warn = $('#about-config-warn')
    if (warn) {
      const e = p?.configLoadError
      if (e && e.file) {
        warn.hidden = false
        warn.textContent = ''
        const b = document.createElement('b')
        b.textContent = '配置文件读取失败，已按默认配置启动。'
        warn.appendChild(b)
        warn.appendChild(document.createTextNode(
          `这次启动没有读到你的设置（API key 等都在里面）。原始文件没有被改动，仍在：${e.file}` +
          `。原因：${e.reason || '未知'}。你可以把它改名留作备份后重启软件，让它重新生成一份干净的配置。`,
        ))
      } else {
        warn.hidden = true
      }
    }
  } catch {
    /* 读不到就留破折号 */
  }
  paintAgentFormatErrors()
  paintUpdaterUi()
}

/**
 * 写作助手最近 5 条格式错误（project.json 里 agent.formatErrors 由主进程落盘）。
 * 这是 project_info 工具同源的数据：排查「模型老是不按 JSON 回」时，用户不用先去翻 project.json。
 * 没有记录（或还没打开书）时整块隐藏，不占地方。
 */
async function paintAgentFormatErrors() {
  const box = $('#about-format-errors')
  if (!box) return
  box.hidden = true
  box.innerHTML = ''
  const pid = currentProjectId()
  if (!pid || typeof api.readProject !== 'function') return
  try {
    const p = unwrap(await api.readProject(pid))
    const errs = Array.isArray(p?.agent?.formatErrors) ? p.agent.formatErrors.slice(-5) : []
    if (!errs.length) return
    box.hidden = false
    box.appendChild(el('b', null, `写作助手最近的格式错误（${errs.length} 条 · 《${p?.title || pid}》）`))
    const ul = el('ul', null)
    ul.style.cssText = 'margin:6px 0 0; padding-left:18px'
    for (const e of errs) {
      const li = el('li')
      const at = e?.at ? new Date(e.at).toLocaleString() : ''
      li.appendChild(document.createTextNode(
        `${at ? `${at} · ` : ''}${e?.message || '格式错误'}${e?.hint ? ` —— ${e.hint}` : ''}`,
      ))
      if (e?.raw) {
        const det = el('details')
        det.appendChild(el('summary', null, '查看原始返回'))
        const pre = el('pre', null, String(e.raw).slice(0, 800))
        pre.style.cssText = 'margin:4px 0 0; white-space:pre-wrap; word-break:break-all; font-size:11px'
        det.appendChild(pre)
        li.appendChild(det)
      }
      ul.appendChild(li)
    }
    box.appendChild(ul)
  } catch {
    /* 读不到项目就不显示，别给关于页添乱 */
  }
}

/** 复制到剪贴板：Electron 里 navigator.clipboard 无焦点时会抛，兜一个 textarea。 */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.cssText = 'position:fixed;left:-9999px;top:0'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      ta.remove()
      return ok
    } catch {
      return false
    }
  }
}

/* ── 关于页：自动更新（2026-12-05，方案 B / electron-updater） ──
 *
 * 状态在主进程（要写安装包、要拦退出），这里只负责「按状态摆按钮」。
 *
 * 为什么不跟短剧模式（app.js）共一份：这个文件是小说模式的设置页，
 * 两个页面不同时活着（各自的 html），共用一份会互相抢 DOM 上的同名 id。
 * 所以逻辑照抄一遍，状态来源是同一个主进程，两边显示永远一致。
 */
let updaterOff = null
function paintUpdaterUi() {
  const btnCheck = $('#btn-about-update')
  const btnDl = $('#btn-about-update-dl')
  const btnInstall = $('#btn-about-update-install')
  const bar = $('#about-update-bar')
  const fill = $('#about-update-fill')
  const status = $('#about-update-status')
  if (!btnCheck || !status) return

  const apply = (s) => {
    if (!s) return
    const phase = s.phase || 'idle'
    btnCheck.hidden = phase === 'downloading' || phase === 'downloaded'
    btnCheck.disabled = phase === 'checking'
    btnCheck.textContent = phase === 'checking' ? '正在检查…' : '检查更新'
    if (btnDl) { btnDl.hidden = phase !== 'available'; btnDl.disabled = false }
    if (btnInstall) { btnInstall.hidden = phase !== 'downloaded'; btnInstall.disabled = false }
    if (bar) bar.hidden = phase !== 'downloading'
    if (phase === 'downloading') {
      const pct = Math.max(0, Math.min(100, Number(s.percent || 0)))
      if (fill) fill.style.width = `${pct.toFixed(1)}%`
      const mb = (n) => (Number(n || 0) / 1048576).toFixed(1)
      const left = s.total ? `（${mb(s.transferred)} / ${mb(s.total)} MB）` : ''
      status.textContent = `正在下载更新… ${pct.toFixed(0)}%${left}`
      return
    }
    let text = s.message || ''
    if (phase === 'idle') text = '启动时会自动检查一次；发现新版后需要你点「下载更新」。'
    else if (phase === 'available') text = `发现新版本 ${s.version || ''}，点「下载更新」开始下载。`
    else if (phase === 'downloaded') text = `新版本 ${s.version || ''} 已下载完成，点「重启并安装」即可升级（会关闭软件）。`
    else if (phase === 'not-available') text = `已经是最新版本（${s.version || '当前版本'}）。`
    else if (phase === 'unsupported') text = s.message || '当前环境不支持自动更新。'
    status.textContent = text
  }

  // 先拉一次当前状态（关于页可能是在后台静默检查完之后才被打开的）。
  if (typeof api.updaterStatus === 'function') {
    Promise.resolve(api.updaterStatus()).then(unwrap).then(apply).catch(() => {})
  }
  // 再订阅变化。重复订阅会让一次进度推两遍，所以先退旧的。
  if (typeof api.onUpdaterStatus === 'function') {
    if (updaterOff) { try { updaterOff() } catch { /* 已经退了 */ } }
    updaterOff = api.onUpdaterStatus(apply)
  }

  const fire = (fn, btn) => {
    if (typeof fn !== 'function' || !btn) return
    btn.disabled = true
    Promise.resolve(fn()).then(unwrap).then(apply).catch((e) => {
      status.textContent = `操作失败：${e?.message || e}`
    }).finally(() => { btn.disabled = false })
  }
  btnCheck.onclick = () => fire(() => api.updaterCheck(), btnCheck)
  if (btnDl) btnDl.onclick = () => fire(() => api.updaterDownload(), btnDl)
  if (btnInstall) btnInstall.onclick = () => fire(() => api.updaterInstall(), btnInstall)
}

function bindAboutButtons() {
  bindAboutStorage({
    api,
    toast,
    confirmPath: ({ title, body, okText }) => askConfirm({ title, body, okText }),
    onPathsUpdated: (paths) => { aboutPathsCache = paths },
  })
  const btnPaths = $('#btn-about-paths')
  if (btnPaths) {
    btnPaths.onclick = async () => {
      const pre = $('#about-paths')
      if (!pre) return
      if (!aboutPathsCache) await paintAbout()
      pre.textContent = aboutPathsText()
      pre.hidden = false
    }
  }
  const btnCopy = $('#btn-about-copy')
  if (btnCopy) {
    btnCopy.onclick = async () => {
      if (!aboutPathsCache) await paintAbout()
      const ok = await copyText(aboutPathsText())
      toast(ok ? '环境信息已复制' : '复制失败', ok ? 'info' : 'warn')
      // 顺手把路径块展开，让用户看见「复制的是什么」，不然只有一个 toast 心里没底
      const pre = $('#about-paths')
      if (pre && pre.hidden) {
        pre.textContent = aboutPathsText()
        pre.hidden = false
      }
    }
  }
}

// ------------------------------------------------------------------ 下载

function downloadText(filename, text) {
  try {
    const blob = new Blob([String(text ?? '')], { type: 'application/json;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = filename
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 4000)
  } catch (e) {
    toast(`导出失败：${e.message}`, 'error')
  }
}

// ------------------------------------------------------------------ 装配

let bound = false

export function bindSettings() {
  if (bound) return
  bound = true

  for (const b of document.querySelectorAll('#settings-nav .sn-item')) {
    b.onclick = () => setCat(b.dataset.cat)
  }
  $('#btn-close-drawer').onclick = closeSettings
  // 点抽屉外面关掉：抽屉占了 2/3 屏，剩下的那一窄条点下去就是「我不要了」
  document.addEventListener('mousedown', (e) => {
    if (!isSettingsOpen()) return
    const d = $('#drawer')
    if (!d || d.contains(e.target)) return
    if (e.target.closest?.('#btn-settings')) return
    // 弹层（askConfirm 的 .modal 是 append 到 body 的，不在抽屉里）不算「点外面」：
    // 不然点「卸载/恢复出厂」的确认按钮，抽屉先被关掉，看着像点回主页面了。
    if (e.target.closest?.('.modal')) return
    closeSettings()
  })
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isSettingsOpen()) closeSettings()
  })

  bindTextFolds()
  bindPluginButtons()
  bindMarketCat()
  bindSkillButtons()
  bindPresetButtons()
  bindAboutButtons()
  bindDevCat()
  bindFooter()
  setCat('general')
}

/**
 * 抽屉底栏：「恢复默认设置」和「保存设置」。
 *
 * 这一页的控件是随改随存的，所以「保存」不是「把没存的存下来」，
 * 而是「把界面上现在显示的值再写一遍」—— 用键盘微调滑杆后直接点保存、
 * 或者某个控件改完没触发 change 时，这一下能把界面和 config.json 对齐。
 */
function collectSettingsPatch() {
  const patch = { ui: {} }
  const ui = patch.ui
  const mode = document
    .querySelector('#mode-cards .mode-card.on, #mode-cards .mode-card.active')
    ?.dataset?.mode
  if (mode) ui.themeMode = mode
  const pick = $('#theme-color-pick')
  if (pick) ui.themeColor = pick.value
  const fs = $('#font-scale')
  // 「字体大小」和「界面缩放」是同一个量，两个键一起写，免得下次启动时
  // 一个控件显示 120%、另一个显示 100%。
  if (fs) {
    ui.fontScale = Number(fs.value) / 100
    ui.zoom = Number(fs.value)
  }
  const rd = $('#ui-radius')
  if (rd) ui.radius = Number(rd.value)
  const nf = $('#set-font')
  if (nf) ui.novelFontSize = Number(nf.value)
  const lh = $('#set-lineheight')
  if (lh) ui.novelLineHeight = Number(lh.value) * 10
  const words = $('#set-words')
  // 键必须是 wordsPerChapter（core/store.js:238 的唯一正主）。早先这里写
  // writing.words，滑杆 onchange 明明存好了，一点「保存界面」又多了个没人读的键。
  if (words) patch.writing = { wordsPerChapter: Number(words.value) }
  const mtc = $('#cfg-agent-max-tool-calls')
  if (mtc) {
    const n = Number(mtc.value)
    patch.agent = { maxToolCalls: Number.isFinite(n) && n > 0 ? Math.floor(n) : 0 }
  }
  return patch
}

function bindFooter() {
  const save = $('#btn-save-config')
  if (save && !save.onclick) {
    save.onclick = async () => {
      const st = $('#cfg-save-state')
      save.disabled = true
      try {
        unwrap(await api.patchConfig(collectSettingsPatch()))
        if (st) st.textContent = '已保存到 config.json'
        toast('设置已保存')
      } catch (e) {
        if (st) st.textContent = '保存失败'
        toast(`保存失败：${e.message}`, 'error')
      } finally {
        save.disabled = false
      }
    }
  }

  const reset = $('#btn-reset-config')
  if (reset && !reset.onclick) {
    reset.onclick = async () => {
      const ok = await askConfirm({
        title: '把设置恢复出厂',
        body: '会清掉所有通道的 API Key、账号与模型选择，全部回到出厂状态。书、正文、分镜都不受影响。有 key 的话先自己备份一份。',
        okText: '恢复出厂',
      })
      if (!ok) return
      // 「下次别再问」的记住项也一起清掉，否则点了恢复默认还是老样子
      try {
        for (const k of Object.keys(localStorage)) {
          if (k.startsWith('manju.noask.')) localStorage.removeItem(k)
        }
      } catch {
        /* 清不掉也不影响主流程 */
      }
      const r = await api.resetConfig()
      if (r && r.ok === false) return toast(r.error || '恢复失败', 'error')
      toast('已恢复出厂设置')
      const st = $('#cfg-save-state')
      if (st) st.textContent = '改动会自动保存'
      await loadAll().catch(() => {})
      // 主题/字号/圆角是写在 CSS 变量上的，叫 novel-mode 按新配置重刷一遍（不重载，正文不丢）
      window.dispatchEvent(new Event('manju:settings-reset'))
    }
  }
}

/** 把 config.agent.maxToolCalls 回填到设置面板（0/缺省 = 不限）。 */
function paintAgentLimits() {
  const el = $('#cfg-agent-max-tool-calls')
  if (!el) return
  const n = Number(cfgCache?.agent?.maxToolCalls)
  el.value = String(Number.isFinite(n) && n > 0 ? Math.floor(n) : 0)
}

async function loadAll() {
  cfgCache = unwrap(await api.getConfig())
  paintUi(cfgCache?.ui || {})
  paintWriting(cfgCache?.writing || {})
  paintAgentLimits()
  // paintLlm 自己会再取一次（它还要 llmList / 实时清单 / 免费标记），
  // 所以这里不传参数 —— 传了也会被它覆盖掉
  paintLlm().catch((e) => {
    const st = $('#llm-status')
    if (st) st.textContent = `读不出来：${e.message}`
  })
  paintAbout()
  renderDevCat()
}

// ────────────────────────────────────────────────────────── 用量页（2026-12-05）
//
// 与短剧模式 renderer/app.js 的 renderUsagePage 同一份逻辑、同一个数据文件
// （userdata/token-usage.jsonl）。两边都改的时候记得一起改 —— 排版与数字口径要一致。

function usageFmtNum(n) {
  const v = Number(n) || 0
  if (v >= 1e9) return (v / 1e9).toFixed(v >= 1e10 ? 0 : 1) + 'B'
  if (v >= 1e6) return (v / 1e6).toFixed(v >= 1e7 ? 0 : 1) + 'M'
  if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e4 ? 0 : 1) + 'K'
  return String(v)
}

function usageCardHtml(title, value, sub = '') {
  return `<div class="usage-card"><div class="usage-card-k">${title}</div><div class="usage-card-v">${value}</div>${sub ? `<div class="usage-card-s">${sub}</div>` : ''}</div>`
}

/** 金额按量级自适应小数位（同 app.js 的 usageMoney）。两位小数会把 0.000048 显示成 ¥0.00。 */
function usageMoneyHtml(v) {
  if (v == null) return '—'
  const n = Number(v)
  if (!Number.isFinite(n)) return '—'
  if (n === 0) return '¥0.00'
  if (n < 0.0001) return '<¥0.0001'
  if (n < 1) return '¥' + n.toFixed(4)
  return '¥' + n.toFixed(2)
}

function usageListHtml(title, rows, emptyText, wide) {
  const max = rows.reduce((m, r) => Math.max(m, r.total || 0), 0) || 1
  const body = rows.length
    ? rows
        .map(
          (r) => `<div class="usage-row">
            <div class="usage-row-name" title="${esc(r.label || r.key || '')}">${esc(r.label || r.key || '（未记录）')}</div>
            <div class="usage-row-bar"><i style="width:${Math.max(2, Math.round(((r.total || 0) / max) * 100))}%"></i></div>
            <div class="usage-row-val">${usageFmtNum(r.total)}</div>
            <div class="usage-row-cache">缓 ${r.cacheRate ?? 0}%</div>
          </div>`
        )
        .join('')
    : `<div class="usage-empty">${emptyText}</div>`
  return `<div class="usage-block${wide ? ' usage-block-wide' : ''}"><div class="usage-block-head"><span>${title}</span><span class="usage-block-n">${rows.length} 个</span></div>${body}</div>`
}

function usageChartHtml(hourly, days = 0) {
  const W = 1000
  const H = 200
  const padY = 14
  const DAY = 86400000
  const num = (v) => {
    const n = Number(v) || 0
    if (n >= 1e9) return (n / 1e9).toFixed(n % 1e9 ? 1 : 0) + 'B'
    if (n >= 1e6) return (n / 1e6).toFixed(n % 1e6 ? 1 : 0) + 'M'
    if (n >= 1e3) return (n / 1e3).toFixed(n % 1e3 ? 1 : 0) + 'K'
    return String(Math.round(n))
  }
  const two = (x) => String(x).padStart(2, '0')
  const head = (note) =>
    `<div class="usage-block-head"><span>趋势</span><span class="usage-block-n">${note}</span></div>`
  if (!hourly.length) {
    return `<div class="usage-block usage-block-wide">${head('')}<div class="usage-empty">这个时间范围还没有调用记录</div></div>`
  }

  // 横轴按真实时间铺满整个范围；中间没有记录的那些桶补 0 ——
  // 线要一直连下去，空闲时段贴着基线走（用户 m36365，照 DSH 的样子）。
  const now = Date.now()
  const startRaw = days > 0 ? now - days * DAY : hourly[0].t
  const end = days > 0 ? now : hourly[hourly.length - 1].t
  const bucket = days <= 1 ? 600000 : days <= 7 ? 3600000 : DAY
  const start = Math.floor(startRaw / bucket) * bucket
  const byT = new Map()
  for (const h of hourly) {
    const k = Math.floor(h.t / bucket) * bucket
    byT.set(k, (byT.get(k) || 0) + h.total)
  }
  const series = []
  for (let t = start; t <= end; t += bucket) series.push({ t, v: byT.get(t) || 0 })

  const peak = Math.max(...series.map((s) => s.v), 1)
  const pow = Math.pow(10, Math.floor(Math.log10(peak)))
  const rate = peak / pow
  const top = (rate <= 1 ? 1 : rate <= 2 ? 2 : rate <= 5 ? 5 : 10) * pow
  const spanMs = Math.max(end - start, 1)
  const x = (t) => Math.min(W, Math.max(0, ((t - start) / spanMs) * W))
  const y = (v) => H - padY - (Math.min(v, top) / top) * (H - padY * 2)
  const pts = series.map((s) => ({ t: s.t, v: s.v, x: x(s.t), y: y(s.v) }))

  // Catmull-Rom → 三次贝塞尔（DSH 那种圆滑折线）
  let line = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i]
    const p1 = pts[i]
    const p2 = pts[i + 1]
    const p3 = pts[i + 2] || p2
    const c1x = p1.x + (p2.x - p0.x) / 6
    const c1y = p1.y + (p2.y - p0.y) / 6
    const c2x = p2.x - (p3.x - p1.x) / 6
    const c2y = p2.y - (p3.y - p1.y) / 6
    line += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`
  }
  const area = `${line} L ${pts[pts.length - 1].x.toFixed(1)} ${H} L ${pts[0].x.toFixed(1)} ${H} Z`

  const ticks = [1, 2 / 3, 1 / 3, 0]
  const grid = ticks
    .map((f) => {
      const yy = (H - padY - f * (H - padY * 2)).toFixed(1)
      return `<line class="usage-grid-line" x1="0" y1="${yy}" x2="${W}" y2="${yy}"></line>`
    })
    .join('')
  const yaxis = ticks.map((f) => `<span>${num(top * f)}</span>`).join('')

  const stamp = (t) => {
    const d = new Date(t)
    return days > 1 ? `${two(d.getMonth() + 1)}-${two(d.getDate())}` : `${two(d.getHours())}:${two(d.getMinutes())}`
  }
  const total = hourly.reduce((s, h) => s + h.total, 0)
  const data = JSON.stringify(series.map((s) => ({ t: s.t, v: s.v })))

  return `<div class="usage-block usage-block-wide">
  <div class="usage-block-head"><span>趋势</span><span class="usage-block-n">峰值 ${num(peak)} · 累计 ${num(total)}</span></div>
  <div class="usage-chart-body">
    <div class="usage-yaxis">${yaxis}</div>
    <div class="usage-plot" data-points='${data}' data-start="${start}" data-end="${end}">
      <svg class="usage-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        ${grid}
        <path class="usage-area" d="${area}"></path>
        <path class="usage-line" d="${line}"></path>
        <line class="usage-guide" x1="0" y1="0" x2="0" y2="${H}" style="display:none"></line>
        <circle class="usage-hover-dot" r="5" style="display:none"></circle>
      </svg>
      <div class="usage-tip" hidden></div>
    </div>
  </div>
  <div class="usage-xaxis"><span>${stamp(start)}</span><span>${stamp(start + spanMs / 2)}</span><span>${stamp(end)}</span></div>
</div>`
}

/** 趋势图的悬停读数（用户 m36337）：跟着鼠标找最近的一个点，显示时间与 token。 */
function attachUsageHover(root) {
  if (!root) return
  const plot = root.querySelector('.usage-plot')
  if (!plot || plot.dataset.bound) return
  plot.dataset.bound = '1'
  const svg = plot.querySelector('svg')
  const tip = plot.querySelector('.usage-tip')
  const guide = plot.querySelector('.usage-guide')
  const dot = plot.querySelector('.usage-hover-dot')
  let pts = []
  try {
    pts = JSON.parse(plot.dataset.points || '[]')
  } catch {
    pts = []
  }
  if (!pts.length || !svg) return
  const start = Number(plot.dataset.start) || 0
  const end = Number(plot.dataset.end) || start + 1
  const W = 1000
  const H = 200
  const padY = 14
  const peak = Math.max(...pts.map((p) => p.v), 1)
  const pow = Math.pow(10, Math.floor(Math.log10(peak)))
  const rate = peak / pow
  const top = (rate <= 1 ? 1 : rate <= 2 ? 2 : rate <= 5 ? 5 : 10) * pow
  const yOf = (v) => H - padY - (Math.min(v, top) / top) * (H - padY * 2)
  const fmt = (v) => {
    const n = Number(v) || 0
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M'
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K'
    return String(Math.round(n))
  }
  const label = (t) => {
    const d = new Date(t)
    const two = (x) => String(x).padStart(2, '0')
    return `${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
  }

  const move = (ev) => {
    const r = plot.getBoundingClientRect()
    const frac = Math.min(1, Math.max(0, (ev.clientX - r.left) / Math.max(r.width, 1)))
    const tAt = start + frac * (end - start)
    let best = pts[0]
    for (const p of pts) if (Math.abs(p.t - tAt) < Math.abs(best.t - tAt)) best = p
    const xv = ((best.t - start) / Math.max(end - start, 1)) * W
    const yv = yOf(best.v)
    if (guide) {
      guide.setAttribute('x1', xv.toFixed(1))
      guide.setAttribute('x2', xv.toFixed(1))
      guide.style.display = ''
    }
    if (dot) {
      dot.setAttribute('cx', xv.toFixed(1))
      dot.setAttribute('cy', yv.toFixed(1))
      dot.style.display = ''
    }
    if (tip) {
      tip.hidden = false
      tip.innerHTML = `<b>${fmt(best.v)}</b><span>${label(best.t)}</span>`
      const px = (xv / W) * r.width
      tip.style.left = Math.min(Math.max(px, 60), r.width - 60) + 'px'
      tip.style.top = '6px'
    }
  }
  const leave = () => {
    if (tip) tip.hidden = true
    if (guide) guide.style.display = 'none'
    if (dot) dot.style.display = 'none'
  }
  plot.addEventListener('mousemove', move)
  plot.addEventListener('mouseleave', leave)
}




let usageBoundNovel = false


// 用量页自己刷：Agent 跑完一轮，人不该还要回去点「刷新」。
// 只在页面可见（宽高不为 0）且窗口在前台时刷，切走就安静。
let usagePollTimer = null
function ensureUsagePolling() {
  if (usagePollTimer) return
  usagePollTimer = setInterval(() => {
    if (document.visibilityState !== 'visible') return
    const host = document.querySelector('#usage-cards')
    if (!host || !host.isConnected) return
    if (!host.getBoundingClientRect().width) return
    renderUsagePage().catch(() => {})
  }, 4000)
}

let usageRenderSeq = 0

async function renderUsagePage() {
  // 只让最后一次渲染写 DOM：轮询与「切范围」会同时进来，晚到的旧结果不能覆盖新结果。
  const seq = ++usageRenderSeq
  ensureUsagePolling()
  const cards = document.querySelector('#usage-cards')
  if (!cards) return
  const rangeSel = document.querySelector('#usage-range')
  const modelSel = document.querySelector('#usage-model')

  if (!usageBoundNovel) {
    usageBoundNovel = true
    document.querySelector('#btn-usage-refresh')?.addEventListener('click', () => renderUsagePage().catch(() => {}))
    document.querySelector('#btn-usage-pricing')?.addEventListener('click', () => openPricingModalNovel().catch(() => {}))
    rangeSel?.addEventListener('change', () => renderUsagePage().catch(() => {}))
    modelSel?.addEventListener('change', () => renderUsagePage().catch(() => {}))
  }

  try {
    const r = await api.usagePath()
    const p = r?.data ?? r
    const el = document.querySelector('#usage-path')
    // 两个模式分开算，页面必须说清楚自己在算哪一边，否则用户会以为总数不对。
    if (el && typeof p === 'string') el.textContent = '数据目录：' + p + '（只统计小说项目的调用）'
  } catch {
    /* 路径拿不到不影响统计 */
  }

  const days = Number(rangeSel?.value ?? 1)
  const model = String(modelSel?.value ?? '')
  // 两个模式的用量分开算（用户 2026-12-05 要求）：这里永远只查小说项目。
  const mode = 'novel'
  let sum
  try {
    const r = await api.usageSummary({ days, model, mode })
    sum = r?.data ?? r
  } catch (e) {
    cards.innerHTML = `<div class="usage-empty">读不到用量数据：${esc(String(e?.message || e))}</div>`
    return
  }
  if (seq !== usageRenderSeq) return
  if (!sum || !sum.totals) return

  const t = sum.totals
  cards.innerHTML =
    usageCardHtml('请求数', t.requests.toLocaleString()) +
    usageCardHtml(
      '费用',
      usageMoneyHtml(t.cost),
      t.cost == null ? '未配置定价表' : t.costComplete === false ? '部分模型未定价' : ''
    ) +
    usageCardHtml('总 token', usageFmtNum(t.total)) +
    usageCardHtml('命中率', t.hitRate == null ? '—' : t.hitRate + '%') +
    usageCardHtml('入', usageFmtNum(t.input)) +
    usageCardHtml('出', usageFmtNum(t.output)) +
    usageCardHtml('缓', usageFmtNum(t.cached)) +
    usageCardHtml('写', '—', '未采集')

  try {
    const r30 = await api.usageSummary({ days: 30, model: '', mode })
    const s30 = r30?.data ?? r30
    const names = (s30?.byModel || []).map((m) => m.key).filter(Boolean)
    if (modelSel && names.length) {
      const cur = modelSel.value
      modelSel.innerHTML =
        '<option value="">全部模型</option>' +
        names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('')
      modelSel.value = names.includes(cur) ? cur : ''
    }
  } catch {
    /* 下拉填不上就保持原样 */
  }

  if (seq !== usageRenderSeq) return
  document.querySelector('#usage-chart').innerHTML = usageChartHtml(sum.hourly || [], days)
  attachUsageHover(document.querySelector('#usage-chart'))
  // 三块排版（2026-12-05 m28221，与 renderer/app.js 的 renderUsagePage 同口径）：
  // 一个项目（一本书）就一个会话，「会话」这一维恒等于「项目」，删掉。
  // 项目名长 → 整行；模型 / 供应商名字短 → 并排两列，不留空格子。
  document.querySelector('#usage-grid').innerHTML =
    usageListHtml('项目', sum.byProject || [], '调用时没有带项目上下文（老记录不带这一维）', true) +
    usageListHtml('模型', sum.byModel || [], '这个范围还没有调用记录') +
    usageListHtml('供应商', sum.byProvider || [], '这个范围还没有调用记录')
}
// 小说模式「定价表」弹层：逻辑与 renderer/app.js 的同名函数一致，
// 但用 querySelector（小说页是独立文档）+ 自己的 toast。
async function openPricingModalNovel() {
  const modal = document.querySelector('#modal-usage-pricing')
  const box = document.querySelector('#pricing-rows')
  if (!modal || !box) return

  let pricing = {}
  try {
    const r = await api.usagePricingGet()
    pricing = r?.data ?? r ?? {}
  } catch {
    pricing = {}
  }

  let names = []
  try {
    const r = await api.usageSummary({ days: 30, model: '', mode: 'novel' })
    const s = r?.data ?? r
    names = (s?.byModel || []).map((m) => m.key).filter(Boolean)
  } catch {
    names = []
  }
  if (!names.length) names = ['__default']

  const row = (key, label) => {
    const p = pricing[key] || {}
    // 2026-12-05 审计：key 是模型名、label 是它的人话标题，两者都来自接口/配置文件，
    // 一律过 esc —— 原来只把 `"` 换成 `&quot;`，正文位置等于不转义（存储型 XSS）。
    const k = esc(String(key))
    return `<div class="pricing-row">
      <div class="pricing-name" title="${k}">${esc(label)}</div>
      <input class="text-input pricing-in" data-key="${k}" data-f="in" type="number" step="0.01" min="0" placeholder="输入单价" value="${esc(p.in ?? '')}" />
      <input class="text-input pricing-out" data-key="${k}" data-f="out" type="number" step="0.01" min="0" placeholder="输出单价" value="${esc(p.out ?? '')}" />
    </div>`
  }

  box.innerHTML =
    `<div class="pricing-head"><span>模型</span><span>输入（元/百万）</span><span>输出（元/百万）</span></div>` +
    names.map((n) => row(n, n === '__default' ? '默认（未单列的模型）' : n)).join('') +
    (names.includes('__default') ? '' : row('__default', '默认（未单列的模型）'))

  const close = () => modal.classList.remove('show')
  document.querySelector('#pricing-cancel').onclick = close
  document.querySelector('#pricing-save').onclick = async () => {
    const next = {}
    for (const inp of box.querySelectorAll('input[data-key]')) {
      const key = inp.dataset.key
      const f = inp.dataset.f
      const v = String(inp.value || '').trim()
      if (!v) continue
      next[key] = next[key] || {}
      next[key][f] = Number(v)
    }
    try {
      const r = await api.usagePricingSave(next)
      if (r && r.ok === false) return toast(r.error || '保存失败', 'error')
      close()
      toast('定价表已保存')
      await renderUsagePage()
    } catch (e) {
      toast(String(e?.message || e), 'error')
    }
  }
  modal.classList.add('show')
}
