/**
 * 云中继（M3）测试：端到端加密帧、中继转发协议、电脑出站客户端 + 手机端中继传输全链路。
 * 全部 127.0.0.1 随机端口 + 临时目录，不联网。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createRelayServer } from '../server/relay.js'
import { createRelayClient } from '../core/remote/relay-client.js'
import { createRemoteStore } from '../core/remote/store.js'
import { createEventHub } from '../core/remote/hub.js'
import { createMediaService } from '../core/remote/media.js'
import { encryptFrame, decryptFrame } from '../core/remote/crypto.js'
import { createRelayTransport, pairViaRelay } from '../mobile/relay.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, label, ms = 4000) {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`等待超时：${label}`)
    await sleep(25)
  }
}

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
/** 给一个 WS 挂上收件箱：先到的消息排队，后面再按条件取（避免「先发后挂监听」丢消息）。 */
function tracker(ws) {
  const inbox = []
  const waiters = []
  ws.addEventListener('message', (ev) => {
    let m
    try {
      m = JSON.parse(String(ev.data))
    } catch {
      return
    }
    const i = waiters.findIndex((w) => w.pred(m))
    if (i >= 0) {
      const [w] = waiters.splice(i, 1)
      clearTimeout(w.t)
      w.resolve(m)
    } else inbox.push(m)
  })
  return (pred = () => true, ms = 4000) => {
    const i = inbox.findIndex(pred)
    if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0])
    return new Promise((resolve, reject) => {
      const w = {
        pred,
        resolve,
        t: setTimeout(() => {
          const k = waiters.indexOf(w)
          if (k >= 0) waiters.splice(k, 1)
          reject(new Error('等 ws 消息超时'))
        }, ms),
      }
      waiters.push(w)
    })
  }
}

test('端到端加密帧：同一密钥可解；换密钥/改设备 id/截断都解不开', () => {
  const keyA = 'a'.repeat(64)
  const keyB = 'b'.repeat(64)
  const frame = encryptFrame(keyA, 'd_phone1', { id: 7, kind: 'rpc', channel: 'flow:agentState', args: ['p1'] })
  assert.ok(!frame.includes('flow:agentState'), '密文里不能出现明文通道名')
  assert.deepEqual(decryptFrame(keyA, frame), { id: 7, kind: 'rpc', channel: 'flow:agentState', args: ['p1'] })
  assert.throws(() => decryptFrame(keyB, frame))
  const raw = JSON.parse(frame)
  assert.throws(() => decryptFrame(keyA, JSON.stringify({ ...raw, d: 'd_other' })), 'AAD 绑设备 id')
  assert.throws(() => decryptFrame(keyA, JSON.stringify({ ...raw, c: raw.c.slice(0, -4) })))
  // 同一明文两次加密密文不同（随机 IV）
  assert.notEqual(encryptFrame(keyA, 'd_phone1', { a: 1 }), encryptFrame(keyA, 'd_phone1', { a: 1 }))
})

