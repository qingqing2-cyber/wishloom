import { loadConfig } from './store.js'
import * as embeddings from './embeddings.js'

/**
 * 当前生效的检索配置。key 可来自检索设置、环境变量，或旧配置下文本模型的
 * SiliconFlow key；主进程与 Agent 共用此解析，避免各自搜到不同的空间。
 */
export function retrievalCfg(config = loadConfig()) {
  const c = config || {}
  const raw = c.retrieval || {}
  const provs = raw.providers && typeof raw.providers === 'object' ? raw.providers : {}
  const pid = String(raw.providerId || '')
  const picked = pid && provs[pid] ? provs[pid] : null
  // 服务商条目优先；没选服务商就退回顶层那套老字段。
  const merged = picked ? { ...raw, ...picked, providerId: pid } : { ...raw }
  const cfg = embeddings.normalizeCfg({ ...embeddings.DEFAULTS, ...merged })

  // 旧配置下，文本模型里已填的 SiliconFlow key 可供检索通道复用；显式选服务商后
  // 不借用其他 provider 的 key，避免把不同服务商的凭据发错地方。
  if (!picked) {
    const llmProvs = c.llm?.providers || c.models?.providers || c.providers || {}
    const sf = llmProvs?.siliconflow
    if (!cfg.apiKey && sf?.apiKey) cfg.apiKey = String(sf.apiKey).trim()
    if (!raw.baseUrl && /^https:\/\/api\.siliconflow\.cn/i.test(String(sf?.baseUrl || ''))) {
      if (cfg.baseUrl === embeddings.DEFAULTS.baseUrl) {
        cfg.baseUrl = String(sf.baseUrl).trim().replace(/\/+$/, '')
      }
    }
  }
  return cfg
}
