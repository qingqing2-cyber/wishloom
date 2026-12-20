/**
 * 许愿台 —— 账号服务
 *
 * 为什么要有这个：软件本身是单机应用，但「注册 / 登录 / 找回密码」这三件事
 * 离开服务器做不了 —— 得有一处地方记住「谁是这个人」「这个邮箱是不是他的」。
 * 把它做成本机一个独立的小服务，好处是：现在单机用也能跑通整套流程，
 * 以后想放到公网，只要换 host/加证书，客户端一行都不用改。
 *
 * 依赖：只用 Node 自带模块。
 *   - node:sqlite（Node 22+ 内置）存账号、验证码、会话
 *   - node:crypto 的 scrypt 存密码（不存明文，也不用装 bcrypt）
 *   - node:http 起服务；邮件走 smtp 时用自己写的极简 SMTP 客户端（见 mail.js）
 *
 * 不存的东西：明文密码、明文验证码（只存哈希）、用户的任何作品内容。
 */

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import * as mail from './mail.js'

// node:sqlite 要 Node 22.5+。面板 egg 给的 Node 版本参差，静态 import 在旧版本上
// 只会甩一句 ERR_MODULE_NOT_FOUND，看的人根本不知道该改哪 —— 这里接住，给人话。
let DatabaseSync
try {
  ({ DatabaseSync } = await import('node:sqlite'))
} catch {
  console.error(
    `许愿台账号服务需要 Node 22.5+（node:sqlite）。当前是 ${process.version}。\n` +
    '面板部署：在 egg 里把 Node 切到 22 或更高；本机：升级 Node 后重启服务。'
  )
  process.exit(1)
}

const HERE = path.dirname(fileURLToPath(import.meta.url))

// ------------------------------------------------------------------ 配置

const cfgFile = path.join(HERE, 'config.json')
const exampleFile = path.join(HERE, 'config.example.json')

function loadConfig() {
  const base = JSON.parse(fs.readFileSync(exampleFile, 'utf8'))
  if (!fs.existsSync(cfgFile)) return base
  const own = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
  // 只做一层深合并：够用，也免得写一个容易出错的通用 merge
  const out = { ...base, ...own }
  out.mail = { ...base.mail, ...(own.mail || {}) }
  out.mail.smtp = { ...base.mail.smtp, ...((own.mail && own.mail.smtp) || {}) }
  return out
}

const CFG = loadConfig()

/**
 * 面板 / 容器部署的环境变量覆盖。
 *
 * 优先级：命令行 > 环境变量 > config.json > 默认值。
 * 面板 egg 通常只让你改环境变量，不让你编辑 config.json，所以这些是必走的路：
 *   PORT          监听端口（Pterodactyl 系面板按这个分配对外端口并反代）
 *   HOST          监听地址，容器里要 0.0.0.0；给了 PORT 且没给 HOST 时自动放开
 *   SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS / SMTP_FROM
 *                 有 SMTP_HOST 就把 transport 自动切成 smtp，不用改配置文件
 *   AUTH_ORIGIN   浏览器调试时放行的来源（完整 origin，如 https://xx.noblehost.cc）
 *                 不配就只放行本机
 *   TRUST_PROXY   反代后面才设 1。设了才信 X-Forwarded-For，否则用 TCP 对端地址
 */
if (process.env.PORT) CFG.port = Number(process.env.PORT)
if (process.env.HOST) CFG.host = process.env.HOST
else if (process.env.PORT && CFG.host === '127.0.0.1') CFG.host = '0.0.0.0'
if (process.env.AUTH_ORIGIN) CFG.allowedOrigin = process.env.AUTH_ORIGIN
if (process.env.TRUST_PROXY) CFG.trustProxy = /^(1|true|yes|on)$/i.test(process.env.TRUST_PROXY)
if (process.env.SMTP_HOST) {
  CFG.mail.transport = 'smtp'
  CFG.mail.smtp.host = process.env.SMTP_HOST
}
if (process.env.SMTP_PORT) CFG.mail.smtp.port = Number(process.env.SMTP_PORT)
if (process.env.SMTP_USER) CFG.mail.smtp.user = process.env.SMTP_USER
if (process.env.SMTP_PASS) CFG.mail.smtp.pass = process.env.SMTP_PASS
if (process.env.SMTP_FROM) CFG.mail.from = process.env.SMTP_FROM

