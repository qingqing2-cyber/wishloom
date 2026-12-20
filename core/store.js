/**
 * 许愿台 —— 配置与项目存储
 *
 * 数据根目录：<软件目录>/userdata（2026-11-20 从 <用户目录>/manju-studio 搬过来）
 *   config.json          全局配置（API key 明文，权限收紧到仅本人）
 *   projects/<id>/       每个项目一个目录
 *
 * 为什么搬进软件目录：数据根原先散在 C:\Users\<用户>\manju-studio，软件/项目被搬走时
 * 它留在原地，一旦被重建就「项目凭空消失」（2026-11-20 就是这么丢的）。放进软件目录后，
 * 拷走/备份整个软件目录就等于备份了全部作品。
 */

import { normalizeProject } from './cards.js'
import { reserveChapterIds } from './chapter-identity.js'
import { normalizeMode, DEFAULT_MODE } from './modes.js'
import * as novelFs from './novel-fs.js'
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, statSync, chmodSync, copyFileSync, cpSync, renameSync, unlinkSync, appendFileSync } from 'node:fs'
import { join, dirname, extname, resolve as pathResolve, relative as pathRelative, sep as sepLocal } from 'node:path'
import { homedir } from 'node:os'
import { LLM_PROVIDERS } from './llm-providers.js'
import { readAccountToken as readCredToken } from './credentials.js'

// 数据根 / APP_ROOT 的判断已抽到 core/data-root.js —— 账号库、flow 轨迹、
// 动效风格用户层这些模块不能 import store.js（会成环），又必须共用同一套
// 「软件目录不可写就退 %APPDATA%」的逻辑，否则装进 Program Files 之后它们会
// 往 asar 里 mkdirSync。这里只做 re-export，全仓仍只有一套优先级。
import { APP_ROOT, homeRoot, dataRoot, projectsRoot } from './data-root.js'
import { readStoragePathSettings } from './storage-paths.js'
import { normalizeEditRoute } from './edit-route.js'
export { APP_ROOT, homeRoot, dataRoot, projectsRoot, resetWriteProbe } from './data-root.js'

export function configFile() {
  if (process.env.MANJU_STUDIO_HOME) return join(dataRoot(), 'config.json')
  return readStoragePathSettings().configFile || join(dataRoot(), 'config.json')
}

function ensureDir(p) {
  if (!existsSync(p)) mkdirSync(p, { recursive: true })
  return p
}

/** 明文存储，但把权限收到仅当前用户。Windows 上 chmod 影响有限，主要防误读。 */
function tighten(p) {
  try {
    chmodSync(p, 0o600)
  } catch {
    /* Windows 上可能无效，忽略 */
  }
}

/**
 * 原子写一个文本文件：先写同目录临时文件，再 rename 覆盖。
 *
 * 2026-12-06 审计：writeProject / saveConfig 早就是原子写了，但同一个文件里的
 * `writeRoots()`（项目根索引）和 `writeNovelText()`（小说正文）还是裸 writeFileSync。
 * 裸写的后果是「写一半断电 / 磁盘满 / 被任务管理器强杀」→ 文件变半截：
 *   · project-roots.json 半截 → 所有自定义文件夹的项目**从列表里消失**
 *     （readRoots 解析失败就当成「没有索引」）；
 *   · 正文半截 → 用户几万字的小说被截断，而且没有第二份。
 * 同一个坑，同一个修法，所以抽出来共用。
 *
 * @param {string} file 目标文件
 * @param {string} text 要写的内容
 * @param {{backup?: boolean, mode?: number}} [opt] backup=true 时先留一份 .bak
 */
function writeTextAtomic(file, text, opt = {}) {
  ensureDir(dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
  if (opt.backup && existsSync(file)) {
    try { copyFileSync(file, `${file}.bak`) } catch { /* 备份失败不挡正事 */ }
  }
  try {
    writeFileSync(tmp, text, 'utf8')
    if (opt.mode) { try { chmodSync(tmp, opt.mode) } catch { /* ignore */ } }
    renameSync(tmp, file)
  } catch (e) {
    try { unlinkSync(tmp) } catch { /* 可能根本没建出来 */ }
    throw e
  }
  if (opt.mode) tighten(file)
}

// ------------------------------------------------------ 项目自定义根目录索引
/**
 * 每个项目的根目录可以指到任意位置（用户 2026-11-27：「每个项目做成可以自选文件夹的，
 * 选择哪个文件夹，这个项目里的各自资产就放在哪里」）。
 *
 * 为什么单开一份索引，而不是把 root 记进 project.json 了事：
 *   projectPath(id) 是「纯 id 入参」的同步函数，被 readProject / writeProject /
 *   subDir / healMediaPaths / findArchivedMedia / deleteProject 等几十处调用。
 *   要让它知道 root，就只能改成读 project.json —— 而 project.json 本身就在
 *   projectPath(id) 里面，成了循环。所以「id → 根」必须存在**项目目录之外**。
 *
 * 索引固定放在 dataRoot() 下：那是唯一不会随项目搬走的位置。
 * 项目自己的 project.json 里也记一份 root（见 createProject），拷走整个项目目录时
 * 还能自证「我原来在哪儿」，换台机器重新登记时能对上。
 */
function projectRootsFile() {
  return join(dataRoot(), 'project-roots.json')
}

/** 内存缓存：projectPath 调用极频繁，每次都读文件会把界面拖死。 */
let rootsCache = null

function readRoots() {
  if (rootsCache) return rootsCache
  rootsCache = {}
  try {
    const raw = JSON.parse(readFileSync(projectRootsFile(), 'utf8'))
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'string' && v.trim()) rootsCache[k] = v
      }
    }
  } catch {
    /* 没有索引文件 = 所有项目都走默认根，这是正常状态 */
  }
  return rootsCache
}

function writeRoots() {
  const f = projectRootsFile()
  // 原子写：半截的 project-roots.json 会让「搬到自定义文件夹的项目」全部从列表里消失
  // （readRoots 解析失败 = 当成没有索引），而且用户完全不知道发生了什么。
  try {
    writeTextAtomic(f, JSON.stringify(rootsCache ?? {}, null, 2))
  } catch (e) {
    console.error('[store] 写 project-roots.json 失败', e)
  }
}

/** 这个项目登记的自定义根；没登记返回空串（= 用默认根）。 */
export function getProjectRoot(id) {
  return readRoots()[String(id || '')] || ''
}

/** 登记/改登记一个项目的根；传空串表示撤销，回到默认根。 */
export function setProjectRoot(id, absDir) {
  if (!id) throw new Error('setProjectRoot 缺少项目 id')
  const roots = readRoots()
  const abs = absDir ? String(absDir) : ''
  if (abs) roots[String(id)] = abs
  else delete roots[String(id)]
  writeRoots()
  return abs
}

/**
 * 所有登记过的自定义根目录（去重、只留还活着的）。
 *
 * 给 manju:// 协议用：项目放在用户自选文件夹里时，资产不在数据根下，
 * 协议层得知道「这些目录也是合法的」，否则界面里所有图都会 403。
 * 只返回真存在的目录 —— 移动硬盘拔了就不该继续放行那个路径。
 */
export function listProjectRoots() {
  const out = []
  for (const v of Object.values(readRoots())) {
    if (!v) continue
    try {
      if (existsSync(v)) out.push(v)
    } catch {
      /* 权限/竞态，跳过 */
    }
  }
  return [...new Set(out)]
}

/**
 * 自定义根现在还能用吗。
 *
 * 移动硬盘拔了、目录被删了都会让它失效。失效时 projectPath 回落到默认根，
 * 而不是直接抛错 —— 项目「整条消失」比「暂时打不开资产」严重得多。
 */
export function projectRootAlive(id) {
  const abs = getProjectRoot(id)
  if (!abs) return true
  try {
    return existsSync(abs)
  } catch {
    return false
  }
}

/**
 * 文本模型：多家 provider，active 决定用谁。
 * 每家只有 baseUrl / apiKey / model / kind 四个有效字段，其余是给界面用的元数据。
 */
/** 哪些通道默认关思考。参数写法与判定见 core/llm.js 的 thinkingOffBody。 */
const THINKING_OFF_DEFAULT = { zhipu: true, deepseek: true, qwen: true, ark: true }

function defaultLlm() {
  const providers = {}
  for (const [id, p] of Object.entries(LLM_PROVIDERS)) {
    providers[id] = {
      label: p.label,
      baseUrl: p.baseUrl,
      apiKey: '',
      model: p.model,
      kind: p.kind,
      models: p.models,
      note: p.note,
      needsKey: p.needsKey,
      docs: p.docs,
      rpmLimit: p.rpmLimit ?? 0,
      responsesPattern: p.responsesPattern ?? '',
      // 账号型通道要带上这两个，否则 resolveLlm 认不出走哪条通道
      accountChannel: p.accountChannel ?? '',
      keyMode: p.keyMode ?? '',
      authStyle: p.authStyle ?? '',
      // 思考型模型默认别思考：实测 glm-4.6 同一道题 69.8s → 5.3s，结论一样。
      // 只给认这个参数的通道开（智谱/DeepSeek/豆包），别家塞了会 400。
      thinkingOff: Boolean(p.thinkingOff ?? THINKING_OFF_DEFAULT[id]),
    }
  }
  return {
    active: 'deepseek',
    temperature: 0.8,
    // 0 = 不设输出上限（core/llm.js 的 outLimit 会把这个字段整段省掉，由服务端按模型上限给）。
    // 2026-12-09 用户 m41697「maxTokens能不能不设置限制」。
    maxTokens: 0,
    providers,
  }
}

