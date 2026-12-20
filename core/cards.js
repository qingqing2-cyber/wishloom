/**
 * 许愿台 —— 卡牌与版本
 *
 * 一镜挂五张卡：剧本卡 / 台词卡 / 图片卡 / 视频卡 / 音频卡；项目级还有一张大纲卡。
 * 每张卡都能「重新生成」，旧版不删——存在 `versions[]` 里，`current` 指向正在用的那一版。
 *
 * 卡有两种形态：
 *   - 内容型（大纲 / 剧本 / 台词）：版本里存的是数据本身，切版本 = 把数据写回扁平字段。
 *   - 产物型（图片 / 视频 / 音频）：版本里存的是文件路径，切版本 = 换 `current` 指向。
 *
 * 这个模块不碰 fs、不碰配置，纯数据搬运，方便单测。
 */

import { normalizeMode } from './modes.js'
import { allocateChapterId, reserveChapterIds } from './chapter-identity.js'

/** 空卡。current=0 表示一版都没有。 */
export function emptyCard() {
  return { versions: [], current: 0 }
}

/** 产物型卡：推入一版文件，自动成为当前版。 */
export function pushFileVersion(card, entry) {
  const c = ensureCard(card)
  const n = nextNo(c)
  const item = { n, at: new Date().toISOString(), ...entry }
  c.versions.push(item)
  c.current = n
  return item
}

/** 内容型卡：推入一版数据，自动成为当前版。 */
export function pushDataVersion(card, data) {
  return pushFileVersion(card, { data })
}

/** 当前版本对象；没有就 null。 */
export function currentOf(card) {
  if (!card || !Array.isArray(card.versions)) return null
  return card.versions.find((v) => v.n === card.current) ?? null
}

/** 当前版本对应的文件路径；没有就空串。 */
export function currentFile(card) {
  return currentOf(card)?.file ?? ''
}

/** 切到第 n 版。返回该版；不存在返回 null。 */
export function selectVersion(card, n) {
  const c = ensureCard(card)
  const hit = c.versions.find((v) => v.n === Number(n))
  if (!hit) return null
  c.current = hit.n
  return hit
}

/** 卡上显示的「v2 / 3 版」之类。 */
export function versionLabel(card) {
  const c = ensureCard(card)
  if (!c.versions.length) return ''
  return `v${c.current}`
}

function nextNo(card) {
  return card.versions.reduce((m, v) => Math.max(m, Number(v.n) || 0), 0) + 1
}

export function ensureCard(card) {
  if (!card || typeof card !== 'object') return emptyCard()
  if (!Array.isArray(card.versions)) card.versions = []
  if (!Number.isFinite(card.current)) card.current = card.versions.length ? card.versions[card.versions.length - 1].n : 0
  return card
}

/** 把一镜补齐成卡牌流结构。老项目缺的字段一律补空，不报错。 */
export function normalizeShot(shot, index = 0) {
  const s = shot && typeof shot === 'object' ? shot : {}
  s.id = s.id || `S${String(index + 1).padStart(2, '0')}`
  s.chapterId = s.chapterId || ''
  s.name = s.name || ''
  s.duration = Number(s.duration) > 0 ? Number(s.duration) : 5
  s.shotSize = s.shotSize || ''
  s.cameraMove = s.cameraMove || ''
  s.visualZh = s.visualZh || ''
  s.visualEn = s.visualEn || ''
  s.videoPromptZh = s.videoPromptZh || ''
  s.lastFrame = typeof s.lastFrame === 'string' ? s.lastFrame : ''
  s.subtitle = s.subtitle || ''
  // 分镜卡上手填的心里话 / 手动台词（一行一句）。AI 认不出内心独白，用户自己填，
  // 点「生成台词卡」才落成 lines；在此之前不进 lines，免得台词页/配音/字幕提前认到它。
  s.scriptLinesText = typeof s.scriptLinesText === 'string' ? s.scriptLinesText : ''
  s.sfx = s.sfx || ''
  s.transition = s.transition || '硬切'
  s.refCharacters = Array.isArray(s.refCharacters) ? s.refCharacters : []
  // 这一镜里每个角色用的是哪个形态（形如 { 沈月: '女装' }）。
  // 同名多形态时，出图靠它挑对参考图；没记就取默认形态。
  s.forms = s.forms && typeof s.forms === 'object' && !Array.isArray(s.forms) ? s.forms : {}
  // 逐条过 normalizeLine：字段名不统一（who/character/speaker）在这里收敛，
  // 下游 tts / subtitles 只认 who。
  s.lines = (Array.isArray(s.lines) ? s.lines : legacyLines(s))
    .map(normalizeLine)
    .filter((l) => l.text)
    // 没人说话就空着 —— 不要把旁白伪装成台词（用户明确要求过）
    .filter((l) => !/^(旁白|画外音|narrator|voice[- ]?over)$/i.test(l.who))

  s.script = ensureCard(s.script)
  s.linesCard = ensureCard(s.linesCard)
  s.image = ensureCard(s.image)
  s.video = ensureCard(s.video)
  // 提升画质（补帧 + 超分）之后的那份。原片留在 video 里，两份都存着，
  // 成片优先用这份；没做过就是空卡，界面上不显示。
  s.videoHq = ensureCard(s.videoHq)
  s.audio = ensureCard(s.audio)
  // 字幕卡：一镜一张，卡里是这一镜所有字幕条。
  // 老项目没有就补一个空壳 —— 不自动生成 cues，生成要落盘 SRT，
  // 那是用户点「生成字幕」时才做的事。
  s.subtitleCard = s.subtitleCard && typeof s.subtitleCard === 'object'
    ? { cues: Array.isArray(s.subtitleCard.cues) ? s.subtitleCard.cues : [], source: '', versions: [], ...s.subtitleCard }
    : { cues: [], source: '', versions: [] }
  s.subtitleSrt = s.subtitleSrt || ''
  return s
}