/**
 * 命令行覆盖：`node server/auth-server.js --port 7799 --data .probe/tmp-auth`
 *
 * 为什么需要：自检脚本要跑一整套注册/登录/重设，而限流是按 IP 计的
 * （code:IP 20 次/小时）。在同一个实例上连跑两遍就会被自己的限流挡住 ——
 * 那是限流该有的行为，不是 bug。所以测试另起一个临时实例，端口与库都分开，
 * 跑完删掉，既不动真库也不影响正在用的服务。
 */
for (let i = 2; i < process.argv.length; i += 1) {
  const a = process.argv[i]
  const v = process.argv[i + 1]
  if (a === '--port' && v) { CFG.port = Number(v); i += 1 }
  else if (a === '--data' && v) { CFG.dataDir = v; i += 1 }
  else if (a === '--host' && v) { CFG.host = v; i += 1 }
  else if (a === '--console' ) { CFG.mail.transport = 'console'; }
}
const DATA_DIR = path.resolve(HERE, CFG.dataDir)
fs.mkdirSync(DATA_DIR, { recursive: true })

// ------------------------------------------------------------------ 库

const db = new DatabaseSync(path.join(DATA_DIR, 'auth.db'))
db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS users (
    id          TEXT PRIMARY KEY,
    email       TEXT NOT NULL UNIQUE,   -- 一律小写存
    pen         TEXT NOT NULL,          -- 笔名（显示用）
    pass_hash   TEXT NOT NULL,          -- scrypt$N$r$p$salt$hash
    created_at  INTEGER NOT NULL,
    last_login  INTEGER NOT NULL DEFAULT 0,
    verified    INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS codes (
    id          TEXT PRIMARY KEY,
    email       TEXT NOT NULL,
    purpose     TEXT NOT NULL,          -- signup / reset
    code_hash   TEXT NOT NULL,
    expires_at  INTEGER NOT NULL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    used        INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_codes_email ON codes(email, purpose, created_at DESC);

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash  TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    last_seen   INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
`)

// ------------------------------------------------------------------ 小工具

const now = () => Date.now()
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex')
const rid = (p = '') => `${p}${crypto.randomBytes(12).toString('hex')}`

/**
 * 密码哈希：scrypt + 每人一个随机盐。
 *
 * 参数选 N=16384 是这台机器的实测折中：单次约 40~70ms，登录时用户没感觉，
 * 但拿到库想暴力破解的人每个候选都要付这个代价。故意不用 bcrypt/argon2 ——
 * 那两个要装原生模块，用户重装系统/换 node 版本时会编译失败。
 */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 }

function hashPassword(plain) {
  const salt = crypto.randomBytes(16)
  const hash = crypto.scryptSync(String(plain), salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: 64 * 1024 * 1024,
  })
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`
}

function verifyPassword(plain, stored) {
  try {
    const [algo, N, r, p, saltB64, hashB64] = String(stored).split('$')
    if (algo !== 'scrypt') return false
    const salt = Buffer.from(saltB64, 'base64')
    const want = Buffer.from(hashB64, 'base64')
    const got = crypto.scryptSync(String(plain), salt, want.length, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
      maxmem: 64 * 1024 * 1024,
    })
    // 定长比较：普通 === 会在第一个不同的字节就返回，泄漏「猜对了几个字符」
    return crypto.timingSafeEqual(want, got)
  } catch {
    return false
  }
}

const normEmail = (raw) => String(raw || '').trim().toLowerCase()

/** 邮箱只做「形状对不对」的检查。真正的验证靠验证码 —— 正则永远判不出这个邮箱存不存在。 */
function emailLooksOk(e) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 190
}

