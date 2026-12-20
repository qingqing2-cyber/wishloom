/**
 * 漫剧工坊 —— 配音（多通道）
 *
 * 和生图一样，每家一条通道，配置在 config.json 的 tts.providers 里，tts.active 决定用谁。
 *
 *   edge         本地 python + edge-tts，免费、离线，音色偏机械
 *   openai-speech  OpenAI 兼容的 /audio/speech（硅基流动 CosyVoice2 走这条）
 *   doubao-speech  火山 openspeech /tts/create，一句 prompt 同时出台词和音效
 *   dashscope-tts  阿里百炼 qwen-tts，返回音频 URL 再下载
 *   minimax-tts    MiniMax /t2a_v2，返回 hex 音频
 *
 * edge 需要 python（装在 DSH runtime 里），检测顺序：
 *   1. 配置里的 pythonPath
 *   2. 环境变量 MANJU_PYTHON
 *   3. DSH runtime python（本机已知路径）
 *   4. PATH 上的 python / python3
 */

import { spawn } from 'node:child_process'
import { synthesizeGsv } from './gpt-sovits.js'
import * as localTts from './local-tts.js'
import fs from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { loadConfig, saveConfig } from './store.js'
import { resolve as resolveLocal } from './local-paths.js'
import { cloudTts, cloudTtsProbeCached } from './cloudt4.js'
import { keysOf, withKeyRotation } from './multi-key.js'

/**
 * edge / MOSS 用的 python，全部从「设置 → 开发者 → 本地服务」推，不再写死 Administrator。
 * 顺序：配置里的 pythonPath → MANJU_PYTHON → 设置里选的 python → dsh 自带运行时 → PATH 上的 python。
 */