/** 老项目只有 line/who 两个扁平字段，迁成台词卡的一条（不说话就留空）。 */
/**
 * 把一条台词规整成 `{ who, text, voice, emotion }`。
 *
 * 为什么要这一步：模型对「谁在说」这个字段名不统一 —— 同一个 prompt，
 * deepseek 回 `who`，其它家会回 `character` / `speaker` / `name`。
 * 只认 `who` 的话，那些台词在界面上能看见（渲染时按 text 兜底），
 * 但配音（tts 按 lines[].who 找音色）和字幕（subtitles 按 who 配行）
 * 会静默丢词 —— 表现为「配音只有几声、字幕缺行」，很难反查。
 * 所以在这里一次收敛，其它模块只认 who。
 */
export function normalizeLine(l) {
  if (typeof l === 'string') return { who: '', text: l.trim(), voice: '', emotion: '' }
  if (Array.isArray(l)) {
    // 模型偶尔回 ["沈月", "台词内容"] 这种两元组
    const [a, b] = l
    return { who: String(a ?? '').trim(), text: String(b ?? '').trim(), voice: '', emotion: '' }
  }
  const o = l && typeof l === 'object' ? l : {}
  const raw = o.who ?? o.character ?? o.speaker ?? o.name ?? o.role ?? o.roleName ?? ''
  const who = String(raw ?? '').trim()
  const text = String(o.text ?? o.line ?? o.content ?? o.dialog ?? o.words ?? '').trim()
  const emotion = String(o.emotion ?? o.delivery ?? o.tone ?? '').trim()
  const voiceParams = o.voiceParams && typeof o.voiceParams === 'object' && !Array.isArray(o.voiceParams) ? { ...o.voiceParams } : null
  return { who, text, voice: String(o.voice ?? '').trim(), emotion, ...(voiceParams ? { voiceParams } : {}) }
}

function legacyLines(s) {
  if (!s.line && !s.who) return []
  const who = String(s.who ?? '').trim()
  // 老数据里 who=旁白 的其实是画外音叙述，不是角色对白 —— 台词卡只收真说的话。
  if (/^(旁白|画外音|narrator|voice[- ]?over)$/i.test(who)) return []
  return [{ who, text: s.line || '', voice: '', emotion: '' }]
}

/**
 * 角色卡的视图。2026-11-09 起只保留「全身（初始图）」一张。
 *
 * 为什么删掉三视图 / 面部特写：那张「三视图」是把正/侧/背三个角度合并到
 * 一张图上的 sheet，拿它当分镜参考图时 edit/img2img 类通道会照抄构图，
 * 分镜里容易画出三个人；单图云端通道又只能吃一张，拆开喂也没意义。
 * 全身图信息最全（脸 + 发型 + 整套服装 + 比例），当唯一的身份参考最稳。
 */
export const CHARACTER_VIEWS = [
  { key: 'full', label: '全身（初始图）', base: true },
]


