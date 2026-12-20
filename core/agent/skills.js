/**
 * Skill 加载器：把 DSH 那套 SKILL.md 直接读进来给许愿台的 Agent 用。
 *
 * 为什么复用 DSH 的目录、而不是自己再抄一份：那些 skill 是人自己装的、
 * 随时会更新，抄一份第二天就过期。这里**只读不写**，原文件一个字都不动。
 *
 * 一个 skill = 一个目录 + 里面的 SKILL.md：
 *   ---
 *   name: xxx
 *   description: 一句话说清什么时候该用它
 *   ---
 *   正文：具体怎么做。Agent 用 read_skill 把正文拉进上下文，照着做。
 *
 * 2026-12-01 加了**模式隔离**：短剧模式只看 skills/，小说模式只看 skills-novel/，
 * 两边互相看不见。原因很实在 —— 小说模式要是能读到「怎么拆分镜」「怎么写运镜提示词」，
 * Agent 就会把小说往剧本上带；短剧模式要是能读到「黄金三章怎么写」，它会开始写散文。
 * 隔离不是洁癖，是防止串台。
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataRoot } from '../store.js'
import { writableOrDataRoot } from '../data-root.js'
import { normalizeMode } from '../modes.js'
import { disabledSet } from './skill-switch.js'
import { allScopes, factoryDefault } from './skill-scope.js'
import { activeExpertSkillDir as expertSkillDir } from '../experts/index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(HERE, '../..')

/**
 * 固定的来源：只认本软件自己的 skills/（同名可覆盖）+ 设置页装的插件目录。
 *
 * 2026-12-02 用户要求：**不再扫 DSH 的 ~/.dsh/skills**。那一池子两百多个 skill
 * 是给 DSH 用的，混进来之后这个软件的列表里九成都是它，人根本认不出哪些是自己
 * 给软件装的。需要 DSH 里某个 skill 时，复制进 <项目根>/skills/ 即可。
 *
 * 保持成常量是因为 skills-pack.js 用 `SKILL_DIRS[0]` 当「安装落点」——
 * 那是 <项目根>/skills/，跟数据根无关，语义不能变。
 */
export const SKILL_DIRS = [path.join(PROJECT_ROOT, 'skills')]

/**
 * 旧版宿主池路径。**不再参与扫描**，只留作「这一条来自 DSH」的判定基准
 * （listSkills 里那个 shared 标记）。删掉它会让历史配置里的 scope 判断失去参照。
 */
export const SHARED_SKILL_DIR = path.join(os.homedir(), '.dsh', 'skills')

/** 小说模式那一套。目录名刻意不叫 skills-小说：路径里带中文在 Windows 上迟早出事。 */
export const NOVEL_SKILL_DIRS = [path.join(PROJECT_ROOT, 'skills-novel')]

/** 某个模式自己的那个目录（不含公共池）。归属判断要用它认「这是本模式目录里的文件」。 */
export function ownSkillDir(mode = 'drama') {
  return normalizeMode(mode) === 'novel' ? NOVEL_SKILL_DIRS[0] : SKILL_DIRS[0]
}

/**
 * 某个模式的「安装落点」—— skill 包导入时装到这里。
 *
 * 2026-12-06 审计：原来无条件返回 `<项目根>/skills`（或 `skills-novel`），
 * 在开发机/绿色版/便携版上没问题，但**安装版装进 `C:\Program Files` 之后那个目录只读**，
 * 于是「导入 Skill 包」必失败并抛 `EPERM ... mkdir`。改成：能写就用项目根（跟程序一起走），
 * 不能写就退到 `<数据根>/plugins/skill(-novel)` —— 那个目录本来就在 skillDirs() 的扫描范围里，
 * 退过去之后 listSkills() 照样能发现它，界面看不出区别。
 */
export function installDirFor(mode) {
  const novel = normalizeMode(mode) === 'novel'
  const preferred = novel ? NOVEL_SKILL_DIRS[0] : SKILL_DIRS[0]
  return writableOrDataRoot(preferred, novel ? path.join('plugins', 'skill-novel') : path.join('plugins', 'skill'))
}

