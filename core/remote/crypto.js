/**
 * 云中继的端到端加密帧（2026-12-20，M3）。
 *
 * 电脑与手机在配对时各拿到一份 32 字节密钥（e2eKey）。之后走云中继的每条业务消息
 * 都用 AES-256-GCM 加密，AAD 绑设备 id（防止把 A 设备的密文挪给 B 设备）：
 *   { d: 设备id, n: 12字节IV(base64url), c: 密文||16字节tag(base64url) }
 * 中继只能看到「哪台设备、多长的密文」，解不开内容。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

const ALGO = 'aes-256-gcm'

function keyBuf(hex) {
  const b = Buffer.from(String(hex || ''), 'hex')
  if (b.length !== 32) throw new Error('端到端密钥不对（需要 32 字节 hex）')
  return b
}

export function encryptFrame(keyHex, deviceId, obj) {
  const iv = randomBytes(12)
  const c = createCipheriv(ALGO, keyBuf(keyHex), iv)
  c.setAAD(Buffer.from(String(deviceId || ''), 'utf8'))
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()])
  const tag = c.getAuthTag()
  return JSON.stringify({
    d: String(deviceId || ''),
    // 注意用标准 base64（不是 base64url）：手机端浏览器用 atob/btoa 加解密，它们只认标准字母表
    n: iv.toString('base64'),
    c: Buffer.concat([ct, tag]).toString('base64'),
  })
}

export function decryptFrame(keyHex, frame) {
  let raw = frame
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      throw new Error('密文格式不对')
    }
  }
  if (!raw || typeof raw !== 'object') throw new Error('密文格式不对')
  const iv = Buffer.from(String(raw.n || ''), 'base64')
  const body = Buffer.from(String(raw.c || ''), 'base64')
  if (iv.length !== 12 || body.length < 16) throw new Error('密文格式不对')
  const ct = body.subarray(0, body.length - 16)
  const tag = body.subarray(body.length - 16)
  const d = createDecipheriv(ALGO, keyBuf(keyHex), iv)
  d.setAAD(Buffer.from(String(raw.d || ''), 'utf8'))
  d.setAuthTag(tag)
  const pt = Buffer.concat([d.update(ct), d.final()]).toString('utf8')
  return JSON.parse(pt)
}