/**
 * 角色卡：每个角色一张全身图（初始图），出分镜图时当参考图喂进生图通道。
 * 定位在项目级（不在某一章里），因为同一角色跨章复用。
 */
export function normalizeCharacter(c, index = 0) {
  const ch = c && typeof c === 'object' ? c : {}
  ch.id = ch.id || `CH${String(index + 1).padStart(2, '0')}`
  ch.name = ch.name || `角色 ${index + 1}`
  ch.role = ch.role || ''
  ch.look = ch.look || ''
  ch.lookEn = ch.lookEn || ''
  // 详细画像字段（2026-11-06 对标蛙蛙拆书模式扩的）
  ch.appearance = ch.appearance || ''
  ch.outfit = ch.outfit || ''
  ch.props = ch.props || ''
  ch.personality = ch.personality || ''
  ch.speakingStyle = ch.speakingStyle || ''
  ch.goal = ch.goal || ''
  ch.fear = ch.fear || ''
  ch.arc = ch.arc || ''
  ch.want = ch.want || ''
  ch.relations = Array.isArray(ch.relations) ? ch.relations : []
  ch.keyScenes = Array.isArray(ch.keyScenes) ? ch.keyScenes : []
  ch.tags = Array.isArray(ch.tags) ? ch.tags : []
  ch.aliases = Array.isArray(ch.aliases) ? ch.aliases : []
  // 形态：同一个角色在不同时期/装扮下的样子（如「男装」「女装」「变身」）。
  // 为什么要有它：小说里主角会变性，同一名字要出两套外形。
  // 光靠名字区分不了（台词和分镜都按名字绑定），所以名字保持不变，
  // 用「基础名 + 形态」来区分卡。空字符串 = 默认形态（老项目全走这条）。
  ch.form = ch.form || ''
  // 两张同名卡靠这个后缀在界面上区分显示（「沈月·女装」）
  ch.formLabel = ch.formLabel || ''

  // ---- 跨形态保脸：把「外形」拆成共享身份 + 形态增量（2026-11-09）
  //
  // 为什么要拆：同名多形态过去各写各的 lookEn，出图时脸描述本来就不同，
  // 必然画成两个人。光加参考图不够 —— 纯文生图模型的图注权重很大，
  // 描述里写的是另一张脸，参考图也拉不回来。
  //
  // identity/identityEn  身份锚：脸型、眼睛、眉、鼻、唇、肤色、骨架体型、
  //                      不变特征。同名所有形态逐字复用这一份。
  // formDelta/formDeltaEn 形态增量：只写「和默认形态不一样的地方」——
  //                      发型、发色、服装、年龄感、变身特征。
  // keepFace             这张形态要不要跟默认形态同一张脸。默认 true；
  //                      易容/换魂/彻底换人设这类才关掉（关掉后不注入身份锚、
  //                      也不拿默认形态的图当参考）。
  // 三段式（2026-11-10）：脸 / 骨架体型 / 形态增量各管各的。
  // faceEn + frameEn 拼起来就是 identityEn，老卡只有 identityEn 也照样能跑。
  ch.face = ch.face || ''
  ch.faceEn = ch.faceEn || ''
  ch.frame = ch.frame || ''
  ch.frameEn = ch.frameEn || ''
  ch.identity = ch.identity || ''
  ch.identityEn = ch.identityEn || ''
  ch.formDelta = ch.formDelta || ''
  ch.formDeltaEn = ch.formDeltaEn || ''
  // 没写 = true（老数据不出提示，行为不变）
  ch.keepFace = ch.keepFace !== false
  // 身份锚最近一次从哪张卡同步过来（排查「为什么两个形态脸不一样」时看它）
  ch.identityFrom = ch.identityFrom || ''

  // 老项目只有一张 ch.image（front/正脸）：搬进 views.full 当初始图，别让升级后图「消失」。
  if (!ch.views || typeof ch.views !== 'object') ch.views = {}
  for (const v of CHARACTER_VIEWS) ch.views[v.key] = ensureCard(ch.views[v.key])
  const legacy = ch.image
  if (legacy?.versions?.length && !ch.views.full.versions.length) ch.views.full = ensureCard(legacy)
  // ch.image 继续指向 views.full（同一个对象），老代码读 ch.image 不会坏。
  ch.image = ch.views.full

  if (!ch.prompts || typeof ch.prompts !== 'object') ch.prompts = {}
  if (typeof ch.imagePrompt !== 'string') ch.imagePrompt = ''
  return ch
}

