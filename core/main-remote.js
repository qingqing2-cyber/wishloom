/**
 * 主进程里的「手机连接」接线（2026-12-20，手机端 · M1）。
 *
 * 和 core/main-settings.js / core/main-files.js 一个套路：main.js 只留一行
 * installRemoteHandlers({...})，这里管：
 *   · 创建远程账本 remote.json（配对码 / 设备 token 哈希 / 端口开关）
 *   · 启停 core/remote/server.js 的网关（设置里的开关 + 启动时恢复）
 *   · 注册设置页「手机连接」要用的 IPC：
 *       remote:status        读状态（开关、地址、设备列表、配对进度）
 *       remote:update        改开关 / 端口 / 局域网 / 允许执行类
 *       remote:pairStart     生成一次性配对码 + 二维码 payload/SVG
 *       remote:pairCancel    取消当前配对
 *       remote:revokeDevice  吊销设备（同时踢掉它的在线 WS）
 *       remote:renameDevice  改设备备注名
 *
 * 手机调用的业务接口不在这里 —— 那是远程网关按白名单转给 main.js 的
 * channel 注册表（callChannel），与界面走同一批处理函数。
 */
import fs from 'node:fs'
import path from 'node:path'
import { APP_ROOT } from './data-root.js'
import * as appStore from './store.js'
import { renderQrSvg } from './qr.js'
import { agentHub } from './remote/hub.js'
import { createRemoteStore } from './remote/store.js'
import { createMediaService } from './remote/media.js'
import { createRemoteServer } from './remote/server.js'
import { createRelayClient } from './remote/relay-client.js'
import * as models from './models.js'
import * as vision from './vision.js'

let remoteStore = null
let media = null
let gateway = null
let relayClient = null
let callChannelFn = null
let getVersion = () => ''
let lastError = ''
let startChain = Promise.resolve()

function ensure() {
  if (remoteStore) return
  remoteStore = createRemoteStore({ file: path.join(appStore.dataRoot(), 'remote.json') })
  media = createMediaService({
    dataRoot: () => appStore.dataRoot(),
    allowedRoots: () => {
      try {
        return appStore.listProjectRoots() || []
      } catch {
        return []
      }
    },
    projectDir: (id) => {
      try {
        return appStore.projectPath(id)
      } catch {
        return ''
      }
    },
    secret: () => remoteStore.secret(),
  })
  gateway = createRemoteServer({
    store: remoteStore,
    hub: agentHub,
    callChannel: (channel, args) => {
      if (!callChannelFn) throw new Error('远程调用入口还没接好')
      return callChannelFn(channel, args)
    },
    media,
    mobileDir: path.join(APP_ROOT, 'mobile'),
    appName: '许愿台',
    version: String(getVersion() || ''),
  })
  // 云中继（M3）：外网访问。电脑主动出站连中继，手机经中继用端到端密文访问同一套白名单接口。
  relayClient = createRelayClient({
    store: remoteStore,
    hub: agentHub,
    callChannel: (channel, args) => {
      if (!callChannelFn) throw new Error('远程调用入口还没接好')
      return callChannelFn(channel, args)
    },
    media,
    appName: '许愿台',
    version: String(getVersion() || ''),
  })
}

/** 中继跟总开关联动：总开关关着 / 没填地址 / 没开中继 → 断开。 */
function syncRelay() {
  const s = remoteStore.settings()
  if (s.enabled && s.relayEnabled && s.relayUrl) relayClient.start(s.relayUrl)
  else relayClient.stop()
  return relayClient.status()
}

function info() {
  if (!remoteStore) {
    return {
      enabled: false,
      running: false,
      host: '',
      port: 0,
      configuredPort: 10590,
      lan: true,
      allowExec: false,
      urls: [],
      devices: [],
      pairing: { active: false, expiresAt: 0, createdAt: 0 },
      lastError: '',
      version: '',
      relay: { running: false, online: false, url: '', hostId: '' },
    }
  }
  const s = remoteStore.settings()
  const st = gateway.status()
  return {
    enabled: s.enabled,
    running: st.running,
    host: st.host,
    port: st.running ? st.port : s.port,
    configuredPort: s.port,
    lan: s.lan,
    allowExec: s.allowExec,
    urls: st.running ? gateway.urls() : [],
    devices: remoteStore.listDevices(),
    pairing: remoteStore.pairingInfo(),
    lastError,
    version: String(getVersion() || ''),
    relay: {
      ...relayClient.status(),
      relayEnabled: s.relayEnabled,
      relayUrl: s.relayUrl,
    },
  }
}

