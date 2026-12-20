// 合并网关（server/gateway.js）：单端口同时提供中继 + 账号服务。
// 重点验证三件事：/health 合并状态、/relay WS 能透传、没配 SMTP 时 /auth/* 必须被关掉（不能把 devCode 暴露到公网）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const GW = path.join(ROOT, 'server', 'gateway.js')
const BASE_PORT = 19000 + (process.pid % 200) * 5

function startGateway(port, env = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-test-'))
  const child = spawn(process.execPath, [GW], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      RELAY_INTERNAL_PORT: String(port + 1),
      AUTH_INTERNAL_PORT: String(port + 2),
      AUTH_DATA_DIR: path.join(tmp, 'auth'),
      SMTP_HOST: '',
      SMTP_USER: '',
      SMTP_PASS: '',
      AUTH_ALLOW_CONSOLE: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  child.stdout.on('data', (d) => { logs += d })
  child.stderr.on('data', (d) => { logs += d })
  return { child, tmp, logs: () => logs }
}

async function waitHealth(base, ms = 15000) {
  const t0 = Date.now()
  for (;;) {
    try {
      const r = await fetch(`${base}/health`)
      if (r.ok) return await r.json()
    } catch {
      /* retry */
    }
    if (Date.now() - t0 > ms) throw new Error('网关没起来')
    await new Promise((r) => setTimeout(r, 200))
  }
}

function stop(proc) {
  try { proc.child.kill('SIGTERM') } catch { /* ignore */ }
  try { fs.rmSync(proc.tmp, { recursive: true, force: true }) } catch { /* ignore */ }
}

test('合并网关：/health 合并状态 + 首页 + WS /relay 透传 + 没配 SMTP 时 /auth/* 返回 503', async () => {
  const port = BASE_PORT
  const proc = startGateway(port)
  const base = `http://127.0.0.1:${port}`
  try {
    const health = await waitHealth(base)
    assert.equal(health.ok, true)
    assert.equal(health.name, 'wishloom-gateway')
    assert.equal(health.relay.up, true)
    assert.equal(health.auth.up, true)
    assert.equal(health.auth.mailVia, 'console')
    assert.equal(health.auth.open, false)

    const home = await fetch(`${base}/`)
    assert.equal(home.status, 200)
    assert.match(home.headers.get('content-type') || '', /text\/html/)
    assert.match(await home.text(), /许愿台/)

    const blocked = await fetch(`${base}/auth/code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.co', purpose: 'signup' }),
    })
    assert.equal(blocked.status, 503)
    const j = await blocked.json()
    assert.equal(j.ok, false)
    assert.match(j.error, /SMTP/)

    const ws = new WebSocket(`ws://127.0.0.1:${port}/relay`)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', () => reject(new Error('WS 连不上')), { once: true })
    })
    const hello = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('等 hello-ok 超时')), 4000)
      ws.addEventListener('message', (ev) => {
        const m = JSON.parse(String(ev.data))
        if (m.type === 'hello-ok') { clearTimeout(t); resolve(m) }
      })
      ws.send(JSON.stringify({ type: 'hello', role: 'client', hostId: 'gw-test-host' }))
    })
    assert.equal(hello.role, 'client')
    ws.close()
  } finally {
    stop(proc)
  }
})

test('合并网关：配了 SMTP 后 /auth/* 放行并转发到账号服务（用不可达 SMTP 验证是账号服务在处理）', async () => {
  const port = BASE_PORT + 5
  const proc = startGateway(port, {
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: '1',
    SMTP_USER: 'u@example.com',
    SMTP_PASS: 'p',
    SMTP_FROM: '许愿台 <u@example.com>',
  })
  const base = `http://127.0.0.1:${port}`
  try {
    const health = await waitHealth(base)
    assert.equal(health.auth.mailVia, 'smtp')
    assert.equal(health.auth.open, true)

    const r = await fetch(`${base}/auth/code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'new-user@example.com', purpose: 'signup' }),
    })
    // 账号服务尝试发信失败 → 400 带「发信失败」，说明请求确实被转发到了 auth-server 而不是 503
    assert.equal(r.status, 400)
    const j = await r.json()
    assert.equal(j.ok, false)
    assert.match(j.error, /发信失败/)
  } finally {
    stop(proc)
  }
})
