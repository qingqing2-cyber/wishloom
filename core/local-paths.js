/**
 * 本地路径总表 —— 「这个服务/模型装在哪」只在这里判断一次。
 *
 * 为什么要有这个文件：
 *   以前每个模块各自写死自己那台机器上的绝对路径（D:/ComfyUI、<本机权重目录>/TTS/…）。
 *   换一台机器、换一个人用，全部失效，界面上只剩「没填路径」。要开源就不能这样。
 *   现在把「路径从哪来」收敛成一条链：
 *
 *     环境变量（测试/多开）→ 设置页填的 → 老配置里的字段 → 按安装目录推导 → 空
 *
 *   各模块只管调 resolve()，不再自己猜，也不带默认绝对路径。
 *
 * 两条硬规矩：
 *   ① **探测必须能验明正身**。只看文件夹名不算数 —— D:\ComfyUI 可能是个空壳。
 *      真正的判据是里面有没有 main.py + models。名字对但验不过的，不当成命中。
 *   ② **模型槽跟着 home 走**。没单独配过的模型路径 = <home>/<sub>，
 *      这样用户只改「安装目录」，底下的权重目录自动跟着变，不用一个个填。
 *
 * 为什么还认「老配置里的字段」（legacy）：
 *   这个软件已经在几十台机器上跑过，config.json 里早写着 D:/ComfyUI 这种值。
 *   如果只认新的 localPaths，老用户升级后全部失效 —— 那不是改造，是砸场子。
 *   所以 legacy 是**只读兜底**：界面上显示它、模块里用它，用户一改就搬到 localPaths，
 *   从此以 localPaths 为准。新装的机器 legacy 全是空的，一条绝对路径都不会有。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

import { loadConfig, patchConfig, saveConfig } from './store.js'

const isWin = process.platform === 'win32'

function isDir(p) {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

function isFile(p) {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** 目录下有没有这些名字之一（用来验明正身）。 */
function hasAny(dir, names) {
  if (!isDir(dir)) return false
  return names.some((n) => existsSync(join(dir, n)))
}

/** 目录里有没有权重文件（.safetensors/.bin/.pt…）。判「像权重目录」用，不要求具体叫啥。 */
function hasWeights(dir) {
  try {
    return readdirSync(dir).some((n) => /\.(safetensors|bin|pt|pth|ckpt|onnx|gguf)$/i.test(n))
  } catch {
    return false
  }
}

/**
 * 目录（含下一层子目录）里有没有 ncnn 权重文件。
 *
 * h3-ncnn / h3image-ncnn 的权重按 text_encoder/ transformer/ vae/ vision/ 分开放，
 * 顶层一个 .ncnn.param 都没有 —— 只看顶层的话，扫到了也判不过，等于永远认不出来。
 * 只下探一层：再深就是模型内部的实现细节，不该由这里决定。
 */
/** 目录（含下一层）有没有 ncnn 权重 —— h3image/h3ncnn 的 testH3* 探测也用，导出复用。 */
export function hasNcnnFiles(dir, depth = 1) {
  if (!isDir(dir)) return false
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return false
  }
  if (entries.some((e) => e.isFile() && /\.ncnn\.(param|bin)$/i.test(e.name))) return true
  if (depth <= 0) return false
  return entries.some((e) => e.isDirectory() && hasNcnnFiles(join(dir, e.name), depth - 1))
}

/**
 * 这看起来是「程序」而不是「权重」。
 *
 * 盘上到处是 Framepack/ComfyUI 这种同名目录：安装目录和权重目录经常一个叫 FramePack、
 * 一个叫 FramePack\.。光按名字认，扫描会把安装目录当成权重目录填进去 ——
 * 用户看到「原版模型 = D:\FramePack」只会以为软件在瞎猜。
 * 判据取「安装才有的东西」：python.exe / venv / demo_gradio*.py / main.py。
 */
function looksLikeInstall(dir) {
  if (isFile(join(dir, 'python.exe'))) return true
  if (isDir(join(dir, 'venv')) || isDir(join(dir, '.venv'))) return true
  return hasDirEntry(dir, 'demo_gradio') || isFile(join(dir, 'main.py'))
}

/** child 是否在 parent 里面（大小写不敏感，Windows 路径）。 */
function insideDir(parent, child) {
  if (!parent || !child) return false
  const a = String(parent).replace(/[\\/]+$/, '').toLowerCase()
  const b = String(child).toLowerCase()
  return b.startsWith(a + '\\') || b.startsWith(a + '/')
}

function hasDirEntry(dir, prefix) {
  try {
    return readdirSync(dir).some((n) => n.startsWith(prefix))
  } catch {
    return false
  }
}

/**
 * 每个服务的路径定义。
 *
 *   home     「自定义路径」，一个服务一个
 *   models   「模型路径」，服务里有几个就几个（界面按数组长度生成按钮）
 *   names    扫描时认得的文件夹名（不区分大小写）
 *   validate 命中之后还要验一下，验不过的不算
 *   legacy   老配置里这个槽位原来读哪儿（只读兜底，见文件头）
 */