function candidatePythons() {
  const list = []
  const home = resolveLocal('python', 'home')
  if (home) list.push(path.join(home, 'python.exe'))
  list.push(path.join(os.homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'))
  list.push('python')
  return list
}

/** 老代码里 tts.VOICES 还在用，留一个 edge 的音色表兜底。 */
export const VOICES = [
  { id: 'zh-CN-YunxiNeural', label: '云希·少年感', gender: '男' },
  { id: 'zh-CN-YunjianNeural', label: '云健·浑厚', gender: '男' },
  { id: 'zh-CN-YunyangNeural', label: '云扬·播音腔', gender: '男' },
  { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓·温柔', gender: '女' },
  { id: 'zh-CN-XiaoyiNeural', label: '晓伊·活泼', gender: '女' },
]

/**
 * 这几个音色在微软那边已经下线了 —— 实测 `edge_tts` 对它们返回 0 字节的
 * `NoAudioReceived`，但命令行不报错、文件照样建出来。2026-11-02 逐个探过：
 * Yunye / Xiaochen / Xiaohan / Xiaomeng / Xiaomo 全部拿不到音频。
 * 别加回来，除非重新探到有声音。
 */
export const EDGE_DEAD_VOICES = [
  'zh-CN-YunyeNeural',
  'zh-CN-XiaochenNeural',
  'zh-CN-XiaohanNeural',
  'zh-CN-XiaomengNeural',
  'zh-CN-XiaomoNeural',
]

/** 音色是不是拿不到声音（目前只有 edge 需要这个判断）。 */
export function isDeadVoice(voiceId) {
  return EDGE_DEAD_VOICES.includes(String(voiceId || ''))
}

let cachedPython = null

// ==================================================================== 通道信息

/** 当前配置里所有配音通道（给设置页渲染用）。 */
export function listTtsProviders() {
  const cfg = loadConfig()
  return Object.entries(cfg.tts.providers ?? {}).map(([id, p]) => ({
    id,
    label: p.label,
    kind: p.kind,
    // 豆包要 appId + apiKey 两样齐全才算就绪，缺一样调用必 401。
    // 本地通道（edge / gpt-sovits）不需要 key，直接算就绪；
    // local-tts（CosyVoice2 / IndexTTS2）是「自己起服务」的，要真探到服务在跑才算就绪。
    ready: p.kind === 'moss-voicegen'
      ? (existsSync(String(p.cliPath || '')) && existsSync(String(p.ggufPath || '')))
      : p.kind === 'cloud-tts'
        ? Boolean(cloudTtsProbeCached(p.profile || 'auto')?.online) || (p.profile || 'auto') === 'auto'
        : (['edge', 'gpt-sovits'].includes(p.kind)
          || (p.kind === 'local-tts' ? Boolean(p.ready) : (keysOf(p).length > 0 && (p.kind !== 'doubao-speech' || Boolean(p.appId))))),
    note: p.note ?? '',
    docs: p.docs ?? '',
    voices: p.voices ?? [],
    defaultVoice: p.defaultVoice ?? '',
    model: p.model ?? '',
    baseUrl: p.baseUrl ?? '',
    // 需要额外鉴权字段的通道（现在只有豆包的 App ID）要把字段名告诉界面
    extraKey: p.kind === 'doubao-speech' ? 'appId' : '',
    appId: p.appId ?? '',
    // MOSS 那几个路径要在设置页能改，换台机器不用去翻 config.json
    cliPath: p.cliPath ?? '',
    cliPathCpu: p.cliPathCpu ?? '',
    ggufPath: p.ggufPath ?? '',
    cudaBin: p.cudaBin ?? '',
    instruct: p.instruct ?? '',
    lockVoice: Boolean(p.lockVoice),
    lockProvider: p.lockProvider ?? '',
    active: cfg.tts.active === id,
  }))
}

/** 某个通道的音色表；不传就用当前通道。 */
export function listVoices(providerId) {
  const cfg = loadConfig()
  const id = providerId || cfg.tts.active
  const p = cfg.tts.providers?.[id]
  return p?.voices ?? []
}

/**
 * 从服务商拉一次音色清单，拉到的并进 config（按 id 去重）。
 *
 * 目前只有智谱 CogTTS 有清单接口（GET /paas/v4/voice/list）；其它通道的音色
 * 是写死的枚举，没有可拉的东西，直接回 ok:false 说明情况，不要假装拉到了。
 * 拉取失败不影响使用 —— 配置里那份清单照样能用，模型挑清单外的 id 也照传
 * （见 resolveVoice 的 pickFrom）。
 */
export async function fetchVoiceList(providerId) {
  const cfg = loadConfig()
  const id = providerId || cfg.tts.active
  const p = cfg.tts.providers?.[id]
  if (!p) throw new Error(`没有这个配音通道：${id}`)
  if (p.kind === 'moss-voicegen') {
    return {
      ok: false,
      added: 0,
      total: p.voices?.length ?? 0,
      error: 'MOSS 没有音色清单：音色是拿一句文字描述现场造出来的，不存 id。要固定音色就先用它生成一条声音源，再打开「锁定音色」。',
    }
  }
  if (p.kind !== 'zhipu-tts') {
    return { ok: false, added: 0, total: (p.voices ?? []).length, error: '这个通道的音色是固定枚举，没有清单接口；需要新音色请直接编辑配置里的 voices。' }
  }
  if (!keysOf(p).length) return { ok: false, added: 0, total: (p.voices ?? []).length, error: '这个通道还没填 Key，拉不了音色清单。' }

  const base = String(p.baseUrl || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/+$/, '')
  // 多 Key 轮换：额度类错误自动换下一把（每把 key 只拼成单行 header）。
  const txt = await ttsWithKeys(p, async (pp) => {
    const res = await fetch(`${base}/voice/list`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${pp.apiKey}` },
      signal: AbortSignal.timeout(30000),
    })
    const body = await res.text()
    if (!res.ok) {
      throw new Error(`智谱返回 ${res.status}：${body.slice(0, 300)}`)
    }
    return body
  })
  let data
  try {
    data = JSON.parse(txt)
  } catch {
    throw new Error(`智谱返回的不是合法 JSON：${txt.slice(0, 300)}`)
  }
  const raw = Array.isArray(data) ? data : (data.data ?? data.voices ?? data.list ?? [])
  if (!Array.isArray(raw) || !raw.length) {
    return { ok: false, added: 0, total: (p.voices ?? []).length, error: '接口通了但没返回音色（可能这个账号还没开通 CogTTS）。' }
  }
  const picked = raw.map((v) => {
    const vid = String(v.voice ?? v.id ?? v.voice_id ?? '').trim()
    if (!vid) return null
    const label = String(v.name ?? v.label ?? v.voice_name ?? vid).trim()
    const g = String(v.gender ?? v.sex ?? '')
    return { id: vid, label, gender: /女|female|f$/i.test(g) ? '女' : /男|male|m$/i.test(g) ? '男' : '' }
  }).filter(Boolean)

  // 写回配置：已有的按 id 覆盖 label/gender，新的追加
  const cur = loadConfig()
  const prov = cur.tts.providers[id]
  const byId = new Map((prov.voices ?? []).map((v) => [v.id, v]))
  for (const v of picked) byId.set(v.id, { ...(byId.get(v.id) || {}), ...v })
  const before = (prov.voices ?? []).length
  prov.voices = [...byId.values()]
  saveConfig(cur)
  return { ok: true, added: prov.voices.length - before, total: prov.voices.length }
}

/**
 * 角色 → 音色。
 *
 * 优先级（从高到低）：
 *   1. 镜头/台词上显式写的 voice（人工改过）
 *   2. 角色卡上的 voiceProfile —— 音色只有这一处数据源
 *      （多形态角色由调用方按「这一镜选了哪个形态」取对那张卡，见 voiceProfilesOf）
 *   3. 本地克隆通道按角色名找参考音频
 *   4. 按性别稳定地挑一个
 *   5. 通道默认音色（只是兜底，界面上不再暴露）
 */
export function resolveVoice({ providerId, who, explicit, genderMap, voiceProfiles } = {}) {
  const cfg = loadConfig()
  const id = providerId || cfg.tts.active
  const p = cfg.tts.providers?.[id]
  if (!p) return ''

  if (explicit) return explicit

  /**
   * 采用角色卡上记的音色 id。
   *
   * 清单只是「提示」，不是白名单 —— 服务商的音色远多于我们配置里写的那几个，
   * 模型挑了个清单外的 id 也要照传（传错了让服务商自己报错，比悄悄换成
   * 另一个声音更容易发现）。唯一会丢的情况是「明显属于别的通道」：
   * voiceProfile.voicePool 记着这条音色是在哪个通道挑的，跟当前通道对不上
   * 就说明是换通道留下的旧 id，退回下面的性别兜底。
   */
  const pickFrom = (matched, pool) => {
    if (!matched) return ''
    if (isDeadVoice(matched)) return ''
    if (pool && pool !== id) return ''
    return matched
  }

  // 2) 角色卡上的 AI 音色设定
  const prof = who ? voiceProfiles?.[who] : null
  const fromProf = pickFrom(prof?.matchedVoice, prof?.voicePool)
  if (fromProf) return fromProf

  // 3) 本地克隆类通道（gpt-sovits / cosyvoice2 / indextts2）的音色 id 就是
  //      角色名 —— 参考音频按 `refs/<角色名>.wav` 命名，这是这几家的共同约定。
  //      它们配置里没有 voices 列表（音色是用户自己放的文件），走不到下面两步，
  //      所以在这里直接把 who 当音色 id 交下去。
  if (who && (p.kind === 'local-tts' || p.kind === 'gpt-sovits')) return who

  // 4) 没配过就按性别从音色表里稳定地挑一个
  const g = who ? genderMap?.[who] : ''
  if (g) {
    const same = (p.voices ?? []).filter((v) => v.gender === g && !isDeadVoice(v.id))
    if (same.length) {
      let h = 0
      for (const ch of String(who)) h = (h * 31 + ch.codePointAt(0)) % 997
      return same[h % same.length].id
    }
  }

  return p.defaultVoice ?? p.voices?.[0]?.id ?? ''
}

/**
 * 从大纲角色卡里猜性别：角色卡没有 gender 字段，只能从 look / voice 的中文描述里读。
 * 返回 { 小满: '女', 阿川: '男' }，猜不出来的不放进表里。
 */
export function buildGenderMap(characters) {
  const out = {}
  for (const c of characters ?? []) {
    if (!c?.name) continue
    const text = `${c.look ?? ''} ${c.voice ?? ''} ${c.role ?? ''}`
    // 中文里「女/男」这两个字不一定出现（「18岁少年」「17岁少女」就没有），
    // 所以先按女性词表匹配，再按男性词表，都不中就留空由调用方回落到默认音色。
    if (/女|少女|姑娘|女孩|妈妈|母亲|姐姐|妹妹|阿姨|奶奶|少女感/.test(text)) out[c.name] = '女'
    else if (/男|少年|男孩|男生|大叔|父亲|爸爸|哥哥|弟弟|叔叔|爷爷|青年男子/.test(text)) out[c.name] = '男'
  }
  return out
}

// ==================================================================== 合成

// ==================================================================== MOSS（本地）
/**
 * MOSS-VoiceGenerator —— 本机 audio.cpp 编出来的 audiocpp_cli。
 *
 * 它和别的通道不一样：没有「音色 id」，只有一个文字描述（instruct）。
 * 同一句描述 + 同一句台词，出来的声音是固定的；**换一句台词音色就会漂**，
 * 这是模型本身的限制（官方文档：长文分段时音色不跨块保持）。
 * 所以要稳定音色，就用它造一条参考录音（声音源），再交给克隆通道。
 */

/** CUDA 运行时 DLL 在 bin\x64，不在 bin —— 不加进 PATH 会静默退出、什么都不打印。 */
/** CUDA 运行时默认位置：按环境变量推，不写死版本号（版本一升就失效）。 */
function defaultCudaBin() {
  for (const r of [process.env.CUDA_PATH, process.env.CUDA_HOME]) {
    if (!r) continue
    const p = path.join(r, 'bin', 'x64')
    if (existsSync(p)) return p
  }
  return ''
}

function mossEnv(p) {
  const env = { ...process.env }
  const bin = String(p.cudaBin || '').trim() || defaultCudaBin()
  const parts = String(env.PATH || '').split(path.delimiter).filter(Boolean)
  if (bin && !parts.includes(bin)) parts.unshift(bin)
  env.PATH = parts.join(path.delimiter)
  return env
}

/** 优先显卡版；没有就退 CPU 版。 */
function mossPickExe(p, useCpu) {
  const cuda = String(p.cliPath || '').trim()
  const cpu = String(p.cliPathCpu || '').trim()
  if (!useCpu && cuda && existsSync(cuda)) return cuda
  if (cpu && existsSync(cpu)) return cpu
  if (cuda && existsSync(cuda)) return cuda
  throw new Error('找不到 audiocpp_cli.exe，到设置里把 MOSS 的 exe 路径填对')
}

function mossRun(exe, args, { env, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env, windowsHide: true })
    let out = ''
    let err = ''
    const onAbort = () => { try { child.kill() } catch { /* 已经退了 */ } }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    child.stdout?.on('data', (d) => { out += String(d) })
    child.stderr?.on('data', (d) => { err += String(d) })
    child.on('error', (e) => {
      signal?.removeEventListener?.('abort', onAbort)
      reject(e)
    })
    child.on('close', (code) => {
      signal?.removeEventListener?.('abort', onAbort)
      if (code === 0) return resolve({ out, err })
      const tail = (err || out || '').trim().slice(-400)
      reject(new Error(`MOSS 退出码 ${code}：${tail || '没有任何输出（多半是没把 CUDA 的 bin\\x64 加进 PATH）'}`))
    })
  })
}

function mossArgs(p, { instruct, text, outPath, batchFile, outDir }) {
  const args = ['--family', 'moss_voicegen', '--model', String(p.ggufPath || '').trim(), '--task', 'vdes']
  args.push('--backend', p.useGpu === false ? 'cpu' : 'cuda')
  args.push('--threads', String(Number(p.threads) || 8))
  const desc = String(instruct || p.instruct || '').trim()
  if (desc) args.push('--request-option', `instruct=${desc}`)
  if (batchFile) {
    args.push('--batch-text-file', batchFile, '--out-dir', outDir)
  } else {
    args.push('--text', String(text ?? ''), '--language', 'Chinese', '--out', outPath)
  }
  return args
}

/**
 * 一批句子一次念完（一次加载 4 GB 模型，别一句起一个进程）。
 * 返回和 lines 一一对应的 wav 绝对路径；没念出来的位置给空串。
 */
export async function mossBatchLines({ providerId, lines, instruct, outDir, signal } = {}) {
  const cfg = loadConfig()
  const id = providerId || cfg.tts.active
  const p = cfg.tts.providers?.[id]
  if (!p || p.kind !== 'moss-voicegen') throw new Error(`不是 MOSS 通道：${id}`)
  const list = (lines || []).map((t) => String(t ?? '').trim())
  if (!list.length) return []
  await fs.mkdir(outDir, { recursive: true })
  const txt = path.join(outDir, '..', `moss-lines-${Date.now()}.txt`)
  await fs.writeFile(txt, list.join('\n'), 'utf8')
  try {
    await mossRun(mossPickExe(p, false), mossArgs(p, { instruct, batchFile: txt, outDir }), { env: mossEnv(p), signal })
  } finally {
    await fs.unlink(txt).catch(() => {})
  }
  const outs = []
  for (let i = 1; i <= list.length; i++) {
    const f = path.join(outDir, `line_${i}.wav`)
    const st = await fs.stat(f).catch(() => null)
    outs.push(st && st.size > 500 ? f : '')
  }
  return outs
}

/** 念一句。显卡版没出音频就退到 CPU 版（信号已取消就不再退）。 */
async function mossOne(p, { text, instruct, outPath, signal }) {
  const attempt = async (useCpu) => {
    const exe = mossPickExe(p, useCpu)
    await mossRun(exe, mossArgs(p, { instruct, text, outPath }), { env: mossEnv(p), signal })
    const st = await fs.stat(outPath).catch(() => null)
    if (!st || st.size < 500) throw new Error('MOSS 没有产出音频')
  }
  try {
    await attempt(false)
  } catch (e) {
    if (signal?.aborted) throw e
    if (!String(p.cliPathCpu || '').trim()) throw e
    await attempt(true)
  }
}

/** 「锁定音色」转给哪个克隆通道：配置里指定的，否则挑第一个本地克隆通道。 */
function lockTarget(p, selfId) {
  const cfg = loadConfig()
  const pick = String(p.lockProvider || '').trim()
  if (pick && pick !== selfId && cfg.tts.providers?.[pick]) return pick
  const clone = Object.entries(cfg.tts.providers ?? {})
    .find(([id, q]) => id !== selfId && (q.kind === 'gpt-sovits' || q.kind === 'local-tts'))
  return clone ? clone[0] : ''
}

/**
 * 合成一段语音到 outPath。
 * @param {object} o
 * @param {string} o.text      要念的文本（豆包通道直接当 text_prompt 用）
 * @param {string} [o.voice]   音色 id；豆包忽略
 * @param {string} [o.provider] 通道 id，缺省用 tts.active
 * @param {string} [o.rate]    语速，如 '-5%'
 */
export async function synthesize({ text, voice, provider, rate, pitch, volume, outPath, signal, onWarn, refAudio, refText, emotion }) {
  if (!text || !text.trim()) throw new Error('要念的文本是空的')
  const cfg = loadConfig()
  const id = provider || cfg.tts.active
  const p = cfg.tts.providers?.[id]
  if (!p) throw new Error(`没有这个配音通道：${id}`)

  const v = voice || p.defaultVoice || ''
  const speed = rateToSpeed(rate ?? cfg.tts.rate)

  await fs.mkdir(path.dirname(outPath), { recursive: true })

  if (p.kind === 'gpt-sovits') {
    // 本地音色克隆：`v` 是 resolveVoice 选出来的音色 id（角色名或文件名），
    // 它对应「配音参考音频」目录里的一个音频 —— 一个角色一个音色就是这么来的。
    const r = await synthesizeGsv({ text, voiceId: v, refAudio: refAudio || p.refAudio, refText: refText ?? p.refText, refLang: p.refLang, signal })
    await fs.writeFile(outPath, r.buffer)
    if (r.warnings?.length) onWarn?.(r.warnings)
  } else if (p.kind === 'local-tts') {
    // 自己起服务的本地 TTS（CosyVoice2 / IndexTTS2）：协议统一，走一份客户端。
    // 音色仍然是「角色名 = refDir 下的文件名」，和 GPT-SoVITS 同一套约定。
    const buf = await localTts.synthesize(id, {
      text, voiceId: v, speed, signal,
      // 语气：能控情绪的通道会用它；服务端不认识这个字段会忽略，不会报错
      emotion: String(emotion || '').trim(),
      // 角色卡「声音源」传进来的参考音频优先；没传就保持原行为（按角色名去 refDir 找）
      ...(refAudio ? { refAudio } : {}),
      ...(refText !== undefined ? { refText } : {}),
    })
    await fs.writeFile(outPath, buf)
  } else if (p.kind === 'cloud-tts') {
    // 云端 T4 的 VoxCPM2 / IndexTTS2（2026-11-26 新增）：与 local-tts 同一套协议，
  // 但跑在 Kaggle T4 上、走隧道；profile='auto' 时两台轮转。
    // refAudio 解析顺序：调用方给的本地文件 > 角色音色 id（=refDir 下文件名）。
    const refDir = resolveLocal('refs', 'home')
    let refFile = refAudio || ''
    if (!refFile && v) {
      const cand = path.join(refDir, `${v}.wav`)
      if (existsSync(cand)) refFile = cand
    }
    const r = await cloudTts({
      text,
      model: p.ttsModel || 'voxcpm',
      refAudio: refFile,
      refText: refText !== undefined ? refText : '',
      emotion: String(emotion || '').trim(),
      profile: p.profile || 'auto',
      outPath,
      signal,
    })
    void r  } else if (p.kind === 'edge') {
    await edgeSynthesize({ text, voice: v, rate: rate ?? cfg.tts.rate, pitch, volume, outPath, signal })
  } else if (p.kind === 'openai-speech') {
    const buf = await openaiSpeech(p, { text, voice: v, speed, signal })
    await fs.writeFile(outPath, buf)
  } else if (p.kind === 'doubao-speech') {
    const buf = await doubaoSpeech(p, { text, speed, signal })
    await fs.writeFile(outPath, buf)
  } else if (p.kind === 'dashscope-tts') {
    const buf = await dashscopeTts(p, { text, voice: v, signal })
    await fs.writeFile(outPath, buf)
  } else if (p.kind === 'minimax-tts') {
    const buf = await minimaxTts(p, { text, voice: v, speed, signal })
    await fs.writeFile(outPath, buf)
  } else if (p.kind === 'zhipu-tts') {
    const buf = await zhipuTts(p, { text, voice: v, signal })
    await fs.writeFile(outPath, buf)
  } else if (p.kind === 'moss-voicegen') {
    // 「锁定音色」：MOSS 自己不保证跨句音色，开了就把正式配音转给克隆通道，
    // 用这个角色的声音源当参考音频（refAudio 由上层传进来）。
    const lock = lockTarget(p, id)
    if (p.lockVoice && lock) {
      await synthesize({ text, voice: '', provider: lock, rate, pitch, volume, outPath, signal, onWarn, refAudio, refText, emotion })
      return outPath
    }
    await mossOne(p, { text, instruct: v, outPath, signal })
  } else {
    throw new Error(`不认识的配音通道类型：${p.kind}`)
  }

  const st = await fs.stat(outPath).catch(() => null)
  if (!st || st.size < 500) throw new Error(`${p.label} 没有产出音频文件`)
  return outPath
}

/**
 * 「声音源」默认念的这句。克隆类通道（GPT-SoVITS / CosyVoice2 / IndexTTS2）
 * 要「音频 + 这段音频说的文字」配套，文字对不上就会出乱音，所以文本要固定住、跟着音频一起存。
 */
export const VOICE_SAMPLE_TEXT = '你好，这是一段用来给我克隆音色的参考录音。我会用平稳的语速，把这句话完整、清楚地念一遍，方便你听出我声音的特点。'

/**
 * 生成一条「声音源」：3-8 秒的参考录音，供克隆类通道配音时当 refAudio 用。
 * 本质就是 synthesize，但固定（或允许覆盖）一段适合当参考的文本，并把文本一并返回。
 * 注意：克隆类通道自己就需要参考音频，不能用它来生成声音源（会死循环），
 * 这个判断放在调用方 core/project-flow.js 的 generateCharacterVoiceSample 里。
 */
export async function generateVoiceSample({ text, voice, provider, outPath, signal, onWarn } = {}) {
  const sample = String(text || '').trim() || VOICE_SAMPLE_TEXT
  await synthesize({ text: sample, voice, provider, outPath, signal, onWarn })
  return { path: outPath, text: sample }
}

/**
 * MiniMax「按描述生成音色」（Voice Design）。
 *
 * 官方接口 POST /voice_design，参数是 prompt（音色描述）+ preview_text（试听台词），
 * 返回 voice_id 和一段试听音频。这个 voice_id 就是 t2a_v2 的 voice_setting.voice_id
 * 能直接用的值，所以生成完可以先登记进通道的 voices 清单，配音时就能选到。
 *
 * 实测（2026-11-08）：只给 prompt 会报 2013 invalid params；prompt + preview_text
 * 两样齐了才过参数校验，卡在账号余额（1008 insufficient balance）——
 * 也就是说参数契约是对的，剩下只是额度问题，充好值就能用。
 * voice_design 走的是「生成型」额度（get_voice 里的 voice_generation 槽），
 * 和普通 TTS 的额度不是一回事，别拿普通合成的余额去判断它能不能用。
 */
export async function designVoice({ providerId, prompt, previewText, signal } = {}) {
  const cfg = loadConfig()
  const id = providerId || cfg.tts.active
  const p = cfg.tts.providers?.[id]
  if (!p) return { ok: false, detail: `没有这个配音通道：${id}` }
  if (String(p.kind || '') !== 'minimax-tts') {
    return { ok: false, detail: `${p.label || id} 不是 MiniMax 通道；「按描述生成音色」目前只有 MiniMax 支持。` }
  }
  if (!keysOf(p).length) return { ok: false, detail: `${p.label || id} 还没填 API Key。` }
  const desc = String(prompt || '').trim()
  if (!desc) return { ok: false, detail: '先写一句音色描述（年龄、性别、音色、语气、口音…）。' }
  const text = String(previewText || '').trim() || '你好，这是我的声音，听听合不合适。'
  const base = String(p.baseUrl || 'https://api.minimax.chat/v1').replace(/\/+$/, '')
  const QUOTA_DETAIL = 'MiniMax 余额不足。voice_design 是「生成型」额度，要去后台单独充值/买资源包，普通合成的余额不一定够。'

  try {
    return await ttsWithKeys(p, async (pp) => {
      let res
      let txt
      try {
        res = await fetch(`${base}/voice_design`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${pp.apiKey}`, 'content-type': 'application/json' },
          // 这两个字段就是实测能过校验的那一组；别擅自加 model，没验证过。
          body: JSON.stringify({ prompt: desc, preview_text: text }),
          signal: signal ?? AbortSignal.timeout(120000),
        })
        txt = await res.text()
      } catch (e) {
        const err = new Error(`连不上 MiniMax：${e.message}`)
        err.network = true
        throw err
      }
      let j = null
      try { j = JSON.parse(txt) } catch { throw new Error(`MiniMax 返回的不是合法 JSON：${txt.slice(0, 300)}`) }
      const sc = Number(j?.base_resp?.status_code ?? 0)
      const sm = String(j?.base_resp?.status_msg || '').trim()
      if (sc === 1008) {
        const e = new Error(QUOTA_DETAIL)
        e.code = 'QUOTA_EXHAUSTED'
        throw e
      }
      if (!res.ok) throw new Error(`MiniMax 返回 ${res.status}：${sm || txt.slice(0, 200)}`)
      if (sc === 1004) return { ok: false, detail: 'MiniMax 鉴权失败（1004）：Key 不对、或者这个账号没开通这个能力。' }
      if (sc === 2013) return { ok: false, detail: `MiniMax 参数校验没过（2013）：${sm || txt.slice(0, 200)}` }
      if (sc !== 0) return { ok: false, detail: `MiniMax 报错 ${sc}：${sm || txt.slice(0, 200)}` }
      const voiceId = String(j?.voice_id || '').trim()
      if (!voiceId) return { ok: false, detail: 'MiniMax 没返回 voice_id（可能这个账号还没开通 voice design）。' }
      return { ok: true, voiceId, trialAudio: String(j?.trial_audio || '').trim(), previewText: text }
    })
  } catch (e) {
    if (e?.network) return { ok: false, detail: e.message }
    if (e?.code === 'QUOTA_EXHAUSTED') return { ok: false, code: 'QUOTA_EXHAUSTED', detail: QUOTA_DETAIL }
    return { ok: false, detail: String(e?.message || e) }
  }
}

