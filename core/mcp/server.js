/**
 * 反向 MCP Server —— 把本软件开成一个 stdio MCP 服务（借 DramaClaw Agent Kit 经 MCP 暴露）。
 *
 * 之前 core/mcp/client.js / servers.js 是「我们当客户端去连别人」；
 * 这里反过来：Codex / Claude Code / 任意 stdio MCP 客户端可以连**我们**，
 * 读到项目、技能、分镜等只读能力，把许愿台当成一个工具源。
 *
 * 硬规矩：
 *  - 默认只暴露 kind==='read' 的工具（写工具/出图出片绝不从 MCP 口子放行，
 *    落实「不要动我的余额」：外部客户端碰不到任何花钱动作）；
 *  - import 时**不启动**，serveStdio() 是显式调用；
 *  - 结果脱敏（token / Bearer / sk-）+ 截 12000 字，防把密钥或整库灌出去；
 *  - newline-delimited JSON-RPC 2.0，一行一包，跟 Concat --mcp 同一套线格式。
 *
 * 零新增依赖、零模型、零网络。
 */
import readline from 'node:readline'
import { storageOperations } from '../storage-operation.js'

export const PROTOCOL_VERSION = '2025-11-25'
export const FALLBACK_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const MAX_RESULT = 12000

const s = (v) => (v == null ? '' : String(v))
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})

/** 脱敏 + 截断。返回可安全进 content[].text 的字符串。 */
export function safeText(v) {
  let t
  try { t = typeof v === 'string' ? v : JSON.stringify(v, null, 2) }
  catch { t = s(v) }
  t = s(t)
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/(Bearer\s+)[^\s"']+/gi, '$1[REDACTED]')
    .replace(/("(?:token|apiKey|api_key|password|secret|authorization)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2')
  if (t.length > MAX_RESULT) t = `${t.slice(0, MAX_RESULT)}\n…（已截断，共 ${t.length} 字）`
  return t
}

const ok = (id, result) => ({ jsonrpc: '2.0', id, result })
const err = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message: s(message) } })

/**
 * createMcpServer({tools, handlers, resources, serverInfo, protocolVersion})
 * tools: [{name, description, inputSchema, handler?}]
 * handlers: {toolName: (args) => any | Promise<any>}
 * resources: [{uri, name, mimeType, text | read()}]
 * 返回 {handleMessage(msg) -> 响应对象|null（通知回 null）, onLine(line), registerTool, close, meta}
 */
export function createMcpServer({
  tools = [], handlers = {}, resources = [],
  serverInfo = { name: 'manju-studio', title: '许愿台', version: '1.0.0' },
  protocolVersion = PROTOCOL_VERSION,
} = {}) {
  const toolMap = new Map()
  const handlerMap = new Map(Object.entries(obj(handlers)))
  const resourceMap = new Map()
  const meta = { serverInfo: obj(serverInfo), protocolVersion, startedAt: new Date().toISOString(), closed: false }

  /** 注册一个工具：{name,description,inputSchema,handler}。 */
  function registerTool(t) {
    const o = obj(t)
    const name = s(o.name).trim()
    if (!name) throw new Error('工具缺 name')
    toolMap.set(name, {
      name,
      description: s(o.description || o.desc || ''),
      inputSchema: obj(o.inputSchema || { type: 'object', properties: {} }),
    })
    if (typeof o.handler === 'function') handlerMap.set(name, o.handler)
    return name
  }
  for (const t of tools) registerTool(t)
  for (const r of resources) {
    const o = obj(r)
    const uri = s(o.uri).trim()
    if (uri) resourceMap.set(uri, o)
  }

  async function callTool(name, args) {
    const fn = handlerMap.get(name)
    if (typeof fn !== 'function') throw new Error(`工具 ${name} 没有可用处理器`)
    return await fn(obj(args))
  }

  async function dispatch(msg) {
    const m = obj(msg)
    const method = s(m.method)
    const id = m.id
    const isNotification = id === undefined || id === null
    const params = obj(m.params)

    // 通知：一律不回包
    if (method === 'notifications/initialized' || method === 'notifications/cancelled' || /^notifications\//.test(method)) return null
    if (isNotification && method !== 'initialize' && method !== 'ping') return null

    try {
      switch (method) {
        case 'initialize': {
          const want = s(params.protocolVersion)
          const pv = FALLBACK_PROTOCOLS.includes(want) ? want : protocolVersion
          meta.protocolVersion = pv
          return ok(id, { protocolVersion: pv, capabilities: { tools: {}, resources: {} }, serverInfo: meta.serverInfo })
        }
        case 'ping': return ok(id, {})
        case 'tools/list':
          return ok(id, { tools: [...toolMap.values()].map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) })
        case 'tools/call': {
          const name = s(params.name)
          if (!toolMap.has(name)) return err(id, -32602, `未知工具：${name}`)
          try {
            const r = await storageOperations.run('mcp:tool', () => callTool(name, params.arguments))
            return ok(id, { content: [{ type: 'text', text: safeText(r) }], isError: false })
          } catch (e) {
            return ok(id, { content: [{ type: 'text', text: safeText(`工具 ${name} 执行失败：${s(e?.message || e)}`) }], isError: true })
          }
        }
        case 'resources/list':
          return ok(id, { resources: [...resourceMap.values()].map((r) => ({ uri: r.uri, name: s(r.name || r.uri), mimeType: s(r.mimeType || 'text/plain') })) })
        case 'resources/read': {
          const uri = s(params.uri)
          const r = resourceMap.get(uri)
          if (!r) return err(id, -32602, `未知资源：${uri}`)
          const text = typeof r.read === 'function' ? await r.read() : r.text
          return ok(id, { contents: [{ uri, mimeType: s(r.mimeType || 'text/plain'), text: safeText(text) }] })
        }
        default:
          return err(id, -32601, `不支持的方法：${method || '(空)'}`)
      }
    } catch (e) {
      return err(id, -32603, `内部错误：${s(e?.message || e)}`)
    }
  }

  /** 处理一条消息对象，返回响应对象或 null。坏 JSON 由 onLine 拦。 */
  function handleMessage(msg) {
    return dispatch(msg) // Promise，调用方 await
  }

  /** 处理一行文本：返回 Promise<响应对象|null>；坏行回一个 parse error 包。 */
  async function onLine(line) {
    const t = s(line).trim()
    if (!t) return null
    let msg
    try { msg = JSON.parse(t) } catch { return err(null, -32700, 'JSON 解析失败') }
    if (Array.isArray(msg)) {
      // 批量请求：逐条处理，通知过滤掉
      const out = []
      for (const one of msg) { const r = await dispatch(one); if (r) out.push(r) }
      return out.length ? out : null
    }
    return await dispatch(msg)
  }

  function close() { meta.closed = true }

  return { handleMessage, onLine, registerTool, close, meta, toolMap, handlerMap, resourceMap }
}

