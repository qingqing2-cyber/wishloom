/**
 * 漫剧工坊 —— magpie 网关通道客户端
 *
 * magpie 是本机的一个「模型聚合网关」（E:\XIQUE\magpie\magpie.exe，单文件），
 * 监听 http://127.0.0.1:3425，对外是 OpenAI 兼容形状：
 *   /v1/chat/completions  /v1/responses  /v1/messages  /v1beta/models/*
 *   /v1/images/generations  /v1/images/edits  /v1/videos
 *   /v1/embeddings  /v1/rerank  /v1/decisions  /v1/audio/*
 *   管理面：/v1/magpie/{quotas,usage,statusline,mcp,trace}
 *
 * 为什么单独一个模块：它的路由规则和别家不一样 ——
 *   1) model 必须写成「<provider>/<原生模型名>」，裸名字会被本地直接拒
 *      （404 "magpie knows no model \"x\" to draw with"），只有带前缀才会进上游路由。
 *   2) 出图/出视频的模型不在 /v1/models 里（那份清单只有文本/多模态），
 *      所以生图、视频的模型名由本文件内置，来源是逐条实测（见每个列表上的注释）。
 *   3) 不需要 API Key（实测免鉴权），填了也会原样带给上游。
 *
 * 2026-11-21 实测结论（写死在这里，省得以后又摸一遍）：
 *   · chat：`group/ds4.1f` 等路由组直接出话，200。
 *   · 生图：tencent-cloud/* 是真的（回到 402「No free trial quota」= 模型存在、额度没开）；
 *           nvidia/* 一路 404（上游 integrate.api.nvidia.com 的路径没开）；
 *           raccoon/* 这类名字也全被当合法 id 转发（= 网关对前缀不校验，只看 provider 认不认）。
 *   · 视频：magpie 只用自己的白名单（grok-imagine-video / Seedance / MiniMax-H3 / Wan 3.0 /
 *           HappyHorse），别家的生图模型拿去过 /v1/videos 会回 400 并列出这份白名单。
 */

import { loadConfig } from './store.js'
import { groupsFor as bridgeGroupsFor, readGroups as bridgeReadGroups } from './magpie-bridge.js'
import { firstKey } from './multi-key.js'

export const MAGPIE_DEFAULT_BASE = 'http://127.0.0.1:3425'

export function magpieConf(cfg = null) {
  const c = cfg || loadConfig()
  const m = c?.magpie || {}
  return {
    baseUrl: String(m.baseUrl || MAGPIE_DEFAULT_BASE).replace(/\/+$/, ''),
    // 多行/逗号 key 只取第一把，避免 invalid header value
    apiKey: firstKey({ apiKey: m.apiKey }),
  }
}

function headers(apiKey) {
  const h = { 'content-type': 'application/json' }
  if (apiKey) h.authorization = `Bearer ${apiKey}`
  return h
}

/** 网关是否活着：GET / 会回能力清单（JSON 的 {apis:[…]} 或一段文字）。 */
export async function magpieStatus(signal) {
  const { baseUrl } = magpieConf()
  try {
    const r = await fetch(baseUrl + '/', { signal: signal || AbortSignal.timeout(4000) })
    const t = (await r.text()).replace(/^\uFEFF/, '')
    if (!r.ok) return { ok: false, reason: `HTTP ${r.status}` }
    let apis = []
    try {
      const j = JSON.parse(t)
      apis = Array.isArray(j?.apis) ? j.apis : []
    } catch {
      /* 老版本可能只回一段文字，下面按文字判 */
    }
    const ok = apis.length > 0 || /magpie serves/i.test(t)
    return { ok, apis, text: t.slice(0, 400) }
  } catch (e) {
    return { ok: false, reason: `连不上 magpie（${baseUrl}）：${String(e.message || e).slice(0, 80)}` }
  }
}

/**
 * 读 /v1/models。
 * 注意：落盘过的响应体带 UTF-8 BOM，这里统一先剥掉再 parse
 * （直接 JSON.parse 会 Unexpected token '\uFEFF'）。
 */
export async function magpieModels(signal) {
  const { baseUrl, apiKey } = magpieConf()
  const r = await fetch(baseUrl + '/v1/models', {
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
    signal: signal || AbortSignal.timeout(10000),
  })
  const text = (await r.text()).replace(/^\uFEFF/, '')
  if (!r.ok) throw new Error(`magpie /v1/models 返回 ${r.status}：${text.slice(0, 200)}`)
  const j = JSON.parse(text)
  return Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : []
}