/** 把一个生成出来的音色登记进某个通道的 voices 清单（写 config，按 id 去重）。 */
export function registerDesignedVoice(providerId, { id, label, gender = '' } = {}) {
  const vid = String(id || '').trim()
  if (!vid) throw new Error('没有 voice_id，没法登记')
  const cur = loadConfig()
  const p = cur.tts.providers?.[providerId]
  if (!p) throw new Error(`没有这个配音通道：${providerId}`)
  const voices = Array.isArray(p.voices) ? p.voices : []
  const byId = new Map(voices.map((v) => [v.id, v]))
  byId.set(vid, {
    ...(byId.get(vid) || {}),
    id: vid,
    label: String(label || '').trim() || vid,
    gender: String(gender || ''),
  })
  p.voices = [...byId.values()]
  saveConfig(cur)
  return { ok: true, total: p.voices.length }
}

/** 试听某个音色：念一句短话，返回临时 mp3 路径。text 可覆盖样例台词（豆包要把音色描述写进去）。 */
export async function previewVoice(providerId, voiceId, { text } = {}) {
  const cfg = loadConfig()
  const id = providerId || cfg.tts.active
  const p = cfg.tts.providers?.[id]
  if (!p) return { ok: false, detail: `没有这个配音通道：${id}` }
  if (p.kind !== 'edge' && !keysOf(p).length) return { ok: false, detail: `${p.label} 还没填 API Key` }
  if (p.kind === 'doubao-speech' && !p.appId) return { ok: false, detail: `${p.label} 还没填 App ID（豆包要「应用 ID + Access Key」两样一起）` }
  const v = voiceId || p.defaultVoice || ''
  const out = path.join(os.tmpdir(), `manju-tts-preview-${Date.now()}.mp3`)
  try {
    await synthesize({
      text: text || '这句话用来试听，听听这个音色是什么味道。',
      voice: v,
      provider: id,
      outPath: out,
    })
    const st = await fs.stat(out)
    if (!st.size) throw new Error('没有产出音频')
    return { ok: true, path: out, voice: v }
  } catch (e) {
    return { ok: false, detail: e.message }
  }
}