/**
 * 实际要扫的目录（按优先级），按模式分流：
 *
 *   短剧 drama：
 *     1. <项目根>/skills/          跟着仓库走的
 *     2. <数据根>/plugins/skill/   设置页「插件」装进来的
 *
 *   小说 novel：
 *     1. <项目根>/skills-novel/
 *     2. <数据根>/plugins/skill-novel/
 *
 * （~/.dsh/skills 与 ~/.dsh/skills-novel 从 2026-12-02 起不再扫描，见 SKILL_DIRS 的注释。）
 *
 * 用函数而不是常量：数据根可以被 MANJU_STUDIO_HOME 改（验收时指向沙箱），
 * 模块加载时求值会把路径钉死在真实数据根上。
 */
export function skillDirs(mode = 'drama') {
  const novel = normalizeMode(mode) === 'novel'
  let extra = ''
  try {
    extra = path.join(dataRoot(), 'plugins', novel ? 'skill-novel' : 'skill')
  } catch {
    extra = ''
  }
  const base = novel ? NOVEL_SKILL_DIRS : SKILL_DIRS
  return extra ? [base[0], extra] : [...base]
}

/**
 * 短剧模式那套词。命中越多排越前 —— 但**不做白名单过滤**：
 * 人自己装的 skill 随时会变，漏掉一个比多列几个更麻烦。
 *
 * 「小说/网文/章节/正文/大纲/人物」这些词**故意不放**：短剧侧的 novel-outline、
 * novel-storyboard 名字里就带 novel，一放就全排到最前面，Agent 就会先读
 * 「怎么把小说做成漫剧」而不是「怎么拆分镜」。
 */
const RELEVANT = [
  '漫剧', '短剧', '分镜', '镜头', '角色', '音色', '配音', '视频', '图片', '出图',
  '提示词', '剧情', '编剧', '文案', '剪辑', '字幕', '封面', '画风', '立绘',
  'prompt', 'storyboard', 'shot', 'video', 'image', 'voice', 'speech', 'drama',
  'comic', 'anime', 'manju', 'p图', '修图',
  // 配乐与音效（AnyAudio 那套 skill 要能被认出来是短剧的活）。
  // 注意只收「做片子会用到声音」的词，不收泛音乐词（比如单独的「歌」）——
  // 那会让写小说的 skill 也被算进短剧侧。
  '配乐', '音乐', '音效', '混音', '音频', '乐谱', 'soundfont', '音源',
  'music', 'audio', 'sfx', 'soundtrack', 'scoring',
]

/**
 * 小说模式那套词。刻意把「分镜/镜头/出图/配音」排除在外 —— 那些是短剧的活。
 * 另外「角色」也不放：它在短剧词表里是分镜角色，小说里要的是「人物」。
 */
const RELEVANT_NOVEL = [
  '小说', '写作', '网文', '长篇', '短篇', '章节', '正文', '大纲', '细纲', '卷纲',
  '人物', '设定', '世界观', '伏笔', '连戏', '对白', '语感', '文风',
  '去AI味', '拆文', '拆书', '选题', '梗概', '简介', '书名', '题材', '爽点', '节奏',
  'novel', 'writing', 'story', 'chapter', 'outline', 'character', 'prose',
  'fiction', 'plot', 'worldbuilding', 'voice-style', 'deslop',
]

/**
 * 宿主池里一个 skill 判成「小说侧」的最低分。
 *
 * 低于它的留在短剧侧。理由是**误收比漏收更糟**：漏收的后果是
 * 「小说模式里少一个 skill」，Agent 会问一句；误收的后果是
 * 写作台上出现一个讲 Swift 并发、或者讲 CLI 工具的 skill，
 * 模型会拿它当方法论 —— 那才是串台。
 */
const SHARED_NOVEL_MIN = 6

/**
 * 打分。两套词表都算，是为了判「宿主池里这个 skill 到底更像谁」。
 */
/**
 * 一个词的份量。
 *
 * 为什么不能一律 +1：`人物`/`大纲`/`剧情` 在两边词表里都有，命中一个就 +1 的话，
 * 「怎么把小说拆成分镜」这种**短剧** skill 会因为描述里写了「人物、大纲」被误判成小说侧
 * （实测 short-drama-series-writer 就这样被划走了）。
 * 所以：本模式独有的词算 3 分（它才是判据），两边共有的词算 1 分（只是旁证）。
 */
function weightOf(w) {
  const low = String(w).toLowerCase()
  const inD = RELEVANT.some((x) => x.toLowerCase() === low)
  const inN = RELEVANT_NOVEL.some((x) => x.toLowerCase() === low)
  return inD && inN ? 1 : 3
}