/** 文本模型清单：路由组（group/*）排最上面，其余按 provider 分组。 */
export async function magpieChatModels(signal) {
  const list = await magpieModels(signal)
  const rows = list.map((m) => ({
    id: String(m.id || ''),
    label: String(m.display_name || m.magpie_label || m.id || ''),
    owned: String(m.owned_by || ''),
    // 网关会直接告诉自己每条路由的真实窗口（context_length / context_window /
    // max_input_tokens 三种写法都见过）。有这个数就不必再按模型名猜。
    context: Number(m.context_length || m.context_window || m.max_input_tokens) || 0,
  }))
  const isRoute = (r) => r.id.startsWith('group/')
  const routes = rows.filter(isRoute)
  const rest = rows.filter((r) => !isRoute(r))
  return [...routes, ...rest].filter((r) => r.id)
}

/**
 * 生图模型（内置，来源见文件头实测记录）。
 * magpie 不接受裸名，一律「<provider>/<模型>」。
 */
export const MAGPIE_IMAGE_GROUPS = [
  {
    id: 'magpie-nvidia',
    label: 'NVIDIA NIM（经 magpie）',
    provider: 'nvidia',
    note: '15 个免费额度轮到 NVIDIA NIM。magpie 认得这些 id，但上游 integrate.api.nvidia.com 现在对出图路径回 404 —— 等 NVIDIA 那边开出来就能直接用。',
    models: [
      'nvidia/black-forest-labs/flux.2-klein-4b',
      'nvidia/black-forest-labs/flux.1-kontext-dev',
      'nvidia/black-forest-labs/flux.1-dev',
      'nvidia/black-forest-labs/flux.1-schnell',
      'nvidia/qwen/qwen-image',
      'nvidia/qwen/qwen-image-edit',
    ],
  },
  {
    id: 'magpie-tencent',
    label: '腾讯云 TokenHub（经 magpie）',
    provider: 'tencent-cloud',
    note: '实测这 10 个 id 在 magpie 侧真实存在（返回 402 = 模型有、免费额度没开）。开通腾讯云免费额度后即可出图。',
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
    ],
  },
  {
    id: 'magpie-openrouter',
    label: 'OpenRouter（经 magpie）',
    provider: 'openrouter',
    note: 'OpenRouter 那档只有一张免费出图额度；id 拼法跟 OpenRouter 原生一致（带 vendor 前缀），magpie 原样转发。',
    models: [
      'openrouter/recraft/recraft-v4.1-flash-v2',
      'openrouter/google/gemini-2.5-flash-image',
    ],
  },
]

export function magpieImageModels(providerId) {
  const g = MAGPIE_IMAGE_GROUPS.find((x) => x.id === providerId)
  if (g) return g.models
  return MAGPIE_IMAGE_GROUPS.flatMap((x) => x.models)
}

/**
 * 生图也能走用户的**路由组**（2026-11-21 实测，不是猜的）：
 *   `POST /v1/images/generations {model:'group/ds4.1f'}` → 网关从组里挑了一个模型去画，
 *   那次挑中 deepseek-v4.1-flash，它回了一段 SVG，所以 502 "drew nothing"；
 *   `group/group` 被上游内容安全 422。**路由组对生图是通的**，成不成取决于组里
 *   挑中的模型会不会画 —— 用户在网关里给生图单独建一条组（只放会画图的模型）就能用。
 *   （视频走组不行：组里的模型不支持，400 "can't make videos"。）
 */
export async function magpieRoutes(kind = 'chat', signal) {
  // 首选：magpie 自己的账本（providers.json 的 groups[]）——它是权威清单，
  // 用户新建的组（如「免费图片」group/group-2）只在这里，/v1/models 永远不给。
  const local = bridgeGroupsFor(kind === 'image' ? 'image' : 'chat')
  if (local.ok && local.groups.length) {
    return local.groups.map((g) => ({ id: g.key, label: g.name, members: g.members.length, routing: g.routing }))
  }
  // 兜底：网关账本读不到（换机器、magpie 目录不在默认位置）时，退回 /v1/models 看得到的那几条。
  const rows = await magpieChatModels(signal)
  return rows.filter((r) => r.id.startsWith('group/'))
}

/**
 * 视频模型：magpie 只认它自己白名单里的**裸 id**（带 provider 前缀反而 404）。
 * 实测（2026-11-21）：`MiniMax-H3` 被认下并转发到上游（回 502 = M Plan 额度用光）；
 * `xai/grok-imagine-video`、`ark/seedance-1-0-pro`、`grok-imagine-video`、`seedance-1-0-pro`、
 * `Wan-3.0`、`HappyHorse-1.1` 全部 404 `magpie knows no model "…" to make videos with`。
 */
export const MAGPIE_VIDEO_MODELS = ['MiniMax-H3']