/** 取角色全身图的当前文件（相对项目根）。没有就返回空串。 */
export function characterViewFile(ch, viewKey) {
  const views = ch?.views || {}
  return currentFile(views[viewKey])
}

/** 角色视图状态（现在只有全身图一张）。 */
export function characterViewStatus(ch) {
  return CHARACTER_VIEWS.map((v) => ({
    key: v.key,
    label: v.label,
    file: characterViewFile(ch, v.key),
    ready: Boolean(characterViewFile(ch, v.key)),
  }))
}

/** 拿齐这个角色的参考图（现在只有全身图一张）。 */
/**
 * 分镜图可以拿角色的哪几张图当参考。
 *
 * 全身图（full）看设定，展示图（showcase）看效果 —— 后者带场景光、动态姿势，
 * 喂给编辑类通道时更容易把分镜画得像「一张剧照」而不是「一张立绘贴上去」。
 * 但展示图只有用户自己画过才有，所以要有回落。
 */
export const REF_VIEWS = [
  { key: 'full', label: '全身图', tip: '纯底正面站姿，锁设定最稳' },
  { key: 'showcase', label: '展示图', tip: '带场景和光线，更像剧照' },
]

/**
 * 取某个角色用来当参考图的那张。
 *
 * wanted 要的那张不存在时**自动退回全身图**（不中断出图），并用 fellBack 标记出来，
 * 让上层在界面上说一句「这张没画展示图，用的全身图」。
 * 返回 { view, file, wanted, fellBack }；两张都没有时 file 为空串。
 */
export function pickRefView(ch, wanted = 'full') {
  const want = String(wanted || 'full').trim() || 'full'
  // 卡上手锁的身份参考图比「这一镜选了哪张视图」更权威：
  // 真出图链（core/project-flow.js:925）只调 pickRefView，所以在这里优先返回它，
  // 不用改那份带非法 UTF-8 的文件，也不破坏原有 {view,file,wanted,fellBack} 契约。
  const locked = identityRefFiles(ch)
  if (locked.length) {
    return { view: want, file: locked[0], wanted: want, fellBack: false, locked: true }
  }
  const hit = characterViewFile(ch, want)
  if (hit) return { view: want, file: hit, wanted: want, fellBack: false }
  const fallback = characterViewFile(ch, 'full')
  return { view: 'full', file: fallback || '', wanted: want, fellBack: Boolean(fallback) && want !== 'full' }
}

/**
 * 取某个角色这次要喂的那几张参考图（2026-12-01，用户 m01148：一个角色可以喂多张）。
 *
 * 与 pickRefView 的区别只有一个：wanted 可以是数组，能一次取多张（全身图 + 展示图）。
 * 手锁身份图仍然最权威 —— 有它就只返回它，不再掺视图（理由同 pickRefView 的注释）。
 *
 * wanted 里某张没有时用全身图补位，但**同一张图不会喂两遍**（去重），
 * 并把 fellBack 标出来让上层说一句「这张没画展示图」。
 *
 * @param {object} ch 角色卡
 * @param {string|string[]} wanted 要的视图 key，可给数组
 * @param {number} max 这次最多给几张（上层按模型上限算好了传进来）
 * @returns {{files: string[], views: string[], fellBack: boolean, locked: boolean}}
 */
export function pickRefViews(ch, wanted = ['full'], max = 3) {
  const cap = Math.max(1, Number(max) || 1)
  const locked = identityRefFiles(ch)
  if (locked.length) {
    const files = locked.slice(0, cap)
    return { files, views: files.map(() => 'locked'), fellBack: false, locked: true }
  }
  const raw = Array.isArray(wanted) ? wanted : (wanted == null ? [] : [wanted])
  const want = []
  for (const x of raw) {
    const k = String(x || '').trim()
    if (k && !want.includes(k)) want.push(k)
  }
  if (!want.length) want.push('full')
  const files = []
  const views = []
  let fellBack = false
  for (const v of want) {
    if (files.length >= cap) break
    const hit = characterViewFile(ch, v)
    if (hit) {
      if (!files.includes(hit)) {
        files.push(hit)
        views.push(v)
      }
      continue
    }
    const fb = characterViewFile(ch, 'full')
    if (fb && !files.includes(fb)) {
      files.push(fb)
      views.push('full')
      if (v !== 'full') fellBack = true
    }
  }
  return { files, views, fellBack, locked: false }
}