function penOk(p) {
  const s = String(p || '').trim()
  return s.length >= 1 && s.length <= 24
}

function passOk(p) {
  // 只卡长度，不卡「必须有大写+符号」：那种规则逼出来的是 Passw0rd!
  return typeof p === 'string' && p.length >= 8 && p.length <= 128
}

/** 6 位数字码。用 randomInt 而不是 Math.random —— 后者可预测。 */
const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0')

function json(res, status, body) {
  const s = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(s),
    'cache-control': 'no-store',
  })
  res.end(s)
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0
    const chunks = []
    req.on('data', (c) => {
      n += c.length
      if (n > limit) {
        reject(new Error('请求体太大'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      const t = Buffer.concat(chunks).toString('utf8')
      if (!t.trim()) return resolve({})
      try {
        resolve(JSON.parse(t))
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

// ------------------------------------------------------------------ 限流

/**
 * 按 IP + 动作记数。内存就够：单机服务，重启清零不算问题；
 * 真上公网换成 Redis 或库表，接口不用改。
 */
const buckets = new Map()
function hit(key, limit, windowMs) {
  const t = now()
  let b = buckets.get(key)
  if (!b || t - b.start > windowMs) {
    b = { start: t, n: 0 }
    buckets.set(key, b)
  }
  b.n += 1
  return b.n <= limit
}
setInterval(() => {
  const t = now()
  for (const [k, b] of buckets) if (t - b.start > 3600_000) buckets.delete(k)
}, 600_000).unref?.()

/**
 * 取限流用的来源地址。
 *
 * 2026-12-05 审计：原来无条件信 `X-Forwarded-For` 的第一段。直接对公网暴露时
 * 任何客户端都能自带这个头，限流键随手就换 —— 等于没有限流（撞库 / 短信轰炸都放开了）。
 * 现在只有显式开 TRUST_PROXY（确实在 nginx / 面板反代后面）才读这个头。
 */
const ipOf = (req) =>
  (CFG.trustProxy
    ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    : '') ||
  req.socket.remoteAddress ||
  'unknown'

// ------------------------------------------------------------------ 会话

const SESSION_MS = Number(CFG.sessionDays || 30) * 86400_000

function issueSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url')
  const t = now()
  // 顺手清掉已过期的会话行，免得 sessions 表只增不减（2026-12-19 审计）。
  try { db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(t) } catch { /* 清理失败不影响发号 */ }
  db.prepare(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen) VALUES (?,?,?,?,?)'
  ).run(sha256(token), userId, t, t + SESSION_MS, t)
  return { token, expiresAt: t + SESSION_MS }
}

function userByToken(token) {
  if (!token) return null
  const row = db
    .prepare('SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?')
    .get(sha256(token), now())
  if (!row) return null
  db.prepare('UPDATE sessions SET last_seen = ? WHERE token_hash = ?').run(now(), row.token_hash)
  return db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id) || null
}

function publicUser(u) {
  return u
    ? { id: u.id, email: u.email, pen: u.pen, createdAt: u.created_at, verified: !!u.verified }
    : null
}

function dropSession(token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token))
}

const bearer = (req) => {
  const h = String(req.headers.authorization || '')
  const m = /^Bearer\s+(.+)$/i.exec(h)
  return m ? m[1].trim() : ''
}

// ------------------------------------------------------------------ 验证码

/**
 * 发码。返回 { ok, devCode? }。
 *
 * devCode 只在「邮件通道没配」时回给客户端 —— 单机自用的时候，用户没配 SMTP，
 * 让他去翻服务端控制台抄验证码，等于这功能废了。配了真 SMTP 就绝不回传，
 * 否则等于把验证码公开在网络上。
 */
async function sendCode(email, purpose) {
  const t = now()
  const ttl = Number(CFG.codeTtlMinutes || 10) * 60_000

  // 同一邮箱同一用途：60 秒内不给第二条，24 小时内最多 N 条
  const recent = db
    .prepare('SELECT created_at FROM codes WHERE email = ? AND purpose = ? ORDER BY created_at DESC LIMIT 1')
    .get(email, purpose)
  if (recent && t - recent.created_at < Number(CFG.resendCooldownSeconds || 60) * 1000) {
    const wait = Math.ceil((Number(CFG.resendCooldownSeconds || 60) * 1000 - (t - recent.created_at)) / 1000)
    throw Object.assign(new Error(`刚发过，${wait} 秒后能再发`), { status: 429 })
  }
  const today = db
    .prepare('SELECT COUNT(*) AS n FROM codes WHERE email = ? AND purpose = ? AND created_at > ?')
    .get(email, purpose, t - 86400_000)
  if (Number(today?.n || 0) >= Number(CFG.maxCodesPerDay || 10)) {
    throw Object.assign(new Error('这个邮箱今天要的验证码太多了，明天再试'), { status: 429 })
  }

  const code = newCode()
  db.prepare(
    'INSERT INTO codes (id, email, purpose, code_hash, expires_at, attempts, used, created_at) VALUES (?,?,?,?,?,0,0,?)'
  ).run(rid('c-'), email, purpose, sha256(`${email}:${purpose}:${code}`), t + ttl, t)

  const subject = purpose === 'reset' ? '许愿台 · 重设密码' : '许愿台 · 注册验证码'
  const text =
    `你的验证码是 ${code}\n\n` +
    `${Math.round(ttl / 60000)} 分钟内有效，只能用来${purpose === 'reset' ? '重设密码' : '注册账号'}。\n` +
    `不是你本人操作的，忽略这条邮件就行 —— 没有这个码谁也动不了你的账号。`
  const sent = await mail.send({ to: email, subject, text, cfg: CFG.mail })
  const devCode = sent?.console ? code : undefined
  return { ok: true, devCode, via: sent?.console ? 'console' : 'smtp' }
}

/** 校验并消费一个码。错一次就记一次，错满就作废（防 6 位数被逐个试）。 */
function consumeCode(email, purpose, code) {
  const t = now()
  const row = db
    .prepare(
      'SELECT * FROM codes WHERE email = ? AND purpose = ? AND used = 0 ORDER BY created_at DESC LIMIT 1'
    )
    .get(email, purpose)
  if (!row) throw Object.assign(new Error('没有待用的验证码，先点「发验证码」'), { status: 400 })
  if (row.expires_at < t) throw Object.assign(new Error('验证码过期了，重新发一个'), { status: 400 })
  if (row.attempts >= Number(CFG.codeMaxAttempts || 5)) {
    throw Object.assign(new Error('这个验证码试错太多次了，重新发一个'), { status: 400 })
  }
  const want = sha256(`${email}:${purpose}:${String(code || '').trim()}`)
  if (want !== row.code_hash) {
    db.prepare('UPDATE codes SET attempts = attempts + 1 WHERE id = ?').run(row.id)
    throw Object.assign(new Error('验证码不对'), { status: 400 })
  }
  db.prepare('UPDATE codes SET used = 1 WHERE id = ?').run(row.id)
  return true
}

// ------------------------------------------------------------------ 路由

const routes = []
const route = (method, p, fn) => routes.push({ method, p, fn })

route('GET', '/health', async () => ({
  ok: true,
  name: 'wishloom-auth',
  version: 1,
  mailVia: CFG.mail.transport === 'smtp' && CFG.mail.smtp?.host ? 'smtp' : 'console',
  time: now(),
}))

/** 发验证码。purpose: signup | reset */
route('POST', '/auth/code', async ({ body, req }) => {
  if (!hit(`code:${ipOf(req)}`, 20, 3600_000)) {
    throw Object.assign(new Error('这台机器请求太频繁了，等一会儿'), { status: 429 })
  }
  const email = normEmail(body.email)
  const purpose = body.purpose === 'reset' ? 'reset' : 'signup'
  if (!emailLooksOk(email)) throw Object.assign(new Error('邮箱格式不对'), { status: 400 })

  const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(email)
  // 注册：这个邮箱已经注册过就直接说 —— 这里不是登录接口，藏起来只会让人
  // 反复点「发验证码」等一封永远不来的信。
  if (purpose === 'signup' && exists) {
    throw Object.assign(new Error('这个邮箱已经注册过了，直接登录'), { status: 409 })
  }
  // 重设密码：邮箱不存在时**照样返回成功**，不发信。
  // 否则任何人都能用这个接口批量试出「哪些邮箱在许愿台注册过」。
  // 响应体也必须和「真发了」完全一致（sent:true）—— 之前回 sent:false，
  // 等于换了个字段把存在性又漏出去了（2026-12-19 审计）。
  if (purpose === 'reset' && !exists) {
    const via = CFG.mail.transport === 'smtp' && CFG.mail.smtp?.host ? 'smtp' : 'console'
    return { ok: true, sent: true, via }
  }
  const r = await sendCode(email, purpose)
  return { ok: true, sent: true, via: r.via, devCode: r.devCode }
})

/** 注册：邮箱 + 验证码 + 笔名 + 密码 */
route('POST', '/auth/signup', async ({ body, req }) => {
  if (!hit(`signup:${ipOf(req)}`, 10, 3600_000)) {
    throw Object.assign(new Error('请求太频繁了，等一会儿'), { status: 429 })
  }
  const email = normEmail(body.email)
  const pen = String(body.pen || '').trim()
  const pass = body.password
  if (!emailLooksOk(email)) throw Object.assign(new Error('邮箱格式不对'), { status: 400 })
  if (!penOk(pen)) throw Object.assign(new Error('笔名要 1~24 个字'), { status: 400 })
  if (!passOk(pass)) throw Object.assign(new Error('密码至少 8 位'), { status: 400 })
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) {
    throw Object.assign(new Error('这个邮箱已经注册过了，直接登录'), { status: 409 })
  }
  consumeCode(email, 'signup', body.code)

  const id = rid('u-')
  const t = now()
  db.prepare(
    'INSERT INTO users (id, email, pen, pass_hash, created_at, last_login, verified) VALUES (?,?,?,?,?,?,1)'
  ).run(id, email, pen, hashPassword(pass), t, t)
  const s = issueSession(id)
  return { ok: true, user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id)), ...s }
})

