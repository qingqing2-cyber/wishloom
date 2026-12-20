/**
 * 手机端取图/看视频的签名链接（2026-12-20，手机端 · M1）。
 *
 * 为什么不用 Bearer 头直接取文件：<img src> / <video src> 带不了自定义请求头。
 * 做法和很多本地媒体服务一样 —— 先（在已登录的 RPC 里）换一张短命签名票，
 * 再把票拼进 URL：/api/media?p=<路径base64url>&e=<过期时间>&s=<HMAC>。
 *
 * 路径校验和主进程的 manju:// 协议同一个思路，但更收紧：
 *   · 只允许数据根与「用户自选项目文件夹」（allowedRoots）之内的普通文件；
 *   · 先做词法边界检查，再对 realpath 做一次祖先校验（防数据根里放软链指到 C:\Windows）；
 *   · 不接受 NUL 字节、超长路径；解码后必须是绝对路径且落在允许根内。
 *
 * 纯 Node（只用 crypto/fs/path），方便直接测。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.srt': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
}

export function mimeOf(file) {
  return MIME[path.extname(String(file || '')).toLowerCase()] || 'application/octet-stream'
}

const isAbsPath = (p) => /^([a-zA-Z]:[\\/]|\\\\|\/)/.test(String(p || ''))

export function createMediaService({
  dataRoot,
  allowedRoots = () => [],
  projectDir = () => '',
  secret,
  ttlMs = 6 * 3600_000,
  now = () => Date.now(),
} = {}) {
  if (!dataRoot) throw new Error('createMediaService 需要 dataRoot')
  const rootOf = typeof dataRoot === 'function' ? dataRoot : () => dataRoot
  const secretOf = typeof secret === 'function' ? secret : () => String(secret || '')
  const ttl = Math.max(60_000, Number(ttlMs) || 6 * 3600_000)

  const fail = (status, error) => ({ ok: false, status, error })

  function rootsNow() {
    const list = [rootOf(), ...(typeof allowedRoots === 'function' ? allowedRoots() : allowedRoots || [])]
    return [...new Set(list.filter(Boolean).map((r) => path.resolve(String(r))))]
  }

  function insideAny(abs, roots) {
    return roots.some((d) => abs === d || abs.startsWith(d + path.sep))
  }

  /** 对一个已算好的绝对路径做完整校验（词法边界 + realpath + 普通文件）。 */
  async function validate(abs) {
    const roots = rootsNow()
    if (!insideAny(abs, roots)) return fail(403, '不在可访问的目录里')
    try {
      const realAbs = await fs.realpath(abs)
      const realRoots = []
      for (const d of roots) {
        try {
          realRoots.push(await fs.realpath(d))
        } catch {
          /* 根不在（盘没挂）就跳过 */
        }
      }
      if (!insideAny(realAbs, realRoots)) return fail(403, '不在可访问的目录里')
      const st = await fs.stat(realAbs)
      if (!st.isFile()) return fail(403, '不是文件')
      return { ok: true, abs: realAbs, size: st.size, mtimeMs: st.mtimeMs }
    } catch {
      return fail(404, '文件不存在')
    }
  }

  /** 手机传来的路径：数据根相对（projects/x/a.png）或允许根内的绝对路径。 */
  async function resolvePath(p) {
    if (typeof p !== 'string') return fail(400, '路径不对')
    const raw = p.trim()
    if (!raw || raw.length > 2048 || raw.includes('\0')) return fail(400, '路径不对')
    const norm = raw.replace(/\\/g, '/')
    const abs = isAbsPath(norm) ? path.resolve(norm) : path.resolve(rootOf(), norm)
    return validate(abs)
  }

  /** 项目内相对路径（镜头图 / 角色图 / 视频等）→ 校验后返回。 */
  async function resolveProjectFile(projectId, rel) {
    const id = String(projectId || '')
    const dir = String((typeof projectDir === 'function' ? projectDir(id) : '') || '')
    if (!id || !dir) return fail(404, '项目不存在')
    if (typeof rel !== 'string' || !rel || rel.length > 1024 || rel.includes('\0')) return fail(400, '路径不对')
    if (isAbsPath(rel.replace(/\\/g, '/'))) return fail(400, '只接受项目内的相对路径')
    const base = path.resolve(dir)
    const abs = path.resolve(base, rel)
    if (abs !== base && !abs.startsWith(base + path.sep)) return fail(403, '不在项目目录里')
    return validate(abs)
  }

  function hmac(text) {
    const sec = secretOf()
    if (!sec) throw new Error('缺少签名密钥')
    return createHmac('sha256', sec).update(text).digest('base64url')
  }

  function signAbs(abs) {
    const p = Buffer.from(abs, 'utf8').toString('base64url')
    const e = now() + ttl
    const s = hmac(`${p}.${e}`)
    return { url: `/api/media?p=${p}&e=${e}&s=${s}`, expiresAt: e }
  }

  async function signPath(p) {
    const r = await resolvePath(p)
    if (!r.ok) return r
    return { ok: true, ...signAbs(r.abs) }
  }

  async function signProjectFile(projectId, rel) {
    const r = await resolveProjectFile(projectId, rel)
    if (!r.ok) return r
    return { ok: true, ...signAbs(r.abs) }
  }

  /** 校验 /api/media 的查询参数，成功后返回 { ok, abs, size, mtimeMs }。 */
  async function verifyTicket({ p, e, s } = {}) {
    if (typeof p !== 'string' || typeof e !== 'string' || typeof s !== 'string') return fail(400, '链接不对')
    if (!p || p.length > 3000) return fail(400, '链接不对')
    const exp = Number(e)
    if (!Number.isFinite(exp) || exp <= 0) return fail(400, '链接不对')
    const want = hmac(`${p}.${e}`)
    const a = Buffer.from(String(s))
    const b = Buffer.from(want)
    if (a.length !== b.length || !timingSafeEqual(a, b)) return fail(403, '链接签名不对')
    if (now() > exp) return fail(403, '链接过期了，重新打开一下')
    let abs
    try {
      abs = Buffer.from(p, 'base64url').toString('utf8')
    } catch {
      return fail(400, '链接不对')
    }
    return validate(path.resolve(abs))
  }

  return { ttlMs: ttl, resolvePath, resolveProjectFile, signPath, signProjectFile, verifyTicket }
}