/** 把一个 core/agent/tools.js 的工具对象转成 MCP 工具描述。ctx 透给 run(ctx,args)。 */
function toMcpTool(t, ctx = {}) {
  const o = obj(t)
  const props = {}
  for (const [k, v] of Object.entries(obj(o.params))) props[k] = { type: typeof v === 'string' ? 'string' : 'object', description: s(v) }
  return {
    name: s(o.name),
    description: s(o.desc || o.label || ''),
    inputSchema: { type: 'object', properties: props },
    handler: typeof o.run === 'function' ? (args) => o.run(ctx, args) : undefined,
  }
}

/**
 * defaultTools(TOOLS, ctx) —— 只留 read 工具。
 * 另加两个技能工具（manju_list_skills / manju_read_skill），让外部客户端能读方法论。
 * 传入 TOOLS 数组避免这里顶层 import 拉起整个 Agent 栈。
 */
export function defaultTools(TOOLS = [], ctx = {}) {
  const out = (Array.isArray(TOOLS) ? TOOLS : [])
    .filter((t) => obj(t).kind === 'read')
    .map((t) => toMcpTool(t, ctx))
  out.push({
    name: 'manju_list_skills',
    description: '列出许愿台已安装的技能 / 方法论索引',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      const mod = await import('../agent/skills.js')
      return mod.listSkills()
    },
  })
  out.push({
    name: 'manju_read_skill',
    description: '按名字读一篇技能 / 方法论全文',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: '技能名' } }, required: ['name'] },
    handler: async (args) => {
      const mod = await import('../agent/skills.js')
      return mod.readSkill(s(obj(args).name))
    },
  })
  return out
}

/** 动态组装一个「默认只读」server：显式 await 才拉 Agent 工具表。 */
export async function buildDefaultServer(projectId = '') {
  const { TOOLS } = await import('../agent/tools.js')
  // mcp:true → tools-fs 的路径解析只允许项目目录内相对路径，拒绝绝对路径/越界
  //（2026-12-19 审计：MCP 是只读口子，不该能读任意本机文件）。
  const ctx = { projectId: s(projectId), mcp: true }
  const tools = defaultTools(TOOLS, ctx)
  const resources = [{
    uri: 'manju://server/info',
    name: '许愿台服务信息',
    mimeType: 'application/json',
    text: JSON.stringify({ name: 'manju-studio', projectId: s(projectId), protocolVersion: PROTOCOL_VERSION, mode: 'read-only-mcp', note: '只暴露只读工具，外部客户端碰不到出图/出片等付费动作' }),
  }]
  return createMcpServer({ tools, resources })
}

/**
 * serveStdio(opts) —— 显式启动 stdio 服务（import 时绝不自动跑）。
 * 返回 {server, close}。stdin 一行一包，stdout 一行一响应。
 * 日志一律走 stderr，绝不污染协议流。
 */
export async function serveStdio(opts = {}) {
  const server = opts.server || await buildDefaultServer(s(opts.projectId))
  const input = opts.input || process.stdin
  const output = opts.output || process.stdout
  const write = (packet) => {
    if (server.meta.closed) return
    try { output.write(`${JSON.stringify(packet)}\n`) } catch { /* 下游断了就算了 */ }
  }
  const rl = readline.createInterface({ input, crlfDelay: Infinity })
  rl.on('line', async (line) => {
    try {
      const r = await server.onLine(line)
      if (!r) return
      if (Array.isArray(r)) for (const one of r) write(one)
      else write(r)
    } catch (e) {
      write(err(null, -32603, `内部错误：${s(e?.message || e)}`))
    }
  })
  const close = () => { server.close(); try { rl.close() } catch {} }
  if (opts.log !== false) {
    try { process.stderr.write(`[manju-mcp] stdio server ready, ${server.toolMap.size} read-only tools\n`) } catch {}
  }
  return { server, close }
}