async function startGateway() {
  ensure()
  const s = remoteStore.settings()
  if (!s.enabled) return { ok: true, running: false }
  if (gateway.status().running) return { ok: true, running: true }
  try {
    const host = s.lan ? '0.0.0.0' : '127.0.0.1'
    const r = await gateway.start({ host, port: s.port })
    lastError = ''
    return { ok: true, running: true, port: r.port, urls: gateway.urls() }
  } catch (e) {
    lastError = e?.code === 'EADDRINUSE' ? `端口被占用了（试过 ${s.port} 往后 10 个都不行）` : String(e?.message || e)
    return { ok: false, running: false, error: lastError }
  }
}

async function stopGateway() {
  ensure()
  try {
    await gateway.stop()
  } catch {
    /* 已经停了 */
  }
}

/** 启动时调一次：设置里开着就恢复监听（关着什么都不做）。 */
export async function remoteSync() {
  ensure()
  // 串行化：启动定时器与用户在设置页点开关可能撞在一起
  startChain = startChain.then(async () => {
    const s = remoteStore.settings()
    if (!s.enabled) {
      if (gateway.status().running) await stopGateway()
      relayClient.stop()
      return info()
    }
    const r = await startGateway()
    if (!r.ok) console.warn('[remote] 手机连接没起来：', r.error)
    try {
      syncRelay()
    } catch (e) {
      console.warn('[remote] 云中继启动失败（不影响局域网直连）：', e?.message || e)
    }
    return info()
  })
  return startChain
}

/** 退出时收掉监听端口（before-quit 调，不等结果）。 */
export function remoteStop() {
  if (!gateway) return
  try {
    relayClient?.stop()
  } catch {
    /* 忽略 */
  }
  try {
    gateway.stop().catch(() => {})
  } catch {
    /* 忽略 */
  }
}

export function remoteInfo() {
  ensure()
  return info()
}

/**
 * @param {object} o
 * @param {(channel: string, fn: Function) => void} o.handle
 * @param {(channel: string, args: unknown[]) => Promise<any>} o.callChannel
 * @param {() => string} [o.getVersion]
 */