export const DEFAULT_CONFIG = {
  version: 2,

  /**
   * 2026-11-21 新增：本机 magpie 聚合网关（E:\XIQUE\magpie\magpie.exe，127.0.0.1:3425）。
   * 这里只放网关自己的地址与口令；各通道（文本/生图/视频/剪辑）里的 magpie 项在各自的
   * providers 里。默认免鉴权，apiKey 留空即可；哪天网关开了口令再填这里。
   */
  magpie: {
    baseUrl: 'http://127.0.0.1:3425',
    apiKey: '',
  },

  /**
   * 上下文压缩（billion-context 代理），2026-12-04。
   *
   * 为什么要有这个开关，而不是直接把 baseUrl 写成 `/bili/http://…`：
   * 那样等于把「走代理」烧死进某一条地址里 —— 换台电脑、换个上游、或者代理没起来，
   * 那条地址就废了，而且没人知道它原本是什么。现在上游地址永远是用户自己填的那个，
   * 代理只是请求发出前的一层包装，关掉就退回直连。
   *
   * enabled 是用户的意愿，alive 是代理此刻到底在不在（运行时才知道，不进配置）。
   * 两个都为真才改写 —— 压缩没生效总比整个软件用不了强。
   */
  compress: {
    enabled: true,
  },

  llm: defaultLlm(),

  /**
   * 写作偏好（小说模式专用，2026-12-01）。
   *
   * 为什么不塞进 llm：这几项跟用哪家模型无关，换了模型也该保持不变。
   *
   *   wordsPerChapter 单章目标字数，写正文时按这个控制篇幅
   *
   * 曾经有个 avoidAiTone（去 AI 味开关）。它是个死开关：从加进来到下线，
   * 没有任何一处代码读它 —— novel-agent.md 第 5 条那几条禁例是无条件生效的。
   * 2026-12-02 连界面带默认值一起删掉，去 AI 味改成用 skill 做（见 skills-novel/）。
   *
   * ⚠ person / genre / voice 三个字段**已经废弃，不要再用**（2026-12-01 搬走）：
   *   人称和题材都是「这本书自己的事」—— 同一台电脑上两本书可以一本第一人称
   *   一本第三人称，一个都市一个玄幻。放全局配置里语义就不对，改了还会连带
   *   影响另一本书。现在它们在 <project>/本书详情.md 的 front matter 里（person / genre），
   *   由 core/novel-fs.js 读写、「本书详情」页编辑，
   *   docDigest() 会拼进 Agent 读到的书设定里。
   *   voice（语感）是直接删掉的 —— 用户看不出它和「风格」的区别，两个都在只会
   *   让人纠结该填哪个。
   *   老配置文件里残留的这几个键不删也不读：删了要写迁移，读了等于让废弃字段
   *   继续生效，两种都比留着不管更糟。
   */
  writing: {
    wordsPerChapter: 2200,
  },

  /**
   * 模型参考能力的本机覆盖值。
   *
   * 形状 `{ 'kind|providerId|model': { max, note } }`，例如
   *   { 'image|siliconflow|Qwen/Qwen-Image-Edit': { max: 2, note: '我这边传 3 张就报错' } }
   *
   * 为什么要有它：上限先是按模型名自动推断的（core/model-refcap.js），
   * 推断不出来的新模型有兜底值，但兜底终归可能猜错。留这个口子，
   * 让人不用改代码就能把某个模型改成自己实测的数值。
   * 空对象 = 全用推断值。
   */
  refCaps: {},

  /** 生图：每家有独立的 baseUrl / key / model；active 决定用谁。 */
  image: {
    active: 'comfyui',
    // 2026-11-11 新增：生图生态勾选态，按「模型文件名」隔离。
    // 形状 { [modelFile]: [ecoId, ...] }，例如
    //   { 'z-image-turbo-q4_k_m.gguf': ['funControlnet'] }
    // 空对象 = 一个都不勾。deepMerge 会把缺省补成 {}，老配置自动兼容。
    ecosystem: {},
    // 2026-11-11：镜头图默认不吃角色参考图（纯文字出图，画风更稳）。
    // 吃参考图会走 MOSS 编辑模式，画风跟着参考图走；要锁脸就在出图弹窗里取消勾选。
    shotNoRef: true,
    providers: {
      siliconflow: {
        label: '硅基流动 SiliconFlow',
        baseUrl: 'https://api.siliconflow.cn/v1',
        apiKey: '',
        model: 'Qwen/Qwen-Image',
        kind: 'openai-images',
        docs: 'https://cloud.siliconflow.cn/account/ak',
        note: '国内直连，Qwen-Image 约 13 秒/张。出图带合规水印，已自动裁掉底部。',
        // 能力标签：设置页通道下拉 / 说明区会显示。口径见 core/image-refcap.js
        capLabel: '文字生图',
        // 硅基会在右下角烙「AI 生成」水印，出图后切掉这么多像素。
        cropBottom: 60,
      },
      zhipu: {
        label: '智谱 GLM-Image',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        apiKey: '',
        // 2026-11-09 全网核对过：智谱**没有任何图文生图的生图模型**。
        //   GLM-Image 文档原文「输入模态：文本（最大输入 1000 字符）」→ 纯文生图
        //   CogView 系列同样只有 prompt
        // 能看图的只有 GLM-4V / GLM-5.3 那批**视觉理解**模型（只看不画），不能拿来改图。
        // 所以这条通道保留为纯文生图，能力标签会如实标出来。
        // 2026-11-09 用户要求：界面上明确标「只能文字生图」，别让人喂了参考图却白等。
        model: 'glm-image',
        models: ['glm-image', 'cogview-3-flash', 'cogview-4-250304'],
        kind: 'openai-images',
        // 智谱的图右下角有带圆角底板的「AI生成」水印，比硅基的大，切 100px
        cropBottom: 100,
        docs: 'https://bigmodel.cn/usercenter/apikeys',
        note: '纯文生图，不吃参考图。glm-image 文字渲染很强（海报/科普图），0.1 元/次；cogview-3-flash 免费。',
        // 能力标签：设置页通道下拉 / 说明区会显示。口径见 core/image-refcap.js
        capLabel: '只能文字生图',
      },
      dashscope: {
        label: '通义万相（图像编辑）',
        baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
        apiKey: '',
        // 2026-11-09 换模型：wanx2.1-t2i-turbo（纯文生图，端点没有图片入参）
        // → wanx2.1-imageedit（有 base_image_url，能拿参考图改图）。
        // 这条通道**既能文生图也能参考改图**：不给参考图时自动退回 text2image 端点。
        model: 'wanx2.1-imageedit',
        models: ['wanx2.1-imageedit'],
        kind: 'dashscope-imageedit',
        // 不给参考图时退回的纯文生图模型（图像编辑模型不接收纯文字出图请求）
        textModel: 'wanx2.1-t2i-turbo',
        docs: 'https://bailian.console.aliyun.com/',
        note: '能参考改图（只吃 1 张）。仅华北2（北京）地域可用，必须用该地域的 Key。出图偏慢（异步轮询）。',
        // 能力标签：设置页通道下拉 / 说明区会显示。口径见 core/image-refcap.js
        capLabel: '参考改图 · 1 张',
      },
      ark: {
        label: '豆包 Seedream（火山方舟）',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        apiKey: '',
        model: 'doubao-seedream-5-0-pro-260628',
        kind: 'openai-images',
        docs: 'https://console.volcengine.com/ark',
        note: '画质最好，约 42 秒/张。watermark:false 有效，不用裁。',
        // 能力标签：设置页通道下拉 / 说明区会显示。口径见 core/image-refcap.js
        capLabel: '文字生图',
        // 方舟的 watermark:false 有效，不用裁。
        cropBottom: 0,
      },
      qwen: {
        label: '千问 Qwen-Image',
        baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
        apiKey: '',
        // qwen-image-plus / qwen-image 在百炼上已下线（404 Model not exist），现在只有 2.0 系列
        model: 'qwen-image-2.0',
        kind: 'dashscope-mm',
        docs: 'https://bailian.console.aliyun.com/',
        note: '走阿里云百炼的多模态端点，同步返回，约 20 秒/张。',
        // 能力标签：设置页通道下拉 / 说明区会显示。口径见 core/image-refcap.js
        capLabel: '文字生图',
      },
      comfyui: {
        label: '本地 ComfyUI',
        baseUrl: 'http://127.0.0.1:8188',
        apiKey: '',
        model: 'NoobAI-XL-v1.1.safetensors',
        kind: 'comfyui',
        // 一键启动要用：ComfyUI 装在哪。
        // 2026-12-02：出厂不再写死路径。空 = 去设置 → 开发者 → 本地服务 → ComfyUI
        // 里填，或者点「自动扫描」找。core/local-paths.js 会读这里当兜底，
        // 老配置里已经写着 D:/ComfyUI 的照旧能用。
        launchPath: '',
        note: '免费、不联网；竖屏长图有概率出漫画分格。服务没跑时点下面的「启动 ComfyUI」即可。',
        // 能力标签：设置页通道下拉 / 说明区会显示。口径见 core/image-refcap.js
        capLabel: '按模型而定',
        // 下面这三个是**SDXL 专用**的默认值。2026-11-08 装了多架构模型之后，
        // 它们只对 SDXL / SD3.5 生效；FLUX.2 / Z-Image / Qwen / Anima / NewBie
        // 各有自己的默认步数与 CFG（写错会把蒸馏模型跑成噪点），见 core/image-arch.js。
        steps: 28,
        cfg: 5,
        sampler: 'euler_ancestral',
        // 想单独调某个架构的采样参数就写这里，键是架构名：
        //   archParams: { zimage: { steps: 10 }, flux2: { cfg: 1.2 } }
        // 没写的架构用 image-arch.js 里的默认值。
        archParams: {},
      },
      'doubao-desktop': {
        label: '豆包桌面版（本机免费）',
        baseUrl: '',
        apiKey: '',
        model: 'Seedream 5.5',
        models: ['Seedream 5.5', 'Seedream 5.0 Pro', 'Seedream 5.0 Flash', 'Seedream 4.5', 'Seedream 4.0'],
        kind: 'doubao-desktop-image',
        note: '走本机已登录的豆包生图，不填 Key、不花钱（耗豆包免费额度）。比本地 SDXL 懂中文提示词和文字。',
        // 能力标签：设置页通道下拉 / 说明区会显示。口径见 core/image-refcap.js
        capLabel: '参考图 · 3 张',
        // 留空 = 自动在插件缓存里找 dsh-doubao-painter*/tools/paint.mjs。
        // 原来写死的是本机某个插件版本的缓存路径，换机器/升插件就失效。
        cliPath: '',
        cdpPort: 9225,
        accountId: '',
        timeoutMs: 240000,
      },
      kling: {
        label: '可灵 Kling（账号型 · 免费额度）',
        kind: 'kling-image',
        baseUrl: '',
        apiKey: '',
        model: 'kling-image-v4_0',
        models: ['kling-image-v4_0', 'kling-image-v3_0_omni', 'kling-image-o1', 'kling-image-v3_0', 'kling-image-v2_1', 'gemini-3.1-flash-image', 'gemini-3-pro-image', 'gpt-image-2', 'gpt-image-2.5'],
        ratio: '1:1',
        timeoutMs: 420000,
        capLabel: '参考图 · 10 张',
        note: '走官方可灵 CLI（@klingai/plugin-global），不填 Key。每个可灵号每天 1 次免费生成，用掉就自动换下一个号（账号在「账号型免费渠道 → 可灵」里添加）。',
      },
      dreamina: {
        label: '即梦 Dreamina（账号型 · 免费额度）',
        kind: 'dreamina-image',
        baseUrl: '',
        apiKey: '',
        model: 'Seedream 5.0 Flash',
        models: ['Seedream 5.0 Flash', 'Seedream 5.0 Pro', 'Seedream 5.5', 'Nano Banana 2.1', 'GPT Image 2.5 Flare'],
        ratio: '1:1',
        timeoutMs: 420000,
        capLabel: '纯文生图',
        note: '国际版即梦 dreamina.capcut.com，多账号免费通道，不填 Key。每个号每天 1 次免费生成，用掉就自动换下一个号（账号在「账号型免费渠道 → 即梦」里添加）。当前只支持文生图，参考图暂不支持。',
      },
      loomy: {
        label: 'Loomy 生图（讯飞 · 免费额度）',
        baseUrl: 'https://loomyad.xunfei.cn/api/v1',
        apiKey: '',
        model: 'Hy-Image-3.5-preview',
        models: ['Hy-Image-3.5-preview', 'doubao-seedream-5-lite', 'qwen-image-3.0-pro'],
        kind: 'loomy-image',
        // 和 Our Free Model 共用登录态，不用再填 key
        keyFrom: 'Our Free Model',
        note: '用 Loomy 的免费积分出图（实测 1536×1536，约 15 秒）。三个模型：混元图像 / 豆包 Seedream / 千问图像。',
        // 能力标签：设置页通道下拉 / 说明区会显示。口径见 core/image-refcap.js
        capLabel: '参考图 · 1 张',
      },
      ssll: {
        label: 'SSLL API（api2 香港线）',
        baseUrl: 'https://api2.ssll.asia/v1',
        apiKey: '',
        model: 'gpt-image-2.6-flare',
        models: [
          'gpt-image-2.5',
          'gpt-image-2.5-flare',
          'gpt-image-2.5-sunburst',
          'gpt-image-2.6-flare',
          'gpt-image-2.6-sunburst',
          'nano-banana-pro',
        ],
        kind: 'openai-images',
        note: '香港直连线，和 DSH 里的 ssll 对话渠道共用同一个 Key（在 https://api2.ssll.asia/keys 申请）。gpt-image 系只出三档尺寸（1024×1024 / 1536×1024 / 1024×1536），会按画幅比例就近取；nano-banana-pro 走 chat 端点、能吃参考图。',
        // 能力标签：设置页通道下拉 / 说明区会显示。口径见 core/image-refcap.js
        capLabel: '文字生图 · nano 可带图',
      },

      // ===== 2026-11-12 新增四家（用户「全都接入」）=====
      // xAI / 千帆 / 七牛 都兼容 OpenAI 的 /images/generations 形状，
      // 直接复用 kind='openai-images'（baseUrl 拼 /images/generations）。
      // 腾讯 TokenHub 的图像生成是异步任务（提交 → 轮询 → URL），单开 kind='async-image'。
      xai: {
        label: 'xAI Grok Imagine',
        baseUrl: 'https://api.x.ai/v1',
        apiKey: '',
        model: 'grok-imagine-image-2.0',
        models: ['grok-imagine-image-2.0', 'grok-imagine-image', 'grok-imagine-image-quality'],
        kind: 'openai-images',
        docs: 'https://docs.x.ai/developers/model-capabilities/images/generation',
        note: 'Imagine 系。改图（最多 5 张参考图）走的是 /images/edits，不是 /images/generations；这条通道按文生图跑。',
        capLabel: '文字生图',
        cropBottom: 0,
      },
      qianfan: {
        label: '百度千帆 图像生成',
        baseUrl: 'https://qianfan.baidubce.com/v2',
        apiKey: '',
        model: 'ernie-irag-1.0',
        models: ['ernie-irag-1.0', 'ernie-irag-edit-1.0', 'Stable-Diffusion-XL'],
        kind: 'openai-images',
        docs: 'https://cloud.baidu.com/doc/qianfan/s/qmh4sv5vi',
        note: '千帆 V2 的 Images API 兼容 OpenAI 形状。iRAG 系列对中文提示词和文字渲染比较友好。',
        capLabel: '文字生图',
        cropBottom: 0,
      },
      qnaigc: {
        label: '七牛云 AI 大模型广场',
        baseUrl: 'https://api.qnaigc.com/v1',
        apiKey: '',
        model: 'gemini-3.1-flash-image-preview',
        models: [
          'gemini-3.1-flash-image-preview',
          'gemini-3.0-pro-image-preview',
          'gemini-2.5-flash-image',
          'openai/gpt-image-2',
          'nano-banana-2-lite',
          'nano-banana-lite',
          'kling-v2-1',
          'kling-image-o1',
        ],
        kind: 'openai-images',
        docs: 'https://apidocs.qnaigc.com/397274067e0',
        note: '聚合转售：Gemini 图像 / gpt-image-2 / nano-banana / 可灵图像都在一个 key 下。kling 系是异步任务，可能要走下面的视频通道那套。',
        capLabel: '文字生图 · nano 可带图',
        cropBottom: 0,
      },
      hunyuan: {
        label: '腾讯云 TokenHub（自己填 Key · 混元/Seedream/可灵）',
        baseUrl: 'https://tokenhub-intl.tencentcloudmaas.com',
        apiKey: '',
        model: 'hy-image-v3.5-preview',
        models: [
          'hy-image-v3.5-preview',
          'seedream-image-v5.5',
          'seedream-image-v5.0-pro',
          'seedream-image-v5.0-flash',
          'seedream-image-v5.0-lite',
          'kling-image-v3',
          'kling-image-o1',
          'vidu-image-q2',
          'minimax-image-h3',
          'minimax-image-h3-highspeed',
          'wand-vega-image-1.5-pro',
          'hidream-image-o1-1.5',
        ],
        kind: 'async-image',
        docs: 'https://cloud.tencent.com/document/product/1823/130051',
        note: 'TokenHub 的图像生成是异步任务（提交 → 轮询）。混元自研 Hy-Image-3.5 支持文生图 + 图生图。',
        capLabel: '文字生图',
        cropBottom: 0,
        // 异步任务字段（core/image.js 的 asyncImage 按配置执行）
        submitPath: '/v1/wand/image/generation',
        statusPath: '/v1/wand/image/tasks/{id}',
        idField: 'task_id',
        statusField: 'status',
        urlPath: 'images.0.url',
      },

      // ===== 2026-11-21：NVIDIA NIM 直连（自己填 key，不走 magpie）=====
      // 用户明确要求：NVIDIA / 腾讯云 / OpenRouter 这三家要「正常填 key」，
      // magpie 只作为单独一条通道出现。NIM 的出图接口不是 OpenAI 形状，
      // 单独一个 kind（core/image.js 的 nvidiaImage 按 /v1/genai/<model> 调）。
      'nvidia-nim': {
        label: 'NVIDIA NIM（自己填 Key · 免费额度）',
        baseUrl: 'https://ai.api.nvidia.com/v1',
        apiKey: '',
        model: 'black-forest-labs/flux.1-schnell',
        models: [
          'black-forest-labs/flux.1-schnell',
          'black-forest-labs/flux.1-dev',
          'black-forest-labs/flux.1-kontext-dev',
          'black-forest-labs/flux.2-klein-4b',
          'qwen/qwen-image',
          'qwen/qwen-image-edit',
          'stabilityai/stable-diffusion-3.5-large',
        ],
        kind: 'nvidia-image',
        docs: 'https://build.nvidia.com',
        note: 'key 去 build.nvidia.com 免费领（nvapi- 开头），填在下面的 Key 框里。出图接口是 /v1/genai/<模型>，kontext / image-edit 能吃参考图。',
        capLabel: '文字生图 · 部分可带图',
        cropBottom: 0,
      },

      // ===== 2026-11-21：OpenRouter 直连（自己填 key）=====
      'openrouter-image': {
        label: 'OpenRouter（自己填 Key）',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: '',
        model: 'google/gemini-2.5-flash-image',
        models: ['google/gemini-2.5-flash-image', 'recraft/recraft-v4.1-flash-v2'],
        kind: 'openai-images',
        docs: 'https://openrouter.ai/keys',
        note: 'key 去 openrouter.ai/keys 生成（sk-or- 开头）。这两个是它上面出图的模型，v4.1-flash 那张是免费的。',
        capLabel: '文字生图 · gemini 可带图',
        cropBottom: 0,
      },

      // ===== 2026-11-21：magpie 网关（本机聚合器，单独一条，免 key）=====
      // 用户要求「另外搞一个 magpie 的选项」。这里一个通道装下三家的全部生图 id ——
      // magpie 认的是「<provider>/<模型>」全名，裸名字它本地直接拒。
      // 额度在各家账号里，没开就会回 402 / 上游 404（报错原样透出，不编理由）。
      magpie: {
        label: 'magpie 网关（本机 · 生图）',
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: '',
        model: 'tencent-cloud/seedream-image-v5.0-pro',
        models: [
          'tencent-cloud/seedream-image-v5.5',
          'tencent-cloud/seedream-image-v5.0-pro',
          'tencent-cloud/seedream-image-v5.0-flash',
          'tencent-cloud/seedream-image-v5.0-lite',
          'tencent-cloud/kling-image-o1',
          'tencent-cloud/kling-image-v3',
          'tencent-cloud/minimax-image-h3',
          'tencent-cloud/minimax-image-h3-highspeed',
          'tencent-cloud/vidu-image-q2',
          'tencent-cloud/wand-vega-image-1.5-pro',
          'nvidia/black-forest-labs/flux.2-klein-4b',
          'nvidia/black-forest-labs/flux.1-kontext-dev',
          'nvidia/black-forest-labs/flux.1-dev',
          'nvidia/black-forest-labs/flux.1-schnell',
          'nvidia/qwen/qwen-image',
          'nvidia/qwen/qwen-image-edit',
          'openrouter/recraft/recraft-v4.1-flash-v2',
          'openrouter/google/gemini-2.5-flash-image',
        ],
        kind: 'magpie-image',
        note: '本机 magpie 网关（127.0.0.1:3425），免 key。模型名必须带前缀（tencent-cloud/… / nvidia/… / openrouter/…）。当前实测：腾讯云与 OpenRouter 回 402（免费额度没开），NVIDIA 上游 404 —— 领了额度就能直接出图。',
        capLabel: '文字生图 · 部分可带图',
        cropBottom: 0,
      },
      'cloud-t4-amd': {
        label: '云端 AMD Radeon · 51GB（ComfyUI）',
        kind: 'comfyui-cloud',
        baseUrl: '', // 动态：tunnels_amd.json
        profile: 'amd',
        apiKey: '',
        model: 'minimax_h3_image_pruned_w4a8.safetensors',
        capLabel: '文字生图 · 参考',
        note: 'AMD Radeon Cloud 单卡 51.5GB（gfx1100/RDNA3，128 核 503GB 内存）。全自动：调 cloudEndpoint("amd") 会在隧道失效时自己 spawn amd-ensure.ps1（CDP 9226 驱动实例 → 起 ComfyUI:8188 + rc-tunnel 开洞 → 抓 *.radeon.firstdg.ai URL → 写 tunnels_amd.json）。先建实例（排队看 GPU 池）、没装就 git clone ComfyUI + 白名单装依赖、起 8188、再开洞，一次调用 10-40 分钟属正常。与 Kaggle 并存，本地转发口 18192，互不影响。出图模型走 ComfyUI 原生 MiniMax H3 Image（16 张参考图），权重用 _cloud/amd_h3_dl.py 下。baseUrl 故意留空，真实地址每次动态解析。',
        archParams: {},
      },
      'cloud-t4-kaggle': {
        label: '云端 T4 · Kaggle（MOSS）',
        kind: 'comfyui-cloud',
        baseUrl: '', // 动态：tunnels_kaggle.json
        profile: 'kaggle',
        apiKey: '',
        model: 'moss_image_sft_int8_convrot.safetensors',
        capLabel: '文字生图 · 参考',
        note: 'Kaggle 免费 T4（20GB 盘，只装 MOSS 出图）。全自动：调 cloudEndpoint("kaggle") 会在隧道失效时自己 spawn kaggle-ensure.ps1（push kernel → 轮询日志拿新 URL → 经 Clash 探活 → 写 tunnels_kaggle.json），不需要手动跑 cell。注意 baseUrl 故意留空，真实地址每次由 cloudt4.js 从 tunnels_kaggle.json 动态解析；别把「空字符串」当成「没配置」。',
        archParams: {},
      },
      'tela-h3-image': {
        label: '本机 · Tela · H3 图片',
        baseUrl: '',
        apiKey: '',
        model: 'minimax-h3-image-int4.safetensors',
        kind: 'tela-h3-image',
        steps: 6,
        width: 1024,
        height: 1024,
        capLabel: '文字生图 · 参考图编辑',
        note: 'MiniMax H3 Image（Tela 本地引擎），与旧的 h3image-ncnn-vulkan 通道分开。路径在「设置 → 本地服务 → Tela」配置；模型目录使用独立的 H3 图片 Models 槽位。',
      },
      'h3-ncnn-image': {
        label: '本地 H3图片（h3image-ncnn-vulkan · 免 CUDA）',
        baseUrl: '',
        apiKey: '',
        model: 'MiniMax-H3-Image · 文生图/图编辑',
        kind: 'h3-ncnn-image',
        // 路径由「设置 → 开发者 → 本地服务 → H3图片」填 / 自动扫描，
        // 见 core/local-paths.js（resolve('h3image', 'home') / resolve('h3image', 'models')）。
        exePath: '',
        modelsDir: '',
        width: 1024,
        height: 1024,
        steps: 6,
        // 0 = 自动（按当前可用显存/内存），3GB 卡别手动设高
        vramBudget: 0,
        ramBudget: 0,
        capLabel: '文字生图 · 参考图编辑',
        note: 'nihui 的 ncnn 版 MiniMax-H3-Image，单文件 exe，NVIDIA/AMD/Intel 走 Vulkan 即跑，免 CUDA/Python。权重流式加载，3GB 显存能出 1024/2048 分辨率。给参考图走图编辑，没参考图走纯文生图。权重约 93GB，放在安装目录的 models/h3image 下。',
        docs: 'https://github.com/nihui/h3image-ncnn-vulkan',
      },
    },
  },

  /**
   * 视频：图生视频。和生图/配音同构——每家独立 key / baseUrl / model。
   * 豆包 Seedance 的 key 和生图（火山方舟）分开填，方便单独计费。
   */
  video: {
    active: 'doubao',
    providers: {
      // 2026-11-21 新增：经 magpie 网关出视频。magpie 只认自己白名单里的模型
      // （grok-imagine-video / Seedance / MiniMax-H3 / Wan 3.0 / HappyHorse），
      // 拿别的模型去会 400 并把白名单原文吐回来。
      magpie: {
        label: 'magpie 网关（本机 · 聚合视频额度）',
        kind: 'magpie-video',
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: '',
        model: 'MiniMax-H3',
        models: ['MiniMax-H3'],
        durations: [5, 10],
        note: '本机 magpie 聚合器出视频。实测它只认 MiniMax-H3 这一个 id（grok-imagine-video / Seedance / Wan 3.0 目前不认、发了会 404）。不用填 key，额度在 MiniMax 账号里 —— 现在回 502 是因为 M Plan 周额度用光了。',
      },
      'doubao-desktop': {
        label: '豆包桌面版（本机免费）',
        kind: 'doubao-desktop',
        baseUrl: '',
        apiKey: '',
        model: 'Seedance 2.5',
        models: ['Seedance 2.5', 'Seedance 2.0', 'Seedance 1.5 Pro', 'Seedance 1.0 Pro'],
        durations: [5, 10],
        // 留空 = 用内置的豆包驱动（core/doubao-*），不依赖外部脚本目录
        headlessPath: '',
        cdpPort: 0,
        accountId: '',
        note: '走本机已登录的豆包，不填 API Key、不花钱（耗豆包免费额度）。生成时会重启豆包，窗口必须可见。',
      },
      kling: {
        label: '可灵 Kling（账号型 · 免费额度）',
        kind: 'kling-video',
        baseUrl: '',
        apiKey: '',
        model: 'kling-video-v4_0',
        models: ['kling-video-v4_0', 'kling-video-v4_0_flash', 'kling-video-v3_0', 'kling-video-v3_0_omni', 'kling-video-v3_0_turbo', 'kling-video-o1', 'kling-video-v2_6', 'kling-video-v2_5'],
        durations: [5, 10],
        ratio: '9:16',
        timeoutMs: 1500000,
        accountId: '',
        note: '走官方可灵 CLI（@klingai/plugin-global），不填 Key。每个可灵号每天 1 次免费生成，用掉就自动换下一个号；首帧图当 image_to_video 的输入。',
      },
      zhipu: {
        label: '智谱 CogVideoX',
        kind: 'zhipu-video',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        apiKey: '',
        model: 'cogvideox-3',
        durations: [5, 10],
        docs: 'https://open.bigmodel.cn/usercenter/apikeys',
        note: '智谱视频额度正常（实测已出片）。支持 data URI 首帧，成片带水印。',
      },
      doubao: {
        label: '豆包 Seedance（火山方舟）',
        kind: 'ark-video',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        apiKey: '',
        model: 'doubao-seedance-2-0-260128',
        durations: [5, 10],
        docs: 'https://console.volcengine.com/ark',
        note: '首帧图生视频。8 个 Seedance 模型当前都显示「未开通」，要去方舟控制台开通。',
        unfunded: true,
      },
      siliconflow: {
        label: '硅基流动 Wan2.2',
        kind: 'siliconflow-video',
        baseUrl: 'https://api.siliconflow.cn',
        apiKey: '',
        model: 'Wan-AI/Wan2.2-I2V-A14B',
        durations: [5],
        docs: 'https://cloud.siliconflow.cn/account/ak',
        note: '复用硅基的 key。单条约 3-5 分钟，比生图慢很多。',
      },
      // 云端 Kaggle T4 出视频（Wan2.2 5B GGUF）：参数与本地 comfyui-video 同套，
      // 只是 profile 换成 kaggle（隧道地址由 cloudt4.js 从 tunnels_kaggle.json 解析，本地转发口 18191）。
      // 前提：Kaggle 那个 kernel 里装了 Wan2.2 三件套 + ComfyUI-GGUF。
      // 云端 AMD Radeon 出视频：和 Kaggle 那台同一套 comfyui-video-cloud 协议，
      // 只是 profile 换成 amd（隧道地址由 cloudt4.js 从 tunnels_amd.json 解析，本地转发口 18192）。
      // 现在跑的是 Wan2.2 GGUF 这套图；等 H3 ref2va 权重到位（_cloud/amd_h3_dl.py --set video），
      // 再给 cloudVideo 加 H3 参考生视频的图（9 图 + 3 视频 + 3 音频，自带立体声），通道本身不用换。
      'cloud-t4-video-amd': {
        label: '云端 AMD · 51GB（MiniMax H3）',
        kind: 'comfyui-video-cloud',
        baseUrl: '',
        profile: 'amd',
        apiKey: '',
        model: 'minimax_h3_ref2va_pruned_fp8_scaled.safetensors',
        durations: [5, 10],
        h3Mode: 'ref2va',
        note: 'AMD Radeon 单卡 51.5GB 出视频，画面+音轨一次出（MiniMax H3）。ref2va 模式吃 1-9 张参考图，提示词里用 <Picture 1>…<Picture 9> 点名；想精确锁首尾帧把 h3Mode 改 fl2va。全自动：cloudEndpoint 传 amd 会建实例、起 ComfyUI、开 rc-tunnel、写 tunnels_amd.json。权重在 /opt/cm/models/Comfy-Org__MiniMax-H3（42G）与 Comfy-Org__MiniMax-H3-Image（TE 16G），软链进 ComfyUI-master/models。',
        unet: 'minimax_h3_ref2va_pruned_fp8_scaled.safetensors',
        clip: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
        vae: 'minimax_h3_video_vae_fp16.safetensors',
        audioVae: 'minimax_h3_audio_vae_fp32.safetensors',
        lora: 'minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors',
        steps: 4,
        cfg: 1,
        shiftVideo: 12,
        shiftAudio: 3,
      },
      'cloud-t4-video-kaggle': {
        label: '云端 T4 · Kaggle（Wan2.2）',
        kind: 'comfyui-video-cloud',
        baseUrl: '',
        profile: 'kaggle2',
        apiKey: '',
        model: 'Wan2.2-TI2V-5B-Q4_K_M.gguf',
        durations: [3, 5],
        note: 'Kaggle 免费 T4 x2 出 Wan2.2 视频。部署：跑 _cloud/kaggle_wan.py（出视频）或 _cloud/kaggle_moss.py（出图），二者磁盘装不下同一台，要分开跑；地址由 cloudt4.js 的 cloudEndpoint(kaggle) 每次动态解析。',
        unet: 'Wan2.2-TI2V-5B-Q4_K_M.gguf',
        clip: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        vae: 'wan2.2_vae.safetensors',
        steps: 20,
        cfg: 5,
        shift: 8,
        fps: 16,
        sampler: 'euler',
        scheduler: 'simple',
        maxPixels: 900000,
        timeoutMs: 50 * 60 * 1000,
        docs: 'https://docs.comfy.org/zh/tutorials/video/wan/wan2_2',
      },

      framepack: {
        label: '本地 FramePack F1（长镜头）',
        kind: 'framepack',
        baseUrl: 'http://127.0.0.1:7860',
        apiKey: '',
        model: 'FramePack_F1_I2V_HY_20250503',
        durations: [5, 10, 20],
        note: '本地长镜头（F1 版）：5-60 秒连续画面，8G 卡 5 秒约 30 分钟。要先把 FramePack 跑起来。',
        // 路径一律留空，由「设置 → 开发者 → 本地服务」填 / 自动扫描，
        // 见 core/local-paths.js（resolve('framepack', 'home') 等）。
        home: '',
        script: 'demo_gradio_f1_local.py',
        modelsDir: '',
        f1Dir: '',
        venvPython: '',
        steps: 25,
        cfg: 1.0,
        gs: 9.0,
        rs: 1.0,
        latentWindowSize: 9,
        gpuMemoryPreservation: 10,
        useTeacache: true,
        mp4Crf: 18,
        waitTimeoutMs: 60 * 60 * 1000,
        docs: 'https://lllyasviel.github.io/frame_pack_gitpage/',
      },
      'tela-h3-ref2va': {
        label: '本机 · Tela · H3 视频 · 参考图（Ref2VA）',
        kind: 'tela-h3-ref2va',
        baseUrl: '',
        apiKey: '',
        model: 'minimax-h3-ref2va-int4.safetensors',
        durations: [3, 5, 8, 10],
        width: 768,
        height: 768,
        steps: 6,
        note: 'Tela 本地 Ref2VA 参考图生视频，自动挂载 pika_h3_flex_ref2va_v1_bf16.safetensors（strength 1.0，branch）。与旧 h3-ncnn 通道分开。',
      },
      'tela-h3-fl2va': {
        label: '本机 · Tela · H3 视频 · 首尾帧（FL2VA）',
        kind: 'tela-h3-fl2va',
        baseUrl: '',
        apiKey: '',
        model: 'minimax-h3-fl2va-int4.safetensors',
        durations: [3, 5, 8, 10],
        width: 768,
        height: 768,
        steps: 6,
        note: 'Tela 本地 FL2VA 首尾帧生视频：镜头图作为首帧，需在视频卡设置收尾帧；不加载 Ref2VA 专用 Pika LoRA。与旧 h3-ncnn 通道分开。',
      },
      'h3-ncnn': {
        label: '本地 H3（h3-ncnn-vulkan · 免 CUDA）',
        kind: 'h3-ncnn',
        baseUrl: '',
        apiKey: '',
        model: 'MiniMax-H3 · FL2VA 首帧生视频',
        durations: [2, 5, 10],
        // 路径由「设置 → 开发者 → 本地服务 → H3」填 / 自动扫描，
        // 见 core/local-paths.js（resolve('h3-ncnn', 'home') / resolve('h3-ncnn', 'models')）。
        exePath: '',
        modelsDir: '',
        // 4060 Ti 8GB 实测：352×352/20步/rough3 一镜 1-2 秒片约 1 小时；
        // 704×1280/50步（原默认）在这张卡上要 3 小时+，降到能跑动的档。
        width: 352,
        height: 352,
        fps: 24,
        // 0 = 自动（按当前可用显存/内存），3GB 卡别手动设高
        vramBudget: 4500,
        ramBudget: 8000,
        roughMode: 3,
        kvCacheMib: 3000,
        note: 'nihui 的 ncnn 版 MiniMax-H3 视频模型，单文件 exe，NVIDIA/AMD/Intel 走 Vulkan 即跑，免 CUDA/Python/FFmpeg。权重流式加载，3GB 显存能出低分辨率短视频。首帧图走 FL2VA。权重约 128GB，放在安装目录的 models/h3 下，在「设置 → 本地服务 → H3」填模型目录。8GB 卡建议 352×352 + rough-mode 3，一镜约 1 小时。',
        docs: 'https://github.com/nihui/h3-ncnn-vulkan',
      },
      'comfyui-video': {
        label: '本地 ComfyUI（Wan2.2 5B）',
        kind: 'comfyui-video',
        baseUrl: 'http://127.0.0.1:8188',
        apiKey: '',
        model: 'Wan2.2-TI2V-5B-Q4_K_M.gguf',
        durations: [3, 5, 8],
        note: '本机免费、无水印、不限量。8G 卡上一条 3 秒镜头约 7-16 分钟，慢但不要钱。要先把 ComfyUI 跑起来。',
        unet: 'Wan2.2-TI2V-5B-Q4_K_M.gguf',
        clip: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
        vae: 'wan2.2_vae.safetensors',
        steps: 20,
        cfg: 5,
        shift: 8,
        fps: 16,
        sampler: 'euler',
        scheduler: 'simple',
        maxPixels: 590000,
        inputDir: '',
        outputRoot: '',
        timeoutMs: 40 * 60 * 1000,
        docs: 'https://docs.comfy.org/zh/tutorials/video/wan/wan2_2',
      },
      // LTX-2.3 22B distilled GGUF：图生视频，画面比 Wan 稳、首帧更贴，
      // 但 22B 模型在 8G 卡上很慢。kind 跟 Wan 同一条（comfyui-video），
      // 软件里的本地服务启停、免 key 这些逻辑直接复用。
      'comfyui-video-ltx': {
        label: '本地 ComfyUI（LTX-2.3 22B）',
        kind: 'comfyui-video',
        arch: 'ltx23',
        baseUrl: 'http://127.0.0.1:8188',
        apiKey: '',
        model: 'ltx-2.3-22b-distilled-1.1-Q4_K_M.gguf',
        durations: [3, 5, 8],
        note: '本机免费、无水印。LTX-2.3 蒸馏版：8 步出图，首帧更贴原图。22B 模型在 8G 卡上一条 3 秒镜头很慢（十几分钟起），耐心等。',
        unet: 'ltx-2.3-22b-distilled-1.1-Q4_K_M.gguf',
        // 文本编码器要两个文件一起给：gemma3 12B 本体 + text_embedding_projection
        clip1: 'gemma-3-12b-it-qat-UD-Q4_K_XL.gguf',
        clip2: 'ltx-2.3-22b-distilled_embeddings_connectors.safetensors',
        videoVae: 'ltx-2.3-22b-distilled_video_vae.safetensors',
        audioVae: 'ltx-2.3-22b-distilled_audio_vae.safetensors',
        steps: 8,
        cfg: 1,
        fps: 24,
        sampler: 'euler_ancestral',
        maxShift: 2.05,
        baseShift: 0.95,
        stretch: true,
        terminal: 0.1,
        // 首帧保留强度：1 = 完全照原图
        i2vStrength: 1,
        maxPixels: 590000,
        inputDir: '',
        outputRoot: '',
        timeoutMs: 60 * 60 * 1000,
        docs: 'https://docs.comfy.org/zh/tutorials/video/ltx/ltx-2-3',
      },

      // ===== 2026-11-12 新增四家（用户「全都接入」）=====
      // 四家都是「提交任务 → 轮询 → 取 URL」，共用 kind='async-video'。
      // 各家路径 / 字段名的差异全写在这里，core/video.js 的 asyncVideo* 按配置执行，
      // 官方改字段时改配置就能救，不用等发版。
      xai: {
        label: 'xAI Grok Imagine',
        kind: 'async-video',
        baseUrl: 'https://api.x.ai/v1',
        apiKey: '',
        model: 'grok-imagine-video',
        models: ['grok-imagine-video', 'grok-imagine-video-1.5', 'grok-imagine-video-1.5-lite'],
        durations: [5, 10],
        // xAI：POST /videos/generations → {request_id}；GET /videos/{id} → {status, video:{url}}
        submitPath: '/videos/generations',
        statusPath: '/videos/{id}',
        idField: 'request_id',
        statusField: 'status',
        urlPath: 'video.url',
        imageField: 'image',
        imageAsDataUri: true,
        durationField: 'duration',
        aspectField: 'aspect_ratio',
        resolutionField: 'resolution',
        resolution: '720p',
        note: '文生 / 图生 / 视频编辑都支持。首帧图按 data URI 传，不用先上传。',
        docs: 'https://docs.x.ai/developers/model-capabilities/imagine',
      },
      qnaigc: {
        label: '七牛云 AI 大模型广场',
        kind: 'async-video',
        baseUrl: 'https://api.qnaigc.com/v1',
        apiKey: '',
        model: 'kling-v3',
        // 聚合平台：sora-2 / Seedance 2.0 / Dreamina / veo-3.1 / 可灵 / Vidu 都能调。
        // 点「刷新模型清单」会拉实时列表，这里的只是兜底候选。
        models: [
          'sora-2',
          'bytedance/doubao-seedance-2-0-260128',
          'bytedance/doubao-seedance-2-0-fast-260128',
          'veo-3.1-generate-001',
          'veo-3.1-fast-generate-001',
          'kling-v3',
          'kling-v2-6',
          'kling-v2-5-turbo',
          'kling-video-o1',
          'kling-v3-omni',
          'viduq3-pro',
          'viduq2-pro',
        ],
        durations: [5, 10],
        // 七牛的 OpenAI 兼容视频口沿用 OpenAI 形状：POST /videos → {id}
        submitPath: '/videos',
        statusPath: '/videos/{id}',
        idField: 'id',
        statusField: 'status',
        urlPath: 'video.url',
        imageField: 'image',
        imageAsDataUri: true,
        durationField: 'seconds',
        aspectField: 'size',
        resolutionField: '',
        note: '聚合转售（Sora / Seedance / 可灵 / Vidu / Veo）。不同模型支持的时长和画幅不一样，选之前先看清单。',
        docs: 'https://apidocs.qnaigc.com/397274067e0',
      },
      qianfan: {
        label: '百度蒸汽机 MuseSteamer',
        kind: 'async-video',
        baseUrl: 'https://qianfan.baidubce.com/v2',
        apiKey: '',
        model: 'musesteamer-air',
        models: ['musesteamer-air', 'musesteamer-pro'],
        durations: [5, 10],
        submitPath: '/video/generations',
        statusPath: '/video/generations/{id}',
        idField: 'id',
        statusField: 'status',
        urlPath: 'data.0.url',
        imageField: 'image',
        imageAsDataUri: true,
        durationField: 'duration',
        aspectField: 'aspect_ratio',
        resolutionField: '',
        note: '百度自研视频模型，支持多人对话音视频一体化生成。音画同出的成片会被剥掉音轨（工坊一律无声出片）。',
        docs: 'https://cloud.baidu.com/doc/qianfan-docs/s/rmejr4y27',
      },
      hunyuan: {
        label: '腾讯混元 Hy-Video',
        kind: 'async-video',
        baseUrl: 'https://tokenhub-intl.tencentcloudmaas.com',
        apiKey: '',
        model: 'hy-video-v1.5',
        models: ['hy-video-v1.5', 'kling-video-v4', 'kling-video-v3', 'minimax-video-h3'],
        durations: [5],
        // 腾讯这条**不用 code/message/data 信封**：提交直接回 {task_id}，
        // 查询回 {status, videos:[{url}]}，状态是 queued/running/succeeded/failed。
        submitPath: '/v1/wand/hunyuan-video/generation',
        statusPath: '/v1/wand/hunyuan-video/tasks/{id}',
        idField: 'task_id',
        statusField: 'status',
        urlPath: 'videos.0.url',
        imageField: 'image_url',
        imageAsDataUri: true,
        durationField: 'duration',
        aspectField: 'aspect_ratio',
        resolutionField: 'resolution',
        resolution: '720p',
        note: 'Hy-Video-1.5 当前固定 5 秒 / 720p，文生图生由「有没有带图片」自动区分。成片地址是临时链接，已即时下载转存。',
        docs: 'https://www.tencentcloud.com/zh/document/product/1300/83716',
      },
    },
  },

  /** 配音：和生图一样，每家有独立的 baseUrl / key / model / 音色表；active 决定用谁。 */
  tts: {
    active: 'siliconflow',
    rate: '-5%',
    providers: {
      zhipu: {
        label: '智谱 CogTTS',
        kind: 'zhipu-tts',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        apiKey: '',
        model: 'cogtts',
        defaultVoice: 'female',
        docs: 'https://open.bigmodel.cn/usercenter/apikeys',
        note: '模型存在但当前账号 429「余额不足或无可用资源包」，要去控制台开额度。',
        // 实测 429，界面上按「未开通额度」显示，别让用户以为能跑
        unfunded: true,
        // 实测 config 里只认 wav / pcm，mp3 报「不支持当前 response_format 值」
        format: 'wav',
        voices: [
          { id: 'female', label: '女声（默认）', gender: '女' },
          { id: 'male', label: '男声（默认）', gender: '男' },
          { id: 'tongtong', label: '彤彤·女童', gender: '女' },
          { id: 'xiaochen', label: '小陈·女声', gender: '女' },
          { id: 'jam', label: 'Jam·男声', gender: '男' },
          { id: 'kazi', label: '卡兹·男声', gender: '男' },
          { id: 'douji', label: '豆几·男童', gender: '男' },
          { id: 'luodo', label: '洛多·男声', gender: '男' },
        ],
      },
      'cosyvoice2': {
        label: '本地 CosyVoice2（快 / 轻）',
        kind: 'local-tts',
        baseUrl: 'http://127.0.0.1:52000',
        apiKey: '',
        model: '',
        // 2026-11-11 搬到 J 盘（E 盘只剩 63G，腾空间）。整套搬：代码 + .venv + 权重。
        // J 是 USB 机械盘约 39MB/s，冷加载会比以前慢，但权重只读一次就进显存。
        // 拔盘后这个通道会报「代码目录不存在」，别当 bug。
        home: '',
        runtimePython: '',
        serverScript: 'cosy_server.py',
        port: 52000,
        modelDir: '',
        refDir: '',
        refText: '这是我用于克隆音色的参考录音。请注意这里是我的声音，还有我的说话方式。',
        timeoutMs: 300000,
        note: '阿里 CosyVoice2-0.5B 本地部署，零样本克隆。实测 RTF ≈0.65（比实时快），显存约 2.5G，能和其它任务共存。中文音色像，但没有情绪控制。',
        docs: 'https://github.com/FunAudioLLM/CosyVoice',
      },
      'indextts2': {
        label: '本地 IndexTTS2（情绪 / 时长可控）',
        kind: 'local-tts',
        baseUrl: 'http://127.0.0.1:53000',
        apiKey: '',
        model: '',
        home: '',
        runtimePython: '',
        serverScript: 'index_server.py',
        port: 53000,
        // 走 ASCII junction：sentencepiece 的 C++ 层读不了中文路径，
        // 直接把 <本机权重目录>/TTS/IndexTTS2 用 junction 映射到另一个不含空格的短路径
        modelDir: '',
        refDir: '',
        refText: '这是我用于克隆音色的参考录音。请注意这里是我的声音，还有我的说话方式。',
        timeoutMs: 600000,
        note: 'B站 IndexTTS2 本地部署，1.5B 自回归。真本事是情绪控制和时长控制（卡点用），代价是显存约 5-6G，要和出图错开跑。',
        docs: 'https://github.com/index-tts/index-tts',
      },
      // ===== 2026-11-26 新增：云端 T4 上的 VoxCPM2 / IndexTTS2 =====
      // 与 local-tts 同一套 HTTP 协议，但跑在 Kaggle T4、走隧道；profile='auto'
      // 时两台账号谁在线用谁、都在线轮转。云端 VoxCPM2 兼做音色设计与克隆
      // （有 refAudio=克隆，没有=按 emotion 音色设计）。
      'cloud-tts-voxcpm': {
        label: '云端 T4 · VoxCPM2（音色设计/克隆）',
        kind: 'cloud-tts',
        ttsModel: 'voxcpm',
        profile: 'auto',
        apiKey: '',
        baseUrl: '',
        refDir: '',
        refText: '这是我用于克隆音色的参考录音。请注意这里是我的声音，还有我的说话方式。',
        timeoutMs: 600000,
        note: 'OpenBMB VoxCPM2 跑在 Kaggle T4 上（两台轮转）。零样本音色克隆 + 音色设计；云端免本机显存。',
        docs: 'https://github.com/OpenBMB/VoxCPM',
      },
      'cloud-tts-indextts2': {
        label: '云端 T4 · IndexTTS2（情绪/时长可控）',
        kind: 'cloud-tts',
        ttsModel: 'indextts2',
        profile: 'auto',
        apiKey: '',
        baseUrl: '',
        refDir: '',
        refText: '这是我用于克隆音色的参考录音。请注意这里是我的声音，还有我的说话方式。',
        timeoutMs: 600000,
        note: 'B站 IndexTTS2 跑在云端 T4（自动轮转），必须有参考音频。云端首次用要先起 TTS 服务（t4.ps1 -Cmd ttsstart）。',
        docs: 'https://github.com/index-tts/index-tts',
      },
      'gpt-sovits': {
        label: '本地 GPT-SoVITS（音色克隆）',
        kind: 'gpt-sovits',
        baseUrl: 'http://127.0.0.1:9880',
        apiKey: '',
        model: '',
        note: '本地音色克隆：给一段 3-10 秒参考音频就能用那个声音念台词。不要 key、不花钱。要先把 GPT-SoVITS 跑起来。',
        // 2026-11-12：v2Pro 升级到 v5（cuda_graph_accel_v5 分支 + gsv-v5-pretrained）。
        // 旧安装 E:/BSQ/训练/GPT-SoVITS-v2pro-20250604 原样保留，没删。
        home: '',
        runtimePython: '',
        refAudio: '',
        refText: '这是我用于克隆音色的参考录音。请注意这里是我的声音，还有我的说话方式。',
        refLang: 'zh',
        topK: 5,
        topP: 1,
        temperature: 1,
        timeoutMs: 300000,
        docs: 'https://github.com/RVC-Boss/GPT-SoVITS',
      },
      // ── 2026-11-12 新增：两个「用参考音频克隆音色」的本地通道（Ming tiny 因缺 fla-core 已移除）──
      // 都走 same local-tts 协议（/health /voices /tts），服务端脚本各自放在模型目录里。
      'voxcpm': {
        label: '本地 VoxCPM2（音色设计 / 48kHz）',
        kind: 'local-tts',
        baseUrl: 'http://127.0.0.1:55000',
        apiKey: '',
        model: '',
        home: '',
        runtimePython: '',
        serverScript: 'voxcpm_server.py',
        port: 55000,
        modelDir: '',
        refDir: '',
        refText: '这是我用于克隆音色的参考录音。请注意这里是我的声音，还有我的说话方式。',
        timeoutMs: 600000,
        note: '面壁 VoxCPM2（2B）。音质上限最高（48kHz），也能用一句自然语言描述音色。显存要求约 8G，和出图别同时跑。',
        docs: 'https://github.com/OpenBMB/VoxCPM',
      },
      'qwen3tts': {
        label: '本地 Qwen3-TTS（克隆 / 中文强）',
        kind: 'local-tts',
        baseUrl: 'http://127.0.0.1:56000',
        apiKey: '',
        model: '',
        home: '',
        runtimePython: '',
        serverScript: 'qwen3tts_server.py',
        port: 56000,
        modelDir: '',
        refDir: '',
        // 没有参考音频的逐字稿时留空：服务端会走 x_vector_only（只取音色向量），
        // 否则 prompt_text 与音频对不上，模型会一路重复念到上限（实测 23 字出 44 秒）
        refText: '',
        timeoutMs: 600000,
        note: '阿里 Qwen3-TTS 1.7B-Base，24kHz。实测 23 字约 11 秒出 5 秒音频；refText 留空时只取音色、相似度略降。',
        docs: 'https://github.com/QwenLM/Qwen3-TTS',
      },
      edge: {
        label: 'edge-tts（免费）',
        kind: 'edge',
        apiKey: '',
        baseUrl: '',
        model: '',
        defaultVoice: 'zh-CN-YunxiNeural',
        note: '微软 Edge 的免费音色，不联网也能跑，音色偏机械。',
        voices: [
          { id: 'zh-CN-YunxiNeural', label: '云希·少年感', gender: '男' },
          { id: 'zh-CN-YunjianNeural', label: '云健·浑厚', gender: '男' },
          { id: 'zh-CN-YunyangNeural', label: '云扬·播音腔', gender: '男' },
          { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓·温柔', gender: '女' },
          { id: 'zh-CN-XiaoyiNeural', label: '晓伊·活泼', gender: '女' },
        ],
      },
      doubao: {
        label: '豆包 seed-audio',
        kind: 'doubao-speech',
        baseUrl: 'https://openspeech.bytedance.com/api/v3',
        apiKey: '',
        // 豆包语音要「应用 ID + Access Key」两样一起鉴权，缺一样就 401。
        appId: '',
        model: 'seed-audio-1.0',
        // 豆包不是「选音色」，是在 text_prompt 里用文字描述说话人。
        voiceStyle: 'voice-prompt',
        defaultVoice: '旁白',
        docs: 'https://console.volcengine.com/speech/app',
        note: '一句 prompt 同时出台词和音效（默认不要配乐），约 15 秒/镜。要填「应用 ID」+「Access Key」。',
        voices: [
          { id: '旁白', label: '旁白（文字描述）', gender: '' },
        ],
      },
      minimax: {
        label: 'MiniMax 语音',
        kind: 'minimax-tts',
        baseUrl: 'https://api.minimax.chat/v1',
        apiKey: '',
        model: 'speech-02-hd',
        defaultVoice: 'male-qn-qingse',
        docs: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
        note: '音色 ID 是 male-qn-qingse 这类；还需要 GroupId（填在 Base URL 后面的路径里）。',
        voices: [
          { id: 'male-qn-qingse', label: '青涩青年·男', gender: '男' },
          { id: 'male-qn-jingying', label: '精英青年·男', gender: '男' },
          { id: 'male-qn-badao', label: '霸道青年·男', gender: '男' },
          { id: 'male-qn-daxuesheng', label: '青年大学生·男', gender: '男' },
          { id: 'female-shaonv', label: '少女·女', gender: '女' },
          { id: 'female-yujie', label: '御姐·女', gender: '女' },
          { id: 'female-chengshu', label: '成熟女性·女', gender: '女' },
          { id: 'female-tianmei', label: '甜美女性·女', gender: '女' },
          { id: 'presenter_male', label: '男性主持人', gender: '男' },
          { id: 'presenter_female', label: '女性主持人', gender: '女' },
          { id: 'audiobook_male_1', label: '男性有声书 1', gender: '男' },
          { id: 'audiobook_male_2', label: '男性有声书 2', gender: '男' },
          { id: 'audiobook_female_1', label: '女性有声书 1', gender: '女' },
          { id: 'audiobook_female_2', label: '女性有声书 2', gender: '女' },
        ],
      },
      // 本地 MOSS-VoiceGenerator：不联网、不花钱，按一句文字描述造音色。
      // 音色不跨句保持是模型硬限制 —— 要稳定就「生成声音源 + 锁定音色」转克隆通道。
      moss: {
        label: 'MOSS（本地 · 按描述造音色）',
        kind: 'moss-voicegen',
        baseUrl: '',
        apiKey: '',
        model: 'moss_voicegen_q8_0',
        defaultVoice: '',
        docs: 'https://github.com/OpenMOSS/MOSS-TTS',
        note: '跑在本机的 MOSS-VoiceGenerator（audio.cpp）。按一句英文描述造音色，不联网、不花钱。它的音色不跨句保持 —— 要稳定就用它生成声音源后打开「锁定音色」。',
        // 2026-12-05：出厂不再写死路径（原来指向某台机器上的固定目录和 CUDA v13.5，
        // 换台机器、升个 CUDA 版本就全失效）。空 = 去设置 → 文本模型 → MOSS 里填，
        // 或者什么都不填：cudaBin 会按 CUDA_PATH / CUDA_HOME 环境变量自己推；
        // 老配置里已经写着具体路径的照旧生效（配置文件的值覆盖这里的默认值）。
        cliPath: '',
        cliPathCpu: '',
        ggufPath: '',
        cudaBin: '',
        instruct: 'A warm young adult female Mandarin voice, clear and gentle, with a soft bright timbre, natural breath',
        lockVoice: false,
        lockProvider: '',
        useGpu: true,
        threads: 8,
        voices: [],
      },
      openai: {
        label: 'OpenAI TTS',
        kind: 'openai-speech',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '',
        model: 'gpt-4o-mini-tts',
        defaultVoice: 'alloy',
        docs: 'https://platform.openai.com/api-keys',
        note: '需要能连 OpenAI 的网络；中文发音一般。',
        voices: [
          { id: 'alloy', label: 'alloy·中性', gender: '' },
          { id: 'echo', label: 'echo·男声', gender: '男' },
          { id: 'fable', label: 'fable·中性偏英式', gender: '' },
          { id: 'onyx', label: 'onyx·低沉男声', gender: '男' },
          { id: 'nova', label: 'nova·女声', gender: '女' },
          { id: 'shimmer', label: 'shimmer·女声', gender: '女' },
          { id: 'ash', label: 'ash·男声', gender: '男' },
          { id: 'ballad', label: 'ballad·男声（叙事）', gender: '男' },
          { id: 'coral', label: 'coral·女声', gender: '女' },
          { id: 'sage', label: 'sage·女声', gender: '女' },
          { id: 'verse', label: 'verse·男声', gender: '男' },
        ],
      },

      // ===== 2026-11-12 新增四家（用户「全都接入」）=====
      // 四家的语音能力差别很大，这里按「有没有文件式 TTS」分别处理：
      //   xAI   有 OpenAI 兼容的 /v1/audio/speech → 直接复用 openai-speech，能真跑
      //   千帆   语音合成在百度智能云「语音技术」独立产品线，端点和鉴权都不同
      //   腾讯   语音在 TokenHub「语音生成模型」栏目，OpenAI 兼容口
      //   七牛   只有 ASR（语音转写），没有 TTS —— 配上也出不了音，note 里写清楚
      xai: {
        label: 'xAI Grok Voice',
        kind: 'openai-speech',
        baseUrl: 'https://api.x.ai/v1',
        apiKey: '',
        model: 'grok-voice-latest',
        models: ['grok-voice-latest', 'grok-voice-3.0', 'grok-voice-2.0'],
        defaultVoice: 'ara',
        docs: 'https://docs.x.ai/developers/model-capabilities/audio/voice',
        note: '走 OpenAI 兼容的 /v1/audio/speech。同一家的实时语音（Speech-to-Speech）是 WebSocket，工坊不用那条路。',
        voices: [
          { id: 'ara', label: 'ara·女声', gender: '女' },
          { id: 'rex', label: 'rex·男声', gender: '男' },
          { id: 'sal', label: 'sal·中性', gender: '' },
        ],
      },
      qianfan: {
        label: '百度千帆 语音合成',
        kind: 'openai-speech',
        baseUrl: 'https://qianfan.baidubce.com/v2',
        apiKey: '',
        model: 'tts-1',
        defaultVoice: '0',
        docs: 'https://cloud.baidu.com/doc/qianfan/s/qmh4sv5vi',
        note: '千帆 V2 兼容 OpenAI 形状；若这条走不通，语音合成在百度智能云「语音技术」是独立端点和鉴权（要另配 AK/SK）。音色 id 用百度的发音人编号。',
        voices: [
          { id: '0', label: '度小美·女声', gender: '女' },
          { id: '1', label: '度小宇·男声', gender: '男' },
          { id: '3', label: '度逍遥·男声', gender: '男' },
          { id: '4', label: '度丫丫·女童', gender: '女' },
          { id: '5003', label: '度逍遥·情感男声', gender: '男' },
          { id: '5118', label: '度小鹿·女声', gender: '女' },
        ],
      },
      hunyuan: {
        label: '腾讯混元 语音（TokenHub）',
        kind: 'openai-speech',
        baseUrl: 'https://tokenhub-intl.tencentcloudmaas.com/v1',
        apiKey: '',
        model: 'hy-tts-1.0',
        defaultVoice: 'female-1',
        docs: 'https://cloud.tencent.com/document/product/1823/130051',
        note: 'TokenHub 的「语音生成模型」栏目。混元原平台的语音要另配 SecretId/SecretKey 走 TC3 签名，这条走 OpenAI 兼容口。',
        voices: [
          { id: 'female-1', label: '女声 1', gender: '女' },
          { id: 'female-2', label: '女声 2', gender: '女' },
          { id: 'male-1', label: '男声 1', gender: '男' },
          { id: 'male-2', label: '男声 2', gender: '男' },
        ],
      },
      qnaigc: {
        label: '七牛云 AI 大模型广场',
        kind: 'openai-speech',
        baseUrl: 'https://api.qnaigc.com/v1',
        apiKey: '',
        model: 'tts-1',
        defaultVoice: 'alloy',
        docs: 'https://apidocs.qnaigc.com/397274067e0',
        note: '七牛目前只有语音**转写**（Qwen-Audio-ASR），没有语音合成。这条按 OpenAI 兼容 /audio/speech 配着，上游没开就会报 404 —— 要配音请用别家。',
        voices: [
          { id: 'alloy', label: 'alloy·中性', gender: '' },
          { id: 'nova', label: 'nova·女声', gender: '女' },
          { id: 'onyx', label: 'onyx·男声', gender: '男' },
        ],
      },
    },
  },

  /**
   * 剪辑：决定「这一章怎么剪」的那条通道。
   *
   * 和生图/视频/配音同构 —— **先选供应商，再选模型**，active 的概念由这两个字段代替。
   *
   * 只有一种形态：选中的那个**视觉模型**同时干两件事
   *   ① 抽帧看画面（这镜实际拍成什么样、有没有糊/黑/走形）
   *   ② 带着画面结论排剪（哪镜留、压到几秒、删掉）
   * 合成一条的理由：以前「文字模型排剪」和「视觉模型看画面」是两个独立配置，
   * 要跑两次、点两个按钮，还容易只跑一半。它们本来就是一条链路的两个步骤。
   *
   * 只出建议，真正动文件仍然是 film.renderChapter 那一步。
   */
  // 提升画质：本地 RIFE 补帧 + Real-ESRGAN 超分（不联网、不花额度）。
  enhance: {
    // 装在哪（venv / enhance.py / weights 都在这下面）。
    // 留空 = 自动探测 + 设置页「本地服务 → 超分 HQV」里填。
    root: '',
    // 留空 = 用 <root>/venv/Scripts/python.exe
    python: '',
    script: 'enhance.py',
    // 默认超分模型：v3 快，6b 细节多但慢约 3 倍
    model: 'v3',
    // 默认输出画幅
    target: '1080x1920',
    // 补帧倍数：2 = 30fps → 60fps
    multi: 2,
  },
  edit: {
    // 供应商 = 能看图的供应商 id（智谱 / openai / anthropic / gemini / openrouter / opencode-go）
    providerId: '',
    // 这一家的视觉型号
    model: '',
    // 每镜抽几帧拼一张图
    frames: 3,
  },

  /**
   * 语音转录（faster-whisper，CPU）。
   *
   * 用途：把一镜的配音/环境音读成带时间戳的文字，喂给字幕对轨和文本剪辑。
   * 走 CPU 不抢显卡 —— 8G 显存要留给出图和出视频。
   */
  transcribe: {
    // 留空 = 去设置里填 / 自动扫描；<缓存根>/hub/... 这种结构会被认出来。
    modelPath: '',
    // 留空就让 transcribe.js 按候选顺序自己找（工程内 .venv-transcribe → PATH 上的 python）
    pythonPath: '',
    language: 'zh',
  },

  /**
   * 本地服务（ComfyUI / Ollama / GPT-SoVITS / FramePack）的生命周期。
   *
   * 这台机只有 8G 显存，四个服务一起常驻会吃光 —— 默认策略是
   * **打开软件时先把它们全关掉，要用时到设置里点开**。
   * 想反过来（一直开着）的人把这个开关设成 false 就行。
   */
  localServices: {
    stopOnLaunch: true,
    // Edge0-35B 是 CPU 推理：默认用原生 256K 上下文（约 8.8G 私有内存）；
    // 想省内存可以在配置里调小到 65536（约 4.4G）。
    edge0Context: 262144,
  },

  /**
   * 用户为本地服务 / 本地模型填的路径（2026-12-02 新增）。
   *
   * 形状 `{ [serviceId]: { home?: string, [modelKey]?: string } }`，例如
   *   { comfyui: { home: 'D:/ComfyUI' }, framepack: { f1: 'F:/AI模型/FramePack-F1' } }
   *
   * 为什么单独开一块，而不是继续散在各通道里：
   *   同一条路径以前散在 image.providers.comfyui.launchPath、video.providers.comfyui-video.inputDir
   *   等七八个地方，改一处忘一处就会出现「生图找得到、出视频找不到」。现在一处填、处处生效。
   *   各通道里那些老字段保留为**只读兜底**（老配置升级后还能跑），
   *   一旦这里有了值就以这里为准 —— 见 core/local-paths.js 的 resolve()。
   *
   * 空对象 = 全部走自动探测 / 老字段。
   */
  localPaths: {},

  /** 剪辑 */
  ffmpeg: {
    path: '',
  },

  /**
   * 精剪引擎 Concat（独立开源程序，AGPL-3.0）。
   *
   * 它是个**外挂进程**，不是我们的依赖：spawn 一个 `concat --mcp`，
   * 通过它自己的 JSON-RPC 说话。进程边界就是许可证边界 —— 我们的代码
   * 不必跟着 AGPL 走（LICENSING.md：「a program that talks to it over this API is a client」）。
   *
   * 留空 = 自动找（bin/ 下 → 官方安装目录 → PATH）。找不到就降级本地 ffmpeg。
   */
  concat: {
    path: '',
  },

  /**
   * 外部 MCP 服务器（ 参考实现本地画布，或任意说 MCP 的服务）。
   *
   * 只存配置，不搬参考实现的 TS 源码（那是 Bun workspace 的服务端实现，
   * 塞不进 Electron）。连接与调用走 core/mcp/servers.js + core/mcp/client.js。
   * servers[] 里每项形状见 servers.js 的 FIELDS 白名单；token 是敏感字段，
   * 只留在主进程，界面/模型拿到的是脱敏视图。
   */
  mcp: {
    servers: [],
  },

  /**
   * 制作 Agent 的步数与断点续跑设置。
   *
   * 用户 2026-11-15 原话：「上一轮 24 步到顶了。接着往下做，别重头再来；
   * 能一句话说清进度继续说。」所以默认不是 24，也不再等人工喊「接着做」：
   *   - maxSteps 0：**不限步数**（用户 2026-12-05 m16609 要求关掉 200 步上限）。
   *     0 是哨兵，运行时换成 Infinity —— 配置要落 JSON，存不下 Infinity。
   *     设置页填正数仍然能设上限。
   *   - autoContinue：到顶后保留同一份 history 自动接上。
   *   - autoContinueRounds：续跑轮数上限，防止无限循环；默认再接 2 轮。
   * 环境变量 MANJU_AGENT_* 只作为应急覆盖，设置页优先。
   */
  agent: {
    maxSteps: 0,
    // 0 = 不限。用户要求不限制资源：默认不给单轮工具调用数设上限，
    // 想自己设一个预算的人可以在「续跑设置」里填正数。
    maxToolCalls: 0,
    autoContinue: true,
    autoContinueRounds: 2,
    // 2026-12-19 用户要求：子任务默认自动放行（子任务内部遇到待确认的写/生成动作时
    // 由程序自动批准，不再停下等主对话点头）。false = 老规矩（停下交回主对话）。
    subagentAutoApprove: true,
  },

  /**
   * 模型特性缓存的探测结果：`<通道id>|<模型名>` → { verdict, sample, at }。
   * verdict: direct（直接出结果）/ thinking（先写推理）/ unknown（没测出来）
   *
   * 为什么不靠名字猜：实测 DeepSeek-V4.1-Flash 按名字完全不像思考型，
   * 但它在真实任务里照样先输出英文推理。名字不可靠，只有真发一次才知道。
   */
  modelTraits: {},

  /**
   * 各家通道「服务商现在到底还认哪些模型」的实时清单（`类别:通道id` → {ids, at, ok}）。
   *
   * 内置清单是写死在代码里的，服务商下架比发版快。这里存的是最近一次探活的结果，
   * 界面取清单时按「实时 → 内置」取，探不到就当没这回事、继续用内置。
   * 探测只打 /models，不花 token，见 core/model-live.js。
   */
  modelLive: {},

  /**
   * 探活时发现「你选中的模型已经下线、我替你换了」，留一条记录给界面提示。
   * `<类别:通道id>` → { from, to, at }
   */
  modelLiveNotes: {},

  /**
   * 主界面布局（三栏宽度 + 窗口位置大小）。
   *
   * 为什么不放 localStorage：实测用任务管理器强杀 / 崩溃退出时，
   * localStorage 的那次写盘会丢 —— 用户拖好的栏宽下次开机就回默认。
   * config.json 是同步写 + 权限收紧的文件，重启必在。
   *
   * 全是 null 表示「从没存过」，界面按出厂比例走。
   */
  ui: {
    railWidth: null,
    // 三栏改造后右栏是 Agent 对话区，字段名跟着改；cardsWidth 留着兼容老配置。
    chatWidth: null,
    cardsWidth: null,
    // Agent 区收着还是展开着。false = 展开（老配置没有这个字段时也当展开）
    agentCollapsed: false,
    // 本地服务面板移除的卡片；只影响显示，不删路径或改变服务生命周期。
    hiddenLocalServiceCards: [],
    // 小说模式的两条栏宽。跟上面三个一样是 null = 没存过，界面按出厂比例走。
    // 单独立字段是因为短剧和小说共用一份 config：短剧保存时不该把小说的栏宽清掉。
    novelNavWidth: null,
    novelAgentWidth: null,
    window: { x: null, y: null, width: null, height: null, maximized: false },

    /* ---- 外观（设置 → 通用） ----
     * themeMode 三态：light / dark / system。'system' 时跟随操作系统，
     * 而 theme 那个老 localStorage 键只在用户手动点过「深浅色切换」时才写。
     * 两者的关系：themeMode 是「用户想怎样」，data-theme 是「现在是什么」。
     */
    themeMode: 'system',
    // 主题色：只覆盖 --accent / --accent-2 / --accent-soft / --accent-line 四个变量。
    // 空字符串 = 用出厂那套（浅色 #B34A63 / 深色 #D4718C）。
    themeColor: '',
    // 字号倍率：0.9 较小 / 1 默认 / 1.15 较大。整页 rem 级缩放走 html 的 font-size。
    fontScale: 1,
    // 界面圆角（px）：0 直角 / 8 默认 / 16 圆润。写 --radius* 三个变量。
    radius: 8,
    // 界面语言。目前只有 zh-CN 一套文案，选别的只记下来、不真的翻译。
    language: 'zh-CN',
    // 通用开关组
    launchAnimation: true,
    agentNotify: true,
    libraryExpanded: false,
    boardComposite: true,
    edgeAnimation: true,
    // 'theme' 跟随主题色，或一个具体颜色
    edgeHighlight: 'theme',
    // 默认打开方式：'settings' 或具体扩展名策略
    defaultOpen: 'settings',

    /* ---- 双模式（2026-12-01） ----
     * lastMode：上次进的是哪个模式（'drama' / 'novel'）。主页高亮用、也是
     * 主页「继续上次」的判据。空字符串 = 还没进过任何模式。
     * 它跟项目的 project.mode 是两回事：那个决定这本书归谁管，这个只记界面。
     */
    lastMode: '',
    // 小说模式正文的字号（px）与行距（×100）。只作用在编辑器 textarea 上，
    // 不改界面其它地方 —— 写长篇时眼睛最先累，这两个值要能单独调。
    novelFontSize: 15,
    novelLineHeight: 195,
  },

  /**
   * 开发者选项（设置 → 开发者）。
   *
   * 全是「本机调试用」的东西，默认值都取最保守的一档：
   * 不开 DevTools、不填自定义更新源、不装第三方节点。
   */
  dev: {
    // 模拟平台：'actual' 表示按真实平台走，其余值只在开发时骗过平台判断
    platform: 'actual',
    // 自定义更新源（留空 = 用内置）
    updateSource: '',
    // 手动安装插件时的「强制安装」（允许覆盖同版本或降级）
    forceInstall: false,
    /**
     * DSH 的 Web GUI 地址（「打开 DSH」按钮跳这里）。
     *
     * 2026-12-05：以前渲染层两处写死 http://127.0.0.1:52234 —— 那是开发机上
     * 某一次的端口。DSH 每次启动端口都可能变，写死等于按钮时灵时不灵，
     * 而且发布出去的用户根本不会有那个端口。留空 = 用下面的兜底值，
     * 用户在「设置 → 开发者」里填真实地址即可。
     */
    dshWebUrl: '',
  },

  /**
   * 网络（设置 → 网络）。
   *
   * mode: 'none' 直连 / 'system' 跟随系统代理 / 'custom' 用下面那条。
   * proxy 只认 http:// 与 https://（SOCKS 会被拒绝并回一条诊断，见 core/net-policy.js）。
   * noProxy 是额外的直连白名单；本机地址（localhost / 127.x / ::1）永远直连，
   * 不需要写进来。
   *
   * 作用面是**两处**：渲染进程的 session（页面里的图片/视频）+ Node 全局 dispatcher
   * （core/* 里所有 AI 与媒体请求，走 core/net-install.js）。以前只做了 session 那一半，
   * 所以设置页看着生效、实际发请求全是直连 —— 这就是「软件不能走代理」的根因。
   */
  net: {
    mode: 'none',
    proxy: '',
    noProxy: '',
    // 上次「测试」的结果，纯展示用
    lastTest: null,
  },

  /**
   * 个性化（设置 → 个性化）。
   *
   * prompt 是「 参考实现说明」那个大文本框：追加到每次对话的系统提示后面。
   * 20000 字上限由界面拦，这里只存。
   */
  personal: {
    prompt: '',
    // 本地记忆：关掉后 Agent 不再读写 memory，但已存的内容保留
    memoryEnabled: true,
  },

  /**
   * 本地模型服务：生成前自动拉起、生成完自动关。
   * auto=false 时完全按老流程走（要自己先开服务）。
   * 见 core/local-service.js。
   */
  localService: {
    auto: true,
  },

  /** 项目默认值 */
  defaults: {
    aspectRatio: '16:9',
    style: 'cel',
  },
}

// 已下线的云端通道（进程内兜底，防止旧 config.json 复活）
// 2026-11-30：云端 T4 只留 Kaggle（MOSS 出图 / Wan2.2 出视频）；配音的两个云端也一并下线。
const RETIRED_IMAGE_PROVIDERS = ['cloud-t4-auto', 'cloud-t4', 'cloud-t4-pro2']
const RETIRED_VIDEO_PROVIDERS = ['cloud-t4-video-auto', 'cloud-t4-video', 'cloud-t4-video-pro2']
const RETIRED_OLD_TTS_PROVIDERS = ['siliconflow', 'dashscope']
// 已下线、不再出现在「配音通道」里的本地模型（进程内兜底，防止旧 config.json 复活）
const RETIRED_TTS_PROVIDERS = ['ming']

/* ── config 读取缓存（2026-12-19 审计）──────────────────────────────────────
 * loadConfig() 每次调用都同步 readFileSync + JSON.parse + deepMerge(DEFAULT_CONFIG)
 * + fillFreeKeys（还要再读 ~/.dsh/our-free-model/settings.json）。本机 212KB 的配置
 * 实测 2.75ms/次，而全仓有 150 个调用点、不少在按镜/按请求的循环里 —— 主进程被反复
 * 同步阻塞。这里按「config.json 的 mtime+size + 借 Key 文件 mtime+size」缓存解析+合并
 * 的成品，命中时只 structuredClone 一份出去（调用方会就地改配置对象，不能直接给同一份）。
 * 写盘（saveConfig / resetConfig / quarantineBrokenConfig）后主动清缓存。 */
let _cfgCache = { key: '', cfg: null }
function _freeKeyFile() {
  return join(homedir(), '.dsh', 'our-free-model', 'settings.json')
}
function _cfgCacheKey(f) {
  const st = (p) => {
    try { const s = statSync(p); return `${s.mtimeMs}:${s.size}` } catch { return '-' }
  }
  return `${f}|${st(f)}|${st(_freeKeyFile())}`
}

export function loadConfig() {
  ensureDir(dataRoot())
  const f = configFile()
  if (!existsSync(f)) {
    writeFileSync(f, JSON.stringify(DEFAULT_CONFIG, null, 2), 'utf8')
    tighten(f)
    _cfgCache = { key: '', cfg: null }
    return structuredClone(DEFAULT_CONFIG)
  }
  const cacheKey = _cfgCacheKey(f)
  if (_cfgCache.cfg && _cfgCache.key === cacheKey) return structuredClone(_cfgCache.cfg)
  try {
    const raw = JSON.parse(readFileSync(f, 'utf8'))
    // 深合并默认值，避免旧配置缺字段
    const merged = deepMerge(structuredClone(DEFAULT_CONFIG), raw)
    // 2026-11-13：已经撤掉的通道，旧配置里残留的键在这里兜底删掉。
    // 光改 config.json 不够——软件在跑的时候会用内存里的副本把文件写回去。
    // 三组通道一起兜底：image / video / tts
    for (const [group, ids] of [
      ['image', RETIRED_IMAGE_PROVIDERS],
      ['video', RETIRED_VIDEO_PROVIDERS],
      ['tts', RETIRED_OLD_TTS_PROVIDERS],
    ]) {
      const prov = merged?.[group]?.providers
      if (!prov) continue
      for (const id of ids) {
        delete prov[id]
        // active 指向已下线通道时改回第一个可用通道，否则下拉里会选不到东西
        if (merged?.[group]?.active === id) {
          const first = Object.keys(prov)[0]
          if (first) merged[group].active = first
        }
      }
    }
    for (const id of RETIRED_TTS_PROVIDERS) {
      if (merged?.tts?.providers) delete merged.tts.providers[id]
    }
    const finalCfg = fillFreeKeys(migrate(merged))
    _cfgCache = { key: cacheKey, cfg: finalCfg }
    return structuredClone(finalCfg)
  } catch (e) {
    // 2026-12-05 审计：原来这里是空 catch —— config.json 一旦读坏（磁盘出错、
    // 被编辑器存了一半、手改时少了括号），软件会**当成第一次运行**，静默用一份
    // 空白默认配置继续跑。config.json 里是用户的全部 API key，丢了他只会觉得
    // 「软件坏了」，根本不知道数据早就没了。
    // 所以这里必须留痕：往 crash.log 记一笔（跟主进程 writeCrash 同一个文件、
    // 同一种格式），再把原因记在内存里，由主进程 config:paths 带给设置页的「关于」。
    // 注意：不能在这里直接写盘覆盖原文件 —— 坏文件是唯一的现场，覆盖了就没得救了。
    noteConfigLoadError(f, e)
    configLoadFailed = true
    return fillFreeKeys(structuredClone(DEFAULT_CONFIG))
  }
}

/**
 * 本次进程里 config.json 是否读失败过。
 *
 * 只要读失败过，内存里就是一份空白默认配置 —— 这时候任何「读当前 → 改一点 →
 * 整份写回」的调用都会把原文件里所有 API Key 冲掉。patchConfig / resetConfig
 * 会先看这个标记，把坏文件改名留档再写。
 */
let configLoadFailed = false

/** 当前是否处于「配置读坏、内存是空白默认值」的状态（诊断/关于页可用）。 */
export function isConfigLoadFailed() {
  return configLoadFailed
}

/**
 * 最近一次 config.json 读取失败的现场（没失败过就是 null）。
 *
 * 主进程 config:paths 把它带给渲染层，设置页「关于」据此提示一句
 * 「配置文件读取失败，已恢复默认，原文件保留在 <路径>」，而不是让用户对着
 * 突然消失的 API key 猜发生了什么。
 *
 * 写成模块级单例而不是事件：loadConfig() 到处被调（每次 patchConfig 都会），
 * 事件会重复触发；用户只要在「关于」里看到一次就够了。
 */
let lastConfigLoadFailure = null

export function lastConfigLoadError() {
  return lastConfigLoadFailure
}

/** 往数据根的 crash.log 追加一条记录。写不进去也不能抛 —— 读配置失败时再抛就没人接了。 */
function noteConfigLoadError(file, err) {
  const reason = String(err?.message || err || '未知错误').slice(0, 500)
  lastConfigLoadFailure = {
    file,
    reason,
    at: new Date().toISOString(),
  }
  try {
    const log = join(homeRoot(), 'crash.log')
    ensureDir(dirname(log))
    appendFileSync(
      log,
      `\n===== ${lastConfigLoadFailure.at} [config-load-failed] =====\n` +
        `配置文件读取失败，已按默认配置继续启动（**原文件未改动**，${file}）\n` +
        `${reason}\n`,
      'utf8',
    )
  } catch {
    // 磁盘满 / 无权限：连日志都写不进去。那就更不该抛了，只能靠 lastConfigLoadError() 走 IPC 提示。
  }
}

/**
 * 把 Our Free Model 里已经配好的 key 灌进免费通道。
 * 用户的原话：「这几家就不用再单独填 Key 了」。
 * 用户手填过的一律不覆盖 —— 他自己填的优先级更高。
 * 只读 + 内存里补，不写盘（settings.json / .credentials.yaml 都是别人的地盘）。
 */
function fillFreeKeys(cfg) {
  try {
    const providers = cfg?.llm?.providers ?? {}
    const map = { 'opencode-go': 'opencode_go', openrouter: 'open_router' }
    for (const [ours, theirs] of Object.entries(map)) {
      const p = providers[ours]
      if (!p || p.apiKey) continue
      const k = readAggregateKey(theirs)
      if (k) {
        p.apiKey = k
        p.keyFrom = 'Our Free Model'
      }
    }
    // 账号型（Loomy）的 token 在 DSH 凭据库里，不在聚合配置里
    const lp = providers.loomy
    if (lp && !lp.apiKey) {
      const tok = readAccountToken('LOOMY_ACCOUNT')
      if (tok) {
        lp.apiKey = tok
        lp.keyFrom = 'Our Free Model'
      }
    }
  } catch {
    /* 取不到就算了，通道照样能列出来（只是没 key） */
  }
  return cfg
}

/** 从 Our Free Model 的 settings.json 读聚合渠道的 key。 */
export function readAggregateKey(id) {
  try {
    const f = join(homedir(), '.dsh', 'our-free-model', 'settings.json')
    if (!existsSync(f)) return ''
    const j = JSON.parse(readFileSync(f, 'utf8'))
    const agg = j?.aggregate?.providers ?? {}
    const hit = agg[id] ?? agg[id.replace(/-/g, '_')] ?? agg[id.replace(/_/g, '-')]
    return String(hit?.apiKey ?? '')
  } catch {
    return ''
  }
}

/** 从 DSH 凭据库读某个渠道的 access_token（纯 Node，不靠 PyYAML）。 */
export function readAccountToken(prefix) {
  try { return readCredToken(prefix) } catch { return '' }
}

/** 旧版单 llm 对象 → 新版多 provider。 */
function migrate(cfg) {
  // Tela H3 通道从字母组改归本机组：只迁移仍使用旧内置标签的配置，保留用户自定义名称。
  for (const [channel, id, oldLabel, newLabel] of [
    ['image', 'tela-h3-image', 'Tela · H3 图片', DEFAULT_CONFIG.image.providers['tela-h3-image'].label],
    ['video', 'tela-h3-ref2va', 'Tela · H3 视频 · 参考图（Ref2VA）', DEFAULT_CONFIG.video.providers['tela-h3-ref2va'].label],
    ['video', 'tela-h3-fl2va', 'Tela · H3 视频 · 首尾帧（FL2VA）', DEFAULT_CONFIG.video.providers['tela-h3-fl2va'].label],
  ]) {
    const provider = cfg?.[channel]?.providers?.[id]
    if (provider?.label === oldLabel) provider.label = newLabel
  }

  // 删掉已下线的通道：Jian 里已有的旧 key 不会因为 DEFAULT_CONFIG 改了而消失，
  // 得在这里主动清一次，否则界面上会出现「同一家两个条目」。
  // 旧 loomy（kind=openai 那版）已被 loomy-acct（账号池版）取代。
  if (cfg?.llm?.providers) {
    const legacyLoomy = cfg.llm.providers.loomy
    if (legacyLoomy && legacyLoomy.kind === 'openai') {
      delete cfg.llm.providers.loomy
      if (cfg.llm.active === 'loomy') cfg.llm.active = 'loomy-acct'
    }
  }

  const old = cfg.llm
  // 旧结构：{provider, baseUrl, apiKey, model}，没有 providers
  if (old && !old.providers) {
    const id = old.provider && LLM_PROVIDERS[old.provider] ? old.provider : 'custom'
    const fresh = defaultLlm()
    fresh.providers[id] = {
      ...fresh.providers[id],
      baseUrl: old.baseUrl || fresh.providers[id].baseUrl,
      apiKey: old.apiKey || '',
      model: old.model || fresh.providers[id].model,
    }
    fresh.active = id
    fresh.temperature = old.temperature ?? 0.8
    fresh.maxTokens = old.maxTokens ?? 0
    cfg.llm = fresh
  }
  // 缺 provider 时补齐（用户手改过 config.json 的情况）
  if (cfg.llm?.providers) {
    const base = defaultLlm()
    for (const [id, p] of Object.entries(base.providers)) {
      cfg.llm.providers[id] = cfg.llm.providers[id] ? { ...p, ...cfg.llm.providers[id] } : p
    }
    if (!cfg.llm.providers[cfg.llm.active]) cfg.llm.active = 'deepseek'

    // 一次性迁移：把「能关思考」的通道默认关掉。
    // 为什么要迁移而不是只改默认值：老 config 里根本没有 thinkingOff 这个字段，
    // 而展开合并 `{...p, ...旧}` 时旧对象会把默认值盖掉 —— 界面看起来是关的，
    // 实际发出去的请求没带参数，用户会以为开关没生效。
    // 用标记位保证只做一次，之后用户自己关/开都按他自己的来，不再被覆盖。
    if (cfg.llm.thinkingOffMigrated !== true) {
      for (const id of Object.keys(THINKING_OFF_DEFAULT)) {
        if (cfg.llm.providers[id]) cfg.llm.providers[id].thinkingOff = true
      }
      cfg.llm.thinkingOffMigrated = true
    }
  }
  // 旧版顶层字段一律清掉。
  // 否则它们会残留在 cfg.llm 上，被 `{...cfg.llm}` 展开后覆盖 resolveLlm() 的 apiKey，
  // 表现为「设置里明明填了 key，调用却说没填」。
  for (const k of ['provider', 'baseUrl', 'apiKey', 'model']) delete cfg.llm[k]

  // 服务商下架老模型时，用户 config 里存着的 model 会变成死 id，
  // 表现为「key 明明是对的，调用却报 Not found the model」。
  // 这里只收拾我们确知改过名的那些，用户自己填的模型一律不动。
  const STALE_LLM_MODELS = {
    // 月之暗面：moonshot-v1-* 整批下架，换成 kimi-k2.x
    moonshot: /^(moonshot-v1-|kimi-k2-0711)/,
    // 火山方舟：老 doubao-* 系列的接入点在新账号上普遍 404，默认换成 seed-evolving
    ark: /^(doubao-seed-1-6|doubao-1-5|doubao-pro|doubao-lite)/,
    // Raccoon：上游目录换成了 sn-* 那一套（Raccoon Work 客户端同款），deepseek-v3 是老别名
    'raccoon-acct': /^deepseek-v3$/,
    // TRAE：glm-5.2 已下架（上游清单里是 glm-5.1 / glm-5.3），默认换成 deepseek-v4.1-flash
    'trae-acct': /^(glm-5.2|deepseek-v3|kimi-k2)$/,
  }
  // 模型清单本身也要往前滚：用户 config 里存着旧清单（只有 2-5 个选项）时，
  // 新加进 LLM_PROVIDERS 的型号永远显示不出来。这里以代码里的清单为准刷新，
  // 但用户 手填/选过 的 model 一定保留（清单里没有就补进去）。
  const refreshModelList = (block, catalog) => {
    if (!block?.providers || !catalog) return
    for (const [id, def] of Object.entries(catalog)) {
      const cur = block.providers[id]
      if (!cur || !Array.isArray(def.models) || !def.models.length) continue
      const keep = cur.model && !def.models.includes(cur.model) ? [cur.model] : []
      cur.models = [...new Set([...(def.models || []), ...keep])]
      // rpmLimit 是「这家能发多快」的硬事实，代码里改了就要生效，
      // 不能因为用户 config 里没这个字段就永远读不到。
      if (def.rpmLimit) cur.rpmLimit = def.rpmLimit
      // 同理：哪个模型要走 /responses 端点也是硬事实，跟着代码走
      if (def.responsesPattern) cur.responsesPattern = def.responsesPattern
    }
  }
  // Qoder 中国版已从软件里移除（上游只有加密端点，本机没法签名）。
  // 老 config 里还留着这条，加载时清掉，避免界面上冒出个用不了的通道。
  if (cfg.llm?.providers?.['qoder-acct']) {
    delete cfg.llm.providers['qoder-acct']
    if (cfg.llm.active === 'qoder-acct') cfg.llm.active = 'deepseek'
  }
  if (cfg.modelLive?.['llm:qoder-acct']) delete cfg.modelLive['llm:qoder-acct']
  refreshModelList(cfg.llm, LLM_PROVIDERS)

  // 音色清单同理：用户 config 里存着旧清单（zhipu 只有 female/male 两条）时，
  // 代码里新补的音色永远显示不出来。按 id 合并补齐，用户自己加的条目保留。
  const topUpVoices = () => {
    if (!cfg?.tts?.providers) return
    for (const [id, def] of Object.entries(DEFAULT_CONFIG.tts.providers || {})) {
      const cur = cfg.tts.providers[id]
      if (!cur || !Array.isArray(def.voices) || !def.voices.length) continue
      const have = new Set((cur.voices || []).map((v) => v.id))
      const extra = def.voices.filter((v) => !have.has(v.id))
      if (!extra.length) continue
      cur.voices = [...(cur.voices || []), ...extra]
    }
  }
  topUpVoices()

  // 本地模型自动启停：老 config 里没有这个块。deepMerge 会补上默认值，
  // 但用户手写过 { localService: { ... } } 却漏了 auto 时要给个真值。
  if (!cfg.localService || typeof cfg.localService !== 'object') {
    cfg.localService = { auto: true }
  } else if (typeof cfg.localService.auto !== 'boolean') {
    cfg.localService.auto = true
  }

  // FramePack 已换成 F1。老 config 里存着原版的 model / label / note，
  // 深合并时它们会盖掉新默认值 —— 实际跑的是 f1 脚本，界面上却还写着
  // 「FramePack（长镜头）」和 FramePackI2V_HY，看起来像没换成功。
  // 只在 model 还是原版时迁移，用户手改过的（比如自己填了别的模型）不动。
  if (cfg?.video?.providers?.framepack) {
    const fp = cfg.video.providers.framepack
    const def = DEFAULT_CONFIG.video.providers.framepack
    if (/FramePackI2V_HY/.test(String(fp.model || ''))) {
      fp.model = def.model
      fp.label = def.label
      fp.note = def.note
    }
  }

  if (cfg.llm?.providers) {
    for (const [id, re] of Object.entries(STALE_LLM_MODELS)) {
      const cur = cfg.llm.providers[id]
      if (!cur?.model || !re.test(cur.model)) continue
      cfg.llm.providers[id] = { ...LLM_PROVIDERS[id], apiKey: cur.apiKey || '', active: cur.active }
    }
  }
  // 生图 / 视频 / 音频的清单在 models.js 里，这里不引它（避免循环依赖），
  // 由 renderer 启动时合并 builtinModels() 兜住 —— 见 renderModelList()。

  // 生图通道里也有死 id：百炼的 qwen-image / qwen-image-plus 已下线（404 Model not exist），
  // 换成 qwen-image-2.0 + 多模态端点。只动确知下架的那几个 id。
  const STALE_IMAGE_MODELS = [
    { id: 'qwen', re: /^qwen-image(-plus)?$/, fix: { model: 'qwen-image-2.0', kind: 'dashscope-mm' } },
  ]
  if (cfg.image?.providers) {
    for (const s of STALE_IMAGE_MODELS) {
      const cur = cfg.image.providers[s.id]
      if (!cur?.model || !s.re.test(cur.model)) continue
      Object.assign(cur, s.fix)
    }
  }

  // 配音从「单 provider」升级成多通道：老字段 provider/defaultVoice 迁到 providers.edge 上。
  if (cfg.tts) {
    const base = structuredClone(DEFAULT_CONFIG.tts)
    const legacyProvider = cfg.tts.provider
    const legacyVoice = cfg.tts.defaultVoice
    if (!cfg.tts.providers) cfg.tts.providers = base.providers
    for (const [id, p] of Object.entries(base.providers)) {
      cfg.tts.providers[id] = cfg.tts.providers[id] ? { ...p, ...cfg.tts.providers[id] } : p
    }
    if (legacyVoice && cfg.tts.providers.edge) {
      cfg.tts.providers.edge.defaultVoice = cfg.tts.providers.edge.defaultVoice || legacyVoice
    }
    if (!cfg.tts.active) cfg.tts.active = legacyProvider && cfg.tts.providers[legacyProvider] ? legacyProvider : 'siliconflow'
    // 音色映射表已废弃：音色跟着角色卡（每个形态一张卡各带自己的 voiceProfile）。
    // 老配置里残留的 voiceMap 直接摘掉，免得界面或旧代码再去读它。
    delete cfg.tts.voiceMap
    delete cfg.tts.provider
    delete cfg.tts.defaultVoice
  }

  // 已下线的剪辑通道：先加的「本地规则」通道后来去掉了。旧 config 里留着的条目
  // 不会因为 DEFAULT_CONFIG 改了而消失，得在这里主动清 —— 否则界面上还会出现
  // 一个点不出结果、只会报「实现还没接」的死通道。
  // 剪辑通道从「多 provider + active」改成「供应商 + 视觉模型」的结构。
  // 旧 config 里留着 providers / active 字段，不清掉会和新结构混在一起，
  // 表现为界面上看到一堆点不动的死通道。
  // 老的 vision 配置（独立的「画面看片」段）也并进 edit 里了。
  if (cfg.edit) {
    const oldVision = cfg.vision ?? {}
    delete cfg.edit.providers
    delete cfg.edit.active
    // 旧的独立 vision 配置迁到 edit 上（用户之前选过的通道不丢）
    if (!cfg.edit.providerId && oldVision.providerId) cfg.edit.providerId = oldVision.providerId
    if (!cfg.edit.model && oldVision.model) cfg.edit.model = oldVision.model
    if (oldVision.frames) cfg.edit.frames = oldVision.frames
    delete cfg.vision
  }

  // 2026-11-10：MOSS-Image 不再单独占一条生图通道 —— 它就是 ComfyUI 里的一个模型
  // （同一个进程、同一个 8188 端口），列两遍等于两个按钮控一个进程，点哪个都一样。
  // 老 config 里残留的 moss 条目在这里清掉；如果当时正选着它，就换成 comfyui + 这个模型，
  // 免得用户「刚选好的通道突然没了」。
  if (cfg.image?.providers?.moss) {
    const m = cfg.image.providers.moss
    delete cfg.image.providers.moss
    if (cfg.image.active === 'moss') {
      cfg.image.active = 'comfyui'
      if (cfg.image.providers.comfyui && m?.model) cfg.image.providers.comfyui.model = m.model
    }
  }

  cfg.version = 2
  return cfg
}

/** 取当前生效的文本模型配置（已把 provider 元数据摊平）。 */
/**
 * 把某个通道的配置摊平成 chat() 认的形状。
 *
 * @param {object} cfg
 * @param {string} [providerId] 不传就用当前 active 那个
 *
 * 为什么需要指定：探测「这个模型会不会思考」时要测**任意**通道，
 * 只解析 active 会把 Loomy 的模型名发到智谱的地址上（实测报 1211 模型不存在）。
 */
export function resolveLlm(cfg = loadConfig(), providerId = '') {
  // 2026-12-06 审计：cfg 传进来但 llm 字段是 null（配置文件被手工改坏、
  // 或调用方传了残缺对象）时，原来会在 l.active 上抛
  // 「Cannot read properties of null (reading 'active')」，
  // 这行英文会原样出现在界面上。改成给一份空对象，后面全是 ?? 兜底，
  // 最终表现为「没有配置任何模型通道」，用户能看懂。
  const l = cfg?.llm ?? {}
  const id = providerId || l.active
  const p = l.providers?.[id] ?? {}
  return {
    providerId: id,
    label: p.label ?? id,
    baseUrl: p.baseUrl ?? '',
    apiKey: p.apiKey ?? '',
    model: p.model ?? '',
    kind: p.kind ?? 'openai',
    fixedTemperature: p.fixedTemperature,
    rpmLimit: p.rpmLimit ?? 0,
    responsesPattern: p.responsesPattern ?? '',
    // 有些账号型通道的鉴权不是 Bearer（Loomy 的 models/points 用裸 token 头）
    authStyle: p.authStyle ?? '',
    // 账号型通道对应 account-channels.js 里的渠道 id
    accountChannel: p.accountChannel ?? '',
    // 账号型通道不填 key
    keyMode: p.keyMode ?? '',
    needsKey: p.needsKey !== false,
    temperature: l.temperature ?? 0.8,
    maxTokens: l.maxTokens ?? 0,
    // 用户有没有要求「别思考，直接答」（老开关，保留兼容）
    thinkingOff: Boolean(p.thinkingOff),
    // 思考强度：default / none / low / medium / high / max，空串 = 没设过
    reasoningEffort: String(p.reasoningEffort || ''),
    // 上下文窗口（token）。留空就由 context-window.js 按模型名猜，猜不到按 128000。
    // 为什么要能填：聚合网关的模型名是 `group/group` 这种，前缀表一个都对不上，
    // 于是永远按 128000 算 —— 压缩的触发线跟着变成 96000 token，实际上永远压不动。
    // 用户填了真实窗口（比如 32000），触发线就落到 24000，压缩才真的会启动。
    contextWindow: Number(p.contextWindow) || 0,
  }
}

export function saveConfig(cfg) {
  ensureDir(dataRoot())
  const f = configFile()
  // 2026-12-19 审计：fillFreeKeys 的注释写着「只读 + 内存里补，不写盘」，但 loadConfig
  // 每次都注入，patchConfig = saveConfig(deepMerge(loadConfig(), patch)) 会把借来的
  // Key 整份写回 config.json（本机实测 opencode-go 已落盘 keyFrom:"Our Free Model"）。
  // 落盘前把「值仍是借来的那把」的 Key 剥掉；借 Key 文件不在了就保留 key、只摘来源标。
  stripBorrowedKeys(cfg)
  // 原子写：先写同目录临时文件再 rename。
  // 以前直接 writeFileSync 覆盖 config.json —— 写一半断电/被 kill/磁盘满，
  // 文件就变成截断的 JSON，下次启动 readConfig 解析失败，用户会看到
  // 「配置全丢了」。config.json 里有全部 API key，丢了很痛。
  // 同目录 rename 在同一卷上是原子的，NTFS 也成立。
  //
  // 2026-12-06 审计：原子写只挡得住「写到一半断电」，挡不住「写进去的内容本身是错的」
  // —— 比如某个改动逻辑有 bug，把 channels 整块写成空的，照样是一次干净的原子写，
  // 旧配置就彻底没了。这里补一份 .bak（上一次的完整配置），和 writeTextAtomic
  // 的做法一致：每次保存前把当前文件复制成 config.json.bak。
  // 只留一份、不累积：配置本来就不大，一份足够回滚；多了反而没人清理。
  if (existsSync(f)) {
    try {
      copyFileSync(f, `${f}.bak`)
      tighten(`${f}.bak`)
    } catch { /* 备份失败不挡正事 */ }
  }
  const tmp = `${f}.tmp-${process.pid}-${Date.now().toString(36)}`
  try {
    writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8')
    tighten(tmp)
    renameSync(tmp, f)
  } catch (e) {
    try { unlinkSync(tmp) } catch { /* 临时文件可能根本没建出来 */ }
    throw e
  }
  tighten(f)
  _cfgCache = { key: '', cfg: null }
  return cfg
}

/**
 * 落盘前剥掉从 Our Free Model 借来的 Key（2026-12-19 审计）。
 *  · 借 Key 文件里当前那把 == provider.apiKey → 连 apiKey 和 keyFrom 一起删（下次读配置时还会在内存里补上）；
 *  · 值不一样（用户后来自己换了 Key）或借 Key 文件不存在 → 只摘掉 keyFrom 标记，Key 保留。
 */
function stripBorrowedKeys(cfg) {
  try {
    const providers = cfg?.llm?.providers ?? {}
    const map = { 'opencode-go': 'opencode_go', openrouter: 'open_router' }
    for (const [ours, theirs] of Object.entries(map)) {
      const p = providers[ours]
      if (!p || p.keyFrom !== 'Our Free Model') continue
      const borrowed = readAggregateKey(theirs)
      if (borrowed && String(p.apiKey || '') === borrowed) {
        delete p.apiKey
        delete p.keyFrom
      } else {
        delete p.keyFrom
      }
    }
  } catch { /* 剥不掉也不能挡保存 */ }
}

/** 恢复默认配置：整个 config.json 重置成出厂值（API key 一起清掉）。 */
export function resetConfig() {
  // 2026-12-06 审计：这个按钮会清掉所有通道的 API Key，原来**连备份都不做**，
  // 点下去就再也找不回来（用户往往几天后才发现要重填十几个 key）。
  // 现在先把当前文件复制一份 config.json.before-reset-<时间>，再重置。
  try {
    const f = configFile()
    if (existsSync(f)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      copyFileSync(f, `${f}.before-reset-${stamp}`)
    }
  } catch (e) {
    // 备份失败就别重置 —— 宁可报错，也不能把 key 清掉还不留后路
    throw new Error(`重置前备份配置失败，已中止（没有清掉任何东西）：${e?.message || e}`)
  }
  // DEFAULT_CONFIG 里 defaultLlm() 每次调用都新建，deepClone 一次确保各家 provider 是新对象
  const fresh = structuredClone(DEFAULT_CONFIG)
  saveConfig(fresh)
  configLoadFailed = false
  return fresh
}

/**
 * 只合并传入的差异，不覆盖其他字段。
 *
 * 2026-12-06 审计：这里原来直接 `loadConfig()` 再整份写回。而 loadConfig() 在
 * 读坏时会**静默返回一份空白默认配置** —— 于是用户在设置页随便点个开关（改模型、
 * 换个风格），就把原文件里所有 API Key 一起冲掉了。config.json 读坏本身不致命
 * （原文件还在），但「点一下开关就把它覆盖掉」会真正丢数据。
 *
 * 所以：如果这次进程里读配置失败过，先把坏文件改名留档，再允许写新的。
 */
export function patchConfig(patch) {
  if (configLoadFailed) quarantineBrokenConfig()
  const cur = loadConfig()
  return saveConfig(deepMerge(cur, patch))
}

/**
 * 把读不动的 config.json 改名留档，然后清掉失败标记。
 *
 * 改名而不是复制：留着原名的坏文件，下一次写又会被它污染（saveConfig 是整份覆盖，
 * 但它前面可能还有别的读路径）。改名成 .bad-<时间> 之后，用户/支持人员一眼能看到
 * 「哦，原来那份在这里」，而且不会再有代码去读它。
 */
function quarantineBrokenConfig() {
  try {
    const f = configFile()
    if (existsSync(f)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const bad = `${f}.bad-${stamp}`
      renameSync(f, bad)
      lastConfigLoadFailure = { ...(lastConfigLoadFailure || {}), quarantinedTo: bad }
      try {
        appendFileSync(join(homeRoot(), 'crash.log'),
          `\n===== ${new Date().toISOString()} [config-quarantined] =====\n` +
          `配置文件读取失败，原文件已改名保留：${bad}\n` +
          `（接下来会按默认配置重新生成一份；原来填的 API Key 在那份 .bad 文件里）\n`)
      } catch { /* 日志写不进去也不能挡写配置 */ }
    }
  } catch { /* 改名失败就让 saveConfig 自己报错，别在这里抛 */ }
  configLoadFailed = false
  _cfgCache = { key: '', cfg: null }
}

/**
 * 深合并。patch 里的每个键都要经过安全过滤。
 *
 * 为什么要过滤（2026-12-05 审计）：mergeConfig(patch) 的入参一路来自
 *   config:patch IPC ← 渲染层（以及 manju:// 协议）
 * 而 deepMerge 原来用 `out[k] = ...` 无脑写。渲染层只要发一个
 *   { "__proto__": { "polluted": 1 } }
 * 就会改到 Object.prototype 上 —— 全进程所有对象凭空多一个属性。
 * 再往下一步：`constructor.prototype` 同样能改到原型链，
 * 而 local-services.js 的 spawn(cmd, { shell: true }) 会读配置里的命令串，
 * 于是「渲染层污染原型 → 篡改 spawn 入参 → 任意命令执行」这条链是通的。
 *
 * 所以这里硬拒绝三个键。它们在任何一份正常配置里都不该出现。
 */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch === undefined ? base : patch
  const out = Array.isArray(base) ? [...base] : { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(k)) continue
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])
      ? deepMerge(out[k], v)
      : v
  }
  return out
}