/** 角色卡上手锁的身份参考图：refs / referenceImages / reference 三种老字段名都认。 */
export function identityRefFiles(ch) {
  const c = ch && typeof ch === 'object' ? ch : {}
  const raw = c.refs ?? c.referenceImages ?? c.reference ?? []
  const list = Array.isArray(raw) ? raw : [raw]
  const out = []
  for (const f of list) {
    const file = f == null ? '' : String(f).trim()
    if (file && !out.includes(file)) out.push(file)
  }
  return out
}

export function characterRefFiles(ch) {
  const out = []
  const push = (f) => {
    const file = f == null ? '' : String(f).trim()
    if (file && !out.includes(file) && out.length < 3) out.push(file)
  }
  // 手锁身份图优先，再补全身/展示视图，最多 3 张（对齐 Qwen-Edit 三槽）。
  for (const f of identityRefFiles(ch)) push(f)
  for (const v of CHARACTER_VIEWS) push(characterViewFile(ch, v.key))
  return out
}

/**
 * 角色卡的显示名：「沈月」或「沈月·女装」。
 *
 * 为什么不在数据里存成「沈月·女装」：名字是台词 who、分镜 refCharacters、
 * 大纲 characters 的匹配键，带后缀会让这些绑定全部对不上。
 * 所以数据里名字永远是基础名，只有界面显示时加形态。
 */
export function characterDisplayName(ch) {
  if (!ch) return ''
  const form = String(ch.form || ch.formLabel || '').trim()
  return form ? `${ch.name}·${form}` : String(ch.name || '')
}

/**
 * 按「基础名 + 形态」找角色卡。
 *
 * 和「只按名字找」的区别：同名两卡（男装/女装）时能选对那个。
 * form 为空时：优先返回没有形态的那张（默认形态），没有就返回第一个同名卡。
 */
export function findCharacter(characters, name, form = '') {
  const arr = Array.isArray(characters) ? characters : []
  const want = String(name || '').trim()
  const wantForm = String(form || '').trim()
  const sameName = arr.filter((c) => String(c?.name || '').trim() === want)
  if (!sameName.length) return null
  if (wantForm) {
    return sameName.find((c) => String(c.form || c.formLabel || '').trim() === wantForm) || null
  }
  // 没指定形态：默认形态优先，否则第一个
  return sameName.find((c) => !String(c.form || c.formLabel || '').trim()) || sameName[0]
}

/**
 * 角色锚点：**只给视觉 tag，不给 id / 名字**。
 *
 * 为什么去掉 id 和名字：它们是内部标识，对画面没有任何意义，
 * 但模型会当成要出现在画面上的文字去渲染 —— 实测出过「CH07 沈月」直接印在图上。
 * 角色一致性靠的是外形 tag 那一串，逐字复用就够了。
 *
 * 2026-11-09 起分三段拼（跨形态保脸）：
 *   ① 身份锚 identityEn —— 同名所有形态**逐字相同**，锁死这张脸
 *   ② 形态增量 formDeltaEn —— 只写这一形态不同的地方（发型/服装/年龄感）
 *   ③ 兜底：都没写就退回 lookEn（老数据没迁移过时行为不变）
 *
 * keepFace=false 的形态不拼身份锚 —— 那是故意要换脸的（易容/换魂/换人设）。
 * 调用方也可以传 sharedIdentity 显式覆盖（重写描述时用组内最新的一份）。
 *
 * @param {object} ch 形态卡
 * @param {object} [opts]
 * @param {string} [opts.sharedIdentity] 外部传入的身份锚（优先于卡上的）
 */
/**
 * 体型 tag 纠错：`petite` 不能用在成年男性身上。
 *
 * 2026-11-12 实测（CH257 楼上男主人，172cm 矮壮敦实、肩背厚实、大肚子）：
 * 文本 AI 把 frameEn 写成了 `petite, medium bone frame, average build` ——
 * 因为提示词里那句「有明确身高就换 tall / petite / short」把 172cm 判成了 petite。
 *
 * 但 danbooru 的 `petite` 不是「矮」，是「**瘦小**」（常和 small breasts 一起出现）。
 * 结果同一条 prompt 里同时写着 `petite` 和 `broad shoulders`，模型挑了 petite：
 * 壮汉被画成细长条，展示图和全身图**体型不是一个人**。
 *
 * 同理 `slender` / `delicate` / `slim` 对一个「矮壮敦实」的角色也是错的。
 * 反过来，瘦弱角色被写成 `stocky` 一样是错 —— 所以不是无脑替换，
 * 而是拿角色卡的中文外形当判据：卡上写了壮/胖/厚实，才纠成 stocky。
 *
 * 判不出来就不动 —— 宁可保留原样，也不要凭性别猜体型。
 */