/** 登录：邮箱 + 密码 */
route('POST', '/auth/login', async ({ body, req }) => {
  const email = normEmail(body.email)
  if (!hit(`login:${ipOf(req)}`, 30, 600_000)) {
    throw Object.assign(new Error('试太多次了，过几分钟再来'), { status: 429 })
  }
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email)
  // 账号不存在和密码错，回同一句话：分开说等于送人一个「这个邮箱注册过」的探测接口
  const bad = Object.assign(new Error('邮箱或密码不对'), { status: 401 })
  if (!u) throw bad
  if (!verifyPassword(body.password, u.pass_hash)) throw bad
  db.prepare('UPDATE users SET last_login = ? WHERE id = ?').run(now(), u.id)
  const s = issueSession(u.id)
  return { ok: true, user: publicUser(u), ...s }
})

/** 用 token 换当前用户。客户端每次启动拿它验一下登录态还在不在。 */
route('GET', '/auth/me', async ({ req }) => {
  const u = userByToken(bearer(req))
  if (!u) throw Object.assign(new Error('没登录或登录已过期'), { status: 401 })
  return { ok: true, user: publicUser(u) }
})

/** 续期：快过期时换一张新 token，老的自然作废。 */
route('POST', '/auth/refresh', async ({ req }) => {
  const tok = bearer(req)
  const u = userByToken(tok)
  if (!u) throw Object.assign(new Error('没登录或登录已过期'), { status: 401 })
  dropSession(tok)
  const s = issueSession(u.id)
  return { ok: true, user: publicUser(u), ...s }
})