export const SPECS = {
  comfyui: {
    label: 'ComfyUI',
    home: {
      label: '安装目录',
      hint: '有 main.py 和 models 的那一层',
      names: [/^comfyui([-_ .].*)?$/i],
      validate: (d) => isFile(join(d, 'main.py')) && isDir(join(d, 'models')),
      legacy: ['image', 'providers', 'comfyui', 'launchPath'],
    },
    models: [
      { key: 'checkpoints', label: '大模型 checkpoints', sub: 'models/checkpoints' },
      { key: 'diffusion_models', label: '扩散模型 diffusion_models', sub: 'models/diffusion_models' },
      { key: 'loras', label: 'LoRA', sub: 'models/loras' },
      { key: 'vae', label: 'VAE', sub: 'models/vae' },
      {
        key: 'input',
        label: '输入目录 input',
        sub: 'input',
        legacy: ['video', 'providers', 'comfyui-video', 'inputDir'],
      },
      {
        key: 'output',
        label: '输出目录 output',
        sub: 'output',
        legacy: ['video', 'providers', 'comfyui-video', 'outputRoot'],
      },
    ],
  },

  ollama: {
    label: 'Ollama',
    home: {
      label: '安装目录',
      hint: '里面有 ollama.exe',
      names: [/^ollama$/i],
      validate: (d) => isFile(join(d, 'ollama.exe')) || isFile(join(d, 'ollama')),
    },
    models: [{ key: 'models', label: '模型库 blobs/manifests', sub: 'models' }],
  },

  edge0: {
    label: 'Edge0-35B',
    home: {
      label: '安装目录',
      hint: '里面有 repo/ 和 assets/',
      names: [/^edge0$/i, /^edge0[-_ ]?35b$/i],
      validate: (d) => hasAny(d, ['repo', 'assets']),
    },
    models: [
      {
        key: 'model',
        label: 'Edge0-35B-A3B 权重',
        sub: 'assets/Edge0-35B-A3B',
        validate: (d) => isFile(join(d, 'model.json')),
        legacy: ['llm', 'providers', 'edge0', 'modelDir'],
      },
    ],
  },

  'gpt-sovits': {
    label: 'GPT-SoVITS',
    home: {
      label: '安装目录',
      hint: '有 api_v2.py / GPT_SoVITS 的那一层',
      names: [/^gpt[-_ ]?sovits([-_ .].*)?$/i],
      validate: (d) => hasAny(d, ['api_v2.py', 'GPT_SoVITS', 'runtime', 'webui.py']),
      legacy: ['tts', 'providers', 'gpt-sovits', 'home'],
    },
    models: [
      { key: 'gpt', label: 'GPT 权重', sub: 'GPT_weights' },
      { key: 'sovits', label: 'SoVITS 权重', sub: 'SoVITS_weights' },
    ],
  },

  framepack: {
    label: 'FramePack',
    home: {
      label: '安装目录',
      hint: '有 demo_gradio*.py 的那一层',
      names: [/^framepack([-_ .].*)?$/i],
      validate: (d) => hasAny(d, ['demo_gradio.py', 'demo_gradio_f1.py', 'demo_gradio_f1_local.py', 'requirements.txt', 'venv']),
      legacy: ['video', 'providers', 'framepack', 'home'],
    },
    models: [
      {
        key: 'models',
        label: '原版模型 FramePackI2V_HY',
        sub: 'FramePackI2V_HY',
        names: [/^framepack$/i, /^framepack[-_ ]?models$/i],
        // 叫 FramePack 的目录有两个：装程序的、放权重的。这里只认后者。
        validate: (d) => !looksLikeInstall(d) && (hasAny(d, ['FramePackI2V_HY', 'hunyuanvideo-community']) || hasWeights(d)),
        legacy: ['video', 'providers', 'framepack', 'modelsDir'],
      },
      {
        key: 'f1',
        label: 'F1 模型',
        sub: 'FramePack_F1_I2V_HY',
        names: [/^framepack[-_ ]?f1$/i, /^framepackf1$/i],
        validate: (d) => !looksLikeInstall(d) && (hasAny(d, ['FramePack_F1_I2V_HY']) || hasWeights(d)),
        legacy: ['video', 'providers', 'framepack', 'f1Dir'],
      },
    ],
  },

  'h3-ncnn': {
    label: 'H3（h3-ncnn-vulkan）',
    home: {
      label: '安装目录',
      hint: '里面有 h3-ncnn-vulkan.exe 的那一层',
      names: [/^h3[-_.]?ncnn([-_ .].*)?$/i, /^h3[-_.]?ncnn[-_.]?vulkan$/i],
      validate: (d) => isFile(join(d, 'h3-ncnn-vulkan.exe')) || isFile(join(d, 'h3-ncnn-vulkan')),
      legacy: ['video', 'providers', 'h3-ncnn', 'exePath'],
    },
    models: [
      {
        key: 'models',
        label: 'H3 权重目录',
        sub: 'models/h3',
        names: [/^h3[-_.]?ncnn[-_.]?models$/i, /^h3[-_.]?ncnn[-_.]?model$/i],
        // 权重目录里要有 .ncnn.param / .ncnn.bin（在下层子目录里也算）
        validate: (d) => hasNcnnFiles(d),
        legacy: ['video', 'providers', 'h3-ncnn', 'modelsDir'],
      },
    ],
  },

  h3image: {
    label: 'H3图片（h3image-ncnn-vulkan）',
    home: {
      label: '安装目录',
      hint: '里面有 h3image-ncnn-vulkan.exe 的那一层',
      names: [/^h3image[-_.]?ncnn([-_ .].*)?$/i, /^h3image[-_.]?ncnn[-_.]?vulkan$/i],
      validate: (d) => isFile(join(d, 'h3image-ncnn-vulkan.exe')) || isFile(join(d, 'h3image-ncnn-vulkan')),
      legacy: ['image', 'providers', 'h3-ncnn-image', 'exePath'],
    },
    models: [
      {
        key: 'models',
        label: 'H3图片权重目录',
        sub: 'models/h3image',
        names: [/^h3image[-_.]?ncnn[-_.]?models$/i, /^h3image[-_.]?ncnn[-_.]?model$/i],
        validate: (d) => hasNcnnFiles(d),
        legacy: ['image', 'providers', 'h3-ncnn-image', 'modelsDir'],
      },
    ],
  },

  tela: {
    label: 'Tela（MiniMax H3）',
    home: {
      label: 'Tela 引擎目录',
      hint: '里面有 bin/tela.exe 的那一层',
      names: [/^tela([-_ .].*)?$/i],
      validate: (d) => isFile(join(d, 'bin', 'tela.exe')) || isFile(join(d, 'bin', 'tela')),
    },
    models: [
      {
        key: 'h3Image',
        label: 'H3 图片 Models 目录',
        hint: '包含 diffusion_models/minimax-h3-image-int4.safetensors 的 Models 根目录',
        names: [/^models$/i],
        validate: (d) => isFile(join(d, 'diffusion_models', 'minimax-h3-image-int4.safetensors'))
          && isFile(join(d, 'text_encoders', 'qwen3vl_32b_minimax_h3_int4.safetensors'))
          && isFile(join(d, 'vae', 'ostris_h3_image_vae_fp16.safetensors')),
      },
      {
        key: 'h3Video',
        label: 'H3 视频 Models 目录',
        hint: '包含 diffusion_models/minimax-h3-ref2va-int4.safetensors 与 minimax-h3-fl2va-int4.safetensors 的 Models 根目录',
        names: [/^models$/i],
        validate: (d) => isFile(join(d, 'diffusion_models', 'minimax-h3-ref2va-int4.safetensors'))
          && isFile(join(d, 'diffusion_models', 'minimax-h3-fl2va-int4.safetensors'))
          && isFile(join(d, 'text_encoders', 'qwen3vl_32b_minimax_h3_int4.safetensors'))
          && isFile(join(d, 'vae', 'minimax_h3_video_vae_int8_convrot.safetensors'))
          && isFile(join(d, 'loras', 'pika_h3_flex_ref2va_v1_bf16.safetensors')),
      },
    ],
  },

  enhance: {
    label: '超分 HQV',
    home: {
      label: '安装目录',
      hint: '有 bin/realesrgan 或 enhance.py 的那一层',
      names: [/^hqv$/i],
      validate: (d) => isDir(join(d, 'bin', 'realesrgan')) || isFile(join(d, 'enhance.py')),
      legacy: ['enhance', 'root'],
    },
    models: [{ key: 'weights', label: '超分权重 weights', sub: 'bin/realesrgan/models' }],
  },

  transcribe: {
    label: '语音转录',
    home: {
      label: '缓存目录',
      hint: 'HuggingFace 缓存根（里面有 hub/）',
      names: [/^hf[-_ ]?cache$/i, /^huggingface$/i],
      validate: (d) => isDir(join(d, 'hub')),
    },
    models: [
      {
        key: 'model',
        label: 'faster-whisper 权重',
        sub: 'hub',
        validate: (d) => hasDirEntry(d, 'models--Systran--faster-whisper'),
        legacy: ['transcribe', 'modelPath'],
      },
    ],
  },

  refs: {
    label: '配音参考音频',
    home: {
      label: '参考音频目录',
      hint: '文件名 = 角色名，放 .wav / .mp3',
      names: [/^refs$/i, /^参考音频$/],
      validate: () => true,
      legacy: ['tts', 'providers', 'gpt-sovits', 'refDir'],
    },
    models: [],
  },

  doubao: {
    label: '豆包桌面版',
    home: {
      label: '程序目录',
      hint: '里面有 app/Doubao.exe',
      names: [/^doubao$/i],
      validate: (d) => isFile(join(d, 'app', 'Doubao.exe')) || isFile(join(d, 'Doubao.exe')),
    },
    models: [
      { key: 'profiles', label: '账号档案目录', sub: 'DoubaoAccounts' },
      {
        key: 'headless',
        label: '无头驱动脚本 headless.mjs',
        legacy: ['video', 'providers', 'doubao-desktop', 'headlessPath'],
      },
    ],
  },

  jianying: {
    label: '剪映专业版',
    home: {
      label: '安装目录',
      hint: '里面有 4.5.1.10461 这种版本子目录（子目录里才有 videoeditor.dll）',
      names: [/^jianyingpro$/i, /^剪映专业版$/],
      // 安装根目录本身没有 videoeditor.dll，它在版本子目录里；两种形态都认
      validate: (d) => {
        if (isFile(join(d, 'videoeditor.dll'))) return true
        try {
          return readdirSync(d).some((n) => /^\d+(\.\d+)+$/.test(n) && isFile(join(d, n, 'videoeditor.dll')))
        } catch {
          return false
        }
      },
    },
    models: [
      {
        key: 'draftRoot',
        label: '草稿目录',
        hint: '剪映首页左侧「草稿」指向的文件夹；留空就按剪映自己的设置找',
      },
      {
        key: 'fontDir',
        label: '字体目录',
        hint: '剪映自带字体（后现代体/悠然体/新青年体）在哪；留空按 User Data\\Resources\\Font 找',
      },
    ],
  },

  python: {
    label: 'Python 运行时',
    home: {
      label: '解释器目录',
      hint: '里面有 python.exe；留空按 PATH 找',
      names: [/^python3\d*$/i, /^python$/i],
      validate: (d) => isFile(join(d, 'python.exe')) || isFile(join(d, 'python')),
    },
    models: [],
  },

  // ---------------------------------------------------------------- 音乐通道
  // 三家的安装目录 / 权重目录都在这里配；core/music-local.js 只读 resolve() 的结果。
  'ace-step': {
    label: 'ACE-Step 1.5 XL（音乐）',
    home: {
      label: '安装目录',
      hint: '里面有 build/Release/ace-server.exe 和 models/ 的那一层',
      names: [/^ace[-_ ]?step([-_ .].*)?$/i],
      validate: (d) => isFile(join(d, 'build', 'Release', 'ace-server.exe')) || isFile(join(d, 'server.cmd')),
    },
    models: [
      { key: 'models', label: '权重目录 models', sub: 'models', validate: (d) => hasWeights(d) },
      { key: 'adapters', label: 'LoRA 目录 adapters', sub: 'adapters' },
    ],
  },

  yue2: {
    label: 'YuE2-3B（音乐）',
    home: {
      label: '安装目录',
      hint: '里面有 build/Release/yue-server.exe 和 models/ 的那一层',
      names: [/^yue2?([-_ .].*)?$/i],
      validate: (d) => isFile(join(d, 'build', 'Release', 'yue-server.exe')) || isFile(join(d, 'server.cmd')),
    },
    models: [
      { key: 'models', label: '权重目录 models', sub: 'models', validate: (d) => hasWeights(d) },
    ],
  },

  musicgen: {
    label: 'MusicGen Large（音乐）',
    home: {
      label: '安装目录',
      hint: '里面有 musicgen-server.exe 和 models/ 的那一层',
      names: [/^musicgen([-_ .].*)?$/i],
      validate: (d) => isFile(join(d, 'musicgen-server.exe')) || isFile(join(d, 'mg-generate.exe')),
    },
    models: [
      { key: 'models', label: '权重目录 models', sub: 'models', validate: (d) => hasWeights(d) },
    ],
  },
}