// ---------------------------------------------------------------- 项目

export function newProjectId(title) {
  const slug = String(title || 'untitled')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'project'
  return `${slug}-${Date.now().toString(36)}`
}

/**
 * 项目 id 的白名单校验。
 *
 * 为什么必须有：projectPath() 是 `join(projectsRoot(), id)`，而 join 会解析 `..`。
 * 实测 `projectPath('../../etc')` 会跳出书库、指到软件目录旁边的 etc/；
 * deleteProject 对这个目录直接 rmSync，一次误传（或渲染层被注入）就能删掉书库外的东西。
 *
 * 现有 id 都是 `标题slug-时间戳36进制` 或 `_eval_006` 这种，只用到
 * 汉字 / 字母 / 数字 / `_` `.` `-`。这里就按这个集合放行，别的全拒。
 */
const ID_RE = /^[\w\u4e00-\u9fa5.-]+$/

export function assertProjectId(id) {
  const s = String(id ?? '')
  if (!s) throw new Error('项目 id 是空的')
  if (s === '.' || s === '..' || s.includes('/') || s.includes('\\') || s.includes('\0')) {
    throw new Error(`项目 id 不合法（含路径分隔符）：${JSON.stringify(s)}`)
  }
  if (!ID_RE.test(s)) {
    throw new Error(`项目 id 不合法（只允许汉字/字母/数字/下划线/点/连字符）：${JSON.stringify(s)}`)
  }
  return s
}