/** 测试某个通道：念一句短句，写到临时文件。 */
export async function testTts(providerId) {
  const cfg = loadConfig()
  const id = providerId || cfg.tts.active
  const p = cfg.tts.providers?.[id]
  if (!p) return { ok: false, detail: `没有这个配音通道：${id}` }
  if (p.kind !== 'edge' && !keysOf(p).length) return { ok: false, detail: `${p.label} 还没填 API Key` }
  if (p.kind === 'doubao-speech' && !p.appId) return { ok: false, detail: `${p.label} 还没填 App ID（豆包要「应用 ID + Access Key」两样一起）` }
  const out = path.join(os.tmpdir(), `manju-tts-test-${Date.now()}.mp3`)
  try {
    const t = Date.now()
    await synthesize({ text: '这是一句测试，用来确认配音通道能出声。', provider: id, outPath: out })
    const st = await fs.stat(out)
    return { ok: true, detail: `${p.label} 可用（${((Date.now() - t) / 1000).toFixed(1)} 秒，${Math.round(st.size / 1024)} KB）`, path: out }
  } catch (e) {
    return { ok: false, detail: e.message }
  }
}

// ==================================================================== 各家实现

/**
 * 多 Key 轮换：keysOf 拆出每把 key 后交给 withKeyRotation，额度类错误自动换下一把并冷却。
 * fn 收到的是「单把 key」的通道副本，所以 Authorization 里永远不会出现带换行的原始 apiKey。
 * 豆包这类额外鉴权字段（appId）随副本原样保留，轮换只换 key。
 */