function scoreOf(hay, words) {
  const low = hay.toLowerCase()
  return words.reduce((s, w) => s + (low.includes(w.toLowerCase()) ? weightOf(w) : 0), 0)
}

function relevantFor(mode) {
  return normalizeMode(mode) === 'novel' ? RELEVANT_NOVEL : RELEVANT
}

/**
 * 宿主池（~/.dsh/skills）里那一个 skill 该归谁。
 *
 * 为什么需要：宿主池两边的东西都有（short-drama-series-writer 与 tomato-novelist 并存）。
 * 直接两边都列等于没隔离；直接谁都不列又会让「用户自己装的 skill 消失了」。
 * 所以按词表投票：小说词命中更多就归小说，否则归短剧 —— **平票归短剧**，
 * 因为平票通常意味着「跟两边都无关」（比如 cli-anything-xxx），
 * 那种东西留在短剧侧（主流程）里，不往写作台上放。
 */
function ownerOfShared(hay) {
  // 名字里带「短剧/漫剧/short-drama/manju」的一律归短剧。
  // 名字是最硬的证据，比描述里的词更可信：short-drama-series-writer 的
  // 描述里会写「人物、大纲、爽点」，那是**它要产出的东西**，不是它的归属。
  const name = String(hay).split(/\s+/)[0].toLowerCase()
  if (/short-drama|drama|manju|漫剧|短剧/.test(name)) return 'drama'
  const n = scoreOf(hay, RELEVANT_NOVEL)
  const d = scoreOf(hay, RELEVANT)
  // 还要过一道门槛：只靠一个词（比如 write-swift 里的 "writing"、megacave 里的
  // "character"）就被划进写作台的，都是误判 —— 真正的小说 skill 描述里
  // 一堆「小说/章节/大纲/文风」。门槛定 6 分，实测 tomato-novelist 是 30。
  if (n < SHARED_NOVEL_MIN) return 'drama'
  return n > d ? 'novel' : 'drama'
}
/**
 * 解析 SKILL.md：`---` 里的 name/description，加剩下的正文。
 *
 * description 常用 YAML 块标量（`description: |` 后面跟一串缩进行），
 * 得把那些缩进行收进来；否则 meta.description 只剩一个 `|`，
 * Agent 在 list_skills 里看不到「什么时候该用这个 skill」。
 * 顶格行（下一段 key）出现就停，块内空行保留。
 */