/**
 * 每条路由组上一次成功的成员：下次从它开始试。
 * （不持久化 —— 网关重启或组被改过，重新摸一遍更稳；内存里记住就够省掉重复踩坑。）
 */
const GROUP_LAST_GOOD = new Map()

/**
 * 路由组出图：**组里逐个换人**，直到有一个真的画出图。
 *
 * 为什么要有这个（2026-11-21 用户要求）：网关的「order」路由只是把请求转给组里
 * 当前排到的那一个，它画不出图（不认生图 / 额度没开 / 回了段 SVG）就直接失败，
 * 不会自己换下一个。所以换人的事由我们来：按 members 的顺序一个个试，
 * 失败的把上游原话记下来继续，成功就停，并把这次成功的成员记下来当下次的起点。
 *
 * 上限：最多试 16 个成员、最多 180 秒（快失败的几十毫秒，慢的要等上游超时，不能无限等）。
 * 只读 magpie 的账本，不改它的任何配置。
 */
export async function magpieImageFromGroup({
  groupKey,
  prompt,
  width = 1024,
  height = 1024,
  refImage,
  signal,
  onProgress,
  maxTries = 16,
  budgetMs = 180000,
}) {
  const all = bridgeReadGroups()
  if (!all.ok) throw new Error(`读不到 magpie 的路由账本（${all.reason || '原因不明'}）`)
  const g = all.groups.find((x) => x.key === groupKey)
  if (!g) throw new Error(`magpie 里没有这条路由组：${groupKey}（可能在网关里被删了，重新选一条）`)
  if (!g.members.length) throw new Error(`路由组「${g.name}」里一个模型都没有，先去 magpie 里加成员`)

  // 上次成功的那个挪到最前；其余保持用户在 magpie 里排的顺序
  const lastGood = GROUP_LAST_GOOD.get(groupKey)
  const order = lastGood && g.members.includes(lastGood)
    ? [lastGood, ...g.members.filter((m) => m !== lastGood)]
    : g.members.slice()

  const tries = Math.min(order.length, maxTries)
  const deadline = Date.now() + budgetMs
  const fails = []

  for (let i = 0; i < tries; i++) {
    if (signal?.aborted) throw new Error('已取消')
    if (Date.now() > deadline) {
      fails.push({ member: '（超时）', why: `超过 ${Math.round(budgetMs / 1000)} 秒没试完`, tag: '超时' })
      break
    }
    const member = order[i]
    const pct = 8 + Math.round((i / tries) * 74)
    onProgress?.({ pct, stage: `「${g.name}」第 ${i + 1}/${tries} 个：${member}` })
    try {
      const r = await magpieImage({ model: member, prompt, width, height, refImage, signal })
      GROUP_LAST_GOOD.set(groupKey, member)
      onProgress?.({ pct: 92, stage: `画出来了：${member}` })
      return { ...r, meta: { ...r.meta, provider: 'magpie', group: groupKey, member, tried: i + 1 } }
    } catch (e) {
      const why = String(e?.message || e)
        .replace(/^magpie 出图失败（\d+）：/, '')
        .replace(/^magpie 没有返回图片：/, '没返回图片：')
        .slice(0, 140)
      fails.push({ member, why, tag: failTag(why) })
      onProgress?.({ pct: pct + 4, stage: `这个画不了，换下一个：${member}` })
    }
  }

  // 报「学会了什么」而不是把 28 行英文糊上去：按原因归堆，每堆给一个能动手的理由。
  const byTag = new Map()
  for (const f of fails) {
    const g2 = byTag.get(f.tag) || { n: 0, sample: f.why, members: [] }
    g2.n += 1
    g2.members.push(f.member.split('/').slice(-1)[0])
    byTag.set(f.tag, g2)
  }
  const lines = [...byTag.entries()].map(([tag, v]) => `${tag}（${v.n} 个：${v.members.slice(0, 4).join('、')}${v.members.length > 4 ? '…' : ''}）`)
  throw new Error(
    `路由组「${g.name}」连着试了 ${fails.length} 个都没出图 —— ${lines.join('；')}。` +
      `\n先去 magpie 里看这几家的登录/额度（nvidia 是上游接口没通、tencent 的免费试用额度、loomy 账号是否有生图权限），把能出图的成员挪到这条组最前面即可。`
  )
}

