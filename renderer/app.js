/**
 * 许愿台 —— 渲染进程（卡牌流）
 *
 * 三块：左项目栏 / 中对话 / 右六类卡牌。
 * 每张卡都能展开编辑、重新生成（旧版进历史）、下载。
 */



const api = window.manju

// 主进程的 IPC 出口已经把错误翻成人话了；这里兜的是渲染进程自己 catch 到的异常，
// 它们还是原始的 Error.message，直接甩出去又是一串 JSON。
import { friendly } from './friendly.js'
import { esc, svgAsImg } from './esc.js'
import { sortProviders, sortLabels, sortLabelsBy, initialOf, pinyinInitial } from './sort.js'
import { curFileOf, pickPending, makeCheckpoint, checkpointResume, ownedCheckpoint, RENDER_BATCH_KINDS } from './resume.js'
import { mountBoard } from './board.js'
import { mountCutStudio } from './cut-studio.js'
import { createViewController } from './view-mode.js'
import { createMarketView } from './market-ui.js'
import { HOTKEY_DEFAULTS, resolveBindings } from './hotkeys.js'
import { renderRich } from './rich.js'
import { attachUserActions, attachAssistantActions } from './msg-actions.js'
import { sanitizeAssistantText } from './safe-text.js'
import { bindMemoryCat } from './memory-ui.js'
import { bindBillionCat } from './billion-ui.js'
import { bindCapabilityCat } from './capability-ui.js'
import { mountCapSide } from './cap-side.js'
import { installSubagents } from './subagent-ui.js'
import { installExpertTeam } from './expert-team-ui.js'
import { renderSkillPanes } from './skill-panes.js'
import { initModelPicker, mountModelPickers, syncModelPickers, openModelManager, pickedOf } from './model-picker.js'
import { bindAboutStorage } from './about-storage.js'
import { bindExpertsCat } from './experts-ui.js'
import { bindRemoteCat } from './remote-ui.js'
import { agentImagePayload, createAgentImageComposer, releaseAgentImages, renderAgentImages } from './agent-image-input.js'
import { initComposerIcons, installComposerRefs, refreshComposerContext } from './composer-refs.js'
// 语音输入（2026-12-25）：两个键（转文字 / 发语音）+ 历史气泡里的语音小卡。
import { initVoiceInput, renderAgentAudio } from './voice-input.js'
import { setTip } from './icons.js'
import { editRouteOf, normalizeEditRoute, editRouteLabel, EDIT_ROUTES } from '../core/edit-route.js'

/** 分组标记的显示名：★ 是「本地」组，'#' 是认不出首字母的杂项。 */
const groupLabel = (init) => (init === '★' ? '本机' : init === '#' ? '其他' : init)

const state = {
  config: null,
  paths: null,
  /** 中栏视图（2026-12-25）：'assets' 资产库 | 'board' 章板画布 | 'editor' 剪辑工作台。单一真相。 */
  viewMode: 'assets',
  /** 进剪辑工作台前是哪个视图：再点「剪辑台」/「返回」时回到它（不是固定回资产库）。 */
  lastPanesView: 'assets',
  /** 切走资产库时记下的滚动位置（元素被 hidden 后 Chromium 常把 scrollTop 抹 0）。 */
  assetsScroll: 0,
  project: null,
  projects: [],
  styles: [],
  tab: 'script',
  /**
   * 现在中间这个对话框是谁在用：'maker' 制作 Agent / 'editor' 剪辑师。
   *
   * 两个人状态各存各的（project.agent vs project.editor），工具表也各用各的。
   * 所以切换时不能只换个标题 —— 消息、模式、待确认动作全都要跟着换，
   * 否则会出现「切到剪辑师，却看到制作 Agent 的待确认按钮，一点就拆了 20 镜」。
   */
  who: 'maker',
  /**
   * Agent 预设名单（主进程 preset:list 的结果）：{ active, runners, items }。
   *
   * 「谁坐在导演旁边干活」从两个写死的按钮变成可配置的名单：设置页里能加、能改人设、
   * 能删，右上角下拉直接选。items[].runner 只有 maker / editor 两种 —— 循环只有两套，
   * 预设只换人格不换循环，所以这里不存任何执行逻辑，纯名单。
   */
  presets: { active: '', runners: [], items: [] },
  /**
   * 专家包（2026-12-19）：短剧模式自己那一份 —— { active, items }（主进程 expert:list('drama')）。
   * active 非空 = 现在用的是专家包（优先于 presets.active）；空串 = 没用专家包，走预设。
   */
  experts: { active: '', items: [] },
  /** 剪辑师的状态单独拉一份存着（project.editor 不在 project 顶层常驻，省得每次重读） */
  editorState: null,
  /** 当前在看哪一章。一张卡一集，七个标签都跟着它过滤。 */
  chapterId: '',
  /**
   * 三个标签各用一套选中集合。
   *
   * 原来角色卡和章节卡共用 state.sel，两者 id 都是 C01 这种形状 ——
   * 在章节页勾两章再切到角色页，工具栏会显示「选中 2」，可角色页明明一个都没勾。
   * 镜号（S01）、章号（C01）、角色号（CH01）混在一个集合里，计数永远得靠过滤，
   * 漏一处就露馅。分开存，谁也不用猜别人。
   */
  sel: new Set(),
  selChar: new Set(),
  /** 角色页字母分组里，哪些字母段被折叠了（默认全展开 = 空集合）。 */
  collapsedLetters: new Set(),
  /** 角色页里，同名多形态角色组（沈月×3 这种）哪些被折叠了（key = 角色名，默认全展开）。 */
  collapsedNames: new Set(),
  /**
   * 左栏章节树里，哪些章是展开的（默认只展开当前章）。
   *
   * 和 collapsedLetters 反过来记：章节树里「展开」是少数、「收起」是多数
   * （一本书几十上百章，全展开等于把左栏撑爆），所以存「开着的那些」更省。
   */
  treeOpen: new Set(),
  /** 章节导航整块是否已经做过「默认收起」（每次启动只做一次，之后听用户的）。 */
  treePanelInit: false,
  /**
   * 「默认展开当前章」这件事是不是已经做过了。
   *
   * 不能用 `treeOpen.size === 0` 判断 —— 用户把当前章收起之后集合就是空的，
   * 下一帧又会被自动展开（看起来像「章节树合不上」）。只做一次，之后听用户的。
   */
  treeInit: false,
  busy: false,
  /** 正在跑的批量任务类型：image / video / audio；null = 空闲 */
  taskKind: null,
  /** 内置模型清单（按 `类别:通道id` 索引） */
  builtinModels: {},
  /** 实时刷新拿到的清单，优先于内置 */
  modelFetch: {},
  /**
   * 「服务商现在还认哪些模型」（`类别:通道id` → {ids, meta, at, ok}）。
   *
   * 内置清单写死在代码里，服务商下架比发版快 —— 用户点开会发现自己选中的
   * 是一个三个月前就 404 的 id。这里存主进程探活的结果，取清单时它排第一。
   */
  modelLive: {},
  /** 实时清单附带的元信息（目前用来标 OpenRouter 的免费模型） */
  modelMeta: {},
  // 账号型渠道里哪些模型免费：{ 'llm:loomy-acct': { 'spark-x2.6': '限时免费' } }
  freeModels: {},
  /** 本地模型的风格昵称：文件名 → { name, note }（只影响显示，不影响出图） */
  modelNames: {},
  /** 待拆分的多形态角色统计 { roles, cards, names }（主进程算，见 flow:pendingFormIdentities） */
  migrateStats: null,
  /** 提示过的项目 id：同一次运行里每个项目只提示一次，别每次打开都弹 */
  migratePrompted: new Set(),
  /** 本地 ComfyUI 模型的能力表：{ 文件名: {arch, caps[], note} } */
  localTraits: {},
  /** 当前批量任务：{ kind, total, index, message, failed[], canceled } */
  task: null,
  modal: null, // { type, shotId }
  /** 最近一次拿到的本地服务状态（给启动按钮做互斥检查） */
  localServices: [],
  /** 剪辑通道的供应商清单（能看图的那些），启动时拉一次 */
  editProviders: [],
  /** 思考强度的档位表与每家支持情况（主进程 core/reasoning.js 是唯一真相）。 */
  reasoningMeta: null,
  /** 生图生态多选栏是否展开（2026-11-11）。不写 localStorage，跟折叠面板一致。 */
  ecoPanelOpen: false,
  /** 多会话（2026-12-21）：会话清单摘要 / 当前活动会话 / 正在跑的会话 id */
  sessions: [],
  activeSessionId: '',
  sessionRunning: [],
}

const $ = (sel) => document.querySelector(sel)
const el = (tag, cls, text) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text != null) n.textContent = text
  return n
}

/**
 * 重画滚动列表前记下位置，下一帧再还原。
 *
 * 这些列表都是 `box.innerHTML=''` 整块重建，重建后 scrollTop 归零 ——
 * 于是「滚到第 40 章点开、回来又弹回顶部」。数据量不大，不值得上虚拟列表，
 * 记一次 scrollTop 再写回去就够。
 *
 * 用 requestAnimationFrame 而不是在函数末尾手动还原：这些渲染函数里有好几个
 * 提前 return（空态、没项目、画布模式），逐个补还原点漏一个就是 bug；
 * rAF 在本次任务重建完 DOM、下一次绘制之前跑，一次覆盖所有出口。
 *
 * 原来贴底（在看最新）就继续贴底，否则回原位。差 < 24px 算贴底，
 * 跟 renderTaskBar 里那套判据一致：手抖和亚像素不至于被判成「翻上去了」。
 */
function holdScroll(box) {
  if (!box) return
  const top = box.scrollTop
  const pinned = box.scrollHeight - box.scrollTop - box.clientHeight < 24
  requestAnimationFrame(() => {
    box.scrollTop = pinned ? box.scrollHeight : top
  })
}

// ==================================================================== 中栏卡片编辑区
//
// 为什么这么做：卡片点开原来弹一个小窗，编辑区又窄又得来回关；
// 而中间那一大块（对话框）在编辑时根本用不上。现在点卡片 = 中栏顶替：
// 上面是标题和返回，中间是表单，下面是保存。
//
// 各卡片原来写进 `#card-modal-body` 的表单逻辑原样搬家 —— 只换「往哪块 DOM 里写」，
// 字段和保存逻辑一律不动，避免两套代码走样。

/** 当前在中栏里编辑的是哪张卡。null = 在对话模式。 */
let paneState = null

/**
 * 中栏章板（画布模式）的实例，init 里挂上。
 *
 * 为什么是 null 起手：renderCards 在 init 之前就可能被调用（打开项目时），
 * 那时章板还没挂，调用点得能安全跳过。
 */
let board = null
/** 剪辑工作台实例（renderer/cut-studio.js，2026-12-25）与三态视图协调器（renderer/view-mode.js）。 */
let cutStudio = null
let viewCtl = null

/** 中栏容器（各卡片的表单都往这里写）。 */
function paneBody() {
  return $('#pane-body')
}

/**
 * 进入卡片模式。
 * @param {object} st { type, chapterId, shotId, characterId, cardId, tab }
 * @param {string} title 顶栏标题
 * @param {object} opts { save, download, regen }
 */
function enterPane(st, title, opts = {}) {
  paneState = st
  state.modal = st // saveCardModal() 那套逻辑照旧读 state.modal
  $('#pane-title').textContent = title || ''
  $('#pane-body').innerHTML = ''
  $('#pane-status').textContent = ''
  $('#pane-version').style.display = 'none'
  $('#pane-version').innerHTML = ''

  // 底栏按钮：章节卡自己会塞两个，其它卡片用通用的「重新生成 / 下载 / 保存」。
  // 顺序很重要 —— 先把 .pane-card-actions 清空，再按需要重新建按钮，
  // 否则先取 #pane-save 再清空容器，拿到的是 null。
  const actions = $('#pane-card').querySelector('.pane-card-actions')
  actions.innerHTML = ''
  const mkBtn = (id, label, cls) => {
    const b = el('button', `btn ${cls}`, label)
    b.id = id
    actions.appendChild(b)
    return b
  }
  if (opts.regen) mkBtn('pane-regen', opts.regenLabel || '重新生成', 'ghost')
  if (opts.download) mkBtn('pane-download', '下载', 'ghost')
  if (opts.save !== false) mkBtn('pane-save', '保存', 'primary')
  const foot = $('#pane-card').querySelector('.pane-card-foot')
  // 没有可保存的东西（比如大纲卡还没大纲）就整条底栏让开，别留个点了会报错的按钮。
  foot.style.display = opts.save === false ? 'none' : ''
  if (opts.regen) $('#pane-regen').onclick = () => paneRegen()
  if (opts.download) {
    $('#pane-download').onclick = () => {
      const { type, shotId, characterId } = paneState ?? {}
      if (type === 'character' && characterId) return downloadCharacter(characterId)
      if (type && shotId) downloadCard(type, shotId)
    }
  }
  if (opts.save !== false) $('#pane-save').onclick = () => paneSave()

  $('#chat-pane').classList.add('card-mode')
  $('#pane-card').classList.add('show')
}

function exitPane() {
  paneState = null
  state.modal = null
  $('#pane-card').classList.remove('show')
  $('#chat-pane').classList.remove('card-mode')
  $('#pane-body').innerHTML = ''
  $('#pane-card').querySelector('.pane-card-actions').innerHTML = ''
}

/** 卡片模式里点保存：复用原来的 saveCardModal()，成功才退出。 */
async function paneSave() {
  const ok = await saveCardModal({ fromPane: true })
  if (ok) exitPane()
}

/**
 * 中栏里的「重新生成」：和卡片右上 ↻ 一个意思。
 *
 * 角色卡这条要特别注意：底栏原来挂的是「重新生成」，实际做的是
 * 「重画四张视图」—— 名字和动作对不上，用户点完以为会改描述、结果图重画了，
 * 看着就像「点了没用」。现在它改成**重写角色描述**（那才是描述类字段的本意），
 * 视图重画仍然在卡上各自的「重画」按钮里。
 */
async function paneRegen() {
  const st = paneState
  if (!st || !state.project) return
  if (st.type === 'chapter') return
  if (st.type === 'character' && st.characterId) return runCharacterProfile(st.characterId)
  if (st.shotId) return regenCard(st.type, st.shotId)
}

/**
 * 图标 —— 一律内联 SVG，不再用 ↻ / ＋ / × / ✎ 这些文字符号。
 * 文字符号在不同字体下粗细和基线都不一样，是「廉价感」的主要来源之一。
 *
 * 用法：icon('refresh') 返回一段 SVG 字符串，塞进按钮的 innerHTML。
 */
const ICONS = {
  refresh: '<path d="M20 11a8 8 0 1 0-.4 4M20 6v5h-5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  edit: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  settings:
    '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
  chevron: '<path d="M9 18l6-6-6-6"/>',
  up: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12"/>',
}

function icon(name, size = 14) {
  const body = ICONS[name] || ''
  return (
    `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" ` +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" ' +
    `aria-hidden="true">${body}</svg>`
  )
}

// 没有「大纲」这一步：分镜直接吃每一章的正文，中间少一层转述，细节丢得少。
// 台词 / 音频 / 字幕合成一张「台词」卡：三样东西都是同一批有台词的镜，
// 分开三个标签只是让人来回切。现在卡面上分三段一起显示，按钮也全放同一个工具栏。
const TABS = ['chapters', 'characters', 'script', 'lines', 'image', 'video', 'music', 'edit', 'suggest']
const TAB_LABEL = {
  chapters: '章节', characters: '角色', script: '剧本', lines: '台词',
  image: '图片', video: '视频', music: '音乐', edit: '剪辑', suggest: '剪辑建议',
}

// ==================================================================== 启动

async function boot() {
  try {
    // 第一件事只要配置；后面的 IPC 互不依赖，全部并发，
    // 不再一个接一个 await（之前 10 多个串行往返是启动慢的主因之一）。
    state.config = (await api.getConfig()).data
    const [
      pathsR, stylesR, builtin, liveSnap, ep, ec, nn, lt, rm,
    ] = await Promise.all([
      api.getPaths(),
      api.listStyles(),
      loadBuiltinModels(),
      api.liveModels().catch(() => null),
      api.editProviders().catch(() => null),
      api.enhanceConfig().catch(() => null),
      api.modelNicknames().catch(() => null),
      api.localModelTraits().catch(() => null),
      api.reasoningEfforts().catch(() => null),
    ])

    state.paths = pathsR.data ?? null
    state.styles = stylesR.data ?? []
    state.builtinModels = builtin
    // 上次探活拿到的实时清单（主进程存在 config.modelLive 里），先读出来；
    // 后面的进设置/启动探活会把它刷新。读不到就当没有，退回内置清单。
    if (liveSnap?.ok && liveSnap.data) state.modelLive = liveSnap.data
    // 剪辑通道的供应商（能看图的那些），设置页要按这个渲染下拉
    if (ep?.ok) state.editProviders = ep.data || []
    // 思考强度：efforts 是全部档位，support 是每家认哪几档
    if (rm?.ok) state.reasoningMeta = rm.data || null
    // 提升画质（本地补帧 + 超分）：能不能用、几档画幅、几个模型
    if (ec?.ok) state.enhanceConf = ec.data || null
    // 本地模型的风格昵称（只影响显示）
    if (nn?.ok) state.modelNames = nn.data || {}
    // 本地模型能干什么（文生图 / 图生图 / 转视角 / 控图）—— 下拉里标出来
    if (lt?.ok && Array.isArray(lt.data)) {
      state.localTraits = {}
      for (const t of lt.data) state.localTraits[t.file] = t
    }

    fillStyleSelects()
    await refreshProjects()
    bindEvents()
    // 子智能体入口要在 bindEvents 之后挂：它自己绑自己的按钮
    mountSubAgentBtn()
    expertTeam() // 专家团成员界面（默认隐藏，从「专家团队」卡点成员时打开）
    initTheme()
    // 配置里的 ui.* 才是用户真正的偏好（themeMode / themeColor / fontScale / radius），
    // 上面 initTheme() 只是按 localStorage 先把首帧压住，这里再把偏好覆盖上去。
    applyAppearanceFromConfig()
    initGlobalSearch()
    bindFocusFromCanvas()
    await restorePaneWidth()

    // 2026-12-04 书架改版：进短剧模式先停在书架，点项目卡才进创作区 ——
    // 与小说模式一致。不再自动 openProject(projects[0])（那是替人决定写哪本）。
    // 中栏的空态/项目内容都不用画：书架是 fixed 覆盖层，盖着它们。
    showShelf()
    renderShelf()

    // 2026-12-06 审计：短剧模式从来不读地址里的 ?project= —— 从主页、画布、
    // 或者任何外部链接带 id 进来，都停在书架，人以为链接坏了。
    // 这里认一次：id 在本机书架上就直接进那一本；不在就留一句话，不弹错。
    const wantId = new URLSearchParams(location.search).get('project') || ''
    if (wantId) {
      if (state.projects.some((p) => p.id === wantId)) await openProject(wantId)
      else toast('链接里那个项目不在这台电脑上（可能已经删了）', 'warn')
    }

    const renderSettingsSoon = () => {
      try { renderSettings() } catch (e) { console.warn('[settings] 延迟渲染失败：', e?.message || e) }
    }
    if (typeof requestIdleCallback === 'function') requestIdleCallback(renderSettingsSoon, { timeout: 1500 })
    else setTimeout(renderSettingsSoon, 80)

    // 首次启动（或者三个通道都没配好）就把向导顶上来，别让人对着九个标签发呆
    if (wizardNeeded()) openWizard()
  } catch (e) {
    fatal(friendly(e))
  }
}

// ---------------------------------------------------------------- 从画布跳过来

/**
 * 画布窗口双击某个节点 → 主进程把主窗口叫到前台，再推一条 main:focusTarget。
 * 这里负责「切到该去的标签 + 把那张卡滚到中间 + 闪一下」。
 *
 * 为什么不让画布自己改内容：画布只认 canvas.json（位置/便签/分组），
 * 业务数据的编辑入口全在主界面（卡片、工具栏、Agent）。能力只有一份，
 * 画布要编辑就得复制一遍全部逻辑 —— 那是分叉的开始。
 *
 * 项目不一致时先切项目：人可能开着 A 项目，画布却在 B 上双击。
 */
async function focusFromCanvas(payload) {
  const p = payload || {}
  const pid = String(p.projectId || '')
  if (!pid) return
  if (state.project?.id !== pid) {
    const exists = state.projects.some((x) => x.id === pid)
    if (!exists) return toast('画布对应的项目不在了', 'error')
    await openProject(pid)
  }
  if (p.chapterId && state.project?.chapters?.some((c) => c.id === p.chapterId)) {
    state.chapterId = p.chapterId
  }
  const tab = String(p.tab || 'chapters')
  goTab(tab)
  // goTab 只换标签；具体滚到哪张卡要等卡片画完（renderCards 是同步的，所以这里直接找）
  const cards = Array.from(document.querySelectorAll('#cards .card'))
  let target = null
  if (p.shotId) target = cards.find((c) => c.dataset.id === p.shotId)
  if (!target && p.chapterId) target = cards.find((c) => c.dataset.id === p.chapterId)
  if (!target && p.characterName) {
    const nm = String(p.characterName)
    target = cards.find((c) => c.dataset.castName === nm && !c.dataset.castForm)
      || cards.find((c) => c.dataset.castName === nm)
  }
  if (!target) {
    // 卡片可能被折叠（角色按字母/同名组收起来了）—— 展开后再找一次
    if (tab === 'characters') {
      state.collapsedLetters.clear()
      state.collapsedNames.clear()
      renderCards()
      const again = Array.from(document.querySelectorAll('#cards .card'))
      target = again.find((c) => c.dataset.castName === String(p.characterName || ''))
        || again.find((c) => c.dataset.id === String(p.shotId || p.chapterId || ''))
    }
  }
  if (!target) return toast('切到了项目，但没找到那一项（可能还没生成）', 'warn')
  target.scrollIntoView({ block: 'center', behavior: 'smooth' })
  target.classList.add('cast-flash')
  setTimeout(() => target.classList.remove('cast-flash'), 1200)
}

/** 订阅一次就够：主进程推的是「去哪」，不是持续状态。 */
let focusUnsub = null
function bindFocusFromCanvas() {
  if (focusUnsub || !api.onFocusTarget) return
  focusUnsub = api.onFocusTarget((payload) => {
    focusFromCanvas(payload).catch((e) => toast(e.message || '跳转失败', 'error'))
  })
}

/** 把各家通道的内置模型清单一次性拿到本地（没 key 也能点选）。 */
async function loadBuiltinModels() {
  const kinds = ['llm', 'image', 'video', 'tts', 'music']
  const out = {}
  const groups = state.config ? {
    llm: Object.keys(state.config.llm?.providers || {}),
    image: Object.keys(state.config.image?.providers || {}),
    video: Object.keys(state.config.video?.providers || {}),
    tts: Object.keys(state.config.tts?.providers || {}),
    music: Object.keys(state.config.music?.providers || {}),
  } : {}
  // 以前是 4 个 kind × 每个 provider 串行 await，几十次 IPC 排队；
  // 这些调用彼此无关，并发发出去，谁先回来谁先落。
  const jobs = []
  for (const kind of kinds) {
    for (const pid of groups[kind] || []) {
      jobs.push(api.builtinModels(kind, pid).then((r) => {
        if (r.ok && Array.isArray(r.data)) out[kind + ':' + pid] = r.data
      }).catch(() => {}))
    }
  }
  await Promise.all(jobs)
  return out
}

async function refreshProjects() {
  const r = await api.listProjects()
  const all = r.ok ? r.data : []
  /*
   * 只留短剧项目。
   *
   * 原来这里不过滤，而 boot() 直接 openProject(state.projects[0].id) —— 小说项目
   * 建得晚、排在列表最前面，于是短剧界面一开机就打开了某本小说：左栏写着「0 镜」，
   * 右边 Agent 栏显示的是写小说那边的对话（对话存在项目自己的 agent 里）。
   * 用户看到的现象就是「短剧模式的 agent 能看见小说模式的对话」，其实是开错了项目。
   *
   * 过滤放在这里而不是 boot 里：左栏项目列表、卡片、所有「projects[0]」的兜底
   * 都读这个数组，只改一处会漏。
   */
  state.projects = all.filter((p) => (p.mode || 'drama') === 'drama')
  renderProjectList()
}

function fillStyleSelects() {
  // 「新建项目」和「导入 TXT」两个弹层各有一个风格下拉，吃同一份清单 ——
  // 哪个在页面上就填哪个（index.html 改版时少一个也不报错）。
  for (const id of ['#new-style', '#in-style']) {
    const sel = $(id)
    if (!sel) continue
    sel.innerHTML = ''
    for (const s of state.styles) {
      const o = el('option')
      o.value = s.id
      o.textContent = s.label
      sel.appendChild(o)
    }
  }
}

function renderProjectList() {
  // 2026-12-04 书架改版：左栏的 #project-list 已搬进书架（#shelf-grid）。
  // 这里保留函数名（openProject / refreshProjects 都还在调它），改成只刷书架。
  // 想看老版左栏列表的实现，翻 index.html.v1-shelf.bak / app.js.v1-shelf.bak。
  renderShelf()
}

/** 相对时间。书架上看的是「哪本最近动过」，精确到分钟没意义。 */
function ago(ts) {
  const t = Number(ts) || 0
  if (!t) return '还没动过'
  const d = Date.now() - t
  if (d < 60000) return '刚刚'
  if (d < 3600000) return `${Math.floor(d / 60000)} 分钟前`
  if (d < 86400000) return `${Math.floor(d / 3600000)} 小时前`
  if (d < 86400000 * 30) return `${Math.floor(d / 86400000)} 天前`
  return new Date(t).toLocaleDateString('zh-CN')
}

/**
 * 书架：短剧模式的项目列表（2026-12-04 从左栏搬过来，与小说模式同款）。
 *
 * 结构 / 类名照抄 novel-mode.js 的 renderShelf()，样式照抄 novel-mode.css ——
 * 两个模式的项目界面必须长得一模一样，用户就是这么要求的。
 * 卡片数据差异：短剧项目显示「镜数」而不是「章数·万字」。
 */
function renderShelf() {
  const grid = $('#shelf-grid')
  if (!grid) return
  // 回收站占用同一个网格：这时候别用书架数据把它覆盖掉。
  if (shelfView === 'trash') return
  grid.innerHTML = ''
  const list = state.projects || []
  // 勾选里可能留着已经删掉的 id：每画一次都跟当前列表对一遍
  const ids = new Set(list.map((p) => String(p.id)))
  for (const k of [...shelfPicked]) if (!ids.has(k)) shelfPicked.delete(k)

  if (!list.length) {
    // 空态只留一句话。原来这里还摆「新建项目」「导入 TXT」两个按钮，
    // 2026-12-06 用户 m31910 指着它们说「这两条不要了」—— 左栏已经有同样的入口，
    // 中间再放一遍是重复的，而且那条绿色主按钮比左栏还显眼，看着像另一套导航。
    const d = el('div', 'shelf-empty')
    d.appendChild(el('p', 're-title', '还没有项目'))
    d.appendChild(el('p', 're-sub', '用左边的「新建项目」或「导入 TXT」开一本'))
    grid.appendChild(d)
    paintShelfControls()
    return
  }
  for (const p of list) {
    const card = el('button', 'book-card')
    card.type = 'button'
    card.dataset.id = p.id
    card.appendChild(el('div', 'book-card-title', p.title || p.id))
    card.appendChild(el('div', 'book-card-author', p.id))
    card.appendChild(el('div', 'book-card-stats',
      `${p.shotCount ?? p.shots?.length ?? 0} 镜`))
    const foot = el('div', 'book-card-foot')
    foot.appendChild(el('span', '', ago(p.updatedAt || p.createdAt)))
    const del = el('button', 'book-card-del', '删掉')
    del.type = 'button'
    del.onclick = (e) => { e.stopPropagation(); deleteProjectConfirm(p) }
    foot.appendChild(del)
    card.appendChild(foot)
    card.onclick = () => {
      // 选择模式下点卡片是「勾上」，不然就是打开这本书
      if (shelfPicking) toggleShelfCardPick(p.id)
      else enterFromShelf(p.id)
    }
    grid.appendChild(card)
    // 2026-12-04 用户要求：书架卡片不放图片（小说模式书架也是纯文字卡片）。
  }
  paintShelfControls()
}

/**
 * 书架上勾中的项目 id（短剧模式这一份；小说模式在 novel-mode.js 里有自己的一份）。
 *
 * 2026-12-06 用户 m32057 要批量删；m32164 指出「不要加在卡片下面，加在我框起来的地方，
 * 上面是全选、取消全选，下面是删除，把卡片上的去掉」——
 * 所以三个动作全在左栏（#btn-shelf-all / #btn-shelf-none / #btn-shelf-del），
 * 卡片上不再挂任何勾标；`shelfPicked` 只由「全选 / 取消全选」改写。
 */
const shelfPicked = new Set()

/**
 * 「单选」模式（2026-12-06 用户 m32501：书架平时点卡片是打开，没法只挑一张）。
 *
 * 打开之后点卡片 = 勾/取消勾，左栏那个按钮从「单选」变成「退出」；
 * 退出时清空勾选 —— 免得下次进来还留着上次勾的书。
 */
let shelfPicking = false

function setShelfPicking(on) {
  shelfPicking = !!on
  if (!shelfPicking) shelfPicked.clear()
  const shelf = $('#shelf')
  if (shelf) shelf.classList.toggle('picking', shelfPicking)
  paintShelfControls()
}

function toggleShelfCardPick(id) {
  const k = String(id)
  if (shelfPicked.has(k)) shelfPicked.delete(k)
  else shelfPicked.add(k)
  paintShelfControls()
}

function shelfSelectAll() {
  // 不先进选择模式也能点全选（用户 m32544）：点了就顺手进模式，免得勾上了却看不出来
  if (!shelfPicking) setShelfPicking(true)
  for (const c of document.querySelectorAll('#shelf-grid .book-card')) {
    shelfPicked.add(String(c.dataset.id))
  }
  paintShelfControls()
}

function shelfSelectNone() {
  shelfPicked.clear()
  paintShelfControls()
}

/**
 * 重画左栏三个批量按钮 + 卡片上的选中描边。
 *
 * 按钮只在书架页存在（novel-mode.html / index.html 各一份）；找不到就什么都不做，
 * 这样同一个函数在两个页面都能直接用。
 */
function paintShelfControls() {
  const grid = $('#shelf-grid')
  if (!grid) return
  for (const card of grid.querySelectorAll('.book-card')) {
    card.classList.toggle('picked', shelfPicked.has(String(card.dataset.id)))
  }
  const total = grid.querySelectorAll('.book-card').length
  const n = shelfPicked.size

  const all = $('#btn-shelf-all')
  const none = $('#btn-shelf-none')
  const del = $('#btn-shelf-del')
  const label = $('#btn-shelf-del-label')
  const pick = $('#btn-shelf-pick')
  if (pick) {
    // 全选 / 取消全选 / 删除 这三样只在选择模式下才有意义，平时置灰
    if (!pick.dataset.bound) {
      pick.dataset.bound = '1'
      pick.onclick = () => setShelfPicking(!shelfPicking)
    }
    const pl = $('#btn-shelf-pick-label')
    if (pl) pl.textContent = shelfPicking ? '退出' : '单选'
    pick.classList.toggle('on', shelfPicking)
  }
  if (all) {
    all.disabled = total === 0 || n >= total
    if (!all.dataset.bound) {
      all.dataset.bound = '1'
      all.onclick = () => shelfSelectAll()
    }
  }
  if (none) {
    none.disabled = n === 0
    if (!none.dataset.bound) {
      none.dataset.bound = '1'
      none.onclick = () => shelfSelectNone()
    }
  }
  if (del) {
    del.disabled = n === 0
    if (!del.dataset.bound) {
      del.dataset.bound = '1'
      del.onclick = () => deleteShelfPicked()
    }
  }
  if (label) label.textContent = n ? `删除选中（${n}）` : '删除选中'
}

/** 批量删项目。一个个删，删不掉的单独报出来，不因为一个失败就全停。 */
async function deleteShelfPicked() {
  const ids = [...shelfPicked]
  if (!ids.length) return
  const list = state.projects || []
  const nameOf = (id) => list.find((p) => String(p.id) === String(id))?.title || id
  const ok = await askConfirm({
    title: ids.length === 1 ? `删掉项目「${nameOf(ids[0])}」？` : `删掉这 ${ids.length} 个项目？`,
    desc: `${ids.slice(0, 6).map(nameOf).join('、')}${ids.length > 6 ? ` 等 ${ids.length} 个` : ''}\n`
      + '会一起挪进回收站，想找回就在书架左栏的回收站里还原。',
    okText: ids.length === 1 ? '挪进回收站' : `挪进回收站 ${ids.length} 个`,
    danger: true,
  })
  if (!ok) return

  const wasOpen = ids.some((id) => String(state.project?.id) === String(id))
  const fails = []
  let done = 0
  for (const id of ids) {
    try {
      const r = await api.deleteProject(id)
      if (r?.ok === false) fails.push(`${nameOf(id)}：${r.error || '删不掉'}`)
      else done += 1
    } catch (e) {
      fails.push(`${nameOf(id)}：${e.message || e}`)
    }
  }
  shelfPicked.clear()
  await refreshProjects()
  if (wasOpen) {
    state.project = null
    state.sel.clear()
    state.selChar.clear()
    state.chapterId = ''
    showShelf()
    renderHeader()
    renderMessages()
    renderTabs()
    renderToolbar()
    renderCards()
  }
  renderShelf()
  if (fails.length) toast(`删了 ${done} 个，${fails.length} 个没删掉：${fails[0]}`, 'error')
  else toast(done > 1 ? `删掉了 ${done} 个项目` : `删掉了「${nameOf(ids[0])}」`)
}

/* ------------------------------------------------------------------ 回收站 */

/**
 * 回收站（2026-12-06，用户 m32307）。
 *
 * 「删掉的项目都先进回收站，从回收站清除才是真删」——所以书架上所有删除
 * （单张卡片的「删掉」、批量「删除选中」）现在都只挪进 `.trash/`，
 * 这里才提供「还原 / 彻底清除」。两种模式各有一份，布局与书架同款。
 */
let shelfView = 'shelf'
const trashPicked = new Set()
let trashItems = []

/** 字节 → 人能读的大小。 */
function fmtBytes(n) {
  const v = Number(n) || 0
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(0)} KB`
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** 左栏按「书架 / 回收站」两套动作切换显隐。 */
function applyShelfChrome() {
  const trash = shelfView === 'trash'
  const shelf = $('#shelf')
  if (shelf) shelf.classList.toggle('in-trash', trash)
  for (const sel of ['#btn-shelf-new', '#btn-shelf-import', '#btn-shelf-recognize', '#btn-shelf-trash']) {
    const n = $(sel)
    if (n) n.hidden = trash
  }
  const bulk = document.querySelector('#shelf .rail-bulk')
  if (bulk) bulk.hidden = trash
  const tnav = $('#rail-trash-nav')
  if (tnav) tnav.hidden = !trash
  const head = $('#trash-head')
  if (head) head.hidden = !trash
}

async function openShelfTrash() {
  shelfView = 'trash'
  trashPicked.clear()
  applyShelfChrome()
  await refreshTrash()
}

function closeShelfTrash() {
  shelfView = 'shelf'
  trashPicked.clear()
  applyShelfChrome()
  renderShelf()
}

async function refreshTrash() {
  const grid = $('#shelf-grid')
  let items = []
  let size = 0
  try {
    // IPC 回的是 { ok, data }（preload 的 call 不拆壳），两种形状都认
    const raw = await api.trashList()
    const d = raw?.data ?? raw ?? {}
    items = d.items || []
    size = d.size || 0
  } catch (e) {
    toast(`读不到回收站：${e.message || e}`, 'error')
  }
  trashItems = items
  const alive = new Set(items.map((x) => x.entry))
  for (const k of [...trashPicked]) if (!alive.has(k)) trashPicked.delete(k)
  if (grid) {
    grid.innerHTML = ''
    if (!items.length) {
      const d = el('div', 'shelf-empty')
      d.appendChild(el('p', 're-title', '回收站是空的'))
      d.appendChild(el('p', 're-sub', '书架上删掉的项目会先放到这里，随时能还原'))
      grid.appendChild(d)
    } else {
      for (const it of items) {
        const card = el('button', 'book-card trash-card')
        card.type = 'button'
        card.dataset.entry = it.entry
        card.appendChild(el('div', 'book-card-title', it.title || it.id))
        card.appendChild(el('div', 'book-card-author', it.id))
        const stats = it.mode === 'novel'
          ? `${it.chapterCount} 章${it.words ? ` · ${(it.words / 10000).toFixed(1)} 万字` : ''}`
          : `${it.shotCount} 镜`
        card.appendChild(el('div', 'book-card-stats', stats))
        const foot = el('div', 'book-card-foot')
        foot.appendChild(el('span', '', it.broken ? '文件不完整' : `删于 ${ago(it.trashedAt)}`))
        card.appendChild(foot)
        card.onclick = () => {
          const k = String(it.entry)
          if (trashPicked.has(k)) trashPicked.delete(k)
          else trashPicked.add(k)
          paintTrashControls()
        }
        grid.appendChild(card)
      }
    }
  }
  const head = $('#trash-head')
  if (head) {
    head.textContent = items.length
      ? `回收站 · ${items.length} 个项目 · ${fmtBytes(size)}　（勾上要处理的，再用左边按钮）`
      : ''
  }
  paintTrashControls()
}

function paintTrashControls() {
  const grid = $('#shelf-grid')
  if (grid && shelfView === 'trash') {
    for (const card of grid.querySelectorAll('.book-card')) {
      card.classList.toggle('picked', trashPicked.has(String(card.dataset.entry)))
    }
  }
  const total = trashItems.length
  const n = trashPicked.size
  const all = $('#btn-trash-all')
  const none = $('#btn-trash-none')
  const back = $('#btn-trash-back')
  const restore = $('#btn-trash-restore')
  const purge = $('#btn-trash-purge')
  if (all) {
    all.disabled = total === 0 || n >= total
    if (!all.dataset.bound) {
      all.dataset.bound = '1'
      all.onclick = () => {
        for (const it of trashItems) trashPicked.add(String(it.entry))
        paintTrashControls()
      }
    }
  }
  if (none) {
    none.disabled = n === 0
    if (!none.dataset.bound) {
      none.dataset.bound = '1'
      none.onclick = () => {
        trashPicked.clear()
        paintTrashControls()
      }
    }
  }
  if (back) {
    if (!back.dataset.bound) {
      back.dataset.bound = '1'
      back.onclick = () => closeShelfTrash()
    }
  }
  if (restore) {
    restore.disabled = n === 0
    if (!restore.dataset.bound) {
      restore.dataset.bound = '1'
      restore.onclick = () => restoreTrashPicked()
    }
    const l = $('#btn-trash-restore-label')
    if (l) l.textContent = n ? `还原（${n}）` : '还原'
  }
  if (purge) {
    purge.disabled = n === 0
    if (!purge.dataset.bound) {
      purge.dataset.bound = '1'
      purge.onclick = () => purgeTrashPicked()
    }
    const l = $('#btn-trash-purge-label')
    if (l) l.textContent = n ? `彻底清除（${n}）` : '彻底清除'
  }
}

/** 还原：勾中的项目搬回书架（id 撞了就自动换一个，不覆盖）。
 *  update: 输入框宽度  */
async function restoreTrashPicked() {
  const entries = [...trashPicked]
  if (!entries.length) return
  const nameOf = (e) => trashItems.find((x) => String(x.entry) === String(e))?.title || e
  const ok = await askConfirm({
    title: entries.length === 1 ? `还原「${nameOf(entries[0])}」？` : `还原这 ${entries.length} 个项目？`,
    desc: `${entries.slice(0, 6).map(nameOf).join('、')}${entries.length > 6 ? ' 等' : ''}\n会原样回到书架，进度、图、视频都在。`,
    okText: '还原',
  })
  if (!ok) return
  let done = 0
  const fails = []
  for (const e of entries) {
    try {
      const r = await api.trashRestore(e)
      if (r?.ok === false) fails.push(`${nameOf(e)}：${r.error || '还原失败'}`)
      else done += 1
    } catch (err) {
      fails.push(`${nameOf(e)}：${err.message || err}`)
    }
  }
  trashPicked.clear()
  await refreshProjects()
  await refreshTrash()
  if (done) toast(done > 1 ? `还原了 ${done} 个项目` : `还原了「${nameOf(entries[0])}」`)
  if (fails.length) toast(`${fails.length} 个没还原：${fails[0]}`, 'error')
}

/** 彻底清除：真删。确认框里把「删了就没了」说在明面上。 */
async function purgeTrashPicked() {
  const entries = [...trashPicked]
  if (!entries.length) return
  const nameOf = (e) => trashItems.find((x) => String(x.entry) === String(e))?.title || e
  const ok = await askConfirm({
    title: entries.length === 1 ? `彻底清除「${nameOf(entries[0])}」？` : `彻底清除这 ${entries.length} 个项目？`,
    desc: `${entries.slice(0, 6).map(nameOf).join('、')}${entries.length > 6 ? ' 等' : ''}\n`
      + '这一步之后图、视频、音频、原文就真的没了，回收站里也找不回来。',
    okText: entries.length === 1 ? '彻底清除' : `彻底清除 ${entries.length} 个`,
    danger: true,
  })
  if (!ok) return
  let done = 0
  const fails = []
  for (const e of entries) {
    try {
      await api.trashPurge(e)
      done += 1
    } catch (err) {
      fails.push(`${nameOf(e)}：${err.message || err}`)
    }
  }
  trashPicked.clear()
  await refreshTrash()
  if (done) toast(done > 1 ? `清除了 ${done} 个项目` : '已彻底清除')
  if (fails.length) toast(`${fails.length} 个没清掉：${fails[0]}`, 'error')
}

/** 书架 ⇄ 创作区 的切换。书架是 fixed 覆盖层，hidden 一个开关就够。 */
function showShelf() {
  const shelf = $('#shelf')
  if (shelf) shelf.hidden = false
  renderTabs() // 书架盖着也要把左栏角标算好，回来时是现成的
}
function hideShelf() {
  const shelf = $('#shelf')
  if (shelf) shelf.hidden = true
}
/** 点书架卡片 → 进创作区。所有入口（卡片、新建、导入）最后都走 openProject。 */
async function enterFromShelf(id) {
  hideShelf()
  await openProject(id)
}

/**
 * 书架上的「识别小说」：识别是往项目里加章节卡，书架上没有当前项目，
 * 所以先弹一个项目选择，选完进项目再走原来的 recognizeNovel()。
 * 只有一个项目时不弹 —— 没得选还弹框是骚扰。
 */
async function shelfRecognize() {
  const list = state.projects || []
  if (!list.length) {
    toast('还没有项目。先「新建项目」或「导入 TXT」，再识别小说', 'warn')
    return
  }
  if (list.length === 1) {
    await enterFromShelf(list[0].id)
    recognizeNovel()
    return
  }
  const modal = $('#modal-shelf-rec')
  const box = $('#shelf-rec-list')
  if (!modal || !box) return
  box.innerHTML = ''
  for (const p of list) {
    const row = el('button', 'shelf-rec-item')
    row.type = 'button'
    row.appendChild(el('span', '', p.title || p.id))
    row.appendChild(el('span', 'book-card-stats',
      `${p.shotCount ?? p.shots?.length ?? 0} 镜`))
    row.onclick = async () => {
      modal.classList.remove('show')
      await enterFromShelf(p.id)
      recognizeNovel()
    }
    box.appendChild(row)
  }
  // 注意：.modal 的显隐靠 .show 类（style.css:1716 display:none → grid），
  // 不是 hidden 属性 —— 这里和小说模式的弹层保持同一套开关方式。
  modal.classList.add('show')
}

/**
 * 左栏章节树。
 *
 * 和「章节」标签的区别：标签里是完整卡片（正文摘录、进度条、展开按钮），
 * 这里是导航条 —— 一个章名 + 这一章几个镜头，点一下就到。
 *
 * 只画**当前章**的镜头。一本 108 章的书把全书镜头铺进来会滚到手酸，
 * 而「我要找第 5 章第 3 镜」这个需求本来就该先选章。
 *
 * 没项目 / 没章节时整块 hidden，不占左栏高度。
 */
function renderChapterTree() {
  const wrap = $('#rail-tree-wrap')
  const box = $('#chapter-tree')
  if (!wrap || !box) return
  const p = state.project
  const chapters = p?.chapters ?? []
  // 2026-12-04 改版：章节树收进「章节」标签页，别的标签一律收起。
  // renderCards 是所有状态变化的共同出口，守卫放这里一处就够。
  if (state.tab !== 'chapters') {
    wrap.hidden = true
    return
  }
  if (!p || !chapters.length) {
    wrap.hidden = true
    box.innerHTML = ''
    return
  }
  wrap.hidden = false
  // 默认收起（用户 m32265）：一进「章节」标签只看见一条 18px 的「章节导航 + 」，
  // 想看树再点。原来默认铺开，108 章的时候左栏被这条导航吃掉半截。
  // 只做一次：用户自己点开之后再 render 不许又收回去。
  if (!state.treePanelInit) {
    state.treePanelInit = true
    wrap.classList.add('collapsed')
    const tg = $('#btn-toggle-tree')
    if (tg) {
      tg.textContent = '+'
      tg.title = '展开章节树'
    }
  }
  holdScroll(box)
  box.innerHTML = ''

  const cur = currentChapter()
  const openIds = state.treeOpen instanceof Set ? state.treeOpen : (state.treeOpen = new Set())
  // 默认展开当前章：打开软件就能看见「这一章有哪些镜」，不用先点一下。
  //
  // 这里**只能做一次**。原来写的是 `if (cur && !openIds.size)`，意思是「集合空
  // 就补上当前章」—— 于是用户把当前章收起（集合变空）之后，下一次 render 又
  // 把它加回来，看上去就是「点了一下、闪一下、又展开了，根本合不上」。
  // 140 镜的章节表现成「一进画布就铺满整条左栏、滚到手酸」，就是这个 bug。
  // 现在用 state.treeInit 记「默认展开已经做过了」，之后完全听用户的。
  if (cur && !state.treeInit) {
    state.treeInit = true
    /* 默认收起：不自动展开当前章 */
  }

  for (const c of chapters) {
    const isCur = cur?.id === c.id
    const shots = (p.shots ?? []).filter((s) => (s.chapterId || c.id) === c.id)
    const open = openIds.has(c.id)

    const chBox = el('div', 'tree-ch' + (open ? ' open' : ''))
    const row = el('div', 'tree-ch-row' + (isCur ? ' active' : ''))
    row.title = `${c.id} ${c.name}` + (c.chars ? ` · ${c.chars} 字` : '')
    row.appendChild(el('span', 'tree-ch-caret', '▶'))
    row.appendChild(el('span', 'tree-ch-name', c.name || c.id))
    row.appendChild(el('span', 'tree-ch-n', shots.length ? String(shots.length) : ''))
    row.onclick = () => {
      // 点章名 = 切到这一章 + 展开/收起它的镜头
      if (open) openIds.delete(c.id)
      else openIds.add(c.id)
      if (isCur) {
        // 已经是当前章，只切折叠状态，别把中栏重画一遍
        renderChapterTree()
        return
      }
      state.chapterId = c.id
      state.sel.clear()
      renderHeader()
      renderTabs()
      renderToolbar()
      renderCards()
      renderChapterTree()
    }
    chBox.appendChild(row)

    const shotsBox = el('div', 'tree-shots')
    if (!shots.length) {
      shotsBox.appendChild(el('div', 'tree-empty', '还没拆镜'))
    } else {
      for (const s of shots) {
        const sid = String(s.id)
        const desc = String(s.desc || s.title || s.action || '').trim()
        const line = el('div', 'tree-shot')
        line.title = `${sid}${desc ? ' · ' + desc : ''}`
        line.appendChild(el('span', 'tree-shot-id', sid))
        line.appendChild(el('span', 'tree-shot-desc', desc || '（没写画面）'))
        line.onclick = () => {
          // 点镜头 = 切到剧本标签并滚到那一镜。和画布双击走同一条路。
          if (state.tab !== 'script') goTab('script')
          const cards = Array.from(document.querySelectorAll('#cards .card'))
          const target = cards.find((x) => x.dataset.id === sid)
          if (!target) return toast('这一镜的卡还没画出来，先切到剧本标签看看', 'warn')
          target.scrollIntoView({ block: 'center', behavior: 'smooth' })
          target.classList.add('cast-flash')
          setTimeout(() => target.classList.remove('cast-flash'), 1200)
        }
        shotsBox.appendChild(line)
      }
    }
    chBox.appendChild(shotsBox)
    box.appendChild(chBox)
  }
}

/** 改项目名。 */
async function renameProject(p) {
  const next = await askText({ title: '新的项目名', value: p.title || p.id })
  if (next == null) return
  const title = next.trim()
  if (!title || title === p.title) return
  const r = await api.patchProject(p.id, { title })
  if (!r.ok) return toast(r.error, 'error')
  await refreshProjects()
  if (state.project?.id === p.id) {
    state.project.title = title
    renderHeader()
  }
  toast('改名为「' + title + '」')
}

/** 删项目：二次确认，目录一起清。 */
async function deleteProjectConfirm(p) {
  const ok = await askConfirm({
    title: `删掉项目「${p.title || p.id}」？`,
    desc: '它的图、视频、音频、原文会一起挪进回收站（书架左栏进去就能还原）。\n'
      + '回收站里点「彻底清除」才是真删。\n'
      + '（如果这个项目放在你自己选的文件夹里、那文件夹还装着别的东西，'
      + '那只会动软件自己建的那些，你自己的文件一个都不动。）',
    okText: '挪进回收站',
    danger: true,
  })
  if (!ok) return
  const r = await api.deleteProject(p.id)
  if (!r.ok) return toast(r.error, 'error')
  const wasOpen = state.project?.id === p.id
  await refreshProjects()
  if (wasOpen) {
    state.project = null
    state.sel.clear()
    state.selChar.clear()
    state.chapterId = ''
    // 2026-12-04 书架改版：删掉正在看的项目不再自动开下一个 —— 回书架，
    // 让人自己挑。自动 openProject(projects[0]) 是替人决定写哪本。
    showShelf()
    renderShelf()
    renderHeader()
    renderMessages()
    renderTabs()
    renderToolbar()
    renderCards()
  }
  toast('删掉了「' + (p.title || p.id) + '」')
  // 2026-12-06：项目文件夹里如果本来还装着用户自己的东西（照片/文档），
  // 主进程只删软件自己造的文件、保留文件夹本身，并把数量带回来。
  // 不说一声的话，用户会以为文件夹也没了，或者反过来以为删漏了。
  const kept = r.data?.keptForeign
  if (typeof kept === 'number' && kept > 0) {
    toast(`这个文件夹里还有 ${kept} 项是你自己的文件，已经原样留着，没有删`, 'info')
  }
}

async function openProject(id) {
  const r = await api.readProject(id)
  if (!r.ok) return toast(r.error, 'error')
  // 2026-12-04 书架改版：任何路径进项目（点卡片/新建/导入/画布跳转）
  // 都先把书架收起来 —— openProject 是所有入口的共同出口。
  hideShelf()
  state.project = r.data
  void refreshComposerContext() // 换项目后立刻刷一次上下文环
  // 多会话：换项目时把上一本的会话状态清掉，下面按新项目重新拉
  state.activeSessionId = String(state.project?.agent?.activeSessionId || 'main')
  state.sessions = []
  state.sessionRunning = []
  agentBusy = false
  closeSessionMenu()
  // 子智能体按项目筛：换了项目就得重数，否则按钮上还是上一本的数字
  subAgentRef?.refresh?.()
  // 告诉主进程「现在打开的是这个项目」——本机 MCP 服务按项目建工具上下文，
  // 换项目不重建的话，外部客户端拿到的还是上一个项目的 id。
  api.mcpSetActiveProject?.(state.project.id)?.catch?.(() => {})
  state.sel.clear()
  state.selChar.clear()
  // 换项目时回到第一章。不同项目的章 id 都是 C01，不能沿用。
  state.chapterId = state.project.chapters?.[0]?.id ?? ''
  // 章节树的展开状态也得重来：两个项目的章 id 都是 C01 这种，沿用旧集合会
  // 直接命中新项目的同名章；treeInit 不重置的话，新项目的当前章永远不会被
  // 默认展开（用户会看到一棵全收起的树，还得自己点开）。
  state.treeOpen = new Set()
  state.treeInit = false
  renderProjectList()
  renderHeader()
  renderMessages()
  renderTabs()
  renderToolbar()
  renderCards()
  // 换项目了：这个项目的滚动记录从干净的 0 开始，不沿用上次打开时的位置。
  TAB_SCROLL.delete(state.project.id)
  const cardsBox = $('#cards')
  if (cardsBox) cardsBox.scrollTop = 0
  // 多会话：拉会话清单 + 正在跑的会话；切回页面时把忙碌状态恢复出来
  await loadSessions().catch(() => {})
  agentBusy = isSessionBusy(currentSessionId())
  syncSessionBar()
  // 拉一份「有多形态但还没拆身份锚」的统计：角色页靠它打角标，工具栏靠它出按钮。
  await refreshMigrateStats()
  // 这个项目上次是不是因为没额度停在半路？是就把暂停条摆出来。
  // 软件关了重开也走这里 —— 断点存在项目目录里，跟进程无关。
  checkPausedTasks()
  maybePromptMigrate()
}

/**
 * 拉待拆分统计（只读，不花额度）。
 * 失败静默：统计拿不到只是没有角标，不该打断打开项目。
 */
async function refreshMigrateStats() {
  if (!state.project) { state.migrateStats = null; return }
  const r = await api.pendingFormIdentities(state.project.id).catch(() => null)
  state.migrateStats = r?.ok ? r.data : null
}

/**
 * 打开项目时提示一次「有多形态角色还没拆分身份锚」。
 *
 * 为什么要提示：没拆的卡会继续走旧字段，出图时脸照样各长各的 ——
 * 但界面完全看不出区别。不主动说一次，用户永远不知道该做这一步。
 *
 * 为什么只提示一次：它是数据迁移不是日常操作。每次打开都弹会变成骚扰。
 * 用 state.migratePrompted 记已提示的项目 id（只在本次运行内有效，
 * 重启软件会再提示一次 —— 那时用户可能又攒了新角色）。
 */
function maybePromptMigrate() {
  const st = state.migrateStats
  if (!st || !st.roles) return
  const pid = state.project?.id
  if (!pid || state.migratePrompted.has(pid)) return
  state.migratePrompted.add(pid)
  // 用 toast 而不是弹窗：它不是必须先处理的事，用户可能现在就想干别的。
  // toast 带一个明确的去处（角色页工具栏），不至于「知道了但不知道去哪点」。
  toast(
    `有 ${st.roles} 个角色是多形态但还没拆「同一张脸」（共 ${st.cards} 张卡）。`
    + '不拆的话出图时各形态的脸会对不上 → 去角色标签页点「拆分形态外形」',
    'warn',
  )
}

/**
 * 拆分形态外形（跨形态保脸的数据迁移）。
 * @param {number} pickedRoles 勾选的角色数；0 = 项目全部多形态角色
 */
async function runMigrateFormIdentities(pickedRoles) {
  if (!state.project) return
  const ids = pickedRoles ? selCharIds() : []
  const r = await withProgress('characters', '拆分形态外形', `正在拆分 ${pickedRoles || (state.migrateStats?.cards ?? 0)} 张卡…`,
    () => api.migrateFormIdentities(state.project.id, ids.length ? { onlyIds: ids } : {}))
  if (!r.ok) return toast(r.error, 'error')
  await refreshProject()
  await refreshMigrateStats()
  const d = r.data
  toast(`拆分完成：${d.done} 张成功，${d.skipped} 张跳过${d.failed ? `，${d.failed} 张失败` : ''}`, d.failed ? 'warn' : 'info')
  if (!d.failed && !(state.migrateStats?.roles)) {
    toast('所有多形态角色的「脸」都拆好了，出图会锁同一张脸', 'info')
  }
}

async function refreshProject() {
  if (!state.project) return
  const r = await api.readProject(state.project.id)
  if (r.ok) state.project = r.data
  // 剪辑师的状态不在 project 顶层（省得每次重读整包），切到它时才单独拉一份
  if (isEditor()) await loadEditorState()
  // 多会话：会话标题 / 条数 / 运行状态跟着刷新
  if (!isEditor()) {
    await loadSessions().catch(() => {})
    // 历史里的附件路径以主进程 agentState 为准（那里是绝对路径）：
    // project.json 存的是相对路径（项目搬家不断链），直接拿来渲染会让气泡里的图/语音 manju:// 取不到。
    try {
      const st = await api.agentState(state.project.id)
      if (st?.ok !== false && st?.data) applyAgentState(st.data)
    } catch { /* 拉不到就退回项目里那份 */ }
  }
  syncSessionBar()
  // 统计要跟着刷新，否则拆完之后「未拆脸」角标和工具栏按钮不会消失。
  // 放在 render* 之前 —— 它们要读 state.migrateStats。
  await refreshMigrateStats()
  renderHeader()
  renderMessages()
  renderTabs()
  renderToolbar()
  renderCards()
  renderProjectList()
  // 中栏也要跟着刷新：出图/改字之后如果只重画右栏，
  // 中栏里那个 <img> 会一直指着已经被归档挪走的旧文件，显示成坏图。
  refreshPaneIfOpen()
  // 能力卡跟着项目走：清单按项目存、下一步建议按项目算，换项目必须重画
  capSide().refresh()
}

/**
 * 中栏如果正开着某张卡，就把它的内容按最新数据重建一遍。
 *
 * 为什么要有它：中栏的表单/图片是「打开那一刻的快照」，
 * 数据变了但中栏不重绘，用户就会看到过期的图（甚至坏图）和过期的字段。
 */
function refreshPaneIfOpen() {
  const st = paneState
  if (!st || !state.project) return
  const p = state.project
  if (st.type === 'character' && st.characterId) {
    if ((p.characters ?? []).some((c) => c.id === st.characterId)) openCharacterModal(st.characterId)
    return
  }
  if (st.type === 'subtitle' && st.shotId) {
    if ((p.shots ?? []).some((s) => s.id === st.shotId)) openSubtitlePane(st.shotId)
    return
  }
  // 其余类型（大纲/项目设置/音色映射…）都有自己的保存流程，
  // 重绘会把用户正在打的字冲掉，所以不在这里动。
}

function renderHeader() {
  const p = state.project
  if (!p) {
    $('#proj-title').textContent = '未选择项目'
    $('#proj-meta').textContent = ''
    paintRailBook()
    return
  }
  $('#proj-title').textContent = p.title || p.id
  const ch = currentChapter()
  const shots = chapterShots(p)
  const total = shots.reduce((a, s) => a + (Number(s.duration) || 0), 0)
  const dur = Number(ch?.duration) > 0 ? ch.duration : p.duration
  const parts = [p.aspectRatio]
  if (ch && (p.chapters?.length ?? 0) > 1) {
    const i = p.chapters.findIndex((c) => c.id === ch.id) + 1
    parts.push(`第 ${i}/${p.chapters.length} 章 · ${ch.name}`)
  }
  parts.push(`目标 ${dur}s`, `${shots.length} 镜 / 计划 ${total}s`, styleLabel(p.style))
  $('#proj-meta').textContent = parts.join('｜')
  paintRailBook()
  renderProjectRoot()
  renderProgress()
}

/**
 * 左栏顶部的项目详情（照小说模式 #book-title / #book-meta）。
 *
 * 用户 2026-12-05 要求：原来那三个字「工作台」没用，换成项目名 + 统计。
 * 统计用「N 章 · M 镜」——短剧的产出单位是镜头，不是字数。
 */
function paintRailBook() {
  const t = $('#rail-book-title')
  const m = $('#rail-book-meta')
  if (!t || !m) return
  const p = state.project
  if (!p) { t.textContent = '未选择项目'; m.textContent = '—'; return }
  const chs = Array.isArray(p.chapters) ? p.chapters : []
  // 镜头挂在项目顶层的 p.shots（每镜带 chapterId），不在 chapters[i].shots 里。
  const shots = Array.isArray(p.shots) ? p.shots.length : (Number(p.shotCount) || 0)
  t.textContent = p.title || p.id
  m.textContent = `${chs.length} 章 · ${shots} 镜`
}

/**
 * 这个项目的资产存在哪个文件夹。
 *
 * 为什么显示：用户选了自定义文件夹之后，唯一的确认方式就是看这一行 ——
 * 「我选的文件夹真的生效了吗」。默认位置也显示（灰一点），
 * 这样「换文件夹」这个动作的前后对比是可见的。
 */
function renderProjectRoot() {
  const box = $('#proj-root')
  const btn = $('#btn-move-root')
  const p = state.project
  if (!box) return
  if (!p) {
    box.textContent = ''
    box.title = ''
    if (btn) btn.hidden = true
    return
  }
  if (btn) btn.hidden = false
  const root = String(p.root || '').trim()
  if (root) {
    box.textContent = `资产在 ${root}`
    box.title = root
    box.classList.add('custom')
  } else {
    // 默认位置不给绝对路径：用户不关心 userdata 在哪，只关心「没自选」
    box.textContent = '资产在默认位置'
    box.title = '默认位置：软件目录下的 userdata/projects（想放到自己选的文件夹，点右边「换文件夹」）'
    box.classList.remove('custom')
  }
}

/** 这一章做到哪了：多少镜、多少图、多少视频、多少音频。 */
function renderProgress() {
  const box = $('#progress-bar')
  if (!box) return
  box.innerHTML = ''
  const p = state.project
  if (!p) return
  const shots = chapterShots(p)
  if (!shots.length) return
  const st = cardStats(p)
  const items = [
    ['镜', shots.length, 'total'],
    ['图', st.image, 'image'],
    ['视频', st.video, 'video'],
    ['音频', st.audio, 'audio'],
  ]
  const wrap = el('div', 'progress-inner')
  wrap.appendChild(el('span', 'progress-label', '这一章'))
  for (const [label, n, key] of items) {
    const chip = el('span', `progress-chip${n ? ' done' : ''}`)
    chip.appendChild(el('span', 'pc-num', String(n)))
    chip.appendChild(el('span', 'pc-label', label))
    if (key === 'total') chip.classList.add('total')
    wrap.appendChild(chip)
  }
  // 一条细进度条：四类卡都齐了算 100%
  const pct = shots.length ? Math.round(((st.image + st.video + st.audio) / (shots.length * 3)) * 100) : 0
  const bar = el('div', 'progress-rail')
  const fill = el('div', 'progress-fill')
  fill.style.width = `${pct}%`
  bar.appendChild(fill)
  wrap.appendChild(bar)
  wrap.appendChild(el('span', 'progress-pct', `${pct}%`))

  // 成片时长汇总：已出的视频实际加起来多少秒 / 这一章目标多少秒（目标可自定义）
  const haveVideo = shots.filter((s) => curFile(s.video))
  if (haveVideo.length) {
    const secSum = haveVideo.reduce((a, s) => a + (curVer(s.video)?.seconds || Number(s.duration) || 0), 0)
    const line = el('div', 'progress-summary')
    line.appendChild(el('span', null, `已出 ${haveVideo.length} 段视频 · 合计 ${Math.round(secSum)}s · `))
    line.appendChild(el('span', 'ps-label', '目标'))
    const inp = document.createElement('input')
    inp.type = 'number'
    inp.className = 'ps-target'
    inp.min = '10'
    inp.max = '600'
    inp.step = '5'
    inp.value = String(currentChapter()?.duration || p.duration || 60)
    inp.title = '这一章的目标时长，只影响这里的汇总'
    // 回车 / 失焦时保存；非法值夹回 10–600
    const save = () => {
      const raw = Number(inp.value)
      const ch = currentChapter()
      if (!ch) return
      const v = Math.min(600, Math.max(10, Number.isFinite(raw) && raw > 0 ? raw : Number(ch.duration || p.duration || 60)))
      if (v !== Number(ch.duration)) {
        api.patchChapter(state.project.id, ch.id, { duration: v }).then(() => refreshProject())
      }
      inp.value = String(v)
    }
    inp.onchange = save
    inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); inp.blur() } }
    line.appendChild(inp)
    line.appendChild(el('span', 'ps-unit', 's'))
    wrap.appendChild(line)
  }

  box.appendChild(wrap)
}

function styleLabel(id) {
  return state.styles.find((s) => s.id === id)?.label ?? id ?? ''
}

// ==================================================================== 对话

/** 工具名 → 中文标签。从 agentState 拉回来存着，给步骤卡用。 */
let TOOL_LABEL = {}

function toolLabel(name) {
  return TOOL_LABEL[name] || name || '这一步'
}

/**
 * skill 类工具单拎出来：它读的是「一套做法」（skill 正文），不是项目里的东西。
 * 按工具名判断，不按 runner 判断 —— 以后新加预设只要还调这两个工具，样式和标题自动跟上。
 */
const SKILL_TOOLS = new Set(['read_skill', 'list_skills'])

const isSkillStep = (h) => SKILL_TOOLS.has(String(h?.tool || ''))

function skillNameOf(h) {
  const a = h?.args ?? {}
  return String(a.name ?? a.skill ?? '').trim()
}

/** 卡头那行标题。skill 工具带上 skill 名字，其余照旧走工具表。 */
function stepTitle(h) {
  const t = String(h?.tool || '')
  if (t === 'read_skill') return `加载 skill：${skillNameOf(h) || '（没给名字）'}`
  if (t === 'list_skills') return '翻 skill 目录'
  // 事件自带的 label 优先：主进程在 tool-pick / tool-done 里已经给了中文名，
  // 而 TOOL_LABEL 要等 loadAgentState 拉完才填 —— 拉不到就满屏 read_chapter。
  return String(h?.label || '') || toolLabel(h.tool)
}

function kvRow(k, v) {
  const row = el('div', 'astep-kv')
  row.appendChild(el('b', null, k))
  row.appendChild(el('span', null, String(v ?? '')))
  return row
}

/** 「它走了这一步」：默认一行，点开看做了什么、结果是什么、出了什么图。 */
function stepCard(h) {
  const wrap = el('div', `astep ${h.ok === false ? 'bad' : 'ok'}${isSkillStep(h) ? ' skill' : ''}`)
  const head = el('div', 'astep-head')
  head.appendChild(el('span', 'astep-dot'))
  head.appendChild(el('span', 'astep-name', stepTitle(h)))
  head.appendChild(el('span', 'astep-sum', String(h.text || h.summary || '').replace(/\n+/g, ' ')))
  if (h.kind) {
    head.appendChild(el('span', 'astep-kind', isSkillStep(h) ? '做法' : h.kind === 'gen' ? '出片' : h.kind === 'text' ? '改字' : '看'))
  }
  head.appendChild(el('span', 'astep-caret', '▾'))
  head.onclick = () => wrap.classList.toggle('open')

  const body = el('div', 'astep-body')
  const a = h.args && Object.keys(h.args).length
    ? Object.entries(h.args)
        .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join('\n')
    : '（没带参数）'
  body.appendChild(kvRow('做了什么', a))
  body.appendChild(kvRow('结果', String(h.text || h.summary || '（没给结果）')))
  if (h.thought) body.appendChild(kvRow('它的想法', String(h.thought)))
  if (h.media?.path) {
    const m = el('div', 'astep-media')
    const img = document.createElement('img')
    img.src = api.mediaUrl(h.media.path)
    img.loading = 'lazy'
    // 步骤卡里的图只有 160px 宽，看不清脸也看不出衣服错没错。
    // 点开走同一套灯箱（跟卡片缩略图、角色立绘一个入口），Esc / 点任意处关。
    img.className = 'thumb-zoom'
    img.title = '点开看大图'
    img.onclick = (e) => {
      e.stopPropagation()
      openLightbox(img.src)
    }
    m.appendChild(img)
    body.appendChild(m)
  }
  wrap.dataset.args = a // tool-done 回来时重画 body 还要用它
  wrap.appendChild(head)
  wrap.appendChild(body)
  return wrap
}

/** 一步压缩成一行短标签：优先认出镜号，再补一点关键信息，最多十几个字。 */
function shortStep(h) {
  const s = String(h.text || h.summary || '').replace(/\n+/g, ' ').trim()
  const id = (s.match(/C\d+-S\d+[a-z]?\d*/i) || [])[0]
  const tag = id ? id.replace(/^C\d+-/, '') : ''
  if (h.ok === false) return `${tag || stepTitle(h)} 失败`.trim()
  if (h.kind === 'gen') return `${tag || ''} 出图`.trim()
  // 摘要里常是「读到 C01-S03」「已改 C01-S03：visualEn」「C01-S11b：画面里 老张…」，
  // 抠掉镜号剩下的才有信息量；带 JSON 的那种一律只留工具名，别把花括号糊到界面。
  let rest = s.replace(/C\d+-S\d+[a-z]?\d*/gi, '').replace(/^[：:，,、\s]+/, '').trim()
  if (/[{}\[\]"]/.test(rest)) rest = ''
  rest = rest.replace(/^(读到|明细|已改|已出)/, '').trim()
  const txt = `${tag}${rest ? ' ' + rest.slice(0, 18) : ''}`.trim()
  if (txt) return txt
  return stepTitle(h)
}

/** 一串同类步骤折叠成一行，点开看每一步。 */
function groupCard(g) {
  const wrap = el('div', `astep group ${g.items.some((x) => x.ok === false) ? 'bad' : 'ok'}`)
  const head = el('div', 'astep-head')
  head.appendChild(el('span', 'astep-dot'))
  const gens = g.items.filter((x) => x.kind === 'gen').length
  const verb = gens ? '出片' : g.items.some((x) => x.kind === 'text') ? '改' : '查'
  head.appendChild(el('span', 'astep-name', `${verb} ${g.items.length} 处`))
  // 折起来只给一句「涉及哪几镜」，别把 40 个镜号全铺在标题里（那样折了也还是一大坨）
  const ids = g.items
    .map((x) => String(x.text || x.summary || '').match(/C\d+-(S\d+[a-z]?\d*)/i)?.[1])
    .filter(Boolean)
  const span = ids.length
    ? ids.length > 1
      ? `${ids[0]} … ${ids[ids.length - 1]}`
      : ids[0]
    : g.items.map(shortStep).slice(0, 3).join(' · ')
  head.appendChild(el('span', 'astep-sum', span))
  head.appendChild(el('span', 'astep-caret', '▸'))
  head.onclick = () => wrap.classList.toggle('open')

  const body = el('div', 'astep-body')
  for (const h of g.items) {
    const row = el('div', 'astep-short')
    row.appendChild(el('i', null, h.ok === false ? '✗' : '·'))
    row.appendChild(el('b', null, stepTitle(h)))
    row.appendChild(el('span', null, String(h.text || h.summary || '').replace(/\n+/g, ' ')))
    body.appendChild(row)
    if (h.thought) body.appendChild(kvRow('它的想法', String(h.thought)))
  }
  wrap.appendChild(head)
  wrap.appendChild(body)
  return wrap
}

/** 要花钱的动作：Agent 停在这儿等人点头。 */
function pendingCard(p) {
  const wrap = el('div', 'astep open')
  const head = el('div', 'astep-head')
  head.appendChild(el('span', 'astep-dot'))
  head.appendChild(el('span', 'astep-name', toolLabel(p.tool)))
  head.appendChild(el('span', 'astep-sum', p.guard ? '它可能卡住了，等你决定' : '等你点头'))
  wrap.appendChild(head)

  const body = el('div', 'astep-body')
  if (p.thought) body.appendChild(kvRow('它的想法', p.thought))
  if (p.guard) body.appendChild(kvRow('提醒', p.guard))
  // 能力层（approval / plan-mode / auto-review）在挂起时带回来的两句：
  //   reason = 为什么要问（「参数里有危险操作：要递归删除文件」）
  //   review = 自查挑出的问题（「工具说写完了但没产物路径」）
  // 不画出来的话，人看到的还是原来那张「等你点头」，能力层写进去的判断等于白写。
  if (p.reason) body.appendChild(kvRow('为什么要问', String(p.reason)))
  if (p.review) body.appendChild(kvRow('自查建议', String(p.review)))
  body.appendChild(kvRow('要做的', `${toolLabel(p.tool)}　${p.cost || ''}`))
  const a = p.args && Object.keys(p.args).length
    ? Object.entries(p.args)
        .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join('\n')
    : '（没带参数）'
  body.appendChild(kvRow('参数', a))

  const act = el('div', 'astep-act')
  // 把这张卡的 pendingId 一起带过去：另一个窗口先处理过的话，主进程会拒掉，
  // 而不是把现在已经挂着的那一步（可能是你没看过的）直接执行。
  const okBtn = el('button', 'btn primary accent-fill mini', p.guard ? '还是做吧' : '做吧')
  okBtn.onclick = () => agentAct('approve', p.pendingId)
  const noBtn = el('button', 'btn ghost mini', '跳过')
  noBtn.onclick = () => agentAct('skip', p.pendingId)
  act.appendChild(okBtn)
  act.appendChild(noBtn)
  body.appendChild(act)
  wrap.appendChild(body)
  return wrap
}

/** 确认 / 跳过。跑起来的时候不让连点，避免同一步花两份钱。 */
async function agentAct(kind, pendingId = '') {
  const id = state.project?.id
  if (!id) return
  // 点头之后它又跑起来了：清掉「等你点头」那条，状态栏跟着走
  AGENT_TRACE.length = 0
  agentBusy = true
  queueRender()
  setAgentStatus(kind === 'approve' ? '正在做…' : '跳过这一步…', true)
  try {
    const a = apiFor()
    const sid = isEditor() ? '' : currentSessionId()
    const r = kind === 'approve' ? await a.approve(id, pendingId, sid) : await a.skip(id, pendingId, sid)
    if (!r.ok) toast(r.error, 'error')
    // 版本对不上：主进程一个动作都没执行，把最新状态刷出来让人重新看那张卡。
    else if (r.data?.action === 'stale') toast(r.data.text || '这一步已经变了，刷新一下再点', 'warn')
    if (isEditor()) await loadEditorState()
    await refreshProject()
    renderMessages()
  } catch (e) {
    toast(String(e?.message || e), 'error')
  } finally {
    agentBusy = false
    settleTrace()
    setAgentStatus('待命', false)
    queueRender()
    // 点头之后这一轮接着跑完了，排着的话也可以发了
    if (queueOf().length) void queuePump()
  }
}

// 「模型在等回话」一共等了多久。
//
// 为什么需要：模型是**非流式**的，一次请求最长能给到 5 分钟超时，这期间界面上除了
// 「正在思考（第 N 步）」没有任何变化 —— 用户看到的是「卡住了 / 没有反馈」（m37655）。
// 这个秒表让它原地一秒一秒地涨，至少知道它是活着在等。
let waitSince = 0
let waitTick = null

function setAgentStatus(text, busy) {
  const s = $('#agent-status')
  if (!s) return
  const on = Boolean(busy)
  const base = String(text ?? '')
  // 只在「从空闲变忙」时重置秒表，忙中更新文案不重置。
  if (on && !waitSince) waitSince = Date.now()
  if (!on) waitSince = 0

  const paint = () => {
    const t = on && waitSince ? `${base} · 等模型回话 ${Math.round((Date.now() - waitSince) / 1000)}s` : base
    const lab = s.querySelector('.agent-status-text')
    if (lab) {
      if (lab.textContent !== t) lab.textContent = t
    } else {
      s.textContent = t
    }
  }
  paint()
  clearInterval(waitTick)
  waitTick = null
  if (on) waitTick = setInterval(paint, 1000)

  s.classList.toggle('busy', on)
  if (on) s.dataset.live = '1'
  else delete s.dataset.live
}

// ------------------------------------------------------------------ 过程标签
//
// 模型是「一问一答」的非流式调用，思考过程本身没有文字可显示；能拿到的只有事件里的
// 阶段和工具名（thinking 带 step/round，tool-pick 带 tool/label/args）。所以这里不编造
// 思考正文，只把「它此刻在干什么」摆成一行行标签：跑的时候是活点，跑完转灰留在原地。
//
// 全部按事件字段渲染（e.who / e.tool / e.kind），不按 runner 分支 —— 以后加新预设，
// 只要它还是走这套 IPC，标签自动就有，前端一个字都不用再改。
//
// 为什么用数组而不是直接认 DOM：renderMessages() 会 box.innerHTML='' 整块重画，
// 只挂在 DOM 上的标签会一起消失；数组是唯一数据源，重画时照着它重建才不会丢也不会重复。
const AGENT_TRACE = []
const TRACE_LIMIT = 40 // 一轮最多留这么多行，防止长任务把历史顶飞

/**
 * 上一轮跑完留下的标签（跑完转灰留在原地）。
 *
 * 为什么要另存一份：renderMessages() 整块重画时只认历史记录，而标签是「过程」，
 * 不进历史；跑完就清空的话，你回头看不到它刚才到底走了哪几步。
 * 所以按人存一份，重画时挂在对话末尾；下一次开口说话时才清掉。
 */
const AGENT_TRACE_DONE = { maker: [], editor: [] }

function clearTrace() {
  AGENT_TRACE.length = 0
  AGENT_TRACE_DONE.maker.length = 0
  AGENT_TRACE_DONE.editor.length = 0
}

/**
 * 这一轮说完：把标签定格，挪进「留下」那一份。
 *
 * 只留最近一轮，不是漏了多轮 —— 上一轮的步骤在 agent.history 里，
 * 重画对话时会变成可折叠的步骤卡片（stepCard / groupCard），位置也对。
 * 这里保留的那一份只服务于「刚跑完、还没重画」这段空窗：让过程留在它那句话上面。
 * 若把每轮都攒下来，它们会被一起塞到最后一句话前面，位置全错。
 */
function archiveTrace() {
  settleTrace()
  const who = isEditor() ? 'editor' : 'maker'
  AGENT_TRACE_DONE[who] = AGENT_TRACE.slice()
  AGENT_TRACE.length = 0
}

/** 同一步的标签就地换掉（thinking 会连着来好几次，不能一行行堆上去）。 */
function pushTrace(entry) {
  const at = AGENT_TRACE.findIndex((x) => x.key && x.key === entry.key)
  if (at >= 0) AGENT_TRACE[at] = { ...AGENT_TRACE[at], ...entry }
  else AGENT_TRACE.push(entry)
  while (AGENT_TRACE.length > TRACE_LIMIT) AGENT_TRACE.shift()
}

/** 工具跑完了：把它那行标成完成态（变灰），有结果就带上结果。 */
function finishTrace(summary, ok) {
  for (let i = AGENT_TRACE.length - 1; i >= 0; i--) {
    if (AGENT_TRACE[i].state === 'doing') {
      AGENT_TRACE[i].state = ok === false ? 'bad' : 'done'
      const s = String(summary || '').replace(/\n+/g, ' ').trim()
      // 摘要跟标签一字不差就别挂第二遍：读 skill 时主进程回的摘要就是 skill 名，
      // 而标签已经写着「加载 skill：<名>」，窄栏里会排成两行同一个名字。
      if (s && !String(AGENT_TRACE[i].text || '').includes(s)) AGENT_TRACE[i].summary = s
      return
    }
  }
}

/**
 * 一轮结束了：还在动的行不再闪，避免跑完之后屏幕上还有东西在跳。
 * reason：为什么停的（比如「已暂停」）。早先这里没有参数，调用处传了也白传，
 * 按了暂停之后标签只是灰掉，看不出是跑完了还是被人掐了。
 * 只在那一行还没有摘要时才写，不覆盖真正干成了什么。
 */
function settleTrace(reason) {
  const why = String(reason || '').trim()
  for (const t of AGENT_TRACE) {
    if (t.state !== 'doing') continue
    t.state = 'done'
    if (why && !t.summary) t.summary = why
  }
}

function traceLine(t) {
  const row = el('div', `atrace ${t.state || 'done'}${t.kind === 'skill' ? ' skill' : ''}`)
  // 2026-12-19（用户）：「正在思考」左边那个转动的圈不要了 —— 思考行不画圆点，只留文字渐亮。
  if (t.kind !== 'think') row.appendChild(el('i', 'atrace-dot'))
  row.appendChild(el('span', 'atrace-text', t.text))
  if (t.summary) row.appendChild(el('span', 'atrace-sum', t.summary))
  return row
}

function traceBox(list, live) {
  const wrap = el('div', 'atrace-box')
  // 亮着 = 此刻真的有一行在动。全部收工后（比如工具跑完、模型正在写回复的那几秒）
  // 就不要再亮，否则「强调」变成一种恒定的底色，就不表示任何东西了。
  if (live && list.some((t) => t.state === 'doing')) wrap.dataset.live = '1'
  for (const t of list) wrap.appendChild(traceLine(t))
  return wrap
}

/**
 * 把标签摆进对话流。
 *
 * 已经跑完的那块插在 anchor 前面（anchor = 它刚说的那句话，过程在前、结论在后）；
 * 正在跑的那块永远挂在末尾（此刻正在发生的事就该在最下面）。
 * 先删掉所有旧的标签块，保证不会重复、不会残留。
 */
function mountTrace(box, anchor) {
  if (!box) return
  for (const n of box.querySelectorAll('.atrace-box')) n.remove()
  const who = isEditor() ? 'editor' : 'maker'
  const done = AGENT_TRACE_DONE[who]
  if (done.length) {
    const node = traceBox(done, false)
    if (anchor && anchor.parentNode === box) box.insertBefore(node, anchor)
    else box.appendChild(node)
  }
  if (AGENT_TRACE.length) box.appendChild(traceBox(AGENT_TRACE, true))
}

/** 最后一条助手回复：标签要排在它前面（过程在前、结论在后）。 */
function lastReply(box) {
  const all = box.querySelectorAll('.bubble.assistant')
  return all.length ? all[all.length - 1] : null
}

/** 跑的时候只动标签那一块，不整块重画对话（重画会把折叠状态和滚动位置全丢掉）。 */
function repaintTrace(box, anchor) {
  if (!box) return
  mountTrace(box, anchor ?? null)
  if (!anchor) box.scrollTop = box.scrollHeight
}

function traceSummary(text) {
  const s = String(text || '').trim()
  if (!s) return
  for (let i = AGENT_TRACE.length - 1; i >= 0; i--) {
    if (AGENT_TRACE[i].state === 'doing') {
      AGENT_TRACE[i].summary = s
      return
    }
  }
}

// ------------------------------------------------------------------ 排队消息
//
// Agent 一轮要跑几分钟（读正文、出图、出视频），这期间说的话既不能丢，
// 也不能硬塞进去打断它 —— 排在这儿，等这一轮结束再一条条发出去。
//
// 每条记着是谁在忙的时候排的（who）：制作 Agent 和剪辑师共用一块输入框，
// 切过去之后不该把排给另一个人的话发出去，所以按 who 分拣。
const AGENT_QUEUE = []
let agentBusy = false
let queuePumping = false

function queueOf(who = state.who) {
  // 多会话：排队消息按「谁 + 哪条会话」分拣，切到别的会话不会把这边排的话发错地方。
  const sid = who === 'editor' ? '' : currentSessionId()
  return AGENT_QUEUE.filter((q) => q.who === who && (who === 'editor' || String(q.sessionId || '') === sid))
}

function queueRender() {
  // 暂停按钮跟着忙碌状态走：忙了才出现。放在这里是因为 queueRender 是
  // 「忙/闲切换」唯一必经的地方（sendNow、agentAct、queuePump 的 finally 都调它）。
  const stop = $('#btn-stop')
  if (stop) {
    stop.hidden = !agentBusy
    stop.disabled = !agentBusy
    setTip(stop, agentBusy ? '暂停这一轮（已经做好的章节、图都留着）' : '暂停')
  }
  const boxEl = $('#queue-box')
  const list = $('#queue-list')
  const count = $('#queue-count')
  if (!boxEl || !list || !count) return
  const mine = queueOf()
  if (!mine.length) {
    boxEl.hidden = true
    list.innerHTML = ''
    count.textContent = '0 条排队消息'
    return
  }
  boxEl.hidden = false
  count.textContent = `${mine.length} 条排队消息${agentBusy ? '（这一轮跑完就发）' : ''}`
  list.innerHTML = ''
  for (const q of mine) {
    const row = el('div', `queue-item${q.sending ? ' sending' : ''}${q.editing ? ' editing' : ''}`)
    if (q.editing) {
      const ta = el('textarea', 'queue-edit')
      ta.value = String(q.draft ?? q.text ?? '')
      ta.rows = Math.min(6, Math.max(2, Math.ceil(ta.value.length / 42)))
      ta.oninput = () => { q.draft = ta.value }
      ta.onkeydown = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); queueEditCancel(q) }
        else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); queueEditSave(q) }
      }
      row.appendChild(ta)
      const acts = el('div', 'queue-acts')
      const save = el('button', 'queue-act', '保存')
      save.title = '保存修改（Ctrl+Enter）'
      save.onclick = (e) => { e.stopPropagation(); queueEditSave(q) }
      const cancel = el('button', 'queue-act', '取消')
      cancel.title = '不改了（Esc）'
      cancel.onclick = (e) => { e.stopPropagation(); queueEditCancel(q) }
      acts.append(save, cancel)
      row.appendChild(acts)
      list.appendChild(row)
      setTimeout(() => {
        try { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length) } catch { /* 面板可能已重画 */ }
      }, 0)
      continue
    }
    row.appendChild(el('span', null, `${q.text}${q.images?.length ? ` · 📷 ${q.images.length} 张` : ''}`))
    const acts = el('div', 'queue-acts')
    const now = el('button', 'queue-act', '立即发送')
    now.title = '打断当前这一轮，马上发这条'
    now.disabled = Boolean(q.sending)
    now.onclick = (e) => { e.stopPropagation(); void queueSendNow(q) }
    const edit = el('button', 'queue-act', '修改')
    edit.title = '改完再发'
    edit.onclick = (e) => {
      e.stopPropagation()
      q.editing = true
      q.draft = q.text
      queueRender()
    }
    const del = el('button', 'queue-del', '✕')
    del.title = '撤掉这条，不发出去'
    del.onclick = (e) => {
      e.stopPropagation()
      const at = AGENT_QUEUE.indexOf(q)
      if (at >= 0) AGENT_QUEUE.splice(at, 1)
      releaseAgentImages(q.images)
      queueRender()
    }
    acts.append(now, edit, del)
    row.appendChild(acts)
    list.appendChild(row)
  }
}

function queueEditSave(q) {
  const t = String(q.draft ?? '').trim()
  if (!t) return toast('这条不能是空的', 'error')
  q.text = t
  q.editing = false
  delete q.draft
  queueRender()
}

function queueEditCancel(q) {
  q.editing = false
  delete q.draft
  queueRender()
}

/** `flow:agentBusy` / `edit:editorBusy` 回的是 `{ busy: true }`，不是布尔值。 */
function agentBusyOf(r) {
  const d = r && typeof r === 'object' && Object.prototype.hasOwnProperty.call(r, 'ok') ? r.data : r
  if (d && typeof d === 'object') return Boolean(d.busy)
  return Boolean(d)
}

/**
 * 用户气泡是不是已经在屏幕上了。
 * abort / refreshAfterRun 重画可能把乐观气泡擦掉，发之前补一次，避免重复。
 */
function userEchoExists(text, images = []) {
  const box = $('#messages')
  if (!box) return false
  const last = [...box.querySelectorAll('.bubble.user')].pop()
  const count = Array.isArray(images) ? images.length : 0
  return Boolean(last && last.textContent.trim() === String(text || '').trim() && last.querySelectorAll('.bubble-images img').length >= count)
}

function ensureUserEcho(text, images = []) {
  if (!userEchoExists(text, images)) appendMessage('user', text, '', null, images)
}

/**
 * 立即发送：从队列里拿出来，当场铺成用户气泡并直接发。
 * 不再「先 pause 再发」——abort 走 silent，不往对话里塞「人按了暂停」；
 * 这条已经出队，发完不会还挂在「1 条排队消息」里。
 */
async function queueSendNow(q) {
  const at = AGENT_QUEUE.indexOf(q)
  if (at < 0 || q.sending) return
  AGENT_QUEUE.splice(at, 1)
  q.editing = false
  delete q.draft
  q.sending = true
  appendMessage('user', q.text, '', null, q.images || [])
  queueRender()
  let busy = agentBusy
  const sid = isEditor() ? '' : currentSessionId()
  if (!busy) {
    try {
      busy = agentBusyOf(await (isEditor() ? api.editorBusy() : api.agentBusy(state.project?.id, sid)))
    } catch { /* 问不到就按本地状态 */ }
  }
  if (busy) {
    toast('打断当前这一轮，马上发…')
    try {
      const a = apiFor()
      await (a.abort ? a.abort(state.project?.id, { silent: true, sessionId: sid }) : Promise.resolve({ ok: true }))
    } catch (e) {
      toast(String(e?.message || e), 'error')
    }
    // 等主进程真的空闲：abort 只是「请求停了」，工具收尾还要一会儿。
    for (let i = 0; i < 50; i += 1) {
      let b = false
      try {
        b = agentBusyOf(await (isEditor() ? api.editorBusy() : api.agentBusy(state.project?.id, sid)))
      } catch { /* 问不到就继续等本地 pump */ }
      if (!b) break
      await new Promise((r) => setTimeout(r, 100))
    }
    agentBusy = false
    setAgentStatus('待命', false)
    queueRender()
    for (let i = 0; i < 80 && queuePumping; i += 1) await new Promise((r) => setTimeout(r, 100))
  }
  // abort / 重画可能把刚才那条乐观气泡擦掉；发之前补一次。
  ensureUserEcho(q.text, q.images || [])
  const ok = await sendNow(q.text, false, q.images || [])
  if (ok) releaseAgentImages(q.images)
  if (!ok) {
    q.sending = false
    const first = AGENT_QUEUE.findIndex((x) => x.who === q.who && String(x.sessionId || '') === String(q.sessionId || ''))
    AGENT_QUEUE.splice(first < 0 ? AGENT_QUEUE.length : first, 0, q)
    queueRender()
  }
}

/** 排一条。Agent 忙的时候调用；不忙就直接发，不走这儿。 */
function queuePush(text, images = []) {
  const t = String(text || '').trim()
  if (!t && !images.length) return
  AGENT_QUEUE.push({ who: state.who, sessionId: isEditor() ? '' : currentSessionId(), text: t, images })
  queueRender()
}

/**
 * 这一轮跑完了：把排着的话按顺序发出去。
 *
 * 为什么一条一条发而不是一次拼起来：每条都是独立的一句交代，
 * 拼起来会让 Agent 把「重出第 3 镜」和「顺便把字幕加上」当成一件事回答，
 * 而且中途如果它停下来等你点头，剩下的应该继续排着而不是被吞掉。
 */
async function queuePump() {
  if (queuePumping) return
  queuePumping = true
  try {
    while (!agentBusy) {
      const ag = currentAgent()
      // 它停在「等你点头」上：先让人决定，别拿排队的话去盖住那个确认
      if (ag?.pending) break
      const sid = isEditor() ? '' : currentSessionId()
      const at = AGENT_QUEUE.findIndex((q) => q.who === state.who && (state.who === 'editor' || String(q.sessionId || '') === sid))
      if (at < 0) break
      // 先出队再发：sendNow 会等到这一轮跑完，期间留在队列里会显示成「还在排队」，
      // 而 Agent 其实已经在处理它了。
      const [item] = AGENT_QUEUE.splice(at, 1)
      if (!item) break
      item.sending = true
      queueRender()
      const ok = await sendNow(item.text, true, item.images || [])
      if (ok) releaseAgentImages(item.images)
      if (!ok) {
        // 发失败就放回原位，别悄悄吞掉用户的话
        item.sending = false
        AGENT_QUEUE.splice(at, 0, item)
        queueRender()
        break
      }
      queueRender()
    }
  } finally {
    queuePumping = false
    queueRender()
  }
}

/** 思考那一行就地定格：从「正在思考」变成「思考过」，不再闪。 */
function settleThink(text) {
  for (const t of AGENT_TRACE) {
    if (t.key === 'think-live') {
      t.state = 'done'
      t.text = text || String(t.text).replace('正在思考', '思考')
    }
  }
}

/** 「正在思考（第 3/12 步）」—— 轮次超过 1 才把轮次也带上，免得平时太啰嗦。 */
function thinkLabel(e) {
  const step = Number(e.step) || 0
  // 不限步数时主进程发的是 Infinity —— 不能拼成「第 3/Infinity 步」，只报当前步。
  const n = Number(e.maxSteps)
  const total = Number.isFinite(n) && n > 0 ? n : 0
  const round = Number(e.round) || 1
  const at = step && total ? `第 ${step}/${total} 步` : step ? `第 ${step} 步` : ''
  return round > 1 ? `正在思考（第 ${round} 轮${at ? ' · ' + at : ''}）` : `正在思考${at ? '（' + at + '）' : ''}`
}

/** 选工具那一行：skill 类单独说「加载 skill：名字」，其余说「用工具：中文标签」。 */
function pickLabel(e) {
  if (isSkillStep(e)) {
    const name = String(e.args?.name ?? e.args?.skill ?? '').trim()
    return e.tool === 'list_skills' ? '翻 skill 目录' : `加载 skill：${name || '（没给名字）'}`
  }
  return `用工具：${toolLabel(e.tool)}`
}

/** 现在这个对话框是谁：'maker' 制作 Agent / 'editor' 剪辑师。 */
const isEditor = () => state.who === 'editor'

/** 当前这位 Agent 的历史与待确认动作 —— 两个人各读各的，绝不串。 */
function currentAgent() {
  if (isEditor()) return state.editorState ?? { history: [], pending: null, mode: 'step' }
  return state.project?.agent ?? { history: [], pending: null, mode: 'step' }
}

/**
 * 验收用的发送通道替身（平时是 null）。
 *
 * 为什么需要它：contextBridge 暴露的 api 对象是冻结的，验收脚本直接
 * `api.agentSend = fn` 会被静默忽略（不报错、也不生效），于是「真发一轮」
 * 成了唯一能测到「跑完自动发队列」的路 —— 那要花真钱。
 * 这里留一个显式的口子：设了就优先用它，不设就跟以前完全一样。
 */
let agentSendOverride = null

/** 按人切 API：两个人走的是两组完全不同的 IPC。 */
const apiFor = () => {
  const base = isEditor()
    ? {
        send: api.editorSend,
        approve: api.editorApprove,
        skip: api.editorSkip,
        abort: api.editorAbort,
        setMode: api.editorSetMode,
        reset: api.editorReset,
        state: api.editorState,
      }
    : {
        send: api.agentSend,
        approve: api.agentApprove,
        skip: api.agentSkip,
        abort: api.agentAbort,
        setMode: api.agentSetMode,
        reset: api.agentReset,
        state: api.agentState,
      }
  return agentSendOverride ? { ...base, send: agentSendOverride } : base
}

/** 拉一次剪辑师的状态（切过去 / 有事件 / 刷新项目时调用）。 */
async function loadEditorState() {
  const id = state.project?.id
  if (!id || !api.editorState) return null
  try {
    const r = await api.editorState(id)
    state.editorState = r.ok ? r.data : null
  } catch {
    state.editorState = null
  }
  return state.editorState
}

// ------------------------------------------------------------------ 多会话（2026-12-21）
//
// 排版：右栏头部下面一条「会话条」（当前会话名 + ＋新会话），点会话条弹出浮层列表。
// 数据：活动会话仍然是 project.agent（根），其它会话存在 project.agent.sessions；
// 切换 / 新建 / 删除都走主进程，返回该会话的完整 agentState，前端照着替换。

function currentSessionId() {
  if (isEditor()) return ''
  return String(state.activeSessionId || state.project?.agent?.activeSessionId || 'main')
}

function sessionLabelOf(id) {
  const hit = (state.sessions || []).find((s) => String(s.id) === String(id))
  if (hit?.title) return hit.title
  if (state.project?.agent?.activeSessionId && String(id) === String(state.project.agent.activeSessionId)) {
    return state.project.agent.sessionTitle || '新会话'
  }
  return '新会话'
}

function isSessionBusy(id) {
  return (state.sessionRunning || []).map(String).includes(String(id || ''))
}

function fmtSessTime(ms) {
  const n = Number(ms) || 0
  if (!n) return ''
  const d = new Date(n)
  const now = new Date()
  const p = (x) => String(x).padStart(2, '0')
  if (d.toDateString() === now.toDateString()) return `${p(d.getHours())}:${p(d.getMinutes())}`
  return `${d.getMonth() + 1}-${p(d.getDate())}`
}

/** 把主进程返回的 agentState 应用到当前界面状态（切换 / 新建 / 删除后共用）。 */
function applyAgentState(st) {
  if (!st || !state.project) return
  const cur = state.project.agent || {}
  state.project.agent = {
    ...cur,
    history: Array.isArray(st.history) ? st.history : [],
    pending: st.pending ?? null,
    mode: st.mode ?? cur.mode,
    draftTarget: st.draftTarget ?? cur.draftTarget,
    progress: st.progress ?? null,
    turns: st.turns ?? cur.turns,
    sessionTitle: st.sessionTitle || '',
    activeSessionId: st.activeSessionId || st.sessionId || cur.activeSessionId || 'main',
  }
  state.activeSessionId = String(st.sessionId || st.activeSessionId || state.project.agent.activeSessionId || 'main')
  if (Array.isArray(st.sessions)) state.sessions = st.sessions
  if (Array.isArray(st.running)) state.sessionRunning = st.running
}

function syncSessionBar() {
  const bar = $('#sess-bar')
  if (!bar) return
  const show = Boolean(state.project) && !isEditor()
  bar.hidden = !show
  if (!show) { closeSessionMenu(); return }
  const sid = currentSessionId()
  const title = $('#sess-current-title')
  if (title) title.textContent = sessionLabelOf(sid)
  const busy = isSessionBusy(sid)
  const pending = Boolean(currentAgent()?.pending)
  const stEl = $('#sess-current-state')
  if (stEl) {
    stEl.textContent = busy ? '运行中' : pending ? '待确认' : ''
    stEl.className = 'sess-state' + (busy ? ' run' : pending ? ' wait' : '')
  }
  const cur = $('#sess-current')
  if (cur) {
    cur.classList.toggle('busy', busy)
    cur.setAttribute('aria-expanded', $('#sess-menu') && !$('#sess-menu').hidden ? 'true' : 'false')
  }
}

function closeSessionMenu() {
  const menu = $('#sess-menu')
  if (menu) menu.hidden = true
  const cur = $('#sess-current')
  if (cur) cur.setAttribute('aria-expanded', 'false')
}

function renderSessionMenu() {
  const menu = $('#sess-menu')
  if (!menu) return
  menu.innerHTML = ''
  const list = Array.isArray(state.sessions) ? state.sessions : []
  const activeId = currentSessionId()
  const head = el('div', 'sess-menu-head')
  head.appendChild(el('span', 'sess-menu-title', `会话（${list.length}）`))
  menu.appendChild(head)
  const box = el('div', 'sess-list')
  for (const s of list) {
    const running = isSessionBusy(s.id)
    const row = el('div', `sess-item${String(s.id) === activeId ? ' active' : ''}${running ? ' running' : ''}`)
    row.dataset.id = s.id
    const dot = el('span', 'sess-dot' + (running ? ' run' : s.hasPending ? ' wait' : ''))
    row.appendChild(dot)
    const main = el('button', 'sess-main')
    main.type = 'button'
    main.title = s.preview ? `${s.title || '新会话'}\n${s.preview}` : (s.title || '新会话')
    main.appendChild(el('span', 'sess-item-title', s.title || '新会话'))
    const bits = []
    if (running) bits.push('运行中')
    else if (s.hasPending) bits.push('待确认')
    if (s.messageCount) bits.push(`${s.messageCount} 条`)
    if (s.updatedAt) bits.push(fmtSessTime(s.updatedAt))
    main.appendChild(el('span', 'sess-item-meta', bits.join(' · ') || '空会话'))
    main.onclick = () => { closeSessionMenu(); if (String(s.id) !== activeId) void switchAgentSession(s.id) }
    row.appendChild(main)
    const ren = el('button', 'sess-act', '改')
    ren.type = 'button'
    ren.title = '重命名这个会话'
    ren.onclick = (e) => { e.stopPropagation(); void renameAgentSession(s.id, s.title) }
    row.appendChild(ren)
    const del = el('button', 'sess-act danger', '删')
    del.type = 'button'
    del.title = running ? '正在跑，先暂停再删' : '删除这个会话'
    del.disabled = running
    del.onclick = (e) => { e.stopPropagation(); void deleteAgentSession(s.id, s.title) }
    row.appendChild(del)
    box.appendChild(row)
  }
  menu.appendChild(box)
}

function toggleSessionMenu() {
  const menu = $('#sess-menu')
  if (!menu) return
  if (menu.hidden) {
    renderSessionMenu()
    menu.hidden = false
  } else {
    menu.hidden = true
  }
  syncSessionBar()
}

/** 拉会话列表 + 正在跑的会话（打开项目 / 每轮结束 / 切会话后）。 */
async function loadSessions() {
  const id = state.project?.id
  if (!id || isEditor()) {
    state.sessions = []
    state.sessionRunning = []
    syncSessionBar()
    return
  }
  try {
    const r = await api.agentSessions(id)
    if (r.ok && r.data) {
      state.sessions = Array.isArray(r.data.sessions) ? r.data.sessions : []
      state.activeSessionId = String(r.data.activeId || state.project?.agent?.activeSessionId || state.activeSessionId || 'main')
      state.sessionRunning = Array.isArray(r.data.running) ? r.data.running : []
    }
  } catch { /* 拉不到保持现状 */ }
  syncSessionBar()
  if ($('#sess-menu') && !$('#sess-menu').hidden) renderSessionMenu()
}

let sessionsRefreshTimer = null
function refreshSessionsSoon() {
  clearTimeout(sessionsRefreshTimer)
  sessionsRefreshTimer = setTimeout(() => { loadSessions().catch(() => {}) }, 350)
}

/** 切换会话：主进程把目标会话换到根上并返回完整状态。 */
async function switchAgentSession(sid) {
  const id = state.project?.id
  const target = String(sid || '')
  if (!id || !target || target === currentSessionId()) return
  try {
    const r = await api.agentSessionSwitch(id, target)
    if (!r.ok) { toast(r.error || '切换会话失败', 'error'); return }
    applyAgentState(r.data)
    state.activeSessionId = target
    AGENT_TRACE.length = 0
    AGENT_TRACE_DONE.maker.length = 0
    agentBusy = isSessionBusy(target)
    const pending = Boolean(state.project?.agent?.pending)
    setAgentStatus(agentBusy ? '正在工作…' : pending ? '等你点头' : '待命', agentBusy)
    renderMessages()
    queueRender()
    syncSessionBar()
    syncAgentMode()
    loadSessions().catch(() => {})
  } catch (e) {
    toast(String(e?.message || e), 'error')
  }
}

/** 新建会话：当前会话归档，换到一条空会话。 */
async function newAgentSession() {
  const id = state.project?.id
  if (!id) return toast('先打开一个项目', 'warn')
  if (isEditor()) return
  try {
    const r = await api.agentSessionNew(id, {})
    if (!r.ok) { toast(r.error || '新建会话失败', 'error'); return }
    applyAgentState(r.data)
    AGENT_TRACE.length = 0
    AGENT_TRACE_DONE.maker.length = 0
    agentBusy = isSessionBusy(state.activeSessionId)
    setAgentStatus('待命', false)
    renderMessages()
    queueRender()
    syncSessionBar()
    syncAgentMode()
    toast('已开一个新会话', 'info')
    try { $('#input')?.focus?.() } catch { /* 输入框可能不在 */ }
    loadSessions().catch(() => {})
  } catch (e) {
    toast(String(e?.message || e), 'error')
  }
}

async function renameAgentSession(sid, curTitle) {
  const id = state.project?.id
  if (!id) return
  const next = await askText({ title: '重命名会话', desc: '只是改个名字，对话内容不变。', value: curTitle || '' })
  if (next == null) return
  const clean = String(next).trim()
  if (!clean) return toast('名字不能为空', 'warn')
  try {
    const r = await api.agentSessionRename(id, sid, clean)
    if (!r.ok) { toast(r.error || '改名失败', 'error'); return }
    await loadSessions()
    if (String(sid) === currentSessionId() && state.project?.agent) state.project.agent.sessionTitle = clean
    syncSessionBar()
    if ($('#sess-menu') && !$('#sess-menu').hidden) renderSessionMenu()
  } catch (e) {
    toast(String(e?.message || e), 'error')
  }
}

async function deleteAgentSession(sid, title) {
  const id = state.project?.id
  if (!id) return
  if (isSessionBusy(sid)) return toast('这个会话还在跑，先暂停再删', 'warn')
  const wasActive = String(sid) === currentSessionId()
  const ok = await askConfirm({
    title: `删除会话「${title || '新会话'}」？`,
    desc: '会删掉这条会话的全部对话记录；项目里的章节、角色、分镜、图片、视频、音乐一个都不动。删了找不回来。',
    okText: '删除',
    danger: true,
  })
  if (!ok) return
  try {
    const r = await api.agentSessionDelete(id, sid)
    if (!r.ok) { toast(r.error || '删除失败', 'error'); return }
    applyAgentState(r.data)
    if (wasActive) {
      AGENT_TRACE.length = 0
      AGENT_TRACE_DONE.maker.length = 0
      agentBusy = isSessionBusy(state.activeSessionId)
      setAgentStatus(agentBusy ? '正在工作…' : (state.project?.agent?.pending ? '等你点头' : '待命'), agentBusy)
      renderMessages()
      queueRender()
      syncAgentMode()
    }
    syncSessionBar()
    loadSessions().catch(() => {})
    toast('会话已删除', 'info')
  } catch (e) {
    toast(String(e?.message || e), 'error')
  }
}

/**
 * 压缩摘要卡：默认收起，点开能看到被压掉的原文（wireSkip 的那些）。
 *
 * 用户 m39552：压缩之后历史「直接看不见了」，只剩一行摘要。
 * 原文其实还在 history 里（只是不再发给模型），所以这里能原样展开。
 */
function appendCompactRow(box, m) {
  const row = el('div', 'compact-row ' + (m.role || ''))
  const who = m.role === 'user' ? '你' : m.role === 'assistant' ? '它' : m.tool || '工具'
  row.appendChild(el('span', 'compact-who', who))
  row.appendChild(el('span', 'compact-text', String(m.text || m.feed || '').slice(0, 1200)))
  box.appendChild(row)
}

/** 存档按钮：更早那几轮的原文不在 history 里，去 .agent-compact.json 取回来。 */
function compactMoreButton(body, rows, it, projectId) {
  if (!it.blockId || it.originalsInline) return
  if (it.originalDropped) {
    body.appendChild(el('div', 'compact-more-note', '原文已超出保留上限，只剩上面的摘要'))
    return
  }
  const more = el('button', 'compact-more', '看更早的原文（存档）')
  more.onclick = async () => {
    more.disabled = true
    more.textContent = '读存档…'
    try {
      const r = await window.manju.compactBlock(projectId, it.blockId)
      let b = (r && r.data) || r || {}
      if (b && b.data) b = b.data
      if (b.originalDropped) {
        more.textContent = '更早的原文超出保留上限了，只剩摘要'
        return
      }
      const orig = Array.isArray(b.original) ? b.original : []
      if (!orig.length) {
        more.textContent = '存档里没有原文（这一块当时只留了摘要）'
        return
      }
      for (const m of orig) appendCompactRow(rows, m)
      more.remove()
    } catch (e) {
      more.disabled = false
      more.textContent = '读存档失败：' + ((e && e.message) || e)
    }
  }
  body.appendChild(more)
}

function compactCard(it) {
  const d = el('details', 'compact-card')
  const s = el('summary', 'compact-sum')
  const n = it.compressed?.length || 0
  // 老记录只有 text，没有 items 字段 —— 从文案里把条数抠出来，别显示「0 条」。
  const mm = /前面\s*(\d+)\s*条/.exec(String(it.text || ''))
  // 摘要文本里的「前面 N 条」是**上一次**压缩时的数字；这次吞进卡里的可能是更多（n）。
  // 取三者最大，别让标题说 27 条、点开却有一百多条（2026-12-09 m41136 顺手修）。
  const total = Math.max(Number(it.items) || 0, mm ? Number(mm[1]) : 0, n) || 0
  // 有折叠区间就按区间说话（对齐 DSH 的 m00150–m00220）
  const hint = n ? ' · 点开看原文' : it.originalsInline ? ' · 原文就在下面' : it.originalDropped ? ' · 只剩摘要' : it.blockId ? ' · 点开看原文' : ''
  s.textContent = it.foldFrom && it.foldTo
    ? `【折叠】${it.foldFrom}–${it.foldTo}（${total} 条）${hint}`
    : `前面 ${total} 条历史已压缩成摘要${hint}`
  d.appendChild(s)
  // 展开后先看到的是**当时的对话与动作**，摘要放最后（用户 m41136：点开只想看之前聊了什么）。
  const body = el('div', 'compact-body')
  const rows = el('div', 'compact-rows')
  for (const m of it.compressed || []) appendCompactRow(rows, m)
  body.appendChild(rows)
  compactMoreButton(body, rows, it, state.project?.id || '')
  body.appendChild(el('div', 'compact-sum-sep', '这一段摘要'))
  body.appendChild(el('div', 'compact-sum-text', it.text || ''))
  d.appendChild(body)
  return d
}
function renderMessages() {
  const box = $('#messages')
  holdScroll(box)
  box.innerHTML = ''
  const ag = currentAgent()
  const allHist = ag?.history ?? []
  // 2026-12-09（m41417）：像 DSH 一样往上滚看历史。默认铺最近 400 条，
  // 再往上还有的话，顶部给一个「看更早的」按钮，点一次多铺 400 条。
  const HIST_CAP = Math.max(200, Number(state.histShown) || 400)
  const histCut = Math.max(0, allHist.length - HIST_CAP)
  const hist = histCut ? allHist.slice(histCut) : allHist
  // 旧的纯聊天记录只有制作 Agent 那边有；剪辑师没有 chat 这回事
  const chat = isEditor() ? [] : (state.project?.chat ?? [])

  // 还没跟 Agent 说过话：旧聊天记录照样显示，一条都没有才给欢迎页
  if (!hist.length) {
    if (chat.length) {
      for (const m of chat) box.appendChild(bubble(m.role, m.text ?? m.content ?? '', '', null, false, [], { at: m.at || 0 }))
      mountTrace(box, null)
      box.scrollTop = box.scrollHeight
      return
    }
    if (isEditor()) {
      box.appendChild(editorWelcome())
      mountTrace(box, null)
      syncAgentMode()
      loadAgentTools()
      return
    }
    const w = el('div', 'welcome')
    w.appendChild(el('h2', null, '从一句话开始'))
    w.appendChild(
      el('p', null, '在下面说你想拍什么，或者直接让它做某一章。它会自己读正文、拆镜、写描述、出图出视频，每一步都摆在这儿给你看。'),
    )
    const chips = el('div', 'chips')
    for (const [label, text] of [
      ['看第一章现状', '看一眼第 1 章现在做到哪了，把没做完的列给我'],
      ['接着做第 1 章', '接着做第 1 章，从还没做完的地方往下走'],
      ['先修问题', '第 1 章有几处画风不一致、衣服穿错的，先找出来给我看'],
    ]) {
      const b = el('button', 'chip', label)
      b.dataset.fill = text
      b.onclick = () => { $('#input').value = text; $('#input').focus() }
      chips.appendChild(b)
    }
    w.appendChild(chips)
    const imp = el('p', 'welcome-import')
    imp.appendChild(document.createTextNode('手上已经有小说？'))
    const impBtn = el('button', 'link', '导入一本 TXT')
    impBtn.onclick = () => importNovel()
    imp.appendChild(impBtn)
    imp.appendChild(document.createTextNode('，它读完之后先给你一份梗概。'))
    // 2026-12-06 审计：原来写的是「导入前先把简介/目录/作者的话删掉」。
    // 现在拆章会自己跳过开头那段目录行、也会把空章挑出来提示，用户不用先手工改稿；
    // 提示改成「导进来先看一眼章卡」更有用。
    const tip = el(
      'span',
      'import-tip',
      '提示：导进来先看一眼左边的章卡。开头只有章名的目录行会被自动跳过；「第一卷」这类分卷标题会显示成空章，删掉就行。',
    )
    imp.appendChild(document.createElement('br'))
    imp.appendChild(tip)
    w.appendChild(imp)
    box.appendChild(w)
    mountTrace(box, null)
    return
  }

  // 连续的工具步归成一组：读一镜 → 改一镜 → 再读一镜，本来就是同一件事的过程。
  // （早先按 kind 死分会把它们切成一条一条，反而折不起来。）
  if (histCut > 0) {
    const older = el('button', 'load-older', `看更早的（还有 ${histCut} 条）`)
    older.onclick = () => { state.histShown = HIST_CAP + 400; renderMessages() }
    box.appendChild(older)
  }
  const seq = []
  let lastUserRef = ''
  for (let hi = 0; hi < hist.length; hi++) {
    const h = hist[hi]
    // 压缩摘要 + 紧随其后的「被压掉原文」（wireSkip）：合成一张可展开的卡。
    if (h && h.role === 'compact') {
      // 2026-12-09（用户 m41417「上划就能看到历史会话」）：不再把后面几十条原文一口吞进卡片，
      // 它们照常当消息画出来；摘要卡只当一条分隔条。只有那一段原文已经不在 history 里
      // （更早的压缩删过）时，才给「看更早的原文（存档）」按钮去 .agent-compact.json 取。
      const hasInline = Boolean(h.foldFrom) && hist.some((x) => x && x.ref === h.foldFrom)
      seq.push({ ...h, compressed: [], originalsInline: hasInline })
      continue
    }
    const isTool = h.role === 'tool'
    const last = seq[seq.length - 1]
    if (isTool && last && last.group) last.items.push(h)
    else if (isTool) seq.push({ group: true, items: [h] })
    else {
      if (h.role === 'user') lastUserRef = h.ref || ''
      seq.push(h.role === 'assistant' ? { ...h, _prevUserRef: lastUserRef } : h)
    }
  }
  const modelTag = currentModelTag()
  for (let i = 0; i < seq.length; i++) {
    const it = seq[i]
    if (it.group && it.items.length >= 2) box.appendChild(groupCard(it))
    else if (it.group) box.appendChild(stepCard(it.items[0]))
    else if (it.role === 'compact') box.appendChild(compactCard(it))
    else if (it.role === 'user') box.appendChild(bubble('user', it.text || '', '', null, false, it.images || [], { at: it.at, ref: it.ref || '', audio: it.audio || null }))
    else
      box.appendChild(
        // 后面已经有人说过话 → 这条回复的选项早就选过了，画成禁用态
        bubble('assistant', it.text || '', it.thought, it.options, optionsUsed(seq, i), [], {
          at: it.at, ref: it.ref || '', prevUserRef: it._prevUserRef || '', modelLabel: modelTag,
        }),
      )
  }
  if (ag?.pending) box.appendChild(pendingCard(ag.pending))
  // 过程标签：这一轮还在跑就挂最后；已经说完了就插在它那句话前面（过程在前、结论在后）
  mountTrace(box, lastReply(box))
  box.scrollTop = box.scrollHeight
  syncAgentMode()
  loadAgentTools()
}

/** 剪辑师的欢迎页：不问「你想拍什么」，只问「要剪哪一章、怎么剪」。 */
function editorWelcome() {
  const w = el('div', 'welcome')
  w.appendChild(el('h2', null, '我是剪辑师'))
  w.appendChild(
    el(
      'p',
      null,
      '你把镜头出好了，我把它剪成一条片子。先说剪哪一章 —— 我会先看清有哪些镜、各多长，写一份决定书给你过目，你点头我才真剪。剪完我自己看一遍，有问题会告诉你该重出哪几镜。',
    ),
  )
  const chips = el('div', 'chips')
  const chs = chapterList()
  const picks = [
    ['看这一章能剪什么', (ch) => `看一眼${ch}有哪些镜能剪，把每镜的时长和台词列给我`],
    ['先写决定书', (ch) => `给${ch}写一份剪辑决定书：过场压短、重复的砍掉，先别剪`],
    ['照决定书剪', (ch) => `按现在的决定书把${ch}剪出来`],
    ['剪完审一遍', (ch) => `把${ch}最近那条成片审一遍，告诉我哪里接得不对`],
  ]
  for (const [label, make] of picks) {
    const b = el('button', 'chip', label)
    b.onclick = () => {
      // 没选章就默认第一章；有章就把章名带进话里，省得它再猜
      const ch = state.chapterId ? chapterLabel(state.chapterId) : chs[0] ? chs[0].name : '第一章'
      $('#input').value = make(ch)
      $('#input').focus()
    }
    chips.appendChild(b)
  }
  w.appendChild(chips)

  const tip = el('p', 'welcome-import')
  tip.appendChild(
    document.createTextNode(
      '我只剪，不改剧本、不改分镜、不重出图。发现某镜素材根本不能用，我会点名告诉你是哪一镜、什么毛病。',
    ),
  )
  w.appendChild(tip)
  return w
}

/** 当前项目的章节数组（给欢迎页的快捷话术用）。 */
function chapterList() {
  return state.project?.chapters ?? []
}

function chapterLabel(id) {
  const c = chapterList().find((x) => x.id === id)
  return c ? `${c.name}` : id
}

/**
 * 左边那个切换器：把「谁在干活」同步到界面。
 *
 * 名单来自 设置 → Agent 预设（主进程 preset:list），所以这里只负责渲染：
 * 按钮上写当前这位的名字，点开列全部预设（带一句说明），选谁就把谁设成 active。
 * state.who 仍然只有 maker / editor 两个值 —— 它决定走哪套循环和 IPC，
 * 预设只是在这两个 runner 之上换了张脸。
 */
function syncWhoSwitch() {
  const box = $('#who-current-name')
  // 只列短剧这一侧用得上的：maker / editor 专属 + 通用的（scope:'any'）。
  // 「小说家」在这儿是个无效选项：点它只会把 state.who 设成 novel，
  // 而短剧界面根本没有那套循环。
  const scopeOf = (p) => {
    const s = String(p.scope || '')
    if (s === 'any' || s === 'maker' || s === 'editor' || s === 'novel') return s
    return p.runner === 'novel' ? 'novel' : p.runner === 'editor' ? 'editor' : 'maker'
  }
  const items = (state.presets?.items || []).filter((p) => scopeOf(p) !== 'novel')
  const expertItems = state.experts?.items || []
  const exCur = expertItems.find((x) => x.id === state.experts?.active)
  const cur = items.find((p) => p.id === state.presets?.active)
  // 专家包选中时，当前身份显示专家名（专家优先于预设；不选专家就还是预设）。
  if (box) box.textContent = exCur?.name || cur?.name || (isEditor() ? '剪辑师' : '制作 Agent')
  const presetActiveId = exCur ? '' : state.presets?.active

  const menu = $('#who-menu')
  if (menu) {
    menu.replaceChildren()
    // 专家包（短剧模式专属，2026-12-19）
    if (expertItems.length) {
      menu.appendChild(el('div', 'who-menu-empty', '专家包（短剧）· 选哪个用哪个'))
      for (const x of expertItems) {
        const on = x.id === state.experts?.active
        const b = el('button', `who-item who-expert${on ? ' active' : ''}`)
        b.type = 'button'
        b.setAttribute('role', 'option')
        b.setAttribute('aria-selected', on ? 'true' : 'false')
        b.appendChild(el('span', 'who-item-name', `${x.name} · ${x.expertType === 'team' ? `专家团 ${x.memberCount} 人` : '专家'}`))
        const desc = x.profession || x.description || ''
        if (desc) b.appendChild(el('span', 'who-item-desc', desc))
        b.onclick = () => { closeWhoMenu(); pickExpert(x.id) }
        menu.appendChild(b)
      }
    }
    if (!items.length) {
      menu.appendChild(el('div', 'who-menu-empty', '预设还没读出来'))
    } else {
      for (const p of items) {
        const on = p.id === presetActiveId
        const b = el('button', `who-item${on ? ' active' : ''}`)
        b.type = 'button'
        b.setAttribute('role', 'option')
        b.setAttribute('aria-selected', on ? 'true' : 'false')
        b.appendChild(el('span', 'who-item-name', p.name + (p.builtin ? '' : ' ·自建')))
        if (p.description) b.appendChild(el('span', 'who-item-desc', p.description))
        b.onclick = () => { closeWhoMenu(); selectPreset(p.id) }
        menu.appendChild(b)
      }
    }
    const foot = el('button', 'who-menu-foot', '＋ 加一个预设…（设置 → Agent 预设）')
    foot.type = 'button'
    foot.onclick = () => { closeWhoMenu(); openSettingsAt('presets') }
    menu.appendChild(foot)
  }
  paintQuickChips()

  const input = $('#input')
  if (input) {
    // 上排快捷按钮已经把三个示例说完了，placeholder 再复述一遍是重复噪音 ——
    // 这里只说「怎么发」，示例留给按钮点。
    input.placeholder = isEditor()
      ? '跟剪辑师说点什么…（Enter 发送，Shift+Enter 换行）'
      : '跟 Agent 说点什么…（Enter 发送，Shift+Enter 换行）'
  }
  const send = $('#btn-send')
  if (send) setTip(send, isEditor() ? '交给剪辑师（Enter 发送）' : '交给 Agent（Enter 发送）')
  const clr = $('#btn-clear-chat')
  if (clr) setTip(clr, isEditor() ? '清掉剪辑师的对话记录（成片和决定书都不动）' : '永久删掉这个项目的对话记录（会先问一次，删了找不回来）')
}

function openWhoMenu() {
  const m = $('#who-menu')
  const b = $('#who-current')
  if (!m || !b) return
  m.hidden = false
  b.setAttribute('aria-expanded', 'true')
}
function closeWhoMenu() {
  const m = $('#who-menu')
  const b = $('#who-current')
  if (!m || !b) return
  m.hidden = true
  b.setAttribute('aria-expanded', 'false')
}
function toggleWhoMenu() {
  const m = $('#who-menu')
  if (!m) return
  if (m.hidden) openWhoMenu()
  else closeWhoMenu()
}

/**
 * 选一个预设：先让主进程记住（下次开软件还是这位），再按它的 runner 切人。
 *
 * 顺序不能反 —— 先切界面再存盘的话，存盘失败时界面已经在骗人了。
 */
async function selectPreset(id) {
  try {
    await api.presetSetActive(id)
  } catch (e) {
    toast(`换不了这个人：${e?.message || e}`, 'err')
    return
  }
  // 选了预设 = 不再用专家包（「选哪个用哪个，不选就是不用」；2026-12-19）。
  if (state.experts?.active) {
    try { await api.expertSetActive('drama', '') } catch { /* 清不掉也不挡换预设 */ }
    await loadExperts()
  }
  const p = (state.presets.items || []).find((x) => x.id === id)
  const scopeOf = (q) => {
    const s = String(q?.scope || '')
    if (s === 'any' || s === 'maker' || s === 'editor' || s === 'novel') return s
    return q?.runner === 'novel' ? 'novel' : q?.runner === 'editor' ? 'editor' : 'maker'
  }
  const sc = scopeOf(p)
  // 小说那套预设不属于短剧界面：只把主进程里的 novel active 换掉，
  // 界面上的 state.who 一个字节都不动 —— 短剧只有 maker / editor 两套循环，
  // 把 who 设成 'novel' 会让后面所有 isEditor()/switchWho 的判断落空。
  if (sc === 'novel') {
    state.presets.byRunner = { ...(state.presets.byRunner || {}), novel: id }
    toast(`小说模式换成「${p.name}」了`)
    return
  }
  // 通用预设：主进程已经把 maker 和 novel 一起换了，这边跟着记两笔。
  // state.who 不动 —— 它说的是「用哪套循环」，通用预设借用当前项目自己那套。
  if (sc === 'any') {
    state.presets = {
      ...(state.presets || {}),
      active: id,
      byRunner: { ...(state.presets.byRunner || {}), maker: id, novel: id },
    }
    toast(`两个模式都换成「${p.name}」了`)
    await switchWho(isEditor() ? 'editor' : 'maker')
    syncWhoSwitch()
    return
  }
  state.presets = { ...(state.presets || {}), active: id, byRunner: { ...(state.presets.byRunner || {}), [sc]: id } }
  await switchWho(sc)
  syncWhoSwitch()
}

/** 拉一次预设名单（启动、进设置页改完、右上角打开下拉前都可以调）。 */
async function loadPresets() {
  const empty = { active: '', byRunner: {}, runners: [], items: [] }
  await loadExperts()
  try {
    const r = await api.presetList()
    // call() 统一包成 {ok, data}，名单在 data 里 —— 直接拿 r 当名单会让 items 永远是 undefined，
    // 界面上表现为「0 个预设，当前用「（没选）」」、下拉里只有一行「预设还没读出来」。
    state.presets = r?.ok && r.data ? r.data : empty
  } catch {
    state.presets = state.presets || empty
  }
  // 「现在是谁」按 runner 分开记（主进程的 activeByRunner）：短剧这一侧只关心
  // maker / editor 两个 runner，小说那边选的是谁跟这儿没关系。
  const byRunner = state.presets.byRunner || {}
  const mine = byRunner[state.who] || byRunner.maker || state.presets.active || ''
  state.presets.active = mine
  const cur = (state.presets.items || []).find((p) => p.id === mine)
  // 只有选中了「剪辑师」才切到剪辑循环。通用预设（scope:'any'，runner 为空）
  // 借用当前项目自己那套循环，绝不能把 state.who 写成空字符串 ——
  // 那会让后面每个 isEditor() 判断都落空，界面卡在半截。
  // 专家包激活时统一走制作循环（专家只挂在 maker/novel 两套循环上）。
  if (!state.experts?.active && cur && (cur.runner === 'editor' || cur.runner === 'maker') && cur.runner !== state.who) {
    state.who = cur.runner
  }
  return state.presets
}

/** 拉一次短剧模式的专家包名单（主进程 expert:list('drama')）。没装过就是空名单。 */
async function loadExperts() {
  const empty = { active: '', items: [] }
  try {
    const r = await api.expertList('drama')
    state.experts = r?.ok && r.data ? { active: r.data.active || '', items: r.data.items || [] } : empty
  } catch {
    state.experts = state.experts || empty
  }
  paintQuickChips()
  return state.experts
}

/** 右栏输入框上方那三条快捷话术：专家包激活时换成它的 quickPrompts，取消后还原默认。 */
const QUICK_CHIP_DEFAULTS = []
function paintQuickChips() {
  const chips = [...document.querySelectorAll('.quick-chip')]
  if (!chips.length) return
  if (!QUICK_CHIP_DEFAULTS.length) {
    for (const b of chips) QUICK_CHIP_DEFAULTS.push({ text: b.textContent, fill: b.dataset.fill || '' })
  }
  const ex = (state.experts?.items || []).find((x) => x.id === state.experts?.active)
  const qp = (ex?.quickPrompts || []).slice(0, chips.length)
  chips.forEach((b, i) => {
    const d = QUICK_CHIP_DEFAULTS[i] || { text: '', fill: '' }
    if (qp[i]) { b.textContent = qp[i]; b.dataset.fill = qp[i] }
    else { b.textContent = d.text; b.dataset.fill = d.fill }
  })
}

/** 选一个专家包（短剧模式）：主进程记下 active，再把右栏切到制作循环并重画。 */
async function pickExpert(id) {
  try {
    const r = await api.expertSetActive('drama', id)
    if (!r?.ok) throw new Error(r?.error || '选不上')
  } catch (e) {
    toast(`切不了专家包：${e?.message || e}`, 'err')
    return
  }
  await loadExperts()
  if (state.who !== 'maker') await switchWho('maker')
  syncWhoSwitch()
  const ex = (state.experts.items || []).find((x) => x.id === id)
  toast(`已切换到专家包「${ex?.name || id}」，下一轮对话生效`)
}

/** 换人：只切界面和状态，不动任何数据。 */
async function switchWho(who) {
  const next = who === 'editor' ? 'editor' : 'maker'
  if (next === state.who) {
    syncWhoSwitch()
    return
  }
  state.who = next
  syncWhoSwitch()
  // 多会话：剪辑师只有一条对话（没有会话条），切回制作 Agent 时把当前会话的忙碌状态接上
  agentBusy = next === 'editor' ? false : isSessionBusy(currentSessionId())
  const pending = next !== 'editor' && Boolean(state.project?.agent?.pending)
  setAgentStatus(next === 'editor' ? '剪辑师待命' : (agentBusy ? '正在工作…' : pending ? '等你点头' : 'Agent 待命'), agentBusy)
  syncSessionBar()
  if (next === 'editor') await loadEditorState()
  else loadSessions().catch(() => {})
  clearTrace()
  queueRender()
  renderMessages()
}

/**
 * 一组「真能点」的选项（短剧侧）。
 *
 * 跟小说模式 renderer/novel-mode.js 的 optionsRow 是同一套协议：Agent 在回复里
 * 附带 options（见 core/agent/continuation.js 的 normalizeOptions），这里照实画
 * 按钮，点一下等于替用户把那句话发出去。两边的形状必须一致 —— 协议只有一份，
 * 谁也不能自己发明字段。
 *
 * 点完整组锁死（用户 m05982 要求，与小说侧同步）：选项是「这个岔路口往哪走」，
 * 选完路口就过去了。留着还能点，人会以为没生效、反复点同一条，屏幕上多出几条
 * 一模一样的话。要换主意直接在输入框里说。
 *
 * @param {Array} opts      选项数组
 * @param {Function} onPick 点了回调
 * @param {boolean} used    这条回复已经被选过（历史重放时用），直接画成禁用态
 */
function optionsRow(opts, onPick, used = false) {
  const wrap = el('div', 'bubble-options')
  const buttons = []
  if (used) wrap.classList.add('used')
  for (const o of opts) {
    const b = el('button', 'opt-btn')
    b.type = 'button'
    b.appendChild(el('span', 'opt-label', o.label || o.text || ''))
    if (o.detail) b.appendChild(el('span', 'opt-detail', o.detail))
    b.onclick = () => {
      if (wrap.classList.contains('used')) return
      wrap.classList.add('used')
      for (const x of buttons) {
        x.classList.remove('picked')
        x.disabled = true
      }
      b.classList.add('picked')
      onPick(o)
    }
    if (used) b.disabled = true
    buttons.push(b)
    wrap.appendChild(b)
  }
  return wrap
}

/**
 * 这条回复的选项是不是已经被用过了。
 *
 * 判据：它后面还有用户消息 —— 说明人已经说过话了，这个岔路口过去了。
 * 不在 history 里另记「选了哪个」字段：那会让 agent 状态多一个只有界面关心的键，
 * 而「后面还有消息」本来就是「已经选过」的同义词，重开软件照样成立。
 */
function optionsUsed(messages, index) {
  for (let i = index + 1; i < messages.length; i++) {
    if (messages[i]?.role === 'user') return true
  }
  return false
}

function bubble(role, text, thought, options, used = false, images = [], meta = {}) {
  const b = el('div', `bubble ${role}`)
  const body = el('div', 'bubble-text')
  // 助手说的是 Markdown（**重点**、- 并列、### 小标题），排一下才读得下去；
  // 用户自己打的字原样显示 —— 他不一定按 Markdown 说话，替他排反而会改掉他想表达的
  const shown = role === 'assistant' ? sanitizeAssistantText(text) : String(text ?? '')
  if (role === 'assistant') body.appendChild(renderRich(shown))
  else body.textContent = shown
  b.appendChild(body)
  const imageStrip = renderAgentImages(images, api.mediaUrl)
  if (imageStrip) b.appendChild(imageStrip)
  // 语音消息：气泡里放一个可播放的小卡（历史里 path 走 manju://，刚发的用 dataBase64）
  const audioStrip = renderAgentAudio(meta.audio, api.mediaUrl)
  if (audioStrip) b.appendChild(audioStrip)
  const t = role === 'assistant' ? sanitizeAssistantText(thought).trim() : String(thought || '').trim()
  if (role === 'assistant' && t && t !== shown.trim()) {
    const line = el('div', 'bubble-thought')
    line.appendChild(el('span', 'bubble-thought-t', '它的想法：'))
    line.appendChild(el('span', null, t))
    b.appendChild(line)
  }
  const opts = Array.isArray(options) ? options : []
  if (role === 'assistant' && opts.length) {
    b.appendChild(optionsRow(opts, (o) => pickOption(o, b), used))
  }
  // 气泡操作条（2026-12-19，仿 WorkBuddy）：用户——时间/复制/回退/编辑；
  // 助手——复制/赞/踩/朗读/转发/重新生成/更多 + 模型标签 + 时间。
  // meta.ref 是这条消息在 history 里的稳定标号（m00012）；没有它（乐观气泡）就只能复制。
  const at = Number(meta.at) || Date.now()
  if (role === 'user') {
    attachUserActions(b, {
      text: shown,
      at,
      toast,
      onRewind: meta.ref && !isEditor() ? () => rewindToMessage(meta.ref, false) : null,
      onEdit: meta.ref && !isEditor() ? () => rewindToMessage(meta.ref, true) : null,
    })
  } else {
    attachAssistantActions(b, {
      text: shown,
      at,
      modelLabel: meta.modelLabel || currentModelTag(),
      fbKey: `${state.project?.id || ''}:${meta.ref || at}`,
      toast,
      onRegenerate: meta.prevUserRef && !isEditor() ? () => regenerateFromUser(meta.prevUserRef) : null,
      onDelete: meta.ref && !isEditor() ? () => deleteFromMessage(meta.ref) : null,
    })
  }
  return b
}

/** 当前模型显示名（助手气泡底部的模型标签；跟着设置里选的模型走）。 */
function currentModelTag() {
  try {
    const c = state.config?.llm
    if (!c) return ''
    const p = c.providers?.[c.active] || {}
    const id = p.model || c.model || ''
    if (!id) return p.label || ''
    const lab = modelLabelOf(c.active, id)
    if (lab && lab !== id) return lab
    if (String(id).startsWith('group/')) return `${String(id).slice(6)} · 路由组`
    const tail = String(id).split('/').filter(Boolean).pop() || id
    return tail.replace(/#[0-9a-f]{4,}$/i, '')
  } catch {
    return ''
  }
}

/** 截断对话到 ref 之前（回退 / 编辑重发 / 重新生成 / 删回复共用）。只动对话，不碰分镜/正文。 */
async function truncateHistoryAt(ref) {
  if (!state.project?.id || !ref || isEditor()) return false
  try {
    const r = await api.agentTruncate(state.project.id, ref, isEditor() ? '' : currentSessionId())
    if (r && r.ok === false) throw new Error(r.error || '回退失败')
  } catch (e) {
    toast(e?.message || '回退失败', 'error')
    return false
  }
  AGENT_TRACE.length = 0
  AGENT_TRACE_DONE[isEditor() ? 'editor' : 'maker'].length = 0
  try { await refreshProject() } catch { /* 读不到就靠 renderMessages 用本地数据 */ }
  renderMessages()
  return true
}

function historyTextByRef(ref) {
  const hist = currentAgent()?.history || []
  const m = hist.find((x) => x?.ref === ref)
  return m ? String(m.text || '') : ''
}

async function rewindToMessage(ref, edit = false) {
  if (agentBusy) { toast('它还在跑，等这一步停了再回退', 'warn'); return }
  const text = historyTextByRef(ref)
  if (!(await truncateHistoryAt(ref))) return
  if (edit) {
    const box = $('#input')
    if (box) { box.value = text; try { box.focus() } catch { /* 输入框可能已重画 */ } }
    toast('已回退到这条，改完再发')
  } else {
    toast('已回退到这条之前')
  }
}

async function deleteFromMessage(ref) {
  if (agentBusy) { toast('它还在跑，等这一步停了再删', 'warn'); return }
  if (await truncateHistoryAt(ref)) toast('已删除这条回复及之后')
}

async function regenerateFromUser(userRef) {
  if (agentBusy) { toast('它还在跑，等这一步停了再试', 'warn'); return }
  const text = historyTextByRef(userRef).trim()
  if (!text) { toast('找不到这一轮的用户消息了', 'error'); return }
  if (!(await truncateHistoryAt(userRef))) return
  await sendNow(text, false)
}

/**
 * 点了一个选项：把那句话替用户发出去。
 *
 * 走和输入框完全一样的路（appendMessage + sendNow + queuePump）。不另开一条
 * 「选项专用」通道 —— 那样忙时排队、失败重试、状态栏全都要再实现一遍，
 * 两套逻辑迟早不一致。忙的时候照样进队列：人在它跑着的时候改主意点了个选项，
 * 这是正常的，不该弹一句「等它做完」把人挡回去。
 */
async function pickOption(o, bubbleNode) {
  const text = String(o?.text || o?.label || '').trim()
  if (!text) return
  // 防手抖：同一个选项 1.5 秒内点第二下不算数；换一个选项照常能点
  //（人完全可能点完 A 又觉得该选 B）。
  const now = Date.now()
  if (bubbleNode) {
    if (bubbleNode.dataset.pickText === text && now - Number(bubbleNode.dataset.pickAt || 0) < 1500) return
    bubbleNode.dataset.pickText = text
    bubbleNode.dataset.pickAt = String(now)
  }
  if (agentBusy) {
    queuePush(text)
    return
  }
  // 注意：这里**不再自己 appendMessage**。短剧侧的 sendNow 内部第一件事就是
  // 把这句话铺成用户气泡（它还负责「没项目就用这句话建一个」「总梗概阶段改梗概」
  // 这些前置分支）。外面再铺一遍，屏幕上就会出现两条一模一样的用户消息。
  await sendNow(text)
  if (queueOf().length) void queuePump()
}

function appendMessage(role, text, thought, options, images = [], meta = {}) {
  const box = $('#messages')
  const w = box.querySelector('.welcome')
  if (w) w.remove()
  const b = bubble(role, text, thought, options, false, images, meta)
  box.appendChild(b)
  box.scrollTop = box.scrollHeight
  return b
}

/** 工具名 → 中文标签。第一次用到时从主进程拉一次，之后常驻。 */
let agentToolsLoaded = false
let editorToolsLoaded = false
async function loadAgentTools() {
  if (!state.project?.id) return
  if (isEditor()) {
    if (editorToolsLoaded) return
    editorToolsLoaded = true
    try {
      const r = await api.editorState(state.project.id)
      if (r.ok && Array.isArray(r.data?.tools)) {
        // 两个人的工具名不重（render_film / write_edl 这些只有剪辑师有），共用一张标签表也行
        Object.assign(TOOL_LABEL, Object.fromEntries(r.data.tools.map((t) => [t.name, t.label || t.name])))
      }
    } catch {
      /* 拉不到就用原工具名 */
    }
    return
  }
  if (agentToolsLoaded) return
  agentToolsLoaded = true
  try {
    const r = await api.agentState(state.project.id)
    if (r.ok && r.data) {
      // 历史存档：主进程会把 .agent-compact.json 里的摘要头补回 history。
      // 打开项目时用的是 project.json 的原始 history（没有这些头），这里合并一次。
      if (Array.isArray(r.data.history) && state.project) {
        state.project.agent = {
          ...(state.project.agent || {}),
          history: r.data.history,
          pending: r.data.pending ?? state.project.agent?.pending ?? null,
        }
      }
      if (Array.isArray(r.data.tools)) {
        TOOL_LABEL = Object.fromEntries(r.data.tools.map((t) => [t.name, t.label || t.name]))
      }
      if (state.project?.agent?.history?.length) renderMessages()
    }
  } catch {
    // 拉不到就用原工具名显示，不碍事
  }
}

/** Agent 每一步都从主进程推回来：界面上当场多一张卡，状态栏跟着走。 */
let agentUnsub = null
let agentImageComposer = null
let composerRefs = null
function bindAgentEvents() {
  if (agentUnsub || !api.onAgentEvent) return
  agentUnsub = api.onAgentEvent(async (e) => {
    // 小说 Agent 和短剧 Agent 共用同一条通道：事件带 projectId，
    // 不是当前这部短剧的就别画（以前小说 Agent 在跑时，短剧页会把它当成自己的步骤）。
    if (e.projectId && state.project?.id && String(e.projectId) !== String(state.project.id)) return
    // 事件带着 who：不是当前这位在干活，就只更状态不往屏幕上画
    // （两个 Agent 共用一条 IPC 通道，不分开的话切过去会看到别人的步骤混进来）
    const fromEditor = e.who === 'editor'
    if (fromEditor !== isEditor()) {
      if (e.type === 'need-confirm') toast(isEditor() ? '制作 Agent 在等你点头' : '剪辑师在等你点头', 'warn')
      return
    }
    // 多会话（2026-12-21）：事件带 sessionId。不是当前正在看的会话 → 不画进屏幕，
    // 只更新会话列表里的「运行中 / 待确认」标记，切过去才看它的内容。
    const evSid = String(e.sessionId || '')
    if (!fromEditor && evSid) {
      if (evSid !== currentSessionId()) {
        if (e.type === 'thinking' || e.type === 'tool-pick') {
          if (!isSessionBusy(evSid)) state.sessionRunning = [...(state.sessionRunning || []), evSid]
          syncSessionBar()
          refreshSessionsSoon()
        } else if (e.type === 'idle' || e.type === 'reply' || e.type === 'aborted' || e.type === 'error') {
          state.sessionRunning = (state.sessionRunning || []).filter((x) => String(x) !== evSid)
          if (e.type === 'need-confirm') toast(`另一个会话在等你点头：${sessionLabelOf(evSid)}`, 'warn')
          syncSessionBar()
          refreshSessionsSoon()
        } else if (e.type === 'need-confirm') {
          toast(`另一个会话在等你点头：${sessionLabelOf(evSid)}`, 'warn')
          refreshSessionsSoon()
        }
        return
      }
      // 当前会话：把运行中标记同步上（切走再切回来也能看到状态）
      if (e.type === 'thinking' || e.type === 'tool-pick') {
        if (!isSessionBusy(evSid)) state.sessionRunning = [...(state.sessionRunning || []), evSid]
        syncSessionBar()
      }
    }
    const box = $('#messages')
    if (!box) return
    box.querySelector('.welcome')?.remove()
    // 专家团成员车道的进度（stage==='member'）只当进度看：不能落进 reply / aborted / idle
    // 分支（那会把 agentBusy 清成 false → 排队失效、下一条消息被主进程「正在做上一步」挡回。
    // 2026-12-20 用户报障）。
    if (e.stage === 'member') {
      const msg = String(e.text || e.message || '').trim()
      if (msg) {
        setAgentStatus(msg, true)
        traceSummary(msg)
        repaintTrace(box)
      }
      return
    }
    // 另一块屏（手机 / 另一个窗口）发了消息：重读项目把历史画出来，
    // 不然只看到「正在思考」、看不到人说的那句（2026-12-20 报障）。
    if (e.type === 'user-message') {
      await refreshProject()
      return
    }
    if (e.type === 'thinking') {
      // 模型是非流式调用，没有思考正文可显示；这里只报「在想第几步」，
      // 选完工具后那次返回的 thought 会挂在工具卡里（现成能力）。
      const label = e.routeRetry ? String(e.text || '正在切换路由组候选') : thinkLabel(e)
      setAgentStatus(label, true)
      pushTrace({ key: 'think-live', state: 'doing', kind: 'think', text: label })
      repaintTrace(box)
      return
    }
    if (e.type === 'tool-pick') {
      setAgentStatus(`正在：${stepTitle(e)}`, true)
      // 思考那一行就地定格，然后接上这一步
      settleThink()
      pushTrace({
        key: `tool-${AGENT_TRACE.length}`,
        state: 'doing',
        kind: isSkillStep(e) ? 'skill' : 'tool',
        text: pickLabel(e),
      })
      const card = stepCard({ tool: e.tool, kind: e.kind, args: e.args, text: '正在做…', thought: e.thought })
      card.dataset.live = '1'
      box.appendChild(card)
      repaintTrace(box)
      return
    }
    if (e.type === 'tool-done') {
      finishTrace(e.summary, e.ok)
      repaintTrace(box)
      const live = box.querySelector('.astep[data-live="1"]')
      if (live) {
        live.classList.toggle('bad', e.ok === false)
        const sum = live.querySelector('.astep-sum')
        if (sum) sum.textContent = String(e.summary || '').replace(/\n+/g, ' ')
        const body = live.querySelector('.astep-body')
        if (body) {
          body.innerHTML = ''
          const a = live.dataset.args
          if (a) body.appendChild(kvRow('做了什么', a))
          body.appendChild(kvRow('结果', String(e.summary || '（没给结果）')))
          if (e.thought) body.appendChild(kvRow('它的想法', String(e.thought)))
          if (e.media?.path) {
            const m = el('div', 'astep-media')
            const img = document.createElement('img')
            img.src = api.mediaUrl(e.media.path)
            // 跟 stepCard 里那份保持一致：图能点开看大图。
            // 这两处必须一起改 —— 只改一处的话，图刚出来那一刻能点，重画之后就点不动了。
            img.className = 'thumb-zoom'
            img.title = '点开看大图'
            img.onclick = (ev) => {
              ev.stopPropagation()
              openLightbox(img.src)
            }
            m.appendChild(img)
            body.appendChild(m)
          }
        }
        delete live.dataset.live
      }
      // 章板工具改的是 board.json，画面不会自己变 —— 这一下必须重打 IPC（render(true)）。
      // 只调 sync() 不够：它看到 loadedKey 没变就只重画旧数据，新连的线、新摆的卡都不会出现。
      // 只在画布模式开着时刷：资产库模式下刷一遍白花一次 IPC，什么也看不见。
      if (e.ok !== false && String(e.tool || '').startsWith('board_') && board?.mode) {
        board.render(true).catch(() => {})
      }
      box.scrollTop = box.scrollHeight
      return
    }
    if (e.type === 'progress') {
      // 断点续跑的 progress 事件优先显示一句话进度；生成链仍按 phase/N/M 显示。
      if (e.progress || e.progressText || e.limits) {
        const line = String(e.progressText || e.text || e.progress?.text || '')
        if (line) {
          state.agentProgress = e.progress || state.agentProgress || null
          renderAgentProgress(state.agentProgress)
          setAgentStatus(line, true)
          traceSummary(line)
        }
        const live = box.querySelector('.astep[data-live="1"]')
        if (live && line) {
          const sum = live.querySelector('.astep-sum')
          if (sum) sum.textContent = line
        }
        repaintTrace(box)
        return
      }
      // 出图/出视频/配音/剪辑都会往这里报进度：phase + index/total + message
      const msg = String(e.message || '')
      const prog = e.total ? `${e.index ? e.index + '/' : ''}${e.total}` : ''
      setAgentStatus(msg || (prog ? `进度 ${prog}` : '出片中…'), true)
      // 标签行上也挂一份「几/几」，不用回头看工具卡才知道跑到哪了
      traceSummary(prog && msg && !msg.includes(prog) ? `${msg}（${prog}）` : msg || (prog ? `进度 ${prog}` : ''))
      const live = box.querySelector('.astep[data-live="1"]')
      if (live) {
        const sum = live.querySelector('.astep-sum')
        // 正在做，把标题下那行换成当前这句（含 N/M）
        if (sum && msg) sum.textContent = prog && !msg.includes(prog) ? `${msg}（${prog}）` : msg
      }
      repaintTrace(box)
      return
    }
    if (e.type === 'context') {
      // 上下文被动过（折叠 / 裁掉 / 压缩失败）：在过程条上留一行，状态栏挂一句。
      // 不画的话，模型已经在更少的历史上工作，而人还以为它记得前面说过的约定。
      const txt = String(e.text || '').trim()
      if (txt) {
        pushTrace({
          key: `ctx:${e.action || 'change'}`,
          state: e.action === 'failed' ? 'bad' : 'wait',
          kind: 'ctx',
          text: txt,
        })
        setAgentStatus(txt, false)
        repaintTrace(box)
      }
      return
    }
    if (e.type === 'need-confirm') {
      setAgentStatus('等你点头', false)
      state.sessionRunning = (state.sessionRunning || []).filter((x) => String(x) !== currentSessionId())
      syncSessionBar()
      refreshSessionsSoon()
      // 标签上留一条「等你点头」，点头之后它才会继续往下走
      settleThink()
      pushTrace({ key: 'wait', state: 'wait', kind: 'wait', text: '等你点头：它停在这儿了' })
      if (isEditor()) await loadEditorState()
      await refreshProject()
      renderMessages()
      return
    }
    if (e.type === 'reply') {
      // 一轮说完了：标签定格变灰，然后插在这句话上面 —— 过程在前、结论在后。
      archiveTrace()
      appendMessage('assistant', e.text || '', e.thought, e.options)
      repaintTrace(box, lastReply(box))
      state.sessionRunning = (state.sessionRunning || []).filter((x) => String(x) !== currentSessionId())
      syncSessionBar()
      refreshSessionsSoon()
      return
    }
    if (e.type === 'error') {
      settleTrace()
      archiveTrace()
      toast(e.message || '出错了', 'error')
      setAgentStatus('出错了', false)
      repaintTrace(box)
      return
    }
    if (e.type === 'aborted') {
      // 人自己按的暂停，不是出错：标签定格成灰，写一句「停在这儿」，
      // 不用红字吓人。已经做完的事都还在，所以这里也不重画卡牌。
      settleTrace('已暂停')
      archiveTrace()
      pushTrace({ key: 'stop', state: 'bad', kind: 'tool', text: '已暂停 · 停在这一步，做完的都留着' })
      repaintTrace(box)
      setAgentStatus('已暂停', false)
      // 按钮归位。以前这里只改状态文字，按钮靠 IPC 返回才恢复；主进程那边
      // 若正卡在不理会中断的工具里，按钮就一直是灰的「正在停…」。
      agentBusy = false
      queueRender()
      state.sessionRunning = (state.sessionRunning || []).filter((x) => String(x) !== currentSessionId())
      syncSessionBar()
      refreshSessionsSoon()
      return
    }
    if (e.type === 'idle') {
      // 主进程说「这一轮已经退出了」：把忙碌标记清掉，暂停按钮收起来。
      // 这是 aborted 之后可能晚到的一步（工具不响应中断时会拖一会儿），
      // 单独一条事件是为了让界面不用等 IPC 那条长连接。
      if (agentBusy) {
        agentBusy = false
        settleTrace()
        setAgentStatus('待命', false)
        queueRender()
      }
      state.sessionRunning = (state.sessionRunning || []).filter((x) => String(x) !== currentSessionId())
      syncSessionBar()
      refreshSessionsSoon()
      return
    }
    // 以后新加的 Agent 预设可能带新的事件类型：不要静默吞掉，至少让状态栏说一声
    if (e.type) {
      pushTrace({ key: `ev-${AGENT_TRACE.length}`, state: 'done', kind: 'tool', text: String(e.type) })
      repaintTrace(box)
    }
  })
}

/** 三档：step 每步问 / auto 只问出片 / full 全自动。点一下换下一档。 */
const AGENT_MODES = [
  ['step', '每步问我', '每步问我：它每做一件事都停下来让你看一眼，你点头才继续'],
  ['auto', '半自动', '半自动：改字的动作不再问你；出图、出视频、成片仍然停下来等你点头'],
  ['full', '全自动', '全自动：一路做到底不再问。交代清楚再用 —— 它会真花钱、真花时间'],
]

/** 顶上那颗模式选择：显示现在是什么模式，直接在下拉里选（2026-12-05 由循环按钮改成 select）。 */
function syncAgentMode() {
  const b = $('#agent-mode')
  if (!b) return
  const cur = currentAgent()?.mode || 'step'
  const m = AGENT_MODES.find((x) => x[0] === cur) || AGENT_MODES[0]
  b.dataset.mode = m[0]
  // 是 <select> 就设 value，是老按钮就写文字 —— 两版共存期间都能正确显示。
  if (b.tagName === 'SELECT') b.value = m[0]
  else b.textContent = m[1]
}

// ==================================================================== 卡牌区

/**
 * tab 上的小圆点原来只表示「这一页有东西」，没人看得懂（用户原话：
 * 「圆点是什么意思？没有图例」）。现在两件事一起做：
 *   1. 圆点旁边给一个数量（有几个章节 / 几镜有图 / 几条成片），
 *      数量比「有没有」有用得多 —— 一眼就知道还差多少；
 *   2. 每个 tab 挂 title，鼠标停上去说明白「亮 = 这页有内容」。
 */
function renderTabs() {
  const p = state.project
  const stats = cardStats(p)
  const films = (p?.films ?? []).length
  const sugg = (p?.suggestions ?? p?.suggest ?? []).length
  const music = (p?.music ?? []).length
  const info = {
    chapters: [stats.chapterTotal, `章节：共 ${stats.chapterTotal} 章，其中 ${stats.chapters} 章已导入正文`],
    characters: [stats.characters, `角色：${stats.characters} 个，${stats.charactersDone} 个视图齐`],
    script: [stats.script, `剧本：${stats.script}/${stats.total} 镜有画面描述`],
    lines: [stats.lines, `台词：${stats.lines}/${stats.total} 镜有台词`],
    image: [stats.image, `图片：${stats.image}/${stats.total} 镜有图`],
    video: [stats.video, `视频：${stats.video}/${stats.total} 镜有视频`],
    music: [music, `音乐：${music} 首已生成`],
    edit: [films, `剪辑：${films} 条成片`],
    suggest: [sugg, `剪辑建议：${sugg} 条`],
  }
  for (const btn of document.querySelectorAll('.tab')) {
    const k = btn.dataset.tab
    btn.classList.toggle('active', k === state.tab)
    const dot = btn.querySelector('.dot')
    const [n, tip] = info[k] || [0, '']
    const has = k === 'chapters' ? stats.chapters > 0 : n > 0
    if (dot) dot.className = 'dot' + (has ? ' on' : '')
    btn.title = `${tip}　·　小圆点亮 = 这一页有内容`
    // 数量角标：0 不显示（0 是个噪声，圆点已经说了「空」）
    if (n > 0) btn.dataset.count = n > 999 ? '999+' : String(n)
    else delete btn.dataset.count
  }
}

function cardStats(p) {
  const shots = chapterShots(p)
  const chapters = p?.chapters ?? []
  const n = (fn) => shots.filter(fn).length
  const chs = p?.characters ?? []
  return {
    chapters: chapters.filter((c) => chapterHasText(c)).length,
    chapterTotal: chapters.length,
    characters: chs.length,
    charactersDone: chs.filter((c) => CHAR_VIEWS.every((v) => charViewFile(c, v.key))).length,
    script: n((s) => s.visualZh || s.visualEn),
    lines: n((s) => s.lines?.length),
    image: n((s) => curFile(s.image)),
    video: n((s) => curFile(s.video)),
    audio: n((s) => curFile(s.audio)),
    voices: (p?.characters ?? []).filter((c) => c.voiceProfile?.voiceBrief || c.voiceProfile?.matchedVoice).length,
    voiceTotal: chs.length,
    total: shots.length,
  }
}

function curFile(card) {
  if (!card?.versions?.length) return ''
  return card.versions.find((v) => v.n === card.current)?.file ?? ''
}

function curVer(card) {
  if (!card?.versions?.length) return null
  return card.versions.find((v) => v.n === card.current) ?? null
}

function cardOf(shot, tab) {
  if (tab === 'script') return shot.script
  if (tab === 'lines') return shot.linesCard
  return shot[tab]
}

// ---------------------------------------------------------------- 章节

/** 当前章节对象。老项目只有一个兜底章，这里永远拿得到。 */
function currentChapter() {
  const p = state.project
  if (!p?.chapters?.length) return null
  return p.chapters.find((c) => c.id === state.chapterId) || p.chapters[0]
}

/**
 * 这一章到底有没有正文。
 *
 * 不能只看 ch.source：短剧模式导入 TXT 时，整本正文存在项目里的 novel.txt，
 * 章节卡上只有章名和字数（见 core/project-flow.js importNovelFile 的注释），
 * 卡上的 source 是空的。chars 是切章时按真实正文算出来的，所以 chars > 0
 * 就说明这一章有字可拆。只看 source 会让「导入完直接拆分镜」的按钮变灰、
 * 提示「还没有正文」，用户点不动也看不懂（R129）。
 */
function chapterHasText(ch = currentChapter()) {
  if (!ch) return false
  if (String(ch.source || '').trim()) return true
  return Number(ch.chars) > 0
}

/** 只看当前章的镜头。切章之后下游五个标签都走它。 */
function chapterShots(p = state.project) {
  const shots = p?.shots ?? []
  const ch = currentChapter()
  if (!ch) return shots
  return shots.filter((s) => (s.chapterId || ch.id) === ch.id)
}

/** 只看当前章里有台词的镜头：没人说话就没配音、没字幕，直接过滤掉免得混在一起。 */
function speakableShots(p = state.project) {
  return chapterShots(p).filter((s) => (s.lines ?? []).some((l) => String(l.text || '').trim()))
}

/** 项目是不是「导入的小说」——决定要不要显示章节那一套。 */
function isNovelProject(p = state.project) {
  return Boolean(p?.novel) || (p?.chapters?.length ?? 0) > 1
}

/** 章节下拉：只有真拆过章的项目才显示，切章后下游标签跟着变。 */
function addChapterSelect(box) {
  const p = state.project
  if ((p.chapters?.length ?? 0) <= 1) return false
  const ch = currentChapter()
  const sel = el('select', 'mini-select chapter-select')
  sel.title = '当前章节'
  for (const c of p.chapters) {
    const o = el('option', null, `${c.id} ${c.name}`)
    o.value = c.id
    if (c.id === ch?.id) o.selected = true
    sel.appendChild(o)
  }
  sel.onchange = () => {
    state.chapterId = sel.value
    state.sel.clear()
    renderHeader()
    renderTabs()
    renderToolbar()
    renderCards()
  }
  box.appendChild(sel)
  return true
}

function renderToolbar() {
  const box = $('#tab-toolbar')
  box.innerHTML = ''
  const p = state.project
  const t = state.tab

  if (!p) {
    box.appendChild(el('span', 'hint', '先在左边选一个项目'))
    const nb = el('button', 'btn ghost hint-btn toolbar-btn', '新建项目')
    nb.onclick = () => openNewProjectModal()
    box.appendChild(nb)
    return
  }

  // 「落库」模式下，把上次存下的草稿决定书捞回来（每个项目+章节只捞一次）
  ensureDraftEdl(currentChapter())

  /**
   * 工具栏按钮。
   *
   * @param {string} label 文字
   * @param {string} cls   样式（primary / ghost / danger）
   * @param {Function} fn  点了要干的事
   * @param {boolean} disabled 置灰
   * @param {object} [confirm] 传了就「先问一句再干活」：
   *        { title, desc, okText, danger }。只在**会花钱 / 会覆盖 / 不可逆**的按钮上传；
   *        「全选」「清空」「导入 TXT」这种点错了也只是多按一下的，不弹 —— 弹了反而烦。
   *        已经被目标函数自己确认过的（删除类 / 抽角色 / 拆分镜 / 成片），这里不再传，
   *        否则会连续弹两次。
   */
  const add = (label, cls, fn, disabled, confirm) => {
    // toolbar-btn：标签页顶上这排按钮统一走一套底色（浅色青绿 / 深色暗粉），
    // 不去动 .btn 本身 —— 设置抽屉、弹层里那些按钮还是原来的样子。
    const b = el('button', `btn ${cls || 'ghost'} toolbar-btn`, label)
    if (disabled) b.disabled = true
    b.onclick = confirm
      ? async () => {
        const yes = await askConfirm({
          title: confirm.title || label,
          desc: confirm.desc || '',
          okText: confirm.okText || '开始',
          danger: Boolean(confirm.danger),
          // remember 要显式往下传：漏了它，工具栏上写 remember 的按钮就永远弹
          remember: confirm.remember || '',
        })
        if (!yes) return
        return fn()
      }
      : fn
    box.appendChild(b)
    return b
  }

  if (t === 'chapters') {
    const all = p.chapters ?? []
    add('导入 TXT', 'ghost', () => importNovel())
    // 整本导入时切章可能不准 —— 给一条「只喂一章」的路。
    if (all.length) add('导入单章', 'ghost', () => openChapterImport())
    // 这一步现在是纯切章，不调模型，秒出。
    if (all.length) add('重新切章', 'ghost', () => runChapters(), false, {
      title: '重新切一遍章节？',
      desc: '只按正文重新切章（不调模型、不花钱）。已拆好的分镜不受影响，但章节分组会按新切法重排。',
    })
    else add('切出章节卡', 'primary', () => runChapters(), !p.novel && !p.idea)
    const nCh = selChapterIds().length
    // 「重写总梗概」撤了：整本梗概对现在的流程没用（分镜直接吃正文）。
    // 这个位置给「生成台词」—— 一章几十镜，一镜一镜点太慢。
    if (all.length) {
      add(nCh > 1 ? `生成台词（选中 ${nCh} 章）` : '生成台词', 'ghost', () => runLinesForSelectedChapters(), false, {
        title: nCh > 1 ? `给选中的 ${nCh} 章重新生成台词？` : '重新生成这一章的台词？',
        desc: '会整章逐镜调模型重写台词（花额度）；已有台词会被覆盖成新版本，旧版仍可在台词卡里切回。'
          + (nCh > 1 ? `\n\n这次动 ${nCh} 章，按章串行跑，跑完一章才动下一章。` : ''),
      })
      add(nCh > 1 ? `生成语气（选中 ${nCh} 章）` : '生成语气', 'ghost', () => runEmotionsForSelectedChapters(), false, {
        title: nCh > 1 ? `给选中的 ${nCh} 章补台词语气？` : '给这一章的台词补语气？',
        desc: '会整章读正文和台词，逐句推断语气填进台词卡（花额度）。只填语气，不动台词原文。'
          + (nCh > 1 ? `\n\n这次动 ${nCh} 章，按章串行跑。` : ''),
      })
    }
    // 拆分镜也放在章节这一页：勾几章就拆几章（串行，一批一章）。
    // 大纲那一步撤了 —— 分镜直接吃正文，中间少一层转述，细节丢得少。
    if (all.length) {
      add(nCh > 1 ? `拆分镜（选中 ${nCh} 章）` : '拆分镜', 'primary', () => runShotsForSelectedChapters(), false, {
        title: nCh > 1 ? `给选中的 ${nCh} 章重新拆分镜？` : '重新拆分镜？',
        desc: '会照原文重切这一章的分镜（花额度调模型）。'
          + '\n\n这一章已有的分镜卡会被替换，旧卡上的图 / 视频不会自动跟过来。',
        okText: '开始拆',
      })
    }
    // 删除放最后：不可逆的按钮别夹在两个主流程按钮中间
    if (nCh) add(`删除章节（选中 ${nCh}）`, 'danger', () => deleteChaptersSelected(), false)
    box.appendChild(el('span', 'hint', all.length
      ? `${all.length} 章 · 一章一集 · 点开卡片直接改正文；勾选几章再点「拆分镜」就一批一章地拆`
      : '导入一本 TXT 小说，我帮你切章（只切章、不调模型，秒出）'))
    return
  }

  if (t === 'music') {
    // 音乐是项目级资产，不跟章节走；这一页的「生成」面板就在卡片区最上面。
    add('刷新列表', 'ghost', () => { refreshProject().catch(() => {}) })
    add('刷新模型', 'ghost', () => refreshMusicModels())
    box.appendChild(el('span', 'hint', '三家本机音乐模型：ACE-Step / YuE2 / MusicGen。生成一首就落进项目 music/，点播放器直接听'))
    return
  }

  // 大纲标签已撤掉（见 TABS 注释）。这里的生成大纲能力保留，
  // 但不再有界面入口 —— 分镜/角色/台词现在都直接吃正文。

  // 导出这一章：五个下游标签都能点到
  const addExport = () => add('导出这一章', 'ghost', () => exportChapter(), false, {
    title: '导出这一章？',
    desc: '会弹文件夹选择框，把这一章的文本 / 图 / 视频 / 音频复制过去（只复制，不动原文件、不花钱）。',
  })

  const shots = chapterShots(p)
  const all = (label, cls, fn, disabled, confirm) => add(label, cls, fn, disabled, confirm)
  if (t === 'characters') {
    const chs = p.characters ?? []
    if (!chs.length) {
      // 工具栏这里没有卡片区那么宽，但用户同样需要「下一步点哪儿」。
      box.appendChild(el('span', 'hint', '还没有角色。让 AI 通读这一章（或整本）正文，把出场的人都抽出来'))
      all('读正文抽角色', 'primary', () => runExtractCharacters(), false)
      return
    }
    // 工具栏的两个按钮只出「全身图（full）」，进度也按这个数，别再拿三张视图齐没齐来算
    const fullDone = chs.filter((c) => charViewFile(c, 'full')).length
    // 只数「这台机器上真有的角色卡」。用 state.sel.size 会把章节页勾的章算进来。
    const n = selCharIds().length
    all('读正文抽角色', 'ghost', () => runExtractCharacters())
    // 拆分形态外形（跨形态保脸的数据迁移）。
    //
    // 为什么放在工具栏而不是角色卡里：它是**项目级**操作（一次处理所有多形态角色），
    // 和「出视图」「生成角色描述」这些批量动作同一层级、同一预期。
    // 放在某张卡里点，用户根本预料不到它会动全项目 —— 而且它花额度。
    // 统计由主进程算（core/cards.js 是唯一实现，渲染进程不能直接 import core/：
    // CSP 是 script-src 'self'，页面在 renderer/ 下，跨目录会被拦）。
    const migStats = state.migrateStats || { roles: 0, cards: 0, names: [] }
    if (migStats.roles) {
      const pickedMig = selCharIds().length
      all(
        `拆分形态外形（待拆 ${migStats.roles} 角色/${migStats.cards} 卡${pickedMig ? `，选中 ${pickedMig}` : ''}）`,
        'ghost',
        () => runMigrateFormIdentities(pickedMig || 0),
        false,
        {
          title: pickedMig
            ? `拆分选中的 ${pickedMig} 个角色？`
            : `拆分全部 ${migStats.roles} 个多形态角色？`,
          desc: `会把同名多形态卡里混在一起的英文 tag 拆成「身份锚（脸）」+「形态增量（发型服装）」。`
            + `\n\n这次会发 ${pickedMig || migStats.cards} 次模型调用（花额度）。`
            + '已经有身份锚的卡会自动跳过，不动图片、不改音色。'
            + `\n\n涉及：${migStats.names.slice(0, 6).join('、')}${migStats.names.length > 6 ? ` 等 ${migStats.names.length} 个` : ''}`,
        },
      )
    }
    // 描述 / 音色 两类都是「AI 给你写一版」，都能批量，都按选中生效
    all(`生成角色描述${n ? `（选中 ${n}）` : ''}`, 'ghost', () => runCharProfiles(), false, {
      title: n ? `重写这 ${n} 个角色的描述？` : '重写全部角色的描述？',
      desc: `会让 AI 重写外形 / 身份等描述字段（花额度）。`
        + '\n\n不重画图、不改音色；旧的描述会存成历史版本。'
        + (n ? '' : '\n\n没勾选角色 = 对全部角色动手，注意范围。'),
    })
    // 展示图（带场景光影的写真）：批量按顺序一张张出。
    // 慢（本地 MOSS 一张 2-3 分钟），所以确认框里直接写预计时长。
    const showDone = chs.filter((c) => charViewFile(c, 'showcase')).length
    // 只写提示词、不出图：给选中的角色各写一段展示画面，存进角色卡可手改。
    //  文本 AI 便宜，6 个一批并发；每个角色仍然单独一次请求，不串味。
    all(`生成展示图提示词（选中 ${n}）`, 'ghost', () => runShowcasePrompts(), !n, {
      title: `给选中的 ${n} 个角色写展示图提示词？`,
      desc: '只写「在干什么、在哪、光从哪来」的提示词，不出图（不花画图的钱）。'
        + '\n\n会覆盖选中的角色卡上已有的展示图提示词；6 个一批并发，每个角色单独一次请求，质量跟一个一个写一样。'
        + '\n\n会花少量文本额度；中途没额度会停在这里，已写好的都存着。',
    })
    all(`重定音色${n ? `（选中 ${n}）` : ''}`, 'ghost', () => runVoiceProfiles(), false, {
      title: n ? `给选中的 ${n} 个角色重定音色？` : '给全部角色重定音色？',
      desc: `会让 AI 按批重写音色方案（花额度，一批 6 个角色）。`
        + '\n\n已有音色会被覆盖成新版；中途没额度会停在原地，已定好的不丢。'
        + (n ? '' : '\n\n没勾选角色 = 对全部角色动手，注意范围。'),
    })
    // 这个按钮的确认直接做在「选参考图」弹窗里，不再叠一层 askConfirm。
    // 用户 2026-11-13 的要求：全身图反过来照着展示图画（展示图才是身份基准），
    // 所以两个画全身图的按钮都先弹一次「用什么当参考」。
    all(`生成全身图（选中 ${n}）`, 'primary', () => runDefaultFullImages(), !n)
    // 这个按钮的确认直接做在「选参考图」弹窗里，不再叠一层 askConfirm
    all(`生成多形态角色全身图（选中 ${n}）`, 'primary', () => runFormFullImages(), !n)
    all(`生成展示图（选中 ${n}）`, 'ghost', () => runShowcases(), !n, {
      title: `给选中的 ${n} 个角色生成展示图？`,
      desc: '会按选中顺序一个一个生成（带场景光影的写真，看效果用），不会覆盖全身图。' + `\n\n本地 MOSS 一张约 2-3 分钟，${n} 张大约 ${Math.max(1, Math.round(n * 2.5))} 分钟，中途可以停。` + '\n\n已经有展示图的会换成新版，旧图留成旧版本。',
    })
    // 参考录音要落盘 + 转 wav，一次只跑一个角色：提交一个、等它做完、再提交下一个
    all(`生成声音源${n ? `（选中 ${n}）` : ''}`, 'ghost', () => runVoiceSamples(), false, {
      title: n ? `给选中的 ${n} 个角色录参考音？` : '给全部角色录参考音？',
      desc: `会用配音通道逐个念参考台词并落盘 3-8 秒录音（花额度，一次只跑一个角色）。`
        + '\n\n已有声音源会被覆盖。'
        + (n ? '' : '\n\n没勾选角色 = 对全部角色动手，注意范围。'),
    })
    // 一键把「已经出过全身图」的卡从选中里摘掉，只留还没出图的 —— 批量补图时
    // 不想把画好的再重画一遍（重画会多花钱，还会把满意的图挤成旧版本）。
    all('只留没出图的', 'ghost', () => dropDoneFromSelection(), !n)
    // 反向的一刀：把非默认形态（青年期 / 中年期…）全摘掉，只留默认形态。
    // 只想给「人」本身出图、不想连着形态一起跑的时候用。
    all('去除多形态', 'ghost', () => dropFormsFromSelection(), !n)
    // 反向的一刀：已经有展示图的从选中里摘掉，只留还没出的。
    all('去除已有展示图角色', 'ghost', () => dropShowcasedFromSelection(), !n)
    // 下载按选中走：勾了几个就下几个，每个角色把它有的几张视图一起存出去。
    // 没勾就置灰 —— 原来那个「下载全部」不分青红皂白全导一遍，很容易下错。
    all(n ? `下载视图（选中 ${n}）` : '下载视图（选中 0）', 'ghost', () => downloadSelectedCharacterViews(), !n, {
      title: `把这些角色的视图导出去？`,
      desc: '会弹一个文件夹选择框，把勾中角色现有的视图复制过去（只复制，不动原文件、不花钱）。',
    })
    // 「一键优化」：所选角色卡里的全身图 / 展示图逐张送本地 ComfyUI 放大 2 倍 + 轻度锐化，覆盖回卡。
    all(`一键优化（选中 ${n}）`, 'ghost', () => runOptimizeChars(), !n, {
      title: `给选中的 ${n} 个角色优化图片？`,
      desc: '把每个选中角色已有的全身图 / 展示图逐张（一次一张）送本地 ComfyUI 做 2 倍放大 + 轻度锐化，'
        + '结果直接覆盖回各自那张卡，旧图存成旧版本，随时能切回。'
        + '只用本机 ComfyUI、不重新生图、不改人物、不花额度；没图的视图自动跳过，中途可以停。',
    })
    all('全选', 'ghost', () => { state.selChar = new Set(chs.map((c) => c.id)); renderSelection() })
    all('清空', 'ghost', () => { state.selChar.clear(); renderSelection() })
    // 删除放最后：这类不可逆的按钮不该挨着「出视图」这种高频按钮
    all(n ? `删除选中（${n}）` : '删除选中', 'danger', () => deleteCharactersSelected(), !n)
    box.appendChild(el('span', 'hint',
      `${fullDone}/${chs.length} 有全身图 · ${showDone}/${chs.length} 有展示图 · 勾几个就出几个/下几个；没选角色时，描述/音色会对全部 ${chs.length} 个角色做`))
    return
  }

  const selectAll = () => {
    // 剪辑页选的是「建议卡」不是镜头：只选当前章看得见的那些，和卡片列表同一口径。
    if (t === 'edit') { state.sel = new Set(chapterEditPlans(p).map((x) => x.id)); renderSelection(); return }
    // 台词页（台词 + 音频 + 字幕）只对有台词的镜干活：没人说话就没得配、没得写，全选也不该把它们框进来。
    const list = (t === 'lines') ? speakableShots(p) : shots
    state.sel = new Set(list.map((s) => s.id)); renderSelection()
  }
  const clearAll = () => { state.sel.clear(); renderSelection() }

  if (t === 'script' || t === 'lines') {
    addChapterSelect(box)
    if (!shots.length) {
      // 有正文就直接照正文拆 —— 大纲那一步已经不需要了。
      // 没正文（只在章节卡里写了个想法）时按钮置灰，点不动也不误导。
      const hasSource = chapterHasText()
      add('拆成分镜', 'primary', () => runShots(true), !hasSource)
      box.appendChild(el('span', 'hint', hasSource
        ? `「${currentChapter()?.name || ''}」有 ${currentChapter()?.chars || 0} 字正文，直接照着拆`
        : '这一章还没有正文 —— 去「章节」页导入或粘贴一章原文'))
      return
    }
    if (t === 'lines') {
      // 台词页只显示有台词的镜：没人说话的镜头没有台词，留着也没用（用户 m01887）。
      const speak = speakableShots(p)
      if (!speak.length) {
        box.appendChild(el('span', 'hint', '这一章还没有台词 —— 没人说话的镜头不显示、也不配台词'))
        goTabButton(box, '去剧本标签', 'script')
        return
      }
      const n = selShotIds(speak).length
      const st = cardStats(p)
      const withCues = speak.filter((s) => s.subtitleCard?.cues?.length).length
      // 这一行原来把四件事堆在一起（镜数 / 音频进度 / 字幕进度 / 一句一音色），
      // 一进台词页先看到一长串数字。现在只留最要紧的两个数，其余塞进 title。
      const line = el('span', 'hint', `${speak.length} 镜有台词${n ? ` · 选中 ${n}` : ''}`)
      line.title = `${st.audio}/${speak.length} 镜已有音频 · ${withCues}/${speak.length} 镜已有字幕 · 一句一音色\n这一页只显示有台词的镜；没人说话的镜头不在这里，也不配台词。`
      box.appendChild(line)
      // 台词页「导出这一章」只导勾中卡片的音频 + 字幕；别的标签页仍走整章导出。
      all('导出这一章', 'ghost', () => exportLinesSelected(speak), false, {
        title: '导出勾中卡片的音频和字幕？',
        desc: '会弹文件夹选择框，把勾中镜的配音和 .srt 复制过去（只复制，不动原文件、不花钱）。',
      })
      // 台词 / 音频 / 字幕 三件事，一个按钮一件，全部只对勾中的卡片生效。
      // 没勾中就提示，不擅自对整章动手（用户 m10903 拍板）。
      all('生成台词', 'primary', () => runLinesPicked(speak), false, {
        title: '重新生成勾中镜的台词？',
        desc: '会逐镜调模型重写台词（花额度）。已有台词会被覆盖成新版本，旧版可在台词卡里切回。',
      })
      // 语气是「怎么说」：让文本 AI 读这一章正文和台词，逐句推断该用什么情绪。
      // 只填台词卡的 emotion，不动台词原文、不改音色。
      all('生成语气', 'ghost', () => runEmotionsPicked(), false, {
        title: '给这一章的台词补语气？',
        desc: '会让设置里选的文本 AI 读这一章正文和台词，逐句推断该用什么语气，填进台词卡（花额度）。'
          + '\n\n之后生成音频时会把语气交给能控情绪的通道（如 IndexTTS2）；不支持的通道会忽略，不会假装生效。',
      })
      if (mossProviders().length) {
        all('整章配音（MOSS）', 'ghost', () => runChapterAudioMoss(), false, {
          title: '用 MOSS 把这一章所有台词一次配完？',
          desc: '按角色分组，一组只加载一次模型（本机跑，不花钱、不联网）。'
            + '\n\n会覆盖这一章各镜现有的音频（旧版可在音频卡里切回）。'
            + '\n\n注意：MOSS 逐句念音色可能会漂，要稳定就到角色卡开「锁定音色」。',
        })
      }
      all('生成音频', 'primary', () => runAudiosPicked(speak), false, {
        title: '重新给勾中的镜配音？',
        desc: '会逐镜调配音通道重新合成（花额度）。已有音频会被覆盖成新版本。',
      })
      all('生成字幕', 'ghost', () => runSubtitlesPicked(speak), false, {
        title: '重算勾中镜的字幕？',
        desc: '会按台词 / 转录重新算字幕条并写 .srt（不调大模型、几乎不花钱）。已有字幕会被覆盖成新版本。',
      })
      all('删除台词', 'danger', () => clearLinesPicked(speak))
      all('全选', 'ghost', selectAll)
      all('清空', 'ghost', clearAll)
      return
    }
    const n = selShotIds(shots).length
    box.appendChild(el('span', 'hint', `${shots.length} 镜${n ? ` · 选中 ${n}` : ''}`))
    addExport()
    // 剧本标签「生成台词卡」：把分镜卡里手填的心里话落成一张新台词卡。
    // 纯手动、不调模型；已有台词的镜、没填字的镜都不算数，按钮按能生成的数量置灰。
    const canGen = selShotIds(shots).filter((id) => {
      const s = shots.find((x) => x.id === id)
      return s && !(s.lines ?? []).some((l) => String(l.text || '').trim())
        && String(s.scriptLinesText || '').trim()
    }).length
    all(`生成台词卡（选中 ${canGen}）`, 'ghost', () => runCreateLinesCard(shots), !canGen, {
      title: `给选中的 ${canGen} 镜生成台词卡？`,
      desc: '会把分镜卡上手填的「心里话」按行拆成台词，各建一张新台词卡（不调模型、不花钱）。'
        + '\n\n说话人留空，之后到台词页自己补。',
    })
    // 「全部重新生成」撤了：跟下面那个只差一个「全部」，点错的代价却是一整章重做。
    // 要整章重做就先「全选」再点「重新生成」（用户 m11229）。
    all(`重新生成（选中 ${n}）`, 'ghost', () => regenSelected(t), !n, {
      title: `重写这 ${n} 镜的剧本卡？`,
      desc: '会逐镜调模型重写画面 / 运镜 / 视频提示词（花额度）。旧版留在历史里，能切回。',
    })
    all(`删除（选中 ${n}）`, 'danger', () => deleteSelected(shots), !n)
    all('全选', 'ghost', selectAll)
    all('清空', 'ghost', clearAll)
    return
  }

  if (t === 'image') {
    addChapterSelect(box)
    if (!shots.length) {
      box.appendChild(el('span', 'hint', '这一章还没有分镜，先拆成分镜再出图'))
      goTabButton(box, '去剧本标签', 'script')
      return
    }
    const n = selShotIds(shots).length
    all(n ? `出图（选中 ${n}）` : '出图（未出图的）', 'primary', () => runImages(), false, {
      title: n ? `给选中的 ${n} 镜出图？` : '给这一章还没出图的镜出图？',
      desc: '会逐镜调生图通道（花额度，一镜一张，做完一镜再下一镜）。'
        + '\n\n已有图不会删，会存成旧版本。',
      remember: 'images',
    })
    // 「一键优化」：选中的分镜图逐张送本地 ComfyUI 放大 2 倍 + 轻度锐化，覆盖回分镜图片卡。
    // 名字里直接写清它干的是「超分 + 锐化」——「优化」两个字看不出会不会重画画面。
    all(n ? `一键优化 · 超分+锐化（选中 ${n}）` : '一键优化 · 超分+锐化', 'ghost', () => runOptimizeShots(), !n, {
      title: n ? `给选中的 ${n} 镜优化分镜图？` : '给这一章已有图的镜优化分镜图？',
      desc: '把选中的分镜图逐张（一次一张）送本地 ComfyUI 做 2 倍放大 + 轻度锐化，'
        + '结果直接覆盖回分镜图片卡，旧图存成旧版本，随时能切回。'
        + '不重新生图、不改画面内容、不花额度；没图的镜自动跳过，中途可以停。',
    })
    all('全选', 'ghost', selectAll)
    all('清空', 'ghost', clearAll)
    box.appendChild(el('span', 'hint', `${cardStats(p).image}/${shots.length} 已有图`))
    return
  }

  if (t === 'video') {
    addChapterSelect(box)
    if (!shots.length) {
      box.appendChild(el('span', 'hint', '这一章还没有分镜，先拆成分镜再出视频'))
      goTabButton(box, '去剧本标签', 'script')
      return
    }
    const n = selShotIds(shots).length
    all(n ? `生成视频（选中 ${n}）` : '生成视频（选中 0）', 'primary', () => runVideos(), !n, {
      title: `给选中的 ${n} 镜生成视频？`,
      desc: '会逐镜调视频通道（花额度，一镜约 3 分钟，做完一镜再下一镜）。'
        + '\n\n要跑挺久，中途可以点取消。已有视频会存成旧版本。',
    })
    // ---- 提升画质：本地补帧 + 超分（不联网、不花额度，但吃显卡）
    const hqProblems = state.enhanceConf?.problems ?? []
    all(n ? `补帧超分（选中 ${n}）` : '补帧超分（选中 0）', 'ghost', () => runEnhance(), !n || hqProblems.length > 0, {
      title: `给选中的 ${n} 镜补帧超分？`,
      desc: '本地跑 RIFE 补帧 + Real-ESRGAN 超分，不联网、不花额度。'
        + '\n\n原片不动，结果另存一份；一镜约 3 分钟，逐镜来。'
        + (hqProblems.length ? `\n\n现在还不能用：${hqProblems[0]}` : ''),
      okText: '开始',
    })
    const tgtSel = el('select', 'mini-select')
    tgtSel.title = '提升画质输出到多大（超分算力只跟输入尺寸有关，4K 和 1080P 耗时几乎一样）'
    for (const t of state.enhanceConf?.targets ?? []) {
      const o = el('option', null, t.label)
      o.value = t.id
      if (t.id === (state.enhanceTarget || state.enhanceConf?.conf?.target)) o.selected = true
      tgtSel.appendChild(o)
    }
    tgtSel.onchange = () => { state.enhanceTarget = tgtSel.value }
    const mdlSel = el('select', 'mini-select')
    mdlSel.title = '超分模型：v3 快，6B 细节多但慢约 3 倍'
    for (const m of state.enhanceConf?.models ?? []) {
      const o = el('option', null, m.label)
      o.value = m.id
      if (m.id === (state.enhanceModel || state.enhanceConf?.conf?.model)) o.selected = true
      mdlSel.appendChild(o)
    }
    mdlSel.onchange = () => { state.enhanceModel = mdlSel.value }
    if (state.enhanceConf?.targets?.length) box.appendChild(tgtSel)
    if (state.enhanceConf?.models?.length) box.appendChild(mdlSel)
    if (hqProblems.length) box.appendChild(el('span', 'hint warn', `补帧超分不能用：${hqProblems[0]}`))
    // 「AI 排剪」搬到剪辑标签了：它属于「剪」不属于「生成」，
    // 而且 AI 排剪和剪辑页的「跑一遍剪辑建议」是同一件事。
    // （2026-12-05：一并成片那个按钮按用户要求从剪辑页删掉了，这里不再有对应入口。）
    all('全选', 'ghost', selectAll)
    all('清空', 'ghost', clearAll)
    box.appendChild(el('span', 'hint', `${cardStats(p).video}/${shots.length} 已有视频 · 一镜约 3 分钟`))
    return
  }

  if (t === 'edit') {
    addChapterSelect(box)
    // 阶段条 + 状态条（Backlot 的阶段圆点 + header）：摆在最上面，一眼看见卡在哪一步。
    // 只把「已经有视频」的镜算进可剪 —— 没视频的镜进不了成片，算进去数字会虚高。
    box.appendChild(editFlowBar(p, currentChapter(), chapterShots(p).filter((s) => curFile(s.video))))
    if (!shots.length) {
      box.appendChild(el('span', 'hint', '这一章还没有分镜，先拆成分镜再出成片'))
      goTabButton(box, '去剧本标签', 'script')
      return
    }
    // 默认路线：导剪映草稿。不渲染、不烧字幕，几秒写完，
    // 转场/关键帧/调色/花字/贴纸都留给剪映里继续改，最后在剪映导出。
    if (editRouteOf(p, currentChapter()) === 'hyperframes') {
      all('HyperFrames 出片', 'primary', () => runHyperframes(), false)
      box.appendChild(el('span', 'hint', '本机直接渲染 MP4：字幕/花字/卡片/转场由 HTML 合成，无需打开剪映'))
    } else if (editRouteOf(p, currentChapter()) === 'timeline') {
      all('打开剪辑台', 'primary', () => {
        if (!viewCtl?.setViewMode) { toast('剪辑台没有挂载（重启软件再试）', 'warn'); return }
        viewCtl.setViewMode('editor').then(() => renderCards()).catch(() => {})
      }, false)
      box.appendChild(el('span', 'hint', '本剧集用内嵌剪辑台：时间线存在项目 edit/<章节>.timeline.json；剪辑师和你共用同一份数据与撤销栈，导剪映草稿在剪辑台右上角'))
    } else {
    all('导剪映草稿（推荐）', 'primary', () => exportJianyingDraft(), false, {
      title: '导出一个剪映草稿？',
      desc: '把这一章已出好的镜头排成剪映时间线，写成剪映能直接打开的草稿。'
        + '\n\n视频轨/配音轨/字幕轨都排好；不烧字幕、不转码，几秒就完，不花钱。'
        + '\n\n转场、关键帧、调色、花字、贴纸都在剪映里改，改完在剪映导出。',
      okText: '开始导',
    })
    }
    // ---- HyperFrames 出片：stage 进度 / 失败原因 + 「切回剪映草稿」
    if (editRouteOf(p, currentChapter()) === 'hyperframes' || state.hyperframesJob?.error) {
      const job = state.hyperframesJob
      if (job?.running) {
        const line = el('div', 'hf-progress')
        line.style.cssText = 'display:flex;align-items:center;gap:8px;font-size:12px;color:var(--muted);margin:4px 0'
        line.appendChild(el('span', 'hint', `HyperFrames 进行中：${job.stage || '生成工程'}${job.message ? ' — ' + job.message : ''}`))
        box.appendChild(line)
      }
      if (job?.error) {
        const err = el('div', 'hf-error')
        err.style.cssText = 'margin:6px 0;padding:8px 10px;border:1px solid var(--err,#d9534f);border-radius:8px;font-size:12px;line-height:1.5;white-space:pre-wrap'
        err.appendChild(el('div', null, 'HyperFrames 出片失败：' + job.error))
        const acts = el('div')
        acts.style.cssText = 'display:flex;gap:8px;margin-top:6px'
        const back = el('button', 'btn ghost mini', '切回剪映草稿')
        back.onclick = () => { state.hyperframesJob = null; setEditRoute('jianying') }
        acts.appendChild(back)
        const retry = el('button', 'btn mini', '重试 HyperFrames 出片')
        retry.onclick = () => { const q = job.quality || 'draft'; state.hyperframesJob = null; runHyperframes(q, true) }
        acts.appendChild(retry)
        err.appendChild(acts)
        box.appendChild(err)
      }
    }
    // 2026-12-05 用户明确：ffmpeg 那条直出 mp4 的路他自己不要了，全部砍掉，
    // 剪辑统一只走剪映草稿。这里原来有两个按钮（一键成片 / 直接出 mp4），
    // 连同 renderFilm / runFilmAuto / showFilmCheck 一起删了，别再加回来。
    // ---- 按配音自动收镜（静音检测）
    //
    // 抄的是 OpenMontage 的静音跳切，但**只收尾巴不收开头**：
    // 配音在草稿里是从每一镜的第 0 秒落轨的（core/jianying/planner.js:274），
    // 剪开头会让画面往前跳、声音留在原处，那不是节奏是事故。
    // 一镜 5 秒、配音 3 秒说完，后面 2 秒画面空转 —— 收的就是这 2 秒。
    // 详见 core/concat/auto-edit.js 顶部注释。
    const autoOn = Boolean(autoEdlFor(currentChapter()))
    all(autoOn ? '重新按配音收镜' : '按配音自动收镜', 'ghost', () => autoTrimByVoice(), false, {
      title: '逐镜测一遍配音，把镜头尾巴收掉？',
      desc: '一镜 5 秒、配音 3 秒就说完，后面那 2 秒画面在空转。这一步把空转收掉。'
        + '\n\n不联网、不花额度；逐镜跑 ffmpeg 测静音，几十镜十几秒。'
        + (editRouteOf(p, currentChapter()) === 'hyperframes'
          ? '\n\n只出「剪辑决定书」，一个文件都不动；确认后再点「HyperFrames 出片」才生效。'
          : '\n\n只出「剪辑决定书」，一个文件都不动；确认后再点「导剪映草稿」才生效。'),
      okText: '开始测',
    })
    if (autoOn) {
      box.appendChild(el('span', 'hint', `已记下剪辑决定书：${state.autoEdl.summary}（导草稿时生效）`))
    }
    // ---- 决定书存哪：候选 / 落库
    //
    // 跟小说模式的「候选 / 落库」是一个意思：
    //   候选 —— 只在这台机器这次打开时有效，关窗就没了（测一测、不想要痕迹）
    //   落库 —— 写进项目文件的 chapters[].draftEdl，下次打开还在
    // 默认候选：决定书是「还没确认的剪法」，不该悄悄变成项目的一部分。
    {
      const store = localStorage.getItem('manju.edlDraft') === 'store'
      const b = el('button', 'btn ghost mini', store ? '存法：落库（存进项目）' : '存法：候选（关窗就丢）')
      b.onclick = () => {
        const next = localStorage.getItem('manju.edlDraft') === 'store' ? 'candidate' : 'store'
        localStorage.setItem('manju.edlDraft', next)
        // 切到候选时把已经存下的那份清掉，不然下次打开还会冒出来
        if (next === 'candidate' && state.project && currentChapter()) {
          api.editSaveDraftEdl(state.project.id, currentChapter().id, null).catch(() => {})
        }
        toast(next === 'store'
          ? '落库：测好的决定书会存进项目，关掉软件再打开还在'
          : '候选：决定书只留到关窗，不写进项目文件')
        renderToolbar()
      }
      box.appendChild(b)
    }
    const films = filmsOf(p, currentChapter()?.id || '')
    // 剪映草稿没有 mp4：批量下载/清理只管历史上出过的成片，草稿在卡片上单独删
    const mp4s = films.filter((x) => x.file)
    const drafts = films.filter((x) => x.backend === 'jianying' && x.dir)
    if (films.length) {
      // 批量下载：只让用户选一次目录，然后一条一条拷过去（每条单独弹框会疯）
      if (mp4s.length) all(`批量下载（${mp4s.length} 条）`, 'ghost', async () => {
        const pick = await api.pickFolder()
        if (!pick?.ok || pick.data?.canceled) return
        const dir = pick.data.path
        let done = 0
        const bad = []
        for (let i = 0; i < mp4s.length; i++) {
          const f = mp4s[i]
          const r = await api.download(state.project.id, f.file, `${f.chapterId || '成片'}-v${i + 1}.mp4`, dir)
          if (r?.ok) done += 1
          else bad.push(`${f.chapterId || '成片'} v${i + 1}`)
        }
        toast(bad.length ? `存了 ${done} 条，${bad.length} 条没存成：${bad.join('、')}` : `存了 ${done} 条到 ${dir}`)
      })
      // 清理旧版本：每章只留最新一条，其余连文件一起删 —— 磁盘最容易堆的就是这个
      if (mp4s.length) all('清理旧版本', 'ghost', async () => {
        const allFilms = p.films ?? []
        const byCh = new Map()
        for (const f of allFilms) byCh.set(f.chapterId, (byCh.get(f.chapterId) || 0) + 1)
        const droppable = allFilms.length - byCh.size
        if (droppable <= 0) { toast('每章只有一条成片，没有旧版本可清'); return }
        const yes = await askConfirm({
          title: `清掉 ${droppable} 条旧版本成片？`,
          desc: `现在共 ${allFilms.length} 条，覆盖 ${byCh.size} 章。\n清理后每章只留最新的一条，其余 mp4 从磁盘上删掉，删了没法恢复。\n分镜、图片、视频、配音都不动。`,
          okText: '清掉',
          danger: true,
        })
        if (!yes) return
        const r = await api.filmCleanup(state.project.id)
        if (!r?.ok) { toast(r?.error || '没清成'); return }
        const mb = (Number(r.data.freed) || 0) / 1024 / 1024
        toast(`清掉 ${r.data.removed} 条，腾出 ${mb.toFixed(1)} MB`)
        await refreshProject()
        renderCards()
        renderToolbar()
      })
    }
    box.appendChild(el('span', 'hint',
      `${mp4s.length} 条成片${drafts.length ? ` · ${drafts.length} 份剪映草稿` : ''} · 成片只读视频，不改动它们`))
    return
  }

  if (t === 'suggest') {
    addChapterSelect(box)
    if (!shots.length) {
      box.appendChild(el('span', 'hint', '这一章还没有分镜，先拆成分镜再排剪'))
      goTabButton(box, '去剧本标签', 'script')
      return
    }
    all('跑一遍剪辑建议', 'primary', () => runEditPlan(), false, {
      title: '跑一遍剪辑建议？',
      desc: '会让剪辑通道先逐镜看画面（景别/情绪/动作/是否同一角色 + 有没有缺陷）、再给「怎么剪」的建议（花额度，按镜数量算）。'
        + '\n\n只出建议，不动任何视频文件。',
    })
    const plans = chapterEditPlans(p)
    const pn = selPlanIds(plans).length
    all('全选', 'ghost', selectAll)
    all('清空', 'ghost', clearAll)
    all(pn ? `删除选中（${pn}）` : '删除选中', 'danger', () => deleteEditPlansPicked())
    box.appendChild(el('span', 'hint',
      `当前通道：${state.config?.edit?.active || '未选'} · 这里只出「怎么剪」的建议，不动文件；真要剪去「剪辑」页点「导剪映草稿」`))
    return
  }

}

/** 选中集合变了，要同时刷两处：工具栏那句「选中 N」+ 卡片上的勾选状态。
 * 只调 renderCards() 的话卡片会重画，但工具栏文字还停在旧值 —— 用户实测：
 * 点「全选」后一直显示「选中 0」，随手再点一张卡才跳成新数字（因为点卡片走的是
 * bindPick()，它只刷工具栏）。所以凡是改 state.sel / state.selChar 的地方，
 * 一律走这里，别只写 renderCards()。 */
function renderSelection() {
  renderToolbar()
  renderCards()
}

/**
 * 全局搜索：镜号 / 角色 / 台词 / 章节名，一处搜全项目。
 *
 * 为什么要有：一个项目上百镜、几十个角色，想找「浴室那镜」只能切到对应标签页
 * 一个字母索引一个字母索引地翻。搜索框一开，Ctrl+K 敲两个字就跳过去了。
 * 只搜当前项目的内存数据（都在 state.project 里），不发请求、不碰磁盘。
 */
function initGlobalSearch() {
  const input = $('#global-search')
  const box = $('#global-search-results')
  if (!input || !box) return
  let rows = []

  // 下拉是 position:fixed：.tabs 带 overflow-x:auto，absolute 会被整块裁掉。
  // 每次打开按输入框的 rect 摆一次，右边出屏就往左收。
  const openBox = () => {
    const r = input.getBoundingClientRect()
    const w = Math.min(Math.max(r.width + 170, 320), window.innerWidth - 24)
    box.style.width = w + 'px'
    const left = Math.max(12, Math.min(r.right - w, window.innerWidth - w - 12))
    box.style.left = left + 'px'
    box.style.top = r.bottom + 6 + 'px'
    box.hidden = false
  }
  window.addEventListener('resize', () => { if (!box.hidden) openBox() })
  // 卡片区滚动时下拉跟着走位没意义，直接收起来
  window.addEventListener('scroll', () => { if (!box.hidden) box.hidden = true }, true)

  const collect = () => {
    const p = state.project
    const out = []
    if (!p) return out
    for (const ch of p.chapters ?? []) {
      out.push({ tab: 'chapters', kind: '章', id: ch.id, chapterId: ch.id, text: `${ch.id} ${ch.name || ''}` })
    }
    for (const s of p.shots ?? []) {
      out.push({
        tab: 'script', kind: '镜', id: s.id, chapterId: s.chapterId || '',
        text: `${s.id} ${s.name || ''} ${s.visualZh || s.visual || ''}`.trim(),
      })
    }
    for (const c of p.characters ?? []) {
      out.push({ tab: 'characters', kind: '角色', id: c.id, chapterId: '', text: `${c.id} ${c.name || ''} ${c.role || ''}`.trim() })
    }
    for (const s of p.shots ?? []) {
      for (const l of s.lines ?? []) {
        const t = String(l.text || '').trim()
        if (!t) continue
        out.push({ tab: 'lines', kind: '台词', id: s.id, chapterId: s.chapterId || '', text: `${s.id} ${l.speaker || ''} ${t}`.trim() })
      }
    }
    return out
  }

  const goResult = (x) => {
    box.hidden = true
    input.value = ''
    if (x.chapterId && x.chapterId !== state.chapterId) {
      state.chapterId = x.chapterId
      state.sel.clear()
      renderHeader()
      renderTabs()
    }
    goTab(x.tab)
    // 卡片是异步重画出来的，等一帧再滚过去
    setTimeout(() => {
      const el2 = document.querySelector(`#cards-pane [data-id="${x.id}"]`)
      if (el2) {
        el2.scrollIntoView({ block: 'center', behavior: 'smooth' })
        el2.classList.add('flash')
        setTimeout(() => el2.classList.remove('flash'), 1200)
      }
    }, 160)
  }

  const run = () => {
    const q = input.value.trim().toLowerCase()
    box.innerHTML = ''
    if (!q) { box.hidden = true; rows = []; return }
    const all = collect()
    const hit = all.filter((x) => x.text.toLowerCase().includes(q))
    // 同一镜可能因为多句台词命中多次，按 标签+id 去重，保留第一条
    const seen = new Set()
    rows = []
    for (const x of hit) {
      const k = `${x.tab}:${x.id}:${x.kind}`
      if (seen.has(k)) continue
      seen.add(k)
      rows.push(x)
      if (rows.length >= 30) break
    }
    if (!rows.length) {
      box.appendChild(el('div', 'sr-empty', `没找到「${input.value.trim()}」`))
      openBox()
      return
    }
    rows.forEach((x) => {
      const row = el('button', 'sr-row')
      row.type = 'button'
      row.appendChild(el('span', 'sr-kind', x.kind))
      row.appendChild(el('span', 'sr-id', x.id))
      row.appendChild(el('span', 'sr-text', x.text.slice(0, 80)))
      row.onclick = () => goResult(x)
      box.appendChild(row)
    })
    box.appendChild(el('div', 'sr-foot', `${hit.length} 条命中${hit.length > rows.length ? `，只列前 ${rows.length} 条` : ''} · 回车打开第一条 · Esc 关闭`))
    openBox()
  }

  input.addEventListener('input', run)
  input.addEventListener('focus', () => { if (input.value.trim()) run() })
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { box.hidden = true; input.blur(); return }
    if (e.key === 'Enter' && rows.length) { e.preventDefault(); goResult(rows[0]) }
  })
  document.addEventListener('click', (e) => {
    if (!box.hidden && !e.target.closest('.tab-search')) box.hidden = true
  })
  // Ctrl+K / Cmd+K 直接聚焦，不用先找到那个小输入框
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 'k') {
      e.preventDefault()
      input.focus()
      input.select()
    }
  })
}

function renderCards() {
  // 左栏章节树和卡牌区是同一次状态变化的两面：切章、切项目、拆完镜，
  // 两边都得跟着变。挂在这里是因为 renderCards 是这些动作的共同出口
  // （switchTab / useChapterThen / refreshProject / openProject 最后都会走到）。
  renderChapterTree()

  // 画布模式：中栏整块交给章板，卡片列表一条都不画（省得两边抢 DOM）。
  // 章板自己按 state.chapterId 载入对应那一章，所以切章只要走到这里就跟着变。
  if (state.viewMode === 'board' || board?.mode) {
    board.applyMode()
    // 章板画不出来（数据坏/通道断）不能留一片空白：报一句，退回卡片列表。
    board.render().catch((e) => {
      toast(`章板画不出来：${e?.message || e}　已切回卡片列表`, 'error')
      if (viewCtl) viewCtl.setViewMode('assets').then(() => renderCards())
      else { board.toggle(); renderCards() }
    })
    return
  }

  // 剪辑工作台态（2026-12-25）：卡片列表一条都不画、不重建（保住滚动位置与选中），
  // 让工作台自己检查是不是换了章 / 换了项目，换了就重载时间线工程。
  if (state.viewMode === 'editor') {
    board.applyMode()
    cutStudio?.applyMode()
    cutStudio?.sync?.()
    return
  }

  const box = $('#cards')
  holdScroll(box)
  box.innerHTML = ''
  // A-Z 侧栏挂在 #cards-pane 上（不跟着卡片滚），换页时得自己收掉
  document.getElementById('char-az')?.remove()
  const p = state.project
  if (!p) {
    box.appendChild(emptyHint('还没有打开任何项目', {
      sub: '从一句话开始，或者把手上已经写好的小说导进来。',
      action: { label: '导入 TXT 小说', onClick: () => importNovel() },
      actions: [{ label: '新建项目', onClick: () => openNewProjectModal() }],
    }))
    return
  }

  // 剧本页：工具栏下面、分镜卡上面，先横排列出本章出场人物（纯代码现算，不调模型）。
  if (state.tab === 'script') box.appendChild(scriptCastBar(p))

  if (state.tab === 'chapters') {
    if (!p.chapters?.length) {
      box.appendChild(emptyHint('还没有章节', {
        sub: '导入一本 TXT 小说，我读完之后切成一张张章节卡，每章一集。',
        note: '从写作软件导出的 .txt 直接拖进来即可。切章靠「第X章」这类标题，标题要独占一行（后面别跟正文）；没有章标题的话就按每 6000 字自动分段。',
        action: { label: '导入 TXT 小说', onClick: () => importNovel() },
      }))
      return
    }
    for (const c of p.chapters) box.appendChild(chapterCard(c))
    return
  }

  if (state.tab === 'characters') {
    if (!p.characters?.length) {
      box.appendChild(emptyHint('还没有角色', {
        sub: '让 AI 通读正文，把出场的人抽成角色卡 —— 不用先写大纲。',
        action: { label: '读正文抽角色', onClick: () => runExtractCharacters() },
      }))
      return
    }
    // 按拼音首字母分组渲染：顶部一排字母 chip，点一下折叠/展开该字母段。
    const chs = p.characters
    const groups = new Map()
    for (const c of chs) {
      const init = pinyinInitial(c.name)
      if (!groups.has(init)) groups.set(init, [])
      groups.get(init).push(c)
    }
    const letters = [...groups.keys()].sort((a, b) => {
      if (a === '#') return 1
      if (b === '#') return -1
      return a < b ? -1 : 1
    })
    if (letters.length > 1) {
      const bar = el('div', 'letter-bar')
      const onBtn = el('button', 'letter-chip letter-chip-all', '全部开启')
      onBtn.title = '展开所有字母'
      onBtn.onclick = () => { state.collapsedLetters.clear(); renderCards() }
      const offBtn = el('button', 'letter-chip letter-chip-all', '全部关闭')
      offBtn.title = '折叠所有字母'
      offBtn.onclick = () => { for (const L of letters) state.collapsedLetters.add(L); renderCards() }
      bar.appendChild(onBtn)
      bar.appendChild(offBtn)
      for (const L of letters) {
        const off = state.collapsedLetters.has(L)
        const chip = el('button', 'letter-chip' + (off ? ' off' : ''), L)
        chip.title = `${off ? '展开' : '折叠'} ${L} · ${groups.get(L).length} 个角色`
        chip.onclick = () => {
          if (off) state.collapsedLetters.delete(L)
          else state.collapsedLetters.add(L)
          renderCards()
        }
        bar.appendChild(chip)
      }
      box.appendChild(bar)
    }
    for (const L of letters) {
      const g = groups.get(L)
      const off = state.collapsedLetters.has(L)
      if (letters.length > 1) {
        // 字母段标题做成可点击的折叠开关：▸/▾ + 字母 + 数量。折叠时标题仍显示，只是收起角色卡。
        const h = el('button', 'char-group-h' + (off ? ' off' : ''))
        h.type = 'button'
        h.title = `${off ? '展开' : '收起'} ${L} · ${g.length} 个角色`
        h.appendChild(el('span', 'char-group-arrow', off ? '▸' : '▾'))
        h.appendChild(el('span', 'char-group-label', `${L} · ${g.length} 个 · ${g.map(c => c.name).join('、')}`))
        h.onclick = () => { off ? state.collapsedLetters.delete(L) : state.collapsedLetters.add(L); renderCards() }
        h.dataset.letter = L
        box.appendChild(h)
      }
      if (off) continue
      // 同名多形态（沈月×3、孙辉×3 这种）合成一个可展开/收起的人名组，
      // 默认形态（无 form）排最前，形态卡随后按形态名排。
      const byName = new Map()
      for (const c of g) {
        if (!byName.has(c.name)) byName.set(c.name, [])
        byName.get(c.name).push(c)
      }
      for (const [nm, arr] of byName) {
        if (arr.length <= 1) { box.appendChild(characterCard(arr[0])); continue }
        arr.sort((a, b) => {
          const af = (a.form || a.formLabel || '').trim()
          const bf = (b.form || b.formLabel || '').trim()
          if (!af && bf) return -1
          if (af && !bf) return 1
          return af < bf ? -1 : 1
        })
        const nameOff = state.collapsedNames.has(nm)
        const nh = el('button', 'char-group-h char-name-h' + (nameOff ? ' off' : ''))
        nh.type = 'button'
        nh.title = `${nameOff ? '展开' : '收起'} ${nm} · ${arr.length} 个形态`
        nh.appendChild(el('span', 'char-group-arrow', nameOff ? '▸' : '▾'))
        nh.appendChild(el('span', 'char-group-label', `${nm} · ${arr.length} 个形态 · ${arr.map(c => (c.form || c.formLabel || '').trim() || '默认').join('、')}`))
        nh.onclick = () => { nameOff ? state.collapsedNames.delete(nm) : state.collapsedNames.add(nm); renderCards() }
        box.appendChild(nh)
        if (!nameOff) for (const c of arr) box.appendChild(characterCard(c))
      }
    }
    mountCharAZ(letters, groups)
    return
  }

  if (state.tab === 'edit') {
    const ch = currentChapter()
    const films = filmsOf(p, ch?.id || '')
    if (!films.length) {
      // 空态不再自带按钮：工具栏那排就在正上方，同一个动作出现两次
      // 只会让人犹豫该点哪个。空态只负责说清楚这里会发生什么。
      box.appendChild(emptyHint('还没有成片', {
        sub: editRouteOf(p, ch) === 'hyperframes'
          ? '本机直接渲染 MP4：字幕/花字/卡片/转场由 HTML 合成，无需打开剪映'
          : editRouteOf(p, ch) === 'timeline'
            ? '点上面「打开剪辑台」：先一键铺轨，再自己剪或让剪辑师用 timeline_* 直接改；要交剪映草稿在剪辑台右上角导出。'
            : '点上面那排「导剪映草稿（推荐）」：把这一章排成剪映时间线，在剪映里改转场、调色、花字，改完在剪映导出。',
      }))
      return
    }
    // 最新的排在最前
    for (const f of [...films].reverse()) box.appendChild(filmCard(f))
    return
  }

  if (state.tab === 'suggest') {
    const ch = currentChapter()
    const plans = (p.editPlans ?? []).filter((x) => (ch ? x.chapterId === ch.id : true))
    if (!plans.length) {
      box.appendChild(emptyHint('还没有剪辑建议', {
        sub: '让 AI 读一遍这一章的分镜，逐镜给出「全留 / 缩短 / 删掉」和理由。它只出建议，不动文件。点上面那排「跑一遍剪辑建议」。',
      }))
      return
    }
    // 最新的排在最前：最近跑的那个才是你想看的
    for (const plan of [...plans].reverse()) box.appendChild(bindPick(editPlanCard(plan), plan.id))
    return
  }

  // 音乐页：项目级资产，不跟章节走；上面是生成面板，下面是已生成的音乐卡。
  if (state.tab === 'music') {
    box.appendChild(musicTabView(p))
    return
  }

  // 台词页（台词 + 音频 + 字幕）只显示有台词的镜；其余标签显示全部镜。
  const shots = (state.tab === 'lines') ? speakableShots(p) : chapterShots(p)
  if (!shots.length) {
    if (state.tab === 'lines') {
      box.appendChild(emptyHint('这一章还没有台词', {
        sub: '没人说话的镜头没有台词，这里不显示。',
        action: { label: '去剧本页', onClick: () => goTab('script') },
      }))
      return
    }
    const hasSource = chapterHasText()
    box.appendChild(hasSource
      ? emptyHint('这一章还没有分镜', {
        sub: '正文已经在手边了，直接照原文拆成一镜一镜。',
        action: { label: '拆成分镜', onClick: () => runShots(true) },
      })
      : emptyHint('这一章还没有正文', {
        sub: '去「章节」页导入或粘贴一章原文 —— 分镜、台词、角色卡都从正文长出来，不再需要大纲。',
        action: { label: '去章节页', onClick: () => goTab('chapters') },
      }))
    return
  }

  for (const s of shots) box.appendChild(shotCard(s, state.tab))
}

// ---------------------------------------------------------------- 音乐页

/** 三家音乐服务的在线状态 / 模型清单缓存（切到音乐页或设置页时异步刷新）。 */
async function loadMusicProviders(force = false) {
  if (!force && Array.isArray(state.musicProviders)) return state.musicProviders
  try {
    const r = await api.musicProviders()
    if (r.ok && Array.isArray(r.data)) {
      state.musicProviders = r.data
      // 顺手把各家真实模型清单写回配置，设置页 / 手机端下拉就能选到
      const patch = {}
      for (const p of r.data) {
        if (Array.isArray(p.models) && p.models.length) {
          patch[p.id] = { models: p.models, ...(p.model ? {} : { model: p.models[0] }) }
        }
      }
      if (Object.keys(patch).length) {
        api.patchConfig({ music: { providers: patch } }).then(async (pr) => {
          if (pr.ok) state.config = (await api.getConfig()).data
        }).catch(() => {})
      }
    }
  } catch { /* 探测失败按未加载处理 */ }
  return state.musicProviders || []
}

function musicProviderLabel(id) {
  const hit = (state.musicProviders || []).find((x) => x.id === id)
  return hit?.label || state.config?.music?.providers?.[id]?.label || id
}

function fmtMusicTime(ms) {
  const d = new Date(Number(ms) || Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 生成面板：通道 / 模型 / 描述 / 曲风 / 歌词 / 时长 → music:generate。 */
function musicGeneratorPanel(p) {
  const cfgMusic = state.config?.music || {}
  const providers = (state.musicProviders?.length ? state.musicProviders : null)
    || Object.entries(cfgMusic.providers || {}).map(([id, x]) => ({ id, label: x.label || id, model: x.model || '', models: x.models || [], online: false, supportsVocals: true }))
  const sec = el('section', 'music-gen')
  sec.appendChild(el('div', 'music-gen-head')).appendChild(el('b', null, '生成音乐'))
  sec.querySelector('.music-gen-head').appendChild(el('span', 'hint', '本机模型，不联网、不花钱；生成一首约 30 秒到 2 分钟'))

  const row1 = el('div', 'music-gen-row')
  const provSel = el('select', 'mg-provider')
  for (const x of providers) {
    const o = el('option', null, `${x.label || x.id}${x.online ? '（在线）' : '（未启动）'}`)
    o.value = x.id
    if (x.id === (cfgMusic.active || providers[0]?.id)) o.selected = true
    provSel.appendChild(o)
  }
  const modelSel = el('select', 'mg-model')
  const durInp = el('input', 'mg-duration')
  durInp.type = 'number'
  durInp.min = '10'
  durInp.max = '600'
  durInp.value = String(cfgMusic.duration || 30)
  const lab = (text, node) => { const l = el('label', 'mg-lab'); l.append(text, node); return l }
  row1.append(lab('通道', provSel), lab('模型', modelSel), lab('时长（秒）', durInp))
  sec.appendChild(row1)

  const fillModels = () => {
    const cur = providers.find((x) => x.id === provSel.value) || {}
    const list = [...new Set([cur.model, ...(cur.models || [])].filter(Boolean))]
    modelSel.innerHTML = ''
    if (!list.length) {
      const o = el('option', null, '自动（默认模型）')
      o.value = ''
      modelSel.appendChild(o)
    } else {
      for (const m of list) {
        const o = el('option', null, m)
        o.value = m
        if (m === (cur.model || list[0])) o.selected = true
        modelSel.appendChild(o)
      }
    }
    const max = cur.maxDuration || 600
    durInp.max = String(max)
    durInp.title = cur.id === 'musicgen' ? 'MusicGen 最长 30 秒' : '10–600 秒'
  }
  fillModels()
  provSel.onchange = fillModels
  // 还没拿到在线状态：后台拉一次，回来把下拉的「在线/未启动」更新掉
  if (!state.musicProviders) {
    loadMusicProviders().then((list) => {
      if (!list.length) return
      // 用最新探测结果替换闭包里的 providers —— 否则模型清单还停留在旧的空数组
      providers.splice(0, providers.length, ...list)
      for (const o of [...provSel.options]) {
        const x = list.find((y) => y.id === o.value)
        if (x) o.textContent = `${x.label || x.id}${x.online ? '（在线）' : '（未启动）'}`
      }
      fillModels()
    })
  }

  const promptTa = el('textarea', 'mg-prompt')
  promptTa.rows = 2
  promptTa.placeholder = '例：雨夜古风，琵琶与箫，忧伤舒缓，女声吟唱'
  const lp = el('label', 'mg-field'); lp.append('音乐描述', promptTa)
  sec.appendChild(lp)

  const row2 = el('div', 'music-gen-row')
  const styleInp = el('input', 'mg-style')
  styleInp.placeholder = '例：Chinese indie pop, soft female vocal, 96 BPM, piano'
  const ls = el('label', 'mg-field mg-half'); ls.append('曲风标签（可选）', styleInp)
  const instWrap = el('label', 'mg-check')
  const inst = el('input', 'mg-inst')
  inst.type = 'checkbox'
  instWrap.append(inst, ' 纯器乐（不要人声）')
  row2.append(ls, instWrap)
  sec.appendChild(row2)

  const lyricsTa = el('textarea', 'mg-lyrics')
  lyricsTa.rows = 3
  lyricsTa.placeholder = '[Verse]\n...\n[Chorus]\n...'
  const ll = el('label', 'mg-field'); ll.append('歌词（可选，留空让模型自己写）', lyricsTa)
  sec.appendChild(ll)

  const foot = el('div', 'music-gen-foot')
  const go = el('button', 'btn primary mg-go', '生成音乐')
  go.type = 'button'
  const status = el('span', 'hint mg-status')
  foot.append(go, status)
  sec.appendChild(foot)

  go.onclick = async () => {
    const prompt = promptTa.value.trim()
    const style = styleInp.value.trim()
    if (!prompt && !style) { toast('先写一句音乐描述', 'warn'); promptTa.focus(); return }
    const opts = {
      providerId: provSel.value,
      model: modelSel.value,
      prompt,
      style,
      lyrics: lyricsTa.value,
      duration: Number(durInp.value) || 30,
      instrumental: inst.checked,
    }
    go.disabled = true
    go.textContent = '生成中…'
    status.textContent = '准备启动本地音乐服务…'
    const off = api.onProgress((d) => { if (d?.phase === 'music' && d.message) status.textContent = d.message })
    try {
      const r = await api.musicGenerate(p.id, opts)
      if (!r.ok) { status.textContent = r.error || '生成失败'; toast(r.error || '音乐生成失败', 'error'); return }
      toast(`音乐好了：${r.data?.title || ''}`, 'info')
      status.textContent = '已保存到资产库'
      await refreshProject()
    } catch (e) {
      status.textContent = String(e?.message || e)
      toast(`音乐生成失败：${e?.message || e}`, 'error')
    } finally {
      off?.()
      go.disabled = false
      go.textContent = '生成音乐'
    }
  }
  return sec
}

/** 一首音乐一张卡：播放器 + 元信息 + 提示词/歌词/乐谱 + 下载/删除。 */
function musicCard(item) {
  const card = el('article', 'music-card')
  card.dataset.id = item.id
  const head = el('div', 'music-card-head')
  head.appendChild(el('div', 'music-card-title', item.title || '未命名音乐'))
  const metaBits = [
    musicProviderLabel(item.providerId),
    item.model || '',
    item.duration ? `${item.duration} 秒` : '',
    item.ext ? String(item.ext).toUpperCase() : '',
    fmtMusicTime(item.createdAt),
  ].filter(Boolean)
  head.appendChild(el('div', 'music-card-meta', metaBits.join(' · ')))
  card.appendChild(head)

  const audio = document.createElement('audio')
  audio.className = 'music-audio'
  audio.controls = true
  audio.preload = 'metadata'
  audio.src = api.mediaUrl(absOf(item.file))
  card.appendChild(audio)

  if (item.prompt || item.style) {
    const pr = el('div', 'music-card-prompt')
    pr.textContent = [item.prompt, item.style].filter(Boolean).join('　｜　')
    card.appendChild(pr)
  }
  const extraText = [item.lyrics ? `歌词：\n${item.lyrics}` : '', item.abc ? `乐谱（ABC）：\n${item.abc}` : ''].filter(Boolean).join('\n\n')
  if (extraText) {
    const det = document.createElement('details')
    det.className = 'music-card-lyrics'
    det.appendChild(el('summary', null, item.abc ? '歌词 / 乐谱' : '歌词'))
    det.appendChild(el('pre', 'music-card-pre', extraText.slice(0, 6000)))
    card.appendChild(det)
  }

  const acts = el('div', 'music-card-acts')
  const dl = el('button', 'btn ghost mini', '下载')
  dl.type = 'button'
  dl.onclick = () => {
    const a = document.createElement('a')
    a.href = api.mediaUrl(absOf(item.file))
    a.download = String(item.file || 'music').split('/').pop()
    document.body.appendChild(a)
    a.click()
    a.remove()
  }
  const del = el('button', 'btn ghost mini', '删除')
  del.type = 'button'
  del.onclick = async () => {
    const yes = await askConfirm({ title: `删除「${item.title || '这首音乐'}」？`, desc: '会同时删掉项目 music/ 下的音频文件，删了找不回来。', okText: '删除', danger: true })
    if (!yes) return
    const r = await api.musicRemove(state.project.id, item.id)
    if (!r.ok) { toast(r.error || '删除失败', 'error'); return }
    toast('已删除', 'info')
    await refreshProject()
  }
  acts.append(dl, del)
  card.appendChild(acts)
  return card
}

function musicTabView(p) {
  const wrap = el('div', 'music-wrap')
  wrap.appendChild(musicGeneratorPanel(p))
  const items = Array.isArray(p.music) ? [...p.music].sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)) : []
  if (!items.length) {
    wrap.appendChild(emptyHint('还没有音乐', {
      sub: '在上面写一句描述点「生成音乐」；或者让 Agent 用 music_generate 帮你出一首。生成的音乐会全部列在这里，可以直接播放、看歌词和乐谱。',
      note: '三家本机模型：ACE-Step 1.5 XL（中文人声最快）、YuE2-3B（整曲人声质量最高）、MusicGen Large（纯器乐配乐，最长 30 秒）。',
    }))
    return wrap
  }
  const list = el('div', 'music-list')
  for (const item of items) list.appendChild(musicCard(item))
  wrap.appendChild(list)
  return wrap
}

/** 刷新三家服务的在线状态与模型清单（工具栏 / 设置页共用）。 */
async function refreshMusicModels() {
  const list = await loadMusicProviders(true)
  if (!list.length) { toast('没拿到音乐服务清单', 'warn'); return list }
  const online = list.filter((x) => x.online).map((x) => x.label)
  toast(online.length ? `在线：${online.join('、')}` : '三家音乐服务都没在跑（到设置 → 开发者 → 本地服务 启动）', online.length ? 'info' : 'warn')
  if (state.tab === 'music') renderCards()
  if (state.config) renderMusicSection(state.config)
  return list
}

// ---------------------------------------------------------------- 章节卡

/**
 * 角色页右侧的 A-Z 索引。
 *
 * 原来字母 chip 横排一行：26 个字母 + 全开/全关挤成一条小字，而且必须先滚到顶才能点。
 * 改成贴在右边的竖排索引：始终可见，点一下跳到那一段；滚到哪就点亮哪个字母。
 */
function mountCharAZ(letters, groups) {
  const pane = $('#cards-pane')
  const box = $('#cards')
  if (!pane || !box || letters.length < 2) return
  const rail = el('nav', 'char-az')
  rail.id = 'char-az'
  rail.title = '按姓氏首字母跳转'
  for (const L of letters) {
    const b = el('button', 'az-item', L)
    b.title = `${L} · ${groups.get(L).length} 个角色`
    b.onclick = () => {
      // 折叠着的那一段先展开，否则滚过去是一片空
      if (state.collapsedLetters.has(L)) {
        state.collapsedLetters.delete(L)
        renderCards()
        setTimeout(() => jumpToLetter(L), 0)
        return
      }
      jumpToLetter(L)
    }
    rail.appendChild(b)
  }
  // 挂在 #cards-pane 上做绝对定位，top 要落到卡片滚动区的上沿 ——
  // 直接写死 8px 会压在标签栏和工具栏上（字母串和搜索框叠在一起）。
  const azTop = box.getBoundingClientRect().top - pane.getBoundingClientRect().top + 6
  rail.style.top = Math.max(0, Math.round(azTop)) + "px"
  pane.appendChild(rail)
  syncCharAZActive()
  box.onscroll = syncCharAZActive
}

function jumpToLetter(L) {
  const target = document.querySelector(`#cards .char-group-h[data-letter="${L}"]`)
  if (target) target.scrollIntoView({ block: 'start', behavior: 'smooth' })
}

/** 滚到哪一段就点亮哪个字母 —— 26 个字母并排时，没有当前位置就等于没有索引。 */
function syncCharAZActive() {
  const rail = document.getElementById('char-az')
  const box = $('#cards')
  if (!rail || !box) return
  const top = box.getBoundingClientRect().top + 8
  let cur = null
  for (const h of box.querySelectorAll('.char-group-h[data-letter]')) {
    if (h.getBoundingClientRect().top <= top + 4) cur = h.dataset.letter
    else break
  }
  for (const b of rail.querySelectorAll('.az-item')) b.classList.toggle('on', b.textContent === cur)
}

/**
 * 某一章做到哪儿了。
 *
 * 章节卡原来只有「34 镜」这一句，看不出这一章是「还没开始」还是「图出完了在等视频」——
 * 用户得点进图片页一页页数。这里一次算清：镜 / 图 / 视频 / 配音 / 成片。
 */
function chapterProgress(chapterId) {
  const p = state.project
  const shots = (p?.shots ?? []).filter((s) => (s.chapterId || '') === chapterId)
  const n = (fn) => shots.filter(fn).length
  return {
    shots: shots.length,
    images: n((s) => curFile(s.image)),
    videos: n((s) => curFile(s.video)),
    audios: n((s) => curFile(s.audio)),
    films: filmsOf(p, chapterId).length,
  }
}

function chapterCard(ch) {
  const card = el('article', 'card')
  // 画布双击章节要能滚到这张卡，所以留一个 id 锚（和分镜卡同一个字段名）。
  card.dataset.id = ch.id
  const isCur = currentChapter()?.id === ch.id
  if (isCur) card.classList.add('card-current')

  const head = el('header', 'card-top')
  head.appendChild(el('span', 'card-no', ch.id))
  head.appendChild(el('span', 'card-name', ch.name))
  if (ch.duration) head.appendChild(el('span', 'card-ver', `${ch.duration}s`))
  const regen = el('button', 'icon-btn')
  regen.innerHTML = icon('refresh', 14)
  regen.title = '按这一章的正文重新拆分镜'
  regen.onclick = (e) => { e.stopPropagation(); useChapterThen(ch.id, () => runShots(true)) }
  head.appendChild(regen)
  card.appendChild(head)

  // 章节卡只有正文：没有概要（概要和后面的大纲重叠，大纲直接吃正文）。
  const body = el('div', 'card-body')
  const src = (ch.source || '').trim()
  if (src) {
    // 只露一段开头，让人一眼认出是哪一章；全文点开卡片再看
    body.appendChild(el('p', 'chapter-excerpt', src.slice(0, 90) + (src.length > 90 ? '…' : '')))
  } else if (chapterHasText(ch)) {
    // 短剧模式导入的书：正文在 novel.txt，卡上只有字数（R129）
    body.appendChild(el('p', 'chapter-excerpt muted', '正文随书导入，点开卡片可看'))
  } else {
    body.appendChild(el('p', 'muted', '这一章还没有正文 —— 点开卡片贴进来'))
  }
  if (ch.chars) body.appendChild(el('p', 'muted', `${ch.chars} 字`))
  // 这一章做到哪儿了：扫一眼就知道是没开始、在出图、还是等成片。
  const pg = chapterProgress(ch.id)
  if (pg.shots) {
    const wrap = el('div', 'chapter-progress')
    const track = el('div', 'cp-track')
    const done = pg.shots ? Math.min(1, pg.videos / pg.shots) : 0
    const bar = el('i', 'cp-bar')
    bar.style.width = `${Math.round(done * 100)}%`
    track.appendChild(bar)
    wrap.appendChild(track)
    const bits = [`${pg.shots} 镜`, `${pg.images} 图`, `${pg.videos} 视频`]
    if (pg.audios) bits.push(`${pg.audios} 配音`)
    if (pg.films) bits.push(`${pg.films} 成片`)
    wrap.appendChild(el('span', 'cp-text', bits.join(' · ')))
    body.appendChild(wrap)
  }
  card.appendChild(body)

  const foot = el('footer', 'card-foot')
  const more = el('button', 'mini', '展开')
  more.onclick = () => openChapterModal(ch.id)
  foot.appendChild(more)
  foot.appendChild(el('span', 'foot-spacer'))
  if (isCur) {
    foot.appendChild(el('span', 'mini-muted', '当前'))
  } else {
    const use = el('button', 'mini', '用这一章')
    use.onclick = () => {
      state.chapterId = ch.id
      state.sel.clear()
      renderHeader()
      renderTabs()
      renderToolbar()
      renderCards()
    }
    foot.appendChild(use)
  }
  card.appendChild(foot)
  return bindPick(card, ch.id)
}

/**
 * 空状态。
 *
 * 只写一句话的空状态等于把用户扔在原地：他知道「这里没东西」，
 * 但不知道下一步该点哪儿。所以每个空状态都必须给一个能立刻点的动作。
 * 调用方忘了给动作是常见的，所以这里兜一个提示，不静默降级。
 */
function emptyHint(text, opts = {}) {
  const d = el('div', 'cards-empty')
  d.appendChild(el('p', 'ce-title', text))
  if (opts.sub) d.appendChild(el('p', 'ce-sub', opts.sub))
  if (opts.note) d.appendChild(el('p', 'ce-note', opts.note))
  const acts = [...(opts.action ? [{ ...opts.action, primary: true }] : []), ...(opts.actions ?? [])]
  if (acts.length) {
    const row = el('div', 'ce-actions')
    for (const a of acts) {
      const b = el('button', `btn ${a.primary ? 'primary' : 'ghost'}`, a.label)
      b.onclick = a.onClick
      row.appendChild(b)
    }
    d.appendChild(row)
  }
  return d
}

/**
 * 先切到某一章，再跑下一步。
 *
 * 章节卡上的「按正文重出大纲」这种操作，点的是 C05，但当前章可能停在 C01 ——
 * 不切过去就会给错章出大纲。
 */
function useChapterThen(chapterId, fn) {
  state.chapterId = chapterId
  state.sel.clear()
  renderHeader()
  renderTabs()
  renderToolbar()
  renderCards()
  return fn()
}

/**
 * 每个标签页各自的滚动位置。
 *
 * 右边 #cards 是唯一滚动容器（.cards 的 overflow-y:auto），所有标签共用
 * 同一个 DOM 元素；renderCards() 用 innerHTML='' 重建内容却不会重置
 * scrollTop —— 以前在角色页滚到底，切到剧本页还停在底。按「项目 × 标签」
 * 两级存，切换后还回去，让滚动条逻辑上不再共用。
 */
const TAB_SCROLL = new Map()

function tabScrollMap(pid) {
  let m = TAB_SCROLL.get(pid)
  if (!m) TAB_SCROLL.set(pid, m = Object.create(null))
  return m
}

/** 换标签：先记下当前页滚到哪，再切，最后把新页的位置还回去。 */
function switchTab(tab) {
  const box = $('#cards')
  const pid = state.project ? state.project.id : '__none__'
  const m = tabScrollMap(pid)
  if (box) m[state.tab] = box.scrollTop
  state.tab = tab
  renderTabs()
  renderToolbar()
  renderCards()
  if (box) box.scrollTop = m[tab] || 0
}

/** 换标签。空状态里的按钮常用它把用户领到该去的地方。 */
function goTab(tab) {
  switchTab(tab)
}

/**
 * 工具栏里的小号「去某处」按钮。
 *
 * 工具栏的空提示原来只有一句灰字（「先拆成分镜」「还没有角色」），
 * 用户读完了还得自己找标签。这里补一个能直接点的按钮，位置不变。
 */
function goTabButton(box, label, tab) {
  const b = el('button', 'btn ghost hint-btn toolbar-btn', label)
  b.onclick = () => goTab(tab)
  box.appendChild(b)
}

// === CAST-BAR-PURE-START ===
/**
 * 本章出场人物：纯代码把每一镜的「出镜角色 + 形态」汇总成一条条标签。
 * 只读 shot.refCharacters / shot.forms，不碰 p.characters、不调模型、不写回。
 * 同名多形态绝不合并 —— 按「名字 + 形态」这个组合去重：
 *   沈月（幼年）/ 沈月（成年）是两个不同的标签，各出现一次；
 *   没标形态的就只写名字（如「沈月」）。
 */
function collectChapterCast(shots) {
  const out = []
  const seen = new Map()
  for (const s of (Array.isArray(shots) ? shots : [])) {
    const forms = (s.forms && typeof s.forms === 'object') ? s.forms : {}
    const names = Array.isArray(s.refCharacters) ? s.refCharacters : []
    for (const raw of names) {
      const name = String(raw == null ? '' : raw).trim()
      if (!name) continue
      const form = String(forms[name] == null ? '' : forms[name]).trim()
      const key = name + String.fromCharCode(0) + form
      if (seen.has(key)) continue
      seen.set(key, true)
      out.push({ name, form, label: form ? `${name}（${form}）` : name })
    }
  }
  return out
}
// === CAST-BAR-PURE-END ===

/**
 * 剧本页顶部那条横向「本章出场人物」栏：工具栏下面、分镜卡上面，
 * 作为 #cards 的第一个子元素（grid-column: 1/-1 占满整行）。
 */
function scriptCastBar(p) {
  const bar = el('div', 'cast-bar')
  const cast = collectChapterCast(chapterShots(p))
  bar.appendChild(el('span', 'cast-label', '本章出场'))
  if (!cast.length) {
    bar.appendChild(el('span', 'cast-empty', '这一章还没有在分镜卡里标出出镜角色'))
  } else {
    for (const c of cast) {
      const chip = el('button', 'cast-chip', c.label)
      chip.type = 'button'
      chip.title = `去看「${c.label}」的角色卡`
      chip.onclick = () => goToCharacter(c.name, c.form)
      bar.appendChild(chip)
    }
    bar.appendChild(el('span', 'cast-count', `${cast.length} 位`))
  }
  // 「刷新」按钮放这一排的最后面：点一下重新提取一遍，不是显示/隐藏开关。
  // 本章没填出镜角色时也一直显示，改完分镜卡随时能点。
  const refresh = el('button', 'cast-refresh', '↻ 刷新')
  refresh.type = 'button'
  refresh.title = '按分镜卡里的出镜角色重新提取本章出场人物'
  refresh.onclick = () => refreshChapterCast()
  bar.appendChild(refresh)
  return bar
}

/** 点人物标签 → 跳到「角色」标签并把那张角色卡滚到中间、高亮一下（只读跳转）。 */
function goToCharacter(name, form) {
  // 角色页可能按字母 / 同名组折叠了，先全展开，免得目标被收起来找不到。
  state.collapsedLetters.clear()
  state.collapsedNames.clear()
  goTab('characters')
  const f = String(form || '').trim()
  const cards = Array.from(document.querySelectorAll('#cards .card'))
  let target = cards.find((c) => c.dataset.castName === name && c.dataset.castForm === f)
  if (!target) target = cards.find((c) => c.dataset.castName === name)
  if (!target) return
  target.scrollIntoView({ block: 'center', behavior: 'smooth' })
  target.classList.add('cast-flash')
  setTimeout(() => target.classList.remove('cast-flash'), 1200)
}

/** 「刷新」按钮：重新画一遍（人物栏本来就是代码现算的），再给一句提示。 */
function refreshChapterCast() {
  renderCards()
  const n = collectChapterCast(chapterShots(state.project)).length
  toast(n ? `出场人物已重新提取：本章 ${n} 位` : '这一章的分镜卡里还没填出镜角色')
}



// ---------------------------------------------------------------- 角色卡

/** 角色的视图（2026-11-09）：只保留一张「全身（初始图）」。 */
const CHAR_VIEWS = [
  { key: 'full', label: '全身（初始）', base: true },
]

/** 角色卡上一行字段：「外形：xxx」。 */
function charField(label, text) {
  const p = el('p', 'char-field')
  p.appendChild(el('span', 'char-field-label', label))
  p.appendChild(el('span', 'char-field-text', text))
  return p
}

function charViewFile(ch, key) {
  const v = ch?.views?.[key]
  if (!v?.versions?.length) return ''
  const cur = v.versions.find((x) => x.n === v.current) || v.versions[v.versions.length - 1]
  return cur?.file ?? ''
}

function characterCard(ch) {
  const card = el('article', 'card')
  card.dataset.castName = ch.name || ''
  card.dataset.castForm = String(ch.form || ch.formLabel || '').trim()
  const done = CHAR_VIEWS.filter((v) => charViewFile(ch, v.key)).length

  const head = el('header', 'card-top')
  head.appendChild(el('span', 'card-no', ch.id))
  // 显示时带形态（「沈月·女装」），但数据里 ch.name 永远是基础名 ——
  // 名字是台词 who / 分镜 refCharacters 的匹配键，不能带后缀
  head.appendChild(el('span', 'card-name', ch.form ? `${ch.name}·${ch.form}` : ch.name))
  // role 是「主角。老沈家摊位上的帮手…」这种长句，卡头只放得下「4/4」这种短标记。
  // 塞进卡头会把角色名挤没（实测 366px 宽的卡头里名字被压成 0），所以挪到卡身。
  // 分母跟 CHAR_VIEWS 走，别写死：张数改过一次（4→3），写死的 4 就留在这儿了
  head.appendChild(el('span', 'card-ver', `${done}/${CHAR_VIEWS.length}`))
  // 「还没拆身份锚」角标（2026-11-09）：
  // 没拆的卡出图时脸照样各长各的，但界面看不出区别 —— 必须标出来。
  // 只标该保脸的形态；故意换脸的（keepFace=false）本来就不共享锚，不该提示。
  if (ch.keepFace !== false && (state.migrateStats?.names ?? []).includes(String(ch.name || '').trim())) {
    const badge = el('span', 'card-badge-warn', '未拆脸')
    badge.title = '这个角色是多形态，但还没拆分「同一张脸」—— 不拆的话出图时各形态的脸会对不上'
    head.appendChild(badge)
  }
  // 2026-11-11：卡上的「重画」全撤了，出图统一到展开页里点（那里全身图/展示图各一格）。
  const up = el('button', 'icon-btn')
  up.innerHTML = icon('upload', 14)
  up.title = '上传图片（当成这张卡全身图的新版本，旧图留成旧版本可切回）'
  up.onclick = (e) => { e.stopPropagation(); runImportCharImage(ch.id) }
  head.appendChild(up)
  card.appendChild(head)

  const body = el('div', 'card-body')
  // 全身图：没有就占位提示。
  const strip = el('div', 'view-strip view-strip-cast')
  for (const v of CHAR_VIEWS) {
    const f = charViewFile(ch, v.key)
    const cell = el('div', f ? 'view-cell' : 'view-cell view-cell-empty')
    if (f) {
      const img = el('img', 'thumb thumb-zoom')
      img.src = api.mediaUrl(absOf(f))
      img.title = `${v.label} · 点开看大图`
      img.onclick = (e) => { e.stopPropagation(); openLightbox(img.src) }
      bindMediaFallback(img, v.label, () => runCharImage(ch.id, v.key))
      cell.appendChild(img)
      // 单张下载：鼠标移到缩略图上才出现，不占地方
      const dl = el('button', 'view-dl', '↓')
      dl.title = `下载${v.label}`
      dl.onclick = (e) => { e.stopPropagation(); downloadOneView(ch, v, f) }
      cell.appendChild(dl)
    } else {
      cell.appendChild(el('span', 'view-miss', v.label))
    }
    cell.appendChild(el('span', 'view-tag', v.label))
    strip.appendChild(cell)
  }
  // 展示图（带场景光影的写真）：和全身图并排摆在同一行。
  // 全身图是「看设定」，展示图是「看效果」—— 一张纯底正面站姿看不出这个角色好不好看。
  // 两张互不影响：展示图存 views.showcase，绝不覆盖 views.full。
  const showFile = charViewFile(ch, 'showcase')
  const showCell = el('div', showFile ? 'view-cell' : 'view-cell view-cell-empty')
  if (showFile) {
    const simg = el('img', 'thumb thumb-zoom')
    simg.src = api.mediaUrl(absOf(showFile))
    simg.title = '展示图 · 点开看大图'
    simg.onclick = (e) => { e.stopPropagation(); openLightbox(simg.src) }
    bindMediaFallback(simg, '展示图', () => runCharShowcase(ch.id))
    showCell.appendChild(simg)
    const sdl = el('button', 'view-dl', '↓')
    sdl.title = '下载展示图'
    sdl.onclick = (e) => { e.stopPropagation(); downloadOneView(ch, { key: 'showcase', label: '展示图' }, showFile) }
    showCell.appendChild(sdl)
  } else {
    const sbtn = el('button', 'mini-btn ghost', '生成展示图')
    sbtn.title = '带场景和光线的一张写真，用来看这个角色好不好看（全身图不受影响）'
    sbtn.onclick = (e) => { e.stopPropagation(); runCharShowcase(ch.id) }
    showCell.appendChild(sbtn)
  }
  showCell.appendChild(el('span', 'view-tag', '展示图'))
  strip.appendChild(showCell)
  body.appendChild(strip)

  // 通道不支持参考图时如实说一句。
  // 跨形态保脸靠参考图传递；通道悄悄把参考图丢掉时界面一声不响，
  // 用户会以为是模型不行、反复重抽。
  // 分镜图那边早就有这句提示了（openShotPane 里读 meta.warnings），角色卡这里补齐。
  const viewWarn = []
  for (const v of CHAR_VIEWS) {
    const box0 = ch?.views?.[v.key]
    if (!box0?.versions?.length) continue
    const cur0 = box0.versions.find((x) => x.n === box0.current) || box0.versions[box0.versions.length - 1]
    for (const w of (cur0?.meta?.warnings ?? [])) if (!viewWarn.includes(w)) viewWarn.push(w)
  }
  if (viewWarn.length) body.appendChild(el('p', 'muted', `注意：${viewWarn[0]}`))
  // 身份描述（「主角。老沈家摊位上的帮手…」）放这里：卡身宽度够，能完整显示，
  // 也不会再把标题栏的角色名挤掉。
  if (ch.role) {
    const role = el('p', 'char-role', ch.role)
    body.appendChild(role)
  }
  // 外形只显示一次：以前 look 和 appearance 是同一段内容，还各占一行，
  // 加上服装/随身物一共四行重复，卡片太挤。老卡没 look 时回落，别让卡空着。
  // 2026-11-22：默认折成两行 —— 一段外形描述五六行，几十张卡一起展开时
  // 卡片高度全靠字数决定，网格参差得像打翻的积木。想看全文点「展开外形」。
  const faceText = ch.look || ch.appearance || ch.lookEn
  if (faceText) {
    const long = String(faceText).length > 44
    const look = el('p', 'muted char-look' + (long ? ' clamp' : ''), faceText)
    body.appendChild(look)
    if (long) {
      const tg = el('button', 'link tiny char-look-more', '展开外形')
      tg.onclick = (e) => {
        e.stopPropagation()
        const on = look.classList.toggle('clamp')
        tg.textContent = on ? '展开外形' : '收起外形'
      }
      body.appendChild(tg)
    }
  }
  if (ch.voiceProfile?.voiceBrief) {
    const vp = el('div', 'voice-chip')
    vp.appendChild(el('span', 'vc-tag', '音色'))
    vp.appendChild(el('span', 'vc-text', ch.voiceProfile.voiceBrief))
    body.appendChild(vp)
  }
  card.appendChild(body)

  const foot = el('footer', 'card-foot')
  foot.appendChild(el('span', 'foot-spacer'))
  const more = el('button', 'mini', '展开')
  more.onclick = () => openCharacterModal(ch.id)
  foot.appendChild(more)
  card.appendChild(foot)
  return bindPick(card, ch.id, state.selChar)
}

/** 让 AI 重新给所有角色定音色。 */
async function runVoiceProfiles() {
  if (!state.project) return
  const chs = state.project.characters ?? []
  if (!chs.length) return toast('还没有角色，先去角色页读正文抽角色', 'warn')
  // 勾了角色就只给这几个重定音色，没勾就全部（和「生成角色描述」同一套规则）
  const picked = selCharIds()
  const ids = picked.length ? picked : []

  const r = await withProgress('voiceProfile', '给角色定音色',
    ids.length ? `正在给选中的 ${ids.length} 个角色定音色…` : '正在给全部角色定音色…',
    () => api.voiceProfiles(state.project.id, { characterIds: ids }))
  if (!r.ok) return toast(r.error, 'error')
  await refreshProject()
  const d = r.data || {}
  const okN = Array.isArray(d.done) ? d.done.length : 0
  const bad = Array.isArray(d.failed) ? d.failed : []
  if (bad.length) {
    const names = bad.slice(0, 3).map((f) => f.name).join('、')
    toast(`定好 ${okN} 个，${bad.length} 个没成（${names}${bad.length > 3 ? ' 等' : ''}）。勾上这几个再点一次可以补上`, 'warn')
  } else {
    toast(okN ? `音色方案已更新（${okN} 个角色）` : '音色方案已更新')
  }
}

/**
 * 批量删角色卡。
 *
 * 只从项目里摘卡片 —— 磁盘上的立绘/视频/配音一律留着。
 * 一页几十张缩略图，误勾太容易了；而文件是按 `<角色id>-<视图>-v<n>.png`
 * 命名的，路径可推，真删错了还能翻回来重指。反过来「连文件一起删」不可逆。
 *
 * 被删角色在分镜/台词里的引用由后端一起收拾（见 core/project-flow.js
 * 的 deleteCharacters：清 refCharacters / forms / lines.who）。
 */
async function deleteCharactersSelected() {
  if (!state.project) return
  const chs = state.project.characters ?? []
  const ids = selCharIds().map(String)
  if (!ids.length) return toast('没有勾中角色卡', 'warn')
  const names = chs.filter((c) => ids.includes(String(c.id)))
    .map((c) => (c.form ? `${c.name}·${c.form}` : c.name))
  const ok = await askConfirm({
    title: '删除角色卡',
    desc: `会删掉 ${names.length} 张角色卡：${names.slice(0, 8).join('、')}${names.length > 8 ? ' 等' : ''}。\n`
      + '立绘、视频、配音的文件仍然留在磁盘上（只摘卡片，可以重新指回来）。\n'
      + '分镜里引用这些角色的记录、台词里他们说的话会一并清掉。',
    okText: '删除',
  })
  if (!ok) return
  const r = await withProgress('delete', '删除角色卡', `正在删 ${ids.length} 张角色卡…`,
    () => api.deleteCharacters(state.project.id, ids))
  if (!r.ok) return toast(r.error, 'error')
  state.selChar.clear()
  await refreshProject()
  toast(`删了 ${r.data?.removed ?? ids.length} 张角色卡`)
}

/** 批量删镜：从项目里移除并删掉它们的图/视频/音频/字幕。 */
async function deleteSelected(shots) {
  if (!state.project) return
  const ids = selShotIds(shots)
  if (!ids.length) return toast('没有勾中镜头', 'warn')
  if (!(await askConfirm({
    title: `删掉这 ${ids.length} 镜？`,
    desc: '它们的图、视频、音频、字幕会一起删掉，恢复不了。',
    okText: `删除 ${ids.length} 镜`,
    danger: true,
  }))) return
  const r = await withProgress('delete', '删除分镜', `正在删 ${ids.length} 镜…`,
    () => api.deleteShots(state.project.id, ids))
  if (!r.ok) return toast(r.error, 'error')
  state.sel.clear()
  await refreshProject()
  toast(`删了 ${r.data?.removed ?? ids.length} 镜`)
}

/** 批量删章：连这一章的镜和文件一起删。 */
async function deleteChaptersSelected() {
  if (!state.project) return
  const ids = [...state.sel].filter((id) => (state.project.chapters ?? []).some((c) => c.id === id))
  if (!ids.length) return toast('没有勾中章节', 'warn')
  const projectId = state.project.id
  const selected = ids.map((id) => state.project.chapters.find((c) => c.id === id))
  const expectedNames = Object.fromEntries(selected.map((c) => [c.id, c.name]))
  if (!(await askConfirm({
    title: `删掉这 ${ids.length} 章？`,
    desc: selected.map((c) => `${c.id}｜${c.name}`).join('\n') + '\n章里的镜头和它们的图、视频、音频会一起删掉，恢复不了。',
    okText: `删除 ${ids.length} 章`,
    danger: true,
  }))) return
  const r = await withProgress('delete', '删除章节', `正在删 ${ids.length} 章…`,
    () => api.deleteChapters(projectId, ids, { expectedNames }))
  if (!r.ok) return toast(r.error, 'error')
  state.sel.clear()
  if (ids.includes(state.chapterId)) state.chapterId = ''
  await refreshProject()
  toast(`删了 ${r.data?.removed ?? ids.length} 章`)
}

/**
 * 试听一个音色：直接调通道的 previewVoice，真发一次请求。
 * voice 为空时不猜 —— 空着说明这张卡没指定音色，实际配音会按性别自动挑，
 * 这里硬试听等于骗人，所以只提示去选一个。
 */
async function previewCharacterVoice(voice) {
  if (!voice) return toast('这张卡还没指定「候选音色」，配音时会按性别自动挑。想先听听效果，就在上面选一个再点试听。', 'warn')
  const r = await api.previewVoice(state.config.tts.active, voice)
  if (!r.ok) return toast(r.error, 'error')
  if (!r.data?.ok) return toast(r.data?.detail || '试听失败', 'warn')
  const d = await api.audioDataUrl(r.data.path)
  if (!d.ok) return toast(`读取音频失败：${d.error}`, 'error')
  new Audio(d.data).play().catch(() => {})
}

/** 试听角色卡里那条声音源（相对路径 → 绝对路径 → data url）。 */
async function playVoiceSample(sample) {
  if (!sample?.file) return toast('这张卡还没有声音源', 'warn')
  const d = await api.audioDataUrl(absOf(sample.file))
  if (!d.ok) return toast(`读取音频失败：${d.error}`, 'error')
  new Audio(d.data).play().catch(() => {})
}

/**
 * 生成声音源：每次都弹窗让用户挑通道（用户明确要求，不写死默认）。
 * 克隆类通道（gpt-sovits / local-tts）不进列表 —— 它们本身要先有参考音频，
 * 让它们来生成参考音频会死循环。
 */
async function genVoiceSampleFor(ch) {
  if (!state.project) return
  const provs = state.config.tts.providers || {}
  const opts = []
  for (const [id, pv] of Object.entries(provs)) {
    const kind = String(pv.kind || '')
    if (kind === 'gpt-sovits' || kind === 'local-tts') continue
    opts.push({ value: id, label: `${pv.label || id}（${id}）` })
  }
  if (!opts.length) return toast('没有能生成声音源的通道（克隆类通道需要先有参考音频）', 'warn')
  const active = state.config.tts.active
  const pid = await askSelect({
    title: '生成声音源 · 选一个通道',
    desc: '先把通道选好：MOSS 会再问你一句音色描述、按描述造；MiniMax 会按描述生成专属音色；其他通道直接念一段参考台词。三种最后都会在这张卡上落一份声音源。克隆类通道不在这里出现。',
    options: opts,
    value: opts.some((o) => o.value === active) ? active : opts[0].value,
    okText: '生成',
  })
  if (!pid) return
  // 按通道类型分流。三种都会在卡上落 voiceSample，所以做成一个入口，
  // 不再给 MOSS / MiniMax 各开一个按钮 —— 同一个动作在两处出现会让人以为是两件事。
  const kind = String(state.config.tts.providers?.[pid]?.kind || '')
  if (kind === 'minimax-tts') return designVoiceForCharacter(ch, pid)
  let voice = ''
  if (kind === 'moss-voicegen') {
    // 卡上本来就有音色描述，直接拿来用。**用户能改的 voiceBrief 排第一**，
    // mossInstruct（上次 MOSS 记下的原文）只做兜底；都没有才问一次。
    voice = String(ch.voiceProfile?.voiceBrief || ch.mossInstruct || state.config.tts.providers?.[pid]?.instruct || '').trim()
    if (!voice) {
      const prompt = await askText({
        title: '音色描述（英文更好用）',
        desc: '这张卡上还没有音色描述。写一句：年龄、性别、音色质地、语气。这句话会记在卡上，以后 MOSS 配音都用它。',
        value: '',
        placeholder: 'A warm young adult female Mandarin voice, clear and gentle…',
      })
      if (prompt == null) return
      voice = String(prompt).trim()
      if (!voice) return toast('描述是空的，生成不了', 'warn')
    }
  }
  const r = await withProgress('voiceSample', '生成声音源', `正在用 ${pid} 生成参考录音…`,
    () => api.genVoiceSample(state.project.id, ch.name, { providerId: pid, form: ch.form || '', ...(voice ? { voice } : {}) }))
  if (!r?.ok) return toast(r?.error || '生成失败', 'error')
  toast(kind === 'moss-voicegen' ? '声音源生成好了，这句描述也记在这张卡上了' : '声音源生成好了')
  await refreshProject()
  openCharacterModal(ch.id)
}
/**
 * 批量生成声音源（参考录音）：勾了几个角色就生成几个，**一次只跑一个角色**。
 *
 * 为什么一次一个：每条都要落盘 + 转 16k wav，几个同时跑会抢 ffmpeg 和同一个输出
 * 目录，失败也分不清是谁的；串行最稳 —— 提交一个、等做完、再提交下一个。
 */
async function runVoiceSamples(resumeIds, savedPid) {
  if (!state.project) return
  const chs = state.project.characters ?? []
  const resuming = Array.isArray(resumeIds) && resumeIds.length > 0
  const picked = resuming ? resumeIds : selCharIds()
  // 续跑只补还没有声音源的角色，已做好的留着不重跑、不重复花额度。
  const targets = pickPending(chs, picked.length ? picked : chs.map((c) => c.id), (c) => c.voiceSample?.file || '')
  if (!targets.length) {
    if (resuming) clearRenderCheckpoint('voiceSample')
    return toast(resuming ? '剩下的都已经做好声音源了' : '还没有角色', 'warn')
  }

  // 通道只在最前面问一次 —— 逐个弹窗会问到手酸；续跑沿用原来那次选的通道。
  const provs = state.config.tts.providers || {}
  const opts = []
  for (const [id, pv] of Object.entries(provs)) {
    const kind = String(pv.kind || '')
    if (kind === 'gpt-sovits' || kind === 'local-tts') continue
    opts.push({ value: id, label: `${pv.label || id}（${id}）` })
  }
  if (!savedPid && !opts.length) return toast('没有能生成声音源的通道（克隆类通道需要先有参考音频）', 'warn')
  const active = state.config.tts.active
  const pid = savedPid || await askSelect({
    title: `生成声音源 · 选一个通道（${targets.length} 个角色）`,
    desc: '用这个通道逐个念参考台词，生成 3-8 秒音频存进各自的角色卡。一次只跑一个角色，做完再进行下一个。克隆类通道不在这里出现。',
    options: opts,
    value: opts.some((o) => o.value === active) ? active : opts[0].value,
    okText: '开始',
  })
  if (!pid) return

  const release = acquireTask('voiceSample')
  if (!release) return
  beginTask('voiceSample', { total: targets.length, title: '生成声音源' })
  updateTask({ message: `0/${targets.length}` })
  let i = 0
  let paused = false
  const failed = []
  const off = api.onProgress((d) => {
    const patch = { message: d.message || d.stage || '' }
    patch.index = typeof d.index === 'number' ? d.index : i
    patch.total = targets.length
    updateTask(patch)
  })
  try {
    for (const ch of targets) {
      if (state.task?.canceled) break
      const nm = `${ch.name}${ch.form ? '·' + ch.form : ''}`
      updateTask({ index: i, stepPct: 0, message: `正在给「${nm}」录参考音` })
      let r = null
      try {
        r = await api.genVoiceSample(state.project.id, ch.name, { providerId: pid, form: ch.form || '', ...(ch.voiceProfile?.voiceBrief || ch.mossInstruct ? { voice: String(ch.voiceProfile?.voiceBrief || ch.mossInstruct).trim() } : {}) })
      } catch (e) {
        if (isQuotaException(e)) r = { ok: false, error: friendly(e), code: 'QUOTA_EXHAUSTED' }
        else { failed.push({ id: ch.id, error: friendly(e) }); i += 1; continue }
      }
      if (r && !r.ok) {
        if (isQuotaResult(r)) {
          const rest = targets.slice(i).map((x) => x.id)
          pauseTask(quotaNote(r.error), () => runVoiceSamples(rest, pid), { type: 'voiceSample', ids: rest, data: { pid } })
          paused = true
          break
        }
        failed.push({ id: ch.id, error: r.error })
      }
      i += 1
      updateTask({ index: i })
    }
  } finally {
    off()
    release()
    const okN = i - failed.length
    const canceled = state.task?.canceled
    if (!paused) endTask()
    await refreshProject()
    if (paused) return
    if (canceled) toast(`已取消，做好 ${okN} 个`)
    else toast(failed.length ? `做好 ${okN} 个，失败 ${failed.length} 个` : `声音源做好 ${i} 个`)
  }
}

async function delVoiceSampleFor(ch) {
  const ok = await askConfirm({
    title: '删掉声音源',
    desc: `删掉「${ch.name}${ch.form ? '·' + ch.form : ''}」的声音源？删了之后配音会回落到全局 refs 里的参考音频。`,
    okText: '删掉', danger: true,
  })
  if (!ok) return
  const r = await api.delVoiceSample(state.project.id, ch.name, ch.form || '')
  if (!r.ok) return toast(r.error, 'error')
  toast('声音源删了')
  await refreshProject()
  openCharacterModal(ch.id)
}

/** 当前配置里所有 MiniMax 通道（只有它有 voice_design）。 */
function mossProviders() {
  const provs = state.config?.tts?.providers || {}
  return Object.entries(provs)
    .filter(([, p]) => String(p?.kind || '') === 'moss-voicegen')
    .map(([id, p]) => ({ id, ...p }))
}

/**
 * 角色卡：按描述生成音色。
 * 先问通道（有多个 MiniMax 时才问），再问音色描述和试听台词，然后生成。
 */
async function designVoiceForCharacter(ch, pid) {
  if (!state.project || !pid) return

  const prompt = await askText({
    title: `给「${ch.name}${ch.form ? '·' + ch.form : ''}」生成音色`,
    desc: '用一两句话描述声音：年龄、性别、音色质地、语气、口音。比如「十二三岁男孩，声音清亮偏软，说话慢，带一点南方口音」。',
    value: ch.voiceProfile?.voiceBrief || '',
    placeholder: '十二三岁男孩，声音清亮偏软…',
  })
  if (prompt == null) return
  if (!prompt.trim()) return toast('描述是空的，生成不了', 'warn')

  const previewText = await askText({
    title: '试听台词',
    desc: '生成的音色会念这一句给你听。留空就用默认的一句。',
    value: (ch.lines?.[0]?.text) || '',
    placeholder: '留空就用默认的一句',
  })
  if (previewText == null) return

  const r = await withProgress('voiceDesign', '按描述生成音色', '正在让 MiniMax 按描述生成音色…',
    () => api.designCharacterVoice(state.project.id, ch.name, {
      providerId: pid, form: ch.form || '', prompt, previewText,
    }))
  if (!r?.ok) return toast(r?.error || '生成失败', 'error')
  toast('音色生成好了，已经写进这张角色卡')
  await refreshProject()
  openCharacterModal(ch.id)
}

function openCharacterModal(characterId) {
  const p = state.project
  const ch = (p?.characters ?? []).find((c) => c.id === characterId)
  if (!ch) return
  state.modal = { type: 'character', characterId }

  $('#card-modal-title').textContent = `${ch.id} · 角色卡${ch.name ? ' · ' + ch.name : ''}`
  const sel = $('#card-version-select')
  sel.innerHTML = ''
  sel.style.display = 'none'
  sel.onchange = null
  $('#btn-card-download').style.display = CHAR_VIEWS.some((v) => charViewFile(ch, v.key)) ? '' : 'none'
  $('#btn-card-save').style.display = ''

  // enterPane() 会清空 #pane-body —— 先建容器再写表单，否则写进去就被清掉。
  enterPane(
    { type: 'character', characterId: ch.id },
    `${ch.name} · 角色卡`,
    { save: true, regen: true, regenLabel: '重写角色描述' },
  )
  const body = paneBody()
  body.innerHTML = ''
  const box = el('div', 'edit-form')

  // 角色描述（外形/性格/弧光/欲望）是生成大纲时写死的，原来只能手改。
  // 重写的入口在底栏（「重写角色描述」）—— 卡内不再重复放一个按钮，
  // 同一个动作在两处出现会让人以为是两件事。
  box.appendChild(el('h4', 'form-h', '角色设定'))
  // 形态：同一个角色在不同时期/装扮下的样子（如「男装」「女装」）。
  // 名字保持不变（台词和分镜靠名字绑定），靠形态区分卡。
  const formRow = el('div', 'form-row')
  formRow.appendChild(el('span', 'form-label', '形态'))
  const formInp = el('input', 'f-ch-form')
  formInp.value = ch.form || ''
  formInp.placeholder = '留空 = 默认形态；填「女装」这类就成另一张卡'
  formInp.onchange = async () => {
    const v = formInp.value.trim()
    const r = await api.patchCharacter(state.project.id, ch.id, { form: v })
    if (!r.ok) return toast(r.error, 'error')
    await refreshProject()
    toast(v ? `形态改成「${v}」` : '形态已清空（回到默认）', 'info')
  }
  formRow.appendChild(formInp)
  box.appendChild(formRow)

  // 复制成新形态：继承名字/身份/性格/弧光/欲望/音色，只清空视图（新形态得自己出图）
  const dupRow = el('div', 'row')
  const dup = el('button', 'btn ghost', '复制为新形态')
  dup.title = '会新建一张同名卡，继承设定和音色，视图留空等你自己出图'
  dup.onclick = async () => {
    const form = await askText({
      title: `把「${ch.name}」复制成新形态`,
      desc: '填一个形态名，比如「女装」「变身」「十年后」。名字不变，所以台词和分镜的绑定不受影响。',
      placeholder: '女装',
    })
    if (form === null) return
    if (!form.trim()) return toast('形态名不能为空', 'warn')
    const r = await api.duplicateCharacterForm(state.project.id, ch.id, form.trim())
    if (!r.ok) return toast(r.error, 'error')
    await refreshProject()
    toast(`建好了「${ch.name}·${form.trim()}」，视图是空的，去出图吧`, 'info')
    openCharacterModal(r.data.id)
  }
  dupRow.appendChild(dup)
  box.appendChild(dupRow)

  // ---- 同一张脸（2026-11-09 跨形态保脸）
  //
  // 同名多形态过去各写各的外形，出图必然画成几个人。这里把"脸"和"这一形态的造型"
  // 拆开：identity/identityEn 是同名所有形态共用的一份，formDelta 只写不一样的地方。
  // 只有多形态角色才显示这一块 —— 单形态角色看到这些只会困惑。
  const sameName = (state.project?.characters ?? []).filter(
    (x) => String(x.name || '').trim() === String(ch.name || '').trim(),
  )
  if (sameName.length > 1) {
    box.appendChild(el('h4', 'form-h', '同一张脸（跨形态共用）'))

    const def = sameName.find((x) => !String(x.form || x.formLabel || '').trim()) || sameName[0]

    // 开关：默认开。关掉 = 这个形态故意换脸（易容 / 换魂 / 彻底换人设）
    const keepRow = el('div', 'form-row')
    keepRow.appendChild(el('span', 'form-label', '保持同一张脸'))
    const sw = document.createElement('select')
    sw.className = 'f-ch-keepface'
    for (const [v, t] of [['1', '开（跟默认形态同一张脸）'], ['0', '关（故意换脸：易容 / 换魂）']]) {
      const o = el('option', null, t)
      o.value = v
      if ((ch.keepFace !== false) === (v === '1')) o.selected = true
      sw.appendChild(o)
    }
    sw.onchange = async () => {
      const r = await api.patchCharacter(state.project.id, ch.id, { keepFace: sw.value === '1' })
      if (!r.ok) return toast(r.error, 'error')
      await refreshProject()
      toast(sw.value === '1' ? '出图会保持同一张脸' : '出图不再锁脸（这个形态会换一张脸）', 'info')
    }
    keepRow.appendChild(sw)
    box.appendChild(keepRow)

    if (ch.keepFace === false) {
      box.appendChild(el('p', 'muted', '这个形态已关掉「保持同一张脸」：出图不注入共享身份锚，也不拿默认形态的图当参考。'))
    }

    // 身份锚：脸的部分。改这里会同步给同名下的其它形态（故意换脸的除外）。
    const idHint = ch.identityFrom
      ? `身份锚来自 ${ch.identityFrom}（改动会同步给同名其它形态）`
      : '身份锚会被同名所有形态逐字复用 —— 脸型、眼睛、眉鼻唇、肤色、体型、不变的痣疤眼镜'
    box.appendChild(el('p', 'muted', idHint))
    box.appendChild(area('身份锚（英文 tag，脸的部分）', 'f-ch-identityEn', ch.identityEn,
      false, { placeholder: '例：1girl, oval face, blue almond eyes, thin lips, fair skin, slim frame' }))
    box.appendChild(area('身份锚（中文，脸的部分）', 'f-ch-identity', ch.identity))

    // 形态增量：只写这一形态和默认形态不一样的地方
    box.appendChild(el('p', 'muted', `形态增量只写和「${def.form || '默认形态'}」不一样的地方：发型、发色、服装、鞋、配饰、年龄感。不要写脸。`))
    box.appendChild(area('形态增量（英文 tag，发型服装）', 'f-ch-formDeltaEn', ch.formDeltaEn,
      false, { placeholder: '例：long wavy black hair, red qipao dress, black heels' }))
    box.appendChild(area('形态增量（中文，发型服装）', 'f-ch-formDelta', ch.formDelta))

    // 拼出来的最终锚点：让人一眼看到出图时真正喂给模型的那串
    const anchorNow = [ch.keepFace === false ? '' : String(ch.identityEn || '').trim(), String(ch.formDeltaEn || '').trim()]
      .filter(Boolean).join(', ') || String(ch.lookEn || ch.appearance || ch.look || '').trim()
    box.appendChild(area('最终出图锚点（上面两段拼起来的，只读）', 'f-ch-anchor', anchorNow, true))

    // 存量迁移**只拆这个角色**（2026-11-09 改）。
    //
    // 原来这里叫「拆分全部形态」，实际跑的是项目级操作（后端传 {} = 不过滤）。
    // 用户在一个角色的卡里点一个会动全项目、还花额度的按钮 —— 范围和位置对不上。
    // 现在：项目级那件事搬到角色标签页工具栏；这里只处理眼前这个人的同名形态。
    const groupIds = sameName.filter((x) => x.keepFace !== false).map((x) => x.id)
    // 待拆判定用主进程那份统计（同一个实现）。同名在名单里 = 这个角色还没拆。
    const pendingNames = (state.migrateStats?.names ?? [])
    const needMig = pendingNames.includes(String(ch.name || '').trim())
    const migRow = el('div', 'row')
    const migBtn = el('button', 'btn ghost', '只拆这个角色')
    migBtn.title = '把「' + ch.name + '」各形态混在一起的英文 tag 拆成「脸」+「发型服装」。只动这一个角色的卡'
    migBtn.disabled = !needMig
    migBtn.onclick = async () => {
      const yes = await askConfirm({
        title: `只拆「${ch.name}」的 ${groupIds.length} 张形态卡？`,
        desc: '把这几张卡混在一起的英文 tag 拆成共享的「身份锚」和各自的「形态增量」。'
          + '\n\n只动这个角色的卡，不碰其它角色。会调文本模型（花额度），已有身份锚的卡会跳过。'
          + '\n\n要一次处理项目里所有多形态角色，用角色标签页工具栏的「拆分形态外形」。',
        okText: '开始拆分',
      })
      if (!yes) return
      const r = await withProgress('characters', '拆分形态外形', `正在拆分「${ch.name}」…`,
        () => api.migrateFormIdentities(state.project.id, { onlyIds: groupIds }))
      if (!r.ok) return toast(r.error, 'error')
      await refreshProject()
      const d = r.data
      toast(`拆分完成：${d.done} 张成功，${d.skipped} 张跳过${d.failed ? `，${d.failed} 张失败` : ''}`, d.failed ? 'warn' : 'info')
    }
    migRow.appendChild(migBtn)
    if (needMig) {
      migRow.appendChild(el('span', 'hint', '还没拆分：拆完出图才会真的锁脸'))
    }
    box.appendChild(migRow)
  }

  const profHint = el('p', 'muted', ch.profileUpdatedAt ? `上次重写：${fmtTime(ch.profileUpdatedAt)}` : '还没重写过。要改就让 AI 重写，点底栏的「重写角色描述」。')
  box.appendChild(profHint)

  // 全身图：可以单独重画。
  box.appendChild(el('h4', 'form-h', '全身图'))
  const strip = el('div', 'view-strip view-strip-lg')
  for (const v of CHAR_VIEWS) {
    const f = charViewFile(ch, v.key)
    const cell = el('div', 'view-cell')
    if (f) {
      const img = el('img', 'thumb thumb-zoom')
      img.src = api.mediaUrl(absOf(f))
      img.title = `${v.label} · 点开看大图`
      img.onclick = (e) => { e.stopPropagation(); openLightbox(img.src) }
      bindMediaFallback(img, v.label, () => runCharImage(ch.id, v.key))
      cell.appendChild(img)
    } else {
      cell.appendChild(el('span', 'view-miss', '还没有'))
    }
    cell.appendChild(el('span', 'view-tag', v.label))
    const rb = el('button', 'mini', f ? '重画' : '生成')
    rb.onclick = (e) => { e.stopPropagation(); runCharImage(ch.id, v.key) }
    cell.appendChild(rb)
    strip.appendChild(cell)
  }
  // 展示图：和全身图并排，同一种格子（2026-11-11 用户要求搬到展开页）
  {
    const sf = charViewFile(ch, 'showcase')
    const scell = el('div', 'view-cell')
    if (sf) {
      const simg = el('img', 'thumb thumb-zoom')
      simg.src = api.mediaUrl(absOf(sf))
      simg.title = '展示图 · 点开看大图'
      simg.onclick = (e) => { e.stopPropagation(); openLightbox(simg.src) }
      bindMediaFallback(simg, '展示图', () => runCharShowcase(ch.id))
      scell.appendChild(simg)
    } else {
      scell.appendChild(el('span', 'view-miss', '还没有'))
    }
    scell.appendChild(el('span', 'view-tag', '展示图'))
    const srb = el('button', 'mini', sf ? '重画' : '生成')
    srb.onclick = (e) => { e.stopPropagation(); runCharShowcase(ch.id) }
    scell.appendChild(srb)
    strip.appendChild(scell)
  }
  box.appendChild(strip)
  const upRow = el('div', 'row')
  const upBtn = el('button', 'btn ghost', '上传图片')
  upBtn.title = '把自己画的 / 在别处生成的图导进来，当成全身图的新版本；旧图存成旧版本可切回'
  upBtn.onclick = () => runImportCharImage(ch.id)
  upRow.appendChild(upBtn)
  box.appendChild(upRow)

  box.appendChild(field('名字', 'f-ch-name', ch.name))
  box.appendChild(field('身份', 'f-ch-role', ch.role))
  box.appendChild(area('外形（中文，喂给出图）', 'f-ch-look', ch.look))
  box.appendChild(area('英文 tag（出图用）', 'f-ch-lookEn', ch.lookEn))
  // 出图时实际用的那串锚点：角色 ID + 固定外形。跨镜头复用的就是它。
  box.appendChild(area('出图锚点（自动生成，prompt 里引用的就是它）', 'f-ch-prompt', ch.imagePrompt || '', true))

  // 展示图提示词：写「这个人在什么场景里、什么姿势、什么光」的一段画面。
  // 出展示图时当 prompt 用，可手改；留空则出图时现场让文本 AI 写一份。
  // 「详细画像」整块删了：外形（中文，喂给出图）里脸/身材/服装/随身物已经写全，
  // 再列一遍 appearance / outfit / props 只是三份重复，卡片太挤。
  box.appendChild(el('h4', 'form-h', '展示图提示词'))
  box.appendChild(area('展示画面（中文）', 'f-ch-showcaseZh', ch.showcaseZh, false,
    { placeholder: '例如：黄昏的向日葵田里，她坐在秋千上向前荡，金色逆光穿过树叶…' }))
  box.appendChild(area('展示图 prompt（英文 tag）', 'f-ch-showcaseEn', ch.showcaseEn, false,
    { placeholder: 'sitting on a swing, swinging forward, hands gripping the chains, park in golden hour, warm golden backlight…' }))

  // 音色设定（AI 生成的，可手改）。音色跟着这张卡走 —— 同一角色的不同形态
  // 各自一张卡，就各自一套音色（少年期男声 / 成年期女声 不会串）。
  const vp = ch.voiceProfile || {}
  box.appendChild(el('h4', 'form-h', '音色设定'))
  if (ch.form) box.appendChild(el('p', 'muted', `这张卡是「${ch.form}」形态，只在这一镜选中它时生效。`))
  box.appendChild(area('音色描述（喂给能读懂描述的通道）', 'f-ch-voiceBrief', vp.voiceBrief || ''))
  const ttsVoices = state.config.tts.providers[state.config.tts.active]?.voices ?? []
  const voiceRow = el('div', 'form-row')
  voiceRow.appendChild(el('span', 'form-label', '候选音色'))
  const vs = document.createElement('select')
  vs.className = 'f-ch-voice'
  const optEmpty = el('option', null, '（不指定，按性别自动挑）')
  optEmpty.value = ''
  vs.appendChild(optEmpty)
  for (const v of ttsVoices) {
    const o = el('option', null, v.label)
    o.value = v.id
    if (v.id === vp.matchedVoice) o.selected = true
    vs.appendChild(o)
  }
  voiceRow.appendChild(vs)
  box.appendChild(voiceRow)
  box.appendChild(field('语速（如 -8%）', 'f-ch-rate', vp.params?.rate || ''))
  if (vp.reason) box.appendChild(el('p', 'muted', 'AI 的理由：' + vp.reason))

  // 试听：真发一次 TTS 请求，别让人存完再去别处猜效果。
  const tryRow = el('div', 'form-row')
  tryRow.appendChild(el('span', 'form-label', '试听'))
  const tryBtn = el('button', 'btn ghost', '念一句听听')
  tryBtn.onclick = () => previewCharacterVoice(vs.value)
  tryRow.appendChild(tryBtn)
  box.appendChild(tryRow)

  // 声音源：一段 3-8 秒参考录音。克隆类通道（gpt-sovits / cosyvoice2 / indextts2）
  // 配音时直接拿它当 refAudio，不再去全局 refs 里按 <角色名>.wav 找。
  // 没设就回落老行为，老项目不受影响。
  box.appendChild(el('h4', 'form-h', '声音源'))
  const sample = ch.voiceSample
  const sampleRow = el('div', 'form-row')
  sampleRow.appendChild(el('span', 'form-label', '参考录音'))
  const sampleBox = el('div')
  sampleBox.style.cssText = 'display:flex;flex-direction:column;gap:6px;'
  if (sample?.file) {
    sampleBox.appendChild(el('p', 'muted',
      `已有声音源 · ${Number(sample.seconds || 0).toFixed(1)} 秒 · 通道 ${sample.providerId || '?'}`))
    const acts = el('div', 'lines-seg-acts')
    const play = el('button', 'btn ghost', '试听')
    play.onclick = () => playVoiceSample(sample)
    const regen = el('button', 'btn ghost', '重新生成')
    regen.onclick = () => genVoiceSampleFor(ch)
    const del = el('button', 'btn ghost', '删除')
    del.onclick = () => delVoiceSampleFor(ch)
    acts.appendChild(play)
    acts.appendChild(regen)
    acts.appendChild(del)
    sampleBox.appendChild(acts)
  } else {
    sampleBox.appendChild(el('p', 'muted',
      '还没有。点「生成声音源」：MOSS 会问你一句音色描述按描述造，MiniMax 会生成专属音色，其他通道直接念一段参考台词。产物会存在这张卡上；克隆类通道配音时直接克隆它，没设就回落到全局 refs/<角色名>.wav。'))
    const gen = el('button', 'btn ghost', '生成声音源')
    gen.style.alignSelf = 'flex-start'
    gen.onclick = () => genVoiceSampleFor(ch)
    sampleBox.appendChild(gen)
  }
  sampleRow.appendChild(sampleBox)
  box.appendChild(sampleRow)
  body.appendChild(box)
}

/**
 * 画一张角色视图。
 *
 * 每次先问一句「这次有没有额外要求」（换衣服、加道具…）。
 * 为什么不自动跳过：换装是常用的临时调整，每次都去改角色设定再改回来太麻烦；
 * 不填就直接按角色设定出图，所以多问这一句不添负担。
 */
/**
 * 让 AI 通读整本小说，抽出原著里真实写到的角色并建卡。
 *
 * 和「从大纲生成角色」的区别：大纲角色是模型看摘要后概括的，
 * 会漏掉只在少数章节出现的人；这个是真读正文，贴原著。
 * 分批跑（每批约 2 章），跑一本 100 章的书大概几分钟。
 */
async function runExtractCharacters() {
  if (!state.project) return
  const has = (state.project.characters ?? []).length
  const ok = await askConfirm({
    title: has ? '重新抽一遍角色？' : '让 AI 通读正文抽角色？',
    desc: has
      ? `现有 ${has} 个角色。这次会**重新抽一遍并替换角色列表**（同名角色的视图和音色会保留）。`
        + '\n\n整本读完会抽出上百个，包括只出现一次的路人；路人会自动筛掉，但配角可能仍然偏多。'
        + '\n\n要跑一会儿，别关窗口。'
      : '会分批通读整本正文，抽出原著里真实写到的角色。\n\n跑一本 100 章的书大概几分钟，别关窗口。',
    okText: has ? '重新抽' : '开始抽',
  })
  if (!ok) return

  const r = await doExtractCharacters()
  if (!r.ok && r.code !== 'QUOTA_EXHAUSTED') toast(r.error, 'error')
}

/**
 * 真正跑「读正文抽角色」的那一段（不含确认弹窗）。
 *
 * 单独拆出来是为了让「暂停后点继续」能直接复用 —— 续跑不需要任何额外参数：
 * 核心层按内容指纹缓存了每一段的模型输出，重跑时读过的段直接从缓存回放、
 * 不再花一次钱。所以「换模型 + 继续」= 用同样的参数再调一次。
 */
async function doExtractCharacters() {
  const r = await withProgress('characters', '读正文抽角色', '正在通读正文…',
    () => api.extractCharacters(state.project.id, { replace: true, roles: ['主角', '配角', '反派'] }))
  if (!r.ok) return r
  await refreshProject()
  const n = r.data.length
  const withLook = r.data.filter((c) => c.hasLook).length
  toast(`抽到 ${n} 个角色，其中 ${withLook} 个有外形描写`, 'info')
  return r
}

/**
 * 启动时（以及切项目时）看一眼：这个项目有没有「上次没额度停在半路」的任务。
 * 有就摆一条暂停条出来，用户换好模型点继续就能接着跑。
 *
 * 两类断点都认：核心层的 extract / extract-cluster / shots（原本就有），
 * 以及 2026-11-12 新增的渲染层批量断点（image / video / audio /
 * voiceSample / characters）—— 后者把剩余项写进 .tasks/<kind>.json，
 * 重启后按 resume.type 还原「只补剩下的」，不用从头再来。
 */
async function checkPausedTasks() {
  const id = state.project?.id
  if (!id || state.task) return
  try {
    const r = await api.taskState(id)
    if (!r.ok || !Array.isArray(r.data) || !r.data.length) return
    const note = (st) => `上次跑到 ${Number(st.index) || 0}${Number(st.total) ? `/${Number(st.total)}` : ''} 就停了（${st.reason || '没额度了'}）。`
      + '已经做好的都存着，换好模型点「继续」只补剩下的。'
    // 核心层三类断点优先，保持原来的还原方式
    const core = r.data.find((x) => x.kind === 'extract' || x.kind === 'extract-cluster' || x.kind === 'shots')
    if (core) {
      const done = Array.isArray(core.done) ? core.done.length : 0
      const total = Number(core.total) || 0
      const isShots = core.kind === 'shots'
      beginTask(isShots ? 'shots' : 'characters', { total, title: core.title || (isShots ? '拆分镜（上次没跑完）' : '读正文抽角色（上次没跑完）') })
      updateTask({ index: done })
      pauseTask(note({ ...core, index: done, total }), () => (isShots ? doShotsResume(core.chapterId) : doExtractCharacters()))
      return
    }
    // 渲染层批量断点：按落盘的续跑指令还原，只补剩下的
    const st = r.data.find((x) => RENDER_BATCH_KINDS.includes(x.kind) && checkpointResume(x))
    if (!st) return
    const rs = checkpointResume(st)
    const done = Number(st.index) || 0
    const total = Number(st.total) || 0
    beginTask(st.kind, { total, title: st.title || '上次没跑完' })
    updateTask({ index: done })
    const run = () => {
      switch (rs.type) {
        case 'images': return runImages(rs.ids, { refViews: rs.data?.refViews ?? {} })
        case 'videos': return runVideos(rs.ids)
        case 'audios': return runAudios(rs.ids)
        case 'voiceSample': return runVoiceSamples(rs.ids, rs.data?.pid)
        case 'showcases': return runShowcases(rs.ids)
        case 'defaultFull': return runDefaultFullImages(rs.ids)
        case 'formFull': return runFormFullImages(rs.ids, rs.data?.refByChar)
        default: return Promise.resolve()
      }
    }
    pauseTask(note(st), run, rs)
  } catch { /* 读不到断点不影响正常用 */ }
}

async function runCharImage(characterId, view = 'full') {
  if (!state.project) return
  const ch = (state.project.characters ?? []).find((c) => c.id === characterId)
  const name = ch ? (ch.form ? `${ch.name}·${ch.form}` : ch.name) : characterId
  const viewLabel = (CHAR_VIEWS.find((v) => v.key === view) || {}).label || view

  const note = await askText({
    title: `画「${name}」的${viewLabel}`,
    desc: '这次有没有额外要求？比如换件衣服、加个道具、改发型。留空就用角色设定直接出图。',
    placeholder: '例如：换一件白裙子；手里加一把伞',
  })
  if (note === null) return  // 取消

  const r = await withProgress('characters', '画角色视图', '正在画视图…',
    () => api.charImage(state.project.id, characterId, { view, note: note.trim(), noFormRef: true }))
  if (!r.ok) return toast(r.error, 'error')
  await refreshProject()
  toast(note.trim() ? '视图出好了（用了你这次的要求）' : '视图出好了')
  // 关键：中栏那个视图墙要重画一遍。
  // 图生成后旧文件被归档挪走、新文件换了名字，<img> 还指着旧路径 ——
  // 不重绘就会一直显示坏的图（而文件其实已经好了）。
  if (paneState?.type === 'character' && paneState.characterId === characterId) {
    openCharacterModal(characterId)
  }
}

/**
 * 「生成展示图」：同一张角色卡，出一张带场景光影的写真（2026-11-10 用户批准）。
 * 立绘（full）不动，展示图另存 views.showcase —— 它不是参考图，只是用来看效果的。
 */
async function runCharShowcase(characterId) {
  if (!state.project) return
  const ch = (state.project.characters ?? []).find((c) => c.id === characterId)
  const name = ch ? (ch.form ? `${ch.name}·${ch.form}` : ch.name) : characterId
  const has = Boolean(charViewFile(ch, 'showcase'))

  // ① 先问：要不要拿全身图当参考（2026-11-12 用户要求「自由选择」）。
  //
  // 为什么这是个需要用户当场决定的选项，而不是固定值：两种画法各有代价 ——
  //   参考全身图  → 脸和画风能对上（解决"同一个人两个画风"），
  //                 但多数通道会因此进"编辑模式"，构图/姿势容易被立绘锁死，
  //                 正向里写的 sitting on a swing 可能出成站着。
  //   纯文字      → 构图姿势完全听描述，但脸和画风可能跟立绘不是一个人。
  // 所以让用户按这张卡想要什么来选；选过的记在这个角色上，下次默认沿用。
  const fullFile = charViewFile(ch, 'full')
  let useRef = Boolean(ch.showcaseUseRef)
  if (fullFile) {
    const pick = await askSelect({
      title: `画「${name}」的展示图 · 要不要参考全身图？`,
      desc: '纯文字：构图姿势听描述，明暗层次最好，画风最接近写真（推荐）。'
        + '参考全身图：MOSS 会进"照这张改"的编辑模式，姿势容易被立绘锁死，'
        + '整张图还会被提亮一档（实测暗部从 103 抬到 150），看着发白。这张卡记着你上次的选择。',
      options: [
        { value: 'free', label: '纯文字（推荐：姿势自由、明暗正常）' },
        { value: 'ref', label: '参考全身图（构图受限、会偏白）' },
      ],
      value: useRef ? 'ref' : 'free',
      okText: '下一步',
    })
    if (pick === null) return  // 取消
    useRef = pick === 'ref'
    // 记住选择：同一个角色的下一张默认沿用，不用每次重选
    ch.showcaseUseRef = useRef
  }

  const note = await askText({
    title: `画「${name}」的展示图`,
    desc: has
      ? '这次想要什么画面？留空就重新写一段（原来的展示描述会被换掉）。'
      : '会先让文本 AI 写一段「她在干什么、在哪、光从哪来」，再照它出图。有想法的可以直接写。',
    placeholder: '例如：傍晚的便利店门口，手里拎着塑料袋；或者留空让 AI 自己想',
  })
  if (note === null) return  // 取消

  const r = await withProgress('characters', '画角色展示图', '正在写展示画面…',
    () => api.charShowcase(state.project.id, characterId, { note: note.trim(), force: Boolean(has), useRef }))
  if (!r.ok) return toast(r.error, 'error')
  await refreshProject()
  toast('展示图出好了')
  if (paneState?.type === 'character' && paneState.characterId === characterId) {
    openCharacterModal(characterId)
  }
}

/** 批量出展示图：按选中顺序一个一个来（本地 MOSS 一张 2-3 分钟，并发会抢显存）。 */
/** 角色批量续跑：从 ids 里挑还没出指定视图的角色（按当前项目状态）。 */
function pendingCharIds(ids, viewKey) {
  const want = new Set((Array.isArray(ids) ? ids : []).map(String))
  return (state.project?.characters ?? [])
    .filter((c) => want.has(String(c.id)) && (!viewKey || !charViewFile(c, viewKey)))
    .map((c) => c.id)
}

/** 续跑发现「剩下的都已经做完了」：把落盘断点也清掉，别再摆假暂停条。 */
function clearRenderCheckpoint(kind) {
  try { if (state.project?.id && RENDER_BATCH_KINDS.includes(kind)) api.clearTask?.(state.project.id, kind) } catch {}
}

async function runShowcases(resumeIds) {
  if (!state.project) return
  const resuming = Array.isArray(resumeIds) && resumeIds.length > 0
  // 续跑只补还没出展示图的角色，已出好的留着不重画。
  const ids = resuming ? pendingCharIds(resumeIds, 'showcase') : selCharIds()
  if (!ids.length) {
    if (resuming) clearRenderCheckpoint('characters')
    return toast(resuming ? '剩下的都已经出好展示图了' : '先勾几个角色', 'error')
  }
  // 批量出一批图之前问一次（不是每个角色问一遍）：这批要不要拿各自的全身图当参考。
  //
  // 批量和单张的取舍不一样：一批几十张时，"脸和画风统一"通常比"每张构图都不一样"更重要，
  // 所以这里默认推荐参考；但姿势会受立绘限制，用户也可以选纯文字。
  const pick = await askSelect({
    title: `画 ${ids.length} 张展示图 · 要不要参考各自的全身图？`,
    desc: '参考：脸和画风能跟全身图对上，但姿势/构图容易被立绘锁住。'
      + '纯文字：构图姿势自由，但脸可能不太像。'
      + '\n\n（想给单个角色单独设，去它的卡上点「生成展示图」，那个会单独问。）',
    options: [
      { value: 'ref', label: '参考各自的全身图（推荐 · 画风更统一）' },
      { value: 'free', label: '纯文字（姿势自由）' },
    ],
    value: 'ref',
    okText: '开始生成',
  })
  if (pick === null) return  // 取消：还没开始生成，什么都不用收尾
  const useRef = pick === 'ref'

  const r = await withProgress('characters', '画角色展示图', '正在按顺序生成…',
    () => api.charShowcases(state.project.id, ids, { useRef }), null,
    { type: 'showcases', ids, data: null, fn: () => runShowcases(ids) })
  if (!r.ok) return toast(r.error, 'error')
  const list = Array.isArray(r.data) ? r.data : []
  const bad = list.filter((x) => !x.ok)
  await refreshProject()
  if (!list.length) return toast('一张都没出成', 'error')
  if (!bad.length) return toast(`展示图出好了 ${list.length} 张`)
  toast(`出了 ${list.length - bad.length} 张，${bad.length} 张没成：${bad[0].error}`, 'error')
}

/** 只写展示图提示词（不出图）：选中角色 6 个一批并发，写完刷新卡片。 */
async function runShowcasePrompts() {
  if (!state.project) return
  const ids = selCharIds()
  if (!ids.length) return toast('先勾几个角色', 'error')
  const r = await withProgress('characters', '写展示图提示词', '正在写…',
    () => api.showcasePrompts(state.project.id, ids, { force: true }))
  if (!r.ok) return toast(r.error, 'error')
  const d = r.data || {}
  const okN = (d.ok || []).length
  const badN = (d.failed || []).length
  await refreshProject()
  if (d.quotaExhausted) return toast(`写好了 ${okN} 张就停了：文本额度用完了，已写好的都存着`, 'error')
  if (badN) return toast(`写好 ${okN} 张，${badN} 张没成：${(d.failed[0] || {}).error || ''}`, 'error')
  if (!okN) return toast('没有需要写的（都已有提示词）')
  toast(`写好 ${okN} 张展示图提示词（存在角色卡里，可手改）`)
}

/** 把「已经有展示图」的卡从选中里摘掉，只留还没出的（批量补图时用）。 */
function dropShowcasedFromSelection() {
  if (!state.project) return
  const keep = new Set()
  let dropped = 0
  for (const id of selCharIds()) {
    const c = (state.project.characters ?? []).find((x) => x.id === id)
    if (!c) continue
    if (charViewFile(c, 'showcase')) dropped++
    else keep.add(id)
  }
  state.selChar = keep
  renderSelection()
  if (!dropped) toast('选中的都还没有展示图')
  else toast(`取消了 ${dropped} 个已有展示图的，还剩 ${keep.size} 个`)
}

/**
 * 「生成全身图」：只画选中角色里默认形态的初始图（full）。
 *
 * @param {string[]} [resumeIds] 续跑用
 * @param {'showcase'|'free'} [savedRefPick] 续跑时沿用上次的参考图选择
 */
async function runDefaultFullImages(resumeIds, savedRefPick) {
  if (!state.project) return
  const resuming = Array.isArray(resumeIds) && resumeIds.length > 0
  const ids = resuming ? pendingCharIds(resumeIds, 'full') : selCharIds()
  if (!ids.length) { if (resuming) clearRenderCheckpoint('characters'); return }
  // 出图前问一次：这批全身图拿什么当参考。
  // 默认「参考展示图」——展示图是用户挑过、修过的脸，全身图跟着它走最稳。
  // 纯文字那条留着：喂参考图会进 MOSS 编辑模式，整张会提亮一档。
  let refPick = savedRefPick
  if (refPick !== 'showcase' && refPick !== 'free') {
    refPick = await askSelect({
      title: `画 ${ids.length} 张全身图 · 用什么当参考？`,
      desc: '参考展示图：脸和画风都跟着你挑好的展示图走（推荐）。'
        + '\n\n纯文字：不喂参考图，画面更干净、不会整张提亮，但脸可能没那么像。'
        + '\n\n同一个角色勾了其它形态也没关系，那些会自动跳过，留给「生成多形态角色全身图」。',
      options: [
        { value: 'showcase', label: '参考各自的展示图（推荐 · 脸和画风都跟着走）' },
        { value: 'free', label: '纯文字（不参考，画面更干净）' },
      ],
      value: 'showcase',
      okText: '开始生成',
    })
    if (refPick === null) return  // 取消：还没开始生成，什么都不用收尾
  }
  const refShowcase = refPick === 'showcase'
  const r = await withProgress('characters', '生成默认形态全身图', '正在画全身图…',
    () => api.charDefaultFull(state.project.id, ids, { refShowcase }), null,
    { type: 'defaultFull', ids, data: { refShowcase }, fn: () => runDefaultFullImages(ids, refPick) })
  if (!r.ok) return toast(r.error, 'error')
  const data = r.data ?? []
  const bad = data.filter((x) => !x.ok)
  await refreshProject()
  toast(bad.length
    ? `画了 ${data.length - bad.length} 张，失败 ${bad.length} 张：${bad[0].error}`
    : `画了 ${data.length} 张默认形态全身图`)
}

/**
 * 「生成多形态角色全身图」：只画非默认形态。
 * 每张参考谁，由用户在弹窗里逐角色选 —— 候选第一项是「这张卡自己的展示图」
 * （2026-11-13 起的默认），其次同名默认形态，最后还有「不参考图」。
 */
async function runFormFullImages(resumeIds, savedRefByChar) {
  if (!state.project) return
  const resuming = Array.isArray(resumeIds) && resumeIds.length > 0
  const ids = resuming ? pendingCharIds(resumeIds, null) : selCharIds()
  if (!ids.length) { if (resuming) clearRenderCheckpoint('characters'); return }
  let picked = savedRefByChar
  if (!picked) {
    const g = await api.formRefGroups(state.project.id, ids).catch((e) => ({ ok: false, error: e.message }))
    if (!g?.ok) return toast(g?.error || '读形态列表没成', 'error')
    const groups = Array.isArray(g.data) ? g.data : []
    if (!groups.length) return toast('选中的都是默认形态，那个用上面「生成全身图」画', 'error')
    picked = await askFormRefPick(groups)
    if (!picked) return
  }
  const r = await withProgress('characters', '生成多形态角色全身图', '正在画其它形态的全身图…',
    () => api.charFormFull(state.project.id, ids, { refByChar: picked }), null,
    { type: 'formFull', ids, data: { refByChar: picked }, fn: () => runFormFullImages(ids, picked) })
  if (!r.ok) return toast(r.error, 'error')
  const data = r.data ?? []
  const bad = data.filter((x) => !x.ok)
  await refreshProject()
  // 「默认形态还没画」是最常见的跳过原因，得把原因露出来，别让人以为按钮没反应
  toast(bad.length
    ? `画了 ${data.length - bad.length} 张，跳过 ${bad.length} 张：${bad[0].error}`
    : `画了 ${data.length} 张其它形态全身图`)
}

/** 「上传图片」：把用户自己画的 / 别处生成的图导成角色卡全身图的新版本。 */
async function runImportCharImage(characterId) {
  if (!state.project) return
  const picked = await api.pickImage().catch((e) => ({ ok: false, error: e.message }))
  if (!picked?.ok) return toast(picked?.error || '选图没成', 'error')
  if (picked.data?.canceled) return
  const filePath = picked.data?.filePath
  if (!filePath) return toast('没拿到图片路径', 'error')
  const r = await withProgress('characters', '上传图片', '正在导入图片…',
    () => api.importCharacterImage(state.project.id, characterId, filePath))
  if (!r.ok) return toast(r.error, 'error')
  await refreshProject()
  toast('图片导好了，已经顶上当前全身图；旧图存成旧版本，随时能切回')
  // 展开页里 <img> 还指着旧路径，重绘一次，否则显示坏图
  if (paneState?.type === 'character' && paneState.characterId === characterId) {
    openCharacterModal(characterId)
  }
}

// ---------------------------------------------------------------- 音色卡

/**
 * 一个角色一张卡。卡上同时存「声音描述文字」和「当前通道映射到的音色 id」——
 * 豆包这类只吃描述，硅基/edge 只吃 id，换通道不用重做。
 */
/**
 * 字幕卡：一镜一张，卡里列这一镜的所有字幕条。
 *
 * 为什么不做成「一条字幕一张卡」：31 镜可能有上百条，翻起来会累死。
 * 字幕是「这一镜的附属信息」，跟着镜走才对。
 */
function subtitleCardCard(shot) {
  const card = el('article', 'card')
  card.dataset.id = shot.id

  const cues = shot.subtitleCard?.cues ?? []
  const head = el('header', 'card-top')
  head.appendChild(el('span', 'card-no', shot.id))
  head.appendChild(el('span', 'card-name', shot.name || ''))
  head.appendChild(el('span', 'card-ver', `${Number(shot.duration) || 0}s`))
  card.appendChild(head)

  const body = el('div', 'card-body')
  const meta = el('div', 'meta-line')
  const srcLabel = { asr: '转录', lines: '台词卡', subtitle: '剧本字幕', manual: '手改', keep: '沿用' }[shot.subtitleCard?.source] || '未生成'
  meta.textContent = `${cues.length} 条 · 来源：${srcLabel}`
  body.appendChild(meta)

  if (!cues.length) {
    body.appendChild(el('p', 'muted', '这一镜没有字幕（没人说话，或者还没生成）'))
  } else {
    const list = el('div', 'cue-list')
    for (const [i, c] of cues.entries()) {
      const row = el('div', 'cue-row')
      row.appendChild(el('span', 'cue-time', `${Number(c.start).toFixed(2)}–${Number(c.end).toFixed(2)}`))
      row.appendChild(el('span', 'cue-text', String(c.text || '')))
      if (c.source === 'asr') row.appendChild(el('span', 'cue-badge', '转录'))
      list.appendChild(row)
    }
    body.appendChild(list)
  }
  card.appendChild(body)

  const foot = el('footer', 'card-foot')
  foot.appendChild(el('span', 'foot-spacer'))

  // 展开 = 进中栏编辑区（和角色卡、大纲卡同一套交互），能改字、改时间、增删条
  const edit = el('button', 'mini', '展开')
  edit.onclick = (e) => { e.stopPropagation(); openSubtitlePane(shot.id) }
  foot.appendChild(edit)

  const gen = el('button', 'mini', cues.length ? '重做' : '生成')
  gen.onclick = async (e) => {
    e.stopPropagation()
    const r = await api.subtitleRegen(state.project.id, shot.id)
    if (!r.ok) return toast(r.error, 'error')
    if (r.data.skipped) toast(`${shot.id} 没人说话，字幕留空`, 'info')
    else toast(`${shot.id} 字幕 ${r.data.cues.length} 条已存到 ${r.data.srt}`, 'info')
    if (r.data.warnings?.length) toast(r.data.warnings[0], 'warn')
    await refreshProject()
  }
  foot.appendChild(gen)

  if (shot.subtitleSrt) {
    const open = el('button', 'mini', '看 .srt')
    open.title = `磁盘位置：${shot.subtitleSrt}`
    open.onclick = (e) => { e.stopPropagation(); showSrtPane(shot.id) }
    foot.appendChild(open)
  }
  card.appendChild(foot)
  return card
}

/**
 * 字幕卡展开后的中栏编辑区：一镜的所有字幕条，可改字、改起止、增删。
 *
 * 和「看 .srt」的区别：那个是只读原文，这个是真编辑 —— 改完立刻回写
 * project.json 并重新生成 subtitles/<镜号>.srt，不用再点保存。
 */
async function openSubtitlePane(shotId) {
  const shot = (state.project?.shots ?? []).find((s) => s.id === shotId)
  if (!shot) return toast('找不到这一镜', 'error')
  enterPane({ type: 'subtitle', shotId }, `${shotId} · 字幕卡`, { save: false })

  const draw = () => {
    const body = paneBody()
    body.innerHTML = ''

    const head = el('div', 'edit-plan-head')
    head.appendChild(el('p', 'edit-plan-sum',
      `${(shot.subtitleCard?.cues ?? []).length} 条 · 这一镜 ${Number(shot.duration) || 0}s · 来源：${
        { asr: '转录', lines: '台词卡', subtitle: '剧本字幕', manual: '手改' }[shot.subtitleCard?.source] || '未生成'}`))
    if (shot.subtitleSrt) head.appendChild(el('p', 'muted', `磁盘：${shot.subtitleSrt}`))
    body.appendChild(head)

    const cues = shot.subtitleCard?.cues ?? []
    const list = el('div', 'cue-edit-list')
    if (!cues.length) {
      list.appendChild(el('p', 'muted', '这一镜还没有字幕条。点下面「加一条」，或者先点「按台词重算」。'))
    }

    for (const [i, c] of cues.entries()) {
      const row = el('div', 'cue-edit-row')

      const timeRow = el('div', 'cue-edit-time')
      const sIn = el('input', 'cue-input-num')
      sIn.type = 'number'; sIn.step = '0.01'; sIn.min = '0'; sIn.value = Number(c.start).toFixed(2)
      const eIn = el('input', 'cue-input-num')
      eIn.type = 'number'; eIn.step = '0.01'; eIn.min = '0'; eIn.value = Number(c.end).toFixed(2)
      timeRow.appendChild(el('span', 'cue-edit-label', '起'))
      timeRow.appendChild(sIn)
      timeRow.appendChild(el('span', 'cue-edit-label', '止'))
      timeRow.appendChild(eIn)

      const save = el('button', 'mini', '改时间')
      save.onclick = async () => {
        const r = await api.subtitlePatchCue(state.project.id, shotId, i, {
          start: Number(sIn.value), end: Number(eIn.value),
        })
        if (!r.ok) return toast(r.error, 'error')
        Object.assign(shot.subtitleCard, { cues: r.data.cues })
        toast('时间改好了', 'info')
        draw()
      }
      const del = el('button', 'mini', '删')
      del.onclick = async () => {
        const r = await api.subtitleDeleteCue(state.project.id, shotId, i)
        if (!r.ok) return toast(r.error, 'error')
        Object.assign(shot.subtitleCard, { cues: r.data.cues })
        toast('删掉了', 'info')
        await refreshProject(); draw()
      }
      timeRow.appendChild(save)
      timeRow.appendChild(del)
      row.appendChild(timeRow)

      const tIn = el('input', 'cue-input-text')
      tIn.value = String(c.text || '')
      tIn.placeholder = '这条字幕的文字'
      tIn.onchange = async () => {
        const r = await api.subtitlePatchCue(state.project.id, shotId, i, { text: tIn.value })
        if (!r.ok) return toast(r.error, 'error')
        Object.assign(shot.subtitleCard, { cues: r.data.cues })
        toast('文字改好了', 'info')
      }
      row.appendChild(tIn)
      list.appendChild(row)
    }
    body.appendChild(list)

    const acts = el('div', 'row')
    const add = el('button', 'btn ghost', '加一条')
    add.onclick = async () => {
      const cues2 = shot.subtitleCard?.cues ?? []
      const last = cues2.at(-1)
      const r = await api.subtitleAddCue(state.project.id, shotId, {
        start: last?.end ?? 0,
        end: Math.min(Number(shot.duration) || 5, (last?.end ?? 0) + 2),
        text: '',
      })
      if (!r.ok) return toast(r.error, 'error')
      Object.assign(shot.subtitleCard, { cues: r.data.cues })
      draw()
    }
    const regen = el('button', 'btn ghost', '按台词重算（会覆盖手改）')
    regen.onclick = async () => {
      const r = await api.subtitleRegen(state.project.id, shotId)
      if (!r.ok) return toast(r.error, 'error')
      Object.assign(shot.subtitleCard, { cues: r.data.cues, source: r.data.source })
      toast(r.data.skipped ? '这一镜没人说话，字幕清空了' : `重算完成：${r.data.cues.length} 条`, 'info')
      await refreshProject(); draw()
    }
    acts.appendChild(add)
    acts.appendChild(regen)
    body.appendChild(acts)

    const foot = $('#pane-card').querySelector('.pane-card-actions')
    foot.innerHTML = ''
    const srt = el('button', 'btn ghost', '看 .srt')
    srt.onclick = () => showSrtPane(shotId)
    const back = el('button', 'btn primary', '返回卡片')
    back.onclick = async () => { exitPane(); await refreshProject() }
    foot.appendChild(srt)
    foot.appendChild(back)
  }
  draw()
}

/** 展示这一镜在磁盘上的 .srt 原文（只读，方便复制到剪映）。 */
async function showSrtPane(shotId) {
  const r = await api.subtitleRead(state.project.id, shotId)
  if (!r.ok) return toast(r.error, 'error')
  enterPane({ type: 'srt', shotId }, `${shotId} · 字幕文件`, { save: false })
  const body = paneBody()
  body.innerHTML = ''
  body.appendChild(el('p', 'meta-line', `位置：projects/<项目>/${r.data.rel}${r.data.exists ? '' : '（文件还不存在）'}`))
  const ta = el('textarea', 'srt-view')
  ta.value = r.data.srt || ''
  ta.readOnly = true
  ta.style.width = '100%'
  ta.style.minHeight = '300px'
  body.appendChild(ta)
  const foot = $('#pane-card').querySelector('.pane-card-actions')
  foot.innerHTML = ''
  const copy = el('button', 'btn ghost', '复制到剪贴板')
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(ta.value); toast('已复制', 'info') } catch { toast('复制失败', 'warn') }
  }
  const dir = el('button', 'btn ghost', '打开字幕目录')
  dir.onclick = async () => {
    const r = await api.getPaths()
    if (!r.ok) return toast(r.error, 'error')
    // 渲染进程不引 node:path，路径直接拼 —— shell.openPath 认这两种分隔符
    const base = String(r.data.projectsRoot).replace(/[\\/]+$/, '')
    await api.openPath(`${base}\\${state.project.id}\\subtitles`)
  }
  const back = el('button', 'btn primary', '返回')
  back.onclick = () => exitPane()
  foot.appendChild(copy)
  foot.appendChild(dir)
  foot.appendChild(back)
}

/**
 * 剪辑建议卡：每跑一次通道产出一张，排在最前的是最新一次。
 * 卡上直接给每镜的结论，点开能看完整理由。
 */
/** 一条剪映草稿的卡片：双击就能在剪映里打开。 */
function draftCard(f) {
  const chName = (state.project?.chapters ?? []).find((c) => c.id === f.chapterId)?.name || f.chapterId || '草稿'
  const secs = Math.round(Number(f.seconds) || 0)
  const dur = `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`
  const card = el('div', 'shot-card film-card')

  const cover = el('div', 'film-cover-wrap')
  cover.appendChild(el('div', 'film-cover draft-cover', '剪映草稿'))
  cover.appendChild(el('span', 'film-dur', dur))
  cover.appendChild(el('span', 'film-badge', '可编辑'))
  card.appendChild(cover)

  const head = el('div', 'shot-head')
  head.appendChild(el('span', 'shot-id', f.chapterId || ''))
  head.appendChild(el('span', 'shot-name', f.name || chName))
  card.appendChild(head)

  const at = String(f.at || '').replace('T', ' ').slice(0, 16)
  const tr = f.tracks || {}
  card.appendChild(el('p', 'muted film-meta',
    `${dur} · ${Number(f.shots) || 0} 镜 · 视频${tr.video || 0}/配音${tr.voice || 0}/字幕${tr.text || 0}`))
  if (at) card.appendChild(el('p', 'muted film-meta', at))

  const row = el('div', 'card-actions')
  const open = el('button', 'mini', '打开目录')
  open.type = 'button'
  open.onclick = async () => {
    const r = await api.jianyingOpen(f.dir)
    if (!r?.ok) toast(r?.error || '没打开')
  }
  row.appendChild(open)

  // 概览：读磁盘上这份草稿的真实状态（在剪映里改过之后再看，看到的是改过之后的样子）
  const desc = el('button', 'mini', '概览')
  desc.type = 'button'
  desc.onclick = async () => {
    desc.disabled = true
    const r = await api.jianyingDescribe(f.dir)
    desc.disabled = false
    if (!r?.ok) return toast(r?.error || '读不出来', 'error')
    const d = r.data
    const trackLines = (d.tracks || []).map((t) => `${t.label} ${t.clips} 段`).join(' · ')
    const missLines = (d.missingFiles || []).map((m) => '· ' + m.name)
    const text = [
      `${d.name}`,
      `${Number(d.seconds).toFixed(1)} 秒 · ${d.size.width}×${d.size.height} · ${d.fps}fps`,
      trackLines,
      `素材 ${d.files} 个文件`,
      d.missingFiles?.length
        ? `\n有 ${d.missingFiles.length} 个素材找不到文件（剪映里会显示红框）：\n${missLines.slice(0, 8).join('\n')}${d.missingFiles.length > 8 ? `\n…还有 ${d.missingFiles.length - 8} 个` : ''}`
        : '\n素材都在。',
    ].join('\n')
    await askConfirm({ title: '这份草稿现在是这样', desc: text, okText: '知道了', cancelText: '' })
  }
  row.appendChild(desc)

  // 重链接：素材路径失效（挪过盘、重出过镜头、从别的机器拷来）时接回去
  const relink = el('button', 'mini', '修素材路径')
  relink.type = 'button'
  relink.onclick = async () => {
    relink.disabled = true
    try {
      const dry = await api.jianyingRelink(state.project?.id, f.dir, { dryRun: true })
      if (!dry?.ok) return toast(dry?.error || '查不出来', 'error')
      const d = dry.data
      if (!d.changed && !d.missing.length && !d.ambiguous.length) {
        return toast('素材路径都是好的，不用修')
      }
      const lines = []
      if (d.changed) lines.push(`能接回 ${d.changed} 个：\n${d.rows.slice(0, 6).map((r) => '· ' + r.name).join('\n')}${d.changed > 6 ? `\n…还有 ${d.changed - 6} 个` : ''}`)
      if (d.ambiguous.length) lines.push(`有 ${d.ambiguous.length} 个重名没法判断，得手工指定：\n${d.ambiguous.slice(0, 4).map((r) => '· ' + r.name).join('\n')}`)
      if (d.missing.length) lines.push(`有 ${d.missing.length} 个在项目里找不到：\n${d.missing.slice(0, 4).map((r) => '· ' + r.name).join('\n')}`)
      if (!d.changed) return askConfirm({ title: '没法自动修', desc: lines.join('\n\n'), okText: '知道了', cancelText: '' })

      const yes = await askConfirm({
        title: `把 ${d.changed} 个素材路径接回去？`,
        desc: lines.join('\n\n') + '\n\n只改路径，时间线不动。',
        okText: '接回去',
      })
      if (!yes) return
      const done = await api.jianyingRelink(state.project?.id, f.dir, { dryRun: false })
      if (!done?.ok) return toast(done?.error || '没修成', 'error')
      toast(`接回 ${done.data.changed} 个素材`)
    } finally {
      relink.disabled = false
    }
  }
  row.appendChild(relink)

  // 读回：把剪映里改过的时长/转场/删镜读成 EDL，说清「改了什么」
  const readBack = el('button', 'mini', '读回修改')
  readBack.type = 'button'
  readBack.onclick = async () => {
    const ch = f.chapterId
    if (!ch) return toast('这份草稿没记章号', 'warn')
    readBack.disabled = true
    try {
      const r = await api.jianyingRead(state.project?.id, ch, f.dir, { save: false })
      if (!r?.ok) return toast(r?.error || '读不出来', 'error')
      const d = r.data
      const diffs = d.diff || []
      if (!diffs.length) {
        return askConfirm({
          title: '剪映里没改动',
          desc: `${d.summary}\n跟项目里的决定书一样，不用同步。`,
          okText: '知道了',
          cancelText: '',
        })
      }
      const lines = diffs.slice(0, 12).map((x) => {
        const fld = { order: '顺序', added: '多出来', removed: '删掉了', keep: '留/掐', in: '入点', out: '出点', speed: '变速', transition: '转场' }[x.field] || x.field
        return `· ${x.shotId} ${fld}：${x.from} → ${x.to}`
      })
      const yes = await askConfirm({
        title: `剪映里改了 ${diffs.length} 处`,
        desc: `${d.summary}\n\n${lines.join('\n')}${diffs.length > 12 ? `\n…还有 ${diffs.length - 12} 处` : ''}\n\n要按剪映里的改法更新项目的决定书吗？`,
        okText: '同步回来',
        cancelText: '先不同步',
      })
      if (!yes) return
      const saved = await api.jianyingRead(state.project?.id, ch, f.dir, { save: true })
      if (!saved?.ok) return toast(saved?.error || '同步失败', 'error')
      toast(saved.data.saved ? '决定书已按剪映里的改法更新' : `没同步：${(saved.data.check?.errs || []).join('；') || '校验没过'}`)
      await refreshProject()
      renderCards()
    } finally {
      readBack.disabled = false
    }
  }
  row.appendChild(readBack)

  const del = el('button', 'mini danger', '删除')
  del.type = 'button'
  del.onclick = async () => {
    const yes = await askConfirm({
      title: '删掉这份草稿？',
      desc: `${f.name || chName} · ${dur}\n会把草稿文件夹整个删掉，删了没法恢复。\n原视频、分镜、配音都不动。`,
      okText: '删掉',
      danger: true,
    })
    if (!yes) return
    del.disabled = true
    // 第二个参数是项目 id：只删目录的话 project.json 里那条 jianyingDrafts 记录还在，
    // 刷新后卡片又画回来 —— 表现就是「点了删除、提示说删了、卡片还在」。
    const r = await api.jianyingRemove(f.dir, state.project?.id)
    if (!r?.ok) { del.disabled = false; toast(r?.error || '没删掉', 'error'); return }
    toast('草稿删了')
    await refreshProject()
    renderCards()
    renderToolbar()
  }
  row.appendChild(del)
  card.appendChild(row)
  return card
}

/** 这一章的所有产出：mp4 成片 + 剪映草稿。
 *  两条路各记各的：历史上直出 mp4 的路记 p.films，jianying:export 记 p.jianyingDrafts。
 *  （2026-12-05 用户要求砍掉 ffmpeg 直出，p.films 里只剩以前出过的那几条老成片，
 *   界面上仍然显示、能删，但不再有新入口往里写。）
 *  按 dir 去重（同一次导出可能两边都有），草稿补上 backend 让 filmCard 分流。 */
function filmsOf(p, chapterId) {
  const list = []
  const seen = new Set()
  for (const f of p?.films ?? []) {
    if (chapterId && f.chapterId !== chapterId) continue
    // p.films 里混着的剪映记录（历史那阵子 renderFilm 自己也往里写一条）一律不画：
    // 草稿归 jianyingDrafts 管，那条记录没有 tracks（会显示「视频0/配音0/字幕0」），
    // 删除按钮走 jianyingRemove 只清 jianyingDrafts，清不掉它 → 表现就是「删了卡片还在」。
    if (f.backend === 'jianying' || (f.dir && !f.file)) continue
    const k = f.dir ? `d:${f.dir}` : `f:${f.file || ''}|${f.at || ''}`
    if (seen.has(k)) continue
    seen.add(k)
    list.push(f)
  }
  for (const d of p?.jianyingDrafts ?? []) {
    if (chapterId && d.chapterId !== chapterId) continue
    const k = d.dir ? `d:${d.dir}` : `j:${d.at || ''}`
    if (seen.has(k)) continue
    seen.add(k)
    list.push({ ...d, backend: 'jianying' })
  }
  list.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))
  return list
}

/** 一条成片的卡片：多久、几镜、什么时候出的。 */
function filmCard(f) {
  if (f.backend === 'jianying' && f.dir) return draftCard(f)
  const all = state.project?.films ?? []
  const idx = all.indexOf(f)
  const sameCh = all.filter((x) => x.chapterId === f.chapterId)
  const verNo = Math.max(1, sameCh.indexOf(f) + 1)
  // 「最新」按时间算，不按数组顺序：成片可以补渲旧章节，时间才是真的先后
  const latest = sameCh.slice().sort((a, b) => String(a.at || '').localeCompare(String(b.at || ''))).at(-1)
  const isLatest = latest === f
  const chName = (state.project?.chapters ?? []).find((c) => c.id === f.chapterId)?.name || f.chapterId || '成片'
  const secs = Math.round(Number(f.seconds) || 0)
  const dur = `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`

  const card = el('div', 'shot-card film-card')

  // 封面：mp4 没有海报字段，用 video 自己停在 0.1s 那一帧当封面（#t=0.1）。
  // 以前六张卡全是「C01 成片 13s · 2 镜」，光看标题分不出是哪一条 —— 有画面就一眼认得。
  const cover = el('div', 'film-cover-wrap')
  const vid = el('video', 'film-cover')
  vid.src = `${api.mediaUrl(absOf(f.file))}#t=0.1`
  vid.preload = 'metadata'
  vid.muted = true
  vid.playsInline = true
  vid.onerror = () => cover.classList.add('cover-missing')
  cover.appendChild(vid)
  const playBtn = el('button', 'film-play', '▶')
  playBtn.type = 'button'
  playBtn.title = '播放这一条成片'
  playBtn.onclick = (e) => {
    e.stopPropagation()
    api.showItem(absOf(f.file))
  }
  cover.appendChild(playBtn)
  cover.appendChild(el('span', 'film-dur', dur))
  if (isLatest) cover.appendChild(el('span', 'film-badge', '最新'))
  card.appendChild(cover)

  const head = el('div', 'shot-head')
  head.appendChild(el('span', 'shot-id', f.chapterId || ''))
  head.appendChild(el('span', 'shot-name', chName))
  if (sameCh.length > 1) head.appendChild(el('span', 'card-ver', `v${verNo}`))
  card.appendChild(head)

  const at = String(f.at || '').replace('T', ' ').slice(0, 16)
  card.appendChild(el('p', 'muted film-meta',
    `${dur} · ${Number(f.shots) || 0} 镜${f.skipped?.length ? ` · 跳过 ${f.skipped.length} 镜` : ''}`))
  if (at) card.appendChild(el('p', 'muted film-meta', at))

  const row = el('div', 'card-actions')
  const play = el('button', 'mini', '播放')
  play.type = 'button'
  play.onclick = () => api.showItem(absOf(f.file))
  row.appendChild(play)

  const dl = el('button', 'mini', '下载')
  dl.type = 'button'
  dl.onclick = async () => {
    dl.disabled = true
    try {
      const r = await api.download(state.project.id, f.file, `${f.chapterId || '成片'}-v${verNo}.mp4`)
      if (r?.data?.canceled) return
      if (r?.ok) toast(`已存到 ${r.data.path}`)
      else toast(r?.error || '没存下来')
    } finally {
      dl.disabled = false
    }
  }
  row.appendChild(dl)

  // 删除：连磁盘上的 mp4 一起删。一次渲染就是几十兆，堆着没人清。
  const del = el('button', 'mini danger', '删除')
  del.type = 'button'
  del.onclick = async () => {
    const yes = await askConfirm({
      title: '删掉这条成片？',
      desc: `${chName} · v${verNo} · ${dur}\n会连磁盘上的 mp4 一起删掉，删了没法恢复。\n分镜、图片、视频、配音都不动。`,
      okText: '删掉',
      danger: true,
    })
    if (!yes) return
    del.disabled = true
    const r = await api.filmDelete(state.project.id, idx)
    if (!r?.ok) { del.disabled = false; toast(r?.error || '没删掉'); return }
    toast('这条成片删了')
    await refreshProject()
    renderCards()
  }
  row.appendChild(del)
  card.appendChild(row)
  return card
}

/**
 * 把一张「剪辑建议」翻成剪辑决定书（EDL）。
 *
 * 为什么要有这一步（这是抄 OpenMontage 的「阶段闸门」）：
 *   原来 AI 排剪出来的建议**只是卡片** —— 出了就摆在那儿，导草稿根本不看它，
 *   于是「AI 剪辑」等于一个装饰品。OpenMontage 的做法是：每个阶段有产物、
 *   产物要人点头、点头之后下一阶段才读它。这里补的就是那道闸：
 *   建议 → 人按「按这份剪」→ 决定书进 state.autoEdl → 导草稿时真的按它剪。
 *
 * 2026-12-06：计算搬到 core/concat/plan-edl.js，这里只转一次 IPC。
 * 原来渲染层自己算一份、Agent 在 core 里算一份，两套代码会各自漂 ——
 * 比如「建议里没提到的镜」在渲染层会被整条丢掉，导出来的成片少一镜。
 * 现在只有一份实现，界面和 Agent 按出来的决定书必然一样。
 *
 * @param {object} plan  state.project.editPlans 里的一条
 * @returns {Promise<{edl:object, keep:number, cut:number, seconds:number}>}
 */
async function edlFromPlan(plan) {
  const r = await api.editEdlFromPlan(state.project.id, plan.id)
  if (!r?.ok) throw new Error(r?.error || '这份建议转不成决定书')
  return r.data
}

/**
 * 取「这一章当前记着的决定书」—— 项目和章节都要对上。
 *
 * 章节 id 是每本书自己的编号（C01、C02…），两本书一定撞号。只比 chapterId
 * 的话，切到另一本书、停在同号章节时会把上一本的决定书套上去：每一镜按
 * 别人的时长剪，短的会把台词切断，长的会被 validateEdl 拦下 —— 两种都不对。
 */
function autoEdlFor(ch) {
  const a = state.autoEdl
  if (!a || !ch) return null
  if (a.projectId !== state.project?.id) return null
  return a.chapterId === ch.id ? a : null
}

/**
 * 「落库」模式下把存下来的草稿决定书捞回来。
 *
 * 为什么放在 renderToolbar 里而不是章节切换的每个入口：切章的入口有七八处
 * （下拉框、点卡片、批量生成跑完自动跳、审片回来…），逐个接必然漏一处。
 * 工具栏每切一次章都会重画，在这里兜最稳。
 *
 * 每个「项目+章节」只捞一次（state.draftChecked），否则每画一次工具栏就发一次 IPC。
 * 内存里已经有一份对得上的决定书时不覆盖 —— 用户刚测的那份比盘上的新。
 */
function ensureDraftEdl(ch) {
  if (!state.project || !ch) return
  if (localStorage.getItem('manju.edlDraft') !== 'store') return
  const key = `${state.project.id}|${ch.id}`
  state.draftChecked ??= new Set()
  if (state.draftChecked.has(key)) return
  state.draftChecked.add(key)
  api.editDraftEdl(state.project.id, ch.id).then((r) => {
    const d = r?.ok ? r.data?.draft : null
    if (!d?.edl) return
    if (autoEdlFor(ch)) return
    state.autoEdl = {
      projectId: state.project.id,
      chapterId: ch.id,
      edl: d.edl,
      summary: d.summary || '（上次存下的）',
      draft: true,
    }
    renderToolbar()
  }).catch(() => { /* 读不到就当没有，不挡用 */ })
}

/** 采纳一张剪辑建议：确认 → 记进 state.autoEdl → 领到剪辑页。 */
async function adoptEditPlan(plan) {
  let built
  try {
    built = await edlFromPlan(plan)
  } catch (e) {
    return toast(e?.message || '这份建议转不成决定书', 'error')
  }
  if (!built.keep) return toast('这份建议把所有镜都删了，没法剪', 'warn')
  const cutList = (plan.decisions ?? []).filter((d) => d.keep === 'cut').map((d) => d.id)
  const trimList = (plan.decisions ?? []).filter((d) => d.keep === 'trim').map((d) => `${d.id}→${d.seconds}s`)
  // 评分 + 独立成片测试的结论（core/concat/rank.js）——过不了就说清楚为什么，
  // 但不拦：用户可能就是要那样剪。拦的是「不说」。
  const sc = plan.score
  const scLine = sc
    ? `\n评分：${sc.grade} ${sc.total}（开头 ${sc.scores.hook} / 连贯 ${sc.scores.coherence} / 信息 ${sc.scores.value} / 节奏 ${sc.scores.energy} / 平台 ${sc.scores.platform_fit}）`
      + (sc.verdicts?.length ? `\n${sc.verdicts.map((v) => `${v.level === 'fail' ? '✗' : '!'} ${v.msg}`).join('\n')}` : '')
      + (sc.pass ? '' : '\n\n这份建议有硬问题，导出来很可能不能用 —— 建议回去改建议，或手动调。')
    : ''
  const yes = await askConfirm({
    title: `按这份建议剪？`,
    desc: `${plan.id}：留 ${built.keep} 镜 / 删 ${built.cut} 镜 / 约 ${built.seconds}s${scLine}`
      + (cutList.length ? `\n\n删掉：${cutList.slice(0, 12).join('、')}${cutList.length > 12 ? ` 等 ${cutList.length} 镜` : ''}` : '')
      + (trimList.length ? `\n缩短：${trimList.slice(0, 8).join('、')}${trimList.length > 8 ? ` 等 ${trimList.length} 镜` : ''}` : '')
      + '\n\n只记成剪辑决定书，不动任何视频文件。'
      + '\n确认后去「剪辑」页点「导剪映草稿」，写出来的草稿就按这份剪。',
    okText: '采纳',
  })
  if (!yes) return
  state.autoEdl = {
    // 必须带 projectId：章节 id 每本书都从 C01 开始，只比 chapterId 的话
    // 切到另一本书、恰好停在同号章节时，会把上一本书的决定书套上去 ——
    // 每一镜按别人的时长剪，台词直接被切断。
    projectId: state.project.id,
    chapterId: plan.chapterId,
    edl: built.edl,
    summary: `采纳 ${plan.id}：留 ${built.keep} 镜，约 ${built.seconds}s`,
  }
  // 落库模式下也存一份，跟「按配音自动收镜」保持一致：关窗再打开还在。
  if (localStorage.getItem('manju.edlDraft') === 'store') {
    api.editSaveDraftEdl(state.project.id, plan.chapterId, {
      edl: built.edl,
      summary: state.autoEdl.summary,
    }).catch(() => { /* 存不进去不影响这次使用 */ })
  }
  toast(`已采纳：去「剪辑」页导草稿就按这份剪`)
  switchTab('edit')
}

function editPlanCard(plan) {
  const card = el('article', 'card')
  card.dataset.id = plan.id

  const head = el('header', 'card-top')
  head.appendChild(el('span', 'card-no', plan.id))
  head.appendChild(el('span', 'card-name', plan.provider || 'AI 排剪'))
  const saved = Math.round((plan.originalSeconds || 0) - (plan.plannedSeconds || 0))
  head.appendChild(el('span', 'card-ver', saved > 0 ? `省 ${saved}s` : `${Math.round(plan.plannedSeconds || 0)}s`))
  // 五维评分徽标（core/concat/rank.js）。没有 score 的是老建议，不显示。
  if (plan.score) {
    const badge = el('span', 'card-ver', `${plan.score.grade} ${plan.score.total}`)
    badge.title = `五维评分：开头 ${plan.score.scores.hook} / 连贯 ${plan.score.scores.coherence}`
      + ` / 信息 ${plan.score.scores.value} / 节奏 ${plan.score.scores.energy} / 平台 ${plan.score.scores.platform_fit}`
      + (plan.score.pass ? '' : '\n有硬问题，别直接导')
    head.appendChild(badge)
  }
  card.appendChild(head)

  const body = el('div', 'card-body')
  const meta = el('div', 'meta-line')
  meta.textContent = `${Math.round(plan.originalSeconds)}s → ${Math.round(plan.plannedSeconds)}s · ${(plan.decisions || []).length} 镜`
  body.appendChild(meta)
  if (plan.notes) body.appendChild(el('p', 'muted', plan.notes))

  // 只摆摘要：cut / trim 的镜排在前面，全留的不占地方
  const changed = (plan.decisions || []).filter((d) => d.keep !== 'full')
  if (changed.length) {
    const list = el('div', 'edit-plan-list')
    for (const d of changed.slice(0, 6)) {
      const row = el('div', `edit-plan-row${d.keep === 'cut' ? ' cut' : ' trim'}`)
      const top = el('div', 'ep-row-top')
      top.appendChild(el('span', 'ep-id', d.id))
      top.appendChild(el('span', 'ep-name', d.name || ''))
      top.appendChild(el('span', 'ep-badge', d.keep === 'cut' ? '删掉' : `缩到 ${d.seconds}s`))
      row.appendChild(top)
      list.appendChild(row)
    }
    body.appendChild(list)
    if (changed.length > 6) body.appendChild(el('p', 'muted', `…还有 ${changed.length - 6} 镜有改动，点开看全部`))
  } else {
    body.appendChild(el('p', 'muted', '这一章所有镜都建议保留原样'))
  }
  card.appendChild(body)

  const foot = el('footer', 'card-foot')
  foot.appendChild(el('span', 'foot-spacer'))
  // 闸门：建议要能「采纳」，否则它永远只是卡片（见 edlFromPlan 顶部注释）
  const adopt = el('button', 'mini', '按这份剪')
  adopt.onclick = () => adoptEditPlan(plan)
  foot.appendChild(adopt)
  const more = el('button', 'mini', '看全部')
  more.onclick = () => openEditPlanModal(plan)
  foot.appendChild(more)
  card.appendChild(foot)
  return card
}

// ---------------------------------------------------------------- 分镜卡

/** 点卡片空白处 = 选中/取消。卡内的按钮、输入框、播放器不算，
    拖选文字时也不算。state.sel 里存 id，切标签不丢。 */
/**
 * 点卡片空白处切换选中。
 * 音色卡用自己的一套选中集合：它和「镜号」不是一个维度，
 * 共用 state.sel 的话，在音色标签勾了卡再切到音频标签，勾选会被当成镜号过滤掉。
 */
function bindPick(card, id, set = state.sel) {
  card.classList.add('pickable')
  card.classList.toggle('picked', set.has(id))
  card.addEventListener('click', (e) => {
    if (e.target.closest('button, a, input, select, textarea, video, audio, label')) return
    if (String(window.getSelection?.() ?? '').trim()) return
    if (set.has(id)) set.delete(id)
    else set.add(id)
    card.classList.toggle('picked', set.has(id))
    renderToolbar()
  })
  return card
}

/** 选中集合里属于当前章的镜号（切标签后 chapter 的 id 不该算进来）。 */
function selShotIds(shots = chapterShots()) {
  const want = new Set(shots.map((s) => s.id))
  return [...state.sel].filter((id) => want.has(id))
}

/** 当前章看得见的剪辑建议（和 renderCards 的 edit 分支同一口径）。 */
function chapterEditPlans(p = state.project) {
  const ch = currentChapter()
  return (p?.editPlans ?? []).filter((x) => (ch ? x.chapterId === ch.id : true))
}

/** 选中集合里的剪辑建议号（EP 开头，不会和镜号 S01 / 章号 C01 撞）。 */
function selPlanIds(plans = chapterEditPlans()) {
  const want = new Set(plans.map((x) => x.id))
  return [...state.sel].filter((id) => want.has(id))
}

/** 选中集合里的章号。 */
function selChapterIds() {
  const want = new Set((state.project?.chapters ?? []).map((c) => c.id))
  return [...state.sel].filter((id) => want.has(id))
}

/** 选中集合里的角色 id（用独立集合，不和章号/镜号混）。 */
/** 把「已经有全身图」的角色卡从选中里摘掉，只留还没出图的。 */
function dropDoneFromSelection() {
  const all = state.project?.characters ?? []
  const before = selCharIds().length
  const keep = new Set()
  for (const id of selCharIds()) {
    const c = all.find((x) => x.id === id)
    if (c && !charViewFile(c, 'full')) keep.add(id)
  }
  state.selChar = keep
  renderSelection()
  const left = keep.size
  if (left === before) return toast('选中的这些都已经有全身图了')
  toast(`取消了 ${before - left} 个已出图的，还剩 ${left} 个没出图`)
}

/** 把「非默认形态」的卡从选中里摘掉，只留每个角色的默认形态。 */
function dropFormsFromSelection() {
  const all = state.project?.characters ?? []
  const before = selCharIds().length
  const keep = new Set()
  for (const id of selCharIds()) {
    const c = all.find((x) => x.id === id)
    if (!c) continue
    const sameName = all.filter((x) => x.name === c.name)
    const def = sameName.find((x) => !String(x.form || x.formLabel || '').trim()) || sameName[0]
    if (def && def.id === c.id) keep.add(id)
  }
  state.selChar = keep
  renderSelection()
  const left = keep.size
  if (left === before) return toast('选中的本来就是默认形态，没有多形态可去')
  toast(`去掉了 ${before - left} 个形态卡，剩 ${left} 个默认形态`)
}

function selCharIds() {
  const want = new Set((state.project?.characters ?? []).map((c) => c.id))
  return [...state.selChar].filter((id) => want.has(id))
}

function shotCard(shot, tab) {
  const card = el('article', 'card')
  card.dataset.id = shot.id

  const cardObj = cardOf(shot, tab)
  const head = el('header', 'card-top')
  head.appendChild(el('span', 'card-no', shot.id))
  head.appendChild(el('span', 'card-name', shot.name || ''))

  const ver = curVer(cardObj)
  // 版本切换（Backlot 的「渲染版本名」）：有多版时头部给个下拉，挑哪一版进成片。
  // 只改 current，旧版本一个都不删 —— 随时能切回来。
  if (cardObj?.versions?.length > 1) {
    const sel = el('select', 'card-ver-sel')
    sel.title = `这一镜有 ${cardObj.versions.length} 版，挑哪一版进成片（旧版都留着，随时切回来）`
    sel.style.maxWidth = '78px'
    sel.style.fontSize = '11px'
    sel.style.padding = '1px 2px'
    for (const v of [...cardObj.versions].sort((a, b) => Number(b.n) - Number(a.n))) {
      const o = el('option', null, `v${v.n}`)
      o.value = String(v.n)
      if (Number(v.n) === Number(cardObj.current)) o.selected = true
      sel.appendChild(o)
    }
    sel.onclick = (e) => e.stopPropagation()
    sel.onchange = async () => {
      const want = Number(sel.value)
      const r = await api.shotSetVersion(state.project.id, shot.id, tab, want)
      if (!r?.ok) { toast(r?.error || '切换失败', 'error'); return }
      await refreshProject()
      renderCards()
      toast(`${shot.id} 切到 v${want}`)
    }
    head.appendChild(sel)
  }
  // 出图/出视频那次的提示（「MOSS 编辑模式…」「参考图只用了前 3 张」）收成卡头一个 ⚠：
  // 原来是一整段灰字压在卡里，几十张卡一起看的时候全是字，图反而被挤小了。
  const warns = (cardObj?.versions ?? []).find((v) => v.n === cardObj?.current)?.meta?.warnings ?? []
  if (warns.length) {
    const wb = el('span', 'card-badge-warn', '⚠')
    wb.title = warns.join('\n')
    head.appendChild(wb)
  }

  const regen = el('button', 'icon-btn')
  regen.innerHTML = icon('refresh', 14)
  regen.title = '重新生成'
  regen.onclick = (e) => { e.stopPropagation(); regenCard(tab, shot.id) }
  head.appendChild(regen)
  card.appendChild(head)

  const body = el('div', 'card-body')
  body.appendChild(cardBody(shot, tab))
  card.appendChild(body)

  const foot = el('footer', 'card-foot')
  foot.appendChild(el('span', 'foot-spacer'))

  const more = el('button', 'mini', '展开')
  more.onclick = () => openCardModal(tab, shot.id)
  foot.appendChild(more)

  if (curFile(cardObj)) {
    const dl = el('button', 'mini')
    dl.innerHTML = icon('download', 12) + ' 下载'
    dl.onclick = () => downloadCard(tab, shot.id)
    foot.appendChild(dl)
  }
  if (tab === 'video') {
    const v = curVer(shot.video)
    if (v?.srt) {
      const ds = el('button', 'mini', '字幕')
      ds.title = '下载外挂 .srt（视频里没烧字）'
      ds.onclick = () => downloadSrt(shot.id, v.srt)
      foot.appendChild(ds)
    }
  }
  card.appendChild(foot)
  return bindPick(card, shot.id)
}

function cardBody(shot, tab) {
  if (tab === 'script') {
    const box = el('div', 'script-body')
    const meta = el('div', 'meta-line')
    meta.textContent = [shot.shotSize, shot.cameraMove, `${shot.duration}s`].filter(Boolean).join(' · ')
    box.appendChild(meta)
    if (Array.isArray(shot.refCharacters) && shot.refCharacters.length) {
      const rc = el('p', 'sub-line')
      rc.appendChild(el('span', 'sub-tag', '出镜'))
      // 选了形态就跟着名字标出来，不然同名多形态的角色在卡面上看不出这一镜用的是哪张。
      const forms = shot.forms && typeof shot.forms === 'object' ? shot.forms : {}
      rc.appendChild(document.createTextNode(
        shot.refCharacters.map((nm) => (forms[nm] ? `${nm}（${forms[nm]}）` : nm)).join('、'),
      ))
      box.appendChild(rc)
    }
    box.appendChild(el('p', 'visual', shot.visualZh || '（空）'))
    if (shot.subtitle) {
      const sub = el('p', 'sub-line')
      sub.appendChild(el('span', 'sub-tag', '字幕'))
      sub.appendChild(document.createTextNode(shot.subtitle))
      box.appendChild(sub)
    }
    return box
  }

  if (tab === 'lines') {
    // 一张卡三段：台词 / 音频 / 字幕。三样都跟着「有台词的镜」走，不再分三个标签。
    const box = el('div', 'lines-body')

    box.appendChild(el('h5', 'lines-seg-h', '台词'))
    if (!shot.lines?.length) {
      box.appendChild(el('p', 'muted', '这一镜没有台词'))
    } else {
      for (const l of shot.lines) {
        const row = el('div', 'line-row')
        row.appendChild(el('span', 'line-who', l.who || '旁白'))
        row.appendChild(el('span', 'line-text', l.text || ''))
        box.appendChild(row)
      }
    }

    box.appendChild(el('h5', 'lines-seg-h', '音频'))
    const af = curFile(shot.audio)
    if (!af) {
      box.appendChild(el('p', 'muted', '还没有音频'))
    } else {
      const av = curVer(shot.audio)
      const meta = el('div', 'meta-line')
      meta.textContent = [
        av?.lines?.length ? `${av.lines.length} 句` : '',
        av?.voices ? `${av.voices} 段音色` : '',
        av?.seconds ? `${av.seconds}s` : '',
      ].filter(Boolean).join(' · ')
      if (meta.textContent) box.appendChild(meta)
      if (av?.overflow > 0) box.appendChild(el('p', 'audio-warn', `比镜头长 ${av.overflow}s，成片会截断`))
      const a = document.createElement('audio')
      a.className = 'audio-thumb'
      a.src = api.mediaUrl(absOf(af))
      a.controls = true
      // 波形条放在播放器上面：先看形状再决定要不要听（见 waveformBar 注释）
      box.appendChild(waveformBar(a, a.src))
      box.appendChild(a)
      const acts = el('div', 'lines-seg-acts')
      const dl = el('button', 'mini', '下载音频')
      dl.onclick = (e) => { e.stopPropagation(); downloadCard('audio', shot.id) }
      acts.appendChild(dl)
      box.appendChild(acts)
    }

    box.appendChild(el('h5', 'lines-seg-h', '字幕'))
    const cues = shot.subtitleCard?.cues ?? []
    const srcLabel = { asr: '转录', lines: '台词卡', subtitle: '剧本字幕', manual: '手改', keep: '沿用' }[shot.subtitleCard?.source] || '未生成'
    box.appendChild(el('div', 'meta-line', `${cues.length} 条 · 来源：${srcLabel}`))
    if (!cues.length) {
      box.appendChild(el('p', 'muted', '这一镜没有字幕（没人说话，或者还没生成）'))
    } else {
      const list = el('div', 'cue-list')
      for (const c of cues) {
        const row = el('div', 'cue-row')
        row.appendChild(el('span', 'cue-time', `${Number(c.start).toFixed(2)}–${Number(c.end).toFixed(2)}`))
        row.appendChild(el('span', 'cue-text', String(c.text || '')))
        if (c.source === 'asr') row.appendChild(el('span', 'cue-badge', '转录'))
        list.appendChild(row)
      }
      box.appendChild(list)
    }
    const sacts = el('div', 'lines-seg-acts')
    const editBtn = el('button', 'mini', cues.length ? '改字幕' : '生成字幕')
    editBtn.onclick = (e) => { e.stopPropagation(); openSubtitlePane(shot.id) }
    sacts.appendChild(editBtn)
    if (shot.subtitleSrt) {
      const srtBtn = el('button', 'mini', '看 .srt')
      srtBtn.onclick = (e) => { e.stopPropagation(); showSrtPane(shot.id) }
      sacts.appendChild(srtBtn)
    }
    box.appendChild(sacts)
    return box
  }

  if (tab === 'image') {
    const f = curFile(shot.image)
    if (!f) return el('p', 'muted', '还没有图')
    const box = el('div', 'image-body')
    // 框的比例先按项目画幅占位（避免加载时跳动），图片一加载出来就换成它自己的比例。
    // 原来一律用项目画幅，遇到比例不同的图（比如 3:4 的图塞进 9:16 的框）就会
    // 在四周留一大片空白 —— 用户 m30793 说的就是这个。
    const frame = el('div', 'shot-frame')
    frame.style.aspectRatio = String(state.project?.aspectRatio || '16:9').replace(':', ' / ')
    const img = el('img', 'thumb thumb-zoom')
    img.src = api.mediaUrl(absOf(f))
    img.loading = 'lazy'
    img.title = '点开看大图'
    // 让框贴合图片真实比例：框和图画的是同一块地方，四周不留空白。
    const fitFrame = () => {
      const w = img.naturalWidth || 0
      const h = img.naturalHeight || 0
      if (w > 0 && h > 0) frame.style.aspectRatio = `${w} / ${h}`
    }
    img.addEventListener('load', fitFrame)
    if (img.complete) fitFrame()
    // 重画这一镜：出图是按"选中的镜"批量跑的，所以先把选中集换成它自己，
    // 否则用户看到的"重画"会把他勾着的另外几十镜一起重画（花额度）。
    bindMediaFallback(img, '这一镜的图', () => {
      state.sel = new Set([shot.id])
      renderSelection()
      runImages()
    })
    // 点图看大图。不要再传到卡片的选中逻辑：光标停在图上时点它只想看细节。
    img.onclick = (e) => {
      e.stopPropagation()
      openLightbox(img.src)
    }
    frame.appendChild(img)
    box.appendChild(frame)
    // C2：有多张草稿时给一排缩略图，点一下就能换定稿
    const vers = (shot.image?.versions ?? []).filter((v) => v.file)
    if (vers.length > 1) {
      const strip = el('div', 'pick-strip')
      strip.appendChild(el('span', 'pick-strip-label', `${vers.length} 张`))
      for (const v of vers) {
        const th = el('img', 'pick-thumb' + (v.n === shot.image.current ? ' active' : ''))
        th.src = api.mediaUrl(absOf(v.file))
        th.title = `v${v.n} · 点它换成定稿`
        th.onclick = (e) => {
          e.stopPropagation()
          useImageVersion(shot.id, v.n)
        }
        strip.appendChild(th)
      }
      box.appendChild(strip)
    }
    // 同一镜出了好几版时给一个并排对比：切着看记不住差别，并排一眼就能挑
    if (vers.length > 1) {
      const cmp = el('button', 'mini compare-btn', '并排对比')
      cmp.type = 'button'
      cmp.onclick = (e) => {
        e.stopPropagation()
        openImageCompare(shot)
      }
      box.appendChild(cmp)
    }
    // 出图时的提示（「MOSS 编辑模式…」「参考图只用了前 3 张」这类）原来是一整段
    // 灰字压在卡上，把图挤小了。现在收到卡头那个 ⚠ 角标里，hover 看全文。
    return box
  }

  if (tab === 'video') {
    const f = curFile(shot.video)
    if (!f) return el('p', 'muted', '还没有视频')
    const box = el('div', 'video-body')
    // 两份都摆出来：原片一份、提升画质一份，想看哪份点哪份。
    // 有一份就显示一份，没做过的不会出现空壳。
    const addOne = (title, relFile, card) => {
      const ver = curVer(card)
      const head = el('div', 'meta-line')
      head.textContent = [title, ver?.seconds ? `${ver.seconds}s` : '', '无声', ver?.srt ? '字幕外挂' : '']
        .filter(Boolean).join(' · ')
      box.appendChild(head)
      const v = document.createElement('video')
      v.className = 'thumb'
      v.src = api.mediaUrl(absOf(relFile))
      v.controls = true
      v.preload = 'metadata'
      box.appendChild(v)
    }
    addOne('原片', f, shot.video)
    const hq = curFile(shot.videoHq)
    if (hq) {
      const hv = curVer(shot.videoHq)
      const tag = [hv?.target, hv?.model].filter(Boolean).join(' · ')
      addOne(tag ? `提升画质（${tag}）` : '提升画质', hq, shot.videoHq)
    }
    return box
  }

  if (tab === 'audio') {
    const f = curFile(shot.audio)
    if (!f) return el('p', 'muted', '还没有音频')
    const box = el('div', 'audio-body')
    const av = curVer(shot.audio)
    const meta = el('div', 'meta-line')
    meta.textContent = [
      av?.lines?.length ? `${av.lines.length} 句` : '',
      av?.voices ? `${av.voices} 段音色` : '',
      av?.seconds ? `${av.seconds}s` : '',
    ].filter(Boolean).join(' · ')
    if (meta.textContent) box.appendChild(meta)
    // A4：配音比镜头长，成片会被截断
    if (av?.overflow > 0) {
      const warn = el('p', 'audio-warn', `比镜头长 ${av.overflow}s，成片会截断`)
      box.appendChild(warn)
    }
    const a = document.createElement('audio')
    a.className = 'audio-thumb'
    a.src = api.mediaUrl(absOf(f))
    a.controls = true
    box.appendChild(a)
    return box
  }

  return el('p', 'muted', '')
}

/** 看大图。点任意处 / Esc 关。 */
function openLightbox(src) {
  const box = $('#lightbox')
  const img = $('#lightbox-img')
  if (!box || !img) return
  img.src = src
  box.classList.add('show')
}

function closeLightbox() {
  $('#lightbox')?.classList.remove('show')
  const img = $('#lightbox-img')
  if (img) img.src = ''
}

/**
 * 同一镜的多张图并排对比。
 *
 * 为什么需要：一镜重画三次，卡上只有一个定稿 + 一排小缩略图，
 * 点一下换一张来回切，脑子记不住上一张长什么样 —— 并排才看得出差别。
 * 两边各带一个版本下拉，「用这张」直接定稿并关窗。
 */
function openImageCompare(shot) {
  const vers = (shot.image?.versions ?? []).filter((v) => v.file)
  if (vers.length < 2) {
    toast('这一镜只有一张图，没得对比')
    return
  }
  const box = el('div', 'modal show')
  const inner = el('div', 'modal-box compare-box')
  const head = el('div', 'compare-head')
  head.appendChild(el('h2', null, `${shot.id} · 并排对比`))
  const close = el('button', 'icon-btn', '✕')
  close.type = 'button'
  close.onclick = () => box.remove()
  head.appendChild(close)
  inner.appendChild(head)
  inner.appendChild(el('p', 'hint', '两边各选一版，看着挑；「用这张」= 把那一版定为这一镜的图（旧版仍留在历史里）'))

  const grid = el('div', 'compare-grid')
  const mkPane = (defaultN) => {
    const pane = el('div', 'compare-pane')
    const sel = document.createElement('select')
    for (const v of vers) {
      const o = el('option', null, `v${v.n}${v.n === shot.image.current ? '（现在用的）' : ''}`)
      o.value = String(v.n)
      sel.appendChild(o)
    }
    sel.value = String(defaultN)
    const img = el('img', 'compare-img')
    const paint = () => {
      const v = vers.find((x) => String(x.n) === sel.value) || vers[0]
      img.src = api.mediaUrl(absOf(v.file))
    }
    paint()
    sel.onchange = paint
    pane.appendChild(sel)
    pane.appendChild(img)
    const use = el('button', 'mini primary', '用这张')
    use.type = 'button'
    use.onclick = async () => {
      const n = Number(sel.value)
      if (n === shot.image.current) { box.remove(); return }
      box.remove()
      await useImageVersion(shot.id, n)
    }
    pane.appendChild(use)
    return pane
  }
  // 左边放定稿，右边放上一版 —— 默认就是「现在的 vs 上一版」这个最常见的比较
  grid.appendChild(mkPane(shot.image.current))
  const prev = vers.filter((v) => v.n !== shot.image.current).at(-1) || vers[0]
  grid.appendChild(mkPane(prev.n))
  inner.appendChild(grid)
  box.appendChild(inner)
  box.onclick = (e) => { if (e.target === box) box.remove() }
  document.body.appendChild(box)
}

/**
 * 项目内相对路径 → 绝对路径（manju:// 协议要用绝对路径算相对位置）。
 *
 * 项目可能放在用户自选的文件夹里（p.root），那时它的资产根本不在
 * `<数据根>/projects/<id>/` 下面，得按登记的根去拼，否则所有图都 404。
 */
function absOf(rel) {
  if (!state.project) return rel
  const custom = state.project.root
  if (custom) return `${custom}/${rel}`.replace(/\\/g, '/').replace(/\/+/g, '/')
  const root = state.paths?.projectsRoot
  if (!root) return rel
  return `${root}/${state.project.id}/${rel}`.replace(/\/+/g, '/')
}

/**
 * 给媒体元素（img / video / audio）挂加载失败兜底。
 *
 * 为什么要有（2026-11-12）：主进程读项目时已经会按文件名把悬空引用接回来
 * （core/store.js 的 healMediaPaths），但那只覆盖"图还在盘上、记录指错了"
 * 这一种；图真的没了（删了、盘没挂上、从别的机器拷过来的项目）时，
 * 界面就会露出浏览器默认的裂图标 + alt 文本 —— 那东西既难看又容易被误读成
 * "软件坏了"。所以最后一道防线放在这儿：加载失败就换成一句人话 + 一个重画入口。
 *
 * @param {HTMLElement} media  要挂兜底的 img / video / audio
 * @param {string} label       这块图叫什么（"全身（初始）"/"展示图"…）
 * @param {Function} [onRetry] 点「重画」时干什么；不给就只显示文字
 */
function bindMediaFallback(media, label, onRetry) {
  if (!media) return media
  const fail = () => {
    // 已经换过了就别重复（video 的 error 事件会触发多次）
    if (media.dataset.lost === '1') return
    media.dataset.lost = '1'
    const box = media.parentElement
    if (!box) return
    media.remove()
    if (box.querySelector('.view-lost')) return
    const lost = el('div', 'view-lost')
    lost.appendChild(el('span', 'view-lost-text', `${label || '这张图'}不见了`))
    if (typeof onRetry === 'function') {
      const btn = el('button', 'mini-btn ghost', '重画')
      btn.onclick = (e) => { e.stopPropagation(); onRetry() }
      lost.appendChild(btn)
    }
    box.appendChild(lost)
  }
  media.addEventListener('error', fail)
  // 有些情况下 src 设的是个直接 404 的地址，error 在监听器挂上之前就发过了 ——
  // img.complete 且 naturalWidth=0 就是"加载完了但没图"。
  if (media.tagName === 'IMG' && media.complete && media.naturalWidth === 0) fail()
  return media
}

// ==================================================================== 动作

async function runShots(forceDirect = false) {
  if (!state.project) return
  const ch = currentChapter()
  const existing = chapterShots()
  if (existing.length) {
    const ok = await askConfirm({
      title: '重新拆分镜',
      desc: `这会替换「${ch?.name ?? '这一章'}」现有的 ${existing.length} 张分镜卡（旧卡上的图/视频不会自动保留）。`,
      okText: '替换',
    })
    if (!ok) return
  }
  // forceDirect：跳过那一章的大纲，直接照原文拆。
  // 用它的场景：大纲是模型概括过的，某些细节被抹掉了，想让分镜更贴原著。
  const r = await withProgress('shots', '拆分镜', forceDirect ? '正在照原文拆分镜…' : '正在拆分镜剧本…',
    () => api.shots(state.project.id, { chapterId: state.chapterId, sourceMode: forceDirect ? 'direct' : '' }))
  if (!r.ok) return toast(r.error, 'error')
  await refreshProject()
  toast(`出了 ${r.data.length} 镜`)
}

/**
 * 续跑「拆分镜」：只在启动时发现断点后由「继续」调起。
 * 和抽角色一样不需要额外参数 —— 核心层按提示词指纹缓存了每一批的输出，
 * 重跑时前面几批直接回放，只有没写完的那批会真发请求。
 */
async function doShotsResume(chapterId) {
  if (!state.project) return
  if (chapterId) state.chapterId = chapterId
  const r = await withProgress('shots', '拆分镜', '接着上次的进度写…',
    () => api.shots(state.project.id, { chapterId: chapterId || state.chapterId, sourceMode: '' }))
  if (!r.ok) return r
  await refreshProject()
  toast(`出了 ${r.data.length} 镜`)
  return r
}

/**
 * 章节页那个「拆分镜」按钮：选中几章就拆几章，**一次只发一章**。
 *
 * 为什么不并发：每一章都要几百字正文进去、几十张卡出来，并发只会把
 * 通道的 rpm 打死（免费额度尤其），而且后端的进度事件是按「当前这一章」
 * 报的，并发时进度条会来回跳。串行慢一点，但每一章的产出都完整可查。
 */
async function runShotsForSelectedChapters() {
  const p = state.project
  if (!p) return
  const release = acquireTask('shots')
  if (!release) return

  const picked = selChapterIds()
  const targetIds = picked.length ? picked : (state.chapterId ? [state.chapterId] : [])
  const targets = targetIds.map((id) => p.chapters.find((c) => c.id === id)).filter(Boolean)
  if (!targets.length) { release(); return toast('还没有章节', 'warn') }

  const jobs = targets.filter((c) => chapterHasText(c))
  if (!jobs.length) {
    release()
    return toast('选中的章都还没有正文 —— 点开章节卡贴一段再来', 'error')
  }

  // 有旧的会被替换，先说清楚（一张确认代替每章弹一次）
  const withOld = jobs.filter((c) => (c.shotIds ?? []).length)
  if (withOld.length) {
    const ok = await askConfirm({
      title: '批量拆分镜',
      desc: `「${withOld.map((c) => c.name).join('」「')}」里已有分镜卡，会被替换（旧卡上的图/视频不会自动保留）。`,
      okText: '替换',
    })
    if (!ok) { release(); return }
  }

  beginTask('shots', { total: jobs.length, title: '拆分镜' })
  let curChapter = 0
  const off = api.onProgress((d) => {
    const patch = { message: d.message || '', index: curChapter, total: jobs.length }
    if (typeof d.pct === 'number') patch.stepPct = Math.max(0, Math.min(100, d.pct))
    updateTask(patch)
  })
  let okCount = 0
  const failed = []
  try {
    for (let i = 0; i < jobs.length; i++) {
      if (state.task?.canceled) break
      const ch = jobs[i]
      curChapter = i
      updateTask({ message: `正在拆「${ch.name}」`, index: i, total: jobs.length, stepPct: 0 })
      try {
        const r = await api.shots(state.project.id, { chapterId: ch.id, sourceMode: 'direct' })
        if (r.ok) okCount++
        else failed.push(`${ch.name}：${r.error}`)
      } catch (e) {
        failed.push(`${ch.name}：${friendly(e)}`)
      }
    }
  } finally {
    off()
    release()
    const canceled = state.task?.canceled
    endTask()
    // 拆完停在第一章看结果，否则用户还在章节页，不知道拆出来什么
    if (jobs[0] && !canceled) state.chapterId = jobs[0].id
    await refreshProject()
    if (canceled) toast(`已取消，拆了 ${okCount} 章`)
    else if (failed.length) toast(`拆了 ${okCount} 章，${failed.length} 章失败：${failed[0]}`, 'error')
    else toast(`拆了 ${okCount} 章`)
  }
}

/**
 * 章节页「生成台词」：勾几章就跑几章，**一批只跑一章**，章内逐镜串行。
 *
 * 为什么按章批：台词是一镜一镜写的（每镜要知道这一镜的画面和谁在场），
 * 一次几十镜并发会撞通道限速；而按章串行还有个好处 —— 一章几十镜跑完，
 * 用户能先看这一章的台词对不对，不对就停，不至于把全本都跑废。
 */
async function runLinesForSelectedChapters() {
  const p = state.project
  if (!p) return
  const release = acquireTask('regen')
  if (!release) return

  const picked = selChapterIds()
  const targetIds = picked.length ? picked : (state.chapterId ? [state.chapterId] : [])
  const chapters = targetIds.map((id) => p.chapters.find((c) => c.id === id)).filter(Boolean)

  // 每章要跑哪些镜：这一章现存的分镜（没分镜的章直接跳过并记一笔）
  const jobs = []
  const noShots = []
  for (const ch of chapters) {
    const ids = (p.shots ?? []).filter((s) => s.chapterId === ch.id).map((s) => s.id)
    if (ids.length) jobs.push({ ch, ids })
    else noShots.push(ch.name)
  }
  if (!jobs.length) {
    release()
    return toast(noShots.length
      ? `「${noShots.join('」「')}」还没有分镜 —— 先拆分镜，才有台词可写`
      : '还没有章节', 'warn')
  }

  const totalShots = jobs.reduce((n, j) => n + j.ids.length, 0)
  beginTask('regen', { total: totalShots, title: `生成台词（${jobs.length} 章 / ${totalShots} 镜）` })
  let done = 0
  let ok = 0
  const failed = []
  try {
    for (const [ci, job] of jobs.entries()) {
      if (state.task?.canceled) break
      updateTask({ message: `第 ${ci + 1}/${jobs.length} 章「${job.ch.name}」· 开始`, stepPct: 0 })
      for (const id of job.ids) {
        if (state.task?.canceled) break
        updateTask({ index: done, message: `「${job.ch.name}」${id}（${done + 1}/${totalShots}）` })
        try {
          const r = await api.regenLines(state.project.id, id, '')
          if (r.ok) ok++
          else failed.push({ id: `${job.ch.name}·${id}`, error: r.error })
        } catch (e) {
          failed.push({ id: `${job.ch.name}·${id}`, error: friendly(e) })
        }
        done++
      }
    }
  } finally {
    release()
    const canceled = state.task?.canceled
    endTask()
    if (jobs[0] && !canceled) state.chapterId = jobs[0].ch.id
    await refreshProject()
    if (failed.length) {
      toast(`写完 ${ok}/${totalShots} 镜，失败 ${failed.length}`, 'warn')
      showFailures(failed, 'regen')
    } else if (canceled) {
      toast(`已取消，写完 ${ok} 镜`, 'warn')
    } else {
      toast(`写完了 ${jobs.length} 章 / ${ok} 镜台词`)
    }
  }
}

// ---------------------------------------------------------------- 小说导入

/**
 * 导入 TXT（2026-12-07 重做，用户 m06500：「短剧模式的导入TXT也没有这个功能，
 * 甚至什么都选不了」）。
 *
 * 以前：点一下 → 系统选文件框 → 选完**立刻**建项目。片名取文件名、画幅写死 9:16、
 * 风格写死 cel、只能建在默认书库 —— 人一步都选不了，建错了只能删掉重来。
 *
 * 现在：选完文件先进弹窗（#modal-import-novel），把片名 / 画幅 / 风格 / 项目文件夹
 * 摆出来让人过一眼，点「导入」才建。四个入口（书架竖栏、章节页工具栏、
 * 欢迎卡、右键菜单）都走这一个函数，所以只改这一处。
 *
 * 默认值刻意沿用旧行为（竖屏 9:16 + 清单里第一个风格）：什么都不动直接点导入，
 * 落出来的项目跟改造前一样，老用户不会突然发现画风变了。
 * 画幅默认给竖屏是短剧的习惯，所以这里不像「新建项目」那样把第一个选项（16:9）当默认。
 */
async function importNovel() {
  if (state.busy) return
  const picked = await pickNovelFileForImport()
  if (!picked) return

  const opts = await askImportNovelOptions(picked)
  // 取消 / 直接关掉弹窗：什么都没建，磁盘上不多任何东西
  if (!opts) return

  const r = await withProgress('novel', '导入小说', '正在读文件…', () => api.importNovel(opts))
  if (!r.ok) return toast(r.error, 'error')
  const info = r.data
  await refreshProjects()
  await openProject(info.projectId)
  switchTab('chapters')
  // 位置要报出来：自选文件夹的人得当场确认书落在了哪，不然只能去资源管理器里翻
  const where = info.root ? `，放在 ${info.root}` : ''
  toast(`导入完成：${info.chars} 字，切成 ${info.chapters.length} 章${where}`)

  // 读完先给总梗概；章节卡等用户看过、改完再手动点「出章节卡」。
  await runNovelSummary()
}

/**
 * 弹系统的「选一本 TXT」框。取消 / 出错返回 null。
 *
 * 选文件放在弹窗**之前**而不是弹窗里再点一次：弹窗里的片名要拿文件名当默认值，
 * 先有文件才填得出来。所以流程是「选文件 → 看一眼选项 → 导入」，而不是
 * 「开弹窗 → 选文件 → 导入」—— 少一步点击，也不用来回切窗口。
 */
async function pickNovelFileForImport() {
  const pick = await api.pickNovel()
  if (!pick.ok) {
    toast(pick.error, 'error')
    return null
  }
  if (pick.data?.canceled || !pick.data?.filePath) return null
  return pick.data
}

/**
 * 导入前的确认弹窗：片名 / 画幅 / 风格 / 项目文件夹。
 * 返回给 api.importNovel 的参数；取消返回 null。
 *
 * 不像小说模式那样先预览切章：短剧这边导入完就能在章节页看到章卡、重新切章也是
 * 一个按钮的事，所以这里不挡一道预览，建错了重切的代价很小。
 */
function askImportNovelOptions(picked) {
  return new Promise((resolve) => {
    const modal = $('#modal-import-novel')
    // 页面上没有这个弹层（旧版 index.html）：退回旧行为，直接按默认值建。
    // 这是兜底，不是正常路径 —— 正常路径弹层一定在。
    if (!modal) {
      resolve({ filePath: picked.filePath, aspectRatio: '9:16' })
      return
    }
    let done = false
    const fileName = String(picked.filePath || '').split(/[\\/]/).pop() || ''
    const fileIn = $('#in-file')
    const titleIn = $('#in-title')
    const aspectIn = $('#in-aspect')
    const styleIn = $('#in-style')
    const rootIn = $('#in-root')
    const goBtn = $('#btn-in-go')

    const finish = (v) => {
      if (done) return
      done = true
      modal.classList.remove('show')
      modal.onclick = null
      $('#btn-in-pick').onclick = null
      $('#btn-in-root').onclick = null
      $('#btn-in-root-clear').onclick = null
      $('#btn-in-cancel').onclick = null
      goBtn.onclick = null
      resolve(v)
    }

    // ---- 默认值：全按旧行为来（见 importNovel 的注释）----
    fileIn.value = fileName
    titleIn.value = '' // 留空 = 后端取文件名； placeholder 里写着
    aspectIn.value = '9:16'
    // 风格：清单里有 cel 就选 cel（旧行为），没有就用清单的第一个
    styleIn.value = state.styles.some((s) => s.id === 'cel') ? 'cel' : (state.styles[0]?.id ?? '')
    if (styleIn.value === '' && styleIn.options.length) styleIn.selectedIndex = 0
    // 上一次选的文件夹是上一本书的，不该带进这一本（与「新建项目」同一个理由）
    rootIn.value = ''
    // 「默认」按钮跟着一起收起来：上一次选过文件夹再取消的话，它会一直亮着
    $('#btn-in-root-clear').hidden = true
    goBtn.disabled = false

    $('#btn-in-pick').onclick = async () => {
      const again = await pickNovelFileForImport()
      if (!again || done) return
      picked.filePath = again.filePath
      fileIn.value = String(again.filePath || '').split(/[\\/]/).pop() || ''
      // 换了文件，片名框里如果还是空的就继续留空（后端会取新文件名）
    }

    $('#btn-in-root').onclick = async () => {
      const r = await api.pickProjectRoot({ title: '选一个文件夹放这个项目的资产' })
      if (!r.ok) return toast(r.error, 'error')
      if (r.data.canceled) return
      rootIn.value = r.data.dir || ''
      $('#btn-in-root-clear').hidden = !rootIn.value
    }
    $('#btn-in-root-clear').onclick = () => {
      rootIn.value = ''
      $('#btn-in-root-clear').hidden = true
    }

    goBtn.onclick = () => {
      finish({
        filePath: picked.filePath,
        // 片名留空就不传：后端按文件名起，不会建出一个叫「未命名」的项目
        ...(titleIn.value.trim() ? { title: titleIn.value.trim() } : {}),
        aspectRatio: aspectIn.value,
        // 风格清单是空的（配置没读到）就不传，后端用它自己的默认值
        ...(styleIn.value ? { style: styleIn.value } : {}),
        // 用户自选的文件夹；留空 = 默认位置 userdata/projects/<id>
        root: rootIn.value.trim(),
      })
    }

    $('#btn-in-cancel').onclick = () => finish(null)
    // 点弹窗外面 = 取消（和 #modal-provider 一样）
    modal.onclick = (e) => { if (e.target === modal) finish(null) }

    modal.classList.add('show')
    titleIn.focus()
  })
}

/**
 * 识别小说：把「已经写好的东西」读成章节卡，塞进当前项目。
 *
 * 跟「导入 TXT」的分工（用户 m02973 的原话是「在导入 TXT 什么加入一个识别小说，
 * 可以选择小说模式下写的小说」）：
 *   · 导入 TXT = 从零建一个新项目，适合第一次上手。
 *   · 识别小说 = 往**当前项目**里加章节卡，适合改稿重来 ——
 *     章节卡里已经排好的镜头不该跟着重做，所以这里可以选「清掉现有章节」也可以保留。
 *
 * 两个来源：小说模式里写的书（走 manuscript 的导出，原文一个字不改）、
 * 一个 TXT（走 novel.readNovelFile + buildChapters）。
 * 全本地、不调模型、不花钱 —— 它只是切章，不懂剧情。
 */
function recognizeNovel() {
  const p = state.project
  if (!p) return toast('先开一个项目，识别出来的章节卡要放进去', 'warn')
  if (state.busy) return

  Promise.resolve()
    .then(async () => {
      const books = (await api.listNovelBooks().catch(() => ({ ok: false })))?.data || []
      const src = await askNovelSource(books)
      if (!src) return

      // 目标项目已有章节时问一句：清掉重建 / 往后接 / 取消
      let replace = false
      if ((p.chapters || []).length) {
        const pick = await askThreeWay({
          title: '这些章节卡怎么处理',
          desc: `「${p.title}」现在有 ${p.chapters.length} 张章节卡。`
            + '\n· 清掉重建 = 老章节卡和卡上的镜头一起删掉，新章节从 C01 重新编号。'
            + '\n· 往后接 = 老章节原样留着，新章节接在最后一章后面。'
            + '\n\n两种都不会删磁盘上的图、视频。正文文件也不会被删——'
            + '\n· 清掉重建时，新章节从 C01 重新编号，编号撞上的老正文会先被另存一份到项目文件夹的「旧稿」里，再写新的。'
            + '\n· 往后接时，老章节的正文一个字节都不动。',
          aText: '清掉重建',
          aDanger: true,
          bText: '往后接',
        })
        if (pick === null) return
        replace = pick === 'a'
      }

      const payload = { projectId: p.id, replace }
      if (src.kind === 'book') payload.fromProjectId = src.projectId
      else payload.filePath = src.filePath

      const r = await withProgress('novel', '识别小说', '正在读…', () => api.recognizeNovel(payload))
      if (!r.ok) return toast(r.error, 'error')
      const d = r.data
      await refreshProject()
      switchTab('chapters')
      toast(`识别完成：${d.chapters.length} 章，${d.chars} 字`)
      // 清掉重建会连老章节的镜头卡一起删 —— 删了多少得说清楚，
      // 不然用户只会发现「我的镜头不见了」却不知道是这一步干的。
      const goneCh = Number(d.removedChapters) || 0
      const goneSh = Number(d.removedShots) || 0
      if (goneCh || goneSh) {
        toast(`按你选的「清掉重建」，老的 ${goneCh} 章、${goneSh} 个镜头卡已经删掉了`, 'info')
      }
      // 老正文被盖掉之前先另存了一份，得告诉用户去哪找（#41）。
      const archivedN = Number(d.archived) || 0
      if (archivedN) {
        toast(`有 ${archivedN} 章的旧正文已经另存到「旧稿」文件夹：${d.archivedDir || '项目文件夹/旧稿'}`, 'info')
      }
    })
    .catch((e) => toast(`识别失败：${friendly(e)}`, 'error'))
}

/**
 * 三选一（取消 / A / B）。返回 'a' | 'b' | null。
 *
 * 为什么不用 askConfirm：它只有「确定 / 取消」两个按钮，而「清掉重建」和
 * 「往后接」是两个方向完全相反的**动作**，不是「要不要做」。硬塞进 okText
 * 会变成「确定 = 清掉重建、取消 = 什么都不做」—— 用户看着说明里写着「往后接」
 * 却找不到那个按钮，只能二选一地被迫删掉自己的章节卡。
 *
 * 跟 askNovelSource 一样自建弹层：.modal / .modal-box.ask-box 同一套皮肤，
 * 动态建、用完就拆，不占常驻 DOM。
 */
function askThreeWay({ title = '怎么处理', desc = '', aText = 'A', aDanger = false, bText = 'B' } = {}) {
  return new Promise((resolve) => {
    let done = false
    const box = el('div', 'modal show')
    const inner = el('div', 'modal-box ask-box')
    const finish = (v) => {
      if (done) return
      done = true
      box.remove()
      resolve(v)
    }

    inner.appendChild(el('h2', null, title))
    const d = el('p', 'hint', desc)
    d.style.whiteSpace = 'pre-wrap'
    inner.appendChild(d)

    const acts = el('div', 'modal-actions')
    const bCancel = el('button', 'btn ghost', '取消')
    bCancel.onclick = () => finish(null)
    const bB = el('button', 'btn ghost', bText)
    bB.onclick = () => finish('b')
    const bA = el('button', `btn${aDanger ? ' danger' : ''}`, aText)
    bA.onclick = () => finish('a')
    acts.appendChild(bCancel)
    acts.appendChild(bB)
    acts.appendChild(bA)
    inner.appendChild(acts)

    box.appendChild(inner)
    box.onclick = (e) => { if (e.target === box) finish(null) }
    document.body.appendChild(box)
    setTimeout(() => bA.focus(), 50)
  })
}

/**
 * 问「从哪儿识别」。返回 {kind:'book', projectId} / {kind:'file', filePath} / null。
 *
 * 不用 window.prompt：Electron 里它一调用就抛异常（app.js 里那段注释写过）。
 * 所以这里自建一个小弹层，样式跟 askShotRefPick 一致。
 */
function askNovelSource(books) {
  return new Promise((resolve) => {
    let done = false
    const box = el('div', 'modal show')
    const inner = el('div', 'modal-box ask-box')
    const finish = (v) => {
      if (done) return
      done = true
      box.remove()
      resolve(v)
    }

    inner.appendChild(el('h2', null, '从哪儿识别'))
    inner.appendChild(el('p', 'hint',
      '选一本小说模式里写的书，或者挑一个 TXT。'
      + '识别只做一件事：按章节标记把正文切开、建成章节卡。它不读剧情、不花钱。'))

    if (books.length) {
      inner.appendChild(el('p', 'hint', '小说模式里写的：'))
      const list = el('div', 'novel-src-list')
      for (const b of books.slice(0, 12)) {
        const row = el('button', 'novel-src-row')
        row.type = 'button'
        row.appendChild(el('span', 'nsr-name', b.title || b.id))
        row.appendChild(el('span', 'nsr-meta', `${b.chapters || 0} 章`))
        row.onclick = () => finish({ kind: 'book', projectId: b.id })
        list.appendChild(row)
      }
      inner.appendChild(list)
    } else {
      inner.appendChild(el('p', 'hint', '小说模式里还没有写过书 —— 也可以直接挑一个 TXT。'))
    }

    const acts = el('div', 'modal-actions')
    const bFile = el('button', 'btn ghost', '挑一个 TXT…')
    bFile.onclick = async () => {
      const pick = await api.pickNovel()
      if (!pick.ok) return toast(pick.error, 'error')
      if (pick.data?.canceled) return
      finish({ kind: 'file', filePath: pick.data.filePath })
    }
    const bCancel = el('button', 'btn ghost', '取消')
    bCancel.onclick = () => finish(null)
    acts.appendChild(bFile)
    acts.appendChild(bCancel)
    inner.appendChild(acts)

    box.appendChild(inner)
    box.onclick = (e) => { if (e.target === box) finish(null) }
    document.body.appendChild(box)
  })
}

async function runNovelSummary(extra) {
  if (!state.project) return
  const r = await withProgress('novel', extra ? '按意见改梗概' : '读小说全文',
    extra ? '正在按你的意见改梗概…' : '正在读全文…',
    () => api.novelSummary(state.project.id, extra))
  if (!r.ok) return toast(r.error, 'error')
  await refreshProject()
  toast('总梗概已经发到左边对话框')
}

async function runChapters() {
  if (!state.project) return
  const r = await withProgress('chapters', '切章节卡', '正在切章…',
    () => api.chapters(state.project.id))
  if (!r.ok) return toast(r.error, 'error')
  await refreshProject()
  toast(`切出 ${r.data.length} 张章节卡`)
}

// ---------------------------------------------------------------- 导入单章

/**
 * 单章导入。
 *
 * 为什么要有：整本一次性导入时，切章要猜、概要只拿到每章开头 —— 结果就是
 * 「这一章讲的和我读的原文明明不是一回事」。这里让用户一次只喂一章，
 * 后端会整章读完再写概要（超长章先分段概括再合并），不再截前 1200 字。
 */
const CHAPTER_INLINE_MAX = 8000 // 和后端 core/project-flow.js 保持一致
const CI_CHUNK = 3000

function openChapterImport() {
  const p = state.project
  if (!p?.chapters?.length) return toast('这个项目还没有章节', 'warn')

  const sel = $('#ci-target')
  sel.innerHTML = ''
  for (const c of p.chapters) {
    const o = el('option', null, `${c.id} ${c.name}${chapterHasText(c) ? '' : '（还没有正文）'}`)
    o.value = c.id
    sel.appendChild(o)
  }
  sel.value = currentChapter()?.id ?? p.chapters[0].id

  $('#ci-name').value = ''
  $('#ci-text').value = ''
  $('#ci-warn').textContent = ''
  $('#ci-warn').className = 'ci-warn'
  $('#ci-count').textContent = '0 字'
  $('#ci-go').disabled = false
  $('#ci-go').textContent = '开始读这一章'
  $('#modal-chapter').classList.add('show')
  $('#ci-text').focus()
}

/** 字数与分段提示：超阈值时先把「会多花几次调用」说清楚。 */
function ciUpdateCount() {
  const text = $('#ci-text').value
  const chars = text.replace(/\s/g, '').length
  $('#ci-count').textContent = `${chars} 字`
  const warn = $('#ci-warn')
  if (chars > CHAPTER_INLINE_MAX) {
    const segs = Math.min(20, Math.ceil(text.length / CI_CHUNK))
    warn.className = 'ci-warn'
    warn.textContent = `这一章 ${chars} 字，超过 ${CHAPTER_INLINE_MAX} 字，会先分成约 ${segs} 段各出一段摘要再合并（多花 ${segs} 次调用，慢一点但不会丢掉中间的内容）。`
  } else if (chars && chars < 80) {
    warn.className = 'ci-warn'
    warn.textContent = '太短了（不到 80 字），不像一章正文。'
  } else {
    warn.textContent = ''
    warn.className = 'ci-warn'
  }
}

async function ciPickFile() {
  const r = await api.readNovelText()
  if (!r.ok) return toast(r.error, 'error')
  if (r.data?.canceled) return
  $('#ci-text').value = r.data.text || ''
  if (!$('#ci-name').value.trim()) $('#ci-name').value = r.data.name || ''
  ciUpdateCount()
  toast(`读进来 ${r.data.chars} 字`)
}

async function ciSubmit() {
  const p = state.project
  if (!p) return
  const chapterId = $('#ci-target').value
  const text = $('#ci-text').value.trim()
  const name = $('#ci-name').value.trim()
  if (!text) return toast('正文还是空的', 'warn')
  if (text.replace(/\s/g, '').length < 80) return toast('这段文字太短了，不像一章正文', 'warn')

  const go = $('#ci-go')
  go.disabled = true
  go.textContent = '读着…'
  $('#modal-chapter').classList.remove('show')

  beginTask('chapter', { total: 1, title: '导入单章' })
  updateTask({ message: '正在读这一章…' })
  const off = api.onProgress((d) => {
    if (d.phase !== 'chapter') return
    updateTask({ total: d.total || 1, index: Math.max(0, (d.index || 1) - 1), message: d.message || '正在读这一章…' })
  })
  let r
  try {
    r = await api.importChapter(p.id, { chapterId, text, name })
  } finally {
    off()
    endTask()
    go.disabled = false
    go.textContent = '开始读这一章'
  }

  if (!r.ok) return toast(r.error, 'error')
  const info = r.data
  await refreshProject()
  state.chapterId = info.chapter.id
  switchTab('chapters')
  toast(`「${info.chapter.name}」换好了：${info.chars} 字${info.segmented ? '（分段概括）' : ''}${info.keptShots ? `，${info.keptShots} 个分镜保留原样` : ''}`)
}

/** B2：把这一章的图/视频/音频/srt/提示词按 S01 规范导出一个文件夹。 */
async function exportChapter() {
  if (!state.project) return
  const ch = currentChapter()
  const shots = chapterShots()
  if (!shots.length) return toast('这一章还没有分镜', 'warn')
  const r = await api.exportChapter(state.project.id, ch.id)
  if (!r.ok) return toast(r.error, 'error')
  if (r.data?.canceled) return
  toast(`导出 ${r.data.count} 个文件到 ${r.data.dir}`)
  api.showItem(r.data.dir)
}

async function runImages(resumeIds, opts = {}) {
  if (!state.project) return
  const release = acquireTask('image')
  if (!release) return
  const shots = chapterShots()
  const resuming = Array.isArray(resumeIds) && resumeIds.length > 0
  const picked = resuming ? resumeIds : selShotIds()
  const ids = picked.length ? picked : shots.filter((s) => !curFile(s.image)).map((s) => s.id)
  // 手选（不是续跑）：就画选中的这几镜 —— 已经有图也要重画，用户点它就是想换一版。
  // 以前这里无条件走 pickPending，选一张已有图的卡点「出图」会被过滤成空，
  // 弹一句「没有要出图的镜头」，看着像坏了。
  // 只有续跑（断点补跑）和「一个都没选、从头画」才跳过已出图的镜。
  const explicit = !resuming && picked.length > 0
  const targets = explicit
    ? shots.filter((s) => picked.includes(s.id))
    : pickPending(shots, ids, (s) => curFileOf(s.image))
  if (!targets.length) {
    release()
    if (resuming) clearRenderCheckpoint('image')
    return toast(resuming ? '剩下的都已经出好图了' : '没有要出图的镜头', 'warn')
  }

  // 首次跑才问参考图；续跑沿用原来那次的选择，别再弹一遍框（弹了取消会静默放弃整批）。
  const refViews = resuming ? (opts.refViews ?? {}) : await askShotRefViews(targets.map((s) => s.id))
  if (refViews === null) { release(); return }
  beginTask('image', { total: targets.length, title: '出图' })
  updateTask({ message: `0/${targets.length}` })
  // 后端带了镜内进度（pct 5/8/85/100）就要用上 —— 原来只按整镜数跳，
  // 一镜跑三分钟的话进度条会一直停在 0%，看着像卡死。
  let i = 0
  // 后端单镜进度只带 pct/stage、不带「第几镜」—— 用循环里的 i 补上，
  // 日志行才和「拆角色」一样是「[秒s] N/总数 文案」，而不是只留一句最新状态。
  const off = api.onProgress((d) => {
    const patch = { message: d.message || d.stage || '' }
    if (typeof d.pct === 'number') patch.stepPct = Math.max(0, Math.min(100, d.pct))
    patch.index = typeof d.index === 'number' ? d.index : i
    patch.total = targets.length
    updateTask(patch)
  })
  let paused = false
  try {
    for (const s of targets) {
      if (state.task?.canceled) break
      updateTask({ index: i, stepPct: 0, message: `正在画 ${s.id}` })
      let r = null
      try {
        r = await api.shotImage(state.project.id, s.id, { refViews })
      } catch (e) {
        if (isQuotaException(e)) r = { ok: false, error: friendly(e), code: 'QUOTA_EXHAUSTED' }
        else {
        // 2026-12-06 审计：点了取消时，正在跑的那一条会被硬断开（AbortError），
        // 原来这里一律当「失败」记一笔 —— 于是取消完的提示是「失败 3 张」，
        // 用户以为真出错了。取消就是取消，不算失败，直接跳出。
        if (state.task?.canceled || e?.name === 'AbortError') break
          state.task.failed.push({ id: s.id, error: friendly(e) }); i++; continue
        }
      }
      if (r && !r.ok) {
        // 没额度：整批做不下去了，停下来保住已出的，剩下的记进断点
        if (isQuotaResult(r)) {
          const rest = targets.slice(i).map((x) => x.id)
          pauseTask(quotaNote(r.error), () => runImages(rest, { refViews }), { type: 'images', ids: rest, data: { refViews } })
          paused = true
          break
        }
        state.task.failed.push({ id: s.id, error: r.error })
      }
      i++
      updateTask({ index: i })
    }
  } finally {
    off()
    release()
    const failed = state.task?.failed?.length ?? 0
    const canceled = state.task?.canceled
    if (!paused) endTask()
    await refreshProject()
    if (paused) return
    // 2026-12-06 审计：i 是「试过几镜」，failed 里可能含被取消前重试过的重复记录，
    // 两者口径不一致时 i - failed 会算成负数（「已取消，出了 -3 张」）。夹到 0 以上。
    const ok = Math.max(0, i - failed)
    if (canceled) toast(`已取消，出了 ${ok} 张`)
    else toast(failed ? `出了 ${ok} 张，失败 ${failed} 张` : `出了 ${i} 张`)
  }
}

/**
 * 提升画质：本地补帧 + 超分，逐镜串行。
 * silent=true 时不弹确认（批量调用方会传）。
 */
async function runEnhance(pickedIds, { silent = false } = {}) {
  if (!state.project) return { ok: false, done: [] }
  const picked = Array.isArray(pickedIds) && pickedIds.length ? pickedIds : selShotIds()
  if (!picked.length) {
    if (!silent) toast('先选中要提升画质的镜', 'warn')
    return { ok: false, done: [] }
  }
  const shots = chapterShots().filter((s) => picked.includes(s.id))
  const todo = shots.filter((s) => curFile(s.video)).map((s) => s.id)
  const noVideo = shots.length - todo.length
  if (!todo.length) {
    if (!silent) toast('这些镜还没有视频，先出视频再来提升画质', 'warn')
    return { ok: false, done: [] }
  }

  const conf = state.enhanceConf?.conf ?? {}
  const target = state.enhanceTarget || conf.target || '1080x1920'
  const model = state.enhanceModel || conf.model || 'v3'

  const release = acquireTask('video')
  if (!release) return { ok: false, done: [] }
  beginTask('video', { total: todo.length, title: '提升画质' })
  updateTask({ message: `0/${todo.length} · 一镜约 3 分钟` })
  // 后端的补帧/超分/合成三段进度都从这里过来
  const off = api.onProgress((d) => {
    if (d.phase !== 'enhance') return
    const patch = { message: d.message || d.stage || '正在提升画质…', total: todo.length }
    if (typeof d.index === 'number') patch.index = d.index
    updateTask(patch)
  })
  let done = []
  try {
    const r = await api.enhanceShots(state.project.id, todo, { target, model })
    if (!r?.ok) throw new Error(r?.error || '提升画质失败')
    done = r.data || []
  } catch (e) {
    toast(friendly(e), 'error')
  } finally {
    off()
    release()
    endTask()
    await refreshProject()
  }
  const bad = done.filter((x) => !x.ok)
  if (done.length) {
    if (bad.length) toast(`成 ${done.length - bad.length} 镜，失败 ${bad.length} 镜：${bad[0].error || ''}`, 'error')
    else toast(`提升画质完成：${done.length} 镜`)
  }
  if (noVideo && !silent) toast(`有 ${noVideo} 镜还没有视频，跳过了`, 'warn')
  return { ok: bad.length === 0 && done.length > 0, done, noVideo }
}

async function runVideos(resumeIds) {
  if (!state.project) return
  const release = acquireTask('video')
  if (!release) return
  const resuming = Array.isArray(resumeIds) && resumeIds.length > 0
  const picked = resuming ? resumeIds : selShotIds()
  if (!picked.length) { release(); return toast('先选中要出视频的镜', 'warn') }
  // 2026-12-06 审计：原来不管是不是手选，一律走 pickPending 把「已经有视频的」滤掉。
  // 于是用户选中一条已经出过视频的镜、点「生成视频」想换一版，得到的却是
  // 「剩下的都已经出好视频了」—— 按钮像是坏的，想重做只能先删视频再点。
  // 现在和出图那条路对齐：手选（不是续跑）= 就做选中的这几镜，已有的也重做；
  // 只有续跑断点、或者一镜都没选时才跳过已出视频的。
  const explicit = !resuming && picked.length > 0
  const shots = explicit
    ? chapterShots().filter((s) => picked.includes(s.id))
    : pickPending(chapterShots(), picked, (s) => curFileOf(s.video))
  if (!shots.length) {
    release()
    if (resuming) clearRenderCheckpoint('video')
    return toast(resuming ? '剩下的都已经出好视频了' : '先选中要出视频的镜', 'warn')
  }

  beginTask('video', { total: shots.length, title: '生成视频' })
  updateTask({ message: `0/${shots.length} · 一镜约 3 分钟` })
  // 同出图：把后端的镜内 pct 接到进度条上
  let i = 0
  const off = api.onProgress((d) => {
    const patch = { message: d.stage || d.message || '' }
    if (typeof d.pct === 'number') patch.stepPct = Math.max(0, Math.min(100, d.pct))
    patch.index = typeof d.index === 'number' ? d.index : i
    patch.total = shots.length
    updateTask(patch)
  })
  let paused = false
  try {
    for (const s of shots) {
      if (state.task?.canceled) break
      updateTask({ index: i, stepPct: 0, message: `正在生成 ${s.id}` })
      let r = null
      try {
        r = await api.shotVideo(state.project.id, s.id, {})
      } catch (e) {
        if (isQuotaException(e)) r = { ok: false, error: friendly(e), code: 'QUOTA_EXHAUSTED' }
        else {
        // 2026-12-06 审计：点了取消时，正在跑的那一条会被硬断开（AbortError），
        // 原来这里一律当「失败」记一笔 —— 于是取消完的提示是「失败 3 张」，
        // 用户以为真出错了。取消就是取消，不算失败，直接跳出。
        if (state.task?.canceled || e?.name === 'AbortError') break
          state.task.failed.push({ id: s.id, error: friendly(e) }); i++; continue
        }
      }
      if (r && !r.ok) {
        if (isQuotaResult(r)) {
          const rest = shots.slice(i).map((x) => x.id)
          pauseTask(quotaNote(r.error), () => runVideos(rest), { type: 'videos', ids: rest, data: null })
          paused = true
          break
        }
        state.task.failed.push({ id: s.id, error: r.error })
      }
      i++
      updateTask({ index: i })
    }
  } finally {
    off()
    release()
    const failed = state.task?.failed?.length ?? 0
    const canceled = state.task?.canceled
    if (!paused) endTask()
    await refreshProject()
    if (paused) return
    // 同出图那条路：i - failed 可能算成负数，夹到 0 以上再说。
    const ok = Math.max(0, i - failed)
    if (canceled) toast(`已取消，出了 ${ok} 条`)
    else toast(failed ? `出了 ${ok} 条，失败 ${failed} 条` : `出了 ${i} 条视频`)
  }
}

/**
 * 生成字幕卡：这一章每镜一张，并落盘 subtitles/<镜号>.srt。
 *
 * 为什么分「生成这一章」和「全部重做」两个按钮：
 *   - 生成 = 已有的卡保留（手改过的不想被冲掉）
 *   - 全部重做 = 强制按台词/转录重算，手改会丢，所以要单独点
 */
async function runSubtitles(force = false) {
  if (!state.project) return
  const ch = currentChapter()
  if (!ch) return toast('先选一章', 'warn')
  const release = acquireTask('subtitle')
  if (!release) return

  beginTask('subtitle', { total: 1, title: force ? '重做这一章字幕' : '生成这一章字幕' })
  updateTask({ message: '正在按台词 / 转录算字幕…' })
  const off = api.onProgress((d) => { if (d?.message) updateTask({ message: d.message }) })
  let r
  try {
    r = await api.subtitleRegenChapter(state.project.id, ch.id, { force })
  } finally {
    off(); release(); endTask()
  }
  if (!r.ok) return toast(r.error, 'error')

  const okCount = r.data.results.filter((x) => !x.error).length
  const emptyCount = r.data.results.filter((x) => x.skipped).length
  toast(`字幕卡 ${okCount} 镜（其中 ${emptyCount} 镜没人说话留空），.srt 已存进项目的 subtitles/ 目录`, 'info')
  const warns = r.data.results.flatMap((x) => x.warnings || []).slice(0, 2)
  if (warns.length) toast(warns[0], 'warn')
  await refreshProject()
}

async function runAudios(resumeIds, opts = {}) {
  if (!state.project) return
  const release = acquireTask('audio')
  if (!release) return
  const shots = chapterShots()
  const picked = Array.isArray(resumeIds) && resumeIds.length ? resumeIds : selShotIds()
  // 「没台词的镜头」不进配音队列 —— 它不是失败，是本来就不该有声音。
  // 以前把它混进来，一镜一镜全报错，进度条闪一下就没了，看着像功能坏了。
  const speakable = shots.filter((s) => (s.lines ?? []).some((l) => String(l.text || '').trim()))
  if (!speakable.length) {
    release()
    return toast('这一章还没有一句台词 —— 没人说话的镜头不出配音（这是有意的）', 'warn')
  }
  const resuming = Array.isArray(resumeIds) && resumeIds.length > 0
  const ids = picked.length ? picked : speakable.filter((s) => !curFile(s.audio)).map((s) => s.id)
  // 续跑只补还没配音的镜，已配好的留着不重跑。
  const targets = pickPending(speakable, ids, (s) => curFileOf(s.audio))
  if (!targets.length) {
    release()
    if (resuming) clearRenderCheckpoint('audio')
    return toast(resuming ? '剩下的都已经配好音了' : (picked.length ? '勾中的镜头里没有台词，不用配音' : '有台词的镜头都已经配过音了'), 'warn')
  }

  // 2026-12-01（用户 m01148）：参考音频也能手动选。首次跑才问，续跑沿用上次 —— 和出图那边一致。
  const refCharacters = resuming ? (opts.refCharacters ?? []) : await askVoiceRefPick(targets.map((s) => s.id))
  if (refCharacters === null) { release(); return }

  beginTask('audio', { total: targets.length, title: '配音' })
  updateTask({ message: `0/${targets.length}` })
  const off = api.onProgress((d) => updateTask({ message: d.message || '' }))
  let i = 0
  let paused = false
  const skipped = []
  try {
    for (const s of targets) {
      if (state.task?.canceled) break
      updateTask({ index: i, stepPct: 0, message: `正在配音 ${s.id}（${i + 1}/${targets.length}）` })
      let r = null
      try {
        r = await api.shotAudio(state.project.id, s.id, refCharacters.length ? { refCharacters } : {})
      } catch (e) {
        if (isQuotaException(e)) r = { ok: false, error: friendly(e), code: 'QUOTA_EXHAUSTED' }
        else {
        // 2026-12-06 审计：点了取消时，正在跑的那一条会被硬断开（AbortError），
        // 原来这里一律当「失败」记一笔 —— 于是取消完的提示是「失败 3 张」，
        // 用户以为真出错了。取消就是取消，不算失败，直接跳出。
        if (state.task?.canceled || e?.name === 'AbortError') break
          state.task.failed.push({ id: s.id, error: friendly(e) }); i++; continue
        }
      }
      if (r && !r.ok) {
        if (isQuotaResult(r)) {
          const rest = targets.slice(i).map((x) => x.id)
          pauseTask(quotaNote(r.error), () => runAudios(rest, { refCharacters }), { type: 'audios', ids: rest, data: null })
          paused = true
          break
        }
        state.task.failed.push({ id: s.id, error: r.error })
      } else if (r?.data === null) skipped.push(s.id)
      i++
      updateTask({ index: i })
    }
  } finally {
    off()
    release()
    const failed = state.task?.failed?.length ?? 0
    const canceled = state.task?.canceled
    // 失败清单先留在界面上让人看，别一结束就清空
    const kept = (state.task?.failed ?? []).slice()
    if (!paused) endTask()
    await refreshProject()
    if (paused) return
    const done = i - failed - skipped.length
    if (failed) {
      toast(`出了 ${done} 条，失败 ${failed} 条 —— 失败原因看下面的清单`, 'error')
      showFailures(kept, 'audio')
    } else if (canceled) toast(`已取消，出了 ${done} 条`)
    else toast(`出了 ${done} 条${skipped.length ? `（${skipped.length} 镜勾中的角色没台词，跳过）` : ''}`)
  }
}

/**
 * 任务结束后把失败清单钉在界面上。
 *
 * 原来失败信息只活在 state.task 里，endTask() 一清空就没了 —— 用户只看到
 * 「失败 N 条」，看不到为什么，等于让人去猜。
 */
function showFailures(list, kind) {
  const box = $('#task-bar')
  if (!box || !list.length) return
  box.innerHTML = ''
  const wrap = el('div', 'task-inner failed')
  const head = el('div', 'task-head')
  head.appendChild(el('span', 'task-title', `${TASK_LABEL[kind] || '任务'}失败 ${list.length} 条`))
  const close = el('button', 'mini task-cancel', '知道了')
  close.onclick = () => { box.innerHTML = '' }
  head.appendChild(close)
  wrap.appendChild(head)
  const rows = el('div', 'task-failed')
  for (const f of list) {
    const row = el('div', 'task-failed-row')
    row.appendChild(el('span', 'tfr-id', f.id))
    row.appendChild(el('span', 'tfr-err', f.error || '失败'))
    const retry = el('button', 'mini', '重跑')
    retry.onclick = () => retryShot(kind, f.id)
    row.appendChild(retry)
    rows.appendChild(row)
  }
  wrap.appendChild(rows)
  box.appendChild(wrap)
}

/** 单镜重跑（失败清单里那个「重跑」按钮）。 */
async function retryShot(kind, id) {
  if (!state.project) return
  // regen 是「重写剧本/台词卡」，和其它三类的接口不一样，单独走一条
  if (kind === 'regen') {
    toast(`重写 ${id}…`)
    const r = await api.regenScript(state.project.id, id, '')
    if (!r.ok) return toast(`${id} 还是失败：${r.error}`, 'error')
    await refreshProject()
    toast(`${id} 重写好了`)
    const b = $('#task-bar')
    if (b) b.innerHTML = ''
    return
  }
  const map = { image: 'shotImage', video: 'shotVideo', audio: 'shotAudio' }
  const fn = map[kind]
  if (!fn) return
  toast(`重跑 ${id}…`)
  const r = await api[fn](state.project.id, id, {})
  if (!r.ok) return toast(`${id} 还是失败：${r.error}`, 'error')
  await refreshProject()
  toast(`${id} 补好了`)
  const box = $('#task-bar')
  if (box) box.innerHTML = ''
}

/**
/**
 * 转录：把选中镜的配音读成带时间戳的文字，并把起止时间写回台词卡。
 *
 * 为什么不自动做：转录是 CPU 重活（medium 模型约 1-2 倍时长），
 * 而且 ASR 一定有错字 —— 自动跑会把错字直接写进台词卡。
 * 所以是「你点一下，它算完，再写回」；写回时 text 原文不动，
 * 只补 start/end/transcript，认错了随时看得出来。
 */
async function runTranscribe() {
  if (!state.project) return
  const release = acquireTask('transcribe')
  if (!release) return

  const st = await api.transcribeStatus()
  if (!st.ok) { release(); return toast(`转录环境还不通：${st.error}`, 'error') }
  if (!st.data.ok) {
    release()
    const bad = []
    if (!st.data.python) bad.push('python 找不到')
    if (st.data.modelMissing?.length) bad.push(`模型缺 ${st.data.modelMissing.join('、')}`)
    return toast(`转录还跑不起来：${bad.join('；')}（去设置里看「语音转录」）`, 'warn')
  }

  const shots = chapterShots()
  const picked = selShotIds()
  const withAudio = shots.filter((s) => curFile(s.audio))
  const ids = picked.length ? picked : withAudio.map((s) => s.id)
  const targets = withAudio.filter((s) => ids.includes(s.id))
  if (!targets.length) {
    release()
    return toast('勾中的镜头还没有配音 —— 先配音再转录', 'warn')
  }

  beginTask('transcribe', { total: targets.length, title: '语音转录' })
  const off = api.onProgress((d) => updateTask({ message: d?.message || '' }))
  let i = 0
  try {
    for (const s of targets) {
      if (state.task?.canceled) break
      updateTask({ index: i, message: `转录 ${s.id}（${i + 1}/${targets.length}）` })
      try {
        const r = await api.transcribeShot(state.project.id, s.id, { persist: true })
        if (!r.ok) state.task.failed.push({ id: s.id, error: r.error })
      } catch (e) {
        if (state.task?.canceled || e?.name === 'AbortError') break
        state.task.failed.push({ id: s.id, error: friendly(e) })
      }
      i++
      updateTask({ index: i })
    }
  } finally {
    off(); release(); endTask()
    await refreshProject()
  }
  toast(`转录完成：${targets.length} 镜，台词卡上已经有真实起止时间`, 'info')
}

/**
 * 导剪映草稿（默认路线，也是唯一路线）。
 *
 * 不渲染、不烧字幕，几秒写完一个剪映能直接打开的草稿文件夹。
 * 为什么它是默认：ffmpeg 直出只能顺序拼 + 一种淡入淡出，拿不到转场库、
 * 调色、花字、贴纸；草稿把这些全留给剪映，人又能继续手改。
 */
/**
 * 导草稿前的效果选择：五类各一个下拉，第一项「不设置」。
 *
 * 候选来自剪映自己的资源目录（只给免费卡）—— 写一个本机没有的 id，
 * 剪映要么去下、要么静默退回硬切，后者是最难查的那种 bug。
 * 返回 {transition, inAnim, effect, filter, sticker}，取消返回 null。
 *
 * 2026-12-06 加「批次模板」：上次选的那套记在 localStorage 里，下次默认填好。
 * 抄的是 OpenMontage clip-factory 的 batch_template（五字段锁一致性）——
 * 它的用意是「一批片子共用同一套字幕样式/转场/淡入时长」，否则每条片子都长得不一样。
 * 许愿台这边一次导一章，所以模板记的是「这一套效果」，同一部剧连导几章不用重选。
 */

/** 批次模板存在 localStorage：跟项目无关，同一台机器上所有项目共用。 */
const JY_TPL_KEY = 'manju.jyTemplate'

function jyTemplateGet() {
  try {
    const o = JSON.parse(localStorage.getItem(JY_TPL_KEY) || '{}')
    return o && typeof o === 'object' ? o : {}
  } catch {
    return {}
  }
}

function jyTemplateSet(t) {
  try { localStorage.setItem(JY_TPL_KEY, JSON.stringify(t || {})) } catch { /* 存不下就算了，不影响导出 */ }
}

async function askJianyingExtras() {
  let cat = []
  try {
    const r = await api.jianyingCatalog()
    if (r?.ok) cat = r.data || []
  } catch { cat = [] }
  const byKind = new Map(cat.map((k) => [k.kind, k.options || []]))
  // 上次用的那套（批次模板）
  const tpl = jyTemplateGet()

  // [资源类目, extras 里的键, 行标题, 说明]
  const rows = [
    ['transition', 'transition', '转场', '相邻两镜之间'],
    ['animation', 'inAnim', '入场动画', '每一镜开头'],
    ['effect', 'effect', '画面特效', '整条铺一层'],
    ['filter', 'filter', '滤镜', '整条调色'],
    ['sticker', 'sticker', '贴纸', '开头 2.5 秒'],
  ]

  // 运镜和倍速不在剪映资源目录里（那是给人看的片头片尾素材），
  // 是我们自己在草稿里写关键帧 / 改变速素材，所以单独摆一行。
  // 写法必须跟 core/jianying/planner.js 的 motionKeys / speedRamp 契约一致：
  //   motion = 'zoom-in' | { type, amount }；speedRamp = { from: 1, to: 倍速 }
  const MOTIONS = [
    ['', '不设置', ''],
    ['zoom-in', '缓慢推近', '镜头由远及近'],
    ['zoom-out', '缓慢拉远', '镜头由近及远'],
    ['pan-left', '向左平移', '镜头横移'],
    ['pan-right', '向右平移', '镜头横移'],
    ['pan-up', '向上平移', '镜头竖移'],
    ['pan-down', '向下平移', '镜头竖移'],
    ['punch-in', '快推后稳住', '前一半推完、后一半停住'],
  ]
  const SPEEDS = [
    ['', '不设置', '原速'],
    ['0.5', '0.5× 慢放', '源时长不够时剪映会黑屏'],
    ['0.8', '0.8× 稍慢', ''],
    ['1.25', '1.25× 稍快', ''],
    ['1.5', '1.5× 快', ''],
    ['2', '2× 快进', '会明显跳帧'],
  ]
  const motionSel = document.createElement('select')
  for (const [v, t] of MOTIONS) {
    const op = el('option', null, t)
    op.value = v
    motionSel.appendChild(op)
  }
  const speedSel = document.createElement('select')
  for (const [v, t] of SPEEDS) {
    const op = el('option', null, t)
    op.value = v
    speedSel.appendChild(op)
  }

  return new Promise((resolve) => {
    const box = el('div', 'modal show')
    const inner = el('div', 'modal-box ask-box')
    inner.appendChild(el('h2', null, '这份草稿要加哪些效果？'))
    inner.appendChild(el('p', 'hint',
      '不选就是纯拼接。转场/动画/贴纸第一次用要先让剪映自己下载，没下过会退回默认效果。'))

    const picks = {}
    const sels = []
    const addRow = (label, note, sel) => {
      const row = el('div', 'jy-row')
      row.style.display = 'grid'
      row.style.gridTemplateColumns = '82px minmax(0,1fr)'
      row.style.gap = '10px'
      row.style.alignItems = 'center'
      row.style.margin = '8px 0'
      const lab = el('span', null, label)
      lab.title = note
      row.appendChild(lab)
      row.appendChild(sel)
      inner.appendChild(row)
      sels.push(sel)
    }
    for (const [kind, key, label, note] of rows) {
      const opts = byKind.get(kind) || []
      if (!opts.length) continue
      const sel = document.createElement('select')
      const none = el('option', null, '不设置')
      none.value = ''
      sel.appendChild(none)
      for (const n of opts) {
        const op = el('option', null, n)
        op.value = n
        sel.appendChild(op)
      }
      // 默认：模板里存过的优先；没有就转场默认「叠化」（用户要的就是它）
      if (tpl[key] && opts.includes(tpl[key])) sel.value = tpl[key]
      else if (key === 'transition' && opts.includes('叠化')) sel.value = '叠化'
      picks[key] = sel
      addRow(label, note, sel)
    }
    addRow('运镜', '每一镜整段做同一个镜头运动（关键帧）', motionSel)
    addRow('倍速', '整章统一倍速；0.5× 需要素材比成片长', speedSel)
    // 模板预填（运镜/倍速是字符串值，直接对上）
    if (tpl.motion && MOTIONS.some(([v]) => v === tpl.motion)) motionSel.value = tpl.motion
    if (tpl.speed && SPEEDS.some(([v]) => v === tpl.speed)) speedSel.value = tpl.speed
    if (Object.keys(tpl).length) {
      inner.appendChild(el('p', 'hint', '这套效果记住了，下次导别的章会默认按它填。想清空就全选「不设置」再导一次。'))
    }
    if (!sels.length) {
      inner.appendChild(el('p', 'hint', '剪映资源目录读不到，这次只能纯拼接。'))
    }

    const acts = el('div', 'modal-actions')
    const cancel = el('button', 'btn ghost', '取消')
    const ok = el('button', 'btn primary', '开始导')
    acts.appendChild(cancel)
    acts.appendChild(ok)
    inner.appendChild(acts)
    box.appendChild(inner)
    document.body.appendChild(box)

    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      box.remove()
      resolve(v)
    }
    ok.onclick = () => {
      const out = {}
      for (const [k, sel] of Object.entries(picks)) if (sel.value) out[k] = sel.value
      // 运镜走 planner 的 { type, amount }，倍速走 { from: 1, to }。
      // amount 用 planner 的缺省 0.12 —— 界面只给方向，幅度交给默认值，
      // 免得用户拖出一个剪映里会跳帧的大数（planner 上限 0.5）。
      if (motionSel.value) out.motion = { type: motionSel.value, amount: 0.12 }
      if (speedSel.value) out.speedRamp = { from: 1, to: Number(speedSel.value) }
      // 记成批次模板：存的是下拉的**原始字符串**（不是转好的对象），下次直接填回 select
      const tplOut = {}
      for (const [k, sel] of Object.entries(picks)) tplOut[k] = sel.value
      tplOut.motion = motionSel.value
      tplOut.speed = speedSel.value
      jyTemplateSet(tplOut)
      finish(out)
    }
    cancel.onclick = () => finish(null)
    box.onclick = (e) => { if (e.target === box) finish(null) }
    setTimeout(() => sels[0]?.focus(), 50)
  })
}

/**
 * 按配音自动收镜。
 *
 * 后端逐镜跑 ffmpeg 的 silencedetect 量出「配音到底说了多久」，然后给一份
 * 收过尾巴的 EDL。这里只负责把结果摊开给人看 + 记在 state 里，
 * 真正生效是在「导剪映草稿」那一步（exportJianyingDraft 会带上它）。
 *
 * 为什么不直接写盘：决定书是给人看的，先看清「哪几镜收了多少秒」再决定要不要，
 * 比写完草稿发现某一镜被切在气口上要好得多。
 */
/**
 * 剪辑页顶部的「阶段条 + 状态条」（抄 Backlot 的左侧阶段圆点 + header）。
 *
 * Backlot 的看板逻辑是：一个阶段一个圆点，点开抽屉看这个阶段产出了什么、
 * 要不要人点头。许愿台这边一章的剪辑正好是四段：
 *
 *   ① 选镜（哪些镜有视频、能进成片）
 *   ② 排剪（AI 出的剪辑建议，core/edit-planner.js）
 *   ③ 批准（采纳成决定书，state.autoEdl）
 *   ④ 导草稿（剪映草稿，project.jianyingDrafts）
 *
 * 为什么值得摆出来：这四个状态原本散在四个地方（工具栏计数、剪辑建议标签、
 * 剪辑页提示、草稿卡），用户得自己拼。摆成一条之后，「我现在卡在哪一步」一眼就看见。
 *
 * header 那一行（Backlot 的「标题/项目数/LIVE 灯/花费条」）：
 * 状态灯用真实任务状态；**花费这条做不了** —— project.json 里没有任何金额字段，
 * 配置里也没有单价表，编一个数字出来比不显示更坏。所以这里显示的是
 * 「生成次数」（Σ 各卡 versions 的条数），它是真实可数、且和花费强相关的东西。
 */
function editFlowBar(p, ch, shots) {
  const bar = el('div', 'edit-flow-bar')
  // 独占一整行（工具栏是 flex，用 order + flex-basis 把它顶到最上面）
  bar.style.cssText = 'flex:1 1 100%;min-width:0;order:-1;display:flex;flex-wrap:nowrap;align-items:center;'
    + 'gap:8px;padding:6px 2px 8px;border-bottom:1px solid var(--line);margin-bottom:6px;font-size:11.5px'

  // ---- 状态灯
  const running = Boolean(state.task && !state.task.done)
  const lamp = el('span', null, running ? '● 运行中' : '● 空闲')
  lamp.style.cssText = `font-weight:600;color:${running ? 'var(--accent)' : 'var(--muted)'}`
  if (running && state.task?.title) lamp.title = state.task.title
  const flow = el('div', 'edit-flow-content')
  flow.style.cssText = 'display:flex;align-items:center;gap:8px;min-width:0;flex:1;overflow-x:auto;white-space:nowrap;scrollbar-width:thin'
  bar.appendChild(flow)
  flow.appendChild(lamp)

  // ---- 这一章：几镜有视频 / 生成次数
  const totalShots = (p.shots ?? []).filter((s) => (s.chapterId || ch?.id) === ch?.id).length
  let imgN = 0
  let vidN = 0
  let audN = 0
  for (const s of p.shots ?? []) {
    if ((s.chapterId || ch?.id) !== ch?.id) continue
    imgN += (s.image?.versions ?? []).length
    vidN += (s.video?.versions ?? []).length
    audN += (s.audio?.versions ?? []).length
  }
  const info = el('span', 'hint', `${ch?.name || ch?.id || ''} · ${shots.length}/${totalShots} 镜有视频`
    + ` · 生成：图 ${imgN} / 视频 ${vidN} / 配音 ${audN}`)
  info.title = '生成次数 = 每张卡的历史版本条数之和（能进成片的只有当前版本）。'
    + '\n项目里没有金额字段，所以这里不报钱 —— 不编数字。'
  flow.appendChild(info)

  // ---- 四个阶段
  const plans = (p.editPlans ?? []).filter((x) => x.chapterId === ch?.id)
  const drafts = (p.jianyingDrafts ?? []).filter((x) => x.chapterId === ch?.id)
  const approved = autoEdlFor(ch)

  const stages = [
    { key: 'pick', label: '选镜', done: shots.length > 0, text: shots.length ? `${shots.length} 镜可剪` : '还没出视频' },
    { key: 'plan', label: '排剪', done: plans.length > 0, text: plans.length ? `${plans.length} 份建议` : '未跑' },
    { key: 'approve', label: '批准', done: Boolean(approved), text: approved ? '已采纳' : '未批准' },
    { key: 'export', label: '导草稿', done: drafts.length > 0, text: drafts.length ? `${drafts.length} 份` : '未导' },
  ]
  const sep = el('span', 'hint', '·')
  flow.appendChild(sep)
  for (const [i, st] of stages.entries()) {
    const dot = el('button', 'edit-flow-dot')
    dot.style.cssText = 'display:inline-flex;align-items:center;gap:5px;background:none;border:0;'
      + 'padding:2px 4px;cursor:pointer;font-size:11.5px;border-radius:6px'
    dot.title = `点开看「${st.label}」这一步的产物`
    const circle = el('span', null, String(i + 1))
    circle.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;'
      + 'border-radius:50%;font-size:9.5px;font-weight:700;'
      + (st.done
        ? 'background:var(--accent);color:var(--on-accent)'
        : 'background:transparent;color:var(--muted);box-shadow:inset 0 0 0 1px var(--line)')
    dot.appendChild(circle)
    dot.appendChild(el('span', null, st.label))
    dot.appendChild(el('span', 'hint', st.text))
    dot.onclick = () => openStageDrawer(st.key, p, ch, shots)
    flow.appendChild(dot)
    if (i < stages.length - 1) flow.appendChild(el('span', 'hint', '→'))
  }
  for (const item of flow.children) item.style.flexShrink = '0'
  const route = el('select', 'mini-select edit-route-select')
  route.title = '选择本剧集的剪辑路线'
  route.setAttribute('aria-label', '剪辑路线')
  route.style.cssText = 'flex:0 0 142px;width:142px;margin-left:auto'
  for (const r of EDIT_ROUTES) {
    const option = el('option', null, r.label)
    option.value = r.id
    route.appendChild(option)
  }
  route.value = editRouteOf(p, ch)
  route.disabled = !ch || Boolean(state.hyperframesJob?.running)
  route.onchange = () => setEditRoute(route.value)
  bar.appendChild(route)
  return bar
}

async function setEditRoute(value) {
  const p = state.project
  const ch = currentChapter()
  if (!p || !ch) return
  const before = editRouteOf(p, ch)
  ch.editRoute = normalizeEditRoute(value)
  renderToolbar()
  renderCards()
  try {
    const r = await api.editSetRoute(p.id, ch.id, ch.editRoute)
    if (!r?.ok) throw new Error(r?.error || '路线没有保存')
    if (state.project?.id === p.id) {
      await loadAgentTools()
      toast(`本剧集已切到 ${editRouteLabel(ch.editRoute)}`)
    }
  } catch (error) {
    ch.editRoute = before
    renderToolbar()
    renderCards()
    toast(error?.message || String(error), 'error')
  }
}

/**
 * 阶段抽屉（Backlot 的「点阶段圆点开抽屉」+ CLOSE ✕）。
 *
 * 只读：把这一步的产物摊开。要动手就去对应的地方（剪辑建议标签 / 剪辑页按钮）。
 */
function openStageDrawer(key, p, ch, shots) {
  const TITLES = { pick: '选镜', plan: '排剪', approve: '批准', export: '导草稿' }
  const box = el('div', 'modal show')
  const inner = el('div', 'modal-box ask-box')
  inner.style.maxWidth = '620px'

  const head = el('div')
  head.style.cssText = 'display:flex;align-items:center;gap:10px;margin-bottom:8px'
  const h = el('h2', null, `阶段 · ${TITLES[key] || key}`)
  h.style.margin = '0'
  head.appendChild(h)
  head.appendChild(el('span', 'foot-spacer'))
  // CLOSE ✕
  const close = el('button', 'icon-btn', '✕')
  close.title = '关掉（Esc 也行）'
  close.onclick = () => finish()
  head.appendChild(close)
  inner.appendChild(head)

  const body = el('div')
  body.style.cssText = 'max-height:52vh;overflow:auto;font-size:12px;line-height:1.7'
  inner.appendChild(body)

  if (key === 'pick') {
    if (!shots.length) body.appendChild(el('p', 'muted', '这一章还没有出好的视频。先去「视频」标签把镜头生成出来。'))
    else {
      body.appendChild(el('p', 'muted', `${shots.length} 镜有视频，按镜号排好了 —— 导草稿只导这些。`))
      const ul = el('div')
      for (const s of shots) {
        const n = (s.video?.versions ?? []).length
        ul.appendChild(el('div', null, `${s.id} · ${Number(s.duration) || 0}s · ${n} 版`))
      }
      body.appendChild(ul)
    }
  } else if (key === 'plan') {
    const plans = (p.editPlans ?? []).filter((x) => x.chapterId === ch?.id)
    if (!plans.length) {
      body.appendChild(el('p', 'muted', '还没跑过 AI 排剪。去「剪辑建议」标签点「跑一遍剪辑建议」。'))
    } else {
      for (const pl of plans) {
        const sc = pl.score ? ` · 评分 ${pl.score.grade} ${pl.score.total}${pl.score.pass ? '' : '（有硬问题）'}` : ''
        body.appendChild(el('div', null,
          `${pl.id} · 原 ${Math.round(pl.originalSeconds)}s → 建议 ${Math.round(pl.plannedSeconds)}s`
          + ` · 留 ${(pl.decisions ?? []).filter((d) => d.keep !== 'cut').length} 镜${sc}`))
      }
    }
  } else if (key === 'approve') {
    const ap = autoEdlFor(ch)
    if (!ap) {
      body.appendChild(el('p', 'muted', '还没批准任何剪辑决定书。可以在「剪辑建议」卡上点「按这份剪」，或在剪辑页点「按配音自动收镜」。'))
    } else {
      body.appendChild(el('p', null, ap.summary || ''))
      const kept = (ap.edl?.shots ?? []).filter((d) => d.keep === 'keep').length
      const cut = (ap.edl?.shots ?? []).filter((d) => d.keep === 'cut').length
      body.appendChild(el('p', 'muted', `决定书：留 ${kept} 镜 / 砍 ${cut} 镜。导草稿时会按它剪。`))
      const pre = el('pre')
      pre.style.cssText = 'max-height:26vh;overflow:auto;font-size:10.5px;background:var(--mat);padding:8px;border-radius:8px;white-space:pre-wrap'
      pre.textContent = JSON.stringify(ap.edl, null, 1)
      body.appendChild(pre)
    }
  } else if (key === 'export') {
    const drafts = (p.jianyingDrafts ?? []).filter((x) => x.chapterId === ch?.id)
    if (!drafts.length) {
      body.appendChild(el('p', 'muted', '还没导过剪映草稿。在剪辑页点「导剪映草稿（推荐）」。'))
    } else {
      for (const d of drafts) {
        const row = el('div')
        row.style.cssText = 'display:flex;gap:8px;align-items:center;margin:4px 0'
        row.appendChild(el('span', null, `${d.name || '未命名'} · ${Math.round(Number(d.seconds) || 0)}s`))
        row.appendChild(el('span', 'foot-spacer'))
        const open = el('button', 'mini', '打开目录')
        open.onclick = () => api.jianyingOpen(d.dir)
        row.appendChild(open)
        body.appendChild(row)
      }
    }
  }

  const acts = el('div', 'modal-actions')
  const done = el('button', 'btn primary', '关掉')
  done.onclick = () => finish()
  acts.appendChild(done)
  inner.appendChild(acts)
  box.appendChild(inner)
  document.body.appendChild(box)

  let closed = false
  const onKey = (e) => { if (e.key === 'Escape') finish() }
  function finish() {
    if (closed) return
    closed = true
    document.removeEventListener('keydown', onKey)
    box.remove()
  }
  document.addEventListener('keydown', onKey)
  box.onclick = (e) => { if (e.target === box) finish() }
}

/**
 * 波形条（抄 Backlot 的「点波形播旁白」）。
 *
 * 为什么值得画：`<audio controls>` 只告诉你「有声音」，看不出哪里是空的。
 * 一段 6 秒配音如果前 3 秒全是静音，波形一眼就看见；播放器要听一遍才知道。
 * 这也正好和「按配音自动收镜」对上 —— 收的就是波形上那两头的空白。
 *
 * 实现：fetch 音频 → WebAudio decodeAudioData → 取每段峰值 → 画到 canvas。
 * 解不出来（编码不支持 / 跨域 / 文件没了）就**不画**，audio 控件照旧能用 ——
 * 画不出波形不是错误，别让它挡住播音频。
 *
 * @param {HTMLAudioElement} audioEl  已经挂好的播放器（点波形就是操作它）
 * @param {string} url                同一个音频的地址
 */
function waveformBar(audioEl, url) {
  const cv = document.createElement('canvas')
  cv.style.cssText = 'width:100%;height:38px;display:block;cursor:pointer;border-radius:6px;'
    + 'background:var(--mat);margin:6px 0'
  cv.title = '点一下从那里开始播'
  let peaks = null

  // canvas 的 fillStyle **不认 CSS 变量**（写 'var(--accent)' 会被静默忽略，
  // 于是整条波形都是默认黑色，已播/未播看不出区别）。这里在第一次画的时候
  // 把变量解析成真实颜色，之后一直用。
  let colOn = ''
  let colOff = ''
  const readColors = () => {
    if (colOn) return
    try {
      const cs = getComputedStyle(document.body)
      colOn = cs.getPropertyValue('--accent').trim() || '#c2410c'
      colOff = cs.getPropertyValue('--muted').trim() || '#8a8079'
    } catch {
      colOn = colOn || '#c2410c'
      colOff = colOff || '#8a8079'
    }
  }

  const draw = () => {
    // 卡片被重画时这块 canvas 已经不在页面上了：顺手把 resize 监听摘掉，
    // 否则每打开一次配音就多挂一个（翻五十镜就是五十个空转的监听）。
    if (!cv.isConnected) {
      window.removeEventListener('resize', draw)
      return
    }
    readColors()
    const dpr = window.devicePixelRatio || 1
    const w = Math.max(80, cv.clientWidth || 300)
    const h = 38
    cv.width = Math.round(w * dpr)
    cv.height = Math.round(h * dpr)
    const g = cv.getContext('2d')
    if (!g) return
    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, w, h)
    if (!peaks) return
    const n = peaks.length
    const mid = h / 2
    // 已播部分用强调色，剩下用灰 —— 和播放器进度条一个语义
    const dur = Number(audioEl.duration) || 0
    const at = dur > 0 ? (Number(audioEl.currentTime) || 0) / dur : 0
    for (let i = 0; i < n; i++) {
      const x = (i / n) * w
      const v = Math.max(0.02, peaks[i]) * (mid - 2)
      const played = (i / n) <= at
      g.fillStyle = played ? colOn : colOff
      g.globalAlpha = played ? 0.95 : 0.45
      g.fillRect(x, mid - v, Math.max(1, w / n - 0.6), v * 2)
    }
    g.globalAlpha = 1
  }

  cv.onclick = (e) => {
    const r = cv.getBoundingClientRect()
    const p = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width))
    const dur = Number(audioEl.duration) || 0
    if (dur > 0) audioEl.currentTime = p * dur
    audioEl.play?.().catch(() => { /* 自动播放被拦就等用户按播放器 */ })
  }
  audioEl.addEventListener('timeupdate', draw)
  window.addEventListener('resize', draw)

  ;(async () => {
    let ac = null
    try {
      const res = await fetch(url)
      if (!res.ok) return
      const buf = await res.arrayBuffer()
      const AC = window.AudioContext || window.webkitAudioContext
      if (!AC) return
      ac = new AC()
      const decoded = await ac.decodeAudioData(buf)
      const ch = decoded.getChannelData(0)
      const W = 320
      const step = Math.max(1, Math.floor(ch.length / W))
      const out = new Float32Array(W)
      for (let i = 0; i < W; i++) {
        let m = 0
        for (let j = 0; j < step; j++) {
          const v = Math.abs(ch[i * step + j] || 0)
          if (v > m) m = v
        }
        out[i] = m
      }
      peaks = out
      draw()
    } catch {
      // 解不出来就不画：audio 控件还在，不影响听
    } finally {
      // 一定要关：浏览器同时只允许几个 AudioContext，解失败的次数攒够了
      // 后面的波形就全画不出来了（而且不会报错，只是静默失效）。
      try { ac?.close?.() } catch { /* 已经关了 */ }
    }
  })()

  return cv
}

async function autoTrimByVoice() {
  if (!state.project) return
  const ch = currentChapter()
  if (!ch) return toast('先选一章', 'warn')
  if (state.autoTrimming) return toast('上一次还在测，等它跑完（或者点那个「取消」）', 'warn')

  // 跑起来之后工具栏随时会被重画（切章、进度回调），挂在工具栏里会被一起清掉。
  // 所以挂到 body 上、固定在右下角，自己管自己的生死。
  state.autoTrimming = true
  const bar = el('div', 'auto-trim-bar')
  bar.appendChild(el('span', 'hint', '正在逐镜测配音…（一镜几百毫秒）'))
  const stop = el('button', 'btn ghost mini', '取消')
  stop.onclick = async () => {
    stop.disabled = true
    stop.textContent = '正在停…'
    try { await api.editCancelAutoEdl() } catch { /* 主进程没起来就算了 */ }
  }
  bar.appendChild(stop)
  document.body.appendChild(bar)

  let r
  try {
    r = await api.editAutoEdl(state.project.id, ch.id)
  } finally {
    state.autoTrimming = false
    bar.remove()
  }
  if (!r?.ok) {
    const msg = r?.error || '测不了：配音或 ffmpeg 有问题'
    return toast(msg, /取消/.test(msg) ? 'warn' : 'error')
  }
  const d = r.data
  const rep = d?.report
  if (!rep) return toast('没拿到结果', 'error')
  if (!rep.trimmed && !rep.slowed) {
    toast('每镜都已经很紧了，没有可收的尾巴')
    return
  }

  const lines = rep.rows.filter((x) => x.saved > 0).slice(0, 10)
    .map((x) => `${x.id}  ${x.src.toFixed(1)}s → ${x.out.toFixed(1)}s（配音 ${x.speechEnd.toFixed(1)}s 说完）`)
  const more = rep.trimmed > 10 ? `\n…还有 ${rep.trimmed - 10} 镜` : ''
  // 配音比画面长的镜：慢放装下，不然剪映会把台词截断（而且不报错）
  const slow = rep.rows.filter((x) => (x.speed || 1) < 1)
  const slowLines = slow.slice(0, 8)
    .map((x) => `${x.id}  配音 ${x.need.toFixed(1)}s / 画面 ${x.src.toFixed(1)}s → 慢放到 ${x.speed.toFixed(2)}×`)
  const slowMore = slow.length > 8 ? `\n…还有 ${slow.length - 8} 镜` : ''
  const delta = rep.before - rep.after
  const head = `${rep.chapterName}：${rep.before.toFixed(1)}s → ${rep.after.toFixed(1)}s，`
    + (delta >= 0 ? `省 ${delta.toFixed(1)}s。` : `长 ${(-delta).toFixed(1)}s（慢放换来的）。`)
  const yes = await askConfirm({
    title: rep.slowed
      ? `收 ${rep.trimmed} 镜尾巴、慢放 ${rep.slowed} 镜装下长配音？`
      : `收掉 ${rep.trimmed} 镜的尾巴？`,
    desc: head + '\n\n'
      + (lines.length ? `收尾巴：\n${lines.join('\n')}${more}\n\n` : '')
      + (slowLines.length
        ? `慢放（这一镜配音比画面长，不快不慢地放完比切断台词好）：\n${slowLines.join('\n')}${slowMore}\n\n`
        : '')
      + '只改剪辑决定书，视频、配音、字幕一个都不动。'
      + '\n确认后点「导剪映草稿」才会写进草稿。',
    okText: '记下这份决定书',
  })
  if (!yes) return

  const summary = `${rep.before.toFixed(1)}s → ${rep.after.toFixed(1)}s，`
    + (delta >= 0 ? `省 ${delta.toFixed(1)}s` : `长 ${(-delta).toFixed(1)}s`)
    + (rep.slowed ? `，慢放 ${rep.slowed} 镜` : '')
  state.autoEdl = {
    projectId: state.project.id,
    chapterId: ch.id,
    edl: d.edl,
    summary,
  }
  // 「落库」模式才写盘。写失败不影响这次使用，只是关窗后会丢 —— 说清楚。
  const tail = rep.slowed ? `；${rep.slowed} 镜慢放装下长配音` : ''
  if (localStorage.getItem('manju.edlDraft') === 'store') {
    try {
      const w = await api.editSaveDraftEdl(state.project.id, ch.id, { edl: d.edl, summary })
      if (w?.ok) toast(`记下并存进项目了：导草稿时按这份收镜（${summary}）`)
      else toast(`记下了（${summary}），但没存进项目：${w?.error || '写不进去'}`, 'warn')
    } catch (e) {
      toast(`记下了（${summary}），但没存进项目：${e?.message || e}`, 'warn')
    }
  } else {
    toast(`记下了：导草稿时按这份收镜（${summary}${tail}）`)
  }
  renderToolbar()
}

/**
 * HyperFrames 出片：生成工程 → check → render，进度 stage 走 task bar + 剪辑页。
 * 失败不静默：错误留在 state.hyperframesJob.error，剪辑页给出「切回剪映草稿」。
 */
async function runHyperframes(quality, reuseChoice = false) {
  if (!state.project) return
  const ch = currentChapter()
  if (!ch) return toast('先选一章', 'warn')
  if (editRouteOf(state.project, ch) !== 'hyperframes') return toast('先切到 HyperFrames 路线', 'warn')
  if (!quality && !reuseChoice) {
    const pick = await askThreeWay({
      title: 'HyperFrames 出片',
      desc: '本机直接渲染 MP4：字幕/花字/卡片/转场由 HTML 合成，无需打开剪映。\n\n快速草稿（draft）十几秒出片，适合预览；交付成片（delivery）画质更高、耗时更长。',
      aText: '交付成片（delivery）',
      bText: '快速草稿（draft）',
    })
    if (!pick) return
    quality = pick === 'a' ? 'delivery' : 'draft'
  }
  quality = quality === 'delivery' ? 'delivery' : 'draft'
  const release = acquireTask('hyperframes')
  if (!release) return
  const stages = ['生成工程', '校验', '捕获', '编码']
  beginTask('hyperframes', { total: stages.length, title: `HyperFrames 出片 · ${ch.name}` })
  state.hyperframesJob = { running: true, stage: '生成工程', message: '', quality, projectId: state.project.id, chapterId: ch.id, error: '', code: '' }
  renderToolbar()
  renderCards()
  await api.resetCancel?.(state.project.id).catch(() => {})
  updateTask({ message: '生成工程：解析剪辑单并生成 HyperFrames 工程…', index: 0, total: stages.length })
  let lastStage = ''
  const off = api.onProgress((d) => {
    if (!d || d.phase !== 'hyperframes' || d.projectId !== state.project?.id) return
    const idx = Math.max(0, stages.indexOf(d.stage))
    const msg = (d.stage ? d.stage + '：' : '') + (d.message || '')
    updateTask({ message: msg, index: idx, total: stages.length })
    if (state.hyperframesJob && state.hyperframesJob.running) {
      state.hyperframesJob.stage = d.stage || state.hyperframesJob.stage
      state.hyperframesJob.message = d.message || ''
      if (d.stage !== lastStage) { lastStage = d.stage; renderToolbar() }
    }
  })
  let keepFail = false
  try {
    const r = await api.hyperframesRender(state.project.id, ch.id, { quality })
    if (state.task?.canceled) {
      state.hyperframesJob = null
      toast('已取消 HyperFrames 出片', 'info')
      return
    }
    const d = r?.ok ? r.data : { ok: false, error: r?.error || 'HyperFrames 出片失败', code: r?.code || '' }
    if (!d?.ok) {
      if (d?.canceled) {
        state.hyperframesJob = null
        toast('已取消 HyperFrames 出片', 'info')
        return
      }
      const err = d?.error || 'HyperFrames 出片失败'
      state.hyperframesJob = { running: false, stage: d?.stage || state.hyperframesJob?.stage || '', quality, projectId: state.project.id, chapterId: ch.id, error: err, firstError: d?.firstError || err, code: d?.code || '', unavailable: Boolean(d?.unavailable) }
      failTask(err, 'hyperframes')
      keepFail = true
      return
    }
    state.hyperframesJob = null
    await refreshProject()
    toast(`HyperFrames ${quality === 'delivery' ? '交付成片' : '草稿'}好了：${d.relative || d.out}`)
  } catch (e) {
    if (state.task?.canceled) {
      state.hyperframesJob = null
      toast('已取消 HyperFrames 出片', 'info')
      return
    }
    const err = friendly(e) || String(e)
    state.hyperframesJob = { running: false, stage: '', quality, projectId: state.project.id, chapterId: ch.id, error: err, firstError: err, code: '' }
    failTask(err, 'hyperframes')
    keepFail = true
  } finally {
    off()
    release()
    if (!keepFail) endTask()
    renderToolbar()
    renderCards()
  }
}

async function exportJianyingDraft() {
  if (!state.project) return
  const ch = currentChapter()
  if (!ch) return toast('先选一章', 'warn')

  // 刚才点过「按配音自动收镜」就带上那份决定书；否则导出来还是默认「全留 + 叠化」。
  // 只在章节对得上时才用 —— 切了章还拿上一章的 EDL 会直接校验失败。
  const autoEdl = autoEdlFor(ch)?.edl ?? null

  const st = await api.filmStatus(state.project.id, ch.id)
  if (!st.ok) return toast(st.error, 'error')
  if (!st.data.ready) {
    return toast(st.data.total ? `这一章 ${st.data.total} 镜都还没出视频，先把视频出完` : '这一章还没有分镜', 'warn')
  }
  if (st.data.missing?.length) {
    const yes = await askConfirm({
      title: `「${ch.name}」还差 ${st.data.missing.length} 镜没视频`,
      desc: `${st.data.ready} 镜出好了。导出的草稿里只有这 ${st.data.ready} 镜，缺的那几镜不会出现。先导一份吗？`,
      okText: `导 ${st.data.ready} 镜`,
    })
    if (!yes) return
  }

  const jy = await api.jianyingStatus()
  if (!jy?.ok) return toast(jy?.data?.detail || '剪映不可用：先在设置 → 开发者 → 本地服务 里指定剪映目录', 'warn')
  if (jy.data?.running) toast('剪映正开着：建议先关掉它，否则它退出时可能覆盖草稿索引', 'warn')

  const extras = await askJianyingExtras()
  if (!extras) return

  // 写之前先看一眼：会写成什么样、字幕切成几条、有没有镜缺素材。
  // 这一步不落盘，几秒钟的事 —— 比写完发现少了镜再重来便宜得多。
  const pv = await api.jianyingPreview(state.project.id, ch.id, { extras, edl: autoEdl })
  if (!pv?.ok) return toast(pv?.error || '预览失败', 'error')
  const p = pv.data
  const cueLines = (p.cues || []).slice(0, 8)
    .map((c) => `${c.start.toFixed(1)}–${c.end.toFixed(1)}s  ${c.text}`)
  const desc = [
    `草稿名「${p.name}」`,
    `${Math.round(p.seconds)} 秒 · ${p.shots} 镜 · ${p.size.width}×${p.size.height}`,
    `轨道：画面 ${p.tracks.video} / 配音 ${p.tracks.voice} / 字幕 ${p.tracks.text}${p.tracks.bgm ? ` / 配乐 ${p.tracks.bgm}` : ''}`,
    autoEdl ? `按配音收镜：${state.autoEdl.summary}` : '',
    p.cues?.length ? `\n字幕会切成 ${p.cues.length} 条：\n${cueLines.join('\n')}${p.cues.length > 8 ? `\n…还有 ${p.cues.length - 8} 条` : ''}` : '',
    (p.notes || []).length ? `\n提醒：\n${p.notes.map((n) => '· ' + n).join('\n')}` : '',    (p.warns || []).length ? `\n校验提醒：\n${p.warns.map((n) => '· ' + n).join('\n')}` : '',
  ].filter(Boolean).join('\n')

  const go = await askConfirm({ title: '这样写可以吗', desc, okText: '写草稿', cancelText: '再调调' })
  if (!go) return

  const release = acquireTask('film')
  if (!release) return
  beginTask('film', { total: Math.max(4, p.shots || 4), title: `导剪映草稿 · ${ch.name}` })
  const off = api.onProgress((d) => {
    if (d?.message) updateTask({ message: d.message, index: d.index, total: d.total })
  })
  try {
    const r = await api.jianyingExport(state.project.id, ch.id, { extras, edl: autoEdl })
    if (!r.ok) { toast(r.error, 'error'); return }
    const d = r.data
    await refreshProject()
    toast(`草稿写好了：「${d.name}」（${Math.round(d.seconds)}s·${d.placed} 镜）—— 打开剪映在「草稿」里双击它`)
    renderCards()
  } finally {
    off()
    release()
    endTask()
  }
}

/**
 * 跑一遍剪辑通道。
 *
 * 后端把「看画面 → 排剪」串成一次调用，所以这里只点一次：
 * 进度会先走「看画面 N 镜」，再走「排剪」，最后出一张建议卡。
 */
async function deleteEditPlansPicked() {
  const ids = selPlanIds()
  if (!ids.length) { toast('先勾选卡片 —— 只删勾中的剪辑建议', 'warn'); return }
  const ok = await askConfirm({
    title: `删掉这 ${ids.length} 张剪辑建议卡？`,
    desc: '只删「建议」本身 —— 分镜、图片、视频一个都不动。真要按建议删镜头，是另一件事。',
    okText: '删除', danger: true,
  })
  if (!ok) return
  const pid = state.project.id
  const all = state.project.editPlans ?? []
  const keep = all.filter((x) => !ids.includes(String(x?.id || '').trim()))
  // 主进程还没重启时没有 edit:deletePlans 这条 IPC（改了 main.js 必须重启软件）。
  // 用一直都在的通用写项目接口兜底 —— 这样 Ctrl+R 就能删，不用等重启。
  const r = typeof api.editDeletePlans === 'function'
    ? await api.editDeletePlans(pid, ids)
    : await api.patchProject(pid, { editPlans: keep })
  if (!r?.ok) { toast(r?.error || '删除失败', 'error'); return }
  for (const id of ids) state.sel.delete(id)
  await refreshProject()
  toast(`删掉了 ${all.length - keep.length} 张剪辑建议`, 'ok')
}

async function runEditPlan() {
  if (!state.project) return
  const ch = currentChapter()
  if (!ch) return toast('先选一章', 'warn')

  const st = await api.filmStatus(state.project.id, ch.id)
  if (!st.ok) return toast(st.error, 'error')
  if (!st.data.ready) return toast('这一章还没有出好的视频，先出视频再排剪', 'warn')

  // 先确认这条通道真能跑（没配 key 的早说，别等跑到一半才报）
  const cs = await api.editStatus()
  if (cs.ok && !cs.data.ok) return toast(cs.data.reason, 'warn')

  const release = acquireTask('edit-plan')
  if (!release) return
  beginTask('edit-plan', { total: st.data.ready, title: `剪辑 · ${ch.name}` })
  updateTask({ message: '先看画面…' })
  // 后端每看一镜都会带 index/total，走 noteProgress 才变成「[秒s] N/总数 文案」
  const off = api.onProgress((d) => { const msg = d?.message || d?.stage || ''; if (msg) noteProgress(msg, d) })
  let r
  try {
    r = await api.editRun(state.project.id, ch.id, {})
  } finally {
    off(); release(); endTask()
  }
  if (!r.ok) return toast(r.error, 'error')

  await refreshProject()
  openEditPlanModal(r.data.plan, r.data.review)
}

/**
 * 把剪辑建议摊开给人看：每镜怎么处理、为什么。
 * 顺带把「看画面」那一步得到的结论列出来 —— 那是这条建议的依据，
 * 不给出来用户没法判断这建议值不值得听。
 */
function openEditPlanModal(plan, review) {
  enterPane({ type: 'editPlan', planId: plan.id }, `剪辑建议 · ${plan.id}`, { save: false })
  const body = paneBody()
  body.innerHTML = ''

  const head = el('div', 'edit-plan-head')
  const saved = plan.originalSeconds - plan.plannedSeconds
  head.appendChild(el('p', 'edit-plan-sum',
    `原长 ${Math.round(plan.originalSeconds)}s → 建议 ${Math.round(plan.plannedSeconds)}s` +
    (saved > 0 ? `（省下 ${Math.round(saved)}s）` : '') +
    `　目标 ${Math.round(plan.targetSeconds)}s`))
  if (plan.notes) head.appendChild(el('p', 'muted', plan.notes))
  if (review) head.appendChild(el('p', 'muted', `看画面：${review.model || review.providerId} · ${review.results.filter((r) => r.ok).length}/${review.results.length} 镜`))
  body.appendChild(head)

  const list = el('div', 'edit-plan-list')
  for (const d of plan.decisions) {
    const row = el('div', `edit-plan-row${d.keep === 'cut' ? ' cut' : d.keep === 'trim' ? ' trim' : ''}`)
    const top = el('div', 'ep-row-top')
    top.appendChild(el('span', 'ep-id', d.id))
    top.appendChild(el('span', 'ep-name', d.name || ''))
    const badge = d.keep === 'cut' ? '删掉' : d.keep === 'trim' ? `缩到 ${d.seconds}s` : `${d.seconds}s`
    top.appendChild(el('span', 'ep-badge', badge))
    if (d.keep !== 'cut') top.appendChild(el('span', 'ep-trans', d.transition))
    row.appendChild(top)
    if (d.reason) row.appendChild(el('p', 'ep-reason', d.reason))
    list.appendChild(row)
  }
  body.appendChild(list)

  const foot = $('#pane-card').querySelector('.pane-card-actions')
  foot.innerHTML = ''

  // 原始产物（Backlot 的 OPEN FULL ARTIFACT）：
  // 界面上的摘要永远是取舍过的，要复制出去对账、或者怀疑哪里算错了，就得看原样。
  let rawBox = null
  const raw = el('button', 'btn ghost', '看原始 JSON')
  raw.onclick = () => {
    if (rawBox) {
      rawBox.remove()
      rawBox = null
      raw.textContent = '看原始 JSON'
      return
    }
    rawBox = el('pre')
    rawBox.style.cssText = 'max-height:44vh;overflow:auto;font-size:11px;line-height:1.55;'
      + 'background:var(--mat);padding:10px;border-radius:8px;white-space:pre-wrap;word-break:break-all;margin-top:10px'
    rawBox.textContent = JSON.stringify(plan, null, 2)
    body.appendChild(rawBox)
    raw.textContent = '收起原始 JSON'
    rawBox.scrollIntoView({ block: 'nearest' })
  }
  foot.appendChild(raw)

  // 采纳（闸门）：这条链是「建议 → 人点头 → 决定书 → 导草稿」，
  // 少了这一步，AI 排剪出来的东西永远只是卡片（见 edlFromPlan 顶部注释）。
  const adopt = el('button', 'btn primary', '按这份剪')
  adopt.onclick = async () => {
    exitPane()
    await adoptEditPlan(plan)
  }
  foot.appendChild(adopt)

  const back = el('button', 'btn ghost', '看完了，返回')
  back.onclick = () => exitPane()
  foot.appendChild(back)
}

/**
 * 批量重写剧本/台词卡（剧本页那两个「重新生成」按钮）。
 *
 * 为什么要有它：按钮一直都在，但处理函数从来没写 —— 点下去是
 * 调一个不存在的函数，抛 ReferenceError，界面上什么都不会发生（静默失败）。
 *
 * @param {'script'|'lines'} tab
 * @param {boolean} allSelected true = 整章全部镜，false = 只做勾选的
 */
async function regenSelected(tab, allSelected = false) {
  if (!state.project) return
  const label = tab === 'lines' ? '台词' : '剧本'
  const shots = chapterShots()
  if (!shots.length) return toast('这一章还没有分镜', 'warn')

  const picked = selShotIds(shots)
  const ids = allSelected ? shots.map((s) => s.id) : picked
  if (!ids.length) return toast('先勾选要重写哪几镜', 'warn')

  // 一次跑十几镜要几十秒，让人能看见进度、能中途取消
  const release = acquireTask('regen')
  if (!release) return
  beginTask('regen', { total: ids.length, title: `重写${label}（${ids.length} 镜）` })

  let ok = 0
  const failed = []
  try {
    for (const [i, id] of ids.entries()) {
      if (state.task?.canceled) break
      updateTask({ index: i, message: `正在重写 ${id}（${i + 1}/${ids.length}）` })
      try {
        const r = tab === 'lines'
          ? await api.regenLines(state.project.id, id, '')
          : await api.regenScript(state.project.id, id, '')
        if (r.ok) ok++
        else failed.push({ id, error: r.error })
      } catch (e) {
        failed.push({ id, error: friendly(e) })
      }
    }
  } finally {
    release()
    const canceled = state.task?.canceled
    endTask()
    await refreshProject()
    if (failed.length) {
      toast(`重写完 ${ok}/${ids.length}，失败 ${failed.length} 镜`, 'warn')
      showFailures(failed, 'regen')
    } else if (canceled) {
      toast(`已取消，完成 ${ok} 镜`, 'warn')
    } else {
      toast(`${ids.length} 镜的${label}都重写好了`, 'info')
    }
  }
}

/** 剧本标签「生成台词卡」：选中的没台词分镜 → 各建一张新台词卡（纯手动，不调 AI）。 */
async function runCreateLinesCard(shots) {
  if (!state.project) return
  // 只把「没台词 + 填了心里话」的镜递过去；后端 plan 还会再挡一次，双保险。
  const ids = selShotIds(shots).filter((id) => {
    const s = shots.find((x) => x.id === id)
    return s && !(s.lines ?? []).some((l) => String(l.text || '').trim())
      && String(s.scriptLinesText || '').trim()
  })
  if (!ids.length) {
    toast('先勾选没有台词、且在剧本卡里填了心里话的分镜', 'warn')
    return
  }
  const r = await api.createLinesCardFromScript(state.project.id, ids)
  if (!r.ok) { toast(r.error, 'error'); return }
  await refreshProject()
  const d = r.data || {}
  if (d.skipped?.length) {
    toast(`生成了 ${d.created} 张台词卡，${d.skipped.length} 镜跳过（已有台词或没填字，没动它们）`, 'warn')
  } else {
    toast(`生成了 ${d.created} 张台词卡，去「台词」页补说话人`, 'info')
  }
}

// ============================================================ 台词页：只对勾中的卡片生效
//
// 用户 m10903 拍板：台词页这五个按钮一律按「勾中的卡片」干活，一张都没勾就提示，
// 不擅自对整章动手。原来的「生成台词」跑整章、「删除台词」其实是删整镜，
// 名不副实 —— 这里全部重做成按选中卡片、各管一段。

/** 勾中的台词卡；一张都没勾就提示并返回 null。 */
function pickedLinesCards(speak) {
  const ids = selShotIds(speak)
  if (!ids.length) {
    toast('先勾选卡片 —— 这几个按钮只对勾中的卡片生效', 'warn')
    return null
  }
  return speak.filter((s) => ids.includes(s.id))
}

/** 生成台词：勾中的镜逐镜重写（有旧台词也覆盖）。 */
async function runLinesPicked(speak) {
  if (!state.project) return
  const targets = pickedLinesCards(speak)
  if (!targets) return
  const release = acquireTask('regen')
  if (!release) return
  const id = state.project.id
  beginTask('regen', { total: targets.length, title: `生成台词（${targets.length} 镜）` })
  let ok = 0
  const failed = []
  try {
    for (const [i, s] of targets.entries()) {
      if (state.task?.canceled) break
      updateTask({ index: i, message: `正在写台词 ${s.id}（${i + 1}/${targets.length}）` })
      try {
        const r = await api.regenLines(id, s.id, '')
        if (r.ok) ok++
        else failed.push({ id: s.id, error: r.error })
      } catch (e) {
        failed.push({ id: s.id, error: friendly(e) })
      }
    }
  } finally {
    release()
    const canceled = state.task?.canceled
    endTask()
    await refreshProject()
    if (failed.length) {
      toast(`写好了 ${ok}/${targets.length}，失败 ${failed.length} 镜`, 'warn')
      showFailures(failed, 'regen')
    } else if (canceled) toast(`已取消，完成 ${ok} 镜`, 'warn')
    else toast(`${targets.length} 镜的台词都写好了`)
  }
}

/** 生成语气：整章读一遍，逐句把语气填进台词卡（只填 emotion，不动台词）。 */
async function runEmotionsPicked() {
  if (!state.project) return
  const ids = state.chapterId ? [state.chapterId] : []
  return runEmotionsForChapters(ids)
}

/** 生成语气（选中章）：勾几章跑几章，按章串行。 */
async function runEmotionsForSelectedChapters() {
  const picked = selChapterIds()
  const ids = picked.length ? picked : (state.chapterId ? [state.chapterId] : [])
  return runEmotionsForChapters(ids)
}

async function runEmotionsForChapters(chapterIds) {
  const p = state.project
  if (!p) return
  const ids = (chapterIds || []).filter(Boolean)
  if (!ids.length) return toast('先选一章', 'warn')
  const release = acquireTask('regen')
  if (!release) return
  beginTask('regen', { total: ids.length, title: `生成语气（${ids.length} 章）` })
  let filled = 0
  let shots = 0
  const failed = []
  try {
    for (const [i, chId] of ids.entries()) {
      if (state.task?.canceled) break
      const ch = (p.chapters ?? []).find((c) => c.id === chId)
      updateTask({ index: i, message: `「${ch?.name || chId}」逐句推断语气（${i + 1}/${ids.length}）` })
      try {
        const r = await api.genLineEmotions(p.id, chId)
        if (r.ok) {
          filled += Number(r.data?.filled) || 0
          shots += Number(r.data?.shots) || 0
        } else failed.push({ id: ch?.name || chId, error: r.error })
      } catch (e) {
        failed.push({ id: ch?.name || chId, error: friendly(e) })
      }
    }
  } finally {
    release()
    const canceled = state.task?.canceled
    endTask()
    await refreshProject()
    if (failed.length) {
      toast(`填好 ${filled} 句，${failed.length} 章失败`, 'warn')
      showFailures(failed, 'regen')
    } else if (canceled) toast(`已取消，填好 ${filled} 句`, 'warn')
    else toast(`填好 ${filled} 句语气（${shots} 镜）`)
  }
}

/**
 * 「一键优化」批量：把收集好的 target 逐个（串行、一次一张）送本地 ComfyUI 放大+锐化。
 *
 * 单张失败记进清单继续下一张；每张的覆盖动作在后端 optimizeOneImage 里已完成，
 * 这里只在末尾刷新一次界面，避免逐张重绘把进度条冲掉。
 * 失败只 toast 汇总，不走 showFailures —— 它的「重跑」按钮会打到重出图 API。
 */
async function runOptimizeTargets(targets, label) {
  const p = state.project
  if (!p) return
  const list = (targets || []).filter(Boolean)
  if (!list.length) return toast('选中的卡里没有可优化的图（先出图，或勾几张有图的）', 'warn')
  const release = acquireTask('enhance')
  if (!release) return
  beginTask('enhance', { total: list.length, title: `${label}（${list.length} 张）` })
  let done = 0
  const failed = []
  try {
    for (const [i, t] of list.entries()) {
      if (state.task?.canceled) break
      updateTask({ index: i, message: `优化 ${t.label}（${i + 1}/${list.length}）` })
      try {
        const r = await api.optimizeOne(p.id, t.target)
        if (r.ok) done += 1
        else failed.push({ id: t.label, error: r.error })
      } catch (e) {
        failed.push({ id: t.label, error: friendly(e) })
      }
    }
  } finally {
    release()
    const canceled = state.task?.canceled
    endTask()
    await refreshProject()
    if (failed.length) {
      const head = failed.slice(0, 3).map((f) => `${f.id}：${f.error}`).join('；')
      toast(`优化好 ${done} 张，${failed.length} 张失败。${head}`, 'warn')
    } else if (canceled) {
      toast(`已取消，优化好 ${done} 张`, 'warn')
    } else {
      toast(`优化好 ${done} 张（2 倍放大 + 轻度锐化，旧版留着可回退）`)
    }
  }
}

/** 角色页「一键优化」：选中角色 × ['full','showcase']，没图的视图跳过。 */
function runOptimizeChars() {
  const p = state.project
  if (!p) return
  const all = p.characters ?? []
  const targets = []
  for (const id of selCharIds()) {
    const ch = all.find((c) => c.id === id)
    if (!ch) continue
    for (const view of ['full', 'showcase']) {
      if (!charViewFile(ch, view)) continue
      targets.push({ label: `${ch.name || ch.id}·${view}`, target: { kind: 'character', characterId: id, view } })
    }
  }
  return runOptimizeTargets(targets, '一键优化角色图')
}

/** 图片页「一键优化」：选中分镜里有图的镜。 */
function runOptimizeShots() {
  const p = state.project
  if (!p) return
  const shots = chapterShots(p)
  const want = new Set(selShotIds(shots))
  const targets = []
  for (const s of shots) {
    if (!want.has(s.id)) continue
    const f = s.image?.versions?.find((v) => v.n === s.image?.current)?.file
    if (!f) continue
    targets.push({ label: s.id, target: { kind: 'shot', shotId: s.id } })
  }
  return runOptimizeTargets(targets, '一键优化分镜图')
}

/**
 * 整章配音（MOSS）：按角色分组，一组只加载一次模型。
 * 逐句合成对云端通道没问题，对本地一次性 CLI 太慢 —— 所以单独走一条批量路径。
 */
async function runChapterAudioMoss() {
  const ch = currentChapter()
  if (!ch) return toast('还没有章节', 'warn')
  const opts = mossProviders()
  if (!opts.length) return toast('没有 MOSS 通道', 'warn')
  const r = await withProgress(
    'audio',
    'MOSS 整章配音',
    '正在准备这一章的台词…',
    () => api.mossChapterAudio(state.project.id, ch.id, { providerId: opts[0].id }),
  )
  if (!r.ok) return toast(r.error, 'error')
  const list = Array.isArray(r.data) ? r.data : []
  const bad = list.filter((x) => !x.ok)
  await refreshProject()
  if (bad.length) {
    return toast(`配好 ${list.length - bad.length} 镜，失败 ${bad.length} 镜：${bad[0].error || '没说原因'}`, 'warn')
  }
  toast(`这一章 ${list.length} 镜配好了`)
}

/** 生成音频：勾中的镜逐镜重配（已有也重出）。额度不够时会暂停，沿用 runAudios 那套。 */
async function runAudiosPicked(speak) {
  const targets = pickedLinesCards(speak)
  if (!targets) return
  return runAudios(targets.map((s) => s.id))
}

/** 生成字幕：勾中的镜逐镜重算字幕卡 + .srt（已有也重算）。 */
async function runSubtitlesPicked(speak) {
  if (!state.project) return
  const targets = pickedLinesCards(speak)
  if (!targets) return
  const release = acquireTask('subtitle')
  if (!release) return
  const id = state.project.id
  beginTask('subtitle', { total: targets.length, title: `生成字幕（${targets.length} 镜）` })
  let ok = 0
  const failed = []
  try {
    for (const [i, s] of targets.entries()) {
      if (state.task?.canceled) break
      updateTask({ index: i, message: `正在算字幕 ${s.id}（${i + 1}/${targets.length}）` })
      try {
        const r = await api.subtitleRegen(id, s.id)
        if (r.ok) ok++
        else failed.push({ id: s.id, error: r.error })
      } catch (e) {
        failed.push({ id: s.id, error: friendly(e) })
      }
    }
  } finally {
    release()
    const canceled = state.task?.canceled
    endTask()
    await refreshProject()
    if (failed.length) {
      toast(`算好了 ${ok}/${targets.length}，失败 ${failed.length} 镜`, 'warn')
      showFailures(failed, 'subtitle')
    } else if (canceled) toast(`已取消，完成 ${ok} 镜`, 'warn')
    else toast(`${targets.length} 镜的字幕都算好了，.srt 已存进 subtitles/`)
  }
}

/** 删除台词：台词 + 音频 + 字幕三段一起清空，镜头和它的图/视频保留。 */
async function clearLinesPicked(speak) {
  if (!state.project) return
  const targets = pickedLinesCards(speak)
  if (!targets) return
  const yes = await askConfirm({
    title: `清空这 ${targets.length} 张台词卡？`,
    desc: '台词、音频、字幕三段都会清空，磁盘上这一镜的音频和 .srt 也会删掉。镜头本身保留，图/视频不动。',
    okText: '清空',
    danger: true,
  })
  if (!yes) return
  const r = await withProgress('clearLines', '清空台词卡', '正在清空…',
    () => api.clearLinesCard(state.project.id, targets.map((s) => s.id)))
  if (!r.ok) return toast(r.error, 'error')
  await refreshProject()
  toast(`清空了 ${r.data?.cleared ?? targets.length} 张台词卡（镜头还在）`)
}

/** 导出这一章：只把勾中卡片的音频 + 字幕 .srt 导到用户自选文件夹。 */
async function exportLinesSelected(speak) {
  if (!state.project) return
  const targets = pickedLinesCards(speak)
  if (!targets) return
  const r = await api.exportLinesSelected(state.project.id, targets.map((s) => s.id))
  if (!r.ok) return toast(r.error, 'error')
  if (r.data?.canceled) return
  if (!r.data?.count) return toast('勾中的卡片还没有音频和字幕，没东西可导', 'warn')
  toast(`导出了 ${r.data.count} 个文件到 ${r.data.dir}`)
  api.showItem(r.data.dir)
}

async function regenCard(tab, shotId) {
  if (!state.project) return
  const id = state.project.id
  if (tab === 'script' || tab === 'lines') {
    const r = await withProgress('script', `${shotId} 重新生成`, '正在重写…',
      () => (tab === 'script' ? api.regenScript(id, shotId, '') : api.regenLines(id, shotId, '')))
    if (!r.ok) return toast(r.error, 'error')
    await refreshProject()
    toast(`${shotId} 出了新一版`)
    return
  }
  if (tab === 'image') {
    const refViews = await askShotRefViews([shotId])
    if (refViews === null) return
    const r = await withProgress('image', `${shotId} 重新出图`, `正在重画 ${shotId}…`,
      () => api.shotImage(id, shotId, { refViews }))
    if (!r.ok) return toast(r.error, 'error')
    await refreshProject()
    toast(`${shotId} 出了新一版`)
    return
  }
  if (tab === 'video') {
    const r = await withProgress('video', `${shotId} 重新出视频`, `正在重出 ${shotId} 的视频…一镜约 3 分钟`,
      () => api.shotVideo(id, shotId, {}))
    if (!r.ok) return toast(r.error, 'error')
    await refreshProject()
    toast(`${shotId} 出了新一版`)
    return
  }
  if (tab === 'audio') {
    const refCharacters = await askVoiceRefPick([shotId])
    if (refCharacters === null) return
    const r = await withProgress('audio', `${shotId} 重新配音`, `正在重配 ${shotId}…`,
      () => api.shotAudio(id, shotId, refCharacters.length ? { refCharacters } : {}))
    if (!r.ok) return toast(r.error, 'error')
    await refreshProject()
    toast(`${shotId} 出了新一版`)
    return
  }
  toast('这一类的重新生成还没接', 'info')
}

async function downloadCard(tab, shotId) {
  const shot = state.project?.shots?.find((s) => s.id === shotId)
  if (!shot) return
  const card = cardOf(shot, tab)
  const f = curFile(card)
  if (!f) return toast('还没有文件', 'error')
  const name = `${shot.id}${shot.name ? '-' + shot.name : ''}${f.slice(f.lastIndexOf('.'))}`
  const r = await api.download(state.project.id, f, name)
  if (!r.ok) return toast(r.error, 'error')
  if (r.data?.canceled) return
  toast(`存到 ${r.data.path}`)
}

async function downloadSrt(shotId, rel) {
  const shot = state.project?.shots?.find((s) => s.id === shotId)
  const name = `${shotId}${shot?.name ? '-' + shot.name : ''}.srt`
  const r = await api.download(state.project.id, rel, name)
  if (!r.ok) return toast(r.error, 'error')
  if (r.data?.canceled) return
  toast(`字幕存到 ${r.data.path}`)
}

/**
 * 下载角色的**一张**视图。
 * 和 downloadCharacter（一次存这个角色的全部视图）区分开：那个要选目录，
 * 这个是单张直接弹保存框，适合「只要这一张」的场景。
 */
async function downloadOneView(ch, view, file) {
  if (!file) return toast('这张还没有生成', 'warn')
  const ext = file.slice(file.lastIndexOf('.'))
  const r = await api.download(state.project.id, file, `${ch.name}-${view.label}${ext}`, '')
  if (!r.ok) return toast(r.error, 'error')
  if (r.data?.canceled) return
  toast(`存好了：${ch.name}-${view.label}${ext}`, 'info')
}

/**
 * 下载**勾中的角色**的全身图：勾一个就下这个角色的一张，勾三个就下三张。
 * 全部塞进同一次选的目录里（文件名带角色名，不会互相覆盖）。
 */
async function downloadSelectedCharacterViews() {
  const all = state.project?.characters ?? []
  const want = new Set(selCharIds())
  const chs = all.filter((c) => want.has(c.id))
  if (!chs.length) return toast('先勾选角色，再点下载', 'warn')
  const total = chs.reduce((n, c) => n + CHAR_VIEWS.filter((v) => charViewFile(c, v.key)).length, 0)
  if (!total) return toast('选中的角色都还没有视图', 'warn')

  const dir = await api.pickFolder()
  if (!dir.ok) return toast(dir.error, 'error')
  if (dir.data?.canceled) return

  let n = 0
  for (const ch of chs) {
    for (const v of CHAR_VIEWS) {
      const f = charViewFile(ch, v.key)
      if (!f) continue
      const ext = f.slice(f.lastIndexOf('.'))
      const r = await api.download(state.project.id, f, `${ch.name}-${v.label}${ext}`, dir.data.path)
      if (r.ok && !r.data?.canceled) n++
    }
  }
  toast(`存了 ${n} 张（${chs.length} 个角色）到 ${dir.data.path}`, 'info')
}

async function downloadCharacter(characterId) {
  const ch = (state.project?.characters ?? []).find((c) => c.id === characterId)
  if (!ch) return
  const list = CHAR_VIEWS.map((v) => ({ label: v.label, file: charViewFile(ch, v.key) })).filter((x) => x.file)
  if (!list.length) return toast('还没有视图', 'error')
  // 一次把有的视图都存出去，用户挑目录只需点一次。
  const dir = await api.pickFolder()
  if (!dir.ok) return toast(dir.error, 'error')
  if (dir.data?.canceled) return
  let n = 0
  for (const v of list) {
    const ext = v.file.slice(v.file.lastIndexOf('.'))
    const r = await api.download(state.project.id, v.file, `${ch.name}-${v.label}${ext}`, dir.data.path)
    if (r.ok && !r.data?.canceled) n++
  }
  toast(`存了 ${n} 张到 ${dir.data.path}`)
}

/** C2：把某一版的图换成这一镜的定稿。 */
async function useImageVersion(shotId, n) {
  if (!state.project) return
  const r = await api.cardVersion(state.project.id, shotId, 'image', n)
  if (!r.ok) return toast(r.error, 'error')
  await refreshProject()
  toast(`${shotId} 定稿换成 v${n}`)
}

async function switchCardVersion(tab, shotId, n) {
  const id = state.project.id
  const type = tab === 'lines' ? 'lines' : tab
  const r = await api.cardVersion(id, shotId, type, n)
  if (!r.ok) return toast(r.error, 'error')
  await refreshProject()
  if (state.modal) openCardModal(tab, shotId)
}

// ==================================================================== 卡牌弹层

const ASPECTS = ['16:9', '9:16', '1:1', '4:3', '3:4', '2.35:1']

/** 项目设置：画幅 / 风格 / 目标时长。导入的 TXT 项目也走这里改。 */
function openProjectModal() {
  const p = state.project
  if (!p) return
  state.modal = { type: 'project' }

  $('#card-modal-title').textContent = `项目设置${p.chapters?.length > 1 ? '（本章）' : ''}`
  const sel = $('#card-version-select')
  sel.innerHTML = ''
  sel.style.display = 'none'
  sel.onchange = null
  $('#btn-card-download').style.display = 'none'
  $('#btn-card-regen').style.display = 'none'
  $('#btn-card-save').style.display = ''

  const ch = currentChapter()
  const multi = (p.chapters?.length ?? 0) > 1
  // enterPane() 会清空 #pane-body —— 必须先调它再写表单。
  enterPane({ type: 'project' }, '项目设置', { save: true })
  const body = paneBody()
  body.innerHTML = ''
  const box = el('div', 'edit-form')

  // 项目名称：原来卡片上的铅笔是重命名，改成项目管理后把改名挪到这里
  const titleWrap = el('label', 'form-row')
  titleWrap.appendChild(el('span', 'form-label', '项目名称'))
  const titleInp = el('input', 'f-pj-title')
  titleInp.type = 'text'
  titleInp.value = p.title || p.id
  titleWrap.appendChild(titleInp)
  box.appendChild(titleWrap)

  // 画幅
  const aWrap = el('label', 'form-row')
  aWrap.appendChild(el('span', 'form-label', '画幅'))
  const aSel = el('select', 'f-pj-aspect')
  for (const a of ASPECTS) {
    const o = el('option')
    o.value = a
    o.textContent = a
    aSel.appendChild(o)
  }
  aSel.value = p.aspectRatio || '16:9'
  aWrap.appendChild(aSel)
  box.appendChild(aWrap)

  // 风格
  const sWrap = el('label', 'form-row')
  sWrap.appendChild(el('span', 'form-label', '画风'))
  const sSel = el('select', 'f-pj-style')
  for (const s of state.styles) {
    const o = el('option')
    o.value = s.id
    o.textContent = s.label
    sSel.appendChild(o)
  }
  sSel.value = p.style || 'cel'
  sWrap.appendChild(sSel)
  box.appendChild(sWrap)

  // 分镜画风（2026-11-13 用户要求）：分镜图单独一套画风，不跟人物卡走。
  // 人物卡是纯底立绘，分镜是带场景的画面 —— 硬用同一套取舍，出来会「同一部剧两种画风」。
  // 留空＝跟项目画风，行为和以前完全一样。
  const shotWrap = el('label', 'form-row')
  shotWrap.appendChild(el('span', 'form-label', '分镜画风'))
  const shotSel = el('select', 'f-pj-shot-style')
  const followOpt = el('option')
  followOpt.value = ''
  followOpt.textContent = `跟项目画风（${styleLabel(p.style || 'cel')}）`
  shotSel.appendChild(followOpt)
  for (const s of state.styles) {
    const o = el('option')
    o.value = s.id
    o.textContent = s.label
    shotSel.appendChild(o)
  }
  shotSel.value = p.shotStyle || ''
  shotWrap.appendChild(shotSel)
  box.appendChild(shotWrap)

  // 分镜基调（2026-11-13 二次修正）：这里只写「年代 + 质感」，不写具体地点。
  // 地点由 core/shot-scene.js 按每张分镜卡的 visualZh 自动判定 —— 沈月回家之后
  // 是院子/屋里/浴室/厨房，不能再把整章都钉死在小卖部里。
  const sceneWrap = el('label', 'form-row')
  sceneWrap.appendChild(el('span', 'form-label', '分镜基调（年代/质感）'))
  const sceneInp = el('input', 'f-pj-scene')
  sceneInp.type = 'text'
  sceneInp.placeholder = '例：1990s-2000s small-town China, worn everyday textures, natural daylight'
  sceneInp.value = String(p.shotScene || '')
  sceneWrap.appendChild(sceneInp)
  box.appendChild(sceneWrap)
  const sceneHint = el('div', 'form-hint', '只写年代和画面质感，别写具体地点 —— 每张分镜的地点会按分镜卡内容自动判定（小卖部 / 院子 / 屋里 / 浴室 / 厨房）。留空＝用默认基调。')
  box.appendChild(sceneHint)

  // 管理风格按钮（画风下拉旁，进入风格管理页）
  const mWrap = el('label', 'form-row')
  mWrap.appendChild(el('span', 'form-label', ''))
  const mgr = el('button', 'btn ghost', '管理风格')
  mgr.type = 'button'
  mgr.onclick = () => openStyleManager()
  mWrap.appendChild(mgr)
  box.appendChild(mWrap)

  // 目标时长
  const dWrap = el('label', 'form-row')
  dWrap.appendChild(el('span', 'form-label', multi ? '这一章的目标时长（秒）' : '目标时长（秒）'))
  const dIn = el('input', 'f-pj-duration')
  dIn.type = 'number'
  dIn.min = '10'
  dIn.max = '1200'
  dIn.step = '5'
  dIn.value = String((ch?.duration || p.duration || 60))
  dWrap.appendChild(dIn)
  box.appendChild(dWrap)

  box.appendChild(el('p', 'muted', multi
    ? '画幅和画风对整个项目生效；目标时长只改当前这一章。'
    : '画幅、画风、目标时长都对这个项目生效。'))
  body.appendChild(box)
}


// ==================================================================== 风格管理

/** 这段文字里有没有中文（决定要不要显示出图前自动翻译的状态）。 */
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/
function hasCjkText(t) { return CJK_RE.test(String(t || '')) }

/** 风格字段清单：名字 + 六个编辑字段。emoji 单独一个短输入框。 */
const STYLE_FIELDS = [
  ['st-label', '名字', 'input'],
  ['st-emoji', '图标', 'input'],
  ['st-desc', '描述', 'input'],
  ['st-recommend', '推荐模型', 'input'],
  ['st-tip', '小提示', 'input'],
  ['st-positive', '正向提示词', 'textarea'],
  ['st-negative', '负向提示词', 'textarea'],
]

/** 编辑框里的灰字提示：告诉用户 tag 怎么写，别只给一个空框。 */
const STYLE_PLACEHOLDER = {
  label: '风格名字（下拉里显示这一栏）',
  emoji: '一个 emoji，例如 🎨',
  desc: '一句话说清这套画风是什么',
  recommend: '例如：SDXL 二次元底模',
  tip: '这套画风的坑在哪、怎么避',
  positive: '写中文或英文都行，逗号分隔。例：柔光、干净线条、2D 插画；也可以写 soft lighting, clean lineart, 2d illustration',
  negative: '写中文或英文都行，逗号分隔。例：照片写实、3D 渲染、模糊；也可以写 photorealistic, 3d render, blurry',
}

/**
 * 风格管理页：占中栏，编辑全局风格（config.json 的 styles 段）。
 * 数据结构：{ removed: [内置id], overrides: {id: 部分字段}, added: {id: 全字段} }
 * - 内置的能改名字 / 提示词（存 overrides）、能删（进 removed，标记隐藏）、能恢复。
 * - 新建的存 added，id 用 custom_ 前缀永不撞内置。
 * - 点「保存」写盘；点「恢复默认」一键清空三段。
 */
async function openStyleManager(opts = {}) {
  // mount = 设置抽屉里的「风格管理」标签页；不传就还是中栏卡片（项目设置里那个按钮）。
  const mount = opts.mount || null
  // 画风锁配置 + 动效风格索引一起取，后者只读、走独立 IPC，不混进 styles 三段。
  const [res, mgRes] = await Promise.all([
    api.getStylesConfig().catch(() => null),
    api.listMgStyles({ limit: 200 }).catch(() => null),
  ])
  if (!res?.ok) return toast(res?.error || '读风格配置失败', 'error')
  const cfg = res.data
  // 内存里维护可编辑状态；点删除/恢复/新建后重渲染，但改动只在点「保存」时写盘。
  const removed = new Set(cfg.removed || [])
  const overrides = { ...(cfg.overrides || {}) }
  const added = { ...(cfg.added || {}) }
  // 彻底删除：purged 里的内置风格连「已删除」区都不出现，只能靠「恢复默认」回来。
  const purged = new Set(cfg.purged || [])
  const builtins = cfg.builtins || []
  // 中文画风的英文译文状态（出图前自动翻，这里只做展示与手动重翻）
  let i18nMap = {}
  const loadI18n = async () => {
    const r = await api.getStylesI18n().catch(() => null)
    if (r?.ok && r.data) i18nMap = r.data.map || {}
  }
  await loadI18n()

  const full = (id, base) => ({ ...base, ...(overrides[id] || {}) })

  if (mount) {
    mount.innerHTML = ''
    mount.appendChild(el('div', 'style-mgr-body'))
  } else {
    enterPane({ type: 'stylemanager' }, '风格管理', { save: false })
  }
  const body = () => mount ? mount.querySelector('.style-mgr-body') : paneBody()
  // 设置抽屉里按钮放在标题行右侧；中栏入口还是用卡片底部那条
  const actions = mount ? $('#style-mgr-actions') : $('#pane-card').querySelector('.pane-card-actions')

  // 折叠状态：展开的风格 id 集合。只存内存，重进页面重置（默认全收起）。
  const expanded = new Set()

  // ---- 动效风格区块（代码动画施工说明，独立轴；可增删改）----
  // 注意：这一区的行用 mg-* 类名，绝不复用 style-item / style-item-id：
  // 下面 persist() 靠 .style-item + .style-item-id 抓取可编辑风格，混用会把动效行误读进 styles 写盘。
  // 用户层（removed/purged/overrides/added）跟出图画风那套完全分开，存在 config.json 的 mgStyles 段；
  // 施工说明正文由主进程写进 userdata/mg-style-docs/，不进 config.json。
  const mgItems = Array.isArray(mgRes?.data) ? mgRes.data : []
  const mgRemoved = new Set()
  const mgPurged = new Set()
  const mgOverrides = {}
  const mgAdded = {}
  const mgBuiltins = []
  let mgQuery = ''
  let mgSeries = ''
  const mgExpanded = new Set()
  const mgCache = new Map()   // id -> 施工说明原文（展开时懒加载）
  const mgLoading = new Set() // 正在加载的 id，避免重复触发
  const mgSeriesList = []
  for (const e of mgItems) {
    if (!mgSeriesList.some(([id]) => id === e.series)) mgSeriesList.push([e.series, e.seriesName])
  }

  /** 从主进程取动效风格的用户层 + 内置原始条目，灌进上面几个容器。 */
  async function loadMgConfig() {
    try {
      const r = await api.getMgStylesConfig()
      if (!r?.ok) return
      const d = r.data || {}
      mgRemoved.clear(); for (const id of d.removed || []) mgRemoved.add(id)
      mgPurged.clear();  for (const id of d.purged  || []) mgPurged.add(id)
      for (const k in mgOverrides) delete mgOverrides[k]
      for (const k in mgAdded) delete mgAdded[k]
      Object.assign(mgOverrides, d.overrides || {})
      Object.assign(mgAdded, d.added || {})
      mgBuiltins.length = 0
      for (const b of d.builtins || []) mgBuiltins.push(b)
    } catch (err) {
      toast('读动效风格配置失败：' + (err?.message || err), 'error')
    }
  }

  /** 合并后的生效表（内置 → 去 removed/purged → overrides 覆盖 → added 追加）。 */
  function mgResolved() {
    const out = new Map()
    for (const b of mgBuiltins.length ? mgBuiltins : mgItems) {
      if (mgRemoved.has(b.id) || mgPurged.has(b.id)) continue
      out.set(b.id, { ...b })
    }
    for (const [id, patch] of Object.entries(mgOverrides)) {
      const cur = out.get(id)
      if (cur) out.set(id, { ...cur, ...patch, id })
    }
    for (const [id, full] of Object.entries(mgAdded)) {
      out.set(id, {
        id, series: 'CUSTOM', seriesName: '自定义', name: id, category: '',
        description: '', fit: '', tags: [], summary: '', doc: '', hasStillUpstream: false,
        ...full, id, custom: true,
      })
    }
    return [...out.values()]
  }

  function mgSummaryOf(e) {
    const s = String(e.summary || '').trim()
    if (s) return s
    const d = String(e.description || '').trim()
    const f = String(e.fit || '').trim()
    return f ? d + (d ? '；' : '') + '适合：' + f : d
  }

  /** 内存 → 写盘（施工说明正文随 map 一起交给主进程，它负责落 .md）。 */
  async function mgPersist({ quiet = false } = {}) {
    for (const id of Object.keys(mgOverrides)) {
      if (!Object.keys(mgOverrides[id]).length) delete mgOverrides[id]
    }
    for (const id of Object.keys(mgAdded)) {
      if (!String(mgAdded[id].name || '').trim()) delete mgAdded[id]
    }
    const map = {
      removed: [...mgRemoved],
      purged: [...mgPurged],
      overrides: { ...mgOverrides },
      added: { ...mgAdded },
    }
    const r = await api.saveMgStyles(map)
    if (!r?.ok) { toast(r?.error || '保存动效风格失败', 'error'); return false }
    // 用主进程回给的那份（就是刚写进去的）整体覆盖本地，避免「内存里是旧值、又写回去」把别的窗口的改动顶掉。
    const d = r.data || {}
    mgRemoved.clear(); for (const id of d.removed || []) mgRemoved.add(id)
    mgPurged.clear();  for (const id of d.purged  || []) mgPurged.add(id)
    for (const k in mgOverrides) delete mgOverrides[k]
    for (const k in mgAdded) delete mgAdded[k]
    Object.assign(mgOverrides, d.overrides || {})
    Object.assign(mgAdded, d.added || {})
    if (!quiet) toast('动效风格已保存')
    return true
  }
  let mgSaveTimer = null
  function mgScheduleSave() {
    clearTimeout(mgSaveTimer)
    mgSaveTimer = setTimeout(() => { mgPersist({ quiet: true }) }, 600)
  }

  /** 只重建动效列表（不整页 render），这样在搜索框里打字不会丢焦点。 */
  function renderMg() {
    const box = body().querySelector('#mg-list')
    if (!box) return
    box.innerHTML = ''
    const q = mgQuery.trim().toLowerCase()
    const terms = q ? q.split(/\s+/).filter(Boolean) : []
    const all = mgResolved()
    const rows = all.filter((e) => {
      if (mgSeries && e.series !== mgSeries) return false
      if (!terms.length) return true
      const hay = [e.id, e.name, e.category, e.description, e.fit, ...(e.tags || [])].join(' ').toLowerCase()
      return terms.every((t) => hay.includes(t))
    })
    const count = body().querySelector('#mg-count')
    if (count) count.textContent = `${rows.length} / ${all.length} 条`

    // 已删除（软删，能恢复 / 能彻底删）
    const deleted = (mgBuiltins.length ? mgBuiltins : mgItems)
      .filter((b) => mgRemoved.has(b.id) && !mgPurged.has(b.id))
    if (deleted.length) {
      box.appendChild(el('p', 'mg-group-h', `已删除（${deleted.length}）`))
      for (const b of deleted) {
        const row = el('div', 'mg-row mg-row-deleted')
        const head = el('div', 'mg-row-head')
        head.appendChild(el('span', 'mg-id', b.id))
        head.appendChild(el('span', 'mg-name', b.name || b.id))
        const rest = el('button', 'btn ghost sm', '恢复')
        rest.type = 'button'
        rest.onclick = async () => { mgRemoved.delete(b.id); await mgPersist({ quiet: true }); renderMg() }
        head.appendChild(rest)
        const purge = el('button', 'btn ghost sm danger', '彻底删除')
        purge.type = 'button'
        purge.title = '从风格表里永久移除（只能靠「恢复默认」找回）'
        purge.onclick = async () => {
          const okk = await askConfirm({ title: '彻底删除动效风格', desc: `把「${b.name || b.id}」永久移除，已删除区也不再显示。确定？`, okText: '彻底删除', danger: true })
          if (!okk) return
          mgPurged.add(b.id); mgRemoved.delete(b.id)
          await mgPersist({ quiet: true }); renderMg()
        }
        head.appendChild(purge)
        row.appendChild(head)
        box.appendChild(row)
      }
    }

    if (!rows.length && !deleted.length) {
      box.appendChild(el('p', 'mg-empty', '没有匹配的动效风格。'))
      return
    }
    for (const e of rows) box.appendChild(mgRow(e))
  }

  /** 一行动效风格：收起显示摘要，展开显示可编辑字段 + 施工说明原文。 */
  function mgRow(e) {
    const open = mgExpanded.has(e.id)
    const row = el('div', 'mg-row')
    row.dataset.id = e.id
    const head = el('div', 'mg-row-head')
    const toggle = el('button', 'mg-toggle')
    toggle.type = 'button'
    toggle.title = `${open ? '收起' : '展开'} ${e.name}`
    toggle.onclick = () => {
      if (open) mgExpanded.delete(e.id)
      else mgExpanded.add(e.id)
      renderMg()
    }
    toggle.appendChild(el('span', 'mg-arrow', open ? '▾' : '▸'))
    toggle.appendChild(el('span', 'mg-id', e.id))
    toggle.appendChild(el('span', 'mg-name', e.name))
    toggle.appendChild(el('span', 'mg-series-tag', `[${e.series}]`))
    head.appendChild(toggle)
    if (e.custom) head.appendChild(el('span', 'mg-still', '自定义'))
    if (e.docCustom) head.appendChild(el('span', 'mg-still', '改过说明'))
    row.appendChild(head)
    const sum = mgSummaryOf(e)
    if (sum) row.appendChild(el('p', 'mg-summary', sum))

    const del = el('button', 'btn ghost sm danger', '删除')
    del.type = 'button'
    del.onclick = async () => {
      const okk = await askConfirm({
        title: '删除动效风格',
        desc: `把「${e.name}」从列表里删掉（还能在「已删除」里恢复）。确定？`,
        okText: '删除', danger: true,
      })
      if (!okk) return
      if (e.custom) delete mgAdded[e.id]
      else mgRemoved.add(e.id)
      await mgPersist({ quiet: true })
      renderMg()
    }
    head.appendChild(del)

    if (open) {
      // ---- 可编辑字段 ----
      const form = el('div', 'edit-form mg-edit')
      const MG_FIELDS = [
        ['mg-name-in', '名字', 'text'],
        ['mg-category', '分类', 'text'],
        ['mg-fit', '适合', 'text'],
        ['mg-tags', '关键词（逗号分隔）', 'text'],
        ['mg-description', '一句话描述', 'textarea'],
      ]
      const writeBack = (key, val) => {
        if (e.custom) {
          if (!mgAdded[e.id]) mgAdded[e.id] = { id: e.id }
          mgAdded[e.id][key] = val
        } else {
          const base = (mgBuiltins.length ? mgBuiltins : mgItems).find((b) => b.id === e.id) || {}
          if (String(val) === String(base[key] ?? '')) {
            if (mgOverrides[e.id]) delete mgOverrides[e.id][key]
          } else {
            mgOverrides[e.id] = mgOverrides[e.id] || {}
            mgOverrides[e.id][key] = val
          }
        }
        mgScheduleSave()
      }
      for (const [cls, label, kind] of MG_FIELDS) {
        const key = cls === 'mg-name-in' ? 'name'
          : cls === 'mg-tags' ? 'tags'
          : cls.replace('mg-', '')
        const cur = key === 'tags' ? (e.tags || []).join('，') : (e[key] ?? '')
        const node = kind === 'textarea' ? area(label, cls, cur, false, { placeholder: '' }) : field(label, cls, cur)
        const inp = node.querySelector(kind === 'textarea' ? 'textarea' : 'input')
        inp.addEventListener('input', () => {
          writeBack(key, key === 'tags'
            ? inp.value.split(/[,，、]/).map((x) => x.trim()).filter(Boolean)
            : inp.value)
        })
        form.appendChild(node)
      }
      row.appendChild(form)

      // ---- 施工说明原文（可编辑，自动保存）----
      const detail = el('div', 'mg-detail')
      const tools = el('div', 'mg-detail-tools')
      const copy = el('button', 'btn ghost sm', '复制施工说明')
      copy.type = 'button'
      copy.onclick = async () => {
        const text = mgCache.get(e.id) || ''
        if (!text) return toast('施工说明还没读完', 'warn')
        try { await navigator.clipboard.writeText(text); toast('已复制施工说明', 'info') }
        catch { toast('复制失败', 'warn') }
      }
      tools.appendChild(copy)
      if (e.fit) tools.appendChild(el('span', 'mg-fit', `适合：${e.fit}`))
      if (e.tags?.length) tools.appendChild(el('span', 'mg-tags', `关键词：${e.tags.join('、')}`))
      detail.appendChild(tools)

      const text = mgCache.get(e.id)
      const docArea = el('textarea', 'mg-doc-edit')
      docArea.value = text != null ? text : ''
      docArea.placeholder = text == null ? '读取中…' : '写这套动效怎么动、什么曲线、多少秒…'
      docArea.addEventListener('input', () => {
        const val = docArea.value
        mgCache.set(e.id, val)
        // 施工说明进 docText，主进程写 userdata/mg-style-docs/<id>.md
        if (e.custom) {
          if (!mgAdded[e.id]) mgAdded[e.id] = { id: e.id }
          mgAdded[e.id].docText = val
        } else {
          mgOverrides[e.id] = mgOverrides[e.id] || {}
          mgOverrides[e.id].docText = val
        }
        mgScheduleSave()
      })
      detail.appendChild(docArea)
      row.appendChild(detail)

      // 首次展开才去主进程读 .md；读完填进 textarea（不重渲染，免得打断输入）。
      if (text == null && !mgLoading.has(e.id)) {
        mgLoading.add(e.id)
        api.getMgStyle(e.id).then((r) => {
          const t = r?.ok ? (r.data?.docText || '') : '（读取失败）'
          mgCache.set(e.id, t)
          mgLoading.delete(e.id)
          if (mgExpanded.has(e.id)) docArea.value = t
        }).catch(() => {
          mgCache.set(e.id, '（读取失败）')
          mgLoading.delete(e.id)
        })
      }
    }
    return row
  }

  /** 动效区块容器：标题 + 分轴提示 + 搜索/系列筛选 + 新建按钮 + 列表占位。 */
  function buildMgSection() {
    const sec = el('div', 'mg-section')
    sec.appendChild(el('h3', 'mg-title', '动效风格 · 代码动画施工说明'))
    sec.appendChild(el('p', 'mg-hint',
      '这一区是「代码动画施工说明」索引，给写片头 / 转场 / 花字的编码 Agent 看：怎么动、用什么曲线、多少时长。',
      '跟上面的出图画风完全无关 —— 不进项目风格、不进 ComfyUI 出图 prompt。Agent 只在你要它「用代码做视频」时才会自己来查，平时不读。'))
    const tools = el('div', 'mg-tools')
    const search = el('input', 'mg-search')
    search.type = 'search'
    search.placeholder = '搜编号 / 名称 / 关键词，如 粒子'
    search.value = mgQuery
    search.oninput = () => { mgQuery = search.value; renderMg() }
    tools.appendChild(search)
    const sel = el('select', 'mg-series')
    const all = document.createElement('option')
    all.value = ''; all.textContent = '全部系列'
    sel.appendChild(all)
    for (const [id, name] of mgSeriesList) {
      const opt = document.createElement('option')
      opt.value = id; opt.textContent = `${id} · ${name}`
      sel.appendChild(opt)
    }
    sel.value = mgSeries
    sel.onchange = () => { mgSeries = sel.value; renderMg() }
    tools.appendChild(sel)
    const cnt = el('span', 'mg-count', '')
    cnt.id = 'mg-count'
    tools.appendChild(cnt)
    const add = el('button', 'btn ghost sm', '新建动效风格')
    add.type = 'button'
    add.onclick = async () => {
      const draft = await openNewMgModal()
      if (!draft) return
      const id = 'mg_' + Date.now().toString(36)
      mgAdded[id] = { id, series: 'CUSTOM', seriesName: '自定义', ...draft }
      await mgPersist({ quiet: true })
      mgExpanded.add(id)
      renderMg()
      body().querySelector(`.mg-row[data-id="${id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
    tools.appendChild(add)
    sec.appendChild(tools)
    const list = el('div', 'mg-list')
    list.id = 'mg-list'
    sec.appendChild(list)
    return sec
  }

  /** 新建动效风格弹窗：名字 + 分类 + 适合 + 关键词 + 描述 + 施工说明。 */
  function openNewMgModal() {
    return new Promise((resolve) => {
      const wrap = el('div', 'modal show over-drawer')
      const box = el('div', 'modal-box ask-box style-new-modal')
      box.appendChild(el('h2', '', '新建动效风格'))
      box.appendChild(el('p', 'hint', '这些是给编码 Agent 看的代码动画说明，不是出图 tag。填完点创建，之后还能随时改。'))
      const form = el('div', 'edit-form')
      const mk = (label, cls, kind, ph) => {
        const node = kind === 'textarea' ? area(label, cls, '', false, { placeholder: ph }) : field(label, cls, '')
        const inp = node.querySelector(kind === 'textarea' ? 'textarea' : 'input')
        if (inp) inp.placeholder = ph || ''
        form.appendChild(node)
        return inp
      }
      const iName = mk('名字', 'nm-name', 'text', '例如：字雨')
      const iCat = mk('分类', 'nm-category', 'text', '例如：A 字')
      const iFit = mk('适合', 'nm-fit', 'text', '例如：被说教、重复的话、压力')
      const iTags = mk('关键词（逗号分隔）', 'nm-tags', 'text', '例如：字雨，落下，堆积')
      const iDesc = mk('一句话描述', 'nm-desc', 'textarea', '画面怎么动，一句话说清')
      const iDoc = mk('施工说明', 'nm-doc', 'textarea', '关键帧怎么排、用什么缓动、多少秒、避什么坑')
      box.appendChild(form)
      const acts = el('div', 'modal-actions')
      const cancel = el('button', 'btn ghost', '取消')
      const okBtn = el('button', 'btn primary', '创建')
      acts.appendChild(cancel); acts.appendChild(okBtn)
      box.appendChild(acts)
      wrap.appendChild(box)
      document.body.appendChild(wrap)
      const done = (val) => { wrap.remove(); resolve(val) }
      cancel.onclick = () => done(null)
      wrap.onclick = (ev) => { if (ev.target === wrap) done(null) }
      okBtn.onclick = () => {
        const name = iName.value.trim()
        if (!name) { toast('名字不能为空', 'error'); return }
        const tags = iTags.value.split(/[,，、]/).map((x) => x.trim()).filter(Boolean)
        done({
          name,
          category: iCat.value.trim(),
          fit: iFit.value.trim(),
          tags,
          description: iDesc.value.trim(),
          summary: iDesc.value.trim() ? (iFit.value.trim() ? iDesc.value.trim() + '；适合：' + iFit.value.trim() : iDesc.value.trim()) : '',
          docText: iDoc.value,
        })
      }
      iName.focus()
    })
  }
  const render = () => {
    const host = body()
    host.innerHTML = ''
    const list = el('div', 'style-list')

    // 已删除的内置风格（置顶，方便恢复）
    const deleted = builtins.filter((s) => removed.has(s.id) && !purged.has(s.id))
    if (deleted.length) {
      list.appendChild(el('p', 'form-h', `已删除（${deleted.length}）`))
      for (const s of deleted) {
        const row = el('div', 'style-item style-item-deleted')
        row.appendChild(el('span', 'style-item-name', `${s.emoji || ''} ${s.label}`))
        row.appendChild(el('span', 'style-item-id', s.id))
        const rest = el('button', 'btn ghost sm', '恢复')
        rest.type = 'button'
        rest.onclick = () => { removed.delete(s.id); render(); persist({ quiet: true }) }
        row.appendChild(rest)
        const purge = el('button', 'btn ghost sm danger', '彻底删除')
        purge.type = 'button'
        purge.title = '从风格表里永久移除（只能靠「恢复默认」找回）'
        purge.onclick = async () => {
          const ok = await askConfirm({ title: '彻底删除风格', desc: `把「${s.label}」从风格表里永久移除，已删除区也不再显示。确定？`, okText: '彻底删除', danger: true })
          if (!ok) return
          purged.add(s.id); removed.delete(s.id)
          await persist({ quiet: true }); render()
        }
        row.appendChild(purge)
        list.appendChild(row)
      }
    }

    const liveBuiltins = builtins.filter((s) => !removed.has(s.id) && !purged.has(s.id))
    list.appendChild(el('p', 'form-h', `可用风格（${liveBuiltins.length + Object.keys(added).length}）`))
    for (const b of liveBuiltins) {
      list.appendChild(styleItem(b.id, full(b.id, b), false, { remove: () => { removed.add(b.id); render(); persist({ quiet: true }) } }))
    }
    for (const [id, a] of Object.entries(added)) {
      const base = { id, label: '', emoji: '', desc: '', recommend: '', tip: '', positive: '', negative: '' }
      list.appendChild(styleItem(id, { ...base, ...a }, true, { remove: () => { delete added[id]; render(); persist({ quiet: true }) } }))
    }

    host.appendChild(list)
    host.appendChild(buildMgSection())
    renderMg()
  }

  /** 一行风格：可编辑字段 + 删除按钮。isCustom 决定删除是「标记隐藏」还是「真删」。 */
  function styleItem(id, s, isCustom, { remove }) {
    const item = el('div', 'style-item')
    const head = el('div', 'style-item-head')
    const isOpen = expanded.has(id)

    // 标题行：▸/▾ 图标 + 名字 + id + 删除按钮。点整行切换展开/收起。
    const nameBtn = el('button', 'style-item-toggle')
    nameBtn.type = 'button'
    nameBtn.title = `${isOpen ? '收起' : '展开'} ${s.label}`
    nameBtn.onclick = () => { isOpen ? expanded.delete(id) : expanded.add(id); render() }
    const arrow = el('span', 'style-item-arrow', isOpen ? '▾' : '▸')
    nameBtn.appendChild(arrow)
    nameBtn.appendChild(el('span', 'style-item-name', `${s.emoji || ''} ${s.label || '（未命名）'}`))
    const idTag = el('span', 'style-item-id', `${isCustom ? '自定义 · ' : ''}${id}`)
    head.appendChild(nameBtn)
    head.appendChild(idTag)
    // 中文画风的译文状态（2026-12-03，用户 m07771）：出图前会自动翻成英文 tag，
    // 这里只把「翻了没有」摆出来，并给一个手动重翻的口子（改了中文又不想等出图时用）。
    if (hasCjkText(s.positive) || hasCjkText(s.negative)) {
      const tr = i18nMap[id]
      const badge = el('span', 'style-item-i18n' + (tr ? ' ok' : ''), tr ? '中文 · 已译' : '中文 · 出图前自动译')
      badge.title = tr
        ? '出图时用这份英文 tag：\n' + String(tr.positive || '').slice(0, 300)
        : '第一次出图时会自动翻成英文 tag，之后走缓存。'
      head.appendChild(badge)
      const reBtn = el('button', 'btn ghost sm', '重译')
      reBtn.type = 'button'
      reBtn.title = '改了中文提示词之后，强制重新翻一次（不用等出图）'
      reBtn.onclick = async () => {
        reBtn.disabled = true
        const r = await api.retranslateStyle(id).catch((e) => ({ ok: false, error: String(e?.message || e) }))
        reBtn.disabled = false
        if (!r?.ok) return toast(r?.error || '重译失败', 'error')
        await loadI18n()
        render()
        toast('已重新翻译成英文')
      }
      head.appendChild(reBtn)
    }
    const del = el('button', 'btn ghost sm danger', '删除')
    del.type = 'button'
    del.onclick = () => remove()
    head.appendChild(del)
    item.appendChild(head)

    // 展开时才渲染编辑表单；收起时表单彻底不在 DOM 里（不占高、也避免误读空值）。
    // 关键：每敲一个字就同步回内存（overrides / added），再 debounce 自动写盘。
    // 旧版只在点「保存」时才从 DOM 抓展开项的值 —— 收起或重渲染一次，改动就没了。
    if (isOpen) {
      const form = el('div', 'edit-form style-edit')
      for (const [cls, label, kind] of STYLE_FIELDS) {
        const key = cls.replace('st-', '')
        const node = kind === 'textarea'
          ? area(label, cls, s[key] ?? '', false, { placeholder: STYLE_PLACEHOLDER[key] || '' })
          : field(label, cls, s[key] ?? '')
        const inp = node.querySelector('.' + cls)
        inp.addEventListener('input', () => {
          const val = inp.value
          if (isCustom) {
            if (!added[id]) added[id] = { id }
            added[id][key] = val
          } else {
            const base = builtins.find((b) => b.id === id) || {}
            if (val === (base[key] ?? '')) {
              if (overrides[id]) delete overrides[id][key]
            } else {
              overrides[id] = overrides[id] || {}
              overrides[id][key] = val
            }
          }
          if (key === 'label') {
            const nm = item.querySelector('.style-item-name')
            if (nm) nm.textContent = `${s.emoji || ''} ${val || '（未命名）'}`
          }
          scheduleAutoSave()
        })
        form.appendChild(node)
      }
      item.appendChild(form)
    }
    return item
  }

  // 先把动效风格的用户层（removed/purged/overrides/added）灌进来，再渲染 —— 否则列表只有内置层。
  await loadMgConfig()
  render()

  actions.innerHTML = ''
  if (!mount) $('#pane-card').querySelector('.pane-card-foot').style.display = ''
  const mkBtn = (id, label, cls) => { const b = el('button', `btn ${cls}`, label); b.id = id; actions.appendChild(b); return b }
  mkBtn('style-restore', '恢复默认', 'ghost')
  mkBtn('style-new', '新建风格', 'ghost')
  mkBtn('style-save', '保存', 'primary')

  actions.querySelector('#style-restore').onclick = async () => {
    const ok = await askConfirm({ title: '恢复默认', desc: '会清空所有自定义改动（删除、改名、新建都还原成内置 21 个）。确定？', okText: '恢复', danger: true })
    if (!ok) return
    removed.clear(); purged.clear(); for (const k in overrides) delete overrides[k]; for (const k in added) delete added[k]
    await persist()
    // 动效风格那套一起还原
    mgRemoved.clear(); mgPurged.clear()
    for (const k in mgOverrides) delete mgOverrides[k]
    for (const k in mgAdded) delete mgAdded[k]
    await mgPersist({ quiet: true })
    renderMg()
    render()
  }

  actions.querySelector('#style-new').onclick = async () => {
    const draft = await openNewStyleModal()
    if (!draft) return
    const id = 'custom_' + Date.now().toString(36)
    added[id] = { id, emoji: '🎨', desc: '', recommend: '', tip: '', positive: '', negative: '', ...draft }
    await persist({ quiet: true })
    expanded.add(id)
    render()
    const last = body().querySelector('.style-item:last-child')
    last?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  actions.querySelector('#style-save').onclick = async () => {
    clearTimeout(autoSaveTimer)
    clearTimeout(mgSaveTimer)
    await persist()
    await mgPersist({ quiet: true })
    if (mount) { render(); return }
    exitPane(); openProjectModal()
  }

  /** 新建风格的完整表单弹窗：一次填完 7 个字段，返回对象；取消返回 null。 */
function openNewStyleModal() {
  return new Promise((resolve) => {
    const wrap = el('div', 'modal show over-drawer')
    const box = el('div', 'modal-box ask-box style-new-modal')
    const title = el('h2', '', '新建风格')
    box.appendChild(title)
    box.appendChild(el('p', 'hint', '这里填的就是项目「画风」下拉里显示的那套。填完点创建，之后还能随时改。'))
    const form = el('div', 'edit-form')
    const nodes = {}
    for (const [cls, label, kind] of STYLE_FIELDS) {
      const key = cls.replace('st-', '')
      const ph = STYLE_PLACEHOLDER[key] || ''
      let row
      if (kind === 'textarea') row = area(label, 'ns-' + key, '', false, { placeholder: ph })
      else {
        row = field(label, 'ns-' + key, '')
        const inp = row.querySelector('input')
        if (inp) inp.placeholder = ph || ''
      }
      nodes[key] = row
      form.appendChild(row)
    }
    box.appendChild(form)
    const acts = el('div', 'modal-actions')
    const cancel = el('button', 'btn ghost', '取消')
    const ok = el('button', 'btn primary', '创建')
    acts.appendChild(cancel); acts.appendChild(ok)
    box.appendChild(acts)
    wrap.appendChild(box)
    document.body.appendChild(wrap)
    const done = (val) => { wrap.remove(); resolve(val) }
    cancel.onclick = () => done(null)
    wrap.onclick = (e) => { if (e.target === wrap) done(null) }
    ok.onclick = () => {
      const out = {}
      for (const [cls, , kind] of STYLE_FIELDS) {
        const key = cls.replace('st-', '')
        const node = kind === 'textarea' ? nodes[key].querySelector('textarea') : nodes[key].querySelector('input')
        out[key] = node?.value?.trim() || ''
      }
      if (!out.label) { toast('名字不能为空', 'error'); return }
      done(out)
    }
    nodes.label.querySelector('input')?.focus()
  })
}

/** 内存三段 → 写盘 → 刷新 state.styles。值在 input 事件里已同步进 overrides/added。 */
  async function persist({ quiet = false } = {}) {
    // 改回原值的字段留着空壳没意义，清掉
    for (const id of Object.keys(overrides)) {
      if (!Object.keys(overrides[id]).length) delete overrides[id]
    }
    for (const id of Object.keys(added)) {
      if (!String(added[id].label || '').trim()) delete added[id]
    }
    const map = { removed: [...removed], overrides: { ...overrides }, added: { ...added }, purged: [...purged] }
    const r = await api.saveStyles(map)
    if (!r.ok) { toast(r.error, 'error'); return false }
    // 回读主进程真正落盘的三段：purged/removed 若被别的路径覆盖，这里当场校正。
    const disk = await api.getStylesConfig()
    if (disk?.ok && disk.data) {
      for (const id of disk.data.removed || []) removed.add(id)
      // 只补不清：磁盘上没有的，不从本地删 —— 否则写盘延迟时刚删的会被回读抹掉，界面像「删了又回来」。
    }
    state.styles = (await api.listStyles()).data ?? state.styles
    if (!quiet) toast('风格已保存')
    return true
  }
  let autoSaveTimer = null
  function scheduleAutoSave() {
    clearTimeout(autoSaveTimer)
    autoSaveTimer = setTimeout(() => { persist({ quiet: true }) }, 600)
  }
}

function openChapterModal(chapterId) {
  const p = state.project
  const ch = p?.chapters?.find((c) => c.id === chapterId)
  if (!ch) return

  enterPane(
    { type: 'chapter', chapterId },
    `${ch.id} · 章节卡`,
    { save: false, download: false, regen: false }, // 章节卡下面自己有两个按钮
  )

  const body = paneBody()
  const box = el('div', 'edit-form')
  box.appendChild(field('章名', 'f-ch-name', ch.name))

  // 正文是这个弹层的主角：一章两三千字，框要够高，字要够宽松。
  box.appendChild(el('p', 'pane-label', '这一章的正文'))
  const ta = el('textarea', 'chapter-source f-ch-source')
  // 别直接读 ch.source：短剧模式导入 TXT 时卡上没有 source（正文在项目的 novel.txt），
  // 这里读卡就是空框 —— 用户改个章名会被「正文是空的，没法保存」拦下，
  // 粘一小段又会把整章正文顶掉。先留空、下面异步把真正文灌进来（R130）。
  ta.value = ''
  ta.rows = 16
  ta.placeholder = '把这一章的正文贴进来。大纲和分镜都会读这份正文 —— 贴得全，后面就越贴合原文。'
  box.appendChild(ta)
  ta.style.height = 'auto'
  requestAnimationFrame(() => { ta.style.height = `${Math.min(ta.scrollHeight + 2, 520)}px` })

  const meta = el('div', 'chapter-source-meta')
  const count = el('span', null, `${countChars(ta.value)} 字`)
  meta.appendChild(count)
  if (ch.shotIds?.length) meta.appendChild(el('span', null, `已拆 ${ch.shotIds.length} 镜`))
  const hint = el('span', 'hint', '改完点下面「保存」；要按新正文重出大纲点右边那个')
  meta.appendChild(hint)
  box.appendChild(meta)

  // 异步取正文。用户已经开始打字（框里非空）就不再覆盖，免得把输入冲掉。
  let loaded = false
  ;(async () => {
    try {
      const r = await api.chapterText(p.id, chapterId)
      const got = String(r?.data?.text || '')
      if (loaded || ta.value.trim()) return
      loaded = true
      if (!got) {
        hint.textContent = '这一章还没有正文 —— 贴进来再保存，分镜和台词都会读它'
        return
      }
      ta.value = got
      count.textContent = `${countChars(ta.value)} 字`
      ta.classList.toggle('too-short', countChars(ta.value) > 0 && countChars(ta.value) < 80)
      ta.style.height = 'auto'
      requestAnimationFrame(() => { ta.style.height = `${Math.min(ta.scrollHeight + 2, 520)}px` })
      if (r?.data?.from === 'novel') {
        hint.textContent = '这段正文来自导入的原稿；改完保存，这一章就用你改的这份'
      }
    } catch {
      hint.textContent = '正文没读出来 —— 可以直接把这一章的原文贴进来'
    }
  })()

  const durRow = el('div', 'chapter-duration-row')
  const durIn = el('input', 'f-ch-duration')
  durIn.type = 'number'
  durIn.min = '10'
  durIn.max = '1200'
  durIn.value = String(ch.duration || '')
  durRow.appendChild(el('span', 'pane-label', '这一章做成视频多少秒'))
  durRow.appendChild(durIn)
  box.appendChild(durRow)

  body.appendChild(box)

  // 实时字数
  ta.oninput = () => {
    count.textContent = `${countChars(ta.value)} 字`
    ta.classList.toggle('too-short', countChars(ta.value) > 0 && countChars(ta.value) < 80)
  }

  // 章节卡专属的两个按钮
  const foot = $('#pane-card').querySelector('.pane-card-actions')
  foot.innerHTML = ''
  const save = el('button', 'btn primary', '保存正文')
  save.onclick = () => paneSaveChapter()
  foot.appendChild(save)
  // enterPane({ save:false }) 会把整条底栏 display:none 掉（它以为章节卡不需要通用保存键），
  // 上面刚塞进去的两个按钮跟着一起看不见 —— 用户反馈「章节卡没有保存按键」就是这个。
  // 跟风格管理页一样，这里手动把底栏顶回来。
  $('#pane-card').querySelector('.pane-card-foot').style.display = ''
}

async function paneSaveChapter() {
  const st = paneState
  const p = state.project
  if (!st || !p) return
  const body = paneBody()
  const source = body.querySelector('.f-ch-source').value.trim()
  const patch = {
    name: body.querySelector('.f-ch-name').value.trim(),
    duration: Number(body.querySelector('.f-ch-duration').value) || undefined,
  }
  // 空正文不能存：这一章后面要拿去出大纲和分镜，存成空的等于把内容删了。
  // 以前这里是 `if (source)` —— 静默跳过，用户以为存上了，实际什么都没写。
  if (!source) {
    toast('正文是空的，没法保存。', 'warn')
    return
  }
  patch.source = source

  const btn = $('#pane-card').querySelector('.pane-card-actions .btn.primary')
  const old = btn.textContent
  btn.disabled = true
  btn.textContent = '保存中…'
  try {
    const r = await api.patchChapter(p.id, st.chapterId, patch)
    if (!r.ok) throw new Error(r.error)
    await refreshProject()
    exitPane()
    toast('正文已保存')
  } catch (e) {
    toast(friendly(e), 'error')
    btn.disabled = false
    btn.textContent = old
  }
}

function countChars(s) {
  return String(s || '').replace(/\s/g, '').length
}

/**
 * 某个角色名下的全部形态卡名（不含「默认」）。
 * 数据里 c.name 恒为基础名，形态只存在 c.form，所以按 name 收集再排掉重复。
 */
function characterFormsOf(name) {
  const list = (state.project?.characters ?? []).filter((c) => c.name === name)
  const out = []
  for (const c of list) {
    const f = String(c.form || c.formLabel || '').trim()
    if (f && !out.includes(f)) out.push(f)
  }
  return out.sort((a, b) => (a < b ? -1 : 1))
}

/** 从分镜卡里读出「角色 → 形态」选择，没选的（默认形态）不写进去。 */
function collectShotForms() {
  const out = {}
  for (const sel of document.querySelectorAll('#f-forms .f-form')) {
    const nm = sel.dataset.name
    const v = String(sel.value || '').trim()
    if (nm && v) out[nm] = v
  }
  return out
}

/**
 * 分镜图片卡展开页里的「控制动作」区（2026-11-08）。
 *
 * 为什么单独做一块而不是塞进「重新生成」按钮：
 * 这两个是**可选增强**，不是每次出图都要开。塞进主按钮会让日常出图凭空变慢/变贵，
 * 而且 ControlNet 必须切 SDXL（比 FLUX.2 慢好几倍）。
 *
 * 两个功能：
 *   ① 锁动作   —— 给一张骨架/姿势图，用 ControlNet 让这一镜按那个姿势出。
 *                 只对 SDXL 有效（只有它有 Union 权重），后端会校验并报错。
 *   ② 照现有改 —— 拿本镜现有画面当底图做 img2img，换衣服/换背景。
 *                 降噪越低越接近原图（0.3 几乎不动，0.6 能换衣服）。
 */
function controlActionBox(shot) {
  const box = el('div', 'ctrl-action')

  box.appendChild(el('h5', 'lines-seg-h', '控制动作（可选）'))

  // ---------- ① 锁动作
  const poseRow = el('div', 'ctrl-row')
  poseRow.appendChild(el('span', 'form-label', '锁动作'))
  const poseInput = document.createElement('input')
  poseInput.type = 'text'
  poseInput.className = 'ctrl-path'
  poseInput.id = 'f-pose-image'
  poseInput.placeholder = '骨架/姿势图片的本地路径（留空=不锁）'
  poseRow.appendChild(poseInput)
  const posePick = el('button', 'mini', '选图')
  posePick.title = '走系统文件选择框'
  posePick.onclick = async () => {
    const r = await api.pickImage().catch((e) => ({ ok: false, error: e.message }))
    if (!r?.ok) return toast(r?.error || '选图失败', 'error')
    if (r.data?.canceled) return // 用户点了取消，什么都不做
    if (r.data?.filePath) poseInput.value = r.data.filePath
  }
  poseRow.appendChild(posePick)
  box.appendChild(poseRow)

  // 姿势类型：本机只有 canny 能自动预处理，其余要现成图
  const typeRow = el('div', 'ctrl-row')
  typeRow.appendChild(el('span', 'form-label', '类型'))
  const poseType = document.createElement('select')
  poseType.id = 'f-pose-type'
  for (const [v, t] of [['openpose', '骨架（要现成骨架图）'], ['canny', '边缘（可自动提取）'], ['depth', '深度图'], ['lineart', '线稿'], ['tile', '细节（原图直接当控制图）']]) {
    const o = document.createElement('option')
    o.value = v
    o.textContent = t
    poseType.appendChild(o)
  }
  typeRow.appendChild(poseType)
  box.appendChild(typeRow)

  // 模型：ControlNet 只能 SDXL
  const modelRow = el('div', 'ctrl-row')
  modelRow.appendChild(el('span', 'form-label', '用哪个模型'))
  const poseModel = document.createElement('select')
  poseModel.id = 'f-pose-model'
  const sdxl = Object.entries(state.modelNames || {})
    .filter(([file]) => {
      const t = state.localTraits?.[file]
      return t?.caps?.includes('cn')
    })
  if (!sdxl.length) {
    const o = el('option')
    o.value = ''
    o.textContent = '（没找到 SDXL 模型）'
    poseModel.appendChild(o)
  }
  for (const [file, meta] of sdxl) {
    const o = el('option')
    o.value = file
    o.textContent = meta.name || file
    poseModel.appendChild(o)
  }
  modelRow.appendChild(poseModel)
  box.appendChild(modelRow)

  // 强度
  const strRow = el('div', 'ctrl-row')
  strRow.appendChild(el('span', 'form-label', '控制强度'))
  const str = document.createElement('input')
  str.type = 'range'
  str.min = '0.2'
  str.max = '1.5'
  str.step = '0.05'
  str.value = '0.85'
  str.id = 'f-pose-strength'
  const strVal = el('span', 'ctrl-val', '0.85')
  str.oninput = () => { strVal.textContent = str.value }
  strRow.appendChild(str)
  strRow.appendChild(strVal)
  box.appendChild(strRow)

  // ---------- ② 照现有改
  const hasImg = Boolean(curFile(shot.image))
  const initRow = el('div', 'ctrl-row')
  initRow.appendChild(el('span', 'form-label', '照现有改'))
  const initChk = document.createElement('input')
  initChk.type = 'checkbox'
  initChk.id = 'f-use-init'
  initChk.disabled = !hasImg
  initRow.appendChild(initChk)
  initRow.appendChild(el('span', 'hint', hasImg ? '拿本镜现有画面当底图（换衣服/换背景）' : '这一镜还没有图，先出一张'))
  box.appendChild(initRow)

  const denRow = el('div', 'ctrl-row')
  denRow.appendChild(el('span', 'form-label', '改动幅度'))
  const den = document.createElement('input')
  den.type = 'range'
  den.min = '0.2'
  den.max = '0.85'
  den.step = '0.05'
  den.value = '0.45'
  den.id = 'f-denoise'
  den.disabled = !hasImg
  const denVal = el('span', 'ctrl-val', '0.45')
  den.oninput = () => { denVal.textContent = den.value }
  denRow.appendChild(den)
  denRow.appendChild(denVal)
  box.appendChild(denRow)
  box.appendChild(el('p', 'hint', '降噪越低越接近原图（0.3 只微调，0.6 能换整套衣服）'))

  // ---------- 出图按钮
  const go = el('button', 'btn primary')
  go.textContent = '按上面的设置重新出这一镜'
  go.onclick = async () => {
    const pose = poseInput.value.trim()
    const control = {}
    if (pose) {
      control.poseImage = pose
      control.poseType = poseType.value
      control.model = poseModel.value || undefined
      control.strength = Number(str.value)
    }
    if (initChk.checked && hasImg) {
      control.useInitImage = true
      control.denoise = Number(den.value)
    }
    if (!pose && !control.useInitImage) {
      return toast('没开任何控制。直接点右上角的刷新按钮就是普通重新出图', 'warn')
    }
    const id = state.project.id
    const refViews = await askShotRefViews([shot.id])
    if (refViews === null) return
    const r = await withProgress('image', `${shot.id} 按设置重出`, '正在出图…',
      () => api.shotImage(id, shot.id, { control, refViews }))
    if (!r.ok) return toast(r.error, 'error')
    await refreshProject()
    toast(`${shot.id} 出了新一版`)
  }
  box.appendChild(go)

  return box
}

function openCardModal(tab, shotId) {
  state.modal = { type: tab, shotId }
  const p = state.project
  const shot = shotId ? p.shots.find((s) => s.id === shotId) : null
  const cardObj = cardOf(shot, tab)

  $('#card-modal-title').textContent = `${shot.id} · ${TAB_LABEL[tab]}卡${shot.name ? ' · ' + shot.name : ''}`

  const sel = $('#card-version-select')
  sel.innerHTML = ''
  const vers = cardObj?.versions ?? []
  for (const v of vers) {
    const o = el('option')
    o.value = String(v.n)
    o.textContent = `v${v.n}　${fmtTime(v.at)}`
    sel.appendChild(o)
  }
  sel.value = String(cardObj?.current ?? 0)
  sel.style.display = vers.length > 1 ? '' : 'none'
  sel.onchange = () => switchCardVersion(tab, shotId, Number(sel.value))

  $('#btn-card-download').style.display = (tab === 'image' || tab === 'video' || tab === 'audio') && curFile(cardObj) ? '' : 'none'
  $('#btn-card-save').style.display = (tab === 'script' || tab === 'lines') ? '' : 'none'
  const canSave = tab === 'script' || tab === 'lines'
  const canDownload = (tab === 'image' || tab === 'video' || tab === 'audio') && Boolean(curFile(cardObj))
  // enterPane() 会清空 #pane-body —— 先调它，再往里写表单。
  enterPane(
    { type: tab, shotId, tab, chapterId: state.chapterId },
    $('#card-modal-title').textContent,
    { save: canSave, download: canDownload, regen: tab !== 'image' && tab !== 'video' && tab !== 'audio' },
  )
  const body = paneBody()
  body.innerHTML = ''
  body.appendChild(modalBody(tab, p, shot))

  // 版本下拉搬进中栏头部（原来在弹层头里）
  const pv = $('#pane-version')
  pv.innerHTML = ''
  for (const v of cardObj?.versions ?? []) {
    const o = el('option')
    o.value = String(v.n)
    o.textContent = `v${v.n}　${fmtTime(v.at)}`
    pv.appendChild(o)
  }
  if ((cardObj?.versions ?? []).length > 1) {
    pv.value = String(cardObj?.current ?? 0)
    pv.style.display = ''
    pv.onchange = () => switchCardVersion(tab, shotId, Number(pv.value))
  }
}

function modalBody(tab, p, shot) {
  const box = el('div', 'edit-form')
  if (tab === 'script') {
    box.appendChild(field('分镜名', 'f-name', shot.name))
    box.appendChild(field('时长（秒）', 'f-duration', shot.duration, 'number'))
    box.appendChild(field('景别', 'f-shotSize', shot.shotSize))
    box.appendChild(field('运镜', 'f-cameraMove', shot.cameraMove))
    box.appendChild(field('出镜角色（逗号分隔，空镜留空）', 'f-refCharacters', (shot.refCharacters ?? []).join('，')))
    // 形态选择：AI 拆出来的同名形态只是候选，出图到底用哪张由这里定。
    // 存进 shot.forms（{ 沈月: '女装期' }），出图时按 name + form 找卡。
    const formBox = el('div', 'form-forms')
    formBox.id = 'f-forms'
    const refNames = (shot.refCharacters ?? []).map((s) => String(s).trim()).filter(Boolean)
    const formRows = refNames.filter((nm) => characterFormsOf(nm).length)
    if (formRows.length) {
      formBox.appendChild(el('div', 'hint', '形态：同名角色有多个形态卡时，选一张作为这一镜出图的长相'))
      for (const nm of formRows) {
        const forms = characterFormsOf(nm)
        const row = el('label', 'form-row')
        row.appendChild(el('span', 'form-label', nm))
        const sel = document.createElement('select')
        sel.className = 'f-form'
        sel.dataset.name = nm
        const cur = String(shot.forms?.[nm] ?? '').trim()
        const o0 = el('option')
        o0.value = ''
        o0.textContent = '默认'
        sel.appendChild(o0)
        for (const f of forms) {
          const o = el('option')
          o.value = f
          o.textContent = f
          sel.appendChild(o)
        }
        // 形态卡被删掉时，别把旧选择悄悄吞掉，留个占位让人看见。
        if (cur && !forms.includes(cur)) {
          const o = el('option')
          o.value = cur
          o.textContent = `${cur}（卡已不存在）`
          sel.appendChild(o)
        }
        sel.value = cur
        row.appendChild(sel)
        formBox.appendChild(row)
      }
    }
    box.appendChild(formBox)
    box.appendChild(area('画面（中文）', 'f-visualZh', shot.visualZh))
    box.appendChild(area('英文 tag（出图用）', 'f-visualEn', shot.visualEn, true))
    box.appendChild(el('p', 'hint', '只读：改了上面的中文画面并保存后，会自动调用一次文本模型重生成英文 tag；没改中文就不会调用'))
    box.appendChild(area('字幕（观众看到的那行字）', 'f-subtitle', shot.subtitle))
    // 手填台词（主要是 AI 认不出的心里话 / 内心独白）。先只存在剧本卡上，
    // 不进 shot.lines —— 点「生成台词卡」之后才变成台词，免得提前被配音/字幕认到。
    box.appendChild(area('心里话 / 手动台词（一行一句 · 点「生成台词卡」用 · 谁说的留空自己补）', 'f-scriptLinesText', shot.scriptLinesText || ''))
    box.appendChild(area('视频提示词（中文）', 'f-videoPromptZh', shot.videoPromptZh))
    box.appendChild(field('音效', 'f-sfx', shot.sfx))
    box.appendChild(field('转场', 'f-transition', shot.transition))
    return box
  }

  if (tab === 'lines') {
    // 一张卡三段：台词 / 音频 / 字幕。展开到中栏编辑时三段都要在，
    // 和网格上的卡片看到的一致 —— 以前这里只有台词输入框，音频和字幕凭空消失了。
    // 台词可编辑（保存读 .line-edit），音频/字幕只读，改字幕走「改字幕」。
    box.appendChild(el('h5', 'lines-seg-h', '台词'))
    const list = el('div', 'line-edit-list')
    for (const [i, l] of (shot.lines ?? []).entries()) {
      const row = el('div', 'line-edit')
      row.dataset.i = String(i)
      const who = document.createElement('input')
      who.className = 'le-who'
      who.value = l.who || ''
      who.placeholder = '说话人'
      const text = document.createElement('input')
      text.className = 'le-text'
      text.value = l.text || ''
      text.placeholder = '台词'
      row.appendChild(who)
      row.appendChild(text)
      list.appendChild(row)
    }
    box.appendChild(list)
    const add = el('button', 'btn ghost')
    add.innerHTML = icon('plus', 13) + ' 加一句'
    add.onclick = () => {
      const row = el('div', 'line-edit')
      row.dataset.i = String(list.children.length)
      const who = document.createElement('input'); who.className = 'le-who'; who.placeholder = '说话人'
      const text = document.createElement('input'); text.className = 'le-text'; text.placeholder = '台词'
      row.appendChild(who); row.appendChild(text)
      list.appendChild(row)
    }
    box.appendChild(add)

    box.appendChild(el('h5', 'lines-seg-h', '音频'))
    const af = curFile(shot.audio)
    if (!af) {
      box.appendChild(el('p', 'muted', '还没有音频 —— 勾中这张卡点上面的「生成音频」'))
    } else {
      const av = curVer(shot.audio)
      const meta = el('div', 'meta-line')
      meta.textContent = [
        av?.lines?.length ? `${av.lines.length} 句` : '',
        av?.voices ? `${av.voices} 段音色` : '',
        av?.seconds ? `${av.seconds}s` : '',
      ].filter(Boolean).join(' · ')
      if (meta.textContent) box.appendChild(meta)
      if (av?.overflow > 0) box.appendChild(el('p', 'audio-warn', `比镜头长 ${av.overflow}s，成片会截断`))
      const a = document.createElement('audio')
      a.className = 'audio-thumb'
      a.src = api.mediaUrl(absOf(af))
      a.controls = true
      // 波形条放在播放器上面：先看形状再决定要不要听（见 waveformBar 注释）
      box.appendChild(waveformBar(a, a.src))
      box.appendChild(a)
      const acts = el('div', 'lines-seg-acts')
      const dl = el('button', 'mini', '下载音频')
      dl.onclick = () => downloadCard('audio', shot.id)
      acts.appendChild(dl)
      box.appendChild(acts)
    }

    box.appendChild(el('h5', 'lines-seg-h', '字幕'))
    const cues = shot.subtitleCard?.cues ?? []
    const srcLabel = { asr: '转录', lines: '台词卡', subtitle: '剧本字幕', manual: '手改', keep: '沿用' }[shot.subtitleCard?.source] || '未生成'
    box.appendChild(el('div', 'meta-line', `${cues.length} 条 · 来源：${srcLabel}`))
    if (!cues.length) {
      box.appendChild(el('p', 'muted', '这一镜没有字幕（没人说话，或者还没生成）'))
    } else {
      const cueList = el('div', 'cue-list')
      for (const c of cues) {
        const row = el('div', 'cue-row')
        row.appendChild(el('span', 'cue-time', `${Number(c.start).toFixed(2)}–${Number(c.end).toFixed(2)}`))
        row.appendChild(el('span', 'cue-text', String(c.text || '')))
        if (c.source === 'asr') row.appendChild(el('span', 'cue-badge', '转录'))
        cueList.appendChild(row)
      }
      box.appendChild(cueList)
    }
    const sacts = el('div', 'lines-seg-acts')
    const editBtn = el('button', 'mini', cues.length ? '改字幕' : '生成字幕')
    editBtn.onclick = () => openSubtitlePane(shot.id)
    sacts.appendChild(editBtn)
    if (shot.subtitleSrt) {
      const srtBtn = el('button', 'mini', '看 .srt')
      srtBtn.onclick = () => showSrtPane(shot.id)
      sacts.appendChild(srtBtn)
    }
    box.appendChild(sacts)
    return box
  }

  if (tab === 'image') {
    const f = curFile(shot.image)
    if (f) {
      const img = el('img', 'modal-thumb')
      img.src = api.mediaUrl(absOf(f))
      box.appendChild(img)
    }
    const v = curVer(shot.image)
    if (v?.prompt) box.appendChild(area('出图提示词（只读）', 'f-prompt', v.prompt, true))
    // 2026-11-09：锁动作 / 照现有改（ControlNet / img2img）从界面撤掉，
    // SDXL 只当初始图模型。controlActionBox 函数体保留，后端能力也保留。
    return box
  }

  if (tab === 'video') {
    const f = curFile(shot.video)
    if (f) {
      const vid = document.createElement('video')
      vid.className = 'modal-thumb'
      vid.src = api.mediaUrl(absOf(f))
      vid.controls = true
      box.appendChild(vid)
    }
    const v = curVer(shot.video)
    if (v?.srt) box.appendChild(field('字幕文件', 'f-srt', v.srt, 'text', true))

    const lastFrameRel = String(shot.lastFrame || '').trim()
    box.appendChild(el('h5', 'lines-seg-h', 'Tela H3 FL2VA 收尾帧'))
    box.appendChild(el('p', 'hint', '选择后会复制进当前项目；启用「Tela · H3 视频 · 首尾帧（FL2VA）」时，镜头图作为首帧、此图作为收尾帧。'))
    if (lastFrameRel) {
      const lastFrame = el('img', 'modal-thumb')
      lastFrame.src = api.mediaUrl(absOf(lastFrameRel))
      lastFrame.alt = 'FL2VA 收尾帧'
      box.appendChild(lastFrame)
      box.appendChild(el('div', 'meta-line', `已设置：${lastFrameRel}`))
    } else {
      box.appendChild(el('p', 'muted', '尚未设置收尾帧'))
    }
    const frameActions = el('div', 'lines-seg-acts')
    const pickLast = el('button', 'mini', lastFrameRel ? '更换收尾帧' : '选择收尾帧')
    pickLast.onclick = async () => {
      const picked = await api.pickImage().catch((e) => ({ ok: false, error: e.message }))
      if (!picked?.ok) return toast(picked?.error || '选择图片失败', 'error')
      if (picked.data?.canceled || !picked.data?.filePath) return
      const saved = await api.setShotLastFrame(state.project.id, shot.id, picked.data.filePath).catch((e) => ({ ok: false, error: e.message }))
      if (!saved?.ok) return toast(saved?.error || '保存收尾帧失败', 'error')
      await refreshProject()
      openCardModal('video', shot.id)
      toast('收尾帧已复制到项目')
    }
    frameActions.appendChild(pickLast)
    if (lastFrameRel) {
      const clearLast = el('button', 'mini', '清除收尾帧')
      clearLast.onclick = async () => {
        const saved = await api.setShotLastFrame(state.project.id, shot.id, '').catch((e) => ({ ok: false, error: e.message }))
        if (!saved?.ok) return toast(saved?.error || '清除收尾帧失败', 'error')
        await refreshProject()
        openCardModal('video', shot.id)
        toast('已清除收尾帧')
      }
      frameActions.appendChild(clearLast)
    }
    box.appendChild(frameActions)
    return box
  }

  if (tab === 'audio') {
    const f = curFile(shot.audio)
    if (f) {
      const a = document.createElement('audio')
      a.src = api.mediaUrl(absOf(f))
      a.controls = true
      a.style.width = '100%'
      box.appendChild(a)
    }
    return box
  }

  return box
}

function field(label, cls, value, type = 'text', readonly = false) {
  const lab = el('label', 'form-row')
  lab.appendChild(el('span', 'form-label', label))
  const i = document.createElement('input')
  i.className = cls
  i.type = type
  i.value = value ?? ''
  if (readonly) i.readOnly = true
  lab.appendChild(i)
  return lab
}

/**
 * 多行输入框。
 *
 * @param {string} label
 * @param {string} cls     textarea 的 class（保存时按它取值）
 * @param {string} value
 * @param {boolean} [readonly]
 * @param {object} [opts]  { placeholder } —— 只有需要时传，老调用不用改
 */
function area(label, cls, value, readonly = false, opts = {}) {
  const lab = el('label', 'form-row')
  lab.appendChild(el('span', 'form-label', label))
  const t = document.createElement('textarea')
  t.className = cls
  t.rows = 3
  t.value = value ?? ''
  if (opts.placeholder) t.placeholder = opts.placeholder
  if (readonly) t.readOnly = true
  lab.appendChild(t)
  growTextarea(t)
  return lab
}

/**
 * 多行框按内容自动长高。
 *
 * 固定 rows 是死高度：行高改大一点、或者内容多一行，最后一行就被框边切掉半个字，
 * 看起来像渲染坏了。这里让它自己撑开，内容改了一行也跟着变。
 */
function growTextarea(t) {
  if (!t) return
  const fit = () => {
    t.style.height = 'auto'
    // +2 是边框，少算 2px 就会切掉最后一行
    t.style.height = `${t.scrollHeight + 2}px`
  }
  requestAnimationFrame(fit)
  t.addEventListener('input', fit)
  t.addEventListener('focus', fit)
  return t
}

async function saveCardModal() {
  const { type, shotId, chapterId, characterId } = state.modal ?? {}
  const p = state.project
  if (!p || !type) return
  const body = paneBody()

  if (type === 'character') {
    const patch = {
      name: body.querySelector('.f-ch-name').value.trim(),
      role: body.querySelector('.f-ch-role').value.trim(),
      look: body.querySelector('.f-ch-look').value.trim(),
      lookEn: body.querySelector('.f-ch-lookEn').value.trim(),
      // appearance / outfit / props 的编辑框删了（内容都在「外形」里）。
      // 不传这三个字段 = patchCharacter 不会动它们，project.json 里的数据照旧留着，
      // 出图锚点、角色名册那些回落链还能读得到。
      showcaseZh: body.querySelector('.f-ch-showcaseZh').value.trim(),
      showcaseEn: body.querySelector('.f-ch-showcaseEn').value.trim(),
    }
    // 身份锚 / 形态增量只有多形态角色才有那几块。没有就跳过 ——
    // 直接 querySelector().value 会在 null 上炸。
    for (const [sel, key] of [
      ['.f-ch-identityEn', 'identityEn'],
      ['.f-ch-identity', 'identity'],
      ['.f-ch-formDeltaEn', 'formDeltaEn'],
      ['.f-ch-formDelta', 'formDelta'],
    ]) {
      const node = body.querySelector(sel)
      if (node) patch[key] = node.value.trim()
    }
    const r = await api.patchCharacter(p.id, characterId, patch)
    // 2026-12-06 审计：原来这里先存音色、后判 r.ok，顺序是反的 ——
    // 角色主体存失败时，音色反而已经写进去了；而且音色那一步既没包 try
    // 也没看返回，失败就静默（用户「明明改过」却还是旧声音，成片要重做）。
    // 现在：主体先判成败，音色单独兜住并明确说没存上。
    if (!r.ok) { toast(r.error, 'error'); return false }
    // 音色设定单独存（走 voiceProfile，不走角色主体字段）
    const vpPatch = {
      voiceBrief: body.querySelector('.f-ch-voiceBrief').value.trim(),
      matchedVoice: body.querySelector('.f-ch-voice').value,
      rate: body.querySelector('.f-ch-rate').value.trim(),
    }
    let voiceErr = ''
    try {
      await api.patchVoiceProfile(p.id, patch.name, vpPatch, (p.characters ?? []).find((c) => c.id === characterId)?.form || '')
    } catch (e) {
      voiceErr = e?.message || String(e)
    }
    await refreshProject()
    if (voiceErr) toast(`角色信息已保存，但音色没存上：${voiceErr}`, 'error')
    else toast('已保存')
    return true
  }

  if (type === 'project') {
    const title = String(body.querySelector('.f-pj-title')?.value ?? '').trim()
    if (title && title !== p.title) {
      const rt = await api.patchProject(p.id, { title })
      if (!rt.ok) return toast(rt.error, 'error')
      if (state.project?.id === p.id) state.project.title = title
      renderProjectList()
      renderHeader()
    }
    const aspectRatio = body.querySelector('.f-pj-aspect').value
    const styleId = body.querySelector('.f-pj-style').value
    // 分镜画风：留空 = 跟项目画风（老项目没有这个字段，读出来是 undefined，一样走空）
    const shotStyleId = String(body.querySelector('.f-pj-shot-style')?.value ?? p.shotStyle ?? '')
    const shotScene = String(body.querySelector('.f-pj-scene')?.value ?? p.shotScene ?? '').trim()
    const dur = Math.max(10, Math.min(1200, Number(body.querySelector('.f-pj-duration').value) || 0))
    const styleChanged = styleId && styleId !== p.style
    const shotStyleChanged = shotStyleId !== (p.shotStyle || '')
    const r1 = await api.patchProject(p.id, { aspectRatio, style: styleId, shotStyle: shotStyleId, shotScene })
    if (!r1.ok) return toast(r1.error, 'error')
    if ((p.chapters?.length ?? 0) > 1) {
      if (dur) await api.patchChapter(p.id, currentChapter().id, { duration: dur })
    } else if (dur) {
      await api.patchProject(p.id, { duration: dur })
    }
    await refreshProject()
    // 换风格不会重画已有的图 —— 它们还是按旧风格的提示词画的。
    // 不说清楚的话，用户会以为「风格没生效」，其实只是旧图还在。
    if (styleChanged) {
      const drawn = (p.characters ?? []).reduce((n, c) => n + (c.views?.front?.versions?.length ? 1 : 0), 0)
        + (p.shots ?? []).reduce((n, s) => n + (s.image?.versions?.length ? 1 : 0), 0)
      toast(drawn
        ? `风格已改成「${styleLabel(styleId)}」，但已有 ${drawn} 张图还是旧风格的 —— 要换就重新出一次`
        : `风格已改成「${styleLabel(styleId)}」`, drawn ? 'warn' : 'info')
    } else if (shotStyleChanged) {
      // 分镜画风只影响分镜图，人物卡不受影响 —— 说清楚要重画哪一批。
      const shots = (p.shots ?? []).filter((s) => s.image?.versions?.length).length
      toast(shotStyleId
        ? (shots ? `分镜画风已改成「${styleLabel(shotStyleId)}」，${shots} 个已有图的分镜要重新出一次才换风格` : `分镜画风已改成「${styleLabel(shotStyleId)}」`)
        : (shots ? `分镜画风已改回跟项目画风，${shots} 个分镜要重新出一次才换风格` : '分镜画风已改回跟项目画风'),
      shots ? 'warn' : 'info')
    } else {
      toast('设置已更新')
    }
    return true
  }

  if (type === 'script') {
    const g = (c) => body.querySelector(c).value
    const patch = {
      name: g('.f-name').trim(),
      duration: Number(g('.f-duration')) || 5,
      shotSize: g('.f-shotSize').trim(),
      cameraMove: g('.f-cameraMove').trim(),
      visualZh: g('.f-visualZh').trim(),
      subtitle: g('.f-subtitle').trim(),
      scriptLinesText: g('.f-scriptLinesText').trim(),
      videoPromptZh: g('.f-videoPromptZh').trim(),
      sfx: g('.f-sfx').trim(),
      transition: g('.f-transition').trim(),
      refCharacters: g('.f-refCharacters').split(/[，,、\s]+/).map((s) => s.trim()).filter(Boolean),
      forms: collectShotForms(),
    }
    const r = await api.patchScript(p.id, shotId, patch, { syncVisualEn: true })
    if (!r.ok) { toast(r.error, 'error'); return false }
    if (r.data?.visualEnWarning) toast(r.data.visualEnWarning, 'warn')
    await refreshProject()
    toast('已保存')
    return true
  }

  if (type === 'lines') {
    const rows = [...body.querySelectorAll('.line-edit')]
    const all = rows.map((row) => ({
      who: row.querySelector('.le-who').value.trim(),
      text: row.querySelector('.le-text').value.trim(),
      voice: '',
      emotion: '',
    }))
    const lines = all.filter((l) => l.text)
    // 2026-12-06 审计：原来 .filter(l => l.text) 一步到位 ——
    // 把台词框里的字全删掉再点保存，等于静默删掉这一镜的所有台词行，
    // 用户以为「先清空、等会儿再写」，回来发现台词没了（连谁说的都没了）。
    // 现在：真删掉了内容就先问一句，说清是删几行、还剩几行。
    const dropped = all.length - lines.length
    if (dropped > 0) {
      const ok = await askConfirm({
        title: '这几行台词是空的',
        desc: `有 ${dropped} 行台词框里没字，保存后这几行就没了${lines.length ? `，这一镜只剩 ${lines.length} 行` : '，这一镜会一句台词都没有'}。\n\n想删掉就这样存；只是暂时清空的话点取消，先把字填回去再存。`,
        okText: '删掉这些行',
        cancelText: '先不存',
        danger: true,
      })
      if (!ok) return false
    }
    const r = await api.patchLines(p.id, shotId, lines)
    if (!r.ok) { toast(r.error, 'error'); return false }
    await refreshProject()
    toast(dropped > 0 ? `已保存，删掉了 ${dropped} 行空台词` : '已保存')
    return true
  }
  return true
}

function fmtTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// ==================================================================== 杂项

function setBusy(b, msg = '') {
  state.busy = b
  const s = $('#status')
  s.textContent = b ? msg : ''
  s.classList.toggle('busy', b)
  // 卡片模式把 composer 连 #status 一起藏了，状态得同时写进展开页底栏
  const ps = $('#pane-status')
  if (ps) {
    ps.textContent = b ? msg : ''
    ps.className = b ? 'hint busy' : 'hint'
  }
}

// ---------------------------------------------------------------- 任务进度条
//
// 所有会等的动作都要有进度条 —— 光有一句灰字「正在想…」，用户不知道它是
// 卡住了还是没开始、还剩多久。两类进度：
//   有分母（批量出图/视频/配音、切章）→ 真实的 n/N 百分比
//   没分母（一次模型调用）→ 不定长滑动条 + 计时，至少让人看到它在走

/** 目前顶栏上那条「不定长」进度条隶属哪个任务（单任务用）。 */
/** 日志区是否自动贴底：用户往上翻看历史时别硬拉回底部。重画前后靠它续上。 */
let taskLogPinned = true

/**
 * 任务中心按钮上的长任务角标。
 *
 * 任务条贴在页面最底下，滚到卡片区深处就看不见了 —— 用户会以为「是不是卡住了」。
 * 这里把「第几个/共几个（或跑着）+ 已用多久」挂到按钮角上，每秒跟着 tick 更新。
 */
function updateTaskBadge(t, timeText = '') {
  const btn = $('#btn-open-task-center')
  if (!btn) return
  if (!t || t.done) {
    btn.removeAttribute('data-badge')
    btn.classList.remove('busy')
    btn.title = '看阶段断点：哪些阶段做完了、断了从哪续、删掉不要的记录'
    return
  }
  const step = t.total > 0 ? `${Math.min(t.index + 1, t.total)}/${t.total}` : '跑着'
  btn.dataset.badge = t.paused ? '暂停' : step
  btn.classList.toggle('busy', !t.paused)
  btn.title = `${t.title || TASK_LABEL[t.kind] || '任务'} · 已用 ${timeText}${t.paused ? ' · 已暂停' : ''}`
}

function renderTaskBar() {
  const box = $('#task-bar')
  if (!box) return
  const t = state.task
  if (!t) {
    box.innerHTML = ''
    taskLogPinned = true
    updateTaskBadge(null)
    return
  }
  // 重画前记一下旧日志区贴不贴底、滚到哪儿了：
  // 每秒计时 tick 也会重画，往上翻看历史时别硬拉回底部、也别丢滚动位置。
  let oldScrollTop = 0
  const oldLog = box.querySelector('.task-log')
  if (oldLog) {
    oldScrollTop = oldLog.scrollTop
    taskLogPinned = oldLog.scrollHeight - oldLog.scrollTop - oldLog.clientHeight < 24
  }
  box.innerHTML = ''
  const wrap = el('div', 'task-inner')

  // 计时：从 beginTask 开始算，用户能判断「它是不是还活着」。
  // 暂停时用 pausedAt 收尾，计时就冻在停下的那一刻，不会一直往上跳。
  const endAt = t.paused ? (t.pausedAt || Date.now()) : Date.now()
  const sec = Math.max(0, Math.floor((endAt - (t.startedAt || endAt) + (t.pausedMs || 0)) / 1000))
  const timeText = sec >= 60 ? `${Math.floor(sec / 60)}分${String(sec % 60).padStart(2, '0')}秒` : `${sec} 秒`

  const head = el('div', 'task-head')
  head.appendChild(el('span', 'task-title', t.title || TASK_LABEL[t.kind] || '任务'))
  if (t.paused) head.appendChild(el('span', 'task-paused-badge', '已暂停'))
  if (t.done) head.appendChild(el('span', 'task-fail-badge', '没成功'))
  if (t.total > 0) {
    head.appendChild(el('span', 'task-count', `${Math.min(t.index + 1, t.total)}/${t.total}`))
  }
  head.appendChild(el('span', 'task-time', `已用 ${timeText}`))
  if (t.failed?.length) {
    head.appendChild(el('span', 'task-fail', `失败 ${t.failed.length}`))
  }
  const cancel = el('button', 'mini task-cancel', t.done ? '关闭' : (t.canceled ? '正在取消…' : (t.paused ? '放弃' : '取消')))
  cancel.disabled = Boolean(t.canceled) && !t.done
  cancel.onclick = () => (t.done ? endTask() : (t.paused ? abandonPausedTask() : cancelTask()))
  head.appendChild(cancel)
  wrap.appendChild(head)

  const rail = el('div', `progress-rail task-rail${t.total > 0 ? '' : ' indefinite'}`)
  const fill = el('div', 'progress-fill')
  if (t.total > 0) {
    // 分母已知：跑到哪儿一目了然
    const pct = Math.round(((Math.min(t.index, t.total) + (t.stepPct || 0) / 100) / t.total) * 100)
    fill.style.width = `${Math.max(2, Math.min(100, pct))}%`
  } else {
    // 分母未知：交给 CSS 的来回滑动，别画一根永远 0% 的死条
    fill.style.width = '30%'
  }
  rail.appendChild(fill)
  wrap.appendChild(rail)

  if (t.done && t.failNote) {
    wrap.appendChild(el('div', 'task-done-msg', t.failNote))
  }

  // 暂停块：紧贴进度条下面。用户要的就是这个位置 —— 一眼看到「为什么停了」，
  // 以及「换好模型点继续」。已读好的部分都还在盘上，点继续只补剩下的。
  if (t.paused) {
    const box2 = el('div', 'task-paused')
    box2.appendChild(el('div', 'task-paused-msg', t.pauseNote || '任务先停在这儿了。'))
    const acts = el('div', 'task-paused-acts')
    const goCfg = el('button', 'mini', '去设置换模型')
    goCfg.onclick = () => openSettingsDrawer()
    const go = el('button', 'mini primary', '继续')
    go.onclick = () => resumeTask()
    acts.appendChild(goCfg)
    acts.appendChild(go)
    box2.appendChild(acts)
    wrap.appendChild(box2)
  }

  // 逐行日志流：每来一条进度就 append 一行「[秒s] N/总数 文案」，
  // 像控制台那样一眼看到跑到第几步、还剩几步，而不是只显示当前那一句。
  const log = el('div', 'task-log')
  const lines = t.log || []
  for (let i = 0; i < lines.length; i++) {
    const ln = typeof lines[i] === 'string'
      ? { sec: 0, text: lines[i], step: '', total: 0 }
      : lines[i]
    const row = el('div', `task-log-row${i === lines.length - 1 ? ' latest' : ''}`)
    row.appendChild(el('span', 'task-log-sec', `[${ln.sec}s]`))
    if (ln.step) row.appendChild(el('span', 'task-log-step', ln.step))
    row.appendChild(el('span', 'task-log-text', ln.text))
    log.appendChild(row)
  }
  wrap.appendChild(log)

  // 长任务角标：任务条在页面底部，往下滚几屏就看不见了。
  // 把「跑到第几个 / 已用多久」挪到任务中心按钮上，任何时候抬头都能看到它在动。
  updateTaskBadge(t, timeText)

  // 失败清单：每条带一个「重跑」；超过一条时再给一个「全部重跑」——
  // 一整章四十镜挂了三镜，逐条点三次太磨人（用户 37 条）。
  if (t.failed?.length) {
    const list = el('div', 'task-failed')
    if (t.failed.length > 1) {
      const headRow = el('div', 'task-failed-head')
      headRow.appendChild(el('span', 'tfr-id', `${t.failed.length} 个失败`))
      const allRetry = el('button', 'mini primary', '全部重跑')
      allRetry.onclick = async () => {
        allRetry.disabled = true
        allRetry.textContent = '重跑中…'
        // 逐条串行：这些请求本身就是在打同一个通道，一起发只会一起被限流
        for (const f of [...t.failed]) {
          try { await retryFailed(f.id) } catch { /* 单条失败继续下一条 */ }
        }
        allRetry.disabled = false
        allRetry.textContent = '全部重跑'
      }
      headRow.appendChild(allRetry)
      list.appendChild(headRow)
    }
    for (const f of t.failed) {
      const row = el('div', 'task-failed-row')
      row.appendChild(el('span', 'tfr-id', f.id))
      row.appendChild(el('span', 'tfr-err', f.error || '失败'))
      const retry = el('button', 'mini', '重跑')
      retry.onclick = () => retryFailed(f.id)
      row.appendChild(retry)
      list.appendChild(row)
    }
    wrap.appendChild(list)
  }
  box.appendChild(wrap)
  // 滚动位置必须在 wrap 进 DOM 之后再恢复：detached 元素没有布局，
  // 提前设 scrollTop 会被吞掉 —— 每秒计时 tick / 每来一条进度都会整条重画，
  // 于是用户往下翻看历史时会被一次次弹回顶部，下面的内容根本停不住。
  if (taskLogPinned) log.scrollTop = log.scrollHeight
  else log.scrollTop = oldScrollTop
  // 暂停/结束时不再排每秒重画 —— 计时已经冻住，再刷也不会变，纯浪费。
  if (!t.paused && !t.done) scheduleTaskTick()
}

/** 每秒重画一次进度条（为了计时走动），有任务时才排。 */
let taskTickTimer = null
function scheduleTaskTick() {
  if (taskTickTimer) return
  taskTickTimer = setInterval(() => {
    if (!state.task || state.task.done) {
      clearInterval(taskTickTimer)
      taskTickTimer = null
      return
    }
    renderTaskBar()
  }, 1000)
}

function beginTask(kind, { total = 0, title = '' } = {}) {
  // 2026-12-06 审计：后端的「取消」是一个全局记号，原来只有一处（批量出图那条路）
  // 会把它清掉。于是用户在任何一个批量任务里点过取消之后，出图/出视频/配音/
  // 拆分镜/提升画质这五条最常用的路一开跑就立刻被判「已取消」，一张都不出，
  // 界面也不说为什么 —— 用户只能关掉软件重开。
  // 清记号这件事必须发生在「每个任务开跑前」，所以放在这里，一处管全部。
  api.resetCancel?.(state.project?.id || '').catch(() => {})
  state.task = {
    kind, total, index: 0, title, message: '', failed: [], canceled: false,
    startedAt: Date.now(), stepPct: 0, log: [],
  }
  renderTaskBar()
}

/** 当前任务先说一句「正在干什么」，消灭「不知道有没有开始做」。
 *  d 可选：后端推来的进度对象，用它的 index/total 给日志行补「N/总数」。 */
function noteProgress(message, d) {
  if (!state.task || !message) return
  const patch = { message }
  if (d && typeof d === 'object') {
    if (typeof d.index === 'number') patch.index = d.index
    if (typeof d.total === 'number') patch.total = d.total
  }
  updateTask(patch)
}

/**
 * 文案一变就往日志里追加一行 —— 所有 updateTask({message}) 调用点自动生效，
 * 不用逐个改。同一秒同一句不重复记（出图内部阶段会反复推同一句），日志最多留 200 行。
 */
function updateTask(patch) {
  if (!state.task) return
  const t = state.task
  if (typeof patch.message === 'string' && patch.message && patch.message !== t.message) {
    const log = t.log || (t.log = [])
    const sec = Math.max(0, Math.floor((Date.now() - (t.startedAt || Date.now()) + (t.pausedMs || 0)) / 1000))
    const last = log[log.length - 1]
    if (!(last && last.sec === sec && last.text === patch.message)) {
      const total = Number(patch.total ?? t.total) || 0
      let step = typeof patch.step === 'string' ? patch.step : ''
      // 文案里已经写了「第 27/54」这类分数就不重复补，避免两列 N/总数
      if (!step && total > 1 && Number.isFinite(patch.index) && !/\d+\s*\/\s*\d+/.test(patch.message)) {
        step = `${Math.min(patch.index + 1, total)}/${total}`
      }
      log.push({ sec, text: patch.message, step, total })
      if (log.length > 200) log.shift()
    }
  }
  Object.assign(t, patch)
  renderTaskBar()
}

function endTask() {
  // 只清「本任务自己写过」的落盘断点：别按 kind 盲清 —— 同 kind 的单镜任务
  // 收尾时不能把「暂停中的批量」那份断点删掉。
  const owner = ownedCheckpoint(state.task)
  if (owner) {
    try { api.clearTask?.(owner.pid, owner.kind) } catch { /* 清不掉不影响 */ }
  }
  state.task = null
  if (taskTickTimer) { clearInterval(taskTickTimer); taskTickTimer = null }
  renderTaskBar()
}

/**
 * 点取消。
 *
 * 2026-11-11 修的坑：以前这里**只**改前端标记，主进程完全不知道，照样把剩下的
 * 角色/镜头全画完 —— 进度条写着「正在取消…」，实际一直在跑。现在必须通知主进程。
 *
 * 取消分两种力度：
 *   1. 能立刻停的（画图/画视频/配音/补帧）：signal 一路传到底，正在跑的这一条会被掐断。
 *   2. 停不掉的（大模型一次请求要跑几十秒，钱已经付了）：等它跑完，循环边界跳出。
 * 所以这里不再承诺「等这一条跑完」，只说「正在取消」，实际停在哪由链路决定。
 */
function cancelTask() {
  if (!state.task || state.task.canceled) return
  state.task.canceled = true
  updateTask({ message: '正在取消…' })
  // 通知主进程置位；万一 IPC 挂了也把前端标记留着，至少不会重复点
  api.abortTask?.(state.project?.id || '').catch(() => {})
  api.hyperframesCancel?.(state.project?.id || '').catch(() => {})
}

/**
 * 额度类错误的判据。
 *
 * 为什么不能只看「失败了」：账号没额度是**整个任务都做不下去**，
 * 不是这一镜的问题 —— 继续往下跑只会把剩下几十条全记成失败。
 * 正确做法是当场停下来、保住已完成的，等用户换个模型接着跑。
 *
 * 主进程那边已经给这类错误打了 code=QUOTA_EXHAUSTED，这里两边都认：
 * code 优先（准），文案兜底（个别服务商把额度写成别的措辞）。
 */
const QUOTA_TEXT_RE = /没有可用额度|余额不足|额度不足|免费额度|资源包|欠费|overdue|"code"\s*:\s*"?1113|free-models-per-day|free usage limit|free quota|daily quota|no available resource/i

function isQuotaResult(r) {
  if (!r || r.ok !== false) return false
  if (r.code === 'QUOTA_EXHAUSTED') return true
  return QUOTA_TEXT_RE.test(String(r.error || ''))
}

function isQuotaException(e) {
  if (e?.code === 'QUOTA_EXHAUSTED') return true
  return QUOTA_TEXT_RE.test(String(e?.message || e || ''))
}

/** 暂停时给用户看的那句话。 */
function quotaNote(detail) {
  const tail = String(detail || '').trim()
  return `这个账号没有可用额度了，任务先停在这儿。已经做好的都留着，换好模型点「继续」接着跑。`
    + (tail ? `（服务商原话：${tail.slice(0, 80)}）` : '')
}

/**
 * 把任务切成暂停态。
 * @param {string} note 给用户看的原因
 * @param {() => Promise<any>} [run] 点「继续」时重新调起的那个函数（不传就只能放弃）
 */
function pauseTask(note, run, resumeData) {
  const t = state.task
  if (!t || t.paused) return
  t.paused = true
  t.pausedAt = Date.now()
  t.pauseNote = note
  t.resume = run ? { run } : null
  t.message = note
  const log = t.log || (t.log = [])
  const sec = Math.max(0, Math.floor((t.pausedAt - (t.startedAt || t.pausedAt) + (t.pausedMs || 0)) / 1000))
  log.push({ sec, text: note, step: '', total: t.total || 0 })
  if (log.length > 200) log.shift()
  if (taskTickTimer) { clearInterval(taskTickTimer); taskTickTimer = null }
  // 渲染层批量断点落盘：任务条只活内存，重启就没了。写进 .tasks/<kind>.json，
  // 重启后 checkPausedTasks 按 resume 指令还原「只补剩下的」。
  if (resumeData && state.project?.id && RENDER_BATCH_KINDS.includes(t.kind)) {
    t.checkpointOwner = { pid: state.project.id, kind: t.kind }
    try { api.taskStateWrite?.(state.project.id, t.kind, makeCheckpoint(t, resumeData)) } catch { /* 写盘失败不挡界面 */ }
  }
  renderTaskBar()
}

/**
 * 点「继续」：用**当前设置里选中的模型**把剩下的做完。
 *
 * 为什么直接重跑就行：抽角色/聚类这两步的每一批结果都按内容指纹缓存在
 * 项目目录里（core/task-state.js），重跑时已读过的段直接从缓存回放、不再花钱；
 * 出图/出视频/配音本来就逐条落盘，重跑只会挑还没做的那几条。
 * 所以「换模型 + 继续」不需要额外的续跑参数。
 */
async function resumeTask() {
  const t = state.task
  if (!t?.paused) return
  const run = t.resume?.run
  // 续跑即消费断点：新的一轮若又撞额度会自己重写一份，别留旧的假暂停条。
  const owner = ownedCheckpoint(t)
  state.task = null
  renderTaskBar()
  if (owner) { try { await api.clearTask?.(owner.pid, owner.kind) } catch { /* 清不掉不影响 */ } }
  if (!run) return
  try {
    await run()
  } catch (e) {
    toast(`继续失败：${friendly(e)}`, 'error')
  }
}

/** 点「放弃」：连盘上的断点和批级缓存一起清掉，下次从头来。 */
async function abandonPausedTask() {
  const t = state.task
  if (!t) return
  endTask()
  const id = state.project?.id
  if (!id) return
  try {
    // 核心层三类 + 本次渲染层批量断点，都清一遍，别留半份缓存让下次跑出奇怪的结果
    const kinds = new Set(['extract', 'extract-cluster', 'shots'])
    const owner = ownedCheckpoint(t)
    if (owner?.kind) kinds.add(owner.kind)
    for (const k of kinds) {
      await api.clearTask(id, k)
    }
  } catch { /* 清不掉也不影响，下次跑会自然覆盖 */ }
  toast('已放弃，断点清掉了', 'info')
}

/** 设置抽屉统一入口（暂停块里的「去设置换模型」也走这里）。 */
function openSettingsDrawer() {
  $('#drawer')?.classList.add('show')
  // 回到上次看的那一类（localStorage，不进 config.json —— 那是「保存界面」的事）。
  // 放这里而不是 renderSettings 里：切分类只该在「打开」时恢复一次，
  // 用户点着导航的时候不能被一次重绘拉回旧分类。
  let last = 'general'
  try { last = localStorage.getItem('settingsCat') || 'general' } catch { /* 读不到就用通用 */ }
  setSettingsCat(last)
  // 本地 whisper 装没装是环境事实，每次开抽屉都重查一遍（语音输入那块）
  void paintVoiceSettings()
  refreshComfyStatus(true).catch(() => {})
  refreshLiveModels().catch(() => {})
  // 本机网关的路由组是用户随时在编的，进设置就当场上网关读一次（不吃缓存）
  refreshMagpieLive(true).catch(() => {})
  // magpie 一保存就推过来（主进程盯着 providers.json）——这是「立刻」那条路
  startMagpieRoutesFeed()
  // 兜底：账本读不到（magpie 换目录/没授权）时每 15 秒再问一次网关
  startMagpiePoll()
  // 免费标记要现读账号目录（loomy 的促销写在模型 name 里），拉到后重画一次
  loadFreeModels().then((got) => { if (got) renderSettings() }).catch(() => {})
}

/** 打开设置抽屉并直接落到某一类（右上角下拉的「加一个预设」走这里）。 */
function openSettingsAt(cat) {
  openSettingsDrawer()
  setSettingsCat(cat || 'general')
}

/** 重跑失败的某一镜。 */
async function retryFailed(id) {
  if (!state.task) return
  const kind = state.task.kind
  const f = state.task.failed.find((x) => x.id === id)
  if (!f) return
  updateTask({ message: `重跑 ${id}…` })
  try {
    // 2026-12-06：主进程的 IPC 失败时**不抛错**，返回的是 { ok:false, error }。
    // 原来这里只写 try/catch、不看返回值，所以补跑失败也会走到下面
    // 「补好了」那一行、并从失败名单里删掉 —— 界面显示全好了，其实一张都没出来。
    let r = null
    if (kind === 'image') r = await api.shotImage(state.project.id, id, {})
    else if (kind === 'video') r = await api.shotVideo(state.project.id, id, {})
    else if (kind === 'audio') r = await api.shotAudio(state.project.id, id, {})
    else if (kind === 'transcribe') r = await api.transcribeShot(state.project.id, id, { persist: true })
    if (r && r.ok === false) throw new Error(r.error || '这一镜没补成')
    state.task.failed = state.task.failed.filter((x) => x.id !== id)
    updateTask({ message: `${id} 补好了` })
    await refreshProject()
  } catch (e) {
    // 失败就把它留在名单里，让用户能再点一次 —— 别把「还在失败」显示成「补好了」。
    updateTask({ message: `${id} 还是失败：${friendly(e)}` })
  }
}

/**
 * 批量任务互斥：出图 / 出视频 / 配音同时只允许跑一个。
 * 三家模型共用一个进程和一条通道，并发会互相打断（尤其视频要跑几分钟）。
 * 返回一个 release 函数；拿不到锁就返回 null。
 */
const TASK_LABEL = {
  image: '出图',
  video: '生成视频',
  audio: '配音',
  chapter: '导入单章',
  chapters: '切章节卡',
  shots: '拆分镜',
  characters: '出角色视图',
  novel: '读小说',
  film: '成片',
  'edit-plan': 'AI 排剪',
  hyperframes: 'HyperFrames 出片',
  transcribe: '语音转录',
  subtitle: '字幕卡',
  vision: '看画面',
  regen: '重写卡',
  enhance: '一键优化',
  probe: '实测思考',
  voiceSample: '声音源',
  voiceDesign: '生成音色',
  voiceProfile: '音色方案',
  clearLines: '清空台词卡',
}

/**
 * 跑一个「一次还没完」的活，并且全程有进度条。
 *
 * 这类动作（出大纲、拆分镜、读小说、定音色、删卡…）每一步都是黑盒 wait，
 * 原来只有一行灰字，用户分不清「还没开始」和「卡死了」。这里统一：
 *   开头立刻出条 + 计时 + 当前在干什么；
 *   IPC 推上来的每条 onProgress 都记成一行日志（[秒s] N/总数 文案），
 *   像控制台那样一眼看到跑到第几步、还剩几步；
 *   结束（成功失败都算）立刻收条，并留一句结论。
 *
 * @param {string} kind  TASK_LABEL 里的键，决定默认标题
 * @param {string} title 覆盖标题，可空
 * @param {string} begin 开头那句话
 * @param {() => Promise<any>} fn 真正干活的
 * @param {(msg:string)=>void} [onMsg] 想自己接管进度文案时传（比如过滤 phase）
 */
async function withProgress(kind, title, begin, fn, onMsg, resumeOpts) {
  beginTask(kind, { title })
  // 每个批量任务开跑前清掉上一次的取消标记，免得刚启动就被上一次的取消带停。
  // 这里必须 await：保证「清零」比这次批量的第一个 IPC 先到主进程。
  await api.resetCancel?.(state.project?.id || '').catch(() => {})
  updateTask({ message: begin })
  setBusy(true, begin)
  const off = api.onProgress((d) => {
    const msg = d?.message || d?.stage || ''
    if (!msg) return
    // 每条进度都记成一行日志（带 N/总数），不再只覆盖当前那一句
    noteProgress(msg, d)
    if (onMsg) onMsg(msg)
  })
  // 额度类错误要暂停，不能当成「这条失败了」收条走人 —— 任务得留在屏幕上，
  // 等用户换模型点继续。所以这里拦一道，别让 finally 把任务栏清掉。
  let paused = false
  let held = false
  try {
    const r = await fn()
    // 用户点了取消：主进程在当前这一条跑完后停下、返回已完成的结果。
    // 这是「按预期停下」，不是失败 —— 别钉「没成功」。
    if (state.task?.canceled) {
      const done = Array.isArray(r?.data) ? r.data.filter((x) => x?.ok).length : 0
      toast(done ? `已取消，做好的 ${done} 个都留着` : '已取消', 'info')
      return r
    }
    if (isQuotaResult(r)) {
      // 批量类给了 resumeOpts：续跑只补剩余项，别把原 fn 用全集重跑一遍。
      const rerun = resumeOpts ? () => resumeOpts.fn() : () => withProgress(kind, title, begin, fn, onMsg, resumeOpts)
      pauseTask(quotaNote(r.error), rerun, resumeOpts ? { type: resumeOpts.type, ids: resumeOpts.ids || [], data: resumeOpts.data ?? null } : null)
      paused = true
    } else if (r && r.ok === false) {
      // 真失败：别把任务栏连日志一起清空，留一行错误让人看清为什么没出图
      failTask(r.error, kind)
      held = true
    }
    return r
  } catch (e) {
    // 2026-12-07：中途被硬取消（signal.abort）时 IPC 会直接 reject，走不到上面那段。
    // 那不是失败 —— 别钉红条，清掉任务栏就行。
    if (state.task?.canceled || /已取消|AbortError|aborted/i.test(String(e?.message || e))) {
      toast('已取消', 'info')
      return { ok: false, canceled: true, error: '已取消' }
    }
    if (isQuotaException(e)) {
      const rerun = resumeOpts ? () => resumeOpts.fn() : () => withProgress(kind, title, begin, fn, onMsg, resumeOpts)
      pauseTask(quotaNote(e?.message || e), rerun, resumeOpts ? { type: resumeOpts.type, ids: resumeOpts.ids || [], data: resumeOpts.data ?? null } : null)
      paused = true
      return { ok: false, error: friendly(e), code: 'QUOTA_EXHAUSTED' }
    }
    failTask(friendly(e), kind)
    held = true
    return { ok: false, error: friendly(e), code: '' }
  } finally {
    off()
    setBusy(false)
    if (!paused && !held) endTask()
  }
}

/** 任务没成功：把进度条钉成「没成功」态，留一行错误 + 关闭按钮，不静默清空。 */
function failTask(message, kind) {
  if (!state.task) beginTask(kind, { title: '没成功' })
  const t = state.task
  t.done = true
  t.doneAt = Date.now()
  t.failNote = friendly(message) || '出了点问题，重试一次；还不行就重启软件。'
  if (taskTickTimer) { clearInterval(taskTickTimer); taskTickTimer = null }
  renderTaskBar()
}

function acquireTask(kind) {
  if (state.busy || state.taskKind) {
    const running = state.taskKind ? TASK_LABEL[state.taskKind] : '另一个任务'
    toast('已有任务在跑（' + running + '），等它跑完再点', 'warn')
    return null
  }
  state.taskKind = kind
  return () => { state.taskKind = null }
}

function toast(text, kind = 'info') {
  const s = $('#status')
  s.textContent = text
  s.className = `status ${kind}`
  // 卡片模式下 #status 被 composer 一起藏了，错误要同时写进展开页底栏，别让人以为没反应
  const ps = $('#pane-status')
  const sticky = kind === 'error' || kind === 'warn'
  if (ps) {
    ps.textContent = text
    ps.className = `hint ${kind}`
  }
  clearTimeout(toast._t)
  toast._t = setTimeout(() => {
    s.textContent = ''
    s.className = 'status'
    // 卡片模式下错误/警告留在展开页底栏，别自动抹掉；普通提示跟着 #status 一起收
    if (!sticky && ps) { ps.textContent = ''; ps.className = 'hint' }
  }, 4000)
}

function fatal(msg) {
  const box = $('#messages')
  box.innerHTML = ''
  const d = el('div', 'welcome')
  d.appendChild(el('h2', null, '启动失败'))
  d.appendChild(el('p', null, msg))
  box.appendChild(d)
}

// ---------------------------------------------------------------- 新建项目

/**
 * 通用输入弹层 —— 替代 window.prompt。
 *
 * 为什么不用 window.prompt：**Electron 不支持它**，调用直接抛
 * "prompt() is not supported."，异常会把整个 onclick 中断掉，
 * 表现为「按钮点了没反应」。项目里原来有两处这么写，都是死代码。
 *
 * @returns {Promise<string|null>} 确定返回输入值（可为空串），取消返回 null
 */
/**
 * 只问「做不做」的确认框（复用 ask 弹层的样式，但把输入框藏起来）。
 *
 * 为什么不用 window.confirm：Electron 里它是原生模态，
 * 会挡住整个窗口且样式不可控，和这套界面完全不搭。
 */
function askConfirm({ title = '确认', desc = '', okText = '确定', cancelText = '取消', danger = false, remember = '' } = {}) {
  // 「这次记住，下次别再问」：同一个 key 记住后，这里直接放行，不再弹。
  // 只给**重复性、可预期**的动作用（出图这种一晚上点十几遍的）；
  // 删除类永远别传 remember —— 删东西弹一次不嫌烦。
  const NOASK = 'manju.noask.'
  if (remember && localStorage.getItem(NOASK + remember) === '1') return Promise.resolve(true)
  return new Promise((resolve) => {
    const box = $('#modal-ask')
    if (!box) return resolve(false)
    $('#ask-title').textContent = title
    $('#ask-desc').textContent = desc
    $('#ask-desc').style.display = desc ? '' : 'none'
    const input = $('#ask-input')
    input.style.display = 'none'
    const ok = $('#btn-ask-ok')
    const cancel = $('#btn-ask-cancel')
    ok.textContent = okText
    ok.classList.toggle('danger', Boolean(danger))
    // cancelText 传空字符串 = 只留一个「知道了」的告知框（概览那种）
    cancel.textContent = cancelText || '取消'
    cancel.hidden = !cancelText

    // 勾选框动态插在按钮行上面，用完就拆 —— #modal-ask 是常驻 DOM，
    // 不拆的话下次 askConfirm / askText 会看到上一个弹层留下的勾选状态。
    let chkWrap = null
    let chk = null
    if (remember) {
      const inner = box.querySelector('.modal-box')
      const acts = inner?.querySelector('.modal-actions')
      if (inner) {
        chkWrap = el('label', 'ask-remember')
        chk = document.createElement('input')
        chk.type = 'checkbox'
        chkWrap.appendChild(chk)
        chkWrap.appendChild(el('span', null, '这次记住，下次别再问'))
        if (acts) inner.insertBefore(chkWrap, acts)
        else inner.appendChild(chkWrap)
      }
    }

    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      if (v && remember && chk?.checked) {
        localStorage.setItem(NOASK + remember, '1')
        toast('记住了，以后这个动作不再问（想恢复去设置里「恢复默认设置」）')
      }
      chkWrap?.remove()
      box.classList.remove('show')
      input.style.display = ''
      ok.textContent = '确定'
      ok.classList.remove('danger')
      cancel.hidden = false
      cancel.textContent = '取消'
      box.onclick = null
      resolve(v)
    }
    ok.onclick = () => finish(true)
    cancel.onclick = () => finish(false)
    box.onclick = (e) => { if (e.target === box) finish(false) }

    box.classList.add('show')
    setTimeout(() => ok.focus(), 50)
  })
}

/**
 * 从一组选项里挑一个（带下拉的确认框）。
 * 不复用 #modal-ask：那个弹层里是 textarea，选通道要的是下拉；
 * 硬塞进去会把 askText / askConfirm 抢同一个弹层的状态搅乱。
 * 用同一套 .modal / .modal-box.ask-box 皮肤，动态建、用完就拆。
 */
function askSelect({ title = '请选择', desc = '', options = [], value = '', okText = '确定', cancelText = '取消' } = {}) {
  return new Promise((resolve) => {
    const box = el('div', 'modal show')
    const inner = el('div', 'modal-box ask-box')
    inner.appendChild(el('h2', null, title))
    const d = el('p', 'hint', desc)
    d.style.display = desc ? '' : 'none'
    inner.appendChild(d)
    const sel = document.createElement('select')
    for (const o of options) {
      const op = el('option', null, o.label)
      op.value = o.value
      if (o.value === value) op.selected = true
      sel.appendChild(op)
    }
    inner.appendChild(sel)
    const acts = el('div', 'modal-actions')
    const cancel = el('button', 'btn ghost', cancelText)
    const ok = el('button', 'btn primary', okText)
    acts.appendChild(cancel)
    acts.appendChild(ok)
    inner.appendChild(acts)
    box.appendChild(inner)
    document.body.appendChild(box)

    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      box.remove()
      resolve(v)
    }
    ok.onclick = () => finish(sel.value)
    cancel.onclick = () => finish(null)
    box.onclick = (e) => { if (e.target === box) finish(null) }
    setTimeout(() => sel.focus(), 50)
  })
}

/**
 * 多行「选参考图」弹窗：每行一个要画的形态卡，各自挑一张全身图当参考。
 * 跟 askSelect 一套皮肤（.modal / .modal-box.ask-box），动态建、用完拆。
 * 返回 { [characterId]: refCharacterId }；取消返回 null。
 */
function askFormRefPick(groups) {
  return new Promise((resolve) => {
    const box = el('div', 'modal show')
    const inner = el('div', 'modal-box ask-box')
    inner.appendChild(el('h2', null, '选参考图'))
    inner.appendChild(el('p', 'hint',
      '每张要画的形态，各挑一张已有的全身图当参考（保住同一张脸）。'
      + '还没画过全身图的形态不能选；标了「不保脸」的形态本来就不共用同一张脸，选它只作参考。'))

    const sels = []
    for (const g of groups) {
      const row = el('div', 'ref-pick-row')
      const head = el('div', 'ref-pick-head')
      head.appendChild(el('span', 'ref-pick-name', g.name))
      head.appendChild(el('span', 'ref-pick-form', g.form || '默认形态'))
      row.appendChild(head)

      const sel = document.createElement('select')
      for (const o of g.options) {
        const op = el('option', null, o.note ? `${o.label}（${o.note}）` : o.label)
        op.value = o.id
        op.disabled = Boolean(o.disabled)
        if (o.id === g.selected) op.selected = true
        sel.appendChild(op)
      }
      row.appendChild(sel)
      sels.push({ characterId: g.characterId, sel })
      inner.appendChild(row)
    }

    const acts = el('div', 'modal-actions')
    const cancel = el('button', 'btn ghost', '取消')
    const ok = el('button', 'btn primary', '开始生成')
    acts.appendChild(cancel)
    acts.appendChild(ok)
    inner.appendChild(acts)
    box.appendChild(inner)
    document.body.appendChild(box)

    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      box.remove()
      resolve(v)
    }
    ok.onclick = () => {
      const out = {}
      for (const s of sels) out[s.characterId] = s.sel.value
      finish(out)
    }
    cancel.onclick = () => finish(null)
    box.onclick = (e) => { if (e.target === box) finish(null) }
    setTimeout(() => sels[0]?.sel.focus(), 50)
  })
}

/**
 * 出图前问一句：这一镜/这批里出场的每个角色，参考图喂全身图还是展示图。
 *
 * 为什么值得多一步：全身图是纯底正面站姿（锁设定最稳），展示图带场景光和动态姿势
 * （喂给编辑类通道更像剧照）。两种都可能出好图，取决于要什么，所以让用户点。
 * 选过的记在项目里（后端 p.shotRefView），下次自动带上。
 *
 * @returns {Promise<{[name:string]:string}|null>} 取消返回 null；没有出场角色返回 {}
 */
async function askShotRefViews(shotIds) {
  const r = await api.shotRefGroups(state.project.id, shotIds)
  if (!r.ok) return {}
  const d = r.data
  // 后端 2026-12-01 起返回 { cap, groups }（cap = 当前模型能吃几张）；
  // 老版本只返回数组，两种都认，别让一处改动把整个出图流程打挂。
  const groups = Array.isArray(d) ? d : (Array.isArray(d?.groups) ? d.groups : [])
  const cap = Array.isArray(d) ? 3 : (Number(d?.cap) || 3)
  if (!groups.length) return {}
  return askShotRefPick(groups, cap)
}

function askShotRefPick(groups, cap = 3) {
  const MAX_REFS = Math.max(1, Number(cap) || 1)
  return new Promise((resolve) => {
    const box = el('div', 'modal show')
    const inner = el('div', 'modal-box ask-box')
    inner.appendChild(el('h2', null, '参考图用哪张'))
    inner.appendChild(el('p', 'hint',
      `这一镜出场的角色，各自勾要喂给生图模型的图（可以勾多张，这次最多 ${MAX_REFS} 张 —— `
      + '上限跟着「设置 → 生图模型」当前选的那个走，换模型张数就变）。'
      + '全身图是纯底正面站姿，锁设定最稳；展示图带场景和光线，更像剧照。'
      + '选过的会记住，下次出图自动带上。'))

    // 2026-11-11：全局开关，默认开（不吃参考图）。
    // 吃了参考图会走 MOSS 编辑模式（另一套采样 + edit LoRA），画风会跟着参考图跑；
    // 纯文字出图画风更稳，代价是脸没那么像。改完立刻存进配置，下一张就生效。
    const noRefRow = document.createElement('label')
    noRefRow.className = 'ref-pick-noref'
    const noRefBox = document.createElement('input')
    noRefBox.type = 'checkbox'
    noRefBox.checked = state.config?.image?.shotNoRef !== false
    noRefBox.onchange = () => {
      api.patchConfig({ image: { shotNoRef: noRefBox.checked } })
        .then((r) => { if (r?.ok) state.config = r.data })
        .catch(() => {})
    }
    noRefRow.appendChild(noRefBox)
    noRefRow.appendChild(el('span', null, '这次不吃角色参考图（纯文字，画风更稳）'))
    inner.appendChild(noRefRow)

    // 2026-11-22：一个角色可以勾多张（用户报「豆包能吃三张，界面只能选一张」）。
    // 2026-12-01（用户 m01148）：总上限不再写死 3，改由上层按当前模型传进来。
    const sels = []
    const totalChecked = () => sels.reduce((n, s) => n + s.boxes.filter((b) => b.checked).length, 0)
    for (const g of groups) {
      const row = el('div', 'ref-pick-row')
      const head = el('div', 'ref-pick-head')
      head.appendChild(el('span', 'ref-pick-name', g.display || g.name))
      if (g.count > 1) head.appendChild(el('span', 'ref-pick-form', '出场 ' + g.count + ' 镜'))
      row.appendChild(head)

      const boxes = []
      const opts = el('div', 'ref-pick-opts')
      const selected = Array.isArray(g.selected) ? g.selected : (g.selected ? [g.selected] : ['full'])
      for (const o of g.options) {
        const lab = document.createElement('label')
        lab.className = 'ref-pick-opt' + (o.disabled ? ' is-disabled' : '')
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.value = o.view
        cb.disabled = Boolean(o.disabled)
        cb.checked = selected.includes(o.view)
        if (o.tip) lab.title = o.tip
        cb.onchange = () => refreshCount()
        lab.appendChild(cb)
        lab.appendChild(el('span', null, o.label + (o.note ? '（' + o.note + '）' : '')))
        opts.appendChild(lab)
        boxes.push(cb)
      }
      row.appendChild(opts)
      sels.push({ name: g.name, boxes })
      inner.appendChild(row)
    }

    // 快捷两刀：一个角色一个角色点太累，多数时候整批都是同一个答案。
    const quick = el('div', 'ref-pick-quick')
    const setAll = (view) => {
      for (const s of sels) {
        for (const b of s.boxes) {
          if (b.value === view) b.checked = !b.disabled
        }
      }
    }
    const bFull = el('button', 'mini-btn ghost', '全部用全身图')
    bFull.onclick = (e) => { e.preventDefault(); setAll('full') }
    const bShow = el('button', 'mini-btn ghost', '全部用展示图')
    bShow.onclick = (e) => { e.preventDefault(); setAll('showcase') }
    quick.appendChild(bFull)
    quick.appendChild(bShow)
    inner.appendChild(quick)

    // 实时计数：勾多了当场变红说清楚，别等到点「开始出图」才发现被砍掉几张。
    const counter = el('p', 'hint ref-pick-count')
    inner.appendChild(counter)
    function refreshCount() {
      const n = totalChecked()
      counter.textContent = n > MAX_REFS
        ? `已选 ${n} 张，通道只吃前 ${MAX_REFS} 张 —— 想换谁被喂到，就把它勾在更前面`
        : `已选 ${n} / ${MAX_REFS} 张`
      counter.className = 'hint ref-pick-count' + (n > MAX_REFS ? ' error' : '')
    }
    refreshCount()

    const acts = el('div', 'modal-actions')
    const cancel = el('button', 'btn ghost', '取消')
    const ok = el('button', 'btn primary', '开始出图')
    acts.appendChild(cancel)
    acts.appendChild(ok)
    inner.appendChild(acts)
    box.appendChild(inner)
    document.body.appendChild(box)

    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      box.remove()
      resolve(v)
    }
    ok.onclick = () => {
      const out = {}
      for (const s of sels) {
        const views = s.boxes.filter((b) => b.checked).map((b) => b.value)
        // 一个都没勾就按全身图来 —— 全不选等于「这角色没参考」，那是最容易画崩的情况。
        out[s.name] = views.length ? views : ['full']
      }
      finish(out)
    }
    cancel.onclick = () => finish(null)
    box.onclick = (e) => { if (e.target === box) finish(null) }
    setTimeout(() => sels[0]?.boxes[0]?.focus(), 50)
  })
}

/**
 * 配音前的「声音源用谁的」弹窗。
 *
 * 2026-12-01（用户 m01148）：参考音频要和参考图一样能手动选。
 * 每一行是一个说话人（同一个人不同形态是两行），勾上就用他的声音源去克隆。
 * 上限跟着当前配音通道走 —— 克隆类通道只吃 1 段，勾多了只有第一段算数，
 * 所以这里直接按 cap 做单选式约束，不让人勾了个寂寞。
 *
 * @returns {Promise<string[]|null>} 返回勾中的「角色名」数组；取消返回 null
 */
async function askVoiceRefPick(shotIds) {
  const r = await api.voiceRefGroups(state.project.id, shotIds)
  if (!r.ok) return null
  const d = r.data
  const groups = Array.isArray(d?.groups) ? d.groups : []
  const cap = Number(d?.cap) >= 0 ? Number(d.cap) : 1
  if (!groups.length) return []
  // 通道一段都不吃：没什么可选的，直接告诉人，别弹个只能点取消的框。
  if (cap === 0) {
    toast('当前配音通道是枚举音色，不吃参考音频 —— 想用声音源克隆，去设置里换成克隆类通道', 'warn')
    return []
  }
  return new Promise((resolve) => {
    const box = el('div', 'modal show')
    const inner = el('div', 'modal-box ask-box')
    inner.appendChild(el('h2', null, '参考音频用谁的'))
    inner.appendChild(el('p', 'hint',
      `勾上就用这张角色卡的「声音源」去克隆音色（这次最多 ${cap} 段 —— `
      + '上限跟着「设置 → 配音模型」当前选的那个走）。没做声音源的先在角色卡上做一个。'))
    const sels = []
    const totalChecked = () => sels.reduce((n, s) => n + (s.cb.checked ? 1 : 0), 0)
    for (const g of groups) {
      const row = document.createElement('label')
      row.className = 'ref-pick-row' + (g.has ? '' : ' is-disabled')
      const head = el('div', 'ref-pick-head')
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = Boolean(g.selected) && g.has
      cb.disabled = !g.has
      head.appendChild(cb)
      head.appendChild(el('span', 'ref-pick-name', g.display || g.name))
      if (g.form) head.appendChild(el('span', 'ref-pick-form', g.form))
      if (g.count > 1) head.appendChild(el('span', 'ref-pick-form', '说 ' + g.count + ' 句'))
      row.appendChild(head)
      row.appendChild(el('span', 'hint',
        g.has ? `${g.seconds ? g.seconds.toFixed(1) + ' 秒' : '已就绪'}` : '还没做声音源'))
      const self = { name: g.name, cb }
      cb.onchange = () => {
        // 克隆类通道只吃 1 段：勾第二个就把前一个放掉，别让人以为都生效了。
        if (cap === 1 && cb.checked) {
          for (const s of sels) if (s !== self) s.cb.checked = false
        }
        refreshCount()
      }
      sels.push(self)
      inner.appendChild(row)
    }
    const counter = el('p', 'hint ref-pick-count')
    inner.appendChild(counter)
    function refreshCount() {
      const n = totalChecked()
      counter.textContent = cap === 1
        ? (n ? `已选 1 段（这个通道只吃 1 段）` : '没勾 = 不吃参考音频，音色会退回通道默认')
        : `已选 ${n} / ${cap} 段`
      counter.className = 'hint ref-pick-count' + (n > cap ? ' error' : '')
    }
    refreshCount()

    const acts = el('div', 'modal-actions')
    const cancel = el('button', 'btn ghost', '取消')
    const ok = el('button', 'btn primary', '开始配音')
    acts.appendChild(cancel)
    acts.appendChild(ok)
    inner.appendChild(acts)
    box.appendChild(inner)
    document.body.appendChild(box)

    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      box.remove()
      resolve(v)
    }
    ok.onclick = () => finish(sels.filter((s) => s.cb.checked).map((s) => s.name))
    cancel.onclick = () => finish(null)
    box.onclick = (e) => { if (e.target === box) finish(null) }
  })
}

function askText({ title = '请输入', desc = '', value = '', placeholder = '' } = {}) {
  return new Promise((resolve) => {
    const box = $('#modal-ask')
    if (!box) return resolve(null)
    $('#ask-title').textContent = title
    $('#ask-desc').textContent = desc
    $('#ask-desc').style.display = desc ? '' : 'none'
    const input = $('#ask-input')
    input.value = value || ''
    input.placeholder = placeholder || ''

    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      box.classList.remove('show')
      input.onkeydown = null
      box.onclick = null
      resolve(v)
    }
    $('#btn-ask-ok').onclick = () => finish(input.value)
    $('#btn-ask-cancel').onclick = () => finish(null)
    // 点遮罩也算取消；Ctrl+Enter 直接确定（多行输入用 Enter 换行更自然）
    box.onclick = (e) => { if (e.target === box) finish(null) }
    input.onkeydown = (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); finish(input.value) }
      if (e.key === 'Escape') { e.preventDefault(); finish(null) }
    }

    box.classList.add('show')
    setTimeout(() => input.focus(), 50)
  })
}

/**
 * 批量重写角色描述（卡片上勾选的那几个；一个都没勾 = 全部角色）。
 *
 * 和单角色的区别只是「一次问一次方向、套到整批上」——
 * 逐个弹输入框太烦，用户对一批角色通常只有一个大致方向。
 */
async function runCharProfiles() {
  if (!state.project) return
  const chs = state.project.characters ?? []
  if (!chs.length) return toast('还没有角色，先生成大纲', 'warn')
  const picked = selCharIds()
  const targets = picked.length ? chs.filter((c) => picked.includes(c.id)) : chs

  const note = await askText({
    title: `重写 ${targets.length} 个角色的描述`,
    desc: `会对：${targets.slice(0, 6).map((c) => c.name).join('、')}${targets.length > 6 ? ` 等 ${targets.length} 个` : ''}。留空就直接重写。不重画图、不改音色。`,
    placeholder: '例如：都写得更乡土一点；整体偏疲惫感',
  })
  if (note === null) return

  const r = await withProgress('characters', '重写角色描述', `正在重写 ${targets.length} 个角色…`,
    () => api.regenCharacterProfiles(state.project.id, targets.map((c) => c.id), note))
  if (!r.ok) return toast(r.error, 'error')
  await refreshProject()
  const d = r.data
  if (d.canceled) {
    toast(`已取消：做完 ${d.done} 个，剩下 ${d.skipped} 个没动`, 'warn')
  } else if (d.failed) {
    toast(`重写完 ${d.done}/${d.count} 个，${d.failed} 个失败`, 'warn')
  } else {
    toast(`${d.done} 个角色的描述都重写好了`, 'info')
  }
  // 失败/没做的列出来，别让人不知道是哪个
  const bad = (d.results || []).filter((x) => !x.ok && !x.canceled)
  if (bad.length) {
    const box = $('#task-bar')
    if (box) {
      box.innerHTML = ''
      const wrap = el('div', 'task-inner failed')
      const head = el('div', 'task-head')
      head.appendChild(el('span', 'task-title', `没重写成功 ${bad.length} 个`))
      const close = el('button', 'mini task-cancel', '知道了')
      close.onclick = () => { box.innerHTML = '' }
      head.appendChild(close)
      wrap.appendChild(head)
      for (const f of bad) {
        const row = el('div', 'task-failed-row')
        row.appendChild(el('span', 'tfr-id', f.name || f.id))
        row.appendChild(el('span', 'tfr-err', f.error || '失败'))
        wrap.appendChild(row)
      }
      box.appendChild(wrap)
    }
  }
}

/**
 * 让 AI 重写一个角色的描述（外形/英文 tag/性格/弧光/欲望）。
 *
 * 不重画图、不改音色 —— 那两件事在卡上各有自己的按钮。
 */
async function runCharacterProfile(characterId) {
  if (!state.project) return
  const ch = (state.project.characters ?? []).find((c) => c.id === characterId)
  if (!ch) return toast('找不到这个角色', 'error')

  const note = await askText({
    title: `重写「${ch.name}」的设定`,
    desc: '想让 AI 往哪个方向改？留空就直接重写。不会重画图、不改音色。',
    placeholder: '例如：写得更乡土一点；突出他的疲惫；换个更瘦的体型',
  })
  if (note === null) return // 用户取消

  const r = await withProgress('characters', '重写角色描述', `正在重写「${ch.name}」…`,
    () => api.regenCharacterProfile(state.project.id, characterId, note))
  if (!r.ok) return toast(r.error, 'error')
  await refreshProject()
  toast(`「${ch.name}」的设定重写好了`, 'info')
  openCharacterModal(characterId)
}

function openNewProjectModal() {
  // 2026-12-06 审计：首次启动向导（#modal-wizard）和新建项目弹层（#modal-new）
  // 是两个独立的 .modal，都能同时 .show —— 于是「点新建项目」时向导还压在后面，
  // 建完项目一关弹层，向导又冒出来盖住刚建好的工作区（用户以为软件出错了）。
  // 这里先让位：把向导收起来，但**不**记成「已完成」，下次启动还会提醒一次。
  if ($('#modal-wizard')?.classList.contains('show')) closeWizard(false)
  $('#new-title').value = ''
  $('#new-idea').value = ''
  // 文件夹要清空：上次选的文件夹留在框里，用户以为「默认」了，结果又建进同一个地方
  $('#new-root').value = ''
  $('#modal-new').classList.add('show')
}


// ---------------------------------------------------------------- 首次设置向导

/**
 * 首次启动向导。
 *
 * 为什么要有：新用户打开看到九个标签和一堆「未配置」，不知道该先干什么。
 * 这里只做一件事 —— 把「最少要配什么才能跑通一条链」问完：
 * 文本（出大纲/分镜）、生图（出图）、配音（出音频）。其余都能事后在设置里改。
 *
 * 不强制：随时能「跳过」，跳过后不再自动弹（localStorage 记着），
 * 想重跑从「设置 → 开发者 → 首次使用引导 → 重置并打开引导页」进。
 */
const WZ_KEY = 'manju.wizardDone'
const wz = { step: 1, draft: null, tested: false }

function wizardNeeded() {
  if (localStorage.getItem(WZ_KEY) === '1') return false
  const c = state.config
  if (!c) return false
  const anyLlm = Object.values(c.llm?.providers ?? {}).some((p) => p.apiKey)
  const anyImage = Object.entries(c.image?.providers ?? {}).some(([id, p]) => id === 'comfyui' || p.apiKey)
  const anyTts = Object.entries(c.tts?.providers ?? {}).some(([id, p]) => id === 'edge' || p.apiKey)
  // 三个通道都配好了就不打扰
  return !(anyLlm && anyImage && anyTts)
}

function openWizard() {
  wz.step = 1
  wz.draft = null
  wz.tested = false
  $('#modal-wizard').classList.add('show')
  $('#btn-wz-skip').style.visibility = 'visible'
  renderWizard()
}

/** 关设置抽屉。点主界面、点关闭按钮、跑向导都走这里。 */
function closeDrawer() {
  $('#drawer').classList.remove('show')
  // 设置页关了就别再轮询本机网关了
  stopMagpiePoll()
}

function closeWizard(done) {
  $('#modal-wizard').classList.remove('show')
  if (done) localStorage.setItem(WZ_KEY, '1')
}

function wzProviderSelect(id, providers, active) {
  const sel = el('select', null)
  sel.id = id
  for (const [pid, p] of Object.entries(providers ?? {})) {
    const o = el('option', null, `${p.label ?? pid}${p.apiKey ? '（已填 Key）' : ''}`)
    o.value = pid
    if (pid === active) o.selected = true
    sel.appendChild(o)
  }
  return sel
}

function renderWizard() {
  const body = $('#wz-body')
  body.innerHTML = ''
  const c = state.config
  $('#wz-steps').querySelectorAll('.wz-dot').forEach((d) => {
    d.classList.toggle('on', Number(d.dataset.step) <= wz.step)
  })
  $('#btn-wz-prev').style.visibility = wz.step === 1 || wz.tested ? 'hidden' : 'visible'
  $('#btn-wz-next').textContent = wz.tested ? '开始用' : (wz.step === 3 ? '试试通不通' : '下一步')
  $('#wz-hint').textContent = ''

  if (wz.step === 1) {
    $('#wz-title').textContent = '欢迎用许愿台'
    $('#wz-sub').textContent = '把一句话，做成一集能剪的漫剧素材。'
    body.appendChild(el('p', 'wz-p', '这个软件只做「前期」和「后期」两段，中间的视频由你自己拿去可灵 / 即梦 / 海螺生成：'))
    const ul = el('ul', 'wz-list')
    for (const t of [
      '前期：一句话 → 大纲 → 章节 → 分镜剧本 + 台词 → 分镜图',
      '中期：你拿着分镜图和提示词去外部生成视频，回来丢进对应镜头',
      '后期：按角色配音 → 导出这一章（图 / 视频 / 音频 / 字幕 / 提示词）',
      '最后你在剪映里拼起来 —— 这里不做全自动合成',
    ]) ul.appendChild(el('li', null, t))
    body.appendChild(ul)
    body.appendChild(el('p', 'wz-note', '接下来只要选三个通道：文本（写剧本）、生图（画分镜）、配音（出人声）。都在本地保存，随时能改。'))
    return
  }

  if (wz.step === 2) {
    $('#wz-title').textContent = '文本 + 生图'
    $('#wz-sub').textContent = '文本模型负责大纲和分镜，生图通道负责画面。'
    const d = wz.draft ??= { llm: c.llm.active, llmKey: '', image: c.image.active, imageKey: '' }

    body.appendChild(el('p', 'wz-label', '① 文本模型（写剧本）'))
    const llmSel = wzProviderSelect('wz-llm', c.llm.providers, d.llm)
    llmSel.onchange = () => { d.llm = llmSel.value; renderWizard() }
    body.appendChild(llmSel)
    const llmP = c.llm.providers?.[d.llm] ?? {}
    if (llmP.needsKey === false) {
      body.appendChild(el('p', 'wz-note', `${llmP.label} 不需要 Key（本地模型）。`))
    } else {
      const inp = el('input')
      inp.id = 'wz-llm-key'; inp.className = 'key-mask'
      inp.type = 'password'
      inp.placeholder = llmP.apiKey ? '已经填过了，留空不改' : '粘贴 API Key，例如 sk-…'
      inp.value = d.llmKey
      inp.oninput = () => { d.llmKey = inp.value.trim() }
      body.appendChild(inp)
      if (llmP.docs) body.appendChild(linkRow('去哪拿 Key：', llmP.docs))
    }

    body.appendChild(el('p', 'wz-label', '② 生图通道（画分镜）'))
    const imgSel = wzProviderSelect('wz-image', c.image.providers, d.image)
    imgSel.onchange = () => { d.image = imgSel.value; renderWizard() }
    body.appendChild(imgSel)
    const imgP = c.image.providers?.[d.image] ?? {}
    if (d.image === 'comfyui') {
      body.appendChild(el('p', 'wz-note', '本地 ComfyUI：免费、不联网，但要先在本机把 ComfyUI 服务跑起来（默认 127.0.0.1:8188，地址可在设置里改）。'
        + '三张角色视图要像同一个人，得选能「参考改图」的模型（场景改绘风 / 多角度转绘风）；'
        + '纯文生图的老模型只能各画各的，三张容易对不上脸。'))
    } else {
      const inp = el('input')
      inp.id = 'wz-image-key'; inp.className = 'key-mask'
      inp.type = 'password'
      inp.placeholder = imgP.apiKey ? '已经填过了，留空不改' : '粘贴 API Key'
      inp.value = d.imageKey
      inp.oninput = () => { d.imageKey = inp.value.trim() }
      body.appendChild(inp)
      if (imgP.docs) body.appendChild(linkRow('去哪拿 Key：', imgP.docs))
      if (imgP.note) body.appendChild(el('p', 'wz-note', imgP.note))
    }
    return
  }

  $('#wz-title').textContent = '配音'
  $('#wz-sub').textContent = '一个角色一个声音，配完就能导出。'
  const d = wz.draft ??= { tts: c.tts.active, ttsKey: '', ttsApp: '' }
  body.appendChild(el('p', 'wz-label', '配音通道'))
  const sel = wzProviderSelect('wz-tts', c.tts.providers, d.tts)
  sel.onchange = () => { d.tts = sel.value; renderWizard() }
  body.appendChild(sel)
  const tp = c.tts.providers?.[d.tts] ?? {}
  if (tp.kind === 'edge') {
    body.appendChild(el('p', 'wz-note', 'edge-tts 是本地免费的，不用填 Key，先把链路跑通就用它。'))
  } else {
    const inp = el('input')
    inp.id = 'wz-tts-key'; inp.className = 'key-mask'
    inp.type = 'password'
    inp.placeholder = tp.apiKey ? '已经填过了，留空不改' : '粘贴 API Key'
    inp.value = d.ttsKey
    inp.oninput = () => { d.ttsKey = inp.value.trim() }
    body.appendChild(inp)
    if (tp.kind === 'doubao-speech') {
      const ap = el('input')
      ap.id = 'wz-tts-app'
      ap.placeholder = '应用 ID（豆包要「应用 ID + Access Key」两样一起）'
      ap.value = d.ttsApp || tp.appId || ''
      ap.oninput = () => { d.ttsApp = ap.value.trim() }
      body.appendChild(ap)
    }
  }
  body.appendChild(el('p', 'wz-note', '配好以后，在「音色」标签里给每个角色出音色卡，配音时勾谁就给谁配。'))
}

function linkRow(label, url) {
  const p = el('p', 'wz-link')
  p.appendChild(document.createTextNode(label))
  const a = el('a', null, '点这里打开')
  a.href = '#'
  a.onclick = (e) => { e.preventDefault(); api.openExternal(url) }
  p.appendChild(a)
  return p
}

async function wizardNext() {
  // 已经测过了：这一下是「开始用」，直接收尾。
  if (wz.tested) { wizardFinish(); return }
  if (wz.step < 3) {
    wz.step += 1
    if (wz.step === 3) {
      // 从第 2 步带过来的字段还没落到 draft 的 tts 段，补上初值
      const c = state.config
      wz.draft ??= {}
      wz.draft.tts ??= c.tts.active
    }
    renderWizard()
    return
  }
  await saveWizard()
}

/**
 * 落盘之后立刻把三条通道各试一遍，结果写进 #wz-hint。
 *
 * 为什么要有：配完只弹一句「设置好了」，用户以为万事大吉，等真出图才发现
 * 是 Key 填错了 / 模型没开通 —— 那时候已经点了十几次按钮，很难想到是配置问题。
 * 这里当场验一次，通的人安心，不通的人立刻知道该回头改。
 *
 * 只报不拦：测不通也让他进主界面（有人就想先配文本、生图晚点再说）。
 */
async function testWizardChannels() {
  const hint = $('#wz-hint')
  if (!hint) return
  hint.className = 'hint'
  hint.textContent = '正在试三个通道能不能通…'

  const c = state.config ?? {}
  const d = wz.draft ?? {}
  const fails = []
  const oks = []

  // 文本：真发一句话过去，最准。
  // 注意 testLlm 现在失败也返回报告（不抛错），所以判据是 data.ok，不是外层的 r.ok。
  try {
    const r = await api.testLlm()
    const d2 = r.data ?? {}
    if (r.ok && d2.ok) oks.push(`文本「${c.llm?.providers?.[d.llm]?.label ?? d.llm}」通了`)
    else {
      const why = d2.note || friendly(r.error || d2.error || '没返回原因')
      fails.push(`文本「${c.llm?.providers?.[d.llm]?.label ?? d.llm}」不通：${why}`)
    }
  } catch (e) {
    fails.push(`文本通道不通：${friendly(e)}`)
  }

  // 生图：能连上就算通（真画一张要把钱花在用户自己的镜头上）。
  try {
    const r = await api.testImage(d.image)
    const label = c.image?.providers?.[d.image]?.label ?? d.image
    if (r.ok) oks.push(`生图「${label}」通了`)
    else fails.push(`生图「${label}」不通：${friendly(r.error || '没返回原因')}`)
  } catch (e) {
    fails.push(`生图通道不通：${friendly(e)}`)
  }

  // 配音：真合成一小段，比只查 Python 在不在靠谱。
  try {
    const r = await api.testTtsProvider(d.tts)
    if (r.ok) oks.push(`配音「${c.tts?.providers?.[d.tts]?.label ?? d.tts}」通了`)
    else fails.push(`配音「${c.tts?.providers?.[d.tts]?.label ?? d.tts}」不通：${friendly(r.error || '没返回原因')}`)
  } catch (e) {
    fails.push(`配音通道不通：${friendly(e)}`)
  }

  if (!fails.length) {
    hint.className = 'hint wz-ok'
    hint.textContent = `三个通道都通了 —— ${oks.join('；')}`
    return
  }
  hint.className = 'hint wz-bad'
  // 通了几个也说出来，别让人以为全军覆没。
  hint.textContent = `${oks.length ? oks.join('；') + '。' : ''}还有问题：${fails.join('；')}。可以先这样用，回头在设置里改。`
}

/** 结果已经出来了：这一步只在「测完」之后才走过去，别让用户错过结论。 */
function wizardFinish() {
  closeWizard(true)
  renderSettings()
  renderProjectList()
  toast('设置好了，从「导入 TXT」或一句想法开始吧', 'ok')
  // 还没有项目的话，直接把人送进「新建项目」—— 空着主界面是没法用的。
  if (!state.projects.length) openNewProjectModal()
}

async function saveWizard() {
  const c = state.config
  const d = wz.draft ?? {}
  const patch = {}
  if (d.llm) {
    patch.llm = { active: d.llm, providers: { [d.llm]: d.llmKey ? { apiKey: d.llmKey } : {} } }
  }
  if (d.image) {
    patch.image = { active: d.image, providers: { [d.image]: d.imageKey ? { apiKey: d.imageKey } : {} } }
  }
  if (d.tts) {
    const t = {}
    if (d.ttsKey) t.apiKey = d.ttsKey
    if (d.ttsApp) t.appId = d.ttsApp
    patch.tts = { active: d.tts, providers: { [d.tts]: t } }
  }
  const btn = $('#btn-wz-next')
  const old = btn.textContent
  btn.disabled = true
  btn.textContent = '保存中…'
  try {
    const r = await api.patchConfig(patch)
    if (!r.ok) throw new Error(r.error)
    state.config = (await api.getConfig()).data
  } catch (e) {
    toast(friendly(e), 'error')
    btn.disabled = false
    btn.textContent = old
    return
  } finally {
    btn.disabled = false
    btn.textContent = old
  }

  // 验的时候弹层必须还开着，否则结果刚写进 #wz-hint 就被一起关掉了，用户根本看不到。
  // 所以测完不自动关：按钮变成「开始用」，再点一次才走 wizardFinish()。
  await testWizardChannels()
  wz.tested = true
  $('#btn-wz-next').textContent = '开始用'
  $('#btn-wz-prev').style.visibility = 'hidden'
  // 测过就算定了：别留个「跳过」在旁边，让人以为还没配好。
  $('#btn-wz-skip').style.visibility = 'hidden'
}

// ==================================================================== 事件

function bindEvents() {
  const meta = $('#proj-meta')
  if (meta) { meta.style.cursor = 'pointer'; meta.title = '点这里改画幅 / 画风 / 目标时长'; meta.onclick = openProjectModal }

  $('#btn-wz-next').onclick = () => wizardNext()
  $('#btn-wz-prev').onclick = () => { if (wz.step > 1) { wz.step -= 1; renderWizard() } }
  $('#btn-wz-skip').onclick = () => { closeWizard(true); toast('跳过了，需要时从设置 → 开发者 → 首次使用引导里重开', 'info') }

  // 2026-12-04 书架改版：导入/新建/识别都搬到书架上了。左栏原按钮已删，
  // 这里判空（别的入口如空态提示还会调用同名函数）+ 绑书架的四个新按钮。
  const imp = $('#btn-import-novel')
  if (imp) imp.onclick = () => importNovel()
  const imp2 = $('#btn-import-novel-2')
  if (imp2) imp2.onclick = () => importNovel()
  // 识别小说：往**当前项目**里读进章节卡（导入 TXT 是从零建一个项目，两件事）
  const rec = $('#btn-recognize-novel')
  if (rec) rec.onclick = () => recognizeNovel()
  // 书架竖栏：新建 / 导入 / 识别 / 回主页
  const shelfNew = $('#btn-shelf-new')
  if (shelfNew) shelfNew.onclick = () => openNewProjectModal()
  const shelfImp = $('#btn-shelf-import')
  if (shelfImp) shelfImp.onclick = () => importNovel()
  const shelfRec = $('#btn-shelf-recognize')
  if (shelfRec) shelfRec.onclick = () => shelfRecognize()
  const shelfHome = $('#btn-shelf-home')
  if (shelfHome) shelfHome.onclick = () => location.replace('home.html')
  const shelfTrash = $('#btn-shelf-trash')
  if (shelfTrash) shelfTrash.onclick = () => openShelfTrash()
  applyShelfChrome()
  const shelfRecCancel = $('#shelf-rec-cancel')
  if (shelfRecCancel) shelfRecCancel.onclick = () => $('#modal-shelf-rec').classList.remove('show')

  // 导入单章
  $('#ci-cancel').onclick = () => $('#modal-chapter').classList.remove('show')
  $('#ci-pick').onclick = () => ciPickFile()
  $('#ci-text').oninput = () => ciUpdateCount()
  $('#ci-go').onclick = () => ciSubmit()

  const newBtn = $('#btn-new-project')
  if (newBtn) newBtn.onclick = () => openNewProjectModal()
  $('#btn-cancel-new').onclick = () => $('#modal-new').classList.remove('show')
// 自定义供应商：五段标题右边的「+ 添加供应商」
for (const b of document.querySelectorAll('[data-add-provider]')) {
  b.onclick = () => openProviderModal(b.dataset.addProvider).catch((e) => toast(e.message, 'error'))
}
$('#pp-cancel').onclick = closeProviderModal
$('#pp-fetch').onclick = () => fetchDraftModels()
$('#pp-save').onclick = () => saveProvider()
$('#modal-provider').onclick = (e) => { if (e.target && e.target.id === 'modal-provider') closeProviderModal() }
  $('#btn-create').onclick = async () => {
    const opts = {
      title: $('#new-title').value.trim() || '未命名',
      duration: Number($('#new-duration').value) || 60,
      aspectRatio: $('#new-aspect').value,
      style: $('#new-style').value,
      idea: $('#new-idea').value.trim(),
      // 用户自选的文件夹；留空就用默认位置 userdata/projects/<id>
      root: $('#new-root').value.trim(),
    }
    const r = await api.createProject(opts)
    if (!r.ok) return toast(r.error, 'error')
    $('#modal-new').classList.remove('show')
    await refreshProjects()
    await openProject(r.data.id)
  }

  // 选一个文件夹当这个项目的根（只取路径，创建时才落盘）
  $('#btn-new-root').onclick = async () => {
    const r = await api.pickProjectRoot({ title: '选一个文件夹放这个项目的资产' })
    if (!r.ok) return toast(r.error, 'error')
    if (r.data.canceled) return
    $('#new-root').value = r.data.dir || ''
  }
  $('#btn-new-root-clear').onclick = () => { $('#new-root').value = '' }

  /**
   * 把当前项目搬到别的文件夹（用户 2026-11-27：「每个项目做成可以自选文件夹的」）。
   *
   * 搬的是整个项目目录里的东西：project.json、六个资产子目录、novel.txt 全跟着走。
   * 后端做的是真搬（rename）而不是改指针 —— 只改索引会让旧文件变孤儿、新目录空着，
   * 界面立刻全裂。失败会回滚，所以这里只要报错就行。
   */
  const btnMoveRoot = $('#btn-move-root')
  if (btnMoveRoot) {
    btnMoveRoot.onclick = async () => {
      const p = state.project
      if (!p) return toast('先打开一个项目')
      const pick = await api.pickProjectRoot({ title: `把「${p.title}」搬到哪个文件夹` })
      if (!pick.ok) return toast(pick.error, 'error')
      if (pick.data.canceled) return
      const dir = pick.data.dir
      if (!dir) return
      const yes = await askConfirm({
        title: '搬项目文件夹',
        desc: `把「${p.title}」的全部资产搬到：\n${dir}\n\n原来的文件夹会清空，搬完项目从这个新位置继续。`,
        okText: '搬过去',
      })
      if (!yes) return
      const r = await api.moveProjectRoot(p.id, dir)
      if (!r.ok) return toast(r.error, 'error')
      toast(r.data.unchanged ? '已经在那个文件夹了' : `已搬 ${r.data.moved} 项到这个文件夹`, 'ok')
      await refreshProjects()
      await openProject(p.id)
    }
  }

  for (const btn of document.querySelectorAll('.tab')) {
    // 选中范围跨标签保留：勾了剧本卡再去图片标签，那几镜还是选中的。
    btn.onclick = () => switchTab(btn.dataset.tab)
  }

  $('#btn-send').onclick = send
  // 暂停：掐掉正在等的那次模型请求，并阻止下一步动手。
  // 连点两下不额外发请求 —— 第二次进来 agentBusy 已经变 false（或主进程说没在跑），
  // 直接什么都不做。按钮本身在忙的时候才显示（见 queueRender）。
  const stopBtn = $('#btn-stop')
  if (stopBtn) {
    stopBtn.onclick = async () => {
      if (!agentBusy) return
      stopBtn.disabled = true
      setTip(stopBtn, '正在停…')
      setAgentStatus('正在停…', true)
      try {
        const a = apiFor()
        const r = await (a.abort ? a.abort(state.project?.id, { sessionId: isEditor() ? '' : currentSessionId() }) : Promise.resolve({ ok: true }))
        if (r?.ok && r.data && r.data.stopped === false) {
          // 主进程那边其实没在跑（点慢了，或者那一轮刚好自己结束）。
          // 本地状态得跟着归位：否则按钮永远停在「正在停…」且一直 disabled，
          // 下一轮真忙起来时它是个点不动的死按钮。
          agentBusy = false
          setAgentStatus('待命', false)
          queueRender()
        } else if (r?.ok && r.data && r.data.stopped === true) {
          // 已经请求停了，但这一轮还在收尾（工具不响应中断时会拖一会儿）。
          // 主进程退出时会推一条 idle 事件把按钮收回去；这里再兜一层看门狗，
          // 万一那条事件因为窗口切换之类的原因没到，按钮也不会永久卡死。
          const startedAt = Date.now()
          const tick = () => {
            if (!agentBusy) return
            if (Date.now() - startedAt > 20000) {
              agentBusy = false
              setAgentStatus('已暂停（这一步没理会中断，收尾可能还在后台跑）', false)
              queueRender()
              return
            }
            setTimeout(tick, 1000)
          }
          setTimeout(tick, 1000)
        }
      } catch (e) {
        // 请求本身失败：按钮不能一直锁着，直接归位让用户能再点一次。
        agentBusy = false
        setAgentStatus('待命', false)
        queueRender()
        toast(String(e?.message || e), 'error')
      }
    }
  }
  initComposerIcons({ projectId: () => state.project?.id || '', sessionId: () => currentSessionId() })
  agentImageComposer ||= createAgentImageComposer({
    input: $('#input'),
    button: $('#agent-image-pick'),
    fileInput: $('#agent-image-files'),
    preview: $('#agent-image-preview'),
    countEl: $('#composer-attach-count'),
    bindPick: false, // 「+」现在弹出菜单，添加文件是菜单里的一项
    onError: (message) => toast(message, 'warn'),
  })
  composerRefs = installComposerRefs({
    api, mode: 'drama', projectId: () => state.project?.id || '',
    pickButton: $('#agent-image-pick'), menu: $('#composer-attach-menu'),
    refsBox: $('#composer-refs'), fileInput: $('#agent-image-files'),
    onError: (message) => toast(message, 'warn'),
  })
  // 两个语音键（2026-12-25）：录音与试听全在渲染层，转写走主进程（本地 whisper 优先）。
  initVoiceInput({
    api,
    toast,
    canSendAudio: () => !isEditor(),
    sendAudio: (clip) => sendVoiceClip(clip),
  })
  $('#input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() }
  })
  // 排队消息：点头像那条折叠条，展开看全文、单条撤
  $('#queue-head')?.addEventListener('click', () => {
    const b = $('#queue-box')
    if (b) b.classList.toggle('open')
  })
  queueRender()

  // Agent 的三件外设：模式开关、清空对话、以及实时步骤流。
  // 制作 Agent 和剪辑师各有一套状态和 IPC，这里按当前这位分流。
  // 2026-12-05：模式从「点一下换下一档」的按钮改成下拉选择（用户要求），
  // 所以绑 onchange 而不是 onclick。
  $('#agent-mode').onchange = async () => {
    if (!state.project) return toast('还没打开项目', 'warn')
    const next = $('#agent-mode').value
    const m = AGENT_MODES.find((x) => x[0] === next) || AGENT_MODES[0]
    const a = apiFor()
    const r = await a.setMode(state.project.id, m[0])
    if (!r.ok) return toast(r.error, 'error')
    if (isEditor()) await loadEditorState()
    await refreshProject()
    syncAgentMode()
    toast(m[2], 'info')
  }
  $('#btn-agent-log').onclick = async () => {
    if (!state.project) return toast('还没打开项目', 'warn')
    try {
      const r = isEditor() ? await api.editorLog(state.project.id) : await api.agentLog(state.project.id)
      const p = r?.data ?? r
      if (!p) return toast('拿不到日志路径', 'error')
      await api.openPath(p)
    } catch (e) {
      toast(String(e?.message || e), 'error')
    }
  }
  // 低频动作收在「⋯」里：点开才出现，点外面或点其中一项就收起。
  const moreBtn = $('#btn-agent-more')
  const moreMenu = $('#agent-more-menu')
  if (moreBtn && moreMenu) {
    moreBtn.onclick = (e) => { e.stopPropagation(); moreMenu.hidden = !moreMenu.hidden }
    document.addEventListener('click', (e) => {
      if (moreMenu.hidden) return
      if (moreMenu.contains(e.target) || moreBtn.contains(e.target)) return
      moreMenu.hidden = true
    })
    for (const b of moreMenu.querySelectorAll('.more-item')) {
      b.addEventListener('click', () => { moreMenu.hidden = true })
    }
  }
  // 输入框上方那三条快捷指令：点一下就把话填进输入框（不直接发送，留着改）
  for (const b of document.querySelectorAll('.quick-chip[data-fill]')) {
    b.onclick = () => {
      const box = $('#input')
      if (!box) return
      box.value = b.dataset.fill || ''
      box.focus()
    }
  }
  const identityBtn = $('#btn-identity-check')
  if (identityBtn) identityBtn.onclick = () => runIdentityCheck()
  const identityClose = $('#btn-identity-close')
  if (identityClose) identityClose.onclick = () => closeIdentityModal()
  // 和设置抽屉一样：点面板外面的遮罩就关，不用每次都去找「关掉」。
  const identityModal = $('#modal-identity')
  if (identityModal) {
    identityModal.addEventListener('click', (e) => {
      if (e.target === identityModal) closeIdentityModal()
    })
  }
  // 内置工作区：入口只在主界面工具条，设置页不再重复放按钮。
  for (const [sel, kind] of [
    ['#btn-open-toonflow-workspace', 'toonflow'],
    ['#btn-open-concat-workspace', 'concat'],
    ['#btn-open-canvas', 'canvas'],
  // 短剧工作台已删（2026-12-05 用户判定没什么用，m04379 + 「连文件一起删干净」）：
  // oh-story 平替的只读快览窗，与主界面「章节」页 100% 重叠，入口和文件全撤。
  // 只剩白模预演一个「新开窗口」入口。
    ['#btn-open-stage', 'stage'],
  ]) {
    const b = $(sel)
    if (b) b.onclick = () => openWorkspaceWindow(kind)
  }

  // 回主页：没有它，人进了短剧模式就出不去（唯一的路是关窗口重开）。
  // 用 replace 不用 href —— 否则历史里会攒一串模式页，返回键变成随机跳。
  const homeBtn = $('#btn-rail-home')
  if (homeBtn) homeBtn.onclick = () => location.replace('home.html')

  // 换模式：直接去小说模式，不用绕主页。落点是书架（novel-mode.html 不带 ?project
  // 时 boot 就停在书架），由人自己挑写哪本。
  const novelBtn = $('#btn-rail-novel')
  if (novelBtn) novelBtn.onclick = () => location.replace('novel-mode.html')

  // 回书架：和小说模式的「书架 · 换一本」同一位置、同一句话（用户 2026-12-05 要求）。
  // 不 location.reload —— 那会把没保存的编辑丢掉；showShelf() 只是把覆盖层打开，
  // 底下项目还在，点同一本书回来就是原样。
  const railShelfBtn = $('#btn-rail-shelf')
  if (railShelfBtn) {
    railShelfBtn.onclick = () => {
      showShelf()
      // 书架是 fixed 覆盖层，开合瞬间偶尔会漏一帧底色（见 forceRepaint 的注释），
      // 这里补一次重绘，省得人以为卡了。
      forceRepaint()
    }
  }

  // 左侧栏「白模预演」：和「项目画布」同一个窗口，只是默认停在这一章的预演台。
  // 用户要求它单独一个键、放在「保存界面」上面（m04074 第 11 条）。
  const previewBtn = $('#btn-preview')
  if (previewBtn) previewBtn.onclick = () => openWorkspaceWindow('stage')

  // 中栏章板（画布模式）：一章一块板，连线即绑定。
  board = mountBoard({
    api,
    state,
    $,
    el,
    toast,
    absOf,
    curFileOf,
    refreshProject,
    goTab,
    renderCards,
    askText,
    setViewMode: (m) => viewCtl.setViewMode(m),
    focusShot: (shotId) => focusFromCanvas({ projectId: state.project?.id, shotId, tab: 'script' }),
  })
  board.bind()

  // 剪辑工作台（中栏第三视图，2026-12-25）：state.viewMode 单一真相（assets | board | editor），
  // 协调器在 renderer/view-mode.js；工作台自身在 renderer/cut-studio.js。
  cutStudio = mountCutStudio({
    api,
    state,
    $,
    el,
    toast,
    absOf,
    curFileOf,
    setViewMode: (m) => viewCtl.setViewMode(m),
    confirm: askConfirm,
    switchWho: (who) => switchWho(who),
    isEditor: () => state.who === 'editor',
  })
  cutStudio.bind()
  viewCtl = createViewController({
    state,
    board,
    studio: cutStudio,
    hooks: {
      saveAssetsScroll: () => { try { state.assetsScroll = $('#cards')?.scrollTop ?? 0 } catch { /* ignore */ } },
      restoreAssetsScroll: () => {
        try {
          requestAnimationFrame(() => { const c = $('#cards'); if (c) c.scrollTop = state.assetsScroll ?? 0 })
        } catch { /* ignore */ }
      },
    },
  })
  board.applyMode()
  cutStudio.applyMode()
  bindModals()
  bindAgentEvents()
  // 能力卡先挂上：没打开项目时也要显示「目标 / 用量」这类跟项目无关的卡
  capSide()

  // 左上角那颗切换器：换人。只切界面，不动任何数据。
  // 现在是一个下拉（名单来自 设置 → Agent 预设），点外面任意处收起。
  const whoBtn = $('#who-current')
  if (whoBtn) whoBtn.onclick = (e) => { e.stopPropagation(); toggleWhoMenu() }
  document.addEventListener('click', (e) => {
    const wrap = $('#who-switch')
    if (wrap && !wrap.contains(e.target)) closeWhoMenu()
  })
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeWhoMenu() })
  loadPresets().then(() => syncWhoSwitch()).catch(() => {})
  syncWhoSwitch()

  // 多会话：会话条（点开浮层列表 / ＋新会话 / 点外面收起 / Esc 收起）
  const sessBtn = $('#sess-current')
  if (sessBtn) sessBtn.onclick = (e) => { e.stopPropagation(); toggleSessionMenu() }
  const sessNew = $('#btn-sess-new')
  if (sessNew) sessNew.onclick = (e) => { e.stopPropagation(); closeSessionMenu(); void newAgentSession() }
  document.addEventListener('click', (e) => {
    const bar = $('#sess-bar')
    if (bar && !bar.contains(e.target)) closeSessionMenu()
  })
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSessionMenu() })
  syncSessionBar()

  // 删记录：原来有两个按钮（「清空对话」在工具条、「清屏」在输入框旁）干的是
  // 同一件事的不同一半，容易点错。现在合成一个，放在原来「清屏」的位置：
  // 对话记录 + Agent 记着「做到哪了」的记录一起删，产物一个都不动。
  $('#btn-clear-chat').onclick = async () => {
    if (!state.project) return toast('还没打开项目', 'warn')
    const ed = isEditor()
    const count = (state.project.chat ?? []).length
    const ok = await askConfirm({
      title: '删掉这个项目的记录',
      desc: `会删掉 ${count} 条对话，以及 Agent 记着「做到哪一步了」的记录${ed ? '（剪辑师的）' : ''}。删了找不回来。分镜、角色、图片、视频一个都不动。`,
      okText: '删掉',
      danger: true,
    })
    if (!ok) return
    const r = await api.clearChat(state.project.id)
    if (!r.ok) return toast(r.error, 'error')
    const rr = ed ? await api.editorReset(state.project.id) : await api.agentReset(state.project.id, currentSessionId())
    if (ed) await loadEditorState()
    await refreshProject()
    if (!ed) loadSessions().catch(() => {})
    renderMessages()
    toast(rr?.ok === false ? `对话删了，Agent 的记录没清干净：${rr.error || ''}` : `删掉了 ${r.data?.removed ?? count} 条记录`)
  }

  $('#btn-save-ui').onclick = () => saveUiLayout()
  // 工具条的深浅色按钮：点一次就锁成 light / dark（等于把 themeMode 从 system 改成具体值），
  // 走 patchCfg 而不是只改 data-theme —— 否则设置页里那三张外观卡会跟实际不一致。
  $('#btn-theme').onclick = () => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark'
    applyTheme(next)
    patchCfg({ ui: { themeMode: next } }, '外观模式').then((cfg) => {
      if (cfg) applyAppearance(cfg.ui || {})
    })
  }
  $('#btn-settings').onclick = () => openSettingsDrawer()
  // 章节树收起：只折内容，不删状态 —— 再点一次原样展开，展开的章还在
  $('#btn-toggle-tree').onclick = () => {
    const wrap = $('#rail-tree-wrap')
    if (!wrap) return
    const folded = wrap.classList.toggle('collapsed')
    $('#btn-toggle-tree').textContent = folded ? '+' : '−'
    $('#btn-toggle-tree').title = folded ? '展开章节树' : '收起章节树，把高度还给项目列表'
  }
  // Agent 区收起 / 展开：只改内存，落盘要等「保存界面」（和栏宽一个规矩）
  $('#btn-fold-chat').onclick = () => setChatCollapsed(!chatCollapsed)
  $('#btn-unfold-chat').onclick = () => setChatCollapsed(false)
  $('#btn-close-drawer').onclick = () => closeDrawer()
  // —— 设置分类导航：只换显隐，不动任何输入框
  for (const b of document.querySelectorAll('#settings-nav .sn-item')) {
    b.onclick = () => {
      setSettingsCat(b.dataset.cat)
      // 记住看到哪一类了：下次打开设置直接回这里（存 localStorage，
      // 不走 config.ui —— 那是「保存界面」按钮管的，切个分类不该等它）
      try { localStorage.setItem('settingsCat', b.dataset.cat) } catch { /* 隐私模式写不进去，无所谓 */ }
    }
  }
  const mcpRe = $('#btn-mcp-refresh')
  if (mcpRe) mcpRe.onclick = () => renderMcpList().catch(() => {})
  bindMcpAdd()
  const mcpAll = $('#btn-mcp-test-all')
  if (mcpAll) {
    mcpAll.onclick = async () => {
      mcpAll.disabled = true
      const st = $('#mcp-status')
      try {
        const r = await api.mcpListDetailed().catch(() => null)
        const list = (r?.ok ? (r.data || []) : []).filter((s) => s.enabled !== false)
        let okN = 0
        for (const s of list) {
          const rr = await api.mcpTest(s.id).catch(() => null)
          if (rr?.data?.ok) okN += 1
        }
        if (st) st.textContent = `${list.length} 个启用的服务，${okN} 个通`
        await renderMcpList()
      } finally {
        mcpAll.disabled = false
      }
    }
  }
  // 个性化页的「切换深浅色」按钮已随「外观」块一起删掉（m12734），
  // 这里原来那段 #btn-theme-drawer 的接线一并去掉 —— 留着也是死代码，
  // 而且下次有人翻回来会以为还有第二个入口。
  const alDrawer = $('#btn-agent-limits-drawer')
  if (alDrawer) {
    alDrawer.onclick = () => {
      const al = agentLimitsOfConfig()
      if ($('#cfg-agent-max-steps')) $('#cfg-agent-max-steps').value = String(al.maxSteps)
      if ($('#cfg-agent-max-tool-calls')) $('#cfg-agent-max-tool-calls').value = String(al.maxToolCalls)
      if ($('#cfg-agent-auto-continue')) $('#cfg-agent-auto-continue').value = al.autoContinue ? 'true' : 'false'
      if ($('#cfg-agent-continue-rounds')) $('#cfg-agent-continue-rounds').value = String(al.autoContinueRounds)
      open('#modal-agent-limits')
    }
  }
  const mgSave = $('#btn-magpie-save')
  if (mgSave) {
    mgSave.onclick = async () => {
      const st = $('#magpie-cfg-status')
      const patch = {
        magpie: {
          baseUrl: ($('#cfg-magpie-url')?.value || '').trim(),
          apiKey: ($('#cfg-magpie-key')?.value || '').trim(),
        },
      }
      const r = await patchCfg(patch, '聚合网关')
      if (st) st.textContent = r ? '已保存' : '保存失败'
    }
  }
  // 「关于」里的路径按钮。原来「打开数据目录」在开发者页的「本地工具」里，
  // 那块文案删掉之后挪到这里，免得丢功能。
  const aboutOpen = $('#btn-about-open-data')
  if (aboutOpen) {
    aboutOpen.onclick = async () => {
      const r = await api.getPaths().catch(() => null)
      if (r?.ok) api.openPath(r.data.dataRoot)
      else toast('读不到数据目录', 'warn')
    }
  }
  const aboutBtn = $('#btn-about-paths')
  if (aboutBtn) {
    aboutBtn.onclick = async () => {
      const pre = $('#about-paths')
      if (!pre) return
      const r = await api.getPaths().catch(() => null)
      const d = r?.ok ? r.data : null
      pre.textContent = d
        ? `数据目录：${d.dataRoot}\n项目目录：${d.projectsRoot}\n配置文件：${d.configFile}\n备份目录：${d.backupDir || '—'}`
        : '读不到路径'
      pre.hidden = false
    }
  }
  bindSettingsAdvanced()

  // 点抽屉以外任何地方都关掉设置（不用非得去找那个叉号）。
  // 用 mousedown 而不是 click：免得「在抽屉里拖选文字、松手落在外面」也被当成点外面。
  document.addEventListener('mousedown', (e) => {
    const drawer = $('#drawer')
    if (!drawer?.classList.contains('show')) return
    if (drawer.contains(e.target)) return
    if ($('#btn-settings')?.contains(e.target)) return
    // 弹层（#modal-ask 等，以及动态 append 到 body 的 .modal）不在抽屉里面，
    // 点它们的「确定」也被当成点外面 → 设置页自己关了（删个账号就退出设置页）。
    // 有弹层开着就别关抽屉，让弹层自己决定什么时候收。
    if (e.target.closest?.('.modal')) return
    closeDrawer()
  })

  // ---- 中栏卡片编辑（替换原来的小弹窗）
  // 保存 / 重新生成 / 下载 这三个按钮是 enterPane() 每次动态重建的，
  // 这里只绑固定的「返回」。
  $('#pane-back').onclick = () => {
    // 风格管理页是「从项目设置钻进来的」——返回要回到项目设置，不是直接回对话。
    if (paneState?.type === 'stylemanager') { exitPane(); return openProjectModal() }
    exitPane()
  }

  // 灯箱：点任意处 / 关闭按钮 / Esc 都关
  $('#lightbox')?.addEventListener('click', closeLightbox)
  $('#lightbox-close')?.addEventListener('click', (e) => { e.stopPropagation(); closeLightbox() })
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLightbox() })

  bindFolds()
  $('#btn-refresh-llm-models').onclick = () => refreshModelList('llm', state.config.llm.active)
  $('#btn-refresh-image-models').onclick = () => refreshModelList('image', state.config.image.active)
  $('#btn-eco-toggle').onclick = () => {
    state.ecoPanelOpen = !state.ecoPanelOpen
    if (state.config) renderEcosystemPanel(state.config)
  }
  $('#btn-refresh-video-models').onclick = () => refreshModelList('video', state.config.video.active)
  bindSettings()
  bindKeyMasks()
  bindResizer()
}

async function send() {
  const input = $('#input')
  const images = agentImageComposer?.take() || []
  const typed = input.value.trim()
  if (!typed && !images.length) return
  const refs = composerRefs?.takeRefs?.() || ''
  const text = [typed, refs].filter(Boolean).join('\n\n') || '请查看我附上的图片，并根据图片内容回应。'
  input.value = ''
  // Agent 正忙：文字和图片一起排队，等这一轮跑完自动发出去（不打断它）
  if (agentBusy) {
    queuePush(text, images)
    return
  }
  const sent = await sendNow(text, true, images)
  if (sent) releaseAgentImages(images)
  else agentImageComposer?.restore(images)
}

/**
 * 发送语音（2026-12-25）：把「输入框里已打的字 + 引用 + 这段语音」一起交给 Agent。
 * 和文字发送共用 sendNow —— 忙时挡住、失败回填、状态栏这些不重写第二套。
 * 返回 true 才关掉试听条；false 时保留录音，让人重试或取消。
 */
async function sendVoiceClip(clip) {
  if (!state.project?.id) {
    toast('先打开一个项目再发语音', 'warn')
    return false
  }
  if (isEditor()) {
    toast('剪辑师不支持直接发语音，请用「语音转文字」那个键', 'warn')
    return false
  }
  if (agentBusy) {
    toast('Agent 正在跑，等这一轮结束再发语音；急着说可以先转成文字排队', 'warn')
    return false
  }
  const input = $('#input')
  const typed = String(input?.value || '').trim()
  const refs = composerRefs?.takeRefs?.() || ''
  const text = [typed, refs].filter(Boolean).join('\n\n')
  if (input) input.value = ''
  const payload = {
    dataBase64: clip.dataBase64,
    mimeType: clip.mimeType || 'audio/wav',
    name: clip.name || 'voice.wav',
    durationSec: Number(clip.durationSec) || 0,
  }
  // 不 await 整轮跑完：这一轮可能跑好几分钟，等它结束才解锁麦克风太久。
  // sendNow 自己负责忙碌态、状态栏、失败提示；这里先把忙碌立起来防连点。
  agentBusy = true
  queueRender()
  void sendNow(text, true, [], payload)
  return true
}

/**
 * 真正把一句话交给 Agent 并等它跑完。
 *
 * 拆出来的原因：排队消息要能复用它（queuePump），而且返回 true/false
 * 让队列知道这条发出去了没有 —— 发失败了就留在队列里，不能悄悄吞掉。
 *
 * audio（2026-12-25）：语音消息。主进程会落盘到 .agent/audio/，发请求时以
 * input_audio 内容块交给模型（只该在模型原生支持音频输入时用）。
 */
async function sendNow(text, echo = true, images = [], audio = null) {
  // 队列里发出来的话也要有用户气泡；直接 submit 的那条已经在外面画过了，
  // 传 echo=false 避免出现两条一模一样的消息。
  if (echo) appendMessage('user', text, '', null, images, audio ? { audio } : {})
  // 新一句话就是新的一步活：上一段已经做完的清单先收走，
  // 别让旧任务的 ☑ 一直挂在侧栏上。
  if (state.project?.id) {
    try { await api.capCall('tool-todo', 'clearDone', state.project.id) } catch { /* 清单包没开就算了 */ }
  }
  // 新一轮开始了：上一轮留下的过程标签清掉，从这一轮重新记
  const who = isEditor() ? 'editor' : 'maker'
  AGENT_TRACE_DONE[who].length = 0
  AGENT_TRACE.length = 0

  // 总梗概刚出来、章节卡还没出：这时候说话就是在对梗概提意见，直接改梗概。
  const cur = state.project
  if (!images.length && !audio && cur && cur.novelSummary && !(cur.chapters || []).some((c) => chapterHasText(c))) {
    await runNovelSummary(text)
    // 这条也走完了，排着的接着发（不然排队的话会卡在「改梗概」这一步后面不动）
    if (queueOf().length) void queuePump()
    return true
  }

  // 没有项目时，先用这句话建一个
  if (!state.project) {
    const r = await api.createProject({ title: text.slice(0, 12), idea: text, duration: 60, aspectRatio: '9:16', style: 'cel' })
    if (!r.ok) {
      toast(r.error, 'error')
      return false
    }
    await refreshProjects()
    await openProject(r.data.id)
  } else if (!state.project.idea) {
    await api.patchProject(state.project.id, { idea: text })
    await refreshProject()
  }

  // 交给 Agent：它自己挑工具、自己动手。每走一步都由 agent:event 推回来，
  // 界面上当场多一张卡；要花钱的动作它会停下等人点头。
  // 剪辑师走另一条 IPC（工具表不同），其余流程一模一样。
  const a = apiFor()
  // 多会话：记住这句话发给哪条会话；跑到一半用户切走，收尾别把新会话的忙碌状态清掉。
  const mySid = isEditor() ? '' : currentSessionId()
  agentBusy = true
  queueRender()
  setAgentStatus(isEditor() ? '剪辑师在想…' : '在想…', true)
  // 不在 try 里直接 return：那样 finally 后面的刷新和重画就整段跳过了
  let sent = true
  try {
    const r = await a.send(state.project.id, text, agentImagePayload(images), mySid, audio)
    if (!r.ok) {
      toast(r.error, 'error')
      sent = false
    }
  } catch (e) {
    toast(String(e?.message || e), 'error')
    sent = false
  } finally {
    if (isEditor() || currentSessionId() === mySid) {
      agentBusy = false
      settleTrace()
      setAgentStatus('待命', false)
      queueRender()
    }
  }
  if (isEditor()) await loadEditorState()
  await refreshProject()
  renderMessages()
  /*
   * 发失败了：把这句话放回输入框。
   *
   * 界面上的用户气泡是乐观画的 —— 进来先 appendMessage('user')，然后才等主进程。
   * 主进程拒了（「Agent 正在做上一步」最常见），这句话没进 history，
   * 上面 renderMessages() 一重画就没了，用户看到「刚打的字自己消失了」。
   * 放回输入框而不是塞进 history：history 是 Agent 的记忆，混进一条它没读过的
   * 消息，下一轮它会以为「我已经回过了」。放输入框里，人一眼看得见、改两个字就能重发。
   */
  if (!sent) {
    const box = $('#input')
    if (box && !box.value.trim()) {
      box.value = text
      try { box.focus() } catch { /* 输入框可能已被重画 */ }
    }
  }
  // 这一轮完了：排着的话接着发（queuePumping 兜住重入，不会自己套自己）
  if (queueOf().length) void queuePump()
  return sent
}

// ==================================================================== 设置

/**
 * 设置页里「照参考实现补的那十类」的事件绑定。
 *
 * 为什么单独一个函数：bindSettings() 已经两百多行、全是通道输入框；
 * 这些新控件全是「改一下就落盘」，和「保存设置」那条链路无关，混在一起会看不清。
 *
 * 统一约定：每个控件自己 patchCfg()，成功就重渲染自己那一块 ——
 * 不重渲染的话，用户点完色板看不出选中态变了（因为状态在 config 里，不在 DOM 上）。
 */
function bindSettingsAdvanced() {
  const ui = () => state.config?.ui || {}

  /** 外观三件套改完立刻应用 + 重画，让滑杆/色板的选中态跟上。 */
  const applyUi = async (patch, what) => {
    const cfg = await patchCfg({ ui: patch }, what)
    if (!cfg) return
    applyAppearance(cfg.ui || {})
    renderGeneralCat()
  }

  // ---- 外观模式三卡
  for (const card of document.querySelectorAll('#mode-cards .mode-card')) {
    card.onclick = () => applyUi({ themeMode: card.dataset.mode }, '外观模式')
  }

  // ---- 主题色：六个预设 + 自定义取色器
  for (const sw of document.querySelectorAll('#swatches .sw')) {
    sw.onclick = () => applyUi({ themeColor: sw.dataset.color || '' }, '主题色')
  }
  const pick = $('#theme-color-pick')
  if (pick) {
    // input 事件在拖动取色器时连续触发，全落盘会写爆配置；只在松手时提交
    pick.onchange = () => applyUi({ themeColor: pick.value }, '主题色')
  }

  // ---- 字号 / 圆角滑杆：拖动时只改视觉，松手才落盘
  const fsEl = $('#font-scale')
  if (fsEl) {
    fsEl.oninput = () => {
      const pct = Number(fsEl.value)
      fsEl.style.setProperty('--fill', `${((pct - 80) / 60) * 100}%`)
      const v = $('#font-scale-val')
      if (v) v.textContent = `${pct}%`
      document.documentElement.style.zoom = Math.abs(pct - 100) < 1 ? '' : String(pct / 100)
    }
    fsEl.onchange = () => {
      const pct = Number(fsEl.value)
      // zoom 与 fontScale 是同一个量：两个键一起写，小说页和这里读哪边都一致
      applyUi({ fontScale: pct / 100, zoom: pct }, '字体大小')
    }
  }
  const rdEl = $('#ui-radius')
  if (rdEl) {
    rdEl.oninput = () => {
      const r = Number(rdEl.value)
      rdEl.style.setProperty('--fill', `${(r / 20) * 100}%`)
      const v = $('#radius-val')
      if (v) v.textContent = `${r} px`
      const st = document.documentElement.style
      st.setProperty('--radius', `${r}px`)
      st.setProperty('--radius-sm', `${Math.max(2, Math.round(r * 0.72))}px`)
      st.setProperty('--radius-lg', `${Math.round(r * 1.3)}px`)
    }
    rdEl.onchange = () => applyUi({ radius: Number(rdEl.value) }, '界面圆角')
  }

  const prevBtn = $('#btn-preview-appearance')
  if (prevBtn) prevBtn.onclick = () => toast('上面那条预览就是实际效果：颜色、字号、圆角都已生效', 'info')

  // ---- 通用开关组
  const bindSwitch = (sel, key, what) => {
    const n = $(sel)
    if (!n) return
    n.onchange = () => applyUi({ [key]: n.checked }, what)
  }
  bindSwitch('#cfg-launch-anim', 'launchAnimation', '启动动画')
  bindSwitch('#cfg-agent-notify', 'agentNotify', 'Agent 通知')
  bindSwitch('#cfg-library-expanded', 'libraryExpanded', '素材库展开')
  bindSwitch('#cfg-board-composite', 'boardComposite', '画布合成')
  bindSwitch('#cfg-edge-anim', 'edgeAnimation', '连线动画')

  const eh = $('#cfg-edge-highlight')
  if (eh) eh.onchange = () => applyUi({ edgeHighlight: eh.value }, '连线高亮')

  const dOpen = $('#btn-default-open')
  if (dOpen) {
    dOpen.onclick = async () => {
      const r = await api.openDefaultApps().catch(() => null)
      if (r?.ok) toast('已经打开系统的「默认应用」设置页', 'info')
      else toast(`打不开：${r?.error || '这台系统不支持'}`, 'warn')
    }
  }

  // ---- ffmpeg 路径（2026-12-06 审计新增）
  // 以前这三件事一件都做不到：看不见当前用的是哪个 ffmpeg、不能换成自己那份、
  // 找不到时也没有入口可填 —— 报错让人「到设置里填」，可设置里根本没有这一项。
  const ffPick = $('#btn-ffmpeg-pick')
  const ffClear = $('#btn-ffmpeg-clear')
  const ffTest = $('#btn-ffmpeg-test')
  if (ffPick) {
    ffPick.onclick = async () => {
      const pr = await api.localPathPickFile({
        title: '选 ffmpeg 可执行文件',
        defaultPath: $('#cfg-ffmpeg-path')?.value || '',
        // 渲染进程没有 process（nodeIntegration 关着），所以不能按平台分支。
        // 非 Windows 上多一个 exe 过滤器只是筛不到文件，不影响选择。
        filters: [
          { name: 'ffmpeg', extensions: ['exe'] },
          { name: '全部文件', extensions: ['*'] },
        ],
      }).catch(() => null)
      if (!pr?.ok) return toast(pr?.error || '打不开选文件的窗口', 'error')
      if (pr.data?.canceled) return
      await saveFfmpegPath(pr.data.file || '')
    }
  }
  if (ffClear) ffClear.onclick = () => saveFfmpegPath('')
  if (ffTest) ffTest.onclick = () => testFfmpegPath()

  // ---- 画布快捷键：点一行开始录，Esc 取消，右键解绑
  let recRow = null
  let recHandler = null
  const stopRecord = () => {
    if (recRow) recRow.classList.remove('recording')
    if (recHandler) window.removeEventListener('keydown', recHandler, true)
    recRow = null
    recHandler = null
  }
  const grid = $('#hotkey-grid')
  if (grid) {
    grid.onclick = (e) => {
      const row = e.target.closest?.('.hk-row')
      if (!row || recRow) return
      const key = row.dataset.hk
      if (!key) return
      recRow = row
      row.classList.add('recording')
      const keysBox = row.querySelector('.hk-keys')
      if (keysBox) keysBox.textContent = '按组合键…（Esc 取消）'
      recHandler = (ev) => {
        if (ev.key === 'Escape') { ev.preventDefault(); stopRecord(); renderHotkeys(); return }
        // 纯修饰键不结束录制：用户要的是 Ctrl+Shift+Z，不是 Ctrl
        if (['Control', 'Alt', 'Shift', 'Meta'].includes(ev.key)) return
        ev.preventDefault()
        ev.stopPropagation()
        const combo = []
        if (ev.ctrlKey || ev.metaKey) combo.push('Ctrl')
        if (ev.altKey) combo.push('Alt')
        if (ev.shiftKey) combo.push('Shift')
        const k = ev.key === ' ' ? 'Space' : (ev.key.length === 1 ? ev.key.toUpperCase() : ev.key)
        combo.push(k)
        const hotkeys = { ...(ui().hotkeys || {}), [key]: combo }
        stopRecord()
        patchCfg({ ui: { hotkeys } }, '快捷键').then((cfg) => { if (cfg) renderHotkeys() })
      }
      window.addEventListener('keydown', recHandler, true)
    }
    grid.oncontextmenu = (e) => {
      const row = e.target.closest?.('.hk-row')
      if (!row?.dataset.hk) return
      e.preventDefault()
      const hotkeys = { ...(ui().hotkeys || {}), [row.dataset.hk]: '' }
      patchCfg({ ui: { hotkeys } }, '快捷键').then((cfg) => { if (cfg) renderHotkeys() })
    }
  }
  const hkReset = $('#btn-hotkey-reset')
  if (hkReset) {
    hkReset.onclick = async () => {
      const ok = await askConfirm({ title: '恢复默认快捷键？', desc: '自定义的键位会被清掉，默认键位回来。', okText: '恢复' })
      if (!ok) return
      const cfg = await patchCfg({ ui: { hotkeys: {} } }, '快捷键')
      if (cfg) renderHotkeys()
    }
  }

  // ---- Skill 页
  const skRefresh = $('#btn-skill-refresh')
  if (skRefresh) skRefresh.onclick = () => renderSkillCat().catch(() => {})
  // 删除模式：点「删除」→ 按钮变「退出」、边上冒出「确定」；这时点卡片 = 选中；
  // 点「确定」= 二次确认 → 真删目录（没有回收站）。
  paintSkillDelUi()
  const skDel = $('#btn-skill-del')
  const skDelOk = $('#btn-skill-del-ok')
  if (skDel) {
    skDel.onclick = () => {
      skillDelMode = !skillDelMode
      skillPanesCtl?.setDeleteMode(skillDelMode)
      paintSkillDelUi()
      const st = $('#skill-status')
      if (skillDelMode) {
        if (st) st.textContent = '删除模式：点卡片选中，选完点「确定」'
      } else {
        // 退出时把「N 个已安装」的计数恢复回来
        renderSkillCat().catch(() => {})
      }
    }
  }
  if (skDelOk) {
    skDelOk.onclick = async () => {
      const dirs = skillPanesCtl?.getSelected?.() || []
      if (!dirs.length) return toast('先点几张卡片选中，再点「确定」', 'warn')
      const yes = await askConfirm({
        title: `删掉这 ${dirs.length} 个 Skill？`,
        desc: `${dirs.slice(0, 8).join('、')}${dirs.length > 8 ? ` …等 ${dirs.length} 个` : ''}\n\n目录会被直接删掉，删了就没了（没有回收站，也不进 skill-trash）。`,
        okText: `删除 ${dirs.length} 个`,
        danger: true,
      })
      if (!yes) return
      const r = await api.skillDelete(dirs, 'drama').catch(() => null)
      if (!r?.ok) return toast(r?.error || '没删成', 'error')
      const d = r.data || {}
      if (d.failed?.length) toast(`${d.done?.length || 0} 个删了，${d.failed.length} 个失败：${d.failed[0]?.error || ''}`, 'warn')
      else toast(`删掉了 ${d.done?.length || 0} 个 Skill`)
      skillDelMode = false
      paintSkillDelUi()
      await renderSkillCat()
    }
  }
  // 全部启用 / 全部停用。停用要确认：一次关掉几十个，手滑代价大。
  const skAllOn = $('#btn-skill-all-on')
  if (skAllOn) {
    skAllOn.onclick = async () => {
      const r = await api.skillList().catch(() => null)
      const list = r?.ok ? r.data || [] : []
      const dirs = list.filter((s) => s.enabled === false).map((s) => s.dir || s.name)
      if (!dirs.length) return toast('本来就全是启用的')
      const rr = await api.skillSetMany(dirs, true, 'drama').catch(() => null)
      if (!rr?.ok) return toast(rr?.error || '没改成', 'error')
      toast(`启用了 ${dirs.length} 个`)
      await renderSkillCat()
    }
  }
  const skAllOff = $('#btn-skill-all-off')
  if (skAllOff) {
    skAllOff.onclick = async () => {
      const r = await api.skillList().catch(() => null)
      const list = r?.ok ? r.data || [] : []
      const dirs = list.filter((s) => s.enabled !== false).map((s) => s.dir || s.name)
      if (!dirs.length) return toast('本来就全是停用的')
      const yes = await askConfirm({
        title: '全部停用？',
        desc: `${dirs.length} 个 Skill 会一起关掉，Agent 就读不到它们了。文件不删，随时能再打开。`,
        okText: '全部停用',
      })
      if (!yes) return
      const rr = await api.skillSetMany(dirs, false, 'drama').catch(() => null)
      if (!rr?.ok) return toast(rr?.error || '没改成', 'error')
      toast(`停用了 ${dirs.length} 个`)
      await renderSkillCat()
    }
  }
  const skInstall = $('#btn-skill-install')
  const skFile = $('#skill-file')
  if (skInstall && skFile) {
    skInstall.onclick = () => skFile.click()
    skFile.onchange = async () => {
      const f = skFile.files?.[0]
      if (!f) return
      const st = $('#skill-status')
      if (st) st.textContent = `正在装 ${f.name}…`
      try {
        const text = await f.text()
        // .md 是单个 Skill；.json 是 Skill 包。两种都走 skill:import，后端自己认
        const r = await api.skillImport(text, { overwrite: false })
        if (!r?.ok) throw new Error(r?.error || '装不进去')
        const d = r.data || {}
        toast(`装好了${d.installed?.length ? `：${d.installed.join('、')}` : ''}`, 'info')
        await renderSkillCat()
      } catch (e) {
        if (st) st.textContent = `安装失败：${friendly(e)}`
        toast(`安装失败：${friendly(e)}`, 'error')
      } finally {
        skFile.value = ''
      }
    }
  }
  const skExport = $('#btn-skill-export')
  if (skExport) {
    skExport.onclick = async () => {
      const r = await api.skillExport(null).catch(() => null)
      if (!r?.ok) return toast(r?.error || '导出失败', 'error')
      // 有几个装不进去（缺 SKILL.md、目录已空）要说出来。以前不管结果都报
      // 「全部 Skill 已导出」，用户拿这个包去换机器，少的那几个永远不知道（R131）。
      let pack = null
      try { pack = JSON.parse(String(r.data || '{}')) } catch { pack = null }
      const n = Array.isArray(pack?.skills) ? pack.skills.length : 0
      const sk = Array.isArray(pack?.skipped) ? pack.skipped : []
      if (!n) {
        return toast(sk.length ? `一个都没导出：${sk[0]?.reason || '没有可打包的内容'}` : '没有可导出的 Skill', 'warn')
      }
      downloadText(`manju-skills-${Date.now()}.json`, r.data)
      if (sk.length) {
        toast(`导出了 ${n} 个；有 ${sk.length} 个没进去（${sk.map((x) => x.name).slice(0, 3).join('、')}${sk.length > 3 ? '…' : ''}）`, 'warn')
      } else {
        toast(`全部 ${n} 个 Skill 已导出成一个包`)
      }
    }
  }

  // ---- 插件页
  bindPluginCat()

  // ---- 插件市场页
  bindMarketCat()

  // ---- Agent 预设页
  bindPresetCat()

  // ---- 开发者选项
  const devBtn = $('#btn-devtools')
  if (devBtn) {
    devBtn.onclick = async () => {
      const r = await api.openDevTools().catch(() => null)
      if (!r?.ok) toast(`打不开 DevTools：${r?.error || '未知原因'}`, 'error')
    }
  }
  const wizBtn = $('#btn-reset-wizard')
  if (wizBtn) {
    wizBtn.onclick = async () => {
      const ok = await askConfirm({
        title: '重置并打开引导页？',
        desc: '只是重新走一遍「选通道」的向导，不动任何项目数据、不清已填的 Key。',
        okText: '重置',
      })
      if (!ok) return
      try { localStorage.removeItem(WZ_KEY) } catch { /* 隐私模式 */ }
      closeDrawer()
      openWizard()
    }
  }

  // DSH 网页地址：主进程 dsh:openWeb 读 config.dev.dshWebUrl（留空用默认端口）
  const dshSave = $('#btn-save-dsh-web-url')
  if (dshSave) {
    dshSave.onclick = () => {
      const v = ($('#cfg-dsh-web-url')?.value || '').trim()
      if (v && !/^https?:\/\//i.test(v)) return toast('要填 http(s) 地址，留空表示用默认地址', 'warn')
      patchCfg({ dev: { dshWebUrl: v } }, 'DSH 地址')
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

  // ---- 浏览器持久缓存：导入 / 导出 / 刷新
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

  // ---- MCP 页
  const mcpOn = $('#cfg-mcp-enabled')
  if (mcpOn) {
    mcpOn.onchange = async () => {
      await patchCfg({ mcp: { enabled: mcpOn.checked } }, 'MCP 开关')
      renderMcpLive().catch(() => {})
    }
  }
  const mcpLive = $('#btn-mcp-live-refresh')
  if (mcpLive) mcpLive.onclick = () => renderMcpLive().catch(() => {})
  const mcpPortSave = $('#btn-save-mcp-port')
  if (mcpPortSave) {
    mcpPortSave.onclick = async () => {
      const v = Number($('#cfg-mcp-port')?.value)
      if (!Number.isFinite(v) || v < 1024 || v > 65535) return toast('端口要在 1024–65535 之间', 'warn')
      const r = await api.mcpSavePort(Math.round(v)).catch((e) => ({ ok: false, error: friendly(e) }))
      if (!r?.ok) return toast(`保存失败：${r?.error || ''}`, 'error')
      // 2026-12-06：以前这里说「重启后生效」，因为主进程根本没在监听。
      // 现在保存就换监听，所以照实说；被占用顺延了也要讲清楚。
      const actual = Number(r.data?.actualPort) || Number(r.data?.port) || Math.round(v)
      if (r.data?.up === false) toast(`端口已改为 ${Math.round(v)}，但没能开始监听：${r.data?.url || ''}`.trim(), 'warn')
      else if (actual !== Math.round(v)) toast(`端口 ${Math.round(v)} 被占用，已自动改用 ${actual}`)
      else toast(`端口已改为 ${actual}，已经在监听`)
      await renderMcpLive().catch(() => {})
    }
  }
  const copyHttp = $('#btn-copy-mcp-http')
  if (copyHttp) {
    copyHttp.onclick = async () => {
      const port = Number($('#mcp-listen-port')?.textContent) || 10588
      const cfg = { mcpServers: { manju: { type: 'http', url: `http://127.0.0.1:${port}/mcp` } } }
      const ok = await copyText(JSON.stringify(cfg, null, 2))
      toast(ok ? 'HTTP 配置已复制到剪贴板' : '复制失败，手动选中下面那行地址', ok ? 'info' : 'warn')
    }
  }
  const copyStdio = $('#btn-copy-mcp-stdio')
  if (copyStdio) {
    copyStdio.onclick = async () => {
      const pid = state.project?.id || '<projectId>'
      const cfg = { mcpServers: { manju: { command: 'node', args: ['mcp-server.mjs', pid] } } }
      const ok = await copyText(JSON.stringify(cfg, null, 2))
      toast(ok ? 'stdio 配置已复制到剪贴板' : '复制失败', ok ? 'info' : 'warn')
    }
  }

  // ---- 个性化：说明文本框
  const pBox = $('#cfg-personal-prompt')
  const pCount = () => {
    const n = $('#personal-prompt-count')
    if (n && pBox) n.textContent = `${pBox.value.length} / 20000`
  }
  if (pBox) {
    pBox.oninput = pCount
    // 离开输入框就落盘，免得用户以为「不点保存就丢了」
    pBox.onblur = () => {
      const cur = state.config?.personal?.prompt || ''
      if (pBox.value === cur) return
      patchCfg({ personal: { prompt: pBox.value } }, '说明')
    }
  }
  const pReload = $('#btn-personal-reload')
  if (pReload) {
    pReload.onclick = async () => {
      const cfg = (await api.getConfig()).data
      state.config = cfg
      if (pBox) pBox.value = cfg.personal?.prompt || ''
      pCount()
      toast('已从配置重新读取')
    }
  }
  const pSave = $('#btn-personal-save')
  if (pSave) {
    pSave.onclick = async () => {
      const cfg = await patchCfg({ personal: { prompt: pBox?.value || '' } }, '说明')
      if (cfg) toast('说明已保存，下一次发消息生效')
    }
  }
  // 本地记忆那三行（启用/删除/查看）已按用户要求删掉（m07195）：
  // 它管的其实只是 prompts/agent-manual.md 一个文件，而真正要的是「记忆」这一整套能力。
  // 现在改由「记忆」分类承载（记忆条 + 星图），见 renderMemoryCat()。

  // ---- 网络设置
  const netCustomRow = $('#net-custom-row')
  const netBypassRow = $('#net-bypass-row')
  const syncNetRow = () => {
    const mode = document.querySelector('input[name="net-mode"]:checked')?.value || 'none'
    if (netCustomRow) netCustomRow.hidden = mode !== 'custom'
    // 直连白名单只在「走代理」时才有意义；直连模式下填了也是空转，索性藏起来。
    if (netBypassRow) netBypassRow.hidden = mode === 'none'
  }
  for (const r of document.querySelectorAll('input[name="net-mode"]')) {
    r.onchange = syncNetRow
  }
  syncNetRow()

  const netTest = $('#btn-net-test')
  if (netTest) {
    netTest.onclick = async () => {
      const st = $('#net-test-status')
      const mode = document.querySelector('input[name="net-mode"]:checked')?.value || 'none'
      const proxy = ($('#cfg-net-proxy')?.value || '').trim()
      const noProxy = ($('#cfg-net-no-proxy')?.value || '').trim()
      if (mode === 'custom' && !proxy) return toast('自定义代理要填地址', 'warn')
      netTest.disabled = true
      if (st) st.textContent = '测试中…'
      try {
        const r = await api.netTest({ mode, proxy, noProxy }).catch((e) => ({ ok: false, error: friendly(e) }))
        const d = r?.ok ? r.data : null
        if (!d) { if (st) st.textContent = `失败：${r?.error || ''}`; return }
        // 测试结果要说清「这个地址实际是怎么走的」——只报通/不通会让人以为代理生效了。
        const route = d.route?.proxied ? `经代理 ${d.route.proxy}` : '直连'
        if (st) st.textContent = `${d.ok ? '通' : '不通'} · ${d.status || '—'} · ${d.ms}ms · ${route}${d.error ? ` · ${d.error}` : ''}`
        renderNetEffective($('#net-effective'), d)
      } finally {
        netTest.disabled = false
      }
    }
  }
  const netSave = $('#btn-net-save')
  if (netSave) {
    netSave.onclick = async () => {
      const mode = document.querySelector('input[name="net-mode"]:checked')?.value || 'none'
      const proxy = ($('#cfg-net-proxy')?.value || '').trim()
      const noProxy = ($('#cfg-net-no-proxy')?.value || '').trim()
      if (mode === 'custom' && !proxy) return toast('自定义代理要填地址', 'warn')
      const r = await api.netSave({ mode, proxy, noProxy }).catch((e) => ({ ok: false, error: friendly(e) }))
      if (!r?.ok) return toast(`保存失败：${r?.error || ''}`, 'error')
      state.config = (await api.getConfig()).data
      // 保存后立刻回显「真正装上去的是什么」：填了 SOCKS 或乱填地址会被拒绝成直连，
      // 这一步是唯一能当场看见的地方。
      renderNetEffective($('#net-effective'), r.data)
      const node = r.data?.node
      toast(node && node.ok === false ? '已保存，但服务端请求仍是直连' : '网络设置已保存并立即生效')
    }
  }

  // ---- 关于页
  bindAboutStorage({
    api,
    toast,
    confirmPath: ({ title, body, okText }) => askConfirm({ title, desc: body, okText }),
    onPathsUpdated: (paths) => { state.paths = paths },
  })
  const aboutCopy = $('#btn-about-copy')
  if (aboutCopy) {
    aboutCopy.onclick = async () => {
      const pre = $('#about-paths')
      const text = pre?.textContent?.trim()
      if (!text) return toast('先点「查看路径」', 'warn')
      const ok = await copyText(text)
      toast(ok ? '路径已复制' : '复制失败', ok ? 'info' : 'warn')
    }
  }
}

/** 复制到剪贴板：Electron 里 navigator.clipboard 可用，但无焦点时会抛，兜一个 textarea。 */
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

/** MCP 页顶部那块「连接状态」：读端口 + 探一次活。 */
async function renderMcpLive() {
  const badge = $('#mcp-live-badge')
  const note = $('#mcp-live-note')
  const urlIn = $('#mcp-http-url')
  const portB = $('#mcp-listen-port')
  const portIn = $('#cfg-mcp-port')
  const enabled = state.config?.mcp?.enabled !== false
  const onBox = $('#cfg-mcp-enabled')
  if (onBox) onBox.checked = enabled

  const p = await api.mcpPort().catch(() => null)
  const port = p?.ok ? Number(p.data) || 10588 : 10588
  if (urlIn) urlIn.value = `http://127.0.0.1:${port}/mcp`
  if (portB) portB.textContent = String(port)
  if (portIn && !portIn.dataset.touched) portIn.value = String(port)

  if (!enabled) {
    if (badge) { badge.className = 'badge off'; badge.textContent = '已关闭' }
    if (note) note.textContent = 'MCP 开关是关的，外部工具连不上。打开上面那个开关再刷新。'
    return
  }
  const r = await api.mcpLiveStatus().catch(() => null)
  const up = Boolean(r?.ok && r.data?.up)
  // 实际端口可能和配置值不同（被占用时会顺延），界面显示真的那个。
  const livePort = Number(r?.data?.port) || port
  const liveUrl = r?.data?.url || `http://127.0.0.1:${livePort}/mcp`
  if (up) {
    if (urlIn) urlIn.value = liveUrl
    if (portB) portB.textContent = String(livePort)
  }
  if (badge) {
    badge.className = `badge ${up ? 'on' : 'off'}`
    badge.textContent = up ? '已连接' : '已关闭'
  }
  if (note) {
    if (up) {
      const proj = r?.data?.project ? `当前项目 ${r.data.project}。` : '还没打开项目（只提供技能与项目列表）。'
      const shifted = livePort !== port ? `配置的 ${port} 被占用，已自动顺延到 ${livePort}。` : ''
      note.textContent = `本机 ${livePort} 端口在听，客户端可以直接连 ${liveUrl}。${shifted}${proj}只暴露只读工具，出图出片这些付费动作外部碰不到。`
    } else {
      const why = r?.data?.error || r?.error || '连不上'
      note.textContent = `本机 ${port} 端口没在听（${why}）。开关是开着的却起不来，多半是端口被别的软件占了——换一个端口再保存，或看 crash.log。`
    }
  }
}

/**
 * 「实测」按钮：让主进程真发请求，问这个模型到底认哪几档。
 *
 * 为什么要按钮而不是自动测：一档一次请求，六档就是六次。自动跑会在
 * 用户完全不知情的情况下花掉额度；按钮是显式动作，点一下才花。
 *
 * 测完立刻重新拉一次 meta（主进程把结果写进 config.modelTraits 后，
 * llm:reasoningEfforts 吐的 measured 就变了），然后重画下拉 ——
 * 用户当场看见档位多出来或者少掉。
 *
 * @param {'llm'|'edit'} kind  文本通道还是剪辑通道
 */
async function probeEfforts(kind) {
  const isEdit = kind === 'edit'
  const btn = $(isEdit ? '#btn-probe-edit-effort' : '#btn-probe-llm-effort')
  const out = $(isEdit ? '#edit-status' : '#llm-status')
  const sel = $(isEdit ? '#cfg-edit-effort' : '#cfg-llm-effort')
  const c = state.config ?? {}
  const providerId = isEdit
    ? (c.edit?.providerId || '')
    : (c.llm?.active || '')
  // 剪辑通道的 model 不一定写进 config（没主动选过就一直用通道的第一个模型，
  // 只显示在 select 上）。实测按钮看的是「界面上现在选中的那个」，所以要兜底读 DOM。
  const model = isEdit
    ? (c.edit?.model || $('#cfg-edit-model')?.value || '')
    : (c.llm?.providers?.[providerId]?.model || $('#cfg-llm-model-select')?.value || '')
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
    // 重新拉 meta，让下拉立刻按实测结果重画
    const meta = await api.reasoningEfforts().catch(() => null)
    if (meta?.ok) state.reasoningMeta = meta.data || null
    const p = isEdit ? null : c.llm?.providers?.[providerId]
    paintEffortSelect(
      isEdit ? '#cfg-edit-effort' : '#cfg-llm-effort',
      providerId,
      (isEdit ? c.edit?.reasoningEffort : p?.reasoningEffort) || 'default',
      model,
    )
  } catch (e) {
    if (out) out.textContent = `实测失败：${friendly(e)}`
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old || '实测' }
  }
}

/**
 * 语音输入设置（2026-12-25）：转写完自动发送 + 云端转写通道 + 本地环境状态。
 * 本地 whisper 能不能用是环境事实，所以每次打开设置抽屉都重查一次，不缓存。
 */
let voiceSettingsBound = false
function bindVoiceSettings() {
  const auto = $('#cfg-asr-autosend')
  if (!auto) return
  if (!voiceSettingsBound) {
    voiceSettingsBound = true
    auto.onchange = async (e) => {
      await patchCfg({ asr: { autoSend: Boolean(e.target.checked) } }, '语音输入设置')
    }
    const skip = $('#cfg-asr-skippreview')
    if (skip) {
      skip.onchange = async (e) => {
        await patchCfg({ asr: { skipPreview: Boolean(e.target.checked) } }, '语音输入设置')
      }
    }
    for (const [id, key] of [['cfg-asr-cloud-base', 'baseUrl'], ['cfg-asr-cloud-key', 'apiKey'], ['cfg-asr-cloud-model', 'model']]) {
      const input = $(`#${id}`)
      if (!input) continue
      input.onchange = async (e) => {
        await patchCfg({ asr: { cloud: { [key]: String(e.target.value || '').trim() } } }, '语音输入设置')
        void paintVoiceSettings()
      }
    }
    $('#btn-asr-refresh')?.addEventListener('click', () => void paintVoiceSettings())
  }
  void paintVoiceSettings()
}

async function paintVoiceSettings() {
  const auto = $('#cfg-asr-autosend')
  if (!auto) return
  const cfg = state.config?.asr || {}
  auto.checked = cfg.autoSend === true
  const skipBox = $('#cfg-asr-skippreview')
  if (skipBox) skipBox.checked = cfg.skipPreview === true
  const cloud = cfg.cloud || {}
  const put = (id, v) => { const el = $(`#${id}`); if (el) el.value = String(v || '') }
  put('cfg-asr-cloud-base', cloud.baseUrl)
  put('cfg-asr-cloud-key', cloud.apiKey)
  put('cfg-asr-cloud-model', cloud.model)
  const box = $('#cfg-asr-status')
  if (!box) return
  box.textContent = '正在检查语音环境…'
  try {
    const r = await api.voiceStatus()
    const d = r?.ok === false ? null : (r?.data || r)
    if (!d) throw new Error(r?.error || '读不到语音状态')
    const local = d.local || {}
    const cl = d.cloud || {}
    const localText = local.ok
      ? '本地转写：可用（faster-whisper，CPU）'
      : `本地转写：不可用（${(local.modelMissing || []).length ? `模型目录缺 ${local.modelMissing.join('、')}` : (local.pythonError ? `python：${String(local.pythonError).slice(0, 80)}` : '没找到 python / 模型目录')}）`
    const cloudText = cl.ok ? `云端转写：已配置（${cl.model}）` : '云端转写：没配 Key（本地不可用时转不了文字）'
    box.textContent = `${localText}\n${cloudText}`
    auto.checked = Boolean(d.autoSend)
    if (skipBox) skipBox.checked = Boolean(d.skipPreview)
    // 折叠头摘要：一眼看出「本地/云端 + 两个开关」，不用每次展开
    const sum = $('#fold-sum-voicein')
    if (sum) {
      sum.textContent = [local.ok ? '本地转写' : (cl.ok ? '云端转写' : '未配置'), d.autoSend ? '转完自动发' : '', d.skipPreview ? '录完直发' : '']
        .filter(Boolean).join(' · ')
    }
  } catch (e) {
    box.textContent = `语音环境读不到：${String(e?.message || e).slice(0, 120)}`
  }
}

function bindSettings() {
  /**
   * 「测试连接」显示成一份实测报告，而不是一句「通了 / 失败」。
   *
   * 为什么要这么麻烦：429 有三种完全不同的处理（充值 / 等一分钟 / 去开通），
   * 401 和 404 也是两种动作（换 Key / 换模型）。只给成功失败，用户只能猜。
   * 格式：200 可用 · 1.2s · 22:53:10 · 回：正常
   */
  const probeLlm = $('#btn-probe-llm-effort')
  if (probeLlm) probeLlm.onclick = () => probeEfforts('llm')
  const probeEdit = $('#btn-probe-edit-effort')
  if (probeEdit) probeEdit.onclick = () => probeEfforts('edit')

  $('#btn-test-llm').onclick = async () => {
    const btn = $('#btn-test-llm')
    const out = $('#llm-status')
    btn.disabled = true
    btn.textContent = '测试中…'
    out.textContent = '正在发一次最小请求（会花极少量 token）……'
    try {
      const r = await api.testLlm()
      const d = r.data ?? {}
      if (!r.ok) {
        out.textContent = `失败：${friendly(r.error || '没返回原因')}`
      } else {
        const secs = `${(Number(d.latencyMs ?? 0) / 1000).toFixed(1)}s`
        const time = d.checkedAt
          ? new Date(d.checkedAt).toLocaleTimeString('zh-CN', { hour12: false })
          : ''
        const head = `${d.status ?? 0} ${d.note ?? ''}`.trim()
        out.textContent = d.ok
          ? `${head} · ${secs} · ${time} · 回：${d.reply || '（空）'}`
          : `${head} · ${secs} · ${time} · ${d.error || d.raw || ''}`
      }
    } catch (e) {
      out.textContent = `失败：${friendly(e)}`
    } finally {
      btn.disabled = false
      btn.textContent = '测试连接'
    }
    await refreshOllamaStatus(true)
  }
  // 本地 Ollama 一键启停：它也在 11434 上跑，和 ComfyUI 一样是要人管的本地进程
  $('#btn-ollama-start').onclick = async () => {
    const btn = $('#btn-ollama-start')
    btn.disabled = true
    btn.textContent = '启动中…'
    $('#ollama-status').textContent = '正在拉起来，一般 3-10 秒……'
    const r = await api.ollamaStart()
    if (!r.ok) {
      btn.disabled = false
      btn.textContent = '启动 Ollama'
      $('#ollama-status').textContent = `失败：${r.error}`
      return
    }
    if (r.data.already) {
      btn.disabled = false
      btn.textContent = '启动 Ollama'
      $('#ollama-status').textContent = 'Ollama 本来就在跑'
      await refreshOllamaStatus(true)
      return
    }
    const w = await api.ollamaWait(60000)
    btn.disabled = false
    btn.textContent = '启动 Ollama'
    $('#ollama-status').textContent = w.ok
      ? `Ollama 已就绪（${Math.round(w.data.waitedMs / 1000)} 秒 · ${w.data.models.length} 个模型）`
      : `失败：${w.error}`
    await refreshOllamaStatus(true)
    if (w.ok) toast('Ollama 已就绪')
  }
  $('#btn-ollama-stop').onclick = async () => {
    const btn = $('#btn-ollama-stop')
    btn.disabled = true
    const r = await api.ollamaStop()
    btn.disabled = false
    $('#ollama-status').textContent = r.ok ? r.data.detail : `失败：${r.error}`
    await refreshOllamaStatus(true)
  }
  // ---- FramePack（长镜头）一键启停
  $('#btn-framepack-start').onclick = async () => {
    const btn = $('#btn-framepack-start')
    btn.disabled = true
    btn.textContent = '启动中…（2-4 分钟）'
    $('#framepack-status').textContent = '正在加载 38GB 模型……'
    const r = await api.framepackStart()
    if (!r.ok) {
      btn.disabled = false
      btn.textContent = '启动 FramePack'
      $('#framepack-status').textContent = `失败：${r.error}`
      return
    }
    if (r.data?.already) {
      btn.disabled = false
      btn.textContent = '启动 FramePack'
      $('#framepack-status').textContent = '本来就在跑'
    } else {
      const w = await api.framepackWait(600000)
      btn.disabled = false
      btn.textContent = '启动 FramePack'
      $('#framepack-status').textContent = w.ok
        ? `FramePack 已就绪（${Math.round(w.data.waitedMs / 1000)} 秒）`
        : `失败：${w.error}`
    }
    await refreshFramepackStatus()
  }
  $('#btn-framepack-stop').onclick = async () => {
    const btn = $('#btn-framepack-stop')
    btn.disabled = true
    const r = await api.framepackStop()
    btn.disabled = false
    $('#framepack-status').textContent = r.ok ? r.data.detail : `失败：${r.error}`
    await refreshFramepackStatus()
  }

  // ---- GPT-SoVITS（音色克隆）一键启停
  $('#btn-gsv-start').onclick = async () => {
    const btn = $('#btn-gsv-start')
    btn.disabled = true
    btn.textContent = '启动中…（1-2 分钟）'
    $('#gsv-status').textContent = '正在加载底模……'
    const r = await api.gsvStart()
    if (!r.ok) {
      btn.disabled = false
      btn.textContent = '启动 GPT-SoVITS'
      $('#gsv-status').textContent = `失败：${r.error}`
      return
    }
    if (r.data?.already) {
      btn.disabled = false
      btn.textContent = '启动 GPT-SoVITS'
      $('#gsv-status').textContent = '本来就在跑'
    } else {
      const w = await api.gsvWait(300000)
      btn.disabled = false
      btn.textContent = '启动 GPT-SoVITS'
      $('#gsv-status').textContent = w.ok
        ? `GPT-SoVITS 已就绪（${Math.round(w.data.waitedMs / 1000)} 秒）`
        : `失败：${w.error}`
    }
    await refreshGsvStatus()
  }
  $('#btn-gsv-reload-voices').onclick = async () => {
    await renderGsvVoices()
    toast('音色库已重新扫描')
  }
  $('#btn-gsv-stop').onclick = async () => {
    const btn = $('#btn-gsv-stop')
    btn.disabled = true
    const r = await api.gsvStop()
    btn.disabled = false
    $('#gsv-status').textContent = r.ok ? r.data.detail : `失败：${r.error}`
    await refreshGsvStatus()
  }
  $('#btn-refresh-acct').onclick = () => renderAccountChannels().catch(() => {})
  $('#btn-test-image').onclick = async () => {
    const r = await api.testImage()
    $('#image-status').textContent = r.ok ? r.data.detail : `失败：${r.error}`
    await refreshComfyStatus()
  }
  // 本地 ComfyUI 一键启停。启动要等它加载模型（20-40 秒），所以点了就轮询。
  $('#btn-comfy-start').onclick = async () => {
    const btn = $('#btn-comfy-start')
    btn.disabled = true
    btn.textContent = '启动中…（约 20-40 秒）'
    $('#comfy-status').textContent = '正在拉起来，会弹一个命令行窗口……'
    const r = await api.comfyStart()
    if (!r.ok) {
      btn.disabled = false
      btn.textContent = '启动 ComfyUI'
      $('#comfy-status').textContent = `失败：${r.error}`
      return
    }
    if (r.data.warnings?.length) toast(r.data.warnings.join(' '), 'warn')
    if (r.data.already) {
      btn.disabled = false
      btn.textContent = '启动 ComfyUI'
      $('#comfy-status').textContent = 'ComfyUI 本来就在跑'
      await refreshComfyStatus()
      return
    }
    const w = await api.comfyWait(120000)
    btn.disabled = false
    btn.textContent = '启动 ComfyUI'
    $('#comfy-status').textContent = w.ok
      ? `ComfyUI ${w.data.version || ''} 已就绪（等了 ${Math.round(w.data.waitedMs / 1000)} 秒）`
      : `失败：${w.error}`
    await refreshComfyStatus()
    if (w.ok) toast('ComfyUI 已就绪')
  }
  $('#btn-comfy-stop').onclick = async () => {
    const btn = $('#btn-comfy-stop')
    btn.disabled = true
    const r = await api.comfyStop()
    btn.disabled = false
    $('#comfy-status').textContent = r.ok ? r.data.detail : `失败：${r.error}`
    await refreshComfyStatus()
  }
  $('#btn-test-tts').onclick = async () => {
    const r = await api.testTtsProvider(state.config.tts.active)
    $('#tts-status').textContent = r.ok ? r.data.detail : `失败：${r.error}`
  }

  // 剪辑通道：三条通道的「能不能跑」判定不一样，后端统一算好，这里只显示
  // 剪辑通道：真发一张图出去测（不只看配置齐不齐），确认这家认不认图
  $('#btn-test-edit').onclick = async () => {
    const box = $('#edit-status')
    box.textContent = '正在真发一张图试…'
    const r = await api.testEditChannel()
    box.textContent = r.ok ? (r.data.ok ? r.data.detail : `失败：${r.data.detail}`) : `失败：${r.error}`
  }

  $('#btn-test-transcribe').onclick = async () => {
    const r = await api.transcribeStatus()
    if (!r.ok) return ($('#transcribe-status').textContent = `失败：${r.error}`)
    const st = r.data
    const box = $('#transcribe-status')
    if (st.ok) {
      const mb = st.modelSizeMb || 0
      box.textContent = `可以转录 · CPU ${osThreadsLabel()} 线程 · 模型 ${mb ? mb + 'MB' : '已就位'}`
    } else {
      const bad = []
      if (!st.python) bad.push(`找不到 python（${st.pythonError}）`)
      if (st.modelMissing?.length) bad.push(`模型缺文件：${st.modelMissing.join('、')}`)
      box.textContent = `还不通：${bad.join('；')}`
    }
  }
  $('#cfg-transcribe-model').value = state.config.transcribe?.modelPath ?? ''
  $('#cfg-transcribe-model').onchange = async (e) => {
    await patchCfg({ transcribe: { modelPath: e.target.value.trim() } }, '转录设置')
  }
  $('#cfg-transcribe-python').value = state.config.transcribe?.pythonPath ?? ''
  $('#cfg-transcribe-python').onchange = async (e) => {
    await patchCfg({ transcribe: { pythonPath: e.target.value.trim() } }, '转录设置')
  }

  // 语音输入（2026-12-25）：输入框那两个语音键的设置
  bindVoiceSettings()

  // 本地服务总控：全部启停 + 刷新 + 「启动时自动关闭」开关
  $('#btn-local-refresh').onclick = () => renderLocalServices()
  const restoreLocalCardsBtn = $('#btn-local-restore-hidden')
  if (restoreLocalCardsBtn) restoreLocalCardsBtn.onclick = () => restoreLocalServiceCards()
  $('#btn-local-stop-all').onclick = async () => {
    const btn = $('#btn-local-stop-all')
    btn.disabled = true
    btn.textContent = '关闭中…'
    const r = await api.localServicesStopAll()
    btn.disabled = false
    btn.textContent = '全部关闭'
    if (!r.ok) toast(`全部关闭失败：${r.error}`, 'error')
    else {
      const changed = r.data.results.filter((x) => x.stopped)
      toast(changed.length ? `已关闭 ${changed.map((x) => x.label).join('、')}` : '四个本来都没在跑', 'info')
    }
    await renderLocalServices()
  }
  $('#btn-local-start-all').onclick = async () => {
    const running = (state.localServices || []).filter((x) => x.online)
    if (running.length) {
      return toast(`一次只能启动一个本地通道。现在「${running.map((x) => x.label).join('、')}」正在运行，先关掉再启动别的。`, 'warn')
    }
    const btn = $('#btn-local-start-all')
    btn.disabled = true
    btn.textContent = '启动中…'
    const r = await api.localServicesStartAll({ waitMs: 180000 })
    btn.disabled = false
    btn.textContent = '启动默认通道'
    if (!r.ok) toast(`启动失败：${r.error}`, 'error')
    else {
      const first = r.data.results[0]
      toast(first?.online ? `${first.id} 已在线（一次只能跑一个，其余未启动）` : `没起来：${first?.detail || '未知'}`, first?.online ? 'info' : 'warn')
    }
    await renderLocalServices()
  }
// 添加本地服务：表单常驻在工具条下面，点按钮才展开（默认收着，不然一进开发者页就一大坨）
  const addServiceBtn = $('#btn-local-add')
  const addForm = $('#local-add-form')
  if (addServiceBtn && addForm) {
    const resetAddForm = () => {
      $('#lsf-name').value = ''
      $('#lsf-what').value = ''
      $('#lsf-port').value = ''
      $('#lsf-home').value = ''
      $('#lsf-cmd').value = ''
      $('#lsf-models').innerHTML = ''
      addModelRow($('#lsf-models'))
    }
    addServiceBtn.onclick = () => {
      addForm.hidden = !addForm.hidden
      if (addForm.hidden) return
      if (!$('#lsf-models').children.length) addModelRow($('#lsf-models'))
      $('#lsf-name').focus()
    }
    $('#lsf-home-pick').onclick = async () => {
      const pr = await api.localPathPick({
        title: '选这个本地服务的安装（根）目录',
        defaultPath: $('#lsf-home').value.trim(),
      })
      if (!pr.ok) return toast(pr.error, 'error')
      if (!pr.data.canceled) $('#lsf-home').value = pr.data.dir
    }
    $('#lsf-models-add').onclick = () => addModelRow($('#lsf-models'))
    $('#lsf-cancel').onclick = () => {
      resetAddForm()
      addForm.hidden = true
    }
    addForm.onsubmit = async (ev) => {
      ev.preventDefault()
      const name = $('#lsf-name').value.trim()
      if (!name) return toast('先给它起个名字', 'warn')
      const models = [...$('#lsf-models').querySelectorAll('.lsf-model')]
        .map((row) => ({
          name: row.querySelector('input[data-k="name"]').value.trim(),
          path: row.querySelector('input[data-k="path"]').value.trim(),
        }))
        .filter((m) => m.name || m.path)
      const wr = await api.localServiceAdd({
        name,
        what: $('#lsf-what').value.trim(),
        port: $('#lsf-port').value.trim(),
        home: $('#lsf-home').value.trim(),
        cmd: $('#lsf-cmd').value.trim(),
        models,
      })
      if (!wr.ok) return toast(wr.error, 'error')
      toast(`已加上「${wr.data.label}」，它的路径在下面那张卡里点着改`, 'info')
      resetAddForm()
      addForm.hidden = true
      await renderLocalServices()
    }
  }
  const stopOnLaunch = $('#cfg-stop-on-launch')
  if (stopOnLaunch) {
    stopOnLaunch.checked = state.config.localServices?.stopOnLaunch !== false
    stopOnLaunch.onchange = async (e) => {
      await patchCfg({ localServices: { stopOnLaunch: Boolean(e.target.checked) } }, '本地服务设置')
    }
  }

  // 生成时自动启停本地模型（core/main.js 的 withLocalService 读这个开关）
  const localAuto = $('#cfg-local-auto')
  if (localAuto) {
    localAuto.checked = state.config.localService?.auto !== false
    localAuto.onchange = async (e) => {
      await patchCfg({ localService: { auto: Boolean(e.target.checked) } }, '本地模型自动启停')
    }
  }

  $('#btn-test-video').onclick = async () => {
    const r = await api.testVideoProvider(state.config.video.active)
    $('#video-status').textContent = r.ok ? (r.data.ok ? r.data.detail : `失败：${r.data.detail}`) : `失败：${r.error}`
    await refreshComfyStatus(true)
  }
  // 视频页的 ComfyUI 启停：和生图页那组是同一对后端，只是入口不同
  $('#btn-video-comfy-start').onclick = async () => {
    const btn = $('#btn-video-comfy-start')
    btn.disabled = true
    btn.textContent = '启动中…（约 20-40 秒）'
    $('#video-comfy-status').textContent = '正在拉起来，会弹一个命令行窗口……'
    const r = await api.comfyStart()
    if (!r.ok) {
      btn.disabled = false
      btn.textContent = '启动 ComfyUI'
      $('#video-comfy-status').textContent = `失败：${r.error}`
      return
    }
    if (r.data.warnings?.length) toast(r.data.warnings.join(' '), 'warn')
    if (r.data.already) {
      btn.disabled = false
      btn.textContent = '启动 ComfyUI'
      $('#video-comfy-status').textContent = 'ComfyUI 本来就在跑'
      await refreshComfyStatus(true)
      return
    }
    const w = await api.comfyWait(120000)
    btn.disabled = false
    btn.textContent = '启动 ComfyUI'
    $('#video-comfy-status').textContent = w.ok
      ? `ComfyUI ${w.data.version || ''} 已就绪（等了 ${Math.round(w.data.waitedMs / 1000)} 秒）`
      : `失败：${w.error}`
    await refreshComfyStatus(true)
  }
  $('#btn-video-comfy-stop').onclick = async () => {
    const btn = $('#btn-video-comfy-stop')
    btn.disabled = true
    const r = await api.comfyStop()
    btn.disabled = false
    $('#video-comfy-status').textContent = r.ok ? r.data.detail : `失败：${r.error}`
    await refreshComfyStatus(true)
  }

  // ---- 制作任务中心 / 本地能力控制台
  // 这里所有动作都是用户亲手点出来的本地文件/数据操作，不调模型、不联网。
  $('#btn-flow-refresh').onclick = async () => { await refreshFlowRuns() }
  $('#btn-flow-begin').onclick = async () => {
    await runFlowAction('beginRun', { opts: { meta: { source: 'settings-console' } } })
  }
  $('#btn-flow-resume').onclick = async () => {
    const box = $('#flow-runs')
    const runId = box?.dataset.selectedRunId || ''
    if (!runId) return flowSetStatus('先点某条 run 的「选中」，再续跑')
    await runFlowAction('resumeRun', { runId })
  }
  $('#btn-flow-clear').onclick = async () => { await runFlowAction('clearFinished', {}) }
  $('#btn-flow-run').onclick = async () => {
    const action = flowPicked?.action || 'describe'
    await runFlowAction(action)
  }
  const importFile = $('#flow-import-file')
  if (importFile) importFile.onchange = async () => {
    const file = importFile.files?.[0]
    if (!file) return
    try {
      const text = await file.text()
      JSON.parse(text)
      $('#flow-payload').value = JSON.stringify({ text }, null, 2)
      flowSetStatus('已读入 ' + file.name + '，点运行合并到当前项目')
    } catch (error) { flowSetStatus('文件不是合法 JSON：' + friendly(error)) }
    importFile.value = ''
  }
  $('#btn-flow-server-info').onclick = async () => { await runFlowAction('mcpServerInfo', {}) }

  // 恢复默认配置：会清掉所有 API Key，必须二次确认（原来用 window.confirm，
  // 而且文案里的 \n 写成了 \\n，弹出来是字面的反斜杠 n）
  $('#btn-reset-config').onclick = async () => {
    const ok = await askConfirm({
      title: '把设置恢复出厂',
      desc: '会清掉所有通道的 API Key、账号选择、模型选择，全部回到出厂状态。项目、分镜、图、视频都不受影响。有 key 的话先自己备份一份。',
      okText: '恢复出厂',
      danger: true,
    })
    if (!ok) return
    // 顺手把「下次别再问」的记住项也清掉：恢复出厂就该连这些一起回到初始状态，
    // 否则用户点了恢复默认，出图还是不弹确认，看起来像没生效。
    try {
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith('manju.noask.')) localStorage.removeItem(k)
      }
    } catch { /* 隐私模式之类，清不掉也不影响主流程 */ }
    const r = await api.resetConfig()
    if (!r.ok) return toast(r.error, 'error')
    state.config = r.data.config
    renderSettings()
    toast('配置已恢复默认')
  }

  $('#cfg-llm-provider').onchange = async (e) => {
    await patchCfg({ llm: { active: e.target.value } }, '文本模型')
    renderSettings()
    // 换到本机网关（或从它换走）时，路由组清单要现读一次 —— 不吃缓存
    refreshMagpieLive(true).catch(() => {})
  }
  // API Key 由 key-list 控件（setKeyList 的 onCommit）自己落盘，这里只管普通输入框。
  for (const [sel, field] of [['#cfg-llm-base', 'baseUrl'], ['#cfg-llm-model-select', 'model']]) {
    $(sel).onchange = async (e) => {
      const active = state.config.llm.active
      await patchCfg({ llm: { providers: { [active]: { [field]: e.target.value.trim() } } } }, '文本模型')
      renderSettings()
    }
  }
  // 上下文窗口：填了就按它算压缩触发线，留空退回「按模型名猜」。
  // 单独一条 onchange 而不是并进上面那个循环：它要存的是数字，
  // 走同一个 `e.target.value.trim()` 会把空串存成字符串 ''，看着像填了 0。
  const ctxWin = $('#cfg-llm-context')
  if (ctxWin) {
    ctxWin.onchange = async (e) => {
      const active = state.config.llm.active
      const n = Math.floor(Number(e.target.value) || 0)
      await patchCfg({ llm: { providers: { [active]: { contextWindow: n >= 4096 ? n : 0 } } } }, '上下文窗口')
      renderSettings()
    }
  }
  // 思考强度：省钱省时间的正主。智谱 glm-4.6 实测 30s → 5.6s。
  // 同时把老开关 thinkingOff 跟着写一份 —— 那条路还在给账号型通道用。
  const effort = $('#cfg-llm-effort')
  if (effort) {
    effort.onchange = async (e) => {
      const active = state.config.llm.active
      const v = e.target.value || 'default'
      await patchCfg({ llm: { providers: { [active]: { reasoningEffort: v, thinkingOff: v === 'none' } } } }, '思考强度')
      renderSettings()
    }
  }

  // 剪辑通道的思考强度：跟文本通道分开存（cfg.edit.reasoningEffort）
  const editEffort = $('#cfg-edit-effort')
  if (editEffort) {
    editEffort.onchange = async (e) => {
      await patchCfg({ edit: { reasoningEffort: e.target.value || 'default' } }, '剪辑通道')
      renderSettings()
    }
  }
  for (const [sel, field] of [['#cfg-image-base', 'baseUrl'], ['#cfg-image-model', 'model'], ['#cfg-image-launch', 'launchPath']]) {
    $(sel).onchange = async (e) => {
      const active = state.config.image.active
      await patchCfg({ image: { providers: { [active]: { [field]: e.target.value.trim() } } } }, '生图通道')
      renderSettings()
    }
  }
  // 换模型时先把「能吃几张」那行立刻换掉，别等 renderSettings 走完一圈。
  // 三个通道共用一套逻辑：模型变了 → 这行必须跟着变，否则用户会拿上一个
  // 模型的数字去配参考图。
  // 用 addEventListener 而不是包 onchange：视频通道的 onchange 在 1600 多行之外
  // 才赋值，这里包一层会被那次赋值直接覆盖掉。
  for (const [sel, kind] of [['#cfg-image-model', 'image'], ['#cfg-video-model', 'video'], ['#cfg-tts-model', 'tts']]) {
    const node = $(sel)
    if (!node || node.dataset.refcapBound) continue
    node.dataset.refcapBound = '1'
    node.addEventListener('change', (e) => {
      void paintRefCapLine(kind, state.config?.[kind]?.active, e.target.value.trim())
    })
  }
  for (const [sel, field] of [['#cfg-tts-base', 'baseUrl'], ['#cfg-tts-model', 'model'], ['#cfg-tts-appid', 'appId']]) {
    $(sel).onchange = async (e) => {
      const active = state.config.tts.active
      await patchCfg({ tts: { providers: { [active]: { [field]: e.target.value.trim() } } } }, '配音通道')
      renderSettings()
    }
  }
  $('#cfg-rate').onchange = async (e) => {
    await patchCfg({ tts: { rate: e.target.value.trim() } }, '语速')
  }
  // 手打类输入框（不是下拉）改动时先把状态标成「输入中」，离开焦点才落盘。
  for (const sel of ['#cfg-llm-base', '#cfg-image-base', '#cfg-image-launch', '#cfg-tts-base', '#cfg-tts-appid', '#cfg-rate']) {
    const node = $(sel)
    if (!node) continue
    node.addEventListener('input', () => markSaveDirty())
  }
  $('#btn-save-config').onclick = () => saveAllSettings()
}

// ---------------------------------------------------------------- 制作任务中心 / 本地能力控制台
/**
 * 硬规矩：这一屏只跑本地文件 / 数据动作，不调模型、不联网、不动余额。
 * 能力清单优先问主进程（flow:actions）；离屏测试桩或主进程没挂这个通道时
 * 用内置兜底，设置页绝不因为新通道缺失就 ReferenceError 或白屏。
 */
/**
 * 兜底清单：只放「真正需要人手动点一次」的本地动作。
 *
 * 任务中心那 9 个记账动作（开记录 / 记完成 / 记失败 / 续跑 …）**故意不放**——
 * 生成链已经自动在记（main.js 的 STAGE_OF_CHANNEL + autoAdvance），
 * 摆进能力清单只会让人以为要自己点。它们归任务中心弹窗管。
 */
const FLOW_ACTION_FALLBACK = [
  { action: 'describe', label: '能力清单' },
  { action: 'reviewShots', label: '审分镜表' },
  { action: 'lintShots', label: '只审不补' },
  { action: 'lintScript', label: '审剧本' },
  { action: 'identityLibrary', label: '跨集身份库' },
  { action: 'findVariants', label: '查身份变体' },
  { action: 'exportLibrary', label: '导出身份库' },
  { action: 'importLibrary', label: '导入身份库' },
  { action: 'genLog', label: '生成账' },
  { action: 'rerunParams', label: '重跑参数' },
  { action: 'exportGenLog', label: '导出生成账' },
  { action: 'importGenLog', label: '导入生成账' },
  { action: 'traces', label: 'Agent 轨迹' },
  { action: 'recordAgentTurn', label: '记一步轨迹' },
  { action: 'skills', label: '已装 Skill' },
  { action: 'exportSkillPack', label: '导出 Skill 包' },
  { action: 'inspectSkillPack', label: '检查 Skill 包' },
  { action: 'importSkillPack', label: '导入 Skill 包' },
  { action: 'candidatePlan', label: '图池计划' },
  { action: 'pickBest', label: '图池择优' },
  { action: 'scoreCandidate', label: '单图打分' },
  { action: 'styleParams', label: '风格参数' },
  { action: 'mergeStyle', label: '合并风格' },
  { action: 'fromReferenceText', label: '反推风格' },
  { action: 'applyStyle', label: '套用风格' },
  { action: 'emotionTrack', label: '情绪配音轨' },
  { action: 'voiceParams', label: '单句配音参数' },
  { action: 'parseLineEmotion', label: '识别台词情绪' },
  { action: 'mcpServerInfo', label: '反向 MCP 用法' },
]

function flowSetStatus(text) {
  const el = $('#flow-status')
  if (el) el.textContent = String(text ?? '')
}

/** 分类顺序：主进程给了就照它排，没给就用这份。 */
const FLOW_CATEGORY_ORDER = [
  '出图前检查',
  '角色一致性',
  '多图择优',
  '统一画风',
  '配音',
  '生成账与轨迹',
  'Skill 扩展',
  '概览',
]

/** 当前选中的能力（面板高亮 + 运行时读它）。 */
let flowPicked = null

/**
 * 能力清单：按分类摆成面板，不再是一个 29 项的长下拉。
 *
 * 用户 2026-11-15 两轮反馈：先是「能力清单里还有任务中心这些东西」，
 * 分组之后又说「还是很杂乱」—— 29 项全挤在下拉里，得一项项滚着找。
 * 现在左栏按类列出（点一下就选中），右栏只显示当前这条的参数和结果。
 */
async function populateFlowActions() {
  const box = $('#abilities-list')
  if (!box || box.dataset.ready === '1') return
  let list = FLOW_ACTION_FALLBACK
  try {
    const r = await api.flowActions?.()
    if (r?.ok && Array.isArray(r.data) && r.data.length) list = r.data
  } catch { /* 离屏测试桩没挂这个通道：用内置清单 */ }

  const order = FLOW_CATEGORY_ORDER.slice()
  for (const a of list) {
    const c = a.category || '其它'
    if (!order.includes(c)) order.push(c)
  }

  // 条数别写死在标题里 —— 之前写「38 个」，实际长期是 32 个（用户 m32759 指出）。
  // 每次按真实清单重算，增删动作都不用再改文案。
  const capBtn = $('#btn-open-flow-abilities')
  if (capBtn) {
    capBtn.title = `${list.length} 个本地动作：分镜检查、身份库、生成账、轨迹、Skill 包、图池、风格、情绪配音`
  }

  box.textContent = ''
  for (const cat of order) {
    const items = list.filter((a) => (a.category || '其它') === cat)
    if (!items.length) continue
    const head = document.createElement('div')
    head.className = 'abilities-cat'
    head.textContent = cat
    box.appendChild(head)
    for (const a of items) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'abilities-item'
      b.dataset.action = a.action
      b.title = a.desc || ''
      const name = document.createElement('span')
      name.textContent = a.label || a.action
      const code = document.createElement('span')
      code.className = 'abilities-code'
      code.textContent = a.action
      b.append(name, code)
      b.onclick = () => pickAbility(a)
      box.appendChild(b)
    }
  }
  box.dataset.ready = '1'

  // 默认选中第一项，省得进来是空的还得先点一下
  const first = list[0]
  if (first) pickAbility(first)
}

/** 选中一个能力：高亮、换标题/说明/参数提示，运行按钮跟着可用。 */
function pickAbility(a) {
  const item = a && typeof a === 'object' ? a : { action: String(a || ''), label: '' }
  flowPicked = item
  for (const b of document.querySelectorAll('#abilities-list .abilities-item')) {
    b.classList.toggle('active', b.dataset.action === item.action)
  }
  const title = $('#ability-title')
  if (title) title.textContent = item.label ? `${item.label}（${item.action}）` : item.action
  const desc = $('#ability-desc')
  if (desc) desc.textContent = item.desc || '这一条没有额外说明。'
  const hint = $('#ability-param-hint')
  if (hint) {
    const params = item.params || item.paramHint || ''
    hint.textContent = params
      ? `要填的参数：${typeof params === 'string' ? params : JSON.stringify(params)}`
      : '这一条多数情况下参数留空就行。'
  }
  const run = $('#btn-flow-run')
  if (run) run.disabled = false
  const importControl = $('#flow-import-control')
  if (importControl) importControl.hidden = !/^import(Library|GenLog)$/.test(item.action)
}

/** 参数 JSON：留空就是空对象；写错只提示，不把半个请求发出去。 */
function flowPayload() {
  const raw = $('#flow-payload')?.value?.trim() || ''
  if (!raw) return {}
  let v
  try { v = JSON.parse(raw) } catch (e) { throw new Error(`参数 JSON 不对：${friendly(e)}`) }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('参数得是一个 JSON 对象')
  return v
}

/**
 * 把能力返回值翻成一句人话，原始 JSON 折在下面。
 *
 * 用户原话：「输出的文字不是大白话，都看不懂」。所以默认只给结论，
 * 真要核对细节时再展开「原始返回」。
 */
function plainFlowResult(action, data) {
  const raw = data && typeof data === 'object' ? data : {}
  const d = {
    ...raw,
    ...(raw.library?.assets ? { assets: Object.values(raw.library.assets).flat() } : {}),
    ...(raw.log ? { entries: raw.log.entries } : {}),
    ...(raw.installed ? { skills: raw.installed } : {}),
    ...(raw.rows ? { items: raw.rows } : {}),
    conflicts: Array.isArray(raw.conflicts) ? raw.conflicts : raw.conflicts?.conflicts,
  }
  const lines = []
  const say = (t) => { if (t) lines.push(t) }

  if (action === 'candidatePlan') return d.plans?.length ? '已读取 ' + d.plans.length + ' 个镜头，计划 ' + (d.summary?.allowedCandidates || 0) + ' 张候选；计划本身不启动生成。' : '当前范围没有镜头，先生成分镜剧本。'
  if (action === 'pickBest' && Array.isArray(d.picks)) return '检查了 ' + d.picks.length + ' 个镜头，' + (d.written ? '已切换 ' + d.changed + ' 个镜头的图片版本' : '已预览选择结果，未切换图片') + '；' + d.unselected + ' 个镜头没有达到标准的候选。'
  if (action === 'emotionTrack') return d.summary?.cues ? '已读取 ' + d.summary.cues + ' 句台词，' + (d.written ? '已把 ' + d.appliedLines + ' 句情绪参数套用到项目，去配音页生成声音。' : '当前为参数预览。') : '当前范围没有可配音的台词。'
  if (action === 'importLibrary' || action === 'importGenLog') return d.written ? '已合并到当前项目：' + d.imported + ' 条。导入的媒体路径不包含文件本身。' : '格式检查通过，当前为导入预览。'
  if (action === 'applyStyle' && d.written) return '风格已套用，接下来的角色图和分镜图会使用这些参数。'

  if (action === 'describe' && Array.isArray(d.actions)) {
    say(`一共 ${d.actions.length} 个本地能力，${(d.stages ?? []).length} 个制作阶段。`)
    say('每个能力只读写本地文件，不调模型、不联网、不动余额。')
    return lines.join('\n')
  }
  if (action === 'taskCenter' && d.summary) {
    const s = d.summary
    say(`现在有 ${s.total ?? 0} 条制作记录：在跑 ${s.running ?? 0}、挂起 ${s.paused ?? 0}、完成 ${s.done ?? 0}。`)
    for (const r of s.runs ?? []) {
      const g = r.progress && typeof r.progress === 'object' ? r.progress : {}
      say(`· ${r.runId}：停在「${r.currentStage || '未开始'}」，${g.done ?? 0}/${g.total ?? 0} 阶段做完（${g.pct ?? 0}%）`)
    }
    return lines.join('\n')
  }
  if (action === 'beginRun' && (d.run || d.runId)) {
    const r = d.run || d
    say(`开好了一条制作记录：${r.runId || d.runId}，从「${r.currentStage || '导入原文'}」开始排队。`)
    say('它只是记账；真正干活还是回主界面点生成。')
    return lines.join('\n')
  }
  if (action === 'resumeRun' && (d.run || d.nextStage)) {
    const r = d.run || d
    // 2026-12-06：这段文案原来写「从断点续上了」，读起来像已经在跑；
    // 实际上 resumeRun 只是把记录状态改回 running，一行生成都不会启动
    // （core/flow/task-center.js 的 resumeRun 只改状态 + refresh，不调任何生成）。
    // 用户点完以为在跑，等半天没动静，就以为软件坏了。说清楚它只是记账。
    say(`这条记录已经标成「进行中」：做完 ${(r.completed ?? []).length} 个阶段，下一个是「${d.nextStage || r.currentStage || '—'}」。`)
    say('它只是记账，不会自己开始生成；要真跑，回主界面点对应的「出图 / 出视频 / 配音」。')
    say('已完成的阶段那边会自动跳过，不会重复花额度。')
    return lines.join('\n')
  }
  if (['reviewShots', 'lintShots', 'lintScript'].includes(action)) {
    const left = d.issues ?? d.remaining ?? d.problems ?? []
    say(left.length ? `查出 ${left.length} 个问题：` : '这一批镜头没查出问题，可以出图。')
    for (const it of left.slice(0, 12)) {
      say(`· ${it.shotId ? `${it.shotId}：` : ''}${it.message || it.field || JSON.stringify(it)}`)
    }
    if (left.length > 12) say(`（还有 ${left.length - 12} 条，展开原始返回看全部）`)
    return lines.join('\n')
  }
  if (action === 'identityLibrary' && Array.isArray(d.assets)) {
    say(`身份库合并出 ${d.assets.length} 个角色 / 场景资产。`)
    const bad = (d.conflicts ?? []).filter((c) => c.level === 'error')
    say(bad.length ? `有 ${bad.length} 个冲突要先处理：${bad.slice(0, 6).map((c) => c.message || c.name).join('；')}` : '没查到你死我活的冲突。')
    return lines.join('\n')
  }
  if (action === 'genLog' && Array.isArray(d.entries)) {
    say(`生成账里记了 ${d.entries.length} 条，能查到每张图当时的 prompt / seed / 通道。`)
    return lines.join('\n')
  }
  if (action === 'traces' && (Array.isArray(d.items) || d.summary)) {
    say(`Agent 轨迹：${Array.isArray(d.items) ? `${d.items.length} 条` : '有摘要'}。`)
    return lines.join('\n')
  }
  if (action === 'skills' && Array.isArray(d.skills)) {
    say(`已经装了 ${d.skills.length} 个 Skill：${d.skills.slice(0, 10).map((s) => s.name || s).join('、')}`)
    return lines.join('\n')
  }
  if (action === 'mcpServerInfo') {
    say('这一条只是用法说明：把本软件当只读 MCP 服务挂给外部 Agent，外部客户端碰不到付费动作。')
    return lines.join('\n')
  }
  if (d.ok === false || d.error) {
    say(`没跑成：${d.error || d.reason || '没给原因'}`)
    return lines.join('\n')
  }
  if (d.removed != null) {
    say(`清掉了 ${d.removed} 条已结束记录，还剩 ${d.kept ?? 0} 条。`)
    return lines.join('\n')
  }
  say('跑完了。下面展开可以看到完整返回。')
  return lines.join('\n')
}

/** 跑一个能力。全部走 api.flowCall（主进程 flow:call 总闸），结果原样摊在结果区。 */
async function runFlowAction(action, extra = {}) {
  const out = $('#flow-result')
  let payload
  try {
    const entered = flowPayload()
    payload = { ...entered, ...extra, projectId: state.project?.id ?? '' }
    if (/^import(Library|GenLog)$/.test(action) && payload.text == null && (entered.assets || entered.entries)) payload.text = JSON.stringify(entered)
  } catch (e) {
    const msg = friendly(e)
    flowSetStatus(msg)
    if (out) out.textContent = msg
    return
  }
  flowSetStatus(`正在跑 ${action} ……`)
  if (out) out.textContent = '……'
  try {
    const r = await api.flowCall?.(action, payload)
    if (!r) throw new Error('主进程没有 flowCall 通道')
    if (!r.ok) {
      flowSetStatus(`${action} 失败`)
      if (out) out.textContent = `没跑成：${friendly(r.error)}`
      return
    }
    let raw
    try { raw = JSON.stringify(r.data ?? {}, null, 2) } catch { raw = String(r.data) }
    if (out) {
      // 默认只看人话；原始返回折起来，需要核对细节时再展开。
      out.textContent = ''
      const head = document.createElement('div')
      head.style.whiteSpace = 'pre-wrap'
      head.textContent = plainFlowResult(action, r.data)
      const det = document.createElement('details')
      det.style.marginTop = '10px'
      const sum = document.createElement('summary')
      sum.className = 'hint'
      sum.textContent = '原始返回（一般不用看）'
      const pre = document.createElement('pre')
      pre.className = 'hint'
      pre.style.cssText = 'white-space:pre-wrap;max-height:260px;overflow:auto;margin-top:6px'
      pre.textContent = raw.length > 20000 ? `${raw.slice(0, 20000)}\n…（结果已截断）` : raw
      det.append(sum, pre)
      out.append(head, det)
    }
    if (r.data?.written) await refreshProject()
    flowSetStatus(`${action} 完成`)
    // 本地写动作跑完顺手刷一次，断点 / 进度立刻可见
    if (/^(beginRun|completeStage|failStage|resumeRun|skipStage|cancelRun|clearFinished|deleteRun)$/.test(action)) {
      await refreshFlowRuns()
    }
  } catch (e) {
    flowSetStatus(`${action} 失败`)
    if (out) out.textContent = `没跑成：${friendly(e)}`
  }
}

/** 任务中心行内小按钮。 */
function flowBtn(text, cls = 'ghost') {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = `btn ${cls}`
  b.textContent = text
  return b
}

/** 任务中心：一段 run 一行，「选中」把 runId 挂在容器上给「续跑选中」用。全程 DOM API。 */
async function refreshFlowRuns() {
  const box = $('#flow-runs')
  if (!box) return
  try {
    const r = await api.flowCall?.('taskCenter', { projectId: state.project?.id ?? '' })
    box.textContent = ''
    if (!r?.ok) {
      const p = document.createElement('span')
      p.className = 'hint'
      p.textContent = `读取失败：${friendly(r?.error || '主进程没有 flowCall 通道')}`
      box.appendChild(p)
      return
    }
    const d = r.data ?? {}
    const s = d.summary ?? {}
    // 「流水记到哪」和「东西做到哪」是两件事：一条 run 都没开过的老项目，
    // 图和视频可能早就齐了。并排显示，别让人以为没生效。
    const actualIds = Array.isArray(d.actual) ? d.actual : []
    const stageLabel = new Map((d.stages ?? []).map((x) => [x.id, x.label || x.id]))
    const actualText = actualIds.length
      ? actualIds.map((id) => stageLabel.get(id) || id).join('、')
      : '还没有可数的产物'
    flowSetStatus(
      `共 ${s.total ?? 0} 条｜在跑 ${s.running ?? 0}｜挂起 ${s.paused ?? 0}｜完成 ${s.done ?? 0}`
      + `｜东西做到：${actualText}`,
    )
    const runs = s.runs ?? d.runs ?? []
    if (!runs.length) {
      const p = document.createElement('span')
      p.className = 'hint'
      // 没有 run 记录 ≠ 什么都没做。先把项目里真实有的东西报出来，再说怎么建断点。
      p.textContent = actualIds.length
        ? `还没有制作 run（没建阶段断点），但项目里已经有：${actualText}。`
          + '想按阶段断点续跑，点「开一条制作」；不建也不影响继续做。'
        : '还没有制作 run。点「开一条制作」建一条阶段级断点；之后每做完一个阶段就记一次，断了能从断点续。'
      box.appendChild(p)
      return
    }
    for (const run of runs) {
      const row = document.createElement('div')
      row.className = 'row'
      row.style.cssText = 'padding:6px 0;border-top:1px solid rgba(127,127,127,.2);align-items:center'
      const info = document.createElement('span')
      info.className = 'hint'
      info.style.flex = '1'
      // progress 是 {done,pending,total,pct} 对象，不是数字：直接拼会变成 [object Object]。
      const pg = run.progress && typeof run.progress === 'object' ? run.progress : null
      const pgText = pg
        ? ` · ${pg.done ?? 0}/${pg.total ?? 0} 阶段 · ${pg.pct ?? 0}%`
        : (typeof run.progress === 'number' ? ` · ${run.progress}%` : '')
      info.textContent = `${run.runId || '(无 id)'} · ${run.status || ''} · ${run.currentStage || ''}`
        + pgText
        + `${run.lastError ? ` · ${run.lastError}` : ''}`
      const pick = flowBtn('选中')
      pick.onclick = () => {
        box.dataset.selectedRunId = run.runId || ''
        flowSetStatus(`已选中 ${run.runId}，可点「续跑选中」`)
      }
      const del = flowBtn('删除')
      del.title = '只删这条断点记录，项目里的分镜 / 图 / 视频一个都不动'
      del.onclick = async () => {
        const ok = await askConfirm({
          title: '删掉这条记录？',
          desc: `只从任务中心拿掉 ${run.runId || '这一条'}，项目文件不受影响。`,
          okText: '删掉',
          danger: true,
        })
        if (!ok) return
        try {
          const rr = await api.deleteRun(state.project?.id ?? '', run.runId || '')
          const d = rr?.data ?? rr
          if (rr?.ok === false || d?.deleted === false) throw new Error(d?.reason || rr?.error || '没删掉')
          if (box.dataset.selectedRunId === run.runId) delete box.dataset.selectedRunId
          toast('已删掉这条记录', 'info')
          await refreshFlowRuns()
        } catch (e) {
          toast(`删除失败：${friendly(e)}`, 'error')
        }
      }
      row.append(info, pick, del)
      box.appendChild(row)
    }
  } catch (e) {
    box.textContent = ''
    const p = document.createElement('span')
    p.className = 'hint'
    p.textContent = `读取失败：${friendly(e)}`
    box.appendChild(p)
  }
}

/**
 * 三个主界面弹窗：任务中心 / 能力清单 / 续跑设置。
 *
 * 都是「点开就能用，点外面就关」，和设置抽屉同一套手感。
 * 里面没有任何生成动作：任务中心只读写 .tasks，能力清单走本地 38 项，
 * 续跑设置只读写 config.agent。
 */
function bindModals() {
  const open = (id) => {
    const m = $(id)
    if (!m) return
    m.classList.add('show')
    m.setAttribute('aria-hidden', 'false')
  }
  const close = (id) => {
    const m = $(id)
    if (!m) return
    m.classList.remove('show')
    m.setAttribute('aria-hidden', 'true')
  }
  const wireBackdrop = (id) => {
    const m = $(id)
    if (!m) return
    m.addEventListener('click', (e) => { if (e.target === m) close(id) })
  }

  // —— 任务中心（入口只在主界面工具条）
  const tcOpen = ['#btn-open-task-center']
  for (const sel of tcOpen) {
    const b = $(sel)
    if (b) b.onclick = async () => { open('#modal-task-center'); await refreshFlowRuns() }
  }
  const tcClose = $('#btn-task-center-close')
  if (tcClose) tcClose.onclick = () => close('#modal-task-center')
  wireBackdrop('#modal-task-center')

  // —— 能力清单（入口只在主界面工具条）
  for (const sel of ['#btn-open-flow-abilities']) {
    const b = $(sel)
    if (b) b.onclick = async () => { open('#modal-abilities'); await populateFlowActions() }
  }
  const faClose = $('#btn-abilities-close')
  if (faClose) faClose.onclick = () => close('#modal-abilities')
  wireBackdrop('#modal-abilities')

  // —— 续跑设置
  const alBtn = $('#btn-agent-limits')
  if (alBtn) {
    alBtn.onclick = () => {
      const al = agentLimitsOfConfig()
      if ($('#cfg-agent-max-steps')) $('#cfg-agent-max-steps').value = String(al.maxSteps)
      if ($('#cfg-agent-max-tool-calls')) $('#cfg-agent-max-tool-calls').value = String(al.maxToolCalls)
      if ($('#cfg-agent-auto-continue')) $('#cfg-agent-auto-continue').value = al.autoContinue ? 'true' : 'false'
      if ($('#cfg-agent-continue-rounds')) $('#cfg-agent-continue-rounds').value = String(al.autoContinueRounds)
      if ($('#cfg-agent-subagent-auto-approve')) $('#cfg-agent-subagent-auto-approve').value = al.subagentAutoApprove !== false ? 'true' : 'false'
      renderAgentProgress(state.agentProgress || null)
      open('#modal-agent-limits')
    }
  }
  const alClose = $('#btn-agent-limits-close')
  if (alClose) alClose.onclick = () => close('#modal-agent-limits')
  const alSave = $('#btn-agent-limits-save')
  if (alSave) {
    alSave.onclick = async () => {
      // 0 = 不限步数（用户 m16609 要求）。空/负/非数字都当 0，别悄悄回退成 200。
      const rawMax = Number($('#cfg-agent-max-steps')?.value)
      // 工具调用上限与步数同语义：0 / 空 / 非数字 = 不限。
      const rawTools = Number($('#cfg-agent-max-tool-calls')?.value)
      const patch = {
        maxSteps: rawMax > 0 ? Math.max(8, Math.min(2000, Math.floor(rawMax))) : 0,
        maxToolCalls: rawTools > 0 ? Math.floor(rawTools) : 0,
        autoContinue: $('#cfg-agent-auto-continue')?.value === 'true',
        autoContinueRounds: Math.max(0, Math.min(10, Number($('#cfg-agent-continue-rounds')?.value) || 0)),
        subagentAutoApprove: $('#cfg-agent-subagent-auto-approve')?.value !== 'false',
      }
      const r = await api.patchConfig({ agent: patch })
      if (!r.ok) return toast(`保存失败：${friendly(r.error)}`, 'error')
      state.config = (await api.getConfig()).data
      renderAgentProgress(state.agentProgress || null)
      toast('续跑设置已保存', 'info')
      close('#modal-agent-limits')
    }
  }
  wireBackdrop('#modal-agent-limits')

  // —— 引用卡片（入口在输入框下面那排按钮里）
  // 只把选中的卡写成一行字插进输入框，不替导演按发送 —— 引用只是把话说清楚的
  // 前半句，后半句「要它干什么」得人来写。
  const qOpen = $('#btn-open-quote')
  if (qOpen) qOpen.onclick = () => { if (openQuote()) open('#modal-quote') }
  const qCancel = $('#quote-cancel')
  if (qCancel) qCancel.onclick = () => close('#modal-quote')
  const qOk = $('#quote-ok')
  if (qOk) qOk.onclick = () => { if (insertQuote()) close('#modal-quote') }
  const qAll = $('#quote-all')
  if (qAll) qAll.onclick = () => {
    for (const it of quoteItems(quoteCat)) quoteSel.add(`${quoteCat}:${it.id}`)
    renderQuote()
  }
  const qNone = $('#quote-none')
  if (qNone) qNone.onclick = () => {
    for (const k of [...quoteSel]) if (k.startsWith(`${quoteCat}:`)) quoteSel.delete(k)
    renderQuote()
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close('#modal-quote') })
  wireBackdrop('#modal-quote')

  // —— 增强提示词（2026-12-24，输入框右下角的 ✦，仿 WorkBuddy）
  // 只改写输入框里那句话，填回来，不替他按发送 —— 发不发、改成什么样，最后由人看一眼定。
  const enhBtn = $('#btn-enhance-prompt')
  if (enhBtn) enhBtn.onclick = () => enhanceComposerPrompt(enhBtn, {
    input: $('#input'),
    projectId: state.project?.id || '',
    mode: 'drama',
  })
}

/**
 * 把输入框里那句需求改写清楚，再填回输入框。
 *
 * 为什么用 execCommand('insertText') 而不是 `input.value = 新文本`：
 * 直接赋值会清掉 textarea 自己的撤销栈，人不满意想 Ctrl+Z 退回原话就退不回去了
 * —— 而他很可能就是想退回原话对比一下。
 */
async function enhanceComposerPrompt(btn, { input, projectId, mode }) {
  if (!input || btn.disabled) return
  const raw = String(input.value || '').trim()
  if (!raw) {
    toast('先写一句你要它做什么，再点「增强提示词」', 'warn')
    input.focus()
    return
  }
  if (!api?.enhancePrompt) return toast('这个版本没有增强提示词的接口', 'warn')
  const label = btn.textContent
  btn.disabled = true
  btn.textContent = '✦ 正在改写…'
  try {
    const r = await api.enhancePrompt(projectId, raw, { mode })
    if (!r?.ok) throw new Error(r?.error || '改写失败')
    const text = String(r.data?.text || '').trim()
    if (!text) throw new Error('模型没回内容，再点一次')
    input.focus()
    input.select()
    let pasted = false
    try {
      pasted = document.execCommand('insertText', false, text)
    } catch {
      pasted = false
    }
    if (!pasted) input.value = text
    input.dispatchEvent(new Event('input', { bubbles: true }))
    toast('已改写这句（不满意按 Ctrl+Z 退回原话）', 'ok')
  } catch (e) {
    toast(String(e?.message || e), 'error')
  } finally {
    btn.disabled = false
    btn.textContent = label
  }
}

// ==================================================================== 引用卡片
//
// 为什么另开一套选中集合：卡片页那套 state.sel / state.selChar 是给批量操作
// （批量出图、批量删）用的，混进来会让工具条的计数和按钮全乱 —— 那三套本来
// 就各管一摊。这里单开 quoteSel，键写成 `${类别}:${id}`（章号 C01、镜号 S01、
// 角色号 CH01 长得像，不加前缀迟早串），关掉弹窗就清空。
//
// 为什么只填不发：Agent 只知道自己项目的概况（几章几镜），具体某一张卡的内容
// 它看不到。以前要让 Agent 改某一镜，得手打「S07 那镜」，镜号记错、角色名写
// 错都发生过。引用解决的是「点得到」，不是「替你决定要它干什么」。

const QUOTE_CATS = [
  { key: 'chapters', label: '章节', hint: '整章 —— 适合「按这章正文重出大纲」' },
  { key: 'characters', label: '角色', hint: '角色卡 —— 适合改人设、统一画风' },
  { key: 'script', label: '分镜', hint: '画面描述 —— 适合改这一镜怎么拍' },
  { key: 'lines', label: '台词', hint: '有台词的分镜 —— 适合改对白' },
  { key: 'image', label: '图片', hint: '已出图的分镜 —— 适合说「这张重出」' },
  { key: 'video', label: '视频', hint: '已出视频的分镜 —— 适合说「这段重剪」' },
  { key: 'edit', label: '成片', hint: '这一章拼好的成片' },
  { key: 'suggest', label: '剪辑建议', hint: 'AI 排剪的结果' },
]

let quoteCat = 'script'
const quoteSel = new Set()

/** 某一类里有哪些卡可引。ref 是插进输入框时的那一小段字。 */
function quoteItems(key) {
  const p = state.project
  if (!p) return []
  const ch = currentChapter()
  const shots = chapterShots(p)
  const fallbackCh = (p.chapters ?? [])[0]?.id
  const shotsOf = (cid) => (p.shots ?? []).filter((s) => (s.chapterId || fallbackCh) === cid)
  const nm = (s) => `${s.id}${s.name ? ` ${s.name}` : ''}`
  const base = (f) => String(f || '').split(/[\\/]/).pop() || ''
  const firstLine = (s) => (s.lines ?? []).find((l) => String(l.text || '').trim())

  switch (key) {
    case 'chapters':
      return (p.chapters ?? []).map((c) => ({
        id: c.id,
        title: `${c.id} ${c.name || '未命名'}`,
        sub: `${shotsOf(c.id).length} 镜`,
        ref: `${c.id}《${c.name || '未命名'}》`,
      }))
    case 'characters':
      return (p.characters ?? []).map((c) => ({
        id: c.id,
        title: `${c.name || c.id}${c.form ? `·${c.form}` : ''}`,
        sub: c.role || '',
        ref: `${c.name || c.id}${c.form ? `（${c.form}）` : ''}`,
      }))
    case 'script':
      return shots.map((s) => ({ id: s.id, title: nm(s), sub: s.shotSize || '', ref: nm(s) }))
    case 'lines':
      return shots.filter(firstLine).map((s) => ({
        id: s.id,
        title: nm(s),
        sub: String(firstLine(s).text || '').slice(0, 24),
        ref: nm(s),
      }))
    case 'image':
      return shots.filter((s) => curFile(s.image)).map((s) => ({
        id: s.id,
        title: nm(s),
        sub: base(curFile(s.image)),
        ref: `${nm(s)} 的图`,
      }))
    case 'video':
      return shots.filter((s) => curFile(s.video)).map((s) => ({
        id: s.id,
        title: nm(s),
        sub: base(curFile(s.video)),
        ref: `${nm(s)} 的视频`,
      }))
    case 'edit':
      return (p.films ?? [])
        .filter((f) => (ch ? f.chapterId === ch.id : true))
        .map((f) => ({
          id: f.id,
          title: `${f.chapterId || ch?.id || ''} 成片`,
          sub: `${Math.round(Number(f.seconds) || 0)}s · ${Number(f.shots) || 0} 镜`,
          ref: `${f.chapterId || ch?.id || ''} 成片`,
        }))
    case 'suggest':
      return (p.editPlans ?? [])
        .filter((x) => (ch ? x.chapterId === ch.id : true))
        .map((x) => ({
          id: x.id,
          title: x.provider || 'AI 排剪',
          sub: `${Math.round(Number(x.plannedSeconds) || 0)}s`,
          ref: `${x.chapterId || ch?.id || ''} 的剪辑建议`,
        }))
    default:
      return []
  }
}

/** 这一页空了该怎么说 —— 光写「没有」等于把人扔在原地。 */
function quoteEmptyText(key) {
  const ch = currentChapter()
  const who = ch ? `「${ch.name || ch.id}」` : '这个项目'
  switch (key) {
    case 'chapters':
      return '还没有章节。先去剧本页把正文贴进来，或者导入一章。'
    case 'characters':
      return '还没拆角色。让 Agent 读一遍正文，或者手动加一个。'
    case 'script':
    case 'lines':
      return `${who}还没有分镜。让 Agent 先拆分镜。`
    case 'image':
      return `${who}还没出过图。去图片页出几张，再回来引用。`
    case 'video':
      return `${who}还没出过视频。先出图，再逐镜出视频。`
    case 'edit':
      return `${who}还没拼成片。`
    case 'suggest':
      return `${who}还没跑过 AI 排剪。`
    default:
      return '这一类暂时没有可引用的卡。'
  }
}

/** 重画整个弹窗：左边标签（带张数）+ 右边这一页的勾选列表。 */
function renderQuote() {
  const tabs = $('#quote-tabs')
  const list = $('#quote-list')
  if (!tabs || !list) return

  const counts = {}
  for (const c of QUOTE_CATS) counts[c.key] = quoteItems(c.key).length

  tabs.innerHTML = ''
  for (const c of QUOTE_CATS) {
    const b = el('button', `quote-tab${c.key === quoteCat ? ' active' : ''}`, c.label)
    b.type = 'button'
    b.setAttribute('role', 'tab')
    b.setAttribute('aria-selected', c.key === quoteCat ? 'true' : 'false')
    b.appendChild(el('span', 'quote-tab-n', String(counts[c.key])))
    b.onclick = () => { quoteCat = c.key; renderQuote() }
    tabs.appendChild(b)
  }

  const cat = QUOTE_CATS.find((c) => c.key === quoteCat) || QUOTE_CATS[0]
  const nameEl = $('#quote-cat-name')
  if (nameEl) nameEl.textContent = cat.label
  const hintEl = $('#quote-cat-hint')
  if (hintEl) hintEl.textContent = cat.hint

  list.innerHTML = ''
  const items = quoteItems(quoteCat)
  if (!items.length) {
    list.appendChild(el('div', 'pick-empty', quoteEmptyText(quoteCat)))
  } else {
    for (const it of items) {
      const row = el('label', 'pick-row quote-row')
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = quoteSel.has(`${quoteCat}:${it.id}`)
      cb.onchange = () => {
        const k = `${quoteCat}:${it.id}`
        if (cb.checked) quoteSel.add(k)
        else quoteSel.delete(k)
        renderQuoteCount()
      }
      row.appendChild(cb)
      row.appendChild(el('span', 'pick-title', it.title))
      if (it.sub) row.appendChild(el('span', 'pick-sub', it.sub))
      list.appendChild(row)
    }
  }
  renderQuoteCount()
}

function renderQuoteCount() {
  const box = $('#quote-count')
  if (box) box.textContent = `${quoteSel.size} 项`
}

/** 打开前清空上一轮的勾选，返回能不能开。 */
function openQuote() {
  if (!state.project) { toast('还没打开项目', 'warn'); return false }
  quoteSel.clear()
  quoteCat = QUOTE_CATS.some((c) => c.key === quoteCat) ? quoteCat : 'script'
  renderQuote()
  return true
}

/**
 * 把勾中的卡写成一行插进输入框 —— 追加在已有文字后面，不覆盖。
 * 返回是否真的插了（勾空 / 卡已不在就返回 false，弹窗不关，让人重选）。
 */
function insertQuote() {
  if (!quoteSel.size) { toast('还没勾要引用的卡', 'warn'); return false }
  const parts = []
  for (const cat of QUOTE_CATS) {
    const picked = quoteItems(cat.key).filter((it) => quoteSel.has(`${cat.key}:${it.id}`))
    if (!picked.length) continue
    parts.push(`${cat.label} ${picked.map((it) => it.ref).join('、')}`)
  }
  if (!parts.length) { toast('勾的卡已经不在了，重新选一次', 'warn'); return false }

  const text = `【引用】${parts.join('；')}`
  const box = $('#input')
  if (!box) return false
  const cur = box.value.replace(/\s+$/, '')
  box.value = cur ? `${cur}\n${text}` : text
  box.focus()
  box.selectionStart = box.selectionEnd = box.value.length
  quoteSel.clear()
  toast('已插进输入框，还没发出去', 'info')
  return true
}

/**
 * 主界面「检查角色一致性」：免费体检。
 *
 * 只调 flow:preflight 读项目文件、身份库、分镜表与参考图通道能力表，
 * 不调 shotImage / images、不调模型、不联网 —— 点多少次都不动余额。
 * 报告用同一套 DOM 渲染函数摊出来；真出图时 main.js 另有一道窄口径闸门。
 */
function identityShotIds() {
  const p = state.project
  if (!p) return []
  const all = p.shots || []
  const picked = [...(state.sel || new Set())].filter((id) => all.some((s) => s.id === id))
  if (picked.length) return picked
  if (state.chapterId) {
    const inChapter = all.filter((s) => s.chapterId === state.chapterId || String(s.id).startsWith(`${state.chapterId}-`)).map((s) => s.id)
    if (inChapter.length) return inChapter
  }
  return []
}

function escIdentity(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function identityLine(it) {
  const at = it?.shotId ? `${escIdentity(it.shotId)} · ` : ''
  const tag = it?.level === 'error' || it?.level === 'block' ? '拦' : '提醒'
  return `<li><span class="pf-tag">${tag}</span>${at}${escIdentity(it?.message || it?.fix || '')}</li>`
}

function renderIdentityReport(rep) {
  const modal = $('#modal-identity')
  const sum = $('#identity-summary')
  const box = $('#identity-report')
  if (!modal || !sum || !box) return
  const report = rep && typeof rep === 'object' ? rep : {}
  const blocking = Array.isArray(report.blocking) ? report.blocking : []
  const warnings = Array.isArray(report.warnings) ? report.warnings : []
  const shotIds = Array.isArray(report.shotIds) ? report.shotIds : []
  const provider = report.provider || {}
  const active = provider.active || {}
  const recommended = provider.recommended || {}
  const passed = report.ok !== false && blocking.length === 0
  sum.innerHTML = `<strong class="pf-${passed ? 'ok' : 'bad'}">${passed ? '通过：没查到会挡出图的硬问题' : `不合格：${blocking.length} 项要改`}</strong>
    <span class="pf-subline">检查 ${shotIds.length ? `${shotIds.length} 镜` : '当前范围'} · 提醒 ${warnings.length} 条 · 当前通道 ${escIdentity(active.label || active.providerId || '未设置')} 可吃 ${Number(active.max || 0)} 张参考图</span>`
  const parts = []
  parts.push(`<p class="pf-note">这是出图前体检报告，不是生成结果。点「关掉」或面板外面回到界面；改完分镜或身份卡再点一次检查。</p>`)
  if (blocking.length) {
    parts.push('<h4>出图会被拦下</h4><ul class="pf-list">' + blocking.map(identityLine).join('') + '</ul>')
  } else {
    parts.push('<h4>出图不会被这道闸门拦下</h4><p class="pf-pass">没查到本批镜的缺身份卡 / 空画面。通过/合格/可放行。</p>')
  }
  if (warnings.length) {
    parts.push('<h4>建议修一下（不硬拦）</h4><ul class="pf-list">' + warnings.map(identityLine).join('') + '</ul>')
  }
  if (provider.hint || recommended.providerId || active.max === 0) {
    const hint = provider.hint || `当前通道最多吃 ${Number(active.max || 0)} 张参考图；多角色镜建议换成能吃 3 张的通道。`
    const rec = recommended.providerId ? `推荐：${escIdentity(recommended.label || recommended.providerId)}（${escIdentity(recommended.providerId)}，能吃 ${Number(recommended.max || 0)} 张）` : ''
    parts.push(`<h4>参考图通道</h4><p>${escIdentity(hint)} ${rec ? `<br>${rec}` : ''}</p>`)
    if (active.max === 0) parts.push('<p>智谱是纯文生图，请求里的参考图会被直接忽略；多角色镜别选它。</p>')
  }
  parts.push('<p class="pf-note">零余额：本次没有调用任何出图接口，也没有联网或启动本地模型。</p>')
  box.innerHTML = parts.join('')
  modal.classList.add('show')
  modal.setAttribute('aria-hidden', 'false')
}

function closeIdentityModal() {
  const modal = $('#modal-identity')
  if (!modal) return
  modal.classList.remove('show')
  modal.setAttribute('aria-hidden', 'true')
}

async function runIdentityCheck() {
  if (!state.project) return toast('还没打开项目', 'warn')
  const btn = $('#btn-identity-check')
  const old = btn ? btn.textContent : ''
  if (btn) { btn.disabled = true; btn.textContent = '检查中…' }
  try {
    const r = await api.preflight(state.project.id, { shotIds: identityShotIds(), policy: 'report' })
    const rep = r?.data ?? r
    if (!rep || typeof rep !== 'object' || r?.ok === false) throw new Error(r?.error || r?.message || '拿不到体检报告')
    renderIdentityReport(rep)
  } catch (e) {
    toast(`角色一致性检查失败：${friendly(e)}`, 'error')
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old || '检查角色一致性' }
  }
}

function agentLimitsOfConfig() {
  const a = state.config?.agent || {}
  // 0 / 缺省 = 不限。旧代码用 `Number(a.maxSteps) || 200`，会把 0 也变成 200 ——
  // 用户设了「不限」反而显示 200 步，这一处必须分开判。
  const m = Number(a.maxSteps)
  const t = Number(a.maxToolCalls)
  return {
    maxSteps: Number.isFinite(m) && m > 0 ? m : 0,
    // 0 / 缺省 = 不限（与步数同一套语义，用户要求不限制资源）。
    maxToolCalls: Number.isFinite(t) && t > 0 ? t : 0,
    autoContinue: a.autoContinue !== false,
    autoContinueRounds: Number(a.autoContinueRounds ?? 2),
    // 2026-12-19：子任务内部待确认动作默认自动放行（缺省开）；false = 停下交回主对话。
    subagentAutoApprove: a.subagentAutoApprove !== false,
  }
}

/** 「200 步」/「不限步数」—— 三处显示共用，免得各写一遍各漏一处。 */
function stepLimitText(n) {
  const v = Number(n)
  return Number.isFinite(v) && v > 0 ? `${v} 步` : '不限步数'
}

function renderAgentProgress(prog) {
  const box = $('#agent-progress-text')
  if (!box) return
  const p = prog && typeof prog === 'object' ? prog : null
  if (p) state.agentProgress = p
  const limits = p?.limits || agentLimitsOfConfig()
  const line = p
    ? (p.text || `【进度】${p.task || '继续这一章'}：${p.note || '接着做'}。接着往下做，别重头再来。`)
    : `当前进度：还没记过；单轮 ${stepLimitText(limits.maxSteps)}，${Number(limits.maxToolCalls) > 0 ? `最多 ${limits.maxToolCalls} 次工具调用，` : ''}${limits.autoContinue ? `到顶自动续跑 ${limits.autoContinueRounds} 轮` : '到顶就停'}。`
  const shown = /当前进度|进度/.test(line) ? line : `当前进度：${line}`
  box.textContent = shown
  if (p) setAgentStatus(String(shown).replace(/\s+/g, ' ').slice(0, 160), false)
}

async function refreshAgentProgress() {
  if (!state.project?.id || isEditor()) return
  try {
    const r = await api.agentState(state.project.id)
    const d = r?.data ?? r
    if (d?.progress || d?.progressText || d?.limits) {
      state.config.agent = d.limits || agentLimitsOfConfig()
      if (d.progress) {
        state.agentProgress = d.progress
        renderAgentProgress(d.progress)
      }
      if (d.progressText) setAgentStatus(d.progressText, false)
    }
  } catch {
    // 拿不到 Agent 状态就保留界面已有的一句话进度，别把它擦掉。
  }
}

/**
 * 在软件内开一个本地工作区窗口。
 * 只开窗口，不调生成、不联网、不启模型；窗口里也只读写本地数据。
 */
async function openWorkspaceWindow(kind) {
  if (!state.project?.id) return toast('还没打开项目', 'warn')
  const chapterId = currentChapter()?.id || ''
  try {
    const r = await api.openWorkspace(kind, state.project.id, { chapterId })
    const d = r?.data ?? r
    if (r?.ok === false || d?.ok === false) throw new Error(d?.error || r?.error || '打开工作区失败')
    toast(d?.reused ? '工作区已切到前台' : `已新开${d?.title || '工作区'}窗口`, 'info')
  } catch (e) {
    toast(`打开工作区失败：${friendly(e)}`, 'error')
  }
}

/** 设置里所有输入框的当前值，攒成一个 patch。 */
function collectSettingsPatch() {
  const c = state.config
  // .key-list 控件（一键一框）没有 .value，用 keyListValue 把各行用 \n 拼回去；
  // 其余普通输入框照旧取 .value.trim()。
  const val = (sel) => {
    const node = $(sel)
    if (!node) return ''
    if (node.classList?.contains('key-list')) return keyListValue(node)
    return node.value.trim()
  }
  const patch = {
    llm: { active: c.llm.active, providers: { [c.llm.active]: { apiKey: val('#cfg-llm-key'), baseUrl: val('#cfg-llm-base'), model: val('#cfg-llm-model-select') } } },
    image: { active: c.image.active, providers: { [c.image.active]: { apiKey: val('#cfg-image-key'), baseUrl: val('#cfg-image-base'), model: val('#cfg-image-model'), launchPath: val('#cfg-image-launch') } } },
    video: { active: c.video.active, providers: { [c.video.active]: { apiKey: val('#cfg-video-key'), baseUrl: val('#cfg-video-base'), model: val('#cfg-video-model') } } },
    tts: {
      active: c.tts.active,
      rate: val('#cfg-rate') || c.tts.rate,
      providers: { [c.tts.active]: { apiKey: val('#cfg-tts-key'), appId: val('#cfg-tts-appid'), baseUrl: val('#cfg-tts-base'), model: val('#cfg-tts-model') } },
    },
    // 音乐通道：只存选中的服务和模型；安装路径不在这里（在本地服务面板里按槽位存）。
    music: {
      active: c.music.active,
      duration: Number(val('#cfg-music-duration')) || c.music.duration || 30,
      providers: { [c.music.active]: { model: val('#cfg-music-model') } },
    },
    // ffmpeg 路径：剪辑/转码/抽帧全指着它。留空 = 用软件自带的那份。
    // 以前这里没有这一项，界面上也没入口，等于「报错让你去设置里填，可设置里没有」。
    ffmpeg: { path: val('#cfg-ffmpeg-path') },
    // agent 不再走「保存设置」：它有自己的弹窗（主界面「续跑设置」），
    // 在这里顺手套一遍会把弹窗里没打开过的空值写回去，等于把用户设置清零。
  }
  return patch
}

/** 「保存设置」：把所有可见输入框一次性写盘，然后明确告诉用户存到哪了。 */
async function saveAllSettings() {
  const patch = collectSettingsPatch()
  const r = await api.patchConfig(patch)
  if (!r.ok) return markSaveState(`保存失败：${r.error}`, 'err')
  state.config = (await api.getConfig()).data
  markSaveState('已保存')
  toast('设置已保存')
}

function markSaveDirty() {
  markSaveState('还有改动没保存', 'dirty')
}

let saveStateTimer = null
function markSaveState(text, kind = 'ok') {
  const node = $('#cfg-save-state')
  if (!node) return
  if (saveStateTimer) clearTimeout(saveStateTimer)
  node.className = `save-state ${kind === 'err' ? 'err' : kind === 'dirty' ? 'dirty' : 'ok'}`
  if (kind === 'ok') {
    const t = new Date()
    const hh = String(t.getHours()).padStart(2, '0')
    const mm = String(t.getMinutes()).padStart(2, '0')
    node.textContent = `${text} · ${hh}:${mm}`
    // 3 秒后回到常态文案，避免一直闪着绿让人以为还有事没做
    saveStateTimer = setTimeout(() => {
      node.className = 'save-state'
      node.textContent = '改动会自动保存'
    }, 3000)
  } else {
    node.textContent = text
  }
}

/** 所有写入配置的地方都走这里：成功就报「已保存 · 时间」。 */
async function patchCfg(patch, what = '设置') {
  const r = await api.patchConfig(patch)
  if (!r.ok) {
    markSaveState(`保存失败：${r.error}`, 'err')
    toast(r.error, 'error')
    return null
  }
  state.config = (await api.getConfig()).data
  markSaveState(`${what}已保存`)
  return state.config
}

// ---------------------------------------------------------------- ffmpeg 路径

/**
 * 设置页「ffmpeg 路径」用：写进配置，再立刻试一次，把结果写回状态行。
 *
 * 为什么不放进 bindSettingsAdvanced 的闭包里：设置页每次切分类都会重画，
 * 闭包里的函数活不过一次重画，而「测试」按钮和状态行是常驻的 DOM。
 * 空字符串 = 用软件自带的那份（core/assemble.js 会去 resources/bin 找）。
 */
async function saveFfmpegPath(p) {
  const r = await patchCfg({ ffmpeg: { path: p } }, 'ffmpeg 路径')
  if (!r) return
  const input = $('#cfg-ffmpeg-path')
  if (input) input.value = p
  await testFfmpegPath()
}

async function testFfmpegPath() {
  const stateLine = $('#cfg-ffmpeg-state')
  const btn = $('#btn-ffmpeg-test')
  const setLine = (text, kind) => {
    if (!stateLine) return
    stateLine.textContent = text
    stateLine.className = `hint${kind ? ' ' + kind : ''}`
  }
  if (btn) btn.disabled = true
  setLine('正在试…')
  let r
  try { r = await api.testFfmpeg() } catch (e) { r = { ok: false, error: e?.message || String(e) } }
  if (btn) btn.disabled = false
  // 注意两层 ok：外层是 IPC 有没有抛错，内层才是「找没找到 ffmpeg」。
  // 只看外层会把「没找到」显示成「能用：null」—— 那是最误导人的一种通过。
  if (r?.ok && r.data?.ok && r.data?.path) {
    setLine(`能用：${r.data.path}`, 'ok')
  } else {
    setLine(`用不了：${r?.error || r?.data?.error || '找不到 ffmpeg'}`, 'err')
  }
}

// ---------------------------------------------------------------- 折叠面板

/** 折叠面板的状态：默认全收起，不写 localStorage。
 *  总览也默认收起（2026-11-09 用户要求）——
 *  它一展开就占掉设置页顶部一大块，而右侧那行摘要（文本 25 · 生图 8 · …）
 *  在收起状态已经能看全规模和分布，需要挑具体通道时再点开。 */
// voicein 默认展开（2026-12-25）：新加的语音输入设置，收着的话没人发现
const FOLD_OPEN = { overview: false, acct: false, llm: false, image: false, video: false, tts: false, music: false, edit: false, local: false, voicein: true }

function applyFold(kind) {
  const box = document.querySelector('.fold[data-fold="' + kind + '"]')
  if (!box) return
  box.classList.toggle('open', Boolean(FOLD_OPEN[kind]))
}

function bindFolds() {
  for (const btn of document.querySelectorAll('[data-fold-toggle]')) {
    btn.onclick = () => {
      const kind = btn.dataset.foldToggle
      FOLD_OPEN[kind] = !FOLD_OPEN[kind]
      applyFold(kind)
      // 本地服务是懒加载：收着的时候不探端口，点开才去问。
      if (kind === 'local' && FOLD_OPEN.local) renderLocalServices()
    }
  }
  for (const kind of Object.keys(FOLD_OPEN)) applyFold(kind)
}

// ---------------------------------------------------------------- 模型清单

/** 把一个 <select> 填成模型下拉。清单可能来自内置、实时拉取，或只有一个当前值。 */
/**
 * 模型显示名。
 *
 * 本地 ComfyUI 返回的是一串文件名（playground-v2.5-1024px-aesthetic-fp16.safetensors），
 * 界面上根本看不出是哪种风格。这里换成「风格名（真名）」，
 * 但**选中的值仍然是原文件名** —— 只改显示，不改行为。
 *
 * 真名放括号里是有用的：换机、重装、看 ComfyUI 黑窗口日志时，得能对上文件。
 */
/**
 * 那些「id 本身就是型号名」的通道，在界面上换成好念的名字。
 *
 * NVIDIA NIM 的 id 是 `black-forest-labs/flux.1-schnell` 这种，一列摆出来
 * 分不清哪个是哪个；网关（magpie）那边显示的是 FLUX.1-schnell，两边对不上
 * 会让人以为少给了几个模型。
 */
const MODEL_PRETTY = {
  'black-forest-labs/flux.1-schnell': 'FLUX.1-schnell',
  'black-forest-labs/flux.1-dev': 'FLUX.1-dev',
  'black-forest-labs/flux.1-kontext-dev': 'FLUX.1-Kontext-dev',
  'black-forest-labs/flux.2-klein-4b': 'FLUX.2 Klein 4B',
  'qwen/qwen-image': 'Qwen Image',
  'qwen/qwen-image-edit': 'Qwen Image Edit',
  'stabilityai/stable-diffusion-3.5-large': 'Stable Diffusion 3.5 Large',
}
function prettyModelName(id) {
  return MODEL_PRETTY[id] || ''
}

function modelLabelOf(providerId, id) {
  if (/^magpie($|-)/i.test(String(providerId || ''))) {
    const name = magpieLabelOf(providerId, id)
    if (name && name !== id) {
      // 路由组（group/*）是用户在网关里自己建的一条「择优通道」，
      // 显示名 + 路由组，而不是一串 group/xxx —— 他建的那个叫「免费小说」。
      return String(id).startsWith('group/') ? `${name} · 路由组` : name
    }
    return id
  }
  const pretty = prettyModelName(id)
  if (providerId !== 'comfyui') return pretty ? `${pretty} · ${id}` : id
  const n = state.modelNames?.[id]?.name
  return n ? `${n}（${id}）` : (pretty ? `${pretty} · ${id}` : id)
}

/**
 * magpie 的显示名（display_name / magpie_label）。
 *
 * 存的位置是 `config.modelLive` 的 `kind:providerId`，而同一个 magpie 在四类
 * 通道里各有一份，这里就不挑 kind 了 —— 谁有就用谁的名字。
 */
function magpieLabelOf(providerId, id) {
  if (!providerId || !id) return ''
  for (const [k, e] of Object.entries(state.modelLive || {})) {
    if (!k.endsWith(':' + providerId)) continue
    const l = e?.labels?.[id]
    if (l) return l
  }
  return ''
}

/**
 * 模型下拉里的顺序。
 *
 * 用户 2026-11-21 报「我把路由里面的模型顺序变了一下，软件里一点变化都没有」——
 * 根因之一就是这里：magpie 的 `group/*` 顺序**就是他在网关里排的顺序**，
 * 那是有意义的（网关按这个顺序挑），我们按拼音重排等于把他的意思抹掉。
 * 所以本机网关通道一律**保序**（上游怎么给就怎么列）；其余通道维持
 * 「路由组在前、组内按拼音」。
 */
function orderModelsFor(providerId, list) {
  const arr = Array.isArray(list) ? list.filter(Boolean) : []
  if (/^magpie($|-)/i.test(String(providerId || ''))) return arr
  // 短清单（自己填 key 的通道，6-12 个型号）按配置里的顺序排 —— 那是用户自己排的，
  // 按拼音重排会让他以为「我明明把最快的放第一个了」。长清单（ComfyUI 几十个）才按拼音。
  if (arr.length <= 14) return arr
  const isGroup = (m) => String(m).startsWith('group/')
  return [...sortLabels(arr.filter(isGroup)), ...sortLabels(arr.filter((m) => !isGroup(m)))]
}

/** 只要风格名，不带真名（地方窄的按钮用）。 */
function modelShortNameOf(providerId, id) {
  if (providerId !== 'comfyui') return id
  return state.modelNames?.[id]?.name || id
}

/**
 * 本地模型的「能干什么」角标。
 *
 * 为什么值得占这几位字符：选错模型的代价不是报错，是白等 5-15 分钟
 * 然后发现转不了视角。提前标出来比事后解释强。
 * 数据来自主进程的 describeLocalModels（core/image-arch.js 的 archCapabilities）。
 * 2026-11-09：SDXL 只当初始图模型，图生图 / 控图两个标签已撤。
 */
const CAP_LABEL = {
  t2i: '文生图',
  edit: '转视角',
}
function capBadges(file) {
  const t = state.localTraits?.[file]
  if (!t?.caps?.length) return ''
  return '  · ' + t.caps.map((c) => CAP_LABEL[c] || c).join('/')
}

/** 这个模型免费吗？返回要显示的后缀（空串 = 不免费 / 不知道）。 */
function freeSuffix(providerId, id) {
  const label = state.freeModels?.['llm:' + providerId]?.[id]
  return label ? '（' + label + '）' : ''
}

/** 拉一次「哪些模型免费」，只读账号型渠道的目录，不花 token。 */
async function loadFreeModels() {
  try {
    const r = await api.freeModels()
    if (r.ok && r.data) {
      state.freeModels = r.data
      return true
    }
  } catch {
    /* 读不到就不标，不影响别的 */
  }
  return false
}

/** 模型的补充说明（悬停提示用）。 */
function modelNoteOf(providerId, id) {
  if (providerId !== 'comfyui') return ''
  return state.modelNames?.[id]?.note || ''
}

/**
 * 这个通道「服务商现在真正还有哪些模型」。
 *
 * 内置清单写死在代码里，服务商会下架模型 —— 用户点开设置，选中的可能是一个
 * 几个月前就 404 的 id，然后被报「服务商那边没有这个模型」。所以优先用主进程
 * 探活的实时清单（进设置时探一次，只打 /models，不花 token）。
 */
function liveModelsFor(kind, providerId) {
  const e = (state.modelLive || {})[kind + ':' + providerId]
  return e?.ok && Array.isArray(e.ids) ? e.ids : []
}

/**
 * 手刷（点「刷新模型清单」）那一次的结果 —— **带过期**。
 *
 * 2026-11-28 修「magpie 的模型清单不实时刷新，加进去的不出现，关掉的删不掉」。
 * 原来这份快照只写不清，而拼清单时又是并集、还压过实时清单：
 *   · 关掉的模型：旧快照里有，并集保证它永远消失不了；
 *   · 加进去的模型：旧快照压着实时清单，新的一直进不来；
 *   · 只有路由组看起来会刷新 —— 它走的是 fs.watch 推送，另一条通道。
 * 手刷是「此刻的真相」，不是永久真相。一分钟后就作废，交回给实时探活。
 */
const MANUAL_MODELS_TTL = 60 * 1000
function manualModelsFor(kind, providerId) {
  const e = (state.modelFetch || {})[kind + ':' + providerId]
  if (!e) return []
  if (Array.isArray(e)) return e // 兼容旧形状
  return Date.now() - Number(e.at || 0) < MANUAL_MODELS_TTL ? e.ids || [] : []
}

/**
 * 按「实时 → 手刷 → 内置」的并集凑出可选清单。
 *
 * 三份取并集，谁也不压谁：/v1/models 只列一部分在售模型的服务商（deepseek
 * 只回 flash 与 v4-pro）不能被它删掉另一半；下线由「模型管理」里的取消勾选
 * （modelsPicked）表达。当前值即使三份都没有（用户手填的）也补在末尾，不能被吞掉。
 */
function mergeModelSources(kind, providerId, current) {
  // 剪辑通道不走 /v1/models 探活，它的清单在 editProviders 里那家的 models 字段。
  // 其它通道照样读实时探活结果。
  const live = kind === 'edit'
    ? ((state.editProviders || []).find((p) => p.id === providerId)?.models || [])
    : liveModelsFor(kind, providerId)
  const builtin = (state.builtinModels || {})[kind + ':' + providerId] || []
  const fetched = manualModelsFor(kind, providerId)
  // 2026-12-04：**改成并集**。原来写的是「实时清单说了算」，可 /v1/models
  // 只列一部分在售模型的服务商（deepseek 只回 deepseek-flash / deepseek-v4-pro，
  // 而 deepseek-chat / deepseek-reasoner 仍在服务）就会被实时清单压掉一半，
  // 设置页只剩两个，用户以为漏了。现在顺序：实时 → 手刷 → 内置，全部并集去重。
  // 下线的模型不靠这里剔：用户在「模型管理」里取消勾选（modelsPicked）才是
  // 显式意图；没勾过的都留着，选错了顶多报一次「服务商没这个模型」。
  //
  // 2026-12-24：本机网关（magpie）例外 —— 它的账本 + /v1/models 就是权威清单。
  // 用户在 magpie 里删了供应商 / 删了模型，这里就不能再拿内置表并回来（否则永远删不掉）；
  // 实时清单为空（网关没起 / 没探到）时才退回并集。
  const liveAuthoritative = /^magpie($|-)/i.test(String(providerId || '')) && live.length > 0
  let list = liveAuthoritative
    ? [...new Set([...live, ...fetched].filter(Boolean))]
    : [...new Set([...live, ...fetched, ...builtin].filter(Boolean))]
  // 2026-12-04：用户在自己建的「模型管理」里勾掉的模型不进下拉。
  // 没写过 modelsPicked 就是全都要 —— 老配置升级上来不会突然空掉。
  // 当前选中的值永远留住：勾掉一个正在用的模型不该让设置页显示成空。
  const picked = pickedOf(state.config, kind, providerId)
  if (picked) {
    const keep = new Set([...picked, current].filter(Boolean))
    list = list.filter((m) => keep.has(m))
    // 勾选集合里可能有清单外的手加模型，它们要补进来
    for (const m of picked) if (m && !list.includes(m)) list.push(m)
  }
  // 当前选中的值不能被吞掉（用户手填的、或者刚被自动换掉的）
  if (current && !list.includes(current)) list.push(current)
  return list
}

/**
 * 这个通道有没有模型的「实时结论」——界面用它决定要不要提示「清单已按服务商现状刷新」。
 */
function hasLiveModels(kind, providerId) {
  return liveModelsFor(kind, providerId).length > 0
}

/**
 * 拉一次实时清单（主进程探活，10 分钟内走缓存），刷进来重画设置。
 * 失败静默 —— 探不到就继续用内置清单，不该弹错误打断用户。
 */
async function refreshLiveModels(force = false) {
  const r = await api.probeLiveModels({ force }).catch(() => null)
  if (!r?.ok) return null
  const snap = await api.liveModels().catch(() => null)
  if (snap?.ok && snap.data) {
    state.modelLive = snap.data
    liveModelsSig = liveSigOf(snap.data)
    renderSettings()
  }
  return r.ok ? r.data : null
}

/** 实时清单的指纹：内容没变就不重画（免得正在选模型时下拉被重建）。 */
function liveSigOf(snap) {
  return Object.keys(snap || {})
    .sort()
    .map((k) => `${k}=${(snap[k]?.ids || []).join(',')}|${JSON.stringify(snap[k]?.labels || {})}`)
    .join('||')
}
let liveModelsUnsub = null
let liveModelsSig = ''

/**
 * 主进程推来的实时清单（探活完 / magpie 账本变了）→ 更新本地快照；
 * 设置页开着就重画一次，用户不用重启、也不用关掉设置再打开。
 */
function startLiveModelsFeed() {
  if (liveModelsUnsub || !api.onLiveModels) return
  liveModelsUnsub = api.onLiveModels((snap) => {
    if (!snap || typeof snap !== 'object') return
    const sig = liveSigOf(snap)
    state.modelLive = snap
    if (sig === liveModelsSig) return
    liveModelsSig = sig
    if ($('#drawer')?.classList.contains('show')) renderSettings()
  })
}

/**
 * magpie 是本机网关：路由组（`group/*`）是**用户自己在网关里建、自己排序的**，
 * 随时会变。所以进设置页、换到 magpie 通道时要当场重探一遍（force 跳过缓存），
 * 而不是等主进程那条 10 分钟缓存过期 —— 用户 2026-11-21 报的「我创建了新路由、
 * 改了路由里的模型顺序，软件一点变化都没有」就是这两处（缓存 + 重排）叠加出来的。
 *
 * 只探 magpie 一家：十几个通道一起 force 会把设置页拖住十几秒。
 */
let magpieLiveBusy = false
let magpieLiveAt = 0
/** 上一次拉到的清单指纹：内容没变就不重画（否则用户正在选模型时下拉被整个重建）。 */
let magpieLiveSig = ''
/** 本机网关这一家在主进程里可能是几个通道 id（magpie / magpie-nvidia / magpie-tencent …）。 */
function magpieProviderIds(kind) {
  const block = state.config?.[kind]
  const ids = Object.keys(block?.providers || {}).filter((id) => /^magpie($|-)/i.test(id))
  return ids.length ? ids : ['magpie']
}
function magpieSig(snap) {
  return ['llm', 'image', 'video']
    .flatMap((k) =>
      magpieProviderIds(k).map((pid) => {
        const e = snap?.[`${k}:${pid}`]
        return `${k}:${pid}=${(e?.ids || []).join(',')}|${JSON.stringify(e?.labels || {})}`
      }),
    )
    .join('||')
}
async function refreshMagpieLive(force = false) {
  if (magpieLiveBusy) return null
  if (!force && Date.now() - magpieLiveAt < 3000) return null
  magpieLiveBusy = true
  magpieLiveAt = Date.now()
  try {
    // 2026-11-28：原来只探 `magpie` 这一个 id。用户实际选中的可能是
    // magpie-nvidia 这类子通道，它的清单就永远只有 10 分钟缓存 + 手刷 ——
    // 这也是一条「加进去的不显示」的来源。现在把这一家的所有通道都探一遍。
    for (const k of ['llm', 'image', 'video']) {
      for (const pid of magpieProviderIds(k)) {
        await api.probeLiveModels({ force: true, kind: k, providerId: pid }).catch(() => null)
      }
    }
    const snap = await api.liveModels().catch(() => null)
    if (snap?.ok && snap.data) {
      state.modelLive = snap.data
      liveModelsSig = liveSigOf(snap.data)
      const sig = magpieSig(state.modelLive)
      if (sig !== magpieLiveSig) {
        magpieLiveSig = sig
        renderSettings()
      }
    }
    return true
  } finally {
    magpieLiveBusy = false
  }
}

/**
 * 设置页开着的时候每 15 秒去本机网关读一次。
 *
 * 用户在 magpie 里新建路由、调顺序，回头看的还是这个窗口 —— 他期待「它自己变了」，
 * 不是「关掉设置再打开」。这就是「不能自动更新」的正解；网关是本机 HTTP，
 * 一轮几十毫秒，不算重活。清单没变就不重画，别打断他正在做的选择。
 */
let magpiePollTimer = 0
function stopMagpiePoll() {
  if (magpiePollTimer) {
    clearInterval(magpiePollTimer)
    magpiePollTimer = 0
  }
}

/**
 * magpie 账本一变就重读 —— 主进程用 fs.watch 盯着 `~/.config/magpie/providers.json`，
 * magpie 里保存（新建路由 / 拖顺序 / 加减成员）立刻推过来，不用等下一轮轮询。
 * 15 秒轮询留着只当兜底：账本路径读不到（magpie 换过 data 目录）时还能靠网关。
 */
let magpieRoutesUnsub = null
function startMagpieRoutesFeed() {
  if (magpieRoutesUnsub || !api.onMagpieRoutes) return
  magpieRoutesUnsub = api.onMagpieRoutes((e) => {
    if (e?.status) state.magpieBridge = e.status
    refreshMagpieLive(true).catch(() => {})
  })
  // 顺手先读一次状态，界面上能显示「清单来源：magpie 账本 N 组」
  api.magpieBridgeStatus?.().then((st) => {
    if (st) { state.magpieBridge = st; renderSettings() }
  }).catch(() => {})
}
function startMagpiePoll() {
  stopMagpiePoll()
  magpiePollTimer = setInterval(() => {
    if (!$('#drawer')?.classList.contains('show')) return stopMagpiePoll()
    refreshMagpieLive().catch(() => {})
  }, 15000)
}

/**
 * 模型「能吃几张参考」的缓存与显示。
 *
 * 数据来自主进程 core/model-refcap.js：按模型名推断，新模型不用改代码。
 * 这里只做三件事：批量取一次、缓存、把结果写进设置页那行小字。
 */
const REF_CAP_CACHE = new Map()   // key: `${kind}|${providerId}|${model}` → cap
const REF_CAP_PENDING = new Map() // key: provider 维度，避免同一批模型问两次

/** 缓存键。model 为空时代表「这个通道的兜底值」。 */
function refCapKey(kind, providerId, model) {
  return `${kind}|${providerId}|${model || ''}`
}

/**
 * 取一批模型的参考能力。
 *
 * 失败就当没有 —— 参考上限只是提示，取不到不该让设置页报错。
 */
async function loadRefCaps(kind, providerId, models) {
  // 空字符串是合法值：语音通道常常没有「模型」，那时按通道兜底（见 paintRefCapLine）。
  // 但 null/undefined 要滤掉，否则缓存键会撞在一起。
  const list = (models || []).filter((m) => typeof m === 'string')
  const pKey = `${kind}|${providerId}`
  const missing = list.filter((m) => !REF_CAP_CACHE.has(refCapKey(kind, providerId, m)))
  if (!missing.length) return
  if (REF_CAP_PENDING.has(pKey)) return REF_CAP_PENDING.get(pKey)
  const job = (async () => {
    try {
      const r = await api.refCaps(kind, providerId, missing)
      if (!r?.ok) return
      for (const [m, cap] of Object.entries(r.data || {})) {
        REF_CAP_CACHE.set(refCapKey(kind, providerId, m), cap)
      }
    } catch {
      // 静默：这是锦上添花的信息
    } finally {
      REF_CAP_PENDING.delete(pKey)
    }
  })()
  REF_CAP_PENDING.set(pKey, job)
  return job
}

/** 同步读缓存（没取到就返回 null，界面先不显示那行）。 */
function refCapOfModel(kind, providerId, model) {
  return REF_CAP_CACHE.get(refCapKey(kind, providerId, model)) || null
}

/**
 * 设置页模型下方那行「最多 N 张参考图」。
 *
 * 三档口气：
 *   · 官方核对过的（source=known）直接说「最多 N 张」
 *   · 按名字推断的（rule）说「约 N 张」，并标出是哪一族 —— 用户看得懂凭什么
 *   · 兜底值（default）说「按 1 张试」，明确告诉他是猜的
 */
function refCapLine(kind, providerId, model) {
  const cap = refCapOfModel(kind, providerId, model)
  if (!cap) return null
  const unit = kind === 'tts' ? '段参考音频' : '张参考图'
  const wrap = el('div', 'refcap')
  if (cap.max === 0) {
    wrap.appendChild(el('span', 'refcap-badge zero', kind === 'tts' ? '不吃参考音频' : '不吃参考图'))
    if (cap.note) wrap.appendChild(el('span', 'refcap-note', cap.note))
    return wrap
  }
  const cls = cap.source === 'user' ? 'user' : cap.source === 'known' ? 'known' : 'guess'
  wrap.appendChild(el('span', `refcap-badge ${cls}`, `最多 ${cap.max} ${unit}`))
  if (cap.source === 'rule') {
    wrap.appendChild(el('span', 'refcap-note', `按「${cap.family || '同名家族'}」推断，不是官方文档`))
  } else if (cap.source === 'default') {
    wrap.appendChild(el('span', 'refcap-note', '没登记过这个模型，按 1 张试；不对可以在配置里改'))
  } else if (cap.source === 'user') {
    wrap.appendChild(el('span', 'refcap-note', '你手动设的'))
  } else if (cap.note) {
    wrap.appendChild(el('span', 'refcap-note', cap.note))
  }
  return wrap
}

/** 把设置页那行刷出来（先占位「…」，取回来再填）。 */
async function paintRefCapLine(kind, providerId, model) {
  const box = $('#cfg-' + kind + '-refcap')
  if (!box) return
  box.innerHTML = ''
  // 语音通道很多根本没有「模型」这个概念（voxcpm / gpt-sovits 是按音色来的），
  // 但「能吃几段参考音频」照样是它最重要的一条属性 —— 所以模型为空也去问，
  // 让主进程按通道 kind 兜底（core/model-refcap.js 的 familyDefault）。
  const needModel = kind === 'image' || kind === 'video'
  if (!model && needModel) {
    box.appendChild(el('span', 'refcap-note', '选个模型就知道它能吃几张参考'))
    return
  }
  let cap = refCapOfModel(kind, providerId, model)
  if (!cap) {
    box.appendChild(el('span', 'refcap-note', '…'))
    await loadRefCaps(kind, providerId, [model])
    cap = refCapOfModel(kind, providerId, model)
  }
  box.innerHTML = ''
  const line = cap ? refCapLine(kind, providerId, model) : null
  if (line) box.appendChild(line)
}

function fillModelSelect(sel, current, builtin, fetched, providerId, kind) {
  const box = $(sel)
  if (!box) return
  // kind 给了就按「实时 → 内置」凑；没给（老调用）仍按原来的两段拼
  const list = kind
    ? mergeModelSources(kind, providerId, current)
    : (fetched && fetched.length ? fetched : (builtin || []))
  box.innerHTML = ''
  if (!list.length) {
    const o = el('option', null, current || '（这家没有可选模型，直接填也没用）')
    o.value = current || ''
    box.appendChild(o)
    // 这家没有模型清单（voxcpm 这类只有音色、没有「模型」概念的本地通道），
    // 但那行「能吃几段参考音频」还是得显示 —— 不能因为没清单就整块不画。
    if (kind === 'image' || kind === 'video' || kind === 'tts') {
      void paintRefCapLine(kind, providerId, current)
    }
    return
  }
  // 免费标记挪进下拉里：原来挂在 chip 上，chip 列表删掉后这里得接住，
  // 不然 OpenRouter 那种「哪个不要钱」的信息就彻底没了。
  const freeMeta = kind ? (state.modelMeta?.[kind + ':' + providerId] || {}) : {}
  // magpie 的路由组（group/*）要排最上面，且**保序**（顺序是用户在网关里排的），
  // 见 orderModelsFor 的注释。
  const ordered = orderModelsFor(providerId, list)
  for (const id of ordered) {
    // modelLabelOf 对本地 ComfyUI 已经回「风格名（真名）」了，
    // 这里不能再拼一次文件名，否则会变成「丹青旧册（xxx）（xxx）」。
    const label = (freeMeta[id]?.free ? 'FREE ' : '') + modelLabelOf(providerId, id) + (kind === 'llm' ? freeSuffix(providerId, id) : '')
    // 思考型标一下：这类模型会先写推理，JSON 容易埋在后面。
    // 后缀按「开/关」区分，见 thinkingMark()。
    const mark = thinkingMark(id, providerId)
    // 本地模型的「能干什么」标在名字后面：选错的代价是白等十分钟。
    const caps = providerId === 'comfyui' && kind === 'image' ? capBadges(id) : ''
    const o = el('option', null, label + caps + mark)
    o.value = id
    if (id === current) o.selected = true
    box.appendChild(o)
  }
  // 当前值不在清单里（手填过 / 换过通道），补进去
  if (current && !list.includes(current)) {
    const o = el('option', null, current + '（自定义）')
    o.value = current
    o.selected = true
    box.appendChild(o)
  }
  // 参考能力：整批预取（换模型时立刻能显示），再刷当前模型那行。
  // 不 await —— 下拉不该等 IPC 才出来。
  if (kind === 'image' || kind === 'video' || kind === 'tts') {
    const all = current && !list.includes(current) ? [...list, current] : list
    void loadRefCaps(kind, providerId, all).then(() => {
      // 取回来时用户可能已经切了模型，按「现在选中的」重刷
      const now = box.value || current
      void paintRefCapLine(kind, providerId, now)
    })
    void paintRefCapLine(kind, providerId, current)
  }
}

/**
 * 通道面板里模型区的「附加信息」：下线自动换模型的提示 + 「实测思考」按钮。
 * 模型清单本身不在这里画了 —— 上面那个下拉已经列全了，再摆一排 chip 只是重复和杂乱。
/**
 * 模型会不会「先思考再回答」。
 *
 * 优先看**实测结果**（state.config.modelTraits[`通道|模型`]，由
 * core/model-probe.js 写入 —— 它读的是 API 自己回的 reasoning_content 字段，
 * 铁证，不是猜）。没测过的才退回按名字猜，那套规则已经被证伪两次，只当兜底：
 *   ① 按名字猜不准：DeepSeek-V4.1-Flash 名字里没一个思考字样，照样先写英文推理；
 *   ② 按「正文是不是干净 JSON」也不准：glm-4.6 正文干净，但推理在另一个字段里，
 *      而且要 25-40 秒才回。
 */
const THINKING_RE = [
  /reason/i, /thinking/i, /\br1\b/i, /qwq/i, /^o[134]-/i, /^o[134]$/i, /-o[134]/i,
  /magistral/i, /reflect/i, /deepthink/i,
]
const NON_THINKING_RE = [/^deepseek-chat/i, /^deepseek-flash/i, /^deepseek-v4-/i]

/** 读实测判定：'thinking' | 'direct' | ''（没测过）。 */
function measuredTrait(providerId, model) {
  const t = state.config?.modelTraits?.[providerId + '|' + model]
  return t?.verdict || ''
}

function isThinkingName(id, providerId) {
  const m = String(id || '')
  if (!m) return false
  const measured = providerId ? measuredTrait(providerId, m) : ''
  if (measured === 'thinking') return true
  if (measured === 'direct') return false
  if (NON_THINKING_RE.some((re) => re.test(m))) return false
  return THINKING_RE.some((re) => re.test(m))
}

/** 实测证据，用来当 chip 的悬浮说明（告诉用户凭什么这么判）。 */
function thinkingEvidence(providerId, model) {
  return state.config?.modelTraits?.[providerId + '|' + model]?.evidence || ''
}

/* 旧的 thinkingOffSupported 已删：思考强度改成按档位选，
 * 「这家认不认」的真相统一在 core/reasoning.js 的 SUPPORT 里，
 * 由主进程的 llm:reasoningEfforts 吐给两个渲染进程。 */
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
 *   ① 实测 state.reasoningMeta.measured[`通道|模型`]
 *      本机打请求试出来的（core/effort-probe.js 写进 config.modelTraits）。
 *   ② 目录 state.reasoningMeta.catalog[模型]
 *      随包发的模型目录（抄自 DSH 的 pi-ai catalog）。**装了就有**，
 *      不用联网、不用花额度 —— DSH 里每个模型都能选，靠的就是这一层。
 *   ③ 通道出厂表 state.reasoningMeta.support[providerId]
 *   ④ 只有 default
 *
 * 为什么要按模型而不是按通道：同一家底下 GLM-5.3 只认 low/high/max，
 * GLM-5.2 认 none/high/max —— 通道级一张表永远说不准。
 *
 * 当前值不在支持范围里时回落 default，但不写盘 —— 切个供应商就悄悄改配置
 * 是最不该有的副作用。
 */
function paintEffortSelect(sel, providerId, current, model) {
  const box = $(sel)
  if (!box) return
  const meta = state.reasoningMeta
  const all = meta?.efforts || [{ id: 'default', label: '默认（跟随模型）' }]
  const key = providerId && model ? `${providerId}|${model}` : ''
  const measured = key ? meta?.measured?.[key] : null
  const cat = model ? (meta?.catalog?.[model] || meta?.catalog?.[normModelForCatalog(model)]) : null
  const allow = measured || cat || meta?.support?.[providerId] || ['default']
  const list = all.filter((e) => allow.includes(e.id))
  box.innerHTML = ''
  for (const e of list) {
    // 实测过的标「实测」；目录来的不标（那是出厂知识，不是这台机器验过的）
    const label = measured ? `${e.label} · 实测` : e.label
    const o = el('option', null, label)
    o.value = e.id
    box.appendChild(o)
  }
  const want = String(current || 'default')
  box.value = list.some((e) => e.id === want) ? want : 'default'
  // 只有一档时置灰：点了也没得选，留着更像坏掉的控件
  box.disabled = list.length <= 1
  // 按钮的提示语跟着状态走：测过就说测过，没测过就提示能测
  const btn = $(sel === '#cfg-llm-effort' ? '#btn-probe-llm-effort' : '#btn-probe-edit-effort')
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

/**
 * 这个通道当前是不是关着思考（界面按它决定后缀写「开启」还是「关闭」）。
 *
 * 先看新的档位：选了 low/medium/high/max 就是明确「要它想」，不能因为老开关
 * 还留着 true 就标成「思考关闭」—— 那正是升级后最容易看错的一处。
 */
function thinkingOffFor(providerId) {
  const p = state.config?.llm?.providers?.[providerId]
  const e = String(p?.reasoningEffort || '')
  if (e === 'none') return true
  if (e) return false
  return Boolean(p?.thinkingOff)
}

/**
 * 模型名后面的状态后缀。
 *
 * 实测过的模型（modelTraits 有该 通道|模型 记录）优先按实测结果标：
 *   '(思考关闭)'  能关思考 / 本身就不思考（direct）
 *   '(思考开启)'  思考型且关不掉（canDisable === false）
 * 没实测过的仍按名字推断：非思考型不标、思考型按通道开关标开启/关闭。
 * 关掉的分支要先判 —— 否则关了思考还挂「开启」，用户会以为开关没生效。
 */
function thinkingMark(model, providerId) {
  const t = providerId ? state.config?.modelTraits?.[providerId + '|' + model] : null
  if (t?.verdict === 'thinking') {
    if (t.canDisable === false) return '(思考开启)'
    return thinkingOffFor(providerId) ? '(思考关闭)' : '(思考开启)'
  }
  if (t?.verdict === 'direct') return ''
  if (!isThinkingName(model, providerId)) return ''
  return thinkingOffFor(providerId) ? '(思考关闭)' : '(思考开启)'
}

function renderModelList(kind, providerId, currentModel, fetched) {
  const box = $('#' + kind + '-model-list')
  if (!box) return
  box.innerHTML = ''
  // 以服务商实时清单为准（探不到才用内置），已下线的模型自然就不出现了
  const list = mergeModelSources(kind, providerId, currentModel)
  if (!list.length) {
    box.appendChild(el('span', 'hint', '这家没有可选模型清单，直接在上面「模型」里填'))
    return
  }
  // 被自动换掉的模型要说一声：用户得知道不是自己看错了
  const note = (state.config?.modelLiveNotes || {})[kind + ':' + providerId]
  if (note?.from && note?.to) {
    box.appendChild(el('span', 'hint warn-hint',
      `「${note.from}」服务商已经下线了，已自动换成「${note.to}」`))
  }

  // 「实测思考」：挨个真发一次请求，看 API 有没有回推理字段。
  // 比按名字猜准得多（名字猜错过两次），代价是慢 —— 思考型每个要几十秒。
  if (kind === 'llm') {
    const btn = el('button', 'model-chip', '实测思考')
    btn.title = '挨个真发一次请求，读 API 回的推理字段。准，但慢：思考型模型每个要几十秒。'
    btn.onclick = () => runProbeTraits(providerId)
    box.appendChild(btn)
  }
}

/**
 * 把一个通道的所有模型挨个实测「会不会思考」，结果写进 config.modelTraits，
 * 回来重渲染，chip 上的 (思考) 就从「按名字猜」变成「实测」。
 */
async function runProbeTraits(providerId) {
  if (state.busy) return
  const p = state.config?.llm?.providers?.[providerId] ?? {}
  const n = (p.models || []).length
  const ok = await askConfirm({
    title: '实测「会不会思考」',
    desc: `会挨个真发一次请求测「${p.label ?? providerId}」的 ${n} 个模型，读 API 回的推理字段。`
      + `\n思考型模型每个要几十秒，全部跑完可能要几分钟。期间别关窗口。`,
    okText: '开始测',
  })
  if (!ok) return
  const r = await withProgress('probe', '实测思考', `正在测 ${n} 个模型…`,
    () => api.probeProvider(providerId))
  if (!r.ok) return toast(r.error, 'error')
  state.config = (await api.getConfig()).data
  const rows = Array.isArray(r.data) ? r.data : []
  const think = rows.filter((x) => x.verdict === 'thinking').length
  renderSettings()
  toast(`测完 ${rows.length} 个：${think} 个会思考`)
}

/** 豆包 Seedance 这类「模型在但账号没开通」的，标一下。 */
function offlineTagFor(id) {
  return /doubao-seedance/i.test(id) ? '未开通' : ''
}

/** 拉一次实时清单，存进 state，再重渲染。 */
async function refreshModelList(kind, providerId) {
  const key = kind + ':' + providerId
  const r = await api.fetchModels(kind, providerId)
  state.modelFetch = state.modelFetch || {}
  if (r.ok && r.data?.ok) {
    const ids = r.data.models || []
    // 带时间戳存：手刷结果只在一分钟内算数（见 manualModelsFor）
    state.modelFetch[key] = { ids, at: Date.now() }
    // 主进程那边已经把这份结果落到 config.modelLive 了，这里同步一份，
    // 免得 renderModelList 又退回内置清单。
    state.modelLive = state.modelLive || {}
    state.modelLive[key] = { ids, meta: r.data.meta || {}, at: Date.now(), ok: true }
    state.config = (await api.getConfig()).data
    // 带上免费标记（OpenRouter 才有），界面用它给模型打 FREE 标签
    state.modelMeta = state.modelMeta || {}
    state.modelMeta[key] = r.data.meta || {}
    const free = r.data.freeCount || 0
    toast(`已刷新 ${providerId} 的模型清单（${ids.length} 个${free ? `，其中 ${free} 个免费` : ''}）`)
    // 本地通道刷新完顺手更新能力表 —— 刚下的新模型立刻就能看到「能干什么」
    if (providerId === 'comfyui') {
      const lt = await api.localModelTraits(ids).catch(() => null)
      if (lt?.ok && Array.isArray(lt.data)) {
        state.localTraits = {}
        for (const t of lt.data) state.localTraits[t.file] = t
        // 认不出架构的文件值得单独说一声：选中它会直接报错
        const unknown = lt.data.filter((t) => !t.usable)
        if (unknown.length) {
          toast(
            `有 ${unknown.length} 个模型认不出架构（${unknown.map((t) => t.file).slice(0, 2).join('、')}${unknown.length > 2 ? '…' : ''}），选中会报错`,
            'warn',
          )
        }
      }
    }
  } else {
    const why = r.ok ? r.data?.reason : r.error
    toast('刷新失败：' + (why || '未知原因') + '，继续用内置清单', 'warn')
  }
  renderSettings()
}

/**
 * 刷新 ComfyUI 真实状态。
 *
 * 本地服务的状态不是「配了什么」而是「现在跑没跑」，所以每次进设置页、
 * 每次启停/测完都真探一次；探到之后重画下拉和状态点，别让假绿点骗人。
 */
let comfyProbeAt = 0
async function refreshComfyStatus(force = false) {
  // 设置页会频繁重画，探一次缓 4 秒，别把本地服务当靶子打
  if (!force && Date.now() - comfyProbeAt < 4000) return null
  comfyProbeAt = Date.now()
  const r = await api.comfyStatus()
  if (!r.ok) return null
  const st = r.data
  if (st.launchPath !== undefined && state.config?.image?.providers?.comfyui) {
    state.config.image.providers.comfyui.launchPath = st.launchPath
  }
  const prov = state.config?.image?.providers?.comfyui
  if (prov) {
    prov.offline = !st.online
    prov.ready = st.online
  }
  const hint = $('#comfy-status')
  if (hint) {
    hint.textContent = st.online
      ? `ComfyUI ${st.version || ''} 在线 · ${st.baseUrl}`
      : '没在运行 —— 点「启动 ComfyUI」，会弹一个命令行窗口，等 20-40 秒'
  }
  // 视频页有同一组按钮，状态一起更新，别让两个页面说不同的状态
  const vHint = $('#video-comfy-status')
  if (vHint) {
    vHint.textContent = st.online
      ? `ComfyUI ${st.version || ''} 在线——视频通道可以跑了`
      : '没在运行——本地视频通道要靠它，点左边「启动 ComfyUI」'
  }
  // 重画生图那排下拉和状态点（不只 comfyui，别的通道也靠这排点看状态）
  if (state.config?.image?.providers) {
    providerSelect('#cfg-image-provider', '#image-provider-dots', state.config.image.providers, state.config.image.active, async (id) => {
      await patchCfg({ image: { active: id } }, '生图通道')
      renderSettings()
    })
  }
  return st
}

/**
 * 刷新 Ollama 真实状态。和 ComfyUI 同一个道理：本地服务的状态是「现在跑没跑」，
 * 不是「配了什么」，每次进设置页 / 启停后都真探一次。
 */
let ollamaProbeAt = 0
async function refreshOllamaStatus(force = false) {
  if (!force && Date.now() - ollamaProbeAt < 4000) return null
  ollamaProbeAt = Date.now()
  const r = await api.ollamaStatus()
  if (!r.ok) return null
  const st = r.data
  const hint = $('#ollama-status')
  if (hint) {
    hint.textContent = st.online
      ? `Ollama 在线 · ${st.models.length} 个模型${st.models.length ? `（${st.models.slice(0, 3).join('、')}${st.models.length > 3 ? '…' : ''}）` : ''}`
      : '没在运行 —— 点「启动 Ollama」，约 3-10 秒'
  }
  if (state.config?.llm?.providers?.ollama) {
    state.config.llm.providers.ollama.offline = !st.online
    state.config.llm.providers.ollama.ready = st.online
  }
  return st
}

/**
 * 总览面板：按「模型能干什么」分四类，一眼看出每条链路上有哪些供应商；
 * 再加一份各家免费额度，回答「哪儿还能白嫖」。
 */
async function renderOverview() {
  const grid = $('#caps-grid')
  if (!grid) return

  // ---- 能力分类
  const r = await api.capsGroup()
  if (r.ok && r.data) {
    grid.innerHTML = ''
    const ORDER = [['text', '文本'], ['image', '生图'], ['video', '视频'], ['tts', '语音'], ['edit', '剪辑']]
    const sums = []
    for (const [cap, label] of ORDER) {
      const arr = r.data[cap] || []
      sums.push(`${label} ${arr.length}`)
      const card = el('div', 'cap-card')
      const head = el('div', 'cap-card-head')
      head.appendChild(el('span', 'cap-card-title', label))
      head.appendChild(el('span', 'cap-card-count', `${arr.length} 家`))
      card.appendChild(head)

      const chips = el('div', 'cap-chips')
      // 总览里也要按同一套顺序（本机在前，其余拼音 A→Z），
      // 否则它和后面对话框里的顺序不一致，找同一个人要换两套记忆。
      const sortedArr = sortLabelsBy(arr, (x) => x.label)
      for (const x of sortedArr) {
        // 本地通道标 offline（服务没跑），配好 key 的标 ok，当前选中的高亮
        const cls = 'cap-chip' + (x.active ? ' active' : '') + (x.ready && !x.offline ? ' ok' : '')
        const chip = el('button', cls, x.label)
        chip.title = `${x.label}${x.model ? ' · ' + x.model : ''}${x.active ? '（当前选中）' : ''}`
        // 点一下直接跳到对应通道，省得在一堆下拉里翻
        chip.onclick = async () => {
          const key = cap === 'text' ? 'llm' : cap
          await patchCfg({ [key]: { active: x.providerId } }, `${label}通道`)
          renderSettings()
          toast(`已切到 ${x.label}`)
        }
        chips.appendChild(chip)
      }
      card.appendChild(chips)
      grid.appendChild(card)
    }
    // 折叠头右边那行摘要：收起时也能一眼看到规模
    const sum = $('#fold-sum-overview')
    if (sum) sum.textContent = sums.join(' · ')
  }

}

/**
 * 账号型免费渠道：复用本机已登录的账号（四家都在本软件里登录）。
 * 「能聊天」和「只能查额度」是两件事，界面上必须分开说，
 * 否则用户会以为 TRAE 也能直接拿来写剧本。
 */
let acctLoading = false
/** 哪几家能在本软件里直接登录加号（每行一个「+ 添加账号」） */
const ACCOUNT_CAN_ADD = new Set(['loomy', 'raccoon', 'trae', 'minimax'])

/** 已实现的登录流程；没登记的先走说明弹窗，接一家就登记一家 */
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

async function renderAccountChannels() {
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
    // 读登录态本身失败（比如 python 缺 PyYAML）时，先把原因摆出来 ——
    // 否则下面每行都写「还没登录」，用户会去反复登录一个根本没坏的东西。
    const credErr = (r.data || [])[0]?.error || ''
    if (credErr) {
      const warn = el('div', 'quota-row')
      warn.appendChild(el('span', 'quota-value bad', `读不到登录态：${credErr}`))
      list.appendChild(warn)
    }
    for (const c of (r.data || [])) {
      const row = el('div', 'quota-row')

      // 名字 + 账号数
      const name = el('span', 'quota-name', c.label)
      name.title = c.note || ''
      row.appendChild(name)

      // 能力标签
      const tag = el('span', 'quota-tier' + (c.canChat ? ' a' : ''), c.canChat ? '能聊天' : (c.canQuota ? '只能查额度' : '不可用'))
      row.appendChild(tag)

      // 值
      let val
      if (!c.accountCount && !c.supported) {
        // Qoder 这种没登录也做不到的，直接说原因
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

      // 多账号：把每个号的状态列成小行，冷却中的给个「恢复」按钮
      if (c.accounts?.length > 1) {
        const sub = el('div', 'acct-subs')
        // 余额和手选状态异步补进来：这两样都要现查，不能拖慢整个列表的渲染。
        // 2026-11-12：这里原来只有「可用 / 冷却」，用户看不出"到底是谁没额度"，
        // 也就没法理解为什么任务总在某一个号上失败。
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
          const dot = el('span', 'acct-dot' + (a.cooling ? ' cool' : ' ok'), a.cooling ? '●' : '●')
          line.appendChild(dot)
          line.appendChild(el('span', 'acct-nick', a.nickname))

          // 余额占位（异步填）+ 「就用这个」按钮：用户能把生成固定到某个号，
          // 比如某号额度是活动送的、想留给特定用途。
          const bal = el('span', 'acct-bal', '…')
          line.appendChild(bal)
          const pinBtn = el('button', 'acc-pin', '就用这个')
          pinBtn.title = '生成时固定用这个账号（它冷却时会自动让位给别的号）'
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
            fix.title = a.cooling.reason || ''
            fix.onclick = async () => {
              const rr = await api.accountClearCooldown(a.ref)
              if (rr.ok) { toast(`${a.nickname} 已恢复`); renderAccountChannels() }
            }
            line.appendChild(fix)
          } else {
            line.appendChild(el('span', 'acct-ok', '可用'))
          }
          // 删除这个账号（只动本机登录态，不注销对方账号）
          const del = el('button', 'acct-fix', '删除')
          del.onclick = async () => {
            const yes = await askConfirm({
              title: `删掉「${a.nickname}」？`,
              desc: '只是从本软件的登录态里移除，不会注销对方的账号。删了想再用需要重新登录。',
              okText: '删除',
              danger: true,
            })
            if (!yes) return
            const rr = await api.accountDeleteCredential(a.ref)
            if (!rr.ok) return toast(rr.error, 'error')
            toast('已删除')
            renderAccountChannels()
          }
          line.appendChild(del)
          sub.appendChild(line)
        }
        row.appendChild(sub)
      }

      // 账号昵称（悬停看）
      if (c.accounts?.length) {
        row.title = c.accounts.map((a) => a.nickname).join(' / ')
      }
      // 每家一个「+ 添加账号」：能登录的直接走流程，还没接的给说明
      if (ACCOUNT_CAN_ADD.has(c.id)) {
        const acts = el('div', 'acct-acts')
        const add = el('button', 'acct-fix', '+ 添加账号')
        add.onclick = () => addAccountFor(c.id, c.label)
        acts.appendChild(add)
        row.appendChild(acts)
      }
      list.appendChild(row)
    }
    if (hint) hint.textContent = `${(r.data || []).length} 家 · 读的是本机登录态`
    // 摘要里顺手报「能聊天」的家数 —— 收起时这才是真正关心的那个数
    const chatty = (r.data || []).filter((c) => c.canChat && c.accountCount).length
    const sum = $('#fold-sum-acct')
    if (sum) sum.textContent = `${(r.data || []).length} 家 · ${chatty} 家能聊天`
    // WorkBuddy 两版并进同一块（用户 2026-11-21 要求），排在五家后面而不是另起一格
    await renderWorkBuddy({ append: true })
    // 豆包桌面版多账号（用户 2026-11-22 要求）：每个账号独立登录态，额度用完自动换号
    await renderDoubaoAccounts({ append: true })
    // 可灵 Kling 多账号（用户 2026-11-24 要求）：每号每天 1 次免费，用掉自动换下一个号
    await renderKlingAccounts({ append: true })
    // 即梦 Dreamina 多账号（用户 2026-11-24 要求）：每号每天 1 次免费，用掉自动换下一个号
    await renderDreaminaAccounts({ append: true })
  } catch (e) {
    if (hint) hint.textContent = `失败：${friendly(e)}`
  } finally {
    acctLoading = false
    if (btn) btn.disabled = false
  }
}

/* ------------------------------------------------------------------ WorkBuddy */

/** WorkBuddy 两版：账号 + 额度。自己一套 UI，因为它的账号能在这里登录、增删。 */
let wbLoading = false
const WB_REGION_LABEL = { cn: '国内版', global: '国际版' }

/**
 * 五家老渠道（Loomy / Raccoon / TRAE / MiniMax）的登录是在 Our Free Model 里做的，
 * 本软件拿不到它们的登录协议，所以这里只能如实说明 + 给出入口，不假装能一键登录。
 */
function explainAddAccount(label = '') {
  const box = el('div', 'modal show')
  const inner = el('div', 'modal-box ask-box')
  inner.appendChild(el('h4', 'form-h', label ? `添加 ${label} 账号` : '添加账号'))
  inner.appendChild(el('p', 'muted', 'Loomy / Raccoon / TRAE / MiniMax 这四家都能在本软件里直接登录（在账号列表里点「添加账号」）。'))
  inner.appendChild(el('p', 'muted', '这家暂时没有登记登录流程；能在这里登录的是 Loomy / Raccoon / TRAE / MiniMax / WorkBuddy。'))
  inner.appendChild(el('p', 'muted', 'WorkBuddy 两版不一样——它们直接在下面这块里点「添加账号」登录，不用进 DSH。'))
  const acts = el('div', 'row')
    const ok = el('button', 'btn ghost', '知道了')
  ok.onclick = () => box.remove()
  acts.appendChild(ok)
  inner.appendChild(acts)
  box.appendChild(inner)
  document.body.appendChild(box)
}

/* ================= 账号型渠道：批量删除 + 位置保持刷新（2026-11-25 用户三条反馈）=================
 * ① 「其他几个供应商没有做批量删除啊」——豆包、可灵、即梦三家共用下面这套；
 * ② 「批量删除图标太丑了吧，改成和选择卡片那样的」——勾选项从一颗光秃秃的 12px 方框
 *    改成 ref-pick-opt 那种「label 包住 checkbox + 胶囊字」，整块可点、选中态有描边高亮；
 * ③ 「这三个供应商为什么总是互相换位置」——根因是各家的 renderXxxAccountsRefresh() 都是
 *    「删掉自己那行 → append 到列表末尾」，于是每增删一个号，这一家就被挤到最后去。
 *    现在统一走 swapAcctBlock()：先记下原位的下一个兄弟，重画完再 insertBefore 挪回去。 */

/** 删掉某个供应商的整块（quota-row + 紧随的 acct-subs，含里面的工具条），并返回原位锚点。 */
function removeAcctBlock(nameFragment) {
  const list = $('#acct-list')
  if (!list) return { list: null, pos: null, had: false }
  let row = null
  for (const r of list.querySelectorAll(':scope > .quota-row')) {
    const n = r.querySelector('.quota-name')
    if (n && n.textContent.includes(nameFragment)) { row = r; break }
  }
  if (!row) return { list, pos: null, had: false }
  const sub = row.nextElementSibling
  const end = (sub && sub.classList.contains('acct-subs')) ? sub : row
  const pos = end.nextElementSibling
  end.remove()
  row.remove()
  return { list, pos, had: true }
}

/** 位置保持刷新：删块 → 重画（renderXxxAccounts 会把新块 append 到末尾）→ 挪回原来的位置。 */
async function swapAcctBlock(nameFragment, redraw) {
  const { list, pos, had } = removeAcctBlock(nameFragment)
  await redraw()
  if (!list || !pos || !had) return
  let row = null
  for (const r of list.querySelectorAll(':scope > .quota-row')) {
    const n = r.querySelector('.quota-name')
    if (n && n.textContent.includes(nameFragment)) { row = r; break }
  }
  if (!row) return
  const sub = row.nextElementSibling
  const nodes = (sub && sub.classList.contains('acct-subs')) ? [row, sub] : [row]
  for (const n of nodes) list.insertBefore(n, pos)
}

/** 卡片式勾选框：label 包住 checkbox + 胶囊字，整块可点（选中态的描边高亮在 CSS 里）。 */
/** 把一个 label.acct-pick 的勾选态对齐到 picks，并顺手刷工具条计数。 */
function syncPickLabel(lab, picks, sync) {
  if (!lab) return
  const cb = lab.querySelector('input[type=checkbox]')
  if (!cb) return
  cb.checked = picks.has(lab.dataset.pickKey)
  sync()
}

function acctPickLabel(key, picks, text, sync) {
  const lab = el('label', 'acct-pick')
  lab.dataset.pickKey = key
  const cb = document.createElement('input')
  cb.type = 'checkbox'
  cb.checked = picks.has(key)
  cb.onchange = () => {
    if (cb.checked) picks.add(key)
    else picks.delete(key)
    if (sync) sync()
  }
  lab.appendChild(cb)
  lab.appendChild(el('span', 'acct-pickcard', text))
  return lab
}

/** 批量删除工具条：全选 / 全不选 / 已选 N 个 / 删除所选。
 *  sync 由返回对象给出，每行的勾选框 onchange 时调它更新计数。 */
function acctPickbar(picks, keys, onBatch) {
  const bar = el('div', 'acct-pickbar')
  const cnt = el('span', 'acct-pickcnt', '未选择')
  const sync = () => {
    const n = keys.filter((k) => picks.has(k)).length
    cnt.textContent = n ? `已选 ${n} 个` : '未选择'
    return n
  }
  const all = el('button', 'acct-fix', '全选')
  // 全选/全不选只改集合不够：DOM 里那些勾选框是照 picks 初值渲染出来的，
  // 不同步就会出现「计数说已选 3 个，但每行框都没打勾」。
  const repaint = () => {
    const scope = bar.closest('.acct-subs') || document
    for (const lab of scope.querySelectorAll('label.acct-pick')) {
      const cb = lab.querySelector('input[type=checkbox]')
      if (cb) cb.checked = picks.has(lab.dataset.pickKey)
    }
    sync()
  }
  all.onclick = () => { keys.forEach((k) => picks.add(k)); repaint() }
  const none = el('button', 'acct-fix', '全不选')
  none.onclick = () => { keys.forEach((k) => picks.delete(k)); repaint() }
  bar.appendChild(el('span', 'acct-pickbar-lab', '批量删除'))
  bar.appendChild(all)
  bar.appendChild(none)
  bar.appendChild(cnt)
  const del = el('button', 'acct-fix danger', '删除所选')
  del.onclick = onBatch
  bar.appendChild(del)
  sync()
  return { bar, sync, repaint }
}

/** 三家免费额度共用的「批量删除」：取当前列表 → 过滤勾选 → 汇总确认 → 逐个删。
 *  删除是慢活（停实例 + 删目录），所以逐个来；单个失败不中断，最后汇总说清哪些成了哪些没成。 */
async function batchRemoveAccounts({ picks, load, keyOf, labelOf, remove, refresh, title }) {
  if (!picks.size) { toast('先勾选要删的账号', 'error'); return }
  let view
  try {
    const r = await load()
    if (!r.ok) throw new Error(r.error)
    view = Array.isArray(r.data) ? r.data : (r.data?.accounts || [])
  } catch (e) { toast(friendly(e), 'error'); return }
  const picked = view.filter((a) => picks.has(keyOf(a)))
  if (!picked.length) { toast('勾选的账号已经不在了，刷新看看', 'error'); return }
  const yes = await askConfirm({
    title: `删掉这 ${picked.length} 个${title}账号？`,
    desc: `会逐个关掉它们的实例并删掉独立登录目录：${picked.map(labelOf).join('、')}。账号本身不受影响。`,
    okText: '全部删除',
    danger: true,
  })
  if (!yes) return
  let done = 0
  const bad = []
  for (const a of picked) {
    try {
      const rr = await remove(a)
      if (!rr.ok) throw new Error(rr.error)
      done++
    } catch (e) { bad.push(`${labelOf(a)}：${friendly(e)}`) }
    picks.delete(keyOf(a))
  }
  await refresh()
  if (bad.length) toast(`删除完成 ${done} 个，失败 ${bad.length} 个（${bad[0]}）`, 'error')
  else toast(`已删除 ${done} 个账号`)
}

// 勾选集合放在模块级：重画（refresh）之后要还能记住「刚才勾了谁」。
const doubaoPick = new Set()
const klingPick = new Set()
const dreaminaPick = new Set()

const doubaoBatchDelete = () => batchRemoveAccounts({
  picks: doubaoPick,
  load: () => api.doubaoAccounts(),
  keyOf: (a) => a.id,
  labelOf: (a) => a.label || a.id,
  remove: (a) => api.doubaoRemove(a.id),
  refresh: renderDoubaoAccountsRefresh,
  title: '豆包',
})
const klingBatchDelete = () => batchRemoveAccounts({
  picks: klingPick,
  load: () => api.klingAccounts(),
  keyOf: (a) => a.id,
  labelOf: (a) => a.label || a.id,
  remove: (a) => api.klingRemove(a.id),
  refresh: renderKlingAccountsRefresh,
  title: '可灵',
})
const dreaminaBatchDelete = () => batchRemoveAccounts({
  picks: dreaminaPick,
  load: () => api.dreaminaAccounts(),
  keyOf: (a) => a.address,
  labelOf: (a) => a.note || a.address,
  remove: (a) => api.dreaminaRemove(a.address),
  refresh: renderDreaminaAccountsRefresh,
  title: '即梦',
})

/**
 * 豆包「主窗口」那一行：一个客户端窗口里装了全部账号，换号靠换 sid，不关窗。
 *
 * 用户 2026-11-25 定的规矩（原话）：
 *   「这些账号我都登录在 q1 开出来的客户端里面了，你记得保存好，然后以后没额度了
 *    只需要在同一个客户端里切换账号就可以了」
 *
 * 为什么不能关窗换号：每个账号一个 profile 目录时，一镜连开连关 8 个窗口，
 * cookie 异步落盘来不及，十几个号会一起报废（2026-11-25 实际踩过）。
 */
function doubaoHostBar() {
  const box = el('div', 'acct-host')
  const line = el('div', 'acct-host-line')
  const lab = el('span', 'acct-host-lab', '主窗口')
  const info = el('span', 'acct-host-info', '正在读…')
  line.appendChild(lab)
  line.appendChild(info)

  const swBtn = el('button', 'acct-fix', '换号')
  swBtn.title = '在同一个豆包窗口里切到下一个还有额度的账号（不关窗、不重登）'
  const allBtn = el('button', 'acct-fix', '全部账号')
  allBtn.title = '展开这个窗口里登录的全部账号，点一个就切过去'

  const acts = el('span', 'acct-acts')
  acts.appendChild(swBtn)
  acts.appendChild(allBtn)
  line.appendChild(acts)
  box.appendChild(line)

  const listBox = el('div', 'acct-host-list')
  listBox.style.display = 'none'
  box.appendChild(listBox)

  let snap = null

  const paint = () => {
    if (!snap) return
    if (!snap.ok) {
      info.textContent = snap.error || '没找到主窗口'
      info.className = 'acct-host-info bad'
      return
    }
    const total = snap.accounts.length
    const usable = snap.accounts.filter((a) => a.usable).length
    const cur = snap.accounts.find((a) => a.current)
    const name = cur?.label || (cur ? `…${String(cur.uid).slice(-6)}` : '未知')
    // 当前这个号走哪条通道（对话 / 画布），哪条被判死了也一并写出来 ——
    // 用户 2026-11-25：「有些账号好像不能通过对话生图，只能进工作区的画布模式，
    // 这个也要做到能够自己切换」。所以要能看见它在用哪条。
    const chOf = (a) => {
      if (!a) return ''
      if (a.channel === 'canvas') return '画布'
      if (a.channel === 'chat') return '对话'
      return ''
    }
    const ch = chOf(cur)
    const dead = []
    if (cur?.chatDead) dead.push(`对话不通（${cur.chatDead.slice(0, 30)}）`)
    if (cur?.canvasDead) dead.push(`画布不通（${cur.canvasDead.slice(0, 30)}）`)
    info.textContent = `当前 ${name}${ch ? ` · 走「${ch}」` : ''} · 这个窗口里有 ${total} 个号，${usable} 个还能用`
    info.className = 'acct-host-info' + (usable ? '' : ' bad')
    info.title = `CDP ${snap.port}${dead.length ? '\n' + dead.join('\n') : ''}`
  }

  const paintList = () => {
    listBox.innerHTML = ''
    if (!snap?.ok) return
    for (const a of snap.accounts) {
      const r = el('div', 'acct-host-item' + (a.current ? ' cur' : '') + (a.usable ? '' : ' off'))
      r.appendChild(el('span', 'acct-dot ' + (a.usable ? 'ok' : 'bad'), '●'))
      r.appendChild(el('span', 'acct-nick', a.label || `…${String(a.uid).slice(-6)}`))
      if (a.current) r.appendChild(el('span', 'acct-cool', '当前'))
      if (a.channel === 'canvas') r.appendChild(el('span', 'acct-cool', '画布'))
      else if (a.channel === 'chat') r.appendChild(el('span', 'acct-cool', '对话'))
      if (a.chatDead) r.appendChild(el('span', 'acct-cool', '对话不通'))
      if (a.canvasDead) r.appendChild(el('span', 'acct-cool', '画布不通'))
      // 登录失效 ≠ 额度用完：前者要重新登，后者等冷却。徽标要分开，不然用户以为额度没了。
      if (a.loginDead) {
        const b = el('span', 'acct-cool', '要重新登')
        b.title = a.lastFailReason || '这个号的登录态失效了，在豆包客户端的「更多账号」里重新登一次'
        r.appendChild(b)
      }
      if (a.cooling) r.appendChild(el('span', 'acct-cool', '冷却中'))
      if (a.remaining != null) r.appendChild(el('span', 'acct-ok', `${a.remaining} 额度`))
      if (!a.current) {
        r.onclick = async () => {
          r.style.opacity = '.5'
          try {
            const rr = await api.doubaoHostSwitch(a.uid)
            if (!rr.ok) throw new Error(rr.error)
            const d = rr.data || {}
            if (!d.ok) throw new Error(d.error || '换号失败')
            toast(`已切到 ${a.label || a.uid}`)
            await reload()
          } catch (e) {
            toast(friendly(e), 'error')
          } finally {
            r.style.opacity = ''
          }
        }
      }
      listBox.appendChild(r)
    }
  }

  const reload = async () => {
    try {
      const r = await api.doubaoHost()
      snap = r.ok ? r.data : { ok: false, error: r.error }
    } catch (e) {
      snap = { ok: false, error: friendly(e) }
    }
    paint()
    if (listBox.style.display !== 'none') paintList()
  }

  swBtn.onclick = async () => {
    swBtn.disabled = true
    const old = info.textContent
    info.textContent = '正在换号…'
    try {
      const r = await api.doubaoHostNext([])
      if (!r.ok) throw new Error(r.error)
      const d = r.data || {}
      if (!d.ok) throw new Error(d.error || '换号失败')
      toast(`已切到 ${d.uid}`)
      await reload()
    } catch (e) {
      info.textContent = old
      toast(friendly(e), 'error')
    } finally {
      swBtn.disabled = false
    }
  }

  allBtn.onclick = async () => {
    if (listBox.style.display === 'none') {
      listBox.style.display = ''
      if (!snap) await reload()
      paintList()
    } else {
      listBox.style.display = 'none'
    }
  }

  reload()
  return box
}

async function renderDoubaoAccounts({ append = false } = {}) {
  const list = $('#acct-list')
  if (!list) return
  let accts
  try {
    const r = await api.doubaoAccounts()
    if (!r.ok) throw new Error(r.error)
    accts = Array.isArray(r.data) ? r.data : (r.data?.accounts || [])
  } catch (e) {
    const row = el('div', 'quota-row')
    row.appendChild(el('span', 'quota-name', '豆包桌面版'))
    row.appendChild(el('span', 'quota-value bad', `读不到账号：${friendly(e)}`))
    list.appendChild(row)
    return
  }
  const row = el('div', 'quota-row')
  row.appendChild(el('span', 'quota-name', '豆包桌面版（免费额度）'))
  row.appendChild(el('span', 'quota-tier a', '能生图 · 能视频'))
  const val = el('span', 'quota-value' + (accts.length ? '' : ' bad'),
    accts.length ? `${accts.length} 个账号 · 没额度就在同一个客户端里换号` : '还没添加账号')
  row.appendChild(val)

  const acts = el('span', 'acct-acts')
  const add = el('button', 'acct-fix', '添加账号')
  add.onclick = () => addDoubaoAccount()
  acts.appendChild(add)
  // 批量删除：一个个点太麻烦。勾下面的号，一次删完。
  const batch = el('button', 'acct-fix danger', '批量删除')
  batch.title = '在下面勾选要删的账号，然后一次删完'
  batch.onclick = () => doubaoBatchDelete()
  acts.appendChild(batch)
  row.appendChild(acts)
  list.appendChild(row)

  const sub = el('div', 'acct-subs')
  // 批量删除工具条放在 acct-subs 里面（不放成 row 的兄弟节点），
  // 这样各家 refresh 的「删 row + 删它的下一个兄弟」才一起收干净，
  // 不会留下半条旧工具条跟新渲染的重复。
  const keys = accts.map((a) => a.id)
  const bar = acctPickbar(doubaoPick, keys, doubaoBatchDelete)
  if (accts.length) sub.appendChild(bar.bar)
  // 主窗口（一个客户端窗口装全部账号，换号 = 换 sid，不关窗）
  sub.appendChild(doubaoHostBar())
  if (!accts.length) {
    sub.appendChild(el('div', 'acct-sub', '点「添加账号」会拉起一个独立的豆包窗口，你在里面扫码登录；每个账号各自独立的登录态，互不干扰。'))
  }
  for (const a of accts) {
    const line = el('div', 'acct-sub')
    const cooling = a.cooling && a.cooling.until > Date.now()
    // 卡片式勾选框放在最前面：label 包住 checkbox + 胶囊字，整块可点
    line.appendChild(acctPickLabel(a.id, doubaoPick, a.label || a.id, bar.sync))
    line.appendChild(el('span', 'acct-dot ' + (a.loggedIn ? 'ok' : 'bad'), '●'))
    line.appendChild(el('span', 'acct-nick', a.label || a.id))
    if (a.cdpPort) line.appendChild(el('span', 'acct-cool', `CDP ${a.cdpPort}`))
    if (cooling) line.appendChild(el('span', 'acct-cool', `冷却至 ${new Date(a.cooling.until).toLocaleTimeString()}`))
    const qText = a.quota?.raw
      || (a.quota?.remaining != null ? `${a.quota.remaining} ${a.quota.unit || ''}`.trim() : '')
    const qv = el('span', 'acct-ok', a.loggedIn ? (qText || (a.hasSession ? '已登录 · 已记住' : '已登录')) : '未登录')
    line.appendChild(qv)

    const login = el('button', 'acct-fix', a.loggedIn ? '打开窗口' : '登录')
    login.onclick = async () => {
      login.disabled = true
      qv.textContent = '正在拉起豆包…'
      try {
        const rr = await api.doubaoLogin(a.id)
        if (!rr.ok) throw new Error(rr.error)
        const d = rr.data || {}
        if (d.loggedIn) {
          qv.textContent = d.quota?.raw || '已登录'
          toast('豆包已打开，登录态已记住，下次直接点「打开窗口」即可')
          await renderDoubaoAccountsRefresh()
        } else {
          qv.textContent = '已拉起，去窗口里登录'
          toast('豆包窗口已打开，去里面扫码登录（登录后会自动记住，不用重复扫）')
          // 扫码要时间：每 4 秒探一次，探到已登录就自动把会话存下来并刷新这一行
          let tries = 0
          const timer = setInterval(async () => {
            tries++
            try {
              const q = await api.doubaoQuota(a.id)
              if (q.ok && q.data?.loggedIn) {
                clearInterval(timer)
                toast('这个豆包账号已登录，登录态已记住')
                await renderDoubaoAccountsRefresh()
                return
              }
            } catch { /* 继续等 */ }
            if (tries >= 45) clearInterval(timer) // 最多等 3 分钟
          }, 4000)
        }
      } catch (e) {
        qv.textContent = `失败：${friendly(e)}`
      } finally {
        login.disabled = false
      }
    }
    line.appendChild(login)

    const refresh = el('button', 'acct-fix', '刷新')
    refresh.onclick = async () => {
      refresh.disabled = true
      try {
        const q = await api.doubaoQuota(a.id)
        if (!q.ok) throw new Error(q.error)
        await renderDoubaoAccountsRefresh()
      } catch (e) {
        toast(friendly(e), 'error')
      } finally {
        refresh.disabled = false
      }
    }
    line.appendChild(refresh)

    const stop = el('button', 'acct-fix', '关掉')
    stop.onclick = async () => {
      stop.disabled = true
      try {
        const rr = await api.doubaoStop(a.id)
        if (!rr.ok) throw new Error(rr.error)
        toast('已关掉这个豆包实例')
        await renderDoubaoAccountsRefresh()
      } catch (e) {
        toast(friendly(e), 'error')
      } finally {
        stop.disabled = false
      }
    }
    line.appendChild(stop)

    const del = el('button', 'acct-fix', '删除')
    del.onclick = async () => {
      const yes = await askConfirm({
        title: `删掉「${a.label || a.id}」？`,
        desc: '会关掉它的豆包实例并删掉这个账号的独立登录目录。豆包账号本身不受影响。',
        okText: '删除',
        danger: true,
      })
      if (!yes) return
      try {
        const rr = await api.doubaoRemove(a.id)
        if (!rr.ok) throw new Error(rr.error)
        toast('已删除')
        await renderDoubaoAccountsRefresh()
      } catch (e) {
        toast(friendly(e), 'error')
      }
    }
    line.appendChild(del)
    sub.appendChild(line)
  }
  list.appendChild(sub)
  if (append) {
    const box = document.querySelector('#fold-sum-acct')
    if (box) {
      const rows = [...document.querySelectorAll('#acct-list > .quota-row')]
      // 豆包这一行只出图/出视频，不算「能聊天」
      const chatty = rows.filter((r) => {
        const n = r.querySelector('.quota-name')
        return !(n && n.textContent.includes('豆包桌面版'))
      }).length
      box.textContent = `${rows.length} 家 · ${chatty} 家能聊天`
    }
  }
}

/** 重新渲染豆包这一块（增删之后用，只刷它自己）。
 *  走 swapAcctBlock：重画完把整块挪回原来的位置，不会挤到别人后面去。 */
async function renderDoubaoAccountsRefresh() {
  await swapAcctBlock('豆包桌面版', () => renderDoubaoAccounts({ append: true }))
}

/** 添加一个豆包账号：默认给一个新的独立目录 + 空闲 CDP 端口。 */
async function addDoubaoAccount() {
  const name = await askText({
    title: '添加豆包账号',
    desc: '给这个账号起个名字（比如「小号1」「公司号」）。建好后点「登录」拉起独立窗口扫码。',
    placeholder: '豆包账号 1',
  })
  if (name === null) return
  try {
    const r = await api.doubaoAdd({ label: String(name || '').trim() || undefined })
    if (!r.ok) throw new Error(r.error)
    toast('已创建，去点「登录」扫码')
    await renderDoubaoAccountsRefresh()
  } catch (e) {
    toast(friendly(e), 'error')
  }
}


async function renderKlingAccounts({ append = false } = {}) {
  const list = $('#acct-list')
  if (!list) return
  let view
  try {
    const r = await api.klingAccounts()
    if (!r.ok) throw new Error(r.error)
    view = r.data || {}
  } catch (e) {
    const row = el('div', 'quota-row')
    row.appendChild(el('span', 'quota-name', '可灵 Kling'))
    row.appendChild(el('span', 'quota-value bad', `读不到账号：${friendly(e)}`))
    list.appendChild(row)
    return
  }
  const accts = Array.isArray(view.accounts) ? view.accounts : []

  const row = el('div', 'quota-row')
  row.appendChild(el('span', 'quota-name', '可灵 Kling（免费额度）'))
  row.appendChild(el('span', 'quota-tier a', '能生图 · 能视频'))
  const val = el('span', 'quota-value' + (accts.length ? '' : ' bad'),
    accts.length
      ? `${accts.length} 个账号 · 今天还能用 ${view.usableToday ?? 0} 个 · 用掉自动换号`
      : (view.cli ? '还没添加账号' : '没装可灵 CLI'))
  row.appendChild(val)

  const acts = el('span', 'acct-acts')
  const add = el('button', 'acct-fix', '添加账号')
  add.onclick = () => addKlingAccount()
  acts.appendChild(add)
  // 批量删除：和豆包同一套（勾卡片 → 一次删完）
  if (accts.length) {
    const batch = el('button', 'acct-fix danger', '批量删除')
    batch.title = '在下面勾选要删的账号，然后一次删完'
    batch.onclick = () => klingBatchDelete()
    acts.appendChild(batch)
  }
  if (!accts.length && view.cli) {
    const imp = el('button', 'acct-fix', '导入本机已登录')
    imp.onclick = async () => {
      imp.disabled = true
      try {
        const rr = await api.klingImport({})
        if (!rr.ok) throw new Error(rr.error)
        toast('已导入本机可灵登录态')
        await renderKlingAccountsRefresh()
      } catch (e) {
        toast(friendly(e), 'error')
      } finally {
        imp.disabled = false
      }
    }
    acts.appendChild(imp)
  }
  row.appendChild(acts)
  list.appendChild(row)

  const sub = el('div', 'acct-subs')
  const keys = accts.map((a) => a.id)
  const bar = acctPickbar(klingPick, keys, klingBatchDelete)
  if (accts.length) sub.appendChild(bar.bar)
  if (!accts.length) {
    sub.appendChild(el('div', 'acct-sub',
      view.cli
        ? '点「添加账号」建一个号，再点「登录」拉起浏览器授权。每个可灵号每天 1 次免费生成，用掉就自动换下一个号。'
        : '还没装可灵 CLI：npm.cmd i -g @klingai/plugin-global@latest --registry=https://registry.npmjs.org --allow-scripts=@klingai/plugin-global'))
  }
  for (const a of accts) {
    const line = el('div', 'acct-sub')
    line.appendChild(acctPickLabel(a.id, klingPick, a.label || a.id, bar.sync))
    line.appendChild(el('span', 'acct-dot ' + (a.loggedIn ? 'ok' : 'bad'), '●'))
    line.appendChild(el('span', 'acct-nick', a.label || a.id))
    if (a.userId) line.appendChild(el('span', 'acct-cool', `ID ${a.userId}`))
    const state = !a.loggedIn
      ? '未登录'
      : a.usedToday
        ? `今天已用 ${a.usedCount} 次 · 换下一个号`
        : '今天还没用'
    const qv = el('span', 'acct-ok', state)
    line.appendChild(qv)
    if (a.credits != null) line.appendChild(el('span', 'acct-cool', `积分 ${a.credits}`))
    if (a.lastError) line.appendChild(el('span', 'acct-cool', String(a.lastError).slice(0, 60)))

    const login = el('button', 'acct-fix', a.loggedIn ? '重新授权' : '登录')
    login.onclick = async () => {
      login.disabled = true
      qv.textContent = '正在拉起浏览器授权…'
      try {
        const rr = await api.klingLogin(a.id)
        if (!rr.ok) throw new Error(rr.error)
        const first = rr.data?.url || ''
        if (first) api.openExternal(first)
        // 授权 5 分钟内有效：每 3 秒探一次「登录态 + 授权链接」
        let tries = 0
        const timer = setInterval(async () => {
          tries++
          try {
            const u = await api.klingLoginUrl(a.id)
            const url = u.ok && u.data?.url
            if (url && !first && tries === 2) api.openExternal(url)
            const q = await api.klingRefresh(a.id)
            if (q.ok && q.data?.loggedIn) {
              clearInterval(timer)
              toast('可灵账号已登录，登录态已记住')
              await renderKlingAccountsRefresh()
              return
            }
          } catch { /* 继续等 */ }
          if (tries >= 100) { clearInterval(timer); qv.textContent = '授权超时，再点一次「登录」' }
        }, 3000)
      } catch (e) {
        qv.textContent = `失败：${friendly(e)}`
      } finally {
        login.disabled = false
      }
    }
    line.appendChild(login)

    const refresh = el('button', 'acct-fix', '刷新')
    refresh.onclick = async () => {
      refresh.disabled = true
      try {
        const q = await api.klingRefresh(a.id)
        if (!q.ok) throw new Error(q.error)
        await renderKlingAccountsRefresh()
      } catch (e) {
        toast(friendly(e), 'error')
      } finally {
        refresh.disabled = false
      }
    }
    line.appendChild(refresh)

    const relogin = el('button', 'acct-fix', '登出')
    relogin.onclick = async () => {
      relogin.disabled = true
      try {
        const rr = await api.klingLogout(a.id)
        if (!rr.ok) throw new Error(rr.error)
        toast('已登出这个可灵号')
        await renderKlingAccountsRefresh()
      } catch (e) {
        toast(friendly(e), 'error')
      } finally {
        relogin.disabled = false
      }
    }
    line.appendChild(relogin)

    const del = el('button', 'acct-fix', '删除')
    del.onclick = async () => {
      const yes = await askConfirm({
        title: `删掉「${a.label || a.id}」？`,
        desc: '只删掉这个号在本机的登录目录，可灵账号本身不受影响。',
        okText: '删除',
        danger: true,
      })
      if (!yes) return
      try {
        const rr = await api.klingRemove(a.id)
        if (!rr.ok) throw new Error(rr.error)
        toast('已删除')
        await renderKlingAccountsRefresh()
      } catch (e) {
        toast(friendly(e), 'error')
      }
    }
    line.appendChild(del)
    sub.appendChild(line)
  }
  list.appendChild(sub)
  if (append) {
    const box = document.querySelector('#fold-sum-acct')
    if (box) {
      const rows = [...document.querySelectorAll('#acct-list > .quota-row')]
      const chatty = rows.filter((r) => {
        const n = r.querySelector('.quota-name')
        return !(n && (n.textContent.includes('豆包桌面版') || n.textContent.includes('可灵')))
      }).length
      box.textContent = `${rows.length} 家 · ${chatty} 家能聊天`
    }
  }
}

/** 重新渲染可灵这一块。走 swapAcctBlock：位置保持，不挤到别人后面。 */
async function renderKlingAccountsRefresh() {
  await swapAcctBlock('可灵', () => renderKlingAccounts({ append: true }))
}

async function addKlingAccount() {
  const name = await askText({
    title: '添加可灵账号',
    desc: '给这个号起个名字（比如「可灵1」「可灵2」）。建好后点「登录」拉起浏览器授权。',
    placeholder: '可灵账号 1',
  })
  if (name === null) return
  try {
    const r = await api.klingAdd({ label: String(name || '').trim() || undefined })
    if (!r.ok) throw new Error(r.error)
    toast('已创建，点「登录」去授权')
    await renderKlingAccountsRefresh()
  } catch (e) {
    toast(friendly(e), 'error')
  }
}

// ---------------------------------------------------------------- 即梦 Dreamina 多账号
async function renderDreaminaAccounts({ append = false } = {}) {
  const list = $('#acct-list')
  if (!list) return
  let view
  try {
    const r = await api.dreaminaAccounts()
    if (!r.ok) throw new Error(r.error)
    view = r.data || {}
  } catch (e) {
    const row = el('div', 'quota-row')
    row.appendChild(el('span', 'quota-name', '即梦 Dreamina'))
    row.appendChild(el('span', 'quota-value bad', `读不到账号：${friendly(e)}`))
    list.appendChild(row)
    return
  }
  const accts = Array.isArray(view.accounts) ? view.accounts : []

  const row = el('div', 'quota-row')
  row.appendChild(el('span', 'quota-name', '即梦 Dreamina（免费额度）'))
  row.appendChild(el('span', 'quota-tier a', '文生图'))
  const val = el('span', 'quota-value' + (accts.length ? '' : ' bad'),
    accts.length
      ? `${accts.length} 个账号 · 今天还能用 ${view.usableToday ?? 0} 个 · 用掉自动换号`
      : '还没添加账号')
  row.appendChild(val)

  const acts = el('span', 'acct-acts')
  const add = el('button', 'acct-fix', '添加账号')
  add.onclick = () => addDreaminaAccount()
  acts.appendChild(add)
  const reg = el('button', 'acct-fix', '自动注册一个')
  reg.onclick = async () => {
    reg.disabled = true
    reg.textContent = '注册中…'
    try {
      const rr = await api.dreaminaRegister({})
      if (!rr.ok) throw new Error(rr.error)
      toast('已注册并记住一个即梦号')
      await renderDreaminaAccountsRefresh()
    } catch (e) {
      toast(friendly(e), 'error')
    } finally {
      reg.disabled = false
      reg.textContent = '自动注册一个'
    }
  }
  acts.appendChild(reg)
  // 批量删除：和豆包同一套（勾卡片 → 一次删完）
  if (accts.length) {
    const batch = el('button', 'acct-fix danger', '批量删除')
    batch.title = '在下面勾选要删的账号，然后一次删完'
    batch.onclick = () => dreaminaBatchDelete()
    acts.appendChild(batch)
  }
  row.appendChild(acts)
  list.appendChild(row)

  const sub = el('div', 'acct-subs')
  const keys = accts.map((a) => a.address)
  const bar = acctPickbar(dreaminaPick, keys, dreaminaBatchDelete)
  if (accts.length) sub.appendChild(bar.bar)
  if (!accts.length) {
    sub.appendChild(el('div', 'acct-sub',
      '点「添加账号」填邮箱密码登录，或点「自动注册一个」用临时邮箱全自动建号。每个号每天 1 次免费生成，用掉就自动换下一个号。'))
  }
  for (const a of accts) {
    const line = el('div', 'acct-sub')
    line.appendChild(acctPickLabel(a.address, dreaminaPick, a.note || a.address, bar.sync))
    line.appendChild(el('span', 'acct-dot ' + (a.hasCookies ? 'ok' : 'bad'), '●'))
    line.appendChild(el('span', 'acct-nick', a.note || a.address))
    if (a.uid) line.appendChild(el('span', 'acct-cool', `ID ${String(a.uid).slice(-6)}`))
    const state = !a.hasCookies
      ? '未登录'
      : a.usableToday
        ? '今天还没用'
        : `今天已用 ${a.usedCount} 次 · 换下一个号`
    line.appendChild(el('span', 'acct-ok', state))
    if (a.lastError) line.appendChild(el('span', 'acct-cool', String(a.lastError).slice(0, 60)))

    const refresh = el('button', 'acct-fix', '刷新')
    refresh.onclick = async () => {
      refresh.disabled = true
      try {
        const q = await api.dreaminaRefresh(a.address)
        if (!q.ok) throw new Error(q.error)
        await renderDreaminaAccountsRefresh()
      } catch (e) {
        toast(friendly(e), 'error')
      } finally {
        refresh.disabled = false
      }
    }
    line.appendChild(refresh)

    const reset = el('button', 'acct-fix', '标记今天可用')
    reset.onclick = async () => {
      try {
        const rr = await api.dreaminaUpdate(a.address, { usedDate: '', usedCount: 0, lastError: '' })
        if (!rr.ok) throw new Error(rr.error)
        await renderDreaminaAccountsRefresh()
      } catch (e) {
        toast(friendly(e), 'error')
      }
    }
    line.appendChild(reset)

    const del = el('button', 'acct-fix', '删除')
    del.onclick = async () => {
      const yes = await askConfirm({
        title: `删掉「${a.note || a.address}」？`,
        desc: '只删掉这个号在本机的记录，即梦账号本身不受影响。',
        okText: '删除',
        danger: true,
      })
      if (!yes) return
      try {
        const rr = await api.dreaminaRemove(a.address)
        if (!rr.ok) throw new Error(rr.error)
        toast('已删除')
        await renderDreaminaAccountsRefresh()
      } catch (e) {
        toast(friendly(e), 'error')
      }
    }
    line.appendChild(del)
    sub.appendChild(line)
  }
  list.appendChild(sub)
  if (append) {
    const box = document.querySelector('#fold-sum-acct')
    if (box) {
      const rows = [...document.querySelectorAll('#acct-list > .quota-row')]
      const chatty = rows.filter((r) => {
        const n = r.querySelector('.quota-name')
        return !(n && (n.textContent.includes('豆包桌面版') || n.textContent.includes('可灵') || n.textContent.includes('即梦')))
      }).length
      box.textContent = `${rows.length} 家 · ${chatty} 家能聊天`
    }
  }
}

/** 重新渲染即梦这一块。走 swapAcctBlock：位置保持，不挤到别人后面。 */
async function renderDreaminaAccountsRefresh() {
  await swapAcctBlock('即梦', () => renderDreaminaAccounts({ append: true }))
}

async function addDreaminaAccount() {
  const address = await askText({
    title: '添加即梦账号',
    desc: '填这个号的登录邮箱（即梦国际版 dreamina.capcut.com）。',
    placeholder: 'you@example.com',
  })
  if (address === null) return
  const password = await askText({
    title: '这个号的密码',
    desc: '密码只存在本机 userdata/dreamina-accounts.json，用来重新登录、续期 cookies。',
    placeholder: 'password',
  })
  if (password === null) return
  try {
    const r = await api.dreaminaAdd({ address: String(address || '').trim(), password: String(password || '') })
    if (!r.ok) throw new Error(r.error)
    toast('已登录并记住这个即梦号')
    await renderDreaminaAccountsRefresh()
  } catch (e) {
    toast(friendly(e), 'error')
  }
}

async function renderWorkBuddy({ append = false } = {}) {
  const list = $('#acct-list')
  if (!list || wbLoading) return
  wbLoading = true
  const btn = null
  const hint = null
  if (btn) btn.disabled = true
  if (hint) hint.textContent = '正在问 WorkBuddy……'
  try {
    const r = await api.wbAccounts()
    if (!r.ok) throw new Error(r.error)
    const all = r.data || []
    if (!append) list.innerHTML = ''

    for (const region of ['cn', 'global']) {
      const accts = all.filter((a) => a.region === region)
      const row = el('div', 'quota-row')
      row.appendChild(el('span', 'quota-name', `WorkBuddy（${WB_REGION_LABEL[region]}）`))
      row.appendChild(el('span', 'quota-tier a', '能聊天'))

      const val = el('span', 'quota-value', accts.length ? `${accts.length} 个账号 · 查额中…` : '还没登录')
      if (!accts.length) val.className = 'quota-value bad'
      row.appendChild(val)

      const acts = el('span', 'acct-acts')
      const add = el('button', 'acct-fix', '添加账号')
      add.onclick = () => addWorkBuddyAccount(region)
      acts.appendChild(add)
      row.appendChild(acts)

      const sub = el('div', 'acct-subs')
      const lines = new Map()
      // 手选「生成就用这个账号」（2026-11-12）。
      //
      // 和另外五家不同：WorkBuddy 两版的卖点是**有免费模型**（hy4free / hy3 / :free），
      // 额度 0 不影响使用，所以这里不按余额排序、也不显示"余额为 0 用不了"。
      // 用户要的是"能指定用哪个号"，理由可能是：某个号想留给别的用途、
      // 某号是主号不想消耗它的赠送包、或者只是想让输出稳定在同一个账号上。
      const pinChannel = region === 'cn' ? 'workbuddy' : 'workbuddy-global'
      const pinCells = new Map()
      let pinnedRef = ''
      const paintPin = () => {
        for (const [ref, btn] of pinCells) {
          const on = ref === pinnedRef
          btn.textContent = on ? '已锁定' : '就用这个'
          btn.classList.toggle('acc-pin-on', on)
        }
      }
      api.accountPinned(pinChannel).then((pr) => {
        if (pr?.ok) { pinnedRef = pr.data || ''; paintPin() }
      }).catch(() => {})

      for (const a of accts) {
        const line = el('div', 'acct-sub')
        line.appendChild(el('span', 'acct-dot ok', '●'))
        line.appendChild(el('span', 'acct-nick', a.nickname || a.uid.slice(0, 8)))
        if (a.source === 'plugin') line.appendChild(el('span', 'acct-cool', '插件自带'))
        const qv = el('span', 'acct-ok', '…')
        line.appendChild(qv)
        lines.set(a.ref, qv)

        const pin = el('button', 'acc-pin', '就用这个')
        pin.title = '聊天时固定用这个账号（它冷却时会自动让位给别的号）'
        pin.onclick = async () => {
          const next = pinnedRef === a.ref ? '' : a.ref
          const rr = await api.accountPin(pinChannel, next)
          if (!rr?.ok) return toast(rr?.error || '设置失败', 'error')
          pinnedRef = rr.data || ''
          paintPin()
          toast(next ? `聊天固定用「${a.nickname || a.uid.slice(0, 8)}」` : '已改回自动挑账号')
        }
        line.appendChild(pin)
        pinCells.set(a.ref, pin)

        if (a.source === 'yaml') {
          const del = el('button', 'acct-fix', '删除')
          del.onclick = async () => {
            const yes = await askConfirm({
              title: `删掉「${a.nickname || a.uid.slice(0, 8)}」？`,
              desc: '只是从本软件的登录态里移除，不会注销对方的账号。删了想再用需要重新登录。',
              okText: '删除',
              danger: true,
            })
            if (!yes) return
            const rr = await api.wbDeleteAccount(a.ref)
            if (!rr.ok) return toast(rr.error, 'error')
            toast('已删除')
            renderWorkBuddy()
          }
          line.appendChild(del)
        } else {
          const imp = el('button', 'acct-fix', '导入')
          imp.onclick = async () => {
            const yes = await askConfirm({
              title: `把「${a.nickname || a.uid.slice(0, 8)}」导入本软件？`,
              desc: '会复制一份到本软件自己的登录态里，之后这一行就能像别的账号一样删除，插件那边退出登录也不影响这份。插件本身不做任何改动。',
              okText: '导入',
            })
            if (!yes) return
            const rr = await api.wbImportAccount(a.region, a.uid)
            if (!rr.ok) return toast(rr.error, 'error')
            toast(rr.data?.already ? '这个账号早就导入过了' : '已导入，现在可以删了')
            renderWorkBuddy()
          }
          line.appendChild(imp)
        }
        sub.appendChild(line)
      }
      if (accts.length) row.appendChild(sub)
      list.appendChild(row)

      // 额度：一个区只问一次，再按 ref 分发（别一个号问一遍）
      if (!accts.length) continue
      const channelId = region === 'cn' ? 'workbuddy' : 'workbuddy-global'
      api.accountQuota(channelId).then((qr) => {
        if (!qr.ok || !qr.data) {
          val.className = 'quota-value bad'
          val.textContent = (qr.ok ? qr.data?.error : qr.error) || '查不到额度'
          for (const qv of lines.values()) { qv.className = 'acct-cool'; qv.textContent = '查不到' }
          return
        }
        const rows = qr.data.rows || []
        let remain = 0
        let size = 0
        for (const one of rows) {
          const qv = lines.get(one.ref)
          if (one.error) {
            if (qv) { qv.className = 'acct-cool'; qv.textContent = '查不到' }
            continue
          }
          remain += Number(one.remaining) || 0
          size += Number(one.total) || 0
          if (qv) qv.textContent = `${one.remaining} / ${one.total}`
        }
        const round = (n) => Math.round(n * 100) / 100
        val.className = remain > 0 ? 'quota-value ok' : 'quota-value bad'
        val.textContent = `${accts.length} 个账号 · 共剩 ${round(remain)} / ${round(size)}`
      }).catch(() => {
        val.className = 'quota-value bad'
        val.textContent = '查不到额度'
      })
    }

    // 摘要跟着合并后的家数走：五家 + WorkBuddy 两版，收起时才不至于少报两家
    if (append) {
      const box = document.querySelector('#fold-sum-acct')
      const rows = [...document.querySelectorAll('#acct-list > .quota-row')]
      if (box) {
        const chatty = rows.filter((r) => (r.querySelector('.quota-tier') || {}).textContent === '能聊天').length
        box.textContent = rows.length + ' 家 · ' + chatty + ' 家能聊天'
      }
    }
  } catch (e) {
    if (hint) hint.textContent = `失败：${friendly(e)}`
  } finally {
    wbLoading = false
    if (btn) btn.disabled = false
  }
}

/** 添加一个 WorkBuddy 账号：拿设备码 → 浏览器登录 → 轮询拿令牌 → 落盘。 */
async function addWorkBuddyAccount(region) {
  const label = `WorkBuddy（${WB_REGION_LABEL[region]}）`
  const r = await api.wbBeginLogin(region)
  if (!r.ok) return toast(r.error, 'error')
  const { state, authUrl } = r.data
  const box = el('div', 'modal show')
  const inner = el('div', 'modal-box ask-box')
  inner.appendChild(el('h4', 'form-h', `登录 ${label}`))
  inner.appendChild(el('p', 'muted', '下面这个地址会在浏览器里打开，登录完成后这里会自动继续。'))
  const urlBox = el('input', 'ask-input')
  urlBox.value = authUrl
  urlBox.readOnly = true
  urlBox.onclick = () => urlBox.select()
  inner.appendChild(urlBox)
  const status = el('p', 'muted', '等待登录…')
  inner.appendChild(status)
  const acts = el('div', 'row')
  const openBtn = el('button', 'btn primary', '在浏览器里打开')
  openBtn.onclick = () => api.openExternal(authUrl)
  acts.appendChild(openBtn)
  const cancel = el('button', 'btn ghost', '取消')
  inner.appendChild(acts)
  box.appendChild(inner)
  document.body.appendChild(box)

  let alive = true
  const done = (msg) => {
    alive = false
    box.remove()
    if (msg) toast(msg)
    renderWorkBuddy()
  }
  cancel.onclick = () => { api.wbForgetLogin(state); done('') }

  // 打开浏览器（失败也不影响，用户可以自己复制地址）
  api.openExternal(authUrl)

  const tick = async () => {
    if (!alive) return
    try {
      const p = await api.wbPollLogin(region, state)
      if (!p.ok) { status.textContent = `出错：${p.error}`; return }
      if (p.data?.status === 'complete') {
        const t = p.data.tokens || {}
        const a = p.data.account || {}
        const save = await api.wbSaveAccount({
          region,
          accessToken: t.accessToken,
          refreshToken: t.refreshToken,
          expiresAt: Date.now() + Number(t.expiresInSec || 0) * 1000,
          domain: t.domain,
          uid: a.uid,
          nickname: a.nickname,
          enterpriseId: a.enterpriseId,
        })
        if (!save.ok) { status.textContent = `保存失败：${save.error}`; return }
        done(`已添加 ${a.nickname || a.uid || '账号'}`)
        return
      }
      status.textContent = '等待登录…（在浏览器里完成登录后会自动继续）'
      setTimeout(tick, 2000)
    } catch (e) {
      status.textContent = `出错：${friendly(e)}`
    }
  }
  setTimeout(tick, 2000)
}

/**
 * Cline：WorkOS 设备码登录。协议和 WorkBuddy 的「给个地址 → 浏览器登录 → 轮询」一样，
 * 但令牌要带 workos: 前缀，账号记录写 CLINE_ACCOUNT*。
 */
async function addRaccoonAccount() {
  const r = await api.raccoonBeginLogin()
  if (!r.ok) return toast(r.error, 'error')
  const { state, svg, qrText } = r.data
  const box = el('div', 'modal show')
  const inner = el('div', 'modal-box ask-box')
  inner.appendChild(el('h4', 'form-h', '登录 Raccoon'))
  inner.appendChild(el('p', 'muted', '用手机扫码登录。扫完这里会自动继续。'))
  const qrBox = el('div', 'qr-img')
  // 2026-12-05 审计：原来是 `qrBox.innerHTML = svg`。svg 来自主进程（上游服务返回），
  // 一旦里面带 <script> / onload / <foreignObject>，插进文档就是同源执行 ——
  // CSP 的 script-src 'self' 挡外链，挡不住内联事件处理器。
  // 走 <img src="data:image/svg+xml,...">：浏览器按图片解码，脚本不执行。
  qrBox.innerHTML = svgAsImg(svg, qrText || '登录二维码')
  qrBox.style.width = '220px'
  qrBox.style.height = '220px'
  qrBox.style.display = 'block'
  qrBox.style.margin = '8px auto'
  qrBox.title = qrText || ''
  inner.appendChild(qrBox)
  const status = el('p', 'muted', '等待扫码…')
  inner.appendChild(status)
  const acts = el('div', 'row')
  const cancel = el('button', 'btn ghost', '取消')
  acts.appendChild(cancel)
  inner.appendChild(acts)
  box.appendChild(inner)
  document.body.appendChild(box)

  let alive = true
  const done = (msg) => {
    alive = false
    box.remove()
    if (msg) toast(msg)
    renderAccountChannels()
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
  const box = el('div', 'modal show')
  const inner = el('div', 'modal-box ask-box')
  inner.appendChild(el('h4', 'form-h', '登录 MiniMax'))
  inner.appendChild(el('p', 'muted', '用手机扫下面的码，或者打开链接，输入下面这串设备码。确认后这里会自动继续。'))
  const codeBox = el('p', '')
  codeBox.style.fontSize = '22px'
  codeBox.style.letterSpacing = '3px'
  codeBox.style.fontWeight = '600'
  codeBox.style.textAlign = 'center'
  codeBox.style.margin = '10px 0'
  codeBox.textContent = userCode
  inner.appendChild(codeBox)
  const urlBox = el('input', 'ask-input')
  urlBox.value = verificationUri
  urlBox.readOnly = true
  urlBox.onclick = () => urlBox.select()
  inner.appendChild(urlBox)
  const status = el('p', 'muted', '等待授权…')
  inner.appendChild(status)
  const acts = el('div', 'row')
  const openBtn = el('button', 'btn primary', '打开授权页')
  openBtn.onclick = () => api.openExternal(verificationUri)
  acts.appendChild(openBtn)
  const copyBtn = el('button', 'btn ghost', '复制设备码')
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
  acts.appendChild(cancel)
  inner.appendChild(acts)
  box.appendChild(inner)
  document.body.appendChild(box)

  let alive = true
  const done = (msg) => {
    alive = false
    box.remove()
    if (msg) toast(msg)
    renderAccountChannels()
  }
  cancel.onclick = () => { api.minimaxForgetLogin(state); done('') }
  api.openExternal(verificationUri)

  const tick = async () => {
    if (!alive) return
    try {
      const p = await api.minimaxPollLogin(state)
      if (!p.ok) { status.textContent = `出错：${p.error}`; return }
      const st = p.data?.status
      if (st === 'ok') {
        const acc = p.data.account || {}
        done('已添加 MiniMax 账号')
        return
      }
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
  const box = el('div', 'modal show')
  const inner = el('div', 'modal-box ask-box')
  inner.appendChild(el('h4', 'form-h', '登录 Loomy'))
  inner.appendChild(el('p', 'muted', '用微信扫下面的码。扫完这里会自动继续。'))
  const img = el('img', 'qr-img')
  img.src = qrDataUrl || qrUrl
  img.alt = '微信二维码'
  img.style.width = '220px'
  img.style.height = '220px'
  img.style.display = 'block'
  img.style.margin = '8px auto'
  inner.appendChild(img)
  const status = el('p', 'muted', '等待扫码…')
  inner.appendChild(status)
  const acts = el('div', 'row')
  const cancel = el('button', 'btn ghost', '取消')
  acts.appendChild(cancel)
  inner.appendChild(acts)
  box.appendChild(inner)
  document.body.appendChild(box)

  let alive = true
  const done = (msg) => {
    alive = false
    box.remove()
    if (msg) toast(msg)
    renderAccountChannels()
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
  const box = el('div', 'modal show')
  const inner = el('div', 'modal-box ask-box')
  inner.appendChild(el('h4', 'form-h', '登录 TRAE'))
  inner.appendChild(el('p', 'muted', `在浏览器里打开下面的地址登录。登录完浏览器会跳回本机 127.0.0.1:${port}，这里会自动继续。`))
  const urlBox = el('input', 'ask-input')
  urlBox.value = url
  urlBox.readOnly = true
  urlBox.onclick = () => urlBox.select()
  inner.appendChild(urlBox)
  const status = el('p', 'muted', '等待登录…')
  inner.appendChild(status)
  const acts = el('div', 'row')
  const openBtn = el('button', 'btn primary', '在浏览器里打开')
  openBtn.onclick = () => api.openExternal(url)
  acts.appendChild(openBtn)
  const cancel = el('button', 'btn ghost', '取消')
  acts.appendChild(cancel)
  inner.appendChild(acts)
  box.appendChild(inner)
  document.body.appendChild(box)

  let alive = true
  const done = (msg) => {
    alive = false
    box.remove()
    if (msg) toast(msg)
    renderAccountChannels()
  }
  cancel.onclick = () => { api.traeForgetLogin(state); done('') }
  api.openExternal(url)

  const tick = async () => {
    if (!alive) return
    try {
      const p = await api.traePollLogin(state)
      if (!p.ok) { status.textContent = `出错：${p.error}`; return }
      if (p.data?.status === 'ok') {
        const acc = p.data.account || {}
        done(`已添加 ${acc.nickname || acc.uid || 'TRAE 账号'}`)
        return
      }
      status.textContent = '等待登录…（在浏览器里完成登录后会自动继续）'
      setTimeout(tick, 2000)
    } catch (e) {
      status.textContent = `出错：${friendly(e)}`
    }
  }
  setTimeout(tick, 2000)
}

async function addClineAccount() {
  const r = await api.clineBeginLogin()
  if (!r.ok) return toast(r.error, 'error')
  const { state, userCode, url } = r.data
  const box = el('div', 'modal show')
  const inner = el('div', 'modal-box ask-box')
  inner.appendChild(el('h4', 'form-h', '登录 Cline'))
  inner.appendChild(el('p', 'muted', `在浏览器里打开下面的地址，确认设备码 ${userCode}，登录完成后这里会自动继续。`))
  const urlBox = el('input', 'ask-input')
  urlBox.value = url
  urlBox.readOnly = true
  urlBox.onclick = () => urlBox.select()
  inner.appendChild(urlBox)
  const status = el('p', 'muted', '等待登录…')
  inner.appendChild(status)
  const acts = el('div', 'row')
  const openBtn = el('button', 'btn primary', '在浏览器里打开')
  openBtn.onclick = () => api.openExternal(url)
  acts.appendChild(openBtn)
  const cancel = el('button', 'btn ghost', '取消')
  acts.appendChild(cancel)
  inner.appendChild(acts)
  box.appendChild(inner)
  document.body.appendChild(box)

  let alive = true
  const done = (msg) => {
    alive = false
    box.remove()
    if (msg) toast(msg)
    renderAccountChannels()
  }
  cancel.onclick = () => { api.clineForgetLogin(state); done('') }
  api.openExternal(url)

  const tick = async () => {
    if (!alive) return
    try {
      const p = await api.clinePollLogin(state)
      if (!p.ok) { status.textContent = `出错：${p.error}`; return }
      if (p.data?.status === 'ok') {
        const a = p.data.account || {}
        done(`已添加 ${a.nickname || a.accountId || 'Cline 账号'}`)
        return
      }
      status.textContent = '等待登录…（在浏览器里完成登录后会自动继续）'
      setTimeout(tick, 2000)
    } catch (e) {
      status.textContent = `出错：${friendly(e)}`
    }
  }
  setTimeout(tick, 2000)
}

/**
 * 刷新 FramePack 真实状态（长镜头通道）。
 */
async function refreshFramepackStatus() {
  const r = await api.framepackStatus()
  if (!r.ok) return null
  const st = r.data
  const hint = $('#framepack-status')
  if (hint) {
    const missing = []
    if (!st.hasPython) missing.push('venv')
    if (!st.hasCode) missing.push('代码')
    if (!st.hasModels) missing.push('模型')
    hint.textContent = st.online
      ? `FramePack 在线 · ${st.baseUrl}`
      : `没在运行${missing.length ? `（缺 ${missing.join('、')}）` : ''} —— 点「启动」，约 2-4 分钟`
  }
  return st
}

/**
 * 刷新 GPT-SoVITS 真实状态（音色克隆通道）。
 */
async function refreshGsvStatus() {
  const r = await api.gsvStatus()
  if (!r.ok) return null
  const st = r.data
  const hint = $('#gsv-status')
  if (hint) {
    const missing = []
    if (!st.hasPython) missing.push('runtime')
    if (!st.hasApi) missing.push('api_v2.py')
    if (!st.hasRef) missing.push('参考音频')
    hint.textContent = st.online
      ? `GPT-SoVITS 在线 · ${st.baseUrl}`
      : `没在运行${missing.length ? `（缺 ${missing.join('、')}）` : ''} —— 点「启动」，约 1-2 分钟`
  }
  return st
}

/**
 * 渲染角色音色库。
 *
 * 一个角色 = refs 目录里一个音频文件。名字就是角色名，所以「沈月.wav」
 * 会自动对应台词卡里 who="沈月" 的那几句 —— 不用再手配映射。
 *
 * 参考文本必须填对（必须等于音频里实际说的话），填错合成出来的会是乱音，
 * 所以这里是可编辑输入框，不是只读展示。
 */
async function renderGsvVoices() {
  const box = $('#gsv-voices-box')
  const list = $('#gsv-voices-list')
  if (!box || !list) return

  const r = await api.gsvAllVoices()
  if (!r.ok) {
    list.innerHTML = ''
    list.appendChild(el('div', 'voice-empty', '读不到音色库：' + r.error))
    return
  }

  // 主进程回 { voices, refDir }；兼容老形状（直接回数组）
  const payload = r.data || {}
  const voices = (Array.isArray(payload) ? payload : payload.voices || [])
    .filter((v) => v.id && !v.id.startsWith('.'))
  const refDir = Array.isArray(payload) ? '' : String(payload.refDir || '').trim()
  list.innerHTML = ''
  if (!voices.length) {
    // 参考音频目录是用户可改的（设置页「配音参考音频」），别再写死 D:/FramePack/refs/
    list.appendChild(el('div', 'voice-empty',
      refDir
        ? `音色库是空的。把 3-10 秒的音频放进 ${refDir}，文件名写角色名。`
        : '音色库是空的。先去「设置 → 本地路径」配好「配音参考音频」目录，再把 3-10 秒的音频放进去。'))
    const h0 = $('#gsv-voices-hint')
    if (h0) h0.textContent = ''
    return
  }

  for (const v of voices) {
    const row = el('div', 'voice-row')
    row.appendChild(el('span', 'voice-name', v.label))

    const durOk = v.seconds >= 3 && v.seconds <= 10
    row.appendChild(el('span', 'voice-dur' + (durOk ? ' ok' : ' bad'),
      v.seconds ? v.seconds.toFixed(1) + 's' + (durOk ? '' : ' !') : '?'))

    const inp = el('input', 'voice-text' + (v.refText ? '' : ' empty'))
    inp.value = v.refText || ''
    inp.placeholder = '这段音频里实际说的是什么？必须填对'
    inp.title = v.refText ? '' : '没填参考文本，合成出来会不像'
    inp.onchange = async () => {
      const txt = inp.value.trim()
      const rr = await api.gsvSaveVoiceMeta(v.id, { refText: txt, refLang: 'zh' })
      if (rr.ok) {
        inp.className = 'voice-text' + (txt ? '' : ' empty')
        toast(txt ? v.label + ' 的参考文本已保存' : v.label + ' 的参考文本清空了，合成会不像')
      } else {
        toast('保存失败：' + rr.error, 'error')
      }
    }
    row.appendChild(inp)
    list.appendChild(row)
  }

  const needText = voices.filter((v) => !v.refText).length
  const hint = $('#gsv-voices-hint')
  if (hint) {
    hint.textContent = voices.length + ' 个音色' + (needText ? ' · ' + needText + ' 个缺参考文本' : '')
  }
}

async function waitAndHold(apiFn, btn, label, hintSel, okText) {
  const t0 = Date.now()
  const r = await apiFn()
  if (!r.ok) {
    btn.disabled = false
    btn.textContent = label
    $(hintSel).textContent = `失败：${r.error}`
    return false
  }
  if (r.data?.already) {
    btn.disabled = false
    btn.textContent = label
    $(hintSel).textContent = '本来就在跑'
    return true
  }
  const w = await apiFn.wait()
  btn.disabled = false
  btn.textContent = label
  $(hintSel).textContent = w.ok
    ? `${okText}（等了 ${Math.round((Date.now() - t0) / 1000)} 秒）`
    : `失败：${w.error}`
  return Boolean(w.ok)
}

/**
 * 主题切换（深色 / 浅色）。
 *
 * 用 data-theme 挂在 <html> 上，CSS 只覆盖变量 —— 所以切换是瞬时的，
 * 不需要重绘任何组件。选择存 localStorage，下次开窗直接沿用。
 *
 * 默认跟随系统：如果用户没手动选过，就按 prefers-color-scheme 走，
 * 晚上系统切深色时工坊自己也就暗下来，不用手动点。
 */
const THEME_KEY = 'manju.theme'

function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

function applyTheme(theme, persist = true) {
  const t = theme === 'dark' ? 'dark' : 'light'
  document.documentElement.dataset.theme = t
  if (persist) {
    try { localStorage.setItem(THEME_KEY, t) } catch { /* 隐私模式存不了，不影响当前会话 */ }
  }
  // 窗口右上角那三颗系统按钮的底色也跟着换 —— 主进程自己推不准
  // （themeMode=system 时真正的深浅只有这里知道），所以由这里告诉它。
  try { api.syncTitleBar?.(t === 'dark') } catch { /* 老版本 preload 没有这个接口，忽略 */ }
  // 深浅色现在是标题栏右侧的 ◐ 圆钮（m04262 迁移后没有文字 label 了）：
  // 只更新悬浮提示，告诉人「点下去会切到哪个」。
  const btn = $('#btn-theme')
  if (btn) btn.title = t === 'dark' ? '切换到浅色模式' : '切换到深色模式'
}

/**
 * 首帧主题：只做「压住白闪」，不决定偏好。
 *
 * 真正的偏好在 config.ui.themeMode（light / dark / system），
 * 但配置是异步拉回来的，等它到再上色会先闪一帧白的。
 * 所以这里先用 localStorage 里上次算出来的结果垫一下，
 * 紧接着 boot() 里的 applyAppearanceFromConfig() 会用配置覆盖掉。
 *
 * 判断「用户有没有锁定主题」也看配置，不看 localStorage ——
 * localStorage 里存的是**算出来的结果**，跟随系统时它跟着系统变，
 * 拿它当「锁」会导致跟随系统只生效一次。
 */
function initTheme() {
  const mode = state.config?.ui?.themeMode
  const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)')

  if (mode === 'light' || mode === 'dark') {
    applyTheme(mode, false)
  } else if (mode === 'system') {
    // 明确选了「跟随系统」：直接按系统走，不要被 localStorage 里上次算出来的结果带偏
    applyTheme(mq?.matches ? 'dark' : 'light', false)
  } else {
    // 旧配置没有 themeMode 字段：沿用老规矩，存过就用存的，没存过跟系统
    let saved = null
    try { saved = localStorage.getItem(THEME_KEY) } catch { /* 忽略 */ }
    if (saved === 'dark' || saved === 'light') applyTheme(saved, false)
    else applyTheme(mq?.matches ? 'dark' : 'light', false)
  }

  // 系统主题变了：只有「跟随系统」（或还没选过）时才跟着变
  mq?.addEventListener?.('change', (e) => {
    const cur = state.config?.ui?.themeMode
    if (cur === 'light' || cur === 'dark') return
    applyTheme(e.matches ? 'dark' : 'light', false)
  })
}

/** 转录用的 CPU 线程数（跟 core/transcribe.js 同一套算法，只用于文案显示）。 */
function osThreadsLabel() {
  const n = navigator.hardwareConcurrency || 8
  return Math.max(2, Math.min(8, n - 2))
}

/**
 * 本地服务总控：所有本地模型服务的真实状态 + 独立启停。
 *
 * 状态一律来自后端按端口真探（不是读缓存），所以这个面板实际上是一张
 * 「netstat 的翻译」——看到的绿点就是那个端口真的有人监听。
 */
function hiddenLocalServiceCardIds() {
  const ids = state.config?.ui?.hiddenLocalServiceCards
  return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()) : [])
}

async function removeLocalServiceCard(id, label) {
  const hidden = hiddenLocalServiceCardIds()
  if (hidden.has(id)) return
  const ok = await askConfirm({
    title: `移除「${label || id}」卡片？`,
    desc: '只从本地服务面板隐藏这张卡片。服务配置、模型文件和路径都保留；可用“恢复已移除卡片”找回。',
    okText: '移除卡片',
  })
  if (!ok) return
  hidden.add(id)
  const saved = await patchCfg({ ui: { hiddenLocalServiceCards: [...hidden] } }, '本地服务卡片')
  if (!saved) return
  toast(`已移除「${label || id}」卡片`, 'info')
  await refreshPathPanels()
}

async function restoreLocalServiceCards() {
  const hidden = hiddenLocalServiceCardIds()
  if (!hidden.size) return
  const ok = await askConfirm({
    title: '恢复已移除的本地服务卡片？',
    desc: `会恢复 ${hidden.size} 张卡片。不会启动服务，也不会更改路径或模型文件。`,
    okText: '全部恢复',
  })
  if (!ok) return
  const saved = await patchCfg({ ui: { hiddenLocalServiceCards: [] } }, '本地服务卡片')
  if (!saved) return
  toast(`已恢复 ${hidden.size} 张卡片`, 'info')
  await refreshPathPanels()
}

function syncLocalServiceRestoreButton() {
  const button = $('#btn-local-restore-hidden')
  if (!button) return
  const count = hiddenLocalServiceCardIds().size
  button.hidden = count === 0
  button.textContent = count ? `恢复已移除卡片（${count}）` : '恢复已移除卡片'
}

async function renderLocalServices() {
  const list = $('#local-services-list')
  if (!list) return
  syncLocalServiceRestoreButton()
  let r
  try { r = await api.localServices() } catch (e) { r = { ok: false, error: friendly(e) } }
  if (!r.ok) {
    list.innerHTML = ''
    list.appendChild(el('div', 'ls-empty', `查不到本地服务状态：${r.error}`))
    const sum = $('#fold-sum-local')
    if (sum) sum.textContent = '查询失败'
    return
  }
  const services = r.data || []
  // 保存完整服务清单，隐藏卡片不影响互斥、状态监控和「全部关闭」。
  state.localServices = services
  syncLocalServiceRestoreButton()
  list.innerHTML = ''
  const hidden = hiddenLocalServiceCardIds()
  const visibleServices = services.filter((s) => !hidden.has(s.id))
  const deploying = services.filter((s) => s.deploying).length
  for (const s of visibleServices) list.appendChild(localServiceCard(s))
  if (!visibleServices.length) {
    list.appendChild(el('div', 'ls-empty', services.length
      ? '所有服务卡片都已移除，可点上方“恢复已移除卡片”找回。'
      : '没有可显示的本地服务卡片。'))
  }
  if (deploying) pollDeploy()

  const running = services.filter((s) => s.online)
  const status = $('#local-services-status')
  if (status) {
    const parts = []
    if (running.length) parts.push(`${running.length}/${services.length} 在跑：${running.map((s) => s.label).join('、')}`)
    else parts.push(`本地全部关闭（${services.filter((s) => !s.cloud).length} 个都没在跑）`)
    if (deploying) parts.push(`${deploying} 个云端在部署`)
    status.textContent = parts.join(' · ')
  }
  const sum = $('#fold-sum-local')
  if (sum) {
    sum.textContent = running.length
      ? `${running.length}/${services.length} 在跑`
      : deploying
        ? `${deploying} 个部署中`
        : `${services.length} 个 · 全部关闭`
  }
  // 底下那几项（超分 / 转录 / 参考音频）不占端口，但路径一样要能点
  renderLocalExtraPaths().catch(() => {})
}

/**
 * 一个服务一张卡。
 *
 * 为什么从「一行一个服务」改成卡片：这一节原来被抽屉的两列网格挤在左半边，
 * 右边整片空白；而 ComfyUI 一个服务就有六个模型路径 + 一个安装路径，
 * 一行塞不下，按钮被压成十几个互相吞字的胶囊。改成整行 + 自动铺开的网格后，
 * 宽度跟着窗口走，路径在卡片里换行，一眼能看全。
 */
/** 「添加本地服务」表单里的一行「模型名 + 路径」。 */
function addModelRow(box) {
  const row = el('div', 'lsf-model')
  const name = el('input')
  name.type = 'text'
  name.placeholder = '模型名字（可留空）'
  name.dataset.k = 'name'
  const path = el('input')
  path.type = 'text'
  path.placeholder = '模型文件夹路径（可留空）'
  path.dataset.k = 'path'
  const pick = el('button', 'btn ghost ls-mini', '选…')
  pick.type = 'button'
  pick.onclick = async () => {
    const pr = await api.localPathPick({ title: '选这个模型放在哪', defaultPath: path.value.trim() })
    if (!pr.ok) return toast(pr.error, 'error')
    if (!pr.data.canceled) path.value = pr.data.dir
  }
  const drop = el('button', 'btn ghost ls-mini', '×')
  drop.type = 'button'
  drop.title = '去掉这一行'
  drop.onclick = () => row.remove()
  row.append(name, path, pick, drop)
  box.appendChild(row)
}

function localCardDeleteButton(id, label) {
  const button = el('button', 'btn ghost ls-mini ls-card-delete', '×')
  button.type = 'button'
  button.title = `移除「${label || id}」卡片`
  button.setAttribute('aria-label', button.title)
  button.onclick = () => removeLocalServiceCard(id, label)
  return button
}

function localServiceCard(s) {
  const card = el('div', 'ls-card' + (s.online ? ' on' : '') + (s.custom ? ' custom' : ''))
  card.dataset.id = s.id

  const head = el('div', 'ls-card-head')
  head.appendChild(el('span', 'local-service-dot' + (s.online ? ' ok' : s.deploying ? ' busy' : '')))
  head.appendChild(el('span', 'ls-name', s.label))
  head.appendChild(el('span', 'ls-port', s.port ? `:${s.port}` : '无端口'))
  head.appendChild(el('span', 'ls-state', s.online ? '在线' : s.deploying ? '部署中' : '未运行'))

  const acts = el('div', 'ls-card-acts')
  // 云端 T4 那一项叫「一键部署」——它背后是 26GB 权重 + 起服务 + 两条隧道，不是「启动」
  if (s.startable !== false) {
    const start = el('button', 'btn ghost ls-mini', s.cloud ? '一键部署' : '启动')
    start.type = 'button'
    start.disabled = s.online || s.deploying
    start.title = s.startHint || ''
    start.onclick = async () => {
      // 互斥：先看看别的本地通道在不在跑。后端也会拦，这里先拦一次是为了不用等超时就能给提示。
      const others = (state.localServices || []).filter((x) => x.id !== s.id && x.online && !x.cloud && !x.custom)
      if (!s.cloud && others.length) {
        return toast(
          `一次只能启动一个本地通道。现在「${others.map((x) => x.label).join('、')}」正在运行，先把它关掉再启动「${s.label}」。`,
          'warn',
        )
      }
      start.disabled = true
      start.textContent = s.cloud ? '部署中…' : '启动中…'
      const sr = await api.localServiceStart(s.id, { waitMs: 180000 })
      if (!sr.ok) toast(sr.error, 'error')
      else if (sr.data.online) toast(`${s.label} 已在线`, 'info')
      else if (sr.data.deploying) toast(`${s.label} 已开始部署（8-15 分钟，进度看这一行）`, 'info')
      else toast(`${s.label} 已拉起，但还没在线（${sr.data.detail || '可能要等一会儿'}）`, 'warn')
      await renderLocalServices()
      if (sr.ok && sr.data.deploying) pollDeploy()
    }
    const stop = el('button', 'btn ghost ls-mini', s.cloud ? '断开' : '停止')
    stop.type = 'button'
    // 云端在线也能「断开」（只是清隧道记录，不动远端机器）；部署中不许点，免得把进度文件写乱
    stop.disabled = s.deploying ? true : !s.online
    stop.title = s.cloud ? '只清掉本地的隧道记录，远端那台不会被关掉' : ''
    stop.onclick = async () => {
      stop.disabled = true
      stop.textContent = '处理中…'
      const sr = await api.localServiceStop(s.id)
      if (!sr.ok) toast(`${s.label} 停不掉：${sr.error}`, 'error')
      else toast(`${s.label} ${s.cloud ? '已断开' : '已停止'}`, 'info')
      await renderLocalServices()
    }
    acts.appendChild(start)
    acts.appendChild(stop)
  }
  acts.appendChild(localCardDeleteButton(s.id, s.label))
  head.appendChild(acts)
  card.appendChild(head)

  const what = s.custom ? (s.what || '自定义本地服务') : (s.what || '')
  if (what) card.appendChild(el('div', 'ls-what', what))
  if (s.custom) card.appendChild(cmdRow(card, s))
  if (s.custom && !s.port) card.appendChild(el('div', 'ls-note', '没有填端口：状态一栏只会显示未运行 / 在跑，它的路径照样能改。'))

  const paths = pathChips(s)
  if (paths) card.appendChild(paths)

  const foot = el('div', 'ls-card-foot')
  const add = el('button', 'btn ghost ls-mini', '＋ 添加模型')
  add.type = 'button'
  add.title = '给它再加一条模型路径（例如多一套 LoRA / 多一个音色库）'
  add.onclick = () => openModelForm(card, s)
  foot.appendChild(add)
  card.appendChild(foot)

  if (s.detail) card.title = s.detail
  // 部署中把进度直接写在卡里，不用悬停才看得到
  if (s.deploying && s.detail) card.appendChild(el('span', 'local-service-detail', s.detail))
  return card
}

/** 路径太长会把卡片撑爆，只显示末尾两段，完整路径放 title。 */
function shortPath(p) {
  const s = String(p || '')
  if (!s) return ''
  const parts = s.split(/[\\/]+/).filter(Boolean)
  // 留三段：盘符 + 两级目录。只留两段会把盘符丢掉（D:/tmp/x → tmp/x 看着像相对路径）
  if (parts.length <= 3) return parts.join('/')
  // 前面加个省略号：告诉人这是路径尾巴，不是相对路径
  return '…' + parts.slice(-3).join('/')
}

/** 来源说明：这个值是怎么来的。用户点过和软件自己猜的，得能分出来。 */
const LS_PATH_FROM = {
  env: '环境变量',
  config: '手动设置',
  legacy: '旧版配置',
  derived: '按安装目录推导',
}

/**
 * 一个服务的全部路径胶囊。
 *
 * 每个胶囊点开是选文件夹，选完立刻落盘（不用再点保存）；已填的右边带 ×，
 * 内置槽位是「清空回到自动推导」，用户自己加的模型是「删掉这个模型」——
 * 两者语义不同，所以 title 分别写清楚。
 */
function pathChips(s) {
  const slots = s.paths || []
  if (!slots.length) return null
  const wrap = el('div', 'ls-paths')
  for (const slot of slots) {
    const isHome = slot.key === 'home'
    // 只有「用户自己填过、但文件夹不见了」才标红 —— 那是换机器、挪盘的真实故障。
    // 按安装目录推导出来但还没建的目录不报红：全新环境里它本来就不存在。
    const userSet = slot.from === 'config' || slot.from === 'legacy'
    const b = el('button', 'path-btn' + (slot.exists ? ' ok' : userSet && slot.value ? ' bad' : ''))
    b.type = 'button'
    // 胶囊上写什么：
    //   安装目录 → 自定义路径（和其它服务的叫法一致）
    //   自己加的模型 → 用户起的名字（写「我的模型」等于没写，两个自定义模型分不出来）
    //   内置槽位 → label 的末段（「大模型 checkpoints」→ checkpoints，「输入目录 input」→ input）
    const rawLabel = String(slot.label || '').trim() || '模型路径'
    const labelText = isHome
      ? '自定义路径'
      : slot.removable
        ? rawLabel
        : rawLabel.length <= 12
          ? rawLabel
          : rawLabel.split(/\s+/).pop()
    b.appendChild(el('span', 'path-btn-label', labelText))
    b.appendChild(el('span', 'path-btn-value', slot.value ? shortPath(slot.value) : '未设置'))
    b.title = [
      slot.label,
      slot.value || '未设置（留空时软件自己找）',
      slot.hint || '',
      slot.from ? `来源：${LS_PATH_FROM[slot.from] || slot.from}` : '',
      slot.value && !slot.exists ? '⚠ 这个文件夹现在不存在' : '',
      '点击选文件夹',
    ].filter(Boolean).join('\n')
    b.onclick = async () => {
      const pr = await api.localPathPick({
        title: `选「${s.label} · ${slot.label}」所在的文件夹`,
        defaultPath: slot.value || '',
      })
      if (!pr.ok) return toast(pr.error, 'error')
      if (pr.data.canceled) return
      const wr = await api.localPathSet(s.id, slot.key, pr.data.dir)
      if (!wr.ok) return toast(wr.error, 'error')
      toast(`${s.label} · ${slot.label} 已设为 ${shortPath(pr.data.dir)}`, 'info')
      await refreshPathPanels()
    }
    if (slot.value) {
      const x = el('span', 'path-btn-clear', '×')
      x.title = !isHome && slot.removable ? '删掉这个模型（连同它的路径）' : '清掉这个路径，回到自动查找'
      x.onclick = async (ev) => {
        ev.stopPropagation()
        const wr = !isHome && slot.removable
          ? await api.localServiceRemoveModel({ serviceId: s.id, key: slot.key })
          : await api.localPathSet(s.id, slot.key, '')
        if (!wr.ok) return toast(wr.error, 'error')
        await refreshPathPanels()
      }
      b.appendChild(x)
    }
    wrap.appendChild(b)
  }
  return wrap
}

/** 卡片里就地展开的「添加模型」表单。再点一次收起来。 */
/**
 * 自定义服务的「启动命令」一行。
 *
 * 填了 → 卡头出现启动/停止（后端按这条命令 spawn），这一行显示命令本身，可改；
 * 没填 → 只记路径、探端口，这一行给个「设置启动命令」。
 * 命令存 config.customServices[].cmd，改完立刻生效，不用重启。
 */
function cmdRow(card, s) {
  const row = el('div', 'ls-cmd')
  if (!s.cmd) row.classList.add('empty')
  row.appendChild(el('code', 'ls-cmd-text', s.cmd || '没有启动命令：只记路径、探端口'))
  const b = el('button', 'btn ghost ls-mini', s.cmd ? '改启动命令' : '设置启动命令')
  b.type = 'button'
  b.onclick = () => openCmdForm(card, s)
  row.appendChild(b)
  return row
}

function openCmdForm(card, s) {
  const old = card.querySelector('.ls-model-form.cmd')
  if (old) { old.remove(); return }
  const form = el('form', 'ls-model-form cmd')
  const input = el('input')
  input.type = 'text'
  input.placeholder = '例：python main.py --port 9000 ｜ 或 服务目录\\start.bat'
  input.value = s.cmd || ''
  const hint = el('div', 'ls-note', '工作目录取上面的安装路径；留空保存 = 清掉命令。')
  const save = el('button', 'btn primary ls-mini', '保存')
  save.type = 'submit'
  const cancel = el('button', 'btn ghost ls-mini', '取消')
  cancel.type = 'button'
  cancel.onclick = () => form.remove()
  const acts = el('div', 'ls-form-acts')
  acts.append(save, cancel)
  form.append(input, hint, acts)
  form.onsubmit = async (ev) => {
    ev.preventDefault()
    const r = await api.localServiceSetCmd({ serviceId: s.id, cmd: input.value.trim() })
    if (!r.ok) return toast(r.error, 'error')
    toast(input.value.trim() ? '启动命令已保存，卡片上出现了启动 / 停止' : '启动命令已清掉', 'info')
    await refreshPathPanels()
  }
  card.appendChild(form)
  setTimeout(() => input.focus(), 0)
}

function openModelForm(card, s) {
  const old = card.querySelector('.ls-model-form')
  if (old) { old.remove(); return }
  const form = el('form', 'ls-model-form')
  const name = el('input')
  name.type = 'text'
  name.placeholder = '模型名字（如 我的 LoRA / 音色库）'
  const path = el('input')
  path.type = 'text'
  path.placeholder = '模型文件夹路径'
  const pick = el('button', 'btn ghost ls-mini', '选…')
  pick.type = 'button'
  pick.onclick = async () => {
    const pr = await api.localPathPick({
      title: `选「${s.label}」这个模型放在哪`,
      defaultPath: path.value.trim(),
    })
    if (!pr.ok) return toast(pr.error, 'error')
    if (!pr.data.canceled) path.value = pr.data.dir
  }
  const save = el('button', 'btn primary ls-mini', '保存')
  save.type = 'submit'
  const cancel = el('button', 'btn ghost ls-mini', '取消')
  cancel.type = 'button'
  cancel.onclick = () => form.remove()
  form.append(name, path, pick, save, cancel)
  form.onsubmit = async (ev) => {
    ev.preventDefault()
    if (!name.value.trim()) return toast('给这个模型起个名字', 'warn')
    const wr = await api.localServiceAddModel({
      serviceId: s.id,
      name: name.value.trim(),
      path: path.value.trim(),
    })
    if (!wr.ok) return toast(wr.error, 'error')
    toast(`「${s.label}」加上了模型「${wr.data.label}」`, 'info')
    await refreshPathPanels()
  }
  card.appendChild(form)
  setTimeout(() => name.focus(), 0)
}

/** 不走端口那几项（超分 / 转录 / 参考音频）：同样一张卡，只有路径。 */
function localExtraCard(item) {
  const card = el('div', 'ls-card quiet')
  const head = el('div', 'ls-card-head')
  head.appendChild(el('span', 'ls-name', item.label || item.id))
  head.appendChild(el('span', 'ls-port', '不占端口'))
  head.appendChild(localCardDeleteButton(item.id, item.label || item.id))
  card.appendChild(head)
  if (item.hint) card.appendChild(el('div', 'ls-what', item.hint))
  const chips = pathChips({ id: item.id, label: item.label || item.id, paths: item.slots || [] })
  if (chips) card.appendChild(chips)
  return card
}

async function renderLocalExtraPaths() {
  const box = $('#local-extra-paths')
  if (!box) return
  let r
  try { r = await api.localPathsExtras() } catch { r = null }
  box.innerHTML = ''
  const items = r?.ok ? r.data || [] : []
  const hidden = hiddenLocalServiceCardIds()
  const visibleItems = items.filter((it) => !hidden.has(it.id))
  if (!visibleItems.length) {
    const allHidden = items.length > 0
    box.appendChild(el('div', 'ls-empty', r?.ok
      ? (allHidden ? '这些路径卡片都已移除，可点上方“恢复已移除卡片”找回。' : '没有额外要配的路径。')
      : `读不到额外路径：${r?.error || '未知错误'}`))
    return
  }
  for (const it of visibleItems) box.appendChild(localExtraCard(it))
}

/** 路径改完要同时刷两处：服务卡片 + 额外路径卡片。 */
async function refreshPathPanels() {
  await renderLocalServices()
}

/**
 * 云端 T4 部署期间轮询面板。
 *
 * 为什么要单独轮询：一键部署是 8-15 分钟的活（26GB 权重 + 起 ComfyUI + 起 TTS + 两条隧道），
 * 主进程的 startService 已经故意不等它，所以界面得自己隔一会儿问一次。
 * 没有部署中的项就自动停 —— 别让一个定时器在后台空转。
 */
let deployPollTimer = null
let deployTickBusy = false
function pollDeploy() {
  // 已经在轮询或正在跑一轮就别再挂一个。renderLocalServices 末尾也会调到这里，
  // 以前只拿 deployPollTimer 当锁，tick 一开头把它置空 → 两条轮询链同时跑。
  if (deployPollTimer || deployTickBusy) return
  const tick = async () => {
    deployPollTimer = null
    const list = $('#local-services-list')
    if (!list) return
    deployTickBusy = true
    let busy = []
    try {
      let r
      try { r = await api.localServices() } catch { r = null }
      const svc = r?.ok ? (r.data || []) : []
      busy = svc.filter((s) => s.deploying)
      // 状态变了就重画，没变就不动；卡片里有正在填的表单时也不动 ——
      // 以前这里每轮都重建，用户刚点开「添加模型」打两个字，表单就被 innerHTML='' 抹掉。
      const sig = svc.map((s) => `${s.id}:${s.online ? 1 : 0}${s.deploying ? 1 : 0}:${s.detail || ''}`).join('|')
      const formOpen = Boolean(list.querySelector('.ls-model-form:not([hidden]), .ls-form:not([hidden])'))
      if (!formOpen && sig !== renderLocalServices._sig) {
        renderLocalServices._sig = sig
        await renderLocalServices()
      }
    } finally {
      deployTickBusy = false
      // 续期只在这一处：这次真还有在部署的才续
      if (busy.length) deployPollTimer = setTimeout(tick, 5000)
    }
  }
  deployPollTimer = setTimeout(tick, 3000)
}

/**
 * 画面看片（视觉模型）的设置。
 *
 * 只列「真的能看图」的通道 —— 那些纯文本的通道路过也不列，
 * 免得用户选了才发现模型不认图。
 */
function renderSettings() {
  const c = state.config
  renderLlmSection(c)
  renderImageSection(c)
  renderTtsSection(c)
  renderMusicSection(c)
  renderVideoSection(c)
  renderEditSection(c)
  $('#cfg-rate').value = c.tts.rate ?? ''
  const al = agentLimitsOfConfig()
  if ($('#cfg-agent-max-steps')) $('#cfg-agent-max-steps').value = String(al.maxSteps)
  if ($('#cfg-agent-auto-continue')) $('#cfg-agent-auto-continue').value = al.autoContinue ? 'true' : 'false'
  if ($('#cfg-agent-continue-rounds')) $('#cfg-agent-continue-rounds').value = String(al.autoContinueRounds)
  renderAgentProgress(state.agentProgress || null)
  refreshAgentProgress().catch(() => {})
  // 制作任务中心 / 能力控制台：清单只填一次，断点列表异步拉不卡面板
  populateFlowActions().catch(() => {})
  refreshFlowRuns().catch(() => {})
  // 两个本地服务的真实状态都要真探一次（异步，不阻塞渲染）
  refreshComfyStatus().catch(() => {})
  refreshOllamaStatus().catch(() => {})
  // 总览：四类能力 + 账号型渠道（都异步，别卡住设置面板）
  renderOverview().catch(() => {})
  renderAccountChannels().catch(() => {})
  // 两个新本地服务的状态也真探一次
  refreshFramepackStatus().catch(() => {})
  refreshGsvStatus().catch(() => {})
  // 本地服务总控默认收起：收起时不探端口，点开折叠面板再懒加载。
  if (FOLD_OPEN.local) renderLocalServices().catch(() => {})
  else {
    const sum = $('#fold-sum-local')
    if (sum) sum.textContent = '点开查看'
  }
  // 模型下拉是自绘浮层，原生 select 被重填之后要把按钮上的字跟上。
  // 必须在各 render*Section 之后调 —— 它们在下面把 options 全换了一遍。
  syncModelPickers()
}

/**
 * 设置分类：左导航 + 右内容。
 *
 * 只有「显隐」一件事 —— 容器里的 input/select 一个不动，所以
 * collectSettingsPatch() 按 id 取值的结果与改造前逐字段一致。
 * 分类不存在的小节（比如某天新加一节忘了打标记）永远显示，
 * 宁可多露一节，也不要让用户找不到自己刚配的东西。
 */
const SETTINGS_CATS = ['general', 'text', 'media', 'styles', 'skill', 'presets', 'experts', 'remote', 'plugins', 'capability', 'usage', 'market', 'mcp', 'memory', 'billion', 'personal', 'network', 'dev', 'about']

let settingsCat = 'general'

function setSettingsCat(cat, opts = {}) {
  // 「账号通道」这个分类已经并进「文本模型」页 —— 老版本存过 accounts 的
  // localStorage 会落到一个没有任何 section 的分类上，整页空白。这里兜一下。
  if (cat === 'accounts') cat = 'text'
  const want = SETTINGS_CATS.includes(cat) ? cat : 'general'
  settingsCat = want
  const nav = $('#settings-nav')
  if (nav) {
    for (const b of nav.querySelectorAll('.sn-item')) {
      b.classList.toggle('active', b.dataset.cat === want)
    }
  }
  const body = $('#drawer .drawer-body')
  if (body) {
    for (const sec of body.querySelectorAll(':scope > .settings-section')) {
      const c = sec.dataset.cat
      // 没打标记的小节一律显示（见上）
      sec.hidden = Boolean(c) && c !== want
    }
    body.scrollTop = 0
  }
  // 进 MCP 分类才去拉清单：别的分类不需要，也就不会多打一次 IPC
  if (want === 'mcp' && !opts.silent) renderMcpList().catch(() => {})
  if (want === 'personal') renderPersonalCat()
  if (want === 'memory') memoryCat().open().catch(() => {})
  if (want === 'billion') renderBillionCat()
  if (want === 'network') renderNetworkCat()
  if (want === 'styles') renderStyleCat()
  if (want === 'skill') renderSkillCat().catch(() => {})
  if (want === 'plugins') renderPluginCat().catch(() => {})
  if (want === 'capability') capabilityCat().open().catch(() => {})
  if (want === 'usage') renderUsagePage().catch(() => {})
  if (want === 'market') renderMarketCat().catch(() => {})
  if (want === 'presets') renderPresetCat().catch(() => {})
  if (want === 'experts') expertsCat().open().catch(() => {})
  if (want === 'remote') remoteCat().open().catch(() => {})
  // 总览与账号型渠道现在挂在「文本模型」页里，切进来时重画一次
  if (want === 'text') {
    renderOverview().catch(() => {})
    renderAccountChannels().catch(() => {})
  }
  if (want === 'general') renderGeneralCat()
  if (want === 'dev') renderDevCat()
  if (want === 'about') renderAboutCat()
  // 切分类本身也重绘一次（同步部分）。异步的 MCP 列表由 renderMcpList
  // 在 DOM 重建后自己再调一次 forceRepaint —— 这才是白屏真凶那一下。
  forceRepaint()
}

/** 设置抽屉里的「风格管理」标签页：复用中栏那套增删改 UI，换到 drawer 容器里。 */
function renderStyleCat() {
  const mount = $('#style-mgr-mount')
  if (!mount) return
  openStyleManager({ mount }).catch((e) => toast(String(e?.message || e), 'error'))
}

// ────────────────────────────────────────────────────────── 用量页（2026-12-05）
//
// 用户原话：「用量不应该是像 DSH 的 token 用量一样的可以显示用量的详细信息的吗，
// 然后这个用量直接单开一个设置页，做成和 DSH 里一样的排版」。
// 数据是本地逐次记录的（core/token-usage.js → userdata/token-usage.jsonl），
// 不是估算 —— 所以没跑过新版本时这里会诚实地显示 0，而不是编一个数字。

/** 1.2K / 3.4M / 1.1B。token 数量级跨得大，固定单位反而看不清。 */
function fmtNum(n) {
  const v = Number(n) || 0
  if (v >= 1e9) return (v / 1e9).toFixed(v >= 1e10 ? 0 : 1) + 'B'
  if (v >= 1e6) return (v / 1e6).toFixed(v >= 1e7 ? 0 : 1) + 'M'
  if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e4 ? 0 : 1) + 'K'
  return String(v)
}

/** 一张指标卡：标题 + 大字 + 可选的副行。 */
function usageCard(title, value, sub = '') {
  return `<div class="usage-card"><div class="usage-card-k">${title}</div><div class="usage-card-v">${value}</div>${sub ? `<div class="usage-card-s">${sub}</div>` : ''}</div>`
}

/**
 * 金额：按量级自适应小数位。
 * 为什么不用 toFixed(2)：一次对话才几十个 token，成本是 0.000048 元，
 * 两位小数必然显示「¥0.00」—— 那不是"便宜"，是"看着像没算"。
 * 0 本身（配了价但真的是 0）仍然显示 ¥0.00。
 */
function usageMoney(v) {
  if (v == null) return '—'
  const n = Number(v)
  if (!Number.isFinite(n)) return '—'
  if (n === 0) return '¥0.00'
  if (n < 0.0001) return '<¥0.0001'
  if (n < 1) return '¥' + n.toFixed(4)
  return '¥' + n.toFixed(2)
}

/**
 * 列表块：名称 / 横条 / 数值 / 缓存率。
 * 横条按本块最大值归一 —— 绝对值看不出「谁占大头」，相对长度一眼就明白。
 */
function usageList(title, rows, emptyText, wide) {
  const max = rows.reduce((m, r) => Math.max(m, r.total || 0), 0) || 1
  const body = rows.length
    ? rows
        .map(
          (r) => `<div class="usage-row">
            <div class="usage-row-name" title="${esc(r.label || r.key || '')}">${esc(r.label || r.key || '（未记录）')}</div>
            <div class="usage-row-bar"><i style="width:${Math.max(2, Math.round(((r.total || 0) / max) * 100))}%"></i></div>
            <div class="usage-row-val">${fmtNum(r.total)}</div>
            <div class="usage-row-cache">缓 ${r.cacheRate ?? 0}%</div>
          </div>`
        )
        .join('')
    : `<div class="usage-empty">${emptyText}</div>`
  // wide：占满整行（3 块的时候用，见下面 renderUsagePage 的排版说明）
  return `<div class="usage-block${wide ? ' usage-block-wide' : ''}"><div class="usage-block-head"><span>${title}</span><span class="usage-block-n">${rows.length} 个</span></div>${body}</div>`
}

/** 趋势折线：纯 SVG，不引库 —— 一条折线不值得加一个依赖。 */
function usageChart(hourly, days = 0) {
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




let usageBound = false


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
  const cards = $('#usage-cards')
  if (!cards) return
  const rangeSel = $('#usage-range')
  const modelSel = $('#usage-model')

  if (!usageBound) {
    usageBound = true
    $('#btn-usage-refresh')?.addEventListener('click', () => renderUsagePage().catch(() => {}))
    $('#btn-usage-pricing')?.addEventListener('click', () => openPricingModal().catch(() => {}))
    rangeSel?.addEventListener('change', () => renderUsagePage().catch(() => {}))
    modelSel?.addEventListener('change', () => renderUsagePage().catch(() => {}))
  }

  // 数据目录：让用户知道这些数字是从哪个文件读出来的（对不上时能自己去查）
  try {
    const r = await api.usagePath()
    const p = r?.data ?? r
    const el = $('#usage-path')
    // 两个模式分开算，页面必须说清楚自己在算哪一边，否则用户会以为总数不对。
    if (el && typeof p === 'string') el.textContent = '数据目录：' + p + '（只统计短剧项目的调用）'
  } catch {
    /* 拿不到路径不影响统计 */
  }

  const days = Number(rangeSel?.value ?? 1)
  const model = String(modelSel?.value ?? '')
  // 两个模式的用量分开算（用户 2026-12-05 要求）：这里永远只查短剧项目。
  const mode = 'drama'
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
    usageCard('请求数', t.requests.toLocaleString()) +
    usageCard(
      '费用',
      usageMoney(t.cost),
      // 部分模型没定价时明说 —— 把部分金额当总数会误导人
      t.cost == null ? '未配置定价表' : t.costComplete === false ? '部分模型未定价' : ''
    ) +
    usageCard('总 token', fmtNum(t.total)) +
    usageCard('命中率', t.hitRate == null ? '—' : t.hitRate + '%') +
    usageCard('入', fmtNum(t.input)) +
    usageCard('出', fmtNum(t.output)) +
    usageCard('缓', fmtNum(t.cached)) +
    usageCard('写', '—', '未采集')

  // 模型下拉：用最近 30 天出现过的模型名填充，选中项保持不变
  try {
    const r30 = await api.usageSummary({ days: 30, model: '', mode })
    const s30 = r30?.data ?? r30
    const names = (s30?.byModel || []).map((m) => m.key).filter(Boolean)
    if (modelSel && names.length) {
      const cur = modelSel.value
      modelSel.innerHTML =
        '<option value="">全部模型</option>' +
        names.map((n) => `<option value="${String(n).replace(/"/g, '&quot;')}">${n}</option>`).join('')
      modelSel.value = names.includes(cur) ? cur : ''
    }
  } catch {
    /* 下拉填不上就保持原样 */
  }

  if (seq !== usageRenderSeq) return
  $('#usage-chart').innerHTML = usageChart(sum.hourly || [], days)
  attachUsageHover($('#usage-chart'))
  // 三块排版（2026-12-05 m28221）：短剧和小说分开算，一个项目（一本书）就一个会话，
  // 「会话」这一维恒等于「项目」，摆出来只是同一份数据看两遍 —— 删掉。
  // 剩 3 块：项目名最长，给整行；模型 / 供应商名字短，并排两列，不会留空格子。
  $('#usage-grid').innerHTML =
    usageList('项目', sum.byProject || [], '调用时没有带项目上下文（老记录不带这一维）', true) +
    usageList('模型', sum.byModel || [], '这个范围还没有调用记录') +
    usageList('供应商', sum.byProvider || [], '这个范围还没有调用记录')
}

/**
 * 定价表弹层（2026-12-05）。
 *
 * 为什么单独做：DSH 那张用量页右上角就有「定价表」入口 —— 没有它，「费用」这一栏
 * 永远是「—」，等于告诉你「我知道花了多少 token，但不知道花了多少钱」。
 * 单价按「元 / 百万 token」填，和国内厂商的报价口径一致。
 */
async function openPricingModal() {
  const modal = $('#modal-usage-pricing')
  const box = $('#pricing-rows')
  if (!modal || !box) return

  let pricing = {}
  try {
    const r = await api.usagePricingGet()
    pricing = r?.data ?? r ?? {}
  } catch {
    pricing = {}
  }

  // 列出最近 30 天出现过的模型 —— 只给出现过的模型填单价，比让用户手打模型名可靠。
  let names = []
  try {
    const r = await api.usageSummary({ days: 30, model: '', mode: 'drama' })
    const s = r?.data ?? r
    names = (s?.byModel || []).map((m) => m.key).filter(Boolean)
  } catch {
    names = []
  }
  if (!names.length) names = ['__default']

  const row = (key, label, ph = true) => {
    const p = pricing[key] || {}
    return `<div class="pricing-row">
      <div class="pricing-name" title="${String(key).replace(/"/g, '&quot;')}">${label}</div>
      <input class="text-input pricing-in" data-key="${String(key).replace(/"/g, '&quot;')}" data-f="in" type="number" step="0.01" min="0" placeholder="输入单价" value="${p.in ?? ''}" />
      <input class="text-input pricing-out" data-key="${String(key).replace(/"/g, '&quot;')}" data-f="out" type="number" step="0.01" min="0" placeholder="输出单价" value="${p.out ?? ''}" />
    </div>`
  }

  box.innerHTML =
    `<div class="pricing-head"><span>模型</span><span>输入（元/百万）</span><span>输出（元/百万）</span></div>` +
    names.map((n) => row(n, n === '__default' ? '默认（未单列的模型）' : n)).join('') +
    (names.includes('__default') ? '' : row('__default', '默认（未单列的模型）'))

  const close = () => modal.classList.remove('show')
  $('#pricing-cancel').onclick = close
  $('#pricing-save').onclick = async () => {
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
      toast('定价表已保存', 'info')
      await renderUsagePage()
    } catch (e) {
      toast(String(e?.message || e), 'error')
    }
  }
  modal.classList.add('show')
}

/**
 * 「记忆」分类。实现全在 renderer/memory-ui.js —— 小说模式用的是同一份，
 * 只是 mode 传 'novel'。这里只负责把 api / el / toast 递进去。
 */
let memoryCatRef = null
function memoryCat() {
  if (!memoryCatRef) memoryCatRef = bindMemoryCat({ mode: 'drama', api, el, toast, project: () => state.project?.id || '' })
  return memoryCatRef
}

/**
 * 「能力」分类。实现全在 renderer/capability-ui.js（小说模式用同一份），
 * 这里只把 api / el / toast / friendly 递进去。
 */
let capabilityCatRef = null
function capabilityCat() {
  if (!capabilityCatRef) {
    capabilityCatRef = bindCapabilityCat({
      api,
      el,
      toast,
      friendly,
      // 清单（dsh_todo_write）是跟着项目走的：不传的话那一项永远显示「当前没有打开的项目」
      projectId: () => state.project?.id || '',
      // 「设目标」要一段文字：用壳里现成的输入弹窗，别退回到浏览器自带的 prompt
      askText,
    })
  }
  return capabilityCatRef
}

/**
 * 设置 → 专家包（短剧模式，2026-12-19）。实现与小说设置页共用 renderer/experts-ui.js；
 * 这里只传短剧这一侧的 mode 与挂载点。改动后统一由 experts-ui 派发 manju:experts-changed，
 * 监听器（文件底部注册一次）负责刷新右栏「谁在干活」与快捷话术。
 */
let expertsCatRef = null
function expertsCat() {
  if (!expertsCatRef) {
    expertsCatRef = bindExpertsCat({
      api,
      el,
      toast,
      friendly,
      mode: 'drama',
      mount: () => $('#experts-panel-drama'),
    })
  }
  return expertsCatRef
}

/**
 * 设置 → 手机连接（短剧模式，2026-12-20）。实现与小说设置页共用 renderer/remote-ui.js；
 * 这里只传短剧这一侧的挂载点。后端是 core/main-remote.js 的 remote:* IPC。
 */
let remoteCatRef = null
function remoteCat() {
  if (!remoteCatRef) {
    remoteCatRef = bindRemoteCat({
      api,
      el,
      toast,
      friendly,
      mount: () => $('#remote-panel-drama'),
    })
  }
  return remoteCatRef
}

/**
 * 侧栏能力卡（目标 / 换人重跑 / 子任务树 / 清单 / 下一步建议 / 用量）。
 * 实现全在 renderer/cap-side.js，小说模式用同一份。
 *
 * 挂在这里而不是 boot 里就地写：openProject 会换项目，卡片要跟着换
 * （清单按项目存、建议按项目算），所以 refresh 由下面那个 effect 触发。
 */
let capSideRef = null
function capSide() {
  if (!capSideRef) {
    capSideRef = mountCapSide({
      api,
      el,
      toast,
      root: '#cap-side',
      project: () => state.project,
      projectId: () => state.project?.id || '',
      askText: (o) => askText(o),
      // 专家团队卡里点某位成员 → 盖在右栏上的成员界面（看他在干什么）
      openExpertMember: (memberId) => expertTeam()?.open(memberId),
    })
  }
  return capSideRef
}

/** 专家团成员界面（2026-12-19）：右栏「专家团队」卡里点某个专家时用的覆盖面板。 */
let expertTeamRef = null
function expertTeam() {
  if (expertTeamRef) return expertTeamRef
  expertTeamRef = installExpertTeam({
    api,
    aside: document.querySelector('#chat-pane'),
    getProjectId: () => state.project?.id || '',
  })
  return expertTeamRef
}

/**
 * 子智能体入口（用户 m36840）：Agent 栏标题行一个「子智能体 N」，点开是名单，
 * 点名字整栏切到那个子任务的界面，返回回主对话。只读，数据在 userdata/subagents/。
 */
let subAgentRef = null
function mountSubAgentBtn() {
  if (subAgentRef) return subAgentRef
  subAgentRef = installSubagents({
    aside: document.querySelector('#chat-pane'),
    header: document.querySelector('#chat-pane .pane-head .head-title'),
    getProjectId: () => state.project?.id || '',
    api,
  })
  return subAgentRef
}

function renderPersonalCat() {
  // 「外观」那一块已按用户要求删掉（深浅色入口留在左栏底部和设置页顶部），
  // 这里原来写 #theme-state 的两行随之作废。
  const sum = $('#agent-limits-sum')
  if (sum) {
    const al = agentLimitsOfConfig()
    sum.textContent = `${stepLimitText(al.maxSteps)}${al.autoContinue ? ` · 自动续 ${al.autoContinueRounds} 轮` : ' · 不自动续'}`
  }
  // 说明文本框：进页才填，避免用户正在打字时被重渲染覆盖
  const p = state.config?.personal || {}
  const box = $('#cfg-personal-prompt')
  if (box && document.activeElement !== box) {
    box.value = p.prompt || ''
    const cnt = $('#personal-prompt-count')
    if (cnt) cnt.textContent = `${box.value.length} / 20000`
  }
}

/**
 * 「实际生效」回显。传进来的可能是 net:get / net:save / net:test 三种返回之一，
 * 三种都带 effectivePolicy + diagnostics（save/test 还多一个 node.ok）。
 * 分行理由：代理这块最常见的坑是「设置页看着开了，实际全是直连」，
 * 光一句话不够，得把线路、白名单、被拒绝的那一路都摊开。
 */
function renderNetEffective(box, data) {
  if (!box) return
  const p = data?.effectivePolicy || null
  const diags = Array.isArray(data?.diagnostics) ? data.diagnostics
    : Array.isArray(data?.node?.diagnostics) ? data.node.diagnostics : []
  const rows = []
  const push = (k, v, cls = '') => rows.push(
    `<div class="ne-row"><span class="ne-k">${escIdentity(k)}</span><span class="ne-v ${cls}">${v}</span></div>`,
  )

  if (!p) {
    push('实际生效', '未知（主进程还没装过）', 'ne-warn')
  } else if (p.source === 'none' || (!p.httpProxy && !p.httpsProxy)) {
    push('实际生效', '直连（不走代理）')
  } else {
    const src = p.source === 'env' ? '系统环境变量' : '自定义'
    push('实际生效', `${escIdentity(src)}<br>http → <code>${escIdentity(p.httpProxy || '直连')}</code><br>https → <code>${escIdentity(p.httpsProxy || '直连')}</code>`)
  }
  push('直连白名单', p?.noProxy ? `<code>${escIdentity(p.noProxy)}</code>` : '（空）本机地址仍然直连')
  if (data?.node && data.node.ok === false) {
    push('服务端请求', `直连 —— ${escIdentity(data.node.error || '装不上')}`, 'ne-bad')
  }
  for (const d of diags) {
    // kind=rejected 的不会进 diagnostics；这里出现的一定是「这一路被拒了」
    push('被忽略', escIdentity(d.message || d.kind || ''), 'ne-bad')
  }
  box.innerHTML = rows.join('')
}

function renderNetworkCat() {
  const c = state.config || {}
  const u = $('#cfg-magpie-url')
  const k = $('#cfg-magpie-key')
  if (u) u.value = c.magpie?.baseUrl ?? ''
  if (k) k.value = c.magpie?.apiKey ?? ''

  // 代理三项：以主进程实际存的为准（net:get 会带回 effective/diagnostics），
  // 拿不到就退回 state.config，至少输入框不会是空的。
  const net = c.net || {}
  const setRadio = (mode) => {
    const r = document.querySelector(`input[name="net-mode"][value="${mode}"]`)
    if (r) r.checked = true
  }
  setRadio(['none', 'system', 'custom'].includes(net.mode) ? net.mode : 'none')
  const px = $('#cfg-net-proxy')
  if (px && document.activeElement !== px) px.value = net.proxy || ''
  const np = $('#cfg-net-no-proxy')
  if (np && document.activeElement !== np) np.value = net.noProxy || ''
  const mode = document.querySelector('input[name="net-mode"]:checked')?.value || 'none'
  const customRow = $('#net-custom-row')
  if (customRow) customRow.hidden = mode !== 'custom'
  const bypassRow = $('#net-bypass-row')
  if (bypassRow) bypassRow.hidden = mode === 'none'

  // 回显：异步拿一次真实策略，失败就静默（设置页不该因为一个只读请求弹错误）
  api.netGet?.().then((r) => {
    const d = r?.ok ? r.data : null
    if (!d) return
    const eb = $('#net-effective')
    if (eb) renderNetEffective(eb, d)
  }).catch(() => {})
}

/**
 * ══════════════════════════════════════════════════════════════
 * 设置页 · 照参考实现补的十类（通用 / 外观 / 快捷键 / Skill /
 * 开发者 / MCP / 个性化 / 网络 / 关于）
 *
 * 三条设计约定：
 *  1. 这些页的每个控件都**自己落盘**（改完立刻 patchCfg），不挂「保存设置」——
 *     因为「保存设置」收的是 collectSettingsPatch() 里那 16 个通道输入框，
 *     把外观这类开关也塞进去，用户没进过这一页就会拿空值把已存的设置抹掉。
 *  2. 进页才渲染（setSettingsCat 里挂钩子）：语言 22 格、Skill 清单、localStorage
 *     列表都要读数据，先渲染会白等一次 IPC。
 *  3. 主题色/字号/圆角走 <html> 的 inline style 覆盖变量，不改样式表；
 *     切换深浅色时变量重新算一遍，所以不会「一换模式就回出厂色」。
 * ══════════════════════════════════════════════════════════════
 */

/**
 * 语言清单：只做中文和英文。
 * 这套东西的产出物（剧本、台词、提示词）本来就是中文写的，界面语言再多也只是
 * 一堆没人切的按钮；两个够用，真要加语言再往这个数组里塞一行就行。
 * code 用 BCP-47，只存不翻译。
 */
const LANG_LIST = [
  { code: 'zh-CN', name: '简体中文', flag: '🇨🇳' },
  { code: 'en', name: 'English', flag: '🇺🇸' },
]

/** 主题色那 6 个圆点（第一个是参考实现的默认蓝）。 */
const THEME_SWATCHES = ['#409EFF', '#8B5CF6', '#E879A6', '#F0684A', '#F2A93B', '#2FA37A']

/**
 * 画布快捷键默认值现在搬到了 `renderer/hotkeys.js`（`HOTKEY_DEFAULTS`）——
 * 那份定义同时被画布自己用：按下去要真能干那件事，两边不能各存一份，
 * 否则改了一个动作名另一个就对不上了。这里只是转出来给设置页用。
 */

/* ── 颜色工具：从一个主色推出 accent-2 / accent-soft / accent-line ── */
function hexToRgb(hex) {
  const h = String(hex || '').replace('#', '')
  if (!/^[0-9a-f]{6}$/i.test(h)) return null
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) }
}
const rgbHex = (r, g, b) =>
  '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')
/** 往白里掺（amount 0-1）。深色主题下用同一套算法会偏亮，所以软色按主题分开掺。 */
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
 * 把 ui.* 里的外观三件套真正作用到界面上。
 *
 * themeMode 是「用户想怎样」（light/dark/system），data-theme 是「现在是什么」——
 * 两个值分开存，跟随系统时用户切系统主题，界面能自己跟着变，但偏好不被改写。
 */
function applyAppearance(ui = {}) {
  const root = document.documentElement
  const mode = ['light', 'dark', 'system'].includes(ui.themeMode) ? ui.themeMode : 'system'
  const sysDark = Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
  const dark = mode === 'dark' || (mode === 'system' && sysDark)
  root.dataset.theme = dark ? 'dark' : 'light'
  // 深浅色记忆仍写 localStorage：theme-boot.js 靠它压住首帧闪烁
  try { localStorage.setItem(THEME_KEY, root.dataset.theme) } catch { /* 隐私模式 */ }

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

  // 字号：全站都是 px，改 root font-size 没用；zoom 能把界面连同文字一起等比放大。
  // 80%–140% 两个模式统一；优先读 zoom，老配置只有 fontScale 也能接上。
  const fsPct = Number(ui.zoom) || Math.round((Number(ui.fontScale) || 1) * 100) || 100
  const fs = fsPct / 100
  root.style.zoom = Math.abs(fs - 1) < 0.001 ? '' : String(fs)
}

/** 读一次配置并应用外观；配置还没拉到就先按 localStorage 走。 */
function applyAppearanceFromConfig() {
  const ui = state.config?.ui || {}
  applyAppearance(ui)
}

/* ── 通用设置：语言 / 外观 / 开关组 / 快捷键 ── */
let ffmpegAutoTested = false
function renderGeneralCat() {
  const ui = state.config?.ui || {}

  // 语言网格
  const grid = $('#lang-grid')
  if (grid) {
    grid.innerHTML = ''
    const cur = ui.language || 'zh-CN'
    const follow = el('button', 'lang-follow')
    follow.type = 'button'
    follow.innerHTML =
      '<svg class="lf-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg>' +
      '<span class="lf-text"><b>跟随系统</b><span>简体中文</span></span>'
    const followDot = el('span', 'lc-dot')
    follow.appendChild(followDot)
    follow.classList.toggle('on', cur === 'system')
    follow.onclick = () => {
      patchCfg({ ui: { language: 'system' } }, '语言')
      renderGeneralCat()
    }
    grid.appendChild(follow)

    for (const L of LANG_LIST) {
      const b = el('button', 'lang-card')
      b.type = 'button'
      b.appendChild(el('span', 'lc-flag', L.flag))
      b.appendChild(el('span', 'lc-name', L.name))
      b.appendChild(el('span', 'lc-dot'))
      b.classList.toggle('on', cur === L.code)
      b.onclick = () => {
        patchCfg({ ui: { language: L.code } }, '语言')
        renderGeneralCat()
      }
      grid.appendChild(b)
    }
  }

  // 外观模式三卡
  const cards = $('#mode-cards')
  if (cards) {
    const mode = ui.themeMode || 'system'
    for (const b of cards.querySelectorAll('.mode-card')) {
      b.classList.toggle('on', b.dataset.mode === mode)
    }
  }

  // 主题色
  const sw = $('#swatches')
  if (sw) {
    const cur = String(ui.themeColor || '').toLowerCase()
    for (const b of sw.querySelectorAll('.sw')) {
      b.classList.toggle('on', String(b.dataset.color || '').toLowerCase() === cur)
    }
  }
  const cval = $('#theme-color-val')
  if (cval) cval.textContent = (ui.themeColor || '#409EFF').toUpperCase()
  const pick = $('#theme-color-pick')
  if (pick && hexToRgb(ui.themeColor)) pick.value = ui.themeColor

  // 两个滑杆：值 + 进度色（CSS 里 --fill 决定轨道左侧那段）
  const fsEl = $('#font-scale')
  const pct = Number(ui.zoom) || Math.round((Number(ui.fontScale) || 1) * 100) || 100
  if (fsEl) {
    fsEl.value = String(pct)
    fsEl.style.setProperty('--fill', `${((pct - 85) / (125 - 85)) * 100}%`)
  }
  const fsVal = $('#font-scale-val')
  if (fsVal) fsVal.textContent = `${pct}%`

  const rdEl = $('#ui-radius')
  const rd = Number.isFinite(Number(ui.radius)) ? Number(ui.radius) : 8
  if (rdEl) {
    rdEl.value = String(rd)
    rdEl.style.setProperty('--fill', `${(rd / 20) * 100}%`)
  }
  const rdVal = $('#radius-val')
  if (rdVal) rdVal.textContent = `${rd} px`

  // 开关组
  const setChk = (sel, v) => { const n = $(sel); if (n) n.checked = Boolean(v) }
  setChk('#cfg-launch-anim', ui.launchAnimation !== false)
  setChk('#cfg-agent-notify', ui.agentNotify !== false)
  setChk('#cfg-library-expanded', Boolean(ui.libraryExpanded))
  setChk('#cfg-board-composite', ui.boardComposite !== false)
  setChk('#cfg-edge-anim', ui.edgeAnimation !== false)
  const eh = $('#cfg-edge-highlight')
  if (eh) eh.value = ui.edgeHighlight || 'theme'
  const dOpen = $('#btn-default-open')
  if (dOpen) dOpen.textContent = ui.defaultOpen === 'settings' ? '设置' : (ui.defaultOpen || '设置')

  // ffmpeg 路径：把存着的值填回去，并顺手试一次 —— 用户打开这一页就该看见
  // 「现在到底能不能用、用的是哪一个」，而不是自己去点才知道。
  // 只自动试一次：这一页会因为切语言、改主题色被反复重画，每次都起一个进程太浪费。
  const ffInput = $('#cfg-ffmpeg-path')
  const ffPath = String(state.config?.ffmpeg?.path || '')
  if (ffInput && document.activeElement !== ffInput) ffInput.value = ffPath
  if ($('#cfg-ffmpeg-state') && !ffmpegAutoTested) {
    ffmpegAutoTested = true
    testFfmpegPath()
  }

  renderHotkeys()
}

/** 快捷键表：ui.hotkeys 里存自定义覆盖，没存的用默认。 */
function renderHotkeys() {
  const box = $('#hotkey-grid')
  if (!box) return
  const custom = state.config?.ui?.hotkeys || {}
  // 用画布自己那份解析结果来画表：表上写「Ctrl+G」而画布不认，是最糟的一种谎。
  // conflict 是「两条抢同一个键」—— 被抢的那条画布不会执行，得让人看见。
  const table = resolveBindings(HOTKEY_DEFAULTS, custom)
  const droppedBy = new Map()
  for (const c of table.conflict) droppedBy.set(c.drop, c.keep)
  const labelOf = (key) => HOTKEY_DEFAULTS.find((h) => h.key === key)?.label || key
  box.innerHTML = ''
  for (const h of HOTKEY_DEFAULTS) {
    const row = el('div', 'hk-row')
    row.dataset.hk = h.key
    const name = el('div', 'hk-name')
    name.appendChild(el('b', null, h.label))
    if (h.desc) name.appendChild(el('span', null, h.desc))
    // 被别人的键位抢掉：说清是谁抢的，否则用户按下去没反应只会以为坏了
    if (droppedBy.has(h.key)) {
      name.appendChild(el('span', 'hk-warn', `被「${labelOf(droppedBy.get(h.key))}」占用，这条不生效`))
    }
    row.appendChild(name)

    const keys = el('div', 'hk-keys')
    const cur = custom[h.key]
    if (cur === '') {
      row.classList.add('unbound')
      keys.textContent = '未绑定'
    } else if (Array.isArray(cur) && cur.length) {
      // 自定义：一个组合，用 + 连
      cur.forEach((k, i) => {
        if (i) keys.appendChild(el('span', 'hk-plus', '+'))
        keys.appendChild(el('span', 'hk-key', k))
      })
    } else if (h.keys?.length) {
      h.keys.forEach((combo, ci) => {
        if (ci) keys.appendChild(el('span', 'hk-sep', '/'))
        combo.forEach((k, i) => {
          if (i) keys.appendChild(el('span', 'hk-plus', '+'))
          keys.appendChild(el('span', 'hk-key', k))
        })
      })
    } else {
      // 手势类（按住拖 / 双指 / 中键）没有键位可录，只能写说明 —— 但它同样是
      // 真功能，所以不进 unbound（unbound 的意思是「这条关掉了」）。
      if (h.gesture) {
        keys.textContent = h.note || '手势'
      } else {
        row.classList.add('unbound')
        keys.textContent = h.note || '无需按键'
      }
    }
    row.appendChild(keys)
    box.appendChild(row)
  }
}

/* ── Skill 页 ── */
/** 当前这一屏 skill 卡片的控制器（删除模式 / 选中集合都在它身上）。 */
let skillPanesCtl = null
/** 删除模式开关。跟「启用/停用」是两套状态：这边只决定「点卡片算不算选中」。 */
let skillDelMode = false

function paintSkillDelUi() {
  const del = $('#btn-skill-del')
  const ok = $('#btn-skill-del-ok')
  if (del) del.textContent = skillDelMode ? '退出' : '删除'
  if (ok) {
    ok.hidden = !skillDelMode
    ok.textContent = '确定'
  }
}

/** 选中数挂在「确定」上，省一行提示，也让人看得见自己选了几个。 */
function paintSkillPickCount(n) {
  const ok = $('#btn-skill-del-ok')
  if (ok && skillDelMode) ok.textContent = n ? `确定 (${n})` : '确定'
}
/**
 * 一个 Skill 的启用开关（小说模式那边有一个同样的，两处各留一份是因为
 * 这两个渲染器不共享模块 —— 共用一份要先拆出一个公共 js，收益不如成本）。
 *
 * 关掉不等于卸载：文件还在、导出的包里照旧带着它，只是 Agent 读不到。
 * 先改界面再发请求（开关等一个来回才动很难受），失败了翻回去并报错。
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
    const r = await api.skillSetEnabled(s.dir || s.name, want, mode).catch(() => null)
    if (!r?.ok) {
      box.checked = !want
      word.textContent = !want ? '启用' : '停用'
      if (row) row.classList.toggle('is-off', want)
      return toast(r?.error || '没改成', 'error')
    }
    toast(want ? `「${s.name || s.dir}」已启用` : `「${s.name || s.dir}」已停用`)
    onChange?.()
  }
  wrap.appendChild(box)
  wrap.appendChild(word)
  return wrap
}

async function renderSkillCat() {
  const box = $('#skill-list')
  const st = $('#skill-status')
  if (!box) return
  if (st) st.textContent = '读取中…'
  const r = await api.skillList().catch((e) => ({ ok: false, error: friendly(e) }))
  box.innerHTML = ''
  if (!r?.ok) {
    if (st) st.textContent = r?.error || '读不到 Skill 清单'
    return
  }
  const list = r.data || []
  // 顺序交给后端：core/agent/skills.js 已经按「优先级 → 模式相关度 → 名字」排好，
  // 界面只按分区重新分组。原来这里按名字 A-Z 重排，会把「设为优先」的那一个压回中间，
  // 界面和 Agent 的 Skill 目录就对不上了（2026-12-24 加分区时改的）。
  const cr = await api.skillCategories?.('drama').catch(() => null)
  const categories = cr?.ok ? cr.data || [] : []
  if (st) st.textContent = list.length
    ? `${list.length} 个已安装${list.some((s) => s.enabled === false) ? `（${list.filter((s) => s.enabled === false).length} 个已停用）` : ''}`
    : '还没装 Skill'
  if (!list.length) {
    box.appendChild(el('div', 'ls-empty', 'skills/ 里一个 SKILL.md 都没有。点「安装 Skill」选一个 .md 或 Skill 包 .json。'))
    return
  }
  // 两栏：通用 / 短剧专用；栏内再按种类分区（renderer/skill-panes.js，与小说侧共用一份实现）。
  skillPanesCtl = renderSkillPanes({
    box,
    list,
    mode: 'drama',
    api,
    categories,
    reload: renderSkillCat,
    hooks: { toast, skillSwitch, askText, downloadText, onPick: paintSkillPickCount },
  })
  // 重新渲染会把卡片换成新的，删除模式要跟着恢复（不然点「刷新」就掉出来了）
  skillPanesCtl?.setDeleteMode(skillDelMode)
}

/* ── 插件市场 ── */
/**
 * 插件清单 + 安装/启停/卸载。
 *
 * 列表按类型分组渲染，禁用的压暗但仍显示 —— 用户要能看到「我装过但它现在不干活」，
 * 而不是装完就消失。读失败（loadError）的卡片也保留：文件坏了比文件不存在更值得知道。
 */
const PLUGIN_TYPE_LABEL = { node: '节点', tool: '工具', ext: '扩展', skill: 'Skill', agent: 'Agent' }

async function renderPluginCat() {
  const box = $('#plugin-list')
  const st = $('#plugin-status')
  if (!box) return
  if (st) st.textContent = '读取中…'
  box.innerHTML = ''

  // 这一页只列**文件型插件**（plugins/<类型>/ 里的 .tool.js / .umd.js / .ext.js / .agent.zip）。
  //
  // MCP 服务是另一回事：它不在这台机器的 plugins 目录里，而是一条要 spawn 的命令，
  // 配置在 config.json 的 mcp.servers，有自己的启停、自己的鉴权、自己的「测」。
  // 曾经为了让人「看得见装了什么」把两份清单混在这一页，结果是两页重复列同一批东西，
  // 而且 MCP 那行点开没有设置项 —— 看着像插件坏了。各归各页。
  const pr = await api.pluginList().catch((e) => ({ ok: false, error: friendly(e) }))
  if (!pr?.ok) {
    if (st) st.textContent = pr?.error || '读不到插件清单'
    return
  }
  const files = (pr.data || []).filter((p) => p.type !== 'skill') // skill 归 Skill 页

  // 每一行都要能说清「Agent 用不用得上」。tool 是唯一能被 Agent 直接调的
  // （core/plugin-runtime.js 只加载 tool），其余三类是给画布/界面用的，
  // 混在一起说「装好了」会让人以为 Agent 也能调它们。
  const CALLABLE = new Set(['tool'])

  const onFiles = files.filter((p) => p.enabled).length
  if (st) {
    const callable = files.filter((p) => CALLABLE.has(p.type) && p.enabled).length
    st.textContent = files.length
      ? `${files.length} 个插件（${onFiles} 启用${callable ? `，其中 ${callable} 个 Agent 能调` : '，没有 Agent 能调的'}）`
      : '还没装文件型插件'
  }
  if (!files.length) {
    box.appendChild(
      el('div', 'ls-empty', 'plugins/ 里还没有插件。点「从文件安装」或「从网址安装」——类型会按文件名自动判断；也可以去「插件市场」一键装。'),
    )
    const tip = el('div', 'ls-empty', '')
    tip.style.marginTop = '6px'
    const a = el('a', 'link-inline', '去「MCP」页看已连的服务 →')
    a.href = '#'
    a.onclick = (e) => {
      e.preventDefault()
      openSettingsAt('mcp')
    }
    tip.appendChild(a)
    box.appendChild(tip)
    return
  }

  // 文件型插件（MCP 服务在「MCP」页，不在这里）
  if (files.length) {
    box.appendChild(el('div', 'plugin-group', `文件插件 · ${files.length} 个`))
    for (const p of files) {
      const row = el('div', `plugin-row${p.enabled ? '' : ' off'}`)
      row.appendChild(el('span', 'pl-type', PLUGIN_TYPE_LABEL[p.type] || p.type))
      row.appendChild(el('span', 'pl-name', p.displayName || p.name))
      row.appendChild(el('span', 'pl-ver', p.version || ''))
      // 「Agent 能调」只对 tool 成立。这条标记不能省：用户装完一个 .umd.js
      // 之后去问 Agent「用它帮我干点事」，Agent 会说没有 —— 得让人在这里
      // 就看出差别，而不是等到对话里才发现。
      row.appendChild(
        el(
          'span',
          `pl-can${CALLABLE.has(p.type) && p.enabled ? ' on' : ''}`,
          CALLABLE.has(p.type) ? (p.enabled ? 'Agent 可调' : '停用中') : '不进 Agent',
        ),
      )
      if (p.loadError) row.appendChild(el('span', 'pl-err', `读不出来：${p.loadError}`))
      else row.appendChild(el('span', 'pl-desc', p.description || ''))
      // 点名字进详情：调这个插件自己的设置（它没声明设置项就只显示身份信息）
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
        const rr = await api.pluginSetEnabled(p.type, p.fileName || p.name, !p.enabled).catch((e) => ({ ok: false, error: friendly(e) }))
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
        const rr = await api.pluginUninstall(p.type, p.fileName || p.name).catch((e) => ({ ok: false, error: friendly(e) }))
        if (!rr?.ok) return toast(rr?.error || '卸载失败', 'error')
        toast('已卸载')
        await renderPluginCat()
      }
      tools.appendChild(del)
      row.appendChild(tools)
      box.appendChild(row)
    }
  }
}

/**
 * 一个插件的设置详情（点清单里的名字或「设置」按钮）。
 *
 * 表单不写死：控件由插件在元数据里声明的 configRules 生成（后端 normalizeConfigRules
 * 已经把认不出的类型降级成 text、把没有选项的 select 降级成 text）。
 * 插件没声明设置项时给一句话 + 它的身份信息，不硬造控件（用户原话：点进去就是空白）。
 */
async function renderPluginDetail(type, name) {
  const box = $('#plugin-detail')
  if (!box) return
  box.hidden = false
  box.innerHTML = ''
  box.appendChild(el('div', 'pd-loading', '读取中…'))

  const r = await api.pluginConfigGet(type, name).catch((e) => ({ ok: false, error: friendly(e) }))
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
  // 外部宿主格式的节点/扩展：装得上、配得了，但界面本体要对方的运行时才画得出来。
  // 不写这句话，用户会以为「装完了却没反应」是坏了。
  if (d.external && d.type === 'node') {
    box.appendChild(el('p', 'pd-note', '外部格式的画布节点：参数可以在这里调，但节点界面要对方的画布运行时（Vue + 节点图）才渲染得出来，本机还没装它 —— 所以现在能装、能配、能在清单里看到，画布上暂时不会出现这个节点。'))
  }
  if (d.external && d.type === 'ext') {
    box.appendChild(el('p', 'pd-note', '外部格式的扩展：作用是按文件后缀接管编辑器。本宿主暂时没有这个扩展点，所以它能装、能配、能在清单里看到，但不会真的接管打开的文件。'))
  }
  if (d.loadError) box.appendChild(el('p', 'pd-err', `元数据读不出来：${d.loadError}`))

  if (!d.hasForm) {
    // 外部格式的插件没声明参数很常见（字段都是它自己的运行时状态），别再说「装上就能用」。
    box.appendChild(el('p', 'hint pd-empty', d.external
      ? '这个插件没有声明可调的参数。'
      : '这个插件没有声明任何设置项，装上就能用，没有可调的东西。'))
    return
  }

  const form = el('div', 'pd-form')
  const inputs = {}
  for (const rule of d.rules) {
    const line = el('label', 'pd-line')
    // 挂上 key，脚本/调试时能按 data-key 精确找到某一行，不用靠 label 文字匹配。
    line.dataset.key = rule.key
    const lb = el('span', 'pd-label', rule.label + (rule.required ? ' *' : ''))
    line.appendChild(lb)
    let ctl
    if (rule.type === 'boolean') {
      ctl = el('input')
      ctl.type = 'checkbox'
      ctl.checked = Boolean(d.values[rule.key])
    } else if (rule.type === 'select') {
      ctl = el('select')
      for (const o of rule.options) {
        const opt = el('option', null, o.label)
        opt.value = o.value
        ctl.appendChild(opt)
      }
      ctl.value = String(d.values[rule.key] ?? '')
    } else if (rule.type === 'number') {
      ctl = el('input')
      ctl.type = 'number'
      if (rule.min !== undefined) ctl.min = String(rule.min)
      if (rule.max !== undefined) ctl.max = String(rule.max)
      ctl.value = String(d.values[rule.key] ?? '')
    } else {
      ctl = el('input')
      ctl.type = rule.type === 'password' ? 'password' : 'text'
      if (rule.placeholder) ctl.placeholder = rule.placeholder
      ctl.value = String(d.values[rule.key] ?? '')
    }
    ctl.className = 'pd-input'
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
    const rr = await api.pluginConfigSave(d.type, d.name, values).catch((e) => ({ ok: false, error: friendly(e) }))
    save.disabled = false
    if (!rr?.ok) return toast(rr?.error || '存不下', 'error')
    toast('设置已保存')
    renderPluginDetail(d.type, d.name)
  }
  bar.appendChild(save)
  box.appendChild(bar)
}

/** 安装时只用「是否强制」—— 类型由主进程按文件名判（core/plugins.js guessType）。 */
function pluginInstallOpts() {
  const force = Boolean($('#plugin-force')?.checked)
  return { type: '', force }
}

/** 装完统一收尾：报结果、刷新清单。失败就把主进程给的人话原样显示。 */
async function afterPluginInstall(promise, what) {
  const st = $('#plugin-status')
  if (st) st.textContent = `${what}…`
  const r = await promise.catch((e) => ({ ok: false, error: friendly(e) }))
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

function bindPluginCat() {
  const refresh = $('#btn-plugin-refresh')
  if (refresh) refresh.onclick = () => renderPluginCat().catch(() => {})
  const file = $('#btn-plugin-file')
  if (file) {
    file.onclick = () => {
      const { force } = pluginInstallOpts()
      afterPluginInstall(api.pluginInstallFile('', { force }), '安装')
    }
  }
  const url = $('#btn-plugin-url')
  if (url) {
    url.onclick = async () => {
      const { force } = pluginInstallOpts()
      const addr = await askText({
        title: '从网址安装插件',
        desc: '给一个 http(s) 直链（.umd.js / .tool.js / .ext.js / .agent.zip / .md / .zip）。类型按文件名自动判断，最多跟 5 次重定向，30 秒超时。',
        value: '',
        placeholder: 'https://example.com/xxx.tool.js',
      })
      if (!addr) return
      const clean = String(addr).trim()
      // 2026-12-06 审计：原来是「给了地址就直接下载 + 装 + 生效」，中间不给用户看任何东西。
      // 插件是能读项目、能联网的代码，至少得先让人看清「它叫什么、谁写的、它自己说自己是干什么的」
      // 再决定装不装。所以先要一份预览（只下载、只校验、不写盘），确认了才真装。
      const st = $('#plugin-status')
      if (st) st.textContent = '正在下载、核对…'
      const pv = await api.pluginInspectUrl('', clean).catch((e) => ({ ok: false, error: friendly(e) }))
      if (st) st.textContent = ''
      if (!pv?.ok) return toast(pv?.error || '下载不下来，或者这个文件不是插件', 'error')
      const d = pv.data || {}
      const kb = d.bytes ? `${(d.bytes / 1024).toFixed(1)} KB` : '大小不明'
      const lines = [
        `文件：${d.fileName || ''}`,
        `类型：${d.type || ''}${d.zipped ? '（压缩包，装完才能看到里面有什么）' : ''}`,
        `大小：${kb}`,
        `地址：${d.url || clean}`,
      ]
      if (d.displayName || d.name) lines.splice(0, 0, `名称：${d.displayName || d.name} ${d.version || ''}`.trim())
      if (d.author) lines.push(`作者：${d.author}`)
      if (d.description) lines.push(`它自己说：${d.description}`)
      if (d.metaError) lines.push(`⚠ ${d.metaError}`)
      // 2026-12-06 审计（R31）：它自己会干什么，摊在确认框里，不藏在日志。
      if (Array.isArray(d.notices) && d.notices.length) {
        lines.push('')
        lines.push('这个插件会做下面这些事（软件只是把代码里出现的写法列出来，不保证完整）：')
        for (const n of d.notices) lines.push(`· ${n.why}`)
      }
      const ok = await askConfirm({
        title: '先看看要装的是什么',
        desc: `${lines.join('\n')}\n\n插件装上就能读你的项目、能联网。上面这些是它自己声明的，软件没法替你保证它是安全的。`,
        okText: '确认安装',
        cancelText: '算了',
        danger: true,
      })
      if (!ok) return
      afterPluginInstall(api.pluginInstallUrl('', clean, { force, token: d.token }), '安装')
    }
  }
}

/* ── 插件市场：索引驱动的一键安装 ─────────────────────────────
 *
 * 「市场」没有服务器，所以它不假装有：一份 JSON 索引列着有哪些插件、各自
 * 的类型和来源（仓库内路径或 http(s) 直链），点「安装」就走和插件页完全
 * 相同的校验 + 原子落盘。索引可以换（拉一个地址 / 粘一段 JSON），换掉的
 * 那份落在 <数据根>/plugins/market.json，重启还在。
 *
 * 列表只在内存里留一份（state.market），因为筛选/搜索要反复重画：
 * 每次点类型 chip 都重新 IPC 一遍既慢又会让搜索框丢焦点。
 */
const MARKET_TYPE_LABEL = PLUGIN_TYPE_LABEL
let marketState = { items: [], types: [], type: '', q: '', source: '', error: '', name: '', updated: '' }

/**
 * 市场界面本体在同构模块 `market-ui.js` 里（小说模式共用同一份），
 * 这里只负责造一次视图并把本文件的 el / toast / 确认框递进去。
 */
let marketView = null
function ensureMarketView() {
  if (marketView) return marketView
  marketView = createMarketView({ api, el, toast, askConfirm, friendly })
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

  // 状态行：索引来源 + 命中数。索引读坏时把 error 显出来（用户得知道自己在看内置那份）
  //
  // 已装的不列出来（filterMarket 里滤掉了），但数字要说清楚，否则
  // 「3 / 5 个插件」会让人以为漏了两条。所以拆成「可装 N 个 · 已装 M 个」。
  const parts = []
  if (marketState.error) parts.push(marketState.error)
  else if (marketState.source === 'local') parts.push(`自定义索引${marketState.name ? ` · ${marketState.name}` : ''}`)
  else parts.push('内置索引')
  const installedN = items.filter((it) => it.installed).length
  parts.push(`可装 ${shown.length} 个`)
  if (installedN) parts.push(`已装 ${installedN} 个（不列在这里）`)
  if (st) st.textContent = parts.join(' · ')

  // 类型 chips：只列索引里真有货的类型 + 一个「全部」
  if (chips) {
    chips.innerHTML = ''
    const all = el('button', 'mt-chip', '全部')
    all.classList.toggle('on', !marketState.type)
    all.onclick = () => { marketState.type = ''; paintMarket() }
    chips.appendChild(all)
    for (const t of marketState.types) {
      const b = el('button', 'mt-chip', MARKET_TYPE_LABEL[t] || t)
      b.classList.toggle('on', marketState.type === t)
      b.onclick = () => { marketState.type = marketState.type === t ? '' : t; paintMarket() }
      chips.appendChild(b)
    }
  }

  box.innerHTML = ''
  if (!items.length) {
    box.appendChild(el('div', 'market-empty', '这份索引里没有插件。把插件仓库的索引地址粘到上面点「拉取索引」，或者把索引 JSON 直接粘贴进来（格式见 README 或 market 目录下的示例）。'))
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
  head.appendChild(el('span', 'mk-type', MARKET_TYPE_LABEL[it.type] || it.type))
  head.appendChild(el('span', 'mk-name', it.displayName || it.name))
  if (it.version) head.appendChild(el('span', 'mk-ver', it.version))
  if (it.installed && !it.upgradable) head.appendChild(el('span', 'mk-badge', `已装 ${it.installedVersion || ''}`.trim()))
  if (it.upgradable) head.appendChild(el('span', 'mk-badge up', `可升级 ${it.installedVersion} → ${it.version}`))
  // 索引给了 sha256 = 发布方对内容负责，装上之前一定会核一遍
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
    const r = await api.marketInstall(it.id, { force }).catch((e) => ({ ok: false, error: friendly(e) }))
    btn.disabled = false
    btn.textContent = it.installed && !it.upgradable ? '重装' : (it.upgradable ? '升级' : '安装')
    if (!r?.ok) return toast(r?.error || '装不上', 'error')
    toast(`装好了：${r.data?.displayName || r.data?.name || it.name} ${r.data?.version || ''}`)
    await renderMarketCat()
  }
  acts.appendChild(btn)
  card.appendChild(acts)
  return card
}

function bindMarketCat() {
  // 开发者文档：设置页不再就地渲染，点这个链接去浏览器看（文档站由主进程现生成，
  // 每次点击重写一遍 —— 改了 docs/ 里的 md，再点一次就是新的）
  const docLink = $('#btn-doc-web')
  if (docLink) {
    docLink.onclick = async (ev) => {
      ev.preventDefault()
      const r = await api.docOpenWeb().catch((e) => ({ ok: false, error: friendly(e) }))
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
        desc: '整份索引的 JSON（{"items":[...]}）。只认 node / tool / ext / skill / agent 五种类型，file 必须在 market/ 下。',
        value: '',
        placeholder: '{"items":[{"id":"x","type":"tool","name":"x","version":"1.0.0","file":"market/x.tool.js"}]}',
        multiline: true,
      })
      if (!txt) return
      const r = await api.marketSetIndex({ raw: String(txt) }).catch((e) => ({ ok: false, error: friendly(e) }))
      if (!r?.ok) return toast(r?.error || '这份 JSON 用不了', 'error')
      toast(`索引已换：${(r.data?.index?.items || []).length} 个插件`)
      await renderMarketCat()
    }
  }
  // 搜索框的 oninput 由 marketplace 模块自己绑（它要维护页签/类型筛选后的重画）
}


/* ── Agent 预设：卡片排列，点开一张改人设 ─────────────────────
 *
 * 卡片而不是列表，因为每张卡要装下「名字 + 一句说明 + 人设正文」，正文是几百上千字，
 * 列表行塞不下。点卡片头展开正文编辑区，收起时只显示前两行摘要。
 *
 * 内置两张（制作 Agent / 剪辑师）不许删：state.who 只有 maker / editor 两套循环，
 * 删了「制作 Agent」这张脸，全链路就没入口了。用户预设随便加删。
 */
/**
 * Agent 预设页：分三块画 —— 短剧 Agent、小说 Agent、通用 Agent。
 *
 * 为什么分块而不是平铺：几个预设各用各的 active（主进程 activeByRunner），
 * 平铺在一起时「在用」徽章只能标一个，人会以为选了小说家短剧就没 Agent 了。
 * 分块之后每块各自标各自的「在用」，跟实际行为对得上。
 *
 * 「通用」那块是**一份记录、两个模式共用**：scope === 'any' 的预设不绑死循环，
 * 跑到哪个项目里就用那个项目自己的循环。所以它在短剧那边改了人设，小说这边看到
 * 的就是改过的 —— 这正是「互通的」要的效果，不用两份对着同步。
 */
async function renderPresetCat() {
  const st = $('#preset-status')
  if (st) st.textContent = '读取中…'
  const data = await loadPresets()
  const items = data.items || []
  const byRunner = data.byRunner || {}
  // 短剧模式当前选中的专家包（loadPresets 里刚拉过 state.experts）。
  const exDrama = (state.experts?.items || []).find((x) => x.id === state.experts?.active) || null
  const effByRunner = exDrama ? { ...byRunner, maker: '', editor: '' } : byRunner

  const dramaBox = $('#preset-cards-drama')
  const novelBox = $('#preset-cards-novel')
  const anyBox = $('#preset-cards-any')
  for (const b of [dramaBox, novelBox, anyBox]) if (b) b.innerHTML = ''

  // 老数据没有 scope，只有 runner —— 按 runner 推归属，跟主进程 scopeOf 同一套规则
  const scopeOf = (p) => {
    const s = String(p.scope || '')
    if (s === 'any' || s === 'maker' || s === 'editor' || s === 'novel') return s
    return p.runner === 'novel' ? 'novel' : p.runner === 'editor' ? 'editor' : 'maker'
  }
  const drama = items.filter((p) => {
    const sc = scopeOf(p)
    return sc === 'maker' || sc === 'editor'
  })
  const novel = items.filter((p) => scopeOf(p) === 'novel')
  const any = items.filter((p) => scopeOf(p) === 'any')

  if (st) {
    const nameOf = (id) => (items.find((p) => p.id === id) || {}).name || '（没选）'
    // 专家包激活时短剧预设不生效（专家优先）：状态行说清楚谁在干活。
    st.textContent = exDrama
      ? `${items.length} 个预设 · 短剧当前用专家包「${exDrama.name}」（预设暂不生效）· 小说用「${nameOf(byRunner.novel)}」`
      : `${items.length} 个预设 · 短剧用「${nameOf(byRunner.maker)}」· 小说用「${nameOf(byRunner.novel)}」`
  }

  // 专家包激活时，短剧这一侧的预设卡片别再标「在用」（点了「用这个」会自动清掉专家包）。
  paintPresetBlock(dramaBox, drama, effByRunner, '短剧这一侧还没读到预设。点右上角「刷新」再试一次。')
  paintPresetBlock(novelBox, novel, byRunner, '小说这一侧还没读到预设。点右上角「刷新」再试一次。')
  paintPresetBlock(anyBox, any, byRunner, '还没有通用预设。点右上角「＋ 加一个」，或者刷新看看。')
}

/** 画一块预设卡（短剧 / 小说 / 通用各调一次）。 */
function paintPresetBlock(box, items, byRunner, emptyText) {
  if (!box) return
  if (!items.length) {
    box.appendChild(el('div', 'ls-empty', emptyText))
    return
  }
  for (const p of items) {
    // 通用预设没有自己的 runner：短剧和小说两边只要有一个指着它，就算「在用」
    const sc = p.scope === 'any' ? 'any' : p.runner
    const isActive =
      sc === 'any'
        ? byRunner.maker === p.id || byRunner.novel === p.id
        : (byRunner[p.runner] || '') === p.id
    const card = el('div', `preset-card${isActive ? ' active' : ''}`)
    const head = el('div', 'pc-head')
    head.appendChild(el('span', 'pc-name', p.name))
    // 标签写「哪套循环」，不是「哪个模式」：维护者借用项目自己的循环跑，但干的不是制作的事，
    // 只写「制作循环」会让人以为它还能出图。flavor / scope 优先。
    const loopLabel =
      p.flavor === 'maintain'
        ? '维护'
        : p.flavor === 'tomato-publish'
          ? '番茄发布'
        : sc === 'any'
          ? '通用'
          : p.runner === 'editor'
            ? '剪辑循环'
            : p.runner === 'novel'
              ? '写作循环'
              : '制作循环'
    head.appendChild(el('span', 'pc-runner', loopLabel))
    if (p.builtin) head.appendChild(el('span', 'pc-badge', '内置'))
    if (isActive) head.appendChild(el('span', 'pc-badge on', '在用'))
    card.appendChild(head)
    if (p.description) card.appendChild(el('div', 'pc-desc', p.description))

    // 展开区：人设正文（就是 prompts/<promptFile>.md 里 SYSTEM 段的内容）
    const body = el('div', 'pc-body')
    body.hidden = true
    const ta = el('textarea', 'pc-prompt')
    ta.rows = 12
    ta.value = p.prompt || ''
    ta.placeholder = '这里是人设正文：写这位 Agent 是谁、怎么说话、先干什么后干什么。留空就等于用内置那份。'
    body.appendChild(ta)
    const bar = el('div', 'row pc-actions')
    const save = el('button', 'btn mini', '保存人设')
    save.onclick = async () => {
      save.disabled = true
      const r = await api.presetUpdate(p.id, { prompt: ta.value }).catch((e) => ({ ok: false, error: friendly(e) }))
      save.disabled = false
      if (!r?.ok) return toast(r?.error || '存不下', 'error')
      toast('人设已保存，下一轮对话生效')
      await renderPresetCat()
      await loadPresets()
      syncWhoSwitch()
    }
    bar.appendChild(save)
    if (!p.builtin) {
      const del = el('button', 'btn ghost mini', '删掉这个预设')
      del.onclick = async () => {
        const ok = await askConfirm({
          title: '删掉预设',
          desc: `确定删掉「${p.name}」吗？它的人设文件 prompts/${p.promptFile}.md 会一起删掉。正在做的项目不受影响。`,
          okText: '删掉',
        })
        if (!ok) return
        const r = await api.presetRemove(p.id).catch((e) => ({ ok: false, error: friendly(e) }))
        if (!r?.ok) return toast(r?.error || '删不掉', 'error')
        toast('已删掉')
        await loadPresets()
        await renderPresetCat()
        syncWhoSwitch()
      }
      bar.appendChild(del)
    }
    body.appendChild(bar)
    card.appendChild(body)

    // 卡片头：点一下展开/收起；右侧两个动作
    const acts = el('div', 'pc-tools')
    if (!isActive) {
      const use = el('button', 'btn ghost mini', '用这个')
      use.onclick = async (e) => {
        e.stopPropagation()
        await selectPreset(p.id)
        await renderPresetCat()
      }
      acts.appendChild(use)
    }
    const fold = el('button', 'btn ghost mini', '展开')
    fold.onclick = (e) => {
      e.stopPropagation()
      body.hidden = !body.hidden
      fold.textContent = body.hidden ? '展开' : '收起'
    }
    acts.appendChild(fold)
    head.appendChild(acts)
    card.appendChild(head)

    box.appendChild(card)
  }
}

/** 「＋ 加一个」：scope 由按钮决定（maker / novel / any）。 */
async function addPresetFor(scope) {
  const isAny = scope === 'any'
  const label = isAny ? '通用 Agent' : scope === 'novel' ? '小说 Agent' : '短剧 Agent'
  const name = await askText({
    title: `新${label}叫什么`,
    desc: isAny
      ? '一个名字，会出现在两个模式右上角的下拉里。通用预设只有一份，两个模式共用。建好之后可以改它的人设正文。'
      : `一个名字，会出现在${scope === 'novel' ? '小说模式' : '短剧模式'}右上角的下拉里。建好之后可以改它的人设正文。`,
    value: '',
    placeholder: isAny ? '例如：安装助手' : scope === 'novel' ? '例如：悬疑写手' : '例如：编剧 Agent',
  })
  if (!name || !String(name).trim()) return
  const r = await api
    .presetAdd({ name: String(name).trim(), scope })
    .catch((e) => ({ ok: false, error: friendly(e) }))
  if (!r?.ok) return toast(r?.error || '建不了', 'error')
  toast('建好了，下面改它的人设')
  await loadPresets()
  await renderPresetCat()
  syncWhoSwitch()
}

function bindPresetCat() {
  const addDrama = $('#btn-preset-add-drama')
  if (addDrama) addDrama.onclick = () => addPresetFor('maker')
  const addNovel = $('#btn-preset-add-novel')
  if (addNovel) addNovel.onclick = () => addPresetFor('novel')
  const addAny = $('#btn-preset-add-any')
  if (addAny) addAny.onclick = () => addPresetFor('any')
  const refresh = $('#btn-preset-refresh')
  if (refresh) refresh.onclick = () => renderPresetCat().catch(() => {})
}

/** 让浏览器下载一段文本（Skill 包 / localStorage 备份都用它）。 */function downloadText(filename, text) {
  try {
    const blob = new Blob([String(text ?? '')], { type: 'application/json;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = filename
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 4000)
  } catch (e) {
    toast(`导出失败：${friendly(e)}`, 'error')
  }
}

/* ── 开发者选项 ── */
function renderDevCat() {
  const c = state.config || {}
  const d = c.dev || {}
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
      const nv = await askText({ title: `修改 ${k}`, desc: '存的就是这段原文（JSON 也可以）。', value: v })
      if (nv === null) return
      try { localStorage.setItem(k, nv); renderLocalStorageList(); toast('已写入') } catch (e) { toast(`写不进去：${friendly(e)}`, 'error') }
    }
    const del = el('button', 'btn ghost mini', '删除')
    del.onclick = async () => {
      const ok = await askConfirm({ title: `删掉 ${k}？`, desc: '只删这一条，其它键不动。', danger: true, okText: '删除' })
      if (!ok) return
      try { localStorage.removeItem(k); renderLocalStorageList(); toast('已删除') } catch { /* 忽略 */ }
    }
    tools.appendChild(edit)
    tools.appendChild(del)
    row.appendChild(tools)
    box.appendChild(row)
  }
}

/* ── 关于页 ── */
function renderAboutCat() {
  const ua = navigator.userAgent || ''
  const el2 = /Electron\/([\d.]+)/.exec(ua)
  const cr = /Chrome\/([\d.]+)/.exec(ua)
  const rt = $('#about-runtime')
  if (rt) rt.textContent = `Electron ${el2 ? el2[1] : '?'} · Chromium ${cr ? cr[1] : '?'}`
  api.getPaths().then((r) => {
    const d = r?.ok ? r.data : null
    if (!d) return
    const set = (sel, v) => { const n = $(sel); if (n) { n.textContent = v || '—'; n.title = v || '' } }
    set('#about-dataroot', d.dataRoot)
    set('#about-projroot', d.projectsRoot)
    set('#about-cfgfile', d.configFile)
    set('#about-backupdir', d.backupDir)
    // 2026-12-05：版本号原来写死在 HTML 里（0.1.0），改了 package.json 这里不跟着变。
    // 主进程 config:paths 带了 app.getVersion()，直接用它。
    set('#about-ver', d.version ? `v${d.version}` : '—')
    // config.json 读坏时主进程会把现场带过来（见 core/store.js noteConfigLoadError）。
    // 这时 API key 全没了、用户只会觉得「软件坏了」，所以必须告诉他原文件还在。
    const warn = $('#about-config-warn')
    if (warn) {
      const e = d.configLoadError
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
  }).catch(() => {})
  paintUpdaterUi()
}

/* ── 关于页：自动更新（2026-12-05，方案 B / electron-updater） ──
 *
 * 主进程握状态（要写安装包、要拦退出），这里只负责「按状态摆按钮」。
 *
 * 为什么按钮要分三个而不是一个「更新」：
 *   检查 → 下载 → 重启安装 是三件不同的事，合成一个按钮的话，用户点完「更新」
 *   不知道软件在干什么，也没法中途停。把三步摊开，每一步都能看到自己站在哪。
 *
 * 为什么不在这里用弹窗：关于页本来就是「想查东西才打开」的地方，状态摆在页面上
 * 随时能看到，比一个弹完就没的框更合适。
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

  const apply = (raw) => {
    // 2026-12-06 审计：主进程所有 IPC 都返回 { ok, data } 外壳（见 main.js handle()），
    // 这里原来直接把外壳当状态读 —— s.phase 永远是 undefined，界面永远显示
    // 「启动时会自动检查一次」，点「检查更新」也不会有任何变化。
    // 小说模式那边（renderer/novel-settings.js）是过了 unwrap 的，只有这里漏了。
    const s = raw && typeof raw === 'object' && 'ok' in raw ? (raw.ok ? raw.data : null) : raw
    if (!s) return
    const phase = s.phase || 'idle'
    btnCheck.hidden = phase === 'downloading' || phase === 'downloaded'
    btnCheck.disabled = phase === 'checking'
    btnCheck.textContent = phase === 'checking' ? '正在检查…' : '检查更新'
    btnDl.hidden = phase !== 'available'
    btnDl.disabled = false
    btnInstall.hidden = phase !== 'downloaded'
    bar.hidden = phase !== 'downloading'
    if (phase === 'downloading') {
      const pct = Math.max(0, Math.min(100, Number(s.percent || 0)))
      fill.style.width = `${pct.toFixed(1)}%`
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
    api.updaterStatus().then(apply).catch(() => {})
  }
  // 再订阅变化。重复订阅会让一次进度推两遍，所以先退旧的。
  if (typeof api.onUpdaterStatus === 'function') {
    if (updaterOff) { try { updaterOff() } catch { /* 已经退了 */ } }
    updaterOff = api.onUpdaterStatus(apply)
  }

  const fire = (fn, btn) => {
    if (typeof fn !== 'function') return
    btn.disabled = true
    Promise.resolve(fn()).then(apply).catch((e) => {
      status.textContent = `操作失败：${e?.message || e}`
    }).finally(() => { btn.disabled = false })
  }
  btnCheck.onclick = () => fire(() => api.updaterCheck(), btnCheck)
  if (btnDl) btnDl.onclick = () => fire(() => api.updaterDownload(), btnDl)
  if (btnInstall) btnInstall.onclick = () => fire(() => api.updaterInstall(), btnInstall)
}

/* ── billion-context 压缩代理页 ──
 *
 * 实现搬到了 renderer/billion-ui.js，两个模式共用一份 —— 原来它只长在这个文件里，
 * 小说模式那边 import 不到，于是那块 HTML 一直没人绑定（看起来有，点下去没反应）。
 *
 * 这里只保留一个薄壳：本文件别处还会用到 biliOrigin / biliUrl，交给模块自己的
 * 状态管理，外壳按需取一次。
 */
let billionCatRef = null
function billionCat() {
  if (!billionCatRef) billionCatRef = bindBillionCat({ api, toast, friendly })
  return billionCatRef
}

async function renderBillionCat() {
  await billionCat().open()
}

/**
 * MCP 行上那枚小徽章该写什么。
 *
 * 原来写的是 `s.kind || s.transport`，结果界面上是一排「custom」——
 * kind 是配置里的自由标签（custom / comfyui / cloud…），答不了「它是什么、怎么跑起来」。
 * 用户看这一眼想知道的是这个，所以按 transport 写人话；kind 本身有意义时才带上。
 */
function mcpBadge(s) {
  const how = s.transport === 'stdio' ? '本机进程' : '远程 http'
  const k = String(s.kind || '').trim()
  return !k || k === 'custom' ? how : `${k} · ${how}`
}

/** MCP 清单：只读展示 + 单条测连通 + 启停 + 移除。Token 不回显，只报有没有配。 */
/**
 * 强制 Chromium 重新合成整棵 DOM 树（设置页白屏修复 v5）。
 *
 * 为什么需要：MCP 这类分类的清单是异步 IPC 渲染的（renderMcpList await
 * api.mcpListDetailed() 后 box.innerHTML='' 重建）。这次「异步 DOM 重建」
 * 常让合成器丢帧，屏幕停在米色底——DOM 全在、无 JS 报错、rAF 还在跑，
 * 最小化再恢复就好。实测：白屏后从外部执行一次 body display 切换必定救回。
 *
 * 为什么 v4（只 toggle 一次、双 rAF）不够：renderMcpList 刚完成时合成器
 * 还没进坏状态，toggle 白做；等它丢帧时已经没人管了。所以这里**分三次
 * 在不同时间点 toggle**（0 / 150 / 400 ms），把「丢帧那一刻」覆盖住。
 * 用 setTimeout 而不是 rAF：rAF 在合成器坏掉时会被节流甚至不触发。
 */
function forceRepaint() {
  for (const d of [0, 150, 400]) {
    setTimeout(() => {
      try {
        // 2026-12-05 实测（窗口最小化→恢复后整窗空白）：
        // 改根元素自定义属性会让整个文档样式失效并重新光栅化，是唯一能救回
        // 已白屏窗口的手段；body display:none 那套实测无效（白屏照旧 14253B）。
        // 值每次都不同，否则同一值不会触发样式重算。
        document.documentElement.style.setProperty('--repaint-ping', String(Date.now()) + ':' + d)
      } catch { /* 单次失败无所谓，后面还有两次 */ }
    }, d)
  }
}

// 白屏最主要的触发路径是「最小化 → 恢复」：窗口不可见时 Chromium 会降级渲染
// 并丢弃合成纹理，恢复后合成器拿着空纹理画 —— DOM 与 rAF 都正常，就是画面不更新。
// 所以在重新可见 / 重新获得焦点时各补一次强制重绘。
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) forceRepaint()
})
window.addEventListener('focus', () => forceRepaint())

async function renderMcpList() {
  const box = $('#mcp-list')
  const st = $('#mcp-status')
  if (!box) return
  if (st) st.textContent = '读取中…'
  // 用 detailed 版：它多一个 resolved 字段，说明这台的命令现在会翻成哪个真实路径、
  // 缺什么。纯本地 stat，不连服务 —— 所以列表能立刻标出「起不来」，不用等点「测」。
  const r = await api.mcpListDetailed().catch((e) => ({ ok: false, error: friendly(e) }))
  if (!r?.ok) {
    if (st) st.textContent = r?.error || '读不到清单'
    box.innerHTML = ''
    forceRepaint()
    return
  }
  const list = r.data || []
  const broken = list.filter((s) => s.enabled !== false && s.resolved && !s.resolved.ok).length
  if (st) st.textContent = broken ? `${list.length} 个服务 · ${broken} 个起不来` : `${list.length} 个服务`
  box.innerHTML = ''
  if (!list.length) {
    const e = el('div', 'mcp-empty', '还没有配置 MCP 服务。点上面的「＋ 添加服务」，或者装一个现成的。')
    box.appendChild(e)
    forceRepaint()
    return
  }

  // 这一页是 MCP 的家：列表、连通性、启停、归属模式、删除都在这儿。
  // 「插件」页只放 plugins/ 目录里的文件型插件 —— 两页不再混列同一批东西。
  const MODE_LABEL = { drama: '短剧', novel: '小说' }
  for (const s of list) {
    const row = el('div', 'mcp-row')
    if (s.enabled === false) row.classList.add('off')
    const dot = el('span', 'mcp-dot')
    // 一进来就按「能不能起来」上色，省掉一次点「测」的来回。
    if (s.enabled !== false && s.resolved && !s.resolved.ok) dot.className = 'mcp-dot bad'
    row.appendChild(dot)
    row.appendChild(el('span', 'mcp-name', s.name || s.id))
    row.appendChild(el('span', 'mcp-kind', mcpBadge(s)))

    // 归属：[] / 缺省 = 两边都能用；否则写明只在哪个模式
    const modes = Array.isArray(s.modes) ? s.modes : []
    const scope = modes.length ? modes.map((m) => MODE_LABEL[m] || m).join(' / ') : '两个模式'
    const scopeEl = el('span', 'mcp-scope', scope)
    scopeEl.dataset.both = modes.length ? '0' : '1'
    scopeEl.title = modes.length ? `只在${scope}模式的 Agent 里可见` : '两个模式的 Agent 都能用'
    row.appendChild(scopeEl)

    const meta = el('span', 'mcp-meta', s.enabled === false ? '未启用' : (s.hasToken ? '有 Token' : '免鉴权'))
    row.appendChild(meta)

    const tools = el('div', 'mcp-tools')

    const test = el('button', 'btn ghost mini', '测')
    test.onclick = async () => {
      test.disabled = true
      // mcp:test 自己也是 {ok, tools|error} —— 外面还包一层 IPC 的 {ok,data}，
      // 所以要看 rr.data.ok，不是 rr.ok（IPC 通了但服务器没连上是很正常的结果）
      const rr = await api.mcpTest(s.id).catch((e) => ({ ok: false, error: friendly(e) }))
      test.disabled = false
      const d = rr?.data
      if (d?.ok) {
        dot.className = 'mcp-dot ok'
        meta.textContent = `通 · ${(d.tools || []).length} 工具`
      } else {
        dot.className = 'mcp-dot bad'
        meta.textContent = d?.error || rr?.error || '不通'
      }
    }
    tools.appendChild(test)

    const tg = el('button', 'btn ghost mini', s.enabled === false ? '启用' : '禁用')
    tg.onclick = async () => {
      tg.disabled = true
      // 只传要改的字段：upsert 会跟已存配置合并，没传的（token / command / env）原样保留
      const rr = await api.mcpUpsert({ id: s.id, enabled: s.enabled === false }).catch((e) => ({ ok: false, error: friendly(e) }))
      tg.disabled = false
      if (!rr?.ok) return toast(rr?.error || '改不了状态', 'error')
      await renderMcpList()
    }
    tools.appendChild(tg)

    const del = el('button', 'btn ghost mini', '移除')
    del.onclick = async () => {
      const ok = await askConfirm({
        title: '移除 MCP 服务',
        desc: `确定把 ${s.name || s.id} 从清单里删掉吗？配置文件里那一条会消失，要再用来得重装。`,
        okText: '移除',
      })
      if (!ok) return
      const rr = await api.mcpRemove(s.id).catch((e) => ({ ok: false, error: friendly(e) }))
      if (!rr?.ok) return toast(rr?.error || '删不掉', 'error')
      toast('已移除')
      await renderMcpList()
    }
    tools.appendChild(del)

    row.appendChild(tools)

    // 起不来时把原因摊开写在这儿：缺哪个包、该 pip install 什么，一句人话。
    // 以前这种情况只在点「测」之后变成一个 ENOENT，人根本不知道该去装什么。
    const res = s.resolved
    if (s.enabled !== false && res && !res.ok && (res.missing || []).length) {
      row.appendChild(el('p', 'mcp-why', res.missing.join('；')))
    }
    // 解析成功时的替换说明（node → 真路径）收在 details 里，不占地方
    if (res && res.ok && (res.notes || []).length) {
      const d = el('details', 'mcp-notes')
      const sum = el('summary', '', '看它实际怎么跑')
      d.appendChild(sum)
      d.appendChild(el('div', '', res.notes.join('；')))
      row.appendChild(d)
    }

    box.appendChild(row)
  }
  forceRepaint()  // 异步 DOM 重建完 —— 在这里重绘才赶得上（v4）
}

/**
 * 「添加 MCP 服务」表单。
 *
 * 形状跟上面「添加本地服务」一样：不弹模态框，摊在面板里就地展开 —— 弹窗会挡住
 * 底下的清单，加完还得滚回去看有没有加对。
 *
 * 命令那一栏认三种写法（绝对路径 / node·python 这种相对名 / bin:xxx.exe），
 * 都在主进程 core/mcp/resolve.js 里翻成本机真实路径，所以存进去的配置是能跟着
 * 人走的，换台机器只要环境里装了同样的东西就能起来。
 */
function bindMcpAdd() {
  const form = $('#mcp-add-form')
  const open = $('#btn-mcp-add')
  if (!form || !open) return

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
    if (modeDrama) modeDrama.checked = true
    if (modeNovel) modeNovel.checked = false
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

  // 选文件：填进命令框。选完把「名字」留空就自动用文件名当名字，少打一遍字。
  pickBtn?.addEventListener('click', async () => {
    const r = await api.localPathPickFile({ title: '选 MCP 服务的可执行文件或入口脚本' }).catch((e) => ({ ok: false, error: friendly(e) }))
    if (!r?.ok || r.data?.canceled || !r.data?.file) return
    const file = r.data.file
    if (cmdIn) cmdIn.value = file
    if (nameIn && !nameIn.value.trim()) {
      const base = String(r.data.name || file).replace(/\.[^.]+$/, '')
      nameIn.value = base
    }
  })

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const draft = { name: nameIn?.value || '', transport }
    const modes = []
    if (modeDrama?.checked) modes.push('drama')
    if (modeNovel?.checked) modes.push('novel')
    // 两个都勾 = 不写 modes（缺省就是两边都能用），配置更干净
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
    const r = await api.mcpCreate(draft, 'drama').catch((e) => ({ ok: false, error: friendly(e) }))
    if (btn) btn.disabled = false
    if (!r?.ok) return toast(r?.error || '加不上', 'error')
    // 加完立刻看它能不能起来 —— 起不来当场就在清单里写清缺什么，不用人再去点「测」
    const created = r.data?.created
    toast(created ? `已添加 ${created.name || created.id}` : '已添加')
    reset()
    show(false)
    await renderMcpList()
  })
}



/**
 * 通道选择：下拉 + 一排状态点。
 *
 * 四个类别（文本 / 生图 / 视频 / 配音）用同一份实现，保证长得一模一样。
 * 下拉选项写「名字　就绪/未配置」；下面那排小圆点让收起面板时也能一眼看出谁配好了。
 */
function providerSelect(selSel, dotsSel, providers, active, onPick) {
  const sel = $(selSel)
  if (!sel) return
  sel.innerHTML = ''
  const dotBox = $(dotsSel)
  if (dotBox) dotBox.innerHTML = ''

  // 按拼音首字母排 A→Z：23 家平铺在一个下拉里，原来按配置顺序根本找不着。
  // 中英文混排到同一组（"硅基流动" 和 "Google" 都在 G 组）。
  const sorted = sortProviders(providers)

  // 这一排点原来没有任何图例：绿的、黄的、灰的各是什么意思全靠猜。
  // 现在左边先写一句「N/M 个可用」，点还是保留（一眼看分布），但意思写在 title 里。
  let okN = 0
  const problems = []

  for (const [id, p] of sorted) {
    // 本地通道（comfyui / edge / 豆包桌面版）不需要 key。
    // 注意生图的豆包 kind 是 'doubao-desktop-image'，和视频的 'doubao-desktop' 不是同一个值。
    const hasKey = LOCAL_KINDS.includes(p.kind) || Boolean(p.apiKey)
    const usable = typeof p.ready === 'boolean' ? p.ready : hasKey
    // 状态优先级：额度没开通 > 本地服务没跑 > 没配 key > 就绪。
    const status = p.unfunded
      ? '未开通额度'
      : p.offline
        ? '未运行'
        : usable
          ? '就绪'
          : '未配置'

    // 选中项带分组前缀（「G · 硅基流动　就绪」/「本机 · 本地 ComfyUI」），收起状态也能一眼看出排到哪组
    const init = initialOf(p.label)
    const g = groupLabel(init)
    // 生图通道的「能力标签」也写进选项：面板收起时照样能看出这家能不能带参考图。
    // 只有 image.providers 配了 capLabel，其它三类（文本/视频/配音）是 undefined，自动跳过。
    const capTag = p.capLabel ? `　[${p.capLabel}]` : ''
    const o = el('option', null, `${g} · ${p.label}\u3000${status}${capTag}`)
    o.value = id
    if (id === active) o.selected = true
    sel.appendChild(o)

    if (dotBox) {
      const dot = el('span', 'pdot' + (usable && !p.unfunded ? ' ok' : p.unfunded || p.offline ? ' warn' : ''))
      dot.title = `${g} · ${p.label} · ${status}`
      dotBox.appendChild(dot)
    }
    if (usable && !p.unfunded && !p.offline) okN += 1
    else problems.push(`${p.label}：${status}`)
  }

  if (dotBox) {
    const sum = el('span', 'pdot-sum', `${okN}/${sorted.length} 个可用`)
    sum.title = problems.length
      ? `${sorted.length} 个通道里 ${okN} 个可用。\n还没好的：\n${problems.slice(0, 8).join('\n')}${problems.length > 8 ? `\n…还有 ${problems.length - 8} 个` : ''}`
      : `${sorted.length} 个通道都能用`
    dotBox.insertBefore(sum, dotBox.firstChild)
  }

  sel.onchange = async () => {
    const picked = sel.value
    await onPick(picked)
    // 选到本机网关就用它自己的清单：路由组是用户在网关里编的，
    // 换过去那一下必须现读，否则显示的还是上一轮的（甚至半小时前的）快照。
    if (/^magpie($|-)/i.test(String(picked || ''))) await refreshMagpieLive(true).catch(() => {})
  }
}

/** 本地通道（不需要 key）的 kind，别处也要用同一份判断。 */
const LOCAL_KINDS = [
  'comfyui', 'comfyui-video', 'framepack',   // 视频/生图本地服务
  'tela-h3-image', 'tela-h3-ref2va', 'tela-h3-fl2va', // Tela 本地 MiniMax H3
  'edge', 'gpt-sovits',                       // 本地配音
  'doubao-desktop', 'doubao-desktop-image',   // 豆包桌面版（两个不同的 kind）
  'doubao-canvas-image',                      // 豆包工作区画布（纯 HTTP）
  'kling-image', 'kling-video',               // 可灵 Kling（官方 CLI，账号型）
  'dreamina-image',                           // 即梦 Dreamina（多账号，账号型）
  'account',                                  // 账号登录型（凭据存在本机）
  'vision',                                   // 剪辑通道：视觉模型，key 跟同一家的文本通道共用
  'local-tts',                                // CosyVoice2 / IndexTTS2：自己起服务，不填 key
  'moss-voicegen',                            // MOSS：本机 audio.cpp 造音色，不填 key、不联网
  'magpie-image', 'magpie-video',             // magpie 网关：本机 127.0.0.1:3425，免鉴权，不填 key
]

/* ── 自定义供应商（设置里每个通道标题右边那个按钮） ────────────────
   五类通道的清单本来就都是遍历配置生成的，所以「加一家」等于往对应通道的
   providers 里写一条 —— 写完不用重启，renderSettings() 一重画就在下拉里了。 */

/** 协议表只拉一次：五个通道各能选哪些协议，主进程那边是权威。 */
async function ensureProviderSpecs() {
  if (Array.isArray(state.providerSpecs) && state.providerSpecs.length) return state.providerSpecs
  const r = await api.providerSpecs()
  state.providerSpecs = r && r.ok ? r.data || [] : []
  return state.providerSpecs
}

function specOf(channel) {
  return (state.providerSpecs || []).find((s) => s.channel === channel) || null
}

/** 换协议时，把「高级」那几栏跟着显隐 —— 只有异步任务才需要填路径与时长。 */
function syncProviderAdvanced(spec, protoId) {
  const proto = spec && spec.protocols ? spec.protocols.find((x) => x.id === protoId) : null
  const adv = (proto && proto.advanced) || []
  const box = $('#pp-adv')
  if (box) box.hidden = adv.length === 0
  for (const row of document.querySelectorAll('#pp-adv .pp-adv-row')) {
    row.hidden = !adv.includes(row.dataset.adv)
  }
  const note = $('#pp-proto-note')
  if (note) note.textContent = (proto && proto.note) || ''
  const key = $('#pp-key')
  if (key) {
    key.disabled = Boolean(proto && proto.keyless)
    key.placeholder = proto && proto.keyless ? '不用填：本地服务自己跑着就行' : 'sk-...'
  }
  const base = $('#pp-base')
  if (base && proto && proto.baseHint) base.placeholder = proto.baseHint
}

async function openProviderModal(channel) {
  await ensureProviderSpecs()
  const spec = specOf(channel)
  if (!spec) return toast('这个通道还不支持自己添加', 'warn')
  state.providerChannel = channel

  $('#pp-title').textContent = '添加供应商 · ' + spec.label
  $('#pp-sub').textContent = channel === 'edit'
    ? '加完会同时出现在「文本模型」里 —— 本来就是同一家，剪辑要求模型能看图。'
    : '填好这一家的地址和 Key，保存后就能在通道下拉里选到。'
  $('#pp-channel').value = spec.label
  for (const id of ['#pp-label', '#pp-base', '#pp-key', '#pp-models', '#pp-submit', '#pp-status', '#pp-url', '#pp-durations', '#pp-proxy']) {
    const inp = $(id)
    if (inp) inp.value = ''
  }
  const st = $('#pp-fetch-status')
  if (st) st.textContent = ''

  const sel = $('#pp-protocol')
  sel.innerHTML = ''
  for (const x of spec.protocols) {
    const o = el('option', null, x.label)
    o.value = x.id
    sel.appendChild(o)
  }
  sel.onchange = () => syncProviderAdvanced(spec, sel.value)
  syncProviderAdvanced(spec, sel.value)
  $('#modal-provider').classList.add('show')
  setTimeout(() => { const f = $('#pp-label'); if (f) f.focus() }, 60)
}

function closeProviderModal() {
  const box = $('#modal-provider')
  if (box) box.classList.remove('show')
}

/** 「自动获取模型」：只试拉一次，不落盘；拉不到也不拦着人手动填。 */
async function fetchDraftModels() {
  const spec = specOf(state.providerChannel)
  if (!spec) return
  const st = $('#pp-fetch-status')
  const btn = $('#pp-fetch')
  const baseUrl = $('#pp-base').value.trim()
  if (!baseUrl) return toast('先填 API 地址，才知道去哪儿拉清单', 'warn')
  btn.disabled = true
  if (st) st.textContent = '正在拉模型清单…'
  try {
    const r = await api.draftModels(spec.modelKind, { baseUrl, apiKey: $('#pp-key').value.trim() })
    const d = r && r.ok ? r.data || {} : {}
    if (d.ok && d.models && d.models.length) {
      $('#pp-models').value = d.models.join('\n')
      if (st) st.textContent = '拉到 ' + d.models.length + ' 个模型' + (d.note ? '（' + d.note + '）' : '')
    } else {
      if (st) st.textContent = '没拉到：' + (d.reason || (r && r.error) || '这家不给公开清单') + ' —— 手动把模型 id 贴进去也一样能用'
    }
  } catch (e) {
    if (st) st.textContent = '拉取失败：' + e.message
  } finally {
    btn.disabled = false
  }
}

async function saveProvider() {
  const spec = specOf(state.providerChannel)
  if (!spec) return
  const btn = $('#pp-save')
  btn.disabled = true
  try {
    const r = await api.addProvider({
      channel: state.providerChannel,
      label: $('#pp-label').value,
      baseUrl: $('#pp-base').value.trim(),
      apiKey: $('#pp-key').value.trim(),
      protocol: $('#pp-protocol').value,
      models: $('#pp-models').value,
      advanced: {
        submitPath: $('#pp-submit').value.trim(),
        statusPath: $('#pp-status').value.trim(),
        urlPath: $('#pp-url').value.trim(),
        durations: $('#pp-durations').value.trim(),
        proxy: $('#pp-proxy').value.trim(),
      },
    })
    if (!r || !r.ok) throw new Error((r && r.error) || '保存失败')
    const made = r.data
    // 剪辑通道存的是 providerId，另外四类存 active —— 别用一个字段套所有通道
    const pick = made.activeKey === 'providerId'
      ? { [made.activeBlock]: { providerId: made.id, model: '' } }
      : { [made.activeBlock]: { active: made.id } }
    await api.patchConfig(pick)
    state.config = (await api.getConfig()).data
    await refreshProviderLists()
    closeProviderModal()
    renderSettings()
    toast('已添加「' + made.entry.label + '」，当前就用它', 'info')
  } catch (e) {
    toast(e.message || '保存失败', 'error')
  } finally {
    btn.disabled = false
  }
}

/**
 * 通道清单是启动时读一遍的（builtin 型号表 + 剪辑通道里「能看图」的那批）。
 * 新加的通道不在那两份里，所以加/删之后必须重读，否则下拉里只有它自己一个型号、
 * 剪辑通道里干脆选不到它。
 */
async function refreshProviderLists() {
  state.builtinModels = await loadBuiltinModels().catch(() => state.builtinModels)
  const ep = await api.editProviders().catch(() => null)
  if (ep && ep.ok) state.editProviders = ep.data || []
}

/** 这个 provider 对象在配置里叫什么 id —— 按对象身份找，不猜名字。 */
function idOfProvider(p) {
  for (const ch of ['llm', 'image', 'video', 'tts']) {
    const provs = (state.config && state.config[ch] && state.config[ch].providers) || {}
    for (const [id, v] of Object.entries(provs)) if (v === p) return id
  }
  return null
}

function channelOfProvider(id) {
  for (const ch of ['llm', 'image', 'video', 'tts']) {
    if (state.config && state.config[ch] && state.config[ch].providers && state.config[ch].providers[id]) return ch
  }
  return null
}

/** 自建通道在说明区多一条「删除」—— 内置通道不给这个口子。 */
function addCustomDelete(noteEl, p) {
  if (!noteEl || !p) return
  // 剪辑通道给的是映射过的对象（只有 id），文本/生图/视频/配音给的是配置里那份
  const id = p.id || idOfProvider(p)
  const ch = id ? channelOfProvider(id) : null
  if (!ch) return
  // 「是不是我加的」以配置里那条为准：映射过的对象不带 custom 标记
  const real = state.config && state.config[ch] && state.config[ch].providers ? state.config[ch].providers[id] : null
  if (!real || !real.custom) return
  const shownLabel = real.label || p.label
  noteEl.appendChild(document.createElement('br'))
  const a = el('a', 'danger-link', '删除这个自建通道')
  a.href = '#'
  a.onclick = async (e) => {
    e.preventDefault()
    const yes = await askConfirm({
      title: '删除这个通道？',
      desc: '「' + shownLabel + '」会从下拉里消失。以后还想用，得重新填一遍地址和 Key。',
      okText: '删除',
      danger: true,
    })
    if (!yes) return
    const r = await api.removeProvider(ch, id)
    if (!r || !r.ok) return toast((r && r.error) || '没删掉', 'error')
    state.config = (await api.getConfig()).data
    await refreshProviderLists()
    renderSettings()
    toast('已删除「' + shownLabel + '」', 'info')
  }
  noteEl.appendChild(a)
}
function providerNote(noteSel, p) {
  const note = $(noteSel)
  note.innerHTML = ''
  // 「只能文字生图」这类硬限制要显眼：一个 chip + 一句说明，别埋在长 note 里。
  if (p.capLabel) {
    const chip = el('span', 'cap-badge' + (p.capLabel.indexOf('只能') === 0 ? ' cap-badge-warn' : ''), p.capLabel)
    note.appendChild(chip)
    note.appendChild(document.createElement('br'))
  }
  if (p.note) note.appendChild(document.createTextNode(p.note))
  if (p.docs) {
    if (p.note) note.appendChild(document.createElement('br'))
    // 本地通道没 key 可拿，那个链接是给云端通道的；文案也跟着变，别让人点进去找 key
    const isLocal = LOCAL_KINDS.includes(p.kind)
    const a = el('a', null, isLocal ? '查看这个通道的说明 →' : '获取 API Key →')
    a.href = '#'
    a.onclick = (e) => { e.preventDefault(); api.openExternal(p.docs) }
    note.appendChild(a)
  }
  addCustomDelete(note, p)
}

/** 本地模型 / 账号型免费通道不填 Key —— 整行藏掉，别留一个填不进去的框。 */
const LOCAL_NO_KEY_KINDS = {
  image: ['comfyui', 'tela-h3-image', 'doubao-desktop-image', 'doubao-canvas-image', 'kling-image', 'dreamina-image', 'loomy-image', 'magpie-image'],
  video: ['comfyui-video', 'comfyui-video-cloud', 'tela-h3-ref2va', 'tela-h3-fl2va', 'doubao-desktop', 'kling-video', 'framepack', 'magpie-video'],
  tts: ['edge', 'gpt-sovits', 'local-tts', 'moss-voicegen', 'voxcpm2'],
}

function keyRowHidden(kind, p, extra = false) {
  if (!p) return true
  if (extra) return true
  if (p.needsKey === false) return true
  if (p.kind === 'account' || p.keyMode === 'account') return true
  const list = LOCAL_NO_KEY_KINDS[kind] || []
  return list.includes(p.kind)
}

function applyKeyRow(rowSel, hidden) {
  const row = document.querySelector(rowSel)
  if (row) row.style.display = hidden ? 'none' : ''
}

/* ---------------------------------------------------------------- API Key：一键一框
 * 2026-12-18：设置页 5 处 API Key 原来是多行 textarea，用户要「一个 key 一个框」：
 *   · 初始 1 个单行密码框（.key-mask 圆点遮罩），下面「＋ 添加 Key」追加并聚焦新框；
 *   · 多于 1 个时每行有 ✕ 删除；只剩 1 个时 ✕ 隐藏（不让删空，清空内容即可）；
 *   · 读配置按 core/multi-key.js keysOf 的规则拆分（换行/英文逗号/中文逗号、trim、去重）；
 *   · 写配置把非空框用 "\n" 拼回字符串，后端 keysOf 原样能吃。
 * 控件根元素仍是原来的 id（#cfg-video-key 等），只是从 textarea 换成 div.key-list。
 */
function splitApiKeyInput(raw) {
  if (raw == null || raw === '') return []
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[\n,，]/)
  const out = []
  for (const k of arr) {
    const t = String(k ?? '').trim()
    if (t && !out.includes(t)) out.push(t)
  }
  return out
}

/** 每个 key-list 的当前配置：{ disabled, placeholder, hidden, onCommit } */
const keyListState = new Map()
/** 哪些 key-list 当前切到了「显示明文」 */
const keyListShown = new Set()

function keyListValue(idOrRoot) {
  const root = typeof idOrRoot === 'string' ? document.getElementById(idOrRoot) : idOrRoot
  if (!root) return ''
  const out = []
  for (const inp of root.querySelectorAll('.key-list-row input.key-mask')) {
    for (const k of splitApiKeyInput(inp.value)) {
      if (k && !out.includes(k)) out.push(k)
    }
  }
  return out.join('\n')
}

function syncKeyList(root) {
  const st = keyListState.get(root.id) || {}
  const rows = [...root.querySelectorAll('.key-list-row')]
  const multi = rows.length > 1
  const shown = keyListShown.has(root.id)
  for (const row of rows) {
    const del = row.querySelector('.key-list-del')
    if (del) {
      del.style.display = multi ? '' : 'none'
      del.disabled = Boolean(st.disabled)
    }
  }
  for (const inp of root.querySelectorAll('.key-list-row input.key-mask')) {
    inp.classList.toggle('key-shown', shown)
    inp.disabled = Boolean(st.disabled)
    if (st.placeholder != null) inp.placeholder = st.placeholder
  }
  const add = root.querySelector('.key-list-add')
  if (add) add.disabled = Boolean(st.disabled)
  const eye = root.querySelector('.key-list-eye')
  if (eye) {
    eye.textContent = shown ? '隐藏' : '显示'
    eye.disabled = Boolean(st.disabled)
  }
}

function appendKeyListRow(root, value = '', focus = false) {
  const row = el('div', 'key-list-row')
  const inp = document.createElement('input')
  inp.type = 'text'
  inp.className = 'key-mask'
  inp.autocomplete = 'off'
  inp.spellcheck = false
  inp.value = value
  inp.addEventListener('input', () => markSaveDirty())
  inp.addEventListener('change', () => {
    const st = keyListState.get(root.id)
    st?.onCommit?.(keyListValue(root))
  })
  const del = el('button', 'key-list-del', '✕')
  del.type = 'button'
  del.title = '删除这个 Key'
  // 点 ✕ 时别先触发输入框的 blur/change（否则会拿「删除前」的值多写一次配置）
  del.addEventListener('mousedown', (e) => e.preventDefault())
  del.addEventListener('click', (e) => {
    e.preventDefault()
    const rows = root.querySelectorAll('.key-list-row')
    if (rows.length <= 1) return
    if (row.parentNode) row.parentNode.removeChild(row)
    syncKeyList(root)
    const st = keyListState.get(root.id)
    st?.onCommit?.(keyListValue(root))
  })
  row.appendChild(inp)
  row.appendChild(del)
  root.querySelector('.key-list-rows').appendChild(row)
  syncKeyList(root)
  if (focus) inp.focus()
  return inp
}

function ensureKeyList(root) {
  if (!root || root.dataset.keyListReady) return root
  root.dataset.keyListReady = '1'
  root.innerHTML = ''
  const rows = el('div', 'key-list-rows')
  const actions = el('div', 'key-list-actions')
  const add = el('button', 'key-list-add', '＋ 添加 Key')
  add.type = 'button'
  add.title = '再加一把 Key（额度用完自动换下一把）'
  add.addEventListener('click', (e) => {
    e.preventDefault()
    const inp = appendKeyListRow(root, '', true)
    inp?.focus?.()
  })
  const eye = el('button', 'key-list-eye key-eye', '显示')
  eye.type = 'button'
  eye.title = '显示 / 隐藏'
  eye.addEventListener('click', (e) => {
    e.preventDefault()
    if (keyListShown.has(root.id)) keyListShown.delete(root.id)
    else keyListShown.add(root.id)
    syncKeyList(root)
  })
  actions.appendChild(add)
  actions.appendChild(eye)
  root.appendChild(rows)
  root.appendChild(actions)
  return root
}

function setKeyList(id, rawValue, opts = {}) {
  const root = ensureKeyList(document.getElementById(id))
  if (!root) return
  const prev = keyListState.get(id) || {}
  const st = { ...prev, ...opts }
  keyListState.set(id, st)
  const keys = splitApiKeyInput(rawValue)
  if (!keys.length) keys.push('')
  const rows = root.querySelector('.key-list-rows')
  rows.innerHTML = ''
  for (const k of keys) appendKeyListRow(root, k)
  root.hidden = Boolean(st.hidden)
  syncKeyList(root)
}

/**
 * 密钥框默认打成圆点，点「显示」才看得见。
 *
 * 2026-12-06 审计：设置页 5 处 API Key 原来是普通 textarea，一打开设置页
 * 整串 key 就明晃晃摊在屏幕上 —— 截图、录屏、旁边有人看都会泄露。
 * 2026-12-18：设置页这 5 处已换成 key-list 控件（一键一框，遮罩/显示由控件自己管），
 * 这里剩下的逻辑负责向导里的单行 input.key-mask（#wz-*）和遗留的 .key-eye/textarea。
 */
function bindKeyMasks() {
  // 2026-12-07：把每处 key 的 textarea 和「显示」按钮包进一个 .key-field，
  // 按钮才能压在框内右上角（原来它单独占一行，框又空又高，用户 m34587 提的）。
  for (const box of document.querySelectorAll('textarea.key-mask')) {
    if (box.dataset.fieldWrapped) continue
    box.dataset.fieldWrapped = '1'
    const label = box.closest('label') || box.parentNode
    const wrap = document.createElement('div')
    wrap.className = 'key-field'
    label.insertBefore(wrap, box)
    wrap.appendChild(box)
    const btn = label.querySelector('.key-eye[data-key-for="' + box.id + '"]')
    if (btn) wrap.appendChild(btn)
  }
  for (const btn of document.querySelectorAll('.key-eye')) {
    if (btn.dataset.bound) continue
    btn.dataset.bound = '1'
    btn.addEventListener('click', (e) => {
      e.preventDefault()
      const box = document.getElementById(btn.dataset.keyFor || '')
      if (!box) return
      const shown = box.classList.toggle('key-shown')
      btn.textContent = shown ? '隐藏' : '显示'
    })
  }
  // input（不是 textarea）的那些：type=password 是浏览器原生遮罩，同样给个切换
  for (const box of document.querySelectorAll('input.key-mask')) {
    if (box.closest('.key-list')) continue // key-list 的框自己用 .key-shown 切换遮罩
    if (box.dataset.maskBound) continue
    box.dataset.maskBound = '1'
    box.type = 'password'
    box.autocomplete = 'off'
  }
}

function renderLlmSection(c) {
  const sel = $('#cfg-llm-provider')
  sel.innerHTML = ''
  // 文本通道有 20+ 家，按拼音首字母 A→Z 排（同一套排序规则）
  for (const [id, p] of sortProviders(c.llm.providers)) {
    const o = el('option')
    o.value = id
    const init = initialOf(p.label)
    o.textContent = `${groupLabel(init)} · ${p.label}${p.apiKey || p.needsKey === false ? '' : '（未配置）'}`
    sel.appendChild(o)
  }
  sel.value = c.llm.active
  const p = c.llm.providers[c.llm.active]
  if (!p) return
  // 账号型通道（TRAE / MiniMax / Loomy / Raccoon）不填 key
  const isAcct = p.kind === 'account' || p.keyMode === 'account'
  setKeyList('cfg-llm-key', p.apiKey ?? '', {
    disabled: p.needsKey === false || isAcct,
    placeholder: isAcct
      ? '账号登录通道，不用填 Key'
      : p.needsKey === false ? '本地模型不需要填' : 'sk-...',
    onCommit: async (value) => {
      // 不整页 renderSettings：否则会按旧配置把刚点「＋ 添加 Key」新增的空框重画掉
      const active = state.config.llm.active
      await patchCfg({ llm: { providers: { [active]: { apiKey: value } } } }, '文本模型')
    },
  })
  applyKeyRow('#cfg-llm-key-row', keyRowHidden('llm', p, isAcct))
  $('#cfg-llm-base').value = p.baseUrl ?? ''
  // 上下文窗口：0 / 空 = 没填过，显示空串让人看到 placeholder。
  const ctxBox = $('#cfg-llm-context')
  if (ctxBox) ctxBox.value = Number(p.contextWindow) > 0 ? String(p.contextWindow) : ''
  // 模型清单：以服务商实时清单为准（探不到才退回内置 + 代码里的清单）
  const fetchedLlm = manualModelsFor('llm', c.llm.active)
  const builtLlm = (state.builtinModels || {})['llm:' + c.llm.active] || []
  const liveLlm = liveModelsFor('llm', c.llm.active)
  // 2026-11-28：实时清单说了算，**不再并集**。原来 `[...fetched, ...live, p.model]`
  // 会让网关里已经删掉的模型永远留在下拉里（fetched 那份快照只写不清）。
  // 现在：有实时清单就以它为准（外加当前选中值）；探不到才退回「手刷 → 内置」。
  const llmModels = liveLlm.length
    ? [...new Set([...liveLlm, p.model].filter(Boolean))]
    : [...new Set([...fetchedLlm, ...(p.models ?? []), ...builtLlm, p.model].filter(Boolean))]
  const msel = $('#cfg-llm-model-select')
  msel.innerHTML = ''
  if (llmModels.length) {
    // 顺序：本机网关（magpie）保序；其余「路由组在前、组内按拼音」——见 orderModelsFor。
    const ordered = orderModelsFor(c.llm.active, llmModels)
    for (const m of ordered) {
      // 这里不能只写模型名：思考型会先写推理、JSON 容易被吃掉，
      // 选模型时最该看见的就是「它会不会思考、现在关没关」。
      // magpie 的路由组还要带上用户在网关里起的那句名字（「免费小说」）。
      const label = modelLabelOf(c.llm.active, m)
      const o = el('option', null, label + freeSuffix(c.llm.active, m) + thinkingMark(m, c.llm.active))
      o.value = m
      if (m === p.model) o.selected = true
      msel.appendChild(o)
    }
    // 当前模型不在清单里（用户手填过），补一个
    if (p.model && !llmModels.includes(p.model)) {
      const o = el('option', null, `${p.model}（自定义）`)
      o.value = p.model
      o.selected = true
      msel.appendChild(o)
    }
  } else {
    const o = el('option', null, p.model || '（这家没列模型）')
    o.value = p.model || ''
    msel.appendChild(o)
  }
  // 收起面板时这一行就是全部信息：只写模型名看不出「走的是哪家」，
  // 而同一家模型在两家通道上的行为经常不一样。所以写成「供应商 · 模型」。
  $('#fold-sum-llm').textContent = p.model ? `${p.label || c.llm.active} · ${p.model}` : '未选模型'
  // 思考强度：档位表在主进程（core/reasoning.js），这里只负责画。
  // 不在这写死一份 —— 两份表漂了就会出现「小说能选最高、短剧选不了」。
  paintEffortSelect('#cfg-llm-effort', c.llm.active, p.reasoningEffort || (p.thinkingOff ? 'none' : ''), p.model)
  // Ollama 启停只在选中 Ollama 时出现，别的通道用不上
  const ollamaRow = $('#ollama-row')
  if (ollamaRow) ollamaRow.style.display = c.llm.active === 'ollama' ? '' : 'none'
  if (c.llm.active === 'ollama') refreshOllamaStatus().catch(() => {})
  renderModelList('llm', c.llm.active, p.model, llmModels)
  providerNote('#llm-provider-note', p)
}

function renderImageSection(c) {
  providerSelect('#cfg-image-provider', '#image-provider-dots', c.image.providers, c.image.active, async (id) => {
    await patchCfg({ image: { active: id } }, '生图通道')
    renderSettings()
  })
  const p = c.image.providers[c.image.active]
  const box = $('#image-provider-fields')
  if (!p) { box.style.display = 'none'; return }
  box.style.display = ''
  const accRefresh = $('#acc-picker-refresh')
  if (accRefresh && !accRefresh.dataset.bound) {
    accRefresh.dataset.bound = '1'
    accRefresh.onclick = () => {
      // 只重查余额、不重排整个设置页 —— 用户可能正盯着某个下拉
      renderImageAccountPicker(c.image.providers[c.image.active])
    }
  }

  // 账号型通道（Loomy 生图）的凭据是本机的登录态，**不该让人填 key**
  const isAccount = p.keyFrom === 'Our Free Model' || p.kind === 'loomy-image'
  const isMagpie = p.kind === 'magpie-image'
  setKeyList('cfg-image-key', p.apiKey ?? '', {
    disabled: p.kind === 'comfyui' || isAccount || isMagpie,
    placeholder: p.kind === 'comfyui'
      ? '本地通道不需要 Key'
      : isMagpie ? '本机 magpie 网关不需要 Key（127.0.0.1:3425）'
        : isAccount ? '账号登录通道，不用填 Key' : 'sk-...',
    onCommit: async (value) => {
      const active = state.config.image.active
      await patchCfg({ image: { providers: { [active]: { apiKey: value } } } }, '生图通道')
    },
  })
  applyKeyRow('#cfg-image-key-row', keyRowHidden('image', p, isAccount))
  $('#cfg-image-base').value = p.baseUrl ?? ''
  // 账号型通道（Loomy 生图）：把每个号的余额列出来，并允许手选「就用这个号」。
  // 这一段是 2026-11-12 加的 —— 用户明明有两个号、其中一个有额度，界面上却
  // 只能看着它用那个 0 额度的号反复失败，因为选号是黑盒、也没地方改。
  renderImageAccountPicker(p)

  // ComfyUI 目录只有本地通道用得上，别的通道藏起来不占地方
  const isComfy = p.kind === 'comfyui'
  const launchRow = $('#cfg-image-launch-row')
  if (launchRow) launchRow.style.display = isComfy ? '' : 'none'
  if (isComfy && $('#cfg-image-launch')) $('#cfg-image-launch').value = p.launchPath ?? ''
  // 启停按钮同理：只有选中本地 ComfyUI 时才出现
  const comfyRow = $('#comfy-row')
  if (comfyRow) comfyRow.style.display = isComfy ? '' : 'none'
  // 纯文字模式（2026-12-23）：就在生图通道下拉下面。
  // 勾上后无论哪个流程传来的参考图/底图都在 generateImage 入口清掉，
  // 范围可选「整个通道」或「仅当前模型」（后者写进 ignoreRefs[模型名]）。
  const ignBox = $('#cfg-image-ignore-refs')
  const ignScope = $('#cfg-image-ignore-scope')
  if (ignBox && ignScope) {
    const ir = p.ignoreRefs
    const allOn = ir === true
    const curOn = Boolean(ir && typeof ir === 'object' && p.model && ir[p.model] === true)
    ignBox.checked = allOn || curOn
    ignScope.value = allOn ? 'all' : 'model'
    ignScope.disabled = !ignBox.checked
    const saveIgnore = async (checked, scope) => {
      let next
      if (!checked) {
        next = ir && typeof ir === 'object' && p.model ? { ...ir, [p.model]: false } : false
      } else if (scope === 'all' || !p.model) {
        next = true
      } else {
        next = { ...(ir && typeof ir === 'object' ? ir : {}), [p.model]: true }
      }
      await patchCfg({ image: { providers: { [c.image.active]: { ignoreRefs: next } } } }, '纯文字模式')
      renderImageSection(state.config)
    }
    ignBox.onchange = () => {
      ignScope.disabled = !ignBox.checked
      void saveIgnore(ignBox.checked, ignScope.value)
    }
    ignScope.onchange = () => {
      if (ignBox.checked) void saveIgnore(true, ignScope.value)
    }
  }
  // 本地出图增强链（2026-12-23）：放大 / 修脸 / 修手 / USDU / IPAdapter，写进 image.providers.comfyui.post
  const postRow = $('#cfg-image-post-row')
  if (postRow) postRow.style.display = isComfy ? '' : 'none'
  if (isComfy) {
    const po = p.post && typeof p.post === 'object' ? p.post : {}
    const bindPost = (sel, key) => {
      const box = $(sel)
      if (!box) return
      box.checked = key === 'ipAdapter' ? po.ipAdapter !== false : Boolean(po[key])
      box.onchange = async () => {
        await patchCfg({ image: { providers: { [c.image.active]: { post: { [key]: Boolean(box.checked) } } } } }, '出图增强')
      }
    }
    bindPost('#cfg-post-upscale', 'upscale')
    bindPost('#cfg-post-face', 'face')
    bindPost('#cfg-post-hand', 'hand')
    bindPost('#cfg-post-usdu', 'usdu')
    bindPost('#cfg-post-ipadapter', 'ipAdapter')
    const by = $('#cfg-post-upscale-by')
    if (by) {
      by.value = String(Number(po.upscaleBy) > 0 ? Number(po.upscaleBy) : 2)
      by.onchange = async () => {
        await patchCfg({ image: { providers: { [c.image.active]: { post: { upscaleBy: Number(by.value) } } } } }, '出图放大倍数')
      }
    }
  }
  fillModelSelect('#cfg-image-model', p.model, (state.builtinModels || {})['image:' + c.image.active], manualModelsFor('image', c.image.active), c.image.active, 'image')
  providerNote('#image-provider-note', p)
  renderModelList('image', c.image.active, p.model, manualModelsFor('image', c.image.active))
  const capSum = p.capLabel ? ` · ${p.capLabel}` : ''
  // 「供应商 · 模型 · 能力」：只写 group/group 这种路由组名等于没说
  $('#fold-sum-image').textContent =
    (p.model ? `${p.label || c.image.active} · ${modelLabelOf(c.image.active, p.model)}` : '未选模型') + capSum
  renderEcosystemPanel(c)
}

/**
 * 出图账号选择器（Loomy 这类「一号一份免费额度」的通道用）。
 *
 * 做三件事：
 *   · 把每个号的余额 / 冷却状态摊开显示 —— 用户能自己看见"到底是谁没额度"
 *   · 允许手选一个号固定使用（冷却时自动让位，不会把任务钉死）
 *   · 出错时能点「刷新余额」当场重查，不用重启软件
 *
 * 非账号型通道（ComfyUI / 云端 API Key）直接隐藏，不占地方。
 */
/**
 * 「provider.kind」→「账号渠道 id」。
 *
 * 只有账号型通道才有"多个号可切"这件事；云端 API Key 通道一个 key 就是一个号。
 * 目前能出图的账号通道只有 loomy-image；文本通道各有自己的 kind（见 core/llm.js），
 * 这里按 providerId / kind 都对一遍。
 */
const ACCOUNT_KIND_TO_CHANNEL = {
  'loomy-image': 'loomy',
  // 文本类：llm 那边的 providerId 是 xxx-acct
  'loomy-acct': 'loomy',
  'raccoon-acct': 'raccoon',
  'trae-acct': 'trae',
  'minimax-acct': 'minimax',
  'workbuddy': 'workbuddy',
  'cline': 'cline',
}

async function renderImageAccountPicker(p) {
  const box = $('#image-account-picker')
  if (!box) return
  // 哪些通道有「多账号」这回事：账号型（登录态在 Our Free Model）才有。
  // 云端 API Key 通道一个 key 就是一个号，没有可切的。
  const channelId = ACCOUNT_KIND_TO_CHANNEL[p?.kind] || ''
  box.style.display = channelId ? '' : 'none'
  if (!channelId) return

  const list = $('#acc-picker-list')
  if (!list) return
  list.textContent = '正在查各账号余额…'
  let rows = []
  let pinned = ''
  try {
    const [r1, r2] = await Promise.all([
      api.accountImageList(channelId),
      api.accountPinned(channelId),
    ])
    if (r1?.ok) rows = r1.data || []
    if (r2?.ok) pinned = r2.data || ''
  } catch (e) {
    list.textContent = `查余额失败：${e?.message || e}`
    return
  }
  list.textContent = ''
  if (!rows.length) {
    list.appendChild(el('p', 'muted', '还没登录账号。点下面的「添加账号」登录一次就会出现在这里。'))
    return
  }

  // 「自动挑」那一行排最前，说明默认行为是什么
  const auto = el('label', 'acc-row acc-row-auto')
  const autoR = el('input')
  autoR.type = 'radio'
  autoR.name = 'acc-pick'
  autoR.checked = !pinned
  autoR.onchange = async () => {
    await api.accountPin(channelId, '')
    renderImageAccountPicker(p)
    toast('已改回自动挑账号（优先用有余额的）')
  }
  auto.appendChild(autoR)
  auto.appendChild(el('span', 'acc-name', '自动（优先有余额、没冷却的账号）'))
  list.appendChild(auto)

  for (const a of rows) {
    const row = el('label', 'acc-row')
    const r = el('input')
    r.type = 'radio'
    r.name = 'acc-pick'
    r.checked = a.ref === pinned
    r.onchange = async () => {
      const r2 = await api.accountPin(channelId, a.ref)
      if (!r2?.ok) return toast(r2?.error || '选中失败', 'error')
      renderImageAccountPicker(p)
      toast(`固定用 ${a.nickname || a.ref.slice(-8)}`)
    }
    row.appendChild(r)
    row.appendChild(el('span', 'acc-name', a.nickname ? `账号 ${a.nickname}` : a.ref))

    // 余额：查不到要和"真的是 0"分开显示，别让人以为号废了
    const hasBal = a.balance !== null && a.balance !== undefined
    const balText = hasBal
      ? `${a.balance} ${a.unit || (channelId === 'cline' ? 'USD' : '积分')}`
      : (a.balanceError ? `余额查不到（${a.balanceError}）` : '余额未知')
    const bal = el('span', 'acc-bal', balText)
    if (hasBal && Number(a.balance) === 0) bal.classList.add('acc-bal-zero')
    else if (hasBal && Number(a.balance) > 0) bal.classList.add('acc-bal-ok')
    row.appendChild(bal)

    if (a.cooling) {
      const mins = Math.max(1, Math.round((a.cooling.until - Date.now()) / 60000))
      const cd = el('span', 'acc-cool', `冷却中 · 约 ${mins} 分钟`)
      cd.title = a.cooling.reason || ''
      row.appendChild(cd)
    }
    list.appendChild(row)
  }
}

// ---------------------------------------------------------------- 生图生态多选栏
// 2026-11-11：按「当前所选模型」列出已装的生态，勾选几个就往 graph 挂几个。
// 生态清单由主进程 image.ecosystemsForModel 按架构聚合 + 扫盘判「已装」。
// 用自增序号防止慢的异步回包覆盖新的面板。
let ecoSeq = 0

async function renderEcosystemPanel(c) {
  const panel = $('#image-eco-panel')
  const sum = $('#eco-sum')
  if (!panel || !sum) return
  const p = c.image.providers[c.image.active]
  const model = p?.model || ''
  panel.style.display = state.ecoPanelOpen ? '' : 'none'
  if (!state.ecoPanelOpen) {
    const ids = (c.image.ecosystem?.[model] || []).filter(Boolean)
    sum.textContent = ids.length ? `已开 ${ids.length} 项生态` : ''
    return
  }
  const seq = ++ecoSeq
  let list = []
  try {
    const r = await api.imageEcosystems(model)
    if (!r.ok) throw new Error(r.error || '拉生态清单失败')
    list = Array.isArray(r.data) ? r.data : []
  } catch (e) {
    if (seq !== ecoSeq) return
    panel.innerHTML = ''
    panel.appendChild(el('div', 'eco-empty', `生态清单读不出来：${e.message}`))
    return
  }
  if (seq !== ecoSeq) return
  panel.innerHTML = ''
  if (!list.length) {
    panel.appendChild(el('div', 'eco-empty', '当前所选模型没有可勾选的生态（生态按模型架构提供）'))
    sum.textContent = ''
    return
  }
  const checked = new Set(c.image.ecosystem?.[model] || [])
  for (const e of list) {
    const row = el('label', 'eco-item' + (e.installed ? '' : ' off'))
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = checked.has(e.id)
    cb.disabled = !e.installed
    cb.onchange = async () => {
      const cur = Array.isArray(state.config.image.ecosystem?.[model])
        ? state.config.image.ecosystem[model] : []
      const set = new Set(cur)
      if (cb.checked) set.add(e.id); else set.delete(e.id)
      // 未装的永远不写进配置，免得下次装好了悄悄自己生效
      const ids = list.filter((x) => x.installed && set.has(x.id)).map((x) => x.id)
      const r = await patchCfg({ image: { ecosystem: { [model]: ids } } }, '生态开关')
      if (r) renderEcoSummary(r, model, list)
    }
    const txt = el('span', '')
    txt.appendChild(el('span', 'eco-label', e.label))
    if (!e.installed) txt.appendChild(el('span', 'eco-desc', '未装（缺权重，勾选无效）'))
    if (e.desc) txt.appendChild(el('span', 'eco-desc', e.desc))
    row.appendChild(cb)
    row.appendChild(txt)
    panel.appendChild(row)
  }
  renderEcoSummary(c, model, list)
}

function renderEcoSummary(c, model, list) {
  const sum = $('#eco-sum')
  if (!sum) return
  const on = (c.image.ecosystem?.[model] || [])
    .filter((id) => list.some((e) => e.id === id && e.installed))
  sum.textContent = on.length ? `已开 ${on.length}/${list.length} 项` : ''
}

function renderVideoSection(c) {
  const provs = c.video?.providers
  if (!provs) { $('#cfg-video-provider').innerHTML = '<option>还没配视频通道</option>'; return }
  providerSelect('#cfg-video-provider', '#video-provider-dots', provs, c.video.active, async (id) => {
    await patchCfg({ video: { active: id } }, '视频通道')
    renderSettings()
  })
  const p = provs[c.video.active]
  const box = $('#video-provider-fields')
  if (!p) { box.style.display = 'none'; return }
  box.style.display = ''
  const isLocalComfy = p.kind === 'comfyui-video'
  const isMagpieVid = p.kind === 'magpie-video'
  // 本地 ComfyUI / 本机 magpie 网关都不要 key —— 别让人对着一个填不进去的框发呆
  setKeyList('cfg-video-key', p.apiKey ?? '', {
    disabled: isLocalComfy || isMagpieVid,
    placeholder: isLocalComfy
      ? '本地通道不需要 Key'
      : isMagpieVid ? '本机 magpie 网关不需要 Key（127.0.0.1:3425）' : 'sk-...',
    onCommit: async (value) => {
      const active = state.config.video.active
      await patchCfg({ video: { providers: { [active]: { apiKey: value } } } }, '视频通道')
    },
  })
  applyKeyRow('#cfg-video-key-row', keyRowHidden('video', p))
  $('#cfg-video-base').value = p.baseUrl ?? ''
  // 模型文件名是 ComfyUI 那边的事实，让用户手改容易打错；这里只读展示，要换算力去改配置
  const modelSel = $('#cfg-video-model')
  if (isLocalComfy) {
    modelSel.innerHTML = ''
    const o = el('option', null, p.unet || p.model || 'Wan2.2 5B')
    o.value = p.model || ''
    o.selected = true
    modelSel.appendChild(o)
    modelSel.disabled = true
    // 本地视频也走同一套能力推断（Wan2.2 / FramePack 之类在规则表里有家族名）
    void paintRefCapLine('video', c.video.active, p.model || '')
  } else {
    modelSel.disabled = false
    fillModelSelect('#cfg-video-model', p.model, (state.builtinModels || {})['video:' + c.video.active], manualModelsFor('video', c.video.active), c.video.active, 'video')
  }
  providerNote('#video-provider-note', p)
  // 本地视频通道也要 ComfyUI 在跑，这里给同一组启停按钮
  const vComfyRow = $('#video-comfy-row')
  if (vComfyRow) vComfyRow.style.display = isLocalComfy ? '' : 'none'
  // FramePack 也有独立的一组启停按钮
  const fpRow = $('#framepack-row')
  const isFramepack = p.kind === 'framepack'
  if (fpRow) fpRow.style.display = isFramepack ? '' : 'none'
  if (isFramepack) refreshFramepackStatus().catch(() => {})
  if (isLocalComfy) refreshComfyStatus().catch(() => {})
  // 本地视频通道的模型清单是 ComfyUI 那边的文件名，不是下拉里能挑的「模型」，
  // 别显示「这家没有可选模型清单，直接填」——那会让人以为自己填错了。
  if (isLocalComfy) {
    $('#video-model-list').innerHTML = ''
    $('#video-model-list').appendChild(
      el('span', 'hint', `模型文件：${p.unet || p.model} · ${p.steps ?? 20} 步 · ${p.fps ?? 16}fps · 上限 ${Math.round((p.maxPixels ?? 590000) / 10000)} 万像素`),
    )
  } else {
    renderModelList('video', c.video.active, p.model, manualModelsFor('video', c.video.active))
  }
  $('#fold-sum-video').textContent = isLocalComfy
    ? `本机 ComfyUI · ${p.unet || p.model}`
    : (p.model ? `${p.label || c.video.active} · ${p.model}` : '未选模型')
  for (const [sel, field] of [['#cfg-video-base', 'baseUrl'], ['#cfg-video-model', 'model']]) {
    $(sel).onchange = async (e) => {
      const active = state.config.video.active
      await patchCfg({ video: { providers: { [active]: { [field]: e.target.value.trim() } } } }, '视频通道')
      renderSettings()
    }
  }
}

/**
 * 剪辑通道：和生图/视频/配音同构 —— **先选供应商，再选模型**。
 *
 * 只有一种形态：选中的那个视觉模型同时干两件事
 *   ① 抽帧看画面（这镜实际拍成什么样、有没有糊/黑/走形）
 *   ② 带着画面结论排剪（哪镜留、压到几秒、删掉）
 * 所以这里没有「看画面」开关 —— 它就是这条通道的固有步骤。
 */
function renderEditSection(c) {
  const block = c.edit ?? {}
  const sel = $('#cfg-edit-provider')
  if (!sel) return

  // 供应商只有「能看图的」那些，由后端真探测得出
  const provs = Object.fromEntries((state.editProviders || []).map((p) => [p.id, p]))
  const curId = block.providerId || ''
  providerSelect('#cfg-edit-provider', '#edit-provider-dots', provs, curId, async (id) => {
    await patchCfg({ edit: { providerId: id, model: '' } }, '剪辑通道')
    renderSettings()
  })

  const p = provs[curId]
  const noteBox = $('#edit-provider-note')
  if (!p) {
    if (noteBox) noteBox.textContent = '还没选剪辑通道。选一个能看图的供应商（智谱 / OpenAI / Claude / Gemini / OpenRouter / OpenCode Go）。'
    $('#fold-sum-edit').textContent = '未选'
    return
  }
  // 这条通道不单独填 key：key 在「文本模型」那一份里，同一家共用。
  //
  // 所以这里**不摆输入框**：一个空的、禁用的大文本框只会让人以为漏填了
  // （用户 m31661 截图里就是这样一个空盒子）。换成一行小提示，把「去哪填」说清。
  const keyInp = $('#cfg-edit-key')
  if (keyInp) {
    setKeyList('cfg-edit-key', '', {
      disabled: true,
      hidden: true,
      placeholder: '不用填：Key 在「文本模型」里，同一家共用',
    })
    const row = $('#cfg-edit-key-row')
    if (row) {
      // 标签原来写着「可填多个，一行一个」—— 这一栏既然共用 key，那句就是假的，改掉
      if (row.firstChild && row.firstChild.nodeType === 3) row.firstChild.nodeValue = 'API Key'
      if (!$('#cfg-edit-key-shared')) {
        const tip = document.createElement('span')
        tip.id = 'cfg-edit-key-shared'
        tip.className = 'key-shared-tip'
        tip.textContent = '跟「文本模型」共用同一把 Key —— 要改就去上面那栏改'
        row.appendChild(tip)
      }
    }
  }
  const baseInp = $('#cfg-edit-base')
  if (baseInp) {
    baseInp.disabled = true
    baseInp.value = ''
    baseInp.placeholder = '不用填：Base URL 也跟「文本模型」那一份走'
  }

  // 模型下拉 = 这一家的视觉型号
  const modelSel = $('#cfg-edit-model')
  if (modelSel) {
    modelSel.innerHTML = ''
    // 顺序跟文本/生图两处同一条规矩：本机网关保序，其余路由组在前。
    // 清单走 mergeModelSources：这样「模型管理」里取消勾选才会真的从这里消失。
    const editModels = mergeModelSources('edit', curId, block.model || '')
    modelSel.disabled = !editModels.length
    const editOrdered = orderModelsFor(curId, editModels)
    for (const m of editOrdered) {
      const o = el('option', null, modelLabelOf(curId, m))
      o.value = m
      if (m === (block.model || '')) o.selected = true
      modelSel.appendChild(o)
    }
    if (!block.model && editModels[0]) modelSel.value = editModels[0]
    modelSel.onchange = async () => {
      await patchCfg({ edit: { model: modelSel.value } }, '剪辑通道')
      renderSettings()
    }
  }

  // 思考强度：看画面要快、排剪要想清楚，所以它跟文本通道分开设
  paintEffortSelect('#cfg-edit-effort', curId, block.reasoningEffort || 'default',
    block.model || ($('#cfg-edit-model')?.value || ''))

  // 每镜抽几帧
  const fr = $('#cfg-edit-frames')
  if (fr) {
    fr.value = block.frames ?? 3
    fr.onchange = async () => {
      const v = Number(fr.value)
      await patchCfg({ edit: { frames: Number.isFinite(v) && v > 0 ? Math.min(9, v) : 3 } }, '剪辑通道')
      renderSettings()
    }
  }

  // 说明：没 key 的照实说，别让人点了才知道不能用
  if (noteBox) {
    noteBox.innerHTML = ''
    noteBox.appendChild(document.createTextNode(
      p.ready
        ? `这家能看图。选中的模型会先看画面、再排剪，一步完成。`
        : `这家还没配 key。到「文本模型 → ${p.label}」里填上，这里就能用了。`,
    ))
    // 删除入口挂在这里 —— 上面那条 innerHTML = '' 会把先挂上的链接抹掉
    addCustomDelete(noteBox, p)
  }

  const list = $('#edit-model-list')
  if (list) {
    list.innerHTML = ''
    list.appendChild(el('span', 'hint',
      `${p.ready ? '就绪' : '未配置'} · 视觉型号 ${p.models?.length ?? 0} 个 · 点「测试当前通道」会真发一张图验一下`))
  }
  $('#fold-sum-edit').textContent = p.ready
    ? `${block.model || p.models?.[0] || ''} · 每镜 ${block.frames ?? 3} 帧`
    : '未配 key'
}

/** 设置 → 媒体 → 音乐通道：选服务商 / 模型，看在线状态，测试当前通道。 */
function renderMusicSection(c) {
  const sel = $('#cfg-music-provider')
  if (!sel) return
  const m = c.music || {}
  const providers = m.providers || {}
  const active = m.active || Object.keys(providers)[0] || ''
  const live = (id) => (state.musicProviders || []).find((x) => x.id === id)

  sel.innerHTML = ''
  for (const [id, p] of Object.entries(providers)) {
    const st = live(id)
    const o = el('option', null, `${p.label || id}${st ? (st.online ? '（在线）' : '（未启动）') : ''}`)
    o.value = id
    if (id === active) o.selected = true
    sel.appendChild(o)
  }
  sel.onchange = async () => {
    await patchCfg({ music: { active: sel.value } }, '音乐通道')
    renderSettings()
  }

  const p = providers[active] || {}
  const st = live(active)
  const models = (st?.models?.length ? st.models : null) || p.models || (state.builtinModels || {})['music:' + active] || []
  fillModelSelect('#cfg-music-model', p.model || models[0] || '', models, [], active, 'music')
  const modelSel = $('#cfg-music-model')
  if (modelSel) {
    modelSel.onchange = async () => {
      await patchCfg({ music: { providers: { [active]: { model: modelSel.value } } } }, '音乐模型')
      renderMusicSection(state.config)
    }
  }

  const note = $('#music-provider-note')
  if (note) note.textContent = p.note || st?.note || ''
  const dur = $('#cfg-music-duration')
  if (dur) dur.value = String(m.duration ?? 30)
  const sum = $('#fold-sum-music')
  if (sum) sum.textContent = `${p.label || active} · ${modelSel?.value || p.model || '未选模型'}${st ? (st.online ? ' · 在线' : ' · 未运行') : ''}`

  const dots = $('#music-provider-dots')
  if (dots) {
    dots.innerHTML = ''
    for (const id of Object.keys(providers)) {
      const one = live(id)
      const dot = el('span', 'pdot' + (one?.online ? ' ok' : ''))
      dot.title = `${providers[id]?.label || id} · ${one?.online ? '在线' : (one?.detail || '未运行')}`
      dots.appendChild(dot)
    }
  }
  const stEl = $('#music-status')
  if (stEl) {
    stEl.textContent = st
      ? (st.online ? `在线 · ${st.models?.length || 0} 个模型可选` : (st.detail || '服务没跑'))
      : '还没探测（点「刷新」）'
  }
  const testBtn = $('#btn-test-music')
  if (testBtn) {
    testBtn.onclick = async () => {
      testBtn.disabled = true
      const list = await loadMusicProviders(true)
      testBtn.disabled = false
      const one = list.find((x) => x.id === active)
      toast(one?.online ? `「${one.label}」在线` : `「${p.label || active}」没在跑：到 开发者 → 本地服务 启动`, one?.online ? 'info' : 'warn')
      if (state.config) renderMusicSection(state.config)
    }
  }
  const refBtn = $('#btn-music-refresh')
  if (refBtn) refBtn.onclick = () => refreshMusicModels()

  // 第一次进设置页：后台探一次三家服务，回来把状态补上
  if (!state.musicProviders) {
    loadMusicProviders().then(() => { if (state.config) renderMusicSection(state.config) }).catch(() => {})
  }
}

function renderTtsSection(c) {
  providerSelect('#cfg-tts-provider', '#tts-provider-dots', c.tts.providers, c.tts.active, async (id) => {
    await patchCfg({ tts: { active: id } }, '配音通道')
    renderSettings()
  })
  const p = c.tts.providers[c.tts.active]
  const box = $('#tts-provider-fields')
  if (!p) { box.style.display = 'none'; return }
  box.style.display = ''
  // 本地通道：edge（本地 python）/ gpt-sovits（本地克隆）都不填 key
  const isLocalTts = p.kind === 'edge' || p.kind === 'gpt-sovits' || p.kind === 'moss-voicegen'
  setKeyList('cfg-tts-key', p.apiKey ?? '', {
    disabled: isLocalTts,
    placeholder: isLocalTts ? '本地通道不需要 Key' : 'sk-...',
    onCommit: async (value) => {
      const active = state.config.tts.active
      await patchCfg({ tts: { providers: { [active]: { apiKey: value } } } }, '配音通道')
    },
  })
  applyKeyRow('#cfg-tts-key-row', keyRowHidden('tts', p))
  // GPT-SoVITS 有独立的一组启停按钮
  const gsvRow = $('#gsv-row')
  const isGsv = p.kind === 'gpt-sovits'
  if (gsvRow) gsvRow.style.display = isGsv ? '' : 'none'
  const gsvBox = $('#gsv-voices-box')
  if (gsvBox) gsvBox.style.display = isGsv ? '' : 'none'
  if (isGsv) {
    refreshGsvStatus().catch(() => {})
    renderGsvVoices().catch(() => {})
  }
  $('#cfg-tts-base').value = p.baseUrl ?? ''
  // 只有豆包要「应用 ID + Access Key」两样一起，其它通道藏起来不占地方
  const appIdRow = $('#tts-appid-row')
  const appIdInput = $('#cfg-tts-appid')
  if (appIdRow && appIdInput) {
    appIdRow.style.display = p.kind === 'doubao-speech' ? '' : 'none'
    appIdInput.value = p.appId ?? ''
  }
  fillModelSelect('#cfg-tts-model', p.model, (state.builtinModels || {})['tts:' + c.tts.active], manualModelsFor('tts', c.tts.active), c.tts.active, 'tts')
  // edge 是本地通道，没有「模型」概念，只有音色
  const ttsModelSel = document.querySelector('#cfg-tts-model')
  if (ttsModelSel) ttsModelSel.disabled = p.kind === 'edge'
  providerNote('#tts-provider-note', p)

  renderModelList('tts', c.tts.active, p.model, manualModelsFor('tts', c.tts.active))
  $('#fold-sum-tts').textContent = p.model ? `${p.label || c.tts.active} · ${p.model}` : '未选模型'

  // 音色清单：能拉的通道（智谱）拉一次并进配置；拉不到也不影响用，
  // 清单只是提示 —— 模型挑清单外的 id 也会照传（core/tts.js resolveVoice）。
  const fetchBtn = $('#btn-tts-fetch-voices')
  const fetchHint = $('#tts-voices-status')
  if (fetchBtn) {
    fetchBtn.disabled = false
    fetchBtn.onclick = async () => {
      fetchBtn.disabled = true
      if (fetchHint) fetchHint.textContent = '正在拉取…'
      const r = await api.fetchVoices(c.tts.active)
      fetchBtn.disabled = false
      if (!r.ok) { if (fetchHint) fetchHint.textContent = r.error || '拉取失败'; return }
      if (!r.data?.ok) { if (fetchHint) fetchHint.textContent = r.data?.error || '这个通道没有清单接口'; return }
      if (fetchHint) fetchHint.textContent = `拉到了 ${r.data.total} 个音色（新增 ${r.data.added} 个）`
      state.config = (await api.getConfig()).data
      renderSettings()
    }
  }

  // MOSS（本地）：exe / 模型 / 音色描述 / 锁定音色 都得能改，换台机器不用翻 config.json。
  const oldMoss = $('#tts-moss-extra')
  if (oldMoss) oldMoss.remove()
  if (String(p.kind || '') === 'moss-voicegen') {
    const wrap = el('div')
    wrap.id = 'tts-moss-extra'
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:8px;'
    const mk = (label, key, value, hint) => {
      const row = el('div', 'form-row')
      row.appendChild(el('span', 'form-label', label))
      const inp = el('input', 'input')
      inp.value = value ?? ''
      inp.placeholder = hint || ''
      inp.onchange = async () => {
        await patchCfg({ tts: { providers: { [c.tts.active]: { [key]: inp.value.trim() } } } }, 'MOSS 设置')
      }
      row.appendChild(inp)
      wrap.appendChild(row)
    }
    mk('exe（显卡版）', 'cliPath', p.cliPath, 'windows-cuda-release\\bin\\audiocpp_cli.exe')
    mk('exe（CPU 版）', 'cliPathCpu', p.cliPathCpu, 'windows-cpu-release\\bin\\audiocpp_cli.exe')
    mk('模型 .gguf', 'ggufPath', p.ggufPath, 'moss_voicegen_q8_0_codec_f16_decode.gguf')
    mk('默认音色描述', 'instruct', p.instruct, 'A warm young adult female Mandarin voice…')
    const lockRow = el('div', 'form-row')
    lockRow.appendChild(el('span', 'form-label', '锁定音色'))
    const lock = el('input')
    lock.type = 'checkbox'
    lock.checked = Boolean(p.lockVoice)
    lock.onchange = async () => {
      await patchCfg({ tts: { providers: { [c.tts.active]: { lockVoice: lock.checked } } } }, 'MOSS 设置')
    }
    lockRow.appendChild(lock)
    lockRow.appendChild(el('span', 'hint', '开启后 MOSS 只造参考音，正式配音转给克隆通道（跨句音色不漂）'))
    wrap.appendChild(lockRow)
    box.appendChild(wrap)
  }

  // 「按描述生成音色」：只有 MiniMax 有 voice_design，其它通道藏起来。
  const designBtn = $('#btn-tts-design-voice')
  if (designBtn) {
    const canDesign = String(p.kind || '') === 'minimax-tts'
    designBtn.style.display = canDesign ? '' : 'none'
    designBtn.onclick = () => designVoiceForProvider(c.tts.active)
  }
}

/**
 * 设置页：按描述生成一个音色并加进当前通道的音色清单。
 * 生成完立刻把配置读回来重画，新音色马上能选。
 */
async function designVoiceForProvider(providerId) {
  const prompt = await askText({
    title: '按描述生成一个音色',
    desc: '用一两句话描述声音：年龄、性别、音色质地、语气、口音。生成出来的 voice_id 会加进当前通道的音色清单。',
    value: '',
    placeholder: '成年女声，温柔偏哑，语速慢…',
  })
  if (prompt == null) return
  if (!prompt.trim()) return toast('描述是空的，生成不了', 'warn')
  const previewText = await askText({
    title: '试听台词',
    desc: '生成的音色会念这一句。留空就用默认的一句。',
    value: '',
    placeholder: '留空就用默认的一句',
  })
  if (previewText == null) return

  const r = await withProgress('voiceDesign', '生成音色', '正在让 MiniMax 按描述生成音色…',
    () => api.designVoice(providerId, { prompt, previewText }))
  if (!r?.ok) return toast(r?.error || '生成失败', 'error')
  const d = r.data || {}
  if (!d.ok) return toast(d.detail || '生成失败', 'error')
  toast(`音色生成好了：${d.voiceId}${d.registered ? '（已加入音色清单）' : ''}`)
  state.config = (await api.getConfig()).data
  renderSettings()
}

// ==================================================================== 拖拽调宽

// 三栏宽度都要夹住，否则窗口一变窄就横向溢出（卡片被挤到视口外）
//
// 布局是「左项目栏（定宽）| 中卡牌区（吃掉剩余）| 右 Agent（定宽）」，
// 所以只有左右两道是用户拖的，中间那道是 flex 出来的 1fr。
// 夹的逻辑因此反过来：拖左栏 / 右栏的时候，都要保证中间还剩得下 CARDS_MIN。
const RAIL_MIN = 140
const RAIL_MAX = 420
const RAIL_FALLBACK = 210
const CHAT_MIN = 300
/**
 * Agent 栏的绝对上限。
 *
 * 真正起作用的是「能拉到中栏一半」那条规则（见 clampChatWidth），这里只是
 * 一个兜底：超宽屏（2560 以上）按一半算会给出 1100+ 的 Agent 栏，那不是拉宽
 * 是换了个页面，所以再压一道。原来是写死的 640 —— 用户在 1440 的屏上拖到
 * 640 就到头了，中栏还剩 700 多，看起来就是「只能往左拉一点点」（m12734）。
 */
const CHAT_MAX = 1200
const CHAT_FALLBACK = 380
const CARDS_MIN = 420 // 必须和 style.css 里 minmax(420px, 1fr) 对齐
const GUTTER = 6 // 两条拖拽条

function railWidth() {
  const w = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--rail-width'), 10)
  return Number.isFinite(w) && w > 0 ? w : RAIL_FALLBACK
}

function chatWidth() {
  const w = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--chat-width'), 10)
  return Number.isFinite(w) && w > 0 ? w : CHAT_FALLBACK
}

/** 左栏夹在 140–420，同时给中间的卡牌区留够 CARDS_MIN。 */
function clampRailWidth(w, chatW = chatWidth()) {
  // 右栏现在是多宽就得算进去，不然左栏一拖宽就把中间挤爆
  const room = window.innerWidth - (chatW + GUTTER * 2 + CARDS_MIN)
  const max = Math.max(RAIL_MIN, Math.min(RAIL_MAX, room))
  return Math.round(Math.max(RAIL_MIN, Math.min(w, max)))
}

/**
 * 右栏（Agent）夹在 CHAT_MIN–CHAT_MAX，同时给中间的卡牌区留够 CARDS_MIN。
 *
 * 用户的原话是「只能往左拉一点点，做到可以拉到中栏一半的位置」（m12734）。
 * 算一下就知道「中栏一半」和「中栏留 CARDS_MIN」其实是同一件事：
 * 1440 的窗口、左栏 210，Agent 380 时中栏是 838，它的一半是 419 ≈ CARDS_MIN(420)。
 * 也就是说**只要把 CHAT_MAX 这个写死的 640 松开，room 这一条天然就允许
 * 拖到「中栏只剩一半」**，不需要另写一套「一半」的算法。
 */
function clampChatWidth(w, railW = railWidth()) {
  const room = window.innerWidth - (railW + GUTTER * 2 + CARDS_MIN)
  const max = Math.max(CHAT_MIN, Math.min(CHAT_MAX, room))
  return Math.round(Math.max(CHAT_MIN, Math.min(w, max)))
}

function applyRailWidth(w) {
  document.documentElement.style.setProperty('--rail-width', `${clampRailWidth(w)}px`)
  // 左栏占多了，右栏得退一步，否则中间被挤没
  applyChatWidth(chatWidth())
}

function applyChatWidth(w) {
  document.documentElement.style.setProperty('--chat-width', `${clampChatWidth(w)}px`)
}

/**
 * 用户「想要的」栏宽 —— 拖拽时更新，保存时落盘。
 *
 * 不能直接拿 CSS 变量当真相：那个值是按当前窗口夹过的，
 * 窗口变小一次就会被改小，再放大也回不去（老代码就是这么把 333 存成 140 的）。
 */
let savedRail = RAIL_FALLBACK
let savedChat = CHAT_FALLBACK

/**
 * Agent 区是不是收起来了。
 *
 * 收起时 --chat-width 设 0、#resizer 与 #chat-pane 一起 display:none
 * （见 style.css 的 #app.chat-folded）。**不删 savedChat** —— 展开时要回到
 * 原来那个宽度，不能因为收起来一次就忘掉用户拖到 520。
 */
let chatCollapsed = false

function applyChatFold() {
  const app = $('#app')
  if (!app) return
  app.classList.toggle('chat-folded', chatCollapsed)
  const unfold = $('#btn-unfold-chat')
  if (unfold) unfold.hidden = !chatCollapsed
  const fold = $('#btn-fold-chat')
  if (fold) {
    fold.textContent = chatCollapsed ? '‹' : '›'
    fold.title = chatCollapsed ? '展开 Agent 区' : '收起 Agent 区，把宽度还给卡牌区'
  }
  document.documentElement.style.setProperty('--chat-width', chatCollapsed ? '0px' : `${clampChatWidth(savedChat, savedRail)}px`)
  // 中栏是 1fr，收起后自己会吃掉那块宽度；但 minmax(420px,1fr) 的下限还挂着，
  // 不用动。窗口 resize 时 applyLayoutNow 也会再算一次，这里只管立刻生效。
}

function setChatCollapsed(v) {
  chatCollapsed = Boolean(v)
  applyChatFold()
}

/** 按「想要的」宽度落一次，顺手按当前窗口夹好两道。 */
function applyLayoutNow() {
  if (chatCollapsed) {
    // 收起状态下窗口尺寸变了，只夹左栏；右栏保持 0
    const rw = clampRailWidth(savedRail, CHAT_MIN)
    document.documentElement.style.setProperty('--rail-width', `${rw}px`)
    document.documentElement.style.setProperty('--chat-width', '0px')
    return
  }
  const rw = clampRailWidth(savedRail, savedChat)
  const cw = clampChatWidth(savedChat, rw)
  document.documentElement.style.setProperty('--rail-width', `${rw}px`)
  document.documentElement.style.setProperty('--chat-width', `${cw}px`)
}

async function restorePaneWidth() {
  let rw = NaN
  let cw = NaN
  let collapsed = false
  try {
    const r = await api.getUiLayout()
    if (r?.ok && r.data) {
      rw = Number(r.data.railWidth)
      // 新字段叫 chatWidth；老配置里存的是 cardsWidth（那会儿右栏就是对话区），
      // 读一下它当兜底，升级用户的栏宽不至于跳回默认值。
      cw = Number(r.data.chatWidth)
      if (!Number.isFinite(cw) || cw <= 0) cw = Number(r.data.cardsWidth)
      // 上次是不是收着 Agent 区
      collapsed = Boolean(r.data.agentCollapsed)
    }
  } catch {
    // 主进程没起来 / 老版本没有这个 IPC，落到下面的兜底
  }
  // 老配置里没有 ui 段：退回 localStorage（升级用户不至于丢上一次的布局）
  if (!(rw >= RAIL_MIN)) {
    const v = Number(localStorage.getItem('railWidth'))
    rw = v >= RAIL_MIN ? v : RAIL_FALLBACK
  }
  if (!(cw >= CHAT_MIN)) {
    const v = Number(localStorage.getItem('chatPaneWidth')) || Number(localStorage.getItem('cardsPaneWidth'))
    cw = v >= CHAT_MIN ? v : CHAT_FALLBACK
  }
  savedRail = rw
  savedChat = cw
  chatCollapsed = collapsed
  applyLayoutNow()
  applyChatFold()
  // 首帧 window.innerWidth 可能还不是最终值（最大化/还原要等 layout），
  // 等两帧再按真实宽度夹一次，免得一上来就写进一个越界值。
  requestAnimationFrame(() => requestAnimationFrame(applyLayoutNow))
  window.addEventListener('resize', applyLayoutNow)
}

/** 通用拖拽：handle 拖多少，target 就改多少。 */
function bindDrag(handleSel, ifLeftPane) {
  const h = $(handleSel)
  if (!h) return
  let dragging = false
  h.addEventListener('mousedown', (e) => {
    dragging = true
    e.preventDefault()
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  })
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return
    if (ifLeftPane) {
      savedRail = clampRailWidth(e.clientX, savedChat)
      applyRailWidth(savedRail)
    } else {
      // 右栏是「窗口右边到这条拖拽条」的距离，拖条往左 = 右栏变宽
      savedChat = clampChatWidth(window.innerWidth - e.clientX, savedRail)
      applyChatWidth(savedChat)
    }
  })
  window.addEventListener('mouseup', () => {
    if (!dragging) return
    dragging = false
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    // 只记在内存里，落盘要等用户按「保存界面」——随手拖一下不该被记住
  })
}

function bindResizer() {
  bindDrag('#rail-resizer', true)
  bindDrag('#resizer', false)
}

/**
 * 「保存界面」：把三栏宽度 + 窗口位置大小写进 config.json。
 *
 * 必须拍照式的存「用户想要的宽度」（savedRail/savedChat），
 * 而不是 CSS 变量里那个已经被当前窗口夹过的值 —— 否则窗口小的时候
 * 保存一次，宽度就被永久钉在边界上了。
 */
async function saveUiLayout() {
  // 注意：这里**不能**用 railWidth() 重新读一遍 —— 它读的是 CSS 变量，
  // 那个值已经被当前窗口宽度夹过了。窗口小的时候保存一次，
  // 宽度就被永久钉在边界值上（老 localStorage 方案就是这么坏的）。
  const btn = $('#btn-save-ui')
  if (btn) btn.disabled = true
  try {
    const wb = await api.getWindowBounds().catch(() => null)
    const r = await api.saveUiLayout({
      railWidth: savedRail,
      chatWidth: savedChat,
      agentCollapsed: chatCollapsed,
      // 拿不到真实矩形就不传 window：主进程会保留上一次有效的矩形（P1-7）。
      ...(wb?.ok && wb.data ? { window: { x: wb.data.x, y: wb.data.y, width: wb.data.width, height: wb.data.height, maximized: wb.data.maximized } } : {}),
    })
    if (!r?.ok) throw new Error(r?.error || '保存失败')
    toast('界面大小已保存，下次打开原样还原')
  } catch (e) {
    toast(friendly(e), 'error')
  } finally {
    if (btn) btn.disabled = false
  }
}

// ==================================================================== go

// 调试口：CDP 里能直接看 state / 调 api，省得每次都靠 DOM 反推。
window.__dbg = {
  state, api, refreshProject, openProject, importNovel, runNovelSummary, runChapters,
  // 验收常要用到的那几个（模块作用域里，外部拿不到）
  beginTask, updateTask, endTask, renderTaskBar,
  goTab, exitPane,
  openCardModal, openCharacterModal, openProjectModal, openChapterModal,
  openStyleManager, openEditPlanModal, runEditPlan,
  currentChapter, chapterShots, renderToolbar, renderCards,
}

/**
 * 离屏界面自测的钩子（core/concat/ui.test.mjs 用）。
 *
 * 为什么单独留一份而不是复用 __dbg：验收脚本要能**直接驱动**重绘和换人，
 * 而不是靠模拟点击去猜。这里列出来的都是「渲染层真行为」的函数本身，
 * 和界面按钮走的是同一条路 —— 测到的就是真路径，不是另一套实现。
 */
window.__manjuTestHooks = {
  state,
  loadEditorState,
  syncWhoSwitch,
  renderMessages,
  switchWho,
  // 换人下拉：名单要主进程给，界面只负责画。离屏自测得能先拉一次名单
  // （否则下拉里空着、点不到人），也得能按 id 直驱选人这条路。
  loadPresets,
  selectPreset,
  currentAgent,
  isEditor,
  // 参考能力（「这个模型能吃几张图/几段音频」）：离屏自测直接驱动真函数，
  // 验的是推断结果与那行文案，不是另一套桩。
  paintRefCapLine,
  refCapLine,
  refCapOfModel,
  loadRefCaps,
  REF_CAP_CACHE,
  // 参考图 / 参考音频的「这次用哪些」弹窗：离屏自测直接驱动真弹窗，
  // 验的是勾选约束与返回结构，不是另一套桩。
  askShotRefViews,
  askShotRefPick,
  askVoiceRefPick,
  runAudios,
  // 制作任务中心 / 本地能力控制台：离屏自测直接驱动这几个真函数，
  // 验的是设置页初始化、下拉清单、断点列表与只读结果区，不是另一套桩。
  populateFlowActions,
  refreshFlowRuns,
  runFlowAction,
  flowSetStatus,
  renderSettings,
  // 主界面「检查角色一致性」：离屏自测直接驱动真报告渲染。
  runIdentityCheck,
  renderIdentityReport,
  closeIdentityModal,
  // Agent 续跑进度：离屏自测直接驱动真设置渲染。
  renderAgentProgress,
  refreshAgentProgress,
  // 内置工作区：离屏自测直接驱开窗的真函数。
  openWorkspaceWindow,
  // 过程标签 + 排队消息：离屏自测要能伪造一轮事件、看标签怎么定格，
  // 也要能不花钱地验「忙时入队、跑完逐条发」这条链路。
  renderRich,
  bubble,
  get trace() { return AGENT_TRACE },
  get traceDone() { return AGENT_TRACE_DONE },
  get queue() { return AGENT_QUEUE },
  get busy() { return agentBusy },
  send,
  sendNow,
  pushTrace,
  finishTrace,
  settleTrace,
  settleThink,
  archiveTrace,
  clearTrace,
  mountTrace,
  repaintTrace,
  traceBox,
  traceLine,
  thinkLabel,
  pickLabel,
  traceSummary,
  isSkillStep,
  stepTitle,
  queueRender,
  queuePush,
  queuePump,
  queueSendNow,
  queueEditSave,
  queueEditCancel,
  queueOf,
  agentAct,
  lastReply,
  // 仅供自测：agentBusy 与发送通道都是模块内变量，外面只能读不能写。
  // 不开口子的话，「忙时入队」只能靠真跑一轮来测 —— 那要花真钱真时间。
  setAgentStatus,
  _setBusy(v) { agentBusy = Boolean(v); queueRender() },
  _setSendOverride(fn) { agentSendOverride = typeof fn === 'function' ? fn : null },
}

/**
 * 启动：先让开屏动画跑完，再放行主界面。
 *
 * 动画最短 0.9 秒（在 splash.js 的 MIN_MS）；如果 boot() 更慢（读配置、列项目），
 * 就以 boot 为准 —— 宁可让开屏多停一会儿，也不要让用户看到半截界面。
 *
 * 环里的进度是「缓爬到 78% 停住，真好了再补满」，所以这里只要在结束时说一声。
 */
async function start() {
  try {
    await boot()
  } catch (e) {
    // boot 自己会走 fatal()，这里只保证开屏不会永久盖住界面
    console.error(e)
  }
  initModelPicker({
    api,
    getConfig: () => state.config || {},
    patchCfg,
    refreshModelList,
    toast,
    mergeSources: (kind, providerId) => mergeModelSources(kind, providerId, ''),
    labelOf: (providerId, id) => modelLabelOf(providerId, id),
    orderModels: (providerId, list) => orderModelsFor(providerId, list),
  })
  mountModelPickers()
  // 实时模型清单 + magpie 账本监听：从启动就挂着，改路由 / 加删供应商当场生效，不用等进设置
  startMagpieRoutesFeed()
  startLiveModelsFeed()
  // 每个「模型管理」按钮：data-mp-manage="<kind>"，供应商取当前通道
  for (const b of document.querySelectorAll('[data-mp-manage]')) {
    const kind = b.dataset.mpManage
    b.onclick = () => {
      // 剪辑通道特殊：它的供应商存在 edit.providerId，其余通道存在 <kind>.active。
      // 统一读 .active 会把 edit 读成空值，按钮就哑了。
      const pid = (kind === 'edit' ? state.config?.edit?.providerId : state.config?.[kind]?.active) || ''
      if (!pid) return toast('先挑一家供应商', 'warn')
      void openModelManager(kind, pid)
    }
  }
  if (window.WishSplash) window.WishSplash.done()
  else {
    const el0 = document.getElementById('splash')
    if (el0) el0.remove()
  }
}

start()
  // 启动完成（成功或失败都算）：告诉 error-guard 这一页起来了，别再弹「没能启动」。
  .then(
    () => window.__markBooted?.(),
    () => window.__markBooted?.(),
  )

// 设置 → 专家包 里装/删/选用之后（2026-12-19）：右栏「谁在干活」下拉与快捷话术跟着刷新。
window.addEventListener('manju:experts-changed', (e) => {
  if (e?.detail?.mode && e.detail.mode !== 'drama') return
  loadExperts().then(() => { if (state.presets) syncWhoSwitch() }).catch(() => {})
})