function ttsWithKeys(p, fn) {
  const keys = keysOf(p)
  if (!keys.length) throw new Error(`${p.label || p.id || '这个配音通道'} 还没填 API Key`)
  return withKeyRotation(keys, (key) => fn({ ...p, apiKey: key }), { providerId: p.id || p.label })
}

/** edge-tts：spawn python -m edge_tts。 */
async function edgeSynthesize({ text, voice, rate, pitch, volume, outPath, signal }) {
  const py = await findPython()
  const args = ['-m', 'edge_tts', '--text', text, '--voice', voice || 'zh-CN-YunxiNeural', '--write-media', outPath]
  // 必须用 --rate= 这种带等号的写法：argparse 会把 "-5%" 当成新的选项名，
  // 报 "argument --rate: expected one argument"。
  if (rate) args.push(`--rate=${rate}`)
  if (volume) args.push(`--volume=${volume}`)
  if (pitch) args.push('--pitch=' + pitch)
  const r = await runCmd(py, args, 120000, signal)
  if (r.code !== 0) throw new Error(`edge-tts 失败（${r.code}）：${(r.stderr || r.stdout).slice(0, 400)}`)
}

/** OpenAI 兼容的 /audio/speech（硅基流动、OpenAI 官方）。 */
async function openaiSpeech(p, { text, voice, speed, signal }) {
  return ttsWithKeys(p, async (pp) => {
    const url = `${trimSlash(pp.baseUrl)}/audio/speech`
    const body = {
      model: pp.model,
      input: text,
      voice,
      response_format: 'mp3',
    }
    // 硅基的 CosyVoice2 支持 speed；OpenAI 官方也支持。0.25–4。
    if (speed && speed !== 1) body.speed = Math.min(4, Math.max(0.25, speed))

    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pp.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
    if (!r.ok) throw new Error(`${pp.label} 返回 ${r.status}：${(await r.text()).slice(0, 300)}`)
    const buf = Buffer.from(await r.arrayBuffer())
    if (!buf.length) throw new Error(`${pp.label} 返回了空音频`)
    return buf
  })
}