route('POST', '/auth/logout', async ({ req }) => {
  dropSession(bearer(req))
  return { ok: true }
})

/** 重设密码：邮箱 + 验证码 + 新密码。成功后旧会话全部作废。 */
route('POST', '/auth/reset', async ({ body, req }) => {
  if (!hit(`reset:${ipOf(req)}`, 10, 3600_000)) {
    throw Object.assign(new Error('请求太频繁了，等一会儿'), { status: 429 })
  }
  const email = normEmail(body.email)
  if (!passOk(body.password)) throw Object.assign(new Error('密码至少 8 位'), { status: 400 })
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email)
  if (!u) throw Object.assign(new Error('验证码不对'), { status: 400 })
  consumeCode(email, 'reset', body.code)
  db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(body.password), u.id)
  // 改密码等于「把别人踢下线」：所有旧 token 立刻失效
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id)
  const s = issueSession(u.id)
  return { ok: true, user: publicUser(u), ...s }
})

/** 改笔名。要登录。 */
route('POST', '/auth/pen', async ({ body, req }) => {
  const u = userByToken(bearer(req))
  if (!u) throw Object.assign(new Error('没登录或登录已过期'), { status: 401 })
  const pen = String(body.pen || '').trim()
  if (!penOk(pen)) throw Object.assign(new Error('笔名要 1~24 个字'), { status: 400 })
  db.prepare('UPDATE users SET pen = ? WHERE id = ?').run(pen, u.id)
  return { ok: true, user: publicUser({ ...u, pen }) }
})