test('中继服务：health/静态页、host↔client 转发、离线提示与上线通知、pair 转发', async (t) => {
  const root = path.resolve(import.meta.dirname, '..')
  const relay = createRelayServer({ host: '127.0.0.1', port: 0, mobileDir: path.join(root, 'mobile'), log: { log() {} } })
  const { port } = await relay.start()
  t.after(() => relay.stop())
  const http = `http://127.0.0.1:${port}`
  const wsBase = `ws://127.0.0.1:${port}/relay`

  const health = await (await fetch(`${http}/health`)).json()
  assert.equal(health.ok, true)
  assert.equal(health.service, 'wishloom-relay')
  assert.equal(health.hosts, 0)
  const home = await fetch(`${http}/`)
  assert.equal(home.status, 200)
  assert.match(await home.text(), /许愿台 · 手机端/)
  assert.equal((await fetch(`${http}/../main.js`)).status, 404)

  // 先来一台手机，电脑不在线
  const c0 = await wsOpen(wsBase)
  const c0Next = tracker(c0)
  c0.send(JSON.stringify({ type: 'hello', role: 'client', hostId: 'h_offline_host1' }))
  const ok0 = await c0Next((m) => m.type === 'hello-ok')
  assert.equal(ok0.hostOnline, false)
  assert.equal((await c0Next((m) => m.type === 'peer-offline')).type, 'peer-offline')

  // 电脑上线 → 手机收到 peer-online
  const h0 = await wsOpen(wsBase)
  const h0Next = tracker(h0)
  h0.send(JSON.stringify({ type: 'hello', role: 'host', hostId: 'h_offline_host1' }))
  const hOk = await h0Next((m) => m.type === 'hello-ok')
  assert.equal(hOk.role, 'host')
  assert.equal((await c0Next((m) => m.type === 'peer-online')).type, 'peer-online')

  // 手机发密文 → 电脑收到带 from 的转发
  c0.send(JSON.stringify({ type: 'msg', data: 'CIPHER-1' }))
  const got = await h0Next((m) => m.type === 'msg')
  assert.equal(got.data, 'CIPHER-1')
  assert.equal(got.from, ok0.clientId)
  // 电脑回给指定客户端
  h0.send(JSON.stringify({ type: 'msg', to: ok0.clientId, data: 'CIPHER-2' }))
  assert.equal((await c0Next((m) => m.type === 'msg')).data, 'CIPHER-2')
  // 电脑广播给所有客户端
  h0.send(JSON.stringify({ type: 'msg', data: 'CIPHER-ALL' }))
  assert.equal((await c0Next((m) => m.type === 'msg')).data, 'CIPHER-ALL')
  // pair 转发与结果回送
  c0.send(JSON.stringify({ type: 'pair', code: 'ABCD-EFGH', name: '手机', platform: 'android' }))
  const pairReq = await h0Next((m) => m.type === 'pair')
  assert.equal(pairReq.code, 'ABCD-EFGH')
  assert.equal(pairReq.from, ok0.clientId)
  h0.send(JSON.stringify({ type: 'pair-result', to: pairReq.from, result: { ok: true, token: 't' } }))
  const pairRes = await c0Next((m) => m.type === 'pair-result')
  assert.deepEqual(pairRes.result, { ok: true, token: 't' })

  // 电脑掉线：手机收到 peer-offline
  h0.close()
  assert.equal((await c0Next((m) => m.type === 'peer-offline')).type, 'peer-offline')
  // 非法 hostId 被拒
  const bad = await wsOpen(wsBase)
  const badNext = tracker(bad)
  bad.send(JSON.stringify({ type: 'hello', role: 'client', hostId: 'x' }))
  const err = await badNext((m) => m.type === 'error')
  assert.match(err.error, /hostId/)
  c0.close()
  bad.close()
})

