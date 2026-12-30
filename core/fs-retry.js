// 同步原子重命名的瞬时锁重试（Windows 杀毒/索引/外部读者短暂占用 project.json 时，rename 会报 EPERM/EBUSY/EACCES）。
// 只对「占用锁」类错误重试；ENOSPC/ENOENT/EINVAL 等真错误立即抛，绝不掩盖。
import { renameSync } from 'node:fs'

const LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

/** 同步短暂等待：优先用 Atomics.wait 睡整毫秒（不占满 CPU 空转），不支持时退化为空自旋。 */
function defaultSleep(ms) {
  if (ms <= 0) return
  try {
    const sab = new SharedArrayBuffer(4)
    Atomics.wait(new Int32Array(sab), 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) { /* busy fallback */ }
  }
}

/**
 * renameSync(tmp, target) 的重试包装。
 * @param {string} tmp
 * @param {string} target
 * @param {object} [opts]
 * @param {number} [opts.retries=4] 首次失败后的最大重试次数（总尝试 retries+1 次）
 * @param {number} [opts.delayMs=30] 基础退避毫秒，逐次线性放大（30/60/90…）
 * @param {Function} [opts._rename] 测试注入用
 * @param {Function} [opts._sleep] 测试注入用
 */
export function renameWithRetrySync(tmp, target, opts = {}) {
  const retries = Number.isInteger(opts.retries) ? opts.retries : 4
  const delayMs = Number.isFinite(opts.delayMs) ? opts.delayMs : 30
  const _rename = opts._rename || ((a, b) => renameSync(a, b))
  const _sleep = opts._sleep || defaultSleep
  for (let attempt = 0; ; attempt++) {
    try {
      return _rename(tmp, target)
    } catch (e) {
      if (!e || !LOCK_CODES.has(e.code) || attempt >= retries) throw e
      _sleep(delayMs * (attempt + 1))
    }
  }
}
