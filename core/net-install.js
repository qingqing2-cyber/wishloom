/**
 * 把代理策略真正装到 Node 的出站请求上。
 *
 * 为什么不能只写 `setGlobalDispatcher(new ProxyAgent(url))`：
 *   ProxyAgent 会把**所有**请求塞进隧道，包括 127.0.0.1 上的豆包 CDP、
 *   ComfyUI、Ollama、星图 —— 这些一进隧道就全连不上，而且报错只是「连不上」。
 *   undici 的 ProxyAgent 也不认 no_proxy。
 *
 * 所以照 DSH（@deepseek-ai/dsh-http-proxy/src/install.ts）的做法：
 *   造一个 Agent，但把 factory 换掉 —— 每个 origin 单独判一次该不该走代理，
 *   该走的给 ProxyAgent，不该走的给 Pool。一个 dispatcher 内部混用两种，
 *   loopback 与 no_proxy 的直连就自然成立了。
 *
 * 另一个坑：`undici` 自带的 EnvHttpProxyAgent 在没配 HTTPS_PROXY 时，
 * 会拿 HTTP 代理去跑 https: 请求 —— 把本该直连的 scheme 也隧道走。所以不用它。
 */

import { policyFromNet, proxyForUrl, DIRECT_POLICY, POLICY_ENV_NAMES, PROXY_ENV_NAMES } from './net-policy.js'

/** 当前生效的策略。null = 还没装过。 */
let active = null
/** 当前装上去的 dispatcher（直连时也是它，只是内部全 Pool）。 */
let installed = null
/** 卸载函数。重复安装时先调它。 */
let uninstall = null

/** 最近一次解析出的诊断（设置页要显示「你填的是 SOCKS，已忽略」这类话）。 */
let lastDiagnostics = []

function h2Options(options) {
  // allowH2 为 undefined 时不要带这个键，否则会把 undici 的默认值覆盖掉
  return options?.allowH2 === undefined ? {} : { allowH2: !!options.allowH2 }
}

/**
 * 出站超时默认值（毫秒）。
 *
 * 为什么要在这里设（2026-12-05 审计）：全仓有 200 多处 `fetch(...)` 没有带
 * `signal` / `AbortController`。对端不回包（DNS 黑洞、代理假死、云端限流挂起）时，
 * 那些 await 会永久挂着 —— 界面转圈不报错、用户只能重启，重试逻辑也永远轮不到。
 * 逐个调用点补 signal 既漏又散，所以统一在 dispatcher 上收口：
 * undici 的 Agent / Pool 认 headersTimeout / bodyTimeout / connect.timeout，
 * 一处生效，全部 fetch 受益。
 *
 * 三个值都不设总时长上限：
 *   connectTimeout  建连（含 TLS、代理 CONNECT 隧道）
 *   headersTimeout  发完请求到收到响应头
 *   bodyTimeout     响应体两次数据之间的最大空档（流式 SSE 不受影响）
 * 所以「慢但一直在吐字」的长回复不会被误杀，真挂死的才会报错。
 * 调用方可以用 options.timeouts = { connect, headers, body } 覆盖；传 0 表示不设。
 *
 * 2026-12-20（用户报障：magpie 供应商一遍遍重试就是出不来结果）：
 *   headers 从 180s 提到 600s。LLM 通道走的是**非流式**（stream:false），响应头要等
 *   整段回答生成完才回来 —— 免费推理模型一次吐 1~2 万 token 要 2~4 分钟，实测
 *   180s 一到 undici 就抛 UND_ERR_HEADERS_TIMEOUT（magpie 账本记 499、ms≈184s），
 *   fetchRetry 把它当网络抖动无限重试，于是永远出不来结果。
 *   600s 比 fetchRetry 的单次超时（默认 590s，core/http.js）略大：真挂了时先触发
 *   我们自己的超时（文案说人话），而不是 undici 的内部码。
 *   自带 AbortSignal.timeout 的探活/本地服务不受影响：signal 照常先掐。
 */
const DEFAULT_TIMEOUTS = { connect: 20_000, headers: 600_000, body: 300_000 }

function envMs(name, fallback) {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v > 0 ? v : fallback
}

/** 当前生效的默认超时（毫秒）。每次现读环境变量，测试可以中途改。 */
export function defaultTimeouts() {
  return {
    connect: envMs('MANJU_NET_CONNECT_TIMEOUT_MS', DEFAULT_TIMEOUTS.connect),
    headers: envMs('MANJU_NET_HEADERS_TIMEOUT_MS', DEFAULT_TIMEOUTS.headers),
    body: envMs('MANJU_NET_BODY_TIMEOUT_MS', DEFAULT_TIMEOUTS.body),
  }
}

