/**
 * Skill 的「分区（按种类归类）」与「优先级」。
 *
 * 为什么要有它（2026-12-24 用户要求）：
 *   两个模式一边就有三五十个 skill，全平铺着列表，人要靠名字认「哪个是去AI味的、
 *   哪个是拆书的」；而 Agent 那边的 Skill 目录也是平铺的，同类有好几个时它挑哪个
 *   全看运气。所以这里补两件最小的东西：
 *     ① 归类：每个 skill 落进一个分区（去AI味 / 正文写作 / 选题大纲 / …），界面按分区渲染；
 *     ② 优先级：同类里排在前面的默认先用（出厂把 novel-anti-ai-polish 钉在小说侧最前）。
 *
 * 三条设计约束：
 *   · **出厂判断 + 手动覆盖**：分区先按内置表判，人拖过之后以人为准（跟 skill-scope.js 的
 *     归属一个路子）。认不出的一律进 'other'，绝不硬塞进某个正经分区 —— 塞错了 Agent
 *     会照着错的分类去读 skill。
 *   · **按模式分两份**：短剧的 short-drama-storyboard 和小说的 scene-craft 不是一套分类，
 *     同名 skill 在两边也可能是不同的东西（见 skill-switch.js 同样的理由）。
 *   · **优先级只是排序权重**：0 = 没设过。数字大的排前面。它是「先看哪个」，不是许可 ——
 *     停用仍然由 skill-switch.json 说了算。
 *
 * 存储：<数据根>/skill-cats.json
 *   { "novel": { "assign": { "expand": "plan" }, "pin": { "novel-anti-ai-polish": 100 } },
 *     "drama": { "assign": {}, "pin": {} } }
 * 文件不存在 = 全按出厂判断，这是正常状态。读坏了也按空表处理（分类丢了不该让 Skill 页打不开）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { dataRoot } from '../store.js'
import { normalizeMode } from '../modes.js'

const FILE_NAME = 'skill-cats.json'

/**
 * 分区表。dirs 是精确点名（目录名）—— 绝大多数靠它，判得准；
 * words 是给以后新装的、没在表里的 skill 兜底用的关键词。
 * 顺序就是界面上分区从上往下的顺序（other 永远最后）。
 */
