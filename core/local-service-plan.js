/**
 * 「这个通道要不要自动启停本地模型」的纯判定层。
 *
 * 单独拆出来是为了能不带 Electron、不带进程去测：
 * 主进程 main.js 的 withLocalService 只负责按这里的结论去真正 start/wait/stop。
 *
 * 只有「有常驻进程要启停」的通道才返回东西：
 *   - 云端通道 → null
 *   - MOSS（一次性命令行）、补帧超分、一键成片 → null
 *   - Ollama → 不在这里管（它是文本模型，跑剧本那套自己会拉）
 */

/** 设置里的总开关：没配过 = 开。 */
export function localServiceAuto(cfg) {
  return cfg?.localService?.auto !== false
}

function clampWait(v, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(Math.max(n, 30000), 900000)
}

/**
 * @returns {null | {key:string, domain:string, label:string, kind:string, providerId:string, waitMs:number, baseUrl?:string, launchPath?:string}}
 */
export function planLocalService(domain, cfg) {
  if (domain === 'image') {
    // 任何 kind === 'comfyui' 的出图通道都跑在同一个 ComfyUI 进程上（comfyui / moss 都是）。
    // 以前这里写死 active === 'comfyui'，切到 MOSS 之后就不再自动启停了，
    // 点生成只会看到「连不上服务器」——因为 8188 根本没人监听。
    const pid = String(cfg?.image?.active || '')
    const p = cfg?.image?.providers?.[pid]
    if (!p || p.kind !== 'comfyui') return null
    return {
      key: `image:${pid}`,
      domain,
      label: pid === 'comfyui' ? 'ComfyUI' : String(p.label || pid),
      kind: 'comfyui',
      providerId: pid,
      waitMs: 120000,
      baseUrl: p.baseUrl,
      launchPath: p.launchPath || cfg?.image?.providers?.comfyui?.launchPath,
    }
  }

  if (domain === 'video') {
    const pid = String(cfg?.video?.active || '')
    const p = cfg?.video?.providers?.[pid]
    if (!p) return null
    if (p.kind === 'comfyui-video') {
      return {
        key: `video:${pid}`,
        domain,
        label: 'ComfyUI',
        kind: 'comfyui-video',
        providerId: pid,
        waitMs: 120000,
        baseUrl: p.baseUrl,
        launchPath: cfg?.image?.providers?.comfyui?.launchPath,
      }
    }
    if (p.kind === 'framepack') {
      return {
        key: `video:${pid}`,
        domain,
        label: 'FramePack',
        kind: 'framepack',
        providerId: pid,
        waitMs: 600000,
      }
    }
    return null
  }

  if (domain === 'music') {
    // 三家音乐服务都是常驻 HTTP 进程，走同一套启停；active 决定用哪一家。
    const pid = String(cfg?.music?.active || '')
    const p = cfg?.music?.providers?.[pid]
    if (!p || !['ace-step', 'yue2', 'musicgen'].includes(String(p.kind))) return null
    return {
      key: `music:${pid}`,
      domain,
      label: String(p.label || pid),
      kind: 'music',
      providerId: pid,
      waitMs: clampWait(p.timeoutMs, 180000),
    }
  }

  if (domain === 'audio') {
    const pid = String(cfg?.tts?.active || '')
    const p = cfg?.tts?.providers?.[pid]
    if (!p) return null
    if (p.kind === 'local-tts') {
      return {
        key: `audio:${pid}`,
        domain,
        label: String(p.label || pid),
        kind: 'local-tts',
        providerId: pid,
        waitMs: clampWait(p.timeoutMs, 300000),
      }
    }
    if (p.kind === 'gpt-sovits') {
      return {
        key: `audio:${pid}`,
        domain,
        label: String(p.label || pid),
        kind: 'gpt-sovits',
        providerId: pid,
        waitMs: 240000,
      }
    }
    return null
  }

  return null
}