function timeoutOptions(options) {
  const d = defaultTimeouts()
  const t = options?.timeouts || {}
  const pick = (v, def) => (v === 0 ? 0 : Number(v ?? def))
  const connect = pick(t.connect, d.connect)
  const headers = pick(t.headers, d.headers)
  const body = pick(t.body, d.body)
  const out = {}
  // undici 里 0 = 不超时；不想要这个键就干脆别写
  if (connect > 0) out.connect = { timeout: connect }
  if (headers > 0) out.headersTimeout = headers
  if (body > 0) out.bodyTimeout = body
  return out
}

/** Agent / Pool 的完整默认参数：超时 + h2 开关。 */
function agentOptions(options) {
  return { ...timeoutOptions(options), ...h2Options(options) }
}

/**
 * 造一个「按 origin 分流」的 Agent。
 *
 * factory 是 undici 给每个 origin 建连接池时调用的钩子，返回 Pool 或 ProxyAgent。
 * 这是唯一能做到「同一个进程里，api.openai.com 走代理、127.0.0.1 直连」的位置。
 */
async function createPolicyDispatcher(policy, options) {
  const { Agent, Pool, ProxyAgent } = await import('undici')
  const h2 = h2Options(options)
  const tmo = timeoutOptions(options)
  return new Agent({
    ...tmo,
    ...h2,
    factory(origin, passedOptions) {
      const passed = passedOptions || {}
      let url
      try {
        url = new URL(origin.toString())
      } catch {
        return new Pool(origin, { ...tmo, ...passed, ...h2 })
      }
      const proxy = proxyForUrl(policy, url)
      // tmo 放在 passed 前面：调用方/undici 传进来的显式值优先，我们只补默认
      if (proxy !== undefined) return new ProxyAgent({ ...tmo, ...passed, uri: proxy, ...h2 })
      return new Pool(origin, { ...tmo, ...passed, ...h2 })
    },
  })
}

/**
 * 装上（或换掉）全局 dispatcher。
 *
 * 返回 { ok, policy, diagnostics, error? }，不抛 —— 代理配错不该让软件起不来，
 * 只该让「需要外网的功能」报清楚原因。
 */
export async function installNetProxy(net, options = {}) {
  let resolution
  try {
    resolution = policyFromNet(net, { get: (name) => process.env[name] })
  } catch (e) {
    resolution = { policy: DIRECT_POLICY, diagnostics: [{ kind: 'invalid', origin: 'net', message: `代理设置解析失败：${e?.message || e}` }] }
  }
  const { policy, diagnostics } = resolution
  lastDiagnostics = diagnostics

  // 先卸旧的：换策略时旧 Agent 里的连接池必须关掉，否则旧代理的连接一直挂着
  if (uninstall) {
    try {
      await uninstall()
    } catch (e) {
      console.warn('[net] 卸载旧代理失败：', e?.message || e)
    }
    uninstall = null
  }

  let undici
  try {
    undici = await import('undici')
  } catch (e) {
    return { ok: false, policy, diagnostics, error: `缺少 undici 依赖，代理无法启用：${e?.message || e}` }
  }

  const { Agent, getGlobalDispatcher, setGlobalDispatcher } = undici
  const previous = getGlobalDispatcher()

  // ---- 直连策略 ----------------------------------------------------------
  // 这里必须真的把 dispatcher 换成一个普通 Agent，而不是「装一个什么都不代理的分流 Agent」：
  // 后者行为上也是直连，但它会挡住「切回直连」这件事的可验证性 —— 而且下面那条更关键：
  // 直连时**不能碰 process.env**。用户自己的 HTTP_PROXY 是给别的工具用的，
  // 软件选择「不用代理」不等于替用户把环境变量清掉。
  if (policy.source === 'none') {
    let direct
    try {
      direct = new Agent(agentOptions(options))
    } catch (e) {
      return { ok: false, policy, diagnostics, error: `直连 dispatcher 初始化失败：${e?.message || e}` }
    }
    setGlobalDispatcher(direct)
    active = policy
    installed = undefined
    uninstall = async () => {
      try {
        setGlobalDispatcher(previous)
      } catch {
        /* 进程快退出了，忽略 */
      }
      active = null
      installed = null
      try {
        await direct.close()
      } catch {
        /* 已经关了 */
      }
    }
    return { ok: true, policy, diagnostics }
  }

  // ---- 走代理 ------------------------------------------------------------
  let agent
  try {
    agent = await createPolicyDispatcher(policy, options)
  } catch (e) {
    return { ok: false, policy, diagnostics, error: `代理初始化失败：${e?.message || e}` }
  }

  setGlobalDispatcher(agent)
  active = policy
  installed = agent

  // 顺带把策略写进 process.env：有些第三方库（openai SDK、pi-ai 之类）自己读
  // HTTP_PROXY，不写的话它们会绕过我们装的 dispatcher 直接直连。
  // 只在真有代理时写；直连分支已经在上面提前返回，环境变量原样保留。
  const restoreEnv = applyPolicyEnv(policy)

  uninstall = async () => {
    restoreEnv()
    try {
      setGlobalDispatcher(previous)
    } catch {
      /* 进程快退出了，忽略 */
    }
    active = null
    installed = null
    try {
      await agent.close()
    } catch {
      /* 已经关了 */
    }
  }

  return { ok: true, policy, diagnostics }
}