/**
 * 豆包 seed-audio：POST /tts/create，返回 { audio: '<base64 mp3>' }。
 * 它的 text_prompt 是一整段描述，台词和音效都写在里面，所以调用方要先把 prompt 拼好。
 */
async function doubaoSpeech(p, { text, speed, signal }) {
  // 豆包语音要两样东西同时给：X-Api-app-id（应用 ID）+ Authorization: Bearer（Access Key）。
  // 只给 X-Api-Key 会 401 Invalid X-Api-Key；只给 Bearer 会 400 app key not found。
  if (!p.appId) {
    throw new Error(`${p.label} 还没填 App ID：豆包语音要用「应用 ID + Access Key」两样一起鉴权，去设置里补上。`)
  }
  return ttsWithKeys(p, async (pp) => {
    const url = `${trimSlash(pp.baseUrl)}/tts/create`
    const body = {
      model: pp.model || 'seed-audio-1.0',
      text_prompt: text,
      audio_config: {
        format: 'mp3',
        sample_rate: 48000,
        pitch_rate: 0,
        speech_rate: speedToPercent(speed),
        loudness_rate: 0,
      },
      watermark: {},
    }
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // appId 不随 key 轮换：同应用里的多把 Access Key 共用这个应用 ID
        'X-Api-app-id': pp.appId,
        Authorization: `Bearer ${pp.apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    })
    const raw = await r.text()
    if (!r.ok) {
      if (/Invalid X-Api-Key|app key not found/i.test(raw)) {
        throw new Error(`${pp.label} 鉴权被拒（${r.status}）：应用 ID 和 Access Key 要配对。检查设置里的「App ID」是不是这个 key 所属的应用，两个一起换。`)
      }
      throw new Error(`${pp.label} 返回 ${r.status}：${raw.slice(0, 300)}`)
    }
    let j
    try {
      j = JSON.parse(raw)
    } catch {
      throw new Error(`${pp.label} 返回的不是 JSON：${raw.slice(0, 200)}`)
    }
    if (!j.audio) throw new Error(`${pp.label} 没返回 audio 字段：${raw.slice(0, 200)}`)
    return Buffer.from(j.audio, 'base64')
  })
}

/** 阿里百炼 qwen-tts：POST multimodal-generation，返回 output.audio.url。 */
async function dashscopeTts(p, { text, voice, signal }) {
  return ttsWithKeys(p, async (pp) => {
    const url = `${trimSlash(pp.baseUrl)}/services/aigc/multimodal-generation/generation`
    const body = {
      model: pp.model || 'qwen-tts',
      input: { text, voice: voice || 'Cherry' },
    }
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pp.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
    const raw = await r.text()
    if (!r.ok) throw new Error(`${pp.label} 返回 ${r.status}：${raw.slice(0, 300)}`)
    let j
    try {
      j = JSON.parse(raw)
    } catch {
      throw new Error(`${pp.label} 返回的不是 JSON：${raw.slice(0, 200)}`)
    }
    const audioUrl = j?.output?.audio?.url
    if (!audioUrl) throw new Error(`${pp.label} 没返回音频地址：${raw.slice(0, 300)}`)
    const ar = await fetch(audioUrl, { signal })
    if (!ar.ok) throw new Error(`${pp.label} 音频下载失败：${ar.status}`)
    return Buffer.from(await ar.arrayBuffer())
  })
}

/** MiniMax /t2a_v2：返回 data.audio（hex 字符串）。 */
async function minimaxTts(p, { text, voice, speed, signal }) {
  return ttsWithKeys(p, async (pp) => {
    const gid = pp.groupId || ''
    const q = gid ? `?GroupId=${encodeURIComponent(gid)}` : ''
    const url = `${trimSlash(pp.baseUrl)}/t2a_v2${q}`
    const body = {
      model: pp.model || 'speech-02-hd',
      text,
      stream: false,
      voice_setting: { voice_id: voice, speed: speed || 1, vol: 1, pitch: 0 },
      audio_setting: { sample_rate: 32000, bitrate: 128000, format: 'mp3', channel: 1 },
    }
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pp.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
    const raw = await r.text()
    if (!r.ok) throw new Error(`${pp.label} 返回 ${r.status}：${raw.slice(0, 300)}`)
    let j
    try {
      j = JSON.parse(raw)
    } catch {
      throw new Error(`${pp.label} 返回的不是 JSON：${raw.slice(0, 200)}`)
    }
    const hex = j?.data?.audio
    if (!hex) {
      const sm = String(j?.base_resp?.status_msg || '').trim()
      const sc = Number(j?.base_resp?.status_code ?? 0)
      // 200 里带业务码：余额不足（1008）等额度类错误要带上原文，才能被 withKeyRotation 认出来换下一把
      throw new Error(`${pp.label} 没返回音频${sc ? `（${sc}${sm ? ` ${sm}` : ''}）` : ''}：${raw.slice(0, 300)}`)
    }
    return Buffer.from(hex, 'hex')
  })
}

// ---------------------------------------------------------------- 智谱

/**
 * 智谱 CogTTS。
 *
 * 实测（2026-11-02）：
 *   - `POST /api/paas/v4/audio/speech`，body {model, input, voice, response_format}
 *   - `response_format` 只认 wav / pcm，mp3 报「不支持当前 response_format 值」
 *   - 当前账号 429「余额不足或无可用资源包」——模型存在，但没额度
 */
async function zhipuTts(p, { text, voice, signal }) {
  return ttsWithKeys(p, async (pp) => {
    const url = `${trimSlash(pp.baseUrl)}/audio/speech`
    const body = {
      model: pp.model || 'cogtts',
      input: text,
      voice: voice || 'female',
      response_format: pp.format || 'wav',
    }
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${pp.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })
    if (!r.ok) {
      const t = await r.text().catch(() => '')
      // 429 是「没额度」，不是配置错——给个能看懂的提示
      if (r.status === 429) {
        throw new Error(`${pp.label}：账户没有可用额度（429），去智谱控制台开资源包`)
      }
      throw new Error(`${pp.label} 返回 ${r.status}：${t.slice(0, 300)}`)
    }
    return Buffer.from(await r.arrayBuffer())
  })
}

// ==================================================================== 批量

/**
 * 批量：按镜头列表合成配音。每镜一个 mp3，命名 S01.mp3。
 *
 * 豆包通道特殊：它的 text_prompt 要写「音效 + 谁说了什么」，
 * 所以这里按 sfx / who / line 拼一句完整描述再交给 synthesize。
 */
export async function synthesizeShots({ shots, audioDir, providerId, genderMap, rate, onProgress, signal }) {
  const cfg = loadConfig()
  const id = providerId || cfg.tts.active
  const p = cfg.tts.providers?.[id]
  if (!p) throw new Error(`没有这个配音通道：${id}`)

  await fs.mkdir(audioDir, { recursive: true })
  const out = []
  for (let i = 0; i < shots.length; i++) {
    const s = shots[i]
    if (!s.line || !s.line.trim()) {
      out.push({ shotId: s.id, path: '', text: '', voice: '' })
      continue
    }
    onProgress?.({ index: i, total: shots.length, shotId: s.id, phase: 'tts' })

    const text = p.kind === 'doubao-speech' ? buildDoubaoPrompt(s) : s.line
    const voice = resolveVoice({ providerId: id, who: s.who, explicit: s.voice, genderMap })
    const file = path.join(audioDir, `${s.id}.mp3`)
    await synthesize({ text, voice, provider: id, rate, outPath: file, signal })
    out.push({ shotId: s.id, path: file, text, voice })
  }
  return out
}

/**
 * 把一镜拼成豆包能读的 text_prompt。
 * 实测格式：「先是一声手机震动的声音。男子1（中青年男性，嗓音低沉）用严肃语气说道：“……”」
 * 用户要求：只要台词和音效，不要背景音乐 —— 所以这里明确写「不要背景音乐」。
 */
/**
 * 把「音色 + 语气」拼成说话人括号里的那一段。
 *
 * 顺序有讲究（参 openai/skills@speech 的标注式写法：affect → tone → pacing → emphasis）：
 * 先写这个人是什么声音（音色 / 音区 / 语速 / 气息），再说这一句怎么说（语气）。
 * 反过来写成「用压抑的语气说道（二十岁少女，声线偏薄）」，模型会先被语气带偏，
 * 甚至把这一句当成画外音。这里只拼有数据的两项，其余交给 voiceBrief 自己带上，不编造。
 */
function doubaoSpeakerDesc(brief, tone) {
  const b = String(brief || '').trim()
  const t = String(tone || '').trim()
  return [b, t ? `用${t}的语气` : ''].filter(Boolean).join('，')
}

export function buildDoubaoPrompt(s) {
  const parts = []
  const sfx = String(s.sfx ?? '').trim()
  if (sfx) parts.push(`音效：${sfx}。`)
  const who = String(s.who ?? '').trim() || '旁白'
  const line = String(s.line ?? '').trim()
  // 音色描述（AI 生成的 voiceBrief）和这一句的语气都写进括号——
  // 豆包 seed-audio 就是靠这段文字定音色的。
  const brief = String((s.voiceProfile?.voiceBrief ?? s.voiceBrief) ?? '').trim()
  // 新字段 emotion 优先；老数据只有 tone，继续兼容
  const tone = String(s.emotion ?? s.tone ?? '').trim()
  const desc = doubaoSpeakerDesc(brief, tone)
  if (line) parts.push(desc ? `${who}（${desc}）说道：“${line}”` : `${who}说道：“${line}”`)
  parts.push('只要台词和音效，不要背景音乐，不要配乐。')
  return parts.join('')
}

/**
 * 把「一镜多句、每句一个角色」拼成豆包能读的整段 prompt。
 * 豆包一次生成整条音频，所以每一句的音色描述都要写进去。
 */
export function buildDoubaoShotPrompt(shot, lines, profiles) {
  const parts = []
  const sfx = String(shot.sfx ?? '').trim()
  if (sfx) parts.push(`音效：${sfx}。`)
  for (const l of lines) {
    const who = String(l.who ?? '旁白').trim() || '旁白'
    const text = String(l.text ?? '').trim()
    if (!text) continue
    // 角色 voiceProfile（已按这一镜的形态取好）→ 台词自带，取到哪个用哪个
    const prof = profiles?.[who] || l.voiceProfile || null
    const brief = String(prof?.voiceBrief ?? l.voiceBrief ?? '').trim()
    const tone = String(l.emotion ?? l.tone ?? prof?.tone ?? '').trim()
    const desc = doubaoSpeakerDesc(brief, tone)
    parts.push(desc ? `${who}（${desc}）说道：“${text}”` : `${who}说道：“${text}”`)
  }
  parts.push('只要台词和音效，不要背景音乐，不要配乐。')
  return parts.join('')
}

// ==================================================================== helpers

/** '-5%' → 0.95；'+15%' → 1.15；数字原样。 */
function rateToSpeed(rate) {
  if (rate == null || rate === '') return 1
  if (typeof rate === 'number') return rate
  const m = String(rate).match(/^([+-]?\d+(?:\.\d+)?)\s*%$/)
  if (!m) return 1
  return 1 + Number(m[1]) / 100
}

/** 1.15 → 15（豆包 speech_rate 是 -50..100 的整数百分比）。 */
function speedToPercent(speed) {
  const v = Math.round(((speed || 1) - 1) * 100)
  return Math.max(-50, Math.min(100, v))
}

function trimSlash(s) {
  return String(s || '').replace(/\/+$/, '')
}

/** 找一个能跑 edge_tts 的 python。 */
export async function findPython() {
  if (cachedPython) return cachedPython

  const cfg = loadConfig()
  const tries = [cfg.tts?.pythonPath, process.env.MANJU_PYTHON, ...candidatePythons()].filter(Boolean)

  for (const p of tries) {
    try {
      await fs.access(p)
      const ok = await runCmd(p, ['-c', 'import edge_tts; print("ok")'], 15000)
      if (ok.stdout.includes('ok')) {
        cachedPython = p
        return p
      }
    } catch {
      // 继续下一个
    }
  }

  for (const name of ['python', 'python3', 'py']) {
    try {
      const ok = await runCmd(name, ['-c', 'import edge_tts; print("ok")'], 15000)
      if (ok.stdout.includes('ok')) {
        cachedPython = name
        return name
      }
    } catch {
      // 继续
    }
  }

  throw new Error('找不到装了 edge-tts 的 python。请到「设置」里填 python 路径，或运行 pip install edge-tts')
}

function runCmd(cmd, args, timeoutMs = 60000, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true })
    let stdout = ''
    let stderr = ''
    let done = false

    const timer = setTimeout(() => {
      if (done) return
      done = true
      child.kill('SIGKILL')
      reject(new Error(`命令超时（${timeoutMs}ms）：${cmd}`))
    }, timeoutMs)

    const onAbort = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.kill('SIGKILL')
      reject(new Error('已取消'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (d) => (stdout += d.toString()))
    child.stderr.on('data', (d) => (stderr += d.toString()))
    child.on('error', (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout, stderr })
    })
  })
}