// ------------------------------------------------------------------ 下载官网（静态站）

/**
 * 静态站根目录。由环境变量 SITE_ROOT 指定，面板部署时是 /home/container/site；
 * 本机不设就没有站，账号 API 照常跑。
 */
const SITE_ROOT = process.env.SITE_ROOT
  ? path.resolve(process.env.SITE_ROOT)
  : (fs.existsSync(path.join(HERE, 'site')) ? path.join(HERE, 'site') : null)

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
  '.exe': 'application/octet-stream',
  '.zip': 'application/zip',
}

// 下载埋点落这里（同目录 data/stats.json，跟 auth.db 一个家）
const STATS_FILE = path.join(DATA_DIR, 'stats.json')

/** 埋点文件名的合法形状：只留字母数字、中文、点、下划线和连字符，最多 120 字。 */
function safeTrackFile(raw) {
  const base = String(raw || '').replace(/^.*[\\/]/, '').slice(0, 120)
  return base.replace(/[^0-9A-Za-z._\-\u4e00-\u9fff]/g, '_').replace(/^\.+/, '')
}

function bumpDownload(file) {
  try {
    const now = Date.now()
    const today = new Date(now).toISOString().slice(0, 10)
    let s = { total: 0, byFile: {}, byDay: {} }
    try { s = { ...s, ...JSON.parse(fs.readFileSync(STATS_FILE, 'utf8')) } } catch { /* 还没有 */ }
    s.total = Number(s.total) + 1
    s.byFile = s.byFile || {}
    // byFile 的键数封顶：未鉴权的埋点接口不能让人把 stats.json 撑爆（2026-12-19 审计）。
    if (!Object.prototype.hasOwnProperty.call(s.byFile, file) && Object.keys(s.byFile).length >= 200) file = '(other)'
    s.byFile[file] = Number(s.byFile[file] || 0) + 1
    s.byDay = s.byDay || {}
    s.byDay[today] = Number(s.byDay[today] || 0) + 1
    if (Object.keys(s.byDay).length > 90) {
      s.byDay = Object.fromEntries(Object.entries(s.byDay).sort().slice(-90))
    }
    fs.mkdirSync(path.dirname(STATS_FILE), { recursive: true })
    const tmp = STATS_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf8')
    fs.renameSync(tmp, STATS_FILE)
  } catch (e) {
    console.warn('[下载埋点] 写入失败（不影响下载本身）：', String(e?.message || e))
  }
}