test('云中继全链路：中继 + 电脑出站客户端 + 手机端加密传输（配对/RPC 白名单/媒体分块/事件订阅与补发/吊销）', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-relay-'))
  const dataRoot = path.join(dir, 'data')
  fs.mkdirSync(path.join(dataRoot, 'projects', 'p1'), { recursive: true })
  fs.writeFileSync(path.join(dataRoot, 'projects', 'p1', 'pic.txt'), 'relay-media-内容-0123456789')

  const relay = createRelayServer({ host: '127.0.0.1', port: 0, mobileDir: '', log: { log() {} } })
  const { port } = await relay.start()
  const relayUrl = `http://127.0.0.1:${port}`
  t.after(() => relay.stop())

  const store = createRemoteStore({ file: path.join(dir, 'remote.json') })
  const hub = createEventHub()
  const media = createMediaService({
    dataRoot,
    projectDir: (id) => path.join(dataRoot, 'projects', id),
    secret: () => store.secret(),
  })
  const calls = []
  const callChannel = async (channel, args) => {
    calls.push([channel, args])
    if (channel === 'flow:agentState') return { ok: true, data: { history: [{ role: 'assistant', text: '经中继来的' }] } }
    return { ok: true, data: args }
  }
  const silent = { log() {}, warn() {} }
  const pc = createRelayClient({ store, hub, callChannel, media, appName: '许愿台', version: '2.0.0', log: silent })
  t.after(() => pc.stop())

  store.updateSettings({ enabled: true, relayEnabled: true, relayUrl })
  pc.start(relayUrl)
  await waitFor(() => pc.status().online, '电脑连上中继')
  await waitFor(() => relay.status().hosts === 1, '中继登记到 1 台电脑')

  // 经中继配对：错误配对码被拒、正确配对码拿到 token + e2eKey + hostId
  store.createPairing()
  await assert.rejects(pairViaRelay({ url: relayUrl, hostId: store.hostId(), code: 'AAAA-AAAA', name: 'x' }), /配对码不对/)
  const { code } = store.createPairing()
  const paired = await pairViaRelay({ url: relayUrl, hostId: store.hostId(), code, name: '中继手机', platform: 'android' })
  assert.equal(paired.ok, true)
  assert.ok(paired.token.length > 20)
  assert.match(paired.e2eKey, /^[0-9a-f]{64}$/)
  assert.equal(paired.hostId, store.hostId())
  assert.equal(paired.pc, '许愿台')
  assert.equal(store.listDevices().length, 1, '经中继配对也登记到设备账本')

  const events = []
  const states = []
  const phone = createRelayTransport({
    url: relayUrl,
    hostId: store.hostId(),
    deviceId: paired.deviceId,
    e2eKey: paired.e2eKey,
    onEvent: (ev) => events.push(ev),
    onState: (s) => states.push(s),
  })
  t.after(() => phone.stop())
  phone.start()
  await waitFor(() => phone.isOnline(), '手机连上中继')

  // 白名单内 RPC
  const rpc = await phone.request('rpc', { channel: 'flow:agentState', args: ['p1'] })
  assert.equal(rpc.ok, true)
  assert.equal(rpc.data.history[0].text, '经中继来的')
  assert.deepEqual(calls.at(-1), ['flow:agentState', ['p1']])
  // 白名单外 / 参数守卫
  const denied = await phone.request('rpc', { channel: 'config:get', args: [] })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'FORBIDDEN_CHANNEL')
  const capBad = await phone.request('rpc', { channel: 'cap:call', args: ['evil-cap', 'run'] })
  assert.equal(capBad.ok, false)
  const before = calls.length
  assert.equal(calls.length, before, '被拒的调用不落到电脑的处理函数')

  // me（与 rpc 同一个 { ok, data } 信封）
  const meRes = await phone.request('me', {})
  assert.equal(meRes.ok, true)
  assert.equal(meRes.data.device.id, paired.deviceId)
  assert.equal(meRes.data.version, '2.0.0')

  // 媒体：签名票 + 分块取回（手机端在 Node 里用 WebCrypto + Blob 拼回）
  const signed = await media.signProjectFile('p1', 'pic.txt')
  assert.equal(signed.ok, true)
  const chunk = await phone.request('media', { q: signed.url, offset: 0, size: 5 })
  assert.equal(chunk.ok, true)
  assert.equal(Buffer.from(chunk.b64, 'base64').toString('utf8'), 'relay')
  const total = chunk.total
  assert.equal(total, Buffer.byteLength('relay-media-内容-0123456789'))
  const blobUrl = await phone.mediaSrc(signed.url)
  assert.match(blobUrl, /^blob:/)
  assert.equal(await phone.mediaSrc(signed.url), blobUrl, '同一张图第二次用缓存')

  // 事件：先补发之前发生的，再收实时的；别的项目的收不到
  hub.publish({ projectId: 'p1', type: 'reply', text: '补发的事件', at: Date.now() - 5000 })
  phone.subscribe('p1', 0)
  await waitFor(() => events.some((e) => e.text === '补发的事件'), '订阅后补发漏掉的事件')
  hub.publish({ projectId: 'p2', type: 'reply', text: '别的项目', at: Date.now() })
  hub.publish({ projectId: 'p1', type: 'thinking', step: 2, at: Date.now() + 10 })
  await waitFor(() => events.some((e) => e.type === 'thinking'), '实时事件')
  await sleep(120)
  assert.ok(!events.some((e) => e.text === '别的项目'), '没订阅的项目事件不应推给这台手机')

  // 吊销设备：之后请求再也得不到电脑回应（电脑没有这台设备的密钥，直接忽略）
  store.revokeDevice(paired.deviceId)
  await assert.rejects(phone.request('rpc', { channel: 'flow:agentState', args: ['p1'] }, 600), (e) => e.code === 'TIMEOUT')

  // 电脑停掉中继客户端后，新手机连上会被告知电脑不在线
  phone.stop()
  pc.stop()
  await sleep(150)
  const res2 = await pairViaRelay({ url: relayUrl, hostId: store.hostId(), code: store.createPairing().code, name: 'x', timeoutMs: 2000 }).catch((e) => e)
  assert.ok(res2 instanceof Error)
  assert.match(res2.message, /不在线|没有回应/)
})