/** 卸载，回到系统默认。 */
export async function uninstallNetProxy() {
  if (!uninstall) return
  const fn = uninstall
  uninstall = null
  await fn()
}

/** 当前策略（null = 直连/未安装）。 */
export function currentPolicy() {
  return active
}

/** 当前 dispatcher（null = 还没装过）。 */
export function currentDispatcher() {
  return installed
}

/** 最近一次解析的诊断。 */
export function currentDiagnostics() {
  return lastDiagnostics
}

/**
 * 现在真正生效的是什么。给人看的一句话 —— 设置页、日志、错误提示共用。
 * 和 config 里写的不一定一致：填了个 SOCKS 地址会被拒绝，实际是直连。
 */
export function describeEffective() {
  if (!active || active.source === 'none') return '直连（不走代理）'
  const parts = []
  if (active.httpProxy) parts.push(`http → ${active.httpProxy}`)
  if (active.httpsProxy) parts.push(`https → ${active.httpsProxy}`)
  if (!parts.length) return '直连（不走代理）'
  return `${active.source === 'env' ? '系统环境变量' : '自定义'}：${parts.join('，')}（本机地址直连）`
}

/**
 * 生效策略的结构化版本（给设置页回显用）。
 * describeEffective() 是给人读的一句话，界面要分行展示就得要字段。
 */
export function effectivePolicy() {
  if (!active) return { source: 'none', httpProxy: '', httpsProxy: '', noProxy: '' }
  return {
    source: active.source,
    httpProxy: active.httpProxy || '',
    httpsProxy: active.httpsProxy || '',
    noProxy: active.noProxy || '',
  }
}

/**
 * 这个 URL 实际会怎么走。给「网络测试」和日志用 —— 光看策略不算数，
 * 要看具体某个地址是被代理了还是直连。
 */
export function routeFor(url) {
  try {
    const proxy = proxyForUrl(active || DIRECT_POLICY, new URL(String(url)))
    return proxy ? { proxied: true, proxy } : { proxied: false }
  } catch {
    return { proxied: false }
  }
}

// ---------------------------------------------------------------- 环境变量

function snapshotProxyEnv() {
  const snapshot = {}
  for (const names of Object.values(POLICY_ENV_NAMES)) {
    for (const name of names) snapshot[name] = process.env[name]
  }
  return snapshot
}

/**
 * 写环境变量并返回还原函数。
 *
 * 必须先全量快照再写：Windows 的环境变量名大小写不敏感，
 * 写完 http_proxy 再去读 HTTP_PROXY 会读回刚写的值，
 * 还原时就变成「还原成策略」而不是「还原成用户原来的环境」。
 */
function writeProxyEnv(values) {
  const snapshot = snapshotProxyEnv()
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) Reflect.deleteProperty(process.env, name)
    else process.env[name] = value
  }
  return () => {
    for (const [name, value] of Object.entries(snapshot)) {
      if (value === undefined) Reflect.deleteProperty(process.env, name)
      else process.env[name] = value
    }
  }
}

function applyPolicyEnv(policy) {
  const published = {}
  for (const [field, names] of Object.entries(POLICY_ENV_NAMES)) {
    const value = policy[field]
    for (const name of names) published[name] = value || undefined
  }
  return writeProxyEnv(published)
}

export { POLICY_ENV_NAMES, PROXY_ENV_NAMES } from './net-policy.js'