/**
 * 项目目录的绝对路径。
 *
 * 默认是 projectsRoot()/<id>；用户给这个项目选过文件夹时，用的是那个文件夹**本身**
 * （不是它下面的 <id>）—— 用户的心智是「这个项目的资产就放在我选的这个文件夹里」，
 * 再多套一层 <id> 会让他在资源管理器里看到一层莫名其妙的目录名。
 *
 * 自定义根失效（盘拔了/目录被删）时回落默认根：宁可暂时打不开资产，
 * 也不能让项目在列表里整条消失。
 *
 * 2026-12-05：加了 id 校验。没有自定义根时 id 直接拼进路径，`../` 能逃出书库。
 */
export function projectPath(id) {
  const safe = assertProjectId(id)
  const custom = getProjectRoot(safe)
  if (custom && projectRootAlive(safe)) return custom
  const p = join(projectsRoot(), safe)
  // 双保险：即使 id 过了正则，也确认最终路径没跑出书库（防 Windows 的 8.3 短名等边角）
  const rootAbs = pathResolve(projectsRoot())
  const pAbs = pathResolve(p)
  if (pAbs !== rootAbs && !pAbs.startsWith(rootAbs + sepLocal)) {
    throw new Error(`项目路径越界：${p} 不在书库 ${rootAbs} 内`)
  }
  return p
}

