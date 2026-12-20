/**
 * 手机端远程网关（2026-12-20，M1）测试：
 *   · 配对账本（配对码只能换一次 token、过期/输错锁定、token 只存哈希）
 *   · 媒体签名票（路径穿越/越界拒绝、过期/篡改拒绝、Range 流）
 *   · 白名单（只放行清单里的通道、cap:call 参数守卫、exec 默认不放）
 *   · 事件 hub（按项目过滤 + 断线补发）
 *   · HTTP/WS 端到端：/health → 配对 → /api/rpc（401/403/200）→ /api/media → /ws 事件推送
 *
 * 全部本地临时目录 + 127.0.0.1 随机端口，不联网、不碰真实数据。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createRemoteStore, normalizePairCode } from '../core/remote/store.js'
import { createEventHub } from '../core/remote/hub.js'
import { createMediaService } from '../core/remote/media.js'
import { createRemoteServer } from '../core/remote/server.js'
import { REMOTE_CHANNELS, checkRemoteCall, remoteChannelsByRisk } from '../core/remote/allowlist.js'
import { IPC_RISK } from '../scripts/ipc-manifest.mjs'

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `wishloom-remote-${tag}-`))
}

// ────────────────────────────────────────────── 账本 / 配对

test('remote store：配对码换 token 只成功一次，文件里不留明文码和明文 token', () => {
  const dir = tmpDir('store')
  const file = path.join(dir, 'remote.json')
  let clock = 1_800_000_000_000
  const store = createRemoteStore({ file, now: () => clock })

  assert.deepEqual(store.settings(), { enabled: false, port: 10590, lan: true, allowExec: false, relayUrl: '', relayEnabled: false })
  const { code, expiresAt } = store.createPairing()
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
  assert.ok(expiresAt > clock)

  const raw = fs.readFileSync(file, 'utf8')
  assert.ok(!raw.includes(code), 'remote.json 里不能出现明文配对码')
  assert.ok(!raw.includes(normalizePairCode(code)), '连去横线的码也不能出现')

  const got = store.claimPairing({ code: code.toLowerCase(), name: '  我的  手机\x00 ', platform: 'android', ip: '192.168.1.9' })
  assert.ok(got.token.length >= 40)
  assert.equal(got.device.name, '我的 手机')
  assert.equal(store.listDevices().length, 1)
  assert.ok(!JSON.stringify(store.listDevices()).includes(got.token), '设备列表不能带 token')
  assert.ok(!JSON.stringify(store.listDevices()).includes('tokenHash'), '设备列表不能带 tokenHash')
  const fileText = fs.readFileSync(file, 'utf8')
  assert.ok(!fileText.includes(got.token), 'remote.json 里不能出现明文 token')

  // 同一个码第二次用：配对已经清掉
  assert.throws(() => store.claimPairing({ code }), (e) => e.code === 'PAIR_NONE')
  // token 能验证
  const dev = store.verifyToken(got.token)
  assert.equal(dev.id, got.device.id)
  assert.equal(store.verifyToken(got.token + 'x'), null)
  assert.equal(store.verifyToken(''), null)

  // 改设置只认那四个键
  store.updateSettings({ port: 10600, lan: false, enabled: true, devices: [] })
  assert.equal(store.settings().port, 10600)
  assert.equal(store.settings().lan, false)
  assert.equal(store.listDevices().length, 1, 'updateSettings 不能动 devices')
  assert.throws(() => store.updateSettings({ port: 80 }), (e) => e.code === 'PORT_BAD')
})

test('remote store：配对码过期 / 输错 5 次作废 / 吊销设备', () => {
  const dir = tmpDir('store2')
  let clock = 1_800_000_000_000
  const store = createRemoteStore({ file: path.join(dir, 'remote.json'), now: () => clock, pairingTtlMs: 60_000 })

  let { code } = store.createPairing({ ttlMs: 60_000 })
  clock += 61_000
  assert.throws(() => store.claimPairing({ code }), (e) => e.code === 'PAIR_EXPIRED')

  ;({ code } = store.createPairing({ ttlMs: 60_000 }))
  for (let i = 0; i < 4; i++) {
    assert.throws(() => store.claimPairing({ code: 'AAAA-AAAA' }), (e) => e.code === 'PAIR_BAD')
  }
  assert.throws(() => store.claimPairing({ code: 'AAAA-AAAA' }), (e) => e.code === 'PAIR_LOCKED')
  // 锁了以后连正确的码也不行，要电脑上重新生成
  assert.throws(() => store.claimPairing({ code }), (e) => e.code === 'PAIR_NONE')
  assert.equal(store.pairingInfo().active, false)

  ;({ code } = store.createPairing())
  const a = store.claimPairing({ code, name: 'A' })
  ;({ code } = store.createPairing())
  const b = store.claimPairing({ code, name: 'B' })
  assert.equal(store.renameDevice(a.device.id, '新名字').name, '新名字')
  assert.equal(store.revokeDevice(a.device.id), true)
  assert.equal(store.verifyToken(a.token), null)
  assert.ok(store.verifyToken(b.token), '吊销一台不影响另一台')
})

// ────────────────────────────────────────────── 白名单

test('白名单：只放清单里的通道；cap:call 只许清单/用量；每个通道都在 IPC 权限清单里', () => {
  const missing = Object.keys(REMOTE_CHANNELS).filter((ch) => !(ch in IPC_RISK))
  assert.deepEqual(missing, [], `白名单里有 IPC 权限清单不认识的通道：${missing.join(', ')}`)

  assert.equal(checkRemoteCall('flow:agentSend', []).ok, true)
  assert.equal(checkRemoteCall('config:get', []).ok, false, 'config 里有 API Key，绝不能开')
  assert.equal(checkRemoteCall('plugin:installZip', []).ok, false)
  assert.equal(checkRemoteCall('shell:openExternal', []).ok, false)
  assert.equal(checkRemoteCall('', []).ok, false)

  assert.equal(checkRemoteCall('cap:call', ['tool-todo', 'read', 'p1']).ok, true)
  assert.equal(checkRemoteCall('cap:call', ['token-meter', 'badge', 'p1']).ok, true)
  assert.equal(checkRemoteCall('cap:call', ['tool-run-python', 'x']).ok, false)
  assert.equal(checkRemoteCall('cap:call', []).ok, false)

  // exec 级通道：默认不放，显式打开才放（目前白名单里没有，临时塞一个验证逻辑）
  REMOTE_CHANNELS['__test:exec'] = 'exec'
  try {
    assert.equal(checkRemoteCall('__test:exec', []).ok, false)
    assert.equal(checkRemoteCall('__test:exec', [], { allowExec: true }).ok, true)
  } finally {
    delete REMOTE_CHANNELS['__test:exec']
  }
  const g = remoteChannelsByRisk()
  assert.ok(g.read.length > 20 && g.write.length > 20 && g.net.length > 10)
  assert.equal(g.exec.length, 0)
})

// ────────────────────────────────────────────── 媒体

test('媒体票：越界路径拒绝、签名可验、篡改与过期拒绝、项目内相对路径', async () => {
  const dir = tmpDir('media')
  const root = path.join(dir, 'data')
  const custom = path.join(dir, 'custom-proj')
  fs.mkdirSync(path.join(root, 'projects', 'p1'), { recursive: true })
  fs.mkdirSync(custom, { recursive: true })
  fs.writeFileSync(path.join(root, 'projects', 'p1', 'a.txt'), 'hello world')
  fs.writeFileSync(path.join(custom, 'b.png'), 'fakepng')
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'secret')

  let clock = 1_800_000_000_000
  const svc = createMediaService({
    dataRoot: root,
    allowedRoots: () => [custom],
    projectDir: (id) => (id === 'p1' ? path.join(root, 'projects', 'p1') : id === 'pc' ? custom : ''),
    secret: () => 'x'.repeat(64),
    now: () => clock,
  })

  assert.equal((await svc.resolvePath('projects/p1/a.txt')).ok, true)
  assert.equal((await svc.resolvePath('../outside.txt')).ok, false)
  assert.equal((await svc.resolvePath(path.join(dir, 'outside.txt'))).ok, false, '允许根之外的绝对路径要拒绝')
  assert.equal((await svc.resolvePath('projects/p1')).ok, false, '目录不是文件')
  assert.equal((await svc.resolvePath('projects/p1/a.txt\0.png')).ok, false)
  assert.equal((await svc.resolvePath(path.join(custom, 'b.png'))).ok, true, '用户自选项目文件夹内的文件可读')

  const signed = await svc.signProjectFile('p1', 'a.txt')
  assert.equal(signed.ok, true)
  const u = new URL(signed.url, 'http://x')
  const ticket = { p: u.searchParams.get('p'), e: u.searchParams.get('e'), s: u.searchParams.get('s') }
  const v = await svc.verifyTicket(ticket)
  assert.equal(v.ok, true)
  assert.equal(path.basename(v.abs), 'a.txt')

  assert.equal((await svc.verifyTicket({ ...ticket, s: ticket.s.slice(0, -2) + 'zz' })).ok, false)
  assert.equal((await svc.verifyTicket({ ...ticket, e: String(Number(ticket.e) + 1) })).ok, false, '改过期时间签名就对不上')
  clock += svc.ttlMs + 1
  const expired = await svc.verifyTicket(ticket)
  assert.equal(expired.ok, false)
  assert.match(expired.error, /过期/)

  assert.equal((await svc.signProjectFile('p1', '../outside.txt')).ok, false)
  assert.equal((await svc.signPath('projects/nope.txt')).ok, false)
})

// ────────────────────────────────────────────── hub

test('事件 hub：按项目补发、publish 不因订阅者抛错而挂', () => {
  const hub = createEventHub({ limit: 5 })
  const seen = []
  const off = hub.subscribe((ev) => seen.push(ev))
  hub.subscribe(() => {
    throw new Error('坏订阅者')
  })
  for (let i = 1; i <= 7; i++) hub.publish({ projectId: i % 2 ? 'p1' : 'p2', type: 'tick', at: i })
  assert.equal(seen.length, 7)
  assert.equal(hub.size(), 5, '环形缓冲只留最近 limit 条')
  const replay = hub.replay({ projectId: 'p1', since: 0 })
  assert.deepEqual(replay.map((e) => e.at), [3, 5, 7])
  assert.deepEqual(hub.replay({ projectId: 'p1', since: 5 }).map((e) => e.at), [7])
  assert.equal(hub.replay({ projectId: 'p2', since: 0, limit: 1 }).length, 1)
  off()
  hub.publish({ projectId: 'p1', at: 8 })
  assert.equal(seen.length, 7, '退订后不再收到')
})

// ────────────────────────────────────────────── HTTP + WS 端到端

function wsOpen(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const t = setTimeout(() => reject(new Error('ws 连接超时')), 4000)
    ws.addEventListener('open', () => {
      clearTimeout(t)
      resolve(ws)
    })
    ws.addEventListener('error', () => {
      clearTimeout(t)
      reject(new Error('ws 连接失败'))
    })
  })
}

function wsNext(ws, pred = () => true, ms = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      ws.removeEventListener('message', onMsg)
      reject(new Error('等 ws 消息超时'))
    }, ms)
    const onMsg = (ev) => {
      let m
      try {
        m = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (!pred(m)) return
      clearTimeout(t)
      ws.removeEventListener('message', onMsg)
      resolve(m)
    }
    ws.addEventListener('message', onMsg)
  })
}

test('远程网关端到端：配对 → RPC 鉴权/白名单 → 媒体签名与 Range → WS 事件推送/补发/吊销', async (t) => {
  const dir = tmpDir('gw')
  const root = path.join(dir, 'data')
  const mobile = path.join(dir, 'mobile')
  fs.mkdirSync(path.join(root, 'projects', 'p1'), { recursive: true })
  fs.mkdirSync(path.join(root, 'projects', 'p2'), { recursive: true })
  fs.writeFileSync(path.join(root, 'projects', 'p1', 'note.txt'), '你好，手机端')
  fs.mkdirSync(mobile, { recursive: true })
  fs.writeFileSync(path.join(mobile, 'index.html'), '<!doctype html><title>许愿台手机端</title>')

  const store = createRemoteStore({ file: path.join(dir, 'remote.json') })
  const hub = createEventHub()
  const media = createMediaService({
    dataRoot: root,
    projectDir: (id) => path.join(root, 'projects', id),
    secret: () => store.secret(),
  })
  const calls = []
  const callChannel = async (channel, args) => {
    calls.push([channel, args])
    if (channel === 'flow:agentState') return { ok: true, data: { mode: 'auto', history: [{ role: 'assistant', text: '在的' }], pending: null } }
    if (channel === 'nope:boom') throw new Error('炸了，堆栈不该被手机看到')
    return { ok: true, data: args }
  }
  const gw = createRemoteServer({ store, hub, callChannel, media, mobileDir: mobile, appName: '许愿台', version: '9.9.9', log: { warn() {} } })
  const started = await gw.start({ host: '127.0.0.1', port: 0 })
  t.after(() => gw.stop())
  const base = `http://127.0.0.1:${started.port}`
  assert.equal(started.urls.length, 1)
  assert.equal(started.urls[0], base)

  // 静态 PWA + health
  const home = await fetch(`${base}/`)
  assert.equal(home.status, 200)
  assert.match(await home.text(), /许愿台手机端/)
  assert.equal((await fetch(`${base}/../secret.txt`)).status, 404)
  const health = await (await fetch(`${base}/health`)).json()
  assert.deepEqual(health, { ok: true, name: '许愿台', version: '9.9.9', pairing: 'required' })

  // 没配对时调 RPC → 401
  const unauth = await fetch(`${base}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ channel: 'flow:agentState', args: ['p1'] }) })
  assert.equal(unauth.status, 401)

  // 配对
  const { code } = store.createPairing()
  const badClaim = await fetch(`${base}/api/pair/claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'XXXX-XXXX', name: '手机' }) })
  assert.equal(badClaim.status, 400)
  const claim = await (await fetch(`${base}/api/pair/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name: '我的手机', platform: 'android' }),
  })).json()
  assert.equal(claim.ok, true)
  assert.equal(claim.pc, '许愿台')
  const token = claim.token
  const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }

  // 白名单内 RPC
  const rpc = await (await fetch(`${base}/api/rpc`, { method: 'POST', headers: auth, body: JSON.stringify({ channel: 'flow:agentState', args: ['p1'] }) })).json()
  assert.equal(rpc.ok, true)
  assert.equal(rpc.data.history[0].text, '在的')
  assert.deepEqual(calls.at(-1), ['flow:agentState', ['p1']])

  // 白名单外 RPC → 403，不落到 callChannel
  const before = calls.length
  const denied = await fetch(`${base}/api/rpc`, { method: 'POST', headers: auth, body: JSON.stringify({ channel: 'config:get', args: [] }) })
  assert.equal(denied.status, 403)
  assert.equal(calls.length, before)
  const capBad = await (await fetch(`${base}/api/rpc`, { method: 'POST', headers: auth, body: JSON.stringify({ channel: 'cap:call', args: ['evil-cap', 'run'] }) })).json()
  assert.equal(capBad.ok, false)
  assert.equal(calls.length, before)

  // 坏 JSON
  const badJson = await fetch(`${base}/api/rpc`, { method: 'POST', headers: auth, body: '{oops' })
  assert.equal(badJson.status, 400)

  // 媒体签名 + 取文件 + Range
  const sign = await (await fetch(`${base}/api/media/sign`, { method: 'POST', headers: auth, body: JSON.stringify({ items: [{ projectId: 'p1', rel: 'note.txt' }, 'projects/p1/note.txt', '../remote.json'] }) })).json()
  assert.equal(sign.ok, true)
  assert.equal(sign.urls.length, 3)
  assert.ok(sign.urls[0] && sign.urls[1])
  assert.equal(sign.urls[2], null)
  assert.ok(sign.errors[2])
  const fileRes = await fetch(base + sign.urls[0])
  assert.equal(fileRes.status, 200)
  assert.match(fileRes.headers.get('content-type'), /text\/plain/)
  assert.equal(await fileRes.text(), '你好，手机端')
  const rangeRes = await fetch(base + sign.urls[0], { headers: { range: 'bytes=0-5' } })
  assert.equal(rangeRes.status, 206)
  assert.equal(rangeRes.headers.get('content-range'), `bytes 0-5/${Buffer.byteLength('你好，手机端')}`)
  assert.equal(Buffer.from(await rangeRes.arrayBuffer()).length, 6)
  assert.equal((await fetch(base + sign.urls[0].replace(/s=([^&]+)/, 's=bad'))).status, 403)
  assert.equal((await fetch(`${base}/api/media?p=x&e=1&s=y`)).status, 403)

  // WS：错误 token → auth-failed 并被关
  const wsBad = await wsOpen(`ws://127.0.0.1:${started.port}/ws`)
  wsBad.send(JSON.stringify({ type: 'auth', token: 'not-a-token' }))
  const badMsg = await wsNext(wsBad, (m) => m.type === 'auth-failed')
  assert.equal(badMsg.type, 'auth-failed')

  // WS：正确 token → ready → sub → 收到本项目事件（另一个项目的不收）→ replay
  const ws = await wsOpen(`ws://127.0.0.1:${started.port}/ws`)
  t.after(() => {
    try {
      ws.close()
    } catch {
      /* 忽略 */
    }
  })
  ws.send(JSON.stringify({ type: 'auth', token }))
  const ready = await wsNext(ws, (m) => m.type === 'ready')
  assert.equal(ready.deviceId, claim.deviceId)
  ws.send(JSON.stringify({ type: 'sub', projectId: 'p1' }))
  await wsNext(ws, (m) => m.type === 'subscribed')
  ws.send(JSON.stringify({ type: 'ping', t: 123 }))
  const pong = await wsNext(ws, (m) => m.type === 'pong')
  assert.equal(pong.t, 123)

  hub.publish({ projectId: 'p2', type: 'reply', text: '不该收到', at: 10 })
  hub.publish({ projectId: 'p1', type: 'thinking', step: 1, at: 20 })
  const ev1 = await wsNext(ws, (m) => m.type === 'event')
  assert.equal(ev1.event.projectId, 'p1')
  assert.equal(ev1.event.type, 'thinking')

  ws.send(JSON.stringify({ type: 'replay', projectId: 'p1', since: 0 }))
  const rep = await wsNext(ws, (m) => m.type === 'events')
  assert.deepEqual(rep.events.map((e) => e.at), [20])

  // 吊销设备：账本删掉 + 网关踢掉在线的 WS（main-remote 的 IPC 两件事一起做）
  const closed = new Promise((resolve) => ws.addEventListener('close', (e) => resolve(e.code)))
  assert.equal(store.revokeDevice(claim.deviceId), true)
  assert.equal(gw.disconnectDevice(claim.deviceId), 1)
  const revoked = await wsNext(ws, (m) => m.type === 'revoked')
  assert.equal(revoked.type, 'revoked')
  const codeClosed = await closed
  assert.equal(codeClosed, 4003)
  // 吊销后 token 立刻失效
  const afterRevoke = await fetch(`${base}/api/rpc`, { method: 'POST', headers: auth, body: JSON.stringify({ channel: 'flow:agentState', args: ['p1'] }) })
  assert.equal(afterRevoke.status, 401)
  assert.equal((await fetch(`${base}/api/me`, { headers: auth })).status, 401)
})