/**
 * 本地配音通道是动态的（配置里 kind === 'local-tts' 的每一个都是一个服务），
 * 所以它们的路径定义也按 provider 现算，不能写死在 SPECS 里。
 */
/**
 * 每个本地配音通道自己的名字与权重位置。
 *
 * 这几个通道通常并排装在同一个 TTS/ 目录下（CosyVoice2 / VoxCPM2 / Qwen3-TTS…），
 * 共用一份名字表的后果是：扫描找到 CosyVoice2，就同时填给了 VoxCPM2 和 Qwen3-TTS ——
 * 界面上四个通道指向同一份权重，看着像软件在瞎猜。所以名字必须按通道分开。
 */
const TTS_LAYOUT = {
  // 模型目录名要么足够特别（CosyVoice2-0.5B），要么干脆不扫、只按 <安装目录>/<sub> 推导。
  // 扫「weights」「checkpoints」这种通用词的下场：E:\Unity\...\weights、E:\minimind\checkpoints
  // 都会被当成配音权重填进去 —— 名字对得上，但跟这个服务毫无关系。
  cosyvoice2: {
    names: [/^cosy[-_ ]?voice2?([-_ .].*)?$/i],
    sub: 'pretrained_models/CosyVoice2-0.5B',
    modelNames: [/^cosy[-_ ]?voice2?[-_ ]?0?\.?5b$/i],
  },
  indextts2: {
    names: [/^index[-_ ]?tts2?([-_ .].*)?$/i],
    sub: 'checkpoints',
    modelNames: [],
  },
  voxcpm: {
    names: [/^vox[-_ ]?cpm2?([-_ .].*)?$/i],
    sub: 'weights',
    modelNames: [/^vox[-_ ]?cpm2?$/i],
  },
  qwen3tts: {
    names: [/^qwen3[-_ ]?tts([-_ .].*)?$/i],
    sub: 'weights/base',
    modelNames: [/^qwen3[-_ ]?tts$/i],
  },
  'gpt-sovits': {
    names: [/^gpt[-_ ]?sovits([-_ .].*)?$/i],
    sub: 'GPT_weights',
    modelNames: [/^GPT_weights$/i, /^SoVITS_weights$/i],
  },
}