export function projectFile(id) {
  return join(projectPath(id), 'project.json')
}

/** 项目里用到的子目录。卡牌流：图片/视频/音频/字幕各一份，历史版本进 versions/。 */
const PROJECT_SUBDIRS = ['images', 'videos', 'audios', 'subtitles', 'versions', 'refs']

/**
 * 软件自己会在这个项目文件夹里造出来的东西。
 *
 * 2026-12-06：给「删项目」加一道护栏用。用户可以把这个项目放在任何文件夹
 * （设置里能选），如果那个文件夹本来装着他的照片、文档，删项目时一句
 * rmSync(dir, {recursive:true}) 会把整个文件夹清空 —— 那是不可逆的。
 * 所以删之前先看：除了软件自己造的这些，还有没有别的东西。
 */
const PROJECT_OWN_ENTRIES = new Set([
  'project.json',
  'project.json.bak',
  'config.json',
  'images',
  'videos',
  'audios',
  'subtitles',
  'versions',
  'refs',
  'cards',
  'characters',
  'manuscript',
  'outline',
  'voices',
  'chat',
  'exports',
  'logs',
  'tmp',
  'thumbs',
])

/**
 * 小说模式自己的目录名（本书详情/大纲/卷纲/章纲/角色/线索/资料库/其他/第N卷…）。
 *
 * 2026-12-06 审计补：上面 PROJECT_OWN_ENTRIES 是照着**短剧**布局写的，漏了小说那套。
 * 后果不是「删不干净」，而是**反过来**——一本小说项目删不掉：foreignEntries 把
 * 本书详情、大纲、第1卷… 全当成「用户自己的文件」，于是走「只删软件自己那几块、
 * 文件夹保留」的分支，用户的废书永远留在书库里，而且每条删除都会打一行
 * 「里面还有 8 项不是软件造的」的 warning。
 *
 * 只在删项目这一处用得到，所以按需算，不放进模块顶层的常量里（novel-fs 与
 * store 互相 import，顶层求值会撞未初始化绑定；函数体里访问才安全）。
 */