function parseSkill(text) {
  const m = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/.exec(text)
  const meta = {}
  if (m) {
    const lines = m[1].split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const c = line.indexOf(':')
      if (c <= 0) continue
      const key = line.slice(0, c).trim()
      let val = line.slice(c + 1).trim()
      const scalar = /^([|>])([+-]?)$/.exec(val)
      if (scalar) {
        const buf = []
        while (i + 1 < lines.length) {
          const nx = lines[i + 1]
          if (nx.trim() === '') { buf.push(''); i++; continue } // 块内空行
          if (!/^\s/.test(nx)) break                            // 顶格行 = 下一个 key
          buf.push(nx.replace(/^\s+/, ''))
          i++
        }
        if (scalar[2] !== '+') {
          while (buf.length && buf[buf.length - 1] === '') buf.pop()
        }
        if (scalar[1] === '>') {
          // YAML 折叠标量（> / >- / >+）：相邻非空行折成空格，空行保留为段落换行。
          const paras = []
          let cur = []
          for (const ln of buf) {
            if (ln === '') {
              if (cur.length) { paras.push(cur.join(' ')); cur = [] }
              paras.push('')
            } else {
              cur.push(ln.trim())
            }
          }
          if (cur.length) paras.push(cur.join(' '))
          val = paras.join('\n').trim()
        } else {
          val = buf.join('\n').trim()
        }
      } else {
        val = val.replace(/^["']|["']$/g, '')
      }
      meta[key] = val
    }
  }
  return { meta, body: m ? text.slice(m[0].length) : text }
}

/** 列出所有 skill，按与当前模式的相关度排序。 */
export async function listSkills(mode = 'drama') {
  const want = normalizeMode(mode)
  const out = []
  const seen = new Set()
  const words = relevantFor(want)
  // 被人在设置页关掉的：**列表里照旧列出来**（enabled:false），只是 read_skill 读不到。
  // 为什么不直接从列表里删掉：人关掉一个 skill 之后还想看得见它、随时开回来；
  // 从列表里消失会让人以为「这个 skill 被删了」。
  const off = disabledSet(want)
  const scopes = allScopes()
  const otherMode = want === 'novel' ? 'drama' : 'novel'
  // 「属于本模式」的目录：自己的 skills/ 加插件目录，两个都算
  const ownDirs = new Set(skillDirs(want).map((d) => path.resolve(d)))
  // 通用 skill 可能躺在另一边的目录里（skills-novel/ 里的 ffmpeg 之类），
  // 所以两边都扫：本模式优先 → 公共池 → 另一边的模式目录（只收 scope === common 的）。
  const dirs = [...skillDirs(want)]
  for (const d of skillDirs(otherMode)) {
    if (!dirs.some((x) => path.resolve(x) === path.resolve(d))) dirs.push(d)
  }
  for (const dir of dirs) {
    const shared = path.resolve(dir) === path.resolve(SHARED_SKILL_DIR)
    let names = []
    try {
      names = await fs.readdir(dir)
    } catch {
      continue // 目录不存在很正常：skills-novel/ 是后建的，用户没装就是没有
    }
    for (const n of names) {
      // 同名 skill 只留前面那个（前面的目录优先级高），别让 list_skills 出现两条一样的
      if (seen.has(n)) continue
      try {
        const text = await fs.readFile(path.join(dir, n, 'SKILL.md'), 'utf8')
        const { meta } = parseSkill(text)
        const desc = meta.description || ''
        const hay = `${n} ${meta.name || ''} ${desc}`
        // 归属：用户拖过的 → 用户说了算；没拖过 → 出厂判断；再没有 → 看它放在哪
        // （本模式目录 → 本模式；宿主池 → 老的那套 ownerOfShared 投票）。
        const home = shared ? ownerOfShared(hay) : ownDirs.has(path.resolve(dir)) ? want : otherMode
        const scope = scopes[n] || factoryDefault(n) || home || 'common'
        // 一边的专用 skill 不该出现在另一边；通用的一律放行。
        if (scope !== 'common' && scope !== want) continue
        const score = scoreOf(hay, words)
        seen.add(n)
        out.push({
          name: meta.name || n,
          dir: n,
          description: desc,
          chars: text.length,
          score,
          shared,
          scope,
          home: home || null,
          enabled: !off.has(n),
        })
      } catch {
        // 这个子目录里没有 SKILL.md，不是 skill，跳过
      }
    }
  }
  // 当前模式选中的专家包自带的技能（<数据根>/experts/<包>/skills/*）：只在该专家激活时可见
  // （2026-12-19）。包内技能天然属于这个模式，不参与跨模式归属判断。
  const expertDir = expertSkillDir(want)
  if (expertDir) {
    let names = []
    try { names = await fs.readdir(expertDir) } catch { names = [] }
    for (const n of names) {
      if (seen.has(n)) continue
      try {
        const text = await fs.readFile(path.join(expertDir, n, 'SKILL.md'), 'utf8')
        const { meta } = parseSkill(text)
        const desc = meta.description || ''
        const wordsForScore = relevantFor(want)
        seen.add(n)
        out.push({
          name: meta.name || n,
          dir: n,
          description: desc,
          chars: text.length,
          score: scoreOf(`${n} ${meta.name || ''} ${desc}`, wordsForScore),
          shared: false,
          scope: want,
          home: want,
          enabled: !off.has(n),
          expert: true,
        })
      } catch { /* 没有 SKILL.md 的目录跳过 */ }
    }
  }
  out.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
  return out
}
/** 校验 skill 内附文件的相对路径；引用文件只能留在该 skill 自己的目录内。 */
function safeSkillFilePath(file) {
  const raw = String(file ?? '').trim().replace(/\\/g, '/')
  if (!raw || raw.startsWith('/') || /^[a-zA-Z]:/.test(raw) || raw.includes('\0')) {
    throw new Error('skill 附件路径必须是非空的相对路径')
  }
  const parts = raw.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error('skill 附件路径不能包含空目录、. 或 ..')
  }
  return parts.join('/')
}