export function installRemoteHandlers({ handle, callChannel, getVersion: gv } = {}) {
  callChannelFn = callChannel
  if (typeof gv === 'function') getVersion = gv
  ensure()

  handle('remote:status', async () => info())

  /**
   * 手机端选模型：只回「通道 id / 名称 / 当前模型 / 候选清单」，
   * 绝不把 apiKey、baseUrl 之类的配置泄露给手机。
   * 覆盖五类通道：文本(llm) / 生图(image) / 生视频(video) / 音频(tts) / 剪辑(edit)。
   */
  handle('remote:models', async () => {
    const cfg = appStore.loadConfig()
    const llm = cfg?.llm || {}
    const active = String(llm.active || '')
    // 只列文本通道：llm.providers 里还可能混着账号通道（kind=account）与图片/视频通道。
    const TEXT_KINDS = new Set(['openai', 'anthropic', 'account', ''])
    const providers = Object.entries(llm.providers || {})
      .filter(([, p]) => TEXT_KINDS.has(String(p?.kind ?? '')))
      .map(([id, p]) => providerView('llm', id, p, llm.model, cfg))
    const channels = {
      llm: { kind: 'llm', label: '文本', active, providers },
      image: { kind: 'image', label: '生图', active: String(cfg?.image?.active || ''), providers: channelProviders('image', cfg?.image, cfg) },
      video: { kind: 'video', label: '生视频', active: String(cfg?.video?.active || ''), providers: channelProviders('video', cfg?.video, cfg) },
      tts: { kind: 'tts', label: '音频', active: String(cfg?.tts?.active || ''), providers: channelProviders('tts', cfg?.tts, cfg) },
      edit: editChannelView(cfg),
      music: { kind: 'music', label: '音乐', active: String(cfg?.music?.active || ''), providers: channelProviders('music', cfg?.music, cfg) },
    }
    return { active, providers, channels }
  })

  /** 某一类通道（生图/生视频/音频）的供应商与模型清单。 */
  function channelProviders(kind, bucket, cfg) {
    return Object.entries(bucket?.providers || {}).map(([id, p]) => providerView(kind, id, p, '', cfg))
  }

  function providerView(kind, id, p, fallbackModel, cfg) {
    const cur = String(p?.model || fallbackModel || '')
    let built = []
    try {
      built = (models.builtinModels(kind, id) || []).map((m) => String(m))
    } catch {
      /* 新通道没有内置清单就退回配置里的 models */
    }
    // 关键：聚合网关 / 自建通道的候选清单只在它自己的 models[] 里（内置表里没有），
    // 少了这一段手机端下拉就只剩「当前模型」一条，看着像选不了。
    const own = Array.isArray(p?.models) ? p.models.map((m) => String(m)) : []
    // 2026-12-24：还要带上探活拿到的「服务商现在认哪些模型」—— 配置里的 models[]
    // 是上次保存时的快照，网关加了路由 / 服务商上了新模型都不会自动进去
    // （实测 qwen 165 vs 29、openrouter 446 vs 39、magpie 57 vs 45，手机端看着就是不全）。
    const live = cfg?.modelLive?.[`${kind}:${id}`]
    const liveIds = Array.isArray(live?.ids) ? live.ids.map((m) => String(m)) : []
    const labels = live?.labels && typeof live.labels === 'object' ? live.labels : null
    return {
      id,
      label: String(p?.label || id),
      model: cur,
      models: [...new Set([cur, ...liveIds, ...own, ...built].filter(Boolean))].slice(0, 600),
      ...(labels ? { labels } : {}),
    }
  }

  /** 剪辑通道：供应商是「能看图的那些」（llm 里带视觉模型的），配置存在 cfg.edit.providerId / model。 */
  function editChannelView(cfg) {
    const e = cfg?.edit || {}
    let vs = []
    try {
      vs = vision.listVisionProviders() || []
    } catch {
      vs = []
    }
    const providers = vs.map((p) => {
      const list = (Array.isArray(p.models) ? p.models : []).map(String)
      const cur = e.providerId === p.providerId && e.model ? String(e.model) : list[0] || ''
      return {
        id: String(p.providerId),
        label: String(p.label || p.providerId),
        model: cur,
        models: [...new Set([cur, ...list].filter(Boolean))].slice(0, 200),
        ready: p.ready !== false,
      }
    })
    return { kind: 'edit', label: '剪辑', active: String(e.providerId || ''), providers }
  }

  /** 手机端切文本模型（旧入口，保留兼容）。 */
  handle('remote:setModel', async (providerId, modelId) => setChannelModel('llm', providerId, modelId))

  /** 手机端切任意通道的模型：只改这一类的 active/providerId 与对应 model，别的配置一律不碰。 */
  handle('remote:setChannelModel', async (kind, providerId, modelId) => setChannelModel(kind, providerId, modelId))

  function setChannelModel(kind, providerId, modelId) {
    const k = String(kind || '')
    const pid = String(providerId || '').trim().slice(0, 80)
    const mid = String(modelId || '').trim().slice(0, 200)
    if (!['llm', 'image', 'video', 'tts', 'edit', 'music'].includes(k)) throw new Error('不支持的通道类型')
    if (!pid || !mid || /[\u0000-\u001f]/.test(mid)) throw new Error('模型名不合法')
    const cfg = appStore.loadConfig()
    if (k === 'edit') {
      if (!cfg?.llm?.providers?.[pid]) throw new Error('没有这个剪辑通道')
      appStore.patchConfig({ edit: { providerId: pid, model: mid } })
      return { ok: true, kind: k, providerId: pid, model: mid }
    }
    if (k === 'llm') {
      if (!cfg?.llm?.providers?.[pid]) throw new Error('没有这个文本通道')
      appStore.patchConfig({ llm: { active: pid, providers: { [pid]: { model: mid } } } })
      return { ok: true, kind: k, providerId: pid, model: mid }
    }
    if (!cfg?.[k]?.providers?.[pid]) throw new Error('没有这个通道')
    appStore.patchConfig({ [k]: { active: pid, providers: { [pid]: { model: mid } } } })
    return { ok: true, kind: k, providerId: pid, model: mid }
  }

  handle('remote:update', async (patch = {}) => {
    ensure()
    const before = remoteStore.settings()
    const next = remoteStore.updateSettings(patch && typeof patch === 'object' ? patch : {})
    const running = gateway.status().running
    const needsRestart = running && (next.port !== before.port || next.lan !== before.lan)
    if (!next.enabled) {
      if (running) await stopGateway()
      relayClient.stop()
      return info()
    }
    if (needsRestart) await stopGateway()
    const r = await startGateway()
    if (!r.ok) throw new Error(r.error || '手机连接启动失败')
    try {
      syncRelay()
    } catch (e) {
      console.warn('[remote] 云中继启动失败（不影响局域网直连）：', e?.message || e)
    }
    return info()
  })

  handle('remote:pairStart', async () => {
    ensure()
    const s = remoteStore.settings()
    if (!s.enabled) throw new Error('先在「手机连接」里打开「允许手机连接」开关')
    if (!gateway.status().running) {
      const r = await startGateway()
      if (!r.ok) throw new Error(r.error || '手机连接启动失败')
    }
    const { code, expiresAt } = remoteStore.createPairing()
    const urls = gateway.urls()
    const lanUrls = urls.filter((u) => !/127\.0\.0\.1|localhost/.test(u))
    // 局域网二维码：扫完打开电脑上的移动端页面（页面读到 #pair= 自动换 token）。
    const base = (s.lan && lanUrls[0]) || urls[0] || ''
    const lanPayload = base ? `${base}/#pair=${encodeURIComponent(code)}` : `wishloom:pair:${code}`
    // 云中继二维码：中继开着且填了地址时，手机在外网也能扫（中继页读 #pair= 与 &host=，经中继配对）。
    const relayUrl = s.relayEnabled && s.relayUrl ? s.relayUrl.replace(/\/+$/, '') : ''
    const relayPayload = relayUrl ? `${relayUrl}/#pair=${encodeURIComponent(code)}&host=${encodeURIComponent(remoteStore.hostId())}` : ''
    // 优先给「中继二维码」：它在外网、在家都能用；中继没开才退回局域网地址。
    const payload = relayPayload || lanPayload
    let qrSvg = ''
    try {
      qrSvg = renderQrSvg(payload, { size: 208, margin: 3 })
    } catch {
      /* 内容太长（不该发生）就给空，界面还有配对码文本可手输 */
    }
    return { code, expiresAt, payload, lanPayload, relayPayload, qrSvg, urls, lanUrls, relayUrl }
  })

  handle('remote:pairCancel', async () => {
    ensure()
    remoteStore.cancelPairing()
    return info()
  })

  handle('remote:revokeDevice', async (id) => {
    ensure()
    const removed = remoteStore.revokeDevice(String(id || ''))
    const kicked = gateway.disconnectDevice(String(id || ''))
    return { removed, kicked, devices: remoteStore.listDevices() }
  })

  handle('remote:renameDevice', async (id, name) => {
    ensure()
    const d = remoteStore.renameDevice(String(id || ''), name)
    if (!d) throw new Error('没有这台设备')
    return d
  })
}

/** 测试 / 诊断用：拿到当前网关地址与移动端目录是否存在（不暴露 token）。 */
export function remoteDebugState() {
  ensure()
  return {
    mobileDir: path.join(APP_ROOT, 'mobile'),
    mobileExists: fs.existsSync(path.join(APP_ROOT, 'mobile', 'index.html')),
    running: gateway.status().running,
    port: gateway.status().port,
    relay: relayClient.status(),
  }
}