const MALE_RE = /1boy|\bmale\b|\bman\b|\bboy\b|男/
const STOCKY_HINT_RE = /壮|胖|厚实|结实|敦实|魁梧|粗壮|肥|肉多|大肚|腰圆|背阔|肩宽|宽厚|硬朗|膀大/
const SLENDER_HINT_RE = /瘦|纤细|苗条|单薄|清瘦|削瘦|细长|文弱/

export function repairFrameTags(ch, frameEn) {
  const src = String(frameEn || '').trim()
  if (!src) return ''
  const tags = src.split(',').map((t) => t.trim()).filter(Boolean)
  const hay = [ch?.look, ch?.appearance, ch?.lookEn, ch?.outfit].map((v) => String(v || '')).join(' ')
  const isMale = MALE_RE.test(hay.toLowerCase()) || MALE_RE.test(String(ch?.identityEn || '').toLowerCase())
  const stocky = STOCKY_HINT_RE.test(hay)
  const slender = SLENDER_HINT_RE.test(hay)
  const out = []
  for (const t of tags) {
    const low = t.toLowerCase()
    // petite 对成年男性一律不成立（它不是「矮」，是「瘦小」）。
    // 卡上写了壮 → 换成矮壮；没写壮也没写瘦 → 换成中性的 short stature。
    if (low === 'petite' && isMale) {
      if (stocky && !slender) {
        out.push('stocky', 'short stature', 'thick torso')
      } else {
        out.push('short stature')
      }
      continue
    }
    // 卡上明明是壮/胖，模型却写了 slender / slim / delicate / thin —— 换成敦实。
    if (stocky && !slender && /^(slender|slim|thin|lean|delicate)$/.test(low)) {
      out.push('stocky')
      continue
    }
    out.push(t)
  }
  // 去重（替换后可能出现两个 stocky）
  const seen = new Set()
  const uniq = []
  for (const t of out) {
    const k = t.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    uniq.push(t)
  }
  return uniq.join(', ')
}

export function characterAnchor(ch, opts = {}) {
  if (!ch) return ''
  const pick = (v) => String(v || '').trim()
  const keepFace = ch.keepFace !== false
  const shared = pick(opts.sharedIdentity)
  const delta = pick(ch.formDeltaEn)
  const legacy = pick(ch.lookEn || ch.appearance || ch.look)

  // 三段式（2026-11-10）：faceEn（脸）→ frameEn（骨架体型）→ formDeltaEn（发型服装）。
  // 分开写是为了让「年龄 / 性别」这类规则能只落到该落的那一段，而不是整张卡重写。
  // 顺序固定别调：出图模型对靠前的 tag 权重更高，脸和骨架必须压在衣服前面。
  const face = pick(ch.faceEn)
  // frameEn 过一道体型纠错（2026-11-12：petite 把壮汉画成细长条）
  const frame = repairFrameTags(ch, pick(ch.frameEn))
  // 外部传入的共享脸锚优先，用来强制同一张脸
  if (keepFace && shared) return [shared, frame, delta].filter(Boolean).join(', ')
  if (face || frame) return [face, frame, delta].filter(Boolean).join(', ')

  // 老卡（还没拆过）：回落到单段 identityEn，行为完全不变
  const identity = keepFace ? pick(ch.identityEn) : ''

  // 拆过（有身份锚）就只按新结构拼，**绝不回拼 lookEn** ——
  // lookEn 是旧的混合串（脸+衣服+道具全在一起），再拼一次等于把要剥离的脸又塞回去。
  // 没拆过就走老字段，行为完全不变。
  if (identity) {
    return [identity, delta].filter(Boolean).join(', ')
  }
  // 没有身份锚，分两种情况，别混：
  //   ① keepFace=false（故意换脸）：delta 就是它自己的脸，直接用 ——
  //      这些形态**本来就不该**共享身份锚，剥掉锚之后不能变成「没有外貌描述」。
  //   ② keepFace=true 但缺锚（迁移做了一半）：legacy 更完整，优先用它。
  if (!keepFace) return delta || legacy
  return legacy || delta
}

/**
 * 这个角色是不是多形态（同名卡超过一张）。
 * 界面用它决定要不要显示身份锚/形态增量那一块 —— 单形态角色没必要看到这些。
 */