function novelOwnEntries() {
  const L = novelFs.LAYOUT
  const out = [
    L.detail,
    L.outline,
    L.characters,
    L.threads,
    L.library,
    L.other,
    L.detailFile,
  ]
  for (const n of Object.values(L.settings || {})) out.push(n)
  return out
}

/** 这个文件夹里有没有「不是软件造的」东西（有就不许整目录删）。 */
function foreignEntries(dir) {
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  let novelNames = null
  return names.filter((n) => {
    if (PROJECT_OWN_ENTRIES.has(n)) return false
    // 小说布局：本书详情 / 大纲 / 角色 / 线索 / 资料库 / 其他 / 世界观… / 第N卷
    if (!novelNames) novelNames = new Set(novelOwnEntries())
    if (novelNames.has(n)) return false
    if (/^第\d+卷$/.test(n)) return false
    // 软件自己的临时/备份文件：project.json.tmp-xxx / *.bak / .DS_Store 之类
    if (n.startsWith('project.json.')) return false
    if (n.startsWith('.')) return false
    return true
  })
}


/**
 * 小说模式用不到上面那六个目录。
 *
 * 一本小说里没有图片、没有视频、没有音频、没有字幕、没有版本快照 —— 建出来只是
 * 让用户在资源管理器里看到六个空文件夹，然后怀疑自己是不是点错了模式。
 * 小说的目录由 core/novel-fs.js 的 ensureLayout 建：本书详情.md、大纲/、卷纲/、
 * 章节/、章节/章纲/、人物/主要角色/、人物/次要角色/、其他/世界观/……
 *
 * 顺手把 本书详情.md 先写出来（只有书名）：新建一本书之后，用户在资源管理器里
 * 双击进去就该看到一本书该有的东西，而不是九个空文件夹 + 一个 project.json。
 */
function ensureNovelLayout(projectId, title) {
  // 动态 import 会变成异步，而 createProject 是同步的。这里的环形依赖是安全的：
  // novel-fs 只在函数体里用 store 的 projectPath，而函数声明在模块实例化阶段
  // 就已经初始化，不会踩到「用了还没求值的绑定」那个坑。
  novelFs.ensureLayout(projectId)
  if (title) {
    try {
      novelFs.writeDetail(projectId, { title })
    } catch (e) {
      // 写不出来不该让建书失败 —— 目录建好了，用户点开就能自己补
      console.error('[store] 写 本书详情.md 失败', e?.message || e)
    }
  }
}

/**
 * @param {object} opts
 * @param {string} [opts.root] 用户给这个项目自选的文件夹（绝对路径）。
 *   给了就把整个项目（project.json + 各资产子目录）落在那里，不再套 projectsRoot()。
 *   小说模式同样支持 —— 「我的书就放在我自己的写作目录里」，这跟短剧模式是一个心智。
 */
export function createProject({ title, author = '', duration = 120, aspectRatio = '16:9', style = 'cel', idea = '', chapters = [], novel = null, root = '', mode = DEFAULT_MODE }) {
  const id = newProjectId(title)

  // 先定根，再算路径 —— projectPath(id) 依赖索引，索引必须在这之前写好。
  if (root) {
    const abs = String(root)
    /**
     * 根被指到「书库本身」或它的上级时，绝对不接。
     *
     * 2026-12-02 出过一次真事故：测试脚本把 projects 根传进来当 root，
     * projectPath(id) 于是返回 projects 根本身，接着删那本「书」就把整个 projects 目录删空了。
     * 一个人自己也可能这么干（选了个大文件夹当工作目录），所以他删一本书的时候
     * 一并删掉别的书，还不会觉得是自己的错。
     */
    const rootAbs = pathResolve(abs)
    const sharedR = pathResolve(projectsRoot())
    if (rootAbs === sharedR || sharedR.startsWith(rootAbs + sepLocal)) {
      throw new Error(`不能把书放在书库根目录上或它的上级：${abs}\n在它下面新建一个空文件夹选进来，否则删这本书会连带删掉别的书。`)
    }
    if (dirname(rootAbs) === rootAbs) {
      throw new Error(`不能把书直接放在盘符根目录上：${abs}\n在一个你能认出来的文件夹里再建一层。`)
    }
    // 用户可能选了一个已经有项目的文件夹。直接写进去会把别人的 project.json 覆盖掉，
    // 那是不可逆的数据损失，所以宁可让他换一个文件夹。
    if (existsSync(join(abs, 'project.json'))) {
      throw new Error(`这个文件夹里已经有一个项目了（project.json 已存在）：${abs}\n换个空文件夹，或者先把它挪走。`)
    }
    ensureDir(abs)
    setProjectRoot(id, abs)
  }

  const dir = ensureDir(projectPath(id))
  const theMode = normalizeMode(mode)
  if (theMode !== 'novel') {
    for (const sub of PROJECT_SUBDIRS) ensureDir(join(dir, sub))
  }
  // 小说项目只建小说那套目录，不建图片/视频那些空壳。
  // 这一步挪到 writeProject 之后（见下面），因为章节目录名取自 chapters 卡
  // （「第1卷/C01 第 1 章」），而 novel-fs 的建目录循环读的是磁盘上的 project.json。
  const width = aspectRatio === '9:16' ? 768 : 1344
  const height = aspectRatio === '9:16' ? 1344 : 768
  const project = {
    /** 数据结构版本。3 = 卡牌流（六类卡 + 版本历史）。 */
    schema: 3,
    id,
    title: String(title || '未命名'),
    /** 作者名（小说模式用）。空串 = 未署名，界面上照实显示「未署名」，不拿书名凑。 */
    author: String(author || '').trim(),
    /**
     * 这个项目属于哪个模式：'drama'（短剧）| 'novel'（小说）。
     *
     * 2026-12-01 双模式改造时加的。老项目没有这个字段，一律当 'drama'
     * （见 core/modes.js 的 modeOfProject）。它决定：
     *   · 界面上显示哪一排 tab
     *   · Agent 用哪套人设（prompts/agent.md vs prompts/novel-agent.md）
     *   · 能读到哪个 skill 目录（skills/ vs skills-novel/）
     * 所以它必须在创建时就定下来，中途改会让两套数据混在一起。
     */
    mode: normalizeMode(mode),
    /**
     * 这个项目自己的根目录（绝对路径）。空串 = 用默认的 userdata/projects/<id>。
     *
     * 索引文件（project-roots.json）才是权威 —— 这里再记一份是为了：
     * 整个项目文件夹被拷到别的机器/别的位置时，还能自证「我原来是一个独立项目」，
     * 重新登记时对得上；也方便用户自己打开 project.json 看它在哪。
     */
    root: String(root || ''),
    duration: Number(duration) || 120,
    aspectRatio,
    width,
    height,
    style,
    stage: 'idea',
    /** 用户的一句话想法 */
    idea: String(idea || ''),
    /** 导入小说时记一笔：原文文件名 / 字数 / 编码 */
    novel: novel || null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    /** 角色：名字、描述、音色 */
    characters: [],
    /** 章节卡：一章一集，带概要和建议时长 */
    chapters: Array.isArray(chapters) ? chapters : [],
    /** 大纲卡：当前数据 + 历史版本 */
    /**
     * 镜头（每镜挂五张卡）：
     *   剧本卡  → 扁平字段 name/shotSize/cameraMove/visualZh/visualEn/videoPromptZh/subtitle
     *   台词卡  → lines[]
     *   图片卡  → image{versions,current}
     *   视频卡  → video{versions,current}
     *   音频卡  → audio{versions,current}
     */
    shots: [],
    /** 对话历史 */
    chat: [],
  }
  writeProject(id, project)
  // 目录放在 project.json 之后建：novel-fs 的建章循环要读 project.json 里的
  // chapters 才能知道有哪几章、叫什么名、在第几卷。先建目录就会读到空 chapters，
  // 结果只长出「第1卷/卷纲」，章节文件夹要等第一次写字才出现。
  if (theMode === 'novel') {
    ensureNovelLayout(id, String(title || '').trim())
  }
  return project
}