export const CATEGORIES = {
  novel: [
    {
      key: 'deslop',
      label: '去AI味 · 拟人',
      hint: '把已写好的正文改得不像 AI、降朱雀等检测率',
      dirs: ['novel-anti-ai-polish', 'story-deslop', 'deslop-pro-max', 'aidetect', 'human', 'sepia'],
      words: ['去ai', '去 ai', 'ai味', 'ai 味', 'deslop', 'anti-ai', '朱雀', '人味', '降ai'],
    },
    {
      key: 'write',
      label: '正文写作 · 扩写',
      hint: '从大纲/细纲写成正文、扩写、续写、对白与场景',
      dirs: ['expand', 'story-long-write', 'story-short-write', 'novel-writing', 'novel-chapter-sop',
        'novel-craft-qc', 'fanqie-baokuan-novel', 'qidian-novel-pro', 'qimao-novelist', 'tomato-novelist',
        'interactive-fiction', 'dialogue-systems', 'scene-craft', 'human-writing', 'visual-novel'],
      words: ['正文', '章节', '写作', '扩写', '续写', '对白', '场景', 'write', 'prose', 'fiction'],
    },
    {
      key: 'plan',
      label: '选题 · 大纲 · 结构',
      hint: '立项、前提、卷纲章纲、爽点钩子金手指这类结构设计',
      dirs: ['plot-structure', 'premise-workshop', 'goldfinger', 'hook', 'shuangdian', 'theme-craft', 'brainstorm'],
      words: ['大纲', '细纲', '卷纲', '结构', '选题', '前提', '爽点', '钩子', '金手指', 'outline', 'premise', 'plot', 'theme'],
    },
    {
      key: 'character',
      label: '人物 · 设定 · 世界观',
      hint: '角色卡、人物弧、世界观与地点体系',
      dirs: ['character-analysis', 'character-management', 'worldbuilding'],
      words: ['角色', '人物', '世界观', '设定', '地点', 'character', 'worldbuilding', 'persona'],
    },
    {
      key: 'qc',
      label: '连戏 · 审校 · 质检',
      hint: '一致性、伏笔回收、章节审阅、定稿质检',
      dirs: ['continuity-check', 'long-form-continuity', 'series-continuity', 'novel-consistency-guards',
        'novel-finalization', 'review-chapter', 'story-review'],
      words: ['连戏', '连续', '一致性', '伏笔', '审', '质检', '定稿', 'continuity', 'review', 'consistency', 'guard'],
    },
    {
      key: 'analyze',
      label: '拆书 · 扫榜 · 学文风',
      hint: '拆别人的书、看榜单风向、逆向导入、蒸馏作者风格',
      dirs: ['story-long-analyze', 'story-short-analyze', 'story-long-scan', 'story-short-scan',
        'story-import', 'perfectly-replicate-writing-skills', 'voice-style'],
      words: ['拆文', '拆书', '拆解', '扫榜', '排行', '语感', '文风', '风格', 'analyze', 'scan', 'style', '导入'],
    },
    {
      key: 'publish',
      label: '发布 · 封面 · 包装',
      hint: '建书资料、书名简介、封面图',
      dirs: ['story-publish', 'story-cover'],
      words: ['发布', '上架', '建书', '简介', '书名', '封面', 'publish', 'cover'],
    },
    {
      key: 'flow',
      label: '流程 · 工具箱 · 教学',
      hint: '主入口路由、基础设施部署、交接笔记、写作教练',
      dirs: ['story', 'story-setup', 'session-handoff', 'writing-coach'],
      words: ['工具箱', '主入口', '部署', '交接', 'handoff', 'setup', '教练', '教学', 'dashboard'],
    },
    { key: 'other', label: '未分类', hint: '认不出归哪类的都在这儿', dirs: [], words: [] },
  ],
  drama: [
    {
      key: 'dev',
      label: '立项 · 开发 · 统筹',
      hint: '项目配置、形态选型、导演阐述、分集规划',
      dirs: ['short-drama', 'short-drama-develop'],
      words: ['立项', '开发', '配置', '导演阐述', '分集', '统筹', 'develop'],
    },
    {
      key: 'script',
      label: '剧本 · 台本',
      hint: '写/改单集剧本、把大纲写成剧本',
      dirs: ['short-drama-write', 'novel-script', 'novel-outline'],
      words: ['剧本', '台本', '分集大纲', 'script'],
    },
    {
      key: 'assets',
      label: '视觉设定 · 角色道具',
      hint: '人物造型、场景道具、声线与连戏锁',
      dirs: ['short-drama-assets', 'novel-art', 'novel-characters', 'character-refs'],
      words: ['视觉设定', '造型', '道具', '场景设定', '声线', '立绘', 'assets', 'refs'],
    },
    {
      key: 'board',
      label: '分镜 · 场面调度',
      hint: '拆镜、镜头表、首尾帧设计',
      dirs: ['short-drama-storyboard', 'novel-storyboard', 'novel-staging'],
      words: ['分镜', '镜头表', '场面调度', 'storyboard', 'shot'],
    },
    {
      key: 'prompt',
      label: '出图出片提示词',
      hint: '静态图/视频提示词与各家提示词库',
      dirs: ['short-drama-image-prompts', 'short-drama-video-prompts', 'jimeng-prompt-library', 'h3-image-prompt-writing'],
      words: ['提示词', 'prompt'],
    },
    {
      key: 'gen',
      label: '生成 · 出图出片',
      hint: '真的调接口跑图/跑视频/跑配音',
      dirs: ['short-drama-produce', 'doubao-canvas', 'dreamina-free-credits', 'comfyui-skill-openclaw', 'magpie-image-gen'],
      words: ['生成', '生图', '跑图', '出图', '出片', '画布', 'comfyui', '豆包', '即梦', 'dreamina', 'magpie', 'produce'],
    },
    {
      key: 'edit',
      label: '剪辑 · 渲染 · 后期',
      hint: '剪辑单、字幕、响度、渲染导出与各类剪辑工具',
      dirs: ['short-drama-edit', 'hyperframes', 'ffmpeg-skill', 'video-recap', 'cli-anything-shotcut',
        'cli-anything-kdenlive', 'cli-anything-obs-studio', 'cli-anything-openscreen',
        'cli-anything-quietshrink', 'cli-anything-videocaptioner'],
      words: ['剪辑', '剪成', '字幕', '响度', '渲染', '导出', 'recap', 'ffmpeg', 'shotcut', 'kdenlive', 'obs', 'caption', 'edit'],
    },
    {
      key: 'audio',
      label: '配音 · 配乐 · 音效',
      hint: '乐谱渲染、混音、多轨工程',
      dirs: ['anyaudio-scoring', 'anyaudio-clipbay'],
      words: ['配乐', '音效', '混音', '旁白', '音乐', '音轨', 'audio', 'music', 'sound', 'scoring'],
    },
    {
      key: 'analyze',
      label: '拆解 · 对标 · 参考',
      hint: '拆成片/拆原著、量尺子、参考视频分析',
      dirs: ['short-drama-breakdown', 'short-drama-novel-analyze', 'video-reference'],
      words: ['拆解', '对标', '拆这本', '反推', '参考视频', 'breakdown', 'analyze'],
    },
    {
      key: 'qc',
      label: '审查 · 连戏 · 质检',
      hint: '独立审查、跨场跨镜连戏、问题归因',
      dirs: ['short-drama-review'],
      words: ['审查', '连戏', '复核', '问题单', 'review'],
    },
    {
      key: 'tool',
      label: '工具 · 自动化',
      hint: '浏览器自动化、方法索引、会话交接',
      dirs: ['browser-cdp', 'methods-index', 'session-handoff'],
      words: ['浏览器', 'cdp', '命令行', 'cli', '自动化', '交接', 'handoff', '索引'],
    },
    { key: 'other', label: '未分类', hint: '认不出归哪类的都在这儿', dirs: [], words: [] },
  ],
}