function ttsSpec(id) {
  const cfg = loadConfig()
  const p = cfg?.tts?.providers?.[id]
  if (!p || p.kind !== 'local-tts') return null
  const L = TTS_LAYOUT[id] || {
    names: [new RegExp('^' + String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i')],
    sub: '',
    modelNames: [],
  }
  return {
    label: String(p.label || id),
    home: {
      label: '安装目录',
      hint: '有 server 脚本和 .venv 的那一层',
      names: L.names,
      validate: (d) => hasAny(d, ['pretrained_models', 'checkpoints', 'weights', '.venv', 'venv']),
      legacy: ['tts', 'providers', id, 'home'],
    },
    models: [
      {
        key: 'model',
        label: '模型权重',
        sub: L.sub,
        names: L.modelNames,
        validate: (d) => !looksLikeInstall(d) && (hasAny(d, ['config.json', 'config.yaml', 'weights']) || hasWeights(d)),
        legacy: ['tts', 'providers', id, 'modelDir'],
      },
    ],
  }
}

/**
 * 用户自己加的「本地服务」（设置 → 开发者 → 本地服务 → 添加本地服务）。
 *
 * 为什么不写进 SPECS：SPECS 是「软件认识的服务」的静态表，带扫描规则和验明正身的判据；
 * 用户新加的那种软件根本不认识，没有 names/validate 可言，只有「名字 + 路径 + 模型列表」。
 * 所以它们单独存在 config.customServices 里，specOf() 现读现拼 —— 加了立刻生效，不用重启。
 */
export function customServices() {
  const cfg = loadConfig()
  const list = Array.isArray(cfg?.customServices) ? cfg.customServices : []
  return list.filter((s) => s && typeof s.id === 'string' && s.id && s.id !== '__proto__')
}

/** 一个自定义服务的「规格」：形状与 SPECS 里的一致，好让 slotsFor/resolve 直接吃。 */
function customSpec(id) {
  const s = customServices().find((x) => x.id === id)
  if (!s) return null
  return {
    label: String(s.name || id),
    custom: true,
    cmd: String(s.cmd || ''),
    home: { label: '安装路径', hint: s.what ? String(s.what) : '这个服务装在哪、启动脚本在哪一层' },
    models: (Array.isArray(s.models) ? s.models : []).map((m, i) => ({
      key: String(m.key || `m${i + 1}`),
      label: String(m.label || m.name || `模型 ${i + 1}`),
    })),
  }
}

/**
 * 内置服务上「用户自己加的模型」。
 *
 * 为什么不改 SPECS：内置服务的模型槽带着推导规则（<安装目录>/子目录）和外挂 yaml 的特殊处理，
 * 用户加的模型没有子目录可言 —— 它就是一条独立路径。所以只作为额外槽位拼在 slotsFor 末尾，
 * resolve() 走「设置页填的」那一档就够了（用户填了就有值，是绝对路径）。
 */
export function extraModelsOf(id) {
  const cfg = loadConfig()
  const arr = Array.isArray(cfg?.extraModels?.[id]) ? cfg.extraModels[id] : []
  return arr
    .filter((m) => m && m.key)
    .map((m) => ({ key: String(m.key), label: String(m.label || m.key), extra: true }))
}

/** 名字 → 稳定 id（中文原样保留，空格与符号折成 -）。重名自动加序号。 */
function slugId(name) {
  const raw = String(name || '').trim().toLowerCase()
  const base = raw.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '') || 'local-service'
  const taken = new Set([...Object.keys(SPECS), ...customServices().map((s) => s.id)])
  let id = base
  let n = 2
  while (taken.has(id)) id = `${base}-${n++}`
  return id
}

/**
 * 加一个自定义服务。路径一并落盘（填了才算数，空着就是「还没设」）。
 * 返回 { id, label }，界面拿它去刷新。
 */
export function addCustomService({ name, what = '', port = 0, home = '', cmd = '', models = [] } = {}) {
  const label = String(name || '').trim()
  if (!label) throw new Error('名字不能空')
  const cfg = loadConfig()
  const id = slugId(label)
  const list = [...customServices()]
  const clean = (Array.isArray(models) ? models : [])
    .map((m) => ({ name: String(m?.name || '').trim(), path: String(m?.path || '').trim() }))
    .filter((m) => m.name || m.path)
  list.push({
    id,
    name: label,
    what: String(what || '').trim(),
    port: Number(port) > 0 ? Math.floor(Number(port)) : 0,
    cmd: String(cmd || '').trim(),
    models: clean.map((m, i) => ({ key: `m${i + 1}`, label: m.name || `模型 ${i + 1}` })),
  })
  saveConfig({ ...cfg, customServices: list })
  if (String(home || '').trim()) setPath(id, 'home', home)
  clean.forEach((m, i) => {
    if (m.path) setPath(id, `m${i + 1}`, m.path)
  })
  return { id, label }
}

/** 改一个自定义服务的启动命令（空字符串 = 清掉，回到「软件不代启」）。 */
export function setCmd(serviceId, cmd) {
  const id = String(serviceId || '')
  const cfg = loadConfig()
  const list = customServices()
  const i = list.findIndex((s) => s.id === id)
  if (i < 0) throw new Error('只有自己加的服务能改启动命令')
  list[i] = { ...list[i], cmd: String(cmd || '').trim() }
  saveConfig({ ...cfg, customServices: list })
  return { ok: true }
}

/** 删掉一个自定义服务（连它的路径一起清，免得以后同 id 复活出旧值）。 */
export function removeCustomService(id) {
  const cfg = loadConfig()
  const list = customServices()
  const hit = list.find((s) => s.id === id)
  if (!hit) throw new Error('没有这个自定义服务')
  const localPaths = { ...(cfg?.localPaths || {}) }
  delete localPaths[id]
  saveConfig({ ...cfg, customServices: list.filter((s) => s.id !== id), localPaths })
  return { ok: true }
}

/**
 * 给某个服务加一个模型。
 *
 * 内置服务 → 记进 config.extraModels[id]（额外槽位）；
 * 自定义服务 → 记进它自己的 models 数组（成为它的正式模型槽）。
 * 两边都顺手把路径写进 localPaths，用户一次填完不用再点。
 */
export function addModel(serviceId, { name = '', path = '' } = {}) {
  const id = String(serviceId || '')
  if (!id) throw new Error('要指定哪个服务')
  const cfg = loadConfig()
  const label = String(name || '').trim() || '我的模型'
  const p = String(path || '').trim()
  const list = customServices()
  const i = list.findIndex((s) => s.id === id)

  let key
  if (i >= 0) {
    const used = new Set((list[i].models || []).map((m) => String(m.key)))
    let n = (list[i].models || []).length + 1
    key = `m${n}`
    while (used.has(key)) key = `m${++n}`
    list[i] = { ...list[i], models: [...(list[i].models || []), { key, label }] }
    saveConfig({ ...cfg, customServices: list })
  } else {
    if (!specOf(id)) throw new Error(`没有这个服务：${id}`)
    const extra = { ...(cfg?.extraModels || {}) }
    const arr = [...(Array.isArray(extra[id]) ? extra[id] : [])]
    const used = new Set(arr.map((m) => String(m.key)))
    let n = arr.length + 1
    key = `x${n}`
    while (used.has(key)) key = `x${++n}`
    arr.push({ key, label })
    extra[id] = arr
    saveConfig({ ...cfg, extraModels: extra })
  }
  if (p) setPath(id, key, p)
  return { key, label }
}

/** 删掉一个「自己加的模型」（模型槽和它的路径值一起清）。内置服务的固有模型槽不许删。 */
export function removeModel(serviceId, key) {
  const id = String(serviceId || '')
  const k = String(key || '')
  const cfg = loadConfig()
  const list = customServices()
  const i = list.findIndex((s) => s.id === id)
  if (i >= 0) {
    if (!(list[i].models || []).some((m) => m.key === k)) throw new Error('这个服务里没有这个模型')
    list[i] = { ...list[i], models: (list[i].models || []).filter((m) => m.key !== k) }
    saveConfig({ ...cfg, customServices: list })
  } else {
    const extra = { ...(cfg?.extraModels || {}) }
    const arr = Array.isArray(extra[id]) ? extra[id] : []
    if (!arr.some((m) => m.key === k)) throw new Error('这个服务里没有这个模型')
    const left = arr.filter((m) => m.key !== k)
    if (left.length) extra[id] = left
    else delete extra[id]
    saveConfig({ ...cfg, extraModels: extra })
  }
  setPath(id, k, '')
  return { ok: true }
}

export function specOf(id) {
  return SPECS[id] || ttsSpec(id) || customSpec(id)
}

/** 面板要列的全部服务 id。 */
export function allSpecIds() {
  const cfg = loadConfig()
  const tts = Object.entries(cfg?.tts?.providers || {})
    .filter(([, p]) => p?.kind === 'local-tts')
    .map(([id]) => id)
  return [...Object.keys(SPECS), ...tts, ...customServices().map((s) => s.id)]
}

// ------------------------------------------------------- ComfyUI 模型外挂目录

/** ComfyUI 认得的模型子目录名（yaml 里左侧那个 key）。 */
const COMFY_KEYS = new Set([
  'checkpoints',
  'diffusion_models',
  'loras',
  'vae',
  'text_encoders',
  'controlnet',
  'embeddings',
  'clip_vision',
  'model_patches',
])

/**
 * 读 ComfyUI 的 extra_model_paths.yaml，找出模型实际放在哪儿。
 *
 * 为什么非读不可：ComfyUI 允许把模型放到别的盘 —— 一个 base_path 加几行相对
 * 路径就能挂上去，本机就是这样（程序在 D:/ComfyUI，三十多 G 的权重在
 * F:/AI模型/ComfyUI）。不读它，界面上那四个模型按钮会全部指向
 * D:/ComfyUI/models/... 这些空目录，用户看到一排"文件夹不存在"，会以为是软件坏了。
 *
 * 解析只认两件事：顶格的 section 头（用来重置 base）和「base_path / 模型名: 相对路径」。
 * 别的行（注释、自定义 section 参数）一律跳过 —— 按 YAML 全集去解析要一个依赖，
 * 而这里只需要这两种行。
 *
 * 带 mtime+size 的进程内缓存：面板每次重画都会问路径，不缓存就会几十毫秒地重复读盘；
 * 缓存跟着 mtime 走，所以用户改了这个文件立刻生效。
 */
const comfyExtraCache = new Map()
function comfyExtra(home) {
  if (!home) return {}
  const file = join(home, 'extra_model_paths.yaml')
  let stamp = ''
  try {
    const st = statSync(file)
    stamp = `${st.mtimeMs}:${st.size}`
  } catch {
    return {}
  }
  const hit = comfyExtraCache.get(file)
  if (hit && hit.stamp === stamp) return hit.map
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return {}
  }
  const map = {}
  let base = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '').trimEnd()
    if (!line.trim() || /^\s*#/.test(line)) continue
    const m = /^(\s*)([A-Za-z_][\w]*)\s*:\s*(.*)$/.exec(line)
    if (!m) continue
    const indent = m[1].length
    const k = m[2]
    const v = String(m[3] || '')
      .trim()
      .replace(/^["']|["']$/g, '')
    if (!indent) {
      base = ''
      continue
    }
    if (k === 'base_path') {
      base = v
      continue
    }
    if (!base || !v || !COMFY_KEYS.has(k)) continue
    if (map[k]) continue
    const abs = isAbsolute(v) ? v : join(base, v)
    if (isDir(abs)) map[k] = abs
  }
  comfyExtraCache.set(file, { stamp, map })
  return map
}

// ---------------------------------------------------------------- 取值

function dig(obj, pathArr) {
  let cur = obj
  for (const k of pathArr) {
    if (!cur || typeof cur !== 'object') return ''
    cur = cur[k]
  }
  return typeof cur === 'string' ? cur.trim() : ''
}

/** 环境变量覆盖（自动化验收 / 多开）：MANJU_PATH_<ID>_<KEY>。 */
function envOf(id, key) {
  const name = `MANJU_PATH_${id}_${key}`.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase()
  return String(process.env[name] || '').trim()
}

/**
 * 每次现读配置。
 *
 * 不做进程内缓存：配置是随时能改的（设置页、别的模块的 patchConfig），
 * 缓存一旦落后就会出现「界面显示新路径、实际用的还是旧路径」这种最难查的 bug。
 * resolve() 只在拉起服务 / 拼命令行时调，不在每帧的热路径上，读一次 JSON 完全付得起。
 */
function cfgNow() {
  return loadConfig()
}

/**
 * 一个槽位现在实际生效的路径。空串 = 还没有，界面该提示去设。
 *
 * 顺序：环境变量 → 设置页填的 → 老配置字段 → 模型槽按 home/sub 推导。
 */
/**
 * 派生值注册表。
 *
 * 有些服务的默认位置不是「<home>/<sub>」拼出来的，而是要读系统里的东西才知道
 * （剪映的安装目录要在盘上找带 videoeditor.dll 的版本子目录，
 * 草稿目录要读 globalSetting）。那些逻辑属于它们自己的模块，
 * 不该搬进来；这里只留一个挂钩，由它们在 import 时注册。
 *
 * 为什么不直接 import：那些模块反过来 import 本文件，成环会在加载期就崩。
 */
const DERIVERS = new Map()

/** 注册一个服务的派生值函数：key → 默认路径（空字符串 = 没派生出来）。 */
export function registerDeriver(id, fn) {
  if (typeof fn === 'function') DERIVERS.set(String(id), fn)
}

/**
 * 只读「人工指定」的那一层：环境变量 → 配置 → legacy。
 *
 * 不走派生、不拼 <home>/<sub>。用于派生函数自己反查配置，
 * 否则 resolve → deriver → resolve 无限往下钻。
 */
export function rawPath(id, key) {
  const env = envOf(id, key)
  if (env) return env
  const cfg = cfgNow()
  const own = String(cfg?.localPaths?.[id]?.[key] || '').trim()
  if (own) return own
  const spec = specOf(id)
  const slot = key === 'home' ? spec?.home : (spec?.models || []).find((x) => x.key === key)
  if (slot?.legacy) {
    const old = dig(cfg, slot.legacy)
    if (old) return old
  }
  return ''
}

export function resolve(id, key) {
  const env = envOf(id, key)
  if (env) return env

  const cfg = cfgNow()
  const own = String(cfg?.localPaths?.[id]?.[key] || '').trim()
  if (own) return own

  const spec = specOf(id)
  if (!spec) return ''
  const slot = key === 'home' ? spec.home : (spec.models || []).find((x) => x.key === key)
  if (slot?.legacy) {
    const old = dig(cfg, slot.legacy)
    if (old) return old
  }

  // 派生值：比如剪映的安装目录/草稿目录是从系统里找出来的，不是拼出来的
  const derive = DERIVERS.get(String(id))
  if (derive) {
    const v = String(derive(key) || '').trim()
    if (v) return v
  }

  if (key === 'home') return ''
  // 模型槽：<home>/<sub>
  const home = resolve(id, 'home')
  if (!slot?.sub || !home) return ''
  const underHome = join(home, slot.sub)
  // ComfyUI 的模型经常不在本体目录里（extra_model_paths.yaml 指到别的盘）。
  // 本体目录里有就用本体的；没有就看外挂配置指到哪；都没有才回到推导值（界面会标"不存在"）。
  if (id === 'comfyui' && !isDir(underHome)) {
    const extra = comfyExtra(home)
    const relKey = slot.sub.replace(/^models\//, '')
    if (extra[relKey]) return trimSep(extra[relKey])
  }
  // 去尾分隔符：yaml 里常写 "checkpoints/" ，拼出来会带一个尾巴，
  // 界面上显示成 "...\checkpoints\" 看着像少了一层。
  return trimSep(underHome)
}

/** 去掉末尾的分隔符（C:\ 这种盘根保留）。 */
function trimSep(p) {
  const s = String(p || '')
  if (s.length <= 3) return s
  return s.replace(/[\\/]+$/, '')
}

/** 这个槽位的值是从哪来的（界面用它显示灰字来源）。 */
export function sourceOf(id, key) {
  if (envOf(id, key)) return 'env'
  const cfg = cfgNow()
  if (String(cfg?.localPaths?.[id]?.[key] || '').trim()) return 'config'
  const spec = specOf(id)
  const slot = key === 'home' ? spec?.home : (spec?.models || []).find((x) => x.key === key)
  if (slot?.legacy && dig(cfg, slot.legacy)) return 'legacy'
  return resolve(id, key) ? 'derived' : ''
}

/**
 * 列一个服务的全部路径槽位 —— 设置页直接用这个渲染按钮。
 *
 * 槽位数量 = 1（自定义路径）+ models.length（模型路径），
 * 所以「这个服务有几个模型就几个模型路径按钮」是数据驱动的，界面不用判断。
 */
export function slotsFor(id) {
  const spec = specOf(id)
  if (!spec) return []
  const out = []
  const homeVal = resolve(id, 'home')
  out.push({
    service: id,
    key: 'home',
    label: spec.home?.label || '安装目录',
    hint: spec.home?.hint || '',
    value: homeVal,
    from: sourceOf(id, 'home'),
    exists: Boolean(homeVal) && isDir(homeVal),
  })
  const models = [...(spec.models || []), ...extraModelsOf(id)]
  for (const m of models) {
    const val = resolve(id, m.key)
    out.push({
      service: id,
      key: m.key,
      label: m.label,
      // sub 只有内置服务的固有槽位才有；用户自己加的模型没有推导规则，提示直说
      // spec 里写了 hint 就用它的 —— 剪映草稿/字体目录没有 sub，不说明白用户不知道该填什么
      hint: m.hint || (m.sub ? `默认 <安装目录>/${m.sub}` : m.extra ? '你自己加的模型路径' : ''),
      value: val,
      from: sourceOf(id, m.key),
      exists: Boolean(val) && isDir(val),
      // 用户自己加的才允许删（内置固有槽位删了软件就坏了）
      removable: Boolean(m.extra) || Boolean(spec.custom),
      fixed: !(Boolean(m.extra) || Boolean(spec.custom)),
    })
  }
  return out
}

/**
 * 写一个槽位。空串 = 清掉，回到自动推导。
 *
 * 这里**不能**用 patchConfig：它的 deepMerge 只会覆盖和新增，删不掉键 ——
 * 传 { localPaths: { x: {} } } 进去，x 原来的值会被原样保下来，
 * 于是「清空路径」看起来点了没反应。所以整份配置读出来、改完、整份写回。
 */
export function setPath(id, key, value) {
  const v = String(value ?? '').trim()
  const cfg = loadConfig()
  const all = { ...(cfg?.localPaths || {}) }
  const b = { ...(all[id] || {}) }
  if (v) b[key] = v
  else delete b[key]
  if (Object.keys(b).length) all[id] = b
  else delete all[id]
  saveConfig({ ...cfg, localPaths: all })
  return { ok: true, value: v }
}

// ---------------------------------------------------------------- 扫描

/** 现在有哪些盘。Windows 按盘符探，其它系统只有根。 */
/**
 * 「哪几个 python 可能装了 yaml」的候选表。
 *
 * 原来 account-channels / cline / workbuddy 各自抄了一份，里面还带着
 * C:/Python315、E:/python 这种本机路径 —— 换台机器就一条都命中不了。
 * 这里统一成：PATH 上的几个 → 设置里填的 → 标准安装位置 → dsh 自带运行时。
 * 调用方仍然要逐个 execFileSync 验（能 import yaml 才算），这里只负责给候选。
 */
export function pythonCandidates() {
  const cands = [
    { exe: 'python', args: [] },
    { exe: 'python3', args: [] },
    { exe: 'py', args: ['-3'] },
  ]
  const home = resolve('python', 'home')
  if (home) cands.push({ exe: join(home, 'python.exe'), args: [] })
  // 标准安装位置（不同版本号各试一下；没装的 existsSync 会挡掉）
  const bases = [
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Programs', 'Python') : '',
    process.env.ProgramFiles ? join(process.env.ProgramFiles, 'Python') : '',
    'C:\\',
  ].filter(Boolean)
  for (const base of bases) {
    for (const v of ['315', '314', '313', '312', '311', '310']) {
      const p = join(base, `Python${v}`, 'python.exe')
      if (isFile(p)) cands.push({ exe: p, args: [] })
    }
    // C:\Python315 这种直接装在盘根的风格（旧版安装器的默认）
    if (base === 'C:\\') {
      for (const v of ['315', '314', '313', '312', '311', '310']) {
        const p = join(base, `Python${v}`, 'python.exe')
        if (isFile(p)) cands.push({ exe: p, args: [] })
      }
    }
  }
  // dsh 自带运行时（装 python-docx 那套，通常也带 PyYAML）
  try {
    const root = join(process.env.USERPROFILE || process.env.HOME || '', '.dsh', 'dsh-runtimes')
    if (isDir(root)) {
      for (const d of readdirSync(root)) {
        const p = join(root, d, 'dependencies', 'python', 'python.exe')
        if (isFile(p)) cands.push({ exe: p, args: [] })
      }
    }
  } catch { /* 列不出来就算了，还有别的候选 */ }
  return cands
}

export function drives() {
  if (!isWin) return ['/']
  const out = []
  for (let c = 67; c <= 90; c++) {
    const p = String.fromCharCode(c) + ':\\'
    if (isDir(p)) out.push(p)
  }
  return out
}

/** 扫进去纯属浪费时间的目录名。 */
const SKIP = new Set([
  'windows', 'windows.old', '$recycle.bin', 'system volume information', 'programdata',
  'appdata', 'node_modules', '.git', '.cache', '__pycache__', 'recovery', 'perflogs',
  'temp', 'tmp', 'onedrivetemp', 'inetcache', 'packages', 'winsxs', 'driverstore',
  'installer', 'servicing', 'assembly',
])

function skipWhole(dir) {
  const low = dir.toLowerCase()
  return (
    low.includes('\\windows\\') ||
    low.endsWith('\\windows') ||
    low.includes('\\$recycle.bin') ||
    low.includes('\\system volume information') ||
    low.includes('\\program files\\windowsapps')
  )
}

function listDirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !SKIP.has(d.name.toLowerCase()))
      .map((d) => join(dir, d.name))
  } catch {
    return []
  }
}

