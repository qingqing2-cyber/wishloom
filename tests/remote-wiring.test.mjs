/**
 * 手机连接（远程网关，M1）的接线测试（2026-12-20）。
 * 跨文件的东西单看模块测试看不出来：main.js 的通道注册表、agentEmit 进 hub、
 * IPC 清单、preload 方法、两个设置页的「手机连接」入口 —— 少一层用户看到的就是
 * 「点了没反应」或「手机上收不到过程」。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const main = read('main.js')
const mainRemote = read('core/main-remote.js')
const preloadCjs = read('preload.cjs')
const preloadMjs = read('preload.mjs')
const manifest = read('scripts/ipc-manifest.mjs')
const allowlistSrc = read('core/remote/allowlist.js')
const htmlDrama = read('renderer/index.html')
const htmlNovel = read('renderer/novel-mode.html')
const appJs = read('renderer/app.js')
const novelSettings = read('renderer/novel-settings.js')
const remoteUi = read('renderer/remote-ui.js')
const scanSrc = read('mobile/scan.js')
const pkg = JSON.parse(read('package.json'))
const mobileRelay = read('mobile/relay.js')
const mobileApi = read('mobile/api.js')
const mobileApp = read('mobile/app.js')
const mobileChat = read('mobile/chat.js')
const mobileSw = read('mobile/sw.js')
const mobileCss = read('mobile/style.css')

test('main.js：handle() 把处理函数记进注册表，远程网关走同一个 invokeChannel', () => {
  assert.match(main, /const channelFns = new Map\(\)/)
  assert.match(main, /channelFns\.set\(channel, fn\)/)
  assert.match(main, /async function invokeChannel\(channel, fn, args\)/)
  assert.match(main, /async function callChannelForRemote\(channel, args = \[\]\)/)
  assert.match(main, /const fn = channelFns\.get\(ch\)/)
  assert.match(main, /return ipcCtx\.run\(String\(args\?\.\[0\] \?\? ''\), \(\) => invokeChannel\(ch, fn, args\)\)/)
  // ipcMain.handle 那条路也要走 invokeChannel（两边只有一份包装逻辑）
  assert.match(main, /return invokeChannel\(channel, fn, args\)\s*\}\)\)\s*\n\}/)
})

test('main.js：agentEmit 把事件 publish 进 hub；装配、启动恢复、退出收尾都接了', () => {
  const emit = main.slice(main.indexOf('const agentEmit = (id, o) =>'), main.indexOf('// 同一时刻只允许一个 Agent 在跑'))
  assert.ok(emit.length > 100)
  assert.match(emit, /agentHub\.publish\(ev\)/)
  assert.match(main, /installRemoteHandlers\(\{\s*\n\s*handle,\s*\n\s*callChannel: \(channel, args\) => callChannelForRemote\(channel, args\),/)
  assert.match(main, /remoteSync\(\)\s*\n\s*\.then\(/)
  assert.match(main, /remoteStop\(\)/)
  // 退出清理里必须在 stopBackgroundHelpers 之前调 remoteStop
  const quit = main.slice(main.indexOf("app.on('before-quit', (e) =>"), main.indexOf('app.on(\'window-all-closed\'', main.indexOf("app.on('before-quit', (e) =>")))
  assert.ok(quit.indexOf('remoteStop()') > 0 && quit.indexOf('remoteStop()') < quit.indexOf('stopBackgroundHelpers()'))
})

test('core/main-remote.js：remote:* 通道都在，且账号/配对数据只走 remote.json', () => {
  for (const ch of ['remote:status', 'remote:update', 'remote:pairStart', 'remote:pairCancel', 'remote:revokeDevice', 'remote:renameDevice', 'remote:models', 'remote:setModel', 'remote:setChannelModel']) {
    assert.ok(mainRemote.includes(`handle('${ch}'`), `少了 ${ch}`)
    assert.ok(manifest.includes(`'${ch}':`), `权限清单少了 ${ch}`)
  }
  // 手机端可选模型：只读清单 + 严格限定的写通道，都要在远程白名单里
  assert.ok(allowlistSrc.includes("'remote:models': 'read'"))
  assert.ok(allowlistSrc.includes("'remote:setModel': 'write'"))
  assert.ok(allowlistSrc.includes("'remote:setChannelModel': 'write'"))
  // 六类通道都要能从手机切：文本 / 生图 / 生视频 / 音频 / 剪辑 / 音乐（2026-12-21 加音乐）
  assert.match(mainRemote, /image: \{ kind: 'image'/)
  assert.match(mainRemote, /video: \{ kind: 'video'/)
  assert.match(mainRemote, /tts: \{ kind: 'tts'/)
  assert.match(mainRemote, /edit: editChannelView\(cfg\)/)
  assert.match(mainRemote, /music: \{ kind: 'music'/)
  assert.match(mainRemote, /vision\.listVisionProviders\(\)/)
  assert.match(mainRemote, /if \(!\['llm', 'image', 'video', 'tts', 'edit', 'music'\]\.includes\(k\)\) throw/)
  assert.match(mainRemote, /path\.join\(appStore\.dataRoot\(\), 'remote\.json'\)/)
  assert.match(mainRemote, /renderQrSvg\(payload/)
  // 吊销设备要同时踢掉在线 WS
  assert.match(mainRemote, /gateway\.disconnectDevice\(/)
})

test('preload（cjs + mjs）暴露了 remote* 方法', () => {
  for (const src of [preloadCjs, preloadMjs]) {
    for (const m of ['remoteStatus', 'remoteUpdate', 'remotePairStart', 'remotePairCancel', 'remoteRevokeDevice', 'remoteRenameDevice']) {
      assert.ok(src.includes(`${m}:`), `preload 少了 ${m}`)
    }
    assert.match(src, /remoteStatus: \(\) => call\('remote:status'\)/)
    assert.match(src, /remoteUpdate: \(patch\) => call\('remote:update', patch\)/)
  }
})

test('两个设置页都有「手机连接」入口与挂载点，分类切换会触发打开', () => {
  for (const html of [htmlDrama, htmlNovel]) {
    assert.match(html, /data-cat="remote">手机连接<\/button>/)
    assert.match(html, /<section class="settings-section wide" data-cat="remote">/)
  }
  assert.match(htmlDrama, /id="remote-panel-drama"/)
  assert.match(htmlNovel, /id="remote-panel-novel"/)
  assert.match(appJs, /import \{ bindRemoteCat \} from '\.\/remote-ui\.js'/)
  assert.match(appJs, /'experts', 'remote', 'plugins'/)
  assert.match(appJs, /if \(want === 'remote'\) remoteCat\(\)\.open\(\)/)
  assert.match(appJs, /mount: \(\) => \$\('#remote-panel-drama'\)/)
  assert.match(novelSettings, /import \{ bindRemoteCat \} from '\.\/remote-ui\.js'/)
  assert.match(novelSettings, /if \(cat === 'remote'\) remoteCat\(\)\.open\(\)/)
  assert.match(novelSettings, /mount: \(\) => document\.querySelector\('#remote-panel-novel'\)/)
})

test('remote-ui.js：页面真的调了后端 IPC，并做了二维码/配对轮询/吊销', () => {
  for (const m of ['api.remoteStatus', 'api.remoteUpdate', 'api.remotePairStart', 'api.remotePairCancel', 'api.remoteRevokeDevice', 'api.remoteRenameDevice']) {
    assert.ok(remoteUi.includes(m), `remote-ui 没调用 ${m}`)
  }
  assert.match(remoteUi, /pair\.qrSvg/)
  assert.match(remoteUi, /setInterval\(/)
  assert.match(remoteUi, /offsetParent === null/)
  // M3 云中继设置
  assert.match(remoteUi, /外网访问（云中继）/)
  assert.match(remoteUi, /relayUrl: rlIn\.value\.trim\(\), relayEnabled: true/)
  assert.match(remoteUi, /relayEnabled: false/)
})

test('M3 云中继：电脑端出站客户端接线、二维码带 host、退出收尾', () => {
  assert.match(mainRemote, /import \{ createRelayClient \} from '\.\/remote\/relay-client\.js'/)
  assert.match(mainRemote, /relayClient = createRelayClient\(\{/)
  assert.match(mainRemote, /function syncRelay\(\)/)
  assert.match(mainRemote, /relayClient\.start\(s\.relayUrl\)/)
  assert.match(mainRemote, /relayClient\.stop\(\)/)
  assert.ok(mainRemote.includes('relayPayload = relayUrl ? `${relayUrl}/#pair=${encodeURIComponent(code)}&host=${encodeURIComponent(remoteStore.hostId())}`'), '中继二维码 payload 应带 host')
  assert.match(mainRemote, /relay: \{[\s\S]{0,120}relayEnabled: s\.relayEnabled/)
  // 中继独立服务存在且可导入（测试里已实际起过）
  const relaySrc = read('server/relay.js')
  assert.match(relaySrc, /export function createRelayServer/)
  assert.match(relaySrc, /pathname !== '\/relay'/)
  assert.match(relaySrc, /hostId 不合法/)
})

test('M2/M3 手机端：页面/模块/资源齐全，SW 壳子清单覆盖所有 js，打包进安装包', () => {
  const files = ['index.html', 'app.js', 'api.js', 'ui.js', 'chat.js', 'novel.js', 'drama.js', 'me.js', 'relay.js', 'scan.js', 'vendor/jsQR.js', 'style.css', 'sw.js', 'manifest.webmanifest', 'icon.svg', 'capacitor/capacitor.config.json']
  for (const f of files) {
    assert.ok(fs.existsSync(path.join(ROOT, 'mobile', f)), `少了 mobile/${f}`)
  }
  // SW 预缓存清单要覆盖 mobile 下所有 js（漏了某个模块断网打开就白屏）
  const jsFiles = fs.readdirSync(path.join(ROOT, 'mobile')).filter((f) => f.endsWith('.js') && f !== 'sw.js')
  const shellBlock = mobileSw.match(/const SHELL = \[([\s\S]*?)\]/)?.[1] || ''
  const shellPaths = [...shellBlock.matchAll(/'([^']+)'/g)].map((m) => m[1].split('?')[0])
  for (const f of jsFiles) assert.ok(shellPaths.includes(`/${f}`), `sw.js 的 SHELL 少了 /${f}`)
  assert.ok(pkg.build.files.includes('mobile/**/*'), 'package.json 打包白名单要包含 mobile/**/*')

  // api.js：中继接入（配对带 hostId / 自动切中继 / 媒体走 mediaSrc）
  assert.match(mobileApi, /import \{ createRelayTransport, pairViaRelay \} from '\.\/relay\.js'/)
  assert.match(mobileApi, /if \(hostId\) \{[\s\S]{0,400}pairViaRelay\(/)
  assert.match(mobileApi, /export async function mediaSrc\(signedPath\)/)
  assert.match(mobileApi, /function switchToRelay\(\)/)
  assert.match(mobileApi, /e2eKey: r\.e2eKey/)
  // app.js：二维码解析抽成 parsePairPayload（链接进入与扫码共用）、支持填电脑地址、扫码配对
  assert.match(mobileApp, /export function parsePairPayload\(text\)/)
  assert.match(mobileApp, /s\.indexOf\('#pair='\)/)
  assert.match(mobileApp, /hostId: scanHost/)
  assert.match(mobileApp, /baseInput/)
  // 扫码：摄像头打不开（局域网 http）要有降级提示，解不出来能退回手填
  assert.match(mobileApp, /import \{ openScanner, cameraAvailable \} from '\.\/scan\.js'/)
  assert.match(mobileApp, /cameraAvailable\(\)/)
  assert.match(scanSrc, /getUserMedia/)
  assert.match(scanSrc, /BarcodeDetector/)
  assert.match(scanSrc, /vendor\/jsQR\.js/)
  assert.match(scanSrc, /getUserMedia\(\{\s*video: \{ facingMode: \{ ideal: 'environment' \}/)
  assert.match(mobileApp, /serviceWorker\.register\('\/sw\.js'\)/)
  // 对话页：发图片给 Agent（压缩成 JPEG base64，走 flow:agentSend 的第三参）
  assert.match(mobileChat, /async function compressImage\(file\)/)
  assert.match(mobileChat, /payloadImgs = imgs\.map\(\(\{ name, mimeType, dataBase64 \}\)/)
  assert.match(mobileChat, /rpc\('flow:agentSend', id, text, payloadImgs, activeSid\(\)\)/)
  // 中继传输：用 WebCrypto 加密且请求前会等连接就绪
  assert.match(mobileRelay, /crypto\.subtle\.encrypt/)
  assert.match(mobileRelay, /crypto\.subtle\.decrypt/)
  assert.match(mobileRelay, /function waitOnline\(ms = 6000\)/)
})

test('iOS PWA：manifest 有 PNG 图标 + apple-touch-icon 指 PNG + iOS 主屏提示（http 地址时教走中继）', () => {
  const manifest = JSON.parse(read('mobile/manifest.webmanifest'))
  const icons = Array.isArray(manifest.icons) ? manifest.icons : []
  assert.ok(icons.some((i) => /png/i.test(String(i?.type)) && /192/.test(String(i?.sizes))), 'manifest 缺 192 PNG 图标（Chrome 安装 PWA 用）')
  assert.ok(icons.some((i) => /png/i.test(String(i?.type)) && /512/.test(String(i?.sizes))), 'manifest 缺 512 PNG 图标')
  assert.equal(manifest.display, 'standalone', 'manifest display 必须是 standalone')
  const html = read('mobile/index.html')
  assert.match(html, /rel="apple-touch-icon" href="\/logo\/appletouch-180\.png"/)
  assert.ok(fs.existsSync(path.join(ROOT, 'mobile', 'logo', 'appletouch-180.png')), '少了 iOS 180 图标')
  assert.ok(fs.existsSync(path.join(ROOT, 'mobile', 'logo', 'icon-192.png')), '少了 icon-192')
  assert.ok(fs.existsSync(path.join(ROOT, 'mobile', 'logo', 'icon-512.png')), '少了 icon-512')
  // iOS 主屏提示：只有 iPhone/iPad UA 才出现；非 HTTPS 教走中继
  assert.match(mobileApp, /export function iosTips\(uaOverride = ''\)/)
  assert.match(mobileApp, /\/iPhone\|iPad\|iod\/i\.test\(ua\)/)
  assert.match(mobileApp, /xyt\.ios\.tip\.off/)
  assert.match(mobileApp, /iOS 请用中继的 https 地址打开/)
  assert.match(mobileApp, /iosTips\(\)/)
  assert.match(mobileCss, /\.ios-tip \{/)
  // SW 壳子缓存要带上这两个 iOS 图标
  assert.ok(mobileSw.includes("'/logo/appletouch-180.png'"), 'sw.js 没缓存 180 图标')
  assert.ok(mobileSw.includes("'/logo/icon-192.png'"), 'sw.js 没缓存 192 图标')
})