export function readProject(id) {
  const f = projectFile(id)
  if (!existsSync(f)) throw new Error(`项目不存在：${id}`)
  const stamp = (p) => {
    // 索引是权威：搬过文件夹之后 project.json 里那份 root 可能还是旧的。
    // 没登记过就保持原样（老项目 → 空串，界面显示「默认位置」）。
    const idx = getProjectRoot(id)
    if (idx) p.root = idx
    else if (typeof p.root !== 'string') p.root = ''
    // 双模式改造（2026-12-01）之前建的项目没有 mode 字段。这里只在内存里补成
    // 'drama'，**不写回文件** —— 读一次就改一次磁盘文件太吵；下次真正保存时
    // writeProject 会自然把它落盘。
    p.mode = normalizeMode(p.mode)
    p.editRoute = normalizeEditRoute(p.editRoute)
    for (const ch of p.chapters || []) ch.editRoute = normalizeEditRoute(ch.editRoute ?? p.editRoute)
    return p
  }
  try {
    // 老项目缺卡牌字段时补空，别让界面崩。
    return stamp(healMediaPaths(normalizeProject(JSON.parse(readFileSync(f, 'utf8'))), id))
  } catch (e) {
    // 文件被写坏（半截、非法 JSON）时，用上一次的 .bak 救回来。
    const bak = f + '.bak'
    if (!existsSync(bak)) {
      // 2026-12-06 审计（R45）：没有 .bak 时，原来是把 JSON.parse 的英文原文
      // （`Unterminated string in JSON at position 23`）直接甩到界面上 ——
      // 用户完全看不懂，也不知道文件在哪、还能不能救。
      // 这里改成：先把坏文件另存一份（免得下次保存直接覆盖掉唯一证据），
      // 再给一句人话 + 文件路径。
      let kept = ''
      try {
        // 固定名字，不按时间戳 —— 界面每次刷新都可能重读一次，按时间戳会刷出一堆。
        const bad = `${f}.bad`
        copyFileSync(f, bad)
        kept = `\n坏掉的那份已经另存为：${bad}`
      } catch { /* 另存不了就算了，不能因此挡住报错 */ }
      const err = new Error(
        `这个项目的记录文件坏了，软件读不出来。\n文件：${f}${kept}\n` +
        `可以试试：把同目录下的 project.json.bak 改名成 project.json（那是上一次保存的版本），或者从备份里恢复这个项目。`
      )
      err.code = 'PROJECT_JSON_BROKEN'
      err.cause = e
      throw err
    }
    try {
      const p = normalizeProject(JSON.parse(readFileSync(bak, 'utf8')))
      // 2026-12-06：救回来之前先把坏掉的原文件留一份。
      // 原来这里直接 writeFileSync 盖掉 —— 用户手改过、只差一个逗号的 project.json
      // 会因为他只是想看一眼项目就永久消失，之后想人工比对都没得比。
      try {
        const stampBad = new Date().toISOString().replace(/[:.]/g, '-')
        copyFileSync(f, `${f}.bad-${stampBad}`)
      } catch (e2) {
        console.warn('[readProject] 坏文件没能另存（不影响救回）', e2?.message || e2)
      }
      writeTextAtomic(f, JSON.stringify(p, null, 2))
      return stamp(healMediaPaths(p, id))
    } catch {
      throw e
    }
  }
}

// ------------------------------------------------------------------ 媒体路径自愈

/**
 * 列出一个目录下的文件，**并下潜一层子目录**。
 *
 * 为什么要往下一层看（2026-11-27 起）：镜头资产按章节分目录（images/C01/…）、
 * 角色资产按角色分目录（characters/CH03/…）。只读一级目录的话，
 * 「按同名接回」和「同卡最新版兜底」会集体失效 —— 界面上一堆裂图，
 * 而磁盘上的文件明明都在。
 *
 * 只下潜一层，绝不递归：章节目录和角色目录都是扁平的；再往下就是
 * versions/ 那种必须按卡精确寻址的结构，乱扫会把别人的文件认成自己的
 * （见 findArchivedMedia 里那段「不能全库扫」的注释）。
 *
 * @returns {Array<{dir: string, name: string}>} 绝对目录 + 文件名
 */
function listFilesDeep(dir, cache) {
  const out = []
  const readDir = (d) => {
    if (cache) {
      const hit = cache.get(d)
      if (hit) return hit
    }
    let entries = []
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { entries = [] }
    if (cache) cache.set(d, entries)
    return entries
  }
  const entries = readDir(dir)
  for (const e of entries) {
    if (e.isFile()) { out.push({ dir, name: e.name }); continue }
    if (!e.isDirectory()) continue
    const inner = readDir(join(dir, e.name))
    for (const f of inner) if (f.isFile()) out.push({ dir: join(dir, e.name), name: f.name })
  }
  return out
}

/**
 * 一张卡在磁盘上「可能在哪」的候选目录。
 *
 * @param {string} root 项目根
 * @param {string} norm 记录里的相对路径（正斜杠）
 * @returns {Array<{dir: string, deep: boolean}>} deep = 这个目录下还有一层子目录
 */
function mediaDirsOf(root, norm) {
  const out = []
  const push = (dir, deep) => {
    if (!dir) return
    if (out.some((x) => x.dir === dir)) return
    out.push({ dir, deep: Boolean(deep) })
  }
  // 介质大类目录：这些下面有章节 / 角色子目录，要下潜
  for (const sub of ['characters', 'images', 'videos', 'audios', 'subtitles', 'refs']) {
    push(join(root, sub), true)
  }
  // 配音的声音源再深一层：audios/voices/<角色>/
  push(join(root, 'audios', 'voices'), true)
  // 这张卡自己的版本目录：从记录路径里反推 versions/<A>/<B>，精确寻址不下潜
  const segs = norm.split('/')
  const vi = segs.lastIndexOf('versions')
  if (vi >= 0 && segs.length > vi + 2) {
    push(join(root, ...segs.slice(0, vi + 3)), false)
    push(join(root, ...segs.slice(0, vi + 2)), false)
  }
  return out
}

/**
 * 记录里的文件不见了，能不能按文件名在磁盘上认出它对应哪张？
 *
 * 为什么需要（2026-11-12 破图根因）：
 *   出图的落盘顺序是「写新文件 → archiveOldVersions() 把旧版 rename 进 versions/
 *   并改 v.file → 最后 writeProject()」。中间断了就是**磁盘动过、JSON 没跟上**，
 *   记录从此指向一个不存在的路径，界面就裂图。
 *   读的时候按文件名找回来，比"让用户重画"划算得多 —— 图往往还在盘上，只是换了位置。
 *
 * 只认**同名**（basename 相同）的文件：它在 versions/<stem>/<type>/ 下就说明
 * 是同一张被归档搬走的，接回去是确定的事实，不是猜测。
 *
 * 带 -2 / -3 后缀的变体也算候选（writeNoClobber 撞名时加的），
 * 但要排在精确同名之后：精确同名才是那一版本身。
 *
 * @returns {string} 接回后的相对路径；找不到就返回空串（调用方保持原样）
 */
function findArchivedMedia(id, relFile, cache) {
  if (!relFile) return ''
  const root = projectPath(id)
  const norm = String(relFile).split(sepLocal).join('/')
  const base = norm.split('/').pop()
  if (!base) return ''
  const ext = extname(base)
  const stem = ext ? base.slice(0, -ext.length) : base

  // 候选目录**只找这张卡自己的**。
  //
  // 为什么不能全库扫（2026-11-12 实测踩到）：归档目标名是 `v<n>.<ext>`，
  // 每个角色的每个目录里都有 `v2.png`。放开扫 versions/ 下面所有目录，
  // CH01 的 v2 会被接成 versions/CH07-showcase/character/v2.png ——
  // 那是**别人的脸**。宁可显示"图不见了"，也不能张冠李戴。
  //
  // 归属判定：文件名本身带完整 stem（CH78-full-v3.png）就直接认；
  // 不带 stem 的（老数据的 v3.png）只能认它所在目录的**父目录名**是这张卡
  // （versions/CH78-full/character/ 里的 v3.png 属于 CH78-full）。
  // 2026-11-27：介质目录要下潜一层，否则按章/按角色分了子目录之后全接不回来。
  // 只下潜一层且只限介质目录 —— versions/ 仍然精确寻址，避免上面那个张冠李戴。
  const dirs = mediaDirsOf(root, norm)
  // 名字里就带 stem 的记录，还能从 stem 反推出目录（characters/CH78-full-v3.png）
  const ownerStem = stem.replace(/-v\d+(-\d+)?$/, '')
  if (ownerStem && ownerStem !== stem) {
    dirs.push({ dir: join(root, 'versions', ownerStem, 'character'), deep: false })
    dirs.push({ dir: join(root, 'versions', ownerStem, 'image'), deep: false })
  }

  const exact = []
  const loose = []
  for (const { dir, deep } of dirs) {
    const files = deep
      ? listFilesDeep(dir, cache)
      : (() => {
          if (cache) {
            const hit = cache.get(dir)
            if (hit) return hit.map((n) => ({ dir, name: n }))
          }
          let names = []
          try { names = readdirSync(dir) } catch { return [] }
          if (cache) cache.set(dir, names)
          return names.map((n) => ({ dir, name: n }))
        })()
    for (const f of files) {
      const n = f.name
      if (ext && !n.endsWith(ext)) continue
      if (n === base) { exact.push(join(f.dir, n)); continue }
      // 带 -2 / ~2 后缀的撞名变体：去掉后缀后必须和原文件名**完全一致**
      const nExt = extname(n)
      const nStem = nExt ? n.slice(0, -nExt.length) : n
      if (/^(.+?)(-\d+|~\d+)$/.test(nStem) && nStem.replace(/^(.+?)(-\d+|~\d+)$/, '$1') === stem) {
        loose.push(join(f.dir, n))
      }
    }
  }
  const pick = exact[0] || loose[0]
  if (!pick) return ''
  return toRel(root, pick)
}

/**
 * 同一张卡（同 stem 前缀）在磁盘上的**最新**可用文件。
 *
 * 只在「当前版悬空」时兜底用：记录说 v3，磁盘上只有 v4，那说明当初存的是 v4
 * 但记录没跟上。按版本号比大小取最新的，比按目录顺序取靠谱。
 *
 * stem 的推导：`CH78-full-v3.png` → 前缀 `CH78-full-v`（砍掉版本号和后缀）。
 * 不这么砍的话，"邻近版本"永远匹配不到 —— v3 和 v4 的公共前缀只到 `CH78-full-v`。
 */
function findSiblingMedia(id, relFile, cache) {
  const root = projectPath(id)
  const base = String(relFile).split(sepLocal).join('/').split('/').pop()
  if (!base) return ''
  const ext = extname(base)
  const stem = ext ? base.slice(0, -ext.length) : base
  // 砍掉尾部的版本号（-v12 / -v12-2），留下这张卡的身份前缀
  const prefix = stem.replace(/-v\d+(-\d+)?$/, '-v')
  if (prefix === stem) return '' // 名字里没有版本号，不猜

  // prefix 里已经带了完整的卡名（CH78-full-v），跨角色误配不可能发生；
  // 这里只扫"可能有它"的目录，别把整个 versions/ 拖一遍（那是一次几千次 readdir）。
  //
  // 2026-11-27：介质目录下潜一层 —— 图/视频/配音现在落在 images/C01/、
  // characters/CH03/ 里，只读一级目录就永远兜底不到。
  const ownerStem = prefix.replace(/-v$/, '')   // CH78-full
  const dirs = mediaDirsOf(root, String(relFile).split(sepLocal).join('/'))
  for (const sub of ['character', 'image', 'video', 'audio']) {
    dirs.push({ dir: join(root, 'versions', ownerStem, sub), deep: false })
  }

  let best = ''
  let bestNo = -1
  for (const { dir, deep } of dirs) {
    const files = deep
      ? listFilesDeep(dir, cache)
      : (() => {
          if (cache) {
            const hit = cache.get(dir)
            if (hit) return hit.map((n) => ({ dir, name: n }))
          }
          let names = []
          try { names = readdirSync(dir) } catch { return [] }
          if (cache) cache.set(dir, names)
          return names.map((n) => ({ dir, name: n }))
        })()
    for (const f of files) {
      const n = f.name
      if (ext && !n.endsWith(ext)) continue
      if (!n.startsWith(prefix)) continue
      // prefix 之后必须是纯版本号（可带撞名后缀），别把别的卡认进来
      const tail = n.slice(prefix.length, ext ? n.length - ext.length : n.length)
      if (!/^\d+(-\d+)?$/.test(tail)) continue
      const no = Number(tail.split('-')[0])
      if (Number.isFinite(no) && no > bestNo) { bestNo = no; best = join(f.dir, n) }
    }
  }
  return best ? toRel(root, best) : ''
}

/** 项目根相对路径，统一正斜杠（和 writeProject 里存的格式一致）。 */
function toRel(root, abs) {
  const r = pathRelative(root, abs)
  return r.split(sepLocal).join('/')
}

/**
 * 读取时**在内存里**把悬空的媒体引用接回真实文件。
 *
 * 关键：只在内存里修，不写盘。这样
 *   · 界面立刻不裂图（用户感受是"好了"）
 *   · 磁盘上的记录保持原样 —— 不因为一次读取就改写 154 个角色的整包数据
 *   · 下次真有候选出现（比如重画出了 v4），还会重新算，不会锁死
 */
function healMediaPaths(project, id) {
  if (!project || typeof project !== 'object') return project
  let healed = 0

  // 2026-12-06 审计：原来每修一条悬空引用都重新 readdir 一遍全部介质目录。
  // 实测一个项目有 76780 个文件、读一次项目 1032ms —— 悬空引用越多越慢，
  // 因为 N 条悬空就是 N 轮全目录扫描。同一次 heal 里目录内容不会变，
  // 所以这里共用一个「目录 → 文件名列表」的缓存，整个 heal 只扫一遍。
  const dirCache = new Map()

  const fixCard = (card) => {
    if (!card || !Array.isArray(card.versions)) return
    const root = projectPath(id)

    // 第一轮：按**同名**接回（文件只是被搬了位置，事实清楚，可以直接改）。
    for (const v of card.versions) {
      if (!v?.file) continue
      const absNow = join(root, ...String(v.file).split('/'))
      if (existsSync(absNow)) continue
      const back = findArchivedMedia(id, v.file, dirCache)
      if (back) { v.file = back; healed += 1 }
    }

    // 第二轮：只有**当前版**还悬空时，才退回「同一张卡的最新可用文件」。
    //
    // 为什么只给当前版：历史版是"当时那一版长什么样"，找不到就该如实显示缺失；
    // 拿别的版本顶替等于撒谎。但当前版不一样 —— 它决定用户此刻看到什么，
    // 而实测的破图场景（CH78：current=v3 却只有 v4 文件）恰恰是"最新那张图在盘上，
    // 但没有对应的记录"。这时候显示最新文件才是用户要的结果。
    const cur = card.versions.find((v) => v.n === card.current)
    if (cur?.file) {
      const curAbs = join(root, ...String(cur.file).split('/'))
      if (!existsSync(curAbs)) {
        const sib = findSiblingMedia(id, cur.file, dirCache)
        if (sib) {
          // 记一下来路，界面/排查时能分清"原本就是这张"和"接回来的"
          cur.healedFrom = cur.file
          cur.file = sib
          healed += 1
        }
      }
    }
  }

  for (const ch of project.characters ?? []) {
    for (const card of Object.values(ch.views ?? {})) fixCard(card)
    if (ch.image) fixCard(ch.image)
  }
  for (const shot of project.shots ?? []) {
    for (const key of ['image', 'video', 'audio', 'videoHq', 'subtitleCard']) fixCard(shot[key])
  }
  if (healed) {
    // 只留一行日志：这是只读自愈，不要让人误以为是数据被改了
    try { console.log(`[media-heal] ${id}: 接回 ${healed} 条悬空引用（仅内存，未写盘）`) } catch { /* ignore */ }
  }
  return project
}


/**
 * 写项目。两种调用方式都支持：
 *   writeProject(id, project)
 *   writeProject(project)        // 用 project.id
 */