export function isMultiForm(characters, ch) {
  const arr = Array.isArray(characters) ? characters : []
  const name = String(ch?.name || '').trim()
  if (!name) return false
  let n = 0
  for (const c of arr) if (String(c?.name || '').trim() === name) n++
  return n > 1
}

/**
 * 拿一个角色的「默认形态卡」：同名里 form 为空的那张，没有就第一张。
 * 默认形态是全组的脸部基准 —— 其它形态的身份锚、参考图都从它来。
 */
export function defaultFormOf(characters, name) {
  const arr = Array.isArray(characters) ? characters : []
  const want = String(name || '').trim()
  if (!want) return null
  const same = arr.filter((c) => String(c?.name || '').trim() === want)
  if (!same.length) return null
  return same.find((c) => !String(c.form || c.formLabel || '').trim()) || same[0]
}

/**
 * 同名的所有形态卡（用于成组处理：重写描述、迁移、同步身份锚）。
 */
export function formsOf(characters, name) {
  const arr = Array.isArray(characters) ? characters : []
  const want = String(name || '').trim()
  if (!want) return []
  return arr.filter((c) => String(c?.name || '').trim() === want)
}

/**
 * 「有多形态但还没拆身份锚」的角色有哪些（2026-11-09）。
 *
 * 为什么要它：身份锚是跨形态保脸的根。没拆过的卡会继续走旧字段（也就是继续漂），
 * 但用户看不出来 —— 界面上一模一样。角色标签页靠它打「未拆分」角标，
 * 打开项目时靠它决定要不要提示一次。
 *
 * 判定口径（宁可少报，不要误报）：
 *   · 同名卡 ≥ 2 张才算多形态；
 *   · 只算**要求同一张脸**的卡（keepFace=false 的故意换脸，本来就不共享锚）；
 *   · 组内**一张锚都没有** = 待拆分。已经有一张锚的组算迁移过 ——
 *     其余卡缺锚是「迁移做了一半」，那个交给重写逻辑补，不重复提示。
 */
export function pendingFormIdentityGroups(characters) {
  const arr = Array.isArray(characters) ? characters : []
  const byName = new Map()
  for (const c of arr) {
    const n = String(c?.name || '').trim()
    if (!n) continue
    if (!byName.has(n)) byName.set(n, [])
    byName.get(n).push(c)
  }
  const out = []
  for (const [name, list] of byName) {
    if (list.length < 2) continue
    const shared = list.filter((c) => c.keepFace !== false)
    if (shared.length < 2) continue // 只剩一张要保脸的，不构成跨形态
    const hasAny = shared.some((c) => String(c.identityEn || '').trim())
    if (hasAny) continue
    out.push({ name, count: shared.length, ids: shared.map((c) => c.id) })
  }
  return out
}

/** 待拆分角色的统计：{ names, cards, roles }，界面文案直接用。 */
export function pendingFormIdentityStats(characters) {
  const groups = pendingFormIdentityGroups(characters)
  // 卡片数 = 每个组里要保脸的卡数之和（迁移时真正会发出去的数量）
  const cards = groups.reduce((n, g) => n + g.count, 0)
  return { roles: groups.length, cards, names: groups.map((g) => g.name), groups }
}


/**
 * 一章 = 一集。章节卡是「章名 / 概要 / 建议时长」，选中它才有这一章的大纲和分镜。
 * 一句话项目没有章节，兜底成一个默认章，老数据照样能开。
 */
export function normalizeChapter(ch, index = 0) {
  const c = ch && typeof ch === 'object' ? ch : {}
  c.id = c.id || `C${String(index + 1).padStart(2, '0')}`
  c.name = c.name || `第 ${index + 1} 章`
  c.summary = c.summary || ''
  c.duration = Number(c.duration) > 0 ? Number(c.duration) : 0
  c.chars = Number(c.chars) > 0 ? Number(c.chars) : 0
  if (!Array.isArray(c.shotIds)) c.shotIds = []
  // 小说模式（2026-12-01）：章节写没写**不存字段**，由 chars 现算（core/manuscript.js
  // 的 listManuscript）。这里曾经补过一个 status，那是第二个真相：字数刷了它没刷，
  // 界面就永远显示「空稿」。老数据里残留的字段在这里清掉。
  delete c.status
  if (c.updatedAt === undefined) c.updatedAt = 0
  return c
}