/** sendBeacon 发的 body 是纯文本，这里顺手解析。带 4KB 上限，防未鉴权接口被灌大包。 */
async function readBeaconBody(req, limit = 4096) {
  const chunks = []
  let n = 0
  for await (const c of req) {
    n += c.length
    if (n > limit) return {}
    chunks.push(c)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw) return {}
  try { return JSON.parse(raw) } catch { return { event: raw } }
}

/**
 * 静态文件 + 404 页 + 下载埋点。
 * 埋点路径 POST /api/track-download（页面里 navigator.sendBeacon 默认就是 POST）。
 */
async function serveStatic(req, res, url) {
  const p = url.pathname

  // ---- 下载埋点 ----
  if (p === '/api/track-download') {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' })
    // 未鉴权接口：按 IP 限流，超了直接静默 204（不影响下载本身）。
    if (!hit(`track:${ipOf(req)}`, 120, 60_000)) { res.writeHead(204); res.end(); return }
    const b = await readBeaconBody(req)
    const file = safeTrackFile(b.file || b.event || '')
    if (file) bumpDownload(file)
    res.writeHead(204)
    res.end()
    return
  }

  // ---- 文件路径（防目录穿越） ----
  let rel = p === '/' ? '/index.html' : p
  // 2026-12-08 审计：原来用 `file.startsWith(SITE_ROOT)` 判归属。字符串前缀不等于目录包含 ——
  // SITE_ROOT = D:/site 时，`D:/sitex/secret.txt` 也能通过（拼接后的兄弟目录）。
  // path.relative 之后以 `..` 开头或本身是绝对路径，才是真的跑到外面去了。
  // 另外 `path.normalize` 只做词法归一，软链能绕过词法边界 —— 所以再取一次 realpath 比对。
  // 2026-12-19 审计：decodeURIComponent 遇到非法 % 序列会抛 URIError，一路冒成未捕获
  // 异常把整个进程带走（GET /%E0%A4%A 即可复现）。先接住，坏编码当 404。
  let decodedRel
  try { decodedRel = decodeURIComponent(rel) } catch { return send404(res) }
  let file = path.join(SITE_ROOT, path.normalize(decodedRel).replace(/^([/\\])+/, ''))
  const inside = (root, target) => {
    const relTo = path.relative(root, target)
    return relTo === '' || (!relTo.startsWith('..') && !path.isAbsolute(relTo))
  }
  if (!inside(SITE_ROOT, file)) return send404(res)
  // 目标存在才取 realpath（不存在的就是 404，不用为它多一次 IO 抛错）
  try {
    const realFile = fs.realpathSync(file)
    const realRoot = fs.realpathSync(SITE_ROOT)
    if (!inside(realRoot, realFile)) return send404(res)
    file = realFile
  } catch {
    /* 文件不存在 / 链断：往下走原来的 404 分支 */
  }

  const isDownload = rel.startsWith('/downloads/')
  let stat = null
  try { stat = fs.statSync(file) } catch { /* 不存在 */ }
  if (stat && stat.isDirectory()) {
    file = path.join(file, 'index.html')
    try { stat = fs.statSync(file) } catch { stat = null }
  }
  if (!stat) {
    const gz = null // 不启用预压缩：egg 反代行为不可控，省得返回错类型
    return send404(res)
  }

  const ext = path.extname(file).toLowerCase()
  const type = MIME[ext] || 'application/octet-stream'
  res.setHeader('content-type', type)
  res.setHeader('accept-ranges', 'none')
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('x-frame-options', 'SAMEORIGIN')
  res.setHeader('referrer-policy', 'strict-origin-when-cross-origin')
  // 安装包不缓存，保证统计与版本切换即时生效
  res.setHeader('cache-control', isDownload ? 'no-store' : 'public, max-age=3600')

  if (isDownload) bumpDownload(path.basename(file))

  // 只支持 GET/HEAD
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405)
    res.end('Method Not Allowed')
    return
  }

  res.writeHead(200, { 'content-length': stat.size })
  if (req.method === 'HEAD') { res.end(); return }
  // 2026-12-08 审计：`createReadStream(...).pipe(res)` 原来没有 error 处理。
  // stat 之后文件被删/权限变化/盘掉线，读取流会 emit 'error' —— 没有监听器就是
  // 未捕获异常，整个账号服务进程当场退出（官网连带挂掉）。这里兜住并安全收尾。
  const stream = fs.createReadStream(file)
  stream.on('error', (e) => {
    console.warn('[static] 读取失败：', file, e?.message || e)
    try { res.destroy() } catch { /* 已经断了 */ }
  })
  res.on('close', () => {
    try { stream.destroy() } catch { /* 已经关了 */ }
  })
  stream.pipe(res)
}