/**
 * 出厂优先级。数字越大越靠前（0 = 没设过）。
 * novel-anti-ai-polish 钉在小说侧最前：用户要求「默认先用这个去AI味的 skill，
 * 其他去AI味的排后面」。人在界面上「设为优先 / 取消优先」会写进 pin，覆盖这里。
 */
const FACTORY_PIN = {
  novel: { 'novel-anti-ai-polish': 100 },
  drama: {},
}

// 注意 CATEGORIES 的值是「分区数组」，取 key 要摊开（Object.keys 拿到的是下标）。
const ALL_KEYS = new Set([
  ...CATEGORIES.novel.map((c) => c.key),
  ...CATEGORIES.drama.map((c) => c.key),
])

function file(root) {
  return path.join(root, FILE_NAME)
}

function emptyMode() {
  return { assign: {}, pin: {} }
}

/** 读全表。坏文件按空表处理 —— 分类丢了不该让 Skill 页打不开。 */
function readFresh(root) {
  const out = { drama: emptyMode(), novel: emptyMode() }
  try {
    const j = JSON.parse(fs.readFileSync(file(root), 'utf8'))
    for (const mode of ['drama', 'novel']) {
      const raw = j?.[mode] || {}
      const assign = raw && typeof raw.assign === 'object' ? raw.assign : {}
      const pin = raw && typeof raw.pin === 'object' ? raw.pin : {}
      for (const [k, v] of Object.entries(assign)) {
        const key = String(k || '').trim()
        const val = String(v || '').trim()
        if (key && val && CATEGORIES[mode].some((c) => c.key === val)) out[mode].assign[key] = val
      }
      for (const [k, v] of Object.entries(pin)) {
        const key = String(k || '').trim()
        const n = Number(v)
        if (key && Number.isFinite(n)) out[mode].pin[key] = n
      }
    }
  } catch { /* 没文件 / 坏了：全按出厂判断 */ }
  return out
}