/** 把上游那句英文归成一个能看懂的类别（只用于报错归堆，不参与逻辑判断）。 */
function failTag(why) {
  const s = String(why)
  if (/404/.test(s)) return '上游接口没通 404'
  if (/402|Payment Required|配额|quota/i.test(s)) return '免费额度没开 402'
  if (/429|rate limit/i.test(s)) return '被限流 429'
  if (/401|403|permission|Not Acceptable|不支持/i.test(s)) return '没有权限'
  if (/502|503|no images|empty/i.test(s)) return '上游没给图'
  if (/timeout|超时|aborted/i.test(s)) return '超时'
  return '其它'
}

/**
 * 出图：POST {base}/v1/images/generations
 * 上游把图放在 data[0].b64_json 或 data[0].url，两种都接。
 * 报错一律原样抛出（magpie 的错误话术很有用：402 是额度、404 是模型名、
 * 400 会直接列出它认识的模型家族）。
 */
export async function magpieImage({ model, prompt, width = 1024, height = 1024, refImage, signal, onProgress }) {
  const { baseUrl, apiKey } = magpieConf()
  if (!model) throw new Error('magpie 出图要选一个模型（形如 nvidia/black-forest-labs/flux.2-klein-4b）')
  const body = { model, prompt, n: 1, size: `${width}x${height}` }
  if (refImage) body.image = refImage
  onProgress?.({ pct: 10, stage: '已提交给 magpie' })
  const r = await fetch(baseUrl + '/v1/images/generations', {
    method: 'POST',
    headers: headers(apiKey),
    body: JSON.stringify(body),
    signal: signal || AbortSignal.timeout(300000),
  })
  const text = await r.text()
  let j = {}
  try {
    j = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    /* 非 JSON 就走下面的报错分支 */
  }
  if (!r.ok) {
    const msg = j?.error?.message || text.slice(0, 300)
    throw new Error(`magpie 出图失败（${r.status}）：${msg}`)
  }
  const item = j?.data?.[0]
  if (!item) throw new Error(`magpie 没有返回图片：${text.slice(0, 200)}`)
  onProgress?.({ pct: 85, stage: '取回图片' })
  if (item.b64_json) return { buffer: Buffer.from(item.b64_json, 'base64'), ext: 'png', meta: { provider: 'magpie' } }
  if (item.url) {
    const img = await fetch(item.url, { signal: AbortSignal.timeout(60000) })
    if (!img.ok) throw new Error(`下载 magpie 返回的图片失败 ${img.status}`)
    return {
      buffer: Buffer.from(await img.arrayBuffer()),
      ext: /\.(jpg|jpeg)$/i.test(item.url) ? 'jpg' : 'png',
      meta: { provider: 'magpie', url: item.url },
    }
  }
  throw new Error(`magpie 返回格式不认识：${text.slice(0, 200)}`)
}

/** 出视频：POST {base}/v1/videos（magpie 只接受它白名单里的模型）。 */
export async function magpieVideoCreate({ model, prompt, imageFile, duration, width = 1280, height = 720 }) {
  const { baseUrl, apiKey } = magpieConf()
  const body = { model, prompt }
  if (imageFile) {
    const b64 = await import('node:fs').then((fs) => fs.readFileSync(imageFile).toString('base64'))
    const ext = /\.png$/i.test(imageFile) ? 'png' : 'jpeg'
    body.image = `data:image/${ext};base64,${b64}`
  }
  if (duration) body.duration = Number(duration)
  if (width && height) body.aspect_ratio = width >= height ? '16:9' : '9:16'
  const r = await fetch(baseUrl + '/v1/videos', {
    method: 'POST',
    headers: headers(apiKey),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000),
  })
  const text = await r.text()
  let j = {}
  try {
    j = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    /* ignore */
  }
  if (!r.ok) throw new Error(`magpie 出视频失败（${r.status}）：${j?.error?.message || text.slice(0, 300)}`)
  const id = j?.id || j?.request_id || j?.task_id
  if (!id) throw new Error(`magpie 没有返回任务 id：${text.slice(0, 200)}`)
  return String(id)
}

export async function magpieVideoStatus(id) {
  const { baseUrl, apiKey } = magpieConf()
  const r = await fetch(`${baseUrl}/v1/videos/${encodeURIComponent(id)}`, {
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(30000),
  })
  const text = (await r.text()).replace(/^\uFEFF/, '')
  if (!r.ok) return { state: 'running', raw: text.slice(0, 200) }
  let j = {}
  try {
    j = JSON.parse(text)
  } catch {
    return { state: 'running' }
  }
  const st = String(j?.status || '').toLowerCase()
  const url = j?.video?.url || j?.url || j?.data?.[0]?.url
  if (['done', 'succeeded', 'completed', 'success'].includes(st) && url) return { state: 'done', url }
  if (['failed', 'error', 'cancelled'].includes(st)) return { state: 'failed', reason: j?.error?.message || st }
  return { state: 'running' }
}