function send404(res) {
  const f = path.join(SITE_ROOT, '404.html')
  let html = '<h1>404 Not Found</h1>'
  try { html = fs.readFileSync(f, 'utf8') } catch { /* 没有自定义 404 页 */ }
  res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' })
  res.end(html)
}

// ------------------------------------------------------------------ 起服务

const server = http.createServer(async (req, res) => {
  // 本机客户端不需要 CORS；但浏览器里调试（http://localhost:xxxx 打开登录页）需要。
  // 只放行本机来源，不给 *。
  const origin = String(req.headers.origin || '')
  const local = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)
  // 面板部署时浏览器从子域名打开登录页，来源不在本机白名单里 —— 允许显式配一个。
  const allowed = CFG.allowedOrigin && origin === CFG.allowedOrigin
  if (local || allowed) {
    res.setHeader('access-control-allow-origin', origin)
    res.setHeader('access-control-allow-headers', 'content-type, authorization')
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
  const hitRoute = routes.find((r) => r.method === req.method && r.p === url.pathname)
  if (hitRoute) {
    try {
      const body = req.method === 'POST' ? await readBody(req) : {}
      const out = await hitRoute.fn({ body, req, url })
      json(res, 200, out)
    } catch (e) {
      const status = Number(e?.status) || 400
      json(res, status, { ok: false, error: String(e?.message || e) })
    }
    return
  }

  // 从这里往下是「下载官网」：静态文件、404 页、下载埋点。没配 SITE_ROOT 就没有站。
  // serveStatic 是 async：外面必须接 .catch —— 任何漏出的 rejection 在这个 async
  // 处理器里都是未捕获异常，Node 默认直接退出进程（2026-12-19 审计）。
  if (SITE_ROOT) {
    return serveStatic(req, res, url).catch((e) => {
      console.warn('[static] 静态文件处理失败：', e?.message || e)
      try {
        if (!res.headersSent) send404(res)
        else res.destroy()
      } catch { /* 已经断开 */ }
    })
  }
  return json(res, 404, { ok: false, error: '没有这个接口' })
})

const LISTEN_HOST = CFG.host || '127.0.0.1'
const LISTEN_PORT = Number(CFG.port || 7710)
server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  const via = CFG.mail.transport === 'smtp' && CFG.mail.smtp?.host ? `SMTP ${CFG.mail.smtp.host}` : '控制台（没配 SMTP）'
  const shown = LISTEN_HOST === '0.0.0.0' ? `0.0.0.0:${LISTEN_PORT}（面板反代：外网地址看子域名）` : `${LISTEN_HOST}:${LISTEN_PORT}`
  console.log(`许愿台账号服务已启动  http://${shown}`)
  console.log(`  数据：${path.join(DATA_DIR, 'auth.db')}`)
  console.log(`  发信：${via}`)
  if (SITE_ROOT) {
    console.log(`  官网：${SITE_ROOT}（/ 和 /downloads/* 都是静态站）`)
  } else {
    console.log('  官网：未配置 SITE_ROOT，只提供账号接口')
  }
  if (via === '控制台（没配 SMTP）') {
    console.log('  提示：验证码会打印在这里。要真发邮件，配 SMTP_HOST/SMTP_USER/SMTP_PASS 环境变量，或改 server/config.json。')
  }
})

// 关窗口时干净退出：让 SQLite 把 WAL 落盘
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try {
      db.close()
    } catch {
      /* 已经关了 */
    }
    process.exit(0)
  })
}
