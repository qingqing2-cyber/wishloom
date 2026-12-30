/**
 * 资料库改动 → 向量索引自动增量同步（2026-12-24 晚）。
 *
 * 为什么单拎这个小模块：embeddings.js 反过来 import 了 library.js（读分块），
 * 让 library.js 直接 import embeddings 就成环了。所以在 library.js 只留一个
 * onChange 通知钩子，由这里把「资料变了」翻译成「调度向量索引增量补齐」。
 *
 * 规则：
 *   - 只对**已经建过索引且模型/维度/距离口径没变**的书同步；从没建过索引的不自动烧 Key。
 *   - 2 秒内连续改动合并成一次（贴资料、导入多文件不会一本接一本打接口）。
 *   - 失败只吞进日志，绝不影响资料本身的保存。
 */
import * as library from './library.js'
import * as embeddings from './embeddings.js'
import { retrievalCfg } from './retrieval-config.js'

let installed = false

export function initLibraryIndexSync() {
  if (installed) return true
  installed = true
  library.onChange((projectId) => {
    try {
      const cfg = retrievalCfg()
      void embeddings.scheduleIndexSync(projectId, cfg, { debounceMs: 2000 }).catch(() => {})
    } catch { /* 配置读不到时不同步，不影响资料 */ }
  })
  return true
}

export function waitForIdle(projectId, timeoutMs = 15000) {
  return embeddings.waitForIndexIdle(projectId, timeoutMs)
}