export function writeProject(idOrProject, maybeProject) {
  const project = maybeProject ?? idOrProject
  const id = maybeProject ? idOrProject : project?.id
  if (!id) throw new Error('writeProject 缺少项目 id')
  const dir = ensureDir(projectPath(id))
  // 2026-12-06 审计（R05/R18）：丢掉一次写入是这里最阴的故障 ——
  // 甲先读、乙后读，甲写完、乙再写，甲那次改动就凭空消失了，而且**没有任何报错**。
  // 主进程单线程 + writeProject 同步，所以单次「读→写」不会被打断；真正的窗口在
  // 「读完先 await 了别的事、回头再整份写回」的调用方（全仓不少）。
  // 这里不改写语义（整份覆盖是几十处调用方的前提），只做两件事：
  //   1. 写之前比一眼盘上那版是不是比手里这份新 —— 是就说明手里是旧快照，
  //      盖下去会丢别人的改动；
  //   2. 记进 lostUpdateCount（诊断包里能看到），让「东西莫名其妙变回去了」
  //      至少能查，而不是完全无声。
  const incomingUpdatedAt = Date.parse(project.updatedAt || '') || 0
  let staleOverwrite = false
  // 盘上那份的原文留在这里：万一判定「手里是旧快照」，要另存的就是它。
  // 2026-12-06 审计（R05 二次修正）：原来判定之后又去 copyFileSync(f, backup)，
  // 但那时 rename 已经完成，f 已经是**刚写进去的新内容**了 —— 备份下来的是自己，
  // 真正被盖掉的「更新那版」照样没了。必须在覆盖前把原文抓在手里。
  let onDiskText = ''
  try {
    if (existsSync(join(dir, 'project.json'))) {
      onDiskText = readFileSync(join(dir, 'project.json'), 'utf8')
      const onDisk = JSON.parse(onDiskText)
      // 高水位只增不减，防异步调用方拿旧快照写回后把已用编号重新放出来。
      reserveChapterIds(project, onDisk)
      const theirs = Date.parse(onDisk?.updatedAt || '') || 0
      if (incomingUpdatedAt && theirs && theirs > incomingUpdatedAt) staleOverwrite = true
    }
  } catch {
    /* 盘上那份读不出来（写坏/权限）就不比了，照常写 */
  }
  reserveChapterIds(project)
  project.updatedAt = new Date().toISOString()
  const f = join(dir, 'project.json')
  const text = JSON.stringify(project, null, 2)

  // 先写临时文件，再 rename 覆盖 —— 原子写（2026-11-12）。
  //
  // 原来是直接 writeFileSync(f)：写到一半崩溃 / 断电 / 磁盘满，`project.json`
  // 就是半截 JSON。那种情况下**上一次写盘的成果全废**，不只这一次：
  // 卡片记录（含每张图的 v.file）和被搬走的图片文件从此对不上，
  // 界面裂图、而且再也接不回来。rename 在同一分区内是原子的，
  // 半截文件只会留在 .tmp 里，主文件永远是完整的上一版或完整的这一版。
  // 2026-12-06 审计（R95 收尾）：固定 `.tmp` 名字有两个进程同时写时会互相踩
  // （A 写完还没 rename，B 把同一个 .tmp 覆盖掉，A rename 过去的就是 B 的内容）。
  // 加上 pid + 时间戳，谁写谁的。
  const tmp = `${f}.tmp-${process.pid}-${Date.now().toString(36)}`
  // 写之前先把上一版留成 .bak：rename 成功前主文件还是旧的，这里只做兜底备份。
  if (existsSync(f)) {
    try {
      copyFileSync(f, f + '.bak')
    } catch {
      /* 备份失败不挡正事 */
    }
  }
  try {
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, f)
  } catch (e) {
    // 失败就清掉临时文件，别在项目目录里留垃圾；主文件保持上一版完整可用。
    try { unlinkSync(tmp) } catch { /* 可能根本没建出来 */ }
    throw e
  }
  if (staleOverwrite) {
    lostUpdateCount += 1
    // 2026-12-06 审计（R05/R18 加强）：光记一个数没用 —— 用户看不到，改动照样没了。
    // 覆盖之前，把**盘上那份更新的**先整份留一份在旁边，改名叫 project.json.newer-<时间>。
    // 这样「东西莫名其妙变回去了」至少能捞回来：项目目录里那个 newer 文件就是被盖掉的那版。
    // 注意：留的是盘上那份（theirs），不是手里这份（手里这份马上就写进去了）。
    // 注意：留的是盘上那份（theirs）—— 必须在 rename 之前抓到原文（见上面 onDiskText），
    // 这里直接写出去，不再从 f 复制（那时 f 已是新内容）。
    try {
      const backup = `${f}.newer-${stamp()}`
      if (onDiskText) {
        writeFileSync(backup, onDiskText, 'utf8')
        lastStaleBackup = backup
      }
    } catch { /* 留不下来也不能挡住正常写入 */ }
    try {
      console.warn(`[store] 覆盖了一份比手上更新的 project.json（${id}）：这次写回可能丢掉了别处的改动。原文件已另存，计数 #${lostUpdateCount}`)
    } catch { /* ignore */ }
  }
  return project
}

/**
 * 本次运行里「拿旧快照整份写回、盖掉更新版本」的次数（R05/R18）。
 *
 * 正常应该是 0。大于 0 说明有调用方在「读」和「写」之间 await 了别的事情，
 * 让另一条链路插进来写完了。数值会出现在诊断包里，方便定位是哪个动作引发的
 * （用户报「东西变回去了」时，先看这个数是不是在涨）。
 */
let lostUpdateCount = 0
/** 最近一次「覆盖更新版本」时另存下来的那份文件路径（诊断包会带出去）。 */
let lastStaleBackup = ''
/** 给备份文件名用的时间戳：2026-12-06T03-04-05 这种，能直接排序。 */
function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
}
/** 最近一次因「覆盖更新版本」而另存的文件路径；没有就是空串。 */
export function lastStaleBackupPath() {
  return lastStaleBackup
}
export function lostUpdates() {
  return lostUpdateCount
}

export function patchProject(id, patch) {
  const p = readProject(id)
  return writeProject(id, deepMerge(p, patch))
}

export function listProjects() {
  ensureDir(projectsRoot())
  // 候选 id = 默认根下的目录名 ∪ 索引里登记过的 id。
  // 后者是必须的：项目搬去自定义文件夹后，默认根下已经没有它的目录了，
  // 只看 projectsRoot() 会让它从列表里消失。
  const ids = new Set()
  for (const n of readdirSync(projectsRoot())) {
    // `.trash` 是回收站，不是一本书；其它点开头的目录同理（系统/tmp 之类）。
    if (String(n).startsWith('.')) continue
    try {
      if (statSync(join(projectsRoot(), n)).isDirectory()) ids.add(n)
    } catch {
      /* 权限/竞态，跳过 */
    }
  }
  for (const id of Object.keys(readRoots())) ids.add(id)

  return [...ids]
    .map((n) => {
      try {
        const p = readProject(n)
        return {
          id: p.id,
          title: p.title,
          /** 作者名（小说模式）。空串 = 未署名。 */
          author: p.author || '',
          /** 全书字数（小说模式的书架上要显示）。章卡上没刷 chars 的就是 0。 */
          words: (p.chapters || []).reduce((n, c) => n + (Number(c?.chars) || 0), 0),
          /** 'drama' | 'novel'。主页和侧栏按它分两组显示。 */
          mode: p.mode,
          stage: p.stage,
          aspectRatio: p.aspectRatio,
          style: p.style,
          duration: p.duration,
          shotCount: p.shots?.length || 0,
          chapterCount: p.chapters?.length || 0,
          updatedAt: p.updatedAt,
          /** 自定义根（没选过就是空串）。界面用它显示「在哪个文件夹」。 */
          root: getProjectRoot(n),
          rootAlive: projectRootAlive(n),
        }
      } catch {
        return null
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
}

/**
 * 谁在什么时候删了哪个项目 —— 追加一行到 `<dataRoot>/deleted-log.jsonl`。
 *
 * 2026-12-06 两次丢项目（一次是我误操作、一次原因至今没查清）之后加的：
 * 没有这份流水，只能靠猜。带上调用栈前几帧，能直接看出是界面、Agent 还是
 * 某个脚本触发的。写日志失败绝不影响删除本身。
 */
function logDelete(kind, id, extra = {}) {
  try {
    const stack = String(new Error().stack || '')
      .split('\n')
      .slice(2, 6)
      .map((s) => s.trim())
      .join(' | ')
    appendFileSync(
      join(dataRoot(), 'deleted-log.jsonl'),
      `${JSON.stringify({ at: new Date().toISOString(), kind, id: String(id || ''), stack, ...extra })}\n`,
      'utf8',
    )
  } catch {
    /* 记不上就算了，别让日志把删除本身搞挂 */
  }
}

/**
 * 删项目（真删）。
 *
 * 2026-12-06 起界面上的删除都走 `trashProject`，这个函数只剩两种用途：
 *   ① `trashProject` 需要真删时不走它 —— 回收站用 `purgeTrash`；
 *   ② Agent 的临时项目（`core/agent/isolate.js`）跑完要真清掉，别塞满回收站。
 * 每次调用都往 `<dataRoot>/deleted-log.jsonl` 记一行（时间、id、调用栈前几帧），
 * 出事之后能查到是谁删的 —— 12-06 丢过两次项目，全靠这份日志才能复盘。
 */
export function deleteProject(id, { permanent = false } = {}) {
  // 默认不真删 —— 走回收站，人还能还原。只有「本来就不该出现在书库里」的临时项目
  // （core/agent/isolate.js 的子任务隔离书）才传 permanent:true 直接清掉。
  // 2026-12-06 一天之内丢了两次项目，都是从这条路上溜走的，这里加一道闸。
  if (!permanent) return trashProject(id)
  logDelete('deleteProject', id)
  const dir = projectPath(id)
  /**
   * 删之前先确认「这个目录只装着这一本书」。
   *
   * 2026-12-02 的事故就是这么来的：目录被登记成了书库根本身，一句 rmSync 把整个书库清空了。
   * 这两道检查不防手滑，防的是「路径算错」，那种错一旦落盘就没得救。
   */
  const dirAbs = pathResolve(dir)
  if (dirAbs === pathResolve(projectsRoot())) {
    throw new Error(`这本书被登记成了书库根目录本身：${dir}\n删它会连带别的书，先给它单独一个文件夹再删。`)
  }
  const shared = Object.entries(readRoots()).filter(
    ([k, v]) => k !== String(id) && pathResolve(String(v)) === dirAbs,
  )
  if (shared.length) {
    throw new Error(`这个文件夹里还有别的书（${shared.map(([k]) => k).join('、')}）\n删它会一起删掉，先把它们分开。`)
  }
  /**
   * 第三道检查（2026-12-06 加）：文件夹里有没有「不是软件造的」东西。
   *
   * 用户可以在设置里把项目放到任意文件夹。如果他随手选了「我的照片」这种
   * 本来就装满东西的目录，上面两道都拦不住 —— 删项目会 rmSync 整个目录，
   * 照片、文档一起没。这里只删软件自己的东西，发现外来文件就整目录不删，
   * 改成「只删软件自己造的那几个子目录 + project.json」，其余原样留着。
   */
  const foreign = existsSync(dir) ? foreignEntries(dir) : []
  if (foreign.length) {
    // 只清理软件自己造的部分，别碰用户的东西。
    for (const sub of [...PROJECT_SUBDIRS, 'cards', 'characters', 'manuscript', 'outline', 'voices', 'chat', 'exports', 'logs', 'tmp', 'thumbs']) {
      try {
        rmSync(join(dir, sub), { recursive: true, force: true })
      } catch (e) {
        console.warn('[deleteProject] 子目录没删干净', sub, e?.message || e)
      }
    }
    for (const f of readdirSync(dir)) {
      if (!f.startsWith('project.json') && !f.startsWith('config.json')) continue
      try {
        rmSync(join(dir, f), { force: true })
      } catch (e) {
        console.warn('[deleteProject] 文件没删干净', f, e?.message || e)
      }
    }
    // 索引照样清，否则下次建同名 id 会继承旧根。
    if (getProjectRoot(id)) setProjectRoot(id, '')
    console.warn(
      `[deleteProject] ${dir} 里还有 ${foreign.length} 项不是软件造的（${foreign.slice(0, 5).join('、')}${foreign.length > 5 ? '…' : ''}），已只删软件自己的文件，文件夹本身保留。`,
    )
    return { removed: true, keptForeign: foreign.length }
  }
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  // 索引也要清：留着一条指向已删目录的记录，下次建同名 id 会莫名继承旧根。
  if (getProjectRoot(id)) setProjectRoot(id, '')
  return true
}

/* ------------------------------------------------------------------ 回收站 */

/**
 * 回收站（2026-12-06，用户 m32307）。
 *
 * 规则：书架上**所有**删除动作都只是把项目挪进 `.trash/`，从这里「彻底清除」
 * 才是真删。之前 deleteProject 一句 rmSync 就没了 —— 删错没有任何退路
 * （2026-12-06 我自己就误删过一次真实项目）。
 *
 * 位置放在书库根下的 `.trash/`：和项目同一块盘，挪动是一次 rename，
 * 5.9GB 的项目也是瞬间完成；跨盘的（项目放在自定义文件夹）才退回复制。
 */
export function trashRoot() {
  return join(projectsRoot(), '.trash')
}

/** 回收站条目的目录名：`<id>__<时间>`。时间用文件名安全格式，能直接排序。 */
function trashEntryName(id) {
  const at = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  return `${id}__${at}`
}

/** 跨盘时 rename 会抛 EXDEV —— 退回复制，再删源。 */
function moveDir(src, dest) {
  ensureDir(dirname(dest))
  try {
    renameSync(src, dest)
  } catch (e) {
    if (e?.code !== 'EXDEV') throw e
    cpSync(src, dest, { recursive: true })
    rmSync(src, { recursive: true, force: true })
  }
}

/**
 * 把项目挪进回收站（不是删除）。
 *
 * 同时写下 `trash.json` 小票：还原时要靠它知道「原来叫什么、在哪个文件夹」。
 * 那张小票会让项目文件夹多一个外来文件 —— 故意不管，它只在 .trash 里存在。
 */
export function trashProject(id) {
  logDelete('trashProject', id)
  const target = projectPath(id)
  if (!existsSync(target)) return { ok: false, error: '这个项目已经不在磁盘上了（可能被手动删过）' }
  const p = readProject(id)
  const at = new Date().toISOString()
  const entry = trashEntryName(id)
  const dest = join(trashRoot(), entry)
  moveDir(target, dest)
  try {
    writeTextAtomic(
      join(dest, 'trash.json'),
      JSON.stringify({ id, title: p?.title || '', mode: p?.mode || '', origin: target, trashedAt: at }, null, 2),
    )
  } catch (e) {
    console.warn('[trash] 小票没写进去（不影响还原）', e?.message || e)
  }
  if (getProjectRoot(id)) setProjectRoot(id, '')
  return { ok: true, entry, id, title: p?.title || '' }
}

/** 回收站里的东西，按进站时间倒序。读不到 project.json 的也列出来（标 broken）。 */
export function listTrash() {
  const root = trashRoot()
  if (!existsSync(root)) return []
  const out = []
  for (const n of readdirSync(root)) {
    const dir = join(root, n)
    try {
      if (!statSync(dir).isDirectory()) continue
    } catch {
      continue
    }
    let meta = {}
    try {
      meta = JSON.parse(readFileSync(join(dir, 'trash.json'), 'utf8')) || {}
    } catch {
      /* 老条目没有小票，靠 project.json 兜 */
    }
    let p = null
    try {
      p = JSON.parse(readFileSync(join(dir, 'project.json'), 'utf8'))
    } catch {
      /* 坏掉的也列出来，好歹能彻底清除 */
    }
    const chapters = Array.isArray(p?.chapters) ? p.chapters : []
    let mtime = at0()
    try {
      mtime = statSync(dir).mtime.toISOString()
    } catch {
      /* 忽略 */
    }
    out.push({
      entry: n,
      id: meta.id || p?.id || String(n).split('__')[0],
      title: p?.title || meta.title || '(打不开的项目)',
      author: p?.author || '',
      mode: p?.mode || meta.mode || DEFAULT_MODE,
      words: chapters.reduce((s, c) => s + (Number(c?.chars) || 0), 0),
      shotCount: p?.shots?.length || 0,
      chapterCount: chapters.length,
      trashedAt: meta.trashedAt || mtime,
      broken: !p,
    })
  }
  return out.sort((a, b) => String(b.trashedAt).localeCompare(String(a.trashedAt)))
}

function at0() {
  return new Date(0).toISOString()
}

/**
 * 从回收站还原到书架。
 *
 * 原来那个 id 已经被新项目占了的话，换一个 id（`<id>-r<短时间>`）——
 * 宁可名字变一下，也不能把人家新写的书盖掉。
 */
export function restoreTrash(entry) {
  const src = join(trashRoot(), String(entry || ''))
  if (!existsSync(src)) throw new Error('回收站里已经没有这一份了（可能刚被彻底清除）')
  let meta = {}
  try {
    meta = JSON.parse(readFileSync(join(src, 'trash.json'), 'utf8')) || {}
  } catch {
    /* 老条目没有小票：按目录名前半段猜 id */
  }
  const oldId = String(meta.id || String(entry).split('__')[0])
  const origin = meta.origin ? pathResolve(String(meta.origin)) : ''
  const rootAbs = pathResolve(projectsRoot())
  /** 原来的位置还在书库内就用它；否则回默认书库。 */
  const originOk = origin && origin !== rootAbs && origin.startsWith(rootAbs + sepLocal)
  let id = oldId
  let dest = originOk ? origin : join(projectsRoot(), oldId)
  if (existsSync(dest)) {
    id = `${oldId}-r${Date.now().toString(36).slice(-5)}`
    dest = originOk ? join(dirname(origin), id) : join(projectsRoot(), id)
  }
  moveDir(src, dest)
  // project.json 里也记着 id，不同步的话读出来会跟目录名对不上
  try {
    const pf = join(dest, 'project.json')
    const p = JSON.parse(readFileSync(pf, 'utf8'))
    if (p?.id !== id) {
      p.id = id
      p.updatedAt = new Date().toISOString()
      writeTextAtomic(pf, JSON.stringify(p, null, 2))
    }
  } catch (e) {
    console.warn('[trash] 还原时改 id 失败', e?.message || e)
  }
  const backToDefault = pathResolve(dest) === pathResolve(join(projectsRoot(), id))
  if (getProjectRoot(id)) setProjectRoot(id, '')
  if (!backToDefault) setProjectRoot(id, dest)
  return { ok: true, id, title: meta.title || '', dir: dest, renamed: id !== oldId }
}

/** 彻底清除：回收站里这一份连同文件夹真删掉。 */
export function purgeTrash(entry) {
  logDelete('purgeTrash', entry)
  const target = join(trashRoot(), String(entry || ''))
  const rootAbs = pathResolve(trashRoot())
  const abs = pathResolve(target)
  if (!abs.startsWith(rootAbs + sepLocal)) throw new Error('路径越界，拒绝删除')
  if (!existsSync(abs)) return { ok: true, gone: true }
  rmSync(abs, { recursive: true, force: true })
  return { ok: true, gone: true }
}

/** 回收站占了多少字节（界面上写「N 个项目 · X MB」用）。 */
export function trashSize() {
  const root = trashRoot()
  if (!existsSync(root)) return 0
  let total = 0
  const walk = (d) => {
    let items = []
    try {
      items = readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const it of items) {
      const p = join(d, it.name)
      if (it.isDirectory()) walk(p)
      else {
        try {
          total += statSync(p).size
        } catch {
          /* 竞态，忽略 */
        }
      }
    }
  }
  walk(root)
  return total
}

/**
 * 项目里的子目录，可选再套一层「分组目录」（章节 id / 角色 id）。
 *
 * 为什么要分组（2026-11-27 用户提）：一集上千个图/视频全平铺在 images/ 一个目录里，
 * 资源管理器里根本找不到「第 2 章的那些镜头」。按章节分子目录之后，一章一个文件夹；
 * 角色图不分章节，按角色各一个文件夹（characters/CH03/）。
 *
 * 分组目录名一律用 **id**（C01 / CH03），绝不用名字：用户改章节标题是常事，
 * 名字进了路径就等于「改个标题，全部资产失踪」。
 *
 * 插入位置是 sub 的**第一段之后**（不是末尾），这样「介质大类」永远是一级目录：
 *   groupDir(id, 'images', 'C01')             → images/C01
 *   groupDir(id, 'audios/.tmp-S01-v2', 'C01') → audios/C01/.tmp-S01-v2
 *   groupDir(id, 'audios/voices', 'CH03')     → audios/voices/CH03
 * 前两种是章节资产，第三种是角色资产，两种调用都自然。
 */
function groupDir(id, sub, group) {
  const base = projectPath(id)
  // 2026-12-05 审计：sub 是代码里的常量，但 group 来自 project.json 的 chapterId / 角色 id，
  // 是用户和模型都能改的字段。原来直接 join()，把 group 写成 `..\\..\\x` 就能在项目目录外
  // 建目录、往里写图。这里逐段拒掉回溯段（只拒 `.` 和 `..`，不拒 `audios/.tmp-S01-v2`
  // 这种以点开头的正常隐藏目录）。
  const clean = (raw, label) => {
    const segs = String(raw ?? '').split(/[\\/]+/).filter(Boolean)
    for (const s of segs) {
      if (s === '.' || s === '..' || s.includes('\0')) {
        throw new Error(`${label}不合法（含路径回溯）：${JSON.stringify(String(raw))}`)
      }
    }
    return segs
  }
  const segs = clean(sub, '子目录')
  const gsegs = clean(group, '分组目录')
  if (gsegs.length) {
    if (segs.length) segs.splice(1, 0, ...gsegs)
    else segs.push(...gsegs)
  }
  const dir = join(base, ...segs)
  // 双保险：即使某一段绕过了上面的检查，最终路径也必须落在项目目录内。
  const baseAbs = pathResolve(base)
  const dirAbs = pathResolve(dir)
  if (dirAbs !== baseAbs && !dirAbs.startsWith(baseAbs + sepLocal)) {
    throw new Error(`子目录越界：${dir} 不在项目目录 ${baseAbs} 内`)
  }
  return ensureDir(dir)
}

/** 不分组的老接口，行为与以前完全一致。 */
export function subDir(id, sub) {
  return groupDir(id, sub, '')
}

/**
 * 带分组的子目录：章节资产传章节 id，角色资产传角色 id。
 * 见 groupDir 的说明（分组段插在第一段之后）。
 */
export function subDirIn(id, sub, group) {
  return groupDir(id, sub, group)
}

/** 导入的小说原文存一份在项目目录里，之后重新拆章不用再让用户选文件。 */
export function writeNovelText(id, text) {
  const f = join(projectPath(id), 'novel.txt')
  // 2026-12-06 审计：原来是裸 writeFileSync —— 几万字的原文写一半断电/磁盘满
  // 就变成截断的正文，而且没有第二份。改成原子写 + 留一份 .bak。
  writeTextAtomic(f, String(text ?? ''), { backup: true })
  return f
}

export function readNovelText(id) {
  const f = join(projectPath(id), 'novel.txt')
  return existsSync(f) ? readFileSync(f, 'utf8') : ''
}

export { ensureDir, dirname }