const yieldTick = () => new Promise((r) => setImmediate(r))

/**
 * 扫全部服务：从所有盘根广度优先走一遍，同时认所有服务。
 *
 * 为什么不一个服务扫一遍：全盘走一遍已经够慢，走十几遍就是十几倍。
 * 深度默认 4 —— 覆盖「D:\AI模型\TTS\CosyVoice2」这种常见层数，再深不是正常人的放法。
 * 时间预算默认 60 秒，超了就带着已找到的结果返回，界面显示「只扫了一部分」。
 */
export async function scanAll({ maxDepth = 4, budgetMs = 60000, onProgress = null, ids = null } = {}) {
  const wanted = (ids && ids.length ? ids : allSpecIds()).filter((id) => specOf(id))
  const t0 = Date.now()
  const hits = new Map()
  for (const id of wanted) hits.set(id, [])

  // 预先算好每个服务的名字表，避免在内层循环里反复调 specOf
  const table = wanted.map((id) => {
    const spec = specOf(id)
    return {
      id,
      home: spec.home || null,
      models: (spec.models || []).map((m) => ({ key: m.key, names: m.names || [], validate: m.validate || null })),
    }
  })

  let scanned = 0
  let timedOut = false
  let frontier = drives().map((r) => ({ dir: r, depth: 0 }))

  while (frontier.length) {
    if (Date.now() - t0 > budgetMs) {
      timedOut = true
      break
    }
    const next = []
    for (const node of frontier) {
      if (skipWhole(node.dir)) continue
      for (const kid of listDirs(node.dir)) {
        scanned += 1
        const name = kid.split(/[\\/]/).pop() || ''
        for (const t of table) {
          if (t.home && (t.home.names || []).some((re) => re.test(name))) {
            if (!t.home.validate || t.home.validate(kid)) {
              hits.get(t.id).push({ key: 'home', value: kid, score: 100 - node.depth })
            }
          }
          for (const m of t.models) {
            if (!m.names.length) continue
            if (!m.names.some((re) => re.test(name))) continue
            if (m.validate && !m.validate(kid)) continue
            hits.get(t.id).push({ key: m.key, value: kid, score: 60 - node.depth })
          }
        }
        if (node.depth + 1 < maxDepth) next.push({ dir: kid, depth: node.depth + 1 })
      }
    }
    if (onProgress) onProgress({ scanned, found: [...hits.values()].reduce((n, v) => n + v.length, 0) })
    await yieldTick()
    frontier = next
  }

  const results = {}
  for (const [id, arr] of hits) {
    // 同一槽位只留分最高的那条（越靠近盘根越可能是真正的安装位置）
    const best = new Map()
    for (const f of arr) {
      const cur = best.get(f.key)
      if (!cur || f.score > cur.score) best.set(f.key, f)
    }
    // 权重目录不可能是安装目录本身 —— 同名目录在盘上到处都是，这一条挡住最常见的误判
    const home = best.get('home')?.value || ''
    for (const [k, v] of best) {
      if (k !== 'home' && home && v.value === home) best.delete(k)
    }
    // 同一个键有多条命中时，落在安装目录里的那条天然更可信（权重就在程序旁边）。
    // 只有一条命中的情况走不到这里，所以 FramePack 那种「程序在 D:、权重在 F:」照样能选中。
    if (home) {
      // 注意这里的 [k] 是**槽位键**（home/checkpoints/…），不是服务 id；
      // 写成 [id] 会把别的服务的命中塞进本服务的槽位，出现 edge0.python 这种鬼键。
      for (const k of [...best.keys()]) {
        if (k === 'home') continue
        const inner = (hits.get(id) || [])
          .filter((f) => f.key === k && f.value && insideDir(home, f.value))
          .sort((a, b) => b.score - a.score)[0]
        const bestRow = best.get(k)
        if (inner && (!bestRow || !insideDir(home, bestRow.value))) best.set(k, inner)
      }
    }
    if (best.size) results[id] = Object.fromEntries([...best].map(([k, v]) => [k, v.value]))
  }
  return { scanned, timedOut, ms: Date.now() - t0, results }
}