/** 读一个 skill 的正文或其目录内的附属文件。找不到时列出当前模式已有技能。 */
export async function readSkill(name, { maxChars = 12000, mode = 'drama', file = '' } = {}) {
  const want = String(name || '').trim().toLowerCase()
  if (!want) throw new Error('要给一个 skill 名字，比如 read_skill("manju-shot-video-prompt")')
  const relativeFile = file ? safeSkillFilePath(file) : ''
  const off = disabledSet(mode)
  const wantMode = normalizeMode(mode)
  const otherMode = wantMode === 'novel' ? 'drama' : 'novel'
  const scopes = allScopes()
  const ownDirs = new Set(skillDirs(wantMode).map((d) => path.resolve(d)))
  // 当前模式选中的专家包自带的技能目录也算本模式自己的（2026-12-19）。
  const curExpertDir = expertSkillDir(wantMode)
  if (curExpertDir) ownDirs.add(path.resolve(curExpertDir))
  // 通用 skill 在另一边的目录里也要能读到 —— 否则「拖到通用」只是界面上好看，
  // Agent 依然读不到（隔离就只做了展示层，这正是这次要修的东西）。
  const dirs = [...skillDirs(wantMode)]
  if (curExpertDir) dirs.push(curExpertDir)
  for (const d of skillDirs(otherMode)) {
    if (!dirs.some((x) => path.resolve(x) === path.resolve(d))) dirs.push(d)
  }
  for (const dir of dirs) {
    let names = []
    try {
      names = await fs.readdir(dir)
    } catch {
      continue
    }
    const hit = names.find((n) => n.toLowerCase() === want)
    if (!hit) continue
    // 被关掉的 skill 读不到正文，但要说清「是被你关掉的」，不是「不存在」——
    // 否则 Agent 会以为装失败了，转而去编一套做法。
    if (off.has(hit)) {
      throw new Error(
        `skill「${hit}」在设置 → Skill 里被停用了，现在读不到。要让它可用：设置 → Skill → 打开它。`,
      )
    }
    const text = await fs.readFile(path.join(dir, hit, 'SKILL.md'), 'utf8')
    // 归属要再判一次：否则能靠 read_skill 直接点名读到另一边的专用 skill ——
    // list_skills 里看不到、却读得到，那等于隔离只做了展示层。
    const { meta: m0 } = parseSkill(text)
    const hay = `${hit} ${m0.name || ''} ${m0.description || ''}`
    const home =
      path.resolve(dir) === path.resolve(SHARED_SKILL_DIR)
        ? ownerOfShared(hay)
        : ownDirs.has(path.resolve(dir))
          ? wantMode
          : otherMode
    const scope = scopes[hit] || factoryDefault(hit) || home || 'common'
    if (scope !== 'common' && scope !== wantMode) continue
    let resultText = ''
    if (!relativeFile || relativeFile === 'SKILL.md') {
      resultText = parseSkill(text).body
    } else {
      const skillRoot = path.resolve(dir, hit)
      const target = path.resolve(skillRoot, relativeFile)
      const rel = path.relative(skillRoot, target)
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        throw new Error('skill 附件路径必须位于该 skill 目录内')
      }
      const rootReal = await fs.realpath(skillRoot)
      const targetReal = await fs.realpath(target)
      const realRel = path.relative(rootReal, targetReal)
      if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
        throw new Error('skill 附件不能指向 skill 目录以外')
      }
      const st = await fs.stat(targetReal)
      if (!st.isFile()) throw new Error(`skill 附件不是文件：${relativeFile}`)
      if (st.size > 10 * 1024 * 1024) throw new Error('skill 附件超过 10MB，拒绝载入')
      resultText = await fs.readFile(targetReal, 'utf8')
      if (resultText.includes('\0')) throw new Error('skill 附件不是 UTF-8 文本文件')
    }
    const clipped =
      resultText.length > maxChars
        ? `${resultText.slice(0, maxChars)}\n\n（正文太长，这里截到 ${maxChars} 字）`
        : resultText
    return {
      name: m0.name || hit,
      description: m0.description || '',
      file: relativeFile || 'SKILL.md',
      // 这个 skill 的绝对目录。SKILL.md 里常写「从本 skill 根执行 node scripts/…」，
      // 不把根路径交出来，Agent 只拿到相对路径，脚本就永远跑不起来（2026-12-18）。
      root: path.join(dir, hit),
      chars: resultText.length,
      truncated: resultText.length > maxChars,
      text: clipped,
    }
  }
  const all = await listSkills(mode)
  const where = wantMode === 'novel' ? '小说模式（通用 + 小说专用）' : '短剧模式（通用 + 短剧专用）'
  throw new Error(`没有这个 skill：${name}。${where}现有的是：${all.map((s) => s.name).join('、') || '（一个都没有）'}`)
}