export function normalizeProject(p) {
  if (!p || typeof p !== 'object') return p
  p.schema = 3
  // 双模式（2026-12-01）：老项目没有 mode，一律当短剧。
  // 这里做一次，是为了让「刚读出来还没经过 store.stamp」的对象也有 mode
  // （例如测试直接 normalizeProject 一份 fixture）。
  p.mode = normalizeMode(p.mode)
  if (!Array.isArray(p.shots)) p.shots = []
  p.shots = p.shots.map((s, i) => normalizeShot(s, i))
  if (!Array.isArray(p.chat)) p.chat = []
  // 角色卡：老项目的 p.characters 可能只是个空数组，或存着 {name, voice} 之类
  if (!Array.isArray(p.characters)) p.characters = []
  p.characters = p.characters.map((c, i) => normalizeCharacter(c, i))
  // 历史坏数据可能有两张卡同 id（如张杨、邹怀玉都叫 CH05），会导致「选中1张却重写2个」。
  // 兜底去重：保留第一张，后续重复 id 的按全局最大编号 +1 重新分配，保证 id 唯一。
  // 同一个分配器也供下面「按大纲补卡」用，避免补卡再撞已分配的 id。
  {
    const seen = new Set()
    let maxNum = p.characters.reduce((m, c) => {
      const n = Number(String(c.id || '').replace(/^CH/, ''))
      return Number.isFinite(n) ? Math.max(m, n) : m
    }, 0)
    // 只算号不占位：占位交给调用处（去重循环 / 补卡），否则去重循环里
    // 「分配器已把新 id 塞进 seen → 外层 while 又看到它」会死循环。
    const allocCharId = () => {
      maxNum += 1
      while (seen.has(`CH${String(maxNum).padStart(2, '0')}`)) maxNum += 1
      return `CH${String(maxNum).padStart(2, '0')}`
    }
    for (const c of p.characters) {
      while (seen.has(c.id)) c.id = allocCharId()
      seen.add(c.id)
    }
  }

  // 章节：没有就兜底一个默认章，老项目直接挂进去，别让界面空着。
  if (!Array.isArray(p.chapters)) p.chapters = []
  reserveChapterIds(p)
  p.chapters = p.chapters.map((c, i) => normalizeChapter({ ...c, id: c?.id || allocateChapterId(p) }, i))
  if (!p.chapters.length) {
    p.chapters = [normalizeChapter({ id: allocateChapterId(p), name: p.title || '第 1 集', summary: p.idea || '', duration: Number(p.duration) || 120 }, 0)]
  }
  reserveChapterIds(p)
  const ids = new Set(p.chapters.map((c) => c.id))
  // 没有 chapterId 的镜（老项目 / 模型漏填）归到第一章
  for (const s of p.shots) {
    if (!s.chapterId || !ids.has(s.chapterId)) s.chapterId = p.chapters[0].id
  }
  // 反填每章挂了哪些镜，切章过滤和删除时用得上
  for (const c of p.chapters) c.shotIds = []
  for (const s of p.shots) p.chapters.find((c) => c.id === s.chapterId)?.shotIds.push(s.id)

  // 音色不再是单独一套卡 —— 每个角色的音色就存在它自己那张卡上（voiceProfile）。
  // 老项目里遗留的 p.voiceCards 在这里直接丢掉，不迁移：那本来就是 voiceProfile 的镜像。
  if ('voiceCards' in p) delete p.voiceCards
  return p
}

// ------------------------------------------------------------------ 汇总

/** 各类卡的完成度，给标签上的小圆点用。 */
export function cardStats(p) {
  const shots = p.shots ?? []
  const chapters = p.chapters ?? []
  const n = (fn) => shots.filter(fn).length
  const chs = p.characters ?? []
  return {
    chapters: chapters.filter((c) => c.summary).length,
    chapterTotal: chapters.length,
    characters: chs.length,
    // 有全身图就算这个角色完成
    charactersDone: chs.filter((c) => CHARACTER_VIEWS.every((v) => currentFile(c.views?.[v.key]))).length,
    script: n((s) => s.visualZh || s.visualEn),
    lines: n((s) => s.lines?.length),
    image: n((s) => currentFile(s.image)),
    video: n((s) => currentFile(s.video)),
    audio: n((s) => currentFile(s.audio)),
    // 有音色设定的角色数 / 角色总数（音色存在角色卡自己的 voiceProfile 上）
    voices: chs.filter((c) => c.voiceProfile?.voiceBrief || c.voiceProfile?.matchedVoice).length,
    voiceTotal: chs.length,
    total: shots.length,
  }
}