/**
 * 按 mtime 缓存一次读取。
 *
 * 为什么要缓存：listSkills 要对每个 skill 问一次归类，小说侧五十来个就是五十次
 * 读盘 + 解析（每次请求都要重建 Skill 目录，等于把这点开销乘在每一轮对话上）。
 * 用 mtime 而不是「只在写入时失效」：外部（我自己在编辑器里改这个 json）也能生效。
 */
let cache = { root: '', mtime: -1, data: null }

function readAll(root) {
  let mtime = -1
  try {
    mtime = fs.statSync(file(root)).mtimeMs
  } catch { /* 还没建过 */ }
  if (cache.root === root && cache.mtime === mtime && cache.data) return cache.data
  const data = readFresh(root)
  cache = { root, mtime, data }
  return data
}

function writeAll(root, all) {
  fs.mkdirSync(root, { recursive: true })
  // 临时名带 pid + 时间戳：两处同时保存（设置页连点、小说侧与短剧侧各开一页）
  // 不会把对方的半截 JSON rename 上来（同 skill-switch.js 的教训）。
  const tmp = `${file(root)}.tmp-${process.pid}-${Date.now().toString(36)}`
  try {
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2), 'utf8')
    fs.renameSync(tmp, file(root))
    cache = { root, mtime: -1, data: null } // 让下一次读重新拿
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch { /* 没建出来 */ }
    throw e
  }
}

function rootOrEmpty() {
  try {
    return dataRoot()
  } catch {
    return ''
  }
}

function trimKey(dir) {
  return String(dir || '').trim()
}

/** 关键词匹配。英文 / 数字词必须按词边界，中文词按子串。 */
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const reCache = new Map()
function wordHit(hay, word) {
  const w = String(word || '').toLowerCase().trim()
  if (!w) return false
  // 纯 ASCII 词按词边界：不然 'script' 会命中 'DESCRIPTION'、'edit' 命中 'edition'，
  // 把 skill 归到八竿子打不着的分区里（实测 drama-dir-slug 就是这么被塞进 script 的）。
  if (/^[\x00-\x7f]+$/.test(w)) {
    let re = reCache.get(w)
    if (!re) {
      re = new RegExp(`(^|[^a-z0-9])${escRe(w)}([^a-z0-9]|$)`)
      reCache.set(w, re)
    }
    return re.test(hay)
  }
  return hay.includes(w)
}

/** 表里精确点名（目录名）—— 判得准，不受描述文案改动影响。 */
function pickExact(table, key) {
  for (const c of table) {
    if (c.key === 'other') continue
    if ((c.dirs || []).includes(key)) return c.key
  }
  return ''
}

/** 关键词兜底。 */
function pickWords(table, key, hay) {
  let best = ''
  let bestScore = 0
  for (const c of table) {
    if (c.key === 'other') continue
    let score = 0
    for (const w of c.words || []) if (wordHit(hay, w)) score += 1
    if (score > bestScore) { best = c.key; bestScore = score }
  }
  return bestScore > 0 ? best : ''
}

/** 这个 skill 在当前模式下属于哪个分区。 */
export function categoryOf(mode = 'drama', dir = '', description = '') {
  const want = normalizeMode(mode)
  const other = want === 'novel' ? 'drama' : 'novel'
  const own = CATEGORIES[want] || []
  const foreign = CATEGORIES[other] || []
  const key = trimKey(dir)
  if (!key) return 'other'
  const root = rootOrEmpty()
  if (root) {
    const manual = readAll(root)[want].assign[key]
    if (manual) return manual
  }
  const hay = `${key} ${String(description || '')}`.toLowerCase()
  // ① 本模式点名 → ② 对面点名 → ③ 本模式关键词 → ④ 对面关键词 → ⑤ other
  //
  // 为什么「对面的点名」要排在「本模式的关键词」前面：ffmpeg / 豆包画布 / 即梦提示词
  // 这类通用 skill 同时出现在两边的清单里，本模式的词表里总有几个词能蹭上
  // （「角色」「设定」），结果就是把出图工具归进「人物 · 设定」这种荒唐分区。
  // 对面那张表是精确点过名的，信它。
  return pickExact(own, key) || pickExact(foreign, key) || pickWords(own, key, hay) || pickWords(foreign, key, hay) || 'other'
}