/** 只扫一个服务（结果形状和 scanAll 一样，方便共用调用方）。 */
export async function scanService(id, opts = {}) {
  const r = await scanAll({ ...opts, ids: [id] })
  return { ...r, results: r.results[id] || {} }
}

/**
 * 把扫描结果写进配置。
 *
 * 默认**不覆盖**已经填好的值 —— 扫描是「帮没填的人填上」，不是「把填好的改掉」。
 * overwrite 只在用户明确点了「用扫描结果覆盖」时才为 true。
 */
export function applyScan(results, { overwrite = false } = {}) {
  const cfg = loadConfig()
  const cur = { ...(cfg?.localPaths || {}) }
  const written = []
  for (const [id, slots] of Object.entries(results || {})) {
    const b = { ...(cur[id] || {}) }
    for (const [key, value] of Object.entries(slots || {})) {
      if (!value) continue
      if (b[key] && !overwrite) continue
      b[key] = value
      written.push({ id, key, value })
    }
    cur[id] = b
  }
  if (written.length) patchConfig({ localPaths: cur })
  return { written }
}

/** 还没配安装目录的服务（界面据此提醒「先设路径」）。 */
export function missingHomes() {
  const out = []
  for (const id of allSpecIds()) {
    if (!specOf(id)?.home) continue
    if (!resolve(id, 'home')) out.push(id)
  }
  return out
}

export { isDir, isFile, dig }