/** 手动归类；cat 传空 / 'reset' 等于撤销。 */
export function setCategory(mode = 'drama', dir = '', cat = '') {
  const want = normalizeMode(mode)
  const key = trimKey(dir)
  if (!key) throw new Error('要给 skill 的目录名')
  const target = String(cat || '').trim()
  if (!target || target === 'reset') return resetCategory(want, key)
  // 两边的表都算合法：通用 skill 想被归进「剪辑 · 渲染 · 后期」这类对面那张表里的分区，
  // 也归得进去（小说侧清单里同样躺着 ffmpeg 这类东西）。
  if (!ALL_KEYS.has(target)) throw new Error(`没有这个分区：${target}`)
  const root = rootOrEmpty()
  if (!root) throw new Error('数据根不可用，存不下分类')
  const all = readAll(root)
  all[want].assign[key] = target
  writeAll(root, all)
  return { dir: key, category: target, manual: true }
}

export function resetCategory(mode = 'drama', dir = '') {
  const want = normalizeMode(mode)
  const key = trimKey(dir)
  const root = rootOrEmpty()
  if (root) {
    const all = readAll(root)
    if (all[want].assign[key]) {
      delete all[want].assign[key]
      writeAll(root, all)
    }
  }
  return { dir: key, category: categoryOf(want, key, ''), manual: false }
}

/** 排序权重：手动的 pin 优先，其次是出厂表；没设过 = 0。 */
export function priorityOf(mode = 'drama', dir = '') {
  const want = normalizeMode(mode)
  const key = trimKey(dir)
  if (!key) return 0
  const root = rootOrEmpty()
  if (root) {
    const manual = readAll(root)[want].pin[key]
    if (typeof manual === 'number') return manual
  }
  const f = FACTORY_PIN[want]
  return f && typeof f[key] === 'number' ? f[key] : 0
}

/** 设优先级。约定界面上只给两档：0（默认）与 100（优先）。 */
export function setPriority(mode = 'drama', dir = '', priority = 0) {
  const want = normalizeMode(mode)
  const key = trimKey(dir)
  if (!key) throw new Error('要给 skill 的目录名')
  const n = Number(priority)
  if (!Number.isFinite(n)) throw new Error('优先级得是个数字')
  const root = rootOrEmpty()
  if (!root) throw new Error('数据根不可用，存不下优先级')
  const all = readAll(root)
  all[want].pin[key] = n
  writeAll(root, all)
  return { dir: key, priority: n }
}

export function resetPriority(mode = 'drama', dir = '') {
  const want = normalizeMode(mode)
  const key = trimKey(dir)
  const root = rootOrEmpty()
  if (root) {
    const all = readAll(root)
    if (key in all[want].pin) {
      delete all[want].pin[key]
      writeAll(root, all)
    }
  }
  return { dir: key, priority: priorityOf(want, key) }
}

/** 分区显示名（界面与提示词共用）。两边的表都查；认不出的 key 也要有兜底文案。 */
export function categoryLabel(mode = 'drama', key = '') {
  const want = normalizeMode(mode)
  const other = want === 'novel' ? 'drama' : 'novel'
  const k = String(key || '').trim()
  const hit = (CATEGORIES[want] || []).find((c) => c.key === k) || (CATEGORIES[other] || []).find((c) => c.key === k)
  return hit ? hit.label : '未分类'
}

/** 分区元数据（界面渲染分区头要用 label/hint 与顺序）。 */
export function categoriesFor(mode = 'drama') {
  const want = normalizeMode(mode)
  return (CATEGORIES[want] || CATEGORIES.drama).map((c) => ({ key: c.key, label: c.label, hint: c.hint || '' }))
}

/** 手动改过的条目（给测试与「恢复出厂」用）。 */
export function manualMap(mode = 'drama') {
  const want = normalizeMode(mode)
  const root = rootOrEmpty()
  if (!root) return { assign: {}, pin: {} }
  const all = readAll(root)[want]
  return { assign: { ...all.assign }, pin: { ...all.pin } }
}

export { ALL_KEYS }
